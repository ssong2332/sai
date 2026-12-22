/**
 * 구글 로그인 (S31 / `docs/WebSplit.md` B안 선행 조건).
 *
 * 🔴 **`chrome.identity.launchWebAuthFlow`를 쓴다 — `getAuthToken`이 아니다.** `getAuthToken`은
 *    크롬 전용이라 엣지에서 통째로 죽는다(2026-08-14 실측, Lessons #17). `launchWebAuthFlow`는
 *    양쪽 다 동작한다. 캘린더(S23)가 크롬 전용으로 남은 것과 달리 로그인은 처음부터 양쪽을 지원한다.
 *
 * 🔴 **Firebase SDK를 넣지 않는다.** REST(Identity Toolkit)로 붙인다 — 새 의존성 0개이고,
 *    MV3의 CSP가 SDK의 일부 경로를 막는 문제도 피한다. 이 프로젝트가 계속 지켜온 방식이다.
 *
 * 🔴 **클라이언트 시크릿이 없다.** 확장은 공개 클라이언트라 시크릿을 가질 수 없고, 가져서도 안 된다.
 *    `response_type=id_token`(암시적)으로 받으므로 교환 단계 자체가 없다.
 *
 * 🔴 **Zero Retention과 무관한 데이터만 다룬다** — 토큰·uid·이메일뿐이고 메시지 본문은 없다.
 *    다만 이 토큰으로 열리는 Firestore에 **무엇을 쓸 수 있는지는 `firestore.rules`가 필드
 *    화이트리스트로 못 박고 있다**(본문이 들어갈 자리가 규칙 수준에서 없다).
 */

import { GOOGLE_WEB_CLIENT_ID, FIREBASE_API_KEY } from '../config.js';
import { getLocal, setLocal, removeLocal, STORAGE_KEYS } from './storage.js';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const SIGN_IN_WITH_IDP =
  'https://identitytoolkit.googleapis.com/v1/accounts:signInWithIdp';
const REFRESH_URL = 'https://securetoken.googleapis.com/v1/token';

/** 🔴 만료 직전을 만료로 본다 — 정확히 만료 시각에 쓰면 요청이 도중에 죽는다. */
const EXPIRY_MARGIN_MS = 60_000;

export const AUTH_ERRORS = {
  NOT_CONFIGURED: 'not-configured',
  CANCELLED: 'cancelled',
  NO_ID_TOKEN: 'no-id-token',
  EXCHANGE_FAILED: 'exchange-failed',
  REFRESH_FAILED: 'refresh-failed',
  NETWORK: 'network-failed',
};

export class AuthError extends Error {
  constructor(reason, detail = '') {
    super(`auth:${reason}${detail ? ` (${detail})` : ''}`);
    this.reason = reason;
    this.detail = detail;
  }
}

export function authErrorMessage(reason, detail = '') {
  const suffix = detail ? ` (${detail})` : '';
  switch (reason) {
    case AUTH_ERRORS.NOT_CONFIGURED:
      return '로그인 설정이 아직 없어요 — 관리자에게 문의해 주세요';
    case AUTH_ERRORS.CANCELLED:
      return '로그인을 취소하셨어요';
    case AUTH_ERRORS.NO_ID_TOKEN:
      return `구글이 로그인 정보를 주지 않았어요 — OAuth 클라이언트의 리디렉션 URI를 확인해 주세요${suffix}`;
    case AUTH_ERRORS.EXCHANGE_FAILED:
      return `로그인 처리에 실패했어요 — Firebase 인증에서 구글 제공업체가 켜져 있는지 확인해 주세요${suffix}`;
    case AUTH_ERRORS.REFRESH_FAILED:
      return '로그인이 만료됐어요 — 다시 로그인해 주세요';
    case AUTH_ERRORS.NETWORK:
      return '로그인 서버에 연결하지 못했어요 — 네트워크를 확인해 주세요';
    default:
      return `로그인에 실패했어요${suffix}`;
  }
}

/**
 * 설정 게이트 — **순수 함수로 분리한다.**
 * 🔴 `isAuthConfigured()`를 직접 테스트하면 "지금 config에 값이 있는가"를 검사하게 되어, 값을
 *    채우는 순간 테스트가 깨진다(2026-08-14 실제로 깨졌다). 검사해야 하는 것은 **비었을 때 막느냐**
 *    라는 규칙이지 배포 설정값이 아니다.
 */
export function configuredWith(clientId, apiKey) {
  return Boolean(clientId && apiKey);
}

/** 설정값이 채워져 있는지. 🔴 플레이스홀더 상태로 버튼을 눌러 실패하게 두지 않는다. */
export function isAuthConfigured() {
  return configuredWith(GOOGLE_WEB_CLIENT_ID, FIREBASE_API_KEY);
}

/** 확장의 리디렉션 주소. `https://<확장ID>.chromiumapp.org/` 형태이며 OAuth 앱에 등록돼 있어야 한다. */
export function redirectUri(identityImpl = globalThis.chrome?.identity) {
  return identityImpl?.getRedirectURL?.() ?? '';
}

/**
 * 재생 공격 방지용 nonce. 🔴 구글이 `id_token`에 그대로 실어 돌려주므로 **매번 새로** 만든다.
 * `crypto.randomUUID`가 없는 환경(구형 테스트 러너)에서는 시각+난수로 떨어진다.
 */
function makeNonce() {
  return globalThis.crypto?.randomUUID?.() ?? `n${Date.now()}${Math.random().toString(36).slice(2)}`;
}

/**
 * id_token의 `nonce`가 우리가 보낸 값과 같은가 (2026-11-07 점검 — 예전엔 보내기만 하고 대조하지 않았다).
 * 🔴 서명 검증은 하지 않는다 — 토큰은 바로 Firebase(`signInWithIdp`)가 구글 키로 검증한다. 여기서는
 *    「이 응답이 내가 시작한 로그인의 것인가」만 본다. 형식이 깨졌으면 다른 것으로 보고 거절한다.
 */
export function idTokenNonceMatches(idToken, expectedNonce) {
  if (typeof idToken !== 'string' || !expectedNonce) return false;
  const part = idToken.split('.')[1];
  if (!part) return false;
  try {
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=');
    const json = decodeURIComponent(
      Array.from(atob(base64), (ch) => `%${ch.charCodeAt(0).toString(16).padStart(2, '0')}`).join(''),
    );
    return JSON.parse(json)?.nonce === expectedNonce;
  } catch {
    return false;
  }
}

/** 리디렉션으로 돌아온 URL의 **프래그먼트**에서 id_token을 꺼낸다(암시적 흐름은 `#`에 실린다). */
export function extractIdToken(callbackUrl) {
  if (typeof callbackUrl !== 'string') return null;
  const hash = callbackUrl.split('#')[1];
  if (!hash) return null;
  const params = new URLSearchParams(hash);
  return params.get('id_token');
}

/**
 * 사용자가 스스로 멈춘 로그인인가 (L26, 2026-10-02).
 *
 * | `chrome.runtime.lastError` 문구 | 판정 |
 * |---|---|
 * | 「The user did not approve access」·「…closed…」·「…cancel…」 | 사용자 취소 — 기록하지 않는다 |
 * | 「Only one web auth flow is allowed at a time」 | 창이 이미 열려 있는데 또 누름 — 기록하지 않는다 |
 * | 그 밖 (페이지를 못 불러옴 등) | 진짜 실패 — `console.warn`으로 남긴다 |
 *
 * 🔴 chrome://extensions는 `console.warn`도 「오류」 목록에 쌓는다. 사용자가 창을 닫은 것까지 빨간 「오류」
 *    버튼이 되면, 출시 후 사용자에게 고장처럼 보인다(2026-10-02 실확장 확인 중 발견).
 * 🔴 기록만 안 할 뿐 거절(`AUTH_ERRORS.CANCELLED`)은 그대로 던진다 — 화면 안내는 바뀌지 않는다.
 */
export function isUserCancelledAuth(message) {
  return /did not approve|cancel|closed|only one web auth flow/i.test(String(message ?? ''));
}

function launchAuthFlow({ identityImpl, interactive = true }) {
  const identity = identityImpl ?? globalThis.chrome?.identity;
  if (!identity?.launchWebAuthFlow) {
    return Promise.reject(new AuthError(AUTH_ERRORS.NOT_CONFIGURED, 'no chrome.identity'));
  }

  const url = new URL(GOOGLE_AUTH_URL);
  url.searchParams.set('client_id', GOOGLE_WEB_CLIENT_ID);
  url.searchParams.set('response_type', 'id_token');
  url.searchParams.set('redirect_uri', redirectUri(identity));
  url.searchParams.set('scope', 'openid email profile');
  const nonce = makeNonce();
  url.searchParams.set('nonce', nonce);
  // 🔴 계정을 매번 고르게 한다 — 계정이 여러 개인 사용자가 엉뚱한 계정으로 묶이는 사고를 막는다.
  url.searchParams.set('prompt', 'select_account');

  return new Promise((resolve, reject) => {
    identity.launchWebAuthFlow({ url: url.toString(), interactive }, (callbackUrl) => {
      const failure = globalThis.chrome?.runtime?.lastError;
      if (failure || !callbackUrl) {
        const raw = failure?.message ?? 'no callback';
        if (!isUserCancelledAuth(raw)) console.warn('[사이] 로그인 흐름 실패:', raw);
        reject(new AuthError(AUTH_ERRORS.CANCELLED, raw));
        return;
      }
      resolve({ callbackUrl, nonce });
    });
  });
}

async function postJson(url, body, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new AuthError(AUTH_ERRORS.NETWORK);
  }
  const parsed = await response.json().catch(() => null);
  return { ok: response.ok, status: response.status, body: parsed };
}

/**
 * 로그인. 구글 id_token → Firebase 세션으로 바꾼다.
 *
 * @returns {Promise<{uid: string, email: string}>} 🔴 토큰은 반환하지 않는다 — 화면이 토큰을
 *   들고 다닐 이유가 없다. 필요한 곳은 `getIdToken()`으로 그때그때 받는다.
 */
export async function signIn({ fetchImpl = globalThis.fetch, identityImpl = undefined } = {}) {
  if (!isAuthConfigured()) throw new AuthError(AUTH_ERRORS.NOT_CONFIGURED);

  const { callbackUrl, nonce } = await launchAuthFlow({ identityImpl });
  const googleIdToken = extractIdToken(callbackUrl);
  if (!googleIdToken) throw new AuthError(AUTH_ERRORS.NO_ID_TOKEN, redirectUri(identityImpl));
  // 🔴 내가 시작한 로그인의 응답인지 — 다르면 Firebase로 넘기지 않는다(문구는 「토큰 없음」과 같은 안내).
  if (!idTokenNonceMatches(googleIdToken, nonce)) throw new AuthError(AUTH_ERRORS.NO_ID_TOKEN, 'nonce mismatch');

  const { ok, body } = await postJson(
    `${SIGN_IN_WITH_IDP}?key=${FIREBASE_API_KEY}`,
    {
      postBody: `id_token=${googleIdToken}&providerId=google.com`,
      requestUri: redirectUri(identityImpl),
      returnIdpCredential: true,
      returnSecureToken: true,
    },
    fetchImpl,
  );

  if (!ok || !body?.idToken || !body?.refreshToken) {
    throw new AuthError(AUTH_ERRORS.EXCHANGE_FAILED, body?.error?.message ?? 'no tokens');
  }

  const session = {
    uid: body.localId,
    email: body.email ?? '',
    idToken: body.idToken,
    refreshToken: body.refreshToken,
    expiresAt: Date.now() + Number(body.expiresIn ?? 3600) * 1000,
  };
  await setLocal(STORAGE_KEYS.AUTH, session);
  return { uid: session.uid, email: session.email };
}

/** 지금 로그인 상태. 🔴 토큰 유효성까지 보지는 않는다 — 화면 표시용이다. */
export async function getSession() {
  const stored = await getLocal(STORAGE_KEYS.AUTH, null);
  if (!stored?.uid) return null;
  return { uid: stored.uid, email: stored.email ?? '' };
}

/**
 * 로그인 세션과 함께 지우는 **계정에 묶인** 저장값 (2026-12-22 사용자 결정 B안).
 * 🔴 팀 목록·선택한 팀·요금제는 계정의 정보라 로그아웃 뒤 같은 기기의 다음 사람에게 보이면 안 된다 —
 *    서버에서 되살릴 수 있다(로그인하면 background가 `restoreTeamsFromServer`를 부른다).
 * 🔴 저장 문구·예약·결정 로그·용어집·사람·프로필은 **지우지 않는다** — 이 기기에만 있는 본문이라(Spec 필수 5)
 *    지우면 되살릴 길이 없다.
 */
export const ACCOUNT_KEYS = Object.freeze([
  STORAGE_KEYS.AUTH,
  STORAGE_KEYS.TEAMS,
  STORAGE_KEYS.TEAM,
  STORAGE_KEYS.ACTIVE_TEAM,
  STORAGE_KEYS.PLAN,
]);

async function clearAccount() {
  await Promise.all(ACCOUNT_KEYS.map((key) => removeLocal(key)));
}

export async function signOut() {
  await clearAccount();
}

/**
 * Firestore REST에 쓸 ID 토큰. 만료됐으면 갱신한다.
 *
 * 🔴 갱신에 실패하면 **세션을 지운다.** 죽은 토큰을 들고 "로그인됨"이라고 표시하면, 동기화가
 *    조용히 실패하면서 화면만 멀쩡해 보인다.
 */
export async function getIdToken({ fetchImpl = globalThis.fetch } = {}) {
  const stored = await getLocal(STORAGE_KEYS.AUTH, null);
  if (!stored?.refreshToken) return null;
  if (stored.idToken && Date.now() < stored.expiresAt - EXPIRY_MARGIN_MS) return stored.idToken;

  const { ok, status, body } = await postJson(
    `${REFRESH_URL}?key=${FIREBASE_API_KEY}`,
    { grant_type: 'refresh_token', refresh_token: stored.refreshToken },
    fetchImpl,
  );

  // 🔴 2026-11-17 점검 — 토큰 서버의 **일시 장애**(5xx·429)는 세션을 지우지 않는다. 예전엔 구글이 잠깐 503만 내도
  //    전원이 로그아웃됐다. 토큰이 정말 무효일 때(400·401·403)만 아래에서 지운다.
  if (!ok && (status === 429 || status >= 500)) throw new AuthError(AUTH_ERRORS.NETWORK);
  if (!ok || !body?.id_token) {
    // 토큰이 정말 무효면 로그아웃과 같다 — 계정 정보도 함께 지운다(다음에 다른 계정으로 들어와도 옛 팀이 섞이지 않게).
    await clearAccount();
    throw new AuthError(AUTH_ERRORS.REFRESH_FAILED, body?.error?.message ?? 'no id_token');
  }

  await setLocal(STORAGE_KEYS.AUTH, {
    ...stored,
    idToken: body.id_token,
    refreshToken: body.refresh_token ?? stored.refreshToken,
    expiresAt: Date.now() + Number(body.expires_in ?? 3600) * 1000,
  });
  return body.id_token;
}

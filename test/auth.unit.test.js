/**
 * S31 — 구글 로그인 단위 테스트.
 *
 * 🔴 이 테스트가 지키려는 핵심:
 *    ① **설정이 비면 로그인을 시도하지 않는다** — 플레이스홀더로 눌러 실패하게 두지 않는다.
 *    ② **`launchWebAuthFlow`를 쓴다** (`getAuthToken` 아님) — 엣지에서 죽지 않기 위해서다.
 *    ③ **갱신 실패 시 세션을 지운다** — 죽은 토큰으로 "로그인됨"이라 표시하지 않는다.
 *    ④ 저장 세션에 **메시지 본문이 들어갈 필드가 없다.**
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractIdToken,
  isAuthConfigured,
  configuredWith,
  authErrorMessage,
  AUTH_ERRORS,
  signIn,
  getIdToken,
  getSession,
  signOut,
  isUserCancelledAuth,
} from '../src/lib/authClient.js';
import { getLocal, setLocal, STORAGE_KEYS } from '../src/lib/storage.js';

function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    const result = handler(url, calls.length);
    return {
      ok: result.status === undefined || (result.status >= 200 && result.status < 300),
      status: result.status ?? 200,
      json: async () => result.body,
    };
  };
  impl.calls = calls;
  return impl;
}

/* ── 설정 게이트 ────────────────────────────────────────────────────── */

test('🔴 설정값이 비어 있으면 로그인을 막는다 (규칙 자체를 검사한다)', () => {
  assert.equal(configuredWith('', ''), false);
  assert.equal(configuredWith('client-id', ''), false, 'API 키가 없는데 통과시켰다');
  assert.equal(configuredWith('', 'api-key'), false, '클라이언트 ID가 없는데 통과시켰다');
  assert.equal(configuredWith('client-id', 'api-key'), true);
});

test('배포 설정이 채워져 있다 — 비어 있으면 로그인 버튼이 안내 문구로 바뀐다', () => {
  assert.equal(isAuthConfigured(), true, 'config.js의 로그인 설정이 비었다');
});

/* ── 콜백 파싱 ──────────────────────────────────────────────────────── */

test('리디렉션 URL의 프래그먼트에서 id_token을 꺼낸다', () => {
  const url = 'https://abc.chromiumapp.org/#id_token=TOKEN123&token_type=Bearer';
  assert.equal(extractIdToken(url), 'TOKEN123');
});

test('🔴 쿼리스트링이 아니라 프래그먼트를 본다 — 암시적 흐름은 #에 실린다', () => {
  assert.equal(extractIdToken('https://abc.chromiumapp.org/?id_token=WRONG'), null);
});

test('토큰이 없거나 이상한 입력에서 죽지 않는다', () => {
  for (const input of [null, undefined, '', 'https://abc.chromiumapp.org/', 42]) {
    assert.equal(extractIdToken(input), null);
  }
});

/* ── 세션 보관 ──────────────────────────────────────────────────────── */

test('🔴 저장 세션에 메시지 본문이 들어갈 필드가 없다', async () => {
  await setLocal(STORAGE_KEYS.AUTH, {
    uid: 'u1',
    email: 'a@b.com',
    idToken: 't',
    refreshToken: 'r',
    expiresAt: Date.now() + 3_600_000,
  });
  const stored = await getLocal(STORAGE_KEYS.AUTH, null);
  assert.deepEqual(
    Object.keys(stored).sort(),
    ['email', 'expiresAt', 'idToken', 'refreshToken', 'uid'],
  );

  // 🔴 화면에 넘기는 값에는 토큰이 없다 — 컴포넌트가 토큰을 들고 다닐 이유가 없다.
  const session = await getSession();
  assert.deepEqual(Object.keys(session).sort(), ['email', 'uid']);

  await signOut();
  assert.equal(await getSession(), null);
});

/* ── 로그아웃이 지우는 범위 (2026-12-22 B안) ─────────────────────────── */

async function seedDevice() {
  await setLocal(STORAGE_KEYS.AUTH, { uid: 'u1', email: 'a@b.com', idToken: 't', refreshToken: 'r', expiresAt: Date.now() - 1000 });
  await setLocal(STORAGE_KEYS.TEAMS, [{ teamId: 't1', name: '팀', role: 'owner' }]);
  await setLocal(STORAGE_KEYS.TEAM, { teamId: 't1' });
  await setLocal(STORAGE_KEYS.ACTIVE_TEAM, 't1');
  await setLocal(STORAGE_KEYS.PLAN, { plan: 'pro', checkedAt: Date.now() });
  await setLocal(STORAGE_KEYS.SNIPPETS, [{ id: 's1', text: '저장 문구' }]);
  await setLocal(STORAGE_KEYS.RESERVATIONS, [{ id: 'r1', text: '예약' }]);
  await setLocal(STORAGE_KEYS.RECIPIENTS, [{ id: 'p1', name: '사람' }]);
}

async function assertAccountGoneDeviceKept(label) {
  for (const key of [STORAGE_KEYS.AUTH, STORAGE_KEYS.TEAMS, STORAGE_KEYS.TEAM, STORAGE_KEYS.ACTIVE_TEAM, STORAGE_KEYS.PLAN]) {
    assert.equal(await getLocal(key, null), null, `${label}: ${key}가 남았다`);
  }
  // 이 기기에만 있는 본문은 남는다 — 지우면 되살릴 길이 없다(Spec 필수 5).
  assert.equal((await getLocal(STORAGE_KEYS.SNIPPETS, [])).length, 1, `${label}: 저장 문구가 지워졌다`);
  assert.equal((await getLocal(STORAGE_KEYS.RESERVATIONS, [])).length, 1, `${label}: 예약이 지워졌다`);
  assert.equal((await getLocal(STORAGE_KEYS.RECIPIENTS, [])).length, 1, `${label}: 사람이 지워졌다`);
}

async function clearSeed() {
  for (const key of [STORAGE_KEYS.SNIPPETS, STORAGE_KEYS.RESERVATIONS, STORAGE_KEYS.RECIPIENTS]) await setLocal(key, null);
}

test('🔴 B안 — 로그아웃은 팀 목록·선택 팀·요금제까지 지우고, 저장 문구·예약·사람은 남긴다', async () => {
  await seedDevice();
  await signOut();
  await assertAccountGoneDeviceKept('로그아웃');
  await clearSeed();
});

test('🔴 B안 — 토큰이 무효라 세션이 지워질 때도 계정 정보를 같이 지운다 (다음 계정에 옛 팀이 섞이지 않게)', async () => {
  await seedDevice();
  const impl = fakeFetch(() => ({ status: 400, body: { error: { message: 'TOKEN_EXPIRED' } } }));
  await assert.rejects(() => getIdToken({ fetchImpl: impl }), (e) => e.reason === AUTH_ERRORS.REFRESH_FAILED);
  await assertAccountGoneDeviceKept('토큰 무효');
  await clearSeed();
});

test('🔴 B안 — 새로 로그인하면(uid가 바뀌면) background가 팀 목록을 서버에서 되살린다, 토큰 갱신에는 안 부른다', async () => {
  const { readFileSync } = await import('node:fs');
  const bg = readFileSync(new URL('../src/background/index.js', import.meta.url), 'utf8');
  assert.ok(bg.includes("if (after && after !== before) restoreTeamsFromServer().catch(() => {});"));
  assert.ok(bg.includes("import { restoreTeamsFromServer } from '../lib/teamClient.js';"));
});

/* ── 토큰 갱신 ──────────────────────────────────────────────────────── */

test('만료 전이면 저장된 토큰을 그대로 쓴다 — 불필요한 갱신 요청을 보내지 않는다', async () => {
  await setLocal(STORAGE_KEYS.AUTH, {
    uid: 'u1',
    email: 'a@b.com',
    idToken: 'fresh',
    refreshToken: 'r',
    expiresAt: Date.now() + 3_600_000,
  });
  const impl = fakeFetch(() => ({ body: {} }));
  assert.equal(await getIdToken({ fetchImpl: impl }), 'fresh');
  assert.equal(impl.calls.length, 0);
  await signOut();
});

test('만료됐으면 갱신하고 새 토큰을 저장한다', async () => {
  await setLocal(STORAGE_KEYS.AUTH, {
    uid: 'u1',
    email: 'a@b.com',
    idToken: 'stale',
    refreshToken: 'r1',
    expiresAt: Date.now() - 1000,
  });
  const impl = fakeFetch(() => ({
    body: { id_token: 'new', refresh_token: 'r2', expires_in: '3600' },
  }));
  assert.equal(await getIdToken({ fetchImpl: impl }), 'new');
  const stored = await getLocal(STORAGE_KEYS.AUTH, null);
  assert.equal(stored.idToken, 'new');
  assert.equal(stored.refreshToken, 'r2');
  await signOut();
});

test('🔴 갱신에 실패하면 세션을 지운다 — 죽은 토큰으로 "로그인됨"이라 표시하지 않는다', async () => {
  await setLocal(STORAGE_KEYS.AUTH, {
    uid: 'u1',
    email: 'a@b.com',
    idToken: 'stale',
    refreshToken: 'bad',
    expiresAt: Date.now() - 1000,
  });
  const impl = fakeFetch(() => ({ status: 400, body: { error: { message: 'TOKEN_EXPIRED' } } }));
  await assert.rejects(
    () => getIdToken({ fetchImpl: impl }),
    (e) => e.reason === AUTH_ERRORS.REFRESH_FAILED,
  );
  assert.equal(await getSession(), null, '실패했는데 세션이 남아 있다');
});

test('🔴 2026-11-17 — 토큰 서버 일시 장애(5xx·429)는 세션을 지우지 않는다 · 네트워크 오류로 던진다', async () => {
  for (const status of [503, 500, 429]) {
    await setLocal(STORAGE_KEYS.AUTH, { uid: 'u1', email: 'a@b.com', idToken: 'stale', refreshToken: 'r1', expiresAt: Date.now() - 1000 });
    const impl = fakeFetch(() => ({ status, body: { error: { message: 'UNAVAILABLE' } } }));
    await assert.rejects(() => getIdToken({ fetchImpl: impl }), (e) => e.reason === AUTH_ERRORS.NETWORK, String(status));
    assert.equal((await getSession())?.uid, 'u1', `${status}에 세션이 지워졌다`);
  }
  // 장애가 풀리면 같은 세션으로 다시 갱신된다.
  const ok = fakeFetch(() => ({ body: { id_token: 'fresh', refresh_token: 'r2', expires_in: '3600' } }));
  assert.equal(await getIdToken({ fetchImpl: ok }), 'fresh');
  await signOut();
});

test('로그인한 적이 없으면 토큰 요청이 null이다 — 예외를 던지지 않는다', async () => {
  await signOut();
  assert.equal(await getIdToken(), null);
});

/* ── 문구 ───────────────────────────────────────────────────────────── */

test('모든 실패 사유에 사람이 읽을 문구가 있다', () => {
  for (const reason of Object.values(AUTH_ERRORS)) {
    const message = authErrorMessage(reason);
    assert.ok(message.length > 0, `${reason}에 문구가 없다`);
    assert.ok(!message.includes('undefined'));
  }
});

/* ── L26 — 사용자 취소는 확장 「오류」로 쌓지 않는다 (2026-10-02) ─────────────── */

test('L26 판정표 — 사용자 취소·중복 창은 취소로, 그 밖은 실패로', () => {
  assert.equal(isUserCancelledAuth('The user did not approve access.'), true);
  assert.equal(isUserCancelledAuth('Only one web auth flow is allowed at a time.'), true);
  assert.equal(isUserCancelledAuth('User closed the window'), true);
  assert.equal(isUserCancelledAuth('Authorization page could not be loaded.'), false);
  assert.equal(isUserCancelledAuth(undefined), false);
});

/** `launchWebAuthFlow`가 `lastError`를 남기고 실패하는 상황을 만든다. */
async function signInFailingWith(message) {
  const previousChrome = globalThis.chrome;
  const previousWarn = console.warn;
  const warned = [];
  console.warn = (...args) => warned.push(args.join(' '));
  globalThis.chrome = { ...(previousChrome ?? {}), runtime: { lastError: { message } } };
  const identityImpl = {
    getRedirectURL: () => 'https://example.chromiumapp.org/',
    launchWebAuthFlow: (_options, callback) => callback(undefined),
  };
  let caught = null;
  try {
    await signIn({ identityImpl, fetchImpl: async () => ({ ok: false, json: async () => ({}) }) });
  } catch (error) {
    caught = error;
  } finally {
    console.warn = previousWarn;
    globalThis.chrome = previousChrome;
  }
  return { caught, warned };
}

test('🔴 L26 사용자가 창을 닫으면 경고를 남기지 않는다 — 거절은 그대로 던진다', async () => {
  const { caught, warned } = await signInFailingWith('The user did not approve access.');
  assert.equal(caught?.reason, AUTH_ERRORS.CANCELLED);
  assert.deepEqual(warned, []);
});

test('🔴 L26 진짜 실패는 여전히 경고로 남는다', async () => {
  const { caught, warned } = await signInFailingWith('Authorization page could not be loaded.');
  assert.equal(caught?.reason, AUTH_ERRORS.CANCELLED);
  assert.equal(warned.length, 1);
});

// ── 2026-11-07 점검 — 로그인 nonce 확인 ───────────────────────────────
// 🔴 우리가 만든 nonce와 다른 id_token(다른 로그인 흐름에서 가져온 토큰 재사용)은 받지 않는다.
import { idTokenNonceMatches } from '../src/lib/authClient.js';

function fakeIdToken(payload) {
  const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${enc({ alg: 'RS256' })}.${enc(payload)}.sig`;
}

test('🔴 id_token의 nonce가 우리가 보낸 값과 같을 때만 통과한다', () => {
  assert.equal(idTokenNonceMatches(fakeIdToken({ nonce: 'abc123', sub: 'u1' }), 'abc123'), true);
  assert.equal(idTokenNonceMatches(fakeIdToken({ nonce: 'other', sub: 'u1' }), 'abc123'), false);
  assert.equal(idTokenNonceMatches(fakeIdToken({ sub: 'u1' }), 'abc123'), false);
});

test('🔴 nonce 확인 — 깨진 토큰·빈 값은 전부 거절(예외 없이 false)', () => {
  assert.equal(idTokenNonceMatches('not-a-jwt', 'abc'), false);
  assert.equal(idTokenNonceMatches('a.!!!.c', 'abc'), false);
  assert.equal(idTokenNonceMatches(null, 'abc'), false);
  assert.equal(idTokenNonceMatches(fakeIdToken({ nonce: '' }), ''), false);
});

test('nonce 확인 — 한글 등 비ASCII가 든 payload도 해독한다', () => {
  assert.equal(idTokenNonceMatches(fakeIdToken({ nonce: 'n-1', name: '박사이' }), 'n-1'), true);
});

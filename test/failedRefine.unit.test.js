/**
 * 2026-12-22 점검 — 교정 실패(폴백)와 비로그인 401 화면 규칙. 팝업은 JSX라 렌더 대신 소스로 잠근다
 * (`urgentTag.unit.test.js`와 같은 방식). 🔴 실브라우저 확인을 대신하지 않는다.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const popup = readFileSync(new URL('../src/content/RefinePopup.jsx', import.meta.url), 'utf8');
const background = readFileSync(new URL('../src/background/index.js', import.meta.url), 'utf8');

test('🔴 401 안내는 실제 로그인 자리(설정 → 연결된 서비스 → 구글 계정)를 짚는다', () => {
  assert.match(background, /사이드 패널 → 설정\(톱니\) → 연결된 서비스 → 구글 계정 「로그인」/);
  // 그 자리가 실제로 있는지 — 사이드 패널 설정의 「연결된 서비스」 카드와 구글 계정 줄.
  const sidepanel = readFileSync(new URL('../src/sidepanel/App.jsx', import.meta.url), 'utf8');
  assert.ok(sidepanel.includes('<h3 className="card-label">연결된 서비스</h3>'));
  assert.ok(sidepanel.includes('<span className="service-name">구글 계정</span>'));
});

test('🔴 실패한 교정(fallback)에는 평가 버튼을 내지 않는다', () => {
  assert.ok(popup.includes('const failed = result?.fallback === true;'));
  assert.ok(popup.includes('{result && !failed && !loading && !error && ('));
});

test('🔴 실패한 교정은 「적용하기」가 막히고, 사용자가 직접 고친 문장만 넣을 수 있다', () => {
  assert.ok(popup.includes('disabled={loading || !!error || !result || (failed && !isEdited)}'));
});

test('🔴 실패한 교정을 고쳐 넣어도 학습하지 않는다 — AI 교정문이 아니라 원문·예시를 고친 것이다', () => {
  const overlay = readFileSync(new URL('../src/content/SaiOverlay.jsx', import.meta.url), 'utf8');
  assert.ok(overlay.includes('applyToTarget(finalText ?? result?.refined, result?.fallback ? null : result?.refined)'));
  assert.ok(popup.includes('{isEdited && learning && !failed && <span'));
});

test('🔴 실패한 교정의 예약(강제·선택)은 직접 고친 문장일 때만 — Low + 퇴근 시간대에서도 고친 문장은 예약으로 나간다', () => {
  assert.ok(popup.includes('onClick={() => onSchedule(textToApply)} disabled={failed && !isEdited}>'));
  assert.ok(popup.includes('disabled={loading || !!error || !result || (failed && !isEdited)}'));
  // 강제 예약 분기에는 여전히 「적용하기」(즉시 넣기)가 없다 — Spec 필수 6.
  const forced = popup.slice(popup.indexOf('isForcedSchedule(result, scheduleInfo) ?'), popup.indexOf(') : (', popup.indexOf('isForcedSchedule(result, scheduleInfo) ?')));
  assert.ok(!forced.includes('onApply'));
});

test('🔴 예약은 팝업에 보이는 문장(고친 문장)을 적어 둔다 — 예전엔 늘 AI 원문이라 고친 내용이 사라졌다', () => {
  const overlay = readFileSync(new URL('../src/content/SaiOverlay.jsx', import.meta.url), 'utf8');
  assert.ok(overlay.includes('const acceptSchedule = async (text) => {'));
  assert.ok(overlay.includes("text: text ?? result?.refined ?? '',"));
});

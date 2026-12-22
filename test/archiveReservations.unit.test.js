/**
 * 보관함 「예약 발송」 섹션 표시 조건 (2026-12-22 실브라우저 버그).
 * 🔴 지키는 것: 무료로 내려가도 이미 걸어 둔 예약은 보이고 지울 수 있어야 한다 —
 *    background 알림은 계속 울리는데 삭제 버튼은 이 섹션에만 있다.
 *    예약 만들기(Pro 전용)는 건드리지 않는다.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const app = readFileSync(new URL('../src/sidepanel/App.jsx', import.meta.url), 'utf8');
const overlay = readFileSync(new URL('../src/content/SaiOverlay.jsx', import.meta.url), 'utf8');

test('🔴 예약이 남아 있으면 무료여도 「예약 발송」 섹션을 보여 준다', () => {
  assert.match(app, /\{\(scheduling \|\| reservations\.length > 0\) && \(\s*<FoldSection title="예약 발송"/);
  assert.doesNotMatch(app, /\{scheduling && \(\s*<FoldSection title="예약 발송"/);
});

test('무료일 때는 새로 못 만드는 이유를 기존 안내 문구로 한 줄 보인다', () => {
  assert.match(app, /\{!scheduling && <p className="hint">새 예약은 만들 수 없어요 — \{PLAN_UPSELL_NOTE\}\.<\/p>\}/);
});

test('예약 만들기는 여전히 Pro 전용이다', () => {
  assert.match(overlay, /onSchedule=\{planFeatures\.scheduling \?/);
});

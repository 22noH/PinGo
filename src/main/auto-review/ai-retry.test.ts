// main/auto-review/ai-retry.test.ts — AI 실행기가 죽어도 리뷰가 나오는지, 재시도하면 안 되는 오류는 그대로 던지는지.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CliCrashError, isCrashExitCode } from '../providers/ai/cli-crash';
import { runWithCrashRetry, type AiMode } from './ai-retry';

const ACCESS_VIOLATION = 3221225477; // 0xC0000005
const crash = (): CliCrashError => CliCrashError.fromExitCode('claude', ACCESS_VIOLATION);

/** 앞에서부터 outcomes 를 하나씩 소비하는 가짜 실행기 */
function harness(outcomes: Array<string | Error>): { modes: AiMode[]; run: (mode: AiMode) => Promise<string> } {
  const modes: AiMode[] = [];
  return {
    modes,
    run: (mode) => {
      modes.push(mode);
      const o = outcomes[modes.length - 1];
      return typeof o === 'string' ? Promise.resolve(o) : Promise.reject(o);
    },
  };
}
const live = (): AbortSignal => new AbortController().signal;

test('종료 코드 분류: Windows 예외 코드만 비정상 종료다', () => {
  assert.equal(isCrashExitCode(ACCESS_VIOLATION), true);
  assert.equal(isCrashExitCode(-1073741819), true, '부호 있는 표기(셸 경유)도 같은 코드');
  assert.equal(isCrashExitCode(3221226505), true, '0xC0000409');
  assert.equal(isCrashExitCode(0), false);
  assert.equal(isCrashExitCode(1), false);
  assert.equal(isCrashExitCode(null), false);
});

test('비정상 종료 메시지는 16진수 코드로 보인다', () => {
  assert.match(crash().message, /claude.*0xC0000005/);
});

test('안 죽으면 한 번만 실행한다', async () => {
  const h = harness(['ok']);
  const r = await runWithCrashRetry({ run: h.run, hasRepo: true, signal: live(), delayMs: 0 });
  assert.deepEqual(r, { text: 'ok', degraded: false });
  assert.deepEqual(h.modes, ['repo']);
});

test('한 번 죽으면 같은 조건(저장소 열람)으로 다시 돌린다', async () => {
  const h = harness([crash(), 'ok']);
  const retries: string[] = [];
  const r = await runWithCrashRetry({
    run: h.run, hasRepo: true, signal: live(), delayMs: 0,
    onRetry: (next, total) => { retries.push(`${next}/${total}`); },
  });
  assert.deepEqual(r, { text: 'ok', degraded: false });
  assert.deepEqual(h.modes, ['repo', 'repo']);
  assert.deepEqual(retries, ['2/3']);
});

test('두 번 죽으면 마지막은 도구 없이 diff 만으로 — 리뷰는 나온다', async () => {
  const h = harness([crash(), crash(), 'light']);
  const r = await runWithCrashRetry({ run: h.run, hasRepo: true, signal: live(), delayMs: 0 });
  assert.deepEqual(r, { text: 'light', degraded: true });
  assert.deepEqual(h.modes, ['repo', 'repo', 'diff']);
});

test('저장소가 원래 없던 리뷰는 diff 재시도여도 degraded 가 아니다', async () => {
  const h = harness([crash(), 'ok']);
  const r = await runWithCrashRetry({ run: h.run, hasRepo: false, signal: live(), delayMs: 0 });
  assert.deepEqual(r, { text: 'ok', degraded: false });
  assert.deepEqual(h.modes, ['diff', 'diff']);
});

test('전부 죽으면 마지막 오류를 던진다', async () => {
  const h = harness([crash(), crash(), crash()]);
  await assert.rejects(
    () => runWithCrashRetry({ run: h.run, hasRepo: true, signal: live(), delayMs: 0 }),
    /0xC0000005/,
  );
  assert.equal(h.modes.length, 3);
});

test('비정상 종료가 아닌 오류(한도 초과·로그인 등)는 재시도하지 않는다', async () => {
  const h = harness([new Error('usage limit reached')]);
  await assert.rejects(
    () => runWithCrashRetry({ run: h.run, hasRepo: true, signal: live(), delayMs: 0 }),
    /usage limit/,
  );
  assert.equal(h.modes.length, 1);
});

test('재시도 대기 중 중단하면 다시 실행하지 않는다', async () => {
  const ctrl = new AbortController();
  const h = harness([crash(), 'should-not-run']);
  const p = runWithCrashRetry({
    run: h.run, hasRepo: true, signal: ctrl.signal, delayMs: 60_000,
    onRetry: () => { setImmediate(() => ctrl.abort()); },
  });
  await assert.rejects(() => p, /중단됨/);
  assert.equal(h.modes.length, 1);
});

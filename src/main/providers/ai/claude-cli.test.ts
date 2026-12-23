// providers/ai/claude-cli.test.ts — 가짜 claude 를 실제로 띄워 비정상 종료·멈춤 처리를 확인한다.
// Windows 예외 종료 코드를 재현해야 하므로 Windows 에서만 돈다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { ClaudeCLIProvider, type IdleLimits } from './claude-cli';
import { COMMAND_TIMEOUT_MS } from './claude-args';
import { CliCrashError } from './cli-crash';

const skip = process.platform !== 'win32';

/** body 를 실행하는 가짜 claude.cmd 로 리뷰 1건을 돌린다 — npm 설치본(.cmd, shell 경유)과 같은 경로 */
async function runFake(body: string, idle?: Partial<IdleLimits>, prompt = 'p'): Promise<{ done?: string; err?: Error; argv: string[] }> {
  const dir = mkdtempSync(path.join(tmpdir(), 'pingo-fake-'));
  const out = path.join(dir, 'argv.json');
  writeFileSync(path.join(dir, 'fake.js'),
    `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));\n`
    + `const say = (o) => console.log(JSON.stringify(o));\n${body}`);
  const cmd = path.join(dir, 'claude.cmd');
  writeFileSync(cmd, `@"${process.execPath}" "%~dp0fake.js" %*\r\n`);
  try {
    const r = await new Promise<{ done?: string; err?: Error }>((resolve) => {
      new ClaudeCLIProvider({ type: 'claude-cli', execPath: cmd }, idle).streamReview(
        prompt, () => undefined, (t) => resolve({ done: t ?? '' }), (err) => resolve({ err }),
      );
    });
    const argv = JSON.parse(await (await import('node:fs/promises')).readFile(out, 'utf-8')) as string[];
    return { ...r, argv };
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* 임시 폴더 */ }
  }
}

test('0xC0000005 로 죽으면 CliCrashError', { skip }, async () => {
  const { err } = await runFake('process.exit(3221225477);');
  assert.ok(err instanceof CliCrashError, String(err));
  assert.match(err.message, /0xC0000005/);
});

test('큰 프롬프트를 읽기 전에 죽어도(EPIPE) 앱 예외 없이 CliCrashError', { skip }, async () => {
  const { err } = await runFake('process.exit(3221225477);', undefined, 'x'.repeat(5_000_000));
  assert.ok(err instanceof CliCrashError, String(err));
});

test('일반 실패(exit 1)는 비정상 종료로 취급하지 않는다', { skip }, async () => {
  const { err } = await runFake('process.exit(1);');
  assert.ok(err && !(err instanceof CliCrashError));
});

test('최종 결과를 받은 뒤 종료하다 죽으면 그 결과를 쓴다', { skip }, async () => {
  const { done, err } = await runFake(
    `say({ type: 'result', result: '리뷰 본문' }); process.exitCode = 3221225477;`,
  );
  assert.equal(err, undefined);
  assert.equal(done, '리뷰 본문');
});

test('출력이 끊긴 채 멈추면 죽이고 CliCrashError 로 알린다', { skip }, async () => {
  const { err } = await runFake('setInterval(() => undefined, 1000);', { quietMs: 1_500, toolMs: 60_000 });
  assert.ok(err instanceof CliCrashError, String(err));
  assert.match(err.message, /응답 없음/);
});

// 20261223 리뷰 서버: 충돌 보고만 찍고 프로세스가 남아, 도구가 도는 줄 알고 1시간 넘게 기다렸다.
// 실제 로그처럼 보고가 여러 조각으로 나뉘어 온다.
const CRASH_REPORT = `
  process.stderr.write('panic(thread 21848): Segmentation fault at address 0xFFFFFFFFFFFFFFF8\\noh no: Bun has cra');
  setTimeout(() => process.stderr.write('shed. This indicates a bug in Bun, not your code.\\n'), 200);`;

test('충돌 보고를 찍고도 종료되지 않으면 바로 죽이고 CliCrashError', { skip }, async () => {
  const started = Date.now();
  const { err } = await runFake(`
    say({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x' }] } });
    ${CRASH_REPORT}
    setInterval(() => undefined, 1000);`, { quietMs: 15_000, toolMs: 15_000, crashMs: 1_000 });
  assert.ok(err instanceof CliCrashError, String(err));
  assert.match(err.message, /충돌/);
  assert.ok(Date.now() - started < 10_000, '응답 없음 제한까지 기다리지 않는다');
});

test('최종 결과를 받은 뒤 충돌하고 종료되지 않으면 그 결과를 쓴다', { skip }, async () => {
  const { done, err } = await runFake(`
    say({ type: 'result', result: '리뷰 본문' });
    ${CRASH_REPORT}
    setInterval(() => undefined, 1000);`, { quietMs: 15_000, toolMs: 15_000, crashMs: 1_000 });
  assert.equal(err, undefined);
  assert.equal(done, '리뷰 본문');
});

test('충돌 보고 뒤 스스로 종료하면 종료 코드로 알린다', { skip }, async () => {
  const { err } = await runFake(`${CRASH_REPORT}
    setTimeout(() => process.exit(3221225477), 500);`, { crashMs: 10_000 });
  assert.ok(err instanceof CliCrashError, String(err));
  assert.match(err.message, /0xC0000005/);
});

test('shell 경유에서도 빈 --tools 값이 claude 까지 전달된다', { skip }, async () => {
  const { argv } = await runFake(`say({ type: 'result', result: 'ok' });`);
  assert.equal(argv[argv.indexOf('--tools') + 1], '');
});

test('도구가 도는 동안의 침묵은 멈춘 게 아니다 — 긴 검색을 끊지 않는다', { skip }, async () => {
  const { done, err } = await runFake(`
    say({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x' }] } });
    setTimeout(() => {
      say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x' }] } });
      say({ type: 'result', result: '끝까지 본 리뷰' });
    }, 8_000);`, { quietMs: 5_000, toolMs: 60_000 });
  assert.equal(err, undefined);
  assert.equal(done, '끝까지 본 리뷰');
});

test('백그라운드 금지·명령 제한 시간이 claude 의 환경변수로 전달된다', { skip }, async () => {
  const { done } = await runFake(`say({ type: 'result', result:
    [process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, process.env.BASH_MAX_TIMEOUT_MS, !!process.env.PATH].join() });`);
  assert.equal(done, `1,${COMMAND_TIMEOUT_MS},true`);
});

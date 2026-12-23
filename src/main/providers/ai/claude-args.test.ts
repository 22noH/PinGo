// providers/ai/claude-args.test.ts — 리뷰용 claude 가 하위 에이전트·MCP 없이, 간격을 두고 도는지.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildClaudeArgs, COMMAND_TIMEOUT_MS, REPO_TOOLS, REVIEW_ENV, THROTTLE_SETTINGS, TOOL_CALL_GAP_SEC,
} from './claude-args';

/** `--flag` 바로 뒤 값 */
const valueOf = (args: string[], flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
};

test('저장소 모드: 도구는 읽기 4종만 — 하위 에이전트/스킬/워크플로가 열리지 않는다', () => {
  const args = buildClaudeArgs({ hasRepo: true, useShell: false });
  assert.equal(valueOf(args, '--tools'), 'Read,Grep,Glob,Bash');
  for (const banned of ['Agent', 'Task', 'Workflow', 'Skill']) {
    assert.ok(!REPO_TOOLS.includes(banned), `${banned} 은 없어야 한다`);
  }
  assert.ok(args.includes('--allowedTools'), '읽기 도구는 묻지 않고 허용');
});

test('diff 모드: 도구를 전부 끈다 (서버 왕복 1번)', () => {
  const args = buildClaudeArgs({ hasRepo: false, useShell: false });
  assert.equal(valueOf(args, '--tools'), '');
  assert.ok(!args.includes('--allowedTools'));
});

test('diff 모드 + shell 경유: 빈 인자가 사라지지 않게 따옴표로 넘긴다', () => {
  assert.equal(valueOf(buildClaudeArgs({ hasRepo: false, useShell: true }), '--tools'), '""');
});

test('사용자 MCP 서버에는 어느 모드에서도 접속하지 않는다', () => {
  for (const hasRepo of [true, false]) {
    assert.ok(buildClaudeArgs({ hasRepo, useShell: false }).includes('--strict-mcp-config'));
  }
});

test('모델/effort/system/settings 파일은 있을 때만 붙는다', () => {
  const bare = buildClaudeArgs({ hasRepo: true, useShell: false });
  for (const f of ['--model', '--effort', '--append-system-prompt-file', '--settings']) {
    assert.ok(!bare.includes(f), f);
  }
  const full = buildClaudeArgs({
    hasRepo: true, useShell: false, model: 'opus', effort: 'max', systemFile: 's.md', settingsFile: 't.json',
  });
  assert.equal(valueOf(full, '--model'), 'opus');
  assert.equal(valueOf(full, '--effort'), 'max');
  assert.equal(valueOf(full, '--append-system-prompt-file'), 's.md');
  assert.equal(valueOf(full, '--settings'), 't.json');
});

test('호출 간격 훅: 모든 도구 호출 전에 쉰다', () => {
  const [entry] = THROTTLE_SETTINGS.hooks.PreToolUse;
  assert.equal(entry.matcher, '*');
  assert.equal(entry.hooks[0].command, `sleep ${TOOL_CALL_GAP_SEC}`);
});

test('명령은 백그라운드로 넘어가지 않고, 10분 제한 없이 끝까지 기다린다', () => {
  assert.equal(REVIEW_ENV.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, '1');
  assert.ok(COMMAND_TIMEOUT_MS > 10 * 60_000);
  assert.equal(REVIEW_ENV.BASH_DEFAULT_TIMEOUT_MS, String(COMMAND_TIMEOUT_MS));
  assert.equal(REVIEW_ENV.BASH_MAX_TIMEOUT_MS, String(COMMAND_TIMEOUT_MS));
});

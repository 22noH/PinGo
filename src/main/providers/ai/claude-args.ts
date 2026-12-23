// providers/ai/claude-args.ts — `claude -p` 인자 조립 (순수 로직)
//
// claude.exe 에 DLL 을 주입하는 보안 프로그램이 깔린 PC 에서는, 하위 에이전트가 병렬로 돌거나
// 짧은 도구 호출이 몰리면 claude 가 0xC0000005 로 죽는다(20261222 리포트). 보안 프로그램은
// 건드리지 않고 claude 쪽 호출량을 줄인다:
//   - --tools            화이트리스트. --allowedTools 는 "묻지 않고 허용" 일 뿐 제한이 아니라서
//                        하위 에이전트·워크플로·스킬이 그대로 열려 있었다.
//   - --strict-mcp-config 사용자 MCP 서버(수십 곳)에 접속하지 않는다. 리뷰에는 쓰지 않는다.
//   - PreToolUse 훅       도구 호출마다 잠깐 쉬어 서버 왕복이 몰리지 않게 한다.

/** 저장소 열람 리뷰에 여는 도구 — 읽기 전용. Bash 는 아래 허용 패턴(git 조회)만 통과한다. */
export const REPO_TOOLS: readonly string[] = ['Read', 'Grep', 'Glob', 'Bash'];

const REPO_ALLOWED: readonly string[] = [
  'Read', 'Grep', 'Glob',
  'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git status:*)',
];

/** 도구 호출 사이 최소 간격(초) */
export const TOOL_CALL_GAP_SEC = 3;

/** `--settings` 로 넘기는 호출 간격 훅. `sleep N` 은 훅 셸이 Git Bash 든 PowerShell 이든 통한다. */
export const THROTTLE_SETTINGS = {
  hooks: {
    PreToolUse: [
      { matcher: '*', hooks: [{ type: 'command', command: `sleep ${TOOL_CALL_GAP_SEC}`, timeout: 30 }] },
    ],
  },
};

/** 명령 하나가 돌 수 있는 최대 시간 — 큰 저장소의 이력 검색은 10분(CLI 기본 상한)을 넘긴다 */
export const COMMAND_TIMEOUT_MS = 60 * 60_000;

/**
 * claude 에 더해 주는 환경변수. 백그라운드를 끄지 않으면 CLI 가 긴 명령을 뒤로 넘기고 리뷰를 먼저
 * 끝낸 뒤 10분만 기다리다 끊어서, 덜 확인한 리뷰가 나온다(20261223 리포트).
 */
export const REVIEW_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  BASH_DEFAULT_TIMEOUT_MS: String(COMMAND_TIMEOUT_MS),
  BASH_MAX_TIMEOUT_MS: String(COMMAND_TIMEOUT_MS),
};

export interface ClaudeArgsInput {
  /** 클론한 저장소에서 실행하는지 — false 면 도구를 전부 끄고 프롬프트만으로 답하게 한다 */
  hasRepo: boolean;
  /** .cmd 경유 실행 — 빈 인자가 사라지므로 따옴표를 직접 붙인다 */
  useShell: boolean;
  model?: string;
  effort?: string;
  systemFile?: string;
  settingsFile?: string;
}

export function buildClaudeArgs(o: ClaudeArgsInput): string[] {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config'];
  if (o.model) args.push('--model', o.model);
  if (o.effort) args.push('--effort', o.effort);
  if (o.hasRepo) {
    // 허용 목록이 없으면 -p(비대화) 모드에서 도구 사용이 막혀 "확인하지 못한 파일" 로만 끝난다.
    args.push('--tools', REPO_TOOLS.join(','), '--allowedTools', ...REPO_ALLOWED);
  } else {
    args.push('--tools', o.useShell ? '""' : '');
  }
  if (o.systemFile) args.push('--append-system-prompt-file', o.systemFile);
  if (o.settingsFile) args.push('--settings', o.settingsFile);
  return args;
}

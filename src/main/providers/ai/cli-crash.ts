// providers/ai/cli-crash.ts — AI 실행기(CLI)가 스스로 끝난 게 아니라 죽거나 멈춘 경우의 구분
//
// 한도 초과·로그인 만료 같은 오류는 다시 돌려도 같지만, 비정상 종료는 다시 돌리면 대개 된다.
// 호출부(auto-review/ai-retry.ts)가 이 타입만 보고 재시도한다.
import { spawn, type ChildProcess } from 'child_process';
import log from 'electron-log';

/** Windows 예외 종료 코드(NTSTATUS 오류)의 시작 — 0xC0000005 = 접근 위반 */
const NTSTATUS_ERROR_MIN = 0xc0000000;

export function isCrashExitCode(code: number | null): boolean {
  // 셸을 거치면 같은 코드가 음수로 올 수 있어 부호 없는 값으로 맞춘다
  return code !== null && (code >>> 0) >= NTSTATUS_ERROR_MIN;
}

export class CliCrashError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliCrashError';
  }

  static fromExitCode(cli: string, code: number): CliCrashError {
    const hex = (code >>> 0).toString(16).toUpperCase().padStart(8, '0');
    return new CliCrashError(`${cli} 비정상 종료 (0x${hex})`);
  }
}

/**
 * 프로세스와 그 자식까지 죽인다. .cmd 경유로 띄우면 kill() 은 cmd.exe 만 죽이고
 * 정작 멈춘 claude 는 남는다.
 */
export function killTree(proc: ChildProcess): void {
  if (process.platform !== 'win32' || proc.pid === undefined) {
    proc.kill('SIGTERM');
    return;
  }
  const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  killer.on('error', (err) => {
    log.warn(`cli-crash: taskkill 실패 — 직접 종료: ${err.message}`);
    proc.kill('SIGTERM');
  });
}

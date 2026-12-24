// providers/ai/claude-cli.ts — Claude CLI 스트리밍 실행 (stream-json)
import { spawn, spawnSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import log from 'electron-log';
import type {
  AIAvailabilityTestResult,
  ClaudeCLIConfig,
} from '../../../shared/types';
import { CLAUDE_INSTALL_URL } from '../../../shared/constants';
import type { AIProvider, AIStreamHandle } from './ai-provider';
import { buildClaudeArgs, COMMAND_TIMEOUT_MS, REVIEW_ENV, THROTTLE_SETTINGS } from './claude-args';
import { createStreamJsonParser, formatToolCounts } from './claude-stream-json';
import { CliCrashError, hasCrashReport, isCrashExitCode, killTree } from './cli-crash';
import { resolveCliExecPath, needsShell } from './cli-resolver';

/**
 * 이 시간 동안 출력이 한 줄도 없으면 멈춘 것으로 보고 죽인다 — 안 그러면 리뷰 자리와 클론 슬롯을
 * 무한정 쥔다(20261222: 검증 1건이 2시간 넘게 진행 중).
 */
export interface IdleLimits {
  /** 모델의 답을 기다릴 때 — max effort 의 긴 사고는 넘길 만큼 길게 */
  quietMs: number;
  /** 명령이 도는 중일 때 — 명령 자체의 제한보다 길어야 긴 검색을 끊지 않는다 */
  toolMs: number;
  /** 충돌 보고를 찍은 뒤 스스로 종료하기를 기다릴 때 — 정상이면 1초쯤이면 끝난다 */
  crashMs: number;
}
const IDLE_LIMITS: IdleLimits = {
  quietMs: 30 * 60_000,
  toolMs: COMMAND_TIMEOUT_MS + 10 * 60_000,
  crashMs: 10_000,
};

/**
 * system 지시문과 설정(호출 간격 훅)을 임시 파일로 써서 경로로 넘긴다.
 * 인자로 직접 주면 Windows 에서 .cmd 경유(shell) 실행 시 줄바꿈·따옴표에 깨진다.
 * @returns 파일 경로와 정리 함수. 쓰기 실패면 null — system 은 프롬프트 앞머리로 폴백.
 */
function writeArgFiles(system?: string): { system?: string; settings: string; cleanup: () => void } | null {
  try {
    const dir = mkdtempSync(path.join(tmpdir(), 'pingo-sys-'));
    const settings = path.join(dir, 'settings.json');
    writeFileSync(settings, JSON.stringify(THROTTLE_SETTINGS), 'utf-8');
    const file = path.join(dir, 'system.md');
    if (system) writeFileSync(file, system, 'utf-8');
    return {
      system: system ? file : undefined,
      settings,
      cleanup: (): void => {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* 임시 파일 — 무시 */ }
      },
    };
  } catch (err) {
    log.warn(`claude-cli: 인자 파일 생성 실패 — 프롬프트 앞머리로 폴백: ${String(err)}`);
    return null;
  }
}

export class ClaudeCLIProvider implements AIProvider {
  readonly config: ClaudeCLIConfig;
  private readonly idle: IdleLimits;

  constructor(config: ClaudeCLIConfig, idle: Partial<IdleLimits> = {}) {
    this.config = config;
    this.idle = { ...IDLE_LIMITS, ...idle };
  }

  streamReview(
    prompt: string,
    onChunk: (text: string) => void,
    onDone: (finalText?: string) => void,
    onError: (err: Error) => void,
    cwd?: string,
    system?: string,
  ): AIStreamHandle {
    const execPath = resolveCliExecPath('claude', this.config.execPath);
    const useShell = needsShell(execPath);

    const model = (this.config.model ?? '').trim();
    const effort = (this.config.effort ?? '').trim();
    // 역할·한국어·양식 지시는 시스템 프롬프트에 덧붙인다. 사용자 메시지(diff 수만 자)에 섞어
    // 보내면 CLI 자체 시스템 프롬프트(영어·간결체)에 밀려 영어 리뷰가 나온다.
    const files = writeArgFiles(system);
    const args = buildClaudeArgs({
      hasRepo: cwd !== undefined, useShell, model, effort,
      systemFile: files?.system, settingsFile: files?.settings,
    });
    const stdinText = system && !files ? `${system}\n\n${prompt}` : prompt;

    log.info(
      `claude-cli: spawning ${execPath}${useShell ? ' (via shell)' : ''} ` +
      `model=${model || '(default)'} effort=${effort || '(default)'}` +
      `${cwd ? ` cwd=${cwd}` : ' tools=off'}${files?.system ? ' system=file' : ''}`,
    );

    const startedAt = Date.now();
    const proc = spawn(
      execPath,
      args,
      { stdio: ['pipe', 'pipe', 'pipe'], shell: useShell, cwd, env: { ...process.env, ...REVIEW_ENV } },
    );

    let aborted = false;
    let errored = false;
    let lineBuffer = '';

    const parser = createStreamJsonParser({
      onChunk,
      onError: (err): void => {
        errored = true;
        onError(err);
      },
      onSkip: (line): void => {
        log.debug(`claude-cli: non-JSON line skipped: ${line.slice(0, 200)}`);
      },
    });

    let idleTimer: NodeJS.Timeout | undefined;
    const armIdleTimer = (): void => {
      clearTimeout(idleTimer);
      const limitMs = parser.toolRunning() ? this.idle.toolMs : this.idle.quietMs;
      idleTimer = setTimeout(() => {
        if (aborted || errored) return;
        errored = true;
        const min = Math.round(limitMs / 60_000);
        log.warn(`claude-cli: ${min}분간 출력 없음 — 강제 종료 (pid=${proc.pid ?? '-'})`);
        killTree(proc);
        onError(new CliCrashError(`claude 응답 없음 (${min}분) — 강제 종료`));
      }, limitMs);
    };
    armIdleTimer();

    let crashTimer: NodeJS.Timeout | undefined;
    const armCrashTimer = (): void => {
      crashTimer = setTimeout(() => {
        if (aborted || errored) return;
        errored = true; // 뒤이어 오는 close 가 다시 보고하지 않게
        clearTimeout(idleTimer);
        log.warn(`claude-cli: 충돌 후 종료되지 않음 — 강제 종료 (pid=${proc.pid ?? '-'})`);
        killTree(proc);
        const final = parser.finalText();
        if (final !== undefined) onDone(final);
        else onError(new CliCrashError('claude 충돌 후 종료되지 않음 — 강제 종료'));
      }, this.idle.crashMs);
    };

    proc.stdout.on('data', (data: Buffer) => {
      lineBuffer += data.toString('utf-8');
      const lines = lineBuffer.split('\n');
      lineBuffer = lines.pop() ?? '';
      for (const line of lines) parser.handleLine(line);
      armIdleTimer(); // 도구가 도는 중인지 반영하려고 줄을 처리한 뒤에
    });

    let stderrTail = '';
    proc.stderr.on('data', (data: Buffer) => {
      const text = data.toString('utf-8');
      log.warn(`claude-cli[stderr]: ${text.trim()}`);
      stderrTail = (stderrTail + text).slice(-4_000); // 보고가 여러 조각으로 나뉘어 온다
      if (crashTimer === undefined && hasCrashReport(stderrTail)) armCrashTimer();
    });

    proc.on('error', (err: NodeJS.ErrnoException) => {
      errored = true;
      clearTimeout(idleTimer);
      clearTimeout(crashTimer);
      files?.cleanup();
      if (err.code === 'ENOENT') {
        onError(
          new Error(
            `Claude CLI가 설치되지 않았습니다. ${CLAUDE_INSTALL_URL} 에서 설치하세요.`,
          ),
        );
      } else {
        log.error(`claude-cli: spawn error: ${err.message}`);
        onError(err);
      }
    });

    proc.on('close', (code: number | null) => {
      clearTimeout(idleTimer);
      clearTimeout(crashTimer);
      files?.cleanup();
      if (lineBuffer.length > 0) {
        parser.handleLine(lineBuffer);
        lineBuffer = '';
      }
      // 충돌·중단으로 끝난 실행도 남긴다 — 리뷰마다 도구를 몇 번 불렀는지 비교하는 기준이다
      log.info(`claude-cli: 끝 — ${Math.round((Date.now() - startedAt) / 1000)}초, ${formatToolCounts(parser.toolCounts())}`);
      if (aborted) {
        log.info('claude-cli: aborted by user');
        return;
      }
      if (errored) return;
      const final = parser.finalText();
      const crashed = isCrashExitCode(code);
      if (crashed) log.warn(`claude-cli: 비정상 종료 code=${code ?? 'null'} 최종 결과 ${final === undefined ? '없음' : '있음'}`);
      // 최종 결과까지 받아 놓고 종료하다 죽은 경우는 성공으로 친다
      if (code === 0 || (crashed && final !== undefined)) {
        if (final !== undefined && final !== parser.streamedText()) {
          log.info(`claude-cli: 도구 사용 중 진행 서술 ${parser.streamedText().length - final.length}자 제외 — result 텍스트를 본문으로`);
        }
        onDone(final);
      } else if (crashed && code !== null) {
        onError(CliCrashError.fromExitCode('claude', code));
      } else {
        onError(new Error(`claude exited with code ${code ?? 'null'}`));
      }
    });

    // 프롬프트를 다 읽기 전에 claude 가 죽으면 EPIPE 가 온다 — 안 받으면 앱 전체의 예외가 된다.
    // 결과 보고는 close 가 한다.
    proc.stdin.on('error', (err) => log.warn(`claude-cli: stdin 오류: ${err.message}`));
    try {
      proc.stdin.write(stdinText, 'utf-8');
      proc.stdin.end();
    } catch (err) {
      errored = true;
      onError(err instanceof Error ? err : new Error('stdin write failed'));
      proc.kill('SIGTERM');
    }

    return {
      abort: (): void => {
        if (proc.exitCode !== null) return;
        aborted = true;
        clearTimeout(idleTimer);
        clearTimeout(crashTimer);
        killTree(proc);
        log.info('claude-cli: 중단 요청 — 프로세스 종료');
      },
    };
  }

  async testAvailability(): Promise<AIAvailabilityTestResult> {
    const execPath = resolveCliExecPath('claude', this.config.execPath);
    const useShell = needsShell(execPath);
    log.info(`claude-cli: testAvailability → ${execPath}${useShell ? ' (shell)' : ''}`);
    try {
      const res = spawnSync(execPath, ['--version'], {
        timeout: 8_000,
        encoding: 'utf-8',
        shell: useShell,
      });
      if (res.error) {
        const err = res.error as NodeJS.ErrnoException;
        if (err.code === 'ENOENT') {
          return {
            success: false,
            error:
              `Claude CLI 실행 파일을 찾지 못했습니다 (시도 경로: ${execPath}). ` +
              `설정에서 전체 경로를 지정하거나 ${CLAUDE_INSTALL_URL} 에서 설치하세요.`,
          };
        }
        return { success: false, error: `${err.message} (경로: ${execPath})` };
      }
      if (res.status !== 0) {
        const stderr = (res.stderr || '').trim().slice(0, 200);
        return {
          success: false,
          error: `exit code ${res.status ?? 'null'}${stderr ? ` — ${stderr}` : ''} (경로: ${execPath})`,
        };
      }
      const version = (res.stdout || '').trim() || 'unknown';
      return { success: true, version: `${version} (${execPath})` };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : 'unknown error',
      };
    }
  }
}

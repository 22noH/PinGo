// main/auto-review/ai-retry.ts — AI 실행기가 죽어도 리뷰가 나오게 하는 재시도 (순수 로직)
//
// 저장소를 열람하며 2번 시도하고, 그래도 죽으면 마지막은 도구 없이 diff 만으로 돌린다.
// 도구를 안 쓰면 서버 왕복이 한 번뿐이라, 호출이 몰려 죽는 PC 에서도 끝까지 간다.
import { CliCrashError } from '../providers/ai/cli-crash';

/** repo = 클론을 열람하며 / diff = 프롬프트에 넣은 diff 만으로 */
export type AiMode = 'repo' | 'diff';

const RETRY_DELAY_MS = 15_000;

export interface CrashRetryOptions {
  run: (mode: AiMode) => Promise<string>;
  hasRepo: boolean;
  signal: AbortSignal;
  /** 다시 돌리기 직전 — next 번째 시도 / 전체 횟수 */
  onRetry?: (next: number, total: number, err: CliCrashError) => void;
  delayMs?: number;
}

export interface CrashRetryResult {
  text: string;
  /** 저장소가 있는데도 diff 만으로 끝낸 결과 — 댓글에 그 사실을 밝힌다 */
  degraded: boolean;
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('중단됨'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function runWithCrashRetry(o: CrashRetryOptions): Promise<CrashRetryResult> {
  const modes: AiMode[] = o.hasRepo ? ['repo', 'repo', 'diff'] : ['diff', 'diff', 'diff'];
  for (let i = 0; ; i++) {
    if (o.signal.aborted) throw new Error('중단됨');
    try {
      return { text: await o.run(modes[i]), degraded: o.hasRepo && modes[i] === 'diff' };
    } catch (err) {
      if (o.signal.aborted || !(err instanceof CliCrashError) || i === modes.length - 1) throw err;
      o.onRetry?.(i + 2, modes.length, err);
      await wait(o.delayMs ?? RETRY_DELAY_MS, o.signal);
    }
  }
}

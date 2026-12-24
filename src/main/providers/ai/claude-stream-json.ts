// providers/ai/claude-stream-json.ts — Claude CLI `--output-format stream-json` 파싱 (순수 로직)
//
// 도구를 허용하고 돌리면(자동 리뷰: 클론 디렉터리에서 Read/Grep/git) CLI 는 도구 호출 사이의
// 진행 서술("I'll start by looking at…")도 assistant 텍스트로 내보낸다. 이걸 전부 이어 붙이면
// 리뷰 댓글 앞머리에 영어 서술이 붙는다(20260914 리포트). result 이벤트의 텍스트가 최종 답변이므로
// 스트리밍은 그대로 하되, 완료 시점엔 finalText() 를 리뷰 본문으로 쓴다.
//
// result 는 여러 번 올 수 있다. 답변 뒤에 백그라운드 명령이 끝나거나 끊기면 CLI 가 모델을 다시 불러
// 추신을 받는다. 마지막 것만 쓰면 리뷰가 추신으로 덮이므로 온 순서대로 이어 붙인다.

interface ContentBlock {
  type: string;
  text?: string;
  /** tool_use 의 도구 이름 */
  name?: string;
  /** tool_use 의 id / tool_result 가 가리키는 tool_use 의 id */
  id?: string;
  tool_use_id?: string;
}

interface StreamJsonEvent {
  type: string;
  subtype?: string;
  text?: string;
  message?: { content?: ContentBlock[] | string };
  result?: string;
  is_error?: boolean;
  error?: { message?: string };
}

export interface StreamJsonParser {
  /** stdout 한 줄 처리 */
  handleLine(line: string): void;
  /** result 이벤트의 최종 텍스트(여러 번 왔으면 전부) — 아직 안 왔으면 undefined */
  finalText(): string | undefined;
  /** 지금까지 onChunk 로 내보낸 텍스트 전체 */
  streamedText(): string;
  /** 에러 이벤트가 있었는지 */
  errored(): boolean;
  /** 도구 호출의 결과를 기다리는 중인지 — 이때의 침묵은 멈춘 게 아니라 명령이 도는 것이다 */
  toolRunning(): boolean;
  /** 지금까지 부른 도구의 이름별 횟수 */
  toolCounts(): Record<string, number>;
}

/** 로그용 표기 — 예: `도구 18회 (Read 9, Grep 6, Bash 3)`. 많은 순, 같으면 이름순 */
export function formatToolCounts(counts: Record<string, number>): string {
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  if (entries.length === 0) return '도구 0회';
  const total = entries.reduce((sum, [, n]) => sum + n, 0);
  return `도구 ${total}회 (${entries.map(([name, n]) => `${name} ${n}`).join(', ')})`;
}

export function createStreamJsonParser(cb: {
  onChunk: (text: string) => void;
  onError: (err: Error) => void;
  /** JSON 이 아닌 줄 (디버그 로그용, 선택) */
  onSkip?: (line: string) => void;
}): StreamJsonParser {
  let streamed = '';
  const results: string[] = [];
  const runningTools = new Set<string>();
  const countedTools = new Set<string>();
  const counts: Record<string, number> = {};
  let errored = false;

  const emit = (text: string): void => {
    streamed += text;
    cb.onChunk(text);
  };

  const countTool = (c: ContentBlock): void => {
    if (c.id) {
      runningTools.add(c.id);
      // 같은 호출이 여러 이벤트에 실려 와도 한 번만 센다
      if (countedTools.has(c.id)) return;
      countedTools.add(c.id);
    }
    const name = c.name ?? '기타';
    counts[name] = (counts[name] ?? 0) + 1;
  };

  const handleLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event: StreamJsonEvent;
    try {
      event = JSON.parse(trimmed) as StreamJsonEvent;
    } catch {
      cb.onSkip?.(trimmed);
      return;
    }
    // 1) assistant 메시지의 content 블록에서 텍스트 추출 (실제 Claude CLI stream-json 포맷)
    const content = event.message?.content;
    if (event.type === 'assistant' && Array.isArray(content)) {
      for (const c of content) {
        if (c.type === 'text' && typeof c.text === 'string' && c.text.length > 0) emit(c.text);
        if (c.type === 'tool_use') countTool(c);
      }
      return;
    }
    if (event.type === 'user' && Array.isArray(content)) {
      for (const c of content) if (c.type === 'tool_result' && c.tool_use_id) runningTools.delete(c.tool_use_id);
      return;
    }
    // 2) 레거시/단순 포맷: {type: 'text', text: '...'}
    if (event.type === 'text' && typeof event.text === 'string') {
      emit(event.text);
      return;
    }
    // 3) result — 에러면 전달, 아니면 최종 텍스트 확보. 청크가 없었다면 그것을 유일한 청크로.
    if (event.type === 'result') {
      if (event.is_error) {
        errored = true;
        cb.onError(new Error(event.error?.message ?? event.result ?? 'Claude CLI 오류'));
        return;
      }
      if (typeof event.result === 'string' && event.result.length > 0) {
        if (!results.includes(event.result)) results.push(event.result);
        if (streamed.length === 0) emit(event.result);
      }
      return;
    }
    // 4) 독립 error 이벤트
    if (event.type === 'error') {
      errored = true;
      cb.onError(new Error(event.error?.message ?? 'Claude CLI 오류'));
    }
  };

  return {
    handleLine,
    finalText: () => (results.length > 0 ? results.join('\n\n') : undefined),
    streamedText: () => streamed,
    errored: () => errored,
    toolRunning: () => runningTools.size > 0,
    toolCounts: () => ({ ...counts }),
  };
}

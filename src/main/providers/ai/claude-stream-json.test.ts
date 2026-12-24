// providers/ai/claude-stream-json.test.ts — stream-json 파싱: 도구 사용 중 진행 서술을 리뷰 본문으로
// 잘못 잇지 않고, result 의 최종 텍스트를 리뷰로 삼는지.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStreamJsonParser, formatToolCounts } from './claude-stream-json';

const ev = (o: unknown): string => JSON.stringify(o);
const assistantText = (text: string): string =>
  ev({ type: 'assistant', message: { content: [{ type: 'text', text }] } });

function harness() {
  const chunks: string[] = [];
  const errors: string[] = [];
  const parser = createStreamJsonParser({
    onChunk: (t) => { chunks.push(t); },
    onError: (e) => { errors.push(e.message); },
  });
  return { parser, chunks, errors };
}

test('assistant 텍스트는 스트리밍 청크로 내보낸다', () => {
  const h = harness();
  h.parser.handleLine(assistantText('## 종합 평가'));
  h.parser.handleLine(assistantText('\n문제 없음'));
  assert.deepEqual(h.chunks, ['## 종합 평가', '\n문제 없음']);
  assert.equal(h.errors.length, 0);
});

test('도구 사용 뒤 최종 답변이 오면 result 의 텍스트가 최종본이다 (진행 서술 제외)', () => {
  const h = harness();
  h.parser.handleLine(assistantText("I'll start by looking at the controller file."));
  h.parser.handleLine(ev({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } }));
  h.parser.handleLine(ev({ type: 'user', message: { content: [{ type: 'tool_result' }] } }));
  h.parser.handleLine(assistantText('## 종합 평가\n✅ 머지 가능'));
  h.parser.handleLine(ev({ type: 'result', subtype: 'success', result: '## 종합 평가\n✅ 머지 가능' }));
  assert.equal(h.parser.finalText(), '## 종합 평가\n✅ 머지 가능');
  assert.equal(h.parser.streamedText(), "I'll start by looking at the controller file.## 종합 평가\n✅ 머지 가능");
});

test('도구 사용 없이 끝나면 최종본과 스트리밍 텍스트가 같다', () => {
  const h = harness();
  h.parser.handleLine(assistantText('리뷰 본문'));
  h.parser.handleLine(ev({ type: 'result', subtype: 'success', result: '리뷰 본문' }));
  assert.equal(h.parser.finalText(), '리뷰 본문');
  assert.equal(h.parser.streamedText(), '리뷰 본문');
});

test('청크가 하나도 없었으면 result 텍스트를 청크로 내보낸다', () => {
  const h = harness();
  h.parser.handleLine(ev({ type: 'result', subtype: 'success', result: '늦게 온 본문' }));
  assert.deepEqual(h.chunks, ['늦게 온 본문']);
});

test('result 가 에러면 onError', () => {
  const h = harness();
  h.parser.handleLine(ev({ type: 'result', is_error: true, result: '한도 초과' }));
  assert.deepEqual(h.errors, ['한도 초과']);
  assert.equal(h.parser.errored(), true);
});

test('JSON 이 아닌 줄과 빈 줄은 무시한다', () => {
  const h = harness();
  h.parser.handleLine('');
  h.parser.handleLine('not json');
  assert.equal(h.chunks.length, 0);
  assert.equal(h.errors.length, 0);
});

// 백그라운드 명령이 끝나거나 끊기면 CLI 가 답변을 한 번 더 보낸다. 마지막 것만 쓰면 리뷰 본문이 사라지고
// "리뷰 내용은 그대로입니다" 라는 추신만 댓글로 달린다(20261223 리포트).
test('result 가 여러 번 오면 전부 본문에 남긴다 — 추신이 리뷰를 덮지 않는다', () => {
  const p = createStreamJsonParser({ onChunk: () => undefined, onError: () => undefined });
  p.handleLine(JSON.stringify({ type: 'result', result: '## 종합 평가\n본문' }));
  p.handleLine(JSON.stringify({ type: 'result', result: '검색이 중단됐지만 판정은 그대로입니다.' }));
  assert.equal(p.finalText(), '## 종합 평가\n본문\n\n검색이 중단됐지만 판정은 그대로입니다.');
});

test('같은 result 가 반복되면 한 번만 남긴다', () => {
  const p = createStreamJsonParser({ onChunk: () => undefined, onError: () => undefined });
  for (let i = 0; i < 2; i++) p.handleLine(JSON.stringify({ type: 'result', result: '본문' }));
  assert.equal(p.finalText(), '본문');
});

test('도구 실행 중인지 안다 — 결과가 올 때까지 true', () => {
  const p = createStreamJsonParser({ onChunk: () => undefined, onError: () => undefined });
  assert.equal(p.toolRunning(), false);
  p.handleLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a' }, { type: 'tool_use', id: 'b' }] } }));
  assert.equal(p.toolRunning(), true);
  p.handleLine(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a' }] } }));
  assert.equal(p.toolRunning(), true, '아직 b 가 남았다');
  p.handleLine(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b' }] } }));
  assert.equal(p.toolRunning(), false);
});

test('도구 호출을 이름별로 센다 — 같은 id 는 한 번만', () => {
  const h = harness();
  const use = (id: string, name: string): string =>
    ev({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name }] } });
  for (const [id, name] of [['a', 'Read'], ['b', 'Grep'], ['b', 'Grep'], ['c', 'Read']]) h.parser.handleLine(use(id, name));
  assert.deepEqual(h.parser.toolCounts(), { Read: 2, Grep: 1 });
});

test('도구 횟수 표기 — 많은 순, 같으면 이름순', () => {
  assert.equal(formatToolCounts({}), '도구 0회');
  assert.equal(formatToolCounts({ Grep: 6, Read: 9, Bash: 3 }), '도구 18회 (Read 9, Grep 6, Bash 3)');
  assert.equal(formatToolCounts({ Read: 2, Bash: 2 }), '도구 4회 (Bash 2, Read 2)');
});

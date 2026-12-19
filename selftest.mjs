import assert from 'node:assert/strict';
import {
  ResponsesEmitter,
  ChatStreamEmitter,
  parseResponsesMessages,
  parseResponsesTools,
  parseChatMessages,
  parseChatTools,
  buildDriverInput,
  loadCore
} from './server.mjs';

function fakeRes() {
  const chunks = [];
  return {
    writableEnded: false,
    chunks,
    write(s) {
      chunks.push(s);
      return true;
    },
    end() {
      this.writableEnded = true;
    }
  };
}

function parseSse(chunks) {
  const events = [];
  for (const chunk of chunks) {
    for (const block of chunk.split('\n\n')) {
      if (block.trim() === '') continue;
      let name = null;
      let data = null;
      for (const line of block.split('\n')) {
        if (line.startsWith('event: ')) name = line.slice(7);
        else if (line.startsWith('data: ')) data = JSON.parse(line.slice(6));
      }
      if (name) events.push({ name, data });
    }
  }
  return events;
}

// 1. Responses 输入解析
const msgs = parseResponsesMessages({
  instructions: 'You are Codex.',
  input: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
    { type: 'reasoning', id: 'rs_1', encrypted_content: 'ENC', summary: [] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] },
    { type: 'function_call', call_id: 'call_1', name: 'shell', arguments: '{"cmd":"ls"}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'again' }] }
  ]
});
assert.equal(msgs.length, 5);
assert.deepEqual(msgs[0], { role: 'system', text: 'You are Codex.' });
assert.equal(msgs[1].role, 'user');
assert.equal(msgs[2].role, 'assistant');
assert.equal(msgs[2].text, 'hello');
assert.equal(msgs[2].toolCalls.length, 1);
assert.equal(msgs[2].toolCalls[0].name, 'shell');
assert.equal(msgs[2].replayState.protocol, 'openai/responses');
assert.equal(msgs[2].replayState.reasoningItems.length, 1);
assert.equal(msgs[3].role, 'tool');
assert.equal(msgs[3].toolCallId, 'call_1');
assert.equal(msgs[4].role, 'user');
console.log('ok  parseResponsesMessages');

// 2. 工具解析
const tools = parseResponsesTools({
  tools: [
    { type: 'function', name: 'shell', description: 'run', parameters: { type: 'object', properties: {} } },
    { type: 'custom', name: 'apply_patch' }
  ]
});
assert.equal(tools.length, 1);
assert.equal(tools[0].name, 'shell');
console.log('ok  parseResponsesTools');

// 3. Responses 流式输出
const res = fakeRes();
const em = new ResponsesEmitter(res, { model: 'qwen3-max', responseId: 'resp_test' });
em.start();
em.reasoningDelta('think');
em.textDelta('Hel');
em.textDelta('lo');
em.toolDelta({ slotIndex: 0, id: 'call_9', name: 'shell', argumentsDelta: '{"a":' });
em.toolDelta({ slotIndex: 0, argumentsDelta: '1}' });
em.setUsage({ inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheReadTokens: 2, reasoningTokens: 1 });
em.finish('tool-calls', { protocol: 'openai/responses', reasoningItems: [{ type: 'reasoning', id: 'rs_x', encrypted_content: 'ENC' }] });
const events = parseSse(res.chunks);
const names = events.map((e) => e.name);
for (const need of [
  'response.created',
  'response.output_item.added',
  'response.reasoning_summary_text.delta',
  'response.output_text.delta',
  'response.function_call_arguments.delta',
  'response.completed'
]) {
  assert.ok(names.includes(need), '缺少事件 ' + need);
}
const completed = events.find((e) => e.name === 'response.completed').data.response;
assert.equal(completed.status, 'completed');
assert.equal(completed.output.length, 3);
assert.equal(completed.output[0].type, 'reasoning');
assert.equal(completed.output[0].encrypted_content, 'ENC');
assert.equal(completed.output[1].type, 'message');
assert.equal(completed.output[1].content[0].text, 'Hello');
assert.equal(completed.output[2].type, 'function_call');
assert.equal(completed.output[2].call_id, 'call_9');
assert.equal(completed.output[2].arguments, '{"a":1}');
assert.equal(completed.usage.input_tokens, 10);
assert.equal(completed.usage.output_tokens, 5);
const doneIdx = events.findIndex((e) => e.name === 'response.output_item.done' && e.data.item.type === 'reasoning');
assert.ok(doneIdx > 0, 'reasoning 的 output_item.done 应当发出');
console.log('ok  ResponsesEmitter');

// 4. Chat Completions 流式输出
const cres = fakeRes();
const cem = new ChatStreamEmitter(cres, 'qwen3-max', 'chatcmpl_test');
cem.start();
cem.textDelta('hi');
cem.toolDelta({ slotIndex: 0, id: 'call_1', name: 'shell', argumentsDelta: '{}' });
cem.setUsage({ inputTokens: 3, outputTokens: 2, totalTokens: 5 });
cem.finish('tool-calls');
const chatChunks = cres.chunks.join('').split('\n\n').filter((b) => b.startsWith('data: '));
const last = chatChunks[chatChunks.length - 1];
assert.equal(last.trim(), 'data: [DONE]');
const payloads = chatChunks.slice(0, -1).map((b) => JSON.parse(b.slice(6)));
assert.ok(payloads.some((p) => p.choices?.[0]?.delta?.content === 'hi'));
assert.ok(payloads.some((p) => p.choices?.[0]?.delta?.tool_calls?.[0]?.function?.name === 'shell'));
assert.ok(payloads.some((p) => p.choices?.[0]?.finish_reason === 'tool_calls'));
console.log('ok  ChatStreamEmitter');

// 5. Chat 输入解析
const chatMsgs = parseChatMessages({
  messages: [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'shell', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'done' }
  ]
});
assert.equal(chatMsgs.length, 4);
assert.equal(chatMsgs[0].role, 'system');
assert.equal(chatMsgs[2].toolCalls[0].name, 'shell');
assert.equal(chatMsgs[3].toolCallId, 'c1');
assert.equal(parseChatTools({ tools: [{ type: 'function', function: { name: 'shell', parameters: {} } }] }).length, 1);
console.log('ok  parseChatMessages / parseChatTools');

// 6. Driver 输入构造
const core = await loadCore();
const entry = {
  id: 'qwen3-max',
  format: 'openai/responses',
  isReasoning: true,
  defaultReasoningEffort: 'high',
  maxTokens: 8192,
  supportsImages: true,
  contextWindow: 1000000
};
const input = buildDriverInput(core, entry, {
  messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
  tools: [],
  body: { reasoning: { effort: 'low' }, max_output_tokens: 1024 },
  sessionId: 'sess-1'
});
assert.equal(input.model, 'qwen3-max');
assert.equal(input.isReasoning, true);
assert.equal(input.reasoningEffort, 'low');
assert.equal(input.maxOutputTokens, 1024);
assert.equal(input.sessionId, 'sess-1');
console.log('ok  buildDriverInput');

console.log('\n全部自检通过');
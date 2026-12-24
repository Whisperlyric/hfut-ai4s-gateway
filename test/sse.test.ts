import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSseEvents, errorEvent, openingChunk } from '../src/sse.ts';

test('buildSseEvents emits content, reasoning, tool calls, usage and DONE', () => {
  const events = buildSseEvents(
    {
      id: 'chatcmpl-test',
      created: 1700000000,
      model: 'DeepSeek-V4.1-Flash',
      choices: [
        {
          message: {
            role: 'assistant',
            reasoning_content: 'thinking',
            content: 'hello',
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'search', arguments: '{"q":"x"}' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    },
    true,
  );
  const text = Buffer.concat(events).toString('utf8');
  assert.match(text, /"reasoning_content":"thinking"/);
  assert.match(text, /"content":"hello"/);
  assert.match(text, /"tool_calls":/);
  assert.match(text, /"finish_reason":"tool_calls"/);
  assert.match(text, /"usage":/);
  assert.ok(text.endsWith('data: [DONE]\n\n'));
});

test('buildSseEvents leaves out the usage event when it was not requested', () => {
  const events = buildSseEvents(
    {
      choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    },
    false,
  );
  const text = Buffer.concat(events).toString('utf8');
  assert.doesNotMatch(text, /"usage":/);
});

test('openingChunk announces the assistant role without content', () => {
  const chunk = JSON.parse(openingChunk('DeepSeek-V4.1-Flash').toString('utf8').slice('data: '.length));
  assert.equal(chunk.object, 'chat.completion.chunk');
  assert.equal(chunk.model, 'DeepSeek-V4.1-Flash');
  assert.deepEqual(chunk.choices, [
    { index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null },
  ]);
  assert.equal(JSON.parse(openingChunk(undefined).toString('utf8').slice('data: '.length)).model, 'unknown');
});

test('errorEvent is a data event carrying an error object', () => {
  const text = errorEvent('boom', 'upstream_error').toString('utf8');
  assert.ok(text.startsWith('data: {"error":'));
  assert.ok(text.endsWith('}\n\n'));
});

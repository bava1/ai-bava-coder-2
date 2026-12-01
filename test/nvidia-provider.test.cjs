const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setTimeout } = require('node:timers/promises');
const { NvidiaProvider, nvidiaEndpoint, nvidiaModels, isNvidiaModel } = require('../dist/backend/providers/adapters/nvidia/nvidia-provider.cjs');

const messages = [{ role: 'system', content: 'Test instructions' }, { role: 'user', content: 'Hello' }];
const fakeKey = 'mock-key-for-automated-tests';
const request = (signal = new AbortController().signal) => ({ model: nvidiaModels[0], messages, apiKey: fakeKey, signal });
const headers = { 'Content-Type': 'text/event-stream; charset=utf-8' };
const frame = (content) => 'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n';

test('separates explicit provider quota, rate limit, unknown 429, network and timeout codes', async () => {
  for (const [status, code, expected] of [
    [429, 'insufficient_quota', 'provider_quota'], [429, 'rate_limit_exceeded', 'provider_rate_limit'],
    [429, 'unknown', 'provider_request_limit'], [403, 'insufficient_quota', 'provider_quota'],
    [401, 'unauthorized', 'provider_auth'], [503, 'unavailable', 'provider_unavailable'], [504, 'gateway_timeout', 'provider_timeout'],
  ]) {
    const provider = new NvidiaProvider(async () => Response.json({ error: { code, message: 'private fixture' } }, { status, headers: { 'Retry-After': '0' } }));
    await assert.rejects(collect(provider), (error) => error.code === expected && !error.message.includes('private fixture'));
  }
  await assert.rejects(collect(new NvidiaProvider(async () => { throw new TypeError('fixture transport'); },
    undefined, undefined, { transientBaseMs: 0 })),
    (error) => error.code === 'provider_network');
});

test('retries a transient tool request, honors Retry-After, and aborts a wait without retrying', async () => {
  const tools = [{ type: 'function', function: { name: 'list_directory', description: 'List files', parameters: {} } }];
  const controller = new AbortController();
  const input = { ...request(controller.signal), model: nvidiaModels[1], tools };
  let attempts = 0;
  const provider = new NvidiaProvider(async () => ++attempts === 1
    ? new Response(null, { status: 503, headers: { 'Retry-After': '0' } })
    : new Response(frame('Recovered') + 'data: [DONE]\n\n', { headers }));
  assert.deepEqual(await provider.streamTools(input).next(), { value: 'Recovered', done: false });
  assert.equal(attempts, 2);

  attempts = 0;
  const waiting = new NvidiaProvider(async () => {
    attempts++;
    return new Response(null, { status: 503, headers: { 'Retry-After': '20' } });
  });
  const pending = waiting.streamTools(input).next();
  await setTimeout(20);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(attempts, 1);
});

async function collect(provider, input = request()) {
  const deltas = [];
  for await (const delta of provider.stream(input)) deltas.push(delta);
  return deltas;
}

test('locks the provider endpoint and model, and sends roles, stream and bearer authentication', async () => {
  let calls = 0;
  const provider = new NvidiaProvider(async (url, options) => {
    calls++;
    assert.equal(url, nvidiaEndpoint);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer ' + fakeKey);
    assert.equal(options.headers.Accept, 'text/event-stream');
    assert.deepEqual(JSON.parse(options.body), {
      model: nvidiaModels[0], messages, stream: true, max_tokens: 4096,
      chat_template_kwargs: { enable_thinking: false },
    });
    return new Response(frame('Hello') + 'data: [DONE]\n\n', { headers });
  });
  assert.deepEqual(await collect(provider), ['Hello']);
  assert.equal(isNvidiaModel(nvidiaModels[1]), true);
  await assert.rejects(collect(provider, { ...request(), model: 'unknown' }), /supported NVIDIA model/);
  await assert.rejects(collect(provider, { ...request(), apiKey: 'bad\r\nheader' }), /valid NVIDIA API key/);
  assert.equal(calls, 1);
});

test('streams content incrementally, decodes split UTF-8 and CRLF and ignores reasoning and usage', async () => {
  const stream = new TransformStream();
  const writer = stream.writable.getWriter();
  const provider = new NvidiaProvider(async () => new Response(stream.readable, { headers }));
  const result = provider.stream(request());
  const encoder = new TextEncoder();
  const first = result.next();
  const bytes = encoder.encode(': ping\r\ndata: {"choices": [\r\ndata: {"delta":{"content":"ž"}}]}\r\n\r\n');
  const split = bytes.indexOf(0xc5) + 1;
  await writer.write(bytes.subarray(0, split));
  await writer.write(bytes.subarray(split, bytes.length - 1));
  await writer.write(bytes.subarray(bytes.length - 1));
  assert.deepEqual(await first, { value: 'ž', done: false });

  const second = result.next();
  await writer.write(encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"private"}}]}\n\n' +
    'data: {"choices":[]}\n\n' + frame(' 🙂') + 'data: [DONE]\n\n'));
  assert.deepEqual(await second, { value: ' 🙂', done: false });
  assert.deepEqual(await result.next(), { value: undefined, done: true });
});

test('maps HTTP and transport errors without exposing upstream bodies or secret values', async () => {
  for (const [status, pattern] of [[401, /API key/], [403, /model access/], [404, /model is unavailable/],
    [429, /rate limit/], [500, /temporarily unavailable/], [504, /timed out/]]) {
    const provider = new NvidiaProvider(async () => new Response(fakeKey, { status, headers: { 'Retry-After': '0' } }));
    await assert.rejects(collect(provider), (error) => pattern.test(error.message) && !error.message.includes(fakeKey));
  }
  const networkFailure = new NvidiaProvider(async () => { throw new Error(fakeKey); }, undefined, undefined, { transientBaseMs: 0 });
  await assert.rejects(collect(networkFailure), /^Error: Could not reach NVIDIA/);
});

test('rejects empty, malformed, interrupted and non-SSE responses', async () => {
  const cases = [
    ['data: [DONE]\n\n', /empty answer/],
    ['data: invalid json\n\n', /malformed/],
    ['data: {"choices":[{"delta":{"content":3}}]}\n\n', /unexpected message content/],
    ['data: {"error":{"message":"' + fakeKey + '"}}\n\n', /reported an error/],
    [frame('partial'), /ended before/],
  ];
  for (const [body, pattern] of cases) {
    const provider = new NvidiaProvider(async () => new Response(body, { headers }));
    await assert.rejects(collect(provider), (error) => pattern.test(error.message) && !error.message.includes(fakeKey));
  }
  const nonSse = new NvidiaProvider(async () => new Response('{}'));
  await assert.rejects(collect(nonSse), /did not return a streaming response/);
});

test('aborts during generation and distinguishes client timeout from Stop', async () => {
  const controller = new AbortController();
  const provider = new NvidiaProvider(async (_url, { signal }) => {
    const body = new ReadableStream({
      start(stream) {
        stream.enqueue(new TextEncoder().encode(frame('partial')));
        signal.addEventListener('abort', () => stream.error(signal.reason), { once: true });
      },
    });
    return new Response(body, { headers });
  });
  const stream = provider.stream(request(controller.signal));
  assert.equal((await stream.next()).value, 'partial');
  controller.abort();
  await assert.rejects(stream.next(), { name: 'AbortError' });

  const timeout = new NvidiaProvider(async (_url, { signal }) => {
    await setTimeout(500, undefined, { signal });
    throw new Error('Unexpected request completion');
  }, 10);
  await assert.rejects(collect(timeout), /request timed out/);
});

test('decodes a fragmented structured NVIDIA call and sends back the tool result on the next turn', async () => {
  const definition = { type: 'function', function: { name: 'read_file', description: 'Read', parameters: {} } };
  const frame = (delta, finish_reason = null) =>
    'data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n';
  const requests = [];
  const provider = new NvidiaProvider(async (_url, options) => {
    requests.push(JSON.parse(options.body));
    const body = requests.length === 1
      ? frame({ tool_calls: [{ index: 0, id: 'call_file', type: 'function', function: { name: 'read_', arguments: '{"pa' } }] }) +
        frame({ tool_calls: [{ index: 0, function: { name: 'file', arguments: 'th":"README.md"}' } }] }) +
        frame({}, 'tool_calls')
      : frame({ content: 'Verified answer' }) + frame({}, 'stop');
    return new Response(body + 'data: [DONE]\n\n', { headers });
  });
  const input = { ...request(), model: nvidiaModels[1], tools: [definition] };
  const result = await provider.streamTools(input).next();
  assert.equal(result.done, true);
  assert.deepEqual(result.value, [{ id: 'call_file', type: 'function',
    function: { name: 'read_file', arguments: '{"path":"README.md"}' } }]);
  assert.deepEqual(requests[0].tools, [definition]);
  assert.equal(requests[0].tool_choice, 'auto');
  const messages = [...input.messages, { role: 'assistant', content: null, tool_calls: result.value },
    { role: 'tool', tool_call_id: 'call_file', content: '{"ok":true}' }];
  const response = provider.streamTools({ ...input, messages });
  assert.deepEqual(await response.next(), { value: 'Verified answer', done: false });
  assert.deepEqual(await response.next(), { value: [], done: true });
  assert.deepEqual(requests[1].messages.slice(-2), messages.slice(-2));

  await assert.rejects(provider.streamTools({ ...input, model: nvidiaModels[0] }).next(), /documented NVIDIA tool calling/);
  const incomplete = new NvidiaProvider(async () => new Response(frame({
    tool_calls: [{ index: 0, id: 'call_bad', function: { name: 'read_file', arguments: '{' } }],
  }, 'length') + 'data: [DONE]\n\n', { headers }));
  await assert.rejects(incomplete.streamTools(input).next(), { code: 'provider_output_limit' });
});

test('assembles interleaved calls by index or known ID and rejects ambiguous fragments', async () => {
  const tools = [{ type: 'function', function: { name: 'read_file', description: 'Read', parameters: {} } }];
  const input = { ...request(), model: nvidiaModels[1], tools };
  const fragment = (id, index, name, args) => ({ id, index, function: { name, arguments: args } });
  const response = (frames) => new Response([...frames.map((tool_calls) => ({ delta: { tool_calls } })),
    { delta: {}, finish_reason: 'tool_calls' }]
    .map((choice) => 'data: ' + JSON.stringify({ choices: [choice] }) + '\n\n').join('') +
    'data: [DONE]\n\n', { headers });
  const first = [fragment('beta', 1, 'read_file', '{"path"'), fragment('alpha', 0, 'read_file', '{"path"')];
  const continuation = [fragment('beta', undefined, undefined, ':"b"}'), fragment(undefined, 0, undefined, ':"a"}')];
  const provider = new NvidiaProvider(async (_url, options) => {
    assert.notEqual(JSON.parse(options.body).parallel_tool_calls, false);
    return response([first, continuation, [fragment('gamma', undefined, 'read_file', '{"path":"c"}')]]);
  });
  const { value } = await provider.streamTools(input).next();
  assert.deepEqual(value.map((call) => [call.id, JSON.parse(call.function.arguments).path]), [
    ['alpha', 'a'], ['beta', 'b'], ['gamma', 'c'],
  ]);
  const ambiguous = new NvidiaProvider(async () => response([first, [fragment(undefined, undefined, undefined, ':"unknown"}')]]));
  await assert.rejects(ambiguous.streamTools(input).next(), { code: 'provider_tool_call' });
});

test('assembles omitted, null and object arguments and rejects mixed argument fragments', async () => {
  const tools = [{ type: 'function', function: { name: 'run_tests', description: 'Run', parameters: {} } }];
  const input = { ...request(), model: nvidiaModels[1], tools };
  const call = { index: 0, id: 'call_tests', function: { name: 'run_tests' } };
  const provider = (fragments) => new NvidiaProvider(async () => {
    const events = fragments.map((fragment) => ({ delta: { tool_calls: [fragment] } }));
    events.push({ delta: {}, finish_reason: 'tool_calls' });
    return new Response(events.map((choice) => 'data: ' + JSON.stringify({ choices: [choice] }) + '\n\n').join('') +
      'data: [DONE]\n\n', { headers });
  });
  const withArgs = (args) => ({ ...call, function: { ...call.function, arguments: args } });
  const continuation = (args) => ({ index: 0, function: { arguments: args } });
  for (const [fragments, args, source] of [
    [[call], '', undefined],
    [[withArgs(null)], 'null', 'null'],
    [[withArgs({})], '{}', 'object'],
    [[withArgs(null), continuation('{'), continuation(null), continuation('}')], '{}', undefined],
  ]) {
    const { value } = await provider(fragments).streamTools(input).next();
    assert.equal(value[0].function.arguments, args);
    assert.equal(value[0].argumentSource, source);
  }
  for (const fragments of [[withArgs({}), continuation('{}')], [withArgs('{'), continuation({})], [withArgs([])]]) {
    await assert.rejects(provider(fragments).streamTools(input).next(), { code: 'provider_tool_call' });
  }
});

test('rejects an agent summary cut short by NVIDIA finish_reason length', async () => {
  const chunk = JSON.stringify({ choices: [{ delta: { content: 'unfinished' }, finish_reason: 'length' }] });
  const provider = new NvidiaProvider(async () => new Response('data: ' + chunk + '\n\ndata: [DONE]\n\n', { headers }));
  const summary = provider.streamTools({ ...request(), model: nvidiaModels[1], tools: [], requireComplete: true });
  assert.deepEqual(await summary.next(), { done: false, value: 'unfinished' });
  await assert.rejects(summary.next(), /response length limit/);
});

test('accepts terminal Gemini-style tool calls at clean EOF and rejects unfinished calls', async () => {
  const tool = { type: 'function', function: { name: 'read_file', description: 'Read', parameters: {} } };
  const input = { ...request(), model: nvidiaModels[1], tools: [tool] };
  const frame = (delta, finish_reason = null) => 'data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n';
  const extra_content = { google: { thought_signature: 'fixture' } };
  const first = frame({ tool_calls: [{ index: 0, function: { name: 'read_file', arguments: '{"pa' }, extra_content }] });
  const last = frame({ tool_calls: [{ index: 0, function: { arguments: 'th":"README.md"}' } }] }, 'stop');
  const stream = (frames) => new NvidiaProvider(async () => new Response(frames, { headers })).streamTools(input);
  const calls = (await stream(first + last).next()).value;
  assert.deepEqual(calls[0].extra_content, extra_content);
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { path: 'README.md' });
  await assert.rejects(stream(first + frame({}, 'tool_calls')).next(), { code: 'provider_tool_call' });
  await assert.rejects(stream(first).next(), { code: 'provider_stream_interrupted' });
});

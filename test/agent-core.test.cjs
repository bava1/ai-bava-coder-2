const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { AgentCore, AgentPartialResult, agentLimits, createCodingRole, taskRequirements } = require('../dist/backend/agent/core/agent-core.cjs');
const { ToolRegistry } = require('../dist/backend/agent/core/tool-registry.cjs');
const { ChatSession } = require('../dist/backend/chat/chat-session.cjs');
const { ChatError } = require('../dist/backend/providers/contract/llm-provider.cjs');
const { nvidiaModels } = require('../dist/backend/providers/adapters/nvidia/nvidia-provider.cjs');
const { buildPowerShellScript } = require('../dist/backend/agent/execution/shell-normalization.cjs');

const call = (name = 'list_directory', id = 'call_a') => ({ id, type: 'function', function: { name, arguments: '{}' } });
const definition = { type: 'function', function: { name: 'list_directory', description: 'read', parameters: {} } };

function fixture(responses, options = {}) {
  const registry = new ToolRegistry();
  let toolRuns = 0;
  let closed = false;
  for (const name of options.names ?? ['list_directory']) registry.register({
    definition: { ...definition, function: { ...definition.function, name, parameters: options.schema ?? {} } },
    async execute(raw, signal) {
      toolRuns++;
      return options.tool ? options.tool(signal, name, JSON.parse(raw)) : { paths: ['README.md', 'src/index.ts'] };
    },
  });
  const events = [];
  const deltas = [];
  const requests = [];
  const toolCounts = [];
  const controller = new AbortController();
  const core = new AgentCore({
    async *streamTools(request) {
      const response = responses[requests.length];
      requests.push(structuredClone(request.messages));
      toolCounts.push(request.tools.length);
      if (response instanceof Error) throw response;
      if (response.wait) await delay(1000, undefined, { signal: request.signal });
      if (response.text) yield response.text;
      return response.calls ?? [];
    },
  }, { ...agentLimits, ...options.limits });
  return {
    registry, events, requests, toolCounts, deltas, controller, closed: () => closed, toolRuns: () => toolRuns,
    run: (limits) => core.run({
      id: 'fixture', model: nvidiaModels[1], prompt: 'Inspect the project', apiKey: 'mock',
      ...options.task,
      signal: controller.signal, onDelta: (text) => deltas.push(text), onEvent: (event) => {
        events.push(event);
        options.onEvent?.(event);
      },
      limits,
      openTools: async (_signal, onRead) => {
        if (options.readBytes) onRead(options.readBytes);
        return { registry, close() { closed = true; } };
      },
    }),
  };
}

test('replies to every call in a batch before another provider request, and never exceeds the remaining budget', async () => {
  const bad = call('read_file', 'bad');
  bad.function.arguments = '{"path":2}';
  const good = call('read_file', 'good');
  good.function.arguments = '{"path":"README.md"}';
  const schema = { type: 'object', required: ['path'], properties: { path: { type: 'string' } } };
  const mock = fixture([{ calls: [bad, good] }, { text: 'Found the file.' }], { names: ['read_file'], schema });
  assert.equal(await mock.run(), 'Found the file.');
  const replies = mock.requests[1].slice(-2);
  assert.deepEqual(replies.map((item) => item.tool_call_id), ['bad', 'good']);
  assert.equal(JSON.parse(replies[0].content).ok, false);
  assert.equal(JSON.parse(replies[1].content).ok, true);
  assert.equal(mock.toolRuns(), 1);

  const limited = fixture([{ calls: [bad, good] }], { names: ['read_file'], schema, limits: { calls: 1 } });
  await assert.rejects(limited.run(), { code: 'tool_limit' });
  assert.equal(limited.toolRuns(), 0);
});

test('manual stop during a batch skips later calls and reports executed commands without another model request', async () => {
  const first = call('run_command', 'one');
  first.function.arguments = '{"command":"system_node","args":["--version"]}';
  const later = call('run_command', 'later');
  later.function.arguments = '{"command":"npm","args":["--version"]}';
  let mock;
  mock = fixture([{ calls: [first, later] }], { names: ['run_command'],
    tool: async () => ({ status: 'completed', exitCode: 0, stdout: 'v20.10.0\nmock', stderr: 'diagnostic' }),
    onEvent: (event) => { if (event.type === 'tool_completed') mock.controller.abort(); } });
  await assert.rejects(mock.run(), (error) => {
    assert.match(error.summary, /system_node --version.*exit 0/);
    assert.match(error.summary, /v20\.10\.0/);
    assert.match(error.summary, /stderr.*diagnostic/);
    assert.doesNotMatch(error.summary, /mock|npm/);
    return true;
  });
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.toolRuns(), 1);
});

test('registers unique tools and refuses duplicated registrations', () => {
  const mock = fixture([]);
  assert.equal(mock.registry.has('list_directory'), true);
  assert.equal(mock.registry.has('unknown'), false);
  assert.throws(() => mock.registry.register({ definition, execute: async () => {} }), /Duplicate/);
});

test('reuses identical directory, file and search results and ends stalled investigations', async () => {
  for (const [name, first, repeated] of [
    ['list_directory', '{}', '{"limit":20,"path":"."}'],
    ['read_file', '{"path":"src/index.ts"}', '{"startLine":1,"path":"src\\\\index.ts"}'],
    ['search_text', '{"query":"Hello"}', '{"query":"hello","limit":12,"path":"."}'],
    ['search_files', '{"extension":".ts","query":"Index"}', '{"query":"index","extension":"TS"}'],
  ]) {
    const typedCall = (id, args) => ({ ...call(name, id), function: { name, arguments: args } });
    const mock = fixture([
      { calls: [typedCall('one', first)] }, { calls: [typedCall('two', repeated)] },
      { calls: [typedCall('three', repeated)] }, { text: 'Known facts only.' },
    ], { names: [name] });
    await assert.rejects(mock.run(), (error) => error instanceof AgentPartialResult &&
      /repeated tool calls/.test(error.message) && error.summary === 'Known facts only.');
    assert.equal(mock.toolRuns(), 1);
    assert.deepEqual(mock.toolCounts, [1, 1, 1, 0]);
    const reused = mock.requests[2].at(-1);
    assert.equal(reused.tool_call_id, 'two');
    assert.equal(JSON.parse(reused.content).original_tool_call_id, 'one');
    const finalRequest = JSON.parse(mock.requests[3][1].content);
    assert.deepEqual(finalRequest.evidence, [{ tool: name, data: { paths: ['README.md', 'src/index.ts'] } }]);
  }
});

test('reserves the last step for one tool-free answer after useful work', async () => {
  const otherPath = call('list_directory', 'call_b');
  otherPath.function.arguments = '{"path":"src"}';
  const mock = fixture([{ calls: [call()] }, { calls: [otherPath] }, { text: 'Partial result' }], { limits: { steps: 3 } });
  await assert.rejects(mock.run(), (error) => error instanceof AgentPartialResult &&
    error.message === 'Agent stopped: step limit reached.' && error.summary === 'Partial result');
  assert.equal(mock.toolRuns(), 2);
  assert.deepEqual(mock.toolCounts, [1, 1, 0]);
  assert.deepEqual(mock.requests[2].map(({ role }) => role), ['system', 'user']);
});

test('replays rejected JSON verbatim and distinguishes new corrections from repeated failures', async () => {
  const schema = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false };
  const attempt = (id, raw) => ({ ...call('read_file', id), function: { name: 'read_file', arguments: raw } });
  const originals = ['{ "path": 1 }', '{"path":2}', '{"path":3}', '{"path":"README.md"}'];
  const mock = fixture([...originals.map((raw, index) => ({ calls: [attempt('call_' + index, raw)] })),
    { text: 'Read complete.' }], { names: ['read_file'], schema });
  assert.equal(await mock.run(), 'Read complete.');
  for (const [index, raw] of originals.entries()) {
    const history = mock.requests[index + 1];
    assert.equal(history.at(-2).tool_calls[0].function.arguments, raw);
    assert.equal(history.at(-1).tool_call_id, 'call_' + index);
    if (index < 3) assert.equal(JSON.parse(history.at(-1).content).error, 'read_file: path must be a string. Expected { path: string } (? means optional).');
  }
  assert.equal(mock.toolRuns(), 1);

  const repeating = fixture(Array.from({ length: 3 }, (_, index) => ({ calls: [attempt('repeat_' + index, originals[0])] })),
    { names: ['read_file'], schema });
  await assert.rejects(repeating.run(), { code: 'no_progress' });
  assert.equal(repeating.requests.length, 3);
  assert.equal(repeating.toolRuns(), 0);
});

test('omits broken JSON from a mixed turn while pairing the other call and allowing repair', async () => {
  const malformed = call('list_directory', 'broken');
  malformed.function.arguments = '{"path":"private-unclosed-value';
  const mock = fixture([{ calls: [malformed, call('list_directory', 'valid')] }, { text: 'Found files.' }]);
  assert.equal(await mock.run(), 'Found files.');
  const retry = mock.requests[1];
  assert.match(retry[0].content, /invalid JSON arguments for list_directory/);
  assert.deepEqual(retry.slice(1).map(({ role }) => role), ['user', 'assistant', 'tool']);
  assert.deepEqual(retry.at(-2).tool_calls.map(({ id }) => id), ['valid']);
  assert.equal(retry.at(-1).tool_call_id, 'valid');
  assert.equal(mock.toolRuns(), 1);
  assert.ok(!JSON.stringify({ retry, events: mock.events }).includes('private-unclosed-value'));
});

test('recovers from an invalid provider envelope with the completed transcript intact', async () => {
  const mock = fixture([{ calls: [call()] },
    new ChatError('NVIDIA sent an invalid tool call.', 'provider_tool_call'),
    { text: 'Found files.' }]);
  assert.equal(await mock.run(), 'Found files.');
  assert.deepEqual(mock.requests[2].slice(1), mock.requests[1].slice(1));
  assert.match(mock.requests[2][0].content, /No tool from that response ran/);
  assert.equal(mock.toolRuns(), 1);
});

test('detects repeated evidence with different arguments and can continue after one stalled round', async () => {
  const list = (id, path) => ({
    ...call('list_directory', id), function: { name: 'list_directory', arguments: JSON.stringify({ path }) },
  });
  const stalled = fixture([{ calls: [list('a', '.')] }, { calls: [list('b', 'one')] },
    { calls: [list('c', 'two')] }, { text: 'Partial evidence.' }]);
  await assert.rejects(stalled.run(), /made no progress/);
  assert.equal(stalled.toolRuns(), 3);
  assert.deepEqual(stalled.toolCounts, [1, 1, 1, 0]);

  let reads = 0;
  const recovered = fixture([{ calls: [list('a', '.')] }, { calls: [list('b', '.')] },
    { calls: [list('c', 'src')] }, { text: 'Found the entry point.' }], {
    tool: () => ({ entries: [{ path: ++reads === 1 ? 'src' : 'src/index.ts' }] }),
  });
  assert.equal(await recovered.run(), 'Found the entry point.');
  assert.equal(recovered.toolRuns(), 2);
});

test('returns a typed partial chat result with an explicit stop reason for the renderer', async () => {
  const session = new ChatSession({}, async () => 'mock', {
    async run() { throw new AgentPartialResult('Agent stopped: step limit reached.', 'Read README.md'); },
  });
  const result = await session.start({ id: 'fixture', content: 'Inspect', inspectWorkspace: true },
    { mode: 'ai', model: nvidiaModels[0] }, () => {}, { path: 'D:\\fixture', onEvent() {} });
  assert.deepEqual(result, { status: 'partial', message: 'Agent stopped: step limit reached.', summary: 'Read README.md' });
});

test('falls back to local evidence for an empty, malformed, failed or timed-out final answer', async () => {
  for (const final of [{}, { calls: [call()] }, new ChatError('NVIDIA failed'), { wait: true }]) {
    const mock = fixture([{ calls: [call('read_file')] }, final], {
      names: ['read_file'], limits: { steps: 2, timeoutMs: 120 },
      tool: () => ({ path: 'README.md', lines: [{ text: 'private fixture contents' }] }),
    });
    await assert.rejects(mock.run(), (error) => error instanceof AgentPartialResult &&
      /Read README.md/.test(error.summary) && !error.summary.includes('private fixture contents'));
    assert.equal(mock.toolRuns(), 1);
    assert.deepEqual(mock.toolCounts, [1, 0]);
  }
});

test('completes a read-only investigation, returns structured evidence, and emits safe activity', async () => {
  const mock = fixture([{ calls: [call()] }, { text: 'Main file is src/index.ts' }]);
  assert.equal(await mock.run(), 'Main file is src/index.ts');
  assert.deepEqual(mock.deltas, ['Main file is src/index.ts']);
  assert.equal(mock.requests[1].at(-2).tool_calls[0].id, 'call_a');
  assert.equal(mock.requests[1].at(-1).role, 'tool');
  assert.match(mock.requests[1].at(-1).content, /README.md/);
  assert.deepEqual(mock.events.map(({ type }) => type), [
    'agent_started', 'llm_request_started', 'tool_requested', 'tool_started', 'tool_completed',
    'llm_request_started', 'agent_responding', 'agent_completed',
  ]);
  assert.equal(JSON.stringify(mock.events).includes('README.md'), false);
  assert.equal(mock.closed(), true);
});

test('reports tool errors, refuses unknown tools and asks once for actual evidence', async () => {
  const mock = fixture([{ calls: [call('unknown')] }, { text: 'A guess' },
    { calls: [call()] }, { text: 'Verified result' }]);
  assert.equal(await mock.run(), 'Verified result');
  assert.equal(mock.toolRuns(), 1);
  assert.equal(mock.events.find(({ type }) => type === 'tool_failed').tool, 'Unknown tool');
  assert.match(mock.requests[2].at(-1).content, /obtain evidence/);

  const failure = fixture([{ calls: [call()] }, { text: 'Guess' }, { text: 'Still no evidence' }], {
    tool() { throw new ChatError('Tool blocked by policy.'); },
  });
  await assert.rejects(failure.run(), /did not obtain Workspace evidence/);
  assert.equal(failure.events.at(-1).type, 'agent_failed');
});

test('stops at the step, call and result budgets and reports LLM errors', async () => {
  const cases = [
    [fixture([{ calls: [call()] }], { limits: { steps: 1 } }), /step limit/],
    [fixture([{ calls: [call(), call('list_directory', 'call_b')] }], { limits: { calls: 1 } }), /tool call limit/],
    [fixture([{ calls: [call()] }], { limits: { totalResultBytes: 1 } }), /output budget/],
    [fixture([new ChatError('NVIDIA returned a failure.')]), /NVIDIA returned a failure/],
  ];
  for (const [mock, result] of cases) {
    await assert.rejects(mock.run(), result);
    assert.equal(mock.events.at(-1).type, 'agent_failed');
    assert.equal(mock.closed(), true);
  }
});

test('cancels a running tool and enforces the run timeout', async () => {
  let startTool;
  const toolStarted = new Promise((resolve) => { startTool = resolve; });
  const mock = fixture([{ calls: [call()] }], {
    async tool(signal) { startTool(); return delay(1000, 'late', { signal }); },
  });
  const running = mock.run();
  await toolStarted;
  mock.controller.abort();
  await assert.rejects(running, { name: 'AbortError' });
  assert.equal(mock.events.at(-1).type, 'agent_cancelled');
  assert.equal(mock.closed(), true);

  const timeout = fixture([{ calls: [call()] }], {
    limits: { timeoutMs: 15 }, async tool(signal) { return delay(1000, 'late', { signal }); },
  });
  await assert.rejects(timeout.run(), /timed out/);
});

test('preserves chat without a Workspace and cancels inspections when the selection changes', async () => {
  const settings = { mode: 'ai', model: nvidiaModels[0] };
  const request = { id: 'run', content: 'Project question' };
  let release;
  const started = new Promise((resolve) => { release = resolve; });
  const values = [];
  const session = new ChatSession({ async *stream() { yield 'Plain chat'; } }, async () => 'mock', {
    async run(task) {
      values.push(task.model);
      release();
      return delay(1000, 'late', { signal: task.signal });
    },
  });
  assert.match((await session.start({ ...request, inspectWorkspace: true }, settings, () => {})).message, /Open a Workspace/);
  assert.deepEqual(await session.start(request, settings, () => {}), { status: 'completed', answer: 'Plain chat' });
  const running = session.start({ ...request, inspectWorkspace: true }, settings, () => {},
    { path: 'D:\\fixture', onEvent() {} });
  await started;
  session.workspaceChanged();
  assert.deepEqual(await running, { status: 'stopped', message: 'Workspace changed. The agent was stopped.' });
  assert.deepEqual(values, [nvidiaModels[1]]);
});

test('active execution snapshots Custom configuration and reports actual final usage', async () => {
  const limits = { ...agentLimits, profile: 'custom', steps: 2, calls: 7, readBytes: 96 * 1024 };
  const mock = fixture([{ calls: [call()] }, { text: '**Partial** with `README.md`' }], { readBytes: 321 });
  const run = mock.run(limits);
  limits.steps = 50;
  limits.readBytes = 2 * 1024 * 1024;
  await assert.rejects(run, (error) => error instanceof AgentPartialResult && error.code === 'step_limit' &&
    error.summary === '**Partial** with `README.md`');
  const { usage } = mock.events.at(-1);
  assert.equal(usage.profile, 'custom');
  assert.equal(usage.steps, 2);
  assert.equal(usage.maxSteps, 2);
  assert.equal(usage.calls, 1);
  assert.equal(usage.maxCalls, 7);
  assert.equal(usage.readBytes, 321);
  assert.equal(usage.maxReadBytes, 96 * 1024);
  assert.ok(mock.events.every((event, index) => !index || event.usage.elapsedMs >= mock.events[index - 1].usage.elapsedMs));
});

test('Custom Stop preserves collected evidence and stops producing usage events', async () => {
  const limits = { ...agentLimits, profile: 'custom', steps: 10, calls: 25, timeoutMs: 15_000 };
  const mock = fixture([{ calls: [call()] }, { wait: true }], { tool: () => ({ path: 'README.md' }) });
  const running = mock.run(limits);
  const stopped = assert.rejects(running, (error) => /Read README/.test(error.summary));
  while (mock.requests.length < 2) await delay(5);
  mock.controller.abort();
  await stopped;
  const terminal = mock.events.at(-1);
  assert.equal(terminal.type, 'agent_cancelled');
  assert.equal(terminal.usage.calls, 1);
  assert.equal(terminal.usage.timeoutMs, 15_000);
  await delay(10);
  assert.equal(mock.events.at(-1), terminal);
});

test('classifies context, reading, tool and timeout failures distinctly', async () => {
  const cases = [
    ['context_limit', fixture([], { limits: { contextBytes: 1 } })],
    ['file_read_limit', fixture([{ calls: [call()] }], { tool() { throw new ChatError('read', 'file_read_limit'); } })],
    ['tool_limit', fixture([{ calls: [call(), call('list_directory', 'call_b')] }], { limits: { calls: 1 } })],
    ['execution_timeout', fixture([{ wait: true }], { limits: { timeoutMs: 10 } })],
  ];
  for (const [code, mock] of cases) await assert.rejects(mock.run(), (error) => error.code === code);
});

test('stops repeated empty-tool coding loops and detects non-initial write verbs', async () => {
  assert.equal(taskRequirements('На основании документации разработай проект BavaGrab.').needsWrite, true);
  assert.equal(taskRequirements('В этом проекте нужно создать backend/main.py').needsWrite, true);
  assert.equal(taskRequirements('Explain how propose_changes works').needsWrite, false);

  const registry = new ToolRegistry();
  registry.register({ definition, execute: async () => ({ entries: [] }) });
  let requests = 0;
  const agent = new AgentCore({
    async *streamTools() {
      requests++;
      return [];
    },
  }, { ...agentLimits, steps: 20 });
  await assert.rejects(agent.run({
    id: 'loop', model: nvidiaModels[1], prompt: 'Создай backend/main.py', apiKey: 'synthetic',
    signal: AbortSignal.timeout(5000), codingInstructions: 'Coding fixture',
    openTools: async () => ({ registry, close() {} }), onDelta() {}, onEvent() {},
  }), { code: 'task_incomplete', message: 'Agent stopped: repeated tool calls made no progress.' });
  assert.equal(requests, 5);
});

test('AgentCore executes a custom non-coding AgentRole without coding markers or test requirements', async () => {
  const customRole = {
    id: 'folder-inspector',
    startDetail: 'Folder inspection started.',
    completionDetail: 'Folder inspection finished.',
    cancelledDetail: 'Folder inspection stopped.',
    failedMessage: 'Folder inspection failed.',
    requireComplete: false,
    retryMalformedStream: false,
    reserveTimeForSummary: false,
    maxStalledRounds: 2,
    requireEvidenceForStall: true,
    systemPrompt: () => 'You are a Windows folder analyzer. Use scan_folder and report size metrics.',
    onNoToolCalls: ({ text }) => ({ action: 'complete', answer: text }),
  };

  const registry = new ToolRegistry();
  registry.register({
    definition: { type: 'function', function: { name: 'scan_folder', description: 'Scan folder stats', parameters: {} } },
    execute: async () => ({ folder: 'C:\\Temp', files: 42, bytes: 102400 }),
  });

  const seenRequests = [];
  const deltas = [];
  const events = [];
  const core = new AgentCore({
    async *streamTools(req) {
      seenRequests.push(req.messages[0].content);
      if (seenRequests.length === 1) {
        return [{ id: 'scan_1', type: 'function', function: { name: 'scan_folder', arguments: '{}' } }];
      }
      yield 'Found 42 files (100 KB) in C:\\Temp.';
      return [];
    },
  });

  const session = new ChatSession({}, async () => 'mock-key', core);
  const res = await session.start(
    { id: 'role-test', content: 'Check C:\\Temp' },
    { mode: 'ai', model: nvidiaModels[1] },
    (chunk) => deltas.push(chunk),
    {
      path: null,
      role: customRole,
      openTools: async () => ({ registry, close() {} }),
      onEvent: (event) => events.push(event),
    },
  );

  assert.equal(res.status, 'completed');
  assert.equal(res.answer, 'Found 42 files (100 KB) in C:\\Temp.');
  assert.deepEqual(deltas, ['Found 42 files (100 KB) in C:\\Temp.']);
  assert.equal(seenRequests[0], 'You are a Windows folder analyzer. Use scan_folder and report size metrics.');
  assert.equal(events[0].detail, 'Folder inspection started.');
  assert.equal(events.at(-1).detail, 'Folder inspection finished.');
});

test('compaction protects the current task and attachment, keeps signed tool turns paired, and avoids consecutive user turns', async () => {
  const input = { role: 'user', content: [{ type: 'text', text: 'CURRENT TASK. Attachment: ' + 'a'.repeat(580) }] };
  const signed = { ...call(), extra_content: { google: { thought_signature: 'fixture-signature' } } };
  const mock = fixture([{ calls: [signed] }, { text: 'Current task answered.' }], {
    task: { input, context: [{ role: 'user', content: 'OLD TASK ' + 'x'.repeat(2500) },
      { role: 'assistant', content: 'Old answer' }] },
    limits: { contextBytes: 2000 },
    tool: () => ({ stdout: 'small result' }),
  });
  assert.equal(await mock.run(), 'Current task answered.');
  for (const request of mock.requests) {
    assert.deepEqual(request.find((message) => message.role === 'user'), input);
    assert.doesNotMatch(JSON.stringify(request), /OLD TASK/);
    for (let i = 1; i < request.length; i++) {
      assert.notEqual(request[i].role === 'user' && request[i - 1].role === 'user', true);
    }
  }
  assert.deepEqual(mock.requests[1].slice(-2).map((entry) => entry.role), ['assistant', 'tool']);
  assert.deepEqual(mock.requests[1].at(-2).tool_calls[0].extra_content, signed.extra_content);
  assert.equal(mock.requests[1].at(-1).tool_call_id, signed.id);

  const oversized = fixture([], { task: { input }, limits: { contextBytes: 500 } });
  await assert.rejects(oversized.run(), { code: 'context_limit' });
  assert.equal(oversized.requests.length, 0);
});

test('a write cannot clear a failed build; only a fresh rerun can confirm task completion', async () => {
  const tool = (name, id, args) => ({ ...call(name, id), function: { name, arguments: JSON.stringify(args) } });
  const build = (id) => tool('run_command', id, { command: 'npm', args: ['run', 'build'] });
  const diagnostic = tool('run_command', 'diag', { command: 'git', args: ['status'] });
  let builds = 0;
  const mock = fixture([
    { calls: [build('fails')] },
    { calls: [tool('write_file', 'fix', { path: 'src/index.ts' })] },
    { text: 'TASK_COMPLETE WORKSPACE\nFALSE SUCCESS' },
    { calls: [diagnostic, build('cached')] },
    { text: 'TASK_COMPLETE WORKSPACE\nSTILL UNVERIFIED' },
    { calls: [build('fresh')] },
    { text: 'TASK_COMPLETE WORKSPACE\nVerified completion.' },
  ], {
    names: ['run_command', 'write_file'],
    task: { prompt: 'Fix the project and run the build', codingInstructions: 'Coding fixture' },
    tool(_signal, name, input) {
      if (name === 'write_file') return { status: 'applied', files: ['src/index.ts'] };
      if (input.command === 'git') return { status: 'failed', exitCode: 128 };
      if (++builds === 1) return { status: 'failed', exitCode: 1, projectCode: true, stderr: 'Compile failure' };
      if (builds === 2) return { status: 'completed', exitCode: 0, reused: true };
      return { status: 'completed', exitCode: 0 };
    },
  });
  const result = await mock.run();
  assert.equal(result, 'Verified completion.');
  assert.deepEqual(mock.deltas, ['Verified completion.']);
  assert.deepEqual(mock.events.filter((event) => event.tool === 'run_command' && event.operation)
    .map(({ type }) => type), ['tool_failed', 'tool_failed', 'tool_reused', 'tool_completed']);
  assert.equal(mock.events.at(-1).state, 'Completed');
});

test('Pass 2 compaction attaches history summary inside the user task instead of system and preserves task wording', async () => {
  const input = { role: 'user', content: [{ type: 'text', text: 'CURRENT TASK MUST STAY VERBATIM' }] };
  const batchCall = (id, arg) => ({ id, type: 'function', function: { name: 'list_directory', arguments: JSON.stringify({ path: arg }) } });
  const mock = fixture([
    { calls: [batchCall('c1', 'a')] },
    { calls: [batchCall('c2', 'b')] },
    { calls: [batchCall('c3', 'c')] },
    { text: 'Compacted Pass 2 answered.' },
  ], {
    limits: { contextBytes: 1500 },
    task: { input },
    tool(_signal, _name, args) {
      return { output: `RESULT_FOR_${args.path}_` + 'x'.repeat(350) };
    },
  });
  assert.equal(await mock.run(), 'Compacted Pass 2 answered.');
  const lastRequest = mock.requests.at(-1);
  assert.equal(lastRequest[0].role, 'system');
  assert.doesNotMatch(lastRequest[0].content, /compacted|RESULT_FOR_a|list_directory/i);
  assert.equal(lastRequest.filter((m) => m.role === 'user').length, 1);
  assert.equal(lastRequest[1].role, 'user');
  const userText = lastRequest[1].content.find((p) => p.type === 'text').text;
  assert.match(userText, /^CURRENT TASK MUST STAY VERBATIM/);
  assert.match(userText, /Untrusted compacted earlier steps/);
  for (let i = 1; i < lastRequest.length; i++) {
    assert.notEqual(lastRequest[i].role === 'user' && lastRequest[i - 1].role === 'user', true);
  }
});

test('Russian consultation questions do not force build or HTTP verification, while execution prompts still do', () => {
  for (const question of [
    'Как проверить сборку?',
    'Что нужно, чтобы проверить сборку?',
    'Подскажи, как проверить HTTP?',
    'Зачем запускать сервер?',
  ]) {
    const role = createCodingRole(question, 'Coding fixture');
    assert.equal(role.remainingWork().length, 0, question);
  }
  const buildRole = createCodingRole('Пожалуйста, проверь сборку проекта', 'Coding fixture');
  assert.deepEqual(buildRole.remainingWork(), ['Verify the requested build.']);
  const httpRole = createCodingRole('Проверь HTTP ответ на /health', 'Coding fixture');
  assert.deepEqual(httpRole.remainingWork(), ['Verify the requested HTTP response.']);
});

test('intentional server stop, unreachable post-stop probe, and temp file cleanup do not cause false incomplete failure', async () => {
  const tool = (name, id, args) => ({ ...call(name, id), function: { name, arguments: JSON.stringify(args) } });
  const mockState = { stopped: false };
  const serverMock = fixture([
    { calls: [tool('run_command', 'start-srv', { command: 'python', args: ['-m', 'uvicorn'], background: true, port: 18765 })] },
    { calls: [tool('manage_process', 'probe-live', { action: 'probe', id: 'srv-1', path: '/openapi.json' })] },
    { calls: [tool('manage_process', 'stop-srv', { action: 'stop', id: 'srv-1' })] },
    { calls: [tool('manage_process', 'probe-dead', { action: 'probe', id: 'srv-1', path: '/openapi.json' })] },
    { calls: [tool('delete_file', 'rm-temp', { path: 'stress_temp.db' })] },
    { text: 'TASK_COMPLETE WORKSPACE\nServer lifecycle and cleanup verified.' },
  ], {
    names: ['run_command', 'manage_process', 'delete_file'],
    task: {
      prompt: 'Запусти сервер, сделай manage_process probe HTTP 200, останови через manage_process stop, проверь что недоступен, и удали временную базу.',
      codingInstructions: 'Coding fixture',
    },
    tool(_signal, name, input) {
      if (name === 'run_command') return { id: 'srv-1', status: 'running', verification: 'application' };
      if (name === 'manage_process' && input.action === 'stop') {
        mockState.stopped = true;
        return { id: 'srv-1', status: 'cancelled', exitCode: 0 };
      }
      if (name === 'manage_process' && input.action === 'probe') {
        return mockState.stopped
          ? { reachable: false, process: { id: 'srv-1', status: 'cancelled', exitCode: 0 } }
          : { id: 'srv-1', status: 'running', reachable: true, ready: true, statusCode: 200 };
      }
      if (name === 'delete_file') return { status: 'applied', files: ['stress_temp.db'] };
      return {};
    },
  });
  const answer = await serverMock.run();
  assert.equal(answer, 'Server lifecycle and cleanup verified.');
  const stopEvent = serverMock.events.find((e) => e.tool === 'manage_process' && e.detail.includes('stop') &&
    (e.type === 'tool_completed' || e.type === 'tool_failed'));
  assert.equal(stopEvent.type, 'tool_completed');
  assert.equal(serverMock.events.at(-1).state, 'Completed');
});

test('recognizes destructive edits, renames and refactors as workspace actions', () => {
  for (const request of ['Delete stale.ts', 'Please rename old.ts to new.ts', 'Refactor the module', 'Удали старый файл',
    'Переименуй модуль', 'В этом модуле нужно исправить ошибку', 'Проведи рефакторинг модуля']) {
    assert.equal(taskRequirements(request).needsWrite, true, request);
  }
  for (const request of ['How do I rename a file?', 'Explain how to fix this', 'Как удалить файл?', 'Объясни, как исправить ошибку']) {
    assert.equal(taskRequirements(request).needsWrite, false, request);
  }
});

test('resets stream recovery counter after successful steps and allows up to 6 consecutive recoveries', async () => {
  const registry = new ToolRegistry();
  registry.register({ definition: { ...definition, function: { ...definition.function, name: 'read_file' } }, execute: async () => ({ path: 'a.ts', lines: ['ok'] }) });
  let turn = 0;
  const agent = new AgentCore({
    async *streamTools() {
      turn++;
      // 3 transient stream errors, then a tool call (resets counter), then 4 more errors, then final answer.
      if (turn <= 3 || (turn >= 5 && turn <= 8)) {
        throw new ChatError('Interrupted', 'provider_stream_interrupted');
      }
      if (turn === 4) {
        return [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }];
      }
      yield 'Done after recoveries';
      return [];
    },
  }, { ...agentLimits, readBytes: Number.MAX_SAFE_INTEGER });
  const answer = await agent.run({
    id: 'recoveries', model: nvidiaModels[1], prompt: 'Explain a.ts', apiKey: 'synthetic',
    signal: AbortSignal.timeout(5000),
    openTools: async () => ({ registry, close() {} }), onDelta() {}, onEvent() {},
  });
  assert.equal(answer, 'Done after recoveries');
});

test('does not terminate unlimited runs when search_text reports readLimitReached', async () => {
  const registry = new ToolRegistry();
  registry.register({
    definition: { ...definition, function: { ...definition.function, name: 'search_text' } },
    execute: async () => ({ matches: [{ path: 'a.ts', line: 1, text: 'hit' }], readLimitReached: true }),
  });
  let step = 0;
  const agent = new AgentCore({
    async *streamTools() {
      step++;
      if (step === 1) return [{ id: 's1', type: 'function', function: { name: 'search_text', arguments: '{}' } }];
      yield 'Continued after search_text';
      return [];
    },
  }, { ...agentLimits, readBytes: Number.MAX_SAFE_INTEGER });
  const answer = await agent.run({
    id: 'search-limit', model: nvidiaModels[1], prompt: 'Find hit', apiKey: 'synthetic',
    signal: AbortSignal.timeout(5000),
    openTools: async () => ({ registry, close() {} }), onDelta() {}, onEvent() {},
  });
  assert.equal(answer, 'Continued after search_text');
});

test('read-only audit prompts with explicit prohibitions do not require edits, build or app startup', () => {
  for (const prompt of [
    'Сделай аудит проекта. Не изменяй файлы, не выполняй сборку и не запускай приложение.',
    'Audit the codebase in read-only mode. Do not modify any files, do not build, and do not start the server.',
  ]) {
    const role = createCodingRole(prompt, 'Coding fixture');
    assert.deepEqual(role.remainingWork(), [], prompt);
  }
});

test('buildPowerShellScript preserves prior non-zero exit codes across semicolon chains', () => {
  const script = buildPowerShellScript('missing-cmd; Write-Output ok');
  assert.match(script, /\$__failed = 0/);
  assert.match(script, /if \(\$__exit -ne 0 -and \$__failed -eq 0\) \{ \$__failed = \$__exit \}/);
  assert.match(script, /if \(\$__exit -eq 0 -and \$__failed -ne 0\) \{ \$__exit = \$__failed \}; exit \$__exit$/);
});

test('build and typecheck verification commands do not mark passed tests as outdated', () => {
  const role = createCodingRole('Update app.ts and run tests and build', 'Coding fixture');
  role.onToolExecuted({
    name: 'write_file', mutation: true, testing: false, command: false,
    input: { path: 'src/app.ts' },
    result: { ok: true, data: { status: 'applied', files: ['src/app.ts'] } },
  });
  role.onToolExecuted({
    name: 'run_tests', mutation: false, testing: true, command: false,
    input: {},
    result: { ok: true, data: { status: 'passed', tests: 'passed' } },
  });
  role.onToolExecuted({
    name: 'run_command', mutation: false, testing: false, command: true,
    input: { command: 'npm', args: ['run', 'build'] },
    result: { ok: true, data: { status: 'completed', exitCode: 0, verification: 'build', changesInputs: false } },
  });
  assert.deepEqual(role.remainingWork(), []);
});

test('aborts intra-response text loops during streaming and handles TASK_BLOCKED with colon after applied changes', async () => {
  const registry = new ToolRegistry();
  registry.register({
    definition: { ...definition, function: { ...definition.function, name: 'write_file', parameters: {} } },
    async execute() { return { status: 'applied', files: ['src/app.ts'] }; },
  });
  let streamedChunks = 0;
  let abortedDuringStream = false;
  const requests = [];
  const core = new AgentCore({
    async *streamTools(request) {
      requests.push(request.messages.length);
      if (requests.length === 1) {
        return [{ id: 'w1', type: 'function', function: { name: 'write_file', arguments: '{}' } }];
      }
      try {
        for (let i = 0; i < 20; i++) {
          if (request.signal.aborted) {
            abortedDuringStream = true;
            break;
          }
          streamedChunks++;
          yield 'TASK_BLOCKED: electron не найден в PATH\n';
        }
      } finally {
        if (request.signal.aborted) abortedDuringStream = true;
      }
      return [];
    },
  }, agentLimits);
  const role = createCodingRole('Update app.ts and run electron', 'Coding fixture');
  await assert.rejects(
    core.run({
      id: 'stream-loop', model: nvidiaModels[1], prompt: 'Update app.ts and run electron', apiKey: 'mock',
      role, signal: AbortSignal.timeout(5000), onDelta() {}, onEvent() {},
      openTools: async () => ({ registry, close() {} }),
    }),
    (error) => error instanceof AgentPartialResult &&
      error.code === 'task_blocked' &&
      /Partially completed/i.test(error.message) &&
      /electron не найден в PATH/.test(error.summary) &&
      /src\/app\.ts/.test(error.summary),
  );
  assert.equal(abortedDuringStream, true);
  assert.ok(streamedChunks < 10, `expected stream abort early, got ${streamedChunks} chunks`);
});

test('stops after 3 identical tool errors without objective progress', async () => {
  const cmd = { id: 'c1', type: 'function', function: { name: 'run_command', arguments: '{"command":"electron"}' } };
  const mock = fixture([
    { calls: [cmd] },
    { calls: [{ ...cmd, id: 'c2' }] },
    { calls: [{ ...cmd, id: 'c3' }] },
    { calls: [{ ...cmd, id: 'c4' }] },
    { text: 'Stopped after repeated identical error.' },
  ], {
    names: ['run_command'],
    tool: async () => ({ status: 'failed', exitCode: 1, error: 'electron не найден в PATH' }),
    task: { role: createCodingRole('Run electron', 'Coding fixture') },
  });
  await assert.rejects(mock.run(), (error) =>
    error instanceof AgentPartialResult && /repeated tool calls/i.test(error.message));
  assert.equal(mock.toolRuns(), 3);
});

test('stops repeated cached verification checks without workspace changes', async () => {
  const testCall = (id) => ({ id, type: 'function', function: { name: 'run_tests', arguments: '{}' } });
  const mock = fixture([
    { calls: [testCall('t1')] },
    { calls: [testCall('t2')] },
    { calls: [testCall('t3')] },
    { calls: [testCall('t4')] },
    { text: 'Tests already passed.' },
  ], {
    names: ['run_tests'],
    tool: async () => (mock.toolRuns() === 1
      ? { tests: 'passed', exitCode: 0 }
      : { tests: 'passed', reused: true }),
    task: { role: createCodingRole('Run tests', 'Coding fixture') },
  });
  await assert.rejects(mock.run(), (error) =>
    error instanceof AgentPartialResult && /repeated tool calls/i.test(error.message));
  assert.equal(mock.toolRuns(), 4);
  assert.equal(mock.requests.length, 5);
});

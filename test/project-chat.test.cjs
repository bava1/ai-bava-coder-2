const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { ChatLibraryStore } = require('../dist/backend/chat/chat-library.cjs');
const { ProjectChat, serializeChat } = require('../dist/backend/chat/project-chat.cjs');
const { ChatSession } = require('../dist/backend/chat/chat-session.cjs');
const { ChatError } = require('../dist/backend/providers/contract/llm-provider.cjs');
const { NvidiaProvider, nvidiaModels } = require('../dist/backend/providers/adapters/nvidia/nvidia-provider.cjs');
const { executionLimits, defaultAgentSettings } = require('../dist/backend/agent/execution/execution-settings.cjs');
const { AgentPartialResult } = require('../dist/backend/agent/core/agent-core.cjs');

const codec = {
  async isAsyncEncryptionAvailable() { return true; },
  async encryptStringAsync(text) { return Buffer.from(text).reverse(); },
  async decryptStringAsync(data) { return { result: Buffer.from(data).reverse().toString('utf8') }; },
};
const limits = executionLimits(defaultAgentSettings());
const scope = (store) => {
  const { workspaceId, current } = store.view();
  return { workspaceId, chatId: current.id };
};
const env = (overrides = {}) => ({
  path: 'D:\\Project', current: () => 'D:\\Project', model: nvidiaModels[0], limits,
  onPhase() {}, onDelta() {}, onAgent() {}, demo: () => 'Demo result', ...overrides,
});
const send = (runner, store, content, options) => runner.start({ action: 'send', ...scope(store), content, id: randomUUID() }, options ?? env());

async function fixture(t, mode = 'chat') {
  const path = await mkdtemp(join(tmpdir(), 'bava-chat-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const store = new ChatLibraryStore(path, codec);
  await store.open('D:\\Project', 'root-a', mode);
  return { path, store };
}

test('restores independent project chats, drafts, mode, memory and last active IDs', async (t) => {
  const { path, store } = await fixture(t);
  const first = scope(store);
  await store.edit(first.chatId, first.workspaceId, (chat) => { chat.draft = '  Кириллица 🧪\n'; });
  await store.create('coding');
  const second = scope(store);
  await store.setMemory({ ...store.view().memory, architecture: 'Use a single workspace index' }, false);
  await store.edit(second.chatId, second.workspaceId, (chat) => { chat.title = 'Manual title'; chat.renamed = true; });
  await store.open('D:\\Other', 'root-b', 'demo');
  assert.notEqual(scope(store).workspaceId, first.workspaceId);
  assert.throws(() => store.require(first.chatId, first.workspaceId), /active Workspace/);
  const reopened = new ChatLibraryStore(path, codec);
  await reopened.open('d:\\project', 'root-a', 'demo');
  assert.deepEqual(scope(reopened), second);
  assert.equal(reopened.view().current.mode, 'coding');
  assert.equal(reopened.view().current.title, 'Manual title');
  assert.equal(reopened.view().useHistory, false);
  assert.equal(reopened.view().memory.architecture, 'Use a single workspace index');
  await reopened.select(first.chatId);
  assert.equal(reopened.view().current.draft, '  Кириллица 🧪\n');
  await reopened.open('D:\\Project', 'replacement', 'chat');
  assert.notEqual(scope(reopened).workspaceId, first.workspaceId);
  await assert.rejects(reopened.open('D:\\Project', null, 'chat'), /ambiguous/);
});

test('startup defaults the active chat to Coding Agent and keeps the previous attempt in its original mode', async (t) => {
  const { path, store } = await fixture(t, 'demo');
  const runner = new ProjectChat(store, {});
  await send(runner, store, 'History fixture');
  const legacy = store.view().current;
  assert.equal(legacy.turns[0].attempts[0].mode, 'demo');

  const reopened = new ChatLibraryStore(path, codec);
  await reopened.open('D:\\Project', 'root-a', 'coding', true);
  const active = reopened.view().current;
  assert.equal(active.id, legacy.id);
  assert.equal(active.mode, 'coding');
  assert.deepEqual(active.turns, legacy.turns);
});

test('approval history is scoped and stores decisions without replay data', async (t) => {
  const { path, store } = await fixture(t);
  const request = store.selectedChat();
  const original = { id: randomUUID(), requestId: randomUUID(), kind: 'command', at: Date.now(), status: 'pending' };
  const interrupted = { id: randomUUID(), kind: 'undo', at: Date.now(), status: 'pending' };
  await store.recordApproval(request, { ...original, fingerprint: 'fixture-fingerprint', args: ['fixture-secret'] });
  await store.recordApproval(request, { ...original, status: 'approved' });
  await store.recordApproval(request, { ...original, status: 'rejected' });
  await store.recordApproval(request, interrupted);
  await store.create('coding');
  assert.equal(store.view().current.approvals, undefined);
  await assert.rejects(store.recordApproval({ ...request, workspaceId: randomUUID() }, interrupted), /active Workspace/);
  const stored = JSON.parse((await codec.decryptStringAsync(await readFile(join(path, request.chatId + '.bin')))).result);
  assert.doesNotMatch(JSON.stringify(stored.approvals), /fingerprint|fixture-secret/);

  const reopened = new ChatLibraryStore(path, codec);
  await reopened.open('D:\\Project', 'root-a', 'coding');
  assert.equal(reopened.view().current.approvals, undefined);
  await reopened.select(request.chatId);
  assert.deepEqual(reopened.view().current.approvals, [
    { ...original, status: 'approved' }, { ...interrupted, status: 'interrupted' },
  ]);
  await reopened.clear(request.chatId, request.workspaceId);
  assert.equal(reopened.view().current.approvals, undefined);
});

test('recovers a damaged snapshot and keeps the good backup across the next write', async (t) => {
  const { path, store } = await fixture(t);
  const first = scope(store);
  const file = join(path, first.chatId + '.bin');
  const edit = (text) => (chat) => { chat.draft = text; };
  await store.edit(first.chatId, first.workspaceId, edit('First private draft'));
  await store.edit(first.chatId, first.workspaceId, edit('Second private draft'));
  await writeFile(file, 'corrupt');
  const recovered = new ChatLibraryStore(path, codec);
  await recovered.open('D:\\Project', 'root-a', 'chat');
  assert.equal(recovered.view().current.draft, 'First private draft');
  assert.match(recovered.view().warning, /backup/);
  await recovered.edit(first.chatId, first.workspaceId, edit('Third private draft'));
  assert.doesNotMatch((await readFile(file)).toString(), /Third private draft/);
  await writeFile(file, 'corrupt again');
  const again = new ChatLibraryStore(path, codec);
  await again.open('D:\\Project', 'root-a', 'chat');
  assert.equal(again.view().current.draft, 'First private draft');
  await again.clear(first.chatId, first.workspaceId);
  assert.equal(again.view().current.draft, '');
  await assert.rejects(readFile(file + '.previous'), { code: 'ENOENT' });
  await again.delete(first.chatId, first.workspaceId, 'chat');
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  assert.notEqual(scope(again).chatId, first.chatId);
});

test('loads relevant sources from the same project, excludes cleared messages and respects opt-out', async (t) => {
  const { store } = await fixture(t);
  const received = [];
  const session = new ChatSession({ async *stream(input) { received.push(input.messages); yield 'fixture response'; } }, async () => 'test');
  const runner = new ProjectChat(store, session);
  const first = scope(store);
  await store.setMemory({ ...store.view().memory, stack: 'SQLite rejected for this release' }, true);
  const note = 'Router protocol uses the violet channel';
  await send(runner, store, note);
  await store.create('chat');
  const output = await send(runner, store, 'Which channel does the router use?');
  assert(output.turn.attempts[0].sources.some((source) => source.chatId === first.chatId));
  assert.match(JSON.stringify(received.at(-1)), /violet channel/);
  await store.setMemory(store.view().memory, false);
  assert(store.sources('router', scope(store).chatId).every((source) => !source.chatId));
  await store.setMemory(store.view().memory, true);
  await store.clear(first.chatId, first.workspaceId);
  assert(!store.search('violet').some((source) => source.chatId === first.chatId));
  await store.open('D:\\Other', 'root-b', 'chat');
  await send(runner, store, 'What is the router channel?');
  assert.doesNotMatch(JSON.stringify(received.at(-1)), /violet channel|SQLite rejected/);
});

test('v0.1.3 opt-out migration keeps existing project records and is applied only once', async (t) => {
  const { path, store } = await fixture(t);
  const first = scope(store);
  const file = join(path, 'workspaces.bin');
  const session = new ChatSession({ async *stream() { yield 'Existing answer'; } }, async () => 'test');
  await send(new ProjectChat(store, session), store, 'Existing conversation');
  await store.setMemory({ ...store.view().memory, purpose: 'Preserve this explicit definition' }, true);
  await store.edit(first.chatId, first.workspaceId, (chat) => { chat.draft = 'Existing draft 📝'; });
  const catalog = JSON.parse((await codec.decryptStringAsync(await readFile(file))).result);
  delete catalog.projects[0].historyOptInVersion;
  await writeFile(file, await codec.encryptStringAsync(JSON.stringify(catalog)));
  const migrated = new ChatLibraryStore(path, codec);
  await migrated.open('D:\\Project', 'root-a', 'chat');
  assert.deepEqual(scope(migrated), first);
  assert.equal(migrated.view().useHistory, false);
  assert.equal(migrated.view().memory.purpose, 'Preserve this explicit definition');
  assert.equal(migrated.view().current.draft, 'Existing draft 📝');
  assert.equal(migrated.view().current.turns[0].attempts[0].text, 'Existing answer');
  await migrated.setMemory(migrated.view().memory, true);
  const reopened = new ChatLibraryStore(path, codec);
  await reopened.open('D:\\Project', 'root-a', 'chat');
  assert.equal(reopened.view().useHistory, true);
});

test('actual NVIDIA payload excludes unrelated chats, duplicates, deleted sources and stale retry snapshots', async (t) => {
  const { store } = await fixture(t);
  assert.equal(store.view().useHistory, false);
  const bodies = [];
  let fail = false;
  const provider = new NvidiaProvider(async (_url, options) => {
    bodies.push(JSON.parse(options.body));
    if (fail) return new Response('', { status: 500 });
    return new Response('data: {"choices":[{"delta":{"content":"Fixture answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const runner = new ProjectChat(store, new ChatSession(provider, async () => 'test'));
  const origin = scope(store);
  const evidence = 'BavaCalc currency rounding uses decimal fractions.';
  await send(runner, store, evidence);
  await store.create('chat');
  await send(runner, store, 'BavaGrab currency rounding is a feature of the unrelated scraper.');
  await store.create('chat');
  await send(runner, store, 'Architecture guide for AI agents and generic project applications.');
  await store.create('chat');
  await store.setMemory({ ...store.view().memory, decisions: 'Explicit memory applies to the whole Workspace' }, false);
  const prompt = 'Build BavaCalc with currency rounding';
  await send(runner, store, prompt);
  let body = JSON.stringify(bodies.at(-1));
  assert.match(body, /Explicit memory/);
  assert.doesNotMatch(body, /decimal fractions|BavaGrab|Architecture guide/);
  await store.setMemory(store.view().memory, true);
  fail = true;
  const failed = await send(runner, store, prompt);
  body = JSON.stringify(bodies.at(-1));
  assert.match(body, /decimal fractions/);
  assert.doesNotMatch(body, /BavaGrab|Architecture guide/);
  await store.delete(origin.chatId, origin.workspaceId, 'chat');
  fail = false;
  await runner.start({ action: 'retry', ...scope(store), id: randomUUID(), turnId: failed.turn.id,
    attemptId: failed.turn.attempts[0].id }, env());
  assert.doesNotMatch(JSON.stringify(bodies.at(-1)), /decimal fractions|BavaGrab|Architecture guide/);
  await send(runner, store, evidence);
  await store.create('chat');
  await send(runner, store, evidence);
  await send(runner, store, prompt);
  body = JSON.stringify(bodies.at(-1));
  assert.equal((body.match(/uses decimal fractions/g) ?? []).length, 1);
});

test('acknowledges a persisted turn and its attachments before the provider settles, keeping the next draft', async (t) => {
  for (const mode of ['chat', 'inspect', 'coding']) {
    const { store } = await fixture(t, mode);
    const { chatId, workspaceId } = scope(store);
    const file = { id: randomUUID(), mime: 'text/plain', name: 'fixture.txt', size: 5, part: 0, parts: 1, textParts: ['hello'] };
    await store.addFiles(chatId, workspaceId, [file]);
    await store.edit(chatId, workspaceId, (entry) => { entry.draft = 'Original prompt'; });
    let ack;
    let settle;
    const session = { start: async () => {
      assert.equal(ack.text, 'Original prompt');
      return await new Promise((resolve) => { settle = resolve; });
    } };
    const runner = new ProjectChat(store, session);
    let accepted;
    const received = new Promise((resolve) => { accepted = resolve; });
    const pending = send(runner, store, 'Original prompt', env({ onAccepted(turn) { ack = turn; accepted(); } }));
    await received;
    const current = store.view().current;
    assert.equal(current.draft, '');
    assert.deepEqual(current.attachments, []);
    assert.equal(current.turns.at(-1).id, ack.id);
    assert.equal(ack.attachments[0].id, file.id);
    assert.match((await send(runner, store, 'Duplicate')).error, /active response/);
    await store.edit(chatId, workspaceId, (entry) => { entry.draft = 'Next draft'; });
    settle({ status: 'error', message: 'Provider failed' });
    const terminal = await pending;
    assert.equal(terminal.turn.text, 'Original prompt');
    assert.equal(terminal.turn.attempts.at(-1).status, 'error');
    assert.equal(store.view().current.draft, 'Next draft');
  }
});

test('adds no acknowledged turn and retains text and attachments after request validation fails', async (t) => {
  const { store } = await fixture(t);
  const { chatId, workspaceId } = scope(store);
  const attachment = { id: randomUUID(), mime: 'image/png', name: 'fixture.png', size: 3, part: 0, parts: 1, image: 'AQID' };
  await store.addFiles(chatId, workspaceId, [attachment]);
  await store.edit(chatId, workspaceId, (entry) => { entry.draft = 'Unsaved analysis'; });
  const runner = new ProjectChat(store, { start: async () => assert.fail('Provider must not be reached') });
  const result = await send(runner, store, 'Unsaved analysis', env({ onAccepted: () => assert.fail('Rejected requests must not be acknowledged') }));
  assert.match(result.error, /does not accept images/);
  const current = store.view().current;
  assert.equal(current.draft, 'Unsaved analysis');
  assert.equal(current.attachments[0].id, attachment.id);
  assert.deepEqual(current.turns, []);
});

test('keeps exact large input, preserves a rejected draft, and serializes only visible chat data', async (t) => {
  const { store } = await fixture(t);
  const runner = new ProjectChat(store, new ChatSession({ async *stream({ messages }) {
    assert.equal(messages.at(-1).content, '  ' + 'яя😀'.repeat(2500) + '\n ');
    yield 'Answer\n```js\nconst n = 1;\n```';
  } }, async () => 'test'));
  const over = '🙂'.repeat(35_000);
  const first = scope(store);
  await store.edit(first.chatId, first.workspaceId, (chat) => { chat.draft = over; });
  const failure = await send(runner, store, over);
  assert.match(failure.error, /128 KiB/);
  assert.equal(store.view().current.draft, over);
  const text = '  ' + 'яя😀'.repeat(2500) + '\n ';
  const accepted = await send(runner, store, text);
  assert.equal(accepted.turn.text, text);
  assert.equal(store.view().current.draft, '');
  const serialized = JSON.parse(serializeChat(store.view().current, 'json'));
  assert.deepEqual(serialized.messages.map((message) => message.role), ['user', 'assistant']);
  assert.equal(serialized.messages[0].text, text);
  assert(!('context' in serialized.messages[1]));
  assert.match(serializeChat(store.view().current, 'markdown'), /```js\nconst n = 1;/);
  assert.throws(() => serializeChat({ ...store.view().current, title: 'nvapi-' + 'a'.repeat(26) }, 'text'), /credential/);
  assert.throws(() => serializeChat({ ...store.view().current, title: 'AIza' + 'x'.repeat(26) }, 'text'), /credential/);
  assert.throws(() => serializeChat({ ...store.view().current, title: 'custom-secret-key' }, 'json', ['custom-secret-key']), /credential/);
});

test('Stop and Retry retain the original partial answer and snapshot its parameters without duplicates', async (t) => {
  const { store } = await fixture(t);
  const calls = [];
  const session = new ChatSession({ async *stream({ signal, model }) {
    calls.push(model);
    yield calls.length === 1 ? 'visible partial' : 'finished answer';
    if (calls.length === 1) await delay(5000, undefined, { signal });
  } }, async () => 'test');
  const runner = new ProjectChat(store, session);
  const first = await send(runner, store, 'Attempt this', env({ onDelta() { runner.stop(); } }));
  assert.equal(first.turn.attempts[0].status, 'stopped');
  assert.equal(first.turn.attempts[0].text, 'visible partial');
  const retry = await runner.start({ ...scope(store), id: randomUUID(), action: 'retry', turnId: first.turn.id,
    attemptId: first.turn.attempts[0].id }, env({ model: nvidiaModels[1] }));
  assert.deepEqual(calls, [nvidiaModels[0], nvidiaModels[0]]);
  assert.deepEqual(retry.turn.attempts.map(({ text }) => text), ['visible partial', 'finished answer']);
  assert.equal(store.view().current.turns.length, 1);
});

test('Regenerate Coding report does not call agents or rerun file operations', async (t) => {
  const { store } = await fixture(t, 'coding');
  let agentRuns = 0;
  let installed = 0;
  const agent = { async run(task) {
    agentRuns++;
    task.onEvent({ type: 'tool_started' });
    task.onDelta('Source report');
    return 'Source report';
  } };
  const coding = { async begin(_path, _prompt, _current, publish) {
    installed++;
    publish({ runId: randomUUID(), files: 'applied', tests: 'passed' });
    return { observe() {}, async finish() {} };
  } };
  const session = new ChatSession({ async *stream({ messages }) {
    assert.match(messages.at(-1).content, /Source report/);
    yield 'Rephrased report';
  } }, async () => 'fixture', agent, coding);
  const runner = new ProjectChat(store, session);
  const first = await send(runner, store, 'Create a file');
  const answer = first.turn.attempts[0];
  const second = await runner.start({ ...scope(store), id: randomUUID(), action: 'regenerate', turnId: first.turn.id, attemptId: answer.id }, env());
  assert.equal(second.turn.attempts[1].files, 'applied');
  assert.equal(second.turn.attempts[1].tests, 'passed');
  assert.equal(second.turn.attempts[1].text, 'Rephrased report');
  assert.equal(agentRuns, 1);
  assert.equal(installed, 1);
});

test('sends documented NVIDIA image parts only with an explicitly supported model', async (t) => {
  const { store } = await fixture(t);
  const { chatId, workspaceId } = scope(store);
  await store.addFiles(chatId, workspaceId, [{ id: randomUUID(), mime: 'image/png', name: 'image.png', size: 3, part: 0, parts: 1, image: 'AQID' }]);
  const requests = [];
  const provider = new NvidiaProvider(async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return new Response('data: {"choices":[{"finish_reason":"stop","delta":{"content":"Mock image response"}}]}\n\ndata: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const runner = new ProjectChat(store, new ChatSession(provider, async () => 'test'));
  assert.match((await send(runner, store, '', env())).error, /does not accept images/);
  assert.equal(requests.length, 0);
  const accepted = await send(runner, store, '', env({ model: nvidiaModels[1] }));
  assert.equal(accepted.turn.attempts[0].status, 'completed');
  assert.equal(requests[0].messages.at(-1).content[1].image_url.url, 'data:image/png;base64,AQID');
  assert.doesNotMatch(serializeChat(store.view().current, 'json'), /AQID|data:image/);
});

test('maps provider output truncation to a persisted partial response', async (t) => {
  const { store } = await fixture(t);
  const session = new ChatSession({ async *stream() { yield 'partial'; throw new ChatError('Output limit', 'provider_output_limit'); } }, async () => 'test');
  const result = await send(new ProjectChat(store, session), store, 'Long output');
  assert.equal(result.turn.attempts[0].status, 'partial');
  assert.equal(result.turn.attempts[0].text, 'partial');
});

test('preserves earlier agent text separately from the final response without duplication', async (t) => {
  const { store } = await fixture(t, 'inspect');
  const agent = { async run(task) {
    task.onEvent({ type: 'llm_request_started' });
    task.onDelta('Preliminary finding.');
    task.onEvent({ type: 'tool_started' });
    task.onEvent({ type: 'llm_request_started' });
    task.onDelta('Final finding.');
    return 'Final finding.';
  } };
  const sent = [];
  const coding = { async begin() { return { observe() {}, install() {}, async finish() {} }; } };
  const runner = new ProjectChat(store, new ChatSession({}, async () => 'fixture', agent, coding));
  const result = await send(runner, store, 'Inspect the fixture', env({ onDelta(text) { sent.push(text); } }));
  const attempt = result.turn.attempts[0];
  assert.equal(sent.join(''), 'Preliminary finding.\n\nFinal finding.');
  assert.equal(attempt.text, 'Final finding.');
  assert.deepEqual(attempt.updates, ['Preliminary finding.']);
  assert.notEqual(attempt.messageId, attempt.id);
});

test('recovers a running checkpoint without automatically replaying an interrupted agent task', async (t) => {
  const { path, store } = await fixture(t, 'coding');
  const target = scope(store);
  const existing = { id: randomUUID(), messageId: randomUUID(), text: 'Saved fragment', status: 'running', mode: 'coding',
    model: nvidiaModels[1], limits, sources: [], context: [] };
  const turnId = randomUUID();
  await store.begin(target.chatId, target.workspaceId,
    { id: turnId, at: Date.now(), text: 'Create fixture', attachments: [], attempts: [] }, existing, true);
  const reopened = new ChatLibraryStore(path, codec);
  await reopened.open('D:\\Project', 'root-a', 'coding');
  const restored = reopened.view().current.turns[0].attempts[0];
  assert.equal(restored.text, 'Saved fragment');
  assert.equal(restored.status, 'interrupted');
  let invoked = false;
  const runner = new ProjectChat(reopened, { async start() { invoked = true; } });
  const result = await runner.start({ ...target, id: randomUUID(), action: 'retry', turnId, attemptId: existing.id }, env());
  assert.match(result.error, /cannot be retried automatically/);
  assert.equal(invoked, false);
});

test('retains earlier turn attachment text in subsequent turns within context budget', async (t) => {
  const { store } = await fixture(t, 'coding');
  const target = scope(store);
  await store.addFiles(target.chatId, target.workspaceId, [{
    id: 'doc-1', name: 'spec.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    size: 120, part: 0, parts: 1, textParts: ['BavaGrab spec: FastAPI + SQLModel + React MUI. No social posts or OAuth.'],
  }]);
  const materials = [];
  const runner = new ProjectChat(store, {
    async start(_req, _settings, _onDelta, workspace) {
      materials.push(workspace.material);
      return { status: 'completed', answer: 'Spec summary.' };
    },
  });
  await runner.start({ ...target, id: randomUUID(), action: 'send', content: 'Read spec' }, env());
  await runner.start({ ...target, id: randomUUID(), action: 'send', content: 'Detail backend requirements' }, env());
  assert.match(materials[0], /BavaGrab spec: FastAPI \+ SQLModel/);
  assert.match(materials[1], /Earlier chat attachment data.*BavaGrab spec: FastAPI \+ SQLModel/);
});

test('clears rejected or unconfirmed coding drafts from attempt.text and tags updates transparently', async (t) => {
  const { store } = await fixture(t, 'coding');
  const agent = { async run(task) {
    task.onEvent({ type: 'llm_request_started' });
    task.onDelta('Unverified premature completion claim.');
    task.onDraftRejected?.('Unverified premature completion claim.');
    throw new AgentPartialResult('Agent stopped.', '**Collected evidence (local summary)**\n- Verified failure summary.', 'task_incomplete');
  } };
  const coding = { async begin() { return { observe() {}, install() {}, async finish() {} }; } };
  const runner = new ProjectChat(store, new ChatSession({}, async () => 'fixture', agent, coding));
  const result = await send(runner, store, 'Fix the build', env({ model: nvidiaModels[1] }));
  const attempt = result.turn.attempts[0];
  assert.equal(attempt.status, 'partial');
  assert.equal(attempt.text, '');
  assert.match(attempt.summary, /Verified failure summary/);
  assert.deepEqual(attempt.updates, ['[Unconfirmed draft rejected] Unverified premature completion claim.']);
});

test('accumulates chat metrics across turns and persists them across restart', async (t) => {
  const { path, store } = await fixture(t, 'chat');
  const provider = {
    async *stream(req) {
      req.onUsage?.({ inputTokens: 100, outputTokens: 25, totalTokens: 125, cachedTokens: 10, costUsd: 0.001 });
      yield 'Reply text';
    },
  };
  const runner = new ProjectChat(store, new ChatSession(provider, async () => 'fixture'));
  const first = await send(runner, store, 'First prompt', env({ model: nvidiaModels[1] }));
  assert.equal(first.turn.attempts[0].metrics.totalTokens, 125);
  assert.equal(first.turn.attempts[0].metrics.requests, 1);
  await send(runner, store, 'Second prompt', env({ model: nvidiaModels[1] }));

  const reopened = new ChatLibraryStore(path, codec);
  await reopened.open('D:\\Project', 'root-a', 'chat');
  const metrics = reopened.view().current.metrics;
  assert.equal(metrics.requests, 2);
  assert.equal(metrics.succeeded, 2);
  assert.equal(metrics.inputTokens, 200);
  assert.equal(metrics.outputTokens, 50);
  assert.equal(metrics.totalTokens, 250);
  assert.equal(metrics.cachedTokens, 20);
  assert.equal(metrics.costUsd, 0.002);
});

test('injects lightweight workspace overview into a brand new chat even with useHistory disabled', async (t) => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'bava-ws-'));
  const storeDir = await mkdtemp(join(tmpdir(), 'bava-store-'));
  t.after(async () => {
    await rm(workspaceDir, { recursive: true, force: true });
    await rm(storeDir, { recursive: true, force: true });
  });
  await writeFile(join(workspaceDir, 'package.json'), JSON.stringify({
    name: 'sample-app',
    version: '1.2.3',
    description: 'Sample workspace fixture',
    scripts: { build: 'tsc', test: 'node --test' },
  }));
  await writeFile(join(workspaceDir, 'README.md'), '# Sample App\nA desktop tool for testing.');

  const store = new ChatLibraryStore(storeDir, codec);
  await store.open(workspaceDir, 'root-ws', 'chat');
  assert.equal(store.view().useHistory, false);

  const received = [];
  const session = new ChatSession({ async *stream(input) { received.push(input.messages); yield 'OK'; } }, async () => 'test');
  const runner = new ProjectChat(store, session);
  const res = await send(runner, store, 'What project is this?', env({ path: workspaceDir, current: () => workspaceDir }));
  assert(res.turn.attempts[0].sources.some((source) => source.title === 'Workspace overview'));
  const payload = JSON.stringify(received.at(-1));
  assert.match(payload, /sample-app@1\.2\.3/);
  assert.match(payload, /Sample App/);
});

test('falls back to recent completed chat outcomes on generic prompts while excluding failed attempts', async (t) => {
  const { store } = await fixture(t);
  let fail = false;
  const received = [];
  const session = new ChatSession({
    async *stream(input) {
      received.push(input.messages);
      if (fail) throw new ChatError('Simulated failure');
      yield 'Implemented auth middleware cleanly';
    },
  }, async () => 'test');
  const runner = new ProjectChat(store, session);

  await send(runner, store, 'Add JWT auth middleware');
  await store.create('chat');
  fail = true;
  await send(runner, store, 'Broken attempt that should be excluded');
  fail = false;
  await store.create('chat');
  await store.setMemory(store.view().memory, true);

  const output = await send(runner, store, 'Что дальше?');
  assert(output.turn.attempts[0].sources.some((source) => source.kind === 'history' && /Implemented auth middleware cleanly/.test(source.text)));
  const payload = JSON.stringify(received.at(-1));
  assert.match(payload, /Implemented auth middleware cleanly/);
  assert.doesNotMatch(payload, /Broken attempt that should be excluded/);
});

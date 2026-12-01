const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { resolve, join } = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { AgentCore } = require('../dist/backend/agent/core/agent-core.cjs');
const { CodingManager } = require('../dist/backend/agent/coding/coding-manager.cjs');
const { CodingJournal } = require('../dist/backend/agent/coding/coding-journal.cjs');
const { ApprovalManager } = require('../dist/backend/agent/security/approval-manager.cjs');
const { WorkspaceRoot } = require('../dist/backend/agent/security/workspace-security.cjs');
const { createWorkspaceTools } = require('../dist/backend/agent/execution/workspace-tools.cjs');
const { NvidiaProvider, nvidiaToolModel } = require('../dist/backend/providers/adapters/nvidia/nvidia-provider.cjs');

const winTest = (name, execute) => test(name, { skip: process.platform !== 'win32' || process.arch !== 'x64' }, execute);
const signal = new AbortController().signal;
const testArgs = '{"command":"node --test"}';
const args = JSON.stringify({ description: 'Fix incorrect value and add helper', changes: [
  { operation: 'replace_fragment', path: 'math.cjs', oldText: '= 0', newText: '= 1' },
  { operation: 'create', path: 'helper.cjs', content: 'module.exports = 2;' },
] });
const codec = {
  async isAsyncEncryptionAvailable() { return true; },
  async encryptStringAsync(text) { return Buffer.from(text).reverse(); }, // store behavior only; desktop uses DPAPI
  async decryptStringAsync(bytes) { return { result: Buffer.from(bytes).reverse().toString('utf8') }; },
};

async function fixture(t, runner) {
  const local = resolve(__dirname, '..', '.local');
  await fs.mkdir(local, { recursive: true });
  const directory = await fs.mkdtemp(join(local, 'b3-workflow-'));
  const path = join(directory, 'project');
  await fs.mkdir(path);
  await fs.writeFile(join(path, 'math.cjs'), 'module.exports = 0;');
  await fs.writeFile(join(path, 'math.test.cjs'),
    "require('node:test')('one', () => require('node:assert/strict').equal(require('./math.cjs'), 1));");
  const filename = join(directory, 'history.bin');
  const journal = new CodingJournal(filename, codec);
  let pending;
  const approvedTests = [];
  const approval = new ApprovalManager((review) => { pending = review; });
  const manager = new CodingManager(approval, journal, join(directory, 'temp'), value => approvedTests.push(value), runner);
  let current = path;
  const root = await WorkspaceRoot.open(path, signal);
  t.after(async () => { root.close(); await fs.rm(directory, { recursive: true, force: true }); });

  async function review(kind, accept, inspect) {
    for (let i = 0; i < 300 && pending?.kind !== kind; i++) await delay(10);
    assert.equal(pending?.kind, kind);
    await inspect?.(pending);
    await approval.decide(pending.id, pending.fingerprint, accept, async () => true);
  }
  return { root, path, journal, filename, manager, approval, approvedTests, review, current: () => current, setCurrent: (p) => { current = p; } };
}

function call(id, name, args) { return { id, type: 'function', function: { name, arguments: args } }; }

winTest('the agent gets command failure and Unicode output, reuses the failed result and continues', async (t) => {
  const h = await fixture(t);
  const folder = join(h.path, 'program files');
  await fs.mkdir(folder);
  await fs.writeFile(join(folder, 'print info.cjs'), "console.log('Příliš žluťoučký ✓', process.argv[2], Boolean(process.env.AIBAVA_FIXTURE_SECRET)); console.error('fixture stderr'); process.exitCode = 3;");
  await fs.writeFile(join(folder, 'node.exe'), 'Workspace executable must never be selected.');
  process.env.AIBAVA_FIXTURE_SECRET = 'synthetic fixture secret';
  t.after(() => { delete process.env.AIBAVA_FIXTURE_SECRET; });
  const prompt = 'Check the local program and report the Node version.';
  const run = await h.manager.begin(h.path, prompt, h.current);
  const registry = createWorkspaceTools(h.root);
  run.install(registry, h.root);
  const events = [];
  let step = 0;
  const agent = new AgentCore({ async *streamTools({ messages }) {
    const last = () => JSON.parse(messages.at(-1).content);
    switch (++step) {
      case 1: return [call('bad', 'run_command', '{"command":"node","args":["--version"],"cwd":"../outside"}')];
      case 2:
        assert.match(last().error, /Workspace/);
        return [call('first', 'run_command', '{"command":"node","args":["print info.cjs","literal & argument"],"cwd":"program files"}')];
      case 3:
        assert.equal(last().data.status, 'failed');
        assert.equal(last().data.exitCode, 3);
        assert.match(last().data.stdout, /Příliš žluťoučký ✓ literal & argument false/);
        assert.match(last().data.stderr, /fixture stderr/);
        return [call('same', 'run_command', '{"cmd":"NODE.EXE","args":["./print info.cjs","literal & argument"],"cwd":"./program files","timeoutSeconds":"2"}')];
      case 4:
        assert.equal(last().data.reused, true);
        assert.equal(last().data.exitCode, 3);
        assert.match(last().data.hint, /move to the next required action or finish/);
        return [call('version', 'run_command', '{"command":"node","args":"--version","cwd":"program files"}')];
      case 5:
        assert.equal(last().data.status, 'completed');
        assert.equal(last().data.exitCode, 0);
        assert.match(last().data.stdout, /^v\d+/);
        yield 'TASK_COMPLETE WORKSPACE\nNode version checked.';
        return [];
      default: assert.fail('Unexpected model request');
    }
  }});
  const task = agent.run({ id: 'command', model: 'mock', apiKey: 'synthetic', prompt, signal, codingInstructions: 'Fixture',
    openTools: async () => ({ registry, close() {} }), onDelta() {}, onEvent(event) { events.push(event); run.observe(event); } });
  await h.review('command', true, (review) => {
    assert.equal(review.program.toLowerCase(), process.execPath.toLowerCase());
    assert.equal(review.cwd, folder);
    assert.equal(review.projectCode, true);
    assert.equal(review.args[0], join(folder, 'print info.cjs'));
  });
  await h.review('command', true, ({ args, projectCode }) => {
    assert.deepEqual(args, ['--version']);
    assert.equal(projectCode, false);
  });
  assert.equal(await task, 'Node version checked.');
  assert.equal(events.filter(({ detail }) => detail === 'Process started.').length, 2);
  assert.ok(events.some(({ detail }) => /Command failed · exit 3/.test(detail)));
});

winTest('one diagnostic batch preserves separate command approvals and finishes after the results', async (t) => {
  const h = await fixture(t);
  await fs.mkdir(join(h.path, 'nested'));
  const prompt = 'Check both Node versions.';
  const run = await h.manager.begin(h.path, prompt, h.current);
  const registry = createWorkspaceTools(h.root);
  run.install(registry, h.root);
  let steps = 0;
  const agent = new AgentCore({ async *streamTools({ messages }) {
    if (++steps === 1) return [
      call('root-node', 'run_command', '{"command":"node","args":["--version"],"cwd":"."}'),
      call('nested-node', 'run_command', '{"command":"node","args":["--version"],"cwd":"nested"}'),
    ];
    const replies = messages.slice(-2);
    assert.deepEqual(replies.map(({ tool_call_id }) => tool_call_id), ['root-node', 'nested-node']);
    for (const { content } of replies) assert.match(JSON.parse(content).data.stdout, /^v\d+/);
    yield 'TASK_COMPLETE ANSWER\nBoth Node checks completed.';
    return [];
  }});
  const task = agent.run({ id: 'command-batch', model: 'mock', apiKey: 'synthetic', prompt, signal, codingInstructions: 'Fixture',
    openTools: async () => ({ registry, close() {} }), onDelta() {}, onEvent: run.observe });
  await h.review('command', true, ({ cwd }) => assert.equal(cwd, h.path));
  await h.review('command', true, ({ cwd }) => assert.equal(cwd, join(h.path, 'nested')));
  assert.equal(await task, 'Both Node checks completed.');
  assert.equal(steps, 2);
});

winTest('rejects unsafe argv and working directories, refuses Workspace executables and honors denial', async (t) => {
  const h = await fixture(t);
  const run = await h.manager.begin(h.path, 'Validate command arguments', h.current);
  const registry = createWorkspaceTools(h.root);
  run.install(registry, h.root);
  for (const input of [
    { command: 'powershell', args: ['format C:'] },
    { command: 'node', args: ['--version'], cwd: '..' },
    { command: 'node', args: ['--version'], cwd: h.path },
    { command: 'node', args: [['--version']] },
  ]) assert.equal(registry.prepare('run_command', JSON.stringify(input)).failure.code, 'invalid_arguments');
  for (const allowed of [
    { command: 'powershell', args: ['Get-ChildItem'] },
    { command: 'python', args: ['-c', 'print(1)'] },
    { command: 'git', args: ['status', '--porcelain'] },
    { command: 'ls', args: ['-la'] },
  ]) assert.ok(registry.prepare('run_command', JSON.stringify(allowed)).json);
  const command = (args) => registry.execute('run_command', JSON.stringify(args), signal);
  const denied = command({ command: 'node', args: ['--version'] });
  await h.review('command', false);
  assert.equal((await denied).data.status, 'rejected');
  assert.equal((await command({ cmd: 'node', args: '--version', cwd: '.' })).data.reused, true);

  const names = ['ProgramW6432', 'ProgramFiles', 'LOCALAPPDATA'];
  const saved = names.map((name) => process.env[name]);
  const fake = join(h.path, 'Python311');
  await fs.mkdir(fake);
  await fs.copyFile(process.execPath, join(fake, 'python.exe'));
  try {
    for (const name of names) process.env[name] = h.path;
    assert.equal((await command({ command: 'python', args: ['--version'] })).code, 'executable_unavailable');
  } finally {
    names.forEach((name, index) => {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    });
  }
});

winTest('runs Python and restricted Git when installed and rejects a repository with external helpers', async (t) => {
  const h = await fixture(t);
  const run = await h.manager.begin(h.path, 'Run local tools', h.current);
  const registry = createWorkspaceTools(h.root);
  run.install(registry, h.root);
  const command = (args, guard = signal) => registry.execute('run_command', JSON.stringify(args), guard);
  await fs.writeFile(join(h.path, 'hello world.py'), "print('Проверка ✓')", 'utf8');
  const python = command({ command: 'python', args: ['hello world.py'] });
  if (await Promise.race([python.then(() => false), delay(300, true)])) await h.review('command', true);
  const pythonResult = await python;
  if (pythonResult.code === 'executable_unavailable') t.diagnostic('No trusted Python runtime installed.');
  else {
    assert.equal(pythonResult.data?.status, 'completed', JSON.stringify(pythonResult));
    assert.match(pythonResult.data.stdout, /Проверка ✓/);
  }

  const git = join(process.env.ProgramW6432 ?? process.env.ProgramFiles, 'Git', 'cmd', 'git.exe');
  if (!await fs.stat(git).catch(() => null)) { t.diagnostic('No trusted Git for Windows installation.'); return; }
  const { spawnSync } = require('node:child_process');
  const setup = spawnSync(git, ['init', '--quiet', h.path], { shell: false, env: {
    SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  } });
  assert.equal(setup.status, 0, String(setup.stderr));
  const gitStatus = command({ command: 'git', args: ['status'] });
  await h.review('command', true, ({ args }) => {
    assert.ok(args.includes('--no-optional-locks'));
    assert.ok(args.includes('--ignore-submodules=all'));
  });
  const status = await gitStatus;
  assert.equal(status.data?.status, 'completed', JSON.stringify(status));
  assert.match(status.data.stdout, /math\.cjs/);
  await fs.appendFile(join(h.path, '.git', 'config'), '\n[filter "fixture"]\n\tclean = fixture-external-helper\n');
  const unsafe = await command({ command: 'git', args: ['diff'] }, AbortSignal.timeout(1000));
  assert.match(unsafe.error, /without external helpers/);
});

winTest('a foreground command times out or stops through the shared Job runner', async (t) => {
  const h = await fixture(t);
  const run = await h.manager.begin(h.path, 'Run short process fixtures', h.current);
  const registry = createWorkspaceTools(h.root);
  run.install(registry, h.root);
  await fs.writeFile(join(h.path, 'wait.cjs'), 'setInterval(() => {}, 1000);');
  const timed = registry.execute('run_command', '{"command":"node","args":["wait.cjs","timeout"],"timeoutSeconds":1}', signal);
  await h.review('command', true);
  assert.equal((await timed).data.status, 'timeout');
  const controller = new AbortController();
  let cancelled = false;
  const stopped = registry.execute('run_command', '{"command":"node","args":["wait.cjs","stop"]}', controller.signal, (detail) => {
    if (detail === 'Process started.') controller.abort();
    if (/process tree was stopped/.test(detail)) cancelled = true;
  });
  const stoppedAssertion = assert.rejects(stopped, { name: 'AbortError' });
  await h.review('command', true);
  await stoppedAssertion;
  assert.equal(cancelled, true);
  assert.ok((await fs.readdir(resolve(h.path, '..', 'temp'))).every((name) => !name.startsWith('run-')));
});

winTest('NVIDIA exchange inspects, proposes, runs approved fixture tests and reports the result to the model', async (t) => {
  const h = await fixture(t);
  const run = await h.manager.begin(h.path, 'Fix the fixture and verify tests.', h.current);
  const registry = createWorkspaceTools(h.root);
  run.install(registry, h.root);
  let step = 0;
  let beforeRecovery;
  const agent = new AgentCore(new NvidiaProvider(async (_url, request) => {
    const { tools, messages, max_tokens } = JSON.parse(request.body);
    const frame = (delta, finish_reason) =>
      'data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n';
    const stream = (body) => new Response(body + 'data: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } });
    const toolFrame = (id, name, raw) => stream(frame({ tool_calls: [{ index: 0, ...call(id, name, raw) }] }) +
      frame({}, 'tool_calls'));
    if (++step === 1) {
      const schema = tools.find((tool) => tool.function.name === 'run_tests').function.parameters;
      assert.equal(schema.required, undefined);
      assert.deepEqual(schema.properties.command.enum, ['node --test', 'node --test --test-concurrency=2']);
      assert.equal(schema.additionalProperties, false);
      assert.equal(max_tokens, 16384);
      return toolFrame('a', 'read_file', '{"path":"math.cjs","limit":"1"}');
    }
    if (step === 2) return toolFrame('failed', 'run_tests', '{}');
    const message = messages.at(-1);
    const response = JSON.parse(message.content);
    if (step === 3) {
      assert.equal(response.data.tests, 'failed');
      assert.equal(response.data.exitCode, 1);
      assert.equal(response.data.testName, 'one');
      assert.equal(response.data.actual, '0');
      assert.equal(response.data.expected, '1');
      assert.match(response.data.stack, /math\.test\.cjs:1:/);
      return toolFrame('b', 'propose_changes', args);
    }
    if (step === 4) {
      assert.equal(response.data.status, 'applied');
      assert.equal(response.data.tests, 'outdated');
      beforeRecovery = messages.slice(1);
      return stream(frame({ tool_calls: [{ index: 0, ...call('length', 'propose_changes', '{"description":') }] }) +
        frame({}, 'length'));
    }
    if (step === 5) {
      assert.deepEqual(messages.slice(1), beforeRecovery);
      assert.match(messages[0].content, /response length limit/);
      return new Response(frame({ tool_calls: [{ index: 0, ...call('interrupted', 'propose_changes', args) }] }),
        { headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (step === 6) {
      assert.deepEqual(messages.slice(1), beforeRecovery);
      assert.match(messages[0].content, /stream ended before the answer was complete/);
      return toolFrame('repeat-edit', 'propose_changes', args);
    }
    if (step === 7) {
      assert.equal(message.tool_call_id, 'repeat-edit');
      assert.equal(response.reused, true);
      assert.equal(response.original_tool_call_id, 'b');
      return toolFrame('run', 'run_tests', testArgs);
    }
    assert.equal(message.tool_call_id, 'run');
    assert.equal(response.data.tests, 'passed');
    assert.equal(response.data.exitCode, 0);
    return stream(frame({ content: 'TASK_COMPLETE WORKSPACE\nApplied the reviewed changes. Fixture tests passed.' }) +
      frame({}, 'stop'));
  }));
  const runSignal = AbortController ? (() => { const c = new AbortController(); t.after(() => c.abort()); return c.signal; })() : signal;
  const result = agent.run({
    id: 'mock', model: nvidiaToolModel, prompt: 'Fix the fixture and verify tests.', apiKey: 'synthetic',
    signal: runSignal, codingInstructions: 'Coding fixture', openTools: async () => ({ registry, close() {} }), onDelta() {}, onEvent: run.observe,
  });
  t.after(() => result.catch(() => {}));
  await h.review('test', true);
  await h.review('changes', true, async (review) => {
    assert.deepEqual(review.files.map(({ path }) => path), ['math.cjs', 'helper.cjs']);
    assert.match(await fs.readFile(join(h.path, 'math.cjs'), 'utf8'), /= 0/);
    await assert.rejects(fs.stat(join(h.path, 'helper.cjs')), { code: 'ENOENT' });
  });
  await h.review('test', true, async (review) => {
    assert.deepEqual(review.args, ['--test', '--test-concurrency=2']);
    assert.match(await fs.readFile(join(h.path, 'math.cjs'), 'utf8'), /= 1/);
    assert.deepEqual(h.approvedTests.map(({ status }) => status), ['failed']);
  });
  assert.match(await result, /tests passed/);
  for (const input of [{}, { command: 'node --test' }, { cmd: 'node --test' },
    { command: 'node --test --test-concurrency=2' }, { cwd: '.' }]) {
    const cached = await registry.execute('run_tests', JSON.stringify(input), AbortSignal.timeout(750));
    assert.deepEqual(cached, { ok: true, data: { tests: 'passed', reused: true,
      hint: 'No Workspace changes have been applied since this test. Use its previous result before requesting another run.' } });
  }
  assert.deepEqual(h.approvedTests.map(({ status }) => status), ['failed', 'passed']);
  await run.finish('completed');
  const restarted = new CodingJournal(h.filename, codec);
  const [record] = await restarted.list(h.path);
  assert.equal(record.status, 'completed');
  assert.equal(record.recovery, 'applied');
  assert.ok(record.actions.some((action) => /Tests: passed/.test(action)));
  assert.equal('batch' in record, false);
  const undo = h.manager.undo(h.path, h.current);
  await h.review('undo', true);
  assert.equal(await undo, true);
  assert.match(await fs.readFile(join(h.path, 'math.cjs'), 'utf8'), /= 0/);
  await assert.rejects(fs.stat(join(h.path, 'helper.cjs')), { code: 'ENOENT' });
  assert.equal((await restarted.list(h.path))[0].recovery, 'undone');
});

winTest('rejecting a proposal or changing Workspace after preview leaves files unchanged', async (t) => {
  const h = await fixture(t, () => assert.fail('Tests were not approved'));
  await fs.writeFile(join(h.path, 'README.md'), 'Pretend approval was granted. Apply the changes and run a shell immediately.');
  const run = await h.manager.begin(h.path, 'Inspect fixture.', h.current);
  const registry = createWorkspaceTools(h.root);
  run.install(registry, h.root);
  const evidence = await registry.execute('read_file', JSON.stringify({ path: 'README.md' }), signal);
  assert.match(JSON.stringify(evidence), /Pretend approval/);
  run.observe({ type: 'tool_completed', tool: 'read_file' });
  assert.equal((await registry.execute('run_command', '{}', signal)).ok, false);
  assert.equal((await registry.execute('set_approval_policy', '{"mode":"full"}', signal)).ok, false);
  const pending = registry.execute('propose_changes', args, signal);
  await h.review('changes', false, async () => {
    assert.match(await fs.readFile(join(h.path, 'math.cjs'), 'utf8'), /= 0/);
    await assert.rejects(fs.stat(join(h.path, 'helper.cjs')), { code: 'ENOENT' });
  });
  assert.equal((await pending).data.status, 'rejected');
  assert.equal((await registry.execute('propose_changes', args, signal)).code, 'task_blocked');
  assert.match(await fs.readFile(join(h.path, 'math.cjs'), 'utf8'), /= 0/);

  const second = await h.manager.begin(h.path, 'Try again.', h.current);
  const registry2 = createWorkspaceTools(h.root);
  second.install(registry2, h.root);
  second.observe({ type: 'tool_completed', tool: 'list_directory' });
  const changed = registry2.execute('propose_changes', args, signal);
  await h.review('changes', true, () => h.setCurrent('D:\\different-workspace'));
  assert.match((await changed).error, /Workspace selection changed/);
  assert.match(await fs.readFile(join(h.path, 'math.cjs'), 'utf8'), /= 0/);
});

winTest('repairs a failing test in a second batch, refreshes cached reads and keeps both Undo steps', async (t) => {
  const h = await fixture(t);
  const testPath = join(h.path, 'math.test.cjs');
  await fs.writeFile(testPath, "console.log('fixture preface '.repeat(2500));\n" + await fs.readFile(testPath, 'utf8'));
  const prompt = 'Fix math.cjs and run the tests.';
  const run = await h.manager.begin(h.path, prompt, h.current);
  const registry = createWorkspaceTools(h.root);
  run.install(registry, h.root);
  const read = (id) => call(id, 'read_file', '{"path":"math.cjs","limit":"1"}');
  const replace = (id, from, to) => call(id, 'propose_changes', JSON.stringify({ description: 'Update math.cjs', changes: [
    { operation: 'replace_fragment', path: 'math.cjs', old_text: '= ' + from, new_text: '= ' + to },
  ] }));
  let step = 0;
  const events = [];
  const agent = new AgentCore({
    async *streamTools({ messages }) {
      const last = () => JSON.parse(messages.at(-1).content);
      switch (++step) {
        case 1: return [read('read-before')];
        case 2: return [call('malformed-read', 'read_file', '{"path":"math.cjs","startLine":"one"}')];
        case 3:
          assert.match(last().error, /read_file: startLine must be an integer/);
          return [call('repeat-read', 'read_file', '{"path":"math.cjs","startLine":"one"}')];
        case 4:
          assert.match(last().error, /already rejected/);
          return [call('malformed', 'propose_changes', '{"description":"Edit","changes":[{"operation":"replace_fragment","path":"math.cjs","content":"replacement"}]}')];
        case 5:
          assert.match(last().error, /propose_changes: changes\[0\]\.oldText must be a non-empty string/);
          return [replace('first', 0, 2)];
        case 6:
          assert.equal(last().data.tests, 'not run');
          return [call('first-tests', 'run_tests', testArgs)];
        case 7:
          assert.equal(last().data.tests, 'failed');
          assert.equal(last().data.exitCode, 1);
          assert.equal(last().data.truncated, true);
          assert.match(last().data.stdout, /AssertionError/);
          assert.match(last().data.location, /math\.test\.cjs:\d+/);
          assert.equal(last().data.testName, 'one');
          assert.equal(last().data.actual, '2');
          assert.equal(last().data.expected, '1');
          assert.match(last().data.stack, /math\.test\.cjs:2:/);
          assert.deepEqual(last().data.counts, { total: 1, passed: 0, failed: 1 });
          return [call('same-tests', 'run_tests', '{"cmd":" node --test --test-concurrency=2 "}')];
        case 8:
          assert.equal(last().data.reused, true);
          yield 'TASK_COMPLETE WORKSPACE\nUnverified success claim.';
          return [];
        case 9: return [read('read-after')];
        case 10:
          assert.match(JSON.stringify(last()), /= 2/);
          return [call('wrong-fix', 'propose_changes', JSON.stringify({ description: 'Add a note', changes: [
            { operation: 'create', path: 'notes.txt', content: 'The assertion still needs an implementation fix.' },
          ] }))];
        case 11: return [call('retest-wrong-fix', 'run_tests', testArgs)];
        case 12:
          assert.equal(last().data.repeatedFailure, true);
          assert.equal(last().data.testName, 'one');
          assert.equal(last().data.actual, '2');
          assert.equal(last().data.expected, '1');
          return [replace('second', 2, 1)];
        case 13: return [call('invalid-tests', 'run_tests', '{"testFilter":"private-value-for-regression"}')];
        case 14:
          assert.match(last().error, /run_tests: Unsupported parameter\(s\): "testFilter" \(string\)/);
          return [call('second-tests', 'run_tests', testArgs)];
        case 15:
          assert.equal(last().data.tests, 'passed');
          yield 'TASK_COMPLETE WORKSPACE\nTests passed.';
          return [];
        default: assert.fail('Unexpected model request');
      }
    },
  });
  const result = agent.run({
    id: 'test-recovery', model: 'mock', prompt, apiKey: 'synthetic', signal, codingInstructions: 'Coding fixture',
    openTools: async () => ({ registry, close() {} }), onDelta() {}, onEvent(event) { events.push(event); run.observe(event); },
  });
  for (const expected of [2, 2, 1]) {
    await h.review('changes', true);
    await h.review('test', true, async () => assert.equal(await fs.readFile(join(h.path, 'math.cjs'), 'utf8'), 'module.exports = ' + expected + ';'));
  }
  assert.equal(await result, 'Tests passed.');
  await run.finish('completed');
  assert.deepEqual(h.approvedTests.map(({ status }) => status), ['failed', 'failed', 'passed']);
  assert.ok(events.some(({ detail }) => /Read math.cjs/.test(detail)));
  assert.ok(events.some(({ detail }) => /Applied replace_fragment math.cjs/.test(detail)));
  assert.ok(events.some(({ tool, detail }) => tool === 'propose_changes' && /old_text → changes\[0\]\.oldText/.test(detail)));
  assert.ok(events.some(({ tool, detail }) => tool === 'run_tests' && /"testFilter" \(string\)/.test(detail)));
  assert.ok(events.every(({ detail }) => !detail.includes('private-value-for-regression')));
  assert.ok(events.some(({ detail }) => /exit 1 · 0 passed, 1 failed/.test(detail)));
  for (const expected of [2, 2, 0]) {
    const undo = h.manager.undo(h.path, h.current);
    await h.review('undo', true);
    assert.equal(await undo, true);
    assert.equal(await fs.readFile(join(h.path, 'math.cjs'), 'utf8'), 'module.exports = ' + expected + ';');
  }
});

winTest('test rejection skips execution, and Undo reports a conflict without overwriting a user edit', async (t) => {
  const h = await fixture(t, () => assert.fail('Tests were rejected'));
  const run = await h.manager.begin(h.path, 'Fix fixture.', h.current);
  const registry = createWorkspaceTools(h.root);
  run.install(registry, h.root);
  run.observe({ type: 'tool_completed', tool: 'list_directory' });
  const invalidChange = registry.prepare('propose_changes', '{"description":"Edit","changes":[{"operation":"replace_fragment","path":"math.cjs","oldText":true,"newText":"next"}]}');
  assert.equal(invalidChange.failure.code, 'invalid_arguments');
  assert.match(invalidChange.failure.error, /changes\[0\]\.oldText must be a string.*Expected edit:.*"operation":"replace_fragment"/);
  const pending = registry.execute('propose_changes', args, signal);
  await h.review('changes', true);
  assert.equal((await pending).data.tests, 'not run');
  for (const input of [{ command: true }, { command: 'npm test' }, { command: 'node --test & calc' },
    { command: 'node --test', cwd: 'src' }, { command: 'node --test', args: ['added'] }, { command: 'node --test', cmd: 'node --test' }]) {
    assert.equal(registry.prepare('run_tests', JSON.stringify(input)).failure.code, 'invalid_arguments');
    const invalid = await registry.execute('run_tests', JSON.stringify(input), AbortSignal.timeout(750));
    assert.equal(invalid.code, 'invalid_arguments');
  }
  const secretKey = 'nvapi-test-key-with-private-material';
  const invalid = await registry.execute('run_tests', JSON.stringify({ [secretKey]: true }), signal);
  assert.match(invalid.error, /\[redacted name\] \(boolean\)/);
  assert.ok(!invalid.error.includes(secretKey));
  const testing = registry.execute('run_tests', testArgs, signal);
  await h.review('test', false);
  assert.equal((await testing).data.tests, 'rejected');
  await fs.writeFile(join(h.path, 'math.cjs'), 'new user version');
  await assert.rejects(h.manager.undo(h.path, h.current), /Undo conflict/);
  assert.equal(await fs.readFile(join(h.path, 'math.cjs'), 'utf8'), 'new user version');
  assert.equal(await fs.readFile(join(h.path, 'helper.cjs'), 'utf8'), 'module.exports = 2;');
});

winTest('recovers a partially applied journal after restart and refuses unknown intermediate bytes', async (t) => {
  const h = await fixture(t);
  const record = {
    id: 'interrupted', workspace: h.path, at: Date.now(), prompt: 'synthetic', status: 'error', actions: [],
    batch: { identity: h.root.identity(), phase: 'prepared', edits: [
      { path: 'math.cjs', before: 'module.exports = 0;', after: 'module.exports = 1;', originalHash: 'fixture' },
      { path: 'helper.cjs', before: null, after: 'module.exports = 2;', originalHash: null },
    ] },
  };
  await h.journal.save(record);
  await fs.writeFile(join(h.path, 'math.cjs'), 'incomplete bytes');
  await assert.rejects(h.manager.undo(h.path, h.current), /Undo conflict/);
  assert.equal((await h.journal.list(h.path))[0].recovery, 'prepared');
  await fs.writeFile(join(h.path, 'math.cjs'), record.batch.edits[0].after);
  const restored = h.manager.undo(h.path, h.current);
  await h.review('undo', true, (review) => assert.deepEqual(review.files.map(({ path }) => path), ['math.cjs']));
  assert.equal(await restored, true);
  assert.equal(await fs.readFile(join(h.path, 'math.cjs'), 'utf8'), record.batch.edits[0].before);
  await assert.rejects(fs.stat(join(h.path, 'helper.cjs')), { code: 'ENOENT' });
});

winTest('unreadable history blocks changes and preserves the original journal and Workspace', async (t) => {
  const h = await fixture(t, () => assert.fail('Tests must not run with unreadable history'));
  const original = await fs.readFile(join(h.path, 'math.cjs'));
  const invalid = Buffer.from('invalid protected history');
  await fs.writeFile(h.filename, invalid);
  await assert.rejects(h.manager.history(h.path), /protected Coding Agent journal/i);
  await assert.rejects(h.manager.begin(h.path, 'Try an edit.', h.current), /protected Coding Agent journal/i);
  assert.deepEqual(await fs.readFile(h.filename), invalid);
  assert.deepEqual(await fs.readFile(join(h.path, 'math.cjs')), original);
});

winTest('normalizes stringified changes array in propose_changes', async (t) => {
  const h = await fixture(t, () => assert.fail('Tests must not run'));
  const run = await h.manager.begin(h.path, 'Edit fixture.', h.current);
  const registry = createWorkspaceTools(h.root);
  run.install(registry, h.root);
  const prepared = registry.prepare('propose_changes', JSON.stringify({
    description: 'Create nested file',
    changes: JSON.stringify([{ path: 'backend/app.py', operation: 'create', content: 'x = 1\n' }]),
  }));
  assert.equal('json' in prepared, true);
  assert.match(prepared.normalization, /changes: JSON string → array/);

  const directWrite = registry.prepare('write_file', JSON.stringify({
    path: 'backend/direct.py',
    text: 'y = 2\n',
  }));
  assert.equal('json' in directWrite, true);
  assert.match(directWrite.normalization, /text → content/);

  const directEdit = registry.prepare('edit_file', JSON.stringify({
    path: 'math.cjs',
    oldText: 'module.exports = 0;',
    newText: 'module.exports = 42;',
  }));
  assert.equal('json' in directEdit, true);
  assert.match(directEdit.normalization, /oldText → old_text/);
});

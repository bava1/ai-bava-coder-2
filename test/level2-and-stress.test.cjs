const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { AgentCore } = require('../dist/backend/agent/core/agent-core.cjs');
const { ApprovalManager } = require('../dist/backend/agent/security/approval-manager.cjs');
const { diffFile } = require('../dist/backend/agent/coding/change-proposals.cjs');
const { CodingJournal } = require('../dist/backend/agent/coding/coding-journal.cjs');
const { CodingManager } = require('../dist/backend/agent/coding/coding-manager.cjs');
const { compactContext } = require('../dist/backend/agent/core/context-compaction.cjs');
const { createWorkspaceTools, supportsText } = require('../dist/backend/agent/execution/workspace-tools.cjs');
const { uvicornExample } = require('../dist/backend/agent/execution/development-command.cjs');
const { ManagedServers } = require('../dist/backend/agent/execution/managed-servers.cjs');
const { ToolRegistry } = require('../dist/backend/agent/core/tool-registry.cjs');
const { WorkspaceRoot } = require('../dist/backend/agent/security/workspace-security.cjs');
const { installCommandTool } = require('../dist/backend/agent/execution/workspace-command.cjs');

test('compactContext sleeps below limit and shrinks older tool payloads above limit', () => {
  const measure = (value) => Buffer.byteLength(JSON.stringify(value));
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'Build feature X' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.py"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ ok: true, data: { path: 'a.py', lines: Array.from({ length: 120 }, (_, i) => `line ${i} padding text`) } }) },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'run_command', arguments: '{"command":"pytest"}' } }] },
    { role: 'tool', tool_call_id: 'c2', content: JSON.stringify({ ok: true, data: { status: 'failed', exitCode: 1, stdout: 'recent test failure tail' } }) },
  ];

  const untouched = compactContext(messages, [], 100_000, measure);
  assert.equal(untouched.compacted, false);
  assert.equal(untouched.messages.length, messages.length);

  const shrunk = compactContext(messages, [], 1200, measure);
  assert.equal(shrunk.compacted, true);
  assert.ok(shrunk.afterBytes <= 1200);
  // Ensure system stays free of untrusted history while the user prompt keeps its original text verbatim.
  assert.equal(shrunk.messages[0].content, 'sys');
  assert.match(shrunk.messages[1].content, /^Build feature X/);
  assert.match(shrunk.messages.at(-1).content, /recent test failure tail/);

  const impossible = compactContext(messages, [], 10, measure);
  assert.equal(impossible.compacted, false);
});

test('AgentCore streams live coding deltas without duplicating completion text and auto-compacts context', async () => {
  const deltas = [];
  const events = [];
  const registry = new ToolRegistry();
  registry.register({
    definition: { type: 'function', function: { name: 'read_big', description: 'Read big chunk', parameters: { type: 'object', properties: { n: { type: 'number' } } } } },
    execute: async () => ({ payload: 'x'.repeat(2500) }),
  });

  let callIndex = 0;
  const agent = new AgentCore({
    async *streamTools({ onProgress }) {
      callIndex++;
      if (callIndex === 1) {
        onProgress?.({ toolName: 'write_file', argumentChars: 2048 });
        return [{ id: 't1', type: 'function', function: { name: 'read_big', arguments: '{"n":1}' } }];
      }
      if (callIndex === 2) {
        return [{ id: 't2', type: 'function', function: { name: 'read_big', arguments: '{"n":2}' } }];
      }
      yield 'TASK_COMPLETE ';
      yield 'WORKSPACE\n';
      yield 'Created module ';
      yield 'and verified.';
      return [];
    },
  });

  const answer = await agent.run({
    id: 'live-1',
    model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    prompt: 'Inspect big chunk',
    apiKey: '',
    signal: AbortSignal.timeout(5000),
    codingInstructions: 'Coding mode',
    limits: { profile: 'quick', steps: 8, calls: 8, timeoutMs: 30_000, readBytes: 100_000, resultBytes: 10_000, totalResultBytes: 50_000, contextBytes: 3800 },
    openTools: async () => ({ registry, close() {} }),
    onDelta: (text) => deltas.push(text),
    onEvent: (ev) => events.push(ev),
  });

  assert.equal(answer, 'Created module and verified.');
  assert.equal(deltas.join(''), 'Created module and verified.');
  assert.ok(events.some((e) => e.type === 'agent_responding' && /Generating write_file \(2\.0 KB\)/.test(e.detail)));
  assert.ok(events.some((e) => e.type === 'tool_reused' && /Compacted earlier context/.test(e.detail)));
});

test('uvicornExample defaults to venv and ManagedServers reports immediate crash instead of running', async () => {
  assert.equal(JSON.parse(uvicornExample).environment, 'venv');

  const servers = new ManagedServers(() => {});
  const launched = await servers.start('ws-1', 18765, AbortSignal.timeout(5000), async (_sig, started) => {
    started(() => ({ stdout: '', stderr: 'ModuleNotFoundError: No module named bava_grab', truncated: false }));
    return { status: 'failed', exitCode: 1, stderr: 'ModuleNotFoundError: No module named bava_grab', truncated: false };
  });
  assert.equal(launched.status, 'failed');
  assert.equal(launched.exitCode, 1);
  assert.match(launched.stderr, /ModuleNotFoundError/);
});

test('PowerShell normalizer handles 2>nul, piped head/tail, and head+tail output truncation', async () => {
  const dir = await fs.mkdtemp(join(process.cwd(), '.tmp-l2-test-'));
  try {
    const root = await WorkspaceRoot.open(dir, AbortSignal.timeout(2000));
    try {
      const registry = new ToolRegistry();
      const servers = new ManagedServers(() => {});
      installCommandTool(
        registry,
        root,
        dir,
        dir,
        async () => ({ method: 'Full Access', verify() {} }),
        async () => {},
        () => {},
        () => 1,
        servers,
      );

      const pipePrep = registry.prepare('run_command', JSON.stringify({
        command: 'echo line1 && node -e "console.log(\'line2\\nline3\')" 2>nul | head -1',
      }));
      assert.ok(pipePrep.json);
      const pipeRes = await registry.execute('run_command', pipePrep, AbortSignal.timeout(10_000), () => {}, 'call-1');
      assert.equal(pipeRes.ok, true, JSON.stringify(pipeRes));
      assert.equal(pipeRes.data.status, 'completed', JSON.stringify(pipeRes));
      assert.match(pipeRes.data.stdout, /line1/);
      assert.match(pipeRes.data.stdout, /line2/);
      assert.doesNotMatch(pipeRes.data.stdout, /line3/);

      const longPrep = registry.prepare('run_command', JSON.stringify({
        command: 'node -e "console.log(\'HEAD_MARKER\'); for (let i=0;i<900;i++) console.log(\'middle line \' + i + \' 0123456789abcdef\'); console.log(\'TAIL_SHORT_SUMMARY_INFO\')"',
      }));
      assert.ok(longPrep.json);
      const longRes = await registry.execute('run_command', longPrep, AbortSignal.timeout(10_000), () => {}, 'call-2');
      assert.equal(longRes.ok, true);
      assert.match(longRes.data.stdout, /HEAD_MARKER/);
      assert.match(longRes.data.stdout, /Intermediate output omitted/);
      assert.match(longRes.data.stdout, /TAIL_SHORT_SUMMARY_INFO/);

      // 1) str.format() must not trigger destructive format-disk filter (while format C: stays blocked).
      const formatCodePrep = registry.prepare('run_command', JSON.stringify({
        command: 'node -e "console.log(\'fmt-\' + String(42))" && powershell -Command "Write-Output (\'row-{0}\' -f 7)"',
      }));
      assert.ok(formatCodePrep.json);
      const formatPythonPrep = registry.prepare('run_command', JSON.stringify({
        command: 'echo "value=format(1)" | grep -A 1 "format"',
      }));
      assert.ok(formatPythonPrep.json, JSON.stringify(formatPythonPrep));
      const formatPythonRes = await registry.execute('run_command', formatPythonPrep, AbortSignal.timeout(10_000), () => {}, 'call-fmt');
      assert.equal(formatPythonRes.ok, true);
      assert.equal(formatPythonRes.data.status, 'completed', JSON.stringify(formatPythonRes));
      assert.match(formatPythonRes.data.stdout, /format\(1\)/);

      const diskFormatPrep = registry.prepare('run_command', JSON.stringify({ command: 'format C:' }));
      assert.equal(diskFormatPrep.failure?.code, 'invalid_arguments');

      // 2) timeout / sleep, piped grep, and cmd if exist ... del ... translate cleanly.
      await fs.writeFile(join(dir, 'temp_dummy.txt'), 'bye');
      const cmdStylePrep = registry.prepare('run_command', JSON.stringify({
        command: 'timeout /t 0 >nul && if exist temp_dummy.txt del temp_dummy.txt',
      }));
      assert.ok(cmdStylePrep.json);
      const cmdStyleRes = await registry.execute('run_command', cmdStylePrep, AbortSignal.timeout(10_000), () => {}, 'call-cmd');
      assert.equal(cmdStyleRes.ok, true);
      assert.equal(cmdStyleRes.data.status, 'completed', JSON.stringify(cmdStyleRes));
      await assert.rejects(fs.access(join(dir, 'temp_dummy.txt')));

      // 3) uvicorn --app-dir without explicit --port must keep --port intact (not overwrite port with src path).
      await fs.mkdir(join(dir, 'src'), { recursive: true });
      const uvicornPrep = registry.prepare('run_command', JSON.stringify({
        command: 'python',
        args: ['-m', 'uvicorn', 'app.main:app', '--app-dir', 'src'],
        environment: 'system',
        background: true,
        port: 18911,
      }));
      assert.ok(uvicornPrep.json, JSON.stringify(uvicornPrep));
      const parsedUvicorn = JSON.parse(uvicornPrep.json);
      assert.equal(parsedUvicorn.port, 18911);
      assert.equal(parsedUvicorn.args[4], 'src');
    } finally {
      root.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('delete_file removes non-text local artifacts such as SQLite .db files after approval', async () => {
  const base = await fs.mkdtemp(join(process.cwd(), '.tmp-l2-del-'));
  const wsDir = join(base, 'ws');
  await fs.mkdir(wsDir);
  await fs.writeFile(join(wsDir, 'bava_grab.db'), Buffer.from([0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x00, 0x01]));
  try {
    const codec = {
      async isAsyncEncryptionAvailable() { return true; },
      async encryptStringAsync(text) { return Buffer.from(text).reverse(); },
      async decryptStringAsync(bytes) { return { result: Buffer.from(bytes).reverse().toString('utf8') }; },
    };
    const approval = new ApprovalManager(() => {});
    const journal = new CodingJournal(join(base, 'journal.bin'), codec);
    const manager = new CodingManager(approval, journal, join(base, 'tmp'), () => {}, undefined, () => async () => ({ method: 'Full Access', verify() {} }));
    const run = await manager.begin(wsDir, 'Delete db', () => wsDir);
    const root = await WorkspaceRoot.open(wsDir, AbortSignal.timeout(5000));
    try {
      const registry = new ToolRegistry();
      run.install(registry, root);
      const prep = registry.prepare('delete_file', JSON.stringify({ path: 'bava_grab.db' }));
      assert.ok(prep.json, JSON.stringify(prep));
      const res = await registry.execute('delete_file', prep, AbortSignal.timeout(5000), () => {}, 'del-db-1');
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.data.status, 'applied', JSON.stringify(res));
      await assert.rejects(fs.access(join(wsDir, 'bava_grab.db')));
    } finally {
      await run.finish('completed');
      root.close();
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('diffFile handles targeted edits in >2000 line files and ManagedServers.probe retries startup', async () => {
  const { createServer: httpServer } = require('node:http');
  const { setTimeout: delay } = require('node:timers/promises');

  const lines = Array.from({ length: 2400 }, (_, i) => `const line_${i} = ${i};`);
  const before = lines.join('\n');
  const edited = [...lines];
  edited[1200] = 'const line_1200 = "updated";';
  const preview = diffFile({ path: 'big.js', before, after: edited.join('\n'), originalHash: 'abc' });
  assert.equal(preview.operation, 'replace');
  assert.ok(preview.diff.some((d) => d.kind === 'added' && d.text.includes('"updated"')));
  assert.ok(preview.diff.length < 30);

  const server = httpServer((_req, res) => { res.statusCode = 200; res.end('ok'); });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const { port } = server.address();
  await new Promise((res) => server.close(res));

  const delayedServer = httpServer((_req, res) => { res.statusCode = 200; res.end('ready'); });
  const servers = new ManagedServers(() => {});
  await servers.start('ws-probe', port, AbortSignal.timeout(5000), async (_sig, started) => {
    started(() => ({ stdout: '', stderr: '', truncated: false }));
    setTimeout(() => delayedServer.listen(port, '127.0.0.1'), 250).unref();
    await delay(5000);
    return { status: 'cancelled', exitCode: 0, truncated: false };
  }).catch(() => {});

  const registry = new ToolRegistry();
  servers.install(registry, 'ws-probe');
  const listRes = await registry.execute('manage_process', '{"action":"list"}', AbortSignal.timeout(2000), () => {}, 'p-list');
  const id = listRes.data.processes[0].id;
  const probeRes = await registry.execute('manage_process', JSON.stringify({ action: 'probe', id, path: '/' }), AbortSignal.timeout(4000), () => {}, 'p-probe');
  assert.equal(probeRes.ok, true, JSON.stringify(probeRes));
  assert.equal(probeRes.data.reachable, true, JSON.stringify(probeRes));
  assert.equal(probeRes.data.statusCode, 200);
  await servers.stop('ws-probe');
  await new Promise((res) => delayedServer.close(res));
});

test('workspace-tools supports extra web extensions and guides read_file on binary files', async () => {
  assert.equal(supportsText('icon.svg'), true);
  assert.equal(supportsText('templates/home.jinja2'), true);
  assert.equal(supportsText('schema.prisma'), true);

  const dir = await fs.mkdtemp(join(process.cwd(), '.tmp-l2-bin-'));
  await fs.writeFile(join(dir, 'data.db'), Buffer.from([0x53, 0x51, 0x4c, 0x00]));
  try {
    const root = await WorkspaceRoot.open(dir, AbortSignal.timeout(2000));
    try {
      const registry = createWorkspaceTools(root);
      const res = await registry.execute('read_file', JSON.stringify({ path: 'data.db' }), AbortSignal.timeout(2000));
      assert.equal(res.ok, false, JSON.stringify(res));
      assert.match(res.error, /Python or PowerShell/);
    } finally {
      root.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('PowerShell diagnostic commands mentioning pytest are not marked as test suites and Python Scripts dir is on PATH', async () => {
  const dir = await fs.mkdtemp(join(process.cwd(), '.tmp-l2-diag-'));
  try {
    const root = await WorkspaceRoot.open(dir, AbortSignal.timeout(5000));
    try {
      const registry = new ToolRegistry();
      const servers = new ManagedServers(() => {});
      installCommandTool(
        registry,
        root,
        dir,
        dir,
        async () => ({ method: 'Full Access', verify() {} }),
        async () => {},
        () => {},
        () => 1,
        servers,
      );

      const diagPrep = registry.prepare('run_command', JSON.stringify({
        command: 'python -c "import sys, os; p=os.environ.get(\'PATH\',\'\').lower(); d=os.path.join(os.path.dirname(sys.executable),\'Scripts\'); print(\'SCRIPTS_IN_PATH=\' + str((not os.path.isdir(d)) or (d.lower() in p)))" && echo "pip show pytest"',
      }));
      assert.ok(diagPrep.json, JSON.stringify(diagPrep));
      const diagRes = await registry.execute('run_command', diagPrep, AbortSignal.timeout(10_000), () => {}, 'diag-scripts');
      assert.equal(diagRes.ok, true, JSON.stringify(diagRes));
      assert.equal(diagRes.data.status, 'completed', JSON.stringify(diagRes));
      assert.match(diagRes.data.stdout, /SCRIPTS_IN_PATH=True/);
      assert.equal(diagRes.data.tests, undefined);

      const falseSuitePrep = registry.prepare('run_command', JSON.stringify({
        command: 'python --version; echo "checking pytest version" && python -m pytest --version; exit 1',
      }));
      assert.ok(falseSuitePrep.json, JSON.stringify(falseSuitePrep));
      const falseSuiteRes = await registry.execute('run_command', falseSuitePrep, AbortSignal.timeout(10_000), () => {}, 'diag-pytest-ver');
      assert.equal(falseSuiteRes.ok, true, JSON.stringify(falseSuiteRes));
      assert.equal(falseSuiteRes.data.status, 'failed');
      assert.equal(falseSuiteRes.data.tests, undefined);
    } finally {
      root.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('node --test keeps file arguments, failed suites are not cached, inline node -e is preserved, and safe .npmrc is allowed', async () => {
  const { visiblePart } = require('../dist/backend/agent/security/workspace-security.cjs');
  assert.equal(visiblePart('.npmrc'), true);
  assert.equal(supportsText('frontend/.npmrc'), true);

  const dir = await fs.mkdtemp(join(process.cwd(), '.tmp-l2-runner-'));
  try {
    await fs.writeFile(join(dir, 'one.test.cjs'), "const test = require('node:test'); const assert = require('node:assert/strict'); test('one', () => assert.equal(1, 1));\n");
    await fs.writeFile(join(dir, 'fail.test.cjs'), "const test = require('node:test'); const assert = require('node:assert/strict'); test('fail', () => assert.equal(1, 2));\n");
    const root = await WorkspaceRoot.open(dir, AbortSignal.timeout(5000));
    try {
      const registry = new ToolRegistry();
      const servers = new ManagedServers(() => {});
      let revision = 0;
      installCommandTool(
        registry,
        root,
        dir,
        dir,
        async () => ({ method: 'Full Access', verify() {} }),
        async () => {},
        (changed) => { if (changed) revision++; },
        () => revision,
        servers,
      );

      // 1) node --test <file> runs only the targeted file and keeps args intact.
      const single = await registry.execute('run_command', JSON.stringify({ command: 'node', args: ['--test', 'one.test.cjs'] }), AbortSignal.timeout(10_000));
      assert.equal(single.ok, true, JSON.stringify(single));
      assert.equal(single.data.status, 'completed');
      assert.equal(single.data.tests, 'passed');

      // 2) Failed test suite is NOT cached as reused: true on rerun.
      const firstFail = await registry.execute('run_command', JSON.stringify({ command: 'node', args: ['--test', 'fail.test.cjs'] }), AbortSignal.timeout(10_000));
      assert.equal(firstFail.data.status, 'failed');
      assert.equal(firstFail.data.tests, 'failed');
      const secondFail = await registry.execute('run_command', JSON.stringify({ command: 'node', args: ['--test', 'fail.test.cjs'] }), AbortSignal.timeout(10_000));
      assert.equal(secondFail.data.reused, undefined);
      assert.equal(secondFail.data.status, 'failed');

      // 3) Inline node -e containing && / > is not wrapped into PowerShell.
      const inlinePrep = registry.prepare('run_command', JSON.stringify({ command: 'node', args: ['-e', 'console.log(2 > 1 && 3 > 2)'] }));
      assert.ok(inlinePrep.json, JSON.stringify(inlinePrep));
      assert.equal(JSON.parse(inlinePrep.json).command, 'node');
      const inlineRes = await registry.execute('run_command', inlinePrep, AbortSignal.timeout(10_000));
      assert.equal(inlineRes.data.status, 'completed');
      assert.match(inlineRes.data.stdout, /^true/);
    } finally {
      root.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { createServer } = require('node:net');
const { createServer: httpServer } = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const { WorkspaceRoot } = require('../dist/backend/agent/security/workspace-security.cjs');
const { ToolRegistry } = require('../dist/backend/agent/core/tool-registry.cjs');
const { installCommandTool } = require('../dist/backend/agent/execution/workspace-command.cjs');
const { ManagedServers } = require('../dist/backend/agent/execution/managed-servers.cjs');
const { AgentCore, AgentPartialResult } = require('../dist/backend/agent/core/agent-core.cjs');

const uvicorn = {
  command: 'python', args: ['-m', 'uvicorn', 'bava_grab.main:app', '--app-dir', 'src', '--host', '127.0.0.1', '--port', '8765'],
  cwd: '.', environment: 'system', background: true, port: 8765,
};

test('rejects dependency flags, external working paths and unmanaged service parameters', async () => {
  const tools = new ToolRegistry();
  installCommandTool(tools, {}, '', '', () => assert.fail('Must not authorize'), async () => {}, () => {});
  const prepare = (input) => tools.prepare('run_command', JSON.stringify(input));
  assert.ok(prepare({ command: 'ls', args: ['-la'] }).json);
  assert.ok(prepare(uvicorn).json);
  assert.ok(prepare({ ...uvicorn, args: ['-m', 'uvicorn', 'main:app'] }).json);
  assert.ok(prepare({ ...uvicorn, args: [...uvicorn.args, '--reload'] }).json);
  for (const dir of ['../outside', 'C:/outside', '/outside', '\\\\server\\share']) {
    assert.match(prepare({ ...uvicorn, args: ['-m', 'uvicorn', 'main:app', '--app-dir', dir] }).failure.error, /Invalid --app-dir/);
  }
  assert.match(prepare({ ...uvicorn, port: 8766 }).failure.error, /--port must match/);
  assert.match(prepare({ ...uvicorn, background: 'true' }).failure.error, /background must be a boolean/);
  for (const request of [
    { command: 'npm', args: ['install', '-g', 'fixture'] },
    { command: 'python', args: ['-m','uvicorn','main:app','--host','0.0.0.0'], background:true, port:8000 },
    { command: 'npm', args: ['run','dev'], background:true },
    { command: 'node', args: ['--version'], directory: 'sub', cwd: '.' },
    { command: 'node', args: ['--version'], path: '.', cwd: '.' },
    { command: 'powershell', args: ['diskpart'] },
  ]) assert.equal(tools.prepare('run_command', JSON.stringify(request)).failure?.code, 'invalid_arguments', JSON.stringify(request));
  for (const [input, cwd] of [[{ path: '.' }, '.'], [{ directory: 'sub' }, 'sub']]) {
    const result = tools.prepare('run_command', JSON.stringify({ command: 'node', args: ['--version'], ...input }));
    assert.equal(JSON.parse(result.json).cwd, cwd);
  }
  new ManagedServers().install(tools, 'one');
  assert.equal((await tools.execute('manage_process', '{"action":"stop","id":"11111111-1111-1111-1111-111111111111"}', AbortSignal.timeout(1000))).ok, false);
  assert.equal(tools.prepare('manage_process', '{"action":"probe","id":"11111111-1111-1111-1111-111111111111","path":"//outside.invalid"}').failure.code, 'invalid_arguments');
});

test('agent receives command outcomes and preserves capabilities in the final report', async () => {
  const registry = new ToolRegistry();
  const servers = new ManagedServers();
  installCommandTool(registry, {}, '', '', () => assert.fail('Mock must not authorize'), async () => {}, () => {}, undefined, servers);
  servers.install(registry, '');
  const execute = registry.execute.bind(registry);
  registry.execute = async (name, prepared, signal) => {
    if ('failure' in prepared) return execute(name, prepared, signal);
    const args = JSON.parse(prepared.json);
    if (name === 'manage_process') {
      return { ok: true, data: args.action === 'status' ? { id, status: 'running', stderr: 'Uvicorn running' } :
        { id, status: 'running', reachable: true, ready: true, statusCode: 200, url: 'http://127.0.0.1:8765/docs' } };
    }
    if (args.args[0] === '--version') return { ok: true, data: { status: 'rejected', exitCode: null } };
    if (args.background) return { ok: true, data: { status: 'running', id, exitCode: null } };
    return { ok: true, data: { status: 'completed', exitCode: 0, stdout: 'Name: fastapi' } };
  };
  const id = '11111111-1111-1111-1111-111111111111';
  const tool = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
  const results = (messages) => Object.fromEntries(messages.filter(({ role }) => role === 'tool')
    .map(({ tool_call_id, content }) => [tool_call_id, JSON.parse(content)]));
  let step = 0;
  const events = [];
  const agent = new AgentCore({ async *streamTools({ messages, tools }) {
    const observed = results(messages);
    switch (++step) {
      case 1: {
        const byName = Object.fromEntries(tools.map(({ function: def }) => [def.name, def]));
        assert.match(byName.run_command.description, /FastAPI\/Uvicorn.*manage_process/);
        assert.deepEqual(byName.manage_process.parameters.properties.action.enum, ['list', 'status', 'stop', 'probe']);
        return [
          tool('rejected', 'run_command', { command: 'python', args: ['--version'] }),
          tool('invalid', 'run_command', { ...uvicorn, args: ['-m', 'uvicorn', 'main:app', '--host', '0.0.0.0', 'fixture-sensitive-data'] }),
          tool('deps', 'run_command', { command: 'python', args: ['-m', 'pip', 'show', 'fastapi'], environment: 'system' }),
        ];
      }
      case 2:
        assert.equal(observed.rejected.data.status, 'rejected');
        assert.equal(observed.invalid.code, 'invalid_arguments');
        assert.match(observed.deps.data.stdout, /fastapi/);
        return [tool('launch', 'run_command', uvicorn)];
      case 3:
        assert.equal(observed.launch.data.id, id);
        return [tool('status', 'manage_process', { action: 'status', id }), tool('http', 'manage_process', { action: 'probe', id, path: '/docs' })];
      default: {
        assert.deepEqual(tools, []);
        assert.match(messages[0].content, /Windows.*plain-language.*JSON plans/);
        const report = JSON.parse(messages.at(-1).content);
        assert.match(report.availableDuringRun.join(' '), /managed Vite\/Uvicorn.*probe HTTP/);
        const operations = Object.fromEntries(report.operationalEvidence.map((entry) => [entry.tool_call_id, entry]));
        assert.equal(operations.rejected.status, 'rejected');
        assert.match(operations.rejected.label, /--version/);
        assert.equal(operations.invalid.status, 'validation_failed');
        assert.equal(operations.http.statusCode, 200);
        yield 'Dependency found, managed server reached HTTP 200.';
        return [];
      }
    }
  } });
  await assert.rejects(agent.run({
    id: 'command-evidence', model: 'fixture', apiKey: 'fixture-key', prompt: 'Check the temporary backend.',
    signal: AbortSignal.timeout(5000), codingInstructions: 'Coding fixture',
    openTools: async () => ({ registry, close() {} }), onDelta() {}, onEvent: (event) => events.push(event),
    limits: { profile: 'custom', steps: 4, calls: 10, timeoutMs: 30000, readBytes: 4096, resultBytes: 8192, totalResultBytes: 8192, contextBytes: 16384 },
  }), (error) => error instanceof AgentPartialResult && /HTTP 200/.test(error.summary) &&
    /Collected evidence.*python --version.*rejected/s.test(error.summary));
  assert.ok(events.some(({ type, detail }) => type === 'tool_failed'));
  assert.doesNotMatch(JSON.stringify(events), /fixture-sensitive-data/);
});

test('a busy loopback port is reported as a startup failure without starting a process', async (t) => {
  const listener = createServer();
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
  const servers = new ManagedServers();
  const result = await servers.start('fixture', listener.address().port, AbortSignal.timeout(2000),
    () => assert.fail('Must not spawn on an occupied port'));
  assert.equal(result.status, 'could_not_start');
  assert.equal(result.exitCode, null);
  assert.match(result.error, /port is unavailable/);
  assert.equal(servers.hasRunning(), false);
});

test('guarded Python executes src-layout HTTP, Swagger and OpenAPI in isolated system and venv fixtures', {
  skip: process.platform !== 'win32' || process.arch !== 'x64' || !process.env.BAVA_TEST_PYTHON_DEPS,
}, async (t) => {
  const workspace = await fs.mkdtemp(resolve('.local', 'uvicorn-'));
  const signal = AbortSignal.timeout(90_000);
  const root = await WorkspaceRoot.open(workspace, signal);
  const registry = new ToolRegistry();
  const servers = new ManagedServers();
  t.after(async () => { await servers.stop(); root.close(); await fs.rm(workspace, { recursive: true, force: true }); });
  const approvals = [];
  let approve = false;
  installCommandTool(registry, root, workspace, join(workspace, 'tmp'), async (preview) => {
    approvals.push(preview);
    return approve ? { method: 'Fixture approval', verify() {} } : undefined;
  }, async () => {}, () => {}, undefined, servers);
  servers.install(registry, workspace);
  const execute = (name, request) => registry.execute(name, JSON.stringify(request), signal);
  const data = async (name, request) => {
    const result = await execute(name, request);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.data;
  };
  const run = (request) => data('run_command', request);
  const manage = (action, id, path) => data('manage_process', { action, id, path });
  const freePort = async () => {
    const listener = createServer();
    return new Promise((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(0, '127.0.0.1', () => {
        const { port } = listener.address();
        listener.close((error) => error ? reject(error) : resolve(port));
      });
    });
  };
  const source = async (cwd) => {
    const directory = join(workspace, cwd, 'src', 'bava_grab');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(join(directory, 'main.py'), [
      'import sys',
      'from fastapi import FastAPI',
      'print("fixture startup", flush=True)',
      'app = FastAPI(title="Bava fixture")',
      '@app.get("/health")',
      'def health(): return {"venv": sys.prefix != sys.base_prefix}',
    ].join('\n'));
  };
  await source('.');
  const rejected = await run(uvicorn);
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.exitCode, null);
  assert.deepEqual((await manage('list')).processes, []);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].args.at(-1), join(workspace, 'src'));
  approve = true;
  const pip = (args, environment = 'system', cwd = '.') => run({ command: 'python', args: ['-m', 'pip', ...args], environment, cwd });
  assert.match((await pip(['--version'])).stdout, /pip/);
  const missing = await pip(['show', 'bava-fixture-package-never-installed']);
  assert.equal(missing.status, 'failed');
  assert.equal(missing.exitCode, 1);
  assert.match(missing.error, /not installed/);
  const badPath = await execute('run_command', { ...uvicorn, args: ['-m', 'uvicorn', 'bava_grab.main:app', '--app-dir', 'missing'] });
  assert.equal(badPath.code, 'invalid_arguments');
  const linked = join(workspace, 'linked');
  await fs.symlink(resolve('src'), linked, 'junction');
  assert.equal((await execute('run_command', { ...uvicorn, args: ['-m', 'uvicorn', 'bava_grab.main:app', '--app-dir', 'linked'] })).code, 'invalid_arguments');
  assert.equal((await execute('run_command', { command: 'python', args: ['--version'], environment: 'venv' })).code, 'venv_unavailable');

  await source('venv-backend');
  assert.equal((await run({ command: 'python', args: ['-m','venv','.venv'], cwd: 'venv-backend' })).status, 'completed');
  const unavailablePort = await freePort();
  const absent = await run({ ...uvicorn, args: ['-m','uvicorn','bava_grab.main:app','--app-dir','src'],
    cwd: 'venv-backend', environment: 'venv', port: unavailablePort });
  let ended = absent;
  for (let i = 0; i < 80 && ended.status === 'running'; i++) {
    await delay(75);
    ended = await manage('status', absent.id);
  }
  assert.equal(ended.status, 'failed', JSON.stringify(ended));
  assert.equal(ended.exitCode, 1);
  assert.match(ended.stderr, /No module named uvicorn/);
  assert.equal((await manage('probe', absent.id, '/docs')).reachable, false);

  await fs.cp(process.env.BAVA_TEST_PYTHON_DEPS, workspace, { recursive: true });
  await fs.cp(process.env.BAVA_TEST_PYTHON_DEPS, join(workspace, 'venv-backend', '.venv', 'Lib', 'site-packages'), { recursive: true });
  for (const environment of ['system', 'venv']) {
    const cwd = environment === 'system' ? '.' : 'venv-backend';
    // System Python has no global fixture installation. Its local imports are
    // exercised by launch; pip's isolated metadata check inspects installed packages.
    const packages = await pip(environment === 'system' ? ['show', 'pip'] : ['show', 'fastapi', 'uvicorn'], environment, cwd);
    assert.equal(packages.exitCode, 0, JSON.stringify(packages));
    assert.match(packages.stdout, environment === 'system' ? /Name: pip/ : /Name: fastapi/);
    if (environment === 'venv') assert.match(packages.stdout, /Name: uvicorn/);
    const port = await freePort();
    const launch = { ...uvicorn, cwd, port, environment, args: [...uvicorn.args.slice(0, -1), String(port)] };
    const launched = await run(launch);
    assert.equal(launched.status, 'running', JSON.stringify(launched));
    assert.match(launched.hint, /readiness is unverified/);
    const approved = approvals.length;
    const repeated = await run(launch);
    assert.equal(repeated.reused, true);
    assert.equal(repeated.id, launched.id);
    assert.equal(approvals.length, approved);
    const conflict = await execute('run_command', { ...launch, args: ['-m','uvicorn','main:app','--app-dir','src'] });
    assert.match(conflict.error, /already uses this port/);
    let ready;
    for (let i = 0; i < 80 && !ready?.ready; i++) {
      ready = await manage('probe', launched.id, '/health');
      if (!ready.ready) await delay(100);
    }
    assert.equal(ready.statusCode, 200, JSON.stringify(ready));
    for (const path of ['/docs', '/openapi.json']) assert.equal((await manage('probe', launched.id, path)).statusCode, 200);
    assert.match(await (await fetch(launched.url + '/docs')).text(), /Swagger UI/);
    assert.equal((await (await fetch(launched.url + '/openapi.json')).json()).info.title, 'Bava fixture');
    assert.equal((await (await fetch(launched.url + '/health')).json()).venv, environment === 'venv');
    const state = await manage('status', launched.id);
    assert.match(state.stdout, /fixture startup/);
    assert.match(state.stderr, /Uvicorn running/);
    if (environment === 'system') assert.equal((await manage('stop', launched.id)).status, 'cancelled');
    else { await servers.stop(); assert.equal((await manage('status', launched.id)).status, 'cancelled'); }
    assert.equal((await manage('probe', launched.id)).reachable, false);
  }
});

test('Coding Agent reports researched discrepancies in its last step and stays partial', async () => {
  const registry = new ToolRegistry();
  registry.register({ definition: { type:'function', function:{ name:'read_file', description:'Read', parameters:{} } },
    async execute() { return { path:'README.md', lines:[{line:1,text:'Authentication is missing'}] }; } });
  let requests = 0;
  const agent = new AgentCore({ async *streamTools({ messages, tools }) {
    if (++requests === 1) return [{ id:'fixture', type:'function', function:{name:'read_file',arguments:'{"path":"README.md"}'} }];
    assert.deepEqual(tools, []);
    const evidence = JSON.parse(messages.at(-1).content);
    assert.match(evidence.task, /Attached specification/);
    assert.match(evidence.evidence[0].data.lines[0].text, /missing/);
    yield 'Authentication is missing. Other requirements were not verified.';
    return [];
  }});
  await assert.rejects(agent.run({ id:'partial', model:'fixture', apiKey:'fixture', prompt:'Compare the project.',
    input:{role:'user',content:'Compare the project.\nAttached specification: Authentication is required.'},
    signal:AbortSignal.timeout(4000), codingInstructions:'Coding fixture',
    openTools:async()=>({registry,close(){}}),onDelta(){},onEvent(){},
    limits:{profile:'custom',steps:2,calls:3,timeoutMs:3000,readBytes:4096,resultBytes:8192,totalResultBytes:8192,contextBytes:8192},
  }), (error) => error instanceof AgentPartialResult && error.code === 'task_incomplete' &&
    /Authentication is missing/.test(error.summary));
  assert.equal(requests,2);
});

test('npm and venv run within the guarded project, and revision invalidates prior verification', {
  skip: process.platform !== 'win32' || process.arch !== 'x64',
}, async (t) => {
  const workspace = await fs.mkdtemp(resolve('.local', 'dev-tools-'));
  const runtime = await fs.mkdtemp(resolve('.local', 'dev-runtime-'));
  const signal = AbortSignal.timeout(60_000);
  const root = await WorkspaceRoot.open(workspace, signal);
  t.after(async () => {
    root.close();
    await fs.rm(workspace, {recursive:true,force:true});
    await fs.rm(runtime, {recursive:true,force:true});
  });
  const registry = new ToolRegistry();
  let revision = 0;
  let approved = 0;
  installCommandTool(registry, root, workspace, runtime, async () => {
    approved++; return { method:'Fixture approval', verify(){} };
  }, async () => {}, (changed) => { if (changed) revision++; }, () => revision);
  const run = (command, args, options={}) => registry.execute('run_command', JSON.stringify({command,args,...options}), signal);
  const completed = async (...args) => {
    const result = await run(...args);
    assert.equal(result.data?.status, 'completed', JSON.stringify(result));
    return result.data;
  };
  const npm = await run('npm',['--version']);
  if (npm.code !== 'executable_unavailable') {
    assert.match(npm.data.stdout,/^\d+\./);
    await fs.writeFile(join(workspace,'package.json'), JSON.stringify({name:'fixture',version:'1.0.0',
      scripts:{build:'node build.cjs',test:'node --test'},private:true}));
    await fs.writeFile(join(workspace,'build.cjs'), "console.log('build 1')");
    await fs.writeFile(join(workspace,'sample.test.cjs'), "require('node:test')('fixture', () => {})");
    await completed('npm',['install']);
    await completed('npm',['ci']);
    assert.match((await completed('npm',['run','build'])).stdout,/build 1/);
    const before = approved;
    assert.equal((await completed('npm',['run','build'])).reused,true);
    assert.equal(approved,before);
    await fs.writeFile(join(workspace,'build.cjs'), "console.log('build 2')");
    revision++;
    assert.match((await completed('npm',['run','build'])).stdout,/build 2/);
    assert.equal((await completed('npm',['test'])).tests,'passed');
    await fs.writeFile(join(workspace,'.npmrc'),'global=true');
    assert.match((await run('npm',['ls'])).error, /\.npmrc/);
  } else t.diagnostic('No supported npm installation.');
  const created = await run('python',['-m','venv','.venv']);
  if (created.code === 'executable_unavailable') { t.diagnostic('No supported Python installation.'); return; }
  assert.equal(created.data?.status,'completed',JSON.stringify(created));
  assert.match((await completed('python',['-m','pip','--version'])).stdout,/\.venv/);
  const wheelName = 'bava_fixture-1.0-py3-none-any.whl';
  await fs.writeFile(join(workspace,'make-wheel.py'), [
    'from zipfile import ZipFile',
    'with ZipFile("' + wheelName + '", "w") as wheel:',
    '    wheel.writestr("bava_fixture.py", "fixture = 42")',
    '    dist = "bava_fixture-1.0.dist-info/"',
    '    wheel.writestr(dist + "METADATA", "Metadata-Version: 2.1\\nName: bava-fixture\\nVersion: 1.0\\n")',
    '    wheel.writestr(dist + "WHEEL", "Wheel-Version: 1.0\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n")',
    '    wheel.writestr(dist + "RECORD", "")',
  ].join('\n'));
  await completed('python',['make-wheel.py'],{environment:'venv'});
  const wheel = await fs.readFile(join(workspace, wheelName));
  const index = httpServer((request, response) => {
    response.setHeader('Cache-Control', 'public, max-age=3600');
    if (request.url === '/simple/bava-fixture/') {
      response.setHeader('Content-Type', 'text/html');
      response.end('<a href="/' + wheelName + '">' + wheelName + '</a>');
    } else if (request.url === '/' + wheelName) response.end(wheel);
    else { response.statusCode = 404; response.end(); }
  });
  await new Promise((done, fail) => index.once('error', fail).listen(0, '127.0.0.1', done));
  t.after(() => new Promise((done) => index.close(done)));
  await fs.writeFile(join(workspace,'fixture-requirements.txt'),
    '--trusted-host 127.0.0.1\n--index-url http://127.0.0.1:' + index.address().port + '/simple/\nbava-fixture==1.0\n');
  await completed('python',['-m','pip','install','-r','fixture-requirements.txt']);
  assert.match((await completed('python',['-m','pip','show','bava-fixture'])).stdout,/Name: bava-fixture/i);
  assert.ok((await fs.readdir(join(runtime, 'pip-cache'))).length > 0);
  assert.ok((await fs.readdir(workspace)).includes('.venv'));
  assert.equal((await fs.readdir(workspace)).includes('pip'), false);
  assert.ok((await fs.readdir(runtime)).every((name) => !name.startsWith('run-')));
  await fs.writeFile(join(workspace,'sqlite-check.py'), "import sqlite3\nwith sqlite3.connect('fixture.sqlite') as c:\n c.execute('create table if not exists items(id integer)')\n c.execute('insert into items values (1)')\nwith sqlite3.connect('fixture.sqlite') as c:\n print(c.execute('select count(*) from items').fetchone()[0])");
  assert.match((await completed('python',['sqlite-check.py'],{environment:'venv'})).stdout,/^1/);
  const cfg = join(workspace,'.venv','pyvenv.cfg');
  await fs.appendFile(cfg,'\nhome = C:\\fixture-untrusted\n');
  assert.match((await run('python',['--version'],{environment:'venv'})).error, /supported Python installation/);
});

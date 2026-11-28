import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const [exe, output, legacy] = process.argv.slice(2);
assert.ok(exe && output && legacy, 'Pass the Portable EXE, a new evidence directory, and the 0.1.0 Portable EXE.');
const artifact = resolve(exe);
const evidence = resolve(output);
const harness = fileURLToPath(new URL('verify-ux.cjs', import.meta.url));
const digest = async (filename) => createHash('sha256').update(await readFile(filename)).digest('hex');
const asarHash = await digest(join(artifact, '..', 'win-unpacked', 'resources', 'app.asar'));
const releaseHash = await digest(artifact);
await mkdir(evidence);
const fixtures = await mkdtemp(resolve('.local', 'release-exe-'));
const electron = "process.mainModule.require('electron/main')";

async function until(check, timeout = 60_000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(100);
  }
  throw new Error('Timed out waiting for the released app');
}

async function reservePort() {
  const server = createServer();
  await new Promise((ready, reject) => server.on('error', reject).listen(0, '127.0.0.1', ready));
  const { port } = server.address();
  await new Promise((ready, reject) => server.close((error) => error ? reject(error) : ready()));
  return port;
}

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((ready, reject) => {
    socket.addEventListener('open', ready, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let id = 0;
  return {
    close: () => socket.close(),
    command(method, params) {
      return new Promise((ready, reject) => {
        const request = ++id;
        const done = (error, value) => {
          clearTimeout(timer);
          socket.removeEventListener('message', receive);
          if (error) reject(error);
          else ready(value);
        };
        const timer = setTimeout(() => done(new Error('Inspector timed out: ' + method)), 12_000);
        function receive({ data }) {
          const response = JSON.parse(data);
          if (response.id === request) done(response.error && new Error(response.error.message), response.result);
        }
        socket.addEventListener('message', receive);
        socket.send(JSON.stringify({ id: request, method, params }));
      });
    },
  };
}

async function launch(filename, root) {
  const profile = join(root, 'profile');
  const temporary = join(root, 'temp');
  await mkdir(temporary, { recursive: true });
  await mkdir(profile, { recursive: true });
  const windows = process.env.SystemRoot;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|temp|tmp|node_options|electron_run_as_node)$/i.test(key)));
  Object.assign(env, { Path: join(windows, 'System32') + ';' + windows, TEMP: temporary, TMP: temporary });
  const port = await reservePort();
  const child = spawn(filename, ['--user-data-dir=' + profile, '--inspect=127.0.0.1:' + port,
    '--enable-logging=file', '--log-file=' + join(root, 'chromium.log')], {
    env, cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = [];
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => log.push(chunk));
  let status;
  child.once('error', (error) => { status = { error: error.message }; });
  child.once('exit', (code, signal) => { status = { code, signal }; });
  let inspector;
  const quitFixture = `(() => {
    const app = process.mainModule?.require('electron/main').app;
    if (app?.getPath('userData').toLowerCase() === ${JSON.stringify(profile.toLowerCase())} &&
        process.env.PORTABLE_EXECUTABLE_FILE?.toLowerCase() === ${JSON.stringify(filename.toLowerCase())}) {
      setTimeout(() => app.quit(), 100);
    }
  })()`;
  async function saveLog() {
    await writeFile(join(root, basename(filename) + '.log'), Buffer.concat(log));
  }
  try {
    const url = await until(async () => {
      assert.equal(status, undefined, `Exited during startup: ${JSON.stringify(status)}`);
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(500) });
        return (await response.json())[0]?.webSocketDebuggerUrl;
      } catch { return undefined; }
    });
    assert.equal(new URL(url).hostname, '127.0.0.1');
    assert.equal(Number(new URL(url).port), port);
    inspector = await connect(url);
    const evaluate = async (expression) => {
      const result = await inspector.command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description);
      return result.result.value;
    };
    const info = await until(() => evaluate(`(() => {
      if (!process.mainModule) return null;
      const { app, BrowserWindow } = ${electron};
      if (!app?.isReady() || !BrowserWindow) return null;
      const window = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === 'app://desktop/index.html');
      if (!window) return null;
      return { pid: process.pid, execPath: process.execPath, appPath: app.getAppPath(), profile: app.getPath('userData'),
        portableLauncher: process.env.PORTABLE_EXECUTABLE_FILE, arch: process.arch, version: app.getVersion(),
        packaged: app.isPackaged, page: window.webContents.getURL() };
    })()`));
    assert.equal(info.profile.toLowerCase(), profile.toLowerCase());
    assert.equal(info.portableLauncher?.toLowerCase(), filename.toLowerCase());
    assert.ok(info.packaged && info.arch === 'x64' && info.execPath.toLowerCase().startsWith(temporary.toLowerCase() + '\\'));
    return {
      info, evaluate, env,
      suspendInspector: () => { inspector.close(); inspector = undefined; },
      async finish() {
        try { assert.equal((await until(() => status, 105_000)).code, 0); }
        finally { inspector?.close(); await saveLog(); }
      },
      async close() {
        try {
          if (!status) {
            inspector ??= await connect(url);
            await evaluate(quitFixture);
          }
        }
        catch { /* The app may have just quit. */ }
        inspector?.close();
        await until(() => status, 10_000);
        await saveLog();
      },
    };
  } catch (error) {
    if (inspector) await inspector.command('Runtime.evaluate', { expression: quitFixture }).catch(() => undefined);
    inspector?.close();
    await saveLog();
    throw error;
  }
}

const runs = [];
const outcomes = [];
async function verify(root, phase, shots) {
  const running = await launch(artifact, root);
  try {
    assert.equal(running.info.version, '0.1.2');
    assert.equal(await digest(running.info.appPath), asarHash);
    runs.push({ phase, ...running.info });
    await writeFile(join(evidence, 'runtime-provenance.json'), JSON.stringify({ artifact, releaseHash, asarHash, runs }, null, 2));
    const options = JSON.stringify({ archive: running.info.appPath, fixture: root, phase, shots, packaged: true });
    await running.evaluate(`process.mainModule.require(${JSON.stringify(harness)})(${options})`);
    running.suspendInspector();
    await running.finish();
    const proof = await readFile(join(root, 'verify-ux-' + phase + '.log'), 'utf8');
    const markers = { run: 'PASS: desktop UX and screenshots', restore: 'PASS: window bounds', legacy: 'PASS: profile and protected test credential' };
    assert.ok(proof.includes(markers[phase]), proof || 'No acceptance log from the packaged process');
    const passed = proof.split(/\r?\n/).filter((line) => line.startsWith('PASS:'));
    outcomes.push(...passed);
    console.log(passed.join('\n'));
  } catch (error) {
    await running.close().catch(() => undefined);
    throw error;
  }
}

const freshRoot = join(fixtures, 'fresh');
await verify(freshRoot, 'run', evidence);
await verify(freshRoot, 'restore');

const legacyRoot = join(fixtures, 'upgrade-from-0.1.0');
const older = await launch(resolve(legacy), legacyRoot);
try {
  assert.equal(older.info.version, '0.1.0');
  const workspace = join(legacyRoot, 'Workspace');
  await mkdir(join(workspace, 'src'), { recursive: true });
  await writeFile(join(workspace, 'src', 'notes.txt'), 'Legacy profile fixture.\n');
  const state = await older.evaluate(`(async () => {
    const { BrowserWindow, safeStorage } = ${electron};
    const fs = process.getBuiltinModule('fs');
    const path = process.getBuiltinModule('path');
    const { app } = ${electron};
    const token = 'test-only-ux-fixture';
    fs.writeFileSync(path.join(app.getPath('userData'), 'nvidia-key.bin'),
      await safeStorage.encryptStringAsync(token));
    const window = BrowserWindow.getAllWindows()[0];
    const web = window.webContents;
    // Persist real 0.1.0 settings through the 0.1.0 IPC implementation.
    const saved = await web.executeJavaScript(\`(async () => {
      const { settings, chat, agent } = await desktop.getState();
      return desktop.saveSettings({ ...settings, compactLayout: true, sendWithEnter: false,
        chat: { ...chat, mode: 'ai' }, agent });
    })()\`);
    return { mode: saved.chat.mode, compact: saved.settings.compactLayout };
  })()`);
  assert.deepEqual(state, { mode: 'ai', compact: true });
  await older.evaluate(`(() => {
    const { app } = ${electron};
    app.once('second-instance', (_event, argv) => { globalThis.releaseLockHandoff = argv.includes('--bava-release-collision-probe'); });
  })()`);
  const contenderTmp = join(legacyRoot, 'contender-temp');
  await mkdir(contenderTmp);
  const contender = spawn(artifact, ['--user-data-dir=' + older.info.profile, '--bava-release-collision-probe'], {
    env: { ...older.env, TEMP: contenderTmp, TMP: contenderTmp }, cwd: legacyRoot, windowsHide: true, stdio: 'ignore',
  });
  const code = await new Promise((ready, reject) => { contender.once('error', reject); contender.once('exit', ready); });
  assert.equal(code, 0);
  assert.equal(await older.evaluate('globalThis.releaseLockHandoff'), true);
  runs.push({ phase: 'single-instance-handoff-to-older', asarHash: await digest(older.info.appPath), ...older.info });
  const handoff = 'PASS: 0.1.2 started with the profile locked by running 0.1.0 exits and focuses 0.1.0';
  outcomes.push(handoff);
  console.log(handoff);
} finally {
  await older.close();
}
const legacyState = join(older.info.profile, 'desktop-state.json');
const saved = JSON.parse(await readFile(legacyState, 'utf8'));
await writeFile(legacyState, JSON.stringify({ ...saved, workspacePath: join(legacyRoot, 'Workspace') }));
await verify(legacyRoot, 'legacy', evidence);
await writeFile(join(evidence, 'portable-verification.txt'), outcomes.join('\n') + '\n');

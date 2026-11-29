import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [artifact, directory] = process.argv.slice(2);
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const expectedVersion = manifest.shortVersion ?? manifest.version;
assert.ok(artifact && directory, 'Pass the Portable EXE and a new fixture directory.');
const profile = join(resolve(directory), 'portable-profile');
const workspace = join(resolve(directory), 'portable-workspace');
const secondWorkspace = join(resolve(directory), 'portable-second');
const missingWorkspace = join(resolve(directory), 'portable-missing');
const temporary = join(resolve(directory), 'portable-temp');
await mkdir(profile);
await mkdir(workspace);
await mkdir(secondWorkspace);
await mkdir(temporary);
await writeFile(join(workspace, 'example.txt'), 'строка один\nстрока два\n', 'utf8');
const windows = process.env.SystemRoot;
assert.ok(windows);
const env = { ...process.env, Path: join(windows, 'System32') + ';' + windows, TEMP: temporary, TMP: temporary };
for (const variable of Object.keys(env)) {
  if (/^(?:path|node_options|electron_run_as_node)$/i.test(variable) && variable !== 'Path') delete env[variable];
}
for (const executable of ['node.exe', 'code.exe']) {
  const lookup = spawnSync(join(windows, 'System32', 'where.exe'), ['$PATH:' + executable], { env, windowsHide: true });
  assert.equal(lookup.status, 1, executable + ' still resolves in the fixture PATH');
}

function connect(url) {
  const socket = new WebSocket(url);
  return new Promise((ready, reject) => {
    socket.addEventListener('error', reject, { once: true });
    socket.addEventListener('open', () => {
      let id = 0;
      ready({
        close: () => socket.close(),
        command(method, params = {}) {
          const request = ++id;
          return new Promise((resolve, rejectReply) => {
            const timeout = setTimeout(() => {
              socket.removeEventListener('message', receive);
              rejectReply(new Error('CDP timeout: ' + method));
            }, 5000);
            function receive({ data }) {
              const message = JSON.parse(data);
              if (message.id !== request) return;
              clearTimeout(timeout);
              socket.removeEventListener('message', receive);
              if (message.error) rejectReply(new Error(message.error.message));
              else resolve(message.result);
            }
            socket.addEventListener('message', receive);
            socket.send(JSON.stringify({ id: request, method, params }));
          });
        },
      });
    }, { once: true });
  });
}

async function until(check, timeoutMs = 10_000) {
  const end = performance.now() + timeoutMs;
  while (performance.now() < end) {
    const result = await check();
    if (result) return result;
    await delay(50);
  }
  throw new Error('Timed out waiting for Portable');
}

async function run(phase) {
  const activePort = join(profile, 'DevToolsActivePort');
  await writeFile(activePort, '');
  const start = performance.now();
  const child = spawn(resolve(artifact), ['--user-data-dir=' + profile, '--remote-debugging-port=0'], {
    env, windowsHide: true, stdio: 'ignore', cwd: workspace,
  });
  let completed = false;
  const exited = new Promise((resolve) => {
    child.once('exit', (code) => { completed = true; resolve(code); });
    child.once('error', () => { completed = true; resolve(-1); });
  });
  let page;
  let browser;
  try {
    const { port, id, pageUrl } = await until(async () => {
      assert.equal(completed, false, 'Portable quit before renderer startup');
      const [port, id] = (await readFile(activePort, 'utf8')).trim().split(/\r?\n/);
      if (!port || !id) return;
      try {
        const reply = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(1000) });
        const target = (await reply.json()).find(({ url }) => url === 'app://desktop/index.html');
        if (target) return { port, id, pageUrl: target.webSocketDebuggerUrl };
      } catch {
        // The port file may be written just before the listener is available.
      }
    }, 45_000);
    page = await connect(pageUrl);
    const evaluate = async (expression) => {
      const reply = await page.command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      assert.equal(reply.exceptionDetails, undefined, JSON.stringify(reply.exceptionDetails));
      return reply.result.value;
    };
    await until(() => evaluate('document.querySelector("#app-state")?.textContent === "Ready" && !document.querySelector("#message-input")?.readOnly'));
    console.log('Portable ' + phase + ' Ready in ' + Math.round(performance.now() - start) + ' ms');
    assert.equal(await evaluate('typeof window.require === "undefined" && typeof window.process === "undefined"'), true);
    const state = await evaluate('desktop.getState()');
    assert.equal(state.chat.mode, 'coding');
    assert.equal(state.nvidiaKey.saved, false);
    if (phase === 'fresh') {
      assert.equal(state.workspace.status, 'empty');
      assert.equal(await evaluate('document.querySelector("#chat-run-mode").value'), 'coding');
      const code = await evaluate(`(async () => {
        const { renderChatMarkdown } = await import('app://desktop/ui/chat-markdown.mjs');
        const { setupChatUx } = await import('app://desktop/modules/chat/chat-ux.mjs');
        const shell = document.createElement('div');
        shell.className = 'chat';
        const fixture = shell.appendChild(document.createElement('div'));
        let copy;
        const ux = setupChatUx({ copyChatText: async (value) => { copy = value; } }, fixture);
        const source = '\\x60\\x60\\x60js\\n  const text = "<em>literal</em>";\\n\\x60\\x60\\x60\\n\\x60\\x60\\x60unknown-language\\n  <img src=x>\\n\\x60\\x60\\x60';
        renderChatMarkdown(fixture, source);
        ux.setSource(fixture, source);
        fixture.querySelector('[aria-label="Copy Code Block"]').click();
        return { highlighted: Boolean(fixture.querySelector('.hljs-keyword')),
          languages: Array.from(fixture.querySelectorAll('pre'), (node) => node.dataset.language),
          copy, escaped: !fixture.querySelector('em,img') };
      })()`);
      assert.deepEqual(code, { highlighted: true, languages: ['js', 'unknown-language'],
        copy: '  const text = "<em>literal</em>";', escaped: true });
      await evaluate(`
        document.querySelector('#open-settings').click();
        document.querySelector('[aria-controls="settings-about"]').click();
      `);
      assert.equal(await evaluate('document.querySelector("#settings-version").textContent'), expectedVersion);
      await evaluate(`
        document.querySelector('[aria-controls="settings-appearance"]').click();
        document.querySelector('#compact-layout').checked = true;
        document.querySelector('#settings-form').requestSubmit();
      `);
      await until(() => evaluate('document.documentElement.classList.contains("compact")'));
      await evaluate(`(() => {
        const mode = document.querySelector('#chat-run-mode');
        mode.value = 'demo';
        mode.dispatchEvent(new Event('change'));
      })()`);
      await until(() => evaluate('document.querySelector("#chat-mode-badge").textContent === "Demo"'));
      await evaluate(`(() => {
        const input = document.querySelector('#message-input');
        input.value = 'Проверка Portable';
        input.dispatchEvent(new Event('input'));
        document.querySelector('#send-message').click();
      })()`);
      await until(() => evaluate('Boolean(document.querySelector(".message--demo .message-body")?.textContent.includes("Demo"))'));
    } else {
      assert.equal(state.workspace.path, workspace);
      assert.equal(state.settings.compactLayout, true);
      await until(() => evaluate('Boolean(document.querySelector(".project-file[title=\'example.txt\']"))'));
      assert.equal((await evaluate('desktop.previewProjectFile("example.txt", 1)')).lines[0].text, 'строка один');
      const select = (label) => evaluate(`(() => {
        document.querySelector('#workspace-picker').click();
        [...document.querySelectorAll('.popup-menu [role=menuitem]')].find((item) => item.firstChild.textContent === ${JSON.stringify(label)}).click();
      })()`);
      await select('portable-missing');
      await until(() => evaluate('document.querySelector("#workspace-notice").textContent.includes("unavailable")'));
      await select('portable-second');
      await until(() => evaluate('document.querySelector("#workspace-name").textContent === "portable-second"'));
      assert.deepEqual((await evaluate('desktop.listProjectFiles(".")')).entries, []);
      await select('General Chats');
      await until(() => evaluate('document.querySelector("#workspace-name").textContent === "General Chats" && document.querySelector("#chat-mode-badge").textContent === "Demo"'));
      await until(() => evaluate('Boolean(document.querySelector(".message--demo .message-body"))'));
      const forgotten = await evaluate('desktop.forgetWorkspace(' + JSON.stringify(secondWorkspace) + ')');
      assert.ok(!forgotten.state.recentWorkspaces.some(({ path }) => path === secondWorkspace));
      assert.ok(!(await evaluate('desktop.getState()')).recentWorkspaces.some(({ path }) => path === secondWorkspace));
    }
    browser = await connect('ws://127.0.0.1:' + port + id);
    const { processInfo } = await browser.command('SystemInfo.getProcessInfo');
    assert.ok(processInfo.length >= 2);
    await page.command('Page.close').catch((error) => {
      if (!completed) throw error;
    });
    assert.equal(await until(async () => completed && (await exited) === 0), true);
    await until(() => processInfo.every(({ id }) => {
      try { process.kill(id, 0); return false; }
      catch (error) { if (error.code === 'ESRCH') return true; throw error; }
    }));
    console.log('Portable ' + phase + ' exited cleanly; ' + processInfo.length + ' Chromium PIDs exited');
  } finally {
    browser?.close();
    page?.close();
    if (!completed) child.kill();
  }
}

await run('fresh');
const stateFile = join(profile, 'desktop-state.json');
const state = JSON.parse(await readFile(stateFile, 'utf8'));
assert.equal(state.settings.compactLayout, true);
// Seed only the temporary profile for the new process; the native picker is checked separately.
await writeFile(stateFile, JSON.stringify({ ...state, workspacePath: workspace, recentWorkspaces: [workspace, secondWorkspace, missingWorkspace] }));
await run('restored');

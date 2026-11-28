const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, clipboard, desktopCapturer, dialog, Menu, safeStorage, screen } = require('electron/main');

function verifyUx({ archive, fixture, phase, shots, packaged = false }) {
  assert.ok(app && archive && fixture && ['run', 'restore', 'legacy'].includes(phase));
  const profile = join(resolve(fixture), 'profile');
  const workspace = join(resolve(fixture), 'Workspace');
  const original = 'Original fixture.\n';
  const modified = 'Обновлена строка.\n';
  const current = join(workspace, 'src', 'notes.txt');
  const created = join(workspace, 'src', 'fresh.txt');
  const token = 'test-only-ux-fixture';
  const report = (message) => {
    console.log(message);
    if (packaged) fs.appendFileSync(join(fixture, 'verify-ux-' + phase + '.log'), message + '\n');
  };
  if (phase === 'run') {
    fs.mkdirSync(profile, { recursive: true });
    fs.mkdirSync(join(workspace, 'src'), { recursive: true });
    fs.writeFileSync(current, original, 'utf8');
    fs.writeFileSync(join(workspace, 'fixture.test.cjs'), "require('node:test')('desktop fixture', () => require('node:timers/promises').setTimeout(2200));");
    if (!packaged) fs.writeFileSync(join(profile, 'desktop-state.json'), JSON.stringify({
      version: 1, workspacePath: null, settings: { compactLayout: false, sendWithEnter: true },
    }));
  }
  if (packaged) assert.equal(app.getPath('userData'), profile);
  else {
    app.setPath('userData', profile);
    app.setPath('sessionData', profile);
  }
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [workspace] });

  const frame = (delta, finish_reason) => 'data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n';
  const complete = (content) => new Response(frame({ content }, 'stop') + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  const tool = (index, name, args) => new Response(frame({
    tool_calls: [{ index: 0, id: 'fixture_' + index, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  }, null) + frame({}, 'tool_calls') + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  const code = 'const text = "строка";\nconst wide = "' + 'x'.repeat(480) + '";';
  const markdown = ['**Результат**', '', '```js', code, '```', '', '| Value | Data |', '| --- | --- |', '| 1 | ' + 'y'.repeat(250) + ' |'].join('\n');
  const mockRequest = async (url, options) => {
    assert.equal(url, 'https://integrate.api.nvidia.com/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer ' + token);
    const { messages } = JSON.parse(options.body);
    const prompt = messages.filter(({ role }) => role === 'user').at(-1).content;
    if (prompt === 'Think') {
      await delay(packaged ? 14_000 : 3500, undefined, { signal: options.signal });
      const auth = new TextEncoder();
      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(auth.encode(frame({ content: '**Результат**\n\n' }, null)));
          await delay(850);
          controller.enqueue(auth.encode(frame({ content: markdown.slice('**Результат**\n\n'.length) }, 'stop') + 'data: [DONE]\n\n'));
          controller.close();
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (prompt === 'Stop this wait') {
      await delay(20_000, undefined, { signal: options.signal });
      return complete('Unexpected reply');
    }
    if (prompt === 'Fail') {
      await delay(750, undefined, { signal: options.signal });
      return new Response('', { status: 429 });
    }
    if (prompt === 'Inspect fixture') {
      const resultCount = messages.filter(({ role }) => role === 'tool').length;
      if (!resultCount) {
        await delay(12_000, undefined, { signal: options.signal });
        return tool(0, 'read_file', { path: 'src/notes.txt' });
      }
      return complete('Inspection completed from fixture.');
    }
    assert.equal(prompt, 'Edit fixture');
    const resultCount = messages.filter(({ role }) => role === 'tool').length;
    if (!resultCount) {
      await delay(packaged ? 12_000 : 350, undefined, { signal: options.signal });
      return tool(0, 'read_file', { path: 'src/notes.txt' });
    }
    if (resultCount === 1) return tool(1, 'propose_changes', {
      description: 'Update the fixture and create a file',
      changes: [
        { operation: 'replace', path: 'src/notes.txt', content: modified },
        { operation: 'create', path: 'src/fresh.txt', content: 'Created fixture\n' },
      ],
    });
    return complete('Fixture edited and tested.');
  };
  if (packaged) {
    // Main already constructed the provider. Substitute only its HTTP transport in this test process.
    const { NvidiaProvider } = require(join(archive, 'dist', 'backend', 'providers', 'nvidia-provider.cjs'));
    const streamTools = NvidiaProvider.prototype.streamTools;
    NvidiaProvider.prototype.streamTools = function(request) {
      this.request = mockRequest;
      return streamTools.call(this, request);
    };
  } else globalThis.fetch = mockRequest;

  const popup = Menu.prototype.popup;
  let latestMenu;
  Menu.prototype.popup = function(options) {
    latestMenu = { menu: this, options };
    return popup.call(this, { x: 310, y: 240, ...options });
  };

  function testWindow(window) {
    if (window.getParentWindow()) return;
    const contents = window.webContents;
    const evaluate = (code) => contents.executeJavaScript(code);
    const select = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')';
    const click = (selector) => evaluate(select(selector) + '.click()');
    const set = (selector, value) => evaluate(`
      ${select(selector)}.value = ${JSON.stringify(value)};
      ${select(selector)}.dispatchEvent(new Event('input', { bubbles: true }));
      ${select(selector)}.dispatchEvent(new Event('change', { bubbles: true }));
    `);
    const wait = async (condition) => {
      for (let attempt = 0; attempt < 400; attempt++) {
        if (await (typeof condition === 'string' ? evaluate(condition) : condition())) return;
        await delay(50);
      }
      throw new Error('Condition timed out: ' + condition.toString().slice(0, 240));
    };
    const shot = async (name) => {
      if (!shots) return;
      fs.mkdirSync(shots, { recursive: true });
      await delay(120);
      const image = await contents.capturePage();
      assert.ok(!image.isEmpty());
      fs.writeFileSync(join(shots, name + '.png'), image.toPNG());
    };
    async function nativeShot(name) {
      if (!shots) return;
      try {
        await delay(220);
        fs.mkdirSync(shots, { recursive: true });
        const windowBounds = window.getBounds();
        const display = screen.getDisplayMatching(windowBounds);
        const { x, y, width, height } = display.bounds;
        const capture = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: {
          width: Math.round(width * display.scaleFactor), height: Math.round(height * display.scaleFactor),
        } });
        const image = capture.find((entry) => entry.display_id === String(display.id))?.thumbnail ?? capture[0]?.thumbnail;
        assert.ok(image && !image.isEmpty());
        const size = image.getSize();
        const scale = size.width / width;
        const left = Math.max(0, Math.round((windowBounds.x - x) * scale));
        const top = Math.max(0, Math.round((windowBounds.y - y) * scale));
        const inset = Math.ceil(8 * scale);
        const crop = image.crop({ x: left + inset, y: top + inset,
          width: Math.min(size.width - left, Math.round(windowBounds.width * scale)) - 2 * inset,
          height: Math.min(size.height - top, Math.round(windowBounds.height * scale)) - 2 * inset });
        assert.ok(!crop.isEmpty());
        fs.writeFileSync(join(shots, name + '.png'), crop.toPNG());
      } catch (error) { report('Native menu screen capture unavailable: ' + error.message); }
    }
    function press(keyCode, ...modifiers) {
      contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
      contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    }
    const point = (selector) => evaluate(`(() => {
      const box = ${select(selector)}.getBoundingClientRect();
      return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
    })()`);
    function rightClick(at) {
      contents.sendInputEvent({ type: 'mouseDown', button: 'right', clickCount: 1, ...at });
      contents.sendInputEvent({ type: 'mouseUp', button: 'right', clickCount: 1, ...at });
    }
    const send = async (text) => { await set('#message-input', text); await click('#send-message'); };
    const ready = select('#agent-state') + '.textContent === "Ready"';
    async function approve(title) {
      await wait(async () => {
        const [child] = window.getChildWindows();
        return child && !child.isDestroyed() && child.isVisible() &&
          child.webContents.getURL() === 'app://approval/approval.html' &&
          await child.webContents.executeJavaScript(`document.querySelector('#approval-title').textContent === ${JSON.stringify(title)} && !document.querySelector('#approval-once').disabled`);
      });
      const [child] = window.getChildWindows();
      for (let attempt = 0; attempt < 8 && !child.isDestroyed(); attempt++) {
        child.moveTop();
        child.focus();
        await delay(160);
        if (child.isDestroyed()) break;
        const point = await child.webContents.executeJavaScript(`(() => {
          const button = document.querySelector('#approval-once');
          if (button.disabled) return null;
          const rect = button.getBoundingClientRect();
          return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
        })()`);
        if (point && child.isFocused()) {
          child.webContents.sendInputEvent({ type: 'mouseMove', ...point });
          child.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point });
          child.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
        }
        await delay(260);
      }
      if (!child.isDestroyed()) {
        const message = await child.webContents.executeJavaScript('document.querySelector("#approval-error").textContent');
        throw new Error(`Protected review did not close (${title}, focus: ${child.isFocused()}): ${message}`);
      }
      window.focus();
    }

    async function run() {
      if (contents.getURL() !== 'app://desktop/index.html') return;
      try {
        await wait(select('#app-state') + '.textContent === "Ready"');
        if (phase === 'legacy') {
          const state = await evaluate('desktop.getState()');
          assert.equal(state.workspace.path, workspace);
          assert.equal(state.settings.compactLayout, true);
        assert.equal(state.settings.sendWithEnter, false);
          assert.equal(state.chat.mode, 'ai');
          assert.equal(state.nvidiaKey.saved, true);
          assert.deepEqual(state.panels, { workspace: 248, activity: 268 });
          await send('Think');
          await wait('document.querySelector(".thinking-time")?.textContent === "00:10"');
          await shot('legacy-thinking-10');
          await wait(ready + ' && !document.querySelector(".chat-wait")');
          assert.match(await evaluate(select('.message--ai') + '.textContent'), /Результат/);
          report('PASS: profile and protected test credential from 0.1.0, default panel widths, Thinking after 10 seconds');
          window.close();
          return;
        }
        if (phase === 'restore') {
          const stored = JSON.parse(fs.readFileSync(join(profile, 'window-state.json'), 'utf8'));
          await wait(() => window.isMaximized() && Math.abs(contents.getZoomFactor() - 1.1) < 0.01);
          assert.deepEqual((await evaluate('desktop.getState()')).panels, stored.panels);
          const restored = window.getNormalBounds();
          for (const key of ['x', 'y', 'width', 'height']) {
            assert.ok(Math.abs(restored[key] - stored.bounds[key]) <= 6, `${key}: ${restored[key]} vs ${stored.bounds[key]}`);
          }
          report('PASS: window bounds, maximized state, zoom and panel widths restored');
          window.close();
          return;
        }
        window.show();
        window.focus();
        window.setSize(1250, 790);
        const initial = await evaluate('desktop.getState()');
        assert.equal(initial.chat.mode, 'demo');
        assert.equal(initial.nvidiaKey.saved, false);
        await evaluate(select('#message-input') + '.focus()');
        press('O', 'control');
        await wait(select('#workspace-name') + '.textContent === "Workspace"');
        await wait('Boolean(document.querySelector("#project-tree details"))');
        await click('#project-tree summary');
        await wait('Boolean(document.querySelector(".project-file[title=\'src/notes.txt\']"))');
        const beforeRefresh = await evaluate('performance.timeOrigin');
        press('F5');
        assert.equal(await evaluate('performance.timeOrigin'), beforeRefresh);
        await wait(select('#project-tree details') + '.open');
        report('PASS: Ctrl+O, F5 and expanded directory');

        await evaluate(select('#message-input') + '.focus()');
        const sample = 'строка 1\r\nconst output = "line 2";';
        await clipboard.writeText(sample);
        latestMenu = undefined;
        rightClick(await point('#message-input'));
        await wait(() => latestMenu?.menu.items.some((item) => item.role === 'paste'));
        await nativeShot('context-chat-input');
        const { menu: editMenu } = latestMenu;
        assert.deepEqual(editMenu.items.filter((item) => item.type !== 'separator').map((item) => item.role.toLowerCase()),
          ['undo', 'redo', 'cut', 'copy', 'paste', 'delete', 'selectall']);
        editMenu.closePopup(window);
        await delay(120);
        const paste = editMenu.items.find((item) => item.role === 'paste');
        paste.click({}, window, contents);
        await wait(select('#message-input') + '.value.includes("line 2")');
        assert.equal(await evaluate(select('#message-input') + '.value'), sample.replaceAll('\r\n', '\n'));
        press('Z', 'control');
        await wait(select('#message-input') + '.value === ""');
        press('Y', 'control');
        await wait(select('#message-input') + '.value.includes("line 2")');
        await clipboard.writeText('fixture clipboard sentinel');
        press('A', 'control');
        press('C', 'control');
        await wait(async () => (await clipboard.readText()).includes('строка 1'));
        press('X', 'control');
        await wait(select('#message-input') + '.value === ""');
        press('V', 'control');
        await wait(select('#message-input') + '.value.includes("line 2")');
        await set('#message-input', 'one two');
        await evaluate(select('#message-input') + '.focus(); ' + select('#message-input') + '.setSelectionRange(7,7)');
        press('Backspace', 'control');
        await wait(select('#message-input') + '.value.trim() === "one"');
        await set('#message-input', 'Draft stays here');
        press(',', 'control');
        await wait(select('#settings') + '.open');
        await click('[aria-controls="settings-shortcuts"]');
        assert.ok((await evaluate(select('#keyboard-shortcuts') + '.textContent')).includes('Ctrl+Backspace'));
        await shot('keyboard-shortcuts');
        await click('[aria-controls="settings-about"]');
        assert.equal(await evaluate(select('#settings-version') + '.textContent'), '0.1.2');
        await shot('about');
        await click('[aria-controls="settings-general"]');
        await click('#send-with-enter');
        await click('[aria-controls="settings-shortcuts"]');
        assert.ok((await evaluate(select('#keyboard-shortcuts') + '.textContent')).includes('Ctrl+Enter'));
        press('Escape');
        await wait('!' + select('#settings') + '.open');
        assert.equal(await evaluate(select('#message-input') + '.value'), 'Draft stays here');
        report('PASS: native Edit menu, context paste, Unicode, clipboard shortcuts, native undo/redo, shortcut help and retained draft');

        latestMenu = undefined;
        rightClick(await point('.project-file[title="src/notes.txt"]'));
        await wait(() => latestMenu?.menu.items.some((item) => item.label === 'Copy Relative Path'));
        await nativeShot('context-project-files');
        const projectMenu = latestMenu.menu;
        const copyPath = projectMenu.items.find((item) => item.label === 'Copy Relative Path');
        assert.ok(copyPath.enabled);
        copyPath.click();
        projectMenu.closePopup(window);
        await wait(async () => (await clipboard.readText()) === 'src/notes.txt');

        for (const [side, delta] of [['workspace', 90], ['activity', -55]]) {
          const before = (await evaluate('desktop.getState()')).panels[side];
          const divider = await point(`.panel-divider[data-panel="${side}"]`);
          await delay(150);
          contents.sendInputEvent({ type: 'mouseMove', ...divider });
          contents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...divider });
          await delay(100);
          contents.sendInputEvent({ type: 'mouseMove', modifiers: ['leftButtonDown'], x: divider.x + delta, y: divider.y, movementX: delta, movementY: 0 });
          await delay(100);
          contents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: divider.x + delta, y: divider.y });
          await wait(async () => (await evaluate('desktop.getState()')).panels[side] > before);
        }
        report('PASS: both left and right panel dividers change width');
        await shot('resized-panels');

        for (let index = 0; index < 18; index++) await send('Demo ' + index);
        assert.equal(await evaluate('Boolean(document.querySelector(".chat-wait"))'), false);
        assert.ok((await evaluate(select('#events li:first-child strong') + '.textContent')).includes('Demo reply'));
        await evaluate(select('#messages') + '.scrollTop = 80; document.querySelector(".activity-content").scrollTop = 100;');
        await delay(100);
        await send('Keep reading older messages');
        assert.ok(await evaluate(select('#messages') + '.scrollTop < 120'));
        assert.ok(await evaluate('document.querySelector(".activity-content").scrollTop >= 100'));
        await click('#latest-message');
        await evaluate('document.querySelector(".activity-content").scrollTop = 0');

        fs.writeFileSync(join(profile, 'nvidia-key.bin'), await safeStorage.encryptStringAsync(token));
        await evaluate(`(async () => {
          const { settings, chat, agent } = await desktop.getState();
          await desktop.saveSettings({ ...settings, chat: { ...chat, mode: 'ai' }, agent });
        })()`);
        await evaluate('window.dispatchEvent(new Event("focus"))');
        await wait(select('#status-mode') + '.textContent === "AI"');
        await send('Think');
        await wait('Boolean(document.querySelector(".chat-wait .thinking-time"))');
        window.minimize();
        await delay(1250);
        window.restore();
        window.focus();
        await wait('document.querySelector(".thinking-time")?.textContent === "00:01" || document.querySelector(".thinking-time")?.textContent === "00:02"');
        assert.equal(await evaluate('getComputedStyle(document.querySelector(".chat-wait")).backgroundColor'), 'rgba(0, 0, 0, 0)');
        assert.equal(await evaluate('document.querySelector(".message--ai").hidden'), true);
        if (packaged) {
          const animated = 'document.querySelector(".thinking-dots").getAnimations({ subtree: true })';
          assert.equal(await evaluate(animated + '.length'), 3);
          const time = await evaluate(animated + '[0].currentTime');
          await wait('document.querySelector(".thinking-time")?.textContent === "00:05"');
          assert.ok(await evaluate(animated + '[0].currentTime') > time);
          await shot('thinking-05');
          await wait('document.querySelector(".thinking-time")?.textContent === "00:10"');
          await shot('thinking-10');
          report('PASS: AI Chat, three animated dots and screenshots at 00:05 and 00:10');
        } else await shot('thinking');
        contents.debugger.attach('1.3');
        await contents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
        assert.equal(await evaluate('getComputedStyle(document.querySelector(".thinking-dots span")).animationName'), 'none');
        await contents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] });
        contents.debugger.detach();
        await wait('!document.querySelector(".chat-wait") && document.querySelector(".message--ai").textContent.includes("Результат") && !(' + ready + ')');
        await wait('!document.querySelector(".chat-wait") && ' + ready);
        const geometry = await evaluate(`(() => {
          const card = document.querySelector('.message--ai').getBoundingClientRect();
          const input = document.querySelector('.composer-box').getBoundingClientRect();
          const messages = document.querySelector('#messages');
          return [Math.abs(card.left - input.left), Math.abs(card.right - input.right), messages.scrollWidth <= messages.clientWidth];
        })()`);
        assert.ok(geometry[0] <= 2 && geometry[1] <= 2 && geometry[2], JSON.stringify(geometry));
        await shot('aligned-chat');
        await evaluate(select('.message--ai button[title="Copy Response"]') + '.focus()');
        await shot('copy-actions');
        await click('.message--ai button[title="Copy as Markdown"]');
        await wait(async () => (await clipboard.readText()) === markdown);
        await click('.message--ai button[title="Copy Code Block"]');
        await wait(async () => (await clipboard.readText()) === code);
        await click('.message--ai button[title="Copy Response"]');
        await wait(async () => (await clipboard.readText()).includes('Результат'));

        await send('Stop this wait');
        await wait('Boolean(document.querySelector(".thinking-time:not([hidden])"))');
        await click('#stop-generation');
        await wait(ready + ' && !document.querySelector(".chat-wait")');
        await send('Fail');
        await wait('Boolean(document.querySelector(".thinking-time:not([hidden])"))');
        await wait(ready + ' && ' + select('#chat-notice') + '.textContent.includes("429") || ' +
          ready + ' && ' + select('#chat-notice') + '.textContent.includes("rate limit")');
        assert.equal(await evaluate('Boolean(document.querySelector(".chat-wait"))'), false);
        report('PASS: rewind-safe chat/activity, aligned content, markdown and code clipboard, actual Thinking timer, minimize/restore, Stop and provider error');

        if (packaged) {
          await click('#inspect-workspace');
          await send('Inspect fixture');
          await wait('document.querySelector(".thinking-time")?.textContent === "00:10"');
          await shot('inspect-thinking-10');
          await wait(ready + ' && !document.querySelector(".chat-wait")');
          assert.match(await evaluate('document.querySelector(".message--ai:last-child")?.textContent'), /Inspection completed/);
          report('PASS: Inspect Workspace showed Thinking for the delayed request and produced its report');
        }
        await click('#coding-workspace');
        await send('Edit fixture');
        if (packaged) {
          await wait('document.querySelector(".thinking-time")?.textContent === "00:10"');
          await shot('coding-thinking-10');
          report('PASS: Coding Agent showed Thinking for the delayed request');
        }
        await click('.project-file[title="src/notes.txt"]');
        await wait(select('#project-preview') + '.open');
        await approve('Review proposed changes');
        await wait(select('#project-preview-content') + '.textContent.includes("Обновлена строка.")');
        await wait('Boolean(document.querySelector(".project-file[title=\'src/fresh.txt\']"))');
        assert.equal(await evaluate(select('#project-tree details') + '.open'), true);
        await approve('Approve test run');
        await click('#close-project-preview');
        await wait('document.querySelector(".chat-wait")?.textContent.includes("Running tests")');
        await shot('running-tests');
        await shot('automatic-project-files');
        await wait(ready + ' && ' + select('#test-run-summary') + '.textContent.includes("passed")');
        assert.equal(fs.readFileSync(current, 'utf8'), modified);
        assert.ok(fs.existsSync(created));
        await click('#open-coding-history');
        await wait('!' + select('#undo-coding-changes') + '.disabled');
        await click('#undo-coding-changes');
        await approve('Review undo');
        await wait(select('#coding-history-status') + '.textContent === "Undo completed."');
        await click('#close-coding-history');
        await wait('!document.querySelector(".project-file[title=\'src/fresh.txt\']")');
        assert.equal(fs.readFileSync(current, 'utf8'), original);
        report('PASS: automatic creation and update, expanded folder, live preview, Running tests, automatic removal after Undo');

        await shot('activity-newest');
        await evaluate('document.querySelector(".message--ai:not([hidden])").scrollIntoView({ block: "center" })');
        await shot('workbench');
        const dropDirectory = join(fixture, 'DroppedWorkspace');
        fs.mkdirSync(dropDirectory);
        const dropAt = await point('.workspace');
        contents.debugger.attach('1.3');
        const drop = async (path) => {
          const data = { items: [], files: [path], dragOperationsMask: 1 };
          for (const type of ['dragEnter', 'dragOver', 'drop']) {
            await contents.debugger.sendCommand('Input.dispatchDragEvent', { type, ...dropAt, data });
          }
        };
        await drop(dropDirectory);
        await wait(select('#workspace-name') + '.textContent === "DroppedWorkspace"');
        await drop(current);
        await delay(250);
        assert.equal(await evaluate(select('#workspace-name') + '.textContent'), 'DroppedWorkspace');
        contents.debugger.detach();
        report('PASS: trusted folder drop changes Workspace, file drop is refused');
        press('0', 'control');
        await wait(() => Math.abs(contents.getZoomFactor() - 1) < 0.01);
        press('-', 'control');
        await wait(() => Math.abs(contents.getZoomFactor() - 0.9) < 0.01);
        press('=', 'control');
        await wait(() => Math.abs(contents.getZoomFactor() - 1) < 0.01);
        press('=', 'control');
        await wait(() => Math.abs(contents.getZoomFactor() - 1.1) < 0.01);
        window.maximize();
        await wait(() => window.isMaximized());
        report('PASS: desktop UX and screenshots');
        window.close();
      } catch (error) {
        report(error.stack);
        app.exit(1);
      }
    }
    if (contents.getURL() === 'app://desktop/index.html') void run();
    else contents.once('did-finish-load', run);
  }
  if (packaged) {
    const window = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL() === 'app://desktop/index.html');
    assert.ok(window);
    testWindow(window);
  } else {
    app.on('browser-window-created', (_event, window) => testWindow(window));
    require(join(resolve(archive), 'dist', 'main.cjs'));
  }
}

module.exports = verifyUx;
if (require.main === module) {
  const [archive, fixture, phase, shots] = process.argv.slice(2);
  verifyUx({ archive, fixture, phase, shots });
}

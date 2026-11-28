const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, dialog, ipcMain, safeStorage } = require('electron');

assert.ok(app, 'Run this fixture with Electron and unset ELECTRON_RUN_AS_NODE.');
const [archive, root, phase, screenshots] = process.argv.slice(2);
assert.ok(archive && root && ['run', 'restore', 'close-test', 'layout', 'policy-shots'].includes(phase));
const profile = join(resolve(root), 'profile');
const workspace = join(resolve(root), 'Workspace');
const source = join(workspace, 'math.cjs');
const helper = join(workspace, 'helper.cjs');
const journal = join(profile, 'coding-history.bin');
const testPid = join(workspace, 'test-pid.txt');
const original = 'module.exports = 1;\n';
const revised = 'module.exports = 2;\n';
const syntheticKey = 'test-only-release-credential';
if (phase === 'run' || phase === 'layout' || phase === 'policy-shots') {
  fs.mkdirSync(profile);
  fs.mkdirSync(workspace);
  fs.writeFileSync(source, original);
  fs.writeFileSync(join(workspace, 'fixture.test.cjs'),
    "require('node:test')('approved check', () => require('node:assert/strict').equal(require('./math.cjs'), 2));");
} else if (phase === 'close-test') {
  assert.ok(fs.existsSync(journal));
  fs.writeFileSync(join(workspace, 'fixture.test.cjs'), [
    "require('node:fs').writeFileSync('test-pid.txt', String(process.pid));",
    'setInterval(() => {}, 1000);',
  ].join('\n'));
}
app.setPath('userData', profile);
app.setPath('sessionData', profile);
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [workspace] });
let confirmations = 0;
const handlers = new Map();
const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => { handlers.set(channel, listener); return handle(channel, listener); };
dialog.showMessageBox = async (_window, options) => {
  assert.equal(options.defaultId, 0);
  confirmations++;
  return { response: 1 };
};

const frame = (delta, finish_reason) => 'data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n';
const eventStream = { 'Content-Type': 'text/event-stream' };
const reply = (body) => new Response(body + 'data: [DONE]\n\n', { headers: eventStream });
const completed = (content) => reply(frame({ content }, 'stop'));
const tool = (number, name, args) => reply(frame({
  tool_calls: [{ index: 0, id: 'fixture_' + number, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
}, null) + frame({}, 'tool_calls'));
const markdown = [
  '# Итог', '', '**готово с `math.cjs`**', '', '- первый', '- второй', '', '3. третий', '',
  '| Команда | Итог |', '| --- | --- |', '| Node | OK |', '',
  '```js', 'const html = "<script>window.untrusted = true</script>";', '```', '',
  '<img src="invalid" onerror="window.untrusted = true">', '[ссылка](javascript:void(0))',
].join('\n');
let requests = 0;
let cancelled = 0;
let retry = 0;
globalThis.fetch = async (url, options) => {
  assert.equal(url, 'https://integrate.api.nvidia.com/v1/chat/completions');
  assert.equal(options.headers.Authorization, 'Bearer ' + syntheticKey);
  requests++;
  const { messages, tools } = JSON.parse(options.body);
  const prompt = messages.filter(({ role }) => role === 'user').at(-1).content;
  if (prompt === 'Markdown') return completed(markdown);
  if (prompt === 'Profile limit') return tool(0, 'read_file', { path: 'math.cjs' });
  if (!tools && prompt.startsWith('{"task":"Profile limit"')) return completed('**Partial result with `math.cjs`**');
  if (!tools && prompt.startsWith('{"task":"Local partial"')) return completed(' ');
  if (prompt === 'Local partial') return tool(0, 'read_file', { path: 'math.cjs' });
  if (prompt === 'Retry') {
    if (retry++ === 0) return new Response('', { status: 429 });
    return completed('Retry worked');
  }
  if (prompt === 'Stop' || prompt === 'Close during request') return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(frame({ content: 'Streaming fixture' }, null)));
      options.signal.addEventListener('abort', () => {
        cancelled++;
        controller.error(options.signal.reason);
      }, { once: true });
    },
  }), { headers: eventStream });
  const results = messages.filter(({ role }) => role === 'tool');
  if (prompt === 'Inspect') {
    assert.equal(tools.length, 4);
    await delay(400, undefined, { signal: options.signal });
    if (!results.length) return tool(0, 'list_directory', {});
    if (results.length === 1) return tool(1, 'read_file', { path: 'math.cjs' });
    return completed('**Read-only findings**');
  }
  assert.ok(['Reject', 'Apply', 'Conflict'].includes(prompt), 'Unknown fixture prompt');
  if (!results.length) return tool(0, 'read_file', { path: 'math.cjs' });
  if (results.length === 1) return tool(1, 'propose_changes', {
    description: 'Fix the value and create a helper',
    changes: [
      { operation: 'replace', path: 'math.cjs', content: revised },
      { operation: 'create', path: 'helper.cjs', content: 'module.exports = true;\n' },
    ],
  });
  const expected = { Reject: /rejected/i, Apply: /passed/i, Conflict: /changed since the preview/i };
  assert.match(results.at(-1).content, expected[prompt]);
  return completed('**' + prompt + ' finished**');
};

function logMetrics(label) {
  const processes = app.getAppMetrics();
  const sum = (measure) => processes.reduce((total, item) => total + measure(item), 0);
  console.log(label + ' ' + JSON.stringify({
    processes: processes.length,
    workingSetMiB: +(sum((item) => item.memory.workingSetSize) / 1024).toFixed(1),
    cpuPercent: +sum((item) => item.cpu.percentCPUUsage).toFixed(2),
  }));
}

app.on('browser-window-created', (_event, window) => {
  window.isFocused = () => true;
  if (window.getParentWindow()) return;
  const evaluate = (code) => window.webContents.executeJavaScript(code);
  const selector = (value) => 'document.querySelector(' + JSON.stringify(value) + ')';
  const click = (value) => evaluate(selector(value) + '.click()');
  const field = (value, text) => evaluate(`
    ${selector(value)}.value = ${JSON.stringify(text)};
    ${selector(value)}.dispatchEvent(new Event('input', { bubbles: true }));
    ${selector(value)}.dispatchEvent(new Event('change', { bubbles: true }));
  `);
  const category = (id) => evaluate(`(() => {
    const button = ${selector('.settings-nav button[aria-controls="settings-' + id + '"]')};
    button.focus();
    button.click();
  })()`);
  async function screenshot(name, element, owner = window) {
    if (!screenshots) return;
    fs.mkdirSync(screenshots, { recursive: true });
    await delay(120);
    const rect = await owner.webContents.executeJavaScript(`(() => {
      const bounds = ${selector(element)}.getBoundingClientRect();
      return { x: Math.floor(bounds.x), y: Math.floor(bounds.y), width: Math.floor(bounds.width), height: Math.floor(bounds.height) };
    })()`);
    const image = await owner.webContents.capturePage(rect);
    assert.equal(image.isEmpty(), false);
    fs.writeFileSync(join(screenshots, name + '.png'), image.toPNG());
  }
  const until = async (condition) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await evaluate(condition)) return;
      await delay(50);
    }
    throw new Error('Condition timed out: ' + condition + ' · ' + await evaluate(selector('#chat-notice') + '.textContent'));
  };
  const latest = '[...document.querySelectorAll(".message--ai .message-body")].at(-1)?.textContent';
  const ready = selector('#agent-state') + '.textContent === "Ready"';
  const response = (answer) => until(latest + ' === ' + JSON.stringify(answer) + ' && ' + ready);
  let approvalWindow;
  let decisions = 0;
  const review = async (title) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const [child] = window.getChildWindows();
      if (child && !child.isDestroyed() && child.isVisible() && child.webContents.getURL() === 'app://approval/approval.html') {
        try {
          if (await child.webContents.executeJavaScript(`document.querySelector("#approval-title").textContent === ${JSON.stringify(title)} && !document.querySelector("#approval-once").disabled`)) {
            approvalWindow = child;
            assert.equal(window.getChildWindows().length, 1);
            return child;
          }
        } catch (error) {
          if (!child.isDestroyed() && !/disposed/i.test(error.message)) throw error;
        }
      }
      await delay(50);
    }
    throw new Error('Protected review did not open: ' + title);
  };
  const approvalClick = async (choice) => {
    const contents = approvalWindow.webContents;
    const { x, y } = await contents.executeJavaScript(`(() => {
      const rect = document.querySelector("#approval-${choice}").getBoundingClientRect();
      return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
    })()`);
    approvalWindow.focus();
    contents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    contents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    decisions++;
  };
  const setPolicy = async (mode) => {
    await click('#approval-indicator');
    await field('#approval-policy', mode);
  };
  const policyIs = (mode) => until(selector('#approval-indicator') + '.dataset.policy === ' + JSON.stringify(mode));
  const send = (prompt, mode) => evaluate(`
    ${selector('#coding-workspace')}.checked = ${mode === 'coding'};
    ${selector('#inspect-workspace')}.checked = ${mode === 'inspect'};
    ${selector('#message-input')}.value = ${JSON.stringify(prompt)};
    ${selector('#message-input')}.dispatchEvent(new Event('input'));
    ${selector('#send-message')}.click();
  `);

  window.webContents.once('did-finish-load', async () => {
    if (window.webContents.getURL() !== 'app://desktop/index.html') return;
    try {
      await until(selector('#app-state') + '.textContent === "Ready"');
      assert.equal(await evaluate('typeof require === "undefined" && typeof process === "undefined"'), true);
      assert.equal(await evaluate('window.open("about:blank") === null'), true);
      assert.equal(await evaluate('typeof window.approval === "undefined" && typeof desktop.decideReview === "undefined"'), true);
      assert.equal(handlers.has('desktop:decide-review'), false);
      if (phase === 'policy-shots') {
        window.show();
        window.focus();
        window.setSize(1240, 790);
        await setPolicy('manual');
        await until(selector('#settings') + '.open && !' + selector('#settings-security') + '.hidden');
        await delay(400);
        await screenshot('settings-security', '#settings');
        await field('#approval-policy', 'auto');
        await click('#automatic-create');
        await click('#automatic-modify');
        await until('!' + selector('#automatic-permissions') + '.hidden && ' + selector('#automatic-modify') + '.checked');
        await delay(400);
        await screenshot('automatic-permissions', '#settings');
        console.log('PASS: Security and Automatic Permissions screenshots.');
        window.close();
        return;
      }
      if (phase === 'layout') {
        window.setSize(740, 560);
        await until('innerWidth <= 750');
        const dpr = await evaluate('devicePixelRatio');
        const forced = app.commandLine.getSwitchValue('force-device-scale-factor');
        assert.ok(forced && Math.abs(dpr - Number(forced)) < 0.02, 'Unexpected scale factor: ' + dpr);
        await click('#open-settings');
        await category('appearance');
        await click('#compact-layout');
        await category('providers');
        await field('#chat-mode', 'ai');
        await category('agent');
        assert.equal(await evaluate(`(() => {
          const dialog = ${selector('#settings')}.getBoundingClientRect();
          const save = ${selector('#save-settings')}.getBoundingClientRect();
          return dialog.left >= 0 && dialog.right <= innerWidth && dialog.top >= 0 &&
            dialog.bottom <= innerHeight && save.bottom <= dialog.bottom && save.right <= dialog.right;
        })()`), true);
        await click('#save-settings');
        await until(selector('#status-mode') + '.textContent === "AI"');
        assert.equal(await evaluate(`(() => {
          const input = ${selector('#message-input')}.getBoundingClientRect();
          const modes = ${selector('#composer-modes')}.getBoundingClientRect();
          const model = ${selector('#active-model')}.getBoundingClientRect();
          const send = ${selector('#send-message')}.getBoundingClientRect();
          return input.bottom <= modes.top + 1 && modes.bottom <= model.top && model.width > 50 &&
            (model.right <= send.left || model.bottom <= send.top) && document.documentElement.scrollWidth <= innerWidth;
        })()`), true);
        console.log('Layout PASS: narrow compact UI, Electron scale ' + dpr);
        window.close();
        return;
      }
      if (phase === 'restore') {
        const state = await evaluate('desktop.getState()');
        assert.equal(state.workspace.path, workspace);
        assert.equal(state.chat.mode, 'ai');
        assert.equal(state.agent.profile, 'standard');
        assert.equal(state.settings.compactLayout, true);
        assert.equal(state.approval.preferred.mode, 'full');
        assert.equal(state.approval.effective, 'manual');
        await click('#open-coding-history');
        await until(selector('#coding-history-entries') + '.textContent.includes("Apply")');
        assert.equal(fs.readFileSync(source, 'utf8'), original);
        console.log('G PASS: workspace, AI settings and protected history restored');
        window.close();
        return;
      }
      if (phase === 'close-test') {
        await send('Apply', 'coding');
        await review('Review proposed changes');
        await approvalClick('once');
        await review('Approve test run');
        await approvalClick('once');
        for (let attempt = 0; attempt < 100 && !fs.existsSync(testPid); attempt++) await delay(50);
        assert.ok(Number(fs.readFileSync(testPid, 'utf8')) > 0);
        assert.equal(decisions, 2);
        assert.equal(confirmations, 0);
        console.log('PASS: closing the window during the approved test');
        window.close();
        return;
      }
      window.setSize(760, 580);
      const [width, height] = window.getSize();
      assert.ok(Math.abs(width - 760) <= 3 && Math.abs(height - 580) <= 3, `Window resized to ${width}×${height}`);
      await send('Локальный demo');
      assert.match(await evaluate(selector('.message--demo .message-body') + '.textContent'), /Demo/);
      assert.equal(await evaluate(selector('#active-model') + '.textContent'), 'Demo');
      await click('#open-folder');
      await until('Boolean(' + selector('.project-file[title="math.cjs"]') + ')');
      await click('.project-file[title="math.cjs"]');
      await until(selector('#project-preview-content') + '.textContent.includes("1 │ module.exports = 1;")');
      await click('#close-project-preview');
      await click('#open-settings');
      for (const id of ['general', 'appearance', 'providers', 'agent', 'workspace', 'tools', 'security', 'history', 'about']) {
        await category(id);
        assert.equal(await evaluate('document.querySelector(".settings-section:not([hidden])").id'), 'settings-' + id);
        assert.equal(await evaluate('document.querySelector(".settings-nav [aria-current]").getAttribute("aria-controls")'), 'settings-' + id);
      }
      assert.ok(await evaluate(selector('#settings-version') + '.textContent.length'));
      assert.equal(await evaluate(`(() => {
        const { top, left, right, bottom } = ${selector('#settings')}.getBoundingClientRect();
        const save = ${selector('#save-settings')}.getBoundingClientRect();
        return top >= 0 && left >= 0 && right <= innerWidth && bottom <= innerHeight && save.bottom <= bottom;
      })()`), true);
      await category('agent');
      assert.equal(await evaluate(selector('#agent-profile') + '.value'), 'standard');
      assert.equal(await evaluate(selector('#agent-steps') + '.readOnly'), true);
      await field('#agent-profile', 'deep');
      assert.equal(await evaluate(selector('#agent-steps') + '.value'), '50');
      await field('#agent-profile', 'custom');
      await field('#agent-steps', '51');
      await click('#save-settings');
      assert.match(await evaluate(selector('#settings-notice') + '.textContent'), /2 to 50/);
      await click('#cancel-settings');
      assert.equal((await evaluate('desktop.getState()')).agent.profile, 'standard');
      window.setSize(1240, 790);
      console.log('Layout fixture: devicePixelRatio=' + await evaluate('devicePixelRatio'));
      await click('#open-settings');
      await category('agent');
      await screenshot('settings-agent-limits', '#settings');
      await category('appearance');
      await click('#compact-layout');
      await category('providers');
      await field('#chat-mode', 'ai');
      await click('#save-settings');
      await until(selector('#status-mode') + '.textContent === "AI"');
      await click('#open-settings');
      await category('appearance');
      await screenshot('settings-appearance', '#settings');
      await category('providers');
      await screenshot('settings-ai-providers', '#settings');
      await click('#cancel-settings');
      assert.equal(await evaluate(selector('#active-model') + '.textContent'), 'Nemotron 3.5 Lightning 30B');
      await send('Missing key');
      await until(selector('#chat-notice') + '.textContent.includes("API key") && ' + ready);
      assert.equal(requests, 0);
      fs.writeFileSync(join(profile, 'nvidia-key.bin'), await safeStorage.encryptStringAsync(syntheticKey));
      await click('#open-settings');
      await click('#restore-settings');
      assert.equal(await evaluate(selector('#chat-mode') + '.value'), 'demo');
      await click('#cancel-settings');
      assert.equal((await evaluate('desktop.getState()')).chat.mode, 'ai');
      assert.equal((await evaluate('desktop.getState()')).nvidiaKey.saved, true);
      await click('#open-settings');
      await category('agent');
      await field('#agent-profile', 'custom');
      await field('#agent-steps', '2');
      await click('#save-settings');
      await until('!' + selector('#settings') + '.open');
      await send('Profile limit', 'inspect');
      await until(ready + ' && ' + selector('#chat-notice') + '.textContent.includes("step limit reached") && ' +
        selector('#usage-steps') + '.textContent === "2 / 2"');
      assert.equal(await evaluate(selector('#usage-profile') + '.textContent'), 'Custom');
      assert.equal(await evaluate(selector('#usage-steps') + '.textContent'), '2 / 2');
      assert.equal(await evaluate(selector('#usage-calls') + '.textContent'), '1 / 40');
      assert.equal(await evaluate('document.querySelector(".message--ai strong code").textContent'), 'math.cjs');
      await send('Local partial', 'inspect');
      await until(ready + ' && ' + latest + '.includes("Collected evidence")');
      assert.equal(await evaluate('Boolean([...document.querySelectorAll(".message--ai .message-body")].at(-1).querySelector("strong, li"))'), true);
      await click('#open-settings');
      await category('agent');
      await field('#agent-profile', 'standard');
      await click('#save-settings');
      await until('!' + selector('#settings') + '.open');
      console.log('PASS: Settings navigation, Save, Cancel, Restore Defaults, active model, actual Custom limits and both partial-report paths');

      await send('Markdown');
      await until(ready + ' && Boolean(' + selector('.message-body h4') + ')');
      for (const tag of ['strong', 'p code', 'ul li', 'ol li', 'table tbody td', 'pre code']) {
        assert.equal(await evaluate('Boolean(' + selector('.message--ai .message-body ' + tag) + ')'), true, tag);
      }
      assert.equal(await evaluate('document.querySelector(".message--ai .message-body ol").start'), 3);
      assert.equal(await evaluate('Boolean(' + selector('.message-body img, .message-body script, .message-body a') + ')'), false);
      assert.match(await evaluate(latest), /<img src="invalid"/);
      assert.equal(await evaluate('typeof window.untrusted'), 'undefined');
      await send('Retry');
      await until('!' + selector('#retry-message') + '.hidden');
      await click('#retry-message');
      await response('Retry worked');
      console.log('PASS: resize, Demo, Open Folder, preview, Markdown, missing key and retry after 429');

      app.getAppMetrics();
      await delay(500);
      logMetrics('Ready');
      for (let attempt = 1; attempt <= 6; attempt++) {
        const start = performance.now();
        await send('Inspect', 'inspect');
        await until('!(' + ready + ')');
        if (attempt === 1) {
          await delay(490);
          logMetrics('Inspect running');
        }
        await response('Read-only findings');
        console.log('Mock inspection ' + attempt + ' in ' + Math.round(performance.now() - start) + ' ms');
      }
      await delay(500);
      logMetrics('After six inspections');
      console.log('A PASS: read-only analysis and report');
      assert.equal(await evaluate(selector('#active-model') + '.textContent'), 'Nemotron 3.5 Super VL');
      assert.equal(await evaluate(selector('#usage-profile') + '.textContent'), 'Standard');
      await screenshot('chat-input', '.composer-box');
      await screenshot('agent-activity', '.activity');

      await send('Reject', 'coding');
      await review('Review proposed changes');
      assert.match(await approvalWindow.webContents.executeJavaScript('document.querySelector("#approval-details").textContent'), /module\.exports = 1;.*module\.exports = 2;/s);
      assert.notEqual(approvalWindow.webContents.getOSProcessId(), window.webContents.getOSProcessId());
      assert.equal(await approvalWindow.webContents.executeJavaScript('typeof window.desktop === "undefined" && typeof require === "undefined"'), true);
      const payload = await approvalWindow.webContents.executeJavaScript('approval.get()');
      const sender = window.webContents;
      await assert.rejects(handlers.get('approval:decide')({ sender, senderFrame: sender.mainFrame }, payload.id, payload.fingerprint, 'once'), /Invalid desktop IPC/);
      const protectedSender = approvalWindow.webContents;
      await assert.rejects(handlers.get('approval:decide')({ sender: protectedSender, senderFrame: protectedSender.mainFrame },
        payload.id, '0'.repeat(64), 'once'), /expired/);
      await approvalWindow.webContents.executeJavaScript('document.querySelector("#approval-once").click()');
      assert.equal(approvalWindow.isDestroyed(), false);
      await screenshot('approval-window', 'body', approvalWindow);
      assert.equal(fs.readFileSync(source, 'utf8'), original);
      await approvalClick('reject');
      await response('Reject finished');
      assert.equal(confirmations, 0);
      assert.equal(fs.readFileSync(source, 'utf8'), original);
      assert.equal(fs.existsSync(helper), false);
      console.log('C PASS: rejected diff left files unchanged');

      await send('Reject', 'coding');
      (await review('Review proposed changes')).close();
      await response('Reject finished');
      assert.equal(fs.readFileSync(source, 'utf8'), original);
      console.log('PASS: closing the protected window rejects the request.');

      await send('Apply', 'coding');
      await review('Review proposed changes');
      await approvalClick('once');
      await review('Approve test run');
      assert.equal(decisions, 2);
      assert.equal(fs.readFileSync(source, 'utf8'), revised);
      assert.equal(fs.existsSync(helper), true);
      await approvalClick('once');
      await response('Apply finished');
      assert.equal(await evaluate('document.querySelector(".message--ai:last-of-type strong").textContent'), 'Apply finished');
      assert.equal(decisions, 3);
      assert.equal(confirmations, 0);
      assert.match(await evaluate(selector('#test-run-summary') + '.textContent'), /passed.*exit 0/);
      assert.match(await evaluate(selector('#test-run-text') + '.textContent'), /approved check/);
      console.log('B PASS: reviewed multi-file changes, separate test approval and final answer');

      await click('#open-coding-history');
      await until(selector('#coding-history-entries') + '.textContent.includes("Apply") && !' + selector('#undo-coding-changes') + '.disabled');
      assert.ok(fs.existsSync(journal));
      assert.equal(fs.readFileSync(journal).includes(Buffer.from(syntheticKey)), false);
      assert.equal(fs.readFileSync(journal).includes(Buffer.from('File changes approved')), false);
      await click('#undo-coding-changes');
      await review('Review undo');
      await approvalClick('once');
      await until(selector('#coding-history-status') + '.textContent === "Undo completed."');
      assert.equal(fs.readFileSync(source, 'utf8'), original);
      assert.equal(fs.existsSync(helper), false);
      await click('#close-coding-history');
      console.log('D PASS: reviewed Undo restored source and removed created file');

      await send('Conflict', 'coding');
      await review('Review proposed changes');
      fs.writeFileSync(source, 'module.exports = 3;\n');
      await approvalClick('once');
      await response('Conflict finished');
      assert.equal(fs.readFileSync(source, 'utf8'), 'module.exports = 3;\n');
      assert.equal(fs.existsSync(helper), false);
      assert.equal(decisions, 5);
      fs.writeFileSync(source, original);
      console.log('E PASS: external edit preserved and no other file created');

      await send('Stop', 'coding');
      await until(latest + ' === "Streaming fixture"');
      await click('#stop-generation');
      await until(selector('#chat-notice') + '.textContent.startsWith("Generation stopped") && ' + ready);
      assert.equal(cancelled, 1);
      assert.equal(fs.readFileSync(source, 'utf8'), original);
      assert.equal(fs.existsSync(helper), false);
      console.log('F PASS: Stop aborted streaming with original files preserved');

      await setPolicy('session');
      await screenshot('settings-security', '#settings');
      await click('#save-settings');
      await policyIs('session');
      await send('Apply', 'coding');
      await review('Review proposed changes');
      await approvalClick('session');
      await review('Approve test run');
      await approvalClick('session');
      await response('Apply finished');
      await click('#open-coding-history');
      await until('!' + selector('#undo-coding-changes') + '.disabled');
      await click('#undo-coding-changes');
      await review('Review undo');
      await approvalClick('session');
      await until(selector('#coding-history-status') + '.textContent === "Undo completed."');
      await click('#close-coding-history');
      await setPolicy('session');
      await click('#revoke-approval');
      await until(selector('#settings-notice') + '.textContent === "Session permissions revoked."');
      assert.deepEqual((await evaluate('desktop.getState()')).approval.granted, []);
      await click('#cancel-settings');

      await setPolicy('auto');
      await click('#automatic-create');
      await click('#automatic-modify');
      await click('#automatic-tests');
      await click('#automatic-undo');
      await screenshot('automatic-permissions', '#settings');
      await click('#save-settings');
      await review('Confirm approval policy');
      await approvalClick('once');
      await policyIs('auto');
      const priorDecisions = decisions;
      await send('Apply', 'coding');
      await until(latest + ' === "Apply finished" && ' + ready + ' && ' + selector('#test-run-summary') + '.textContent.includes("passed")');
      assert.equal(window.getChildWindows().length, 0);
      await click('#open-coding-history');
      await until('!' + selector('#undo-coding-changes') + '.disabled');
      await click('#undo-coding-changes');
      await until(selector('#coding-history-status') + '.textContent === "Undo completed."');
      assert.equal(fs.readFileSync(source, 'utf8'), original);
      assert.equal(fs.existsSync(helper), false);
      assert.equal(decisions, priorDecisions);
      assert.match(await evaluate(selector('#coding-history-entries') + '.textContent'), /Automatically approved/);
      await click('#close-coding-history');

      await setPolicy('full');
      await click('#save-settings');
      await review('Confirm approval policy');
      await screenshot('full-access-warning', 'body', approvalWindow);
      assert.equal((await evaluate('desktop.getState()')).approval.effective, 'auto');
      await approvalClick('once');
      await policyIs('full');
      await screenshot('chat-input', '.composer-box');
      const fullDecisions = decisions;
      await send('Apply', 'coding');
      await until(latest + ' === "Apply finished" && ' + ready + ' && ' + selector('#test-run-summary') + '.textContent.includes("passed")');
      await click('#open-coding-history');
      await until('!' + selector('#undo-coding-changes') + '.disabled');
      await click('#undo-coding-changes');
      await until(selector('#coding-history-status') + '.textContent === "Undo completed."');
      assert.equal(fs.readFileSync(source, 'utf8'), original);
      assert.equal(fs.existsSync(helper), false);
      assert.equal(decisions, fullDecisions);
      assert.match(await evaluate(selector('#coding-history-entries') + '.textContent'), /Full Access/);
      await click('#close-coding-history');
      assert.equal(confirmations, 0);
      console.log('PASS: isolated approvals, session grants and revoke, Auto write/test/Undo, protected Full Access');
      await send('Close during request');
      await until(latest + ' === "Streaming fixture"');
      window.once('closed', () => {
        assert.equal(cancelled, 2);
        console.log('PASS: closing the window aborted the mock request');
      });
      window.close();
    } catch (error) {
      console.error(error.stack);
      app.exit(1);
    }
  });
});

require(join(resolve(archive), 'dist', 'main.cjs'));

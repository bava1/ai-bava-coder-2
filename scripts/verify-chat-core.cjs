const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, ClipboardItem, clipboard, dialog, nativeImage, safeStorage } = require('electron/main');

const packaged = globalThis.__bavaDesktopFixture;
const folder = resolve(packaged?.directory ?? process.argv[2]);
const phase = packaged?.phase ?? process.argv[3] ?? 'run';
const profile = join(folder, 'profile');
const projects = ['ProjectA', 'ProjectB'].map((name) => join(folder, name));
const documentPath = join(folder, 'brief.md');
const imagePath = join(folder, 'pixel.png');
const output = join(folder, 'export.json');
const capture = join(folder, 'chat-core.png');
const screenshots = join(folder, 'screenshots');
const key = 'fixture-only-chat-core';
const requests = [];
let selectedWorkspace = 0;
let attachments = [documentPath];
let copied = '';
let releaseResponse;
let releaseStream;
const report = (message) => {
  console.log(message);
  fs.appendFileSync(join(folder, 'desktop-result.log'), message + '\n');
};

fs.mkdirSync(profile, { recursive: true });
fs.mkdirSync(screenshots, { recursive: true });
if (phase === 'run') {
  for (const path of projects) {
    fs.mkdirSync(path, { recursive: true });
    fs.writeFileSync(join(path, 'notes.txt'), 'Synthetic project notes.');
    fs.writeFileSync(join(path, 'fixture.test.cjs'),
      "require('node:test')('approved fixture', () => require('node:assert/strict').equal(require('node:fs').readFileSync('generated.txt', 'utf8'), 'Created from Desktop fixture.'));");
  }
  fs.writeFileSync(documentPath, 'Section one\n' + 'Brief detail with Unicode 🧪.\n'.repeat(1900) + '\nLAST PART');
  fs.writeFileSync(imagePath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jq84AAAAASUVORK5CYII=', 'base64'));
}
if (packaged) assert.equal(app.getPath('userData').toLowerCase(), profile.toLowerCase());
else {
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
}
dialog.showOpenDialog = async (_window, options) => ({ canceled: false, filePaths:
  options.properties.includes('openDirectory') ? [projects[selectedWorkspace]] : attachments });
dialog.showSaveDialog = async (_window, options) => ({ canceled: false, filePath: output.replace(/json$/, options.filters[0].extensions[0]) });
clipboard.writeText = async (text) => { copied = text; };

const frame = (content, stop = null) => 'data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: stop }] }) + '\n\n';
const headers = { 'Content-Type': 'text/event-stream' };
const tool = (id, name, parameters) => {
  const data = JSON.stringify({ choices: [{ finish_reason: 'tool_calls', delta: { tool_calls: [{
    index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(parameters) },
  }] } }] });
  return new Response('data: ' + data + '\n\ndata: [DONE]\n\n', { headers });
};
const mockFetch = async (_url, options) => {
  assert.equal(options.headers.Authorization, 'Bearer ' + key);
  const body = JSON.parse(options.body);
  requests.push(body);
  const current = body.messages.filter(({ role }) => role === 'user').at(-1).content;
  if (typeof current === 'string' && current.includes('Provider failure after acceptance')) {
    await new Promise((done) => { releaseResponse = done; });
    return new Response('{}', { status: 400 });
  }
  if (current === 'Router channel question with attachment' || (typeof current === 'string' && current.includes('LAST PART'))) {
    await delay(1600, undefined, { signal: options.signal });
  }
  if (typeof current === 'string' && current.includes('Stream while reading')) {
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(frame('Starting streaming proof')));
        releaseStream = (text, finish = false) => {
          controller.enqueue(encoder.encode(frame(text, finish ? 'stop' : null)));
          if (finish) controller.close();
        };
      },
    }), { headers });
  }
  if (typeof current === 'string' && current.includes('Hold for stop')) {
    const signal = options.signal;
    await delay(2600, undefined, { signal });
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(frame('Visible partial')));
        signal.addEventListener('abort', () => controller.error(new Error('stopped')), { once: true });
      },
    }), { headers });
  }
  if (typeof current === 'string' && current.startsWith('Create approved fixture')) {
    const count = body.messages.filter(({ role }) => role === 'tool').length;
    if (!count) return tool('read_fixture', 'read_file', { path: 'notes.txt' });
    if (count === 1) return tool('create_fixture', 'propose_changes', { description: 'Write a synthetic file',
      changes: [{ operation: 'create', path: 'generated.txt', content: 'Created from Desktop fixture.' }] });
    return new Response(frame('Fixture written and tested.', 'stop') + 'data: [DONE]\n\n', { headers });
  }
  const answer = Array.isArray(current) ? 'Image payload accepted by mock' :
    '# Answer\n\n*italics*\n\n> Quoted text\n\n[Example](https://example.com)\n\n```js\nconst value = "тест";\n```';
  return new Response(frame(answer, 'stop') + 'data: [DONE]\n\n', { headers });
};

const runChecks = (window) => {
  void execute(window).catch((error) => {
    report(error.stack);
    app.exit(1);
  });
};
if (!packaged) app.on('browser-window-created', (_event, window) => {
  const contents = window.webContents;
  contents.once('did-finish-load', () => {
    if (contents.getURL() !== 'app://desktop/index.html') return;
    runChecks(window);
  });
});

async function execute(window) {
  const contents = window.webContents;
  const evaluate = (code) => contents.executeJavaScript(code, true).catch((error) => {
    throw new Error('Renderer evaluation failed: ' + code, { cause: error });
  });
  const selector = (css) => 'document.querySelector(' + JSON.stringify(css) + ')';
  const wait = async (check, label) => {
    for (let attempt = 0; attempt < 120; attempt++) {
      if (typeof check === 'string' ? await evaluate(check) : await check()) return;
      await delay(100);
    }
    throw new Error('Timed out: ' + (label ?? check));
  };
  const click = (css) => evaluate(selector(css) + '.click(); true');
  const action = (label) => evaluate('[...document.querySelectorAll(".popup-menu [role=menuitem]")].find((node) => ' +
    'node.firstChild.textContent === ' + JSON.stringify(label) + ').click()');
  const shot = async (name) => {
    let screenshot;
    for (let attempt = 0; attempt < 4; attempt++) {
      await delay(110);
      try { screenshot = await contents.capturePage(); } catch (error) {
        if (attempt === 3) throw new Error('Screenshot failed: ' + name, { cause: error });
      }
      if (screenshot && !screenshot.isEmpty()) break;
    }
    assert(screenshot && !screenshot.isEmpty(), name);
    fs.writeFileSync(join(screenshots, name + '.png'), screenshot.toPNG());
  };
  const screenshotsForRelease = [
    '01-main-window', '02-composer-after-send', '03-clear-chat-dialog', '04-response-actions',
    '05-scroll-to-latest', '06-composer-icons', '07-project-memory-settings', '08-about',
  ];
  const escape = () => {
    contents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    contents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  };
  const edit = (css, value, event = 'input') => evaluate(
    '(() => { const field = ' + selector(css) + '; field.value = ' + JSON.stringify(value) +
    '; field.dispatchEvent(new Event(' + JSON.stringify(event) + ', { bubbles: true })); return true; })()');
  const ready = '!document.querySelector("#send-message").hidden && !document.querySelector("#message-input").readOnly && !document.querySelector("#open-settings").disabled';
  const activeTitle = (title) => 'document.querySelector("#chat-title").textContent === ' + JSON.stringify(title);
  const input = (value) => edit('#message-input', value);
  const send = async (value) => { await input(value); await click('#send-message'); };
  const responseActions = '.message--ai:last-child [aria-label="Response actions"]';
  const responseAction = (label) => evaluate(
    selector(responseActions) + '.click(); [...document.querySelectorAll(".popup-menu [role=menuitem]")]' +
    '.find((node) => node.textContent === ' + JSON.stringify(label) + ').click()');
  const confirmation = '#app-confirmation';
  const memoryField = '#settings-project-memory textarea[name="decisions"]';
  const openMemory = async () => {
    await click('#open-settings');
    await wait('document.querySelector("#settings").open');
    await click('[aria-controls="settings-project-memory"]');
    await wait('!document.querySelector("#settings-project-memory").hidden');
  };
  const setMode = async (mode, label) => {
    await edit('#chat-run-mode', mode, 'change');
    await wait('document.querySelector("#chat-mode-badge").textContent === ' + JSON.stringify(label));
  };
  const approve = async (title) => {
    let approval;
    await wait(async () => {
      approval = BrowserWindow.getAllWindows().find((candidate) => candidate.getParentWindow() === window &&
        candidate.webContents.getURL() === 'app://approval/approval.html');
      return approval && await approval.webContents.executeJavaScript(
        'document.querySelector("#approval-title")?.textContent === ' + JSON.stringify(title) +
        ' && !document.querySelector("#approval-once")?.disabled').catch(() => false);
    }, title);
    for (let attempt = 0; attempt < 8 && !approval.isDestroyed(); attempt++) {
      approval.moveTop();
      approval.focus();
      await delay(160);
      if (approval.isDestroyed() || !approval.isFocused()) continue;
      const point = await approval.webContents.executeJavaScript('(() => { const r = document.querySelector("#approval-once").getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()');
      approval.webContents.sendInputEvent({ type: 'mouseMove', ...point });
      approval.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point });
      approval.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
    }
    assert(approval.isDestroyed(), 'The trusted approval click did not close ' + title);
  };
  const chooseFirstChatInList = async (text) => {
    await evaluate('[...document.querySelectorAll(".project-chat-row>button")].find((item) => item.textContent === ' + JSON.stringify(text) + ').click()');
    await wait(activeTitle(text));
  };
  await wait(ready);
  assert.equal(await evaluate('desktop.getState().then((state) => state.configuration.version)'), '0.1.3.2');
  if (phase === 'restore') {
    await wait(activeTitle('Renamed conversation'));
    await wait('document.querySelector("#message-input").value === "draft through closing"');
    await wait('document.querySelector(".message--ai")?.textContent.includes("Visible partial") || document.querySelector(".message--ai")?.textContent.includes("Answer")');
    assert.equal(requests.length, 0);
    await openMemory();
    assert.equal(await evaluate(selector(memoryField) + '.value'), 'Router key is synthetic violet.');
    assert(await evaluate('document.querySelector("#use-project-history").checked'));
    await click('#cancel-settings');
    await chooseFirstChatInList('Router channel question with attachment');
    await wait('document.querySelector(".message--user").textContent.includes("brief.md")');
    await chooseFirstChatInList('Renamed conversation');
    report('PASS TC-15: restart retained Workspace, active chat, settings, memory, draft, attachment and history without rerun');
    window.close();
    return;
  }
  window.show();
  window.focus();
  await wait(() => window.isVisible() && window.isFocused(), 'active Desktop window');
  await openMemory();
  assert(await evaluate('!document.querySelector("#project-memory-unavailable").hidden'));
  await click('#cancel-settings');
  await click('#open-settings');
  await wait('document.querySelector("#settings").open');
  await click('[aria-controls="settings-about"]');
  await wait('!document.querySelector("#settings-about").hidden && document.querySelector("#settings-version").textContent === "0.1.3.2"');
  await shot('08-about');
  await click('#cancel-settings');
  await fs.promises.writeFile(join(profile, 'nvidia-key.bin'), await safeStorage.encryptStringAsync(key));
  await click('#open-folder');
  await wait('document.querySelector("#status-workspace").textContent === "ProjectA" && ' + ready);
  await setMode('chat', 'AI Chat');
  const prompt = 'Router channel decision\n' + 'Я😀 '.repeat(2000) + '\nTAIL_MARKER';
  await evaluate('document.querySelector("#message-input").focus()');
  await contents.insertText(prompt);
  assert.equal(await evaluate('document.querySelector("#message-input").value'), prompt);
  await click('#send-message');
  await wait(ready + ' && !!document.querySelector(".message--ai .markdown-link")');
  assert.equal(requests[0].messages.at(-1).content, prompt);
  assert.equal(await evaluate('document.querySelector(".message--ai em").textContent'), 'italics');
  assert.equal(await evaluate('document.querySelector(".message--ai blockquote").innerText'), 'Quoted text');
  assert.equal(await evaluate('document.querySelector(".message--ai pre").dataset.language'), 'js');
  await click('.message--ai button[aria-label="Copy Code Block"]');
  await wait(() => copied === 'const value = "тест";');
  await click('.message--ai button[aria-label="Copy Response"]');
  await wait(() => copied.includes('Quoted text'));
  await wait('document.querySelector(".message--ai").textContent.includes("Copied")');
  await click('.message--user button[aria-label="Copy Message"]');
  await wait(() => copied === prompt);
  await responseAction('Copy Markdown');
  await wait(() => copied.includes('```js'));
  await click('.message--ai:last-child button[aria-label="Regenerate"]');
  await wait(ready + ' && document.querySelectorAll(".message--ai").length === 2');
  assert.equal(requests.length, 2);
  report('PASS TC-07: response actions, copy feedback, Markdown and direct regeneration');
  await click('#chat-menu');
  await shot('03-conversation-menu');
  await action('Copy Conversation');
  await wait(() => copied.includes('## You') && copied.includes('```js'));
  await click('#chat-menu');
  await action('Export Chat');
  await shot('04-export-submenu');
  await action('JSON');
  await wait(() => fs.existsSync(output));
  const exported = JSON.parse(fs.readFileSync(output));
  assert.equal(exported.messages.length, 3);
  assert.equal(exported.messages[0].text, prompt);
  assert(!('context' in exported.messages[1]));
  for (const [format, extension] of [['markdown', 'md'], ['text', 'txt']]) {
    await click('#chat-menu');
    await action('Export Chat');
    await action(format === 'markdown' ? 'Markdown' : 'TXT');
    const saved = output.replace(/json$/, extension);
    await wait(() => fs.existsSync(saved));
    const text = fs.readFileSync(saved, 'utf8');
    assert(text.includes('const value = "тест";'));
    assert.equal(text.includes('```js'), format === 'markdown');
  }
  await input('draft in A');
  await click('#clear-input');
  assert.equal(await evaluate('document.querySelector("#message-input").value'), '');
  await input('draft in A');
  await click('#new-chat');
  await wait(activeTitle('New chat'));
  await setMode('chat', 'AI Chat');
  await openMemory();
  assert.equal(await evaluate('document.querySelector("#project-memory-name").textContent'), 'ProjectA');
  assert.equal(await evaluate('document.querySelector("#project-memory-path").textContent'), projects[0]);
  assert.equal(await evaluate('document.querySelector("#use-project-history").checked'), false);
  await click('#use-project-history');
  await edit(memoryField, 'Router key is synthetic violet.');
  await shot('07-project-memory-settings');
  await click('#save-settings');
  await wait('!document.querySelector("#settings").open');
  await openMemory();
  assert.equal(await evaluate(selector(memoryField) + '.value'), 'Router key is synthetic violet.');
  await edit(memoryField, 'discard this');
  await click('#cancel-settings');
  await openMemory();
  assert.equal(await evaluate(selector(memoryField) + '.value'), 'Router key is synthetic violet.');
  await click('#cancel-settings');
  report('PASS TC-11: Project Memory unavailable, view, edit, save and cancel');
  await click('#attach-files');
  await wait('document.querySelector("#draft-attachments").textContent.includes("brief.md")');
  await click('#draft-attachments .attachment-chip button');
  await wait('document.querySelector("#attachment-preview-content pre")?.textContent.startsWith("Section one")');
  const parts = await evaluate('document.querySelector("#attachment-preview-part").options.length');
  assert(parts > 1);
  await edit('#attachment-preview-part', String(parts - 1), 'change');
  await wait('document.querySelector("#attachment-preview-content pre")?.textContent.includes("LAST PART")');
  await click('#use-attachment-part');
  await wait('document.querySelector("#draft-attachments").textContent.includes("part ' + parts + '/' + parts + '")');
  await send('Router channel question with attachment');
  const sentAndEditable = 'document.querySelector("#send-message").hidden && ' +
    'document.querySelector("#message-input").value === "" && !document.querySelector("#message-input").readOnly';
  await wait(sentAndEditable + ' && document.querySelector("#draft-attachments").hidden && document.querySelector(".message--user").textContent.includes("brief.md")');
  await wait(ready + ' && document.querySelector(".message--ai")?.textContent.includes("Answer")');
  assert.match(JSON.stringify(requests.at(-1)), /synthetic violet/);
  assert.match(JSON.stringify(requests.at(-1)), /LAST PART/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /Section one/);
  assert.match(JSON.stringify(requests.at(-1)), /Router channel decision/);
  assert.equal(await evaluate('document.querySelector(".context-sources").open'), false);
  await shot('01-main-window');
  await evaluate('document.querySelector(".message--ai button[aria-label=Regenerate]").focus({preventScroll:true})');
  await wait('!document.querySelector("#icon-tooltip").hidden && document.querySelector("#icon-tooltip").textContent === "Regenerate"');
  await shot('04-response-actions');
  await evaluate('document.querySelector("#attach-files").focus({preventScroll:true})');
  await wait('!document.querySelector("#icon-tooltip").hidden && document.querySelector("#icon-tooltip").textContent === "Attach Files"');
  await shot('06-composer-icons');
  report('PASS TC-02: accepted attachment moved into durable chat history and cleared from Composer');
  await shot('05-model-response');
  await shot('07-context-collapsed');
  await click('.context-sources summary');
  await wait('document.querySelector(".context-sources").open');
  assert.equal(await evaluate('document.querySelectorAll(".context-sources li").length'), 2);
  assert(await evaluate('[...document.querySelectorAll(".context-sources small")].every((item) => item.textContent.length <= 90)'));
  await shot('08-context-expanded');
  await click('.context-sources li button');
  await wait('document.querySelector("#context-source-dialog").open');
  await click('#context-source-dialog button[value="cancel"]');
  await edit('#chat-search', 'TAIL_MARKER');
  await wait('document.querySelector("#project-chats-list").textContent.includes("Router channel decision")');
  await edit('#chat-search', '');
  await chooseFirstChatInList('Router channel decision');
  assert.equal(await evaluate('document.querySelector("#message-input").value'), 'draft in A');
  await send('Provider failure after acceptance');
  await wait(() => Boolean(releaseResponse));
  await wait(sentAndEditable + ' && [...document.querySelectorAll(".message--user")].at(-1)?.textContent.includes("Provider failure after acceptance")');
  await shot('02-composer-after-send');
  report('PASS TC-01: Composer cleared and became editable before the provider finished');
  await input('next draft');
  releaseResponse();
  await wait(ready + ' && document.querySelector(".message--ai:last-child").textContent.includes("Request failed")');
  assert.equal(await evaluate('document.querySelector("#message-input").value'), 'next draft');
  assert.equal(await evaluate('[...document.querySelectorAll(".message--user")].filter((message) => message.textContent.includes("Provider failure after acceptance")).length'), 1);
  await responseAction('Restore Prompt');
  await wait(selector(confirmation) + '.open');
  await click(confirmation + ' button[value="cancel"]');
  await delay(100);
  assert.equal(await evaluate('document.querySelector("#message-input").value'), 'next draft');
  await responseAction('Restore Prompt');
  await wait(selector(confirmation) + '.open');
  await click(confirmation + ' button[value="confirm"]');
  await wait('document.querySelector("#message-input").value === "Provider failure after acceptance"');
  report('PASS TC-04: provider failure preserved both texts and Restore Prompt required confirmation');

  await send('Stream while reading');
  await wait(() => Boolean(releaseStream));
  await wait('document.querySelector("#messages").textContent.includes("Starting streaming proof")');
  await evaluate('document.querySelector("#messages").scrollTop = 0');
  await wait('!document.querySelector("#latest-message").hidden');
  releaseStream(' Proof while away.');
  await wait('document.querySelector("#messages").textContent.includes("Proof while away.")');
  assert.equal(await evaluate('document.querySelector("#messages").scrollTop'), 0);
  await evaluate('document.querySelector(".message--ai").scrollIntoView({ block: "start" })');
  await wait('!document.querySelector("#latest-message").hidden');
  await shot('05-scroll-to-latest');
  const latest = '(() => { const log = document.querySelector("#messages"); return log.scrollHeight - log.scrollTop - log.clientHeight < 4; })()';
  await click('#latest-message');
  await wait(latest + ' && document.querySelector("#latest-message").hidden');
  releaseStream('\nFinal proof. '.repeat(70), true);
  await wait(ready + ' && ' + latest);
  report('PASS TC-08 and TC-09: jump visibility, jump to bottom, stable manual scroll and resumed streaming follow');

  await send('Hold for stop');
  await wait('/^00:0[12]$/.test(document.querySelector(".thinking-time")?.textContent)');
  await wait('document.querySelector("#messages").textContent.includes("Visible partial")');
  await chooseFirstChatInList('Router channel question with attachment');
  assert(!await evaluate('document.querySelector("#messages").textContent.includes("Visible partial")'));
  await click('#stop-generation');
  await wait(ready);
  await chooseFirstChatInList('Router channel decision');
  await wait('document.querySelector("#messages").textContent.includes("Visible partial")');
  assert.match(await evaluate('document.querySelector(".message--ai:last-child").textContent'), /stopped/);
  await shot('06-partial-response');
  await click(responseActions);
  assert(await evaluate('[...document.querySelectorAll(".popup-menu button")].some((item) => item.textContent === "Restore Prompt")'));
  await action('Restore Prompt');
  assert.equal(await evaluate('document.querySelector("#message-input").value'), 'Hold for stop');
  await click('#clear-input');
  const rowMenu = '.project-chat-row [aria-current="true"] + button';
  const rowGeometry = 'JSON.stringify([...document.querySelectorAll(".project-chat-row")].map((row) => [row.offsetTop, row.offsetHeight]))';
  const beforeMenu = await evaluate(rowGeometry);
  await click(rowMenu);
  await wait(`Boolean(document.querySelector('.popup-menu[aria-label="Chat row actions"]'))`);
  assert.equal(await evaluate(rowGeometry), beforeMenu);
  await shot('02-chat-row-menu');
  escape();
  await wait('!document.querySelector(".popup-menu")');
  await click(rowMenu);
  const outside = await evaluate('(() => { const r = document.querySelector("#chat-title").getBoundingClientRect(); return { x: Math.round(r.left + 4), y: Math.round(r.top + 4) }; })()');
  contents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...outside });
  contents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...outside });
  await wait('!document.querySelector(".popup-menu")');
  await click(rowMenu);
  await action('Rename');
  const longTitle = 'A very long conversation title with enough words to reach the end of the sidebar and prove that text is shortened without moving the menu';
  await edit('#chat-rename-value', longTitle);
  await click('#chat-rename-dialog button[value="save"]');
  await wait(activeTitle(longTitle));
  assert(await evaluate('(() => { const title = document.querySelector(".project-chat-label[aria-current=true]");' +
    ' return title.scrollWidth > title.clientWidth && getComputedStyle(title).textOverflow === "ellipsis" && title.title === ' +
    JSON.stringify(longTitle) + '; })()'));
  await click(rowMenu);
  await chooseFirstChatInList('Router channel question with attachment');
  await wait('!document.querySelector(".popup-menu")');
  await chooseFirstChatInList(longTitle);
  await click(rowMenu);
  await action('Rename');
  await edit('#chat-rename-value', 'Renamed conversation');
  await click('#chat-rename-dialog button[value="save"]');
  await wait(activeTitle('Renamed conversation'));
  await send('Hold for stop on Workspace change');
  await wait('document.querySelector(".message--ai:last-child")?.textContent.includes("Visible partial")');
  selectedWorkspace = 1;
  await click('#open-folder');
  await wait('document.querySelector("#status-workspace").textContent === "ProjectB" && ' + ready);
  await openMemory();
  assert.equal(await evaluate('document.querySelector("#project-memory-name").textContent'), 'ProjectB');
  assert.equal(await evaluate(selector(memoryField) + '.value'), '');
  assert(!(await evaluate('document.querySelector("#use-project-history").checked')));
  await edit(memoryField, 'Separate ProjectB memory.');
  await click('#save-settings');
  await wait('!document.querySelector("#settings").open');
  await setMode('chat', 'AI Chat');
  attachments = [imagePath];
  await click('#attach-files');
  await wait('document.querySelector("#draft-attachments").textContent.includes("pixel.png")');
  await send('Describe this image');
  await wait('document.querySelector("#chat-notice").textContent.includes("does not accept images")');
  assert.equal(await evaluate('document.querySelector("#message-input").value'), 'Describe this image');
  assert(await evaluate('document.querySelector("#draft-attachments").textContent.includes("pixel.png")'));
  report('PASS TC-03: validation rejection kept the text and attachment');
  await evaluate('(async () => { const { settings, chat } = await desktop.getState(); await desktop.saveSettings({ ...settings, chat: { ...chat, model: "nvidia/nemotron-3.5-super-vl-120b-a12b" } }); return true; })()');
  await click('#send-message');
  await wait(ready + ' && document.querySelector(".message--ai")?.textContent.includes("Image payload accepted")');
  const imageRequest = requests.at(-1);
  assert.match(JSON.stringify(imageRequest), /data:image\/png;base64,/);
  assert.doesNotMatch(JSON.stringify(imageRequest), /synthetic violet|Router channel decision/);
  assert.match(JSON.stringify(imageRequest), /Separate ProjectB memory/);
  report('PASS TC-12: independent project memories and model context');
  await click('#chat-menu');
  await action('Clear Chat');
  await wait(selector(confirmation) + '.open');
  assert(await evaluate('document.activeElement.value === "cancel"'));
  await shot('03-clear-chat-dialog');
  await click(confirmation + ' button[value="cancel"]');
  await wait('!' + selector(confirmation) + '.open && ' + ready);
  assert(await evaluate('Boolean(document.querySelector(".message--ai"))'));
  await click('#chat-menu');
  await action('Clear Chat');
  await wait(selector(confirmation) + '.open');
  await click(confirmation + ' button[value="confirm"]');
  await wait('!document.querySelector(".message--ai") && ' + ready);
  report('PASS TC-05: Clear Chat used the themed dialog, safe focus, Cancel and Confirm');
  const chatCount = await evaluate('document.querySelectorAll(".project-chat-row").length');
  await click('#new-chat');
  await wait(activeTitle('New chat') + ' && document.querySelectorAll(".project-chat-row").length === ' + (chatCount + 1));
  await click(rowMenu);
  await action('Rename');
  await edit('#chat-rename-value', 'Disposable conversation');
  await click('#chat-rename-dialog button[value="save"]');
  await wait(activeTitle('Disposable conversation'));
  await click(rowMenu);
  await action('Delete');
  await wait(selector(confirmation) + '.open');
  await evaluate('window.cancelledRow = ' + selector(rowMenu));
  escape();
  await wait('!' + selector(confirmation) + '.open');
  await wait('!window.cancelledRow.isConnected');
  assert(await evaluate(activeTitle('Disposable conversation')));
  await click(rowMenu);
  await action('Delete');
  await wait(selector(confirmation) + '.open');
  await click(confirmation + ' button[value="confirm"]');
  await wait('!document.querySelector("#project-chats-list").textContent.includes("Disposable conversation")');
  report('PASS TC-06: Rename, Delete with Escape, and confirmed Delete updated the chat library');

  const keyboardTooltip = async (button, expected) => {
    await evaluate('document.activeElement.blur(); ' + selector(button) + '.focus()');
    await wait('!document.querySelector("#icon-tooltip").hidden && document.querySelector("#icon-tooltip").textContent.includes(' + JSON.stringify(expected) + ')');
    assert(await evaluate('getComputedStyle(document.querySelector("#icon-tooltip")).pointerEvents === "none"'));
  };
  await keyboardTooltip('#open-settings', 'Application Settings');
  await evaluate('document.querySelector("#message-input").focus()');
  assert.equal(await evaluate('getComputedStyle(document.querySelector("#message-input")).outlineStyle'), 'solid');
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".composer-box")).boxShadow'), 'none');
  await keyboardTooltip('#approval-indicator', 'Manual');
  await click('#approval-indicator');
  await wait('!document.querySelector("#approval-policy").closest("section").hidden');
  assert.equal(await evaluate('document.querySelector("#approval-policy").value'), 'manual');
  await edit('#approval-policy', 'full', 'change');
  await click('#save-settings');
  await approve('Confirm approval policy');
  await wait('document.querySelector("#approval-indicator").dataset.policy === "full" && !document.querySelector("#settings").open');
  await wait(() => window.isFocused());
  await keyboardTooltip('#approval-indicator', 'Full Access');
  await click('#approval-indicator');
  await edit('#approval-policy', 'manual', 'change');
  await click('#save-settings');
  await wait('document.querySelector("#approval-indicator").dataset.policy === "manual"');
  report('PASS TC-10 and TC-13: policy gear, protected elevation, elevated state and keyboard tooltips');

  const point = await evaluate('(() => { const r = document.querySelector("#message-input").getBoundingClientRect(); return { x: r.left + 15, y: r.top + 12 }; })()');
  contents.debugger.attach('1.3');
  try {
    const data = { items: [], files: [documentPath], dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) await contents.debugger.sendCommand('Input.dispatchDragEvent', { ...point, data, type });
    await wait('document.querySelector("#draft-attachments").textContent.includes("brief.md")', 'trusted file drop');
    await click('#draft-attachments button[aria-label="Remove brief.md"]');
    await wait('document.querySelector("#draft-attachments").hidden');
    console.log('PASS Desktop trusted file drop and removal');
  } finally { contents.debugger.detach(); }
  const snapshot = await Promise.all((await clipboard.read()).map(async (item) => {
    const entries = await Promise.all(item.types.map(async (type) => {
      const payload = await item.getType(type);
      if (payload instanceof Blob && payload.size > 16 * 1024 * 1024) throw new Error('Clipboard snapshot is too large');
      return [type, payload];
    }));
    return new ClipboardItem(Object.fromEntries(entries));
  })).catch(() => undefined);
  if (snapshot) {
    try {
      const image = nativeImage.createFromBitmap(Buffer.of(255, 0, 0, 255), { width: 1, height: 1 }).toPNG();
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([image], { type: 'image/png' }) })]);
      await click('#message-input');
      await evaluate('document.querySelector("#message-input").focus()');
      contents.sendInputEvent({ type: 'keyDown', keyCode: 'V', modifiers: ['control'] });
      contents.sendInputEvent({ type: 'keyUp', keyCode: 'V', modifiers: ['control'] });
      await wait('document.querySelector("#draft-attachments").textContent.includes("image/png")', 'trusted clipboard image paste');
      await click('#draft-attachments .attachment-chip button:last-child');
      await wait('document.querySelector("#draft-attachments").hidden');
      console.log('PASS Desktop clipboard image paste and removal');
    } finally { if (snapshot.length) await clipboard.write(snapshot); else clipboard.clear(); }
  } else console.log('SKIP native clipboard image paste: the current clipboard could not be snapshotted');

  if (!packaged) {
    await setMode('coding', 'Coding Agent');
    await send('Create approved fixture');
    await approve('Review proposed changes');
    await approve('Approve test run');
    await wait(ready + ' && document.querySelector("#test-run-summary").textContent.includes("passed")');
    const generated = join(projects[1], 'generated.txt');
    assert.equal(fs.readFileSync(generated, 'utf8'), 'Created from Desktop fixture.');
    await wait('document.querySelector(".message--ai").textContent.includes("File changes: applied")');
    await click('#view-files');
    await click('#open-coding-history');
    await wait('!document.querySelector("#undo-coding-changes").disabled');
    await click('#undo-coding-changes');
    await approve('Review undo');
    await wait(() => !fs.existsSync(generated));
    await click('#close-coding-history');
    report('PASS Desktop coding: approved file creation, approved real Node tests, separate outcomes and approved Undo');
  }
  selectedWorkspace = 0;
  await click('#open-folder');
  await wait(activeTitle('Renamed conversation') + ' && ' + ready);
  await wait('document.querySelector(".message--ai:last-child")?.textContent.includes("stopped")');
  await openMemory();
  assert.equal(await evaluate(selector(memoryField) + '.value'), 'Router key is synthetic violet.');
  await click('#cancel-settings');
  const startBounds = window.getBounds();
  window.setSize(850, 650);
  for (const zoom of [1, 1.25, 1.5]) {
    contents.setZoomFactor(zoom);
    await delay(170);
    await wait('document.documentElement.scrollWidth <= window.innerWidth + 1 && document.querySelector("#message-input").clientWidth > 100 && ' +
      'document.querySelector(".chat-actions").getBoundingClientRect().right <= document.querySelector(".composer-box").getBoundingClientRect().right',
    'narrow window at ' + zoom).catch(async (error) => {
      const sizes = await evaluate('({ viewport: innerWidth, page: document.documentElement.scrollWidth, input: document.querySelector("#message-input").clientWidth,' +
        ' controlsRight: document.querySelector(".chat-actions").getBoundingClientRect().right, composerRight: document.querySelector(".composer-box").getBoundingClientRect().right })');
      throw new Error(error.message + ': ' + JSON.stringify(sizes));
    });
    await evaluate('document.querySelector("#chat-menu").click(); ' +
      '[...document.querySelectorAll(".popup-menu [role=menuitem]")].find((node) => node.firstChild.textContent === "Export Chat").click()');
    assert(await evaluate('[...document.querySelectorAll(".popup-menu")].every((menu) => { const r = menu.getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; })'));
    escape();
    escape();
    await wait('!document.querySelector(".popup-menu")');
  }
  contents.setZoomFactor(1);
  window.setBounds(startBounds);
  await evaluate('document.querySelector(".panel-divider[data-panel=workspace]").focus()');
  const width = await evaluate('document.querySelector(".panel-divider[data-panel=workspace]").getAttribute("aria-valuenow")');
  contents.sendInputEvent({ type: 'keyDown', keyCode: 'Right' });
  contents.sendInputEvent({ type: 'keyUp', keyCode: 'Right' });
  await wait('document.querySelector(".panel-divider[data-panel=workspace]").getAttribute("aria-valuenow") !== ' + JSON.stringify(width));
  report('PASS TC-14: narrow and default windows, 100%, 125% and 150% zoom');
  await input('draft through closing');
  fs.writeFileSync(capture, (await contents.capturePage()).toPNG());
  for (const name of screenshotsForRelease) assert(fs.existsSync(join(screenshots, name + '.png')), name);
  report('PASS Desktop mock: long input, Markdown, copy, regenerate, save, drafts, search, memory, attachments, image gating, Stop, Clear and project isolation');
  window.close();
}

if (packaged) {
  const { NvidiaProvider } = require(join(app.getAppPath(), 'dist', 'nvidia-provider.cjs'));
  const streamTools = NvidiaProvider.prototype.streamTools;
  NvidiaProvider.prototype.streamTools = function (request) {
    this.request = mockFetch;
    return streamTools.call(this, request);
  };
  runChecks(BrowserWindow.getAllWindows().find((window) => window.webContents.getURL() === 'app://desktop/index.html'));
} else {
  global.fetch = mockFetch;
  require('../dist/backend/app/main.cjs');
}

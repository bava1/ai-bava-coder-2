const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdir, mkdtemp, readFile, rm } = require('node:fs/promises');
const { EventEmitter } = require('node:events');
const { join, resolve } = require('node:path');
const { parsePanelWidths, restoreBounds, WindowState } = require('../dist/backend/app/windows/window-state.cjs');

test('restores a window on the overlapping display and centers an off-screen window', () => {
  const primary = { x: 0, y: 0, width: 1280, height: 800 };
  const left = { x: -1440, y: -50, width: 1440, height: 900 };
  assert.deepEqual(restoreBounds({ x: -1550, y: -80, width: 960, height: 700 }, [primary, left], primary),
    { x: -1440, y: -50, width: 960, height: 700 });
  assert.deepEqual(restoreBounds({ x: 8000, y: 9000, width: 1000, height: 650 }, [primary], primary),
    { x: 140, y: 75, width: 1000, height: 650 });
});

test('window close persists normal bounds, zoom, maximization and validated panel widths', async (t) => {
  const parent = resolve(__dirname, '..', '.local');
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, 'window-state-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, 'window-state.json');
  const bounds = { x: -30, y: 70, width: 840, height: 670 };
  const panes = { workspace: 310, activity: 208 };
  const window = new EventEmitter();
  window.getNormalBounds = () => bounds;
  window.isMaximized = () => true;
  window.webContents = { setZoomFactor: (value) => { window.zoom = value; } };
  const state = new WindowState(filename);
  state.bind(window);
  state.resizePanels(panes);
  assert.equal(state.zoom(window, 1), 1.1);
  assert.equal(state.zoom(window, 1), 1.25);
  window.emit('close');
  assert.deepEqual(JSON.parse(await readFile(filename, 'utf8')), { bounds, maximized: true, zoom: 1.25, panels: panes });
  const restored = new WindowState(filename);
  restored.bind(window);
  assert.equal(window.zoom, 1.25);
  assert.deepEqual(restored.panels, panes);
  assert.equal(parsePanelWidths({ workspace: -1, activity: Infinity }), undefined);
  assert.equal(restored.zoom(window, 0), 1);
});

test('Thinking format uses elapsed time and supports durations beyond one hour', async () => {
  const { formatElapsed } = await import('../dist/frontend/modules/chat/chat-ux.mjs');
  for (const [elapsed, expected] of [[-9, '00:00'], [24_900, '00:24'], [330_123, '05:30'], [3_600_000, '01:00:00'], [90_062_001, '25:01:02']]) {
    assert.equal(formatElapsed(elapsed), expected);
  }
});

test('Windows startup rounding does not accumulate across window restarts', async (t) => {
  const parent = resolve(__dirname, '..', '.local');
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, 'window-rounding-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, 'state.json');
  const saved = { x: 80, y: 40, width: 1250, height: 790 };
  let native = { ...saved, width: 1255 };
  const window = new EventEmitter();
  window.getNormalBounds = () => native;
  window.isMaximized = () => true;
  window.webContents = { setZoomFactor() {} };
  const state = new WindowState(filename);
  state.bind(window, saved);
  window.emit('close');
  assert.deepEqual(new WindowState(filename).bounds, saved);
  native = { ...saved, width: 1100 };
  window.emit('close');
  assert.deepEqual(new WindowState(filename).bounds, native);
});

test('desktop shortcuts leave native edits alone and respect chat send mode', async () => {
  const { shortcutAction, sendShortcut } = await import('../dist/frontend/shell/desktop-ux.mjs');
  const event = (key, options = {}) => ({ key, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, isComposing: false, ...options });
  for (const [key, action] of [['o', 'open'], [',', 'settings'], ['+', 'zoomIn'], ['-', 'zoomOut'], ['0', 'zoomReset']]) {
    assert.equal(shortcutAction(event(key, { ctrlKey: true })), action);
  }
  assert.equal(shortcutAction(event('F5')), 'refresh');
  for (const key of ['c', 'v', 'x', 'a', 'z', 'y', 'Backspace']) assert.equal(shortcutAction(event(key, { ctrlKey: true })), undefined);
  assert.equal(sendShortcut(event('Enter'), true), true);
  assert.equal(sendShortcut(event('Enter', { shiftKey: true }), true), false);
  assert.equal(sendShortcut(event('Enter'), false), false);
  assert.equal(sendShortcut(event('Enter', { ctrlKey: true }), false), true);
  assert.equal(sendShortcut(event('Enter', { isComposing: true }), true), false);
});

test('panel fitting prioritizes the center and preserves side preferences on larger windows', async () => {
  const { fitPanels } = await import('../dist/frontend/shell/desktop-ux.mjs');
  const preferred = { workspace: 420, activity: 340 };
  assert.deepEqual(fitPanels(1320, preferred), preferred);
  const narrow = fitPanels(940, preferred);
  assert.ok(narrow.workspace + narrow.activity <= 546);
  assert.ok(narrow.activity >= 182);
  assert.ok(720 - fitPanels(720, preferred).workspace >= 392);
});

test('StateHub notifies domain subscribers and codingAgentProfile declares expected Shell slots', async () => {
  const { StateHub } = await import('../dist/frontend/core/state-hub.mjs');
  const { codingAgentProfile } = await import('../dist/frontend/core/agent-profile.mjs');

  assert.deepEqual(codingAgentProfile.slots, ['left-panel', 'center-chat', 'right-panel', 'settings-modal']);
  assert.deepEqual(codingAgentProfile.enabledModules, ['explorer', 'coding-review', 'activity', 'chat', 'settings']);

  const hub = new StateHub();
  let workspaceEvents = 0;
  let desktopEvents = 0;
  const notices = [];
  const activities = [];
  hub.subscribe('workspace', () => { workspaceEvents++; });
  hub.subscribe('desktop', () => { desktopEvents++; });
  hub.onNotice((msg) => notices.push(msg));
  hub.onActivity((entry) => activities.push(entry));

  const baseState = {
    workspace: { status: 'empty' },
    recentWorkspaces: [],
    settings: { compactLayout: false, sendWithEnter: true },
    storageWarning: null,
    serversRunning: false,
    panels: { workspace: 248, activity: 268 },
    chat: { mode: 'coding', model: 'nvidia/nemotron-3.5-lightning-30b-a3b' },
  };
  hub.setDesktopState(baseState);
  hub.setDesktopState({ ...baseState, serversRunning: true });
  assert.equal(desktopEvents, 2);
  assert.equal(workspaceEvents, 1);

  hub.setDesktopState({ ...baseState, workspace: { status: 'ready', name: 'proj', path: 'D:\\proj' } });
  assert.equal(workspaceEvents, 2);

  hub.emitNotice('Saved');
  hub.emitActivity('Server', 'Stopped', 'chat-1');
  assert.deepEqual(notices, ['Saved']);
  assert.deepEqual(activities, [{ title: 'Server', detail: 'Stopped', chatId: 'chat-1' }]);
});

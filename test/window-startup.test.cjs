const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { loadInitialPage } = require('../dist/backend/app/windows/window-startup.cjs');

const page = 'app://desktop/index.html';

function startupWindow(load) {
  const window = new EventEmitter();
  window.webContents = new EventEmitter();
  window.loadURL = async (url) => {
    assert.equal(url, page);
    await load(window);
  };
  return window;
}

test('treats cancellation during window close as a normal shutdown', async () => {
  for (const code of ['ERR_FAILED', 'ERR_ABORTED']) {
    const window = startupWindow((window) => {
      window.emit('close', { defaultPrevented: false });
      throw Object.assign(new Error('Initial navigation interrupted'), { code });
    });
    await loadInitialPage(window, page);
    assert.equal(window.listenerCount('close'), 0);
    assert.equal(window.webContents.listenerCount('did-fail-load'), 0);
  }
});

test('keeps reporting unexpected cancellation while the window is open or the close was prevented', async () => {
  const failure = Object.assign(new Error('Initial navigation interrupted'), { code: 'ERR_FAILED' });
  for (const preventClose of [false, true]) {
    const window = startupWindow((window) => {
      if (preventClose) window.emit('close', { defaultPrevented: true });
      throw failure;
    });
    await assert.rejects(loadInitialPage(window, page), (error) => error === failure);
  }
});

test('preserves actual main-frame load errors even when the window is closing', async () => {
  const failure = Object.assign(new Error('Main frame failed to load'), { code: 'ERR_FAILED' });
  const window = startupWindow((window) => {
    window.emit('close', { defaultPrevented: false });
    window.webContents.emit('did-fail-load', {}, -2, 'ERR_FAILED', page, true);
    throw failure;
  });
  await assert.rejects(loadInitialPage(window, page), (error) => error === failure);
});

test('removes temporary listeners after a successful load', async () => {
  const window = startupWindow(() => {});
  await loadInitialPage(window, page);
  assert.equal(window.listenerCount('close'), 0);
  assert.equal(window.webContents.listenerCount('did-fail-load'), 0);
});

const assert = require('node:assert/strict');
const { mkdir, mkdtemp, readFile, rename, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { parseSettings, StateStore } = require('../dist/backend/storage/state-store.cjs');
const { checkDirectory } = require('../dist/backend/workspace/workspace.cjs');

const preferences = { compactLayout: true, sendWithEnter: false };

async function testDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ai-bava-a1-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('restores Workspace and both settings after concurrent saves', async (t) => {
  const directory = await testDirectory(t);
  const path = join(directory, 'profile', 'desktop-state.json');
  const workspacePath = await checkDirectory(directory);
  const store = new StateStore(path);
  await store.load();
  assert.deepEqual(await store.snapshot(), {
    workspace: { status: 'empty' },
    recentWorkspaces: [],
    settings: { compactLayout: false, sendWithEnter: true },
    storageWarning: null,
  });
  await Promise.all([store.setWorkspace(workspacePath), store.setSettings(preferences)]);

  const reopened = new StateStore(path);
  await reopened.load();
  const state = await reopened.snapshot();
  assert.equal(state.workspace.status, 'ready');
  assert.equal(state.workspace.path, workspacePath);
  assert.deepEqual(state.settings, preferences);
});

test('keeps recent folders across General Chats and forgets an active folder without touching its files', async (t) => {
  const directory = await testDirectory(t);
  const stateFile = join(directory, 'state.json');
  const first = join(directory, 'First');
  const second = join(directory, 'Second');
  await mkdir(first);
  await mkdir(second);
  await writeFile(join(first, 'retained.txt'), 'fixture');
  const store = new StateStore(stateFile);
  await store.setWorkspace(first);
  await store.setWorkspace(second);
  await store.setWorkspace(null);
  const reopened = new StateStore(stateFile);
  await reopened.load();
  assert.deepEqual((await reopened.snapshot()).recentWorkspaces.map(({ path }) => path), [second, first]);
  assert.equal((await reopened.snapshot()).workspace.status, 'empty');
  await reopened.setWorkspace(reopened.recentWorkspace(first));
  await reopened.forgetWorkspace(first);
  assert.equal((await reopened.snapshot()).workspace.status, 'empty');
  assert.deepEqual((await reopened.snapshot()).recentWorkspaces.map(({ path }) => path), [second]);
  assert.equal(await readFile(join(first, 'retained.txt'), 'utf8'), 'fixture');
});

test('theme defaults to dark and survives restart and saves from legacy callers', async (t) => {
  const path = join(await testDirectory(t), 'desktop-state.json');
  const state = new StateStore(path);
  assert.equal(state.theme(), 'dark');
  await state.setTheme('light');
  await state.setSettings({ compactLayout: true, sendWithEnter: false });
  const reopened = new StateStore(path);
  await reopened.load();
  assert.equal(reopened.theme(), 'light');
  assert.equal((await reopened.snapshot()).settings.compactLayout, true);
  await reopened.setTheme('system');
  await state.load();
  assert.equal(state.theme(), 'system');
  assert.throws(() => parseSettings({ compactLayout: false, sendWithEnter: true, theme: 'other' }), /Invalid/);
});

test('reports an unavailable Workspace without losing the saved path', async (t) => {
  const directory = await testDirectory(t);
  const path = join(directory, 'desktop-state.json');
  const projectPath = join(directory, 'Project');
  await mkdir(projectPath);
  const workspacePath = await checkDirectory(projectPath);
  const movedPath = join(directory, 'Moved');
  const store = new StateStore(path);
  await store.setWorkspace(workspacePath);
  await rename(workspacePath, movedPath);

  const reopened = new StateStore(path);
  await reopened.load();
  assert.deepEqual((await reopened.snapshot()).workspace, { status: 'unavailable', path: workspacePath, name: 'Project' });
  await rename(movedPath, workspacePath);
  assert.equal((await reopened.snapshot()).workspace.status, 'ready');
});

test('uses defaults and reports malformed JSON or incompatible data', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const directory = await testDirectory(t);
  const path = join(directory, 'desktop-state.json');
  for (const contents of ['{ invalid', '{"version":99}', '{"version":1,"workspacePath":"relative","settings":{}}']) {
    await writeFile(path, contents);
    const store = new StateStore(path);
    await store.load();
    const state = await store.snapshot();
    assert.equal(state.workspace.status, 'empty');
    assert.equal(state.settings.sendWithEnter, true);
    assert.match(state.storageWarning, /could not be loaded/);
  }
  assert.equal(warn.mock.callCount(), 3);
});

test('preserves in-memory settings on a write failure and allows retry', async (t) => {
  const directory = await testDirectory(t);
  const blocker = join(directory, 'profile');
  await writeFile(blocker, 'blocks the profile directory');
  const store = new StateStore(join(blocker, 'desktop-state.json'));
  await assert.rejects(store.setSettings(preferences));
  assert.equal((await store.snapshot()).settings.compactLayout, false);
  await rename(blocker, join(directory, 'blocker'));
  await store.setSettings(preferences);
  assert.deepEqual((await store.snapshot()).settings, preferences);
});

test('rejects an ordinary file as a Workspace and invalid settings arguments', async (t) => {
  const directory = await testDirectory(t);
  const path = join(directory, 'file.txt');
  await writeFile(path, 'test');
  await assert.rejects(checkDirectory(path), { code: 'ENOTDIR' });
  await assert.rejects(checkDirectory(join(directory, 'missing')), { code: 'ENOENT' });
  assert.throws(() => parseSettings({ compactLayout: 'true', sendWithEnter: false }), /Invalid/);
  assert.deepEqual(parseSettings({ ...preferences, unknown: 'ignored' }), preferences);
});

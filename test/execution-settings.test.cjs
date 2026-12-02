const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { agentPresets, customRanges, defaultAgentSettings, executionLimits, parseAgentSettings } =
  require('../dist/backend/agent/execution/execution-settings.cjs');
const { desktopDefaults, StateStore } = require('../dist/backend/storage/state-store.cjs');
const { nvidiaModels, selectNvidiaModel } = require('../dist/backend/providers/adapters/nvidia/nvidia-provider.cjs');

for (const [profile, expected] of [
  ['quick', [30, 80, 300, 4096]], ['standard', [80, 200, 1800, 16384]], ['deep', [150, 400, 3600, 32768]],
]) {
  test(profile + ' applies its preset and retains the independent safety budgets', () => {
    const selected = executionLimits({ profile, custom: { steps: 2, calls: 1, timeoutSeconds: 15, readKiB: 96 } });
    assert.deepEqual([selected.steps, selected.calls, selected.timeoutMs / 1000, selected.readBytes / 1024], expected);
    assert.equal(selected.resultBytes, 24 * 1024);
    assert.equal(selected.totalResultBytes, 256 * 1024);
    assert.equal(selected.contextBytes, 400 * 1024);
  });
}

test('Custom resolves user settings and validates limits at both range endpoints', () => {
  assert.equal(customRanges.steps.max, 300);
  assert.equal(customRanges.calls.max, 600);
  for (const boundary of ['min', 'max']) {
    const custom = Object.fromEntries(Object.entries(customRanges).map(([key, range]) => [key, range[boundary]]));
    const selected = executionLimits(parseAgentSettings({ profile: 'custom', custom }));
    assert.deepEqual([selected.steps, selected.calls, selected.timeoutMs / 1000, selected.readBytes / 1024],
      [custom.steps, custom.calls, custom.timeoutSeconds, custom.readKiB]);
  }
  for (const [key, { max }] of Object.entries(customRanges)) {
    for (const badValue of [0, -1, 1.1, Infinity, NaN, '20', max + 1]) {
      assert.throws(() => parseAgentSettings({ profile: 'custom', custom: { ...agentPresets.standard, [key]: badValue } }), /integer/);
    }
  }
  assert.throws(() => parseAgentSettings({ profile: 'toString', custom: agentPresets.standard }), /valid execution profile/);
  assert.throws(() => parseAgentSettings({ profile: 'custom' }), /all Custom limits/);
});

test('unlimited is the default profile and removes step, call, time and read limits while keeping safety budgets', () => {
  const defaults = defaultAgentSettings();
  assert.equal(defaults.profile, 'unlimited');
  const parsed = parseAgentSettings({ profile: 'unlimited', custom: agentPresets.standard });
  assert.equal(parsed.profile, 'unlimited');
  const limits = executionLimits(parsed);
  assert.deepEqual([limits.steps, limits.calls, limits.timeoutMs, limits.readBytes],
    [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]);
  assert.equal(limits.resultBytes, 24 * 1024);
  assert.equal(limits.totalResultBytes, Number.MAX_SAFE_INTEGER);
  assert.equal(limits.contextBytes, Number.MAX_SAFE_INTEGER);
});

async function stateFile(t) {
  const base = resolve(__dirname, '..', '.local');
  await fs.mkdir(base, { recursive: true });
  const directory = await fs.mkdtemp(join(base, 'b41-state-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return { directory, filename: join(directory, 'desktop-state.json') };
}

test('fresh state defaults to Standard and returns independent settings copies', async (t) => {
  const { filename } = await stateFile(t);
  const store = new StateStore(filename);
  await store.load();
  assert.deepEqual(store.agentSettings(), defaultAgentSettings());
  const first = store.agentSettings();
  first.custom.steps = 2;
  assert.equal(store.agentSettings().custom.steps, 80);
  assert.equal(desktopDefaults().sendWithEnter, true);
  assert.equal(desktopDefaults().compactLayout, false);
  assert.equal(desktopDefaults().chat.mode, 'coding');
});

test('legacy and malformed agent settings preserve Workspace, preferences and selected model', async (t) => {
  const { directory, filename } = await stateFile(t);
  const saved = { version: 1, workspacePath: directory, settings: { compactLayout: true, sendWithEnter: false },
    chat: { mode: 'ai', model: nvidiaModels[1] } };
  for (const agent of [undefined, { profile: 'custom', custom: { steps: 500 } }]) {
    await fs.writeFile(filename, JSON.stringify({ ...saved, agent }));
    const store = new StateStore(filename);
    await store.load();
    const desktop = await store.snapshot();
    assert.deepEqual(store.agentSettings(), defaultAgentSettings());
    assert.deepEqual(desktop.settings, saved.settings);
    assert.equal(desktop.workspace.path, directory);
    assert.deepEqual(store.chatSettings(), saved.chat);
    assert.equal(Boolean(desktop.storageWarning), Boolean(agent));
  }
  await fs.writeFile(filename, JSON.stringify({ ...saved, settings: { compactLayout: 'invalid', sendWithEnter: false } }));
  const reopened = new StateStore(filename);
  await reopened.load();
  assert.deepEqual((await reopened.snapshot()).settings, { compactLayout: false, sendWithEnter: false });
  assert.equal((await reopened.snapshot()).workspace.path, directory);
  assert.deepEqual(reopened.chatSettings(), saved.chat);
});

test('Custom survives save and restart; saving defaults keeps Workspace and separate protected files', async (t) => {
  const { directory, filename } = await stateFile(t);
  const store = new StateStore(filename);
  await store.setWorkspace(directory);
  for (const name of ['nvidia-key.bin', 'coding-history.bin']) await fs.writeFile(join(directory, name), 'synthetic');
  const custom = { profile: 'custom', custom: { steps: 12, calls: 23, timeoutSeconds: 180, readKiB: 768 } };
  await store.setSettings({ compactLayout: true, sendWithEnter: false }, { mode: 'ai', model: nvidiaModels[1] }, custom);
  const reopened = new StateStore(filename);
  await reopened.load();
  assert.deepEqual(reopened.agentSettings(), custom);
  const { chat, agent, ...appearance } = desktopDefaults();
  await reopened.setSettings(appearance, chat, agent);
  await store.load();
  assert.deepEqual(store.agentSettings(), defaultAgentSettings());
  assert.equal((await store.snapshot()).workspace.path, directory);
  for (const name of ['nvidia-key.bin', 'coding-history.bin']) assert.equal(await fs.readFile(join(directory, name), 'utf8'), 'synthetic');
});

test('stored preset selections apply the new limits while retaining saved Custom values', async (t) => {
  const { filename } = await stateFile(t);
  const store = new StateStore(filename);
  const settings = { compactLayout: false, sendWithEnter: true };
  const custom = { steps: 14, calls: 30, timeoutSeconds: 220, readKiB: 720 };
  for (const profile of Object.keys(agentPresets)) {
    await store.setSettings(settings, undefined, { profile, custom });
    const reopened = new StateStore(filename);
    await reopened.load();
    assert.deepEqual(reopened.agentSettings(), { profile, custom });
    assert.equal(executionLimits(reopened.agentSettings()).steps, agentPresets[profile].steps);
    assert.equal(executionLimits(reopened.agentSettings()).calls, agentPresets[profile].calls);
  }
});

test('the provider selection uses the chat model only for ordinary chat', () => {
  for (const model of nvidiaModels) {
    assert.equal(selectNvidiaModel(model, false), model);
    assert.equal(selectNvidiaModel(model, true), nvidiaModels[1]);
  }
});

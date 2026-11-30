const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readdirSync, readFileSync, statSync } = require('node:fs');
const { join, relative, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');

const rootDir = resolve(__dirname, '..');
const srcDir = join(rootDir, 'src');

function collectFiles(dir, extensions) {
  const results = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      results.push(...collectFiles(full, extensions));
    } else if (extensions.some((ext) => entry.endsWith(ext))) {
      results.push(full);
    }
  }
  return results;
}

function importSpecifiers(source) {
  const specs = [];
  const pattern = /(?:import|export)\s+(?:type\s+)?(?:[^'"`]*?\s+from\s+)?['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of source.matchAll(pattern)) {
    specs.push(match[1] ?? match[2]);
  }
  return specs;
}

test('ARCHITECTURE: dependency boundaries hold across shared, backend, and frontend', () => {
  const codeFiles = collectFiles(srcDir, ['.ts', '.mts', '.cts']);
  const rel = (file) => relative(srcDir, file).replace(/\\/g, '/');

  for (const file of codeFiles) {
    const r = rel(file);
    const source = readFileSync(file, 'utf8');
    const specs = importSpecifiers(source);

    if (r.startsWith('shared/')) {
      for (const spec of specs) {
        assert.ok(!spec.includes('electron'), `${r} must not import electron (${spec})`);
        assert.ok(!spec.includes('/backend/') && !spec.includes('../backend'), `${r} must not import backend (${spec})`);
        assert.ok(!spec.includes('/frontend/') && !spec.includes('../frontend'), `${r} must not import frontend (${spec})`);
      }
    }

    if (r.startsWith('frontend/')) {
      for (const spec of specs) {
        assert.ok(!spec.includes('electron'), `${r} must not import electron (${spec})`);
        assert.ok(!spec.includes('/backend/') && !spec.includes('../backend'), `${r} must not import backend (${spec})`);
      }
      if (r !== 'frontend/app.mts' && r !== 'frontend/windows/approval/approval.mts') {
        assert.ok(!/\bwindow\.desktop\b/.test(source), `${r} must access IPC via adapter, not window.desktop directly`);
      }
      if (r.endsWith('.mts')) {
        const lineCount = source.split(/\r?\n/).length;
        assert.ok(lineCount <= 400, `${r} exceeds 400 lines (${lineCount})`);
      }
      if (r.startsWith('frontend/modules/')) {
        const ownModule = r.split('/')[2];
        for (const spec of specs) {
          assert.ok(
            !spec.includes('../modules/') && !spec.includes('/modules/'),
            `${r} in module "${ownModule}" must not import another module directly (${spec})`,
          );
        }
      }
    }

    if (!r.startsWith('backend/app/')) {
      for (const spec of specs) {
        assert.ok(spec !== 'electron', `${r} outside backend/app/ must not import electron`);
      }
    }
  }
});

test('Agent profiles configure slots, modules, chat modes, and settings tabs independently', async () => {
  const {
    agentProfiles,
    assistantProfile,
    codingAgentProfile,
    resolveAgentProfile,
  } = await import(pathToFileURL(join(rootDir, 'dist/frontend/core/agent-profile.mjs')).href);

  assert.equal(resolveAgentProfile().id, codingAgentProfile.id);
  assert.equal(resolveAgentProfile('nonexistent-profile').id, codingAgentProfile.id);
  assert.equal(resolveAgentProfile('chat-assistant').id, assistantProfile.id);
  assert.deepEqual(Object.keys(agentProfiles).sort(), ['chat-assistant', 'coding-agent']);

  assert.equal(codingAgentProfile.slots.includes('right-panel'), true);
  assert.equal(codingAgentProfile.enabledModules.includes('explorer'), true);
  assert.equal(codingAgentProfile.enabledModules.includes('coding-review'), true);
  assert.equal(codingAgentProfile.chatModes.includes('coding'), true);
  assert.equal(codingAgentProfile.settingsTabs.includes('settings-agent'), true);

  assert.equal(assistantProfile.slots.includes('right-panel'), false);
  assert.equal(assistantProfile.enabledModules.includes('explorer'), false);
  assert.equal(assistantProfile.enabledModules.includes('coding-review'), false);
  assert.equal(assistantProfile.enabledModules.includes('activity'), false);
  assert.deepEqual(assistantProfile.chatModes, ['demo', 'chat']);
  assert.equal(assistantProfile.settingsTabs.includes('settings-agent'), false);
  assert.equal(assistantProfile.settingsTabs.includes('settings-memory'), false);
});

test('StateHub and DesktopAdapter mediate frontend communication cleanly', async () => {
  const { StateHub } = await import(pathToFileURL(join(rootDir, 'dist/frontend/core/state-hub.mjs')).href);
  const { createDesktopAdapter } = await import(pathToFileURL(join(rootDir, 'dist/frontend/core/adapter.mjs')).href);

  const hub = new StateHub();
  const seenNotices = [];
  const stopNotice = hub.onNotice((msg) => seenNotices.push(msg));
  hub.emitNotice('hello');
  stopNotice();
  hub.emitNotice('after-stop');
  assert.deepEqual(seenNotices, ['hello']);

  const seenRuns = [];
  const stopRun = hub.subscribe('run', (chatId) => seenRuns.push(chatId));
  hub.setActiveRun('chat-1');
  hub.setActiveRun('chat-1');
  stopRun();
  hub.setActiveRun(undefined);
  assert.deepEqual(seenRuns, ['chat-1']);

  const settingsRequests = [];
  const stopSettings = hub.onOpenSettings((category) => settingsRequests.push(category ?? 'default'));
  hub.requestSettings();
  hub.requestSettings('settings-providers');
  stopSettings();
  assert.deepEqual(settingsRequests, ['default', 'settings-providers']);

  const calls = [];
  const adapter = createDesktopAdapter({
    getState: async () => { calls.push('getState'); return {}; },
    selectWorkspace: async () => { calls.push('selectWorkspace'); return {}; },
    setTheme: async () => { calls.push('setTheme'); return {}; },
    startChat: async () => { calls.push('startChat'); return { accepted: true }; },
    listProjectFiles: async () => { calls.push('listProjectFiles'); return []; },
    codingHistory: async () => { calls.push('codingHistory'); return []; },
    saveSettings: async () => { calls.push('saveSettings'); return {}; },
  });

  await adapter.workspace.getState();
  await adapter.workspace.selectWorkspace();
  await adapter.shell.setTheme('dark');
  await adapter.chat.startChat({ chatId: 'c1' });
  await adapter.explorer.listProjectFiles('.');
  await adapter.review.codingHistory();
  await adapter.settings.saveSettings({});
  assert.deepEqual(calls, [
    'getState',
    'selectWorkspace',
    'setTheme',
    'startChat',
    'listProjectFiles',
    'codingHistory',
    'saveSettings',
  ]);
});

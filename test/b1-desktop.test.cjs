const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { ChatSession } = require('../dist/backend/chat/chat-session.cjs');
const { parseChatRequest, parseChatSettings, validateDesktopIpc } = require('../dist/backend/app/ipc/ipc-validation.cjs');
const { NvidiaKeyStore } = require('../dist/backend/providers/keys/provider-key-store.cjs');
const { nvidiaModels } = require('../dist/backend/providers/adapters/nvidia/nvidia-provider.cjs');
const { StateStore } = require('../dist/backend/storage/state-store.cjs');

const id = '415e294d-d12e-4370-805b-60ebdc610384';
const preferences = { compactLayout: true, sendWithEnter: false };
const ai = { mode: 'ai', model: nvidiaModels[1] };
const demo = { mode: 'demo', model: nvidiaModels[0] };

async function testDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ai-bava-b1-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('validates the IPC sender, main frame, exact page and chat payload', () => {
  const sender = {};
  const url = 'app://desktop/index.html';
  const frame = { url, parent: null };
  validateDesktopIpc({ sender, senderFrame: frame }, sender, url, [], 0);
  assert.throws(() => validateDesktopIpc({ sender: {}, senderFrame: frame }, sender, url, [], 0));
  assert.throws(() => validateDesktopIpc({ sender, senderFrame: null }, sender, url, [], 0));
  assert.throws(() => validateDesktopIpc({ sender, senderFrame: { url, parent: {} } }, sender, url, [], 0));
  assert.throws(() => validateDesktopIpc({ sender, senderFrame: { url: url + '?test', parent: null } }, sender, url, [], 0));
  assert.throws(() => validateDesktopIpc({ sender, senderFrame: frame }, sender, url, ['extra'], 0));

  assert.deepEqual(parseChatRequest({ id, content: ' hello ', model: 'unknown', endpoint: 'http://test.invalid' }), { id, content: ' hello ' });
  assert.equal(parseChatRequest({ id, content: 'Я😀'.repeat(2000) }).content, 'Я😀'.repeat(2000));
  for (const bad of [{ id: 1, content: 'hello' }, { id, content: ' ' }, { id, content: 'a'.repeat(128 * 1024 + 1) },
    { id, content: 'a\0b' }, null]) {
    assert.throws(() => parseChatRequest(bad), /Invalid/);
  }
  assert.deepEqual(parseChatSettings(ai), ai);
  assert.throws(() => parseChatSettings({ mode: 'other', model: nvidiaModels[0] }), /Invalid/);
  assert.throws(() => parseChatSettings({ mode: 'ai', model: 'unsupported' }), /Invalid/);
});

test('restores AI preferences and preserves both interface options and existing Workspace', async (t) => {
  const dir = await testDirectory(t);
  const path = join(dir, 'desktop-state.json');
  await writeFile(path, JSON.stringify({ version: 1, workspacePath: dir, settings: preferences }));
  const store = new StateStore(path);
  await store.load();
  assert.deepEqual(store.chatSettings(), { ...demo, mode: 'coding' });
  await store.setSettings(preferences, ai);

  const reopened = new StateStore(path);
  await reopened.load();
  assert.deepEqual(reopened.chatSettings(), ai);
  await reopened.setSettings(preferences);
  assert.deepEqual(reopened.chatSettings(), ai);
  const state = await reopened.snapshot();
  assert.deepEqual(state.settings, preferences);
  assert.equal(state.workspace.path, dir);

  await writeFile(path, JSON.stringify({ version: 1, workspacePath: dir, settings: preferences, chat: { mode: 'ai', model: 'retired' } }));
  await reopened.load();
  assert.deepEqual(reopened.chatSettings(), { ...demo, mode: 'coding' });
  assert.equal((await reopened.snapshot()).workspace.path, dir);
});

test('stores only ciphertext, exposes status, restores, replaces and deletes a saved key', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const path = join(await testDirectory(t), 'nvidia-key.bin');
  const fakeCipher = new Map();
  let next = 0;
  const encryption = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (key) => {
      const ciphertext = Buffer.from([0x99, ++next, 0x88]);
      fakeCipher.set(ciphertext.toString('hex'), key);
      return ciphertext;
    },
    decryptStringAsync: async (value) => {
      const result = fakeCipher.get(value.toString('hex'));
      if (!result) throw new Error('private upstream details');
      return { result };
    },
  };
  const store = new NvidiaKeyStore(path, encryption);
  assert.deepEqual(await store.status(), { saved: false, availability: 'available' });
  assert.equal(await store.read(), null);
  await store.replace('mock-key-1');
  assert.deepEqual(await readFile(path), Buffer.from([0x99, 1, 0x88]));
  assert.deepEqual(await store.status(), { saved: true, availability: 'available' });

  const reopened = new NvidiaKeyStore(path, encryption);
  assert.equal(await reopened.read(), 'mock-key-1');
  await reopened.replace('mock-key-2');
  assert.equal(await reopened.read(), 'mock-key-2');
  await writeFile(path, 'corrupt');
  await assert.rejects(reopened.read(), /^Error: The saved NVIDIA API key could not be read/);
  await reopened.remove();
  await reopened.remove();
  assert.equal(await reopened.read(), null);
});

test('refuses to use or create plaintext when protected storage is unavailable', async (t) => {
  const path = join(await testDirectory(t), 'nvidia-key.bin');
  const store = new NvidiaKeyStore(path, {
    isAsyncEncryptionAvailable: async () => false,
    encryptStringAsync: async () => assert.fail('encryption unavailable'),
    decryptStringAsync: async () => assert.fail('decryption unavailable'),
  });
  assert.deepEqual(await store.status(), { saved: false, availability: 'unavailable' });
  await assert.rejects(store.replace('mock-key'), /Protected storage is unavailable/);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  await writeFile(path, Buffer.from([0xff]));
  assert.deepEqual(await store.status(), { saved: true, availability: 'unavailable' });
  await assert.rejects(store.read(), /Protected storage is unavailable/);
  await store.remove();
  assert.equal(await store.read(), null);
});

test('keeps only completed conversation turns and makes Stop and Retry safe', async () => {
  const seen = [];
  const provider = {
    async *stream(request) {
      seen.push(request.messages);
      yield 'first ';
      request.signal.throwIfAborted();
      yield 'part';
    },
  };
  const session = new ChatSession(provider, async () => 'mock-key');
  const request = { id, content: 'Question' };
  assert.equal((await session.start(request, demo, () => {})).status, 'error');
  assert.deepEqual(await session.start(request, ai, () => session.stop(id)), { status: 'stopped' });
  assert.deepEqual(await session.start(request, ai, () => {}), { status: 'completed', answer: 'first part' });
  assert.deepEqual(seen[0], seen[1]);
  assert.deepEqual(await session.start({ id, content: 'Follow-up' }, ai, () => {}), {
    status: 'completed', answer: 'first part',
  });
  assert.equal(seen[2][0].role, 'system');
  assert.deepEqual(seen[2].slice(1), [
    { role: 'user', content: 'Question' },
    { role: 'assistant', content: 'first part' },
    { role: 'user', content: 'Follow-up' },
  ]);
  const missingKey = new ChatSession(provider, async () => null);
  assert.match((await missingKey.start(request, ai, () => {})).message, /Add an NVIDIA API key/);
  assert.equal(seen.length, 3);
});

test('setChatModel persists selected model without disturbing settings or mode', async (t) => {
  const dir = await testDirectory(t);
  const path = join(dir, 'desktop-state.json');
  const store = new StateStore(path);
  await store.load();
  await store.setSettings(preferences, { mode: 'ai', model: nvidiaModels[0] });
  await store.setChatModel(nvidiaModels[1]);
  assert.deepEqual(store.chatSettings(), { mode: 'ai', model: nvidiaModels[1] });
  const reloaded = new StateStore(path);
  await reloaded.load();
  assert.deepEqual(reloaded.chatSettings(), { mode: 'ai', model: nvidiaModels[1] });
  assert.deepEqual((await reloaded.snapshot()).settings, preferences);
});

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { test } = require('node:test');
const { resolve, join } = require('node:path');
const { runNodeTests } = require('../dist/backend/agent/coding/coding-process.cjs');

const winTest = (name, execute) => test(name, { skip: process.platform !== 'win32' || process.arch !== 'x64' }, execute);
async function fixture(t, script) {
  const root = resolve(__dirname, '..', '.local');
  await fs.mkdir(root, { recursive: true });
  const dir = await fs.mkdtemp(join(root, 'b3-command-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(join(dir, 'fixture.test.cjs'), script);
  return dir;
}

winTest('runs only the fixed Node test command and captures stdout, stderr and the exit code', async (t) => {
  const dir = await fixture(t, "require('node:test')('fixture', () => { console.log('fixture stdout'); console.error('fixture stderr'); });");
  const result = await runNodeTests(dir, dir, new AbortController().signal);
  assert.equal(result.status, 'passed');
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout + result.stderr, /fixture stdout/);
  assert.match(result.stdout + result.stderr, /fixture stderr/);
  await fs.writeFile(join(dir, 'fixture.test.cjs'),
    "require('node:test')('failed', () => { throw new Error('fixture assertion'); });");
  const failed = await runNodeTests(dir, dir, new AbortController().signal);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.exitCode, 1);
});

winTest('kills the approved test process tree on timeout and Stop', async (t) => {
  const dir = await fixture(t, "require('node:test')('slow', () => new Promise(() => setInterval(() => {}, 1000)));");
  const timed = await runNodeTests(dir, dir, new AbortController().signal, 200);
  assert.equal(timed.status, 'timeout');
  const stop = new AbortController();
  const running = runNodeTests(dir, dir, stop.signal);
  setTimeout(() => stop.abort(), 200);
  assert.equal((await running).status, 'cancelled');
});

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { WorkspaceRoot, workspaceParts } = require('../dist/backend/agent/security/workspace-security.cjs');
const { createWorkspaceReader, createWorkspaceTools, workspaceLimits } = require('../dist/backend/agent/execution/workspace-tools.cjs');
const { browseWorkspace } = require('../dist/backend/workspace/workspace-explorer.cjs');

const signal = new AbortController().signal;

async function workspace(t) {
  const testRoot = resolve(__dirname, '..', '.local');
  await fs.mkdir(testRoot, { recursive: true });
  const base = await fs.mkdtemp(join(testRoot, 'bava-b2-'));
  let root;
  t.after(async () => {
    root?.close();
    await fs.rm(base, { recursive: true, force: true });
  });
  const path = join(base, 'workspace');
  const outside = join(base, 'outside');
  await Promise.all([fs.mkdir(path), fs.mkdir(outside)]);
  root = await WorkspaceRoot.open(path, signal);
  return { root, path, outside, registry: createWorkspaceTools(root) };
}

const winTest = (name, action) => test(name, { skip: process.platform !== 'win32' || process.arch !== 'x64' }, action);

function args(tool, input, registry) {
  return registry.execute(tool, JSON.stringify(input), signal);
}

test('rejects path traversal, Windows drive, UNC, device, alternate streams and sensitive paths', () => {
  for (const path of ['..', 'src/../README.md', '/etc/hosts', 'C:\\out\\file', 'D:relative', '\\\\server\\share',
    '\\\\?\\C:\\file', 'src/a.txt:secret', 'CON.txt', 'src/aux', 'x. /y', '.git/config', 'secrets/key.txt',
    '.env', 'src/node_modules/a', 'foo.pem', 'desktop-state.json', 'nvidia-key.bin']) {
    assert.throws(() => workspaceParts(path), /Workspace/, path);
  }
  assert.deepEqual(workspaceParts('src\\nested/a.ts'), ['src', 'nested', 'a.ts']);
  assert.deepEqual(workspaceParts('.'), []);
});

winTest('the four tools list, read and search a temporary project with UTF-8 and numbered lines', async (t) => {
  const { path, registry } = await workspace(t);
  await fs.mkdir(join(path, 'src'));
  await fs.mkdir(join(path, '.git'));
  await fs.writeFile(join(path, 'README.md'), 'Architecture\r\nStarts at src/index.ts');
  await fs.writeFile(join(path, 'src', 'index.ts'), 'export const origin = "Проверка";\nexport const label = "app";');
  await fs.writeFile(join(path, '.env'), 'DO_NOT_READ=hidden');
  await fs.writeFile(join(path, 'src', 'fake.ts'), Buffer.from([0xff, 0x00]));
  await fs.writeFile(join(path, 'src', 'sensitive.txt'), 'password=' + 'synthetic-example-credential');
  assert.deepEqual(registry.definitions().map((tool) => tool.function.name).sort(),
    ['list_directory', 'read_file', 'search_files', 'search_text']);
  const list = await args('list_directory', {}, registry);
  assert.deepEqual(list.data.entries.sort((a, b) => a.path.localeCompare(b.path)),
    [{ path: 'README.md', type: 'file' }, { path: 'src', type: 'directory' }]);
  const read = await args('read_file', { path: 'src\\index.ts', startLine: 2 }, registry);
  assert.deepEqual(read.data.lines, [{ line: 2, text: 'export const label = "app";' }]);
  const firstPage = await args('read_file', { path: 'README.md', limit: '1' }, registry);
  assert.deepEqual(firstPage.data, { path: 'README.md', lines: [{ line: 1, text: 'Architecture' }], nextLine: 2 });
  const lastPage = await args('read_file', { path: 'README.md', startLine: firstPage.data.nextLine, limit: 1 }, registry);
  assert.deepEqual(lastPage.data.lines, [{ line: 2, text: 'Starts at src/index.ts' }]);
  assert.equal(lastPage.data.nextLine, null);
  assert.deepEqual((await args('search_files', { query: 'INDEX', extension: '.ts' }, registry)).data.entries,
    [{ path: 'src/index.ts' }]);
  const search = await args('search_text', { query: 'проверка' }, registry);
  assert.deepEqual(search.data.entries, [{ path: 'src/index.ts', line: 1, text: 'export const origin = "Проверка";' }]);
  assert.equal((await args('read_file', { path: '.env' }, registry)).ok, false);
  assert.equal((await args('read_file', { path: 'src/fake.ts' }, registry)).ok, false);
  assert.match((await args('read_file', { path: 'src/sensitive.txt' }, registry)).error, /credentials/);
  assert.equal((await args('read_file', { path: join(path, 'README.md') }, registry)).ok, false);
});

winTest('blocks junctions, symlinks, hard links, and a directory replaced after enumeration', async (t) => {
  const { root, path, outside, registry } = await workspace(t);
  await fs.writeFile(join(outside, 'outside.txt'), 'outside fixture');
  await fs.mkdir(join(path, 'swap'));
  await fs.symlink(outside, join(path, 'junction'), 'junction');
  await fs.link(join(outside, 'outside.txt'), join(path, 'hardlink.txt'));
  try { await fs.symlink(join(outside, 'outside.txt'), join(path, 'symbolic.txt'), 'file'); }
  catch (error) {
    if (error.code !== 'EPERM') throw error;
    t.diagnostic('This Windows account cannot create a file symlink; junction coverage remains active.');
  }
  const listed = await args('list_directory', {}, registry);
  assert.equal(listed.data.entries.some((entry) => entry.path === 'junction' || entry.path === 'symbolic.txt'), false);
  assert.equal((await args('read_file', { path: 'junction/outside.txt' }, registry)).ok, false);
  assert.equal((await args('read_file', { path: 'hardlink.txt' }, registry)).ok, false);
  assert.equal((await args('read_file', { path: 'symbolic.txt' }, registry)).ok, false);
  for (const entry of ['../outside.txt', 'junction/outside.txt', 'hardlink.txt', 'symbolic.txt']) {
    let exposed = false;
    await assert.rejects(root.withEntryPath(entry, false, signal, () => { exposed = true; }));
    assert.equal(exposed, false);
  }
  await assert.rejects(WorkspaceRoot.open(join(path, 'junction'), signal));
  await fs.rename(join(path, 'swap'), join(path, 'moved'));
  await fs.symlink(outside, join(path, 'swap'), 'junction');
  assert.equal((await args('read_file', { path: 'swap/outside.txt' }, registry)).ok, false);
  await assert.rejects(fs.rename(path, path + '-renamed')); // The open Workspace directory is pinned.
});

winTest('enforces argument, size, search depth, result and abort limits', async (t) => {
  const { path, registry } = await workspace(t);
  await fs.writeFile(join(path, 'large.txt'), Buffer.alloc(workspaceLimits.fileBytes + 1, 65));
  assert.match((await args('read_file', { path: 'large.txt' }, registry)).error, /limit/);
  const long = join(path, ...Array.from({ length: workspaceLimits.depth + 1 }, (_, index) => 'd' + index));
  await fs.mkdir(long, { recursive: true });
  await fs.writeFile(join(long, 'too-deep.txt'), 'marker');
  assert.deepEqual((await args('search_files', { query: 'too-deep' }, registry)).data.entries, []);
  const rows = await args('list_directory', { limit: 1 }, registry);
  assert.equal(rows.data.entries.length, 1);
  assert.equal(rows.data.truncated, true);
  await fs.writeFile(join(path, 'literal-false.txt'), 'first\nfalse');
  const read = await registry.execute('read_file', JSON.stringify('{"path":"literal-false.txt","start_line":"2"}'), signal);
  assert.deepEqual(read.data.lines, [{ line: 2, text: 'false' }]);
  assert.equal((await args('list_directory', { max_results: '1' }, registry)).data.entries.length, 1);
  const found = await args('search_files', { pattern: 'literal-false', maxResults: 1 }, registry);
  assert.deepEqual(found.data.entries, [{ path: 'literal-false.txt' }]);
  const match = await args('search_text', { query: false }, registry);
  assert.ok(match.data.entries.some(({ path, line }) => path === 'literal-false.txt' && line === 2));
  for (const [name, input] of [['read_file', {}], ['list_directory', { limit: workspaceLimits.results + 1 }],
    ['search_text', { query: [] }], ['list_directory', { extra: true }], ['search_files', { extension: '../ts' }],
    ['search_files', { query: 'a', pattern: 'b' }], ['read_file', { path: { value: 'literal-false.txt' } }],
    ['read_file', { path: '../literal-false.txt', start_line: '2', limit: '1' }],
    ...[0, workspaceLimits.fileLines + 1, '1.5', '1e2', true].map((limit) => ['read_file', { path: 'literal-false.txt', limit }]),
    ['read_file', { path: 'literal-false.txt', limit: 1, endLine: 2 }]]) {
    assert.equal((await args(name, input, registry)).ok, false);
  }
  assert.equal((await registry.execute('read_file', '{', signal)).ok, false);
  assert.deepEqual(await args('unknown_tool', {}, registry), { ok: false, error: 'Unknown Workspace tool.' });
  await assert.rejects(registry.execute('list_directory', '{}', AbortSignal.abort()), { name: 'AbortError' });
});

winTest('Explorer lazily lists a directory and previews numbered text lines using the Workspace guard', async (t) => {
  const { root, path } = await workspace(t);
  await fs.mkdir(join(path, 'src'));
  await fs.writeFile(join(path, 'src', 'index.ts'), 'one\ntwo');
  const current = () => path;
  assert.deepEqual((await browseWorkspace(current, 'directory', '.')).entries, [{ path: 'src', type: 'directory' }]);
  assert.deepEqual((await browseWorkspace(current, 'directory', 'src')).entries, [{ path: 'src/index.ts', type: 'file' }]);
  assert.deepEqual((await browseWorkspace(current, 'file', 'src/index.ts', 2)).lines, [{ line: 2, text: 'two' }]);
  const resolved = [];
  await root.withEntryPath('src', true, signal, (entry) => resolved.push(entry));
  await root.withEntryPath('src/index.ts', false, signal, (entry) => resolved.push(entry));
  assert.deepEqual(resolved, [join(path, 'src'), join(path, 'src', 'index.ts')]);
  await assert.rejects(browseWorkspace(current, 'file', '../outside.txt', 1), /Workspace/);
  await assert.rejects(browseWorkspace(() => null, 'directory', '.'), /Open a Workspace/);
});

winTest('Explorer refresh finds new entries, enforces the directory cap, and handles unavailable previews', async (t) => {
  const { path } = await workspace(t);
  const current = () => path;
  assert.deepEqual((await browseWorkspace(current, 'directory', '.')).entries, []);
  await fs.writeFile(join(path, 'new.txt'), 'новая строка');
  await fs.writeFile(join(path, 'image.png'), Buffer.from([0, 1, 2]));
  assert.ok((await browseWorkspace(current, 'directory', '.')).entries.some((entry) => entry.path === 'new.txt'));
  await assert.rejects(browseWorkspace(current, 'file', 'image.png', 1), /text|blocked/i);
  await fs.unlink(join(path, 'new.txt'));
  await assert.rejects(browseWorkspace(current, 'file', 'new.txt', 1), /unavailable|blocked/i);
  await Promise.all(Array.from({ length: workspaceLimits.results + 2 }, (_, index) => fs.writeFile(join(path, `page-${index}.txt`), 'text')));
  const page = await browseWorkspace(current, 'directory', '.');
  assert.equal(page.entries.length, workspaceLimits.results);
  assert.equal(page.truncated, true);
});

winTest('Workspace reads enforce the selected cumulative byte limit with separate per-file guards', async (t) => {
  const { root, path } = await workspace(t);
  await fs.writeFile(join(path, 'a.txt'), 'a'.repeat(60 * 1024));
  await fs.writeFile(join(path, 'b.txt'), 'b'.repeat(40 * 1024));
  await fs.writeFile(join(path, 'large.txt'), 'c'.repeat(workspaceLimits.fileBytes + 1));
  const usage = [];
  const read = createWorkspaceReader(root, 96 * 1024, (bytes) => usage.push(bytes));
  const tools = createWorkspaceTools(root, read);
  assert.equal((await tools.execute('read_file', '{"path":"a.txt"}', signal)).ok, true);
  assert.match((await tools.execute('read_file', '{"path":"large.txt"}', signal)).error, /limit/);
  assert.equal((await tools.execute('read_file', '{"path":"b.txt"}', signal)).code, 'file_read_limit');
  assert.deepEqual(usage, [60 * 1024]);
  await assert.rejects(read('b.txt', 24 * 1024, signal), (error) => error.code !== 'file_read_limit');
  assert.deepEqual(usage, [60 * 1024]);
});

winTest('applies a staged creation and guarded replacement and can undo both', async (t) => {
  const { root, path } = await workspace(t);
  await fs.writeFile(join(path, 'old.txt'), 'before');
  await root.assertMissing('new.txt', signal);
  const edits = [
    { path: 'old.txt', expected: Buffer.from('before'), replacement: Buffer.from('ok') },
    { path: 'new.txt', expected: null, replacement: Buffer.from('created') },
  ];
  await root.updateFiles(edits, signal);
  assert.equal(await fs.readFile(join(path, 'old.txt'), 'utf8'), 'ok');
  assert.equal(await fs.readFile(join(path, 'new.txt'), 'utf8'), 'created');
  await root.updateFiles(edits.map(({ path, expected, replacement }) =>
    ({ path, expected: replacement, replacement: expected })), signal);
  assert.equal(await fs.readFile(join(path, 'old.txt'), 'utf8'), 'before');
  await assert.rejects(fs.stat(join(path, 'new.txt')), { code: 'ENOENT' });
});

winTest('refuses stale content, blocks replaced directories, and rolls back an earlier write after a create collision', async (t) => {
  const { root, path, outside } = await workspace(t);
  await fs.writeFile(join(path, 'file.txt'), 'latest');
  await fs.writeFile(join(path, 'earlier.txt'), 'earlier');
  await assert.rejects(root.updateFiles([
    { path: 'file.txt', expected: Buffer.from('older'), replacement: Buffer.from('modified') },
  ], signal), /changed since the preview/);
  await fs.symlink(outside, join(path, 'redirect'), 'junction');
  await assert.rejects(root.updateFiles([
    { path: 'redirect/no.txt', expected: null, replacement: Buffer.from('outside') },
  ], signal), /Workspace/);
  await assert.rejects(root.updateFiles([
    { path: 'earlier.txt', expected: Buffer.from('earlier'), replacement: Buffer.from('changed') },
    { path: 'file.txt', expected: null, replacement: Buffer.from('collision') },
  ], signal), /destination may have changed/);
  assert.equal(await fs.readFile(join(path, 'file.txt'), 'utf8'), 'latest');
  assert.equal(await fs.readFile(join(path, 'earlier.txt'), 'utf8'), 'earlier');
  assert.deepEqual(await fs.readdir(outside), []);
  assert.ok(!(await fs.readdir(path)).some(name => name.startsWith('bava-stage-')));
});

winTest('creates nested missing directories safely during staged file creation', async (t) => {
  const { root, path } = await workspace(t);
  await root.assertMissing('backend/app/main.py', signal);
  await root.updateFiles([{ path: 'backend/app/main.py', expected: null, replacement: Buffer.from('print("ok")\n') }], signal);
  assert.equal(await fs.readFile(join(path, 'backend', 'app', 'main.py'), 'utf8'), 'print("ok")\n');
  assert.equal((await root.read('backend/app/main.py', 1024, signal)).toString('utf8'), 'print("ok")\n');
});

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { prepareChanges, contentHash } = require('../dist/backend/agent/coding/change-proposals.cjs');
const { ApprovalManager } = require('../dist/backend/agent/security/approval-manager.cjs');
const { ToolRegistry } = require('../dist/backend/agent/core/tool-registry.cjs');
const { approvalDetails } = require('../dist/backend/approval/approval-history.cjs');

const signal = new AbortController().signal;
const propose = (changes, root) => prepareChanges(JSON.stringify({ description: 'Fix sample', changes }), root, signal);

test('approval history keeps useful labels but omits script arguments and sensitive diff lines', () => {
  const command = { kind: 'command', program: 'C:\\Python\\python.exe', cwd: 'D:\\workspace', workspace: 'D:\\workspace',
    description: 'ignored', environment: 'venv', args: ['-E', '-s', '-X', 'utf8', '--', 'D:\\workspace\\main.py', 'fixture-unlabelled-input'] };
  const script = approvalDetails(command);
  assert.equal(script.title, 'python main.py');
  assert.doesNotMatch(JSON.stringify(script), /fixture-unlabelled-input/);
  const diagnostic = approvalDetails({ ...command, args: ['-m', 'pip', '--cache-dir', 'D:\\cache', '--isolated', 'show', 'fastapi'] });
  assert.equal(diagnostic.title, 'python -m pip show fastapi');
  const changes = approvalDetails({ kind: 'changes', files: [{ path:'src/main.py', operation:'replace', diff: [
    { kind:'added', text:'token = "hidden-example"' }, { kind:'same', text:'return 42' },
  ] }] });
  assert.equal(changes.title, 'Edit src/main.py');
  assert.doesNotMatch(JSON.stringify(changes), /hidden-example/);
  assert.equal(changes.files[0].diff[1].text, 'return 42');
});

test('builds an exact review for replacement and creation without modifying original state', async () => {
  const disk = new Map([['a.ts', '\ufeffconst result = 0;\r\n']]);
  const root = {
    async read(path) { return Buffer.from(disk.get(path)); },
    async assertMissing(path) { assert.equal(disk.has(path), false); },
  };
  const plan = await propose([
    { operation: 'replace_fragment', path: 'a.ts', oldText: 'result = 0', newText: 'result = 1' },
    { operation: 'create', path: 'new.ts', content: 'export {}' },
  ], root);
  assert.equal(plan.edits[0].originalHash, contentHash(disk.get('a.ts')));
  assert.equal(plan.edits[0].after, '\ufeffconst result = 1;\r\n');
  assert.equal(plan.files[0].diff[0].kind, 'removed');
  assert.equal(plan.files[0].diff[1].kind, 'added');
  assert.equal(plan.files[1].operation, 'create');
  assert.equal(disk.size, 1);
  await assert.rejects(propose([{ operation: 'create', path: '../out.ts', content: 'x' }], root), /Workspace/);
  await assert.rejects(propose([{ operation: 'replace_fragment', path: 'a.ts', oldText: 'missing', newText: 'x' }], root), /exactly once/);
  await assert.rejects(propose([{ operation: 'create', path: 'src.ts', content: 'password=' + 'example-test-credential' }], root), /credentials/);
});

test('approval is bound to one review, requires confirmation, and rejects replay', async () => {
  let shown;
  const manager = new ApprovalManager((review) => { shown = review; });
  const data = { kind: 'changes', workspace: 'D:\\fixture', description: 'sample', files: [] };
  const decision = manager.request(data, signal);
  const review = shown;
  await assert.rejects(manager.decide(review.id, 'invalid', true, async () => true), /expired/);
  await manager.decide(review.id, review.fingerprint, true, async () => false);
  assert.equal(shown, review);
  await manager.decide(review.id, review.fingerprint, true, async () => true);
  assert.equal(await decision, true);
  assert.equal(shown, null);
  await assert.rejects(manager.decide(review.id, review.fingerprint, true, async () => true), /expired/);
  const rejected = manager.request(data, signal);
  await manager.decide(shown.id, shown.fingerprint, false, async () => assert.fail('Reject cannot confirm'));
  assert.equal(await rejected, false);
});

test('Stop invalidates a review even if its native confirmation eventually returns Approve', async () => {
  let shown;
  let confirm;
  const manager = new ApprovalManager((review) => { shown = review; });
  const controller = new AbortController();
  const decision = manager.request({ kind: 'changes', workspace: 'D:\\fixture', description: 'sample', files: [] }, controller.signal);
  const caught = assert.rejects(decision, { name: 'AbortError' });
  const inFlight = manager.decide(shown.id, shown.fingerprint, true, () => new Promise(resolve => { confirm = resolve; }));
  controller.abort();
  confirm(true);
  await Promise.all([inFlight, caught]);
  assert.equal(shown, null);
});

test('approval binds each tool call to a cloned operation and records its terminal decision once', async () => {
  let shown;
  const decisions = [];
  const manager = new ApprovalManager((review, outcome) => { shown = review; if (outcome) decisions.push(outcome); });
  const registry = new ToolRegistry();
  const operation = { kind: 'command', workspace: 'D:\\fixture', cwd: 'D:\\fixture', program: 'python.exe',
    args: ['--version'], timeoutMs: 45000, projectCode: false, description: 'Read Python version' };
  registry.register({
    definition: { type: 'function', function: { name: 'command_fixture', description: 'fixture', parameters: {} } },
    execute: (_raw, signal) => manager.request(operation, signal),
  });
  const first = registry.execute('command_fixture', '{}', signal, undefined, 'fixture-one');
  const review = shown;
  assert.equal(review.toolCallId, 'fixture-one');
  operation.args[0] = 'different';
  review.args.push('tampered');
  await assert.rejects(manager.choose(review.id, 'forged', 'once', () => true), /expired/);
  await assert.rejects(manager.choose(review.id, review.fingerprint, 'session', () => true), /unavailable/);
  await manager.choose(review.id, review.fingerprint, 'once', (sealed) => {
    assert.deepEqual(sealed.args, ['--version']);
    return true;
  });
  assert.equal((await first).data, true);
  const second = registry.execute('command_fixture', '{}', signal, undefined, 'fixture-two');
  assert.notEqual(shown.id, review.id);
  assert.equal(shown.toolCallId, 'fixture-two');
  await assert.rejects(manager.choose(review.id, review.fingerprint, 'once', () => true), /expired/);
  manager.cancel();
  assert.equal((await second).ok, false);
  assert.deepEqual(decisions, ['once', 'cancelled']);
});

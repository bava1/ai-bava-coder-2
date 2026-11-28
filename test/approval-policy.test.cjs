const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ApprovalManager } = require('../dist/backend/agent/security/approval-manager.cjs');
const { ApprovalPolicyManager, defaultApprovalSettings, parseApprovalSettings } = require('../dist/backend/agent/security/approval-policy.cjs');

const workspace = 'D:\\mock-workspace';
const identity = 'workspace-identity';
const changes = (...operations) => ({
  kind: 'changes', workspace, description: 'A fixture',
  files: operations.map((operation) => ({ operation, path: operation + '.txt', originalHash: null, diff: [] })),
});
const tests = { kind: 'test', workspace, description: 'Fixture tests', program: 'node.exe', args: ['--test'], timeoutMs: 45_000 };
const undo = { ...changes('remove'), kind: 'undo' };
const preferences = (mode, automatic = {}) => ({
  mode, automatic: { ...defaultApprovalSettings().automatic, ...automatic },
});

function setup(settings) {
  let pending;
  let current = workspace;
  const approval = new ApprovalManager((review) => { pending = review; });
  const policy = new ApprovalPolicyManager(settings);
  const signal = new AbortController().signal;
  const decide = (decision) => approval.choose(pending.id, pending.fingerprint, decision, () => true);
  return { policy, approval, signal, decide, review: () => pending,
    begin: () => policy.begin(workspace, () => current, approval),
    select: (path) => { current = path; policy.revoke(); },
    async activate(next) {
      const ready = policy.prepare(next, current, identity, approval, signal);
      assert.equal(pending.kind, 'policy');
      await decide('once');
      (await ready).apply(current);
    },
  };
}

test('Manual is the default; distinct writes, tests and Undo require one decision each', async () => {
  const h = setup();
  const authorize = h.begin();
  assert.equal(h.policy.status(workspace).effective, 'manual');
  for (const operation of [changes('create', 'replace'), tests, undo]) {
    const result = authorize(operation, h.signal, identity);
    const review = h.review();
    assert.equal(review.kind, operation.kind);
    assert.equal(review.allowSession, false);
    await assert.rejects(h.decide('session'), /unavailable/);
    await h.decide('once');
    const approval = await result;
    approval.verify();
    assert.throws(() => approval.verify(), /already used/);
    await assert.rejects(h.approval.choose(review.id, review.fingerprint, 'once', () => true), /expired/);
  }
});

test('Workspace script runs require individual approval in manual/session/auto and auto-approve in Full Access', async () => {
  const command = { ...tests, kind: 'command', cwd: workspace, args: ['script.cjs'], projectCode: true };
  for (const mode of ['manual', 'session', 'auto']) {
    const settings = preferences(mode, { tests: true });
    const h = setup(settings);
    if (mode === 'auto') await h.activate(settings);
    const authorize = h.begin();
    const first = authorize(command, h.signal, identity);
    assert.equal(h.review().kind, 'command');
    await assert.rejects(h.decide('session'), /unavailable/);
    await h.decide('once');
    const receipt = await first;
    receipt.verify();
    assert.throws(() => receipt.verify(), /already used/);
    const next = authorize(command, h.signal, identity);
    assert.equal(h.review().kind, 'command');
    await h.decide('reject');
    assert.equal(await next, null);
  }
  const autoCmd = preferences('auto', { commands: true });
  const ah = setup(autoCmd);
  await ah.activate(autoCmd);
  const autoReceipt = await ah.begin()(command, ah.signal, identity);
  assert.equal(autoReceipt.method, 'Automatically approved');
  autoReceipt.verify();
  const full = preferences('full');
  const h = setup(full);
  await h.activate(full);
  const receipt = await h.begin()(command, h.signal, identity);
  assert.equal(receipt.method, 'Full Access');
  receipt.verify();
});

test('Session grants specific categories in the current Workspace and revoke invalidates unused receipts', async () => {
  const h = setup(preferences('session'));
  const authorize = h.begin();
  const first = authorize(changes('create'), h.signal, identity);
  await h.decide('once');
  assert.equal((await first).method, 'Manually approved');
  assert.deepEqual(h.policy.status(workspace).granted, []);
  const third = authorize(changes('create'), h.signal, identity);
  await h.decide('session');
  assert.equal((await third).method, 'Session approved');
  const fourth = await h.begin()(changes('create'), h.signal, identity);
  h.policy.revoke();
  assert.throws(() => fourth.verify(), /expired/);
  const later = authorize(tests, h.signal, identity);
  assert.equal(h.review().allowSession, false);
  await h.decide('reject');
  assert.equal(await later, null);
  assert.deepEqual(h.policy.status(workspace).granted, []);
});

test('Auto requires trusted activation and checks all categories in a mixed batch', async () => {
  const next = preferences('auto', { create: true, tests: true });
  const h = setup(next);
  assert.equal(h.policy.status(workspace).effective, 'manual');
  await h.activate(next);
  const authorize = h.begin();
  assert.equal(h.policy.status(workspace).effective, 'auto');
  for (const operation of [changes('create'), tests]) {
    assert.equal((await authorize(operation, h.signal, identity)).method, 'Automatically approved');
    assert.equal(h.review(), null);
  }
  for (const operation of [changes('create', 'replace'), undo]) {
    const pending = authorize(operation, h.signal, identity);
    assert.ok(h.review());
    await h.decide('reject');
    assert.equal(await pending, null);
  }
});

test('Full Access activates only after approval and never grants to an earlier run, a replaced root or a restarted app', async () => {
  const next = preferences('full');
  const h = setup();
  const before = h.begin();
  await h.activate(next);
  const old = before(tests, h.signal, identity);
  await h.decide('reject');
  assert.equal(await old, null);
  for (const operation of [changes('create', 'replace'), tests, undo]) {
    assert.equal((await h.begin()(operation, h.signal, identity)).method, 'Full Access');
  }
  const stale = h.begin()(tests, h.signal, 'replacement-directory');
  await h.decide('reject');
  assert.equal(await stale, null);
  assert.equal(h.policy.status(workspace).effective, 'manual');
  await h.activate(next);
  h.select('D:\\other-workspace');
  assert.equal(h.policy.status('D:\\other-workspace').effective, 'manual');
  assert.equal(new ApprovalPolicyManager(next).status(workspace).effective, 'manual');
});

test('cancelled or revoked activation cannot enable privileges; defaults clear an active policy', async () => {
  const h = setup();
  const next = preferences('full');
  let request = h.policy.prepare(next, workspace, identity, h.approval, h.signal);
  const declined = assert.rejects(request, /declined/);
  await h.decide('reject');
  await declined;
  assert.equal(h.policy.status(workspace).effective, 'manual');
  request = h.policy.prepare(next, workspace, identity, h.approval, h.signal);
  await h.decide('once');
  h.policy.revoke();
  (await request).apply(workspace);
  assert.equal(h.policy.status(workspace).effective, 'manual');
  await h.activate(next);
  (await h.policy.prepare(defaultApprovalSettings(), workspace, identity, h.approval, h.signal)).apply(workspace);
  assert.equal(h.policy.status(workspace).preferred.mode, 'manual');
  assert.throws(() => parseApprovalSettings({ mode: 'full', automatic: { create: 'true' } }), /invalid automatic/i);
});

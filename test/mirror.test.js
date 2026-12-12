// test/mirror.test.js — ProcessTree events, UI projection revisions, and graceful shutdown
const test = require('node:test');
const assert = require('node:assert/strict');
const { accept } = require('../frame/ui-mirroring');
const { serve, shutdown } = require('../assembly');
const { buildTestSystem } = require('./fakes');
const CHECKS = require('../checks/vocabulary');

const VOCABULARIES = [CHECKS];
const KNOWN_TYPES = new Set([
  'App',
  ...VOCABULARIES.flatMap(v => Object.values(v.NODE_TYPES)),
]);

test('event history has no unknown statuses, no unknown node types, and no unfinished work nodes', async () => {
  const { system, clock, ctx } = buildTestSystem();
  try {
    const c = await system.actions['Checks.create'].call({
      name: 'DB Vacuum',
      periodMs: 60_000,
      graceMs: 10_000,
      recipientId: 'dba',
    }, ctx);
    await system.actions['Checks.ping'].call({ id: c.receipt.id, version: 1 }, ctx);
    clock.advance(75_000);
    await system.actions['Checks.tick'].call({}, ctx);
    await system.actions['Checks.ping'].call({ id: c.receipt.id }, ctx);

    const snap = system.tree.getSnapshot();
    for (const ev of snap.eventsHistory) {
      assert.ok(KNOWN_TYPES.has(ev.node.nodeType), `unknown nodeType: ${ev.node.nodeType}`);
      const cls = system.tree.classify(ev.node.status, ev.node.namespace);
      assert.notEqual(cls, 'unknown', `unknown status: ${ev.node.status}`);
    }
    for (const node of Object.values(snap.nodesById)) {
      if (node.kind === 'work') {
        const cls = system.tree.classify(node.status, node.namespace);
        assert.ok(['completed', 'failed', 'cancelled'].includes(cls), `unfinished work node: ${node.nodeId}`);
      }
    }
  } finally {
    await shutdown(system);
  }
});

test('projection revisions are contiguous; accept distinguishes skip, apply, and revision gap', async () => {
  const { system, ctx } = buildTestSystem();
  const seen = [];
  const off = system.checksMirror.subscribe(msg => seen.push(msg));
  try {
    const c = await system.actions['Checks.create'].call({
      name: 'Billing sync',
      periodMs: 30_000,
      graceMs: 5_000,
      recipientId: 'ops',
    }, ctx);
    await system.actions['Checks.ping'].call({ id: c.receipt.id, version: 1 }, ctx);
    assert.ok(seen.length >= 2);
    for (let i = 1; i < seen.length; i += 1) {
      assert.equal(seen[i].sync.prevRevision, seen[i - 1].sync.revision);
    }
    const snap = system.checksMirror.getSnapshot();
    const r0 = accept(snap, undefined);
    assert.equal(r0.apply, true);
    assert.equal(accept(seen[0], r0.lastRevision).skip, 'already_in_snapshot');
    assert.equal(accept({ sync: { kind: 'live', revision: r0.lastRevision + 5, prevRevision: r0.lastRevision + 4 } }, r0.lastRevision).resync, 'revision_gap');
  } finally {
    off();
    await shutdown(system);
  }
});

test('shutdown closes intake and stops the HTTP server', async () => {
  const { system, ctx } = buildTestSystem();
  await serve(system);
  const addr = system.webServer.address();
  const health = await fetch(`${addr}/healthz`).then(r => r.json());
  assert.equal(health.ok, true);
  await shutdown(system);
  const deniedAfter = await system.actions['Checks.create'].call({
    name: 'After shutdown',
    periodMs: 10_000,
    graceMs: 5_000,
    recipientId: 'ops',
  }, ctx);
  assert.equal(deniedAfter.ok, false);
  assert.equal(deniedAfter.code, 'denied');
});

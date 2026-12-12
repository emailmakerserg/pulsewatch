// test/pulsewatch.test.js — domain tests for PulseWatch core and notification pipeline
const test = require('node:test');
const assert = require('node:assert/strict');
const { memoryStore } = require('../world/store-memory');
const { assemble, boot, serve, shutdown } = require('../assembly');
const { fakeClock, scriptedChance, recordingNotifier, OPERATOR, buildTestSystem } = require('./fakes');

test('lifecycle: new → up → grace → down → up with down and recovery alerts', async () => {
  const { system, clock, notifier, ctx } = buildTestSystem();
  try {
    const created = await system.actions['Checks.create'].call({
      name: 'Nightly DB backup',
      periodMs: 60_000,
      graceMs: 10_000,
      recipientId: 'ops',
      tags: 'db prod',
    }, ctx);
    assert.equal(created.ok, true);
    assert.equal(created.receipt.state, 'new');
    const id = created.receipt.id;

    // Ping → up
    const p1 = await system.actions['Checks.ping'].call({ id }, ctx);
    assert.equal(p1.ok, true);
    assert.equal(p1.receipt.state, 'up');
    assert.equal(notifier.sent.length, 0);

    // Within periodMs → stays up
    clock.advance(50_000);
    const t1 = await system.actions['Checks.tick'].call({}, ctx);
    assert.equal(t1.receipt.transitions.length, 0);

    // Past periodMs, within graceMs → grace (no alert yet)
    clock.advance(15_000); // total +65s
    const t2 = await system.actions['Checks.tick'].call({}, ctx);
    assert.equal(t2.receipt.transitions.length, 1);
    assert.equal(t2.receipt.transitions[0].to, 'grace');
    assert.equal(notifier.sent.length, 0);

    // Past periodMs + graceMs → down + alert
    clock.advance(10_000); // total +75s
    const t3 = await system.actions['Checks.tick'].call({}, ctx);
    assert.equal(t3.receipt.transitions.length, 1);
    assert.equal(t3.receipt.transitions[0].to, 'down');
    assert.equal(notifier.sent.length, 1);
    assert.equal(notifier.sent[0].eventType, 'down');
    assert.equal(notifier.sent[0].checkId, id);

    // Recovery down → up + recovery alert
    clock.advance(5_000);
    const p2 = await system.actions['Checks.ping'].call({ id }, ctx);
    assert.equal(p2.receipt.state, 'up');
    assert.equal(notifier.sent.length, 2);
    assert.equal(notifier.sent[1].eventType, 'up');
  } finally {
    await shutdown(system);
  }
});

test('/start + /fail: execution duration tracking, explicit failure, and started → down timeout', async () => {
  const { system, clock, notifier, ctx } = buildTestSystem();
  try {
    const { receipt: { id } } = await system.actions['Checks.create'].call({
      name: 'ETL job',
      periodMs: 60_000,
      graceMs: 10_000,
      recipientId: 'data-team',
    }, ctx);

    // /start → started → /ok after 3.5s → up with lastDurationMs = 3500
    const s1 = await system.actions['Checks.ping'].call({ id, kind: 'start' }, ctx);
    assert.equal(s1.receipt.state, 'started');
    clock.advance(3_500);
    const ok1 = await system.actions['Checks.ping'].call({ id, kind: 'ok' }, ctx);
    assert.equal(ok1.receipt.state, 'up');
    assert.equal(ok1.receipt.lastDurationMs, 3_500);
    assert.equal(notifier.sent.length, 0);

    // /start → /fail after 1.2s → down + alert + lastDurationMs = 1200
    await system.actions['Checks.ping'].call({ id, kind: 'start' }, ctx);
    clock.advance(1_200);
    const fail1 = await system.actions['Checks.ping'].call({ id, kind: 'fail' }, ctx);
    assert.equal(fail1.receipt.state, 'down');
    assert.equal(fail1.receipt.lastDurationMs, 1_200);
    assert.equal(notifier.sent.length, 1);
    assert.equal(notifier.sent[0].eventType, 'down');

    // Recovery and hung /start → exceeds graceMs → down
    clock.advance(15 * 60_000); // outside mergeWindowMs
    await system.actions['Checks.ping'].call({ id, kind: 'ok' }, ctx);
    await system.actions['Checks.ping'].call({ id, kind: 'start' }, ctx);
    clock.advance(12_000); // > graceMs (10s)
    const ticked = await system.actions['Checks.tick'].call({}, ctx);
    assert.equal(ticked.receipt.transitions[0].to, 'down');
    assert.equal(ticked.receipt.transitions[0].arc, 'tick_started_to_down');
  } finally {
    await shutdown(system);
  }
});

test('pause / resume: pause shields from tick; resume restores new or up with a fresh deadline', async () => {
  const { system, clock, ctx } = buildTestSystem();
  try {
    const c1 = (await system.actions['Checks.create'].call({
      name: 'Never pinged',
      periodMs: 10_000,
      graceMs: 5_000,
      recipientId: 'ops',
    }, ctx)).receipt.id;

    await system.actions['Checks.pause'].call({ id: c1 }, ctx);
    assert.equal((await system.actions['Checks.inspect'].call({ id: c1 }, ctx)).receipt.check.state, 'paused');
    const r1 = await system.actions['Checks.resume'].call({ id: c1 }, ctx);
    assert.equal(r1.receipt.state, 'new');

    const c2 = (await system.actions['Checks.create'].call({
      name: 'Active job',
      periodMs: 10_000,
      graceMs: 5_000,
      recipientId: 'ops',
    }, ctx)).receipt.id;

    await system.actions['Checks.ping'].call({ id: c2 }, ctx);
    await system.actions['Checks.pause'].call({ id: c2 }, ctx);

    // Even after an hour paused, tick does not mark the check down
    clock.advance(3_600_000);
    const tPaused = await system.actions['Checks.tick'].call({}, ctx);
    assert.equal(tPaused.receipt.transitions.length, 0);

    // After resume, check returns to up with fresh lastPingAtMs and does not immediately expire
    const r2 = await system.actions['Checks.resume'].call({ id: c2 }, ctx);
    assert.equal(r2.receipt.state, 'up');
    const tAfterResume = await system.actions['Checks.tick'].call({}, ctx);
    assert.equal(tAfterResume.receipt.transitions.length, 0);
  } finally {
    await shutdown(system);
  }
});

test('OutboundAttentionFilter: deduplication, daily budget, and recipient delegation (actingFor)', async () => {
  const { system, clock, notifier, ctx } = buildTestSystem({
    actingFor: recipientId => (recipientId === 'alice' ? 'bob' : recipientId),
    declaration: {
      alertDailyLimit: 2,
      alertMergeWindowMs: 10 * 60_000,
    },
  });
  try {
    const c1 = (await system.actions['Checks.create'].call({
      name: 'Flapping check',
      periodMs: 10_000,
      graceMs: 5_000,
      recipientId: 'alice',
    }, ctx)).receipt.id;

    // 1. Failure #1 → SENT (delegated alice → bob)
    const f1 = await system.actions['Checks.ping'].call({ id: c1, kind: 'fail' }, ctx);
    assert.equal(f1.receipt.alerts[0].filterStatus, 'SENT');
    assert.equal(f1.receipt.alerts[0].recipientId, 'bob');
    assert.equal(f1.receipt.alerts[0].onBehalfOf, 'alice');

    // 2. Quick recovery → SENT (uses 2nd slot of bob's daily budget)
    clock.advance(1_000);
    const up1 = await system.actions['Checks.ping'].call({ id: c1, kind: 'ok' }, ctx);
    assert.equal(up1.receipt.alerts[0].filterStatus, 'SENT');

    // 3. Repeated failure of the same check within mergeWindowMs → MERGED
    clock.advance(1_000);
    const f2 = await system.actions['Checks.ping'].call({ id: c1, kind: 'fail' }, ctx);
    assert.equal(f2.receipt.alerts[0].filterStatus, 'MERGED');
    assert.equal(f2.receipt.alerts[0].mergedIntoId, f1.receipt.alerts[0].id);

    // 4. Failure of another check for bob when dailyLimit=2 is exhausted → SUPPRESSED_BUDGET
    const c2 = (await system.actions['Checks.create'].call({
      name: 'Second check',
      periodMs: 10_000,
      graceMs: 5_000,
      recipientId: 'alice',
    }, ctx)).receipt.id;
    const f3 = await system.actions['Checks.ping'].call({ id: c2, kind: 'fail' }, ctx);
    assert.equal(f3.receipt.alerts[0].filterStatus, 'SUPPRESSED_BUDGET');
    assert.equal(notifier.sent.length, 2);

    // 5. Next UTC day resets budget → SENT again
    clock.advance(24 * 60 * 60_000);
    const c3 = (await system.actions['Checks.create'].call({
      name: 'Next day check',
      periodMs: 10_000,
      graceMs: 5_000,
      recipientId: 'alice',
    }, ctx)).receipt.id;
    const f4 = await system.actions['Checks.ping'].call({ id: c3, kind: 'fail' }, ctx);
    assert.equal(f4.receipt.alerts[0].filterStatus, 'SENT');
    assert.equal(notifier.sent.length, 3);
  } finally {
    await shutdown(system);
  }
});

test('ConcurrencyPool: mass outage caps concurrent dispatches to the notifier', async () => {
  const clock = fakeClock();
  let inFlight = 0;
  let maxInFlight = 0;
  let deliveredCount = 0;

  const slowNotifier = {
    async send() {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await clock.sleep(100);
      inFlight -= 1;
      deliveredCount += 1;
      return { delivered: true, messageId: `S-${deliveredCount}` };
    },
  };

  const { system, ctx } = buildTestSystem({
    clock,
    notifier: slowNotifier,
    declaration: {
      notifierConcurrency: 2,
      alertDailyLimit: 20,
    },
  });

  try {
    for (let i = 1; i <= 5; i += 1) {
      const { receipt: { id } } = await system.actions['Checks.create'].call({
        name: `Job ${i}`,
        periodMs: 10_000,
        graceMs: 5_000,
        recipientId: `team-${i}`,
      }, ctx);
      await system.actions['Checks.ping'].call({ id }, ctx);
    }

    clock.advance(20_000);
    const tickPromise = system.actions['Checks.tick'].call({}, ctx);
    await clock.runUntil(() => deliveredCount === 5, 'delivery of all 5 alerts');
    const ticked = await tickPromise;

    assert.equal(ticked.ok, true);
    assert.equal(ticked.receipt.transitions.length, 5);
    assert.equal(deliveredCount, 5);
    assert.equal(maxInFlight, 2, 'ConcurrencyPool must cap concurrency at notifierConcurrency=2');
  } finally {
    await shutdown(system);
  }
});

test('RetryableOutboxQueue + restore() + Checks.retryAlert: channel failure → queued → restart → retry succeeds', async () => {
  const store = memoryStore();
  const clock = fakeClock();
  const notifier = recordingNotifier({ fail: true, failReason: 'SMTP 503' });
  const ctx = { actor: OPERATOR };

  const makeSys = () => serve(boot(assemble({ clock, chance: scriptedChance(), store, notifier }, { port: 0 })));

  // Session 1: channel fails → alert is queued in outbox and persisted in store
  const s1 = await makeSys();
  let queueId;
  try {
    const { receipt: { id } } = await s1.actions['Checks.create'].call({
      name: 'Payment webhook',
      periodMs: 10_000,
      graceMs: 5_000,
      recipientId: 'billing',
    }, ctx);
    const failed = await s1.actions['Checks.ping'].call({ id, kind: 'fail' }, ctx);
    assert.equal(failed.receipt.alerts[0].delivery.kind, 'Queued');
    queueId = failed.receipt.alerts[0].delivery.queueId;
    assert.equal(s1.checks.outbox.explain().pending, 1);
    assert.equal(notifier.sent.length, 0);
  } finally {
    await shutdown(s1);
  }

  // Session 2: restart, restore() recovers both the check and the outbox queue
  notifier.setFail(false);
  const s2 = await makeSys();
  try {
    assert.equal((await s2.actions['Checks.inspect'].call({ id: 'C-1' }, ctx)).receipt.check.state, 'down');
    assert.equal(s2.checks.outbox.explain().pending, 1);

    const retried = await s2.actions['Checks.retryAlert'].call({ queueId }, ctx);
    assert.equal(retried.ok, true);
    assert.equal(retried.receipt.kind, 'Retried');
    assert.equal(s2.checks.outbox.explain().pending, 0);
    assert.equal(notifier.sent.length, 1);
    assert.equal(notifier.sent[0].checkId, 'C-1');

    // Retrying an already delivered queueId → denied
    const again = await s2.actions['Checks.retryAlert'].call({ queueId }, ctx);
    assert.equal(again.ok, false);
    assert.equal(again.code, 'denied');
  } finally {
    await shutdown(s2);
  }
});

test('background watchdog (watchdogIntervalMs) transitions expired checks to down and cleans up on shutdown()', async () => {
  const { system, clock, notifier, ctx } = buildTestSystem({
    declaration: { watchdogIntervalMs: 5_000 },
  });
  try {
    const { receipt: { id } } = await system.actions['Checks.create'].call({
      name: 'Watchdog check',
      periodMs: 10_000,
      graceMs: 5_000,
      recipientId: 'ops',
    }, ctx);
    await system.actions['Checks.ping'].call({ id }, ctx);

    await clock.runUntil(
      () => system.checks.checks.get(id).state === 'down',
      'check transition to down via background watchdog',
    );
    assert.equal(notifier.sent.length, 1);
  } finally {
    await shutdown(system);
  }
  assert.equal(clock.pending(), 0, 'no dangling watchdog timers should remain after shutdown()');
});

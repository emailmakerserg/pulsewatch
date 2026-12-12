// test/frame-primitives.test.js — unit tests for core frame primitives: ActionSpec, anySignal, acquireAll
const test = require('node:test');
const assert = require('node:assert/strict');
const { ActionSpec, routesFrom } = require('../frame/action-spec');
const { makeSignal, anySignal } = require('../frame/signal');
const { ResourcePool, acquireAll } = require('../frame/waiting');

test('ActionSpec: integer/min/max validation, digits in verb name, and internal filtering in routesFrom', async () => {
  const pub = new ActionSpec({
    name: 'Pay.cutoverV2',
    permission: 'pay.write',
    input: { amount: { required: true, type: 'number', integer: true, min: 1, max: 1000 } },
    output: ['Ok'],
    run: input => ({ kind: 'Ok', amount: input.amount }),
  });
  const priv = new ActionSpec({
    name: 'Pay.settleInternal',
    permission: 'pay.internal',
    internal: true,
    input: {},
    output: ['Ok'],
    run: () => ({ kind: 'Ok' }),
  });

  const ctx = { actor: { name: 'op', rights: ['pay.write', 'pay.internal'] } };
  assert.equal((await pub.call({ amount: 10.5 }, ctx)).code, 'bad_input');
  assert.equal((await pub.call({ amount: 0 }, ctx)).code, 'bad_input');
  assert.equal((await pub.call({ amount: 1001 }, ctx)).code, 'bad_input');
  assert.equal((await pub.call({ amount: 500 }, ctx)).ok, true);

  const routes = routesFrom([pub, priv]);
  assert.deepEqual(routes.map(r => r.passport.name), ['Pay.cutoverV2']);
});

test('anySignal: combines multiple signals and unsubscribes cleanly', () => {
  const s1 = makeSignal();
  const s2 = makeSignal();
  const both = anySignal(s1, s2);
  assert.equal(both.fired, null);
  s2.fire('pause');
  assert.equal(both.fired, 'pause');
  both.dispose();
});

test('acquireAll: acquires two pools in deterministic order without deadlock under crossed requests', async () => {
  const pools = {
    gpu: new ResourcePool({ nodeType: 'Gpu', title: 'GPU', size: 1 }),
    db: new ResourcePool({ nodeType: 'Db', title: 'DB', size: 1 }),
  };
  const sig = makeSignal();
  const done = [];
  await Promise.all([
    acquireAll(pools, ['gpu', 'db'], sig, async () => { done.push('A'); }),
    acquireAll(pools, ['db', 'gpu'], sig, async () => { done.push('B'); }),
  ]);
  assert.deepEqual(done.sort(), ['A', 'B']);
  assert.equal(pools.gpu.free, 1);
  assert.equal(pools.db.free, 1);
});

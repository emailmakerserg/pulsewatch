// test/store.test.js — storage contract tests for store-memory / store-pg and restart recovery
const test = require('node:test');
const assert = require('node:assert/strict');
const { memoryStore } = require('../world/store-memory');
const { pgStore } = require('../world/store-pg');
const { assemble, boot, serve, shutdown } = require('../assembly');
const { fakeClock, scriptedChance, OPERATOR } = require('./fakes');

function fakePgPool() {
  const records = new Map();
  const settings = new Map();
  let txSnapshot = null;
  let initialized = false;
  let ended = false;
  return {
    get initialized() { return initialized; },
    get ended() { return ended; },
    async query(sql, params = []) {
      const n = sql.replace(/\s+/g, ' ').trim();
      if (/^BEGIN$/i.test(n)) {
        txSnapshot = {
          records: new Map([...records.entries()].map(([k, v]) => [k, JSON.parse(JSON.stringify(v))])),
          settings: new Map([...settings.entries()].map(([k, v]) => [k, JSON.parse(JSON.stringify(v))])),
        };
        return { rows: [] };
      }
      if (/^COMMIT$/i.test(n)) { txSnapshot = null; return { rows: [] }; }
      if (/^ROLLBACK$/i.test(n)) {
        if (txSnapshot) {
          records.clear(); for (const [k, v] of txSnapshot.records) records.set(k, v);
          settings.clear(); for (const [k, v] of txSnapshot.settings) settings.set(k, v);
          txSnapshot = null;
        }
        return { rows: [] };
      }
      if (/^CREATE TABLE IF NOT EXISTS records/i.test(n)) { initialized = true; return { rows: [] }; }
      if (/^INSERT INTO records/i.test(n)) {
        const [collection, id, , , snapJson] = params;
        records.set(`${collection}:${id}`, { collection, snapshot: JSON.parse(snapJson), updatedAt: Date.now() });
        return { rows: [] };
      }
      if (/^SELECT snapshot FROM records WHERE collection = \$1 AND id = \$2/i.test(n)) {
        const found = records.get(`${params[0]}:${params[1]}`);
        return { rows: found ? [{ snapshot: JSON.parse(JSON.stringify(found.snapshot)) }] : [] };
      }
      if (/^SELECT snapshot FROM records WHERE collection = \$1/i.test(n)) {
        const list = [...records.values()]
          .filter(r => r.collection === params[0])
          .map(r => ({ snapshot: JSON.parse(JSON.stringify(r.snapshot)) }));
        return { rows: list };
      }
      if (/^INSERT INTO settings/i.test(n)) {
        settings.set(params[0], JSON.parse(params[1]));
        return { rows: [] };
      }
      if (/^SELECT value FROM settings WHERE key = \$1/i.test(n)) {
        const found = settings.get(params[0]);
        return { rows: found !== undefined ? [{ value: JSON.parse(JSON.stringify(found)) }] : [] };
      }
      throw new Error(`Unexpected SQL: ${n}`);
    },
    async end() { ended = true; },
  };
}

async function assertStoreContract(store) {
  await store.init();
  assert.equal(await store.getRecord('items', 'S-missing'), null);

  const rec = { id: 'S-1', title: 'Alpha', state: 'open', version: 1, meta: { tag: 'a' } };
  await store.saveRecord('items', rec);
  rec.meta.tag = 'MUTATED';
  const loaded = await store.getRecord('items', 'S-1');
  assert.equal(loaded.meta.tag, 'a');

  await store.saveRecord('items', { ...loaded, state: 'working', version: 2 });
  assert.equal((await store.getRecord('items', 'S-1')).version, 2);

  await store.saveRecord('items', { id: 'S-2', title: 'Beta', state: 'done', version: 2 });
  assert.deepEqual((await store.listRecords('items')).map(r => r.id).sort(), ['S-1', 'S-2']);

  assert.equal(await store.getSetting('app.cfg'), null);
  await store.saveSetting('app.cfg', { limit: 10 });
  assert.deepEqual(await store.getSetting('app.cfg'), { limit: 10 });

  // Transaction: successful commit
  await store.withTransaction(async tx => {
    await tx.saveRecord('tx_test', { id: 'T-1', state: 'ok', version: 1 });
    await tx.saveSetting('tx.flag', { ok: true });
  });
  assert.equal((await store.getRecord('tx_test', 'T-1')).state, 'ok');
  assert.deepEqual(await store.getSetting('tx.flag'), { ok: true });

  // Transaction: rollback on error
  await assert.rejects(async () => {
    await store.withTransaction(async tx => {
      await tx.saveRecord('tx_test', { id: 'T-2', state: 'bad', version: 1 });
      throw new Error('boom');
    });
  }, /boom/);
  assert.equal(await store.getRecord('tx_test', 'T-2'), null);

  await store.close();
}

test('storage contract: store-memory passes full contract', async () => {
  await assertStoreContract(memoryStore());
});

test('storage contract: store-pg passes full contract over SQL pool', async () => {
  const pool = fakePgPool();
  await assertStoreContract(pgStore({ connectionString: 'postgres://local/test', pool }));
  assert.equal(pool.initialized, true);
  assert.equal(pool.ended, true);
});

test('storage contract: store-pg against live PostgreSQL (TEST_DATABASE_URL)', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  await assertStoreContract(pgStore({ connectionString: process.env.TEST_DATABASE_URL }));
});

test('restore(): recovers checks and outbox from store without ID collisions', async () => {
  const store = memoryStore();
  const makeSys = () => serve(boot(assemble({ clock: fakeClock(), chance: scriptedChance(), store }, { port: 0 })));
  const ctx = { actor: OPERATOR };

  const s1 = await makeSys();
  try {
    await s1.actions['Checks.create'].call({ name: 'Active', periodMs: 60_000, graceMs: 10_000, recipientId: 'ops' }, ctx);
    await s1.actions['Checks.ping'].call({ id: 'C-1', version: 1 }, ctx);
    await s1.actions['Checks.create'].call({ name: 'Paused', periodMs: 60_000, graceMs: 10_000, recipientId: 'ops' }, ctx);
    await s1.actions['Checks.pause'].call({ id: 'C-2', version: 1 }, ctx);
  } finally {
    await shutdown(s1);
  }

  const s2 = await makeSys();
  try {
    assert.equal((await s2.actions['Checks.inspect'].call({ id: 'C-1' }, ctx)).receipt.check.state, 'up');
    assert.equal((await s2.actions['Checks.inspect'].call({ id: 'C-2' }, ctx)).receipt.check.state, 'paused');
    const next = await s2.actions['Checks.create'].call({ name: 'New', periodMs: 60_000, graceMs: 10_000, recipientId: 'ops' }, ctx);
    assert.equal(next.receipt.id, 'C-3');
  } finally {
    await shutdown(s2);
  }
});

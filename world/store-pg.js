// world/store-pg.js — PostgreSQL store adapter with transaction support (matches world/store-memory.js contract)
function makePgHandle(runner) {
  return {
    async saveRecord(collection, snapshot) {
      await runner.query(
        `INSERT INTO records (collection, id, state, version, snapshot, updated_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, NOW())
         ON CONFLICT (collection, id) DO UPDATE SET
           state = EXCLUDED.state,
           version = EXCLUDED.version,
           snapshot = EXCLUDED.snapshot,
           updated_at = NOW()`,
        [String(collection), String(snapshot.id), String(snapshot.state || ''), Number(snapshot.version) || 1, JSON.stringify(snapshot)],
      );
    },
    async getRecord(collection, id) {
      const res = await runner.query('SELECT snapshot FROM records WHERE collection = $1 AND id = $2', [String(collection), String(id)]);
      return res.rows[0]?.snapshot || null;
    },
    async listRecords(collection) {
      const res = await runner.query('SELECT snapshot FROM records WHERE collection = $1 ORDER BY updated_at DESC', [String(collection)]);
      return res.rows.map(r => r.snapshot);
    },
    async saveSetting(key, value) {
      await runner.query(
        `INSERT INTO settings (key, value, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (key) DO UPDATE SET
           value = EXCLUDED.value,
           updated_at = NOW()`,
        [String(key), JSON.stringify(value)],
      );
    },
    async getSetting(key) {
      const res = await runner.query('SELECT value FROM settings WHERE key = $1', [String(key)]);
      return res.rows[0]?.value ?? null;
    },
  };
}

function pgStore({ connectionString, pool: customPool = null }) {
  let pool = customPool;
  if (!pool) {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString });
  }
  const base = makePgHandle(pool);

  return {
    async init() {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS records (
          collection TEXT NOT NULL,
          id TEXT NOT NULL,
          state TEXT NOT NULL,
          version INTEGER NOT NULL DEFAULT 1,
          snapshot JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (collection, id)
        );
        CREATE INDEX IF NOT EXISTS idx_records_collection ON records (collection);
        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
    },
    async close() { await pool.end(); },
    ...base,
    async withTransaction(fn) {
      const client = typeof pool.connect === 'function' ? await pool.connect() : pool;
      const releasable = client !== pool && typeof client.release === 'function';
      await client.query('BEGIN');
      try {
        const result = await fn(makePgHandle(client));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        if (releasable) client.release();
      }
    },
  };
}

module.exports = { pgStore };

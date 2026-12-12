// world/store-memory.js — in-memory store with transactional rollback
function cloneCollections(src) {
  const copy = new Map();
  for (const [col, map] of src.entries()) {
    const inner = new Map();
    for (const [k, v] of map.entries()) inner.set(k, JSON.parse(JSON.stringify(v)));
    copy.set(col, inner);
  }
  return copy;
}

function makeHandle(collections, settings) {
  function bucket(collection) {
    const key = String(collection);
    if (!collections.has(key)) collections.set(key, new Map());
    return collections.get(key);
  }
  return {
    async saveRecord(collection, snapshot) {
      bucket(collection).set(String(snapshot.id), JSON.parse(JSON.stringify(snapshot)));
    },
    async getRecord(collection, id) {
      const found = bucket(collection).get(String(id));
      return found ? JSON.parse(JSON.stringify(found)) : null;
    },
    async listRecords(collection) {
      return [...bucket(collection).values()].map(r => JSON.parse(JSON.stringify(r)));
    },
    async saveSetting(key, value) {
      settings.set(String(key), JSON.parse(JSON.stringify(value)));
    },
    async getSetting(key) {
      const found = settings.get(String(key));
      return found !== undefined ? JSON.parse(JSON.stringify(found)) : null;
    },
  };
}

function memoryStore() {
  let collections = new Map();
  let settings = new Map();

  const api = {
    async init() {},
    async close() {},
    async saveRecord(collection, snapshot) { return makeHandle(collections, settings).saveRecord(collection, snapshot); },
    async getRecord(collection, id) { return makeHandle(collections, settings).getRecord(collection, id); },
    async listRecords(collection) { return makeHandle(collections, settings).listRecords(collection); },
    async saveSetting(key, value) { return makeHandle(collections, settings).saveSetting(key, value); },
    async getSetting(key) { return makeHandle(collections, settings).getSetting(key); },
    async withTransaction(fn) {
      const txCollections = cloneCollections(collections);
      const txSettings = new Map([...settings.entries()].map(([k, v]) => [k, JSON.parse(JSON.stringify(v))]));
      const result = await fn(makeHandle(txCollections, txSettings));
      collections = txCollections;
      settings = txSettings;
      return result;
    },
  };
  return api;
}

module.exports = { memoryStore };

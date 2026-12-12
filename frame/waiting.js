// frame/waiting.js — resource pooling, deadlock-free multi-acquire, and interactive prompts
class ResourcePool {                                        // bounded resource pool with cancellable waiting queue
  constructor({ nodeType, title, size }) { Object.assign(this, { nodeType, title, size, free: size, waiting: [], node: null }); }
  open(ctx) { this.node = ctx.parentNode.child({ nodeType: this.nodeType, kind: 'entity', title: this.title }); this._tell(); return this; }
  async withResource(signal, action) {                      // { granted: false } if cancelled before acquiring a slot
    if (!(await this._acquire(signal))) return { granted: false };
    try { return { granted: true, result: await action() }; } finally { this._release(); }
  }
  explain() { return { free: this.free, busy: this.size - this.free, waiting: this.waiting.length }; }
  _acquire(signal) {
    if (signal.fired) return Promise.resolve(false);
    if (this.free > 0) { this.free -= 1; this._tell(); return Promise.resolve(true); }
    return new Promise(resolve => {
      const ticket = () => { off(); resolve(true); };
      const off = signal.onFire(() => { this.waiting = this.waiting.filter(t => t !== ticket); this._tell(); resolve(false); });
      this.waiting.push(ticket);
      this._tell();
    });
  }
  _release() { const next = this.waiting.shift(); if (next) next(); else this.free += 1; this._tell(); }   // hand off directly to next waiter
  _tell() { if (this.node) this.node.syncState({ state: this.free === this.size ? 'free' : 'busy', ...this.explain() }); }
}

const RESOURCE_STATUSES = { free: 'idle', busy: 'running' };

class AnswerDesk {                                          // awaits an external answer until answered, timed out, or cancelled
  constructor() { this.open = new Map(); }
  ask(id, { clock, waitMs, signal }) {                      // → { answer } | { timedOut: true } | { stopped: reason }
    if (signal.fired) return Promise.resolve({ stopped: signal.fired });
    return new Promise(resolve => {
      const timer = clock.timerAt(clock.nowMs() + waitMs);
      const done = result => { timer.cancel(); off(); this.open.delete(id); resolve(result); };
      const off = signal.onFire(reason => done({ stopped: reason }));
      this.open.set(id, value => done({ answer: value }));
      timer.fired.then(() => { if (this.open.has(id)) done({ timedOut: true }); });
    });
  }
  answer(id, value) { const take = this.open.get(id); if (!take) return false; take(value); return true; }
  waitingIds() { return [...this.open.keys()]; }
}

async function acquireAll(poolsByName, names, signal, action) { // acquire multiple pools in deterministic lexicographic order to prevent deadlocks
  const ordered = [...new Set(names)].sort();
  const step = index => {
    if (index >= ordered.length) return Promise.resolve({ granted: true, result: action() }).then(async r => ({ granted: true, result: await r.result }));
    const pool = poolsByName[ordered[index]];
    if (!pool) throw new Error(`acquireAll: unknown pool "${ordered[index]}"`);
    return pool.withResource(signal, () => step(index + 1)).then(res => (res.granted ? res.result : { granted: false }));
  };
  return step(0);
}

module.exports = { ResourcePool, RESOURCE_STATUSES, AnswerDesk, acquireAll };

// components/C03_concurrency_pool.js — bounded concurrency pool with queue, cancellation, and optional cooldown
const ok = (kind, payload = {}) => Object.freeze({ ok: true, kind, ...payload });
const denied = (reason, meta = {}) => Object.freeze({ ok: false, kind: 'Denied', reason: String(reason), ...meta });

class ConcurrencyPool {
  constructor({ size = 2, cooldownMs = 0, clock } = {}) {
    if (!Number.isInteger(size) || size < 1) throw new Error('ConcurrencyPool: size must be integer >= 1');
    if (!clock) throw new Error('ConcurrencyPool: clock capability is required');
    this.size = size;
    this.cooldownMs = Math.max(0, cooldownMs);
    this.clock = clock;
    this.active = 0;
    this.cooling = 0;
    this.seq = 0;
    this.closed = false;
    this.queue = [];
    this.cooldownTimers = new Set();
  }

  explain() {
    return Object.freeze({
      size: this.size,
      active: this.active,
      cooling: this.cooling,
      waiting: this.queue.length,
      closed: this.closed,
    });
  }

  acquire({ signal = null, timeoutMs = null, consumerKind = 'default', consumerId = null } = {}) {
    if (this.closed) return Promise.resolve(denied('pool is closed'));
    if (signal?.fired) return Promise.resolve(denied(`cancelled before acquire: ${signal.fired}`));

    if (this.active + this.cooling < this.size) {
      return Promise.resolve(ok('Acquired', { lease: this._grantLease(consumerKind, consumerId) }));
    }

    return new Promise(resolve => {
      const entry = {
        consumerKind,
        consumerId,
        settled: false,
        timer: null,
        unsub: null,
        resolve,
      };

      const cancelWait = reason => {
        if (entry.settled) return;
        entry.settled = true;
        if (entry.timer) entry.timer.cancel();
        if (entry.unsub) entry.unsub();
        const idx = this.queue.indexOf(entry);
        if (idx !== -1) this.queue.splice(idx, 1);
        entry.resolve(denied(reason));
      };

      if (signal) {
        entry.unsub = signal.onFire(reason => cancelWait(`cancelled: ${reason}`));
      }
      if (Number.isFinite(timeoutMs) && timeoutMs >= 0) {
        entry.timer = this.clock.timerAt(this.clock.nowMs() + timeoutMs);
        entry.timer.fired.then(() => cancelWait('slot acquire timeout'));
      }

      this.queue.push(entry);
    });
  }

  async withSlot(action, opts = {}) {
    const acquired = await this.acquire(opts);
    if (!acquired.ok) return acquired;
    try {
      const value = await action(acquired.lease);
      return ok('Completed', { value, leaseId: acquired.lease.id });
    } finally {
      acquired.lease.release();
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const entry of [...this.queue]) {
      entry.settled = true;
      if (entry.timer) entry.timer.cancel();
      if (entry.unsub) entry.unsub();
      entry.resolve(denied('pool is closed'));
    }
    this.queue.length = 0;
    for (const timer of this.cooldownTimers) timer.cancel();
    this.cooldownTimers.clear();
  }

  _grantLease(consumerKind, consumerId) {
    this.active += 1;
    const id = `L-${++this.seq}`;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.active -= 1;
      if (this.cooldownMs > 0 && !this.closed) {
        this.cooling += 1;
        const timer = this.clock.timerAt(this.clock.nowMs() + this.cooldownMs);
        this.cooldownTimers.add(timer);
        timer.fired.then(() => {
          this.cooldownTimers.delete(timer);
          this.cooling -= 1;
          this._dispatchNext();
        });
      } else {
        this._dispatchNext();
      }
    };
    return Object.freeze({ id, consumerKind, consumerId, release });
  }

  _dispatchNext() {
    if (this.closed) return;
    while (this.active + this.cooling < this.size && this.queue.length > 0) {
      const entry = this.queue.shift();
      if (entry.settled) continue;
      entry.settled = true;
      if (entry.timer) entry.timer.cancel();
      if (entry.unsub) entry.unsub();
      entry.resolve(ok('Acquired', { lease: this._grantLease(entry.consumerKind, entry.consumerId) }));
    }
  }
}

module.exports = { ConcurrencyPool };

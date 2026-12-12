// components/C10_retryable_outbox_queue.js — delivery with persistent retryable outbox fallback
const ok = (kind, payload = {}) => Object.freeze({ ok: true, kind, ...payload });
const denied = (reason, meta = {}) => Object.freeze({ ok: false, kind: 'Denied', reason: String(reason), ...meta });

class RetryableOutboxQueue {
  constructor({ deliver, onQueueChanged = null, onDelivered = null } = {}) {
    if (typeof deliver !== 'function') throw new Error('RetryableOutboxQueue: deliver capability is required');
    this.deliver = deliver;
    this.onQueueChanged = onQueueChanged;
    this.onDelivered = onDelivered;
    this.seq = 0;
    this.items = [];
  }

  explain() {
    return Object.freeze({
      pending: this.items.length,
      totalQueued: this.seq,
      items: this.items.map(i => ({ id: i.id, reason: i.reason, payload: i.payload })),
    });
  }

  snapshot() {
    return {
      seq: this.seq,
      items: this.items.map(i => ({ ...i, payload: { ...i.payload } })),
    };
  }

  restore(snap) {
    if (!snap || typeof snap !== 'object') return;
    if (Number.isFinite(snap.seq)) this.seq = Math.max(this.seq, snap.seq);
    if (Array.isArray(snap.items)) {
      this.items = snap.items.map(i => ({ ...i, payload: { ...i.payload } }));
    }
  }

  async sendOrEnqueue(payload) {
    const res = await this._tryDeliver(payload);
    if (res.delivered) {
      if (this.onDelivered) await Promise.resolve(this.onDelivered(payload, res)).catch(() => {});
      return ok('Delivered', { messageId: res.messageId || null });
    }

    const item = {
      id: `Q-${++this.seq}`,
      payload: { ...payload },
      reason: res.reason || 'channel unavailable',
    };
    this.items.push(item);
    await this._persist();
    return ok('Queued', { queueId: item.id, reason: item.reason });
  }

  async retry(queueId) {
    const idx = this.items.findIndex(i => i.id === queueId);
    if (idx === -1) return denied(`queue item ${queueId} not found`);

    const item = this.items[idx];
    const res = await this._tryDeliver(item.payload);
    if (!res.delivered) {
      item.reason = res.reason || item.reason;
      await this._persist();
      return denied(item.reason, { queueId });
    }

    this.items.splice(idx, 1);
    await this._persist();
    if (this.onDelivered) await Promise.resolve(this.onDelivered(item.payload, res)).catch(() => {});
    return ok('Retried', { queueId, messageId: res.messageId || null });
  }

  async dismiss(queueId) {
    const idx = this.items.findIndex(i => i.id === queueId);
    if (idx === -1) return denied(`queue item ${queueId} not found`);
    this.items.splice(idx, 1);
    await this._persist();
    return ok('Dismissed', { queueId });
  }

  async _tryDeliver(payload) {
    try {
      const res = await this.deliver(payload);
      return res?.delivered
        ? { delivered: true, messageId: res.messageId ?? null }
        : { delivered: false, reason: res?.reason || 'transport rejected' };
    } catch (err) {
      return { delivered: false, reason: err?.message || 'transport error' };
    }
  }

  async _persist() {
    if (this.onQueueChanged) {
      await Promise.resolve(this.onQueueChanged(this.snapshot())).catch(() => {});
    }
  }
}

module.exports = { RetryableOutboxQueue };

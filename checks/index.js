// checks/index.js — Checks domain service (cron monitoring + notification pipeline: attention filter → concurrency pool → retryable outbox)
const { ActionSpec, denied } = require('../frame/action-spec');
const { ConcurrencyPool } = require('../components/C03_concurrency_pool');
const { RetryableOutboxQueue } = require('../components/C10_retryable_outbox_queue');
const { createAttentionFilter, STATUS: FILTER_STATUS } = require('../components/C17_outbound_attention_filter');
const { Check } = require('./check');
const { NODE_TYPES, PING_KINDS } = require('./vocabulary');

const DOORS_BY_INPUT = Object.freeze({
  ping: ['Checks.ping'],
  pause: ['Checks.pause'],
  resume: ['Checks.resume'],
});

function doorsFor(check) {
  const out = [];
  for (const [input, names] of Object.entries(DOORS_BY_INPUT)) {
    if (check.can(input)) out.push(...names);
  }
  return out;
}

class Checks {
  constructor({
    clock,
    store = null,
    notifier = null,
    actingFor = null,
    alertDailyLimit = 5,
    alertMergeWindowMs = 10 * 60 * 1000,
    notifierConcurrency = 2,
    notifierCooldownMs = 0,
    notifierTimeoutMs = 5000,
    watchdogIntervalMs = 0,
  } = {}) {
    if (!clock) throw new Error('Checks: clock capability is required');
    this.clock = clock;
    this.store = store;
    this.notifier = notifier || { send: async () => ({ delivered: true, messageId: null }) };
    this.actingFor = typeof actingFor === 'function' ? actingFor : recipientId => recipientId;
    this.notifierTimeoutMs = notifierTimeoutMs;
    this.watchdogIntervalMs = Math.max(0, watchdogIntervalMs);

    this.node = null;
    this.seq = 0;
    this.alertSeq = 0;
    this.closed = false;
    this.checks = new Map();
    this.nodes = new Map();
    this.sentHistory = [];
    this.alertLog = [];
    this.inflight = new Set();
    this._watchdogTimer = null;

    // Outbound attention filter (deduplication, daily budget, recipient delegation)
    this.attentionFilter = createAttentionFilter({
      dailyLimit: alertDailyLimit,
      mergeWindowMs: alertMergeWindowMs,
      budgetedKind: 'alert',
    });

    // Concurrency pool limiting parallel alert dispatches to the notifier
    this.pool = new ConcurrencyPool({
      size: notifierConcurrency,
      cooldownMs: notifierCooldownMs,
      clock: this.clock,
    });

    // Persistent retryable outbox queue layered over the concurrency pool and notifier
    this.outbox = new RetryableOutboxQueue({
      deliver: async payload => {
        const slot = await this.pool.withSlot(
          async () => this.notifier.send(payload),
          {
            timeoutMs: this.notifierTimeoutMs,
            consumerKind: 'alert',
            consumerId: payload.id,
          },
        );
        if (!slot.ok) return { delivered: false, reason: slot.reason };
        const res = slot.value;
        return res?.delivered
          ? { delivered: true, messageId: res.messageId ?? null }
          : { delivered: false, reason: res?.reason || 'notifier rejected' };
      },
      onQueueChanged: async snap => {
        if (this.store?.saveSetting) {
          await this.store.saveSetting('checks.outbox', snap);
        }
      },
    });
  }

  open(ctx) {
    this.node = ctx.parentNode.child({
      nodeType: NODE_TYPES.ROOT,
      kind: 'entity',
      title: 'Checks — Cron & Heartbeat Monitor',
    });
    this._tell();
    if (this.watchdogIntervalMs > 0) this._scheduleWatchdog();
    return this;
  }

  async restore() {
    let restored = 0;
    let skippedClosed = 0;

    if (this.store?.listRecords) {
      const rows = await this.store.listRecords('checks');
      for (const row of rows) {
        if (!row || typeof row.id !== 'string') continue;
        const m = /^C-(\d+)$/.exec(row.id);
        if (m) this.seq = Math.max(this.seq, Number(m[1]));
        const check = Check.fromSnapshot(row);
        if (check.isClosed()) { skippedClosed += 1; continue; }
        if (this.checks.has(check.id)) continue;
        this.checks.set(check.id, check);
        const node = this.node.child({
          nodeType: NODE_TYPES.CHECK,
          kind: 'entity',
          title: `${check.id}: ${check.name}`,
        });
        this.nodes.set(check.id, node);
        this._sync(check);
        restored += 1;
      }
    }

    if (this.store?.getSetting) {
      const outboxSnap = await this.store.getSetting('checks.outbox');
      if (outboxSnap) this.outbox.restore(outboxSnap);

      const historySnap = await this.store.getSetting('checks.alert_history');
      if (historySnap && typeof historySnap === 'object') {
        if (Number.isFinite(historySnap.alertSeq)) {
          this.alertSeq = Math.max(this.alertSeq, historySnap.alertSeq);
        }
        if (Array.isArray(historySnap.sentHistory)) {
          this.sentHistory = historySnap.sentHistory.map(h => ({ ...h }));
        }
      }
    }

    this._tell();
    return { restored, skippedClosed, queuedAlerts: this.outbox.explain().pending };
  }

  actions() {
    const idVer = {
      id: { required: true, maxLength: 20, fromNode: true },
      version: { type: 'number', fromNode: true },
    };
    return [
      new ActionSpec({
        name: 'Checks.create',
        title: 'Create Check',
        permission: 'checks.write',
        input: {
          name: { required: true, maxLength: 100, label: 'Name' },
          periodMs: { type: 'number', integer: true, min: 1000, max: 31536000000, required: true, label: 'Period (ms)' },
          graceMs: { type: 'number', integer: true, min: 0, max: 31536000000, required: true, label: 'Grace (ms)' },
          recipientId: { required: true, maxLength: 60, label: 'Recipient' },
          tags: { maxLength: 120, label: 'Tags' },
        },
        output: ['Created', 'Denied'],
        run: (input, ctx) => this._create(input, ctx),
      }),
      new ActionSpec({
        name: 'Checks.ping',
        title: 'Send Ping',
        permission: 'checks.write',
        input: {
          ...idVer,
          kind: { oneOf: PING_KINDS, label: 'Ping kind (ok/start/fail)' },
        },
        output: ['Pinged', 'Denied'],
        run: input => this._ping(input),
      }),
      new ActionSpec({
        name: 'Checks.pause',
        title: 'Pause',
        permission: 'checks.write',
        input: idVer,
        output: ['Paused', 'Denied'],
        run: input => this._transition(input, 'pause', {}, 'Paused'),
      }),
      new ActionSpec({
        name: 'Checks.resume',
        title: 'Resume',
        permission: 'checks.write',
        input: idVer,
        output: ['Resumed', 'Denied'],
        run: input => this._transition(input, 'resume', { nowMs: this.clock.nowMs() }, 'Resumed'),
      }),
      new ActionSpec({
        name: 'Checks.tick',
        title: 'Evaluate Deadlines',
        permission: 'checks.write',
        input: {},
        output: ['Ticked', 'Denied'],
        run: () => this._tick(),
      }),
      new ActionSpec({
        name: 'Checks.retryAlert',
        title: 'Retry Queued Alert',
        permission: 'checks.write',
        input: {
          queueId: { required: true, maxLength: 20, label: 'Queue ID' },
        },
        output: ['Retried', 'Denied'],
        run: input => this._retryAlert(input),
      }),
      new ActionSpec({
        name: 'Checks.inspect',
        kind: 'query',
        title: 'Inspect Check',
        permission: 'checks.read',
        input: {
          id: { required: true, maxLength: 20, label: 'ID' },
        },
        output: ['Check', 'NotFound'],
        run: ({ id }) => {
          const check = this.checks.get(id);
          return check ? { kind: 'Check', check: check.explain() } : { kind: 'NotFound', id };
        },
      }),
    ];
  }

  explain() {
    const all = [...this.checks.values()];
    return {
      accepting: !this.closed,
      total: all.length,
      up: all.filter(c => c.state === 'up').length,
      grace: all.filter(c => c.state === 'grace').length,
      down: all.filter(c => c.state === 'down').length,
      paused: all.filter(c => c.state === 'paused').length,
      queuedAlerts: this.outbox.explain().pending,
      pool: this.pool.explain(),
    };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this._stopWatchdog();
    this.pool.close();
    if (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight]);
    }
    this._tell();
  }

  _scheduleWatchdog() {
    if (this.closed || this.watchdogIntervalMs <= 0) return;
    this._stopWatchdog();
    const timer = this.clock.timerAt(this.clock.nowMs() + this.watchdogIntervalMs);
    this._watchdogTimer = timer;
    timer.fired.then(async () => {
      if (this._watchdogTimer !== timer || this.closed) return;
      this._watchdogTimer = null;
      await this._tick().catch(() => {});
      this._scheduleWatchdog();
    });
  }

  _stopWatchdog() {
    if (this._watchdogTimer) {
      this._watchdogTimer.cancel();
      this._watchdogTimer = null;
    }
  }

  async _create(input, ctx) {
    if (this.closed) return denied('service is closed');
    const id = `C-${++this.seq}`;
    const check = new Check(id, input);
    this.checks.set(id, check);
    const node = this.node.child({
      nodeType: NODE_TYPES.CHECK,
      kind: 'entity',
      title: `${id}: ${check.name}`,
    });
    this.nodes.set(id, node);
    this._sync(check, null, ctx?.trace || id);
    if (this.store?.saveRecord) await this.store.saveRecord('checks', check.snapshot());
    this._tell();
    return { kind: 'Created', id, state: check.state, version: check.version };
  }

  async _ping(input) {
    if (this.closed) return denied('service is closed');
    const check = this.checks.get(input.id);
    if (!check) return denied(`check ${input.id} not found`);
    if (input.version !== undefined && input.version !== check.version) {
      return denied(`stale version: received ${input.version}, current ${check.version}`);
    }
    const pingKind = input.kind || 'ok';
    const arcInput = pingKind === 'ok' ? 'ping' : pingKind;
    if (!check.can(arcInput)) return denied(`transition "${arcInput}" from "${check.state}" is not allowed`);

    const nowMs = this.clock.nowMs();
    const step = check.apply(arcInput, { nowMs });
    this._sync(check, step);
    if (this.store?.saveRecord) await this.store.saveRecord('checks', check.snapshot());

    const alerts = await this._maybeNotify([{ check, step, nowMs }]);
    this._tell();
    return {
      kind: 'Pinged',
      id: check.id,
      state: check.state,
      arc: step.arc,
      version: check.version,
      lastDurationMs: check.lastDurationMs,
      alerts,
    };
  }

  async _transition(input, arcInput, facts, receiptKind) {
    if (this.closed) return denied('service is closed');
    const check = this.checks.get(input.id);
    if (!check) return denied(`check ${input.id} not found`);
    if (input.version !== undefined && input.version !== check.version) {
      return denied(`stale version: received ${input.version}, current ${check.version}`);
    }
    if (!check.can(arcInput)) return denied(`transition "${arcInput}" from "${check.state}" is not allowed`);

    const step = check.apply(arcInput, facts);
    this._sync(check, step);
    if (this.store?.saveRecord) await this.store.saveRecord('checks', check.snapshot());
    this._tell();
    return { kind: receiptKind, id: check.id, state: check.state, arc: step.arc, version: check.version };
  }

  async _tick() {
    if (this.closed) return denied('service is closed');
    const nowMs = this.clock.nowMs();
    const transitions = [];
    const alertCandidates = [];

    for (const check of this.checks.values()) {
      if (!check.can('tick')) continue;
      const step = check.apply('tick', { nowMs });
      if (!step.changed) continue;
      this._sync(check, step);
      if (this.store?.saveRecord) await this.store.saveRecord('checks', check.snapshot());
      transitions.push({ id: check.id, from: step.from, to: step.to, arc: step.arc, version: check.version });
      alertCandidates.push({ check, step, nowMs });
    }

    const alerts = await this._maybeNotify(alertCandidates);
    this._tell();
    return { kind: 'Ticked', nowMs, transitions, alerts };
  }

  async _retryAlert(input) {
    if (this.closed) return denied('service is closed');
    const res = await this._trackInflight(this.outbox.retry(input.queueId));
    this._tell();
    if (!res.ok) return denied(res.reason);
    return { kind: 'Retried', queueId: res.queueId, messageId: res.messageId };
  }

  async _maybeNotify(events) {
    const messages = [];
    const nowMs = this.clock.nowMs();

    for (const { check, step } of events) {
      const enteredDown = step.to === 'down' && step.from !== 'down';
      const recovered = step.from === 'down' && step.to === 'up';
      if (!enteredDown && !recovered) continue;

      messages.push({
        id: `A-${++this.alertSeq}`,
        checkId: check.id,
        entityId: `${check.id}:${step.to}`,
        recipientId: check.recipientId,
        kind: 'alert',
        eventType: enteredDown ? 'down' : 'up',
        fromState: step.from,
        toState: step.to,
        checkName: check.name,
        atMs: nowMs,
      });
    }

    if (!messages.length) return [];

    // 1. Outbound attention filter
    const verdicts = this.attentionFilter.judgeBatch(messages, {
      nowMs,
      sentHistory: this.sentHistory,
      actingFor: this.actingFor,
      isStillRelevant: msg => {
        const current = this.checks.get(msg.checkId);
        return Boolean(current && current.state === msg.toState);
      },
    });

    const results = [];
    const sendTasks = [];

    for (const verdict of verdicts) {
      if (verdict.status !== FILTER_STATUS.SENT) {
        const entry = {
          id: verdict.id,
          checkId: verdict.message.checkId,
          recipientId: verdict.recipientId,
          onBehalfOf: verdict.onBehalfOf,
          filterStatus: verdict.status,
          mergedIntoId: verdict.mergedIntoId,
          delivery: null,
        };
        this.alertLog.push(entry);
        results.push(entry);
        continue;
      }

      // Record in history before dispatch so concurrent ticks observe this event
      this.sentHistory.push({
        id: verdict.id,
        recipientId: verdict.recipientId,
        entityId: verdict.message.entityId,
        kind: verdict.message.kind,
        atMs: nowMs,
      });

      const payload = {
        ...verdict.message,
        recipientId: verdict.recipientId,
        onBehalfOf: verdict.onBehalfOf,
      };

      // 2 & 3. Concurrency pool (inside deliver) → retryable outbox (sendOrEnqueue)
      sendTasks.push(
        this._trackInflight(this.outbox.sendOrEnqueue(payload)).then(delivery => {
          const entry = {
            id: verdict.id,
            checkId: verdict.message.checkId,
            recipientId: verdict.recipientId,
            onBehalfOf: verdict.onBehalfOf,
            filterStatus: verdict.status,
            mergedIntoId: null,
            delivery,
          };
          this.alertLog.push(entry);
          results.push(entry);
        }),
      );
    }

    if (sendTasks.length) {
      await Promise.all(sendTasks);
    }

    if (this.store?.saveSetting) {
      await this.store.saveSetting('checks.alert_history', {
        alertSeq: this.alertSeq,
        sentHistory: this.sentHistory,
      });
    }

    return results;
  }

  _trackInflight(promise) {
    this.inflight.add(promise);
    promise.finally(() => this.inflight.delete(promise));
    return promise;
  }

  _sync(check, step = null, trace = null) {
    const node = this.nodes.get(check.id);
    if (!node) return;
    node.syncState({
      ...check.explain(),
      arc: step?.arc ?? null,
      ...(trace ? { trace } : {}),
      doors: doorsFor(check),
    });
  }

  _tell() {
    if (!this.node) return;
    this.node.syncState({
      state: this.closed ? 'closed' : 'accepting',
      doors: !this.closed ? ['Checks.create', 'Checks.tick'] : [],
      ...this.explain(),
    });
  }
}

module.exports = { Checks, doorsFor };

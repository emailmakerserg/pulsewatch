// checks/check.js — Check entity with declarative state machine transitions
const { ELSE, arc, derive, choose } = require('../frame/arcs');

const BIRTH = Object.freeze({ to: 'new', event: 'CheckCreated' });
const ALL_STATES = Object.freeze(['new', 'up', 'started', 'grace', 'down', 'paused']);
const NON_PAUSED = Object.freeze(['new', 'up', 'started', 'grace', 'down']);

const pastGrace = Object.freeze({
  name: 'pastGrace',
  holds: (c, f) => c.lastPingAtMs !== null && f.nowMs >= c.lastPingAtMs + c.periodMs + c.graceMs,
});

const pastPeriod = Object.freeze({
  name: 'pastPeriod',
  holds: (c, f) => c.lastPingAtMs !== null && f.nowMs >= c.lastPingAtMs + c.periodMs,
});

const startTimedOut = Object.freeze({
  name: 'startTimedOut',
  holds: (c, f) => c.lastStartedAtMs !== null && f.nowMs >= c.lastStartedAtMs + c.graceMs,
});

const wasPinged = Object.freeze({
  name: 'wasPinged',
  holds: c => c.lastPingAtMs !== null,
});

const ARCS = [
  // Successful ping → up
  arc('ping_finish', 'ping', ['started'], ELSE, 'up', 'CheckPinged',
    (c, f) => ({
      lastPingAtMs: f.nowMs,
      lastDurationMs: c.lastStartedAtMs !== null ? Math.max(0, f.nowMs - c.lastStartedAtMs) : c.lastDurationMs,
      lastStartedAtMs: null,
      version: c.version + 1,
    })),
  arc('ping_recover', 'ping', ['down'], ELSE, 'up', 'CheckRecovered',
    (c, f) => ({
      lastPingAtMs: f.nowMs,
      lastStartedAtMs: null,
      version: c.version + 1,
    })),
  arc('ping_ok', 'ping', ['new', 'up', 'grace', 'paused'], ELSE, 'up', 'CheckPinged',
    (c, f) => ({
      lastPingAtMs: f.nowMs,
      lastStartedAtMs: null,
      version: c.version + 1,
    })),

  // /start → started
  arc('start', 'start', ALL_STATES, ELSE, 'started', 'CheckStarted',
    (c, f) => ({
      lastStartedAtMs: f.nowMs,
      version: c.version + 1,
    })),

  // /fail → down
  arc('fail_from_started', 'fail', ['started'], ELSE, 'down', 'CheckFailed',
    (c, f) => ({
      lastPingAtMs: f.nowMs,
      lastDurationMs: c.lastStartedAtMs !== null ? Math.max(0, f.nowMs - c.lastStartedAtMs) : c.lastDurationMs,
      lastStartedAtMs: null,
      version: c.version + 1,
    })),
  arc('fail', 'fail', ['new', 'up', 'grace', 'down', 'paused'], ELSE, 'down', 'CheckFailed',
    (c, f) => ({
      lastPingAtMs: f.nowMs,
      lastStartedAtMs: null,
      version: c.version + 1,
    })),

  // Pause and resume
  arc('pause', 'pause', NON_PAUSED, ELSE, 'paused', 'CheckPaused',
    c => ({
      lastStartedAtMs: null,
      version: c.version + 1,
    })),
  arc('resume_up', 'resume', ['paused'], wasPinged, 'up', 'CheckResumed',
    (c, f) => ({
      lastPingAtMs: f.nowMs,
      lastStartedAtMs: null,
      version: c.version + 1,
    })),
  arc('resume_new', 'resume', ['paused'], ELSE, 'new', 'CheckResumed',
    c => ({
      lastStartedAtMs: null,
      version: c.version + 1,
    })),

  // Deadline evaluation on clock tick: up → grace → down, started → down
  arc('tick_up_to_down', 'tick', ['up'], pastGrace, 'down', 'CheckExpired',
    c => ({ version: c.version + 1 })),
  arc('tick_up_to_grace', 'tick', ['up'], pastPeriod, 'grace', 'CheckGraceEntered',
    c => ({ version: c.version + 1 })),
  arc('tick_up_hold', 'tick', ['up'], ELSE, 'up', 'CheckStillUp',
    () => ({})),

  arc('tick_grace_to_down', 'tick', ['grace'], pastGrace, 'down', 'CheckExpired',
    c => ({ version: c.version + 1 })),
  arc('tick_grace_hold', 'tick', ['grace'], ELSE, 'grace', 'CheckStillGrace',
    () => ({})),

  arc('tick_started_to_down', 'tick', ['started'], startTimedOut, 'down', 'CheckStartTimedOut',
    c => ({ lastStartedAtMs: null, version: c.version + 1 })),
  arc('tick_started_hold', 'tick', ['started'], ELSE, 'started', 'CheckStillStarted',
    () => ({})),
];

const AUTOMATON = derive(ARCS);

function parseTags(raw) {
  if (Array.isArray(raw)) return raw.map(t => String(t).trim()).filter(Boolean);
  if (typeof raw === 'string') return raw.split(/[\s,]+/).map(t => t.trim()).filter(Boolean);
  return [];
}

class Check {
  constructor(id, fields) {
    Object.assign(this, {
      id,
      name: fields.name,
      periodMs: fields.periodMs,
      graceMs: fields.graceMs,
      lastPingAtMs: null,
      lastStartedAtMs: null,
      lastDurationMs: null,
      state: BIRTH.to,
      version: 1,
      tags: parseTags(fields.tags),
      recipientId: fields.recipientId,
    });
  }

  static fromSnapshot(snap) {
    const check = new Check(snap.id, snap);
    Object.assign(check, {
      lastPingAtMs: Number.isFinite(snap.lastPingAtMs) ? snap.lastPingAtMs : null,
      lastStartedAtMs: Number.isFinite(snap.lastStartedAtMs) ? snap.lastStartedAtMs : null,
      lastDurationMs: Number.isFinite(snap.lastDurationMs) ? snap.lastDurationMs : null,
      state: snap.state || BIRTH.to,
      version: Number.isFinite(snap.version) ? snap.version : 1,
      tags: parseTags(snap.tags),
      recipientId: snap.recipientId,
    });
    return check;
  }

  can(input) { return (AUTOMATON.from[input] || []).includes(this.state); }
  isClosed() { return AUTOMATON.terminal.includes(this.state); }

  apply(input, facts = {}) {
    const next = choose(AUTOMATON, this.state, input, this, facts);
    if (!next) throw new Error(`Check ${this.id}: input "${input}" is not declared for state "${this.state}"`);
    const from = this.state;
    Object.assign(this, next.body(this, facts), { state: next.to });
    return { arc: next.name, event: next.event, from, to: next.to, changed: from !== next.to };
  }

  snapshot() {
    const {
      id, name, periodMs, graceMs, lastPingAtMs, lastStartedAtMs,
      lastDurationMs, state, version, tags, recipientId,
    } = this;
    return {
      id, name, periodMs, graceMs, lastPingAtMs, lastStartedAtMs,
      lastDurationMs, state, version, tags: [...tags], recipientId,
    };
  }

  explain() {
    const {
      id, name, periodMs, graceMs, lastPingAtMs, lastDurationMs,
      state, version, tags, recipientId,
    } = this;
    return {
      id, name, periodMs, graceMs, lastPingAtMs, lastDurationMs,
      state, version, tags: [...tags], recipientId,
    };
  }
}

module.exports = { Check, BIRTH, ALL_STATES, NON_PAUSED, ARCS, AUTOMATON, parseTags };

// test/fakes.js — deterministic test doubles (clock, chance, notifier, test system builder)
const { memoryStore } = require('../world/store-memory');
const { assemble, boot, ALL_RIGHTS } = require('../assembly');

const turn = () => new Promise(resolve => setImmediate(resolve));

function fakeClock(startMs = Date.UTC(2026, 0, 1, 9)) {
  let now = startMs, seq = 0, timers = [];
  const clock = {
    nowMs: () => now,
    iso: () => new Date(now).toISOString(),
    advance(ms) {
      now += ms;
      return now;
    },
    timerAt(atMs) {
      const timer = { at: atMs, seq: seq++ };
      const fired = new Promise(resolve => { timer.resolve = resolve; });
      timers.push(timer);
      return { fired, cancel: () => { timers = timers.filter(t => t !== timer); } };
    },
    sleep(ms) { return this.timerAt(now + ms).fired; },
    pending: () => timers.length,
    async step() {
      await turn();
      if (!timers.length) return false;
      const next = [...timers].sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      timers = timers.filter(t => t !== next);
      now = Math.max(now, next.at);
      next.resolve();
      await turn();
      return true;
    },
    async runUntil(condition, what = 'condition') {
      await turn();
      for (let guard = 0; !condition(); guard += 1) {
        if (guard > 10000 || !(await clock.step())) throw new Error(`fakeClock: no pending timers left before "${what}" was satisfied`);
      }
    },
  };
  return clock;
}

function scriptedChance(script = {}) {
  const queues = Object.fromEntries(Object.entries(script).map(([name, answers]) => [name, [...answers]]));
  return { happens: (name, rate) => (queues[name]?.length ? queues[name].shift() : rate >= 0.5) };
}

function recordingNotifier({ fail = false, failReason = 'channel unavailable' } = {}) {
  const sent = [];
  let seq = 0;
  let shouldFail = fail;
  return {
    sent,
    setFail(v) { shouldFail = v; },
    async send(payload) {
      if (shouldFail) return { delivered: false, reason: failReason };
      const messageId = `M-${++seq}`;
      sent.push({ messageId, ...payload });
      return { delivered: true, messageId };
    },
  };
}

const OPERATOR = Object.freeze({ name: 'operator', rights: ALL_RIGHTS });

function buildTestSystem({ store = memoryStore(), notifier = recordingNotifier(), actingFor = null, clock = fakeClock(), declaration } = {}) {
  const chance = scriptedChance();
  const system = boot(assemble({ clock, chance, store, notifier, actingFor }, { port: 0, ...(declaration || {}) }));
  return { system, clock, store, notifier, ctx: { actor: OPERATOR } };
}

module.exports = { turn, fakeClock, scriptedChance, recordingNotifier, OPERATOR, buildTestSystem };

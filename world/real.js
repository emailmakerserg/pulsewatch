// world/real.js — wall-clock and deterministic PRNG adapters
function realClock() {
  return {
    nowMs: () => Date.now(),
    iso: () => new Date().toISOString(),
    timerAt(atMs) {                                         // absolute-deadline timer with cancel handle
      let id;
      const fired = new Promise(resolve => { id = setTimeout(resolve, Math.max(0, atMs - Date.now())); });
      return { fired, cancel: () => clearTimeout(id) };
    },
    sleep(ms) { return this.timerAt(Date.now() + ms).fired; },
  };
}

function seededChance(seed) {                               // deterministic PRNG (mulberry32)
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { happens: (name, rate) => next() < rate };        // named probabilistic event for testability
}

module.exports = { realClock, seededChance };

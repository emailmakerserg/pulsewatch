// test/arcs.test.js — state machine transition ordering and ProcessTree status classification checks
const test = require('node:test');
const assert = require('node:assert/strict');
const { orderProblems } = require('../frame/arcs');
const { ProcessTree } = require('../frame/process-tree');
const CHECK = require('../checks/check');
const CHECKS_VOCAB = require('../checks/vocabulary');

const AUTOMATA = [
  { name: 'Check', mod: CHECK, vocab: CHECKS_VOCAB },
];

test('orderProblems is empty for all entity state machines', () => {
  for (const { name, mod } of AUTOMATA) {
    assert.deepEqual(orderProblems(mod.AUTOMATON), [], `${name}: guard ordering problems found`);
  }
});

test('no non-terminal entity state is classified as completed/cancelled/failed in ProcessTree', () => {
  const TERMINAL_CLASSES = new Set(['completed', 'cancelled', 'failed']);
  const tree = new ProcessTree({ now: () => '2026-01-01T00:00:00.000Z' });
  for (const { name, mod, vocab } of AUTOMATA) {
    tree.declareStatuses(vocab.STATUSES, vocab.NAMESPACE);
    const terminal = new Set(mod.AUTOMATON.terminal);
    for (const state of mod.AUTOMATON.states) {
      const cls = tree.classify(state, vocab.NAMESPACE);
      assert.notEqual(cls, 'unknown', `${name}: state "${state}" is not declared in STATUSES`);
      if (!terminal.has(state)) {
        assert.ok(
          !TERMINAL_CLASSES.has(cls),
          `${name}: non-terminal state "${state}" is classified as "${cls}" — ProcessTree would block outgoing transitions`,
        );
      }
    }
  }
});

test('Check: every declared transition arc is reachable and matches the transition graph', () => {
  const hit = new Set();
  const track = (entity, input, facts) => {
    const from = entity.state;
    const step = entity.apply(input, facts);
    const decl = CHECK.AUTOMATON.graph.find(g => g.arc === step.arc && g.from === from && g.to === step.to);
    assert.ok(decl, `step ${step.arc}: ${from}→${step.to} is missing from graph`);
    hit.add(`${step.arc}@${from}`);
    return step;
  };

  const make = id => new CHECK.Check(id, { name: 'cron', periodMs: 60_000, graceMs: 10_000, recipientId: 'ops' });

  // new → up → up (tick hold) → grace → grace (tick hold) → down → up (recover)
  let c = make('C-1');
  track(c, 'ping', { nowMs: 1_000 });
  track(c, 'ping', { nowMs: 2_000 });
  track(c, 'tick', { nowMs: 50_000 });           // tick_up_hold
  track(c, 'tick', { nowMs: 62_000 });           // tick_up_to_grace
  track(c, 'tick', { nowMs: 65_000 });           // tick_grace_hold
  track(c, 'tick', { nowMs: 72_000 });           // tick_grace_to_down
  track(c, 'ping', { nowMs: 73_000 });           // ping_recover
  track(c, 'tick', { nowMs: 200_000 });          // tick_up_to_down

  // ping from grace and paused
  c = make('C-2');
  track(c, 'ping', { nowMs: 1_000 });
  track(c, 'tick', { nowMs: 61_000 });
  track(c, 'ping', { nowMs: 62_000 });           // ping_ok@grace
  track(c, 'pause');
  track(c, 'ping', { nowMs: 63_000 });           // ping_ok@paused

  // start from all 6 states + ping_finish + tick_started_hold + tick_started_to_down + fail_from_started
  c = make('C-3');
  track(c, 'start', { nowMs: 1_000 });           // start@new
  track(c, 'start', { nowMs: 2_000 });           // start@started
  track(c, 'tick', { nowMs: 5_000 });            // tick_started_hold
  track(c, 'ping', { nowMs: 6_000 });            // ping_finish@started
  track(c, 'start', { nowMs: 7_000 });           // start@up
  track(c, 'tick', { nowMs: 20_000 });           // tick_started_to_down
  track(c, 'start', { nowMs: 21_000 });          // start@down
  track(c, 'fail', { nowMs: 22_000 });           // fail_from_started@started

  c = make('C-4');
  track(c, 'ping', { nowMs: 1_000 });
  track(c, 'tick', { nowMs: 61_000 });           // grace
  track(c, 'start', { nowMs: 62_000 });          // start@grace
  track(c, 'pause');                             // pause@started
  track(c, 'start', { nowMs: 63_000 });          // start@paused

  // fail from new, up, grace, down, paused
  c = make('C-5'); track(c, 'fail', { nowMs: 1_000 });            // fail@new
  track(c, 'fail', { nowMs: 2_000 });                             // fail@down
  c = make('C-6'); track(c, 'ping', { nowMs: 1_000 }); track(c, 'fail', { nowMs: 2_000 }); // fail@up
  c = make('C-7'); track(c, 'ping', { nowMs: 1_000 }); track(c, 'tick', { nowMs: 61_000 }); track(c, 'fail', { nowMs: 62_000 }); // fail@grace
  c = make('C-8'); track(c, 'pause'); track(c, 'fail', { nowMs: 1_000 }); // fail@paused

  // pause from new, up, grace, down + resume_new and resume_up
  c = make('C-9'); track(c, 'pause'); track(c, 'resume', { nowMs: 1_000 }); // pause@new, resume_new@paused
  c = make('C-10'); track(c, 'ping', { nowMs: 1_000 }); track(c, 'pause'); track(c, 'resume', { nowMs: 5_000 }); // pause@up, resume_up@paused
  c = make('C-11'); track(c, 'ping', { nowMs: 1_000 }); track(c, 'tick', { nowMs: 61_000 }); track(c, 'pause'); // pause@grace
  c = make('C-12'); track(c, 'fail', { nowMs: 1_000 }); track(c, 'pause'); // pause@down

  for (const g of CHECK.AUTOMATON.graph) {
    assert.ok(hit.has(`${g.arc}@${g.from}`), `uncovered Check transition: ${g.arc} from ${g.from}`);
  }
});

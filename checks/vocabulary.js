// checks/vocabulary.js — domain vocabulary for Checks (cron & heartbeat monitoring)
const NAMESPACE = 'checks';

const NODE_TYPES = Object.freeze({
  SCOPE: 'ChecksScope',
  ROOT: 'Checks',
  CHECK: 'Check',
});

// All Check states are non-terminal (down can recover to up, paused can resume),
// so none of them are classified as completed/cancelled/failed.
// Note: 'started' is a reserved ProcessTree handle status (already classified as 'running').
const STATUSES = Object.freeze({
  accepting: 'idle',
  closed: 'completed',
  new: 'idle',
  up: 'idle',
  grace: 'running',
  down: 'running',
  paused: 'idle',
});

const PING_KINDS = Object.freeze(['ok', 'start', 'fail']);

module.exports = { NAMESPACE, NODE_TYPES, STATUSES, PING_KINDS };

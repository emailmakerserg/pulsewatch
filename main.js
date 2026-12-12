// main.js — environment configuration and production entrypoint
const { realClock, seededChance } = require('./world/real');
const { memoryStore } = require('./world/store-memory');
const { makeActorResolver } = require('./world/auth');
const { DECLARATION, ALL_RIGHTS, assemble, boot, serve, shutdown } = require('./assembly');

function consoleNotifier(log = console) {
  let seq = 0;
  return {
    async send(payload) {
      const messageId = `MSG-${++seq}`;
      log.info(`[ALERT ${messageId}] ${payload.checkId} (${payload.checkName}): ${payload.fromState} → ${payload.toState} → ${payload.recipientId}`);
      return { delivered: true, messageId };
    },
  };
}

function buildWorldFromEnv(seed) {
  let store = memoryStore();
  if (process.env.DATABASE_URL) {
    const { pgStore } = require('./world/store-pg');
    store = pgStore({ connectionString: process.env.DATABASE_URL });
  }
  const tokens = process.env.OPERATOR_TOKEN
    ? { [process.env.OPERATOR_TOKEN]: { name: 'operator', rights: ALL_RIGHTS } }
    : {};
  return {
    clock: realClock(),
    chance: seededChance(seed),
    store,
    log: console,
    notifier: consoleNotifier(console),
    resolveActor: makeActorResolver({ defaultActor: DECLARATION.actor, tokens }),
  };
}

async function main() {
  const seed = Number(process.env.SEED) || Date.now();
  const declaration = {
    ...DECLARATION,
    port: Number(process.env.PORT) || DECLARATION.port,
    host: process.env.HOST || DECLARATION.host,
    watchdogIntervalMs: Number(process.env.WATCHDOG_INTERVAL_MS) || 5000,
  };
  const system = await serve(boot(assemble(buildWorldFromEnv(seed), declaration)));
  console.log(`PulseWatch listening at ${system.webServer.address()} (seed ${seed})`);

  const stop = async () => {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    process.on('SIGINT', () => process.exit(130));
    await shutdown(system);
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (require.main === module) main().catch(err => { console.error(err); process.exit(1); });
module.exports = { main, buildWorldFromEnv, consoleNotifier };

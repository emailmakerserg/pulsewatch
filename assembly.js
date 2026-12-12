// assembly.js — application composition root for PulseWatch
const path = require('node:path');
const { ProcessTree } = require('./frame/process-tree');
const { UiMirroring } = require('./frame/ui-mirroring');
const { loggerBridge, retentionBridge } = require('./frame/bridge');
const { routesFrom } = require('./frame/action-spec');
const { WebServer } = require('./transport/web-server');

const { Checks } = require('./checks');
const CHECKS = require('./checks/vocabulary');

const ALL_RIGHTS = Object.freeze(['checks.read', 'checks.write']);

const DECLARATION = Object.freeze({
  port: 4400,
  host: '127.0.0.1',
  publicDir: path.join(__dirname, 'public'),
  actor: { name: 'operator', rights: ALL_RIGHTS },
  keep: 50,
  alertDailyLimit: 5,
  alertMergeWindowMs: 10 * 60 * 1000,
  notifierConcurrency: 2,
  notifierCooldownMs: 0,
  notifierTimeoutMs: 5000,
  watchdogIntervalMs: 0,
});

function assemble(world, declaration = DECLARATION) {
  const {
    clock,
    store = null,
    log = null,
    resolveActor = null,
    notifier = null,
    actingFor = null,
  } = world;
  const cfg = { ...DECLARATION, ...declaration };

  const tree = new ProcessTree({ now: clock.iso });
  tree.declareStatuses({ up: 'idle', down: 'completed' });
  tree.declareStatuses(CHECKS.STATUSES, CHECKS.NAMESPACE);

  const mirroring = new UiMirroring(tree);
  const checksMirror = new UiMirroring(tree, { namespace: CHECKS.NAMESPACE });

  const bridges = [
    ...(log ? [loggerBridge(tree, log)] : []),
    retentionBridge(tree, { nodeType: CHECKS.NODE_TYPES.CHECK, namespace: CHECKS.NAMESPACE, keep: cfg.keep }),
  ];

  const checks = new Checks({
    clock,
    store,
    notifier,
    actingFor,
    alertDailyLimit: cfg.alertDailyLimit,
    alertMergeWindowMs: cfg.alertMergeWindowMs,
    notifierConcurrency: cfg.notifierConcurrency,
    notifierCooldownMs: cfg.notifierCooldownMs,
    notifierTimeoutMs: cfg.notifierTimeoutMs,
    watchdogIntervalMs: cfg.watchdogIntervalMs,
  });

  const allActions = [...checks.actions()];
  const actionsByName = Object.fromEntries(allActions.map(spec => [spec.name, spec]));

  const webServer = new WebServer({
    port: cfg.port,
    host: cfg.host,
    publicDir: cfg.publicDir,
    actor: cfg.actor,
    resolveActor,
    streams: {
      'ui-mirroring': mirroring,
      'mirror-checks': checksMirror,
    },
    routes: routesFrom(allActions),
  });

  return {
    tree, mirroring, checksMirror, bridges,
    checks, store,
    actions: actionsByName,
    allActions,
    webServer,
  };
}

function boot(system) {
  system.mirroring.attach();
  system.checksMirror.attach();
  system.bridges.forEach(bridge => bridge.attach());

  const app = system.tree.root({ nodeType: 'App', kind: 'entity', title: 'PulseWatch' });
  app.syncState({ state: 'up' });

  const checksScope = system.tree.scope(CHECKS.NAMESPACE).root({
    nodeType: CHECKS.NODE_TYPES.SCOPE,
    kind: 'entity',
    title: 'Checks',
  });
  checksScope.syncState({ state: 'accepting' });
  system.checks.open({ parentNode: checksScope });

  return { ...system, app, scopes: { checksScope } };
}

async function serve(system) {
  if (system.store?.init) await system.store.init();
  if (system.checks?.restore) await system.checks.restore();
  await system.webServer.start();
  return system;
}

async function shutdown(system) {
  const closing = Promise.all([system.checks.close()]);
  await system.webServer.stop();
  await closing;
  system.scopes.checksScope.syncState({ state: 'closed' });
  system.app.syncState({ state: 'down' });
  [...system.bridges].reverse().forEach(bridge => bridge.detach());
  system.checksMirror.detach();
  system.mirroring.detach();
  if (system.store?.close) await system.store.close();
}

module.exports = { DECLARATION, ALL_RIGHTS, assemble, boot, serve, shutdown };

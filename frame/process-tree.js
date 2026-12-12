// frame/process-tree.js — hierarchical process and entity state tree with event streaming
const plain = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const HANDLE_CLASSES = { created: 'created', started: 'running', completed: 'completed', cancelled: 'cancelled', failed: 'failed' };
const TERMINAL = ['completed', 'cancelled', 'failed'];
const OPEN = ['created', 'running'];
const LIMITS = { secret: /token|password|secret|cookie|session|authorization/i, maxLength: 2000, maxKeys: 40 };

function guarded(value, { secret, maxLength, maxKeys }) {   // enforce size limits and redact sensitive keys
  if (!value || typeof value !== 'object' || Array.isArray(value)) return plain(value);
  return Object.fromEntries(Object.entries(value).slice(0, maxKeys).map(([key, v]) =>
    [key, secret.test(key) ? '[redacted]' : typeof v === 'string' && v.length > maxLength ? v.slice(0, maxLength) + '…' : plain(v)]));
}

const ARCS = {                                   // input → allowed source classes → event action
  start:    { from: ['created'], action: 'started' },
  update:   { from: OPEN },
  complete: { from: OPEN, action: 'completed' },
  cancel:   { from: OPEN, action: 'cancelled' },
  fail:     { from: OPEN, action: 'failed' },
};

class ProcessTree {
  constructor({ now, historyLimit = 500, limits = LIMITS } = {}) {
    if (typeof now !== 'function') throw new Error('ProcessTree: clock function "now" is required');   // tree never reads wall-clock directly
    Object.assign(this, { nodes: new Map(), history: [], listeners: new Set(), queue: [], draining: false,
                          revision: 0, counter: 0, historyLimit, limits, now, classes: { ...HANDLE_CLASSES }, scopedClasses: {} });
  }
  declareStatuses(table, namespace) {                       // reserved handle statuses cannot be overridden; table is global or namespaced
    for (const status of Object.keys(table)) if (Object.hasOwn(HANDLE_CLASSES, status)) throw new Error(`ProcessTree: "${status}" is a reserved handle status`);
    if (namespace) this.scopedClasses[namespace] = { ...(this.scopedClasses[namespace] || {}), ...table };
    else Object.assign(this.classes, table);
  }
  classify(status, namespace) {
    const scoped = namespace && this.scopedClasses[namespace];
    if (scoped && Object.hasOwn(scoped, status)) return scoped[status];
    return Object.hasOwn(this.classes, status) ? this.classes[status] : 'unknown';
  }
  isTerminal(status, namespace) { return TERMINAL.includes(this.classify(status, namespace)); }
  scope(namespace, statuses) {                              // isolated namespace handle with its own status vocabulary
    if (statuses) this.declareStatuses(statuses, namespace);
    return { root: spec => this.root({ ...spec, namespace }) };
  }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  root(spec) { return this._create(spec, null); }           // root node created by the composition root
  _create({ nodeType, kind = 'work', title, payload = {}, namespace }, parentNodeId) {
    const parent = parentNodeId ? this.nodes.get(parentNodeId) : null;
    const ns = namespace || parent?.namespace || null;
    const nodeId = `${ns ? `${ns}:` : ''}${nodeType.toLowerCase()}_${++this.counter}`, now = this.now();
    const node = { nodeId, parentNodeId, namespace: ns, nodeType, kind, title: title || nodeType, status: 'created',
                   payload: guarded(payload, this.limits), state: null, createdAt: now, updatedAt: now };
    this.nodes.set(nodeId, node);
    this._emit('created', node);
    return this._handle(nodeId);
  }
  _update(nodeId, input, patch) {
    const prev = this.nodes.get(nodeId), arc = ARCS[input];
    if (!prev) throw new Error(`ProcessTree: node not found: ${nodeId}`);
    const from = this.classify(prev.status, prev.namespace);
    const legal = input === 'syncState'                     // entities use syncState, work nodes use lifecycle methods; terminal states are final
      ? prev.kind === 'entity' && !TERMINAL.includes(from) && Boolean(patch.status)
      : prev.kind === 'work' && arc.from.includes(from);
    if (!legal) throw new Error(`ProcessTree: "${input}" from state "${from}" is not allowed — ${prev.title}`);
    const node = { ...prev, status: patch.status || prev.status,
                   state: patch.state === undefined ? prev.state : guarded(patch.state, this.limits),
                   payload: { ...prev.payload, ...(guarded(patch.payload, this.limits) || {}) }, updatedAt: this.now() };
    this.nodes.set(nodeId, node);
    const cls = this.classify(node.status, node.namespace); // infer event action for update and syncState from status class
    const inferred = TERMINAL.includes(cls) ? cls : from === 'created' && cls !== 'created' ? 'started' : 'updated';
    this._emit(arc?.action || inferred, node);
  }
  _handle(nodeId) {
    const to = (input, patch) => this._update(nodeId, input, patch);
    return {
      nodeId,
      child:     spec => this._create(spec, nodeId),
      start:     p => to('start', { status: 'started', payload: p }),
      update:    p => to('update', { payload: p }),
      syncState: s => to('syncState', { status: s?.state, state: s, payload: s }),
      complete:  p => to('complete', { status: 'completed', payload: p }),
      cancel:    p => to('cancel', { status: 'cancelled', payload: p }),
      fail: (error, p) => to('fail', { status: 'failed', payload: { ...p, errorMessage: error.message, errorStack: error.stack } }),
      snapshot:  () => plain(this.nodes.get(nodeId)),
    };
  }
  _emit(action, node, extra = {}) {
    const prevRevision = this.revision++;
    const event = { event_id: `bcast.process_tree.node_${action}`, action, node: plain(node),
                    timestamp: this.now(), ...extra,
                    sync: { stream: 'process-tree', kind: 'live', revision: this.revision, prevRevision } };
    this.history = [...this.history, event].slice(-this.historyLimit);
    this.queue.push(event);                                 // FIFO queue: events emitted by listeners (e.g. forget)
    if (this.draining) return;                              // are delivered in strict revision order
    this.draining = true;
    try { while (this.queue.length) { const next = this.queue.shift(); for (const listener of [...this.listeners]) listener(next); } }
    finally { this.draining = false; }
  }
  getSnapshot() {
    return { nodesById: Object.fromEntries([...this.nodes].map(([id, n]) => [id, plain(n)])),
             eventsHistory: plain(this.history), generatedAt: this.now(),
             sync: { stream: 'process-tree', kind: 'snapshot', revision: this.revision } };
  }
  forget(nodeId) {                                          // remove node and its entire subtree
    if (!this.nodes.has(nodeId)) return;
    const node = this.nodes.get(nodeId), ids = [nodeId];
    for (const id of ids) for (const n of this.nodes.values()) if (n.parentNodeId === id) ids.push(n.nodeId);
    ids.forEach(id => this.nodes.delete(id));
    this._emit('forgotten', node, { forgottenIds: ids });
  }
}

module.exports = { ProcessTree, HANDLE_CLASSES, TERMINAL, OPEN, LIMITS, ARCS, plain, guarded };

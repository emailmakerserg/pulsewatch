// frame/ui-mirroring.js — reactive UI state projection and revision tracking
class UiMirroring {
  constructor(tree, { recentLimit = 50, namespace = null, stream = null } = {}) {
    const streamName = stream || (namespace ? `mirror-${namespace}` : 'ui-mirroring');
    Object.assign(this, { tree, recentLimit, namespace, stream: streamName, nodesById: {}, recent: [], listeners: new Set(), revision: 0, off: null });
  }
  attach() {
    if (this.off) return this;
    this.nodesById = {};
    for (const n of Object.values(this.tree.getSnapshot().nodesById)) {
      if (this._matches(n)) this.nodesById[n.nodeId] = this._project(n);
    }
    this.off = this.tree.subscribe(event => this._onEvent(event));
    return this;
  }
  detach() { if (this.off) this.off(); this.off = null; return this; }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  _matches(node) { return !this.namespace || node.namespace === this.namespace; }
  _project(node, prev) {
    return { ...node, displayStatus: this.tree.classify(node.status, node.namespace), updateCount: (prev?.updateCount || 0) + 1 };
  }
  _onEvent({ action, node, timestamp, forgottenIds }) {
    if (!this._matches(node)) return;
    const event = { action, timestamp, nodeId: node.nodeId, nodeType: node.nodeType, title: node.title, status: node.status };
    this.recent = [...this.recent, event].slice(-this.recentLimit);
    if (action === 'forgotten') {
      forgottenIds.forEach(id => delete this.nodesById[id]);
      return this._publish('node_forgotten', { forgottenIds, event });
    }
    this.nodesById[node.nodeId] = this._project(node, this.nodesById[node.nodeId]);
    this._publish('node_changed', { node: this.nodesById[node.nodeId], event });
  }
  _publish(kind, body) {
    const prevRevision = this.revision++;
    const message = { event_id: `bcast.ui_mirroring.${kind}`, ...body, stats: this._stats(),
                      sync: { stream: this.stream, kind: 'live', revision: this.revision, prevRevision } };
    for (const listener of [...this.listeners]) listener(message);
  }
  _stats() {
    const nodes = Object.values(this.nodesById), statusCounts = {};
    for (const n of nodes) statusCounts[n.displayStatus] = (statusCounts[n.displayStatus] || 0) + 1;
    return { totalNodes: nodes.length, rootCount: nodes.filter(n => !n.parentNodeId).length, statusCounts };
  }
  getSnapshot() {                                           // flat snapshot copy; tree hierarchy is reconstructed by the client
    return { nodesById: { ...this.nodesById }, recentEvents: [...this.recent], stats: this._stats(), generatedAt: this.tree.now(),
             sync: { stream: this.stream, kind: 'snapshot', revision: this.revision } };
  }
}

function accept(msg, lastRevision) {                        // client-side revision check per stream
  const { kind, revision, prevRevision } = msg.sync;
  if (kind === 'snapshot') return { apply: true, lastRevision: revision };
  if (lastRevision === undefined) return { resync: 'missing_snapshot' };   // live event arrived before snapshot
  if (revision <= lastRevision) return { skip: 'already_in_snapshot' };    // event already included in snapshot
  if (prevRevision !== lastRevision) return { resync: 'revision_gap' };    // missed one or more revisions
  return { apply: true, lastRevision: revision };
}

module.exports = { UiMirroring, accept };

// frame/bridge.js — ProcessTree event bridges (logging and node retention)
class Bridge {
  constructor(tree, onEvent) { Object.assign(this, { tree, onEvent, off: null }); }
  attach() { if (!this.off) this.off = this.tree.subscribe(this.onEvent); return this; }
  detach() { if (this.off) this.off(); this.off = null; return this; }
}

function loggerBridge(tree, sink) {
  return new Bridge(tree, event => {
    try { sink.log(`[${event.timestamp}] ${event.action} ${event.node.nodeId} (${event.node.status})`); }
    catch (_) { /* bridges must isolate their own errors */ }
  });
}

function retentionBridge(tree, { nodeType, namespace = null, keep = 20 }) {
  const finished = [];
  return new Bridge(tree, event => {
    try {
      const { node, action } = event;
      if (action === 'forgotten') return;
      if (node.nodeType !== nodeType) return;
      if (namespace && node.namespace !== namespace) return;
      if (!tree.isTerminal(node.status, node.namespace)) return;
      if (finished.includes(node.nodeId)) return;
      finished.push(node.nodeId);
      while (finished.length > keep) tree.forget(finished.shift());
    } catch (_) { /* bridges must isolate their own errors */ }
  });
}

module.exports = { Bridge, loggerBridge, retentionBridge };

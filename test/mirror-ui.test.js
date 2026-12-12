// test/mirror-ui.test.js — client-side MirrorKit & MirrorSkins tests (cards, tree outliner, UI state, escaping)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadUiModules(overrides = {}) {
  const kitsCode = fs.readFileSync(path.join(__dirname, '..', 'public', 'kits.js'), 'utf8');
  const skinsCode = fs.readFileSync(path.join(__dirname, '..', 'public', 'skins.js'), 'utf8');
  const mirrorCode = fs.readFileSync(path.join(__dirname, '..', 'public', 'mirror.js'), 'utf8');
  const sandbox = {
    window: {},
    URLSearchParams,
    ...overrides,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(kitsCode, sandbox);
  vm.runInNewContext(skinsCode, sandbox);
  vm.runInNewContext(mirrorCode, sandbox);
  return {
    kit: sandbox.MirrorKit,
    skins: sandbox.MirrorSkins,
    uiKits: sandbox.MirrorKits,
    mirrorCode,
    skinsCode,
    kitsCode,
  };
}

test('MirrorKit: partitionDoorInputs separates fromNode/id/version from user input fields', () => {
  const { kit } = loadUiModules();
  const passport = {
    input: {
      id: { required: true, fromNode: true },
      version: { type: 'number', fromNode: true },
      reason: { maxLength: 100, label: 'Reason' },
    },
  };
  const node = { payload: { id: 'S-1', version: 3 } };
  const { bound, promptFields } = kit.partitionDoorInputs(passport, node);
  assert.deepEqual({ ...bound }, { id: 'S-1', version: 3 });
  assert.deepEqual(Array.from(promptFields, ([k]) => k), ['reason']);
});

test('MirrorKit: preserves unsaved form input (dirtyForms ignoring version), setSkin, sendDoor, and saveFirst', () => {
  const { kit, mirrorCode } = loadUiModules();
  assert.equal(typeof kit.mountMirror, 'function');
  assert.equal(typeof kit.dirtyFormKey, 'function');
  assert.equal(
    kit.dirtyFormKey('Flows.edit', JSON.stringify({ id: 'F-1', version: 1 })),
    kit.dirtyFormKey('Flows.edit', JSON.stringify({ id: 'F-1', version: 2 })),
  );
  assert.match(mirrorCode, /dirtyForms/);
  assert.match(mirrorCode, /saveFirst/);
  assert.match(mirrorCode, /setSkin/);
  assert.match(mirrorCode, /sendDoor/);
  assert.match(mirrorCode, /step="1"/);
  assert.match(mirrorCode, /min="/);
  assert.match(mirrorCode, /max="/);
});

test('MirrorSkins: tree skin is pure and renders rows, connectors, collapse badges, drawer, and escaped HTML', () => {
  const { skins, uiKits, skinsCode } = loadUiModules();
  assert.deepEqual(Array.from(skins.list()), ['default', 'tree']);
  for (const forbidden of [/\bfetch\s*\(/, /\bEventSource\b/, /\bsetInterval\b/, /\bsetTimeout\b/, /\baddEventListener\b/]) {
    assert.doesNotMatch(skinsCode, forbidden);
  }

  const tree = skins.get('tree');
  assert.equal(tree.label, 'Tree');

  const root = {
    nodeId: 'checks_1',
    parentNodeId: null,
    nodeType: 'Checks',
    kind: 'entity',
    title: 'Root <script>alert(1)</script>',
    status: 'accepting',
    displayStatus: 'idle',
    updatedAt: '2026-01-01T00:00:00Z',
    payload: {
      total: 2,
      up: 1,
      progress_fields: ['percent'],
      percent: 75,
      note: '<img src=x onerror=alert(1)>',
    },
  };
  const child = {
    nodeId: 'checks_2',
    parentNodeId: 'checks_1',
    nodeType: 'Check',
    kind: 'entity',
    title: 'Child Branch',
    status: 'up',
    displayStatus: 'idle',
    updatedAt: '2026-01-01T00:01:00Z',
    payload: { recipientId: 'ops' },
  };
  const grandchild = {
    nodeId: 'checks_3',
    parentNodeId: 'checks_2',
    nodeType: 'AlertStep',
    kind: 'work',
    title: 'Leaf <script>xss</script>',
    status: '<script>bad</script>',
    displayStatus: 'completed',
    updatedAt: '2026-01-01T00:02:00Z',
    payload: { stage: 'done' },
  };

  const byParent = new Map([
    [null, [root]],
    ['checks_1', [child]],
    ['checks_2', [grandchild]],
    ['checks_3', []],
  ]);

  const collapsedSet = new Set();
  const detailSet = new Set();
  const helpers = {
    esc: t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    kit: uiKits.get('terminal').primitives,
    children: n => byParent.get(n ? n.nodeId : null) || [],
    isCollapsed: id => collapsedSet.has(id),
    isDetailOpen: id => detailSet.has(id),
    childCount: n => {
      const kids = byParent.get(n.nodeId) || [];
      return kids.reduce((sum, k) => sum + 1 + helpers.childCount(k), 0);
    },
    quickActions: n => (n.nodeId === 'checks_1' ? '<button type="button" class="door-btn" data-door="Checks.tick" data-bound="{}">Tick</button>' : ''),
    formActions: n => (n.nodeId === 'checks_1' ? '<form class="door-form" data-door="Checks.create" data-bound="{}"><input name="name"></form>' : ''),
    actions: () => '',
  };

  // 1. Expanded tree, closed drawers
  const htmlOpen = tree.renderRoot([root], helpers);
  assert.match(htmlOpen, /<ul class="tree-list"/);
  assert.match(htmlOpen, /<ul class="tree-children"/);
  assert.match(htmlOpen, /class="tree-row"/);
  assert.match(htmlOpen, /data-toggle-collapse="checks_1"[^>]*>▾</);
  assert.match(htmlOpen, /class="tree-leaf"/);
  assert.match(htmlOpen, /class="tree-quick-actions".*data-door="Checks\.tick"/);
  assert.match(htmlOpen, /data-toggle-detail="checks_1"/);
  assert.doesNotMatch(htmlOpen, /class="tree-drawer"/);
  assert.doesNotMatch(htmlOpen, /<script>/i);
  assert.doesNotMatch(htmlOpen, /<img src=x/i);

  // 2. Collapsed branch hides children and renders descendant count badge (+2)
  collapsedSet.add('checks_1');
  const htmlCollapsed = tree.renderRoot([root], helpers);
  assert.match(htmlCollapsed, /data-toggle-collapse="checks_1"[^>]*>▸</);
  assert.match(htmlCollapsed, /class="tree-count"[^>]*>\+2<\/span>/);
  assert.doesNotMatch(htmlCollapsed, /<ul class="tree-children"/);

  // 3. Open detail drawer renders payload <dl> and form actions
  collapsedSet.delete('checks_1');
  detailSet.add('checks_1');
  const htmlDrawer = tree.renderRoot([root], helpers);
  assert.match(htmlDrawer, /class="tree-drawer"/);
  assert.match(htmlDrawer, /<dl class="payload"/);
  assert.match(htmlDrawer, /class="tree-drawer-actions".*data-door="Checks\.create"/);
  assert.doesNotMatch(htmlDrawer, /<script>/i);
});

test('MirrorKit: resolveInitialSkin prioritizes URL ?skin=, then localStorage, then page default', () => {
  const storage = new Map([['mirror:skin:checks', 'default']]);
  const { kit, skins } = loadUiModules({
    location: { search: '?skin=tree' },
    localStorage: { getItem: k => storage.get(k) || null },
  });
  assert.equal(kit.resolveInitialSkin('default', 'checks', skins), 'tree');

  const { kit: kit2, skins: skins2 } = loadUiModules({
    location: { search: '?skin=unknown' },
    localStorage: { getItem: k => (k === 'mirror:skin:checks' ? 'tree' : null) },
  });
  assert.equal(kit2.resolveInitialSkin('default', 'checks', skins2), 'tree');
  assert.equal(kit2.resolveInitialSkin('tree', 'other', skins2), 'tree');
});

test('MirrorKit: mountMirror manages uiState collapse/detail toggles and prunes forgottenIds without SSE reconnect', async () => {
  const savedStorage = new Map();
  let eventSourceCount = 0;
  let lastEs = null;

  class FakeEventSource {
    constructor() {
      eventSourceCount += 1;
      lastEs = this;
    }
    close() {}
  }

  const snap = {
    sync: { stream: 'mirror-checks', kind: 'snapshot', revision: 2 },
    nodesById: {
      checks_1: {
        nodeId: 'checks_1',
        parentNodeId: null,
        nodeType: 'Checks',
        kind: 'entity',
        title: 'Checks Root',
        status: 'accepting',
        displayStatus: 'idle',
        payload: { total: 1, doors: ['Checks.tick'] },
      },
      checks_2: {
        nodeId: 'checks_2',
        parentNodeId: 'checks_1',
        nodeType: 'Check',
        kind: 'entity',
        title: 'API Heartbeat',
        status: 'up',
        displayStatus: 'idle',
        payload: { id: 'C-1', version: 1, recipientId: 'ops', doors: [] },
      },
    },
    recentEvents: [],
    stats: { totalNodes: 2, rootCount: 1, statusCounts: { idle: 2 } },
  };

  const listeners = {};
  const container = {
    dataset: {},
    innerHTML: '',
    addEventListener(type, fn) { listeners[type] = fn; },
    removeEventListener(type) { delete listeners[type]; },
    querySelectorAll() { return []; },
    contains() { return false; },
  };

  const { kit, skins, uiKits } = loadUiModules({
    EventSource: FakeEventSource,
    fetch: async () => ({ json: async () => snap }),
    localStorage: {
      getItem: k => savedStorage.get(k) || null,
      setItem: (k, v) => savedStorage.set(k, v),
    },
  });

  const mounted = kit.mountMirror(container, {
    namespace: 'checks',
    doors: {
      'Checks.tick': { name: 'Checks.tick', title: 'Run tick', method: 'POST', path: '/api/checks/tick', permission: 'checks.write', input: {} },
    },
    skin: 'tree',
    skins,
    kit: 'terminal',
    kits: uiKits,
  });

  await lastEs.onopen();
  assert.equal(eventSourceCount, 1);
  assert.equal(container.dataset.skin, 'tree');
  assert.equal(container.dataset.kit, 'terminal');
  assert.match(container.innerHTML, /API Heartbeat/);
  assert.doesNotMatch(container.innerHTML, /class="tree-drawer"/);

  // Toggle collapse on checks_1
  await listeners.click({
    target: { closest: sel => (sel === '[data-toggle-collapse]' ? { dataset: { toggleCollapse: 'checks_1' } } : null) },
  });
  assert.equal(eventSourceCount, 1);
  assert.doesNotMatch(container.innerHTML, /API Heartbeat/);
  assert.match(container.innerHTML, /class="tree-count"[^>]*>\+1<\/span>/);

  // Toggle detail drawer on checks_2 after expanding checks_1
  await listeners.click({
    target: { closest: sel => (sel === '[data-toggle-collapse]' ? { dataset: { toggleCollapse: 'checks_1' } } : null) },
  });
  await listeners.click({
    target: { closest: sel => (sel === '[data-toggle-detail]' ? { dataset: { toggleDetail: 'checks_2' } } : null) },
  });
  assert.match(container.innerHTML, /class="tree-drawer"/);

  // Live SSE node_forgotten removes checks_2 and clears its uiState
  lastEs.onmessage({
    data: JSON.stringify({
      event_id: 'bcast.ui_mirroring.node_forgotten',
      forgottenIds: ['checks_2'],
      event: { action: 'forgotten', nodeId: 'checks_2' },
      stats: { totalNodes: 1, rootCount: 1, statusCounts: { idle: 1 } },
      sync: { stream: 'mirror-checks', kind: 'live', revision: 3, prevRevision: 2 },
    }),
  });
  assert.doesNotMatch(container.innerHTML, /API Heartbeat/);
  assert.doesNotMatch(container.innerHTML, /class="tree-drawer"/);

  // If checks_2 is re-added in a subsequent node_changed, its drawer does not stay stuck open
  lastEs.onmessage({
    data: JSON.stringify({
      event_id: 'bcast.ui_mirroring.node_changed',
      node: snap.nodesById.checks_2,
      event: { action: 'created', nodeId: 'checks_2' },
      stats: snap.stats,
      sync: { stream: 'mirror-checks', kind: 'live', revision: 4, prevRevision: 3 },
    }),
  });
  assert.match(container.innerHTML, /API Heartbeat/);
  assert.doesNotMatch(container.innerHTML, /class="tree-drawer"/);

  // Switch skin and persist choice
  mounted.setSkin('default');
  assert.equal(mounted.getSkin(), 'default');
  assert.equal(savedStorage.get('mirror:skin:checks'), 'default');
  assert.equal(container.dataset.skin, 'default');
  assert.match(container.innerHTML, /class="node kind-entity/);

  mounted.unmount();
  assert.equal(container.innerHTML, '');
});

test('kits.css defines tree layout and connector rules', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'kits.css'), 'utf8');
  assert.match(css, /\.tree-list/);
  assert.match(css, /\.tree-row/);
  assert.match(css, /\.tree-children\s*>\s*\.tree-item::before/);
  assert.match(css, /\.tree-children\s*>\s*\.tree-item:last-child::before/);
  assert.match(css, /\.tree-children\s*>\s*\.tree-item::after/);
});

test('MirrorKit: dirtyForms restores unsaved form draft across branch collapse/expand and version bump', async () => {
  let lastEs = null;
  class FakeEventSource {
    constructor() { lastEs = this; }
    close() {}
  }

  let currentVersion = 1;
  let draftInput = { name: 'note', value: '' };
  const makeSnap = () => ({
    sync: { stream: 'mirror-checks', kind: 'snapshot', revision: 1 },
    nodesById: {
      root_1: {
        nodeId: 'root_1',
        parentNodeId: null,
        nodeType: 'Root',
        kind: 'entity',
        title: 'Root',
        status: 'accepting',
        displayStatus: 'idle',
        payload: { doors: [] },
      },
      child_2: {
        nodeId: 'child_2',
        parentNodeId: 'root_1',
        nodeType: 'Check',
        kind: 'entity',
        title: 'Check 1',
        status: 'up',
        displayStatus: 'idle',
        payload: { id: 'C-1', version: currentVersion, doors: ['Checks.ping'] },
      },
    },
    recentEvents: [],
    stats: { totalNodes: 2, rootCount: 1, statusCounts: { idle: 2 } },
  });

  const listeners = {};
  const container = {
    dataset: {},
    innerHTML: '',
    addEventListener(type, fn) { listeners[type] = fn; },
    removeEventListener(type) { delete listeners[type]; },
    querySelectorAll(sel) {
      if (sel === 'form[data-door]' && /<form class="door-form"/.test(this.innerHTML)) {
        return [{
          dataset: { door: 'Checks.ping', bound: JSON.stringify({ id: 'C-1', version: currentVersion }) },
          elements: { namedItem: k => (k === 'note' ? draftInput : null) },
        }];
      }
      return [];
    },
    contains() { return false; },
  };

  const { kit, skins, uiKits } = loadUiModules({
    EventSource: FakeEventSource,
    fetch: async () => ({ json: async () => makeSnap() }),
    FormData: function FakeFormData(form) {
      return [['note', form.elements.namedItem('note').value]];
    },
  });

  kit.mountMirror(container, {
    namespace: 'checks',
    doors: {
      'Checks.ping': {
        name: 'Checks.ping',
        title: 'Ping',
        method: 'POST',
        path: '/api/checks/ping',
        permission: 'checks.write',
        input: {
          id: { required: true, fromNode: true },
          version: { type: 'number', fromNode: true },
          note: { label: 'Note', maxLength: 100 },
        },
      },
    },
    skin: 'tree',
    skins,
    kit: 'terminal',
    kits: uiKits,
  });

  await lastEs.onopen();
  // Open detail drawer on child_2 and simulate user typing into form
  await listeners.click({
    target: { closest: sel => (sel === '[data-toggle-detail]' ? { dataset: { toggleDetail: 'child_2' } } : null) },
  });
  assert.match(container.innerHTML, /<form class="door-form"/);
  draftInput.value = 'investigating latency';
  listeners.input({
    target: {
      matches: () => false,
      closest: sel => (sel === 'form[data-door]' ? container.querySelectorAll('form[data-door]')[0] : null),
    },
  });

  // Collapse parent root_1 (form leaves DOM)
  await listeners.click({
    target: { closest: sel => (sel === '[data-toggle-collapse]' ? { dataset: { toggleCollapse: 'root_1' } } : null) },
  });
  assert.doesNotMatch(container.innerHTML, /<form class="door-form"/);

  // Concurrent SSE update bumps version from 1 -> 2 while collapsed
  currentVersion = 2;
  lastEs.onmessage({
    data: JSON.stringify({
      event_id: 'bcast.ui_mirroring.node_changed',
      node: makeSnap().nodesById.child_2,
      event: { action: 'updated', nodeId: 'child_2' },
      stats: makeSnap().stats,
      sync: { stream: 'mirror-checks', kind: 'live', revision: 2, prevRevision: 1 },
    }),
  });

  // Reset input field object to simulate fresh DOM <input> on re-expand
  draftInput = { name: 'note', value: '' };
  await listeners.click({
    target: { closest: sel => (sel === '[data-toggle-collapse]' ? { dataset: { toggleCollapse: 'root_1' } } : null) },
  });
  assert.match(container.innerHTML, /<form class="door-form"/);
  assert.equal(draftInput.value, 'investigating latency');
});

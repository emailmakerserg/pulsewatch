// public/skins.js — view registry, default card skin, and collapsible file-tree outliner skin
(function (global) {
  const registry = new Map();
  const skins = {
    register(id, skin) {
      if (typeof skin.renderNode !== 'function') throw new Error(`skin "${id}" must provide renderNode`);
      registry.set(id, skin);
    },
    get: id => registry.get(id) || null,
    list: () => [...registry.keys()],
  };

  function renderPayload(payload, esc, kit) {
    if (!payload || typeof payload !== 'object') return '';
    const progressFields = Array.isArray(payload.progress_fields) ? payload.progress_fields : [];
    const entries = Object.entries(payload)
      .filter(([k, v]) => v !== null && v !== undefined && k !== 'doors' && k !== 'progress_fields')
      .slice(0, 10);
    if (!entries.length) return '';
    return `<dl class="payload">${entries.map(([k, v]) => {
      if (progressFields.includes(k) && typeof v === 'number') {
        const pct = Math.max(0, Math.min(100, v));
        const bar = kit?.progress ? kit.progress({ key: k, value: pct }, esc) : `<progress value="${pct}" max="100"></progress> ${pct}%`;
        return `<dt>${esc(k)}</dt><dd>${bar}</dd>`;
      }
      const raw = typeof v === 'object' ? JSON.stringify(v) : String(v);
      const short = raw.length > 160 ? raw.slice(0, 160) + '…' : raw;
      return `<dt>${esc(k)}</dt><dd title="${esc(raw)}">${esc(short)}</dd>`;
    }).join('')}</dl>`;
  }

  const SUMMARY_SKIP = new Set(['doors', 'progress_fields', 'id', 'version', 'trace', 'state', 'title', 'name', 'errorStack', 'etag', 'url']);

  function renderInlineSummary(node, esc, kit) {
    const payload = node.payload;
    if (!payload || typeof payload !== 'object') return '';
    const progressFields = Array.isArray(payload.progress_fields) ? payload.progress_fields : [];
    const parts = [];

    for (const key of progressFields) {
      if (typeof payload[key] === 'number' && parts.length < 2) {
        const pct = Math.max(0, Math.min(100, payload[key]));
        const bar = kit?.progress ? kit.progress({ key, value: pct }, esc) : `${pct}%`;
        parts.push(`<span class="tree-metric tree-metric-prog"><span class="tree-k">${esc(key)}</span> ${bar}</span>`);
      }
    }

    for (const [k, v] of Object.entries(payload)) {
      if (parts.length >= 4) break;
      if (v === null || v === undefined) continue;
      if (SUMMARY_SKIP.has(k) || k === node.status || progressFields.includes(k)) continue;
      if (typeof v === 'object') continue;
      const str = String(v);
      if (!str.length) continue;
      const short = str.length > 24 ? str.slice(0, 23) + '…' : str;
      parts.push(`<span class="tree-metric" title="${esc(k)}: ${esc(str)}"><span class="tree-k">${esc(k)}</span> <span class="tree-v">${esc(short)}</span></span>`);
    }

    return parts.length ? `<span class="tree-summary">${parts.join('')}</span>` : '';
  }

  skins.register('default', {
    label: 'Cards',
    renderNode(node, helpers) {
      const { esc, children, actions, kit } = helpers;
      const kids = children(node);
      const ds = node.displayStatus || 'unknown';
      const cls = `node kind-${esc(node.kind)} st-${esc(ds)}`;
      const badge = kit?.statusBadge
        ? kit.statusBadge({ status: node.status, displayStatus: ds }, esc)
        : `<span class="badge st-${esc(ds)}">${esc(node.status)}</span>`;
      return `<div class="${cls}" data-node="${esc(node.nodeId)}">
        <div class="node-head">
          <span class="node-title">${esc(node.title)}</span>
          ${badge}
        </div>
        <div class="node-meta">${esc(node.nodeType)} · ${esc(node.updatedAt || '')}</div>
        ${renderPayload(node.payload, esc, kit)}
        <div class="node-actions">${actions(node)}</div>
        ${kids.length ? `<div class="node-children">${kids.map(k => this.renderNode(k, helpers)).join('')}</div>` : ''}
      </div>`;
    },
  });

  skins.register('tree', {
    label: 'Tree',
    renderRoot(roots, helpers) {
      if (!roots.length) return '<p class="empty">No nodes yet</p>';
      return `<ul class="tree-list" role="tree">${roots.map(r => this.renderNode(r, helpers)).join('')}</ul>`;
    },
    renderNode(node, helpers) {
      const { esc, children, actions, quickActions, formActions, kit, isCollapsed, isDetailOpen, childCount } = helpers;
      const kids = children(node);
      const collapsed = typeof isCollapsed === 'function' ? isCollapsed(node.nodeId) : false;
      const detailOpen = typeof isDetailOpen === 'function' ? isDetailOpen(node.nodeId) : false;
      const totalKids = typeof childCount === 'function' ? childCount(node) : kids.length;
      const ds = node.displayStatus || 'unknown';
      const badge = kit?.statusBadge
        ? kit.statusBadge({ status: node.status, displayStatus: ds }, esc)
        : `<span class="badge st-${esc(ds)}">${esc(node.status)}</span>`;
      const quickHtml = typeof quickActions === 'function' ? quickActions(node) : '';
      const drawerActionsHtml = typeof formActions === 'function'
        ? formActions(node)
        : (typeof actions === 'function' ? actions(node) : '');
      const payloadHtml = renderPayload(node.payload, esc, kit);
      const hasDrawer = Boolean(payloadHtml || drawerActionsHtml);
      const formCount = drawerActionsHtml ? (drawerActionsHtml.match(/<form\b/g) || []).length : 0;
      const detailLabel = drawerActionsHtml ? (formCount > 0 ? `Actions (${formCount})` : 'Actions') : 'Details';

      const toggleHtml = kids.length
        ? `<button type="button" class="tree-toggle" data-toggle-collapse="${esc(node.nodeId)}" aria-expanded="${collapsed ? 'false' : 'true'}" aria-label="${collapsed ? 'Expand branch' : 'Collapse branch'}">${collapsed ? '▸' : '▾'}</button>`
        : `<span class="tree-leaf" aria-hidden="true"></span>`;
      const countBadge = kids.length && collapsed
        ? `<span class="tree-count" title="${esc(totalKids)} hidden items">+${esc(totalKids)}</span>`
        : '';
      const detailBtn = hasDrawer
        ? `<button type="button" class="tree-detail-btn${detailOpen ? ' active' : ''}" data-toggle-detail="${esc(node.nodeId)}" aria-expanded="${detailOpen ? 'true' : 'false'}" title="Toggle details and actions">${esc(detailLabel)}</button>`
        : '';
      const summaryHtml = renderInlineSummary(node, esc, kit);

      const drawerHtml = detailOpen && hasDrawer
        ? `<div class="tree-drawer">
            <div class="tree-drawer-meta">${esc(node.nodeType)} · ${esc(node.nodeId)}${node.updatedAt ? ` · ${esc(node.updatedAt)}` : ''}</div>
            ${payloadHtml}
            ${drawerActionsHtml ? `<div class="tree-drawer-actions">${drawerActionsHtml}</div>` : ''}
          </div>`
        : '';
      const kidsHtml = kids.length && !collapsed
        ? `<ul class="tree-children" role="group">${kids.map(k => this.renderNode(k, helpers)).join('')}</ul>`
        : '';

      const expandedAttr = kids.length ? ` aria-expanded="${collapsed ? 'false' : 'true'}"` : '';
      return `<li class="tree-item kind-${esc(node.kind)} st-${esc(ds)}" role="treeitem"${expandedAttr} data-node="${esc(node.nodeId)}">
        <div class="tree-row">
          <span class="tree-row-main">
            ${toggleHtml}
            <span class="tree-st-pip st-${esc(ds)}" aria-hidden="true"></span>
            <span class="tree-title" title="${esc(node.title)}">${esc(node.title)}</span>
            <span class="tree-type">${esc(node.nodeType)}</span>
            ${summaryHtml}
          </span>
          <span class="tree-row-end">
            ${countBadge}
            ${badge}
            ${quickHtml ? `<span class="tree-quick-actions">${quickHtml}</span>` : ''}
            ${detailBtn}
          </span>
        </div>
        ${drawerHtml}
        ${kidsHtml}
      </li>`;
    },
  });

  global.MirrorSkins = skins;
})(window);

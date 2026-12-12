// public/mirror.js — live SSE state mirror, action form renderer, ephemeral UI state, and theme host
(function (global) {
  function accept(msg, lastRevision) {
    const { kind, revision, prevRevision } = msg.sync;
    if (kind === 'snapshot') return { apply: true, lastRevision: revision };
    if (lastRevision === undefined) return { resync: 'missing_snapshot' };
    if (revision <= lastRevision) return { skip: 'already_in_snapshot' };
    if (prevRevision !== lastRevision) return { resync: 'revision_gap' };
    return { apply: true, lastRevision: revision };
  }

  function partitionDoorInputs(passport, node) {
    const bound = {}, promptFields = [], payload = node.payload || {};
    for (const [key, rule] of Object.entries(passport.input || {})) {
      const canBind = rule.fromNode || key === 'id' || key === 'version';
      if (canBind && payload[key] !== undefined) bound[key] = payload[key];
      else promptFields.push([key, rule]);
    }
    return { bound, promptFields };
  }

  function dirtyFormKey(doorName, boundAttr) {
    try {
      const obj = JSON.parse(boundAttr || '{}');
      delete obj.version;
      return `${doorName}:${JSON.stringify(obj)}`;
    } catch (_) {
      return `${doorName}:${boundAttr || '{}'}`;
    }
  }

  function resolveInitialKit(defaultKit, namespace, kits) {
    const fallback = defaultKit || 'default';
    try {
      const fromUrl = new URLSearchParams(global.location?.search || '').get('kit');
      if (fromUrl && kits?.get(fromUrl)?.id === fromUrl) return fromUrl;
    } catch (_) {}
    try {
      const saved = global.localStorage?.getItem(`mirror:kit:${namespace || 'system'}`);
      if (saved && kits?.get(saved)?.id === saved) return saved;
    } catch (_) {}
    return fallback;
  }

  function resolveInitialSkin(defaultSkin, namespace, skins) {
    const fallback = defaultSkin || 'default';
    try {
      const fromUrl = new URLSearchParams(global.location?.search || '').get('skin');
      if (fromUrl && skins?.get(fromUrl)) return fromUrl;
    } catch (_) {}
    try {
      const saved = global.localStorage?.getItem(`mirror:skin:${namespace || 'system'}`);
      if (saved && skins?.get(saved)) return saved;
    } catch (_) {}
    return fallback;
  }

  function mountMirror(container, { stream, namespace = null, doors = {}, actor = null, skin = 'default', skins = global.MirrorSkins, kit = 'default', kits = global.MirrorKits }) {
    const initialKit = resolveInitialKit(kit, namespace, kits);
    const initialSkin = resolveInitialSkin(skin, namespace, skins);
    const state = { nodesById: {}, recent: [], stats: null, lastRevision: undefined, loading: false, buffer: [], skin: initialSkin, kit: initialKit, link: 'disconnected', receipt: '' };
    const dirtyForms = new Map();
    const uiState = { collapsed: new Set(), detailsOpen: new Set() };
    const streamUrl = stream || (namespace ? `/api/mirror-${namespace}` : '/api/ui-mirroring');
    const esc = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const born = n => Number(n.nodeId.slice(n.nodeId.lastIndexOf('_') + 1));
    const allowed = door => !actor || !actor.rights || actor.rights.includes(door.permission);
    const children = parent => Object.values(state.nodesById)
      .filter(n => n.parentNodeId === (parent ? parent.nodeId : null))
      .sort((a, b) => born(a) - born(b));
    const childCount = (node, seen = new Set()) => {
      if (!node || seen.has(node.nodeId)) return 0;
      seen.add(node.nodeId);
      const kids = children(node);
      let count = kids.length;
      for (const k of kids) count += childCount(k, seen);
      return count;
    };

    const activeKit = () => kits?.get(state.kit)?.primitives || null;

    const applyThemeAttrs = () => {
      if (container?.dataset) {
        container.dataset.kit = state.kit;
        container.dataset.skin = state.skin;
      }
      if (typeof document !== 'undefined' && document.body?.dataset) document.body.dataset.kit = state.kit;
    };
    applyThemeAttrs();

    const isFormDoor = (doorName, node) => {
      const door = doors[doorName];
      if (!door || !allowed(door)) return false;
      return partitionDoorInputs(door, node).promptFields.length > 0;
    };

    const nodeDoors = node => (Array.isArray(node.payload?.doors)
      ? node.payload.doors.filter(name => doors[name] && allowed(doors[name]))
      : []);

    const renderDoor = (doorName, node, opts = {}) => {
      const door = doors[doorName];
      if (!door || !allowed(door)) return '';
      const part = partitionDoorInputs(door, node);
      const bound = { ...part.bound, ...(opts.preset || {}) };
      const presetKeys = new Set(Object.keys(opts.preset || {}));
      const promptFields = part.promptFields.filter(([key, rule]) => {
        if (presetKeys.has(key)) return false;
        if (opts.hideOptional && !rule.required) return false;
        return true;
      });
      const boundAttr = esc(JSON.stringify(bound));
      const extraCls = opts.className ? ` ${esc(opts.className)}` : '';
      const titleText = opts.label || door.title;
      const btnLabel = esc(titleText);
      const primitives = activeKit();
      if (!promptFields.length) {
        const saveFirstAttr = opts.saveFirst ? ` data-save-first="${esc(opts.saveFirst)}"` : '';
        if (primitives?.actionButton) {
          return primitives.actionButton({ doorName, title: titleText, boundAttr, extraCls, saveFirstAttr }, esc);
        }
        return `<button type="button" class="door-btn${extraCls}" data-door="${esc(doorName)}" data-bound="${boundAttr}"${saveFirstAttr}>${btnLabel}</button>`;
      }
      const payload = node.payload || {};
      const fieldsHtml = promptFields.map(([key, rule]) => {
        const labelText = rule.label || key;
        const preVal = opts.prefill && payload[key] !== undefined && payload[key] !== null ? String(payload[key]) : '';
        if (primitives?.field) {
          return primitives.field({ key, label: labelText, rule, preVal, prefill: Boolean(opts.prefill) }, esc);
        }
        const label = esc(labelText), req = rule.required ? 'required' : '';
        if (Array.isArray(rule.oneOf)) {
          const optsHtml = rule.oneOf.map(v => `<option value="${esc(v)}" ${preVal === String(v) ? 'selected' : ''}>${esc(v)}</option>`).join('');
          return `<label><span>${label}</span><select name="${esc(key)}" ${req}>${optsHtml}</select></label>`;
        }
        if (rule.multiline) {
          const maxLen = rule.maxLength ? `maxlength="${esc(rule.maxLength)}"` : '';
          return `<label class="field-wide"><span>${label}</span><textarea name="${esc(key)}" rows="3" ${maxLen} ${req}>${esc(preVal)}</textarea></label>`;
        }
        const type = rule.type === 'number' ? 'number' : rule.type === 'date' ? 'date' : 'text';
        const maxLen = rule.maxLength ? `maxlength="${esc(rule.maxLength)}"` : '';
        const numAttrs = rule.type === 'number'
          ? `${rule.min !== undefined ? `min="${esc(rule.min)}" ` : ''}${rule.max !== undefined ? `max="${esc(rule.max)}" ` : ''}${rule.integer ? 'step="1" ' : ''}`
          : '';
        const valAttr = opts.prefill ? `value="${esc(preVal)}"` : '';
        return `<label><span>${label}</span><input name="${esc(key)}" type="${type}" ${numAttrs}${maxLen} ${valAttr} ${req}></label>`;
      }).join(' ');
      return `<form class="door-form${extraCls}" data-door="${esc(doorName)}" data-bound="${boundAttr}">${fieldsHtml}<button type="submit">${btnLabel}</button></form>`;
    };

    const render = () => {
      applyThemeAttrs();
      const primitives = activeKit();
      const renderer = skins.get(state.skin) || skins.get('default');
      const helpers = {
        esc,
        actor,
        kit: primitives,
        children,
        nodes: () => Object.values(state.nodesById),
        isCollapsed: id => uiState.collapsed.has(id),
        isDetailOpen: id => uiState.detailsOpen.has(id),
        childCount,
        renderDoor: (doorName, node, opts) => (
          node && Array.isArray(node.payload?.doors) && node.payload.doors.includes(doorName)
            ? renderDoor(doorName, node, opts)
            : ''
        ),
        actions: node => nodeDoors(node).map(name => renderDoor(name, node)).filter(Boolean).join(' '),
        quickActions: node => nodeDoors(node).filter(name => !isFormDoor(name, node)).map(name => renderDoor(name, node)).filter(Boolean).join(' '),
        formActions: node => nodeDoors(node).filter(name => isFormDoor(name, node)).map(name => renderDoor(name, node)).filter(Boolean).join(' '),
      };
      const roots = children(null);
      const counts = state.stats?.statusCounts
        ? Object.entries(state.stats.statusCounts).map(([k, v]) => `<span class="stat st-${esc(k)}">${esc(k)}: ${v}</span>`).join(' ')
        : '';
      const bodyHtml = typeof renderer.renderRoot === 'function'
        ? renderer.renderRoot(roots, helpers)
        : (roots.length ? roots.map(n => renderer.renderNode(n, helpers)).join('') : '<p class="empty">No nodes yet</p>');
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      const activeForm = activeEl && container.contains?.(activeEl) ? activeEl.closest?.('form[data-door]') : null;
      const focusKey = activeForm && activeEl.name
        ? { fk: dirtyFormKey(activeForm.dataset.door, activeForm.dataset.bound), name: activeEl.name, selStart: activeEl.selectionStart, selEnd: activeEl.selectionEnd }
        : null;
      const toggleFocus = activeEl && container.contains?.(activeEl)
        ? (activeEl.dataset?.toggleCollapse ? { attr: 'data-toggle-collapse', key: 'toggleCollapse', id: activeEl.dataset.toggleCollapse }
          : activeEl.dataset?.toggleDetail ? { attr: 'data-toggle-detail', key: 'toggleDetail', id: activeEl.dataset.toggleDetail }
          : null)
        : null;
      const skinList = typeof skins?.list === 'function' ? skins.list() : [];
      const skinSwitcher = skinList.length > 1
        ? `<span class="skin-switcher">${skinList.map(id => {
            const label = skins.get(id)?.label || id;
            const active = id === state.skin ? ' active' : '';
            return `<button type="button" class="skin-btn${active}" data-skin="${esc(id)}">${esc(label)}</button>`;
          }).join('')}</span>`
        : '';
      const kitList = typeof kits?.list === 'function' ? kits.list() : [];
      const kitSwitcher = kitList.length > 1
        ? `<select class="kit-select" data-kit-select="1" aria-label="Theme">${kitList.map(k => `<option value="${esc(k.id)}" ${k.id === state.kit ? 'selected' : ''}>${esc(k.label)}</option>`).join('')}</select>`
        : '';
      const connHtml = primitives?.connection ? primitives.connection({ link: state.link }, esc) : `<span class="link">${esc(state.link)}</span>`;
      const receiptHtml = primitives?.receipt
        ? primitives.receipt({ text: state.receipt }, esc)
        : (state.receipt ? `<div class="receipt">${esc(state.receipt)}</div>` : '');

      container.innerHTML = `<div class="mirror-head">
        <div><b>${esc(namespace || 'system')}</b> ${connHtml} ${counts}</div>
        <div class="mirror-controls">${skinSwitcher}${kitSwitcher}<button type="button" data-resync="1">Refresh</button></div>
      </div>
      ${receiptHtml}
      <div class="mirror-tree">${bodyHtml}</div>`;

      for (const form of container.querySelectorAll('form[data-door]')) {
        const fk = dirtyFormKey(form.dataset.door, form.dataset.bound);
        const saved = dirtyForms.get(fk);
        if (saved) {
          for (const [k, v] of Object.entries(saved)) {
            const el = form.elements.namedItem(k);
            if (el && 'value' in el) el.value = v;
          }
        }
        if (focusKey && fk === focusKey.fk) {
          const el = form.elements.namedItem(focusKey.name);
          if (el && typeof el.focus === 'function') {
            el.focus();
            if (typeof focusKey.selStart === 'number' && typeof el.setSelectionRange === 'function') {
              try { el.setSelectionRange(focusKey.selStart, focusKey.selEnd); } catch (_) {}
            }
          }
        }
      }

      if (toggleFocus) {
        for (const el of container.querySelectorAll(`[${toggleFocus.attr}]`)) {
          if (el.dataset?.[toggleFocus.key] === toggleFocus.id) {
            if (typeof el.focus === 'function') el.focus();
            break;
          }
        }
      }
    };

    const sendDoor = async (doorName, raw) => {
      const door = doors[doorName];
      if (!door) return { ok: false };
      const url = door.method === 'GET' ? `${door.path}?${new URLSearchParams(raw)}` : door.path;
      const opts = door.method === 'GET' ? { method: 'GET' } : { method: door.method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(raw) };
      const env = await (await fetch(url, opts)).json();
      state.receipt = env.ok ? `${door.title}: ${JSON.stringify(env.receipt)}` : `${door.title}: rejected (${env.code}) — ${JSON.stringify(env.detail)}`;
      render();
      return env;
    };

    const setSkin = id => {
      if (!skins?.get(id)) return;
      state.skin = id;
      try { global.localStorage?.setItem(`mirror:skin:${namespace || 'system'}`, id); } catch (_) {}
      render();
    };
    const getSkin = () => state.skin;
    const setKit = id => {
      if (!kits?.get(id)) return;
      state.kit = id;
      try { global.localStorage?.setItem(`mirror:kit:${namespace || 'system'}`, id); } catch (_) {}
      render();
    };
    const getKit = () => state.kit;

    const onInput = e => {
      if (e.target.matches('select[data-kit-select]')) { setKit(e.target.value); return; }
      const form = e.target.closest('form[data-door]');
      if (!form) return;
      const fk = dirtyFormKey(form.dataset.door, form.dataset.bound);
      dirtyForms.set(fk, Object.fromEntries(new FormData(form)));
    };
    const onClick = async e => {
      if (e.target.closest('button[data-resync]')) { resync(); return; }
      const skinBtn = e.target.closest('button[data-skin]');
      if (skinBtn) { setSkin(skinBtn.dataset.skin); return; }
      const collapseBtn = e.target.closest('[data-toggle-collapse]');
      if (collapseBtn) {
        const id = collapseBtn.dataset.toggleCollapse;
        if (uiState.collapsed.has(id)) uiState.collapsed.delete(id);
        else uiState.collapsed.add(id);
        render();
        return;
      }
      const detailBtn = e.target.closest('[data-toggle-detail]');
      if (detailBtn) {
        const id = detailBtn.dataset.toggleDetail;
        if (uiState.detailsOpen.has(id)) uiState.detailsOpen.delete(id);
        else uiState.detailsOpen.add(id);
        render();
        return;
      }
      const btn = e.target.closest('button[data-door]');
      if (!btn || btn.closest('form')) return;
      const saveFirst = btn.dataset.saveFirst;
      if (saveFirst) {
        const form = container.querySelector(`form[data-door="${CSS.escape(saveFirst)}"]`);
        if (form) {
          const fk = dirtyFormKey(form.dataset.door, form.dataset.bound);
          if (dirtyForms.has(fk)) {
            const rawSave = { ...JSON.parse(form.dataset.bound || '{}'), ...Object.fromEntries(new FormData(form)) };
            const savedEnv = await sendDoor(saveFirst, rawSave);
            if (!savedEnv?.ok) return;
            dirtyForms.delete(fk);
          }
        }
      }
      sendDoor(btn.dataset.door, JSON.parse(btn.dataset.bound || '{}'));
    };
    const onSubmit = async e => {
      const form = e.target.closest('form[data-door]');
      if (!form) return;
      e.preventDefault();
      const fk = dirtyFormKey(form.dataset.door, form.dataset.bound);
      const raw = { ...JSON.parse(form.dataset.bound || '{}'), ...Object.fromEntries(new FormData(form)) };
      const env = await sendDoor(form.dataset.door, raw);
      if (env?.ok) dirtyForms.delete(fk);
    };
    container.addEventListener('input', onInput);
    container.addEventListener('change', onInput);
    container.addEventListener('click', onClick);
    container.addEventListener('submit', onSubmit);

    const pruneUiState = () => {
      for (const id of uiState.collapsed) if (!Object.hasOwn(state.nodesById, id)) uiState.collapsed.delete(id);
      for (const id of uiState.detailsOpen) if (!Object.hasOwn(state.nodesById, id)) uiState.detailsOpen.delete(id);
    };

    const apply = msg => {
      if (msg.sync.kind === 'snapshot') {
        state.nodesById = { ...msg.nodesById };
        state.recent = [...msg.recentEvents];
        pruneUiState();
      } else {
        if (msg.node) state.nodesById[msg.node.nodeId] = msg.node;
        for (const id of msg.forgottenIds || []) {
          delete state.nodesById[id];
          uiState.collapsed.delete(id);
          uiState.detailsOpen.delete(id);
        }
        state.recent = [...state.recent, msg.event].slice(-50);
      }
      state.stats = msg.stats;
    };
    const take = msg => {
      if (state.loading) { state.buffer.push(msg); return; }
      const v = accept(msg, state.lastRevision);
      if (v.resync) { resync(); return; }
      if (v.skip) return;
      state.lastRevision = v.lastRevision;
      apply(msg);
      render();
    };
    const resync = async () => {
      if (state.loading) return;
      state.loading = true; state.link = 'syncing...'; render();
      try {
        const snap = await (await fetch(streamUrl)).json();
        state.loading = false; state.link = 'connected';
        take(snap);
        for (const msg of state.buffer.splice(0)) take(msg);
      } catch (_) { state.loading = false; state.link = 'disconnected'; render(); }
    };

    const live = new EventSource(`${streamUrl}/live`);
    live.onopen = resync;
    live.onmessage = e => take(JSON.parse(e.data));
    live.onerror = () => { state.link = 'disconnected'; state.lastRevision = undefined; render(); };

    return {
      resync,
      setSkin,
      getSkin,
      setKit,
      getKit,
      sendDoor,
      unmount() {
        live.close();
        uiState.collapsed.clear();
        uiState.detailsOpen.clear();
        dirtyForms.clear();
        container.removeEventListener('input', onInput);
        container.removeEventListener('change', onInput);
        container.removeEventListener('click', onClick);
        container.removeEventListener('submit', onSubmit);
        container.innerHTML = '';
      },
    };
  }

  global.MirrorKit = { accept, partitionDoorInputs, dirtyFormKey, resolveInitialSkin, resolveInitialKit, mountMirror };
})(window);

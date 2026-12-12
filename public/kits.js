// public/kits.js — declarative, side-effect-free UI primitive kits
(function (global) {
  const basePrimitives = {
    statusBadge({ status, displayStatus }, esc) {
      return `<span class="badge st-${esc(displayStatus || 'unknown')}">${esc(status)}</span>`;
    },
    progress({ key, value }, esc) {
      const pct = Math.max(0, Math.min(100, Number(value) || 0));
      return `<span class="mk-bar" title="${esc(key)}: ${pct}%"><span class="mk-bar-track"><span class="mk-bar-fill" style="width:${pct}%"></span></span><span class="mk-bar-val">${pct}%</span></span>`;
    },
    actionButton({ doorName, title, boundAttr, extraCls, saveFirstAttr }, esc) {
      return `<button type="button" class="door-btn${extraCls}" data-door="${esc(doorName)}" data-bound="${boundAttr}"${saveFirstAttr}>${esc(title)}</button>`;
    },
    field({ key, label, rule, preVal, prefill }, esc) {
      const req = rule.required ? 'required' : '';
      if (Array.isArray(rule.oneOf)) {
        const optsHtml = rule.oneOf.map(v => `<option value="${esc(v)}" ${preVal === String(v) ? 'selected' : ''}>${esc(v)}</option>`).join('');
        return `<label><span>${esc(label)}</span><select name="${esc(key)}" ${req}>${optsHtml}</select></label>`;
      }
      if (rule.multiline) {
        const maxLen = rule.maxLength ? `maxlength="${esc(rule.maxLength)}"` : '';
        return `<label class="field-wide"><span>${esc(label)}</span><textarea name="${esc(key)}" rows="3" ${maxLen} ${req}>${esc(preVal)}</textarea></label>`;
      }
      const type = rule.type === 'number' ? 'number' : rule.type === 'date' ? 'date' : 'text';
      const maxLen = rule.maxLength ? `maxlength="${esc(rule.maxLength)}"` : '';
      const numAttrs = rule.type === 'number'
        ? `${rule.min !== undefined ? `min="${esc(rule.min)}" ` : ''}${rule.max !== undefined ? `max="${esc(rule.max)}" ` : ''}${rule.integer ? 'step="1" ' : ''}`
        : '';
      const valAttr = prefill ? `value="${esc(preVal)}"` : '';
      return `<label><span>${esc(label)}</span><input name="${esc(key)}" type="${type}" ${numAttrs}${maxLen} ${valAttr} ${req}></label>`;
    },
    receipt({ text }, esc) {
      return text ? `<div class="receipt">${esc(text)}</div>` : '';
    },
    connection({ link }, esc) {
      return `<span class="link">${esc(link)}</span>`;
    },
  };

  const registry = new Map();
  const kits = {
    register(id, kit) {
      if (!kit || typeof kit !== 'object') throw new Error(`kit "${id}" must be an object`);
      registry.set(id, {
        id,
        label: kit.label || id,
        primitives: { ...basePrimitives, ...(kit.primitives || {}) },
      });
    },
    get(id) {
      return registry.get(id) || registry.get('default');
    },
    list() {
      return [...registry.values()].map(({ id, label }) => ({ id, label }));
    },
  };

  kits.register('default', { label: 'Slate' });

  kits.register('terminal', {
    label: 'Terminal',
    primitives: {
      statusBadge({ status, displayStatus }, esc) {
        return `<span class="badge st-${esc(displayStatus || 'unknown')}">[${esc(String(status).toUpperCase())}]</span>`;
      },
      progress({ key, value }, esc) {
        const pct = Math.max(0, Math.min(100, Number(value) || 0));
        const filled = Math.round(pct / 10);
        const segs = Array.from({ length: 10 }, (_, i) => `<i class="mk-seg${i < filled ? ' on' : ''}"></i>`).join('');
        return `<span class="mk-segs" title="${esc(key)}: ${pct}%">${segs} <span class="mk-bar-val">${pct}%</span></span>`;
      },
      actionButton({ doorName, title, boundAttr, extraCls, saveFirstAttr }, esc) {
        return `<button type="button" class="door-btn${extraCls}" data-door="${esc(doorName)}" data-bound="${boundAttr}"${saveFirstAttr}>&gt; ${esc(title)}</button>`;
      },
      connection({ link }, esc) {
        return `<span class="link">● ${esc(String(link).toUpperCase())}</span>`;
      },
    },
  });

  kits.register('paper', {
    label: 'Paper',
    primitives: {
      statusBadge({ status, displayStatus }, esc) {
        return `<span class="badge st-${esc(displayStatus || 'unknown')}"><i class="mk-dot"></i>${esc(status)}</span>`;
      },
      connection({ link }, esc) {
        return `<span class="link"><i class="mk-dot"></i>${esc(link)}</span>`;
      },
    },
  });

  kits.register('radial', {
    label: 'Radial',
    primitives: {
      statusBadge({ status, displayStatus }, esc) {
        return `<span class="badge st-${esc(displayStatus || 'unknown')}"><i class="mk-glow-dot"></i>${esc(status)}</span>`;
      },
      progress({ key, value }, esc) {
        const pct = Math.max(0, Math.min(100, Number(value) || 0));
        const r = 12, c = 2 * Math.PI * r, off = c * (1 - pct / 100);
        return `<span class="mk-ring" title="${esc(key)}: ${pct}%"><svg width="30" height="30" viewBox="0 0 30 30" aria-hidden="true"><circle cx="15" cy="15" r="${r}" class="mk-ring-bg"/><circle cx="15" cy="15" r="${r}" class="mk-ring-fg" stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${off.toFixed(1)}"/></svg><span class="mk-bar-val">${pct}%</span></span>`;
      },
      connection({ link }, esc) {
        return `<span class="link"><i class="mk-glow-dot"></i>${esc(link)}</span>`;
      },
    },
  });

  kits.register('studio', {
    label: 'Studio',
    primitives: {
      statusBadge({ status, displayStatus }, esc) {
        return `<span class="badge st-${esc(displayStatus || 'unknown')}"><i class="mk-dot"></i>${esc(status)}</span>`;
      },
      connection({ link }, esc) {
        return `<span class="link"><i class="mk-dot"></i>${esc(link)}</span>`;
      },
    },
  });

  global.MirrorKits = kits;
})(window);

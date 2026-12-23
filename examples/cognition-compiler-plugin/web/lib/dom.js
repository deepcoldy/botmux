// Safe DOM helpers, SVG icons, formatters, modal/drawer/toast controllers.
// Strictly CSP-compliant: pure createElement/textContent, no inline styles, no inline event attrs.

const SVG_NS = 'http://www.w3.org/2000/svg';

const FORBIDDEN_ATTR_RE = /^on/i;

export function isSafeUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  // Reject control characters
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 31 || code === 127) return false;
  }
  if (trimmed.startsWith('//')) return false;
  // Allow relative paths (no scheme before first slash/?/#)
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (!schemeMatch) {
    return true;
  }
  const scheme = schemeMatch[1].toLowerCase();
  return scheme === 'http' || scheme === 'https';
}

export function isExternalHttpUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  return /^https?:\/\//i.test(trimmed) && isSafeUrl(trimmed);
}

export function clear(node) {
  if (!node) return;
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function appendChildren(parent, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) {
      appendChildren(parent, child);
    } else if (child instanceof Node) {
      parent.appendChild(child);
    } else {
      parent.appendChild(document.createTextNode(String(child)));
    }
  }
}

export function el(tag, attrs = null, ...children) {
  const node = document.createElement(tag);
  if (attrs && typeof attrs === 'object') {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === null || val === undefined || val === false) continue;
      if (key === 'on' && typeof val === 'object') {
        for (const [ev, fn] of Object.entries(val)) {
          if (typeof fn === 'function') {
            node.addEventListener(ev, fn);
          }
        }
        continue;
      }
      if (key === 'style' || FORBIDDEN_ATTR_RE.test(key)) continue;
      if (key === 'className' || key === 'class') {
        node.className = String(val);
      } else if (key === 'text') {
        node.textContent = String(val);
      } else if (key === 'dataset' && typeof val === 'object') {
        for (const [dk, dv] of Object.entries(val)) {
          if (dv !== undefined && dv !== null) {
            node.dataset[dk] = String(dv);
          }
        }
      } else if (key === 'href') {
        if (isSafeUrl(String(val))) {
          node.setAttribute('href', String(val));
        }
      } else if (
        key === 'disabled' ||
        key === 'checked' ||
        key === 'selected' ||
        key === 'open' ||
        key === 'required' ||
        key === 'readOnly'
      ) {
        node[key] = Boolean(val);
      } else if (key === 'value') {
        node.value = String(val);
      } else {
        node.setAttribute(key, val === true ? '' : String(val));
      }
    }
  }
  appendChildren(node, children);
  return node;
}

export function svgEl(tag, attrs = null, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs && typeof attrs === 'object') {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === null || val === undefined || val === false) continue;
      if (key === 'style' || FORBIDDEN_ATTR_RE.test(key)) continue;
      if (key === 'className' || key === 'class') {
        node.setAttribute('class', String(val));
      } else if (key === 'text') {
        node.textContent = String(val);
      } else {
        node.setAttribute(key, String(val));
      }
    }
  }
  appendChildren(node, children);
  return node;
}

const ICON_PATHS = {
  overview: [
    ['rect', { x: '3', y: '3', width: '7', height: '7', rx: '1.5' }],
    ['rect', { x: '14', y: '3', width: '7', height: '7', rx: '1.5' }],
    ['rect', { x: '14', y: '14', width: '7', height: '7', rx: '1.5' }],
    ['rect', { x: '3', y: '14', width: '7', height: '7', rx: '1.5' }],
  ],
  memory: [
    ['path', { d: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20' }],
    ['path', { d: 'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z' }],
  ],
  traces: [
    ['polyline', { points: '22 12 18 12 15 21 9 3 6 12 2 12' }],
  ],
  evolution: [
    ['path', { d: 'M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z' }],
  ],
  eval: [
    ['path', { d: 'M9 3h6' }],
    ['path', { d: 'M10 3v6.5L5.2 18a2 2 0 0 0 1.7 3h10.2a2 2 0 0 0 1.7-3L14 9.5V3' }],
    ['path', { d: 'M8.5 14h7' }],
  ],
  refresh: [
    ['path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }],
    ['polyline', { points: '21 3 21 9 15 9' }],
  ],
  sun: [
    ['circle', { cx: '12', cy: '12', r: '4' }],
    ['path', { d: 'M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41' }],
  ],
  moon: [
    ['path', { d: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z' }],
  ],
  lock: [
    ['rect', { x: '4', y: '11', width: '16', height: '10', rx: '2' }],
    ['path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' }],
  ],
  unlock: [
    ['rect', { x: '4', y: '11', width: '16', height: '10', rx: '2' }],
    ['path', { d: 'M8 11V7a4 4 0 0 1 7.4-2' }],
  ],
  check: [
    ['polyline', { points: '20 6 9 17 4 12' }],
  ],
  x: [
    ['line', { x1: '18', y1: '6', x2: '6', y2: '18' }],
    ['line', { x1: '6', y1: '6', x2: '18', y2: '18' }],
  ],
  alert: [
    ['path', { d: 'M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z' }],
    ['line', { x1: '12', y1: '9', x2: '12', y2: '13' }],
    ['line', { x1: '12', y1: '17', x2: '12.01', y2: '17' }],
  ],
  history: [
    ['path', { d: 'M3 12a9 9 0 1 0 3-6.7L3 8' }],
    ['polyline', { points: '3 3 3 8 8 8' }],
    ['polyline', { points: '12 7 12 12 16 14' }],
  ],
  plus: [
    ['line', { x1: '12', y1: '5', x2: '12', y2: '19' }],
    ['line', { x1: '5', y1: '12', x2: '19', y2: '12' }],
  ],
  download: [
    ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
    ['polyline', { points: '7 10 12 15 17 10' }],
    ['line', { x1: '12', y1: '15', x2: '12', y2: '3' }],
  ],
  upload: [
    ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
    ['polyline', { points: '17 8 12 3 7 8' }],
    ['line', { x1: '12', y1: '3', x2: '12', y2: '15' }],
  ],
  copy: [
    ['rect', { x: '9', y: '9', width: '13', height: '13', rx: '2' }],
    ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }],
  ],
  play: [
    ['polygon', { points: '6 4 20 12 6 20 6 4' }],
  ],
  shield: [
    ['path', { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z' }],
  ],
  chevronRight: [
    ['polyline', { points: '9 18 15 12 9 6' }],
  ],
  chevronDown: [
    ['polyline', { points: '6 9 12 15 18 9' }],
  ],
  file: [
    ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }],
    ['polyline', { points: '14 2 14 8 20 8' }],
  ],
};

export function icon(name, size = 15) {
  const shapes = ICON_PATHS[name] || ICON_PATHS.file;
  return svgEl(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.85',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    shapes.map(([tag, attrs]) => svgEl(tag, attrs))
  );
}

/* ---------- Formatters ---------- */

export function fmtNum(val) {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return '—';
  return Number(val).toLocaleString('zh-CN');
}

export function fmtPct(ratio, digits = 1) {
  if (ratio === null || ratio === undefined || Number.isNaN(Number(ratio))) return '—';
  return `${(Number(ratio) * 100).toFixed(digits)}%`;
}

export function fmtBytes(bytes) {
  if (bytes === null || bytes === undefined || Number.isNaN(Number(bytes))) return '—';
  const n = Number(bytes);
  const abs = Math.abs(n);
  if (abs < 1024) return `${n} B`;
  if (abs < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function fmtDuration(ms) {
  if (ms === null || ms === undefined || Number.isNaN(Number(ms))) return '—';
  const n = Math.max(0, Number(ms));
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(1)}s`;
  const totalMin = Math.floor(n / 60_000);
  if (totalMin < 60) {
    const sec = Math.round((n % 60_000) / 1000);
    return `${totalMin}m ${sec}s`;
  }
  const totalHours = Math.floor(totalMin / 60);
  if (totalHours < 24) {
    const remMin = totalMin % 60;
    return `${totalHours} 小时 ${remMin} 分`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return `${days} 天 ${remHours} 小时`;
}

export function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fmtRelative(iso) {
  if (!iso) return '从未';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const diffSec = Math.round((Date.now() - d.getTime()) / 1000);
  if (diffSec < 0) return fmtDate(iso);
  if (diffSec < 60) return `${diffSec} 秒前`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 86400 * 14) return `${Math.floor(diffSec / 86400)} 天前`;
  return fmtDate(iso);
}

/* ---------- Reusable Small Components ---------- */

export function badge(text, variant = 'neutral', extraClass = '') {
  const cls = ['badge', variant && variant !== 'neutral' ? `badge--${variant}` : '', extraClass]
    .filter(Boolean)
    .join(' ');
  return el('span', { className: cls, text });
}

export function chip(text, opts = {}) {
  const { clickable = false, mono = false, onClick = null, title = '' } = opts;
  const cls = ['chip', clickable ? 'chip--clickable' : '', mono ? 'mono' : '']
    .filter(Boolean)
    .join(' ');
  return el(clickable ? 'button' : 'span', {
    type: clickable ? 'button' : undefined,
    className: cls,
    title: title || text,
    text,
    on: onClick ? { click: onClick } : undefined,
  });
}

export function progressEl(value, max = 100, variant = 'accent') {
  const safeMax = Math.max(1, Number(max) || 100);
  const safeVal = Math.max(0, Math.min(safeMax, Number(value) || 0));
  const cls = ['progress-bar', variant && variant !== 'accent' ? `progress-bar--${variant}` : '']
    .filter(Boolean)
    .join(' ');
  return el('progress', {
    className: cls,
    value: String(safeVal),
    max: String(safeMax),
  });
}

export function renderLoading(message = '正在加载数据…') {
  return el(
    'div',
    { className: 'state-box' },
    el('div', { className: 'spinner', 'aria-hidden': 'true' }),
    el('div', { className: 'state-desc', text: message })
  );
}

export function renderEmpty(title, desc = '', actionNode = null) {
  return el(
    'div',
    { className: 'state-box' },
    el('div', { className: 'state-title', text: title }),
    desc ? el('div', { className: 'state-desc', text: desc }) : null,
    actionNode
  );
}

export function renderError(title, err, onRetry = null) {
  const message = err instanceof Error ? err.message : String(err || '未知错误');
  return el(
    'div',
    { className: 'state-box' },
    el('div', { className: 'state-title', text: title }),
    el('div', { className: 'state-desc', text: message }),
    onRetry
      ? el('button', {
          type: 'button',
          className: 'btn btn--sm',
          text: '重试',
          on: { click: onRetry },
        })
      : null
  );
}

/* ---------- Toast & Overlay Lock State ---------- */

let overlayEpoch = 0;
let overlayLocked = false;
let activeModalClose = null;
let activeDrawerClose = null;

export function getOverlayEpoch() {
  return overlayEpoch;
}

export function isOverlayLocked() {
  return overlayLocked;
}

export function clearToasts() {
  const root = document.getElementById('toast-root');
  if (!root) return;
  clear(root);
}

export function setOverlayLocked(locked) {
  const next = Boolean(locked);
  overlayLocked = next;
  overlayEpoch += 1;
  if (next) {
    try {
      closeModal();
    } finally {
      try {
        closeDrawer();
      } finally {
        clearToasts();
      }
    }
  }
  return overlayEpoch;
}

export function resetOverlayState() {
  overlayEpoch = 0;
  overlayLocked = false;
  activeModalClose = null;
  activeDrawerClose = null;
}

export function toast(message, variant = 'info', durationMs = 3600, opts = {}) {
  const allowWhileLocked = Boolean(opts && opts.allowWhileLocked);
  if (overlayLocked && !allowWhileLocked) return;
  if (opts && opts.epoch !== undefined && opts.epoch !== overlayEpoch) return;
  const root = document.getElementById('toast-root');
  if (!root) return;
  const item = el(
    'div',
    { className: `toast toast--${variant}`, role: 'status' },
    el('div', { className: 'col' }, el('span', { text: message }))
  );
  root.appendChild(item);
  const remove = () => {
    if (item.parentNode === root) {
      root.removeChild(item);
    }
  };
  item.addEventListener('click', remove);
  window.setTimeout(remove, durationMs);
}

/* ---------- Clipboard & File Download ---------- */

export async function copyText(text, label = '已复制到剪贴板') {
  const epoch = getOverlayEpoch();
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(String(text));
    } else {
      const ta = el('textarea', { className: 'sr-only', value: String(text) });
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    toast(label, 'success', 3600, { epoch });
    return true;
  } catch (err) {
    toast(`复制失败：${err instanceof Error ? err.message : String(err)}`, 'danger', 3600, { epoch });
    return false;
  }
}

export function downloadJson(filename, data) {
  const text = JSON.stringify(data, null, 2);
  const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = el('a', { download: filename });
  // Object URL is created locally for Blob download
  link.href = url;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------- Modal & Drawer ---------- */

function onEscKey(ev) {
  if (ev.key !== 'Escape') return;
  if (activeModalClose) {
    activeModalClose();
  } else if (activeDrawerClose) {
    activeDrawerClose();
  }
}

document.addEventListener('keydown', onEscKey);

export function closeModal() {
  const root = document.getElementById('modal-root');
  if (!root) return;
  clear(root);
  root.classList.remove('is-open');
  root.setAttribute('aria-hidden', 'true');
  const cb = activeModalClose;
  activeModalClose = null;
  if (cb && typeof cb.__userOnClose === 'function') {
    cb.__userOnClose();
  }
}

export function openModal({
  title,
  content,
  footer = null,
  size = 'md',
  onClose = null,
  allowWhileLocked = false,
  epoch = undefined,
}) {
  if ((overlayLocked && !allowWhileLocked) || (epoch !== undefined && epoch !== overlayEpoch)) {
    return false;
  }
  const root = document.getElementById('modal-root');
  if (!root) return false;
  clear(root);

  const handleClose = () => {
    closeModal();
  };
  handleClose.__userOnClose = onClose;
  activeModalClose = handleClose;

  const dialog = el(
    'div',
    {
      className: `modal${size === 'lg' ? ' modal--lg' : ''}`,
      role: 'dialog',
      'aria-modal': 'true',
      on: { click: (e) => e.stopPropagation() },
    },
    el(
      'div',
      { className: 'overlay-header' },
      el('h2', { className: 'overlay-title', text: title }),
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn--ghost btn--xs',
          'aria-label': '关闭弹窗',
          on: { click: handleClose },
        },
        icon('x', 16)
      )
    ),
    el('div', { className: 'overlay-body' }, content),
    footer ? el('div', { className: 'overlay-footer' }, footer) : null
  );

  const scrim = el(
    'div',
    {
      className: 'scrim',
      on: { click: handleClose },
    },
    dialog
  );

  root.appendChild(scrim);
  root.classList.add('is-open');
  root.setAttribute('aria-hidden', 'false');
  return true;
}

export function closeDrawer() {
  const root = document.getElementById('drawer-root');
  if (!root) return;
  clear(root);
  root.classList.remove('is-open');
  root.setAttribute('aria-hidden', 'true');
  const cb = activeDrawerClose;
  activeDrawerClose = null;
  if (cb && typeof cb.__userOnClose === 'function') {
    cb.__userOnClose();
  }
}

export function openDrawer({
  title,
  subtitle = '',
  content,
  footer = null,
  onClose = null,
  allowWhileLocked = false,
  epoch = undefined,
}) {
  if ((overlayLocked && !allowWhileLocked) || (epoch !== undefined && epoch !== overlayEpoch)) {
    return false;
  }
  const root = document.getElementById('drawer-root');
  if (!root) return false;
  clear(root);

  const handleClose = () => {
    closeDrawer();
  };
  handleClose.__userOnClose = onClose;
  activeDrawerClose = handleClose;

  const panel = el(
    'aside',
    {
      className: 'drawer',
      role: 'dialog',
      'aria-modal': 'true',
      on: { click: (e) => e.stopPropagation() },
    },
    el(
      'div',
      { className: 'overlay-header' },
      el(
        'div',
        { className: 'card-title-group' },
        el('h2', { className: 'overlay-title', text: title }),
        subtitle ? el('span', { className: 'card-subtitle mono', text: subtitle }) : null
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn--ghost btn--xs',
          'aria-label': '关闭抽屉',
          on: { click: handleClose },
        },
        icon('x', 16)
      )
    ),
    el('div', { className: 'overlay-body' }, content),
    footer ? el('div', { className: 'overlay-footer' }, footer) : null
  );

  const scrim = el(
    'div',
    {
      className: 'scrim scrim--drawer',
      on: { click: handleClose },
    },
    panel
  );

  root.appendChild(scrim);
  root.classList.add('is-open');
  root.setAttribute('aria-hidden', 'false');
  return true;
}

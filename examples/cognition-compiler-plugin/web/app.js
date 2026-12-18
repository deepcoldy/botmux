// App shell: hash router, theme toggle, Console Token unlock/re-lock modal, 5 views wiring.

import {
  api,
  clearToken,
  isUnlocked,
  onAuthChange,
  setToken,
  setUnlockPromptHandler,
} from './lib/api.js';
import { clear, closeModal, el, icon, openModal, toast } from './lib/dom.js';
import { createEvalView } from './views/eval.js';
import { createEvolutionView } from './views/evolution.js';
import { createMemoryView } from './views/memory.js';
import { createOverviewView } from './views/overview.js';
import { createTracesView } from './views/traces.js';

const VIEWS = [
  {
    id: 'overview',
    label: '总览',
    mobileLabel: '总览',
    subtitle: '信任档位、注意力预算、Wiki 健康度与最新编译状态',
    icon: 'overview',
  },
  {
    id: 'memory',
    label: '记忆 Wiki',
    mobileLabel: 'Wiki',
    subtitle: 'L1/L2 结构化知识阅读、Inbox 便签、Lint 与 Git 安全回滚',
    icon: 'memory',
  },
  {
    id: 'traces',
    label: '执行轨迹',
    mobileLabel: 'Trace',
    subtitle: 'Oncall 与普通会话轨迹、团队脱敏 Hub 与一键蒸馏评测',
    icon: 'traces',
  },
  {
    id: 'evolution',
    label: '进化提案',
    mobileLabel: '进化',
    subtitle: 'OpenLoop 4 态微反馈、Skill/Role 提案审批与业务仓覆盖率',
    icon: 'evolution',
  },
  {
    id: 'eval',
    label: 'RSI 评测',
    mobileLabel: '评测',
    subtitle: 'A/B 五维门禁评测、逐题 Checkpoint 对比与评测题库',
    icon: 'eval',
  },
];

const THEME_STORAGE_KEY = 'theme';

let currentViewId = 'overview';
let currentParams = {};
const navBadgeMap = new Map();

/* ---------- Theme Management ---------- */

function getInitialTheme() {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    // Ignore storage failures
  }
  return 'light';
}

function applyTheme(theme) {
  const safe = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = safe;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, safe);
  } catch {
    // Ignore storage failures
  }

  const iconHost = document.getElementById('icon-theme');
  const labelHost = document.getElementById('label-theme');
  if (iconHost) {
    clear(iconHost);
    iconHost.appendChild(icon(safe === 'dark' ? 'sun' : 'moon', 15));
  }
  if (labelHost) {
    labelHost.textContent = safe === 'dark' ? '浅色' : '深色';
  }
}

/* ---------- Console Token Unlock UX ---------- */

function syncAuthButton() {
  const btn = document.getElementById('btn-auth');
  const iconHost = document.getElementById('icon-auth');
  const labelHost = document.getElementById('label-auth');
  if (!btn || !iconHost || !labelHost) return;

  const unlocked = isUnlocked();
  btn.classList.toggle('auth-pill--unlocked', unlocked);
  btn.classList.toggle('auth-pill--locked', !unlocked);
  clear(iconHost);
  iconHost.appendChild(icon(unlocked ? 'unlock' : 'lock', 14));
  labelHost.textContent = unlocked ? '已解锁 · 重新锁定' : '只读模式 · 解锁操作';
  btn.title = unlocked ? '点击一键重新锁定并清除 sessionStorage 中的 Token' : '点击输入 Console Token 解锁写操作';
}

function promptUnlockModal({ reason = '' } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };

    const tokenInput = el('input', {
      type: 'password',
      className: 'input mono',
      placeholder: '输入 X-Console-Token（仅存于当前标签页 sessionStorage）',
      autocomplete: 'off',
    });

    const errBox = el('div', { className: 'callout callout--danger is-hidden' });

    const verifyAndUnlock = async () => {
      const candidate = tokenInput.value.trim();
      if (!candidate) {
        errBox.textContent = '请输入 Console Token';
        errBox.classList.remove('is-hidden');
        return;
      }
      verifyBtn.disabled = true;
      errBox.classList.add('is-hidden');
      try {
        await api.verifyToken(candidate);
        setToken(candidate);
        closeModal();
        toast('验证通过，写操作已解锁', 'success');
        finish(true);
      } catch (err) {
        errBox.textContent = err?.message || 'Token 验证失败，请检查后重试';
        errBox.classList.remove('is-hidden');
        verifyBtn.disabled = false;
      }
    };

    tokenInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        verifyAndUnlock();
      }
    });

    const verifyBtn = el('button', {
      type: 'button',
      className: 'btn btn--primary',
      text: '验证并解锁',
      on: { click: verifyAndUnlock },
    });

    openModal({
      title: '解锁写操作（Console Token）',
      content: el(
        'div',
        { className: 'col' },
        reason
          ? el('div', { className: 'callout callout--info', text: reason })
          : el('div', {
              className: 'callout callout--info',
              text: '只读浏览无需 Token；执行编译、回滚、微反馈、提案审批或 A/B 评测需验证本地 Console Token。',
            }),
        el(
          'div',
          { className: 'form-field' },
          el('label', { className: 'form-label', text: 'Console Token' }),
          tokenInput,
          el('span', {
            className: 'form-hint',
            text: 'Token 仅保存在当前浏览器会话的 sessionStorage 中，关闭标签页或点击「重新锁定」即清除。',
          })
        ),
        errBox
      ),
      footer: [
        el('button', {
          type: 'button',
          className: 'btn',
          text: '保持只读',
          on: {
            click: () => {
              closeModal();
              finish(false);
            },
          },
        }),
        verifyBtn,
      ],
      onClose: () => finish(false),
    });

    window.setTimeout(() => tokenInput.focus(), 40);
  });
}

/* ---------- Navigation & Router ---------- */

function parseHash() {
  const raw = String(window.location.hash || '').replace(/^#/, '');
  if (!raw) return { viewId: 'overview', params: {} };
  const [viewPart, queryPart] = raw.split('?');
  const valid = VIEWS.some((v) => v.id === viewPart) ? viewPart : 'overview';
  const params = {};
  if (queryPart) {
    const sp = new URLSearchParams(queryPart);
    for (const [k, v] of sp.entries()) {
      params[k] = v;
    }
  }
  return { viewId: valid, params };
}

function buildHash(viewId, params = {}) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  }
  const qs = sp.toString();
  return qs ? `#${viewId}?${qs}` : `#${viewId}`;
}

function buildNavElements(navigate) {
  const sidebarNav = document.getElementById('sidebar-nav');
  const mobileNav = document.getElementById('mobile-nav');
  if (!sidebarNav || !mobileNav) return;

  clear(sidebarNav);
  clear(mobileNav);
  navBadgeMap.clear();

  for (const v of VIEWS) {
    const badgeEl = el('span', { className: 'nav-item-badge is-hidden', text: '' });
    navBadgeMap.set(v.id, badgeEl);

    sidebarNav.appendChild(
      el(
        'button',
        {
          type: 'button',
          className: 'nav-item',
          dataset: { view: v.id },
          on: { click: () => navigate(v.id) },
        },
        el('span', { className: 'nav-item-icon' }, icon(v.icon, 16)),
        el('span', { text: v.label }),
        badgeEl
      )
    );

    mobileNav.appendChild(
      el(
        'button',
        {
          type: 'button',
          className: 'mobile-nav-btn',
          dataset: { view: v.id },
          on: { click: () => navigate(v.id) },
        },
        icon(v.icon, 17),
        el('span', { text: v.mobileLabel })
      )
    );
  }
}

function syncActiveNav(viewId) {
  const meta = VIEWS.find((v) => v.id === viewId) || VIEWS[0];
  const titleEl = document.getElementById('topbar-title');
  const subtitleEl = document.getElementById('topbar-subtitle');
  if (titleEl) titleEl.textContent = meta.label;
  if (subtitleEl) subtitleEl.textContent = meta.subtitle;

  document.querySelectorAll('#sidebar-nav .nav-item, #mobile-nav .mobile-nav-btn').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.view === viewId);
  });
}

function updateGlobalStatus(overview) {
  const dot = document.getElementById('sidebar-health-dot');
  const text = document.getElementById('sidebar-health-text');
  if (dot && text && overview) {
    const healthy = overview.status === 'healthy';
    dot.className = `status-dot ${healthy ? 'status-dot--ok' : 'status-dot--warn'}`;
    text.textContent = healthy
      ? `运行正常 · 档位 ${overview.trustLevel || 'L0'}`
      : `降级告警 · 档位 ${overview.trustLevel || 'L0'}`;
  }

  const pendingTotal =
    (Number(overview?.openLoops?.totalActive) || 0) + (Number(overview?.proposals?.pending) || 0);
  const evoBadge = navBadgeMap.get('evolution');
  if (evoBadge) {
    if (pendingTotal > 0) {
      evoBadge.textContent = String(pendingTotal);
      evoBadge.classList.remove('is-hidden');
    } else {
      evoBadge.classList.add('is-hidden');
    }
  }
}

/* ---------- Bootstrap ---------- */

function bootstrap() {
  applyTheme(getInitialTheme());

  const refreshIconHost = document.getElementById('icon-refresh');
  if (refreshIconHost) {
    clear(refreshIconHost);
    refreshIconHost.appendChild(icon('refresh', 14));
  }

  setUnlockPromptHandler(promptUnlockModal);
  onAuthChange(syncAuthButton);
  syncAuthButton();

  const mainContent = document.getElementById('main-content');

  const ctx = {
    navigate(viewId, params = {}) {
      const nextHash = buildHash(viewId, params);
      if (window.location.hash !== nextHash) {
        window.location.hash = nextHash;
      } else {
        renderRoute(viewId, params);
      }
    },
    updateGlobalStatus,
  };

  const viewInstances = {
    overview: createOverviewView(ctx),
    memory: createMemoryView(ctx),
    traces: createTracesView(ctx),
    evolution: createEvolutionView(ctx),
    eval: createEvalView(ctx),
  };

  function renderRoute(viewId, params) {
    currentViewId = viewId;
    currentParams = params || {};
    syncActiveNav(viewId);
    const view = viewInstances[viewId] || viewInstances.overview;
    view.render(mainContent, currentParams);
  }

  buildNavElements((viewId) => ctx.navigate(viewId));

  // Topbar event listeners
  document.getElementById('btn-refresh')?.addEventListener('click', () => {
    renderRoute(currentViewId, currentParams);
    toast('已刷新当前视图', 'info', 1800);
  });

  document.getElementById('btn-theme')?.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
  });

  document.getElementById('btn-auth')?.addEventListener('click', () => {
    if (isUnlocked()) {
      clearToken();
      toast('已重新锁定为只读模式，Token 已清除', 'info');
    } else {
      promptUnlockModal();
    }
  });

  window.addEventListener('hashchange', () => {
    const { viewId, params } = parseHash();
    renderRoute(viewId, params);
  });

  // Initial route
  const initial = parseHash();
  renderRoute(initial.viewId, initial.params);

  // Background health status sync if user lands directly on a non-overview route
  if (initial.viewId !== 'overview') {
    api.getOverview().then(updateGlobalStatus).catch(() => {
      const dot = document.getElementById('sidebar-health-dot');
      const text = document.getElementById('sidebar-health-text');
      if (dot && text) {
        dot.className = 'status-dot status-dot--err';
        text.textContent = '服务未连接';
      }
    });
  }
}

bootstrap();

// App shell: hash router, theme toggle, Console Token unlock/re-lock modal, 5 views wiring.

import {
  api,
  clearToken,
  getAuthRequiredForReads,
  isAuthPolicySynced,
  isReadAuthRequiredError,
  isUnlocked,
  onAuthChange,
  setReadLockHandler,
  setToken,
  setUnlockPromptHandler,
  syncAuthFlagsFromOverview,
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
let lockScreenActive = false;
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
  const requireReads = getAuthRequiredForReads();
  btn.classList.toggle('auth-pill--unlocked', unlocked);
  btn.classList.toggle('auth-pill--locked', !unlocked);
  clear(iconHost);
  iconHost.appendChild(icon(unlocked ? 'unlock' : 'lock', 14));
  if (unlocked) {
    labelHost.textContent = '已解锁 · 重新锁定';
    btn.title = '点击一键重新锁定并清除已保存的 Token';
  } else if (requireReads) {
    labelHost.textContent = '已锁定 · 解锁访问';
    btn.title = '点击输入 Console Token 解锁查看与操作';
  } else {
    labelHost.textContent = '只读模式 · 解锁操作';
    btn.title = '点击输入 Console Token 解锁写操作';
  }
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
      placeholder: '从本机 console.token 复制并粘贴',
      autocomplete: 'off',
    });

    const rememberBox = el('input', {
      type: 'checkbox',
      checked: false,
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
        setToken(candidate, { remember: rememberBox.checked });
        closeModal();
        toast(getAuthRequiredForReads() ? '验证通过，Console 已解锁' : '验证通过，写操作已解锁', 'success');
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
      title: getAuthRequiredForReads() ? '解锁 Console 访问' : '解锁写操作（Console Token）',
      content: el(
        'div',
        { className: 'col' },
        reason
          ? el('div', { className: 'callout callout--info', text: reason })
          : el('div', {
              className: 'callout callout--info',
              text: '默认本机只读浏览无需 Token；执行编译、回滚、微反馈、提案审批或 A/B 评测需验证本地 console.token。',
            }),
        el(
          'div',
          { className: 'form-field' },
          el('label', { className: 'form-label', text: 'Console Token' }),
          tokenInput,
          el(
            'label',
            { className: 'checkbox-row' },
            rememberBox,
            el('span', { text: '在本次标签页会话记住（sessionStorage）' })
          ),
          el('span', {
            className: 'form-hint',
            text: '默认仅保存在当前页面内存中（刷新即清除）；勾选后将在当前标签页 sessionStorage 中保留，关闭标签页或点击「重新锁定」即清除。',
          })
        ),
        errBox
      ),
      footer: [
        el('button', {
          type: 'button',
          className: 'btn',
          text: getAuthRequiredForReads() ? '取消' : '保持只读',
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
  syncAuthFlagsFromOverview(overview);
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

  function syncLockedSidebarStatus() {
    const dot = document.getElementById('sidebar-health-dot');
    const text = document.getElementById('sidebar-health-text');
    if (dot && text) {
      dot.className = 'status-dot status-dot--warn';
      text.textContent = '已锁定 · 需令牌';
    }
  }

  function renderReadLockScreen({ reason = '' } = {}) {
    if (!mainContent) return;
    syncLockedSidebarStatus();
    if (lockScreenActive && mainContent.querySelector('.lock-screen')) {
      return;
    }
    lockScreenActive = true;
    closeModal();
    clear(mainContent);

    const tokenInput = el('input', {
      type: 'password',
      className: 'input mono',
      placeholder: '从本机 console.token 复制并粘贴',
      autocomplete: 'off',
    });
    const rememberBox = el('input', {
      type: 'checkbox',
      checked: false,
    });
    const errBox = el('div', { className: 'callout callout--danger is-hidden' });

    const submitUnlock = async () => {
      const candidate = tokenInput.value.trim();
      if (!candidate) {
        errBox.textContent = '请输入 Console Token';
        errBox.classList.remove('is-hidden');
        return;
      }
      unlockBtn.disabled = true;
      errBox.classList.add('is-hidden');
      try {
        await api.verifyToken(candidate);
        setToken(candidate, { remember: rememberBox.checked });
        lockScreenActive = false;
        toast('验证通过，Console 已解锁', 'success');
        renderRoute(currentViewId, currentParams);
        if (currentViewId !== 'overview') {
          api.getOverview().then(applyOverviewStatus).catch(() => {});
        }
      } catch (err) {
        errBox.textContent = err?.message || 'Token 验证失败，请检查后重试';
        errBox.classList.remove('is-hidden');
        unlockBtn.disabled = false;
      }
    };

    tokenInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitUnlock();
      }
    });

    const unlockBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn--primary',
        on: { click: submitUnlock },
      },
      icon('unlock', 14),
      '验证并解锁'
    );

    mainContent.appendChild(
      el(
        'div',
        { className: 'lock-screen' },
        el(
          'section',
          { className: 'card lock-card' },
          el('div', { className: 'lock-icon' }, icon('shield', 24)),
          el('h2', { className: 'lock-title', text: 'Console 已启用访问锁定' }),
          el('p', {
            className: 'lock-subtitle',
            text:
              reason ||
              '当前实例配置了读取鉴权（auth.requireForReads）。请从本机 console.token 文件复制令牌填入下方以解锁访问。',
          }),
          el(
            'div',
            { className: 'form-field lock-field' },
            el('label', { className: 'form-label', text: 'Console Token' }),
            tokenInput,
            el(
              'label',
              { className: 'checkbox-row' },
              rememberBox,
              el('span', { text: '在本次标签页会话记住（sessionStorage）' })
            ),
            el('span', {
              className: 'form-hint',
              text: '默认仅保存在当前页面内存中（刷新即清除），不会写入 localStorage。',
            })
          ),
          errBox,
          el('div', { className: 'lock-actions' }, unlockBtn)
        )
      )
    );

    window.setTimeout(() => tokenInput.focus(), 40);
  }

  const applyOverviewStatus = (overview) => {
    updateGlobalStatus(overview);
    if (getAuthRequiredForReads() && !isUnlocked()) {
      renderReadLockScreen();
    }
  };

  setReadLockHandler(renderReadLockScreen);

  const ctx = {
    navigate(viewId, params = {}) {
      const nextHash = buildHash(viewId, params);
      if (window.location.hash !== nextHash) {
        window.location.hash = nextHash;
      } else {
        renderRoute(viewId, params);
      }
    },
    updateGlobalStatus: applyOverviewStatus,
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
    lockScreenActive = false;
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
      if (getAuthRequiredForReads()) {
        renderReadLockScreen();
        toast('已重新锁定，Token 已清除', 'info');
      } else if (!isAuthPolicySynced()) {
        toast('Token 已清除，正在校验访问锁定策略…', 'info');
        api.getOverview().then(applyOverviewStatus).catch(() => {});
      } else {
        toast('已重新锁定为只读模式，Token 已清除', 'info');
      }
    } else if (getAuthRequiredForReads()) {
      renderReadLockScreen();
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
    api.getOverview().then(applyOverviewStatus).catch((err) => {
      if (isReadAuthRequiredError(err)) {
        syncLockedSidebarStatus();
        return;
      }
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

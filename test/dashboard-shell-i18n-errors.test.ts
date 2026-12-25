import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { zh as zhDict } from '../src/dashboard/web/i18n-zh.js';
import { en as enDict } from '../src/dashboard/web/i18n-en.js';
import { NAV_ITEMS } from '../src/dashboard/web/nav-items.js';
import { formatDashboardActionError } from '../src/dashboard/web/dashboard-action-error.js';
import {
  AuthExpiredOverlay,
  buildAuthRequiredPageHtml,
  readOnlyToastText,
} from '../src/dashboard/web/shell-auth-ui.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const zh = createDashboardTranslator('zh');
const en = createDashboardTranslator('en');

function textOf(node: any): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object' && 'children' in node) return textOf(node.children);
  return '';
}

describe('dashboard i18n dictionary parity and nav-items', () => {
  it('maintains 1:1 key parity between i18n-zh and i18n-en', () => {
    const zhKeys = Object.keys(zhDict).sort();
    const enKeys = Object.keys(enDict).sort();
    expect(enKeys).toEqual(zhKeys);
    for (const key of zhKeys) {
      expect(typeof (zhDict as Record<string, string>)[key]).toBe('string');
      expect(typeof (enDict as Record<string, string>)[key]).toBe('string');
    }
  });

  it('uses labelKey nav.federation for the federation nav item in both locales', () => {
    const federation = NAV_ITEMS.find(item => item.id === 'federation');
    expect(federation).toBeDefined();
    expect(federation?.labelKey).toBe('nav.federation');
    expect(federation?.label).toBeUndefined();
    expect(zh('nav.federation')).toBe('跨机团队');
    expect(en('nav.federation')).toBe('Federation');
  });
});

describe('dashboard global shell auth & guard i18n', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined;

  afterEach(() => {
    if (renderer) {
      act(() => { renderer!.unmount(); });
      renderer = undefined;
    }
  });

  it.each([
    ['zh', zh, '登录 Dashboard', '一键登录', '暂不登录'],
    ['en', en, 'Sign in to Dashboard', 'Sign in', 'Not now'],
  ] as const)('renders AuthExpiredOverlay login variant in %s', (_locale, tr, title, loginLabel, dismissLabel) => {
    const onClose = vi.fn();
    act(() => {
      renderer = TestRenderer.create(createElement(AuthExpiredOverlay, {
        open: true,
        loginUrl: 'https://auth.example.test/login',
        onClose,
        tr,
      }));
    });
    expect(textOf(renderer!.root.findByProps({ id: 'auth-expired-title' }))).toBe(title);
    const loginLink = renderer!.root.findByProps({ id: 'dashboard-one-click-login' });
    expect(loginLink.props.href).toBe('https://auth.example.test/login');
    expect(textOf(loginLink)).toBe(loginLabel);
    const dismiss = renderer!.root.findByProps({ id: 'auth-expired-dismiss' });
    expect(textOf(dismiss)).toBe(dismissLabel);
    act(() => { dismiss.props.onClick(); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['zh', zh, '访问链接已失效', '知道了'],
    ['en', en, 'Access link expired', 'Got it'],
  ] as const)('renders AuthExpiredOverlay expired variant without loginUrl in %s', (_locale, tr, title, dismissLabel) => {
    act(() => {
      renderer = TestRenderer.create(createElement(AuthExpiredOverlay, {
        open: true,
        onClose: vi.fn(),
        tr,
      }));
    });
    expect(textOf(renderer!.root.findByProps({ id: 'auth-expired-title' }))).toBe(title);
    expect(renderer!.root.findAllByProps({ id: 'dashboard-one-click-login' })).toHaveLength(0);
    expect(textOf(renderer!.root.findByProps({ id: 'auth-expired-dismiss' }))).toBe(dismissLabel);
  });

  it('returns null when AuthExpiredOverlay is closed', () => {
    act(() => {
      renderer = TestRenderer.create(createElement(AuthExpiredOverlay, {
        open: false,
        onClose: vi.fn(),
        tr: en,
      }));
    });
    expect(renderer!.toJSON()).toBeNull();
  });

  it('localizes the read-only toast and admin-only route guard page in both locales', () => {
    expect(readOnlyToastText(zh)).toContain('只读访问');
    expect(readOnlyToastText(en)).toContain('read-only mode');

    const zhHtml = buildAuthRequiredPageHtml(zh);
    expect(zhHtml).toContain('class="auth-required"');
    expect(zhHtml).toContain('此页需要授权链接');
    expect(zhHtml).toContain('<code>botmux dashboard</code>');
    expect(zhHtml).toContain('返回总览');

    const enHtml = buildAuthRequiredPageHtml(en);
    expect(enHtml).toContain('class="auth-required"');
    expect(enHtml).toContain('Authorized link required');
    expect(enHtml).toContain('<code>botmux dashboard</code>');
    expect(enHtml).toContain('Back to overview');
  });
});

describe('formatDashboardActionError', () => {
  it.each([
    ['session_not_found', 'errors.sessionNotFound'],
    ['unknown_session', 'errors.sessionNotFound'],
    ['unauthorized', 'errors.unauthorized'],
    ['authentication_required', 'errors.unauthorized'],
    ['forbidden', 'errors.forbidden'],
    ['permission_denied', 'errors.forbidden'],
    ['bot_not_found', 'errors.botNotFound'],
    ['daemon_offline', 'errors.daemonOffline'],
    ['no_online_daemon', 'errors.daemonOffline'],
    ['timeout', 'errors.timeout'],
    ['daemon_timeout', 'errors.timeout'],
    ['not_in_chat', 'errors.notInChat'],
    ['no_proxy_bot', 'errors.noProxyBot'],
    ['network', 'errors.network'],
    ['too_many_terminals', 'errors.tooManyTerminals'],
  ] as const)('maps known error code %s to localized friendly copy in zh and en', (code, expectedKey) => {
    expect(formatDashboardActionError(zh, code)).toBe(zh(expectedKey));
    expect(formatDashboardActionError(en, code)).toBe(en(expectedKey));
    expect(formatDashboardActionError(zh, { ok: false, error: code }, 500)).toBe(zh(expectedKey));
    expect(formatDashboardActionError(en, new Error(code))).toBe(en(expectedKey));
  });

  it('maps browser network errors, AbortError, and HTTP statuses cleanly', () => {
    expect(formatDashboardActionError(zh, new TypeError('Failed to fetch'))).toBe(zh('errors.network'));
    expect(formatDashboardActionError(en, new TypeError('Load failed'))).toBe(en('errors.network'));
    const abortErr = new Error('The operation was aborted.');
    abortErr.name = 'AbortError';
    expect(formatDashboardActionError(en, abortErr)).toBe(en('errors.timeout'));

    expect(formatDashboardActionError(zh, 401)).toBe(zh('errors.unauthorized'));
    expect(formatDashboardActionError(en, 403)).toBe(en('errors.forbidden'));
    expect(formatDashboardActionError(en, 404)).toBe(en('errors.notFound'));
    expect(formatDashboardActionError(en, 500)).toContain('HTTP 500');
    expect(formatDashboardActionError(zh, 'HTTP 503')).toContain('HTTP 503');
    expect(formatDashboardActionError(en, {}, 200)).toContain('HTTP 200');
  });

  it('preserves unknown messages without raw Error prefixes and handles empty values', () => {
    expect(formatDashboardActionError(zh, new Error('socket hang up'))).toBe('socket hang up');
    expect(formatDashboardActionError(en, { ok: false, error: 'chat_create_failed' }, 500)).toBe('chat_create_failed');
    expect(formatDashboardActionError(zh, { ok: false, message: '自定义服务端提示' }, 400)).toBe('自定义服务端提示');
    expect(formatDashboardActionError(zh, undefined)).toBe(zh('errors.unknown'));
    expect(formatDashboardActionError(en, '')).toBe(en('errors.unknown'));
  });

  it('does not resolve inherited prototype members of the code map as error codes', () => {
    // ERROR_CODE_KEYS is a plain object; constructor/__proto__ are reachable
    // through prototype lookup and must be treated as unknown raw codes.
    for (const code of ['constructor', '__proto__']) {
      expect(formatDashboardActionError(zh, code)).toBe(code);
      expect(formatDashboardActionError(en, code)).toBe(code);
      expect(formatDashboardActionError(zh, { ok: false, error: code }, 500)).toBe(code);
      expect(formatDashboardActionError(en, new Error(code))).toBe(code);
    }
    // camelCase inherited names are not own keys after lowercasing either.
    expect(formatDashboardActionError(zh, 'toString')).toBe('toString');
    expect(formatDashboardActionError(en, 'hasOwnProperty')).toBe('hasOwnProperty');
  });
});

describe('source guardrails for shell i18n and friendly action errors', () => {
  const readWeb = (file: string) => readFileSync(new URL(`../src/dashboard/web/${file}`, import.meta.url), 'utf8');

  // 源码结构护栏(K4)：本用例守的是「这些调用点必须走 i18n/错误格式化接线」的机器可校验一致性；
  // 行为测试只能覆盖纯函数本身，无法证明 sessions/terminal/groups/app 的调用点没有回退成硬编码文案。
  it('removes hardcoded English/raw toast errors from sessions, terminal, groups, and shell', () => {
    const sessionsSrc = readWeb('sessions-page.tsx');
    expect(sessionsSrc).not.toContain('Locate failed:');
    expect(sessionsSrc).not.toContain('Locate error:');
    expect(sessionsSrc).not.toContain('Close failed:');
    expect(sessionsSrc).not.toContain('Close error:');
    expect(sessionsSrc).not.toContain('⚠️ Closed locally');
    expect(sessionsSrc).not.toContain('closed locally but left a residual');

    const terminalSrc = readWeb('terminal-page.tsx');
    expect(terminalSrc).not.toContain('toast(String(err)');

    const appSrc = readWeb('app.tsx');
    expect(appSrc).not.toContain("el.textContent = '当前是只读访问");
    expect(appSrc).not.toContain('此页需要授权链接');
    expect(appSrc).not.toContain('登录 Dashboard');
  });
});

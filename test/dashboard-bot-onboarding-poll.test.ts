import React from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const confirmMock = vi.fn(async () => true);
vi.mock('../src/dashboard/web/confirm-modal.js', () => ({ confirm: (...a: any[]) => confirmMock(...a) }));

import { BotOnboardingDialog } from '../src/dashboard/web/bot-onboarding.js';
import {
  FEISHU_POLL_INTERVAL_MS,
  FEISHU_POLL_RETRY_BASE_MS,
  FEISHU_POLL_RETRY_MAX_MS,
  canBackToOnboardingForm,
  canCloseFeishuOnboardingDialog,
  feishuPollRetryDelayMs,
  needsServerCancelOnExit,
  onboardingPollCopy,
  requiresCancelConfirmation,
  resolveFeishuPollHttpResponse,
  resolveFeishuPollNetworkError,
  shouldStopFeishuPolling,
} from '../src/dashboard/web/bot-onboarding-poll.js';
import { ui } from '../src/dashboard/web/ui.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

type Reply = { status?: number; body?: unknown; rawText?: string } | Error;
type Route = (url: string, init?: RequestInit) => Reply | undefined;

let renderer: TestRenderer.ReactTestRenderer | undefined;
let calls: Array<{ url: string; method: string; body?: any }> = [];

function cliOptions(): Record<string, unknown> {
  return {
    options: [{ id: 'codex', label: 'Codex', modelChoices: [] }],
    ttadkModelSuggestions: [],
    webSession: { status: 'scan_required' },
    canCreateWecomBot: false,
  };
}

function stubFetch(route: Route): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const reply = route(url, init)
      ?? (url.startsWith('/api/cli-options/') ? { body: { status: 'available', models: [] } } : undefined);
    if (!reply) throw new Error(`unexpected request: ${url}`);
    if (reply instanceof Error) throw reply;
    const payload = reply.rawText !== undefined ? reply.rawText : JSON.stringify(reply.body ?? {});
    return new Response(payload, { status: reply.status ?? 200 });
  }));
}

function stubBrowserGlobals(): void {
  vi.stubGlobal('window', {
    setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setInterval: (fn: () => void, ms?: number) => setInterval(fn, ms),
    clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
    dispatchEvent: vi.fn(),
    localStorage: { getItem: () => null, setItem: vi.fn() },
    location: { hash: '' },
  });
}

function setTestLocale(locale: 'zh' | 'en'): void {
  const prevDoc = (globalThis as any).document;
  (globalThis as any).document = { documentElement: { lang: 'zh-CN', dataset: {} } };
  try {
    ui.setLocale(locale);
  } finally {
    if (prevDoc === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDoc;
  }
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  });
}

async function openDialog(onClose: () => void = () => undefined): Promise<TestRenderer.ReactTestRenderer> {
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(BotOnboardingDialog, { open: true, onClose }));
  });
  await flush();
  return renderer!;
}

function textOf(node: ReactTestInstance | string): string {
  if (typeof node === 'string') return node;
  return node.children.map(child => textOf(child as ReactTestInstance | string)).join('');
}

async function submitForm(): Promise<void> {
  await act(async () => {
    renderer!.root.findByProps({ id: 'onboarding-form' }).props.onSubmit({ preventDefault() {} });
  });
  await flush();
}

beforeEach(() => {
  calls = [];
  confirmMock.mockReset();
  confirmMock.mockResolvedValue(true);
  stubBrowserGlobals();
  setTestLocale('zh');
});

afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined;
  setTestLocale('zh');
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Feishu onboarding poll pure policy helpers', () => {
  it('computes bounded exponential backoff 1.5s -> 3s -> 6s -> 10s cap', () => {
    expect(FEISHU_POLL_INTERVAL_MS).toBe(1_200);
    expect(FEISHU_POLL_RETRY_BASE_MS).toBe(1_500);
    expect(FEISHU_POLL_RETRY_MAX_MS).toBe(10_000);
    expect(feishuPollRetryDelayMs(0)).toBe(1_500);
    expect(feishuPollRetryDelayMs(1)).toBe(1_500);
    expect(feishuPollRetryDelayMs(2)).toBe(3_000);
    expect(feishuPollRetryDelayMs(3)).toBe(6_000);
    expect(feishuPollRetryDelayMs(4)).toBe(10_000);
    expect(feishuPollRetryDelayMs(5)).toBe(10_000);
  });

  it('classifies HTTP 200, 404, 5xx and network errors accurately', () => {
    const prev = { id: 'job-a', status: 'configuring_permissions' as const, appId: 'cli_keep_99', registrationMode: 'web' as const };

    expect(resolveFeishuPollHttpResponse({
      status: 200,
      ok: true,
      body: { job: { ...prev, status: 'configuring_permissions' } },
      previousJob: prev,
      consecutiveFailures: 3,
    })).toEqual({
      kind: 'updated',
      job: { ...prev, status: 'configuring_permissions' },
      terminal: false,
      nextDelayMs: 1_200,
    });

    expect(resolveFeishuPollHttpResponse({
      status: 200,
      ok: true,
      body: { job: { ...prev, status: 'cancelled' } },
      previousJob: prev,
      consecutiveFailures: 0,
    })).toEqual({
      kind: 'updated',
      job: { ...prev, status: 'cancelled' },
      terminal: true,
      nextDelayMs: null,
    });

    const notFound = resolveFeishuPollHttpResponse({
      status: 404,
      ok: false,
      body: { error: 'unknown_onboarding_job', message: '任务不存在' },
      previousJob: prev,
      consecutiveFailures: 2,
    });
    expect(notFound).toEqual({
      kind: 'not_found',
      error: '任务不存在',
      job: {
        ...prev,
        status: 'failed',
        error: 'unknown_onboarding_job',
        message: '任务不存在',
      },
    });

    expect(resolveFeishuPollHttpResponse({
      status: 503,
      ok: false,
      body: { error: 'daemon_restarting' },
      previousJob: prev,
      consecutiveFailures: 0,
    })).toEqual({
      kind: 'transient_error',
      error: 'daemon_restarting',
      retryCount: 1,
      nextDelayMs: 1_500,
    });

    expect(resolveFeishuPollHttpResponse({
      status: 502,
      ok: false,
      body: null,
      previousJob: prev,
      consecutiveFailures: 2,
    })).toEqual({
      kind: 'transient_error',
      error: 'http_502',
      retryCount: 3,
      nextDelayMs: 6_000,
    });

    expect(resolveFeishuPollNetworkError(new Error('socket hang up'), 3)).toEqual({
      kind: 'transient_error',
      error: 'socket hang up',
      retryCount: 4,
      nextDelayMs: 10_000,
    });
  });

  it('governs polling stop, server cancel, dialog dismissal, confirmation and back-to-edit rules', () => {
    expect(shouldStopFeishuPolling({ status: 'completed' })).toBe(true);
    expect(shouldStopFeishuPolling({ status: 'failed' })).toBe(true);
    expect(shouldStopFeishuPolling({ status: 'cancelled' })).toBe(true);
    expect(shouldStopFeishuPolling({ status: 'needs_owner' })).toBe(true);
    expect(shouldStopFeishuPolling({ status: 'waiting_for_scan' })).toBe(false);
    expect(shouldStopFeishuPolling({ status: 'configuring_permissions' })).toBe(false);
    expect(shouldStopFeishuPolling({ status: 'needs_hosted_enrollment' })).toBe(false);

    // needs_owner stops polling yet still owns a server draft that must be cancelled on exit.
    expect(needsServerCancelOnExit({ id: 'j1', status: 'needs_owner' })).toBe(true);
    expect(needsServerCancelOnExit({ id: 'j1', status: 'waiting_for_scan' })).toBe(true);
    expect(needsServerCancelOnExit({ id: 'j1', status: 'needs_hosted_enrollment' })).toBe(false);
    expect(needsServerCancelOnExit({ id: 'j1', status: 'completed' })).toBe(false);
    expect(needsServerCancelOnExit({ id: 'j1', status: 'failed' })).toBe(false);
    expect(needsServerCancelOnExit({ id: '', status: 'needs_owner' })).toBe(false);

    expect(canCloseFeishuOnboardingDialog({ cancelling: false, viewKind: 'job', jobStatus: 'needs_owner' })).toBe(true);
    expect(canCloseFeishuOnboardingDialog({ cancelling: true, viewKind: 'job', jobStatus: 'needs_owner' })).toBe(false);
    expect(canCloseFeishuOnboardingDialog({ cancelling: false, viewKind: 'job', jobStatus: 'configuring_permissions' })).toBe(false);
    expect(requiresCancelConfirmation({ status: 'needs_owner' })).toBe(true);
    expect(requiresCancelConfirmation({ status: 'waiting_for_scan' })).toBe(false);

    expect(canBackToOnboardingForm({ status: 'waiting_for_scan' })).toBe(true);
    expect(canBackToOnboardingForm({ status: 'failed', registrationMode: 'web' })).toBe(true);
    expect(canBackToOnboardingForm({ status: 'failed', registrationMode: 'local' })).toBe(true);
    expect(canBackToOnboardingForm({ status: 'failed', appId: 'cli_created', registrationMode: 'web' })).toBe(false);
    expect(canBackToOnboardingForm({ status: 'failed', registrationMode: 'manual' })).toBe(false);
    expect(canBackToOnboardingForm({ status: 'needs_owner', appId: 'cli_created' })).toBe(false);

    expect(onboardingPollCopy('zh').retryCheckLabel).toBe('立即重查');
    expect(onboardingPollCopy('en').retryCheckLabel).toBe('Retry check');
    expect(onboardingPollCopy('zh').backToEditLabel).toBe('返回修改');
    expect(onboardingPollCopy('en').backToEditLabel).toBe('Back to edit');
  });
});

describe('Feishu onboarding polling resilience in BotOnboardingDialog', () => {
  it('retains appId and status across transient network/5xx errors, retries with bounded exponential backoff, and resets backoff after success', async () => {
    vi.useFakeTimers();
    const pollTimes: number[] = [];
    let pollAttempt = 0;

    stubFetch(url => {
      if (url === '/api/cli-options') return { body: cliOptions() };
      if (url === '/api/bot-onboarding/start') {
        return {
          body: {
            job: {
              id: 'job-resilient',
              status: 'configuring_permissions',
              appId: 'cli_keep_001',
              appName: '助手甲',
              registrationMode: 'web',
            },
          },
        };
      }
      if (url === '/api/bot-onboarding/job-resilient') {
        pollTimes.push(Date.now());
        pollAttempt += 1;
        if (pollAttempt === 1) return new Error('network reset');
        if (pollAttempt === 2) return { status: 503, body: { error: 'daemon_restarting' } };
        if (pollAttempt === 3) return { status: 502, rawText: '<html>502 Bad Gateway</html>' };
        if (pollAttempt === 4) return { status: 500, body: { message: 'upstream_timeout' } };
        if (pollAttempt === 5) return { status: 503, body: { error: 'still_busy' } };
        if (pollAttempt === 6) {
          return {
            body: {
              job: {
                id: 'job-resilient',
                status: 'configuring_permissions',
                appId: 'cli_keep_001',
                appName: '助手甲',
                permissionStatusMsg: 'publishing',
                registrationMode: 'web',
              },
            },
          };
        }
        if (pollAttempt === 7) return { status: 503, body: { error: 'blip_after_recovery' } };
        return {
          body: {
            job: {
              id: 'job-resilient',
              status: 'completed',
              appId: 'cli_keep_001',
              appName: '助手甲',
              liveStarted: true,
              registrationMode: 'web',
            },
          },
        };
      }
      return undefined;
    });

    const dialog = await openDialog();
    await submitForm();
    const submittedAt = Date.now();

    // 1st poll (+1.2s) -> network error: must NOT transition to failed, must retain appId.
    await act(async () => { await vi.advanceTimersByTimeAsync(1_200); });
    await flush();
    expect(pollAttempt).toBe(1);
    expect(dialog.root.findAll(n => n.props.className === 'onboarding-status status-configuring_permissions')).toHaveLength(1);
    expect(dialog.root.findAll(n => n.props.className === 'onboarding-status status-failed')).toHaveLength(0);
    expect(textOf(dialog.root.findByProps({ className: 'onboarding-meta' }))).toContain('cli_keep_001');
    const banner1 = dialog.root.findByProps({ 'data-onboarding-poll-error': '' });
    expect(banner1.props['data-onboarding-poll-retries']).toBe('1');
    expect(textOf(banner1)).toContain('network reset');

    // Advance through 4 more failures: 1.5s, 3s, 6s, 10s, then 6th poll (+10s capped) succeeds.
    for (const delay of [1_500, 3_000, 6_000, 10_000]) {
      await act(async () => { await vi.advanceTimersByTimeAsync(delay); });
      await flush();
    }
    expect(pollAttempt).toBe(5);
    expect(dialog.root.findByProps({ 'data-onboarding-poll-error': '' }).props['data-onboarding-poll-retries']).toBe('5');
    expect(textOf(dialog.root.findByProps({ className: 'onboarding-meta' }))).toContain('cli_keep_001');

    // 6th poll (+10s cap) succeeds -> clears transient error banner.
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    await flush();
    expect(pollAttempt).toBe(6);
    expect(dialog.root.findAll(n => n.props['data-onboarding-poll-error'] !== undefined)).toHaveLength(0);

    // Backoff was reset on success: 7th poll runs at steady-state +1.2s, fails -> retryCount resets to 1.
    await act(async () => { await vi.advanceTimersByTimeAsync(1_200); });
    await flush();
    expect(pollAttempt).toBe(7);
    expect(dialog.root.findByProps({ 'data-onboarding-poll-error': '' }).props['data-onboarding-poll-retries']).toBe('1');

    // 8th poll runs after reset base backoff +1.5s -> completes and stops polling.
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    await flush();
    expect(pollAttempt).toBe(8);
    expect(dialog.root.findAll(n => n.props.className === 'onboarding-status status-completed')).toHaveLength(1);
    expect(dialog.root.findAll(n => n.props['data-onboarding-poll-error'] !== undefined)).toHaveLength(0);

    // Confirm exact serial backoff gaps before and after recovery.
    const gaps = pollTimes.slice(1).map((at, idx) => at - pollTimes[idx]!);
    expect(pollTimes[0]! - submittedAt).toBe(1_200);
    expect(gaps).toEqual([1_500, 3_000, 6_000, 10_000, 10_000, 1_200, 1_500]);

    // No further polling after completion.
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(pollAttempt).toBe(8);
  });

  it('supports manual immediate retry check and switches retry prompt copy by locale', async () => {
    vi.useFakeTimers();
    let pollAttempt = 0;

    stubFetch(url => {
      if (url === '/api/cli-options') return { body: cliOptions() };
      if (url === '/api/bot-onboarding/start') {
        return { body: { job: { id: 'job-retry-now', status: 'verifying', appId: 'cli_retry_002' } } };
      }
      if (url === '/api/bot-onboarding/job-retry-now') {
        pollAttempt += 1;
        if (pollAttempt === 1) return { status: 503, body: { error: 'temporary_outage' } };
        return { body: { job: { id: 'job-retry-now', status: 'completed', appId: 'cli_retry_002', liveStarted: true } } };
      }
      return undefined;
    });

    const dialog = await openDialog();
    await submitForm();

    await act(async () => { await vi.advanceTimersByTimeAsync(1_200); });
    await flush();
    expect(pollAttempt).toBe(1);
    const retryBtnZh = dialog.root.findByProps({ 'data-onboarding-poll-retry': '' });
    expect(textOf(retryBtnZh)).toBe('立即重查');

    await act(async () => { setTestLocale('en'); });
    await flush();
    const retryBtnEn = dialog.root.findByProps({ 'data-onboarding-poll-retry': '' });
    expect(textOf(retryBtnEn)).toBe('Retry check');
    expect(textOf(dialog.root.findByProps({ 'data-onboarding-poll-error': '' }))).toContain('App ID and progress are preserved');

    // Click manual retry immediately without advancing timers (0ms elapsed).
    await act(async () => { retryBtnEn.props.onClick(); });
    await flush();
    expect(pollAttempt).toBe(2);
    expect(dialog.root.findAll(n => n.props.className === 'onboarding-status status-completed')).toHaveLength(1);
    expect(dialog.root.findAll(n => n.props['data-onboarding-poll-error'] !== undefined)).toHaveLength(0);

    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(pollAttempt).toBe(2);
  });

  it('stops polling on HTTP 404 while preserving already-acquired appId and avoiding duplicate-create back button', async () => {
    vi.useFakeTimers();
    let pollAttempt = 0;

    stubFetch(url => {
      if (url === '/api/cli-options') return { body: cliOptions() };
      if (url === '/api/bot-onboarding/start') {
        return {
          body: {
            job: {
              id: 'job-gone',
              status: 'configuring_permissions',
              appId: 'cli_preserve_404',
              appName: 'SavedApp',
              registrationMode: 'web',
            },
          },
        };
      }
      if (url === '/api/bot-onboarding/job-gone') {
        pollAttempt += 1;
        return { status: 404, body: { error: 'unknown_onboarding_job' } };
      }
      return undefined;
    });

    const dialog = await openDialog();
    await submitForm();

    await act(async () => { await vi.advanceTimersByTimeAsync(1_200); });
    await flush();
    expect(pollAttempt).toBe(1);
    expect(dialog.root.findAll(n => n.props.className === 'onboarding-status status-failed')).toHaveLength(1);
    expect(textOf(dialog.root.findByProps({ className: 'onboarding-meta' }))).toContain('cli_preserve_404');
    // Since appId is already known, do not show generic back-to-form button that could create another app.
    expect(dialog.root.findAll(n => n.props['data-onboarding-back-to-form'] !== undefined)).toHaveLength(0);

    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(pollAttempt).toBe(1);
  });

  it('stops polling when the server reports terminal cancelled status', async () => {
    vi.useFakeTimers();
    let pollAttempt = 0;

    stubFetch(url => {
      if (url === '/api/cli-options') return { body: cliOptions() };
      if (url === '/api/bot-onboarding/start') {
        return { body: { job: { id: 'job-cancelled', status: 'verifying' } } };
      }
      if (url === '/api/bot-onboarding/job-cancelled') {
        pollAttempt += 1;
        return { body: { job: { id: 'job-cancelled', status: 'cancelled', message: '已取消本次添加' } } };
      }
      return undefined;
    });

    const onClose = vi.fn();
    const dialog = await openDialog(onClose);
    await submitForm();

    await act(async () => { await vi.advanceTimersByTimeAsync(1_200); });
    await flush();
    expect(pollAttempt).toBe(1);
    expect(dialog.root.findAll(n => n.props.className === 'onboarding-status status-cancelled')).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(pollAttempt).toBe(1);
  });
});

describe('needs_owner safe exit and step backtracking', () => {
  it('allows cancelling out of needs_owner with confirmation and server draft cleanup, and honors declined confirmation', async () => {
    const onClose = vi.fn();
    stubFetch(url => {
      if (url === '/api/cli-options') return { body: cliOptions() };
      if (url === '/api/bot-onboarding/start') {
        return {
          body: {
            job: {
              id: 'job-owner-1',
              status: 'needs_owner',
              appId: 'cli_owner_draft',
              suggestedOwner: 'alice@corp.com',
            },
          },
        };
      }
      if (url === '/api/bot-onboarding/job-owner-1/cancel') {
        return { body: { ok: true, job: { id: 'job-owner-1', status: 'failed', error: 'cancelled' } } };
      }
      return undefined;
    });

    const dialog = await openDialog(onClose);
    await submitForm();
    expect(dialog.root.findAll(n => n.props.className === 'onboarding-status status-needs_owner')).toHaveLength(1);
    const cancelBtn = dialog.root.findByProps({ 'data-onboarding-cancel-owner': '' });

    // Declining confirmation keeps the user in needs_owner without calling cancel or closing.
    confirmMock.mockResolvedValueOnce(false);
    await act(async () => { cancelBtn.props.onClick(); });
    await flush();
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(confirmMock.mock.calls[0]?.[0]?.message).toContain('cli_owner_draft');
    expect(calls.filter(c => c.url === '/api/bot-onboarding/job-owner-1/cancel')).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();
    expect(dialog.root.findByProps({ id: 'ob-owner' }).props.value).toBe('alice@corp.com');

    // Confirming via Escape (dialog onCancel) triggers server draft cleanup and closes safely.
    confirmMock.mockResolvedValueOnce(true);
    const dialogEl = dialog.root.findByType('dialog');
    await act(async () => { dialogEl.props.onCancel({ preventDefault() {} }); });
    await flush();
    expect(confirmMock).toHaveBeenCalledTimes(2);
    expect(calls.filter(c => c.url === '/api/bot-onboarding/job-owner-1/cancel' && c.method === 'POST')).toHaveLength(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('surfaces cancel error and stays open without starting polling when cancelling needs_owner fails', async () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    stubFetch(url => {
      if (url === '/api/cli-options') return { body: cliOptions() };
      if (url === '/api/bot-onboarding/start') {
        return { body: { job: { id: 'job-owner-err', status: 'needs_owner', appId: 'cli_owner_err' } } };
      }
      if (url === '/api/bot-onboarding/job-owner-err/cancel') {
        return { status: 500, body: { error: 'disk_busy', message: '清理草稿失败' } };
      }
      return undefined;
    });

    const dialog = await openDialog(onClose);
    await submitForm();
    const cancelBtn = dialog.root.findByProps({ 'data-onboarding-cancel-owner': '' });

    await act(async () => { cancelBtn.props.onClick(); });
    await flush();
    expect(onClose).not.toHaveBeenCalled();
    expect(textOf(dialog.root.findByProps({ className: 'form-error' }))).toBe('清理草稿失败');

    // Must not start background polling for needs_owner after cancel failure.
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(calls.filter(c => c.url === '/api/bot-onboarding/job-owner-err')).toHaveLength(0);
  });

  it('preserves form inputs when returning to edit from waiting_for_scan and from failed without appId', async () => {
    let startCount = 0;
    stubFetch(url => {
      if (url === '/api/cli-options') return { body: cliOptions() };
      if (url === '/api/bot-onboarding/start') {
        startCount += 1;
        if (startCount === 1) {
          return { body: { job: { id: 'job-scan-back', status: 'waiting_for_scan', registrationMode: 'web' } } };
        }
        return { status: 503, body: { error: 'daemon_unavailable' } };
      }
      if (url === '/api/bot-onboarding/job-scan-back/cancel') {
        return { body: { ok: true, job: { id: 'job-scan-back', status: 'failed', error: 'cancelled' } } };
      }
      return undefined;
    });

    const dialog = await openDialog();
    await act(async () => {
      dialog.root.findByProps({ id: 'ob-app-name' }).props.onChange({ currentTarget: { value: '研发值班助手' } });
    });
    await act(async () => {
      dialog.root.findByProps({ id: 'ob-dir-mode' }).props.onChange('card');
    });
    await act(async () => {
      dialog.root.findByProps({ id: 'ob-dir' }).props.onChange({ currentTarget: { value: '/repos/botmux' } });
    });
    await flush();

    // Submit -> waiting_for_scan -> click Back to edit -> cancels job and keeps form values.
    await submitForm();
    expect(dialog.root.findAll(n => n.props.className === 'onboarding-status status-waiting_for_scan')).toHaveLength(1);
    const backFromScan = dialog.root.findByProps({ 'data-onboarding-back-to-form': '' });
    expect(textOf(backFromScan)).toBe('返回修改');

    await act(async () => { backFromScan.props.onClick(); });
    await flush();
    expect(calls.filter(c => c.url === '/api/bot-onboarding/job-scan-back/cancel' && c.method === 'POST')).toHaveLength(1);
    expect(dialog.root.findByProps({ id: 'ob-app-name' }).props.value).toBe('研发值班助手');
    expect(dialog.root.findByProps({ id: 'ob-dir' }).props.value).toBe('/repos/botmux');

    // Submit again -> immediate failed without appId -> Back to edit returns to form preserving values.
    await submitForm();
    expect(dialog.root.findAll(n => n.props.className === 'onboarding-status status-failed')).toHaveLength(1);
    const backFromFailed = dialog.root.findByProps({ 'data-onboarding-back-to-form': '' });
    await act(async () => { backFromFailed.props.onClick(); });
    await flush();
    expect(dialog.root.findByProps({ id: 'ob-app-name' }).props.value).toBe('研发值班助手');
    expect(dialog.root.findByProps({ id: 'ob-dir' }).props.value).toBe('/repos/botmux');
  });
});

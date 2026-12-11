import { describe, expect, it, vi } from 'vitest';
import {
  flushCliLaunchNoticesForVisibleTurn,
  handleCliLaunchNoticeReport,
  resolveCliLaunchNoticeForSupportedLaunch,
  type CliLaunchNoticeDeliveryHooks,
  type CliLaunchNoticeReport,
  type CliLaunchNoticeSessionState,
} from '../src/services/cli-launch-notice-delivery.js';
import {
  isCliLaunchNoticeProtocolMessage,
  isWorkerScopedNoticeProtocolMessage,
} from '../src/services/structured-notice-protocol.js';
import { admitSessionCommand } from '../src/services/session-command-gateway.js';
import { createOpenCodeAdapter } from '../src/adapters/cli/opencode.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';

function makeReport(version = '1.17.11', turnId = 'om_silent'): CliLaunchNoticeReport {
  return {
    key: `opencode-auto-${version}`, kind: 'opencode_auto_needs_newer_cli', flag: '--auto', version,
    message: `upgrade OpenCode ${version}`, turnId,
  };
}
const report = makeReport();

function fixture(deliver?: CliLaunchNoticeDeliveryHooks['deliver']) {
  const ds: CliLaunchNoticeSessionState = {};
  const delivered: CliLaunchNoticeReport[] = [];
  const acknowledged: string[] = [];
  const attention: CliLaunchNoticeReport[] = [];
  const hooks: CliLaunchNoticeDeliveryHooks = {
    onAttention: item => attention.push(item),
    deliver: deliver ?? (async item => { delivered.push(item); }),
    acknowledge: key => { acknowledged.push(key); },
    log: () => {},
  };
  return { ds, delivered, acknowledged, attention, hooks };
}

describe('daemon-owned CLI launch notice delivery', () => {
  it('keeps a silent report pending and delivers it at a visible receipt without another launch', async () => {
    const f = fixture();
    await handleCliLaunchNoticeReport({ ds: f.ds, report, auxUiSuppressed: true, hooks: f.hooks });
    await handleCliLaunchNoticeReport({ ds: f.ds, report, auxUiSuppressed: true, hooks: f.hooks });
    expect(f.delivered).toEqual([]);
    expect(f.acknowledged).toEqual([]);
    expect(f.attention).toHaveLength(1);

    await flushCliLaunchNoticesForVisibleTurn({ ds: f.ds, turnId: 'om_visible', hooks: f.hooks });
    expect(f.delivered).toEqual([{ ...report, turnId: 'om_visible' }]);
    expect(f.acknowledged).toEqual([report.key]);

    await flushCliLaunchNoticesForVisibleTurn({ ds: f.ds, turnId: 'om_later', hooks: f.hooks });
    await handleCliLaunchNoticeReport({
      ds: f.ds, report: { ...report, turnId: 'om_later' }, auxUiSuppressed: false, hooks: f.hooks,
    });
    expect(f.delivered).toHaveLength(1);
    expect(f.acknowledged).toEqual([report.key, report.key]);
    expect(f.attention).toHaveLength(1);
  });

  it('retains a failed visible delivery for the next visible turn', async () => {
    const send = vi.fn()
      .mockRejectedValueOnce(new Error('temporary send failure'))
      .mockResolvedValueOnce(undefined);
    const f = fixture(send);
    await handleCliLaunchNoticeReport({
      ds: f.ds, report: { ...report, turnId: 'om_visible' }, auxUiSuppressed: false, hooks: f.hooks,
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(f.acknowledged).toEqual([]);

    await flushCliLaunchNoticesForVisibleTurn({ ds: f.ds, turnId: 'om_retry', hooks: f.hooks });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![0].turnId).toBe('om_retry');
    expect(f.acknowledged).toEqual([report.key]);
  });

  it('routes ACK/delivery failures to warn while normal traces stay on log', async () => {
    // Delivery failure must use the warn hook when provided (the daemon wiring
    // maps warn -> logger.warn), not the info-level log hook.
    const warn = vi.fn();
    const log = vi.fn();
    const failed = fixture(async () => {
      throw new Error('send boom');
    });
    failed.hooks.warn = warn;
    failed.hooks.log = log;
    await handleCliLaunchNoticeReport({
      ds: failed.ds, report: { ...report, turnId: 'om_visible' }, auxUiSuppressed: false, hooks: failed.hooks,
    });
    expect(warn.mock.calls.some(call => String(call[0]).includes('delivery failed'))).toBe(true);
    expect(log.mock.calls.some(call => String(call[0]).includes('delivery failed'))).toBe(false);

    // ACK failure is a genuine failure too.
    const ackWarn = vi.fn();
    const ackLog = vi.fn();
    const ack = fixture();
    ack.hooks.warn = ackWarn;
    ack.hooks.log = ackLog;
    ack.hooks.acknowledge = () => {
      throw new Error('ack boom');
    };
    await handleCliLaunchNoticeReport({
      ds: ack.ds, report: { ...report, turnId: 'om_visible' }, auxUiSuppressed: false, hooks: ack.hooks,
    });
    await flushCliLaunchNoticesForVisibleTurn({ ds: ack.ds, turnId: 'om_visible', hooks: ack.hooks });
    expect(ackWarn.mock.calls.some(call => String(call[0]).includes('ACK failed'))).toBe(true);
    expect(ackLog.mock.calls.some(call => String(call[0]).includes('ACK failed'))).toBe(false);
  });

  it('coalesces concurrent reports while the visible send is unsettled', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const send = vi.fn(() => gate);
    const f = fixture(send);
    const first = handleCliLaunchNoticeReport({
      ds: f.ds, report: { ...report, turnId: 'om_visible' }, auxUiSuppressed: false, hooks: f.hooks,
    });
    const second = handleCliLaunchNoticeReport({
      ds: f.ds, report: { ...report, turnId: 'om_visible' }, auxUiSuppressed: false, hooks: f.hooks,
    });
    const third = flushCliLaunchNoticesForVisibleTurn({ ds: f.ds, turnId: 'om_visible', hooks: f.hooks });
    expect(send).toHaveBeenCalledTimes(1);
    expect(f.acknowledged).toEqual([]);

    release();
    await Promise.all([first, second, third]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(f.acknowledged).toContain(report.key);
  });

  it('coalesces equivalent version spellings into one in-flight delivery', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const send = vi.fn(() => gate);
    const f = fixture(send);
    const beta = makeReport('1.17.11-beta.1', 'om_visible');
    const stable = makeReport('1.17.11', 'om_visible');
    const first = handleCliLaunchNoticeReport({ ds: f.ds, report: beta, auxUiSuppressed: false, hooks: f.hooks });
    const second = handleCliLaunchNoticeReport({ ds: f.ds, report: stable, auxUiSuppressed: false, hooks: f.hooks });
    expect(send).toHaveBeenCalledTimes(1);

    release();
    await Promise.all([first, second]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(f.acknowledged).toContain(beta.key);
    expect(f.acknowledged).toContain(stable.key);
    // Existing distinct-patch tests continue to cover 1.17.10 → 1.17.11 ordering.
  });

  it.each(['flush', 'report'])('retries a failed in-flight send at the latest visible %s', async mode => {
    let rejectFirst!: (error: Error) => void;
    const gate = new Promise<void>((_resolve, reject) => { rejectFirst = reject; });
    const send = vi.fn().mockImplementationOnce(() => gate).mockResolvedValue(undefined);
    const f = fixture(send);
    const first = handleCliLaunchNoticeReport({
      ds: f.ds, report: { ...report, turnId: 'om_visible_a' }, auxUiSuppressed: false, hooks: f.hooks,
    });
    const second = mode === 'flush'
      ? flushCliLaunchNoticesForVisibleTurn({ ds: f.ds, turnId: 'om_visible_b', hooks: f.hooks })
      : handleCliLaunchNoticeReport({
        ds: f.ds, report: { ...report, turnId: 'om_visible_b' }, auxUiSuppressed: false, hooks: f.hooks,
      });
    const third = flushCliLaunchNoticesForVisibleTurn({ ds: f.ds, turnId: 'om_visible_c', hooks: f.hooks });
    expect(send).toHaveBeenCalledTimes(1);

    rejectFirst(new Error('first visible send failed'));
    await Promise.all([first, second, third]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.map(call => call[0].turnId)).toEqual(['om_visible_a', 'om_visible_c']);
    expect(f.acknowledged).toContain(report.key);
  });

  it('keeps the latest visible attribution when a silent report arrives during a retry wait', async () => {
    let rejectFirst!: (error: Error) => void;
    const gate = new Promise<void>((_resolve, reject) => { rejectFirst = reject; });
    const send = vi.fn().mockImplementationOnce(() => gate).mockResolvedValue(undefined);
    const f = fixture(send);
    const first = handleCliLaunchNoticeReport({
      ds: f.ds, report: { ...report, turnId: 'om_visible_a' }, auxUiSuppressed: false, hooks: f.hooks,
    });
    const visibleRetry = flushCliLaunchNoticesForVisibleTurn({ ds: f.ds, turnId: 'om_visible_b', hooks: f.hooks });
    await handleCliLaunchNoticeReport({
      ds: f.ds, report: { ...report, turnId: 'om_silent_restart' }, auxUiSuppressed: true, hooks: f.hooks,
    });

    rejectFirst(new Error('first visible send failed'));
    await Promise.all([first, visibleRetry]);
    expect(send.mock.calls.map(call => call[0].turnId)).toEqual(['om_visible_a', 'om_visible_b']);
  });

  it('does not repost after delivery when the worker ACK fails', async () => {
    const f = fixture();
    let failAck = true;
    f.hooks.acknowledge = key => {
      if (failAck) throw new Error('worker disconnected');
      f.acknowledged.push(key);
    };
    await handleCliLaunchNoticeReport({
      ds: f.ds, report: { ...report, turnId: 'om_visible' }, auxUiSuppressed: false, hooks: f.hooks,
    });
    expect(f.delivered).toHaveLength(1);

    failAck = false;
    await handleCliLaunchNoticeReport({
      ds: f.ds, report: { ...report, turnId: 'om_visible' }, auxUiSuppressed: false, hooks: f.hooks,
    });
    expect(f.delivered).toHaveLength(1);
    expect(f.acknowledged).toEqual([report.key]);
  });

  it('replaces an unseen older version instead of delivering both', async () => {
    const f = fixture();
    await handleCliLaunchNoticeReport({ ds: f.ds, report: makeReport('1.17.10'), auxUiSuppressed: true, hooks: f.hooks });
    await handleCliLaunchNoticeReport({ ds: f.ds, report: makeReport('1.17.11'), auxUiSuppressed: true, hooks: f.hooks });
    await flushCliLaunchNoticesForVisibleTurn({ ds: f.ds, turnId: 'om_visible', hooks: f.hooks });
    expect(f.delivered.map(item => item.version)).toEqual(['1.17.11']);
  });

  it('does not re-enqueue an older report after a newer visible delivery', async () => {
    const f = fixture();
    const old = makeReport('1.17.10');
    await handleCliLaunchNoticeReport({ ds: f.ds, report: old, auxUiSuppressed: true, hooks: f.hooks });
    await handleCliLaunchNoticeReport({
      ds: f.ds, report: makeReport('1.17.11', 'om_visible'), auxUiSuppressed: false, hooks: f.hooks,
    });
    await flushCliLaunchNoticesForVisibleTurn({ ds: f.ds, turnId: 'om_later', hooks: f.hooks });
    expect(f.delivered.map(item => item.version)).toEqual(['1.17.11']);

    await handleCliLaunchNoticeReport({
      ds: f.ds, report: { ...old, turnId: 'om_late_old' }, auxUiSuppressed: false, hooks: f.hooks,
    });
    expect(f.delivered.map(item => item.version)).toEqual(['1.17.11']);
    expect(f.acknowledged).toContain(old.key);
  });
});

describe('worker-scoped launch notice protocol', () => {
  it('accepts only the exact keyed OpenCode report, not arbitrary user notices', () => {
    const cliLaunchNotice = {
      key: `opencode_auto_needs_newer_cli\0--auto\0${'1.17.11'}`,
      kind: 'opencode_auto_needs_newer_cli', flag: '--auto', version: '1.17.11',
    };
    const valid = { type: 'user_notify', message: 'upgrade', cliLaunchNotice };
    expect(isCliLaunchNoticeProtocolMessage(valid)).toBe(true);
    expect(isWorkerScopedNoticeProtocolMessage(valid)).toBe(true);
    for (const invalid of [
      { type: 'user_notify', message: 'ordinary warning' },
      { ...valid, message: {} },
      { ...valid, cliLaunchNotice: { ...cliLaunchNotice, kind: 'other' } },
      { ...valid, cliLaunchNotice: { ...cliLaunchNotice, key: 'forged' } },
      { ...valid, cliLaunchNotice: { ...cliLaunchNotice, flag: '' } },
    ]) {
      expect(isCliLaunchNoticeProtocolMessage(invalid)).toBe(false);
      expect(isWorkerScopedNoticeProtocolMessage(invalid)).toBe(false);
    }
    const supportedNotice = {
      ...cliLaunchNotice, version: '1.17.12',
      key: `opencode_auto_needs_newer_cli\0--auto\0${'1.17.12'}`,
      pendingKeys: [cliLaunchNotice.key],
    };
    expect(isWorkerScopedNoticeProtocolMessage({
      type: 'cli_launch_notice_resolved', cliLaunchNotice: supportedNotice,
    })).toBe(true);
    expect(isWorkerScopedNoticeProtocolMessage({
      type: 'cli_launch_notice_resolved',
      cliLaunchNotice: { ...supportedNotice, pendingKeys: ['unrelated-key'] },
    })).toBe(false);
    expect(isWorkerScopedNoticeProtocolMessage({
      type: 'user_notify', kind: 'structured_turn_not_collected', turnId: 'om_turn', noticeId: 'notice-1',
    })).toBe(true);
    expect(admitSessionCommand('cli_launch_notice_ack', undefined)).toEqual({ allowed: true });
  });
});

describe('known-supported launch resolution', () => {
  it('settles both worker and daemon pending without a stale visible notice', async () => {
    const adapter = createOpenCodeAdapter('/unused/opencode');
    const oldKey = `opencode_auto_needs_newer_cli\0--auto\0${'1.17.11'}`;
    const ds: CliLaunchNoticeSessionState = {};
    const delivered: CliLaunchNoticeReport[] = [];
    const acknowledged: string[] = [];
    const scope: Record<string, any> = {
      cliLaunchNoticesSent: new Set<string>(),
      cliLaunchNoticesPending: new Map<string, any>(),
      currentBotmuxTurnId: 'om_silent', currentBotmuxDispatchAttempt: 1,
      cliName: () => 'OpenCode',
      t: (_key: string, params: Record<string, string>) => `upgrade ${params.version}`,
      log: () => {},
    };
    const acknowledge = loadWorkerMessageHandler('cli_launch_notice_ack', scope);
    const hooks: CliLaunchNoticeDeliveryHooks = {
      onAttention: () => {},
      deliver: async item => { delivered.push(item); },
      acknowledge: key => {
        acknowledged.push(key);
        void acknowledge({ type: 'cli_launch_notice_ack', key });
      },
      log: () => {},
    };
    scope.send = (msg: any) => {
      if (msg.type === 'user_notify') {
        void handleCliLaunchNoticeReport({
          ds,
          report: {
            ...msg.cliLaunchNotice, message: msg.message, turnId: msg.turnId, dispatchAttempt: msg.dispatchAttempt,
            workerGeneration: 1, launchEpoch: msg.launchEpoch,
          },
          auxUiSuppressed: true, hooks,
        });
      } else if (msg.type === 'cli_launch_notice_resolved') {
        resolveCliLaunchNoticeForSupportedLaunch({
          ds,
          resolution: {
            ...msg.cliLaunchNotice, turnId: msg.turnId, dispatchAttempt: msg.dispatchAttempt,
            workerGeneration: 1, launchEpoch: msg.launchEpoch,
          },
          hooks,
        });
      }
    };
    const postNotice = loadWorkerFunction<(notice: any, reattaching?: boolean, attribution?: any, launchEpoch?: number) => void>('postCliLaunchNotice', scope);
    const postResolution = loadWorkerFunction<(resolution: any, reattaching?: boolean, attribution?: any, launchEpoch?: number) => void>('postCliLaunchResolution', scope);

    adapter.buildArgs({ sessionId: 'sess', resume: false, cliVersion: '1.17.11' });
    postNotice(adapter.launchNotice?.(), false, { turnId: 'om_silent', dispatchAttempt: 1 }, 1);
    await Promise.resolve();
    expect(scope.cliLaunchNoticesPending.size).toBe(1);
    expect(ds.cliLaunchNoticePending?.size).toBe(1);

    const supportedArgs = adapter.buildArgs({ sessionId: 'sess', resume: false, cliVersion: '1.17.12' });
    expect(supportedArgs).toContain('--auto');
    // A hot reattach is not a launch and must not withdraw the pending report.
    postResolution(adapter.launchResolution?.(), true, { turnId: 'om_silent', dispatchAttempt: 1 }, 1);
    expect(scope.cliLaunchNoticesPending.size).toBe(1);
    expect(ds.cliLaunchNoticePending?.size).toBe(1);

    postResolution(adapter.launchResolution?.(), false, { turnId: 'om_silent', dispatchAttempt: 1 }, 2);
    await Promise.resolve();
    expect(scope.cliLaunchNoticesPending.size).toBe(0);
    expect(ds.cliLaunchNoticePending?.size ?? 0).toBe(0);
    expect(acknowledged).toEqual([oldKey]);

    await flushCliLaunchNoticesForVisibleTurn({ ds, turnId: 'om_visible', hooks });
    expect(delivered).toEqual([]);

    // The old pre-resolution IPC may arrive late: same old generation and epoch
    // stays suppressed. A real downgrade in a replacement worker is a new fact.
    await handleCliLaunchNoticeReport({
      ds,
      report: { ...makeReport('1.17.11'), workerGeneration: 1, launchEpoch: 1 },
      auxUiSuppressed: true, hooks,
    });
    expect(ds.cliLaunchNoticePending?.size ?? 0).toBe(0);
    expect(delivered).toEqual([]);

    await handleCliLaunchNoticeReport({
      ds,
      report: { ...makeReport('1.17.11'), workerGeneration: 2, launchEpoch: 1 },
      auxUiSuppressed: true, hooks,
    });
    expect(ds.cliLaunchNoticePending?.size).toBe(1);
    await flushCliLaunchNoticesForVisibleTurn({ ds, turnId: 'om_visible', hooks });
    expect(delivered).toEqual([expect.objectContaining({ version: '1.17.11', turnId: 'om_visible' })]);
  });
});

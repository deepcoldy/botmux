import { describe, expect, it, vi } from 'vitest';
import {
  flushCliLaunchNoticesForVisibleTurn,
  handleCliLaunchNoticeReport,
  type CliLaunchNoticeDeliveryHooks,
  type CliLaunchNoticeReport,
  type CliLaunchNoticeSessionState,
} from '../src/services/cli-launch-notice-delivery.js';
import {
  isCliLaunchNoticeProtocolMessage,
  isWorkerScopedNoticeProtocolMessage,
} from '../src/services/structured-notice-protocol.js';
import { admitSessionCommand } from '../src/services/session-command-gateway.js';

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
    expect(isWorkerScopedNoticeProtocolMessage({
      type: 'user_notify', kind: 'structured_turn_not_collected', turnId: 'om_turn', noticeId: 'notice-1',
    })).toBe(true);
    expect(admitSessionCommand('cli_launch_notice_ack', undefined)).toEqual({ allowed: true });
  });
});

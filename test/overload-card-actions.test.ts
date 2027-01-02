import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/bot-registry.js', async () => ({
  ...await vi.importActual<typeof import('../src/bot-registry.js')>('../src/bot-registry.js'),
  getOwnerOpenId: vi.fn(() => 'ou_owner'),
}));
const { alert, updateMessage, restartBrowser } = vi.hoisted(() => ({
  alert: { enabled: true, targetBotAppId: 'cli_a', browserRestartTargets: [{ bundleId: 'com.example.Web', label: 'Web' }] },
  updateMessage: vi.fn(async (_appId: string, _messageId: string, _card: string) => undefined),
  restartBrowser: vi.fn(),
}));
vi.mock('../src/utils/daemon-discovery.js', () => ({
  listOnlineDaemons: () => [],
  readDaemonDiscovery: () => ({ online: [], unresponsive: [], unresolved: [] }),
}));
vi.mock('../src/global-config.js', async () => ({
  ...await vi.importActual<typeof import('../src/global-config.js')>('../src/global-config.js'),
  readGlobalConfig: () => ({ hostOverloadAlert: alert }),
}));
vi.mock('../src/im/lark/client.js', async () => ({
  ...await vi.importActual<typeof import('../src/im/lark/client.js')>('../src/im/lark/client.js'),
  updateMessage,
}));
vi.mock('../src/core/browser-restart.js', async () => ({
  ...await vi.importActual<typeof import('../src/core/browser-restart.js')>('../src/core/browser-restart.js'),
  restartBrowser,
}));

import {
  buildOverloadAlertCard,
  OVERLOAD_ACTION_CLEAN_STOPPED,
  OVERLOAD_ACTION_KILL_PROCESS,
  OVERLOAD_ACTION_REFRESH,
  OVERLOAD_ACTION_RESTART_BROWSER,
  OVERLOAD_ACTION_SUSPEND_IDLE,
  withMemoryStall,
  type OverloadCardProcess,
  type OverloadCardState,
} from '../src/core/host-overload-alert.js';
import { hostProcessDeps, type EndProcessResult } from '../src/core/overload-processes.js';
import { handleCardAction } from '../src/im/lark/card-handler.js';
import { handleOverloadCardAction } from '../src/im/lark/overload-card-actions.js';
import { _resetOverloadCardWorkForTest, withOverloadCardWork } from '../src/im/lark/overload-card-sync.js';
import { TURN_REPLY_CARD_MAX_BYTES, turnReplyCardRequestBytes } from '../src/im/lark/turn-reply-card-size.js';
import {
  _resetOverloadNoncesForTest, latestOverloadCardState, registerOverloadNonce, saveOverloadCardState,
} from '../src/im/lark/overload-nonce.js';
import { logger } from '../src/utils/logger.js';

const vitestProc: OverloadCardProcess = { pid: 4242, startToken: '777', name: 'vitest', cpuPct: 310, memMB: 2048, owner: 'Alpha · 跑全量' };
const tscProc: OverloadCardProcess = { pid: 4343, startToken: '888', name: 'tsc', cpuPct: 99, memMB: 900 };
const lockedProc: OverloadCardProcess = { pid: 5000, startToken: '999', name: 'node', memMB: 10, lock: 'Botmux 核心进程' };

function cardState(over: Partial<OverloadCardState> = {}): OverloadCardState {
  return {
    nonce: 'nonce', load15: 1000, cpu: 64, mem: 0.67, reasons: ['load'], stopped: 2, idle: 3,
    failedDaemons: 0, totalDaemons: 4, cleanedN: -1, suspendedN: -1, topProcs: [vitestProc, tscProc, lockedProc], ...over,
  };
}

interface Button { text: { content: string }; confirm?: { title: { content: string }; text: { content: string } }; value: Record<string, unknown>; disabled?: boolean }
const buttons = (card: any): Button[] => card.elements.filter((e: any) => e.tag === 'action').flatMap((e: any) => e.actions);
const withAction = (card: any, action: string) => buttons(card).filter(b => b.value.action === action);
const killPids = (card: any) => withAction(card, OVERLOAD_ACTION_KILL_PROCESS).map(b => b.value.pid);

const endProcess = vi.fn<(t: { pid: number; startToken: string }) => Promise<EndProcessResult>>();
const capture = vi.fn();
const countSessions = vi.fn();
const sweepSessions = vi.fn();

const click = (value: Record<string, unknown>, operatorOpenId: string | undefined = 'ou_owner') =>
  handleOverloadCardAction(
    { value, larkAppId: 'cli_a', operatorOpenId, messageId: 'om_card' },
    { countSessions, sweepSessions, endProcess, capture },
  ) as Promise<any>;
const press = (action: string, extra: Record<string, unknown> = {}, st = cardState()) => click({ action, st: JSON.stringify(st), ...extra });
/** Click the real button the card rendered for this process. */
const kill = (p = vitestProc, st = cardState(), operator?: string) => {
  const rendered = withAction(JSON.parse(buildOverloadAlertCard(st)), OVERLOAD_ACTION_KILL_PROCESS).find(b => b.value.pid === p.pid);
  return click(rendered?.value ?? { action: OVERLOAD_ACTION_KILL_PROCESS, pid: p.pid, startToken: p.startToken, st: JSON.stringify(st) }, operator);
};

beforeEach(() => {
  _resetOverloadNoncesForTest();
  _resetOverloadCardWorkForTest();
  registerOverloadNonce('nonce');
  endProcess.mockReset().mockResolvedValue({ status: 'ended' });
  capture.mockReset().mockResolvedValue({ topProcs: [vitestProc, tscProc], at: 1 });
  countSessions.mockReset().mockResolvedValue({ stopped: 0, idle: 0, failedDaemons: 0, totalDaemons: 4 });
  sweepSessions.mockReset().mockResolvedValue({ affected: 2, skipped: 0 });
  restartBrowser.mockReset().mockResolvedValue({ ok: true, relaunched: true });
  updateMessage.mockClear();
  alert.enabled = true;
  alert.targetBotAppId = 'cli_a';
});
afterEach(() => { vi.useRealTimers(); });

describe('process buttons on the card', () => {
  it('gives each endable process its own confirmed button and a locked one none', () => {
    const card = JSON.parse(buildOverloadAlertCard(cardState()));
    expect(killPids(card)).toEqual([4242, 4343]);
    const dialog = withAction(card, OVERLOAD_ACTION_KILL_PROCESS)[0].confirm!;
    const text = `${dialog.title.content}\n${dialog.text.content}`;
    for (const part of ['vitest', '4242', '310%', '2.0 GB', 'Alpha · 跑全量']) expect(text).toContain(part);
    expect(JSON.stringify(card.elements)).toContain('5000');
  });

  it('drops a row whose identity is not exact instead of pointing the button elsewhere', () => {
    const bad = [{ ...vitestProc, pid: 1 }, { ...vitestProc, pid: -5 }, { ...vitestProc, startToken: '' }, { ...vitestProc, pid: 12.5 }, { ...vitestProc, startToken: undefined }];
    for (const p of bad) expect(killPids(JSON.parse(buildOverloadAlertCard(cardState({ topProcs: [p as OverloadCardProcess] }))))).toEqual([]);
  });

  it('hides a cleanup button only when its count is a proven zero', () => {
    const shown = (over: Partial<OverloadCardState>) => {
      const card = JSON.parse(buildOverloadAlertCard(cardState(over)));
      return [withAction(card, OVERLOAD_ACTION_CLEAN_STOPPED).length, withAction(card, OVERLOAD_ACTION_SUSPEND_IDLE).length];
    };
    expect(shown({})).toEqual([1, 1]);
    expect(shown({ stopped: 0 })).toEqual([0, 1]);
    expect(shown({ stopped: 0, idle: 0 })).toEqual([0, 0]);
    expect(shown({ stopped: 0, idle: 0, failedDaemons: 1 })).toEqual([1, 1]);
    expect(shown({ stopped: 0, idle: 0, failedDaemons: 0, totalDaemons: 0 })).toEqual([1, 1]);
  });

  it('says how many daemons did not answer instead of claiming zero sessions', () => {
    const card = buildOverloadAlertCard(cardState({ stopped: 0, idle: 0, failedDaemons: 3, totalDaemons: 50 }));
    expect(card).toContain('3/50');
    expect(card).not.toMatch(/会话 0 个|\(0\)/);
  });

  it('stays inside the Feishu byte budget with every field at its longest, keeping the process rows', () => {
    const long = '长'.repeat(200);
    const topProcs = [1, 2, 3].map(i => ({ ...vitestProc, pid: 4_000_000 + i, name: long, owner: long, startToken: '9'.repeat(40) }));
    const browsers = Array.from({ length: 12 }, (_, i) => ({ bundleId: `com.example.${'b'.repeat(60)}${i}`, label: long, memMB: 4096 }));
    const json = buildOverloadAlertCard(cardState({ topProcs, browsers, restartedBrowsers: [] }), long);
    expect(turnReplyCardRequestBytes(json, `oc_${'0'.repeat(32)}`)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    expect(killPids(JSON.parse(json))).toHaveLength(3);
    const many = { ...cardState({ topProcs }), nonce: 'nonce' };
    expect(withAction(JSON.parse(buildOverloadAlertCard(many)), OVERLOAD_ACTION_RESTART_BROWSER)).toEqual([]);
  });
});

describe('ending a process from the card', () => {
  it('runs for the owner, reports the outcome on the card and writes an audit line', async () => {
    const info = vi.spyOn(logger, 'info');
    const card = await kill();
    expect(endProcess.mock.calls).toEqual([[{ pid: 4242, startToken: '777', name: 'vitest' }]]);
    expect(card.elements).toBeDefined();
    // The sample still listed the process; a button for a dead pid must not come back.
    expect(killPids(card)).toEqual([4343]);
    const line = info.mock.calls.map(c => String(c[0])).filter(l => l.includes('pid=4242')).at(-1)!;
    for (const part of ['ou_owner', 'vitest', 'Alpha', 'ended']) expect(line).toContain(part);
    info.mockRestore();
  });

  it('leaves an audit line before the signal, in case the daemon dies while waiting', async () => {
    const info = vi.spyOn(logger, 'info');
    try {
      let before: string[] = [];
      endProcess.mockImplementationOnce(async () => {
        before = info.mock.calls.map(c => String(c[0])).filter(l => l.includes('pid=4242') && l.includes('ou_owner'));
        return { status: 'ended' };
      });
      await kill();
      expect(before).toHaveLength(1);
    } finally { info.mockRestore(); }
  });

  it('refuses once the alert was turned off or moved to another bot', async () => {
    alert.enabled = false;
    await expect(kill()).resolves.toMatchObject({ toast: { type: 'warning' } });
    alert.enabled = true;
    alert.targetBotAppId = 'cli_other';
    await expect(kill()).resolves.toMatchObject({ toast: { type: 'warning' } });
    expect(endProcess).not.toHaveBeenCalled();
  });

  it.each([['another user', 'ou_other'], ['an unidentified caller', '']])('refuses %s', async (_name, operator) => {
    await expect(kill(vitestProc, cardState(), operator)).resolves.toMatchObject({ toast: { type: 'error' } });
    await expect(click({ action: OVERLOAD_ACTION_REFRESH, st: JSON.stringify(cardState()) }, operator)).resolves.toMatchObject({ toast: { type: 'error' } });
    expect(endProcess).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it('refuses a card from before a restart, a damaged one, and one past its lifetime', async () => {
    const value = { action: OVERLOAD_ACTION_KILL_PROCESS, pid: 4242, startToken: '777' };
    for (const st of [undefined, '{', '{}', JSON.stringify(cardState({ nonce: 'never-issued' }))]) {
      const card = await click({ ...value, st });
      expect(card.elements).toBeDefined();
      expect(buttons(card)).toEqual([]);
    }
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60_000);
    try { expect(buttons(await click({ ...value, st: JSON.stringify(cardState()) }))).toEqual([]); } finally { now.mockRestore(); }
    expect(endProcess).not.toHaveBeenCalled();
  });

  it('refuses a target that is not on the card, or is listed as locked', async () => {
    const st = JSON.stringify(cardState());
    for (const target of [{ pid: 9999, startToken: '777' }, { pid: 4242, startToken: '778' }, { pid: '4242', startToken: '777' }, { pid: 5000, startToken: '999' }]) {
      await expect(click({ action: OVERLOAD_ACTION_KILL_PROCESS, ...target, st })).resolves.toMatchObject({ toast: expect.anything() });
    }
    expect(endProcess).not.toHaveBeenCalled();
  });

  it('trusts the state it saved over the one the button carries', async () => {
    saveOverloadCardState(cardState({ topProcs: [tscProc] }));
    await expect(kill(vitestProc)).resolves.toMatchObject({ toast: expect.anything() });
    expect(endProcess).not.toHaveBeenCalled();
  });

  it('acts once per process, while the other process keeps its own click', async () => {
    let finish!: (r: EndProcessResult) => void;
    endProcess.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const first = kill();
    await expect(kill()).resolves.toMatchObject({ toast: { type: 'info' } });
    await kill(tscProc);
    finish({ status: 'ended' });
    const card = await first;
    expect(endProcess.mock.calls.map(c => c[0].pid)).toEqual([4242, 4343]);
    // Each finished click keeps the other's result.
    expect(killPids(card)).not.toContain(4242);
    await kill();
    expect(endProcess).toHaveBeenCalledTimes(2);
  });

  it.each<[EndProcessResult, boolean]>([
    [{ status: 'ended' }, false],
    [{ status: 'already_exited' }, false],
    [{ status: 'reused' }, false],
    [{ status: 'still_running', state: 'D' }, true],
    [{ status: 'failed', error: 'EPERM' }, true],
    [{ status: 'refused', lock: '无法核实身份' }, true],
    [{ status: 'changed', name: 'tail' }, true],
  ])('after %j the button can be used again: %s', async (result, retry) => {
    endProcess.mockResolvedValue(result);
    const card = await kill();
    expect(killPids(card).includes(4242)).toBe(retry);
    await kill();
    expect(endProcess).toHaveBeenCalledTimes(retry ? 2 : 1);
  });

  it('answers with a card, not a toast, when the work itself throws', async () => {
    endProcess.mockRejectedValueOnce(new Error('boom'));
    capture.mockRejectedValueOnce(new Error('no procfs'));
    const card = await kill();
    expect(killPids(card)).toEqual([4242, 4343]);
  });

  it('keeps what other clicks changed while it was waiting', async () => {
    endProcess.mockImplementationOnce(async () => {
      saveOverloadCardState({ ...(latestOverloadCardState('nonce') ?? cardState()), cleanedN: 7 });
      return { status: 'ended' };
    });
    await kill();
    expect(latestOverloadCardState('nonce')?.cleanedN).toBe(7);
  });

  it('goes from the real card button to a real process exiting', async () => {
    const child = spawn('sleep', ['300'], { stdio: 'ignore' });
    const exited = once(child, 'exit');
    try {
      await once(child, 'spawn');
      const pid = child.pid!;
      await vi.waitFor(async () => {
        expect((await hostProcessDeps.readTable(0)).find(p => p.pid === pid)?.comm).toBe('sleep');
      }, { timeout: 10_000, interval: 50 });
      const target = { pid, startToken: hostProcessDeps.readStartToken(pid)!, name: 'sleep', memMB: 1 };
      const st = cardState({ topProcs: [target] });
      const value = withAction(JSON.parse(buildOverloadAlertCard(st)), OVERLOAD_ACTION_KILL_PROCESS)[0].value;
      const card = await handleCardAction(
        { operator: { open_id: 'ou_owner' }, action: { value } } as any,
        { activeSessions: new Map(), sessionReply: vi.fn(), lastRepoScan: new Map() } as any,
        'cli_a',
      ) as any;
      expect((await exited)[1]).toBe('SIGTERM');
      expect(JSON.stringify(card.elements)).toContain(`PID ${pid}`);
      expect(killPids(card)).not.toContain(pid);
    } finally { child.kill('SIGKILL'); }
  }, 30_000);
});

describe('refreshing the card', () => {
  const refresh = (st = cardState()) => click({ action: OVERLOAD_ACTION_REFRESH, st: JSON.stringify(st) });

  it('replaces metrics, processes and counts, keeps results, and can be repeated', async () => {
    capture.mockResolvedValue({
      reading: { load1: 12, load15: 40, cpuPct: 21, memTotalBytes: 100, memFreeBytes: 50 }, topProcs: [tscProc], at: 1_700_000_000_000,
    });
    const card = await refresh(cardState({ suspendedN: 3 }));
    expect(killPids(card)).toEqual([4343]);
    expect(withAction(card, OVERLOAD_ACTION_CLEAN_STOPPED)).toEqual([]);
    expect(latestOverloadCardState('nonce')).toMatchObject({ load1: 12, load15: 40, cpuPct: 21, mem: 0.5, suspendedN: 3, reasons: ['load'] });
    expect(buttons(await refresh())).not.toEqual([]);
    expect(capture).toHaveBeenCalledTimes(2);
  });

  it('never brings back a process that ended while the sample was being taken', async () => {
    let finish!: (v: unknown) => void;
    capture.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const refreshing = refresh();
    await kill();
    finish({ topProcs: [vitestProc, tscProc], at: 2 });
    expect(killPids(await refreshing)).toEqual([4343]);
  });

  it('ignores a sample older than the one on the card', async () => {
    saveOverloadCardState(cardState({ refreshedAt: 100, load1: 5 }));
    capture.mockResolvedValueOnce({ reading: { load1: 900, load15: 900, memTotalBytes: 2, memFreeBytes: 1 }, topProcs: [], at: 99 });
    expect(killPids(await refresh())).toEqual([4242, 4343]);
    expect(latestOverloadCardState('nonce')?.load1).toBe(5);
  });

  it('keeps the earlier list when a sample fails, and clears it when nothing is heavy any more', async () => {
    capture.mockResolvedValueOnce({ topProcs: null, at: 5 });
    const failed = await refresh();
    expect(killPids(failed)).toEqual([4242, 4343]);
    capture.mockResolvedValueOnce({ topProcs: [], at: 6 });
    const empty = await refresh();
    expect(killPids(empty)).toEqual([]);
    // The two must not look the same to the owner.
    expect(JSON.stringify(failed)).toContain('采样失败');
    expect(JSON.stringify(empty)).not.toContain('采样失败');
  });

  it('runs one at a time and recovers after a failure', async () => {
    let fail!: (e: Error) => void;
    capture.mockReturnValueOnce(new Promise((_r, reject) => { fail = reject; }));
    const first = refresh();
    await expect(refresh()).resolves.toMatchObject({ toast: { type: 'info' } });
    fail(new Error('boom'));
    await expect(first).resolves.toMatchObject({ toast: { type: 'error' } });
    expect((await refresh()).elements).toBeDefined();
  });

  it('keeps the previous counts when counting fails', async () => {
    countSessions.mockRejectedValueOnce(new Error('ipc'));
    await refresh();
    expect(latestOverloadCardState('nonce')).toMatchObject({ stopped: 2, idle: 3 });
  });
});

describe('session and browser buttons', () => {
  it('answers a repeated click without destroying the card', async () => {
    const st = cardState({ browsers: [{ bundleId: 'com.example.Web', label: 'Web', memMB: 1 }] });
    for (const [action, extra] of [
      [OVERLOAD_ACTION_CLEAN_STOPPED, {}], [OVERLOAD_ACTION_SUSPEND_IDLE, {}], [OVERLOAD_ACTION_RESTART_BROWSER, { bundleId: 'com.example.Web' }],
    ] as const) {
      expect((await press(action, extra, st)).elements).toBeDefined();
      await expect(press(action, extra, st)).resolves.toMatchObject({ toast: { type: 'info' } });
    }
    expect(sweepSessions).toHaveBeenCalledTimes(2);
    expect(restartBrowser).toHaveBeenCalledTimes(1);
  });

  it('keeps the button when stuck bots were not swept, and says how many', async () => {
    sweepSessions.mockResolvedValueOnce({ affected: 5, skipped: 3 });
    countSessions.mockResolvedValue({ stopped: 0, idle: 0, failedDaemons: 3, totalDaemons: 4 });
    const partial = await press(OVERLOAD_ACTION_CLEAN_STOPPED);
    expect(withAction(partial, OVERLOAD_ACTION_CLEAN_STOPPED)).toHaveLength(1);
    expect(JSON.stringify(partial)).toMatch(/5 个.*3 个/);
    const done = await press(OVERLOAD_ACTION_CLEAN_STOPPED);
    expect(withAction(done, OVERLOAD_ACTION_CLEAN_STOPPED)).toEqual([]);
    expect(latestOverloadCardState('nonce')).toMatchObject({ cleanedN: 2, results: [] });
  });

  it('reports a browser that did not come back and lets the owner retry', async () => {
    const st = cardState({ browsers: [{ bundleId: 'com.example.Web', label: 'Web', memMB: 1 }] });
    restartBrowser.mockResolvedValueOnce({ ok: true, relaunched: false, error: 'no display' });
    const failed = await press(OVERLOAD_ACTION_RESTART_BROWSER, { bundleId: 'com.example.Web' }, st);
    expect(JSON.stringify(failed)).toContain('no display');
    expect(withAction(failed, OVERLOAD_ACTION_RESTART_BROWSER)).toHaveLength(1);
    const ok = await press(OVERLOAD_ACTION_RESTART_BROWSER, { bundleId: 'com.example.Web' }, st);
    expect(withAction(ok, OVERLOAD_ACTION_RESTART_BROWSER)).toEqual([]);
    expect(JSON.stringify(ok)).not.toContain('no display');
  });
});

describe('overlapping work on one card', () => {
  const pushed = () => updateMessage.mock.calls.map(([, messageId, card]) => ({ messageId, card: JSON.parse(card) }));

  it('shows an unfinished kill as pending on any card rebuilt meanwhile, without its button', async () => {
    let finish!: (r: EndProcessResult) => void;
    endProcess.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const killing = kill();
    const meanwhile = await press(OVERLOAD_ACTION_REFRESH);
    expect(killPids(meanwhile)).toEqual([4343]);
    expect(JSON.stringify(meanwhile)).toContain('4242');
    finish({ status: 'still_running', state: 'S' });
    expect(killPids(await killing)).toEqual([4242, 4343]);
  });

  it('pushes the final state once everything settled, and only when work overlapped', async () => {
    vi.useFakeTimers();
    await kill(tscProc);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(updateMessage).not.toHaveBeenCalled();

    let finish!: (r: EndProcessResult) => void;
    endProcess.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const killing = kill();
    await press(OVERLOAD_ACTION_REFRESH);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(updateMessage).not.toHaveBeenCalled();
    finish({ status: 'failed', error: 'UNIQUE-OUTCOME' });
    await killing;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pushed()).toHaveLength(1);
    expect(pushed()[0].messageId).toBe('om_card');
    expect(JSON.stringify(pushed()[0].card)).toContain('UNIQUE-OUTCOME');
  });

  it('pushes again when the state changed while it was pushing', async () => {
    vi.useFakeTimers();
    saveOverloadCardState(cardState());
    const ref = { nonce: 'nonce', larkAppId: 'cli_a', messageId: 'om_card' };
    updateMessage.mockImplementationOnce(async () => { saveOverloadCardState(withMemoryStall(latestOverloadCardState('nonce')!, undefined)); return undefined; });
    await Promise.all([withOverloadCardWork(ref, async () => {}), withOverloadCardWork(ref, async () => {})]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(updateMessage).toHaveBeenCalledTimes(2);
  });

  it('can be updated by message id: the card is a shared one', async () => {
    for (const card of [JSON.parse(buildOverloadAlertCard(cardState())), await kill()]) expect(card.config.update_multi).toBe(true);
  });
});

import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '../src/types.js';
vi.mock('../src/im/lark/client.js', () => ({ sendUserMessage: vi.fn(), sendMessage: vi.fn(),
  replyMessage: vi.fn(), getMessageChatId: vi.fn() }));
import { config } from '../src/config.js';
import { sendUserMessage, replyMessage, getMessageChatId } from '../src/im/lark/client.js';
import { sendScheduledResult } from '../src/core/schedule-result-delivery.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import * as atomicWrite from '../src/utils/atomic-write.js';
import { __resetP2pForceTopicRootsForTest, isP2pForceTopicRoot } from '../src/services/p2p-force-topic-store.js';
import { recordScheduledSessionRun, settleScheduledSend } from '../src/core/scheduled-send.js';
import { scheduleResultRouteDirectory } from '../src/services/schedule-result-route-store.js';

const TURN = 'schedule:abcdef12:00000000-0000-4000-8000-000000000001';
function session(position: 'new-topic' | 'task' = 'task'): Session {
  return { sessionId: 'adversarial_private', larkAppId: 'cli_review', chatId: 'schedule-private:abcdef12',
    rootMessageId: 'schedule-private:abcdef12', scope: 'chat', chatType: 'p2p',
    title: 'review', status: 'active', createdAt: new Date().toISOString(),
    scheduledRun: { taskId: 'abcdef12', runId: 'run_review', turnId: TURN,
      resultDelivery: { users: ['ou_a'], chats: [], position, topicTitle: 'review title' } } };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
let directory: string;
let previousDirectory: string;
beforeEach(() => {
  vi.restoreAllMocks(); vi.clearAllMocks();
  // Mock Date without freezing the file-lock retry timers (Bun ignores toFake).
  vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
  previousDirectory = config.session.dataDir;
  directory = mkdtempSync(join(tmpdir(), 'botmux-private-delivery-review-'));
  config.session.dataDir = directory;
  __resetP2pForceTopicRootsForTest();
  vi.mocked(sendUserMessage).mockImplementation(async (_app, _user, _body, _type, _uuid, _hook, options) => {
    await options?.beforeWrite?.(); return 'om_private_root';
  });
  vi.mocked(getMessageChatId).mockResolvedValue('oc_private');
  vi.mocked(replyMessage).mockImplementation(async (_app, _root, _body, _type, _thread, _uuid, _hook, options) => {
    await options?.beforeWrite?.(); return 'om_result';
  });
});
afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks(); config.session.dataDir = previousDirectory;
  rmSync(directory, { recursive: true, force: true });
});

describe('private result adversarial persistence review', () => {
  it('retains a root acceptance receipt through initial topic-record failure and later receipt cleanup', async () => {
    const s = session();
    const original = atomicWrite.atomicWriteFileSync;
    let failed = false;
    vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((path, ...rest) => {
      if (!failed && String(path).includes('schedule-private-topics') && String(path).endsWith('.json')) {
        failed = true; throw new Error('injected_topic_record_eio');
      }
      return original(path, ...rest);
    });
    await expect(sendScheduledResult(s, TURN, 'answer', 'text', 'stable')).rejects.toThrow();
    vi.restoreAllMocks();
    vi.setSystemTime(new Date('2027-02-01T00:00:00Z'));
    const cleanup = new TurnSendLedger(config.session.dataDir);
    await cleanup.pruneCompleted(); cleanup.close();
    await sendScheduledResult(structuredClone(s), TURN, 'answer', 'text', 'stable');
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(replyMessage).toHaveBeenCalledTimes(1);
  });
  it('resumes a root accepted before lookup failure after a month and receipt pruning', async () => {
    const s = session();
    vi.mocked(getMessageChatId).mockResolvedValueOnce(null);
    await expect(sendScheduledResult(s, TURN, 'result', 'text', 'stable')).rejects.toThrow();
    expect(replyMessage).not.toHaveBeenCalled();
    vi.setSystemTime(new Date('2027-02-01T00:00:00Z'));
    const ledger = new TurnSendLedger(directory);
    await ledger.pruneCompleted(); ledger.close();
    __resetP2pForceTopicRootsForTest();
    await sendScheduledResult(structuredClone(s), TURN, 'result', 'text', 'stable');
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(replyMessage).toHaveBeenCalledTimes(1);
  });

  it('retries a marker persistence failure without sending a premature result or another root', async () => {
    const real = atomicWrite.atomicWriteFileSync;
    let failed = false;
    vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((path, data, options) => {
      if (!failed && path.includes('p2p-force-topic-roots')) {
        failed = true; throw Object.assign(new Error('marker disk error'), { code: 'EIO' });
      }
      return real(path, data, options);
    });
    const s = session();
    await expect(sendScheduledResult(s, TURN, 'result', 'text', 'stable')).rejects.toThrow();
    expect(replyMessage).not.toHaveBeenCalled();
    __resetP2pForceTopicRootsForTest();
    vi.setSystemTime(new Date('2026-12-14T00:00:00Z'));
    await sendScheduledResult(structuredClone(s), TURN, 'result', 'text', 'stable');
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(replyMessage).toHaveBeenCalledTimes(1);
    expect(isP2pForceTopicRoot('cli_review', 'om_private_root', 'oc_private')).toBe(true);
  });

  it('cancelling during a read wait prevents a reply to the newly accepted root', async () => {
    let cancelled = false;
    const physicalReplies: string[] = [];
    vi.mocked(replyMessage).mockImplementation(async (_app, _root, body, _type, _thread, _uuid, _hook, options) => {
      await options?.beforeWrite?.(); physicalReplies.push(body); return 'om_result';
    });
    vi.mocked(getMessageChatId).mockImplementation(async () => { cancelled = true; return 'oc_private'; });
    await expect(sendScheduledResult(session(), TURN, 'result', 'text', 'stable', () => {
      if (cancelled) throw new Error('schedule_cancelled');
    })).rejects.toThrow();
    expect(isP2pForceTopicRoot('cli_review', 'om_private_root', 'oc_private')).toBe(false);
    expect(physicalReplies).toEqual([]);
  });

  it('two periodic runs overlapping the first lookup share one dedicated root and keep it after receipt pruning', async () => {
    const entered = deferred<void>(); const release = deferred<void>();
    vi.mocked(getMessageChatId).mockImplementationOnce(async () => {
      entered.resolve(); await release.promise; return 'oc_private';
    });
    const s = session();
    const first = sendScheduledResult(s, TURN, 'first', 'text', 'first');
    await entered.promise;
    vi.setSystemTime(new Date(Date.now() + 30_000));
    const next = TURN.replace(/1$/, '2');
    const later = session();
    later.scheduledRun = { ...later.scheduledRun!, turnId: next, runId: 'run_later' };
    const second = sendScheduledResult(later, next, 'second', 'text', 'second');
    release.resolve(); await Promise.all([first, second]);
    vi.setSystemTime(new Date('2027-02-01T00:00:00Z'));
    const ledger = new TurnSendLedger(directory);
    await ledger.pruneCompleted(); ledger.close();
    const last = session();
    const lastTurn = TURN.replace(/1$/, '3');
    last.scheduledRun = { ...last.scheduledRun!, turnId: lastTurn, runId: 'run_last' };
    await sendScheduledResult(last, lastTurn, 'last', 'text', 'last');
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    const calls = vi.mocked(replyMessage).mock.calls.map(call => [call[1], call[2], call[4]]);
    expect(calls).toHaveLength(3);
    expect(calls.slice(0, 2)).toEqual(expect.arrayContaining([
      ['om_private_root', 'first', true],
      ['om_private_root', 'second', true],
    ]));
    expect(calls[2]).toEqual(['om_private_root', 'last', true]);
  });

  it('settles a fully delivered private fan-out as delivered instead of protected unknown', async () => {
    const s = session('task');
    s.scheduledRun!.resultDelivery = { users: ['ou_a', 'ou_b'], chats: [], position: 'top-level' } as any;
    recordScheduledSessionRun(s, s.scheduledRun!);
    await sendScheduledResult(s, TURN, 'answer', 'text', 'stable');
    const settlement = settleScheduledSend(directory, s, TURN);
    expect(settlement).toMatchObject({ state: 'delivered' });
  });

  it('keeps progress receipts out of final settlement and retries only the rejected final target', async () => {
    const s = session('task');
    s.scheduledRun!.resultDelivery = { users: ['ou_a', 'ou_b'], chats: [], position: 'top-level' } as any;
    recordScheduledSessionRun(s, s.scheduledRun!);
    await sendScheduledResult(s, TURN, 'working', 'text', 'progress', undefined, 'progress');
    expect(settleScheduledSend(directory, s, TURN)).toEqual({ state: 'silent' });

    const rejection = Object.assign(new Error('definite rejection'), { response: { status: 400, data: { code: 230099 } } });
    vi.mocked(sendUserMessage).mockImplementation(async (_app, user) => {
      if (user === 'ou_b') throw rejection;
      return `om_final_${user}`;
    });
    await expect(sendScheduledResult(s, TURN, 'final answer', 'text', 'final')).rejects.toThrow();
    expect(settleScheduledSend(directory, s, TURN)).toMatchObject({
      state: 'failed', errorCode: 'schedule_send_rejected',
    });

    vi.mocked(sendUserMessage).mockImplementation(async (_app, user) => `om_final_${user}`);
    await sendScheduledResult(structuredClone(s), TURN, 'final answer', 'text', 'final-retry');
    expect(vi.mocked(sendUserMessage).mock.calls.filter(call => call[2] === 'final answer').map(call => call[1]))
      .toEqual(['ou_a', 'ou_b', 'ou_b']);
    expect(settleScheduledSend(directory, s, TURN)).toMatchObject({ state: 'delivered' });
  });

  it.each(['route', 'ledger'] as const)('keeps partial delivery uncertain if the %s cannot be read', async source => {
    const s = session('task');
    s.scheduledRun!.resultDelivery = { users: ['ou_a', 'ou_b'], chats: [], position: 'top-level' };
    recordScheduledSessionRun(s, s.scheduledRun!);
    vi.mocked(sendUserMessage).mockImplementation(async (_app, user) => {
      if (user === 'ou_b') throw Object.assign(new Error('rejected'), { response: { status: 400, data: { code: 230099 } } });
      return 'om_first_target';
    });
    await expect(sendScheduledResult(s, TURN, 'partial answer', 'text', 'final')).rejects.toThrow();
    const ledger = new TurnSendLedger(directory);
    const key = { larkAppId: s.larkAppId!, sessionId: s.sessionId, turnId: TURN };
    rmSync(ledger.scheduleFailurePath(key), { force: true });
    const settle = () => settleScheduledSend(directory, s, TURN, { treatPartialAsUnknown: true });
    expect(settle()).toMatchObject({ errorCode: 'schedule_send_unknown' });
    if (source === 'route') {
      const routeDir = scheduleResultRouteDirectory(directory, s.sessionId);
      const route = join(routeDir, readdirSync(routeDir).find(filename => filename.endsWith('.json'))!);
      rmSync(route);
      expect(settle()).toMatchObject({ state: 'failed', errorCode: 'schedule_send_unknown' });
      writeFileSync(route, '{truncated', { mode: 0o600 });
    } else {
      writeFileSync(ledger.recordPath({ ...key, turnId: 'om_unreadable' }), '{truncated', { mode: 0o600 });
    }
    expect(settle()).toMatchObject({ state: 'failed', errorCode: 'schedule_send_unknown' });
    expect(vi.mocked(sendUserMessage).mock.calls.map(call => call[1])).toEqual(['ou_a', 'ou_b']);
  });

  it('classifies an unconfirmed per-target final publication as unknown and reconciles on retry', async () => {
    const s = session('task');
    s.scheduledRun!.resultDelivery = { users: ['ou_a'], chats: [], position: 'top-level' } as any;
    recordScheduledSessionRun(s, s.scheduledRun!);
    vi.mocked(sendUserMessage).mockRejectedValue(Object.assign(new Error('provider timeout'), {
      response: { status: 500, data: { code: 2200 } },
    }));
    await expect(sendScheduledResult(s, TURN, 'final answer', 'text', 'final')).rejects.toThrow('schedule_result_delivery_failed');
    // A hard stop can leave only the per-target publication, with no real-turn
    // failure sidecar. The aggregate inspection must still account unknown.
    rmSync(new TurnSendLedger(directory).scheduleFailurePath({
      larkAppId: 'cli_review', sessionId: s.sessionId, turnId: TURN,
    }), { force: true });
    expect(settleScheduledSend(directory, s, TURN)).toMatchObject({
      state: 'failed', errorCode: 'schedule_send_unknown',
    });

    vi.mocked(sendUserMessage).mockResolvedValue('om_final_late');
    await sendScheduledResult(structuredClone(s), TURN, 'final answer', 'text', 'final-retry');
    expect(settleScheduledSend(directory, s, TURN)).toMatchObject({ state: 'delivered', messageId: 'om_final_late' });
  });

  it('settles a completed fan-out as delivered even when the outer delivery wait expired', async () => {
    const s = session('task');
    s.scheduledRun!.resultDelivery = { users: ['ou_a', 'ou_b'], chats: [], position: 'top-level' } as any;
    recordScheduledSessionRun(s, s.scheduledRun!);
    await sendScheduledResult(s, TURN, 'final answer', 'text', 'final');
    expect(settleScheduledSend(directory, s, TURN, { daemonDelivering: true, expired: true }))
      .toMatchObject({ state: 'delivered' });
  });

  it('does not let an older completed final hide a different final publication still unknown', async () => {
    const s = session('task');
    s.scheduledRun!.resultDelivery = { users: ['ou_a'], chats: [], position: 'top-level' } as any;
    recordScheduledSessionRun(s, s.scheduledRun!);
    await sendScheduledResult(s, TURN, 'first final', 'text', 'first');
    vi.mocked(sendUserMessage).mockRejectedValue(Object.assign(new Error('provider timeout'), {
      response: { status: 500, data: { code: 2200 } },
    }));
    await expect(sendScheduledResult(s, TURN, 'later final', 'text', 'later')).rejects.toThrow();
    expect(settleScheduledSend(directory, s, TURN)).toMatchObject({
      state: 'failed', errorCode: 'schedule_send_unknown',
    });

    vi.mocked(sendUserMessage).mockResolvedValue('om_later_final');
    await sendScheduledResult(structuredClone(s), TURN, 'later final', 'text', 'later-retry');
    expect(settleScheduledSend(directory, s, TURN)).toMatchObject({
      state: 'delivered', messageId: 'om_later_final',
    });
  });

  it('does not classify a virtual-chat private turn with no receipts as uncertain failure', async () => {
    const s = session('task');
    recordScheduledSessionRun(s, s.scheduledRun!);
    const settlement = settleScheduledSend(directory, s, TURN);
    expect(settlement.state).not.toBe('failed');
    expect(settlement).not.toMatchObject({ errorCode: 'schedule_send_unknown' });
  });

  it('keeps one physical send per recipient when a retry mints a fresh transport uuid', async () => {
    const s = session('task');
    s.scheduledRun!.resultDelivery = { users: ['ou_a'], chats: [], position: 'top-level' } as any;
    await sendScheduledResult(s, TURN, 'same answer', 'text', 'uuid-one');
    await sendScheduledResult(structuredClone(s), TURN, 'same answer', 'text', 'uuid-two');
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });
});

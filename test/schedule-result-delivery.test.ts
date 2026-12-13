import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '../src/types.js';

vi.mock('../src/im/lark/client.js', () => ({ sendUserMessage: vi.fn(), sendMessage: vi.fn(),
  replyMessage: vi.fn(), getMessageChatId: vi.fn() }));
import { config } from '../src/config.js';
import { sendMessage, sendUserMessage, replyMessage, getMessageChatId } from '../src/im/lark/client.js';
import { isP2pForceTopicRoot, __resetP2pForceTopicRootsForTest } from '../src/services/p2p-force-topic-store.js';
import { sendScheduledResult } from '../src/core/schedule-result-delivery.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import { fileURLToPath } from 'node:url';
import { settleScheduledSend } from '../src/core/scheduled-send.js';
import { recordScheduleResultRoute } from '../src/services/schedule-result-route-store.js';

const TURN = 'schedule:abcdef12:00000000-0000-4000-8000-000000000001';
const makeSession = (): Session => ({ sessionId: 'review_results', larkAppId: 'cli_review',
  chatId: 'oc_execution', chatType: 'group', scope: 'thread', rootMessageId: 'om_execution',
  title: 'review', status: 'active', createdAt: new Date().toISOString(),
  scheduledRun: { taskId: 'abcdef12', runId: 'run_review', turnId: TURN,
    resultDelivery: { users: ['ou_a', 'ou_b'], chats: [] } } });
const rejection = () => Object.assign(new Error('deterministic rejection'), { response: { status: 400, data: { code: 230099 } } });
function deferred<T>() { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
let previousDataDir: string;
let temporaryDataDir: string;

beforeEach(() => {
  vi.restoreAllMocks(); vi.clearAllMocks();
  // Mock Date without freezing the file-lock retry timers (Bun ignores toFake).
  vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
  previousDataDir = config.session.dataDir;
  temporaryDataDir = mkdtempSync(join(tmpdir(), 'botmux-result-delivery-'));
  config.session.dataDir = temporaryDataDir;
  __resetP2pForceTopicRootsForTest();
  vi.mocked(getMessageChatId).mockResolvedValue('oc_private');
  vi.mocked(replyMessage).mockImplementation(async (_app, root, _body, _type, _thread, _uuid, _hook, options) => {
    await options?.beforeWrite?.(); return `om_reply_${root}`;
  });
  vi.mocked(sendUserMessage).mockImplementation(async (_app, user, _body, _type, _uuid, _request, options) => {
    await options?.beforeWrite?.(); return `om_${user}`;
  });
  vi.mocked(sendMessage).mockImplementation(async (_app, chat, _body, _type, _uuid, _hook, options) => {
    await options?.beforeWrite?.(); return `om_${chat}`;
  });
});
afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks(); config.session.dataDir = previousDataDir;
  rmSync(temporaryDataDir, { recursive: true, force: true });
});

describe('scheduled result delivery and recovery', () => {
  function topicSession(position: 'task' | 'new-topic'): Session {
    const session = makeSession();
    session.scheduledRun!.resultDelivery = { users: ['ou_a'], chats: [], position, topicTitle: 'Daily report' } as any;
    return session;
  }

  it('personal new-topic placement creates one root per run and replies inside it', async () => {
    const session = topicSession('new-topic');
    await sendScheduledResult(session, TURN, 'answer', 'text', 'stable');
    await sendScheduledResult(session, TURN, 'progress', 'text', 'progress');
    const next = TURN.replace(/1$/, '2');
    session.scheduledRun = { ...session.scheduledRun!, turnId: next, runId: 'next' };
    await sendScheduledResult(session, next, 'next answer', 'text', 'next');
    expect(vi.mocked(sendUserMessage).mock.calls.map(c => [c[1], c[2]])).toEqual([
      ['ou_a', 'Daily report'], ['ou_a', 'Daily report'],
    ]);
    expect(vi.mocked(sendUserMessage).mock.calls[0]![4]).not.toBe(vi.mocked(sendUserMessage).mock.calls[1]![4]);
    expect(vi.mocked(replyMessage).mock.calls.map(c => [c[2], c[4]])).toEqual([
      ['answer', true], ['progress', true], ['next answer', true],
    ]);
    expect(isP2pForceTopicRoot('cli_review', 'om_ou_a', 'oc_private')).toBe(true);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('personal dedicated topic survives a different execution session and title on the next run', async () => {
    const session = topicSession('task');
    await sendScheduledResult(session, TURN, 'answer', 'text', 'stable');
    __resetP2pForceTopicRootsForTest();
    const next = TURN.replace(/1$/, '2');
    session.sessionId = 'review_results_after_restart';
    session.scheduledRun = { ...session.scheduledRun!, turnId: next, runId: 'next',
      resultDelivery: { ...session.scheduledRun!.resultDelivery!, topicTitle: 'Tomorrow report' } as any };
    await sendScheduledResult(session, next, 'next answer', 'text', 'next');
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(replyMessage).mock.calls.map(c => c[1])).toEqual(['om_ou_a', 'om_ou_a']);
    expect(isP2pForceTopicRoot('cli_review', 'om_ou_a', 'oc_private')).toBe(true);
  });

  it('keeps an automatic recovery continuation in its original private topic', async () => {
    const session = topicSession('new-topic');
    await sendScheduledResult(session, TURN, 'progress', 'text', 'initial');
    const original = structuredClone(session.scheduledRun!);
    const next = TURN.replace(/1$/, '2');
    session.scheduledRun = { ...original, turnId: next, recoveryOfTurnId: TURN };
    session.scheduledRuns = { [TURN]: original, [next]: session.scheduledRun };
    await sendScheduledResult(session, next, 'final answer', 'text', 'recovered');
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(replyMessage).mock.calls.map(c => [c[1], c[2]])).toEqual([
      ['om_ou_a', 'progress'], ['om_ou_a', 'final answer'],
    ]);
  });

  it('retries a failed private-chat lookup after creating a root without creating another root', async () => {
    const session = topicSession('new-topic');
    vi.mocked(getMessageChatId).mockResolvedValueOnce(null);
    await expect(sendScheduledResult(session, TURN, 'answer', 'text', 'stable')).rejects.toThrow();
    await sendScheduledResult(structuredClone(session), TURN, 'answer', 'text', 'stable');
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(replyMessage).toHaveBeenCalledTimes(1);
  });

  it('dedicated private topics survive receipt retention and continue beyond a month', async () => {
    const session = topicSession('task');
    await sendScheduledResult(session, TURN, 'answer', 'text', 'stable');
    vi.setSystemTime(new Date('2027-02-01T00:00:00Z'));
    const cleanup = new TurnSendLedger(config.session.dataDir);
    await cleanup.pruneCompleted();
    cleanup.close();
    const next = TURN.replace(/1$/, '2');
    session.sessionId = 'review_results_later';
    session.scheduledRun = { ...session.scheduledRun!, turnId: next, runId: 'later' };
    await sendScheduledResult(session, next, 'later answer', 'text', 'later');
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(replyMessage).mock.calls.map(c => c[1])).toEqual(['om_ou_a', 'om_ou_a']);
  });

  it('a pause after private root creation blocks the reply and resume reuses that root', async () => {
    let paused = false;
    vi.mocked(getMessageChatId).mockImplementation(async () => { paused = true; return 'oc_private'; });
    const session = topicSession('task');
    const current = () => { if (paused) throw new Error('schedule_paused'); };
    await expect(sendScheduledResult(session, TURN, 'answer', 'text', 'stable', current)).rejects.toThrow();
    expect(replyMessage).not.toHaveBeenCalled();
    paused = false;
    vi.mocked(getMessageChatId).mockResolvedValue('oc_private');
    await sendScheduledResult(session, TURN, 'answer', 'text', 'stable', current);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(replyMessage).toHaveBeenCalledTimes(1);
  });

  it('pausing after destination A acknowledgement blocks B, then retries only B after resume', async () => {
    let paused = false;
    const writes: string[] = [];
    vi.mocked(sendUserMessage).mockImplementation(async (_app, user, _body, _type, _uuid, _request, options) => {
      await options?.beforeWrite?.(); writes.push(user);
      if (user === 'ou_a') paused = true;
      return `om_${user}`;
    });
    const assertCurrent = () => { if (paused) throw new Error('schedule_paused'); };
    const s = makeSession();
    await expect(sendScheduledResult(s, TURN, 'answer', 'text', 'stable', assertCurrent)).rejects.toThrow();
    expect(writes).toEqual(['ou_a']);
    paused = false;
    await sendScheduledResult(structuredClone(s), TURN, 'answer', 'text', 'stable', assertCurrent);
    expect(writes).toEqual(['ou_a', 'ou_b']);
  });

  it('partial deterministic failure preserves A receipt through restart and reuses B provider UUID', async () => {
    const s = makeSession();
    vi.mocked(sendUserMessage).mockImplementationOnce(async () => 'om_a').mockRejectedValueOnce(rejection());
    await expect(sendScheduledResult(s, TURN, 'answer', 'text', 'stable')).rejects.toThrow();
    const rejectedUuid = vi.mocked(sendUserMessage).mock.calls[1]![4];
    await sendScheduledResult(structuredClone(s), TURN, 'answer', 'text', 'stable');
    expect(vi.mocked(sendUserMessage).mock.calls.map(c => c[1])).toEqual(['ou_a', 'ou_b', 'ou_b']);
    expect(vi.mocked(sendUserMessage).mock.calls[2]![4]).toBe(rejectedUuid);
  });

  it('receipt-write failure after A provider acceptance retries A with the exact UUID and keeps completed B', async () => {
    const s = makeSession();
    const original = (TurnSendLedger.prototype as any).write;
    let count = 0;
    vi.spyOn(TurnSendLedger.prototype as any, 'write').mockImplementation(function(this: TurnSendLedger, ...args: any[]) {
      if (++count === 2) throw new Error('injected_disk_full');
      return original.apply(this, args);
    });
    await expect(sendScheduledResult(s, TURN, 'answer', 'text', 'stable')).rejects.toThrow();
    const firstUuid = vi.mocked(sendUserMessage).mock.calls[0]![4];
    await sendScheduledResult(structuredClone(s), TURN, 'answer', 'text', 'stable');
    expect(vi.mocked(sendUserMessage).mock.calls.map(c => c[1])).toEqual(['ou_a', 'ou_b', 'ou_a']);
    expect(vi.mocked(sendUserMessage).mock.calls[2]![4]).toBe(firstUuid);
  });

  it('concurrent same-output retries wait for A and each destination is physically dispatched once', async () => {
    const firstEntered = deferred<void>(); const release = deferred<void>();
    vi.mocked(sendUserMessage).mockImplementation(async (_app, user) => {
      if (user === 'ou_a') { firstEntered.resolve(); await release.promise; }
      return `om_${user}`;
    });
    const s = makeSession(); const p1 = sendScheduledResult(s, TURN, 'answer', 'text', 'stable');
    await firstEntered.promise;
    const p2 = sendScheduledResult(structuredClone(s), TURN, 'answer', 'text', 'stable');
    vi.setSystemTime(new Date('2026-12-13T00:00:30Z'));
    release.resolve(); await Promise.all([p1, p2]);
    expect(vi.mocked(sendUserMessage).mock.calls.map(c => c[1])).toEqual(['ou_a', 'ou_b']);
  });

  it('a next scheduled run can complete during a long previous send without changing either frozen route', async () => {
    const entered = deferred<void>(); const release = deferred<void>();
    vi.mocked(sendUserMessage).mockImplementation(async (_app, user) => {
      if (user === 'ou_a') { entered.resolve(); await release.promise; }
      return `om_${user}`;
    });
    const s = makeSession(); const old = sendScheduledResult(s, TURN, 'answer', 'text', 'stable');
    await entered.promise;
    const nextTurn = TURN.replace(/1$/, '2');
    s.scheduledRuns = { [TURN]: s.scheduledRun! };
    s.scheduledRun = { ...s.scheduledRun!, turnId: nextTurn,
      resultDelivery: { users: [], chats: ['oc_new'] } };
    vi.setSystemTime(new Date('2026-12-13T00:01:00Z'));
    await sendScheduledResult(s, nextTurn, 'new answer', 'text', 'new-stable');
    release.resolve(); await old;
    expect(vi.mocked(sendUserMessage).mock.calls.map(c => c[1])).toEqual(['ou_a', 'ou_b']);
    expect(vi.mocked(sendMessage).mock.calls.map(c => c[1])).toEqual(['oc_new']);
  });

  it.skipIf(process.platform !== 'linux')('closes per-output SQLite ledger handles rather than growing daemon file descriptors', async () => {
    const countRegistryFds = () => readdirSync('/proc/self/fd').filter(fd => {
      try { return readlinkSync(`/proc/self/fd/${fd}`).startsWith(config.session.dataDir)
        && readlinkSync(`/proc/self/fd/${fd}`).includes('provider-uuid-registry.sqlite'); }
      catch { return false; }
    }).length;
    const initial = countRegistryFds();
    const s = makeSession();
    for (let n = 0; n < 12; n++) await sendScheduledResult(s, TURN, `answer-${n}`, 'text', `stable-${n}`);
    const final = countRegistryFds();
    expect(final).toBeLessThanOrEqual(initial + 3);
  });

  it.each([
    ...['codex', 'claude-code'].flatMap(cliId => [false, true].flatMap(hostRelay =>
      ['user', 'group'].map(targetKind => ({ cliId, hostRelay, targetKind })))),
  ])('real CLI final routes to selected targets and settles once (%j)', options => {
    const root = config.session.dataDir;
    const dataDir = join(root, 'data');
    const s = { ...makeSession(), cliId: options.cliId, workingDir: root,
      pid: process.pid, sandbox: options.hostRelay,
      scheduledRun: { ...makeSession().scheduledRun!, resultDelivery: options.targetKind === 'user'
        ? { users: ['ou_a', 'ou_b'], chats: [] } : { users: [], chats: ['oc_selected'] } } };
    mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
    writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: s.sessionId, turnId: TURN }));
    const bots = join(root, 'bots.json');
    writeFileSync(bots, JSON.stringify([{ larkAppId: s.larkAppId, larkAppSecret: 'synthetic_secret', cliId: options.cliId, replyCardMode: 'legacy' }]));
    seedPersistedSessionRows(dataDir, s.larkAppId!, { [s.sessionId]: s });
    const fixture = fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url));
    const result = spawnSyncTsScript(fixture, ['send', 'review answer', '--response-kind', 'final', '--no-mention'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 30_000,
      env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: bots,
        BOTMUX_SESSION_ID: s.sessionId, BOTMUX_TURN_ID: TURN, BOTMUX_LARK_APP_ID: s.larkAppId,
        BOTMUX_HOST_RELAY_AUTHORIZED: options.hostRelay ? '1' : '' },
    });
    const requests = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
      .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)));
    expect(result.status, String(result.stderr)).toBe(0);
    expect(requests.map(request => request.body.receive_id)).toEqual(options.targetKind === 'user' ? ['ou_a', 'ou_b'] : ['oc_selected']);
    expect(settleScheduledSend(dataDir, s, TURN).state).toBe('delivered');
    recordScheduleResultRoute(dataDir, { sessionId: s.sessionId, larkAppId: s.larkAppId!, turnId: TURN }, s.scheduledRun.resultDelivery);
    const evicted = { ...s, scheduledResultRouting: true as const, scheduledRun: undefined, scheduledRuns: undefined };
    seedPersistedSessionRows(dataDir, s.larkAppId!, { [s.sessionId]: evicted });
    const replay = spawnSyncTsScript(fixture, ['send', 'review answer', '--response-kind', 'final', '--no-mention'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 30_000,
      env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: bots,
        BOTMUX_SESSION_ID: s.sessionId, BOTMUX_TURN_ID: TURN, BOTMUX_LARK_APP_ID: s.larkAppId,
        BOTMUX_HOST_RELAY_AUTHORIZED: options.hostRelay ? '1' : '' },
    });
    expect(replay.status, String(replay.stderr)).toBe(0);
    expect(String(replay.stdout)).not.toContain('CAPTURE_REPLY=');
  }, 40_000);
});

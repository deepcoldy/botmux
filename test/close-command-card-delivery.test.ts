import * as feedGroupTagger from '../src/services/feed-group-tagger.js';
import { partialOriginalModule } from './helpers/partial-original-module.js';
import { pluginCommandGateway } from '../src/core/plugins/commands/runtime.js';
import { nativeReleaseWorker } from './helpers/codex-cleanup-release.js';
import { EventEmitter } from 'node:events';
import * as globalConfig from '../src/global-config.js';
import { setCodexAppThreadArchived } from '../src/services/codex-app-threads.js';
import { restoreCodexCleanupArchive } from '../src/services/codex-cleanup-archive.js';
vi.mock('../src/services/codex-app-threads.js', function () {
  type CodexAppThreads = typeof import('../src/services/codex-app-threads.js');
  return partialOriginalModule(
    arguments[0],
    () => require('../src/services/codex-app-threads.js') as CodexAppThreads,
    { setCodexAppThreadArchived: vi.fn(async () => undefined) },
  );
});
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import * as botRegistry from '../src/bot-registry.js';
import * as larkClient from '../src/im/lark/client.js';
import * as sessionStore from '../src/services/session-store.js';
import * as docSubsStore from '../src/services/doc-subs-store.js';
import * as workerPool from '../src/core/worker-pool.js';
import { handleCommand } from '../src/core/command-handler.js';
import { withBotTurnAdmission } from '../src/core/bot-turn-mutation-gate.js';
import { activeSessionKey, sessionAnchorId, type DaemonSession } from '../src/core/types.js';

let dataDir: string;
let previousDataDir: string;
beforeEach(() => {
  previousDataDir = config.session.dataDir;
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-close-command-'));
  config.session.dataDir = dataDir;
  sessionStore.init('app-close-command');
  vi.spyOn(docSubsStore, 'listDocSubscriptionsForSession').mockReturnValue([]);
});
afterEach(() => {
  workerPool.setActiveSessionsRegistry(new Map());
  config.session.dataDir = previousDataDir;
  sessionStore.init('app-close-command');
  vi.mocked(setCodexAppThreadArchived).mockReset();
  vi.restoreAllMocks();
  rmSync(dataDir, { recursive: true, force: true });
});

function fixture(options: {
  scope?: 'chat' | 'thread'; streamCardId?: string; privateCard?: boolean;
  disableStreamingCard?: boolean; noCardChats?: string[]; apiOnly?: boolean; archiveCodex?: boolean;
} = {}) {
  const bot = {
    config: { cliId: 'claude-code', larkAppId: 'app-close-command', ...options },
    resolvedAllowedUsers: ['ou_owner'], resolvedBlockedUsers: [],
  };
  vi.spyOn(botRegistry, 'getBot').mockReturnValue(bot as any);
  const session = sessionStore.createSession('oc_close', 'om_root', 'close command', 'group');
  session.larkAppId = 'app-close-command';
  session.cliId = 'claude-code';
  session.scope = options.scope ?? 'thread';
  sessionStore.updateSession(session);
  const ds = {
    session, worker: null, larkAppId: session.larkAppId, chatId: session.chatId,
    chatType: 'group', scope: session.scope, hasHistory: true,
    streamCardId: options.streamCardId,
  } as DaemonSession;
  const activeSessions = new Map([[activeSessionKey(ds), ds]]);
  workerPool.setActiveSessionsRegistry(activeSessions);
  const patch = vi.spyOn(larkClient, 'updateMessage').mockResolvedValue(undefined as any);
  const ephemeral = vi.spyOn(larkClient, 'sendEphemeralCard').mockResolvedValue('om_private');
  const reply = vi.fn(async (..._args: any[]) => 'om_reply');
  const close = () => handleCommand('/close', sessionAnchorId(ds), {
    messageId: 'om_command', rootId: sessionAnchorId(ds), senderId: 'ou_operator',
    senderType: 'user', msgType: 'text', content: '/close', createTime: String(Date.now()),
  }, {
    activeSessions, sessionReply: reply, getActiveCount: () => activeSessions.size,
    lastRepoScan: new Map(),
  }, ds.larkAppId);
  return { ds, patch, ephemeral, reply, close };
}

describe('/close card delivery through the real session lifecycle', () => {
  it('preserves the active session when another topic is preparing an attachment', async () => {
    const f = fixture();
    const file = Promise.withResolvers<void>();
    const preparing = withBotTurnAdmission(f.ds.larkAppId, () => file.promise);
    vi.useFakeTimers();
    const finished = vi.fn();
    const closing = withBotTurnAdmission(f.ds.larkAppId, f.close).then(finished);
    try {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(finished).toHaveBeenCalledOnce();
      expect(f.reply).toHaveBeenCalledOnce();
      expect(sessionStore.getSession(f.ds.session.sessionId)?.status).toBe('active');
      const nextTopic = vi.fn();
      await withBotTurnAdmission(f.ds.larkAppId, nextTopic);
      expect(nextTopic).toHaveBeenCalledOnce();
    } finally {
      file.resolve();
      await preparing;
      vi.useRealTimers();
      await closing;
    }
    expect(sessionStore.getSession(f.ds.session.sessionId)?.status).toBe('active');
    await withBotTurnAdmission(f.ds.larkAppId, f.close);
    expect(sessionStore.getSession(f.ds.session.sessionId)?.status).toBe('closed');
  });

  it('bounds the text /detach disconnect command while another topic prepares an attachment', async () => {
    const f = fixture();
    (f.ds as DaemonSession & { adoptedFrom?: string }).adoptedFrom = 'tmux:botmux-src';
    const detach = () => handleCommand('/detach', sessionAnchorId(f.ds), {
      messageId: 'om_detach', rootId: sessionAnchorId(f.ds), senderId: 'ou_operator',
      senderType: 'user', msgType: 'text', content: '/detach', createTime: String(Date.now()),
    }, {
      activeSessions: new Map([[activeSessionKey(f.ds), f.ds]]), sessionReply: f.reply,
      getActiveCount: () => 1, lastRepoScan: new Map(),
    }, f.ds.larkAppId);
    const file = Promise.withResolvers<void>();
    const preparing = withBotTurnAdmission(f.ds.larkAppId, () => file.promise);
    vi.useFakeTimers();
    const finished = vi.fn();
    const detaching = withBotTurnAdmission(f.ds.larkAppId, detach).then(finished);
    try {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(finished).toHaveBeenCalledOnce();
      expect(f.reply).toHaveBeenCalledOnce();
      expect(sessionStore.getSession(f.ds.session.sessionId)?.status).toBe('active');
      const nextTopic = vi.fn();
      await withBotTurnAdmission(f.ds.larkAppId, nextTopic);
      expect(nextTopic).toHaveBeenCalledOnce();
    } finally {
      file.resolve();
      await preparing;
      vi.useRealTimers();
      await detaching;
    }
    expect(sessionStore.getSession(f.ds.session.sessionId)?.status).toBe('active');
    await withBotTurnAdmission(f.ds.larkAppId, detach);
    expect(sessionStore.getSession(f.ds.session.sessionId)?.status).toBe('closed');
  });

  it.each([true, false])('awaited close freezes its bot policy while native release waits (%s)', async enabled => {
    const f = fixture({ archiveCodex: enabled });
    Object.assign(f.ds.session, { cliId: 'codex', backendType: 'pty', cliSessionId: 'mock-native',
      codexCleanupTarget: { threadId: 'mock-native', codexHome: '/tmp/mock-home', codexBin: '/tmp/mock-bin' } });
    sessionStore.updateSession(f.ds.session);
    const worker = Object.assign(new EventEmitter(), { killed: false, send: vi.fn(), kill: vi.fn() });
    f.ds.worker = worker as any; f.ds.initConfig = { backendType: 'pty' } as any;
    vi.spyOn(globalConfig, 'readGlobalConfig').mockReturnValue({ sessionCleanup: { archiveCodex: !enabled } });
    const release = () => {
      const request = worker.send.mock.calls[0]?.[0] as any;
      if (request?.codexCleanupRelease) worker.emit('message', { type: 'codex_cleanup_released', ...request.codexCleanupRelease, released: true });
      worker.emit('exit', 0, null);
    };
    const notify = vi.fn(async () => undefined);
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const closing = workerPool.closeSession(f.ds.session.sessionId, { explicitClose: true, onArchiveError: notify });
      botRegistry.getBot('app-close-command').config.archiveCodex = !enabled;
      await vi.advanceTimersByTimeAsync(500);
      expect(setCodexAppThreadArchived).not.toHaveBeenCalled();
      release();
      await vi.advanceTimersByTimeAsync(0);
      await closing;
      expect(vi.mocked(setCodexAppThreadArchived).mock.calls.length).toBe(enabled ? 1 : 0);
      expect(!!(worker.send.mock.calls[0]?.[0] as any)?.codexCleanupRelease).toBe(enabled);
      expect(notify).not.toHaveBeenCalled();
    } finally { release(); vi.useRealTimers(); }
  });

  it('recovers a persisted uncertain archive after disabling its bot and overlapping retry', async () => {
    const f = fixture({ archiveCodex: true });
    Object.assign(f.ds.session, { cliId: 'codex', backendType: 'pty', cliSessionId: 'mock-native',
      codexCleanupTarget: { threadId: 'mock-native', codexHome: '/tmp/mock-home', codexBin: '/tmp/mock-bin' } });
    sessionStore.updateSession(f.ds.session);
    f.ds.worker = nativeReleaseWorker() as any; f.ds.initConfig = { backendType: 'pty' } as any;
    let finishRpc!: () => void;
    const rpcWait = new Promise<void>(resolve => { finishRpc = resolve; });
    const calls: boolean[] = [];
    vi.mocked(setCodexAppThreadArchived).mockImplementation(async opts => {
      calls.push(opts.archived);
      if (opts.archived) { await rpcWait; throw new Error('remote write response lost'); }
    });
    try {
      await workerPool.closeSession(f.ds.session.sessionId, { awaitWorkerExit: false, explicitClose: true });
      await vi.waitFor(() => expect(sessionStore.getOwnedSession(f.ds.session.sessionId)?.codexCleanupArchive?.state).toBe('pending'));
      botRegistry.getBot('app-close-command').config.archiveCodex = false;
      const retry = workerPool.closeSession(f.ds.session.sessionId, { explicitClose: true });
      const recovering = restoreCodexCleanupArchive(sessionStore.getOwnedSession(f.ds.session.sessionId)!, sessionStore.updateSession,
        undefined, () => sessionStore.getOwnedSession(f.ds.session.sessionId));
      finishRpc();
      await Promise.all([retry, recovering]);
      expect(calls).toEqual([true, false]);
      sessionStore.init('app-close-command');
      expect(sessionStore.getOwnedSession(f.ds.session.sessionId)?.codexCleanupArchive).toBeUndefined();
    } finally { finishRpc(); }
  });

  it.each([true, false])('/close uses the bot override for native release and RPC (%s)', async enabled => {
    const f = fixture({ streamCardId: 'om_live', archiveCodex: enabled });
    Object.assign(f.ds.session, { cliId: 'codex', backendType: 'tmux', cliSessionId: 'mock-native',
      codexCleanupTarget: { threadId: 'mock-native', codexHome: '/tmp/mock-home', codexBin: '/tmp/mock-bin' } });
    sessionStore.updateSession(f.ds.session);
    const worker = nativeReleaseWorker();
    f.ds.worker = worker as any; f.ds.initConfig = { backendType: 'tmux' } as any;
    vi.spyOn(globalConfig, 'readGlobalConfig').mockReturnValue({ sessionCleanup: { archiveCodex: !enabled } });
    await f.close();
    expect(f.ds.session.status).toBe('closed');
    expect(!!worker.send.mock.calls[0]?.[0]?.codexCleanupRelease).toBe(enabled);
    expect(vi.mocked(setCodexAppThreadArchived).mock.calls.length).toBe(enabled ? 1 : 0);
    if (enabled) {
      botRegistry.getBot('app-close-command').config.archiveCodex = false;
      await restoreCodexCleanupArchive(sessionStore.getOwnedSession(f.ds.session.sessionId)!, sessionStore.updateSession);
      expect(setCodexAppThreadArchived).toHaveBeenLastCalledWith(expect.objectContaining({ archived: false }));
    }
  });

  it.each([true, false])('/close honors the archive toggle (%s) and reopening restores', async enabled => {
    const f = fixture({ streamCardId: 'om_live' });
    Object.assign(f.ds.session, { cliId: 'codex', backendType: 'pty', cliSessionId: 'mock-native',
      codexCleanupTarget: { threadId: 'mock-native', codexHome: '/tmp/mock-home', codexBin: '/tmp/mock-bin' } });
    sessionStore.updateSession(f.ds.session);
    f.ds.worker = nativeReleaseWorker() as any; f.ds.initConfig = { backendType: 'pty' } as any;
    vi.spyOn(globalConfig, 'readGlobalConfig').mockReturnValue({ sessionCleanup: { archiveCodex: enabled } });
    const nativeWorker = f.ds.worker as any;
    await f.close();
    if (!enabled) expect(nativeWorker.send.mock.calls[0]?.[0]?.codexCleanupRelease).toBeUndefined();
    expect(f.ds.session.status).toBe('closed');
    if (enabled) {
      expect(setCodexAppThreadArchived).toHaveBeenCalledWith(expect.objectContaining({ archived: true }));
      const row = sessionStore.getOwnedSession(f.ds.session.sessionId)!;
      await restoreCodexCleanupArchive(row, sessionStore.updateSession);
      expect(setCodexAppThreadArchived).toHaveBeenLastCalledWith(expect.objectContaining({ archived: false }));
    } else expect(setCodexAppThreadArchived).not.toHaveBeenCalled();
  });
  it('/close reports archive failure without losing the successful close or recovery journal', async () => {
    const f = fixture({ streamCardId: 'om_live' });
    Object.assign(f.ds.session, { cliId: 'codex', backendType: 'pty', cliSessionId: 'mock-native',
      codexCleanupTarget: { threadId: 'mock-native', codexHome: '/tmp/mock-home', codexBin: '/tmp/mock-bin' } });
    sessionStore.updateSession(f.ds.session);
    f.ds.worker = nativeReleaseWorker() as any; f.ds.initConfig = { backendType: 'pty' } as any;
    vi.spyOn(globalConfig, 'readGlobalConfig').mockReturnValue({ sessionCleanup: { archiveCodex: true } });
    vi.mocked(setCodexAppThreadArchived).mockRejectedValueOnce(new Error('mock RPC failed'));
    await f.close();
    expect(sessionStore.getOwnedSession(f.ds.session.sessionId)).toMatchObject({ status: 'closed', codexCleanupArchive: { state: 'pending' } });
    expect(f.reply.mock.calls.some(args => String(args[1]).includes('Codex 归档失败'))).toBe(true);
  });
  it('card-style close returns before slow archive RPC and serializes reopening', async () => {
    const f = fixture({ streamCardId: 'om_live' });
    Object.assign(f.ds.session, { cliId: 'codex', backendType: 'pty', cliSessionId: 'mock-native',
      codexCleanupTarget: { threadId: 'mock-native', codexHome: '/tmp/mock-home', codexBin: '/tmp/mock-bin' } });
    sessionStore.updateSession(f.ds.session);
    f.ds.worker = nativeReleaseWorker() as any; f.ds.initConfig = { backendType: 'pty' } as any;
    vi.spyOn(globalConfig, 'readGlobalConfig').mockReturnValue({ sessionCleanup: { archiveCodex: true } });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(setCodexAppThreadArchived).mockImplementationOnce(async () => { await gate; });
    const notify = vi.fn(async () => undefined);
    const result = await workerPool.closeSession(f.ds.session.sessionId, {
      awaitWorkerExit: false, explicitClose: true, onArchiveError: notify,
    });
    expect(result.ok).toBe(true);
    const row = sessionStore.getOwnedSession(f.ds.session.sessionId)!;
    const reopen = restoreCodexCleanupArchive(row, sessionStore.updateSession, undefined,
      () => sessionStore.getOwnedSession(f.ds.session.sessionId));
    release();
    await reopen;
    expect(setCodexAppThreadArchived).toHaveBeenLastCalledWith(expect.objectContaining({ archived: false }));
    expect(row.codexCleanupArchive).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
  });
  it.each([false, true])('card ACK waits neither Worker nor RPC; reopen waits for release and handles archive failure (%s)', async fail => {
    const f = fixture({ streamCardId: 'om_live' });
    Object.assign(f.ds.session, { cliId: 'codex', backendType: 'pty', cliSessionId: 'mock-native',
      codexCleanupTarget: { threadId: 'mock-native', codexHome: '/tmp/mock-home', codexBin: '/tmp/mock-bin' } });
    sessionStore.updateSession(f.ds.session);
    const worker = Object.assign(new EventEmitter(), { killed: false, send: vi.fn((..._args: any[]) => {}), kill: vi.fn() });
    f.ds.worker = worker as any;
    f.ds.initConfig = { backendType: 'pty' } as any;
    vi.spyOn(globalConfig, 'readGlobalConfig').mockReturnValue({ sessionCleanup: { archiveCodex: true } });
    const notify = vi.fn(async () => undefined);
    const nativeCalls: boolean[] = [];
    vi.mocked(setCodexAppThreadArchived).mockImplementation(async opts => {
      nativeCalls.push(opts.archived);
      if (fail && opts.archived) throw new Error('mock archive failure after release');
    });
    let reopen: Promise<void> | undefined;
    try {
      const result = await workerPool.closeSession(f.ds.session.sessionId, {
        awaitWorkerExit: false, explicitClose: true, onArchiveError: notify,
      });
      expect(result.ok).toBe(true);
      const staleRow = sessionStore.getOwnedSession(f.ds.session.sessionId)!;
      reopen = restoreCodexCleanupArchive(staleRow, sessionStore.updateSession, undefined,
        () => sessionStore.getOwnedSession(f.ds.session.sessionId));
      await new Promise(resolve => setImmediate(resolve));
      expect(nativeCalls).toEqual([]);
      const request = worker.send.mock.calls[0]?.[0] as any;
      worker.emit('message', { type: 'codex_cleanup_released', ...request.codexCleanupRelease, released: true });
      worker.emit('exit', 0, null);
      await reopen;
      expect(nativeCalls).toEqual([true, false]);
      expect(sessionStore.getOwnedSession(f.ds.session.sessionId)?.codexCleanupArchive).toBeUndefined();
      if (fail) await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('mock archive failure after release'));
      else expect(notify).not.toHaveBeenCalled();
    } finally { worker.emit('exit', 0, null); await reopen; }
  });
  it('does not archive after an abnormal Worker exit and reports unverified teardown', async () => {
    const f = fixture();
    Object.assign(f.ds.session, { cliId: 'codex', backendType: 'pty', cliSessionId: 'mock-native',
      codexCleanupTarget: { threadId: 'mock-native', codexHome: '/tmp/mock-home', codexBin: '/tmp/mock-bin' } });
    sessionStore.updateSession(f.ds.session);
    const worker = Object.assign(new EventEmitter(), { killed: false, send: vi.fn((..._args: any[]) => {}), kill: vi.fn() });
    f.ds.worker = worker as any; f.ds.initConfig = { backendType: 'pty' } as any;
    vi.spyOn(globalConfig, 'readGlobalConfig').mockReturnValue({ sessionCleanup: { archiveCodex: true } });
    const notify = vi.fn(async () => undefined);
    try {
      expect((await workerPool.closeSession(f.ds.session.sessionId, {
        awaitWorkerExit: false, explicitClose: true, onArchiveError: notify,
      })).ok).toBe(true);
      worker.emit('exit', null, 'SIGKILL');
      await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('codex_native_release_unverified'));
      expect(setCodexAppThreadArchived).not.toHaveBeenCalled();
      expect(sessionStore.getOwnedSession(f.ds.session.sessionId)?.codexCleanupArchive).toBeUndefined();
    } finally { worker.emit('exit', 0, null); }
  });
  it('background close leaves native Codex untouched even with the switch on', async () => {
    const f = fixture();
    Object.assign(f.ds.session, { cliId: 'codex', backendType: 'pty', cliSessionId: 'mock-native',
      codexCleanupTarget: { threadId: 'mock-native', codexHome: '/tmp/mock-home', codexBin: '/tmp/mock-bin' } });
    sessionStore.updateSession(f.ds.session);
    f.ds.worker = nativeReleaseWorker() as any; f.ds.initConfig = { backendType: 'pty' } as any;
    vi.spyOn(globalConfig, 'readGlobalConfig').mockReturnValue({ sessionCleanup: { archiveCodex: true } });
    await workerPool.closeSession(f.ds.session.sessionId);
    expect(setCodexAppThreadArchived).not.toHaveBeenCalled();
  });
  it('patches a thread live card and also confirms below the /close message', async () => {
    const f = fixture({ streamCardId: 'om_live' });
    await f.close();
    expect(f.patch).toHaveBeenCalledExactlyOnceWith('app-close-command', 'om_live', expect.stringContaining('会话已关闭'), { beforeWrite: expect.any(Function) });
    expect(f.reply).toHaveBeenCalledExactlyOnceWith('om_root', expect.stringContaining('会话已关闭'), 'interactive', 'app-close-command', 'om_command');
    expect(f.ephemeral).not.toHaveBeenCalled();
    expect(sessionStore.getSession(f.ds.session.sessionId)?.status).toBe('closed');
  });

  it.each([
    { name: 'missing live card' },
    { name: 'in-flight card POST', streamCardId: workerPool.CARD_POSTING_SENTINEL },
    { name: 'disabled streaming cards', streamCardId: 'om_old', disableStreamingCard: true },
    { name: 'no-card chat', streamCardId: 'om_old', noCardChats: ['oc_close'] },
    { name: 'API-only transport', streamCardId: 'om_synthetic', apiOnly: true },
  ])('keeps the reply fallback for $name', async options => {
    const f = fixture(options);
    await f.close();
    expect(f.patch).not.toHaveBeenCalled();
    expect(f.reply).toHaveBeenCalledExactlyOnceWith('om_root', expect.stringContaining('会话已关闭'), 'interactive', 'app-close-command', 'om_command');
    expect(f.ephemeral).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps private close cards owner-only (delivery fails: %s)', async fails => {
    const f = fixture({ streamCardId: 'om_live', privateCard: true });
    if (fails) f.ephemeral.mockRejectedValue(new Error('ephemeral unavailable'));
    await f.close();
    expect(f.ephemeral).toHaveBeenCalledExactlyOnceWith('app-close-command', 'oc_close', 'ou_owner', expect.stringContaining('会话已关闭'));
    expect(f.patch).not.toHaveBeenCalled();
    expect(f.reply).not.toHaveBeenCalled();
  });

  it('patches the exact owner-DM card in place on background close despite privateCard', async () => {
    const f = fixture({ streamCardId: 'om_owner_dm', privateCard: true });
    f.ds.session.ownerDmStreamCard = {
      messageId: 'om_owner_dm', turnId: 'om_turn', ownerOpenId: 'ou_owner', nonce: 'owner-dm-nonce',
    };
    const result = await workerPool.closeSession(f.ds.session.sessionId, {
      explicitClose: true, userClosed: true, awaitWorkerExit: false,
    });
    expect(result.ok).toBe(true);
    await vi.waitFor(() => expect(f.patch).toHaveBeenCalledExactlyOnceWith(
      'app-close-command',
      'om_owner_dm',
      expect.stringContaining('会话已关闭'),
      expect.objectContaining({ beforeWrite: expect.any(Function) }),
    ));
    expect(sessionStore.getSession(f.ds.session.sessionId)?.status).toBe('closed');
  });

  it.each([
    { name: 'an ordinary group card', ownerDmPublication: undefined },
    { name: 'an owner-DM publication for another message', ownerDmPublication: { messageId: 'om_other_dm', turnId: 'om_turn', ownerOpenId: 'ou_owner' } },
  ])('still skips the background close PATCH for $name under privateCard', async ({ ownerDmPublication }) => {
    const f = fixture({ streamCardId: 'om_live', privateCard: true });
    if (ownerDmPublication) f.ds.session.ownerDmStreamCard = ownerDmPublication as any;
    const result = await workerPool.closeSession(f.ds.session.sessionId, {
      explicitClose: true, userClosed: true, awaitWorkerExit: false,
    });
    expect(result.ok).toBe(true);
    expect(sessionStore.getSession(f.ds.session.sessionId)?.status).toBe('closed');
    expect(f.patch).not.toHaveBeenCalled();
  });

  it('keeps the chat-scope operator confirmation alongside the live-card patch', async () => {
    const f = fixture({ streamCardId: 'om_live', scope: 'chat' });
    await f.close();
    expect(f.patch).toHaveBeenCalledTimes(1);
    expect(f.ephemeral).toHaveBeenCalledExactlyOnceWith('app-close-command', 'oc_close', 'ou_operator', expect.stringContaining('会话已关闭'));
    expect(f.reply).not.toHaveBeenCalled();
  });

  it('confirms once while the closing patch waits behind an in-flight update', async () => {
    const f = fixture({ streamCardId: 'om_live' });
    let release!: () => void;
    f.patch.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }) as any);
    try {
      workerPool.scheduleCardPatch(f.ds, 'working');
      await f.close();
      expect(f.patch).toHaveBeenCalledTimes(1);
      expect(f.reply).toHaveBeenCalledTimes(1);
      release();
      await vi.waitFor(() => expect(f.patch).toHaveBeenCalledTimes(2));
      expect(f.patch).toHaveBeenLastCalledWith('app-close-command', 'om_live', expect.stringContaining('会话已关闭'), { beforeWrite: expect.any(Function) });
      expect(workerPool.scheduleCardPatch(f.ds, 'late working')).toBe(false);
    } finally {
      release?.();
    }
  });
});


it('runs close plugin notifications only after the session is closed', async () => {
  const f = fixture();
  const notified = vi.spyOn(pluginCommandGateway, 'afterClose').mockImplementation(async invocation => {
    expect(sessionStore.getSession(f.ds.session.sessionId)?.status).toBe('closed');
    expect(invocation).toMatchObject({ command: '/close', eventId: 'om_command',
      chat: { chatId: 'oc_close', chatType: 'group' }, sender: { openId: 'ou_operator' } });
    return [];
  });
  await f.close();
  await vi.waitFor(() => expect(notified).toHaveBeenCalledOnce());
});


it('lets an explicit plugin cleanup replace the legacy closed-name migration', async () => {
  const f = fixture();
  vi.spyOn(pluginCommandGateway, 'replacesCloseTag').mockReturnValue(true);
  const nativeTags = vi.spyOn(feedGroupTagger, 'tagClosedSessionGroup').mockResolvedValue({ status: 'updated', name: 'closed' });
  const notified = vi.spyOn(pluginCommandGateway, 'afterClose').mockResolvedValue([]);
  await f.close();
  await vi.waitFor(() => expect(notified).toHaveBeenCalledOnce());
  expect(nativeTags).not.toHaveBeenCalled();
});

it('does not block plugin cleanup when the old classification receipt cannot be delivered', async () => {
  const f = fixture();
  vi.spyOn(feedGroupTagger, 'tagClosedSessionGroup').mockResolvedValue({ status: 'failed' });
  f.reply.mockRejectedValue(new Error('receipt unavailable'));
  const notified = vi.spyOn(pluginCommandGateway, 'afterClose').mockResolvedValue([]);
  await f.close();
  await vi.waitFor(() => expect(notified).toHaveBeenCalledOnce());
});

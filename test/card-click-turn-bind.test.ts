/**
 * The production binder must put the clicker on the turn, not the session owner.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mocks } from './helpers/card-click-turn-bind-mocks.js';
vi.mock('../src/core/assistant-spawn.js', () => ({
  resolveAssistantSpawn: () => mocks.assistantSpawn,
  assistantMultiUserGroupsOff: () => mocks.multiUserGroupsOff,
  assistantSoloGroupAdmission: (...a: unknown[]) => mocks.soloGroupAdmission(...a),
}));

vi.mock('../src/core/worker-pool.js', () => ({
  dshRuntimeForSession: vi.fn((): 'official' | 'tui' | undefined => undefined),
  forkWorker: mocks.forkWorker,
  sendWorkerInput: mocks.sendWorkerInput,
  getCurrentCliVersion: () => 'test',
  withActiveSessionKeyLock: async (_map: unknown, _key: unknown, action: () => unknown) => action(),
}));
vi.mock('../src/core/session-manager.js', () => ({
  buildNewTopicCliInput: () => ({ content: 'opening' }),
  buildFollowUpCliInput: (_content: string, _id: string, opts?: { trustedCaller?: { requestUserOpenId?: string } }) =>
    ({ content: 'follow', trustedCaller: opts?.trustedCaller }),
  rememberLastCliInput: () => undefined,
}));
vi.mock('../src/services/session-store.js', () => ({
  createSession: mocks.createSession,
  closeSession: mocks.closeSession,
  updateSession: mocks.updateSession,
}));
vi.mock('../src/im/lark/identity-cache.js', () => ({
  getIdentity: mocks.getIdentity,
  resolveSender: async (_app: string, openId: string) => ({ openId, name: 'Clicker', type: 'user' as const }),
}));
vi.mock('../src/im/lark/event-dispatcher.js', () => ({
  isKnownPeerBot: () => false,
  evaluateTalk: (...args: unknown[]) => mocks.evaluateTalk(...args),
  canOperate: () => true,
  grantCommandRestriction: (...args: unknown[]) => ({ blocked: mocks.grantBlocked(...args) }),
  isTrustedSameOwnerSiblingBot: () => false,
}));
vi.mock('../src/services/team-bots-store.js', () => ({
  isTeamBot: (...args: unknown[]) => mocks.isTeamBot(...args),
}));
vi.mock('../src/services/platform-team-store.js', () => ({
  isPlatformTeamBot: () => false,
}));
vi.mock('../src/bot-registry.js', () => ({
  durableImRepliesEnabled: vi.fn(() => false),
  getBot: () => ({ botName: 'Bot', botOpenId: 'ou_bot', config: { cliId: 'claude', guestToolPolicy: mocks.guestToolPolicy } }),
  getStrictOwnerOpenId: () => 'ou_owner',
}));
vi.mock('../src/dashboard/auth.js', () => ({
  loadOrCreateDashboardSecret: (path: string) => {
    mocks.secretPaths.push(path);
    return 'secret';
  },
}));
vi.mock('../src/im/lark/client.js', () => ({
  sendMessage: async () => 'om_card',
}));
vi.mock('../src/core/prompt-injection.js', () => ({
  sessionPromptInjection: () => undefined,
}));
vi.mock('../src/core/session-activity.js', () => ({
  markSessionActivity: () => undefined,
}));

import { issueCardClickTurn } from '../src/services/card-click-turn.js';
import { createCardClickTurnBinder } from '../src/services/card-click-turn-bind.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  mocks.forkWorker.mockReset();
  mocks.forkWorker.mockReturnValue(true);
  mocks.sendWorkerInput.mockReset();
  mocks.sendWorkerInput.mockReturnValue(true);
  mocks.getIdentity.mockReset();
  mocks.isTeamBot.mockReset();
  mocks.isTeamBot.mockReturnValue(false);
  mocks.evaluateTalk.mockReset().mockReturnValue({ allowed: true, reason: 'allowedUser' });
  mocks.grantBlocked.mockReset().mockReturnValue(false);
  mocks.createSession.mockReset();
  mocks.closeSession.mockReset();
  mocks.secretPaths.length = 0;
  mocks.assistantSpawn = { kind: 'off' };
  mocks.multiUserGroupsOff = false;
  mocks.guestToolPolicy = undefined;
  mocks.soloGroupAdmission.mockReset();
  mocks.soloGroupAdmission.mockResolvedValue({ ok: true });
  delete process.env.BOTMUX_XPI_ENABLED;
});

function session(partial: Partial<DaemonSession> = {}): DaemonSession {
  return {
    session: {
      sessionId: 'sess-id-1',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      title: 'existing',
      ownerOpenId: 'ou_owner',
      creatorOpenId: 'ou_creator',
      workingDir: '/tmp',
      status: 'active',
    },
    worker: { killed: false } as DaemonSession['worker'],
    workerPort: null,
    workerToken: null,
    larkAppId: 'cli_app',
    chatId: 'oc_chat',
    chatType: 'group',
    scope: 'chat',
    spawnedAt: 1,
    cliVersion: 'test',
    lastMessageAt: 1,
    hasHistory: true,
    workingDir: '/tmp',
    ownerOpenId: 'ou_owner',
    ...partial,
  } as DaemonSession;
}

describe('card click turn binder', () => {
  it('publishes the clicker as the turn sender and leaves the owner off the caller', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-bind-'));
    dirs.push(dataDir);
    const ds = session();
    const activeSessions = new Map([['oc_chat::cli_app', ds]]);
    const callers: string[] = [];
    const binder = createCardClickTurnBinder({
      activeSessions,
      dataDir: () => dataDir,
      noteTurnReceived: async () => undefined,
      beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async (_app, openId) => {
        callers.push(openId);
        return { requestUserOpenId: openId, requestLarkAppId: 'cli_app', senderType: 'user' };
      },
    });
    const issued = issueCardClickTurn({
      secret: 'secret', larkAppId: 'cli_app', prompt: 'do the thing', chatId: 'oc_chat', now: Date.now(), nonce: 'nonce-nonce-nonce',
    });
    if (!issued.ok) throw new Error(issued.error);
    const accepted = await binder.accept({
      larkAppId: 'cli_app', operatorOpenId: 'ou_clicker', payload: issued.payload, sig: issued.sig,
    });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    const started = await accepted.run();
    expect(started.ok).toBe(true);
    expect(callers).toEqual(['ou_clicker']);
    expect(ds.session.ownerOpenId).toBe('ou_owner');
    expect(ds.session.lastCallerOpenId).toBe('ou_clicker');
    expect(ds.session.quoteTargetId).toBe(started.ok ? started.turnId : undefined);
    expect(mocks.secretPaths.some(path => path.includes('/card-click-turn/cli_app/secret'))).toBe(true);
    expect(ds.session.replyTargets?.[started.ok ? started.turnId : '']).toMatchObject({
      senderOpenId: 'ou_clicker',
      participants: [{ openId: 'ou_clicker', isBot: false }],
    });
    expect(ds.activeInteractiveTurn?.caller).toEqual({
      requestUserOpenId: 'ou_clicker', requestLarkAppId: 'cli_app', senderType: 'user',
    });
    expect(ds.activeInteractiveTurn?.controller).toBeUndefined();
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    const trusted = mocks.sendWorkerInput.mock.calls[0]?.[3]?.trustedCaller;
    expect(trusted).toMatchObject({ requestUserOpenId: 'ou_clicker', senderType: 'user' });
  });

  describe('with a visitor policy', () => {
    const click = async (activeSessions: Map<string, DaemonSession>, operatorOpenId: string, claims: { chatId: string } | { sessionId: string }) => {
      const dataDir = mkdtempSync(join(tmpdir(), 'card-click-bind-'));
      dirs.push(dataDir);
      const binder = createCardClickTurnBinder({
        activeSessions, dataDir: () => dataDir, noteTurnReceived: async () => undefined, beginNewTurn: () => undefined,
        trustedCallerForInboundTurn: async (_app, openId) => ({ requestUserOpenId: openId, requestLarkAppId: 'cli_app', senderType: 'user' as const }),
      });
      const issued = issueCardClickTurn({ secret: 'secret', larkAppId: 'cli_app', ...claims, prompt: 'p', now: Date.now(), nonce: `nonce-nonce-${operatorOpenId}` });
      if (!issued.ok) throw new Error(issued.error);
      const accepted = await binder.accept({ larkAppId: 'cli_app', operatorOpenId, payload: issued.payload, sig: issued.sig });
      return accepted.ok ? accepted.run() : accepted;
    };
    const lanes = () => {
      const of = (lane: 'unrestricted' | 'guarded', sessionId: string, marker?: object) => {
        const ds = session();
        Object.assign(ds.session, { sessionId, scope: 'chat', readOnlySessionLane: lane, ...(marker ? { guestGuard: marker } : {}) });
        return ds;
      };
      const owned = of('unrestricted', 'owner-session');
      const visitors = of('guarded', 'visitor-session', { schemaVersion: 1, external: false, trust: 'internal' });
      return { owned, visitors, activeSessions: new Map([owned, visitors].map(ds => [activeSessionKey(ds), ds])) };
    };
    const receiver = () => mocks.sendWorkerInput.mock.calls.map(call => (call as unknown as [DaemonSession])[0].session.sessionId);
    beforeEach(() => { mocks.guestToolPolicy = 'guarded'; });

    it.each([['ou_owner', 'owner-session'], ['ou_visitor', 'visitor-session']])('%s: a chat button reaches their own session', async (who, sessionId) => {
      expect(await click(lanes().activeSessions, who, { chatId: 'oc_chat' })).toMatchObject({ ok: true });
      expect(receiver()).toEqual([sessionId]);
    });

    it('a button of one session keeps a visitor out of the owner\'s, not the owner out of a visitor\'s', async () => {
      const { activeSessions } = lanes();
      expect(await click(activeSessions, 'ou_visitor', { sessionId: 'owner-session' })).toEqual({ ok: false, reason: 'owner_session' });
      expect(receiver()).toEqual([]);
      expect(await click(activeSessions, 'ou_visitor', { sessionId: 'visitor-session' })).toMatchObject({ ok: true });
      expect(await click(activeSessions, 'ou_owner', { sessionId: 'visitor-session' })).toMatchObject({ ok: true });
      expect(receiver()).toEqual(['visitor-session', 'visitor-session']);
    });
  });

  it('creates a chat session whose owner is the clicker', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-bind-'));
    dirs.push(dataDir);
    mocks.createSession.mockImplementation((chatId: string, root: string, title: string, chatType: 'group' | 'p2p', scope: 'chat') => ({
      sessionId: 'created-session-1',
      chatId,
      rootMessageId: root,
      title,
      chatType,
      scope,
      status: 'active',
    }));
    const activeSessions = new Map<string, DaemonSession>();
    const binder = createCardClickTurnBinder({
      activeSessions,
      dataDir: () => dataDir,
      noteTurnReceived: async () => undefined,
      beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async (_app, openId) => ({
        requestUserOpenId: openId, requestLarkAppId: 'cli_app', senderType: 'user' as const,
      }),
    });
    const issued = issueCardClickTurn({
      secret: 'secret', larkAppId: 'cli_app', prompt: 'do the thing', chatId: 'oc_new', workingDir: '/tmp', now: Date.now(), nonce: 'nonce-nonce-nonce3',
    });
    if (!issued.ok) throw new Error(issued.error);
    const accepted = await binder.accept({
      larkAppId: 'cli_app', operatorOpenId: 'ou_clicker', payload: issued.payload, sig: issued.sig,
    });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    const started = await accepted.run();
    expect(started.ok).toBe(true);
    const created = [...activeSessions.values()][0];
    expect(created?.ownerOpenId).toBe('ou_clicker');
    expect(created?.session.ownerOpenId).toBe('ou_clicker');
    expect(created?.session.creatorOpenId).toBe('ou_clicker');
    expect(created?.session.lastCallerOpenId).toBe('ou_clicker');
    expect(mocks.createSession).toHaveBeenCalledWith(
      'oc_new', 'oc_new', expect.any(String), 'group', 'chat', { source: 'ordinary-feishu' },
    );
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker.mock.calls[0]?.[2]).toMatchObject({
      trustedCaller: { requestUserOpenId: 'ou_clicker', senderType: 'user' },
    });
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
  });

  it('assistant mode: the created session belongs to the chat owner and runs in the owner work dir; unclaimed chats get none', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-bind-'));
    dirs.push(dataDir);
    mocks.createSession.mockImplementation((chatId: string, root: string, title: string, chatType: 'group' | 'p2p', scope: 'chat') => ({
      sessionId: 'created-session-a', chatId, rootMessageId: root, title, chatType, scope, status: 'active',
    }));
    const run = async (nonce: string) => {
      const activeSessions = new Map<string, DaemonSession>();
      const binder = createCardClickTurnBinder({
        activeSessions, dataDir: () => dataDir, noteTurnReceived: async () => undefined, beginNewTurn: () => undefined,
        trustedCallerForInboundTurn: async (_app, openId) => ({ requestUserOpenId: openId, requestLarkAppId: 'cli_app', senderType: 'user' as const }),
      });
      const issued = issueCardClickTurn({ secret: 'secret', larkAppId: 'cli_app', prompt: 'p', chatId: 'oc_new', workingDir: '/tmp', now: Date.now(), nonce });
      if (!issued.ok) throw new Error(issued.error);
      const accepted = await binder.accept({ larkAppId: 'cli_app', operatorOpenId: 'ou_clicker', payload: issued.payload, sig: issued.sig });
      const started = accepted.ok ? await accepted.run() : accepted;
      return { started, created: [...activeSessions.values()][0] };
    };
    mocks.assistantSpawn = { kind: 'owner', openId: 'ou_owner_a', workDir: '/home/u/ou_owner_a/work' };
    const owned = await run('nonce-assistant-own1');
    expect(owned.started.ok).toBe(true);
    expect(owned.created?.session.assistantOwnerOpenId).toBe('ou_owner_a');
    expect(owned.created?.session.workingDir).toBe('/home/u/ou_owner_a/work');

    mocks.forkWorker.mockClear();
    mocks.assistantSpawn = { kind: 'unclaimed' };
    const refused = await run('nonce-assistant-unc1');
    expect(refused.started.ok).toBe(false);
    expect(refused.created).toBeUndefined();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
  });

  it('assistant mode without multi-user groups: a click runs only while the owner is the one person in the group', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-bind-'));
    dirs.push(dataDir);
    mocks.multiUserGroupsOff = true;
    try {
      const click = async (activeSessions: Map<string, DaemonSession>, nonce: string) => {
        const binder = createCardClickTurnBinder({
          activeSessions, dataDir: () => dataDir, noteTurnReceived: async () => undefined, beginNewTurn: () => undefined,
          trustedCallerForInboundTurn: async (_app, openId) => ({ requestUserOpenId: openId, requestLarkAppId: 'cli_app', senderType: 'user' as const }),
        });
        const issued = issueCardClickTurn({ secret: 'secret', larkAppId: 'cli_app', prompt: 'p', chatId: 'oc_chat', workingDir: '/tmp', now: Date.now(), nonce });
        if (!issued.ok) throw new Error(issued.error);
        return binder.accept({ larkAppId: 'cli_app', operatorOpenId: 'ou_clicker', payload: issued.payload, sig: issued.sig });
      };
      mocks.assistantSpawn = { kind: 'owner', openId: 'ou_owner_a', workDir: '/home/u/ou_owner_a/work' };
      mocks.soloGroupAdmission.mockResolvedValue({ ok: false, reason: 'owner_absent' });
      const fresh = new Map<string, DaemonSession>();
      expect(await click(fresh, 'nonce-assistant-grp1')).toEqual({ ok: false, reason: 'assistant_group' });
      expect(fresh.size).toBe(0);
      const ds = session();
      const live = new Map([['oc_chat::cli_app', ds]]);
      expect(await click(live, 'nonce-assistant-grp2')).toEqual({ ok: false, reason: 'assistant_group' });
      expect(mocks.soloGroupAdmission).toHaveBeenCalledWith('cli_app', 'oc_chat');
      expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
      expect(mocks.forkWorker).not.toHaveBeenCalled();

      mocks.soloGroupAdmission.mockResolvedValue({ ok: true });
      const accepted = await click(live, 'nonce-assistant-grp3');
      expect(accepted.ok).toBe(true);
    } finally {
      mocks.multiUserGroupsOff = false;
      mocks.assistantSpawn = { kind: 'off' };
    }
  });

  it('rechecks membership after accept before injecting an existing session', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-bind-'));
    dirs.push(dataDir);
    mocks.multiUserGroupsOff = true;
    mocks.assistantSpawn = { kind: 'owner', openId: 'ou_owner', workDir: '/home/u/ou_owner/work' };
    mocks.soloGroupAdmission.mockResolvedValue({ ok: true });
    const ds = session();
    const binder = createCardClickTurnBinder({
      activeSessions: new Map([['oc_chat::cli_app', ds]]),
      dataDir: () => dataDir,
      noteTurnReceived: async () => undefined,
      beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async (_app, openId) => ({ requestUserOpenId: openId, requestLarkAppId: 'cli_app', senderType: 'user' as const }),
    });
    const issued = issueCardClickTurn({ secret: 'secret', larkAppId: 'cli_app', sessionId: ds.session.sessionId, prompt: 'p', now: Date.now(), nonce: 'nonce-assistant-race' });
    if (!issued.ok) throw new Error(issued.error);
    const accepted = await binder.accept({ larkAppId: 'cli_app', operatorOpenId: 'ou_owner', payload: issued.payload, sig: issued.sig });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;

    mocks.soloGroupAdmission.mockResolvedValue({ ok: false, reason: 'multi_user' });
    expect(await accepted.run()).toEqual({ ok: false, reason: 'delivery_failed' });
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(ds.activeInteractiveTurn).toBeUndefined();
    expect(mocks.closeSession).not.toHaveBeenCalled();
  });

  it('discards a newly created empty session when the final gate refuses', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-bind-'));
    dirs.push(dataDir);
    mocks.multiUserGroupsOff = true;
    mocks.assistantSpawn = { kind: 'owner', openId: 'ou_owner_a', workDir: '/home/u/ou_owner_a/work' };
    mocks.soloGroupAdmission.mockResolvedValue({ ok: true });
    mocks.createSession.mockImplementation((chatId: string, root: string, title: string, chatType: 'group' | 'p2p', scope: 'chat') => ({
      sessionId: 'created-session-final-refusal', chatId, rootMessageId: root, title, chatType, scope, status: 'active',
    }));
    const activeSessions = new Map<string, DaemonSession>();
    const binder = createCardClickTurnBinder({
      activeSessions, dataDir: () => dataDir, noteTurnReceived: async () => undefined, beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async (_app, openId) => ({ requestUserOpenId: openId, requestLarkAppId: 'cli_app', senderType: 'user' as const }),
    });
    const issued = issueCardClickTurn({ secret: 'secret', larkAppId: 'cli_app', prompt: 'p', chatId: 'oc_new', workingDir: '/tmp', now: Date.now(), nonce: 'nonce-assistant-new-race' });
    if (!issued.ok) throw new Error(issued.error);
    const accepted = await binder.accept({ larkAppId: 'cli_app', operatorOpenId: 'ou_owner_a', payload: issued.payload, sig: issued.sig });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(activeSessions.size).toBe(1);

    mocks.soloGroupAdmission.mockResolvedValue({ ok: false, reason: 'multi_user' });
    expect(await accepted.run()).toEqual({ ok: false, reason: 'delivery_failed' });
    expect(activeSessions.size).toBe(0);
    expect(mocks.closeSession).toHaveBeenCalledWith('created-session-final-refusal');
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
  });

  it('does not discard a session while another click is taking it over', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-bind-'));
    dirs.push(dataDir);
    mocks.multiUserGroupsOff = true;
    mocks.assistantSpawn = { kind: 'owner', openId: 'ou_owner_a', workDir: '/home/u/ou_owner_a/work' };
    mocks.soloGroupAdmission.mockResolvedValue({ ok: true });
    mocks.createSession.mockImplementation((chatId: string, root: string, title: string, chatType: 'group' | 'p2p', scope: 'chat') => ({
      sessionId: 'created-session-shared-click', chatId, rootMessageId: root, title, chatType, scope, status: 'active',
    }));
    const activeSessions = new Map<string, DaemonSession>();
    let trustedCalls = 0;
    let releaseSecond!: () => void;
    const binder = createCardClickTurnBinder({
      activeSessions,
      dataDir: () => dataDir,
      noteTurnReceived: async () => undefined,
      beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async (_app, openId) => {
        trustedCalls++;
        if (trustedCalls === 1) await new Promise<void>(resolve => { releaseSecond = resolve; });
        return { requestUserOpenId: openId, requestLarkAppId: 'cli_app', senderType: 'user' as const };
      },
    });
    const accept = async (nonce: string) => {
      const issued = issueCardClickTurn({ secret: 'secret', larkAppId: 'cli_app', prompt: 'p', chatId: 'oc_new', workingDir: '/tmp', now: Date.now(), nonce });
      if (!issued.ok) throw new Error(issued.error);
      const accepted = await binder.accept({ larkAppId: 'cli_app', operatorOpenId: 'ou_owner_a', payload: issued.payload, sig: issued.sig });
      expect(accepted.ok).toBe(true);
      if (!accepted.ok) throw new Error('accept failed');
      return accepted;
    };
    const first = await accept('nonce-shared-click-first');
    const second = await accept('nonce-shared-click-second');
    const secondRun = second.run();
    await vi.waitFor(() => expect(trustedCalls).toBe(1));

    mocks.soloGroupAdmission.mockResolvedValue({ ok: false, reason: 'multi_user' });
    expect(await first.run()).toEqual({ ok: false, reason: 'delivery_failed' });
    expect(activeSessions.size).toBe(1);
    expect(mocks.closeSession).not.toHaveBeenCalled();

    mocks.soloGroupAdmission.mockResolvedValue({ ok: true });
    releaseSecond();
    expect((await secondRun).ok).toBe(true);
    expect(activeSessions.size).toBe(1);
    expect(mocks.closeSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).toHaveBeenCalledOnce();
  });

  it('refuses delivery when the accepted session was closed or replaced before the final send', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-bind-'));
    dirs.push(dataDir);
    mocks.multiUserGroupsOff = true;
    mocks.assistantSpawn = { kind: 'owner', openId: 'ou_owner', workDir: '/home/u/ou_owner/work' };
    mocks.soloGroupAdmission.mockResolvedValue({ ok: true });
    const ds = session();
    const activeSessions = new Map([['oc_chat::cli_app', ds]]);
    const binder = createCardClickTurnBinder({
      activeSessions, dataDir: () => dataDir, noteTurnReceived: async () => undefined, beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async (_app, openId) => ({ requestUserOpenId: openId, requestLarkAppId: 'cli_app', senderType: 'user' as const }),
    });
    const issued = issueCardClickTurn({ secret: 'secret', larkAppId: 'cli_app', sessionId: ds.session.sessionId, prompt: 'p', now: Date.now(), nonce: 'nonce-session-replaced' });
    if (!issued.ok) throw new Error(issued.error);
    const accepted = await binder.accept({ larkAppId: 'cli_app', operatorOpenId: 'ou_owner', payload: issued.payload, sig: issued.sig });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    activeSessions.clear();
    expect(await accepted.run()).toEqual({ ok: false, reason: 'delivery_failed' });
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
  });

  it('keeps a failed-to-close empty session registered for a later retry', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-bind-'));
    dirs.push(dataDir);
    mocks.multiUserGroupsOff = true;
    mocks.assistantSpawn = { kind: 'owner', openId: 'ou_owner_a', workDir: '/home/u/ou_owner_a/work' };
    mocks.soloGroupAdmission.mockResolvedValue({ ok: true });
    mocks.createSession.mockImplementation((chatId: string, root: string, title: string, chatType: 'group' | 'p2p', scope: 'chat') => ({
      sessionId: 'created-session-close-failure', chatId, rootMessageId: root, title, chatType, scope, status: 'active',
    }));
    mocks.closeSession.mockImplementation(() => { throw new Error('sqlite busy'); });
    const activeSessions = new Map<string, DaemonSession>();
    const binder = createCardClickTurnBinder({
      activeSessions, dataDir: () => dataDir, noteTurnReceived: async () => undefined, beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async (_app, openId) => ({ requestUserOpenId: openId, requestLarkAppId: 'cli_app', senderType: 'user' as const }),
    });
    const issued = issueCardClickTurn({ secret: 'secret', larkAppId: 'cli_app', prompt: 'p', chatId: 'oc_new', workingDir: '/tmp', now: Date.now(), nonce: 'nonce-close-failure' });
    if (!issued.ok) throw new Error(issued.error);
    const accepted = await binder.accept({ larkAppId: 'cli_app', operatorOpenId: 'ou_owner_a', payload: issued.payload, sig: issued.sig });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    mocks.soloGroupAdmission.mockResolvedValue({ ok: false, reason: 'multi_user' });
    expect(await accepted.run()).toEqual({ ok: false, reason: 'delivery_failed' });
    expect(mocks.closeSession).toHaveBeenCalledWith('created-session-close-failure');
    expect(activeSessions.size).toBe(1);
    expect(mocks.forkWorker).not.toHaveBeenCalled();
  });

  it('does not start a turn when the clicker is a cached app', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-bind-'));
    dirs.push(dataDir);
    mocks.getIdentity.mockReturnValue({ type: 'app', openId: 'ou_app' });
    const ds = session();
    const binder = createCardClickTurnBinder({
      activeSessions: new Map([['oc_chat::cli_app', ds]]),
      dataDir: () => dataDir,
      noteTurnReceived: async () => undefined,
      beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async () => {
        throw new Error('owner fallback');
      },
    });
    const issued = issueCardClickTurn({
      secret: 'secret', larkAppId: 'cli_app', prompt: 'do the thing', chatId: 'oc_chat', now: Date.now(), nonce: 'nonce-nonce-nonce2',
    });
    if (!issued.ok) throw new Error(issued.error);
    const accepted = await binder.accept({
      larkAppId: 'cli_app', operatorOpenId: 'ou_app', payload: issued.payload, sig: issued.sig,
    });
    expect(accepted).toEqual({ ok: false, reason: 'bot_or_app' });
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect(ds.session.replyTargets).toBeUndefined();
  });

  it('treats a union-table team bot as a bot before any turn starts', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-bind-'));
    dirs.push(dataDir);
    mocks.isTeamBot.mockReturnValue(true);
    const ds = session();
    const binder = createCardClickTurnBinder({
      activeSessions: new Map([['oc_chat::cli_app', ds]]),
      dataDir: () => dataDir,
      noteTurnReceived: async () => undefined,
      beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async () => { throw new Error('stamped a team bot'); },
    });
    const issued = issueCardClickTurn({
      secret: 'secret', larkAppId: 'cli_app', prompt: 'do the thing', chatId: 'oc_chat', now: Date.now(), nonce: 'nonce-nonce-nonce4',
    });
    if (!issued.ok) throw new Error(issued.error);
    const accepted = await binder.accept({
      larkAppId: 'cli_app', operatorOpenId: 'ou_team', operatorUnionId: 'on_team_bot', payload: issued.payload, sig: issued.sig,
    });
    expect(accepted).toEqual({ ok: false, reason: 'bot_or_app' });
    expect(mocks.isTeamBot).toHaveBeenCalled();
    expect(ds.activeInteractiveTurn).toBeUndefined();
  });

  it('does not deliver when the trusted caller is not the clicker', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-bind-'));
    dirs.push(dataDir);
    const ds = session();
    const binder = createCardClickTurnBinder({
      activeSessions: new Map([['oc_chat::cli_app', ds]]),
      dataDir: () => dataDir,
      noteTurnReceived: async () => undefined,
      beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async () => ({
        requestUserOpenId: 'ou_owner', requestLarkAppId: 'cli_app', senderType: 'user' as const,
      }),
    });
    const issued = issueCardClickTurn({
      secret: 'secret', larkAppId: 'cli_app', prompt: 'do the thing', chatId: 'oc_chat', now: Date.now(), nonce: 'nonce-nonce-nonce5',
    });
    if (!issued.ok) throw new Error(issued.error);
    const accepted = await binder.accept({
      larkAppId: 'cli_app', operatorOpenId: 'ou_clicker', payload: issued.payload, sig: issued.sig,
    });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(await accepted.run()).toEqual({ ok: false, reason: 'delivery_failed' });
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect(ds.activeInteractiveTurn).toBeUndefined();
    expect(ds.session.lastCallerOpenId).toBeUndefined();
  });

  it('re-checks talk permission after awaits and refuses a revocation before delivery', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-recheck-'));
    dirs.push(dataDir);
    const ds = session();
    let revoked = false;
    const binder = createCardClickTurnBinder({
      activeSessions: new Map([['oc_chat::cli_app', ds]]),
      dataDir: () => dataDir,
      noteTurnReceived: async () => {
        // The user is blocked while identity/turn-receipt awaits are in flight.
        if (!revoked) {
          revoked = true;
          mocks.evaluateTalk.mockReturnValue({ allowed: false, reason: 'blocked' });
        }
      },
      beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async (_app, openId) => ({
        requestUserOpenId: openId, requestLarkAppId: 'cli_app', senderType: 'user' as const,
      }),
    });
    const issued = issueCardClickTurn({
      secret: 'secret', larkAppId: 'cli_app', prompt: 'do the thing', chatId: 'oc_chat',
      workingDir: '/tmp', now: Date.now(), nonce: 'nonce-recheck-block-1',
    });
    if (!issued.ok) throw new Error(issued.error);
    const input = { larkAppId: 'cli_app', operatorOpenId: 'ou_clicker', callbackChatId: 'oc_chat', payload: issued.payload, sig: issued.sig };
    const accepted = await binder.accept(input);
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(await accepted.run()).toEqual({ ok: false, reason: 'blocked' });
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();

    // The failed delivery released the single-use token; restoring talk allows a retry.
    mocks.evaluateTalk.mockReturnValue({ allowed: true, reason: 'allowedUser' });
    const retry = await binder.accept(input);
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(await retry.run()).toEqual({ ok: true, turnId: expect.any(String) });
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
  });

  it('re-checks the grant-command restriction after awaits before delivery', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-recheck-grant-'));
    dirs.push(dataDir);
    const ds = session();
    const binder = createCardClickTurnBinder({
      activeSessions: new Map([['oc_chat::cli_app', ds]]),
      dataDir: () => dataDir,
      noteTurnReceived: async () => { mocks.grantBlocked.mockReturnValue(true); },
      beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async (_app, openId) => ({
        requestUserOpenId: openId, requestLarkAppId: 'cli_app', senderType: 'user' as const,
      }),
    });
    const issued = issueCardClickTurn({
      secret: 'secret', larkAppId: 'cli_app', prompt: 'do the thing', chatId: 'oc_chat',
      workingDir: '/tmp', now: Date.now(), nonce: 'nonce-recheck-grant-1',
    });
    if (!issued.ok) throw new Error(issued.error);
    const accepted = await binder.accept({
      larkAppId: 'cli_app', operatorOpenId: 'ou_clicker', callbackChatId: 'oc_chat',
      payload: issued.payload, sig: issued.sig,
    });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(await accepted.run()).toEqual({ ok: false, reason: 'grant_blocked' });
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
  });

  it('treats an identity-resolution throw as definitive pre-IPC failure and allows retry', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-preipc-'));
    dirs.push(dataDir);
    const ds = session();
    const binder = createCardClickTurnBinder({
      activeSessions: new Map([['oc_chat::cli_app', ds]]),
      dataDir: () => dataDir,
      noteTurnReceived: async () => undefined,
      beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async () => { throw new Error('identity unavailable'); },
    });
    const issued = issueCardClickTurn({
      secret: 'secret', larkAppId: 'cli_app', prompt: 'do the thing', chatId: 'oc_chat',
      workingDir: '/tmp', now: Date.now(), nonce: 'nonce-preipc-throw-1',
    });
    if (!issued.ok) throw new Error(issued.error);
    const input = { larkAppId: 'cli_app', operatorOpenId: 'ou_clicker', callbackChatId: 'oc_chat', payload: issued.payload, sig: issued.sig };
    const accepted = await binder.accept(input);
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(await accepted.run()).toEqual({ ok: false, reason: 'delivery_failed' });
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();

    // Pre-IPC failure released the nonce; restoring identity allows a retry.
    const binder2 = createCardClickTurnBinder({
      activeSessions: new Map([['oc_chat::cli_app', ds]]),
      dataDir: () => dataDir,
      noteTurnReceived: async () => undefined,
      beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async (_app, openId) => ({
        requestUserOpenId: openId, requestLarkAppId: 'cli_app', senderType: 'user' as const,
      }),
    });
    const retry = await binder2.accept(input);
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(await retry.run()).toEqual({ ok: true, turnId: expect.any(String) });
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
  });

  it('keeps the nonce consumed when the live-worker handoff throws an uncertain transport error', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-postipc-'));
    dirs.push(dataDir);
    const ds = session();
    const binder = createCardClickTurnBinder({
      activeSessions: new Map([['oc_chat::cli_app', ds]]),
      dataDir: () => dataDir,
      noteTurnReceived: async () => undefined,
      beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async (_app, openId) => ({
        requestUserOpenId: openId, requestLarkAppId: 'cli_app', senderType: 'user' as const,
      }),
    });
    // The real worker-pool rethrows a possibly-accepted transport error only
    // because the card path opts into throwOnSendError.
    // Mirror worker-pool's contract: without throwOnSendError a possibly-
    // accepted transport failure is swallowed into false; with it, it throws.
    mocks.sendWorkerInput.mockImplementationOnce((_ds: unknown, _input: unknown, _turnId: unknown, opts?: { throwOnSendError?: boolean }) => {
      if (opts?.throwOnSendError === true) throw new Error('ipc socket lost after write');
      return false;
    });
    const issued = issueCardClickTurn({
      secret: 'secret', larkAppId: 'cli_app', prompt: 'do the thing', chatId: 'oc_chat',
      workingDir: '/tmp', now: Date.now(), nonce: 'nonce-postipc-throw-1',
    });
    if (!issued.ok) throw new Error(issued.error);
    const input = { larkAppId: 'cli_app', operatorOpenId: 'ou_clicker', callbackChatId: 'oc_chat', payload: issued.payload, sig: issued.sig };
    const accepted = await binder.accept(input);
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(await accepted.run()).toEqual({ ok: false, reason: 'delivery_unknown' });
    expect(mocks.sendWorkerInput).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), expect.anything(),
      expect.objectContaining({ throwOnSendError: true }),
    );

    // Uncertain handoff must not be replayable: the token stays consumed.
    const replay = await binder.accept(input);
    expect(replay).toEqual({ ok: false, reason: 'replayed' });
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
  });

  it('does not recharge or redeliver after an uncertain p2p live-worker send', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-postipc-p2p-'));
    dirs.push(dataDir);
    const ds = session({ chatType: 'p2p', scope: 'chat' });
    const enforceTurnQuota = vi.fn(async () => ({ outcome: 'allowed' }) as const);
    const binder = createCardClickTurnBinder({
      activeSessions: new Map([['oc_chat::cli_app', ds]]),
      dataDir: () => dataDir,
      noteTurnReceived: async () => undefined,
      beginNewTurn: () => undefined,
      enforceTurnQuota,
      trustedCallerForInboundTurn: async (_app, openId) => ({
        requestUserOpenId: openId, requestLarkAppId: 'cli_app', senderType: 'user' as const,
      }),
    });
    mocks.sendWorkerInput.mockImplementationOnce((_ds: unknown, _input: unknown, _turnId: unknown, opts?: { throwOnSendError?: boolean }) => {
      if (opts?.throwOnSendError === true) throw new Error('uncertain after peer read');
      return false;
    });
    const issued = issueCardClickTurn({
      secret: 'secret', larkAppId: 'cli_app', prompt: 'do the thing',
      chatId: 'oc_chat', sessionId: 'sess-id-1', chatType: 'p2p', purpose: 'next_step',
      now: Date.now(), nonce: 'nonce-postipc-p2p-1',
    });
    if (!issued.ok) throw new Error(issued.error);
    const input = { larkAppId: 'cli_app', operatorOpenId: 'ou_guest', callbackChatId: 'oc_chat', payload: issued.payload, sig: issued.sig };
    const accepted = await binder.accept(input);
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(await accepted.run()).toEqual({ ok: false, reason: 'delivery_unknown' });

    // Second click is a replay: no second quota gate, no second worker send.
    const replay = await binder.accept(input);
    expect(replay).toEqual({ ok: false, reason: 'replayed' });
    expect(enforceTurnQuota).toHaveBeenCalledTimes(1);
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
  });

  it('rolls back a failed delivery so the session has no ghost turn', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-bind-'));
    dirs.push(dataDir);
    mocks.sendWorkerInput.mockReturnValue(false);
    const ds = session();
    ds.session.lastCallerOpenId = 'ou_previous';
    const binder = createCardClickTurnBinder({
      activeSessions: new Map([['oc_chat::cli_app', ds]]),
      dataDir: () => dataDir,
      noteTurnReceived: async () => undefined,
      beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async (_app, openId) => ({
        requestUserOpenId: openId, requestLarkAppId: 'cli_app', senderType: 'user' as const,
      }),
    });
    const issued = issueCardClickTurn({
      secret: 'secret', larkAppId: 'cli_app', prompt: 'do the thing', chatId: 'oc_chat', now: Date.now(), nonce: 'nonce-nonce-nonce6',
    });
    if (!issued.ok) throw new Error(issued.error);
    const accepted = await binder.accept({
      larkAppId: 'cli_app', operatorOpenId: 'ou_clicker', payload: issued.payload, sig: issued.sig,
    });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(await accepted.run()).toEqual({ ok: false, reason: 'delivery_failed' });
    expect(ds.activeInteractiveTurn).toBeUndefined();
    expect(ds.session.lastCallerOpenId).toBe('ou_previous');
    expect(ds.session.quoteTargetSenderOpenId).toBeUndefined();
    expect(ds.session.replyTargets).toBeUndefined();
  });

  it('consumes a selected card opening only after the cold fork accepts it', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-bind-'));
    dirs.push(dataDir);
    const ds = session({ worker: null, hasHistory: false });
    ds.session.initialUserTurnPending = true;
    const binder = createCardClickTurnBinder({
      activeSessions: new Map([['oc_chat::cli_app', ds]]),
      dataDir: () => dataDir,
      noteTurnReceived: async () => undefined,
      beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async (_app, openId) => ({
        requestUserOpenId: openId, requestLarkAppId: 'cli_app', senderType: 'user' as const,
      }),
    });
    const issued = issueCardClickTurn({
      secret: 'secret', larkAppId: 'cli_app', prompt: 'first card task', chatId: 'oc_chat', now: Date.now(), nonce: 'nonce-selected-cold-opening',
    });
    if (!issued.ok) throw new Error(issued.error);
    const accepted = await binder.accept({
      larkAppId: 'cli_app', operatorOpenId: 'ou_clicker', payload: issued.payload, sig: issued.sig,
    });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;

    mocks.forkWorker.mockReturnValueOnce(false);
    expect(await accepted.run()).toEqual({ ok: false, reason: 'delivery_failed' });
    expect(ds.session.initialUserTurnPending).toBe(true);
    expect(mocks.forkWorker.mock.calls[0]?.[1]).toEqual({ content: 'opening' });

    expect(await accepted.run()).toEqual({ ok: true, turnId: expect.any(String) });
    expect(ds.session.initialUserTurnPending).toBeUndefined();
    expect(mocks.forkWorker.mock.calls[1]?.[1]).toEqual({ content: 'opening' });
  });

  it('opens a live empty-started card turn and returns the marker when refused', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-bind-'));
    dirs.push(dataDir);
    const ds = session({ hasHistory: false });
    ds.session.initialUserTurnPending = true;
    const binder = createCardClickTurnBinder({
      activeSessions: new Map([['oc_chat::cli_app', ds]]),
      dataDir: () => dataDir,
      noteTurnReceived: async () => undefined,
      beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async (_app, openId) => ({
        requestUserOpenId: openId, requestLarkAppId: 'cli_app', senderType: 'user' as const,
      }),
    });
    const issued = issueCardClickTurn({
      secret: 'secret', larkAppId: 'cli_app', prompt: 'live card opening', chatId: 'oc_chat', now: Date.now(), nonce: 'nonce-selected-live-opening',
    });
    if (!issued.ok) throw new Error(issued.error);
    const accepted = await binder.accept({
      larkAppId: 'cli_app', operatorOpenId: 'ou_clicker', payload: issued.payload, sig: issued.sig,
    });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;

    mocks.sendWorkerInput.mockReturnValueOnce(false);
    expect(await accepted.run()).toEqual({ ok: false, reason: 'delivery_failed' });
    expect(ds.session.initialUserTurnPending).toBe(true);
    expect(mocks.sendWorkerInput.mock.calls[0]?.[1]).toEqual({ content: 'opening' });

    expect(await accepted.run()).toEqual({ ok: true, turnId: expect.any(String) });
    expect(ds.session.initialUserTurnPending).toBeUndefined();
    expect(mocks.sendWorkerInput.mock.calls[1]?.[1]).toEqual({ content: 'opening' });
  });

  it('refuses a principal-lane session without consuming the button or writing a turn', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-bind-'));
    dirs.push(dataDir);
    const ds = session();
    ds.session.principalLane = { ownerOpenId: 'ou_owner' } as never;
    const binder = createCardClickTurnBinder({
      activeSessions: new Map([['oc_chat::cli_app', ds]]),
      dataDir: () => dataDir,
      noteTurnReceived: async () => undefined,
      beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async () => { throw new Error('lane click started'); },
    });
    const issued = issueCardClickTurn({
      secret: 'secret', larkAppId: 'cli_app', prompt: 'do the thing', chatId: 'oc_chat', now: Date.now(), nonce: 'nonce-nonce-nonce7',
    });
    if (!issued.ok) throw new Error(issued.error);
    const accepted = await binder.accept({
      larkAppId: 'cli_app', operatorOpenId: 'ou_clicker', payload: issued.payload, sig: issued.sig,
    });
    expect(accepted).toEqual({ ok: false, reason: 'principal_lane' });
    expect(ds.activeInteractiveTurn).toBeUndefined();
    const again = await binder.accept({
      larkAppId: 'cli_app', operatorOpenId: 'ou_clicker', payload: issued.payload, sig: issued.sig,
    });
    expect(again).toEqual({ ok: false, reason: 'principal_lane' });
  });

  it('refuses every click while cross-principal interruption is enabled', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'card-click-bind-'));
    dirs.push(dataDir);
    process.env.BOTMUX_XPI_ENABLED = '1';
    const ds = session();
    const binder = createCardClickTurnBinder({
      activeSessions: new Map([['oc_chat::cli_app', ds]]),
      dataDir: () => dataDir,
      noteTurnReceived: async () => undefined,
      beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async () => { throw new Error('xpi click started'); },
    });
    const issued = issueCardClickTurn({
      secret: 'secret', larkAppId: 'cli_app', prompt: 'do the thing', chatId: 'oc_chat', now: Date.now(), nonce: 'nonce-nonce-nonce8',
    });
    if (!issued.ok) throw new Error(issued.error);
    const accepted = await binder.accept({
      larkAppId: 'cli_app', operatorOpenId: 'ou_clicker', payload: issued.payload, sig: issued.sig,
    });
    expect(accepted).toEqual({ ok: false, reason: 'cross_principal' });
    expect(ds.activeInteractiveTurn).toBeUndefined();
  });
});

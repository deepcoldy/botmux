/**
 * Which session a turn runs in when it did not arrive as an ordinary message:
 * the person it acts for decides, and that person's next message must find it.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const launched = vi.hoisted(() => [] as Array<{ sessionId: string }>);
vi.mock('../src/im/lark/client.js', async original => ({
  ...(await original() as object),
  replyMessage: vi.fn(async () => 'om_reply'), sendMessage: vi.fn(async () => 'om_sent'), updateMessage: vi.fn(async () => {}),
  getChatMode: vi.fn(async () => 'topic'), probeMessageTopicAvailability: vi.fn(async () => 'available'),
}));
vi.mock('../src/core/worker-pool.js', async original => ({
  ...(await original() as object),
  forkWorker: vi.fn((ds: any, _input: unknown, _resumeOrTurnId: unknown, options: any) => {
    launched.push({ sessionId: ds.session.sessionId });
    ds.worker = { killed: false, send: () => true };
    options?.onAdmission?.('accepted');
    return true;
  }),
  sendWorkerInput: vi.fn((ds: any) => { launched.push({ sessionId: ds.session.sessionId }); return true; }),
}));

import { __testOnly_resetBotRegistry, getBot, getStrictOwnerOpenId, registerBot } from '../src/bot-registry.js';
import { botReadOnlySessionLaneMatches, botReadOnlySessionRoutingAnchor, botReadOnlyTurnDecision } from '../src/core/bot-read-only-admission.js';
import {
  ownsVisibleAnchor, resolveRoutingBotReadOnly, sessionAdmitsBotReadOnlyTurn, sessionBirthRoute, substituteTurnRestricted,
} from '../src/core/bot-read-only-routing.js';
import { guestGuardSupport } from '../src/core/guest-guard/support.js';
import { executeScheduledTask } from '../src/core/session-manager.js';
import { substituteReadOnlySessionAdmission, substituteReadOnlySupportReason } from '../src/core/substitute-mode-policy.js';
import { activeSessionKey, sessionKey, type DaemonSession } from '../src/core/types.js';
import { setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import * as store from '../src/services/session-store.js';
import type { ScheduledTask } from '../src/types.js';
// After session-manager: it reaches worker-pool through a cycle that must meet the mock above.
import { setIpcAuthSecret, setLarkAppId, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { loadDaemonFunction } from './helpers/daemon-function-harness.js';

const APP = 'cli_lanes', OWNER = 'ou_owner', GUEST = 'ou_guest';
const human = (requestUserOpenId: string, requestLarkAppId = APP) => ({ requestUserOpenId, requestLarkAppId, senderType: 'user' });

let dir: string;
let active: Map<string, DaemonSession>;
function useBot(guestToolPolicy?: 'guarded' | 'readonly'): void {
  __testOnly_resetBotRegistry();
  store.init(APP);
  const bot = registerBot({
    larkAppId: APP, larkAppSecret: 'x', cliId: 'claude-code', brand: 'feishu', allowedUsers: [OWNER],
    workingDir: dir, defaultWorkingDir: dir, ...(guestToolPolicy ? { guestToolPolicy } : {}),
  } as never);
  bot.resolvedAllowedUsers = [OWNER];
}
/** The registry key an inbound message of this person is routed to. */
function messageKey(openId: string, anchor: string): string {
  const decision = resolveRoutingBotReadOnly(APP, openId, 'user', false);
  return sessionKey(decision ? botReadOnlySessionRoutingAnchor(anchor, decision.lane) : anchor, APP);
}
/** What the registry looks like after a daemon restart. */
const reloaded = () => new Map([...active.values()].map(ds => [activeSessionKey(ds), ds]));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'guest-lanes-'));
  active = new Map();
  launched.length = 0;
});
afterEach(() => { __testOnly_resetBotRegistry(); rmSync(dir, { recursive: true, force: true }); });

describe('where a session is born', () => {
  it('changes nothing for a Bot without a visitor policy', () => {
    useBot();
    for (const caller of [undefined, human(OWNER), human(GUEST)]) {
      expect(sessionBirthRoute(APP, 'om_root', caller)).toEqual({ key: sessionKey('om_root', APP) });
    }
  });

  it.each([['guarded', 'guarded'], ['readonly', 'read-only']] as const)('%s: only a proven owner gets an unrestricted session', (policy, lane) => {
    useBot(policy);
    expect(sessionBirthRoute(APP, 'om_root', human(OWNER)).botReadOnly?.lane).toBe('unrestricted');
    const visitors = [undefined, {}, human(GUEST), human(OWNER, 'cli_other_app'), { ...human(OWNER), senderType: 'app' }];
    for (const caller of visitors) {
      expect(sessionBirthRoute(APP, 'om_root', caller).botReadOnly?.lane, JSON.stringify(caller)).toBe(lane);
    }
    for (const who of [OWNER, GUEST]) expect(sessionBirthRoute(APP, 'om_root', human(who)).key).toBe(messageKey(who, 'om_root'));
  });

  it('recognizes a topic as its own in whichever lane the session lives', () => {
    useBot('guarded');
    for (const who of [OWNER, GUEST]) {
      const keys = new Set([messageKey(who, 'om_root')]);
      expect(ownsVisibleAnchor('om_root', anchor => keys.has(sessionKey(anchor, APP)))).toBe(true);
      expect(ownsVisibleAnchor('om_other', anchor => keys.has(sessionKey(anchor, APP)))).toBe(false);
    }
  });

  it('lets a visitor into restricted sessions only', () => {
    const marker = { schemaVersion: 1, external: false, trust: 'internal' } as never;
    const [owned, guarded, readOnly] = [{}, { guestGuard: marker }, { substituteReadOnly: marker }];
    const turn = (lane: string) => ({ lane }) as never;
    for (const session of [owned, guarded, readOnly]) {
      expect(sessionAdmitsBotReadOnlyTurn(session, undefined)).toBe(true);
      expect(sessionAdmitsBotReadOnlyTurn(session, turn('unrestricted'))).toBe(true);
    }
    expect([owned, guarded, readOnly].map(session => sessionAdmitsBotReadOnlyTurn(session, turn('guarded')))).toEqual([false, true, true]);
    expect([owned, guarded, readOnly].map(session => sessionAdmitsBotReadOnlyTurn(session, turn('read-only')))).toEqual([false, false, true]);
  });
});

describe('sessions opened from the Dashboard', () => {
  let server: IpcServerHandle;
  beforeEach(async () => {
    setLarkAppId(APP);
    setIpcAuthSecret(null);
    setActiveSessionsRegistry(active);
    server = await startIpcServer({ port: 0, host: '127.0.0.1' });
  });
  afterEach(async () => { await server.close(); setActiveSessionsRegistry(undefined); setLarkAppId(''); });
  const open = async (actor?: 'owner') => (await fetch(`http://127.0.0.1:${server.port}/api/sessions/spawn`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chatId: 'oc_dash', content: 'do it', column: 'in_progress', role: 'solo', ...(actor ? { actor } : {}) }),
  })).json();

  it.each(['guarded', 'readonly'] as const)('%s: an administrator\'s session is the one the owner then talks to', async policy => {
    useBot(policy);
    expect(await open('owner')).toMatchObject({ ok: true });
    expect([...active.keys()]).toEqual([messageKey(OWNER, 'oc_dash')]);
    expect([...reloaded().keys()]).toEqual([...active.keys()]);
  });

  it('keeps one opened by anybody else away from the owner\'s rights', async () => {
    useBot('guarded');
    expect(await open()).toMatchObject({ ok: true });
    expect([...active.keys()]).toEqual([messageKey(GUEST, 'oc_dash')]);
    expect([...active.values()][0]!.session.guestGuard).toBeDefined();
    expect([...reloaded().keys()]).toEqual([...active.keys()]);
  });
});

describe('scheduled tasks', () => {
  const topic = (openId: string): string => {
    const session = store.createSession('oc_chat', 'om_root', 'topic', 'group', 'thread', {
      source: 'ordinary-feishu', botReadOnly: resolveRoutingBotReadOnly(APP, openId, 'user', false),
    });
    Object.assign(session, { larkAppId: APP, ownerOpenId: openId, cliId: 'claude-code', lastCliInput: 'hello', workingDir: dir });
    store.updateSession(session);
    const ds = {
      session, chatId: 'oc_chat', chatType: 'group', scope: 'thread', larkAppId: APP, worker: null, spawnedAt: Date.now(),
      cliVersion: '1', lastMessageAt: Date.now(), hasHistory: true, workingDir: dir,
    } as unknown as DaemonSession;
    active.set(activeSessionKey(ds), ds);
    return session.sessionId;
  };
  const taskOf = (openId: string) => ({
    id: 'task1', name: 'daily', prompt: 'summarise', chatId: 'oc_chat', chatType: 'group', rootMessageId: 'om_root', scope: 'thread',
    workingDir: dir, larkAppId: APP, creatorRootMessageId: 'om_root', creatorChatId: 'oc_chat', enabled: true, status: 'active', type: 'cron',
    schedule: { kind: 'cron', expr: '0 9 * * *' }, ownerOpenId: openId, ownerUnionId: `on_${openId}`, creatorOpenId: openId,
  }) as unknown as ScheduledTask;

  it.each(['guarded', 'readonly', undefined] as const)('policy %s: continues the owner\'s own topic for the owner', async policy => {
    useBot(policy);
    const mine = topic(OWNER);
    await executeScheduledTask(taskOf(OWNER), active, () => {});
    expect(launched).toEqual([{ sessionId: mine }]);
    expect(active.size).toBe(1);
  });

  it('runs a visitor\'s task beside the owner\'s session, and in the same one after a restart', async () => {
    useBot('guarded');
    const mine = topic(OWNER);
    await executeScheduledTask(taskOf(GUEST), active, () => {});
    expect(launched).toHaveLength(1);
    const visitor = launched[0]!.sessionId;
    expect(visitor).not.toBe(mine);
    expect(active.get(messageKey(GUEST, 'om_root'))?.session).toMatchObject({ sessionId: visitor, readOnlySessionLane: 'guarded' });

    const next = reloaded();
    for (const ds of next.values()) ds.worker = null;
    await executeScheduledTask(taskOf(GUEST), next, () => {});
    expect(launched.map(entry => entry.sessionId)).toEqual([visitor, visitor]);
  });
});

describe('a session that replaces another in place', () => {
  it('keeps serving the same person', () => {
    useBot('guarded');
    for (const who of [OWNER, GUEST]) {
      const before = store.createSession('oc_chat', `om_${who}`, 'before', 'group', 'thread', {
        source: 'ordinary-feishu', botReadOnly: resolveRoutingBotReadOnly(APP, who, 'user', false),
      });
      const after = store.createSession('oc_chat', `om_${who}`, 'after', 'group', 'thread', { source: 'ordinary-feishu', replaces: before });
      expect(after.sessionId).not.toBe(before.sessionId);
      expect(after.readOnlySessionLane).toBe(before.readOnlySessionLane);
      expect(!!after.guestGuard).toBe(who === GUEST);
    }
  });
});

describe('turns that reach the daemon without a routing decision', () => {
  /** The daemon's own admission around the real registry and policy. */
  const admit = (senderOpenId: string | undefined, senderType: string, ctxExtra: object = {}) => {
    const scope: Record<string, unknown> = {
      botReadOnlyTurnDecision, botReadOnlySessionLaneMatches, botReadOnlySessionRoutingAnchor, substituteTurnRestricted,
      substituteReadOnlySupportReason, guestGuardSupport, substituteReadOnlySessionAdmission, resolveBotCodexRpcInput: () => false,
      getBot, getStrictOwnerOpenId, config: { codexRpcInputDefault: false },
    };
    for (const name of ['restrictedLaneUnsupportedReason', 'resolveDaemonBotReadOnly']) scope[name] = loadDaemonFunction(name, scope);
    const ctx: any = { larkAppId: APP, chatId: 'oc_chat', chatType: 'group', scope: 'thread', anchor: 'om_root', ...ctxExtra };
    loadDaemonFunction<any>('routeUnattributedTurn', scope)({ sender: { sender_id: { open_id: senderOpenId }, sender_type: senderType } }, ctx);
    return { ctx, refused: loadDaemonFunction<any>('validateBotReadOnlyAdmission', scope)(ctx, undefined) };
  };

  it.each([['guarded', 'guarded'], ['readonly', 'read-only']] as const)('%s: admits them in the lane of whoever sent the event', (policy, lane) => {
    useBot(policy);
    const cases = [[OWNER, 'user', 'unrestricted'], [GUEST, 'user', lane], ['ou_other_bot', 'app', lane], [undefined, 'app', lane]] as const;
    for (const [openId, type, expected] of cases) {
      const { ctx, refused } = admit(openId, type);
      expect(refused, `${openId}`).toBeUndefined();
      expect(ctx.botReadOnly.lane).toBe(expected);
      expect(ctx.runtimeRoutingAnchor).toBe(botReadOnlySessionRoutingAnchor('om_root', expected));
    }
  });

  it('leaves a Bot without a policy, and a turn that already has its lane, alone', () => {
    useBot();
    expect(admit(GUEST, 'user').ctx).not.toHaveProperty('botReadOnly');
    useBot('guarded');
    const botReadOnlySender = { openId: GUEST, senderType: 'user' };
    const botReadOnly = resolveRoutingBotReadOnly(APP, GUEST, 'user', false);
    const { ctx } = admit(OWNER, 'user', { botReadOnly, botReadOnlySender });
    expect(ctx).toMatchObject({ botReadOnly, botReadOnlySender });
  });
});

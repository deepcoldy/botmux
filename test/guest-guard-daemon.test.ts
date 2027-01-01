import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadDaemonFunction } from './helpers/daemon-function-harness.js';
import { guestCliCommands } from '../src/core/guest-guard/prompt.js';
import type { GuardedSession } from '../src/core/guest-guard/daemon.js';
import type { DaemonSession } from '../src/core/types.js';

const APP = 'cli_bot';

function liveSession(): DaemonSession {
  return {
    larkAppId: APP, chatId: 'oc_team', chatType: 'group', worker: { killed: false }, workerGeneration: 3,
    managedTurnOrigin: { turnId: 'om_1', dispatchAttempt: 1, callerOpenId: 'ou_guest' },
    activeInteractiveTurn: { turnId: 'om_1', userPrompt: 'please run the tests' }, lastUserPrompt: 'older message',
    session: { sessionId: 's1', workingDir: '/repo', title: 'Fix build', guestGuard: { schemaVersion: 1, external: false, trust: 'internal' } },
  } as unknown as DaemonSession;
}

let ds: DaemonSession;
let world: { strictOwner?: string; firstAdmin?: string; targets: string[]; active?: DaemonSession; routing: boolean; external: boolean };
beforeEach(() => {
  ds = liveSession();
  world = { strictOwner: 'ou_owner', firstAdmin: 'ou_admin', targets: [], active: ds, routing: true, external: false };
});

function load() {
  const scope: Record<string, unknown> = {
    getStrictOwnerOpenId: () => world.strictOwner,
    getOwnerOpenId: () => world.firstAdmin,
    resolveEffectiveSubstituteMode: () => ({ targets: world.targets.map(openId => ({ openId })) }),
    resolveSubstituteChatTrust: vi.fn(async () => ({ external: world.external })),
    captureRoutingGeneration: () => ({}),
    isCurrentRoutingGeneration: () => world.routing,
    findActiveBySessionId: () => world.active,
    getCachedChatName: () => 'Team chat',
  };
  scope.sessionSpeaksAsOwner = loadDaemonFunction('sessionSpeaksAsOwner', scope);
  scope.guestApprovalOwner = loadDaemonFunction('guestApprovalOwner', scope);
  return loadDaemonFunction<(ds: DaemonSession, claim?: object) => Promise<GuardedSession | undefined>>('guardedSessionForApproval', scope);
}
const bind = (claim: object = {}) => load()(ds, claim);

describe('binding an approval to its turn', () => {
  it('names who asked, where and what they wrote', async () => {
    expect(await bind({ originTurnId: 'om_1', originDispatchAttempt: 1 })).toMatchObject({
      external: false,
      origin: { sessionId: 's1', larkAppId: APP, ownerOpenId: 'ou_owner' },
      context: { guestOpenId: 'ou_guest', source: 'Team chat', workingDir: '/repo', guestMessage: 'please run the tests' },
    });
  });

  it.each([
    ['an unguarded session', () => { delete ds.session.guestGuard; }],
    ['no process', () => { ds.worker = null; }],
    ['a dying process', () => { (ds.worker as { killed: boolean }).killed = true; }],
    ['no running turn', () => { ds.managedTurnOrigin = undefined; }],
  ])('refuses %s', async (_name, change) => {
    change();
    expect(await bind()).toBeUndefined();
  });

  it('refuses a hook of an earlier turn or attempt', async () => {
    expect(await bind({ originTurnId: 'om_0' })).toBeUndefined();
    expect(await bind({ originTurnId: 'om_1', originDispatchAttempt: 0 })).toBeUndefined();
  });

  it.each([
    ['the session ended', () => { world.active = undefined; }],
    ['the topic was routed anew', () => { world.routing = false; }],
    ['the process was replaced', () => { ds.worker = { killed: false } as never; }],
    ['the process restarted', () => { ds.workerGeneration = 4; }],
    ['the next message started', () => { ds.managedTurnOrigin = { turnId: 'om_2', dispatchAttempt: 1, callerOpenId: 'ou_guest' } as never; }],
    ['the turn was dispatched again', () => { ds.managedTurnOrigin = { turnId: 'om_1', dispatchAttempt: 2, callerOpenId: 'ou_guest' } as never; }],
    ['someone else took the turn', () => { ds.managedTurnOrigin = { turnId: 'om_1', dispatchAttempt: 1, callerOpenId: 'ou_other' } as never; }],
    ['the bot changed hands', () => { world.strictOwner = 'ou_new'; }],
  ])('an approval is void once %s', async (_name, change) => {
    const { origin } = (await bind())!;
    expect(origin.isCurrent()).toBe(true);
    change();
    expect(origin.isCurrent()).toBe(false);
  });

  it('treats a chat that became external as external, and never the other way round', async () => {
    world.external = true;
    expect((await bind())!.external).toBe(true);
    world.external = false;
    ds.session.guestGuard!.external = true;
    expect((await bind())!.external).toBe(true);
  });
});

describe('who approves', () => {
  const owner = async () => (await bind())!.origin.ownerOpenId;

  it('is the owner, else the one person a substitute stands in for, else the first admin', async () => {
    expect(await owner()).toBe('ou_owner');
    world.strictOwner = undefined;
    world.targets = ['ou_target'];
    // An ordinary session does not answer to a substitute's target.
    expect(await owner()).toBe('ou_admin');
    ds.session.personalSubstituteSessionLane = 'guarded';
    expect(await owner()).toBe('ou_target');
    world.targets = ['ou_target', 'ou_second'];
    expect(await owner()).toBe('ou_admin');
    world.firstAdmin = undefined;
    expect(await owner()).toBeUndefined();
  });
});

describe('CLI commands typed by a guest', () => {
  const commands = new Set(['/model', '/compact', '/cost', '/mcp', '/login']);
  const passthrough = loadDaemonFunction<(commands: Set<string>, ctx: object, ds?: object) => Set<string>>('passthroughForSender', { guestCliCommands });

  it('are narrowed in every guarded lane and for nobody else', () => {
    const guest = guestCliCommands(commands);
    expect(guest.size).toBeLessThan(commands.size);
    for (const [ctx, session] of [
      [{ botReadOnly: { lane: 'guarded' } }],
      [{ personalSubstituteSessionLane: 'guarded' }],
      [{ substituteTrigger: { sessionLane: 'guarded' } }],
      [{ substituteTrigger: { guestGuard: { external: true } } }],
      [{}, { session: { guestGuard: { external: false } } }],
    ] as const) expect(passthrough(commands, ctx, session)).toEqual(guest);
    expect(passthrough(commands, { botReadOnly: { lane: 'unrestricted' } }, { session: {} })).toBe(commands);
  });
});

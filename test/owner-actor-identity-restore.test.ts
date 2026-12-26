/**
 * Owner-actor identity restoration across daemon restart, exercised through the
 * real restore/refresh/publication functions. The contract-store reattach test
 * covers origin recovery; this file attacks authority changes and overlapping
 * asynchronous publication after that origin has arrived.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import * as botRegistry from '../src/bot-registry.js';
import { recordWorkerIdentityDecision } from '../src/core/worker-pool.js';

vi.mock('../src/utils/user-token.js', () => ({
  // im/lark/client.ts imports this (attachment download); bun rejects a mock
  // missing an imported export at link time.
  resolveUserTokenWithScopes: vi.fn(async () => null),
  resolveUserToken: vi.fn(async () => null),
  lookupAuthorizedUserName: vi.fn(() => undefined),
  isUsableOpenId: (openId: unknown) => typeof openId === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(openId),
  userTokenAuthState: vi.fn(() => ({ state: 'unknown' })),
  // The real worker-pool graph (imported for recordWorkerIdentityDecision)
  // reaches verify-permissions, which reads this scope table at module load.
  DOC_COMMENT_OAUTH_SCOPES: [],
}));
vi.mock('../src/services/bytedcli-auth.js', () => ({
  renewBytedcliJwts: vi.fn(async () => null),
  mintBytedcliJwts: vi.fn(async () => null),
  beginBytedcliLogin: vi.fn(async () => null),
  describeBytedcliAuth: vi.fn(async () => ({ state: 'unknown' })),
  parseEnvelope: vi.fn(() => null),
  runBytedcliInHome: vi.fn(async () => ({ ok: false, stdout: '', stderr: 'not mocked' })),
  bytedcliHomeFor: (openId: string) => join(tmpdir(), 'mock-bytedcli-home', openId),
  bytedcliLoginFingerprint: () => undefined,
  bytedcliAccountBindingFingerprint: () => undefined,
  serializedCredentialWork: async (_openId: string, run: () => Promise<unknown>) => run(),
}));
const resolveLarkCliHomeForTurn = vi.fn(async (_openId: string): Promise<string | null> => null);
vi.mock('../src/services/lark-cli-auth.js', () => ({
  resolveLarkCliHomeForTurn: (openId: string) => resolveLarkCliHomeForTurn(openId),
  pendingLarkCliChallenge: vi.fn(() => null),
  beginLarkCliLogin: vi.fn(async () => null),
  describeLarkCliAuth: vi.fn(() => ({ state: 'unknown' })),
}));

const { publishTurnCliIdentity, trackTurnIdentityPublication } = await import('../src/core/turn-cli-identity.js');
const { recallProvenIdentityContent, sessionIdentityPath } = await import('../src/core/cli-identity.js');
const { activeIdentityTurns, releaseActiveIdentityTurn } = await import('../src/core/active-identity-turns.js');
const { parseTriggerUserAuthConfig } = await import('../src/services/trigger-user-auth.js');
const { isHumanInboundTurnId, pickTurnReplyTarget } = await import('../src/core/reply-target.js');
const { allowsPersonalIdentityForTurn, isPersonActorTurnId, isRunAsTurnId, isUnattendedIdentityTurnId } = await import('../src/core/workflow-event-turn.js');
const { parseScheduledTurnId } = await import('../src/core/scheduled-turn-provenance.js');
const { resolveConfiguredBotOwnerActor, botActorOwnerAuditLine, sameVerifiedBotActorOwner, hasConfiguredBotOwnerAttestation } = await import('../src/core/bot-actor-owner-actor.js');
const { getLarkToolDelegation } = await import('../src/core/lark-tool-delegation.js');
const { noteSessionPrincipal: recordSessionPrincipal, startSessionPrincipal } = await import('../src/core/session-principal-write.js');
const sessionStore = await import('../src/services/session-store.js');

const OWNER = 'ou_old_owner';
const OWNER_TURN = 'trg_owner_adversarial';
const RUN_AS_TURN = 'trg_runas_adversarial';
const TURN = OWNER_TURN;
const SESSION = 'session-owner-adversarial';
const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  resolveLarkCliHomeForTurn.mockReset();
});

function extracted(file: string, names: string[]): string {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  return names.map(name => {
    const node = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name);
    if (!node) throw new Error(`missing ${name} in ${file}`);
    return ts.transpileModule(node.getText(source), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText.replace(/^export\s+/, '');
  }).join('\n');
}

const daemonFunctions = extracted('src/daemon.ts', [
  'triggerUserAuthEnabledFor',
  'prepareTurnCliIdentity',
  'identityModelForPublication',
  'refreshTurnCliIdentity',
  'restoreTurnCliIdentity',
]);
const livenessFunction = extracted('src/core/worker-pool.ts', ['identityDecisionTurnIsLive']);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

function world(opts: {
  allowOwnerActor?: boolean;
  currentOwner?: string;
  allowedOwners?: string[];
  dispatchUserForTurn?: (ds: any, turnId: string) => Promise<unknown>;
  /** A runAs turn: the person its reply target records and the live admission. */
  runAs?: { person: string; unionId: string | null; operable: () => boolean };
  /** An earlier turn already published in this session; `turn` overrides the turn id. */
  previouslyPublished?: boolean;
  storageModel?: 'proven' | 'single';
  /** Exercise the real durable principal write instead of the default no-op. */
  realPrincipal?: boolean;
  turn?: string;
  /** triggerUserAuth.allowBotActorOwner for the daemon refresh branch. */
  allowBotActorOwner?: boolean;
  /** The reply target records a bot participant as its sender (peer-bot turn shape). */
  botReplyParticipant?: boolean;
  /** Canonical-rebound listener continuation in its exact preparation window. */
  preparingRecovery?: {
    originalTurnId: string;
    trustedCaller: any;
    principalOpenId?: string;
  };
  /** Host-attested bot caller carrying a minted botOwner for the bot-actor branch. */
  botActor?: {
    trustedCaller: unknown;
    speakers?: Array<{ openId: string; turnId: string }>;
    provenanceIncomplete?: boolean;
  };
} = {}) {
  const TURN = opts.turn ?? (opts.runAs ? RUN_AS_TURN : OWNER_TURN);
  const SENDER = opts.runAs?.person ?? OWNER;
  const dataDir = mkdtempSync(join(tmpdir(), 'owner-actor-restore-test-'));
  directories.push(dataDir);
  let allowedOwners = opts.allowedOwners ?? [opts.currentOwner ?? OWNER];
  const botConfig: any = {
    larkAppId: 'cli_owner_probe',
    larkAppSecret: 'probe-secret',
    brand: 'feishu',
    ownerOpenId: opts.currentOwner ?? OWNER,
    triggerUserAuth: parseTriggerUserAuthConfig({
      enabled: true,
      tools: ['lark-cli'],
      credentialSource: 'local',
      allowOwnerActor: opts.allowOwnerActor ?? true,
      ...(opts.allowBotActorOwner ? { allowBotActorOwner: true } : {}),
    }),
  };
  const ds: any = {
    larkAppId: 'cli_owner_probe',
    chatId: 'oc_probe',
    chatType: 'p2p',
    workerGeneration: 2,
    managedTurnOrigin: {
      turnId: opts.preparingRecovery?.originalTurnId ?? TURN,
      ...(opts.preparingRecovery ? { identityTurnId: opts.preparingRecovery.originalTurnId } : {}),
      ...(opts.botActor ? {
        callerOpenId: 'ou_sourcebot',
        trustedCaller: opts.botActor.trustedCaller,
        ...(opts.botActor.speakers ? { speakers: opts.botActor.speakers } : {}),
        ...(opts.botActor.provenanceIncomplete ? { provenanceIncomplete: true } : {}),
      } : {}),
    },
    ...(opts.preparingRecovery ? {
      preparingInteractiveTurn: {
        turnId: TURN,
        caller: { ...opts.preparingRecovery.trustedCaller, observedByListener: true as const },
        identityRebound: true as const,
      },
    } : {}),
    worker: { killed: false },
    session: {
      sessionId: SESSION,
      status: 'active',
      ...(opts.preparingRecovery ? { ordinaryTurnRecovery: {
        logicalTurnId: opts.preparingRecovery.originalTurnId,
        currentTurnId: TURN,
        continuationsStarted: 1,
        status: 'dispatching',
      } } : {}),
      replyTargets: {
        [TURN]: opts.botReplyParticipant
          ? { senderOpenId: 'ou_sourcebot', participants: [{ openId: 'ou_sourcebot', isBot: true }] }
          : { senderOpenId: SENDER, participants: [{ openId: SENDER, isBot: false }] },
      },
    },
    reportedIdentityModel: { model: 'proven' },
    ...(opts.previouslyPublished ? { lastPublishedIdentityModel: 'proven' } : {}),
    terminalIdentityTurnIds: new Set<string>(),
  };
  const deps: Record<string, any> = {
    ds,
    getBot: () => ({ config: botConfig, resolvedAllowedUsers: allowedOwners }),
    getStrictOwnerOpenId: () => allowedOwners.includes(botConfig.ownerOpenId) ? botConfig.ownerOpenId : undefined,
    allowsPersonalIdentityForTurn,
    parseScheduledTurnId,
    isHumanInboundTurnId,
    isPersonActorTurnId, isRunAsTurnId,
    isUnattendedIdentityTurnId,
    resolveUnionIdFromOpenId: async () => opts.runAs?.unionId ?? null,
    canOperate: () => opts.runAs?.operable() ?? false,
    trackTurnIdentityPublication,
    ownerActorIdentityRestores: new WeakMap(),
    prepareScheduledRecoveryRun: () => { throw new Error('unexpected schedule recovery'); },
    scheduleAuthorityStore: undefined,
    scheduler: { admitManualRunTurn: () => false },
    sessionStore: { updateSession: () => {} },
    prepareScheduledTurnCliIdentity: async () => { throw new Error('unexpected scheduled identity'); },
    identityPublicationConflicted: () => false,
    identityStorageModelForDaemonSession: () => opts.storageModel ?? 'proven',
    pickTurnReplyTarget,
    dispatchUserForTurn: opts.dispatchUserForTurn ?? (async () => undefined),
    targetUserForDelegation: async () => undefined,
    workflowDelegationRefusalFor: () => undefined,
    publishTurnCliIdentity,
    config: { session: { dataDir } },
    localeForBot: () => 'en',
    clearRestoredLapses: () => {},
    unattendedTask: () => ({ taskId: 'probe-task' }),
    logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
    // refreshTurnCliIdentity gained the bot-actor owner promotion; bind the real
    // pure resolver/audit helpers so the extracted production function runs.
    resolveConfiguredBotOwnerActor,
    botActorOwnerAuditLine,
    sameVerifiedBotActorOwner,
    hasConfiguredBotOwnerAttestation,
    getLarkToolDelegation,
    // These direct-mode slices carry no hosted event source.
    bindHostedTurnSource: () => {},
    noteSessionPrincipal: opts.realPrincipal ? recordSessionPrincipal : () => {}, startSessionPrincipal,
    sessionPrincipalOpenId: () => opts.preparingRecovery?.principalOpenId,
  };
  const { restoreTurnCliIdentity, prepareTurnCliIdentity } = new Function('deps',
    `with (deps) { ${livenessFunction}; ${daemonFunctions}; return { restoreTurnCliIdentity, prepareTurnCliIdentity }; }`)(deps);
  return {
    ds,
    botConfig,
    restore: () => restoreTurnCliIdentity(ds, TURN),
    restoreTurn: (turnId: string) => restoreTurnCliIdentity(ds, turnId),
    prepare: () => prepareTurnCliIdentity(ds, TURN),
    prepareTurn: (turnId: string) => prepareTurnCliIdentity(ds, turnId),
    material: () => recallProvenIdentityContent(dataDir, SESSION, TURN, 'lark-cli'),
    singleMaterial: () => {
      try { return readFileSync(sessionIdentityPath(dataDir, SESSION, 'lark-cli'), 'utf8'); }
      catch { return undefined; }
    },
    activeTurns: () => activeIdentityTurns(dataDir, SESSION),
    releaseTerminal: () => {
      ds.terminalIdentityTurnIds.add(TURN);
      releaseActiveIdentityTurn(dataDir, SESSION, TURN);
    },
  };
}

/** The worker republishes the same turn's origin with a new capability token. */
function rotateOriginCapability(w: ReturnType<typeof world>, capability: string): void {
  w.ds.managedTurnOrigin = { ...w.ds.managedTurnOrigin, capability };
}

describe('owner actor identity restoration — authority and timing fences', () => {
  it('restores the current owner identity', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world();
    await w.restore();
    expect(w.material()).toContain(`/home/${OWNER}`);
    expect(resolveLarkCliHomeForTurn).toHaveBeenCalledTimes(1);
    expect(resolveLarkCliHomeForTurn).toHaveBeenCalledWith(OWNER);
  });

  it('keeps the ordinary denial when owner credentials start disabled', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({ allowOwnerActor: false });
    await w.restore();
    expect(w.material()).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
  });

  it('does not resolve or publish the previous owner after owner and allowlist change', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({ currentOwner: 'ou_new_owner', allowedOwners: ['ou_new_owner'] });
    await w.restore();
    expect(w.material()).toBeUndefined();
    expect(w.activeTurns()).toEqual([]);
    expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
  });

  it('removes a publication whose turn terminals while credentials resolve', async () => {
    const entered = deferred<void>();
    const gate = deferred<string>();
    resolveLarkCliHomeForTurn.mockImplementation(async () => { entered.resolve(); return gate.promise; });
    const w = world();
    const restoring = w.restore();
    await entered.promise;
    w.releaseTerminal();
    gate.resolve(`/home/${OWNER}`);
    await restoring;
    expect(w.material()).toBeUndefined();
    expect(w.activeTurns()).toEqual([]);
  });

  it('removes a publication whose owner opt-out closes while credentials resolve', async () => {
    const entered = deferred<void>();
    const gate = deferred<string>();
    resolveLarkCliHomeForTurn.mockImplementation(async () => { entered.resolve(); return gate.promise; });
    const w = world();
    const restoring = w.restore();
    await entered.promise;
    w.botConfig.triggerUserAuth.allowOwnerActor = false;
    gate.resolve(`/home/${OWNER}`);
    await restoring;
    expect(w.material()).toBeUndefined();
    expect(w.activeTurns()).toEqual([]);
  });

  it('serializes an older generation cleanup before the newer generation publication', async () => {
    const entered = deferred<void>();
    const gate = deferred<string>();
    let calls = 0;
    resolveLarkCliHomeForTurn.mockImplementation(async openId => {
      calls += 1;
      if (calls === 1) { entered.resolve(); return gate.promise; }
      return `/home/${openId}`;
    });
    const w = world();
    const older = w.prepare();
    await entered.promise;
    w.ds.workerGeneration = 3;
    const newer = w.prepare();
    gate.resolve(`/home/${OWNER}`);
    await Promise.all([older, newer]);
    expect(w.material()).toContain(`/home/${OWNER}`);
    expect(w.activeTurns()).toEqual([TURN]);
  });

  it('shares the replacement generation after duplicate prepares waited on an older one', async () => {
    const entered = deferred<void>();
    const gate = deferred<string>();
    resolveLarkCliHomeForTurn.mockImplementation(async openId => {
      entered.resolve();
      return gate.promise;
    });
    const w = world();
    const older = w.prepare();
    await entered.promise;
    w.ds.workerGeneration = 3;
    const newerFirst = w.prepare();
    const newerSecond = w.prepare();
    gate.resolve(`/home/${OWNER}`);
    await Promise.all([older, newerFirst, newerSecond]);
    expect(resolveLarkCliHomeForTurn).toHaveBeenCalledTimes(2);
    expect(w.material()).toContain(`/home/${OWNER}`);
    expect(w.activeTurns()).toEqual([TURN]);
  });

  it('shares one in-flight restore across duplicate managed origins', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const dispatchGate = deferred<undefined>();
    let dispatchCalls = 0;
    const w = world({
      dispatchUserForTurn: () => { dispatchCalls += 1; return dispatchGate.promise; },
    });
    const first = w.restore();
    const second = w.restore();
    expect(dispatchCalls).toBe(1);
    dispatchGate.resolve(undefined);
    await Promise.all([first, second]);
    expect(resolveLarkCliHomeForTurn).toHaveBeenCalledTimes(1);
    expect(w.material()).toContain(`/home/${OWNER}`);
  });
});

describe('runAs turn identity — the named person, re-admitted at publication', () => {
  const PERSON = 'ou_runas_person';
  const person = (operable: () => boolean = () => true, unionId: string | null = 'on_runas_person') =>
    ({ person: PERSON, unionId, operable });

  it('publishes the named person identity without needing the owner-actor opt-in', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({ allowOwnerActor: false, runAs: person() });
    await w.restore();
    expect(w.material()).toContain(`/home/${PERSON}`);
    expect(resolveLarkCliHomeForTurn).toHaveBeenCalledTimes(1);
    expect(resolveLarkCliHomeForTurn).toHaveBeenCalledWith(PERSON);
  });

  it('publishes the named person identity for a single-model live origin', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({ runAs: person(), storageModel: 'single' });
    await w.restore();
    expect(w.singleMaterial()).toContain(`/home/${PERSON}`);
    expect(w.ds.lastPublishedIdentityModel).toBe('single');
    expect(resolveLarkCliHomeForTurn).toHaveBeenCalledExactlyOnceWith(PERSON);
  });

  it('removes a single-model publication whose person loses access while credentials resolve', async () => {
    const entered = deferred<void>();
    const gate = deferred<string>();
    resolveLarkCliHomeForTurn.mockImplementation(async () => { entered.resolve(); return gate.promise; });
    let operable = true;
    const w = world({ runAs: person(() => operable), storageModel: 'single' });
    const restoring = w.restore();
    await entered.promise;
    operable = false;
    gate.resolve(`/home/${PERSON}`);
    await restoring;
    expect(w.singleMaterial()).toBeUndefined();
    expect(w.activeTurns()).toEqual([]);
  });

  it('withholds the identity when the person may no longer operate the bot', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({ runAs: person(() => false) });
    await w.restore();
    expect(w.material()).toBeUndefined();
    expect(w.activeTurns()).toEqual([]);
    expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
  });

  it('withholds the identity when the person cannot be resolved to a union id', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({ runAs: person(() => true, null) });
    await w.restore();
    expect(w.material()).toBeUndefined();
    expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
  });

  it('removes a publication whose person loses access while credentials resolve', async () => {
    const entered = deferred<void>();
    const gate = deferred<string>();
    resolveLarkCliHomeForTurn.mockImplementation(async () => { entered.resolve(); return gate.promise; });
    let operable = true;
    const w = world({ runAs: person(() => operable) });
    const restoring = w.restore();
    await entered.promise;
    operable = false;
    gate.resolve(`/home/${PERSON}`);
    await restoring;
    expect(w.material()).toBeUndefined();
    expect(w.activeTurns()).toEqual([]);
  });

  it('never substitutes the bot owner or another person when the recorded person is missing', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({ runAs: person() });
    w.ds.session.replyTargets = { [RUN_AS_TURN]: {} };
    await w.restore();
    expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
    expect(w.material() ?? '').not.toContain('/home/');
  });

  it.each([
    ['worker generation', (ds: any) => { ds.workerGeneration = 3; }],
    ['dispatch attempt', (ds: any) => { ds.managedTurnOrigin = { turnId: RUN_AS_TURN, dispatchAttempt: 2 }; }],
  ] as const)('removes a publication whose %s changed while credentials resolve', async (_label, advance) => {
    const entered = deferred<void>();
    const gate = deferred<string>();
    resolveLarkCliHomeForTurn.mockImplementation(async () => { entered.resolve(); return gate.promise; });
    const w = world({ runAs: person() });
    w.ds.managedTurnOrigin = { turnId: RUN_AS_TURN, dispatchAttempt: 1 };
    const restoring = w.restore();
    await entered.promise;
    advance(w.ds);
    gate.resolve(`/home/${PERSON}`);
    await restoring;
    expect(w.material()).toBeUndefined();
    expect(w.activeTurns()).toEqual([]);
  });

  it('requires the bot to have opted into trigger-user auth, but not allowOwnerActor', () => {
    expect(allowsPersonalIdentityForTurn(RUN_AS_TURN, { enabled: true })).toBe(true);
    expect(allowsPersonalIdentityForTurn(RUN_AS_TURN, { enabled: false, allowOwnerActor: true })).toBe(false);
    expect(allowsPersonalIdentityForTurn(RUN_AS_TURN, undefined)).toBe(false);
    expect(allowsPersonalIdentityForTurn(OWNER_TURN, { enabled: true })).toBe(false);
  });
});

describe('person turns in a session that already published for an earlier turn', () => {
  const PERSON = 'ou_runas_person';
  const person = { person: PERSON, unionId: 'on_runas_person', operable: () => true };

  it('publishes a runAs turn on its live origin', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({ runAs: person, previouslyPublished: true });
    await w.restore();
    expect(w.material()).toContain(`/home/${PERSON}`);
  });

  it('publishes an owner turn on its live origin', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({ previouslyPublished: true });
    await w.restore();
    expect(w.material()).toContain(`/home/${OWNER}`);
  });

  it('shares one publication across repeated origin events of the same turn', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({ runAs: person, previouslyPublished: true });
    await Promise.all([w.restore(), w.restore()]);
    expect(resolveLarkCliHomeForTurn).toHaveBeenCalledTimes(1);
  });

  it('keeps the ordinary synthetic turn restore proven-only', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({ turn: 'trg_plain_trigger', storageModel: 'single' });
    await w.restore();
    expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
    expect(w.singleMaterial()).toBeUndefined();
  });

  it('still leaves an ordinary synthetic trigger turn unpublished', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({ turn: 'trg_plain_trigger', previouslyPublished: true });
    await w.restore();
    expect(w.material()).toBeUndefined();
    expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
  });
});

describe('botActorOwnerBindings promotion inside refreshTurnCliIdentity', () => {
  // IDs must satisfy the same strict ou_/on_ charset the resolver enforces
  // (real Feishu ids are ou_/on_ plus alphanumerics, no extra underscores).
  const botCaller = {
    requestUserOpenId: 'ou_sourcebot',
    requestUserUnionId: 'on_sourcebot',
    requestLarkAppId: 'cli_owner_probe',
    senderType: 'bot' as const,
    botOwner: {
      openId: 'ou_boundowner',
      unionId: 'on_boundowner',
      email: 'bound@example.com',
      source: 'bot_config' as const,
    },
  };

  async function expectRevokedDuringOwnerResolution(mutate: (w: ReturnType<typeof world>) => void): Promise<void> {
    const entered = deferred<void>();
    const release = deferred<string>();
    resolveLarkCliHomeForTurn.mockImplementation(async () => {
      entered.resolve();
      return release.promise;
    });
    const w = world({
      turn: 'om_bot_actor_turn',
      allowBotActorOwner: true,
      botReplyParticipant: true,
      botActor: { trustedCaller: botCaller },
    });
    const restoring = w.restore();
    await entered.promise;
    mutate(w);
    release.resolve('/home/ou_boundowner');
    await restoring;
    expect(w.material() ?? '').not.toContain('/home/ou_boundowner');
    expect(w.material() ?? '').not.toContain("BOTMUX_IDENTITY_OPEN_ID='ou_boundowner'");
  }

  it.each(['policy', 'speaker', 'owner identity', 'worker generation'] as const)(
    'revokes the promotion during credential resolution when %s changes', async kind => {
      await expectRevokedDuringOwnerResolution(w => {
        if (kind === 'policy') {
          w.botConfig.triggerUserAuth = parseTriggerUserAuthConfig({
            enabled: true, tools: ['lark-cli'], credentialSource: 'local',
            allowOwnerActor: true, allowBotActorOwner: false,
          });
        } else if (kind === 'speaker') {
          w.ds.managedTurnOrigin.speakers = [{ openId: 'ou_otherhuman', turnId: 'om_interject' }];
        } else if (kind === 'owner identity') {
          w.ds.managedTurnOrigin.trustedCaller = {
            ...botCaller,
            botOwner: { ...botCaller.botOwner, email: 'changed@example.com' },
          };
        } else {
          w.ds.workerGeneration++;
        }
      });
    },
  );

  it('publishes the verified bound owner identity for an opted-in peer-bot turn', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({
      turn: 'om_bot_actor_turn',
      allowBotActorOwner: true,
      botReplyParticipant: true,
      botActor: { trustedCaller: botCaller },
    });
    await w.restore();
    expect(w.material()).toContain('/home/ou_boundowner');
    expect(w.material()).not.toContain('/home/ou_sourcebot');
    expect(resolveLarkCliHomeForTurn).toHaveBeenCalledWith('ou_boundowner');
  });

  it('serializes bot-owner generations so stale cleanup cannot erase the replacement', async () => {
    const oldEntered = deferred<void>();
    const oldHome = deferred<string>();
    resolveLarkCliHomeForTurn
      .mockImplementationOnce(async () => { oldEntered.resolve(); return oldHome.promise; })
      .mockImplementationOnce(async () => '/home/new-generation');
    const w = world({
      turn: 'om_bot_actor_turn',
      allowBotActorOwner: true,
      botReplyParticipant: true,
      botActor: { trustedCaller: botCaller },
    });
    const oldPreparation = w.prepare();
    await oldEntered.promise;
    w.ds.workerGeneration++;
    const newPreparation = w.prepare();
    // Let an unserialized replacement publish while the old grant is held.
    await new Promise<void>(resolve => setImmediate(resolve));
    oldHome.resolve('/home/old-generation');
    await Promise.all([oldPreparation, newPreparation]);
    expect(resolveLarkCliHomeForTurn).toHaveBeenCalledTimes(2);
    expect(w.material()).toContain('/home/new-generation');
    expect(w.material()).not.toContain('/home/old-generation');
  });

  it('publishes from the exact interactive admission before a worker origin exists', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({
      turn: 'om_bot_actor_turn',
      allowBotActorOwner: true,
      botReplyParticipant: true,
      botActor: { trustedCaller: botCaller },
    });
    const caller = w.ds.managedTurnOrigin.trustedCaller;
    delete w.ds.managedTurnOrigin;
    w.ds.activeInteractiveTurn = { turnId: 'om_bot_actor_turn', caller };
    await w.prepare();
    expect(w.material()).toContain('/home/ou_boundowner');
    expect(resolveLarkCliHomeForTurn).toHaveBeenCalledWith('ou_boundowner');
  });

  it('republishes the bound owner when the worker origin arrives after the pre-dispatch publication', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({
      turn: 'om_bot_actor_turn',
      allowBotActorOwner: true,
      botReplyParticipant: true,
      botActor: { trustedCaller: botCaller },
    });
    const origin = w.ds.managedTurnOrigin;
    delete w.ds.managedTurnOrigin;
    await w.prepare();
    expect(w.material()).toContain('[reason=no_sender]');
    w.ds.managedTurnOrigin = origin;
    await w.restore();
    expect(w.material()).toContain('/home/ou_boundowner');
    expect(resolveLarkCliHomeForTurn).toHaveBeenCalledWith('ou_boundowner');
  });

  it('republishes the bound owner when a single-model worker confirms the pre-dispatch model without a flip', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({
      turn: 'om_bot_actor_single',
      allowBotActorOwner: true,
      botReplyParticipant: true,
      storageModel: 'single',
      botActor: { trustedCaller: botCaller },
    });
    const origin = w.ds.managedTurnOrigin;
    delete w.ds.managedTurnOrigin;
    await w.prepare();
    expect(w.singleMaterial()).toContain('[reason=no_sender]');
    expect(w.ds.lastPublishedIdentityModel).toBe('single');
    // The worker confirms the same single model: no identity-decision flip will
    // replay this turn, so the late attested origin itself must restore it.
    w.ds.reportedIdentityModel = { model: 'single' };
    w.ds.managedTurnOrigin = origin;
    await w.restore();
    expect(w.singleMaterial()).toContain("BOTMUX_IDENTITY_MODE='user-home'");
    expect(w.singleMaterial()).toContain('/home/ou_boundowner');
    expect(w.ds.lastPublishedIdentityModel).toBe('single');
    expect(resolveLarkCliHomeForTurn).toHaveBeenCalledWith('ou_boundowner');
  });

  it.each(['currentTurnId', 'activeInteractiveTurn'] as const)(
    'does not let a late single-model bot-owner publication overwrite a newer turn (%s)', async marker => {
      const entered = deferred<void>();
      const release = deferred<string>();
      const olderTurn = 'om_bot_single_old';
      const newerTurn = 'om_newer_human_single';
      resolveLarkCliHomeForTurn.mockImplementation(async openId => {
        if (openId === 'ou_boundowner') { entered.resolve(); return release.promise; }
        return `/home/${openId}`;
      });
      const w = world({
        turn: olderTurn,
        allowBotActorOwner: true,
        botReplyParticipant: true,
        storageModel: 'single',
        botActor: { trustedCaller: botCaller },
      });
      const origin = w.ds.managedTurnOrigin;
      delete w.ds.managedTurnOrigin;
      await w.prepare();
      w.ds.managedTurnOrigin = origin;
      const restoring = w.restore();
      await entered.promise;

      // T2 publishes while its own worker origin has NOT arrived: the managed
      // origin still names T1, so only the current/active marker rejects T1.
      w.ds.session.replyTargets[newerTurn] = {
        senderOpenId: 'ou_newerhuman',
        participants: [{ openId: 'ou_newerhuman', isBot: false }],
      };
      if (marker === 'currentTurnId') {
        w.ds.currentTurnId = newerTurn;
      } else {
        w.ds.activeInteractiveTurn = {
          turnId: newerTurn,
          caller: { senderType: 'user', requestUserOpenId: 'ou_newerhuman', requestLarkAppId: 'cli_owner_probe' },
        };
      }
      await w.prepareTurn(newerTurn);
      expect(w.singleMaterial()).toContain('/home/ou_newerhuman');
      expect(w.singleMaterial()).toContain(`BOTMUX_IDENTITY_TURN='${newerTurn}'`);

      release.resolve('/home/ou_boundowner');
      await restoring;
      expect(w.singleMaterial()).toContain('/home/ou_newerhuman');
      expect(w.singleMaterial()).toContain(`BOTMUX_IDENTITY_TURN='${newerTurn}'`);
      expect(w.singleMaterial()).not.toContain('/home/ou_boundowner');
      expect(w.ds.lastPublishedIdentityModel).toBe('single');
    });

  it('keeps the bound owner published when the origin capability rotates while credentials resolve', async () => {
    const entered = deferred<void>();
    const home = deferred<string>();
    resolveLarkCliHomeForTurn
      .mockImplementationOnce(async () => { entered.resolve(); return home.promise; })
      .mockImplementation(async openId => `/home/${openId}`);
    const w = world({
      turn: 'om_bot_actor_turn',
      allowBotActorOwner: true,
      botReplyParticipant: true,
      botActor: { trustedCaller: botCaller },
    });
    rotateOriginCapability(w, 'capability-at-dispatch');
    const dispatchRestore = w.restore();
    await entered.promise;
    rotateOriginCapability(w, 'capability-at-prompt-ready');
    const promptReadyRestore = w.restore();
    home.resolve('/home/ou_boundowner');
    await Promise.all([dispatchRestore, promptReadyRestore]);
    expect(w.material()).toContain('/home/ou_boundowner');
  });

  it('does not republish an earlier-published bot turn whose sender has no bound owner', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const { botOwner: _unbound, ...unboundCaller } = botCaller;
    const w = world({
      turn: 'om_bot_actor_turn',
      allowBotActorOwner: true,
      botReplyParticipant: true,
      previouslyPublished: true,
      botActor: { trustedCaller: unboundCaller },
    });
    await w.restore();
    expect(w.material()).toBeUndefined();
    expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
  });

  it('does not retain a revoked late-bound owner as the durable session principal', async () => {
    const update = vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    try {
      const entered = deferred<void>();
      const release = deferred<string>();
      const w = world({
        turn: 'om_bot_actor_revoked_principal',
        allowBotActorOwner: true,
        botReplyParticipant: true,
        realPrincipal: true,
        botActor: { trustedCaller: botCaller },
      });
      w.ds.session.identityPrincipalOpenId = 'ou_previous';
      const origin = w.ds.managedTurnOrigin;
      delete w.ds.managedTurnOrigin;
      await w.prepare();
      resolveLarkCliHomeForTurn.mockImplementation(async () => { entered.resolve(); return release.promise; });
      w.ds.managedTurnOrigin = origin;
      const restoring = w.restore();
      await entered.promise;
      w.botConfig.triggerUserAuth.allowBotActorOwner = false;
      release.resolve('/home/ou_boundowner');
      await restoring;
      expect(w.material()).toBeUndefined();
      expect(w.ds.session.identityPrincipalOpenId).toBe('ou_previous');
    } finally {
      update.mockRestore();
    }
  });

  it('rolls back the publication and active-turn pin when principal persistence fails', async () => {
    const update = vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => { throw new Error('forced_store_failure'); });
    try {
      resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
      const w = world({
        turn: 'om_human_store_failure',
        storageModel: 'single',
        realPrincipal: true,
      });
      await expect(w.prepare()).rejects.toThrow('forced_store_failure');
      expect(update).toHaveBeenCalled();
      expect(w.singleMaterial()).toBeUndefined();
      expect(w.activeTurns()).toEqual([]);
    } finally {
      update.mockRestore();
    }
  });

  it('does not let an older bound-owner completion replace a newer turn principal', async () => {
    const update = vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    try {
      const entered = deferred<void>();
      const release = deferred<string>();
      const w = world({
        turn: 'om_bot_actor_older_principal',
        allowBotActorOwner: true,
        botReplyParticipant: true,
        realPrincipal: true,
        botActor: { trustedCaller: botCaller },
      });
      w.ds.session.identityPrincipalOpenId = 'ou_previous';
      const origin = w.ds.managedTurnOrigin;
      delete w.ds.managedTurnOrigin;
      await w.prepare();
      resolveLarkCliHomeForTurn.mockImplementation(async () => { entered.resolve(); return release.promise; });
      w.ds.managedTurnOrigin = origin;
      const restoring = w.restore();
      await entered.promise;
      w.ds.currentTurnId = 'om_newer_human_turn';
      recordSessionPrincipal(w.ds, 'ou_newer', () => true);
      release.resolve('/home/ou_boundowner');
      await restoring;
      expect(w.material()).toBeUndefined();
      expect(w.ds.session.identityPrincipalOpenId).toBe('ou_newer');
    } finally {
      update.mockRestore();
    }
  });

  it('does not promote the bound owner when allowBotActorOwner is absent', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({
      turn: 'om_bot_actor_turn',
      allowBotActorOwner: false,
      botReplyParticipant: true,
      botActor: { trustedCaller: botCaller },
    });
    await w.restore();
    expect(w.material()).not.toContain('/home/ou_boundowner');
    expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
  });

  it('refuses the promotion when another human spoke into the bot turn', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({
      turn: 'om_bot_actor_turn',
      allowBotActorOwner: true,
      botReplyParticipant: true,
      botActor: { trustedCaller: botCaller, speakers: [{ openId: 'ou_otherhuman', turnId: 'om_interject' }] },
    });
    await w.restore();
    expect(w.material()).not.toContain('/home/ou_boundowner');
    expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
  });

  it('publishes a rebound listener owner during exact recovery preparation, never the session principal', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({
      turn: 'bmx-recovery-owner', allowBotActorOwner: true, botReplyParticipant: true,
      preparingRecovery: { originalTurnId: 'om_original', trustedCaller: botCaller, principalOpenId: 'ou_globalowner' },
    });
    await w.prepare();
    expect(w.material()).toContain('/home/ou_boundowner');
    expect(w.material()).not.toContain('ou_globalowner');
  });

  it('rejects a listener preparation whose required owner does not resolve live', async () => {
    const w = world({
      turn: 'bmx-recovery-owner-denied', allowBotActorOwner: false, botReplyParticipant: true,
      preparingRecovery: { originalTurnId: 'om_original', trustedCaller: botCaller, principalOpenId: 'ou_globalowner' },
    });
    await expect(w.prepare()).rejects.toThrow('listener_recovery_owner_unverified');
    expect(w.material()).toBeUndefined();
    expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
  });

  it('preserves the existing session-principal fallback for an ownerless listener continuation', async () => {
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({
      turn: 'bmx-recovery-ownerless', allowBotActorOwner: true, botReplyParticipant: true,
      preparingRecovery: {
        originalTurnId: 'om_original', trustedCaller: { ...botCaller, botOwner: undefined }, principalOpenId: 'ou_globalowner',
      },
    });
    await w.prepare();
    expect(w.material()).toContain('/home/ou_globalowner');
    expect(w.material()).not.toContain('reason=no_sender');
  });

  it('revokes an ownerless principal publication when recovery is superseded during credential resolution', async () => {
    const entered = deferred<void>();
    const release = deferred<string>();
    resolveLarkCliHomeForTurn.mockImplementation(async () => { entered.resolve(); return release.promise; });
    const w = world({
      turn: 'bmx-recovery-ownerless-superseded', allowBotActorOwner: true, botReplyParticipant: true,
      preparingRecovery: {
        originalTurnId: 'om_original', trustedCaller: { ...botCaller, botOwner: undefined }, principalOpenId: 'ou_globalowner',
      },
    });
    const preparing = w.prepare();
    await entered.promise;
    w.ds.session.ordinaryTurnRecovery.status = 'attention_required';
    release.resolve('/home/ou_globalowner');
    await expect(preparing).rejects.toThrow('listener_recovery_preparation_superseded');
    expect(w.material()).toBeUndefined();
  });

  it('revokes and rejects a listener publication when recovery is superseded during credential resolution', async () => {
    const entered = deferred<void>();
    const release = deferred<string>();
    resolveLarkCliHomeForTurn.mockImplementation(async () => { entered.resolve(); return release.promise; });
    const w = world({
      turn: 'bmx-recovery-superseded', allowBotActorOwner: true, botReplyParticipant: true,
      preparingRecovery: { originalTurnId: 'om_original', trustedCaller: botCaller },
    });
    const preparing = w.prepare();
    await entered.promise;
    w.ds.session.ordinaryTurnRecovery.status = 'attention_required';
    release.resolve('/home/ou_boundowner');
    await expect(preparing).rejects.toThrow('listener_recovery_preparation_superseded');
    expect(w.material()).toBeUndefined();
  });

  it('revokes a required-owner listener publication when cancellation lands during the first delegation await', async () => {
    const entered = deferred<void>();
    const gate = deferred<undefined>();
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const w = world({
      turn: 'bmx-recovery-early-cancel-owner', allowBotActorOwner: true, botReplyParticipant: true,
      preparingRecovery: { originalTurnId: 'om_original', trustedCaller: botCaller, principalOpenId: 'ou_globalowner' },
      dispatchUserForTurn: async () => { entered.resolve(); return gate.promise; },
    });
    const preparing = w.prepare();
    await entered.promise;
    // stop/new-input/close during the first await clears the exact preparation
    // and retires the dispatching recovery without bumping worker generation.
    w.ds.preparingInteractiveTurn = undefined;
    w.ds.session.ordinaryTurnRecovery.status = 'cancelled';
    gate.resolve(undefined);
    await expect(preparing).rejects.toThrow('listener_recovery_preparation_superseded');
    expect(w.material()).toBeUndefined();
  });

  it('revokes an ownerless principal publication when cancellation lands during the first delegation await', async () => {
    const entered = deferred<void>();
    const gate = deferred<undefined>();
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const ownerlessCaller = { ...botCaller, botOwner: undefined };
    const w = world({
      turn: 'bmx-recovery-early-cancel-ownerless', allowBotActorOwner: true, botReplyParticipant: true,
      preparingRecovery: { originalTurnId: 'om_original', trustedCaller: ownerlessCaller, principalOpenId: 'ou_globalowner' },
      dispatchUserForTurn: async () => { entered.resolve(); return gate.promise; },
    });
    const preparing = w.prepare();
    await entered.promise;
    w.ds.preparingInteractiveTurn = undefined;
    w.ds.session.ordinaryTurnRecovery.status = 'cancelled';
    gate.resolve(undefined);
    await expect(preparing).rejects.toThrow('listener_recovery_preparation_superseded');
    expect(w.material()).toBeUndefined();
  });

  it('preserves a newer turn published baseline when a stale listener preparation aborts early', async () => {
    const entered = deferred<void>();
    const gate = deferred<undefined>();
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const ownerlessCaller = { ...botCaller, botOwner: undefined };
    const w = world({
      turn: 'bmx-recovery-early-cancel-crossturn', allowBotActorOwner: true, botReplyParticipant: true,
      preparingRecovery: { originalTurnId: 'om_original', trustedCaller: ownerlessCaller, principalOpenId: 'ou_globalowner' },
      dispatchUserForTurn: async () => { entered.resolve(); return gate.promise; },
    });
    // A newer turn already published under the fail-closed single model while
    // this stale recovery's first delegation await was in flight.
    w.ds.lastPublishedIdentityModel = 'single';
    const preparing = w.prepare();
    await entered.promise;
    w.ds.preparingInteractiveTurn = undefined;
    w.ds.session.ordinaryTurnRecovery.status = 'cancelled';
    gate.resolve(undefined);
    await expect(preparing).rejects.toThrow('listener_recovery_preparation_superseded');
    expect(w.material()).toBeUndefined();
    // The stale abort must not erase the newer turn's single->proven flip baseline.
    expect(w.ds.lastPublishedIdentityModel).toBe('single');
  });

  it('keeps a newer turn baseline when a stale listener fence fails after publication started', async () => {
    const T1 = 'bmx-cross-turn-postpublish-t1';
    const T2 = 'trg_crossturn_postpublish_t2';
    const homeEntered = deferred<void>();
    const homeGate = deferred<string>();
    resolveLarkCliHomeForTurn.mockImplementation(async openId => {
      if (openId === 'ou_globalowner') { homeEntered.resolve(); return homeGate.promise; }
      return `/home/${openId}`;
    });
    const ownerlessCaller = { ...botCaller, botOwner: undefined };
    const w = world({
      turn: T1, storageModel: 'single', allowBotActorOwner: true, botReplyParticipant: true,
      preparingRecovery: { originalTurnId: 'om_original_postpp', trustedCaller: ownerlessCaller, principalOpenId: 'ou_globalowner' },
      dispatchUserForTurn: async () => undefined,
    });
    w.ds.session.replyTargets[T2] = { senderOpenId: OWNER, participants: [{ openId: OWNER, isBot: false }] };

    const staleT1 = w.prepareTurn(T1);
    await homeEntered.promise;
    // Cancel only once T1 has passed the early gate and is inside publication.
    w.ds.preparingInteractiveTurn = undefined;
    w.ds.session.ordinaryTurnRecovery.status = 'cancelled';

    await w.prepareTurn(T2);
    expect(w.ds.lastPublishedIdentityModel).toBe('single');
    homeGate.resolve('/home/ou_globalowner');
    await expect(staleT1).rejects.toThrow('listener_recovery_preparation_superseded');

    // The post-publication fence clear must not erase T2's newer baseline.
    expect(w.ds.lastPublishedIdentityModel).toBe('single');
    const getBotSpy = vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { larkAppId: 'cli_owner_probe', apiOnly: false, backendType: 'pty' },
    } as any);
    try {
      const decision = recordWorkerIdentityDecision(
        w.ds, { pid: 7789 } as any, w.ds.workerGeneration,
        { model: 'proven', sandboxEngaged: false, loopbackShared: true },
      );
      expect(decision.model).toBe('proven');
      expect(decision.flipped).toBe(true);
    } finally {
      getBotSpy.mockRestore();
    }
  });

  it('ends on the person of the next message when the worker names it before the owner turn still running', async () => {
    const BOB = 'ou_bob';
    resolveLarkCliHomeForTurn.mockImplementation(async openId => `/home/${openId}`);
    const save = vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    try {
      // After a daemon restart: Bob's message opens the worker, whose CLI still runs the owner's turn.
      const w = world({ realPrincipal: true });
      const ownerTurn = w.ds.managedTurnOrigin;
      const bobTurn = { turnId: 'om_b', identityTurnId: 'om_b', callerOpenId: BOB };
      w.ds.managedTurnOrigin = undefined;
      w.ds.session.replyTargets.om_b = { senderOpenId: BOB, participants: [{ openId: BOB, isBot: false }] };
      await w.prepareTurn('om_b');
      w.ds.currentTurnId = 'om_b';
      const seen: unknown[] = [];
      for (const origin of [bobTurn, ownerTurn, bobTurn]) {
        w.ds.managedTurnOrigin = origin;
        await w.restoreTurn(origin.turnId);
        seen.push(w.ds.session.identityPrincipalOpenId);
      }
      expect(seen).toEqual([BOB, OWNER, BOB]);
    } finally { save.mockRestore(); }
  });
});

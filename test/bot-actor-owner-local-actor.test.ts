import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveConfiguredBotOwnerActor } from '../src/core/bot-actor-owner-actor.js';
import { resolveDaemonCurrentActor } from '../src/core/current-actor-attestation.js';
import { startIpcServer, setIpcAuthSecret, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { prepareLarkToolEnv, type LarkToolBinding } from '../src/core/lark-tool-binding.js';
import { clearLarkToolDelegations } from '../src/core/lark-tool-delegation.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as bots from '../src/bot-registry.js';
import * as identities from '../src/im/lark/identity-cache.js';
import * as tokens from '../src/utils/user-token.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { config } from '../src/config.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import type { TrustedCaller } from '../src/types.js';

const BOT_CALLER: TrustedCaller = {
  requestUserOpenId: 'ou_sourcebot',
  requestUserUnionId: 'on_sourcebot',
  requestLarkAppId: 'cli_target',
  senderType: 'bot',
  botOwner: {
    openId: 'ou_owner',
    unionId: 'on_owner',
    email: 'owner@example.com',
    source: 'bot_config',
  },
};

function procStat(pid: number, ppid: number, start: string): string {
  const tail = ['S', String(ppid), '1', '1', '0', '-1', '0', '0', '0', '0', '0', '0', '0', '0', '0', '0', '0', '0', '0', start];
  return `${pid} (proc ${pid}) ${tail.join(' ')}\n`;
}

function writeProc(root: string, pid: number, ppid: number, start: string): void {
  const dir = join(root, String(pid));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'stat'), procStat(pid, ppid, start));
}

function activeBotSession(overrides: Record<string, unknown> = {}): any {
  return {
    session: { sessionId: 's1', status: 'active' },
    worker: { pid: 90, killed: false },
    chatId: 'oc_chat',
    larkAppId: 'cli_target',
    workerGeneration: 7,
    localProcessAttestation: {
      backendType: 'pty',
      credentialIsolated: false,
      cliPid: 100,
      cliProcStart: '1000',
      workerGeneration: 7,
    },
    managedTurnOrigin: {
      capability: 'ca'.repeat(32),
      turnId: 'om_turn',
      callerOpenId: 'ou_sourcebot',
      trustedCaller: BOT_CALLER,
      preexistingProcessIdentities: ['100:1000'],
      ...overrides,
    },
    initConfig: { apiOnly: false },
  };
}

describe('triggerUserAuth.allowBotActorOwner config parsing', () => {
  it('defaults to absent and stores only explicit true', () => {
    expect(parseTriggerUserAuthConfig({ enabled: true })?.allowBotActorOwner).toBeUndefined();
    expect(parseTriggerUserAuthConfig({ enabled: true, allowBotActorOwner: false })?.allowBotActorOwner).toBeUndefined();
    expect(parseTriggerUserAuthConfig({ enabled: true, allowBotActorOwner: null })?.allowBotActorOwner).toBeUndefined();
    expect(parseTriggerUserAuthConfig({ enabled: true, allowBotActorOwner: true })?.allowBotActorOwner).toBe(true);
  });

  it('rejects non-boolean allowBotActorOwner', () => {
    expect(() => parseTriggerUserAuthConfig({ enabled: true, allowBotActorOwner: 'yes' }))
      .toThrow('triggerUserAuth.allowBotActorOwner must be a boolean');
  });
});

describe('resolveConfiguredBotOwnerActor', () => {
  const enabledPolicy = { enabled: true, allowBotActorOwner: true };

  it('resolves a verified bot_config owner when explicitly opted in', () => {
    expect(resolveConfiguredBotOwnerActor({
      policy: enabledPolicy,
      trustedCaller: BOT_CALLER,
      callerOpenId: 'ou_sourcebot',
    })).toEqual({
      openId: 'ou_owner',
      unionId: 'on_owner',
      email: 'owner@example.com',
      sourceBotOpenId: 'ou_sourcebot',
      sourceBotUnionId: 'on_sourcebot',
    });
  });

  it('allows the same owner to follow up as a speaker', () => {
    expect(resolveConfiguredBotOwnerActor({
      policy: enabledPolicy,
      trustedCaller: BOT_CALLER,
      callerOpenId: 'ou_sourcebot',
      speakers: [{ openId: 'ou_owner', turnId: 'om_followup' }],
    })?.openId).toBe('ou_owner');
  });

  it('fails closed when policy is disabled or allowBotActorOwner is off', () => {
    expect(resolveConfiguredBotOwnerActor({ policy: undefined, trustedCaller: BOT_CALLER })).toBeUndefined();
    expect(resolveConfiguredBotOwnerActor({ policy: { enabled: true }, trustedCaller: BOT_CALLER })).toBeUndefined();
    expect(resolveConfiguredBotOwnerActor({ policy: { enabled: false, allowBotActorOwner: true }, trustedCaller: BOT_CALLER })).toBeUndefined();
  });

  it('fails closed on non-bot callers, missing botOwner, caller mismatch, incomplete provenance, foreign speakers or blocked owners', () => {
    expect(resolveConfiguredBotOwnerActor({
      policy: enabledPolicy,
      trustedCaller: { ...BOT_CALLER, senderType: 'user' },
    })).toBeUndefined();
    expect(resolveConfiguredBotOwnerActor({
      policy: enabledPolicy,
      trustedCaller: { ...BOT_CALLER, botOwner: undefined },
    })).toBeUndefined();
    expect(resolveConfiguredBotOwnerActor({
      policy: enabledPolicy,
      trustedCaller: BOT_CALLER,
      callerOpenId: 'ou_otherbot',
    })).toBeUndefined();
    expect(resolveConfiguredBotOwnerActor({
      policy: enabledPolicy,
      trustedCaller: { ...BOT_CALLER, botOwner: { ...BOT_CALLER.botOwner!, openId: 'ou_sourcebot' } },
      callerOpenId: 'ou_sourcebot',
    })).toBeUndefined();
    expect(resolveConfiguredBotOwnerActor({
      policy: enabledPolicy,
      trustedCaller: BOT_CALLER,
      callerOpenId: 'ou_sourcebot',
      provenanceIncomplete: true,
    })).toBeUndefined();
    expect(resolveConfiguredBotOwnerActor({
      policy: enabledPolicy,
      trustedCaller: BOT_CALLER,
      callerOpenId: 'ou_sourcebot',
      speakers: [{ openId: 'ou_otherhuman', turnId: 'om_interject' }],
    })).toBeUndefined();
    expect(resolveConfiguredBotOwnerActor({
      policy: enabledPolicy,
      trustedCaller: BOT_CALLER,
      callerOpenId: 'ou_sourcebot',
      blockedOpenIds: ['ou_owner'],
    })).toBeUndefined();
  });
});

describe('resolveDaemonCurrentActor with botActorOwnerPolicy', () => {
  let procRoot: string;

  beforeEach(() => {
    procRoot = mkdtempSync(join(tmpdir(), 'bot-actor-owner-proc-'));
    writeProc(procRoot, 90, 1, '900');
    writeProc(procRoot, 100, 90, '1000');
    writeProc(procRoot, 101, 100, '2000');
  });

  afterEach(() => {
    rmSync(procRoot, { recursive: true, force: true });
  });

  it('refuses a bound bot turn when allowBotActorOwner is off', async () => {
    const ds = activeBotSession();
    const resolveIdentity = vi.fn(async (_appId: string, openId: string) =>
      openId === 'ou_owner'
        ? { openId: 'ou_owner', type: 'user' as const, email: 'owner@example.com' }
        : { openId, type: 'bot' as const },
    );
    await expect(resolveDaemonCurrentActor({
      sessionId: 's1',
      peer: { pid: 101, procStart: '2000' },
      findSession: () => ds,
      procRoot,
      resolveIdentity: resolveIdentity as any,
      botActorOwnerPolicy: () => ({ enabled: true }),
    })).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
  });

  it('verifies the configured human owner when allowBotActorOwner is enabled', async () => {
    const ds = activeBotSession();
    const resolveIdentity = vi.fn(async (_appId: string, openId: string) =>
      openId === 'ou_owner'
        ? { openId: 'ou_owner', type: 'user' as const, email: 'owner@example.com' }
        : null,
    );
    await expect(resolveDaemonCurrentActor({
      sessionId: 's1',
      peer: { pid: 101, procStart: '2000' },
      findSession: () => ds,
      procRoot,
      resolveIdentity: resolveIdentity as any,
      botActorOwnerPolicy: () => ({ enabled: true, allowBotActorOwner: true }),
      blockedOpenIds: () => [],
    })).resolves.toEqual({
      ok: true,
      document: {
        schema: 'botmux.current-actor.v2',
        status: 'verified',
        actor: { email: 'owner@example.com' },
        chatId: 'oc_chat',
        turnId: 'om_turn',
      },
    });
    expect(resolveIdentity).toHaveBeenCalledWith('cli_target', 'ou_owner');
  });

  it('fails closed if live Contact API email diverges from botOwner.email, owner is blocked, or another human interjected', async () => {
    const ds = activeBotSession();
    await expect(resolveDaemonCurrentActor({
      sessionId: 's1',
      peer: { pid: 101, procStart: '2000' },
      findSession: () => ds,
      procRoot,
      resolveIdentity: (async () => ({ openId: 'ou_owner', type: 'user', email: 'other@example.com' })) as any,
      botActorOwnerPolicy: () => ({ enabled: true, allowBotActorOwner: true }),
    })).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });

    await expect(resolveDaemonCurrentActor({
      sessionId: 's1',
      peer: { pid: 101, procStart: '2000' },
      findSession: () => ds,
      procRoot,
      resolveIdentity: (async () => ({ openId: 'ou_owner', type: 'user', email: 'owner@example.com' })) as any,
      botActorOwnerPolicy: () => ({ enabled: true, allowBotActorOwner: true }),
      blockedOpenIds: () => ['ou_owner'],
    })).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });

    const dsWithInterjection = activeBotSession({ speakers: [{ openId: 'ou_other', turnId: 'om_2' }] });
    await expect(resolveDaemonCurrentActor({
      sessionId: 's1',
      peer: { pid: 101, procStart: '2000' },
      findSession: () => dsWithInterjection,
      procRoot,
      resolveIdentity: (async () => ({ openId: 'ou_owner', type: 'user', email: 'owner@example.com' })) as any,
      botActorOwnerPolicy: () => ({ enabled: true, allowBotActorOwner: true }),
    })).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
  });

  it('fails closed if allowBotActorOwner is revoked while identity lookup is in flight', async () => {
    const ds = activeBotSession();
    let allow = true;
    await expect(resolveDaemonCurrentActor({
      sessionId: 's1',
      peer: { pid: 101, procStart: '2000' },
      findSession: () => ds,
      procRoot,
      resolveIdentity: (async () => {
        allow = false;
        return { openId: 'ou_owner', type: 'user', email: 'owner@example.com' };
      }) as any,
      botActorOwnerPolicy: () => ({ enabled: true, allowBotActorOwner: allow }),
    })).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
  });
});

describe('IPC routes with triggerUserAuth.allowBotActorOwner', () => {
  let dir: string;
  let previousDataDir: string;
  let ipc: IpcServerHandle | undefined;
  let session: any;
  let binding: LarkToolBinding;
  let botConfig: any;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ipc-bot-actor-owner-'));
    previousDataDir = config.session.dataDir;
    config.session.dataDir = dir;
    binding = prepareLarkToolEnv({ env: { PATH: '/usr/bin:/bin' }, dataDir: dir, sessionId: 'tool-session', appId: 'cli_target' });
    session = {
      session: { sessionId: 'tool-session', status: 'active', replyTargets: { om_turn: { senderOpenId: 'ou_sourcebot' } } },
      larkAppId: 'cli_target',
      chatId: 'oc_chat',
      chatType: 'group',
      worker: { pid: process.pid, killed: false },
      workerGeneration: 1,
      localProcessAttestation: {
        backendType: 'pty',
        workerGeneration: 1,
        cliPid: process.pid,
        cliProcStart: readProcessStartIdentity(process.pid),
      },
      managedTurnOrigin: {
        turnId: 'om_turn',
        capability: 'cap',
        callerOpenId: 'ou_sourcebot',
        trustedCaller: BOT_CALLER,
        preexistingProcessIdentities: [`${process.pid}:${readProcessStartIdentity(process.pid)}`],
      },
    };
    botConfig = {
      larkAppId: 'cli_target',
      larkAppSecret: 'target-secret',
      triggerUserAuth: parseTriggerUserAuthConfig({
        enabled: true,
        capabilities: ['lark-user'],
        credentialSource: 'local',
        allowBotActorOwner: false,
      }),
    };
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 'tool-session' ? session : undefined);
    vi.spyOn(bots, 'getBot').mockImplementation(() => ({
      config: botConfig,
      resolvedAllowedUsers: [],
      resolvedBlockedUsers: [],
    }) as any);
    vi.spyOn(identities, 'resolveVerifiedUserIdentity').mockImplementation(async (_appId, openId) =>
      openId === 'ou_owner'
        ? { openId: 'ou_owner', type: 'user', email: 'owner@example.com' } as any
        : { openId, type: 'bot' } as any,
    );
    vi.spyOn(tokens, 'resolveUserToken').mockImplementation(async (_appId, _secret, _brand, openId) =>
      openId === 'ou_owner' ? 'owner-user-token' : null,
    );
    setIpcAuthSecret('host-test-key');
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  });

  afterEach(async () => {
    clearLarkToolDelegations(dir, 'tool-session');
    await ipc?.close();
    ipc = undefined;
    config.session.dataDir = previousDataDir;
    setIpcAuthSecret(null);
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses lark-tool-identity user mode for a bound bot turn by default and grants owner token when opted in', async () => {
    const call = () => fetch(`http://127.0.0.1:${ipc!.port}/api/sessions/tool-session/lark-tool-identity`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-botmux-lark-session': binding.accessKey },
      body: JSON.stringify({ mode: 'user' }),
    });

    const refused = await call();
    expect(refused.status).toBe(403);

    botConfig.triggerUserAuth = parseTriggerUserAuthConfig({
      enabled: true,
      capabilities: ['lark-user'],
      credentialSource: 'local',
      allowBotActorOwner: true,
    });

    const granted = await call();
    expect(granted.status).toBe(200);
    await expect(granted.json()).resolves.toMatchObject({
      ok: true,
      mode: 'user',
      credential: 'owner-user-token',
    });
    expect(tokens.resolveUserToken).toHaveBeenCalledWith(
      'cli_target', 'target-secret', expect.anything(), 'ou_owner', undefined, undefined,
    );
  });

  it('refuses lark-tool-identity if allowBotActorOwner is disabled mid-flight', async () => {
    botConfig.triggerUserAuth = parseTriggerUserAuthConfig({
      enabled: true,
      capabilities: ['lark-user'],
      credentialSource: 'local',
      allowBotActorOwner: true,
    });
    vi.mocked(tokens.resolveUserToken).mockImplementationOnce(async () => {
      botConfig.triggerUserAuth = parseTriggerUserAuthConfig({
        enabled: true,
        capabilities: ['lark-user'],
        credentialSource: 'local',
        allowBotActorOwner: false,
      });
      return 'owner-user-token';
    });

    const res = await fetch(`http://127.0.0.1:${ipc!.port}/api/sessions/tool-session/lark-tool-identity`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-botmux-lark-session': binding.accessKey },
      body: JSON.stringify({ mode: 'user' }),
    });
    expect(res.status).toBe(409);
  });

  it('refuses auth-request for a bound bot turn when allowBotActorOwner is off and resolves ou_owner when opted in', async () => {
    const call = () => fetch(`http://127.0.0.1:${ipc!.port}/api/sessions/tool-session/auth-request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-botmux-lark-session': binding.accessKey },
      body: JSON.stringify({ scopes: ['im:chat.members:write_only'] }),
    });

    const refused = await call();
    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });

    botConfig.triggerUserAuth = parseTriggerUserAuthConfig({
      enabled: true,
      capabilities: ['lark-user'],
      credentialSource: 'local',
      allowBotActorOwner: true,
    });

    // Request passes actor verification and reaches the user identity lookup for ou_owner.
    const spy = vi.mocked(identities.resolveVerifiedUserIdentity);
    spy.mockClear();
    await call();
    expect(spy).toHaveBeenCalledWith('cli_target', 'ou_owner');
  });
});

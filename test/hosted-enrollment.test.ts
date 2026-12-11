import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  exchangeHostedEnrollmentCode,
  HostedEnrollmentService,
  requestHostedMachineClaim,
  type HostedBotEnrollmentRequest,
} from '../src/im/lark/hosted/hosted-enrollment.js';
import type { PlatformBinding } from '../src/platform/binding.js';

const PLATFORM_URL = 'https://platform.example.com';
const APP_ID = 'cli_enrollment';
const binding: PlatformBinding = {
  platformUrl: PLATFORM_URL,
  machineId: 'machine_enrollment',
  machineToken: 'machine-token-canary',
  name: 'test-machine',
};

function request(patch: Partial<HostedBotEnrollmentRequest> = {}): HostedBotEnrollmentRequest {
  return {
    platformUrl: PLATFORM_URL,
    hostedBotId: 'hb_enrollment',
    appId: APP_ID,
    brand: 'feishu',
    enrollmentCode: 'one-time-code-canary',
    generation: 7,
    incarnation: 3,
    mode: 'ws',
    authMode: 'client_assertion',
    ...patch,
  };
}

describe('hosted enrollment service', () => {
  let root: string;
  let botsJsonPath: string;
  let credentialRef: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'botmux-hosted-enrollment-'));
    botsJsonPath = join(root, 'bots.json');
    credentialRef = join(root, 'hosted-creds', `${APP_ID}.json`);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function service(overrides: {
    exchange?: (request: HostedBotEnrollmentRequest) => Promise<{ hbt: string }>;
    isRunning?: boolean;
    stopBot?: ReturnType<typeof vi.fn>;
    startBot?: ReturnType<typeof vi.fn>;
  } = {}) {
    const stopBot = overrides.stopBot ?? vi.fn(async () => ({ ok: true }));
    const startBot = overrides.startBot ?? vi.fn(async () => ({ ok: true }));
    const instance = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: url => url === PLATFORM_URL ? binding : null,
      exchange: async (_binding, enrollmentRequest) => overrides.exchange
        ? overrides.exchange(enrollmentRequest)
        : { hbt: 'hbt-runtime-canary' },
      runConfigMutation: async mutation => mutation(),
      isRunning: () => overrides.isRunning ?? true,
      stopBot,
      startBot,
    });
    return { instance, stopBot, startBot };
  }

  it('atomically writes only runtime credentials and preserves existing owner/CLI/model settings', async () => {
    const previous = {
      larkAppId: APP_ID,
      larkAppSecret: 'old-direct-secret-canary',
      clientAssertion: { tsp: { psm: 'old.psm' } },
      cliId: 'codex',
      model: 'gpt-test',
      workingDir: '/work/project',
      allowedUsers: ['owner@example.com'],
      showInTeam: false,
    };
    writeFileSync(botsJsonPath, `${JSON.stringify([previous])}\n`, { mode: 0o600 });
    const { instance, stopBot, startBot } = service();

    await expect(instance.apply(request())).resolves.toEqual({
      ok: true, appId: APP_ID, hostedBotId: 'hb_enrollment', transportMode: 'hosted', restarted: true,
    });
    const rows = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      larkAppId: APP_ID,
      cliId: 'codex', model: 'gpt-test', workingDir: '/work/project',
      allowedUsers: ['owner@example.com'], showInTeam: false,
      larkTransport: {
        mode: 'hosted', platformUrl: PLATFORM_URL, hostedBotId: 'hb_enrollment', credentialRef,
      },
    });
    expect(rows[0]).not.toHaveProperty('larkAppSecret');
    expect(rows[0]).not.toHaveProperty('clientAssertion');
    expect(JSON.stringify(rows)).not.toContain('one-time-code-canary');
    expect(JSON.stringify(rows)).not.toContain('hbt-runtime-canary');
    expect(lstatSync(credentialRef).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(root, 'hosted-creds')).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(credentialRef, 'utf8'))).toEqual({
      hbt: 'hbt-runtime-canary', hostedBotId: 'hb_enrollment', generation: 7, incarnation: 3,
    });
    expect(stopBot).toHaveBeenCalledWith(APP_ID);
    expect(startBot).toHaveBeenCalledWith(APP_ID);
  });

  it('creates a new bot only with a confirmed owner and honors activationPending', async () => {
    const { instance, stopBot, startBot } = service({ isRunning: false });
    const result = await instance.apply(request(), {
      createBot: {
        larkAppId: APP_ID,
        larkAppSecret: '',
        allowedUsers: ['owner@example.com'],
        cliId: 'claude-code',
        workingDir: '~',
        activationPending: true,
      },
    });
    expect(result.restarted).toBe(false);
    expect(stopBot).not.toHaveBeenCalled();
    expect(startBot).not.toHaveBeenCalled();
    const rows = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    expect(rows[0]).toMatchObject({
      allowedUsers: ['owner@example.com'], activationPending: true,
      larkTransport: { mode: 'hosted', hostedBotId: 'hb_enrollment' },
    });
    expect(rows[0]).not.toHaveProperty('larkAppSecret');
  });

  it('fails closed for an unbound platform and for an ownerless new bot without leaving files', async () => {
    const unbound = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: () => null,
      exchange: vi.fn(async () => ({ hbt: 'must-not-be-written' })),
      isRunning: () => false,
      stopBot: vi.fn(), startBot: vi.fn(),
    });
    await expect(unbound.apply(request())).rejects.toMatchObject({ code: 'platform_not_bound' });
    expect(existsSync(credentialRef)).toBe(false);

    const { instance } = service();
    await expect(instance.apply(request(), {
      createBot: { larkAppId: APP_ID, cliId: 'claude-code', allowedUsers: [] },
    })).rejects.toMatchObject({ code: 'bot_owner_required' });
    expect(existsSync(credentialRef)).toBe(false);
    expect(existsSync(botsJsonPath)).toBe(false);
  });

  it('rejects an unverifiable ou_ owner for a new client_assertion bot and removes the staged credential', async () => {
    const { instance } = service();
    await expect(instance.apply(request(), {
      createBot: {
        larkAppId: APP_ID,
        cliId: 'claude-code',
        allowedUsers: ['ou_cross_app_from_another_application'],
      },
    })).rejects.toMatchObject({ code: 'bot_owner_required' });
    // The credential is staged before the bots.json mutation; the failed commit
    // must roll it back so a retry does not inherit a half-applied enrollment.
    expect(existsSync(credentialRef)).toBe(false);
    expect(existsSync(botsJsonPath)).toBe(false);
  });

  it('reconciles an identical retry without consuming the one-time code again', async () => {
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: APP_ID, larkAppSecret: 'old-secret', cliId: 'claude-code',
      workingDir: '~', allowedUsers: ['owner@example.com'],
    }]), { mode: 0o600 });
    const exchange = vi.fn(async () => ({ hbt: 'hbt-runtime-canary' }));
    const { instance } = service({ exchange, isRunning: false });
    await instance.apply(request());
    const committed = readFileSync(botsJsonPath, 'utf8');
    await expect(instance.apply(request())).resolves.toMatchObject({ ok: true, transportMode: 'hosted' });
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(committed);
  });

  it('does not cycle a healthy running bot on an identical redelivery', async () => {
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: APP_ID, larkAppSecret: 'old-secret', cliId: 'claude-code',
      workingDir: '~', allowedUsers: ['owner@example.com'],
    }]), { mode: 0o600 });
    const exchange = vi.fn(async () => ({ hbt: 'hbt-runtime-canary' }));
    const stopBot = vi.fn(async () => ({ ok: true }));
    const startBot = vi.fn(async () => ({ ok: true }));
    const { instance } = service({ exchange, isRunning: true, stopBot, startBot });
    await instance.apply(request());
    await expect(instance.apply(request())).resolves.toMatchObject({
      ok: true, transportMode: 'hosted', restarted: false,
    });
    // The first apply cycles the bot once; the platform's lost-response retry
    // must not stop/start it a second time.
    expect(stopBot).toHaveBeenCalledTimes(1);
    expect(startBot).toHaveBeenCalledTimes(1);
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it('starts a stopped bot on an identical redelivery without stopping it', async () => {
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: APP_ID, cliId: 'claude-code', workingDir: '~', allowedUsers: ['owner@example.com'],
    }]), { mode: 0o600 });
    const { instance, stopBot, startBot } = service({ isRunning: false });
    await instance.apply(request());
    await instance.apply(request());
    expect(stopBot).not.toHaveBeenCalled();
    expect(startBot).toHaveBeenCalledTimes(2);
  });

  it('preserves the cooperative-cancel identity when cancel lands in the coordinator pre-commit wait', async () => {
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: APP_ID, cliId: 'claude-code', workingDir: '~', allowedUsers: ['owner@example.com'],
    }]), { mode: 0o600 });
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => { releaseGate = resolve; });
    const cancellation = Object.assign(new Error('已取消本次添加'), { name: 'OnboardingCancelledError' });
    let cancelled = false;
    const instance = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: url => url === PLATFORM_URL ? binding : null,
      exchange: async () => ({ hbt: 'hbt-runtime-canary' }),
      runConfigMutation: async mutation => { await gate; return mutation(); },
      isRunning: () => false,
      stopBot: vi.fn(async () => ({ ok: true })),
      startBot: vi.fn(async () => ({ ok: true })),
    });
    const applying = instance.apply(request(), {
      beforeCommit: () => { if (cancelled) throw cancellation; },
    });
    await new Promise(resolve => setTimeout(resolve, 5));
    cancelled = true;
    releaseGate();
    // The staged credential must be cleaned, but the original cancel error must
    // survive (not be rebranded config_write_failed / 500).
    await expect(applying).rejects.toBe(cancellation);
    expect(existsSync(credentialRef)).toBe(false);
    // The updater never ran, so the original direct row is untouched.
    const rows = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    expect(rows).toHaveLength(1);
    expect(rows[0].larkAppId).toBe(APP_ID);
    expect(rows[0].larkTransport).toBeUndefined();
  });

  it('does not treat an explicit undefined record key as drift after a lost coordinator ACK', async () => {
    let releaseAck!: () => void;
    const ack = new Promise<void>(resolve => { releaseAck = resolve; });
    const startBot = vi.fn(async () => ({ ok: true }));
    const instance = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: url => url === PLATFORM_URL ? binding : null,
      exchange: async () => ({ hbt: 'hbt-runtime-canary' }),
      // Commit really happens, then the durable coordinator rejects the ACK.
      runConfigMutation: async mutation => { await mutation(); await ack; throw new Error('ack lost'); },
      isRunning: () => false,
      stopBot: vi.fn(async () => ({ ok: true })),
      startBot,
    });
    const applying = instance.apply(request(), {
      createBot: {
        larkAppId: APP_ID,
        cliId: 'claude-code',
        workingDir: '~',
        allowedUsers: ['owner@example.com'],
        // Own key with undefined value is dropped by JSON persistence but is a
        // real own property on the in-memory record.
        optionalUnset: undefined,
      },
    });
    for (let i = 0; i < 100; i += 1) {
      if (existsSync(botsJsonPath)) break;
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    releaseAck();
    // The committed row must be recognized as ours and the apply proceed to
    // lifecycle instead of rolling the credential away as "drift".
    await expect(applying).resolves.toMatchObject({ ok: true, transportMode: 'hosted' });
    expect(startBot).toHaveBeenCalledWith(APP_ID);
    expect(existsSync(credentialRef)).toBe(true);
    const row = JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0];
    expect(row.larkTransport.mode).toBe('hosted');
  });

  it('reports rollback_failed when config commit fails and the previous credential cannot be restored', async () => {
    mkdirSync(join(root, 'hosted-creds'), { mode: 0o700 });
    writeFileSync(credentialRef, JSON.stringify({
      hbt: 'hbt-old', hostedBotId: 'hb_enrollment', generation: 1, incarnation: 1,
    }), { mode: 0o600 });
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: APP_ID, cliId: 'claude-code', workingDir: '~', allowedUsers: ['owner@example.com'],
      larkTransport: { mode: 'hosted', platformUrl: PLATFORM_URL, hostedBotId: 'hb_enrollment', credentialRef },
    }]), { mode: 0o600 });
    const instance = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: () => binding,
      exchange: async () => ({ hbt: 'hbt-new-canary' }),
      runConfigMutation: async () => {
        // Real filesystem failure after the new credential rename: the original
        // parent is moved away and replaced by a non-directory, so restore fails.
        renameSync(join(root, 'hosted-creds'), join(root, 'hosted-creds.moved'));
        writeFileSync(join(root, 'hosted-creds'), 'not-a-directory');
        throw new Error('simulated coordinator failure');
      },
      isRunning: () => true,
      stopBot: vi.fn(async () => ({ ok: true })),
      startBot: vi.fn(async () => ({ ok: true })),
    });
    let thrown: unknown;
    await instance.apply(request({ generation: 2 })).catch(error => { thrown = error; });
    expect(thrown).toMatchObject({ code: 'rollback_failed' });
    expect(JSON.stringify(thrown)).not.toContain('hbt-new-canary');
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0].larkTransport.hostedBotId).toBe('hb_enrollment');
  });

  it('rolls back bots.json and the new credential when lifecycle startup fails', async () => {
    const previous = [{
      larkAppId: APP_ID, larkAppSecret: 'rollback-secret', cliId: 'claude-code',
      workingDir: '~', allowedUsers: ['owner@example.com'],
    }];
    writeFileSync(botsJsonPath, JSON.stringify(previous), { mode: 0o600 });
    const startBot = vi.fn()
      .mockResolvedValueOnce({ ok: false, message: 'private startup detail' })
      .mockResolvedValueOnce({ ok: true });
    const { instance } = service({ startBot });
    let thrown: unknown;
    await instance.apply(request()).catch(error => { thrown = error; });
    expect(thrown).toMatchObject({ code: 'lifecycle_failed' });
    expect(String(thrown)).not.toContain('one-time-code-canary');
    expect(String(thrown)).not.toContain('hbt-runtime-canary');
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))).toEqual(previous);
    expect(existsSync(credentialRef)).toBe(false);
    expect(startBot).toHaveBeenCalledTimes(2);
  });

  it('refuses a symlink credential target without modifying its destination', async () => {
    const destination = join(root, 'destination.json');
    writeFileSync(destination, 'do-not-overwrite', { mode: 0o600 });
    const directory = join(root, 'hosted-creds');
    mkdirSync(directory, { mode: 0o700 });
    symlinkSync(destination, credentialRef);
    const { instance } = service();
    await expect(instance.apply(request())).rejects.toMatchObject({ code: 'credential_write_failed' });
    expect(readFileSync(destination, 'utf8')).toBe('do-not-overwrite');
    expect(existsSync(botsJsonPath)).toBe(false);
  });
});

describe('hosted enrollment platform clients', () => {
  it('exchanges the one-time code and parses the platform credential contract', async () => {
    const post = vi.fn(async () => ({ status: 200, json: { data: {
      id: 'credential-id',
      credential: 'hbt-from-platform',
      hostedBotId: 'hb_enrollment',
      machineId: binding.machineId,
      appId: APP_ID,
      issuedAtGeneration: 7,
      incarnation: 3,
      purposes: ['ws'],
      expiresAt: '2026-12-11T13:00:00Z',
    } } }));
    await expect(exchangeHostedEnrollmentCode(binding, 'code-123', { post })).resolves.toEqual({
      hbt: 'hbt-from-platform', id: 'credential-id', hostedBotId: 'hb_enrollment',
      machineId: binding.machineId, appId: APP_ID, generation: 7, incarnation: 3,
    });
    expect(post).toHaveBeenCalledWith(
      `${PLATFORM_URL}/v1/hosted-bot/enroll`,
      { code: 'code-123' },
      expect.objectContaining({ headers: { authorization: 'Bearer machine-token-canary' }, freshConnection: true }),
    );
  });

  it('preserves actionable platform errors without reflecting code, token, or credential', async () => {
    const post = vi.fn(async () => ({ status: 200, json: {
      code: 'hosted_edge_disabled', debug: 'one-time-code-canary hbt-canary machine-token-canary',
    } }));
    let thrown: unknown;
    await exchangeHostedEnrollmentCode(binding, 'one-time-code-canary', { post }).catch(error => { thrown = error; });
    expect(thrown).toMatchObject({ code: 'hosted_edge_disabled' });
    expect(JSON.stringify(thrown)).not.toContain('one-time-code-canary');
    expect(JSON.stringify(thrown)).not.toContain('hbt-canary');
    expect(JSON.stringify(thrown)).not.toContain('machine-token-canary');
  });

  it('creates a same-origin SSO handoff without sending appSecret', async () => {
    const handoffPath = `/hosted-bots?machineId=${binding.machineId}&appId=${APP_ID}&claimId=hocl_test&brand=feishu&source=dashboard`;
    const post = vi.fn(async () => ({ status: 200, json: {
      claimId: 'hocl_test', appId: APP_ID, machineId: binding.machineId,
      expiresAt: '2026-12-11T13:00:00Z', platformUrl: PLATFORM_URL, handoffPath,
    } }));
    await expect(requestHostedMachineClaim(binding, APP_ID, { post })).resolves.toEqual({
      handoffUrl: `${PLATFORM_URL}${handoffPath}`,
      expiresAt: '2026-12-11T13:00:00Z',
    });
    expect(post).toHaveBeenCalledWith(
      `${PLATFORM_URL}/v1/hosted-bot/machine-claim`, { appId: APP_ID },
      expect.objectContaining({ headers: { authorization: 'Bearer machine-token-canary' } }),
    );
    expect(JSON.stringify(post.mock.calls[0])).not.toContain('appSecret');
  });

  it('rejects a cross-origin or mismatched handoff returned by the platform', async () => {
    const post = vi.fn(async () => ({ status: 200, json: {
      claimId: 'hocl_test', appId: APP_ID, machineId: binding.machineId,
      expiresAt: '2026-12-11T13:00:00Z', platformUrl: PLATFORM_URL,
      handoffPath: `https://attacker.example/steal?claimId=hocl_test&appId=${APP_ID}&machineId=${binding.machineId}&source=dashboard`,
    } }));
    await expect(requestHostedMachineClaim(binding, APP_ID, { post }))
      .rejects.toMatchObject({ code: 'invalid_enrollment_response' });
  });

  it('rejects duplicated handoff query parameters that could smuggle a conflicting value', async () => {
    const handoffPath = `/hosted-bots?machineId=${binding.machineId}&appId=${APP_ID}&claimId=hocl_test&brand=feishu&brand=lark&source=dashboard`;
    const post = vi.fn(async () => ({ status: 200, json: {
      claimId: 'hocl_test', appId: APP_ID, machineId: binding.machineId,
      expiresAt: '2026-12-11T13:00:00Z', platformUrl: PLATFORM_URL, handoffPath,
    } }));
    await expect(requestHostedMachineClaim(binding, APP_ID, { post }))
      .rejects.toMatchObject({ code: 'invalid_enrollment_response' });
  });

  it('rejects incomplete credential responses without leaking their contents', async () => {
    const post = vi.fn(async () => ({ status: 200, json: { credential: 'hbt-canary' } }));
    let thrown: unknown;
    await exchangeHostedEnrollmentCode(binding, 'one-time-code-canary', { post }).catch(error => { thrown = error; });
    expect(thrown).toMatchObject({ code: 'invalid_enrollment_response' });
    expect(JSON.stringify(thrown)).not.toContain('hbt-canary');
  });
});

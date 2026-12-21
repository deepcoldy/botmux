import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mutateBotsJsonAtomic } from '../src/setup/bots-store.js';
import {
  HostedEnrollmentService,
  type HostedBotRevertDirectRequest,
  type HostedEnrollmentServiceOptions,
} from '../src/im/lark/hosted/hosted-enrollment.js';
import type { PlatformBinding } from '../src/platform/binding.js';
import { cloneBotConfig } from '../src/setup/bot-config-editor.js';

const APP_ID = 'cli_revert';
const OTHER_APP_ID = 'cli_other';
const PLATFORM_URL = 'https://platform.example.com';
const SECRET = 'new-direct-secret-canary';
const binding: PlatformBinding = {
  platformUrl: PLATFORM_URL,
  machineId: 'machine_revert',
  machineToken: 'machine-token-canary',
  name: 'test-machine',
};

function request(patch: Partial<HostedBotRevertDirectRequest> = {}): HostedBotRevertDirectRequest {
  return { appId: APP_ID, appSecret: SECRET, ...patch };
}

describe('hosted revert-to-direct service', () => {
  let root: string;
  let botsJsonPath: string;
  let credentialRef: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'botmux-revert-direct-'));
    botsJsonPath = join(root, 'bots.json');
    credentialRef = join(root, 'hosted-creds', `${APP_ID}.json`);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function writeHosted(options: { brand?: 'feishu' | 'lark'; activationPending?: boolean } = {}) {
    mkdirSync(join(root, 'hosted-creds'), { mode: 0o700 });
    const hosted = {
      larkAppId: APP_ID,
      cliId: 'codex',
      workingDir: '/work/revert',
      allowedUsers: ['owner@example.com'],
      ...(options.brand ? { brand: options.brand } : {}),
      ...(options.brand === 'lark' ? { openApiBaseUrl: 'https://open.larksuite.com' } : {}),
      ...(options.activationPending ? { activationPending: true } : {}),
      larkTransport: {
        mode: 'hosted', platformUrl: PLATFORM_URL, hostedBotId: 'hb_revert', credentialRef,
      },
    };
    const other = {
      larkAppId: OTHER_APP_ID, larkAppSecret: 'other-secret', cliId: 'claude-code',
      workingDir: '/work/other', allowedUsers: ['other@example.com'],
    };
    writeFileSync(botsJsonPath, `${JSON.stringify([hosted, other])}\n`, { mode: 0o600 });
    writeFileSync(credentialRef, `${JSON.stringify({
      hbt: 'hbt-revert-canary', hostedBotId: 'hb_revert', generation: 4, incarnation: 2,
    })}\n`, { mode: 0o600 });
    return {
      hosted,
      other,
      credential: readFileSync(credentialRef, 'utf8'),
    };
  }

  function service(overrides: {
    validateDirectCredentials?: ReturnType<typeof vi.fn>;
    unbindPost?: ReturnType<typeof vi.fn>;
    exchange?: HostedEnrollmentServiceOptions['exchange'];
    readBinding?: (platformUrl: string) => PlatformBinding | null;
    log?: ReturnType<typeof vi.fn>;
    runConfigMutation?: <T>(mutation: () => Promise<T>) => Promise<T>;
    isRunning?: boolean | (() => boolean);
    stopBot?: ReturnType<typeof vi.fn>;
    startBot?: ReturnType<typeof vi.fn>;
  } = {}) {
    const validateDirectCredentials = overrides.validateDirectCredentials ?? vi.fn(async () => ({
      ok: true, tenantAccessToken: 'validated-token', tokenExpiresIn: 7200,
    }));
    const unbindPost = overrides.unbindPost ?? vi.fn(async () => ({ status: 204, json: {} }));
    const stopBot = overrides.stopBot ?? vi.fn(async () => ({ ok: true }));
    const startBot = overrides.startBot ?? vi.fn(async () => ({ ok: true, state: 'started', freshIncarnation: true }));
    const log = overrides.log ?? vi.fn();
    const instance = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: overrides.readBinding ?? (url => url === PLATFORM_URL ? binding : null),
      validateDirectCredentials,
      unbindPost,
      exchange: overrides.exchange,
      log,
      runConfigMutation: overrides.runConfigMutation ?? (async mutation => mutation()),
      isRunning: () => typeof overrides.isRunning === 'function'
        ? overrides.isRunning() : overrides.isRunning ?? true,
      stopBot,
      startBot,
    });
    return { instance, validateDirectCredentials, unbindPost, stopBot, startBot, log };
  }

  it('validates, unbinds, atomically writes a direct row, removes managed credentials and cycles only that bot', async () => {
    const fixture = writeHosted({ brand: 'lark' });
    const events: string[] = [];
    const validateDirectCredentials = vi.fn(async () => {
      events.push('validate');
      return { ok: true, tenantAccessToken: 'validated-token', tokenExpiresIn: 7200 };
    });
    const unbindPost = vi.fn(async () => { events.push('unbind'); return { status: 204, json: {} }; });
    const stopBot = vi.fn(async () => { events.push('stop'); return { ok: true }; });
    const startBot = vi.fn(async () => { events.push('start'); return { ok: true, state: 'started', freshIncarnation: true }; });
    const { instance } = service({ validateDirectCredentials, unbindPost, stopBot, startBot });

    await expect(instance.revertToDirect(request({ appSecret: `  ${SECRET}  ` }))).resolves.toEqual({
      ok: true, appId: APP_ID, transportMode: 'direct', restarted: true, platformUnbindConfirmed: true,
    });
    expect(events).toEqual(['validate', 'unbind', 'stop', 'start']);
    expect(validateDirectCredentials).toHaveBeenCalledWith(APP_ID, SECRET, 'lark', {
      openApiBaseUrl: 'https://open.larksuite.com', budgetMs: 10_000,
    });
    expect(unbindPost).toHaveBeenCalledWith(
      `${PLATFORM_URL}/v1/hosted-bot/machine-unbind`,
      { appId: APP_ID, hostedBotId: 'hb_revert', operationId: expect.any(String) },
      { headers: { authorization: 'Bearer machine-token-canary' }, timeoutMs: 10_000, freshConnection: true },
    );
    expect(stopBot).toHaveBeenCalledTimes(1);
    expect(stopBot).toHaveBeenCalledWith(APP_ID);
    expect(startBot).toHaveBeenCalledTimes(1);
    expect(startBot).toHaveBeenCalledWith(APP_ID, { requireFreshIncarnation: true });
    const rows = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    expect(rows[0]).toMatchObject({
      larkAppId: APP_ID, larkAppSecret: SECRET, brand: 'lark', cliId: 'codex', workingDir: '/work/revert',
    });
    expect(rows[0]).not.toHaveProperty('larkTransport');
    expect(rows[0]).not.toHaveProperty('clientAssertion');
    expect(rows[1]).toEqual(fixture.other);
    expect(existsSync(credentialRef)).toBe(false);
  });

  it('rejects an invalid secret without unbinding or changing either local file', async () => {
    writeHosted();
    const validateDirectCredentials = vi.fn(async () => ({
      ok: false, error: 'invalid_credentials', message: `upstream reflected ${SECRET}`,
    }));
    const { instance, unbindPost, stopBot, startBot, log } = service({ validateDirectCredentials });
    const before = readFileSync(botsJsonPath, 'utf8');
    const credentialBefore = readFileSync(credentialRef, 'utf8');

    const error = await instance.revertToDirect(request()).then(() => null, caught => caught);
    expect(error).toMatchObject({ code: 'revert_invalid_app_secret', statusCode: 400 });
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
    expect(unbindPost).not.toHaveBeenCalled();
    expect(stopBot).not.toHaveBeenCalled();
    expect(startBot).not.toHaveBeenCalled();
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(before);
    expect(readFileSync(credentialRef, 'utf8')).toBe(credentialBefore);
  });

  it('contains an unexpected validator exception instead of exposing its secret-bearing error', async () => {
    writeHosted();
    const before = readFileSync(botsJsonPath, 'utf8');
    const validateDirectCredentials = vi.fn(async () => { throw new Error(`validator reflected ${SECRET}`); });
    const { instance, unbindPost } = service({ validateDirectCredentials });
    const error = await instance.revertToDirect(request()).then(() => null, caught => caught);
    expect(error).toMatchObject({ code: 'revert_secret_validation_failed', statusCode: 502 });
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect(unbindPost).not.toHaveBeenCalled();
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(before);
    expect(existsSync(credentialRef)).toBe(true);
  });

  it.each([
    { name: '404', response: { status: 404, json: { error: 'hosted_bot_not_found' } } },
    { name: 'already released', response: { status: 409, json: { error: 'already_unbound' } } },
  ])('treats a platform $name response as an idempotent release', async ({ response }) => {
    writeHosted();
    const { instance, unbindPost } = service({ unbindPost: vi.fn(async () => response) });
    await expect(instance.revertToDirect(request())).resolves.toMatchObject({
      ok: true, transportMode: 'direct', platformUnbindConfirmed: true,
    });
    expect(unbindPost).toHaveBeenCalledTimes(1);
    expect(existsSync(credentialRef)).toBe(false);
  });

  it('accepts a 3xx release response under the platform handoff contract', async () => {
    writeHosted();
    const { instance } = service({ unbindPost: vi.fn(async () => ({ status: 307, json: {} })) });
    await expect(instance.revertToDirect(request())).resolves.toMatchObject({
      ok: true, transportMode: 'direct', platformUnbindConfirmed: true,
    });
    expect(existsSync(credentialRef)).toBe(false);
  });

  it('does not mistake an ambiguous binding mismatch for a confirmed platform release', async () => {
    writeHosted();
    const before = readFileSync(botsJsonPath, 'utf8');
    const { instance } = service({ unbindPost: vi.fn(async () => ({
      status: 403, json: { error: 'hosted_binding_mismatch' },
    })) });
    await expect(instance.revertToDirect(request())).rejects.toMatchObject({
      code: 'revert_platform_unbind_failed', statusCode: 502,
    });
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(before);
    expect(existsSync(credentialRef)).toBe(true);
  });

  it('fails closed when the platform is unreachable, then allows an explicit forceLocal retry with sanitized logs', async () => {
    writeHosted();
    const before = readFileSync(botsJsonPath, 'utf8');
    const credentialBefore = readFileSync(credentialRef, 'utf8');
    const unbindPost = vi.fn(async () => { throw new Error(`timeout reflected ${SECRET} machine-token-canary`); });
    const { instance, log } = service({ unbindPost });

    const error = await instance.revertToDirect(request()).then(() => null, caught => caught);
    expect(error).toMatchObject({ code: 'revert_platform_unbind_failed', statusCode: 502 });
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(before);
    expect(readFileSync(credentialRef, 'utf8')).toBe(credentialBefore);

    await expect(instance.revertToDirect(request({ forceLocal: true }))).resolves.toMatchObject({
      ok: true, transportMode: 'direct', platformUnbindConfirmed: false,
    });
    expect(unbindPost).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
    expect(JSON.stringify(log.mock.calls)).not.toContain('machine-token-canary');
    expect(existsSync(credentialRef)).toBe(false);
  });

  it('keeps a retryable direct pending row after release when startup fails, without restoring hosted state', async () => {
    writeHosted();
    const startBot = vi.fn()
      .mockResolvedValueOnce({ ok: false, message: `private ${SECRET}` })
      .mockResolvedValueOnce({ ok: true, state: 'started', freshIncarnation: true });
    const { instance, stopBot, unbindPost } = service({ startBot });

    const error = await instance.revertToDirect(request()).then(() => null, caught => caught);
    expect(error).toMatchObject({ code: 'cross_platform_handoff_incomplete', statusCode: 500 });
    expect(JSON.stringify(error)).not.toContain(SECRET);
    const pendingRow = JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0];
    expect(pendingRow).toMatchObject({
      larkAppId: APP_ID,
      larkAppSecret: SECRET,
      hostedRevertPending: {
        version: 1,
        platformUnbindConfirmed: true,
        source: { platformUrl: PLATFORM_URL, hostedBotId: 'hb_revert', credentialRef },
      },
    });
    expect(pendingRow).not.toHaveProperty('larkTransport');
    expect(existsSync(credentialRef)).toBe(false);
    expect(startBot).toHaveBeenCalledTimes(1);
    expect(stopBot).toHaveBeenCalledTimes(2);

    await expect(instance.revertToDirect(request())).resolves.toMatchObject({
      ok: true, transportMode: 'direct', restarted: true, platformUnbindConfirmed: true,
    });
    const recovered = JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0];
    expect(recovered).toMatchObject({ larkAppId: APP_ID, larkAppSecret: SECRET });
    expect(recovered).not.toHaveProperty('hostedRevertPending');
    expect(recovered).not.toHaveProperty('larkTransport');
    expect(unbindPost).toHaveBeenCalledTimes(1);
    expect(startBot).toHaveBeenCalledTimes(2);
    expect(existsSync(credentialRef)).toBe(false);
  });

  it('does not clone hosted revert recovery identity or unbind the source from the target', async () => {
    writeHosted();
    const startBot = vi.fn(async () => ({ ok: false, message: 'controlled startup failure' }));
    const initial = service({ startBot });
    await expect(initial.instance.revertToDirect(request())).rejects.toMatchObject({
      code: 'cross_platform_handoff_incomplete', statusCode: 500,
    });
    const pendingSource = JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0];
    expect(pendingSource).toMatchObject({
      hostedRevertPending: {
        platformUnbindConfirmed: true,
        source: { hostedBotId: 'hb_revert', platformUrl: PLATFORM_URL, credentialRef },
      },
    });

    const target = cloneBotConfig(pendingSource, {
      larkAppId: 'cli_clonetarget',
      larkAppSecret: 'target-secret',
      allowedUsers: ['target@example.com'],
    });
    expect(target).not.toHaveProperty('larkTransport');
    expect(target).not.toHaveProperty('hostedRevertPending');
    const rows = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    writeFileSync(botsJsonPath, JSON.stringify([...rows, target]));

    const retry = service({ unbindPost: vi.fn(async () => ({ status: 204, json: {} })) });
    await expect(retry.instance.revertToDirect(request({
      appId: 'cli_clonetarget', appSecret: 'target-secret',
    }))).rejects.toMatchObject({ code: 'bot_not_hosted', statusCode: 409 });
    expect(retry.unbindPost).not.toHaveBeenCalled();
    expect(retry.stopBot).not.toHaveBeenCalled();
    expect(retry.startBot).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).toEqual(pendingSource);
  });

  it('reconciles a lost ACK after the pending-cleanup rename without repeating lifecycle actions', async () => {
    writeHosted();
    let mutations = 0;
    const runConfigMutation = async <T>(mutation: () => Promise<T>): Promise<T> => {
      mutations += 1;
      const result = await mutation();
      if (mutations === 2) throw new Error('pending-cleanup ACK lost after rename');
      return result;
    };
    const { instance, stopBot, startBot, unbindPost } = service({ runConfigMutation });

    await expect(instance.revertToDirect(request())).resolves.toMatchObject({
      ok: true, transportMode: 'direct', platformUnbindConfirmed: true,
    });
    const row = JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0];
    expect(row).toMatchObject({ larkAppId: APP_ID, larkAppSecret: SECRET });
    expect(row).not.toHaveProperty('hostedRevertPending');
    expect(row).not.toHaveProperty('larkTransport');
    expect(existsSync(credentialRef)).toBe(false);
    expect(stopBot).toHaveBeenCalledTimes(1);
    expect(startBot).toHaveBeenCalledTimes(1);
    expect(unbindPost).toHaveBeenCalledTimes(1);
  });

  it('reconciles a lost direct-commit ACK with unrelated same-row drift and completes the switch', async () => {
    writeHosted();
    let mutations = 0;
    const runConfigMutation = async <T>(mutation: () => Promise<T>): Promise<T> => {
      mutations += 1;
      const result = await mutation();
      if (mutations === 1) {
        mutateBotsJsonAtomic(botsJsonPath, rows => {
          rows[0].showInTeam = false;
          return { bots: rows, result: undefined };
        });
        throw new Error('direct commit ACK lost after a concurrent edit');
      }
      return result;
    };
    const { instance, stopBot, startBot } = service({ runConfigMutation });

    await expect(instance.revertToDirect(request())).resolves.toMatchObject({
      ok: true, transportMode: 'direct', platformUnbindConfirmed: true,
    });
    const row = JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0];
    expect(row).toMatchObject({ larkAppSecret: SECRET, showInTeam: false });
    expect(row).not.toHaveProperty('larkTransport');
    expect(existsSync(credentialRef)).toBe(false);
    expect(stopBot).toHaveBeenCalledTimes(1);
    expect(startBot).toHaveBeenCalledTimes(1);
  });

  it('preserves concurrent same-row edits in direct pending and across its successful retry', async () => {
    const fixture = writeHosted();
    let mutations = 0;
    const runConfigMutation = async <T>(mutation: () => Promise<T>): Promise<T> => {
      mutations += 1;
      const result = await mutation();
      if (mutations === 1) {
        mutateBotsJsonAtomic(botsJsonPath, rows => {
          rows[0].showInTeam = false;
          return { bots: rows, result: undefined };
        });
        throw new Error('direct commit ACK lost after a concurrent edit');
      }
      return result;
    };
    const startBot = vi.fn()
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true, state: 'started', freshIncarnation: true });
    const { instance } = service({ runConfigMutation, startBot });

    const error = await instance.revertToDirect(request()).then(() => null, caught => caught);
    expect(error).toMatchObject({ code: 'cross_platform_handoff_incomplete', statusCode: 500 });
    const pendingRows = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    expect(pendingRows[0]).toMatchObject({
      larkAppId: APP_ID, larkAppSecret: SECRET, showInTeam: false,
      hostedRevertPending: { platformUnbindConfirmed: true },
    });
    expect(pendingRows[0]).not.toHaveProperty('larkTransport');
    expect(pendingRows[1]).toEqual(fixture.other);
    expect(existsSync(credentialRef)).toBe(false);
    expect(startBot).toHaveBeenCalledTimes(1);

    await expect(instance.revertToDirect(request())).resolves.toMatchObject({ ok: true, transportMode: 'direct' });
    const recoveredRows = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    expect(recoveredRows[0]).toMatchObject({ larkAppSecret: SECRET, showInTeam: false });
    expect(recoveredRows[0]).not.toHaveProperty('hostedRevertPending');
    expect(recoveredRows[1]).toEqual(fixture.other);
    expect(startBot).toHaveBeenCalledTimes(2);
  });

  it('rejects missing, direct and activation-pending rows before secret validation or remote release', async () => {
    const missing = service();
    await expect(missing.instance.revertToDirect(request())).rejects.toMatchObject({
      code: 'bot_not_found', statusCode: 404,
    });
    expect(missing.validateDirectCredentials).not.toHaveBeenCalled();

    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: APP_ID, larkAppSecret: 'old', cliId: 'codex', workingDir: '~', allowedUsers: ['owner@example.com'],
    }]), { mode: 0o600 });
    const direct = service();
    await expect(direct.instance.revertToDirect(request())).rejects.toMatchObject({
      code: 'bot_not_hosted', statusCode: 409,
    });
    expect(direct.validateDirectCredentials).not.toHaveBeenCalled();

    writeHosted({ activationPending: true });
    const activating = service();
    await expect(activating.instance.revertToDirect(request())).rejects.toMatchObject({
      code: 'enrollment_conflict', statusCode: 409,
    });
    expect(activating.validateDirectCredentials).not.toHaveBeenCalled();
    expect(activating.unbindPost).not.toHaveBeenCalled();
  });

  it('rejects a blank secret at the parser boundary before touching configuration', async () => {
    writeHosted();
    const before = readFileSync(botsJsonPath, 'utf8');
    const { instance, validateDirectCredentials } = service();
    let error: unknown;
    try { instance.revertToDirect(request({ appSecret: '   ' })); } catch (caught) { error = caught; }
    expect(error).toMatchObject({
      code: 'invalid_enrollment_request', statusCode: 400,
    });
    expect(validateDirectCredentials).not.toHaveBeenCalled();
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(before);
  });

  it('aborts inside the atomic commit when the hosted row changed during the unbind window', async () => {
    writeHosted();
    const otherPlatform = 'https://platform-other.example.com';
    const runConfigMutation = async <T>(mutation: () => Promise<T>): Promise<T> => {
      // Out-of-band writer commits a different platform binding after the
      // pre-release recheck but before our atomic callback reads the row.
      mutateBotsJsonAtomic(botsJsonPath, rows => {
        rows[0]!.larkTransport = {
          mode: 'hosted', platformUrl: otherPlatform, hostedBotId: 'hb_other', credentialRef,
        };
        return { bots: rows, result: undefined };
      });
      return mutation();
    };
    const { instance, unbindPost, startBot } = service({ runConfigMutation });

    const error = await instance.revertToDirect(request()).then(() => null, caught => caught);
    expect(error).toMatchObject({ code: 'enrollment_conflict', statusCode: 409 });
    // The concurrent platform binding must not be overwritten by the direct row.
    const row = JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0];
    expect(row.larkTransport.platformUrl).toBe(otherPlatform);
    expect(row).not.toHaveProperty('larkAppSecret');
    expect(existsSync(credentialRef)).toBe(true);
    expect(startBot).not.toHaveBeenCalled();
    expect(unbindPost).toHaveBeenCalledTimes(1);
  });

  it('aborts before unbinding when the managed credential file changed during validation', async () => {
    writeHosted();
    const validateDirectCredentials = vi.fn(async () => {
      writeFileSync(credentialRef, `${JSON.stringify({
        hbt: 'rotated-hbt-canary', hostedBotId: 'hb_revert', generation: 9, incarnation: 1,
      })}\n`, { mode: 0o600 });
      return { ok: true, tenantAccessToken: 'validated-token', tokenExpiresIn: 7200 };
    });
    const { instance, unbindPost } = service({ validateDirectCredentials });

    const error = await instance.revertToDirect(request()).then(() => null, caught => caught);
    expect(error).toMatchObject({ code: 'enrollment_conflict', statusCode: 409 });
    expect(unbindPost).not.toHaveBeenCalled();
    expect(readFileSync(credentialRef, 'utf8')).toContain('rotated-hbt-canary');
  });

  it('does not adopt an ACK-lost direct commit whose row now carries a different secret', async () => {
    writeHosted();
    let mutations = 0;
    const runConfigMutation = async <T>(mutation: () => Promise<T>): Promise<T> => {
      mutations += 1;
      const result = await mutation();
      if (mutations === 1) {
        // A concurrent operation finished the same appId with another secret.
        mutateBotsJsonAtomic(botsJsonPath, rows => {
          rows[0]!.larkAppSecret = 'concurrent-secret-canary';
          return { bots: rows, result: undefined };
        });
        throw new Error('direct commit ACK lost after a concurrent secret change');
      }
      return result;
    };
    const { instance, startBot } = service({ runConfigMutation });

    const error = await instance.revertToDirect(request()).then(() => null, caught => caught);
    expect(error).toMatchObject({ code: 'cross_platform_handoff_incomplete', statusCode: 500 });
    expect(startBot).not.toHaveBeenCalled();
    expect(existsSync(credentialRef)).toBe(true);
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0].larkAppSecret)
      .toBe('concurrent-secret-canary');
  });

  it.each([404, 410])('fails closed on a bare %i and continues only with explicit forceLocal', async status => {
    writeHosted();
    const before = readFileSync(botsJsonPath, 'utf8');
    const unbindPost = vi.fn(async () => ({ status, json: {} }));
    const { instance } = service({ unbindPost });

    await expect(instance.revertToDirect(request())).rejects.toMatchObject({
      code: 'revert_platform_unbind_failed', statusCode: 502,
    });
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(before);
    expect(existsSync(credentialRef)).toBe(true);

    await expect(instance.revertToDirect(request({ forceLocal: true }))).resolves.toMatchObject({
      ok: true, transportMode: 'direct', platformUnbindConfirmed: false,
    });
    const row = JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0];
    expect(row).not.toHaveProperty('hostedRevertPending');
    expect(row).not.toHaveProperty('larkTransport');
    expect(existsSync(credentialRef)).toBe(false);
    expect(unbindPost).toHaveBeenCalledTimes(2);
  });

  it('keeps an initially stopped bot in direct pending after startup failure and retries without hosted restart', async () => {
    writeHosted();
    const startBot = vi.fn()
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValue({ ok: true, state: 'started', freshIncarnation: true });
    const { instance, stopBot, unbindPost } = service({ isRunning: false, startBot });

    const error = await instance.revertToDirect(request()).then(() => null, caught => caught);
    expect(error).toMatchObject({ code: 'cross_platform_handoff_incomplete', statusCode: 500 });
    expect(startBot).toHaveBeenCalledTimes(1);
    expect(stopBot).toHaveBeenCalledTimes(2);
    expect(existsSync(credentialRef)).toBe(false);
    const pending = JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0];
    expect(pending).toMatchObject({ larkAppSecret: SECRET, hostedRevertPending: { platformUnbindConfirmed: true } });
    expect(pending).not.toHaveProperty('larkTransport');

    await expect(instance.revertToDirect(request())).resolves.toMatchObject({
      ok: true, transportMode: 'direct', restarted: false, platformUnbindConfirmed: true,
    });
    expect(startBot).toHaveBeenCalledTimes(2);
    expect(stopBot).toHaveBeenCalledTimes(3);
    expect(unbindPost).toHaveBeenCalledTimes(1);
    const recovered = JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0];
    expect(recovered).not.toHaveProperty('hostedRevertPending');
    expect(recovered).not.toHaveProperty('larkTransport');
  });

  it('rejects a brand/OpenAPI drift during validation before any remote release', async () => {
    writeHosted();
    const validateDirectCredentials = vi.fn(async () => {
      mutateBotsJsonAtomic(botsJsonPath, rows => {
        rows[0].brand = 'lark';
        rows[0].openApiBaseUrl = 'https://open.larksuite.com';
        return { bots: rows, result: undefined };
      });
      return { ok: true, tenantAccessToken: 'validated-token', tokenExpiresIn: 7200 };
    });
    const { instance, unbindPost, stopBot } = service({ validateDirectCredentials });

    await expect(instance.revertToDirect(request())).rejects.toMatchObject({
      code: 'enrollment_conflict', statusCode: 409,
    });
    expect(validateDirectCredentials.mock.calls[0]?.slice(2)).toEqual([
      'feishu', { openApiBaseUrl: undefined, budgetMs: 10_000 },
    ]);
    expect(unbindPost).not.toHaveBeenCalled();
    expect(stopBot).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).toMatchObject({
      brand: 'lark', openApiBaseUrl: 'https://open.larksuite.com',
    });
    expect(existsSync(credentialRef)).toBe(true);
  });

  it('persists direct pending for a brand/OpenAPI drift after release, but stops before revalidation', async () => {
    writeHosted();
    const unbindPost = vi.fn(async () => {
      mutateBotsJsonAtomic(botsJsonPath, rows => {
        rows[0].brand = 'lark';
        rows[0].openApiBaseUrl = 'https://open.larksuite.com';
        return { bots: rows, result: undefined };
      });
      return { status: 204, json: {} };
    });
    const { instance, startBot, stopBot, validateDirectCredentials } = service({ unbindPost });

    await expect(instance.revertToDirect(request())).rejects.toMatchObject({
      code: 'enrollment_conflict', statusCode: 409,
    });
    const row = JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0];
    expect(row).toMatchObject({
      brand: 'lark', openApiBaseUrl: 'https://open.larksuite.com',
      larkAppSecret: SECRET,
      hostedRevertPending: { platformUnbindConfirmed: true },
    });
    expect(row).not.toHaveProperty('larkTransport');
    expect(existsSync(credentialRef)).toBe(true);
    expect(startBot).not.toHaveBeenCalled();
    expect(stopBot).toHaveBeenCalledTimes(1);

    await expect(instance.revertToDirect(request())).resolves.toMatchObject({
      ok: true, transportMode: 'direct', platformUnbindConfirmed: true,
    });
    expect(validateDirectCredentials.mock.calls[1]?.slice(2)).toEqual([
      'lark', { openApiBaseUrl: 'https://open.larksuite.com', budgetMs: 10_000 },
    ]);
    expect(unbindPost).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).not.toHaveProperty('hostedRevertPending');
  });

  it('re-reads a bot started during validation and forces the direct daemon reload', async () => {
    writeHosted();
    let running = false;
    let loadedMode = 'stopped';
    const { instance, stopBot } = service({
      isRunning: () => running,
      validateDirectCredentials: vi.fn(async () => {
        running = true;
        loadedMode = 'hosted';
        return { ok: true, tenantAccessToken: 'validated-token', tokenExpiresIn: 7200 };
      }),
      stopBot: vi.fn(async () => {
        running = false;
        loadedMode = 'stopped';
        return { ok: true };
      }),
      startBot: vi.fn(async () => {
        if (running) return { ok: true, state: 'already-online' };
        running = true;
        const row = JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0];
        loadedMode = row.larkTransport?.mode ?? 'direct';
        return { ok: true, state: 'started', freshIncarnation: true };
      }),
    });

    const result = await instance.revertToDirect(request());
    expect(loadedMode).toBe('direct');
    expect(stopBot).toHaveBeenCalledTimes(1);
    expect(running).toBe(true);
    expect(result).toMatchObject({ ok: true, transportMode: 'direct', restarted: true });
  });

  it.each(['already-online', 'started'])('rejects a non-fresh %s response after the stop window and keeps direct pending stopped', async state => {
    writeHosted();
    let running = false;
    let loadedMode = 'stopped';
    let stopCalls = 0;
    const { instance, startBot } = service({
      isRunning: () => running,
      stopBot: vi.fn(async () => {
        stopCalls += 1;
        running = stopCalls === 1;
        loadedMode = stopCalls === 1 ? 'hosted' : 'stopped';
        return { ok: true };
      }),
      startBot: vi.fn(async () => {
        if (running) return { ok: true, state };
        running = true;
        loadedMode = 'direct';
        return { ok: true, state: 'started', freshIncarnation: true };
      }),
    });

    await expect(instance.revertToDirect(request())).rejects.toMatchObject({
      code: 'cross_platform_handoff_incomplete', statusCode: 500,
    });
    expect(startBot).toHaveBeenCalledTimes(1);
    expect(stopCalls).toBe(2);
    expect(running).toBe(false);
    expect(loadedMode).toBe('stopped');
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).toHaveProperty('hostedRevertPending');
  });

  it('preserves a same-transport re-enrollment completed during unbind instead of deleting its new credential', async () => {
    writeHosted();
    const reverter = service({
      unbindPost: vi.fn(async () => {
        // Non-cooperating writer: same visible transport, new credential fences.
        writeFileSync(credentialRef, `${JSON.stringify({
          hbt: 'hbt-new-before-commit', hostedBotId: 'hb_revert', generation: 9, incarnation: 4,
        })}\n`, { mode: 0o600 });
        return { status: 204, json: {} };
      }),
    });

    await expect(reverter.instance.revertToDirect(request())).rejects.toMatchObject({
      code: 'enrollment_conflict', statusCode: 409,
    });
    const row = JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0];
    expect(row).toMatchObject({ larkTransport: { mode: 'hosted', platformUrl: PLATFORM_URL } });
    expect(row).not.toHaveProperty('larkAppSecret');
    expect(JSON.parse(readFileSync(credentialRef, 'utf8'))).toMatchObject({
      hbt: 'hbt-new-before-commit', generation: 9, incarnation: 4,
    });
  });

  it('conditionally refuses deletion when re-enrollment lands after the direct commit', async () => {
    const fixture = writeHosted();
    let mutations = 0;
    const reverter = service({
      runConfigMutation: async mutation => {
        mutations += 1;
        const result = await mutation();
        if (mutations === 1) {
          mutateBotsJsonAtomic(botsJsonPath, rows => {
            rows[0] = { ...fixture.hosted };
            return { bots: rows, result: undefined };
          });
          writeFileSync(credentialRef, `${JSON.stringify({
            hbt: 'hbt-new-after-commit', hostedBotId: 'hb_revert', generation: 9, incarnation: 4,
          })}\n`, { mode: 0o600 });
        }
        return result;
      },
    });

    await expect(reverter.instance.revertToDirect(request())).rejects.toMatchObject({
      code: 'enrollment_conflict', statusCode: 409,
    });
    const row = JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0];
    expect(row).toMatchObject({ larkTransport: { mode: 'hosted', platformUrl: PLATFORM_URL } });
    expect(row).not.toHaveProperty('hostedRevertPending');
    expect(JSON.parse(readFileSync(credentialRef, 'utf8'))).toMatchObject({
      hbt: 'hbt-new-after-commit', generation: 9, incarnation: 4,
    });
  });

  it('never restores the old credential over a re-enrollment completed during direct startup failure', async () => {
    const fixture = writeHosted();
    const startBot = vi.fn(async () => {
      mutateBotsJsonAtomic(botsJsonPath, rows => {
        rows[0] = { ...fixture.hosted };
        return { bots: rows, result: undefined };
      });
      writeFileSync(credentialRef, `${JSON.stringify({
        hbt: 'hbt-new-during-start-failure', hostedBotId: 'hb_revert', generation: 9, incarnation: 4,
      })}\n`, { mode: 0o600 });
      return { ok: false };
    });
    const reverter = service({ startBot });

    await expect(reverter.instance.revertToDirect(request())).rejects.toMatchObject({
      code: 'cross_platform_handoff_incomplete', statusCode: 500,
    });
    expect(startBot).toHaveBeenCalledTimes(1);
    const row = JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0];
    expect(row).toMatchObject({ larkTransport: { mode: 'hosted', platformUrl: PLATFORM_URL } });
    expect(row).not.toHaveProperty('hostedRevertPending');
    expect(JSON.parse(readFileSync(credentialRef, 'utf8'))).toMatchObject({
      hbt: 'hbt-new-during-start-failure', generation: 9, incarnation: 4,
    });
  });

  it('retries a forceLocal pending handoff with the same operationId and upgrades its confirmation', async () => {
    writeHosted();
    const operationIds: string[] = [];
    let calls = 0;
    const unbindPost = vi.fn(async (_url: string, body: any) => {
      operationIds.push(body.operationId);
      calls += 1;
      if (calls === 1) throw new Error('controlled lost response');
      return { status: 204, json: {} };
    });
    const startBot = vi.fn()
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true, state: 'started', freshIncarnation: true });
    const { instance } = service({ isRunning: false, unbindPost, startBot });

    await expect(instance.revertToDirect(request({ forceLocal: true }))).rejects.toMatchObject({
      code: 'cross_platform_handoff_incomplete', statusCode: 500,
    });
    const pending = JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0];
    expect(pending.hostedRevertPending).toMatchObject({ platformUnbindConfirmed: false });

    await expect(instance.revertToDirect(request())).resolves.toMatchObject({
      ok: true, transportMode: 'direct', platformUnbindConfirmed: true,
    });
    expect(operationIds).toHaveLength(2);
    expect(operationIds[1]).toBe(operationIds[0]);
    const recovered = JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0];
    expect(recovered).not.toHaveProperty('hostedRevertPending');
    expect(existsSync(credentialRef)).toBe(false);
  });

  it('persists a credential-derived hostedBotId so a forceLocal pending retry can confirm release', async () => {
    writeHosted();
    mutateBotsJsonAtomic(botsJsonPath, rows => {
      delete rows[0].larkTransport.hostedBotId;
      return { bots: rows, result: undefined };
    });
    const operationIds: string[] = [];
    let calls = 0;
    const unbindPost = vi.fn(async (_url: string, body: any) => {
      operationIds.push(body.operationId);
      calls += 1;
      if (calls === 1) throw new Error('controlled lost response');
      return { status: 204, json: {} };
    });
    const startBot = vi.fn()
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true, state: 'started', freshIncarnation: true });
    const { instance } = service({ isRunning: false, unbindPost, startBot });

    await expect(instance.revertToDirect(request({ forceLocal: true }))).rejects.toMatchObject({
      code: 'cross_platform_handoff_incomplete', statusCode: 500,
    });
    const pending = JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0];
    expect(pending.hostedRevertPending.source.hostedBotId).toBe('hb_revert');
    expect(existsSync(credentialRef)).toBe(false);

    await expect(instance.revertToDirect(request())).resolves.toMatchObject({
      ok: true, transportMode: 'direct', platformUnbindConfirmed: true,
    });
    expect(unbindPost).toHaveBeenCalledTimes(2);
    expect(operationIds[1]).toBe(operationIds[0]);
  });

  it('serializes competing pending retries so a peer cannot stop the completed direct bot', async () => {
    writeHosted();
    const initial = service({
      isRunning: false,
      startBot: vi.fn(async () => ({ ok: false })),
    });
    await expect(initial.instance.revertToDirect(request())).rejects.toMatchObject({
      code: 'cross_platform_handoff_incomplete',
    });

    let running = false;
    const retryService = (startDelayMs: number) => service({
      isRunning: () => running,
      stopBot: vi.fn(async () => {
        running = false;
        return { ok: true };
      }),
      startBot: vi.fn(async () => {
        if (startDelayMs) await new Promise(resolve => setTimeout(resolve, startDelayMs));
        running = true;
        return { ok: true, state: 'started', freshIncarnation: true };
      }),
    });
    const first = retryService(0);
    const second = retryService(25);
    const results = await Promise.allSettled([
      first.instance.revertToDirect(request()),
      second.instance.revertToDirect(request()),
    ]);

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find(result => result.status === 'rejected');
    expect(rejected?.status).toBe('rejected');
    expect((rejected as PromiseRejectedResult).reason).toMatchObject({ code: 'bot_not_hosted' });
    expect(running).toBe(true);
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).not.toHaveProperty('hostedRevertPending');
  });

  it('keeps release identity on the captured legacy credential when a newer identity arrives', async () => {
    writeHosted();
    mutateBotsJsonAtomic(botsJsonPath, rows => {
      delete rows[0].larkTransport.hostedBotId;
      return { bots: rows, result: undefined };
    });
    const unbindPost = vi.fn(async () => ({ status: 204, json: {} }));
    const { instance } = service({
      readBinding: () => {
        writeFileSync(credentialRef, `${JSON.stringify({
          hbt: 'hbt-newer-identity', hostedBotId: 'hb_newer', generation: 99, incarnation: 1,
        })}\n`, { mode: 0o600 });
        return binding;
      },
      unbindPost,
    });

    await expect(instance.revertToDirect(request())).rejects.toMatchObject({
      code: 'enrollment_conflict', statusCode: 409,
    });
    expect(unbindPost.mock.calls[0]?.[1]).toMatchObject({ hostedBotId: 'hb_revert' });
    expect(JSON.parse(readFileSync(credentialRef, 'utf8'))).toMatchObject({
      hbt: 'hbt-newer-identity', hostedBotId: 'hb_newer', generation: 99,
    });
  });

  it('recovers a legacy post-release validation drift with the resolved hostedBotId', async () => {
    writeHosted();
    mutateBotsJsonAtomic(botsJsonPath, rows => {
      delete rows[0].larkTransport.hostedBotId;
      return { bots: rows, result: undefined };
    });
    const unbindPost = vi.fn(async () => {
      mutateBotsJsonAtomic(botsJsonPath, rows => {
        rows[0].brand = 'lark';
        rows[0].openApiBaseUrl = 'https://open.larksuite.com';
        return { bots: rows, result: undefined };
      });
      return { status: 204, json: {} };
    });
    const { instance, validateDirectCredentials } = service({ unbindPost });

    await expect(instance.revertToDirect(request())).rejects.toMatchObject({
      code: 'enrollment_conflict', statusCode: 409,
    });
    const pending = JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0];
    expect(pending).toMatchObject({
      brand: 'lark',
      hostedRevertPending: {
        platformUnbindConfirmed: true,
        source: { hostedBotId: 'hb_revert', platformUrl: PLATFORM_URL, credentialRef },
      },
    });
    expect(pending).not.toHaveProperty('larkTransport');

    await expect(instance.revertToDirect(request())).resolves.toMatchObject({ ok: true });
    expect(validateDirectCredentials.mock.calls[1]?.[2]).toBe('lark');
    expect(unbindPost).toHaveBeenCalledTimes(1);
  });

  it('hashes the selected custom credential into distinct operationIds across incarnations', async () => {
    const fixture = writeHosted();
    const customRef = join(root, 'custom-creds', 'hosted.json');
    mkdirSync(join(root, 'custom-creds'), { mode: 0o700 });
    writeFileSync(customRef, fixture.credential, { mode: 0o600 });
    rmSync(credentialRef);
    const customHosted = {
      ...fixture.hosted,
      larkTransport: { ...fixture.hosted.larkTransport, credentialRef: customRef },
    };
    mutateBotsJsonAtomic(botsJsonPath, rows => {
      rows[0] = customHosted;
      return { bots: rows, result: undefined };
    });
    const operationIds: string[] = [];
    const { instance } = service({
      unbindPost: vi.fn(async (_url: string, body: any) => {
        operationIds.push(body.operationId);
        return { status: 204, json: {} };
      }),
    });

    await expect(instance.revertToDirect(request())).resolves.toMatchObject({ ok: true });
    mutateBotsJsonAtomic(botsJsonPath, rows => {
      rows[0] = customHosted;
      return { bots: rows, result: undefined };
    });
    writeFileSync(customRef, `${JSON.stringify({
      hbt: 'hbt-custom-new', hostedBotId: 'hb_revert', generation: 10, incarnation: 5,
    })}\n`, { mode: 0o600 });
    await expect(instance.revertToDirect(request())).resolves.toMatchObject({ ok: true });

    expect(operationIds).toHaveLength(2);
    expect(operationIds[1]).not.toBe(operationIds[0]);
    expect(JSON.parse(readFileSync(customRef, 'utf8'))).toMatchObject({
      hbt: 'hbt-custom-new', generation: 10, incarnation: 5,
    });
  });
});

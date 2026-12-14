import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mutateBotsJsonAtomic } from '../src/setup/bots-store.js';
import {
  HostedEnrollmentService,
  type HostedBotRevertDirectRequest,
} from '../src/im/lark/hosted/hosted-enrollment.js';
import type { PlatformBinding } from '../src/platform/binding.js';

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
    readBinding?: (platformUrl: string) => PlatformBinding | null;
    log?: ReturnType<typeof vi.fn>;
    runConfigMutation?: <T>(mutation: () => Promise<T>) => Promise<T>;
    isRunning?: boolean;
    stopBot?: ReturnType<typeof vi.fn>;
    startBot?: ReturnType<typeof vi.fn>;
  } = {}) {
    const validateDirectCredentials = overrides.validateDirectCredentials ?? vi.fn(async () => ({
      ok: true, tenantAccessToken: 'validated-token', tokenExpiresIn: 7200,
    }));
    const unbindPost = overrides.unbindPost ?? vi.fn(async () => ({ status: 204, json: {} }));
    const stopBot = overrides.stopBot ?? vi.fn(async () => ({ ok: true }));
    const startBot = overrides.startBot ?? vi.fn(async () => ({ ok: true }));
    const log = overrides.log ?? vi.fn();
    const instance = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: overrides.readBinding ?? (url => url === PLATFORM_URL ? binding : null),
      validateDirectCredentials,
      unbindPost,
      log,
      runConfigMutation: overrides.runConfigMutation ?? (async mutation => mutation()),
      isRunning: () => overrides.isRunning ?? true,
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
    const startBot = vi.fn(async () => { events.push('start'); return { ok: true }; });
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
    expect(startBot).toHaveBeenCalledWith(APP_ID);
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

  it('restores the exact hosted row and credential and pulls the old bot back when direct startup fails', async () => {
    const fixture = writeHosted();
    const before = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    const startBot = vi.fn()
      .mockResolvedValueOnce({ ok: false, message: `private ${SECRET}` })
      .mockResolvedValueOnce({ ok: true });
    const { instance, stopBot } = service({ startBot });

    const error = await instance.revertToDirect(request()).then(() => null, caught => caught);
    expect(error).toMatchObject({ code: 'lifecycle_failed', statusCode: 500 });
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))).toEqual(before);
    expect(readFileSync(credentialRef, 'utf8')).toBe(fixture.credential);
    expect(stopBot).toHaveBeenCalledTimes(2);
    expect(startBot).toHaveBeenCalledTimes(2);
  });

  it('restores the credential independently when the hosted rollback commits but its ACK is lost', async () => {
    const fixture = writeHosted();
    const before = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    let mutations = 0;
    const runConfigMutation = async <T>(mutation: () => Promise<T>): Promise<T> => {
      mutations += 1;
      const result = await mutation();
      if (mutations === 2) throw new Error('rollback ACK lost after rename');
      return result;
    };
    const startBot = vi.fn()
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true });
    const { instance, stopBot } = service({ runConfigMutation, startBot });

    const error = await instance.revertToDirect(request()).then(() => null, caught => caught);
    expect(error).toMatchObject({ code: 'lifecycle_failed', statusCode: 500 });
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))).toEqual(before);
    expect(readFileSync(credentialRef, 'utf8')).toBe(fixture.credential);
    expect(lstatSync(credentialRef).mode & 0o777).toBe(0o600);
    expect(stopBot).toHaveBeenCalledTimes(2);
    expect(startBot).toHaveBeenCalledTimes(2);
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

  it('preserves concurrent same-row edits when the reconciled direct switch later rolls back', async () => {
    const fixture = writeHosted();
    const before = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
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
      .mockResolvedValueOnce({ ok: true });
    const { instance } = service({ runConfigMutation, startBot });

    const error = await instance.revertToDirect(request()).then(() => null, caught => caught);
    expect(error).toMatchObject({ code: 'lifecycle_failed', statusCode: 500 });
    const rows = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    expect(rows[0]).toEqual({ ...before[0], showInTeam: false });
    expect(rows[1]).toEqual(before[1]);
    expect(readFileSync(credentialRef, 'utf8')).toBe(fixture.credential);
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
    expect(error).toMatchObject({ code: 'config_write_failed' });
    expect(startBot).not.toHaveBeenCalled();
    expect(existsSync(credentialRef)).toBe(true);
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0].larkAppSecret)
      .toBe('concurrent-secret-canary');
  });

  it('treats a bare 404 without an error code as an already-released platform record', async () => {
    writeHosted();
    const { instance } = service({ unbindPost: vi.fn(async () => ({ status: 404, json: {} })) });
    await expect(instance.revertToDirect(request())).resolves.toMatchObject({
      ok: true, transportMode: 'direct', platformUnbindConfirmed: true,
    });
    expect(existsSync(credentialRef)).toBe(false);
  });

  it('does not start a previously stopped bot when the direct switch fails and rolls back', async () => {
    writeHosted();
    const startBot = vi.fn()
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValue({ ok: true });
    const { instance } = service({ isRunning: false, startBot });

    const error = await instance.revertToDirect(request()).then(() => null, caught => caught);
    expect(error).toMatchObject({ code: 'lifecycle_failed', statusCode: 500 });
    // Only the failed forward attempt; rollback must not pull a stopped bot back up.
    expect(startBot).toHaveBeenCalledTimes(1);
    expect(readFileSync(credentialRef, 'utf8')).toContain('hbt-revert-canary');
  });
});

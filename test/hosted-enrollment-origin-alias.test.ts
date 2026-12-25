import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HostedEnrollmentService,
  type HostedBotEnrollmentRequest,
} from '../src/im/lark/hosted/hosted-enrollment.js';
import type { PlatformBinding } from '../src/platform/binding.js';

const WEB = 'https://web.example.test';
const TUNNEL = 'https://tunnel.example.test';
const EVIL = 'https://evil.example.test';
const APP_ID = 'cli_dualorigin';
const MACHINE = 'machine-same-platform';

function binding(platformUrl: string, companionOrigins?: string[], machineId = MACHINE): PlatformBinding {
  return { platformUrl, machineId, machineToken: `token-${platformUrl}`, companionOrigins };
}

function enrollmentRequest(platformUrl = WEB): HostedBotEnrollmentRequest {
  return {
    platformUrl,
    hostedBotId: 'hb_next',
    appId: APP_ID,
    brand: 'feishu',
    enrollmentCode: 'one-time-code-canary',
    generation: 2,
    incarnation: 1,
    mode: 'ws',
    authMode: 'client_assertion',
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(next => { resolve = next; });
  return { promise, resolve };
}

describe('hosted enrollment same-platform origin aliases', () => {
  let root: string;
  let botsJsonPath: string;
  let credentialRef: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'botmux-origin-alias-'));
    botsJsonPath = join(root, 'bots.json');
    credentialRef = join(root, 'hosted-creds', `${APP_ID}.json`);
    mkdirSync(join(root, 'hosted-creds'), { mode: 0o700 });
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: APP_ID,
      cliId: 'claude-code',
      workingDir: '~',
      allowedUsers: ['owner@example.com'],
      larkTransport: {
        mode: 'hosted', platformUrl: TUNNEL, hostedBotId: 'hb_previous', credentialRef,
      },
    }]), { mode: 0o600 });
    writeFileSync(credentialRef, JSON.stringify({
      hbt: 'old-hosted-credential', hostedBotId: 'hb_previous', generation: 1, incarnation: 1,
    }), { mode: 0o600 });
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function harness(overrides: {
    bindings?: Record<string, PlatformBinding>;
    configGet?: ReturnType<typeof vi.fn>;
    exchange?: ReturnType<typeof vi.fn>;
    beforeConfigMutation?: () => void;
  } = {}) {
    const bindings = overrides.bindings ?? {
      [TUNNEL]: binding(TUNNEL, [WEB]),
      [WEB]: binding(WEB, [TUNNEL]),
    };
    const configGet = overrides.configGet ?? vi.fn(async () => ({
      status: 200,
      json: { publicBaseUrl: WEB, tunnelBaseUrl: TUNNEL },
    }));
    const exchange = overrides.exchange ?? vi.fn(async () => ({ hbt: 'new-hosted-credential' }));
    const unbindPost = vi.fn(async () => ({ status: 204, json: {} }));
    const service = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: url => bindings[url] ?? null,
      configGet,
      exchange,
      unbindPost,
      log: vi.fn(),
      runConfigMutation: async mutation => {
        overrides.beforeConfigMutation?.();
        return mutation();
      },
      isRunning: () => false,
      stopBot: vi.fn(async () => ({ ok: true })),
      startBot: vi.fn(async () => ({ ok: true })),
    });
    return { service, configGet, exchange, unbindPost, bindings };
  }

  it('migrates without force or remote unbind when the unreachable old origin has a verified alias', async () => {
    const { service, configGet, exchange, unbindPost } = harness();
    await expect(service.apply(enrollmentRequest())).resolves.toMatchObject({
      ok: true,
      transportMode: 'hosted',
    });
    expect(configGet).toHaveBeenCalledWith(`${WEB}/api/config`, expect.objectContaining({
      freshConnection: true,
    }));
    expect(unbindPost).not.toHaveBeenCalled();
    expect(exchange).toHaveBeenCalledOnce();
    const rows = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    expect(rows[0].larkTransport).toMatchObject({
      mode: 'hosted', platformUrl: WEB, hostedBotId: 'hb_next', credentialRef,
    });
    expect(JSON.parse(readFileSync(credentialRef, 'utf8')).hbt).toBe('new-hosted-credential');
  });

  it('rejects a human rebind while the alias config proof is in flight', async () => {
    const config = deferred<{ status: number; json: unknown }>();
    const { service, configGet, exchange, unbindPost, bindings } = harness({
      configGet: vi.fn(() => config.promise),
    });
    const beforeRow = readFileSync(botsJsonPath, 'utf8');
    const outcome = service.apply(enrollmentRequest()).catch(error => error);
    await vi.waitFor(() => expect(configGet).toHaveBeenCalledOnce());
    bindings[TUNNEL] = {
      ...binding(TUNNEL, [], 'machine-after-rebind'),
      machineToken: 'rotated-old-token',
    };
    bindings[WEB] = {
      ...binding(WEB, [TUNNEL], 'machine-after-rebind'),
      machineToken: 'rotated-new-token',
    };
    config.resolve({
      status: 200,
      json: { publicBaseUrl: WEB, tunnelBaseUrl: TUNNEL },
    });
    await expect(outcome).resolves.toMatchObject({
      code: 'enrollment_conflict', statusCode: 409,
    });
    expect(exchange).not.toHaveBeenCalled();
    expect(unbindPost).not.toHaveBeenCalled();
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(beforeRow);
    expect(JSON.parse(readFileSync(credentialRef, 'utf8')).hbt).toBe('old-hosted-credential');
  });

  it('rejects a binding change while the enrollment exchange is in flight', async () => {
    const exchangeResult = deferred<{ hbt: string }>();
    const { service, exchange, bindings } = harness({
      exchange: vi.fn(() => exchangeResult.promise),
    });
    const beforeRow = readFileSync(botsJsonPath, 'utf8');
    const outcome = service.apply(enrollmentRequest()).catch(error => error);
    await vi.waitFor(() => expect(exchange).toHaveBeenCalledOnce());
    bindings[TUNNEL] = binding(TUNNEL, [], 'machine-after-rebind');
    bindings[WEB] = binding(WEB, [TUNNEL], 'machine-after-rebind');
    exchangeResult.resolve({ hbt: 'must-not-be-committed' });
    await expect(outcome).resolves.toMatchObject({
      code: 'enrollment_conflict', statusCode: 409,
    });
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(beforeRow);
    expect(JSON.parse(readFileSync(credentialRef, 'utf8')).hbt).toBe('old-hosted-credential');
  });

  it('rechecks binding authority inside the bots.json mutation lock', async () => {
    const beforeRow = readFileSync(botsJsonPath, 'utf8');
    const { service, bindings } = harness({
      beforeConfigMutation: () => {
        // Replace the objects at the final commit boundary rather than mutating
        // either snapshot captured by the alias proof.
        bindings[TUNNEL] = binding(TUNNEL, [], 'machine-after-rebind');
        bindings[WEB] = binding(WEB, [TUNNEL], 'machine-after-rebind');
      },
    });
    await expect(service.apply(enrollmentRequest())).rejects.toMatchObject({
      code: 'enrollment_conflict', statusCode: 409,
    });
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(beforeRow);
    expect(JSON.parse(readFileSync(credentialRef, 'utf8')).hbt).toBe('old-hosted-credential');
  });

  it('fails closed with 409 when a malicious new origin only claims the victim pair', async () => {
    const configGet = vi.fn(async () => ({
      status: 200,
      json: { publicBaseUrl: EVIL, tunnelBaseUrl: TUNNEL },
    }));
    const exchange = vi.fn(async () => ({ hbt: 'must-not-be-used' }));
    const { service, unbindPost } = harness({
      bindings: {
        [TUNNEL]: binding(TUNNEL, [WEB]),
        [EVIL]: binding(EVIL, [TUNNEL]),
      },
      configGet,
      exchange,
    });
    const before = readFileSync(botsJsonPath, 'utf8');
    await expect(service.apply(enrollmentRequest(EVIL))).rejects.toMatchObject({
      code: 'hosted_on_other_platform',
      statusCode: 409,
    });
    expect(configGet).not.toHaveBeenCalled();
    expect(exchange).not.toHaveBeenCalled();
    expect(unbindPost).not.toHaveBeenCalled();
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(before);
  });

  it('rejects a recorded companion when its current config declares a different pair', async () => {
    const { service, exchange, unbindPost } = harness({
      configGet: vi.fn(async () => ({
        status: 200,
        json: { publicBaseUrl: WEB, tunnelBaseUrl: 'https://third.example.test' },
      })),
    });
    await expect(service.apply(enrollmentRequest())).rejects.toMatchObject({
      code: 'hosted_on_other_platform', statusCode: 409,
    });
    expect(exchange).not.toHaveBeenCalled();
    expect(unbindPost).not.toHaveBeenCalled();
  });

  it('does not silently transfer a bot between different machine identities', async () => {
    const configGet = vi.fn();
    const { service, exchange } = harness({
      bindings: {
        [TUNNEL]: binding(TUNNEL, [WEB], 'machine-old'),
        [WEB]: binding(WEB, [TUNNEL], 'machine-new'),
      },
      configGet,
    });
    await expect(service.apply(enrollmentRequest())).rejects.toMatchObject({
      code: 'hosted_on_other_platform', statusCode: 409,
    });
    expect(configGet).not.toHaveBeenCalled();
    expect(exchange).not.toHaveBeenCalled();
  });
});

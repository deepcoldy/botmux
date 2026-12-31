import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, rmSync } from 'node:fs';
import { readSecureHostFileSync, writeSecureHostFileSync } from '../src/platform/secure-host-file.js';
import {
  clearPlatformBinding,
  PLATFORM_BINDING_PATH,
  PLATFORM_BINDING_GENERATION_PATH,
  PLATFORM_BINDING_REVISION_PATH,
  PLATFORM_PENDING_MACHINE_ID_PATH,
  ensurePendingPlatformMachineId,
  readPlatformBindingByUrl,
  readPlatformBindingRevision,
  removePlatformBinding,
  resolvePendingPlatformMachineId,
  setPlatformCompanionOrigins,
  setPlatformSubdomainSeparator,
  setPlatformTeams,
  unbindPlatformAtomic,
  upsertPlatformBinding,
  writePlatformBinding,
  onPlatformBindingAuthScopeChange,
  platformBindingAuthScopeOrigin,
} from '../src/platform/binding.js';
import { cmdBind, type BindCommandDependencies } from '../src/platform/bind.js';
import {
  isVerifiedSamePlatformAlias,
  normalizeCompanionOrigins,
  parsePlatformOriginPair,
  platformOriginPairFromTunnelClaims,
  platformOriginPairMatches,
} from '../src/platform/origin-pair.js';

const WEB = 'https://web.example.test';
const TUNNEL = 'https://tunnel.example.test';
const THIRD = 'https://third.example.test';
const MACHINE = 'machine-dual-origin';

beforeEach(() => {
  clearPlatformBinding();
  rmSync(PLATFORM_BINDING_GENERATION_PATH, { force: true });
  process.exitCode = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  clearPlatformBinding();
  rmSync(PLATFORM_BINDING_GENERATION_PATH, { force: true });
  process.exitCode = 0;
  vi.mocked(console.log).mockRestore();
  vi.mocked(console.error).mockRestore();
});

function bindDeps(overrides: Partial<BindCommandDependencies> = {}): BindCommandDependencies {
  return {
    isAgentContext: () => false,
    env: {},
    hostname: () => 'dual-origin-test',
    callDashboard: async () => ({ ok: false, reason: 'not-running' }),
    readGlobalConfig: () => ({ remoteAccess: true }),
    mergeGlobalConfig: vi.fn(),
    repairOpenPlatformRedirects: async () => ({ ok: true, results: [], wanted: [] }),
    ...overrides,
  };
}

describe('platform origin pair parsing and durable companions', () => {
  it('accepts only an exact pair of credential-free HTTPS origins', () => {
    const pair = parsePlatformOriginPair({
      publicBaseUrl: `${WEB}/`,
      tunnelBaseUrl: TUNNEL,
    });
    expect(pair).toEqual({ publicBaseUrl: WEB, tunnelBaseUrl: TUNNEL, origins: [WEB, TUNNEL] });
    expect(platformOriginPairMatches(pair, [TUNNEL, WEB])).toBe(true);
    expect(platformOriginPairMatches(pair, [TUNNEL, THIRD])).toBe(false);
    expect(parsePlatformOriginPair({ publicBaseUrl: WEB })).toBeNull();
    expect(parsePlatformOriginPair({ publicBaseUrl: WEB, tunnelBaseUrl: WEB })).toBeNull();
    for (const tunnelBaseUrl of [
      'http://tunnel.example.test',
      `${TUNNEL}/path`,
      `${TUNNEL}/?x=1`,
      'https://user:secret@tunnel.example.test',
    ]) {
      expect(parsePlatformOriginPair({ publicBaseUrl: WEB, tunnelBaseUrl })).toBeNull();
    }
    expect(platformOriginPairFromTunnelClaims({ viewerBaseUrl: WEB })).toBeNull();
    expect(platformOriginPairFromTunnelClaims({ viewerBaseUrl: WEB, tunnelBaseUrl: TUNNEL })).toEqual(pair);
    expect(normalizeCompanionOrigins([WEB, THIRD], TUNNEL)).toEqual([]);
    expect(isVerifiedSamePlatformAlias({
      previousOrigin: TUNNEL,
      previousCompanionOrigins: [WEB],
      requestOrigin: WEB,
      remotePair: pair,
    })).toBe(true);
  });

  it('persists companions in both v2 rows and the legacy mirror without changing identity', () => {
    upsertPlatformBinding({
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'machine-token-canary',
      companionOrigins: [WEB],
    });
    const raw = JSON.parse(readFileSync(PLATFORM_BINDING_PATH, 'utf8'));
    expect(raw.companionOrigins).toEqual([WEB]);
    expect(raw.bindings[0].companionOrigins).toEqual([WEB]);
    expect(raw.platformUrl).toBe(TUNNEL);

    // A legacy caller that does not know the new field must not erase it.
    upsertPlatformBinding({ platformUrl: TUNNEL, machineId: MACHINE, machineToken: 'next-token' });
    expect(readPlatformBindingByUrl(TUNNEL)?.companionOrigins).toEqual([WEB]);
    const revision = readPlatformBindingRevision();
    expect(setPlatformCompanionOrigins([WEB], TUNNEL, {
      machineId: MACHINE,
      machineToken: 'next-token',
    })).toEqual([WEB]);
    expect(readPlatformBindingRevision()).toBe(revision);
    expect(setPlatformCompanionOrigins([WEB], TUNNEL, { machineToken: 'stale-token' })).toEqual([]);
    expect(readPlatformBindingByUrl(TUNNEL)?.machineToken).toBe('next-token');
  });

  it('emits an explicit old-scope revocation when existing bindings merge into aliases', () => {
    upsertPlatformBinding({ platformUrl: WEB, machineId: MACHINE, machineToken: 'token-a' });
    upsertPlatformBinding({ platformUrl: TUNNEL, machineId: MACHINE, machineToken: 'token-b' });
    const changes: Array<{ previous: string; next: string }> = [];
    const off = onPlatformBindingAuthScopeChange(({ previous, next }) => {
      changes.push({
        previous: platformBindingAuthScopeOrigin(previous),
        next: platformBindingAuthScopeOrigin(next),
      });
    });
    try {
      setPlatformCompanionOrigins([WEB], TUNNEL, {
        machineId: MACHINE,
        machineToken: 'token-b',
      });
    } finally {
      off();
    }
    // Existing independent rows gain alias metadata without a new bind. The new
    // scope may migrate, but the old scope is explicitly retired, never shared.
    expect(changes).toEqual([{ previous: TUNNEL, next: WEB }]);
  });

  it('keeps the legacy revision tombstone numeric across companion metadata writes', () => {
    upsertPlatformBinding({
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'machine-token-canary',
    });
    setPlatformCompanionOrigins([WEB], TUNNEL, {
      machineId: MACHINE,
      machineToken: 'machine-token-canary',
    });
    // Older botmux versions parse this persistent file with Number(raw). Keep
    // the metadata subset in its own file so a downgrade cannot become unbound.
    expect(Number(readFileSync(PLATFORM_BINDING_REVISION_PATH, 'utf8'))).toBe(readPlatformBindingRevision());
  });

  it('propagates an explicit separator to reciprocal rows and isolates legacy ACK clearing to the active origin', () => {
    upsertPlatformBinding({
      platformUrl: TUNNEL, machineId: MACHINE, machineToken: 'token-tunnel', companionOrigins: [WEB],
    });
    upsertPlatformBinding({
      platformUrl: WEB, machineId: MACHINE, machineToken: 'token-web', companionOrigins: [TUNNEL],
    });
    upsertPlatformBinding({ platformUrl: THIRD, machineId: 'machine-other', machineToken: 'token-third' });
    const owner = readPlatformBindingByUrl(TUNNEL)!;
    const alias = readPlatformBindingByUrl(WEB)!;
    const revision = readPlatformBindingRevision();

    const propagated = setPlatformSubdomainSeparator('-', TUNNEL, owner, [owner, alias]);
    expect(propagated).toMatchObject({ changed: true, updatedPlatformUrls: [TUNNEL, WEB] });
    expect(readPlatformBindingByUrl(TUNNEL)?.subdomainSeparator).toBe('-');
    expect(readPlatformBindingByUrl(WEB)?.subdomainSeparator).toBe('-');
    expect(readPlatformBindingByUrl(THIRD)?.subdomainSeparator).toBeUndefined();
    expect(readPlatformBindingRevision()).toBe(revision + 1);

    const explicitDefault = setPlatformSubdomainSeparator('.', TUNNEL, owner, [owner, alias]);
    expect(explicitDefault.updatedPlatformUrls).toEqual([TUNNEL, WEB]);
    expect(readPlatformBindingByUrl(TUNNEL)?.subdomainSeparator).toBeUndefined();
    expect(readPlatformBindingByUrl(WEB)?.subdomainSeparator).toBeUndefined();
    setPlatformSubdomainSeparator('-', TUNNEL, owner, [owner, alias]);

    // A legacy peer omitted the field. Only the active alias may clear; the
    // newer owner can still require flat URLs and must not be rolled back.
    const cleared = setPlatformSubdomainSeparator(undefined, WEB, alias);
    expect(cleared).toMatchObject({ changed: true, updatedPlatformUrls: [WEB] });
    expect(readPlatformBindingByUrl(WEB)?.subdomainSeparator).toBeUndefined();
    expect(readPlatformBindingByUrl(TUNNEL)?.subdomainSeparator).toBe('-');
  });

  it('does not propagate a separator to a replaced alias generation', () => {
    upsertPlatformBinding({
      platformUrl: TUNNEL, machineId: MACHINE, machineToken: 'token-tunnel', companionOrigins: [WEB],
    });
    upsertPlatformBinding({
      platformUrl: WEB, machineId: MACHINE, machineToken: 'token-web', companionOrigins: [TUNNEL],
    });
    const owner = readPlatformBindingByUrl(TUNNEL)!;
    const staleAlias = readPlatformBindingByUrl(WEB)!;
    upsertPlatformBinding({
      platformUrl: WEB, machineId: MACHINE, machineToken: 'replacement-token', companionOrigins: [TUNNEL],
    });

    const result = setPlatformSubdomainSeparator('-', TUNNEL, owner, [owner, staleAlias]);
    expect(result.updatedPlatformUrls).toEqual([TUNNEL]);
    expect(readPlatformBindingByUrl(TUNNEL)?.subdomainSeparator).toBe('-');
    expect(readPlatformBindingByUrl(WEB)?.machineToken).toBe('replacement-token');
    expect(readPlatformBindingByUrl(WEB)?.subdomainSeparator).toBeUndefined();
  });

  it('applies one team-sync write to every verified alias without touching another platform', () => {
    upsertPlatformBinding({
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'token-tunnel',
      companionOrigins: [WEB],
    });
    upsertPlatformBinding({
      platformUrl: WEB,
      machineId: MACHINE,
      machineToken: 'token-web',
      companionOrigins: [TUNNEL],
    });
    upsertPlatformBinding({ platformUrl: THIRD, machineId: 'machine-other', machineToken: 'token-third' });
    const revision = readPlatformBindingRevision();
    setPlatformTeams([{ teamId: 'team-shared', teamName: 'Shared Team' }], TUNNEL, {
      machineId: MACHINE,
      machineToken: 'token-tunnel',
    });
    expect(readPlatformBindingByUrl(TUNNEL)?.teams).toEqual([{ teamId: 'team-shared', teamName: 'Shared Team' }]);
    expect(readPlatformBindingByUrl(WEB)?.teams).toEqual([{ teamId: 'team-shared', teamName: 'Shared Team' }]);
    expect(readPlatformBindingByUrl(THIRD)?.teams).toBeUndefined();
    expect(readPlatformBindingRevision()).toBe(revision + 1);
  });

  it('increments bindingGeneration on rebind but preserves it across metadata writes', () => {
    upsertPlatformBinding({
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'machine-token-canary',
      companionOrigins: [WEB],
    });
    const initial = readPlatformBindingByUrl(TUNNEL)!;
    setPlatformCompanionOrigins([WEB], TUNNEL, {
      machineId: MACHINE,
      machineToken: 'machine-token-canary',
    });
    setPlatformTeams([{ teamId: 'team-meta', teamName: 'Metadata Team' }], TUNNEL, {
      machineId: MACHINE,
      machineToken: 'machine-token-canary',
    });
    const metadata = readPlatformBindingByUrl(TUNNEL)!;
    expect(metadata.bindingGeneration).toBe(initial.bindingGeneration);
    upsertPlatformBinding(metadata);
    expect(readPlatformBindingByUrl(TUNNEL)).toMatchObject({
      machineToken: 'machine-token-canary',
      bindingGeneration: initial.bindingGeneration! + 1,
    });
    expect(setPlatformCompanionOrigins([THIRD], TUNNEL, {
      machineToken: 'machine-token-canary',
      bindingGeneration: initial.bindingGeneration,
    })).toEqual([]);
    expect(setPlatformTeams([{ teamId: 'team-stale', teamName: 'Stale Team' }], TUNNEL, {
      machineToken: 'machine-token-canary',
      bindingGeneration: initial.bindingGeneration,
    })).toEqual([]);
    expect(readPlatformBindingByUrl(TUNNEL)).toMatchObject({
      companionOrigins: [WEB],
      teams: [{ teamId: 'team-meta', teamName: 'Metadata Team' }],
    });
  });

  it('does not reuse bindingGeneration after deleting the last binding', () => {
    upsertPlatformBinding({
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'machine-token-canary',
    });
    const first = readPlatformBindingByUrl(TUNNEL)!.bindingGeneration!;
    removePlatformBinding(TUNNEL);
    upsertPlatformBinding({
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'machine-token-canary',
    });
    const second = readPlatformBindingByUrl(TUNNEL)!.bindingGeneration!;
    expect(second).toBeGreaterThan(first);
    removePlatformBinding(TUNNEL);
    writePlatformBinding({
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'machine-token-canary',
    });
    expect(readPlatformBindingByUrl(TUNNEL)!.bindingGeneration!).toBeGreaterThan(second);
  });

  it('rejects legacy generation-0 companion and team writes after a generation-1 rebind', () => {
    writeSecureHostFileSync(PLATFORM_BINDING_PATH, JSON.stringify({
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'machine-token-canary',
    }));
    const legacy = readPlatformBindingByUrl(TUNNEL)!;
    upsertPlatformBinding(legacy);
    expect(setPlatformCompanionOrigins([WEB], TUNNEL, {
      machineToken: 'machine-token-canary',
      bindingGeneration: legacy.bindingGeneration ?? 0,
    })).toEqual([]);
    expect(setPlatformTeams([{ teamId: 'team-legacy', teamName: 'Legacy Generation' }], TUNNEL, {
      machineToken: 'machine-token-canary',
      bindingGeneration: legacy.bindingGeneration ?? 0,
    })).toEqual([]);
    expect(readPlatformBindingByUrl(TUNNEL)).toMatchObject({
      bindingGeneration: 1,
      machineToken: 'machine-token-canary',
    });
    expect(readPlatformBindingByUrl(TUNNEL)?.companionOrigins).toBeUndefined();
    expect(readPlatformBindingByUrl(TUNNEL)?.teams).toBeUndefined();
  });

  it('keeps a single-origin binding free of companion fields and fails closed on invalid metadata', () => {
    upsertPlatformBinding({ platformUrl: TUNNEL, machineId: MACHINE, machineToken: 'token' });
    expect(readPlatformBindingByUrl(TUNNEL)).not.toHaveProperty('companionOrigins');
    upsertPlatformBinding({
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'token',
      companionOrigins: [`${WEB}/not-an-origin`],
    });
    expect(readPlatformBindingByUrl(TUNNEL)).toMatchObject({
      platformUrl: TUNNEL,
      machineId: MACHINE,
      companionOrigins: [],
    });
  });
});

function pendingEntries(): Record<string, string> {
  const raw = readSecureHostFileSync(PLATFORM_PENDING_MACHINE_ID_PATH);
  if (raw === null) return {};
  return (JSON.parse(raw) as { entries: Record<string, string> }).entries;
}

describe('botmux bind companion discovery and fallback', () => {
  it('persists the pair declared during an initial bind', async () => {
    const postJson = vi.fn(async () => ({
      status: 200,
      json: {
        machineId: MACHINE,
        machineToken: 'new-machine-token',
        viewerBaseUrl: WEB,
        tunnelBaseUrl: TUNNEL,
      },
    }));
    const getJson = vi.fn(async (url: string) => ({
      status: 200,
      json: url === `${TUNNEL}/api/config`
        ? { publicBaseUrl: WEB, tunnelBaseUrl: TUNNEL }
        : {},
    }));
    await cmdBind(['one-time-code', '--platform', TUNNEL], bindDeps({ postJson, getJson }));
    expect(process.exitCode).toBe(0);
    expect(postJson).toHaveBeenCalledWith(`${TUNNEL}/api/bind`, {
      code: 'one-time-code', machineId: expect.any(String),
    }, expect.anything());
    expect(readPlatformBindingByUrl(TUNNEL)?.companionOrigins).toEqual([WEB]);
  });

  it('rejects a discovered pair when the /api/bind response omits confirmation', async () => {
    const postJson = vi.fn(async () => ({
      status: 200,
      json: { machineId: MACHINE, machineToken: 'new-machine-token' },
    }));
    const getJson = vi.fn(async () => ({
      status: 200,
      json: { publicBaseUrl: WEB, tunnelBaseUrl: TUNNEL },
    }));
    await cmdBind(['one-time-code', '--platform', TUNNEL], bindDeps({ postJson, getJson }));
    expect(process.exitCode).toBe(1);
    expect(readPlatformBindingByUrl(TUNNEL)).toBeNull();
  });

  it('rejects a discovered pair when the approved poll omits confirmation', async () => {
    const postJson = vi.fn(async (url: string) => {
      if (url.endsWith('/api/bind-sessions')) {
        return {
          status: 200,
          json: {
            sessionId: 'dual-session', pollToken: 'poll-token', userCode: 'DUAL-1234',
            verifyUrl: `${WEB}/verify?session=dual-session`, expiresInSec: 60, intervalSec: 1,
          },
        };
      }
      return {
        status: 200,
        json: { status: 'approved', machineId: MACHINE, machineToken: 'new-machine-token' },
      };
    });
    await cmdBind([TUNNEL, '--no-open'], bindDeps({
      postJson,
      getJson: vi.fn(async () => ({
        status: 200,
        json: { publicBaseUrl: WEB, tunnelBaseUrl: TUNNEL },
      })),
      newMachineId: () => MACHINE,
      sleep: async () => {},
    }));
    expect(process.exitCode).toBe(1);
    expect(readPlatformBindingByUrl(TUNNEL)).toBeNull();
  });

  it('accepts a strict pair returned directly by /api/bind', async () => {
    const postJson = vi.fn(async () => ({
      status: 200,
      json: {
        machineId: MACHINE,
        machineToken: 'new-machine-token',
        viewerBaseUrl: WEB,
        tunnelBaseUrl: TUNNEL,
      },
    }));
    const getJson = vi.fn(async () => ({ status: 200, json: {} }));
    await cmdBind(['one-time-code', '--platform', TUNNEL], bindDeps({ postJson, getJson }));
    expect(process.exitCode).toBe(0);
    expect(readPlatformBindingByUrl(TUNNEL)?.companionOrigins).toEqual([WEB]);
  });

  it('persists the pair returned by the approved bind-session poll', async () => {
    const postJson = vi.fn(async (url: string) => {
      if (url.endsWith('/api/bind-sessions')) {
        return {
          status: 200,
          json: {
            sessionId: 'dual-session', pollToken: 'poll-token', userCode: 'DUAL-1234',
            verifyUrl: `${WEB}/verify?session=dual-session`, expiresInSec: 60, intervalSec: 1,
          },
        };
      }
      return {
        status: 200,
        json: {
          status: 'approved', machineId: MACHINE, machineToken: 'new-machine-token',
          viewerBaseUrl: WEB, tunnelBaseUrl: TUNNEL,
        },
      };
    });
    await cmdBind([TUNNEL, '--no-open'], bindDeps({
      postJson,
      getJson: vi.fn(async () => ({ status: 200, json: {} })),
      newMachineId: () => MACHINE,
      sleep: async () => {},
    }));
    expect(process.exitCode).toBe(0);
    expect(readPlatformBindingByUrl(TUNNEL)).toMatchObject({
      machineId: MACHINE,
      companionOrigins: [WEB],
    });
  });

  it('does not persist a binding when the pair changes between discovery and response', async () => {
    const postJson = vi.fn(async () => ({
      status: 200,
      json: {
        machineId: MACHINE,
        machineToken: 'new-machine-token',
        viewerBaseUrl: THIRD,
        tunnelBaseUrl: TUNNEL,
      },
    }));
    const getJson = vi.fn(async () => ({
      status: 200,
      json: { publicBaseUrl: WEB, tunnelBaseUrl: TUNNEL },
    }));
    await cmdBind(['one-time-code', '--platform', TUNNEL], bindDeps({ postJson, getJson }));
    expect(process.exitCode).toBe(1);
    expect(readPlatformBindingByUrl(TUNNEL)).toBeNull();
  });

  it('does not commit a credential bind after the binding revision advances in flight', async () => {
    const postJson = vi.fn(async () => {
      upsertPlatformBinding({
        platformUrl: WEB,
        machineId: 'concurrent-machine',
        machineToken: 'concurrent-token',
      });
      return {
        status: 200,
        json: { machineId: MACHINE, machineToken: 'new-machine-token' },
      };
    });
    await cmdBind(['one-time-code', '--platform', TUNNEL], bindDeps({
      postJson,
      getJson: vi.fn(async () => ({ status: 200, json: {} })),
    }));
    expect(process.exitCode).toBe(1);
    expect(readPlatformBindingByUrl(TUNNEL)).toBeNull();
    expect(readPlatformBindingByUrl(WEB)?.machineId).toBe('concurrent-machine');
  });

  it('merges registered companion and team writes that land during a credential bind', async () => {
    upsertPlatformBinding({
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'old-machine-token',
    });
    const postJson = vi.fn(async () => {
      setPlatformCompanionOrigins([WEB], TUNNEL, {
        machineId: MACHINE,
        machineToken: 'old-machine-token',
      });
      setPlatformTeams([{ teamId: 'team-live', teamName: 'Live Team' }], TUNNEL, {
        machineId: MACHINE,
        machineToken: 'old-machine-token',
      });
      return {
        status: 200,
        json: { machineId: MACHINE, machineToken: 'new-machine-token' },
      };
    });
    await cmdBind(['one-time-code', '--platform', TUNNEL], bindDeps({
      postJson,
      getJson: vi.fn(async () => ({ status: 200, json: {} })),
    }));
    expect(process.exitCode).toBe(0);
    expect(readPlatformBindingByUrl(TUNNEL)).toMatchObject({
      machineId: MACHINE,
      machineToken: 'new-machine-token',
      companionOrigins: [WEB],
      teams: [{ teamId: 'team-live', teamName: 'Live Team' }],
    });
  });

  it('rejects a direct credential bind when an ACK advances the response companion in flight', async () => {
    upsertPlatformBinding({
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'old-machine-token',
      companionOrigins: [WEB],
    });
    const postJson = vi.fn(async () => {
      setPlatformCompanionOrigins([THIRD], TUNNEL, {
        machineId: MACHINE,
        machineToken: 'old-machine-token',
      });
      return {
        status: 200,
        json: {
          machineId: MACHINE,
          machineToken: 'new-machine-token',
          viewerBaseUrl: WEB,
          tunnelBaseUrl: TUNNEL,
        },
      };
    });
    const getJson = vi.fn(async () => ({
      status: 200,
      json: { publicBaseUrl: WEB, tunnelBaseUrl: TUNNEL },
    }));
    await cmdBind(['one-time-code', '--platform', TUNNEL], bindDeps({ postJson, getJson }));
    expect(process.exitCode).toBe(1);
    expect(readPlatformBindingByUrl(TUNNEL)).toMatchObject({
      machineToken: 'old-machine-token',
      companionOrigins: [THIRD],
    });
  });

  it('rejects an approved URL-login bind when an ACK advances the response companion in flight', async () => {
    upsertPlatformBinding({
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'old-machine-token',
      companionOrigins: [WEB],
    });
    const postJson = vi.fn(async (url: string) => {
      if (url.endsWith('/api/bind-sessions')) {
        return {
          status: 200,
          json: {
            sessionId: 'dual-session', pollToken: 'poll-token', userCode: 'DUAL-1234',
            verifyUrl: `${WEB}/verify?session=dual-session`, expiresInSec: 60, intervalSec: 1,
          },
        };
      }
      setPlatformCompanionOrigins([THIRD], TUNNEL, {
        machineId: MACHINE,
        machineToken: 'old-machine-token',
      });
      return {
        status: 200,
        json: {
          status: 'approved', machineId: MACHINE, machineToken: 'new-machine-token',
          viewerBaseUrl: WEB, tunnelBaseUrl: TUNNEL,
        },
      };
    });
    await cmdBind([TUNNEL, '--no-open'], bindDeps({
      postJson,
      getJson: vi.fn(async () => ({
        status: 200,
        json: { publicBaseUrl: WEB, tunnelBaseUrl: TUNNEL },
      })),
      newMachineId: () => MACHINE,
      sleep: async () => {},
    }));
    expect(process.exitCode).toBe(1);
    expect(readPlatformBindingByUrl(TUNNEL)).toMatchObject({
      machineToken: 'old-machine-token',
      companionOrigins: [THIRD],
    });
  });

  it('rejects an identity ABA even when the final rows differ only by companion metadata', async () => {
    const original = {
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'old-machine-token',
    };
    upsertPlatformBinding(original);
    const postJson = vi.fn(async () => {
      unbindPlatformAtomic({ mode: 'url', url: TUNNEL });
      upsertPlatformBinding(original);
      setPlatformCompanionOrigins([WEB], TUNNEL, {
        machineId: MACHINE,
        machineToken: 'old-machine-token',
      });
      return {
        status: 200,
        json: { machineId: MACHINE, machineToken: 'late-bind-token' },
      };
    });
    await cmdBind(['one-time-code', '--platform', TUNNEL], bindDeps({
      postJson,
      getJson: vi.fn(async () => ({ status: 200, json: {} })),
    }));
    expect(process.exitCode).toBe(1);
    expect(readPlatformBindingByUrl(TUNNEL)).toMatchObject({
      machineToken: 'old-machine-token',
      companionOrigins: [WEB],
    });
  });

  it('still rejects alias-authority companion drift during a fallback credential bind', async () => {
    upsertPlatformBinding({
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'old-machine-token',
      companionOrigins: [WEB],
    });
    const postJson = vi.fn(async () => {
      setPlatformCompanionOrigins([], TUNNEL, {
        machineId: MACHINE,
        machineToken: 'old-machine-token',
      });
      return {
        status: 200,
        json: {
          machineId: MACHINE,
          machineToken: 'new-machine-token',
          viewerBaseUrl: WEB,
          tunnelBaseUrl: TUNNEL,
        },
      };
    });
    const getJson = vi.fn(async (url: string) => {
      if (url.startsWith(TUNNEL)) throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
      if (url === `${WEB}/healthz`) return { status: 200, json: { ok: true } };
      return { status: 200, json: { publicBaseUrl: WEB, tunnelBaseUrl: TUNNEL } };
    });
    await cmdBind(['one-time-code', '--platform', TUNNEL], bindDeps({ postJson, getJson }));
    expect(process.exitCode).toBe(1);
    expect(readPlatformBindingByUrl(WEB)).toBeNull();
    expect(readPlatformBindingByUrl(TUNNEL)).toMatchObject({
      machineToken: 'old-machine-token',
      companionOrigins: [],
    });
  });

  it('reuses machine identity and binds through a verified reachable companion when the old origin is unreachable', async () => {
    upsertPlatformBinding({
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'old-machine-token',
      companionOrigins: [WEB],
    });
    const postJson = vi.fn(async () => ({
      status: 200,
      json: {
        machineId: MACHINE,
        machineToken: 'new-machine-token',
        viewerBaseUrl: WEB,
        tunnelBaseUrl: TUNNEL,
      },
    }));
    const getJson = vi.fn(async (url: string) => {
      if (url.startsWith(TUNNEL)) throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
      if (url === `${WEB}/healthz`) return { status: 200, json: { ok: true } };
      if (url === `${WEB}/api/config`) {
        return { status: 200, json: { publicBaseUrl: WEB, tunnelBaseUrl: TUNNEL } };
      }
      throw new Error('unexpected URL');
    });
    await cmdBind(['one-time-code', '--platform', TUNNEL], bindDeps({ postJson, getJson }));
    expect(process.exitCode).toBe(0);
    expect(postJson).toHaveBeenCalledWith(`${WEB}/api/bind`, {
      code: 'one-time-code', machineId: MACHINE,
    }, expect.anything());
    expect(readPlatformBindingByUrl(WEB)).toMatchObject({
      machineId: MACHINE,
      machineToken: 'new-machine-token',
      companionOrigins: [TUNNEL],
    });
    expect(readPlatformBindingByUrl(TUNNEL)?.machineToken).toBe('old-machine-token');
  });

  it('clears only the captured target pending ID after a fallback credential alias bind', async () => {
    upsertPlatformBinding({
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'old-machine-token',
      companionOrigins: [WEB],
    });
    ensurePendingPlatformMachineId(TUNNEL, () => 'source-request-R');
    ensurePendingPlatformMachineId(WEB, () => 'pending-P');
    const postJson = vi.fn(async () => ({
      status: 200,
      json: {
        machineId: MACHINE,
        machineToken: 'new-machine-token',
        viewerBaseUrl: WEB,
        tunnelBaseUrl: TUNNEL,
      },
    }));
    const getJson = vi.fn(async (url: string) => {
      if (url.startsWith(TUNNEL)) throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
      if (url === `${WEB}/healthz`) return { status: 200, json: { ok: true } };
      return { status: 200, json: { publicBaseUrl: WEB, tunnelBaseUrl: TUNNEL } };
    });
    await cmdBind(['one-time-code', '--platform', TUNNEL], bindDeps({ postJson, getJson }));
    expect(process.exitCode).toBe(0);
    expect(readPlatformBindingByUrl(WEB)).toMatchObject({
      machineId: MACHINE,
      requestMachineId: 'pending-P',
    });
    expect(pendingEntries()).toEqual({ [TUNNEL]: 'source-request-R' });

    ensurePendingPlatformMachineId(WEB, () => 'pending-P');
    removePlatformBinding(WEB, {
      machineId: MACHINE,
      machineToken: 'new-machine-token',
      requestMachineId: 'pending-P',
    });
    expect(pendingEntries()).toEqual({ [TUNNEL]: 'source-request-R' });
    expect(resolvePendingPlatformMachineId(WEB, () => 'fresh-after-alias')).toBe('fresh-after-alias');
  });

  it('clears only the captured target pending ID after a fallback URL-login alias bind', async () => {
    upsertPlatformBinding({
      platformUrl: TUNNEL,
      machineId: MACHINE,
      machineToken: 'old-machine-token',
      companionOrigins: [WEB],
    });
    ensurePendingPlatformMachineId(TUNNEL, () => 'source-request-R');
    ensurePendingPlatformMachineId(WEB, () => 'pending-P');
    const postJson = vi.fn(async (url: string) => {
      if (url.endsWith('/api/bind-sessions')) {
        return {
          status: 200,
          json: {
            sessionId: 'dual-session', pollToken: 'poll-token', userCode: 'DUAL-1234',
            verifyUrl: `${WEB}/verify?session=dual-session`, expiresInSec: 60, intervalSec: 1,
          },
        };
      }
      return {
        status: 200,
        json: {
          status: 'approved', machineId: MACHINE, machineToken: 'new-machine-token',
          viewerBaseUrl: WEB, tunnelBaseUrl: TUNNEL,
        },
      };
    });
    const getJson = vi.fn(async (url: string) => {
      if (url.startsWith(TUNNEL)) throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
      if (url === `${WEB}/healthz`) return { status: 200, json: { ok: true } };
      return { status: 200, json: { publicBaseUrl: WEB, tunnelBaseUrl: TUNNEL } };
    });
    await cmdBind([TUNNEL, '--no-open'], bindDeps({ postJson, getJson, sleep: async () => {} }));
    expect(process.exitCode).toBe(0);
    expect(readPlatformBindingByUrl(WEB)).toMatchObject({
      machineId: MACHINE,
      requestMachineId: 'pending-P',
    });
    expect(pendingEntries()).toEqual({ [TUNNEL]: 'source-request-R' });

    ensurePendingPlatformMachineId(WEB, () => 'pending-P');
    removePlatformBinding(WEB, {
      machineId: MACHINE,
      machineToken: 'new-machine-token',
      requestMachineId: 'pending-P',
    });
    expect(pendingEntries()).toEqual({ [TUNNEL]: 'source-request-R' });
    expect(resolvePendingPlatformMachineId(WEB, () => 'fresh-after-alias')).toBe('fresh-after-alias');
  });
});

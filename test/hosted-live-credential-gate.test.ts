/**
 * Direct contract tests for the non-relay live-hosted read gate.
 *
 * The subprocess-level boundary tests prove the CLI fails closed end to end, but
 * they mask which predicate conjunct carries the decision: `registerSelfFromCredFile`
 * independently re-checks read isolation before registering a live config, so a
 * mutation that drops only the gate's isolation hint can still leave the CLI
 * failing later. These tests pin `canUseLiveHostedCredentialWithoutRelay` itself
 * so every conjunct of the security predicate has mutation teeth.
 */
import { mkdtempSync, rmSync, writeFileSync, symlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  canUseLiveHostedCredentialWithoutRelay,
  lookupCliLiveBotConfig,
  type CliLiveBotLookup,
} from '../src/cli/self-credential-registration.js';
import type { BotConfig } from '../src/bot-registry.js';

const APP = 'cli_gate_unit';
const roots: string[] = [];
let root: string;
let previousIsolation: string | undefined;
let previousBotsConfig: string | undefined;
let previousCoreOnly: string | undefined;
let previousApiOnly: string | undefined;

function hostedLive(overrides: Record<string, unknown> = {}): BotConfig {
  return {
    larkAppId: APP,
    cliId: 'claude-code',
    larkTransport: {
      mode: 'hosted',
      platformUrl: 'https://platform.example.test',
      credentialRef: join(root, 'cred.json'),
      hostedBotId: 'hb_gate',
    },
    ...overrides,
  } as BotConfig;
}

function writeCredential(options: { mode?: number; json?: unknown; symlink?: boolean } = {}): string {
  const ref = join(root, 'cred.json');
  const payload = options.json === undefined
    ? { hbt: 'synthetic-hbt', hostedBotId: 'hb_gate', generation: 1, incarnation: 1 }
    : options.json;
  writeFileSync(ref, typeof payload === 'string' ? payload : JSON.stringify(payload));
  chmodSync(ref, options.mode ?? 0o600);
  if (options.symlink) {
    const target = join(root, 'cred-real.json');
    writeFileSync(target, JSON.stringify(payload));
    chmodSync(target, 0o600);
    rmSync(ref, { force: true });
    symlinkSync(target, ref);
  }
  return ref;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hosted-gate-unit-'));
  roots.push(root);
  previousIsolation = process.env.BOTMUX_READ_ISOLATION;
  previousBotsConfig = process.env.BOTS_CONFIG;
  previousCoreOnly = process.env.BOTMUX_CORE_ONLY;
  previousApiOnly = process.env.BOTMUX_API_ONLY;
  delete process.env.BOTMUX_READ_ISOLATION;
  delete process.env.BOTMUX_CORE_ONLY;
  delete process.env.BOTMUX_API_ONLY;
});

afterEach(() => {
  if (previousIsolation === undefined) delete process.env.BOTMUX_READ_ISOLATION;
  else process.env.BOTMUX_READ_ISOLATION = previousIsolation;
  if (previousBotsConfig === undefined) delete process.env.BOTS_CONFIG;
  else process.env.BOTS_CONFIG = previousBotsConfig;
  if (previousCoreOnly === undefined) delete process.env.BOTMUX_CORE_ONLY;
  else process.env.BOTMUX_CORE_ONLY = previousCoreOnly;
  if (previousApiOnly === undefined) delete process.env.BOTMUX_API_ONLY;
  else process.env.BOTMUX_API_ONLY = previousApiOnly;
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe('canUseLiveHostedCredentialWithoutRelay', () => {
  it('allows a non-isolated live hosted entry whose 0600 credential is valid', () => {
    const ref = writeCredential();
    const lookup: CliLiveBotLookup = { status: 'loaded', live: hostedLive({ larkTransport: { mode: 'hosted', platformUrl: 'https://p.example', credentialRef: ref } }) };
    expect(canUseLiveHostedCredentialWithoutRelay(lookup)).toBe(true);
  });

  it('refuses when read isolation is explicitly signalled even with readable files', () => {
    const ref = writeCredential();
    process.env.BOTMUX_READ_ISOLATION = '1';
    const lookup: CliLiveBotLookup = { status: 'loaded', live: hostedLive({ larkTransport: { mode: 'hosted', platformUrl: 'https://p.example', credentialRef: ref } }) };
    expect(canUseLiveHostedCredentialWithoutRelay(lookup)).toBe(false);
  });

  it('refuses an unavailable registry lookup', () => {
    expect(canUseLiveHostedCredentialWithoutRelay({ status: 'unavailable' })).toBe(false);
  });

  it('refuses a loaded registry with no matching bot', () => {
    expect(canUseLiveHostedCredentialWithoutRelay({ status: 'loaded', live: undefined })).toBe(false);
  });

  it('refuses a direct transport even if a credential reference is present', () => {
    const ref = writeCredential();
    const lookup: CliLiveBotLookup = {
      status: 'loaded',
      live: hostedLive({ larkTransport: { mode: 'direct', credentialRef: ref } as unknown as BotConfig['larkTransport'] }),
    };
    expect(canUseLiveHostedCredentialWithoutRelay(lookup)).toBe(false);
  });

  it('refuses a hosted entry without a credentialRef', () => {
    const lookup: CliLiveBotLookup = {
      status: 'loaded',
      live: hostedLive({ larkTransport: { mode: 'hosted', platformUrl: 'https://p.example', hostedBotId: 'hb' } }),
    };
    expect(canUseLiveHostedCredentialWithoutRelay(lookup)).toBe(false);
  });

  it('refuses when the credential file is missing', () => {
    const lookup: CliLiveBotLookup = { status: 'loaded', live: hostedLive() };
    expect(canUseLiveHostedCredentialWithoutRelay(lookup)).toBe(false);
  });

  it('refuses a credential file that is not exactly 0600', () => {
    const ref = writeCredential({ mode: 0o644 });
    const lookup: CliLiveBotLookup = { status: 'loaded', live: hostedLive({ larkTransport: { mode: 'hosted', platformUrl: 'https://p.example', credentialRef: ref } }) };
    expect(canUseLiveHostedCredentialWithoutRelay(lookup)).toBe(false);
  });

  it('refuses a symlink credential path', () => {
    const ref = writeCredential({ symlink: true });
    const lookup: CliLiveBotLookup = { status: 'loaded', live: hostedLive({ larkTransport: { mode: 'hosted', platformUrl: 'https://p.example', credentialRef: ref } }) };
    expect(canUseLiveHostedCredentialWithoutRelay(lookup)).toBe(false);
  });

  it('refuses invalid JSON and a missing hbt field', () => {
    const badJson = writeCredential({ json: '{not-json' });
    expect(canUseLiveHostedCredentialWithoutRelay({ status: 'loaded', live: hostedLive({ larkTransport: { mode: 'hosted', platformUrl: 'https://p.example', credentialRef: badJson } }) })).toBe(false);
    const noHbt = writeCredential({ json: { generation: 1 } });
    expect(canUseLiveHostedCredentialWithoutRelay({ status: 'loaded', live: hostedLive({ larkTransport: { mode: 'hosted', platformUrl: 'https://p.example', credentialRef: noHbt } }) })).toBe(false);
  });
});

describe('lookupCliLiveBotConfig', () => {
  it('returns unavailable without an app id', () => {
    expect(lookupCliLiveBotConfig(undefined)).toEqual({ status: 'unavailable' });
    expect(lookupCliLiveBotConfig('')).toEqual({ status: 'unavailable' });
  });

  it('maps an unreadable registry to unavailable rather than throwing', () => {
    const bots = join(root, 'bots.json');
    writeFileSync(bots, '{broken');
    process.env.BOTS_CONFIG = bots;
    expect(lookupCliLiveBotConfig(APP)).toEqual({ status: 'unavailable' });
  });

  it('loads the matching app entry', () => {
    const ref = writeCredential();
    const bots = join(root, 'bots.json');
    writeFileSync(bots, JSON.stringify([
      { larkAppId: 'other_app', larkAppSecret: 'decoy-secret', larkTransport: { mode: 'direct' } },
      { larkAppId: APP, larkTransport: { mode: 'hosted', platformUrl: 'https://p.example', credentialRef: ref } },
    ]));
    process.env.BOTS_CONFIG = bots;
    const lookup = lookupCliLiveBotConfig(APP);
    expect(lookup.status).toBe('loaded');
    if (lookup.status !== 'loaded') throw new Error('expected loaded');
    expect(lookup.live?.larkAppId).toBe(APP);
    expect(lookup.live?.larkTransport?.mode).toBe('hosted');
  });
});

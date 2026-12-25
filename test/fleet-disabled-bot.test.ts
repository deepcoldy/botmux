import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadBotConfigAtIndex, loadBotConfigs, parseBotConfigsFromText, registerBotConfigs, getBot } from '../src/bot-registry.js';
import { resolveFleetBotsFromEntries } from '../src/core/fleet-runtime.js';
import { disabledBotStartRejection, resolveBotStartSlot } from '../src/core/bot-entry-disabled.js';
import { validateBotConfigEntries } from '../src/setup/bots-config-validation.js';
import { findInvalidFleetCredentials } from '../src/setup/local-bot.js';
import { findQuotaFallbackCycles, isQuotaFallbackTargetEligible } from '../src/services/quota-fallback.js';
import { resolveTmuxRequired, selectActiveSessionBackendsForEnabledBots, selectEnabledBotEntries, selectStartupBotBackends, shouldHardFailStartupForMissingTmux } from '../src/setup/index.js';
import { loadAllBotClientConfigs } from '../src/im/lark/client.js';

// The middle row deliberately omits its secret and CLI: once disabled, stale
// credentials must not block its neighbours, and its slot must still be 1.
const ROWS = [
  { larkAppId: 'cli_before', larkAppSecret: 's1', cliId: 'claude-code' },
  { larkAppId: 'cli_disabled', disabled: true },
  { larkAppId: 'cli_after', larkAppSecret: 's3', cliId: 'claude-code' },
];

describe('disabled bots.json entries', () => {
  let dir: string;
  let prevBotsConfig: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'disabled-bot-'));
    writeFileSync(join(dir, 'bots.json'), JSON.stringify(ROWS));
    prevBotsConfig = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = join(dir, 'bots.json');
  });

  afterEach(() => {
    if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
    else process.env.BOTS_CONFIG = prevBotsConfig;
    rmSync(dir, { recursive: true, force: true });
  });

  it('skips the disabled fleet member without compacting later raw indexes', () => {
    expect(resolveFleetBotsFromEntries(ROWS).map(spec => [spec.appId, spec.botIndex, spec.name])).toEqual([
      ['cli_before', 0, 'botmux-0'],
      ['cli_after', 2, 'botmux-2'],
    ]);
    expect(resolveFleetBotsFromEntries(ROWS, { includeDisabled: true }).map(spec => spec.botIndex)).toEqual([0, 1, 2]);
  });

  it('keeps one parsed entry per raw slot and refuses to launch the disabled daemon', () => {
    const parsed = parseBotConfigsFromText(JSON.stringify(ROWS));
    expect(parsed.map(bot => bot.larkAppId)).toEqual(['cli_before', 'cli_disabled', 'cli_after']);
    expect(parsed[1]).toMatchObject({ disabled: true, cliId: 'claude-code' });
    expect(loadBotConfigs().map(bot => bot.larkAppId)).toEqual(['cli_before', 'cli_disabled', 'cli_after']);

    expect(() => loadBotConfigAtIndex(1)).toThrow(/disabled: true/);
    expect(loadBotConfigAtIndex(0).larkAppId).toBe('cli_before');
    expect(loadBotConfigAtIndex(2).larkAppId).toBe('cli_after');
  });

  it('does not let a disabled row or its credentials block fleet validation/preflight', async () => {
    expect(validateBotConfigEntries(ROWS)).toEqual({ ok: true, count: 3 });

    const validate = vi.fn(async () => ({ ok: true as const }));
    const invalid = await findInvalidFleetCredentials(
      [{ larkAppId: 'cli_disabled', disabled: true }],
      { validate, brandOf: () => 'feishu' },
    );
    expect(invalid).toEqual([]);
    expect(validate).not.toHaveBeenCalled();
  });

  it('rejects a non-boolean disabled value instead of silently treating it as enabled', () => {
    expect(validateBotConfigEntries([{ ...ROWS[0], disabled: 'true' }])).toMatchObject({ ok: false });
    expect(() => parseBotConfigsFromText(JSON.stringify([{ ...ROWS[0], disabled: 1 }])))
      .toThrow(/disabled must be a boolean/);
  });

  it('exposes the start-bot rejection as a pure gate verdict', () => {
    expect(disabledBotStartRejection('cli_x', { disabled: true })).toMatchObject({
      ok: false,
      reason: 'not_ready',
    });
    expect(disabledBotStartRejection('cli_x', { disabled: false })).toBeNull();
    expect(disabledBotStartRejection('cli_x', undefined)).toBeNull();
  });

  it('raw-slot projection for stop-bot keeps cyclic/retired slots addressable', () => {
    const handoff = (targetAppId: string) => ({
      enabled: true as const,
      targetAppId,
      kinds: ['usage' as const],
      message: 'continue',
    });
    const rows = [
      { larkAppId: 'cli_a', quotaFallbackBot: handoff('cli_b') },
      { larkAppId: 'cli_b', quotaFallbackBot: handoff('cli_a') },
      { larkAppId: 'cli_retired', disabled: true, cliId: 'gemini' },
    ];
    // Normal fleet projection starts none of these: the pair is cyclic and the
    // third row is both disabled and retired.
    expect(resolveFleetBotsFromEntries(rows).map(spec => spec.botIndex)).toEqual([]);
    // Stop cleanup must still resolve every raw slot by its stable index.
    expect(resolveFleetBotsFromEntries(rows, { includeDisabled: true })
      .map(spec => [spec.appId, spec.botIndex])).toEqual([
      ['cli_a', 0],
      ['cli_b', 1],
      ['cli_retired', 2],
    ]);
  });

  it('removes disabled bots from quota-fallback cycle detection', () => {
    const handoff = (targetAppId: string) => ({
      enabled: true as const,
      targetAppId,
      kinds: ['usage' as const],
      message: 'continue',
    });
    const cycles = findQuotaFallbackCycles([
      { larkAppId: 'cli_a', quotaFallbackBot: handoff('cli_b') },
      { larkAppId: 'cli_b', disabled: true, quotaFallbackBot: handoff('cli_a') },
    ]);
    expect(cycles).toEqual([]);
  });

  it('resolves a queued start to disabled/enabled/missing slots by appId or index', () => {
    const entries = [
      { larkAppId: 'cli_a' },
      { larkAppId: 'cli_off', disabled: true },
      { larkAppId: 'cli_c' },
    ];
    expect(resolveBotStartSlot(entries, { appId: 'cli_off', botIndex: 1 })).toMatchObject({ action: 'discard', reason: 'disabled' });
    expect(resolveBotStartSlot(entries, { appId: 'cli_off' })).toMatchObject({ action: 'discard', reason: 'disabled' });
    expect(resolveBotStartSlot(entries, { botIndex: 1 })).toMatchObject({ action: 'discard', reason: 'disabled' });
    expect(resolveBotStartSlot(entries, { appId: 'cli_a', botIndex: 0 })).toMatchObject({ action: 'start', botIndex: 0 });
    // Index drift: index 1 now holds cli_off but the command is for cli_c → relocate.
    expect(resolveBotStartSlot(entries, { appId: 'cli_c', botIndex: 1 })).toMatchObject({ action: 'start', botIndex: 2 });
    expect(resolveBotStartSlot(entries, { appId: 'cli_missing' })).toMatchObject({ action: 'discard', reason: 'missing' });
  });

  it('relocates a drifted start by unique appId instead of spawning the stale index', () => {
    const entries = [
      { larkAppId: 'cli_a' },
      { larkAppId: 'cli_off', disabled: true },
      { larkAppId: 'cli_c', name: 'c-custom' },
    ];
    expect(resolveBotStartSlot(entries, { appId: 'cli_c', botIndex: 1 })).toMatchObject({
      action: 'start',
      botIndex: 2,
      entry: { larkAppId: 'cli_c', name: 'c-custom' },
    });
    expect(resolveBotStartSlot(entries, { appId: 'cli_off', botIndex: 0 })).toEqual({
      action: 'discard',
      reason: 'disabled',
    });
    expect(resolveBotStartSlot(entries, { appId: 'cli_gone', botIndex: 0 })).toEqual({
      action: 'discard',
      reason: 'missing',
    });
  });

  it('keeps the exact indexed row authoritative for duplicate appIds and defers ambiguous drift', () => {
    const entries = [
      { larkAppId: 'cli_a' },
      { larkAppId: 'cli_a', disabled: true },
    ];
    expect(resolveBotStartSlot(entries, { appId: 'cli_a', botIndex: 0 })).toMatchObject({
      action: 'start',
      botIndex: 0,
    });
    expect(resolveBotStartSlot(entries, { appId: 'cli_a', botIndex: 1 })).toEqual({
      action: 'discard',
      reason: 'disabled',
    });
    expect(resolveBotStartSlot(entries, { appId: 'cli_a', botIndex: 9 })).toEqual({
      action: 'defer',
      reason: 'ambiguous_app_id',
    });
  });

  it('registerBotConfigs skips disabled slots and isolates one row failure', () => {
    const calls: string[] = [];
    const fakeRegister = (cfg: { larkAppId?: string }) => {
      calls.push(String(cfg.larkAppId));
      if (cfg.larkAppId === 'cli_bad') throw new Error('boom');
    };
    registerBotConfigs([
      { larkAppId: 'cli_ok_1' },
      { larkAppId: 'cli_off', disabled: true },
      { larkAppId: 'cli_bad' },
      { larkAppId: 'cli_ok_2' },
    ] as any, fakeRegister as any);
    // Disabled row never reaches the registrar; a throwing enabled row does not
    // truncate the healthy rows that follow.
    expect(calls).toEqual(['cli_ok_1', 'cli_bad', 'cli_ok_2']);
  });

  it('real registration does not let an empty-secret disabled stub truncate healthy bots', () => {
    const rows = [
      { larkAppId: 'p1_healthy_a', larkAppSecret: 's-a', cliId: 'claude-code' },
      { larkAppId: 'p1_disabled', disabled: true },
      { larkAppId: 'p1_healthy_b', larkAppSecret: 's-b', cliId: 'claude-code' },
    ];
    const configs = parseBotConfigsFromText(JSON.stringify(rows));
    expect(() => registerBotConfigs(configs)).not.toThrow();
    expect(getBot('p1_healthy_a').config.larkAppId).toBe('p1_healthy_a');
    expect(getBot('p1_healthy_b').config.larkAppId).toBe('p1_healthy_b');
    expect(() => getBot('p1_disabled')).toThrow(/Bot not registered/);
  });

  it('client discovery excludes disabled slots so strict handoff/roster cannot use them', () => {
    const ids = loadAllBotClientConfigs().map(c => c.larkAppId);
    expect(ids).toContain('cli_before');
    expect(ids).toContain('cli_after');
    expect(ids).not.toContain('cli_disabled');
  });

  it('quota handoff eligibility rejects disabled and apiOnly targets', () => {
    expect(isQuotaFallbackTargetEligible({ larkAppId: 'a', disabled: true })).toBe(false);
    expect(isQuotaFallbackTargetEligible({ larkAppId: 'a', apiOnly: true })).toBe(false);
    expect(isQuotaFallbackTargetEligible({ larkAppId: 'a' })).toBe(true);
    expect(isQuotaFallbackTargetEligible(null)).toBe(false);
  });

  it('startup backend demand ignores a disabled row stale tmux backend (tmux gate)', () => {
    const entries = [
      { larkAppId: 'healthy_hc', backendType: 'hc' },
      { larkAppId: 'healthy_default' },
      { larkAppId: 'off_tmux', disabled: true, backendType: 'tmux' },
    ];
    const backends = selectStartupBotBackends(entries, 'hc');
    expect(backends).toEqual(['hc', 'hc']);
    // No active session stamped tmux → tmux is not required.
    expect(resolveTmuxRequired(backends, [])).toBe(false);
    expect(shouldHardFailStartupForMissingTmux({
      tmuxInstalled: false,
      tmuxBinaryPresent: false,
      anyBotWantsTmux: resolveTmuxRequired(backends, []),
      hcAvailable: false,
    })).toBe(false);
  });

  it('herdr/hc row selection ignores disabled entries while retaining enabled duplicates', () => {
    const entries = [
      { larkAppId: 'healthy', backendType: 'hc' },
      { larkAppId: 'off_herdr', disabled: true, backendType: 'herdr', cliId: 'codex' },
      { larkAppId: 'off_hc', disabled: true, backendType: 'hc' },
    ];
    expect(selectEnabledBotEntries(entries).map(bot => bot.larkAppId)).toEqual(['healthy']);
  });

  it('active sessions owned by disabled-only apps cannot revive tmux/hc startup demand', () => {
    const entries = [
      { larkAppId: 'healthy', backendType: 'hc' },
      { larkAppId: 'off', disabled: true, backendType: 'tmux' },
    ];
    const sessions = [
      { status: 'active', larkAppId: 'off', backendType: 'tmux' },
      { status: 'active', larkAppId: 'healthy', backendType: 'hc' },
      { status: 'closed', larkAppId: 'off', backendType: 'tmux' },
    ];
    const backends = selectActiveSessionBackendsForEnabledBots(sessions, entries);
    expect(backends).toEqual(['hc']);
    expect(resolveTmuxRequired(['hc'], backends)).toBe(false);

    // A duplicate enabled row for the same App keeps its active sessions
    // eligible: appId alone must not make the disabled duplicate authoritative.
    const duplicateEntries = [
      { larkAppId: 'dup' },
      { larkAppId: 'dup', disabled: true },
    ];
    expect(selectActiveSessionBackendsForEnabledBots(
      [{ status: 'active', larkAppId: 'dup', backendType: 'tmux' }],
      duplicateEntries,
    )).toEqual(['tmux']);
  });
});

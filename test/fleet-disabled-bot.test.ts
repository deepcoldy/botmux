import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadBotConfigAtIndex, loadBotConfigs, parseBotConfigsFromText } from '../src/bot-registry.js';
import { resolveFleetBotsFromEntries } from '../src/core/fleet-runtime.js';
import { disabledBotStartRejection } from '../src/core/bot-entry-disabled.js';
import { validateBotConfigEntries } from '../src/setup/bots-config-validation.js';
import { findInvalidFleetCredentials } from '../src/setup/local-bot.js';
import { findQuotaFallbackCycles } from '../src/services/quota-fallback.js';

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
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadBotConfigAtIndex, loadBotConfigs, parseBotConfigsFromText } from '../src/bot-registry.js';
import { resolveFleetBotsFromEntries } from '../src/core/fleet-runtime.js';
import { resolveCliId } from '../src/setup/bot-config-editor.js';
import { findRetiredCliBots, retiredCli, retiredCliNotice } from '../src/adapters/cli/retired-cli.js';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import type { CliId } from '../src/adapters/cli/types.js';

// A bots.json written before the Gemini CLI adapter was removed: one row still
// on gemini (with the Gemini-only wrapper and model), between two live bots.
const ROWS = [
  { larkAppId: 'cli_before', larkAppSecret: 's1', cliId: 'claude-code' },
  { larkAppId: 'cli_gemini', larkAppSecret: 's2', name: 'Gem', cliId: 'gemini', model: 'gemini-2.5-pro', wrapperCli: 'ttadk gemini' },
  { larkAppId: 'cli_after', larkAppSecret: 's3', cliId: 'antigravity' },
];

describe('bots.json rows on a removed CLI (gemini)', () => {
  let dir: string;
  let prevBotsConfig: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'retired-cli-'));
    writeFileSync(join(dir, 'bots.json'), JSON.stringify(ROWS));
    prevBotsConfig = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = join(dir, 'bots.json');
  });
  afterEach(() => {
    if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
    else process.env.BOTS_CONFIG = prevBotsConfig;
    rmSync(dir, { recursive: true, force: true });
  });

  it('loads every other Bot and leaves the gemini row out instead of failing the whole file', () => {
    expect(parseBotConfigsFromText(JSON.stringify(ROWS)).map(bot => bot.larkAppId)).toEqual(['cli_before', 'cli_after']);
    expect(loadBotConfigs().map(bot => bot.cliId)).toEqual(['claude-code', 'antigravity']);
  });

  it('the daemon for the gemini slot refuses with the migration notice; neighbours keep their slots', () => {
    expect(() => loadBotConfigAtIndex(1)).toThrow(/Gemini CLI.*已移除.*"antigravity"/);
    expect(loadBotConfigAtIndex(0).larkAppId).toBe('cli_before');
    expect(loadBotConfigAtIndex(2).larkAppId).toBe('cli_after');
  });

  it('the fleet does not start the gemini Bot and keeps raw indexes for the rest', () => {
    expect(resolveFleetBotsFromEntries(ROWS).map(spec => [spec.appId, spec.botIndex])).toEqual([
      ['cli_before', 0],
      ['cli_after', 2],
    ]);
  });

  it('start/restart and the Dashboard find the row with its raw index and a readable label', () => {
    expect(findRetiredCliBots(ROWS)).toEqual([{ index: 1, appId: 'cli_gemini', cliId: 'gemini', label: 'Gem（cli_gemini）' }]);
    const notice = retiredCliNotice('gemini', 'Gem（cli_gemini）');
    expect(notice).toContain('Gem（cli_gemini）');
    expect(notice).toContain('"antigravity"');
    expect(notice).toContain('botmux restart');
    expect(retiredCliNotice('antigravity')).toBe('');
  });

  it('setup rejects gemini and its old menu number instead of picking another CLI', () => {
    expect(() => resolveCliId('gemini')).toThrow(/Gemini CLI/);
    expect(() => resolveCliId('6')).toThrow(/Gemini CLI/);
    expect(resolveCliId('5')).toBe('cursor');
    expect(resolveCliId('7')).toBe('opencode');
    expect(resolveCliId('8')).toBe('antigravity');
  });

  it('a session persisted on gemini (e.g. after `/cli gemini`) fails with the notice, not a bare unknown adapter', () => {
    expect(() => createCliAdapterSync('gemini' as CliId)).toThrow(/Gemini CLI.*"antigravity"/);
    expect(() => createCliAdapterSync('no-such-cli' as CliId)).toThrow(/Unknown CLI adapter/);
  });
});

const MIR_MIRA_ROWS = [
  { larkAppId: 'cli_before', larkAppSecret: 's1', cliId: 'claude-code' },
  { larkAppId: 'cli_mir', larkAppSecret: 's2', name: 'Mir legacy', cliId: 'mir', model: 'legacy-mir-model' },
  { larkAppId: 'cli_mira', larkAppSecret: 's3', name: 'Mira legacy', cliId: 'mira', model: 'legacy-mira-model' },
  { larkAppId: 'cli_after', larkAppSecret: 's4', cliId: 'antigravity' },
];

describe('bots.json rows on removed CLIs without a replacement (mir/mira)', () => {
  let dir: string;
  let prevBotsConfig: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'retired-cli-mir-'));
    writeFileSync(join(dir, 'bots.json'), JSON.stringify(MIR_MIRA_ROWS));
    prevBotsConfig = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = join(dir, 'bots.json');
  });
  afterEach(() => {
    if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
    else process.env.BOTS_CONFIG = prevBotsConfig;
    rmSync(dir, { recursive: true, force: true });
  });

  it('loads only healthy Bots and skips both retired rows without compacting raw fleet indexes', () => {
    expect(parseBotConfigsFromText(JSON.stringify(MIR_MIRA_ROWS)).map(bot => bot.larkAppId))
      .toEqual(['cli_before', 'cli_after']);
    expect(loadBotConfigs().map(bot => bot.larkAppId)).toEqual(['cli_before', 'cli_after']);
    expect(resolveFleetBotsFromEntries(MIR_MIRA_ROWS).map(spec => [spec.appId, spec.botIndex])).toEqual([
      ['cli_before', 0],
      ['cli_after', 3],
    ]);
    expect(findRetiredCliBots(MIR_MIRA_ROWS)).toEqual([
      { index: 1, appId: 'cli_mir', cliId: 'mir', label: 'Mir legacy（cli_mir）' },
      { index: 2, appId: 'cli_mira', cliId: 'mira', label: 'Mira legacy（cli_mira）' },
    ]);
  });

  it('refuses only the retired daemon slots with actionable no-replacement notices', () => {
    expect(() => loadBotConfigAtIndex(1)).toThrow(/Mir CLI.*botmux setup/);
    expect(() => loadBotConfigAtIndex(2)).toThrow(/Mira App.*botmux setup/);
    expect(loadBotConfigAtIndex(0).larkAppId).toBe('cli_before');
    expect(loadBotConfigAtIndex(3).larkAppId).toBe('cli_after');
    for (const cliId of ['mir', 'mira'] as const) {
      const notice = retiredCliNotice(cliId);
      expect(notice).toContain('仍在支持的 CLI');
      expect(notice).toContain('botmux restart');
      expect(notice).not.toContain('undefined');
      expect(notice).not.toContain('Antigravity');
    }
  });

  it('keeps retired setup ids and numbers fail-closed without moving their neighbours', () => {
    expect(retiredCli('mir')).toMatchObject({ label: 'Mir CLI', setupChoice: '19' });
    expect(retiredCli('mira')).toMatchObject({ label: 'Mira App', setupChoice: '12' });
    expect(retiredCli('mir')!.replacement).toBeUndefined();
    expect(retiredCli('mira')!.replacement).toBeUndefined();
    expect(() => resolveCliId('19')).toThrow(/Mir CLI/);
    expect(() => resolveCliId('mir')).toThrow(/Mir CLI/);
    expect(() => resolveCliId('12')).toThrow(/Mira App/);
    expect(() => resolveCliId('mira')).toThrow(/Mira App/);
    expect(resolveCliId('11')).toBe('codex-app');
    expect(resolveCliId('13')).toBe('seed');
    expect(resolveCliId('18')).toBe('relay');
    expect(resolveCliId('20')).toBe('kimi');
  });

  it('a persisted session gets the retired notice rather than a bare unknown adapter', () => {
    expect(() => createCliAdapterSync('mir' as CliId)).toThrow(/Mir CLI.*botmux setup/);
    expect(() => createCliAdapterSync('mira' as CliId)).toThrow(/Mira App.*botmux setup/);
    expect(() => createCliAdapterSync('no-such-cli' as CliId)).toThrow(/Unknown CLI adapter/);
  });

  it('reports exact raw slots by config object identity, without relying on unique app ids', () => {
    const rows = [
      { larkAppId: 'duplicate', larkAppSecret: 's1', cliId: 'claude-code' },
      { larkAppId: 'retired', larkAppSecret: 's2', cliId: 'mir' },
      { larkAppId: 'duplicate', larkAppSecret: 's3', cliId: 'claude-code', disabled: true },
      { larkAppId: 'duplicate', larkAppSecret: 's4', cliId: 'claude-code' },
    ];
    const observed: Array<{ config: unknown; rawIndex: number }> = [];
    const configs = parseBotConfigsFromText(JSON.stringify(rows), (config, rawIndex) => {
      observed.push({ config, rawIndex });
    });
    expect(observed.map(row => row.rawIndex)).toEqual([0, 2, 3]);
    expect(observed.map(row => row.config)).toEqual(configs);
    expect(observed[0]!.config).toBe(configs[0]);
    expect(observed[1]!.config).toBe(configs[1]);
    expect(observed[2]!.config).toBe(configs[2]);
  });
});

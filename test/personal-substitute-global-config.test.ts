import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readGlobalConfig,
  writePersonalSubstituteConfig,
  writePersonalSubstituteMigrationConfig,
} from '../src/global-config.js';

describe('personalSubstitute global persistence', () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-personal-global-'));
    path = join(dir, 'config.json');
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', path);
    writeFileSync(path, JSON.stringify({
      unknownTopLevel: { keep: true },
      personalSubstitute: { enabled: false, futureNested: { keep: true } },
    }));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('atomically replaces known fields while preserving future and unrelated keys', () => {
    const written = writePersonalSubstituteConfig({
      enabled: true,
      targetBotAppId: 'cli_target',
      targets: [{ openId: 'ou_owner' }],
      triggerPrefixes: ['/ai', '!ai'],
      customPrompt: 'Brief answer',
      readOnlyTools: true,
    });
    expect(written).toMatchObject({ enabled: true, targetBotAppId: 'cli_target' });
    expect(readGlobalConfig({ fresh: true }).personalSubstitute).toMatchObject({ enabled: true, targetBotAppId: 'cli_target' });
    const raw = JSON.parse(readFileSync(path, 'utf-8'));
    expect(raw.unknownTopLevel).toEqual({ keep: true });
    expect(raw.personalSubstitute.futureNested).toEqual({ keep: true });
  });

  it('retains the valid unique target when a later hand edit is semantically invalid', () => {
    writePersonalSubstituteConfig({
      enabled: true,
      targetBotAppId: 'cli_target',
      targets: [{ openId: 'ou_owner' }],
      readOnlyTools: true,
    });
    const raw = JSON.parse(readFileSync(path, 'utf-8'));
    raw.personalSubstitute.allowExternal = 'yes';
    writeFileSync(path, JSON.stringify(raw));

    expect(readGlobalConfig({ fresh: true }).personalSubstitute).toMatchObject({
      enabled: true,
      targetBotAppId: 'cli_target',
    });
  });

  it('checks migration target conflicts against the latest document inside the write lock', () => {
    writePersonalSubstituteConfig({
      enabled: true, targetBotAppId: 'cli_b', targets: [{ openId: 'ou_b' }], readOnlyTools: true,
    });
    expect(() => writePersonalSubstituteMigrationConfig({
      enabled: true, targetBotAppId: 'cli_a', targets: [{ openId: 'ou_a' }], readOnlyTools: true,
    })).toThrow('personalSubstitute_target_conflict');
    expect(readGlobalConfig({ fresh: true }).personalSubstitute?.targetBotAppId).toBe('cli_b');

    // The ordinary explicit Settings edit remains the deliberate switch path.
    writePersonalSubstituteConfig({
      enabled: true, targetBotAppId: 'cli_a', targets: [{ openId: 'ou_a' }], readOnlyTools: true,
    });
    expect(readGlobalConfig({ fresh: true }).personalSubstitute?.targetBotAppId).toBe('cli_a');
  });

  it('rejects an invalid enabled write without changing the last valid document', () => {
    const before = readFileSync(path, 'utf-8');
    expect(() => writePersonalSubstituteConfig({ enabled: true })).toThrow('personalSubstitute_target_required');
    expect(readFileSync(path, 'utf-8')).toBe(before);
    expect(readGlobalConfig({ fresh: true }).personalSubstitute).toEqual({ enabled: false });
  });
});

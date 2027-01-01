import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readGlobalConfig,
  writePersonalSubstituteConfig,
  writePersonalSubstituteMigrationConfig,
} from '../src/global-config.js';
import { composeEffectiveSubstituteMode } from '../src/core/personal-substitute-runtime.js';
import type { PersonalSubstituteGlobalConfig } from '../src/core/personal-substitute-config.js';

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

  it('round-trips active hours and rejects malformed schedules without overwriting the last choice', () => {
    const activeHours = { enabled: true, start: '21:00', end: '10:00', weekendAllDay: true };
    writePersonalSubstituteConfig({ enabled: false, activeHours });
    expect(readGlobalConfig({ fresh: true }).personalSubstitute?.activeHours).toEqual(activeHours);
    for (const bad of [null, { ...activeHours, start: '24:00' }, { ...activeHours, additional: [null] }]) {
      expect(() => writePersonalSubstituteConfig({
        enabled: false,
        activeHours: bad as PersonalSubstituteGlobalConfig['activeHours'],
      })).toThrow('invalid_personalSubstitute_activeHours');
      expect(readGlobalConfig({ fresh: true }).personalSubstitute?.activeHours).toEqual(activeHours);
    }
  });

  it('atomically replaces known fields while preserving future and unrelated keys', () => {
    const written = writePersonalSubstituteConfig({
      enabled: true,
      transport: 'platform',
      targetBotAppId: 'cli_target',
      targets: [{ openId: 'ou_owner' }],
      ownerDmStreamingCard: false,
      triggerPrefixes: ['/ai', '!ai'],
      customPrompt: 'Brief answer',
      readOnlyTools: true,
    });
    expect(written).toMatchObject({ enabled: true, targetBotAppId: 'cli_target' });
    expect(readGlobalConfig({ fresh: true }).personalSubstitute).toMatchObject({
      enabled: true, targetBotAppId: 'cli_target', ownerDmStreamingCard: false,
    });
    const raw = JSON.parse(readFileSync(path, 'utf-8'));
    expect(raw.unknownTopLevel).toEqual({ keep: true });
    expect(raw.personalSubstitute.futureNested).toEqual({ keep: true });
    expect(raw.personalSubstitute.transport).toBe('platform');
  });

  it('strips residual retired keys on save while preserving future keys', () => {
    const raw = JSON.parse(readFileSync(path, 'utf-8'));
    Object.assign(raw.personalSubstitute, {
      dutyMode: 'bad', ownerPresencePauseMinutes: 'bad', explicitPrefixBypassesPresencePause: 'bad',
      pauseCommand: null, resumeCommand: [null], keywords: 'bad', progressReminderSec: -1,
      chatScope: 'bad', chats: 'bad', excludedChats: [null], alwaysOnChats: 42,
      dmScope: 'owner_self_only', ownerCommandEnabled: false, ownerCommandChats: ['oc_retired'],
      ownerCommandPrefixes: ['!'], topicGroups: true, topicActiveSessionTrigger: false,
    });
    writeFileSync(path, JSON.stringify(raw));

    expect(() => readGlobalConfig({ fresh: true, strict: true })).not.toThrow();
    writePersonalSubstituteConfig({ enabled: false, customPrompt: 'Updated' });
    const saved = JSON.parse(readFileSync(path, 'utf-8'));
    expect(saved.personalSubstitute).toMatchObject({ enabled: false, customPrompt: 'Updated' });
    expect(saved.personalSubstitute.futureNested).toEqual({ keep: true });
    for (const key of [
      'dutyMode', 'ownerPresencePauseMinutes', 'explicitPrefixBypassesPresencePause',
      'pauseCommand', 'resumeCommand', 'keywords', 'progressReminderSec',
      'chatScope', 'chats', 'excludedChats', 'alwaysOnChats',
      'dmScope', 'ownerCommandEnabled', 'ownerCommandChats', 'ownerCommandPrefixes',
      'topicGroups', 'topicActiveSessionTrigger',
    ]) expect(saved.personalSubstitute).not.toHaveProperty(key);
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

  it('keeps the last valid unique target on hot read and rejects a cold strict read when it disappears', () => {
    writePersonalSubstituteConfig({
      enabled: true,
      targetBotAppId: 'cli_target',
      targets: [{ openId: 'ou_owner' }],
      readOnlyTools: true,
    });
    expect(readGlobalConfig({ fresh: true }).personalSubstitute?.targetBotAppId).toBe('cli_target');
    const raw = JSON.parse(readFileSync(path, 'utf-8'));
    delete raw.personalSubstitute.targetBotAppId;
    writeFileSync(path, JSON.stringify(raw));

    const hot = readGlobalConfig({ fresh: true });
    expect(hot.personalSubstitute?.targetBotAppId).toBe('cli_target');
    expect(composeEffectiveSubstituteMode('cli_other', {
      enabled: true, targets: [{ openId: 'ou_other' }], replyAsOwner: true,
    }, hot.personalSubstitute)?.replyAsOwner).toBe(false);
    expect(() => readGlobalConfig({ fresh: true, strict: true })).toThrow('personalSubstitute_target_required');

    const coldPath = join(dir, 'cold.json');
    writeFileSync(coldPath, JSON.stringify({ personalSubstitute: { enabled: true } }));
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', coldPath);
    expect(() => readGlobalConfig({ fresh: true, strict: true })).toThrow('personalSubstitute_target_required');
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

  it('persists an explicit empty trigger prefix list through writes, fresh reads and strict cold reads', () => {
    writePersonalSubstituteConfig({
      enabled: true,
      targetBotAppId: 'cli_target',
      targets: [{ openId: 'ou_owner' }],
      triggerPrefixes: [],
      groupRequirePrefix: true,
      dmRequirePrefix: true,
    });
    const raw = JSON.parse(readFileSync(path, 'utf-8'));
    expect(raw.personalSubstitute.triggerPrefixes).toEqual([]);

    const fresh = readGlobalConfig({ fresh: true });
    expect(fresh.personalSubstitute?.triggerPrefixes).toEqual([]);
    const strict = readGlobalConfig({ fresh: true, strict: true });
    expect(strict.personalSubstitute?.triggerPrefixes).toEqual([]);
  });

  it('keeps triggerPrefixes absent on disk when a legacy config omits it', () => {
    writePersonalSubstituteConfig({
      enabled: true,
      targetBotAppId: 'cli_target',
      targets: [{ openId: 'ou_owner' }],
      groupRequirePrefix: true,
    });
    const raw = JSON.parse(readFileSync(path, 'utf-8'));
    expect(raw.personalSubstitute).not.toHaveProperty('triggerPrefixes');
    expect(readGlobalConfig({ fresh: true }).personalSubstitute?.triggerPrefixes).toBeUndefined();
  });

  it('rejects an invalid enabled write without changing the last valid document', () => {
    const before = readFileSync(path, 'utf-8');
    expect(() => writePersonalSubstituteConfig({ enabled: true })).toThrow('personalSubstitute_target_required');
    expect(readFileSync(path, 'utf-8')).toBe(before);
    expect(readGlobalConfig({ fresh: true }).personalSubstitute).toEqual({ enabled: false });
  });
});

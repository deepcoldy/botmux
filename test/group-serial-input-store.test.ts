import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import * as registry from '../src/bot-registry.js';
import { groupSerialInputOrOff, normalizeGroupSerialInput, parseGroupSerialInput } from '../src/core/group-serial-input.js';
import { setGroupSerialInput } from '../src/services/group-serial-input-store.js';

it('rejects malformed writes and ignores malformed hand-edited settings', () => {
  for (const value of [null, [], true, {}, { enabled: 'true' }, { enabled: 1 }]) {
    expect(() => parseGroupSerialInput(value)).toThrow('enabled_must_be_boolean_or_others');
  }
  expect(parseGroupSerialInput({ enabled: false })).toBe(false);
  expect(parseGroupSerialInput({ enabled: 'others' })).toBe('others');
  expect(normalizeGroupSerialInput({ oc_a: 'others' })).toEqual({ oc_a: 'others' });
  expect(normalizeGroupSerialInput({ oc_a: true, oc_b: false, oc_c: 'true', bad: true })).toEqual({ oc_a: true, oc_b: false });
});

it('keeps the exact mode in the Dashboard groups-matrix projection', () => {
  expect(groupSerialInputOrOff('others')).toBe('others');
  expect(groupSerialInputOrOff(true)).toBe(true);
  expect(groupSerialInputOrOff(false)).toBe(false);
  expect(groupSerialInputOrOff(undefined)).toBe(false);
});

it('serializes writes, preserves other settings and restores exact per-bot/group switches', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'group-serial-'));
  const configPath = join(dir, 'bots.json');
  vi.stubEnv('BOTS_CONFIG', configPath);
  registry.__testOnly_resetBotRegistry();
  try {
    writeFileSync(configPath, JSON.stringify([
      { larkAppId: 'app-a', larkAppSecret: 'test', cliId: 'codex', groupSerialInput: { oc_existing: true }, groupDefaultModels: { oc_a: { codex: 'custom' } } },
      { larkAppId: 'app-b', larkAppSecret: 'test', cliId: 'codex' },
    ]));
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    await Promise.all([
      setGroupSerialInput('app-a', 'oc_a', true), setGroupSerialInput('app-a', 'oc_b', true),
      setGroupSerialInput('app-b', 'oc_a', true), setGroupSerialInput('app-a', 'oc_a', false),
    ]);
    const disk = () => JSON.parse(readFileSync(configPath, 'utf8'));
    expect(disk()[0].groupSerialInput).toEqual({ oc_existing: true, oc_a: false, oc_b: true });
    expect(disk()[1].groupSerialInput).toEqual({ oc_a: true });
    expect(disk()[0].groupDefaultModels).toEqual({ oc_a: { codex: 'custom' } });
    expect(registry.getBot('app-a').config.groupSerialInput).toEqual(disk()[0].groupSerialInput);
    expect(registry.loadBotConfigs()[0].groupSerialInput).toEqual(disk()[0].groupSerialInput);
    const before = readFileSync(configPath, 'utf8');
    await expect(setGroupSerialInput('app-a', 'not_a_chat', true)).rejects.toThrow('invalid_chat_id');
    await expect(setGroupSerialInput('app-a', 'oc_a', 'true' as any)).rejects.toThrow('enabled_must_be_boolean_or_others');
    expect(readFileSync(configPath, 'utf8')).toBe(before);
  } finally {
    registry.__testOnly_resetBotRegistry();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

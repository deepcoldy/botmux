import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  __testOnly_resetBotRegistry,
  resolveBrandLabel,
  resolveCostDisplay,
  resolveHideLocalAddresses,
  resolveReplyFooterPreferences,
  resolveShowUsageQuota,
  resolveUsageDisplay,
} from '../src/bot-registry.js';

const ENV_KEYS = ['BOTS_CONFIG', 'BOTMUX_BOT_INDEX', 'BOTMUX_LARK_APP_ID', 'BOTMUX_COST_DISPLAY', 'BOTMUX_BRAND_LABEL'] as const;
const saved: Record<string, string | undefined> = {};
let dir: string;

function writeBots(rows: unknown[]): void {
  const file = join(dir, 'bots.json');
  writeFileSync(file, JSON.stringify(rows));
  process.env.BOTS_CONFIG = file;
}

beforeEach(() => {
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  dir = mkdtempSync(join(tmpdir(), 'botmux-disk-row-'));
  __testOnly_resetBotRegistry();
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('disk fallback row selection with duplicate larkAppId rows', () => {
  const rows = [
    { larkAppId: 'app', costDisplay: 'off', brandLabel: 'first', hideLocalAddresses: true, usageDisplay: 'footer', showUsageQuota: false },
    { larkAppId: 'app', disabled: true, costDisplay: 'cny', brandLabel: 'second', usageDisplay: 'off' },
  ];

  it('uses the row at BOTMUX_BOT_INDEX', () => {
    writeBots(rows);
    process.env.BOTMUX_BOT_INDEX = '0';
    expect(resolveCostDisplay('app')).toBe('off');
    expect(resolveBrandLabel('app')).toBe('first');
    expect(resolveHideLocalAddresses('app')).toBe(true);
    expect(resolveUsageDisplay('app')).toBe('footer');
    expect(resolveShowUsageQuota('app')).toBe(false);
    process.env.BOTMUX_BOT_INDEX = '1';
    expect(resolveCostDisplay('app')).toBe('cny');
    expect(resolveBrandLabel('app')).toBe('second');
  });

  it('without an index trusts the only enabled row', () => {
    writeBots(rows);
    expect(resolveCostDisplay('app')).toBe('off');
    expect(resolveBrandLabel('app')).toBe('first');
  });

  it('without an index treats several enabled rows as ambiguous and falls back to env', () => {
    writeBots([
      { larkAppId: 'app', costDisplay: 'usd' },
      { larkAppId: 'app', costDisplay: 'cny' },
    ]);
    expect(resolveCostDisplay('app')).toBe('off');
    process.env.BOTMUX_LARK_APP_ID = 'app';
    process.env.BOTMUX_COST_DISPLAY = 'usd';
    expect(resolveCostDisplay('app')).toBe('usd');
    expect(resolveReplyFooterPreferences('app')).toEqual({});
  });
});

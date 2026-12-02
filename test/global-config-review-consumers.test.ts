import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readGlobalConfig, invalidateGlobalConfigCache } from '../src/global-config.js';
import { isCardBrandLabelEnabled } from '../src/bot-registry.js';
import { contextCompactThreshold, terminalMultiUrl } from '../src/im/lark/card-builder.js';
let dir: string, file: string;
const oldPath = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
const url = 'https://example.test/owned-terminal';
const direct = { url, pc_url: url, android_url: url, ios_url: url };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'r4-config-consumer-')); file = join(dir, 'global.json');
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = file; invalidateGlobalConfigCache();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  if (oldPath === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE; else process.env.BOTMUX_GLOBAL_CONFIG_FILE = oldPath;
  invalidateGlobalConfigCache(); vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true });
});
for (const [name, invoke, expected] of [
  ['brand', () => isCardBrandLabelEnabled(), true],
  ['threshold', () => contextCompactThreshold(), 80],
  ['url', () => terminalMultiUrl(url), direct],
] as const) {
  it(`M5c actual ${name} consumer defaults on bad JSON without weakening strict admission`, () => {
    writeFileSync(file, '{bad-native-consumer');
    expect(invoke).not.toThrow(); expect(invoke()).toEqual(expected); expect(console.warn).toHaveBeenCalled();
    expect(() => readGlobalConfig({ strict: true })).toThrow();
  });
}
it('M5c actual consumers do not seed last-valid config from a valid display read', () => {
  writeFileSync(file, JSON.stringify({ lang: 'en', dashboard: { cardBrandLabel: false, contextCompactThreshold: 55, openTerminalInFeishu: false } }));
  expect(isCardBrandLabelEnabled()).toBe(false); expect(contextCompactThreshold()).toBe(55); expect(terminalMultiUrl(url)).toEqual(direct);
  writeFileSync(file, '{bad-after-native-display'); invalidateGlobalConfigCache();
  expect(() => readGlobalConfig()).toThrow();
});
it('M5c legitimate empty display controls preserve default output', () => {
  writeFileSync(file, '{}');
  expect(isCardBrandLabelEnabled()).toBe(true); expect(contextCompactThreshold()).toBe(80); expect(terminalMultiUrl(url)).toEqual(direct);
  expect(readGlobalConfig({ strict: true })).toEqual({});
});

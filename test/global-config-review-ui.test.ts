import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as global from '../src/global-config.js';
import { registerBot } from '../src/bot-registry.js';
import { v3ExecutionCapacityEnabled } from '../src/workflows/v3/botmux-execution-capacity.js';
let dir: string, path: string;
const originalConfig = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
const A = { lang: 'en', executionConcurrency: { enabled: true, totalPerBot: 3 }, dashboard: { publicReadOnly: true } };
const B = { lang: 'zh', executionConcurrency: { enabled: false, totalPerBot: 7 }, dashboard: { publicReadOnly: false } };
// The predecessor has only the old reader; the same tests reach the new entry
// once implemented instead of failing collection for a missing export.
const convenience = () => (global as typeof global & { readGlobalConfigBestEffort?: () => global.GlobalConfig }).readGlobalConfigBestEffort?.() ?? global.readGlobalConfig();
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'r4-config-ui-')); path = join(dir, 'global.json');
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = path; global.invalidateGlobalConfigCache();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  if (originalConfig === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE; else process.env.BOTMUX_GLOBAL_CONFIG_FILE = originalConfig;
  global.invalidateGlobalConfigCache(); vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true });
});
it('M5c bad JSON convenience defaults and warns without making strict first admission permissive', () => {
  writeFileSync(path, '{broken-global-config');
  expect(convenience).not.toThrow(); expect(convenience()).toEqual({}); expect(console.warn).toHaveBeenCalled();
  registerBot({ larkAppId: 'r4_config_ui', larkAppSecret: '', apiOnly: true, cliId: 'codex', executionConcurrency: { enabled: false } });
  expect(() => global.readGlobalConfig()).toThrow(); expect(() => global.readGlobalConfig({ strict: true })).toThrow();
  expect(() => v3ExecutionCapacityEnabled('r4_config_ui')).toThrow();
});
it('M5c a valid UI read never seeds the strict last-valid snapshot', () => {
  writeFileSync(path, JSON.stringify(A)); expect(convenience().lang).toBe('en');
  writeFileSync(path, '{bad-after-ui-only'); global.invalidateGlobalConfigCache();
  expect(() => global.readGlobalConfig()).toThrow();
});
it('M5c UI reads neither replace nor alias an independently warmed complete strict snapshot', () => {
  writeFileSync(path, JSON.stringify(A)); const original = structuredClone(global.readGlobalConfig());
  writeFileSync(path, JSON.stringify(B)); global.invalidateGlobalConfigCache();
  const ui = convenience(); expect(ui.lang).toBe('zh'); ui.lang = 'en';
  writeFileSync(path, '{bad-after-distinct-ui'); global.invalidateGlobalConfigCache();
  expect(global.readGlobalConfig()).toEqual(original);
  expect(() => global.readGlobalConfig({ strict: true })).toThrow();
});
it('M5c repeated invalid convenience reads return fresh local defaults and never publish capacity', () => {
  writeFileSync(path, '{broken-repeat'); const first = convenience(), second = convenience();
  expect(first).toEqual({}); expect(second).toEqual({}); expect(first).not.toBe(second);
  expect(Object.hasOwn(first, 'executionConcurrency')).toBe(false);
  global.invalidateGlobalConfigCache(); expect(() => global.readGlobalConfig()).toThrow();
});
it('M5c convenience file-read failure warns and cannot authorize writer or merge defaults', () => {
  const write = path; path = dir; process.env.BOTMUX_GLOBAL_CONFIG_FILE = path;
  expect(convenience()).toEqual({}); expect(console.warn).toHaveBeenCalled();
  expect(() => global.mergeGlobalConfig({ lang: 'zh' })).toThrow();
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = write; writeFileSync(write, '{writer-corrupt');
  expect(convenience()).toEqual({}); expect(() => global.mergeGlobalConfig({ lang: 'zh' })).toThrow();
  expect(readFileSync(write, 'utf8')).toBe('{writer-corrupt');
});
it('M5c legitimate convenience and strict writer controls keep typed locale behavior', () => {
  writeFileSync(path, JSON.stringify({ lang: 'en', dashboard: { publicReadOnly: 'not-boolean' } }));
  const ui = convenience(); expect(ui.lang).toBe('en'); expect(ui.dashboard?.publicReadOnly).toBeUndefined();
  global.mergeGlobalConfig({ lang: 'zh' }); expect(global.readGlobalConfig({ strict: true }).lang).toBe('zh');
});

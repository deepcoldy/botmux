import './helpers/require-fenced-data-dir.js';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isBunRuntime } from './helpers/ts-runner.js';

// Count real reads of the temporary config while leaving every other filesystem
// operation intact. Bun needs its own module-mock publication for named imports.
const originalReadFileSync = fs.readFileSync;
let observedPath: string | undefined;
let configReadCount = 0;
fs.readFileSync = ((path: unknown, ...args: unknown[]) => {
  if (observedPath !== undefined && String(path) === observedPath) configReadCount++;
  return (originalReadFileSync as (...args: unknown[]) => unknown)(path, ...args);
}) as typeof fs.readFileSync;
syncBuiltinESMExports();
let restoreBunModuleMock: (() => void) | undefined;
if (isBunRuntime()) {
  const bunTestModule = 'bun:test';
  const { mock } = await import(bunTestModule);
  mock.module('node:fs', () => ({ ...fs, default: fs }));
  restoreBunModuleMock = () => mock.restore();
}
const globalConfig = await import('../src/global-config.js');

const originalConfigPath = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), 'botmux-global-config-display-cache-'));
  file = join(dir, 'config.json');
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = file;
  observedPath = file;
  configReadCount = 0;
  globalConfig.invalidateGlobalConfigCache();
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

afterEach(() => {
  globalConfig.invalidateGlobalConfigCache();
  observedPath = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalConfigPath === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  else process.env.BOTMUX_GLOBAL_CONFIG_FILE = originalConfigPath;
  fs.rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  fs.readFileSync = originalReadFileSync;
  syncBuiltinESMExports();
  restoreBunModuleMock?.();
});

it('bounds display reads with a TTL and observes later updates without changing strict reads', () => {
  fs.writeFileSync(file, JSON.stringify({ lang: 'en', dashboard: { contextCompactThreshold: 55 } }));
  const first = globalConfig.readGlobalConfigBestEffort();
  for (let index = 0; index < 5; index++) {
    expect(globalConfig.readGlobalConfigBestEffort()).toEqual(first);
  }
  expect(configReadCount).toBe(1);

  // Simulate another process replacing the file. The display cache is allowed
  // to remain stale briefly, while a strict read must still observe the file.
  fs.writeFileSync(file, JSON.stringify({ lang: 'zh', dashboard: { contextCompactThreshold: 65 } }));
  expect(globalConfig.readGlobalConfigBestEffort().lang).toBe('en');
  expect(configReadCount).toBe(1);
  expect(globalConfig.readGlobalConfig({ strict: true }).lang).toBe('zh');
  expect(configReadCount).toBe(2);
  expect(globalConfig.readGlobalConfigBestEffort().lang).toBe('en');
  expect(configReadCount).toBe(2);

  // Deliberately go well beyond any short display TTL instead of pinning its
  // exact duration: a subsequent display read must refresh from the real file.
  vi.advanceTimersByTime(60_000);
  expect(globalConfig.readGlobalConfigBestEffort()).toMatchObject({
    lang: 'zh',
    dashboard: { contextCompactThreshold: 65 },
  });
  expect(configReadCount).toBe(3);
});

it('bounds repeated invalid display reads and warnings without seeding strict last-valid state', () => {
  fs.writeFileSync(file, '{broken-display-config');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const values = Array.from({ length: 6 }, () => globalConfig.readGlobalConfigBestEffort());
  for (const value of values) {
    expect(value).toEqual({});
    expect(value).not.toHaveProperty('executionConcurrency');
  }
  expect(new Set(values).size).toBe(values.length);
  expect(configReadCount).toBe(1);
  expect(warn).toHaveBeenCalledTimes(1);

  vi.advanceTimersByTime(60_000);
  expect(globalConfig.readGlobalConfigBestEffort()).toEqual({});
  expect(configReadCount).toBe(2);
  expect(warn).toHaveBeenCalledTimes(2);

  // Display failures are not a valid empty/capacity-off admission document and
  // do not make either strict or ordinary authority reads permissive.
  expect(() => globalConfig.readGlobalConfig({ strict: true })).toThrow();
  expect(configReadCount).toBe(3);
  expect(() => globalConfig.readGlobalConfig()).toThrow();
  expect(configReadCount).toBe(4);
});

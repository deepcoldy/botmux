import { configExpect } from './execution-capacity-config-expect.js';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { configChildHome, runConfigChild } from './execution-capacity-config-child.js';
import { CONFIG_APP, CONFIG_BOTS, configBotJson } from './execution-capacity-config-cases.js';

type Event = { kind: string; pid: number; stage?: string; botIndex?: number | null; totalPerBot?: number; elapsedMs?: number };
type Startup = { pid: number; entry: string; mode: string; code: number; events: Event[];
  monitors: Array<{ file: string; functions: string[]; upstreamSHA256: string; instrumentedSHA256: string }> };
export function startup(entry: string, mode: 'armed' | 'unarmed', label: string, global: unknown, bot = CONFIG_BOTS[0].config, fault?: 'invalid-json' | 'read-error') {
  const owned = configChildHome(label);
  try {
    if (fault === 'invalid-json') writeFileSync(owned.env.BOTMUX_GLOBAL_CONFIG_FILE!, '{"executionConcurrency":');
    else if (fault === 'read-error') mkdirSync(owned.env.BOTMUX_GLOBAL_CONFIG_FILE!);
    else writeFileSync(owned.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify(global));
    writeFileSync(owned.env.BOTS_CONFIG!, configBotJson(bot));
    owned.env.BOTMUX_BOT_INDEX = '0';
    owned.env.BOTMUX_API_PORT = '19879'; // validated but never bound: no socket call is permitted
    owned.env.BOTMUX_API_ONLY_BOT = CONFIG_APP;
    delete owned.env.BOTMUX_CORE_ONLY;
    if (process.env.BOTMUX_CONFIG_EVIDENCE_DIR) owned.env.BOTMUX_CONFIG_MONITOR_DIR = join(process.env.BOTMUX_CONFIG_EVIDENCE_DIR, label + '.monitors');
    const native = runConfigChild('startup', [entry, mode], owned.env, label);
    expect(native.error, native.stderr).toBeUndefined(); expect(native.signal, native.stderr).toBeNull();
    const line = native.stdout.split('\n').find(row => row.startsWith('CONFIG_STARTUP_NATIVE '));
    expect(line, native.stdout + native.stderr).toBeDefined();
    const result = JSON.parse(line!.slice('CONFIG_STARTUP_NATIVE '.length)) as Startup;
    expect(result.pid).not.toBe(process.pid);
    expect(result.events.some(row => row.kind === 'bootstrap')).toBe(true);
    configExpect(native.stderr, 'fixture/production errors are retained separately from capacity assertion failures').not.toMatch(/CONFIG_MONITOR_SETUP|CONFIG_UNEXPECTED_NETWORK|CONFIG_UNEXPECTED_LISTEN|CONFIG_UNEXPECTED_SUBPROCESS/);
    return { native, result };
  } finally { rmSync(owned.root, { recursive: true, force: true }); }
}
export function count(result: Startup, kind: string) { return result.events.filter(row => row.kind === kind).length; }
export function assertNoWorkerEffects(result: Startup) {
  configExpect(count(result, 'worker-init')).toBe(0); configExpect(count(result, 'restore')).toBe(0);
  configExpect(count(result, 'spawn')).toBe(0);
  configExpect(count(result, 'unexpected-subprocess')).toBe(0);
  configExpect(count(result, 'unexpected-network')).toBe(0); configExpect(count(result, 'unexpected-listen')).toBe(0);
}
export function monitorAdequacy(result: Startup) {
  const found = result.monitors.flatMap(row => row.functions).sort();
  expect(found).toEqual(['assertSqliteSupported', 'initWorkerPool', 'restoreActiveSessions', 'spawnWorker'].sort());
  for (const row of result.monitors) {
    expect(row.upstreamSHA256).toMatch(/^[0-9a-f]{64}$/); expect(row.instrumentedSHA256).not.toBe(row.upstreamSHA256);
  }
}

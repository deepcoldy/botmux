import './helpers/require-fenced-data-dir.js';
import { r5Expect } from './helpers/execution-capacity-r5-expect.js';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { r5ChildHome, runR5Child } from './helpers/execution-capacity-r5-child.js';
import { R5_APP, R5_BAD, R5_BOTS, R5_G2, r5BotJson } from './helpers/execution-capacity-r5-cases.js';

type Event = { kind: string; pid: number; stage?: string; botIndex?: number | null; totalPerBot?: number; elapsedMs?: number };
type Startup = { pid: number; entry: string; mode: string; code: number; events: Event[];
  monitors: Array<{ file: string; functions: string[]; upstreamSHA256: string; instrumentedSHA256: string }> };
function startup(entry: string, mode: 'armed' | 'unarmed', label: string, global: unknown, bot = R5_BOTS[0].config, fault?: 'invalid-json' | 'read-error') {
  const owned = r5ChildHome(label);
  try {
    if (fault === 'invalid-json') writeFileSync(owned.env.BOTMUX_GLOBAL_CONFIG_FILE!, '{"executionConcurrency":');
    else if (fault === 'read-error') mkdirSync(owned.env.BOTMUX_GLOBAL_CONFIG_FILE!);
    else writeFileSync(owned.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify(global));
    writeFileSync(owned.env.BOTS_CONFIG!, r5BotJson(bot));
    owned.env.BOTMUX_BOT_INDEX = '0';
    owned.env.BOTMUX_API_PORT = '19879'; // validated but never bound: no socket call is permitted
    owned.env.BOTMUX_API_ONLY_BOT = R5_APP;
    delete owned.env.BOTMUX_CORE_ONLY;
    if (process.env.BOTMUX_R5_EVIDENCE_DIR) owned.env.BOTMUX_R5_MONITOR_DIR = join(process.env.BOTMUX_R5_EVIDENCE_DIR, label + '.monitors');
    const native = runR5Child('startup', [entry, mode], owned.env, label);
    expect(native.error, native.stderr).toBeUndefined(); expect(native.signal, native.stderr).toBeNull();
    const line = native.stdout.split('\n').find(row => row.startsWith('R5_STARTUP_NATIVE '));
    expect(line, native.stdout + native.stderr).toBeDefined();
    const result = JSON.parse(line!.slice('R5_STARTUP_NATIVE '.length)) as Startup;
    expect(result.pid).not.toBe(process.pid);
    expect(result.events.some(row => row.kind === 'bootstrap')).toBe(true);
    r5Expect(native.stderr, 'fixture/production errors are retained, not behavioral capacity RED').not.toMatch(/R5_MONITOR_SETUP|R5_UNEXPECTED_NETWORK|R5_UNEXPECTED_LISTEN|R5_UNEXPECTED_SUBPROCESS/);
    return { native, result };
  } finally { rmSync(owned.root, { recursive: true, force: true }); }
}
function count(result: Startup, kind: string) { return result.events.filter(row => row.kind === kind).length; }
function assertNoWorkerEffects(result: Startup) {
  r5Expect(count(result, 'worker-init')).toBe(0); r5Expect(count(result, 'restore')).toBe(0);
  r5Expect(count(result, 'spawn')).toBe(0);
  r5Expect(count(result, 'unexpected-subprocess')).toBe(0);
  r5Expect(count(result, 'unexpected-network')).toBe(0); r5Expect(count(result, 'unexpected-listen')).toBe(0);
}
function monitorAdequacy(result: Startup) {
  const found = result.monitors.flatMap(row => row.functions).sort();
  expect(found).toEqual(['assertSqliteSupported', 'initWorkerPool', 'restoreActiveSessions', 'spawnWorker'].sort());
  for (const row of result.monitors) {
    expect(row.upstreamSHA256).toMatch(/^[0-9a-f]{64}$/); expect(row.instrumentedSHA256).not.toBe(row.upstreamSHA256);
  }
}

describe('R5 strict startup through three existing real entrypoints', () => {
  for (const entry of ['index-daemon', 'core-only', 'direct'] as const) {
    const bots = entry === 'core-only' ? R5_BOTS.slice(0, 1) : R5_BOTS.slice(0, 6);
    // The actual core-only entry synthesizes its own Bot and intentionally
    // ignores BOTS_CONFIG. Do not pretend its synthetic Bot has null overrides.
    for (const bot of bots) {
      it(`R5 S invalid fresh ${entry} Bot ${bot.id} exits named error before init restore spawn`, () => {
        const { native, result } = startup(entry, 'armed', `S-bad-${entry}-${bot.id}`, { executionConcurrency: R5_BAD }, bot.config);
        r5Expect(native.status, native.stdout + native.stderr).toBe(1);
        r5Expect(native.stderr).toMatch(/executionConcurrency\.totalPerBot/);
        r5Expect(count(result, 'valid-startup-seam'), 'invalid candidate must never reach the post-guard legal seam').toBe(0);
        r5Expect(count(result, 'sqlite-preflight')).toBe(0);
        assertNoWorkerEffects(result);
      });
    }
    it(`R5 S invalid disabled global ${entry} is still invalid before init restore spawn`, () => {
      const { native, result } = startup(entry, 'armed', `S-disabled-invalid-${entry}`,
        { executionConcurrency: { enabled: false, totalPerBot: 'typo' } }, R5_BOTS[1].config);
      r5Expect(native.status, native.stdout + native.stderr).toBe(1);
      r5Expect(native.stderr).toMatch(/executionConcurrency\.totalPerBot/);
      r5Expect(count(result, 'valid-startup-seam')).toBe(0); r5Expect(count(result, 'sqlite-preflight')).toBe(0);
      assertNoWorkerEffects(result);
    });
    for (const fault of ['invalid-json', 'read-error'] as const) {
      it(`R5 S ${fault} ${entry} is not legal empty config at startup`, () => {
        const { native, result } = startup(entry, 'armed', `S-file-${fault}-${entry}`, {}, undefined, fault);
        r5Expect(native.status, native.stdout + native.stderr).toBe(1);
        r5Expect(native.stderr, 'the actual file failure must be named').toMatch(/config\.json/);
        r5Expect(count(result, 'valid-startup-seam')).toBe(0); r5Expect(count(result, 'sqlite-preflight')).toBe(0);
        assertNoWorkerEffects(result);
      });
    }
    for (const [id, global] of [
      ['unset', {}], ['disabled', { executionConcurrency: { enabled: false } }],
      ['zero', { executionConcurrency: { enabled: true, defaultPerInitiator: 0, totalPerBot: 0 } }],
      ['null', { executionConcurrency: { enabled: true, defaultPerInitiator: null, totalPerBot: null } }],
      ['valid-G2', R5_G2],
    ] as const) {
      it(`R5 P legal ${id} ${entry} reaches named controlled post-guard startup seam`, () => {
        const { native, result } = startup(entry, 'armed', `S-legal-${id}-${entry}`, global, R5_BOTS[1].config);
        expect(native.status, native.stderr).toBe(0); monitorAdequacy(result);
        const [seam] = result.events.filter(row => row.kind === 'valid-startup-seam');
        expect(count(result, 'valid-startup-seam')).toBe(1);
        expect(seam.stage).toBe('after-execution-concurrency-startup-guard');
        expect(seam.botIndex).toBe(entry === 'direct' || entry === 'index-daemon' ? 0 : null);
        expect(native.stdout).toContain('R5_CONTROLLED_VALID_STARTUP_SEAM');
        expect(count(result, 'sqlite-preflight')).toBe(0); assertNoWorkerEffects(result);
      });
    }
    it(`R5 P unarmed ${entry} matches carrier-free through existing SQLite preflight port`, () => {
      const { native, result } = startup(entry, 'unarmed', `S-unarmed-${entry}`, R5_G2, R5_BOTS[1].config);
      expect(native.status, native.stderr).toBe(0); monitorAdequacy(result);
      expect(count(result, 'valid-startup-seam')).toBe(0);
      expect(count(result, 'sqlite-preflight')).toBe(1);
      expect(native.stdout).toContain('R5_SQLITE_PREFLIGHT_PORT_REACHED'); assertNoWorkerEffects(result);
    });
  }
  it('R5 S direct startup strictly rechecks current invalid file despite warm valid TTL cache', () => {
    const { native, result } = startup('direct-warm', 'armed', 'S-warm-cache-invalid-direct', R5_G2, R5_BOTS[1].config);
    expect(count(result, 'warmed-valid')).toBe(1);
    expect(result.events.find(row => row.kind === 'warmed-valid')?.totalPerBot).toBe(5);
    expect(count(result, 'candidate-replaced-invalid')).toBe(1);
    r5Expect(native.status, native.stdout + native.stderr).toBe(1);
    r5Expect(native.stderr).toMatch(/executionConcurrency/);
    r5Expect(count(result, 'valid-startup-seam')).toBe(0); r5Expect(count(result, 'sqlite-preflight')).toBe(0);
    assertNoWorkerEffects(result);
  });
  it('R5 S preloaded direct startup rejects invalid current file inside verified warm TTL', () => {
    const { native, result } = startup('direct-preloaded-warm', 'armed', 'S-preloaded-warm-cache-invalid-direct', R5_G2, R5_BOTS[1].config);
    monitorAdequacy(result);
    expect(count(result, 'warmed-valid')).toBe(1);
    expect(result.events.find(row => row.kind === 'warmed-valid')?.totalPerBot).toBe(5);
    expect(count(result, 'candidate-replaced-invalid')).toBe(1);
    const windows = result.events.filter(row => row.kind === 'cache-window-before-call');
    expect(windows).toHaveLength(1);
    // The elapsed value upper-bounds the real cache age: priming was a fresh
    // real read after invalidation, and startDaemon's strict check is synchronous.
    // A missing/expired warm window is fixture inadequacy, not a mutant kill.
    expect(windows[0].elapsedMs).toBeGreaterThanOrEqual(0);
    expect(windows[0].elapsedMs).toBeLessThan(2000);
    r5Expect(native.status, native.stdout + native.stderr).toBe(1);
    r5Expect(native.stderr).toMatch(/executionConcurrency\.totalPerBot/);
    r5Expect(count(result, 'valid-startup-seam')).toBe(0);
    r5Expect(count(result, 'sqlite-preflight')).toBe(0);
    assertNoWorkerEffects(result);
  });
});

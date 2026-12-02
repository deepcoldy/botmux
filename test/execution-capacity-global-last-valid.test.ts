import './helpers/require-fenced-data-dir.js';
import { r5Expect } from './helpers/execution-capacity-r5-expect.js';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readGlobalConfig, invalidateGlobalConfigCache } from '../src/global-config.js';
import { parseBotConfigsFromText } from '../src/bot-registry.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { R5_BAD, R5_BOTS, R5_G1, R5_G2, R5_G4, r5BotJson, r5Json } from './helpers/execution-capacity-r5-cases.js';
import { r5ChildHome, runR5Child } from './helpers/execution-capacity-r5-child.js';

let owned: ReturnType<typeof r5ChildHome>;
let clock: number;
let warnings: ReturnType<typeof vi.spyOn>;
let errors: ReturnType<typeof vi.spyOn>;
function write(value: unknown) { writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify(value)); }
function advanceTtl() { clock += 2100; }
function diagnostics(): string { return [...warnings.mock.calls, ...errors.mock.calls].flat().map(String).join('\n'); }
function realPolicy(global: ReturnType<typeof readGlobalConfig>, config: (typeof R5_BOTS)[number]['config']) {
  const [bot] = parseBotConfigsFromText(r5BotJson(config));
  return resolveExecutionConcurrencyPolicy(global.executionConcurrency, bot.executionConcurrency);
}
beforeEach(() => {
  owned = r5ChildHome('last-valid');
  vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', owned.env.BOTMUX_GLOBAL_CONFIG_FILE!);
  clock = 10_000;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  warnings = vi.spyOn(console, 'warn'); errors = vi.spyOn(console, 'error');
  invalidateGlobalConfigCache();
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); invalidateGlobalConfigCache();
  rmSync(owned.root, { recursive: true, force: true });
});

describe('R5 last-valid snapshot is not the two-second cache', () => {
  for (const bot of R5_BOTS) {
    it(`R5 L G1 G2 invalid G3 TTL invalidate and valid G4 with Bot ${bot.id}`, () => {
      write(R5_G1);
      const g1 = structuredClone(readGlobalConfig()); expect(g1.executionConcurrency?.totalPerBot).toBe(3);
      write(R5_G2); advanceTtl();
      const g2 = structuredClone(readGlobalConfig()); expect(g2).toEqual(R5_G2); expect(g2).not.toEqual(g1);
      const p2 = realPolicy(g2, bot.config);
      expect(p2).toMatchObject({ enabled: bot.enabled, defaultPerInitiator: bot.defaultPerInitiator,
        totalPerBot: bot.totalPerBot, perInitiator: { ou_special: bot.special, ou_global_only: 1 } });
      write({ ...R5_G1, executionConcurrency: R5_BAD });
      expect(readGlobalConfig()).toEqual(g2); // still inside G2's ordinary TTL
      const samples: unknown[] = [];
      for (const step of ['invalidate', 'ttl', 'invalidate-again', 'ttl-again'] as const) {
        if (step.startsWith('invalidate')) invalidateGlobalConfigCache(); else advanceTtl();
        const actual = readGlobalConfig();
        const p = realPolicy(actual, bot.config);
        samples.push({ step, global: actual, policy: p });
        r5Expect(actual, `${step}: keep the most recent complete valid revision, not G1 or a zero fallback`).toEqual(g2);
        r5Expect(p, `${step}: mixed-Bot policy must remain exactly G2`).toEqual(p2);
      }
      r5Expect(diagnostics(), 'invalid capacity must be named and observable').toMatch(/executionConcurrency\.totalPerBot/);
      write(R5_G4); advanceTtl();
      const g4 = readGlobalConfig(); expect(g4).toEqual(R5_G4);
      expect(realPolicy(g4, bot.config)).toEqual(resolveExecutionConcurrencyPolicy(R5_G4.executionConcurrency, bot.config));
      console.log('R5_LAST_VALID ' + r5Json({ bot: bot.id, samples, g4 }));
    });
  }
  it('R5 L independent config paths cannot borrow another path last-good across eviction', () => {
    const a = owned.env.BOTMUX_GLOBAL_CONFIG_FILE!;
    const b = a.replace('config.json', 'other-config.json');
    write(R5_G2); const a2 = structuredClone(readGlobalConfig());
    writeFileSync(b, JSON.stringify({ executionConcurrency: R5_BAD }));
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', b);
    let freshError: unknown;
    try { readGlobalConfig(); } catch (error) { freshError = error; }
    r5Expect(String(freshError), 'B has never been valid and must not borrow A').toMatch(/executionConcurrency\.totalPerBot/);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', a);
    write({ executionConcurrency: R5_BAD }); invalidateGlobalConfigCache();
    r5Expect(readGlobalConfig(), 'eviction/invalidation of the short cache must not erase A2').toEqual(a2);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', b);
    write(R5_G1); invalidateGlobalConfigCache(); const b1 = structuredClone(readGlobalConfig()); expect(b1).toEqual(R5_G1);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', a);
    write(R5_G4); invalidateGlobalConfigCache(); const a4 = structuredClone(readGlobalConfig()); expect(a4).toEqual(R5_G4);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', b);
    write({ executionConcurrency: R5_BAD }); advanceTtl();
    r5Expect(readGlobalConfig(), 'B retains its own B1, never A4').toEqual(b1);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', a);
    write({ executionConcurrency: R5_BAD }); advanceTtl();
    r5Expect(readGlobalConfig(), 'A independently retains A4').toEqual(a4);
  });
  for (const fault of ['invalid-json', 'read-error'] as const) {
    it(`R5 L fresh ${fault} is not legal empty global config`, () => {
      writeFileSync(owned.env.BOTS_CONFIG!, r5BotJson());
      if (fault === 'invalid-json') writeFileSync(owned.env.BOTMUX_GLOBAL_CONFIG_FILE!, '{"executionConcurrency":');
      else mkdirSync(owned.env.BOTMUX_GLOBAL_CONFIG_FILE!); // deterministic real EISDIR, independent of UID permissions
      const native = runR5Child('reader', [owned.env.BOTS_CONFIG!], owned.env, `L-fresh-${fault}`);
      expect(native.error).toBeUndefined(); expect(native.signal).toBeNull();
      r5Expect(native.status, native.stdout + native.stderr).toBe(1);
      r5Expect(native.stdout).toMatch(/"phase":"refused"/);
      r5Expect(native.stderr, 'file failure must be named, not silently treated as {}').toMatch(/config\.json/);
    });
    it(`R5 L hot ${fault} retains G2 through TTL and invalidate then accepts G4`, () => {
      write(R5_G1); readGlobalConfig(); write(R5_G2); advanceTtl(); const g2 = structuredClone(readGlobalConfig());
      if (fault === 'invalid-json') writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, '{"executionConcurrency":');
      else { rmSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!); mkdirSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!); }
      invalidateGlobalConfigCache(); r5Expect(readGlobalConfig()).toEqual(g2);
      advanceTtl(); r5Expect(readGlobalConfig()).toEqual(g2);
      invalidateGlobalConfigCache(); r5Expect(readGlobalConfig()).toEqual(g2);
      r5Expect(diagnostics()).toMatch(/config\.json/);
      if (fault === 'read-error') rmSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, { recursive: true });
      write(R5_G4); advanceTtl(); expect(readGlobalConfig()).toEqual(R5_G4);
    });
  }
  for (const [id, value, expected] of [
    ['missing', undefined, { enabled: false, defaultPerInitiator: Infinity, totalPerBot: Infinity }],
    ['unset', {}, { enabled: false, defaultPerInitiator: Infinity, totalPerBot: Infinity }],
    ['disabled', { executionConcurrency: { enabled: false } }, { enabled: false, defaultPerInitiator: Infinity, totalPerBot: Infinity }],
    ['zero', { executionConcurrency: { enabled: true, defaultPerInitiator: 0, totalPerBot: 0 } }, { enabled: true, defaultPerInitiator: 0, totalPerBot: 0 }],
    ['null', { executionConcurrency: { enabled: true, defaultPerInitiator: null, totalPerBot: null } }, { enabled: true, defaultPerInitiator: Infinity, totalPerBot: Infinity }],
    ['unlimited', { executionConcurrency: { enabled: true, defaultPerInitiator: 'unlimited', totalPerBot: 'unlimited' } }, { enabled: true, defaultPerInitiator: Infinity, totalPerBot: Infinity }],
  ] as const) {
    it(`R5 P fresh legal ${id} global stays accepted by real reader and resolver`, () => {
      if (value !== undefined) writeFileSync(owned.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify(value));
      writeFileSync(owned.env.BOTS_CONFIG!, r5BotJson());
      const native = runR5Child('reader', [owned.env.BOTS_CONFIG!], owned.env, `L-legal-${id}`);
      expect(native.error).toBeUndefined(); expect(native.status, native.stderr).toBe(0);
      const line = native.stdout.split('\n').find(row => row.startsWith('R5_FRESH_READER '));
      expect(line).toBeDefined();
      const output = JSON.parse(line!.slice('R5_FRESH_READER '.length));
      expect(output.phase).toBe('resolved');
      expect(output.policy).toMatchObject(JSON.parse(r5Json(expected)));
    });
  }
});

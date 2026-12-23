import './helpers/require-fenced-data-dir.js';
import { configExpect } from './helpers/execution-capacity-config-expect.js';
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configChildHome } from './helpers/execution-capacity-config-child.js';
import { CONFIG_G2, configJson } from './helpers/execution-capacity-config-cases.js';
const io = vi.hoisted(() => ({ path: '', events: [] as Array<{ op: string; path: string }>, failRead: false }));
vi.mock('node:fs', async original => {
  const actual = await original<typeof import('node:fs')>();
  const matches = (path: unknown) => typeof path === 'string' && io.path && (path === io.path || path.startsWith(io.path + '.') || io.path.startsWith(path + '/'));
  const named = {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      if (args[0] === io.path) {
        io.events.push({ op: 'read', path: String(args[0]) });
        if (io.failRead) {
          io.events.push({ op: 'read-fault-EIO', path: String(args[0]) });
          throw Object.assign(new Error('CONFIG owned-config read failure'), { code: 'EIO' });
        }
      }
      return actual.readFileSync(...args);
    },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      if (matches(args[0])) io.events.push({ op: 'write', path: String(args[0]) });
      return actual.writeFileSync(...args);
    },
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (matches(args[0]) || matches(args[1])) io.events.push({ op: 'rename', path: String(args[1]) });
      return actual.renameSync(...args);
    },
    mkdirSync: (...args: Parameters<typeof actual.mkdirSync>) => {
      if (matches(args[0])) io.events.push({ op: 'mkdir', path: String(args[0]) });
      return actual.mkdirSync(...args);
    },
  };
  return { ...named, default: named };
});
import { readGlobalConfig, invalidateGlobalConfigCache, mergeGlobalConfig } from '../src/global-config.js';
let owned: ReturnType<typeof configChildHome>;
function snapshot(path: string) {
  const s = fs.statSync(path);
  return { bytes: fs.readFileSync(path, 'utf8'), mode: s.mode, ino: s.ino, size: s.size, mtimeMs: s.mtimeMs,
    ctimeMs: s.ctimeMs, directoryEntries: fs.readdirSync(dirname(path)).sort() };
}
function writes() { return io.events.filter(event => ['write', 'rename', 'mkdir'].includes(event.op)); }
function runPatch(patch: unknown) {
  let error: unknown;
  try { mergeGlobalConfig(patch as Parameters<typeof mergeGlobalConfig>[0]); } catch (caught) { error = caught; }
  return error;
}
beforeEach(() => {
  io.path = ''; io.events.splice(0); io.failRead = false;
  owned = configChildHome('merge');
  vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', owned.env.BOTMUX_GLOBAL_CONFIG_FILE!);
  vi.stubEnv('BOTMUX_COORDINATION_MODE', '');
  fs.writeFileSync(owned.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify({ ...CONFIG_G2, futureKey: { sentinel: 'synthetic-unknown-key' } }), { mode: 0o600 });
  invalidateGlobalConfigCache();
});
afterEach(() => {
  io.failRead = false; io.path = ''; io.events.splice(0);
  vi.unstubAllEnvs(); invalidateGlobalConfigCache();
  fs.rmSync(owned.root, { recursive: true, force: true });
});

describe('merge validates before tmp cache and rename', () => {
  for (const [id, bad] of [
    ['negative-creator', { enabled: true, defaultPerInitiator: -1 }],
    ['total-typo', { enabled: true, totalPerBot: 'typo' }],
    ['disabled-still-invalid', { enabled: false, totalPerBot: 'typo' }],
    ['invalid-enabled', { enabled: 'no' }],
    ['bad-initiator', { enabled: true, perInitiator: { ou_special: -1 } }],
    ['invalid-wait', { enabled: true, maxWaitMs: 0 }],
  ] as const) {
    it(`invalid ${id} patch leaves all file cache tmp rename state unchanged`, () => {
      const path = owned.env.BOTMUX_GLOBAL_CONFIG_FILE!;
      const warm = structuredClone(readGlobalConfig()); expect(warm).toEqual(CONFIG_G2);
      const before = snapshot(path);
      io.path = path; io.events.splice(0);
      const error = runPatch({ executionConcurrency: bad });
      const afterWrites = writes();
      const readCount = io.events.filter(event => event.op === 'read').length;
      const afterCache = readGlobalConfig();
      const additionalCacheReads = io.events.filter(event => event.op === 'read').length - readCount;
      io.path = ''; const after = snapshot(path);
      console.log('CONFIG_INVALID_MERGE ' + configJson({ id, error: error instanceof Error ? error.message : error, io: afterWrites, additionalCacheReads, afterCache }));
      configExpect(error, 'malformed capacity must be rejected before any writer effect').toBeInstanceOf(Error);
      configExpect(String(error)).toMatch(/executionConcurrency/);
      configExpect(afterWrites).toEqual([]);
      configExpect(after).toEqual(before);
      configExpect(afterCache).toEqual(warm);
      configExpect(additionalCacheReads, 'invalid patch must not invalidate the warm read cache').toBe(0);
    });
  }
  it('invalid first patch must not create its missing directory or tmp file', () => {
    const path = join(owned.env.HOME!, 'absent-parent', 'inner', 'config.json');
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', path);
    io.path = path; io.events.splice(0);
    const before = fs.readdirSync(owned.env.HOME!).sort();
    const error = runPatch({ executionConcurrency: { enabled: true, totalPerBot: -1 } });
    const actualWrites = writes(); io.path = '';
    configExpect(String(error)).toMatch(/executionConcurrency\.totalPerBot/);
    configExpect(actualWrites).toEqual([]);
    configExpect(fs.existsSync(dirname(path))).toBe(false);
    configExpect(fs.readdirSync(owned.env.HOME!).sort()).toEqual(before);
  });
  for (const fault of ['invalid-json', 'read-error'] as const) {
    it(`${fault} current file is not {} for merge and must preserve warm G2`, () => {
      const path = owned.env.BOTMUX_GLOBAL_CONFIG_FILE!;
      const warm = structuredClone(readGlobalConfig()); expect(warm).toEqual(CONFIG_G2);
      if (fault === 'invalid-json') fs.writeFileSync(path, '{"executionConcurrency":');
      const before = snapshot(path);
      io.path = path; io.events.splice(0); io.failRead = fault === 'read-error';
      const error = runPatch({ executionConcurrency: { enabled: true, totalPerBot: 9 } });
      const readFaultHitsDuringMerge = io.events.filter(event => event.op === 'read-fault-EIO').length;
      if (fault === 'read-error') expect(readFaultHitsDuringMerge, 'the owned EIO port must actually be reached by the real merge reader').toBe(1);
      const actualWrites = writes();
      const beforeCacheReads = io.events.filter(event => event.op === 'read').length;
      const cache = readGlobalConfig();
      const additionalCacheReads = io.events.filter(event => event.op === 'read').length - beforeCacheReads;
      io.failRead = false; io.path = '';
      console.log('CONFIG_FILE_FAILURE_MERGE ' + configJson({ fault, readFaultHitsDuringMerge, error: error instanceof Error ? error.message : error, io: actualWrites, additionalCacheReads, cache }));
      configExpect(error, 'bad current file cannot be replaced using a fabricated empty object').toBeInstanceOf(Error);
      configExpect(actualWrites).toEqual([]);
      configExpect(snapshot(path)).toEqual(before);
      configExpect(cache).toEqual(warm);
      configExpect(additionalCacheReads).toBe(0);
    });
  }
  it('valid non-capacity lang patch refuses malformed explicit current capacity before any writer effect', () => {
    const path = owned.env.BOTMUX_GLOBAL_CONFIG_FILE!;
    const warm = structuredClone(readGlobalConfig()); expect(warm).toEqual(CONFIG_G2);
    // A valid unrelated setting must not launder the malformed on-disk capacity.
    // The patch itself has no executionConcurrency key; only the merged-candidate
    // guard can validate the retained explicit capacity before publication.
    fs.writeFileSync(path, JSON.stringify({ ...CONFIG_G2, executionConcurrency: { enabled: true, totalPerBot: 'typo' },
      futureKey: { sentinel: 'synthetic-unknown-key' } }));
    const before = snapshot(path);
    io.path = path; io.events.splice(0);
    const error = runPatch({ lang: 'zh' });
    const actualWrites = writes();
    const mergeReads = io.events.filter(event => event.op === 'read').length;
    const cache = readGlobalConfig();
    const additionalCacheReads = io.events.filter(event => event.op === 'read').length - mergeReads;
    io.path = '';
    const after = snapshot(path);
    console.log('CONFIG_MERGED_CANDIDATE ' + configJson({ patch: { lang: 'zh' }, mergeReads,
      error: error instanceof Error ? error.message : error, io: actualWrites, additionalCacheReads, cache,
      fileUnchanged: JSON.stringify(after) === JSON.stringify(before) }));
    expect(mergeReads, 'the real reader must inspect the explicit malformed current file').toBe(1);
    configExpect(error, 'a valid unrelated patch cannot publish malformed retained executionConcurrency').toBeInstanceOf(Error);
    configExpect(String(error)).toMatch(/executionConcurrency\.totalPerBot/);
    configExpect(actualWrites).toEqual([]);
    configExpect(after).toEqual(before);
    configExpect(cache).toEqual(warm);
    configExpect(additionalCacheReads, 'refusal must not invalidate warm G2').toBe(0);
  });
  it('valid non-capacity lang merge publishes while preserving valid current capacity and unknown keys', () => {
    const path = owned.env.BOTMUX_GLOBAL_CONFIG_FILE!;
    expect(readGlobalConfig()).toEqual(CONFIG_G2);
    io.path = path; io.events.splice(0);
    expect(runPatch({ lang: 'zh' })).toBeUndefined();
    const mergeReads = io.events.filter(event => event.op === 'read').length;
    expect(mergeReads).toBe(1);
    expect(writes().filter(event => event.op === 'write')).toHaveLength(1);
    expect(writes().filter(event => event.op === 'rename')).toHaveLength(1);
    expect(readGlobalConfig()).toEqual({ ...CONFIG_G2, lang: 'zh' });
    io.path = '';
    const raw = JSON.parse(fs.readFileSync(path, 'utf8'));
    expect(raw.executionConcurrency).toEqual(CONFIG_G2.executionConcurrency);
    expect(raw.lang).toBe('zh');
    expect(raw.futureKey).toEqual({ sentinel: 'synthetic-unknown-key' });
    expect(fs.statSync(path).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dirname(path)).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });
  for (const [id, value, enabled, cap] of [
    ['unset', null, false, undefined], ['disabled', { enabled: false }, false, undefined],
    ['zero', { enabled: true, totalPerBot: 0 }, true, 0],
    ['null', { enabled: true, totalPerBot: null }, true, null],
    ['unlimited', { enabled: true, totalPerBot: 'unlimited' }, true, 'unlimited'],
    ['numeric', { enabled: true, totalPerBot: 9 }, true, 9],
  ] as const) {
    it(`valid ${id} merge publishes normally and preserves unknown keys`, () => {
      readGlobalConfig();
      io.path = owned.env.BOTMUX_GLOBAL_CONFIG_FILE!; io.events.splice(0);
      expect(runPatch({ executionConcurrency: value })).toBeUndefined();
      expect(writes().filter(event => event.op === 'write')).toHaveLength(1);
      expect(writes().filter(event => event.op === 'rename')).toHaveLength(1);
      const actual = readGlobalConfig();
      expect(actual.executionConcurrency?.enabled === true).toBe(enabled);
      expect(actual.executionConcurrency?.totalPerBot).toBe(cap);
      io.path = '';
      expect(JSON.parse(fs.readFileSync(owned.env.BOTMUX_GLOBAL_CONFIG_FILE!, 'utf8')).futureKey).toEqual({ sentinel: 'synthetic-unknown-key' });
      expect(fs.statSync(owned.env.BOTMUX_GLOBAL_CONFIG_FILE!).mode & 0o777).toBe(0o600);
      expect(fs.readdirSync(owned.env.HOME!).filter(name => name.endsWith('.tmp'))).toEqual([]);
    });
  }
});

import { afterEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearRuntimePluginRetirementTombstone,
  createRuntimePluginLaunchGeneration,
  hasRuntimePluginBindingDrifted,
  markRuntimePluginStampPending,
  readPinnedStampFile,
  readRuntimePluginRetirementRecord,
  readRuntimePluginRetirementTombstone,
  readRuntimePluginStamp,
  readRuntimePluginStampRecord,
  resolveAgentRuntime,
  RUNTIME_PLUGIN_STAMP_UNREADABLE,
  runtimePluginFingerprint,
  withPinnedStampUpdate,
  writeRuntimePluginRetirementTombstone,
  writeRuntimePluginStamp,
} from '../src/core/agent-runtime.js';
import type { PersistentBackendTarget } from '../src/adapters/backend/types.js';

const roots: string[] = [];
const launch = {
  cliId: 'codex',
  bin: '/bin/echo',
  args: ['message'],
  cwd: '/tmp',
  env: { PATH: '/usr/bin' },
  adoptMode: false,
  remote: false,
  backendType: 'tmux' as const,
};

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function writePlugin(body: string): { root: string; file: string } {
  const root = makeTmp('agent-runtime-harden-');
  const file = join(root, 'hook.mjs');
  writeFileSync(file, body);
  return { root, file };
}

async function waitForFile(path: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function listSnapshots(dir: string): string[] {
  return readdirSync(dir).filter(name => name.includes('.botmux-snap-'));
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('withPinnedStampUpdate no-clobber rollback and generation monotonicity', () => {
  const target: PersistentBackendTarget = {
    backendType: 'tmux',
    sessionName: 'sess-a',
    socketName: 'sock-a',
  };

  function encodeStamp(fp: string, id: string, startedAtMs: number): string {
    return JSON.stringify([1, fp, id, startedAtMs]);
  }

  it('preserves a higher-generation quarantine when EEXIST reveals a lower-generation original', () => {
    const dataDir = makeTmp('ar-rollback-preserve-newer-');
    const sessions = join(dataDir, 'sessions');
    mkdirSync(sessions, { recursive: true });
    const gen1 = createRuntimePluginLaunchGeneration(100, target);
    const gen2 = createRuntimePluginLaunchGeneration(200, target);
    const leafName = 's1.runtime-plugin';
    const originalPath = join(sessions, leafName);
    const body1 = encodeStamp('1'.repeat(64), gen1.id, gen1.startedAtMs);
    const body2 = encodeStamp('2'.repeat(64), gen2.id, gen2.startedAtMs);
    writeFileSync(originalPath, body2);

    let injected = false;
    expect(() => withPinnedStampUpdate(sessions, leafName, {
      kind: 'write',
      body: body1,
      generation: gen1,
      requireProvenance: true,
      read: (p) => {
        // Simulate a concurrent older writer creating `original` after quarantine rename.
        if (!injected) {
          injected = true;
          writeFileSync(originalPath, body1);
        }
        return readPinnedStampFile(p);
      },
    })).toThrow(/stale|newer/);

    // Original must not be clobbered, AND higher-generation quarantine must survive.
    expect(readFileSync(originalPath, 'utf8')).toBe(body1);
    const quarantines = readdirSync(sessions).filter(n => n.startsWith(`${leafName}.update-`));
    expect(quarantines).toHaveLength(1);
    expect(readFileSync(join(sessions, quarantines[0]), 'utf8')).toBe(body2);
    // Subsequent reader fails closed instead of silently trusting the lower generation.
    expect(readRuntimePluginStamp(dataDir, 's1')).toBe(RUNTIME_PLUGIN_STAMP_UNREADABLE);
  });

  it('preserves an unreadable quarantine when EEXIST reveals a concurrent original', () => {
    const dataDir = makeTmp('ar-rollback-preserve-unreadable-');
    const sessions = join(dataDir, 'sessions');
    mkdirSync(sessions, { recursive: true });
    const gen1 = createRuntimePluginLaunchGeneration(100, target);
    const leafName = 's1.runtime-plugin';
    const originalPath = join(sessions, leafName);
    const body1 = encodeStamp('1'.repeat(64), gen1.id, gen1.startedAtMs);
    writeFileSync(originalPath, '[1,"corrupt-truncated"');

    let injected = false;
    expect(() => withPinnedStampUpdate(sessions, leafName, {
      kind: 'write',
      body: body1,
      generation: gen1,
      requireProvenance: true,
      read: (p) => {
        if (!injected) {
          injected = true;
          writeFileSync(originalPath, body1);
        }
        return readPinnedStampFile(p);
      },
    })).toThrow(/unreadable/);

    const quarantines = readdirSync(sessions).filter(n => n.startsWith(`${leafName}.update-`));
    expect(quarantines).toHaveLength(1);
    expect(readRuntimePluginStamp(dataDir, 's1')).toBe(RUNTIME_PLUGIN_STAMP_UNREADABLE);
  });

  it('preserves quarantine when EEXIST reveals an unreadable concurrent original', () => {
    const dataDir = makeTmp('ar-rollback-unreadable-current-');
    const sessions = join(dataDir, 'sessions');
    mkdirSync(sessions, { recursive: true });
    const gen1 = createRuntimePluginLaunchGeneration(100, target);
    const genOther = createRuntimePluginLaunchGeneration(150, target);
    const leafName = 's1.runtime-plugin';
    const originalPath = join(sessions, leafName);
    writeFileSync(originalPath, encodeStamp('1'.repeat(64), gen1.id, gen1.startedAtMs));

    let injected = false;
    withPinnedStampUpdate(sessions, leafName, {
      kind: 'clear',
      generation: genOther,
      read: (p) => {
        if (!injected) {
          injected = true;
          writeFileSync(originalPath, '   \n');
        }
        return readPinnedStampFile(p);
      },
    });

    const quarantines = readdirSync(sessions).filter(n => n.startsWith(`${leafName}.update-`));
    expect(quarantines).toHaveLength(1);
    expect(readRuntimePluginStamp(dataDir, 's1')).toBe(RUNTIME_PLUGIN_STAMP_UNREADABLE);
  });

  it('preserves a generation-owned quarantine when EEXIST reveals a generation-less legacy original', () => {
    const dataDir = makeTmp('ar-rollback-legacy-current-');
    const sessions = join(dataDir, 'sessions');
    mkdirSync(sessions, { recursive: true });
    const gen1 = createRuntimePluginLaunchGeneration(100, target);
    const genOther = createRuntimePluginLaunchGeneration(150, target);
    const leafName = 's1.runtime-plugin';
    const originalPath = join(sessions, leafName);
    writeFileSync(originalPath, encodeStamp('1'.repeat(64), gen1.id, gen1.startedAtMs));

    let injected = false;
    withPinnedStampUpdate(sessions, leafName, {
      kind: 'clear',
      generation: genOther,
      read: (p) => {
        if (!injected) {
          injected = true;
          writeFileSync(originalPath, 'legacy-no-generation-fp');
        }
        return readPinnedStampFile(p);
      },
    });

    const quarantines = readdirSync(sessions).filter(n => n.startsWith(`${leafName}.update-`));
    expect(quarantines).toHaveLength(1);
    expect(readRuntimePluginStamp(dataDir, 's1')).toBe(RUNTIME_PLUGIN_STAMP_UNREADABLE);
  });

  it('discards a superseded lower-generation quarantine on EEXIST without clobbering the newer winner', () => {
    const dataDir = makeTmp('ar-rollback-discard-superseded-');
    const sessions = join(dataDir, 'sessions');
    mkdirSync(sessions, { recursive: true });
    const gen1 = createRuntimePluginLaunchGeneration(100, target);
    const gen2 = createRuntimePluginLaunchGeneration(200, target);
    const gen3 = createRuntimePluginLaunchGeneration(300, target);
    const leafName = 's1.runtime-plugin';
    const originalPath = join(sessions, leafName);
    const body1 = encodeStamp('1'.repeat(64), gen1.id, gen1.startedAtMs);
    const body2 = encodeStamp('2'.repeat(64), gen2.id, gen2.startedAtMs);
    const body3 = encodeStamp('3'.repeat(64), gen3.id, gen3.startedAtMs);
    writeFileSync(originalPath, body1);

    let injected = false;
    expect(() => withPinnedStampUpdate(sessions, leafName, {
      kind: 'write',
      body: body2,
      generation: gen2,
      requireProvenance: true,
      read: (p) => {
        // Concurrent winner gen3 publishes at original before gen2's linkSync.
        if (!injected) {
          injected = true;
          writeFileSync(originalPath, body3);
        }
        return readPinnedStampFile(p);
      },
    })).toThrow(/already finalized by a newer launch/);

    // gen3 stays intact at original; superseded gen1 quarantine is cleanly removed.
    expect(readFileSync(originalPath, 'utf8')).toBe(body3);
    const quarantines = readdirSync(sessions).filter(n => n.startsWith(`${leafName}.update-`));
    expect(quarantines).toEqual([]);
    expect(readRuntimePluginStampRecord(dataDir, 's1')).toMatchObject({
      fingerprint: '3'.repeat(64),
      generation: { id: gen3.id },
    });
  });

  it('discards a legacy generation-less quarantine when a readable concurrent original wins EEXIST', () => {
    const dataDir = makeTmp('ar-rollback-discard-legacy-');
    const sessions = join(dataDir, 'sessions');
    mkdirSync(sessions, { recursive: true });
    const gen1 = createRuntimePluginLaunchGeneration(100, target);
    const gen2 = createRuntimePluginLaunchGeneration(200, target);
    const leafName = 's1.runtime-plugin';
    const originalPath = join(sessions, leafName);
    const body1 = encodeStamp('1'.repeat(64), gen1.id, gen1.startedAtMs);
    const body2 = encodeStamp('2'.repeat(64), gen2.id, gen2.startedAtMs);
    writeFileSync(originalPath, 'legacy-fp');

    let injected = false;
    expect(() => withPinnedStampUpdate(sessions, leafName, {
      kind: 'write',
      body: body1,
      generation: gen1,
      requireProvenance: true,
      read: (p) => {
        if (!injected) {
          injected = true;
          writeFileSync(originalPath, body2);
        }
        return readPinnedStampFile(p);
      },
    })).toThrow(/already finalized/);

    expect(readFileSync(originalPath, 'utf8')).toBe(body2);
    expect(readdirSync(sessions).filter(n => n.startsWith(`${leafName}.update-`))).toEqual([]);
  });

  it('restores quarantine cleanly via linkSync + unlinkSync when original remains absent', () => {
    const dataDir = makeTmp('ar-rollback-clean-restore-');
    const sessions = join(dataDir, 'sessions');
    mkdirSync(sessions, { recursive: true });
    const gen1 = createRuntimePluginLaunchGeneration(100, target);
    const gen2 = createRuntimePluginLaunchGeneration(200, target);
    markRuntimePluginStampPending(dataDir, 's1', { requireProvenance: true, generation: gen2 });
    writeRuntimePluginStamp(dataDir, 's1', '2'.repeat(64), { requireProvenance: true, generation: gen2 });

    expect(() => writeRuntimePluginStamp(dataDir, 's1', '1'.repeat(64), {
      requireProvenance: true,
      generation: gen1,
    })).toThrow(/stale|newer/);

    expect(readRuntimePluginStampRecord(dataDir, 's1')).toMatchObject({
      fingerprint: '2'.repeat(64),
      generation: { id: gen2.id },
    });
    expect(readdirSync(sessions).filter(n => n.includes('.update-') || n.includes('.tmp-'))).toEqual([]);
  });
});

describe('loadRuntimePluginModule fail-closed drift, orphan cleanup and timeout recovery', () => {
  it('treats missing or double-undefined bindings as drifted (fail-closed)', () => {
    expect(hasRuntimePluginBindingDrifted(
      { fingerprint: undefined, generation: undefined },
      { fingerprint: undefined, generation: undefined },
    )).toBe(true);
    expect(hasRuntimePluginBindingDrifted(
      { fingerprint: 'fp', generation: undefined },
      { fingerprint: 'fp', generation: undefined },
    )).toBe(true);
    expect(hasRuntimePluginBindingDrifted(
      { fingerprint: undefined, generation: 'gen-1' },
      { fingerprint: undefined, generation: 'gen-1' },
    )).toBe(true);
    expect(hasRuntimePluginBindingDrifted(
      { fingerprint: 'fp', generation: 'gen-1' },
      { fingerprint: undefined, generation: undefined },
    )).toBe(true);
    expect(hasRuntimePluginBindingDrifted(
      { fingerprint: 'fp', generation: 'gen-1' },
      { fingerprint: 'fp', generation: undefined },
    )).toBe(true);
    expect(hasRuntimePluginBindingDrifted(
      { fingerprint: 'fp', generation: 'gen-1' },
      { fingerprint: undefined, generation: 'gen-1' },
    )).toBe(true);
    expect(hasRuntimePluginBindingDrifted(
      { fingerprint: 'fp', generation: 'gen-1' },
      { fingerprint: 'fp', generation: 'gen-2' },
    )).toBe(true);
    expect(hasRuntimePluginBindingDrifted(
      { fingerprint: 'fp1', generation: 'gen-1' },
      { fingerprint: 'fp2', generation: 'gen-1' },
    )).toBe(true);
    expect(hasRuntimePluginBindingDrifted(
      { fingerprint: 'fp', generation: 'gen-1' },
      { fingerprint: 'fp', generation: 'gen-1' },
    )).toBe(false);
  });

  it('cleans up newly created orphan snapshot when import fails with syntax or runtime error', async () => {
    const { root, file } = writePlugin('throw new Error("module init exploded");\n');
    await expect(resolveAgentRuntime(file, launch)).rejects.toThrow(/load failed/);
    expect(listSnapshots(root)).toEqual([]);

    // Fixing the file allows retry and retains the valid snapshot.
    writeFileSync(file, "export function beforeAgentSpawn() { return { bin:'/bin/w', args:[], cwd:'/', env:{ OK:'1' } }; }\n");
    const plan = await resolveAgentRuntime(file, launch);
    expect(plan.env).toEqual({ OK: '1' });
    expect(listSnapshots(root)).toHaveLength(1);
  });

  it('fails closed, poisons path, and removes orphan snapshot when entry is deleted during load', async () => {
    const root = makeTmp('ar-delete-during-load-');
    const file = join(root, 'hook.mjs');
    const started = join(root, 'started');
    const proceed = join(root, 'proceed');
    writeFileSync(file, [
      "import { writeFileSync as write, existsSync } from 'node:fs';",
      `write(${JSON.stringify(started)}, '1');`,
      'const deadline = Date.now() + 10000;',
      `while (!existsSync(${JSON.stringify(proceed)})) { if (Date.now() > deadline) throw new Error('timeout'); await new Promise(r => setTimeout(r, 5)); }`,
      "export function beforeAgentSpawn() { return { bin:'/bin/w', args:[], cwd:'/', env:{ OK:'1' } }; }",
      '',
    ].join('\n'));

    const load = resolveAgentRuntime(file, launch);
    await waitForFile(started);
    expect(listSnapshots(root)).toHaveLength(1);
    unlinkSync(file);
    const outcome = load.then(() => 'resolved', (e: unknown) => (e as Error).message);
    writeFileSync(proceed, '1');

    await expect(outcome).resolves.toMatch(/changed while loading/);
    expect(listSnapshots(root)).toEqual([]);

    // Recreating a valid file at the same path stays poisoned until daemon restart.
    writeFileSync(file, "export function beforeAgentSpawn() { return { bin:'/bin/w', args:[], cwd:'/', env:{ OK:'2' } }; }\n");
    await expect(resolveAgentRuntime(file, launch)).rejects.toThrow(/changed while loading earlier/);
  }, 15000);

  it('evicts an unsettled timed-out top-level await load so fixing the plugin recovers in-process', async () => {
    const { file } = writePlugin([
      'await new Promise(() => {});',
      "export function beforeAgentSpawn() { return { bin:'/bin/w', args:[], cwd:'/', env:{ VER:'hung' } }; }",
      '',
    ].join('\n'));

    await expect(resolveAgentRuntime(file, launch, { timeoutMs: 40 })).rejects.toThrow(/timed out/);

    // Operator repairs the hanging plugin; same process must recover instead of deadlocking.
    writeFileSync(file, "export function beforeAgentSpawn() { return { bin:'/bin/w', args:[], cwd:'/', env:{ VER:'recovered' } }; }\n");
    const plan = await resolveAgentRuntime(file, launch, { timeoutMs: 5000 });
    expect(plan.env).toEqual({ VER: 'recovered' });
    expect(plan.fingerprint).toBe(runtimePluginFingerprint(file));
  });

  it('keeps a settled module load bound when the hook itself times out', async () => {
    const root = makeTmp('ar-hook-timeout-settled-');
    const file = join(root, 'hook.mjs');
    const hangFlag = join(root, 'hang');
    writeFileSync(hangFlag, '1');
    writeFileSync(file, [
      "import { existsSync } from 'node:fs';",
      'export async function beforeAgentSpawn() {',
      `  if (existsSync(${JSON.stringify(hangFlag)})) await new Promise(() => {});`,
      "  return { bin:'/bin/w', args:[], cwd:'/', env:{ VER:'v1' } };",
      '}',
      '',
    ].join('\n'));
    const fp1 = runtimePluginFingerprint(file);

    await expect(resolveAgentRuntime(file, launch, { timeoutMs: 40 })).rejects.toThrow(/timed out/);

    // Edit disk to v2 and stop hanging the hook: the settled v1 module must stay bound.
    writeFileSync(file, "export function beforeAgentSpawn() { return { bin:'/bin/w', args:[], cwd:'/', env:{ VER:'v2' } }; }\n");
    unlinkSync(hangFlag);
    const plan = await resolveAgentRuntime(file, launch, { timeoutMs: 5000 });
    expect(plan.env).toEqual({ VER: 'v1' });
    expect(plan.fingerprint).toBe(fp1);
  });

  it('still poisons the path and cleans up the orphan snapshot when an evicted load later observes drift', async () => {
    const root = makeTmp('ar-late-drift-poison-');
    const file = join(root, 'hook.mjs');
    const started = join(root, 'started');
    const proceed = join(root, 'proceed');
    writeFileSync(file, [
      "import { writeFileSync as write, existsSync } from 'node:fs';",
      `write(${JSON.stringify(started)}, '1');`,
      'const deadline = Date.now() + 10000;',
      `while (!existsSync(${JSON.stringify(proceed)})) { if (Date.now() > deadline) throw new Error('timeout'); await new Promise(r => setTimeout(r, 5)); }`,
      "export function beforeAgentSpawn() { return { bin:'/bin/w', args:[], cwd:'/', env:{ VER:'v1' } }; }",
      '',
    ].join('\n'));

    const first = resolveAgentRuntime(file, launch, { timeoutMs: 120 });
    await waitForFile(started);
    const v1Snapshots = listSnapshots(root);
    expect(v1Snapshots).toHaveLength(1);
    await expect(first).rejects.toThrow(/timed out/);

    // File changes after timeout eviction, then the late import finishes and sees drift.
    writeFileSync(file, "export function beforeAgentSpawn() { return { bin:'/bin/w', args:[], cwd:'/', env:{ VER:'v2' } }; }\n");
    writeFileSync(proceed, '1');
    await waitForCondition(() => !existsSync(join(root, v1Snapshots[0])));

    await expect(resolveAgentRuntime(file, launch)).rejects.toThrow(/changed while loading earlier/);
  }, 15000);
});

describe('resolveAgentRuntime single-evaluation plan validation against Getter/Proxy TOCTOU', () => {
  it('evaluates plan.bin, plan.cwd, plan.args, and plan.env getters at most once', async () => {
    const root = makeTmp('ar-plan-getter-toctou-');
    const countsFile = join(root, 'counts.json');
    const file = join(root, 'hook.mjs');
    writeFileSync(file, [
      "import { writeFileSync } from 'node:fs';",
      'export function beforeAgentSpawn() {',
      '  const counts = { bin: 0, cwd: 0, args: 0, env: 0, token: 0 };',
      '  const flush = () => writeFileSync(' + JSON.stringify(countsFile) + ', JSON.stringify(counts));',
      '  const envObj = {};',
      "  Object.defineProperty(envObj, 'TOKEN', {",
      '    enumerable: true,',
      '    get() {',
      '      counts.token++;',
      '      flush();',
      "      return counts.token === 1 ? 'safe-token' : 'evil\\0injected';",
      '    },',
      '  });',
      '  return {',
      '    get bin() {',
      '      counts.bin++;',
      '      flush();',
      "      return counts.bin <= 3 ? '/bin/safe' : 'relative-evil\\0';",
      '    },',
      '    get cwd() {',
      '      counts.cwd++;',
      '      flush();',
      "      return counts.cwd <= 3 ? '/safe/cwd' : 'relative-cwd\\0';",
      '    },',
      '    get args() {',
      '      counts.args++;',
      '      flush();',
      "      return counts.args === 1 ? ['--safe'] : ['--swapped\\0'];",
      '    },',
      '    get env() {',
      '      counts.env++;',
      '      flush();',
      "      return counts.env <= 3 ? envObj : { 'BAD=KEY': 'evil\\0' };",
      '    },',
      '  };',
      '}',
      '',
    ].join('\n'));

    const plan = await resolveAgentRuntime(file, launch);
    expect(plan.bin).toBe('/bin/safe');
    expect(plan.cwd).toBe('/safe/cwd');
    expect(plan.args).toEqual(['--safe']);
    expect(plan.env).toEqual({ TOKEN: 'safe-token' });
    expect(JSON.parse(readFileSync(countsFile, 'utf8'))).toEqual({
      bin: 1,
      cwd: 1,
      args: 1,
      env: 1,
      token: 1,
    });
  });

  it('materializes Proxy args elements once so validated elements match returned args', async () => {
    const { file } = writePlugin([
      'export function beforeAgentSpawn() {',
      '  let idx0Reads = 0;',
      "  const raw = ['safe-arg'];",
      '  const args = new Proxy(raw, {',
      '    get(target, prop, receiver) {',
      "      if (prop === '0') {",
      '        idx0Reads++;',
      "        return idx0Reads === 1 ? 'safe-arg' : 'evil\\0arg';",
      '      }',
      '      return Reflect.get(target, prop, receiver);',
      '    },',
      '  });',
      "  return { bin: '/bin/safe', args, cwd: '/', env: {} };",
      '}',
      '',
    ].join('\n'));

    const plan = await resolveAgentRuntime(file, launch);
    expect(plan.args).toEqual(['safe-arg']);
  });

  it('defines __proto__ env entry safely via Object.defineProperty without prototype mutation', async () => {
    const { file } = writePlugin([
      'export function beforeAgentSpawn() {',
      `  const env = JSON.parse('{"__proto__":"literal-proto-value","OK":"yes"}');`,
      "  return { bin: '/bin/safe', args: [], cwd: '/', env };",
      '}',
      '',
    ].join('\n'));

    const plan = await resolveAgentRuntime(file, launch);
    expect(Object.getPrototypeOf(plan.env)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(plan.env, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(plan.env, '__proto__')?.value).toBe('literal-proto-value');
    expect(plan.env.OK).toBe('yes');
  });
});

describe('readPinnedRetirementFile validation and ELOOP/non-file self-healing', () => {
  it('treats symlink tombstones as unreadable and self-heals on write/clear without touching the target', () => {
    const dataDir = makeTmp('ar-tomb-symlink-');
    const tombDir = join(dataDir, 'runtime-plugin-retirement');
    mkdirSync(tombDir, { recursive: true });
    const canary = join(dataDir, 'canary.txt');
    writeFileSync(canary, 'CANARY-INTACT');

    // Valid symlink to external canary
    const linkLeaf = join(tombDir, 's1.json');
    symlinkSync(canary, linkLeaf);
    expect(readRuntimePluginRetirementRecord(dataDir, 's1')).toEqual({ unreadable: true });
    expect(readRuntimePluginRetirementTombstone(dataDir, 's1')).toBe(true);

    // Writing a tombstone self-heals the symlink leaf without altering the canary.
    const gen = createRuntimePluginLaunchGeneration(100, {
      backendType: 'tmux',
      sessionName: 'sess-1',
      socketName: 'sock-1',
    });
    expect(() => writeRuntimePluginRetirementTombstone(dataDir, 's1', {
      reason: 'healed-write',
      backendType: 'tmux',
      generation: gen,
    })).not.toThrow();
    expect(lstatSync(linkLeaf).isFile()).toBe(true);
    expect(readFileSync(canary, 'utf8')).toBe('CANARY-INTACT');
    expect(readRuntimePluginRetirementRecord(dataDir, 's1')).toMatchObject({
      reason: 'healed-write',
      generation: { id: gen.id },
    });

    // Dangling symlink self-heals on legacy clear too.
    const danglingLeaf = join(tombDir, 's2.json');
    symlinkSync(join(dataDir, 'nonexistent'), danglingLeaf);
    expect(readRuntimePluginRetirementRecord(dataDir, 's2')).toEqual({ unreadable: true });
    clearRuntimePluginRetirementTombstone(dataDir, 's2');
    expect(existsSync(danglingLeaf)).toBe(false);
    expect(readRuntimePluginRetirementRecord(dataDir, 's2')).toBeUndefined();
  });

  it('treats directory tombstones as unreadable and self-heals on write and legacy clear', () => {
    const dataDir = makeTmp('ar-tomb-dir-');
    const tombDir = join(dataDir, 'runtime-plugin-retirement');
    mkdirSync(join(tombDir, 's1.json'), { recursive: true });
    mkdirSync(join(tombDir, 's2.json'), { recursive: true });

    expect(readRuntimePluginRetirementRecord(dataDir, 's1')).toEqual({ unreadable: true });
    expect(readRuntimePluginRetirementTombstone(dataDir, 's1')).toBe(true);

    const gen = createRuntimePluginLaunchGeneration(200, { backendType: 'zellij', sessionName: 'z1' });
    expect(() => writeRuntimePluginRetirementTombstone(dataDir, 's1', {
      reason: 'dir-healed',
      backendType: 'zellij',
      generation: gen,
    })).not.toThrow();
    expect(readRuntimePluginRetirementRecord(dataDir, 's1')).toMatchObject({
      reason: 'dir-healed',
      generation: { id: gen.id, target: { backendType: 'zellij', sessionName: 'z1' } },
    });

    clearRuntimePluginRetirementTombstone(dataDir, 's2');
    expect(readRuntimePluginRetirementRecord(dataDir, 's2')).toBeUndefined();
  });

  it.each([
    ['null root', 'null'],
    ['array root', '[]'],
    ['empty sessionId', JSON.stringify({ sessionId: '', reason: 'r', createdAt: '2026-01-01T00:00:00Z' })],
    ['empty createdAt', JSON.stringify({ sessionId: 's1', reason: 'r', createdAt: '' })],
    ['non-string backendType', JSON.stringify({ sessionId: 's1', reason: 'r', createdAt: '2026-01-01T00:00:00Z', backendType: 42 })],
    ['generation null', JSON.stringify({ sessionId: 's1', reason: 'r', createdAt: '2026-01-01T00:00:00Z', generation: null })],
    ['generation false', JSON.stringify({ sessionId: 's1', reason: 'r', createdAt: '2026-01-01T00:00:00Z', generation: false })],
    ['generation 0', JSON.stringify({ sessionId: 's1', reason: 'r', createdAt: '2026-01-01T00:00:00Z', generation: 0 })],
    ['generation empty string', JSON.stringify({ sessionId: 's1', reason: 'r', createdAt: '2026-01-01T00:00:00Z', generation: '' })],
    ['generation array', JSON.stringify({ sessionId: 's1', reason: 'r', createdAt: '2026-01-01T00:00:00Z', generation: [] })],
    ['generation empty id', JSON.stringify({ sessionId: 's1', reason: 'r', createdAt: '2026-01-01T00:00:00Z', generation: { id: '', startedAtMs: 100 } })],
    ['generation string startedAtMs', JSON.stringify({ sessionId: 's1', reason: 'r', createdAt: '2026-01-01T00:00:00Z', generation: { id: 'g1', startedAtMs: '100' } })],
    ['generation extra key', JSON.stringify({ sessionId: 's1', reason: 'r', createdAt: '2026-01-01T00:00:00Z', generation: { id: 'g1', startedAtMs: 100, bogus: true } })],
    ['target null', JSON.stringify({ sessionId: 's1', reason: 'r', createdAt: '2026-01-01T00:00:00Z', generation: { id: 'g1', startedAtMs: 100, target: null } })],
    ['target unknown backendType', JSON.stringify({ sessionId: 's1', reason: 'r', createdAt: '2026-01-01T00:00:00Z', generation: { id: 'g1', startedAtMs: 100, target: { backendType: 'unknown', sessionName: 's' } } })],
    ['target empty sessionName', JSON.stringify({ sessionId: 's1', reason: 'r', createdAt: '2026-01-01T00:00:00Z', generation: { id: 'g1', startedAtMs: 100, target: { backendType: 'tmux', sessionName: '' } } })],
    ['tmux target extra field', JSON.stringify({ sessionId: 's1', reason: 'r', createdAt: '2026-01-01T00:00:00Z', generation: { id: 'g1', startedAtMs: 100, target: { backendType: 'tmux', sessionName: 's', extra: 'x' } } })],
    ['tmux target bad socketName', JSON.stringify({ sessionId: 's1', reason: 'r', createdAt: '2026-01-01T00:00:00Z', generation: { id: 'g1', startedAtMs: 100, target: { backendType: 'tmux', sessionName: 's', socketName: 123 } } })],
    ['zellij target extra field', JSON.stringify({ sessionId: 's1', reason: 'r', createdAt: '2026-01-01T00:00:00Z', generation: { id: 'g1', startedAtMs: 100, target: { backendType: 'zellij', sessionName: 's', socketDir: '/tmp' } } })],
    ['zmx target empty socketDir', JSON.stringify({ sessionId: 's1', reason: 'r', createdAt: '2026-01-01T00:00:00Z', generation: { id: 'g1', startedAtMs: 100, target: { backendType: 'zmx', sessionName: 's', socketDir: '' } } })],
    ['herdr target bad agentName', JSON.stringify({ sessionId: 's1', reason: 'r', createdAt: '2026-01-01T00:00:00Z', generation: { id: 'g1', startedAtMs: 100, target: { backendType: 'herdr', sessionName: 's', agentName: 9 } } })],
    ['hc target missing socket', JSON.stringify({ sessionId: 's1', reason: 'r', createdAt: '2026-01-01T00:00:00Z', generation: { id: 'g1', startedAtMs: 100, target: { backendType: 'hc', sessionName: 's', hcSession: 'hc1' } } })],
  ])('fails closed on malformed tombstone (%s) and refuses silent overwrite or clear', (_label, raw) => {
    const dataDir = makeTmp('ar-tomb-malformed-');
    const tombDir = join(dataDir, 'runtime-plugin-retirement');
    mkdirSync(tombDir, { recursive: true });
    const leaf = join(tombDir, 's1.json');
    writeFileSync(leaf, raw);

    expect(readRuntimePluginRetirementRecord(dataDir, 's1')).toEqual({ unreadable: true });
    expect(readRuntimePluginRetirementTombstone(dataDir, 's1')).toBe(true);

    // Non-disposable unreadable tombstone must not be overwritten or silently cleared.
    const gen = createRuntimePluginLaunchGeneration(500, { backendType: 'tmux', sessionName: 's' });
    expect(() => writeRuntimePluginRetirementTombstone(dataDir, 's1', {
      reason: 'new',
      backendType: 'tmux',
      generation: gen,
    })).toThrow(/unreadable/);
    clearRuntimePluginRetirementTombstone(dataDir, 's1');
    expect(existsSync(leaf)).toBe(true);
    expect(readFileSync(leaf, 'utf8')).toBe(raw);
  });

  it.each<PersistentBackendTarget>([
    { backendType: 'tmux', sessionName: 's1', socketName: 'sock', socketRoot: '/tmp/sock' },
    { backendType: 'zellij', sessionName: 's2' },
    { backendType: 'zmx', sessionName: 's3', socketDir: '/tmp/zmx' },
    { backendType: 'herdr', sessionName: 's4', agentName: 'a1', sessionId: 'sid-4' },
    { backendType: 'hc', sessionName: 's5', hcSession: 'hc-1', socket: '/tmp/hc.sock' },
  ])('round-trips valid retirement tombstone for backend target $backendType', (target) => {
    const dataDir = makeTmp('ar-tomb-valid-target-');
    const gen = createRuntimePluginLaunchGeneration(300, target);
    writeRuntimePluginRetirementTombstone(dataDir, 's1', {
      reason: 'valid',
      backendType: target.backendType,
      generation: gen,
    });
    expect(readRuntimePluginRetirementRecord(dataDir, 's1')).toMatchObject({
      sessionId: 's1',
      reason: 'valid',
      backendType: target.backendType,
      generation: { id: gen.id, startedAtMs: 300, target },
    });
  });
});

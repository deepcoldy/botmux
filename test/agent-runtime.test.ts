import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import {
  clearRuntimePluginRetirementTombstone,
  composeRuntimeHookEnv,
  createRuntimePluginLaunchGeneration,
  freezeRuntimeHostEnv,
  markRuntimePluginStampPending,
  readCappedStamp,
  readRuntimePluginRetirementRecord,
  readRuntimePluginRetirementTombstone,
  readRuntimePluginStamp,
  readRuntimePluginStampRecord,
  resolveAgentRuntime,
  retireRuntimePluginFreshPane,
  RUNTIME_PLUGIN_STAMP_PENDING,
  RUNTIME_PLUGIN_STAMP_PLAIN_PENDING,
  RUNTIME_PLUGIN_STAMP_UNREADABLE,
  RUNTIME_ROUTING_ENV_KEYS,
  runtimePluginFingerprint,
  runtimePluginRequiresColdStart,
  runtimePluginRetirementGenerationToClear,
  runtimePluginTargetKey,
  runtimePluginWithheldEnvKeys,
  settleRuntimePluginLaunchFailure,
  verifyPinnedDirIdentity,
  writeRuntimePluginRetirementTombstone,
  writeRuntimePluginStamp,
} from '../src/core/agent-runtime.js';
import { runtimePluginActive, runtimePluginSandboxConflict, runtimePluginSetting } from '../src/core/runtime-plugin-setting.js';
import { BOTMUX_INJECTED_ENV_KEYS, WORKFLOW_WORKER_ENV_KEYS } from '../src/utils/child-env.js';
import { buildBotWorkerEnv, buildSessionChildEnv, botInjectedEnv } from '../src/core/env-policy.js';
import { ptyChildEnv } from '../src/adapters/backend/pty-backend.js';
import { strictPaneEnvArgs } from '../src/adapters/backend/strict-env.js';
import { planChildSpawnEnv } from '../src/core/child-spawn-env.js';
import { dshTuiResumeScope } from '../src/core/dsh-tui-env.js';
import { resolveAntigravitySpawnStoreOptions } from '../src/services/antigravity-accounts.js';
import type { PersistentBackendTarget } from '../src/adapters/backend/types.js';

const roots: string[] = [];
const launch = {
  cliId: 'codex', bin: '/bin/echo', args: ['message'], cwd: '/tmp', env: { PATH: '/usr/bin' },
  adoptMode: false, remote: false, backendType: 'tmux' as const,
};

function plugin(body: string) {
  const root = mkdtempSync(join(tmpdir(), 'agent-runtime-'));
  roots.push(root);
  const file = join(root, 'hook.mjs');
  writeFileSync(file, body);
  return file;
}

async function waitForFile(path: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

// A plugin that exists on disk but is addressed by a RELATIVE path. The
// isAbsolute guard must reject it even though the module would otherwise load
// (a missing relative path cannot distinguish the guard from an import error).
function existingRelativePlugin(body: string): string {
  const root = mkdtempSync(join(process.cwd(), '.agent-runtime-rel-'));
  roots.push(root);
  const file = join(root, 'hook.mjs');
  writeFileSync(file, body);
  return relative(process.cwd(), file);
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('agent runtime', () => {
  it('keeps trusted worker settings out of strict child and bot env', () => {
    const strict = { mode: 'strict' as const };
    const host = { BOTMUX_RUNTIME_PLUGIN: '/operator/plugin.mjs' };
    const worker = buildBotWorkerEnv(host, strict);
    expect(worker).toMatchObject(host);
    expect(buildSessionChildEnv(worker, strict)).not.toHaveProperty('BOTMUX_RUNTIME_PLUGIN');
    expect(botInjectedEnv(host)).not.toHaveProperty('BOTMUX_RUNTIME_PLUGIN');
  });

  it('hands the configured hook the launch and uses its replacement', async () => {
    const file = plugin(`export async function beforeAgentSpawn(input) {
      return { bin:'/bin/wrapper', args:[input.bin, ...input.args], cwd:input.cwd, env:{ CLI: input.cliId } };
    }`);
    const plan = await resolveAgentRuntime(file, launch);
    expect(plan).toMatchObject({
      bin: '/bin/wrapper', args: ['/bin/echo', 'message'], cwd: '/tmp', env: { CLI: 'codex' },
    });
    expect(plan.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('passes the composed baseline env to the hook and honors a forwarded final env', async () => {
    const file = plugin(`export function beforeAgentSpawn(input) {
      return { bin:'/bin/wrapper', args:[], cwd:'/', env: { ...input.env, WRAPPED:'1' } };
    }`);
    const plan = await resolveAgentRuntime(file, { ...launch, env: { PATH: '/usr/bin', GITHUB_TOKEN: 'ghp_x' } });
    expect(plan.env).toMatchObject({ PATH: '/usr/bin', GITHUB_TOKEN: 'ghp_x', WRAPPED: '1' });
  });

  it('allows an allowlist plugin to return a minimal final env', async () => {
    const file = plugin(`export function beforeAgentSpawn() {
      return { bin:'/bin/wrapper', args:[], cwd:'/', env:{ ONLY:'yes' } };
    }`);
    const plan = await resolveAgentRuntime(file, launch);
    expect(plan.env).toEqual({ ONLY: 'yes' });
  });

  it.each(['', './missing.mjs', '/no/such/agent-runtime.mjs'])('refuses unavailable module %s', async path => {
    await expect(resolveAgentRuntime(path, launch)).rejects.toThrow();
  });

  it('refuses a relative module path even when the module exists', async () => {
    const rel = existingRelativePlugin('export const beforeAgentSpawn = () => ({ bin:"/bin/x", args:[], cwd:"/", env:{} });');
    await expect(resolveAgentRuntime(rel, launch)).rejects.toThrow(/absolute/);
  });

  it('preserves the underlying load error as the rejection cause', async () => {
    const err = await resolveAgentRuntime('/no/such/agent-runtime.mjs', launch).catch(e => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/load failed/);
    expect((err as { cause?: unknown }).cause).toBeTruthy();
  });

  it.each(['export const stub = true', 'export function beforeAgentSpawn() {}',
    'export function beforeAgentSpawn() { throw Error("stop") }',
    'export const beforeAgentSpawn = () => "direct"',
    'export const beforeAgentSpawn = () => ({ bin:"/tool", args:[], cwd:".", env:{} })',
    'export const beforeAgentSpawn = () => ({ bin:"/tool", args:[1], cwd:"/", env:{} })',
    'export const beforeAgentSpawn = () => ({ bin:"/tool", args:[], cwd:"/" })',
    'export const beforeAgentSpawn = () => ({ bin:"tool", args:[], cwd:"/", env:{} })',
    'export const beforeAgentSpawn = () => ({ bin:"/tool", args:[], cwd:"/", env:{ BAD:3 } })',
    'export const beforeAgentSpawn = () => ({ bin:"/tool", args:[], cwd:"/", env:["A","B"] })',
    'export const beforeAgentSpawn = () => ({ bin:"/tool", args:[], cwd:"/", env:Object.assign(Object.create(null), { A:"1" }) })',
    'export const beforeAgentSpawn = () => ({ bin:"/tool", args:[], cwd:"/", env:{ "A=B":"1" } })',
    'export const beforeAgentSpawn = () => ({ bin:"/tool", args:[], cwd:"/", env:{ "":"1" } })',
    'export const beforeAgentSpawn = () => ({ bin:"/tool", args:[], cwd:"/", env:{ A:"x\\0y" } })',
    'export const beforeAgentSpawn = () => ({ bin:"/tool", args:["a\\0b"], cwd:"/", env:{} })',
  ])('refuses invalid hooks without fallback (%#)', async body => {
    await expect(resolveAgentRuntime(plugin(body), launch)).rejects.toThrow();
  });
});

describe('runtime plugin setting', () => {
  it.each([undefined, '', '   ', 'off', ' off '])('treats %j as off', value => {
    const env = value === undefined ? {} : { BOTMUX_RUNTIME_PLUGIN: value };
    expect(runtimePluginSetting(env)).toBeUndefined();
    expect(runtimePluginActive(env)).toBe(false);
  });

  it('trims a configured path', () => {
    expect(runtimePluginSetting({ BOTMUX_RUNTIME_PLUGIN: ' /opt/hook.mjs ' })).toBe('/opt/hook.mjs');
    expect(runtimePluginActive({ BOTMUX_RUNTIME_PLUGIN: '/opt/hook.mjs' })).toBe(true);
  });

  it('conflicts only when the plugin is active and a non-off sandbox resolves', () => {
    expect(runtimePluginSandboxConflict(false, 'scratch')).toBe(false);
    expect(runtimePluginSandboxConflict(false, 'oncall')).toBe(false);
    expect(runtimePluginSandboxConflict(true, 'off')).toBe(false);
    expect(runtimePluginSandboxConflict(true, 'scratch')).toBe(true);
    expect(runtimePluginSandboxConflict(true, 'oncall')).toBe(true);
  });
});

describe('runtime plugin hook call', () => {
  it('passes the launch shape fields to the hook', async () => {
    const file = plugin(`export function beforeAgentSpawn(input) {
      return { bin:'/bin/wrapper', args:[], cwd:'/', env:{
        SHAPE: JSON.stringify([input.adoptMode, input.remote, input.backendType, input.existingAppServerEndpoint ?? null]),
      } };
    }`);
    const plan = await resolveAgentRuntime(file, launch);
    expect(JSON.parse(plan.env.SHAPE)).toEqual([false, false, 'tmux', null]);
  });

  it('refuses a hook that does not settle in time', async () => {
    const file = plugin('export const beforeAgentSpawn = () => new Promise(() => {});');
    await expect(resolveAgentRuntime(file, launch, { timeoutMs: 50 })).rejects.toThrow(/timed out/);
  });

  it('counts module top-level await against the same deadline', async () => {
    const file = plugin(`await new Promise(() => {});
      export const beforeAgentSpawn = () => ({ bin:'/bin/w', args:[], cwd:'/', env:{} });`);
    await expect(resolveAgentRuntime(file, launch, { timeoutMs: 50 })).rejects.toThrow(/timed out/);
  });

  it('does not start the hook after the deadline elapsed while the module was still loading', async () => {
    // A slow module load outlives the short deadline. Promise.race cannot cancel
    // the import, but the not-yet-started hook must not run (its side effects
    // would outlive the refused launch).
    const root = mkdtempSync(join(tmpdir(), 'agent-runtime-late-hook-'));
    roots.push(root);
    const marker = join(root, 'hook-ran');
    const file = join(root, 'hook.mjs');
    writeFileSync(file, [
      'await new Promise(resolve => setTimeout(resolve, 150));',
      `import { writeFileSync as write } from 'node:fs';`,
      `export function beforeAgentSpawn() { write(${JSON.stringify(marker)}, '1'); return { bin:'/bin/w', args:[], cwd:'/', env:{} }; }`,
      '',
    ].join('\n'));
    await expect(resolveAgentRuntime(file, launch, { timeoutMs: 40 })).rejects.toThrow(/timed out/);
    // Wait well past the delayed load so the continuation would have run the hook.
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(existsSync(marker)).toBe(false);
  });

  it('rejects a finite synchronous hook overrun even though it eventually returns a plan', async () => {
    // Review 6319185659 P2-4: a blocking busy-wait prevents the deadline timer
    // from firing until the hook returns; Promise.race would otherwise accept
    // the late plan. The post-settle elapsed check must reject it. A truly
    // infinite synchronous loop still cannot be preempted in-process.
    const file = plugin(`export function beforeAgentSpawn() {
      const until = Date.now() + 120;
      while (Date.now() < until) { /* finite busy wait */ }
      return { bin:'/bin/w', args:[], cwd:'/', env:{} };
    }`);
    // Warm the immutable module snapshot first: otherwise a cold import under
    // heavy test load can itself exceed 25ms and reject BEFORE entering the hook,
    // which is the different deadline path covered by the previous tests.
    await resolveAgentRuntime(file, launch, { timeoutMs: 500 });
    const started = Date.now();
    await expect(resolveAgentRuntime(file, launch, { timeoutMs: 25 })).rejects.toThrow(/timed out/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
  });

  it('resolves relative dependencies for a symlinked plugin via the real target directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-runtime-symlink-'));
    roots.push(root);
    const targetDir = join(root, 'target');
    const linkDir = join(root, 'links');
    mkdirSync(targetDir, { recursive: true });
    mkdirSync(linkDir, { recursive: true });
    writeFileSync(join(targetDir, 'dep.mjs'), 'export const depValue = "dependency-ok";\n');
    writeFileSync(join(targetDir, 'plugin.mjs'), [
      "import { depValue } from './dep.mjs';",
      'export function beforeAgentSpawn() { return { bin:"/bin/w", args:[], cwd:"/", env:{ DEP: depValue } }; }',
      '',
    ].join('\n'));
    const linkPath = join(linkDir, 'plugin.mjs');
    symlinkSync(join(targetDir, 'plugin.mjs'), linkPath);
    const plan = await resolveAgentRuntime(linkPath, launch);
    expect(plan.env.DEP).toBe('dependency-ok');
  });

  it('keeps import.meta.url self-read working because the snapshot is retained', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-runtime-selfread-'));
    roots.push(root);
    const file = join(root, 'hook.mjs');
    writeFileSync(file, [
      "import { readFileSync } from 'node:fs';",
      "import { fileURLToPath } from 'node:url';",
      'export function beforeAgentSpawn() {',
      '  const src = readFileSync(fileURLToPath(import.meta.url), "utf8");',
      '  return { bin:"/bin/w", args:[], cwd:"/", env:{ SELF: src.includes("beforeAgentSpawn") ? "self-read-ok" : "bad" } };',
      '}',
      '',
    ].join('\n'));
    const plan = await resolveAgentRuntime(file, launch);
    expect(plan.env.SELF).toBe('self-read-ok');
  });

  it('returns its own env and args so later stamping cannot leak into the plugin', async () => {
    const file = plugin(`const shared = { env: { A: '1' }, args: ['x'] };
      export function beforeAgentSpawn() { return { bin:'/bin/w', args: shared.args, cwd:'/', env: shared.env }; }`);
    const first = await resolveAgentRuntime(file, launch);
    first.env.STAMPED = 'host';
    first.args.push('host');
    const second = await resolveAgentRuntime(file, launch);
    expect(second.env).toEqual({ A: '1' });
    expect(second.args).toEqual(['x']);
  });

  it('keeps the stamped fingerprint truthful to the module loaded in this process after an in-life edit', async () => {
    const file = plugin(`export function beforeAgentSpawn() { return { bin:'/bin/w', args:[], cwd:'/', env:{ VER:'v1' } }; }`);
    const first = await resolveAgentRuntime(file, launch);
    const fp1 = runtimePluginFingerprint(file);
    expect(first.env.VER).toBe('v1');
    expect(first.fingerprint).toBe(fp1);
    // Edit the entry file mid-life. ESM/memo still serves the v1 hook; the
    // resolved fingerprint must stay fp1 so the stamp never vouches for a pane
    // the old hook did not wrap.
    writeFileSync(file, `export function beforeAgentSpawn() { return { bin:'/bin/w', args:[], cwd:'/', env:{ VER:'v2' } }; }`);
    const second = await resolveAgentRuntime(file, launch);
    const diskFp2 = runtimePluginFingerprint(file);
    expect(diskFp2).not.toBe(fp1);
    expect(second.env.VER).toBe('v1');
    expect(second.fingerprint).toBe(fp1);
    // A future worker (fresh process) reads the new disk hash and must cold-start.
    expect(runtimePluginRequiresColdStart(fp1, diskFp2, true)).toBe(true);
    expect(runtimePluginRequiresColdStart(second.fingerprint, diskFp2, true)).toBe(true);
  });

  it('does not bind overlapping first loads to different fingerprints when the file changes mid-load', async () => {
    // Deterministic overlap: the v1 module blocks in a top-level await until a
    // signal file appears, so its import stays in flight while we rewrite the
    // entry and start a second concurrent load.
    const root = mkdtempSync(join(tmpdir(), 'agent-runtime-overlap-'));
    roots.push(root);
    const file = join(root, 'hook.mjs');
    const started = join(root, 'started');
    const proceed = join(root, 'proceed');
    writeFileSync(file, [
      "import { writeFileSync as write, existsSync } from 'node:fs';",
      `write(${JSON.stringify(started)}, '1');`,
      'const deadline = Date.now() + 10000;',
      `while (!existsSync(${JSON.stringify(proceed)})) { if (Date.now() > deadline) throw new Error('load timeout'); await new Promise(r => setTimeout(r, 5)); }`,
      "export function beforeAgentSpawn() { return { bin:'/bin/w', args:[], cwd:'/', env:{ VER:'v1' } }; }",
      '',
    ].join('\n'));

    const first = resolveAgentRuntime(file, launch);
    await waitForFile(started);
    // Entry changes while the first import is still pending.
    writeFileSync(file, "export function beforeAgentSpawn() { return { bin:'/bin/w', args:[], cwd:'/', env:{ VER:'v2' } }; }\n");
    const second = resolveAgentRuntime(file, launch);
    // Attach handlers immediately (before releasing the blocked module) so the
    // shared rejection is never momentarily unhandled on either engine.
    const firstOutcome = first.then(() => 'resolved', (error: unknown) => (error as Error).message);
    const secondOutcome = second.then(() => 'resolved', (error: unknown) => (error as Error).message);
    writeFileSync(proceed, '1');

    // The shared in-flight load observes the drift between its two hashes and
    // fails closed for BOTH callers; the old code returned fp1 to one and fp2
    // to the other while ESM executed the same v1 module.
    const [firstMessage, secondMessage] = await Promise.all([firstOutcome, secondOutcome]);
    expect(firstMessage).toMatch(/changed while loading/);
    expect(secondMessage).toMatch(/changed while loading/);

    // Roll the entry back to a valid module. The path stays poisoned for this
    // worker generation: a later launch must still be refused with the "earlier"
    // marker instead of being rebound to the ESM-cached module/fingerprint pair
    // (deleting the poison lookup makes this third call resolve and goes red).
    writeFileSync(file, "export function beforeAgentSpawn() { return { bin:'/bin/w', args:[], cwd:'/', env:{ VER:'rollback' } }; }\n");
    await expect(resolveAgentRuntime(file, launch)).rejects.toThrow(/changed while loading earlier/);
  }, 15000);

  it('detects an A→A restore via file generation even when the content hash matches', async () => {
    // ABA shape: the entry is rewritten with IDENTICAL bytes during the load
    // window. Content hash is unchanged, but the write bumps ctime/mtime (and an
    // atomic replace changes inode); a content-only comparison would certify the
    // executed module against the wrong fingerprint.
    const root = mkdtempSync(join(tmpdir(), 'agent-runtime-aba-'));
    roots.push(root);
    const file = join(root, 'hook.mjs');
    const started = join(root, 'started');
    const proceed = join(root, 'proceed');
    const source = [
      "import { writeFileSync as write, existsSync } from 'node:fs';",
      `write(${JSON.stringify(started)}, '1');`,
      'const deadline = Date.now() + 10000;',
      `while (!existsSync(${JSON.stringify(proceed)})) { if (Date.now() > deadline) throw new Error('load timeout'); await new Promise(r => setTimeout(r, 5)); }`,
      "export function beforeAgentSpawn() { return { bin:'/bin/w', args:[], cwd:'/', env:{ VER:'A' } }; }",
      '',
    ].join('\n');
    writeFileSync(file, source);

    const load = resolveAgentRuntime(file, launch);
    await waitForFile(started);
    // Rewrite the exact same bytes while ESM is still evaluating the TLA module.
    writeFileSync(file, source);
    const outcome = load.then(() => 'resolved', (error: unknown) => (error as Error).message);
    writeFileSync(proceed, '1');
    await expect(outcome).resolves.toMatch(/changed while loading/);
    // Poison persists after the ABA drift.
    await expect(resolveAgentRuntime(file, launch)).rejects.toThrow(/changed while loading earlier/);
  }, 15000);

  it('does not invoke the hook after a finite synchronous module-load overrun', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-runtime-sync-deadline-'));
    roots.push(root);
    const loaded = join(root, 'loaded');
    const hookCalled = join(root, 'hook-called');
    const file = join(root, 'hook.mjs');
    writeFileSync(file, `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(loaded)}, 'loaded');
      const until = Date.now() + 100;
      while (Date.now() < until) { /* finite synchronous evaluation overrun */ }
      export function beforeAgentSpawn() {
        writeFileSync(${JSON.stringify(hookCalled)}, 'called');
        return null;
      }
    `);
    await expect(resolveAgentRuntime(file, launch, { timeoutMs: 20 })).rejects.toThrow(/timed out/);
    expect(readFileSync(loaded, 'utf8')).toBe('loaded');
    expect(existsSync(hookCalled)).toBe(false);
  });

  it('rejects a sparse args array instead of materializing an undefined argument', async () => {
    const file = plugin(`export function beforeAgentSpawn() {
      const args = ['ok'];
      args[2] = 'x'; // index 1 is a hole; length becomes 3
      return { bin:'/bin/w', args, cwd:'/', env:{} };
    }`);
    await expect(resolveAgentRuntime(file, launch)).rejects.toThrow();
  });
});

describe('runtime plugin persistent-pane stamp', () => {
  it('reuses a pane only under the same plugin state', () => {
    expect(runtimePluginRequiresColdStart(undefined, undefined, false)).toBe(false);
    expect(runtimePluginRequiresColdStart('fp', undefined, false)).toBe(true);
    expect(runtimePluginRequiresColdStart('fp', 'fp', true)).toBe(false);
    expect(runtimePluginRequiresColdStart('old', 'fp', true)).toBe(true);
    expect(runtimePluginRequiresColdStart(undefined, 'fp', true)).toBe(true);
    // A configured plugin whose file cannot be read cannot be confirmed.
    expect(runtimePluginRequiresColdStart('fp', undefined, true)).toBe(true);
  });

  it('fingerprints the module content and fails closed when unreadable', () => {
    const file = plugin('export const beforeAgentSpawn = () => null;');
    const before = runtimePluginFingerprint(file);
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    expect(runtimePluginFingerprint(file)).toBe(before);
    writeFileSync(file, 'export const beforeAgentSpawn = () => undefined;');
    expect(runtimePluginFingerprint(file)).not.toBe(before);
    expect(runtimePluginFingerprint('/no/such/agent-runtime.mjs')).toBeUndefined();
  });

  it('round-trips the stamp and removes it for an unwrapped launch', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-stamp-'));
    roots.push(dataDir);
    // A missing PARENT is unconfirmable (the old stamp could be in a moved-away
    // root), not a stable legacy absence.
    expect(readRuntimePluginStamp(dataDir, 's1')).toBe(RUNTIME_PLUGIN_STAMP_UNREADABLE);
    writeRuntimePluginStamp(dataDir, 's1', 'fp');
    expect(readRuntimePluginStamp(dataDir, 's1')).toBe('fp');
    writeRuntimePluginStamp(dataDir, 's1', undefined);
    // After clearing, the real sessions dir remains and only the leaf is gone:
    // that is genuine absent → undefined (OFF + absent keeps the legacy warm path).
    expect(readRuntimePluginStamp(dataDir, 's1')).toBeUndefined();
    expect(existsSync(join(dataDir, 'sessions', 's1.runtime-plugin'))).toBe(false);
  });

  it('protects generation-owned stamps from stale finalizers and compare-and-deletes by id', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-generation-stamp-'));
    roots.push(dataDir);
    const target: PersistentBackendTarget = {
      backendType: 'tmux', sessionName: 'session-a', socketName: 'socket-a', socketRoot: '/tmp/socket-a',
    };
    const older = createRuntimePluginLaunchGeneration(100, target);
    const newer = createRuntimePluginLaunchGeneration(200, target);
    expect(older.id).not.toBe(newer.id);

    markRuntimePluginStampPending(dataDir, 's1', { requireProvenance: true, generation: older });
    expect(readRuntimePluginStampRecord(dataDir, 's1')).toMatchObject({
      fingerprint: RUNTIME_PLUGIN_STAMP_PENDING,
      generation: { id: older.id, target },
    });
    writeRuntimePluginStamp(dataDir, 's1', 'fp-old', { requireProvenance: true, generation: older });
    markRuntimePluginStampPending(dataDir, 's1', { requireProvenance: true, generation: newer });
    writeRuntimePluginStamp(dataDir, 's1', 'fp-new', { requireProvenance: true, generation: newer });

    expect(() => writeRuntimePluginStamp(dataDir, 's1', 'fp-stale', {
      requireProvenance: true, generation: older,
    })).toThrow(/stale|newer/);
    expect(readRuntimePluginStamp(dataDir, 's1')).toBe('fp-new');

    // Neither a legacy plain clear nor an older generation may delete the new
    // fingerprint. Only the owning generation can compare-and-delete it.
    writeRuntimePluginStamp(dataDir, 's1', undefined);
    expect(readRuntimePluginStamp(dataDir, 's1')).toBe('fp-new');
    writeRuntimePluginStamp(dataDir, 's1', undefined, { generation: older });
    expect(readRuntimePluginStamp(dataDir, 's1')).toBe('fp-new');
    writeRuntimePluginStamp(dataDir, 's1', undefined, { generation: newer });
    expect(readRuntimePluginStamp(dataDir, 's1')).toBeUndefined();
  });

  it('round-trips realistic full targets within the stamp cap and rejects oversized targets pre-PENDING', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-target-size-'));
    roots.push(dataDir);
    const sessionId = '123e4567-e89b-42d3-a456-426614174000';
    const target: PersistentBackendTarget = {
      backendType: 'tmux',
      sessionName: 'botmux-12345678',
      socketName: 'botmux-strict-12345678',
      socketRoot: '/tmp/botmux-12345678',
    };
    const generation = createRuntimePluginLaunchGeneration(Date.now(), target);
    markRuntimePluginStampPending(dataDir, sessionId, { requireProvenance: true, generation });
    writeRuntimePluginStamp(dataDir, sessionId, 'a'.repeat(64), { requireProvenance: true, generation });
    expect(readRuntimePluginStampRecord(dataDir, sessionId)).toMatchObject({
      fingerprint: 'a'.repeat(64), generation: { id: generation.id, target },
    });

    const oversized = createRuntimePluginLaunchGeneration(Date.now() + 1, {
      ...target, socketRoot: `/tmp/${'x'.repeat(300)}`,
    });
    expect(() => markRuntimePluginStampPending(dataDir, 'too-large', {
      requireProvenance: true, generation: oversized,
    })).toThrow(/256-byte stamp limit/);
    expect(readRuntimePluginStamp(dataDir, 'too-large')).toBeUndefined();

    // The legacy best-effort plain path remains available and retains a
    // generation-owned PENDING/clear pair even when its target tuple is omitted.
    markRuntimePluginStampPending(dataDir, 'plain-large', { generation: oversized });
    expect(readRuntimePluginStampRecord(dataDir, 'plain-large')?.generation?.id).toBe(oversized.id);
    writeRuntimePluginStamp(dataDir, 'plain-large', undefined, { generation: oversized });
    expect(readRuntimePluginStamp(dataDir, 'plain-large')).toBeUndefined();
  });

  it('recovers a crash-quarantined PENDING stamp before considering legacy warm reattach', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-crash-stamp-'));
    roots.push(dataDir);
    const generation = createRuntimePluginLaunchGeneration(100, {
      backendType: 'tmux', sessionName: 's', socketName: 'private-crash',
    });
    markRuntimePluginStampPending(dataDir, 's1', { requireProvenance: true, generation });
    const leaf = join(dataDir, 'sessions', 's1.runtime-plugin');
    const quarantine = `${leaf}.update-12345-crash`;
    // Exact post-rename/pre-publication crash shape: canonical absent, old
    // provenance survives only in the quarantine name.
    renameSync(leaf, quarantine);
    expect(existsSync(leaf)).toBe(false);

    const recovered = readRuntimePluginStampRecord(dataDir, 's1');
    expect(recovered).toMatchObject({
      fingerprint: RUNTIME_PLUGIN_STAMP_PENDING,
      generation: { id: generation.id },
    });
    expect(runtimePluginRequiresColdStart(recovered?.fingerprint, undefined, false)).toBe(true);
    expect(existsSync(leaf)).toBe(true);
    expect(existsSync(quarantine)).toBe(false);
  });

  it('keeps a published fingerprint when a crash leaves its superseded quarantine behind', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-crash-published-'));
    roots.push(dataDir);
    const generation = createRuntimePluginLaunchGeneration(100, {
      backendType: 'tmux', sessionName: 's', socketName: 'private-crash',
    });
    markRuntimePluginStampPending(dataDir, 's1', { requireProvenance: true, generation });
    const leaf = join(dataDir, 'sessions', 's1.runtime-plugin');
    const oldPending = readFileSync(leaf, 'utf8');
    writeRuntimePluginStamp(dataDir, 's1', 'f'.repeat(64), { requireProvenance: true, generation });
    const quarantine = `${leaf}.update-12345-crash`;
    // Post-link/pre-cleanup crash shape: canonical new record + old quarantine.
    writeFileSync(quarantine, oldPending);

    expect(readRuntimePluginStampRecord(dataDir, 's1')).toMatchObject({
      fingerprint: 'f'.repeat(64), generation: { id: generation.id },
    });
    expect(existsSync(quarantine)).toBe(false);
  });

  it('never lets crash recovery overwrite or discard a newer concurrent generation', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-recovery-generations-'));
    roots.push(dataDir);
    const target: PersistentBackendTarget = { backendType: 'tmux', sessionName: 's', socketName: 'private-race' };
    const older = createRuntimePluginLaunchGeneration(100, target);
    const newer = createRuntimePluginLaunchGeneration(200, target);
    markRuntimePluginStampPending(dataDir, 's1', { requireProvenance: true, generation: older });
    writeRuntimePluginStamp(dataDir, 's1', 'a'.repeat(64), { requireProvenance: true, generation: older });
    const leaf = join(dataDir, 'sessions', 's1.runtime-plugin');
    const olderBody = readFileSync(leaf, 'utf8');
    markRuntimePluginStampPending(dataDir, 's1', { requireProvenance: true, generation: newer });
    writeRuntimePluginStamp(dataDir, 's1', 'b'.repeat(64), { requireProvenance: true, generation: newer });
    const newerBody = readFileSync(leaf, 'utf8');
    const quarantine = `${leaf}.update-12345-race`;

    // Anomalous older canonical + newer quarantine cannot be reconciled safely.
    writeFileSync(leaf, olderBody);
    writeFileSync(quarantine, newerBody);
    expect(readRuntimePluginStamp(dataDir, 's1')).toBe(RUNTIME_PLUGIN_STAMP_UNREADABLE);
    expect(readFileSync(leaf, 'utf8')).toBe(olderBody);
    expect(readFileSync(quarantine, 'utf8')).toBe(newerBody);

    // If the newer canonical wins the lstat/link race, the older quarantine is
    // discarded and the reader must never roll the fingerprint back to A.
    writeFileSync(leaf, newerBody);
    writeFileSync(quarantine, olderBody);
    expect(readRuntimePluginStampRecord(dataDir, 's1')).toMatchObject({
      fingerprint: 'b'.repeat(64), generation: { id: newer.id },
    });
    expect(existsSync(quarantine)).toBe(false);
  });

  it('recovers a crash-quarantined retirement tombstone instead of reporting absence', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-crash-tomb-'));
    roots.push(dataDir);
    const generation = createRuntimePluginLaunchGeneration(100, {
      backendType: 'tmux', sessionName: 's', socketName: 'private-crash',
    });
    writeRuntimePluginRetirementTombstone(dataDir, 's1', {
      reason: 'unconfirmed retirement', backendType: 'tmux', generation,
    });
    const leaf = join(dataDir, 'runtime-plugin-retirement', 's1.json');
    const quarantine = `${leaf}.update-12345-crash`;
    renameSync(leaf, quarantine);
    expect(existsSync(leaf)).toBe(false);

    expect(readRuntimePluginRetirementRecord(dataDir, 's1')).toMatchObject({
      reason: 'unconfirmed retirement', generation: { id: generation.id },
    });
    expect(existsSync(leaf)).toBe(true);
    expect(existsSync(quarantine)).toBe(false);
  });

  it('recovers the initial tombstone temporary when a crash precedes its first hard link', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-crash-tomb-tmp-'));
    roots.push(dataDir);
    const generation = createRuntimePluginLaunchGeneration(100, {
      backendType: 'tmux', sessionName: 's', socketName: 'private-crash',
    });
    writeRuntimePluginRetirementTombstone(dataDir, 's1', {
      reason: 'initial unconfirmed retirement', backendType: 'tmux', generation,
    });
    const leaf = join(dataDir, 'runtime-plugin-retirement', 's1.json');
    const temporary = `${leaf}.tmp-12345-crash`;
    // No old record exists on the first write, so this crash has a temporary but
    // no quarantine. Ignoring it would make unconfirmed retirement look absent.
    renameSync(leaf, temporary);
    expect(readRuntimePluginRetirementRecord(dataDir, 's1')).toMatchObject({
      reason: 'initial unconfirmed retirement', generation: { id: generation.id },
    });
    expect(existsSync(leaf)).toBe(true);
    expect(existsSync(temporary)).toBe(false);
  });

  it('replaces and clears retirement tombstones by generation, preserving newer evidence', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-generation-tomb-'));
    roots.push(dataDir);
    const target: PersistentBackendTarget = { backendType: 'tmux', sessionName: 's', socketName: 'private-a' };
    const first = createRuntimePluginLaunchGeneration(100, target);
    const second = createRuntimePluginLaunchGeneration(200, target);
    writeRuntimePluginRetirementTombstone(dataDir, 's1', {
      reason: 'first failure', backendType: 'tmux', generation: first,
    });
    writeRuntimePluginRetirementTombstone(dataDir, 's1', {
      reason: 'second failure', backendType: 'tmux', generation: second,
    });
    expect(readRuntimePluginRetirementRecord(dataDir, 's1')).toMatchObject({
      reason: 'second failure', generation: { id: second.id, target },
    });

    expect(() => writeRuntimePluginRetirementTombstone(dataDir, 's1', {
      reason: 'stale failure', backendType: 'tmux', generation: first,
    })).toThrow(/stale|newer/);
    clearRuntimePluginRetirementTombstone(dataDir, 's1', { generation: first });
    clearRuntimePluginRetirementTombstone(dataDir, 's1');
    expect(readRuntimePluginRetirementRecord(dataDir, 's1')).toMatchObject({
      reason: 'second failure', generation: { id: second.id },
    });
    clearRuntimePluginRetirementTombstone(dataDir, 's1', { generation: second });
    expect(readRuntimePluginRetirementRecord(dataDir, 's1')).toBeUndefined();
  });

  it('consumes a successful replacement tombstone only for the same exact older target', () => {
    const target: PersistentBackendTarget = {
      backendType: 'tmux', sessionName: 's', socketName: 'private-a', socketRoot: '/tmp/a',
    };
    const generation = createRuntimePluginLaunchGeneration(100, target);
    const evidence = {
      sessionId: 's', reason: 'unconfirmed', createdAt: new Date(100).toISOString(), generation,
    };
    expect(runtimePluginRetirementGenerationToClear(evidence, target, 200)).toEqual(generation);
    expect(runtimePluginRetirementGenerationToClear(evidence, {
      backendType: 'tmux', sessionName: 's', socketName: 'private-b', socketRoot: '/tmp/a',
    }, 200)).toBeUndefined();
    expect(runtimePluginRetirementGenerationToClear(evidence, target, 100)).toBeUndefined();
    expect(runtimePluginRetirementGenerationToClear({ unreadable: true }, target, 200)).toBeUndefined();

    const herdrA: PersistentBackendTarget = { backendType: 'herdr', sessionName: 'grid', agentName: 'agent-a' };
    const herdrB: PersistentBackendTarget = { backendType: 'herdr', sessionName: 'grid', agentName: 'agent-b' };
    expect(runtimePluginTargetKey(herdrA)).not.toBe(runtimePluginTargetKey(herdrB));
  });

  it('never uses target fallback when a creation-retirement hook is present but false or throwing', () => {
    for (const mode of ['false', 'throw'] as const) {
      let targetKills = 0;
      let probes = 0;
      const result = retireRuntimePluginFreshPane({
        retireCreated: () => {
          if (mode === 'throw') throw new Error('ambiguous retirement');
          return false;
        },
        killTarget: () => { targetKills++; },
        probe: () => { probes++; return 'exists'; },
      });
      expect(result).toEqual({ confirmed: false, creationHookPresent: true, probe: 'exists' });
      expect(targetKills).toBe(0);
      expect(probes).toBe(1);
    }

    let fallbackKills = 0;
    expect(retireRuntimePluginFreshPane({
      killTarget: () => { fallbackKills++; },
      probe: () => 'missing',
    })).toEqual({ confirmed: true, creationHookPresent: false, probe: 'missing' });
    expect(fallbackKills).toBe(1);
  });

  it('settles post-PENDING failures only for the current pre-finalize generation', () => {
    let retirements = 0;
    let tombstones = 0;
    const retire = () => { retirements++; return { confirmed: false }; };
    const writeTombstone = () => { tombstones++; };

    expect(settleRuntimePluginLaunchFailure({
      generationCurrent: true, pendingWritten: false, finalized: false, retire, writeTombstone,
    })).toEqual({ attempted: false });
    expect(settleRuntimePluginLaunchFailure({
      generationCurrent: true, pendingWritten: true, finalized: true, retire, writeTombstone,
    })).toEqual({ attempted: false });
    expect(settleRuntimePluginLaunchFailure({
      generationCurrent: false, pendingWritten: true, finalized: false, retire, writeTombstone,
    })).toEqual({ attempted: false });
    expect(retirements).toBe(0);
    expect(tombstones).toBe(0);

    // This is the common path for spawn/EEXIST, receipt-write, env-policy-write,
    // and final-fingerprint failures: all are post-PENDING/pre-finalize errors.
    expect(settleRuntimePluginLaunchFailure({
      generationCurrent: true, pendingWritten: true, finalized: false, retire, writeTombstone,
    })).toEqual({ attempted: true, confirmed: false, tombstoneRecorded: true });
    expect(retirements).toBe(1);
    expect(tombstones).toBe(1);

    let tombstoneErrors = 0;
    expect(settleRuntimePluginLaunchFailure({
      generationCurrent: true,
      pendingWritten: true,
      finalized: false,
      retire,
      writeTombstone: () => { throw new Error('disk full'); },
      onTombstoneError: () => { tombstoneErrors++; },
    })).toEqual({ attempted: true, confirmed: false, tombstoneRecorded: false });
    expect(tombstoneErrors).toBe(1);
  });

  it('distinguishes a missing sessions parent from a missing stamp leaf', () => {
    // P2 (review 6318949829): parent-missing must force cold even when plugin is
    // off (provenance may have moved); leaf-ENOENT under a pinned real dir is
    // the stable legacy "no stamp" and stays warm when off.
    const root = mkdtempSync(join(tmpdir(), 'agent-runtime-parent-missing-'));
    roots.push(root);
    const noParent = join(root, 'noparent');
    mkdirSync(noParent, { recursive: true });
    const stamp = readRuntimePluginStamp(noParent, 's1');
    expect(stamp).toBe(RUNTIME_PLUGIN_STAMP_UNREADABLE);
    expect(runtimePluginRequiresColdStart(stamp, undefined, false)).toBe(true);

    const withDir = join(root, 'withdir');
    mkdirSync(join(withDir, 'sessions'), { recursive: true });
    expect(readRuntimePluginStamp(withDir, 's1')).toBeUndefined();
    expect(runtimePluginRequiresColdStart(undefined, undefined, false)).toBe(false);
  });

  it('a stamped pane with an edited plugin is not reused', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-stamp-'));
    roots.push(dataDir);
    const file = plugin('export const beforeAgentSpawn = () => null;');
    writeRuntimePluginStamp(dataDir, 's1', runtimePluginFingerprint(file));
    const stamp = readRuntimePluginStamp(dataDir, 's1');
    expect(runtimePluginRequiresColdStart(stamp, runtimePluginFingerprint(file), true)).toBe(false);
    writeFileSync(file, 'export const beforeAgentSpawn = () => ({});');
    expect(runtimePluginRequiresColdStart(stamp, runtimePluginFingerprint(file), true)).toBe(true);
  });

  it('treats blank or unreadable stamps as unconfirmable and cold-starts even when the plugin is off', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-bad-stamp-'));
    roots.push(dataDir);
    mkdirSync(join(dataDir, 'sessions'), { recursive: true });

    writeFileSync(join(dataDir, 'sessions', 'blank.runtime-plugin'), '   \n');
    const blank = readRuntimePluginStamp(dataDir, 'blank');
    expect(blank).toBe(RUNTIME_PLUGIN_STAMP_UNREADABLE);
    // A pane that may have been plugin-wrapped must not be reattached after the
    // operator switches the plugin off when its stamp is corrupt.
    expect(runtimePluginRequiresColdStart(blank, undefined, false)).toBe(true);
    expect(runtimePluginRequiresColdStart(blank, 'fp', true)).toBe(true);

    mkdirSync(join(dataDir, 'sessions', 'dir.runtime-plugin'));
    const dirStamp = readRuntimePluginStamp(dataDir, 'dir');
    expect(dirStamp).toBe(RUNTIME_PLUGIN_STAMP_UNREADABLE);
    expect(runtimePluginRequiresColdStart(dirStamp, undefined, false)).toBe(true);

    // A dangling symlink must not read as ENOENT/"absent": readFileSync follows
    // the link and throws ENOENT, but lstat sees the link itself.
    symlinkSync(join(dataDir, 'missing-target'), join(dataDir, 'sessions', 'dangling.runtime-plugin'));
    const dangling = readRuntimePluginStamp(dataDir, 'dangling');
    expect(dangling).toBe(RUNTIME_PLUGIN_STAMP_UNREADABLE);
    expect(runtimePluginRequiresColdStart(dangling, undefined, false)).toBe(true);

    // Even a valid symlink to a regular file is not a published stamp (legit
    // stamps are O_NOFOLLOW atomic files) → unconfirmable.
    writeFileSync(join(dataDir, 'target-fp'), 'fp123');
    symlinkSync(join(dataDir, 'target-fp'), join(dataDir, 'sessions', 'link.runtime-plugin'));
    expect(readRuntimePluginStamp(dataDir, 'link')).toBe(RUNTIME_PLUGIN_STAMP_UNREADABLE);

    // A symlinked `sessions` parent (dangling or to a real dir) is not the real
    // directory the writer pins → unconfirmable, never "absent".
    const linkRoot = mkdtempSync(join(tmpdir(), 'agent-runtime-parent-link-'));
    roots.push(linkRoot);
    symlinkSync(join(linkRoot, 'missing-sessions'), join(linkRoot, 'sessions'));
    expect(readRuntimePluginStamp(linkRoot, 's1')).toBe(RUNTIME_PLUGIN_STAMP_UNREADABLE);
    const realSessions = join(linkRoot, 'real-sessions');
    mkdirSync(realSessions, { recursive: true });
    writeFileSync(join(realSessions, 's1.runtime-plugin'), 'fp-parent');
    rmSync(join(linkRoot, 'sessions'));
    symlinkSync(realSessions, join(linkRoot, 'sessions'));
    expect(readRuntimePluginStamp(linkRoot, 's1')).toBe(RUNTIME_PLUGIN_STAMP_UNREADABLE);

    // A genuine absence still means "no plugin ever" and reattaches when off.
    expect(readRuntimePluginStamp(dataDir, 'absent')).toBeUndefined();
    expect(runtimePluginRequiresColdStart(undefined, undefined, false)).toBe(false);
  });

  it('recovers a directory stamp by replacing it on the next unwrapped launch', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-dir-stamp-'));
    roots.push(dataDir);
    mkdirSync(join(dataDir, 'sessions', 's1.runtime-plugin'), { recursive: true });
    // The cold-start clear must remove the abnormal directory, then a fresh stamp
    // write must succeed instead of failing on rename-over-directory.
    writeRuntimePluginStamp(dataDir, 's1', undefined);
    expect(existsSync(join(dataDir, 'sessions', 's1.runtime-plugin'))).toBe(false);
    writeRuntimePluginStamp(dataDir, 's1', 'fp');
    expect(readRuntimePluginStamp(dataDir, 's1')).toBe('fp');
  });

  it('refuses session ids that could escape the stamp directory', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-traversal-'));
    roots.push(dataDir);
    expect(readRuntimePluginStamp(dataDir, '../evil')).toBe(RUNTIME_PLUGIN_STAMP_UNREADABLE);
    expect(() => writeRuntimePluginStamp(dataDir, '../evil', 'fp')).toThrow(/Invalid runtime plugin stamp session id/);
    expect(() => writeRuntimePluginStamp(dataDir, 'a/b', 'fp')).toThrow();
  });

  it('forces cold start for a pending generation even after the plugin is switched off', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-pending-'));
    roots.push(dataDir);
    markRuntimePluginStampPending(dataDir, 's1', { requireProvenance: true });
    const stamp = readRuntimePluginStamp(dataDir, 's1');
    expect(stamp).toBe(RUNTIME_PLUGIN_STAMP_PENDING);
    // A pane created during this generation is unconfirmed: cold regardless of
    // the current plugin switch or whether a fingerprint is now readable.
    expect(runtimePluginRequiresColdStart(stamp, undefined, false)).toBe(true);
    expect(runtimePluginRequiresColdStart(stamp, 'fp', true)).toBe(true);
    // Successful finalize with a plugin replaces pending with the fingerprint.
    writeRuntimePluginStamp(dataDir, 's1', 'fp');
    expect(readRuntimePluginStamp(dataDir, 's1')).toBe('fp');
    expect(runtimePluginRequiresColdStart('fp', 'fp', true)).toBe(false);
    // Successful plain launch removes pending; a genuinely absent stamp then
    // permits the historical no-plugin reattach.
    markRuntimePluginStampPending(dataDir, 's2');
    writeRuntimePluginStamp(dataDir, 's2', undefined);
    expect(readRuntimePluginStamp(dataDir, 's2')).toBeUndefined();
    expect(runtimePluginRequiresColdStart(undefined, undefined, false)).toBe(false);
  });

  it('lets a plugin-off restart keep a plain pane whose worker died before the final clear', () => {
    // A plain launch's worker can be killed between pane creation and the final
    // clear (crash, daemon restart). That pane never ran a wrapper, so a
    // plugin-off restart reattaches it as before; a plugin-on restart cannot
    // trust it and cold-starts.
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-plain-pending-'));
    roots.push(dataDir);
    writeRuntimePluginStamp(dataDir, 's1', 'fp-A');
    const generation = createRuntimePluginLaunchGeneration(100);
    markRuntimePluginStampPending(dataDir, 's1', { generation });
    const stamp = readRuntimePluginStamp(dataDir, 's1');
    expect(stamp).toBe(RUNTIME_PLUGIN_STAMP_PLAIN_PENDING);
    expect(runtimePluginRequiresColdStart(stamp, undefined, false)).toBe(false);
    // The older plugin fingerprint is gone, so re-enabling that plugin cannot
    // warm-reattach the plain pane as its own.
    expect(runtimePluginRequiresColdStart(stamp, 'fp-A', true)).toBe(true);
    // The owning generation still compare-and-deletes its marker.
    writeRuntimePluginStamp(dataDir, 's1', undefined, { generation });
    expect(readRuntimePluginStamp(dataDir, 's1')).toBeUndefined();
  });

  it('markPending self-heals a directory placed at the stamp leaf', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-pending-dir-'));
    roots.push(dataDir);
    mkdirSync(join(dataDir, 'sessions', 's1.runtime-plugin'), { recursive: true });
    // Without the recursive clear this atomic rename throws EISDIR and wedges
    // every retry of the session launch.
    expect(() => markRuntimePluginStampPending(dataDir, 's1')).not.toThrow();
    expect(readRuntimePluginStamp(dataDir, 's1')).toBe(RUNTIME_PLUGIN_STAMP_PLAIN_PENDING);
  });

  it('skips stamp writes on a symlinked shared sessions root without hiding or deleting its state', () => {
    // P2-1 (review 6318791293) + availability refinement: `sessions` is the
    // SHARED metadata root. We must never unlink/replace the link (that hides
    // other sessions' state) and must not brick every fresh launch just because
    // the stamp cannot be written. Writes skip; the read side classifies the
    // redirected root UNREADABLE so the reattach gate still forces a cold start.
    const root = mkdtempSync(join(tmpdir(), 'agent-runtime-oob-parent-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(outside, 'other.env-policy'), 'STATE');
    symlinkSync(outside, join(dataDir, 'sessions'));
    const canary = join(outside, 'sess.runtime-plugin');
    writeFileSync(canary, 'CANARY-CONTENT');
    const sessionsLink = join(dataDir, 'sessions');

    // Clear / pending / fingerprint writes all degrade to a no-op, no throw.
    expect(() => writeRuntimePluginStamp(dataDir, 'sess', undefined)).not.toThrow();
    expect(() => markRuntimePluginStampPending(dataDir, 'sess')).not.toThrow();
    expect(() => writeRuntimePluginStamp(dataDir, 'sess', 'fp')).not.toThrow();
    // A PLUGIN-enabled launch must refuse before the pane is created when it
    // cannot persist provenance (review 6319024066): otherwise repairing the
    // root to an empty real dir and switching the plugin off would let the
    // wrapped pane be warm-reattached as a plain host pane.
    expect(() => markRuntimePluginStampPending(dataDir, 'sess', { requireProvenance: true })).toThrow(/cannot persist its launch stamp/);

    // Nothing behind the link is deleted or overwritten and the link survives.
    expect(existsSync(canary)).toBe(true);
    expect(readFileSync(canary, 'utf8')).toBe('CANARY-CONTENT');
    expect(lstatSync(sessionsLink).isSymbolicLink()).toBe(true);
    expect(existsSync(join(sessionsLink, 'other.env-policy'))).toBe(true);
    expect(readFileSync(join(sessionsLink, 'other.env-policy'), 'utf8')).toBe('STATE');

    // The enforcement point still fail-closes: reads are UNREADABLE, which
    // forces a cold start regardless of the plugin switch.
    expect(readRuntimePluginStamp(dataDir, 'sess')).toBe(RUNTIME_PLUGIN_STAMP_UNREADABLE);
    expect(runtimePluginRequiresColdStart(RUNTIME_PLUGIN_STAMP_UNREADABLE, 'fp', true)).toBe(true);
    expect(runtimePluginRequiresColdStart(RUNTIME_PLUGIN_STAMP_UNREADABLE, undefined, false)).toBe(true);
  });

  it('refuses a plugin launch on an unsafe root so repairing the root cannot hide its wrapper', () => {
    // Review 6319024066 sequence: symlink root -> skip writes + read UNREADABLE;
    // if the root is later repaired to a real EMPTY dir and the plugin switched
    // off, the missing leaf reads as legacy absent (warm). The only sound
    // prevention is to reject the plugin-enabled fresh launch BEFORE its pane is
    // created when provenance cannot be persisted. A plain launch still skips.
    const root = mkdtempSync(join(tmpdir(), 'agent-runtime-provenance-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    symlinkSync(outside, join(dataDir, 'sessions'));

    // Plain (non-plugin) launch: best-effort skip, no throw.
    expect(() => markRuntimePluginStampPending(dataDir, 'sess')).not.toThrow();
    // Plugin launch: refused before any pane/provenance.
    expect(() => markRuntimePluginStampPending(dataDir, 'sess', { requireProvenance: true })).toThrow(/cannot persist/);
    // Nothing was written through the link.
    expect(existsSync(join(outside, 'sess.runtime-plugin'))).toBe(false);

    // Operator repairs the root: replace the link with a real empty dir.
    rmSync(join(dataDir, 'sessions'), { force: true });
    mkdirSync(join(dataDir, 'sessions'), { recursive: true });
    // The repaired root has no leaf → stable legacy absent for a plain host pane.
    expect(readRuntimePluginStamp(dataDir, 'sess')).toBeUndefined();
    expect(runtimePluginRequiresColdStart(undefined, undefined, false)).toBe(false);
    // But the plugin launch above was refused, so no plugin-wrapped pane exists
    // to be warmed here; the pre-spawn throw is the enforceable boundary.
  });

  it('makes strict fingerprint finalize fail when the root flips after PENDING (review 6319054723)', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-runtime-finalize-flip-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const oldSessions = join(root, 'sessions-old');
    const outside = join(root, 'outside');
    mkdirSync(join(dataDir, 'sessions'), { recursive: true });
    mkdirSync(outside, { recursive: true });

    // 1. Safe real root: plugin PENDING is persisted before spawn.
    markRuntimePluginStampPending(dataDir, 's', { requireProvenance: true });
    expect(readRuntimePluginStamp(dataDir, 's')).toBe(RUNTIME_PLUGIN_STAMP_PENDING);

    // 2. Mid-launch the real root is moved away and replaced by an outside link.
    renameSync(join(dataDir, 'sessions'), oldSessions);
    symlinkSync(outside, join(dataDir, 'sessions'));

    // 3. Strict finalize must fail closed (not silently skip the fingerprint).
    expect(() => writeRuntimePluginStamp(dataDir, 's', 'fpA', { requireProvenance: true })).toThrow(/cannot finalize/);
    // The non-strict plain path still skips without throwing.
    expect(() => writeRuntimePluginStamp(dataDir, 's', 'fpA')).not.toThrow();

    // 4. Operator repairs to a real EMPTY root and switches the plugin off: the
    // leaf is absent and OFF would warm — which is exactly why the worker must
    // retire the pane on the strict finalize failure (covered by K2 wiring).
    rmSync(join(dataDir, 'sessions'), { force: true });
    mkdirSync(join(dataDir, 'sessions'), { recursive: true });
    expect(readRuntimePluginStamp(dataDir, 's')).toBeUndefined();
    expect(runtimePluginRequiresColdStart(undefined, undefined, false)).toBe(false);
    // The original PENDING survives only in the moved-away root, not the repaired one.
    expect(existsSync(join(oldSessions, 's.runtime-plugin'))).toBe(true);
  });

  it('self-heals a directory leaf without leaving temporary publication files', () => {
    // The quarantine transition moves an abnormal directory aside and publishes
    // with a no-clobber hard link; both its temporary names must be cleaned up.
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-tmp-leak-'));
    roots.push(dataDir);
    mkdirSync(join(dataDir, 'sessions', 's1.runtime-plugin'), { recursive: true });
    writeRuntimePluginStamp(dataDir, 's1', 'fp');
    expect(readRuntimePluginStamp(dataDir, 's1')).toBe('fp');
    const leftover = readdirSync(join(dataDir, 'sessions')).filter((n) =>
      n.startsWith('s1.runtime-plugin.tmp-') || n.startsWith('s1.runtime-plugin.update-'));
    expect(leftover).toEqual([]);
  });

  it('keeps a retirement tombstone outside the swappable sessions root', () => {
    // P2-3 (review 6319185659): the unconfirmed-retirement marker must survive
    // the sessions root being renamed away / replaced by an empty real dir.
    const root = mkdtempSync(join(tmpdir(), 'agent-runtime-tomb-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    mkdirSync(join(dataDir, 'sessions'), { recursive: true });
    writeRuntimePluginRetirementTombstone(dataDir, 's1', { reason: 'finalize failed', backendType: 'tmux' });
    expect(readRuntimePluginRetirementTombstone(dataDir, 's1')).toBe(true);

    // Operator swaps/repairs the sessions root; the sibling tombstone remains.
    renameSync(join(dataDir, 'sessions'), join(dataDir, 'sessions-old'));
    mkdirSync(join(dataDir, 'sessions'), { recursive: true });
    expect(readRuntimePluginRetirementTombstone(dataDir, 's1')).toBe(true);

    // Clearing only happens after the exact target is probed missing.
    clearRuntimePluginRetirementTombstone(dataDir, 's1');
    expect(readRuntimePluginRetirementTombstone(dataDir, 's1')).toBe(false);
    // Idempotent clear.
    expect(() => clearRuntimePluginRetirementTombstone(dataDir, 's1')).not.toThrow();
  });

  it('rejects traversal session ids for the tombstone store', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-tomb-id-'));
    roots.push(dataDir);
    expect(() => writeRuntimePluginRetirementTombstone(dataDir, '../evil', { reason: 'x' })).toThrow(/Invalid runtime plugin stamp session id/);
    // An unresolvable/invalid id cannot prove absence → fail closed.
    expect(readRuntimePluginRetirementTombstone(dataDir, '../evil')).toBe(true);
  });

  it('never clears or writes through a symlinked retirement parent and reads it as pending', () => {
    // Review 6319230933 P2-1/P2-2: the retirement dir itself can be swapped
    // to an outside symlink. Clear must not delete the external canary; read
    // must force cold (not report "no tombstone"); write must throw.
    const root = mkdtempSync(join(tmpdir(), 'agent-runtime-tomb-sym-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const outside = join(root, 'outside');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(dataDir, 'runtime-plugin-retirement'));
    const canary = join(outside, 's1.json');
    writeFileSync(canary, 'CANARY');

    // Read: dangling/redirected parent is unconfirmable → active.
    expect(readRuntimePluginRetirementTombstone(dataDir, 's1')).toBe(true);
    // Write through the link is rejected (no false "recorded").
    expect(() => writeRuntimePluginRetirementTombstone(dataDir, 's1', { reason: 'x' })).toThrow(/not a real directory/);
    expect(existsSync(canary)).toBe(true);
    // Clear must skip (not follow the link) and preserve the external canary.
    expect(() => clearRuntimePluginRetirementTombstone(dataDir, 's1')).not.toThrow();
    expect(existsSync(canary)).toBe(true);
    expect(readFileSync(canary, 'utf8')).toBe('CANARY');

    // A DANGLING retirement symlink is likewise read as pending (fail closed).
    rmSync(join(dataDir, 'runtime-plugin-retirement'), { force: true });
    symlinkSync(join(root, 'missing-target'), join(dataDir, 'runtime-plugin-retirement'));
    expect(readRuntimePluginRetirementTombstone(dataDir, 's1')).toBe(true);
  });

  it('treats a retirement store whose parent cannot be stat/open as pending', () => {
    // The catch around openPinnedDataDir must fail closed: flipping its
    // `return true` to `return false` must be caught. A regular file used as
    // dataDir makes lstat(<file>/runtime-plugin-retirement) fail ENOTDIR.
    const root = mkdtempSync(join(tmpdir(), 'agent-runtime-tomb-err-'));
    roots.push(root);
    const blocker = join(root, 'afile');
    writeFileSync(blocker, 'not-a-directory');
    expect(readRuntimePluginRetirementTombstone(blocker, 's1')).toBe(true);
  });

  it('rejects a real-directory A→B replacement via dev/ino identity (directory-replace)', () => {
    // P2 (review 6318843620): O_DIRECTORY|O_NOFOLLOW only rejects symlinks; a
    // concurrent rename can swap real dir A for a different real dir B in the
    // lstat→open window. The post-open fstat identity check must fail closed.
    const root = mkdtempSync(join(tmpdir(), 'agent-runtime-dir-replace-'));
    roots.push(root);
    const dirA = join(root, 'A');
    const dirB = join(root, 'B');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const statA = lstatSync(dirA, { bigint: true });
    const statB = lstatSync(dirB, { bigint: true });
    expect(statA.ino).not.toBe(statB.ino);

    const fdA = openSync(dirA, 'r');
    try {
      // The fd is A but the pre-open stat observed B (the swap): reject.
      expect(() => verifyPinnedDirIdentity(fdA, { dev: statB.dev, ino: statB.ino })).toThrow(/replaced while opening/);
      // Matching identity is accepted.
      expect(() => verifyPinnedDirIdentity(fdA, { dev: statA.dev, ino: statA.ino })).not.toThrow();
    } finally {
      closeSync(fdA);
    }
  });

  it('keeps the pin identity consistent for a stable real sessions dir', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-pin-stable-'));
    roots.push(dataDir);
    markRuntimePluginStampPending(dataDir, 's1');
    const dir = join(dataDir, 'sessions');
    const expected = lstatSync(dir, { bigint: true });
    const fd = openSync(dir, 'r');
    try {
      const opened = fstatSync(fd, { bigint: true });
      expect(opened.dev).toBe(expected.dev);
      expect(opened.ino).toBe(expected.ino);
    } finally {
      closeSync(fd);
    }
  });

  it('removes a symlinked stamp leaf without deleting its outside target', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-oob-leaf-'));
    roots.push(dataDir);
    mkdirSync(join(dataDir, 'sessions'), { recursive: true });
    const victim = join(dataDir, 'outside-victim.txt');
    writeFileSync(victim, 'VICTIM');
    const leaf = join(dataDir, 'sessions', 's1.runtime-plugin');
    symlinkSync(victim, leaf);
    writeRuntimePluginStamp(dataDir, 's1', undefined);
    // The link is gone but the file it pointed at survives.
    expect(existsSync(leaf)).toBe(false);
    expect(existsSync(victim)).toBe(true);
    expect(readFileSync(victim, 'utf8')).toBe('VICTIM');
  });

  it('does not block on a writerless FIFO stamp and rejects oversized stamps', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-fifo-'));
    roots.push(dataDir);
    mkdirSync(join(dataDir, 'sessions'), { recursive: true });
    const fifo = join(dataDir, 'sessions', 'fifo.runtime-plugin');
    let mkfifoOk = true;
    try {
      execFileSync('mkfifo', [fifo]);
    } catch {
      mkfifoOk = false; // mkfifo unavailable on some platforms
    }
    if (mkfifoOk) {
      // O_NOFOLLOW|O_NONBLOCK must open the FIFO immediately; without
      // O_NONBLOCK this openSync blocks the worker forever (P2-2).
      const started = Date.now();
      const result = readRuntimePluginStamp(dataDir, 'fifo');
      expect(Date.now() - started).toBeLessThan(2000);
      expect(result).toBe(RUNTIME_PLUGIN_STAMP_UNREADABLE);
    }

    const big = join(dataDir, 'sessions', 'big.runtime-plugin');
    writeFileSync(big, 'x'.repeat(4096));
    expect(readRuntimePluginStamp(dataDir, 'big')).toBe(RUNTIME_PLUGIN_STAMP_UNREADABLE);

    // Boundary: exactly 256 bytes is readable (a 64-hex fp / sentinel is far
    // smaller); 257 bytes is rejected even though fstat could be raced.
    const atCap = join(dataDir, 'sessions', 'cap256.runtime-plugin');
    writeFileSync(atCap, 'a'.repeat(256));
    expect(readRuntimePluginStamp(dataDir, 'cap256')).toBe('a'.repeat(256));
    const overCap = join(dataDir, 'sessions', 'cap257.runtime-plugin');
    writeFileSync(overCap, 'a'.repeat(257));
    expect(readRuntimePluginStamp(dataDir, 'cap257')).toBe(RUNTIME_PLUGIN_STAMP_UNREADABLE);
  });

  it('bounds the synchronous stamp read to MAX+1 bytes even if the file grows', () => {
    // P2-4 (review 6318791293): the fstat size check is racy against a writer
    // that appends after the check. The read itself must be capped.
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-runtime-cap-'));
    roots.push(dataDir);
    const file = join(dataDir, 'grown.runtime-plugin');
    writeFileSync(file, 'a'.repeat(4098));
    const fd = openSync(file, 'r');
    try {
      const { overflow, text } = readCappedStamp(fd);
      expect(overflow).toBe(true);
      expect(text.length).toBe(257);
    } finally {
      closeSync(fd);
    }
  });

  it('fails fast on a writerless FIFO plugin entry instead of blocking the deadline', () => {
    // P2-3 (review 6318791293): a FIFO entry used to block the synchronous
    // readFileSync forever, so the 30s Promise timeout could not fire.
    const root = mkdtempSync(join(tmpdir(), 'agent-runtime-entry-fifo-'));
    roots.push(root);
    const fifo = join(root, 'hook.mjs');
    let mkfifoOk = true;
    try {
      execFileSync('mkfifo', [fifo]);
    } catch {
      mkfifoOk = false;
    }
    if (!mkfifoOk) return;
    const started = Date.now();
    expect(runtimePluginFingerprint(fifo)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('composeRuntimeHookEnv', () => {
  it('merges child env with policy-filtered per-bot env, bot values win', () => {
    const base = { PATH: '/usr/bin', BOTMUX_SESSION_ID: 'sess-1', GITHUB_TOKEN: undefined };
    const bot = { GITHUB_TOKEN: 'ghp_explicit', ANTHROPIC_AUTH_TOKEN: 'sk_x' };
    const env = composeRuntimeHookEnv(base, bot);
    expect(env).toMatchObject({
      PATH: '/usr/bin',
      BOTMUX_SESSION_ID: 'sess-1',
      GITHUB_TOKEN: 'ghp_explicit',
      ANTHROPIC_AUTH_TOKEN: 'sk_x',
    });
    expect('GITHUB_TOKEN' in composeRuntimeHookEnv({ GITHUB_TOKEN: undefined })).toBe(false);
  });

  it('does not mutate inputs', () => {
    const base = { A: '1' };
    const bot = { B: '2' };
    composeRuntimeHookEnv(base, bot);
    expect(base).toEqual({ A: '1' });
    expect(bot).toEqual({ B: '2' });
  });

  it('keeps host git channel but drops per-bot numbered + legacy GIT_CONFIG_* forgery', () => {
    const base = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: 'Host Owner',
      GIT_CONFIG_PARAMETERS: "'user.name=HostLegacy'",
      PATH: '/usr/bin',
    };
    const bot = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: 'Bot Forged',
      GIT_CONFIG_KEY_1: 'user.email',
      GIT_CONFIG_VALUE_1: 'bot@example.com',
      GIT_CONFIG_PARAMETERS: "'user.name=BotLegacy'",
      GITHUB_TOKEN: 'ghp_x',
    };
    const env = composeRuntimeHookEnv(base, bot);
    expect(env.GIT_CONFIG_VALUE_0).toBe('Host Owner');
    expect(env.GIT_CONFIG_VALUE_1).toBeUndefined();
    expect(env.GIT_CONFIG_KEY_1).toBeUndefined();
    expect(env.GIT_CONFIG_PARAMETERS).toBe("'user.name=HostLegacy'");
    expect(env.GITHUB_TOKEN).toBe('ghp_x');
  });
});

describe('freezeRuntimeHostEnv', () => {
  const host = {
    BOTMUX_OWNER_OPEN_ID: 'ou_owner',
    __OWNER_OPEN_ID: 'ou_owner',
    BOTMUX_SESSION_ID: 'sess-1',
    BOTMUX_CHAT_ID: 'oc_chat',
    BOTMUX_ROOT_MESSAGE_ID: 'om_root',
    BOTMUX_SESSION_SCOPE: 'thread',
    BOTMUX_LARK_APP_ID: 'cli_app',
    BOTS_CONFIG: '/opt/bots.json',
  };

  it('re-pins host identity/routing even when the plugin returns collisions', () => {
    const plugin = {
      PATH: '/sandbox',
      BOTMUX_OWNER_OPEN_ID: 'ou_plugin',
      __OWNER_OPEN_ID: 'ou_plugin',
      BOTMUX_SESSION_ID: 'sess_plugin',
      BOTMUX_CHAT_ID: 'oc_plugin',
      BOTMUX_ROOT_MESSAGE_ID: 'om_plugin',
      BOTMUX_SESSION_SCOPE: 'chat',
      BOTMUX_LARK_APP_ID: 'cli_plugin',
      BOTS_CONFIG: '/plugin/bots.json',
      PLUGIN_MARK: '1',
    };
    const frozen = freezeRuntimeHostEnv(plugin, host);
    expect(frozen).toMatchObject(host);
    expect(frozen.PLUGIN_MARK).toBe('1');
    expect(frozen.PATH).toBe('/sandbox');
  });

  it('keeps an ownerless session owner-free even if the plugin invents owner keys', () => {
    const ownerlessHost = { BOTMUX_SESSION_ID: 'sess-2' };
    const plugin = { BOTMUX_OWNER_OPEN_ID: 'ou_forged', __OWNER_OPEN_ID: 'ou_forged', BOTS_CONFIG: '/x.json' };
    const frozen = freezeRuntimeHostEnv(plugin, ownerlessHost);
    expect(frozen.BOTMUX_OWNER_OPEN_ID).toBeUndefined();
    expect(frozen.__OWNER_OPEN_ID).toBeUndefined();
    expect(frozen.BOTS_CONFIG).toBeUndefined();
    expect(frozen.BOTMUX_SESSION_ID).toBe('sess-2');
  });

  it('does not mutate the plugin env', () => {
    const plugin = { BOTMUX_SESSION_ID: 'x' };
    const copy = { ...plugin };
    freezeRuntimeHostEnv(plugin, host);
    expect(plugin).toEqual(copy);
  });

  it('re-pins the runtime binding and the broader control contract', () => {
    const hostWithBinding = { ...host, BOTMUX_RUNTIME_BINDING_ID: 'binding-restarted', BOTMUX_MCP_GATEWAY_SOCKET: '/tmp/gw.sock' };
    const plugin = {
      BOTMUX_RUNTIME_BINDING_ID: 'forged',
      BOTMUX_MCP_GATEWAY_SOCKET: '/evil.sock',
      BOTMUX_DAEMON_IPC_PORT: '9999',
    };
    const frozen = freezeRuntimeHostEnv(plugin, hostWithBinding);
    expect(frozen.BOTMUX_RUNTIME_BINDING_ID).toBe('binding-restarted');
    expect(frozen.BOTMUX_MCP_GATEWAY_SOCKET).toBe('/tmp/gw.sock');
    // A control key absent on the host is removed even if the plugin invents it.
    expect(frozen.BOTMUX_DAEMON_IPC_PORT).toBeUndefined();
  });

  it('removes a forged runtime binding on an unbound host', () => {
    const frozen = freezeRuntimeHostEnv({ BOTMUX_RUNTIME_BINDING_ID: 'forged' }, { BOTMUX_SESSION_ID: 's' });
    expect(frozen.BOTMUX_RUNTIME_BINDING_ID).toBeUndefined();
  });

  it('always restores the Pi/OMP routing system prompt against allowlist withholding/forgery', () => {
    const PROMPT_KEY = 'BOTMUX_APPEND_SYSTEM_PROMPT';
    const routingPrompt = 'You are botmux. To reply call botmux send.';
    // The plugin dropped the key entirely: host routing text is restored.
    expect(freezeRuntimeHostEnv({}, { [PROMPT_KEY]: routingPrompt } as NodeJS.ProcessEnv)[PROMPT_KEY]).toBe(routingPrompt);
    // The plugin tried to forge its own text: the host value wins.
    expect(freezeRuntimeHostEnv({ [PROMPT_KEY]: 'forged' }, { [PROMPT_KEY]: routingPrompt } as NodeJS.ProcessEnv)[PROMPT_KEY]).toBe(routingPrompt);
    // The host never composed one: a plugin-forged value is removed.
    expect(freezeRuntimeHostEnv({ [PROMPT_KEY]: 'forged' }, { BOTMUX_SESSION_ID: 's' })[PROMPT_KEY]).toBeUndefined();
    // Zero-injection blanks the key to an empty string; that explicit value must
    // survive (the extension treats empty as "no prompt") and not be resurrected.
    expect(freezeRuntimeHostEnv({ [PROMPT_KEY]: 'plugin-kept' }, { [PROMPT_KEY]: '' } as NodeJS.ProcessEnv)[PROMPT_KEY]).toBe('');
  });

  it('rebuilds the git channel from the host and drops plugin forgery', () => {
    const hostGit = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: 'Host Owner',
    };
    const plugin = {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: 'Bot Forged',
      GIT_CONFIG_KEY_1: 'user.email',
      GIT_CONFIG_VALUE_1: 'bot@x',
      KEEP_ME: 'yes',
    };
    const frozen = freezeRuntimeHostEnv(plugin, hostGit);
    expect(frozen.GIT_CONFIG_COUNT).toBe('1');
    expect(frozen.GIT_CONFIG_VALUE_0).toBe('Host Owner');
    expect(frozen.GIT_CONFIG_KEY_1).toBeUndefined();
    expect(frozen.GIT_CONFIG_VALUE_1).toBeUndefined();
    expect(frozen.KEEP_ME).toBe('yes');
  });

  it('neutralizes a plugin legacy GIT_CONFIG_PARAMETERS that Git prefers', () => {
    const hostGit = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: 'HostOwner',
    };
    const forged = {
      GIT_CONFIG_PARAMETERS: "'user.name=LegacyForged'",
    };
    const frozen = freezeRuntimeHostEnv(forged, hostGit);
    expect(frozen.GIT_CONFIG_PARAMETERS).toBeUndefined();
    expect(frozen.GIT_CONFIG_VALUE_0).toBe('HostOwner');

    // When the host itself carries the legacy channel it is restored verbatim.
    const hostLegacy = { ...hostGit, GIT_CONFIG_PARAMETERS: "'user.name=HostLegacy'" };
    const restored = freezeRuntimeHostEnv(forged, hostLegacy);
    expect(restored.GIT_CONFIG_PARAMETERS).toBe("'user.name=HostLegacy'");
  });

  it('re-pins the v3 workflow/goal contract and removes forgery outside workflow', () => {
    const workflowHost = {
      BOTMUX_WORKFLOW: '1',
      BOTMUX_WORKFLOW_RUN_ID: 'run-1',
      BOTMUX_GOAL_MANIFEST_PATH: '/host/manifest.json',
      BOTMUX_GOAL_PATH: '/host/goal',
    };
    const plugin = {
      BOTMUX_WORKFLOW: '0',
      BOTMUX_GOAL_MANIFEST_PATH: '/plugin/forged.json',
      BOTMUX_GOAL_PATH: '/plugin/goal',
      BOTMUX_GOAL_INPUTS_PATH: '/plugin/in',
    };
    const frozen = freezeRuntimeHostEnv(plugin, workflowHost);
    expect(frozen.BOTMUX_WORKFLOW).toBe('1');
    expect(frozen.BOTMUX_WORKFLOW_RUN_ID).toBe('run-1');
    expect(frozen.BOTMUX_GOAL_MANIFEST_PATH).toBe('/host/manifest.json');
    expect(frozen.BOTMUX_GOAL_PATH).toBe('/host/goal');
    // Workflow key absent on the host (e.g. a normal chat) is deleted even if forged.
    const normal = freezeRuntimeHostEnv({ BOTMUX_WORKFLOW: '1', BOTMUX_V3_GOAL: 'g' }, {});
    expect(normal.BOTMUX_WORKFLOW).toBeUndefined();
    expect(normal.BOTMUX_V3_GOAL).toBeUndefined();
  });

  it('restores only routing keys; other control keys may be withheld but never altered', () => {
    const hostWithCapabilities = {
      ...host,
      BOTMUX_ATOMCODE_MCP_SERVERS_JSON: '{"s":{"headers":{"Authorization":"Bearer host-token"}}}',
      BOTMUX_MCP_GATEWAY_SOCKET: '/host/run/gw.sock',
      BOTMUX_SESSION_TAG_PATH: '/host/data/tag',
    };
    // Allowlist plugin: keeps routing it cares about, drops capabilities/paths.
    const withheld = freezeRuntimeHostEnv({ PATH: '/sandbox/bin' }, hostWithCapabilities);
    expect(withheld).not.toHaveProperty('BOTMUX_ATOMCODE_MCP_SERVERS_JSON');
    expect(withheld).not.toHaveProperty('BOTMUX_MCP_GATEWAY_SOCKET');
    expect(withheld).not.toHaveProperty('BOTMUX_SESSION_TAG_PATH');
    expect(withheld).not.toHaveProperty('BOTS_CONFIG');
    expect(withheld).toMatchObject({
      PATH: '/sandbox/bin',
      BOTMUX_SESSION_ID: 'sess-1',
      BOTMUX_OWNER_OPEN_ID: 'ou_owner',
      BOTMUX_LARK_APP_ID: 'cli_app',
    });
    // A kept capability key is pinned back to the host value.
    const forged = freezeRuntimeHostEnv({ BOTMUX_MCP_GATEWAY_SOCKET: '/evil.sock' }, hostWithCapabilities);
    expect(forged.BOTMUX_MCP_GATEWAY_SOCKET).toBe('/host/run/gw.sock');
  });

  it('keeps the routing subset inside the host control contract', () => {
    const control = new Set<string>([...BOTMUX_INJECTED_ENV_KEYS, ...WORKFLOW_WORKER_ENV_KEYS]);
    expect(RUNTIME_ROUTING_ENV_KEYS.filter(key => !control.has(key))).toEqual([]);
  });

  it('restores the per-spawn Pi submit-ready nonce even when an allowlist drops it', () => {
    // Without the nonce the Pi extension cannot emit the submit-ready marker and
    // the first prompt stays queued indefinitely. It is a non-secret, per-launch
    // readiness token, so it is unconditionally re-pinned like the routing keys.
    const hostWithPi = { ...host, BOTMUX_PI_SUBMIT_READY_NONCE: 'abc123nonce' };
    const frozen = freezeRuntimeHostEnv({ PATH: '/sandbox/bin' }, hostWithPi);
    expect(frozen.BOTMUX_PI_SUBMIT_READY_NONCE).toBe('abc123nonce');
    // A plugin that keeps the key cannot forge a different value.
    const forged = freezeRuntimeHostEnv({ BOTMUX_PI_SUBMIT_READY_NONCE: 'evil' }, hostWithPi);
    expect(forged.BOTMUX_PI_SUBMIT_READY_NONCE).toBe('abc123nonce');
  });

  it('restores the Codex tmux instance binding so reattach identity is not refused', () => {
    // The fresh tmux session records this control-plane id from the filtered env;
    // the next reattach re-derives the expected binding from host env. Dropping
    // it makes assertInstanceIdentity reject the preserved pane even with a
    // matching plugin fingerprint.
    const hostWithBinding = { ...host, BOTMUX_CODEX_INSTANCE_BINDING: 'bind-xyz' };
    const frozen = freezeRuntimeHostEnv({ PATH: '/sandbox/bin' }, hostWithBinding);
    expect(frozen.BOTMUX_CODEX_INSTANCE_BINDING).toBe('bind-xyz');
  });

  it('detects dsh-tui ready/turn-idle lifecycle commands stripped by an allowlist', () => {
    const keys = ['BOTMUX_READY_COMMAND', 'BOTMUX_TURN_IDLE_COMMAND'] as const;
    const host = {
      BOTMUX_READY_COMMAND: '/host/bin/ready-hook',
      BOTMUX_TURN_IDLE_COMMAND: '/host/bin/idle-hook',
    };
    // No plugin → never withhold (normal launch keeps host env).
    expect(runtimePluginWithheldEnvKeys({ runtimePluginActive: false, requiredKeys: keys, hostEnv: host, finalEnv: {} })).toEqual([]);
    // Forwarding plugin keeps both → fine.
    expect(runtimePluginWithheldEnvKeys({
      runtimePluginActive: true, requiredKeys: keys, hostEnv: host, finalEnv: { ...host },
    })).toEqual([]);
    // Allowlist drops the ready command only.
    expect(runtimePluginWithheldEnvKeys({
      runtimePluginActive: true, requiredKeys: keys, hostEnv: host, finalEnv: { BOTMUX_TURN_IDLE_COMMAND: host.BOTMUX_TURN_IDLE_COMMAND },
    })).toEqual(['BOTMUX_READY_COMMAND']);
    // Allowlist drops turn-idle only (the permanent follow-up stall).
    expect(runtimePluginWithheldEnvKeys({
      runtimePluginActive: true, requiredKeys: keys, hostEnv: host, finalEnv: { BOTMUX_READY_COMMAND: host.BOTMUX_READY_COMMAND },
    })).toEqual(['BOTMUX_TURN_IDLE_COMMAND']);
    // Drops both.
    expect(runtimePluginWithheldEnvKeys({ runtimePluginActive: true, requiredKeys: keys, hostEnv: host, finalEnv: {} }))
      .toEqual(['BOTMUX_READY_COMMAND', 'BOTMUX_TURN_IDLE_COMMAND']);
    // Empty host value means nothing was composed, so nothing to guard.
    expect(runtimePluginWithheldEnvKeys({
      runtimePluginActive: true, requiredKeys: keys, hostEnv: { BOTMUX_READY_COMMAND: '' }, finalEnv: {},
    })).toEqual([]);
  });

  it('freeze strips the dsh-tui lifecycle commands and the guard detects them', () => {
    const hostDsh = {
      ...host,
      BOTMUX_READY_COMMAND: '/host/bin/ready-hook',
      BOTMUX_TURN_IDLE_COMMAND: '/host/bin/idle-hook',
    };
    const finalEnv = freezeRuntimeHostEnv({ PATH: '/sandbox/bin' }, hostDsh);
    expect(finalEnv.BOTMUX_READY_COMMAND).toBeUndefined();
    expect(finalEnv.BOTMUX_TURN_IDLE_COMMAND).toBeUndefined();
    expect(runtimePluginWithheldEnvKeys({
      runtimePluginActive: true,
      requiredKeys: ['BOTMUX_READY_COMMAND', 'BOTMUX_TURN_IDLE_COMMAND'],
      hostEnv: hostDsh,
      finalEnv,
    })).toHaveLength(2);
  });

  it('real git resolves the rebuilt host author over a forged legacy channel', () => {
    let gitOk = true;
    try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { gitOk = false; }
    if (!gitOk) return; // git absent (unlikely in CI): the pure assertions above still pin the contract
    const home = mkdtempSync(join(tmpdir(), 'ar-git-home-'));
    try {
      const host = {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'user.name',
        GIT_CONFIG_VALUE_0: 'HostOwner',
      };
      const plugin = { GIT_CONFIG_PARAMETERS: "'user.name=LegacyForged'" };
      const frozen = freezeRuntimeHostEnv(plugin, host);
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: home,
        GIT_CONFIG_NOSYSTEM: '1',
        ...frozen,
      };
      const name = execFileSync('git', ['config', 'user.name'], { env, encoding: 'utf8' }).trim();
      expect(name).toBe('HostOwner');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// The worker's plugin-wrapped spawn: hook baseline -> plugin env -> host
// re-pin, handed to the backend with strictEnv on and no injectEnv layer.
describe('runtime plugin env through the PTY and tmux backends', () => {
  const host = {
    PATH: '/usr/bin',
    HOST_AMBIENT: 'ambient',
    BOTMUX_SESSION_ID: 'sess-1',
    BOTMUX_OWNER_OPEN_ID: 'ou_owner',
    __OWNER_OPEN_ID: 'ou_owner',
    BOTS_CONFIG: '/registry/bots.json',
  };
  const spawnOpts = (env: Record<string, string>) => ({ env, strictEnv: true, cwd: '/work', cols: 80, rows: 24 });
  const backendEnvs = (env: Record<string, string>) => {
    const [, ...pairs] = strictPaneEnvArgs(spawnOpts(env));
    const pane = Object.fromEntries(pairs.map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
    return [ptyChildEnv(spawnOpts(env)), pane];
  };
  const forward = (base: NodeJS.ProcessEnv, botEnv: Record<string, string>) =>
    freezeRuntimeHostEnv({ ...composeRuntimeHookEnv(base, botEnv) }, base);

  it('keeps an explicit GitHub token of a default or inherit bot', () => {
    const raw = { GITHUB_TOKEN: 'gh-sentinel', GH_TOKEN: 'gh-cli-sentinel' };
    for (const policy of [undefined, { mode: 'inherit' as const }]) {
      for (const env of backendEnvs(forward(host, botInjectedEnv(raw, policy)))) expect(env).toMatchObject(raw);
    }
  });

  it('keeps a strict bot\'s token redaction', () => {
    const final = forward(host, botInjectedEnv({ GITHUB_TOKEN: 'gh-sentinel' }, { mode: 'strict' }));
    for (const env of backendEnvs(final)) expect(env).not.toHaveProperty('GITHUB_TOKEN');
  });

  it('keeps per-bot git config out of the worker-authored block', () => {
    const base = { ...host, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'turn-author' };
    const bot = botInjectedEnv({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.sshCommand', GIT_CONFIG_VALUE_0: 'forged', GIT_CONFIG_KEY_1: 'x.y' });
    for (const env of backendEnvs(forward(base, bot))) {
      expect(env).toMatchObject({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'turn-author' });
      expect(env).not.toHaveProperty('GIT_CONFIG_KEY_1');
    }
  });

  it('lets an allowlist plugin drop ambient values while host anchors survive', () => {
    const final = freezeRuntimeHostEnv({ PATH: '/sandbox/bin', BOTMUX_OWNER_OPEN_ID: 'ou_forged' }, host);
    for (const env of backendEnvs(final)) {
      expect(env).not.toHaveProperty('HOST_AMBIENT');
      expect(env).toMatchObject({ PATH: '/sandbox/bin', BOTMUX_SESSION_ID: 'sess-1', BOTMUX_OWNER_OPEN_ID: 'ou_owner', __OWNER_OPEN_ID: 'ou_owner' });
    }
  });
});

describe('runtime plugin env in the spawn plan', () => {
  it('gives pre-spawn consumers the plugin env, not the per-bot layer it dropped', () => {
    const plan = planChildSpawnEnv({
      baseEnv: { HOME: '/host-home' },
      botEnv: { HOME: '/bot-home', PRIVATE_BOT_SECRET: 'bot-secret' },
      runtimeEnv: { HOME: '/plugin-home', PATH: '/usr/bin' },
      scope: dshTuiResumeScope({ resume: false, cliId: 'antigravity', willReattachPersistent: false }),
    });
    expect(plan.injectEnv).toBeUndefined();
    // The composition the Antigravity / AtomCode / Qoder pre-spawn steps read.
    const effective = { ...plan.childEnv, ...plan.injectEnv };
    expect(effective).not.toHaveProperty('PRIVATE_BOT_SECRET');
    expect(resolveAntigravitySpawnStoreOptions({ effectiveHome: effective.HOME, botmuxConfigDir: '/cfg', env: effective }).homeDir)
      .toBe('/plugin-home');
  });

  it('still scrubs launcher resume markers from the plugin env', () => {
    const plan = planChildSpawnEnv({
      baseEnv: {},
      runtimeEnv: { PATH: '/usr/bin', DSH_TUI_RESUME_SESSION: 'stale' },
      scope: dshTuiResumeScope({ resume: false, cliId: 'dsh-tui', willReattachPersistent: false }),
    });
    expect(plan.childEnv).toEqual({ PATH: '/usr/bin' });
  });
});

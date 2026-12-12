import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { resolveAgentRuntime, composeRuntimeChildEnv } from '../src/core/agent-runtime.js';
import { buildBotWorkerEnv, buildSessionChildEnv, botInjectedEnv } from '../src/core/env-policy.js';

const roots: string[] = [];
const launch = { cliId: 'codex', bin: '/bin/echo', args: ['message'], cwd: '/tmp' };

function plugin(body: string) {
  const root = mkdtempSync(join(tmpdir(), 'agent-runtime-'));
  roots.push(root);
  const file = join(root, 'hook.mjs');
  writeFileSync(file, body);
  return file;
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
    expect(await resolveAgentRuntime(file, launch)).toEqual({
      bin: '/bin/wrapper', args: ['/bin/echo', 'message'], cwd: '/tmp', env: { CLI: 'codex' },
    });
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
  ])('refuses invalid hooks without fallback (%#)', async body => {
    await expect(resolveAgentRuntime(plugin(body), launch)).rejects.toThrow();
  });
});

describe('composeRuntimeChildEnv', () => {
  it('keeps host/session identity and registry pin while layering plugin env', () => {
    const base = {
      PATH: '/usr/bin:/bin',
      BOTMUX_SESSION_ID: 'sess-1',
      BOTMUX_OWNER_OPEN_ID: 'ou_owner',
      BOTS_CONFIG: '/opt/bots.json',
      UNSET_ME: undefined,
    };
    const pluginEnv = { RUNTIME_MARKER: '1', PATH: '/sandbox/bin:/usr/bin' };
    const merged = composeRuntimeChildEnv(base, pluginEnv);
    expect(merged).toMatchObject({
      BOTMUX_SESSION_ID: 'sess-1',
      BOTMUX_OWNER_OPEN_ID: 'ou_owner',
      BOTS_CONFIG: '/opt/bots.json',
      RUNTIME_MARKER: '1',
    });
    // Plugin overrides colliding keys; undefined base values are not emitted.
    expect(merged.PATH).toBe('/sandbox/bin:/usr/bin');
    expect('UNSET_ME' in merged).toBe(false);
  });

  it('does not mutate either input', () => {
    const base = { A: '1' };
    const pluginEnv = { B: '2' };
    composeRuntimeChildEnv(base, pluginEnv);
    expect(base).toEqual({ A: '1' });
    expect(pluginEnv).toEqual({ B: '2' });
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveAgentRuntime } from '../src/core/agent-runtime.js';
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

  it.each(['export const stub = true', 'export function beforeAgentSpawn() {}',
    'export function beforeAgentSpawn() { throw Error("stop") }',
    'export const beforeAgentSpawn = () => "direct"',
    'export const beforeAgentSpawn = () => ({ bin:"/tool", args:[], cwd:".", env:{} })',
    'export const beforeAgentSpawn = () => ({ bin:"/tool", args:[1], cwd:"/", env:{} })',
    'export const beforeAgentSpawn = () => ({ bin:"/tool", args:[], cwd:"/" })',
    'export const beforeAgentSpawn = () => ({ bin:"tool", args:[], cwd:"/", env:{} })',
    'export const beforeAgentSpawn = () => ({ bin:"/tool", args:[], cwd:"/", env:{ BAD:3 } })',
  ])('refuses invalid hooks without fallback (%#)', async body => {
    await expect(resolveAgentRuntime(plugin(body), launch)).rejects.toThrow();
  });
});

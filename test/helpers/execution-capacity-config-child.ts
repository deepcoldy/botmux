import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { nodeTsRunnerPrefix, spawnSyncTsScript } from './ts-runner.js';
import { fenceHomeRootedEnv } from './fence-home-env.js';
import { isInsideDir } from './require-fenced-data-dir.js';
import { scrubSessionTurnMarkerEnv } from '../../src/utils/child-env.js';

export function configChildHome(label: string): { root: string; env: NodeJS.ProcessEnv } {
  const fence = process.env.__TEST_DATA_DIR_FENCE;
  if (!fence || !isInsideDir(process.env.HOME, fence)) throw new Error('CONFIG requires HOME and DATA fences before fixtures');
  const root = mkdtempSync(join(fence, `config-${label}-`));
  const home = join(root, 'home');
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  fenceHomeRootedEnv(home, env);
  scrubSessionTurnMarkerEnv(env);
  env.SESSION_DATA_DIR = join(home, 'data');
  mkdirSync(env.SESSION_DATA_DIR);
  env.BOTMUX_CORE_STATE_DIR = env.SESSION_DATA_DIR;
  env.BOTMUX_GLOBAL_CONFIG_FILE = join(home, 'config.json');
  env.BOTS_CONFIG = join(home, 'bots.json');
  env.BOTMUX_NO_CLAIM = '1';
  delete env.BOTMUX_COORDINATION_MODE;
  delete env.BOTMUX_MANAGED_ACTIVATION_APP_ID;
  delete env.BOTMUX_MANAGED_ACTIVATION_JOB_ID;
  delete env.DBUS_SESSION_BUS_ADDRESS;
  delete env.XDG_RUNTIME_DIR;
  return { root, env };
}

export function runConfigChild(helper: 'reader' | 'startup', args: string[], env: NodeJS.ProcessEnv, label: string) {
  const script = fileURLToPath(new URL(`./execution-capacity-config-${helper}-child.ts`, import.meta.url));
  // Startup children load Node module.registerHooks plus tsx and crossed the
  // shared 25s bound on saturated hosted shards. Keep readers at 25s, while the
  // heavier startup probe remains independently bounded at 60s.
  const options = { cwd: process.cwd(), env, encoding: 'utf8' as const, timeout: helper === 'startup' ? 60_000 : 25_000, maxBuffer: 8 * 1024 * 1024 };
  // The startup observation loader is a real Node-22 module.registerHooks port.
  // Select Node with the existing runtime helper even when the parent is Bun;
  // ordinary reader children continue to use the parent's actual runtime.
  const node = helper === 'startup' ? nodeTsRunnerPrefix() : undefined;
  const cp = node ? spawnSync(node.command, [...node.prefixArgs, script, ...args], options)
    : spawnSyncTsScript(script, args, options);
  const receipt = { status: cp.status, signal: cp.signal, error: cp.error?.message,
    stdout: String(cp.stdout ?? ''), stderr: String(cp.stderr ?? '') };
  const archive = process.env.BOTMUX_CONFIG_EVIDENCE_DIR;
  if (archive) {
    const dir = resolve(archive);
    // The caller chooses an owned evidence namespace. No real-home paths.
    mkdirSync(dir, { recursive: true });
    const safe = label.replace(/[^a-zA-Z0-9_.-]/g, '_');
    writeFileSync(join(dir, `${safe}.child.json`), JSON.stringify({ script, args, ...receipt }, null, 2) + '\n');
  }
  return receipt;
}

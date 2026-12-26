import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { redactChildEnv, scrubExternalMemberEnv } from '../utils/child-env.js';
import { withFileLock } from '../utils/file-lock.js';

interface ServiceLaunch {
  cliPath: string;
  env: NodeJS.ProcessEnv;
  paneEnv?: NodeJS.ProcessEnv;
}

/** A shared service must inherit neither the first pane's authority nor the
 * worker's credentials. Only the OpenCode installation/state roots follow the
 * pane. Keep the host data root so tool commands and ask hooks find the fleet. */
export function openCodeServiceEnv(host: NodeJS.ProcessEnv, pane: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...host };
  // Strip managed wrapper paths while BOTMUX_IDENTITY_BIN is still available.
  scrubExternalMemberEnv(copy);
  const env = redactChildEnv(copy);
  for (const name of Object.keys(env)) {
    if (name.startsWith('BOTMUX_')) delete env[name];
  }
  delete env.OPENCODE_SESSION_ID;
  delete env.OPENCODE_CLI_CONFIG_CONTENT;
  for (const name of ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR']) {
    if (pane[name] !== undefined) env[name] = pane[name];
  }
  if (host.SESSION_DATA_DIR) env.SESSION_DATA_DIR = host.SESSION_DATA_DIR;
  return env;
}

/** Old 0.0.0-next builds do not have the stable service command. Never
 * accidentally launch a second backend for a wrapper or an external server. */
export function usesOpenCode2Service(version: string | undefined, args: readonly string[]): boolean {
  if (args.some(arg => arg === '--standalone' || arg === '--server' || arg.startsWith('--server='))) return false;
  const first = version?.trim().split(/\r?\n/, 1)[0]?.trim();
  return !first || first === 'unknown' || /^(?:(?:opencode2?|2)\s+)?v?2\.\d+\.\d+(?:\+[\w.-]+)?$/i.test(first);
}

/** OpenCode itself serializes concurrent starts across workers and owns
 * service.json. Recheck on every new pane. A failed start must abort launch
 * before the thin client can bootstrap its own service in the pane scope. */
export async function startOpenCode2SharedService(request: ServiceLaunch): Promise<void> {
  const env = openCodeServiceEnv(request.env, request.paneEnv ?? request.env);
  const incompatibleMarker = 'Background service uses an incompatible health protocol';
  const run = (command: 'start' | 'restart') => new Promise<{
    code: number | null; signal: NodeJS.Signals | null; incompatible: boolean;
  }>((done, reject) => {
    const child = spawn(request.cliPath, ['service', command], {
      cwd: env.HOME || homedir(), env, stdio: ['ignore', 'ignore', 'pipe'],
    });
    let incompatible = false;
    let suffix = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      if (incompatible) return;
      // Match incrementally without retaining an unbounded (or truncating a
      // potentially noisy) service log. Keep only enough bytes for a marker
      // split across two reads.
      const text = suffix + String(chunk);
      if (text.includes(incompatibleMarker)) incompatible = true;
      else suffix = text.slice(-(incompatibleMarker.length - 1));
    });
    child.once('error', reject);
    child.once('close', (code, signal) => done({ code, signal, incompatible }));
  });
  const started = await run('start');
  if (started.code === 0) return;
  // A live nightly can use a health protocol that a newly installed stable
  // client no longer accepts. Its ordinary TUI would replace that service; do
  // the equivalent restart HERE, outside the pane scope, rather than aborting
  // every launch or letting the pane perform the replacement with its creds.
  if (started.incompatible) {
    const state = env.XDG_STATE_HOME || join(env.HOME || homedir(), '.local/state');
    const registrationDir = join(state, 'opencode');
    mkdirSync(registrationDir, { recursive: true, mode: 0o700 });
    return withFileLock(join(registrationDir, '.botmux-service-prestart'), async () => {
      // Another worker (or an operator) may have repaired the registration
      // while this caller waited. Recheck instead of replacing that healthy
      // service with a second, overlapping restart.
      const rechecked = await run('start');
      if (rechecked.code === 0) return;
      if (!rechecked.incompatible) {
        throw new Error(`OpenCode 2 shared service start failed (${rechecked.signal ?? rechecked.code})`);
      }
      const restarted = await run('restart');
      if (restarted.code === 0) return;
      throw new Error(`OpenCode 2 shared service restart failed (${restarted.signal ?? restarted.code})`);
    });
  }
  throw new Error(`OpenCode 2 shared service start failed (${started.signal ?? started.code})`);
}

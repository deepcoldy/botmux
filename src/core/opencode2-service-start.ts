import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { redactChildEnv, scrubExternalMemberEnv } from '../utils/child-env.js';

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
  await new Promise<void>((done, reject) => {
    const child = spawn(request.cliPath, ['service', 'start'], {
      cwd: env.HOME || homedir(), env, stdio: 'ignore',
    });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) done();
      else reject(new Error(`OpenCode 2 shared service start failed (${signal ?? code})`));
    });
  });
}

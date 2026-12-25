import { readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { resolveBotmuxDataDir } from './data-dir.js';

/** A service's parent belongs to its first client, never to the tool call. */
export function isOpenCodeService(pid: number): boolean {
  if (process.platform !== 'linux') return false;
  try {
    if (!/^opencode2?$/.test(basename(readlinkSync(`/proc/${pid}/exe`)))) return false;
    const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    return argv[1] === 'serve' && argv[2] === '--service';
  } catch { return false; }
}

function initialEnv(pid: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const entry of readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) {
    const key = entry.slice(0, entry.indexOf('='));
    if (['HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'SESSION_DATA_DIR',
      'BOTMUX_SESSION_ID', 'OPENCODE_SESSION_ID'].includes(key)) env[key] = entry.slice(key.length + 1);
  }
  return env;
}

/** Verify the existing native lookup's live marker against the real tool
 * process tree. Never use the calling shell's XDG paths as proof. */
export function matchesOpenCodeService(
  lineage: number[], dataDir: string, nativeId: string, marker: { markerPid?: number; sessionId: string },
): boolean {
  try {
    if (!marker.markerPid) return false;
    const [service, child, shell] = lineage;
    const host = initialEnv(service);
    if (!host.HOME || host.HOME !== process.env.HOME || resolveBotmuxDataDir({ env: host }) !== dataDir) return false;
    // 2.6.4 inserts its bundled PTY helper, then injects the ID at shell
    // exec. Do not search arbitrary intermediate shells for a matching ID.
    const exe = readlinkSync(`/proc/${child}/exe`);
    let tool = child;
    if (basename(exe) === 'opencode-pty') {
      const cache = host.XDG_CACHE_HOME || join(host.HOME, '.cache');
      const bin = realpathSync(join(cache, 'opencode/bin/opencode-pty'));
      if (!/^[\w-][\w.-]*\/opencode-pty$/.test(relative(bin, exe))) return false;
      tool = shell;
    }
    if (!tool || initialEnv(tool).OPENCODE_SESSION_ID !== nativeId) return false;
    const client = initialEnv(marker.markerPid);
    if (client.BOTMUX_SESSION_ID !== marker.sessionId || !client.SESSION_DATA_DIR
      || resolve(client.SESSION_DATA_DIR) !== dataDir) return false;
    const state = client.XDG_STATE_HOME || (client.HOME && join(client.HOME, '.local/state'));
    if (!state || !isAbsolute(state)) return false;
    const registration = JSON.parse(readFileSync(join(state, 'opencode/service.json'), 'utf8'));
    if (registration.pid !== service) return false;
    const serverImage = statSync(`/proc/${service}/exe`, { bigint: true });
    const clientImage = statSync(`/proc/${marker.markerPid}/exe`, { bigint: true });
    return serverImage.dev === clientImage.dev && serverImage.ino === clientImage.ino;
  } catch {
    // Do not expose parse errors containing service.json credentials.
    return false;
  }
}

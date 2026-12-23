// Detects a daemon whose process is alive but whose event loop is not running
// (#4004: 92 minutes with no inbound, no log line and no watchdog firing).
// A log watcher alone can never see that failure because it produces no log.
// Two independent signals must agree, on two consecutive ticks:
//   1. the daemon's discovery descriptor heartbeat (rewritten every 30s by
//      the daemon's own event loop) is older than `staleMs`;
//   2. a bounded loopback IPC request gets no HTTP answer at all.
// Any HTTP answer — even 404 from a daemon that predates the ping route —
// proves the loop is turning, so it counts as alive.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { ClassifiedEntry } from './rules.js';
import type { BugfixWatcherState } from './state.js';

export interface DaemonDescriptorSnapshot {
  larkAppId: string;
  pid?: number;
  ipcPort: number;
  lastHeartbeat?: number;
}

export interface LivenessFinding {
  classified: ClassifiedEntry;
  source: string;
  botAppId: string;
}

export interface LivenessDeps {
  isPidAlive: (pid: number) => boolean;
  /** Resolves true when the daemon answered with any HTTP status in time. */
  ping: (descriptor: DaemonDescriptorSnapshot, signal?: AbortSignal) => Promise<boolean>;
  staleMs?: number;
}

export const DEFAULT_STALL_STALE_MS = 5 * 60_000;

/** Read every descriptor, including stale ones (listOnlineDaemons hides them,
 *  but a stale descriptor of a live pid is exactly the signal we need). */
export function readDaemonDescriptors(dataDir: string): DaemonDescriptorSnapshot[] {
  const dir = join(dataDir, 'dashboard-daemons');
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const out: DaemonDescriptorSnapshot[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const raw = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Record<string, unknown>;
      if (typeof raw.larkAppId !== 'string' || typeof raw.ipcPort !== 'number') continue;
      out.push({
        larkAppId: raw.larkAppId,
        ipcPort: raw.ipcPort,
        ...(typeof raw.pid === 'number' ? { pid: raw.pid } : {}),
        ...(typeof raw.lastHeartbeat === 'number' ? { lastHeartbeat: raw.lastHeartbeat } : {}),
      });
    } catch { /* a torn or foreign file is skipped */ }
  }
  return out;
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function checkDaemonLiveness(
  descriptors: DaemonDescriptorSnapshot[],
  state: BugfixWatcherState,
  now: number,
  deps: LivenessDeps,
  signal?: AbortSignal,
): Promise<LivenessFinding[]> {
  const staleMs = deps.staleMs ?? DEFAULT_STALL_STALE_MS;
  const findings: LivenessFinding[] = [];
  const seen = new Set<string>();
  const ageOf = (descriptor: DaemonDescriptorSnapshot) => descriptor.lastHeartbeat === undefined ? Infinity : now - descriptor.lastHeartbeat;
  const suspects = descriptors.filter(descriptor => descriptor.pid !== undefined
    && ageOf(descriptor) > staleMs
    && deps.isPidAlive(descriptor.pid));
  // Ping all suspects concurrently: serial 5s pings across many bots would
  // overrun the tick and delay shutdown.
  const answered = new Map(await Promise.all(suspects.map(async descriptor =>
    [descriptor.larkAppId, await deps.ping(descriptor, signal).catch(() => false)] as const)));
  for (const descriptor of descriptors) {
    seen.add(descriptor.larkAppId);
    const heartbeatAge = ageOf(descriptor);
    if (!answered.has(descriptor.larkAppId) || answered.get(descriptor.larkAppId) === true) {
      delete state.stallSuspects[descriptor.larkAppId];
      continue;
    }
    const since = state.stallSuspects[descriptor.larkAppId];
    if (since === undefined) {
      state.stallSuspects[descriptor.larkAppId] = now;
      continue; // debounce: require a second consecutive tick
    }
    const minutes = Math.round(heartbeatAge / 60_000);
    findings.push({
      source: 'supervisor-liveness',
      botAppId: descriptor.larkAppId,
      classified: {
        ruleId: 'daemon-stalled',
        category: 'daemon_stalled',
        disposition: 'notify',
        reference: '#4004',
        signature: createHash('sha256').update(`daemon-stalled|${descriptor.larkAppId}`).digest('hex').slice(0, 20),
        sample: `daemon pid ${descriptor.pid} is alive but its heartbeat is ${minutes} min old and loopback IPC gave no answer (event loop likely blocked); suspected since ${new Date(since).toISOString()}`,
      },
    });
  }
  for (const appId of Object.keys(state.stallSuspects)) {
    if (!seen.has(appId)) delete state.stallSuspects[appId];
  }
  return findings;
}

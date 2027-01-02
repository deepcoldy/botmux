/**
 * Lightweight cross-process discovery of online botmux daemons.
 *
 * Each daemon writes a descriptor file to `<dataDir>/dashboard-daemons/`
 * (containing larkAppId, ipcPort, pid, lastHeartbeat, and optional protocol
 * audiences) and refreshes its heartbeat periodically. Any other process —
 * CLI subcommands, dashboard, other daemons — can read this directory to
 * discover live peers, no shared in-memory state required.
 *
 * A daemon is considered offline if its heartbeat hasn't been refreshed in
 * the last DAEMON_HEARTBEAT_STALE_MS (utils/daemon-heartbeat.ts — shared with
 * dashboard/registry.ts and the session-store occupancy lease TTL).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveBotmuxDataDir } from '../core/data-dir.js';
import { DAEMON_HEARTBEAT_STALE_MS } from './daemon-heartbeat.js';
import { pidNotProvablyGone } from './process-alive.js';
import { parseLarkConnectionHealth, type LarkConnectionHealth } from '../im/lark/transport/connection-health.js';
import { parseLarkMonthlyQuotaHealth, type LarkMonthlyQuotaHealth } from '../im/lark/monthly-quota-health.js';

export interface OnlineDaemonInfo {
  larkConnection?: LarkConnectionHealth | null;
  larkMonthlyQuota?: LarkMonthlyQuotaHealth;
  larkAppId: string;
  ipcPort: number;
  /** Random per-process audience for authenticated Workflow v3 mutations. */
  bootInstanceId?: string;
  /** Auth protocol advertised atomically with bootInstanceId + ipcPort. */
  workflowIpcProtocol?: string;
  executionCapacityIpcProtocol?: 'v1';
  /** Internal target-authoritative dispatch launch protocol. */
  dispatchLaunchIpcProtocol?: 'v1';
  /** Existing-topic first-turn launch with target-verified working directory. */
  dispatchLaunchTopicStartProtocol?: 'v1';
  sharedDispatchProtocol?: 'v1';
  dispatchTopicDefaultsProtocol?: 'v1';
  dispatchDirectOrchestrationProtocol?: 'v1';
  /** Applies a workflow run's Gate-2 working dir to its node sessions
   *  (design 2026-11-03 §15.4). Absent = an older daemon that ignores it. */
  workflowNodeWorkingDir?: 'v1';
  /** Reads a run.json carrying the launching draft's project and starts a
   *  node of a bot without a default working dir there (§15.4). Absent = an
   *  older daemon, which rejects such a run.json: the project is not
   *  written for a run it executes. */
  workflowNodeProjectDir?: 'v1';
  /** Handles a workflow handoff in the run's main topic (design 2026-11-03
   *  §5.5: queued as its own turn, attempt-scoped session marker). Absent =
   *  an older daemon, which gets node-topic handoffs only. */
  workflowMainPlacement?: 'v1';
  /** Presence-based session-store capability. Copy only; never a write permit. */
  sessionStoreProtocol?: string;
  /** Running binary version. Copy only; never compared by size. */
  botmuxVersion?: string;
  runtimeBuildId?: string;
  botName?: string;
  cliId?: string;
  pid?: number;
  lastHeartbeat?: number;
}

/** `dataDir` lets a caller that already resolved a data dir keep the daemon
 *  probe and its store access on the SAME directory. Omitting it falls back to
 *  the process-wide resolution, which is what every host-CLI caller wants. */
function registryDir(dataDir?: string): string {
  return join(dataDir ?? resolveBotmuxDataDir(), 'dashboard-daemons');
}

/** Parse a loopback daemon IPC port from a descriptor or injected env value. */
export function parseDaemonIpcPort(value: unknown): number | undefined {
  const port = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim()
      ? Number(value)
      : Number.NaN;
  return Number.isSafeInteger(port) && port >= 1 && port <= 65_535
    ? port
    : undefined;
}

/**
 * Prefer host-visible daemon discovery, then fall back to the port explicitly
 * injected into an isolated CLI. The fallback is only a loopback address
 * marker; individual daemon routes still authenticate their own requests.
 */
export function resolveDaemonIpcPort(
  discovered: unknown,
  injected: unknown,
): number | undefined {
  return parseDaemonIpcPort(discovered) ?? parseDaemonIpcPort(injected);
}

/** Past this a stale descriptor is a leftover whose pid may have been recycled. */
const UNRESPONSIVE_MAX_AGE_MS = 30 * 60_000;

function isUnresponsive(d: Partial<OnlineDaemonInfo>, ageMs: number): boolean {
  return ageMs <= UNRESPONSIVE_MAX_AGE_MS
    && Number.isSafeInteger(d.pid) && (d.pid as number) > 1 && pidNotProvablyGone(d.pid as number);
}

function hasLivePid(d: Partial<OnlineDaemonInfo>): boolean {
  return Number.isSafeInteger(d.pid) && (d.pid as number) > 1 && pidNotProvablyGone(d.pid as number);
}

export interface DaemonDiscoverySnapshot {
  /** Fresh enough to contact for a destructive sweep. */
  online: OnlineDaemonInfo[];
  /** Alive but stale: safe to probe for counts, never swept synchronously. */
  unresponsive: OnlineDaemonInfo[];
  /** Too old to trust for IPC while its pid still exists: unknown, never zero. */
  unresolved: OnlineDaemonInfo[];
}

type Availability = keyof DaemonDiscoverySnapshot;
interface RegistryEntry { info: OnlineDaemonInfo; availability: Availability }

function scanDaemonRegistry(
  dataDir: string | undefined,
  opts: { strict?: boolean; includeUnresponsive?: boolean },
  includeUnresolved: boolean,
): RegistryEntry[] {
  const dir = registryDir(dataDir);
  // No existsSync pre-check: it also answers false on EACCES, which strict
  // mode must surface. A registry that was never created (ENOENT) is empty.
  const now = Date.now();
  const out: RegistryEntry[] = [];
  let names: string[] = [];
  try { names = readdirSync(dir); } catch (err) {
    if (opts.strict && (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return [];
  }
  for (const f of names) {
    if (!f.endsWith('.json')) continue;
    try {
      const raw = readFileSync(join(dir, f), 'utf-8');
      const d = JSON.parse(raw) as Partial<OnlineDaemonInfo>;
      if (typeof d.ipcPort !== 'number' || typeof d.larkAppId !== 'string') continue;
      const ageMs = now - (d.lastHeartbeat ?? 0);
      let availability: Availability = 'online';
      if (ageMs > DAEMON_HEARTBEAT_STALE_MS) {
        if (opts.includeUnresponsive && isUnresponsive(d, ageMs)) availability = 'unresponsive';
        else if (includeUnresolved && hasLivePid(d)) availability = 'unresolved';
        else continue;
      }
      const larkConnection = parseLarkConnectionHealth(d.larkConnection);
      const larkMonthlyQuota = parseLarkMonthlyQuotaHealth(d.larkMonthlyQuota);
      const info: OnlineDaemonInfo = {
        ...(larkConnection !== undefined ? { larkConnection } : {}),
        ...(larkMonthlyQuota !== undefined ? { larkMonthlyQuota } : {}),
        larkAppId: d.larkAppId,
        ipcPort: d.ipcPort,
        ...(typeof d.bootInstanceId === 'string' && d.bootInstanceId
          ? { bootInstanceId: d.bootInstanceId }
          : {}),
        ...(typeof d.workflowIpcProtocol === 'string' && d.workflowIpcProtocol
          ? { workflowIpcProtocol: d.workflowIpcProtocol }
          : {}),
        ...(d.executionCapacityIpcProtocol === 'v1' ? { executionCapacityIpcProtocol: d.executionCapacityIpcProtocol } : {}),
        ...(d.dispatchLaunchIpcProtocol === 'v1'
          ? { dispatchLaunchIpcProtocol: d.dispatchLaunchIpcProtocol }
          : {}),
        ...(d.sharedDispatchProtocol === 'v1' ? { sharedDispatchProtocol: 'v1' as const } : {}),
        ...(d.dispatchDirectOrchestrationProtocol === 'v1' ? { dispatchDirectOrchestrationProtocol: 'v1' as const } : {}),
        ...(d.dispatchTopicDefaultsProtocol === 'v1' ? { dispatchTopicDefaultsProtocol: 'v1' as const } : {}),
        ...(d.dispatchLaunchTopicStartProtocol === 'v1'
          ? { dispatchLaunchTopicStartProtocol: d.dispatchLaunchTopicStartProtocol }
          : {}),
        ...(d.workflowNodeWorkingDir === 'v1' ? { workflowNodeWorkingDir: d.workflowNodeWorkingDir } : {}),
        ...(d.workflowNodeProjectDir === 'v1' ? { workflowNodeProjectDir: d.workflowNodeProjectDir } : {}),
        ...(d.workflowMainPlacement === 'v1' ? { workflowMainPlacement: d.workflowMainPlacement } : {}),
        ...(typeof d.sessionStoreProtocol === 'string' && d.sessionStoreProtocol
          ? { sessionStoreProtocol: d.sessionStoreProtocol }
          : {}),
        ...(typeof d.botmuxVersion === 'string' && d.botmuxVersion
          ? { botmuxVersion: d.botmuxVersion }
          : {}),
        ...(typeof d.runtimeBuildId === 'string' && /^[a-f0-9]{64}$/.test(d.runtimeBuildId)
          ? { runtimeBuildId: d.runtimeBuildId } : {}),
        ...(typeof d.botName === 'string' && d.botName.trim() ? { botName: d.botName.trim() } : {}),
        ...(typeof d.cliId === 'string' && d.cliId.trim() ? { cliId: d.cliId.trim() } : {}),
        pid: d.pid,
        lastHeartbeat: d.lastHeartbeat,
      };
      out.push({ info, availability });
    } catch { /* malformed — skip */ }
  }
  return out;
}

/** One registry read for overload accounting: unresolved is not contactable, but
 *  it still makes the machine-wide count incomplete. */
export function readDaemonDiscovery(dataDir?: string, opts: { strict?: boolean } = {}): DaemonDiscoverySnapshot {
  const out: DaemonDiscoverySnapshot = { online: [], unresponsive: [], unresolved: [] };
  for (const entry of scanDaemonRegistry(dataDir, { ...opts, includeUnresponsive: true }, true)) {
    out[entry.availability].push(entry.info);
  }
  return out;
}

/** List every daemon whose descriptor file is fresh (heartbeat within STALE_MS).
 *  `strict`: an unlistable registry dir throws instead of reading as "nobody
 *  online" — for callers that must not mistake an unreadable registry for an
 *  empty one. Malformed individual descriptors are skipped either way.
 *  `includeUnresponsive`: also list daemons whose heartbeat went stale while
 *  their process still exists — on an overloaded host that is a stuck daemon,
 *  not an offline one. */
export function listOnlineDaemons(
  dataDir?: string,
  opts: { strict?: boolean; includeUnresponsive?: boolean } = {},
): OnlineDaemonInfo[] {
  return scanDaemonRegistry(dataDir, opts, false).flatMap(entry =>
    entry.availability === 'online' || (opts.includeUnresponsive && entry.availability === 'unresponsive')
      ? [entry.info]
      : []);
}

/** Find a specific online daemon by larkAppId. Returns null if offline / not found. */
export function findOnlineDaemon(larkAppId: string, dataDir?: string): OnlineDaemonInfo | null {
  return listOnlineDaemons(dataDir).find(d => d.larkAppId === larkAppId) ?? null;
}

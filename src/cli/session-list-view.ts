import { readFileSync, statSync } from 'node:fs';
import { isRemoteBackendId, isRemoteCliId } from '../core/remote-cli-ids.js';
import { isProcessAlive } from '../core/session-liveness.js';
import { isSharedAdoptPersistedSession } from '../core/shared-adopt.js';
import { type ClosedSessionResumeEligibility } from '../core/session-resume-eligibility.js';
import { expandHome } from '../core/working-dir.js';
import { isWecomFleetMemberName } from '../im/wecom/config/fleet-member-name.js';
import type { LarkMonthlyQuotaHealth } from '../im/lark/monthly-quota-health.js';
import type { FleetStatus, FleetStatusRow } from '../core/fleet-runtime.js';
import { isHeadlessChatId } from '../services/headless-session-store.js';
import { closedSessionNonResumableShortTag, closedSessionNonResumableSummary } from './resume-error.js';
import { isColdResumeDormant, isRealManagedSession, type SessionListMarkers } from './session-list-liveness.js';

export type ProcessLivenessObservation = 'alive' | 'dead' | 'unknown';

export interface ProcessLivenessOptions {
  /** True inside a Linux PID-namespace sandbox where host PIDs are invisible. */
  hostProcessesHidden?: boolean;
  /** True inside any sandbox (including macOS Seatbelt) where host paths may be masked or read-denied. */
  hostFilesystemHidden?: boolean;
  /** Injectable process probe for unit tests (defaults to EPERM-aware shared `isProcessAlive`). */
  isAlive?: (pid: number) => boolean;
}

export type SessionDisplayStatus =
  | 'closed'
  | 'adopt'
  | 'online'
  | 'dormant'
  | 'stopped'
  | 'idle'
  | 'unknown';

export interface SessionViewLike extends SessionListMarkers {
  sessionId: string;
  chatId?: string;
  title?: string;
  status: 'active' | 'closed';
  createdAt: string;
  closedAt?: string;
  pid?: number;
  workingDir?: string;
  backendType?: string;
  cliId?: string;
  remoteBackendState?: unknown;
  riffParentTaskId?: string;
  adoptedFrom?: { originalCliPid?: number };
  existingAppServerEndpoint?: string;
  sharedServer?: unknown;
}

/**
 * Safely parse `~/.botmux/.dashboard-port`.
 * Never throws on ENOENT / EACCES / EISDIR / TOCTOU races, and rejects any
 * value outside the valid TCP port range 1..65535.
 */
export function readDashboardPortFile(portFilePath: string): number | null {
  let raw: string;
  try {
    raw = readFileSync(portFilePath, 'utf-8').trim();
  } catch {
    return null;
  }
  if (!/^\d+$/.test(raw)) return null;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

/**
 * True when the session's workingDir lives on a remote execution host (e.g.
 * Riff / Mojo / remote-runner) and therefore cannot be validated with a local
 * `existsSync` probe.
 */
export function hasNonLocalWorkingDir(
  s: Pick<SessionViewLike, 'backendType' | 'cliId' | 'remoteBackendState' | 'riffParentTaskId'>,
): boolean {
  if (s.backendType && isRemoteBackendId(s.backendType)) return true;
  if (isRemoteCliId(s.cliId)) return true;
  if (s.remoteBackendState) return true;
  if (s.riffParentTaskId) return true;
  return false;
}

/**
 * Check whether a local session's recorded `workingDir` is missing on disk.
 * Remote backends, sandboxed hosts (including macOS Seatbelt where host files
 * may be read-denied even though host processes stay visible), and permission-
 * denied probes (`EACCES`/`EPERM`) return `false` so unreadable host paths are
 * never mislabelled as `[missing-dir]`.
 */
export function isSessionWorkingDirMissing(
  s: Pick<SessionViewLike, 'workingDir' | 'backendType' | 'cliId' | 'remoteBackendState' | 'riffParentTaskId'>,
  opts?: { exists?: (path: string) => boolean; hostFilesystemHidden?: boolean },
): boolean {
  if (opts?.hostFilesystemHidden) return false;
  if (!s.workingDir || !s.workingDir.trim()) return false;
  if (hasNonLocalWorkingDir(s)) return false;
  const target = expandHome(s.workingDir);
  if (opts?.exists) return !opts.exists(target);
  try {
    statSync(target);
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

function isAdoptedViewSession(s: Pick<SessionViewLike, 'adoptedFrom'>): boolean {
  return !!s.adoptedFrom && typeof s.adoptedFrom === 'object';
}

function isAnyAdoptSession(
  s: Pick<SessionViewLike, 'title' | 'adoptedFrom' | 'existingAppServerEndpoint' | 'sharedServer'>,
): boolean {
  return isAdoptedViewSession(s)
    || isSharedAdoptPersistedSession(s as Pick<import('../types.js').Session, 'adoptedFrom' | 'existingAppServerEndpoint' | 'sharedServer'>)
    || !!s.title?.startsWith('Adopt:');
}

function adoptedOriginalPid(s: Pick<SessionViewLike, 'adoptedFrom'>): number | undefined {
  const pid = isAdoptedViewSession(s) ? s.adoptedFrom?.originalCliPid : undefined;
  return typeof pid === 'number' && pid > 0 ? pid : undefined;
}

/**
 * Observe whether a recorded PID is alive, dead, or unobservable (e.g. inside a
 * PID-isolated Linux sandbox where host PIDs are hidden).
 *
 * Inside a PID namespace, persisted host PIDs share no identity with the
 * sandbox's namespace PIDs — even a numeric collision with `process.pid` must
 * stay `unknown` without independent identity evidence.
 */
export function observeProcessLiveness(
  pid: number | undefined,
  opts?: ProcessLivenessOptions,
): ProcessLivenessObservation {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return 'dead';
  if (opts?.hostProcessesHidden) return 'unknown';
  const probe = opts?.isAlive ?? isProcessAlive;
  return probe(pid) ? 'alive' : 'dead';
}

export function isDormantActiveSession(
  s: SessionViewLike,
  opts?: ProcessLivenessOptions,
): boolean {
  if (s.status !== 'active' || isAdoptedViewSession(s) || !isColdResumeDormant(s)) return false;
  if (!s.pid) return true;
  // Only classify as dormant when the recorded worker PID is provably dead;
  // in a PID-hidden sandbox an unobservable PID must not be reported as dormant.
  return observeProcessLiveness(s.pid, opts) === 'dead';
}

export function computeSessionDisplayStatus(
  s: SessionViewLike,
  opts?: ProcessLivenessOptions,
): SessionDisplayStatus {
  if (s.status === 'closed') return 'closed';
  if (isAdoptedViewSession(s)) {
    const pid = adoptedOriginalPid(s);
    if (pid) {
      const obs = observeProcessLiveness(pid, opts);
      return obs === 'alive' ? 'adopt' : obs === 'unknown' ? 'unknown' : 'stopped';
    }
    if (s.pid) {
      const obs = observeProcessLiveness(s.pid, opts);
      return obs === 'alive' ? 'adopt' : obs === 'unknown' ? 'unknown' : 'idle';
    }
    return 'idle';
  }
  if (isColdResumeDormant(s)) {
    if (!s.pid) return 'dormant';
    const obs = observeProcessLiveness(s.pid, opts);
    if (obs === 'alive') return 'online';
    if (obs === 'unknown') return 'unknown';
    return 'dormant';
  }
  if (!s.pid) return 'idle';
  const obs = observeProcessLiveness(s.pid, opts);
  if (obs === 'alive') return 'online';
  if (obs === 'unknown') return 'unknown';
  return 'stopped';
}

export function formatSessionDuration(ms: number): string {
  const clamped = Math.max(0, ms);
  const seconds = Math.floor(clamped / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  return `${days}d${hours % 24}h`;
}

/**
 * Format uptime for a session row:
 * - active sessions count from `createdAt` to `nowMs`;
 * - closed sessions freeze at `closedAt - createdAt` when `closedAt >= createdAt`,
 *   or render `-` when `closedAt` is absent/invalid.
 */
export function formatSessionUptime(
  s: Pick<SessionViewLike, 'status' | 'createdAt' | 'closedAt'>,
  nowMs: number = Date.now(),
): string {
  const createdMs = new Date(s.createdAt).getTime();
  if (!Number.isFinite(createdMs)) return '-';
  if (s.status === 'closed') {
    if (!s.closedAt) return '-';
    const closedMs = new Date(s.closedAt).getTime();
    if (!Number.isFinite(closedMs) || closedMs < createdMs) return '-';
    return formatSessionDuration(closedMs - createdMs);
  }
  return formatSessionDuration(Math.max(0, nowMs - createdMs));
}

export function formatClosedSessionTargetLabel(
  s: Pick<SessionViewLike, 'backendType'>,
  eligibility: ClosedSessionResumeEligibility,
): string {
  if (eligibility.resumable === true) {
    return s.backendType ? `${s.backendType} (closed)` : 'closed';
  }
  if (eligibility.resumable === null) {
    return s.backendType ? `${s.backendType} (closed, 待确认)` : 'closed (待确认)';
  }
  const tag = closedSessionNonResumableShortTag(eligibility.error);
  return s.backendType
    ? `${s.backendType} (不可恢复: ${tag})`
    : `closed (不可恢复: ${tag})`;
}

export function formatClosedListFooter(
  totalClosed: number,
  resumableCount: number,
  unknownCount = 0,
): string {
  const nonResumableCount = Math.max(0, totalClosed - resumableCount - unknownCount);
  if (resumableCount === 0 && unknownCount === 0) {
    return `共 ${totalClosed} 个已关闭会话（均不可恢复）`;
  }
  if (unknownCount === 0) {
    if (nonResumableCount === 0) {
      return `共 ${totalClosed} 个已关闭会话（可用 botmux resume <id> 恢复）`;
    }
    return `共 ${totalClosed} 个已关闭会话（其中 ${resumableCount} 个可用 botmux resume <id> 恢复，${nonResumableCount} 个不可恢复）`;
  }
  const parts: string[] = [];
  if (resumableCount > 0) parts.push(`${resumableCount} 个可用 botmux resume <id> 恢复`);
  parts.push(`${unknownCount} 个待确认可恢复性`);
  if (nonResumableCount > 0) parts.push(`${nonResumableCount} 个不可恢复`);
  return `共 ${totalClosed} 个已关闭会话（其中 ${parts.join('，')}）`;
}

export function formatAllListFooter(
  total: number,
  activeCount: number,
  dormantCount: number,
  closedCount: number,
  nonResumableClosedCount: number,
  unknownClosedCount = 0,
): string {
  const dormantNote = dormantCount > 0 ? `，含 ${dormantCount} 个休眠` : '';
  const closedSub: string[] = [];
  if (nonResumableClosedCount > 0) closedSub.push(`${nonResumableClosedCount} 个不可恢复`);
  if (unknownClosedCount > 0) closedSub.push(`${unknownClosedCount} 个待确认`);
  const closedNote = closedSub.length > 0
    ? `${closedCount} 个已关闭，其中 ${closedSub.join('，')}`
    : `${closedCount} 个已关闭`;
  return `共 ${total} 个会话（${activeCount} 个活跃${dormantNote}，${closedNote}）`;
}

export function formatClosedSelectedFooter(
  sessionId: string,
  eligibility: ClosedSessionResumeEligibility,
): string {
  if (eligibility.resumable === true) {
    return `已关闭会话（运行 botmux resume ${sessionId.substring(0, 8)} 恢复）`;
  }
  if (eligibility.resumable === null) {
    return `已关闭会话（沙盒/权限受限无法确认定时话题绑定，可尝试 botmux resume ${sessionId.substring(0, 8)} 或在宿主终端确认）`;
  }
  return `已关闭会话（不可恢复：${closedSessionNonResumableSummary(eligibility.error)}）`;
}

export function formatClosedEnterFlash(
  sessionId: string,
  eligibility: ClosedSessionResumeEligibility,
): { style: 'dim' | 'warn'; text: string } {
  if (eligibility.resumable === true) {
    return {
      style: 'dim',
      text: `该会话已关闭，请运行 botmux resume ${sessionId.substring(0, 8)} 恢复`,
    };
  }
  if (eligibility.resumable === null) {
    return {
      style: 'dim',
      text: `该会话已关闭，当前环境无法确认定时话题绑定；可尝试 botmux resume ${sessionId.substring(0, 8)} 或在宿主终端确认`,
    };
  }
  return {
    style: 'warn',
    text: `该会话不可恢复：${closedSessionNonResumableSummary(eligibility.error)}`,
  };
}

function isHeadlessViewSession(s: Pick<SessionViewLike, 'headless' | 'chatId'>): boolean {
  return !!s.headless || isHeadlessChatId(s.chatId);
}

/**
 * Format accurate guidance when `botmux resume <prefix>` matches one or more
 * still-active sessions instead of a closed session.
 *
 * Adopted external sessions never get cold-woken by Botmux (their external CLI
 * process owns the lifecycle), and headless sessions have no Feishu topic, so
 * each receives accurate mode-specific guidance.
 */
export function formatActiveResumeMatchGuidance(
  target: string,
  activeMatches: readonly SessionViewLike[],
  opts?: ProcessLivenessOptions,
): string[] {
  if (activeMatches.length === 1) {
    const s = activeMatches[0]!;
    const id12 = s.sessionId.substring(0, 12);
    const id8 = s.sessionId.substring(0, 8);
    const title = s.title || '(untitled)';
    const statusLabel = computeSessionDisplayStatus(s, opts);
    if (isAnyAdoptSession(s)) {
      if (statusLabel === 'stopped') {
        return [
          `ℹ️  会话 ${id12} (${title}) 是接管的外部会话（adopt，status=active, stopped），无法通过 botmux resume 或飞书消息自动唤醒。`,
          `   外部 CLI 进程已退出，Botmux 不托管该外部进程生命周期；请在原客户端恢复该会话，或关闭当前桥接（/close 或 botmux delete ${id8}）后重新创建/接管会话。`,
        ];
      }
      return [
        `ℹ️  会话 ${id12} (${title}) 是接管的外部会话（adopt，status=active, ${statusLabel}），无需运行 botmux resume。`,
        '   该会话桥接的是外部 CLI 进程，不支持 Botmux 自动冷唤醒；外部进程仍在运行时可直接在原飞书话题发消息，若已退出请在原客户端恢复或重新创建/接管。',
      ];
    }
    if (isHeadlessViewSession(s)) {
      if (isDormantActiveSession(s, opts)) {
        return [
          `ℹ️  headless 会话 ${id12} (${title}) 当前处于休眠/挂起状态（status=active, ${statusLabel}），无需运行 botmux resume。`,
          '   headless 会话没有飞书话题；请通过对应的 headless / API / 自动化入口（或 Dashboard）继续驱动该会话，或用 `botmux list` 查看状态。',
        ];
      }
      if (statusLabel === 'unknown') {
        return [
          `ℹ️  headless 会话 ${id12} (${title}) 当前仍处于活跃路由（status=active, unknown），无需运行 botmux resume。`,
          '   当前沙盒无法观测宿主进程存活；headless 会话没有飞书话题，请通过对应的 headless / API 入口继续交互（或在宿主终端执行 `botmux list` 确认状态）。',
        ];
      }
      return [
        `ℹ️  headless 会话 ${id12} (${title}) 当前仍处于活跃状态（status=active, ${statusLabel}），无需运行 botmux resume。`,
        '   headless 会话没有飞书话题；请通过对应的 headless / API / 自动化入口（或 Dashboard）继续交互，用 `botmux list --closed` 查看已关闭会话。',
      ];
    }
    if (isDormantActiveSession(s, opts)) {
      return [
        `ℹ️  会话 ${id12} (${title}) 当前处于休眠/挂起状态（status=active, ${statusLabel}），无需运行 botmux resume。`,
        '   该会话仍为活跃路由，下一条飞书消息会自动冷启动唤醒并续接上下文；或用 `botmux list` 进入交互式列表按 Enter 立即唤醒。',
      ];
    }
    if (statusLabel === 'unknown') {
      return [
        `ℹ️  会话 ${id12} (${title}) 当前仍处于活跃路由（status=active, unknown），无需运行 botmux resume。`,
        '   当前沙盒无法观测宿主进程存活；如为托管会话，可直接在原飞书话题发消息继续对话（或在宿主终端执行 `botmux list` 确认状态）。',
      ];
    }
    if (isRealManagedSession(s)) {
      return [
        `ℹ️  会话 ${id12} (${title}) 当前仍处于活跃状态（status=active, ${statusLabel}），无需运行 botmux resume。`,
        '   可直接在原飞书话题发消息继续对话（挂起/休眠会话也会在下条飞书消息时自动唤醒）；用 `botmux list --closed` 查看已关闭会话。',
      ];
    }
    return [
      `ℹ️  会话 ${id12} (${title}) 当前仍处于活跃状态（status=active, ${statusLabel}），无需运行 botmux resume。`,
      '   可直接在原飞书话题发消息继续对话；用 `botmux list --closed` 查看已关闭会话。',
    ];
  }

  const lines: string[] = [
    `ℹ️  "${target}" 匹配了 ${activeMatches.length} 个活跃会话（botmux resume 仅适用于 status=closed 的会话）：`,
  ];
  for (const s of activeMatches) {
    const statusLabel = computeSessionDisplayStatus(s, opts);
    const adopt = isAnyAdoptSession(s);
    const headless = isHeadlessViewSession(s);
    const dormant = isDormantActiveSession(s, opts);
    let hint: string;
    if (adopt && statusLabel === 'stopped') {
      hint = '外部接管会话已退出，无法自动唤醒，请在原客户端恢复或重新创建/接管';
    } else if (adopt) {
      hint = '外部接管会话（不支持自动冷唤醒，外部进程运行时可直接对话）';
    } else if (headless && dormant) {
      hint = 'headless 休眠会话（无飞书话题，请通过 headless/API 入口继续）';
    } else if (headless && statusLabel === 'unknown') {
      hint = 'headless 会话（无飞书话题，宿主进程不可观测，请通过 headless/API 入口或在宿主终端确认）';
    } else if (headless) {
      hint = 'headless 活跃会话（无飞书话题，请通过 headless/API 入口继续）';
    } else if (dormant) {
      hint = '休眠中，下条飞书消息自动唤醒';
    } else if (statusLabel === 'unknown') {
      hint = '宿主进程不可观测，请尝试在原话题对话或在宿主终端确认';
    } else if (isRealManagedSession(s)) {
      hint = '活跃中，可直接在原话题继续对话（休眠后自动唤醒）';
    } else {
      hint = '活跃中，可直接在原话题继续对话';
    }
    lines.push(`   ${s.sessionId.substring(0, 12)}  [${statusLabel}]  ${s.title || '(untitled)'}  — ${hint}`);
  }
  return lines;
}

export type FleetStatusMemberKind = 'dashboard' | 'topic-indexer' | 'wecom' | 'plugin' | 'daemon';

/**
 * Classify a projected fleet member row using persisted `entry` / `external` /
 * `configHash` metadata before falling back to well-known process names.
 * External plugin services are classified as `'plugin'` so they never pollute
 * the `daemons` list in `botmux status --json`.
 */
export function classifyFleetStatusMemberKind(
  row: Pick<FleetStatusRow, 'name' | 'appId' | 'entry' | 'external' | 'configHash'>,
  dashboardProcessName: string,
): FleetStatusMemberKind {
  if (isWecomFleetMemberName(row.name)) return 'wecom';
  if (row.external === true) return 'plugin';
  if (row.entry === 'dashboard') return 'dashboard';
  if (row.entry === 'topic-indexer') return 'topic-indexer';
  if (row.entry === 'daemon') return 'daemon';
  if (row.name === dashboardProcessName) return 'dashboard';
  if (row.name === 'topic-index') return 'topic-indexer';
  if ((typeof row.configHash === 'string' && row.configHash.length > 0) || !row.appId) return 'plugin';
  return 'daemon';
}

export interface FleetStatusJsonMember {
  name: string;
  kind: FleetStatusMemberKind;
  appId: string | null;
  pid: number | null;
  status: string;
  alive: boolean | null;
  restarts: number;
  lastExitCode: number | null;
  startedAt: string | null;
  version: string | null;
  ipcPort: number | null;
  larkWs: string | null;
  larkMonthlyQuota?: LarkMonthlyQuotaHealth;
}

/** Use identity-attested liveness when projection supplied it. The fallback
 * keeps this formatter compatible with lightweight synthetic/test rows; real
 * `status --json` snapshots always opt into member inspection. */
export function fleetStatusRowAttestedAlive(row: FleetStatusRow): boolean | null {
  return row.attestedAlive === undefined ? row.alive : row.attestedAlive;
}

function isActiveFleetMemberStatus(status: FleetStatusRow['status']): boolean {
  return status === 'online' || status === 'launching';
}

export function buildFleetStatusJsonPayload(input: {
  status: FleetStatus;
  dashboardProcessName: string;
  cliVersion: string;
  dashboardPort: number | null;
  members: FleetStatusJsonMember[];
  legacyPm2Alive: boolean;
  inSandbox: boolean;
}) {
  const { status, dashboardProcessName, cliVersion, dashboardPort, members, legacyPm2Alive, inSandbox } = input;
  const dashRow = status.rows.find(r => r.entry === 'dashboard' || r.name === dashboardProcessName);
  const dashAlive = dashRow ? fleetStatusRowAttestedAlive(dashRow) : undefined;
  const supervisorUnknown = status.supervisorVerification === 'unverifiable';
  const anyRowAlive = status.rows.some(r => isActiveFleetMemberStatus(r.status) && fleetStatusRowAttestedAlive(r) === true);
  const anyRowUnknown = status.rows.some(r => isActiveFleetMemberStatus(r.status) && fleetStatusRowAttestedAlive(r) === null);
  const fleetRunning: boolean | null = status.supervisorAlive || anyRowAlive
    ? true
    : supervisorUnknown || anyRowUnknown
      ? null
      : false;
  const dashComingUp: boolean | null = dashRow
    ? dashAlive === null
      ? null
      : dashRow.status === 'launching'
        ? dashAlive || status.supervisorAlive
          ? true
          : supervisorUnknown
            ? null
            : false
        : dashRow.status === 'online'
          ? dashAlive!
          : false
    : status.supervisorAlive || supervisorUnknown
      ? null
      : false;
  const dashStatus = dashRow
    ? dashRow.status === 'online' && dashAlive === false
      ? 'dead?'
      : dashRow.status === 'online' && dashAlive === null
        ? 'unknown'
        : dashRow.status === 'launching' && dashAlive === null
          ? 'pending'
          : dashRow.status
    : status.supervisorAlive
      ? 'pending'
      : supervisorUnknown
        ? 'unknown'
        : 'stopped';
  const dashRunning: boolean | null = dashRow
    ? dashRow.status === 'online'
      ? dashAlive!
      : dashRow.status === 'launching' && dashAlive === null
        ? null
        : false
    : (status.supervisorAlive || supervisorUnknown ? null : false);

  return {
    ok: true as const,
    running: fleetRunning,
    cliVersion,
    supervisor: {
      pid: status.supervisorPid > 0 ? status.supervisorPid : null,
      alive: supervisorUnknown ? null : status.supervisorAlive,
      verification: status.supervisorVerification,
      startedAt: status.supervisorStartedAt || null,
    },
    dashboard: {
      name: dashboardProcessName,
      running: dashRunning,
      comingUp: dashComingUp,
      status: dashStatus,
      pid: dashRow && dashRow.pid > 0 ? dashRow.pid : null,
      alive: dashRow ? dashAlive! : (status.supervisorAlive || supervisorUnknown ? null : false),
      restarts: dashRow?.restarts ?? 0,
      lastExitCode: dashRow?.lastExitCode ?? null,
      startedAt: dashRow?.startedAt ?? null,
      port: dashboardPort,
    },
    daemons: members.filter(m => m.kind === 'daemon' || m.kind === 'wecom'),
    members,
    ...(status.runtimeFiles ? { runtimeFiles: status.runtimeFiles } : {}),
    ...(legacyPm2Alive ? { legacyPm2Alive: true } : {}),
    ...(inSandbox ? { sandbox: true } : {}),
  };
}

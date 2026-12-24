import { existsSync, readFileSync } from 'node:fs';
import { isRemoteBackendId, isRemoteCliId } from '../core/remote-cli-ids.js';
import { isProcessAlive } from '../core/session-liveness.js';
import { isSharedAdoptPersistedSession } from '../core/shared-adopt.js';
import { type ClosedSessionResumeEligibility } from '../core/session-resume-eligibility.js';
import { expandHome } from '../core/working-dir.js';
import { closedSessionNonResumableShortTag, closedSessionNonResumableSummary } from './resume-error.js';
import { isColdResumeDormant, isRealManagedSession, type SessionListMarkers } from './session-list-liveness.js';

export type ProcessLivenessObservation = 'alive' | 'dead' | 'unknown';

export interface ProcessLivenessOptions {
  /** True inside a Linux PID-namespace sandbox where host PIDs are invisible. */
  hostProcessesHidden?: boolean;
  /** Injectable process probe for unit tests (defaults to EPERM-aware shared `isProcessAlive`). */
  isAlive?: (pid: number) => boolean;
  /** Current process pid (injectable for deterministic tests). */
  selfPid?: number;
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
 * Remote backends and unobservable sandboxed hosts return `false` so they are
 * never mislabelled as `[missing-dir]`.
 */
export function isSessionWorkingDirMissing(
  s: Pick<SessionViewLike, 'workingDir' | 'backendType' | 'cliId' | 'remoteBackendState' | 'riffParentTaskId'>,
  opts?: { exists?: (path: string) => boolean; hostFilesystemHidden?: boolean },
): boolean {
  if (opts?.hostFilesystemHidden) return false;
  if (!s.workingDir || !s.workingDir.trim()) return false;
  if (hasNonLocalWorkingDir(s)) return false;
  const checkExists = opts?.exists ?? existsSync;
  return !checkExists(expandHome(s.workingDir));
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
 */
export function observeProcessLiveness(
  pid: number | undefined,
  opts?: ProcessLivenessOptions,
): ProcessLivenessObservation {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return 'dead';
  const selfPid = opts?.selfPid ?? process.pid;
  if (opts?.hostProcessesHidden) {
    return pid === selfPid ? 'alive' : 'unknown';
  }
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
  if (eligibility.resumable) {
    return s.backendType ? `${s.backendType} (closed)` : 'closed';
  }
  const tag = closedSessionNonResumableShortTag(eligibility.error);
  return s.backendType
    ? `${s.backendType} (不可恢复: ${tag})`
    : `closed (不可恢复: ${tag})`;
}

export function formatClosedListFooter(
  totalClosed: number,
  resumableCount: number,
): string {
  const nonResumableCount = totalClosed - resumableCount;
  if (resumableCount === 0) {
    return `共 ${totalClosed} 个已关闭会话（均不可恢复）`;
  }
  if (nonResumableCount === 0) {
    return `共 ${totalClosed} 个已关闭会话（可用 botmux resume <id> 恢复）`;
  }
  return `共 ${totalClosed} 个已关闭会话（其中 ${resumableCount} 个可用 botmux resume <id> 恢复，${nonResumableCount} 个不可恢复）`;
}

export function formatAllListFooter(
  total: number,
  activeCount: number,
  dormantCount: number,
  closedCount: number,
  nonResumableClosedCount: number,
): string {
  const dormantNote = dormantCount > 0 ? `，含 ${dormantCount} 个休眠` : '';
  const closedNote = nonResumableClosedCount > 0
    ? `${closedCount} 个已关闭，其中 ${nonResumableClosedCount} 个不可恢复`
    : `${closedCount} 个已关闭`;
  return `共 ${total} 个会话（${activeCount} 个活跃${dormantNote}，${closedNote}）`;
}

export function formatClosedSelectedFooter(
  sessionId: string,
  eligibility: ClosedSessionResumeEligibility,
): string {
  if (eligibility.resumable) {
    return `已关闭会话（运行 botmux resume ${sessionId.substring(0, 8)} 恢复）`;
  }
  return `已关闭会话（不可恢复：${closedSessionNonResumableSummary(eligibility.error)}）`;
}

export function formatClosedEnterFlash(
  sessionId: string,
  eligibility: ClosedSessionResumeEligibility,
): { style: 'dim' | 'warn'; text: string } {
  if (eligibility.resumable) {
    return {
      style: 'dim',
      text: `该会话已关闭，请运行 botmux resume ${sessionId.substring(0, 8)} 恢复`,
    };
  }
  return {
    style: 'warn',
    text: `该会话不可恢复：${closedSessionNonResumableSummary(eligibility.error)}`,
  };
}

/**
 * Format accurate guidance when `botmux resume <prefix>` matches one or more
 * still-active sessions instead of a closed session.
 *
 * Adopted external sessions never get cold-woken by Botmux (their external CLI
 * process owns the lifecycle), so they must receive distinct guidance rather
 * than promising automatic wake-on-next-message.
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
    const dormant = isDormantActiveSession(s, opts);
    let hint: string;
    if (adopt && statusLabel === 'stopped') {
      hint = '外部接管会话已退出，无法自动唤醒，请在原客户端恢复或重新创建/接管';
    } else if (adopt) {
      hint = '外部接管会话（不支持自动冷唤醒，外部进程运行时可直接对话）';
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

import { sha256Hex } from './fs-atomic.js';
import type { PulseReason, SecretaryNode, SecretaryStateFile, SecretaryTask, TaskExecutionPulse } from './types.js';

export const blockedReasons = ['interrupted', 'attention', 'limited', 'tui_prompt', 'pending_repo', 'stalled'] as const;
type BlockedReason = typeof blockedReasons[number];
type Signal = Pick<TaskExecutionPulse, 'state' | 'reason' | 'sessionId' | 'turnId'>;

export interface PulseSession {
  chatId: string;
  sessionId: string;
  topicId?: string;
  lastActivity: number;
  turnId?: string;
  status: 'working' | 'needs_you' | 'idle' | 'closed';
  reason?: BlockedReason;
}

export type PulseSnapshot = { kind: 'online'; sessions: PulseSession[]; unobservedChats?: ReadonlySet<string> }
  | { kind: 'offline'; sessions: PulseSession[] } | { kind: 'unobserved' };

export interface ExecutionPulseSource {
  isLocal(appId: string): boolean;
  snapshot(appId: string): Promise<PulseSnapshot>;
}

export function pulseThresholds(env: NodeJS.ProcessEnv = process.env): Record<PulseReason, number> {
  const seconds = (name: string, fallback: number) => {
    const value = Number(env[`BOTMUX_SECRETARY_PULSE_${name}_SECONDS`]);
    return (Number.isSafeInteger(value) && value > 0 ? value : fallback) * 1000;
  };
  const urgent = seconds('URGENT', 30);
  const blocked = seconds('BLOCKED', 120);
  return {
    no_pickup: seconds('NO_PICKUP', 180), daemon_offline: seconds('OFFLINE', 120), silent_idle: seconds('IDLE', 300),
    interrupted: urgent, attention: urgent, limited: urgent, tui_prompt: blocked, pending_repo: blocked, stalled: blocked,
  };
}

export function resetPulse(dispatchedAt: number): TaskExecutionPulse {
  return { dispatchedAt, since: dispatchedAt, observedAt: dispatchedAt, state: 'unobserved' };
}

function isFresh(row: PulseSession, task: SecretaryTask): boolean {
  const dispatchedAt = task.execution?.dispatchedAt ?? Date.parse(task.createdAt);
  return row.lastActivity >= dispatchedAt - 30_000 || (row.status === 'closed' && row.sessionId === task.execution?.sessionId);
}

export function scopePulseSnapshot(
  state: SecretaryStateFile, node: SecretaryNode, task: SecretaryTask, snapshot: PulseSnapshot,
): PulseSnapshot {
  const sameExecutor = (other: SecretaryTask) => other.status === 'doing' && other.assignee.appId === task.assignee.appId;
  if (node.tasks.some(other => other.ref !== task.ref && sameExecutor(other))) return { kind: 'unobserved' };
  if (snapshot.kind !== 'online') return snapshot;
  if (snapshot.unobservedChats?.has(node.chatId)) return { kind: 'unobserved' };
  if (node.topicId) return snapshot;
  const inChat = snapshot.sessions.filter(row => row.chatId === node.chatId);
  if (!inChat.some(row => !row.topicId && isFresh(row, task))) return snapshot;
  for (const topic of Object.values(state.nodes)) {
    if (topic.archived || !topic.topicId || topic.chatId !== node.chatId) continue;
    if (topic.tasks.some(other => sameExecutor(other)
      && !inChat.some(row => row.topicId === topic.topicId && isFresh(row, other)))) return { kind: 'unobserved' };
  }
  return snapshot;
}

function matchSession(node: SecretaryNode, task: SecretaryTask, snapshot: PulseSnapshot, dispatchedAt: number): Signal {
  if (snapshot.kind === 'unobserved' || node.kind === 'dm') return { state: 'unobserved' };
  const inChat = snapshot.sessions.filter(row => row.chatId === node.chatId);
  const exact = inChat.filter(row => row.topicId === node.topicId);
  const fresh = exact.filter(row => isFresh(row, task));
  const live = fresh.filter(row => row.status !== 'closed');
  const matches = live.length ? live : fresh;
  const row = matches.length === 1 ? matches[0] : undefined;
  if (snapshot.kind === 'offline') {
    return { state: 'daemon_offline', reason: 'daemon_offline', sessionId: row?.sessionId };
  }
  if (!row) {
    if (matches.length || (node.topicId && inChat.some(candidate => !candidate.topicId
      && candidate.lastActivity >= dispatchedAt - 30_000))) return { state: 'unobserved' };
    return { state: 'waiting_pickup' };
  }
  const ids = { sessionId: row.sessionId, turnId: row.turnId };
  switch (row.status) {
    case 'working': return { state: 'working', ...ids };
    case 'needs_you': return { state: 'needs_you', reason: row.reason, ...ids };
    case 'closed': return { state: 'closed', ...ids };
    case 'idle': return { state: 'delivered_idle', ...ids };
  }
}

export function nextPulse(
  node: SecretaryNode, task: SecretaryTask, snapshot: PulseSnapshot, now: number, thresholds = pulseThresholds(),
): { pulse: TaskExecutionPulse; alert?: PulseReason } {
  const previous = task.execution;
  const dispatchedAt = previous?.dispatchedAt ?? Date.parse(task.createdAt);
  const signal = matchSession(node, task, snapshot, dispatchedAt);
  const offline = signal.state === 'daemon_offline';
  const continuing = previous?.state === signal.state && (offline || previous.sessionId === signal.sessionId)
    && previous.turnId === signal.turnId && (signal.state !== 'needs_you' || previous.reason === signal.reason)
    && now >= previous.observedAt && now - previous.observedAt <= 150_000;
  const idle = signal.state === 'delivered_idle' || signal.state === 'closed';
  let since = continuing ? previous.since : now;
  if (signal.state === 'waiting_pickup') since = dispatchedAt;
  if (idle) since = Math.max(since, Date.parse(task.updatedAt));
  const pulse: TaskExecutionPulse = { ...signal, dispatchedAt, since, observedAt: now };
  if (signal.state !== 'working' && previous?.lastAlertFingerprint) {
    pulse.lastAlertFingerprint = previous.lastAlertFingerprint;
    pulse.lastAlertAt = previous.lastAlertAt;
  }
  const reason = idle ? 'silent_idle' : signal.state === 'waiting_pickup' ? 'no_pickup' : signal.reason;
  if (!reason || now - since < thresholds[reason]) return { pulse };
  pulse.reason = reason;
  const fingerprint = sha256Hex(JSON.stringify([task.taskBatchId, signal.state, reason, offline ? task.assignee.appId : signal.sessionId, signal.turnId]));
  if (pulse.lastAlertFingerprint === fingerprint) return { pulse };
  pulse.lastAlertFingerprint = fingerprint;
  pulse.lastAlertAt = now;
  return { pulse, alert: reason };
}

const reasons = new Set<string>([...blockedReasons, 'silent_idle', 'no_pickup', 'daemon_offline']);

export function pulseLabel(task: SecretaryTask): string {
  if (task.status !== 'doing') return '';
  const pulse = task.execution;
  if (!pulse || !['waiting_pickup', 'needs_you', 'working', 'delivered_idle', 'closed', 'daemon_offline'].includes(pulse.state)) {
    return ' [pulse: unobserved]';
  }
  const reason = pulse.reason && reasons.has(pulse.reason) ? pulse.reason : undefined;
  const code = pulse.state === 'needs_you' && reason ? `needs_you/${reason}` : reason ?? pulse.state;
  const minutes = Math.floor((pulse.observedAt - pulse.since) / 60_000);
  const alert = reason && pulse.lastAlertAt !== undefined && pulse.lastAlertAt >= pulse.since;
  return ` [pulse: ${code}${minutes > 0 ? ` ${minutes}m` : ''}]${alert ? ' 请先用 secretary read 核实' : ''}`;
}

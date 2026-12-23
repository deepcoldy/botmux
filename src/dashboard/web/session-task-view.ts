import { normalizeSessionWaiting } from '../../core/session-wait-state.js';
import { normalizeExecutionActivity } from '../../core/execution-activity.js';
// 会话任务状态的展示文案：看板卡片、表格状态、状态筛选共用。推导本身在 core/session-task-status。
import {
  deriveSessionTaskStatus,
  deriveDisplayTaskStatus,
  type SessionTaskKind,
  type SessionTaskStatus,
} from '../../core/session-task-status.js';
import { needsYouReasonLabel, t } from './ui.js';

export type TaskTone = 'need' | 'work' | 'done' | 'todo' | 'idle' | 'closed';

export function taskTone(status: SessionTaskStatus): TaskTone {
  switch (status.kind) {
    case 'needs_you': return 'need';
    case 'working': return 'work';
    case 'delivered': return 'done';
    case 'unfinished': return 'todo';
    case 'closed': return 'closed';
    default: return 'idle';
  }
}

/** 表格状态徽标的 tone：启动恢复失败的非关闭行用 need 色，与失败文案、看板列和筛选语义一致。 */
export function sessionTaskTone(row: Record<string, any>): TaskTone {
  if (row?.restoreFailed === true && row.status !== 'closed') return 'need';
  return taskTone(deriveSessionTaskStatus(row));
}

/** 「12 分钟」「3 小时」这样的时长；不到一分钟返回空串。 */
export function taskDurationText(ms: number): string {
  const min = Math.floor(Math.max(0, ms) / 60_000);
  if (min < 1) return '';
  if (min < 60) return t('sessions.task.minutes', { n: min });
  const hours = Math.floor(min / 60);
  if (hours < 24) return t('sessions.task.hours', { n: hours });
  return t('sessions.task.days', { n: Math.floor(hours / 24) });
}

function agoText(at: number, now: number): string {
  const span = taskDurationText(now - at);
  return span ? t('sessions.task.ago', { time: span }) : t('sessions.task.justNow');
}

const KIND_LABEL_KEYS: Record<Exclude<SessionTaskKind, 'needs_you'>, string> = {
  working: 'sessions.task.working',
  delivered: 'sessions.task.delivered',
  unfinished: 'sessions.task.unfinished',
  idle: 'sessions.task.idle',
  closed: 'sessions.task.closed',
};

/** 状态短语：需要你时直接给原因（等你拍板或回答 / 本轮中断 / …）。 */
export function taskStatusLabel(status: SessionTaskStatus): string {
  if (status.kind === 'needs_you') return needsYouReasonLabel(status.reason);
  const base = t(KIND_LABEL_KEYS[status.kind]);
  if (status.kind === 'delivered' && status.background) {
    return `${base} · ${t('sessions.task.deliveredBackground', { n: status.background })}`;
  }
  return base;
}

export function taskKindLabel(kind: SessionTaskKind): string {
  return kind === 'needs_you' ? t('sessions.task.needsYou') : t(KIND_LABEL_KEYS[kind]);
}

export function sessionExecutionActivityText(raw: unknown, now: number = Date.now()): string {
  // Rows only get a new observation on phase/lifecycle events; durations advance with the render clock.
  const activity = normalizeExecutionActivity(raw, now);
  const phase = activity?.phase ?? 'unknown';
  const label = t(`sessions.activity.${phase}`);
  const elapsed = activity?.elapsedSeconds === undefined ? '' : ` · ${t('sessions.activity.elapsed', { seconds: activity.elapsedSeconds })}`;
  const progress = activity?.progressAgeSeconds === undefined ? '' : ` · ${t('sessions.activity.progress', { seconds: activity.progressAgeSeconds })}`;
  return label + elapsed + progress;
}

export function sessionWaitingText(raw: unknown, now = Date.now()): string | undefined {
  const waiting = normalizeSessionWaiting(raw, now);
  if (!waiting) return undefined;
  // The precise previous_turn dispatch state (Pending / Steer / Queued) takes
  // the status line; legacy payloads without `dispatch` keep the generic reason.
  const labelKey = waiting.reason === 'previous_turn' && waiting.dispatch?.state
    ? `sessions.wait.dispatch.${waiting.dispatch.state}`
    : `sessions.wait.${waiting.reason}`;
  const label = t(labelKey);
  // Match the Feishu card: a zero-second first observation shows the state
  // label alone instead of a misleading "已等待 0 秒" prefix.
  const elapsed = waiting.elapsedSeconds > 0
    ? ` · ${t('sessions.wait.elapsed', { seconds: waiting.elapsedSeconds })}`
    : '';
  return `${label}${elapsed}`;
}

/** 表格状态列：任务状态短语，休眠会话补一个「休眠」。 */
export function sessionTaskStatusText(row: Record<string, any>, now?: number): string {
  // 启动恢复失败是本次启动的诊断态，优先于等待原因/任务状态文案。
  if (row.restoreFailed && row.status !== 'closed') return t('sessions.restoreFailed');
  const status = deriveSessionTaskStatus(row);
  const waiting = row.status === 'closed' ? undefined : sessionWaitingText(row.waiting, now);
  const label = waiting ?? (taskStatusLabel(status) + (status.kind === 'working' ? ` · ${sessionExecutionActivityText(row.executionActivity)}` : ''));
  return row.status === 'dormant' ? `${label} · ${t('sessions.status.dormant')}` : label;
}

export interface TaskCardLine {
  tone: TaskTone;
  label: string;
  detail?: string;
}

/** 看板卡片上的状态行；空闲与已关闭不占行。 */
export function sessionTaskCardLine(status: SessionTaskStatus, now: number = Date.now(), activity?: unknown, waiting?: unknown): TaskCardLine | null {
  const wait = status.kind === 'closed' ? undefined : sessionWaitingText(waiting, now);
  if (wait) return { tone: status.kind === 'needs_you' ? 'need' : 'work', label: wait };
  switch (status.kind) {
    case 'needs_you':
      return { tone: 'need', label: needsYouReasonLabel(status.reason), ...(status.detail ? { detail: status.detail } : {}) };
    case 'working': {
      const span = status.since !== undefined ? taskDurationText(now - status.since) : '';
      return { tone: 'work', label: t('sessions.task.working'), detail: sessionExecutionActivityText(activity, now) + (span ? ` · ${t('sessions.task.runningFor', { time: span })}` : '') };
    }
    case 'delivered': {
      const deliveredLabel = t('sessions.task.deliveredAgo', { ago: agoText(status.at, now) });
      return {
        tone: 'done',
        label: status.background
          ? `${deliveredLabel} · ${t('sessions.task.deliveredBackground', { n: status.background })}`
          : deliveredLabel,
        ...(status.summary ? { detail: status.summary } : {}),
      };
    }
    case 'unfinished':
      return { tone: 'todo', label: t('sessions.task.unfinished'), detail: t('sessions.task.todoRemaining', { n: status.remaining }) };
    default:
      return null;
  }
}

/** 状态筛选可选值：任务状态 + 休眠（运行态，用来找进程已退出的会话）。 */
export const SESSION_STATUS_FILTERS = ['needs_you', 'working', 'delivered', 'unfinished', 'idle', 'dormant', 'closed'] as const;

/** 旧版本存下的运行态筛选值映射到任务状态。 */
const LEGACY_STATUS_FILTERS: Record<string, SessionTaskKind> = {
  starting: 'working',
  analyzing: 'working',
  active: 'working',
  limited: 'needs_you',
  stalled: 'needs_you',
};

export function statusFilterLabel(value: string): string {
  if (value === 'dormant') return t('sessions.status.dormant');
  const kind = LEGACY_STATUS_FILTERS[value] ?? value;
  return kind === 'needs_you' || kind in KIND_LABEL_KEYS ? taskKindLabel(kind as SessionTaskKind) : value;
}

export function matchesStatusFilter(row: Record<string, any>, value: string): boolean {
  if (value === 'dormant') return row.status === 'dormant';
  // restoreFailed 行按 needs_you 语义参与筛选（见 deriveDisplayTaskStatus）。
  return deriveDisplayTaskStatus(row).kind === (LEGACY_STATUS_FILTERS[value] ?? value);
}

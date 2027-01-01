import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { Cron } from 'croner';
import { nextCronAfter } from '../../utils/cron-time.js';
import { normalizeScheduleResultDelivery, isSchedulePrivateDelivery, SCHEDULE_PRIVATE_CHAT_ID, type ScheduleResultDelivery } from '../../core/schedule-result-targets.js';
import { parseEnglishSchedule } from '../../core/schedule-english-nl.js';
import { scheduleSupportLines } from '../../core/schedule-followup.js';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { ModalDialog } from './modal-dialog.js';
import { SchedulePersonalRunAuthorizationPanel, useSchedulePersonalRunAuthorizationPending } from './schedule-personal-run-authorization.js';
import type { TriggerUserAuthConfig } from '../../services/trigger-user-auth.js';
import { useStoreSelector, useT, useDashboardLocale } from './react-hooks.js';
import {
  CreateActionButton,
  DropdownMenu,
  FieldTitle,
  LoadingState,
  OverviewList,
  OverviewListItem,
  OverviewListMain,
  OverviewListTail,
  RefreshIconButton,
} from './dashboard-components.js';
import { store } from './store.js';
import { botNameForAppId, buildKnownChatLabelMap, buildScheduleLabelResolver, chatDisplayTitle, loadNameMaps, ui } from './ui.js';
import {
  buildGroupLabelMap,
  formatDisambiguatedGroupLabel,
  resolveGroupLabelParts,
  type GroupDisambiguationInput,
  type GroupLabelParts,
  type NameAwareLabelResolver,
} from './group-disambiguation.js';
import { renderGroupLabel, renderGroupLabelList } from './group-label.js';
import { confirm } from './confirm-modal.js';
import { toast } from './toast.js';
import { BotSearchPicker } from './bot-search-picker.js';
import type { BotSearchOption } from './bot-search-model.js';
import type { WecomScheduleBot } from '../../im/wecom/contract/gateway-control.js';
import { postWecomSchedule, useWecomSchedules, wecomScheduleError, type WecomScheduleDefinition } from './wecom-schedules.js';
import {
  buildExpressionFromVisual,
  cloneScheduleName,
  defaultScheduleBuilderState,
  describeScheduleRule,
  filterBatchRunnableSchedules,
  filterSchedules,
  formatScheduleRelativeTime,
  isOnceScheduleExpired,
  isScheduleOnceFinished,
  parseChineseScheduleRule,
  parseChineseTimeHM,
  parseExpressionToVisual,
  partitionSelectedSchedules,
  planCloneForwardConfig,
  previewNextScheduleRuns,
  reconcileBotSwitchChats,
  runWithConcurrency,
  scheduleBotKey,
  summarizeBatchOutcome,
  summarizeSchedulePrompt,
  type BatchRunSkipReason,
  type BatchRunnablePartition,
  type ScheduleBuilderMode,
  type ScheduleBuilderState,
  type ScheduleFilters,
  type ScheduleRowBase,
  type ScheduleSortKey,
  type ScheduleStatusFilter,
  type SelectedSchedulePartition,
  type CloneForwardPlan,
} from './schedules-helpers.js';
import { fetchGroupsSnapshot, type GroupChat } from './groups-api.js';
import { fetchWorkCalendars, type WorkCalendarOption } from './work-calendars-api.js';
import { projectScheduleRunSessions, scheduleRunSessionLocation } from '../../services/schedule-run-sessions.js';
import type { ScheduleRunSession } from '../../services/schedule-run-log-store.js';

export {
  buildExpressionFromVisual,
  cloneScheduleName,
  defaultScheduleBuilderState,
  describeScheduleRule,
  filterBatchRunnableSchedules,
  filterSchedules,
  formatScheduleRelativeTime,
  isOnceScheduleExpired,
  isScheduleOnceFinished,
  parseChineseScheduleRule,
  parseChineseTimeHM,
  parseExpressionToVisual,
  partitionSelectedSchedules,
  planCloneForwardConfig,
  previewNextScheduleRuns,
  reconcileBotSwitchChats,
  runWithConcurrency,
  summarizeBatchOutcome,
  summarizeSchedulePrompt,
  type BatchRunSkipReason,
  type BatchRunnablePartition,
  type ScheduleBuilderMode,
  type ScheduleBuilderState,
  type ScheduleFilters,
  type ScheduleSortKey,
  type ScheduleStatusFilter,
  type SelectedSchedulePartition,
};

type ScheduleRow = Record<string, any> & {
  id: string;
  wecom?: ScheduleRowBase['wecom'];
  chatId?: string;
  chatIds?: string[];
  resultDelivery?: ScheduleResultDelivery;
  hasPrecondition?: boolean;
  preconditionEnabled?: boolean;
  preconditionSource?: 'inline' | 'file';
  preconditionScript?: string;
  preconditionFilePath?: string;
  lastStatus?: ScheduleRowBase['lastStatus'];
  model?: string;
  reasoningEffort?: string;
};
export function scheduleCalendarLabel(id: string, names: Partial<Record<'zh' | 'en', string>> | undefined, locale: 'zh' | 'en'): string {
  return names?.[locale] ?? names?.zh ?? names?.en ?? id;
}
type ScheduleBotOption = {
  larkAppId: string;
  botName?: string;
  scheduleWorkingDir?: string | null;
  schedulePreconditionFileRoot?: string | null;
  triggerUserAuth?: TriggerUserAuthConfig | null;
};
type ScheduleAction = 'run' | 'pause' | 'resume';
type ActionFeedback = 'success' | 'error' | 'unconfirmed';

function changeSchedule(s: ScheduleRow, action: ScheduleAction | 'delete', confirmRunId?: string): Promise<Response> {
  if (s.wecom) return postWecomSchedule(s.wecom.connectionId, {
    action, id: s.wecom.taskId,
    ...(action === 'pause' ? {} : { expectedRevision: s.wecom.revision }),
    ...(action === 'run' ? { expectedLastRunId: s.wecom.lastRunId ?? null, confirmRunId } : {}),
  });
  const path = `/api/schedules/${encodeURIComponent(s.id)}`;
  return action === 'delete' ? fetch(path, { method: 'DELETE' }) : fetch(`${path}/${action}`, { method: 'POST' });
}

// A background refresh may change the recipient of a selected (even
// filtered-out) WeCom row. Require selecting the new definition explicitly.
function selectionKey(s: ScheduleRow): string {
  return s.wecom ? `${s.id}:${s.wecom.revision}` : s.id;
}

/** Resolve the latest safe form of a confirmed run target. This check is used
 * both after the confirmation and at every concurrency worker start: a queued
 * worker must not dispatch a one-shot that completed while earlier waves ran. */
function refreshBatchRunTarget(
  target: ScheduleRow,
  latestRows: readonly ScheduleRow[],
): ScheduleRow | undefined {
  const latest = latestRows.find(row => row.id === target.id);
  if (!latest || selectionKey(latest) !== selectionKey(target)) return undefined;
  return filterBatchRunnableSchedules([latest]).runnable[0];
}

function readScheduleLogs(s: ScheduleRow, limit: number, offset: number, signal: AbortSignal): Promise<Response> {
  if (s.wecom) return postWecomSchedule(s.wecom.connectionId, { action: 'logs', id: s.wecom.taskId, limit, offset }, signal);
  return fetch(`/api/schedules/${encodeURIComponent(s.id)}/logs?limit=${limit}&offset=${offset}`, { signal });
}

function wecomOnceFinished(s: ScheduleRow): boolean {
  return Boolean(s.wecom && s.parsed?.kind === 'once' && (s.onceFinished || isOnceScheduleExpired(s)));
}

type ScheduleMutationReceipt =
  | { kind: 'confirmed'; task?: ScheduleRow }
  | { kind: 'rejected'; error: string }
  | { kind: 'unconfirmed' };

async function readScheduleMutationReceipt(response: Response, wecomCreate = false): Promise<ScheduleMutationReceipt> {
  const body: { ok?: unknown; error?: unknown; task?: unknown } | null = await response.json().catch(() => null);
  if (body?.error === 'wecom_schedule_uncertain') return { kind: 'unconfirmed' };
  // Only a definite rejection may unlock the bot picker for this draft.
  if (wecomCreate) {
    const refused = (response.status === 400 || response.status === 409) && body?.ok === false
      && typeof body.error === 'string' && /^wecom_schedule_[a-z_]+$/.test(body.error);
    const forbidden = response.status === 403
      && (body?.error === 'wecom_host_admin_required' || body?.error === 'control_csrf_invalid');
    if (!refused && !forbidden && !(response.status === 200 && body?.ok === true)) return { kind: 'unconfirmed' };
  }
  if (!response.ok || body?.ok === false) {
    return { kind: 'rejected', error: typeof body?.error === 'string' ? body.error : `HTTP ${response.status}` };
  }
  if (body?.ok !== true) return { kind: 'unconfirmed' };
  const task = body.task && typeof body.task === 'object' && !Array.isArray(body.task)
    && typeof (body.task as { id?: unknown }).id === 'string' ? body.task as ScheduleRow : undefined;
  if (wecomCreate && !task?.id) return { kind: 'unconfirmed' };
  return { kind: 'confirmed', ...(task ? { task } : {}) };
}
type ScheduleRunOutcome = 'model_dispatched' | 'precondition_skipped' | 'calendar_skipped' | 'error';
type ScheduleTargetRunResult = {
  chatId: string;
  outcome: 'model_dispatched' | 'error';
  error?: string;
};
type ScheduleRunLogEntry = {
  id: string;
  taskId: string;
  trigger: 'scheduler' | 'dashboard' | 'message';
  triggerMessageId?: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  outcome: ScheduleRunOutcome;
  calendarCheck?: { calendar: string; reason: string; date?: string; timeZone?: string; dayType?: 'workday' | 'restday'; displayNames?: Partial<Record<'zh' | 'en', string>> };
  precondition: 'not_checked' | 'none' | 'disabled' | 'passed' | 'skipped' | 'error';
  additionalPrompt: boolean;
  errorCode?: string;
  error?: string;
  targetResults?: ScheduleTargetRunResult[];
  sessions?: ScheduleRunSession[];
};
type ScheduleRunHistoryPreview = {
  logs: ScheduleRunLogEntry[];
  total: number;
};
type ScheduleRunLogPage = {
  logs: ScheduleRunLogEntry[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
};
export type PreconditionEditMode = 'keep' | 'inline' | 'file';
type PreconditionHelpSource = 'inline' | 'file';
const RUN_ACTION_MIN_PENDING_MS = 1000;
const BATCH_RUN_CONCURRENCY = 3;

const SCHEDULES_UX_COPY = {
  zh: {
    selectVisible: '全选可见',
    unselectVisible: '取消全选',
    batchRun: (count: number) => `立即运行 (${count})`,
    batchRunTitle: '批量立即运行',
    batchRunConfirmLabel: '立即运行',
    batchRunConfirm: (runnable: number, skipped: number, hidden: number) => {
      const base = `确定立即运行 ${runnable} 条任务？`;
      const notes: string[] = [];
      if (skipped > 0) notes.push(`将自动跳过 ${skipped} 条运行中、已完成或投递待确认任务`);
      if (hidden > 0) notes.push(`其中包含 ${hidden} 条被当前筛选隐藏的已选任务`);
      return notes.length > 0 ? `${base}（${notes.join('；')}）` : base;
    },
    hiddenSelectedNotice: (hidden: number) => `含 ${hidden} 条被当前筛选隐藏的已选项`,
    keepVisibleOnly: (visible: number) => `仅保留可见项 (${visible})`,
  },
  en: {
    selectVisible: 'Select visible',
    unselectVisible: 'Unselect visible',
    batchRun: (count: number) => `Run now (${count})`,
    batchRunTitle: 'Run Selected Schedules Now',
    batchRunConfirmLabel: 'Run now',
    batchRunConfirm: (runnable: number, skipped: number, hidden: number) => {
      const base = `Run ${runnable} selected schedule${runnable === 1 ? '' : 's'} now?`;
      const notes: string[] = [];
      if (skipped > 0) notes.push(`${skipped} running, finished, or delivery-uncertain item${skipped === 1 ? '' : 's'} will be skipped`);
      if (hidden > 0) notes.push(`includes ${hidden} hidden by the current filter`);
      return notes.length > 0 ? `${base} (${notes.join('; ')})` : base;
    },
    hiddenSelectedNotice: (hidden: number) => `Includes ${hidden} hidden by current filter`,
    keepVisibleOnly: (visible: number) => `Keep visible only (${visible})`,
  },
} as const;
/** Kept in sync with CODEX_REASONING_EFFORTS; which levels a given model
 *  actually offers is decided server-side, which 400s an unusable pairing. */
const SCHEDULE_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

const SCHEDULE_RUN_LOG_PAGE_SIZE = 50;
const SCHEDULE_RUN_HISTORY_PREVIEW_LIMIT = 50;
const MAX_SCHEDULE_TARGET_CHATS = 5;
const SCHEDULE_TOPIC_TITLE_RUNTIME_TEMPLATE = /\{\{owner\}\}|\{\{date(?::[+-]\d+d)?\}\}/;
const PRECONDITION_SCRIPT_EXAMPLE = String.raw`if test -f /srv/my-service/ready.flag; then
  printf '1\n'
else
  printf '0\n'
fi`;
const PRECONDITION_PROMPT_EXAMPLE = String.raw`if test -f /srv/my-service/ready.flag; then
  printf '1\n'
  cat >&3 <<'PROMPT'
The readiness check passed. Include that context in this run.
PROMPT
else
  printf '0\n'
fi`;

export type SchedulePreconditionFormError =
  | 'source_required'
  | 'file_nul'
  | 'file_tilde'
  | 'file_absolute'
  | 'file_root_unavailable'
  | 'file_outside_trusted_root';

type SchedulePreconditionTestResult = {
  outcome: 'pass' | 'skip' | 'error';
  additionalPrompt?: boolean;
  durationMs?: number;
  errorCode?: string;
  error?: string;
};

export type SchedulePreconditionFormFields = {
  preconditionEnabled?: boolean;
  preconditionScript?: string | null;
  preconditionFilePath?: string;
};

export type SchedulePreconditionEditorInitialState = {
  hasExisting: boolean;
  enabled: boolean;
  mode: PreconditionEditMode;
  script: string;
  filePath: string;
};

/** Prefer the authenticated source projection when it is complete. `keep` is
 *  retained only as a fail-safe for an older service or a damaged projection. */
export function schedulePreconditionEditorInitialState(input: {
  hasPrecondition?: boolean;
  preconditionEnabled?: boolean;
  preconditionSource?: 'inline' | 'file';
  preconditionScript?: string;
  preconditionFilePath?: string;
} | null): SchedulePreconditionEditorInitialState {
  const hasExisting = input?.hasPrecondition === true;
  const enabled = hasExisting && input?.preconditionEnabled !== false;
  if (!hasExisting) {
    return { hasExisting: false, enabled: false, mode: 'inline', script: '', filePath: '' };
  }
  if (
    input.preconditionSource === 'inline'
    && typeof input.preconditionScript === 'string'
    && input.preconditionScript.trim().length > 0
  ) {
    return {
      hasExisting: true,
      enabled,
      mode: 'inline',
      script: input.preconditionScript,
      filePath: '',
    };
  }
  if (
    input.preconditionSource === 'file'
    && typeof input.preconditionFilePath === 'string'
    && input.preconditionFilePath.trim().length > 0
  ) {
    return {
      hasExisting: true,
      enabled,
      mode: 'file',
      script: '',
      filePath: input.preconditionFilePath,
    };
  }
  return { hasExisting: true, enabled, mode: 'keep', script: '', filePath: '' };
}

export function isSchedulePreconditionAbsolutePath(value: string): boolean {
  return value.trim().startsWith('/');
}

function normalizeSchedulePreconditionAbsolutePath(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed.startsWith('/') || trimmed.includes('\0')) return null;
  const segments: string[] = [];
  for (const segment of trimmed.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

/** Browser-side lexical check for immediate form feedback. The daemon repeats
 * the authoritative filesystem and symlink checks before saving or running. */
export function isSchedulePreconditionPathWithinTrustedRoot(
  value: string,
  trustedRoot: string | null | undefined,
): boolean {
  const normalizedPath = normalizeSchedulePreconditionAbsolutePath(value);
  const normalizedRoot = normalizeSchedulePreconditionAbsolutePath(trustedRoot ?? '');
  if (!normalizedPath || !normalizedRoot || normalizedPath === normalizedRoot) return false;
  return normalizedRoot === '/'
    ? normalizedPath.startsWith('/')
    : normalizedPath.startsWith(`${normalizedRoot}/`);
}

export function schedulePreconditionFileExamplePath(
  trustedRoot: string | null | undefined,
): string {
  const normalizedRoot = normalizeSchedulePreconditionAbsolutePath(trustedRoot ?? '');
  if (!normalizedRoot) return '';
  return normalizedRoot === '/' ? '/check-ready.sh' : `${normalizedRoot}/check-ready.sh`;
}

function schedulePreconditionFileWriteError(
  value: string,
  trustedRoot: string | null | undefined,
): SchedulePreconditionFormError | null {
  if (!isSchedulePreconditionAbsolutePath(value)) return 'file_absolute';
  if (!normalizeSchedulePreconditionAbsolutePath(trustedRoot ?? '')) return 'file_root_unavailable';
  if (!isSchedulePreconditionPathWithinTrustedRoot(value, trustedRoot)) {
    return 'file_outside_trusted_root';
  }
  return null;
}

function SchedulePreconditionProtocolHelp(props: {
  tr: ReturnType<typeof useT>;
  onUseSimple?: () => void;
  onUsePrompt?: () => void;
}) {
  const { tr, onUseSimple, onUsePrompt } = props;
  return (
    <>
      <p><strong>{tr('schedules.form.preconditionRule')}</strong></p>
      <div className="schedule-precondition-example-header">
        <span>{tr('schedules.form.preconditionExampleTitle')}</span>
        {onUseSimple ? (
          <button type="button" onClick={onUseSimple}>
            {tr('schedules.form.preconditionUseExample')}
          </button>
        ) : null}
      </div>
      <pre aria-label={tr('schedules.form.preconditionExampleTitle')}><code>{PRECONDITION_SCRIPT_EXAMPLE}</code></pre>
      <p>{tr('schedules.form.preconditionPromptHelp')}</p>
      <div className="schedule-precondition-example-header">
        <span>{tr('schedules.form.preconditionPromptExampleTitle')}</span>
        {onUsePrompt ? (
          <button type="button" onClick={onUsePrompt}>
            {tr('schedules.form.preconditionUsePromptExample')}
          </button>
        ) : null}
      </div>
      <pre aria-label={tr('schedules.form.preconditionPromptExampleTitle')}><code>{PRECONDITION_PROMPT_EXAMPLE}</code></pre>
    </>
  );
}

function SchedulePreconditionSourceHelp(props: {
  source: PreconditionHelpSource;
  trustedFileRoot: string;
  tr: ReturnType<typeof useT>;
}) {
  const { source, trustedFileRoot, tr } = props;
  const fileExamplePath = schedulePreconditionFileExamplePath(trustedFileRoot);

  return (
    <section className="schedule-precondition-source-help" aria-labelledby="schedule-precondition-source-help-title">
      <h3 id="schedule-precondition-source-help-title">
        {source === 'inline'
          ? tr('schedules.form.preconditionSourceInline')
          : tr('schedules.form.preconditionSourceFile')}
      </h3>
      {source === 'inline' ? (
        <p>{tr('schedules.form.preconditionHelp')}</p>
      ) : (
        <>
          <p>{tr('schedules.form.preconditionFileHelp')}</p>
          <ol className="schedule-precondition-file-steps">
            <li>
              <strong>{tr('schedules.form.preconditionFileStepPrepareTitle')}</strong>
              <p>{tr('schedules.form.preconditionFileStepPrepare')}</p>
              {trustedFileRoot ? (
                <code className="schedule-precondition-path-code">{trustedFileRoot}</code>
              ) : (
                <span className="schedule-precondition-root-unavailable" role="status">
                  {tr('schedules.form.preconditionFileRootUnavailable')}
                </span>
              )}
            </li>
            <li>
              <strong>{tr('schedules.form.preconditionFileStepEnterTitle')}</strong>
              <p>{tr('schedules.form.preconditionFileStepEnter')}</p>
              {fileExamplePath ? (
                <pre aria-label={tr('schedules.form.preconditionFileDemoTitle')}>
                  <code>{fileExamplePath}</code>
                </pre>
              ) : null}
            </li>
            <li>
              <strong>{tr('schedules.form.preconditionFileStepTestTitle')}</strong>
              <p>{tr('schedules.form.preconditionFileStepTest')}</p>
            </li>
          </ol>
        </>
      )}
      <div className="schedule-precondition-test-guide" role="note">
        <strong>{tr('schedules.form.preconditionTestGuideTitle')}</strong>
        <p>{tr('schedules.form.preconditionTestGuide')}</p>
      </div>
    </section>
  );
}

function SchedulePreconditionHelpDialog(props: {
  open: boolean;
  mode: PreconditionEditMode;
  source: PreconditionHelpSource;
  trustedFileRoot: string;
  tr: ReturnType<typeof useT>;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
  onClose(): void;
  onUseSimple(): void;
  onUsePrompt(): void;
}) {
  const { open, mode, source, tr } = props;
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const canApplyExample = mode === 'inline' && source === 'inline';

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      try {
        dialog.showModal();
        closeButtonRef.current?.focus();
      } catch (error) {
        console.error('Failed to open Bash precondition help dialog', error);
        props.onClose();
      }
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  function closeDialog(): void {
    const dialog = dialogRef.current;
    if (dialog?.open) dialog.close();
    else props.onClose();
  }

  function finishClose(): void {
    props.onClose();
    props.returnFocusRef.current?.focus();
  }

  return (
    <dialog
      ref={dialogRef}
      id="schedule-precondition-help-dialog"
      className="schedule-precondition-help-dialog"
      aria-labelledby="schedule-precondition-help-title"
      aria-describedby="schedule-precondition-help-intro"
      onClose={finishClose}
      onCancel={e => {
        e.preventDefault();
        closeDialog();
      }}
      onClick={e => { if (e.target === dialogRef.current) closeDialog(); }}
    >
      <article>
        <header>
          <div>
            <h2 id="schedule-precondition-help-title">
              {tr('schedules.form.preconditionHelpTitle')}
            </h2>
            <p id="schedule-precondition-help-intro">
              {tr('schedules.form.preconditionHelpIntro')}
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="schedule-precondition-help-close"
            aria-label={tr('schedules.form.preconditionHelpClose')}
            title={tr('schedules.form.preconditionHelpClose')}
            onClick={closeDialog}
          >
            <span aria-hidden="true">×</span>
          </button>
        </header>
        <div className="schedule-precondition-help-body">
          <SchedulePreconditionSourceHelp
            source={source}
            trustedFileRoot={props.trustedFileRoot}
            tr={tr}
          />
          <SchedulePreconditionProtocolHelp
            tr={tr}
            onUseSimple={canApplyExample ? () => {
              props.onUseSimple();
              closeDialog();
            } : undefined}
            onUsePrompt={canApplyExample ? () => {
              props.onUsePrompt();
              closeDialog();
            } : undefined}
          />
        </div>
      </article>
    </dialog>
  );
}

/** Convert the visible precondition editor state into the minimal API DTO.
 *  An unchanged revealed definition is intentionally omitted so ordinary task
 *  edits do not rewrite its protected sidecar record. */
export function buildSchedulePreconditionFormFields(input: {
  hasExisting: boolean;
  initialEnabled: boolean;
  initialMode: PreconditionEditMode;
  initialScript: string;
  initialFilePath: string;
  trustedFileRoot?: string | null;
  enabled: boolean;
  mode: PreconditionEditMode;
  script: string;
  filePath: string;
}): { ok: true; fields: SchedulePreconditionFormFields } | { ok: false; error: SchedulePreconditionFormError } {
  if (!input.hasExisting && !input.enabled) return { ok: true, fields: {} };
  const currentSourceEmpty = input.mode === 'inline'
    ? !input.script.trim()
    : input.mode === 'file' && !input.filePath.trim();
  if (currentSourceEmpty) {
    return { ok: true, fields: input.hasExisting ? { preconditionScript: null } : {} };
  }

  const fields: SchedulePreconditionFormFields = {};
  if (!input.hasExisting || input.enabled !== input.initialEnabled) {
    fields.preconditionEnabled = input.enabled;
  }
  if (input.mode === 'keep') {
    return input.hasExisting
      ? { ok: true, fields }
      : { ok: false, error: 'source_required' };
  }
  if (input.mode === 'inline') {
    const sourceChanged = !input.hasExisting
      || input.initialMode !== 'inline'
      || input.script !== input.initialScript;
    if (sourceChanged) fields.preconditionScript = input.script;
    return { ok: true, fields };
  }
  const path = input.filePath.trim();
  if (path.includes('\0')) return { ok: false, error: 'file_nul' };
  if (path.startsWith('~')) return { ok: false, error: 'file_tilde' };
  const sourceChanged = !input.hasExisting
    || input.initialMode !== 'file'
    || path !== input.initialFilePath.trim();
  const enablingExistingSource = input.hasExisting && !input.initialEnabled && input.enabled;
  if (sourceChanged || enablingExistingSource) {
    const error = schedulePreconditionFileWriteError(path, input.trustedFileRoot);
    if (error) return { ok: false, error };
  }
  if (sourceChanged) fields.preconditionFilePath = path;
  return { ok: true, fields };
}

const SCHEDULE_DATE_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat | null>();
const SCHEDULE_DATE_FORMATTER_CACHE_LIMIT = 32;

function getScheduleDateFormatter(timeZone?: string): Intl.DateTimeFormat | null {
  const key = timeZone ? `tz:${timeZone}` : 'local';
  if (SCHEDULE_DATE_FORMATTER_CACHE.has(key)) {
    return SCHEDULE_DATE_FORMATTER_CACHE.get(key) ?? null;
  }
  let formatter: Intl.DateTimeFormat | null = null;
  try {
    formatter = new Intl.DateTimeFormat(undefined, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      ...(timeZone ? { timeZone, timeZoneName: 'short' } : {}),
    });
  } catch {
    formatter = null;
  }
  if (SCHEDULE_DATE_FORMATTER_CACHE.size >= SCHEDULE_DATE_FORMATTER_CACHE_LIMIT) {
    const oldest = SCHEDULE_DATE_FORMATTER_CACHE.keys().next().value;
    if (oldest !== undefined) SCHEDULE_DATE_FORMATTER_CACHE.delete(oldest);
  }
  SCHEDULE_DATE_FORMATTER_CACHE.set(key, formatter);
  return formatter;
}

export function fmtScheduleDate(s?: string, timeZone?: string): string {
  if (!s) return '—';
  try {
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return s;
    const formatter = getScheduleDateFormatter(timeZone);
    return formatter ? formatter.format(d) : s;
  } catch { return s; }
}

type SchedulePlacement = 'chat' | 'thread' | 'new-topic' | 'task' | 'local';

export function scheduleExecutionPlacement(s: ScheduleRow): SchedulePlacement {
  if (s.deliver === 'local') return 'local';
  if (s.executionPosition === 'new-topic') return 'new-topic';
  if (s.executionPosition === 'task') return s.rootMessageId ? 'thread' : 'task';
  if (s.executionPosition === 'topic') return s.rootMessageId ? 'thread' : 'chat';
  if (s.executionPosition === 'top-level') return 'chat';
  if (s.deliver === 'new-topic') return 'new-topic';
  if (s.scope === 'chat') return 'chat';
  return s.rootMessageId ? 'thread' : 'chat';
}

/** Initial edit-form position. Storage identity wins over display placement:
 * a materialized dedicated-task row projects to 'thread', but initializing the
 * form to 'topic' would make saving any unrelated field PATCH
 * executionPosition:'topic' and silently downgrade the dedicated task. */
export function initialScheduleEditPosition(
  editing: ScheduleRow | null,
): 'top-level' | 'topic' | 'new-topic' | 'task' {
  if (editing?.executionPosition === 'task') return 'task';
  const placement = editing ? scheduleExecutionPlacement(editing) : 'chat';
  if (placement === 'thread') return 'topic';
  if (placement === 'task') return 'task';
  if (placement === 'new-topic') return 'new-topic';
  return 'top-level';
}

function scheduleWorkingDirErrorText(code: unknown, tr: ReturnType<typeof useT>): string | undefined {
  if (code === 'schedule_working_dir_unavailable') return tr('schedules.form.errWorkingDirUnavailable');
  if (code === 'invalid_working_dir') return tr('schedules.form.errInvalidWorkingDir');
  return undefined;
}

function placementLabel(s: ScheduleRow, tr: ReturnType<typeof useT>): string {
  if (isSchedulePrivateDelivery(s.resultDelivery)) {
    const position = s.executionPosition ?? s.resultDelivery?.position ?? 'top-level';
    const label = tr(position === 'new-topic' ? 'schedules.deliveryNewTopic'
      : position === 'task' ? 'schedules.form.personalTask' : 'schedules.form.personalDirect');
    // Silent personal runs always publish the result as a direct DM; the
    // configured topic position only isolates the execution conversation.
    return s.silent ? `${label} · ${tr('schedules.personalSilentDirectSuffix')}` : label;
  }
  const placement = scheduleExecutionPlacement(s);
  if (placement === 'local') return tr('schedules.deliveryLocal');
  if (placement === 'new-topic') return tr('schedules.deliveryNewTopic');
  if (placement === 'task') return tr('schedulePos.webTaskLabel');
  return placement === 'thread'
    ? tr('schedules.deliveryThread')
    : tr('schedules.deliveryTopLevel');
}

export function formatScheduleRepeat(
  repeat?: { times: number | null; completed: number },
): string | null {
  if (!repeat) return null;
  return `${repeat.completed}/${repeat.times ?? '∞'}`;
}

export function scheduleRunHistoryForBackdrop<T extends { outcome: ScheduleRunOutcome }>(
  newestFirst: readonly T[],
): T[] {
  return newestFirst.slice(0, SCHEDULE_RUN_HISTORY_PREVIEW_LIMIT).reverse();
}

export function countScheduleRunHistory(
  logs: readonly { outcome: ScheduleRunOutcome }[],
): Record<ScheduleRunOutcome, number> {
  const counts: Record<ScheduleRunOutcome, number> = {
    model_dispatched: 0,
    precondition_skipped: 0,
    calendar_skipped: 0,
    error: 0,
  };
  for (const log of logs) counts[log.outcome] += 1;
  return counts;
}

export function scheduleTargetChatIds(
  schedule: { chatIds?: unknown; chatId?: unknown } | null | undefined,
): string[] {
  const source = Array.isArray(schedule?.chatIds)
    ? schedule.chatIds
    : [schedule?.chatId];
  const seen = new Set<string>();
  const chatIds: string[] = [];
  for (const value of source) {
    if (typeof value !== 'string') continue;
    const chatId = value.trim();
    if (!chatId || seen.has(chatId)) continue;
    seen.add(chatId);
    chatIds.push(chatId);
  }
  return chatIds;
}

export function scheduleRunTargetResults(value: unknown): ScheduleTargetRunResult[] {
  if (!value || typeof value !== 'object') return [];
  const targetResults = (value as { targetResults?: unknown }).targetResults;
  if (!Array.isArray(targetResults)) return [];
  const parsed: ScheduleTargetRunResult[] = [];
  for (const result of targetResults) {
    if (!result || typeof result !== 'object') continue;
    const chatId = typeof (result as { chatId?: unknown }).chatId === 'string'
      ? (result as { chatId: string }).chatId.trim()
      : '';
    const outcome = (result as { outcome?: unknown }).outcome;
    if (!chatId || (outcome !== 'model_dispatched' && outcome !== 'error')) continue;
    const error = typeof (result as { error?: unknown }).error === 'string'
      ? (result as { error: string }).error
      : undefined;
    parsed.push({ chatId, outcome, ...(error ? { error } : {}) });
  }
  return parsed;
}

function isScheduleRunOutcome(value: unknown): value is ScheduleRunOutcome {
  return value === 'model_dispatched' || value === 'precondition_skipped' || value === 'calendar_skipped' || value === 'error';
}

function isScheduleRunListEntry(value: unknown): value is ScheduleRunLogEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<ScheduleRunLogEntry>;
  return typeof entry.id === 'string' && entry.id.length > 0 && isScheduleRunOutcome(entry.outcome);
}

async function fetchScheduleRunHistoryPreview(
  schedule: ScheduleRow,
  signal: AbortSignal,
): Promise<ScheduleRunHistoryPreview> {
  const response = await readScheduleLogs(schedule, SCHEDULE_RUN_HISTORY_PREVIEW_LIMIT, 0, signal);
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    throw new Error(`invalid_response: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    const error = body && typeof body === 'object' && 'error' in body
      ? String((body as { error?: unknown }).error ?? response.status)
      : String(response.status);
    throw new Error(error);
  }
  if (
    !body
    || typeof body !== 'object'
    || !Array.isArray((body as { logs?: unknown }).logs)
    || typeof (body as { total?: unknown }).total !== 'number'
  ) {
    throw new Error('invalid_response');
  }
  const rawLogs = (body as { logs: unknown[] }).logs;
  if (!rawLogs.every(isScheduleRunListEntry)) {
    throw new Error('invalid_response');
  }
  return {
    logs: rawLogs,
    total: Math.max(0, Math.floor((body as { total: number }).total)),
  };
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => window.setTimeout(resolve, ms));
}

export function formatScheduleRunDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '—';
  if (durationMs < 1_000) return `${Math.round(durationMs)} ms`;
  if (durationMs < 60_000) {
    const seconds = durationMs / 1_000;
    return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} s`;
  }
  const minutes = Math.floor(durationMs / 60_000);
  const seconds = Math.round((durationMs % 60_000) / 1_000);
  return seconds > 0 ? `${minutes} min ${seconds} s` : `${minutes} min`;
}

function ScheduleRunLogDialog(props: {
  open: boolean;
  schedule: ScheduleRow | null;
  scheduleTimeZone?: string;
  tr: ReturnType<typeof useT>;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
  onClose(): void;
}) {
  const { open, schedule, scheduleTimeZone, tr } = props;
  const locale = useDashboardLocale();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const activeRequestRef = useRef<AbortController | null>(null);
  const [logs, setLogs] = useState<ScheduleRunLogEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [nextOffset, setNextOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  type LoadMode = 'initial' | 'refresh' | 'more';
  const [error, setError] = useState<{ message: string; mode: LoadMode } | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && schedule && !dialog.open) {
      try {
        dialog.showModal();
        closeButtonRef.current?.focus();
        setLogs([]);
        setTotal(0);
        setNextOffset(0);
        setHasMore(false);
        setSelectedId(null);
        setError(null);
        void loadLogs('initial');
      } catch (openError) {
        console.error('Failed to open schedule run log dialog', openError);
        props.onClose();
      }
    } else if ((!open || !schedule) && dialog.open) {
      activeRequestRef.current?.abort();
      dialog.close();
    }
    return () => {
      if (!open) activeRequestRef.current?.abort();
    };
  }, [open, schedule?.id]);

  async function loadLogs(mode: LoadMode): Promise<void> {
    if (!schedule) return;
    const offset = mode === 'more' ? nextOffset : 0;
    const controller = new AbortController();
    activeRequestRef.current?.abort();
    activeRequestRef.current = controller;
    setError(null);
    if (mode === 'initial') setLoading(true);
    if (mode === 'refresh') setRefreshing(true);
    if (mode === 'more') setLoadingMore(true);

    try {
      const response = await readScheduleLogs(schedule, SCHEDULE_RUN_LOG_PAGE_SIZE, offset, controller.signal);
      const body = await response.json().catch(() => null) as (ScheduleRunLogPage & { error?: string }) | null;
      if (!response.ok) {
        const message = body?.error || `HTTP ${response.status}`;
        throw new Error(schedule.wecom ? wecomScheduleError(message) : message);
      }
      if (!body || !Array.isArray(body.logs) || !body.logs.every(isScheduleRunListEntry)) {
        throw new Error(tr('schedules.logs.invalidResponse'));
      }
      if (activeRequestRef.current !== controller) return;

      const nextLogs = body.logs;
      const nextTotal = Number.isFinite(body.total) ? body.total : offset + nextLogs.length;
      const consumed = offset + nextLogs.length;
      const nextHasMore = typeof body.hasMore === 'boolean'
        ? body.hasMore
        : consumed < nextTotal;
      if (nextHasMore && consumed === offset) throw new Error(tr('schedules.logs.invalidResponse'));
      setLogs(current => {
        const entries = new Map((mode === 'more' ? current : []).map(entry => [entry.id, entry]));
        for (const entry of nextLogs) {
          if (!entries.has(entry.id)) entries.set(entry.id, entry);
        }
        return [...entries.values()];
      });
      if (mode !== 'more') {
        setSelectedId(current =>
          nextLogs.some(entry => entry.id === current) ? current : nextLogs[0]?.id ?? null);
      }
      setTotal(nextTotal);
      setNextOffset(consumed);
      setHasMore(nextHasMore);
    } catch (loadError) {
      if (loadError instanceof DOMException && loadError.name === 'AbortError') return;
      if (activeRequestRef.current !== controller) return;
      setError({ message: loadError instanceof Error ? loadError.message : String(loadError), mode });
    } finally {
      if (activeRequestRef.current === controller) {
        setLoading(false);
        setRefreshing(false);
        setLoadingMore(false);
      }
    }
  }

  function closeDialog(): void {
    activeRequestRef.current?.abort();
    const dialog = dialogRef.current;
    if (dialog?.open) dialog.close();
    else props.onClose();
  }

  function finishClose(): void {
    activeRequestRef.current?.abort();
    props.onClose();
    props.returnFocusRef.current?.focus();
  }

  const selected = logs.find(entry => entry.id === selectedId) ?? logs[0] ?? null;
  const selectedTargetResults = scheduleRunTargetResults(selected);
  const selectedSessions = projectScheduleRunSessions(selected?.sessions) ?? [];
  const dispatchedTargetCount = selectedTargetResults.filter(
    result => result.outcome === 'model_dispatched',
  ).length;

  function outcomeLabel(outcome: ScheduleRunLogEntry['outcome']): string {
    if (outcome === 'model_dispatched') return tr(schedule?.wecom ? 'schedules.wecom.delivered' : 'schedules.logs.outcomeDispatched');
    if (outcome === 'calendar_skipped') return tr('schedules.logs.outcomeCalendarSkipped');
    if (outcome === 'precondition_skipped') return tr('schedules.logs.outcomeSkipped');
    return tr('schedules.logs.outcomeError');
  }

  function preconditionLabel(precondition: ScheduleRunLogEntry['precondition']): string {
    if (precondition === 'not_checked') return tr('schedules.logs.preconditionNotChecked');
    if (precondition === 'none') return tr('schedules.logs.preconditionNone');
    if (precondition === 'disabled') return tr('schedules.logs.preconditionDisabled');
    if (precondition === 'passed') return tr('schedules.logs.preconditionPassed');
    if (precondition === 'skipped') return tr('schedules.logs.preconditionSkipped');
    return tr('schedules.logs.preconditionError');
  }

  return (
    <dialog
      ref={dialogRef}
      id="schedule-run-log-dialog"
      className="schedule-run-log-dialog"
      aria-labelledby="schedule-run-log-title"
      aria-describedby="schedule-run-log-intro"
      onClose={finishClose}
      onCancel={event => {
        event.preventDefault();
        closeDialog();
      }}
      onClick={event => { if (event.target === dialogRef.current) closeDialog(); }}
    >
      <article>
        <header className="schedule-run-log-header">
          <div>
            <p className="eyebrow">{tr('schedules.logs.eyebrow')}</p>
            <h2 id="schedule-run-log-title">
              {tr('schedules.logs.title')} · <span>{schedule?.name ?? schedule?.id ?? '—'}</span>
            </h2>
            <p id="schedule-run-log-intro">{tr(schedule?.wecom ? 'schedules.wecom.logs' : 'schedules.logs.intro')}</p>
          </div>
          <div className="schedule-run-log-header-actions">
            <RefreshIconButton
              className="schedule-run-log-refresh"
              label={tr('schedules.logs.refresh')}
              busy={refreshing}
              disabled={loading || refreshing || loadingMore}
              onClick={() => void loadLogs('refresh')}
            />
            <button
              ref={closeButtonRef}
              type="button"
              className="schedule-run-log-close"
              aria-label={tr('schedules.logs.close')}
              title={tr('schedules.logs.close')}
              onClick={closeDialog}
            >
              <span aria-hidden="true">×</span>
            </button>
          </div>
        </header>

        <div className="schedule-run-log-body">
          {error ? (
            <div className="schedule-run-log-alert" role="alert">
              <div>
                <strong>{tr('schedules.logs.loadFailed')}</strong>
                <span>{error.message}</span>
              </div>
              <button type="button" onClick={() => void loadLogs(error.mode)}>
                {tr('schedules.logs.retry')}
              </button>
            </div>
          ) : null}

          {loading ? (
            <LoadingState compact label={tr('schedules.logs.loading')} />
          ) : logs.length === 0 ? (
            error ? null : (
              <div className="schedule-run-log-empty">
                <span aria-hidden="true">◎</span>
                <strong>{tr('schedules.logs.emptyTitle')}</strong>
                <p>{tr('schedules.logs.emptyHint')}</p>
              </div>
            )
          ) : (
            <div className="schedule-run-log-workspace">
              <section className="schedule-run-log-list-panel" aria-labelledby="schedule-run-log-history-title">
                <header>
                  <h3 id="schedule-run-log-history-title">{tr('schedules.logs.history')}</h3>
                  <span>{total}</span>
                </header>
                <ol className="schedule-run-log-list">
                  {logs.map(entry => {
                    const active = selected?.id === entry.id;
                    return (
                      <li key={entry.id}>
                        <button
                          type="button"
                          className={`schedule-run-log-row outcome-${entry.outcome}${active ? ' is-active' : ''}`}
                          aria-current={active ? 'true' : undefined}
                          onClick={() => setSelectedId(entry.id)}
                        >
                          <span className="schedule-run-log-row-main">
                            <strong>{outcomeLabel(entry.outcome)}</strong>
                            <time dateTime={entry.startedAt}>{fmtScheduleDate(entry.startedAt, scheduleTimeZone)}</time>
                          </span>
                          <span className="schedule-run-log-row-duration">
                            {formatScheduleRunDuration(entry.durationMs)}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ol>
                {hasMore ? (
                  <button
                    type="button"
                    className="schedule-run-log-more"
                    disabled={loading || refreshing || loadingMore}
                    onClick={() => void loadLogs('more')}
                  >
                    {loadingMore ? tr('schedules.logs.loadingMore') : tr('schedules.logs.loadMore')}
                  </button>
                ) : null}
              </section>

              <section className="schedule-run-log-detail-panel" aria-labelledby="schedule-run-log-detail-title">
                {selected ? (
                  <>
                    <header>
                      <div>
                        <p id="schedule-run-log-detail-title">{tr('schedules.logs.details')}</p>
                        <time dateTime={selected.startedAt}>{fmtScheduleDate(selected.startedAt, scheduleTimeZone)}</time>
                      </div>
                      <strong className={`schedule-run-log-outcome outcome-${selected.outcome}`}>
                        {outcomeLabel(selected.outcome)}
                      </strong>
                    </header>
                    {selected.calendarCheck ? <p>{tr('schedules.form.calendar')}: {scheduleCalendarLabel(selected.calendarCheck.calendar, selected.calendarCheck.displayNames, locale)} · {tr(`schedules.calendarDayType.${selected.calendarCheck.dayType ?? 'workday'}`)} · {selected.calendarCheck.date} · {selected.calendarCheck.timeZone} · {tr(`schedules.calendarReason.${selected.calendarCheck.reason}`)}</p> : null}
                    <dl className="schedule-run-log-facts">
                      <div>
                        <dt>{tr('schedules.logs.trigger')}</dt>
                        <dd>{selected.trigger === 'dashboard'
                          ? tr('schedules.logs.triggerDashboard')
                          : selected.trigger === 'message'
                            ? `${tr('schedules.logs.triggerMessage')}${selected.triggerMessageId ? ` · ${selected.triggerMessageId}` : ''}`
                            : tr('schedules.logs.triggerScheduler')}</dd>
                      </div>
                      <div>
                        <dt>{tr(schedule?.wecom ? 'schedules.wecom.duration' : 'schedules.logs.duration')}</dt>
                        <dd>{formatScheduleRunDuration(selected.durationMs)}</dd>
                      </div>
                      <div>
                        <dt>{tr('schedules.logs.startedAt')}</dt>
                        <dd><time dateTime={selected.startedAt}>{fmtScheduleDate(selected.startedAt, scheduleTimeZone)}</time></dd>
                      </div>
                      <div>
                        <dt>{tr('schedules.logs.finishedAt')}</dt>
                        <dd><time dateTime={selected.finishedAt}>{fmtScheduleDate(selected.finishedAt, scheduleTimeZone)}</time></dd>
                      </div>
                      {!schedule?.wecom && <>
                      <div>
                        <dt>{tr('schedules.logs.precondition')}</dt>
                        <dd>{preconditionLabel(selected.precondition)}</dd>
                      </div>
                      <div>
                        <dt>
                          <FieldTitle
                            help={tr('schedules.logs.boundary')}
                            helpLabel={tr('schedules.logs.boundary')}
                          >
                            {tr('schedules.logs.modelInvocation')}
                          </FieldTitle>
                        </dt>
                        <dd>{selectedTargetResults.length > 0
                          ? tr('schedules.logs.modelInvocationTargets', {
                              submitted: dispatchedTargetCount,
                              total: selectedTargetResults.length,
                            })
                          : selected.outcome === 'model_dispatched'
                            ? tr('schedules.logs.yes')
                            : tr('schedules.logs.no')}</dd>
                      </div>
                      <div>
                        <dt>{tr('schedules.logs.additionalPrompt')}</dt>
                        <dd>{selected.additionalPrompt
                          ? tr('schedules.logs.yes')
                          : tr('schedules.logs.no')}</dd>
                      </div>
                      </>}
                    </dl>
                    {!schedule?.wecom ? (
                      <section className="schedule-run-log-sessions" aria-labelledby="schedule-run-log-sessions-title">
                        <h3 id="schedule-run-log-sessions-title">{tr('schedules.logs.sessions')}</h3>
                        {selectedSessions.length ? <ul>
                          {selectedSessions.map(session => {
                            const location = scheduleRunSessionLocation(session);
                            const title = formatDisambiguatedGroupLabel(
                              buildKnownChatLabelMap(),
                              session.chatId,
                              chatDisplayTitle({ chatId: session.chatId }),
                            );
                            return <li key={session.sessionId}>
                              <a href={`#/sessions?session=${encodeURIComponent(session.sessionId)}`} onClick={closeDialog}>
                                <span>{tr('schedules.logs.sessionId')}</span> <code>{session.sessionId}</code>
                              </a>
                              <span>{tr(`schedules.logs.location.${location.kind}`)}{location.kind !== 'background' ? ` · ${title}` : ''}</span>
                              {location.kind === 'thread' && session.rootMessageId ? <code>{session.rootMessageId}</code> : null}
                              {location.href ? <a className="schedule-run-log-session-jump" href={location.href} target="_blank" rel="noopener noreferrer">
                                {tr(location.kind === 'thread' ? 'schedules.logs.openTopic' : 'schedules.logs.openChat')}
                              </a> : null}
                            </li>;
                          })}
                        </ul> : <p>{tr('schedules.logs.sessionsUnavailable')}</p>}
                      </section>
                    ) : null}
                    {selectedTargetResults.length > 0 ? (
                      <section className="schedule-run-log-targets" aria-labelledby="schedule-run-log-targets-title">
                        <h3 id="schedule-run-log-targets-title">{tr('schedules.logs.targetResults')}</h3>
                        <ul>
                          {selectedTargetResults.map((result, index) => {
                            const targetTitle = chatDisplayTitle({ chatId: result.chatId });
                            return (
                              <li key={`${result.chatId}:${index}`} className={`outcome-${result.outcome}`}>
                                <div>
                                  <strong>{targetTitle ?? result.chatId}</strong>
                                  {targetTitle ? <code>{result.chatId}</code> : null}
                                </div>
                                <span>{result.outcome === 'model_dispatched'
                                  ? tr('schedules.logs.targetDispatched')
                                  : tr('schedules.logs.targetError')}</span>
                                {result.error ? <p>{result.error}</p> : null}
                              </li>
                            );
                          })}
                        </ul>
                      </section>
                    ) : null}
                    {selected.errorCode || selected.error ? (
                      <div className="schedule-run-log-error-detail">
                        {selected.errorCode ? (
                          <p><span>{tr('schedules.logs.errorCode')}</span><code>{selected.errorCode}</code></p>
                        ) : null}
                        {selected.error ? (
                          <p><span>{tr('schedules.logs.errorMessage')}</span><strong>{schedule?.wecom ? wecomScheduleError(selected.error) : selected.error}</strong></p>
                        ) : null}
                      </div>
                    ) : null}
                  </>
                ) : null}
              </section>
            </div>
          )}
        </div>
      </article>
    </dialog>
  );
}

// ── 调度规则内联校验 ─────────────────────────────────────────────────────────
// 镜像服务端 parseSchedule 可识别的格式族；cron 走 croner 全量校验并给出
// 「下次执行」预览，其余格式做模式识别，无法识别才红——避免误杀服务端能解析的
// 中文自然语言。服务端仍是最终校验者。

type ScheduleCheck =
  | { ok: true; preview?: string; usesHostClock?: true }
  | { ok: false; error: string };

export const CRON_TEMPLATES: Array<{ labelKey: string; expr: string }> = [
  { labelKey: 'schedules.preset.weekdays0900', expr: '0 9 * * 1-5' },
  { labelKey: 'schedules.preset.daily0900', expr: '0 9 * * *' },
  { labelKey: 'schedules.preset.monday0900', expr: '0 9 * * 1' },
  { labelKey: 'schedules.preset.hourly', expr: '0 * * * *' },
];

const DURATION_UNIT_MS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** Date 忽略括号里的说明；从末尾跳过连续或嵌套的说明，保留括号前的时区。 */
function withoutTrailingDateComments(input: string): string {
  let end = input.length;
  let depth = 0;
  while (end > 0) {
    const char = input[end - 1]!;
    if (char === ')') depth++;
    else if (char === '(' && depth > 0) depth--;
    else if (depth === 0 && char.trim()) break;
    end--;
  }
  return input.slice(0, end);
}

/** 调用前已验证 Date 可解析；分类需与宿主 parseSchedule 的 ISO/旧式日期语义一致。 */
export function scheduleInputHasInstant(raw: string): boolean {
  const input = raw.trim();
  const isoDate = /^\d{4}-\d{2}-\d{2}$/;
  if (isoDate.test(input)) return true;

  // 规范化顺序与 Date 的后缀解析对齐：先剥末尾括号说明，再去末尾 meridiem
  // （AM/PM 可能出现在时区之后，如 `10:00 PST PM`、`GMT+0800 (c) PM`），
  // 最后再剥一次因去掉 meridiem 而暴露到末尾的括号说明。
  let core = withoutTrailingDateComments(input);
  core = core.replace(/\s*[APap]\.?[Mm]\.?\s*$/, '').trim();
  core = withoutTrailingDateComments(core);

  // 纯日期后有注解时，Date 改走旧式本地日期解析，末尾的日（如 -15）仍属于日期。
  if (isoDate.test(core)) return false;
  return /(?:^|[^a-z])(?:Z|GMT|UTC|UT|[ECMP][SD]T)$/i.test(core)
    || /[+-]\d{1,2}(?::?\d{2})?$/.test(core);
}

export function checkSchedule(
  input: string,
  tr: ReturnType<typeof useT>,
  timeZone?: string,
): ScheduleCheck {
  const s = input.trim();
  if (!s) return { ok: false, error: tr('schedules.form.errEmpty') };

  const checkCronExpr = (expr: string): ScheduleCheck => {
    try {
      const cron = new Cron(expr, timeZone ? { timezone: timeZone } : undefined);
      const next = nextCronAfter(cron, Date.now());
      if (!next) return { ok: false, error: tr('schedules.form.errCron') };
      return { ok: true, preview: fmtScheduleDate(next.toISOString(), timeZone) };
    } catch {
      return { ok: false, error: tr('schedules.form.errCron') };
    }
  };

  // 5 字段 cron：croner 全量校验 + 下次执行预览（在调度器时区计算，避免浏览器时区偏差）
  const parts = s.split(/\s+/);
  if (parts.length === 5 && parts.every(p => /^[\d*\-,/]+$/.test(p))) {
    return checkCronExpr(s);
  }

  // every N(m|h|d) — interval
  let m = s.match(/^every\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i);
  if (m) {
    const n = parseInt(m[1], 10);
    const ms = n * (DURATION_UNIT_MS[m[2][0].toLowerCase()] ?? 60_000);
    // Mirror the server: reject 0 and steps whose next instant overflows Date.
    if (n > 0 && Number.isFinite(ms) && !Number.isNaN(new Date(Date.now() + ms).getTime())) {
      return { ok: true };
    }
    return { ok: false, error: tr('schedules.form.errFormat') };
  }

  // N(m|h|d) — one-shot
  m = s.match(/^(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i);
  if (m) {
    const ms = parseInt(m[1], 10) * (DURATION_UNIT_MS[m[2][0].toLowerCase()] ?? 60_000);
    const runAt = new Date(Date.now() + ms);
    if (Number.isNaN(runAt.getTime())) return { ok: false, error: tr('schedules.form.errFormat') };
    return { ok: true, preview: fmtScheduleDate(runAt.toISOString(), timeZone) };
  }

  // A date alone is UTC. An unqualified date + time is parsed in the daemon's
  // host zone, which may differ from both the browser and scheduleTimeZone.
  if (/^\d{4}-\d{2}-\d{2}(T| |$)/.test(s)) {
    const dt = new Date(s);
    if (!isNaN(dt.getTime())) {
      if (!scheduleInputHasInstant(s)) return { ok: true, usesHostClock: true };
      return { ok: true, preview: fmtScheduleDate(dt.toISOString(), timeZone) };
    }
  }

  // 中文自然语言：与 previewNextScheduleRuns 共用 parseChineseScheduleRule，
  // 防止越界步长（如每90分钟/每25小时/每0分钟）或非法钟点通过前端表单校验。
  const zh = parseChineseScheduleRule(s);
  if (zh) {
    if (zh.kind === 'cron') return checkCronExpr(zh.expr);
    if (zh.kind === 'once_offset') {
      const runAt = new Date(Date.now() + zh.ms);
      if (Number.isNaN(runAt.getTime())) return { ok: false, error: tr('schedules.form.errFormat') };
      return { ok: true, preview: fmtScheduleDate(runAt.toISOString(), timeZone) };
    }
    return { ok: true };
  }

  // 英文自然语言：与服务端 parseEnglishSchedule 共用同一解析器。
  const en = parseEnglishSchedule(s);
  if (en && !en.rest) {
    if (en.kind === 'cron') return checkCronExpr(en.expr);
    if (en.kind === 'once_offset') {
      const runAt = new Date(Date.now() + en.ms);
      if (Number.isNaN(runAt.getTime())) return { ok: false, error: tr('schedules.form.errFormat') };
      return { ok: true, preview: fmtScheduleDate(runAt.toISOString(), timeZone) };
    }
    return { ok: true };
  }

  return { ok: false, error: tr('schedules.form.errFormat') };
}

export function canSubmitSchedule(
  input: string,
  original: string | undefined,
  tr: ReturnType<typeof useT>,
  timeZone?: string,
): boolean {
  const normalized = input.trim();
  if (!normalized) return false;
  // Existing tasks may contain syntax authored by an older release. The
  // server only re-parses schedule when it changes, so an unchanged legacy
  // value must not prevent edits to the task's other fields.
  if (original !== undefined && normalized === original.trim()) return true;
  return checkSchedule(normalized, tr, timeZone).ok;
}

function scheduleRunHistoryLabel(
  preview: ScheduleRunHistoryPreview | null,
  tr: ReturnType<typeof useT>,
  wecom: boolean,
): string | undefined {
  if (!preview) return undefined;
  const displayed = scheduleRunHistoryForBackdrop(preview.logs);
  if (displayed.length === 0) return tr('schedules.logs.emptyTitle');
  const counts = countScheduleRunHistory(displayed);
  return tr(wecom ? 'schedules.wecom.backgroundSummary' : 'schedules.logs.backgroundSummary', {
    shown: displayed.length,
    total: preview.total,
    dispatched: counts.model_dispatched,
    skipped: counts.precondition_skipped + counts.calendar_skipped,
    failed: counts.error,
  });
}

function scheduleChatListSeparator(tr: ReturnType<typeof useT>): string {
  const sep = tr('schedules.chatSummaryTwo', { first: '', second: '' });
  return sep && sep !== 'schedules.chatSummaryTwo' ? sep : '、';
}

export function scheduleChatPresentation(
  schedule: ScheduleRow,
  tr: ReturnType<typeof useT>,
  resolveLabel?: NameAwareLabelResolver,
): { summary: string; title: string; parts?: GroupLabelParts[]; singleParts?: GroupLabelParts } | null {
  if (schedule.wecom && schedule.chatId) {
    return { summary: schedule.chatDisplayName || schedule.chatId, title: schedule.chatId };
  }
  if (isSchedulePrivateDelivery(schedule.resultDelivery)) {
    const users = schedule.resultDelivery!.users;
    return { summary: tr('schedules.personalSummary', { count: users.length }), title: users.join('\n') };
  }
  const chatIds = scheduleTargetChatIds(schedule);
  if (chatIds.length === 0) return null;
  const resolve = resolveLabel ?? buildScheduleLabelResolver(
    schedule.chatId && schedule.chatDisplayName
      ? [{ chatId: schedule.chatId, name: schedule.chatDisplayName }]
      : undefined,
  );
  const partsList = chatIds.map(chatId => {
    const fallbackName = chatDisplayTitle({
      chatId,
      chatDisplayName: schedule.chatId === chatId ? schedule.chatDisplayName : undefined,
    });
    return resolve(chatId, fallbackName);
  });
  const labels = partsList.map(parts => parts.text);
  const summary = labels.length === 1
    ? labels[0]!
    : labels.length === 2
      ? tr('schedules.chatSummaryTwo', { first: labels[0]!, second: labels[1]! })
      : tr('schedules.chatSummaryMany', {
          first: labels[0]!,
          second: labels[1]!,
          count: labels.length,
          remaining: labels.length - 2,
        });
  const title = partsList.map(parts => parts.tooltip).join('\n');
  return {
    summary,
    title,
    parts: partsList,
    ...(partsList.length === 1 ? { singleParts: partsList[0] } : {}),
  };
}

function normalizeRuleComparisonText(value: string): string {
  return value.trim().replace(/\s+/g, ' ').replace(/\b0(\d:\d{2})\b/g, '$1').toLowerCase();
}

export interface ScheduleRowCardProps {
  schedule: ScheduleRow;
  scheduleTimeZone?: string;
  resolveLabel?: NameAwareLabelResolver;
  runPending?: boolean;
  togglePending?: boolean;
  runFeedback?: ActionFeedback | null;
  toggleFeedback?: ActionFeedback | null;
  selected?: boolean;
  batchBusy?: boolean;
  tr: ReturnType<typeof useT>;
  onToggleSelect?(id: string, checked: boolean): void;
  onAction(schedule: ScheduleRow, op: ScheduleAction): void;
  onOpenLogs(schedule: ScheduleRow, trigger: HTMLButtonElement): void;
  onClone(schedule: ScheduleRow): void;
  onEdit(schedule: ScheduleRow): void;
  onDelete(schedule: ScheduleRow): void;
}

export const ScheduleRowCard = memo(function ScheduleRowCard(props: ScheduleRowCardProps) {
  const { schedule: s, scheduleTimeZone, resolveLabel, tr } = props;
  const locale = useDashboardLocale();
  const chatPresentation = scheduleChatPresentation(s, tr, resolveLabel);
  const kind = String(s.parsed?.kind ?? 'unknown');
  const toggleOp: ScheduleAction = s.enabled ? 'pause' : 'resume';
  const repeat = formatScheduleRepeat(s.repeat);
  const promptSummary = summarizeSchedulePrompt(s.prompt);
  const hasError = s.lastStatus === 'error';
  const finished = wecomOnceFinished(s);
  const ruleSource = s.parsed?.expr ?? s.schedule ?? s.parsed?.display;
  const ruleDisplay = s.parsed?.display ?? s.schedule ?? '?';
  const ruleSummary = useMemo(
    () => describeScheduleRule(ruleSource, locale),
    [ruleSource, locale],
  );
  const showRuleSummary = Boolean(
    ruleSummary
    && normalizeRuleComparisonText(ruleSummary) !== normalizeRuleComparisonText(String(ruleDisplay)),
  );
  const nextFull = fmtScheduleDate(s.nextRunAt, scheduleTimeZone);
  const lastFull = fmtScheduleDate(s.lastRunAt, scheduleTimeZone);
  // Pausing keeps the task's last computed nextRunAt (the scheduler does not
  // advance it while disabled), so a stale past timestamp on a paused row must
  // not be labelled "overdue"; show the absolute planned time instead.
  const nextRel = s.enabled
    ? formatScheduleRelativeTime(s.nextRunAt, Date.now(), locale, 'future')
    : nextFull;
  const lastRel = formatScheduleRelativeTime(s.lastRunAt, Date.now(), locale, 'past');
  const calendarLabel = s.calendar
    ? scheduleCalendarLabel(s.calendar, s.calendarCheck?.displayNames ?? s.lastCalendarCheck?.displayNames, locale)
    : '';
  const calendarDayLabel = s.calendar
    ? tr(`schedules.calendarDayType.${s.calendarDayType ?? 'workday'}`)
    : '';
  const calendarTooltip = s.calendar
    ? [
        `${tr('schedules.form.calendar')}: ${calendarLabel} · ${calendarDayLabel}`,
        s.nextEligibleRunAt ? `${tr('schedules.calendarNext')}: ${fmtScheduleDate(s.nextEligibleRunAt, scheduleTimeZone)}` : '',
        s.calendarCheck?.reason ? tr(`schedules.calendarReason.${s.calendarCheck.reason}`) : '',
      ].filter(Boolean).join('\n')
    : undefined;
  const [runHistory, setRunHistory] = useState<ScheduleRunHistoryPreview | null>(null);
  const displayedRunHistory = runHistory
    ? scheduleRunHistoryForBackdrop(runHistory.logs)
    : [];
  const runHistoryLabel = scheduleRunHistoryLabel(runHistory, tr, Boolean(s.wecom));
  const openLogsLabel = runHistoryLabel
    ? `${tr('schedules.logs.open')} · ${runHistoryLabel}`
    : tr('schedules.logs.open');

  useEffect(() => {
    if (!ui.authed) {
      setRunHistory(null);
      return;
    }
    let activeController: AbortController | null = null;
    let disposed = false;
    let retryTimer: number | undefined;
    let retryDelay = 10_000;
    const loadHistory = async (): Promise<void> => {
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      try {
        const preview = await fetchScheduleRunHistoryPreview(s, controller.signal);
        if (!disposed && !controller.signal.aborted) setRunHistory(preview);
      } catch (error) {
        if (disposed || controller.signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[schedule-run-history] Failed to load task ${s.id}: ${message}`);
        const permanent = [
          'wecom_schedule_not_found', 'wecom_schedule_connection_not_found',
          'wecom_schedule_invalid_request', 'wecom_host_admin_required', 'control_csrf_invalid',
        ].includes(message);
        // Only transient failures retry, with per-card capped backoff and jitter.
        // A permanent refusal or a deleted row must not poll forever.
        if (s.wecom && !permanent) {
          const base = retryDelay;
          retryDelay = Math.min(120_000, retryDelay * 2);
          retryTimer = window.setTimeout(() => { void loadHistory(); },
            Math.round(base * (0.8 + Math.random() * 0.4)));
        }
      }
    };
    void loadHistory();
    const unsubscribe = s.wecom ? undefined : store.onScheduleRunLogsChanged(taskId => {
      if (taskId === undefined || taskId === s.id) void loadHistory();
    });
    return () => {
      disposed = true;
      activeController?.abort();
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      unsubscribe?.();
    };
  }, [s.id, s.wecom && s.lastRunAt, s.wecom && s.lastStatus]);

  return (
    <OverviewListItem
      kind="schedule"
      className={`schedule-list-row${props.selected ? ' is-selected' : ''}${hasError ? ' has-error' : ''}`}
      data-id={s.id}
      title={runHistoryLabel}
    >
      {displayedRunHistory.length > 0 ? (
        <span className="schedule-run-log-fill" aria-hidden="true">
          {displayedRunHistory.map(entry => (
            <i key={entry.id} className={`outcome-${entry.outcome}`} />
          ))}
        </span>
      ) : null}
      <OverviewListMain>
        <div className="schedule-row-head">
          {props.onToggleSelect ? (
            <label className="schedule-row-select" title={tr('schedules.batch.selectRow')}>
              <input
                type="checkbox"
                checked={Boolean(props.selected)}
                disabled={props.batchBusy}
                aria-label={tr('schedules.batch.selectRowNamed', { name: s.name ?? s.id })}
                onChange={event => props.onToggleSelect?.(selectionKey(s), event.currentTarget.checked)}
              />
            </label>
          ) : null}
          <b>{s.name ?? s.id}</b>
          <span className={`schedule-state ${s.enabled ? 'enabled' : 'paused'}`}>
            {finished && !s.enabled ? tr('schedules.wecom.finished') : s.enabled ? tr('schedules.enabled') : tr('schedules.paused')}
          </span>
          {s.wecom && s.lastStatus === 'ok' && <span className="schedule-state enabled">{tr('schedules.wecom.delivered')}</span>}
          {hasError ? (
            <span className="schedule-state error" title={typeof s.lastError === 'string' ? s.lastError : undefined}>
              {tr('schedules.statusError')}
            </span>
          ) : null}
        </div>
        <div className="schedule-row-meta">
          <span>{s.wecom ? s.botName : botNameForAppId(s.larkAppId) ?? s.botName ?? s.larkAppId ?? '-'}</span>
          <span>·</span>
          {showRuleSummary ? (
            <span
              className="schedule-rule-summary"
              data-schedule-rule-summary=""
              style={{ color: 'var(--text)', fontWeight: 500 }}
            >
              {ruleSummary}
            </span>
          ) : null}
          <code>{ruleDisplay}</code>
          <span>·</span>
          <span title={`${tr('schedules.next')}: ${nextFull}`}>{tr('schedules.next')}: {s.wecom ? nextFull : nextRel}</span>
          <span>·</span>
          <span title={`${tr('schedules.last')}: ${lastFull}`}>{tr('schedules.last')}: {lastRel}</span>
        </div>
        {promptSummary ? (
          <p className="schedule-row-prompt" title={s.prompt}>
            {promptSummary}
          </p>
        ) : null}
        {hasError && typeof s.lastError === 'string' && s.lastError.trim() ? (
          <button
            type="button"
            className="schedule-row-error"
            title={s.lastError}
            onClick={event => props.onOpenLogs(s, event.currentTarget)}
          >
            <span aria-hidden="true">⚠</span>
            <span>{s.wecom ? wecomScheduleError(s.lastError) : s.lastError.trim()}</span>
          </button>
        ) : null}
        <div className="schedule-chip-strip">
          <span>{kind}</span>
          {chatPresentation ? (
            (() => {
              const parts = chatPresentation.parts ?? [];
              const visibleParts = parts.length > 2 ? parts.slice(0, 2) : parts;
              const structured = visibleParts.some(part => Boolean(part.disambiguator));
              const isMultiStructured = structured && visibleParts.length > 1;
              const prefixLabel = tr(isSchedulePrivateDelivery(s.resultDelivery) ? 'schedules.form.resultUsers' : 'schedules.form.chat');
              const separator = scheduleChatListSeparator(tr);
              return (
                <span
                  className={`schedule-chat-chip${structured ? ' has-disambiguator' : ''}${isMultiStructured ? ' has-multi-disambiguator' : ''}`}
                  title={chatPresentation.title}
                >
                  {structured ? (
                    <>
                      <span className="schedule-chat-chip-prefix">{`${prefixLabel}: `}</span>
                      {visibleParts.length === 1
                        ? renderGroupLabel(visibleParts[0]!)
                        : renderGroupLabelList(visibleParts, separator)}
                      {parts.length > 2 ? (
                        <span className="schedule-chat-chip-more">
                          {tr('schedules.chatSummaryTail', { count: parts.length, remaining: parts.length - 2 })}
                        </span>
                      ) : null}
                    </>
                  ) : (
                    `${prefixLabel}: ${chatPresentation.summary}`
                  )}
                </span>
              );
            })()
          ) : null}
          {!s.wecom && <span>{tr('schedules.delivery')}: {placementLabel(s, tr)}</span>}
          {s.silent ? <span>🔇 {tr('schedules.silent')}</span> : null}
          {s.model || s.reasoningEffort ? (
            <span title={tr('schedules.modelChipHelp')}>
              🧠 {[s.model, s.reasoningEffort].filter(Boolean).join(' · ')}
            </span>
          ) : null}
          {s.hasPrecondition ? (
            <span className={`schedule-precondition-chip${s.preconditionEnabled === false ? ' is-paused' : ''}`}>
              <i className="schedule-precondition-chip-icon" aria-hidden="true">⌘</i>
              {s.preconditionEnabled === false
                ? tr('schedules.preconditionPaused')
                : tr('schedules.precondition')}
            </span>
          ) : null}
          {s.calendar ? (
            <span className="schedule-calendar-chip" title={calendarTooltip}>
              📅 {calendarLabel} · {calendarDayLabel}
            </span>
          ) : null}
          {!s.wecom && scheduleSupportLines(s, locale).slice(1).map(line => <span key={line} className="schedule-support-detail">{line}</span>)}
          {repeat !== null ? <span>{tr('schedules.repeat')}: {repeat}</span> : null}
        </div>
      </OverviewListMain>
      <OverviewListTail>
        <div className="schedule-actions">
          <div className="schedule-actions-group">
            <ActionButton
              op="run"
              label={s.lastStatus === 'running' ? tr('schedules.running') : tr('schedules.runNow')}
              pending={Boolean(props.runPending)}
              disabled={s.lastStatus === 'running' || props.batchBusy || finished}
              successLabel={s.wecom ? tr('schedules.wecom.accepted') : undefined}
              feedback={props.runFeedback ?? null}
              onClick={() => props.onAction(s, 'run')}
            />
            <button
              type="button"
              className="schedule-action-button schedule-log-button"
              aria-haspopup="dialog"
              aria-controls="schedule-run-log-dialog"
              onClick={event => props.onOpenLogs(s, event.currentTarget)}
              aria-label={openLogsLabel}
              title={openLogsLabel}
            >
              <span className="schedule-action-label">{tr('schedules.logs.open')}</span>
            </button>
            {!(finished && !s.enabled) && <ScheduleEnabledSwitch
              checked={Boolean(s.enabled)}
              pending={Boolean(props.togglePending)}
              feedback={props.toggleFeedback ?? null}
              tr={tr}
              onClick={() => props.onAction(s, toggleOp)}
            />}
          </div>
          <div className="schedule-actions-group schedule-actions-secondary">
            <button
              type="button"
              className="schedule-action-button schedule-clone-button"
              data-action="clone-schedule"
              disabled={props.batchBusy}
              onClick={() => props.onClone(s)}
              title={tr('schedules.clone')}
            >
              <span className="schedule-action-label">{tr('schedules.clone')}</span>
            </button>
            <button
              type="button"
              className="schedule-action-button schedule-edit-button"
              disabled={props.batchBusy}
              onClick={() => props.onEdit(s)}
              title={tr('schedules.edit')}
            >
              <span className="schedule-action-label">{tr('schedules.edit')}</span>
            </button>
            <span className="schedule-actions-divider" aria-hidden="true" />
            <button
              type="button"
              className="schedule-action-button schedule-delete-button"
              disabled={props.batchBusy}
              onClick={() => props.onDelete(s)}
              title={tr('schedules.delete')}
            >
              <span className="schedule-action-label">{tr('schedules.delete')}</span>
            </button>
          </div>
        </div>
      </OverviewListTail>
    </OverviewListItem>
  );
});

export function SchedulesPage() {
  const tr = useT();
  const locale = useDashboardLocale();
  const uxCopy = SCHEDULES_UX_COPY[locale];
  const { scheduleRows: larkRows, scheduleTimeZone, schedulesReady } = useStoreSelector(snapshot => ({
    scheduleRows: [...snapshot.schedules.values()] as ScheduleRow[],
    scheduleTimeZone: snapshot.scheduleTimeZone,
    schedulesReady: snapshot.schedulesReady,
  }));
  const wecom = useWecomSchedules();
  const scheduleRows = useMemo<ScheduleRow[]>(() => [
    ...larkRows,
    ...wecom.bots.flatMap(bot => bot.tasks.map(({ revision, lastRunId, ...task }) => ({
      ...task,
      id: `wecom:${bot.connectionId}:${task.id}`,
      wecom: { connectionId: bot.connectionId, taskId: task.id, timeZone: bot.timeZone, revision, lastRunId },
      botName: `${tr('provider.wecom')} · ${bot.name}`,
      chatDisplayName: bot.groups.find(group => group.chatId === task.chatId)?.name,
    }))),
  ], [larkRows, wecom.bots, tr]);
  const [filters, setFilters] = useState<ScheduleFilters>({
    q: '',
    kind: '',
    enabledOnly: false,
    status: 'all',
    botAppId: '',
    sort: 'next_run',
  });
  const actionsInFlight = useRef(new Set<string>());
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [feedback, setFeedback] = useState<Record<string, ActionFeedback>>({});
  const feedbackTimers = useRef(new Map<string, number>());
  const [formOpen, setFormOpen] = useState(false);
  const [formMode, setFormMode] = useState<'create' | 'edit' | 'clone'>('create');
  const [editing, setEditing] = useState<ScheduleRow | null>(null);
  const [cloning, setCloning] = useState<ScheduleRow | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  // 每次打开表单时递增，强制 ScheduleFormModal 重挂载以重置全部表单状态
  const [formNonce, setFormNonce] = useState(0);
  const formGeneration = useRef(0);
  const wecomCreateRequestId = useRef('');
  const [unconfirmedCreateBot, setUnconfirmedCreateBot] = useState<string>();
  const savesInFlight = useRef(new Set<string | null>());
  const [savingScheduleIds, setSavingScheduleIds] = useState<ReadonlySet<string | null>>(new Set());
  const [bots, setBots] = useState<ScheduleBotOption[]>([]);
  const [nameMapsVersion, setNameMapsVersion] = useState(0);
  const [logSchedule, setLogSchedule] = useState<ScheduleRow | null>(null);
  const logTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const batchInFlightRef = useRef(false);
  const scheduleRowsRef = useRef(scheduleRows);
  scheduleRowsRef.current = scheduleRows;

  useEffect(() => {
    fetch('/api/bots')
      .then(r => r.json())
      .then(b => {
        if (Array.isArray(b?.bots)) setBots(b.bots);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    void loadNameMaps().then(() => setNameMapsVersion(version => version + 1));
  }, []);

  const botFilterOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const bot of bots) {
      map.set(bot.larkAppId, bot.botName || botNameForAppId(bot.larkAppId) || bot.larkAppId);
    }
    for (const bot of wecom.bots) {
      map.set(`wecom:${bot.connectionId}`, `${tr('provider.wecom')} · ${bot.name}`);
    }
    for (const row of scheduleRows) {
      if (row.larkAppId && !map.has(row.larkAppId)) {
        map.set(row.larkAppId, botNameForAppId(row.larkAppId) || row.botName || row.larkAppId);
      }
    }
    return [
      { value: '', label: tr('schedules.allBots') },
      ...[...map.entries()]
        .sort((a, b) => a[1].localeCompare(b[1], 'zh-CN'))
        .map(([value, label]) => ({ value, label })),
    ];
  }, [bots, wecom.bots, scheduleRows, nameMapsVersion, tr]);

  const scheduleLabelResolver = useMemo(() => {
    const extraChats: GroupDisambiguationInput[] = [];
    for (const row of larkRows) {
      if (row.chatId && row.chatDisplayName) {
        extraChats.push({ chatId: row.chatId, name: row.chatDisplayName });
      }
    }
    return buildScheduleLabelResolver(extraChats);
  }, [larkRows, nameMapsVersion]);

  const errorCount = useMemo(
    () => scheduleRows.filter(s => s.lastStatus === 'error').length,
    [scheduleRows],
  );

  const statusOptions = useMemo(() => [
    { value: 'all', label: tr('schedules.statusAll') },
    { value: 'enabled', label: tr('schedules.enabledOnly') },
    { value: 'paused', label: tr('schedules.statusPausedOnly') },
    {
      value: 'error',
      label: errorCount > 0
        ? tr('schedules.statusErrorCount', { count: errorCount })
        : tr('schedules.statusError'),
    },
  ], [errorCount, tr]);

  const sortOptions = useMemo(() => [
    { value: 'next_run', label: tr('schedules.sortNextRun') },
    { value: 'last_run', label: tr('schedules.sortLastRun') },
    { value: 'name', label: tr('schedules.sortName') },
  ], [tr]);

  const rows = useMemo(
    () => filterSchedules(scheduleRows, filters, {
      botName: appId => botNameForAppId(appId) ?? bots.find(b => b.larkAppId === appId)?.botName,
      chatTitle: (chatId, fallback) => chatDisplayTitle({ chatId, chatDisplayName: fallback }),
    }),
    [scheduleRows, filters, bots, nameMapsVersion],
  );

  // Prune selection when tasks disappear from the live store.
  useEffect(() => {
    setSelectedIds(current => {
      if (current.size === 0) return current;
      const liveIds = new Set(scheduleRows.map(selectionKey));
      let changed = false;
      const next = new Set<string>();
      for (const id of current) {
        if (liveIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : current;
    });
  }, [scheduleRows]);

  useEffect(() => () => {
    feedbackTimers.current.forEach(timer => window.clearTimeout(timer));
    feedbackTimers.current.clear();
    formGeneration.current += 1;
  }, []);

  function showFeedback(key: string, nextFeedback: ActionFeedback): void {
    setFeedback(current => ({ ...current, [key]: nextFeedback }));
    const previous = feedbackTimers.current.get(key);
    if (previous) window.clearTimeout(previous);
    const timer = window.setTimeout(() => {
      setFeedback(current => {
        const next = { ...current };
        delete next[key];
        return next;
      });
      feedbackTimers.current.delete(key);
    }, nextFeedback === 'success' ? 1600 : 2200);
    feedbackTimers.current.set(key, timer);
  }

  async function runAction(s: ScheduleRow, op: ScheduleAction): Promise<void> {
    // Claim before a confirmation or render. Starting a different row must
    // not let a second click dispatch this one while its receipt is in flight.
    const key = `${s.id}:${op}`;
    if (actionsInFlight.current.has(key) || (op === 'run' && batchInFlightRef.current)) return;
    actionsInFlight.current.add(key);
    try {
      await submitAction(s, op, key);
    } finally {
      actionsInFlight.current.delete(key);
      setPending(current => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  }

  async function submitAction(s: ScheduleRow, op: ScheduleAction, key: string): Promise<void> {
    let confirmRunId: string | undefined;
    if (s.wecom && op === 'run' && s.lastError === 'wecom_schedule_delivery_uncertain') {
      if (!s.wecom.lastRunId) {
        toast(tr('schedules.wecom.delivery_uncertain'), { kind: 'warning' });
        void wecom.refresh();
        return;
      }
      const accepted = await confirm({
        title: `${tr('schedules.runNow')} · ${s.name}`,
        message: tr('schedules.wecom.delivery_uncertain'),
        confirmLabel: tr('schedules.runNow'),
        cancelLabel: tr('schedules.form.cancel'),
        danger: true,
      });
      if (!accepted) return;
      // A later uncertain run needs a new confirmation, even if the page
      // refreshed while the dialog was open.
      confirmRunId = s.wecom.lastRunId;
    }
    const startedAt = performance.now();
    let nextFeedback: ActionFeedback = 'success';
    setPending(current => new Set(current).add(key));
    try {
      const r = await changeSchedule(s, op, confirmRunId);
      const receipt = await readScheduleMutationReceipt(r);
      if (receipt.kind === 'rejected') {
        nextFeedback = 'error';
        if (s.wecom) toast(wecomScheduleError(receipt.error), { kind: 'error' });
      }
      if (receipt.kind === 'unconfirmed') {
        nextFeedback = 'unconfirmed';
        toast(tr('schedules.mutationUnconfirmed'), { kind: 'warning' });
      }
    } catch {
      nextFeedback = 'unconfirmed';
      toast(tr('schedules.mutationUnconfirmed'), { kind: 'warning' });
    } finally {
      if (s.wecom) void wecom.refresh();
      if (op === 'run') {
        const remaining = RUN_ACTION_MIN_PENDING_MS - (performance.now() - startedAt);
        if (remaining > 0) await delay(remaining);
      }
      showFeedback(key, nextFeedback);
    }
  }

  const toggleRowSelect = useCallback((id: string, checked: boolean): void => {
    setSelectedIds(current => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const visibleSelectionKeys = useMemo(() => rows.map(selectionKey), [rows]);
  const selectionPartition = useMemo(
    () => partitionSelectedSchedules(selectedIds, visibleSelectionKeys),
    [selectedIds, visibleSelectionKeys],
  );
  const visibleSelectedCount = selectionPartition.visibleSelectedCount;
  const hiddenSelectedCount = selectionPartition.hiddenSelectedCount;
  const allVisibleSelected = rows.length > 0 && visibleSelectedCount === rows.length;
  const selectedRows = useMemo(
    () => scheduleRows.filter(s => selectedIds.has(selectionKey(s))),
    [scheduleRows, selectedIds],
  );
  const selectedRunnablePartition = useMemo(
    () => filterBatchRunnableSchedules(selectedRows),
    [selectedRows],
  );
  const selectedRunnableCount = selectedRunnablePartition.runnable.length;
  const selectedPausedCount = selectedRows.filter(s => !s.enabled && !wecomOnceFinished(s)).length;
  const selectedEnabledCount = selectedRows.filter(s => Boolean(s.enabled)).length;

  function toggleSelectAllVisible(): void {
    setSelectedIds(current => {
      const next = new Set(current);
      if (allVisibleSelected) {
        for (const r of rows) next.delete(selectionKey(r));
      } else {
        for (const r of rows) next.add(selectionKey(r));
      }
      return next;
    });
  }

  function keepOnlyVisibleSelected(): void {
    setSelectedIds(current => new Set(partitionSelectedSchedules(current, visibleSelectionKeys).visibleSelectedIds));
  }

  async function handleBatchAction(op: 'run' | 'resume' | 'pause' | 'delete'): Promise<void> {
    // State rendering is asynchronous; claim synchronously before any confirmation
    // await so a second activation cannot queue another batch with the same rows.
    if (batchInFlightRef.current) return;
    let targets: ScheduleRow[];
    let skippedRunCount = 0;
    if (op === 'run') {
      const { runnable, skipped } = filterBatchRunnableSchedules(selectedRows);
      // Don't silently drop part of the user's batch or repeat a manual run.
      if (runnable.some(s => actionsInFlight.current.has(`${s.id}:run`))) return;
      targets = runnable;
      skippedRunCount = skipped.length;
    } else if (op === 'resume') {
      targets = selectedRows.filter(s => !s.enabled && !wecomOnceFinished(s));
    } else if (op === 'pause') {
      targets = selectedRows.filter(s => Boolean(s.enabled));
    } else {
      targets = selectedRows;
    }
    if (targets.length === 0) return;

    batchInFlightRef.current = true;
    setBatchBusy(true);
    let attempted = false;
    try {
      if (op === 'run') {
        const visibleKeySet = new Set(visibleSelectionKeys);
        const hiddenTargetCount = targets.filter(s => !visibleKeySet.has(selectionKey(s))).length;
        const ok = await confirm({
          title: uxCopy.batchRunTitle,
          message: uxCopy.batchRunConfirm(targets.length, skippedRunCount, hiddenTargetCount),
          confirmLabel: uxCopy.batchRunConfirmLabel,
          cancelLabel: tr('schedules.form.cancel'),
        });
        if (!ok) return;

        // The confirmation can span a natural fire, settlement, or a WeCom edit.
        // Re-read every target and repeat the safety filter before the first request.
        // A changed WeCom revision needs an explicit re-selection; do not silently
        // run the replacement definition. An unchanged key still picks up the newest
        // expectedRevision / expectedLastRunId for the gateway's stale-run checks.
        targets = targets.flatMap(target => {
          const latest = refreshBatchRunTarget(target, scheduleRowsRef.current);
          return latest ? [latest] : [];
        });
        if (targets.length === 0) return;
      } else if (op === 'delete') {
        const ok = await confirm({
          title: tr('schedules.batch.deleteTitle'),
          message: tr('schedules.batch.deleteConfirm', { count: targets.length }),
          danger: true,
          confirmLabel: tr('schedules.batch.delete'),
        });
        if (!ok) return;
      }

      const executeOne = async (s: ScheduleRow) => {
        let target = s;
        if (op === 'run') {
          // A concurrency worker can wait behind earlier slow requests. Recheck at
          // its actual start, not only at the beginning of the whole batch.
          const latest = refreshBatchRunTarget(s, scheduleRowsRef.current);
          if (!latest) return { id: selectionKey(s), kind: 'skipped' as const };
          target = latest;
        }
        try {
          const response = await changeSchedule(target, op);
          const receipt = await readScheduleMutationReceipt(response);
          return { id: selectionKey(target), kind: receipt.kind };
        } catch {
          return { id: selectionKey(target), kind: 'unconfirmed' as const };
        }
      };
      attempted = true;
      const settled = op === 'run'
        ? await runWithConcurrency(targets, BATCH_RUN_CONCURRENCY, executeOne)
        : await Promise.all(targets.map(executeOne));
      // A worker skipped by the latest-state guard never produced a mutation
      // receipt and must not be counted as either success or failure.
      const summary = summarizeBatchOutcome(settled.flatMap(r => r.kind === 'skipped' ? [] : [r]));
      if (summary.rejected === 0 && summary.unconfirmed === 0) {
        toast(tr('schedules.batch.doneAll', { count: summary.confirmed }), { kind: 'success' });
        setSelectedIds(new Set());
      } else {
        toast(tr('schedules.batch.donePartial', {
          confirmed: summary.confirmed,
          failed: summary.rejected + summary.unconfirmed,
        }), { kind: summary.confirmed > 0 ? 'warning' : 'error' });
        if (summary.unconfirmed > 0) {
          toast(tr('schedules.mutationUnconfirmed'), { kind: 'warning' });
        }
        // Only definite rejections stay selected for one-click retry. An
        // unconfirmed Lark run may already have executed and settled; keeping it
        // selected would let the next batch mint a fresh run after a lost reply.
        // Worker-side skips are likewise resolved against the latest live row.
        const resolvedIds = new Set(settled.filter(r => r.kind !== 'rejected').map(r => r.id));
        setSelectedIds(current => {
          const next = new Set(current);
          for (const id of resolvedIds) next.delete(id);
          return next;
        });
      }
    } finally {
      if (attempted && targets.some(s => s.wecom)) void wecom.refresh();
      batchInFlightRef.current = false;
      setBatchBusy(false);
    }
  }

  const openForm = useCallback((mode: 'create' | 'edit' | 'clone', row: ScheduleRow | null): void => {
    wecomCreateRequestId.current = '';
    setUnconfirmedCreateBot(undefined);
    setFormMode(mode);
    setEditing(mode === 'edit' ? row : null);
    setCloning(mode === 'clone' ? row : null);
    setFormError(null);
    setFormNonce(++formGeneration.current);
    setFormOpen(true);
  }, []);

  const openCreate = useCallback((): void => {
    openForm('create', null);
  }, [openForm]);

  const openEdit = useCallback((s: ScheduleRow): void => {
    openForm('edit', s);
  }, [openForm]);

  const openClone = useCallback((s: ScheduleRow): void => {
    openForm('clone', s);
  }, [openForm]);

  function closeForm(): void {
    formGeneration.current += 1;
    setFormOpen(false);
  }

  const openLogs = useCallback((s: ScheduleRow, trigger: HTMLButtonElement): void => {
    logTriggerRef.current = trigger;
    setLogSchedule(s);
  }, []);

  const runActionRef = useRef(runAction);
  runActionRef.current = runAction;
  const handleRowAction = useCallback((row: ScheduleRow, op: ScheduleAction): void => {
    void runActionRef.current(row, op);
  }, []);

  const handleDeleteRef = useRef(handleDelete);
  handleDeleteRef.current = handleDelete;
  const handleRowDelete = useCallback((row: ScheduleRow): void => {
    void handleDeleteRef.current(row);
  }, []);

  async function handleDelete(s: ScheduleRow): Promise<void> {
    const ok = await confirm({
      title: tr('schedules.delete'),
      message: tr('schedules.deleteConfirm'),
      danger: true,
      confirmLabel: tr('schedules.delete'),
    });
    if (!ok) return;
    try {
      const r = await changeSchedule(s, 'delete');
      const receipt = await readScheduleMutationReceipt(r);
      if (receipt.kind === 'rejected') {
        toast(tr('schedules.deleteFailed'), { kind: 'error' });
        return;
      }
      if (receipt.kind === 'unconfirmed') {
        toast(tr('schedules.mutationUnconfirmed'), { kind: 'warning' });
        return;
      }
      toast(tr('schedules.deleteDone'), { kind: 'success' });
    } catch {
      toast(tr('schedules.mutationUnconfirmed'), { kind: 'warning' });
    } finally {
      if (s.wecom) void wecom.refresh();
    }
  }

  const activeSaveKey = formMode === 'edit' && editing
    ? editing.id
    : formMode === 'clone' && cloning
      ? `clone:${cloning.id}`
      : null;

  async function handleSubmit(data: ScheduleFormData | WecomScheduleDefinition): Promise<void> {
    if (!('connectionId' in data) && !schedulesReady) return;
    const generation = formGeneration.current;
    const isEditSubmit = formMode === 'edit' && editing !== null;
    const isCloneSubmit = formMode === 'clone';
    const createBot = !isEditSubmit && 'connectionId' in data ? data.connectionId : undefined;
    // Gateways deduplicate per connection. After a lost reply, the same draft
    // cannot be submitted to a different bot (including a Lark bot).
    if (unconfirmedCreateBot && createBot !== unconfirmedCreateBot) return;
    const responseVersion = isEditSubmit ? store.scheduleVersion(editing.id) : 0;
    const saveKey = activeSaveKey;
    if (!formOpen || savesInFlight.current.has(saveKey)) return;
    savesInFlight.current.add(saveKey);
    setSavingScheduleIds(new Set(savesInFlight.current));
    setFormError(null);

    function submitSchedule(): Promise<Response> {
      if ('connectionId' in data) {
        const { connectionId, ...fields } = data;
        if (!isEditSubmit) {
          // One key per create or clone draft. An edit after a lost reply must
          // let the gateway detect a conflict instead of issuing a second key.
          wecomCreateRequestId.current ||= Array.from(crypto.getRandomValues(new Uint8Array(16)),
            byte => byte.toString(16).padStart(2, '0')).join('');
          return postWecomSchedule(connectionId, {
            action: 'create', createRequestId: wecomCreateRequestId.current, ...fields,
          });
        }
        if (editing.wecom?.connectionId !== connectionId) throw new Error('wecom_schedule_connection_not_found');
        return postWecomSchedule(connectionId, {
          action: 'update', id: editing.wecom.taskId, expectedRevision: editing.wecom.revision, ...fields,
        });
      }
      const url = isEditSubmit ? `/api/schedules/${encodeURIComponent(editing.id)}` : '/api/schedules';
      const method = isEditSubmit ? 'PATCH' : 'POST';
      // The owning bot remains immutable after creation. Target groups are
      // editable and are always submitted as an array, including single-group
      // tasks, so the server can preserve one consistent update path.
      const payload = isEditSubmit
        ? {
            name: data.name,
            schedule: data.schedule,
            prompt: data.prompt,
            silent: data.silent,
            resultDelivery: data.resultDelivery,
            ...(data.preconditionEnabled !== undefined
              ? { preconditionEnabled: data.preconditionEnabled }
              : {}),
            ...(data.preconditionScript !== undefined
              ? { preconditionScript: data.preconditionScript }
              : {}),
            ...(data.preconditionFilePath !== undefined
              ? { preconditionFilePath: data.preconditionFilePath }
              : {}),
            ...(data.updateExecutionPosition ? {
              executionPosition: data.executionPosition,
              // A dedicated task topic owns its root lazily at first fire;
              // sending the form's retained root would be 400 and could only
              // adopt a foreign topic into the task.
              ...(data.executionPosition === 'task' ? {} : { rootMessageId: data.rootMessageId }),
              topicTitle: data.topicTitle,
              chatIds: data.chatIds,
            } : {}),
            // Always submitted, including empty: on the update path an empty
            // string is how the form clears an override back to the bot's.
            calendar: data.calendar || null,
            calendarDayType: data.calendar ? data.calendarDayType : null,
            model: data.model,
            reasoningEffort: data.reasoningEffort,
          }
        : {
            name: data.name,
            schedule: data.schedule,
            prompt: data.prompt,
            silent: data.silent,
            resultDelivery: data.resultDelivery,
            ...(data.preconditionEnabled !== undefined
              ? { preconditionEnabled: data.preconditionEnabled }
              : {}),
            ...(data.preconditionScript !== undefined
              ? { preconditionScript: data.preconditionScript }
              : {}),
            ...(data.preconditionFilePath !== undefined
              ? { preconditionFilePath: data.preconditionFilePath }
              : {}),
            executionPosition: data.executionPosition,
            ...(data.executionPosition === 'task' ? {} : { rootMessageId: data.rootMessageId }),
            topicTitle: data.topicTitle,
            chatIds: data.chatIds,
            larkAppId: data.larkAppId,
            ...(data.workingDir ? { workingDir: data.workingDir } : {}),
            ...(data.followActive ? { followActive: true } : {}),
            calendar: data.calendar || null,
            calendarDayType: data.calendar ? data.calendarDayType : null,
            model: data.model,
            reasoningEffort: data.reasoningEffort,
          };
      return fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    }

    function showUnconfirmed(): void {
      if (generation !== formGeneration.current) {
        toast(tr('schedules.mutationUnconfirmed'), { kind: 'warning' });
        return;
      }
      if (createBot) setUnconfirmedCreateBot(createBot);
      setFormError(tr(createBot ? 'schedules.wecom.createUnconfirmed' : 'schedules.form.saveUnconfirmed'));
    }

    try {
      const r = await submitSchedule();
      const receipt = await readScheduleMutationReceipt(r, Boolean(createBot));
      // 代际守卫只阻止旧回执写入「当前」表单（关闭后重开的新草稿）；
      // 请求并未被取消，旧操作自身的全局结果反馈仍要发出——用户取消的只是表单。
      const isCurrentGeneration = generation === formGeneration.current;
      if (receipt.kind === 'unconfirmed') {
        showUnconfirmed();
        return;
      }
      if (receipt.kind === 'rejected') {
        const error = createBot && receipt.error === 'wecom_schedule_stale'
          ? tr('schedules.wecom.createStale')
          : 'connectionId' in data ? wecomScheduleError(receipt.error) : receipt.error;
        const formMessage = error === 'too_many_target_chats'
          ? tr('schedules.form.errTooManyChats', { limit: MAX_SCHEDULE_TARGET_CHATS })
          : error === 'multiple_chats_task_unsupported'
            ? tr('schedulePos.webTaskMultiChatUnsupported')
            : scheduleWorkingDirErrorText(error, tr) ?? error;
        if (isCurrentGeneration) {
          setFormError(formMessage);
        } else {
          toast(formMessage, { kind: 'error' });
        }
        return;
      }
      // Install the server's composed row before reopening the editor. In
      // particular, definition edits invalidate consent and change its taskKey;
      // keeping the pre-save row would strand the next panel in a stale state.
      if (receipt.task) {
        if ('connectionId' in data) wecom.applySave(data.connectionId, receipt.task, editing?.wecom);
        else store.upsertSchedule(receipt.task, responseVersion);
      }
      if (isCurrentGeneration) closeForm();
      toast(
        isEditSubmit
          ? tr('schedules.saved')
          : isCloneSubmit
            ? tr('schedules.cloneDone')
            : tr('schedules.createDone'),
        { kind: 'success' },
      );
    } catch {
      showUnconfirmed();
    } finally {
      if ('connectionId' in data) void wecom.refresh();
      savesInFlight.current.delete(saveKey);
      setSavingScheduleIds(new Set(savesInFlight.current));
    }
  }

  const activeBotLabel = botFilterOptions.find(opt => opt.value === (filters.botAppId ?? ''))?.label
    ?? tr('schedules.allBots');
  const activeStatusLabel = statusOptions.find(opt => opt.value === (filters.status ?? 'all'))?.label
    ?? tr('schedules.statusAll');
  const activeSortLabel = sortOptions.find(opt => opt.value === (filters.sort ?? 'next_run'))?.label
    ?? tr('schedules.sortNextRun');
  const hasActiveFilters = Boolean(
    filters.q.trim() || filters.kind || filters.botAppId || (filters.status && filters.status !== 'all'),
  );

  return (
    <section className="page schedules-page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">{tr('nav.schedules')}</p>
          <h1>{tr('schedules.title')}</h1>
        </div>
        <CreateActionButton data-action="create-schedule" onClick={openCreate} disabled={!wecom.bots.length && (!schedulesReady || bots.length === 0)}>{tr('schedules.create')}</CreateActionButton>
      </div>
      <form id="sched-filters" className="filters dashboard-toolbar" onSubmit={e => e.preventDefault()}>
        <input
          type="search"
          name="q"
          placeholder={tr('schedules.search')}
          value={filters.q}
          onChange={event => {
            const q = event.currentTarget.value;
            setFilters(f => ({ ...f, q }));
          }}
        />
        <DropdownMenu
          id="sched-bot-menu"
          className="dashboard-toolbar-menu"
          ariaLabel={tr('schedules.allBots')}
          label={activeBotLabel}
          value={filters.botAppId ?? ''}
          searchable
          options={botFilterOptions}
          onChange={botAppId => setFilters(f => ({ ...f, botAppId }))}
        />
        <DropdownMenu
          id="sched-kind-menu"
          className="dashboard-toolbar-menu"
          ariaLabel={tr('schedules.anyKind')}
          label={filters.kind || tr('schedules.anyKind')}
          value={filters.kind}
          options={[
            { value: '', label: tr('schedules.anyKind') },
            { value: 'cron', label: 'cron' },
            { value: 'interval', label: 'interval' },
            { value: 'once', label: 'once' },
          ]}
          onChange={kind => setFilters(f => ({ ...f, kind }))}
        />
        <DropdownMenu
          id="sched-status-menu"
          className="dashboard-toolbar-menu"
          ariaLabel={tr('schedules.statusAll')}
          label={activeStatusLabel}
          value={filters.status ?? 'all'}
          options={statusOptions}
          onChange={nextStatus => {
            const status = nextStatus as ScheduleStatusFilter;
            setFilters(f => ({ ...f, status, enabledOnly: status === 'enabled' }));
          }}
        />
        <DropdownMenu
          id="sched-sort-menu"
          className="dashboard-toolbar-menu"
          ariaLabel={tr('schedules.sortLabel')}
          label={activeSortLabel}
          value={filters.sort ?? 'next_run'}
          options={sortOptions}
          onChange={nextSort => setFilters(f => ({ ...f, sort: nextSort as ScheduleSortKey }))}
        />
        {hasActiveFilters ? (
          <button
            type="button"
            className="schedules-filter-reset"
            onClick={() => setFilters(f => ({ ...f, q: '', kind: '', enabledOnly: false, status: 'all', botAppId: '' }))}
          >
            {tr('schedules.resetFilters')}
          </button>
        ) : null}
        <span className="schedules-toolbar-spacer" aria-hidden="true" />
        <button
          type="button"
          className="schedules-filter-reset"
          data-action="select-all-visible"
          disabled={rows.length === 0 || batchBusy}
          aria-pressed={allVisibleSelected}
          onClick={toggleSelectAllVisible}
        >
          {allVisibleSelected ? uxCopy.unselectVisible : uxCopy.selectVisible}
        </button>
        <span className="schedules-toolbar-count">{rows.length}/{scheduleRows.length}</span>
      </form>
      <section className="overview-block schedules-list-section">
        {wecom.unavailable && (
          <p role="status" className="schedule-form-notice is-warning">
            {tr('schedules.wecom.partial')}{' '}
            <button type="button" className="schedule-action-button" onClick={() => void wecom.refresh()}>{tr('schedules.form.chatReload')}</button>
          </p>
        )}
        {selectedIds.size > 0 ? (
          <div className="schedules-batch-bar" role="region" aria-label={tr('schedules.batch.barLabel')}>
            <div style={{ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
              <label className="schedules-batch-select-all">
                <input
                  type="checkbox"
                  checked={allVisibleSelected}
                  disabled={batchBusy}
                  onChange={toggleSelectAllVisible}
                />
                <span>{tr('schedules.batch.selectedCount', { count: selectedIds.size })}</span>
              </label>
              {hiddenSelectedCount > 0 ? (
                <span
                  className="schedules-batch-hidden-notice"
                  data-batch-hidden-warning=""
                  role="status"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    fontSize: '12px',
                    color: 'var(--warn, var(--danger))',
                  }}
                >
                  <span>{uxCopy.hiddenSelectedNotice(hiddenSelectedCount)}</span>
                  <button
                    type="button"
                    className="schedule-action-button"
                    data-batch-op="keep-visible"
                    disabled={batchBusy}
                    onClick={keepOnlyVisibleSelected}
                    style={{ padding: '2px 8px', fontSize: '12px' }}
                  >
                    {uxCopy.keepVisibleOnly(visibleSelectedCount)}
                  </button>
                </span>
              ) : null}
            </div>
            <div className="schedules-batch-actions">
              <button
                type="button"
                className="schedule-action-button"
                data-batch-op="run"
                disabled={batchBusy || selectedRunnableCount === 0
                  || selectedRunnablePartition.runnable.some(s => pending.has(`${s.id}:run`))}
                onClick={() => void handleBatchAction('run')}
              >
                {uxCopy.batchRun(selectedRunnableCount)}
              </button>
              <button
                type="button"
                className="schedule-action-button"
                data-batch-op="resume"
                disabled={batchBusy || selectedPausedCount === 0}
                onClick={() => void handleBatchAction('resume')}
              >
                {tr('schedules.batch.resume', { count: selectedPausedCount })}
              </button>
              <button
                type="button"
                className="schedule-action-button"
                data-batch-op="pause"
                disabled={batchBusy || selectedEnabledCount === 0}
                onClick={() => void handleBatchAction('pause')}
              >
                {tr('schedules.batch.pause', { count: selectedEnabledCount })}
              </button>
              <button
                type="button"
                className="schedule-action-button schedule-batch-delete-button"
                data-batch-op="delete"
                disabled={batchBusy}
                onClick={() => void handleBatchAction('delete')}
              >
                {tr('schedules.batch.delete')}
              </button>
              <button
                type="button"
                className="schedule-action-button"
                disabled={batchBusy}
                onClick={() => setSelectedIds(new Set())}
              >
                {tr('schedules.batch.clear')}
              </button>
            </div>
          </div>
        ) : null}
        <div className="schedules-list-wrap">
          {(!schedulesReady && !wecom.bots.length) || (wecom.loading && !scheduleRows.length) ? (
            <div id="schedules-tbody" className="empty schedules-list-empty" role="status">{tr('common.loading')}</div>
          ) : rows.length === 0 ? (
            <div id="schedules-tbody" className="empty schedules-list-empty">{tr('schedules.empty')}</div>
          ) : (
            <OverviewList id="schedules-tbody" className="schedules-list">
              {rows.map(s => {
                const toggleOp: ScheduleAction = s.enabled ? 'pause' : 'resume';
                const runKey = `${s.id}:run`;
                const toggleKey = `${s.id}:${toggleOp}`;
                return (
                  <ScheduleRowCard
                    key={s.id}
                    schedule={s}
                    scheduleTimeZone={s.wecom?.timeZone ?? scheduleTimeZone}
                    resolveLabel={scheduleLabelResolver}
                    runPending={pending.has(runKey)}
                    togglePending={pending.has(toggleKey)}
                    runFeedback={feedback[runKey] ?? null}
                    toggleFeedback={feedback[toggleKey] ?? null}
                    selected={selectedIds.has(selectionKey(s))}
                    batchBusy={batchBusy}
                    tr={tr}
                    onToggleSelect={toggleRowSelect}
                    onAction={handleRowAction}
                    onOpenLogs={openLogs}
                    onClone={openClone}
                    onEdit={openEdit}
                    onDelete={handleRowDelete}
                  />
                );
              })}
            </OverviewList>
          )}
        </div>
      </section>
      <ScheduleRunLogDialog
        open={logSchedule !== null}
        schedule={logSchedule}
        scheduleTimeZone={logSchedule?.wecom?.timeZone ?? scheduleTimeZone}
        tr={tr}
        returnFocusRef={logTriggerRef}
        onClose={() => setLogSchedule(null)}
      />
      <ScheduleFormModal
        key={`${formMode}-${editing?.id ?? cloning?.id ?? 'new'}-${formNonce}`}
        open={formOpen}
        mode={formMode}
        editing={editing}
        cloning={cloning}
        saving={savingScheduleIds.has(activeSaveKey)}
        botLocked={Boolean(unconfirmedCreateBot)}
        error={formError}
        bots={schedulesReady ? bots : []}
        wecomBots={wecom.bots}
        onReloadWecom={() => void wecom.refresh()}
        scheduleTimeZone={scheduleTimeZone}
        tr={tr}
        onClose={closeForm}
        onSubmit={data => void handleSubmit(data)}
      />
    </section>
  );
}

function actionLabel(
  op: ScheduleAction,
  label: string,
  pending: boolean,
  feedback: ActionFeedback | null,
  tr: ReturnType<typeof useT>,
): string {
  if (pending) return op === 'run' ? tr('schedules.running') : tr('schedules.saving');
  if (feedback === 'success') return op === 'run' ? tr('schedules.runDone') : tr('schedules.saved');
  if (feedback === 'error') return tr('schedules.failed');
  if (feedback === 'unconfirmed') return tr('schedules.unconfirmed');
  return label;
}

function ActionButton(props: {
  op: ScheduleAction;
  label: string;
  successLabel?: string;
  pending: boolean;
  disabled?: boolean;
  feedback: ActionFeedback | null;
  onClick: () => void;
}) {
  const tr = useT();
  const feedbackClass = props.feedback ? ` is-${props.feedback}` : '';
  return (
    <button
      type="button"
      className={`schedule-action-button${props.pending ? ' is-pending' : ''}${feedbackClass}`}
      data-op={props.op}
      disabled={props.pending || props.disabled}
      onClick={props.onClick}
    >
      <span className="schedule-action-label">{props.successLabel && !props.pending && props.feedback === 'success'
        ? props.successLabel
        : actionLabel(props.op, props.label, props.pending, props.feedback, tr)}</span>
    </button>
  );
}

function ScheduleEnabledSwitch(props: {
  checked: boolean;
  pending: boolean;
  feedback: ActionFeedback | null;
  tr: ReturnType<typeof useT>;
  onClick: () => void;
}) {
  const label = props.feedback === 'error'
    ? props.tr('schedules.failed')
    : props.feedback === 'unconfirmed'
      ? props.tr('schedules.unconfirmed')
    : props.checked
      ? props.tr('schedules.enabled')
      : props.tr('schedules.paused');
  return (
    <button
      type="button"
      className={`schedule-enabled-switch${props.checked ? ' is-on' : ''}${props.pending ? ' is-pending' : ''}${props.feedback ? ` is-${props.feedback}` : ''}`}
      aria-pressed={props.checked}
      disabled={props.pending}
      onClick={props.onClick}
    >
      <span className="schedule-enabled-switch-label">{label}</span>
      <span className="schedule-enabled-switch-track" aria-hidden="true">
        <span />
      </span>
    </button>
  );
}

export function renderSchedulesPage(root: HTMLElement): PageDisposer {
  return mountReactPage(root, <SchedulesPage />);
}

interface ScheduleFormData {
  name: string;
  schedule: string;
  prompt: string;
  /** Changed definition controls only. Script null explicitly removes it. */
  preconditionEnabled?: boolean;
  preconditionScript?: string | null;
  preconditionFilePath?: string;
  silent: boolean;
  resultDelivery?: ScheduleResultDelivery | null;
  executionPosition: 'top-level' | 'topic' | 'new-topic' | 'task';
  rootMessageId: string;
  topicTitle: string;
  updateExecutionPosition: boolean;
  chatIds: string[];
  larkAppId: string;
  /** Per-task model / effort. `''` means "use the bot's configuration". */
  model: string;
  calendar: string;
  calendarDayType: 'workday' | 'restday';
  reasoningEffort: string;
  /** Clone-only: source custom working dir / dynamic-topic follow carried
   *  through the existing create DTO when the clone keeps bot/position. */
  workingDir?: string;
  followActive?: boolean;
}

const VISUAL_BUILDER_WEEKDAYS: ReadonlyArray<{ value: number; key: string }> = [
  { value: 1, key: 'schedules.builder.mon' },
  { value: 2, key: 'schedules.builder.tue' },
  { value: 3, key: 'schedules.builder.wed' },
  { value: 4, key: 'schedules.builder.thu' },
  { value: 5, key: 'schedules.builder.fri' },
  { value: 6, key: 'schedules.builder.sat' },
  { value: 0, key: 'schedules.builder.sun' },
];

function ScheduleVisualBuilder(props: {
  state: ScheduleBuilderState;
  tr: ReturnType<typeof useT>;
  onChange(next: ScheduleBuilderState): void;
}) {
  const { state, tr, onChange } = props;
  const modes: ReadonlyArray<{ value: ScheduleBuilderMode; label: string }> = [
    { value: 'daily', label: tr('schedules.builder.modeDaily') },
    { value: 'weekdays', label: tr('schedules.builder.modeWeekdays') },
    { value: 'weekly', label: tr('schedules.builder.modeWeekly') },
    { value: 'interval', label: tr('schedules.builder.modeInterval') },
    { value: 'once', label: tr('schedules.builder.modeOnce') },
  ];

  function toggleWeekday(day: number): void {
    const exists = state.weekdays.includes(day);
    const nextDays = exists
      ? state.weekdays.filter(d => d !== day)
      : [...state.weekdays, day];
    if (nextDays.length === 0) return;
    onChange({ ...state, weekdays: nextDays });
  }

  return (
    <div className="schedule-visual-builder" data-testid="schedule-visual-builder">
      <div className="schedule-builder-modes" role="tablist" aria-label={tr('schedules.builder.title')}>
        {modes.map(m => (
          <button
            key={m.value}
            type="button"
            role="tab"
            aria-selected={state.mode === m.value}
            className={`schedule-builder-mode-btn${state.mode === m.value ? ' is-active' : ''}`}
            onClick={() => onChange({ ...state, mode: m.value })}
          >
            {m.label}
          </button>
        ))}
      </div>
      <div className="schedule-builder-controls">
        {(state.mode === 'daily' || state.mode === 'weekdays' || state.mode === 'weekly') ? (
          <label className="schedule-builder-control">
            <span>{tr('schedules.builder.time')}</span>
            <input
              type="time"
              value={state.time}
              onChange={e => onChange({ ...state, time: e.target.value || '09:00' })}
            />
          </label>
        ) : null}
        {state.mode === 'weekly' ? (
          <div className="schedule-builder-weekdays" role="group" aria-label={tr('schedules.builder.weekdays')}>
            {VISUAL_BUILDER_WEEKDAYS.map(day => {
              const active = state.weekdays.includes(day.value);
              return (
                <button
                  key={day.value}
                  type="button"
                  aria-pressed={active}
                  className={`schedule-builder-day-btn${active ? ' is-active' : ''}`}
                  onClick={() => toggleWeekday(day.value)}
                >
                  {tr(day.key)}
                </button>
              );
            })}
          </div>
        ) : null}
        {state.mode === 'interval' ? (
          <div className="schedule-builder-interval">
            <span>{tr('schedules.builder.every')}</span>
            <input
              type="number"
              min={1}
              max={999}
              value={state.intervalValue}
              aria-label={tr('schedules.builder.intervalValue')}
              onChange={e => {
                const parsed = Number.parseInt(e.target.value, 10);
                onChange({ ...state, intervalValue: Number.isFinite(parsed) && parsed > 0 ? parsed : 1 });
              }}
            />
            <select
              value={state.intervalUnit}
              aria-label={tr('schedules.builder.intervalUnit')}
              onChange={e => onChange({ ...state, intervalUnit: e.target.value as 'm' | 'h' | 'd' })}
            >
              <option value="m">{tr('schedules.builder.unitMinute')}</option>
              <option value="h">{tr('schedules.builder.unitHour')}</option>
              <option value="d">{tr('schedules.builder.unitDay')}</option>
            </select>
          </div>
        ) : null}
        {state.mode === 'once' ? (
          <label className="schedule-builder-control">
            <span>{tr('schedules.builder.onceAt')}</span>
            <input
              type="datetime-local"
              value={state.onceDateTime}
              onChange={e => onChange({ ...state, onceDateTime: e.target.value })}
            />
          </label>
        ) : null}
      </div>
    </div>
  );
}

export function ScheduleFormModal(props: {
  open: boolean;
  mode?: 'create' | 'edit' | 'clone';
  editing: ScheduleRow | null;
  cloning?: ScheduleRow | null;
  saving?: boolean;
  botLocked?: boolean;
  error: string | null;
  bots: ScheduleBotOption[];
  wecomBots?: WecomScheduleBot[];
  onReloadWecom?(): void;
  scheduleTimeZone?: string;
  tr: ReturnType<typeof useT>;
  onClose(): void;
  onSubmit(data: ScheduleFormData | WecomScheduleDefinition): void;
}) {
  const { editing, cloning, tr, bots, open, wecomBots = [] } = props;
  const effectiveMode: 'create' | 'edit' | 'clone' = props.mode
    ?? (cloning ? 'clone' : editing ? 'edit' : 'create');
  const isEdit = effectiveMode === 'edit';
  const isClone = effectiveMode === 'clone';
  const source = isEdit ? editing : isClone ? (cloning ?? editing) : null;
  const authorizationPending = useSchedulePersonalRunAuthorizationPending(isEdit ? editing : null);

  const scheduleInputId = useId();
  const scheduleDescriptionId = `${scheduleInputId}-description`;
  const locale = useDashboardLocale();
  const chatPickerRef = useRef<HTMLDivElement | null>(null);
  const chatPickerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const chatSearchRef = useRef<HTMLInputElement | null>(null);
  const preconditionHelpReturnFocusRef = useRef<HTMLButtonElement | null>(null);
  const [preconditionHelpSource, setPreconditionHelpSource] = useState<PreconditionHelpSource | null>(null);

  const clonedFromLocal = isClone && source?.deliver === 'local';
  const localDelivery = isEdit && source?.deliver === 'local';
  const clonedOnceExpired = isClone && isOnceScheduleExpired(source);

  const initialName = isClone
    ? cloneScheduleName(source?.name, locale)
    : (source?.name ?? '');
  const initialSchedule = source?.schedule ?? '';
  const initialPrompt = source?.prompt ?? '';

  const rawInitialPrecondition = schedulePreconditionEditorInitialState(source);
  const preconditionUnreadableOnClone = isClone
    && rawInitialPrecondition.hasExisting
    && rawInitialPrecondition.mode === 'keep';
  const hasExistingPrecondition = isEdit ? rawInitialPrecondition.hasExisting : false;
  const initialPreconditionEnabled = preconditionUnreadableOnClone
    ? false
    : rawInitialPrecondition.enabled;
  const initialPreconditionMode: PreconditionEditMode = preconditionUnreadableOnClone
    ? 'inline'
    : rawInitialPrecondition.mode;
  const initialPreconditionScript = preconditionUnreadableOnClone ? '' : rawInitialPrecondition.script;
  const initialPreconditionFilePath = preconditionUnreadableOnClone ? '' : rawInitialPrecondition.filePath;

  const [name, setName] = useState(initialName);
  const [schedule, setSchedule] = useState(initialSchedule);
  const [prompt, setPrompt] = useState(initialPrompt);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [builderOpen, setBuilderOpen] = useState(false);
  const [builderState, setBuilderState] = useState<ScheduleBuilderState>(
    () => parseExpressionToVisual(initialSchedule) ?? defaultScheduleBuilderState(),
  );
  const [preconditionEnabled, setPreconditionEnabled] = useState(initialPreconditionEnabled);
  const [preconditionMode, setPreconditionMode] = useState<PreconditionEditMode>(initialPreconditionMode);
  const [preconditionScript, setPreconditionScript] = useState(initialPreconditionScript);
  const [preconditionFilePath, setPreconditionFilePath] = useState(initialPreconditionFilePath);
  const [preconditionError, setPreconditionError] = useState<SchedulePreconditionFormError | null>(null);
  const [preconditionTestPending, setPreconditionTestPending] = useState(false);
  const [preconditionTestResult, setPreconditionTestResult] = useState<SchedulePreconditionTestResult | null>(null);
  const preconditionTestRunningRef = useRef(false);
  const preconditionTestRevisionRef = useRef(0);
  const [silent, setSilent] = useState(source?.silent === true);
  const initialDeliveryTarget = source?.resultDelivery?.users.length
    ? source.resultDelivery.chats.length ? 'mixed' : 'user'
    : 'group';
  const [deliveryTarget, setDeliveryTarget] = useState<'group' | 'user' | 'mixed'>(initialDeliveryTarget);
  const personalDelivery = deliveryTarget === 'user';
  const groupDelivery = !localDelivery && deliveryTarget === 'group';
  const [resultUsers, setResultUsers] = useState<string>((source?.resultDelivery?.users ?? []).join(', '));
  // CLI-created chats-only routes have independent execution and result chats.
  // Keep the latter read-only in this form instead of merging them into chatIds.
  const [resultChats] = useState<string[]>(() => [...(source?.resultDelivery?.chats ?? [])]);
  const [resultDeliveryError, setResultDeliveryError] = useState(false);
  const [calendar, setCalendar] = useState(source?.calendar ?? '');
  const [calendarDayType, setCalendarDayType] = useState<'workday' | 'restday'>(source?.calendarDayType ?? 'workday');
  const [calendars, setCalendars] = useState<WorkCalendarOption[]>([]);
  const [calendarsLoading, setCalendarsLoading] = useState(false);
  const [calendarsError, setCalendarsError] = useState(false);
  const [calendarsReload, setCalendarsReload] = useState(0);
  const [model, setModel] = useState(source?.model ?? '');
  const [reasoningEffort, setReasoningEffort] = useState<string>(source?.reasoningEffort ?? '');
  const initialPosition = initialDeliveryTarget === 'user'
    ? source?.executionPosition === 'new-topic' || source?.executionPosition === 'task' ? source.executionPosition : 'top-level'
    : clonedFromLocal ? 'top-level' : initialScheduleEditPosition(source);
  const [executionPosition, setExecutionPosition] = useState<'top-level' | 'topic' | 'new-topic' | 'task'>(
    () => initialPosition,
  );
  const initialChatIds: string[] = clonedFromLocal || initialDeliveryTarget === 'user' ? []
    : scheduleTargetChatIds(source);
  const initialTopicChatId = source && !clonedFromLocal
    && (scheduleExecutionPlacement(source) === 'thread' || scheduleExecutionPlacement(source) === 'task')
    ? initialChatIds[0] ?? ''
    : '';
  const initialRootMessageId = clonedFromLocal || initialDeliveryTarget !== 'group' ? '' : (source?.rootMessageId ?? '');
  const initialTopicTitle = source?.topicTitle ?? source?.resultDelivery?.topicTitle ?? '';
  // A clone stays on the same platform so it cannot silently lose a Lark
  // precondition, personal route or execution position.
  const botSearchOptions: BotSearchOption[] = useMemo(() => [
    ...(source?.wecom ? [] : bots.map(b => ({ larkAppId: b.larkAppId, name: b.botName ?? b.larkAppId }))),
    ...(source && !source.wecom ? [] : wecomBots.map(bot => ({
      larkAppId: `wecom:${bot.connectionId}`, name: `${tr('provider.wecom')} · ${bot.name}`,
    }))),
  ], [bots, wecomBots, source, tr]);
  const initialBotKey = (source && scheduleBotKey(source)) ?? botSearchOptions[0]?.larkAppId ?? '';
  const [rootMessageId, setRootMessageId] = useState(initialRootMessageId);
  const [topicTitle, setTopicTitle] = useState(initialTopicTitle);
  const [chatIds, setChatIds] = useState(initialChatIds);
  const [botKey, setBotKey] = useState(initialBotKey);
  // Keep the provider explicit after a connection disappears. A stale draft
  // must never fall back to another bot or to the Lark submit path.
  const isWecom = botKey.startsWith('wecom:');
  const larkAppId = isWecom ? '' : botKey;
  const wecomBot = isWecom ? wecomBots.find(bot => `wecom:${bot.connectionId}` === botKey) : undefined;
  // A refresh may invalidate a selection, but only the user can accept a
  // replacement grant. Editing and cloning start with the displayed group.
  const [pickedGrant, setPickedGrant] = useState(() => wecomBot?.groups.find(group => group.chatId === chatIds[0])?.revision);
  const wecomGroup = pickedGrant
    ? wecomBot?.groups.find(group => group.chatId === chatIds[0] && group.revision === pickedGrant)
    : undefined;
  const scheduleTimeZone = isWecom ? wecomBot?.timeZone : props.scheduleTimeZone;
  const [droppedChatsOnBotSwitch, setDroppedChatsOnBotSwitch] = useState<string[]>([]);
  const [groups, setGroups] = useState<GroupChat[]>([]);
  const [groupsLoading, setGroupsLoading] = useState(true);
  const [groupsLoadError, setGroupsLoadError] = useState(false);
  const [groupsReloadNonce, setGroupsReloadNonce] = useState(0);
  const [chatQuery, setChatQuery] = useState('');
  const [chatPickerOpen, setChatPickerOpen] = useState(false);
  const [touched, setTouched] = useState(false);
  const [scheduleTouched, setScheduleTouched] = useState(false);
  const hasDynamicTopicTitle = SCHEDULE_TOPIC_TITLE_RUNTIME_TEMPLATE.test(topicTitle);

  const initialAdvancedPopulated = Boolean(
    source?.silent === true
    || initialPreconditionEnabled
    || hasExistingPrecondition
    || (isClone && rawInitialPrecondition.hasExisting)
    || (source?.calendar ?? '')
    || (source?.model ?? '').trim()
    || (source?.reasoningEffort ?? ''),
  );
  const [advancedOpen, setAdvancedOpen] = useState(initialAdvancedPopulated);

  // Snapshot initial values on mount for dirty-check accidental close protection.
  const initialSnapshotRef = useRef({
    name: initialName,
    schedule: initialSchedule,
    prompt: initialPrompt,
    botKey: initialBotKey,
    chatIds: initialChatIds,
    executionPosition: initialPosition,
    rootMessageId: initialRootMessageId,
    topicTitle: initialTopicTitle,
    silent: source?.silent === true,
    deliveryTarget: initialDeliveryTarget,
    resultUsers: source?.resultDelivery?.users.join(', ') ?? '',
    preconditionEnabled: initialPreconditionEnabled,
    preconditionMode: initialPreconditionMode,
    preconditionScript: initialPreconditionScript,
    preconditionFilePath: initialPreconditionFilePath,
    calendar: source?.calendar ?? '',
    calendarDayType: (source?.calendarDayType ?? 'workday') as 'workday' | 'restday',
    model: source?.model ?? '',
    reasoningEffort: source?.reasoningEffort ?? '',
  });
  const confirmClosingRef = useRef(false);

  const isDirty = (
    name !== initialSnapshotRef.current.name
    || schedule !== initialSnapshotRef.current.schedule
    || prompt !== initialSnapshotRef.current.prompt
    || botKey !== initialSnapshotRef.current.botKey
    || executionPosition !== initialSnapshotRef.current.executionPosition
    || rootMessageId !== initialSnapshotRef.current.rootMessageId
    || topicTitle !== initialSnapshotRef.current.topicTitle
    || silent !== initialSnapshotRef.current.silent
    || deliveryTarget !== initialSnapshotRef.current.deliveryTarget
    || resultUsers !== initialSnapshotRef.current.resultUsers
    || preconditionEnabled !== initialSnapshotRef.current.preconditionEnabled
    || preconditionMode !== initialSnapshotRef.current.preconditionMode
    || preconditionScript !== initialSnapshotRef.current.preconditionScript
    || preconditionFilePath !== initialSnapshotRef.current.preconditionFilePath
    || calendar !== initialSnapshotRef.current.calendar
    || calendarDayType !== initialSnapshotRef.current.calendarDayType
    || model !== initialSnapshotRef.current.model
    || reasoningEffort !== initialSnapshotRef.current.reasoningEffort
    || chatIds.length !== initialSnapshotRef.current.chatIds.length
    || chatIds.some((id, idx) => id !== initialSnapshotRef.current.chatIds[idx])
  );

  async function handleRequestClose(): Promise<void> {
    if (!isDirty || props.saving) {
      props.onClose();
      return;
    }
    if (confirmClosingRef.current) return;
    confirmClosingRef.current = true;
    try {
      const discard = await confirm({
        title: tr('schedules.form.discardTitle'),
        message: tr('schedules.form.discardMessage'),
        danger: true,
        confirmLabel: tr('schedules.form.discardConfirm'),
        cancelLabel: tr('schedules.form.discardCancel'),
      });
      if (discard) props.onClose();
    } finally {
      confirmClosingRef.current = false;
    }
  }

  useEffect(() => {
    if (!open || !larkAppId) return;
    const controller = new AbortController();
    setCalendars([]);
    setCalendarsLoading(true);
    setCalendarsError(false);
    fetchWorkCalendars(larkAppId, controller.signal)
      .then(body => {
        if (!controller.signal.aborted) {
          setCalendars(body.calendars);
          setCalendarsError(!!body.localError);
        }
      })
      .catch(() => { if (!controller.signal.aborted) setCalendarsError(true); })
      .finally(() => { if (!controller.signal.aborted) setCalendarsLoading(false); });
    return () => controller.abort();
  }, [open, larkAppId, calendarsReload]);

  useEffect(() => {
    if (!open || !chatPickerOpen) return;
    chatSearchRef.current?.focus();
    const onPointerDown = (event: PointerEvent) => {
      if (chatPickerRef.current?.contains(event.target as Node)) return;
      setChatPickerOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Close this picker first, without dismissing the parent edit dialog.
      event.preventDefault();
      event.stopPropagation();
      setChatPickerOpen(false);
      chatPickerTriggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, chatPickerOpen]);

  // 创建、复制和编辑都拉取群列表（30s 缓存，与 Groups 等入口共享），这样编辑时
  // 可以改选同一 Bot 已加入的其它群；创建和复制时可自由切换执行 Bot。
  useEffect(() => {
    if (!open || localDelivery || isWecom) return;
    let cancelled = false;
    setGroupsLoading(true);
    fetchGroupsSnapshot({ cacheMs: 30_000, ...(groupsReloadNonce > 0 ? { force: true } : {}) })
      .then(snap => {
        if (cancelled) return;
        setGroups(snap.chats);
        setGroupsLoadError(false);
      })
      .catch(() => { if (!cancelled) setGroupsLoadError(true); })
      .finally(() => { if (!cancelled) setGroupsLoading(false); });
    return () => { cancelled = true; };
  }, [open, localDelivery, groupsReloadNonce, isWecom]);

  // If the modal opened before /api/bots resolved, default to the first bot
  // once it arrives so the submit button doesn't stay permanently disabled.
  useEffect(() => {
    if (!isEdit && !botKey && botSearchOptions.length > 0) {
      const firstId = botSearchOptions[0].larkAppId;
      setBotKey(firstId);
      if (!initialSnapshotRef.current.botKey) {
        initialSnapshotRef.current.botKey = firstId;
      }
    }
  }, [isEdit, botKey, botSearchOptions]);

  const check = useMemo<ScheduleCheck>(() => {
    if (isWecom && /^\d{4}-\d{2}-\d{2}/.test(schedule.trim()) && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(schedule.trim())) {
      return { ok: false, error: tr('schedules.wecom.offset') };
    }
    return checkSchedule(schedule, tr, scheduleTimeZone);
  }, [schedule, tr, scheduleTimeZone, isWecom]);

  const upcomingRuns = useMemo(
    () => (check.ok && !check.usesHostClock
      ? previewNextScheduleRuns(schedule, 5, scheduleTimeZone, undefined, scheduleInputHasInstant)
      : []),
    [schedule, check.ok, check.ok ? check.usesHostClock : false, scheduleTimeZone],
  );

  const scheduleSummary = useMemo(
    () => (check.ok ? describeScheduleRule(schedule, locale) : null),
    [check.ok, schedule, locale],
  );

  // 只列出选中 Bot 已加入的群；编辑任务里不在当前 roster 的既有目标会在
  // selectorOptions 中单独补回，而不会把其它未加入的群误当作可选项。
  const groupOptions = useMemo(() => {
    const filtered = larkAppId
      ? groups.filter(g => g.memberBots?.some(b => b.larkAppId === larkAppId && b.inChat))
      : [];
    // 有名群按名称排序，无名群（仅 oc_ ID）排最后
    return [...filtered].sort((a, b) => {
      const an = a.name ?? '';
      const bn = b.name ?? '';
      if (!an && !bn) return 0;
      if (!an) return 1;
      if (!bn) return -1;
      return an.localeCompare(bn, 'zh-CN');
    });
  }, [groups, larkAppId]);

  const groupsHaveMembership = groups.some(g => g.memberBots?.length > 0);

  // 创建/复制时切换 Bot 后只保留新 Bot 已加入的群，并对被移除的群显式告警（不静默丢群）。
  useEffect(() => {
    if (isEdit || !larkAppId || !groupsHaveMembership || chatIds.length === 0) return;
    const allowed = new Set(groupOptions.map(group => group.chatId));
    const { kept, dropped } = reconcileBotSwitchChats(chatIds, allowed);
    if (dropped.length > 0) {
      updateChatSelection(kept);
      setDroppedChatsOnBotSwitch(dropped);
    }
  }, [isEdit, larkAppId, groupsHaveMembership, groupOptions, chatIds]);

  const selectedUnknownChatIds = chatIds.filter(
    chatId => !groupOptions.some(group => group.chatId === chatId),
  );
  const selectorOptions: Array<GroupChat & { retained?: boolean }> = [
    ...groupOptions,
    ...selectedUnknownChatIds.map(chatId => ({ chatId, memberBots: [], retained: true })),
  ];
  const resolveOptionDisplayName = (group: { chatId: string; name?: string }) => (
    group.name ?? chatDisplayTitle({
      chatId: group.chatId,
      chatDisplayName: source?.chatId === group.chatId ? source.chatDisplayName : undefined,
    })
  );
  // 在全量候选群上做同名消歧，确保按 chatId 搜索仅命中单群时仍显示消歧标识。
  const selectorLabelMap = useMemo(() => buildGroupLabelMap(
    selectorOptions.map(group => ({ chatId: group.chatId, name: resolveOptionDisplayName(group) })),
  ), [selectorOptions, source]);
  const allGroupsLabelMap = useMemo(() => buildGroupLabelMap([
    ...groups.map(group => ({ chatId: group.chatId, name: resolveOptionDisplayName(group) })),
    ...droppedChatsOnBotSwitch.map(chatId => ({
      chatId,
      name: groups.find(g => g.chatId === chatId)?.name
        ?? chatDisplayTitle({
          chatId,
          chatDisplayName: source?.chatId === chatId ? source.chatDisplayName : undefined,
        }),
    })),
  ]), [groups, droppedChatsOnBotSwitch, source]);

  const normalizedChatQuery = chatQuery.trim().toLocaleLowerCase();
  const visibleSelectorOptions = normalizedChatQuery
    ? selectorOptions.filter(group => {
        const displayName = resolveOptionDisplayName(group);
        const disambiguated = resolveGroupLabelParts(selectorLabelMap, group.chatId, displayName).text;
        return (
          group.chatId.toLocaleLowerCase().includes(normalizedChatQuery)
          || (displayName ?? '').toLocaleLowerCase().includes(normalizedChatQuery)
          || disambiguated.toLocaleLowerCase().includes(normalizedChatQuery)
        );
      })
    : selectorOptions;

  const selectedChatParts = chatIds.map(chatId => {
    const matched = selectorOptions.find(group => group.chatId === chatId);
    const fallbackName = matched
      ? resolveOptionDisplayName(matched)
      : chatDisplayTitle({
          chatId,
          chatDisplayName: source?.chatId === chatId ? source.chatDisplayName : undefined,
        });
    return resolveGroupLabelParts(selectorLabelMap, chatId, fallbackName);
  });
  const selectedChatTitle = selectedChatParts
    .map(parts => (parts.disambiguator ? parts.tooltip : parts.text))
    .join('\n');
  const droppedChatLabels = droppedChatsOnBotSwitch.map(chatId => formatDisambiguatedGroupLabel(
    allGroupsLabelMap,
    chatId,
    groups.find(g => g.chatId === chatId)?.name
      ?? chatDisplayTitle({
        chatId,
        chatDisplayName: source?.chatId === chatId ? source.chatDisplayName : undefined,
      }),
  ));
  const scheduleInvalid = scheduleTouched && !check.ok;
  const schedulePreview = check.ok ? check.preview : undefined;
  const nameMissing = touched && !name.trim();
  const promptMissing = touched && !prompt.trim();
  const chatMissing = touched && groupDelivery && chatIds.length === 0;
  const chatBindingChanged = chatIds.length !== initialChatIds.length
    || chatIds.some((chatId, index) => chatId !== initialChatIds[index]);
  const chatCountInvalid = groupDelivery && chatIds.length > MAX_SCHEDULE_TARGET_CHATS
    && (!isEdit || chatBindingChanged);
  const topicChatCountInvalid = groupDelivery
    && executionPosition === 'topic'
    && chatIds.length > 1;
  const taskChatCountInvalid = groupDelivery
    && executionPosition === 'task'
    && chatIds.length > 1;
  const rootMissing = touched
    && groupDelivery
    && executionPosition === 'topic'
    && chatIds.length === 1
    && !rootMessageId.trim();
  const selectedBot = bots.find(bot => bot.larkAppId === larkAppId);
  const creationIdentityPolicy = selectedBot?.triggerUserAuth;
  const explainDefaultPersonalIdentity = !isEdit && creationIdentityPolicy?.enabled
    && creationIdentityPolicy.bytecloudExecution === 'read-machine-write-actor'
    && (creationIdentityPolicy.capabilities
      ? creationIdentityPolicy.capabilities.includes('bytecloud')
      : creationIdentityPolicy.tools.includes('bytedcli'));
  const switchedBotFromSource = isClone && Boolean(source?.larkAppId) && larkAppId !== source?.larkAppId;
  const calendarMissingOnSelectedBot = !calendarsLoading
    && !calendarsError
    && Boolean(calendar)
    && calendars.length > 0
    && !calendars.some(option => option.id === calendar);

  // Single source of truth for the clone forward-config decision so the
  // precondition test request and the final POST map directories identically.
  const cloneForwardPlan = useMemo(
    () => (isClone ? planCloneForwardConfig(source, { larkAppId, executionPosition }) : null),
    [isClone, source, larkAppId, executionPosition],
  );

  // The precondition test must run in the directory the task will actually use:
  // an edit tests in the stored dir; a clone carries the source dir only when
  // planCloneForwardConfig preserves it (same bot); otherwise the test sends
  // the primary chat and the daemon resolves the default, exactly like the
  // create POST that omits workingDir. A plain create always uses the chat default.
  const preconditionWorkingDir = isEdit
    && typeof source?.workingDir === 'string'
    && source.workingDir.length > 0
    ? source.workingDir
    : isClone
      ? (cloneForwardPlan?.workingDir ?? '')
      : '';
  const preconditionChatId = chatIds[0];
  const preconditionTrustedFileRoot = typeof selectedBot?.schedulePreconditionFileRoot === 'string'
    ? selectedBot.schedulePreconditionFileRoot.trim()
    : '';
  const preconditionFileExamplePath = schedulePreconditionFileExamplePath(preconditionTrustedFileRoot);
  const trimmedPreconditionFilePath = preconditionFilePath.trim();
  const preconditionFileSourceChanged = !hasExistingPrecondition
    || initialPreconditionMode !== 'file'
    || trimmedPreconditionFilePath !== initialPreconditionFilePath.trim();
  const preconditionFileWillBeEnabled = hasExistingPrecondition
    && !initialPreconditionEnabled
    && preconditionEnabled;
  const preconditionFileIsTrusted = preconditionMode === 'file'
    && isSchedulePreconditionPathWithinTrustedRoot(
      trimmedPreconditionFilePath,
      preconditionTrustedFileRoot,
    );
  const preconditionFileNeedsWriteValidation = preconditionMode === 'file'
    && trimmedPreconditionFilePath.length > 0
    && (preconditionFileSourceChanged || preconditionFileWillBeEnabled);
  const livePreconditionFileError = preconditionMode === 'file'
    && trimmedPreconditionFilePath.length > 0
    && preconditionFileNeedsWriteValidation
    ? schedulePreconditionFileWriteError(
      trimmedPreconditionFilePath,
      preconditionTrustedFileRoot,
    )
    : null;
  const preconditionFileMigrationRequired = preconditionMode === 'file'
    && hasExistingPrecondition
    && initialPreconditionMode === 'file'
    && !preconditionFileSourceChanged
    && trimmedPreconditionFilePath.length > 0
    && !preconditionFileIsTrusted;
  const displayedPreconditionError = preconditionError ?? livePreconditionFileError;
  const preconditionErrorText = displayedPreconditionError === 'source_required'
    ? tr('schedules.form.preconditionErrSource')
    : displayedPreconditionError === 'file_nul'
      ? tr('schedules.form.preconditionErrFileNul')
      : displayedPreconditionError === 'file_tilde'
        ? tr('schedules.form.preconditionErrFileTilde')
        : displayedPreconditionError === 'file_absolute'
          ? tr('schedules.form.preconditionErrFileAbsolute')
          : displayedPreconditionError === 'file_root_unavailable'
            ? tr('schedules.form.preconditionErrFileRootUnavailable')
            : displayedPreconditionError === 'file_outside_trusted_root'
              ? tr('schedules.form.preconditionErrFileOutsideTrustedRoot', {
                root: preconditionTrustedFileRoot,
              })
              : null;
  const preconditionTestSourceReady = preconditionMode === 'inline'
    ? preconditionScript.trim().length > 0
    : preconditionMode === 'file'
      && trimmedPreconditionFilePath.length > 0
      && !trimmedPreconditionFilePath.includes('\0')
      && preconditionFileIsTrusted;
  const canTestPrecondition = preconditionMode !== 'keep'
    && preconditionTestSourceReady
    && Boolean(larkAppId)
    && Boolean(preconditionWorkingDir || preconditionChatId)
    && !preconditionTestPending;
  const showPreconditionEditor = preconditionEnabled
    || hasExistingPrecondition
    || (isClone && rawInitialPrecondition.hasExisting && !preconditionUnreadableOnClone);

  const advancedSummaryItems = [
    silent ? tr('schedules.silent') : '',
    preconditionEnabled
      ? tr('schedules.precondition')
      : (hasExistingPrecondition || (isClone && rawInitialPrecondition.hasExisting && !preconditionUnreadableOnClone))
        ? tr('schedules.preconditionPaused')
        : '',
    calendar ? tr('schedules.form.calendar') : '',
    (model.trim() || reasoningEffort) ? tr('schedules.form.modelOverrideBadge') : '',
  ].filter(Boolean);

  useEffect(() => {
    if (displayedPreconditionError) setAdvancedOpen(true);
  }, [displayedPreconditionError]);

  useEffect(() => {
    preconditionTestRevisionRef.current += 1;
    setPreconditionTestResult(null);
  }, [
    preconditionEnabled,
    preconditionMode,
    preconditionScript,
    preconditionFilePath,
    preconditionWorkingDir,
    preconditionChatId,
    larkAppId,
    open,
  ]);

  async function handleTestPrecondition(): Promise<void> {
    if (!canTestPrecondition || preconditionTestRunningRef.current) return;
    const requestRevision = preconditionTestRevisionRef.current;
    preconditionTestRunningRef.current = true;
    setPreconditionTestPending(true);
    setPreconditionTestResult(null);
    setPreconditionError(null);
    try {
      const sourcePayload = preconditionMode === 'inline'
        ? { kind: 'inline' as const, script: preconditionScript }
        : { kind: 'file' as const, path: trimmedPreconditionFilePath };
      const response = await fetch('/api/schedules/precondition/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(preconditionWorkingDir
          ? { larkAppId, workingDir: preconditionWorkingDir, source: sourcePayload }
          : { larkAppId, chatId: preconditionChatId, source: sourcePayload }),
      });
      const body = await response.json().catch(() => ({}));
      if (requestRevision !== preconditionTestRevisionRef.current) return;
      if (!response.ok || body?.ok !== true || !['pass', 'skip'].includes(body?.result)) {
        setPreconditionTestResult({
          outcome: 'error',
          errorCode: typeof body?.errorCode === 'string' ? body.errorCode : `HTTP ${response.status}`,
          error: (isEdit ? undefined : scheduleWorkingDirErrorText(body?.errorCode, tr))
            ?? (typeof body?.error === 'string' ? body.error : tr('schedules.form.preconditionTestUnknownError')),
          ...(Number.isFinite(body?.durationMs) ? { durationMs: body.durationMs } : {}),
        });
        return;
      }
      setPreconditionTestResult({
        outcome: body.result,
        additionalPrompt: body.additionalPrompt === true,
        ...(Number.isFinite(body.durationMs) ? { durationMs: body.durationMs } : {}),
      });
    } catch (error) {
      if (requestRevision !== preconditionTestRevisionRef.current) return;
      setPreconditionTestResult({
        outcome: 'error',
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      preconditionTestRunningRef.current = false;
      setPreconditionTestPending(false);
    }
  }

  function updateChatSelection(nextValues: readonly string[]): void {
    const nextChatIds = scheduleTargetChatIds({ chatIds: nextValues });
    if (
      initialTopicChatId
      && (nextChatIds.length !== 1 || nextChatIds[0] !== initialTopicChatId)
    ) {
      setRootMessageId('');
    }
    setChatIds(nextChatIds);
  }

  function toggleChat(chatId: string, checked: boolean): void {
    setDroppedChatsOnBotSwitch([]);
    if (checked && (executionPosition === 'topic' || executionPosition === 'task')) {
      updateChatSelection([chatId]);
      return;
    }
    updateChatSelection(checked
      ? [...chatIds, chatId]
      : chatIds.filter(value => value !== chatId));
  }

  function updateExecutionPosition(next: 'top-level' | 'topic' | 'new-topic' | 'task'): void {
    setExecutionPosition(next);
    if (
      next === 'topic'
      && rootMessageId
      && (chatIds.length !== 1 || chatIds[0] !== initialTopicChatId)
    ) {
      setRootMessageId('');
    }
    // Only per-run fresh topics force silent execution off; a dedicated task
    // topic is a stable session and may run silently.
    if (next === 'new-topic') setSilent(false);
  }

  function handleVisualBuilderChange(nextState: ScheduleBuilderState): void {
    const state = nextState.onceSource && (
      nextState.mode !== builderState.mode
      || nextState.onceDateTime !== builderState.onceDateTime
      || schedule !== nextState.onceSource.expression
    ) ? { ...nextState, onceSource: undefined } : nextState;
    setBuilderState(state);
    const expr = buildExpressionFromVisual(state);
    if (expr) {
      setSchedule(expr);
      setScheduleTouched(true);
    }
  }

  function handleToggleBuilder(): void {
    setBuilderOpen(prev => {
      if (!prev) {
        const parsed = parseExpressionToVisual(schedule);
        if (parsed) setBuilderState(parsed);
      }
      return !prev;
    });
  }

  function handleSubmit(e: React.FormEvent): void {
    e.preventDefault();
    if (props.saving || authorizationPending) return;
    setTouched(true);
    setScheduleTouched(true);
    // 必填内联校验：不静默 return，每个缺字段都有可见红提示
    if (!name.trim() || !prompt.trim()) return;
    if (isWecom) {
      if (!wecomBot || !wecomGroup || !check.ok) return;
      props.onSubmit({
        connectionId: wecomBot.connectionId, chatId: wecomGroup.chatId,
        expectedGroupRevision: wecomGroup.revision,
        name: name.trim(), schedule: schedule.trim(), prompt,
      });
      return;
    }
    if (!isEdit && !larkAppId) return;
    if (groupDelivery && chatIds.length === 0) return;
    if (chatCountInvalid) return;
    if (groupDelivery && executionPosition === 'topic' && chatIds.length !== 1) return;
    if (groupDelivery && executionPosition === 'topic' && !rootMessageId.trim()) return;
    if (groupDelivery && executionPosition === 'task' && chatIds.length !== 1) return;
    if (!canSubmitSchedule(schedule, isEdit ? editing?.schedule : undefined, tr, scheduleTimeZone)) return;

    // On clone, if the source had a paused non-empty precondition and it stays paused,
    // still preserve it in the POST payload with preconditionEnabled: false.
    const clonePausedPrecondition = isClone
      && !preconditionEnabled
      && !preconditionUnreadableOnClone
      && (preconditionMode === 'inline'
        ? preconditionScript.trim().length > 0
        : preconditionMode === 'file' && trimmedPreconditionFilePath.length > 0);

    const precondition = clonePausedPrecondition
      ? buildSchedulePreconditionFormFields({
          hasExisting: false,
          initialEnabled: false,
          initialMode: 'inline',
          initialScript: '',
          initialFilePath: '',
          trustedFileRoot: preconditionTrustedFileRoot,
          enabled: true,
          mode: preconditionMode,
          script: preconditionScript,
          filePath: preconditionFilePath,
        })
      : buildSchedulePreconditionFormFields({
          hasExisting: hasExistingPrecondition,
          initialEnabled: isEdit ? initialPreconditionEnabled : false,
          initialMode: isEdit ? initialPreconditionMode : 'inline',
          initialScript: isEdit ? initialPreconditionScript : '',
          initialFilePath: isEdit ? initialPreconditionFilePath : '',
          trustedFileRoot: preconditionTrustedFileRoot,
          enabled: preconditionEnabled,
          mode: preconditionMode,
          script: preconditionScript,
          filePath: preconditionFilePath,
        });
    if (!precondition.ok) {
      setPreconditionError(precondition.error);
      setAdvancedOpen(true);
      return;
    }
    const preconditionFields: SchedulePreconditionFormFields = clonePausedPrecondition
      ? { ...precondition.fields, preconditionEnabled: false }
      : precondition.fields;
    setPreconditionError(null);

    // Clone must not silently create a task with different execution semantics.
    // Settings the create chain cannot carry (finite repeat / until-done /
    // notify) or that only survive under the current bot/position choice are
    // enumerated in an unmissable confirm; the rest ride the existing DTO.
    // The handler stays synchronous for the normal path; only the gated clone
    // branches wait on the confirm dialog.
    const forwardPlan: CloneForwardPlan = cloneForwardPlan ?? { loss: [] };
    const submitData: ScheduleFormData = {
      name: name.trim(),
      schedule: schedule.trim(),
      prompt,
      ...preconditionFields,
      silent,
      resultDelivery: null,
      executionPosition,
      rootMessageId: personalDelivery ? '' : rootMessageId.trim(),
      topicTitle: executionPosition === 'new-topic' || executionPosition === 'task' ? topicTitle.trim() : '',
      updateExecutionPosition: !localDelivery,
      chatIds: personalDelivery ? [SCHEDULE_PRIVATE_CHAT_ID] : chatIds,
      larkAppId,
      calendar: calendar.trim(),
      calendarDayType,
      model: model.trim(),
      reasoningEffort,
      ...(isClone
        ? { workingDir: forwardPlan.workingDir, followActive: forwardPlan.followActive }
        : {}),
    };
    try {
      if (deliveryTarget === 'mixed') throw new Error('schedule_result_mixed_unsupported');
      submitData.resultDelivery = personalDelivery ? normalizeScheduleResultDelivery({
        users: resultUsers.trim() ? resultUsers.split(',') : [], chats: [],
      }) : resultChats.length ? normalizeScheduleResultDelivery({ users: [], chats: resultChats }) : null;
      setResultDeliveryError(false);
    } catch { setResultDeliveryError(true); return; }

    if (forwardPlan.loss.length > 0) {
      const fieldLabels = forwardPlan.loss
        .map(key => tr(`schedules.cloneForward.${key}`))
        .join(locale === 'en' ? ', ' : '、');
      void confirm({
        title: tr('schedules.cloneForward.title'),
        message: tr('schedules.cloneForward.message', { fields: fieldLabels }),
        confirmLabel: tr('schedules.cloneForward.confirm'),
        cancelLabel: tr('schedules.cloneForward.cancel'),
      }).then(accepted => {
        if (accepted) props.onSubmit(submitData);
      });
      return;
    }
    props.onSubmit(submitData);
  }

  const modalTitle = isEdit
    ? tr('schedules.edit')
    : isClone
      ? tr('schedules.cloneTitle')
      : tr('schedules.create');
  const submitLabel = props.saving
    ? tr('schedules.saving')
    : isEdit
      ? tr('schedules.form.save')
      : isClone
        ? tr('schedules.form.createClone')
        : tr('schedules.form.create');

  return (
    <>
    <ModalDialog
      open={open}
      className="schedule-form-dialog"
      onClose={props.onClose}
      onRequestClose={() => void handleRequestClose()}
      // 打开后聚焦名称输入；复制模式下自动全选方便改名
      onOpen={dialog => {
        const input = dialog.querySelector<HTMLInputElement>('input[name="name"]');
        input?.focus();
        if (isClone && typeof input?.select === 'function') input.select();
      }}
    >
      <div className="schedule-form-dialog-content">
      <div className="schedule-form-header">
        <h2>{modalTitle}</h2>
        {isClone && source ? (
          <p className="schedule-form-clone-banner" role="note">
            {tr('schedules.cloneBanner', { name: source.name ?? source.id })}
          </p>
        ) : null}
        {clonedFromLocal ? (
          <p className="schedule-form-notice is-warning" role="status">
            {tr('schedules.cloneLocalNotice')}
          </p>
        ) : null}
      </div>
      <form onSubmit={handleSubmit} className="schedule-form" noValidate>
        <div className="schedule-form-body">
        {!isEdit ? (
          <div className="schedule-form-field">
            <span className="schedule-form-label">{tr('schedules.form.bot')}</span>
            <BotSearchPicker
              id="schedule-form-bot-picker"
              label={tr('schedules.form.bot')}
              options={botSearchOptions}
              value={botKey}
              disabled={props.botLocked || (isWecom && props.saving)}
              valueLabel={bots.find(b => b.larkAppId === larkAppId)?.botName ?? source?.botName ?? larkAppId}
              placeholder={tr('schedules.form.botSelectPlaceholder')}
              searchPlaceholder={tr('schedules.form.botSearchPlaceholder')}
              emptyLabel={tr('schedules.form.botNoMatch')}
              onChange={nextAppId => {
                setDroppedChatsOnBotSwitch([]);
                if (isWecom || nextAppId.startsWith('wecom:')) setChatIds([]);
                setBotKey(nextAppId);
              }}
            />
          </div>
        ) : (
          <div className="schedule-form-field">
            <span className="schedule-form-label">{tr('schedules.form.bot')}</span>
            <div className="schedule-form-readonly">
              <strong>{bots.find(bot => bot.larkAppId === larkAppId)?.botName
                ?? editing?.botName
                ?? larkAppId}</strong>
              {!isWecom && <code>{larkAppId}</code>}
            </div>
            <small className="schedule-form-help">{tr('schedules.form.botImmutableHelp')}</small>
          </div>
        )}
        <label className="schedule-form-field">
          <span className="schedule-form-label">
            {tr('schedules.form.name')} <i className="req" aria-hidden="true">*</i>
          </span>
          <input
            type="text"
            name="name"
            maxLength={isWecom ? 100 : undefined}
            value={name}
            onChange={e => setName(e.target.value)}
            required
            autoFocus
            aria-invalid={nameMissing || undefined}
          />
          {nameMissing ? (
            <small className="schedule-form-error-inline">{tr('schedules.form.errNameRequired')}</small>
          ) : null}
        </label>
        <div className="schedule-form-field">
          <label className="schedule-form-label" htmlFor={scheduleInputId}>
            {tr('schedules.form.schedule')} <i className="req" aria-hidden="true">*</i>
            {wecomBot && <span className="schedule-form-help"> · {wecomBot.timeZone}</span>}
          </label>
          <div className="schedule-templates" role="group" aria-label={tr('schedules.form.templates')}>
            {CRON_TEMPLATES.map(t => (
              <button
                key={t.expr}
                type="button"
                className={`schedule-template-chip${schedule === t.expr ? ' is-active' : ''}`}
                onClick={() => { setSchedule(t.expr); setScheduleTouched(true); }}
              >
                {tr(t.labelKey)}
              </button>
            ))}
            <button
              type="button"
              className={`schedule-template-chip schedule-builder-toggle${builderOpen ? ' is-active' : ''}`}
              aria-expanded={builderOpen}
              onClick={handleToggleBuilder}
            >
              {tr('schedules.builder.toggle')}
            </button>
          </div>
          {builderOpen ? (
            <ScheduleVisualBuilder
              state={builderState}
              tr={tr}
              onChange={handleVisualBuilderChange}
            />
          ) : null}
          {isWecom && builderOpen && builderState.mode === 'once' &&
            <small className="schedule-form-help">{tr('schedules.wecom.onceZone', { zone: Intl.DateTimeFormat().resolvedOptions().timeZone })}</small>}
          <input
            id={scheduleInputId}
            maxLength={isWecom ? 128 : undefined}
            type="text"
            value={schedule}
            aria-describedby={scheduleDescriptionId}
            onChange={e => { setSchedule(e.target.value); setScheduleTouched(true); }}
            placeholder={tr('schedules.form.scheduleHelp')}
            required
            aria-invalid={scheduleInvalid || undefined}
          />
          {scheduleInvalid ? (
            <small id={scheduleDescriptionId} className="schedule-form-error-inline">{check.error}</small>
          ) : schedulePreview ? (
            <small id={scheduleDescriptionId} className="schedule-form-preview">
              {scheduleSummary ? (
                <span className="schedule-form-rule-summary" data-schedule-rule-summary="">
                  {scheduleSummary}
                  {' · '}
                </span>
              ) : null}
              ✓ {tr('schedules.form.nextRun')}：{schedulePreview}
            </small>
          ) : scheduleSummary ? (
            <small id={scheduleDescriptionId} className="schedule-form-preview" data-schedule-rule-summary="">
              ✓ {scheduleSummary}
            </small>
          ) : (
            <small id={scheduleDescriptionId} className="schedule-form-help">
              {tr(check.ok && check.usesHostClock ? 'schedules.form.hostClockHelp' : 'schedules.form.scheduleHelp')}
            </small>
          )}
          {clonedOnceExpired && schedule.trim() === initialSchedule.trim() ? (
            <p className="schedule-form-notice is-warning" role="status">
              {tr('schedules.cloneOnceExpiredNotice')}
            </p>
          ) : null}
          {!scheduleInvalid && check.ok && !check.usesHostClock && upcomingRuns.length > 1 ? (
            <div className="schedule-preview-runs" aria-label={tr('schedules.previewRunsTitle')}>
              <span className="schedule-preview-runs-label">
                {tr('schedules.previewRunsCount', { count: upcomingRuns.length })}
              </span>
              <ol>
                {upcomingRuns.map((iso, idx) => (
                  <li key={`${iso}-${idx}`}>{fmtScheduleDate(iso, scheduleTimeZone)}</li>
                ))}
              </ol>
            </div>
          ) : null}
        </div>
        <div className="schedule-form-field">
          <div className="schedule-prompt-header">
            <label className="schedule-form-label" htmlFor={`${scheduleInputId}-prompt`}>
              {tr('schedules.form.prompt')} <i className="req" aria-hidden="true">*</i>
            </label>
            <button
              type="button"
              className="schedule-prompt-expand-btn"
              onClick={() => setPromptExpanded(v => !v)}
            >
              {promptExpanded ? tr('schedules.form.promptCollapse') : tr('schedules.form.promptExpand')}
            </button>
          </div>
          <textarea
            id={`${scheduleInputId}-prompt`}
            className={`schedule-prompt-textarea${promptExpanded ? ' is-expanded' : ''}`}
            maxLength={isWecom ? 8000 : undefined}
            value={prompt}
            onChange={e => setPrompt(e.target.value)}
            rows={4}
            required
            aria-invalid={promptMissing || undefined}
          />
          {promptMissing ? (
            <small className="schedule-form-error-inline">{tr('schedules.form.errPromptRequired')}</small>
          ) : (
            <small className="schedule-form-help">{tr(isWecom ? 'schedules.wecom.prompt' : 'schedules.form.promptHelp')}</small>
          )}
        </div>
        {isWecom ? (
          <div className="schedule-form-field">
            <label className="schedule-form-label" htmlFor={`${scheduleInputId}-wecom-group`}>
              {tr('schedules.form.chat')} <i className="req" aria-hidden="true">*</i>
            </label>
            <select
              id={`${scheduleInputId}-wecom-group`}
              name="wecomChatId"
              value={wecomGroup?.chatId ?? ''}
              onChange={e => {
                const chatId = e.target.value;
                setChatIds(chatId ? [chatId] : []);
                setPickedGrant(wecomBot?.groups.find(group => group.chatId === chatId)?.revision);
              }}
              required
              disabled={!wecomBot?.groups.length}
            >
              <option value="">{tr(wecomBot?.groups.length ? 'schedules.form.chatSelectPlaceholder' : 'schedules.form.chatEmpty')}</option>
              {wecomBot?.groups.map(group => <option key={group.chatId} value={group.chatId}>
                {group.name && group.name !== group.chatId ? `${group.name} · ${group.chatId}` : group.chatId}
              </option>)}
            </select>
            {(!wecomBot || (!wecomGroup && (chatIds.length > 0 || touched))) && (
              <small role="alert" className="schedule-form-error-inline">
                {tr(!wecomBot ? 'schedules.wecom.unavailable' : chatIds.length ? 'schedules.wecom.group_unavailable' : 'schedules.form.errChatRequired')}
              </small>
            )}
            <small className="schedule-form-help">
              {tr('schedules.wecom.groups')}{' '}
              <button type="button" className="schedule-action-button" onClick={props.onReloadWecom}>{tr('schedules.form.chatReload')}</button>
            </small>
          </div>
        ) : <>
        {!localDelivery && <div className="schedule-form-field">
          <span className="schedule-form-label">{tr('schedules.form.deliveryTarget')}</span>
          <div className="schedule-form-radio-group">
            {(['group', 'user'] as const).map(target => <label key={target}>
              <input type="radio" name="deliveryTarget" value={target} checked={deliveryTarget === target}
                onChange={() => { setDeliveryTarget(target); setRootMessageId(''); setTopicTitle('');
                  updateExecutionPosition('top-level'); setResultDeliveryError(false); }} />
              {tr(target === 'group' ? 'schedules.form.targetGroup' : 'schedules.form.targetUser')}
            </label>)}
          </div>
          {deliveryTarget === 'mixed' && <small role="alert" className="schedule-form-error-inline">{tr('schedules.form.mixedTargets')}</small>}
        </div>}
        {personalDelivery && <div className="schedule-form-field">
          <label className="schedule-form-field">
            <span className="schedule-form-label">{tr('schedules.form.resultUsers')}</span>
            <input type="text" value={resultUsers} placeholder="alice@example.com, ou_..."
              onChange={event => { setResultUsers(event.target.value); setResultDeliveryError(false); }} />
          </label>
          <small className="schedule-form-help">{tr('schedules.form.resultHelp')}</small>
          {resultDeliveryError && <small role="alert" className="schedule-form-error-inline">{tr('schedules.form.resultError')}</small>}
        </div>}
        {groupDelivery && resultChats.length > 0 && <label className="schedule-form-field">
          <span className="schedule-form-label">{tr('schedules.form.resultChats')}</span>
          <input type="text" value={resultChats.join(', ')} readOnly aria-label={tr('schedules.form.resultChats')} />
          <small className="schedule-form-help">{tr('schedules.form.resultChatsHelp')}</small>
        </label>}
        {groupDelivery ? (
          <div className="schedule-form-field">
            <span className="schedule-form-label">
              <FieldTitle
                help={tr('schedules.form.chatBindingHelp')}
                helpLabel={tr('schedules.form.chatBindingHelp')}
              >
                {tr('schedules.form.chatBinding')}
              </FieldTitle>{' '}
              <i className="req" aria-hidden="true">*</i>
            </span>
            {droppedChatLabels.length > 0 ? (
              <p className="schedule-form-notice is-warning" role="status">
                {tr('schedules.cloneChatsDropped', { chats: droppedChatLabels.join('、') })}
              </p>
            ) : null}
            <div
              className="schedule-chat-picker"
              ref={chatPickerRef}
              onBlur={event => {
                if (!event.currentTarget.contains(event.relatedTarget)) setChatPickerOpen(false);
              }}
            >
              <button
                type="button"
                className="schedule-chat-picker-trigger"
                ref={chatPickerTriggerRef}
                aria-label={tr('schedules.form.chatBinding')}
                aria-expanded={chatPickerOpen}
                aria-controls={chatPickerOpen ? 'schedule-chat-picker-panel' : undefined}
                aria-invalid={chatMissing || topicChatCountInvalid || taskChatCountInvalid || chatCountInvalid || undefined}
                aria-describedby={chatCountInvalid ? 'schedule-chat-limit-error' : undefined}
                title={selectedChatTitle}
                onClick={() => setChatPickerOpen(value => !value)}
              >
                {(() => {
                  const listSep = scheduleChatListSeparator(tr);
                  const isMultiDisambiguated = selectedChatParts.length > 1
                    && selectedChatParts.some(part => Boolean(part.disambiguator));
                  return (
                    <span
                      className={`schedule-chat-picker-summary${isMultiDisambiguated ? ' is-multi-disambiguated' : ''}`}
                    >
                      {selectedChatParts.length === 0
                        ? tr('schedules.form.chatSelectPlaceholder')
                        : selectedChatParts.length === 1
                          ? renderGroupLabel(selectedChatParts[0]!)
                          : isMultiDisambiguated
                            ? renderGroupLabelList(selectedChatParts, listSep)
                            : selectedChatParts.map(parts => parts.text).join(listSep)}
                    </span>
                  );
                })()}
                {chatIds.length > 0 ? (
                  <small>{tr('schedules.form.chatSelectedCount', { count: chatIds.length })}</small>
                ) : null}
                <span className="schedule-chat-picker-chevron" aria-hidden="true" />
              </button>
              {chatIds.length >= MAX_SCHEDULE_TARGET_CHATS ? (
                <small className="schedule-form-help">
                  {tr(chatIds.length > MAX_SCHEDULE_TARGET_CHATS && !chatBindingChanged
                    ? 'schedules.form.chatLegacyLimitHelp'
                    : 'schedules.form.chatLimitHelp', { limit: MAX_SCHEDULE_TARGET_CHATS })}
                </small>
              ) : null}
              {chatPickerOpen ? (
                <div
                  id="schedule-chat-picker-panel"
                  className="schedule-chat-picker-panel"
                  // Keep label/padding clicks inside the focus boundary until the
                  // label forwards its click to the checkbox; add no extra Tab stop.
                  tabIndex={-1}
                >
                  <input
                    ref={chatSearchRef}
                    className="schedule-chat-search"
                    type="search"
                    value={chatQuery}
                    onChange={event => setChatQuery(event.currentTarget.value)}
                    onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }}
                    placeholder={tr('schedules.form.chatSearchPlaceholder')}
                    aria-label={tr('schedules.form.chatSearchLabel')}
                  />
                  {groupsLoading ? (
                    <small className="schedule-form-help" role="status">{tr('common.loading')}</small>
                  ) : null}
                  {groupsLoadError ? (
                    <div className="schedule-form-help-with-count">
                      <small className="schedule-form-error-inline" role="alert">
                        {tr('schedules.form.chatLoadError')}
                      </small>
                      <button
                        type="button"
                        disabled={groupsLoading}
                        onClick={() => setGroupsReloadNonce(value => value + 1)}
                      >
                        {tr('schedules.form.chatReload')}
                      </button>
                    </div>
                  ) : null}
                  <div
                    className="schedule-chat-selector"
                    role="group"
                    aria-label={tr('schedules.form.chatBinding')}
                    aria-invalid={chatMissing || topicChatCountInvalid || taskChatCountInvalid || chatCountInvalid || undefined}
                    aria-describedby={chatCountInvalid ? 'schedule-chat-limit-error' : undefined}
                  >
                    {visibleSelectorOptions.length > 0 ? visibleSelectorOptions.map(group => {
                      const displayName = resolveOptionDisplayName(group);
                      const parts = resolveGroupLabelParts(selectorLabelMap, group.chatId, displayName);
                      return (
                        <label
                          key={group.chatId}
                          className={`schedule-chat-option${group.retained ? ' is-retained' : ''}`}
                          title={parts.tooltip}
                        >
                          <input
                            type="checkbox"
                            checked={chatIds.includes(group.chatId)}
                            disabled={!chatIds.includes(group.chatId)
                              && executionPosition !== 'topic'
                              && chatIds.length >= MAX_SCHEDULE_TARGET_CHATS}
                            onChange={event => toggleChat(group.chatId, event.currentTarget.checked)}
                          />
                          <span>
                            <strong>{renderGroupLabel(parts)}</strong>
                            {displayName ? <code>{group.chatId}</code> : null}
                            {group.retained ? <small>{tr('schedules.form.chatRetained')}</small> : null}
                          </span>
                        </label>
                      );
                    }) : !groupsLoading && !groupsLoadError ? (
                      <p className="schedule-chat-selector-empty">
                        {selectorOptions.length > 0
                          ? tr('schedules.form.chatNoMatch')
                          : tr('schedules.form.chatEmpty')}
                      </p>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
            {chatMissing ? (
              <small className="schedule-form-error-inline">{tr('schedules.form.errChatRequired')}</small>
            ) : chatCountInvalid ? (
              <small id="schedule-chat-limit-error" className="schedule-form-error-inline" role="alert">
                {tr('schedules.form.errTooManyChats', { limit: MAX_SCHEDULE_TARGET_CHATS })}
              </small>
            ) : topicChatCountInvalid ? (
              <small className="schedule-form-error-inline">{tr('schedules.form.errTopicSingleChat')}</small>
            ) : taskChatCountInvalid ? (
              <small className="schedule-form-error-inline">{tr('schedulePos.webTaskMultiChatUnsupported')}</small>
            ) : null}
          </div>
        ) : null}
        {localDelivery ? (
          <div className="schedule-form-field">
            <span className="schedule-form-label">{tr('schedules.form.deliver')}</span>
            <div className="schedule-form-placement">
              <strong>{tr('schedules.deliveryLocal')}</strong>
              <small className="schedule-form-help">{tr('schedules.form.localHelp')}</small>
            </div>
          </div>
        ) : (
          <div className="schedule-form-field">
            <span className="schedule-form-label">{tr(personalDelivery ? 'schedules.form.personalPlacement' : 'schedules.form.deliver')}</span>
            <div className="schedule-form-radio-group">
              <label>
                <input
                  type="radio"
                  name="executionPosition"
                  value="top-level"
                  checked={executionPosition === 'top-level'}
                  onChange={() => updateExecutionPosition('top-level')}
                />
                {tr(personalDelivery ? 'schedules.form.personalDirect' : 'schedules.deliveryTopLevel')}
              </label>
              {!personalDelivery && <label>
                <input
                  type="radio"
                  name="executionPosition"
                  value="topic"
                  checked={executionPosition === 'topic'}
                  onChange={() => updateExecutionPosition('topic')}
                />
                {tr('schedules.deliveryThread')}
              </label>}
              <label>
                <input
                  type="radio"
                  name="executionPosition"
                  value="new-topic"
                  checked={executionPosition === 'new-topic'}
                  onChange={() => updateExecutionPosition('new-topic')}
                />
                {tr('schedules.deliveryNewTopic')}
              </label>
              <label title={groupDelivery && chatIds.length > 1 ? tr('schedulePos.webTaskMultiChatUnsupported') : undefined}>
                <input
                  type="radio"
                  name="executionPosition"
                  value="task"
                  checked={executionPosition === 'task'}
                  disabled={groupDelivery && chatIds.length > 1}
                  onChange={() => updateExecutionPosition('task')}
                />
                {tr(personalDelivery ? 'schedules.form.personalTask' : 'schedulePos.webTaskLabel')}
              </label>
            </div>
            <small className="schedule-form-help">
              {personalDelivery ? tr('schedules.form.personalPlacementHelp') : executionPosition === 'top-level'
                ? tr('schedules.form.topLevelHelp')
                : executionPosition === 'topic'
                  ? tr('schedules.form.topicHelp')
                  : executionPosition === 'task'
                    ? tr('schedulePos.webTaskHint')
                    : tr('schedules.form.newTopicHelp')}
            </small>
          </div>
        )}
        {groupDelivery && executionPosition === 'topic' ? (
          <label className="schedule-form-field">
            <span className="schedule-form-label">{tr('schedules.form.topicRoot')}</span>
            <input
              type="text"
              value={rootMessageId}
              onChange={e => setRootMessageId(e.target.value)}
              placeholder="om_..."
              required
              aria-invalid={rootMissing || undefined}
            />
            {isClone && rootMessageId && rootMessageId === initialRootMessageId ? (
              <small className="schedule-form-notice is-info">{tr('schedules.cloneTopicReuseNotice')}</small>
            ) : null}
            {rootMissing ? (
              <small className="schedule-form-error-inline">{tr('schedules.form.errRootRequired')}</small>
            ) : (
              <small className="schedule-form-help">{tr('schedules.form.topicRootHelp')}</small>
            )}
          </label>
        ) : null}
        {!localDelivery && executionPosition === 'new-topic' ? (
          <label className="schedule-form-field">
            <span className="schedule-form-label">{tr('schedules.form.topicTitle')}</span>
            <input
              type="text"
              value={topicTitle}
              onChange={e => setTopicTitle(e.target.value)}
              placeholder={tr('schedules.form.topicTitlePlaceholder')}
              maxLength={200}
            />
            <small className="schedule-form-help schedule-form-help-with-count">
              {tr('schedules.form.topicTitleHelp')}
              <span>{Array.from(topicTitle).length}/200</span>
            </small>
          </label>
        ) : null}
        {!localDelivery && executionPosition === 'task' ? (
          <label className="schedule-form-field">
            <span className="schedule-form-label">{tr('schedulePos.webTaskTitle')}</span>
            <input
              type="text"
              value={topicTitle}
              onChange={e => setTopicTitle(e.target.value)}
              placeholder={tr('schedules.form.topicTitlePlaceholder')}
              maxLength={200}
            />
            <small className="schedule-form-help schedule-form-help-with-count">
              {tr('schedulePos.webTaskTitleHelp')}
              <span>{Array.from(topicTitle).length}/200</span>
            </small>
          </label>
        ) : null}

        {isEdit && editing?.personalRunAuthorizationMode && <SchedulePersonalRunAuthorizationPanel
          open={open} schedule={editing} mode={editing.personalRunAuthorizationMode}
          unsavedChanges={isDirty} saving={props.saving} tr={tr} />}
        {explainDefaultPersonalIdentity && <section className="schedule-personal-auth-panel">
            <h3>{tr('schedules.personalAuth.identityTitle')}</h3>
            <p>{tr('schedules.personalAuth.defaultHelp')}</p>
            <p>{tr('schedules.personalAuth.loginHelp')}</p>
          </section>}

        <details className="schedule-advanced-section" open={advancedOpen}>
          <summary
            className="schedule-advanced-summary"
            onClick={event => {
              event.preventDefault();
              setAdvancedOpen(v => !v);
            }}
          >
            <span className="schedule-advanced-title">{tr('schedules.form.advancedSection')}</span>
            {advancedSummaryItems.length > 0 ? (
              <span className="schedule-advanced-badges">
                {advancedSummaryItems.join(' · ')}
              </span>
            ) : (
              <span className="schedule-advanced-badges is-empty">
                {tr('schedules.form.advancedEmpty')}
              </span>
            )}
          </summary>
          <div className="schedule-advanced-body">
        <label className="schedule-form-field schedule-form-toggle">
          <input
            type="checkbox"
            checked={silent}
            onChange={e => setSilent(e.target.checked)}
          />
          <span>
            {tr('schedules.form.silent')}
            <small className="schedule-form-help">{tr('schedules.form.silentHelp')}</small>
          </span>
        </label>
        {(executionPosition === 'new-topic' || executionPosition === 'task') && silent ? (
          <p className="schedule-form-help">
            {hasDynamicTopicTitle
              ? tr('schedules.form.silentDynamicTitleConflict')
              : personalDelivery
                ? tr('schedules.form.personalSilentTopicHelp')
                : tr('schedules.form.silentNewTopicConflict')}
          </p>
        ) : null}

        <div className="schedule-form-field schedule-precondition-field">
          <div className="schedule-precondition-header">
            <span className="schedule-form-label">
              <FieldTitle
                help={tr('schedules.form.preconditionEnableHelp')}
                helpLabel={tr('schedules.form.preconditionEnable')}
              >
                <span id="schedule-precondition-label">{tr('schedules.form.precondition')}</span>
              </FieldTitle>
            </span>
            <label className="toggle-row schedule-precondition-toggle">
              <input
                type="checkbox"
                role="switch"
                checked={preconditionEnabled}
                aria-labelledby="schedule-precondition-label"
                aria-describedby="schedule-precondition-toggle-help"
                aria-controls="schedule-precondition-panel"
                onChange={e => {
                  setPreconditionEnabled(e.currentTarget.checked);
                  setPreconditionError(null);
                }}
              />
              <span className="switch" aria-hidden="true" />
              <span aria-hidden="true">{tr(preconditionEnabled ? 'schedules.enabled' : 'schedules.paused')}</span>
            </label>
          </div>
          <span id="schedule-precondition-toggle-help" className="schedule-precondition-sr-only">
            {tr('schedules.form.preconditionEnableHelp')}
          </span>

          {preconditionUnreadableOnClone ? (
            <p className="schedule-form-notice is-warning" role="status">
              {tr('schedules.clonePreconditionUnreadable')}
            </p>
          ) : null}

          {hasExistingPrecondition && initialPreconditionMode === 'keep' ? (
            <p className="schedule-precondition-status" role="status">
              {tr('schedules.form.preconditionUnavailableHelp')}
            </p>
          ) : null}

          {showPreconditionEditor ? (
            <div className="schedule-precondition-toolbar">
              <fieldset className="schedule-precondition-source">
                <legend className="schedule-precondition-sr-only">{tr('schedules.form.preconditionSource')}</legend>
                <div className="schedule-form-radio-group">
                  {hasExistingPrecondition && initialPreconditionMode === 'keep' ? (
                    <label>
                      <input
                        type="radio"
                        name="preconditionSource"
                        value="keep"
                        checked={preconditionMode === 'keep'}
                        onChange={() => { setPreconditionMode('keep'); setPreconditionError(null); }}
                      />
                      {tr('schedules.form.preconditionSourceKeep')}
                    </label>
                  ) : null}
                  <span className="schedule-precondition-source-option">
                    <label>
                      <input
                        type="radio"
                        name="preconditionSource"
                        value="inline"
                        checked={preconditionMode === 'inline'}
                        onChange={() => { setPreconditionMode('inline'); setPreconditionError(null); }}
                      />
                      {tr('schedules.form.preconditionSourceInline')}
                    </label>
                    <button
                      type="button"
                      className="schedule-precondition-help-trigger"
                      aria-label={tr('schedules.form.preconditionInlineHelpOpen')}
                      title={tr('schedules.form.preconditionInlineHelpOpen')}
                      aria-haspopup="dialog"
                      aria-controls="schedule-precondition-help-dialog"
                      aria-expanded={preconditionHelpSource === 'inline'}
                      onClick={e => {
                        preconditionHelpReturnFocusRef.current = e.currentTarget;
                        setPreconditionHelpSource('inline');
                      }}
                    >
                      <span aria-hidden="true">?</span>
                    </button>
                  </span>
                  <span className="schedule-precondition-source-option">
                    <label>
                      <input
                        type="radio"
                        name="preconditionSource"
                        value="file"
                        checked={preconditionMode === 'file'}
                        onChange={() => { setPreconditionMode('file'); setPreconditionError(null); }}
                      />
                      {tr('schedules.form.preconditionSourceFile')}
                    </label>
                    <button
                      type="button"
                      className="schedule-precondition-help-trigger"
                      aria-label={tr('schedules.form.preconditionFileHelpOpen')}
                      title={tr('schedules.form.preconditionFileHelpOpen')}
                      aria-haspopup="dialog"
                      aria-controls="schedule-precondition-help-dialog"
                      aria-expanded={preconditionHelpSource === 'file'}
                      onClick={e => {
                        preconditionHelpReturnFocusRef.current = e.currentTarget;
                        setPreconditionHelpSource('file');
                      }}
                    >
                      <span aria-hidden="true">?</span>
                    </button>
                  </span>
                </div>
              </fieldset>
            </div>
          ) : null}

          {showPreconditionEditor ? (
            <div id="schedule-precondition-panel" className="schedule-precondition-panel">
              {preconditionMode === 'keep' ? (
                <p className="schedule-form-help" role="note">
                  {tr('schedules.form.preconditionKeepHelp')}
                </p>
              ) : preconditionMode === 'inline' ? (
                <div className="schedule-form-field">
                  <label className="schedule-precondition-sr-only" htmlFor="schedule-precondition-script">
                    {tr('schedules.form.preconditionInline')}
                  </label>
                  <textarea
                    id="schedule-precondition-script"
                    className="schedule-precondition-editor"
                    value={preconditionScript}
                    onChange={e => { setPreconditionScript(e.target.value); setPreconditionError(null); }}
                    rows={3}
                    spellCheck={false}
                    placeholder={tr('schedules.form.preconditionPlaceholder')}
                  />
                </div>
              ) : (
                <div className="schedule-form-field">
                  <label className="schedule-precondition-sr-only" htmlFor="schedule-precondition-file-path">
                    {tr('schedules.form.preconditionFilePath')}
                  </label>
                  <input
                    id="schedule-precondition-file-path"
                    className="schedule-precondition-file-path"
                    type="text"
                    value={preconditionFilePath}
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={displayedPreconditionError?.startsWith('file_') || undefined}
                    aria-describedby={[
                      'schedule-precondition-file-help',
                      preconditionFileMigrationRequired ? 'schedule-precondition-file-migration' : '',
                      preconditionErrorText ? 'schedule-precondition-error' : '',
                    ].filter(Boolean).join(' ')}
                    placeholder={preconditionFileExamplePath
                      || tr('schedules.form.preconditionFilePlaceholder')}
                    onChange={e => { setPreconditionFilePath(e.currentTarget.value); setPreconditionError(null); }}
                  />
                  <small id="schedule-precondition-file-help" className="schedule-form-help">
                    {preconditionTrustedFileRoot ? (
                      <>
                        {tr('schedules.form.preconditionFileVisibleHelp')}{' '}
                        <code>{preconditionTrustedFileRoot}</code>
                      </>
                    ) : (
                      <span role="status">{tr('schedules.form.preconditionFileRootUnavailable')}</span>
                    )}
                  </small>
                  {preconditionFileMigrationRequired ? (
                    <p
                      id="schedule-precondition-file-migration"
                      className="schedule-precondition-migration"
                      role="note"
                    >
                      {preconditionTrustedFileRoot
                        ? tr('schedules.form.preconditionFileMigration', {
                          root: preconditionTrustedFileRoot,
                        })
                        : tr('schedules.form.preconditionFileMigrationRootUnavailable')}
                    </p>
                  ) : null}
                </div>
              )}

              {preconditionMode !== 'keep' ? (
                <div className="schedule-precondition-test">
                  <div className="schedule-precondition-test-controls">
                    <button
                      type="button"
                      className={`schedule-precondition-test-button${preconditionTestPending ? ' is-loading' : ''}`}
                      disabled={!canTestPrecondition}
                      aria-busy={preconditionTestPending || undefined}
                      aria-describedby="schedule-precondition-test-warning"
                      onClick={() => void handleTestPrecondition()}
                    >
                      {preconditionTestPending
                        ? tr('schedules.form.preconditionTesting')
                        : tr('schedules.form.preconditionTest')}
                    </button>
                    <small id="schedule-precondition-test-warning" className="schedule-form-help">
                      {tr('schedules.form.preconditionTestWarning')}
                    </small>
                  </div>
                  <div
                    className={`schedule-precondition-test-result${preconditionTestResult
                      ? ` is-${preconditionTestResult.outcome}`
                      : ''}`}
                    role="status"
                    aria-live="polite"
                  >
                    {preconditionTestResult ? (
                      <>
                        <span>
                          {preconditionTestResult.outcome === 'pass'
                            ? tr(preconditionTestResult.additionalPrompt
                              ? 'schedules.form.preconditionTestPassedWithPrompt'
                              : 'schedules.form.preconditionTestPassed')
                            : preconditionTestResult.outcome === 'skip'
                              ? tr('schedules.form.preconditionTestSkipped')
                              : [preconditionTestResult.errorCode, preconditionTestResult.error]
                                .filter(Boolean)
                                .join(': ')}
                        </span>
                        {preconditionTestResult.durationMs !== undefined ? (
                          <small>{tr('schedules.form.preconditionTestDuration', {
                            duration: preconditionTestResult.durationMs,
                          })}</small>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {preconditionErrorText ? (
            <small id="schedule-precondition-error" className="schedule-form-error-inline" role="alert">
              {preconditionErrorText}
            </small>
          ) : null}
        </div>

        <fieldset className="schedule-calendar-fields">
          <legend className="schedule-form-label">{tr('schedules.form.calendar')}</legend>
          <label className="schedule-form-field">
            <span className="schedule-form-label">{tr('schedules.form.calendarSelect')}</span>
            <select value={calendar} onChange={e => setCalendar(e.target.value)} disabled={calendarsLoading}>
              <option value="">{tr('schedules.form.calendarNone')}</option>
              {calendar && !calendars.some(option => option.id === calendar) ? (
                <option value={calendar}>{scheduleCalendarLabel(calendar, source?.calendarCheck?.displayNames ?? source?.lastCalendarCheck?.displayNames, locale)}</option>
              ) : null}
              {calendars.map(option => <option key={option.id} value={option.id} disabled={!!option.error}>
                {scheduleCalendarLabel(option.id, option.displayNames, locale)}{option.error ? ` · ${tr('schedules.calendarReason.calendar_invalid')}` : ''}
              </option>)}
            </select>
          </label>
          {calendarMissingOnSelectedBot ? (
            <div className="schedule-form-notice is-warning" role="status">
              <span>{tr('schedules.cloneCalendarMissingNotice')}</span>
              <button type="button" onClick={() => setCalendar('')}>
                {tr('schedules.cloneCalendarClear')}
              </button>
            </div>
          ) : null}
          {calendar ? <>
            <label className="schedule-form-field">
              <span className="schedule-form-label">{tr('schedules.form.calendarDayType')}</span>
              <select value={calendarDayType} onChange={e => setCalendarDayType(e.target.value as 'workday' | 'restday')}>
                <option value="workday">{tr('schedules.calendarDayType.workday')}</option>
                <option value="restday">{tr('schedules.calendarDayType.restday')}</option>
              </select>
            </label>
            {calendars.find(option => option.id === calendar)?.coverage ? <small className="schedule-form-help">
              {tr('schedules.form.calendarCoverage', { start: calendars.find(option => option.id === calendar)!.coverage!.start, end: calendars.find(option => option.id === calendar)!.coverage!.end })}
            </small> : null}
          </> : null}
          {calendarsError ? <div className="schedule-form-help schedule-form-error">{tr('schedules.form.calendarLoadFailed')} <button type="button" onClick={() => setCalendarsReload(value => value + 1)}>{tr('schedules.logs.retry')}</button></div> : null}
          <small className="schedule-form-help">{tr('schedules.form.calendarHelp')}</small>
        </fieldset>
        {switchedBotFromSource && (model.trim() || reasoningEffort) ? (
          <div className="schedule-form-notice is-warning" role="status">
            <span>{tr('schedules.cloneModelBotSwitchedNotice')}</span>
            <button
              type="button"
              onClick={() => {
                setModel('');
                setReasoningEffort('');
              }}
            >
              {tr('schedules.cloneModelReset')}
            </button>
          </div>
        ) : null}
        <label className="schedule-form-field">
          <span className="schedule-form-label">{tr('schedules.form.model')}</span>
          <input
            type="text"
            value={model}
            onChange={e => setModel(e.target.value)}
            placeholder={tr('schedules.form.modelPlaceholder')}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
          <small className="schedule-form-help">{tr('schedules.form.modelHelp')}</small>
        </label>
        <label className="schedule-form-field">
          <span className="schedule-form-label">{tr('schedules.form.reasoningEffort')}</span>
          <select
            value={reasoningEffort}
            onChange={e => setReasoningEffort(e.target.value)}
          >
            <option value="">{tr('schedules.form.reasoningEffortDefault')}</option>
            {SCHEDULE_REASONING_EFFORTS.map(level => (
              <option value={level} key={level}>{level}</option>
            ))}
          </select>
          <small className="schedule-form-help">{tr('schedules.form.reasoningEffortHelp')}</small>
        </label>
        {(model.trim() || reasoningEffort) ? (
          // Model / effort are CLI process launch arguments: only a fire that
          // starts a process can apply them.
          <p className="schedule-form-help">
            {tr(executionPosition === 'new-topic'
              ? 'schedules.form.modelFreshEveryRun'
              : 'schedules.form.modelFirstRunOnly')}
          </p>
        ) : null}
          </div>
        </details>
        </>}
        </div>

        <div className="schedule-form-footer">
        {props.error ? (
          <p className="schedule-form-error">{props.error}</p>
        ) : null}
        <div className="schedule-form-actions">
          <button type="button" className="schedule-form-cancel" onClick={props.onClose}>
            {tr('schedules.form.cancel')}
          </button>
          <button
            type="submit"
            className="schedule-form-submit"
            disabled={props.saving || authorizationPending || (isWecom && !wecomGroup)}
          >
            {submitLabel}
          </button>
        </div>
        </div>
      </form>
      </div>
    </ModalDialog>
    <SchedulePreconditionHelpDialog
      open={open && preconditionHelpSource !== null}
      mode={preconditionMode}
      source={preconditionHelpSource ?? 'inline'}
      trustedFileRoot={preconditionTrustedFileRoot}
      tr={tr}
      returnFocusRef={preconditionHelpReturnFocusRef}
      onClose={() => setPreconditionHelpSource(null)}
      onUseSimple={() => {
        setPreconditionScript(PRECONDITION_SCRIPT_EXAMPLE);
        setPreconditionError(null);
      }}
      onUsePrompt={() => {
        setPreconditionScript(PRECONDITION_PROMPT_EXAMPLE);
        setPreconditionError(null);
      }}
    />
    </>
  );
}

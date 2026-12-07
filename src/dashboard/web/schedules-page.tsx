import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { Cron } from 'croner';
import { scheduleSupportLines } from '../../core/schedule-followup.js';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { ModalDialog } from './modal-dialog.js';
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
import { botNameForAppId, chatDisplayTitle, loadNameMaps, ui } from './ui.js';
import { confirm } from './confirm-modal.js';
import { toast } from './toast.js';
import { fetchGroupsSnapshot, type GroupChat } from './groups-api.js';
import { fetchWorkCalendars, type WorkCalendarOption } from './work-calendars-api.js';

type ScheduleRow = Record<string, any> & {
  id: string;
  chatId?: string;
  chatIds?: string[];
  hasPrecondition?: boolean;
  preconditionEnabled?: boolean;
  preconditionSource?: 'inline' | 'file';
  preconditionScript?: string;
  preconditionFilePath?: string;
  lastStatus?: 'running' | 'ok' | 'error' | 'skipped';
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
};
type ScheduleAction = 'run' | 'pause' | 'resume';
type ActionFeedback = 'success' | 'error' | 'unconfirmed';

type ScheduleMutationReceipt =
  | { kind: 'confirmed' }
  | { kind: 'rejected'; error: string }
  | { kind: 'unconfirmed' };

async function readScheduleMutationReceipt(response: Response): Promise<ScheduleMutationReceipt> {
  const body: { ok?: unknown; error?: unknown } | null = await response.json().catch(() => null);
  if (!response.ok || body?.ok === false) {
    return { kind: 'rejected', error: typeof body?.error === 'string' ? body.error : `HTTP ${response.status}` };
  }
  return { kind: body?.ok === true ? 'confirmed' : 'unconfirmed' };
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

export interface ScheduleFilters {
  q: string;
  kind: string;
  enabledOnly: boolean;
}

export function fmtScheduleDate(s?: string, timeZone?: string): string {
  if (!s) return '—';
  try {
    const d = new Date(s);
    return d.toLocaleString(undefined, timeZone ? { timeZone, timeZoneName: 'short' } : undefined);
  } catch { return s; }
}

export function filterSchedules(rows: ScheduleRow[], filters: ScheduleFilters): ScheduleRow[] {
  const q = filters.q.toLowerCase();
  return rows
    .filter(s => !filters.kind || s.parsed?.kind === filters.kind)
    .filter(s => !filters.enabledOnly || s.enabled)
    .filter(s => !q || JSON.stringify(s).toLowerCase().includes(q))
    .sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      const aN = a.nextRunAt ? Date.parse(a.nextRunAt) : Infinity;
      const bN = b.nextRunAt ? Date.parse(b.nextRunAt) : Infinity;
      return aN - bN;
    });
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
  taskId: string,
  signal: AbortSignal,
): Promise<ScheduleRunHistoryPreview> {
  const response = await fetch(
    `/api/schedules/${encodeURIComponent(taskId)}/logs?limit=${SCHEDULE_RUN_HISTORY_PREVIEW_LIMIT}&offset=0`,
    { signal },
  );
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
      const response = await fetch(
        `/api/schedules/${encodeURIComponent(schedule.id)}/logs?limit=${SCHEDULE_RUN_LOG_PAGE_SIZE}&offset=${offset}`,
        { signal: controller.signal },
      );
      const body = await response.json().catch(() => null) as (ScheduleRunLogPage & { error?: string }) | null;
      if (!response.ok) {
        throw new Error(body?.error || `HTTP ${response.status}`);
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
  const dispatchedTargetCount = selectedTargetResults.filter(
    result => result.outcome === 'model_dispatched',
  ).length;

  function outcomeLabel(outcome: ScheduleRunLogEntry['outcome']): string {
    if (outcome === 'model_dispatched') return tr('schedules.logs.outcomeDispatched');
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
            <p id="schedule-run-log-intro">{tr('schedules.logs.intro')}</p>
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
                        <dt>{tr('schedules.logs.duration')}</dt>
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
                    </dl>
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
                          <p><span>{tr('schedules.logs.errorMessage')}</span><strong>{selected.error}</strong></p>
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

const CRON_TEMPLATES: Array<{ label: string; expr: string }> = [
  { label: '工作日 09:00', expr: '0 9 * * 1-5' },
  { label: '每日 09:00', expr: '0 9 * * *' },
  { label: '每周一 09:00', expr: '0 9 * * 1' },
  { label: '每小时', expr: '0 * * * *' },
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

  // 5 字段 cron：croner 全量校验 + 下次执行预览（在调度器时区计算，避免浏览器时区偏差）
  const parts = s.split(/\s+/);
  if (parts.length === 5 && parts.every(p => /^[\d*\-,/]+$/.test(p))) {
    try {
      const next = new Cron(s, timeZone ? { timezone: timeZone } : undefined).nextRun();
      if (!next) return { ok: false, error: tr('schedules.form.errCron') };
      return { ok: true, preview: fmtScheduleDate(next.toISOString(), timeZone) };
    } catch {
      return { ok: false, error: tr('schedules.form.errCron') };
    }
  }

  // every N(m|h|d) — interval
  let m = s.match(/^every\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i);
  if (m) return { ok: true };

  // N(m|h|d) — one-shot
  m = s.match(/^(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i);
  if (m) {
    const ms = parseInt(m[1], 10) * (DURATION_UNIT_MS[m[2][0].toLowerCase()] ?? 60_000);
    return { ok: true, preview: fmtScheduleDate(new Date(Date.now() + ms).toISOString(), timeZone) };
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

  // 中文自然语言（对齐服务端 parseChineseSchedule 的前缀族，含工作日变体）。
  // `每天` 是早期版本和 /schedule 一直支持的存量写法，不能只接受 `每日`。
  if (/^(每[天日]|每周[一二三四五六日天]|每月\d{1,2}[号日]|每\d+小时|每小时|每\d+分钟|\d+\s*分钟后|\d+\s*小时后|明天|每个?工作日|工作日每[天日])/.test(s)) {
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
): string | undefined {
  if (!preview) return undefined;
  const displayed = scheduleRunHistoryForBackdrop(preview.logs);
  if (displayed.length === 0) return tr('schedules.logs.emptyTitle');
  const counts = countScheduleRunHistory(displayed);
  return tr('schedules.logs.backgroundSummary', {
    shown: displayed.length,
    total: preview.total,
    dispatched: counts.model_dispatched,
    skipped: counts.precondition_skipped + counts.calendar_skipped,
    failed: counts.error,
  });
}

function scheduleChatPresentation(
  schedule: ScheduleRow,
  tr: ReturnType<typeof useT>,
): { summary: string; title: string } | null {
  const chatIds = scheduleTargetChatIds(schedule);
  if (chatIds.length === 0) return null;
  const labels = chatIds.map(chatId => chatDisplayTitle({
    chatId,
    chatDisplayName: schedule.chatId === chatId ? schedule.chatDisplayName : undefined,
  }) ?? chatId);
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
  const title = chatIds.map((chatId, index) => (
    labels[index] === chatId ? chatId : `${labels[index]} · ${chatId}`
  )).join('\n');
  return { summary, title };
}

function ScheduleRowCard(props: {
  schedule: ScheduleRow;
  scheduleTimeZone?: string;
  pending: string | null;
  feedback: Record<string, ActionFeedback>;
  tr: ReturnType<typeof useT>;
  onAction(id: string, op: ScheduleAction): void;
  onOpenLogs(schedule: ScheduleRow, trigger: HTMLButtonElement): void;
  onEdit(schedule: ScheduleRow): void;
  onDelete(schedule: ScheduleRow): void;
}) {
  const { schedule: s, scheduleTimeZone, tr } = props;
  const locale = useDashboardLocale();
  const chatPresentation = scheduleChatPresentation(s, tr);
  const kind = String(s.parsed?.kind ?? 'unknown');
  const toggleOp: ScheduleAction = s.enabled ? 'pause' : 'resume';
  const toggleKey = `${s.id}:${toggleOp}`;
  const runKey = `${s.id}:run`;
  const repeat = formatScheduleRepeat(s.repeat);
  const [runHistory, setRunHistory] = useState<ScheduleRunHistoryPreview | null>(null);
  const displayedRunHistory = runHistory
    ? scheduleRunHistoryForBackdrop(runHistory.logs)
    : [];
  const runHistoryLabel = scheduleRunHistoryLabel(runHistory, tr);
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
    const loadHistory = async (): Promise<void> => {
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      try {
        const preview = await fetchScheduleRunHistoryPreview(s.id, controller.signal);
        if (!disposed && !controller.signal.aborted) setRunHistory(preview);
      } catch (error) {
        if (disposed || controller.signal.aborted) return;
        console.warn(
          `[schedule-run-history] Failed to load task ${s.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };
    void loadHistory();
    const unsubscribe = store.onScheduleRunLogsChanged(taskId => {
      if (taskId === undefined || taskId === s.id) void loadHistory();
    });
    return () => {
      disposed = true;
      activeController?.abort();
      unsubscribe();
    };
  }, [s.id]);

  return (
    <OverviewListItem
      kind="schedule"
      className="schedule-list-row"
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
          <b>{s.name ?? s.id}</b>
          <span className={`schedule-state ${s.enabled ? 'enabled' : 'paused'}`}>
            {s.enabled ? tr('schedules.enabled') : tr('schedules.paused')}
          </span>
        </div>
        <div className="schedule-row-meta">
          <span>{botNameForAppId(s.larkAppId) ?? s.botName ?? s.larkAppId ?? '-'}</span>
          <span>·</span>
          <code>{s.parsed?.display ?? '?'}</code>
        </div>
        <div className="schedule-chip-strip">
          <span>{kind}</span>
          {chatPresentation ? (
            <span
              className="schedule-chat-chip"
              title={chatPresentation.title}
            >
              {tr('schedules.form.chat')}: {chatPresentation.summary}
            </span>
          ) : null}
          <span>{tr('schedules.delivery')}: {placementLabel(s, tr)}</span>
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
          {s.calendar ? <span>{tr('schedules.form.calendar')}: {scheduleCalendarLabel(s.calendar, s.calendarCheck?.displayNames ?? s.lastCalendarCheck?.displayNames, locale)} · {tr(`schedules.calendarDayType.${s.calendarDayType ?? 'workday'}`)} · {tr('schedules.calendarNext')}: {fmtScheduleDate(s.nextEligibleRunAt, scheduleTimeZone)} · {s.calendarCheck?.reason ? tr(`schedules.calendarReason.${s.calendarCheck.reason}`) : ''}</span> : null}
          <span>{tr('schedules.next')}: {fmtScheduleDate(s.nextRunAt, scheduleTimeZone)}</span>
          <span>{tr('schedules.last')}: {fmtScheduleDate(s.lastRunAt, scheduleTimeZone)}</span>
          {scheduleSupportLines(s, locale).slice(1).map(line => <span key={line} className="schedule-support-detail">{line}</span>)}
          {repeat !== null ? <span>{tr('schedules.repeat')}: {repeat}</span> : null}
        </div>
      </OverviewListMain>
      <OverviewListTail>
        <div className="schedule-actions">
          <ActionButton
            op="run"
            label={s.lastStatus === 'running' ? tr('schedules.running') : tr('schedules.runNow')}
            pending={props.pending === runKey}
            disabled={s.lastStatus === 'running'}
            feedback={props.feedback[runKey] ?? null}
            onClick={() => props.onAction(s.id, 'run')}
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
          <ScheduleEnabledSwitch
            checked={Boolean(s.enabled)}
            pending={props.pending === toggleKey}
            feedback={props.feedback[toggleKey] ?? null}
            tr={tr}
            onClick={() => props.onAction(s.id, toggleOp)}
          />
          <button
            type="button"
            className="schedule-action-button schedule-edit-button"
            onClick={() => props.onEdit(s)}
            title={tr('schedules.edit')}
          >
            <span className="schedule-action-label">{tr('schedules.edit')}</span>
          </button>
          <button
            type="button"
            className="schedule-action-button schedule-delete-button"
            onClick={() => props.onDelete(s)}
            title={tr('schedules.delete')}
          >
            <span className="schedule-action-label">{tr('schedules.delete')}</span>
          </button>
        </div>
      </OverviewListTail>
    </OverviewListItem>
  );
}

export function SchedulesPage() {
  const tr = useT();
  const { scheduleRows, scheduleTimeZone, schedulesReady } = useStoreSelector(snapshot => ({
    scheduleRows: [...snapshot.schedules.values()] as ScheduleRow[],
    scheduleTimeZone: snapshot.scheduleTimeZone,
    schedulesReady: snapshot.schedulesReady,
  }));
  const [filters, setFilters] = useState<ScheduleFilters>({ q: '', kind: '', enabledOnly: false });
  const [pending, setPending] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Record<string, ActionFeedback>>({});
  const feedbackTimers = useRef(new Map<string, number>());
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<ScheduleRow | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  // 每次打开表单时递增，强制 ScheduleFormModal 重挂载以重置全部表单状态
  const [formNonce, setFormNonce] = useState(0);
  const formGeneration = useRef(0);
  const savesInFlight = useRef(new Set<string | null>());
  const [savingScheduleIds, setSavingScheduleIds] = useState<ReadonlySet<string | null>>(new Set());
  const [bots, setBots] = useState<ScheduleBotOption[]>([]);
  const [, setNameMapsVersion] = useState(0);
  const [logSchedule, setLogSchedule] = useState<ScheduleRow | null>(null);
  const logTriggerRef = useRef<HTMLButtonElement | null>(null);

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

  const rows = useMemo(
    () => filterSchedules(scheduleRows, filters),
    [scheduleRows, filters],
  );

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

  async function runAction(id: string, op: ScheduleAction): Promise<void> {
    const key = `${id}:${op}`;
    const startedAt = performance.now();
    let nextFeedback: ActionFeedback = 'success';
    setPending(key);
    try {
      const r = await fetch(`/api/schedules/${encodeURIComponent(id)}/${op}`, { method: 'POST' });
      const receipt = await readScheduleMutationReceipt(r);
      if (receipt.kind === 'rejected') nextFeedback = 'error';
      if (receipt.kind === 'unconfirmed') {
        nextFeedback = 'unconfirmed';
        toast(tr('schedules.mutationUnconfirmed'), { kind: 'warning' });
      }
    } catch {
      nextFeedback = 'unconfirmed';
      toast(tr('schedules.mutationUnconfirmed'), { kind: 'warning' });
    } finally {
      if (op === 'run') {
        const remaining = RUN_ACTION_MIN_PENDING_MS - (performance.now() - startedAt);
        if (remaining > 0) await delay(remaining);
      }
      showFeedback(key, nextFeedback);
      setPending(cur => cur === key ? null : cur);
    }
  }

  function openCreate(): void {
    openForm(null);
  }

  function openEdit(s: ScheduleRow): void {
    openForm(s);
  }

  function openForm(row: ScheduleRow | null): void {
    setEditing(row);
    setFormError(null);
    setFormNonce(++formGeneration.current);
    setFormOpen(true);
  }

  function closeForm(): void {
    formGeneration.current += 1;
    setFormOpen(false);
  }

  function openLogs(s: ScheduleRow, trigger: HTMLButtonElement): void {
    logTriggerRef.current = trigger;
    setLogSchedule(s);
  }

  async function handleDelete(s: ScheduleRow): Promise<void> {
    const ok = await confirm({
      title: tr('schedules.delete'),
      message: tr('schedules.deleteConfirm'),
      danger: true,
      confirmLabel: tr('schedules.delete'),
    });
    if (!ok) return;
    const key = `${s.id}:delete`;
    setPending(key);
    try {
      const r = await fetch(`/api/schedules/${encodeURIComponent(s.id)}`, { method: 'DELETE' });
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
      setPending(cur => cur === key ? null : cur);
    }
  }

  async function handleSubmit(data: {
    name: string; schedule: string; prompt: string;
    preconditionEnabled?: boolean;
    preconditionScript?: string | null;
    preconditionFilePath?: string;
    silent: boolean;
    executionPosition: 'top-level' | 'topic' | 'new-topic' | 'task';
    rootMessageId: string;
    topicTitle: string;
    updateExecutionPosition: boolean;
    chatIds: string[]; larkAppId: string;
    model: string; reasoningEffort: string; calendar: string; calendarDayType: 'workday' | 'restday';
  }): Promise<void> {
    const generation = formGeneration.current;
    const saveKey = editing?.id ?? null;
    if (!formOpen || savesInFlight.current.has(saveKey)) return;
    savesInFlight.current.add(saveKey);
    setSavingScheduleIds(new Set(savesInFlight.current));
    setFormError(null);
    try {
      const url = editing ? `/api/schedules/${encodeURIComponent(editing.id)}` : '/api/schedules';
      const method = editing ? 'PATCH' : 'POST';
      // The owning bot remains immutable after creation. Target groups are
      // editable and are always submitted as an array, including single-group
      // tasks, so the server can preserve one consistent update path.
      const payload = editing
        ? {
            name: data.name,
            schedule: data.schedule,
            prompt: data.prompt,
            silent: data.silent,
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
            calendar: data.calendar || null,
            calendarDayType: data.calendar ? data.calendarDayType : null,
            model: data.model,
            reasoningEffort: data.reasoningEffort,
          };
      const r = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const receipt = await readScheduleMutationReceipt(r);
      // 代际守卫只阻止旧回执写入「当前」表单（关闭后重开的新草稿）；
      // 请求并未被取消，旧操作自身的全局结果反馈仍要发出——用户取消的只是表单。
      const isCurrentGeneration = generation === formGeneration.current;
      if (receipt.kind === 'unconfirmed') {
        if (isCurrentGeneration) {
          setFormError(tr('schedules.form.saveUnconfirmed'));
        } else {
          toast(tr('schedules.mutationUnconfirmed'), { kind: 'warning' });
        }
        return;
      }
      if (receipt.kind === 'rejected') {
        const error = receipt.error;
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
      if (isCurrentGeneration) closeForm();
      toast(
        editing ? tr('schedules.saved') : tr('schedules.createDone'),
        { kind: 'success' },
      );
    } catch {
      if (generation === formGeneration.current) {
        setFormError(tr('schedules.form.saveUnconfirmed'));
      } else {
        toast(tr('schedules.mutationUnconfirmed'), { kind: 'warning' });
      }
    } finally {
      savesInFlight.current.delete(saveKey);
      setSavingScheduleIds(new Set(savesInFlight.current));
    }
  }

  return (
    <section className="page schedules-page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">{tr('nav.schedules')}</p>
          <h1>{tr('schedules.title')}</h1>
        </div>
        <CreateActionButton data-action="create-schedule" onClick={openCreate} disabled={!schedulesReady || bots.length === 0}>{tr('schedules.create')}</CreateActionButton>
      </div>
      <form id="sched-filters" className="filters dashboard-toolbar">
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
        <label className="filter-toggle">
          <input
            type="checkbox"
            name="enabled"
            checked={filters.enabledOnly}
            onChange={event => {
              const enabledOnly = event.currentTarget.checked;
              setFilters(f => ({ ...f, enabledOnly }));
            }}
          />
          <span className="filter-toggle-label">{tr('schedules.enabledOnly')}</span>
          <span className="filter-toggle-switch" aria-hidden="true" />
        </label>
        <span className="schedules-toolbar-spacer" aria-hidden="true" />
        <span className="schedules-toolbar-count">{rows.length}/{scheduleRows.length}</span>
      </form>
      <section className="overview-block schedules-list-section">
        <div className="schedules-list-wrap">
          {!schedulesReady ? (
            <div id="schedules-tbody" className="empty schedules-list-empty" role="status">{tr('common.loading')}</div>
          ) : rows.length === 0 ? (
            <div id="schedules-tbody" className="empty schedules-list-empty">{tr('schedules.empty')}</div>
          ) : (
            <OverviewList id="schedules-tbody" className="schedules-list">
              {rows.map(s => (
                <ScheduleRowCard
                  key={s.id}
                  schedule={s}
                  scheduleTimeZone={scheduleTimeZone}
                  pending={pending}
                  feedback={feedback}
                  tr={tr}
                  onAction={(id, op) => void runAction(id, op)}
                  onOpenLogs={openLogs}
                  onEdit={openEdit}
                  onDelete={s => void handleDelete(s)}
                />
              ))}
            </OverviewList>
          )}
        </div>
      </section>
      <ScheduleRunLogDialog
        open={logSchedule !== null}
        schedule={logSchedule}
        scheduleTimeZone={scheduleTimeZone}
        tr={tr}
        returnFocusRef={logTriggerRef}
        onClose={() => setLogSchedule(null)}
      />
      <ScheduleFormModal
        key={`${editing?.id ?? 'new'}-${formNonce}`}
        open={formOpen}
        editing={editing}
        saving={savingScheduleIds.has(editing?.id ?? null)}
        error={formError}
        bots={bots}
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
      <span className="schedule-action-label">{actionLabel(props.op, props.label, props.pending, props.feedback, tr)}</span>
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
}

export function ScheduleFormModal(props: {
  open: boolean;
  editing: ScheduleRow | null;
  saving?: boolean;
  error: string | null;
  bots: ScheduleBotOption[];
  scheduleTimeZone?: string;
  tr: ReturnType<typeof useT>;
  onClose(): void;
  onSubmit(data: ScheduleFormData): void;
}) {
  const { editing, tr, bots, open, scheduleTimeZone } = props;
  const scheduleInputId = useId();
  const scheduleDescriptionId = `${scheduleInputId}-description`;
  const locale = useDashboardLocale();
  const chatPickerRef = useRef<HTMLDivElement | null>(null);
  const chatPickerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const chatSearchRef = useRef<HTMLInputElement | null>(null);
  const preconditionHelpReturnFocusRef = useRef<HTMLButtonElement | null>(null);
  const [preconditionHelpSource, setPreconditionHelpSource] = useState<PreconditionHelpSource | null>(null);
  const [name, setName] = useState(editing?.name ?? '');
  const [schedule, setSchedule] = useState(editing?.schedule ?? '');
  const [prompt, setPrompt] = useState(editing?.prompt ?? '');
  const initialPrecondition = schedulePreconditionEditorInitialState(editing);
  const hasExistingPrecondition = initialPrecondition.hasExisting;
  const initialPreconditionEnabled = initialPrecondition.enabled;
  const [preconditionEnabled, setPreconditionEnabled] = useState(
    initialPreconditionEnabled,
  );
  const [preconditionMode, setPreconditionMode] = useState<PreconditionEditMode>(
    initialPrecondition.mode,
  );
  const [preconditionScript, setPreconditionScript] = useState(initialPrecondition.script);
  const [preconditionFilePath, setPreconditionFilePath] = useState(initialPrecondition.filePath);
  const [preconditionError, setPreconditionError] = useState<SchedulePreconditionFormError | null>(null);
  const [preconditionTestPending, setPreconditionTestPending] = useState(false);
  const [preconditionTestResult, setPreconditionTestResult] = useState<SchedulePreconditionTestResult | null>(null);
  const preconditionTestRunningRef = useRef(false);
  const preconditionTestRevisionRef = useRef(0);
  const [silent, setSilent] = useState(editing?.silent === true);
  const [calendar, setCalendar] = useState(editing?.calendar ?? '');
  const [calendarDayType, setCalendarDayType] = useState<'workday' | 'restday'>(editing?.calendarDayType ?? 'workday');
  const [calendars, setCalendars] = useState<WorkCalendarOption[]>([]);
  const [calendarsLoading, setCalendarsLoading] = useState(false);
  const [calendarsError, setCalendarsError] = useState(false);
  const [calendarsReload, setCalendarsReload] = useState(0);
  const [model, setModel] = useState(editing?.model ?? '');
  const [reasoningEffort, setReasoningEffort] = useState<string>(editing?.reasoningEffort ?? '');
  const [executionPosition, setExecutionPosition] = useState<'top-level' | 'topic' | 'new-topic' | 'task'>(
    () => initialScheduleEditPosition(editing),
  );
  const initialChatIds = scheduleTargetChatIds(editing);
  const initialTopicChatId = editing
    && (scheduleExecutionPlacement(editing) === 'thread' || scheduleExecutionPlacement(editing) === 'task')
    ? initialChatIds[0] ?? ''
    : '';
  const [rootMessageId, setRootMessageId] = useState(editing?.rootMessageId ?? '');
  const [topicTitle, setTopicTitle] = useState(editing?.topicTitle ?? '');
  const [chatIds, setChatIds] = useState(initialChatIds);
  const [larkAppId, setLarkAppId] = useState(editing?.larkAppId ?? bots[0]?.larkAppId ?? '');
  const [groups, setGroups] = useState<GroupChat[]>([]);
  const [groupsLoading, setGroupsLoading] = useState(true);
  const [groupsLoadError, setGroupsLoadError] = useState(false);
  const [groupsReloadNonce, setGroupsReloadNonce] = useState(0);
  const [chatQuery, setChatQuery] = useState('');
  const [chatPickerOpen, setChatPickerOpen] = useState(false);
  const [touched, setTouched] = useState(false);
  const [scheduleTouched, setScheduleTouched] = useState(false);
  const localDelivery = editing?.deliver === 'local';
  const hasDynamicTopicTitle = SCHEDULE_TOPIC_TITLE_RUNTIME_TEMPLATE.test(topicTitle);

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

  // 创建和编辑都拉取群列表（30s 缓存，与 Groups 等入口共享），这样编辑时
  // 可以改选同一 Bot 已加入的其它群；Bot 本身仍保持不可变。
  useEffect(() => {
    if (!open || localDelivery) return;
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
  }, [open, localDelivery, groupsReloadNonce]);

  // If the modal opened before /api/bots resolved, default to the first bot
  // once it arrives so the submit button doesn't stay permanently disabled.
  useEffect(() => {
    if (!editing && !larkAppId && bots.length > 0) {
      setLarkAppId(bots[0].larkAppId);
    }
  }, [editing, larkAppId, bots]);

  const check = useMemo(
    () => checkSchedule(schedule, tr, scheduleTimeZone),
    [schedule, tr, scheduleTimeZone],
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

  // 创建时切换 Bot 后只保留新 Bot 已加入的群。编辑时 Bot 不可变，并且任务
  // 的既有未知目标必须保留，避免 roster 暂时缺失导致一次普通保存意外删群。
  useEffect(() => {
    if (editing || !larkAppId || !groupsHaveMembership || chatIds.length === 0) return;
    const allowed = new Set(groupOptions.map(group => group.chatId));
    const nextChatIds = chatIds.filter(chatId => allowed.has(chatId));
    if (nextChatIds.length !== chatIds.length) updateChatSelection(nextChatIds);
  }, [editing, larkAppId, groupsHaveMembership, groupOptions, chatIds]);

  const selectedUnknownChatIds = chatIds.filter(
    chatId => !groupOptions.some(group => group.chatId === chatId),
  );
  const selectorOptions: Array<GroupChat & { retained?: boolean }> = [
    ...groupOptions,
    ...selectedUnknownChatIds.map(chatId => ({ chatId, memberBots: [], retained: true })),
  ];
  const normalizedChatQuery = chatQuery.trim().toLocaleLowerCase();
  const visibleSelectorOptions = normalizedChatQuery
    ? selectorOptions.filter(group => (
        group.chatId.toLocaleLowerCase().includes(normalizedChatQuery)
        || (group.name ?? chatDisplayTitle({
          chatId: group.chatId,
          chatDisplayName: editing?.chatId === group.chatId ? editing.chatDisplayName : undefined,
        }) ?? '')
          .toLocaleLowerCase()
          .includes(normalizedChatQuery)
      ))
    : selectorOptions;

  const selectedChatLabels = chatIds.map(chatId => (
    selectorOptions.find(group => group.chatId === chatId)?.name
    ?? chatDisplayTitle({
      chatId,
      chatDisplayName: editing?.chatId === chatId ? editing.chatDisplayName : undefined,
    })
    ?? chatId
  ));
  const scheduleInvalid = scheduleTouched && !check.ok;
  const schedulePreview = check.ok ? check.preview : undefined;
  const nameMissing = touched && !name.trim();
  const promptMissing = touched && !prompt.trim();
  const chatMissing = touched && !localDelivery && chatIds.length === 0;
  const chatBindingChanged = chatIds.length !== initialChatIds.length
    || chatIds.some((chatId, index) => chatId !== initialChatIds[index]);
  const chatCountInvalid = !localDelivery && chatIds.length > MAX_SCHEDULE_TARGET_CHATS
    && (!editing || chatBindingChanged);
  const topicChatCountInvalid = !localDelivery
    && executionPosition === 'topic'
    && chatIds.length > 1;
  const taskChatCountInvalid = !localDelivery
    && executionPosition === 'task'
    && chatIds.length > 1;
  const rootMissing = touched
    && !localDelivery
    && executionPosition === 'topic'
    && chatIds.length === 1
    && !rootMessageId.trim();
  const selectedBot = bots.find(bot => bot.larkAppId === larkAppId);
  // A saved task tests in its stored directory; a new one lets the daemon resolve
  // the directory from the primary target chat, as task creation will.
  const preconditionWorkingDir = editing
    && typeof editing.workingDir === 'string'
    && editing.workingDir.length > 0
    ? editing.workingDir
    : '';
  const preconditionChatId = editing ? undefined : chatIds[0];
  const preconditionTrustedFileRoot = typeof selectedBot?.schedulePreconditionFileRoot === 'string'
    ? selectedBot.schedulePreconditionFileRoot.trim()
    : '';
  const preconditionFileExamplePath = schedulePreconditionFileExamplePath(preconditionTrustedFileRoot);
  const trimmedPreconditionFilePath = preconditionFilePath.trim();
  const preconditionFileSourceChanged = !hasExistingPrecondition
    || initialPrecondition.mode !== 'file'
    || trimmedPreconditionFilePath !== initialPrecondition.filePath.trim();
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
    && initialPrecondition.mode === 'file'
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
    && Boolean(editing ? preconditionWorkingDir : preconditionChatId)
    && !preconditionTestPending;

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
      const source = preconditionMode === 'inline'
        ? { kind: 'inline' as const, script: preconditionScript }
        : { kind: 'file' as const, path: trimmedPreconditionFilePath };
      const response = await fetch('/api/schedules/precondition/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(editing
          ? { larkAppId, workingDir: preconditionWorkingDir, source }
          : { larkAppId, chatId: preconditionChatId, source }),
      });
      const body = await response.json().catch(() => ({}));
      if (requestRevision !== preconditionTestRevisionRef.current) return;
      if (!response.ok || body?.ok !== true || !['pass', 'skip'].includes(body?.result)) {
        setPreconditionTestResult({
          outcome: 'error',
          errorCode: typeof body?.errorCode === 'string' ? body.errorCode : `HTTP ${response.status}`,
          error: (editing ? undefined : scheduleWorkingDirErrorText(body?.errorCode, tr))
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

  function handleSubmit(e: React.FormEvent): void {
    e.preventDefault();
    if (props.saving) return;
    setTouched(true);
    setScheduleTouched(true);
    // 必填内联校验：不静默 return，每个缺字段都有可见红提示
    if (!editing && !larkAppId) return;
    if (!name.trim() || !prompt.trim()) return;
    if (!localDelivery && chatIds.length === 0) return;
    if (chatCountInvalid) return;
    if (!localDelivery && executionPosition === 'topic' && chatIds.length !== 1) return;
    if (!localDelivery && executionPosition === 'topic' && !rootMessageId.trim()) return;
    if (!localDelivery && executionPosition === 'task' && chatIds.length !== 1) return;
    if (!canSubmitSchedule(schedule, editing?.schedule, tr, scheduleTimeZone)) return;
    const precondition = buildSchedulePreconditionFormFields({
      hasExisting: hasExistingPrecondition,
      initialEnabled: initialPreconditionEnabled,
      initialMode: initialPrecondition.mode,
      initialScript: initialPrecondition.script,
      initialFilePath: initialPrecondition.filePath,
      trustedFileRoot: preconditionTrustedFileRoot,
      enabled: preconditionEnabled,
      mode: preconditionMode,
      script: preconditionScript,
      filePath: preconditionFilePath,
    });
    if (!precondition.ok) {
      setPreconditionError(precondition.error);
      return;
    }
    setPreconditionError(null);
    props.onSubmit({
      name: name.trim(),
      schedule: schedule.trim(),
      prompt,
      ...precondition.fields,
      silent,
      executionPosition,
      rootMessageId: rootMessageId.trim(),
      topicTitle: topicTitle.trim(),
      updateExecutionPosition: !localDelivery,
      chatIds,
      larkAppId,
      calendar: calendar.trim(),
      calendarDayType,
      model: model.trim(),
      reasoningEffort,
    });
  }

  return (
    <>
    <ModalDialog
      open={open}
      className="schedule-form-dialog"
      onClose={props.onClose}
      // 打开后聚焦首个输入（Esc/遮罩点击走 onClose）
      onOpen={dialog => dialog.querySelector<HTMLElement>('input[name="name"]')?.focus()}
    >
      <div className="schedule-form-dialog-content">
      <h2>{editing ? tr('schedules.edit') : tr('schedules.create')}</h2>
      <form onSubmit={handleSubmit} className="schedule-form" noValidate>
        {!editing ? (
          <label className="schedule-form-field">
            <span className="schedule-form-label">{tr('schedules.form.bot')}</span>
            <select
              value={larkAppId}
              onChange={e => setLarkAppId(e.target.value)}
              required
            >
              {bots.map(b => (
                <option key={b.larkAppId} value={b.larkAppId}>
                  {b.botName ?? b.larkAppId}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <div className="schedule-form-field">
            <span className="schedule-form-label">{tr('schedules.form.bot')}</span>
            <div className="schedule-form-readonly">
              <strong>{bots.find(bot => bot.larkAppId === larkAppId)?.botName
                ?? editing.botName
                ?? larkAppId}</strong>
              <code>{larkAppId}</code>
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
          </label>
          <div className="schedule-templates" role="group" aria-label={tr('schedules.form.templates')}>
            {CRON_TEMPLATES.map(t => (
              <button
                key={t.expr}
                type="button"
                className={`schedule-template-chip${schedule === t.expr ? ' is-active' : ''}`}
                onClick={() => { setSchedule(t.expr); setScheduleTouched(true); }}
              >
                {t.label}
              </button>
            ))}
          </div>
          <input
            id={scheduleInputId}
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
            <small id={scheduleDescriptionId} className="schedule-form-preview">✓ {tr('schedules.form.nextRun')}：{schedulePreview}</small>
          ) : (
            <small id={scheduleDescriptionId} className="schedule-form-help">
              {tr(check.ok && check.usesHostClock ? 'schedules.form.hostClockHelp' : 'schedules.form.scheduleHelp')}
            </small>
          )}
        </div>
        <label className="schedule-form-field">
          <span className="schedule-form-label">{tr('schedules.form.prompt')} <i className="req" aria-hidden="true">*</i></span>
          <textarea
            value={prompt}
            onChange={e => setPrompt(e.target.value)}
            rows={4}
            required
            aria-invalid={promptMissing || undefined}
          />
          {promptMissing ? (
            <small className="schedule-form-error-inline">{tr('schedules.form.errPromptRequired')}</small>
          ) : (
            <small className="schedule-form-help">{tr('schedules.form.promptHelp')}</small>
          )}
        </label>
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

          {hasExistingPrecondition && initialPrecondition.mode === 'keep' ? (
            <p className="schedule-precondition-status" role="status">
              {tr('schedules.form.preconditionUnavailableHelp')}
            </p>
          ) : null}

          {preconditionEnabled || hasExistingPrecondition ? (
            <div className="schedule-precondition-toolbar">
              <fieldset className="schedule-precondition-source">
                <legend className="schedule-precondition-sr-only">{tr('schedules.form.preconditionSource')}</legend>
                <div className="schedule-form-radio-group">
                  {initialPrecondition.mode === 'keep' ? (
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

          {preconditionEnabled || hasExistingPrecondition ? (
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
        {!localDelivery ? (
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
                title={selectedChatLabels.join('\n')}
                onClick={() => setChatPickerOpen(value => !value)}
              >
                <span className="schedule-chat-picker-summary">
                  {selectedChatLabels.length > 0
                    ? selectedChatLabels.join('、')
                    : tr('schedules.form.chatSelectPlaceholder')}
                </span>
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
                      const displayName = group.name ?? chatDisplayTitle({
                        chatId: group.chatId,
                        chatDisplayName: editing?.chatId === group.chatId
                          ? editing.chatDisplayName
                          : undefined,
                      });
                      return (
                        <label
                          key={group.chatId}
                          className={`schedule-chat-option${group.retained ? ' is-retained' : ''}`}
                          title={displayName ? `${displayName} · ${group.chatId}` : group.chatId}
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
                            <strong>{displayName ?? group.chatId}</strong>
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
            <span className="schedule-form-label">{tr('schedules.form.deliver')}</span>
            <div className="schedule-form-radio-group">
              <label>
                <input
                  type="radio"
                  name="executionPosition"
                  value="top-level"
                  checked={executionPosition === 'top-level'}
                  onChange={() => updateExecutionPosition('top-level')}
                />
                {tr('schedules.deliveryTopLevel')}
              </label>
              <label>
                <input
                  type="radio"
                  name="executionPosition"
                  value="topic"
                  checked={executionPosition === 'topic'}
                  onChange={() => updateExecutionPosition('topic')}
                />
                {tr('schedules.deliveryThread')}
              </label>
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
              <label title={chatIds.length > 1 ? tr('schedulePos.webTaskMultiChatUnsupported') : undefined}>
                <input
                  type="radio"
                  name="executionPosition"
                  value="task"
                  checked={executionPosition === 'task'}
                  disabled={chatIds.length > 1}
                  onChange={() => updateExecutionPosition('task')}
                />
                {tr('schedulePos.webTaskLabel')}
              </label>
            </div>
            <small className="schedule-form-help">
              {executionPosition === 'top-level'
                ? tr('schedules.form.topLevelHelp')
                : executionPosition === 'topic'
                  ? tr('schedules.form.topicHelp')
                  : executionPosition === 'task'
                    ? tr('schedulePos.webTaskHint')
                    : tr('schedules.form.newTopicHelp')}
            </small>
          </div>
        )}
        {!localDelivery && executionPosition === 'topic' ? (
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
            {tr(hasDynamicTopicTitle
              ? 'schedules.form.silentDynamicTitleConflict'
              : 'schedules.form.silentNewTopicConflict')}
          </p>
        ) : null}
        <fieldset className="schedule-calendar-fields">
          <legend className="schedule-form-label">{tr('schedules.form.calendar')}</legend>
          <label className="schedule-form-field">
            <span className="schedule-form-label">{tr('schedules.form.calendarSelect')}</span>
            <select value={calendar} onChange={e => setCalendar(e.target.value)} disabled={calendarsLoading}>
              <option value="">{tr('schedules.form.calendarNone')}</option>
              {calendar && !calendars.some(option => option.id === calendar) ? (
                <option value={calendar}>{scheduleCalendarLabel(calendar, editing?.calendarCheck?.displayNames ?? editing?.lastCalendarCheck?.displayNames, locale)}</option>
              ) : null}
              {calendars.map(option => <option key={option.id} value={option.id} disabled={!!option.error}>
                {scheduleCalendarLabel(option.id, option.displayNames, locale)}{option.error ? ` · ${tr('schedules.calendarReason.calendar_invalid')}` : ''}
              </option>)}
            </select>
          </label>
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
            disabled={props.saving}
          >
            {props.saving ? tr('schedules.saving') : editing ? tr('schedules.form.save') : tr('schedules.form.create')}
          </button>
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

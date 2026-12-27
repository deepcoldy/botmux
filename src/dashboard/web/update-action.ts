import type { ConfirmOptions } from './confirm-modal.js';

export type BotmuxUpdatePhase = 'updating' | 'restarting';

export interface BotmuxUpdateResult {
  oldVersion: string;
  newVersion: string;
  changed: boolean;
  restarted: boolean;
  /** Populated when the update succeeded but the restart handoff failed. */
  restartError?: string;
  /** The restart POST may have reached the host; observe reconnection first. */
  restartUnconfirmed?: boolean;
  /** True when a restart was already in progress (another driver claimed the lease). */
  alreadyScheduled?: boolean;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Decide whether a successful `/api/update/run` response requires a restart to
 * take effect. A restart is needed when the server explicitly says so
 * (`restartRequired` — set for local-dev, whose build regenerates dist/ even
 * when HEAD didn't move) OR when the installed version changed (the generic
 * npm/pnpm/bun path, which sends no `restartRequired`). Pure so the Settings
 * update flow can be regression-tested without rendering the component.
 */
export function updateResponseNeedsRestart(
  body: { restartRequired?: unknown; changed?: unknown },
): boolean {
  return body.restartRequired === true || body.changed === true;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalText(value: unknown): boolean {
  return value == null || typeof value === 'string';
}

/** Validate fields read directly by the two version controls. Optional metadata
 * from newer daemons is not required to show an older version snapshot. Every
 * field that reaches a React child, a template-literal key, or i18n
 * interpolation is type-checked: a value like `{ toString: null }` passes a
 * mere truthiness check but throws "Cannot convert object to primitive value"
 * when coerced, which would crash the very card this guard keeps usable. */
export function hasDashboardVersionData(value: unknown): boolean {
  if (!isObject(value) || typeof value.current !== 'string' || !value.current.trim()
    || typeof value.behind !== 'boolean'
    || !optionalText(value.latest) || !optionalText(value.runningDaemonRestartHint)
    || !optionalText(value.sourceReleaseBackup) || !optionalText(value.updateCommand)
    || (value.versionLookupOk != null && typeof value.versionLookupOk !== 'boolean')
    || !isObject(value.node) || typeof value.node.ok !== 'boolean'
    || !optionalText(value.node.version)
    || (value.node.required != null && typeof value.node.required !== 'number' && typeof value.node.required !== 'string')
    || !isObject(value.installs) || typeof value.installs.multiple !== 'boolean') return false;

  const capabilities = ['updateSupported', 'rollbackSupported', 'localDevInstall', 'localDevUpdatable',
    'sourceReleaseAvailable', 'sourceReleasePending'];
  return capabilities.every(key => value[key] == null || typeof value[key] === 'boolean')
    && Array.isArray(value.installs.entries)
    && value.installs.entries.every(entry => isObject(entry)
      && typeof entry.binPath === 'string' && optionalText(entry.root))
    && (value.cliUpdates == null || (Array.isArray(value.cliUpdates)
      && value.cliUpdates.every(entry => isObject(entry)
        && (entry.cliId === 'codex' || entry.cliId === 'claude-code'
          || entry.cliId === 'antigravity' || entry.cliId === 'cursor')
        && (typeof entry.runtimeId === 'string' || entry.runtimeId === undefined)
        && optionalText(entry.displayName)
        && optionalText(entry.binPath) && optionalText(entry.updateCommand)
        && optionalText(entry.current) && optionalText(entry.latest))));
}

async function responseBody(response: Response): Promise<Record<string, unknown>> {
  const body = await response.json().catch(() => null);
  return body && typeof body === 'object' ? body as Record<string, unknown> : {};
}

function responseError(response: Response, body: Record<string, unknown>): Error & { code?: string } {
  const detail = body.detail ?? body.error;
  const error = new Error(typeof detail === 'string' ? detail : `HTTP ${response.status}`) as Error & { code?: string };
  // Machine-readable code so callers can special-case 409 update_in_flight
  // (join/observe the running update) without matching on message text.
  if (typeof body.error === 'string') error.code = body.error;
  return error;
}

function unknownUpdateResult(): Error & { code: string } {
  return Object.assign(new Error('The update result could not be confirmed. Check its status before updating again.'), {
    code: 'update_result_unknown',
  });
}

async function readUpdateResponse(fetchImpl: FetchLike, path: string, init: RequestInit, signal?: AbortSignal): Promise<{
  response: Response;
  body: Record<string, unknown>;
}> {
  if (signal?.aborted) throw unknownUpdateResult();
  const attempt = new AbortController();
  let rejectRequest: ((error: Error) => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = (): void => { attempt.abort(); rejectRequest?.(new Error('Request cancelled')); };
  signal?.addEventListener('abort', abort, { once: true });
  const bounded = new Promise<never>((_resolve, reject) => {
    rejectRequest = reject;
    timer = setTimeout(() => { attempt.abort(); reject(new Error('Request timed out')); }, 15_000);
  });
  try {
    return await Promise.race([
      Promise.resolve().then(() => fetchImpl(path, { ...init, signal: attempt.signal })).then(async response => ({
        response, body: await responseBody(response.clone()),
      })),
      bounded,
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

/** Start once and read the result by ID. Lost acknowledgements (gateway 504 or
 * disconnected clients) never cause another installation POST. Older backends
 * ignore the query and their completed synchronous response still works. */
export async function fetchBotmuxUpdate(fetchImpl: FetchLike, init: RequestInit = { method: 'POST' }): Promise<Response> {
  // getRandomValues is also available on private-network HTTP dashboards,
  // where randomUUID requires a secure context.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  const requestedId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  let operationId: string = requestedId;
  const controller = new AbortController();
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let delayTimer: ReturnType<typeof setTimeout> | undefined;
  let finishDelay: (() => void) | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    deadlineTimer = setTimeout(() => {
      controller.abort();
      reject(unknownUpdateResult());
    }, 10 * 60_000);
  });
  const request = (path: string, options: RequestInit = {}) => readUpdateResponse(fetchImpl, path, options, controller.signal);
  const run = async (): Promise<Response> => {
    let acknowledgement: Awaited<ReturnType<typeof request>> | undefined;
    try { acknowledgement = await request(`/api/update/run?async=1&operationId=${requestedId}`, init); }
    catch { /* The POST may have reached the host. Query that ID only. */ }
    if (acknowledgement) {
      const { response, body } = acknowledgement;
      if (response.status === 202 && body.ok === true && typeof body.operationId === 'string') {
        operationId = body.operationId;
      } else if (![408, 502, 503, 504].includes(response.status)
        || body.error === 'version_lookup_failed' || body.error === 'update_operation_capacity') {
        return response;
      }
    }
    while (!controller.signal.aborted) {
      try {
        const { response: status, body } = await request(`/api/update/operations/${encodeURIComponent(operationId)}`, { cache: 'no-store' });
        if (status.ok && body.ok === true && body.operationId === operationId && body.state === 'completed') {
          if (!isObject(body.result) || !Number.isInteger(body.result.status)
            || Number(body.result.status) < 200 || Number(body.result.status) > 599 || !isObject(body.result.body)) {
            throw new Error('Invalid update response');
          }
          return Response.json(body.result.body, { status: Number(body.result.status) });
        }
        if (status.status === 401 || status.status === 403) throw unknownUpdateResult();
      } catch (error) {
        if (error instanceof Error && error.message === 'Invalid update response') throw error;
        // Auth loss is terminal for this session; do not burn the full deadline
        // polling a result the caller cannot read.
        if (error instanceof Error && (error as { code?: unknown }).code === 'update_result_unknown') throw error;
        // A missing result after a Dashboard restart and transient failures are
        // unknown outcomes, not evidence that the installer failed.
      }
      if (!controller.signal.aborted) await new Promise<void>(resolve => {
        finishDelay = resolve;
        delayTimer = setTimeout(resolve, 1000);
      });
    }
    throw unknownUpdateResult();
  };
  try { return await Promise.race([run(), deadline]); }
  finally {
    controller.abort();
    clearTimeout(deadlineTimer);
    clearTimeout(delayTimer);
    finishDelay?.();
  }
}

// ── Live progress for standalone-binary updates (~174MB asset) ─────────────────

export type BinaryUpdatePhase = 'download' | 'checksum' | 'probe' | 'swap';

export interface BinaryUpdateStatus {
  version: string;
  phase: BinaryUpdatePhase;
  bytesReceived: number;
  bytesTotal: number | null;
}

/** Subset of GET /api/update/status the update flow polls. `updateInFlight`
 *  is strictly in-process: an update running in the CLI or the maintenance
 *  daemon holds the same file lock but leaves this flag false. */
export interface UpdateStatusSnapshot {
  current: string;
  latest: string | null;
  behind?: boolean;
  updateInFlight?: boolean;
  binaryUpdate?: BinaryUpdateStatus | null;
}

export function updateActionErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  const shown = unit === 0 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${shown} ${units[unit]}`;
}

/** Download fraction in 0..1, or null when the server cannot report a total
 *  (chunked response). */
export function binaryDownloadFraction(status: BinaryUpdateStatus): number | null {
  if (status.phase !== 'download' || !status.bytesTotal || status.bytesTotal <= 0) return null;
  return Math.min(1, status.bytesReceived / status.bytesTotal);
}

/** Map server progress onto the install half (5..48%) of the top-bar ring:
 *  download owns 5..45%, then checksum/probe/swap hold at 46/47/48 until the
 *  restart phase takes over at 50%. Null keeps the existing faux creep. */
export function binaryProgressRingValue(status: BinaryUpdateStatus): number | null {
  const fraction = binaryDownloadFraction(status);
  if (fraction !== null) return 5 + fraction * 40;
  if (status.phase === 'checksum') return 46;
  if (status.phase === 'probe') return 47;
  if (status.phase === 'swap') return 48;
  return null;
}

const BINARY_PHASE_LABEL_KEY: Record<BinaryUpdatePhase, string> = {
  download: 'update.binaryDownloading',
  checksum: 'update.binaryChecksum',
  probe: 'update.binaryProbe',
  swap: 'update.binarySwap',
};

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** Human-readable, locale-aware line for a binary-update status snapshot. */
export function binaryProgressText(status: BinaryUpdateStatus, t: Translate): string {
  const version = `v${status.version}`;
  if (status.phase === 'download') {
    const fraction = binaryDownloadFraction(status);
    if (fraction !== null) {
      return t('update.downloadProgress', {
        version,
        received: formatBytes(status.bytesReceived),
        total: formatBytes(status.bytesTotal ?? 0),
        percent: Math.round(fraction * 100),
      });
    }
    if (status.bytesReceived > 0) {
      return t('update.downloadProgressUnknown', {
        version,
        received: formatBytes(status.bytesReceived),
      });
    }
  }
  return t(BINARY_PHASE_LABEL_KEY[status.phase], { version });
}

/** Poll GET /api/update/status while a (possibly cross-tab or cross-process)
 *  update runs. Returns a stop function. Errors are swallowed: the dashboard
 *  becomes briefly unreachable during the restart handoff.
 *
 *  `timeoutMs`/`onTimeout` run on an INDEPENDENT timer, so a server that keeps
 *  returning 503, a dead network, or a request that hangs forever still reaches
 *  the terminal state. On timeout polling stops itself before invoking
 *  `onTimeout` — the callback must not keep polling. */
export function pollUpdateStatus(
  fetchImpl: FetchLike,
  onStatus: (status: UpdateStatusSnapshot) => void,
  intervalMs = 1000,
  timeoutMs?: number,
  onTimeout?: () => void,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  const clearScheduled = (): void => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
  };
  const stop = (): void => {
    stopped = true;
    clearScheduled();
    if (timeoutTimer !== null) { clearTimeout(timeoutTimer); timeoutTimer = null; }
  };
  const tick = async (): Promise<void> => {
    timer = null;
    try {
      const response = await fetchImpl('/api/update/status', { cache: 'no-store' });
      if (response.ok) {
        const body = await response.json().catch(() => null);
        if (!stopped && body && typeof body === 'object') {
          onStatus(body as UpdateStatusSnapshot);
        }
      }
    } catch { /* transient — poll again */ }
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };
  if (timeoutMs !== undefined && onTimeout) {
    timeoutTimer = setTimeout(() => {
      stop();
      onTimeout();
    }, timeoutMs);
  }
  timer = setTimeout(tick, 0);
  return stop;
}

export type OtherUpdateState = 'progress' | 'busy' | 'waiting' | 'completed';

/**
 * Interpret a status snapshot AFTER our own POST was rejected with 409
 * update_in_flight. Completion is decided ONLY from version state
 * (`behind === false`), never from `updateInFlight === false`: an update in the
 * CLI/maintenance process never flips this dashboard's in-memory flag.
 */
export function classifyOtherUpdate(status: UpdateStatusSnapshot): OtherUpdateState {
  if (status.binaryUpdate && typeof status.binaryUpdate.phase === 'string') return 'progress';
  if (status.updateInFlight) return 'busy';
  if (status.latest && status.behind === false) return 'completed';
  return 'waiting';
}

/**
 * Whether the observed update finished INSTALLING, from version state alone:
 * a rollback moves `current`, an update makes `behind` false (and either may
 * move `current`). This is deliberately NOT the reload gate: install
 * completion precedes the restart, another tab may still be showing a restart
 * confirmation, and a CLI-driven update never restarts at all. Callers gate any
 * reload on the dashboard INSTANCE changing (/__selfcheck), not on this.
 */
export function observedInstallCompleted(
  status: UpdateStatusSnapshot,
  startVersion: string,
  isRollback: boolean,
): boolean {
  if (status.current !== startVersion) return true;
  return !isRollback && classifyOtherUpdate(status) === 'completed';
}

/** Install the latest, or atomically roll back to an allow-listed older version. */
export async function updateAndRestartBotmux(
  fetchImpl: FetchLike,
  onPhase: (phase: BotmuxUpdatePhase) => void = () => {},
  targetVersion?: string,
): Promise<BotmuxUpdateResult> {
  onPhase('updating');
  const updateResponse = targetVersion
    ? await fetchImpl('/api/update/rollback', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: targetVersion }),
      })
    : await fetchBotmuxUpdate(fetchImpl);
  const update = await responseBody(updateResponse);
  if (!updateResponse.ok || update.ok === false) throw responseError(updateResponse, update);
  if (
    update.ok !== true ||
    typeof update.oldVersion !== 'string' ||
    typeof update.newVersion !== 'string' ||
    typeof update.changed !== 'boolean'
  ) {
    throw new Error('Invalid update response');
  }
  if (targetVersion && (update.newVersion !== targetVersion || update.changed !== true)) {
    throw new Error('Invalid rollback response');
  }

  const result: BotmuxUpdateResult = {
    oldVersion: update.oldVersion,
    newVersion: update.newVersion,
    changed: update.changed,
    restarted: false,
  };

  // An implicit latest update may lose a race with another updater, or resolve
  // to a stale mirror. The server returns the skip reason; accept the boolean
  // marker too. No change was made and no restart was queued.
  if (!targetVersion && (update.skipped === true || update.skipped === 'already_latest')) return result;

  onPhase('restarting');
  // The rollback endpoint holds the install lock through restart handoff, so
  // there is deliberately no client-side /restart gap for maintenance to race.
  if (targetVersion) return { ...result, restarted: true };

  let restartResponse: Response;
  let restart: Record<string, unknown>;
  try {
    ({ response: restartResponse, body: restart } = await readUpdateResponse(fetchImpl, '/api/update/restart', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ update: { oldVersion: result.oldVersion, newVersion: result.newVersion } }),
    }));
  } catch (error) {
    return { ...result, restarted: false, restartUnconfirmed: true,
      restartError: error instanceof Error ? error.message : String(error) };
  }
  if (!restartResponse.ok || restart.ok === false) {
    // The update itself succeeded — the new version is already installed.
    // Return restarted:false instead of throwing so the caller can surface a
    // "please restart manually" message rather than treating it as a full
    // update failure (which would tempt the user to re-run the install).
    return { ...result, restarted: false, restartError: responseError(restartResponse, restart).message,
      ...([408, 502, 503, 504].includes(restartResponse.status) ? { restartUnconfirmed: true } : {}) };
  }
  if (restart.ok !== true) return { ...result, restarted: false, restartUnconfirmed: true, restartError: 'Invalid restart response' };
  const alreadyScheduled = restart.alreadyScheduled === true;
  return alreadyScheduled
    ? { ...result, restarted: true, alreadyScheduled: true }
    : { ...result, restarted: true };
}

export function localForceUpdateError(body: { error?: string; detail?: string }, tr: (key: string, args?: Record<string, string>) => string): string {
  const codes = new Set(['local_update_preview_stale', 'local_update_operation_in_progress', 'local_update_no_upstream',
    'local_update_ignored_collision', 'local_update_backup_incomplete', 'local_update_shared_deps', 'local_update_untracked_directory',
    'source_release_version_changed', 'source_release_launcher_changed', 'source_release_restart_required', 'source_release_record_invalid']);
  return codes.has(body.error ?? '') ? tr(`update.${body.error}`) : String(body.detail ?? body.error ?? 'update_failed');
}

/** Preview is read-only for the checkout; cancellation never posts an update. */
export async function confirmLocalForceUpdate(
  fetchImpl: typeof fetch,
  confirmImpl: (options: ConfirmOptions) => Promise<boolean>,
  tr: (key: string, args?: Record<string, string>) => string,
): Promise<string | null> {
  const response = await fetchImpl('/api/update/local-dev/preview', { method: 'POST' });
  const body = await response.json();
  if (!response.ok || body.ok !== true || typeof body.token !== 'string') throw new Error(localForceUpdateError(body, tr));
  const summary = (value: unknown): string => {
    const lines = String(value ?? '').trim().split('\n').filter(Boolean);
    return lines.length ? lines.slice(0, 50).join('\n') + (lines.length > 50 ? `\n… (${lines.length})` : '') : tr('update.forceNone');
  };
  const accepted = await confirmImpl({
    title: tr('update.forceTitle'), danger: true,
    message: tr('update.forceConfirm', { dir: String(body.dir), target: String(body.target),
      head: String(body.targetHead).slice(0, 12), files: summary(body.status), commits: summary(body.localCommits) }),
    confirmLabel: tr('update.forceConfirmButton'), cancelLabel: tr('update.btnCancel'),
  });
  return accepted ? body.token : null;
}

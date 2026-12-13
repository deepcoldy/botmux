import React, { useEffect, useRef, useState } from 'react';
import { t, ui } from './ui.js';
import { toast } from './toast.js';

const MAX_RUNTIME_MODE_CHARS = 64;
const MAX_DISPLAY_COMMANDS = 256;
const MAX_COMMAND_NAME_CHARS = 256;
const MAX_COMMAND_DESCRIPTION_CHARS = 512;
const MAX_COMMAND_INPUT_HINT_CHARS = 256;

export const QODER_RUNTIME_MODES = [
  'default',
  'acceptEdits',
  'auto',
  'dontAsk',
  'yolo',
] as const;

export type QoderRuntimeMode = (typeof QODER_RUNTIME_MODES)[number];

const REMOTE_BACKEND_TYPES = new Set(['riff', 'mojo', 'remote-runner', 'remote', 'agent-runtime']);

export interface DashboardQoderAvailableCommand {
  name: string;
  description?: string;
  inputHint?: string;
}

export type RuntimeModeTone = 'yolo' | 'accent' | 'warning' | 'default';

export interface QoderModeSwitchResult {
  ok: boolean;
  status?: 'applied' | 'future_only';
  mode?: string;
  currentMode?: string | null;
  error?: string;
  message?: string;
  httpStatus?: number;
}

function sanitizeSingleLine(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned;
}

export function normalizeDashboardRuntimeMode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (/[\x00-\x1f\x7f-\x9f]/.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_RUNTIME_MODE_CHARS) return null;
  return trimmed;
}

export function isRemoteSessionRow(row: any): boolean {
  if (!row) return false;
  const backendType = typeof row.backendType === 'string' ? row.backendType.toLowerCase() : '';
  if (backendType && REMOTE_BACKEND_TYPES.has(backendType)) return true;
  if (typeof row.riffAccessUrl === 'string' && row.riffAccessUrl.trim()) return true;
  return false;
}

export function isQoderBypassBlockedRow(row: any): boolean {
  return Boolean(row && (row.qoderModeBypassBlocked === true || row.disableCliBypass === true));
}

export function canSwitchQoderRuntimeMode(row: any, authed: boolean): boolean {
  if (!authed || !row) return false;
  if (row.cliId !== 'qodercli') return false;
  if (row.status === 'closed' || row.status === 'dormant') return false;
  if (row.adopt === true) return false;
  if (row.queued === true || row.pendingRepo === true) return false;
  if (isRemoteSessionRow(row)) return false;
  if (row.provider && row.provider !== 'lark' && row.provider !== 'feishu') return false;
  return true;
}

function qoderModeErrorText(code: string | undefined, fallback?: string): string {
  if (code) {
    const key = `sessions.runtimeModeError.${code}`;
    const translated = t(key);
    if (translated !== key) return translated;
  }
  const detail = fallback || code || 'unknown';
  return t('sessions.runtimeModeFailed', { detail });
}

function emitToast(message: string, kind: 'success' | 'error' | 'info' | 'warning'): void {
  if (typeof window !== 'undefined') toast(message, { kind });
}

async function defaultSwitchQoderMode(row: any, mode: QoderRuntimeMode): Promise<QoderModeSwitchResult> {
  const response = await fetch(`/api/sessions/${encodeURIComponent(row.sessionId)}/mode`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode }),
  });
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok || body.ok === false) {
    return {
      ok: false,
      error: typeof body.error === 'string' ? body.error : String(response.status),
      message: typeof body.message === 'string' ? body.message : undefined,
      currentMode: typeof body.currentMode === 'string' ? body.currentMode : null,
      httpStatus: response.status,
    };
  }
  return {
    ok: true,
    status: body.status === 'future_only' ? 'future_only' : 'applied',
    mode: typeof body.mode === 'string' ? body.mode : mode,
    currentMode: typeof body.currentMode === 'string' ? body.currentMode : null,
    httpStatus: response.status,
  };
}

export function normalizeDashboardAvailableCommands(raw: unknown): DashboardQoderAvailableCommand[] | null {
  if (!Array.isArray(raw)) return null;
  const out: DashboardQoderAvailableCommand[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= MAX_DISPLAY_COMMANDS) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const name = sanitizeSingleLine(record.name, MAX_COMMAND_NAME_CHARS);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description = sanitizeSingleLine(record.description, MAX_COMMAND_DESCRIPTION_CHARS);
    const inputHint = sanitizeSingleLine(record.inputHint, MAX_COMMAND_INPUT_HINT_CHARS);
    out.push({
      name,
      ...(description !== undefined ? { description } : {}),
      ...(inputHint !== undefined ? { inputHint } : {}),
    });
  }
  return out;
}

export function runtimeModeDisplayInfo(mode: string): {
  mode: string;
  label: string;
  tooltip: string;
  tone: RuntimeModeTone;
} {
  const canonical = mode.toLowerCase();
  if (canonical === 'yolo') {
    const label = t('sessions.runtimeMode.yolo');
    return { mode, label, tooltip: t('sessions.runtimeModeTooltip', { mode: label }), tone: 'yolo' };
  }
  if (canonical === 'default') {
    const label = t('sessions.runtimeMode.default');
    return { mode, label, tooltip: t('sessions.runtimeModeTooltip', { mode: label }), tone: 'default' };
  }
  if (canonical === 'acceptedits' || canonical === 'accept_edits') {
    const label = t('sessions.runtimeMode.acceptEdits');
    return { mode, label, tooltip: t('sessions.runtimeModeTooltip', { mode: label }), tone: 'accent' };
  }
  if (canonical === 'auto') {
    const label = t('sessions.runtimeMode.auto');
    return { mode, label, tooltip: t('sessions.runtimeModeTooltip', { mode: label }), tone: 'accent' };
  }
  if (canonical === 'dontask' || canonical === 'dont_ask') {
    const label = t('sessions.runtimeMode.dontAsk');
    return { mode, label, tooltip: t('sessions.runtimeModeTooltip', { mode: label }), tone: 'warning' };
  }
  return {
    mode,
    label: mode,
    tooltip: t('sessions.runtimeModeTooltip', { mode }),
    tone: 'default',
  };
}

/** Live runtime permission/execution mode badge (e.g. Qoder ACP `currentModeId`).
 *  Kept compact and read-only for session table rows, Kanban cards, and non-editable views. */
export function RuntimeModeBadge(props: { row: any }): React.JSX.Element | null {
  if (!props.row || props.row.status === 'closed') return null;
  const mode = normalizeDashboardRuntimeMode(props.row.runtimeMode);
  if (!mode) return null;
  const info = runtimeModeDisplayInfo(mode);
  return (
    <span
      className="session-runtime-mode-badge"
      data-runtime-mode={info.mode}
      data-runtime-mode-tone={info.tone}
      title={info.tooltip}
      aria-label={info.tooltip}
    >
      {info.mode}
    </span>
  );
}

/** Interactive Qoder permission mode switcher for SessionDetailsDrawer.
 *  Falls back to the read-only RuntimeModeBadge for anonymous viewers and for
 *  closed, dormant, adopted, remote, or non-Qoder sessions. */
export function QoderRuntimeModeControl(props: {
  row: any;
  authed?: boolean;
  onSwitchMode?: (row: any, mode: QoderRuntimeMode) => Promise<QoderModeSwitchResult>;
  onModeApplied?: (sessionId: string, mode: string) => void;
}): React.JSX.Element | null {
  const row = props.row;
  const authed = props.authed ?? ui.authed;
  const currentMode = normalizeDashboardRuntimeMode(row?.runtimeMode);
  const bypassBlocked = isQoderBypassBlockedRow(row);
  const [saving, setSaving] = useState(false);
  const [pendingMode, setPendingMode] = useState<QoderRuntimeMode | null>(null);
  const [notice, setNotice] = useState<{ kind: 'info' | 'success' | 'error'; text: string } | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    seqRef.current += 1;
    setSaving(false);
    setPendingMode(null);
    setNotice(null);
  }, [row?.sessionId]);

  useEffect(() => {
    if (pendingMode && currentMode === pendingMode) {
      setPendingMode(null);
      setNotice({
        kind: 'success',
        text: t('sessions.runtimeModeApplied', { mode: runtimeModeDisplayInfo(pendingMode).label }),
      });
    }
  }, [currentMode, pendingMode]);

  if (!canSwitchQoderRuntimeMode(row, authed)) {
    return <RuntimeModeBadge row={row} />;
  }

  const displayedMode = pendingMode ?? currentMode;
  const tone: RuntimeModeTone = displayedMode ? runtimeModeDisplayInfo(displayedMode).tone : 'default';
  const selectValue = displayedMode ?? '';
  const hasCustomCurrent = Boolean(
    displayedMode && !(QODER_RUNTIME_MODES as readonly string[]).includes(displayedMode),
  );
  const tooltip = currentMode
    ? runtimeModeDisplayInfo(currentMode).tooltip
    : t('sessions.runtimeModeSelectLabel');

  async function handleChange(event: React.ChangeEvent<HTMLSelectElement>): Promise<void> {
    const rawNext = event.target.value;
    if (!(QODER_RUNTIME_MODES as readonly string[]).includes(rawNext)) return;
    const nextMode = rawNext as QoderRuntimeMode;
    if (nextMode === 'yolo' && bypassBlocked) {
      const msg = qoderModeErrorText('disable_cli_bypass');
      setNotice({ kind: 'error', text: msg });
      emitToast(msg, 'error');
      return;
    }
    if (saving || (!pendingMode && nextMode === currentMode)) return;
    const reqSeq = ++seqRef.current;
    setSaving(true);
    setNotice(null);
    try {
      const switcher = props.onSwitchMode ?? defaultSwitchQoderMode;
      const result = await switcher(row, nextMode);
      if (seqRef.current !== reqSeq) return;
      if (!result.ok) {
        const msg = qoderModeErrorText(result.error, result.message);
        setNotice({ kind: 'error', text: msg });
        if (result.httpStatus !== 401) emitToast(msg, 'error');
        return;
      }
      const effective = (normalizeDashboardRuntimeMode(result.mode) ?? nextMode) as QoderRuntimeMode;
      const label = runtimeModeDisplayInfo(effective).label;
      if (result.status === 'future_only') {
        setPendingMode(effective);
        const msg = t('sessions.runtimeModeDeferred', { mode: label });
        setNotice({ kind: 'info', text: msg });
        emitToast(msg, 'info');
      } else {
        setPendingMode(null);
        const msg = t('sessions.runtimeModeApplied', { mode: label });
        setNotice({ kind: 'success', text: msg });
        emitToast(msg, 'success');
        props.onModeApplied?.(row.sessionId, effective);
      }
    } catch (err: any) {
      if (seqRef.current !== reqSeq) return;
      const msg = qoderModeErrorText(undefined, err?.message ?? String(err));
      setNotice({ kind: 'error', text: msg });
      emitToast(msg, 'error');
    } finally {
      if (seqRef.current === reqSeq) setSaving(false);
    }
  }

  return (
    <span
      className="session-runtime-mode-switcher"
      data-qoder-mode-switcher=""
      data-runtime-mode={currentMode ?? undefined}
      data-runtime-mode-tone={tone}
      data-qoder-mode-pending={pendingMode ?? undefined}
      data-qoder-mode-saving={saving ? 'true' : undefined}
      data-qoder-bypass-blocked={bypassBlocked ? 'true' : undefined}
    >
      <select
        className="session-runtime-mode-select"
        data-qoder-mode-select=""
        data-runtime-mode-tone={tone}
        aria-label={t('sessions.runtimeModeSelectLabel')}
        title={tooltip}
        value={selectValue}
        disabled={saving}
        onChange={event => void handleChange(event)}
      >
        {!displayedMode ? (
          <option value="" disabled>{t('sessions.runtimeModeUnset')}</option>
        ) : null}
        {hasCustomCurrent && displayedMode ? (
          <option value={displayedMode}>{runtimeModeDisplayInfo(displayedMode).label}</option>
        ) : null}
        {QODER_RUNTIME_MODES.map(mode => {
          const info = runtimeModeDisplayInfo(mode);
          const blocked = mode === 'yolo' && bypassBlocked;
          return (
            <option
              key={mode}
              value={mode}
              disabled={blocked}
              data-qoder-mode-blocked={blocked ? 'true' : undefined}
            >
              {blocked ? `${info.label} · ${t('sessions.runtimeMode.bypassBlockedTag')}` : info.label}
            </option>
          );
        })}
      </select>
      {saving ? (
        <span className="session-runtime-mode-feedback" data-qoder-mode-feedback="saving" role="status">
          {t('sessions.runtimeModeSwitching')}
        </span>
      ) : notice ? (
        <span
          className="session-runtime-mode-feedback"
          data-qoder-mode-feedback={notice.kind}
          role={notice.kind === 'error' ? 'alert' : 'status'}
        >
          {notice.text}
        </span>
      ) : null}
    </span>
  );
}

/** Collapsible, scrollable list of live Qoder CLI native ACP slash commands in
 *  the SessionDetailsDrawer, clearly distinct from BotMux daemon commands. */
export function QoderAvailableCommandsPanel(props: { row: any }): React.JSX.Element | null {
  const row = props.row;
  if (!row || row.status === 'closed') return null;
  if (row.cliId && row.cliId !== 'qodercli') return null;
  const commands = normalizeDashboardAvailableCommands(row.qoderAvailableCommands);
  if (commands === null) return null;

  return (
    <details className="drawer-qoder-commands" data-qoder-commands="">
      <summary className="drawer-qoder-commands-summary">
        <span className="drawer-qoder-commands-title">{t('sessions.qoderCommandsTitle')}</span>
        <span className="drawer-qoder-commands-count" data-qoder-commands-count="">{commands.length}</span>
      </summary>
      <p className="drawer-qoder-commands-note">{t('sessions.qoderCommandsNote')}</p>
      {commands.length === 0 ? (
        <p className="drawer-qoder-commands-empty" data-qoder-commands-empty="">{t('sessions.qoderCommandsEmpty')}</p>
      ) : (
        <ul className="drawer-qoder-commands-list" data-qoder-commands-list="">
          {commands.map(cmd => {
            const displayName = `/${cmd.name.replace(/^\/+/, '')}`;
            return (
              <li key={cmd.name} className="drawer-qoder-cmd-item" data-qoder-cmd={cmd.name}>
                <div className="drawer-qoder-cmd-head">
                  <code className="drawer-qoder-cmd-name">{displayName}</code>
                  {cmd.inputHint ? (
                    <span className="drawer-qoder-cmd-hint" data-qoder-cmd-hint="">{cmd.inputHint}</span>
                  ) : null}
                </div>
                {cmd.description ? (
                  <span className="drawer-qoder-cmd-desc" data-qoder-cmd-desc="">{cmd.description}</span>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </details>
  );
}

import React from 'react';
import { t } from './ui.js';

const MAX_RUNTIME_MODE_CHARS = 64;
const MAX_DISPLAY_COMMANDS = 256;
const MAX_COMMAND_NAME_CHARS = 256;
const MAX_COMMAND_DESCRIPTION_CHARS = 512;
const MAX_COMMAND_INPUT_HINT_CHARS = 256;

export interface DashboardQoderAvailableCommand {
  name: string;
  description?: string;
  inputHint?: string;
}

export type RuntimeModeTone = 'yolo' | 'accent' | 'warning' | 'default';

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
 *  Shared by session table rows, Kanban cards, and the SessionDetailsDrawer header. */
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

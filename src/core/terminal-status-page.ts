import { getDefaultLocale, t, type Locale } from '../i18n/index.js';

export type TerminalStatusKind =
  | 'starting'
  | 'closed'
  | 'not-found'
  | 'forbidden'
  | 'unavailable'
  | 'suspended';

export type TerminalRecoveryStatus =
  | 'recoverable'
  | 'missing-working-dir'
  | 'unsupported'
  | 'unavailable';

/** Ephemeral, already-authorized presentation data. Never include a host path or
 * credential here: read-link viewers can see the same suspended page. */
export interface TerminalSuspendedStatus {
  reason?: string;
  maxLiveWorkers?: number;
  recovery?: TerminalRecoveryStatus;
  readOnly?: boolean;
}

interface TerminalStatusCopy {
  code: string;
  titleKey: string;
  detailKey?: string;
}

/** Choose the requester's language without consulting session/bot state.
 * Unauthorized pages must not use the owning bot's locale as an existence
 * side channel. Unknown languages fall back to the shipped Chinese default. */
export function localeFromAcceptLanguage(
  header: string | string[] | undefined,
): Locale | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return undefined;
  const preferences = raw
    .split(',')
    .map(part => {
      const [language, ...params] = part.split(';');
      const quality = Number(params.find(param => param.trim().startsWith('q='))?.trim().slice(2) ?? '1');
      return { language: language.trim().toLowerCase(), quality: Number.isFinite(quality) ? quality : 1 };
    })
    .sort((a, b) => b.quality - a.quality);
  return preferences[0]?.language.startsWith('en') ? 'en' : undefined;
}

const STATUS_COPY: Record<TerminalStatusKind, TerminalStatusCopy> = {
  starting: {
    code: 'STARTING',
    titleKey: 'terminal.status.starting.title',
    detailKey: 'terminal.status.starting.detail',
  },
  closed: {
    code: 'SESSION CLOSED',
    titleKey: 'terminal.status.closed.title',
    detailKey: 'terminal.status.closed.detail',
  },
  'not-found': {
    code: 'NOT FOUND',
    titleKey: 'terminal.status.not_found.title',
    detailKey: 'terminal.status.not_found.detail',
  },
  forbidden: {
    code: 'LINK EXPIRED',
    titleKey: 'terminal.status.forbidden.title',
    detailKey: 'terminal.status.forbidden.detail',
  },
  unavailable: {
    code: 'UNAVAILABLE',
    titleKey: 'terminal.status.unavailable.title',
    detailKey: 'terminal.status.unavailable.detail',
  },
  suspended: {
    code: 'SUSPENDED',
    titleKey: 'terminal.status.suspended.title',
  },
};

const SUSPEND_REASON_KEYS: Record<string, string> = {
  live_worker_cap: 'terminal.status.suspended.reason.live_worker_cap',
  idle_timeout: 'terminal.status.suspended.reason.idle_timeout',
  idle_ttl: 'terminal.status.suspended.reason.idle_timeout',
  idle_budget: 'terminal.status.suspended.reason.idle_timeout',
  suspended_idle: 'terminal.status.suspended.reason.idle_timeout',
  idle_spin: 'terminal.status.suspended.reason.idle_spin',
  host_pressure: 'terminal.status.suspended.reason.host_pressure',
  admission_reclaim: 'terminal.status.suspended.reason.admission_reclaim',
  admission_memory: 'terminal.status.suspended.reason.admission_reclaim',
  working_dir_changed: 'terminal.status.suspended.reason.working_dir_changed',
  context_rewind: 'terminal.status.suspended.reason.context_rewind',
  cli_install_changed: 'terminal.status.suspended.reason.cli_install_changed',
  codex_app_active_writer: 'terminal.status.suspended.reason.codex_app_active_writer',
  manual_suspend: 'terminal.status.suspended.reason.manual_suspend',
  prompt_injection_update: 'terminal.status.suspended.reason.cli_install_changed',
  workflow_draft_idle: 'terminal.status.suspended.reason.idle_timeout',
};

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

export function terminalStatusHtml(
  kind: TerminalStatusKind,
  requestedLocale?: Locale,
  canWake = false,
  wakeAction?: string,
  suspended: TerminalSuspendedStatus = {},
): string {
  const definition = STATUS_COPY[kind];
  const locale = requestedLocale ?? getDefaultLocale();
  const text = (key: string, params?: Record<string, string | number>) => escapeHtml(t(key, params, locale));
  const title = text(definition.titleKey);
  const detail = definition.detailKey ? `<p>${text(definition.detailKey)}</p>` : '';
  const recovery = suspended.recovery ?? 'recoverable';
  const showWakeForm = kind === 'suspended' && canWake && recovery === 'recoverable';
  const action = wakeAction && /^(?:\.\/|(?:\.\.\/)+)(?:\?[^#\s]*)?$/.test(wakeAction)
    ? ` action="${escapeHtml(wakeAction)}"` : '';
  const wakeForm = showWakeForm ? `
  <form method="post"${action}>
    <button type="submit" data-pending="${text('terminal.status.suspended.waking')}">${text('terminal.status.suspended.wake')}</button>
  </form>
  <script>
    const button = document.querySelector('button');
    const label = button.textContent;
    button.form.addEventListener('submit', () => {
      button.disabled = true;
      button.textContent = button.dataset.pending;
    });
    window.addEventListener('pageshow', () => {
      button.disabled = false;
      button.textContent = label;
    });
  </script>` : '';

  let suspendedDetail = '';
  if (kind === 'suspended') {
    const reasonKey = suspended.reason ? SUSPEND_REASON_KEYS[suspended.reason] : undefined;
    const hasLimit = suspended.reason === 'live_worker_cap'
      && typeof suspended.maxLiveWorkers === 'number'
      && Number.isFinite(suspended.maxLiveWorkers)
      && suspended.maxLiveWorkers > 0;
    const reasonText = hasLimit
      ? text('terminal.status.suspended.reason.live_worker_cap_limit', { count: suspended.maxLiveWorkers! })
      : reasonKey
        ? text(reasonKey)
        : text(suspended.reason
          ? 'terminal.status.suspended.reason.unknown'
          : 'terminal.status.suspended.unknown_intro');
    const possibleReasons = !suspended.reason ? `
    <ol>
      <li>${text('terminal.status.suspended.possible.idle')}</li>
      <li>${text('terminal.status.suspended.possible.cap')}</li>
      <li>${text('terminal.status.suspended.possible.restart')}</li>
    </ol>` : '';
    suspendedDetail = `
  <section class="suspend-reason" data-suspend-reason="${suspended.reason ? reasonKey ? 'known' : 'generic' : 'unknown'}">
    <h2>${text('terminal.status.suspended.reason_heading')}</h2>
    <p>${reasonText}</p>${possibleReasons}
    <p class="preserved">${text('terminal.status.suspended.context_preserved')}</p>
  </section>`;

    if (recovery !== 'recoverable') {
      const recoveryKey = recovery === 'missing-working-dir'
        ? 'missing_working_dir'
        : recovery === 'unsupported' ? 'unsupported' : 'check_unavailable';
      suspendedDetail += `
  <section class="recovery-note" data-recovery="${recovery}">
    <h2>${text(`terminal.status.suspended.recovery.${recoveryKey}.title`)}</h2>
    <p>${text(`terminal.status.suspended.recovery.${recoveryKey}.detail`)}</p>
  </section>`;
    } else if (suspended.readOnly && !showWakeForm) {
      suspendedDetail += `
  <section class="recovery-note" data-access="read-only">
    <h2>${text('terminal.status.suspended.readonly.title')}</h2>
    <p>${text('terminal.status.suspended.readonly.detail')}</p>
  </section>`;
    }
  }

  return `<!doctype html>
<html lang="${locale === 'en' ? 'en' : 'zh-CN'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="${showWakeForm ? 'strict-origin' : 'no-referrer'}">
<title>${title} - Botmux Terminal</title>
<style>
:root{color-scheme:light dark;--accent:#1456d9;--surface:#fff;--border:#e2e5e9;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f7f8fa;color:#1f2329}
main{width:min(560px,calc(100% - 32px));padding:32px 0}
.brand{font-size:13px;font-weight:700;color:var(--accent)}
.rule{width:44px;height:3px;margin:16px 0 24px;background:var(--accent)}
.code{font:600 12px ui-monospace,SFMono-Regular,Menlo,monospace;color:#646a73}
h1{margin:8px 0 12px;font-size:30px;line-height:1.25;overflow-wrap:anywhere}
h2{margin:0 0 7px;font-size:15px;line-height:1.5}
p{margin:0;color:#646a73;font-size:15px;line-height:1.7;overflow-wrap:anywhere}
.suspend-reason,.recovery-note{margin-top:18px;padding:16px 18px;border:1px solid var(--border);border-radius:10px;background:var(--surface)}
.suspend-reason>p+p{margin-top:10px}
.preserved{font-size:14px}
ol{margin:10px 0;padding-inline-start:24px;color:#646a73;font-size:14px;line-height:1.65}
li+li{margin-top:6px}
form{margin-top:20px}
button{width:min(100%,280px);min-height:46px;padding:11px 20px;border:0;border-radius:7px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}
button:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
button:disabled{cursor:wait;opacity:.75}
@media(max-width:420px){main{padding:24px 0}h1{font-size:27px}.suspend-reason,.recovery-note{padding:14px 16px}}
@media(prefers-color-scheme:dark){
  body{background:#171719;color:#f2f3f5}
  :root{--accent:#4e83fd;--surface:#212126;--border:#3b3b42}.code,p,ol{color:#b0b1b6}
  button{color:#101828}
}
</style>
</head>
<body data-botmux-terminal-status="${kind}">
<main>
  <div class="brand">BOTMUX TERMINAL</div>
  <div class="rule"></div>
  <div class="code">${definition.code}</div>
  <h1>${title}</h1>
  ${detail}${suspendedDetail}${wakeForm}
</main>
</body>
</html>`;
}

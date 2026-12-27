import type React from 'react';
import { useT } from './react-hooks.js';
import { escapeHtml } from './ui.js';

export type ShellTranslator = (
  key: string,
  params?: Record<string, string | number>,
) => string;

const AUTH_REQUIRED_COMMAND_TOKEN = '__BOTMUX_DASHBOARD_COMMAND__';

export function AuthExpiredOverlay(props: {
  open: boolean;
  loginUrl?: string;
  onClose(): void;
  tr?: ShellTranslator;
}): React.JSX.Element | null {
  const defaultTr = useT();
  const tr = props.tr ?? defaultTr;
  if (!props.open) return null;
  const canLogin = !!props.loginUrl;
  return (
    <div
      id="auth-expired-overlay"
      className="auth-expired-overlay"
      role="presentation"
      onClick={event => { if (event.target === event.currentTarget) props.onClose(); }}
    >
      <div className="auth-expired-dialog" role="dialog" aria-modal="true" aria-labelledby="auth-expired-title">
        <h2 id="auth-expired-title">
          {tr(canLogin ? 'shell.authExpired.loginTitle' : 'shell.authExpired.expiredTitle')}
        </h2>
        <p>
          {tr(canLogin ? 'shell.authExpired.loginBody' : 'shell.authExpired.expiredBody')}
        </p>
        <div className="auth-expired-actions">
          {props.loginUrl ? (
            <a
              id="dashboard-one-click-login"
              className="auth-login-link primary"
              href={props.loginUrl}
              target="_top"
              rel="noopener"
            >
              {tr('shell.authExpired.oneClickLogin')}
            </a>
          ) : null}
          <button
            id="auth-expired-dismiss"
            type="button"
            className={canLogin ? 'secondary' : 'primary'}
            onClick={props.onClose}
          >
            {tr(canLogin ? 'shell.authExpired.later' : 'shell.authExpired.dismiss')}
          </button>
        </div>
      </div>
    </div>
  );
}

export function readOnlyToastText(tr: ShellTranslator): string {
  return tr('shell.readOnlyToast');
}

export function buildAuthRequiredPageHtml(tr: ShellTranslator): string {
  const title = escapeHtml(tr('shell.authRequired.title'));
  const body = escapeHtml(tr('shell.authRequired.body', { command: AUTH_REQUIRED_COMMAND_TOKEN }))
    .replace(AUTH_REQUIRED_COMMAND_TOKEN, '<code>botmux dashboard</code>');
  const back = escapeHtml(tr('shell.authRequired.back'));
  return (
    '<section class="auth-required" style="max-width:520px;margin:64px auto;text-align:center;' +
    'background:var(--surface);color:var(--fg);border:1px solid var(--border);border-radius:var(--radius-lg);' +
    'padding:40px 36px;box-shadow:0 8px 28px rgba(0,0,0,.12)">' +
    `<h2 style="margin:0 0 12px;font-size:20px;color:var(--fg)">${title}</h2>` +
    `<p style="margin:0 0 24px;line-height:1.7;color:var(--muted);font-size:14px">${body}</p>` +
    '<a href="#/" style="display:inline-block;padding:8px 22px;background:var(--accent-fill);' +
    `color:var(--on-accent);border-radius:var(--radius-lg);text-decoration:none;font-size:14px">${back}</a>` +
    '</section>'
  );
}

export type DashboardActionErrorTranslator = (
  key: string,
  params?: Record<string, string | number>,
) => string;

const ERROR_CODE_KEYS: Record<string, string> = {
  session_not_found: 'errors.sessionNotFound',
  unknown_session: 'errors.sessionNotFound',
  session_not_active: 'errors.sessionNotActive',
  unauthorized: 'errors.unauthorized',
  authentication_required: 'errors.unauthorized',
  forbidden: 'errors.forbidden',
  permission_denied: 'errors.forbidden',
  admin_required: 'errors.forbidden',
  legacy_owner_required: 'errors.forbidden',
  host_admin_required: 'errors.forbidden',
  control_origin_forbidden: 'errors.forbidden',
  terminal_operation_forbidden: 'errors.forbidden',
  preview_operation_forbidden: 'errors.forbidden',
  control_csrf_invalid: 'errors.csrfInvalid',
  bot_not_found: 'errors.botNotFound',
  daemon_offline: 'errors.daemonOffline',
  no_online_daemon: 'errors.daemonOffline',
  creator_daemon_offline: 'errors.daemonOffline',
  daemon_timeout: 'errors.timeout',
  timeout: 'errors.timeout',
  timed_out: 'errors.timeout',
  not_in_chat: 'errors.notInChat',
  no_proxy_bot: 'errors.noProxyBot',
  no_bots_selected: 'errors.noBotsSelected',
  bad_json: 'errors.invalidRequest',
  invalid_json: 'errors.invalidRequest',
  invalid_request: 'errors.invalidRequest',
  not_found: 'errors.notFound',
  internal_error: 'errors.internalError',
  network: 'errors.network',
  network_error: 'errors.network',
  too_many_terminals: 'errors.tooManyTerminals',
  tmux_unavailable: 'errors.tmuxUnavailable',
  tmux_session_not_found: 'errors.tmuxSessionNotFound',
  herdr_unavailable: 'errors.herdrUnavailable',
  herdr_session_not_found: 'errors.herdrSessionNotFound',
  herdr_list_unparseable: 'errors.herdrListUnparseable',
};

const NETWORK_ERROR_PATTERNS: readonly RegExp[] = [
  /^failed to fetch$/i,
  /^load failed$/i,
  /^fetch failed$/i,
  /^terminated$/i,
  /networkerror/i,
  /^network request failed$/i,
];

function isBrowserNetworkMessage(message: string): boolean {
  return NETWORK_ERROR_PATTERNS.some(pattern => pattern.test(message));
}

function formatHttpStatus(tr: DashboardActionErrorTranslator, status: number): string {
  if (status === 401) return tr('errors.unauthorized');
  if (status === 403) return tr('errors.forbidden');
  if (status === 404) return tr('errors.notFound');
  if (status === 408 || status === 504) return tr('errors.timeout');
  if (status === 429) return tr('errors.rateLimited', { status });
  if (status === 500 || status === 502 || status === 503) {
    return tr('errors.serverUnavailable', { status });
  }
  return tr('errors.httpStatus', { status });
}

function mapKnownCode(tr: DashboardActionErrorTranslator, raw: string): string | null {
  const code = raw.toLowerCase();
  // Object.hasOwn keeps inherited members (constructor / __proto__) from being
  // read out of the plain-object map; those codes must fall through verbatim.
  if (!Object.hasOwn(ERROR_CODE_KEYS, code)) return null;
  return tr(ERROR_CODE_KEYS[code]);
}

function formatErrorString(tr: DashboardActionErrorTranslator, raw: string): string | null {
  const trimmed = raw.trim().replace(/^Error:\s*/i, '').trim();
  if (!trimmed) return null;

  const known = mapKnownCode(tr, trimmed);
  if (known) return known;

  if (isBrowserNetworkMessage(trimmed)) return tr('errors.network');

  const httpMatch = /^HTTP\s+(\d{3})$/i.exec(trimmed);
  if (httpMatch) return formatHttpStatus(tr, Number(httpMatch[1]));

  return trimmed;
}

/**
 * Translate backend error codes, HTTP status codes, API error envelopes, or
 * thrown Error instances into human-friendly localized messages while
 * preserving unknown server diagnostics as a clean fallback.
 */
export function formatDashboardActionError(
  tr: DashboardActionErrorTranslator,
  codeOrErr: unknown,
  fallbackStatus?: number,
): string {
  if (typeof codeOrErr === 'number' && Number.isFinite(codeOrErr)) {
    return formatHttpStatus(tr, codeOrErr);
  }

  if (typeof codeOrErr === 'string') {
    const formatted = formatErrorString(tr, codeOrErr);
    if (formatted) return formatted;
  } else if (codeOrErr instanceof Error) {
    if (codeOrErr.name === 'AbortError') return tr('errors.timeout');
    const formatted = formatErrorString(tr, codeOrErr.message);
    if (formatted) return formatted;
  } else if (codeOrErr && typeof codeOrErr === 'object') {
    const record = codeOrErr as Record<string, unknown>;
    const errorField = typeof record.error === 'string' ? record.error.trim() : '';
    if (errorField) {
      const known = mapKnownCode(tr, errorField);
      if (known) return known;
    }
    const messageField = typeof record.message === 'string' ? record.message.trim() : '';
    if (messageField) {
      const formatted = formatErrorString(tr, messageField);
      if (formatted) return formatted;
    }
    if (errorField) {
      const formatted = formatErrorString(tr, errorField);
      if (formatted) return formatted;
    }
    if (typeof record.status === 'number' && Number.isFinite(record.status)) {
      return formatHttpStatus(tr, record.status);
    }
  }

  if (typeof fallbackStatus === 'number' && Number.isFinite(fallbackStatus)) {
    return formatHttpStatus(tr, fallbackStatus);
  }

  return tr('errors.unknown');
}

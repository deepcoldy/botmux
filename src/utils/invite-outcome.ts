/**
 * Classification of one `bots invite` / add-bot call result.
 *
 * - `rejected`: the Feishu API answered with a definitive refusal — a non-zero
 *   business code, an `invalid_id_list` entry, or an SDK-thrown explicit HTTP
 *   4xx / numeric business error body. The add did not land.
 * - `unknown`: the response was lost or the transport failed before a definitive
 *   answer — network error, timeout/abort, HTTP 5xx. The server may have
 *   committed the join despite the lost response, so the target must not be
 *   reported as a hard invalid or retried as a fresh add without verification.
 */
export type InviteAddOutcome = 'rejected' | 'unknown';

const UNKNOWN_ERROR_PATTERNS: readonly RegExp[] = [
  /timeout/,
  /timed out/,
  /etimedout/,
  /esockettimedout/,
  /socket hang up/,
  /aborterror/,
  /aborted/,
  /operation was aborted/,
  /fetch failed/,
  /network/,
  /econn/,
  /enotfound/,
  /eai_again/,
  /ehostunreach/,
  /gateway/,
  /status code 5\d\d/,
  /\b500\b/,
  /\b502\b/,
  /\b503\b/,
  /\b504\b/,
  /bad gateway/,
  /service unavailable/,
  /gateway timeout/,
  /internal server error/,
];

/**
 * Classify a per-id add failure from its error text. This is the fallback for
 * injected deps / string-only seams; the production wrapper stamps the
 * structured outcome via {@link classifyThrownAddOutcome}.
 */
export function classifyInviteFailureOutcome(error: string | undefined): InviteAddOutcome {
  const e = (error ?? '').toLowerCase();
  if (!e) return 'rejected';
  return UNKNOWN_ERROR_PATTERNS.some(re => re.test(e)) ? 'unknown' : 'rejected';
}

function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err ?? '');
}

function httpStatusOf(err: any): number | undefined {
  const status = err?.response?.status ?? err?.status ?? err?.statusCode;
  return typeof status === 'number' && Number.isInteger(status) ? status : undefined;
}

function businessCodeOf(err: any): number | undefined {
  // Feishu SDK / axios-style error bodies carry the numeric business code in
  // response.data.code; some SDK errors expose it directly as err.code. Node
  // system errors use STRING codes ('ETIMEDOUT') and are ignored here.
  const code = err?.response?.data?.code ?? err?.code;
  return typeof code === 'number' && Number.isInteger(code) ? code : undefined;
}

/**
 * Classify a thrown add-members error from its structured shape FIRST, then
 * fall back to message patterns. An explicit HTTP 4xx (or a numeric Feishu
 * business rejection anywhere in the error/response) is a definitive
 * `rejected`; HTTP 5xx and response-less transport failures are `unknown`.
 */
export function classifyThrownAddOutcome(err: unknown): InviteAddOutcome {
  const e = err as any;
  const status = httpStatusOf(e);
  if (status !== undefined) {
    if (status >= 400 && status < 500) return 'rejected';
    if (status >= 500 && status < 600) return 'unknown';
  }
  if (businessCodeOf(e) !== undefined) return 'rejected';
  return classifyInviteFailureOutcome(errorMessageOf(err));
}

/**
 * Render a thrown add error with the real business reason preserved when the
 * SDK/HTTP response carries `response.data.code/msg` (or the error exposes
 * `code`/`msg`), so callers and the CLI do not lose the server's reason behind
 * a generic "Request failed with status code 400" message.
 */
export function describeThrownAddError(err: unknown): string {
  const e = err as any;
  const status = httpStatusOf(e);
  const bizCode = businessCodeOf(e);
  const dataMsg = typeof e?.response?.data?.msg === 'string'
    ? e.response.data.msg
    : typeof e?.response?.data?.message === 'string'
      ? e.response.data.message
      : typeof e?.msg === 'string'
        ? e.msg
        : undefined;
  const base = errorMessageOf(err);
  const suffix = [
    bizCode !== undefined ? `code: ${bizCode}` : undefined,
    status !== undefined ? `HTTP ${status}` : undefined,
  ].filter(Boolean).join(', ');
  if (dataMsg && suffix) return `${dataMsg} (${suffix})`;
  if (dataMsg) return dataMsg;
  if (suffix) return `${base} (${suffix})`;
  return base;
}

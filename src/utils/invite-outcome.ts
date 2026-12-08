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
  /eai_nodata/,
  /eai_noname/,
  /ehostunreach/,
  /enetunreach/,
  /enetdown/,
  /ehostdown/,
  /epipe/,
  /econnaborted/,
  /stream_premature_close/,
  /premature close/,
  /err_stream_destroyed/,
  /err_stream_write_after_end/,
  /und_err_socket/,
  /und_err_.*timeout/,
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
 * injected deps / string-only seams (where the caller only has an error
 * string); the production wrapper classifies thrown errors structurally via
 * {@link classifyThrownAddOutcome}, whose default is `unknown`.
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

/** Normalize `err.response.data`: SDKs usually give an object, but some
 *  transports surface the body as a JSON string. */
function responseDataOf(err: any): any {
  const data = err?.response?.data;
  if (typeof data === 'string') {
    try {
      return JSON.parse(data);
    } catch {
      return undefined;
    }
  }
  return data && typeof data === 'object' ? data : undefined;
}

function businessCodeOf(err: any): number | undefined {
  // Feishu SDK / axios-style error bodies carry the numeric business code in
  // response.data.code (object or JSON-string body); some SDK errors expose it
  // directly as err.code. Node system errors use STRING codes ('ETIMEDOUT')
  // and are ignored here (they are classified as transport unknown instead).
  const data = responseDataOf(err);
  const code = data?.code ?? err?.code;
  return typeof code === 'number' && Number.isInteger(code) ? code : undefined;
}

/**
 * Classify a THROWN add-members error from its structured shape. The boundary
 * is deliberately conservative toward `unknown`: a thrown exception means no
 * definitive per-id API answer reached the caller, and the add may have
 * committed server-side. Only shapes that carry an explicit Feishu refusal are
 * `rejected`:
 *  1. an HTTP 4xx response status (the server answered with a client rejection);
 *  2. a numeric Feishu business code in the error / response body.
 * HTTP 5xx, network/transport/stream/abort failures (any string code or
 * message), and every unrecognized thrown error default to `unknown` — the
 * classification must not depend on an exhaustive code/message table.
 * The string-only helper {@link classifyInviteFailureOutcome} keeps its own
 * rejected-default for injected dep results that only carry an error string.
 */
export function classifyThrownAddOutcome(err: unknown): InviteAddOutcome {
  const e = err as any;
  const status = httpStatusOf(e);
  if (status !== undefined) {
    // An explicit HTTP response reached us: 4xx is a definitive client/request
    // rejection; 5xx is a server-side failure whose write outcome is uncertain
    // (this takes precedence over any business code in the error body).
    if (status >= 400 && status < 500) return 'rejected';
    if (status >= 500 && status < 600) return 'unknown';
  }
  if (businessCodeOf(e) !== undefined) return 'rejected';
  // No definitive Feishu refusal: transport/stream/abort errors, unrecognized
  // codes/messages, and any other thrown shape all default to unknown.
  return 'unknown';
}

/**
 * Render a thrown add error with the real business reason preserved when the
 * SDK/HTTP response carries `response.data.code/msg` (object or JSON string,
 * or the error exposes `code`/`msg`), so callers and the CLI do not lose the
 * server's reason behind a generic "Request failed with status code 400".
 */
export function describeThrownAddError(err: unknown): string {
  const e = err as any;
  const status = httpStatusOf(e);
  const bizCode = businessCodeOf(e);
  const data = responseDataOf(e);
  const dataMsg = typeof data?.msg === 'string'
    ? data.msg
    : typeof data?.message === 'string'
      ? data.message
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

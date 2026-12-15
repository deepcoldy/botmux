import { request as httpsRequest } from 'node:https';
import { readFileSync } from 'node:fs';
import { rootCertificates } from 'node:tls';
import { ProxyAgent } from 'proxy-agent';
import { BytedcliBrokerError, type BytedcliChildResult } from './bytedcli-broker-process.js';
import type { BytedcliCredentialLease } from './bytedcli-broker-credentials.js';
import type { SkillApiDescriptor } from './bytedcli-skill-api.js';
import { bytedcliHostNetworkEnvironment } from './bytedcli-host-network.js';
import { safeDutyPlan } from './bytedcli-duty-plan.js';
import { parseBytedcliUpstreamDiagnostics, type BytedcliUpstreamDiagnostics } from '../cli/bytedcli-exec-protocol.js';
import type { IncomingHttpHeaders } from 'node:http';
export interface BytedcliHostApiInvocation {
  readonly requestRoot?: string; readonly home?: string; readonly cwd?: string;
  readonly descriptor: SkillApiDescriptor; readonly lease: BytedcliCredentialLease; readonly signal: AbortSignal;
  readonly outputLimitBytes: number; readonly onDispatch: () => void; readonly reserveOutput: (bytes: number) => boolean;
}
export type BytedcliHostApiRunner = (input: BytedcliHostApiInvocation) => Promise<BytedcliChildResult>;
const jsonResult = (data: unknown, exitCode = 0): BytedcliChildResult => ({ stdout: Buffer.from(JSON.stringify(data) + '\n'), stderr: Buffer.alloc(0), exitCode });
const dutyFailure = (code: 'DUTY_PLAN_NOT_FOUND' | 'DUTY_API_INVALID_RESPONSE' | 'DUTY_API_ERROR') =>
  jsonResult({ status: 'error', data: null, error: { code } }, 1);
function upstreamDiagnostics(status: number | undefined, headers: IncomingHttpHeaders, data: any, secret: string, signals?: ExactCodeSignals): BytedcliUpstreamDiagnostics | undefined {
  const metadata: Record<string, unknown> = {};
  const secrets = secret ? [secret, encodeURIComponent(secret), Buffer.from(secret).toString('base64')] : [];
  const add = (key: keyof BytedcliUpstreamDiagnostics, value: unknown) => {
    if (value === undefined || typeof value === 'string' && secrets.some(secret => value.includes(secret))) return;
    try { Object.assign(metadata, parseBytedcliUpstreamDiagnostics({ [key]: value })); } catch { /* untrusted metadata is omitted */ }
  };
  add('httpStatus', status);
  add('logId', headers['x-tt-logid'] ?? headers['x-request-id']);
  // Prefer the path-aware exact lexeme of the actually-failing code so extreme
  // JSON numbers are not shown rounded by JSON.parse; fall back to parsed selection.
  let exactFailing: ExactCodeValue | undefined;
  if (signals?.errorCode && exactErrorCodeFailure(signals.errorCode)) exactFailing = signals.errorCode;
  else if (signals?.code && exactBusinessCodeFailure(signals.code)) exactFailing = signals.code;
  else if (signals?.errorNestedCode && exactBusinessCodeFailure(signals.errorNestedCode)) exactFailing = signals.errorNestedCode;
  const code = exactFailing?.exact ?? selectBusinessCode(data);
  add('businessCode', typeof code === 'number' && Number.isSafeInteger(code) ? String(code) : code);
  return Object.keys(metadata).length ? parseBytedcliUpstreamDiagnostics(metadata) : undefined;
}
/** Exact decimal-string equality against a small integer target, without
 * IEEE-754 conversion so long decimals (`200.000…001`, tiny `0.000…001`)
 * keep their true nonzero/non-200 meaning. */
function exactDecimalEqualsInteger(raw: string, target: 0 | 200): boolean {
  const s = raw.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(s)) return false;
  const negative = s[0] === '-';
  const body = s.replace(/^[+-]/, '');
  const dot = body.indexOf('.');
  const intPart = (dot === -1 ? body : body.slice(0, dot)).replace(/^0+/, '') || '0';
  const fracPart = dot === -1 ? '' : body.slice(dot + 1).replace(/0+$/, '');
  if (fracPart !== '') return false;
  if (negative) return target === 0 && intPart === '0';
  return intPart === String(target);
}

type NumericCodeClass = 'success' | 'failure' | 'nonnumeric';
/** Canonical exact decimal for a numeric-ish string (accepts exponent). */
function canonicalNumericString(code: string): string | null {
  const trimmed = code.trim();
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)
    ? expandNumericLexeme(trimmed)
    : null;
}
function classifyBusinessCode(code: unknown): NumericCodeClass {
  if (typeof code === 'number') return code === 0 || code === 200 ? 'success' : 'failure';
  if (typeof code === 'string') {
    const canon = canonicalNumericString(code);
    if (canon === null) return 'nonnumeric';
    return exactDecimalEqualsInteger(canon, 0) || exactDecimalEqualsInteger(canon, 200) ? 'success' : 'failure';
  }
  return 'nonnumeric';
}
function classifyErrorCode(code: unknown): NumericCodeClass {
  if (typeof code === 'number') return code === 0 ? 'success' : 'failure';
  if (typeof code === 'string') {
    const canon = canonicalNumericString(code);
    if (canon === null) return 'nonnumeric';
    return exactDecimalEqualsInteger(canon, 0) ? 'success' : 'failure';
  }
  return 'nonnumeric';
}
/** A numeric business code outside {0,200} fails closed; non-numeric enum
 * strings are neutral here (they arrive via `data.error`). */
function isNonSuccessBusinessCode(code: unknown): boolean {
  return classifyBusinessCode(code) === 'failure';
}
function isNonZeroErrorCode(code: unknown): boolean {
  return classifyErrorCode(code) === 'failure';
}
/** Pick the code that actually signals failure when several fields coexist
 * (e.g. `{error:{code:0},error_code:600013}` must report 600013, not 0). */
function selectBusinessCode(data: any): unknown {
  const nested = data?.error?.code;
  const topCode = data?.code;
  const errorCode = data?.error_code;
  // A non-numeric nested enum code is an explicit provider error.
  if (typeof nested === 'string' && nested.length > 0 && classifyBusinessCode(nested) === 'nonnumeric') return nested;
  // Prefer a numeric field whose value fails its own success set.
  if (classifyErrorCode(errorCode) === 'failure') return errorCode;
  if (classifyBusinessCode(topCode) === 'failure') return topCode;
  if (classifyBusinessCode(nested) === 'failure') return nested;
  // Nothing failing: report the most specific present code for diagnostics.
  return nested ?? topCode ?? errorCode;
}

/** Expand a JSON number lexeme (including exponent) into an exact decimal
 * string so extreme values (`1e-999`, `200.000…001`) keep their true value
 * instead of being rounded by JSON.parse to IEEE-754 0/200. */
function expandNumericLexeme(lexeme: string): string {
  const m = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(lexeme);
  if (!m) return lexeme;
  const sign = m[1] === '-' ? '-' : '';
  const intDigits = m[2] ?? '0';
  const fracDigits = m[3] ?? '';
  const exponent = m[4] === undefined ? 0 : Number(m[4]);
  // Value = digits with the decimal point after intDigits, shifted by exponent.
  let digits = intDigits + fracDigits;
  let point = intDigits.length + exponent; // position of decimal point from left of digits
  if (point <= 0) digits = '0'.repeat(-point + 1) + digits;
  if (point > digits.length) digits = digits + '0'.repeat(point - digits.length);
  if (point <= 0) {
    // point at/before start: value 0.000…digits
    return sign + '0.' + '0'.repeat(-point) + digits;
  }
  if (point >= digits.length) return sign + digits + '0'.repeat(point - digits.length);
  return sign + digits.slice(0, point) + '.' + digits.slice(point);
}

export interface ExactCodeValue {
  /** Exact decimal-ish value (number lexeme expanded; string decoded). */
  readonly exact: string;
  /** True when the source token was a JSON number. */
  readonly numeric: boolean;
}
export interface ExactCodeSignals {
  code?: ExactCodeValue;         // root `code`
  errorCode?: ExactCodeValue;    // root `error_code`
  errorNestedCode?: ExactCodeValue; // `error.code`
}

function skipJsonWhitespace(text: string, i: number): number {
  while (i < text.length && /\s/.test(text[i]!)) i++;
  return i;
}
/** Index after the JSON value starting at i. Linear and string/escape aware. */
function skipJsonValue(text: string, i: number): number {
  i = skipJsonWhitespace(text, i);
  const n = text.length;
  const c = text[i];
  if (c === '"') {
    i++;
    while (i < n) {
      if (text[i] === '\\') { i += 2; continue; }
      if (text[i] === '"') return i + 1;
      i++;
    }
    return i;
  }
  if (c === '{' || c === '[') {
    const open = c; const close = c === '{' ? '}' : ']';
    let depth = 0;
    while (i < n) {
      const ch = text[i];
      if (ch === '"') {
        i++;
        while (i < n) { if (text[i] === '\\') { i += 2; continue; } if (text[i] === '"') { i++; break; } i++; }
        continue;
      }
      if (ch === open) depth++;
      else if (ch === close) { depth--; if (depth === 0) return i + 1; }
      i++;
    }
    return i;
  }
  while (i < n && !/[\s,}\]]/.test(text[i]!)) i++;
  return i;
}
/** Read a scalar code value at i (string or number); null/object → undefined. */
function readScalarCode(text: string, i: number): ExactCodeValue | undefined {
  i = skipJsonWhitespace(text, i);
  const c = text[i];
  if (c === '"') {
    const end = skipJsonValue(text, i);
    const raw = text.slice(i, end);
    try { return { exact: JSON.parse(raw) as string, numeric: false }; } catch { return { exact: raw, numeric: false }; }
  }
  if (c === '-' || (c >= '0' && c <= '9')) {
    const start = i;
    while (i < text.length && /[0-9eE+\-.]/.test(text[i]!)) i++;
    return { exact: expandNumericLexeme(text.slice(start, i)), numeric: true };
  }
  return undefined;
}
function readStringKey(text: string, i: number): { key: string; end: number } | undefined {
  if (text[i] !== '"') return undefined;
  const end = skipJsonValue(text, i);
  const raw = text.slice(i, end);
  try { return { key: JSON.parse(raw) as string, end }; } catch { return { key: raw, end }; }
}

/** Path-aware, lossless extraction of the three status-code fields. Only root
 * `code`/`error_code` and `error.code` are considered, so unrelated nested
 * codes (e.g. `metadata.code`) cannot cause a false failure. Unicode-escaped
 * keys (`code`) are decoded by JSON.parse of the key token. O(body). */
export function extractExactCodeSignals(text: string): ExactCodeSignals {
  const signals: ExactCodeSignals = {};
  let i = skipJsonWhitespace(text, 0);
  if (text[i] !== '{') return signals;
  i++;
  while (i < text.length && text[i] !== '}') {
    i = skipJsonWhitespace(text, i);
    if (text[i] === '}') break;
    const keyToken = readStringKey(text, i);
    if (!keyToken) { i = skipJsonValue(text, i); continue; }
    i = skipJsonWhitespace(text, keyToken.end);
    if (text[i] === ':') i++;
    i = skipJsonWhitespace(text, i);
    const key = keyToken.key;
    if (key === 'code' || key === 'error_code') {
      const value = readScalarCode(text, i);
      if (value) {
        if (key === 'code') signals.code = value; else signals.errorCode = value;
      }
      i = skipJsonValue(text, i);
    } else if (key === 'error' && text[i] === '{') {
      // Immediate `error.code` only.
      let j = i + 1;
      const errEnd = skipJsonValue(text, i);
      while (j < errEnd && text[j] !== '}') {
        j = skipJsonWhitespace(text, j);
        if (text[j] === '}') break;
        const ek = readStringKey(text, j);
        if (!ek) { j = skipJsonValue(text, j); continue; }
        j = skipJsonWhitespace(text, ek.end);
        if (text[j] === ':') j++;
        j = skipJsonWhitespace(text, j);
        if (ek.key === 'code') {
          const v = readScalarCode(text, j);
          if (v) signals.errorNestedCode = v;
        }
        j = skipJsonValue(text, j);
      }
      i = errEnd;
    } else {
      i = skipJsonValue(text, i);
    }
    i = skipJsonWhitespace(text, i);
    if (text[i] === ',') i++;
  }
  return signals;
}

/** Canonical exact decimal for a code value (expands exponent strings). */
function canonicalCodeDecimal(value: ExactCodeValue | undefined): string | null {
  if (!value) return null;
  const candidate = value.numeric ? value.exact : (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.exact.trim())
    ? expandNumericLexeme(value.exact.trim()) : value.exact);
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(candidate) ? candidate : null;
}
function exactBusinessCodeFailure(value: ExactCodeValue | undefined): boolean {
  const dec = canonicalCodeDecimal(value);
  if (dec === null) return false; // non-numeric enum string is neutral here
  return !exactDecimalEqualsInteger(dec, 0) && !exactDecimalEqualsInteger(dec, 200);
}
function exactErrorCodeFailure(value: ExactCodeValue | undefined): boolean {
  const dec = canonicalCodeDecimal(value);
  if (dec === null) return false;
  return !exactDecimalEqualsInteger(dec, 0);
}

/** Raw-body numeric code lexemes whose exact value is not a success code. */
function rawNumericCodeFailure(signals: ExactCodeSignals): boolean {
  return exactBusinessCodeFailure(signals.code)
    || exactErrorCodeFailure(signals.errorCode)
    || exactBusinessCodeFailure(signals.errorNestedCode);
}

/** Duty responses fail closed on any present code/error_code that is not an
 * exact success representation (including null, enum strings and exponent
 * strings), matching the legacy predicate's strictness. */
function dutyCodeFailure(data: any): boolean {
  if (data?.code !== undefined) {
    const ok = typeof data.code === 'number' ? (data.code === 0 || data.code === 200)
      : typeof data.code === 'string' ? (exactDecimalEqualsInteger(data.code, 0) || exactDecimalEqualsInteger(data.code, 200))
      : false; // null / object / boolean present is not a success code
    if (!ok) return true;
  }
  if (data?.error_code !== undefined) {
    const ok = typeof data.error_code === 'number' ? data.error_code === 0
      : typeof data.error_code === 'string' ? exactDecimalEqualsInteger(data.error_code, 0)
      : false;
    if (!ok) return true;
  }
  return false;
}
/** Error bodies are bounded metadata JSON normally delivered with the headers.
 * A stalled/partial non-2xx drain must not hold a broker slot until the full
 * operation deadline; after this grace we fail with the header diagnostics. */
export const BYTEDCLI_ERROR_BODY_TIMEOUT_MS = 5000;
/** Frozen daemon networking only. Never consult Agent/process env at dispatch.
 * Node HTTPS does not follow redirects. A fresh agent prevents shared cookies. */
export function createBytedcliHostApiRunner(network: Readonly<NodeJS.ProcessEnv>, stillCurrent: () => boolean, requestTransport: typeof httpsRequest = httpsRequest): BytedcliHostApiRunner {
  const env = bytedcliHostNetworkEnvironment(network);
  const proxy = env.https_proxy ?? env.HTTPS_PROXY ?? env.http_proxy ?? env.HTTP_PROXY ?? '';
  const noProxy = (env.no_proxy ?? env.NO_PROXY ?? '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
  const proxyUrl = proxy ? new URL(proxy) : undefined;
  if (proxyUrl && !['http:', 'https:'].includes(proxyUrl.protocol) || env.SSL_CERT_DIR) throw new BytedcliBrokerError('executor_unavailable');
  const ca = Object.freeze([...(env.SSL_CERT_FILE ? [readFileSync(env.SSL_CERT_FILE, 'utf8')] : rootCertificates),
    ...(env.NODE_EXTRA_CA_CERTS ? [readFileSync(env.NODE_EXTRA_CA_CERTS, 'utf8')] : [])]);
  const proxyFor = (url: string) => {
    const target = new URL(url); const host = target.hostname.toLowerCase();
    return noProxy.some(rule => rule === '*' || rule === host || rule === `${host}:${target.port || '443'}`
      || rule.startsWith('.') && host.endsWith(rule)) ? '' : proxy;
  };
  return async input => {
    if (!stillCurrent()) throw new BytedcliBrokerError('executor_unavailable');
    if (input.signal.aborted) throw new BytedcliBrokerError('cancelled');
    const { descriptor: api, lease } = input;
    if ((lease.realm ?? 'bytecloud') !== api.realm) throw new BytedcliBrokerError('actor_identity_unverified');
    if (api.dutyPlan && (!lease.accountUsername || !/^[A-Za-z0-9_.@-]{1,256}$/.test(lease.accountUsername))) throw new BytedcliBrokerError('actor_identity_unverified');
    const headers = { ...api.headers, ...(api.realm === 'gdpr' ? { cookie: `permission=true; gdpr=${lease.jwt}` } : { 'x-jwt-token': lease.jwt }),
      ...(api.dutyPlan ? { 'x-action-user': lease.accountUsername! } : {}) };
    const body = api.body === undefined ? undefined : JSON.stringify(api.body);
    const agent = new ProxyAgent({ getProxyForUrl: proxyFor, ca: [...ca], rejectUnauthorized: true });
    try {
      return await new Promise<BytedcliChildResult>((resolve, reject) => {
        let upstream: BytedcliUpstreamDiagnostics | undefined;
        const fail = (error: unknown) => reject(new BytedcliBrokerError(
          error instanceof BytedcliBrokerError ? error.code : 'upstream_failed', upstream));
        const request = requestTransport(api.url, { method: api.method, headers, agent, ca: [...ca], rejectUnauthorized: true, signal: input.signal }, response => {
          upstream = upstreamDiagnostics(response.statusCode, response.headers, undefined, lease.jwt);
          if (api.dutyPlan && response.statusCode === 404) {
            response.destroy();
            resolve(api.dutyPlan.format === 'results' ? jsonResult({ status: 'success', data: { results: [], count: 0 } }) : dutyFailure('DUTY_PLAN_NOT_FOUND'));
            return;
          }
          const httpOk = !!response.statusCode && response.statusCode >= 200 && response.statusCode < 300;
          const chunks: Buffer[] = []; let size = 0;
          const sse = httpOk && api.id === 'skill-api.mindai.tasks.events';
          let sseTimer: ReturnType<typeof setTimeout> | undefined;
          let errorBodyTimer: ReturnType<typeof setTimeout> | undefined;
          const clearErrorBodyTimer = () => { if (errorBodyTimer) { clearTimeout(errorBodyTimer); errorBodyTimer = undefined; } };
          const finishSse = (continued = false) => {
            if (!sse) return;
            if (sseTimer) clearTimeout(sseTimer);
            if (!stillCurrent()) { response.destroy(); reject(new BytedcliBrokerError('executor_unavailable')); return; }
            const received = Buffer.concat(chunks).toString('utf8');
            const boundary = [...received.matchAll(/\r?\n\r?\n/g)].at(-1);
            const events = continued ? (boundary ? received.slice(0,boundary.index!+boundary[0].length) : '') : received;
            response.destroy(); resolve({stdout:Buffer.from(JSON.stringify({status:'success',data:{events,continued}})+'\n'),stderr:Buffer.alloc(0),exitCode:0});
          };
          if (sse) sseTimer = setTimeout(()=>finishSse(true), 15000);
          // Non-2xx is already a failure at headers. Give the small JSON error
          // body a bounded chance to add a business code, then fail fast with
          // the safe header diagnostics instead of waiting for the deadline.
          if (!httpOk) errorBodyTimer = setTimeout(() => {
            clearErrorBodyTimer();
            fail(new BytedcliBrokerError('upstream_failed'));
            response.destroy();
          }, BYTEDCLI_ERROR_BODY_TIMEOUT_MS);
          response.once('close',()=>{if(sseTimer)clearTimeout(sseTimer);clearErrorBodyTimer();});
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > input.outputLimitBytes || !input.reserveOutput(chunk.length)) {
              const error = new BytedcliBrokerError('output_limit');
              fail(error); response.destroy(error); return;
            }
            chunks.push(Buffer.from(chunk));
          });
          response.once('error', fail);
          response.once('end', () => {
            clearErrorBodyTimer();
            if (sse) {finishSse();return;}
            try {
              if (!stillCurrent()) throw new BytedcliBrokerError('executor_unavailable');
              const text = Buffer.concat(chunks).toString('utf8');
              let data: any;
              try { data = JSON.parse(text); } catch {
                if (httpOk && api.dutyPlan) { resolve(dutyFailure('DUTY_API_INVALID_RESPONSE')); return; }
                throw new BytedcliBrokerError('upstream_failed');
              }
              // Best-effort exact scan: it must never break the primary parse.
              let signals: ExactCodeSignals = {};
              try { signals = extractExactCodeSignals(text); } catch { signals = {}; }
              upstream = upstreamDiagnostics(response.statusCode, response.headers, data, lease.jwt, signals);
              if (!httpOk) throw new BytedcliBrokerError('upstream_failed');
              // Exact raw lexeme scan keeps extreme JSON numbers precise despite parse loss.
              const rawCodeFailure = rawNumericCodeFailure(signals);
              if (api.dutyPlan) {
                if (data?.success === false || data?.error
                  || dutyCodeFailure(data) || rawCodeFailure) { resolve(dutyFailure('DUTY_API_ERROR')); return; }
                let plan: Record<string, any>;
                try { plan = safeDutyPlan(data, api.dutyPlan.name); } catch { resolve(dutyFailure('DUTY_API_INVALID_RESPONSE')); return; }
                data = api.dutyPlan.format === 'native' ? { name: plan.name, host: new URL(api.url).origin, action_user: lease.accountUsername, plan }
                  : { results: [plan], count: 1 };
              } else if (data?.success === false || data?.error
                || isNonSuccessBusinessCode(data?.code) || isNonZeroErrorCode(data?.error_code)
                || rawCodeFailure) throw new BytedcliBrokerError('upstream_failed');
              resolve({ stdout: Buffer.from(JSON.stringify({ status: 'success', data }) + '\n'), stderr: Buffer.alloc(0), exitCode: 0 });
            } catch (error) { fail(error); }
          });
        });
        request.once('error', fail);
        // Fence conservatively before the first possible byte leaves the host.
        input.onDispatch(); request.end(body);
      });
    } finally { agent.destroy(); }
  };
}

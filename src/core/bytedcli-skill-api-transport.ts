import { request as httpsRequest } from 'node:https';
import { readFileSync } from 'node:fs';
import { rootCertificates } from 'node:tls';
import { ProxyAgent } from 'proxy-agent';
import { BytedcliBrokerError, type BytedcliChildResult } from './bytedcli-broker-process.js';
import type { BytedcliCredentialLease } from './bytedcli-broker-credentials.js';
import type { SkillApiDescriptor } from './bytedcli-skill-api.js';
import { bytedcliHostNetworkEnvironment } from './bytedcli-host-network.js';
import { parseBytedcliHostApiProxyRoutes, parseBytedcliHostApiDirectRoutes, type BytedcliHostApiProxyRoute, type BytedcliHostApiDirectRoute } from './bytedcli-host-api-proxy.js';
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
type CodeClass = 'zero' | 'twohundred' | 'other' | 'nonnumeric';

/** Exact, allocation-safe classification of a code token (JSON number lexeme
 * or numeric string). Handles arbitrary exponents without expanding to a
 * potentially enormous decimal string. `200`/`200.0`/`2.00e2` → twohundred,
 * `0`/`0.0`/`0e999` → zero, anything else numeric → other, non-numeric →
 * nonnumeric. */
function classifyCodeToken(raw: unknown): CodeClass {
  if (typeof raw === 'number') raw = Number.isFinite(raw) ? String(raw) : 'nonnumeric';
  if (typeof raw !== 'string') return 'nonnumeric';
  const m = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(raw.trim());
  if (!m) return 'nonnumeric';
  const negative = m[1] === '-';
  const intDigits = m[2] ?? '';
  const fracDigits = m[3] ?? m[4] ?? '';
  if (/^0+$/.test(intDigits + fracDigits)) return 'zero';
  let exp = 0n;
  const expRaw = m[5];
  if (expRaw !== undefined) {
    try {
      // Saturate absurd exponent lengths; they can never equal the small
      // success exponents once the bounded fraction length is accounted for.
      exp = expRaw.length > 12
        ? (expRaw.startsWith('-') ? -1000000000000n : 1000000000000n)
        : BigInt(expRaw);
    } catch {
      exp = expRaw.startsWith('-') ? -1000000000000n : 1000000000000n;
    }
  }
  // value = integer(int+frac) * 10^(exp - fracLen). Strip trailing zeros from
  // the mantissa and fold their count into the exponent.
  const E = exp - BigInt(fracDigits.length);
  let D = (intDigits + fracDigits).replace(/^0+/, '');
  let k = 0n;
  while (D.length > 1 && D.endsWith('0')) { D = D.slice(0, -1); k++; }
  const shift = E + k;
  if (!negative && D === '2' && shift === 2n) return 'twohundred';
  return 'other';
}

type NumericCodeClass = 'success' | 'failure' | 'nonnumeric';
function classifyBusinessCode(code: unknown): NumericCodeClass {
  const c = classifyCodeToken(code);
  if (c === 'zero' || c === 'twohundred') return 'success';
  if (c === 'other') return 'failure';
  return 'nonnumeric';
}
function classifyErrorCode(code: unknown): NumericCodeClass {
  const c = classifyCodeToken(code);
  if (c === 'zero') return 'success';
  if (c === 'other') return 'failure';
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

export interface ExactCodeValue {
  /** Raw token for numbers (lexeme) or decoded string for strings. */
  readonly exact: string;
  /** True when the source token was a JSON number. */
  readonly numeric: boolean;
}
export interface ExactCodeSignals {
  code?: ExactCodeValue;         // root `code`
  errorCode?: ExactCodeValue;    // root `error_code`
  errorNestedCode?: ExactCodeValue; // `error.code`
}

/** Path-aware, lossless extraction of the three status-code fields. Only root
 * `code`/`error_code` and `error.code` are captured, so unrelated nested codes
 * (e.g. `metadata.code`) cannot cause a false failure. Keys are decoded, so
 * Unicode-escaped keys (`code`) match. The recursive descent always
 * advances, so it cannot loop; callers wrap it best-effort. */
export function extractExactCodeSignals(text: string): ExactCodeSignals {
  const signals: ExactCodeSignals = {};
  let i = 0;
  const n = text.length;
  const ws = (): void => { while (i < n && /\s/.test(text[i]!) ) i++; };

  function readString(): string {
    i++; // opening quote
    let out = '';
    while (i < n) {
      const c = text[i]!;
      if (c === '\\') {
        const e = text[i + 1];
        if (e === 'u') { out += String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16)); i += 6; }
        else {
          out += ({ '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' } as Record<string, string>)[e ?? ''] ?? e ?? '';
          i += 2;
        }
      } else if (c === '"') { i++; return out; }
      else { out += c; i++; }
    }
    return out;
  }
  function readNumber(): string {
    const start = i;
    while (i < n && /[0-9eE+\-.]/.test(text[i]!)) i++;
    return text.slice(start, i);
  }
  function capture(path: string[], value: string, numeric: boolean): void {
    if (path.length === 1 && path[0] === 'code') signals.code = { exact: value, numeric };
    else if (path.length === 1 && path[0] === 'error_code') signals.errorCode = { exact: value, numeric };
    else if (path.length === 2 && path[0] === 'error' && path[1] === 'code') signals.errorNestedCode = { exact: value, numeric };
  }

  // Consume exactly one JSON value starting at i (whitespace skipped). Every
  // container consumes its matching close exactly once; the loops never eat
  // the close themselves.
  function parseValue(path: string[]): void {
    ws();
    if (i >= n) return;
    const c = text[i];
    if (c === '{') {
      i++;
      while (i < n) {
        ws();
        if (text[i] === '}') break;
        if (text[i] !== '"') { i++; continue; } // malformed safeguard
        const key = readString();
        ws();
        if (text[i] === ':') i++;
        parseValue([...path, key]);
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') break;
        i++; // malformed safeguard: guarantee progress
      }
      if (i < n && text[i] === '}') i++;
    } else if (c === '[') {
      i++;
      let idx = 0;
      while (i < n) {
        ws();
        if (text[i] === ']') break;
        if (text[i] === ',') { i++; continue; }
        parseValue([...path, String(idx)]);
        idx++;
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') break;
        i++; // malformed safeguard
      }
      if (i < n && text[i] === ']') i++;
    } else if (c === '"') {
      capture(path, readString(), false);
    } else if (c === '-' || (c >= '0' && c <= '9')) {
      capture(path, readNumber(), true);
    } else {
      while (i < n && /[A-Za-z]/.test(text[i]!)) i++; // true/false/null
    }
  }

  parseValue([]);
  return signals;
}

function exactBusinessCodeFailure(value: ExactCodeValue | undefined): boolean {
  if (!value) return false;
  return classifyCodeToken(value.exact) === 'other';
}
function exactErrorCodeFailure(value: ExactCodeValue | undefined): boolean {
  if (!value) return false;
  return classifyCodeToken(value.exact) === 'other';
}
/** Raw-body code lexemes whose exact value is not a success code. */
function rawNumericCodeFailure(signals: ExactCodeSignals): boolean {
  return exactBusinessCodeFailure(signals.code)
    || exactErrorCodeFailure(signals.errorCode)
    || exactBusinessCodeFailure(signals.errorNestedCode);
}

/** Duty responses fail closed on any present code/error_code that is not an
 * exact success representation (including null, enum strings and exponent
 * strings), matching the legacy predicate's strictness. */
function dutyCodeFailure(data: any): boolean {
  if (data?.code !== undefined && classifyCodeToken(data.code) !== 'zero' && classifyCodeToken(data.code) !== 'twohundred') return true;
  if (data?.error_code !== undefined && classifyCodeToken(data.error_code) !== 'zero') return true;
  return false;
}
/** Error bodies are bounded metadata JSON normally delivered with the headers.
 * A stalled/partial non-2xx drain must not hold a broker slot until the full
 * operation deadline; after this grace we fail with the header diagnostics. */
export const BYTEDCLI_ERROR_BODY_TIMEOUT_MS = 5000;
/** Frozen daemon networking only. Never consult Agent/process env at dispatch.
 * Node HTTPS does not follow redirects. A fresh agent prevents shared cookies. */
export function createBytedcliHostApiRunner(network: Readonly<NodeJS.ProcessEnv>, stillCurrent: () => boolean, requestTransport: typeof httpsRequest = httpsRequest,
  apiProxyRoutes: readonly BytedcliHostApiProxyRoute[] = [], apiDirectRoutes: readonly BytedcliHostApiDirectRoute[] = []): BytedcliHostApiRunner {
  const env = bytedcliHostNetworkEnvironment(network);
  const routes = new Map(parseBytedcliHostApiProxyRoutes(JSON.stringify(apiProxyRoutes)).map(route => [route.hostname, route.proxy]));
  const direct = new Map(parseBytedcliHostApiDirectRoutes(JSON.stringify(apiDirectRoutes)).map(route => [route.hostname, route.family]));
  if ([...direct.keys()].some(host => routes.has(host))) throw new BytedcliBrokerError('executor_unavailable');
  const proxy = env.https_proxy ?? env.HTTPS_PROXY ?? env.http_proxy ?? env.HTTP_PROXY ?? '';
  const noProxy = (env.no_proxy ?? env.NO_PROXY ?? '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
  const proxyUrl = proxy ? new URL(proxy) : undefined;
  if (proxyUrl && !['http:', 'https:'].includes(proxyUrl.protocol) || env.SSL_CERT_DIR) throw new BytedcliBrokerError('executor_unavailable');
  const ca = Object.freeze([...(env.SSL_CERT_FILE ? [readFileSync(env.SSL_CERT_FILE, 'utf8')] : rootCertificates),
    ...(env.NODE_EXTRA_CA_CERTS ? [readFileSync(env.NODE_EXTRA_CA_CERTS, 'utf8')] : [])]);
  const proxyFor = (url: string) => {
    const target = new URL(url); const host = target.hostname.toLowerCase();
    const dedicated = routes.get(host);
    if (dedicated) return dedicated;
    if (direct.has(host)) return '';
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
        const family = direct.get(new URL(api.url).hostname.toLowerCase());
        const request = requestTransport(api.url, { method: api.method, headers, agent, ca: [...ca], rejectUnauthorized: true, signal: input.signal,
          ...(family ? { family } : {}) }, response => {
          upstream = upstreamDiagnostics(response.statusCode, response.headers, undefined, lease.jwt);
          if (api.dutyPlan && response.statusCode === 404) {
            response.destroy();
            resolve(api.dutyPlan.format === 'results' ? jsonResult({ status: 'success', data: { results: [], count: 0 } }) : dutyFailure('DUTY_PLAN_NOT_FOUND'));
            return;
          }
          const httpOk = !!response.statusCode && response.statusCode >= 200 && response.statusCode < 300;
          const chunks: Buffer[] = []; let size = 0;
          const sse = httpOk && api.responseMode === 'sse';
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

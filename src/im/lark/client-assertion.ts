import * as Lark from '@larksuiteoapi/node-sdk';
import { normalizeOpenApiBaseUrl } from './open-api-base-url.js';

export type LarkClientAssertionConfig = {
  /** Built-in TSP provider config. Preferred for ByteDance deployments. */
  tsp?: {
    /**
     * Identity type:
     * - workload (default): service PSM identity (`psm` is required).
     * - personal: user-federated ZTI identity (`psm` is optional; `doas` omits `--psm`
     *   and defaults to `--no-interaction`, deriving the username from `SEC_TOKEN_STRING`
     *   when `psm` is omitted).
     */
    identity?: 'workload' | 'personal';
    psm?: string;
    /**
     * Provider execution mode:
     * - auto: Node uses in-process TSP provider; Bun uses external Node helper to
     *   avoid loading zti-helper NAPI into the Bun process.
     * - in-process: always load @byted/tsp-creds-provider in the current process.
     * - external-node: always spawn a Node helper process.
     */
    mode?: 'auto' | 'in-process' | 'external-node';
    /** TSP_ENV passed to the provider/helper (for example CN, BOE or I18N-TT). */
    env?: string;
    /** TSP_RUNTIME_ENV passed to the provider/helper (for example ByteDance). */
    runtimeEnv?: string;
    /** Optional doas wrapper for external-node mode. */
    doas?: {
      psm?: string;
      env?: string;
      type?: string;
      bin?: string;
      /** Pass `--no-interaction` to fail fast instead of blocking on interactive login. Defaults to true when `identity: 'personal'`. */
      noInteraction?: boolean;
      extraArgs?: string[];
    };
    /** Node executable for external-node mode. Defaults to `node`. */
    nodeBin?: string;
    /** Override helper path for tests or custom deployments. */
    helperPath?: string;
    /** Working directory for the external helper. Defaults to the botmux process cwd. */
    helperCwd?: string;
    /** External helper timeout in milliseconds. Defaults to 15s. */
    timeoutMs?: number;
    tokenExchangeEndpoint?: string;
    tspEndpoint?: string;
    tspHeaders?: Record<string, string>;
    logLevel?: string;
    refreshIntervalMs?: number;
  };
  /** Shell command that prints either a raw assertion string or JSON containing an assertion. */
  command?: string;
  /** Optional command arguments. Prefer this over embedding quoting into command. */
  args?: string[];
  /** Optional working directory for the provider command. */
  cwd?: string;
  /** Additional environment variables for the provider command. */
  env?: Record<string, string>;
  /** Optional explicit OAuth base URL origin for token exchange (e.g. `https://accounts.feishu.cn`). */
  oauthBaseUrl?: string;
  /** Optional proxy target service returned to the Lark SDK. */
  targetService?: string;
  /** Optional proxy target prefix returned to the Lark SDK. */
  targetPrefix?: string;
  /** Command timeout in milliseconds. Defaults to 10s. */
  timeoutMs?: number;
};

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every(item => typeof item === 'string') ? value : undefined;
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw !== 'string') return undefined;
    out[key] = raw;
  }
  return out;
}

function tspMode(value: unknown): 'auto' | 'in-process' | 'external-node' | undefined {
  if (value === undefined) return undefined;
  return value === 'auto' || value === 'in-process' || value === 'external-node' ? value : undefined;
}

function tspIdentity(value: unknown): 'workload' | 'personal' | undefined {
  if (value === undefined) return undefined;
  return value === 'workload' || value === 'personal' ? value : undefined;
}

type TspDoasConfig = NonNullable<NonNullable<LarkClientAssertionConfig['tsp']>['doas']>;

function normalizeDoasConfig(value: unknown): TspDoasConfig | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entry = value as Record<string, unknown>;
  const extraArgs = entry.extraArgs === undefined ? undefined : stringArray(entry.extraArgs);
  if (entry.extraArgs !== undefined && !extraArgs) return undefined;
  if (entry.noInteraction !== undefined && typeof entry.noInteraction !== 'boolean') return undefined;
  return {
    ...(nonEmptyString(entry.psm) ? { psm: nonEmptyString(entry.psm) } : {}),
    ...(nonEmptyString(entry.env) ? { env: nonEmptyString(entry.env) } : {}),
    ...(nonEmptyString(entry.type) ? { type: nonEmptyString(entry.type) } : {}),
    ...(nonEmptyString(entry.bin) ? { bin: nonEmptyString(entry.bin) } : {}),
    ...(entry.noInteraction !== undefined ? { noInteraction: entry.noInteraction } : {}),
    ...(extraArgs ? { extraArgs } : {}),
  };
}

function normalizeOptionalOauthBaseUrl(value: unknown): { ok: true; value?: string } | { ok: false } {
  if (value === undefined) return { ok: true };
  if (typeof value !== 'string' || !value.trim()) return { ok: false };
  try {
    return { ok: true, value: normalizeOpenApiBaseUrl(value.trim()) };
  } catch {
    return { ok: false };
  }
}

export function normalizeLarkClientAssertionConfig(value: unknown): LarkClientAssertionConfig | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entry = value as Record<string, unknown>;
  const oauthBaseUrl = normalizeOptionalOauthBaseUrl(entry.oauthBaseUrl);
  if (!oauthBaseUrl.ok) return undefined;
  const tsp = entry.tsp;
  if (tsp !== undefined) {
    if (!tsp || typeof tsp !== 'object' || Array.isArray(tsp)) return undefined;
    const rawTsp = tsp as Record<string, unknown>;
    const identity = tspIdentity(rawTsp.identity);
    if (rawTsp.identity !== undefined && !identity) return undefined;
    const psm = nonEmptyString(rawTsp.psm);
    if (rawTsp.psm !== undefined && !psm) return undefined;
    if (identity !== 'personal' && !psm) return undefined;
    const mode = tspMode(rawTsp.mode);
    if (rawTsp.mode !== undefined && !mode) return undefined;
    const doas = normalizeDoasConfig(rawTsp.doas);
    if (rawTsp.doas !== undefined && !doas) return undefined;
    const tspHeaders = rawTsp.tspHeaders === undefined ? undefined : stringRecord(rawTsp.tspHeaders);
    if (rawTsp.tspHeaders !== undefined && !tspHeaders) return undefined;
    const refreshIntervalMs = rawTsp.refreshIntervalMs;
    if (refreshIntervalMs !== undefined && (!Number.isInteger(refreshIntervalMs) || (refreshIntervalMs as number) <= 0)) return undefined;
    const timeoutMs = rawTsp.timeoutMs;
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || (timeoutMs as number) <= 0)) return undefined;
    return {
      tsp: {
        ...(identity ? { identity } : {}),
        ...(psm ? { psm } : {}),
        ...(mode ? { mode } : {}),
        ...(nonEmptyString(rawTsp.env) ? { env: nonEmptyString(rawTsp.env) } : {}),
        ...(nonEmptyString(rawTsp.runtimeEnv) ? { runtimeEnv: nonEmptyString(rawTsp.runtimeEnv) } : {}),
        ...(doas ? { doas } : {}),
        ...(nonEmptyString(rawTsp.nodeBin) ? { nodeBin: nonEmptyString(rawTsp.nodeBin) } : {}),
        ...(nonEmptyString(rawTsp.helperPath) ? { helperPath: nonEmptyString(rawTsp.helperPath) } : {}),
        ...(nonEmptyString(rawTsp.helperCwd) ? { helperCwd: nonEmptyString(rawTsp.helperCwd) } : {}),
        ...(timeoutMs ? { timeoutMs: timeoutMs as number } : {}),
        ...(nonEmptyString(rawTsp.tokenExchangeEndpoint) ? { tokenExchangeEndpoint: nonEmptyString(rawTsp.tokenExchangeEndpoint) } : {}),
        ...(nonEmptyString(rawTsp.tspEndpoint) ? { tspEndpoint: nonEmptyString(rawTsp.tspEndpoint) } : {}),
        ...(tspHeaders ? { tspHeaders } : {}),
        ...(nonEmptyString(rawTsp.logLevel) ? { logLevel: nonEmptyString(rawTsp.logLevel) } : {}),
        ...(refreshIntervalMs ? { refreshIntervalMs: refreshIntervalMs as number } : {}),
      },
      ...(oauthBaseUrl.value ? { oauthBaseUrl: oauthBaseUrl.value } : {}),
    };
  }
  const command = nonEmptyString(entry.command);
  if (!command) return undefined;
  const args = entry.args === undefined ? undefined : stringArray(entry.args);
  if (entry.args !== undefined && !args) return undefined;
  const env = entry.env === undefined ? undefined : stringRecord(entry.env);
  if (entry.env !== undefined && !env) return undefined;
  const timeoutMs = entry.timeoutMs;
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || (timeoutMs as number) <= 0)) return undefined;
  return {
    command,
    ...(args ? { args } : {}),
    ...(nonEmptyString(entry.cwd) ? { cwd: nonEmptyString(entry.cwd) } : {}),
    ...(env ? { env } : {}),
    ...(oauthBaseUrl.value ? { oauthBaseUrl: oauthBaseUrl.value } : {}),
    ...(nonEmptyString(entry.targetService) ? { targetService: nonEmptyString(entry.targetService) } : {}),
    ...(nonEmptyString(entry.targetPrefix) ? { targetPrefix: nonEmptyString(entry.targetPrefix) } : {}),
    ...(timeoutMs ? { timeoutMs: timeoutMs as number } : {}),
  };
}

export function assertLarkClientAssertionConfig(value: unknown, label: string): LarkClientAssertionConfig | undefined {
  if (value === undefined || value === null) return undefined;
  const normalized = normalizeLarkClientAssertionConfig(value);
  if (!normalized) {
    throw new Error(`${label} must be either {tsp:{psm:string,...}} or {command:string,...}`);
  }
  return normalized;
}

export interface ParsedAssertionPayload {
  token: Lark.ClientAssertionToken;
  expiresAtMs?: number;
  issuedAtMs?: number;
}

const JWT_TOKEN_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;
const MAX_REFRESH_MARGIN_MS = 180_000;
const REFRESH_MARGIN_RATIO = 0.2;

function redactAssertionDetail(text: string): string {
  return text
    .replace(JWT_TOKEN_PATTERN, '[redacted-assertion]')
    .replace(/(client_assertion["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[redacted-assertion]')
    .slice(0, 300);
}

/** Decode unverified `exp` / `iat` claims from a standard 3-part JWT solely for local cache TTL scheduling. */
export function decodeJwtTimingMs(value: string): { expiresAtMs: number; issuedAtMs?: number } | undefined {
  const parts = value.split('.');
  if (parts.length !== 3 || !parts.every(part => part.length > 0 && /^[A-Za-z0-9_-]+$/.test(part))) {
    return undefined;
  }
  try {
    const raw = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(raw) as Record<string, unknown>;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= 0) return undefined;
    const expiresAtMs = Math.floor(payload.exp * 1000);
    const issuedAtMs = typeof payload.iat === 'number' && Number.isFinite(payload.iat)
      && payload.iat > 0 && payload.iat < payload.exp
      ? Math.floor(payload.iat * 1000)
      : undefined;
    return { expiresAtMs, ...(issuedAtMs !== undefined ? { issuedAtMs } : {}) };
  } catch {
    return undefined;
  }
}

function parseTargetInfo(value: unknown): Lark.TargetInfo | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('client assertion provider returned invalid targetInfo');
  }
  const obj = value as Record<string, unknown>;
  const targetService = nonEmptyString(obj.targetService);
  if (!targetService) {
    throw new Error('client assertion provider targetInfo.targetService must be a non-empty string');
  }
  if (obj.targetPrefix !== undefined && typeof obj.targetPrefix !== 'string') {
    throw new Error('client assertion provider targetInfo.targetPrefix must be a string');
  }
  const targetPrefix = nonEmptyString(obj.targetPrefix);
  return {
    targetService,
    ...(targetPrefix ? { targetPrefix } : {}),
  };
}

function parsePositiveTimestampMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error('client assertion provider expiresAt must be a positive number');
  }
  return value < 1_000_000_000_000 ? Math.floor(value * 1000) : Math.floor(value);
}

function parsePositiveDurationSeconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error('client assertion provider expiresIn must be a positive number');
  }
  return value;
}

function extractJsonCandidate(trimmed: string): { kind: 'json'; text: string } | { kind: 'raw'; text: string } {
  if (!trimmed.includes('\n')) {
    return trimmed.startsWith('{') ? { kind: 'json', text: trimmed } : { kind: 'raw', text: trimmed };
  }
  if (trimmed.startsWith('{')) {
    return { kind: 'json', text: trimmed };
  }
  const lines = trimmed.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].startsWith('{')) {
      return { kind: 'json', text: lines.slice(i).join('\n') };
    }
  }
  throw new Error('client assertion provider returned non-JSON multi-line output');
}

export function parseAssertionPayload(stdout: string, nowMs = Date.now()): ParsedAssertionPayload {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error('client assertion provider returned empty output');
  let value: string | undefined;
  let targetInfo: Lark.TargetInfo | undefined;
  let expiresAtMs: number | undefined;
  let issuedAtMs: number | undefined;

  const candidate = extractJsonCandidate(trimmed);
  if (candidate.kind === 'json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate.text);
    } catch {
      throw new Error('client assertion provider returned malformed JSON output');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('client assertion provider JSON output must be an object');
    }
    const obj = parsed as Record<string, unknown>;
    value = nonEmptyString(obj.value)
      ?? nonEmptyString(obj.client_assertion)
      ?? nonEmptyString(obj.clientAssertion)
      ?? nonEmptyString(obj.assertion)
      ?? nonEmptyString(obj.token);
    if (!value) {
      throw new Error('client assertion provider JSON output is missing assertion value');
    }
    targetInfo = parseTargetInfo(obj.targetInfo);
    if (obj.expiresAt !== undefined && obj.expiresAt !== null) {
      expiresAtMs = parsePositiveTimestampMs(obj.expiresAt);
      issuedAtMs = nowMs;
    } else if (obj.expiresIn !== undefined && obj.expiresIn !== null) {
      const expiresIn = parsePositiveDurationSeconds(obj.expiresIn);
      expiresAtMs = nowMs + Math.floor(expiresIn * 1000);
      issuedAtMs = nowMs;
    }
  } else {
    value = trimmed;
  }

  if (expiresAtMs === undefined) {
    const jwtTiming = decodeJwtTimingMs(value);
    if (jwtTiming) {
      expiresAtMs = jwtTiming.expiresAtMs;
      issuedAtMs = jwtTiming.issuedAtMs ?? nowMs;
    }
  }

  return {
    token: {
      value,
      ...(targetInfo ? { targetInfo } : {}),
    },
    ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
    ...(issuedAtMs !== undefined ? { issuedAtMs } : {}),
  };
}

export function computeProactiveRefreshAtMs(expiresAtMs: number, issuedAtMs: number, nowMs: number): number {
  const baseline = Math.min(issuedAtMs, nowMs, expiresAtMs);
  const ttlMs = Math.max(0, expiresAtMs - baseline);
  const marginMs = Math.min(MAX_REFRESH_MARGIN_MS, Math.floor(ttlMs * REFRESH_MARGIN_RATIO));
  return expiresAtMs - marginMs;
}

const TSP_CREDS_PROVIDER_MODULE = '@byted/tsp-creds-provider';

function isBunRuntime(): boolean {
  return typeof process.versions.bun === 'string';
}

function extractJwtSubjectSegment(token: string | undefined): string | undefined {
  if (!token) return undefined;
  const parts = token.trim().split('.');
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>;
    if (typeof payload?.sub !== 'string') return undefined;
    const raw = payload.sub.split('/').filter(Boolean).at(-1);
    const segment = raw?.replace(/^id:/, '');
    return nonEmptyString(segment);
  } catch {
    return undefined;
  }
}

function tspProviderOptions(tsp: NonNullable<LarkClientAssertionConfig['tsp']>) {
  const psm = tsp.psm ?? (tsp.identity === 'personal' ? extractJwtSubjectSegment(process.env.SEC_TOKEN_STRING) : undefined);
  if (!psm) {
    throw new Error(tsp.identity === 'personal'
      ? 'personal TSP identity requires either tsp.psm or a valid SEC_TOKEN_STRING JWT subject'
      : 'tsp.psm is required');
  }
  return {
    psm,
    ...(tsp.env ? { env: tsp.env } : {}),
    ...(tsp.runtimeEnv ? { runtimeEnv: tsp.runtimeEnv } : {}),
    ...(tsp.tokenExchangeEndpoint ? { tokenExchangeEndpoint: tsp.tokenExchangeEndpoint } : {}),
    ...(tsp.tspEndpoint ? { tspEndpoint: tsp.tspEndpoint } : {}),
    ...(tsp.tspHeaders ? { tspHeaders: tsp.tspHeaders } : {}),
    ...(tsp.logLevel ? { logLevel: tsp.logLevel } : {}),
    ...(tsp.refreshIntervalMs ? { refreshIntervalMs: tsp.refreshIntervalMs } : {}),
  };
}

function shouldUseExternalTspProvider(tsp: NonNullable<LarkClientAssertionConfig['tsp']>): boolean {
  if (tsp.mode === 'external-node') return true;
  if (tsp.mode === 'in-process') return false;
  return isBunRuntime() || Boolean(tsp.doas) || Boolean(tsp.helperPath);
}

const EXTERNAL_TSP_HELPER_EVAL = `
const realStdoutWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);
try {
  const { LarkCredentialsProvider } = await import('@byted/tsp-creds-provider');
  let psm = process.env.TSP_PSM;
  if (!psm && process.env.TSP_IDENTITY === 'personal' && process.env.SEC_TOKEN_STRING) {
    const parts = process.env.SEC_TOKEN_STRING.trim().split('.');
    if (parts.length === 3) {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      if (typeof payload?.sub === 'string') {
        const raw = payload.sub.split('/').filter(Boolean).at(-1);
        if (raw) psm = raw.replace(/^id:/, '');
      }
    }
  }
  if (!psm) throw new Error('TSP_PSM is required (or SEC_TOKEN_STRING subject in personal identity mode)');
  const extra = process.env.BOTMUX_TSP_EXTRA_OPTIONS ? JSON.parse(process.env.BOTMUX_TSP_EXTRA_OPTIONS) : {};
  const aud = process.env.BOTMUX_LARK_CLIENT_ASSERTION_AUD || 'accounts.feishu.cn';
  const provider = (process.env.TSP_ENV && process.env.TSP_RUNTIME_ENV)
    ? new LarkCredentialsProvider({ env: process.env.TSP_ENV, runtimeEnv: process.env.TSP_RUNTIME_ENV, psm, ...extra })
    : await LarkCredentialsProvider.createWithSD({ psm, ...extra });
  try {
    const token = await provider.retrieveToken(aud);
    const value = typeof token === 'string' ? token : token?.value;
    if (!value) throw new Error('empty client assertion');
    const targetInfo = typeof token === 'object' && token?.targetInfo ? token.targetInfo : undefined;
    process.stdout.write = realStdoutWrite;
    console.log(JSON.stringify({ value, ...(targetInfo ? { targetInfo } : {}) }));
  } finally {
    await provider.close?.();
  }
} catch (error) {
  process.stdout.write = realStdoutWrite;
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exit(1);
}
setTimeout(() => process.exit(0), 10);
`;

function shellQuoteDouble(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('$', '\\$').replaceAll('`', '\\`')}"`;
}

const TSP_SUBPROCESS_ENV_KEYS = [
  'TSP_PSM',
  'TSP_IDENTITY',
  'TSP_ENV',
  'TSP_RUNTIME_ENV',
  'BOTMUX_TSP_EXTRA_OPTIONS',
  'BOTMUX_TSP_HELPER_PATH',
  'BOTMUX_TSP_HELPER_EVAL',
  'BOTMUX_TSP_HELPER_CWD',
] as const;

function externalTspCommand(tsp: NonNullable<LarkClientAssertionConfig['tsp']>): {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
  unsetEnv: readonly string[];
  timeoutMs: number;
} {
  const helperPath = tsp.helperPath;
  const nodeBin = tsp.nodeBin ?? (isBunRuntime() ? 'node' : process.execPath);
  const isPersonal = tsp.identity === 'personal';
  const extraOptions = {
    ...(tsp.tokenExchangeEndpoint ? { tokenExchangeEndpoint: tsp.tokenExchangeEndpoint } : {}),
    ...(tsp.tspEndpoint ? { tspEndpoint: tsp.tspEndpoint } : {}),
    ...(tsp.tspHeaders ? { tspHeaders: tsp.tspHeaders } : {}),
    ...(tsp.logLevel ? { logLevel: tsp.logLevel } : {}),
    ...(tsp.refreshIntervalMs ? { refreshIntervalMs: tsp.refreshIntervalMs } : {}),
  };
  const env: Record<string, string> = {
    ...(tsp.env ? { TSP_ENV: tsp.env } : {}),
    ...(tsp.runtimeEnv ? { TSP_RUNTIME_ENV: tsp.runtimeEnv } : {}),
    ...(isPersonal ? { TSP_IDENTITY: 'personal' } : {}),
    ...(tsp.psm ? { TSP_PSM: tsp.psm } : {}),
    ...(Object.keys(extraOptions).length > 0 ? { BOTMUX_TSP_EXTRA_OPTIONS: JSON.stringify(extraOptions) } : {}),
  };
  const nodeCommand = [
    'cd "$BOTMUX_TSP_HELPER_CWD"',
    helperPath
      ? `${shellQuoteDouble(nodeBin)} "$BOTMUX_TSP_HELPER_PATH"`
      : `${shellQuoteDouble(nodeBin)} --input-type=module --eval "$BOTMUX_TSP_HELPER_EVAL"`,
  ].join(' && ');
  if (tsp.doas) {
    const doasPsm = tsp.doas.psm ?? (isPersonal ? undefined : tsp.psm);
    const noInteraction = tsp.doas.noInteraction ?? isPersonal;
    return {
      command: tsp.doas.bin ?? 'doas',
      args: [
        ...(noInteraction ? ['--no-interaction'] : []),
        ...(doasPsm ? ['--psm', doasPsm] : []),
        '--type', tsp.doas.type ?? 'zti',
        ...(tsp.doas.env ? ['--env', tsp.doas.env] : []),
        ...(tsp.doas.extraArgs ?? []),
        '--shell-execute',
        nodeCommand,
      ],
      env: {
        ...env,
        BOTMUX_TSP_HELPER_CWD: tsp.helperCwd ?? process.cwd(),
        ...(helperPath ? { BOTMUX_TSP_HELPER_PATH: helperPath } : { BOTMUX_TSP_HELPER_EVAL: EXTERNAL_TSP_HELPER_EVAL }),
      },
      unsetEnv: TSP_SUBPROCESS_ENV_KEYS,
      timeoutMs: tsp.timeoutMs ?? 15_000,
    };
  }
  return {
    command: nodeBin,
    args: helperPath ? [helperPath] : ['--input-type=module', '--eval', EXTERNAL_TSP_HELPER_EVAL],
    cwd: tsp.helperCwd ?? process.cwd(),
    env,
    unsetEnv: TSP_SUBPROCESS_ENV_KEYS,
    timeoutMs: tsp.timeoutMs ?? 15_000,
  };
}

async function retrieveFromCommand(config: {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  unsetEnv?: readonly string[];
  timeoutMs?: number;
}, aud: string, appId?: string, nowMs = Date.now()): Promise<ParsedAssertionPayload> {
  const { spawn } = await import('node:child_process');
  const timeoutMs = config.timeoutMs ?? 10_000;
  const childEnv: Record<string, string | undefined> = { ...process.env };
  for (const key of config.unsetEnv ?? []) {
    delete childEnv[key];
  }
  Object.assign(childEnv, config.env, {
    ...(appId ? { BOTMUX_LARK_APP_ID: appId } : {}),
    BOTMUX_LARK_CLIENT_ASSERTION_AUD: aud,
  });
  const child = spawn(config.command, config.args ?? [], {
    cwd: config.cwd,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const completionEvent = 'readableEnded' in child.stdout ? 'close' : 'exit';
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      reject(new Error(`client assertion provider timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.once('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once(completionEvent, (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  if (exit.code !== 0) {
    const stderrLines = stderr.trim().split('\n').map(line => line.trimEnd()).filter(Boolean);
    const summaryLine = [...stderrLines]
      .reverse()
      .find(line => !/^\s+at\s+/.test(line) && !/^Node\.js v\d+/.test(line))
      ?? stderrLines.at(-1);
    const rawDetail = summaryLine?.trim() || `signal=${exit.signal ?? 'none'}`;
    throw new Error(`client assertion provider exited with code ${exit.code ?? 'null'}: ${redactAssertionDetail(rawDetail)}`);
  }
  return parseAssertionPayload(stdout, nowMs);
}

export interface CachingClientAssertionProvider extends Lark.ClientAssertionProvider {
  retrieveToken(aud: string, options?: { forceRefresh?: boolean }): Promise<Lark.ClientAssertionToken>;
  invalidate(aud?: string): void;
}

export interface CreateClientAssertionProviderOptions {
  appId?: string;
  now?: () => number;
}

interface CachedAssertionEntry {
  token: Lark.ClientAssertionToken;
  expiresAtMs: number;
  refreshAtMs: number;
}

interface AssertionCacheBucket {
  entries: Map<string, CachedAssertionEntry>;
  inFlight: Map<string, Promise<Lark.ClientAssertionToken>>;
  generations: Map<string, number>;
  globalGeneration: number;
}

const sharedAssertionCaches = new Map<string, AssertionCacheBucket>();
const sharedCacheKeysByAppId = new Map<string, Set<string>>();

function createAssertionCacheBucket(): AssertionCacheBucket {
  return {
    entries: new Map(),
    inFlight: new Map(),
    generations: new Map(),
    globalGeneration: 0,
  };
}

function getSharedAssertionBucket(appId: string, config: LarkClientAssertionConfig): AssertionCacheBucket {
  const scopeKey = `${appId}::${JSON.stringify(config)}`;
  let bucket = sharedAssertionCaches.get(scopeKey);
  if (!bucket) {
    bucket = createAssertionCacheBucket();
    sharedAssertionCaches.set(scopeKey, bucket);
    let keys = sharedCacheKeysByAppId.get(appId);
    if (!keys) {
      keys = new Set();
      sharedCacheKeysByAppId.set(appId, keys);
    }
    keys.add(scopeKey);
  }
  return bucket;
}

function invalidateBucket(bucket: AssertionCacheBucket, aud?: string): void {
  if (aud !== undefined) {
    bucket.entries.delete(aud);
    bucket.inFlight.delete(aud);
    bucket.generations.set(aud, (bucket.generations.get(aud) ?? 0) + 1);
    return;
  }
  bucket.entries.clear();
  bucket.inFlight.clear();
  bucket.generations.clear();
  bucket.globalGeneration += 1;
}

/** Clear cached client assertions (all apps when `appId` is omitted). */
export function clearClientAssertionCache(appId?: string): void {
  if (appId === undefined) {
    for (const bucket of sharedAssertionCaches.values()) invalidateBucket(bucket);
    sharedAssertionCaches.clear();
    sharedCacheKeysByAppId.clear();
    return;
  }
  const keys = sharedCacheKeysByAppId.get(appId);
  if (!keys) return;
  for (const key of keys) {
    const bucket = sharedAssertionCaches.get(key);
    if (bucket) invalidateBucket(bucket);
    sharedAssertionCaches.delete(key);
  }
  sharedCacheKeysByAppId.delete(appId);
}

function cloneAssertionToken(token: Lark.ClientAssertionToken): Lark.ClientAssertionToken {
  return {
    value: token.value,
    ...(token.targetInfo ? { targetInfo: { ...token.targetInfo } } : {}),
  };
}

function createCachingProvider(
  bucket: AssertionCacheBucket,
  fetchPayload: (aud: string, nowMs: number) => Promise<ParsedAssertionPayload>,
  now: () => number,
): CachingClientAssertionProvider {
  return {
    invalidate(aud?: string): void {
      invalidateBucket(bucket, aud);
    },
    async retrieveToken(aud: string, options?: { forceRefresh?: boolean }): Promise<Lark.ClientAssertionToken> {
      const normalizedAud = nonEmptyString(aud);
      if (!normalizedAud) {
        throw new Error('client assertion audience must be a non-empty string');
      }
      const forceRefresh = options?.forceRefresh === true;
      const nowMs = now();
      if (!forceRefresh) {
        const cached = bucket.entries.get(normalizedAud);
        if (cached && nowMs < cached.refreshAtMs) {
          return cloneAssertionToken(cached.token);
        }
        const existingFlight = bucket.inFlight.get(normalizedAud);
        if (existingFlight) {
          return cloneAssertionToken(await existingFlight);
        }
      } else {
        invalidateBucket(bucket, normalizedAud);
      }

      const startGlobalGen = bucket.globalGeneration;
      const startAudGen = bucket.generations.get(normalizedAud) ?? 0;

      const flight = (async (): Promise<Lark.ClientAssertionToken> => {
        const fetchStartMs = now();
        const parsed = await fetchPayload(normalizedAud, fetchStartMs);
        const value = nonEmptyString(parsed.token?.value);
        if (!value) {
          throw new Error('client assertion provider returned empty assertion value');
        }
        const token: Lark.ClientAssertionToken = {
          value,
          ...(parsed.token.targetInfo ? { targetInfo: { ...parsed.token.targetInfo } } : {}),
        };
        let expiresAtMs = parsed.expiresAtMs;
        let issuedAtMs = parsed.issuedAtMs;
        if (expiresAtMs === undefined) {
          const jwtTiming = decodeJwtTimingMs(value);
          if (jwtTiming) {
            expiresAtMs = jwtTiming.expiresAtMs;
            issuedAtMs = jwtTiming.issuedAtMs ?? fetchStartMs;
          }
        }
        const commitNowMs = now();
        const notInvalidated = bucket.globalGeneration === startGlobalGen
          && (bucket.generations.get(normalizedAud) ?? 0) === startAudGen;
        if (notInvalidated && expiresAtMs !== undefined) {
          const refreshAtMs = computeProactiveRefreshAtMs(expiresAtMs, issuedAtMs ?? fetchStartMs, commitNowMs);
          // An overflowed lifetime (e.g. expiresIn/exp "1e308" -> *1000 = Infinity)
          // must not create an eternal cache entry. Return the token for this call
          // but leave it uncached so the next call re-fetches.
          if (Number.isFinite(expiresAtMs) && Number.isFinite(refreshAtMs) && refreshAtMs > commitNowMs) {
            bucket.entries.set(normalizedAud, {
              token: cloneAssertionToken(token),
              expiresAtMs,
              refreshAtMs,
            });
          }
        }
        return token;
      })();

      bucket.inFlight.set(normalizedAud, flight);
      try {
        return cloneAssertionToken(await flight);
      } finally {
        if (bucket.inFlight.get(normalizedAud) === flight) {
          bucket.inFlight.delete(normalizedAud);
        }
      }
    },
  };
}

export function createLarkClientAssertionProvider(
  config: LarkClientAssertionConfig,
  options: CreateClientAssertionProviderOptions = {},
): CachingClientAssertionProvider {
  const now = options.now ?? (() => Date.now());
  const bucket = options.appId && !options.now
    ? getSharedAssertionBucket(options.appId, config)
    : createAssertionCacheBucket();

  if (config.tsp) {
    if (shouldUseExternalTspProvider(config.tsp)) {
      return createCachingProvider(
        bucket,
        (aud, nowMs) => retrieveFromCommand(externalTspCommand(config.tsp!), aud, options.appId, nowMs),
        now,
      );
    }
    let providerPromise: Promise<Lark.ClientAssertionProvider & { close?: () => Promise<void> }> | undefined;
    const loadProvider = async () => {
      if (!providerPromise) {
        providerPromise = import(TSP_CREDS_PROVIDER_MODULE)
          .then(mod => mod.LarkCredentialsProvider.createWithSD(tspProviderOptions(config.tsp!)) as Promise<Lark.ClientAssertionProvider & { close?: () => Promise<void> }>)
          .catch(error => {
            providerPromise = undefined;
            throw error;
          });
      }
      return providerPromise;
    };
    return createCachingProvider(
      bucket,
      async (aud, nowMs) => {
        const provider = await loadProvider();
        const raw = await provider.retrieveToken(aud) as Lark.ClientAssertionToken | string;
        const token: Lark.ClientAssertionToken = typeof raw === 'string' ? { value: raw } : raw;
        return { token, issuedAtMs: nowMs };
      },
      now,
    );
  }

  return createCachingProvider(
    bucket,
    async (aud, nowMs) => {
      const parsed = await retrieveFromCommand(config as {
        command: string;
        args?: string[];
        cwd?: string;
        env?: Record<string, string>;
        timeoutMs?: number;
      }, aud, options.appId, nowMs);
      if (!parsed.token.targetInfo && config.targetService) {
        parsed.token.targetInfo = {
          targetService: config.targetService,
          ...(config.targetPrefix ? { targetPrefix: config.targetPrefix } : {}),
        };
      }
      return parsed;
    },
    now,
  );
}

export function larkCredentialParams(config: {
  appId?: string;
  larkAppSecret?: string;
  clientAssertion?: LarkClientAssertionConfig;
  larkTransport?: { mode?: 'direct' | 'hosted' };
}): {
  appSecret?: string;
  clientAssertionProvider?: CachingClientAssertionProvider;
} {
  // Defence in depth for in-memory/direct callers that bypass the hosted config
  // parser: a residual direct credential must never cross into a hosted SDK or
  // WS constructor. The hosted factory supplies its own synthetic provider.
  if (config.larkTransport?.mode === 'hosted') return {};
  if (config.clientAssertion) {
    return {
      clientAssertionProvider: createLarkClientAssertionProvider(config.clientAssertion, {
        appId: config.appId,
      }),
    };
  }
  return { appSecret: config.larkAppSecret ?? '' };
}

/**
 * Bound a token-manager call that accepts no AbortSignal (the Lark SDK's
 * `tokenManager.getTenantAccessToken()`). The caller stops waiting after
 * `timeoutMs`; the underlying provider subprocess and SDK HTTP exchange keep
 * their own timeouts (provider `timeoutMs`, the SDK client HTTP timeout), so
 * an abandoned call cannot wedge the request path indefinitely.
 */
export function raceDeadline<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} 超过 ${timeoutMs}ms 未返回`));
    }, timeoutMs);
  });
  return Promise.race([work, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

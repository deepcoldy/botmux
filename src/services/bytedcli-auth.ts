/**
 * Per-person `bytedcli` authorization.
 *
 * ## Why this is not the Lark token store
 *
 * `bytedcli` authenticates against ByteCloud SSO — a different identity
 * provider from Lark OAuth, with no conversion between them. A person who has
 * run `/login` for Feishu is still unauthorized here, and vice versa. So they
 * authorize twice; that is a property of the two providers, not something
 * botmux can paper over.
 *
 * ## Why we store a HOME directory instead of a token
 *
 * `bytedcli` keeps its auth state under `$HOME/.local/share/bytedcli`, resolved
 * through `os.homedir()` at call time. Measured: with `HOME` pointed at an
 * empty directory, `bytedcli auth status` reports `not logged in` even while
 * the real user is logged in on the same machine. That makes `HOME` a genuine
 * isolation boundary — one directory per person, and neither the machine's own
 * login nor anyone else's is touched.
 *
 * The alternative — capturing the ByteCloud JWT at login and storing it — looks
 * simpler and is wrong. That JWT lives 2 hours, while the login behind it lives
 * about 3 weeks (a refresh token). Storing the JWT would make everyone re-scan
 * a QR code every 2 hours to renew something that had not actually expired.
 * Keeping the directory lets `bytedcli` mint a fresh JWT per call and refresh
 * it internally; a person is only interrupted when the 3-week login really ends.
 *
 * Credentials originate in that private HOME; short-lived in-memory token
 * caches are cleared on logout and used only after a fresh personal-login check.
 * The module shells out to `bytedcli` with `HOME` set to it. When a governed call finds no usable
 * login, Botmux starts the device flow automatically; after the person opens
 * that link, the next retry completes the saved challenge before minting JWTs.
 */
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { resolveEntrySpawn } from '../core/self-spawn.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { logger } from '../utils/logger.js';
import { isUsableOpenId } from '../utils/open-id.js';
import { scrubSessionTurnMarkerEnv } from '../utils/child-env.js';
import { jwtClaims } from '../utils/bytecloud-jwt-claims.js';
import { cliAuthEpochAllows, readCliAuthEpoch, stampCliAuthEpoch, withCliAuthEpochLock } from './cli-auth-epoch.js';
import { maskCredentialShapes } from '../core/stuck-page-catalog.js';

/** Root under which each authorized person gets their own bytedcli HOME. */
import { BYTEDCLI_HOME_ROOT, MEEGO_ENV_CREDENTIALS } from './bytedcli-home.js';

/** How long to wait on a `bytedcli` invocation. The device-code calls talk to
 *  ByteCloud, so they are network-bound; the JWT reads are usually local but
 *  may refresh. Generous enough not to fail a slow network, short enough that a
 *  wedged CLI cannot hold a turn open. */
const BYTEDCLI_TIMEOUT_MS = 30_000;
/** Appended to stderr when {@link BYTEDCLI_TIMEOUT_MS} kills a run. */
const TIMEOUT_MARKER = '[bytedcli-auth] timed out';
/** Appended to stderr when a child exceeds buffered output limits. */
const OUTPUT_LIMIT_MARKER = '[bytedcli-auth] output limit exceeded';
/** Appended to stderr when a target HOME is a symlink or non-directory. */
const UNSAFE_HOME_MARKER = '[bytedcli-auth] unsafe home directory';
const BYTEDCLI_STDOUT_MAX_BYTES = 2 * 1024 * 1024;
const BYTEDCLI_STDERR_MAX_BYTES = 256 * 1024;
const BYTEDCLI_CONTROL_MAX_BYTES = 64 * 1024;
const CHALLENGE_MAX_BYTES = 16 * 1024;

/** ByteCloud gives a device-code challenge about an hour; expire ours a little
 *  sooner so we never hand back a token that is about to be refused. */
const CHALLENGE_TTL_MS = 50 * 60_000;

/**
 * This person's private bytedcli HOME.
 *
 * Keyed by open_id, so two people on one bot never share auth state — the same
 * property the per-person Lark token files give, by the same reasoning.
 */
export function bytedcliHomeFor(openId: string): string {
  if (!isUsableOpenId(openId)) {
    // The value is concatenated into a filesystem path, so a `../`-shaped id
    // must not be able to redirect it at somebody else's directory.
    throw new Error(`[bytedcli-auth] unusable open_id: ${JSON.stringify(openId)}`);
  }
  return join(BYTEDCLI_HOME_ROOT, openId);
}

/** Ask the credential provider whether this person's isolated login is usable.
 * Storage layout belongs to bytedcli/its SDK, not Botmux. A directory or a
 * legacy token filename is neither necessary nor sufficient authorization. */
class BytedcliAuthUnavailableError extends Error {
  constructor(readonly operation: string) {
    super(`bytedcli authorization service unavailable (${operation}); retry after the service recovers, without starting another login`);
    this.name = 'BytedcliAuthUnavailableError';
  }
}

const APP_IDENTITY = 'unexpected app identity';

interface LoginObservation {
  authenticated: boolean;
  /** Provider-reported login expiry, when `auth status` includes one. */
  expiresAt?: string;
  /** End of the login behind the short-lived access token. While it is in the
   *  future bytedcli renews `expiresAt` by itself, without the person. */
  refreshExpiresAt?: string;
  /** Which login is in force: the account it names plus that login's own
   *  expiry marks. A re-login, a refresh or another account in the same HOME
   *  changes it. Absent when the status names no account; nothing is reused
   *  across turns then. */
  fingerprint?: string;
}

async function readLoginState(openId: string, signal?: AbortSignal): Promise<LoginObservation> {
  const home = bytedcliHomeFor(openId);
  try {
    const stat = lstatSync(home);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return { authenticated: false };
  } catch {
    return { authenticated: false };
  }
  // A HOME rewritten after revoke has no matching stamp. Do not ask the CLI —
  // its own session files are not authority once the epoch has moved.
  if (!cliAuthEpochAllows(openId, home)) return { authenticated: false };
  const result = await runAsUser(openId, ['auth', 'status', '--json'], signal);
  const envelope = parseEnvelope(result.stdout);
  const data = envelope?.data as Record<string, unknown> | undefined;
  if (!result.ok || envelope?.status !== 'success' || typeof data?.authenticated !== 'boolean') {
    throw new BytedcliAuthUnavailableError('status');
  }
  const sdk = data.bytecloud_auth as Record<string, unknown> | undefined;
  if (data.auth_as === 'app' || sdk?.authType === 'app') {
    throw new BytedcliAuthUnavailableError(APP_IDENTITY);
  }
  if (!data.authenticated && sdk?.status && sdk.status !== 'need_login') {
    throw new BytedcliAuthUnavailableError('provider not ready');
  }
  const expiresAt = providerExpiry(data, sdk);
  const refreshExpiresAt = isoTimestamp(sdk?.refreshTokenExpiresAt);
  const fingerprint = data.authenticated ? bytedcliLoginFingerprint(data, sdk) : undefined;
  return {
    authenticated: data.authenticated,
    ...(expiresAt ? { expiresAt } : {}),
    ...(refreshExpiresAt ? { refreshExpiresAt } : {}),
    ...(fingerprint ? { fingerprint } : {}),
  };
}

/** See {@link LoginObservation.fingerprint}. Only identity and expiry fields
 *  are read; credential fields in the same payload are ignored. */
export function bytedcliLoginFingerprint(
  data: Record<string, unknown>,
  sdk: Record<string, unknown> | undefined,
): string | undefined {
  const text = (v: unknown) => (typeof v === 'string' || typeof v === 'number') ? String(v) : '';
  const identity = (sdk?.identity ?? null) as Record<string, unknown> | null;
  const account = [text(identity?.username), text(identity?.email)];
  if (!account.some(Boolean)) return undefined;
  const marks = [sdk?.expiresAt, sdk?.expires_at, sdk?.refreshTokenExpiresAt, data.token_expires_at, data.login_expires_at].map(text);
  if (!marks.some(Boolean)) return undefined;
  return JSON.stringify([text(sdk?.site), text(sdk?.authSource), ...account, ...marks]);
}

/** SDK-backed broker leases bind an account/provider, not token expiry.
 * Alternate sources expose only the SDK account in status, so retain their
 * existing expiry-sensitive checks. Personal token caches also stay unchanged. */
export function bytedcliAccountBindingFingerprint(
  data: Record<string, unknown>,
  sdk: Record<string, unknown> | undefined,
): string | undefined {
  const text = (v: unknown) => (typeof v === 'string' || typeof v === 'number') ? String(v) : '';
  const identity = (sdk?.identity ?? null) as Record<string, unknown> | null;
  const account = [text(identity?.username), text(identity?.email)];
  if (!account.some(Boolean)) return undefined;
  const source = text(data.auth_source);
  // Only the explicit SDK source binds account/provider without expiry marks:
  // its normal refresh rotates expiry. Any other or absent/unknown source keeps
  // the legacy expiry-sensitive fingerprint and its fail-closed undefined.
  const legacy = source !== 'bytecloud_auth' ? bytedcliLoginFingerprint(data, sdk) : undefined;
  if (source !== 'bytecloud_auth' && !legacy) return undefined;
  return JSON.stringify([source, text(data.auth_as), text(sdk?.authType), text(sdk?.site), text(sdk?.authSource), ...account,
    ...(legacy ? [legacy] : [])]);
}

/** ISO expiry from the status payload. Only the named expiry fields are read;
 *  JWTs and other credential fields in the same object are ignored. */
function providerExpiry(
  data: Record<string, unknown>,
  sdk: Record<string, unknown> | undefined,
): string | undefined {
  for (const source of sdk ? [sdk, data] : [data]) {
    for (const key of ['expires_at', 'expiresAt'] as const) {
      const iso = isoTimestamp(source[key]);
      if (iso) return iso;
    }
  }
  return undefined;
}

/** ECMAScript time values outside ±8.64e15 ms make `Date#toISOString` throw. */
const MAX_DATE_MS = 8.64e15;

function isoFromMs(ms: number): string | undefined {
  // A provider clock (for example a nanosecond Unix time) must not be able to
  // throw out of a status read. Login state is independent of that field.
  if (!Number.isFinite(ms) || ms < 1_000_000_000_000 || ms > MAX_DATE_MS) return undefined;
  return new Date(ms).toISOString();
}

function isoTimestamp(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 10_000_000_000 ? value * 1000 : value;
    return isoFromMs(ms);
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 40) return undefined;
  return isoFromMs(Date.parse(trimmed));
}

export async function hasBytedcliHome(openId: string): Promise<boolean> {
  return (await readLoginState(openId)).authenticated;
}

/**
 * This person's bytedcli login, for a status query.
 *
 * Does not start a login and does not create a HOME. `unknown` means the
 * provider could not be asked (down, malformed, or a non-personal identity);
 * an existing login is left untouched. No credential material is returned.
 */
export async function describeBytedcliAuth(openId: string, signal?: AbortSignal): Promise<{
  state: 'authorized' | 'needs-login' | 'unknown';
  expiresAt?: string;
  refreshExpiresAt?: string;
}> {
  try {
    const login = await readLoginState(openId, signal);
    return {
      state: login.authenticated ? 'authorized' : 'needs-login',
      ...(login.expiresAt ? { expiresAt: login.expiresAt } : {}),
      ...(login.refreshExpiresAt ? { refreshExpiresAt: login.refreshExpiresAt } : {}),
    };
  } catch {
    return { state: 'unknown' };
  }
}

/** Forget one person's bytedcli authorization entirely.
 * Precondition: persist bumpCliAuthEpoch(openId) BEFORE logout or this cleanup.
 * The durable epoch fences stale SDK writers in every daemon; clearing local
 * dedup maps does not stop an already-running child from recreating the HOME.
 */
export function clearBytedcliAuth(openId: string): void {
  beginnings.delete(openId);
  completing.delete(openId);
  authEpochs.set(openId, authEpoch(openId) + 1);
  minting.delete(openId);
  renewing.delete(openId);
  forgetCachedJwts(openId);
  try { rmSync(bytedcliHomeFor(openId), { recursive: true, force: true }); }
  catch { /* best-effort: absence is the desired state */ }
}

/**
 * Ask bytedcli to revoke this person's server-side login, if a HOME already
 * exists. Never creates the directory: `runAsUser` would mkdir, and a logout
 * of someone who never logged in must not leave an empty HOME behind.
 * A missing binary or a non-zero exit is a failed attempt, not an exception —
 * the caller still deletes the local HOME.
 */
export async function logoutBytedcli(openId: string): Promise<boolean> {
  try {
    if (!isUsableOpenId(openId) || !existsSync(bytedcliHomeFor(openId))) return false;
    const result = await runAsUser(openId, ['auth', 'logout', '--json']);
    return result.ok;
  } catch {
    return false;
  }
}

export interface BytedcliResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/** The supervisor remains the process-group leader until the parent has
 * reaped the real CLI's output or reached its deadline. Its PGID therefore
 * cannot disappear and be reused while cleanup may still need it. This cleanup
 * covers only that owned group; a descendant that calls setsid deliberately
 * leaves it and is outside the process-group cleanup contract. */
function killOwnGroup(child: ChildProcess): void {
  const exited = (child.exitCode ?? child.signalCode ?? null) !== null;
  if (child.pid && process.platform !== 'win32') {
    if (exited) {
      // An exited leader cannot be killed directly, but its group may still have
      // members. Probe first: a live PGID is still ours; ESRCH means there is no
      // group to clean and the numeric id must not be touched.
      try { process.kill(-child.pid, 0); } catch { return; }
    }
    try { process.kill(-child.pid, 'SIGKILL'); return; } catch { /* no such group: kill the child itself */ }
  }
  if (!exited) child.kill('SIGKILL');
}

/** Resolve the real bundled supervisor entry. Prefer the compiled dist file so
 * a test or daemon parent does not need a second tsx service; only a genuinely
 * unbuilt source tree falls back to tsx. AOT uses the hidden subcommand. */
function bytedcliSupervisorEntry(): { command: string; args: string[] } {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const distDir = moduleDir.endsWith('/src/services') ? resolve(moduleDir, '../..', 'dist') : resolve(moduleDir, '..');
  if (moduleDir.endsWith('/src/services') && !existsSync(resolve(distDir, 'services', 'bytedcli-process-supervisor.js'))) {
    return {
      command: process.execPath,
      args: [
        ...(typeof (globalThis as { Bun?: unknown }).Bun === 'undefined'
          ? ['--import', createRequire(import.meta.url).resolve('tsx')] : []),
        resolve(moduleDir, 'bytedcli-process-supervisor.ts'),
      ],
    };
  }
  return resolveEntrySpawn('bytedcli-process-supervisor', distDir);
}

/**
 * Run `bytedcli` as one person.
 *
 * Keep transport settings, but remove session wrappers and caller credentials.
 * The provider must read only this person's isolated HOME.
 */
async function runAsUser(openId: string, args: string[], signal?: AbortSignal): Promise<BytedcliResult> {
  return await runBytedcliInHome(bytedcliHomeFor(openId), args, {}, signal);
}

/**
 * Ensure a per-person HOME exists as a real private directory (never a symlink)
 * with POSIX permissions tightened to 0o700.
 */
function ensurePrivateHome(home: string): boolean {
  try {
    let stat: ReturnType<typeof lstatSync> | undefined;
    try { stat = lstatSync(home); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    } else {
      mkdirSync(home, { recursive: true, mode: 0o700 });
      stat = lstatSync(home);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    }
    if (process.platform !== 'win32') chmodSync(home, 0o700);
    return true;
  } catch {
    return false;
  }
}

/** {@link runAsUser} for any per-person HOME (the Meego store uses its own). */
export async function runBytedcliInHome(
  home: string,
  args: string[],
  extraEnv: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<BytedcliResult> {
  if (signal?.aborted) return { ok: false, stdout: '', stderr: '' };
  if (!ensurePrivateHome(home)) return { ok: false, stdout: '', stderr: UNSAFE_HOME_MARKER };
  const env = { ...process.env };
  scrubSessionTurnMarkerEnv(env);
  // A site-scoped env ticket can make auth status/login report an existing
  // session before consulting this person's isolated HOME.
  for (const key of Object.keys(env)) {
    if (key.startsWith('BYTEDCLI_USER_CLOUD_JWT_')) delete env[key];
  }
  for (const key of [
    'BYTEDCLI_PROFILE', 'BYTEDCLI_CODEBASE_APP_ID', 'BYTEDCLI_CODEBASE_APP_SECRET',
    'AIME_WORKSPACE_PATH', 'AIME_CURRENT_USER',
    'BYTECLOUD_AUTH_ACCESS_KEY_ID', 'BYTECLOUD_AUTH_SECRET_ACCESS_KEY',
    // An injected Meego credential wins over the HOME's login in bytedcli.
    ...MEEGO_ENV_CREDENTIALS,
  ]) delete env[key];
  Object.assign(env, { HOME: home, BYTECLOUD_AUTH_AS: 'user', BYTEDCLI_NO_AUTO_UPGRADE: '1' }, extraEnv);
  return await new Promise<BytedcliResult>(resolve => {
    const entry = bytedcliSupervisorEntry();
    const child = spawn(entry.command, [...entry.args, 'bytedcli', ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
      // The supervisor leads this group until finish() releases or kills it.
      detached: process.platform !== 'win32',
    }) as ChildProcessWithoutNullStreams;
    const control = child.stdio?.[3] as Readable | undefined;
    const release = child.stdio?.[4] as Writable | undefined;
    control?.on('error', () => { /* supervisor may exit before control drains */ });
    release?.on('error', () => { /* supervisor may exit before release.end() */ });
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let controlBytes = 0;
    let settled = false;
    let timedOut = false;
    let overflowed = false;
    let realExitCode: number | null | undefined;
    let stdoutEnded = false;
    let stderrEnded = false;
    let controlText = '';
    const destroyStreams = () => {
      (child.stdout as { destroy?: () => void } | undefined)?.destroy?.();
      (child.stderr as { destroy?: () => void } | undefined)?.destroy?.();
      control?.destroy?.();
      release?.destroy?.();
    };
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (!timedOut && !overflowed && signal?.aborted !== true && realExitCode !== undefined) {
        try { release?.end(); } catch { /* supervisor already exited */ }
        // The real CLI and all of its output are done. Stop only the supervisor
        // so the parent has no lingering child handle; do not kill other members
        // of the group during a normal successful completion.
        child.kill('SIGTERM');
      }
      resolve({ ok, stdout, stderr });
    };
    const failOverflow = (streamName: string) => {
      if (overflowed || settled) return;
      overflowed = true;
      killOwnGroup(child);
      stderr = `${stderr}\n${OUTPUT_LIMIT_MARKER} (${streamName})`.slice(-BYTEDCLI_STDERR_MAX_BYTES);
      destroyStreams();
      finish(false);
    };
    const finishRealExit = () => {
      if (realExitCode === undefined || !stdoutEnded || !stderrEnded) return;
      finish(!timedOut && !overflowed && realExitCode === 0);
    };
    const abort = () => {
      killOwnGroup(child);
      destroyStreams();
      finish(false);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killOwnGroup(child);
      stderr += `\n${TIMEOUT_MARKER}`;
      // A descendant can retain the pipes after the real CLI exits; the
      // supervisor still owns the group and lets us end it without waiting.
      destroyStreams();
      finish(false);
    }, BYTEDCLI_TIMEOUT_MS);
    child.stdout.on('data', d => {
      if (settled || overflowed) return;
      const chunk = String(d);
      const chunkBytes = Buffer.byteLength(chunk);
      if (stdoutBytes + chunkBytes > BYTEDCLI_STDOUT_MAX_BYTES) {
        failOverflow('stdout');
        return;
      }
      stdoutBytes += chunkBytes;
      stdout += chunk;
    });
    child.stderr.on('data', d => {
      if (settled || overflowed) return;
      const chunk = String(d);
      const chunkBytes = Buffer.byteLength(chunk);
      if (stderrBytes + chunkBytes > BYTEDCLI_STDERR_MAX_BYTES) {
        failOverflow('stderr');
        return;
      }
      stderrBytes += chunkBytes;
      stderr += chunk;
    });
    child.stdout.once('end', () => { stdoutEnded = true; finishRealExit(); });
    child.stderr.once('end', () => { stderrEnded = true; finishRealExit(); });
    control?.on('data', chunk => {
      if (settled || overflowed) return;
      const text = String(chunk);
      controlBytes += Buffer.byteLength(text);
      if (controlBytes > BYTEDCLI_CONTROL_MAX_BYTES) {
        failOverflow('control');
        return;
      }
      controlText += text;
      for (;;) {
        const newline = controlText.indexOf('\n');
        if (newline < 0) break;
        const line = controlText.slice(0, newline);
        controlText = controlText.slice(newline + 1);
        controlBytes = Buffer.byteLength(controlText);
        try {
          const report = JSON.parse(line) as { code?: unknown; message?: unknown };
          if (typeof report.code !== 'number') continue;
          realExitCode = report.code;
          if (typeof report.message === 'string' && report.message) {
            const msg = `\n${report.message}`;
            if (stderrBytes + Buffer.byteLength(msg) <= BYTEDCLI_STDERR_MAX_BYTES) {
              stderr += msg;
              stderrBytes += Buffer.byteLength(msg);
            }
          }
          finishRealExit();
        } catch { /* supervisor control is not provider output */ }
      }
    });
    // A missing supervisor binary lands here, not on a non-zero exit.
    child.on('error', err => { stderr += `\n${err.message}`; finish(false); });
    child.on('close', code => {
      const missingRealExit = realExitCode === undefined && !!control;
      if (missingRealExit) {
        // The supervisor exited without reporting the real CLI's exit code;
        // clean up any orphaned process-group members and close pipes.
        killOwnGroup(child);
        destroyStreams();
      }
      // close includes closed stdio, so it is safe to finish even when a custom
      // stream wrapper never emits a separate `end` event (notably Bun AOT).
      // With a control channel, only the real CLI's report defines success.
      const actual = realExitCode ?? code;
      finish(!timedOut && !overflowed && !missingRealExit && actual === 0);
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

/** A `{status,data}` result, as opposed to an `{event,data}` progress line. */
function isEnvelope(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && 'status' in value && !('event' in value);
}

/** Parse bytedcli's `--json` envelope, which wraps everything in {status,data}. */
export function parseEnvelope(stdout: string): Record<string, unknown> | null {
  // `--begin` emits progress events (`qr_image_ready`) before the envelope, one
  // JSON object per line, so take the last parseable line rather than the first.
  try {
    const parsed = JSON.parse(stdout);
    if (isEnvelope(parsed)) return parsed;
  } catch { /* progress lines may precede the envelope */ }
  for (const parsed of jsonLines(stdout).reverse()) {
    if (isEnvelope(parsed)) return parsed;
  }
  return null;
}

/** Every line of `text` that is a JSON object, in order. */
function jsonLines(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) out.push(parsed as Record<string, unknown>);
    } catch { /* not JSON */ }
  }
  return out;
}

/** At most this much of what bytedcli said reaches the person. */
const PROVIDER_DETAIL_MAX = 200;
/** Only this much provider text is examined: the patterns below backtrack on
 *  long unbroken runs, and the reply never shows more than a line anyway. */
const PROVIDER_TEXT_SCAN_MAX = 2_000;
const HIDDEN_TEXT = '‹hidden›';

const SENSITIVE_KV_KEY = '(?:user_?|device_?)?code|ticket|challenge(?:_?token)?|(?:complete|access|refresh|id|session|resume|auth|api|bearer)_?token|client_?secret|api_?key|authorization|cookie';
const SENSITIVE_KV_RE = new RegExp(
  `(["'\`]?)\\b(${SENSITIVE_KV_KEY})\\b\\1(\\s*[:=]\\s*)(?:"([^"\\r\\n]*)"|'([^'\\r\\n]*)'|\`([^\`\\r\\n]*)\`|((?:(?:Bearer|Basic|Token)\\s+)?[^\\s,;'"\`{}\\]\\)]+))`,
  'gi',
);
const SAFE_PROVIDER_ERROR_CODES = new Set([
  'AUTH_REQUIRED',
  'BYTECLOUD_AUTH_RUNTIME_ERROR',
  'BYTECLOUD_AUTH_LOGIN_PENDING',
  'BYTECLOUD_AUTH_LOGIN_EXPIRED',
  'BYTECLOUD_AUTH_LOGIN_DENIED',
  'BYTECLOUD_AUTH_LOGIN_INVALID_TICKET',
  'BYTECLOUD_AUTH_LOGIN_CHALLENGE_INVALID',
]);

const JSON_ESCAPE_RE = /\\+(?:u[0-9a-f]{4}|["'\\/bfnrt])/gi;

/** Decode standard JSON string escapes, including multiply encoded layers. */
function decodeNestedJsonEscapes(text: string): string {
  let out = text;
  // Every replacement shortens the input, so this bound always reaches a fixed
  // point for provider text already capped at PROVIDER_TEXT_SCAN_MAX bytes.
  for (let rounds = 0; rounds < PROVIDER_TEXT_SCAN_MAX; rounds++) {
    let changed = false;
    const next = out.replace(JSON_ESCAPE_RE, match => {
      changed = true;
      const escape = match.replace(/^\\+/, '');
      if (escape[0]?.toLowerCase() === 'u') {
        const code = Number.parseInt(escape.slice(1), 16);
        return code < 0x20 || code === 0x7f ? ' ' : String.fromCharCode(code);
      }
      if ('nrtbf'.includes(escape)) return ' ';
      return escape;
    });
    if (!changed || next === out) return out;
    out = next;
  }
  return HIDDEN_TEXT;
}

/**
 * Provider text made safe to show in a chat. The reply can land in a group,
 * so a device-code link, a resume token or a JWT must not survive; the chat's
 * content audit also refuses e-mail addresses, phone numbers and long hex
 * strings. Links keep only their host, which is what a network error needs.
 */
function redactProviderText(text: string): string {
  const out = maskCredentialShapes(decodeNestedJsonEscapes(text.slice(0, PROVIDER_TEXT_SCAN_MAX))
    // Also tolerate non-JSON quote escapes in otherwise JSON-shaped diagnostics.
    .replace(/\\+(?=["'`])/g, '')
    .replace(/\bhttps?:\/\/[^\s'"`<>()]+/gi, url => {
      try { return `${new URL(url).origin}/…`; } catch { return HIDDEN_TEXT; }
    })
    .replace(/\bfile:\/\/[^\s'"`<>()]+/gi, '‹path›')
    // A link without a scheme keeps its path but not its query or fragment.
    .replace(/(\b[\w-]+(?:\.[\w-]+)+\/[^\s?#"'`]*)([?#])[^\s"'`]+/g, '$1$2…'))
    // Before the XXXX-XXXX rule below, which would split a UUID.
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, HIDDEN_TEXT)
    // Quoted/JSON and unquoted sensitive key-value pairs; preserve only known
    // provider error codes under bare `code`, never an arbitrary uppercase shape.
    .replace(SENSITIVE_KV_RE, (match, quote: string, key: string, sep: string, dq?: string, sq?: string, bq?: string, bare?: string) => {
      const value = dq ?? sq ?? bq ?? bare ?? '';
      if (key.toLowerCase() === 'code' && SAFE_PROVIDER_ERROR_CODES.has(value)) return match;
      const valQuote = dq !== undefined ? '"' : sq !== undefined ? "'" : bq !== undefined ? '`' : '';
      return `${quote}${key}${quote}${sep}${valQuote}${HIDDEN_TEXT}${valQuote}`;
    })
    .replace(/\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/g, HIDDEN_TEXT)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, HIDDEN_TEXT)
    .replace(/(?<![\w+])(?:\+?86[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?!\w)/g, HIDDEN_TEXT)
    .replace(/(?<!\w)\+?\d{11,}(?!\w)/g, HIDDEN_TEXT)
    .replace(/\b[0-9a-f]{16,}\b/gi, HIDDEN_TEXT)
    // Opaque base64url-ish tokens (upper or lower + digits); pure-letter error codes stay.
    .replace(/\b(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{24,}\b/g, HIDDEN_TEXT)
    // Local paths (absolute and ~/...) name this machine's layout and the person's open_id.
    .replace(/(?<![\w.:/~])(?:~\/(?:[^\s'"`:/]+\/)*[^\s'"`:/]*|\/(?:[^\s'"`:/]+\/)+[^\s'"`:/]*)/g, '‹path›')
    .replace(/\s+/g, ' ')
    .trim();
  return out.length > PROVIDER_DETAIL_MAX ? `${out.slice(0, PROVIDER_DETAIL_MAX - 1)}…` : out;
}

/**
 * What bytedcli said when a run produced no usable result, as one redacted
 * line: its own error (`code: message`) when the JSON names one, else an
 * `action_required` event, else the first lines of plain output.
 */
function bytedcliFailureDetail(result: BytedcliResult): string {
  const text = (v: unknown) => typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
  const codeAndMessage = (record: Record<string, unknown> | undefined) => {
    const code = text(record?.code);
    const message = text(record?.message);
    return code && message ? `${code}: ${message}` : code || message;
  };
  const envelope = parseEnvelope(result.stdout);
  const fromEnvelope = codeAndMessage(envelope?.error as Record<string, unknown> | undefined);
  if (fromEnvelope) return redactProviderText(fromEnvelope);
  const event = [...jsonLines(result.stdout), ...jsonLines(result.stderr)]
    .find(line => line.event === 'action_required');
  const fromEvent = codeAndMessage(event?.data as Record<string, unknown> | undefined);
  if (fromEvent) return redactProviderText(fromEvent);
  if (result.stderr.includes(TIMEOUT_MARKER)) return `bytedcli timed out after ${BYTEDCLI_TIMEOUT_MS / 1000}s`;
  if (result.stderr.includes(OUTPUT_LIMIT_MARKER)) return 'bytedcli output exceeded the allowed size limit';
  if (result.stderr.includes(UNSAFE_HOME_MARKER)) return 'bytedcli home directory is unsafe';
  // A result that is neither a link nor a login says what it was instead.
  const data = envelope?.data as Record<string, unknown> | undefined;
  const said = [text(data?.login_status), text(data?.message)].filter(Boolean).join(', ');
  if (said) return redactProviderText(`unexpected bytedcli result (${said})`);
  // Plain output: the error line when there is one (a crash prints source and
  // a caret first), else the first lines. Stack frames, Node's own warnings,
  // caret markers and JSON lines say nothing to the person.
  const lines = `${result.stderr}\n${result.stdout}`.split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('{') && !/^at\s/.test(line)
      && !/^\(node:\d+\)/.test(line) && !/^[\^~\s]+$/.test(line) && !/^Use `node --trace/.test(line));
  const errorLine = lines.find(line => /^[\w.]*(?:Error|Exception)\b/.test(line));
  const plain = errorLine ?? lines.slice(0, 2).join(' ');
  if (plain) return redactProviderText(plain);
  if (envelope) return redactProviderText(`unexpected bytedcli result (status ${text(envelope.status) || 'missing'})`);
  return result.ok ? 'bytedcli printed no JSON result' : 'bytedcli failed without output';
}

/**
 * Where a started-but-unfinished login's resume token lives.
 *
 * Inside that person's own HOME rather than a shared pending-login store: the
 * token resumes THEIR authorization, and keeping it beside the auth state it
 * belongs to means clearing one person's authorization clears their pending
 * login with it, and no lookup can hand it to anyone else.
 */
function challengePath(openId: string): string {
  return join(bytedcliHomeFor(openId), '.botmux-login-challenge');
}

/** The resume token from this person's in-progress login, if it is still
 *  usable. ByteCloud gives the challenge about an hour; we expire slightly
 *  earlier so a token we hand back is not rejected the moment it is used. */
function pendingBytedcliLogin(openId: string): BytedcliLoginChallenge | null {
  try {
    const home = bytedcliHomeFor(openId);
    const homeStat = lstatSync(home);
    if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) return null;
    if (!cliAuthEpochAllows(openId, home)) return null;
    const path = challengePath(openId);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > CHALLENGE_MAX_BYTES) return null;
    const raw = JSON.parse(readFileSync(path, 'utf8')) as
      { token?: unknown; authUrl?: unknown; createdAt?: unknown; durableEpoch?: unknown };
    if (typeof raw.token !== 'string' || !raw.token || typeof raw.createdAt !== 'number'
      || !Number.isFinite(raw.createdAt) || raw.createdAt > Date.now()) return null;
    const durableEpoch = readCliAuthEpoch(openId);
    if (raw.durableEpoch === undefined) {
      // Only epoch-zero legacy files may omit the binding. Once revocation has
      // advanced, a challenge without its own epoch is not authoritative.
      if (durableEpoch !== 0) return null;
    } else if (typeof raw.durableEpoch !== 'number' || !Number.isInteger(raw.durableEpoch)
      || raw.durableEpoch !== durableEpoch) return null;
    if (Date.now() - raw.createdAt > CHALLENGE_TTL_MS) return null;
    return {
      completeToken: raw.token,
      authUrl: typeof raw.authUrl === 'string' ? raw.authUrl : '',
    };
  } catch { return null; }
}

export function pendingBytedcliChallenge(openId: string): string | null {
  return pendingBytedcliLogin(openId)?.completeToken ?? null;
}

function saveChallenge(openId: string, token: string, authUrl: string, durableEpoch: number): boolean {
  try {
    const home = bytedcliHomeFor(openId);
    if (!ensurePrivateHome(home)) {
      logger.warn('[bytedcli-auth] could not persist the login challenge');
      return false;
    }
    atomicWriteFileSync(
      challengePath(openId),
      JSON.stringify({ token, authUrl, createdAt: Date.now(), durableEpoch }),
      { mode: 0o600, followTargetSymlink: false },
    );
    return true;
  } catch {
    // Never hand out a challenge that the next turn cannot resume.
    logger.warn('[bytedcli-auth] could not persist the login challenge');
    return false;
  }
}

/** Clear only the challenge this operation observed; never unlink a replacement. */
function clearChallenge(openId: string, expectedToken: string | null, expectedDurableEpoch: number, allowMissing = false): boolean {
  try {
    return withCliAuthEpochLock(openId, currentDurableEpoch => {
      if (currentDurableEpoch !== expectedDurableEpoch) return false;
      const pending = pendingBytedcliChallenge(openId);
      if (pending === null) return allowMissing;
      if (pending !== expectedToken) return false;
      rmSync(challengePath(openId), { force: true });
      return true;
    });
  } catch { return false; }
}

export interface BytedcliLoginChallenge {
  /** The page the person opens to authorize. */
  authUrl: string;
  /** Opaque token that resumes this login; valid about an hour. */
  completeToken: string;
}

/**
 * What starting a login came to.
 *
 * `authorized`: bytedcli already holds a login for this person (bytedcli
 * 0.186+ answers `--begin` that way instead of with a link) and the personal
 * status read confirmed it — there is nothing to open. `failed`: no link, and
 * `detail` is a redacted summary of what bytedcli said, safe for a chat.
 */
export type BytedcliLoginStart =
  | { state: 'challenge'; challenge: BytedcliLoginChallenge }
  | { state: 'authorized' }
  | { state: 'failed'; detail: string };

const RETIRED_DETAIL = 'Login attempt was replaced or revoked.';

/**
 * Start a login for one person and return the link to send them. An unfinished,
 * still-valid challenge is reused so repeated turns do not create new links.
 *
 * Non-blocking (`--begin`): the CLI returns immediately with a resume token
 * instead of holding a terminal open waiting for a scan, which is the only
 * shape that works when the person authorizing is on the other side of a chat.
 */
const beginnings = new Map<string, { epoch: number; durableEpoch: number; work: Promise<BytedcliLoginStart> }>();

export async function startBytedcliLogin(openId: string): Promise<BytedcliLoginStart> {
  const epoch = authEpoch(openId);
  const durableEpoch = readCliAuthEpoch(openId);
  const existing = beginnings.get(openId);
  if (existing?.epoch === epoch && existing.durableEpoch === durableEpoch) {
    const result = await existing.work;
    return credentialEpochCurrent(openId, epoch, durableEpoch)
      ? result : { state: 'failed', detail: RETIRED_DETAIL };
  }
  const work = serializedCredentialWork(openId, () => credentialEpochCurrent(openId, epoch, durableEpoch)
    ? beginLogin(openId, epoch, durableEpoch) : Promise.resolve({ state: 'failed' as const, detail: RETIRED_DETAIL }));
  beginnings.set(openId, { epoch, durableEpoch, work });
  try {
    const result = await work;
    return credentialEpochCurrent(openId, epoch, durableEpoch)
      ? result : { state: 'failed', detail: RETIRED_DETAIL };
  } finally {
    if (beginnings.get(openId)?.work === work) beginnings.delete(openId);
    if (credentialWork.get(openId) === work) credentialWork.delete(openId);
  }
}

/** {@link startBytedcliLogin} for callers that only hand out a link. */
export async function beginBytedcliLogin(openId: string): Promise<BytedcliLoginChallenge | null> {
  const started = await startBytedcliLogin(openId);
  return started.state === 'challenge' ? started.challenge : null;
}

/** How `auth login --begin --json` answered, before any of it is trusted. */
type BeginAnswer =
  | { kind: 'challenge'; authUrl: string; completeToken: string }
  | { kind: 'logged-in' }
  | { kind: 'failed'; detail: string };

function readBeginAnswer(result: BytedcliResult): BeginAnswer {
  const env = parseEnvelope(result.stdout);
  const data = env?.data as Record<string, unknown> | undefined;
  if (result.ok && env?.status === 'success' && data) {
    const authUrl = typeof data.verification_uri_complete === 'string' ? data.verification_uri_complete : '';
    const completeToken = typeof data.complete_token === 'string' ? data.complete_token : '';
    if (authUrl && completeToken) return { kind: 'challenge', authUrl, completeToken };
    // No link, because there is a login: since 0.186 bytedcli looks for one
    // before creating a challenge (`already_authenticated`), and it finishes
    // its own still-pending challenge first (`already_completed`, or
    // `login_status: success` when that just landed).
    if (data.already_authenticated === true || data.already_completed === true || data.login_status === 'success') {
      return { kind: 'logged-in' };
    }
  }
  return { kind: 'failed', detail: bytedcliFailureDetail(result) };
}

async function beginLogin(openId: string, epoch: number, durableEpoch: number): Promise<BytedcliLoginStart> {
  const home = bytedcliHomeFor(openId);
  // A revoked HOME must not resume its old challenge. Clear it before login;
  // a newer login that landed during this call is left alone below.
  // The durable epoch/stamp is shared by every daemon. A matching new login
  // must survive here even if this process performed an earlier revoke.
  // An unstamped legacy HOME is still valid at epoch zero.
  if (existsSync(home) && !cliAuthEpochAllows(openId, home)) {
    // The previous SDK child has left the shared queue. Remove any late files
    // before stamping a new login; cleanup is not a new revocation operation.
    try { rmSync(home, { recursive: true, force: true }); } catch {
      return { state: 'failed', detail: 'Could not reset the revoked bytedcli login directory.' };
    }
    forgetCachedJwts(openId);
  }

  const pending = pendingBytedcliLogin(openId);
  if (pending?.authUrl) return { state: 'challenge', challenge: pending };

  const answer = readBeginAnswer(await runAsUser(openId, ['auth', 'login', '--begin', '--json']));
  // Epoch moved while the CLI ran: a revoke, or a newer login, won. Do not
  // stamp or delete — the newer HOME may already be valid.
  if (!credentialEpochCurrent(openId, epoch, durableEpoch)) return { state: 'failed', detail: RETIRED_DETAIL };
  if (answer.kind === 'failed') {
    logger.warn(`[bytedcli-auth] could not start a login: ${answer.detail}`);
    return { state: 'failed', detail: answer.detail };
  }
  if (answer.kind === 'logged-in') {
    // The CLI saying so is not authority: only the personal status read is,
    // the same check every turn runs before minting. Nothing is stamped — the
    // HOME already holds that login under the stamp it was made with.
    let login: LoginObservation;
    try { login = await readLoginState(openId); } catch (error) {
      return { state: 'failed', detail: error instanceof BytedcliAuthUnavailableError && error.operation === APP_IDENTITY
        ? 'bytedcli is logged in as an app identity, not as this person.'
        : 'bytedcli reported an existing login, but its status could not be read; retry later.' };
    }
    if (!credentialEpochCurrent(openId, epoch, durableEpoch)) return { state: 'failed', detail: RETIRED_DETAIL };
    if (!login.authenticated) {
      return { state: 'failed', detail: 'bytedcli reported an existing login that the personal status check does not confirm.' };
    }
    // A leftover challenge would only send `done` and the next turn after a
    // login that has already landed. Never delete a concurrently published replacement.
    clearChallenge(openId, pending?.completeToken ?? null, durableEpoch, true);
    return { state: 'authorized' };
  }
  let saved = false;
  try {
    saved = withCliAuthEpochLock(openId, currentDurableEpoch => {
      // Serialize against cooperating daemons' revocation. Persist only the
      // epoch captured by this login, even if an old writer does not take the lock.
      if (currentDurableEpoch !== durableEpoch || epoch !== authEpoch(openId)) return false;
      stampCliAuthEpoch(openId, home);
      return saveChallenge(openId, answer.completeToken, answer.authUrl, durableEpoch);
    });
  } catch {
    logger.warn('[bytedcli-auth] could not persist the login challenge');
  }
  if (!saved) {
    return { state: 'failed', detail: 'Could not save the login challenge.' };
  }
  return { state: 'challenge', challenge: { authUrl: answer.authUrl, completeToken: answer.completeToken } };
}

export type BytedcliLoginState = 'authorized' | 'pending' | 'failed' | 'unavailable';
type BytedcliLoginCompletion = { state: BytedcliLoginState; detail?: string };
const completing = new Map<string, {
  epoch: number; durableEpoch: number; completeToken: string; work: Promise<BytedcliLoginCompletion>;
}>();

/**
 * Try to finish a started login.
 *
 * `pending` means the person has not authorized yet — an ordinary state, not an
 * error, and the caller should say so rather than reporting a failure.
 */
export async function completeBytedcliLogin(
  openId: string,
  completeToken: string,
): Promise<{ state: BytedcliLoginState; detail?: string }> {
  const epoch = authEpoch(openId);
  const durableEpoch = readCliAuthEpoch(openId);
  const existing = completing.get(openId);
  if (existing?.epoch === epoch && existing.durableEpoch === durableEpoch && existing.completeToken === completeToken) {
    const result = await existing.work;
    return credentialEpochCurrent(openId, epoch, durableEpoch)
      ? result : { state: 'failed', detail: RETIRED_DETAIL };
  }
  const work = serializedCredentialWork(openId, () => completeLogin(openId, completeToken, epoch, durableEpoch));
  completing.set(openId, { epoch, durableEpoch, completeToken, work });
  try {
    const result = await work;
    return credentialEpochCurrent(openId, epoch, durableEpoch)
      ? result : { state: 'failed', detail: RETIRED_DETAIL };
  } finally {
    if (completing.get(openId)?.work === work) completing.delete(openId);
    if (credentialWork.get(openId) === work) credentialWork.delete(openId);
  }
}

async function completeLogin(openId: string, completeToken: string, epoch: number, durableEpoch: number): Promise<{ state: BytedcliLoginState; detail?: string }> {
  const home = bytedcliHomeFor(openId);
  const homeAllowed = () => {
    if (!existsSync(home)) return durableEpoch === 0;
    try {
      const stat = lstatSync(home);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    } catch {
      return false;
    }
    return cliAuthEpochAllows(openId, home);
  };
  const current = (allowCleared = false) => {
    if (!credentialEpochCurrent(openId, epoch, durableEpoch) || !homeAllowed()) return false;
    const pending = pendingBytedcliChallenge(openId);
    // Before start, a missing challenge is only the epoch-zero legacy path.
    // After this operation matched the live token and the provider accepted it,
    // absence can instead be another daemon's successful completion of that token.
    return pending === completeToken || (pending === null && (durableEpoch === 0 || allowCleared));
  };
  const retired = () => ({ state: 'failed' as const, detail: RETIRED_DETAIL });
  if (!current()) return retired();
  const { ok, stdout } = await runAsUser(
    openId,
    ['auth', 'login', '--complete', completeToken, '--json'],
  );
  const env = parseEnvelope(stdout);
  const data = env?.data as Record<string, unknown> | undefined;
  const state = data?.login_status ?? data?.status;
  const error = env?.error as Record<string, unknown> | undefined;
  const errorCode = typeof error?.code === 'string' ? error.code : '';
  const succeeded = ok && env?.status === 'success' && (state === 'success' || state === 'ok');
  if (!current(succeeded)) return retired();
  if ((ok && env?.status === 'success' && state === 'pending')
    || errorCode === 'BYTECLOUD_AUTH_LOGIN_PENDING') return { state: 'pending' };
  if (succeeded) {
    // Completion is not authority until the isolated provider can use the login.
    try {
      if ((await readLoginState(openId)).authenticated) {
        if (!current(true)) return retired();
        if (!clearChallenge(openId, completeToken, durableEpoch, true)) return retired();
        return { state: 'authorized' };
      }
    } catch { /* Preserve the challenge until the provider can verify it. */ }
    return { state: 'unavailable', detail: 'Login completion did not produce usable personal credentials; retry status without starting another login.' };
  }
  const terminal = ['expired', 'denied', 'invalid_ticket'].includes(String(state))
    || ['BYTECLOUD_AUTH_LOGIN_EXPIRED', 'BYTECLOUD_AUTH_LOGIN_DENIED',
      'BYTECLOUD_AUTH_LOGIN_INVALID_TICKET', 'BYTECLOUD_AUTH_LOGIN_CHALLENGE_INVALID'].includes(errorCode);
  // Network errors, timeouts and unknown output do not invalidate a challenge.
  if (!current()) return retired();
  if (terminal && !clearChallenge(openId, completeToken, durableEpoch)) return retired();
  return { state: terminal ? 'failed' : 'unavailable', detail: terminal
    ? 'Login challenge expired or was rejected.'
    : 'Authorization service unavailable; the existing login challenge was retained. Retry later without reauthorizing.' };
}

export interface BytedcliJwts {
  cloudJwt: string;
  /** Git pushes authenticate with this one, so commit attribution follows it. */
  codeJwt?: string;
  /** ByteCloud JWTs for non-default regions, keyed by region. */
  regionalCloudJwts?: BytedcliRegionalJwts;
}

/**
 * ByteCloud JWTs are partition-scoped. Each entry names
 * the region and one `--site` that mints its token; the wrapper maps every
 * `--site` value onto these regions (see renderIdentityWrapper).
 */
export const BYTEDCLI_REGIONAL_SITES = [
  // The site `i18n` belongs to i18nbd; use i18n-tt for the i18n region.
  ['i18n', 'i18n-tt'],
  ['i18nbd', 'i18n-bd'],
  ['tx', 'us-ttp'],
  ['cn', 'cn'],
] as const;
export type BytedcliRegion = typeof BYTEDCLI_REGIONAL_SITES[number][0];
export type BytedcliRegionalJwts = Partial<Record<BytedcliRegion, string>>;

/**
 * Mint this person's JWTs for the current turn.
 *
 * Called per turn because the ByteCloud JWT lives only ~2 hours while the
 * login behind it lives ~3 weeks: `bytedcli` refreshes it internally when it
 * is expiring, so asking each time is what keeps a person from being sent back
 * to a QR code every couple of hours. Each call checks the login; tokens an
 * earlier turn minted under that same login are reused while they keep enough
 * life (see `turnJwtCache`), so a turn costs one CLI run instead of six.
 *
 * If an automatic device login is pending, first try to complete it. This makes
 * "open the link, then retry" sufficient; `/login bytedcli done` remains a
 * compatibility path, not a required user step.
 *
 * The completion is BEST-EFFORT, never a gate: a still-pending (or just-failed)
 * challenge says nothing about whether this person already has a valid login,
 * and returning null here would lock an already-authorized person out — a
 * single transient blip can auto-begin a challenge on the refusal path, and a
 * non-authorized poll result must not then veto the perfectly good HOME below
 * (which is also the only thing that can clear that state). So regardless of
 * the poll outcome, fall through and let the HOME / JWT read be the authority.
 */
const minting = new Map<string, { epoch: number; durableEpoch: number; work: Promise<BytedcliJwts | null> }>();
const authEpochs = new Map<string, number>();
// Epoch invalidation must not release the HOME's operation lock while an old
// provider child can still write its SDK cache.
const credentialWork = new Map<string, Promise<unknown>>();
export function serializedCredentialWork<T>(openId: string, run: () => Promise<T>): Promise<T> {
  const previous = credentialWork.get(openId);
  const work = (async () => { await previous?.catch(() => null); return await run(); })();
  credentialWork.set(openId, work);
  void work.finally(() => { if (credentialWork.get(openId) === work) credentialWork.delete(openId); }).catch(() => undefined);
  return work;
}

function authEpoch(openId: string): number { return authEpochs.get(openId) ?? 0; }
function credentialEpochCurrent(openId: string, epoch: number, durableEpoch: number): boolean {
  return epoch === authEpoch(openId) && durableEpoch === readCliAuthEpoch(openId);
}


/**
 * Regional JWTs reused while they keep at least half an hour of life. A fresh
 * mint gains nothing earlier: bytedcli serves its own disk-cached token until
 * that nears expiry, so re-asking every turn only adds CLI round trips — and
 * stretches the window in which a turn's identity is not yet published. Reuse
 * needs this turn's default mint to have just confirmed the login is live.
 */
const regionalJwtCache = new Map<string, { jwt: string; expiresAtMs: number; epoch: number; durableEpoch: number; fingerprint: string }>();
const REGIONAL_JWT_REUSE_MARGIN_MS = 30 * 60_000;

/**
 * Regions this person's login could not mint a token for, and under which
 * login. Most logins hold no regional access, so without this every turn spent
 * three failing CLI runs (~2.5s measured) re-learning that. A miss only means
 * "that region has no token" (its calls are refused by the wrapper), which is
 * also what a failure means, so remembering it can never widen access. It is forgotten on any change of
 * login or epoch, on logout, and after {@link REGIONAL_MISS_TTL_MS}.
 */
const regionalMissCache = new Map<string, { fingerprint: string; epoch: number; durableEpoch: number; atMs: number }>();
export const REGIONAL_MISS_TTL_MS = 10 * 60_000;

async function regionalCloudJwt(
  openId: string, region: BytedcliRegion, site: string, forceRefresh = false, epoch = authEpoch(openId), durableEpoch = readCliAuthEpoch(openId),
  fingerprint?: string,
): Promise<string | null> {
  if (!credentialEpochCurrent(openId, epoch, durableEpoch)) return null;
  const key = `${openId}\0${region}`;
  const cached = regionalJwtCache.get(key);
  // The login it was minted under must still be the one in force: a re-login
  // as another account in the same HOME moves no epoch. Absent fingerprint
  // means the provider named no account — never reuse across turns then.
  if (!forceRefresh && fingerprint && cached && cached.epoch === epoch && cached.durableEpoch === durableEpoch
    && cached.fingerprint === fingerprint && cached.expiresAtMs - Date.now() > REGIONAL_JWT_REUSE_MARGIN_MS) {
    return cached.jwt;
  }
  regionalJwtCache.delete(key);
  const miss = regionalMissCache.get(key);
  if (!forceRefresh && fingerprint && miss && miss.fingerprint === fingerprint && miss.epoch === epoch
    && miss.durableEpoch === durableEpoch && Date.now() - miss.atMs < REGIONAL_MISS_TTL_MS && Date.now() >= miss.atMs) return null;
  regionalMissCache.delete(key);
  const result = await runAsUser(openId, [
    '--site', site, 'auth', 'get-bytecloud-jwt-token', ...(forceRefresh ? ['--force-refresh'] : []),
  ]);
  if (!credentialEpochCurrent(openId, epoch, durableEpoch)) return null;
  const jwt = result.ok ? result.stdout.trim() : '';
  const claims = jwt && !/\s/.test(jwt) ? jwtClaims(jwt) : null;
  // A token for another partition would only move the failure; publish none.
  if (!claims || claims.region !== region) {
    logger.debug(`[bytedcli-auth] no ${region} ByteCloud JWT for ${openId}; that region's calls are refused`);
    // Remember only a definite answer about this login (the CLI ran and said
    // it holds no login for that site, or handed back no usable token). A
    // timeout, a crash or a missing binary says nothing, so the next turn asks
    // again.
    if (fingerprint && regionalAnswerIsDefinite(result)) {
      regionalMissCache.set(key, { fingerprint, epoch, durableEpoch, atMs: Date.now() });
    }
    return null;
  }
  if (fingerprint && typeof claims.exp === 'number' && Number.isFinite(claims.exp)) {
    regionalJwtCache.set(key, { jwt, expiresAtMs: claims.exp * 1_000, epoch, durableEpoch, fingerprint });
  }
  return jwt;
}

/** The CLI completed and answered: either it printed something that is not a
 *  token for that region, or it refused because that site has no login. */
function regionalAnswerIsDefinite(result: BytedcliResult): boolean {
  if (result.ok) return true;
  return /\bNot authenticated\b|\bAUTH_REQUIRED\b/.test(`${result.stdout}\n${result.stderr}`);
}

/**
 * This person's default and Codebase JWTs from an earlier turn, reused while
 * the SAME login is in force. Each turn still runs the provider's login check
 * first (the authority the per-turn path always consulted); reuse then also
 * needs the in-process and durable revoke epochs unchanged, the login check's
 * fingerprint unchanged, and the token to keep at least
 * {@link TURN_JWT_REUSE_MARGIN_MS} of life. bytedcli itself serves these
 * tokens from its disk cache until they near expiry, so this skips CLI runs,
 * not a server-side check.
 */
const turnJwtCache = new Map<string, {
  fingerprint: string; epoch: number; durableEpoch: number;
  cloud?: { jwt: string; expiresAtMs: number };
  code?: { jwt: string; expiresAtMs: number };
}>();
export const TURN_JWT_REUSE_MARGIN_MS = 30 * 60_000;

function expiringJwt(jwt: string): { jwt: string; expiresAtMs: number } | undefined {
  const exp = jwtClaims(jwt)?.exp;
  return typeof exp === 'number' && Number.isFinite(exp) ? { jwt, expiresAtMs: exp * 1_000 } : undefined;
}

function reusable(token: { jwt: string; expiresAtMs: number } | undefined): string | undefined {
  return token && token.expiresAtMs - Date.now() > TURN_JWT_REUSE_MARGIN_MS ? token.jwt : undefined;
}

function forgetCachedJwts(openId: string): void {
  turnJwtCache.delete(openId);
  for (const cache of [regionalJwtCache, regionalMissCache]) {
    for (const key of cache.keys()) {
      if (key.startsWith(`${openId}\0`)) cache.delete(key);
    }
  }
}

export async function mintBytedcliJwts(openId: string): Promise<BytedcliJwts | null> {
  const epoch = authEpoch(openId);
  const durableEpoch = readCliAuthEpoch(openId);
  const existing = minting.get(openId);
  if (existing?.epoch === epoch && existing.durableEpoch === durableEpoch) {
    const result = await existing.work;
    return credentialEpochCurrent(openId, epoch, durableEpoch) ? result : null;
  }
  const work = serializedCredentialWork(openId, async () =>
    credentialEpochCurrent(openId, epoch, durableEpoch) ? await mintJwts(openId, epoch, durableEpoch) : null);
  minting.set(openId, { epoch, durableEpoch, work });
  try { const result = await work; return credentialEpochCurrent(openId, epoch, durableEpoch) ? result : null; }
  finally {
    if (minting.get(openId)?.work === work) minting.delete(openId);
    if (credentialWork.get(openId) === work) credentialWork.delete(openId);
  }
}

const renewing = new Map<string, { epoch: number; durableEpoch: number; work: Promise<BytedcliJwts | null> }>();

/**
 * Force-refresh one person's ByteCloud JWTs for a turn that outlives them.
 *
 * Turn publication mints once, and a ByteCloud JWT lives ~2h, so a long job
 * started by one turn would otherwise hit 401 mid-run. The login behind the
 * JWT (~30 days) is unchanged; this only asks the SDK for a new access token.
 * Null when no fresh default token could be obtained.
 */
export async function renewBytedcliJwts(openId: string): Promise<BytedcliJwts | null> {
  const epoch = authEpoch(openId);
  const durableEpoch = readCliAuthEpoch(openId);
  const existing = renewing.get(openId);
  if (existing?.epoch === epoch && existing.durableEpoch === durableEpoch) {
    const result = await existing.work;
    return credentialEpochCurrent(openId, epoch, durableEpoch) ? result : null;
  }
  const work = serializedCredentialWork(openId, async () =>
    credentialEpochCurrent(openId, epoch, durableEpoch) ? await renewJwts(openId, epoch, durableEpoch) : null);
  renewing.set(openId, { epoch, durableEpoch, work });
  try { const result = await work; return credentialEpochCurrent(openId, epoch, durableEpoch) ? result : null; }
  finally {
    if (renewing.get(openId)?.work === work) renewing.delete(openId);
    if (credentialWork.get(openId) === work) credentialWork.delete(openId);
  }
}

async function renewJwts(openId: string, epoch: number, durableEpoch: number): Promise<BytedcliJwts | null> {
  // A forced refresh replaces all tokens (default, code, and regional) a later
  // turn would otherwise reuse.
  forgetCachedJwts(openId);
  const login = await readLoginState(openId);
  if (!login.authenticated || !credentialEpochCurrent(openId, epoch, durableEpoch)) return null;
  const cloud = await runAsUser(openId, ['auth', 'get-bytecloud-jwt-token', '--force-refresh']);
  if (!credentialEpochCurrent(openId, epoch, durableEpoch)) return null;
  const cloudJwt = cloud.ok ? cloud.stdout.trim() : '';
  if (!cloudJwt || /\s/.test(cloudJwt)) return null;
  const code = await runAsUser(openId, ['auth', 'get-codebase-jwt-token']);
  if (!credentialEpochCurrent(openId, epoch, durableEpoch)) return null;
  const codeJwt = code.ok ? code.stdout.trim() : '';
  const regionalCloudJwts: BytedcliRegionalJwts = {};
  for (const [region, site] of BYTEDCLI_REGIONAL_SITES) {
    if (region === 'cn' && jwtClaims(cloudJwt)?.region === 'cn') continue;
    const jwt = await regionalCloudJwt(openId, region, site, true, epoch, durableEpoch, login.fingerprint);
    if (!credentialEpochCurrent(openId, epoch, durableEpoch)) return null;
    if (jwt) regionalCloudJwts[region] = jwt;
  }
  if (!credentialEpochCurrent(openId, epoch, durableEpoch) || !cliAuthEpochAllows(openId, bytedcliHomeFor(openId))) return null;
  return {
    cloudJwt,
    ...(codeJwt && !/\s/.test(codeJwt) ? { codeJwt } : {}),
    ...(Object.keys(regionalCloudJwts).length ? { regionalCloudJwts } : {}),
  };
}

async function mintJwts(openId: string, epoch: number, durableEpoch: number): Promise<BytedcliJwts | null> {
  const challenge = pendingBytedcliChallenge(openId);
  if (challenge) {
    await completeLogin(openId, challenge, epoch, durableEpoch);
  }
  if (!credentialEpochCurrent(openId, epoch, durableEpoch)) return null;
  // The login check runs every turn, cached tokens or not: it is the authority.
  const login = await readLoginState(openId);
  if (!login.authenticated || !credentialEpochCurrent(openId, epoch, durableEpoch)) return null;
  const fingerprint = login.fingerprint;
  const prior = turnJwtCache.get(openId);
  const same = !!fingerprint && prior?.fingerprint === fingerprint
    && prior.epoch === epoch && prior.durableEpoch === durableEpoch;
  // A different login (re-login, another account, a refresh) invalidates
  // every token cached for this person, regional ones included.
  if (!same && prior) forgetCachedJwts(openId);
  else if (!same) turnJwtCache.delete(openId);
  // A cached token was JWT-shaped when stored (only claims-parsed tokens enter
  // the cache below), so the whitespace guard protects fresh mints only.
  let cloudJwt = same ? reusable(prior.cloud) : undefined;
  if (!cloudJwt) {
    const cloud = await runAsUser(openId, ['auth', 'get-bytecloud-jwt-token']);
    if (!credentialEpochCurrent(openId, epoch, durableEpoch)) return null;
    cloudJwt = cloud.stdout.trim();
    // A JWT never contains whitespace. Anything else on stdout (an auto-upgrade
    // notice, a half-installed package's stack trace) would otherwise be injected
    // verbatim as the person's token and every call would read "not logged in".
    if (!cloud.ok || !cloudJwt || /\s/.test(cloudJwt)) {
      throw new BytedcliAuthUnavailableError('mint personal JWT');
    }
  }
  // The Codebase JWT is optional: without it lark/bytedcli calls still work and
  // only git attribution degrades, so a failure here must not deny the turn.
  let codeJwt = same ? reusable(prior.code) ?? '' : '';
  if (!codeJwt) {
    const code = await runAsUser(openId, ['auth', 'get-codebase-jwt-token']);
    if (!credentialEpochCurrent(openId, epoch, durableEpoch)) return null;
    const mintedCodeJwt = code.ok ? code.stdout.trim() : '';
    codeJwt = /\s/.test(mintedCodeJwt) ? '' : mintedCodeJwt;
  }
  if (!codeJwt) {
    logger.debug(`[bytedcli-auth] no Codebase JWT for ${openId}; git attribution will fall back`);
  }
  // Regional tokens are best-effort like the Codebase JWT: without one, the
  // wrapper refuses that region's calls (never sends the default token there),
  // and the rest of the turn is unaffected. Minted one at a time — concurrent
  // mints against the same HOME were measured returning another region's token.
  const regionalCloudJwts: BytedcliRegionalJwts = {};
  for (const [region, site] of BYTEDCLI_REGIONAL_SITES) {
    if (region === 'cn' && jwtClaims(cloudJwt)?.region === 'cn') continue;
    const jwt = await regionalCloudJwt(openId, region, site, false, epoch, durableEpoch, fingerprint);
    if (!credentialEpochCurrent(openId, epoch, durableEpoch)) return null;
    if (jwt) regionalCloudJwts[region] = jwt;
  }
  // Keep master's durable revoke fence after all regional provider awaits.
  if (!cliAuthEpochAllows(openId, bytedcliHomeFor(openId))) return null;
  if (fingerprint && credentialEpochCurrent(openId, epoch, durableEpoch)) {
    const cloudToken = expiringJwt(cloudJwt);
    const codeToken = codeJwt && !/\s/.test(codeJwt) ? expiringJwt(codeJwt) : undefined;
    turnJwtCache.set(openId, {
      fingerprint, epoch, durableEpoch,
      ...(cloudToken ? { cloud: cloudToken } : {}),
      ...(codeToken ? { code: codeToken } : {}),
    });
  }
  return {
    cloudJwt,
    ...(codeJwt ? { codeJwt } : {}),
    ...(Object.keys(regionalCloudJwts).length ? { regionalCloudJwts } : {}),
  };
}

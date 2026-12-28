/**
 * Per-bot CLI credential source (`bots.json` → `credentialsSourceDir`).
 *
 * By default every read-isolated/sandboxed bot seeds its per-bot CLI data root
 * from the machine's shared login (`~/.claude/.credentials.json` / keychain),
 * so all bots on a host run as ONE account. `credentialsSourceDir` lets a bot
 * point at its own account directory instead, e.g. `~/accounts/acct-b`, laid
 * out per CLI:
 *
 *   <credentialsSourceDir>/claude/.credentials.json
 *
 * On every cold spawn the worker copies the file(s) listed for the bot's CLI
 * family into the bot's per-bot data root. The field is CLI-agnostic; a CLI
 * opts in only with BOTH a family layout in {@link CREDENTIAL_SOURCE_LAYOUTS}
 * and its exact cliId in {@link CREDENTIAL_SOURCE_SUPPORTED_CLIS} (after it is
 * verified on a real host to log in from the copied files).
 *
 * Contract (fail closed — a bot configured for account B must never silently
 * run as the shared account):
 *  - not configured                  → historical behaviour, untouched (for
 *    every sandbox setting).
 *  - configured, bot not sandboxed, supported CLI → the field itself
 *    redirects the CLI data root into BOT_HOME (see
 *    {@link credentialSourceForcesBotHome}) and the rules below apply; when
 *    that redirect is impossible (wrapperCli / no SESSION_DATA_DIR) → refuse
 *    to start, like a sandboxed bot.
 *  - configured, bot not sandboxed, unsupported CLI → the CLI keeps using the
 *    global login; warn so the operator sees the field had no effect.
 *  - configured, sandbox requested but the CLI data dir is not redirected
 *    (wrapperCli / adapter without redirection / no SESSION_DATA_DIR) →
 *    refuse to start, naming which of the three applies.
 *  - configured, redirected, CLI not in {@link CREDENTIAL_SOURCE_SUPPORTED_CLIS}
 *    → refuse to start.
 *  - configured, redirected, source missing/unreadable/invalid → refuse to
 *    start; never fall back to the global login or keychain.
 *
 * Refreshing the tokens held in the source directory (and suspending the bots
 * that use it) is deliberately OUT of scope: botmux only copies on cold spawn.
 * An external refresher owns the source and must refresh before the CLI's own
 * refresh margin, otherwise the CLI rotates the refresh token inside its copy
 * and invalidates the source.
 */
import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { stripRefreshToken } from '../core/assistant-mode.js';
import { withFileLockSync } from '../utils/file-lock.js';
import {
  closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync,
  renameSync, rmSync, writeFileSync, type Stats,
} from 'node:fs';

const MAX_CREDENTIAL_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CLAUDE_STATE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_CREDENTIAL_STAMP_BYTES = 64 * 1024;
const MAX_KEYCHAIN_DELETIONS = 64;
const MAX_KEYCHAIN_ERROR_DETAIL_CHARS = 512;
const DANGEROUS_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHAR_RE = /[\0\r\n]/;

export type CredentialSourceFamily = 'claude';

/** Per CLI family: sub-directory under the source dir and the files copied
 *  into the per-bot data root (same relative names on both sides). */
export const CREDENTIAL_SOURCE_LAYOUTS: Readonly<Record<CredentialSourceFamily, {
  subdir: string;
  files: readonly string[];
}>> = {
  claude: { subdir: 'claude', files: ['.credentials.json'] },
};

/**
 * Normalize a raw `credentialsSourceDir` value from bots.json / config set.
 * Missing / blank → undefined. `~` and `~/…` expand to the home directory.
 * Anything else that is not an absolute path is rejected (throws), so a
 * relative path can never resolve against whatever cwd the daemon started in.
 */
export function normalizeCredentialsSourceDir(raw: unknown, home: string = homedir()): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw new Error('credentialsSourceDir must be a string path');
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new Error('credentialsSourceDir must not contain NUL or newline characters');
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let expanded = trimmed;
  if (trimmed === '~') expanded = home;
  else if (trimmed.startsWith('~/')) expanded = join(home, trimmed.slice(2));
  if (CONTROL_CHAR_RE.test(expanded)) {
    throw new Error('credentialsSourceDir must not contain NUL or newline characters');
  }
  if (!isAbsolute(expanded)) {
    throw new Error(`credentialsSourceDir must be an absolute path (or start with ~/), got: ${trimmed}`);
  }
  return resolve(expanded);
}

/**
 * Env / settings keys that make Claude authenticate with something OTHER than
 * the OAuth file copied from the source. In source mode they are not
 * inherited from the shared settings, and their presence anywhere the CLI can
 * see them refuses the spawn (the bot would be ambiguous between accounts).
 */
const CLAUDE_SECURESTORAGE_ENV_KEY = 'CLAUDE_SECURESTORAGE_CONFIG_DIR';

export const CLAUDE_AUTH_OVERRIDE_ENV_KEYS: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  // Moves the macOS keychain login away from the per-bot CLAUDE_CONFIG_DIR
  // (an empty value selects the machine's global login), so the copied source
  // could be shadowed by a keychain item we neither own nor purge.
  CLAUDE_SECURESTORAGE_ENV_KEY,
];

/** Auth-override keys set (non-empty) in `env`. */
export function claudeAuthOverrideKeys(env: Record<string, unknown> | undefined | null): string[] {
  if (!env) return [];
  return CLAUDE_AUTH_OVERRIDE_ENV_KEYS.filter((k) => {
    if (!Object.hasOwn(env, k)) return false;
    const v = env[k];
    if (v === undefined || v === null) return false;
    // Even empty it takes effect (selects the global keychain login).
    return k === CLAUDE_SECURESTORAGE_ENV_KEY || String(v) !== '';
  });
}

/** Keys in a Claude settings file (top-level `apiKeyHelper` or `env`) that
 *  would override the copied OAuth login. Absent file → none; a present file
 *  that cannot be read/parsed as a JSON object → `<unreadable>` (fail closed:
 *  we cannot prove it grants no auth). */
export function claudeSettingsAuthOverrides(settingsPath: string): string[] {
  let raw: string;
  try {
    raw = readBoundedRegularFile(settingsPath, { noFollow: false, maxBytes: MAX_CREDENTIAL_FILE_BYTES });
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? [] : ['<unreadable>'];
  }
  const settings = parseJsonObject(raw);
  if (!settings) return ['<unreadable>'];
  const out: string[] = [];
  if (Object.hasOwn(settings, 'apiKeyHelper') && settings.apiKeyHelper !== undefined && settings.apiKeyHelper !== null) {
    if (typeof settings.apiKeyHelper !== 'string') return ['<unreadable>'];
    if (settings.apiKeyHelper) out.push('apiKeyHelper');
  }
  if (Object.hasOwn(settings, 'env') && settings.env !== undefined && settings.env !== null) {
    if (typeof settings.env !== 'object' || Array.isArray(settings.env)) return ['<unreadable>'];
    out.push(...claudeAuthOverrideKeys(settings.env as Record<string, unknown>));
  }
  return out;
}

/** Managed (enterprise) settings Claude applies above every other layer. */
export const CLAUDE_MANAGED_SETTINGS_PATHS: readonly string[] = [
  '/etc/claude-code/managed-settings.json',
  '/Library/Application Support/ClaudeCode/managed-settings.json',
];

/** Every settings layer the spawned Claude reads, with any auth override it
 *  carries (`<path>:<key>`): per-bot user settings, the project's shared and
 *  local settings under the bot's working dir, and managed settings. */
export function claudeAuthOverridesInSettingsLayers(input: {
  userSettingsPath: string;
  workingDir?: string;
  managedPaths?: readonly string[];
}): string[] {
  const paths = [
    input.userSettingsPath,
    ...(input.workingDir
      ? [join(input.workingDir, '.claude', 'settings.json'), join(input.workingDir, '.claude', 'settings.local.json')]
      : []),
    ...(input.managedPaths ?? CLAUDE_MANAGED_SETTINGS_PATHS),
  ];
  return paths.flatMap((p) => claudeSettingsAuthOverrides(p).map((k) => `${p}:${k}`));
}

export type CredentialSourcePlan =
  | { kind: 'default' }
  | { kind: 'ineffective'; warning: string }
  | { kind: 'refuse'; reason: string }
  | { kind: 'copy'; family: CredentialSourceFamily; sourceDir: string };

/**
 * CLIs proven to take their login from the copied file(s). Allow-list on
 * purpose: other Claude-family forks (seed / relay authenticate via ByteCloud
 * SSO, not `.credentials.json`) would otherwise slide into the copy branch
 * just because they expose a CLAUDE_CONFIG_DIR, and silently keep running on
 * the shared login. Add a CLI here only after verifying it on a real host.
 */
export const CREDENTIAL_SOURCE_SUPPORTED_CLIS: Readonly<Record<string, CredentialSourceFamily>> = {
  'claude-code': 'claude',
};

/** Whether `credentialsSourceDir` alone gives a NOT-sandboxed bot its own CLI
 *  data root (`CLAUDE_CONFIG_DIR=<BOT_HOME>/claude`), the way Codex
 *  `codexAuthSync=isolated` does for Codex. Without it an unsandboxed bot has no
 *  per-bot data root to copy into and silently keeps the machine's global login.
 *  Only for a CLI listed in {@link CREDENTIAL_SOURCE_SUPPORTED_CLIS} with a valid
 *  configured path, so a bot that cannot use the source keeps today's
 *  "ineffective" warning instead of being redirected and then refused.
 *  Sandboxed bots already redirect; scratch is sandboxed and keeps its native
 *  home. Shared by the worker and the daemon's mirror of the redirect decision. */
export function credentialSourceForcesBotHome(input: {
  sourceDir?: unknown;
  cliId: string;
  sandboxRequested: boolean;
  home?: string;
}): boolean {
  if (input.sandboxRequested) return false;
  if (!Object.prototype.hasOwnProperty.call(CREDENTIAL_SOURCE_SUPPORTED_CLIS, input.cliId)) return false;
  try {
    return normalizeCredentialsSourceDir(input.sourceDir, input.home) !== undefined;
  } catch {
    return false;
  }
}

/** Why a sandbox-requested spawn is NOT redirecting its CLI data root. */
function redirectBlocker(input: {
  cliId: string;
  wrapperCli?: string;
  supportsReadIsolation: boolean;
  sessionDataDirPresent: boolean;
}): string {
  if (input.wrapperCli) {
    return `wrapperCli is set (a wrapper may replace the CLI env, so the CLI data dir is not redirected behind it) — remove wrapperCli and retry`;
  }
  if (!input.supportsReadIsolation) return `adapter ${input.cliId} does not support per-bot data dir redirection`;
  if (!input.sessionDataDirPresent) return 'SESSION_DATA_DIR is missing, so there is no per-bot data dir to copy into';
  return 'the CLI data dir is not redirected for this session';
}

/** Pure decision: what the worker must do with `credentialsSourceDir` for this spawn.
 *  `sourceDir` is the raw configured value (a `/config set` write stores it
 *  as typed), normalized here so every entry point gets the same rules.
 *  Unconfigured → `default` regardless of any sandbox setting. */
export function planCredentialSource(input: {
  sourceDir?: unknown;
  cliId: string;
  codexAuthSync?: string;
  /** Sandbox / readIsolation requested for this spawn (incl. the host-wide switch). */
  sandboxRequested: boolean;
  /** The spawn redirects the CLI into a per-bot data root (sandbox / forced home). */
  willRedirectCliData: boolean;
  /** Inputs explaining a non-redirect under a requested sandbox. */
  wrapperCli?: string;
  supportsReadIsolation: boolean;
  sessionDataDirPresent: boolean;
  /** The adapter is Claude-family (it exposes a CLAUDE_CONFIG_DIR data root). */
  isClaudeFamily: boolean;
  /** The bot's own bots.json `env` (injected into its CLI). */
  perBotEnv?: Record<string, string>;
  home?: string;
}): CredentialSourcePlan {
  const cannot = (why: string): CredentialSourcePlan => ({
    kind: 'refuse',
    reason: `this bot's credentialsSourceDir cannot take effect under the current sandbox/redirect conditions: ${why}`,
  });
  // Only a bot that is not sandboxed at all is outside this feature's reach
  // (it uses the global login, exactly as today). A sandboxed bot that was
  // configured for its own account must never fall back to the shared one.
  const notSandboxed = !input.sandboxRequested && !input.willRedirectCliData;
  let sourceDir: string | undefined;
  try {
    sourceDir = normalizeCredentialsSourceDir(input.sourceDir, input.home);
  } catch (e) {
    const reason = (e as Error).message;
    return notSandboxed
      ? { kind: 'ineffective', warning: `${reason} (ignored: this bot is not sandboxed)` }
      : cannot(reason);
  }
  if (!sourceDir) return { kind: 'default' };
  if (notSandboxed) {
    // A supported CLI is redirected by the field itself (credentialSourceForcesBotHome);
    // reaching here means that redirect was impossible, and running on the shared
    // login is exactly what the field exists to prevent.
    if (Object.prototype.hasOwnProperty.call(CREDENTIAL_SOURCE_SUPPORTED_CLIS, input.cliId)) {
      return cannot(redirectBlocker(input));
    }
    return {
      kind: 'ineffective',
      warning: `credentialsSourceDir=${sourceDir} has no effect: this bot is not sandboxed, `
        + `so its CLI uses the global login directly (nothing is copied)`,
    };
  }
  if (!input.willRedirectCliData) {
    return cannot(redirectBlocker(input));
  }
  if (input.codexAuthSync === 'isolated') {
    return { kind: 'refuse', reason: 'credentialsSourceDir cannot be combined with codexAuthSync "isolated"' };
  }
  const family = Object.prototype.hasOwnProperty.call(CREDENTIAL_SOURCE_SUPPORTED_CLIS, input.cliId)
    ? CREDENTIAL_SOURCE_SUPPORTED_CLIS[input.cliId]
    : undefined;
  if (family !== 'claude' || !input.isClaudeFamily) {
    return {
      kind: 'refuse',
      reason: `credentialsSourceDir is not supported for cli ${input.cliId} yet (supported: `
        + `${Object.keys(CREDENTIAL_SOURCE_SUPPORTED_CLIS).join(', ')}); refusing to start rather than run with the shared login`,
    };
  }
  const conflicting = claudeAuthOverrideKeys(input.perBotEnv);
  if (conflicting.length) {
    return {
      kind: 'refuse',
      reason: `credentialsSourceDir cannot be combined with per-bot env ${conflicting.join(', ')} `
        + `(the bot would not run as the source account)`,
    };
  }
  return { kind: 'copy', family, sourceDir };
}

/**
 * Read the credential files for `family` from `sourceDir`. Throws with a
 * specific reason when any file is missing, not a regular file, empty, or (for
 * Claude) not an OAuth credential. Returns relative name → raw content.
 */
export function readCredentialSource(sourceDir: string, family: CredentialSourceFamily): Record<string, string> {
  const layout = CREDENTIAL_SOURCE_LAYOUTS[family];
  const subdirPath = join(sourceDir, layout.subdir);
  try {
    assertRealDirectory(subdirPath, 'read credentials');
  } catch (e) {
    throw new Error(`credential source ${subdirPath} is unreadable: ${(e as Error).message}`);
  }
  const out: Record<string, string> = {};
  for (const name of layout.files) {
    const path = join(subdirPath, name);
    let raw: string;
    try {
      raw = readRegularFileNoFollow(path, MAX_CREDENTIAL_FILE_BYTES).trim();
    } catch (e) {
      throw new Error(`credential source ${path} is unreadable: ${(e as Error).message}`);
    }
    if (!raw) throw new Error(`credential source ${path} is empty`);
    if (family === 'claude' && name === '.credentials.json') assertClaudeOauthCredential(raw, path);
    out[name] = raw;
  }
  return out;
}

/** Non-blocking bounded regular-file read on a single descriptor: rejects
 *  FIFOs, directories, devices, oversize files (both via fstat and during
 *  incremental reads against concurrent growth), and optionally leaf symlinks. */
export function readBoundedRegularFile(
  path: string,
  opts: { noFollow: boolean; maxBytes: number },
): string {
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | (opts.noFollow ? constants.O_NOFOLLOW : 0);
  const fd = openSync(path, flags);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error('not a regular file');
    if (st.size > opts.maxBytes) {
      throw new Error(`file size ${st.size} exceeds limit of ${opts.maxBytes} bytes`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, opts.maxBytes + 1);
    const buf = Buffer.allocUnsafe(chunkSize);
    for (;;) {
      const toRead = Math.min(buf.length, opts.maxBytes + 1 - total);
      const n = readSync(fd, buf, 0, toRead, null);
      if (n === 0) break;
      total += n;
      if (total > opts.maxBytes) {
        throw new Error(`file exceeds limit of ${opts.maxBytes} bytes`);
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString('utf-8');
  } finally {
    closeSync(fd);
  }
}

/** O_NOFOLLOW + fstat on the SAME descriptor: a leaf symlink is refused and
 *  the bytes returned are exactly the bytes validated (no stat→read window). */
function readRegularFileNoFollow(path: string, maxBytes: number = MAX_CREDENTIAL_FILE_BYTES): string {
  return readBoundedRegularFile(path, { noFollow: true, maxBytes });
}

/**
 * Read and validate the source/per-bot state and PREPARE its reconciliation
 * without publishing anything. Planning is deliberately read-only: the worker
 * runs it before the destructive keychain purge, so malformed state or an auth
 * override can refuse the spawn while the existing login is still untouched.
 * The returned commit closure performs the same atomic 0600 write as before.
 *
 *  - `<sourceDir>/claude/.claude.json` present → its `oauthAccount` replaces
 *    ours (removed when it has none); it must be a readable regular JSON
 *    object file, else throw.
 *  - absent → `oauthAccount` is removed so Claude re-derives it from the
 *    copied token.
 *  - `primaryApiKey` is always removed, so the reconciled state contains no
 *    API-key auth override for the subsequent settings/env preflight.
 * Everything else (projects/trust, mcpServers, UI flags) is kept.
 */
export interface ClaudeAccountStateReconciliation {
  /** Source identity captured alongside the credential snapshot. */
  readonly sourceIdentity: string;
  /** Whether the actual state carried an API-key login at preflight time. */
  readonly hasPrimaryApiKey: boolean;
  /** Parent directory identity captured at preflight; undefined when the state
   *  directory did not exist yet (no baseline to pin). */
  readonly dirIdentity?: { dev: number; ino: number };
  /** Fail before any credential/keychain mutation if the state directory was
   *  replaced after planning. */
  verifyStateDir(): void;
  /** Merge the preflight source identity into the LATEST per-bot state. The
   * source is never reread, so a purge cannot mix account B credentials with
   * account C state (or fail because source state changed mid-purge). */
  commit(): void;
}

/** Test seam for deterministic TOCTOU verification inside commit(). */
export interface ClaudeAccountStateReconciliationHooks {
  /** Invoked after the latest state is read and before the atomic write. */
  afterLatestStateRead?: () => void;
}

export function planClaudeAccountStateReconciliation(
  statePath: string,
  sourceDir: string,
  hooks: ClaudeAccountStateReconciliationHooks = {},
): ClaudeAccountStateReconciliation {
  const layout = CREDENTIAL_SOURCE_LAYOUTS.claude;
  const srcSubdir = join(sourceDir, layout.subdir);
  const srcPath = join(srcSubdir, '.claude.json');
  let srcAccount: unknown;
  let srcRaw: string | undefined;
  let srcSubdirExists = false;
  try {
    assertRealDirectory(srcSubdir, 'read credentials');
    srcSubdirExists = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`credential source ${srcPath} is unreadable: ${(e as Error).message}`);
    }
  }
  if (srcSubdirExists) {
    try {
      srcRaw = readRegularFileNoFollow(srcPath, MAX_CLAUDE_STATE_FILE_BYTES);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error(`credential source ${srcPath} is unreadable: ${(e as Error).message}`);
      }
    }
  }
  if (srcRaw !== undefined) {
    const parsed = parseJsonObject(srcRaw);
    if (!parsed) throw new Error(`credential source ${srcPath} is not a JSON object`);
    srcAccount = Object.hasOwn(parsed, 'oauthAccount') ? parsed.oauthAccount : undefined;
  }
  const stateDir = dirname(statePath);
  let stateDirIdentity: Stats | undefined;
  let stateDirExists = false;
  try {
    stateDirIdentity = assertRealDirectory(stateDir, 'read per-bot Claude state');
    stateDirExists = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`per-bot Claude state ${statePath} is unreadable: ${(e as Error).message}`);
    }
  }
  let data: Record<string, unknown> = {};
  if (stateDirExists) {
    try {
      const parsed = parseJsonObject(readRegularFileNoFollow(statePath, MAX_CLAUDE_STATE_FILE_BYTES));
      if (!parsed) throw new Error('not a JSON object');
      data = parsed;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error(`per-bot Claude state ${statePath} is unreadable: ${(e as Error).message}`);
      }
    }
  }
  const hasPrimaryApiKey = Object.hasOwn(data, 'primaryApiKey')
    && typeof data.primaryApiKey === 'string'
    && !!data.primaryApiKey;
  const applySourceIdentity = (target: Record<string, unknown>): void => {
    if (srcAccount !== undefined && srcAccount !== null) target.oauthAccount = srcAccount;
    else delete target.oauthAccount;
    delete target.primaryApiKey;
  };
  applySourceIdentity(data);
  const body = `${JSON.stringify(data, null, 2)}\n`;
  const assertStateDirUnchanged = (currentStateDir: Stats): void => {
    if (stateDirIdentity
      && (stateDirIdentity.dev !== currentStateDir.dev
        || stateDirIdentity.ino !== currentStateDir.ino)) {
      throw new Error(`refusing to write credentials: ${stateDir} changed during reconciliation`);
    }
  };
  return {
    sourceIdentity: JSON.stringify(srcAccount ?? null),
    hasPrimaryApiKey,
    dirIdentity: stateDirIdentity
      ? { dev: stateDirIdentity.dev, ino: stateDirIdentity.ino }
      : undefined,
    verifyStateDir: () => {
      assertStateDirUnchanged(assertRealDirectory(stateDir, 'write credentials'));
    },
    commit: () => {
      assertStateDirUnchanged(assertRealDirectory(stateDir, 'write credentials'));
      let latestBody = body;
      try {
        const latest = parseJsonObject(readRegularFileNoFollow(statePath, MAX_CLAUDE_STATE_FILE_BYTES));
        if (latest) {
          applySourceIdentity(latest);
          latestBody = `${JSON.stringify(latest, null, 2)}\n`;
        }
      } catch {
        // Preflight already validated the target. If a later external write
        // leaves it unreadable, publish the validated snapshot instead of
        // introducing a new refusal after the keychain has been purged.
      }
      hooks.afterLatestStateRead?.();
      // Bind the state write to the same preflight directory identity; a swap
      // after the latest read must not re-baseline onto the replacement dir.
      writeFileAtomic0600(statePath, latestBody, {
        expectedDirIdentity: stateDirIdentity
          ? { dev: stateDirIdentity.dev, ino: stateDirIdentity.ino }
          : undefined,
      });
    },
  };
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function assertClaudeOauthCredential(raw: string, path: string): void {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch {
    throw new Error(`credential source ${path} is not valid JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`credential source ${path} is not a JSON object`);
  }
  const record = parsed as Record<string, unknown>;
  const oauth = Object.hasOwn(record, 'claudeAiOauth') ? record.claudeAiOauth : undefined;
  if (!oauth || typeof oauth !== 'object' || Array.isArray(oauth)) {
    throw new Error(`credential source ${path} has no claudeAiOauth.accessToken`);
  }
  const oauthRecord = oauth as Record<string, unknown>;
  const accessToken = Object.hasOwn(oauthRecord, 'accessToken') ? oauthRecord.accessToken : undefined;
  if (typeof accessToken !== 'string' || !accessToken.trim()) {
    throw new Error(`credential source ${path} has no claudeAiOauth.accessToken`);
  }
}

function assertSafeSinglePathSegment(value: string, label: string): void {
  if (
    !value
    || value === '.'
    || value === '..'
    || value.includes('/')
    || value.includes('\\')
    || value.includes('\0')
  ) {
    throw new Error(`invalid ${label}: must be a single safe path segment`);
  }
}

/**
 * Per-session record of which credential source the session's CLI generation
 * was LAUNCHED with (the normalized dir, or none for the shared login). A
 * persistent pane (tmux/herdr/zellij/zmx) survives worker restarts and keeps
 * the login it started with, so the next worker must refuse to reattach when
 * the configured source no longer matches — otherwise a bot switched to
 * account B silently keeps running as A. Lives in the worker data dir, outside
 * the pane's reach. Absent record ≡ launched with the shared login, so
 * sessions that never used this feature reattach exactly as before.
 */
export function credentialSourceStampPath(dataDir: string, sessionId: string): string {
  if (typeof sessionId !== 'string') {
    throw new Error('invalid sessionId: must be a single safe path segment');
  }
  assertSafeSinglePathSegment(sessionId, 'sessionId');
  const baseDir = resolve(dataDir, 'credentials-source');
  const resolvedTarget = resolve(baseDir, `${sessionId}.json`);
  if (dirname(resolvedTarget) !== baseDir) {
    throw new Error('invalid sessionId: resolved stamp path escapes credentials-source directory');
  }
  return join(dataDir, 'credentials-source', `${sessionId}.json`);
}

/** The recorded source dir, or null when absent (shared login). A present but
 *  unreadable/garbage record yields a value no configuration can match, so it
 *  forces a cold spawn rather than a reattach. */
export function readCredentialSourceStamp(dataDir: string, sessionId: string): string | null {
  const path = credentialSourceStampPath(dataDir, sessionId);
  const parent = dirname(path);
  try {
    assertRealDirectory(parent, 'read credential stamp');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : UNREADABLE_STAMP;
  }
  let raw: string;
  try {
    raw = readRegularFileNoFollow(path, MAX_CREDENTIAL_STAMP_BYTES);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : UNREADABLE_STAMP;
  }
  const parsed = parseJsonObject(raw);
  if (!parsed || !Object.hasOwn(parsed, 'sourceDir')) return UNREADABLE_STAMP;
  const sourceDir = parsed.sourceDir;
  return typeof sourceDir === 'string' && sourceDir && !CONTROL_CHAR_RE.test(sourceDir)
    ? sourceDir
    : UNREADABLE_STAMP;
}
const UNREADABLE_STAMP = '\u0000unreadable';

/** Record the source a cold-spawned generation launched with; clears the
 *  record for a shared-login launch. Throws on failure so a later reattach can
 *  never trust a stale record. */
export function writeCredentialSourceStamp(dataDir: string, sessionId: string, sourceDir: string | undefined): void {
  const path = credentialSourceStampPath(dataDir, sessionId);
  const parent = dirname(path);
  if (!sourceDir) {
    try {
      assertRealDirectory(parent, 'remove credential stamp');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    rmSync(path, { force: true });
    return;
  }
  if (CONTROL_CHAR_RE.test(sourceDir)) {
    throw new Error('credentialsSourceDir must not contain NUL or newline characters');
  }
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  writeFileAtomic0600(path, `${JSON.stringify({ sourceDir })}\n`);
}

/** Test seam for deterministically exercising the parent-identity re-check:
 *  invoked after the temp file is closed and before the final re-stat/publish.
 *  Production callers never supply it. */
export interface WriteFileAtomic0600Hooks {
  afterTempClosed?: () => void;
  /** Test seam after identity validation but before opening the parent fd. */
  beforeParentOpen?: () => void;
  /** Parent directory identity pinned by a prior preflight. The write refuses
   *  before creating anything if the path no longer resolves to that inode, so
   *  a swap during a long keychain purge cannot publish into the replacement. */
  expectedDirIdentity?: { dev: number; ino: number };
}

/** Write `body` to `path` via a fresh 0600 temp file + rename: never follows
 *  an existing leaf symlink and always leaves a private regular file. */
export function writeFileAtomic0600(
  path: string,
  body: string,
  hooks?: WriteFileAtomic0600Hooks,
): void {
  const parent = dirname(path);
  const before = assertRealDirectory(parent);
  if (hooks?.expectedDirIdentity
    && (before.dev !== hooks.expectedDirIdentity.dev
      || before.ino !== hooks.expectedDirIdentity.ino)) {
    throw new Error(`refusing to write credentials: ${parent} changed since preflight`);
  }
  // Pin the original directory inode so cleanup can still reach the temp file
  // after the directory is renamed aside. Opening O_RDONLY needs read
  // permission: degrade ONLY for EACCES/EPERM on a directory whose identity is
  // unchanged (a wx-only 0300 dir), keeping the normal create/write/rename path.
  // A symlink/ENOENT/identity swap (ELOOP etc.) must fail closed before any temp
  // is created — never swallow it and write through the swapped path.
  hooks?.beforeParentOpen?.();
  let parentFd: number | undefined;
  try {
    parentFd = openSync(
      parent,
      constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_DIRECTORY ?? 0),
    );
  } catch (openErr) {
    const code = (openErr as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') {
      let current: Stats;
      try {
        current = lstatSync(parent);
      } catch {
        throw openErr;
      }
      const identityUnchanged = !current.isSymbolicLink()
        && current.isDirectory()
        && current.dev === before.dev
        && current.ino === before.ino;
      if (!identityUnchanged) throw openErr;
      parentFd = undefined;
    } else {
      throw openErr;
    }
  }
  let tempStat: Stats | undefined;
  let tmpPath: string | undefined;
  try {
    tmpPath = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    // O_EXCL creation with 0600 (umask can only narrow it): always private.
    const fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    tempStat = fstatSync(fd);
    try {
      writeFileSync(fd, body); // loops until the whole buffer is written
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
    hooks?.afterTempClosed?.();
    // Re-check right before publishing: the parent must still be the exact same
    // real directory (not swapped for a symlink or replaced dir since open).
    const after = assertRealDirectory(parent);
    if (before.dev !== after.dev || before.ino !== after.ino) {
      throw new Error(`refusing to write credentials: ${parent} changed during atomic write`);
    }
    renameSync(tmpPath, path);
  } catch (e) {
    // Best-effort cleanup: a cleanup failure must never mask the original
    // write/rename error, so all cleanup is wrapped.
    try {
      let current: Stats | undefined;
      try {
        current = assertRealDirectory(parent);
      } catch {
        current = undefined;
      }
      if (tempStat) {
        const sameDir = !!current
          && before.dev === current.dev
          && before.ino === current.ino;
        if (sameDir && tmpPath) {
          // Direct unlink of the known O_EXCL temp path needs only wx, so it
          // works on a wx-only (0300) dir even when readdir is EACCES. If the
          // name was replaced by a non-empty directory this may throw; swallow
          // and fall through to the inode scan.
          try { rmSync(tmpPath, { force: true }); } catch { /* best effort */ }
        }
        // Inode scan removes the file under ANY name in the directories the swap
        // touches: the original inode via the held fd (renamed-aside dir) and
        // the current real parent (same-dir rename or replacement dir). It
        // internally no-ops on an unreadable dir or symlinked parent. An active
        // writer moving the file to an arbitrary third directory is outside
        // this contract (needs trusted staging / fd-relative unlinkat).
        if (parentFd !== undefined) cleanupTempByInode(fdDirectoryPaths(parentFd), tempStat);
        if (current) cleanupTempByInode([parent], tempStat);
      }
    } catch {
      // Cleanup is best-effort; always rethrow the original error below.
    }
    throw e;
  } finally {
    if (parentFd !== undefined) closeSync(parentFd);
  }
}

/** Directory paths that still reference the opened parent inode even after it
 *  is renamed: /proc/self/fd on Linux, /dev/fd on macOS (best effort). */
function fdDirectoryPaths(parentFd: number): string[] {
  return [`/proc/self/fd/${parentFd}`, `/dev/fd/${parentFd}`];
}

/** Delete regular files under `dirPaths` whose dev/inode matches the temp
 *  created by this call, under any current name. Never follows symlinks and
 *  never touches a different inode. */
function cleanupTempByInode(dirPaths: string[], tempStat: Stats): void {
  for (const dirPath of dirPaths) {
    let names: string[];
    try {
      names = readdirSync(dirPath);
    } catch {
      continue;
    }
    for (const name of names) {
      const candidate = join(dirPath, name);
      let st: Stats;
      try {
        st = lstatSync(candidate);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (st.dev === tempStat.dev && st.ino === tempStat.ino) {
        try {
          rmSync(candidate, { force: true });
        } catch {
          // Best effort; never mask the original write error.
        }
      }
    }
  }
}

/** Throw unless `dir` itself is a real directory, not a symlink. The per-bot
 *  data root (`<BOT_HOME>/claude`) is sandbox-writable, so a CLI could swap it
 *  for a symlink to redirect this host-side write; BOT_HOME's own parent is
 *  not writable from the sandbox, so the leaf is the component to pin. (Host
 *  ancestors such as a symlinked $HOME are trusted and intentionally allowed.) */
function assertRealDirectory(dir: string, action = 'write credentials'): Stats {
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`refusing to ${action}: ${dir} is not a real directory`);
  }
  return st;
}

/** macOS keychain service under which Claude Code keeps the OAuth login of a
 *  non-default `CLAUDE_CONFIG_DIR`: `Claude Code-credentials-<first 8 hex of
 *  sha256(NFC config dir)>` (the default `~/.claude` has no suffix and is never
 *  a per-bot data root). */
export function claudeKeychainServiceName(configDir: string): string {
  const hash = createHash('sha256').update(configDir.normalize('NFC')).digest('hex').slice(0, 8);
  return `Claude Code-credentials-${hash}`;
}

export type ClaudeKeychainPurgeResult =
  | { kind: 'skipped' }
  | { kind: 'absent'; service: string }
  | { kind: 'deleted'; service: string; count: number; preserved: Record<string, unknown> }
  | { kind: 'failed'; service: string; detail: string; unreachable: boolean; preserved: Record<string, unknown> };

/** `security` exit status for "The specified item could not be found". */
export const SECURITY_ITEM_NOT_FOUND = 44;
/** `security` exit status when the keychain cannot be opened in this context
 *  (no GUI login session, e.g. a daemon started over ssh). */
const SECURITY_INTERACTION_NOT_ALLOWED = 36;
/** Whole purge budget: it runs under the per-bot provisioning lock, whose
 *  waiters give up after 5 s (utils/file-lock.ts). */
const KEYCHAIN_PURGE_BUDGET_MS = 3_000;

export type SecurityRun = (args: string[], timeoutMs: number) => {
  status: number | null; stdout?: string; stderr?: string; error?: Error;
};

/** Delete every keychain copy of a per-bot Claude login so the credential file
 *  just copied from `credentialsSourceDir` is what the CLI actually uses.
 *
 *  On macOS an unsandboxed Claude Code moves `.credentials.json` into the login
 *  keychain and from then on prefers the keychain copy (it may even delete the
 *  file). Overwriting the file at cold spawn therefore does not switch the
 *  account: the CLI keeps the old — or already rotated — keychain login and
 *  shows `Login expired` / bills the wrong account. Sandboxed bots cannot reach
 *  the keychain and are not affected.
 *
 *  The item also carries non-account state (e.g. `mcpOAuth`); those top-level
 *  keys are returned in `preserved` so the caller can carry them into the file
 *  it writes, and Claude migrates them back on its next save. */
function redactCredentialErrorDetail(text: string): string {
  const redacted = text
    .replace(/\bsk-ant-[A-Za-z0-9._-]+\b/g, 'sk-ant-[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(
      /("(?:accessToken|refreshToken|primaryApiKey|apiKey)"\s*:\s*")((?:\\.|[^"\\])*)(")/gi,
      '$1[REDACTED]$3',
    );
  if (redacted.length <= MAX_KEYCHAIN_ERROR_DETAIL_CHARS) return redacted;
  return `${redacted.slice(0, MAX_KEYCHAIN_ERROR_DETAIL_CHARS - 3)}...`;
}

export function purgeClaudeKeychainCredential(
  configDir: string,
  opts: { platform?: NodeJS.Platform; run?: SecurityRun; now?: () => number; account?: string } = {},
): ClaudeKeychainPurgeResult {
  if ((opts.platform ?? process.platform) !== 'darwin') return { kind: 'skipped' };
  const service = claudeKeychainServiceName(configDir);
  const now = opts.now ?? (() => performance.now());
  const run: SecurityRun = opts.run ?? ((args, timeout) => {
    const r = spawnSync('security', args, { encoding: 'utf-8', timeout });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, error: r.error };
  });
  const deadline = now() + KEYCHAIN_PURGE_BUDGET_MS;
  const detail = (r: ReturnType<SecurityRun>) => redactCredentialErrorDetail(
    r.error?.message ?? (`exit ${r.status}${r.stderr?.trim() ? `: ${r.stderr.trim()}` : ''}`),
  );

  // Claude reads the item filed under `$USER || os username` of ITS env (pass
  // the child's USER as `account`); prefer that one when duplicates exist,
  // else take the first match for the service.
  // An explicit (even empty) account is the child's USER and replaces ours.
  let account: string | undefined = (opts.account !== undefined ? opts.account : process.env.USER) || undefined;
  if (!account) { try { account = userInfo().username; } catch { /* no passwd entry */ } }
  if (account !== undefined && (account.startsWith('-') || CONTROL_CHAR_RE.test(account))) {
    return {
      kind: 'failed',
      service,
      detail: 'invalid keychain account',
      unreachable: false,
      preserved: {},
    };
  }
  let read = account
    ? run(['find-generic-password', '-a', account, '-s', service, '-w'], KEYCHAIN_PURGE_BUDGET_MS)
    : { status: SECURITY_ITEM_NOT_FOUND };
  if (read.status === SECURITY_ITEM_NOT_FOUND) {
    const fallbackLeft = deadline - now();
    if (fallbackLeft <= 0) {
      return {
        kind: 'failed',
        service,
        detail: 'timed out while reading keychain',
        unreachable: false,
        preserved: {},
      };
    }
    read = run(['find-generic-password', '-s', service, '-w'], fallbackLeft);
  }
  if (read.status === SECURITY_ITEM_NOT_FOUND) return { kind: 'absent', service };
  if (read.status !== 0) {
    // Only a keychain we could not even read is closed to the CLI as well.
    return {
      kind: 'failed', service, detail: detail(read), preserved: {},
      unreachable: !read.error && read.status === SECURITY_INTERACTION_NOT_ALLOWED,
    };
  }
  const preserved = nonAccountClaudeCredentialKeys(read.stdout ?? '');

  let count = 0;
  // One item per call; a stray duplicate (different account attribute) would
  // otherwise survive. Bounded by both the time budget and a hard iteration cap
  // so it cannot spin or stall.
  // Failures past this point carry `preserved`: the item may already be gone.
  for (;;) {
    const left = deadline - now();
    if (left <= 0) {
      return { kind: 'failed', service, detail: `timed out after ${count} deletion(s)`, unreachable: false, preserved };
    }
    const r = run(['delete-generic-password', '-s', service], left);
    if (r.status === 0) {
      count++;
      if (count < MAX_KEYCHAIN_DELETIONS) continue;
      // Exactly the cap may be the last item(s). Use a non-mutating read to
      // distinguish "all gone" (44) from "more duplicates remain" (0); a
      // further delete could remove the last item while still reporting the
      // cap failure and would mutate state during the confirmation.
      const checkLeft = deadline - now();
      if (checkLeft <= 0) {
        return { kind: 'failed', service, detail: `timed out after ${count} deletion(s)`, unreachable: false, preserved };
      }
      const check = run(['find-generic-password', '-s', service, '-w'], checkLeft);
      if (check.status === SECURITY_ITEM_NOT_FOUND) {
        return { kind: 'deleted', service, count, preserved };
      }
      if (check.status === 0) {
        return {
          kind: 'failed',
          service,
          detail: `exceeded maximum deletion limit (${MAX_KEYCHAIN_DELETIONS})`,
          unreachable: false,
          preserved,
        };
      }
      return { kind: 'failed', service, detail: detail(check), unreachable: false, preserved };
    }
    if (r.status === SECURITY_ITEM_NOT_FOUND && count) return { kind: 'deleted', service, count, preserved };
    return { kind: 'failed', service, detail: detail(r), unreachable: false, preserved };
  }
}

/** Top-level keys of a Claude credential blob other than the account login
 *  (`claudeAiOauth`), e.g. `mcpOAuth`. Unparseable → none. */
export function nonAccountClaudeCredentialKeys(raw: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) {
        if (k !== 'claudeAiOauth' && !DANGEROUS_OBJECT_KEYS.has(k)) {
          Object.defineProperty(out, k, {
            value: v,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
    }
  } catch { /* not JSON: nothing worth carrying over */ }
  return out;
}

/** Carry keychain-only top-level keys (see purgeClaudeKeychainCredential) into
 *  the source `.credentials.json`; keys present in the source win. */
export function mergePreservedClaudeCredentialKeys(raw: string, preserved: Record<string, unknown>): string {
  const safePreserved = Object.entries(preserved).filter(
    ([k]) => k !== 'claudeAiOauth' && !DANGEROUS_OBJECT_KEYS.has(k),
  );
  if (!safePreserved.length) {
    if (Object.keys(preserved).length > 0 && !parseJsonObject(raw)) {
      throw new Error('credential source JSON must be an object');
    }
    return raw;
  }
  const parsed = parseJsonObject(raw);
  if (!parsed) throw new Error('credential source JSON must be an object');
  const merged: Record<string, unknown> = {};
  for (const [k, v] of safePreserved) {
    Object.defineProperty(merged, k, {
      value: v,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  for (const [k, v] of Object.entries(parsed)) {
    if (!DANGEROUS_OBJECT_KEYS.has(k)) {
      Object.defineProperty(merged, k, {
        value: v,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return JSON.stringify(merged);
}

interface ClaudeCredentialSourceValidationOptions {
  sourceDir: string;
  claudeDataDir: string;
  workingDir: string;
  larkAppId: string;
  /** Defaults to process.env; explicit in tests so host auth cannot leak in. */
  workerEnv?: NodeJS.ProcessEnv;
  /** Defaults to Claude's real managed-settings paths. */
  managedSettingsPaths?: readonly string[];
  /** Test seam for deterministic source changes between consistency reads. */
  onSourceRead?: (stage: 'snapshot' | 'verify') => void;
}

function assertNoClaudeCredentialSourceOverrides(
  opts: ClaudeCredentialSourceValidationOptions,
): void {
  const overrides = [
    ...claudeAuthOverridesInSettingsLayers({
      userSettingsPath: join(opts.claudeDataDir, 'settings.json'),
      workingDir: opts.workingDir,
      ...(opts.managedSettingsPaths !== undefined ? { managedPaths: opts.managedSettingsPaths } : {}),
    }),
    ...claudeAuthOverrideKeys(opts.workerEnv ?? process.env).map((k) => `worker env:${k}`),
  ];
  if (overrides.length) {
    throw new Error(
      `[credentials-source] refusing to start bot ${opts.larkAppId}: auth overrides would bypass `
      + `${opts.sourceDir}: ${overrides.join(', ')}`,
    );
  }
}

export type ClaudeCredentialSourcePreflightOptions = ClaudeCredentialSourceValidationOptions;

export interface ClaudeCredentialSourcePreflightResult {
  sourceFiles: Record<string, string>;
  state: ClaudeAccountStateReconciliation;
  requiresColdStart: boolean;
}

/** Early READ-ONLY validation inside the general per-bot provisioning lock,
 * before persistent-pane teardown. Its immutable source/state plan is the only
 * validation snapshot used by final publication; no mutable source or settings
 * input is reread after the keychain purge. */
export function preflightClaudeCredentialSource(
  opts: ClaudeCredentialSourcePreflightOptions,
): ClaudeCredentialSourcePreflightResult {
  // The early spawn plan validates the credential too, but final publication
  // must not combine that older token with a newer source account (or vice
  // versa). Read BOTH source files in this lock and verify the pair with a
  // second read. A one-off change simply retries onto one consistent account;
  // continuous changes refuse BEFORE any pane/keychain/file mutation.
  for (let attempt = 0; attempt < 2; attempt++) {
    const sourceFiles = readCredentialSource(opts.sourceDir, 'claude');
    opts.onSourceRead?.('snapshot');
    const state = planClaudeAccountStateReconciliation(join(opts.claudeDataDir, '.claude.json'), opts.sourceDir);
    const verifiedFiles = readCredentialSource(opts.sourceDir, 'claude');
    opts.onSourceRead?.('verify');
    const verifiedState = planClaudeAccountStateReconciliation(join(opts.claudeDataDir, '.claude.json'), opts.sourceDir);
    const sameFiles = Object.keys(sourceFiles).length === Object.keys(verifiedFiles).length
      && Object.entries(sourceFiles).every(([name, raw]) => verifiedFiles[name] === raw);
    if (!sameFiles || state.sourceIdentity !== verifiedState.sourceIdentity) continue;
    assertNoClaudeCredentialSourceOverrides(opts);
    return { sourceFiles, state: verifiedState, requiresColdStart: state.hasPrimaryApiKey || verifiedState.hasPrimaryApiKey };
  }
  throw new Error(`credential source ${opts.sourceDir} changed repeatedly during preflight; refusing to mix source snapshots`);
}

export interface ClaudeCredentialSourceColdProvisionOptions {
  /** Final predicted outcome; backends must reject any late outcome flip. */
  willReattachPersistent: boolean;
  sourceDir: string;
  /** Immutable source snapshot read and validated by the early spawn plan. */
  sourceFiles: Record<string, string>;
  /** Immutable source identity + latest-target commit prepared by preflight. */
  state: ClaudeAccountStateReconciliation;
  claudeDataDir: string;
  /** Same per-bot lock used by the earlier general BOT_HOME provisioning. */
  provisionLock: string;
  sandboxRequested: boolean;
  larkAppId: string;
  perBotEnv?: Record<string, string>;
  envUnset?: readonly string[];
  stripRefreshTokenInCopy?: boolean;
  log: (message: string) => void;
  /** Test seam around the real `security` invocation; production leaves it unset. */
  keychain?: { platform?: NodeJS.Platform; run?: SecurityRun; now?: () => number };
}

/** Final credential publication immediately before backend.spawn, using the
 * immutable preflight plan. Warm returns before taking the lock, calling
 * `security` or touching credential files. Cold never rereads mutable source
 * or settings input; after a successful purge it merges the preflight source
 * identity into the LATEST per-bot state so sibling updates survive. */
export function provisionClaudeCredentialSourceForColdSpawn(
  opts: ClaudeCredentialSourceColdProvisionOptions,
): void {
  if (opts.willReattachPersistent) return;
  mkdirSync(dirname(opts.provisionLock), { recursive: true, mode: 0o700 });
  withFileLockSync(opts.provisionLock, () => {
    // Verify the per-bot state directory still has the identity captured at
    // preflight BEFORE any keychain purge or credential file publication: a
    // swapped real directory must not receive the copied credentials.
    opts.state.verifyStateDir();
    const allowedFiles = new Set(CREDENTIAL_SOURCE_LAYOUTS.claude.files);
    const claudeDirResolved = resolve(opts.claudeDataDir);
    const sourceEntries = Object.entries(opts.sourceFiles);
    for (const [name] of sourceEntries) {
      assertSafeSinglePathSegment(name, 'credential source file name');
      if (!allowedFiles.has(name) || dirname(resolve(claudeDirResolved, name)) !== claudeDirResolved) {
        throw new Error(
          `[credentials-source] refusing to write unexpected credential file "${name}" outside allowed layout`,
        );
      }
    }
    let keychainPreserved: Record<string, unknown> = {};
    let keychainRefusal: string | undefined;
    if (!opts.sandboxRequested) {
      // Key = the exact unsandboxed CLAUDE_CONFIG_DIR passed to the child.
      // Non-account state is kept from the current file and the keychain item.
      let current = '';
      const currentPath = join(opts.claudeDataDir, '.credentials.json');
      let claudeDirExists = false;
      try {
        assertRealDirectory(opts.claudeDataDir, 'read credentials');
        claudeDirExists = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
      if (claudeDirExists) {
        try {
          current = readRegularFileNoFollow(currentPath, MAX_CREDENTIAL_FILE_BYTES);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw new Error(`existing per-bot credential ${currentPath} is unreadable: ${(e as Error).message}`);
          }
        }
      }
      const childUser = typeof opts.perBotEnv?.USER === 'string'
        ? opts.perBotEnv.USER
        : opts.envUnset?.includes('USER') ? (() => { try { return userInfo().username; } catch { return undefined; } })() : undefined;
      const purge = purgeClaudeKeychainCredential(opts.claudeDataDir, { ...opts.keychain, account: childUser });
      keychainPreserved = {
        ...nonAccountClaudeCredentialKeys(current),
        ...(purge.kind === 'deleted' || purge.kind === 'failed' ? purge.preserved : {}),
      };
      if (purge.kind === 'deleted') {
        opts.log(`[credentials-source] removed ${purge.count} stale keychain login(s) "${purge.service}"`);
      } else if (purge.kind === 'failed') {
        if (!purge.unreachable) {
          keychainRefusal = `[credentials-source] refusing to start bot ${opts.larkAppId}: could not remove keychain login `
            + `"${purge.service}" that would shadow ${opts.sourceDir}: ${purge.detail}`;
        } else {
          opts.log(`[credentials-source] WARN keychain unavailable, left "${purge.service}" as is: ${purge.detail}`);
        }
      }
    }
    for (const [name, raw] of sourceEntries) {
      const merged = name === '.credentials.json' ? mergePreservedClaudeCredentialKeys(raw, keychainPreserved) : raw;
      const body = opts.stripRefreshTokenInCopy && name === '.credentials.json' ? stripRefreshToken(merged) : merged;
      // Pin the preflight directory identity so a swap during the keychain
      // purge cannot make the atomic write re-baseline onto the replacement dir.
      writeFileAtomic0600(join(opts.claudeDataDir, name), `${body}\n`, {
        expectedDirIdentity: opts.state.dirIdentity,
      });
    }
    // Deliberately after the credential write: fields read from a partly
    // deleted item survive a purge refusal. State is NOT reconciled on this
    // path, so a surviving old keychain never coexists with a newly published
    // source oauthAccount as well as the copied credential file.
    if (keychainRefusal) throw new Error(keychainRefusal);
    // Merge into the latest target without rereading the mutable source. Valid
    // sibling updates survive; source credentials and oauthAccount stay on one
    // immutable preflight snapshot, and no new refusal is introduced here.
    opts.state.commit();
    opts.log(`[credentials-source] copied ${Object.keys(opts.sourceFiles).join(', ')} from ${opts.sourceDir}`);
  });
}

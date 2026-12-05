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
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync,
  writeFileSync,
} from 'node:fs';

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
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let expanded = trimmed;
  if (trimmed === '~') expanded = home;
  else if (trimmed.startsWith('~/')) expanded = join(home, trimmed.slice(2));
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
  try { raw = readFileSync(settingsPath, 'utf-8'); } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? [] : ['<unreadable>'];
  }
  let settings: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return ['<unreadable>'];
    settings = parsed as Record<string, unknown>;
  } catch { return ['<unreadable>']; }
  const out: string[] = [];
  if (typeof settings.apiKeyHelper === 'string' && settings.apiKeyHelper) out.push('apiKeyHelper');
  const env = settings.env;
  if (env && typeof env === 'object' && !Array.isArray(env)) out.push(...claudeAuthOverrideKeys(env as Record<string, unknown>));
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
  const out: Record<string, string> = {};
  for (const name of layout.files) {
    const path = join(sourceDir, layout.subdir, name);
    let raw: string;
    try {
      raw = readRegularFileNoFollow(path).trim();
    } catch (e) {
      throw new Error(`credential source ${path} is unreadable: ${(e as Error).message}`);
    }
    if (!raw) throw new Error(`credential source ${path} is empty`);
    if (family === 'claude' && name === '.credentials.json') assertClaudeOauthCredential(raw, path);
    out[name] = raw;
  }
  return out;
}

/** O_NOFOLLOW + fstat on the SAME descriptor: a leaf symlink is refused and
 *  the bytes returned are exactly the bytes validated (no stat→read window). */
function readRegularFileNoFollow(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error('not a regular file');
    return readFileSync(fd, 'utf-8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Align the per-bot Claude state file (`<data root>/.claude.json`) with the
 * source account. It is seeded ONCE from the global `~/.claude.json`, so a bot
 * that ran before being pointed at account B still carries the shared
 * account's `oauthAccount` (what `/status` shows) and possibly a
 * `primaryApiKey` (an API-key login Claude would authenticate with).
 *
 *  - `<sourceDir>/claude/.claude.json` present → its `oauthAccount` replaces
 *    ours (removed when it has none); it must be a readable regular JSON
 *    object file, else throw.
 *  - absent → `oauthAccount` is removed so Claude re-derives it from the
 *    copied token.
 *  - `primaryApiKey` is always removed.
 * Everything else (projects/trust, mcpServers, UI flags) is kept. Written
 * atomically 0600. Throws on any failure (caller fails the spawn closed).
 */
export function reconcileClaudeAccountState(statePath: string, sourceDir: string): void {
  const layout = CREDENTIAL_SOURCE_LAYOUTS.claude;
  const srcPath = join(sourceDir, layout.subdir, '.claude.json');
  let srcAccount: unknown;
  let srcRaw: string | undefined;
  try {
    srcRaw = readRegularFileNoFollow(srcPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`credential source ${srcPath} is unreadable: ${(e as Error).message}`);
    }
  }
  if (srcRaw !== undefined) {
    const parsed = parseJsonObject(srcRaw);
    if (!parsed) throw new Error(`credential source ${srcPath} is not a JSON object`);
    srcAccount = parsed.oauthAccount;
  }
  let data: Record<string, unknown> = {};
  try {
    const parsed = parseJsonObject(readRegularFileNoFollow(statePath));
    if (!parsed) throw new Error('not a JSON object');
    data = parsed;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`per-bot Claude state ${statePath} is unreadable: ${(e as Error).message}`);
    }
  }
  if (srcAccount !== undefined && srcAccount !== null) data.oauthAccount = srcAccount;
  else delete data.oauthAccount;
  delete data.primaryApiKey;
  writeFileAtomic0600(statePath, `${JSON.stringify(data, null, 2)}\n`);
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** `primaryApiKey` in a Claude state file (an API-key login). */
export function claudeStateAuthOverrides(statePath: string): string[] {
  let raw: string;
  try { raw = readFileSync(statePath, 'utf-8'); } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? [] : ['<unreadable>'];
  }
  const data = parseJsonObject(raw);
  if (!data) return ['<unreadable>'];
  return typeof data.primaryApiKey === 'string' && data.primaryApiKey ? ['primaryApiKey'] : [];
}

function assertClaudeOauthCredential(raw: string, path: string): void {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch {
    throw new Error(`credential source ${path} is not valid JSON`);
  }
  const oauth = (parsed as { claudeAiOauth?: { accessToken?: unknown } } | null)?.claudeAiOauth;
  if (!oauth || typeof oauth.accessToken !== 'string' || !oauth.accessToken) {
    throw new Error(`credential source ${path} has no claudeAiOauth.accessToken`);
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
  return join(dataDir, 'credentials-source', `${sessionId}.json`);
}

/** The recorded source dir, or null when absent (shared login). A present but
 *  unreadable/garbage record yields a value no configuration can match, so it
 *  forces a cold spawn rather than a reattach. */
export function readCredentialSourceStamp(dataDir: string, sessionId: string): string | null {
  const path = credentialSourceStampPath(dataDir, sessionId);
  let raw: string;
  try { raw = readFileSync(path, 'utf-8'); } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : UNREADABLE_STAMP;
  }
  try {
    const parsed = JSON.parse(raw) as { sourceDir?: unknown };
    return typeof parsed?.sourceDir === 'string' && parsed.sourceDir ? parsed.sourceDir : UNREADABLE_STAMP;
  } catch {
    return UNREADABLE_STAMP;
  }
}
const UNREADABLE_STAMP = '\u0000unreadable';

/** Record the source a cold-spawned generation launched with; clears the
 *  record for a shared-login launch. Throws on failure so a later reattach can
 *  never trust a stale record. */
export function writeCredentialSourceStamp(dataDir: string, sessionId: string, sourceDir: string | undefined): void {
  const path = credentialSourceStampPath(dataDir, sessionId);
  if (!sourceDir) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileAtomic0600(path, `${JSON.stringify({ sourceDir })}\n`);
}

/** Write `body` to `path` via a fresh 0600 temp file + rename: never follows
 *  an existing leaf symlink and always leaves a private regular file. */
export function writeFileAtomic0600(path: string, body: string): void {
  const parent = dirname(path);
  assertRealDirectory(parent);
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  // O_EXCL creation with 0600 (umask can only narrow it): always private.
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      writeFileSync(fd, body); // loops until the whole buffer is written
    } finally {
      closeSync(fd);
    }
    // Re-check right before publishing: the parent must still be the same
    // real directory (not swapped for a symlink since the first check).
    assertRealDirectory(parent);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Throw unless `dir` itself is a real directory, not a symlink. The per-bot
 *  data root (`<BOT_HOME>/claude`) is sandbox-writable, so a CLI could swap it
 *  for a symlink to redirect this host-side write; BOT_HOME's own parent is
 *  not writable from the sandbox, so the leaf is the component to pin. (Host
 *  ancestors such as a symlinked $HOME are trusted and intentionally allowed.) */
function assertRealDirectory(dir: string): void {
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`refusing to write credentials: ${dir} is not a real directory`);
  }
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
const SECURITY_ITEM_NOT_FOUND = 44;
/** `security` exit status when the keychain cannot be opened in this context
 *  (no GUI login session, e.g. a daemon started over ssh). */
const SECURITY_INTERACTION_NOT_ALLOWED = 36;
/** Whole purge budget: it runs under the per-bot provisioning lock, whose
 *  waiters give up after 5 s (utils/file-lock.ts). */
const KEYCHAIN_PURGE_BUDGET_MS = 3_000;

type SecurityRun = (args: string[], timeoutMs: number) => {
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
export function purgeClaudeKeychainCredential(
  configDir: string,
  opts: { platform?: NodeJS.Platform; run?: SecurityRun; now?: () => number; account?: string } = {},
): ClaudeKeychainPurgeResult {
  if ((opts.platform ?? process.platform) !== 'darwin') return { kind: 'skipped' };
  const service = claudeKeychainServiceName(configDir);
  const now = opts.now ?? Date.now;
  const run: SecurityRun = opts.run ?? ((args, timeout) => {
    const r = spawnSync('security', args, { encoding: 'utf-8', timeout });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, error: r.error };
  });
  const deadline = now() + KEYCHAIN_PURGE_BUDGET_MS;
  const detail = (r: ReturnType<SecurityRun>) =>
    r.error?.message ?? (`exit ${r.status}${r.stderr?.trim() ? `: ${r.stderr.trim()}` : ''}`);

  // Claude reads the item filed under `$USER || os username` of ITS env (pass
  // the child's USER as `account`); prefer that one when duplicates exist,
  // else take the first match for the service.
  // An explicit (even empty) account is the child's USER and replaces ours.
  let account: string | undefined = (opts.account !== undefined ? opts.account : process.env.USER) || undefined;
  if (!account) { try { account = userInfo().username; } catch { /* no passwd entry */ } }
  let read = account
    ? run(['find-generic-password', '-a', account, '-s', service, '-w'], KEYCHAIN_PURGE_BUDGET_MS)
    : { status: SECURITY_ITEM_NOT_FOUND };
  if (read.status === SECURITY_ITEM_NOT_FOUND) {
    read = run(['find-generic-password', '-s', service, '-w'], Math.max(1, deadline - now()));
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
  // otherwise survive. Bounded by the time budget so it cannot spin or stall.
  // Failures past this point carry `preserved`: the item may already be gone.
  for (;;) {
    const left = deadline - now();
    if (left <= 0) {
      return { kind: 'failed', service, detail: `timed out after ${count} deletion(s)`, unreachable: false, preserved };
    }
    const r = run(['delete-generic-password', '-s', service], left);
    if (r.status === 0) { count++; continue; }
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
      for (const [k, v] of Object.entries(parsed)) if (k !== 'claudeAiOauth') out[k] = v;
    }
  } catch { /* not JSON: nothing worth carrying over */ }
  return out;
}

/** Carry keychain-only top-level keys (see purgeClaudeKeychainCredential) into
 *  the source `.credentials.json`; keys present in the source win. */
export function mergePreservedClaudeCredentialKeys(raw: string, preserved: Record<string, unknown>): string {
  if (!Object.keys(preserved).length) return raw;
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  return JSON.stringify({ ...preserved, ...parsed });
}

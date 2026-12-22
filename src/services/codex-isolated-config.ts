/**
 * Per-bot Codex `config.toml` / `AGENTS.md` / `AGENTS.override.md` under an isolated CODEX_HOME.
 *
 * The worker seeds `<BOT_HOME>/codex/config.toml` from the host
 * `~/.codex/config.toml` ONCE (the per-bot copy may carry customizations
 * afterwards), so later host edits never reach the bot. Both instruction files
 * are seeded at the same first provisioning. The Dashboard shows the path and offers an
 * explicit "re-sync from host" that backs the current copies up first. Changes only
 * matter for NEW sessions: a running Codex already read them.
 */
import { closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse, stringify } from 'smol-toml';
import { botHomePath, shouldRedirectCliData } from '../adapters/cli/read-isolation.js';
import { botConfigSandboxMode } from '../adapters/cli/sandbox-mode.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { provisionCodexAuth, secureCodexHome, type CodexAuthSyncMode } from './codex-auth-sync.js';

export const CODEX_CONFIG_FILE = 'config.toml';
export const CODEX_AGENTS_FILE = 'AGENTS.md';
export const CODEX_AGENTS_OVERRIDE_FILE = 'AGENTS.override.md';

/**
 * Top-level `config.toml` keys that hold the host operator's personal
 * extensions or workspace state and must not be copied into an `oncall`
 * sandboxed bot's isolated `CODEX_HOME`:
 *   - `mcp_servers`: host personal MCP servers (the bot's own
 *     `[mcp_servers.botmux]` gateway entry is installed on cold spawn by
 *     `ensureGatewayEntry` when enabled for that bot).
 *   - `plugins` / `marketplaces`: host personal Codex plugins and local
 *     marketplace paths.
 *   - `hooks`: host personal hook state/definitions referencing host paths.
 *   - `projects`: host personal repo trust paths.
 *   - `skills`: host personal `[[skills.config]]` paths.
 */
export const ONCALL_STRIPPED_HOST_CODEX_CONFIG_KEYS = [
  'mcp_servers',
  'plugins',
  'marketplaces',
  'hooks',
  'projects',
  'skills',
] as const;

export type SanitizeCodexConfigResult =
  | { ok: true; body: Buffer; strippedKeys: string[] }
  | { ok: false; error: 'host_config_invalid_toml' };

export function sanitizeHostCodexConfigForOncall(raw: Buffer): SanitizeCodexConfigResult {
  let parsed: unknown;
  try {
    parsed = parse(raw.toString('utf8'));
  } catch {
    return { ok: false, error: 'host_config_invalid_toml' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'host_config_invalid_toml' };
  }
  const table: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
  const strippedKeys: string[] = [];
  for (const key of ONCALL_STRIPPED_HOST_CODEX_CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(table, key)) {
      delete table[key];
      strippedKeys.push(key);
    }
  }
  if (strippedKeys.length === 0) {
    return { ok: true, body: raw, strippedKeys };
  }
  const serialized = stringify(table);
  const text = serialized === '' || serialized.endsWith('\n') ? serialized : `${serialized}\n`;
  return { ok: true, body: Buffer.from(text, 'utf8'), strippedKeys };
}

/** The host Codex config every isolated bot is seeded from. */
export function hostCodexConfigPath(home: string = homedir()): string {
  return join(home, '.codex', CODEX_CONFIG_FILE);
}

/** The host Codex global instructions an isolated bot is seeded from. */
export function hostCodexAgentsPath(home: string = homedir(), file: string = CODEX_AGENTS_FILE): string {
  return join(home, '.codex', file);
}

/** `<dirname(SESSION_DATA_DIR)>/bots/<appId>` — the worker's BOT_HOME derivation. */
export function botHomeForSessionDataDir(sessionDataDir: string, appId: string): string {
  return botHomePath(dirname(sessionDataDir), appId);
}

/** The per-bot copy the worker seeds and isolated Codex reads (CODEX_HOME=<BOT_HOME>/codex). */
export function isolatedCodexConfigPath(sessionDataDir: string, appId: string): string {
  return join(botHomeForSessionDataDir(sessionDataDir, appId), 'codex', CODEX_CONFIG_FILE);
}

/** The per-bot AGENTS.md isolated Codex reads as its global instructions. */
export function isolatedCodexAgentsPath(sessionDataDir: string, appId: string, file: string = CODEX_AGENTS_FILE): string {
  return join(botHomeForSessionDataDir(sessionDataDir, appId), 'codex', file);
}

/**
 * Provision a bot's isolated CODEX_HOME for a cold spawn: auth per policy, then
 * seed from the host `~/.codex`. config.toml is copied only while the bot has
 * none. Both instruction files are copied at the same first provisioning only
 * (this call created the codex dir, or seeded its config.toml) and never over an existing
 * entry, so a bot provisioned before AGENTS.md seeding existed keeps exactly
 * what it had; the Dashboard re-sync is the explicit way to pull it later.
 */
export function seedIsolatedCodexHome(opts: {
  botHome: string;
  mode?: CodexAuthSyncMode;
  log(message: string): void;
  hostHome?: string;
  /** Strip host personal MCP/plugin/hook/project/skill sections (oncall sandbox). */
  stripHostExtensions?: boolean;
}): string {
  const firstProvision = !existsSync(join(opts.botHome, 'codex'));
  const codexHome = provisionCodexAuth({
    botHome: opts.botHome,
    mode: opts.mode,
    log: opts.log,
    ...(opts.hostHome ? { globalCodexHome: join(opts.hostHome, '.codex') } : {}),
  });
  const cfgDst = join(codexHome, CODEX_CONFIG_FILE);
  const cfgSrc = hostCodexConfigPath(opts.hostHome);
  let targetAbsent = false;
  try {
    lstatSync(cfgDst);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') targetAbsent = true;
    else throw error;
  }
  let seedConfig = false;
  if (targetAbsent) {
    const hostConfig = readHostFile(cfgSrc);
    if (hostConfig === 'not_file') {
      opts.log(`[codex-config] WARN host ${cfgSrc} is not a regular file; config.toml not seeded`);
    } else if (Buffer.isBuffer(hostConfig)) {
      if (opts.stripHostExtensions) {
        const sanitized = sanitizeHostCodexConfigForOncall(hostConfig);
        if (!sanitized.ok) {
          opts.log(`[codex-config] WARN host ${cfgSrc} is invalid TOML; config.toml not seeded for oncall isolation`);
        } else {
          atomicWriteFileSync(cfgDst, sanitized.body, { mode: 0o600, followTargetSymlink: false });
          seedConfig = true;
        }
      } else {
        atomicWriteFileSync(cfgDst, hostConfig, { mode: 0o600, followTargetSymlink: false });
        seedConfig = true;
      }
    }
  }
  if (firstProvision || seedConfig) {
    // Codex loads AGENTS.override.md before AGENTS.md and uses the first
    // non-empty file exclusively. If this home already has ANY instruction
    // entry (a custom AGENTS.md, an override, or a symlink/FIFO), auto-adding
    // the missing file could silently change which instructions win — e.g. a
    // late config seed for an old bot that already has a custom AGENTS.md
    // would seed an override that shadows it. Treat the existing group as a
    // customization barrier: auto-seed only when neither file exists; adding
    // or refreshing instructions for an established bot goes through the
    // explicit Dashboard re-sync. lstat keeps dangling symlinks/FIFOs as bars.
    const instructionEntryPresent = [CODEX_AGENTS_FILE, CODEX_AGENTS_OVERRIDE_FILE].some((file) => {
      try {
        lstatSync(join(codexHome, file));
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ENOENT';
      }
    });
    if (!instructionEntryPresent) {
      const baseTarget = join(codexHome, CODEX_AGENTS_FILE);
      // Publish the lower-precedence base first and remember the exact bytes WE
      // published. The override is higher precedence (Codex returns the first
      // non-empty override and never falls back), so it may only be
      // auto-published while the base is still that exact host snapshot: a
      // foreign/custom base, or one the operator edited/replaced while the
      // override was staging, is a barrier that wins.
      const baseOutcome = seedIsolatedCodexAgents(
        codexHome, hostCodexAgentsPath(opts.hostHome, CODEX_AGENTS_FILE), CODEX_AGENTS_FILE, opts.log,
      );
      const baseOwnedBySeed = baseOutcome.status === 'seeded';
      const baseSnapshot = baseOutcome.snapshot;
      seedIsolatedCodexAgents(
        codexHome, hostCodexAgentsPath(opts.hostHome, CODEX_AGENTS_OVERRIDE_FILE), CODEX_AGENTS_OVERRIDE_FILE, opts.log,
        {
          // Re-check after staging (the long write window) and immediately
          // before the atomic link. A byte comparison (not just existence/inode)
          // catches in-place edits; no-follow + nonblocking read catches
          // symlink/FIFO replacement. Check and link are synchronous
          // back-to-back, so no in-process interleaving remains.
          blockedAfterStage: () => {
            const current = readRegularFileNoFollow(baseTarget);
            if (current === null) return false; // base vanished: nothing to shadow
            if (current === 'not_regular') return true; // replaced by symlink/FIFO/dir
            if (baseOwnedBySeed && baseSnapshot) return !current.equals(baseSnapshot);
            return true; // base we did not publish: foreign/custom content
          },
        },
      );
    }
  }
  return codexHome;
}

type SeedInstructionStatus =
  | 'seeded' | 'present' | 'host_absent' | 'host_not_file' | 'host_unreadable' | 'blocked';

interface SeedInstructionOutcome {
  status: SeedInstructionStatus;
  /** Exact host bytes published when status is 'seeded'. */
  snapshot?: Buffer;
}

interface SeedPublishGuard {
  /** Re-evaluated once the staged file is complete, immediately before link. */
  blockedAfterStage?: () => boolean;
}

function seedIsolatedCodexAgents(
  codexHome: string,
  hostPath: string,
  file: string,
  log: (message: string) => void,
  guard: SeedPublishGuard = {},
): SeedInstructionOutcome {
  // Non-blocking open + regular-file check: a host FIFO (e.g. a miscreated
  // AGENTS.override.md) must not block the synchronous cold-start provisioning
  // on a reader that never arrives. Mirrors the re-sync reader.
  const host = withHostAgentsFile(hostPath, fd => readFileSync(fd));
  if (host === null) return { status: 'host_absent' };
  if (host === 'host_agents_not_file') {
    log(`[codex-config] WARN host ${hostPath} is not a regular file; ${file} not seeded`);
    return { status: 'host_not_file' };
  }
  if (host === 'host_agents_unreadable') {
    log(`[codex-config] WARN host ${hostPath} is unreadable; ${file} not seeded`);
    return { status: 'host_unreadable' };
  }
  const target = join(codexHome, file);
  try {
    lstatSync(target);
    return { status: 'present' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  // Publish a complete file only if still absent: a concurrent re-sync or
  // operator edit must win over this first-provisioning snapshot.
  const staged = join(codexHome, `.${file}.${randomUUID()}.seed`);
  try {
    atomicWriteFileSync(staged, host, { mode: 0o600, followTargetSymlink: false });
    if (guard.blockedAfterStage?.()) {
      log(`[codex-config] skip ${file} seed: a customization barrier appeared during publish`);
      return { status: 'blocked' };
    }
    try {
      linkSync(staged, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { status: 'present' };
      throw error;
    }
  } finally {
    try { unlinkSync(staged); } catch { /* best-effort staging cleanup */ }
  }
  log(`[codex-config] seeded ${target} from ${hostPath}`);
  return { status: 'seeded', snapshot: host };
}

/** The host file is the operator's own (often a dotfiles symlink): following it is fine. */
function readHostFile(path: string): Buffer | null | 'not_file' {
  try {
    return readFileSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'EISDIR') return 'not_file';
    throw error;
  }
}

type HostAgentsError = 'host_agents_not_file' | 'host_agents_unreadable';

/** Follow the operator's dotfile symlink, and inspect the very file we open.
 * The metadata request passes a callback that never reads its contents. */
function withHostAgentsFile<T>(path: string, read: (fd: number) => T): T | null | HostAgentsError {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    return fstatSync(fd).isFile() ? read(fd) : 'host_agents_not_file';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EISDIR') return 'host_agents_not_file';
    if (code === 'ENOENT') {
      // A missing optional file permits a config-only sync; a broken dotfile
      // link represents instructions the operator expected us to be able to read.
      try { if (!lstatSync(path, { throwIfNoEntry: false })) return null; }
      catch { /* source is unreadable */ }
    }
    return 'host_agents_unreadable';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function hasReadableHostCodexAgents(path: string): boolean {
  return withHostAgentsFile(path, () => true) === true;
}

/**
 * Whether a NEW session of this bot runs a LOCAL Codex that reads the per-bot
 * CODEX_HOME (`<BOT_HOME>/codex/config.toml`) — the file the Dashboard path and
 * "re-sync" button act on. The answer must match the worker's
 * `willRedirectCliData` for codex, or the UI shows a path nothing reads and
 * reports a false "synced":
 *
 *   - codex only; custom local launchers (e.g. `codex-w`) are allowed under
 *     `sandbox: oncall` (where the OS sandbox denies host `~/.codex` fail-closed),
 *     while managed gateways (`aiden`/`ttadk`/`cjadk`/`tmates`) and unsandboxed
 *     wrappers stay non-redirected;
 *   - codex is a LOCAL CLI. `resolvePairedSpawnBackendType` (run before every
 *     spawn, worker-pool.ts) maps a local CLI whose configured backend is a
 *     REMOTE id (riff / mojo / remote-runner) back onto the daemon default (or
 *     pty), so such a bot still runs a local Codex and the BOT_HOME redirect
 *     still happens. The configured `backendType` therefore does NOT change the
 *     answer and is deliberately not an input here;
 *   - the mere PRESENCE of a `codexInstancePool` (normalized object, including
 *     `enabled: false`) routes every new non-external session to an instance
 *     binding (`source: 'default'` / `'pool'`); the worker's `legacyHomePolicy`
 *     is then false and each instance owns its own CODEX_HOME, so the BOT_HOME
 *     copy is never read. `enabled: false` only stops RANDOM selection, not the
 *     default-instance binding. External/adopt sessions spawn no CLI, so hiding
 *     the section when a pool exists is the safe direction (no false success);
 *   - oncall (or legacy readIsolation) / `codexAuthSync: isolated`; never under
 *     scratch (it reads the native ~/.codex).
 *
 * The machine-wide BOTMUX_SANDBOX override is not part of bot config and is not
 * modelled here (consistent with the rest of the Dashboard sandbox display).
 */
export function botUsesIsolatedCodexHome(cfg: {
  cliId?: string;
  sandbox?: unknown;
  readIsolation?: boolean;
  codexAuthSync?: string;
  wrapperCli?: string;
  /** Normalized codex instance pool; ANY present pool (even enabled:false) wins. */
  codexInstancePool?: unknown;
}): boolean {
  if (cfg.cliId !== 'codex') return false;
  if (cfg.codexInstancePool) return false;
  let mode;
  try { mode = botConfigSandboxMode(cfg); } catch { return false; }
  if (mode === 'scratch') return false;
  return shouldRedirectCliData({
    cliId: cfg.cliId,
    sandboxRequested: mode === 'oncall',
    forcePerBotHome: cfg.codexAuthSync === 'isolated',
    supportsReadIsolation: true,
    wrapperCli: cfg.wrapperCli,
    sessionDataDir: 'configured',
  });
}

export type CodexConfigResyncResult =
  | {
    ok: true;
    path: string;
    backupPath: string | null;
    /** Per-bot AGENTS.md replaced from the host; null when the host has none (the bot's copy is left alone). */
    agentsPath: string | null;
    agentsBackupPath: string | null;
    agentsOverridePath: string | null;
    agentsOverrideBackupPath: string | null;
  }
  | { ok: false; error: 'host_config_missing' | 'host_config_not_file' | 'host_config_invalid_toml' | 'target_not_regular_file' | HostAgentsError }
  | { ok: false; error: 'host_agents_changed'; hostAgentsExists: boolean; hostAgentsOverrideExists: boolean }
  | {
    ok: false;
    error: 'agents_resync_unconfirmed';
    backupPath: string | null;
    message: string;
    /** Instruction file whose replacement did not finish, when known. */
    failedFile?: 'AGENTS.md' | 'AGENTS.override.md' | null;
    /** Earlier instruction files that did complete, with their backups. */
    agentsPath?: string | null;
    agentsBackupPath?: string | null;
    agentsOverridePath?: string | null;
    agentsOverrideBackupPath?: string | null;
  };

/** Read a regular file without following a leaf symlink; null when absent.
 * O_NONBLOCK keeps a FIFO target from blocking the open: the subsequent
 * fstat rejects non-regular files and the caller reports target_not_regular. */
function readRegularFileNoFollow(path: string): Buffer | null | 'not_regular' {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP' || code === 'EISDIR') return 'not_regular';
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) return 'not_regular';
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** `config.toml.bak-<UTC timestamp>`, filesystem-safe (no `:`). */
export function codexConfigBackupName(now: Date, file: string = CODEX_CONFIG_FILE): string {
  return `${file}.bak-${now.toISOString().replace(/[:.]/g, '-')}`;
}

/**
 * Replace the bot's isolated config.toml and each instruction file present on
 * the host, keeping AGENTS.override.md separate for Codex's native precedence.
 * Each existing per-bot file is backed up to
 * `<name>.bak-<timestamp>` first; every file lands 0600. The bot home is
 * bot-writable, so the codex dir is resolved through {@link secureCodexHome}
 * (rejects planted symlinks), leaves are never followed, and all targets are
 * checked before anything is written.
 */
export function resyncIsolatedCodexConfig(opts: {
  botHome: string;
  hostConfigPath?: string;
  hostAgentsPath?: string;
  hostAgentsOverridePath?: string;
  expectedHostAgents?: boolean;
  expectedHostAgentsOverride?: boolean;
  now?: Date;
  /** Strip host personal MCP/plugin/hook/project/skill sections (oncall sandbox). */
  stripHostExtensions?: boolean;
}): CodexConfigResyncResult {
  const host = readHostFile(opts.hostConfigPath ?? hostCodexConfigPath());
  if (host === null) return { ok: false, error: 'host_config_missing' };
  if (host === 'not_file') return { ok: false, error: 'host_config_not_file' };
  let configBody = host;
  if (opts.stripHostExtensions) {
    const sanitized = sanitizeHostCodexConfigForOncall(host);
    if (!sanitized.ok) return { ok: false, error: sanitized.error };
    configBody = sanitized.body;
  }
  const hostAgents = withHostAgentsFile(opts.hostAgentsPath ?? hostCodexAgentsPath(), fd => readFileSync(fd));
  if (typeof hostAgents === 'string') return { ok: false, error: hostAgents };
  if (opts.expectedHostAgents !== undefined && opts.expectedHostAgents !== (hostAgents !== null)) {
    return { ok: false, error: 'host_agents_changed', hostAgentsExists: hostAgents !== null, hostAgentsOverrideExists: false };
  }
  // AGENTS.override.md is a newly added sync target. A request that omits
  // expectedHostAgentsOverride comes from a legacy Dashboard whose confirmation
  // never listed the override file: keep the old behavior and do not read or
  // write it. An explicit boolean (including false) keeps the existence-change
  // guard, so `false` is never collapsed with "field absent".
  const overrideConfirmed = opts.expectedHostAgentsOverride !== undefined;
  let hostOverride: Buffer | null = null;
  if (overrideConfirmed) {
    const override = withHostAgentsFile(opts.hostAgentsOverridePath ?? hostCodexAgentsPath(undefined, CODEX_AGENTS_OVERRIDE_FILE), fd => readFileSync(fd));
    if (typeof override === 'string') return { ok: false, error: override };
    hostOverride = override;
    if (opts.expectedHostAgentsOverride !== (hostOverride !== null)) {
      return { ok: false, error: 'host_agents_changed', hostAgentsExists: hostAgents !== null, hostAgentsOverrideExists: hostOverride !== null };
    }
  }
  const codexHome = secureCodexHome(opts.botHome);
  const target = join(codexHome, CODEX_CONFIG_FILE);
  const current = readRegularFileNoFollow(target);
  if (current === 'not_regular') return { ok: false, error: 'target_not_regular_file' };
  const agentsTarget = join(codexHome, CODEX_AGENTS_FILE);
  const agentsCurrent = Buffer.isBuffer(hostAgents) ? readRegularFileNoFollow(agentsTarget) : null;
  if (agentsCurrent === 'not_regular') return { ok: false, error: 'target_not_regular_file' };
  const overrideTarget = join(codexHome, CODEX_AGENTS_OVERRIDE_FILE);
  const overrideCurrent = Buffer.isBuffer(hostOverride) ? readRegularFileNoFollow(overrideTarget) : null;
  if (overrideCurrent === 'not_regular') return { ok: false, error: 'target_not_regular_file' };
  const now = opts.now ?? new Date();
  const replace = (path: string, file: string, body: Buffer, existing: Buffer | null): string | null => {
    let backupPath: string | null = null;
    if (existing !== null) {
      backupPath = join(codexHome, codexConfigBackupName(now, file));
      atomicWriteFileSync(backupPath, existing, { mode: 0o600, followTargetSymlink: false });
    }
    atomicWriteFileSync(path, body, { mode: 0o600, followTargetSymlink: false });
    return backupPath;
  };
  const backupPath = replace(target, CODEX_CONFIG_FILE, configBody, current);
  // Track each instruction file's outcome so a failure on a later file still
  // reports the earlier files that already synced and their backup locations.
  let agentsBackupPath: string | null = null;
  let agentsSynced = false;
  let agentsOverrideBackupPath: string | null = null;
  let agentsOverrideSynced = false;
  let failedFile: 'AGENTS.md' | 'AGENTS.override.md' | null = null;
  try {
    if (Buffer.isBuffer(hostAgents)) {
      failedFile = CODEX_AGENTS_FILE;
      agentsBackupPath = replace(agentsTarget, CODEX_AGENTS_FILE, hostAgents, agentsCurrent);
      agentsSynced = true;
    }
    if (Buffer.isBuffer(hostOverride)) {
      failedFile = CODEX_AGENTS_OVERRIDE_FILE;
      agentsOverrideBackupPath = replace(overrideTarget, CODEX_AGENTS_OVERRIDE_FILE, hostOverride, overrideCurrent);
      agentsOverrideSynced = true;
    }
    return {
      ok: true, path: target, backupPath,
      agentsPath: Buffer.isBuffer(hostAgents) ? agentsTarget : null, agentsBackupPath,
      agentsOverridePath: Buffer.isBuffer(hostOverride) ? overrideTarget : null, agentsOverrideBackupPath,
    };
  } catch (error) {
    return {
      ok: false, error: 'agents_resync_unconfirmed', backupPath,
      message: error instanceof Error ? error.message : String(error),
      failedFile,
      agentsPath: agentsSynced ? agentsTarget : null,
      agentsBackupPath: agentsSynced ? agentsBackupPath : null,
      agentsOverridePath: agentsOverrideSynced ? overrideTarget : null,
      agentsOverrideBackupPath: agentsOverrideSynced ? agentsOverrideBackupPath : null,
    };
  }
}

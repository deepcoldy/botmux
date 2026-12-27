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
import { closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, openSync, readSync, unlinkSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { parse, stringify } from 'smol-toml';
import { botHomePath, shouldRedirectCliData } from '../adapters/cli/read-isolation.js';
import { botConfigSandboxMode } from '../adapters/cli/sandbox-mode.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { provisionCodexAuth, secureCodexHome, type CodexAuthSyncMode } from './codex-auth-sync.js';

export const CODEX_CONFIG_FILE = 'config.toml';
export const CODEX_AGENTS_FILE = 'AGENTS.md';
export const CODEX_AGENTS_OVERRIDE_FILE = 'AGENTS.override.md';
/** Hidden atomic marker recording an in-progress first-provisioning instruction group. */
export const CODEX_AGENTS_SEED_MARKER_FILE = '.agents-seed-pending.json';
/**
 * Cross-process serialization target for first-provisioning. `acquireFileLockSync`
 * appends `.lock`, so the on-disk lock is `.agents-seed.lock`. Concurrent workers
 * for one bot share BOT_HOME and can cold-start together (daemon restart restores
 * several sessions at once); without serialization two callers can both drive the
 * marker state machine and one can clear the marker while the other is still
 * publishing the higher-precedence override, losing it permanently.
 */
const CODEX_SEED_LOCK_TARGET = '.agents-seed';

type SeedFileMarkerState =
  | { state: 'none' }
  | { state: 'staging'; sha256: string }
  | { state: 'seeded'; sha256: string };

interface AgentsSeedPendingMarker {
  version: 1;
  attemptId: string;
  /** True when a customization barrier was seen before config.toml existed, so a later config seed will not re-seed instructions. */
  settled?: true;
  base: SeedFileMarkerState;
  override: SeedFileMarkerState;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MAX_SEED_MARKER_BYTES = 16 * 1024;
const MAX_CODEX_FILE_BYTES = 4 * 1024 * 1024;
const MARKER_WRITE_ABORTED = Symbol('marker_write_aborted');
const RESYNC_TARGET_NOT_REGULAR = Symbol('resync_target_not_regular');
const READ_TOO_LARGE = Symbol('read_too_large');

function assertSafeCodexFileName(file: string): string {
  if (
    typeof file !== 'string'
    || file.length === 0
    || file === '.'
    || file === '..'
    || file.includes('\0')
    || file.includes('/')
    || file.includes('\\')
    || basename(file) !== file
  ) {
    throw new Error(`unsafe codex file name: ${file}`);
  }
  return file;
}

function readFdBounded(fd: number, maxBytes: number): Buffer | null {
  const chunks: Buffer[] = [];
  let total = 0;
  const chunkSize = Math.min(64 * 1024, maxBytes + 1);
  const scratch = Buffer.allocUnsafe(chunkSize);
  while (true) {
    const bytesRead = readSync(fd, scratch, 0, chunkSize, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) return null;
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

/**
 * Process-local reentrancy for the codex seed/resync lock. Production callers
 * run seed in a worker process and resync in the daemon/dashboard process, so
 * cross-process exclusion comes from the O_EXCL file lock. The synchronous
 * sections never interleave inside one process; the set only lets the
 * in-process interleaving fixtures (which invoke resync from inside a seed
 * write hook) re-enter instead of self-deadlocking. The marker fences below
 * make those same logical interleavings safe even on the reentrant path.
 */
const codexSeedLockHeld = new Set<string>();

function withCodexSeedLock<T>(codexHome: string, fn: () => T, maxWaitMs = 30_000): T {
  const lockTarget = join(codexHome, CODEX_SEED_LOCK_TARGET);
  if (codexSeedLockHeld.has(lockTarget)) return fn();
  // Reject bot-planted non-regular lock entries (FIFO/symlink/directory/socket)
  // before entering withFileLockSync, whose blocking O_RDONLY open would hang on
  // a FIFO. Do not reject nlink > 1 so file-lock stale-claim hardlinks work.
  const existingLock = lstatSync(`${lockTarget}.lock`, { throwIfNoEntry: false });
  if (existingLock && !existingLock.isFile()) {
    throw new Error('per-bot Codex seed lock is not a regular file');
  }
  return withFileLockSync(lockTarget, () => {
    codexSeedLockHeld.add(lockTarget);
    try {
      return fn();
    } finally {
      codexSeedLockHeld.delete(lockTarget);
    }
  }, { maxWaitMs });
}

/** True only while the pending marker is still this attempt's live journal. */
function markerAttemptAlive(markerPath: string, attemptId: string): boolean {
  const live = readPendingSeedMarker(markerPath);
  return live.kind === 'valid'
    && live.marker.attemptId === attemptId
    && live.marker.settled !== true;
}

function sha256Hex(body: Buffer): string {
  return createHash('sha256').update(body).digest('hex');
}

function hasHostEntry(filePath: string): boolean {
  try {
    return lstatSync(filePath, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

function parseSeedFileState(value: unknown): SeedFileMarkerState | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  if (rec.state === 'none') return { state: 'none' };
  if ((rec.state === 'staging' || rec.state === 'seeded') && typeof rec.sha256 === 'string' && SHA256_HEX_RE.test(rec.sha256)) {
    return { state: rec.state, sha256: rec.sha256 };
  }
  return null;
}

type ReadMarkerResult =
  | { kind: 'absent' }
  | { kind: 'valid'; marker: AgentsSeedPendingMarker }
  | { kind: 'non_regular' }
  | { kind: 'corrupt' };

function readPendingSeedMarker(markerPath: string): ReadMarkerResult {
  const raw = readRegularFileNoFollow(markerPath, MAX_SEED_MARKER_BYTES);
  if (raw === null) return { kind: 'absent' };
  if (raw === 'not_regular') return { kind: 'non_regular' };
  if (raw === 'too_large') return { kind: 'corrupt' };
  try {
    const parsed: unknown = JSON.parse(raw.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { kind: 'corrupt' };
    }
    const record = parsed as Record<string, unknown>;
    const base = parseSeedFileState(record.base);
    const override = parseSeedFileState(record.override);
    if (
      record.version !== 1
      || typeof record.attemptId !== 'string'
      || record.attemptId.length === 0
      || (record.settled !== undefined && record.settled !== true)
      || !base
      || !override
    ) {
      return { kind: 'corrupt' };
    }
    return {
      kind: 'valid',
      marker: {
        version: 1,
        attemptId: record.attemptId,
        ...(record.settled ? { settled: true as const } : {}),
        base,
        override,
      },
    };
  } catch {
    return { kind: 'corrupt' };
  }
}

/**
 * Atomically create (expectedAttemptId === null) or update (expectedAttemptId === string)
 * the hidden seed marker. Uses preRename to refuse overwriting a non-regular entry or
 * resurrecting a marker cleared by a concurrent resync/attempt.
 */
function writePendingSeedMarker(
  markerPath: string,
  marker: AgentsSeedPendingMarker,
  expectedAttemptId: string | null,
): boolean {
  try {
    atomicWriteFileSync(
      markerPath,
      `${JSON.stringify(marker)}\n`,
      {
        mode: 0o600,
        followTargetSymlink: false,
        preRename: (targetPath) => {
          const live = readPendingSeedMarker(targetPath);
          if (live.kind === 'non_regular') throw MARKER_WRITE_ABORTED;
          if (expectedAttemptId === null) {
            if (live.kind !== 'absent') throw MARKER_WRITE_ABORTED;
          } else if (
            live.kind !== 'valid'
            || live.marker.attemptId !== expectedAttemptId
            || live.marker.settled === true
          ) {
            throw MARKER_WRITE_ABORTED;
          }
        },
      },
    );
    return true;
  } catch (error) {
    if (error === MARKER_WRITE_ABORTED) return false;
    throw error;
  }
}

function clearRegularSeedMarker(markerPath: string, expectedAttemptId?: string): void {
  try {
    if (expectedAttemptId !== undefined) {
      const live = readPendingSeedMarker(markerPath);
      if (live.kind !== 'valid' || live.marker.attemptId !== expectedAttemptId) return;
    }
    const st = lstatSync(markerPath);
    if (!st.isFile() || st.nlink > 1) return;
    unlinkSync(markerPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function fileMatchesMarkerState(current: Buffer | null | 'not_regular' | 'too_large', state: SeedFileMarkerState): boolean {
  if (current === 'not_regular' || current === 'too_large') return false;
  if (state.state === 'none') return current === null;
  if (state.state === 'staging') {
    return current === null || sha256Hex(current) === state.sha256;
  }
  return Buffer.isBuffer(current) && sha256Hex(current) === state.sha256;
}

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function sanitizeHostCodexConfigForOncall(raw: Buffer): SanitizeCodexConfigResult {
  let parsed: unknown;
  try {
    parsed = parse(raw.toString('utf8'));
  } catch {
    return { ok: false, error: 'host_config_invalid_toml' };
  }
  if (!isPlainRecord(parsed)) {
    return { ok: false, error: 'host_config_invalid_toml' };
  }
  const table: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(parsed)) {
    table[key] = parsed[key];
  }
  const strippedKeys: string[] = [];
  for (const key of ONCALL_STRIPPED_HOST_CODEX_CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(table, key)) {
      delete table[key];
      strippedKeys.push(key);
    }
  }
  if (Object.prototype.hasOwnProperty.call(table, 'profiles') && isPlainRecord(table.profiles)) {
    const rawProfiles = table.profiles;
    let profilesChanged = false;
    const profilesCopy: Record<string, unknown> = Object.create(null);
    for (const profileName of Object.keys(rawProfiles)) {
      const rawProfile = rawProfiles[profileName];
      if (!isPlainRecord(rawProfile)) {
        profilesCopy[profileName] = rawProfile;
        continue;
      }
      const profileCopy: Record<string, unknown> = Object.create(null);
      for (const key of Object.keys(rawProfile)) {
        profileCopy[key] = rawProfile[key];
      }
      let profileStripped = false;
      for (const key of ONCALL_STRIPPED_HOST_CODEX_CONFIG_KEYS) {
        if (Object.prototype.hasOwnProperty.call(profileCopy, key)) {
          delete profileCopy[key];
          strippedKeys.push(`profiles.${profileName}.${key}`);
          profileStripped = true;
        }
      }
      if (profileStripped) {
        profilesChanged = true;
        profilesCopy[profileName] = profileCopy;
      } else {
        profilesCopy[profileName] = rawProfile;
      }
    }
    if (profilesChanged) {
      table.profiles = profilesCopy;
    }
  }
  if (strippedKeys.length === 0) {
    return { ok: true, body: raw, strippedKeys };
  }
  let serialized: string;
  try {
    serialized = stringify(table);
  } catch {
    return { ok: false, error: 'host_config_invalid_toml' };
  }
  const text = serialized === '' || serialized.endsWith('\n') ? serialized : `${serialized}\n`;
  return { ok: true, body: Buffer.from(text, 'utf8'), strippedKeys };
}

/** The host Codex config every isolated bot is seeded from. */
export function hostCodexConfigPath(home: string = homedir()): string {
  return join(home, '.codex', CODEX_CONFIG_FILE);
}

/** The host Codex global instructions an isolated bot is seeded from. */
export function hostCodexAgentsPath(home: string = homedir(), file: string = CODEX_AGENTS_FILE): string {
  assertSafeCodexFileName(file);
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
  assertSafeCodexFileName(file);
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
export interface SeedIsolatedCodexHomeOptions {
  botHome: string;
  mode?: CodexAuthSyncMode;
  log(message: string): void;
  hostHome?: string;
  /** Strip host personal MCP/plugin/hook/project/skill sections (oncall sandbox). */
  stripHostExtensions?: boolean;
}

export function seedIsolatedCodexHome(opts: SeedIsolatedCodexHomeOptions): string {
  const firstProvision = !existsSync(join(opts.botHome, 'codex'));
  const codexHome = provisionCodexAuth({
    botHome: opts.botHome,
    mode: opts.mode,
    log: opts.log,
    ...(opts.hostHome ? { globalCodexHome: join(opts.hostHome, '.codex') } : {}),
  });
  // Serialize concurrent cold starts of the SAME bot home and share the lock
  // with explicit resync so a user-confirmed re-sync is serialized against a
  // seed that read an older host snapshot. The marker CAS plus publish fences
  // cover the synchronous interleavings the in-process fixtures inject; the
  // file lock closes the cross-process check→publish window. A crashed
  // holder's stale lock is reclaimed by withFileLockSync.
  return withCodexSeedLock(codexHome, () => seedIsolatedCodexHomeLocked(opts, codexHome, firstProvision));
}

function seedIsolatedCodexHomeLocked(
  opts: SeedIsolatedCodexHomeOptions,
  codexHome: string,
  firstProvision: boolean,
): string {
  const markerPath = join(codexHome, CODEX_AGENTS_SEED_MARKER_FILE);
  const hostBasePath = hostCodexAgentsPath(opts.hostHome, CODEX_AGENTS_FILE);
  const hostOverridePath = hostCodexAgentsPath(opts.hostHome, CODEX_AGENTS_OVERRIDE_FILE);
  const baseTarget = join(codexHome, CODEX_AGENTS_FILE);
  const overrideTarget = join(codexHome, CODEX_AGENTS_OVERRIDE_FILE);
  const cfgDst = join(codexHome, CODEX_CONFIG_FILE);
  const cfgSrc = hostCodexConfigPath(opts.hostHome);

  let targetAbsent = false;
  try {
    lstatSync(cfgDst);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') targetAbsent = true;
    else throw error;
  }
  let configToWrite: Buffer | null = null;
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
          configToWrite = sanitized.body;
        }
      } else {
        configToWrite = hostConfig;
      }
    }
  }

  // Codex loads AGENTS.override.md before AGENTS.md and uses the first non-empty
  // file exclusively. Treat any existing instruction entry as a customization
  // barrier on initial provisioning. Record initial-seeding intent BEFORE
  // writing config.toml (for both brand-new homes and pre-existing homes receiving
  // their first config.toml) so a config-write failure still leaves instruction
  // seeding recoverable on the next cold start.
  const preConfigMarker = readPendingSeedMarker(markerPath);
  const eligibleForInitialSeed = firstProvision || configToWrite !== null;
  let createdInitialMarker: AgentsSeedPendingMarker | null = null;
  if (eligibleForInitialSeed && preConfigMarker.kind === 'absent') {
    const instructionEntryPresent = [CODEX_AGENTS_FILE, CODEX_AGENTS_OVERRIDE_FILE].some((file) => {
      try {
        lstatSync(join(codexHome, file));
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ENOENT';
      }
    });
    if (!instructionEntryPresent && (hasHostEntry(hostBasePath) || hasHostEntry(hostOverridePath))) {
      const initial: AgentsSeedPendingMarker = {
        version: 1,
        attemptId: randomUUID(),
        base: { state: 'none' },
        override: { state: 'none' },
      };
      if (writePendingSeedMarker(markerPath, initial, null)) {
        createdInitialMarker = initial;
      }
    }
  }

  let seedConfig = false;
  if (configToWrite !== null) {
    // Publish config.toml only if still absent via staged file + atomic linkSync
    // (mirrors seedIsolatedCodexAgents): a concurrent explicit resync or operator
    // edit that landed while we prepared must never be overwritten by our older
    // first-provisioning snapshot.
    const stagedCfg = join(codexHome, `.${CODEX_CONFIG_FILE}.${randomUUID()}.seed`);
    try {
      atomicWriteFileSync(stagedCfg, configToWrite, { mode: 0o600, followTargetSymlink: false });
      try {
        linkSync(stagedCfg, cfgDst);
        seedConfig = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    } finally {
      try { unlinkSync(stagedCfg); } catch { /* best-effort staging cleanup */ }
    }
    if (!seedConfig) {
      // Another writer (e.g. an explicit resync) created config.toml before our
      // atomic link landed. Drop any initial marker we just created and stop so
      // this stale first-provisioning attempt does not add host instructions on
      // top of the winning config.
      if (createdInitialMarker !== null) {
        clearRegularSeedMarker(markerPath, createdInitialMarker.attemptId);
      }
      return codexHome;
    }
  }
  // A fresh seed attempt that did not itself publish config.toml but finds
  // config.toml present now has lost to a concurrent config-only resync (or
  // operator): it can happen whether the resync won before this call's body
  // lstat (stale pre-lock firstProvision) or during preparation. That writer
  // owns the group; clear the marker WE created and return without layering
  // stale host instructions. A recovery call (no fresh marker) or the normal
  // host-config seed (seedConfig) is unaffected.
  if (!seedConfig && createdInitialMarker !== null) {
    let configPresent = false;
    try {
      lstatSync(cfgDst);
      configPresent = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (configPresent) {
      opts.log(`[codex-config] skip instruction seed: config.toml won by a concurrent writer`);
      clearRegularSeedMarker(markerPath, createdInitialMarker.attemptId);
      return codexHome;
    }
  }
  const configExistsNow = !targetAbsent || seedConfig;
  const existingMarker = readPendingSeedMarker(markerPath);

  if (existingMarker.kind === 'non_regular') {
    opts.log(`[codex-config] WARN seed marker ${markerPath} is not a regular file; skipping instruction recovery`);
  } else if (existingMarker.kind === 'corrupt') {
    opts.log(`[codex-config] WARN seed marker ${markerPath} is corrupt; skipping instruction recovery`);
  } else if (existingMarker.kind === 'valid' && existingMarker.marker.settled) {
    if (configExistsNow) {
      clearRegularSeedMarker(markerPath, existingMarker.marker.attemptId);
    }
  } else if (existingMarker.kind === 'valid') {
    const marker = existingMarker.marker;
    // If we created an initial marker before writing config.toml and another
    // operation (e.g. a concurrent resync) replaced or cleared it during the
    // config write, do not hijack a different attempt or resurrect a cancelled one.
    if (createdInitialMarker !== null && marker.attemptId !== createdInitialMarker.attemptId) {
      return codexHome;
    }
    const isFreshProvision = createdInitialMarker?.attemptId === marker.attemptId;
    const baseCurrent = readRegularFileNoFollow(baseTarget);
    const overrideCurrent = readRegularFileNoFollow(overrideTarget);
    const baseValid = fileMatchesMarkerState(baseCurrent, marker.base);
    const overrideValid = fileMatchesMarkerState(overrideCurrent, marker.override);
    if (!baseValid || !overrideValid) {
      opts.log(`[codex-config] skip instruction seed recovery: customization barrier detected`);
      if (configExistsNow) {
        clearRegularSeedMarker(markerPath, marker.attemptId);
      } else {
        writePendingSeedMarker(
          markerPath,
          { version: 1, attemptId: marker.attemptId, settled: true, base: { state: 'none' }, override: { state: 'none' } },
          marker.attemptId,
        );
      }
    } else {
      let currentMarker: AgentsSeedPendingMarker = { ...marker };
      let markerAlive = true;
      let baseOwnedBySeed = Buffer.isBuffer(baseCurrent);
      let baseSnapshot: Buffer | undefined = Buffer.isBuffer(baseCurrent) ? baseCurrent : undefined;
      let baseOutcome: SeedInstructionOutcome | undefined;
      let overrideOutcome: SeedInstructionOutcome | undefined;

      // If a previous crash landed right after linkSync while state was
      // 'staging', promote to 'seeded' now that on-disk bytes matched.
      if (Buffer.isBuffer(baseCurrent) && currentMarker.base.state === 'staging') {
        const promoted: AgentsSeedPendingMarker = {
          ...currentMarker,
          base: { state: 'seeded', sha256: currentMarker.base.sha256 },
        };
        markerAlive = writePendingSeedMarker(markerPath, promoted, currentMarker.attemptId);
        if (markerAlive) currentMarker = promoted;
      }
      if (markerAlive && Buffer.isBuffer(overrideCurrent) && currentMarker.override.state === 'staging') {
        const promoted: AgentsSeedPendingMarker = {
          ...currentMarker,
          override: { state: 'seeded', sha256: currentMarker.override.sha256 },
        };
        markerAlive = writePendingSeedMarker(markerPath, promoted, currentMarker.attemptId);
        if (markerAlive) currentMarker = promoted;
      }

      if (markerAlive && baseCurrent === null) {
        baseOutcome = seedIsolatedCodexAgents(
          codexHome, hostBasePath, CODEX_AGENTS_FILE, opts.log,
          {
            blockedAfterStage: (stagedBytes) => {
              const staging: AgentsSeedPendingMarker = {
                ...currentMarker,
                base: { state: 'staging', sha256: sha256Hex(stagedBytes) },
              };
              markerAlive = writePendingSeedMarker(markerPath, staging, currentMarker.attemptId);
              if (!markerAlive) return true;
              currentMarker = staging;
              // Re-verify existing seeded override synchronously right before linkSync.
              if (currentMarker.override.state === 'seeded') {
                const liveOverride = readRegularFileNoFollow(overrideTarget);
                if (!Buffer.isBuffer(liveOverride) || sha256Hex(liveOverride) !== currentMarker.override.sha256) {
                  return true;
                }
              }
              // Final cancellation fence: a config-only resync can clear the
              // marker after our staging write and before this link. Do not
              // publish a stale instruction into a cancelled group.
              if (!markerAttemptAlive(markerPath, currentMarker.attemptId)) return true;
              return false;
            },
          },
        );
        if (baseOutcome.status === 'seeded' && baseOutcome.snapshot) {
          baseOwnedBySeed = true;
          baseSnapshot = baseOutcome.snapshot;
          const seeded: AgentsSeedPendingMarker = {
            ...currentMarker,
            base: { state: 'seeded', sha256: sha256Hex(baseOutcome.snapshot) },
          };
          markerAlive = writePendingSeedMarker(markerPath, seeded, currentMarker.attemptId);
          if (markerAlive) currentMarker = seeded;
        }
      }

      if (
        markerAlive
        && overrideCurrent === null
        && baseOutcome?.status !== 'present'
        && baseOutcome?.status !== 'blocked'
      ) {
        overrideOutcome = seedIsolatedCodexAgents(
          codexHome, hostOverridePath, CODEX_AGENTS_OVERRIDE_FILE, opts.log,
          {
            blockedAfterStage: (stagedBytes) => {
              const staging: AgentsSeedPendingMarker = {
                ...currentMarker,
                override: { state: 'staging', sha256: sha256Hex(stagedBytes) },
              };
              markerAlive = writePendingSeedMarker(markerPath, staging, currentMarker.attemptId);
              if (!markerAlive) return true;
              currentMarker = staging;
              // Re-check base bytes synchronously AFTER the marker write and
              // immediately before linkSync so a late edit during marker write
              // cannot be shadowed by the higher-precedence override.
              const current = readRegularFileNoFollow(baseTarget);
              if (current === 'not_regular' || current === 'too_large') return true;
              if (baseOwnedBySeed && baseSnapshot) {
                if (current === null) {
                  if (!isFreshProvision) return true;
                } else if (!current.equals(baseSnapshot)) {
                  return true;
                }
              } else if (current !== null) {
                return true;
              }
              // Final cancellation fence (see base guard): a resync that cleared
              // the marker after staging must stop this stale override link.
              if (!markerAttemptAlive(markerPath, currentMarker.attemptId)) return true;
              return false;
            },
          },
        );
        if (overrideOutcome.status === 'seeded' && overrideOutcome.snapshot) {
          const seeded: AgentsSeedPendingMarker = {
            ...currentMarker,
            override: { state: 'seeded', sha256: sha256Hex(overrideOutcome.snapshot) },
          };
          markerAlive = writePendingSeedMarker(markerPath, seeded, currentMarker.attemptId);
          if (markerAlive) currentMarker = seeded;
        }
      }

      if (markerAlive) {
        const barrierHit = baseOutcome?.status === 'present'
          || baseOutcome?.status === 'blocked'
          || overrideOutcome?.status === 'present'
          || overrideOutcome?.status === 'blocked';
        const recoverableFailure = !barrierHit
          && (baseOutcome?.status === 'host_unreadable' || overrideOutcome?.status === 'host_unreadable');
        if (recoverableFailure) {
          writePendingSeedMarker(markerPath, currentMarker, currentMarker.attemptId);
        } else if (!configExistsNow) {
          writePendingSeedMarker(
            markerPath,
            { version: 1, attemptId: currentMarker.attemptId, settled: true, base: { state: 'none' }, override: { state: 'none' } },
            currentMarker.attemptId,
          );
        } else {
          clearRegularSeedMarker(markerPath, currentMarker.attemptId);
        }
      }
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
  blockedAfterStage?: (stagedBytes: Buffer) => boolean;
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
  const host = readHostAgentsFile(hostPath);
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
    if (guard.blockedAfterStage?.(host)) {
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
function readHostFile(path: string, maxBytes: number = MAX_CODEX_FILE_BYTES): Buffer | null | 'not_file' {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return 'not_file';
    const body = readFdBounded(fd, maxBytes);
    return body === null ? 'not_file' : body;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'EISDIR' || code === 'ENXIO' || code === 'EOPNOTSUPP') return 'not_file';
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

type HostAgentsError = 'host_agents_not_file' | 'host_agents_unreadable';

/** Follow the operator's dotfile symlink, and inspect the very file we open.
 * The metadata request passes a callback that never reads its contents. */
function withHostAgentsFile<T>(
  path: string,
  read: (fd: number) => T,
  maxBytes: number = MAX_CODEX_FILE_BYTES,
): T | null | HostAgentsError {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile()) return 'host_agents_not_file';
    if (stat.size > maxBytes) return 'host_agents_unreadable';
    return read(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EISDIR' || code === 'ENXIO' || code === 'EOPNOTSUPP') return 'host_agents_not_file';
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

function readHostAgentsFile(
  path: string,
  maxBytes: number = MAX_CODEX_FILE_BYTES,
): Buffer | null | HostAgentsError {
  const res = withHostAgentsFile(path, fd => readFdBounded(fd, maxBytes) ?? READ_TOO_LARGE, maxBytes);
  if (res === READ_TOO_LARGE) return 'host_agents_unreadable';
  return res;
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
 *     while managed gateways (`aiden`/`ttadk`/`cjadk`) and unsandboxed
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

/** Read a private regular file without following a leaf symlink; null when absent.
 * O_NONBLOCK keeps a FIFO target from blocking the open: the subsequent
 * fstat rejects non-regular files, hard links, and oversized files before reading. */
function readRegularFileNoFollow(
  path: string,
  maxBytes: number = MAX_CODEX_FILE_BYTES,
): Buffer | null | 'not_regular' | 'too_large' {
  let preStat: ReturnType<typeof lstatSync> | undefined;
  if (process.platform === 'win32') {
    try {
      preStat = lstatSync(path);
      if (!preStat.isFile() || preStat.nlink > 1) return 'not_regular';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP' || code === 'EISDIR' || code === 'ENXIO' || code === 'EOPNOTSUPP') return 'not_regular';
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink > 1) return 'not_regular';
    if (preStat && preStat.ino !== 0 && (stat.ino !== preStat.ino || stat.dev !== preStat.dev)) {
      return 'not_regular';
    }
    if (stat.size > maxBytes) return 'too_large';
    const body = readFdBounded(fd, maxBytes);
    return body === null ? 'too_large' : body;
  } finally {
    closeSync(fd);
  }
}

/** `config.toml.bak-<UTC timestamp>`, filesystem-safe (no `:`). */
export function codexConfigBackupName(now: Date, file: string = CODEX_CONFIG_FILE): string {
  assertSafeCodexFileName(file);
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
  const hostAgents = readHostAgentsFile(opts.hostAgentsPath ?? hostCodexAgentsPath());
  if (typeof hostAgents === 'string') return { ok: false, error: hostAgents };
  // AGENTS.override.md is a newly added sync target. A request that omits
  // expectedHostAgentsOverride comes from a legacy Dashboard whose confirmation
  // never listed the override file: keep the old behavior and do not read or
  // write it. An explicit boolean (including false) keeps the existence-change
  // guard, so `false` is never collapsed with "field absent".
  const overrideConfirmed = opts.expectedHostAgentsOverride !== undefined;
  const hostOverridePath = opts.hostAgentsOverridePath ?? hostCodexAgentsPath(undefined, CODEX_AGENTS_OVERRIDE_FILE);
  if (opts.expectedHostAgents !== undefined && opts.expectedHostAgents !== (hostAgents !== null)) {
    const hostAgentsOverrideExists = overrideConfirmed ? hasReadableHostCodexAgents(hostOverridePath) : false;
    return { ok: false, error: 'host_agents_changed', hostAgentsExists: hostAgents !== null, hostAgentsOverrideExists };
  }
  let hostOverride: Buffer | null = null;
  if (overrideConfirmed) {
    const override = readHostAgentsFile(hostOverridePath);
    if (typeof override === 'string') return { ok: false, error: override };
    hostOverride = override;
    if (opts.expectedHostAgentsOverride !== (hostOverride !== null)) {
      return { ok: false, error: 'host_agents_changed', hostAgentsExists: hostAgents !== null, hostAgentsOverrideExists: hostOverride !== null };
    }
  }
  const codexHome = secureCodexHome(opts.botHome);
  const now = opts.now ?? new Date();
  // Share the seed lock so a worker cold-start seed and a Dashboard resync are
  // mutually excluded across processes. The publish fences in the seed cover
  // the in-process hook interleavings; this lock closes the real window.
  return withCodexSeedLock(
    codexHome,
    () => resyncIsolatedCodexConfigLocked(codexHome, configBody, hostAgents, hostOverride, now),
    5_000,
  );
}

function resyncIsolatedCodexConfigLocked(
  codexHome: string,
  configBody: Buffer,
  hostAgents: Buffer | null,
  hostOverride: Buffer | null,
  now: Date,
): CodexConfigResyncResult {
  const target = join(codexHome, CODEX_CONFIG_FILE);
  const current = readRegularFileNoFollow(target);
  if (current === 'not_regular' || current === 'too_large') return { ok: false, error: 'target_not_regular_file' };
  const agentsTarget = join(codexHome, CODEX_AGENTS_FILE);
  const agentsCurrent = Buffer.isBuffer(hostAgents) ? readRegularFileNoFollow(agentsTarget) : null;
  if (agentsCurrent === 'not_regular' || agentsCurrent === 'too_large') return { ok: false, error: 'target_not_regular_file' };
  const overrideTarget = join(codexHome, CODEX_AGENTS_OVERRIDE_FILE);
  const overrideCurrent = Buffer.isBuffer(hostOverride) ? readRegularFileNoFollow(overrideTarget) : null;
  if (overrideCurrent === 'not_regular' || overrideCurrent === 'too_large') return { ok: false, error: 'target_not_regular_file' };
  const replace = (path: string, file: string, body: Buffer, existing: Buffer | null): string | null => {
    let backupPath: string | null = null;
    if (existing !== null) {
      backupPath = join(codexHome, codexConfigBackupName(now, file));
      atomicWriteFileSync(backupPath, existing, {
        mode: 0o600,
        followTargetSymlink: false,
        preRename: (targetPath) => {
          const st = lstatSync(targetPath, { throwIfNoEntry: false });
          if (st && (!st.isFile() || st.nlink > 1)) {
            throw new Error(`resync backup path is not a regular file: ${targetPath}`);
          }
        },
      });
    }
    atomicWriteFileSync(path, body, {
      mode: 0o600,
      followTargetSymlink: false,
      preRename: (targetPath) => {
        const st = lstatSync(targetPath, { throwIfNoEntry: false });
        if (st && (!st.isFile() || st.nlink > 1)) {
          throw RESYNC_TARGET_NOT_REGULAR;
        }
      },
    });
    return backupPath;
  };
  let backupPath: string | null;
  try {
    backupPath = replace(target, CODEX_CONFIG_FILE, configBody, current);
  } catch (error) {
    if (error === RESYNC_TARGET_NOT_REGULAR) return { ok: false, error: 'target_not_regular_file' };
    throw error;
  }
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
    clearRegularSeedMarker(join(codexHome, CODEX_AGENTS_SEED_MARKER_FILE));
    return {
      ok: true, path: target, backupPath,
      agentsPath: Buffer.isBuffer(hostAgents) ? agentsTarget : null, agentsBackupPath,
      agentsOverridePath: Buffer.isBuffer(hostOverride) ? overrideTarget : null, agentsOverrideBackupPath,
    };
  } catch (error) {
    return {
      ok: false, error: 'agents_resync_unconfirmed', backupPath,
      message: error === RESYNC_TARGET_NOT_REGULAR
        ? 'target is not a regular file'
        : (error instanceof Error ? error.message : String(error)),
      failedFile,
      agentsPath: agentsSynced ? agentsTarget : null,
      agentsBackupPath: agentsSynced ? agentsBackupPath : null,
      agentsOverridePath: agentsOverrideSynced ? overrideTarget : null,
      agentsOverrideBackupPath: agentsOverrideSynced ? agentsOverrideBackupPath : null,
    };
  }
}

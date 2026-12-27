/**
 * Per-bot local read isolation (v2) — the CLI-agnostic core.
 *
 * Model (HYBRID): each isolated bot's CLI data is relocated into its own
 * BOT_HOME (`<botmuxHome>/bots/<appId>`, via CLAUDE_CONFIG_DIR / CODEX_HOME),
 * then the whole CLI process is wrapped in an OS sandbox (macOS Seatbelt via
 * `sandbox-exec -f <profile>`) that denies reads of: the GLOBAL CLI data dirs,
 * system credential stores, and every cross-bot-sensitive part of ~/.botmux —
 * with the bot's OWN slice re-allowed by carve-outs. The wrapped CLI bypasses
 * its own built-in sandbox, so the outer Seatbelt profile is the sole enforcer
 * (covers the main process + every Bash subprocess — no escape).
 *
 * This module is pure (no fs / no spawn) so it is fully unit-testable and
 * shared across adapters; the worker resolves the impure inputs (realpath,
 * platform, adapter capability) and emits the profile.
 *
 * Threat model: a semi-trusted Feishu user driving bot A's agent must not be
 * able to read bot B's session data or credentials (bots.json is the full
 * multi-bot cred file; each bot's lark-cli config holds its app secret in
 * plaintext). See the design doc for the two-layer rationale.
 */

import { createHash } from 'node:crypto';
import { openSync, closeSync, ftruncateSync, writeSync, fsyncSync, fchmodSync, readFileSync, unlinkSync, existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, constants as fsConstants } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { withFileLockSync } from '../../utils/file-lock.js';
import type { SessionProbe } from '../backend/types.js';
import { isManagedGatewayWrapper } from '../../setup/cli-selection.js';
import {
  DEVICE_AUTHORITY_DIRECTORY,
  DEVICE_CREDENTIAL_FILE,
  DEVICE_ENROLLMENT_JOURNAL_FILE,
} from '../../platform/device-paths.js';
import {
  QODER_CONFIG_DIR_ENV,
  buildQoderIsolatedEnv,
  hostQoderConfigDir,
  isolatedQoderConfigDir,
  resolveQoderBinCarveOutPath,
} from '../../services/qoder-isolated-home.js';

/** Normalize a path for the deny/allow lists: require ABSOLUTE, strip trailing
 *  slashes, reject `..` traversal. Returns null for anything unusable so the
 *  caller drops it (a silently-ignored relative path is a fail-open trap).
 *  NOTE: symlink resolution (realpath) is the caller's job — this is pure. */
export function normalizeIsolationPath(p: string): string | null {
  if (!p) return null;
  const t = p.replace(/\/+$/, '');
  if (!t.startsWith('/')) return null;
  if (t.split('/').includes('..')) return null;
  return t;
}

/** Path of the per-bot `botmux send` credential file the worker writes under read
 *  isolation. Lives INSIDE the bot's BOT_HOME ({@link botHomePath}) — the same
 *  per-bot private storage as its redirected CLI data — so the bot reads its OWN
 *  while every OTHER bot's is already covered by the whole-BOT_HOME deny (no
 *  separate per-file deny needed). This makes BOT_HOME the single private-storage
 *  primitive for any per-bot secret (send cred, future github token, …). The
 *  secret reaches `botmux send` only through this file — never env/argv — so it is
 *  not exposed to sibling bots via `ps aux` / `tmux show-environment`.
 *
 *  Takes SESSION_DATA_DIR (what every caller has) and derives BOTMUX_HOME as its
 *  parent — the SAME definition the worker uses for BOT_HOME
 *  (`botHomePath(dirname(SESSION_DATA_DIR))`). Centralizing the derivation here
 *  keeps worker-write / CLI-read / deny in lock-step even for a customized
 *  SESSION_DATA_DIR. */
export function sendCredFilePath(sessionDataDir: string, appId: string): string {
  const botmuxHome = sessionDataDir.replace(/\/+$/, '').replace(/\/[^/]+$/, '');
  return `${botHomePath(botmuxHome, appId)}/send-cred.json`;
}

function writeAllSync(fd: number, body: Buffer): void {
  let offset = 0;
  while (offset < body.length) {
    const written = writeSync(fd, body, offset, body.length - offset, offset);
    if (written <= 0) throw new Error('Zero-byte write while updating send-cred');
    offset += written;
  }
}

function writeSendCredFileUnlocked(path: string, json: string): void {
  const existed = existsSync(path);
  // O_RDWR lets us retain the previous bytes for rollback without a second
  // path lookup. O_NOFOLLOW keeps a planted BOT_HOME symlink out of the host.
  const fd = openSync(path, fsConstants.O_RDWR | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
  let previous = '';
  try {
    try { previous = readFileSync(fd, 'utf8'); } catch { /* newly created */ }
    if (previous === json) return;
    const next = Buffer.from(json, 'utf8');
    try {
      ftruncateSync(fd, 0);
      writeAllSync(fd, next);
      fsyncSync(fd);
      fchmodSync(fd, 0o600);
    } catch (error) {
      // A short/failed write must not leave a new partial credential behind.
      // Roll back within the same lock and descriptor, best effort.
      try {
        if (existed) {
          ftruncateSync(fd, 0);
          if (previous) writeAllSync(fd, Buffer.from(previous, 'utf8'));
          fsyncSync(fd);
        } else {
          unlinkSync(path);
        }
      } catch { /* preserve the original failure */ }
      throw error;
    }
  } finally { closeSync(fd); }
}

/** Host-private lock target for one credential. Unlike a BOT_HOME sibling,
 *  this directory is never a sandbox writable grant or a deny-mask mountpoint.
 *  Hashing keeps custom app ids/paths from selecting another credential's lock. */
export function sendCredUpdateLockTarget(dataDir: string, credPath: string): string {
  let canonical = credPath;
  try { canonical = join(realpathSync(dirname(credPath)), basename(credPath)); } catch { /* parent not created yet */ }
  const key = createHash('sha256').update(canonical).digest('hex').slice(0, 32);
  return join(dataDir, 'send-cred-locks', key);
}

function withSendCredWriteLock<T>(path: string, lockTarget: string | undefined, fn: () => T): T {
  if (!lockTarget) return withFileLockSync(path, fn);
  mkdirSync(dirname(lockTarget), { recursive: true, mode: 0o700 });
  return withFileLockSync(lockTarget, fn);
}

/**
 * Write `send-cred.json` IN PLACE (never temp file + rename). A running Linux
 * sandbox masks this path with a mount attached to the directory entry; a
 * rename would swap in a fresh inode under the same name and the live pane
 * would read the new, unmasked file. A temp sibling would also sit readable in
 * BOT_HOME for a moment. Cross-process writers are serialized, every byte is
 * written, and a failed update rolls back to the old bytes when possible.
 */
export function writeSendCredFile(path: string, json: string, lockTarget?: string): void {
  withSendCredWriteLock(path, lockTarget, () => writeSendCredFileUnlocked(path, json));
}

/** A sandboxed worker's write of its own bot's send-cred.json (in place, under
 *  the host-private lock — see writeSendCredFile). The file is per BOT, not per
 *  session: a NON-apiOnly worker that carries no secret (HTTP-virtual session,
 *  see larkTransportEnabled) must leave it alone, or it erases the secret a live
 *  transport session of the same bot still sends with. Such a worker's sandbox
 *  is denied this file anyway.
 *
 *  apiOnly is deliberately different: the WHOLE BOT has no live transport, so a
 *  pre-flip direct secret must never survive. Always replace it IN PLACE with a
 *  secret-free apiOnly tombstone, even when the input carries an old secret or
 *  hosted/clientAssertion material. The same inode keeps a running Linux mask
 *  attached, and the tombstone lets a read-isolated CLI fail closed even if its
 *  host BOTMUX_API_ONLY marker is later stripped. This is defense in depth,
 *  not an ordering primitive between different worker generations; preventing
 *  a late pre-flip writer from winning requires a Bot-level transport epoch. */
export interface WorkerSendCred {
  larkAppId: string;
  larkAppSecret?: string;
  larkHosted?: boolean;
  clientAssertion?: import('../../im/lark/client-assertion.js').LarkClientAssertionConfig;
  openApiBaseUrl?: string;
  brand?: string;
  apiOnly?: boolean;
  feedback?: unknown;
}

export function writeWorkerSendCred(sessionDataDir: string, cred: WorkerSendCred): void {
  if (cred.apiOnly !== true && !cred.larkHosted && !cred.clientAssertion && !cred.larkAppSecret?.trim()) return;
  const credPath = sendCredFilePath(sessionDataDir, cred.larkAppId);
  mkdirSync(dirname(credPath), { recursive: true });
  if (cred.apiOnly === true) {
    writeSendCredFile(credPath, JSON.stringify({
      larkAppId: cred.larkAppId,
      apiOnly: true as const,
      ...(cred.brand ? { brand: cred.brand } : {}),
      ...(cred.feedback !== undefined ? { feedback: cred.feedback } : {}),
    }), sendCredUpdateLockTarget(sessionDataDir, credPath));
    return;
  }
  // Hosted BOT_HOME carries only a host-relay descriptor. In particular, never
  // serialize the hbt credentialRef or a leftover direct secret into this file.
  const body = cred.larkHosted ? {
    larkAppId: cred.larkAppId,
    larkHosted: true as const,
    ...(cred.brand ? { brand: cred.brand } : {}),
    ...(cred.apiOnly !== undefined ? { apiOnly: cred.apiOnly } : {}),
    ...(cred.feedback !== undefined ? { feedback: cred.feedback } : {}),
  } : cred;
  writeSendCredFile(credPath, JSON.stringify(body), sendCredUpdateLockTarget(sessionDataDir, credPath));
}

/** Synchronize the per-bot credential at the worker spawn boundary. Sandboxed
 *  transport sessions retain the historical best-effort write. apiOnly instead
 *  revokes stale authority on EVERY spawn (including sandbox off), and a failed
 *  revocation aborts that spawn rather than silently leaving a direct secret
 *  available to a read-isolated fallback. */
export function syncWorkerSendCredForSpawn(input: {
  sessionDataDir: string;
  sandboxRequested: boolean;
  cred: WorkerSendCred;
  onWarning?: (error: Error) => void;
}): void {
  const { sessionDataDir, sandboxRequested, cred, onWarning } = input;
  if (cred.apiOnly !== true && !sandboxRequested) return;
  try {
    writeWorkerSendCred(sessionDataDir, cred);
  } catch (error) {
    if (cred.apiOnly === true) throw error;
    onWarning?.(error instanceof Error ? error : new Error(String(error)));
  }
}

/** Serialize the feedback read-modify-write with worker writes to the same
 *  credential. Reading outside this lock could overwrite a concurrent update. */
export function updateSendCredFile(
  path: string,
  update: (cred: Record<string, unknown>) => Record<string, unknown>,
  lockTarget?: string,
): void {
  withSendCredWriteLock(path, lockTarget, () => {
    const cred = readSendCredJsonWithRetry(path);
    if (!cred) throw new Error(`send-cred is missing or invalid: ${path}`);
    writeSendCredFileUnlocked(path, JSON.stringify(update(cred)));
  });
}

/** Read one complete credential object. In-place updates are serialized, but a
 *  reader does not take the write lock; retry only a torn JSON parse briefly.
 *  Filesystem denials (EPERM/EACCES/ENOENT) and valid non-object JSON return
 *  immediately, so a withheld credential never turns into a retry loop. */
export function readSendCredJsonWithRetry(path: string): Record<string, unknown> | undefined {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
      return parsed as Record<string, unknown>;
    } catch (error) {
      if (!(error instanceof SyntaxError) || attempt === 4) return undefined;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * (attempt + 1));
    }
  }
  return undefined;
}

/** A Feishu app id is safe to use as a path segment. Enforced because appId is
 *  concatenated into BOT_HOME (and its send-cred.json) / sessions-<appId>.json paths and
 *  into Seatbelt allow rules — a `/` or `..` (from a hand-edited bots.json) would
 *  traverse out of BOTMUX_HOME or mis-scope a carve-out. Real Feishu app ids match. */
const SAFE_APP_ID = /^[A-Za-z0-9._-]+$/;
export function assertSafeAppId(appId: string): string {
  // Reject the char-class violators AND any all-dots id (`.`/`..`/`...`): the latter pass
  // the class but are path-traversal segments — as a carve-out subpath `bots/..` resolves
  // to the PARENT and re-opens sensitive roots.
  if (!SAFE_APP_ID.test(appId) || /^\.+$/.test(appId)) {
    throw new Error(`[read-isolation] unsafe app id used as path segment: ${JSON.stringify(appId)}`);
  }
  return appId;
}

/** A bot's private home under BOTMUX_HOME: `<botmuxHome>/bots/<appId>`. Holds the
 *  bot's redirected CLI config/transcripts/memory (CLAUDE_CONFIG_DIR=<here>/claude,
 *  CODEX_HOME=<here>/codex). The ONLY thing under BOTMUX_HOME v2 re-allows. */
export function botHomePath(botmuxHome: string, appId: string): string {
  return `${botmuxHome.replace(/\/+$/, '')}/bots/${assertSafeAppId(appId)}`;
}

/** Whether a worker can redirect CLI data into BOT_HOME for this session.
 * A forced per-bot home (Codex `codexAuthSync=isolated`, or a Claude bot's
 * `credentialsSourceDir`) is separate
 * from the OS sandbox: it changes CLI state ownership without implying file
 * read/write confinement.
 *
 * Under an OS sandbox (`sandboxRequested`), a custom local Codex wrapper
 * (e.g. `codex-w -c model_provider=llmgw`, not a built-in managed gateway such
 * as `aiden`/`ttadk`/`cjadk`) redirects `CODEX_HOME` into
 * `<BOT_HOME>/codex`: custom wrappers receive CLI args verbatim and inherit
 * `CODEX_HOME`, while Seatbelt/bwrap denies host `~/.codex` fail-closed if a
 * wrapper drops the variable. Without an OS sandbox, wrappers remain
 * non-redirected so `codexAuthSync=isolated` cannot silently fall back to the
 * host `~/.codex`. */
export function shouldRedirectCliData(input: {
  cliId?: string;
  sandboxRequested: boolean;
  forcePerBotHome?: boolean;
  supportsReadIsolation: boolean;
  wrapperCli?: string;
  sessionDataDir?: string;
}): boolean {
  if (!(input.sandboxRequested || input.forcePerBotHome === true)) return false;
  if (!input.supportsReadIsolation || !input.sessionDataDir) return false;
  const trimmedWrapper = input.wrapperCli?.trim();
  if (!trimmedWrapper) return true;
  return input.cliId === 'codex'
    && input.sandboxRequested
    && !isManagedGatewayWrapper(input.cliId, trimmedWrapper);
}

/**
 * Minimal read carve-outs needed to launch a CLI whose executable itself lives
 * under a globally denied data root. The standalone Codex installer exposes
 * `~/.local/bin/codex` as a symlink through
 * `~/.codex/packages/standalone/current`; allowing only the final canonical
 * binary is insufficient because Seatbelt must read the intermediate `current`
 * symlink while resolving execvp(). Re-open the executable package tree only —
 * auth.json, config.toml, sessions and the rest of ~/.codex remain denied.
 *
 * Inputs must already be canonicalized by the worker (this module stays pure).
 */
export function buildCliExecutableReadCarveOuts(input: {
  homeDir: string;
  cliId: string;
  resolvedBin: string;
}): string[] {
  const h = input.homeDir.replace(/\/+$/, '');
  const bin = normalizeIsolationPath(input.resolvedBin);
  if (!bin) return [];
  if (input.cliId === 'codex') {
    const standaloneRoot = `${h}/.codex/packages/standalone`;
    if (bin !== standaloneRoot && !bin.startsWith(`${standaloneRoot}/`)) return [];
    return [standaloneRoot];
  }
  if (input.cliId === 'qodercli') {
    const qoderBinRoot = `${h}/.qoder/bin`;
    if (!bin.startsWith(`${qoderBinRoot}/`)) return [];
    return [qoderBinRoot];
  }
  return [];
}

function pathCovers(ancestor: string, descendant: string): boolean {
  return descendant === ancestor || descendant.startsWith(`${ancestor}/`);
}

function pathsOverlap(a: string, b: string): boolean {
  return pathCovers(a, b) || pathCovers(b, a);
}

/**
 * Compute the parent-canonicalized leaf path for `rawPath` (without lexically
 * folding `..` before kernel-style symlink resolution of the parent). Used to
 * keep a symlink alias (e.g. `~/.qoder` -> `dotfiles/qoder`) in the deny set
 * alongside its canonical target.
 */
function resolveParentCanonicalLeafPath(rawPath: string, label: string): string | null {
  const trimmed = rawPath.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  const leaf = basename(trimmed);
  if (!leaf || leaf === '.' || leaf === '..') return null;
  const parentRaw = trimmed.includes('/') ? (dirname(trimmed) || '/') : '.';
  const canonicalParent = resolvePathThroughSymlinksOrNearest(parentRaw, label);
  return canonicalParent ? normalizeIsolationPath(join(canonicalParent, leaf)) : null;
}

/**
 * Reject Qoder host-root layouts that cannot be masked without either dropping
 * the deny (filesystem root), masking the project itself (host root equals or
 * contains workingDir), or colliding with the bot's isolated Qoder home (host
 * root equals, contains, or is contained by isolatedQoderDir). A host root
 * BELOW workingDir is the intentional white-in-black layout (default ~/.qoder
 * under workingDir=~) and stays valid. Both lexical and symlink-resolved
 * canonical paths (including dangling symlinks) are checked so a symlink
 * cannot turn into a filesystem root, working-dir ancestor, or isolated home.
 */
export function assertQoderReadIsolationLayout(input: {
  hostQoderDir: string;
  workingDir?: string;
  isolatedQoderDir?: string;
}): void {
  const label = 'Qoder read-isolation layout';
  const rawHost = input.hostQoderDir.trim();
  if (!rawHost) {
    throw new Error('[read-isolation] QODER_CONFIG_DIR must name a non-root directory');
  }
  const refuse = (detail: string): never => {
    throw new Error(`[read-isolation] refusing ${label}: ${detail}`);
  };
  const hostAbs = resolve(rawHost);
  if (dirname(hostAbs) === hostAbs) {
    refuse(`QODER_CONFIG_DIR=${JSON.stringify(hostAbs)} is the filesystem root; choose a dedicated directory`);
  }

  const canonicalHost = resolvePathThroughSymlinksOrNearest(rawHost, label) ?? hostAbs;
  if (dirname(canonicalHost) === canonicalHost) {
    refuse(`QODER_CONFIG_DIR resolves to filesystem root ${JSON.stringify(canonicalHost)}`);
  }

  const hostLinkPath = resolveParentCanonicalLeafPath(rawHost, label);
  if (hostLinkPath && dirname(hostLinkPath) === hostLinkPath) {
    refuse(`QODER_CONFIG_DIR resolves to filesystem root ${JSON.stringify(hostLinkPath)}`);
  }

  if (input.workingDir !== undefined) {
    const workAbs = resolve(input.workingDir);
    const canonicalWork = resolvePathThroughSymlinksOrNearest(input.workingDir, label) ?? workAbs;
    if (
      pathCovers(hostAbs, workAbs)
      || pathCovers(canonicalHost, canonicalWork)
      || (hostLinkPath !== null && pathCovers(hostLinkPath, canonicalWork))
    ) {
      refuse(
        `QODER_CONFIG_DIR=${JSON.stringify(canonicalHost)} equals or contains workingDir ${JSON.stringify(canonicalWork)}; `
        + 'masking it would hide the project. Move the Qoder host config below the working dir or outside it',
      );
    }
  }

  if (input.isolatedQoderDir !== undefined) {
    const rawIso = input.isolatedQoderDir.trim();
    if (rawIso) {
      const isoAbs = resolve(rawIso);
      const canonicalIso = resolvePathThroughSymlinksOrNearest(rawIso, label) ?? isoAbs;
      if (
        pathsOverlap(hostAbs, isoAbs)
        || pathsOverlap(canonicalHost, canonicalIso)
        || (hostLinkPath !== null && pathsOverlap(hostLinkPath, canonicalIso))
      ) {
        refuse(
          `QODER_CONFIG_DIR=${JSON.stringify(canonicalHost)} overlaps isolated Qoder home ${JSON.stringify(canonicalIso)}; `
          + 'masking the host root would break or expose per-bot isolation',
        );
      }
    }
  }
}

export interface QoderReadIsolationPlan {
  /** Canonical per-bot Qoder config directory (`<BOT_HOME>/qoder`). */
  isolatedConfigDir: string;
  /** Spawn environment override (`{ QODER_CONFIG_DIR: isolatedConfigDir }`). */
  env: Record<string, string>;
  /** Canonical host `~/.qoder` directory to mask on Linux bwrap & macOS Seatbelt. */
  hostQoderDir: string | null;
  /** Verified read-only `<canonicalHostQoder>/bin` carve-out path, or `null`. */
  binCarveOutPath: string | null;
  /** Host paths to deny under both Linux bwrap and macOS Seatbelt. */
  denyPaths: string[];
  /** Verified read-only executable carve-outs beneath `hostQoderDir`. */
  readOnlyCarveOutPaths: string[];
}

/**
 * Resolve the per-bot Qoder read-isolation plan:
 * - redirects `QODER_CONFIG_DIR` to `<BOT_HOME>/qoder` (canonicalized),
 * - validates the host root against `/`, `workingDir`, and `<BOT_HOME>/qoder`,
 * - masks the canonical host `~/.qoder` directory (and parent-canonicalized
 *   symlink path if host `~/.qoder` is a symlink), and
 * - calls `resolveQoderBinCarveOutPath(rawQoderBin, canonicalHostQoder)` so a
 *   host `qodercli` binary installed inside `~/.qoder/bin/...` stays executable
 *   read-only while `.auth/`, `projects/`, `settings.json`, and `history.jsonl`
 *   remain 100% invisible.
 */
export function resolveQoderReadIsolationPlan(input: {
  botHome: string;
  hostQoderDir?: string;
  rawQoderBin?: string;
  workingDir?: string;
}): QoderReadIsolationPlan {
  const label = 'Qoder read-isolation layout';
  const rawIsolated = isolatedQoderConfigDir(input.botHome);
  const isolatedConfigDir = resolvePathThroughSymlinksOrNearest(rawIsolated, label) ?? rawIsolated;
  const rawHostQoder = input.hostQoderDir ?? hostQoderConfigDir();
  assertQoderReadIsolationLayout({
    hostQoderDir: rawHostQoder,
    workingDir: input.workingDir,
    isolatedQoderDir: isolatedConfigDir,
  });
  const trimmedHostQoder = rawHostQoder.trim();
  const canonicalHostQoder = resolvePathThroughSymlinksOrNearest(trimmedHostQoder, label);
  // If host `~/.qoder` itself is a symlink (e.g. dotfiles symlink to another dir),
  // also deny the parent-canonicalized symlink path under `$HOME` so a broad
  // `workingDir=~` grant cannot unlink/replace the host symlink.
  const hostQoderLinkPath = resolveParentCanonicalLeafPath(trimmedHostQoder, label);
  const denyPaths = dedupe(
    [canonicalHostQoder, hostQoderLinkPath].filter((p): p is string => !!p),
  );
  const binCarveOutPath = input.rawQoderBin
    ? resolveQoderBinCarveOutPath(input.rawQoderBin, canonicalHostQoder ?? trimmedHostQoder)
    : null;
  const normalizedCarveOut = binCarveOutPath ? normalizeIsolationPath(binCarveOutPath) : null;
  const verifiedCarveOut = canonicalHostQoder
    && normalizedCarveOut
    && normalizedCarveOut.startsWith(`${canonicalHostQoder}/`)
    ? normalizedCarveOut
    : null;

  return {
    isolatedConfigDir,
    env: buildQoderIsolatedEnv(isolatedConfigDir),
    hostQoderDir: canonicalHostQoder,
    binCarveOutPath: verifiedCarveOut,
    denyPaths,
    readOnlyCarveOutPaths: verifiedCarveOut ? [verifiedCarveOut] : [],
  };
}

/**
 * Emit Linux `bwrap` isolation arguments for Qoder CLI:
 * masks host `~/.qoder` with `--tmpfs` FIRST, selectively re-binds ONLY the
 * verified `~/.qoder/bin` carve-out read-only STRICTLY AFTER the `--tmpfs`
 * mask, re-seals the `~/.qoder` tmpfs read-only (`--remount-ro`), and sets
 * `QODER_CONFIG_DIR=<BOT_HOME>/qoder`.
 */
export function buildQoderBwrapIsolationArgs(
  plan: Pick<QoderReadIsolationPlan, 'isolatedConfigDir' | 'hostQoderDir' | 'binCarveOutPath'>,
): string[] {
  const args: string[] = [];
  const host = plan.hostQoderDir ? normalizeIsolationPath(plan.hostQoderDir) : null;
  const carve = plan.binCarveOutPath ? normalizeIsolationPath(plan.binCarveOutPath) : null;
  if (host) {
    args.push('--tmpfs', host);
    if (carve && carve.startsWith(`${host}/`)) {
      args.push('--ro-bind', carve, carve);
    }
    args.push('--remount-ro', host);
  }
  const isolated = normalizeIsolationPath(plan.isolatedConfigDir) ?? plan.isolatedConfigDir;
  args.push('--setenv', QODER_CONFIG_DIR_ENV, isolated);
  return args;
}

/**
 * Emit macOS Seatbelt rules for Qoder CLI read isolation (last-match-wins):
 * denies read+write of host `~/.qoder`, then when `binCarveOutPath` is present
 * grants literal metadata traversal on host `~/.qoder` plus read+exec-only
 * access on `<canonicalHostQoder>/bin`.
 */
export function buildQoderSeatbeltRules(
  plan: Pick<QoderReadIsolationPlan, 'hostQoderDir' | 'binCarveOutPath'>,
): string[] {
  const normalizedHost = plan.hostQoderDir ? normalizeIsolationPath(plan.hostQoderDir) : null;
  if (!normalizedHost) return [];
  const normalizedCarve = plan.binCarveOutPath ? normalizeIsolationPath(plan.binCarveOutPath) : null;
  const esc = (p: string) => p.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const host = esc(normalizedHost);
  const rules = [`(deny file-read* file-write* (subpath "${host}"))`];
  if (normalizedCarve && normalizedCarve.startsWith(`${normalizedHost}/`)) {
    const carve = esc(normalizedCarve);
    rules.push(`(allow file-read-metadata (literal "${host}"))`);
    rules.push(`(allow file-read* process-exec* (subpath "${carve}"))`);
    rules.push(`(deny file-write* (subpath "${carve}"))`);
  }
  return rules;
}

/**
 * Whether the Qoder read-isolation REDIRECT is enabled on this platform.
 * Qoder's per-bot home provisioning pins directories through Linux
 * `/proc/self/fd` descriptors (see `services/qoder-isolated-home.ts`
 * `openPinnedDirectory`); the Darwin anchor is not implemented and
 * provisioning fails closed there. Until the macOS path is implemented and
 * verified on a Mac, the Qoder redirect is Linux-only — on Darwin Qoder keeps
 * the released generic-sandbox behavior instead of crashing at provisioning.
 * The Seatbelt rule builders above stay platform-pure and are tested so the
 * Darwin enablement is a gate flip plus the anchor work. Other CLIs are
 * unaffected.
 */
export function qoderReadIsolationRedirectSupported(cliId: string, platform: NodeJS.Platform): boolean {
  return cliId !== 'qodercli' || platform === 'linux';
}

/**
 * Compose the deny/carve sets for a Qoder spawn when the operator's effective
 * `QODER_CONFIG_DIR` (a custom host root) differs from the default `~/.qoder`.
 * Both roots are masked, and the verified read-only `bin` carve is resolved
 * against each root: the qoder binary may be installed under the default
 * `~/.qoder/bin` while the config/data root is customized. Deduped; the worker
 * consumes only the two path arrays.
 */
export function resolveQoderSpawnIsolationRoots(input: {
  botHome: string;
  hostQoderDir: string;
  defaultHostQoderDir: string;
  rawQoderBin?: string;
  workingDir?: string;
}): { denyPaths: string[]; readOnlyCarveOutPaths: string[] } {
  const plans = [
    resolveQoderReadIsolationPlan({
      botHome: input.botHome,
      hostQoderDir: input.hostQoderDir,
      rawQoderBin: input.rawQoderBin,
      workingDir: input.workingDir,
    }),
    resolveQoderReadIsolationPlan({
      botHome: input.botHome,
      hostQoderDir: input.defaultHostQoderDir,
      rawQoderBin: input.rawQoderBin,
      workingDir: input.workingDir,
    }),
  ];
  return {
    denyPaths: [...new Set(plans.flatMap(plan => plan.denyPaths))],
    readOnlyCarveOutPaths: [...new Set(plans.flatMap(plan => plan.readOnlyCarveOutPaths))],
  };
}

const MAX_ISOLATION_SYMLINK_HOPS = 40;

/**
 * Resolve `rawPath` through symlinks with KERNEL-style `..` semantics,
 * without throwing when the final path does not exist (the deepest existing
 * resolved prefix is kept and the non-existent tail appended). Unlike
 * `path.resolve`, a `..` inside a symlink target is applied AFTER the
 * target's own symlink components are expanded — e.g. a link
 * `HOME/.atomcode -> links/../atomcode` with `HOME/links -> /srv/dotfiles/config`
 * resolves to `/srv/dotfiles/atomcode`, not the lexically folded
 * `HOME/atomcode`. Follows dangling symlinks (their target components are
 * expanded too), and fails closed on:
 * - symlink loops / excessive hops (`ELOOP`),
 * - `..` traversal after a missing or non-directory component (`ENOENT`/`ENOTDIR`,
 *   which would otherwise lexically fold `nonexistent/../link` and skip symlink
 *   expansion on `link`), and
 * - uninspectable components (e.g. `EACCES` on a `0o000` intermediate directory),
 *   never silently truncating the remaining path queue.
 * Returns null only for blank input; callers fall back to the lexical path.
 */
export function resolvePathThroughSymlinksOrNearest(
  rawPath: string,
  label: string,
  baseCwd: string = process.cwd(),
): string | null {
  if (!rawPath || !rawPath.trim()) return null;
  const startSegments = rawPath.startsWith('/')
    ? rawPath.split('/').filter(Boolean)
    : baseCwd.split('/').filter(Boolean).concat(rawPath.split('/').filter(Boolean));
  // Segment work queue. `canonical` is the realpath of the resolved existing
  // directory prefix ('' = filesystem root). `..` pops that prefix, matching
  // kernel path walking after symlink expansion.
  let queue = startSegments;
  let canonical = '';
  let symlinkHops = 0;
  let steps = 0;
  while (queue.length > 0) {
    if (++steps > 20_000) {
      throw new Error(`[read-isolation] refusing ${label}: path resolution did not converge at ${JSON.stringify(rawPath)}`);
    }
    const seg = queue.shift()!;
    if (seg === '.') continue;
    if (seg === '..') {
      canonical = canonical ? dirname(canonical) : '';
      continue;
    }
    const candidate = join(canonical || '/', seg);
    let st: ReturnType<typeof lstatSync> | undefined;
    try {
      st = lstatSync(candidate);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') {
        throw new Error(`[read-isolation] refusing ${label}: symlink loop at ${JSON.stringify(candidate)}`);
      }
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        // Parent traversal after a missing or non-directory component cannot
        // be resolved with kernel semantics: lexically folding `nonexistent/..`
        // via path.join would skip symlink expansion on whatever follows `..`
        // (e.g. `nonexistent/../secret-link`). Fail closed.
        if (queue.includes('..')) {
          throw new Error(
            `[read-isolation] refusing ${label}: parent traversal after ${code} at ${JSON.stringify(candidate)}`,
          );
        }
        // This component (or a file parent) cannot be looked up: the remaining
        // segments are a non-existent/lexical tail under the resolved prefix.
        const combined = join(canonical || '/', seg, ...queue);
        return dirname(combined) === combined ? combined : (normalizeIsolationPath(combined) ?? combined);
      }
      // Other stat errors (EACCES, EPERM, EIO, …): fail closed rather than
      // dropping the remaining queue or returning a lexical nearest path.
      const detail = code ?? (error instanceof Error ? error.message : String(error));
      throw new Error(
        `[read-isolation] refusing ${label}: cannot inspect path component ${JSON.stringify(candidate)} (${detail})`,
      );
    }
    if (st.isSymbolicLink()) {
      symlinkHops += 1;
      if (symlinkHops > MAX_ISOLATION_SYMLINK_HOPS) {
        throw new Error(`[read-isolation] refusing ${label}: too many symlink levels at ${JSON.stringify(candidate)}`);
      }
      let target: string;
      try {
        target = readlinkSync(candidate);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const detail = code ?? (error instanceof Error ? error.message : String(error));
        throw new Error(
          `[read-isolation] refusing ${label}: cannot read symlink ${JSON.stringify(candidate)} (${detail})`,
        );
      }
      const targetSegments = target.split('/').filter(part => part.length > 0);
      if (target.startsWith('/')) {
        // An absolute target restarts the walk at the filesystem root.
        canonical = '';
        queue = [...targetSegments, ...queue];
      } else {
        // A relative target is resolved against the current resolved directory;
        // its own `..` segments are processed by the same component walk.
        queue = [...targetSegments, ...queue];
      }
      continue;
    }
    if (!st.isDirectory() && queue.includes('..')) {
      throw new Error(
        `[read-isolation] refusing ${label}: parent traversal after ENOTDIR at ${JSON.stringify(candidate)}`,
      );
    }
    // Existing non-symlink component: advance the canonical real prefix.
    try {
      canonical = realpathSync(candidate);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') {
        throw new Error(`[read-isolation] refusing ${label}: symlink loop at ${JSON.stringify(candidate)}`);
      }
      const detail = code ?? (error instanceof Error ? error.message : String(error));
      throw new Error(
        `[read-isolation] refusing ${label}: cannot canonicalize path component ${JSON.stringify(candidate)} (${detail})`,
      );
    }
  }
  const resolved = canonical || '/';
  return dirname(resolved) === resolved ? resolved : (normalizeIsolationPath(resolved) ?? resolved);
}

/**
 * Reject AtomCode host-root layouts that cannot be safely denied without either
 * dropping the deny (filesystem root), hiding the project (host root equals or
 * contains workingDir), or colliding with the bot's isolated AtomCode home
 * (host root equals, contains, or is contained by isolatedAtomcodeDir).
 * A host root BELOW workingDir is the intentional white-in-black layout
 * (default `~/.atomcode` under `workingDir=~`) and stays valid.
 * Both lexical and symlink-resolved canonical paths (including dangling
 * symlinks) are checked so a symlink cannot escape into `/`, `workingDir`, or
 * `isolatedAtomcodeDir`.
 */
export function assertAtomcodeReadIsolationLayout(input: {
  hostAtomcodeDir: string;
  workingDir?: string;
  isolatedAtomcodeDir?: string;
}): void {
  const label = 'AtomCode read-isolation layout';
  const rawHost = input.hostAtomcodeDir.trim();
  if (!rawHost) {
    throw new Error('[read-isolation] ATOMCODE_HOME must name a non-root directory');
  }
  const refuse = (detail: string): never => {
    throw new Error(`[read-isolation] refusing ${label}: ${detail}`);
  };
  const hostAbs = resolve(rawHost);
  if (dirname(hostAbs) === hostAbs) {
    refuse(`ATOMCODE_HOME=${JSON.stringify(hostAbs)} is the filesystem root; choose a dedicated directory`);
  }

  const canonicalHost = resolvePathThroughSymlinksOrNearest(rawHost, label) ?? hostAbs;
  if (dirname(canonicalHost) === canonicalHost) {
    refuse(`ATOMCODE_HOME resolves to filesystem root ${JSON.stringify(canonicalHost)}`);
  }

  const hostLinkPath = resolveParentCanonicalLeafPath(rawHost, label);
  if (hostLinkPath && dirname(hostLinkPath) === hostLinkPath) {
    refuse(`ATOMCODE_HOME resolves to filesystem root ${JSON.stringify(hostLinkPath)}`);
  }

  if (input.workingDir !== undefined) {
    const workAbs = resolve(input.workingDir);
    const canonicalWork = resolvePathThroughSymlinksOrNearest(input.workingDir, label) ?? workAbs;
    if (
      pathCovers(hostAbs, workAbs)
      || pathCovers(canonicalHost, canonicalWork)
      || (hostLinkPath !== null && pathCovers(hostLinkPath, canonicalWork))
    ) {
      refuse(
        `ATOMCODE_HOME=${JSON.stringify(canonicalHost)} equals or contains workingDir ${JSON.stringify(canonicalWork)}; `
        + 'masking it would hide the project. Move the AtomCode host data dir below the working dir or outside it',
      );
    }
  }

  if (input.isolatedAtomcodeDir !== undefined) {
    const rawIso = input.isolatedAtomcodeDir.trim();
    if (rawIso) {
      const isoAbs = resolve(rawIso);
      const canonicalIso = resolvePathThroughSymlinksOrNearest(rawIso, label) ?? isoAbs;
      if (
        pathsOverlap(hostAbs, isoAbs)
        || pathsOverlap(canonicalHost, canonicalIso)
        || (hostLinkPath !== null && pathsOverlap(hostLinkPath, canonicalIso))
      ) {
        refuse(
          `ATOMCODE_HOME=${JSON.stringify(canonicalHost)} overlaps isolated AtomCode home ${JSON.stringify(canonicalIso)}; `
          + 'masking the host root would break or expose per-bot isolation',
        );
      }
    }
  }
}

export interface AtomcodeReadIsolationPlan {
  /** Canonical per-bot AtomCode home directory (`<BOT_HOME>/atomcode`). */
  isolatedAtomcodeDir: string;
  /** Canonical host AtomCode directory to mask on Linux bwrap & macOS Seatbelt. */
  hostAtomcodeDir: string | null;
  /** Host paths to deny under both Linux bwrap and macOS Seatbelt. */
  denyPaths: string[];
}

/**
 * Resolve the per-bot AtomCode read-isolation plan:
 * - validates the host root against `/`, `workingDir`, and `<BOT_HOME>/atomcode`,
 * - computes canonicalized and parent-canonicalized leaf deny paths (without
 *   throwing when the host dir does not exist yet), so both a symlinked
 *   `~/.atomcode` entry and its canonical target are denied under `bwrap` and
 *   macOS Seatbelt while `<BOT_HOME>/atomcode` stays readable/writable.
 */
export function resolveAtomcodeReadIsolationPlan(input: {
  botHome: string;
  hostAtomcodeDir: string;
  workingDir?: string;
}): AtomcodeReadIsolationPlan {
  const label = 'AtomCode read-isolation layout';
  const rawIsolated = join(input.botHome, 'atomcode');
  const isolatedAtomcodeDir = resolvePathThroughSymlinksOrNearest(rawIsolated, label) ?? rawIsolated;
  assertAtomcodeReadIsolationLayout({
    hostAtomcodeDir: input.hostAtomcodeDir,
    workingDir: input.workingDir,
    isolatedAtomcodeDir,
  });
  const rawHost = input.hostAtomcodeDir.trim();
  const canonicalHost = resolvePathThroughSymlinksOrNearest(rawHost, label);
  const hostLinkPath = resolveParentCanonicalLeafPath(rawHost, label);
  const denyPaths = dedupe(
    [canonicalHost, hostLinkPath].filter((p): p is string => !!p),
  );
  return {
    isolatedAtomcodeDir,
    hostAtomcodeDir: canonicalHost,
    denyPaths,
  };
}

/**
 * Compose the mandatory deny set for an AtomCode spawn when the operator's
 * effective `ATOMCODE_HOME` (a custom host root) differs from the default
 * `~/.atomcode`. Both roots are validated and masked under Linux bwrap and
 * macOS Seatbelt; the bot's own `<BOT_HOME>/atomcode` is never denied.
 */
export function resolveAtomcodeSpawnIsolationRoots(input: {
  botHome: string;
  hostAtomcodeDir: string;
  defaultHostAtomcodeDir: string;
  workingDir?: string;
}): { isolatedAtomcodeDir: string; denyPaths: string[] } {
  const primary = resolveAtomcodeReadIsolationPlan({
    botHome: input.botHome,
    hostAtomcodeDir: input.hostAtomcodeDir,
    workingDir: input.workingDir,
  });
  const fallback = resolveAtomcodeReadIsolationPlan({
    botHome: input.botHome,
    hostAtomcodeDir: input.defaultHostAtomcodeDir,
    workingDir: input.workingDir,
  });
  return {
    isolatedAtomcodeDir: primary.isolatedAtomcodeDir,
    denyPaths: dedupe([...primary.denyPaths, ...fallback.denyPaths]),
  };
}

/**
 * Keep only deny paths that Linux bwrap can realize as a bind mask. A deny
 * leaf that is itself a symlink cannot be masked with `--ro-bind`: bwrap
 * resolves the leaf symlink while creating the mountpoint and fails with
 * ENOENT when the target is not a mountpoint in the fresh tmpfs root
 * (reproduced with a dotfiles symlink `~/.atomcode -> <dir outside HOME>`:
 * `Can't create file at .../.atomcode: No such file or directory`).
 * The canonical target entry in the same deny set seals the real content:
 * when an exposed tree reaches the target it is masked directly; otherwise
 * the absolute link dangles inside the namespace and deny-by-default hides
 * it (verified with real bwrap: reads through both the link and the
 * canonical path fail). Real directories and not-yet-existing paths are
 * kept — the worker pre-creates their mountpoints. macOS Seatbelt consumes
 * the full set as string rules and creates no mounts, so callers filter
 * only on Linux.
 */
export function filterLinuxBwrapMaskPaths(paths: readonly string[]): string[] {
  const out: string[] = [];
  for (const p of paths) {
    try {
      if (lstatSync(p).isSymbolicLink()) continue;
    } catch {
      // Absent leaf: directory-shaped mask; prepareDirectSandbox creates it.
    }
    out.push(p);
  }
  return out;
}

/**
 * Remove user-supplied sandboxPaths ALLOW entries (readWrite/readOnly) that
 * reopen a path inside a mandatory CLI host-root seal. The policy compiler
 * resolves nested rules deepest-prefix-wins, so an explicit user grant on
 * `~/.atomcode/auth.toml` or a `sessions/` subtree would otherwise host a
 * nested bind through the root deny and expose the host credential (R2 P1).
 * Ancestor grants (e.g. readWrite on the parent of the sealed root) are
 * retained: the deeper seal deny still wins for the root itself.
 */
export function filterUserAllowPathsUnderSealRoots(
  userPaths: readonly string[],
  sealRoots: readonly string[],
): string[] {
  if (sealRoots.length === 0) return [...userPaths];
  const effectiveRoots = dedupe(sealRoots.flatMap(root => {
    const out: string[] = [];
    const lexical = normalizeIsolationPath(root);
    if (lexical) out.push(lexical);
    const resolved = resolvePathThroughSymlinksOrNearest(root, 'seal root');
    if (resolved) out.push(resolved);
    return out;
  }));
  return userPaths.filter(p => {
    const lexical = normalizeIsolationPath(p);
    if (lexical && effectiveRoots.some(root => pathCovers(root, lexical))) return false;
    let resolved: string | null;
    try {
      resolved = resolvePathThroughSymlinksOrNearest(p, 'sandboxPaths allow entry');
    } catch {
      // Uninspectable or traversal-ambiguous allow entry (e.g. EACCES, ELOOP,
      // nonexistent/..): fail closed by dropping the allow entry.
      return false;
    }
    if (resolved && effectiveRoots.some(root => pathCovers(root, resolved))) return false;
    return true;
  });
}

/** Host device-authority files must never be visible to a chat-driven CLI.
 * New credentials live below DEVICE_AUTHORITY_DIRECTORY; the exact legacy
 * files remain covered for upgrades from older layouts. */
export const HOST_DEVICE_CREDENTIAL_FILES = [
  'platform.json',
  DEVICE_CREDENTIAL_FILE,
  DEVICE_ENROLLMENT_JOURNAL_FILE,
] as const;
export const DEVICE_CREDENTIAL_ISOLATION_MARKER_BASENAME = '.device-credential-isolation';

function hostDeviceAuthorityPaths(root: string): string[] {
  return [
    `${root}/${DEVICE_AUTHORITY_DIRECTORY}`,
    `${root}/antigravity-accounts`,
    ...HOST_DEVICE_CREDENTIAL_FILES.map(file => `${root}/${file}`),
  ];
}

/** Fixed host marker; deliberately independent of SESSION_DATA_DIR and child env. */
export function deviceCredentialIsolationMarkerPath(homeDir: string): string {
  return `${homeDir.replace(/\/+$/, '')}/.botmux/${DEVICE_CREDENTIAL_ISOLATION_MARKER_BASENAME}`;
}

/** Match current atomic-write sidecars and legacy backups as well as the
 * dedicated authority directory. */
export function isCredentialIsolationReservedBasename(name: string): boolean {
  return name === DEVICE_AUTHORITY_DIRECTORY
    || name === DEVICE_CREDENTIAL_ISOLATION_MARKER_BASENAME
    || name.startsWith(`${DEVICE_CREDENTIAL_ISOLATION_MARKER_BASENAME}.`)
    || HOST_DEVICE_CREDENTIAL_FILES.some(file => name === file || name.startsWith(`${file}.`));
}

export function credentialIsolationRequired(input: {
  markerExists: boolean;
  deviceCredentialExists: boolean;
  protectedHomePaths?: readonly string[];
}): boolean {
  return input.markerExists || input.deviceCredentialExists || !!input.protectedHomePaths?.length;
}

export type CredentialOnlyIsolationGate =
  | { required: false; mode: 'off' }
  | { required: true; mode: 'remote-bypass' }
  | { required: true; mode: 'covered' }
  | { required: true; mode: 'seatbelt' | 'bwrap' }
  | { required: true; mode: 'blocked'; failClosedReason: string };

/** Mandatory device-credential isolation is independent of the optional bot
 * sandbox toggle: once enrolled, every local child must be confined.
 *
 * Threat model / known boundary: this isolation (credential-only included)
 * keeps an agent from INADVERTENTLY reading device credentials. It is not a
 * code-integrity boundary against a malicious agent. A credential-only pane
 * has `/` writable, so it can modify this install's built CLI (`dist/cli.js`)
 * and its dependencies; the host relay watcher re-executes that CLI outside
 * the pane, and the daemon executes the same files on its next worker/CLI
 * spawn. That held before the relay existed — the relay adds no capability.
 * Code-integrity needs the full file sandbox (read-only install tree) or a
 * remote backend. See docs/file-sandbox.md「仅凭据隔离」. */
export function evaluateCredentialOnlyIsolationGate(input: {
  markerExists: boolean;
  deviceCredentialExists: boolean;
  protectedHomePaths?: readonly string[];
  remoteBackend: boolean;
  platform: string;
  mechanismAvailable: boolean;
  fullIsolationCoversCredentials: boolean;
}): CredentialOnlyIsolationGate {
  const required = credentialIsolationRequired(input);
  if (!required) return { required: false, mode: 'off' };
  if (input.remoteBackend) return { required: true, mode: 'remote-bypass' };
  if (input.fullIsolationCoversCredentials) return { required: true, mode: 'covered' };
  if (input.platform !== 'darwin' && input.platform !== 'linux') {
    return {
      required: true,
      mode: 'blocked',
      failClosedReason: `credential isolation unsupported on ${input.platform}`,
    };
  }
  if (!input.mechanismAvailable) {
    return {
      required: true,
      mode: 'blocked',
      failClosedReason: input.platform === 'darwin'
        ? 'sandbox-exec is unavailable'
        : 'bubblewrap is unavailable',
    };
  }
  return { required: true, mode: input.platform === 'darwin' ? 'seatbelt' : 'bwrap' };
}

export interface CredentialIsolationContext {
  homeDir: string;
  botmuxHome: string;
  defaultBotmuxHome?: string;
}

function escapeForRegex(p: string): string {
  return p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Legacy credential-only Seatbelt/bwrap rule shape. Full fs-policy sessions
 * consume the same authority paths through buildFsPolicy instead. */
export function buildCredentialIsolationRules(
  ctx: CredentialIsolationContext,
  protectedPaths: readonly string[] = [],
): {
  roots: string[];
  denyPaths: string[];
  denyRegexes: string[];
  denyWritePaths: string[];
  denyWriteRegexes: string[];
  denyWriteLiterals: string[];
} {
  const h = ctx.homeDir.replace(/\/+$/, '');
  const bh = ctx.botmuxHome.replace(/\/+$/, '');
  const defaultBh = (ctx.defaultBotmuxHome ?? `${h}/.botmux`).replace(/\/+$/, '');
  const roots = dedupe([defaultBh, bh]);
  const credentialPaths = roots.flatMap(hostDeviceAuthorityPaths);
  const markerPath = `${defaultBh}/${DEVICE_CREDENTIAL_ISOLATION_MARKER_BASENAME}`;
  const protectedHomePaths = dedupe(protectedPaths
    .map(normalizeIsolationPath)
    .filter((path): path is string => !!path && path.startsWith(`${h}/`)));
  const denyRegexes = roots.flatMap(root =>
    HOST_DEVICE_CREDENTIAL_FILES.map(file =>
      `^${escapeForRegex(root)}/${escapeForRegex(file)}(?:\\.|$)`));
  denyRegexes.push(
    `^${escapeForRegex(defaultBh)}/${escapeForRegex(DEVICE_CREDENTIAL_ISOLATION_MARKER_BASENAME)}(?:\\.|$)`,
    ...protectedHomePaths.map(path => `^${escapeForRegex(path)}(?:\\.|$)`),
  );
  return {
    roots,
    denyPaths: dedupe([...credentialPaths, markerPath, ...protectedHomePaths]),
    denyRegexes: dedupe(denyRegexes),
    denyWritePaths: dedupe([...credentialPaths, markerPath, ...protectedHomePaths]),
    denyWriteRegexes: dedupe(denyRegexes),
    denyWriteLiterals: roots,
  };
}

/**
 * Decide whether read isolation is enabled for a session, or fail-closed.
 * Pure: the caller resolves the impure inputs. This is the SINGLE decision
 * point — the worker computes it once and uses it for BOT_HOME redirection,
 * provisioning, and the Seatbelt wrapper alike.
 *  - not configured → `{ enabled: false }` (no error).
 *  - configured but unenforceable → `{ enabled: false, failClosedReason }` — the
 *    caller MUST refuse to start the session rather than run unisolated.
 *  - all satisfied → `{ enabled: true }`.
 */
export function evaluateReadIsolationGate(opts: {
  configured: boolean;
  adapterSupports: boolean;
  wrapperCliSet: boolean;
  /** process.platform — read isolation is enforced by macOS Seatbelt (sandbox-exec)
   *  OR Linux bwrap masks; unsupported elsewhere (fail-closed rather than run
   *  unisolated). NOTE: on Linux the masks ride the bwrap file sandbox, so the caller
   *  must ensure the sandbox is on (see readIsoConfigured in worker.ts). */
  platform: string;
  /** SESSION_DATA_DIR present (BOT_HOME + profile paths derive from it). */
  sessionDataDirSet: boolean;
}): { enabled: boolean; failClosedReason?: string } {
  if (!opts.configured) return { enabled: false };
  if (!opts.adapterSupports)
    return { enabled: false, failClosedReason: 'the CLI adapter does not support read isolation' };
  if (opts.wrapperCliSet)
    return { enabled: false, failClosedReason: 'wrapperCli strips the CLI spawn args, read isolation cannot be enforced' };
  if (opts.platform !== 'darwin' && opts.platform !== 'linux')
    return { enabled: false, failClosedReason: `read isolation unsupported on ${opts.platform}` };
  if (!opts.sessionDataDirSet)
    return { enabled: false, failClosedReason: 'missing SESSION_DATA_DIR' };
  return { enabled: true };
}

/** Legacy allow-default profile retained only for mandatory credential-only
 * confinement when the full fs-policy sandbox is disabled. */
export function buildSeatbeltProfile(
  denyPaths: string[],
  allowPaths: string[] = [],
  finalDenyPaths: string[] = [],
  traverseDirs: string[] = [],
  denyRegexes: string[] = [],
  writeSandbox?: {
    allowWritePaths: string[];
    allowWriteRegexes?: string[];
    denyWritePaths: string[];
    denyWriteRegexes?: string[];
  },
  protectedWrites?: {
    denyWritePaths: string[];
    denyWriteRegexes?: string[];
    denyWriteLiterals?: string[];
  },
): string {
  const esc = (p: string) => p.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const escRe = (r: string) => r.replace(/"/g, '.');
  const lines = ['(version 1)', '(allow default)'];
  for (const p of denyPaths) lines.push(`(deny file-read* (subpath "${esc(p)}"))`);
  for (const r of denyRegexes) lines.push(`(deny file-read* (regex #"${escRe(r)}"))`);
  for (const p of traverseDirs) lines.push(`(allow file-read-metadata (literal "${esc(p)}"))`);
  for (const p of allowPaths) lines.push(`(allow file-read* (subpath "${esc(p)}"))`);
  for (const p of finalDenyPaths) lines.push(`(deny file-read* (subpath "${esc(p)}"))`);
  if (writeSandbox) {
    lines.push('(deny file-write* (subpath "/"))');
    for (const p of writeSandbox.allowWritePaths) lines.push(`(allow file-write* (subpath "${esc(p)}"))`);
    for (const r of writeSandbox.allowWriteRegexes ?? []) lines.push(`(allow file-write* (regex #"${escRe(r)}"))`);
    for (const p of writeSandbox.denyWritePaths) lines.push(`(deny file-write* (subpath "${esc(p)}"))`);
    for (const r of writeSandbox.denyWriteRegexes ?? []) lines.push(`(deny file-write* (regex #"${escRe(r)}"))`);
  }
  for (const p of protectedWrites?.denyWritePaths ?? []) {
    lines.push(`(deny file-write* (subpath "${esc(p)}"))`);
  }
  for (const r of protectedWrites?.denyWriteRegexes ?? []) {
    lines.push(`(deny file-write* (regex #"${escRe(r)}"))`);
  }
  for (const p of protectedWrites?.denyWriteLiterals ?? []) {
    lines.push(`(deny file-write* (literal "${esc(p)}"))`);
  }
  return lines.join('\n') + '\n';
}

// A marker records which confinement capabilities are attached to the live
// process. Credential-only panes must cold-spawn when a full sandbox is enabled.
//
// BUMP THIS whenever the START-TIME sandbox contract of an isolated CLI changes
// in a way a still-running process cannot satisfy — warm reattach preserves the
// live process + its original bwrap mounts/env untouched, so a new mount/env the
// reattach path relies on but the old process lacks makes reattach unsafe.
//   · 7 → 8 (#709): isolated CLIs must carry host-injected BOTMUX_READ_ISOLATION
//     / BOTMUX_API_ONLY env (bots.json EPERM fix). Panes spawned by v3.8.0 have a
//     v7 marker but a process with NEITHER key, so `botmux` inside them dies on
//     the denied bots.json read; reattaching leaves the regression unfixed after
//     a plain `daemon:restart`.
//   · 8 → 9 (#714): traex/coco now bind ~/.trae migration done-markers read-only
//     (sandboxReadonlyPaths) so goal-mode stops wedging on the TRAE first-run
//     migration prompt. That is a new spawn-time mount; a pane predating it warm-
//     reattaches with the old mount set and still wedges, so it must cold-spawn.
//   · 9 → 10: credential-only Seatbelt/bwrap panes receive a private rotating
//     managed-origin channel for capability-gated daemon IPC. A warm pane with
//     the v9 marker lacks both the env and the private read carve-out.
//   · 10 → 11: provenance proofs gain a two-phase `state:'pending'|'committed'`
//     lifecycle (generational-race fix). A v10 marker was written UNCONDITIONALLY
//     BEFORE spawn (the vulnerable path) and has NO `state` field, so a late-winner
//     pane may already wear a "valid" v10 marker it never earned. Requiring v11 +
//     strict `state:'committed'` forces every pre-existing no-state marker to
//     cold-spawn ONCE under the new pending→commit contract — closing the INSTALLED
//     BASE risk, not just new spawns. (A legacy no-state marker is now version-
//     rejected, so validators no longer need to tolerate `state===undefined`.)
//   · 11 → 12: sandboxed Codex receives a host-selected SSL_CERT_FILE so npm
//     Codex's Rust TLS stack can use a stable CA bundle inside Seatbelt. Warm
//     reattach would keep the old process environment and continue to fail on
//     UnknownIssuer, so existing panes must cold-spawn once.
// #709 (→8) merged first; this PR (#714) rebased on top and takes 9. Numbers stay
// strictly monotonic — a pane at any intermediate version must be rejected so it
// cold-spawns under the current contract rather than bypassing a migration. Version
// 12 adds the session-scoped plugin-card selector snapshot to the pane contract; 13
// adds the host CA bundle startup env a sandboxed Codex pane needs — a pane spawned
// before it keeps its ORIGINAL environment, so it would never see SSL_CERT_FILE and
// would keep failing TLS on UnknownIssuer with no output at all.
// 14 pins canonical SESSION_DATA_DIR and matching managed-origin mounts on
// Linux. Warm reattach would retain the old lexical env/mount namespace split.
// 15 adds an inherited Linux seccomp isolation probe. Existing processes cannot
// acquire it on warm reattach and must cold-spawn under the new contract.
// 16 gives a Linux credential-only pane a read-WRITE relay outbox bind plus
// BOTMUX_SEND_RELAY in its startup env. Inside that flavour `botmux send` had no
// satisfiable authority: the inherited seccomp probe (and `--unshare-pid`) force
// the read-isolated arm, whose data-root locator is never written on Linux AND
// would be masked to /dev/null by this flavour's own `.dashboard-secret.*`
// enumeration. A v15 pane carries neither the mount nor the env, so a warm
// reattach would keep failing every send; it must cold-spawn once.
// 17 adds BOTMUX_SEND_RELAY_SCOPE=send to the credential-only pane's wrapper env
// (cmdDispatch routes by shape on it). A v16 pane never got it, so a warm
// reattach would keep refusing the legacy --bot / --repo / --standby dispatch
// forms; it must cold-spawn once.
// 18 binds a sandboxed pane's OWN skill manifest (`skill-manifests/<sid>.json`)
// and its per-session skill SNAPSHOT dir (`runtime-skills/<sid>/snapshot`),
// read-only, at spawn time (`botmux skill show/read/resources` under
// sandbox=true). Both are new mounts: a warm reattach keeps the v17 process with
// its ORIGINAL mount set and skips skill generation, so such a pane could never
// read either — it must cold-spawn once.
// 19 adds whole-directory read/write masks for project attachment, source-grant
// and import-outbox authority below dataDir. A credential-only pane launched
// before those mounts must not warm-reattach and retain access to the new WAL.
// 20 adds the host send relay to macOS Seatbelt oncall panes. A persistent pane
// launched without that environment cannot acquire it during warm reattach.
// 21 masks host-only `<DATA_DIR>/session-turns` (shared multi-bot `turns.sqlite`)
// across credential-only and scratch panes. A persistent pane launched before
// this version must cold-spawn once so it cannot retain unmasked read/write
// access to other bots' and sessions' structured turns.
// 22 enables read isolation for AtomCode (redirecting ATOMCODE_HOME/--data-dir
// into BOT_HOME/atomcode and dropping host ~/.atomcode from authPaths). A
// persistent sandboxed AtomCode pane launched before v22 mounted host
// ~/.atomcode read-write and must cold-spawn once under the isolated contract.
// 23 wires Qoder CLI read isolation (`QODER_CONFIG_DIR=<BOT_HOME>/qoder`),
// masks host `~/.qoder`, and selectively carves out host `~/.qoder/bin`
// read-only so symlinked qodercli binaries resolve while host `.auth`,
// `projects`, and `settings.json` stay hidden. Persistent panes launched before
// this version must cold-spawn once under the updated contract.
// 24 pushes AtomCode's host roots (`~/.atomcode` and custom host ATOMCODE_HOME)
// into `mandatoryDenyPaths` under both Linux bwrap and macOS Seatbelt so broad
// `workingDir=~` or parent `sandboxPaths` grants can no longer expose host
// `auth.toml` (including `refresh_token`), `sessions/`, `mcp.json`, or `logs/`.
// Persistent AtomCode panes launched before v24 must cold-spawn once.
// 25 seals the host document-delivery provenance journal. Warm panes retain
// their original mounts; they must cold-spawn before using the new delivery
// path so a broad data-dir grant cannot expose or forge creation evidence.
// 26 stamps the current hosted/direct transport on every spawn. A persistent
// pane launched without that marker cannot safely survive a transport switch:
// its old environment could otherwise resurrect a stale direct send-cred file.
// 27 masks the hosted dispatch launch signing-key directory.
export const ISOLATION_PANE_MARKER_VERSION = 27;

export type IsolationCapability = 'credential' | 'read' | 'write';

const ALL_ISOLATION_CAPABILITIES: readonly IsolationCapability[] = [
  'credential',
  'read',
  'write',
] as const;

function normalizeIsolationCapabilities(
  capabilities: readonly IsolationCapability[],
): IsolationCapability[] {
  const requested = new Set(capabilities);
  return ALL_ISOLATION_CAPABILITIES.filter(capability => requested.has(capability));
}

export interface IsolationPanePolicyInput {
  readIsolation: boolean;
  writeSandbox: boolean;
  /** Darwin scratch uses a full-root COW view, not the oncall fs-policy mounts.
   *  Adapter mount contracts must stay off this input so scratch digests retain
   *  their historical bytes and live panes can reattach. */
  scratchSandbox?: boolean;
  readDenyExtraPaths?: readonly string[];
  writeAllowExtraPaths?: readonly string[];
  readOnlyExtraPaths?: readonly string[];
  readWriteExtraPaths?: readonly string[];
  workingDir?: string;
  homeDir?: string;
  osUserHomeDir?: string;
  botmuxHome?: string;
  sessionDataDir?: string;
  currentAppId?: string;
  cliId?: string;
  resolvedBin?: string;
}

/** Deterministic fingerprint of effective Darwin Seatbelt inputs that can
 * change between worker forks while the pane survives. Arrays are normalized
 * as sets because rule order does not change their final deny semantics. */
export function isolationPanePolicyDigest(input: IsolationPanePolicyInput): string {
  const normalizedExtra = (input.readDenyExtraPaths ?? [])
    .map(normalizeIsolationPath)
    .filter((value): value is string => !!value)
    .sort();
  const normalizedWriteExtra = (input.writeAllowExtraPaths ?? [])
    .map(normalizeIsolationPath)
    .filter((value): value is string => !!value)
    .sort();
  const normalizedReadOnlyExtra = (input.readOnlyExtraPaths ?? [])
    .map(normalizeIsolationPath)
    .filter((value): value is string => !!value)
    .sort();
  const normalizedReadWriteExtra = (input.readWriteExtraPaths ?? [])
    .map(normalizeIsolationPath)
    .filter((value): value is string => !!value)
    .sort();
  return createHash('sha256').update(JSON.stringify({
    domain: 'botmux.darwin-seatbelt-policy.v7',
    readIsolation: input.readIsolation,
    writeSandbox: input.writeSandbox,
    readDenyExtraPaths: normalizedExtra,
    writeAllowExtraPaths: normalizedWriteExtra,
    readOnlyExtraPaths: normalizedReadOnlyExtra,
    readWriteExtraPaths: normalizedReadWriteExtra,
    workingDir: input.workingDir ?? '',
    homeDir: input.homeDir ?? '',
    osUserHomeDir: input.osUserHomeDir ?? '',
    botmuxHome: input.botmuxHome ?? '',
    sessionDataDir: input.sessionDataDir ?? '',
    currentAppId: input.currentAppId ?? '',
    cliId: input.cliId ?? '',
    resolvedBin: input.resolvedBin ?? '',
    // This spawn-time TRAE plugin-cache mount must invalidate only old
    // traex/coco oncall panes. Keeping it in the policy digest avoids a global
    // marker/tombstone version bump that would cold-spawn unrelated CLIs and
    // policy-off panes whose contracts did not change. Omit the key entirely
    // for every other input so their historical digests stay byte-identical.
    ...(input.writeSandbox && !input.scratchSandbox && (input.cliId === 'traex' || input.cliId === 'coco')
      ? { adapterMountContract: 'trae-plugin-cache-readonly-v1' }
      : {}),
  })).digest('hex');
}

/** Current digest plus exact historical values safe to accept for this input.
 * #5410 briefly stamped scratch with the oncall plugin contract even though
 * scratch never consumed that mount. Keep new scratch markers on the original
 * digest while accepting that one released generation; oncall gets no alias. */
export function isolationPanePolicyDigestSet(input: IsolationPanePolicyInput): {
  current: string;
  additional: readonly string[];
} {
  const current = isolationPanePolicyDigest(input);
  if (input.writeSandbox && input.scratchSandbox && (input.cliId === 'traex' || input.cliId === 'coco')) {
    return {
      current,
      additional: [isolationPanePolicyDigest({ ...input, scratchSandbox: false })],
    };
  }
  return { current, additional: [] };
}

/** Build the digest fields passed to `isolatedPaneReattachSafe` for a policy-ON
 * origin channel. `policyDigest` is this generation's current digest;
 * `additionalPolicyDigests` carries exact historical values accepted only for
 * the one compatible scratch generation (#5410). Keeping this as one pure seam
 * makes the worker handoff testable without spawning spawnCliBody. */
export function isolationReattachPolicyDigestFields(input: {
  policyDigest: string | undefined;
  digestSet?: { current: string; additional: readonly string[] };
}): { policyDigest?: string; additionalPolicyDigests?: readonly string[] } {
  if (input.policyDigest === undefined) return {};
  return {
    policyDigest: input.policyDigest,
    ...(input.digestSet && input.digestSet.additional.length > 0
      ? { additionalPolicyDigests: input.digestSet.additional }
      : {}),
  };
}

export function isolationPaneMarkerContent(
  bootId: string,
  capabilities: readonly IsolationCapability[],
  policy?: {
    originChannelId: string;
    readIsolation: boolean;
    writeSandbox: boolean;
    policyDigest: string;
  },
  larkHosted?: boolean,
): string {
  if (policy
    && (!/^[a-f0-9]{64}$/.test(policy.originChannelId)
      || !/^[a-f0-9]{64}$/.test(policy.policyDigest))) {
    throw new Error('invalid isolation marker policy');
  }
  return JSON.stringify({
    version: ISOLATION_PANE_MARKER_VERSION,
    bootId,
    capabilities: normalizeIsolationCapabilities(capabilities),
    // Committed = an attributably-fresh generation was established (the proof is
    // written PENDING before the pane exists, then rewritten committed only after
    // spawn confirms a fresh, non-reattached generation). isolatedPaneReattachSafe
    // refuses anything whose state is present-but-not-'committed'.
    state: 'committed',
    // Production stamps BOTH true and false explicitly. Older markers with no
    // transport field fail the current-transport comparison and cold-spawn.
    ...(larkHosted !== undefined ? { larkHosted } : {}),
    ...(policy ?? {}),
  });
}

export function isolatedPaneOriginChannel(
  markerContent: string | null | undefined,
): string | undefined {
  try {
    const parsed = JSON.parse(markerContent ?? '') as { originChannelId?: unknown };
    return typeof parsed.originChannelId === 'string'
      && /^[a-f0-9]{64}$/.test(parsed.originChannelId)
      ? parsed.originChannelId
      : undefined;
  } catch {
    return undefined;
  }
}

/** Directory holding per-session persistent-pane provenance files. */
export function persistentPaneProvenanceDir(runtimeDataDir: string): string {
  return `${runtimeDataDir.replace(/\/+$/, '')}/read-isolation`;
}

/** ISOLATION marker path (`<sid>.boot`) — stamped for a policy-ON sandboxed pane. */
export function isolationPaneMarkerPath(runtimeDataDir: string, sessionId: string): string {
  return `${persistentPaneProvenanceDir(runtimeDataDir)}/${assertSafeAppId(sessionId)}.boot`;
}

/** TOMBSTONE path (`<sid>.policy-off`) — positively proves a live pane was
 *  cold-spawned by the current NO-SANDBOX policy (see
 *  {@link evaluatePersistentPaneMigration}). Distinct filename so it survives /
 *  is cleared independently of the isolation marker. */
export function policyOffTombstonePath(runtimeDataDir: string, sessionId: string): string {
  return `${persistentPaneProvenanceDir(runtimeDataDir)}/${assertSafeAppId(sessionId)}.policy-off`;
}

/** Tombstone body: a self-describing, version-stamped generation proof. Content
 *  is diagnostic-bearing but its PRESENCE-as-valid (not equality to any live boot
 *  id) is the reattach signal — a legitimate policy-off pane warm-reattaches
 *  across daemon restarts, so binding to the current boot id would cold-spawn it
 *  every restart. bootId is kept only for diagnostics.
 *
 *  `state:'committed'` is REQUIRED for authorization: a proof is written first as
 *  PENDING (see {@link provenancePendingContent}) before the pane is created, and
 *  only rewritten to committed once the fresh generation is attributably
 *  established (see the generational-race guard in worker.ts). A pending record
 *  never authorizes a reattach — {@link policyOffTombstoneValid} rejects it. */
export function policyOffTombstoneContent(bootId: string): string {
  return JSON.stringify({ version: ISOLATION_PANE_MARKER_VERSION, policyOff: true, bootId, state: 'committed' });
}

/**
 * PENDING provenance body: written to the FINAL proof path BEFORE `backend.spawn()`
 * for a predicted-fresh persistent launch, then rewritten to the committed body
 * only after the fresh generation is attributably established. It carries a random
 * `nonce` (compare-before-replace at commit time, so a superseded generation's
 * deferred callback can't overwrite a newer pending) and, deliberately, NEITHER a
 * committed `state` NOR the structural fields the validators require — so both
 * {@link policyOffTombstoneValid} and {@link isolatedPaneReattachSafe} reject it
 * outright. Its on-disk PRESENCE still drives the conservative guard: a pending
 * file means "this system KNOWS a generation's attribution is incomplete", which
 * is STRONGER than legacy provenance and dominates the migration scope (a live
 * pane with a pending proof is always killed + cold-spawned; see
 * {@link evaluatePersistentPaneMigration}).
 */
export function provenancePendingContent(nonce: string): string {
  return JSON.stringify({ version: ISOLATION_PANE_MARKER_VERSION, state: 'pending', nonce });
}

/** Extract the pending nonce for the compare-before-replace at commit time.
 *  Returns the nonce string only for a well-formed pending record read from a
 *  secure 0600 file; null otherwise (so a garbage/committed/absent file never
 *  matches a live launch's nonce). */
export function provenancePendingNonce(content: string | null | undefined): string | null {
  try {
    const parsed = JSON.parse(content ?? '') as { state?: unknown; nonce?: unknown };
    return parsed.state === 'pending' && typeof parsed.nonce === 'string' && parsed.nonce.length > 0
      ? parsed.nonce
      : null;
  } catch {
    return null;
  }
}

/**
 * Validate a policy-off tombstone body (already securely read from a real 0600
 * file by the caller — see readManagedOriginAuthorityFile). Returns true only for
 * a well-formed CURRENT-version `policyOff:true` record with a non-empty string
 * bootId. bootId is NOT compared to the live daemon boot id (a legit policy-off
 * pane must reattach across restarts); it only has to be present + a string, so a
 * blank/garbage/structurally-wrong tombstone cannot authorize a warm reattach.
 * Mirror of {@link isolatedPaneReattachSafe}'s fail-closed parse discipline, but
 * for the opposite polarity: here VALID authorizes reattach.
 *
 * A `state:'pending'` record is explicitly rejected (an incomplete generation
 * proof must never authorize). `state` is now REQUIRED to equal 'committed': the
 * v11 version bump means every legitimate proof carries it, so a missing/other
 * state is refused (this is what forces a pre-v11 no-state marker — possibly
 * washed onto a late-winner pane under the old pre-spawn-write path — to
 * cold-spawn once instead of being trusted).
 */
export function policyOffTombstoneValid(content: string | null | undefined): boolean {
  try {
    const parsed = JSON.parse(content ?? '') as {
      version?: unknown; policyOff?: unknown; bootId?: unknown; state?: unknown;
    };
    return parsed.version === ISOLATION_PANE_MARKER_VERSION
      && parsed.policyOff === true
      && typeof parsed.bootId === 'string'
      && parsed.bootId.trim().length > 0
      && parsed.state === 'committed';
  } catch {
    return false;
  }
}

/**
 * Decide whether a live persistent pane (tmux/zellij/herdr) may be reattached for
 * an isolated bot. Isolation is injected at CLI *spawn* time (the Seatbelt
 * wrapper) and lives on the RUNNING process, so a pane that was spawned isolated
 * STAYS isolated for its whole lifetime — including across daemon restarts (the
 * sandbox is on the CLI process, independent of the daemon).
 *
 * We stamp a versioned marker file when we spawn an isolated CLI. A reattach is
 * safe only when the live process was launched with the current policy version.
 * This matters during security upgrades: a legacy Seatbelt process keeps its old
 * permissions across daemon restarts and must be cold-spawned under the new
 * profile. The boot id remains diagnostic and is not compared across restarts.
 */
export function isolatedPaneReattachSafe(
  markerContent: string | null | undefined,
  expected: readonly IsolationCapability[] | {
    requiredCapabilities: readonly IsolationCapability[];
    exactCapabilities?: boolean;
    readIsolation?: boolean;
    writeSandbox?: boolean;
    requireOriginChannel?: boolean;
    larkHosted?: boolean;
    policyDigest?: string;
    /** Exact historical digests accepted only for this explicitly supplied
     * compatibility case (currently #5410-era traex/coco scratch). */
    additionalPolicyDigests?: readonly string[];
  } = [],
): boolean {
  try {
    const parsed = JSON.parse(markerContent ?? '') as {
      version?: unknown;
      bootId?: unknown;
      capabilities?: unknown;
      readIsolation?: unknown;
      writeSandbox?: unknown;
      originChannelId?: unknown;
      policyDigest?: unknown;
      larkHosted?: unknown;
      state?: unknown;
    };
    if (parsed.version !== ISOLATION_PANE_MARKER_VERSION
      || typeof parsed.bootId !== 'string'
      || parsed.bootId.trim().length === 0
      // A committed generation proof is REQUIRED. A PENDING record (written before
      // the pane is attributably established) must never authorize; and with the
      // v11 bump every legitimate marker carries state:'committed', so a
      // missing/other state (e.g. a washed pre-v11 no-state marker) is refused →
      // cold-spawn once. (Version check above already rejects pre-v11; this keeps
      // the contract explicit and rejects a same-version pending.)
      || parsed.state !== 'committed'
      || !Array.isArray(parsed.capabilities)
      || parsed.capabilities.some(capability =>
        typeof capability !== 'string'
        || !ALL_ISOLATION_CAPABILITIES.includes(capability as IsolationCapability))) {
      return false;
    }
    const expectedPolicy = Array.isArray(expected)
      ? undefined
      : expected as {
          requiredCapabilities: readonly IsolationCapability[];
          exactCapabilities?: boolean;
          readIsolation?: boolean;
          writeSandbox?: boolean;
          requireOriginChannel?: boolean;
          larkHosted?: boolean;
          policyDigest?: string;
          additionalPolicyDigests?: readonly string[];
        };
    const requiredCapabilities: readonly IsolationCapability[] = expectedPolicy
      ? expectedPolicy.requiredCapabilities
      : expected as readonly IsolationCapability[];
    const actual = new Set(parsed.capabilities as IsolationCapability[]);
    if (!requiredCapabilities.every(capability => actual.has(capability))) return false;
    if (expectedPolicy?.exactCapabilities
      && actual.size !== new Set(requiredCapabilities).size) return false;
    if (!expectedPolicy) return true;
    if (expectedPolicy.readIsolation !== undefined
      && parsed.readIsolation !== expectedPolicy.readIsolation) return false;
    if (expectedPolicy.writeSandbox !== undefined
      && parsed.writeSandbox !== expectedPolicy.writeSandbox) return false;
    if (expectedPolicy.policyDigest !== undefined
      && parsed.policyDigest !== expectedPolicy.policyDigest
      && !(typeof parsed.policyDigest === 'string'
        && expectedPolicy.additionalPolicyDigests?.includes(parsed.policyDigest))) return false;
    if (expectedPolicy.larkHosted !== undefined
      && parsed.larkHosted !== expectedPolicy.larkHosted) return false;
    return !expectedPolicy.requireOriginChannel
      || (typeof parsed.originChannelId === 'string'
        && /^[a-f0-9]{64}$/.test(parsed.originChannelId));
  } catch {
    return false;
  }
}

/**
 * Persistent-pane (tmux/zellij/herdr/zmx) reattach migration decision — the pure
 * state machine behind the worker's stale-pane guard. Isolation is injected at
 * CLI *spawn* time and lives on the RUNNING process, so a pane that survives a
 * daemon restart keeps whatever confinement it was born with. This function
 * decides, from persisted evidence + the current policy, whether the live pane
 * may be warm-reattached or must be killed + cold-spawned under the new policy.
 *
 * Two provenance files live under `<runtimeDataDir>/read-isolation/`:
 *   · `<sid>.boot`      — ISOLATION marker: written (best-effort) when a policy-ON
 *                         (sandboxed) pane is spawned. Its capabilities/policy are
 *                         version-checked by {@link isolatedPaneReattachSafe}.
 *   · `<sid>.policy-off` — TOMBSTONE: written when a policy-OFF (no-sandbox) pane
 *                         is cold-spawned, positively proving "this generation was
 *                         created by the current no-sandbox policy".
 *
 * Why a tombstone and not just "no isolation marker": the isolation stamp is
 * BEST-EFFORT (its write is wrapped in try/catch and the spawn proceeds anyway),
 * so "no marker" does NOT prove the live process was never isolated — a sandboxed
 * pane whose stamp write lost a race/perm/disk error looks identical. Under
 * policy-OFF we therefore require POSITIVE, VALIDATED proof (a tombstone that
 * passes secure-read + schema check) to warm-reattach; any other shape (isolation
 * marker present, tombstone missing/invalid, or NEITHER file) is treated as
 * possibly-still-confined and killed. Absence is never trusted as safe.
 *
 * Scope is split by policy direction:
 *   · policy ON (file sandbox OR credential-only `credential` cap): the exact-
 *     capability/policy check runs on EVERY persistent backend — credential-only
 *     panes exist on zellij/herdr/zmx too, so this must NOT be tmux-scoped.
 *   · policy OFF migration arm: scoped to `noTransport && isolationCapableBackend`
 *     (only no-transport tmux was ever file-force-isolated by the removed rule;
 *     hc carries the same file sandbox, so it is held to the same proof).
 *     An ordinary transport chat / other backend is never subjected to the
 *     tombstone requirement — no false kills — though a DEAD pane's stale
 *     provenance is still cleared so it cannot mislead a later decision.
 *
 * Existence flags MUST come from no-follow existence probes (a planted/tampered
 * leaf that fails to parse still counts as present, so it can never be used to
 * force a silent reattach). `policyOffTombstoneValid` is the secure-read result.
 *
 * Pane liveness is TRI-STATE (`paneProbe`: exists | missing | unknown), NOT a
 * boolean. `unknown` (the backend could not answer) is never collapsed into
 * "dead": a still-alive, still-confined pane whose probe is momentarily `unknown`
 * would otherwise have its provenance cleared and be cold-spawned around, silently
 * downgrading confinement. On `unknown` the machine returns
 * `refuse-inconclusive-probe` (fail-closed) whenever anything is at stake — policy
 * ON, in the policy-off migration scope, or ANY provenance on disk — and only
 * `skip`s when a wholly unconcerned session (policy OFF, out of scope, no
 * provenance) sees probe flakiness, so an ordinary chat never fails to start.
 * Only an authoritative `missing` clears stale provenance / cold-spawns.
 */
export type PersistentPaneMigrationInput = {
  /** Current-spawn isolation capabilities (empty ⇒ policy OFF this spawn). May be
   *  non-empty on ANY persistent backend — `credential` is pushed for enrolled
   *  hosts independent of the file sandbox, and its wrapper applies to
   *  tmux/zellij/herdr/zmx alike. So the policy-ON capability check below is NOT
   *  scoped to tmux. */
  appliedIsolationCapabilities: readonly IsolationCapability[];
  /** Backend can carry a FILE sandbox (tmux, hc). Scopes ONLY the policy-off
   *  no-transport migration arm (the removed force-isolation rule only ever
   *  file-sandboxed tmux); policy-ON capability checks run on every backend. */
  isolationCapableBackend: boolean;
  /** apiOnly bot OR HTTP-virtual chat — the sessions the old rule force-isolated. */
  noTransport: boolean;
  /** `<sid>.boot` exists on disk (no-follow existence — planted/garbage counts). */
  isolationMarkerPresent: boolean;
  /** `<sid>.policy-off` tombstone exists on disk (no-follow existence). Triggers
   *  CLEANUP / conservative decisions; does NOT by itself authorize a reattach. */
  policyOffTombstonePresent: boolean;
  /** The `<sid>.policy-off` tombstone passed secure-read + schema/version
   *  validation ({@link policyOffTombstoneValid}). ONLY this authorizes a
   *  policy-off warm reattach. */
  policyOffTombstoneValid: boolean;
  /** The persistent pane's liveness probe — TRI-STATE, NOT a boolean. `exists`
   *  and `missing` are authoritative; `unknown` means the probe could not answer
   *  (flaky/unavailable backend). Collapsing `unknown` into "dead" is the bug this
   *  field prevents: a still-alive, still-confined pane whose probe is momentarily
   *  `unknown` must never have its provenance cleared nor be cold-spawned around.
   *  Only an authoritative `missing` proves the pane is gone. */
  paneProbe: SessionProbe;
  /** A PENDING provenance file (marker OR tombstone whose secure-read body parses
   *  as `state:'pending'`) is present on disk. This is STRONGER than legacy
   *  provenance and DOMINATES everything below: it means the system explicitly
   *  knows a generation's fresh-attribution never completed (crash between
   *  pending-write and commit, or a late-flip/collision that was never committed).
   *  A pending file is evaluated FIRST, on ALL backends and BOTH policy directions,
   *  independent of the tmux migration scope — `exists`→kill, `unknown`→refuse,
   *  `missing`→clear. Its no-follow presence also keeps isolationMarkerPresent /
   *  policyOffTombstonePresent true (the file exists), but the pending branch runs
   *  before any of the committed-provenance logic. */
  pendingProvenancePresent: boolean;
  /**
   * Result of {@link isolatedPaneReattachSafe}(marker, current policy) — only
   * meaningful when policy is ON. The caller computes it (it needs the parsed
   * marker + policy digest); passed in to keep this function pure.
   */
  isolationMarkerReattachSafe: boolean;
};

export type PersistentPaneMigrationDecision =
  /** Guard does not apply (nothing to evaluate). */
  | { action: 'skip' }
  /** Live pane matches the current policy → keep the running process. */
  | { action: 'reattach' }
  /** Live pane's provenance is wrong/unknown → kill, then cold-spawn. Provenance
   *  files are cleared ONLY AFTER the kill is confirmed (clearAfterKill). */
  | { action: 'kill-then-cold-spawn'; clearAfterKill: boolean }
  /** No live pane, but stale provenance files linger → clear them (verified) then
   *  cold-spawn fresh, so a later restart doesn't misjudge the new pane. */
  | { action: 'clear-stale-then-cold-spawn' }
  /** The liveness probe is INCONCLUSIVE (`unknown`) in a context where acting would
   *  be unsafe — clearing provenance the pane might still own, or cold-spawning
   *  around a pane a later `exists` probe would warm-reattach unvalidated. The
   *  caller MUST refuse to start rather than guess (fail-closed). Only reached when
   *  the guard is security-concerned; an ordinary transport chat with no provenance
   *  skips on `unknown` instead (no gratuitous start-failures on probe flakiness). */
  | { action: 'refuse-inconclusive-probe' };

/**
 * Break the cold-machine tie for the read-isolation pre-spawn gate.
 *
 * After a reboot /tmp is wiped, so the tmux socket file does not exist and the
 * liveness probe reads 'unknown' (a connection-level error is deliberately
 * never 'missing' — #962). evaluatePersistentPaneMigration fail-closes on
 * 'unknown', the refused session never starts a tmux server, and so every
 * isolated session on the machine is refused until something unrelated starts
 * one. Only here — not in the general probe that kill-verify / close / wake
 * paths consume — an 'unknown' tmux probe is upgraded to 'missing' when the
 * caller's cold-machine check (TmuxBackend.serverAbsentOnColdMachine) confirms the
 * socket is gone AND no tmux process is visible. `exists` / `missing` and every
 * non-tmux backend pass through untouched; the check is not even invoked then.
 * hc needs no such tie-break: a core with neither a socket nor a holder answers
 * 'missing' without hc being run, and hc starts any other core it cannot reach.
 */
export function resolveReadIsolationPaneProbe(
  paneProbe: SessionProbe,
  backendType: string,
  serverAbsentOnColdMachine: () => boolean,
): { probe: SessionProbe; coldServerAbsent: boolean } {
  if (paneProbe !== 'unknown' || backendType !== 'tmux') return { probe: paneProbe, coldServerAbsent: false };
  let absent = false;
  try { absent = serverAbsentOnColdMachine() === true; } catch { absent = false; }
  return absent ? { probe: 'missing', coldServerAbsent: true } : { probe: 'unknown', coldServerAbsent: false };
}

export function evaluatePersistentPaneMigration(
  input: PersistentPaneMigrationInput,
): PersistentPaneMigrationDecision {
  const {
    appliedIsolationCapabilities, isolationCapableBackend, noTransport,
    isolationMarkerPresent, policyOffTombstonePresent, policyOffTombstoneValid: tombstoneValid,
    paneProbe, pendingProvenancePresent, isolationMarkerReattachSafe,
  } = input;
  const policyOn = appliedIsolationCapabilities.length > 0;
  const anyProvenance = isolationMarkerPresent || policyOffTombstonePresent;
  const paneLive = paneProbe === 'exists';

  // ── PENDING dominates everything (all backends, both policy directions, ANY
  //    scope). A pending provenance file means the system EXPLICITLY knows a
  //    generation's fresh-attribution never completed — a crash between the
  //    pre-spawn pending-write and the post-spawn commit, or a late-flip/collision
  //    that was never committed. This is STRONGER than legacy provenance, so it is
  //    judged BEFORE the migration-scope logic (which would otherwise `skip` a
  //    live pane out of the tmux scope and warm-reattach an undetermined
  //    generation — e.g. an enrolled zellij pane whose credential policy later
  //    flipped OFF). Only an authoritative `missing` clears it; `unknown` refuses
  //    (never erase evidence of a possibly-live pane); `exists` kills + cold-spawns.
  if (pendingProvenancePresent) {
    if (paneProbe === 'exists') return { action: 'kill-then-cold-spawn', clearAfterKill: true };
    if (paneProbe === 'unknown') return { action: 'refuse-inconclusive-probe' };
    return { action: 'clear-stale-then-cold-spawn' }; // authoritative missing
  }

  // TRI-STATE liveness. `unknown` is NOT "dead": the backend (tmux/zellij/herdr/
  // zmx) could not answer, so the pane may still be alive AND still confined under
  // its original (possibly obsolete) policy. Acting on `unknown` — clearing
  // provenance the pane might still own, or cold-spawning around it so a later
  // `exists` probe warm-reattaches an unvalidated generation — is exactly the
  // silent-downgrade this guard exists to prevent. We fail closed on `unknown`
  // whenever there is anything at stake (policy ON, in the policy-off migration
  // scope, or ANY provenance on disk); only a truly unconcerned session (policy
  // OFF, out of scope, no provenance) skips on `unknown` so probe flakiness on an
  // ordinary chat never blocks startup. Only an authoritative `missing` is trusted
  // as "the pane is gone".
  const inMigrationScope = noTransport && isolationCapableBackend;
  const guardConcerned = policyOn || inMigrationScope || anyProvenance;

  if (policyOn) {
    // Policy ON (file sandbox OR credential-only): runs on EVERY persistent
    // backend — credential-only panes on zellij/herdr/zmx carry a marker too, so
    // this check must not be scoped to tmux (that would skip their capability
    // validation and warm-reattach a stale/mismatched credential pane).
    if (paneLive) {
      // Only a live pane stamped under the CURRENT policy may reattach; a
      // legacy/mismatched one is killed. (isolationMarkerReattachSafe already
      // fail-closes on a missing/garbage marker.)
      if (isolationMarkerReattachSafe) return { action: 'reattach' };
      return { action: 'kill-then-cold-spawn', clearAfterKill: true };
    }
    // Not authoritatively alive. An `unknown` probe under policy ON must not clear
    // a still-confined pane's marker nor cold-spawn around it — fail closed.
    if (paneProbe === 'unknown') return { action: 'refuse-inconclusive-probe' };
    // Authoritative `missing`: nothing to reattach. A fresh policy-on spawn
    // re-stamps its marker, but any stale tombstone from a prior policy-off
    // generation must be cleared first, or a later flip back to policy-off could
    // misread it.
    if (anyProvenance) return { action: 'clear-stale-then-cold-spawn' };
    return { action: 'skip' };
  }

  // Policy OFF. The file-sandbox migration only ever confined no-transport tmux
  // sessions, so the tombstone requirement is scoped to them; an ordinary chat
  // (or a non-file-sandboxable backend) was never force-isolated and is left
  // untouched — EXCEPT we still clear any stale provenance on a dead pane so a
  // lingering file can't mislead a future decision.
  if (paneLive) {
    if (!inMigrationScope) return { action: 'skip' };
    // Warm reattach requires POSITIVE, VALIDATED proof the live generation is a
    // known policy-off pane: a VALID tombstone AND no isolation marker. Any other
    // shape — isolation marker present (dominates), tombstone missing/invalid, or
    // NEITHER file (absence never proves "was never isolated", since the isolation
    // stamp is best-effort) — is treated as possibly-still-confined and killed.
    const provenPolicyOffGeneration = tombstoneValid && !isolationMarkerPresent;
    if (provenPolicyOffGeneration) return { action: 'reattach' };
    return { action: 'kill-then-cold-spawn', clearAfterKill: true };
  }

  // Not authoritatively alive under policy OFF.
  if (paneProbe === 'unknown') {
    // Inconclusive. Clearing provenance now could delete the marker/tombstone of a
    // pane that is actually still alive (and, if it predates the 放宽, still
    // confined) — and cold-spawning would let a later `exists` probe warm-reattach
    // that unvalidated pane. Fail closed whenever the guard is concerned; a wholly
    // unconcerned session (out of scope, no provenance) just skips.
    return guardConcerned ? { action: 'refuse-inconclusive-probe' } : { action: 'skip' };
  }

  // Authoritative `missing`. Clear any lingering provenance (verified) before the
  // fresh cold-spawn regardless of scope — a stale file must never survive to
  // mislead a later restart.
  if (anyProvenance) return { action: 'clear-stale-then-cold-spawn' };
  return { action: 'skip' };
}

/**
 * Injectable side-effect seam for {@link executePersistentPaneMigration}. The
 * worker supplies real implementations (backend kill, post-kill probe, verified
 * provenance removal, backend re-selection); tests supply mocks to observe the
 * ORDER of effects and the "not called" guarantees on each failure path — the
 * part a pure truth-table cannot cover.
 */
export type PersistentPaneMigrationEffects = {
  /** Kill the stale persistent pane. Throw on failure — caller must NOT proceed. */
  killStalePane: () => void;
  /** Probe AFTER the kill; throw (fail-closed) if termination cannot be confirmed. */
  confirmPaneGone: () => void;
  /** Remove BOTH provenance files, each verified-gone; throw if any cannot be
   *  removed (fail-closed — a surviving file would mis-drive the next restart). */
  clearProvenanceVerified: () => void;
  /** Re-select the backend so a stale isReattach=true does not target the pane we
   *  just destroyed. Only called after a confirmed kill + cleared provenance. */
  reselectBackend: () => void;
  /** Refuse to start the session because the liveness probe was inconclusive
   *  (`unknown`) where acting would be unsafe. MUST throw — there is no safe
   *  fall-through. */
  refuseInconclusiveProbe: () => never;
};

/**
 * Execute a {@link PersistentPaneMigrationDecision} with strict fail-closed
 * ordering. Extracted from the worker so the ordering + "stop on failure"
 * guarantees are unit-testable with injected effects:
 *
 *   kill-then-cold-spawn : killStalePane → confirmPaneGone → (clearAfterKill?
 *                          clearProvenanceVerified) → reselectBackend.
 *     Any throw from killStalePane or confirmPaneGone aborts BEFORE clearing
 *     provenance (evidence is preserved for the retry) and BEFORE reselect. A
 *     throw from clearProvenanceVerified aborts BEFORE reselect (never publish a
 *     new generation while a stale proof lingers).
 *   clear-stale-then-cold-spawn : clearProvenanceVerified only (no live pane to
 *                          kill; a throw aborts the spawn).
 *   refuse-inconclusive-probe : refuseInconclusiveProbe (always throws — the probe
 *                          was `unknown` where clearing/cold-spawning is unsafe).
 *                          NO provenance is touched and NO reselect happens.
 *   reattach / skip : no effects.
 *
 * Returns the action taken so the caller can branch (e.g. set warm-reattach).
 */
export function executePersistentPaneMigration(
  decision: PersistentPaneMigrationDecision,
  effects: PersistentPaneMigrationEffects,
): PersistentPaneMigrationDecision['action'] {
  switch (decision.action) {
    case 'reattach':
    case 'skip':
      return decision.action;
    case 'refuse-inconclusive-probe':
      effects.refuseInconclusiveProbe(); // always throws — no safe fall-through
      return decision.action;
    case 'clear-stale-then-cold-spawn':
      effects.clearProvenanceVerified();
      return decision.action;
    case 'kill-then-cold-spawn':
      effects.killStalePane();       // throws → stop (evidence preserved)
      effects.confirmPaneGone();     // throws → stop (evidence preserved)
      if (decision.clearAfterKill) {
        effects.clearProvenanceVerified(); // throws → stop before reselect
      }
      effects.reselectBackend();
      return decision.action;
  }
}

/**
 * Which kill/probe primitive a persistent-pane teardown must use, so it targets
 * the EXACT just-launched pane and never a shared host. Pure so the worker's
 * inline teardown and the migration effects share one behaviorally-tested policy:
 *
 *   · 'zmx'    — identity-verified kill against the frozen managed PID + owned probe.
 *   · 'target' — the recorded PersistentBackendTarget (REQUIRED when one exists):
 *                a herdr isolated/MCP agent lives as `{sessionName:'botmux',
 *                agentName:<topic>}` on the SHARED host, so a name-only kill of
 *                'botmux' would tear down every bot's agent. The target scopes the
 *                kill to this agent.
 *   · 'name'   — last-resort name-only kill, ONLY when no target was recorded
 *                (legacy tmux/zellij that own their whole session by name).
 */
export type PersistentTeardownKillKind = 'zmx' | 'target' | 'name';
export function persistentTeardownKillKind(input: {
  backendType: string;
  hasBackendTarget: boolean;
}): PersistentTeardownKillKind {
  if (input.backendType === 'zmx') return 'zmx';
  if (input.hasBackendTarget) return 'target';
  return 'name';
}

function dedupe(xs: string[]): string[] {
  return Array.from(new Set(xs));
}

/**
 * True when this process is a CLI the worker spawned for a bot under READ
 * ISOLATION (the sandbox), where `~/.botmux/bots.json` is denied ON PURPOSE (it
 * holds every sibling bot's app secret). Callers use it to tell that EXPECTED
 * denial apart from a genuine unreadable-config fault.
 *
 * The signal is `BOTMUX_READ_ISOLATION`, which the worker sets (and otherwise
 * explicitly DELETES) on the child env, gated on `sandboxRequested`. It has to
 * come from the host; two CLI-side guesses were tried and are both wrong:
 *
 *   · `SESSION_DATA_DIR` + `BOTMUX_LARK_APP_ID` — injected for EVERY
 *     worker-spawned CLI, sandboxed or not. Matches ordinary bots, so a real
 *     "bots.json is unreadable" fault would be silently downgraded to "there are
 *     no bots" on a normal host.
 *   · existence of `<BOT_HOME>/send-cred.json` — wrong in BOTH directions: a
 *     no-transport (apiOnly) bot has its own copy denied by fs-policy
 *     (`push([`${ctx.botHome}/send-cred.json`], 'deny', 'mandatory')` in the
 *     `!larkTransport` branch), so a genuinely sandboxed bot reads as
 *     not-isolated; and the file is never cleaned up, so flipping a bot from
 *     `sandbox: true` back to `false` leaves a stale one behind that makes an
 *     ordinary CLI look isolated.
 *
 * (Both caught in review, 2026-08-03. Do not "simplify" this back to either.)
 */
export function underReadIsolation(): boolean {
  return process.env.BOTMUX_READ_ISOLATION === '1';
}

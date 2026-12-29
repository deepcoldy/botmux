import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, type Stats } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isExecutablePathReference, resolveCommand } from './registry.js';
import {
  resolveExecutableForInspection,
  type ExecutableInspectionOptions,
} from './executable-inspection.js';
import { buildBotmuxSystemPromptText } from './shared-hints.js';
import { wrapBracketedPaste } from './tui-input.js';
import { PI_INITIAL_PROMPT_EXTENSION_BASENAME, preparePiInitialPromptArg } from './pi-initial-prompt.js';
import { PI_TURN_BOUNDARY_EXTENSION_SOURCE } from './pi-turn-boundary-extension-data.js';
import { resolvePiModel } from './pi-model.js';
import { discoverPiLocalModels } from './pi-local-models.js';
import { PI_REASONING_EFFORTS } from '../../services/codex-reasoning-effort.js';
import type { CliAdapter, PtyHandle, StructuredBridgeSpec } from './types.js';
import { GOAL_ENV } from '../../workflows/v3/contract.js';
import { clearBotmuxPromptEnv } from '../../skills/zero-injection.js';

import { delay } from '../../utils/timing.js';
import { logger } from '../../utils/logger.js';
import { atomicWriteFileSync } from '../../utils/atomic-write.js';
import { isStandaloneBinary } from '../../core/self-spawn.js';
import { drainPiTranscript, findPiTranscriptBySessionId, findPiTranscriptByPid, piSessionUsesBotmuxDir } from '../../services/pi-transcript.js';
import { builtinPluginDirForSession } from '../../skills/workflow-node-plugin-dir.js';
import { builtinSkillsOffered, nativeGatewayAskHintBlock } from '../../skills/injection-mode.js';

/** botmux ships its built-in skills for Pi here and injects it per-session via
 *  `--skill` (see buildArgs). Kept out of the global `~/.pi/agent/skills` so a
 *  standalone `pi` never surfaces (and mis-fires) them. Single source of truth
 *  for both the adapter's `pluginDir` field and the spawn-time flag. */
export const PI_PLUGIN_DIR = join(homedir(), '.botmux', 'pi-skills');
export const PI_BUILTIN_SKILLS_DIR = join(PI_PLUGIN_DIR, 'skills');

/** See claude-code.ts: the shared reasoningEffort type is wider than what this
 *  CLI accepts, and the accepted set cannot drift between config, Dashboard
 *  save and this argv filter. */
const piThinkingLevels = new Set<string>(PI_REASONING_EFFORTS);

/** Absolute path to the turn-boundary extension handed to Pi via `--extension`,
 *  or `undefined` when no verified copy can be produced on disk.
 *
 *  Pi treats an unloadable `--extension` as FATAL (`Failed to load extension …
 *  Extension path does not exist` → exit 1), so handing it a path that is not
 *  really there would take down every Pi session. The Pi/OMP adapter's buildArgs
 *  therefore treats `undefined` as a hard failure and THROWS (the session refuses
 *  to start) rather than launching without the extension: the extension also
 *  carries the system-prompt injection, and starting without it is not the
 *  supported degraded mode. The pure `buildPiArgs` helper alone omits the flag
 *  when its `turnBoundaryExtension` option is explicitly `undefined` (test/raw
 *  argv path), where the transcript reader's timeout backstop applies.
 *
 *  Inside a `bun build --compile` binary the module graph lives in the virtual
 *  `/$bunfs/` root, so `__dirname`-derived candidates resolve to paths that exist
 *  only inside this process. To ensure external `pi` processes and sandboxes can
 *  load the extension in compiled form, we materialize the embedded JS source to
 *  a verified real path on disk inside `<botmuxHome>/pi-skills/extensions/` (the
 *  same `pi-skills` tree fs-policy grants read-only). */
export function piTurnBoundaryExtensionPath(): string | undefined {
  // Inside a `bun build --compile` binary the module graph lives in the virtual
  // `/$bunfs/` root: `existsSync` succeeds there, but the path exists ONLY in
  // this process, so an external `pi` child fails to load it (exit 1). Skip the
  // sibling probes entirely in compiled form and materialize the embedded
  // source to a real file on disk instead.
  const bundled = bundledSourceTurnBoundaryPath();
  if (bundled) return bundled;

  // Inside a compiled binary (or a layout with no sibling source), materialize
  // the embedded extension source to a real path the child can load and the
  // file-sandbox permits.
  return materializePiTurnBoundaryExtension();
}

/** The botmux home whose `pi-skills` tree the sandbox policy grants read-only.
 *  This mirrors the worker's `configuredBotmuxHome` EXACTLY: it is
 *  `dirname(SESSION_DATA_DIR)` on the RAW env value (no trim, resolve or
 *  normalise before dirname), or `~/.botmux` when unset/empty. The worker then
 *  canonicalises that with `canonicalPathNearest` for the policy root;
 *  `canonicalPiHomeDir()` applies the same nearest-realpath step here. We must
 *  NOT trim/resolve here: a leading/trailing whitespace in the env value is part
 *  of the path the worker derives, and normalising only on our side would point
 *  the extension at a home the policy does not grant. Read at call time because
 *  the data dir can be set after import. */
export function piBotmuxHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const dataDir = env.SESSION_DATA_DIR;
  if (!dataDir) return join(homedir(), '.botmux');
  return dirname(dataDir);
}

/** Resolve a path to the real path of its deepest existing ancestor, re-appending
 *  the missing tail. Equivalent to the worker's `canonicalPathNearest` (kept
 *  local so the adapter does not pull in the heavy identity module): a symlinked
 *  data/home root must be named by its real path, which is the namespace the
 *  sandbox binds. */
function nearestRealPath(p: string): string {
  let cur = resolve(p);
  const missing: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(cur), ...missing);
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return p;
      missing.unshift(basename(cur));
      cur = parent;
    }
  }
}

/** Canonical botmux home for the PRIMARY materialized tree. The home root is
 *  realpath'd (symlinked data roots / HOME), while the `pi-skills/...` suffix
 *  stays lexical: the sandbox policy grants and binds `<canonicalHome>/pi-skills`. */
function canonicalPiHomeDir(): string {
  return nearestRealPath(piBotmuxHomeDir());
}

/** Canonical absolute session data dir — the FALLBACK materialization root for
 *  degenerate layouts where the home root is not writable (e.g.
 *  SESSION_DATA_DIR=/data makes dirname → `/`, so `/pi-skills` cannot be
 *  created by an unprivileged botmux). The data dir itself is writable by
 *  construction and fs-policy grants `${sessionDataDir}/pi-skills` read-only.
 *  Exported for parity tests: like the worker's policy `sessionDataDir`, the raw
 *  env value is used (no trim) so surrounding whitespace stays consistent. */
export function canonicalSessionDataDir(): string {
  // Raw env parity with the worker's policy `sessionDataDir` (canonicalPolicyPath
  // does not trim either); do not trim here or the fallback grant could miss a
  // trailing-whitespace path the policy still uses.
  const raw = process.env.SESSION_DATA_DIR;
  return nearestRealPath(raw && raw.length > 0 ? raw : join(homedir(), '.botmux', 'data'));
}

/** Content-addressed materialized file name. A hash suffix lets botmux versions
 *  sharing one home (an upgrade overlap, or multiple checkouts) keep their own
 *  extension file instead of truncating the same fixed path for each other. */
export function piTurnBoundaryExtensionFileName(source: string = PI_TURN_BOUNDARY_EXTENSION_SOURCE): string {
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  return `pi-turn-boundary-extension.${hash}.js`;
}

/** Ownership trust shared by directory-chain and leaf checks: the entry must be
 *  owned by this effective uid OR by the trusted superuser (root). A root-owned
 *  read-only extension is safe to load even when the loader runs as another uid
 *  (e.g. a root-materialized 0444 file read by an unprivileged process). */
export function ownerIsTrusted(ownerUid: number, uid: number | undefined): boolean {
  return uid === undefined || ownerUid === uid || ownerUid === 0;
}

/** Whether the materialized leaf is a trusted real file holding exactly the
 *  embedded source. It must be a non-symlink regular file with no group/other
 *  write bit, owned by this effective uid or root. A correct-content leaf owned
 *  by another non-root user (or world-writable) can be rewritten after we return
 *  and before pi loads it, so content alone is insufficient. Fail closed. */
function isVerifiedExtensionLeaf(extPath: string, lstatImpl: (path: string) => Stats = lstatSync): boolean {
  try {
    const st = lstatImpl(extPath); // lstat: never follow a symlink at the leaf
    if (!st.isFile() || st.isSymbolicLink()) return false;
    if (readFileSync(extPath, 'utf8') !== PI_TURN_BOUNDARY_EXTENSION_SOURCE) return false;
    if (!ownerIsTrusted(st.uid, effectiveProcessUid())) return false;
    if ((st.mode & 0o022) !== 0) return false;
    return true;
  } catch {
    return false;
  }
}

/** Effective uid: ownership of files/dirs we create and the write identity that
 *  chmod/rename run under is the EFFECTIVE uid, not the real uid (they differ in
 *  setuid/setgid launches). Trust checks must compare against this so a file
 *  owned by the real uid but not the effective uid is not treated as ours. */
export function effectiveProcessUid(): number | undefined {
  try {
    if (typeof process.geteuid === 'function') return process.geteuid();
    if (typeof process.getuid === 'function') return process.getuid();
  } catch {
    // ignore
  }
  return undefined;
}

/** Trust verdict for one directory entry.
 *  - `ok`: a real directory owned by this euid (or the trusted root) whose
 *    group/other write is absent, or present only under sticky with a trusted owner.
 *  - `untrusted`: symlink/non-directory; foreign owner (the owner can chmod/rename
 *    entries regardless of the group/other bits — a foreign-owned 0755 dir is
 *    still writable by its owner); or group/other-writable without sticky; or a
 *    sticky writable dir owned by a foreign uid. */
function directoryTrust(st: Stats, uid: number | undefined): 'ok' | 'untrusted' {
  if (!st.isDirectory() || st.isSymbolicLink()) return 'untrusted';
  // Ownership first: a foreign owner can always rename/chmod entries in its own
  // directory, so mode bits alone cannot make it safe. Root is the trusted superuser.
  if (!ownerIsTrusted(st.uid, uid)) return 'untrusted';
  const groupOtherWritable = (st.mode & 0o022) !== 0;
  if (!groupOtherWritable) return 'ok';
  // Group/other write is acceptable only for a sticky directory (rename/delete
  // restricted to the entry owner / directory owner / root), e.g. /tmp.
  return (st.mode & 0o1000) !== 0 ? 'ok' : 'untrusted';
}

/** The user boundary has no sticky-writable exception: HOME and every managed
 *  descendant must be non-writable by group/other. The final extensions dir can
 *  still enter the existing owner-only chmod repair below when this rejects it. */
function strictUserDirectoryTrust(st: Stats, uid: number | undefined): 'ok' | 'untrusted' {
  if (directoryTrust(st, uid) === 'untrusted') return 'untrusted';
  return (st.mode & 0o022) === 0 ? 'ok' : 'untrusted';
}

/** Above the user's home/data boundaries, a mounted system ancestor may belong
 *  to a provisioning uid rather than root or the login user. Such an ancestor is
 *  acceptable only when group/other cannot write it. Writable ancestors retain
 *  the original rule: trusted owner AND sticky; a foreign-owned writable sticky
 *  directory is still rejected. Symlinks and non-directories always fail closed. */
function systemAncestorTrust(st: Stats, uid: number | undefined): 'ok' | 'untrusted' {
  if (!st.isDirectory() || st.isSymbolicLink()) return 'untrusted';
  if ((st.mode & 0o022) === 0) return 'ok';
  return directoryTrust(st, uid);
}

/** A shared sticky directory is an ownership boundary even when it sits above
 *  the user's home: another user can create a foreign-owned 0755 child there.
 *  Every descendant must therefore use directoryTrust, not systemAncestorTrust. */
function isStickySharedDirectory(st: Stats): boolean {
  return (st.mode & 0o1000) !== 0 && (st.mode & 0o022) !== 0;
}

function isAtOrBelow(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** User-owned boundaries whose whole subtree keeps strict euid/root ownership.
 *  The OS home matters in addition to the configured roots: with the default
 *  layout, canonicalPiHomeDir is ~/.botmux and HOME itself must not be relaxed. */
function extensionStrictRoots(primaryHome: string, dataRoot: string): string[] {
  return [nearestRealPath(homedir()), primaryHome, dataRoot];
}

interface PrivateExtensionRoot {
  /** The botmux-owned boundary that must be exactly 0700 and euid-owned. */
  base: string;
  dir: string;
}

/** Candidate extension roots outside a replaceable mounted HOME. XDG runtime is
 * preferred; deterministic per-euid names under canonical system temp dirs are
 * fallbacks. No directory is created here: the full chain is verified below. */
function privateExtensionRootCandidates(): PrivateExtensionRoot[] {
  const uid = effectiveProcessUid();
  if (uid === undefined || process.platform === 'win32') return [];
  const bases: string[] = [];
  const xdgRuntime = process.env.XDG_RUNTIME_DIR;
  if (xdgRuntime && isAbsolute(xdgRuntime)) {
    // Canonicalize the PARENT only. Resolving the final botmux component here
    // would follow a pre-planted symlink before lstat and could chmod its target.
    bases.push(join(nearestRealPath(xdgRuntime), 'botmux'));
  }
  for (const tempRoot of ['/tmp', '/var/tmp']) {
    bases.push(join(nearestRealPath(tempRoot), `botmux-pi-${uid}`));
  }
  return [...new Set(bases)].map(base => ({
    base,
    dir: join(base, 'pi-skills', 'extensions'),
  }));
}

/** Result of preparing a materialization directory. `ok` means the whole chain
 * is trusted without relaxation; `ok-relaxed` is usable ONLY as a signal to
 * relocate because a foreign system ancestor can replace the verified subtree;
 * `untrusted` means a security boundary was violated (caller must refuse, not
 * relocate around it); `unwritable` means a safe chain could not be
 * created/written (availability only, caller may try another root). */
type ChainResult = 'ok' | 'ok-relaxed' | 'untrusted' | 'unwritable';

/** Maximum audited path depth. Real paths are far shallower; a chain deeper than
 *  this is treated as untrusted rather than silently skipping unaudited ancestors. */
const MAX_CHAIN_DEPTH = 1024;

/**
 * Verify/create the FULL absolute chain from `/` down to `extDir`, TOP-DOWN.
 * Every existing component — including the filesystem root and every ancestor
 * above the botmux home — is lstat-checked before we descend or create the next
 * one. This closes two gaps: a symlinked `pi-skills` can no longer cause us to
 * create `extensions` inside its target (the old recursive mkdir did), and an
 * unaudited world-writable ancestor far up the chain cannot let another user move
 * the subtree. We always reach the final component (the path string is enumerated,
 * not walked with a stop-at-N loop); exceeding MAX_CHAIN_DEPTH fails closed.
 *
 * Ownership is layered. HOME, the configured botmux/data roots and their whole
 * subtrees keep strict euid/root ownership. Only system ancestors ABOVE those
 * boundaries may have a foreign provisioning uid, and only when group/other
 * write is absent. Once a shared sticky directory (for example /tmp) is crossed,
 * strict ownership resumes for every descendant so an attacker-created 0755
 * child cannot impersonate a system mount ancestor.
 *
 * Permission repair is limited to botmux-owned directories: the final
 * `extensions` directory and, when relocation is active, the euid-owned private
 * runtime boundary (forced to 0700 and re-lstat'd). Every other ancestor
 * (HOME, custom root, `pi-skills`, OS dirs) is validate-only: an untrusted
 * ancestor makes us refuse without chmod'ing user/system directories.
 */
function ensureTrustedExtensionDir(
  extDir: string,
  mkdirImpl: typeof mkdirSync = mkdirSync,
  lstatImpl: (path: string) => Stats = lstatSync,
  strictRoots: readonly string[] = extensionStrictRoots(canonicalPiHomeDir(), canonicalSessionDataDir()),
  privateRoot?: string,
): ChainResult {
  const uid = effectiveProcessUid();
  const abs = resolve(extDir);
  if (!abs.startsWith(sep)) return 'untrusted';
  const segments = abs.split(sep).filter(Boolean);
  if (segments.length > MAX_CHAIN_DEPTH) return 'untrusted';
  const resolvedPrivateRoot = privateRoot ? resolve(privateRoot) : undefined;
  if (resolvedPrivateRoot && !isAtOrBelow(abs, resolvedPrivateRoot)) return 'untrusted';
  const resolvedStrictRoots = strictRoots.map(root => resolve(root));
  if (resolvedPrivateRoot) resolvedStrictRoots.push(resolvedPrivateRoot);
  let usedRelaxedSystemAncestor = false;

  // Audit the filesystem root itself (the comment above claims the whole chain is
  // checked; the segment loop below starts at /<first>).
  let rootSt: Stats;
  try {
    rootSt = lstatImpl(sep);
  } catch {
    return 'untrusted';
  }
  if (directoryTrust(rootSt, uid) === 'untrusted') return 'untrusted';
  let belowStickySharedDir = isStickySharedDirectory(rootSt);

  let cur: string = sep;
  for (let i = 0; i < segments.length; i++) {
    cur = i === 0 ? join(sep, segments[0]) : join(cur, segments[i]);
    const isFinal = i === segments.length - 1;
    const isPrivateRoot = resolvedPrivateRoot === cur;
    let st: Stats;
    try {
      st = lstatImpl(cur);
    } catch {
      // Once a foreign ancestor has made the original subtree replaceable, do
      // not create anything below it. A missing tail has no existing descendant
      // left to audit, so relocation is safe and avoids symlink-swap side effects.
      if (usedRelaxedSystemAncestor) return 'ok-relaxed';
      // Missing component: every ancestor already verified → create just this one.
      // A private root is born 0700; all other components retain the old mode.
      try {
        mkdirImpl(cur, { mode: isPrivateRoot ? 0o700 : 0o755 });
      } catch (err) {
        // A concurrent creator may have won the race between lstat and mkdir
        // (EEXIST). That is not an unwritable root: re-stat and run the same
        // trust check on the entry the other creator produced.
        if ((err as NodeJS.ErrnoException | null)?.code !== 'EEXIST') return 'unwritable';
      }
      try {
        st = lstatImpl(cur);
      } catch {
        return 'unwritable';
      }
    }
    // The private boundary belongs to THIS euid, not merely root. Tighten only
    // this botmux-named directory, then re-lstat so a racer cannot substitute a
    // symlink or foreign directory between chmod and acceptance.
    if (isPrivateRoot) {
      const validPrivateRoot = (candidate: Stats): boolean =>
        uid !== undefined && candidate.uid === uid
        && candidate.isDirectory() && !candidate.isSymbolicLink()
        && (candidate.mode & 0o7777) === 0o700;
      if (!st.isDirectory() || st.isSymbolicLink() || uid === undefined || st.uid !== uid) {
        return 'untrusted';
      }
      if ((st.mode & 0o7777) !== 0o700) {
        if (usedRelaxedSystemAncestor) return 'ok-relaxed';
        try {
          chmodSync(cur, 0o700);
          st = lstatImpl(cur);
        } catch {
          return 'unwritable';
        }
      }
      if (!validPrivateRoot(st)) return 'untrusted';
    }
    const strictOwnership = belowStickySharedDir
      || resolvedStrictRoots.some(root => isAtOrBelow(cur, root));
    const trust = strictOwnership ? strictUserDirectoryTrust(st, uid) : systemAncestorTrust(st, uid);
    if (trust === 'ok') {
      if (!strictOwnership && !ownerIsTrusted(st.uid, uid)) usedRelaxedSystemAncestor = true;
      belowStickySharedDir ||= isStickySharedDirectory(st);
      continue;
    }
    // The botmux-self-built final extensions DIRECTORY may be tightened when it is
    // a real directory we own. A regular file/socket (or a symlink — lstat reports
    // isDirectory() false) is never chmod'd: doing so would mutate a non-directory
    // entry the caller must instead reject as untrusted.
    if (isFinal && st.isDirectory() && uid !== undefined && st.uid === uid) {
      // Do not chmod through a replaceable foreign ancestor either. The final
      // euid-owned directory needs no repair because it will not be loaded.
      if (usedRelaxedSystemAncestor) return 'ok-relaxed';
      try {
        chmodSync(cur, st.mode & ~0o022);
      } catch {
        return 'unwritable';
      }
      continue;
    }
    return 'untrusted';
  }
  return usedRelaxedSystemAncestor ? 'ok-relaxed' : 'ok';
}

/** Writer seam (defaults to the atomic temp+rename helper) so fault injection can
 *  force a failed commit without relying on root-bypassed permission bits. */
type ExtensionWriter = typeof atomicWriteFileSync;

/** Write the hash-named leaf and accept it only after strict verification. */
function writeAndVerifyExtension(
  extDir: string,
  fileName: string,
  writeExtension: ExtensionWriter,
  lstatImpl: (path: string) => Stats,
): string | undefined {
  const extPath = join(extDir, fileName);
  try {
    if (!isVerifiedExtensionLeaf(extPath, lstatImpl)) {
      // followTargetSymlink:false → the rename replaces a symlink leaf instead
      // of writing through it to an arbitrary victim target.
      writeExtension(extPath, PI_TURN_BOUNDARY_EXTENSION_SOURCE, { mode: 0o644, followTargetSymlink: false });
    }
  } catch {
    // Write failed (read-only mount / ENOSPC): fall through to strict verify so a
    // partial/wrong file is never returned.
  }
  return isVerifiedExtensionLeaf(extPath, lstatImpl) ? extPath : undefined;
}

/** Materialize only on a fully trusted chain whose botmux-owned private root is
 * exactly 0700 and owned by this euid. A candidate that itself depends on the
 * mounted-home relaxation is skipped rather than reintroducing the same race. */
function materializePrivateExtension(
  fileName: string,
  writeExtension: ExtensionWriter,
  mkdirImpl: typeof mkdirSync,
  lstatImpl: (path: string) => Stats,
  strictRoots: readonly string[],
): string | undefined {
  for (const candidate of privateExtensionRootCandidates()) {
    const trust = ensureTrustedExtensionDir(
      candidate.dir, mkdirImpl, lstatImpl, strictRoots, candidate.base,
    );
    if (trust !== 'ok') continue;
    const result = writeAndVerifyExtension(candidate.dir, fileName, writeExtension, lstatImpl);
    if (result) return result;
  }
  return undefined;
}

/** Materializes the embedded turn-boundary extension JS file.
 *
 *  Primary root is the policy-granted `<canonicalBotmuxHome>/pi-skills/extensions`.
 *  If that chain is security-untrusted we fail closed (return undefined; the Pi/OMP
 *  adapter then THROWS and refuses to start) rather than relocating around a
 *  poisoned user-controlled path. If it is merely unwritable (degenerate layout
 *  such as SESSION_DATA_DIR=/data → home `/`), we fall back to
 *  `<sessionDataDir>/pi-skills/extensions`, writable by construction and granted
 *  read-only by fs-policy (`${sessionDataDir}/pi-skills`).
 *
 *  If an otherwise-valid chain relies on a foreign system ancestor, neither
 *  primary nor fallback is safe to load: its owner can replace the whole subtree
 *  after verification. Relocate to a fully trusted per-euid 0700 runtime root.
 *  A genuinely untrusted user boundary remains fatal and is never bypassed.
 *
 *  Returns undefined when no verified file can be produced; the adapter's
 *  buildArgs then THROWS and the session refuses to start (fail-closed security
 *  boundary, not a degraded timeout-backstop path). */
export function materializePiTurnBoundaryExtension(
  writeExtension: ExtensionWriter = atomicWriteFileSync,
  deps?: { mkdir?: typeof mkdirSync; lstat?: (path: string) => Stats },
): string | undefined {
  const mkdirImpl = deps?.mkdir ?? mkdirSync;
  const lstatImpl = deps?.lstat ?? lstatSync;
  const fileName = piTurnBoundaryExtensionFileName();

  const primaryHome = canonicalPiHomeDir();
  const dataRoot = canonicalSessionDataDir();
  const strictRoots = extensionStrictRoots(primaryHome, dataRoot);
  const primaryDir = join(primaryHome, 'pi-skills', 'extensions');
  const primaryTrust = ensureTrustedExtensionDir(primaryDir, mkdirImpl, lstatImpl, strictRoots);
  if (primaryTrust === 'ok-relaxed') {
    return materializePrivateExtension(fileName, writeExtension, mkdirImpl, lstatImpl, strictRoots);
  }
  if (primaryTrust === 'ok') {
    const primary = writeAndVerifyExtension(primaryDir, fileName, writeExtension, lstatImpl);
    if (primary) return primary;
  } else if (primaryTrust === 'untrusted') {
    return undefined;
  }

  // Availability fallback: a botmux-managed pi-skills tree under the data root.
  const fallbackDir = join(dataRoot, 'pi-skills', 'extensions');
  const fallbackTrust = ensureTrustedExtensionDir(fallbackDir, mkdirImpl, lstatImpl, strictRoots);
  if (fallbackTrust === 'ok-relaxed') {
    return materializePrivateExtension(fileName, writeExtension, mkdirImpl, lstatImpl, strictRoots);
  }
  if (fallbackTrust === 'ok') {
    const fallback = writeAndVerifyExtension(fallbackDir, fileName, writeExtension, lstatImpl);
    if (fallback) return fallback;
  }
  return undefined;
}

/** Long Pi/OMP options that consume the NEXT token as their value (mirrors
 *  `pi --help`). The scanner must skip that value even when it looks like an
 *  option (e.g. `--name '--extension=/tmp/title.js'` is a title, not a flag).
 *  `--extension`/`-e` are handled separately because they are the flags we
 *  extract. Boolean flags and optional-value flags (`--list-models [search]`)
 *  are intentionally absent: their next token is a real option/positional. */
const PI_VALUE_OPTIONS = new Set([
  'provider', 'model', 'api-key', 'system-prompt', 'append-system-prompt', 'mode',
  'session', 'session-id', 'fork', 'session-dir', 'agent-dir', 'name', 'models',
  'tools', 'exclude-tools', 'thinking', 'skill', 'prompt-template', 'theme',
  'use-theme', 'export', 'tui-mode',
]);

/** Short Pi/OMP options that consume a separate value token (`-n <name>`,
 *  `-t <tools>`, `-xt <tools>`). `-e` is handled separately. Exact-token match
 *  only, so boolean clusters like `-nt`/`-ne` are not mistaken for `-n`. */
const PI_SHORT_VALUE_OPTIONS = new Set(['n', 't', 'xt']);

/** oh-my-pi's REQUIRED-value long options. This mirrors the authoritative
 *  `STRING_SETTERS` keys in @oh-my-pi/pi-coding-agent v18.10.1
 *  `src/cli/flag-tables.ts` (whose parseArgs consumes the separate successor
 *  unconditionally, even if flag-looking) PLUS the hardcoded `--profile` /
 *  `--alias` branches in args.ts. `--extension`/`--hook` are code-loaders and
 *  are extracted first; they are omitted here. `--plan` is a plain STRING_SETTER
 *  in the launch parser (consumes a flag-looking successor too); the
 *  EXTENSION_SHADOWABLE special case only affects the bootstrap/subcommand
 *  helper, not parseArgs. Keep this set in sync when OMP is upgraded. */
const OMP_VALUE_OPTIONS = new Set([
  '--cwd', '--config', '--add-dir', '--mode', '--fork', '--provider', '--model',
  '--smol', '--slow', '--goal', '--plan', '--prewalk-into', '--plan-yolo-into',
  '--max-time', '--service-tier', '--api-key', '--system-prompt',
  '--system-prompt-template', '--append-system-prompt', '--provider-session-id',
  '--prompt-cache-key', '--session-dir', '--models', '--tools', '--thinking',
  '--export', '--trusted-extension', '--plugin-dir', '--skills', '--approval-mode',
  // Hardcoded unconditional value branches in parseArgs:
  '--profile', '--alias',
].map((f) => f.slice(2)));

/** OMP options whose value is OPTIONAL. `--resume`/`-r`/`--session` take an
 *  id/path but with no value mean "open the picker"; the real parser does NOT
 *  consume a following flag-looking token (it sets the value to undefined and
 *  continues). Per flag-tables OPTIONAL_FLAGS. */
const OMP_OPTIONAL_VALUE_LONG = new Set(['resume', 'session']);
const OMP_OPTIONAL_VALUE_SHORT = new Set(['r']);
/** OMP has no REQUIRED short value options: `-e` is a code-loader (handled
 *  separately) and `-r` is optional-value (above). */
const OMP_SHORT_VALUE_OPTIONS = new Set<string>();

/** Code-loading long flags that must be extracted (not merely arity-skipped).
 *  `--extension` is common to Pi and OMP; OMP additionally loads `--hook`
 *  files through its module loader. Botmux never injects `--hook`, so any such
 *  path is an untrusted user code-loader candidate. */
const CODE_LOAD_LONG: Record<'pi' | 'omp', Set<string>> = {
  pi: new Set(['extension']),
  omp: new Set(['extension', 'hook']),
};

/** A separate token that looks like an option must not be consumed as the value
 *  of an OPTIONAL-value option (OMP `--resume`). */
const isFlagLookingToken = (token: string | undefined): boolean =>
  token !== undefined && token.startsWith('-') && token !== '-';

/** Extract EVERY `--extension <path>` / `--extension=<path>` / `-e <path>` /
 *  `-e<path>` value from the FINAL argv. The argv is the single source of truth
 *  for what Pi/OMP will actually open, so policy/Darwin grants must be derived
 *  from it rather than re-resolving (which could diverge for an injected/
 *  non-deterministic resolver).
 *
 * Syntax matched against the real Pi/OMP help and launch probes:
 *  - Pi: `--extension, -e <path>` (separate value, repeatable); OMP:
 *    `-e, --extension=<value>`.
 *  - The separated value is consumed VERBATIM even when it starts with `-`
 *    (`--extension -unverified.js` is a real load); skipping dash-prefixed
 *    values let an untrusted extension bypass the guard.
 *  - Other value-taking options (`--name`, `--model`, `-n`, …) have their value
 *    skipped arity-aware, so a value that itself looks like `--extension=…` is
 *    not misread as an extension flag.
 *  - A standalone `--` ends option parsing: tokens after it are positional
 *    (message / @file), so a later `--extension` is text, not a flag. */
export function extractAllPiExtensionArgvPaths(
  args: readonly string[],
  options: { flavor?: 'pi' | 'omp' } = {},
): string[] {
  const flavor = options.flavor === 'omp' ? 'omp' : 'pi';
  const valueLongOptions = flavor === 'omp' ? OMP_VALUE_OPTIONS : PI_VALUE_OPTIONS;
  const valueShortOptions = flavor === 'omp' ? OMP_SHORT_VALUE_OPTIONS : PI_SHORT_VALUE_OPTIONS;
  const optionalLong = flavor === 'omp' ? OMP_OPTIONAL_VALUE_LONG : new Set<string>();
  const optionalShort = flavor === 'omp' ? OMP_OPTIONAL_VALUE_SHORT : new Set<string>();
  const codeLoadNames = CODE_LOAD_LONG[flavor];
  const out: string[] = [];
  let optionsEnded = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (optionsEnded) break;
    if (arg === '--') {
      optionsEnded = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (codeLoadNames.has(name)) {
        // Code-loading flag (--extension, OMP --hook): extract its path so the
        // trust resolver validates it. Equals form is attached; separate form
        // consumes the next token verbatim (even if dash-prefixed).
        if (eq !== -1) {
          out.push(arg.slice(eq + 1));
        } else {
          const value = args[i + 1];
          if (value !== undefined) { out.push(value); i++; }
        }
        continue;
      }
      if (eq === -1) {
        const next = args[i + 1];
        if (optionalLong.has(name)) {
          // Optional value: only consume a non-flag-looking token; otherwise the
          // option is valueless and the next token is parsed on its own.
          if (next !== undefined && !isFlagLookingToken(next)) { i++; }
        } else if (valueLongOptions.has(name) && next !== undefined) {
          // Required value: consume unconditionally (a value may look like an
          // option, e.g. --cwd --extension=assets).
          i++;
        }
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      // `-e` separate / `-e<path>` / `-e=<path>` attached (both Pi and OMP).
      if (arg === '-e') {
        const value = args[i + 1];
        if (value !== undefined) { out.push(value); i++; }
        continue;
      }
      if (arg.startsWith('-e') && arg.length > 2) {
        let value = arg.slice(2);
        if (value.startsWith('=')) value = value.slice(1);
        if (value) out.push(value);
        continue;
      }
      const shortName = arg.slice(1);
      if (optionalShort.has(shortName)) {
        // OMP `-r` optional value: consume only a non-flag-looking next token.
        const next = args[i + 1];
        if (next !== undefined && !isFlagLookingToken(next)) { i++; }
        continue;
      }
      // Exact separate-value required short options for this flavor
      // (`-n/-t/-xt` on Pi). Exact-token match so boolean clusters are untouched.
      if (valueShortOptions.has(shortName) && i + 1 < args.length) {
        i++;
      }
      // Other short flags / boolean clusters (`-nt`, `-ne`, `-h`, `-v`): no
      // separate value to skip.
      continue;
    }
    // Positional argument.
  }
  return out;
}

const HASHED_EXTENSION_RE = /^pi-turn-boundary-extension\.[0-9a-f]{16}\.js$/;

/**
 * Return the read-only root that may be granted through the no-transport / Darwin
 * verified channel for an extension path taken from argv — but ONLY when that path
 * is the actual content-hashed materialized file under a botmux-managed
 * `pi-skills/extensions` root AND it passes the same full chain + leaf trust
 * checks materialization uses. Source-tree sibling files and arbitrary injected
 * paths (e.g. a custom resolver pointing at ~/.ssh/pi-ext.js) return undefined and
 * stay on the ordinary channel / existing install-root grant.
 */
export function classifyVerifiedExtensionDir(
  extPath: string | undefined,
  deps?: { mkdir?: typeof mkdirSync; lstat?: (path: string) => Stats },
): string | undefined {
  if (!extPath || !isAbsolute(extPath)) return undefined;
  const dir = dirname(extPath);
  if (!HASHED_EXTENSION_RE.test(basename(extPath))) return undefined;
  const mkdirImpl = deps?.mkdir ?? mkdirSync;
  const lstatImpl = deps?.lstat ?? lstatSync;
  const primaryHome = canonicalPiHomeDir();
  const dataRoot = canonicalSessionDataDir();
  const privateRoots = privateExtensionRootCandidates();
  const managedRoots: { dir: string; privateRoot?: string }[] = [
    { dir: join(primaryHome, 'pi-skills', 'extensions') },
    { dir: join(dataRoot, 'pi-skills', 'extensions') },
    ...privateRoots.map(candidate => ({ dir: candidate.dir, privateRoot: candidate.base })),
  ];
  const matched = managedRoots.find(root => resolve(dir) === resolve(root.dir));
  if (!matched) return undefined;
  // A relaxed original tree is deliberately NOT an authorized load root. Private
  // candidates additionally enforce their exact euid-owned 0700 boundary.
  if (ensureTrustedExtensionDir(
    matched.dir, mkdirImpl, lstatImpl, extensionStrictRoots(primaryHome, dataRoot), matched.privateRoot,
  ) !== 'ok') return undefined;
  if (!isVerifiedExtensionLeaf(extPath, lstatImpl)) return undefined;
  return dir;
}

/**
 * Resolve the per-spawn verified extension roots from the FINAL argv. This is the
 * single authorization source the worker feeds to fs-policy and the Darwin carve.
 * Repeated identical `--extension` values are deduped.
 *
 * Two kinds of distinct paths are legitimate:
 *  - the botmux turn-boundary extension: content-hashed + trust-verified under a
 *    managed root → returned as a verified root;
 *  - the daemon-generated per-session long initial-prompt extension
 *    (`pi-initial-prompt-extension.mjs`) living inside one of the worker's
 *    session-owned `daemonOwnedExtensionRoots` → allowed but NOT returned, because
 *    that root is authorized through the separate session-owned channel
 *    (`sessionOwnedReadonlyRoots`).
 * Any OTHER distinct path is a genuine user-supplied extra `--extension` and is a
 * fail-closed error: botmux cannot verify what it loads, and Pi loads every
 * `--extension`.
 */
export interface ResolvePiExtensionRootsOptions {
  /** Session-owned directories that may contain the daemon-generated auxiliary
   *  extension (Pi long initial-prompt channel). Paths must sit directly in one. */
  daemonOwnedExtensionRoots?: readonly string[];
  /** Fail closed on an unrecognized `--extension`. Defaults to true for fresh
   *  launches. Set false for a persistent reattach: no new Pi process loads the
   *  rebuilt argv (the live pane keeps its own extension/profile), so an
   *  unrecognized extra must not block re-wiring recovery. Verified roots are
   *  still returned best-effort. NOTE: a predicted reattach can still downgrade
   *  to a real fresh spawn, so the actual fresh-launch boundary must re-run a
   *  strict validation (see validateFreshLaunch in SpawnOpts); this flag only
   *  governs the early root-derivation pass. */
  strict?: boolean;
  /** Which Pi-family CLI's option syntax to parse for arity-aware value
   *  skipping. `pi` (default) and `oh-my-pi` have different value options. */
  flavor?: 'pi' | 'omp';
  /** Require at least one botmux turn-boundary extension (trust-verified hash
   *  dir or the absolute bundled source) in argv. Used by the authoritative
   *  fresh-spawn gate so a predicted-reattach that skipped materialization and
   *  then downgrades to a real fresh launch fails closed instead of starting
   *  without the boundary extension. The daemon initial-prompt extension alone
   *  does not satisfy this. */
  requireBoundary?: boolean;
}

export function resolveVerifiedPiExtensionRoots(
  args: readonly string[],
  options: ResolvePiExtensionRootsOptions = {},
): string[] {
  const strict = options.strict !== false;
  const distinct = [...new Set(extractAllPiExtensionArgvPaths(args, { flavor: options.flavor }))];
  const roots: string[] = [];
  const unsupported: string[] = [];
  let boundarySeen = false;
  const bundledSource = bundledSourceTurnBoundaryPath();
  for (const extPath of distinct) {
    const verifiedDir = classifyVerifiedExtensionDir(extPath);
    if (verifiedDir) {
      roots.push(verifiedDir);
      boundarySeen = true;
      continue;
    }
    if (isDaemonOwnedInitialPromptExtension(extPath, options.daemonOwnedExtensionRoots ?? [])) {
      continue;
    }
    // Dev/source runs load the botmux-bundled source boundary directly (the
    // compiled build materializes a verified hash copy above). It is owned by
    // botmux and already covered by the install-root grant, so it is allowed but
    // yields no verified root. Only an ABSOLUTE path may match: a relative path
    // is resolved against the WORKER cwd here, but the child resolves it against
    // cfg.workingDir (or the scratch clone cwd), which can be a different file.
    // Botmux's own injected path is always absolute (import.meta.url-derived).
    if (isAbsolute(extPath) && bundledSource && resolve(extPath) === resolve(bundledSource)) {
      boundarySeen = true;
      continue;
    }
    unsupported.push(extPath);
  }
  // Every --extension Pi loads must be botmux-owned: either the trust-verified
  // turn-boundary extension or the daemon-generated session initial-prompt
  // extension. A user-supplied extra path cannot be authorized or trusted here,
  // so a FRESH launch fails closed rather than start with an unvetted extension.
  // A persistent reattach launches no new process, so it must not be blocked.
  if (strict && unsupported.length > 0) {
    throw new Error(
      `Unsupported --extension/--hook code-loader path(s) for Pi/OMP: ${unsupported.join(', ')}. `
      + 'Botmux authorizes only its trust-verified turn-boundary extension and the '
      + 'session-owned initial-prompt extension; remove the extra --extension/--hook from CLI_EXTRA_ARGS.',
    );
  }
  // Authoritative fresh gate: a real fresh Pi/OMP launch always carries the
  // boundary extension. If a predicted reattach skipped materialization and the
  // backend downgraded to fresh, fail closed here rather than launch unprotected.
  if (options.requireBoundary && !boundarySeen) {
    throw new Error(
      'Pi/OMP fresh launch is missing the botmux turn-boundary extension; '
      + 'refusing to start without it (reattach materialization was skipped and the '
      + 'launch downgraded to fresh).',
    );
  }
  return [...new Set(roots)];
}

/**
 * The botmux-bundled SOURCE turn-boundary extension used in dev/source runs
 * (not the compiled binary, which materializes a hash-named copy). This is the
 * single sibling-candidate resolution shared by piTurnBoundaryExtensionPath and
 * the argv guard, so the guard recognizes exactly the path the adapter injects.
 * It grants NO verified root — the source tree is already covered by the
 * botmux install-root read-only rules. Returns undefined in compiled form.
 */
function bundledSourceTurnBoundaryPath(): string | undefined {
  if (isStandaloneBinary()) return undefined;
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    resolve(here, 'pi-turn-boundary-extension.js'),
    resolve(here, 'pi-turn-boundary-extension.mjs'),
    resolve(here, 'pi-turn-boundary-extension.ts'),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Recognize the daemon-owned long initial-prompt extension: exact basename AND a
 * path directly inside one of the worker's session-owned initial-prompt roots.
 * The root list is computed from SESSION_DATA_DIR + the current session id, so a
 * same-named file elsewhere (including another session's dir) is not accepted.
 */
export function isDaemonOwnedInitialPromptExtension(
  extPath: string | undefined,
  daemonOwnedRoots: readonly string[],
): boolean {
  if (!extPath || !isAbsolute(extPath)) return false;
  if (basename(extPath) !== PI_INITIAL_PROMPT_EXTENSION_BASENAME) return false;
  const extDir = resolve(dirname(extPath));
  return daemonOwnedRoots.some((root) => {
    if (!root) return false;
    return extDir === resolve(root);
  });
}

/**
 * Transcript dir of ONE botmux session under the oncall file sandbox:
 * `~/.pi/agent/sessions/botmux/<sessionId>` (the oh-my-pi / ebsd shape). The
 * sandbox grants Pi's agent dir read-write (settings / trust / models stores
 * take proper-lockfile locks next to their files), masks the shared
 * `sessions/` tree and re-opens only this dir, so a sandboxed Pi cannot read
 * sibling sessions' transcripts. Unsandboxed Pi keeps its native cwd buckets
 * (no `--session-dir`), so existing sessions resume exactly as before. The
 * layout then follows the session, not the current sandbox setting: a
 * sandboxed resume first copies the native transcript into this dir
 * (adoptPiTranscriptIntoBotmuxDir), an unsandboxed restart of a session that
 * has one keeps using it, and the bridge prefers it.
 */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function safeShellArg(value: string): string {
  return /^[A-Za-z0-9._-]+$/.test(value) ? value : shellQuote(value);
}

export function piSandboxSessionDir(sessionId: string): string {
  if (!sessionId || sessionId === '.' || sessionId === '..' || /[/\\]/.test(sessionId)) {
    throw new Error(`Invalid Botmux session id for Pi: ${sessionId}`);
  }
  let home = homedir();
  try { home = realpathSync(home); } catch { /* lexical fallback */ }
  return join(home, '.pi', 'agent', 'sessions', 'botmux', sessionId);
}

/** Launch argv for Pi. Split out from `buildArgs` so the extension-missing
 *  branch is reachable in a test: that branch only happens inside a compiled
 *  binary, which no test executes, and it is the branch whose regression kills
 *  every Pi session. Taking the resolved path as a parameter lets a test drive
 *  BOTH sides without stubbing the filesystem. */
export function buildPiArgs(opts: {
  sessionId: string;
  resume?: boolean;
  /** Exact per-session transcript dir (oncall sandbox only, see piSandboxSessionDir). */
  sessionDir?: string;
  initialPrompt?: string;
  nativeSessionTitle?: string;
  model?: string;
  /** BotMux reasoning level mapped to Pi's `--thinking`. Pre-filtered to
   *  PI_REASONING_EFFORTS by buildArgs; anything else must not reach argv. */
  thinking?: string;
  turnBoundaryExtension: string | undefined;
  builtinSkillsDir?: string;
  skillPluginDir?: string;
}): string[] {
  const args: string[] = [];
  // Pi's `stopReason:"error"` is a PER-REQUEST failure that its agent loop
  // retries inside the same turn, so the transcript alone cannot say when a
  // turn really ended. This extension appends Pi's own `agent_settled` boundary
  // into the session JSONL the bridge already reads. Present on every
  // Botmux-spawned Pi (a hand-started `pi` is unaffected, since the flag lives
  // only in the argv we build). See pi-turn-boundary-extension.ts.
  if (opts.turnBoundaryExtension) args.push('--extension', opts.turnBoundaryExtension);
  args.push('--session-id', opts.sessionId);
  if (opts.sessionDir) args.push('--session-dir', opts.sessionDir);
  // Resume opens the existing session file and then appends session_info.
  // Pi takes the name from the last record, so `--name` on resume overwrites a
  // title the user changed inside the CLI. Fresh spawns are the only ones that
  // should stamp the Botmux title.
  if (!opts.resume && opts.nativeSessionTitle?.trim()) args.push('--name', opts.nativeSessionTitle.trim());
  if (opts.model?.trim()) args.push('--model', opts.model.trim());
  // Pi restores the session's own thinking level from its transcript. Passing
  // the Bot default on resume would override a change made inside that session.
  if (!opts.resume && opts.thinking) args.push('--thinking', opts.thinking);
  if (opts.builtinSkillsDir) args.push('--skill', opts.builtinSkillsDir);
  if (opts.skillPluginDir) args.push('--skill', opts.skillPluginDir);
  // Pi's interactive mode processes positional initial messages after TUI
  // startup, avoiding stdin races while keeping the native TUI visible.
  if (opts.initialPrompt) args.push(opts.initialPrompt);
  return args;
}

/**
 * Resolve BotConfig.model to pi's --model flag against the ENV the pi process
 * will actually be spawned with, and log every implicit decision. The rewrite
 * crosses a config boundary (bots.json slug → pi-side settings.defaultProvider),
 * so silence would make "configured X but argv says Y" unauditable; the bare
 * passthrough additionally warns how pi itself fails on a cross-provider id.
 */
export function resolvePiModelForSpawn(
  model: string | undefined,
  childEnv: NodeJS.ProcessEnv,
): string | undefined {
  const resolution = resolvePiModel(model, { env: childEnv });
  switch (resolution.kind) {
    case 'none':
      return undefined;
    case 'qualified':
      logger.debug(`pi: --model "${resolution.flag}" already provider-qualified; passed as-is`);
      return resolution.flag;
    case 'prefixed':
      logger.info(
        `pi: --model "${model!.trim()}" → "${resolution.flag}" ` +
          `(qualified with settings.defaultProvider="${resolution.provider}" from ${resolution.settingsPath})`,
      );
      return resolution.flag;
    case 'bare': {
      const ambiguityHint = 'pi exits when this id is ambiguous across authenticated providers (use provider/id)';
      if (resolution.state === 'invalid') {
        logger.warn(
          `pi: --model "${resolution.flag}" left unqualified: settings file ${resolution.settingsPath} is unreadable; ${ambiguityHint}`,
        );
      } else {
        logger.info(
          `pi: --model "${resolution.flag}" left unqualified (no defaultProvider in ${resolution.settingsPath}); ${ambiguityHint}`,
        );
      }
      return resolution.flag;
    }
  }
}

/** Pi's busy status line, matched against ANSI-stripped PTY / viewport text.
 *  Pi 1.x renders pi-tui's Loader as `<frame> <message>`: a braille spinner
 *  frame, a space, then the default message `Working` with no ellipsis — on
 *  1.3.0 it sits in the editor's top border as `── ⠴ Working ───`, repainted
 *  every 80ms while the turn runs. Older builds printed `Working...`. The
 *  spinner frame is required so prose like "Working through the fix" in a
 *  reply cannot pass for the status line. */
export const PI_BUSY_PATTERN = /[\u2800-\u28FF] Working\b|^[ \t]*(?:● )?Working\.\.\.(?: \(esc to interrupt\))?[ \t]*$/m;

/** Pi's own warning that the install it runs from was upgraded underneath it
 *  (a global `npm i -g` while the session was open). Pi checks this after a
 *  failed request, because code it loads on demand then fails with "Cannot
 *  find module" until the process restarts, and renders it as its own line:
 *  `Warning: pi was updated to <installed> while this session was running
 *  (<running>). …`. Matched on ANSI-stripped PTY text, where a wrapped line
 *  can lose the space at the wrap, hence the `\s*` between words; both
 *  versions must look like versions, so source code or docs that merely quote
 *  the sentence do not match. */
const PI_INSTALL_UPDATED_PATTERN =
  /Warning:\s*pi\s*was\s*updated\s*to\s*(\d[\w.+-]*?)\s*while\s*this\s*session\s*was\s*running\s*\((\d[\w.+-]*)\)/;

export function parsePiInstallUpdatedNotice(text: string): { installedVersion: string; runningVersion: string } | undefined {
  const match = PI_INSTALL_UPDATED_PATTERN.exec(text);
  return match ? { installedVersion: match[1]!, runningVersion: match[2]! } : undefined;
}

/** Decide whether a Pi upgrade notice can be proven to belong to another process.
 * A stable explicit path plus an unchanged installed version provides that proof.
 * A bare PATH name does not: its first entry may disappear during an upgrade and
 * inspection can fall through to a different install still at the running version. */
export function classifyPiInstallUpdatedNotice(
  bin: string,
  installedVersion: string | undefined,
  notice: { installedVersion: string; runningVersion: string },
): { action: 'ignore' } | { action: 'report'; installedVersion: string } {
  if (installedVersion === notice.runningVersion && isExecutablePathReference(bin)) return { action: 'ignore' };
  return {
    action: 'report',
    installedVersion: installedVersion === notice.runningVersion
      ? notice.installedVersion
      : installedVersion ?? notice.installedVersion,
  };
}

/** Version of the Pi install `bin` runs from, read from that package's
 *  package.json — the file Pi itself re-reads for the warning above. Undefined
 *  when `bin` does not lead into a Pi package (a wrapper script, say). */
export function readPiInstallVersion(
  bin: string,
  options: ExecutableInspectionOptions = {},
): string | undefined {
  const real = resolveExecutableForInspection(bin, options);
  if (!real) return undefined;
  let dir = dirname(real);
  for (let depth = 0; depth < 6; depth++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      if (typeof pkg?.name === 'string' && /(?:^|\/)pi-coding-agent$/.test(pkg.name)) {
        return typeof pkg.version === 'string' ? pkg.version : undefined;
      }
    } catch { /* not the package root yet — keep walking up */ }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/** Adapter for Pi coding-agent's native TUI (`pi`).
 *
 *  ## Type-ahead (re-enabled 2026-08; first tried b2c2ba67, reverted next day
 *  b7dfa0c0 because Pi then had NO turn boundary at all — only the screen marker
 *  `Working...` — so merging multiple busy-period inputs mis-attributed the
 *  final reply / crossed Lark cards).
 *
 *  What changed since the revert: PR #327 (2026-06-30) added Pi's per-session
 *  JSONL transcript bridge (`services/pi-transcript.ts`). Pi's `AssistantMessage`
 *  carries a `stopReason` (`@earendil-works/pi-ai`:
 *  `"stop" | "length" | "toolUse" | "error" | "aborted"`), and `drainPiTranscript`
 *  emits an `assistant_final` on every terminal stopReason (incl. empty
 *  error/aborted turns). That gives CodexBridgeQueue a per-turn user/final pair
 *  to attribute the reply for ordinary turns — enough for type-ahead.
 *
 *  Pi's Message Queue is an active-turn STEER (verified on 0.80.6 — the TUI
 *  shows "Steering: …" + "Alt+Up to edit all queued messages"): a message
 *  submitted while a turn runs is pulled into that same turn, which emits one
 *  merged final (transcript: user1 → tools → user2 → assistant_final, user2
 *  written at dequeue time). This is the identical shape Codex/Grok produce, and
 *  CodexBridgeQueue's HOL-block-drop + dequeue-time markTimeMs override attribute
 *  the single final to the newest matching Lark turn. We deliberately do NOT set
 *  `mergeQueuedInput`: each Lark message keeps its own botmux turn / card, and
 *  the steer merge is reconciled by the bridge queue rather than by pre-squashing
 *  the queue (which the revert-era code did, collapsing distinct cards).
 *
 *  ## Why NOT `reliableTurnTerminal` (type-ahead does not need it)
 *  Type-ahead is gated on `supportsTypeAhead` alone (input-gate.ts); reply
 *  attribution rides the structured-bridge allowlist (pi is in it), not this
 *  flag. `reliableTurnTerminal` is a STRONGER promise — an authoritative,
 *  always-on-disk end-of-turn boundary — that Pi cannot honestly make (verified
 *  on 0.80.6, PR #710 review):
 *    1. Pi's SessionManager writes the JSONL with short-lived `appendFileSync`
 *       (open→append→close); the process holds NO fd on the session file, even
 *       mid-turn (empirically: /proc/<pid>/fd + lsof show nothing across a whole
 *       turn). So a pid→session follow can't track `/new`/`/resume`/fork
 *       rotation, and durable meeting delivery has no reliable boundary.
 *    2. A custom tool returning `terminate:true` ends the agent right after the
 *       toolResult with the last assistant record being `toolUse` (not a
 *       terminal stopReason), and `terminate` is not persisted — so that turn
 *       has no on-disk end marker.
 *  Setting `reliableTurnTerminal` would (a) claim VC-meeting delivery eligibility
 *  Pi can't honor and (b) suppress the busy-marker idle probe Pi actually relies
 *  on, so it stays unset — keeping Pi on its proven quiescence + busy-line
 *  ({@link PI_BUSY_PATTERN}) idle path. (Pi's screen `rate` verdict is NOT at risk here:
 *  `structuredRateLimitAuthoritative` gates on `claudeDataDir` /
 *  `emitsStructuredRateLimit`, neither of which Pi sets — Pi has no structured
 *  rate-limit emit, so it correctly keeps screen-scanning real 429s.)
 *
 *  ## Idle detection
 *  Pi is a pure-quiescence adapter (no `readyPattern`, no `injectsReadyHook`).
 *  Without `reliableTurnTerminal` the worker keeps the post-submit busy-marker
 *  idle probe and the reattach probe (`scheduleReattachIdleProbe`, gated on
 *  `busyPattern`), so a turn — and a reattached persistent pane with no new PTY
 *  output — is marked ready via the busy-line marker exactly as before this
 *  change. `assistant_final` events additionally fire idle when they land.
 *  Three guards keep quiescence honest (the raw heuristic alone mis-fires):
 *    1. Startup window: the TUI renders its input box seconds before the CLI
 *       begins consuming an argv-baked first prompt (extension/model loading).
 *       The worker holds the first ready until the turn has visibly started —
 *       the busy line seen on PTY, or the transcript's first user record
 *       (worker `spawnArgvTurnStartEvidenceSeen` gate).
 *    2. Mid-turn: pi is in STRUCTURED_BRIDGE_LIFECYCLE_BLOCKING_CLI_IDS, so a
 *       transcript-started turn without a terminal suppresses screen idle
 *       (drainPiTranscript emits terminals for stop/length-no-toolcall and the
 *       hard error/aborted edges — see pi-transcript.ts for the accepted
 *       custom-tool `terminate:true` gap).
 *    3. Post-idle: `idleToBusyPattern` flips a falsely published ready back to
 *       working when the busy line reappears. */
/** Pi session JSONL. botmux passes `--session-id`, so the adapter session id is a valid
 *  first lookup key even before the native id is known. */
export const piBridgeSpec: StructuredBridgeSpec = {
  drain: (path, offset) => drainPiTranscript(path, offset),
  locate: {
    bySessionId: (sessionId, cwd, nativeDir, adapterSessionId) =>
      findPiTranscriptBySessionId(sessionId, cwd, undefined, nativeDir, adapterSessionId),
    byPid: pid => findPiTranscriptByPid(pid)?.path,
  },
  spawn: { sessionId: 'cli-or-adapter', baseline: 'resume-aware' },
  adopt: { attach: 'split-live' },
};

export function createPiAdapter(
  pathOverride?: string,
  resolveExtensionPath: () => string | undefined = piTurnBoundaryExtensionPath,
): CliAdapter {
  const bin = resolveCommand(pathOverride ?? 'pi');
  return {
    id: 'pi',
    bridgeSpec: piBridgeSpec,
    // Whole agent dir, not just auth.json: under the oncall sandbox Pi must see
    // its models.json / settings.json (else it falls back to a built-in
    // provider and never reaches the configured one), and its settings / trust
    // stores lock via `<file>.lock` dirs created next to the files. The shared
    // `sessions/` tree inside it is masked again per session by the worker
    // (piSandboxSessionDir).
    authPaths: ['~/.pi/agent'],
    resolvedBin: bin,
    detectModels: discoverPiLocalModels,

    buildArgs({
      sessionId,
      resume,
      resumeSessionId,
      initialPrompt,
      nativeSessionTitle,
      model,
      piLauncher,
      reasoningEffort,
      botName,
      botOpenId,
      larkAppId,
      locale,
      noTransport,
      attentionSendSupported,
      triggerUserAuth,
      larkToolAppId,
      replyDelivery,
      solo,
      skillPluginDir,
      workingDir,
      env,
      extraArgs,
      trustOverride,
      projectTrusted,
      promptInjection,
      sandboxSessionDir,
      reattach,
    }) {
      const effectiveReplyDelivery = process.env[GOAL_ENV.V3_MARKER] === '1' ? 'send' : replyDelivery;
      const botmuxAppendPrompt = promptInjection === 'none' ? '' : buildBotmuxSystemPromptText({
        locale,
        botName,
        botOpenId,
        larkAppId,
        noTransport,
        attentionSendSupported,
        triggerUserAuth,
        larkToolAppId,
        replyDelivery: effectiveReplyDelivery,
        solo,
        // A native gateway's core gives this CLI no built-in plugin dir, which
        // is where it found the ask skill; it gets the ask hint here instead.
        builtinSkillBlock: builtinSkillsOffered() ? undefined : nativeGatewayAskHintBlock(locale),
        cliId: 'pi',
      });

      // Inject the Botmux routing prompt into the process environment so that
      // pi-turn-boundary-extension can append it during `before_agent_start`.
      // We deliberately do NOT pass `--append-system-prompt` via argv: Pi's CLI
      // disables native automatic discovery of project/user APPEND_SYSTEM.md
      // whenever `--append-system-prompt` is present on argv, and ahead-of-time argv
      // cannot predict runtime project trust decisions. Appending via the extension
      // after native discovery completes preserves 100% faithful native project trust
      // resolution while cleanly injecting Botmux rules.
      let turnBoundaryExt = resolveExtensionPath();
      if (!turnBoundaryExt) {
        // A predicted pure reattach does not launch a new Pi process (the live
        // pane keeps its own extension), so a transient materialization/trust
        // failure must not block recovery re-wiring. Omit the flag for the
        // rebuilt argv; if the backend authoritatively downgrades to a fresh
        // spawn, the worker's validateFreshLaunch hook re-checks and fails closed.
        if (reattach) {
          logger.warn('pi: turn-boundary extension unavailable during predicted reattach; '
            + 'omitting from rebuilt argv (live pane unaffected; fresh downgrade is gated)');
          turnBoundaryExt = undefined;
        } else {
          throw new Error(
            'Failed to resolve or materialize Pi turn-boundary extension; '
            + 'refusing to start without extension to avoid suppressing native APPEND_SYSTEM.md discovery',
          );
        }
      }

      if (env && promptInjection === 'none') clearBotmuxPromptEnv(env);
      else if (env && botmuxAppendPrompt) {
        env.BOTMUX_APPEND_SYSTEM_PROMPT = botmuxAppendPrompt;
      }

      // CJADK selects the model before starting Pi. Adding native Pi's
      // defaultProvider here can turn a valid launcher id into an unknown one.
      // Keep explicitly qualified ids intact on both paths.
      const resolvedModel = piLauncher === 'cjadk'
        ? model?.trim()
        : resolvePiModelForSpawn(model, { ...process.env, ...env });

      // Same defense as the claude adapter's `--effort` filter: the saved
      // config only ever carries a level the service layer vouched for, but a
      // hand-edited bots.json must not leak a level Pi rejects onto argv.
      const thinking = reasoningEffort && piThinkingLevels.has(reasoningEffort) ? reasoningEffort : undefined;
      // Pi may create a new conversation even on a requested resume. The
      // extension sees the actual session it opened, including custom stores.
      if (env && resume && thinking && !extraArgs?.includes('--thinking')) {
        env.BOTMUX_PI_RESUME_FALLBACK_THINKING = thinking;
      }

      // After an in-process `/new`, `/resume`, or `/fork`, the active Pi UUID
      // diverges from the Botmux session id. Resume must pass the latest
      // native id so restarts continue the post-switch conversation rather than
      // resurrecting the pre-`/new` transcript.
      const targetSessionId = resume && resumeSessionId?.trim() ? resumeSessionId.trim() : sessionId;

      return buildPiArgs({
        sessionId: targetSessionId,
        resume,
        // A session that ran sandboxed keeps its history in its own dir; an
        // unsandboxed restart must keep using it (Pi only resumes inside
        // --session-dir), or it silently starts over. Scratch sees the same
        // history through its COW view: Linux overlays the full root, while the
        // macOS launcher remaps this flag into the session's clone HOME.
        sessionDir: sandboxSessionDir
          ?? (piSessionUsesBotmuxDir(sessionId) ? piSandboxSessionDir(sessionId) : undefined),
        initialPrompt,
        nativeSessionTitle,
        model: resolvedModel,
        thinking,
        turnBoundaryExtension: turnBoundaryExt,
        builtinSkillsDir: promptInjection === 'none' || !builtinSkillsOffered() ? undefined : join(builtinPluginDirForSession(PI_PLUGIN_DIR), 'skills'),
        skillPluginDir: promptInjection === 'none' ? undefined : skillPluginDir,
      });
    },

    injectsSessionContext: true,
    pluginDir: PI_PLUGIN_DIR,
    skillDelivery: { nativeKind: 'skill-root', supportsScopedSession: true, supportsExclusive: false },

    buildResumeCommand({ sessionId, cliSessionId }) {
      const targetSessionId = cliSessionId?.trim() || sessionId;
      // A session that keeps its history in its own dir only resumes there.
      if (piSessionUsesBotmuxDir(sessionId)) {
        return `pi --session-id ${shellQuote(targetSessionId)} --session-dir ${shellQuote(piSandboxSessionDir(sessionId))}`;
      }
      return `pi --session-id ${safeShellArg(targetSessionId)}`;
    },

    prepareInitialPromptArg({ initialPrompt, sessionId, sessionDataDir }) {
      const prepared = preparePiInitialPromptArg({
        prompt: initialPrompt,
        sessionId,
        sessionDataDir,
      });
      return {
        initialPrompt: prepared.initialPromptArg,
        readonlyRoots: prepared.readonlyRoot ? [prepared.readonlyRoot] : undefined,
        cleanupPaths: prepared.filePath ? [prepared.filePath, prepared.extensionPath!] : undefined,
        cleanupDirs: prepared.cleanupDir ? [prepared.cleanupDir] : undefined,
        deferredInput: prepared.deferredInput,
      };
    },

    buildSessionRenameCommand: (title) => `/name ${title}`,
    passesInitialPromptViaArgs: true,

    async writeInput(pty: PtyHandle, content: string) {
      // Pi interprets Enter immediately after a backslash as a soft newline,
      // even when that backslash arrived in a paste. End the paste on an empty
      // line instead so the single Enter submits; Pi trims trailing whitespace
      // in submitValue(), preserving the original trailing backslash.
      const pastedContent = content.endsWith('\\') ? `${content}\n` : content;
      if (pty.pasteText && pty.sendSpecialKeys) {
        pty.pasteText(pastedContent);
        await delay(200);
        pty.sendSpecialKeys('Enter');
      } else {
        pty.write(wrapBracketedPaste(pastedContent));
        await delay(1000);
        pty.write('\r');
      }
    },

    completionPattern: undefined,
    busyPattern: PI_BUSY_PATTERN,
    // Self-heal for a falsely published ready (e.g. a startup-window quiescence
    // idle slipping past the gates): if the busy line renders AFTER an idle was
    // reported, IdleDetector fires onBusy and the worker pulls isPromptReady
    // back to false + republishes working. Safe as an idle→busy edge marker:
    // Pi's busy line is an ephemeral status line, never part of transcript
    // history redraws, so a completed turn cannot revive a closed card.
    idleToBusyPattern: PI_BUSY_PATTERN,
    readyPattern: undefined,
    // Pi's native Message Queue parks/steers submit-while-busy input; the JSONL
    // transcript bridge (drainPiTranscript) + the busy-line marker are
    // enough to attribute the reply per turn. No mergeQueuedInput: one card per
    // Lark turn. No reliableTurnTerminal: Pi holds no session fd and a
    // custom-terminate turn has no on-disk boundary — see the header for why
    // that stronger promise is unsafe (and why type-ahead does not need it).
    supportsTypeAhead: true,
    // Pi interrupts on Escape (`app.interrupt`: stop the run, cancel a retry
    // backoff or a compaction). Ctrl+C is `app.clear` — it only clears the
    // editor, and a second one within 500ms quits Pi (verified on 1.3.0) — so
    // the card's Stop button and `/stop` did not stop a running Pi turn.
    interruptKey: 'esc',
    supportsProgramStatus: true,
    systemHints: [],
    altScreen: true,
    // Pi >= 1.0 defaults to fullscreen mode, where Pi owns the transcript and
    // xterm/tmux have no usable scrollback. Let read-only Web Terminal viewers
    // use the worker's validated, rate-limited SGR wheel-only path.
    readOnlyRemoteScroll: true,
    skillsDir: '~/.pi/agent/skills',
    sandboxSessionDir: piSandboxSessionDir,
  };
}

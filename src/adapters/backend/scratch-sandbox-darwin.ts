/**
 * macOS SCRATCH sandbox: symlink-farm HOME + selective APFS clonefile COW +
 * Seatbelt confinement.
 *
 * Design: docs/design/2026-09-21-sandbox-scratch-mode.md (macOS appendix),
 * revised after real-Mac testing (PR #1513 round 2).
 *
 * Why NOT a full $HOME clone (the v1 mac attempt, rejected by real hardware):
 *  - TCC-protected trees (~/Library/Containers, Application Support for
 *    Chrome/Edge/iCloud, Photos, Music, …) make `cp` exit nonzero — every real
 *    Mac with a browser/iCloud hits this.
 *  - clonefileat(2) HANGS indefinitely on iCloud CloudDocs online placeholders.
 *
 * Symlink-farm model instead:
 *  - The clone HOME contains, for every real $HOME top-level entry, a SYMLINK
 *    to the real entry — reads stay native/zero-copy, TCC and iCloud trees are
 *    never traversed or copied (no hang, no permission failure).
 *  - Only the subtrees/files a CLI must WRITE inside the home are replaced with
 *    real APFS clonefile copies (`cp -c`, clone-on-write: zero data blocks at
 *    copy time, only changed blocks allocate): the CLI data dirs
 *    (~/.atomcode, ~/.claude, ~/.codex, ~/.qoder, ~/.trae, ~/.claude-runtime),
 *    the home top-level regular dotfiles, and the working project.
 *  - Writes that follow a plain symlink resolve to the real path, where the
 *    Seatbelt profile denies them (symlink resolution is enforced by the
 *    kernel sandbox — empirically verified across 11 symlink/hardlink cases).
 *  - Cloned credential files (~/.botmux/*) are never copied: that entry stays a
 *    symlink, and real-path read denies seal it.
 *
 * System locations stay READ-ONLY (a documented semantic difference vs Linux
 * full-root). A few host-real cache areas Foundation/cfprefsd force regardless
 * of $HOME are granted write (and documented as host-visible):
 * ~/Library/{Caches,Application Support,Logs} and /private/var/folders.
 */
import { existingBytedcliAuditSandboxRoots } from '../../core/bytedcli-invocation-audit.js';
import {
  mkdirSync,
  existsSync,
  writeFileSync,
  chmodSync,
  readFileSync,
  readdirSync,
  statSync,
  lstatSync,
  realpathSync,
  symlinkSync,
  readlinkSync,
} from 'node:fs';
import { join, dirname, isAbsolute, resolve, relative, sep, posix } from 'node:path';
import { spawnSync } from 'node:child_process';
import { botmuxShimExecLine, removeTreeUnlessMounted } from './sandbox.js';
import { atomicWriteFileSync } from '../../utils/atomic-write.js';
import {
  MCP_GATEWAY_REQUIRED_ENV,
  MCP_GATEWAY_SOCKET_ENV,
} from '../../core/plugins/mcp/environment.js';
import { PROXY_ENV_KEYS, CA_BUNDLE_ENV_KEYS } from '../../utils/child-env.js';
import type { ScratchPathMapping } from '../../services/scratch-host-view.js';
import type { ScratchFailure } from './scratch-capability.js';

export type ScratchStorage = 'disk'; // macOS: always APFS-COW-backed; the Linux
// module's same-named type is 'tmpfs' | 'disk'. Config accepts either string.

/** Max time a single clonefile subtree copy may take. Core CLI dirs get the
 *  full budget; best-effort config dirs get a short one before degrading. */
const CLONE_TIMEOUT_CORE_MS = 5 * 60_000;
const CLONE_TIMEOUT_BESTEFFORT_MS = 20_000;

/** CLI state dirs cloned REQUIRED (fail-closed): sessions/auth/config of the
 *  supported CLIs must be writable COW for scratch to function. */
export const CORE_CLONE_HOME_DIRS: ReadonlySet<string> = new Set([
  '.atomcode',
  '.claude',
  '.codex',
  '.qoder',
  '.trae',
  '.trae-cn',
  '.claude-runtime',
  // Pi stores transcripts, settings and trust state here; scratch resume needs
  // the exact own-dir history inside the clone, not a write-sealed host symlink.
  '.pi',
]);

/** User-config dirs cloned BEST-EFFORT (bounded; degrade to a write-sealed
 *  symlink on timeout/TCC). Caches/package managers/toolchains are NOT here
 *  — on a real dev account they hold hundreds of thousands of files (cargo
 *  registry, gradle/konan caches, bun/npm cache) and dominate spawn time;
 *  CLIs tolerate their writes failing (they re-download/rebuild) far better
 *  than a 7-minute session start, so they default to sealed symlinks. */
const BEST_EFFORT_CLONE_DIRS = new Set([
  '.config',
  '.local',
]);

/** Top-level dot-dirs NEVER cloned (TCC-protected / virtual / guaranteed
 *  useless to a CLI): symlinked and write-sealed. */
const NEVER_CLONE_HOME_DIRS = new Set([
  '.Trash',
]);

export interface MacScratchSandboxSpawn {
  bin: string;
  args: string[];
  env: Record<string, string>;
  outbox: string;
  mappings: ScratchPathMapping[];
  clonedHome: string;
  chdirInSandbox: string;
  cleanup: () => void;
}

interface MacScratchMeta {
  v: 2;
  platform: 'darwin';
  sid: string;
  home: string;
  clonedHome: string;
  work: { real: string; cloned: string } | null;
  chdirInSandbox: string;
  tmp: string;
  outbox: string;
  mappings: ScratchPathMapping[];
  createdAt: number;
}

const META_NAME = 'scratch.json';

function canonical(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
}

function sameVolume(a: string, b: string): boolean {
  try { return statSync(a).dev === statSync(b).dev; } catch { return false; }
}

/** `cp -c src dst` (APFS clonefile). Never -p (would copy ACL/uchg/flags that
 *  later block cleanup). Bounded timeout so a stuck/oversized subtree fails
 *  fast and the caller can degrade it to a symlink instead of hanging. */
function clonePath(src: string, dst: string, timeoutMs: number): boolean {
  try { mkdirSync(dirname(dst), { recursive: true }); } catch { /* */ }
  const r = spawnSync('/bin/cp', ['-cR', src, dst], {
    stdio: 'pipe',
    timeout: timeoutMs,
  });
  if (r.error) {
    console.error(`[scratch-darwin] cp -c timed out/errored (${src}): ${r.error.message}`);
    return false;
  }
  if (r.status !== 0) {
    console.error(`[scratch-darwin] cp -c failed (${src} → ${dst}): ${r.stderr?.toString().trim() || r.status}`);
    return false;
  }
  return existsSync(dst);
}

function has(cmd: string): boolean {
  return spawnSync('/bin/sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0;
}

function escSb(p: string): string {
  return p.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** Pure Seatbelt profile builder (unit-tested on Linux CI).
 *
 * Rule ordering (last match wins in Seatbelt):
 *  1. global `(deny file-write*)` + system/host-cache grants
 *  2. authorityRootDenies — broad READ+write seal over botmux secret roots
 *     (~/.botmux …). Emitted before the scratch-tree re-open so that when the
 *     session tree lives UNDER a sealed root (default dataDir=~/.botmux/data)
 *     the deeper grant below can carve it back out.
 *  3. writable — the session clone trees / tmp / outbox / shim (re-open)
 *  4. mcp socket literal grants
 *  5. fileDenyPaths — file/subtree credential denies + symlink-degraded
 *     subtree write-denies + user denies, emitted LAST so they always win. */
/** macOS lark-cli keystore ABSOLUTE paths that must be read+write denied
 *  inside scratch (the shared master.key + every appsecret_*.enc, and the
 *  per-bot lark-cli config). These live OUTSIDE ~/.botmux so the authority-
 *  root seal does not cover them; the Linux enumerator resolves different
 *  (~/.local/share) paths, hence the platform-specific helper.
 *
 *  Returned UNCONDITIONALLY (no existence filter): the Sealbelt rules seal
 *  whole directories by subpath regardless of what currently exists, so the
 *  guarantee must cover files created/renamed AFTER spawn (a future
 *  appsecret_<newApp>.enc, the macOS master.key.file fallback, etc.), and the
 *  real-machine probe needs the deny rule present even when it pre-creates a
 *  marker to test against. */
export function macLarkKeystoreDenies(homeReal: string): string[] {
  return [
    join(homeReal, 'Library', 'Application Support', 'lark-cli'),
    join(homeReal, '.lark-cli'),
    join(homeReal, '.lark-cli-bots'),
  ];
}

/** Normalize an absolute POSIX path for Seatbelt rule emission and containment
 *  comparisons: collapses duplicate slashes (`//`), resolves `.` / `..` segments,
 *  and strips trailing slashes while preserving root `/`. Returns null for empty,
 *  non-string, non-absolute, or NUL-containing inputs. */
export function normalizeMacSeatbeltPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw || !raw.startsWith('/') || raw.includes('\0')) return null;
  const resolved = posix.resolve(raw);
  return resolved.length > 1 && resolved.endsWith('/') ? resolved.replace(/\/+$/, '') : resolved;
}

function normalizeMacSeatbeltPaths(paths?: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of paths ?? []) {
    const normalized = normalizeMacSeatbeltPath(raw);
    if (normalized) out.add(normalized);
  }
  return [...out];
}

/** True when normalized `child` equals normalized `parent` or lies below it on a
 *  directory segment boundary (`/Users/bob` does not cover `/Users/bob-2`). */
function isSeatbeltPathCovered(child: string, parent: string): boolean {
  if (child === parent) return true;
  if (parent === '/') return child.startsWith('/');
  return child.startsWith(`${parent}/`);
}

/** True when normalized `child` lies strictly below normalized `parent` on a
 *  directory segment boundary (never equal). */
function isSeatbeltPathStrictlyWithin(child: string, parent: string): boolean {
  if (child === parent) return false;
  if (parent === '/') return child.startsWith('/');
  return child.startsWith(`${parent}/`);
}

/** Directories from each authority root down to the parent of every writable
 *  tree below it (root included), deduplicated, shallowest first. */
function sealedAncestors(writable: readonly string[], roots: readonly string[]): string[] {
  const out = new Set<string>();
  for (const rawRoot of roots) {
    const root = normalizeMacSeatbeltPath(rawRoot);
    if (!root) continue;
    for (const rawW of writable) {
      const w = normalizeMacSeatbeltPath(rawW);
      if (!w || !isSeatbeltPathStrictlyWithin(w, root)) continue;
      const chain: string[] = [];
      for (let cur = posix.dirname(w); isSeatbeltPathCovered(cur, root); cur = posix.dirname(cur)) {
        chain.push(cur);
        if (cur === root || cur === posix.dirname(cur)) break;
      }
      for (const dir of chain.reverse()) out.add(dir);
    }
  }
  return [...out].sort((a, b) => a.length - b.length || a.localeCompare(b));
}

export interface MacScratchNativeCarves {
  readOnly: string[];
  writable: string[];
}

/** Project trusted native files onto real + clone-home paths. A degraded clone
 *  is a symlink to the host, so its mirror must stay read-only; only a real COW
 *  clone may receive the writable exception. Pure given the canonicalizer. */
export function macScratchNativeCarvePaths(opts: {
  paths: readonly string[];
  homeReal: string;
  homeCloneRoot: string;
  sessionRoot: string;
  degradedRoots?: readonly string[];
  canonical: (path: string) => string;
}): MacScratchNativeCarves {
  const readOnly = new Set<string>();
  const writable = new Set<string>();
  const homePrefix = opts.homeReal.endsWith(sep) ? opts.homeReal : `${opts.homeReal}${sep}`;
  const covered = (root: string, path: string): boolean => isMacPathWithin(path, root);
  for (const p of opts.paths) {
    if (typeof p !== 'string' || !p || !isAbsolute(p)) continue;
    const realTarget = opts.canonical(p);
    if (realTarget === opts.sessionRoot || realTarget.startsWith(opts.sessionRoot + sep)) continue;
    readOnly.add(realTarget);
    if (!realTarget.startsWith(homePrefix)) continue;
    const cloneTarget = join(opts.homeCloneRoot, relative(opts.homeReal, realTarget));
    if ((opts.degradedRoots ?? []).some(root => covered(root, realTarget))) readOnly.add(cloneTarget);
    else writable.add(cloneTarget);
  }
  return { readOnly: [...readOnly], writable: [...writable] };
}

/**
 * Whether the bidirectional carve/deny fail-closed conflict check for the Pi
 * extension RO carve must be ENFORCED as a spawn error. It only matters when a
 * NEW macOS Seatbelt scratch profile is compiled: only Seatbelt uses the
 * last-match-wins final carve ordering. Linux bwrap resolves deny precedence via
 * bind mounts / mode-000 masks (deepest mount wins), and a persistent reattach
 * builds no new profile (the live pane keeps its own), so neither path may throw
 * this check. Pure so the platform/reattach gating is unit-testable.
 */
export function scratchCarveDenyConflictEnforced(
  platform: NodeJS.Platform | string,
  willReattachPersistent: boolean,
): boolean {
  return platform === 'darwin' && !willReattachPersistent;
}

export function buildMacScratchProfile(input: {
  /** Scratch trees granted read+write (clone trees, session tmp/outbox/shim). */
  writable: readonly string[];
  /** Secret/authority roots sealed READ+write before the scratch re-open. */
  authorityRootDenies?: readonly string[];
  /** Final file/subtree denies (read+write for secrets; write-only callers
   *  should be pre-suffixed via the input shape below if needed). */
  fileDenyPaths?: readonly string[];
  /** Final WRITE-only denies (subtrees degraded from clone to symlink must be
   *  read-native but never writable, so writes can't silently reach the host). */
  fileWriteDenyPaths?: readonly string[];
  /** Exact trusted native paths re-opened after every deny above. These keep
   *  legacy last-match-wins semantics: the bytedcli native exceptions are
   *  pre-filtered against their own feature deny roots and are deliberately
   *  allowed to pierce that parent mask. */
  finalReadOnlyCarvePaths?: readonly string[];
  /** Caller-owned extension carves (botmux Pi/OMP verified + session-owned
   *  roots). Unlike finalReadOnlyCarvePaths these MUST lose to a stage-5
   *  fileDenyPath: an operator-explicit / protected / mandatory deny covering
   *  the root is not re-opened (Seatbelt last-match-wins). Covered entries are
   *  dropped entirely, including their metadata ancestors. */
  denyPrecedenceCarvePaths?: readonly string[];
  finalWritableCarvePaths?: readonly string[];
  /** REAL host cache areas granted write (Foundation/cfprefsd ignore HOME). */
  hostWritable?: readonly string[];
  mcpSocket?: string;
  net: boolean;
}): string[] {
  const lines: string[] = [
    '(version 1)',
    '(allow default)',
    // Close ALL writes first; re-open only the scratch trees below.
    '(deny file-write*)',
    // System writes a normal CLI needs.
    '(allow file-write* (subpath "/dev"))',
    '(allow sysctl*)',
    '(allow mach*)',
    '(allow ipc*)',
    '(allow process*)',
    '(allow signal)',
    '(allow iokit-open)',
  ];
  const hostWritablePaths = normalizeMacSeatbeltPaths(input.hostWritable);
  const authorityDenies = normalizeMacSeatbeltPaths(input.authorityRootDenies);
  const writablePaths = normalizeMacSeatbeltPaths(input.writable);
  const mcpSocketPath = normalizeMacSeatbeltPath(input.mcpSocket);
  const hardDenyRoots = normalizeMacSeatbeltPaths(input.fileDenyPaths);
  const writeDenyRoots = normalizeMacSeatbeltPaths(input.fileWriteDenyPaths);
  const legacyCarvePaths = normalizeMacSeatbeltPaths(input.finalReadOnlyCarvePaths);
  const denyPrecedenceInput = normalizeMacSeatbeltPaths(input.denyPrecedenceCarvePaths);
  const rawWritableCarvePaths = normalizeMacSeatbeltPaths(input.finalWritableCarvePaths);

  // Host-real temp/cache areas some frameworks hard-code (independent of
  // $HOME/TMPDIR).
  for (const w of hostWritablePaths) {
    lines.push(`(allow file-write* (subpath "${escSb(w)}"))`);
  }
  // Stage 2: broad secret-root seal (read+write).
  for (const root of authorityDenies) {
    lines.push(`(deny file-read* (subpath "${escSb(root)}"))`);
    lines.push(`(deny file-write* (subpath "${escSb(root)}"))`);
  }
  // Stage 3: re-open the session scratch trees (deeper than a sealed root).
  for (const w of writablePaths) {
    lines.push(`(allow file-read* (subpath "${escSb(w)}"))`);
    lines.push(`(allow file-write* (subpath "${escSb(w)}"))`);
  }
  // Stage 4: the sealed ancestors of each re-opened tree keep their METADATA
  // readable (literal = that directory entry only, never its contents or
  // subtree). realpath()/canonicalize walk every path component with lstat;
  // a `file-read*` seal on ~/.botmux makes that walk fail with EPERM before it
  // ever reaches the re-opened session tree (Codex: "failed to canonicalize
  // CODEX_HOME … Operation not permitted").
  for (const dir of sealedAncestors(writablePaths, authorityDenies)) {
    lines.push(`(allow file-read-metadata (literal "${escSb(dir)}"))`);
  }
  if (mcpSocketPath) {
    lines.push(`(allow file-write* (literal "${escSb(mcpSocketPath)}"))`);
    lines.push(`(allow file-read* (literal "${escSb(mcpSocketPath)}"))`);
  }
  // Stage 5: final denies win over everything above.
  for (const p of hardDenyRoots) {
    lines.push(`(deny file-read* (subpath "${escSb(p)}"))`);
    lines.push(`(deny file-write* (subpath "${escSb(p)}"))`);
  }
  for (const p of writeDenyRoots) {
    lines.push(`(deny file-write* (subpath "${escSb(p)}"))`);
  }
  // Stage 6: exact trusted carves, emitted LAST (Seatbelt last-match-wins).
  // All paths are normalized before comparison and emission so trailing slashes,
  // duplicate slashes, and `.`/`..` segments cannot bypass deny checks.
  // The legacy channel (native bytedcli exceptions) may pierce its own
  // pre-filtered parent mask. Caller-owned extension carves on the
  // deny-precedence channel are dropped when a stage-5 file deny covers them,
  // so an explicit/protected/mandatory deny always wins.
  const coveredByHardDeny = (carve: string): boolean =>
    hardDenyRoots.some((root) => isSeatbeltPathCovered(carve, root));
  const effectiveDenyPrecedenceCarves = denyPrecedenceInput
    .filter((carve) => !coveredByHardDeny(carve));
  // A writable carve matching an explicit file/authority deny verbatim is
  // dropped outright so deny always takes precedence over writable carve.
  const exactDenyRoots = new Set<string>([...hardDenyRoots, ...authorityDenies]);
  const effectiveWritableCarvePaths = rawWritableCarvePaths
    .filter((carve) => !exactDenyRoots.has(carve));

  for (const p of legacyCarvePaths) {
    lines.push(`(allow file-read* (subpath "${escSb(p)}"))`);
    lines.push(`(deny file-write* (subpath "${escSb(p)}"))`);
  }
  for (const p of effectiveDenyPrecedenceCarves) {
    lines.push(`(allow file-read* (subpath "${escSb(p)}"))`);
    lines.push(`(deny file-write* (subpath "${escSb(p)}"))`);
  }
  // Emit writable carves BEFORE nested deny re-assertions so no writable carve
  // can punch through a nested deny (whether nested inside this writable carve
  // or nested inside an outer RO carve).
  for (const p of effectiveWritableCarvePaths) {
    lines.push(`(allow file-read* (subpath "${escSb(p)}"))`);
    lines.push(`(allow file-write* (subpath "${escSb(p)}"))`);
  }
  // A deny NESTED inside any surviving carve (read-only OR writable) would
  // otherwise be overridden by the broader carve allow emitted above
  // (last-match-wins). Re-assert every such nested deny AFTER all carve allows
  // so the more specific deny wins. A broad authority ANCESTOR (e.g. ~/.botmux
  // vs carve ~/.botmux/pi-skills/...) or pre-filtered parent mask (e.g.
  // bytedcli/data vs meego_config.json) is not nested inside the carve and stays
  // an earlier seal that the narrow exception is allowed to pierce.
  const carvePathsForNesting = [
    ...legacyCarvePaths,
    ...effectiveDenyPrecedenceCarves,
    ...effectiveWritableCarvePaths,
  ];
  const isNestedInCarve = (deny: string): boolean =>
    carvePathsForNesting.some((carve) => isSeatbeltPathStrictlyWithin(deny, carve));
  const nestedHardDenies = hardDenyRoots.filter(isNestedInCarve);
  const nestedAuthorityDenies = authorityDenies.filter(isNestedInCarve);
  const nestedReassertDenies = [...new Set([...nestedHardDenies, ...nestedAuthorityDenies])];
  const nestedReassertDenySet = new Set(nestedReassertDenies);
  for (const p of nestedReassertDenies) {
    lines.push(`(deny file-read* (subpath "${escSb(p)}"))`);
    lines.push(`(deny file-write* (subpath "${escSb(p)}"))`);
  }
  // Re-assert any write-only deny (or surviving read-only carve) covered by a
  // writable carve so a writable carve cannot turn write-sealed or read-only
  // subtrees writable.
  const readOnlyCarves = [...legacyCarvePaths, ...effectiveDenyPrecedenceCarves];
  const nestedWriteDenies = writeDenyRoots.filter((wDeny) =>
    effectiveWritableCarvePaths.some((carve) => isSeatbeltPathCovered(wDeny, carve)));
  const nestedReadOnlyWriteDenies = readOnlyCarves.filter((ro) =>
    effectiveWritableCarvePaths.some((carve) => isSeatbeltPathCovered(ro, carve)));
  const nestedReassertWriteDenies = [
    ...new Set([...nestedWriteDenies, ...nestedReadOnlyWriteDenies]),
  ].filter((p) => !nestedReassertDenySet.has(p));
  for (const p of nestedReassertWriteDenies) {
    lines.push(`(deny file-write* (subpath "${escSb(p)}"))`);
  }
  // A subpath read carve is not enough for realpath()/canonicalize: the loader
  // lstats every ancestor, and a broad `deny file-read*` seal on e.g. ~/.botmux
  // denies that metadata walk before the deep allow is reached. Re-open METADATA
  // (literal directory entry only — never contents, never write) for every
  // ancestor of each effective read-only carve, emitted LAST so it wins over the
  // seal. No write/clone rule is added here.
  const carveMetadataAncestors = new Set<string>();
  const metadataCarvePaths = [
    ...legacyCarvePaths,
    ...effectiveDenyPrecedenceCarves,
  ];
  for (const p of metadataCarvePaths) {
    for (let cur = posix.dirname(p); cur && cur !== posix.dirname(cur); cur = posix.dirname(cur)) {
      carveMetadataAncestors.add(cur);
    }
  }
  for (const dir of [...carveMetadataAncestors].sort((a, b) => a.length - b.length || a.localeCompare(b))) {
    lines.push(`(allow file-read-metadata (literal "${escSb(dir)}"))`);
  }
  if (!input.net) lines.push('(deny network*)');
  return lines;
}

export interface PrepareMacScratchOpts {
  sessionId: string;
  dataDir: string;
  chdir: string;
  home: string;
  cliBin: string;
  cliArgs: string[];
  /** Optional host environment override (defaults to process.env). */
  hostEnv?: NodeJS.ProcessEnv;
  /** Credential/secret REAL host paths (read+write denied in the child). */
  denyPaths?: readonly string[];
  /** Nested home subpaths (e.g. `~/.local/share/bytedcli/data`) denied in stage 5
   *  on BOTH the real host path and its cloned-home projection without promoting
   *  the top-level directory (`~/.local` / `~/.config`) into `authorityRoots`. */
  subpathDenyPaths?: readonly string[];
  /** Exact native files re-opened after the nested denies. Real host paths are
   *  read-only; their cloned-home mirrors stay writable (scratch COW semantics). */
  subpathNativeReadOnlyPaths?: readonly string[];
  /** Host paths that must be re-opened READ-ONLY after the broad HOME/authority
   *  seal as a FINAL carve, with NO cloned-home writable mirror (unlike
   *  subpathNativeReadOnlyPaths). Use for daemon-verified code roots such as the
   *  materialized Pi extension directory: only `allow file-read*` + `deny
   *  file-write*` is emitted for the real host path. */
  finalReadOnlyCarvePaths?: readonly string[];
  mcpGatewaySocketPath?: string;
  net?: boolean;
}

export type MacScratchPrepareResult =
  | { ok: true; spawn: MacScratchSandboxSpawn }
  | { ok: false; failure: ScratchFailure };

export type MacScratchHomeDirPolicy =
  | 'authority-seal'
  | 'clone-core'
  | 'clone-besteffort'
  | 'symlink-write-seal';

/** Classify a top-level real directory under host HOME for the macOS scratch
 *  symlink-farm + selective APFS clone layout. Pure so Linux CI can verify
 *  precedence (authority root > never-clone > core CLI dir > best-effort > symlink). */
export function classifyMacScratchHomeDir(
  name: string,
  realEntry: string,
  authorityRoots: ReadonlySet<string>,
): MacScratchHomeDirPolicy {
  if (authorityRoots.has(realEntry)) return 'authority-seal';
  if (NEVER_CLONE_HOME_DIRS.has(name)) return 'symlink-write-seal';
  if (name.startsWith('.')) {
    if (CORE_CLONE_HOME_DIRS.has(name)) return 'clone-core';
    if (BEST_EFFORT_CLONE_DIRS.has(name)) return 'clone-besteffort';
    return 'symlink-write-seal';
  }
  return 'symlink-write-seal';
}

export interface BuildMacScratchEnvInput {
  homeCloneRoot: string;
  tmp: string;
  dataDir: string;
  outbox: string;
  shimBin: string;
  hostEnv?: NodeJS.ProcessEnv;
  mcpSocket?: string;
  /** Authoritative atomcode config/data root inside the session tree. Must be
   *  the same real clone the rewritten `--data-dir` argv points at; defaults to
   *  the farm core clone `<homeCloneRoot>/.atomcode`. */
  atomcodeHome?: string;
  /** Authoritative qoder config root inside the session tree. Must be the same
   *  real clone the rewritten `--config-dir` argv points at; defaults to the
   *  farm core clone `<homeCloneRoot>/.qoder`. */
  qoderConfigDir?: string;
}

/** Build the child environment overlay for a macOS scratch sandbox spawn.
 *  Always overrides CLI home env vars (`ATOMCODE_HOME`, `CODEX_HOME`,
 *  `QODER_CONFIG_DIR`, `TRAE_HOME`) to their COW clone paths so pre-existing
 *  host values never redirect writes back to the real `$HOME`. */
export function buildMacScratchEnv(input: BuildMacScratchEnvInput): Record<string, string> {
  const hostEnv = input.hostEnv ?? process.env;
  const env: Record<string, string> = {
    HOME: input.homeCloneRoot,
    TMPDIR: input.tmp,
    TMP: input.tmp,
    TEMP: input.tmp,
    ATOMCODE_HOME: input.atomcodeHome ?? join(input.homeCloneRoot, '.atomcode'),
    CODEX_HOME: join(input.homeCloneRoot, '.codex'),
    QODER_CONFIG_DIR: input.qoderConfigDir ?? join(input.homeCloneRoot, '.qoder'),
    TRAE_HOME: join(input.homeCloneRoot, '.trae'),
    SESSION_DATA_DIR: input.dataDir,
    BOTMUX_SEND_RELAY: input.outbox,
    PATH: [input.shimBin, hostEnv.PATH ?? ''].filter(Boolean).join(':'),
  };
  if (hostEnv.BOTMUX_DAEMON_IPC_PORT) env.BOTMUX_DAEMON_IPC_PORT = hostEnv.BOTMUX_DAEMON_IPC_PORT;
  if (input.mcpSocket) {
    env[MCP_GATEWAY_SOCKET_ENV] = input.mcpSocket;
    env[MCP_GATEWAY_REQUIRED_ENV] = '1';
  }
  for (const k of PROXY_ENV_KEYS) {
    const v = hostEnv[k];
    if (typeof v === 'string' && v) env[k] = v;
  }
  for (const k of CA_BUNDLE_ENV_KEYS) {
    const v = hostEnv[k];
    if (typeof v === 'string' && v) env[k] = v;
  }
  return env;
}

const REMAPPED_CLI_DIR_FLAGS = new Set([
  '--data-dir',
  '--config-dir',
  // Pi's exact per-session transcript directory. It lives under host HOME and
  // must resolve to the same clone as the rewritten HOME, not the sealed host.
  '--session-dir',
]);

/**
 * Remap runner `--data-dir` (AtomCode), `--config-dir` (Qoder CLI) and Pi's
 * `--session-dir` arguments pointing under host HOME into the COW clone so
 * scratch sessions write state/config/history inside the clone rather than
 * hitting Seatbelt denies on real host paths.
 */
export function remapMacScratchCliArgs(
  cliArgs: readonly string[],
  homeReal: string,
  homeCloneRoot: string,
): string[] {
  const normalizedHome = canonical(homeReal);
  const homePrefix = normalizedHome.endsWith(sep) ? normalizedHome : `${normalizedHome}${sep}`;
  const remapPath = (rawPath: string): string => {
    if (!rawPath || !isAbsolute(rawPath)) return rawPath;
    const val = canonical(rawPath);
    if (val === normalizedHome) return homeCloneRoot;
    if (val.startsWith(homePrefix)) {
      return join(homeCloneRoot, val.slice(homePrefix.length));
    }
    return rawPath;
  };

  const remapDirFlagValue = (flag: string, rawPath: string): string => {
    // --session-dir is Pi-specific only for this carve. Do NOT redirect other
    // CLIs' session stores (notably oh-my-pi's ~/.omp) into a clone that may not
    // contain them. Pi's exact own-dir is the only path this flag must rewrite.
    if (flag === '--session-dir' && !rawPath.includes('/.pi/agent/sessions/')) return rawPath;
    return remapPath(rawPath);
  };

  const remapped = [...cliArgs];
  for (let i = 0; i < remapped.length; i++) {
    const arg = remapped[i]!;
    if (REMAPPED_CLI_DIR_FLAGS.has(arg)) {
      if (i + 1 < remapped.length) {
        remapped[i + 1] = remapDirFlagValue(arg, remapped[i + 1]!);
        i++;
      }
      continue;
    }
    for (const flag of REMAPPED_CLI_DIR_FLAGS) {
      const prefix = `${flag}=`;
      if (arg.startsWith(prefix)) {
        remapped[i] = `${prefix}${remapDirFlagValue(flag, arg.slice(prefix.length))}`;
        break;
      }
    }
  }
  return remapped;
}

/** Read the value of a `--flag value` or `--flag=value` argument (first
 *  occurrence). Returns undefined when the flag is absent or dangling. */
export function extractMacCliFlagValue(cliArgs: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < cliArgs.length; i++) {
    const arg = cliArgs[i]!;
    if (arg === flag) {
      const value = cliArgs[i + 1];
      return typeof value === 'string' ? value : undefined;
    }
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

/** Replace the value of the first `--flag value` / `--flag=value` argument.
 *  A dangling flag (no following value) is left untouched. */
export function rewriteMacCliFlagValue(
  cliArgs: readonly string[],
  flag: string,
  value: string,
): string[] {
  const out = [...cliArgs];
  for (let i = 0; i < out.length; i++) {
    const arg = out[i]!;
    if (arg === flag) {
      if (i + 1 < out.length) {
        out[i + 1] = value;
        return out;
      }
      return out;
    }
    if (arg.startsWith(`${flag}=`)) {
      out[i] = `${flag}=${value}`;
      return out;
    }
  }
  return out;
}

export interface MacConfigRootPlan {
  /** Canonical host config/data root resolved for the CLI. */
  hostRoot: string;
  /** Session-tree path the sandboxed CLI must actually read/write. */
  cloneRoot: string;
  /** True when the farm's required core clone under `homeCloneRoot` is
   *  already the target (default real `~/.<cli>` layout). */
  reuseFarmCoreClone: boolean;
}

export type MacQoderRootPlan = MacConfigRootPlan;
export type MacAtomcodeRootPlan = MacConfigRootPlan;

function expandMacHomePath(raw: string | undefined, homeReal: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === '~') return homeReal;
  if (trimmed.startsWith('~/')) return join(homeReal, trimmed.slice(2));
  return isAbsolute(trimmed) ? trimmed : null;
}

function isMinimaxCliArgs(cliArgs: readonly string[]): boolean {
  return cliArgs.some(a =>
    a === '--mcode-bin'
    || a.startsWith('--mcode-bin=')
    || a === '__minimax-runner'
    || /(?:^|[/\\])minimax-runner(?:\.[cm]?[jt]s)?$/.test(a),
  );
}

function isQoderCliArgs(cliArgs: readonly string[]): boolean {
  return cliArgs.some(a =>
    a === '--qoder-bin'
    || a.startsWith('--qoder-bin=')
    || a === '--config-dir'
    || a.startsWith('--config-dir=')
    || a === '__qoder-runner'
    || /(?:^|[/\\])qoder-runner(?:\.[cm]?[jt]s)?$/.test(a),
  );
}

function isAtomcodeCliArgs(cliArgs: readonly string[], cliBin?: string): boolean {
  if (cliArgs.some(a =>
    a === '--atomcode-bin'
    || a.startsWith('--atomcode-bin=')
    || a === '__atomcode-runner'
    || /(?:^|[/\\])atomcode-runner(?:\.[cm]?[jt]s)?$/.test(a),
  )) {
    return true;
  }
  return typeof cliBin === 'string' && /(?:^|[/\\])atomcode$/.test(cliBin);
}

/**
 * Plan where qoder's effective config root lives inside a macOS scratch
 * session. The qoder runner lets `--config-dir` override `QODER_CONFIG_DIR`
 * (src/qoder-runner.ts), and the adapter derives that flag from the host's
 * `QODER_CONFIG_DIR` / `~/.qoder` before the sandbox exists — so the argv
 * value is authoritative. The symlink-farm only COW-clones the standard
 * top-level `~/.qoder` entry; every other root (a custom dir under HOME with
 * a non-core name, a path outside HOME, or a `~/.qoder` symlink whose
 * canonical target is a sealed farm entry) needs its own session-owned
 * required clone under `<sessionRoot>/qoder-config`. Pure: the caller performs
 * the clone and wires env + argv to {@link MacQoderRootPlan.cloneRoot}.
 */
export function planMacQoderConfigRoot(input: {
  cliArgs: readonly string[];
  homeReal: string;
  homeCloneRoot: string;
  sessionRoot: string;
  /** Whether `<homeCloneRoot>/.qoder` is a real materialised directory (the
   *  farm's required core clone succeeded), not a symlink or missing. */
  farmQoderCoreCloneReady: boolean;
  canonical: (path: string) => string;
}): MacQoderRootPlan | null {
  const raw = extractMacCliFlagValue(input.cliArgs, '--config-dir');
  if (!raw || !isAbsolute(raw)) return null;
  const hostRoot = input.canonical(raw);
  const standardHostRoot = input.canonical(join(input.homeReal, '.qoder'));
  const standardCloneRoot = join(input.homeCloneRoot, '.qoder');
  if (input.farmQoderCoreCloneReady && hostRoot === standardHostRoot) {
    return { hostRoot, cloneRoot: standardCloneRoot, reuseFarmCoreClone: true };
  }
  return { hostRoot, cloneRoot: join(input.sessionRoot, 'qoder-config'), reuseFarmCoreClone: false };
}

export interface PlanMacAtomcodeConfigRootInput {
  cliArgs: readonly string[];
  cliBin?: string;
  hostEnv?: NodeJS.ProcessEnv;
  homeReal: string;
  homeCloneRoot: string;
  sessionRoot: string;
  /** Whether `<homeCloneRoot>/.atomcode` is a real materialised directory (the
   *  farm's required core clone succeeded), not a symlink or missing. */
  farmAtomcodeCoreCloneReady: boolean;
  canonical: (path: string) => string;
}

/**
 * Plan where AtomCode's effective data/config root lives inside a macOS scratch
 * session. The atomcode runner lets `--data-dir` override `ATOMCODE_HOME`
 * (src/atomcode-runner.ts), and the adapter derives `--data-dir` from the
 * host's `ATOMCODE_HOME` / `~/.atomcode` before the sandbox exists. Resolution
 * order: `--data-dir` flag (ignored for MiniMax runners which also pass
 * `--data-dir` for `MINIMAX_DATA_DIR`) → `hostEnv.ATOMCODE_HOME` → default
 * `~/.atomcode` (only when invoking AtomCode), expanding `~` against
 * `homeReal`. The symlink-farm only COW-clones a real top-level `~/.atomcode`;
 * every custom or symlinked root needs its own session-owned required clone
 * under `<sessionRoot>/atomcode-config`. Pure: the caller performs the clone
 * and synchronizes BOTH `env.ATOMCODE_HOME` and `--data-dir` argv to
 * {@link MacAtomcodeRootPlan.cloneRoot}.
 */
export function planMacAtomcodeConfigRoot(
  input: PlanMacAtomcodeConfigRootInput,
): MacAtomcodeRootPlan | null {
  const isMinimax = isMinimaxCliArgs(input.cliArgs);
  const flagRaw = isMinimax ? undefined : extractMacCliFlagValue(input.cliArgs, '--data-dir');

  let candidate: string | null = null;
  if (flagRaw !== undefined) {
    candidate = expandMacHomePath(flagRaw, input.homeReal);
    if (!candidate) return null;
  } else {
    const envRaw = input.hostEnv?.ATOMCODE_HOME;
    if (typeof envRaw === 'string' && envRaw.trim()) {
      candidate = expandMacHomePath(envRaw, input.homeReal);
      if (!candidate) return null;
    } else if (isAtomcodeCliArgs(input.cliArgs, input.cliBin)) {
      candidate = join(input.homeReal, '.atomcode');
    } else {
      return null;
    }
  }

  const hostRoot = input.canonical(candidate);
  const standardHostRoot = input.canonical(join(input.homeReal, '.atomcode'));
  const standardCloneRoot = join(input.homeCloneRoot, '.atomcode');
  if (input.farmAtomcodeCoreCloneReady && hostRoot === standardHostRoot) {
    return { hostRoot, cloneRoot: standardCloneRoot, reuseFarmCoreClone: true };
  }
  return { hostRoot, cloneRoot: join(input.sessionRoot, 'atomcode-config'), reuseFarmCoreClone: false };
}

/** True when cloning `hostRoot` into `cloneRoot` under `sessionRoot` would
 *  self-recurse or alias the session tree itself (source contains the clone
 *  destination, or source lives inside the session root). */
export function isMacConfigRootSelfReferential(
  hostRoot: string,
  cloneRoot: string,
  sessionRoot: string,
): boolean {
  return isMacPathWithin(cloneRoot, hostRoot) || isMacPathWithin(hostRoot, sessionRoot);
}

/** Normalize a path for containment compares: collapse duplicate slashes,
 *  resolve `.`/`..`, and strip trailing separators while keeping root `/`. */
function normMacContainPath(p: string): string {
  const normalized = normalizeMacSeatbeltPath(p);
  return normalized ?? p;
}

/** True when `child` equals `parent` or lives below it. Handles the root
 *  separator correctly: for parent `/` the prefix is `/`, not `//`
 *  (`parent + sep` would otherwise be `//` and miss every absolute child).
 *  Both arguments are normalized so trailing/duplicate slashes and `.`/`..`
 *  segments compare cleanly on directory boundaries. */
export function isMacPathWithin(child: string, parent: string): boolean {
  const c = normalizeMacSeatbeltPath(child);
  const p = normalizeMacSeatbeltPath(parent);
  if (!c || !p) return false;
  return isSeatbeltPathCovered(c, p);
}

/**
 * Bidirectional containment check between a planned CLI config/data source root
 * (Qoder `--config-dir`, AtomCode `--data-dir` / `ATOMCODE_HOME`) and the REAL
 * paths the Seatbelt profile seals read+write (authority roots, caller deny
 * paths, macOS lark-keystore paths, nested subpath denies).
 *
 * A config root that overlaps a sealed path in EITHER direction must not be
 * COW-cloned into a reopened session tree: cloning copies the sealed content
 * (e.g. an explicitly denied `~/.qoder` or `~/.atomcode`, or a custom root
 * under `~/.botmux`), and the deeper writable grant on the clone would re-open
 * it with no matching deny. Returns the most specific (longest) overlapping
 * sealed root for the failure detail, or null when disjoint.
 *
 * Note: write-only farm-degraded seals (non-core custom dirs whose host writes
 * are denied while a COW clone is the intended writable copy) are NOT part of
 * `sealedRoots` — callers pass only read+write credential/authority seals.
 */
export function findMacConfigRootSealedOverlap(
  hostRoot: string,
  sealedRoots: readonly string[],
): string | null {
  const root = normMacContainPath(hostRoot);
  if (!root || !isAbsolute(root)) return null;
  let best: string | null = null;
  for (const raw of sealedRoots) {
    const s = normMacContainPath(raw);
    if (!s || !isAbsolute(s)) continue;
    const overlaps = isMacPathWithin(root, s) || isMacPathWithin(s, root);
    if (overlaps && (best === null || s.length > best.length)) best = s;
  }
  return best;
}

export const findMacQoderSealedOverlap = findMacConfigRootSealedOverlap;
export const findMacAtomcodeSealedOverlap = findMacConfigRootSealedOverlap;

/** prepareMacScratchSandboxDetailed without the reason: null on any failure. */
export function prepareMacScratchSandbox(opts: PrepareMacScratchOpts): MacScratchSandboxSpawn | null {
  const r = prepareMacScratchSandboxDetailed(opts);
  return r.ok ? r.spawn : null;
}

export function prepareMacScratchSandboxDetailed(opts: PrepareMacScratchOpts): MacScratchPrepareResult {
  const refuse = (failure: ScratchFailure): MacScratchPrepareResult => ({ ok: false, failure });
  if (process.platform !== 'darwin') return refuse({ reason: 'unsupported-platform' });
  if (!/^[A-Za-z0-9_-]+$/.test(opts.sessionId)) {
    console.error('[scratch-darwin] unsafe sessionId for scratch tree');
    return refuse({ reason: 'mac-unsafe-session-id' });
  }
  if (!has('sandbox-exec')) {
    console.error('[scratch-darwin] sandbox-exec not found — cannot enforce the scratch sandbox');
    return refuse({ reason: 'mac-sandbox-exec-missing' });
  }

  const dataDir = canonical(opts.dataDir);
  const sessionRoot = join(dataDir, 'sandboxes', opts.sessionId);
  const outbox = join(sessionRoot, 'outbox');
  const shimBin = join(sessionRoot, 'shimbin');
  const tmp = join(sessionRoot, 'tmp');
  const cloneRoot = join(sessionRoot, 'clone');
  const homeCloneRoot = join(cloneRoot, 'home');
  const workCloneRoot = join(cloneRoot, 'work');
  for (const d of [outbox, shimBin, tmp, homeCloneRoot, workCloneRoot]) mkdirSync(d, { recursive: true });
  chmodSync(tmp, 0o700);

  const homeReal = canonical(opts.home);
  const cwdReal = canonical(opts.chdir);
  if (!sameVolume(homeReal, homeCloneRoot)) {
    console.error(`[scratch-darwin] HOME ${homeReal} not on the same volume as ${homeCloneRoot}; cross-volume scratch refused.`);
    removeTreeUnlessMounted(sessionRoot);
    return refuse({ reason: 'mac-cross-volume', detail: homeReal });
  }

  let cleanedUp = false;
  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    // Clones hold clonefile copies (no -p, but mode bits are preserved: a 555
    // dir would defeat rm) and symlinks. Strip flags, ACLs AND add user-write
    // recursively over the WHOLE session root (dedicated qoder/atomcode config
    // clones live beside clone/) before deleting — otherwise read-only subtrees
    // leak as residuals (sweep/teardown share this function).
    spawnSync('/usr/sbin/chflags', ['-R', 'nouchg,noschg', sessionRoot], { stdio: 'ignore' });
    spawnSync('/bin/chmod', ['-RN', sessionRoot], { stdio: 'ignore' });
    spawnSync('/bin/chmod', ['-R', 'u+w', sessionRoot], { stdio: 'ignore' });
    removeTreeUnlessMounted(sessionRoot);
  };
  const fail = (where: string, failure: ScratchFailure): MacScratchPrepareResult => {
    console.error(`[scratch-darwin] setup failed at ${where} — aborting (fail closed, never bare-run)`);
    cleanup();
    return refuse(failure);
  };

  // ── 1. Symlink-farm HOME ───────────────────────────────────────────────────
  let homeEntries: import('node:fs').Dirent[];
  try {
    homeEntries = readdirSync(homeReal, { withFileTypes: true });
  } catch (e) {
    console.error(`[scratch-darwin] cannot read HOME ${homeReal}: ${(e as Error).message}`);
    return fail('home-read', { reason: 'mac-clone-failed', detail: homeReal });
  }

  // Secret/authority roots. Computed HERE from first principles (NOT trusted
  // from the worker's deny list, which may not enumerate bots.json):
  //  - standard botmux home ~/.botmux and any custom BOTMUX_HOME envs
  //  - the data dir when it lives under $HOME (session trees are carved back
  //    out by the deeper session grant in the profile)
  // Each is sealed READ+write as an authority root in the profile; the farm
  // entry stays a symlink (never cloned, so no secret copy exists).
  const authorityRoots = new Set<string>();
  const addAuthority = (p: string | undefined): void => {
    if (!p) return;
    const c = canonical(p);
    if (c === homeReal || !c.startsWith(homeReal.endsWith(sep) ? homeReal : `${homeReal}${sep}`)) return;
    authorityRoots.add(c);
  };
  addAuthority(join(homeReal, '.botmux'));
  addAuthority(process.env.BOTMUX_HOME);
  addAuthority(process.env.BOTMUX_BOT_HOME);
  addAuthority(process.env.BOTMUX_DATA_HOME);
  if (dataDir.startsWith(homeReal)) {
    // Seal only the botmux DATA parent that holds config/credentials, never the
    // session root itself (which must stay writable).
    addAuthority(dirname(dataDir));
  }
  // Extra top-level homes named by the caller's deny paths (e.g. ~/.ssh).
  for (const p of opts.denyPaths ?? []) {
    if (typeof p !== 'string' || !p) continue;
    let cur = canonical(p);
    while (dirname(cur) !== homeReal && cur !== dirname(cur) && cur.startsWith(homeReal)) cur = dirname(cur);
    if (dirname(cur) === homeReal) authorityRoots.add(cur);
  }

  // Project inside HOME → relative path + materialised ancestor dirs.
  const cwdInsideHome = cwdReal === homeReal || cwdReal.startsWith(homeReal.endsWith(sep) ? homeReal : `${homeReal}${sep}`);
  const cwdRel = cwdInsideHome ? relative(homeReal, cwdReal) : null;
  const cwdAncestorDirs = new Set<string>();
  if (cwdRel) {
    const parts = cwdRel.split(sep).filter(Boolean);
    let acc = '';
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? join(acc, parts[i]!) : parts[i]!;
      cwdAncestorDirs.add(acc);
    }
  }

  // Subtrees that had to DEGRADE from clone → symlink (TCC denial, timeout,
  // size cap). They stay read-native but get a final WRITE-only deny so agent
  // writes can't silently land on the real host.
  const degradedWriteDeny = new Set<string>();
  const failedCore: string[] = [];

  const symlinkEntry = (target: string, link: string): void => {
    try { symlinkSync(target, link); } catch { /* already materialised */ }
  };

  /** Clone a subtree; on failure degrade to a symlink + write-seal. When
   *  `required` (core CLI dirs / the project leaf) failure is fatal. */
  const cloneOrDegrade = (src: string, dst: string, kind: 'core' | 'besteffort'): void => {
    // Universal self-recursion guard (R5 review #6208733766): a clone whose
    // destination is inside its source would make `cp -cR` copy a tree into
    // its own descendant — e.g. SESSION_DATA_DIR=~/.qoder makes the farm's
    // .qoder core clone target ~/.qoder/sandboxes/<sid>/clone/home/.qoder.
    // This runs BEFORE clonePath and the symlink fallback, protecting farm,
    // project and dedicated qoder clones at the single choke point. Core
    // failures surface via failedCore (callers abort prepare fail-closed);
    // best-effort skips the cycle-prone link and write-seals the host root.
    if (isMacPathWithin(dst, src)) {
      console.error(`[scratch-darwin] clone destination ${dst} is inside source ${src} — refusing self-referential clone (${kind})`);
      if (kind === 'core') failedCore.push(src);
      else degradedWriteDeny.add(src);
      return;
    }
    const timeout = kind === 'core' ? CLONE_TIMEOUT_CORE_MS : CLONE_TIMEOUT_BESTEFFORT_MS;
    if (clonePath(src, dst, timeout)) return;
    // Fallback to a read-native symlink, sealed against writes.
    removeTreeUnlessMounted(dst);
    symlinkEntry(src, dst);
    degradedWriteDeny.add(src);
    if (kind === 'core') failedCore.push(src);
  };

  for (const ent of homeEntries) {
    const name = ent.name;
    const linkInClone = join(homeCloneRoot, name);
    const realEntry = join(homeReal, name);
    const isProjectAncestor = cwdAncestorDirs.has(name);

    if (isProjectAncestor && ent.isDirectory()) {
      mkdirSync(linkInClone, { recursive: true });
      continue;
    }

    if (ent.isSymbolicLink()) {
      let target: string;
      try { target = readlinkSync(realEntry); } catch { continue; }
      symlinkEntry(target, linkInClone);
      continue;
    }

    if (ent.isDirectory()) {
      switch (classifyMacScratchHomeDir(name, realEntry, authorityRoots)) {
        case 'authority-seal':
          // Credential root: symlink + real-path seal (read+write in profile).
          symlinkEntry(realEntry, linkInClone);
          break;
        case 'clone-core':
          // Core CLI state dirs = required (fail-closed).
          cloneOrDegrade(realEntry, linkInClone, 'core');
          break;
        case 'clone-besteffort':
          // User-config dirs = bounded best-effort.
          cloneOrDegrade(realEntry, linkInClone, 'besteffort');
          break;
        case 'symlink-write-seal':
          // Known TCC/virtual, non-core dot-dirs (caches, package managers,
          // toolchains, history trees), and non-dot dirs (Library/Documents/
          // Desktop…): read-native symlink with a write seal.
          symlinkEntry(realEntry, linkInClone);
          degradedWriteDeny.add(realEntry);
          break;
      }
      continue;
    }

    if (ent.isFile()) {
      // Dotfiles (.claude.json/.zshrc/.gitconfig — Claude rewrites .claude.json
      // every run) are tiny: required clone. Non-dot files pass through.
      if (name.startsWith('.')) {
        cloneOrDegrade(realEntry, linkInClone, 'core');
      } else {
        symlinkEntry(realEntry, linkInClone);
      }
    }
  }

  // Project leaf nested under HOME — required clone.
  if (cwdRel) {
    const leaf = join(homeCloneRoot, cwdRel);
    if (!existsSync(leaf)) cloneOrDegrade(cwdReal, leaf, 'core');
  }

  if (failedCore.length > 0) {
    console.error(`[scratch-darwin] required CLI state/project clone failed: ${failedCore.join(', ')}`);
    return fail('core-clone', { reason: 'mac-clone-failed', detail: failedCore.join(', ') });
  }

  // ── 2. Project outside HOME → required bounded clone ───────────────────────
  let work: { real: string; cloned: string } | null = null;
  let chdirInSandbox: string;
  if (cwdInsideHome) {
    chdirInSandbox = join(homeCloneRoot, cwdRel!);
  } else {
    if (!sameVolume(cwdReal, workCloneRoot)) {
      console.error(`[scratch-darwin] project ${cwdReal} not on the same volume as scratch data dir; refused.`);
      return fail('work-cross-volume', { reason: 'mac-cross-volume', detail: cwdReal });
    }
    const clonedWork = join(workCloneRoot, relative('/', cwdReal).split(sep).join('__'));
    cloneOrDegrade(cwdReal, clonedWork, 'core');
    if (failedCore.length > 0) return fail('work-clone', { reason: 'mac-clone-failed', detail: failedCore.join(', ') });
    work = { real: cwdReal, cloned: clonedWork };
    chdirInSandbox = clonedWork;
  }
  try { mkdirSync(chdirInSandbox, { recursive: true }); } catch { /* exists */ }

  // ── 2b. Authoritative CLI config roots (Qoder & AtomCode) ──────────────────
  // Both runners give their explicit CLI flag (`--config-dir` for Qoder,
  // `--data-dir` for AtomCode) precedence over the corresponding env var
  // (`QODER_CONFIG_DIR`, `ATOMCODE_HOME`). The symlink-farm only COW-clones a
  // real top-level `~/.qoder` / `~/.atomcode` entry; a custom root (non-core
  // dir under HOME, path outside HOME, or a symlinked default dir) would
  // otherwise resolve back to the host (write-sealed → crash on write) or to a
  // host-writable temp area (isolation bypass). Resolve the ACTUAL root, check
  // sealed-root overlaps + self-recursion, COW-clone into a session-owned dir,
  // and synchronize env + argv to that one real clone below.
  const isFarmCoreCloneReady = (dirName: string): boolean => {
    try {
      const st = lstatSync(join(homeCloneRoot, dirName));
      return st.isDirectory() && !st.isSymbolicLink();
    } catch {
      return false;
    }
  };
  const sealedConfigRoots: string[] = [];
  const addSealedConfigRoot = (p: string | undefined): void => {
    if (!p) return;
    const c = canonical(p);
    if (!c || !isAbsolute(c)) return;
    if (c === sessionRoot || c.startsWith(sessionRoot + sep)) return;
    sealedConfigRoots.push(c);
  };
  for (const r of authorityRoots) addSealedConfigRoot(r);
  for (const p of opts.denyPaths ?? []) addSealedConfigRoot(p);
  for (const p of macLarkKeystoreDenies(homeReal)) addSealedConfigRoot(p);
  for (const p of opts.subpathDenyPaths ?? []) addSealedConfigRoot(p);

  const materializeConfigRoot = (
    label: 'qoder' | 'atomcode',
    plan: MacConfigRootPlan,
    sealedReason: 'mac-qoder-root-sealed' | 'mac-atomcode-root-sealed',
  ): { ok: true; cloneRoot: string; extraWritable: string[] } | { ok: false; result: MacScratchPrepareResult } => {
    // P1 guard: a dedicated config clone must never copy a path the profile
    // seals read+write (authority roots, caller deny paths, macOS lark
    // keystores, nested subpath denies). Write-only farm degraded seals are
    // deliberately absent: a non-core custom config root is supposed to get a
    // writable COW clone while its host stays write-sealed.
    const overlap = findMacConfigRootSealedOverlap(plan.hostRoot, sealedConfigRoots);
    if (overlap) {
      console.error(`[scratch-darwin] ${label} config root ${plan.hostRoot} overlaps sealed path ${overlap} — refusing (fail closed)`);
      return {
        ok: false,
        result: fail(`${label}-root-sealed`, {
          reason: sealedReason,
          detail: `${plan.hostRoot} overlaps ${overlap}`,
        }),
      };
    }
    // Structural guard: refuse self-referential layouts where the source root
    // contains the clone destination (e.g. config root = $TMPDIR / dataDir) or
    // where the source lives inside the session tree itself.
    if (isMacConfigRootSelfReferential(plan.hostRoot, plan.cloneRoot, sessionRoot)) {
      const containsDest = isMacPathWithin(plan.cloneRoot, plan.hostRoot);
      const detail = containsDest
        ? `${label} config root ${plan.hostRoot} contains the clone destination`
        : `${label} config root ${plan.hostRoot} is inside the session root`;
      console.error(`[scratch-darwin] ${detail} — refusing self-referential clone`);
      return {
        ok: false,
        result: fail(`${label}-config-clone`, {
          reason: 'mac-clone-failed',
          detail,
        }),
      };
    }
    if (!plan.reuseFarmCoreClone) {
      cloneOrDegrade(plan.hostRoot, plan.cloneRoot, 'core');
      if (failedCore.length > 0) {
        console.error(`[scratch-darwin] required ${label} config clone failed: ${plan.hostRoot}`);
        return {
          ok: false,
          result: fail(`${label}-config-clone`, { reason: 'mac-clone-failed', detail: plan.hostRoot }),
        };
      }
    }
    // A dedicated clone sits beside clone/ under sessionRoot, so it needs its
    // own profile write grant (the homeCloneRoot grant does not cover it).
    return {
      ok: true,
      cloneRoot: plan.cloneRoot,
      extraWritable: plan.reuseFarmCoreClone ? [] : [plan.cloneRoot],
    };
  };

  const extraConfigWritable: string[] = [];

  const qoderPlan = planMacQoderConfigRoot({
    cliArgs: opts.cliArgs,
    homeReal,
    homeCloneRoot,
    sessionRoot,
    farmQoderCoreCloneReady: isFarmCoreCloneReady('.qoder'),
    canonical,
  });
  let qoderConfigClone: string | undefined;
  if (qoderPlan) {
    const res = materializeConfigRoot('qoder', qoderPlan, 'mac-qoder-root-sealed');
    if (!res.ok) return res.result;
    qoderConfigClone = res.cloneRoot;
    extraConfigWritable.push(...res.extraWritable);
  }

  // Only read ambient process.env.ATOMCODE_HOME when actually invoking AtomCode
  // (so an unrelated shell export never breaks Claude/Codex/Qoder/MiniMax);
  // honor an explicitly supplied opts.hostEnv unless invoking Qoder/MiniMax.
  const atomcodeHostEnv = opts.hostEnv !== undefined
    ? (isQoderCliArgs(opts.cliArgs) || isMinimaxCliArgs(opts.cliArgs) ? undefined : opts.hostEnv)
    : (isAtomcodeCliArgs(opts.cliArgs, opts.cliBin) ? process.env : undefined);
  const atomcodePlan = planMacAtomcodeConfigRoot({
    cliArgs: opts.cliArgs,
    cliBin: opts.cliBin,
    hostEnv: atomcodeHostEnv,
    homeReal,
    homeCloneRoot,
    sessionRoot,
    farmAtomcodeCoreCloneReady: isFarmCoreCloneReady('.atomcode'),
    canonical,
  });
  let atomcodeConfigClone: string | undefined;
  if (atomcodePlan) {
    const res = materializeConfigRoot('atomcode', atomcodePlan, 'mac-atomcode-root-sealed');
    if (!res.ok) return res.result;
    atomcodeConfigClone = res.cloneRoot;
    extraConfigWritable.push(...res.extraWritable);
  }

  const mappings: ScratchPathMapping[] = [
    { from: homeReal, to: homeCloneRoot },
    ...(work ? [{ from: work.real, to: work.cloned }] : []),
  ];

  // ── 3. shim (relay botmux via PATH; macOS has no bind) ─────────────────────
  const shim = join(shimBin, 'botmux');
  writeFileSync(shim, botmuxShimExecLine());
  chmodSync(shim, 0o755);

  // ── 4. env ─────────────────────────────────────────────────────────────────
  let sandboxMcpSocket: string | undefined;
  if (opts.mcpGatewaySocketPath) {
    try {
      const socketPath = resolve(opts.mcpGatewaySocketPath);
      if (lstatSync(socketPath).isSocket()) sandboxMcpSocket = socketPath;
    } catch { /* absent → MCP unavailable */ }
  }
  const env = buildMacScratchEnv({
    homeCloneRoot,
    tmp,
    dataDir,
    outbox,
    shimBin,
    hostEnv: opts.hostEnv,
    mcpSocket: sandboxMcpSocket,
    atomcodeHome: atomcodeConfigClone ?? join(homeCloneRoot, '.atomcode'),
    qoderConfigDir: qoderConfigClone ?? join(homeCloneRoot, '.qoder'),
  });

  // ── 5. Seatbelt profile ─────────────────────────────────────────────────────
  // Three-stage sealing (empirically validated on Mac): secret/authority roots
  // are broadly sealed BEFORE the session re-open; the session trees are
  // granted AFTER (so a session dir under ~/.botmux/data still works); the
  // individual credential files + symlink-degraded subtrees deny LAST.
  const hostWritable = [
    '/private/tmp',
    '/private/var/tmp',
    '/private/var/folders',
    join(homeReal, 'Library', 'Caches'),
    join(homeReal, 'Library', 'Application Support'),
    join(homeReal, 'Library', 'Logs'),
  ];
  // Claude CLI per-project MCP traffic logs (sessionId/cwd/tool flow) in the
  // real host cache: deny WRITE after the broad Caches grant — Claude ignores
  // the EPERM (validated on Mac), keeps scratch sessions off the host cache.
  const claudeMcpCache = join(homeReal, 'Library', 'Caches', 'claude-cli-nodejs');
  // File-level caller-supplied denies outside the authority roots / session
  // tree (the sessionRoot is NOT denied on macOS: clones/outbox live under it).
  const callerFileDenies = (opts.denyPaths ?? [])
    .filter((p): p is string => typeof p === 'string' && !!p && isAbsolute(p))
    .map(p => canonical(p))
    .filter(p => !p.startsWith(sessionRoot + sep) && p !== sessionRoot)
    .filter(p => ![...authorityRoots].some(root => p === root || p.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)));

  // macOS lark-cli keystores. These are NOT under ~/.botmux and the shared
  // enumerator only resolves Linux store paths, so the mac module must seal
  // them itself: the shared keychain (master.key + every app's appsecret_*.enc)
  // and the per-bot lark-cli config. Read+write denied in stage 5.
  const macLarkDenies = macLarkKeystoreDenies(homeReal);

  // Nested subpath denies (e.g. `~/.local/share/bytedcli/data`): sealed in
  // stage 5 on both the real host path AND its cloned-home mirror (`.local`/
  // `.config` are best-effort cloned) without sealing top-level `~/.local`.
  const subpathDenies: string[] = [];
  const homePrefix = homeReal.endsWith(sep) ? homeReal : `${homeReal}${sep}`;
  for (const p of opts.subpathDenyPaths ?? []) {
    if (typeof p !== 'string' || !p || !isAbsolute(p)) continue;
    const realTarget = canonical(p);
    if (realTarget === sessionRoot || realTarget.startsWith(sessionRoot + sep)) continue;
    subpathDenies.push(realTarget);
    if (realTarget.startsWith(homePrefix)) {
      subpathDenies.push(join(homeCloneRoot, relative(homeReal, realTarget)));
    }
  }
  const nativeCarves = macScratchNativeCarvePaths({
    paths: opts.subpathNativeReadOnlyPaths ?? [],
    homeReal,
    homeCloneRoot,
    sessionRoot,
    degradedRoots: [...degradedWriteDeny],
    canonical,
  });

  const profilePath = join(sessionRoot, 'scratch.sb');
  const auditRoots = existingBytedcliAuditSandboxRoots(opts.dataDir, opts.sessionId);
  const lines = buildMacScratchProfile({
    net: opts.net !== false,
    authorityRootDenies: [...authorityRoots].sort((a, b) => b.length - a.length),
    writable: [homeCloneRoot, workCloneRoot, tmp, outbox, shimBin, ...extraConfigWritable, ...auditRoots],
    hostWritable,
    fileDenyPaths: [...new Set([...callerFileDenies, ...macLarkDenies, ...subpathDenies])],
    fileWriteDenyPaths: [...degradedWriteDeny, claudeMcpCache]
      .filter(p => !authorityRoots.has(p)),
    // Native bytedcli exceptions keep the legacy last-carve channel (they are
    // pre-filtered against their own mask). Caller-supplied Pi extension roots
    // use the deny-precedence channel so a covering explicit deny wins.
    finalReadOnlyCarvePaths: [...nativeCarves.readOnly],
    denyPrecedenceCarvePaths: [...(opts.finalReadOnlyCarvePaths ?? [])],
    finalWritableCarvePaths: [...nativeCarves.writable, ...auditRoots],
    mcpSocket: sandboxMcpSocket,
  });
  writeFileSync(profilePath, lines.join('\n') + '\n', { mode: 0o600 });

  let execBin: string;
  try { execBin = realpathSync(opts.cliBin); } catch { execBin = opts.cliBin; }
  const remappedCliArgs = remapMacScratchCliArgs(opts.cliArgs, homeReal, homeCloneRoot);
  // Both runners let their explicit dir flag override the env var; rewrite the
  // flag to the SAME session-owned clone the env uses. The lexical HOME remap
  // alone can land on a write-sealed farm symlink or diverge for external roots.
  let finalCliArgs = qoderConfigClone
    ? rewriteMacCliFlagValue(remappedCliArgs, '--config-dir', qoderConfigClone)
    : remappedCliArgs;
  if (atomcodeConfigClone) {
    finalCliArgs = rewriteMacCliFlagValue(finalCliArgs, '--data-dir', atomcodeConfigClone);
  }
  const args = ['-f', profilePath, execBin, ...finalCliArgs];

  const meta: MacScratchMeta = {
    v: 2,
    platform: 'darwin',
    sid: opts.sessionId,
    home: homeReal,
    clonedHome: homeCloneRoot,
    work,
    chdirInSandbox,
    tmp,
    outbox,
    mappings,
    createdAt: Date.now(),
  };
  // Atomic (tmp + rename): a truncated marker would strand the tree (see the sweep).
  atomicWriteFileSync(join(sessionRoot, META_NAME), JSON.stringify(meta), { mode: 0o600, followTargetSymlink: false, durable: true });

  return {
    ok: true,
    spawn: {
      bin: 'sandbox-exec',
      args,
      env,
      outbox,
      mappings,
      clonedHome: homeCloneRoot,
      chdirInSandbox,
      cleanup,
    },
  };
}



export function attachMacScratchSession(opts: { sessionId: string; dataDir: string }): {
  outbox: string;
  mappings: ScratchPathMapping[];
  clonedHome: string;
  chdirInSandbox: string;
  cleanup: () => void;
} | null {
  if (process.platform !== 'darwin') return null;
  if (!/^[A-Za-z0-9_-]+$/.test(opts.sessionId)) return null;
  const sessionRoot = join(canonical(opts.dataDir), 'sandboxes', opts.sessionId);
  let meta: MacScratchMeta | null = null;
  try { meta = JSON.parse(readFileSync(join(sessionRoot, META_NAME), 'utf8')); } catch { return null; }
  if (!meta || meta.platform !== 'darwin') return null;
  try { mkdirSync(meta.outbox, { recursive: true }); } catch { /* */ }
  return {
    outbox: meta.outbox,
    mappings: meta.mappings,
    clonedHome: meta.clonedHome,
    // Persisted at spawn time (P2 fix): correct subdir even when project is
    // inside HOME, instead of degrading to the clone root.
    chdirInSandbox: meta.chdirInSandbox,
    cleanup: () => teardownMacScratchSession(opts.sessionId, opts.dataDir),
  };
}

export function teardownMacScratchSession(sessionId: string, dataDirInput: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) return;
  const sessionRoot = join(canonical(dataDirInput), 'sandboxes', sessionId);
  // Walk the whole session root: dedicated qoder/atomcode config clones live beside clone/.
  spawnSync('/usr/sbin/chflags', ['-R', 'nouchg,noschg', sessionRoot], { stdio: 'ignore' });
  spawnSync('/bin/chmod', ['-RN', sessionRoot], { stdio: 'ignore' });
  // Read-only (555) cloned dirs need a user-write bit or rm fails EACCES.
  spawnSync('/bin/chmod', ['-R', 'u+w', sessionRoot], { stdio: 'ignore' });
  // Never remove through a mount (none is expected on macOS; on Linux this
  // would be a scratch overlay that must be unmounted by its own teardown).
  removeTreeUnlessMounted(sessionRoot);
}

export function sweepOrphanMacScratchSandboxes(dataDirInput: string, activeSessionIds: Set<string>): void {
  // macOS clone trees only. Elsewhere (Linux) a scratch.json belongs to the
  // overlay sweep, which unmounts first — never this plain removal.
  if (process.platform !== 'darwin') return;
  const dataDir = canonical(dataDirInput);
  const root = join(dataDir, 'sandboxes');
  let sids: string[] = [];
  try { sids = readdirSync(root); } catch { return; }
  const GRACE_MS = 60_000;
  const now = Date.now();
  for (const sid of sids) {
    if (!/^[A-Za-z0-9_-]+$/.test(sid)) continue;
    const sessionRoot = join(root, sid);
    // No marker → not a scratch tree. A marker that does not parse (truncated
    // by an older build's non-atomic write) still marks one: the generic sweep
    // skips it, so reclaim it here after the same guards.
    try { lstatSync(join(sessionRoot, META_NAME)); } catch { continue; }
    let meta: MacScratchMeta | null = null;
    try { meta = JSON.parse(readFileSync(join(sessionRoot, META_NAME), 'utf8')); } catch { meta = null; }
    if (meta && meta.platform !== 'darwin') continue;
    if (activeSessionIds.has(sid)) continue;
    let ageOk = false;
    try { ageOk = now - statSync(sessionRoot).mtimeMs > GRACE_MS; } catch { ageOk = false; }
    if (!ageOk) continue;
    teardownMacScratchSession(sid, dataDir);
  }
}

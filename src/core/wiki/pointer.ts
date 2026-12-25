import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import {
  baselineDeniedHostPaths,
  resolveLarkCliLinuxStoreDir,
} from '../../adapters/cli/fs-policy.js';
import { COMPILED_WIKI_CLI_CREDENTIAL_ENV_KEYS } from './cli-credential-roots.js';
import {
  countWikiLines,
  truncateUtf8Bytes,
  validateWikiRootSyntax,
  WIKI_L1_DEFAULT_MAX_BYTES,
  WIKI_L1_DEFAULT_MAX_LINES,
  WIKI_L1_HARD_MAX_BYTES,
  WIKI_L1_HARD_MAX_LINES,
  type CompiledWikiConfig,
  type PrepareWikiPointerResult,
} from './types.js';

const READ_OVERHEAD_BYTES = 1024;
const INSTRUCTION_TEXT =
  'This is the read-only L1 index of the Compiled Wiki. Load individual L2 pages under root on demand; never write directly to formal pages.';
const TAG_BREAKOUT_RE = /<(\s*\/?\s*(?:botmux_[a-z0-9_]+|instruction)\b)/gi;
const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_DRIVE_ROOT_ONLY_RE = /^[A-Za-z]:[\\/]*$/;

const EXTRA_HOME_SENSITIVE_SUBPATHS: readonly string[] = [
  '.botmux',
  '.local/share/lark-cli',
  '.lark-cli-bots',
  '.local/share/bytedcli/data',
  '.claude',
  '.codex',
  '.gemini',
  '.meegle',
  '.atomcode',
  '.qoder',
  '.antigravity',
  '.kimi',
];

const SYSTEM_DENY_ROOTS: readonly string[] = ['/etc', '/proc', '/sys'];

function isSameOrSubpath(candidateAbs: string, parentAbs: string): boolean {
  const rel = relative(parentAbs, candidateAbs);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) {
    return false;
  }
  return !isAbsolute(rel);
}

const MAX_SYMLINK_DEPTH = 40;
// Generous runaway bound (real paths are bounded by PATH_MAX); the walk itself
// is linear, so this only guards pathological segment counts.
const MAX_CANON_SEGMENTS = 100_000;

/**
 * Segment separator regex for the running platform. On POSIX `\` is a valid
 * filename character (e.g. a symlink whose basename is `alias\child`), so only
 * `/` separates segments; on Windows both `/` and `\` do.
 */
const PATH_SEGMENT_SPLIT_RE = process.platform === 'win32' ? /[\\/]+/ : /\/+/;

/**
 * Splits a path into its filesystem root and raw segments without collapsing
 * `..`. Keeping `..` raw is essential: it must be applied only after the
 * preceding segment has been followed as a symlink (kernel physical order).
 */
function splitPhysicalPath(path: string): { root: string; segments: string[] } {
  const root = parse(path).root;
  let rest = path;
  if (root !== '' && rest.startsWith(root)) rest = rest.slice(root.length);
  return { root, segments: rest.split(PATH_SEGMENT_SPLIT_RE).filter((segment) => segment.length > 0) };
}

/**
 * Decodes a symlink target read as raw bytes. Symlink payloads are OS byte
 * strings; the default string `readlinkSync` replaces invalid UTF-8 with
 * U+FFFD, which can make the reconstructed path diverge from the kernel and
 * miss a deny root. Treat undecodable payloads as unsafe (fail closed).
 */
function decodeLinkTarget(target: Buffer): string | null {
  try {
    // ignoreBOM: true so a leading EF BB BF stays as U+FEFF. On POSIX U+FEFF
    // is a legal filename byte/char, and stripping it would resolve a
    // different (safe shadow) path than the kernel.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(target);
  } catch {
    return null;
  }
}

// Prefer the kernel `realpath(3)` binding. Node's default JS `realpathSync` can
// resolve a symlink payload containing `..` lexically (wrong versus the kernel
// when an earlier component is itself a symlink), whereas `.native` matches the
// OS. Only ever called on a prefix whose segments were already lstat-confirmed
// non-symlinks, so the two normally agree; native removes the engine ambiguity.
const nativeRealpath: ((path: string) => string) | undefined =
  (realpathSync as unknown as { native?: (path: string) => string }).native;

function canonicalExistingPrefix(prefix: string): string {
  try {
    return nativeRealpath ? nativeRealpath(prefix) : realpathSync(prefix);
  } catch {
    return prefix;
  }
}

/**
 * Resolves symlinks on the deepest existing ancestor of `targetPath` (including
 * dangling symlinks) and re-attaches any non-existent trailing segments.
 *
 * The walk mirrors the kernel's physical ordering with an explicit segment
 * stack (linear time, no per-step queue copying): a `..` pops the already
 * resolved directory stack, so `link/../x` where `link` is a symlink resolves
 * to the parent of `link`'s target. Symlink targets are read as bytes and must
 * be valid UTF-8.
 *
 * We deliberately do NOT take a whole-path `realpathSync` fast path: Node's JS
 * implementation can collapse `..` inside a symlink target before following an
 * inner symlink, returning a lexical shadow path that bypasses deny checks.
 *
 * Returns `null` when resolution cannot be completed safely: a symlink loop,
 * exceeding {@link MAX_SYMLINK_DEPTH} / {@link MAX_CANON_SEGMENTS}, a `..`
 * crossing a missing segment, invalid UTF-8 payload, or an unexpected
 * filesystem error. Callers fail closed on `null`.
 */
function canonicalizeMaybeMissing(targetPath: string): string | null {
  const start = splitPhysicalPath(isAbsolute(targetPath) ? targetPath : resolve(targetPath));
  let root = start.root;
  // `parts` is the canonical stack of resolved non-symlink components;
  // `partIsDir` records whether each is a directory. A non-directory component
  // cannot be traversed by any further segment (including `.` or `..`).
  const parts: string[] = [];
  const partIsDir: boolean[] = [];
  // LIFO work stack; seeded in reverse so pop() yields left-to-right order.
  const stack: string[] = [];
  for (let i = start.segments.length - 1; i >= 0; i--) stack.push(start.segments[i]);
  let symlinksFollowed = 0;
  let segmentsProcessed = 0;

  while (stack.length > 0) {
    const segment = stack.pop() as string;
    segmentsProcessed += 1;
    if (segmentsProcessed > MAX_CANON_SEGMENTS) return null;

    // The resolved prefix must be a directory before another component is
    // consumed. This rejects `file/..` (kernel ENOTDIR) instead of popping the
    // file and wrongly resolving a sibling.
    if (parts.length > 0 && partIsDir[partIsDir.length - 1] === false) return null;

    if (segment === '.') continue;
    if (segment === '..') {
      parts.pop();
      partIsDir.pop();
      continue;
    }

    // Build the candidate without spreading the whole parts array (a very long
    // path could exceed the JS argument limit). Real existing prefixes are
    // bounded by PATH_MAX; the adversarial long cases are `.`/missing tails.
    const prefix = parts.length > 0 ? join(root, parts.join(sep)) : root;
    const candidate = join(prefix, segment);
    let st;
    try {
      st = lstatSync(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ELOOP') return null;
      if (code === 'ENOENT') {
        // This segment does not exist. It and the remaining work are the
        // not-yet-created suffix. A `..` after a missing segment has no
        // physical parent, so do not guess. Bound and build without spread.
        if (segmentsProcessed + stack.length > MAX_CANON_SEGMENTS) return null;
        const suffix: string[] = [segment];
        while (stack.length > 0) suffix.push(stack.pop() as string);
        if (suffix.includes('..')) return null;
        const suffixSegments = suffix.filter((s) => s !== '.');
        const canonicalPrefix = canonicalExistingPrefix(prefix);
        if (suffixSegments.length === 0) return canonicalPrefix;
        return join(canonicalPrefix, suffixSegments.join(sep));
      }
      if (code === 'ENOTDIR') return null;
      // EACCES and other unexpected errors: never guess the resolved target.
      return null;
    }

    if (st.isSymbolicLink()) {
      symlinksFollowed += 1;
      if (symlinksFollowed > MAX_SYMLINK_DEPTH) return null;
      let targetBuf: Buffer;
      try {
        targetBuf = readlinkSync(candidate, { encoding: 'buffer' });
      } catch {
        return null;
      }
      const linkTarget = decodeLinkTarget(targetBuf);
      if (linkTarget === null) return null;
      const target = splitPhysicalPath(linkTarget);
      if (target.root !== '') {
        // Absolute target restarts from its own root/drive.
        root = target.root;
        parts.length = 0;
        partIsDir.length = 0;
      }
      // Push target segments in reverse so they are processed before the
      // remaining original segments still on the stack.
      for (let i = target.segments.length - 1; i >= 0; i--) stack.push(target.segments[i]);
      continue;
    }

    parts.push(segment);
    partIsDir.push(st.isDirectory());
  }

  // Every segment was present and non-symlink after expansion; canonicalize the
  // assembled prefix (no symlink components remain) as a final guarantee. Build
  // without spreading parts to avoid an argument-count failure on very long
  // paths.
  const assembled = parts.length > 0 ? join(root, parts.join(sep)) : root;
  return canonicalExistingPrefix(assembled);
}

interface DeniedRootPolicy {
  readonly homeRoots: readonly string[];
  readonly deniedRoots: readonly string[];
  /**
   * True when a home root or an applicable deny root could not be safely
   * canonicalized (symlink loop, invalid UTF-8 payload, segment bound, …).
   * The deny boundary is then incomplete, so callers must fail closed rather
   * than match only the lexical paths.
   */
  readonly unsafe: boolean;
}

function buildDeniedRoots(
  homeDir: string,
  extraDenyRoots?: readonly string[],
): DeniedRootPolicy {
  let unsafe = false;
  const resolvedHome = resolve(homeDir);
  const canonicalHome = canonicalizeMaybeMissing(resolvedHome);
  if (canonicalHome === null) unsafe = true;
  const homeRoots = [...new Set([resolvedHome, canonicalHome ?? resolvedHome])];

  const deniedSet = new Set<string>();
  const addDeniedPath = (rawPath: string): void => {
    const abs = resolve(rawPath);
    deniedSet.add(abs);
    const canonical = canonicalizeMaybeMissing(abs);
    if (canonical === null) {
      // A live alias we cannot represent safely (e.g. a non-UTF-8 target) must
      // not be silently dropped: its physical target would otherwise be missing
      // from the deny set. Force the whole check to fail closed.
      unsafe = true;
      return;
    }
    deniedSet.add(canonical);
  };

  // Defense-in-depth: pull baseline host credential denies from fs-policy for both
  // darwin and linux across resolved + canonical home roots.
  for (const h of homeRoots) {
    for (const platform of ['darwin', 'linux'] as const) {
      for (const deniedPath of baselineDeniedHostPaths(platform, h)) {
        addDeniedPath(deniedPath);
      }
    }
    for (const relSecret of EXTRA_HOME_SENSITIVE_SUBPATHS) {
      addDeniedPath(join(h, relSecret));
    }
    const customLarkStore = resolveLarkCliLinuxStoreDir(process.env.LARKSUITE_CLI_DATA_DIR, h);
    if (customLarkStore) {
      addDeniedPath(customLarkStore);
    }
    for (const envKey of COMPILED_WIKI_CLI_CREDENTIAL_ENV_KEYS) {
      const envRoot = process.env[envKey]?.trim();
      if (envRoot) addDeniedPath(envRoot);
    }

    // Also resolve any symlinked plugin private directories out of ~/.botmux/plugins/*/private.
    const pluginsDir = join(h, '.botmux', 'plugins');
    if (existsSync(pluginsDir)) {
      try {
        for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
          addDeniedPath(join(pluginsDir, entry.name, 'private'));
        }
      } catch {
        // Ignore unreadable plugins directory during deny-list enumeration.
      }
    }
  }

  for (const sysRoot of SYSTEM_DENY_ROOTS) {
    addDeniedPath(sysRoot);
  }

  if (extraDenyRoots) {
    for (const rawDeny of extraDenyRoots) {
      if (typeof rawDeny !== 'string') continue;
      const trimmed = rawDeny.trim();
      if (trimmed.length === 0) continue;
      if (trimmed === '~') {
        for (const h of homeRoots) addDeniedPath(h);
      } else if (trimmed.startsWith('~/')) {
        for (const h of homeRoots) {
          addDeniedPath(join(h, trimmed.slice(2)));
        }
      } else {
        addDeniedPath(trimmed);
      }
    }
  }

  return {
    homeRoots,
    deniedRoots: [...deniedSet],
    unsafe,
  };
}

function isCandidateDenied(candidateAbs: string, policy: DeniedRootPolicy): boolean {
  // The deny boundary could not be fully established (an applicable home or
  // deny root is an unresolvable alias). Fail closed for every candidate.
  if (policy.unsafe) return true;

  // Reject filesystem root itself (POSIX `/` or Windows drive root `C:\`).
  const parsedRoot = parse(candidateAbs);
  if (
    candidateAbs === '/' ||
    candidateAbs === parsedRoot.root ||
    WINDOWS_DRIVE_ROOT_ONLY_RE.test(candidateAbs)
  ) {
    return true;
  }

  // Reject $HOME itself and any ancestor of $HOME (e.g. `/Users`, `/home`).
  for (const homeRoot of policy.homeRoots) {
    if (candidateAbs === homeRoot || isSameOrSubpath(homeRoot, candidateAbs)) {
      return true;
    }
  }

  // Reject any candidate equal to, inside, OR an ancestor of any denied root
  // (e.g. `~/Library`, `~/.config`, `~/.local`, `~/.local/share`, `~/.botmux`).
  for (const denied of policy.deniedRoots) {
    if (
      isSameOrSubpath(candidateAbs, denied) ||
      isSameOrSubpath(denied, candidateAbs)
    ) {
      return true;
    }
  }

  return false;
}

function isDeniedWikiRoot(
  expandedRoot: string,
  canonicalRoot: string,
  home: string,
  extraDenyRoots?: readonly string[],
): boolean {
  const policy = buildDeniedRoots(home, extraDenyRoots);
  const resolvedExpanded = resolve(expandedRoot);
  return (
    isCandidateDenied(canonicalRoot, policy) ||
    isCandidateDenied(resolvedExpanded, policy)
  );
}

/**
 * Validates a configured Compiled Wiki root path against syntax rules and all
 * host-side deny boundaries (works even before `botmux wiki init` creates the
 * directory, resolving symlinks on the deepest existing ancestor).
 */
export function validateCompiledWikiHostRoot(
  rawRoot: string,
  opts?: { homeDir?: string; extraDenyRoots?: readonly string[] },
):
  | { ok: true; expandedRoot: string; canonicalRoot: string }
  | { ok: false; reason: 'wiki_root_invalid' | 'wiki_root_denied' } {
  const validatedRoot = validateWikiRootSyntax(rawRoot);
  if (
    !validatedRoot ||
    (process.platform !== 'win32' && WINDOWS_DRIVE_PATH_RE.test(validatedRoot))
  ) {
    return { ok: false, reason: 'wiki_root_invalid' };
  }
  const home = opts?.homeDir ?? homedir();
  const expandedRoot = validatedRoot.startsWith('~/')
    ? join(home, validatedRoot.slice(2))
    : validatedRoot;
  const canonicalRoot = canonicalizeMaybeMissing(expandedRoot);
  if (canonicalRoot === null) {
    return { ok: false, reason: 'wiki_root_invalid' };
  }
  if (isDeniedWikiRoot(expandedRoot, canonicalRoot, home, opts?.extraDenyRoots)) {
    return { ok: false, reason: 'wiki_root_denied' };
  }
  return { ok: true, expandedRoot, canonicalRoot };
}

/**
 * Strips any trailing incomplete UTF-8 multi-byte sequence from a raw read buffer
 * slice so decoding never produces U+FFFD replacement characters.
 */
function stripTrailingIncompleteUtf8(buf: Buffer): Buffer {
  const len = buf.length;
  if (len === 0) return buf;
  let last = len - 1;
  let scanned = 0;
  while (last > 0 && scanned < 3 && (buf[last] & 0xc0) === 0x80) {
    last -= 1;
    scanned += 1;
  }
  const lead = buf[last];
  let expectedLen = 1;
  if ((lead & 0x80) === 0x00) expectedLen = 1;
  else if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;

  if (last + expectedLen > len) {
    return buf.subarray(0, last);
  }
  return buf;
}

function readBoundedFromFd(
  fd: number,
  maxReadBytes: number,
): { buffer: Buffer; hitLimit: boolean } {
  // Read up to maxReadBytes + 1 sentinel byte to know whether more data exists.
  const targetBytes = maxReadBytes + 1;
  const buf = Buffer.allocUnsafe(targetBytes);
  let totalRead = 0;
  while (totalRead < targetBytes) {
    const bytesRead = readSync(fd, buf, totalRead, targetBytes - totalRead, null);
    if (bytesRead <= 0) break;
    totalRead += bytesRead;
  }
  if (totalRead > maxReadBytes) {
    return {
      buffer: stripTrailingIncompleteUtf8(buf.subarray(0, maxReadBytes)),
      hitLimit: true,
    };
  }
  return {
    buffer: buf.subarray(0, totalRead),
    hitLimit: false,
  };
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapePromptBodyTags(body: string): string {
  return body.replace(TAG_BREAKOUT_RE, '&lt;$1');
}

function resolveBoundedLimit(
  rawValue: number | undefined,
  defaultValue: number,
  hardMax: number,
): number {
  if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
    return defaultValue;
  }
  return Math.min(hardMax, Math.max(1, Math.floor(rawValue)));
}

/**
 * Safely prepares a read-only SessionStart L1 wiki pointer block with strict
 * root validation, deny-root & ancestor containment, `O_NOFOLLOW | O_NONBLOCK`
 * symlink & FIFO rejection, deterministic line/UTF-8-byte truncation, XML
 * tag-breakout escaping, and SHA-256 content fingerprinting.
 */
export function prepareSessionWikiPointer(opts: {
  config?: CompiledWikiConfig;
  promptInjection?: 'default' | 'none';
  homeDir?: string;
  extraDenyRoots?: readonly string[];
}): PrepareWikiPointerResult {
  if (!opts.config || opts.promptInjection === 'none') {
    return { pointer: null, diagnostics: [] };
  }

  const validatedRoot = validateWikiRootSyntax(opts.config.root);
  if (
    !validatedRoot ||
    (process.platform !== 'win32' && WINDOWS_DRIVE_PATH_RE.test(validatedRoot))
  ) {
    return { pointer: null, diagnostics: ['wiki_root_invalid'] };
  }

  const home = opts.homeDir ?? homedir();
  const expandedRoot = validatedRoot.startsWith('~/')
    ? join(home, validatedRoot.slice(2))
    : validatedRoot;

  // Use the same physical, engine-independent resolver as host-root validation
  // rather than the default JS realpathSync, which can mis-resolve a symlink
  // payload containing '..' on Node and yield a lexical shadow path.
  const safeCanonicalRoot = canonicalizeMaybeMissing(expandedRoot);
  if (safeCanonicalRoot === null) {
    return { pointer: null, diagnostics: ['wiki_root_invalid'] };
  }
  const canonicalRoot = safeCanonicalRoot;

  try {
    if (!statSync(canonicalRoot).isDirectory()) {
      return { pointer: null, diagnostics: ['wiki_root_not_directory'] };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return { pointer: null, diagnostics: ['wiki_root_missing'] };
    }
    if (code === 'ENOTDIR') {
      return { pointer: null, diagnostics: ['wiki_root_not_directory'] };
    }
    return { pointer: null, diagnostics: ['wiki_root_invalid'] };
  }

  if (isDeniedWikiRoot(expandedRoot, canonicalRoot, home, opts.extraDenyRoots)) {
    return { pointer: null, diagnostics: ['wiki_root_denied'] };
  }

  const canonicalIndexPath = join(canonicalRoot, 'index.md');
  const noFollowFlag = constants.O_NOFOLLOW ?? 0;
  const nonBlockFlag = constants.O_NONBLOCK ?? 0;

  if (noFollowFlag === 0) {
    try {
      if (lstatSync(canonicalIndexPath).isSymbolicLink()) {
        return { pointer: null, diagnostics: ['wiki_index_symlink_rejected'] };
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return { pointer: null, diagnostics: ['wiki_index_missing'] };
      }
      return { pointer: null, diagnostics: ['wiki_index_unreadable'] };
    }
  }

  let fd: number;
  try {
    fd = openSync(canonicalIndexPath, constants.O_RDONLY | noFollowFlag | nonBlockFlag);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP' || code === 'EMLINK') {
      return { pointer: null, diagnostics: ['wiki_index_symlink_rejected'] };
    }
    if (code === 'ENOENT') {
      return { pointer: null, diagnostics: ['wiki_index_missing'] };
    }
    if (code === 'ENXIO') {
      return { pointer: null, diagnostics: ['wiki_index_not_file'] };
    }
    return { pointer: null, diagnostics: ['wiki_index_unreadable'] };
  }

  const maxLines = resolveBoundedLimit(
    opts.config.maxIndexLines,
    WIKI_L1_DEFAULT_MAX_LINES,
    WIKI_L1_HARD_MAX_LINES,
  );
  const maxBytes = resolveBoundedLimit(
    opts.config.maxIndexBytes,
    WIKI_L1_DEFAULT_MAX_BYTES,
    WIKI_L1_HARD_MAX_BYTES,
  );

  let rawText: string;
  let hitReadLimit: boolean;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { pointer: null, diagnostics: ['wiki_index_not_file'] };
    }
    if (realpathSync(dirname(canonicalIndexPath)) !== canonicalRoot) {
      return { pointer: null, diagnostics: ['wiki_index_symlink_rejected'] };
    }
    const readOutcome = readBoundedFromFd(fd, maxBytes + READ_OVERHEAD_BYTES);
    rawText = readOutcome.buffer.toString('utf8');
    hitReadLimit = readOutcome.hitLimit;
  } finally {
    closeSync(fd);
  }

  const normalizedText = rawText.replace(/\r\n?/g, '\n');
  const trimmedEnding = normalizedText.endsWith('\n')
    ? normalizedText.slice(0, -1)
    : normalizedText;
  const allLines = trimmedEnding.length === 0 ? [] : trimmedEnding.split('\n');

  let truncated = hitReadLimit;
  let selectedLines = allLines;
  if (allLines.length > maxLines) {
    selectedLines = allLines.slice(0, maxLines);
    truncated = true;
  }

  const joined = selectedLines.join('\n');
  const byteClipped = truncateUtf8Bytes(joined, maxBytes);
  if (byteClipped.truncated) {
    truncated = true;
  }

  const finalBody = byteClipped.text;
  const lines = countWikiLines(finalBody);
  const bytes = Buffer.byteLength(finalBody, 'utf8');

  const escapedBody = escapePromptBodyTags(finalBody);
  const openTag =
    `<botmux_wiki_index root="${escapeXmlAttr(canonicalRoot)}" ` +
    `index="${escapeXmlAttr(canonicalIndexPath)}" ` +
    `lines="${lines}" truncated="${truncated ? 'true' : 'false'}">`;
  const instructionTag = `<instruction>${INSTRUCTION_TEXT}</instruction>`;
  const promptBlock =
    escapedBody.length > 0
      ? `${openTag}\n${instructionTag}\n${escapedBody}\n</botmux_wiki_index>`
      : `${openTag}\n${instructionTag}\n</botmux_wiki_index>`;

  const fingerprint = createHash('sha256').update(promptBlock, 'utf8').digest('hex');
  const diagnostics = truncated ? ['wiki_index_truncated'] : [];

  return {
    pointer: {
      canonicalRoot,
      canonicalIndexPath,
      promptBlock,
      fingerprint,
      readonlyRoot: canonicalRoot,
      lines,
      bytes,
      truncated,
      diagnostics: [...diagnostics],
    },
    diagnostics,
  };
}

/**
 * Validates both `config.root` and every optional read-only base root in
 * `config.overlays`, rejecting invalid syntax, denied/credential roots,
 * symlinks, and duplicate canonical roots.
 */
export function validateCompiledWikiConfigHostRoots(
  config: CompiledWikiConfig,
  opts?: {
    homeDir?: string;
    extraDenyRoots?: readonly string[];
  },
):
  | { ok: true; canonicalRoot: string; canonicalOverlays: string[] }
  | { ok: false; reason: 'wiki_root_invalid' | 'wiki_root_denied' } {
  const primaryCheck = validateCompiledWikiHostRoot(config.root, opts);
  if (!primaryCheck.ok) {
    return primaryCheck;
  }

  const seenCanonical = new Set<string>([
    process.platform === 'darwin' || process.platform === 'win32'
      ? primaryCheck.canonicalRoot.toLowerCase()
      : primaryCheck.canonicalRoot,
  ]);
  const canonicalOverlays: string[] = [];

  for (const rawOverlay of config.overlays ?? []) {
    const overlayCheck = validateCompiledWikiHostRoot(rawOverlay, opts);
    if (!overlayCheck.ok) {
      return overlayCheck;
    }
    const key =
      process.platform === 'darwin' || process.platform === 'win32'
        ? overlayCheck.canonicalRoot.toLowerCase()
        : overlayCheck.canonicalRoot;
    if (seenCanonical.has(key)) {
      return { ok: false, reason: 'wiki_root_invalid' };
    }
    seenCanonical.add(key);
    canonicalOverlays.push(overlayCheck.canonicalRoot);
  }

  return {
    ok: true,
    canonicalRoot: primaryCheck.canonicalRoot,
    canonicalOverlays,
  };
}

export interface PreparedSessionWikiOverlayPointers {
  primaryCanonicalRoot: string;
  primaryCanonicalIndexPath: string;
  promptBlock: string;
  fingerprint: string;
  readonlyRoots: string[];
  lines: number;
  bytes: number;
  truncated: boolean;
  diagnostics: string[];
}

export interface PrepareSessionWikiOverlayResult {
  pointer: PreparedSessionWikiOverlayPointers | null;
  diagnostics: string[];
}

/**
 * Prepares read-only SessionStart L1 pointer(s) for a `CompiledWikiConfig`
 * including optional base `overlays` (Team base + Personal primary).
 *
 * When `config.overlays` is absent/empty, returns the exact single-root output
 * of `prepareSessionWikiPointer` with zero behavioral drift.
 */
export function prepareSessionWikiOverlayPointers(opts: {
  config?: CompiledWikiConfig;
  promptInjection?: 'default' | 'none';
  homeDir?: string;
  extraDenyRoots?: readonly string[];
}): PrepareSessionWikiOverlayResult {
  if (!opts.config || opts.promptInjection === 'none') {
    return { pointer: null, diagnostics: [] };
  }

  const overlays = opts.config.overlays ?? [];
  if (overlays.length === 0) {
    const single = prepareSessionWikiPointer(opts);
    if (!single.pointer) {
      return { pointer: null, diagnostics: single.diagnostics };
    }
    return {
      pointer: {
        primaryCanonicalRoot: single.pointer.canonicalRoot,
        primaryCanonicalIndexPath: single.pointer.canonicalIndexPath,
        promptBlock: single.pointer.promptBlock,
        fingerprint: single.pointer.fingerprint,
        readonlyRoots: [single.pointer.readonlyRoot],
        lines: single.pointer.lines,
        bytes: single.pointer.bytes,
        truncated: single.pointer.truncated,
        diagnostics: single.pointer.diagnostics,
      },
      diagnostics: single.diagnostics,
    };
  }

  const totalMaxLines = resolveBoundedLimit(
    opts.config.maxIndexLines,
    WIKI_L1_DEFAULT_MAX_LINES,
    WIKI_L1_HARD_MAX_LINES,
  );
  const totalMaxBytes = resolveBoundedLimit(
    opts.config.maxIndexBytes,
    WIKI_L1_DEFAULT_MAX_BYTES,
    WIKI_L1_HARD_MAX_BYTES,
  );

  // Reserve primary budget first; allocate remaining lines/bytes across base overlays.
  const perLayerLines = Math.max(20, Math.floor(totalMaxLines / (overlays.length + 1)));
  const perLayerBytes = Math.max(1024, Math.floor(totalMaxBytes / (overlays.length + 1)));

  const diagnostics: string[] = [];
  const readonlyRoots: string[] = [];
  const seenCanonical = new Set<string>();
  const blocks: string[] = [];
  let totalLines = 0;
  let totalBytes = 0;
  let anyTruncated = false;

  // Prepare base overlays (lowest -> highest precedence)
  for (let i = 0; i < overlays.length; i += 1) {
    const overlayRoot = overlays[i]!;
    const res = prepareSessionWikiPointer({
      config: {
        root: overlayRoot,
        maxIndexLines: perLayerLines,
        maxIndexBytes: perLayerBytes,
      },
      promptInjection: opts.promptInjection,
      homeDir: opts.homeDir,
      extraDenyRoots: opts.extraDenyRoots,
    });
    for (const d of res.diagnostics) {
      diagnostics.push(`overlay_${i + 1}:${d}`);
    }
    if (!res.pointer) continue;
    const key =
      process.platform === 'darwin' || process.platform === 'win32'
        ? res.pointer.canonicalRoot.toLowerCase()
        : res.pointer.canonicalRoot;
    if (seenCanonical.has(key)) continue;
    seenCanonical.add(key);
    readonlyRoots.push(res.pointer.readonlyRoot);
    blocks.push(
      res.pointer.promptBlock.replace(
        '<botmux_wiki_index ',
        `<botmux_wiki_index layer="overlay-${i + 1}" role="base" `,
      ),
    );
    totalLines += res.pointer.lines;
    totalBytes += res.pointer.bytes;
    if (res.pointer.truncated) anyTruncated = true;
  }

  // Primary wiki gets the remaining budget (at least perLayerLines / perLayerBytes)
  const primaryMaxLines = Math.max(perLayerLines, totalMaxLines - totalLines);
  const primaryMaxBytes = Math.max(perLayerBytes, totalMaxBytes - totalBytes);
  const primaryRes = prepareSessionWikiPointer({
    config: {
      root: opts.config.root,
      maxIndexLines: Math.min(WIKI_L1_HARD_MAX_LINES, primaryMaxLines),
      maxIndexBytes: Math.min(WIKI_L1_HARD_MAX_BYTES, primaryMaxBytes),
    },
    promptInjection: opts.promptInjection,
    homeDir: opts.homeDir,
    extraDenyRoots: opts.extraDenyRoots,
  });
  diagnostics.push(...primaryRes.diagnostics);

  if (primaryRes.pointer) {
    const key =
      process.platform === 'darwin' || process.platform === 'win32'
        ? primaryRes.pointer.canonicalRoot.toLowerCase()
        : primaryRes.pointer.canonicalRoot;
    if (!seenCanonical.has(key)) {
      seenCanonical.add(key);
      readonlyRoots.push(primaryRes.pointer.readonlyRoot);
    }
    blocks.push(primaryRes.pointer.promptBlock);
    totalLines += primaryRes.pointer.lines;
    totalBytes += primaryRes.pointer.bytes;
    if (primaryRes.pointer.truncated) anyTruncated = true;
  }

  if (blocks.length === 0) {
    return { pointer: null, diagnostics };
  }

  const promptBlock = blocks.join('\n\n');
  const fingerprint = createHash('sha256').update(promptBlock, 'utf8').digest('hex');
  const primaryCanonicalRoot = primaryRes.pointer?.canonicalRoot ?? readonlyRoots[readonlyRoots.length - 1]!;
  const primaryCanonicalIndexPath = primaryRes.pointer?.canonicalIndexPath ?? join(primaryCanonicalRoot, 'index.md');

  return {
    pointer: {
      primaryCanonicalRoot,
      primaryCanonicalIndexPath,
      promptBlock,
      fingerprint,
      readonlyRoots,
      lines: totalLines,
      bytes: totalBytes,
      truncated: anyTruncated,
      diagnostics: [...diagnostics],
    },
    diagnostics,
  };
}

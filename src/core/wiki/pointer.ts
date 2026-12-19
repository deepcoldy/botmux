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
 * Resolves symlinks on the deepest existing ancestor of `targetPath` (including
 * dangling symlinks via `lstatSync` + `readlinkSync`) and re-attaches any
 * non-existent trailing segments.
 *
 * Resolution mirrors the kernel's physical ordering: a `..` segment pops the
 * already-resolved directory stack, so `link/../x` where `link` is a symlink
 * resolves to the parent of `link`'s target rather than the lexical parent.
 * This closes the bypass where a symlink payload such as `jump/../safe` was
 * lexically collapsed before `jump` was followed.
 *
 * Returns `null` when resolution cannot be completed safely: a symlink loop,
 * exceeding {@link MAX_SYMLINK_DEPTH}, a `..` crossing a missing segment, or an
 * unexpected filesystem error. Callers fail closed on `null`.
 */
function canonicalizeMaybeMissing(targetPath: string): string | null {
  // Fast path: the kernel resolves the whole path physically, including any
  // `..` that follows a symlink.
  try {
    return realpathSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ELOOP') return null;
  }

  const start = splitPhysicalPath(isAbsolute(targetPath) ? targetPath : resolve(targetPath));
  let root = start.root;
  const parts: string[] = [];
  let queue: string[] = start.segments;
  let symlinksFollowed = 0;

  while (queue.length > 0) {
    const segment = queue[0];
    queue = queue.slice(1);

    if (segment === '.') continue;
    if (segment === '..') {
      parts.pop();
      continue;
    }

    const candidate = join(root, ...parts, segment);
    let st;
    try {
      st = lstatSync(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ELOOP') return null;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        // This segment does not exist (or a prior segment is not a directory).
        // It and the remaining segments are the not-yet-created suffix. A `..`
        // after a missing segment has no physical parent, so do not guess.
        const suffixSegments = [segment, ...queue].filter((s) => s !== '.');
        if (suffixSegments.includes('..')) return null;
        const existingPrefix = join(root, ...parts);
        let canonicalPrefix = existingPrefix;
        try {
          canonicalPrefix = realpathSync(existingPrefix);
        } catch {
          // Keep the lexical prefix if it cannot be canonicalized.
        }
        return suffixSegments.length > 0
          ? join(canonicalPrefix, ...suffixSegments)
          : canonicalPrefix;
      }
      // EACCES and other unexpected errors: never guess the resolved target.
      return null;
    }

    if (st.isSymbolicLink()) {
      symlinksFollowed += 1;
      if (symlinksFollowed > MAX_SYMLINK_DEPTH) return null;
      let linkTarget: string;
      try {
        linkTarget = readlinkSync(candidate).toString();
      } catch {
        return null;
      }
      const target = splitPhysicalPath(linkTarget);
      if (target.root !== '') {
        // Absolute target restarts from its own root/drive.
        root = target.root;
        parts.length = 0;
      }
      queue = [...target.segments, ...queue];
      continue;
    }

    parts.push(segment);
  }

  // Every segment was present and traversed (the fast path normally handles
  // this); canonicalize the assembled prefix as a final guarantee.
  const assembled = join(root, ...parts);
  try {
    return realpathSync(assembled);
  } catch {
    return assembled;
  }
}

interface DeniedRootPolicy {
  readonly homeRoots: readonly string[];
  readonly deniedRoots: readonly string[];
}

function buildDeniedRoots(
  homeDir: string,
  extraDenyRoots?: readonly string[],
): DeniedRootPolicy {
  const resolvedHome = resolve(homeDir);
  const canonicalHome = canonicalizeMaybeMissing(resolvedHome) ?? resolvedHome;
  const homeRoots = [...new Set([resolvedHome, canonicalHome])];

  const deniedSet = new Set<string>();
  const addDeniedPath = (rawPath: string): void => {
    const abs = resolve(rawPath);
    deniedSet.add(abs);
    const canonical = canonicalizeMaybeMissing(abs);
    if (canonical) deniedSet.add(canonical);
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
  };
}

function isCandidateDenied(candidateAbs: string, policy: DeniedRootPolicy): boolean {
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

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(expandedRoot);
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

  try {
    if (!statSync(canonicalRoot).isDirectory()) {
      return { pointer: null, diagnostics: ['wiki_root_not_directory'] };
    }
  } catch {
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

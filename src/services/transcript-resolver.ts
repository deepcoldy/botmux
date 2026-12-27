import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import type { CliId } from '../adapters/cli/types.js';
import type { BackendType } from '../adapters/backend/types.js';
import { botHomePath } from '../adapters/cli/read-isolation.js';
import { assistantUserHome, isValidAssistantOpenId } from '../core/assistant-mode.js';
import { createCliAdapterSync } from '../adapters/cli/registry.js';
import { expandHome } from '../core/working-dir.js';
import { findCodexRolloutBySessionId, findCodexSessionIdByBotmuxSessionId, rolloutHeaderCheck } from './codex-transcript.js';
import { codexHome as configuredCodexHome } from './codex-paths.js';
import { effectiveCodexInstanceBinding, resolveSessionFrozenCodexHome } from './codex-instance-pool.js';
import { getSession } from './session-store.js';
import { config } from '../config.js';
import { scratchViewPath, persistedScratchMappings, type ScratchPathMapping } from './scratch-host-view.js';
import { cocoEventsPathForSession } from './coco-transcript.js';
import { findCursorTranscriptByChatId } from './cursor-transcript.js';
import { resolveAntigravityTranscriptPath } from './antigravity-transcript.js';
import { antigravitySessionStateDir } from './antigravity-acp-state.js';
import { findTraexRolloutBySessionId, findTraexSessionIdByBotmuxSessionId } from './traex-transcript.js';
import { resolveTraexChildHome } from './traex-paths.js';
import { findPiTranscriptBySessionId, piPreviousTranscriptDir } from './pi-transcript.js';
import { findGrokUpdatesBySessionId } from './grok-transcript.js';
import { findKimiWireBySessionId, findKimiWireForBotmuxSession, kimiSessionIndexStamp } from './kimi-transcript.js';
import { isKimiSessionId, resolveKimiHome } from '../adapters/cli/kimi-session.js';
import { minimaxDataDirForBot } from './minimax-paths.js';
import { atomcodeDataDir } from './atomcode-models.js';
import {
  __resetAtomcodeUsageCacheForTest,
  findAtomcodeSessionIndexPath,
  normalizeAtomcodeNativeSessionId,
} from './atomcode-usage.js';
import {
  __resetQoderUsageCacheForTest,
  defaultQoderConfigDir,
  findQoderSessionJsonlPath,
  normalizeQoderSessionId,
} from './qoder-usage.js';
import { getBot } from '../bot-registry.js';
import { botOneShotEnv, resolveSessionEnv } from '../core/session-env-resolve.js';
import { botInjectedEnv, buildSessionChildEnv } from '../core/env-policy.js';

/** Kimi path hits are re-validated after this long (see the `kimi` case). */
const KIMI_PATH_HIT_TTL_MS = 30_000;

/** The subset of a persisted session `sessionCliEnv` needs. Callers that already
 *  hold the authoritative row (the daemon composing an IPC projection) pass it
 *  instead of forcing a second store lookup that can miss in another process. */
export interface SessionCliEnvFacts {
  adoptedFrom?: unknown;
  cliLaunchSnapshot?: unknown;
  cliInstanceBinding?: unknown;
  backendType?: BackendType;
  projectImportSource?: string;
}

/** The env a session's CLI launch uses to resolve its data/config dir
 *  (AtomCode `--data-dir`, Qoder `QODER_CONFIG_DIR`). A `/cli` selection (or
 *  native instance binding) skips the bot's env.set, while removals still
 *  apply. With no persisted launch facts, retain the bot-level one-shot
 *  fallback used by model probes and orphaned/legacy session lookups. */
export function sessionCliEnv(
  sessionId: string,
  larkAppId?: string,
  preloaded?: SessionCliEnvFacts,
): NodeJS.ProcessEnv {
  if (!larkAppId) return process.env;
  try {
    const bot = getBot(larkAppId).config;
    let session: SessionCliEnvFacts | undefined = preloaded;
    if (!session) {
      try { session = getSession(sessionId); } catch { return botOneShotEnv(process.env, bot); }
    }
    if (!session) return botOneShotEnv(process.env, bot);
    // Adopted processes were not launched with this bot/global overlay. Use the
    // daemon's inherited profile as the conservative fallback, never a profile
    // configured for a different, bot-managed child.
    if (session.adoptedFrom && session.projectImportSource !== 'resume_import') return process.env;
    const resolved = resolveSessionEnv({
      bot,
      backendType: session.backendType ?? bot.backendType ?? 'tmux',
      skipBotSet: !!(session.cliLaunchSnapshot || session.cliInstanceBinding),
    });
    return {
      ...buildSessionChildEnv(process.env, bot.envPolicy, resolved.envUnset),
      ...botInjectedEnv(resolved.env, bot.envPolicy),
    };
  } catch { return process.env; }
}

/** The TRAE root used by this session's CLI child. Compose the same launch-
 *  aware environment as the other native transcript readers, then preserve its
 *  HOME fallback as well as an explicit TRAE_HOME override.
 *
 *  Callers that already hold authoritative session facts can pass them via
 *  `session` (daemon IPC projection) or at least `adopted` (a structural
 *  adoptedFrom flag). An adopted process was not launched with this bot's child
 *  overlay, and re-deriving adoption/skipBotSet from a second `getSession`
 *  lookup can miss (sandboxed/non-owning CLI, unreadable store) and then wrongly
 *  fall back to the bot one-shot env. */
export function sessionTraexHome(
  sessionId: string,
  larkAppId?: string,
  workingDir?: string,
  opts?: { adopted?: boolean; session?: SessionCliEnvFacts },
): string {
  const baseEnv = opts?.adopted
    ? process.env
    : opts?.session
      ? sessionCliEnv(sessionId, larkAppId, opts.session)
      : sessionCliEnv(sessionId, larkAppId);
  const home = resolveTraexChildHome({ baseEnv });
  return isAbsolute(home) ? home : resolve(workingDir ?? process.cwd(), home);
}

/** TraeX root for a worker generation from its spawn/restart env pieces (the
 *  init message's composed `env`/`envUnset` + policy), composed exactly like
 *  the worker pins the CLI child. The live daemon session holds this snapshot
 *  in `ds.initConfig` (mirrored on live /restart), so the Active composer can
 *  resolve the generation's home without re-reading mutable current bot
 *  config and without a durable pre-spawn write. */
export function traexHomeFromSpawn(input: {
  env?: Record<string, string>;
  envUnset?: readonly string[];
  envPolicy?: import('../core/env-policy.js').EnvPolicy;
  cwd?: string;
}): string {
  const spawnChildEnv = {
    ...buildSessionChildEnv(process.env, input.envPolicy, input.envUnset),
    ...botInjectedEnv(input.env ?? {}, input.envPolicy),
  };
  const home = resolveTraexChildHome({ baseEnv: spawnChildEnv });
  return isAbsolute(home) ? home : resolve(input.cwd ?? process.cwd(), home);
}

export type TranscriptKind = 'claude' | 'codex' | 'coco' | 'cursor' | 'traex' | 'pi' | 'grok' | 'kimi' | 'antigravity' | 'minimax' | 'atomcode' | 'qoder-jsonl';

export interface TranscriptPathQuery {
  cliId?: CliId | 'unknown';
  sessionId: string;
  cliSessionId?: string;
  cwd?: string;
  /** Host-side TraeX profile for the selected worker, when it differs from the daemon. */
  traeHome?: string;
  /** Owning bot's Lark app id. Enables the BOT_HOME fallback for sandboxed
   *  (CLI-data-redirected) bots whose transcripts live under
   *  `<botmuxHome>/bots/<appId>/claude` instead of the global data dir. */
  larkAppId?: string;
  /** Bypass a cached miss; for Codex also refresh a possibly rotated path. */
  fresh?: boolean;
}

export interface ResolvedTranscriptPath {
  path: string;
  kind: TranscriptKind;
  /** Set when the path runs through a tree the session's CLI can write to (a
   *  sandboxed bot's BOT_HOME, a scratch view): the directory, outside that
   *  tree, below which every component must be a real directory and the leaf
   *  a regular file. The check made here is only as good as the moment it is
   *  made, so a reader of such a path re-checks the file it actually opened
   *  (see context-rewind's transcript reads). */
  writableTreeRoot?: string;
}

const MAX_CONTINUATION_SCAN_ENTRIES = 20_000;
const MAX_CONTINUATION_HEADER_CHECKS = 256;
const MAX_PATH_SEGMENT_LENGTH = 255;

function isSafeSinglePathSegment(value: string): boolean {
  if (!value || value.length > MAX_PATH_SEGMENT_LENGTH) return false;
  if (value === '.' || value === '..') return false;
  return !/[/\\\0]/.test(value);
}

function cacheKey(...parts: Array<string | number | boolean | null | undefined>): string {
  return JSON.stringify(parts);
}

function scratchCacheScope(mappings: ScratchPathMapping[] | undefined): string {
  if (!mappings || mappings.length === 0) return '';
  return JSON.stringify(mappings.map(m => [m.from, m.to]));
}

function isDirectoryNoFollowAtOrUnderRoot(root: string, candidate: string): boolean {
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(candidate);
  if (!isDirectoryNoFollow(resolvedRoot)) return false;
  if (resolvedCandidate === resolvedRoot) return true;
  const rel = relative(resolvedRoot, resolvedCandidate);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  let current = resolvedRoot;
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part);
    if (!isDirectoryNoFollow(current)) return false;
  }
  return true;
}

/** Continuations share a native thread ID but may live on different dates. */
export function resolveSessionTranscriptPaths(q: TranscriptPathQuery): string[] {
  const current = resolveSessionTranscriptPath({ ...q, fresh: true });
  if (!current) return [];
  if (q.cliId !== 'codex' && q.cliId !== 'traex') return [current.path];
  const id = q.cliSessionId;
  if (!id || !/^[a-f0-9-]{36}$/i.test(id)) return [current.path];
  const day = dirname(current.path);
  const month = dirname(day);
  const year = dirname(month);
  if (!/^\d{2}$/.test(day.split(sep).pop()!) || !/^\d{2}$/.test(month.split(sep).pop()!)
    || !/^\d{4}$/.test(year.split(sep).pop()!)) return [current.path];
  const root = dirname(year);
  if (current.writableTreeRoot && !isDirectoryNoFollowAtOrUnderRoot(current.writableTreeRoot, root)) {
    return [current.path];
  }
  const found = new Set([current.path]);
  const suffix = new RegExp(`-${id}(?:_[a-f0-9-]{36})?\\.jsonl$`, 'i');
  let scannedEntries = 0;
  let headerChecks = 0;
  const walk = (dir: string, depth: number): void => {
    if (scannedEntries >= MAX_CONTINUATION_SCAN_ENTRIES || headerChecks >= MAX_CONTINUATION_HEADER_CHECKS) {
      return;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (scannedEntries >= MAX_CONTINUATION_SCAN_ENTRIES || headerChecks >= MAX_CONTINUATION_HEADER_CHECKS) {
        return;
      }
      scannedEntries++;
      if (entry.isSymbolicLink()) continue;
      const path = join(dir, entry.name);
      if (depth < 3 && entry.isDirectory() && (depth === 0 ? /^\d{4}$/ : /^\d{2}$/).test(entry.name)) {
        if (current.writableTreeRoot && !isDirectoryNoFollow(path)) continue;
        walk(path, depth + 1);
      } else if (depth === 3 && entry.isFile() && entry.name.startsWith('rollout-')
        && suffix.test(entry.name)) {
        if (path === current.path) continue;
        const validMtime = current.writableTreeRoot
          ? noFollowRegularFileMtime(current.writableTreeRoot, path)
          : regularFileMtime(path);
        if (validMtime === null) continue;
        headerChecks++;
        let header;
        try {
          header = rolloutHeaderCheck(path, true);
        } catch {
          continue;
        }
        if (header.verified && !header.internal && (!header.sid || header.sid.toLowerCase() === id.toLowerCase())) {
          found.add(path);
        }
      }
    }
  };
  walk(root, 0);
  const ordered = [...found].sort();
  // The single-path resolver's indexed generation is authoritative. A later-
  // named sibling cannot be its ancestor and must not poison the current end.
  return ordered.slice(0, ordered.indexOf(current.path) + 1);
}

const sessionPathCache = new Map<string, { path: string | null; atMs: number }>();
const SESSION_PATH_CACHE_MAX_ENTRIES = 1024;
/** A missed lookup (transcript not on disk yet) is retried only after this
 *  window — fresh sessions otherwise trigger a directory scan per row render. */
const PATH_MISS_RETRY_MS = 30_000;
const CODEX_PATH_HIT_TTL_MS = 5_000;

export function __resetTranscriptResolverCacheForTest(): void {
  sessionPathCache.clear();
  __resetAtomcodeUsageCacheForTest();
  __resetQoderUsageCacheForTest();
}

/** Memoize a transcript-path lookup. `hitTtlMs === null` means a found path
 *  is trusted forever (rollout/transcript files never move); misses are
 *  retried after PATH_MISS_RETRY_MS — or immediately when `retryMiss` is set
 *  (ledger reads must see lazily created transcripts at turn boundaries). */
export function cachedTranscriptPathLookup(
  key: string,
  hitTtlMs: number | null,
  lookup: () => string | null,
  opts?: { retryMiss?: boolean; refreshHit?: boolean },
): string | null {
  const now = Date.now();
  const cached = sessionPathCache.get(key);
  if (cached) {
    if (cached.path !== null) {
      if (!opts?.refreshHit && (hitTtlMs === null || now - cached.atMs < hitTtlMs)) {
        sessionPathCache.delete(key);
        sessionPathCache.set(key, cached);
        return cached.path;
      }
    } else if (!opts?.retryMiss && now - cached.atMs < PATH_MISS_RETRY_MS) {
      sessionPathCache.delete(key);
      sessionPathCache.set(key, cached);
      return null;
    }
  }
  const path = lookup();
  const finishedAt = Date.now();
  if (sessionPathCache.has(key)) {
    sessionPathCache.delete(key);
  } else if (sessionPathCache.size >= SESSION_PATH_CACHE_MAX_ENTRIES) {
    const oldest = sessionPathCache.keys().next().value;
    if (oldest !== undefined) sessionPathCache.delete(oldest);
  }
  sessionPathCache.set(key, { path, atMs: finishedAt });
  return path;
}

function cachedValidatedTranscriptLookup(
  key: string,
  hitTtlMs: number | null,
  rawLookup: () => string | null,
  opts: {
    fresh?: boolean;
    validate: (candidate: string | null) => boolean;
  },
): string | null {
  const lookup = () => {
    const candidate = rawLookup();
    return opts.validate(candidate) ? candidate : null;
  };
  let path = cachedTranscriptPathLookup(
    key,
    hitTtlMs,
    lookup,
    { retryMiss: opts.fresh, refreshHit: opts.fresh },
  );
  if (path && !opts.validate(path)) {
    path = cachedTranscriptPathLookup(key, hitTtlMs, lookup, { refreshHit: true, retryMiss: true });
  }
  return path && opts.validate(path) ? path : null;
}

function isRegularFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

/** cwd → the path Claude Code keys its project dir by: the REALPATH (symlinks
 *  resolved), falling back to a lexical resolve only when the path isn't on disk.
 *  Claude keys projects by realpath, so a symlinked cwd (e.g. /home/x →
 *  /data00/home/x) must resolve to the same string the CLI used — a lexical
 *  resolve() would point at a project key Claude never writes to.
 *  The fallback keeps resolve() (a weak realpath): oncall bindings persist the
 *  owner's raw string (a trailing slash, '.', '..' are common), and after that
 *  directory is deleted realpathSync throws. A raw-string fallback would then
 *  hash the un-normalized spelling to a key that never matches; resolve() keeps
 *  POSIX lexical normalization for free. */
function realCwd(cwd: string): string {
  const expanded = expandHome(cwd);
  try { return realpathSync(expanded); } catch { return resolve(expanded); }
}

/** Claude truncates a long (over 200-char) project slug and appends an opaque
 *  6-char hash suffix (custom algorithm, non-reproducible). For a KNOWN
 *  session id locate the jsonl by globbing the truncated project prefix plus
 *  the session UUID file name — collision-free regardless of the hash. */
function findClaudeJsonlByGlob(
  projectsDir: string,
  slug: string,
  sessionId: string,
  opts?: { noFollow?: boolean; dataDir?: string },
): string | null {
  if (slug.length <= 200 || !isSafeSinglePathSegment(sessionId)) return null;
  const prefix = slug.slice(0, 200);
  const target = `${sessionId}.jsonl`;
  if (opts?.noFollow) {
    let entries;
    try { entries = readdirSync(projectsDir, { withFileTypes: true }); } catch { return null; }
    const root = opts.dataDir ?? projectsDir;
    const hits: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (entry.name !== prefix && !entry.name.startsWith(`${prefix}-`)) continue;
      const projectDir = join(projectsDir, entry.name);
      const candidate = join(projectDir, target);
      if (relative(resolve(projectDir), resolve(candidate)) !== target) continue;
      if (regularFileMtime(candidate) === null) continue;
      if (noFollowRegularFileMtime(root, candidate) === null) continue;
      hits.push(candidate);
    }
    return hits.length === 1 ? hits[0]! : null;
  }
  let entries: string[];
  try { entries = readdirSync(projectsDir); } catch { return null; }
  const hits: string[] = [];
  for (const name of entries) {
    if (name !== prefix && !name.startsWith(`${prefix}-`)) continue;
    const projectDir = join(projectsDir, name);
    const candidate = join(projectDir, target);
    if (relative(resolve(projectDir), resolve(candidate)) !== target) continue;
    if (isRegularFile(candidate)) hits.push(candidate);
  }
  return hits.length === 1 ? hits[0]! : null;
}

export function getClaudeSessionJsonlPath(
  sessionId: string,
  cwd: string,
  dataDir: string,
  opts?: { noFollow?: boolean },
): string | null {
  if (!isSafeSinglePathSegment(sessionId)) return null;
  // Claude stores sessions at ~/.claude/projects/<project-key>/<sessionId>.jsonl
  // where project-key = the REALPATH of cwd with non [A-Za-z0-9-] chars → '-'.
  // Resolve symlinks (realCwd), NOT just resolve(): under a symlinked cwd a
  // lexical key points at a dir Claude never wrote, so the transcript is never
  // found and the usage ledger silently writes no delta (claude-code.ts's
  // realpathCwd already does this for the idle bridge — this path was the laggard).
  const projectKey = realCwd(cwd).replace(/[^A-Za-z0-9-]/g, '-');
  const projectsDir = join(dataDir, 'projects');
  const projectDir = join(projectsDir, projectKey);
  const target = `${sessionId}.jsonl`;
  const jsonlPath = join(projectDir, target);
  if (relative(resolve(projectDir), resolve(jsonlPath)) !== target) return null;
  if (!opts?.noFollow) {
    if (isRegularFile(jsonlPath)) return jsonlPath;
    return findClaudeJsonlByGlob(projectsDir, projectKey, sessionId);
  }
  if (!isDirectoryNoFollow(dataDir) || !isDirectoryNoFollow(projectsDir)) {
    return null;
  }
  if (isDirectoryNoFollow(projectDir) && regularFileMtime(jsonlPath) !== null) {
    return jsonlPath;
  }
  // Long-slug truncated project dir: regularFileMtime on the exact path misses.
  return findClaudeJsonlByGlob(projectsDir, projectKey, sessionId, { noFollow: true, dataDir });
}

/** Claude Code data root for one session: its frozen config profile, else ~/.claude.
 *  Only trusted when the stored session belongs to the queried bot. */
function claudeSessionDataRoot(q: TranscriptPathQuery): string {
  // Best-effort: this path never depended on the session store before profiles
  // existed, so an unavailable store must degrade to ~/.claude, not throw.
  let session: ReturnType<typeof getSession>;
  try { session = getSession(q.sessionId); } catch { session = undefined; }
  // Adopted sessions wrap an external CLI on the default data root; an older
  // build may have frozen the bot profile onto such a row, so ignore it there.
  const profile = session?.cliConfigDir
    && !session.adoptedFrom
    && (!q.larkAppId || q.larkAppId === session.larkAppId)
    ? session.cliConfigDir
    : undefined;
  return profile ? resolve(expandHome(profile)) : join(homedir(), '.claude');
}

/** Resolve a Claude-family fork's (seed / relay / genius) data root EXACTLY as the worker
 *  does, so usage/insight reads hit the same transcript the CLI wrote. */
const claudeForkDataDirCache = new Map<string, string>();
function claudeForkDataDir(cliId: 'seed' | 'relay' | 'genius'): string {
  const cached = claudeForkDataDirCache.get(cliId);
  if (cached) return cached;
  const dir = createCliAdapterSync(cliId).claudeDataDir ?? join(homedir(), '.claude-runtime');
  claudeForkDataDirCache.set(cliId, dir);
  return dir;
}

/** Resolve one CLI data root redirected beneath a sandboxed bot's BOT_HOME.
 * botmuxHome is derived exactly like worker.ts (`dirname(SESSION_DATA_DIR)`);
 * no SESSION_DATA_DIR means no redirect ever happened, so there is no fallback.
 * Deliberately probe by existence rather than re-deriving the redirect decision
 * (sandbox × adapter capability × wrapper), which could drift from the worker. */
function botHomeCliDataDir(
  larkAppId: string | undefined,
  cliDirName: 'claude' | 'codex' | 'atomcode' | 'qoder',
): string | null {
  if (!larkAppId) return null;
  const sessionDataDir = process.env.SESSION_DATA_DIR;
  if (!sessionDataDir) return null;
  try {
    const botHome = botHomePath(dirname(sessionDataDir), larkAppId);
    const cliDataDir = join(botHome, cliDirName);
    // BOT_HOME is an agent-writable mount. Reject a replaced app root or CLI
    // root before any descendant lookup; checking only the final transcript
    // component would still follow these intermediate symlinks.
    if (!isDirectoryNoFollow(botHome) || !isDirectoryNoFollow(cliDataDir)) return null;
    return cliDataDir;
  } catch {
    return null; // unsafe app id — never build a path from it
  }
}

/** Resolve one CLI data root redirected beneath a personal-assistant owner's
 *  USER_HOME (`<BOT_HOME>/users/<open_id>/<cliDirName>`). Every intermediate
 *  directory component is lstat-checked without following symlinks. */
function assistantBotHomeCliDataDir(
  larkAppId: string | undefined,
  assistantOwnerOpenId: string | undefined,
  cliDirName: 'claude' | 'codex' | 'atomcode' | 'qoder',
): string | null {
  if (!larkAppId || !isValidAssistantOpenId(assistantOwnerOpenId)) return null;
  const sessionDataDir = process.env.SESSION_DATA_DIR;
  if (!sessionDataDir) return null;
  try {
    const botHome = botHomePath(dirname(sessionDataDir), larkAppId);
    const usersDir = join(botHome, 'users');
    const userHome = assistantUserHome(botHome, assistantOwnerOpenId);
    const cliDataDir = join(userHome, cliDirName);
    if (
      !isDirectoryNoFollow(botHome)
      || !isDirectoryNoFollow(usersDir)
      || !isDirectoryNoFollow(userHome)
      || !isDirectoryNoFollow(cliDataDir)
    ) {
      return null;
    }
    return cliDataDir;
  } catch {
    return null;
  }
}

function atomcodeIndexInRoot(
  dataDir: string,
  nativeId: string,
  cwd: string | undefined,
  fresh: boolean | undefined,
  scope: 'primary' | 'bot-home',
  scratchScope = '',
  validationRoot?: string,
): string | null {
  const root = validationRoot ?? (scope === 'bot-home' ? resolve(dataDir) : join(dataDir, 'sessions'));
  const key = cacheKey('atomcode', scope, scratchScope, dataDir, nativeId, cwd ?? '');
  return cachedValidatedTranscriptLookup(
    key,
    null,
    () => findAtomcodeSessionIndexPath(dataDir, nativeId, cwd),
    {
      fresh,
      validate: candidate => noFollowRegularFileMtime(root, candidate) !== null,
    },
  );
}

/** The root of the CLI-writable tree `path` runs through, if any: for a
 *  scratch view, the view's own root (the session cannot replace the view it
 *  lives in); for a path under a bot's BOT_HOME, the `bots` directory holding
 *  it, so BOT_HOME itself is checked too (the resolver rejects a replaced app
 *  root for the same reason). Decided from where the path lies, never from
 *  the tree's current state: a check that fails here must not drop the root
 *  and leave the path unguarded. */
export function claudeWritableTreeRoot(
  path: string,
  scratch: ScratchPathMapping[] | undefined,
  larkAppId: string | undefined,
): string | undefined {
  const within = (root: string) => {
    const rel = relative(resolve(root), resolve(path));
    return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  };
  if (scratch) {
    // Longest view prefix first, like scratchViewPath's host-side lookup. A
    // scratch path outside every view is not one this resolver hands out;
    // should it happen, the longest view is still the tree to check against.
    const views = scratch.map(m => m.to).sort((a, b) => b.length - a.length);
    return views.find(within) ?? views[0];
  }
  const bots = botsDirOf(larkAppId);
  return bots && within(bots) ? bots : undefined;
}

/** `<botmuxHome>/bots`, derived exactly like botHomeCliDataDir but without
 *  looking at the disk. */
function botsDirOf(larkAppId: string | undefined): string | undefined {
  const sessionDataDir = process.env.SESSION_DATA_DIR;
  if (!larkAppId || !sessionDataDir) return undefined;
  try {
    return dirname(botHomePath(dirname(sessionDataDir), larkAppId));
  } catch {
    return undefined; // unsafe app id: botHomeCliDataDir never builds a path from it either
  }
}

function claudeJsonlWithBotHomeFallback(sid: string, q: TranscriptPathQuery, primaryDataDir: string): string | null {
  if (!q.cwd) return null;
  const globalPath = getClaudeSessionJsonlPath(sid, q.cwd, primaryDataDir);
  const botHomeDir = botHomeCliDataDir(q.larkAppId, 'claude');
  const botHomeJsonl = botHomeDir
    ? getClaudeSessionJsonlPath(sid, q.cwd, botHomeDir, { noFollow: true })
    : null;
  // Both exist when a persistent session straddles a sandbox flip (the CLI kept
  // its session id but moved data dirs — either direction). The stale copy stops
  // growing while the live one keeps its mtime fresh, so newest-wins tracks the
  // file the CLI is actually writing; a fixed preference would freeze usage at
  // the flip point forever.
  return newerFile(
    globalPath,
    botHomeJsonl,
    regularFileMtime,
    path => botHomeDir ? noFollowRegularFileMtime(botHomeDir, path) : null,
  );
}

/** Return a no-follow regular file's mtime, rejecting symlinks, directories,
 * FIFOs, and stale cache entries. BOT_HOME is writable by the sandboxed agent,
 * so transcript readers must never follow an agent-created link out of it. */
function regularFileMtime(path: string | null): number | null {
  if (!path) return null;
  try {
    const stat = lstatSync(path);
    return stat.isFile() ? stat.mtimeMs : null;
  } catch {
    return null;
  }
}

function isDirectoryNoFollow(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Validate every component beneath an untrusted root with lstat. This closes
 * the positive-cache hole where an agent replaces a previously valid parent
 * directory with a symlink while keeping the same lexical rollout path. */
function noFollowRegularFileMtime(root: string, candidate: string | null): number | null {
  if (!candidate) return null;
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(candidate);
  const suffix = relative(resolvedRoot, resolvedCandidate);
  if (!suffix || suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) return null;
  if (!isDirectoryNoFollow(resolvedRoot)) return null;

  const components = suffix.split(sep).filter(Boolean);
  let current = resolvedRoot;
  for (let i = 0; i < components.length; i++) {
    current = join(current, components[i]);
    try {
      const stat = lstatSync(current);
      if (i === components.length - 1) return stat.isFile() ? stat.mtimeMs : null;
      if (!stat.isDirectory()) return null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Pick the newest surviving candidate. Ties keep `a` (the global/stock path);
 * each side is statted independently so one deleted candidate cannot mask the
 * other. */
function newerFile(
  a: string | null,
  b: string | null,
  aMtimeReader = regularFileMtime,
  bMtimeReader = regularFileMtime,
): string | null {
  const aMtime = aMtimeReader(a);
  const bMtime = bMtimeReader(b);
  if (aMtime === null) return bMtime === null ? null : b;
  if (bMtime === null) return a;
  return bMtime > aMtime ? b : a;
}

function codexRolloutInHome(
  q: TranscriptPathQuery,
  codexHome: string,
  noFollow: boolean,
  scratchScope = '',
  validationRoot?: string,
): string | null {
  const key = cacheKey(
    'codex',
    noFollow ? 'untrusted' : 'global',
    scratchScope,
    codexHome,
    q.sessionId,
    q.cliSessionId ?? '',
  );
  const finderOpts = noFollow ? { codexHome, noFollow: true } : { codexHome };
  const noFollowRoot = validationRoot ?? codexHome;
  const candidateMtime = (path: string | null) => noFollow
    ? noFollowRegularFileMtime(noFollowRoot, path)
    : regularFileMtime(path);
  return cachedValidatedTranscriptLookup(
    key,
    CODEX_PATH_HIT_TTL_MS,
    () => {
      // cliSessionId comes from the live/adopted CLI and is authoritative. Avoid
      // both the bounded history scan and any chance that an unrelated history
      // row changes the selected rollout.
      const mappedSid = q.cliSessionId
        ? undefined
        : findCodexSessionIdByBotmuxSessionId(q.sessionId, finderOpts);
      const codexSid = q.cliSessionId || mappedSid || q.sessionId;
      return findCodexRolloutBySessionId(codexSid, finderOpts) ?? null;
    },
    {
      fresh: q.fresh,
      validate: candidate => candidateMtime(candidate) !== null,
    },
  );
}

/** CLIs whose sessions expose a botmux-resolvable native transcript (the only
 *  source of Context / Token usage). Kept byte-for-byte in sync with the
 *  switch in {@link resolveSessionTranscriptPath}; a CLI absent here can never
 *  surface usage, so UI should hide usage-display options for it rather than
 *  offer a control that is always empty. */
const USAGE_RESOLVABLE_CLI_IDS: ReadonlySet<string> = new Set([
  'claude-code', 'aiden', 'seed', 'relay', 'genius', 'codex', 'coco', 'cursor', 'traex', 'pi', 'grok', 'kimi', 'antigravity', 'minimax', 'atomcode', 'qodercli',
  // ZCode reports usage from its own ledger (services/zcode-usage.ts), not a transcript.
  'zcode',
]);

/** True when this CLI can produce native usage (has a resolvable transcript).
 *  UI uses this to decide whether to offer usage-display configuration. */
export function cliSupportsNativeUsage(cliId: string | undefined): boolean {
  return !!cliId && USAGE_RESOLVABLE_CLI_IDS.has(cliId);
}

const foundWrap = (found: string | null | undefined, v: (p: string) => string): string | null =>
  found ? v(found) : null;

/** Scratch sessions write CLI transcripts inside the per-session merged
 *  overlay; the host-global roots (~/.claude, ~/.codex, …) only hold the
 *  lower (pre-session) files. Returns the merged root for a frozen scratch
 *  session, else undefined (real-host paths apply). */
/**
 * Loads the scratch path MAPPINGS for a frozen scratch session — one
 * full-root entry on Linux (`/ → merged`), HOME (+project) clone entries on
 * macOS. Returns undefined for a non-scratch / unreadable session (callers
 * then use real-host paths — fail open). Never falls back to real paths for a
 * covered-but-absent clone: the mapping still rewrites and reads get ENOENT.
 */
function sessionScratchMappings(q: TranscriptPathQuery): ScratchPathMapping[] | undefined {
  let session;
  try { session = getSession(q.sessionId); } catch { return undefined; }
  if (session?.sandbox !== 'scratch') return undefined;
  try {
    return persistedScratchMappings(config.session.dataDir, q.sessionId);
  } catch {
    return undefined;
  }
}

/** Resolve a host-side catalog path through exactly the same scratch mapping as
 *  the transcript reader. A covered-but-absent clone path must not fall back to
 *  the host copy: scratchViewPath preserves that fail-closed behavior. */
export function sessionTranscriptViewPath(sessionId: string, hostPath: string): string {
  return scratchViewPath(sessionScratchMappings({ sessionId }), hostPath);
}

export function resolveSessionTranscriptPath(q: TranscriptPathQuery): ResolvedTranscriptPath | null {
  const sid = q.cliSessionId || q.sessionId;
  // Scratch: every host-derived root below is read through the per-session
  // merged overlay (Linux) or clone tree (macOS). Never read the real lower
  // transcript for a scratch session (it belongs to a different state).
  const svMappings = sessionScratchMappings(q);
  const scratchScope = scratchCacheScope(svMappings);
  const v = (hostPath: string): string => scratchViewPath(svMappings, hostPath);
  const withWritableRoot = (path: string | null, kind: TranscriptKind): ResolvedTranscriptPath | null => {
    if (!path) return null;
    const writableTreeRoot = claudeWritableTreeRoot(path, svMappings, q.larkAppId);
    if (writableTreeRoot && noFollowRegularFileMtime(writableTreeRoot, path) === null) return null;
    return { path, kind, ...(writableTreeRoot ? { writableTreeRoot } : {}) };
  };
  const isValidCachedPath = (candidate: string | null): boolean => {
    if (!candidate) return false;
    const writableTreeRoot = claudeWritableTreeRoot(candidate, svMappings, q.larkAppId);
    return writableTreeRoot
      ? noFollowRegularFileMtime(writableTreeRoot, candidate) !== null
      : regularFileMtime(candidate) !== null;
  };
  switch (q.cliId) {
    case 'minimax': {
      const path = join(v(minimaxDataDirForBot(q.larkAppId)), 'v2', 'sqlite', 'runtime-state.sqlite');
      return existsSync(path) ? withWritableRoot(path, 'minimax') : null;
    }
    case 'atomcode': {
      const nativeId = normalizeAtomcodeNativeSessionId(q.cliSessionId);
      if (!nativeId) return null;
      // Scratch uses the NATIVE AtomCode home inside the COW view (no BOT_HOME
      // redirect); scanning a host-real BOT_HOME could only surface a stale
      // index, so skip it.
      let assistantOwner: string | undefined;
      if (!svMappings) {
        let session: ReturnType<typeof getSession>;
        try { session = getSession(q.sessionId); } catch { session = undefined; }
        if (session?.assistantOwnerOpenId && (!q.larkAppId || q.larkAppId === session.larkAppId)) {
          assistantOwner = session.assistantOwnerOpenId;
        }
      }
      // Personal assistant sessions strictly require oncall BOT_HOME/users/<owner>
      // isolation and can never legally reside in host ~/.atomcode: never probe
      // host primaryDataDir when assistantOwner is set.
      let path: string | null;
      if (assistantOwner) {
        const ownerDir = assistantBotHomeCliDataDir(q.larkAppId, assistantOwner, 'atomcode');
        const resolvedOwnerDir = ownerDir ? resolve(ownerDir) : null;
        path = resolvedOwnerDir
          ? atomcodeIndexInRoot(resolvedOwnerDir, nativeId, q.cwd, q.fresh, 'bot-home', scratchScope)
          : null;
      } else {
        const primaryDataDir = v(atomcodeDataDir(sessionCliEnv(q.sessionId, q.larkAppId)));
        const primaryValidationRoot = svMappings
          ? claudeWritableTreeRoot(primaryDataDir, svMappings, undefined)
          : undefined;
        const primarySessionsRoot = primaryValidationRoot ?? join(primaryDataDir, 'sessions');
        const scratchCwd = svMappings && q.cwd ? v(q.cwd) : q.cwd;
        const primaryPath = atomcodeIndexInRoot(
          primaryDataDir,
          nativeId,
          scratchCwd,
          q.fresh,
          'primary',
          scratchScope,
          primaryValidationRoot,
        );
        const botHomeDir = svMappings ? null : botHomeCliDataDir(q.larkAppId, 'atomcode');
        const resolvedBotHomeDir = botHomeDir ? resolve(botHomeDir) : null;
        const botHomePathCandidate = resolvedBotHomeDir
          ? atomcodeIndexInRoot(resolvedBotHomeDir, nativeId, q.cwd, q.fresh, 'bot-home', scratchScope)
          : null;
        path = newerFile(
          primaryPath,
          botHomePathCandidate,
          candidate => noFollowRegularFileMtime(primarySessionsRoot, candidate),
          candidate => resolvedBotHomeDir
            ? noFollowRegularFileMtime(resolvedBotHomeDir, candidate)
            : null,
        );
      }
      return withWritableRoot(path, 'atomcode');
    }
    case 'qodercli': {
      const rawQoderSid = typeof q.cliSessionId === 'string' && q.cliSessionId.trim()
        ? q.cliSessionId
        : q.sessionId;
      const qoderSid = normalizeQoderSessionId(rawQoderSid);
      if (!qoderSid) return null;
      let assistantOwner: string | undefined;
      if (!svMappings) {
        let session: ReturnType<typeof getSession>;
        try { session = getSession(q.sessionId); } catch { session = undefined; }
        if (session?.assistantOwnerOpenId && (!q.larkAppId || q.larkAppId === session.larkAppId)) {
          assistantOwner = session.assistantOwnerOpenId;
        }
      }
      let path: string | null;
      if (assistantOwner) {
        const ownerDir = assistantBotHomeCliDataDir(q.larkAppId, assistantOwner, 'qoder');
        const ownerCandidate = ownerDir
          ? findQoderSessionJsonlPath(ownerDir, qoderSid, q.cwd, { fresh: q.fresh })
          : null;
        path = ownerDir && noFollowRegularFileMtime(ownerDir, ownerCandidate) !== null
          ? ownerCandidate
          : null;
      } else {
        // The worker forks at the session cwd; a relative QODER_CONFIG_DIR
        // must resolve there even while this daemon runs from another cwd.
        const primaryConfigDir = defaultQoderConfigDir(sessionCliEnv(q.sessionId, q.larkAppId), q.cwd);
        const isLinuxRootOverlay = svMappings?.some(m => m.from === '/');
        const lookupCwd = svMappings && q.cwd && !isLinuxRootOverlay ? v(q.cwd) : q.cwd;
        const globalRoot = svMappings ? v(primaryConfigDir) : primaryConfigDir;
        const globalPath = findQoderSessionJsonlPath(globalRoot, qoderSid, lookupCwd, { fresh: q.fresh });
        const scratchRoot = svMappings && globalPath
          ? claudeWritableTreeRoot(globalPath, svMappings, undefined)
          : undefined;
        const botHomeDir = svMappings ? null : botHomeCliDataDir(q.larkAppId, 'qoder');
        const botHomeCandidate = botHomeDir
          ? findQoderSessionJsonlPath(botHomeDir, qoderSid, q.cwd, { fresh: q.fresh })
          : null;
        path = newerFile(
          globalPath,
          botHomeCandidate,
          candidate => scratchRoot
            ? noFollowRegularFileMtime(scratchRoot, candidate)
            : regularFileMtime(candidate),
          candidate => botHomeDir ? noFollowRegularFileMtime(botHomeDir, candidate) : null,
        );
      }
      return withWritableRoot(path, 'qoder-jsonl');
    }
    case 'claude-code': {
      // A session launched on a config profile (`cliConfigDir`, frozen on the
      // session) wrote its transcript under that profile, not ~/.claude.
      const dataRoot = claudeSessionDataRoot(q);
      const homeRoot = v(dataRoot);
      // cwd must be remapped too: on macOS Claude runs with the CLONE path as
      // cwd and keys its project dir by that slug; passing the host cwd here
      // yields a slug that never matches. (Linux identity-maps, so v() is a
      // no-op there.)
      const scratchCwd = svMappings && q.cwd ? v(q.cwd) : q.cwd;
      const sq: TranscriptPathQuery = scratchCwd === q.cwd ? q : { ...q, cwd: scratchCwd };
      const path = svMappings
        ? (scratchCwd ? getClaudeSessionJsonlPath(sid, scratchCwd, homeRoot, { noFollow: true }) : null)
        : claudeJsonlWithBotHomeFallback(sid, sq, dataRoot);
      return withWritableRoot(path, 'claude');
    }
    case 'aiden': {
      const homeRoot = v(join(homedir(), '.claude'));
      const scratchCwd = svMappings && q.cwd ? v(q.cwd) : q.cwd;
      const sq: TranscriptPathQuery = scratchCwd === q.cwd ? q : { ...q, cwd: scratchCwd };
      const path = svMappings
        ? (scratchCwd ? getClaudeSessionJsonlPath(sid, scratchCwd, homeRoot, { noFollow: true }) : null)
        : claudeJsonlWithBotHomeFallback(sid, sq, join(homedir(), '.claude'));
      return withWritableRoot(path, 'claude');
    }
    case 'seed':
    case 'relay':
    case 'genius': {
      const scratchCwd = svMappings && q.cwd ? v(q.cwd) : q.cwd;
      const path = svMappings
        ? (scratchCwd ? getClaudeSessionJsonlPath(sid, scratchCwd, v(claudeForkDataDir(q.cliId)), { noFollow: true }) : null)
        : claudeJsonlWithBotHomeFallback(sid, q, claudeForkDataDir(q.cliId));
      return withWritableRoot(path, 'claude');
    }
    case 'codex': {
      let session: ReturnType<typeof getSession>;
      try { session = getSession(q.sessionId); } catch { session = undefined; }
      const frozenHome = session ? resolveSessionFrozenCodexHome(session) : undefined;
      if ((session?.cliInstanceBinding || frozenHome) && q.larkAppId && q.larkAppId !== session?.larkAppId) return null;
      const rawBinding = (!q.larkAppId || q.larkAppId === session?.larkAppId) ? session?.cliInstanceBinding : undefined;
      const binding = session ? effectiveCodexInstanceBinding(rawBinding, session) : rawBinding;
      if (binding) {
        const bindingHome = svMappings ? v(binding.codexHome) : binding.codexHome;
        const bindingValidationRoot = svMappings ? claudeWritableTreeRoot(bindingHome, svMappings, undefined) : undefined;
        const path = codexRolloutInHome(
          q,
          bindingHome,
          Boolean(svMappings) || binding.source !== 'legacy',
          scratchScope,
          bindingValidationRoot,
        );
        return withWritableRoot(path, 'codex');
      }
      if (frozenHome) {
        const mappedFrozenHome = svMappings ? v(frozenHome) : frozenHome;
        const frozenValidationRoot = svMappings ? claudeWritableTreeRoot(mappedFrozenHome, svMappings, undefined) : undefined;
        const path = codexRolloutInHome(
          q,
          mappedFrozenHome,
          Boolean(svMappings),
          scratchScope,
          frozenValidationRoot,
        );
        return withWritableRoot(path, 'codex');
      }
      // Resolve on every call: CODEX_HOME is intentionally dynamic, and the
      // absolute path is part of the cache key so changing it cannot reuse a
      // rollout discovered under a previous root.
      const globalCodexHome = resolve(configuredCodexHome());
      const effectiveGlobalCodexHome = svMappings ? v(globalCodexHome) : globalCodexHome;
      const globalValidationRoot = svMappings ? claudeWritableTreeRoot(effectiveGlobalCodexHome, svMappings, undefined) : undefined;
      const globalPath = codexRolloutInHome(
        q,
        effectiveGlobalCodexHome,
        Boolean(svMappings),
        scratchScope,
        globalValidationRoot,
      );
      // Scratch uses the NATIVE codex home (no BOT_HOME redirect); scanning a
      // host-real BOT_HOME could only surface a stale rollout, so skip it.
      const botHomeDir = svMappings ? null : botHomeCliDataDir(q.larkAppId, 'codex');
      const resolvedBotHomeDir = botHomeDir ? resolve(botHomeDir) : null;
      const botHomeRollout = resolvedBotHomeDir
        ? codexRolloutInHome(q, resolvedBotHomeDir, true, scratchScope)
        : null;
      // A persistent session can straddle a sandbox flip while retaining its
      // CLI session id. Compare the two cached path candidates on every read
      // so a stale positive hit never pins usage to the pre-flip transcript.
      const path = newerFile(
        globalPath,
        botHomeRollout,
        candidate => globalValidationRoot
          ? noFollowRegularFileMtime(globalValidationRoot, candidate)
          : regularFileMtime(candidate),
        candidate => resolvedBotHomeDir
          ? noFollowRegularFileMtime(resolvedBotHomeDir, candidate)
          : null,
      );
      return withWritableRoot(path, 'codex');
    }
    case 'coco': {
      const found = cocoEventsPathForSession(sid);
      const path = found ? v(found) : null;
      return withWritableRoot(path, 'coco');
    }
    case 'cursor': {
      const path = cachedValidatedTranscriptLookup(
        cacheKey('cursor', scratchScope, q.sessionId, sid),
        null,
        () => foundWrap(findCursorTranscriptByChatId(sid), v),
        { fresh: q.fresh, validate: isValidCachedPath },
      );
      return withWritableRoot(path, 'cursor');
    }
    case 'traex': {
      const traeHome = q.traeHome
        ? v(isAbsolute(q.traeHome) ? q.traeHome : resolve(q.cwd ?? process.cwd(), q.traeHome))
        : undefined;
      const path = cachedValidatedTranscriptLookup(
        cacheKey('traex', scratchScope, q.sessionId, q.cliSessionId ?? '', traeHome ?? ''),
        null,
        () => {
          const mappedSid = q.cliSessionId
            ? undefined
            : traeHome
              ? findTraexSessionIdByBotmuxSessionId(q.sessionId, join(traeHome, 'cli', 'state_5.sqlite'))
              : findTraexSessionIdByBotmuxSessionId(q.sessionId);
          const traexSid = q.cliSessionId || mappedSid || q.sessionId;
          const rollout = findTraexRolloutBySessionId(traexSid, traeHome);
          return traeHome ? rollout ?? null : foundWrap(rollout, v);
        },
        { fresh: q.fresh, validate: isValidCachedPath },
      );
      return withWritableRoot(path, 'traex');
    }
    case 'grok': {
      const path = cachedValidatedTranscriptLookup(
        cacheKey('grok', scratchScope, q.sessionId, sid, q.cwd ?? ''),
        null,
        () => foundWrap(findGrokUpdatesBySessionId(sid, q.cwd), v),
        { fresh: q.fresh, validate: isValidCachedPath },
      );
      return withWritableRoot(path, 'grok');
    }
    case 'kimi': {
      // Kimi mints its own `session_<uuid>` ids. Without a persisted one, the
      // session is the newest one in this cwd carrying this botmux session's
      // routing marker. Kimi indexes every new session (fresh spawn, `/new`),
      // so the index stamp in the key makes a new generation take over at
      // once; the TTL only re-checks a hit whose marker evidence moved.
      //
      // The stamp only watches the NEWEST index entry's state.json, so a
      // sibling conversation that creates a session after ours hides our
      // generation's prompt writes from it. Fresh reads (turn boundaries AND
      // the streaming-card tick) therefore bypass the hit TTL and re-run the
      // marker lookup over every entry; only non-fresh callers (dashboard
      // rows and the like) ride the TTL. Wire-log misses are cached per log
      // size/mtime inside the lookup, so the repeated scan stays cheap.
      const kimiSid = q.cliSessionId && isKimiSessionId(q.cliSessionId) ? q.cliSessionId : undefined;
      const kimiEnv = sessionCliEnv(q.sessionId, q.larkAppId);
      const path = cachedValidatedTranscriptLookup(
        cacheKey(
          'kimi',
          scratchScope,
          q.sessionId,
          kimiSid ?? '',
          q.cwd ?? '',
          resolveKimiHome(kimiEnv, q.cwd),
          kimiSessionIndexStamp(kimiEnv, q.cwd),
        ),
        KIMI_PATH_HIT_TTL_MS,
        () => foundWrap(kimiSid
          ? findKimiWireBySessionId(kimiSid, kimiEnv, q.cwd)
          : findKimiWireForBotmuxSession(q.sessionId, q.cwd, { env: kimiEnv }), v),
        { fresh: q.fresh, validate: isValidCachedPath },
      );
      return withWritableRoot(path, 'kimi');
    }
    case 'pi': {
      const nativeDir = piPreviousTranscriptDir(config.session.dataDir, q.sessionId);
      const path = cachedValidatedTranscriptLookup(
        cacheKey('pi', scratchScope, q.sessionId, sid, q.cwd ?? '', nativeDir ?? ''),
        null,
        () => foundWrap(findPiTranscriptBySessionId(sid, q.cwd, undefined, nativeDir, q.sessionId), v),
        { fresh: q.fresh, validate: isValidCachedPath },
      );
      return withWritableRoot(path, 'pi');
    }
    case 'antigravity': {
      // The conversation id is interpolated into the brain path; the helper
      // validates the charset (traversal / separators). Read it through the
      // per-session scratch overlay like every other host-derived root; the
      // untruncated transcript_full.jsonl wins over the compact log, and the
      // existence check keeps the null-when-absent contract every branch honors.
      const p = resolveAntigravityTranscriptPath(q.cliSessionId, {
        brainDir: join(antigravitySessionStateDir(q.sessionId, undefined, v), 'brain'), mapPath: v,
      });
      return withWritableRoot(p, 'antigravity');
    }
    default:
      return null;
  }
}

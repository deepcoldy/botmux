/**
 * Customization store — user overrides for botmux's BUILT-IN prompts and skills.
 *
 * botmux ships two kinds of built-in content the model sees every session:
 *   - **Prompt fragments** — the `<botmux_routing>` / `<identity>` / skill-catalog
 *     copy, all resolved through the i18n `t(key, …, locale)` layer.
 *   - **Built-in skills** — the SKILL.md bodies in `src/skills/definitions.ts`.
 *
 * This store lets the user OVERRIDE either without editing shipped source, and
 * SHARE the result. It is the single source of truth for:
 *   - per-locale prompt-key overrides (`t()` consults these first)
 *   - built-in skill body overrides + per-skill disables
 *   - a master on/off flag (disable everything without deleting it)
 *   - a snapshot history for non-destructive rollback / reset-to-factory
 *
 * DESIGN INVARIANTS
 *   1. **Byte-identical when empty.** With no overrides (or master off) every
 *      resolver here returns `undefined` / the shipped default, so the prompt
 *      and skills are byte-for-byte what they were before this feature. The
 *      resolution layer (i18n `t()`, injection-mode, installer) short-circuits
 *      on `undefined`. This is the first regression red line.
 *   2. **Non-destructive history.** Every mutation snapshots the *prior* state
 *      first, so rollback and "reset all to factory" can always be undone by
 *      rolling forward to a later snapshot — nothing is ever lost.
 *   3. **Live.** State is read fresh (short TTL cache) so a change takes effect
 *      on the next session with no daemon restart, matching whiteboard /
 *      skillInjection semantics.
 *
 * Storage layout under `{dataDir}/customizations/`:
 *   state.json                     — the current CustomizationState (overrides + flags)
 *   skills/<name>.md               — full SKILL.md body for an overridden built-in skill
 *   history/<snapshotId>/state.json + skills/*.md  — a full point-in-time copy
 *   history/index.json             — ordered snapshot metadata (newest first)
 *
 * The master enabled flag also mirrors into GlobalConfig (`customization.enabled`)
 * so it participates in the dashboard settings surface; this store owns the rest.
 *
 * SCOPES (services/customization-scope.ts): the layout above exists once per
 * scope — `customizations/` (feishu, what every scope-less caller gets, exactly
 * as before scopes existed) and `customizations-wecom/` (the native-gateway
 * channel). Every exported function takes the scope as an optional LAST
 * argument. The read cache, the file lock and the history are per store root,
 * so two scopes used alternately in one process (the Dashboard) never mix.
 *
 * READ-ONLY IN A NATIVE GATEWAY CORE: a native gateway's dedicated core (and
 * its workers) only ever reads a store — the one its gateway hands it, see
 * skills/effective-builtins.ts — so every mutation refuses there, and in the
 * CLI sessions of that core (core/native-gateway-session.ts).
 */
import {
  chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync,
  openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync,
  type Stats,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { type Locale, SUPPORTED_LOCALES } from '../i18n/types.js';
import { isNativeGatewayCoreProcess } from '../core/runtime-mode.js';
import { inNativeGatewaySession } from '../core/native-gateway-session.js';
import {
  type CustomizationScope,
  DEFAULT_CUSTOMIZATION_SCOPE,
  customizationStoreRoot,
  customizationScopeHasSkills,
  wecomCustomizationStoreDir,
} from './customization-scope.js';

export {
  type CustomizationScope,
  CUSTOMIZATION_SCOPES,
  DEFAULT_CUSTOMIZATION_SCOPE,
  isCustomizationScope,
  customizationStoreRoot,
  customizationScopeHasSkills,
  wecomCustomizationStoreDir,
} from './customization-scope.js';

// ─── Types ───────────────────────────────────────────────────────────────────

/** One overridden built-in skill: a replacement body, and/or a disable flag.
 *  `body === undefined` + `disabled` = keep shipped body but never inject it.
 *  `body` set = inject this instead of the shipped SKILL.md. */
export interface BuiltinSkillOverride {
  /** Full replacement SKILL.md (frontmatter + body). Omitted = use shipped body. */
  body?: string;
  /** When true the skill is not injected at all (catalog + files both skip it). */
  disabled?: boolean;
  /** ISO timestamp of the last edit to this entry (for history diffs / UI). */
  updatedAt?: string;
}

/** The full current customization state. Everything is optional so an empty
 *  object is the valid "no customization" baseline. */
export interface CustomizationState {
  schemaVersion: 1;
  /** Master switch. `false` = all overrides ignored (byte-identical baseline)
   *  but retained on disk. Missing is treated as enabled (see {@link customizationEnabled}). */
  enabled?: boolean;
  /** Prompt-key overrides, keyed by locale then i18n key. A value replaces the
   *  shipped `t(key)` string for that locale. */
  promptOverrides?: Partial<Record<Locale, Record<string, string>>>;
  /** Conditional prompt lines forced on/off by the i18n key that renders them
   *  (e.g. `ai.routing.no_visible_output_ok`). Absent = follow the shipped
   *  gating logic; present = force that boolean regardless. */
  conditionalLines?: Record<string, boolean>;
  /** Extra response-style contract appended to every turn as
   *  `<botmux_response_style>` for the locale it is set in. Absent or blank =
   *  nothing is injected, so the prompt stays byte-identical to the baseline.
   *  Unlike `promptOverrides` this has no shipped factory text: it is an
   *  additional block the operator opts into, not a replacement for one. */
  responseStyle?: Partial<Record<Locale, string>>;
  /** Built-in skill overrides keyed by skill name (e.g. `botmux-send`). */
  builtinSkills?: Record<string, BuiltinSkillOverride>;
  /** Last-modified ISO timestamp of the state as a whole. */
  updatedAt?: string;
}

/** Metadata for one point-in-time snapshot in the history log. */
export interface CustomizationSnapshot {
  id: string;
  /** ISO time the snapshot was taken (i.e. when the *prior* state was captured). */
  at: string;
  /** Short human label describing the mutation that triggered this snapshot,
   *  e.g. "set ai.routing.intro (zh)" / "reset all to factory" / "import bundle". */
  label: string;
  /** Coarse counts of the snapshotted state, for a quick history-list summary. */
  summary: { promptKeys: number; skills: number; enabled: boolean };
}

interface HistoryIndex {
  schemaVersion: 1;
  /** Newest-first. */
  snapshots: CustomizationSnapshot[];
}

// ─── Paths ───────────────────────────────────────────────────────────────────

const SCHEMA_VERSION = 1 as const;
/** Cap retained snapshots so an active editor can't grow history unbounded. */
export const MAX_SNAPSHOTS = 50;
/** Per-skill body cap — mirrors the spirit of role-resolver's MAX_ROLE_BYTES. */
export const MAX_SKILL_BODY_BYTES = 64 * 1024;
/** Per prompt-override value cap. Individual fragments are short; this is a
 *  generous ceiling that still stops a paste-bomb from bloating every prompt. */
export const MAX_PROMPT_OVERRIDE_BYTES = 16 * 1024;
/** Bounded file-read ceilings to prevent OOM or blocking on special files. */
const MAX_STATE_FILE_BYTES = 4 * 1024 * 1024;
const MAX_HISTORY_INDEX_BYTES = 1 * 1024 * 1024;
const MAX_SWAP_MARKER_BYTES = 64 * 1024;
/** Upper bound for the per-root short-TTL read cache. */
const MAX_READ_CACHE_ENTRIES = 64;
const SYMLINK_NOT_ALLOWED = 'symlink_not_allowed';
const DANGEROUS_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_SWAP_PHASES = new Set<string>(['prepared', 'moved', 'activated', 'committed']);

/** Root of `scope`'s store: the Feishu one under this process's data dir
 *  (exactly as before scopes existed), the WeCom one by its single resolution
 *  rule (customization-scope.ts wecomCustomizationStoreDir). */
export function customizationsRoot(scope: CustomizationScope = DEFAULT_CUSTOMIZATION_SCOPE): string {
  return scope === 'wecom' ? wecomCustomizationStoreDir() : customizationStoreRoot(config.session.dataDir, scope);
}
function statePath(root: string): string {
  return join(root, 'state.json');
}
function skillsDir(root: string): string {
  return join(root, 'skills');
}
function skillOverridePath(root: string, name: string): string {
  return join(skillsDir(root), `${safeSkillName(name)}.md`);
}
function historyDir(root: string): string {
  return join(root, 'history');
}
function historyIndexPath(root: string): string {
  return join(historyDir(root), 'index.json');
}
function snapshotDir(root: string, id: string): string {
  return join(historyDir(root), safeSnapshotId(id));
}

// ─── Validation & filesystem safety helpers ──────────────────────────────────

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function isSafeRecordKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && !DANGEROUS_RECORD_KEYS.has(key);
}

function isSafeSkillName(name: unknown): name is string {
  return typeof name === 'string'
    && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)
    && !DANGEROUS_RECORD_KEYS.has(name);
}

/** Built-in skill names are the fixed `botmux-*` set; this guards path building
 *  against traversal even though callers pass known names. */
function safeSkillName(name: string): string {
  if (!isSafeSkillName(name)) throw new Error('invalid_skill_name');
  return name;
}

function isSafeSnapshotId(id: unknown): id is string {
  return typeof id === 'string' && /^snap_[a-zA-Z0-9]{1,40}$/.test(id);
}

function safeSnapshotId(id: string): string {
  if (!isSafeSnapshotId(id)) throw new Error('invalid_snapshot_id');
  return id;
}

function isLocaleKey(v: string): v is Locale {
  return (SUPPORTED_LOCALES as readonly string[]).includes(v);
}

function pathExistsRaw(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
}

function isWithinDir(parentDir: string, childPath: string): boolean {
  const rel = relative(parentDir, childPath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Verify that `root` itself (when present) and every existing path segment
 *  inside `root` leading to `targetPath` (inclusive) is not a symlink, and that
 *  the canonicalized deepest existing directory stays within `realpath(root)`.
 *  Ancestor symlinks above `root` (e.g. macOS `/var -> /private/var`) remain allowed. */
function assertNoSymlinkInsideRoot(root: string, targetPath: string): void {
  const resolvedRoot = resolve(root);
  const resolvedTarget = resolve(targetPath);
  if (!isWithinDir(resolvedRoot, resolvedTarget)) {
    throw new Error(SYMLINK_NOT_ALLOWED);
  }
  let rootStat: Stats;
  try {
    rootStat = lstatSync(resolvedRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(SYMLINK_NOT_ALLOWED);
  }
  const realRoot = realpathSync(resolvedRoot);
  const rel = relative(resolvedRoot, resolvedTarget);
  if (!rel) return;

  const segments = rel.split(sep).filter((s) => s.length > 0 && s !== '.');
  let cur = realRoot;
  let deepestExistingDir = realRoot;
  for (let i = 0; i < segments.length; i++) {
    cur = join(cur, segments[i]);
    let st: Stats;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') break;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(SYMLINK_NOT_ALLOWED);
    }
    const isLast = i === segments.length - 1;
    if (!isLast) {
      if (!st.isDirectory()) throw new Error(SYMLINK_NOT_ALLOWED);
      deepestExistingDir = cur;
    } else if (st.isDirectory()) {
      deepestExistingDir = cur;
    }
  }
  const realDeepest = realpathSync(deepestExistingDir);
  if (!isWithinDir(realRoot, realDeepest)) {
    throw new Error(SYMLINK_NOT_ALLOWED);
  }
}

/** Ensure `dir` (inside `root`) exists as a non-symlink directory with owner-only
 *  POSIX permissions (0o700 on creation, tightening group/other bits on existing
 *  directories without loosening intentionally read-only owner modes like 0o500). */
function ensureDirSecure(root: string, dir: string): void {
  const resolvedRoot = resolve(root);
  const resolvedDir = resolve(dir);
  if (!isWithinDir(resolvedRoot, resolvedDir)) {
    throw new Error(SYMLINK_NOT_ALLOWED);
  }

  let rootStat: Stats | undefined;
  try {
    rootStat = lstatSync(resolvedRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  if (rootStat) {
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error(SYMLINK_NOT_ALLOWED);
    }
    if (process.platform !== 'win32' && (rootStat.mode & 0o077) !== 0) {
      chmodSync(resolvedRoot, rootStat.mode & 0o700);
    }
  } else {
    mkdirSync(resolvedRoot, { recursive: true, mode: 0o700 });
    const created = lstatSync(resolvedRoot);
    if (created.isSymbolicLink() || !created.isDirectory()) {
      throw new Error(SYMLINK_NOT_ALLOWED);
    }
    if (process.platform !== 'win32') {
      chmodSync(resolvedRoot, 0o700);
    }
  }

  if (resolvedDir === resolvedRoot) return;
  assertNoSymlinkInsideRoot(resolvedRoot, resolvedDir);
  const realRoot = realpathSync(resolvedRoot);
  const rel = relative(resolvedRoot, resolvedDir);
  const segments = rel.split(sep).filter((s) => s.length > 0 && s !== '.');
  let cur = realRoot;
  for (const seg of segments) {
    cur = join(cur, seg);
    let st: Stats | undefined;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(SYMLINK_NOT_ALLOWED);
      }
      if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
        chmodSync(cur, st.mode & 0o700);
      }
    } else {
      try {
        mkdirSync(cur, { mode: 0o700 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
      }
      const created = lstatSync(cur);
      if (created.isSymbolicLink() || !created.isDirectory()) {
        throw new Error(SYMLINK_NOT_ALLOWED);
      }
      if (process.platform !== 'win32') {
        chmodSync(cur, 0o700);
      }
    }
  }
}

function atomicWriteSecure(
  root: string,
  filePath: string,
  data: string,
  opts: { durable?: boolean } = {},
): void {
  ensureDirSecure(root, dirname(filePath));
  assertNoSymlinkInsideRoot(root, filePath);
  atomicWriteFileSync(filePath, data, {
    followTargetSymlink: false,
    mode: 0o600,
    durable: opts.durable,
    preRename: (target) => {
      try {
        if (lstatSync(target).isSymbolicLink()) throw new Error(SYMLINK_NOT_ALLOWED);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }
    },
  });
}

type SafeReadResult =
  | { status: 'ok'; content: string }
  | { status: 'missing' }
  | { status: 'invalid'; error: Error };

/** Read a regular file inside `root` without following symlinks and with a hard
 *  byte ceiling (blocks symlink leaks, FIFOs/device nodes, and OOM reads). */
function readRegularFileSafe(root: string, filePath: string, maxBytes: number): SafeReadResult {
  try {
    assertNoSymlinkInsideRoot(root, filePath);
  } catch (err) {
    return { status: 'invalid', error: err as Error };
  }
  const flags = constants.O_RDONLY
    | (process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW | constants.O_NONBLOCK));
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'invalid', error: err as Error };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { status: 'invalid', error: new Error('not_regular_file') };
    if (st.size > maxBytes) return { status: 'invalid', error: new Error('file_too_large') };
    const chunkSize = Math.min(Math.max(st.size, 4096), 64 * 1024);
    const buf = Buffer.allocUnsafe(chunkSize);
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return { status: 'invalid', error: new Error('file_too_large') };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { status: 'ok', content: Buffer.concat(chunks, total).toString('utf-8') };
  } catch (err) {
    return { status: 'invalid', error: err as Error };
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

/** Copy validated `.md` skill override files from `srcDir` to `dstDir` without
 *  following or propagating symlinks. Returns true if at least one file was copied. */
function copySkillsDirNoSymlinks(
  root: string,
  srcDir: string,
  dstDir: string,
  opts: { strict: boolean },
): boolean {
  assertNoSymlinkInsideRoot(root, srcDir);
  assertNoSymlinkInsideRoot(root, dstDir);
  const srcStat = lstatSync(srcDir);
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw new Error(SYMLINK_NOT_ALLOWED);
  }
  const entries = readdirSync(srcDir, { withFileTypes: true });
  let copied = 0;
  for (const entry of entries) {
    const srcFile = join(srcDir, entry.name);
    let st: Stats;
    try {
      st = lstatSync(srcFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw err;
    }
    if (entry.isSymbolicLink() || st.isSymbolicLink()) {
      if (opts.strict) throw new Error(SYMLINK_NOT_ALLOWED);
      continue;
    }
    if (!st.isFile()) continue;
    if (!entry.name.endsWith('.md')) continue;
    const skillName = entry.name.slice(0, -3);
    if (!isSafeSkillName(skillName)) continue;
    const read = readRegularFileSafe(root, srcFile, MAX_SKILL_BODY_BYTES);
    if (read.status !== 'ok') {
      if (opts.strict) throw read.status === 'invalid' ? read.error : new Error('skill_body_unreadable');
      continue;
    }
    atomicWriteSecure(root, join(dstDir, `${skillName}.md`), read.content);
    copied += 1;
  }
  return copied > 0;
}

// ─── State read/write ────────────────────────────────────────────────────────

const LOCK_TIMEOUT_MS = 5_000;
// Short TTL so dashboard/CLI writes are picked up by the next session without a
// restart, but hot prompt-build paths don't re-parse the file on every t() call.
const READ_CACHE_TTL_MS = 2_000;
/** Per canonical store root, bounded so dynamic roots cannot leak memory. */
const readCache = new Map<string, { at: number; state: CustomizationState }>();

function cacheKey(root: string): string {
  return resolve(root);
}

function deleteReadCache(root: string): void {
  readCache.delete(cacheKey(root));
}

function setReadCache(key: string, at: number, state: CustomizationState): void {
  readCache.delete(key);
  if (readCache.size >= MAX_READ_CACHE_ENTRIES) {
    for (const [k, entry] of readCache) {
      if (at - entry.at >= READ_CACHE_TTL_MS) readCache.delete(k);
    }
    while (readCache.size >= MAX_READ_CACHE_ENTRIES) {
      const oldest = readCache.keys().next().value;
      if (oldest === undefined) break;
      readCache.delete(oldest);
    }
  }
  readCache.set(key, { at, state: structuredClone(state) });
}

function ensureRoot(root: string): void {
  ensureDirSecure(root, root);
}

function emptyState(): CustomizationState {
  return { schemaVersion: SCHEMA_VERSION };
}

/** Coerce arbitrary parsed JSON into a valid CustomizationState, dropping
 *  anything malformed (same defensive spirit as global-config's readX). */
function coerceState(raw: unknown): CustomizationState {
  if (!isPlainObject(raw)) return emptyState();
  const r = raw;
  const out: CustomizationState = { schemaVersion: SCHEMA_VERSION };
  if (typeof r.enabled === 'boolean') out.enabled = r.enabled;
  if (typeof r.updatedAt === 'string') out.updatedAt = r.updatedAt;

  if (isPlainObject(r.promptOverrides)) {
    const po: Partial<Record<Locale, Record<string, string>>> = {};
    for (const [loc, map] of Object.entries(r.promptOverrides)) {
      if (!isLocaleKey(loc) || !isPlainObject(map)) continue;
      const clean: Record<string, string> = {};
      for (const [k, v] of Object.entries(map)) {
        if (typeof v === 'string' && isSafeRecordKey(k)) clean[k] = v;
      }
      if (Object.keys(clean).length) po[loc] = clean;
    }
    if (Object.keys(po).length) out.promptOverrides = po;
  }

  if (isPlainObject(r.conditionalLines)) {
    const cl: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(r.conditionalLines)) {
      if (typeof v === 'boolean' && isSafeRecordKey(k)) cl[k] = v;
    }
    if (Object.keys(cl).length) out.conditionalLines = cl;
  }

  if (isPlainObject(r.responseStyle)) {
    const rs: Partial<Record<Locale, string>> = {};
    for (const [loc, v] of Object.entries(r.responseStyle)) {
      // Blank is the same as absent: it must not inject an empty envelope.
      if (isLocaleKey(loc) && typeof v === 'string' && v.trim()) rs[loc] = v;
    }
    if (Object.keys(rs).length) out.responseStyle = rs;
  }

  if (isPlainObject(r.builtinSkills)) {
    const bs: Record<string, BuiltinSkillOverride> = {};
    for (const [name, ov] of Object.entries(r.builtinSkills)) {
      if (!isSafeSkillName(name) || !isPlainObject(ov)) continue;
      const entry: BuiltinSkillOverride = {};
      if (typeof ov.body === 'string') entry.body = ov.body;
      if (ov.disabled === true) entry.disabled = true;
      if (typeof ov.updatedAt === 'string') entry.updatedAt = ov.updatedAt;
      // Skip no-op entries (neither a body nor a disable) so an empty override
      // never counts as "modified".
      if (entry.body !== undefined || entry.disabled) bs[name] = entry;
    }
    if (Object.keys(bs).length) out.builtinSkills = bs;
  }

  return out;
}

/** Read the current state of `scope` (short-TTL cached). Never throws — a
 *  missing or corrupt file yields the empty baseline. */
export function readCustomizationState(scope: CustomizationScope = DEFAULT_CUSTOMIZATION_SCOPE): CustomizationState {
  return readCustomizationStateAt(customizationsRoot(scope));
}

/**
 * Read the state of the store rooted at `root` (an absolute store directory,
 * e.g. the one a native gateway hands its core). Same cache, same never-throw
 * contract as {@link readCustomizationState}. There is no write counterpart:
 * a store addressed by an explicit root is only ever read.
 */
export function readCustomizationStateAt(root: string): CustomizationState {
  const key = cacheKey(root);
  const now = Date.now();
  const cached = readCache.get(key);
  if (cached && now - cached.at < READ_CACHE_TTL_MS) return structuredClone(cached.state);
  let state = emptyState();
  const read = readRegularFileSafe(root, statePath(root), MAX_STATE_FILE_BYTES);
  if (read.status === 'ok') {
    try { state = coerceState(JSON.parse(read.content)); }
    catch { state = emptyState(); }
  }
  setReadCache(key, now, state);
  return structuredClone(state);
}

/** Drop every cached read (all scopes / roots). */
export function invalidateCustomizationCache(): void {
  readCache.clear();
}

function writeStateUnlocked(root: string, state: CustomizationState, commitToken?: string): void {
  ensureRoot(root);
  // `__rollbackTx` is a WAL correlation token read only by swap recovery; all
  // normal reads go through coerceState, which drops unknown fields.
  const next: Record<string, unknown> = {
    ...state,
    schemaVersion: SCHEMA_VERSION,
    updatedAt: nowIso(),
    ...(commitToken ? { __rollbackTx: commitToken } : {}),
  };
  atomicWriteSecure(root, statePath(root), JSON.stringify(next, null, 2) + '\n', { durable: true });
  deleteReadCache(root);
}

/** Read the raw rollback correlation token from state.json without coercion.
 *  Distinguishes a successfully-read state with no token (uncommitted) from an
 *  unreadable/unparseable state (caller must fail closed). */
function readRawRollbackToken(root: string): { status: 'ok'; token?: string } | { status: 'unreadable' } {
  const fp = statePath(root);
  try {
    assertNoSymlinkInsideRoot(root, fp);
  } catch {
    return { status: 'unreadable' };
  }
  const openFlags = constants.O_RDONLY
    | (process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW | constants.O_NONBLOCK));
  let pinnedStat: Stats;
  let fd: number | undefined;
  try {
    fd = openSync(fp, openFlags);
    pinnedStat = fstatSync(fd);
  } catch (err) {
    // ENOENT is the natural state before the first commit (a rollback can be
    // interrupted before state.json is created): treat it as "no token". Other
    // read failures (EIO/EACCES/ELOOP) are ambiguous and must fail closed.
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'ok', token: undefined };
    return { status: 'unreadable' };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
  if (!pinnedStat.isFile() || pinnedStat.size > MAX_STATE_FILE_BYTES) {
    return { status: 'unreadable' };
  }
  let raw: string;
  try {
    raw = readFileSync(fp, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'ok', token: undefined };
    return { status: 'unreadable' };
  }
  try {
    const afterStat = lstatSync(fp);
    if (
      afterStat.isSymbolicLink()
      || !afterStat.isFile()
      || afterStat.dev !== pinnedStat.dev
      || afterStat.ino !== pinnedStat.ino
      || Buffer.byteLength(raw, 'utf-8') > MAX_STATE_FILE_BYTES
    ) {
      return { status: 'unreadable' };
    }
  } catch {
    return { status: 'unreadable' };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    // A valid JSON value that is not a CustomizationState object (null, array,
    // string, number) is corruption: it must fail closed, not read as "no token".
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { status: 'unreadable' };
    }
    const state = parsed as Record<string, unknown>;
    // The property being absent is the legitimate uncommitted state. A present
    // but malformed token (null/number/bool/array/object/empty string) is
    // corruption and must fail closed rather than be read as "no token".
    if (!Object.prototype.hasOwnProperty.call(state, '__rollbackTx')) {
      return { status: 'ok', token: undefined };
    }
    const token = state.__rollbackTx;
    if (typeof token !== 'string' || token.length === 0) return { status: 'unreadable' };
    return { status: 'ok', token };
  } catch {
    return { status: 'unreadable' };
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

/** Thrown by every mutation inside a native gateway's dedicated core. */
export const CUSTOMIZATION_STORE_READ_ONLY = 'customization_store_read_only';
/** Thrown by skill mutations on a scope without built-in skills. */
export const CUSTOMIZATION_SCOPE_HAS_NO_SKILLS = 'skills_not_supported_in_scope';

function assertWritable(): void {
  // The core and its workers carry the native mark; its CLI sessions do not,
  // but they see the core's marked store (core/native-gateway-session.ts).
  if (isNativeGatewayCoreProcess() || inNativeGatewaySession()) throw new Error(CUSTOMIZATION_STORE_READ_ONLY);
}

function assertSkillsScope(scope: CustomizationScope): void {
  if (!customizationScopeHasSkills(scope)) throw new Error(CUSTOMIZATION_SCOPE_HAS_NO_SKILLS);
}

function withStateLock<T>(root: string, fn: () => T): T {
  assertWritable();
  ensureRoot(root);
  assertNoSymlinkInsideRoot(root, statePath(root));
  assertNoSymlinkInsideRoot(root, `${statePath(root)}.lock`);
  return withFileLockSync(statePath(root), () => {
    // Recover a body swap interrupted between the two renames (live dir moved
    // to skills.pre-rollback but the replacement never landed). Without this,
    // a later rollback would delete the backup that holds the only live bodies.
    recoverInterruptedSkillsSwap(root);
    return fn();
  }, { maxWaitMs: LOCK_TIMEOUT_MS });
}

/** Name of the directory the rollback swap moves the live `skills/` aside to. */
const SKILLS_BACKUP_DIRNAME = 'skills.pre-rollback';
/** Persistent rollback transaction record. Its `tx` is also embedded in
 *  state.json atomically at commit, so recovery can tell a committed rollback
 *  from an interrupted one even if the marker record lagged. */
const SKILLS_SWAP_MARKER = 'skills-swap.json';
/** Swap phases. `prepared` = marker written before any rename; `moved` = the
 *  complete live dir was atomically renamed to backup; `activated` = the
 *  staged target was renamed into live. Phase updates are best-effort and may
 *  lag, so recovery always cross-checks the actual directories. */
type SkillsSwapPhase = 'prepared' | 'moved' | 'activated' | 'committed';
interface SkillsSwapMarker {
  tx: string;
  targetId: string;
  undoId?: string;
  hadLive: boolean;
  phase?: SkillsSwapPhase;
}
function skillsBackupDir(root: string): string {
  return join(root, SKILLS_BACKUP_DIRNAME);
}
function skillsSwapMarkerPath(root: string): string {
  return join(root, SKILLS_SWAP_MARKER);
}
function writeSkillsSwapMarker(root: string, marker: SkillsSwapMarker): void {
  atomicWriteSecure(root, skillsSwapMarkerPath(root), JSON.stringify(marker) + '\n', { durable: true });
}
function updateSkillsSwapPhase(root: string, marker: SkillsSwapMarker, phase: SkillsSwapPhase): void {
  try {
    writeSkillsSwapMarker(root, { ...marker, phase });
  } catch {
    // A stale earlier phase is conservative; directory presence is authoritative.
  }
}
function readSkillsSwapMarker(root: string): SkillsSwapMarker | undefined {
  const read = readRegularFileSafe(root, skillsSwapMarkerPath(root), MAX_SWAP_MARKER_BYTES);
  if (read.status !== 'ok') return undefined;
  try {
    const parsed: unknown = JSON.parse(read.content);
    if (!isPlainObject(parsed)) return undefined;
    if (typeof parsed.tx !== 'string' || parsed.tx.length === 0 || parsed.tx.length > 128) return undefined;
    if (typeof parsed.targetId !== 'string' || !isSafeSnapshotId(parsed.targetId)) return undefined;
    if (parsed.undoId !== undefined && !isSafeSnapshotId(parsed.undoId)) return undefined;
    if (typeof parsed.hadLive !== 'boolean') return undefined;
    if (parsed.phase !== undefined && (typeof parsed.phase !== 'string' || !VALID_SWAP_PHASES.has(parsed.phase))) {
      return undefined;
    }
    return {
      tx: parsed.tx,
      targetId: parsed.targetId,
      undoId: parsed.undoId as string | undefined,
      hadLive: parsed.hadLive,
      phase: parsed.phase as SkillsSwapPhase | undefined,
    };
  } catch {
    return undefined;
  }
}
function clearSkillsSwapMarker(root: string): void {
  try { rmSync(skillsSwapMarkerPath(root), { force: true }); } catch { /* best-effort */ }
}
/** Remove the marker as a required resolution step. Unlike best-effort cleanup,
 *  a failure propagates so the caller does not proceed to write while a stale
 *  marker could be re-resolved and clobber the new state on the next mutation. */
function removeSkillsSwapMarkerRequired(root: string): void {
  rmSync(skillsSwapMarkerPath(root), { force: true });
}

/** Resolve an uncommitted swap from the authoritative on-disk directories.
 *
 *  The backup is created by an atomic rename of the ENTIRE live directory, so
 *  when it exists it is the complete previous body set and must be restored.
 *  When there is no backup but a live directory exists, the move never
 *  completed (or an in-process restore already put the complete old dir back);
 *  we must NOT delete that live or overwrite it with the best-effort, possibly
 *  partial undo snapshot. Returns a short action label for diagnostics. Throws
 *  only when a previously-present live is gone together with its backup, an
 *  unrecoverable loss that requires fail-closed preservation. */
function resolveUncommittedSwap(root: string, marker: SkillsSwapMarker): string {
  const skills = skillsDir(root);
  const backup = skillsBackupDir(root);
  assertNoSymlinkInsideRoot(root, skills);
  assertNoSymlinkInsideRoot(root, backup);
  const liveExists = existsSync(skills);
  const backupExists = existsSync(backup);

  // hadLive=false first: there was no previous live dir, so any live present at
  // recovery can only be the uncommitted activated target and must be removed.
  if (!marker.hadLive) {
    if (backupExists) {
      // Defensive: a backup should not exist without a prior live, but it is
      // the authoritative complete copy if it does.
      if (liveExists) rmSync(skills, { recursive: true, force: true });
      renameSync(backup, skills);
      return 'restored-backup';
    }
    if (liveExists) rmSync(skills, { recursive: true, force: true });
    return 'removed-activated-live';
  }

  if (backupExists) {
    if (liveExists) rmSync(skills, { recursive: true, force: true });
    renameSync(backup, skills);
    return 'restored-backup';
  }
  if (liveExists) {
    // hadLive=true, no backup: the move did not complete (or an in-process
    // restore already put the complete old dir back). The live is the intact
    // previous content; never overwrite it with the partial best-effort undo.
    return 'kept-intact-live';
  }
  // had live but neither live nor backup remains: cannot recover reliably
  // (the captured undo copy is best-effort and may be incomplete). Fail closed.
  throw new Error('skills_restore_source_missing');
}

/** Reconcile a body swap left by an interrupted/failed rollback. Runs under the
 *  state lock at the start of every mutation. The token correlation between the
 *  marker and atomically-written state.json decides whether the rollback
 *  committed. When the record is unreadable or the commit cannot be determined,
 *  fail closed: preserve backup/undo/marker and throw rather than deleting the
 *  last body copy or restoring stale bodies over committed state. */
function recoverInterruptedSkillsSwap(root: string): void {
  const markerPath = skillsSwapMarkerPath(root);
  const backup = skillsBackupDir(root);

  if (!pathExistsRaw(markerPath)) {
    // No transaction marker: a backup can only be a stale leftover from a
    // committed rollback whose cleanup failed (marker cleared after commit).
    // It must be removed BEFORE any new transaction publishes a marker, or a
    // later interrupted rollback could mistake this unrelated backup for its
    // own old bodies. Removal is strict: a failure aborts the mutation rather
    // than proceeding into an ambiguous state.
    if (pathExistsRaw(backup)) {
      assertNoSymlinkInsideRoot(root, backup);
      rmSync(backup, { recursive: true, force: true });
      deleteReadCache(root);
    }
    return;
  }

  const marker = readSkillsSwapMarker(root);
  if (!marker) throw new Error('skills_swap_marker_unreadable');

  const tokenRead = readRawRollbackToken(root);
  if (tokenRead.status === 'unreadable') {
    // We cannot tell whether the state commit landed. Fail closed and preserve
    // marker/backup/undo rather than restoring stale bodies or deleting data.
    throw new Error('skills_swap_state_unreadable');
  }

  if (tokenRead.token === marker.tx) {
    // State commit landed; activation precedes the state write, so live bodies
    // are already the target. The backup is the stale old copy. It MUST be
    // removed before the marker is cleared: otherwise a later transaction could
    // mistake this unrelated backup for its own old bodies. A removal failure
    // aborts before clearing the marker so the pair stays linked and is retried.
    assertNoSymlinkInsideRoot(root, backup);
    rmSync(backup, { recursive: true, force: true });
    removeSkillsSwapMarkerRequired(root);
    deleteReadCache(root);
    return;
  }

  // State was successfully read but never committed this transaction: resolve
  // the bodies from the authoritative directories (never overwrite an intact
  // live with a partial undo), then remove the marker. Marker removal is strict:
  // if it fails the mutation must not proceed, or the next lock entry would
  // re-resolve and overwrite whatever this mutation writes.
  resolveUncommittedSwap(root, marker);
  removeSkillsSwapMarkerRequired(root);
  deleteReadCache(root);
}

// ─── Master enabled flag ─────────────────────────────────────────────────────

/** Whether customizations are active. Missing flag = enabled (opt-out master
 *  switch); an explicit `false` disables everything. The resolution layer also
 *  consults this so a single check short-circuits all override lookups. */
export function customizationEnabled(scope: CustomizationScope = DEFAULT_CUSTOMIZATION_SCOPE): boolean {
  return readCustomizationState(scope).enabled !== false;
}

// ─── Snapshot / history ──────────────────────────────────────────────────────

function readHistoryIndex(root: string): HistoryIndex {
  const read = readRegularFileSafe(root, historyIndexPath(root), MAX_HISTORY_INDEX_BYTES);
  if (read.status !== 'ok') return { schemaVersion: SCHEMA_VERSION, snapshots: [] };
  try {
    const parsed: unknown = JSON.parse(read.content);
    if (!isPlainObject(parsed) || !Array.isArray(parsed.snapshots)) {
      return { schemaVersion: SCHEMA_VERSION, snapshots: [] };
    }
    const snapshots: CustomizationSnapshot[] = [];
    for (const item of parsed.snapshots) {
      if (!isPlainObject(item)) continue;
      if (!isSafeSnapshotId(item.id)) continue;
      if (typeof item.at !== 'string' || typeof item.label !== 'string') continue;
      const sum = isPlainObject(item.summary) ? item.summary : undefined;
      const promptKeys = typeof sum?.promptKeys === 'number' && Number.isFinite(sum.promptKeys) ? sum.promptKeys : 0;
      const skills = typeof sum?.skills === 'number' && Number.isFinite(sum.skills) ? sum.skills : 0;
      const enabled = typeof sum?.enabled === 'boolean' ? sum.enabled : true;
      snapshots.push({
        id: item.id,
        at: item.at,
        label: item.label,
        summary: { promptKeys, skills, enabled },
      });
    }
    return { schemaVersion: SCHEMA_VERSION, snapshots };
  } catch {
    return { schemaVersion: SCHEMA_VERSION, snapshots: [] };
  }
}

function writeHistoryIndex(root: string, index: HistoryIndex): void {
  atomicWriteSecure(root, historyIndexPath(root), JSON.stringify(index, null, 2) + '\n');
}

function summarize(state: CustomizationState): CustomizationSnapshot['summary'] {
  const promptKeys = Object.values(state.promptOverrides ?? {})
    .reduce((n, m) => n + Object.keys(m ?? {}).length, 0)
    + Object.keys(state.conditionalLines ?? {}).length;
  const skills = Object.keys(state.builtinSkills ?? {}).length;
  return { promptKeys, skills, enabled: state.enabled !== false };
}

/** Enforce the snapshot cap against an in-memory index and commit it. The
 *  trimmed index is written FIRST; only after that succeeds are the dropped
 *  directories removed. A failed index write therefore leaves every indexed
 *  snapshot's directory intact (no dangling entries), and a failed directory
 *  removal leaves an unlisted orphan rather than a broken index entry. */
function commitHistoryIndexUnlocked(root: string, index: HistoryIndex): void {
  const dropped: CustomizationSnapshot[] = [];
  while (index.snapshots.length > MAX_SNAPSHOTS) {
    const droppedSnap = index.snapshots.pop();
    if (droppedSnap) dropped.push(droppedSnap);
  }
  writeHistoryIndex(root, index);
  for (const snap of dropped) {
    try { rmSync(snapshotDir(root, snap.id), { recursive: true, force: true }); } catch { /* unlisted orphan */ }
  }
}

/** Create a snapshot's directory + files for the CURRENT on-disk state but do
 *  NOT add it to the index. The rollback path captures its undo point this way
 *  and commits the index only once (add undo + prune target together) after
 *  the new state has committed, so a failed rollback leaves no index
 *  compensation to undo. Best-effort body copy. */
function captureSnapshotUnlocked(root: string, label: string): CustomizationSnapshot {
  const current = existsSync(statePath(root)) ? readStateFromDisk(root) : emptyState();
  const id = `snap_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const dir = snapshotDir(root, id);
  ensureDirSecure(root, dir);
  atomicWriteSecure(root, join(dir, 'state.json'), JSON.stringify(current, null, 2) + '\n');
  // Copy the skill override bodies so a rollback restores exact SKILL.md text,
  // not just the state.json pointers. Symlinks are never followed or copied.
  if (pathExistsRaw(skillsDir(root))) {
    try {
      copySkillsDirNoSymlinks(root, skillsDir(root), join(dir, 'skills'), { strict: false });
    } catch { /* best-effort */ }
  }
  return { id, at: nowIso(), label: label.slice(0, 200), summary: summarize(current) };
}

/** Capture the current state as a new indexed snapshot and enforce the cap.
 *  Must be called *before* a mutation writes the new state, so the snapshot
 *  preserves the prior point-in-time. Best-effort: a snapshot failure never
 *  blocks the mutation itself (caller ignores throw). */
function snapshotCurrentUnlocked(root: string, label: string): CustomizationSnapshot {
  const snap = captureSnapshotUnlocked(root, label);
  const index = readHistoryIndex(root);
  index.snapshots.unshift(snap);
  commitHistoryIndexUnlocked(root, index);
  return snap;
}

/** Best-effort removal of a snapshot directory that was captured but never
 *  committed to the index (a failed rollback's undo point). Never touches the
 *  index. */
function discardUnindexedSnapshot(root: string, id: string | undefined): void {
  if (!id) return;
  try { rmSync(snapshotDir(root, id), { recursive: true, force: true }); } catch { /* orphan is harmless */ }
}

/** Release a failed swap after the previous bodies have been restored. The
 *  marker must be removed BEFORE the undo directory is discarded: if marker
 *  deletion fails we keep the marker and the undo so the next lock entry can
 *  recover from the undo snapshot instead of failing permanently. Returns
 *  whether the recovery record was fully released. */
function releaseRestoredFailedSwap(root: string, undoId: string | undefined, staged: string): boolean {
  let markerCleared = false;
  try {
    removeSkillsSwapMarkerRequired(root);
    markerCleared = true;
  } catch {
    markerCleared = false;
  }
  if (!markerCleared) return false;
  discardUnindexedSnapshot(root, undoId);
  try { rmSync(staged, { recursive: true, force: true }); } catch { /* ignore */ }
  return true;
}

/** Uncached direct disk read — used inside locked sections where the TTL cache
 *  could be stale relative to a sibling process's just-committed write. */
function readStateFromDisk(root: string): CustomizationState {
  const read = readRegularFileSafe(root, statePath(root), MAX_STATE_FILE_BYTES);
  if (read.status !== 'ok') return emptyState();
  try { return coerceState(JSON.parse(read.content)); }
  catch { return emptyState(); }
}

export function listSnapshots(scope: CustomizationScope = DEFAULT_CUSTOMIZATION_SCOPE): CustomizationSnapshot[] {
  return readHistoryIndex(customizationsRoot(scope)).snapshots;
}

/** Read the full state stored in a snapshot (for diff preview before rollback). */
export function readSnapshotState(id: string, scope: CustomizationScope = DEFAULT_CUSTOMIZATION_SCOPE): CustomizationState | undefined {
  const root = customizationsRoot(scope);
  const fp = join(snapshotDir(root, id), 'state.json');
  const read = readRegularFileSafe(root, fp, MAX_STATE_FILE_BYTES);
  if (read.status !== 'ok') return undefined;
  try { return coerceState(JSON.parse(read.content)); }
  catch { return undefined; }
}

/** Read a skill body as it existed in a snapshot (mirrors {@link readSkillOverrideBody}). */
export function readSnapshotSkillBody(id: string, name: string, scope: CustomizationScope = DEFAULT_CUSTOMIZATION_SCOPE): string | undefined {
  const root = customizationsRoot(scope);
  const fp = join(snapshotDir(root, id), 'skills', `${safeSkillName(name)}.md`);
  const read = readRegularFileSafe(root, fp, MAX_SKILL_BODY_BYTES);
  return read.status === 'ok' ? read.content : undefined;
}

// ─── Skill override bodies (stored as .md files, referenced by state) ─────────

/** Read the override SKILL.md body for a built-in skill, or undefined if none.
 *  Reads the .md file when the state entry has a body; the state's `body` field
 *  is a presence marker, the file is the source of truth for large text. */
export function readSkillOverrideBody(name: string, scope: CustomizationScope = DEFAULT_CUSTOMIZATION_SCOPE): string | undefined {
  return readSkillOverrideBodyAt(customizationsRoot(scope), name);
}

/** {@link readSkillOverrideBody} for the store rooted at `root` (read-only, like {@link readCustomizationStateAt}). */
export function readSkillOverrideBodyAt(root: string, name: string): string | undefined {
  const fp = skillOverridePath(root, name);
  const read = readRegularFileSafe(root, fp, MAX_SKILL_BODY_BYTES);
  return read.status === 'ok' ? read.content : undefined;
}

// ─── Mutations (each snapshots the prior state first) ─────────────────────────

/** Set (or clear) the master enabled flag. */
export function setCustomizationEnabled(enabled: boolean, scope: CustomizationScope = DEFAULT_CUSTOMIZATION_SCOPE): CustomizationState {
  const root = customizationsRoot(scope);
  return withStateLock(root, () => {
    try { snapshotCurrentUnlocked(root, enabled ? 'enable customization' : 'disable customization'); } catch { /* best-effort */ }
    const state = readStateFromDisk(root);
    state.enabled = enabled;
    writeStateUnlocked(root, state);
    return state;
  });
}

/** Override (value set) or clear (value === null) a single prompt key for a locale. */
export function setPromptOverride(
  locale: Locale,
  key: string,
  value: string | null,
  scope: CustomizationScope = DEFAULT_CUSTOMIZATION_SCOPE,
): CustomizationState {
  if (!isLocaleKey(locale)) throw new Error('invalid_locale');
  if (!isSafeRecordKey(key)) throw new Error('invalid_key');
  if (value !== null && Buffer.byteLength(value, 'utf-8') > MAX_PROMPT_OVERRIDE_BYTES) {
    throw new Error('prompt_override_too_large');
  }
  const root = customizationsRoot(scope);
  return withStateLock(root, () => {
    try { snapshotCurrentUnlocked(root, `${value === null ? 'reset' : 'set'} ${key} (${locale})`); } catch { /* best-effort */ }
    const state = readStateFromDisk(root);
    const po = state.promptOverrides ?? {};
    const map = { ...(po[locale] ?? {}) };
    if (value === null) delete map[key];
    else map[key] = value;
    if (Object.keys(map).length) po[locale] = map;
    else delete po[locale];
    if (Object.keys(po).length) state.promptOverrides = po;
    else delete state.promptOverrides;
    writeStateUnlocked(root, state);
    return state;
  });
}

/** Force a conditional prompt line on/off, or clear the override (follow shipped gating). */
export function setConditionalLine(
  key: string,
  value: boolean | null,
  scope: CustomizationScope = DEFAULT_CUSTOMIZATION_SCOPE,
): CustomizationState {
  if (!isSafeRecordKey(key)) throw new Error('invalid_key');
  const root = customizationsRoot(scope);
  return withStateLock(root, () => {
    try { snapshotCurrentUnlocked(root, `${value === null ? 'reset' : 'set'} condition ${key}`); } catch { /* best-effort */ }
    const state = readStateFromDisk(root);
    const cl = { ...(state.conditionalLines ?? {}) };
    if (value === null) delete cl[key];
    else cl[key] = value;
    if (Object.keys(cl).length) state.conditionalLines = cl;
    else delete state.conditionalLines;
    writeStateUnlocked(root, state);
    return state;
  });
}

/** Set (value set) or clear (value === null) the extra response-style contract
 *  for a locale. A blank value clears it — an empty envelope must never render. */
export function setResponseStyle(
  locale: Locale,
  value: string | null,
  scope: CustomizationScope = DEFAULT_CUSTOMIZATION_SCOPE,
): CustomizationState {
  if (!isLocaleKey(locale)) throw new Error('invalid_locale');
  if (value !== null && Buffer.byteLength(value, 'utf-8') > MAX_PROMPT_OVERRIDE_BYTES) {
    throw new Error('prompt_override_too_large');
  }
  const root = customizationsRoot(scope);
  return withStateLock(root, () => {
    try { snapshotCurrentUnlocked(root, `${value === null ? 'reset' : 'set'} response style (${locale})`); } catch { /* best-effort */ }
    const state = readStateFromDisk(root);
    const rs = { ...(state.responseStyle ?? {}) };
    if (value === null || !value.trim()) delete rs[locale];
    else rs[locale] = value;
    if (Object.keys(rs).length) state.responseStyle = rs;
    else delete state.responseStyle;
    writeStateUnlocked(root, state);
    return state;
  });
}

/** Set (body != null) or clear (body === null) the override body for a built-in skill.
 *  Clearing removes the body but leaves any `disabled` flag intact. */
export function setSkillOverrideBody(
  name: string,
  body: string | null,
  scope: CustomizationScope = DEFAULT_CUSTOMIZATION_SCOPE,
): CustomizationState {
  const clean = safeSkillName(name);
  if (body !== null && Buffer.byteLength(body, 'utf-8') > MAX_SKILL_BODY_BYTES) {
    throw new Error('skill_body_too_large');
  }
  assertSkillsScope(scope);
  const root = customizationsRoot(scope);
  return withStateLock(root, () => {
    const targetFile = skillOverridePath(root, clean);
    assertNoSymlinkInsideRoot(root, skillsDir(root));
    assertNoSymlinkInsideRoot(root, targetFile);
    try { snapshotCurrentUnlocked(root, `${body === null ? 'reset body' : 'override body'} ${clean}`); } catch { /* best-effort */ }
    const state = readStateFromDisk(root);
    const bs = { ...(state.builtinSkills ?? {}) };
    const entry: BuiltinSkillOverride = { ...(bs[clean] ?? {}) };
    if (body === null) {
      delete entry.body;
      if (entry.body !== undefined || entry.disabled) bs[clean] = entry;
      else delete bs[clean];
      if (Object.keys(bs).length) state.builtinSkills = bs;
      else delete state.builtinSkills;
      // Commit state.json before unlinking the old .md so a state write failure
      // never leaves state.json pointing at a deleted file.
      writeStateUnlocked(root, state);
      try {
        assertNoSymlinkInsideRoot(root, targetFile);
        rmSync(targetFile, { force: true });
      } catch { /* best-effort after state commit */ }
      return state;
    }

    const prevRead = readRegularFileSafe(root, targetFile, MAX_SKILL_BODY_BYTES);
    const hadPrev = prevRead.status === 'ok';
    const prevBody = hadPrev ? prevRead.content : undefined;
    entry.body = body;
    entry.updatedAt = nowIso();
    atomicWriteSecure(root, targetFile, body);
    if (entry.body !== undefined || entry.disabled) bs[clean] = entry;
    else delete bs[clean];
    if (Object.keys(bs).length) state.builtinSkills = bs;
    else delete state.builtinSkills;
    try {
      writeStateUnlocked(root, state);
    } catch (err) {
      // Restore the previous .md file (or remove the newly created one) so disk
      // and state.json never diverge on a failed state commit.
      try {
        if (hadPrev && prevBody !== undefined) atomicWriteSecure(root, targetFile, prevBody);
        else rmSync(targetFile, { force: true });
      } catch { /* best-effort rollback */ }
      throw err;
    }
    return state;
  });
}

/** Enable/disable injection of a built-in skill (independent of any body override). */
export function setSkillDisabled(
  name: string,
  disabled: boolean,
  scope: CustomizationScope = DEFAULT_CUSTOMIZATION_SCOPE,
): CustomizationState {
  const clean = safeSkillName(name);
  assertSkillsScope(scope);
  const root = customizationsRoot(scope);
  return withStateLock(root, () => {
    try { snapshotCurrentUnlocked(root, `${disabled ? 'disable' : 'enable'} skill ${clean}`); } catch { /* best-effort */ }
    const state = readStateFromDisk(root);
    const bs = { ...(state.builtinSkills ?? {}) };
    const entry: BuiltinSkillOverride = { ...(bs[clean] ?? {}) };
    if (disabled) entry.disabled = true;
    else delete entry.disabled;
    entry.updatedAt = nowIso();
    if (entry.body !== undefined || entry.disabled) bs[clean] = entry;
    else delete bs[clean];
    if (Object.keys(bs).length) state.builtinSkills = bs;
    else delete state.builtinSkills;
    writeStateUnlocked(root, state);
    return state;
  });
}

interface CommitSkillsSwapParams {
  root: string;
  stagedDir: string;
  hasBodies: boolean;
  nextState: CustomizationState;
  txPrefix: string;
  targetId: string;
  undoId?: string;
  onCommitted?: () => void;
}

/** Two-phase WAL-protected directory swap shared by rollback, reset-to-factory,
 *  and bulk replaceState. Never deletes live `skills/` in place before the new
 *  state commits: renames live aside to `skills.pre-rollback`, activates staged
 *  (when present), and commits `state.json` durably with a correlation token. */
function commitSkillsSwapUnlocked(params: CommitSkillsSwapParams): void {
  const { root, stagedDir, hasBodies, nextState, txPrefix, targetId, undoId, onCommitted } = params;
  const liveDir = skillsDir(root);
  const backup = skillsBackupDir(root);

  assertNoSymlinkInsideRoot(root, liveDir);
  assertNoSymlinkInsideRoot(root, backup);
  assertNoSymlinkInsideRoot(root, stagedDir);
  assertNoSymlinkInsideRoot(root, statePath(root));
  assertNoSymlinkInsideRoot(root, skillsSwapMarkerPath(root));

  // Persist the transaction record before moving anything. Its `tx` is also
  // embedded in state.json at commit, so recovery can authoritatively tell
  // whether the state commit landed even across a crash.
  const tx = `${txPrefix}_${randomUUID().replace(/-/g, '')}`;
  const hadLive = existsSync(liveDir);
  const marker: SkillsSwapMarker = { tx, targetId, undoId, hadLive, phase: 'prepared' };
  writeSkillsSwapMarker(root, marker);

  // Swap via two renames. Moving the live directory aside first means a
  // failed activation can rename it back instead of leaving bodies deleted.
  let movedCurrent = false;
  try {
    rmSync(backup, { recursive: true, force: true });
    if (existsSync(liveDir)) {
      renameSync(liveDir, backup);
      movedCurrent = true;
      updateSkillsSwapPhase(root, marker, 'moved');
    }
    if (hasBodies) {
      renameSync(stagedDir, liveDir);
      updateSkillsSwapPhase(root, marker, 'activated');
    }
  } catch (err) {
    // Restore the previous bodies. Only when that is confirmed may we drop
    // the unindexed undo directory and the marker; otherwise leave both so
    // the next locked mutation recovers the backup and the bodies stay reachable.
    let restored = !movedCurrent;
    if (movedCurrent) {
      try {
        if (!existsSync(liveDir)) renameSync(backup, liveDir);
        restored = existsSync(liveDir);
      } catch { restored = false; }
    }
    if (restored) {
      // Only discard the undo after the marker is durably removed; otherwise
      // keep both for the next lock entry's undo-snapshot recovery.
      releaseRestoredFailedSwap(root, undoId, stagedDir);
    }
    throw err;
  }

  // State write is atomic (temp + rename). If it fails, the activation rename
  // has already landed (skills = target), even when there was no previous
  // live directory (movedCurrent=false). Undo it to match the unchanged prior
  // state: always remove the activated directory first, then restore the
  // moved-aside previous bodies if there was one.
  try {
    writeStateUnlocked(root, nextState, tx);
  } catch (err) {
    let restored = false;
    try {
      rmSync(liveDir, { recursive: true, force: true });
      if (movedCurrent && existsSync(backup)) renameSync(backup, liveDir);
      // With a backup the previous dir is back; without one the prior state
      // had no live skills dir, so removal itself is the restore.
      restored = movedCurrent ? existsSync(liveDir) : !existsSync(liveDir);
    } catch { restored = false; }
    if (restored) {
      // Marker-first release so a failed marker deletion leaves the undo in
      // place for recovery instead of a dangling marker.
      releaseRestoredFailedSwap(root, undoId, stagedDir);
    }
    throw err;
  }

  onCommitted?.();

  // State now carries the commit token, so even if the marker is left behind
  // the next recovery recognizes the swap as committed and only removes the
  // stale backup. Clean up best-effort and clear the marker.
  try { rmSync(backup, { recursive: true, force: true }); } catch { /* retry at next lock entry */ }
  try { rmSync(stagedDir, { recursive: true, force: true }); } catch { /* ignore */ }
  clearSkillsSwapMarker(root);
}

/** Reset EVERYTHING to factory: clears all overrides + skill bodies. Snapshots
 *  first, so this is fully reversible via rollback. Keeps the master enabled
 *  flag (resetting content is orthogonal to the on/off switch). */
export function resetAllToFactory(scope: CustomizationScope = DEFAULT_CUSTOMIZATION_SCOPE): CustomizationState {
  const root = customizationsRoot(scope);
  return withStateLock(root, () => {
    assertNoSymlinkInsideRoot(root, skillsDir(root));
    try { snapshotCurrentUnlocked(root, 'reset all to factory'); } catch { /* best-effort */ }
    const prior = readStateFromDisk(root);
    const next: CustomizationState = { schemaVersion: SCHEMA_VERSION };
    // Preserve the master switch across a content reset.
    if (prior.enabled !== undefined) next.enabled = prior.enabled;
    if (pathExistsRaw(skillsDir(root))) {
      commitSkillsSwapUnlocked({
        root,
        stagedDir: join(root, 'skills.staging'),
        hasBodies: false,
        nextState: next,
        txPrefix: 'reset',
        targetId: 'snap_reset',
      });
    } else {
      writeStateUnlocked(root, next);
    }
    return next;
  });
}

/** Roll the current state back to a snapshot's contents. Non-destructive: the
 *  pre-rollback state is captured as an undo snapshot, so a rollback can
 *  itself be undone by rolling forward to that new snapshot.
 *
 *  Fault-ordering guarantees:
 *  - Target bodies are staged first; the target snapshot is never pruned until
 *    the rollback has committed (the index commit that adds the undo snapshot
 *    and drops the target happens in ONE atomic index write, after state is
 *    written). A failed rollback therefore leaves the target retryable.
 *  - The live directory is renamed aside (never deleted in place). If the
 *    activation rename or the state write fails, the previous bodies are moved
 *    back. If that restore also fails, the backup and the captured undo
 *    directory are kept; the next locked mutation recovers the backup first
 *    ({@link recoverInterruptedSkillsSwap}) instead of deleting the only copy.
 *  - The undo snapshot directory is captured but not indexed until commit, so a
 *    failed rollback needs no index compensation (no dangling index entry). */
export function rollbackToSnapshot(id: string, scope: CustomizationScope = DEFAULT_CUSTOMIZATION_SCOPE): CustomizationState {
  const root = customizationsRoot(scope);
  return withStateLock(root, () => {
    const target = readSnapshotState(id, scope);
    if (!target) throw new Error('snapshot_not_found');
    // Stage the target's skill bodies before touching the live directory. The
    // target snapshot stays on disk until commit, so the staged copy is always
    // re-derivable if a prior attempt left one behind.
    const staged = join(root, 'skills.rollback');
    const snapSkills = join(snapshotDir(root, id), 'skills');
    assertNoSymlinkInsideRoot(root, staged);
    rmSync(staged, { recursive: true, force: true });
    let hasBodies = false;
    if (pathExistsRaw(snapSkills)) {
      try {
        hasBodies = copySkillsDirNoSymlinks(root, snapSkills, staged, { strict: true });
      } catch (err) {
        try { rmSync(staged, { recursive: true, force: true }); } catch { /* ignore */ }
        throw err;
      }
    }

    // Capture the undo point of the current state as an UNINDEXED directory. It
    // is committed to the index only after the rollback commits, so a failure
    // leaves no index entry to compensate.
    let undo: CustomizationSnapshot | undefined;
    try {
      undo = captureSnapshotUnlocked(root, `rollback to ${id}`);
    } catch { /* best-effort: the backup still protects the swap window */ }

    commitSkillsSwapUnlocked({
      root,
      stagedDir: staged,
      hasBodies,
      nextState: target,
      txPrefix: 'rollback',
      targetId: id,
      undoId: undo?.id,
      onCommitted: () => {
        // Committed: state and bodies are the target. Commit the undo entry and
        // cap in a single atomic index write (add undo, drop target). Retention
        // is housekeeping: a failure here must not turn a successful rollback
        // into an error, and commitHistoryIndexUnlocked writes the index before
        // deleting dirs so there is never a dangling entry.
        try {
          const index = readHistoryIndex(root);
          if (undo) index.snapshots.unshift(undo);
          commitHistoryIndexUnlocked(root, index);
        } catch { /* retention best-effort; the unindexed undo dir is an orphan */ }
      },
    });
    return target;
  });
}

function validateReplaceStateInput(
  next: CustomizationState,
  skillBodies: Record<string, string>,
  scope: CustomizationScope,
): void {
  if (!isPlainObject(next)) throw new Error('invalid_state');
  if (next.builtinSkills !== undefined) {
    if (!isPlainObject(next.builtinSkills)) throw new Error('invalid_state');
    const entries = Object.entries(next.builtinSkills);
    if (entries.length > 0) assertSkillsScope(scope);
    const hasBodiesObj = skillBodies !== null && typeof skillBodies === 'object';
    for (const [name, ov] of entries) {
      safeSkillName(name);
      if (!isPlainObject(ov)) continue;
      if (typeof ov.body === 'string' && Buffer.byteLength(ov.body, 'utf-8') > MAX_SKILL_BODY_BYTES) {
        throw new Error('skill_body_too_large');
      }
      if (ov.body !== undefined && hasBodiesObj && Object.prototype.hasOwnProperty.call(skillBodies, name)) {
        const body = skillBodies[name];
        if (typeof body === 'string' && Buffer.byteLength(body, 'utf-8') > MAX_SKILL_BODY_BYTES) {
          throw new Error('skill_body_too_large');
        }
      }
    }
  }
  if (isPlainObject(next.promptOverrides)) {
    for (const [loc, map] of Object.entries(next.promptOverrides)) {
      if (!isLocaleKey(loc) || !isPlainObject(map)) continue;
      for (const [k, v] of Object.entries(map)) {
        if (!isSafeRecordKey(k) || typeof v !== 'string') continue;
        if (Buffer.byteLength(v, 'utf-8') > MAX_PROMPT_OVERRIDE_BYTES) {
          throw new Error('prompt_override_too_large');
        }
      }
    }
  }
  if (isPlainObject(next.responseStyle)) {
    for (const [loc, v] of Object.entries(next.responseStyle)) {
      if (!isLocaleKey(loc) || typeof v !== 'string' || !v.trim()) continue;
      if (Buffer.byteLength(v, 'utf-8') > MAX_PROMPT_OVERRIDE_BYTES) {
        throw new Error('prompt_override_too_large');
      }
    }
  }
}

/** Replace the entire state atomically (used by bundle import after diff
 *  confirmation). Snapshots first. `skillBodies` maps skill name → SKILL.md so
 *  the .md files are materialised alongside the state pointers. */
export function replaceState(
  next: CustomizationState,
  skillBodies: Record<string, string>,
  label: string,
  scope: CustomizationScope = DEFAULT_CUSTOMIZATION_SCOPE,
): CustomizationState {
  validateReplaceStateInput(next, skillBodies, scope);
  const root = customizationsRoot(scope);
  return withStateLock(root, () => {
    assertNoSymlinkInsideRoot(root, skillsDir(root));
    try { snapshotCurrentUnlocked(root, label); } catch { /* best-effort */ }
    const prior = readStateFromDisk(root);
    const clean = coerceState(next);
    // A bundle carries content only; keep the master switch as reset-all does.
    if (prior.enabled !== undefined) clean.enabled = prior.enabled;

    // Stage incoming skill body files into a separate directory before touching
    // the live skills/ tree so any failure leaves live content intact.
    const staged = join(root, 'skills.staging');
    assertNoSymlinkInsideRoot(root, staged);
    rmSync(staged, { recursive: true, force: true });

    let hasBodies = false;
    const hasBodiesObj = skillBodies !== null && typeof skillBodies === 'object';
    if (clean.builtinSkills) {
      try {
        for (const [name, entry] of Object.entries(clean.builtinSkills)) {
          if (entry.body === undefined) continue;
          const body = hasBodiesObj && Object.prototype.hasOwnProperty.call(skillBodies, name)
            ? skillBodies[name]
            : undefined;
          if (typeof body === 'string') {
            atomicWriteSecure(root, join(staged, `${safeSkillName(name)}.md`), body);
            hasBodies = true;
          } else {
            // Body marked present but no text supplied — drop the marker so state
            // never references a missing file.
            delete entry.body;
            if (entry.body === undefined && !entry.disabled) delete clean.builtinSkills[name];
          }
        }
      } catch (err) {
        try { rmSync(staged, { recursive: true, force: true }); } catch { /* ignore */ }
        throw err;
      }
      if (clean.builtinSkills && !Object.keys(clean.builtinSkills).length) delete clean.builtinSkills;
    }

    if (hasBodies || pathExistsRaw(skillsDir(root))) {
      commitSkillsSwapUnlocked({
        root,
        stagedDir: staged,
        hasBodies,
        nextState: clean,
        txPrefix: 'replace',
        targetId: 'snap_replace',
      });
    } else {
      writeStateUnlocked(root, clean);
    }
    return clean;
  });
}

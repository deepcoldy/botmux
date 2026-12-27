/**
 * Budget tracker — per-bot monthly cost budget state machine.
 *
 * Sits passively on the usage-ledger write path: the daemon wires a record
 * sink (see usage-ledger.ts `setUsageLedgerRecordSink`) that feeds every
 * positive-delta ledger record's `costCny` here. The tracker accumulates the
 * month's spend per bot in a small state file
 * (`budget-state-<appId>.json`, same per-bot partitioning + temp+rename
 * durability as the ledger's `state-<appId>.json`) and decides when a
 * budget threshold has been crossed.
 *
 * Alerting is edge-triggered and de-duplicated: each threshold fires at most
 * once per month (`alertedThresholds` persisted), and a single jump that
 * crosses several thresholds fires exactly one alert carrying the HIGHEST
 * crossed threshold while marking ALL crossed thresholds as alerted.
 *
 * Pure decision + file I/O: no bot-registry, no lark client. The daemon owns
 * notification delivery (DM to the bot owner) and the hard-stop admission
 * gate; this module only answers "how much have we spent" and "what crossed".
 *
 * 升级注意：升级前的 ledger 记录没有 costCny，状态丢失重建时一律计 0——
 * 预算统计从升级后开始累加，不回溯历史花费。
 */
import { mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { readJsonFileSoft } from '../utils/json-file.js';
import { logger } from '../utils/logger.js';
import { defaultLedgerDir } from './usage-ledger.js';
import { scanJsonlFromOffset } from './jsonl-cursor.js';

export interface BudgetConfig {
  monthlyCny: number;
  alertThresholdPercent: number[];
  hardStop: boolean;
}

export interface BudgetAlert {
  larkAppId: string;
  month: string;
  spentCny: number;
  monthlyCny: number;
  percent: number;
  threshold: number;
  hardStop: boolean;
}

export interface BudgetStatus {
  month: string;
  spentCny: number;
  monthlyCny?: number;
  percent?: number;
  hardStop: boolean;
}

interface BudgetState {
  /** 'YYYY-MM' (UTC) — spend rolls over lazily when the month changes. */
  month: string;
  spentCny: number;
  /** Thresholds already alerted this month, so a lingering spend can't
   *  re-fire the same line every turn. */
  alertedThresholds: number[];
  ledgerStamp?: string;
  untrackedSpendCny?: number;
}

// ─── Config parsing (loose; garbage in → feature off, never throws) ──────────

/** Parse a `budget` block from bots.json. `monthlyCny` is the gate: a
 *  missing/non-positive/non-finite value disables the feature (null).
 *  Thresholds default to [80]; non-finite or out-of-(0,1000] entries are
 *  dropped, duplicates removed, ascending order. hardStop defaults false. */
export function parseBudgetConfig(raw: unknown): BudgetConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const monthlyCny = typeof r.monthlyCny === 'number' && Number.isFinite(r.monthlyCny) && r.monthlyCny > 0
    ? r.monthlyCny
    : null;
  if (monthlyCny === null) return null;

  const rawThresholds = Array.isArray(r.alertThresholdPercent) ? r.alertThresholdPercent : [];
  const thresholds = [...new Set(
    rawThresholds.filter(
      (t): t is number => typeof t === 'number' && Number.isFinite(t) && t > 0 && t <= 1000,
    ),
  )].sort((a, b) => a - b);

  return {
    monthlyCny,
    alertThresholdPercent: thresholds.length > 0 ? thresholds : [80],
    hardStop: r.hardStop === true,
  };
}

// ─── State persistence ───────────────────────────────────────────────────────

function monthOf(now: Date): string {
  return now.toISOString().slice(0, 7);
}

function dayOf(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function ledgerFileNameForDay(day: string): string {
  return `usage-${day}.jsonl`;
}

function freshState(month: string): BudgetState {
  return { month, spentCny: 0, alertedThresholds: [] };
}

function cloneState(state: BudgetState): BudgetState {
  return {
    month: state.month,
    spentCny: state.spentCny,
    alertedThresholds: [...state.alertedThresholds],
    ...(state.untrackedSpendCny !== undefined ? { untrackedSpendCny: state.untrackedSpendCny } : {}),
    ...(state.ledgerStamp !== undefined ? { ledgerStamp: state.ledgerStamp } : {}),
  };
}

function statesEqual(a: BudgetState, b: BudgetState): boolean {
  if (a.month !== b.month) return false;
  if (a.spentCny !== b.spentCny) return false;
  if (a.ledgerStamp !== b.ledgerStamp) return false;
  if (a.untrackedSpendCny !== b.untrackedSpendCny) return false;
  if (a.alertedThresholds.length !== b.alertedThresholds.length) return false;
  for (let i = 0; i < a.alertedThresholds.length; i++) {
    if (a.alertedThresholds[i] !== b.alertedThresholds[i]) return false;
  }
  return true;
}

function sanitizeAppId(larkAppId: string): string {
  return larkAppId.replace(/[^A-Za-z0-9_-]/g, '') || 'default';
}

function statePath(dir: string, larkAppId: string): string {
  return join(dir, `budget-state-${sanitizeAppId(larkAppId)}.json`);
}

/** Historical (prior-day) ledger files are rarely mutated after UTC rollover;
 *  cache their stat stamps briefly while ALWAYS stat'ing today's file (and any
 *  explicit occurredAt file) live so external appends stay immediately visible. */
const HISTORICAL_STAT_TTL_MS = 30_000;

/** Hot-path cache: the admission gate and status reads must not re-parse the
 *  state file on every message. Every entry holds the exact on-disk state for
 *  `stamp`; full stat identity guard picks up external changes (another daemon
 *  process, atomic replacements, manual edits) on the next call. */
interface CachedState {
  stamp: string;
  state: BudgetState;
}
interface DirListingCacheEntry {
  dirStamp: string;
  scannedWallMs: number;
  scannedNowMs: number;
  usageFiles: string[];
  byMonth: Map<string, string[]>;
}
interface LedgerFileStat {
  name: string;
  dev: number;
  ino: number;
  size: number;
  stamp: string;
}
interface HistoricalFileStat extends LedgerFileStat {
  checkedWallMs: number;
  checkedNowMs: number;
}
const stateCache = new Map<string, CachedState>();
const ledgerCache = new Map<string, {
  month: string;
  files: Map<string, { stamp: string; dev: number; ino: number; size: number; offset: number }>;
  seen: Set<string>;
  spentCny: number;
}>();
const dirListingCache = new Map<string, DirListingCacheEntry>();
const historicalStatCache = new Map<string, HistoricalFileStat>();

export function _resetBudgetTrackerForTest(): void {
  stateCache.clear();
  ledgerCache.clear();
  dirListingCache.clear();
  historicalStatCache.clear();
}

function statIdentity(path: string): string | null {
  try {
    const st = statSync(path, { bigint: true });
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return null;
  }
}

function monthFilesFromEntry(entry: DirListingCacheEntry, month: string): string[] {
  let files = entry.byMonth.get(month);
  if (!files) {
    const prefix = `usage-${month}-`;
    files = entry.usageFiles.filter((f) => f.startsWith(prefix));
    entry.byMonth.set(month, files);
  }
  return files;
}

function pruneHistoricalCacheForDir(dir: string, liveFiles: Set<string>): void {
  const dirPrefix = dir.endsWith('/') || dir.endsWith('\\') ? dir : `${dir}/`;
  const altPrefix = join(dir, 'x').slice(0, -1);
  for (const fullPath of historicalStatCache.keys()) {
    const prefix = fullPath.startsWith(altPrefix)
      ? altPrefix
      : (fullPath.startsWith(dirPrefix) ? dirPrefix : null);
    if (!prefix) continue;
    const rel = fullPath.slice(prefix.length);
    if (!rel.includes('/') && !rel.includes('\\') && !liveFiles.has(rel)) {
      historicalStatCache.delete(fullPath);
    }
  }
}

/** Return sorted `usage-${month}-*.jsonl` filenames in `dir`, reusing the
 *  cached directory listing while `dir`'s stat identity is unchanged and
 *  within the soft refresh window. Active target files (today / occurredAt)
 *  absent from the cached listing are probed directly so same-tick creations
 *  on coarse-mtime filesystems are still discovered immediately. */
function listMonthLedgerFiles(
  dir: string,
  month: string,
  nowMs: number,
  wallNowMs: number,
  probeNames: readonly string[],
  forceRescan = false,
): { files: string[]; dirChanged: boolean } {
  const dirStamp = statIdentity(dir);
  if (dirStamp === null) {
    dirListingCache.delete(dir);
    return { files: [], dirChanged: false };
  }

  if (!forceRescan) {
    const cached = dirListingCache.get(dir);
    if (
      cached
      && cached.dirStamp === dirStamp
      && (wallNowMs - cached.scannedWallMs) < HISTORICAL_STAT_TTL_MS
      && Math.abs(nowMs - cached.scannedNowMs) < HISTORICAL_STAT_TTL_MS
    ) {
      const monthFiles = monthFilesFromEntry(cached, month);
      let missingProbeAppeared = false;
      for (const probeName of probeNames) {
        if (!monthFiles.includes(probeName) && statIdentity(join(dir, probeName)) !== null) {
          missingProbeAppeared = true;
          break;
        }
      }
      if (!missingProbeAppeared) {
        return { files: monthFiles, dirChanged: false };
      }
    }
  }

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    dirListingCache.delete(dir);
    return { files: [], dirChanged: false };
  }
  const usageFiles = entries
    .filter((f) => f.startsWith('usage-') && f.endsWith('.jsonl'))
    .sort();
  const entry: DirListingCacheEntry = {
    dirStamp,
    scannedWallMs: wallNowMs,
    scannedNowMs: nowMs,
    usageFiles,
    byMonth: new Map(),
  };
  dirListingCache.set(dir, entry);
  pruneHistoricalCacheForDir(dir, new Set(usageFiles));
  return { files: monthFilesFromEntry(entry, month), dirChanged: true };
}

function statLedgerFile(
  dir: string,
  name: string,
  isHistorical: boolean,
  forceRefreshHistory: boolean,
  nowMs: number,
  wallNowMs: number,
): LedgerFileStat {
  const fullPath = join(dir, name);
  if (isHistorical && !forceRefreshHistory) {
    const cached = historicalStatCache.get(fullPath);
    if (
      cached
      && (wallNowMs - cached.checkedWallMs) < HISTORICAL_STAT_TTL_MS
      && Math.abs(nowMs - cached.checkedNowMs) < HISTORICAL_STAT_TTL_MS
    ) {
      return cached;
    }
  }
  const st = statSync(fullPath);
  const stat: LedgerFileStat = {
    name,
    dev: st.dev,
    ino: st.ino,
    size: st.size,
    stamp: `${name}:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`,
  };
  if (isHistorical) {
    historicalStatCache.set(fullPath, {
      ...stat,
      checkedWallMs: wallNowMs,
      checkedNowMs: nowMs,
    });
  } else {
    historicalStatCache.delete(fullPath);
  }
  return stat;
}

function normalizeState(parsed: unknown, month: string): BudgetState | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const p = parsed as Record<string, unknown>;
  if (typeof p.month !== 'string' || !/^\d{4}-\d{2}$/.test(p.month)) return null;
  if (p.month !== month) return freshState(month); // lazy rollover
  const spentCny = typeof p.spentCny === 'number' && Number.isFinite(p.spentCny) && p.spentCny >= 0
    ? p.spentCny
    : 0;
  const alerted = Array.isArray(p.alertedThresholds)
    ? [...new Set(
      p.alertedThresholds.filter((t): t is number => typeof t === 'number' && Number.isFinite(t)),
    )]
    : [];
  return { month: p.month, spentCny, alertedThresholds: alerted,
    ...(typeof p.untrackedSpendCny === 'number' && Number.isFinite(p.untrackedSpendCny)
      ? { untrackedSpendCny: p.untrackedSpendCny } : {}),
    ...(typeof p.ledgerStamp === 'string' ? { ledgerStamp: p.ledgerStamp } : {}) };
}

interface RebuildOpts {
  expectedStamp?: string;
  forceRefreshHistory?: boolean;
  occurredAt?: Date;
}

/** Replay current-month ledger rows, including writes missed by the sink.
 *  Returns `null` when `opts.expectedStamp` is provided and matches the
 *  current ledger stamp (fast-path: zero JSONL reads). */
function rebuildBudgetStateFromLedger(
  dir: string,
  larkAppId: string,
  month: string,
  now: Date,
  opts: RebuildOpts = {},
): BudgetState | null {
  const state = freshState(month);
  const nowMs = now.getTime();
  const wallNowMs = Date.now();
  const todayFile = ledgerFileNameForDay(dayOf(now));
  const occurredFile = opts.occurredAt && monthOf(opts.occurredAt) === month
    ? ledgerFileNameForDay(dayOf(opts.occurredAt))
    : undefined;
  const probeNames = occurredFile && occurredFile !== todayFile
    ? [todayFile, occurredFile]
    : [todayFile];

  let listing = listMonthLedgerFiles(dir, month, nowMs, wallNowMs, probeNames, false);
  if (!listing.files.length) return state;

  let stats: LedgerFileStat[];
  const statAll = (files: string[], refreshHistory: boolean): LedgerFileStat[] => files.map((name) => {
    const isHistorical = name < todayFile && name !== occurredFile;
    return statLedgerFile(dir, name, isHistorical, refreshHistory, nowMs, wallNowMs);
  });

  try {
    stats = statAll(listing.files, Boolean(opts.forceRefreshHistory || listing.dirChanged));
  } catch (err: any) {
    if (!listing.dirChanged && err?.code === 'ENOENT') {
      // A cached file disappeared before stat; invalidate and rescan once.
      listing = listMonthLedgerFiles(dir, month, nowMs, wallNowMs, probeNames, true);
      if (!listing.files.length) return state;
      stats = statAll(listing.files, true);
    } else {
      throw err;
    }
  }

  const computedStamp = stats.map((f) => f.stamp).join('|');
  if (opts.expectedStamp !== undefined && computedStamp === opts.expectedStamp) {
    return null;
  }

  state.ledgerStamp = computedStamp;
  const key = statePath(dir, larkAppId);
  let cached = ledgerCache.get(key);
  const byName = new Map(stats.map((f) => [f.name, f]));
  if (!cached || cached.month !== month || [...cached.files].some(([name, prior]) => {
    const file = byName.get(name);
    return !file || file.dev !== prior.dev || file.ino !== prior.ino
      || (file.stamp !== prior.stamp && file.size <= prior.size);
  })) {
    cached = { month, files: new Map(), seen: new Set(), spentCny: 0 };
  }
  const ledger = cached;
  for (const { name, dev, ino, size, stamp } of stats) {
    const prior = ledger.files.get(name);
    if (prior?.stamp === stamp) continue;
    const scan = scanJsonlFromOffset(join(dir, name), prior?.offset ?? 0, { endOffset: size, onLine(line) {
      if (!line.includes(larkAppId)) return;
      try {
        const rec = JSON.parse(line);
        if (rec?.larkAppId === larkAppId
          && typeof rec.costCny === 'number'
          && Number.isFinite(rec.costCny)
          && rec.costCny > 0) {
          if (typeof rec.recordId === 'string') {
            if (ledger.seen.has(rec.recordId)) return;
            ledger.seen.add(rec.recordId);
          }
          ledger.spentCny += rec.costCny;
        }
      } catch { /* skip malformed lines */ }
    } });
    if (!scan) {
      ledgerCache.delete(key);
      throw new Error(`Could not read budget ledger ${name}`);
    }
    ledger.files.set(name, { stamp, dev, ino, size, offset: scan.newOffset });
  }
  ledgerCache.set(key, ledger);
  state.spentCny = ledger.spentCny;
  return state;
}

interface ReconcileOpts {
  deferPersist?: boolean;
  forceRefreshHistory?: boolean;
  occurredAt?: Date;
}

function reconcileLedger(
  dir: string,
  larkAppId: string,
  month: string,
  now: Date,
  state: BudgetState,
  opts: ReconcileOpts = {},
): BudgetState {
  const ledger = rebuildBudgetStateFromLedger(dir, larkAppId, month, now, {
    expectedStamp: state.ledgerStamp,
    forceRefreshHistory: opts.forceRefreshHistory,
    occurredAt: opts.occurredAt,
  });
  if (ledger && ledger.ledgerStamp !== undefined && ledger.ledgerStamp !== state.ledgerStamp) {
    state = {
      ...cloneState(state),
      spentCny: ledger.spentCny + (state.untrackedSpendCny ?? 0),
      ledgerStamp: ledger.ledgerStamp,
    };
    if (!opts.deferPersist) {
      persistState(dir, larkAppId, state);
    }
  }
  return state;
}

interface LoadedState {
  state: BudgetState;
  /** Exact state currently persisted on disk for `month`, or `null` when no
   *  matching current-month state file exists on disk yet. */
  diskState: BudgetState | null;
}

function loadStateInternal(
  dir: string,
  larkAppId: string,
  month: string,
  now: Date,
  opts: { deferPersist?: boolean; occurredAt?: Date } = {},
): LoadedState {
  const path = statePath(dir, larkAppId);
  const fileStamp = statIdentity(path);

  if (fileStamp !== null) {
    const cached = stateCache.get(path);
    if (cached && cached.stamp === fileStamp) {
      // Cache hit — still apply lazy rollover on the way out.
      const sameMonth = cached.state.month === month;
      const base = sameMonth ? cloneState(cached.state) : freshState(month);
      const diskState = sameMonth ? cached.state : null;
      const reconciled = reconcileLedger(dir, larkAppId, month, now, base, {
        deferPersist: opts.deferPersist,
        forceRefreshHistory: false,
        occurredAt: opts.occurredAt,
      });
      return { state: reconciled, diskState };
    }
    // A corrupt or wrongly-shaped state file is quarantined rather than
    // treated as a zero-spend month: returning a fresh state here used to let
    // the next save overwrite the file, silently re-opening the budget gate.
    const parsed = readJsonFileSoft<unknown>(path, {
      fallback: () => undefined,
      validate: (v): v is unknown => normalizeState(v, month) !== null,
      label: 'budget-tracker',
    });
    const rawMonth = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>).month
      : undefined;
    const persisted = typeof rawMonth === 'string' ? normalizeState(parsed, rawMonth) : null;
    if (persisted) {
      stateCache.set(path, { stamp: fileStamp, state: cloneState(persisted) });
      const sameMonth = persisted.month === month;
      const base = sameMonth ? cloneState(persisted) : freshState(month);
      const diskState = sameMonth ? stateCache.get(path)!.state : null;
      const reconciled = reconcileLedger(dir, larkAppId, month, now, base, {
        deferPersist: opts.deferPersist,
        forceRefreshHistory: true,
        occurredAt: opts.occurredAt,
      });
      return { state: reconciled, diskState };
    }
  }
  // State file missing, externally deleted, or just quarantined: rebuild once
  // from the current month's ledger so a lost state file doesn't lose the
  // month's accumulated spend.
  const rebuilt = rebuildBudgetStateFromLedger(dir, larkAppId, month, now, {
    forceRefreshHistory: true,
    occurredAt: opts.occurredAt,
  }) ?? freshState(month);
  if (!opts.deferPersist && rebuilt.spentCny > 0) persistState(dir, larkAppId, rebuilt);
  return { state: rebuilt, diskState: null };
}

function loadState(dir: string, larkAppId: string, month: string, now: Date): BudgetState {
  return loadStateInternal(dir, larkAppId, month, now, { deferPersist: false }).state;
}

function persistState(dir: string, larkAppId: string, state: BudgetState): void {
  mkdirSync(dir, { recursive: true });
  const target = statePath(dir, larkAppId);
  const cachedDir = dirListingCache.get(dir);
  const preDirStamp = cachedDir ? statIdentity(dir) : null;
  // atomicWriteFileSync: temp+rename keeps a crash from truncating state, and
  // its unique tmp name keeps concurrent daemons from stomping each other's
  // (same scheme as the ledger's state-<appId>.json).
  atomicWriteFileSync(target, JSON.stringify(state), { followTargetSymlink: false });
  const postFileStamp = statIdentity(target);
  if (postFileStamp !== null) {
    stateCache.set(target, { stamp: postFileStamp, state: cloneState(state) });
  } else {
    stateCache.delete(target);
  }
  // Our own temp+rename bumps `dir` mtime/ctime without changing `usage-*.jsonl`
  // entries; advance the cached dir stamp when nothing else touched `dir` before
  // our write so subsequent calls do not trigger a redundant readdirSync.
  if (cachedDir && preDirStamp !== null && cachedDir.dirStamp === preDirStamp) {
    const postDirStamp = statIdentity(dir);
    if (postDirStamp !== null) cachedDir.dirStamp = postDirStamp;
  }
}

// ─── Public API ──────────────────────────────────────────────────────────────

export interface BudgetTrackerOpts {
  now?: Date;
  ledgerDir?: string;
  budget?: BudgetConfig | null;
}

function resolveOpts(opts?: BudgetTrackerOpts): { now: Date; dir: string; month: string; budget: BudgetConfig | null } {
  const now = opts?.now ?? new Date();
  return {
    now,
    dir: opts?.ledgerDir ?? defaultLedgerDir(),
    month: monthOf(now),
    budget: opts?.budget ?? null,
  };
}

/**
 * Accumulate one positive-delta record's cost into the bot's monthly spend.
 * Returns an alert when this spend newly crosses one or more configured
 * thresholds (highest crossed threshold wins; all crossed thresholds are
 * marked alerted so they never re-fire this month). Returns null otherwise
 * and on ANY error — budget tracking must never break the ledger path.
 */
export function trackBudgetSpend(
  larkAppId: string,
  costCny: number,
  opts?: BudgetTrackerOpts & { occurredAt?: Date; recordId?: string },
): BudgetAlert | null {
  try {
    if (!larkAppId || typeof larkAppId !== 'string') return null;
    if (!Number.isFinite(costCny)) return null;
    const { now, dir, month, budget } = resolveOpts(opts);
    // Late ledger entries belong to their event month, never to today's budget.
    if (opts?.occurredAt && monthOf(opts.occurredAt) !== month) return null;

    const { state, diskState } = loadStateInternal(dir, larkAppId, month, now, {
      deferPersist: true,
      occurredAt: opts?.occurredAt,
    });
    state.month = month;
    // Ledger sinks run after append. Reconciliation already includes this ID.
    if (!opts?.recordId && costCny !== 0) {
      state.spentCny += costCny;
      state.untrackedSpendCny = (state.untrackedSpendCny ?? 0) + costCny;
    }

    let alert: BudgetAlert | null = null;
    if (budget && budget.monthlyCny > 0) {
      const percent = (state.spentCny / budget.monthlyCny) * 100;
      const effective = [...budget.alertThresholdPercent];
      // hardStop implies a 100% line even when not explicitly configured.
      if (budget.hardStop === true && !effective.includes(100)) effective.push(100);
      const newlyCrossed = effective.filter((t) => percent >= t && !state.alertedThresholds.includes(t));
      if (newlyCrossed.length > 0) {
        const threshold = Math.max(...newlyCrossed);
        for (const t of effective) {
          if (percent >= t && !state.alertedThresholds.includes(t)) state.alertedThresholds.push(t);
        }
        alert = {
          larkAppId,
          month,
          spentCny: state.spentCny,
          monthlyCny: budget.monthlyCny,
          percent,
          threshold,
          hardStop: budget.hardStop === true,
        };
      }
    }

    if (!diskState || !statesEqual(state, diskState)) {
      persistState(dir, larkAppId, state);
    }
    return alert;
  } catch (err: any) {
    logger.warn(`budget-tracker: trackBudgetSpend failed for ${larkAppId}: ${err?.message ?? err}`);
    return null;
  }
}

/** Current month's status. Null only when there is neither a budget nor any
 *  recorded spend. With a budget but no spend → zero values (monthlyCny and
 *  percent present). With spend but no budget → monthlyCny/percent omitted. */
export function getBudgetStatus(larkAppId: string, opts?: BudgetTrackerOpts): BudgetStatus | null {
  try {
    if (!larkAppId || typeof larkAppId !== 'string') return null;
    const { now, dir, month, budget } = resolveOpts(opts);
    const state = loadState(dir, larkAppId, month, now);
    if (!budget && state.spentCny <= 0) return null;

    const status: BudgetStatus = {
      month: state.month,
      spentCny: state.spentCny,
      hardStop: budget?.hardStop === true,
    };
    if (budget && budget.monthlyCny > 0) {
      status.monthlyCny = budget.monthlyCny;
      status.percent = (state.spentCny / budget.monthlyCny) * 100;
    }
    return status;
  } catch (err: any) {
    logger.warn(`budget-tracker: getBudgetStatus failed for ${larkAppId}: ${err?.message ?? err}`);
    return null;
  }
}

/** Whether new turns should be refused for this bot this month. Fails OPEN:
 *  any error (unreadable state, bad config) returns false.
 *
 *  ⚠️ 判定原语已就绪但**尚未接入任何 turn 准入路径**——目前没有调用方，
 *  所以 `hardStop: true` 只影响告警口径（隐含 100% 阈值），不会真的拦下
 *  任务。要落地拦截需在 daemon 的入站入口（handleNewTopicAdmitted /
 *  handleThreadReplyAdmitted）调用本函数并回复用户；那是全 bot 共用的最热
 *  路径，属独立改动。改动时请同步 formatBudgetAlert 的文案口径。 */
export function isBudgetHardStopped(larkAppId: string, opts?: BudgetTrackerOpts): boolean {
  try {
    if (!larkAppId || typeof larkAppId !== 'string') return false;
    const budget = opts?.budget ?? null;
    if (!budget || budget.hardStop !== true || !(budget.monthlyCny > 0)) return false;
    const { now, dir, month } = resolveOpts(opts);
    const state = loadState(dir, larkAppId, month, now);
    if (state.month !== month) return false; // rolled over before we persisted
    return state.spentCny >= budget.monthlyCny;
  } catch {
    return false;
  }
}

function formatMoney(v: number): string {
  return v.toFixed(2);
}

function formatThreshold(v: number): string {
  // Thresholds are config numbers (e.g. 80, 80.5); trim float noise.
  return String(Math.round(v * 100) / 100);
}

/** Plain-text alert body for the owner DM.
 *
 *  ⚠️ 文案不得承诺「拒绝新任务」：hardStop 目前只有判定原语
 *  （isBudgetHardStopped），没有任何 turn 准入路径调用它，所以配了
 *  hardStop 也不会真的拦下任何任务。承诺拦截会让 owner 以为已被保护
 *  而不再人工关注（比不告警更糟）。真接入准入路径后再改回强口径。 */
export function formatBudgetAlert(alert: BudgetAlert): string {
  const spent = formatMoney(alert.spentCny);
  const budget = formatMoney(alert.monthlyCny);
  const percent = Math.round(alert.percent);
  if (alert.hardStop && alert.threshold >= 100) {
    return `🚫 月度预算已用尽：本月已用 ¥${spent} / ¥${budget}（${percent}%）。请人工关注并按需暂停会话——当前版本不会自动拒绝新任务。下月 1 日预算重置。`;
  }
  return `⚠️ 月度预算告警：本月已用 ¥${spent} / ¥${budget}（${percent}%），越过 ${formatThreshold(alert.threshold)}% 告警线。`;
}

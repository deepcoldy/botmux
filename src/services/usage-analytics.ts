import { createReadStream } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { defaultLedgerReadDirs } from './usage-ledger.js';
import { normalizeModelTokenUsage, type ModelTokenUsage } from './model-token-usage.js';
import { emptyUsageMetrics, usageBreakdown, UsageMetricsAccumulator } from './usage-metrics.js';
import type { ResolvedUsageCaller, UsageCallerResolver } from './usage-caller-resolver.js';
import type {
  UsageAgentProviderBreakdown,
  UsageCallerBreakdown,
  UsageGroup,
  UsageQuery,
  UsageReport,
  UsageSession,
  UsageTotals,
} from '../dashboard/usage-types.js';

const DAY = 86400000;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_QUERY_BYTES = 256 * 1024 * 1024;
const MAX_RECORDS = 500_000;

export class UsageQueryError extends Error {
  constructor(readonly code: string, readonly status = 400) { super(code); }
}

/** Only ISO instants are accepted; Date.parse's permissive local dates are not. */
function instant(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) {
    throw new UsageQueryError('usage_invalid_range');
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19)) {
    throw new UsageQueryError('usage_invalid_range');
  }
  return ms;
}

export function validateUsageQuery(query: UsageQuery): UsageQuery {
  const from = instant(query.from);
  const to = instant(query.to);
  if (from >= to) throw new UsageQueryError('usage_invalid_range');
  // A year of local calendar days can include a daylight-saving transition.
  if (to - from > 366 * DAY + 2 * 3600000) throw new UsageQueryError('usage_range_too_large');
  try { new Intl.DateTimeFormat('en', { timeZone: query.timeZone }).format(from); }
  catch { throw new UsageQueryError('usage_invalid_timezone'); }
  if (!query.timeZone || query.timeZone.length > 100
    || (query.bot?.length ?? 0) > 256
    || (query.cliId?.length ?? 0) > 256
    || (query.provider?.length ?? 0) > 256
    || (query.model?.length ?? 0) > 256
    || (query.caller?.length ?? 0) > 256
    || (query.caller !== undefined && CONTROL_CHAR_RE.test(query.caller))) {
    throw new UsageQueryError('usage_invalid_filter');
  }
  return { ...query };
}

export function emptyUsageTotals(): UsageTotals {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0,
    totalTokens: 0, records: 0, costCny: null, pricedRecords: 0 };
}

type AttributedPart = Omit<UsageTotals, 'totalTokens' | 'records' | 'pricedRecords'> & {
  recordId: string;
  ts: number;
  bot: string;
  cliId: string;
  provider: string;
  model: string;
  callerOpenId: string;
  sessionId: string;
  title: string;
};

type RecordDelta = AttributedPart & {
  models?: Array<ModelTokenUsage & { costCny: number | null; provider: string }>;
};

type LedgerControlRecord = 'ownership' | 'reset' | 'checkpoint';

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function optionalShortString(value: unknown): string | null {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > 256 || CONTROL_CHAR_RE.test(value)) return null;
  return value.trim();
}

/** Four mutually exclusive buckets. v1 Codex/TraeX/Aiden input included caches. */
function normalizeRecord(raw: unknown): RecordDelta | LedgerControlRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.kind === 'ownership' || r.kind === 'reset' || r.kind === 'checkpoint') return r.kind;
  if (r.kind !== undefined || (r.v !== 1 && r.v !== 2)
    || typeof r.recordId !== 'string' || !r.recordId || r.recordId.length > 256
    || typeof r.sessionId !== 'string' || !r.sessionId
    || typeof r.ts !== 'string') return null;
  let ts: number;
  try { ts = instant(r.ts); } catch { return null; }
  const cliId = optionalShortString(r.cliId);
  const provider = optionalShortString(r.provider);
  const callerOpenId = optionalShortString(r.callerOpenId);
  if (cliId === null || provider === null || callerOpenId === null) return null;
  const keys = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens'] as const;
  if (keys.some(k => !Number.isSafeInteger(r[k]) || (r[k] as number) < 0)) return null;
  let inputTokens = r.inputTokens as number;
  const outputTokens = r.outputTokens as number;
  const cacheReadTokens = r.cacheReadTokens as number;
  const cacheCreateTokens = r.cacheCreateTokens as number;
  const semantics = r.inputTokenSemantics;
  if (semantics !== undefined && semantics !== 'uncached' && semantics !== 'includes_cache') return null;
  if (r.v === 2 && semantics !== 'uncached') return null;
  const includesCache = semantics === 'includes_cache'
    || (r.v === 1 && semantics === undefined && ['codex', 'traex', 'aiden'].includes(cliId));
  if (includesCache) {
    if (cacheReadTokens + cacheCreateTokens > inputTokens) return null;
    inputTokens -= cacheReadTokens + cacheCreateTokens;
  }
  if (!Number.isSafeInteger(inputTokens + outputTokens + cacheReadTokens + cacheCreateTokens)) return null;
  const costCny = typeof r.costCny === 'number' && Number.isFinite(r.costCny) && r.costCny >= 0 ? r.costCny : null;
  const models = r.models === undefined ? undefined : normalizeModelTokenUsage(r.models, {
    inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens,
  });
  if (r.models !== undefined && !models) return null;
  let normalizedModels: Array<ModelTokenUsage & { costCny: number | null; provider: string }> | undefined;
  if (models) {
    normalizedModels = [];
    for (const model of models) {
      const rawRow = (r.models as Array<Record<string, unknown>>).find(row => row.model === model.model)!;
      const partProvider = rawRow.provider === undefined ? provider : optionalShortString(rawRow.provider);
      if (partProvider === null) return null;
      normalizedModels.push({
        ...model,
        provider: partProvider,
        costCny: typeof rawRow.costCny === 'number' && Number.isFinite(rawRow.costCny) && rawRow.costCny >= 0 ? rawRow.costCny : null,
      });
    }
  }
  return {
    recordId: r.recordId, ts, inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens, costCny,
    ...(normalizedModels ? { models: normalizedModels } : {}),
    bot: typeof r.larkAppId === 'string' ? r.larkAppId.trim() : '',
    cliId,
    provider,
    model: typeof r.model === 'string' ? r.model.trim() : '',
    callerOpenId,
    sessionId: r.sessionId,
    title: typeof r.title === 'string' ? r.title.slice(0, 500) : '',
  };
}

function combineParts(base: RecordDelta, parts: AttributedPart[]): AttributedPart {
  if (parts.length === 1) return parts[0]!;
  let inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheCreateTokens = 0;
  let costCny: number | null = 0;
  for (const part of parts) {
    inputTokens += part.inputTokens;
    outputTokens += part.outputTokens;
    cacheReadTokens += part.cacheReadTokens;
    cacheCreateTokens += part.cacheCreateTokens;
    if (part.costCny === null) {
      costCny = null;
    } else if (costCny !== null) {
      costCny += part.costCny;
      if (!Number.isFinite(costCny)) throw new UsageQueryError('usage_totals_overflow', 503);
    }
  }
  const firstProvider = parts[0]!.provider;
  const uniformProvider = parts.every(p => p.provider === firstProvider) ? firstProvider : '';
  return {
    recordId: base.recordId,
    ts: base.ts,
    bot: base.bot,
    cliId: base.cliId,
    provider: uniformProvider,
    model: '',
    callerOpenId: base.callerOpenId,
    sessionId: base.sessionId,
    title: base.title,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreateTokens,
    costCny,
  };
}

function add(target: UsageTotals, delta: AttributedPart): void {
  target.inputTokens += delta.inputTokens;
  target.outputTokens += delta.outputTokens;
  target.cacheReadTokens += delta.cacheReadTokens;
  target.cacheCreateTokens += delta.cacheCreateTokens;
  target.totalTokens += delta.inputTokens + delta.outputTokens + delta.cacheReadTokens + delta.cacheCreateTokens;
  if (!Number.isSafeInteger(target.totalTokens)) throw new UsageQueryError('usage_totals_overflow', 503);
  target.records++;
  if (delta.costCny !== null) {
    target.costCny = (target.costCny ?? 0) + delta.costCny;
    if (!Number.isFinite(target.costCny)) throw new UsageQueryError('usage_totals_overflow', 503);
    target.pricedRecords++;
  }
}

function group(map: Map<string, UsageGroup>, id: string): UsageGroup {
  let row = map.get(id);
  if (!row) { row = { id, ...emptyUsageTotals() }; map.set(id, row); }
  return row;
}

type AgentProviderGroup = UsageGroup & { bot: string; cliId: string; provider: string };

function groupAgentProvider(
  map: Map<string, AgentProviderGroup>,
  bot: string,
  cliId: string,
  provider: string,
): AgentProviderGroup {
  const id = JSON.stringify([bot, cliId, provider]);
  let row = map.get(id);
  if (!row) { row = { id, bot, cliId, provider, ...emptyUsageTotals() }; map.set(id, row); }
  return row;
}

type CallerGroupState = UsageGroup & {
  name: string;
  openIds: Set<string>;
  sessions: Set<string>;
  bots: Set<string>;
};

function groupCaller(
  map: Map<string, CallerGroupState>,
  caller: ResolvedUsageCaller,
): CallerGroupState {
  let row = map.get(caller.id);
  if (!row) {
    row = {
      id: caller.id,
      name: caller.name,
      openIds: new Set<string>(),
      sessions: new Set<string>(),
      bots: new Set<string>(),
      ...emptyUsageTotals(),
    };
    map.set(caller.id, row);
  }
  if (caller.name && !row.name) row.name = caller.name;
  if (caller.openId) row.openIds.add(caller.openId);
  return row;
}

type SessionCallerStat = { tokens: number; records: number; name: string };
type SessionModelStat = { tokens: number; records: number };

function pickPrimarySessionCaller(
  stats: Map<string, SessionCallerStat> | undefined,
): { id: string; name: string; count: number } {
  if (!stats || stats.size === 0) return { id: '', name: '', count: 0 };
  const attributed = [...stats.entries()].filter(([id]) => id !== '');
  const pool = attributed.length > 0 ? attributed : [...stats.entries()];
  pool.sort((a, b) =>
    b[1].tokens - a[1].tokens
    || b[1].records - a[1].records
    || a[0].localeCompare(b[0]),
  );
  const [bestId, bestStat] = pool[0]!;
  return { id: bestId, name: bestStat.name, count: attributed.length };
}

function pickPrimarySessionModel(
  stats: Map<string, SessionModelStat> | undefined,
): string | undefined {
  if (!stats || stats.size === 0) return undefined;
  let bestModel: string | undefined;
  let bestTokens = -1;
  let bestRecords = -1;
  for (const [model, stat] of stats) {
    if (!model) continue;
    if (
      bestModel === undefined
      || stat.tokens > bestTokens
      || (stat.tokens === bestTokens && (
        stat.records > bestRecords
        || (stat.records === bestRecords && model.localeCompare(bestModel) < 0)
      ))
    ) {
      bestModel = model;
      bestTokens = stat.tokens;
      bestRecords = stat.records;
    }
  }
  return bestModel;
}

function dateBucket(formatter: Intl.DateTimeFormat, ms: number): string {
  const p = formatter.formatToParts(ms);
  const get = (key: string) => p.find(x => x.type === key)!.value.padStart(key === 'year' ? 4 : 2, '0');
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function resolveCandidateDirs(options: { ledgerDir?: string; ledgerDirs?: readonly string[] }): string[] {
  const raw = options.ledgerDirs !== undefined
    ? options.ledgerDirs
    : options.ledgerDir !== undefined
      ? [options.ledgerDir]
      : defaultLedgerReadDirs();
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const dir of raw) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const resolved = resolve(trimmed);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    dirs.push(resolved);
  }
  return dirs;
}

/** Validated, time-filtered, deduplicated ledger settlement sample. Not an
 * upstream model request: one delta may aggregate several calls. */
export interface UsageLedgerSample {
 recordId:string;ts:number;sessionId:string;bot:string;model:string;
 inputTokens:number;outputTokens:number;cacheReadTokens:number;cacheCreateTokens:number;costCny:number|null;
}
export async function queryUsageLedger(
  queryInput: UsageQuery,
  options: {
    ledgerDir?: string;
    ledgerDirs?: readonly string[];
    now?: Date;
    onSample?: (sample: UsageLedgerSample) => void;
    resolveCaller?: UsageCallerResolver;
  } = {},
): Promise<UsageReport> {
  const query = validateUsageQuery(queryInput);
  const from = instant(query.from), to = instant(query.to);
  const snapshotAt = (options.now ?? new Date()).getTime();
  const rateEnd = Math.min(to, snapshotAt);
  const metrics = new UsageMetricsAccumulator();
  const candidateDirs = resolveCandidateDirs(options);
  const resolveCaller: UsageCallerResolver = options.resolveCaller
    ?? ((_bot, openId) => ({ id: openId, name: '', openId }));
  const report: UsageReport = {
    query, generatedAt: new Date(snapshotAt).toISOString(),
    summary: emptyUsageTotals(), metrics: emptyUsageMetrics(new Date(rateEnd).toISOString()),
    trend: [], bots: [], clis: [], providers: [], botProviders: [], models: [], callers: [], sessions: [], sessionCount: 0,
    options: { bots: [], clis: [], providers: [], models: [], callers: [] },
    coverage: {
      ledgerMissing: false, filesRead: 0, invalidRecords: 0,
      duplicateRecords: 0, futureRecords: 0, firstRecordAt: null, lastRecordAt: null,
    },
  };
  const fromDay = new Date(from).toISOString().slice(0, 10);
  const toDay = new Date(to - 1).toISOString().slice(0, 10);
  const files: string[] = [];
  const seenRealDirs = new Set<string>();
  let existingDirs = 0;
  for (const dir of candidateDirs) {
    let realDir: string;
    try { realDir = await realpath(dir); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new UsageQueryError('usage_ledger_unavailable', 503);
    }
    if (seenRealDirs.has(realDir)) continue;
    seenRealDirs.add(realDir);
    let names: string[];
    try { names = await readdir(realDir); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new UsageQueryError('usage_ledger_unavailable', 503);
    }
    existingDirs++;
    const matched = names
      .filter(n => /^usage-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n) && n.slice(6, 16) >= fromDay && n.slice(6, 16) <= toDay)
      .sort();
    for (const name of matched) files.push(join(realDir, name));
  }
  if (existingDirs === 0) {
    report.coverage.ledgerMissing = true;
    return report;
  }

  const formatter = new Intl.DateTimeFormat('en', { timeZone: query.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const trend = new Map<string, UsageGroup>();
  const bots = new Map<string, UsageGroup>();
  const clis = new Map<string, UsageGroup>();
  const providers = new Map<string, UsageGroup>();
  const botProviders = new Map<string, AgentProviderGroup>();
  const models = new Map<string, UsageGroup>();
  const callers = new Map<string, CallerGroupState>();
  const sessions = new Map<string, UsageSession>();
  const sessionTitleTs = new Map<string, number>();
  const sessionFirstTs = new Map<string, number>();
  const sessionLastTs = new Map<string, number>();
  const sessionPeakTokens = new Map<string, number>();
  const sessionModels = new Map<string, Map<string, SessionModelStat>>();
  const sessionCallers = new Map<string, Map<string, SessionCallerStat>>();
  const botOptions = new Set<string>(), cliOptions = new Set<string>();
  const providerOptions = new Set<string>(), modelOptions = new Set<string>();
  const callerOptions = new Map<string, string>();
  // Identity resolution hits the filesystem (stat per identity/person file) and
  // a single caller can appear in hundreds of thousands of ledger records. Memoize
  // per query on the normalized (bot, openId) pair so repeated records resolve
  // once; negative results are cached too. Cross-query freshness stays with the
  // resolver's mtime caches.
  const resolvedCallerCache = new Map<string, ResolvedUsageCaller>();
  const seen = new Set<string>();
  let bytes = 0, lines = 0, first: number | null = null, last: number | null = null;
  const deadline = Date.now() + 15000;
  for (const path of files) {
    let size: number;
    try { const info = await stat(path); if (!info.isFile()) throw new Error('not_file'); size = info.size; }
    catch { throw new UsageQueryError('usage_ledger_unavailable', 503); }
    bytes += size;
    if (size > MAX_FILE_BYTES || bytes > MAX_QUERY_BYTES) throw new UsageQueryError('usage_ledger_too_large', 503);
    report.coverage.filesRead++;
    if (!size) continue;
    // Bound each read to its initial size, even while the daemon appends.
    const input = createReadStream(path, { end: size - 1 });
    const reader = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of reader) {
        if (++lines > MAX_RECORDS || Date.now() > deadline) throw new UsageQueryError('usage_ledger_too_large', 503);
        if (!line.trim()) continue;
        let raw: unknown;
        try { raw = JSON.parse(line); } catch { report.coverage.invalidRecords++; continue; }
        const delta = normalizeRecord(raw);
        if (delta === 'ownership' || delta === 'reset' || delta === 'checkpoint') continue;
        if (!delta) { report.coverage.invalidRecords++; continue; }
        if (delta.ts < from || delta.ts >= to) continue;
        if (delta.ts > snapshotAt) { report.coverage.futureRecords++; continue; }
        // Include bot in the dedup key to preserve independent daemon partitions.
        const key = `${delta.bot}\0${delta.recordId}`;
        if (seen.has(key)) { report.coverage.duplicateRecords++; continue; }
        seen.add(key);
        if (delta.bot) botOptions.add(delta.bot);
        if (delta.cliId) cliOptions.add(delta.cliId);
        const callerCacheKey = `${delta.bot}\0${delta.callerOpenId}`;
        let resolvedCaller = resolvedCallerCache.get(callerCacheKey);
        if (!resolvedCaller) {
          resolvedCaller = resolveCaller(delta.bot, delta.callerOpenId);
          resolvedCallerCache.set(callerCacheKey, resolvedCaller);
        }
        if (resolvedCaller.id) {
          const prevName = callerOptions.get(resolvedCaller.id);
          if (prevName === undefined || (!prevName && resolvedCaller.name)) {
            callerOptions.set(resolvedCaller.id, resolvedCaller.name);
          }
        }
        const attributed: AttributedPart[] = delta.models
          ? delta.models.map(model => ({ ...delta, ...model }))
          : [delta];
        for (const part of attributed) {
          if (part.model) modelOptions.add(part.model);
          if (part.provider) providerOptions.add(part.provider);
        }
        if (query.bot && delta.bot !== query.bot) continue;
        if (query.cliId && delta.cliId !== query.cliId) continue;
        if (query.caller && resolvedCaller.id !== query.caller && delta.callerOpenId !== query.caller) continue;
        const hasPartFilter = Boolean(query.provider || query.model);
        const matchedParts = hasPartFilter
          ? attributed.filter(part => (!query.provider || part.provider === query.provider)
            && (!query.model || part.model === query.model))
          : attributed;
        if (matchedParts.length === 0) continue;
        const selected = matchedParts.length === attributed.length ? delta : combineParts(delta, matchedParts);
        options.onSample?.({recordId:selected.recordId,ts:selected.ts,sessionId:selected.sessionId,bot:selected.bot,model:selected.model,
          inputTokens:selected.inputTokens,outputTokens:selected.outputTokens,cacheReadTokens:selected.cacheReadTokens,cacheCreateTokens:selected.cacheCreateTokens,costCny:selected.costCny});
        add(report.summary, selected);
        metrics.add(selected);
        add(group(trend, dateBucket(formatter, delta.ts)), selected);
        add(group(bots, delta.bot), selected);
        add(group(clis, delta.cliId), selected);
        // Group matched parts by provider so a multi-model turn on one provider
        // increments that provider's record counter once and preserves fail-closed cost.
        const partsByProvider = new Map<string, AttributedPart[]>();
        for (const part of matchedParts) {
          add(group(models, part.model), part);
          let bucket = partsByProvider.get(part.provider);
          if (!bucket) { bucket = []; partsByProvider.set(part.provider, bucket); }
          bucket.push(part);
        }
        for (const [providerName, groupParts] of partsByProvider) {
          const providerDelta = groupParts.length === attributed.length
            ? delta
            : combineParts(delta, groupParts);
          add(group(providers, providerName), providerDelta);
          add(groupAgentProvider(botProviders, delta.bot, delta.cliId, providerName), providerDelta);
        }
        const sessionKey = `${delta.bot}\0${delta.sessionId}`;
        const callerRow = groupCaller(callers, resolvedCaller);
        callerRow.sessions.add(sessionKey);
        if (delta.bot) callerRow.bots.add(delta.bot);
        add(callerRow, selected);

        let session = sessions.get(sessionKey);
        if (!session) { session = { id: delta.sessionId, bot: delta.bot, title: delta.title, ...emptyUsageTotals() }; sessions.set(sessionKey, session); }
        if (delta.title && delta.ts >= (sessionTitleTs.get(sessionKey) ?? -Infinity)) {
          session.title = delta.title;
          sessionTitleTs.set(sessionKey, delta.ts);
        }
        const prevFirstTs = sessionFirstTs.get(sessionKey);
        if (prevFirstTs === undefined || delta.ts < prevFirstTs) {
          sessionFirstTs.set(sessionKey, delta.ts);
        }
        const prevLastTs = sessionLastTs.get(sessionKey);
        if (prevLastTs === undefined || delta.ts > prevLastTs) {
          sessionLastTs.set(sessionKey, delta.ts);
        }
        const selectedTokens = selected.inputTokens + selected.outputTokens + selected.cacheReadTokens + selected.cacheCreateTokens;
        const prevPeakTokens = sessionPeakTokens.get(sessionKey);
        if (prevPeakTokens === undefined || selectedTokens > prevPeakTokens) {
          sessionPeakTokens.set(sessionKey, selectedTokens);
        }
        let smMap = sessionModels.get(sessionKey);
        for (const part of matchedParts) {
          if (!part.model) continue;
          if (!smMap) { smMap = new Map(); sessionModels.set(sessionKey, smMap); }
          const partTokens = part.inputTokens + part.outputTokens + part.cacheReadTokens + part.cacheCreateTokens;
          const smStat = smMap.get(part.model);
          if (smStat) {
            smStat.tokens += partTokens;
            smStat.records += 1;
          } else {
            smMap.set(part.model, { tokens: partTokens, records: 1 });
          }
        }
        let scMap = sessionCallers.get(sessionKey);
        if (!scMap) { scMap = new Map(); sessionCallers.set(sessionKey, scMap); }
        const scStat = scMap.get(resolvedCaller.id);
        if (scStat) {
          scStat.tokens += selectedTokens;
          scStat.records += 1;
          if (!scStat.name && resolvedCaller.name) scStat.name = resolvedCaller.name;
        } else {
          scMap.set(resolvedCaller.id, { tokens: selectedTokens, records: 1, name: resolvedCaller.name });
        }
        add(session, selected);
        first = first === null ? delta.ts : Math.min(first, delta.ts);
        last = last === null ? delta.ts : Math.max(last, delta.ts);
      }
    } catch (error) {
      if (error instanceof UsageQueryError) throw error;
      throw new UsageQueryError('usage_ledger_unavailable', 503);
    } finally { reader.close(); input.destroy(); }
  }
  // Fill calendar-day gaps without assuming a day is always 24 hours locally.
  const firstDay = dateBucket(formatter, from), lastDay = dateBucket(formatter, to - 1);
  for (let ms = Date.parse(`${firstDay}T00:00:00Z`); new Date(ms).toISOString().slice(0, 10) <= lastDay; ms += DAY) {
    const key = new Date(ms).toISOString().slice(0, 10);
    group(trend, key);
  }
  const ranked = <T extends UsageGroup>(values: Iterable<T>): T[] => [...values].sort((a, b) => b.totalTokens - a.totalTokens || a.id.localeCompare(b.id));
  report.trend = [...trend.values()].sort((a, b) => a.id.localeCompare(b.id));
  const elapsedMinutes = Math.max(0, (rateEnd - from) / 60000);
  report.bots = ranked(bots.values()).map(row => usageBreakdown(row, elapsedMinutes));
  report.clis = ranked(clis.values()).map(row => usageBreakdown(row, elapsedMinutes));
  report.providers = ranked(providers.values()).map(row => usageBreakdown(row, elapsedMinutes));
  report.botProviders = ranked(botProviders.values()).map((row): UsageAgentProviderBreakdown => ({
    ...usageBreakdown(row, elapsedMinutes),
    bot: row.bot,
    cliId: row.cliId,
    provider: row.provider,
  }));
  report.models = ranked(models.values()).map(row => usageBreakdown(row, elapsedMinutes));
  report.callers = ranked(callers.values()).map((row): UsageCallerBreakdown => ({
    ...usageBreakdown(row, elapsedMinutes),
    name: row.name,
    openIds: [...row.openIds].sort(),
    sessionCount: row.sessions.size,
    botCount: row.bots.size,
  }));
  for (const [sessionKey, session] of sessions) {
    const primary = pickPrimarySessionCaller(sessionCallers.get(sessionKey));
    session.primaryCallerId = primary.id;
    session.primaryCallerName = primary.name;
    session.callerCount = primary.count;
    const primaryModel = pickPrimarySessionModel(sessionModels.get(sessionKey));
    if (primaryModel !== undefined) session.primaryModel = primaryModel;
    const peakTokens = sessionPeakTokens.get(sessionKey);
    if (peakTokens !== undefined) session.peakEventTokens = peakTokens;
    const firstTs = sessionFirstTs.get(sessionKey);
    const lastTs = sessionLastTs.get(sessionKey);
    if (firstTs !== undefined) session.firstActiveAt = new Date(firstTs).toISOString();
    if (lastTs !== undefined) session.lastActiveAt = new Date(lastTs).toISOString();
    if (firstTs !== undefined && lastTs !== undefined) {
      session.activeSpanMs = Math.max(0, lastTs - firstTs);
    }
  }
  report.sessions = ranked(sessions.values()).slice(0, 100); report.sessionCount = sessions.size;
  report.metrics = metrics.finish(report.summary, report.sessionCount, from, rateEnd);
  report.options = {
    bots: [...botOptions].sort(),
    clis: [...cliOptions].sort(),
    providers: [...providerOptions].sort(),
    models: [...modelOptions].sort(),
    callers: [...callerOptions.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id) || a.id.localeCompare(b.id)),
  };
  report.coverage.firstRecordAt = first === null ? null : new Date(first).toISOString();
  report.coverage.lastRecordAt = last === null ? null : new Date(last).toISOString();
  return report;
}

/** Coalesce refreshes and cap cached filter variants; never mutate the ledger. */
export function createUsageAnalytics(
  ledgerDir?: string | readonly string[],
  options: { resolveCaller?: UsageCallerResolver } = {},
): (query: UsageQuery) => Promise<UsageReport> {
  const cache = new Map<string, { expires: number; result: Promise<UsageReport> }>();
  return queryInput => {
    const query = validateUsageQuery(queryInput);
    const dirs = Array.isArray(ledgerDir)
      ? resolveCandidateDirs({ ledgerDirs: ledgerDir })
      : typeof ledgerDir === 'string'
        ? resolveCandidateDirs({ ledgerDir })
        : defaultLedgerReadDirs();
    const key = JSON.stringify([query, dirs]);
    const old = cache.get(key);
    if (old && old.expires > Date.now()) return old.result;
    if (cache.size >= 16) cache.delete(cache.keys().next().value!);
    const result = queryUsageLedger(query, {
      ledgerDirs: dirs,
      ...(options.resolveCaller ? { resolveCaller: options.resolveCaller } : {}),
    }).catch(error => { cache.delete(key); throw error; });
    cache.set(key, { expires: Date.now() + 5000, result });
    return result;
  };
}

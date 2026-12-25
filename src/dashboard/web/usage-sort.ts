import type {
  UsageAgentProviderBreakdown,
  UsageBreakdown,
  UsageCallerBreakdown,
  UsageSession,
} from '../usage-types.js';

export type SortDirection = 'asc' | 'desc';

export interface SortState<K extends string> {
  key: K;
  dir: SortDirection;
}

export type BreakdownSortKey =
  | 'name'
  | 'prompt'
  | 'output'
  | 'cacheRead'
  | 'totalTokens'
  | 'averageTpm'
  | 'cacheReadShare'
  | 'costCny';

export type AgentProviderSortKey =
  | 'bot'
  | 'cliId'
  | 'provider'
  | 'prompt'
  | 'output'
  | 'cacheRead'
  | 'totalTokens'
  | 'averageTpm'
  | 'cacheReadShare'
  | 'costCny';

export type CallerSortKey = BreakdownSortKey | 'sessionCount';

export type SessionSortKey = 'session' | 'caller' | 'bot' | 'totalTokens' | 'records';

export interface SessionCallerCluster {
  callerId: string;
  callerName: string;
  totalTokens: number;
  records: number;
  sessionCount: number;
  sessions: UsageSession[];
}

const textCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function promptTokens(row: Pick<UsageBreakdown, 'inputTokens' | 'cacheReadTokens' | 'cacheCreateTokens'>): number {
  return row.inputTokens + row.cacheReadTokens + row.cacheCreateTokens;
}

function compareText(a: string, b: string, dir: SortDirection, emptyLast = true): number {
  const aEmpty = !a.trim();
  const bEmpty = !b.trim();
  if (emptyLast && aEmpty !== bEmpty) return aEmpty ? 1 : -1;
  const cmp = textCollator.compare(a, b);
  return dir === 'asc' ? cmp : -cmp;
}

function compareNullableNumber(a: number | null | undefined, b: number | null | undefined, dir: SortDirection): number {
  const aNull = a === null || a === undefined || !Number.isFinite(a);
  const bNull = b === null || b === undefined || !Number.isFinite(b);
  if (aNull !== bNull) return aNull ? 1 : -1;
  if (aNull && bNull) return 0;
  const diff = (a as number) - (b as number);
  return dir === 'asc' ? diff : -diff;
}

export function toggleSort<K extends string>(
  current: SortState<K>,
  nextKey: K,
  textKeys: ReadonlySet<K>,
): SortState<K> {
  if (current.key === nextKey) {
    return { key: nextKey, dir: current.dir === 'desc' ? 'asc' : 'desc' };
  }
  return { key: nextKey, dir: textKeys.has(nextKey) ? 'asc' : 'desc' };
}

export function sortUsageBreakdowns(
  rows: readonly UsageBreakdown[],
  sort: SortState<BreakdownSortKey>,
  label: (id: string) => string,
): UsageBreakdown[] {
  return [...rows].sort((a, b) => {
    let cmp = 0;
    switch (sort.key) {
      case 'name':
        cmp = compareText(a.id ? label(a.id) : '', b.id ? label(b.id) : '', sort.dir);
        break;
      case 'prompt':
        cmp = compareNullableNumber(promptTokens(a), promptTokens(b), sort.dir);
        break;
      case 'output':
        cmp = compareNullableNumber(a.outputTokens, b.outputTokens, sort.dir);
        break;
      case 'cacheRead':
        cmp = compareNullableNumber(a.cacheReadTokens, b.cacheReadTokens, sort.dir);
        break;
      case 'totalTokens':
        cmp = compareNullableNumber(a.totalTokens, b.totalTokens, sort.dir);
        break;
      case 'averageTpm':
        cmp = compareNullableNumber(a.averageTpm, b.averageTpm, sort.dir);
        break;
      case 'cacheReadShare':
        cmp = compareNullableNumber(a.cacheReadShare, b.cacheReadShare, sort.dir);
        break;
      case 'costCny':
        cmp = compareNullableNumber(a.costCny, b.costCny, sort.dir);
        break;
    }
    return cmp || b.totalTokens - a.totalTokens || textCollator.compare(a.id, b.id);
  });
}

export function sortAgentProviders(
  rows: readonly UsageAgentProviderBreakdown[],
  sort: SortState<AgentProviderSortKey>,
  botName: (id: string) => string,
): UsageAgentProviderBreakdown[] {
  return [...rows].sort((a, b) => {
    let cmp = 0;
    switch (sort.key) {
      case 'bot':
        cmp = compareText(a.bot ? botName(a.bot) : '', b.bot ? botName(b.bot) : '', sort.dir);
        break;
      case 'cliId':
        cmp = compareText(a.cliId, b.cliId, sort.dir);
        break;
      case 'provider':
        cmp = compareText(a.provider, b.provider, sort.dir);
        break;
      case 'prompt':
        cmp = compareNullableNumber(promptTokens(a), promptTokens(b), sort.dir);
        break;
      case 'output':
        cmp = compareNullableNumber(a.outputTokens, b.outputTokens, sort.dir);
        break;
      case 'cacheRead':
        cmp = compareNullableNumber(a.cacheReadTokens, b.cacheReadTokens, sort.dir);
        break;
      case 'totalTokens':
        cmp = compareNullableNumber(a.totalTokens, b.totalTokens, sort.dir);
        break;
      case 'averageTpm':
        cmp = compareNullableNumber(a.averageTpm, b.averageTpm, sort.dir);
        break;
      case 'cacheReadShare':
        cmp = compareNullableNumber(a.cacheReadShare, b.cacheReadShare, sort.dir);
        break;
      case 'costCny':
        cmp = compareNullableNumber(a.costCny, b.costCny, sort.dir);
        break;
    }
    return cmp || b.totalTokens - a.totalTokens || textCollator.compare(a.id, b.id);
  });
}

export function sortUsageCallers(
  rows: readonly UsageCallerBreakdown[],
  sort: SortState<CallerSortKey>,
): UsageCallerBreakdown[] {
  return [...rows].sort((a, b) => {
    let cmp = 0;
    switch (sort.key) {
      case 'name':
        cmp = compareText(a.name || a.id, b.name || b.id, sort.dir);
        break;
      case 'sessionCount':
        cmp = compareNullableNumber(a.sessionCount, b.sessionCount, sort.dir);
        break;
      case 'prompt':
        cmp = compareNullableNumber(promptTokens(a), promptTokens(b), sort.dir);
        break;
      case 'output':
        cmp = compareNullableNumber(a.outputTokens, b.outputTokens, sort.dir);
        break;
      case 'cacheRead':
        cmp = compareNullableNumber(a.cacheReadTokens, b.cacheReadTokens, sort.dir);
        break;
      case 'totalTokens':
        cmp = compareNullableNumber(a.totalTokens, b.totalTokens, sort.dir);
        break;
      case 'averageTpm':
        cmp = compareNullableNumber(a.averageTpm, b.averageTpm, sort.dir);
        break;
      case 'cacheReadShare':
        cmp = compareNullableNumber(a.cacheReadShare, b.cacheReadShare, sort.dir);
        break;
      case 'costCny':
        cmp = compareNullableNumber(a.costCny, b.costCny, sort.dir);
        break;
    }
    return cmp || b.totalTokens - a.totalTokens || textCollator.compare(a.id, b.id);
  });
}

export function sortUsageSessions(
  rows: readonly UsageSession[],
  sort: SortState<SessionSortKey>,
  botName: (id: string) => string,
): UsageSession[] {
  return [...rows].sort((a, b) => {
    let cmp = 0;
    switch (sort.key) {
      case 'session':
        cmp = compareText(a.title || a.id, b.title || b.id, sort.dir);
        break;
      case 'caller':
        cmp = compareText(
          a.primaryCallerName || a.primaryCallerId || '',
          b.primaryCallerName || b.primaryCallerId || '',
          sort.dir,
        );
        break;
      case 'bot':
        cmp = compareText(a.bot ? botName(a.bot) : '', b.bot ? botName(b.bot) : '', sort.dir);
        break;
      case 'totalTokens':
        cmp = compareNullableNumber(a.totalTokens, b.totalTokens, sort.dir);
        break;
      case 'records':
        cmp = compareNullableNumber(a.records, b.records, sort.dir);
        break;
    }
    return cmp || b.totalTokens - a.totalTokens || textCollator.compare(a.id, b.id);
  });
}

/** Group sessions by their primary dialogue user (clustered natural person) and
 *  order both clusters and member sessions according to the active sort key. */
export function clusterSessionsByCaller(
  rows: readonly UsageSession[],
  sort: SortState<SessionSortKey>,
  botName: (id: string) => string,
): SessionCallerCluster[] {
  const byCaller = new Map<string, SessionCallerCluster>();
  for (const session of rows) {
    const callerId = session.primaryCallerId ?? '';
    const callerName = session.primaryCallerName ?? '';
    let cluster = byCaller.get(callerId);
    if (!cluster) {
      cluster = {
        callerId,
        callerName,
        totalTokens: 0,
        records: 0,
        sessionCount: 0,
        sessions: [],
      };
      byCaller.set(callerId, cluster);
    }
    if (!cluster.callerName && callerName) cluster.callerName = callerName;
    cluster.totalTokens += session.totalTokens;
    cluster.records += session.records;
    cluster.sessionCount += 1;
    cluster.sessions.push(session);
  }

  const innerSort: SortState<SessionSortKey> = sort.key === 'caller'
    ? { key: 'totalTokens', dir: 'desc' }
    : sort;
  const clusters = [...byCaller.values()];
  for (const cluster of clusters) {
    cluster.sessions = sortUsageSessions(cluster.sessions, innerSort, botName);
  }

  return clusters.sort((a, b) => {
    let cmp = 0;
    if (sort.key === 'caller') {
      cmp = compareText(a.callerName || a.callerId, b.callerName || b.callerId, sort.dir);
    } else if (sort.key === 'records') {
      cmp = compareNullableNumber(a.records, b.records, sort.dir);
    } else if (sort.key === 'totalTokens') {
      cmp = compareNullableNumber(a.totalTokens, b.totalTokens, sort.dir);
    } else {
      cmp = b.totalTokens - a.totalTokens;
    }
    return cmp || b.totalTokens - a.totalTokens || textCollator.compare(a.callerId, b.callerId);
  });
}

/** Browser-safe contract for the read-only, host-local usage report. */
export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  totalTokens: number;
  records: number;
  /** Sum of priced records only; null when none of the records are priced. */
  costCny: number | null;
  pricedRecords: number;
}

export interface UsageGroup extends UsageTotals {
  id: string;
}

export interface UsageSession extends UsageGroup {
  bot: string;
  title: string;
  /** Clustered person ID with the highest token consumption in this session (empty when unattributed). */
  primaryCallerId?: string;
  /** Resolved display name for primaryCallerId, if available. */
  primaryCallerName?: string;
  /** Count of distinct attributed dialogue users in this session. */
  callerCount?: number;
  /** Model name with the highest attributed token consumption in this session (omitted when unattributed). */
  primaryModel?: string;
  /** Maximum total tokens consumed by a single matched ledger record in this session. */
  peakEventTokens?: number;
  /** Earliest ledger settlement timestamp for this session in the queried window. */
  firstActiveAt?: string;
  /** Latest ledger settlement timestamp for this session in the queried window. */
  lastActiveAt?: string;
  /** Elapsed milliseconds between firstActiveAt and lastActiveAt (0 for single-record or same-instant sessions). */
  activeSpanMs?: number;
}

export interface UsageBreakdown extends UsageGroup {
  averageTpm: number | null;
  cacheReadShare: number | null;
}

export interface UsageAgentProviderBreakdown extends UsageBreakdown {
  bot: string;
  cliId: string;
  provider: string;
}

export interface UsageCallerBreakdown extends UsageBreakdown {
  /** Resolved human-readable display name from local identity cache, or empty when unknown. */
  name: string;
  /** Sorted distinct raw open_ids clustered into this person (cross-bot unionId merge). */
  openIds: string[];
  /** Distinct sessions this person triggered in the queried window. */
  sessionCount: number;
  /** Distinct bots this person interacted with in the queried window. */
  botCount: number;
}

export interface UsageCallerOption {
  id: string;
  name: string;
}

/** Rates describe ledger settlement times, not model generation speed. */
export interface UsageMetrics {
  rateWindowEnd: string;
  elapsedMinutes: number | null;
  activeMinutes: number;
  averageTpm: number | null;
  averageOutputTpm: number | null;
  activeMinuteAverageTpm: number | null;
  peakMinuteTpm: number | null;
  peakMinuteAt: string | null;
  tokensPerRecordMean: number | null;
  tokensPerRecordP50: number | null;
  tokensPerRecordP95: number | null;
  tokensPerRecordMax: number | null;
  tokensPerSessionMean: number | null;
  cacheReadShare: number | null;
  outputInputRatio: number | null;
  pricedTokenShare: number | null;
  costPerMillionTokens: number | null;
}

export interface UsageQuery {
  from: string;
  to: string;
  timeZone: string;
  bot?: string;
  cliId?: string;
  provider?: string;
  model?: string;
  caller?: string;
}

export interface UsageReport {
  query: UsageQuery;
  generatedAt: string;
  summary: UsageTotals;
  metrics: UsageMetrics;
  trend: UsageGroup[];
  bots: UsageBreakdown[];
  clis: UsageBreakdown[];
  providers: UsageBreakdown[];
  botProviders: UsageAgentProviderBreakdown[];
  models: UsageBreakdown[];
  callers?: UsageCallerBreakdown[];
  sessions: UsageSession[];
  sessionCount: number;
  options: {
    bots: string[];
    clis: string[];
    providers: string[];
    models: string[];
    callers?: UsageCallerOption[];
  };
  coverage: {
    ledgerMissing: boolean;
    filesRead: number;
    invalidRecords: number;
    duplicateRecords: number;
    futureRecords: number;
    firstRecordAt: string | null;
    lastRecordAt: string | null;
  };
}

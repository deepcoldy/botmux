export const PLUGIN_ID = 'cognition-compiler' as const;
export const PLUGIN_VERSION = '0.1.0' as const;
export const DEFAULT_PORT = 18792 as const;
export const DEFAULT_HOST = '127.0.0.1' as const;

export const WIKI_PAGE_TYPES = [
  'entity',
  'topic',
  'decision',
  'preference',
  'pattern',
] as const;
export type WikiPageType = (typeof WIKI_PAGE_TYPES)[number];

export const WIKI_PAGE_DIRS: Readonly<Record<WikiPageType, string>> = {
  entity: 'entities',
  topic: 'topics',
  decision: 'decisions',
  preference: 'preferences',
  pattern: 'patterns',
};

export const WIKI_DIR_TO_PAGE_TYPE: Readonly<Record<string, WikiPageType>> = {
  entities: 'entity',
  topics: 'topic',
  decisions: 'decision',
  preferences: 'preference',
  patterns: 'pattern',
};

export const WIKI_INBOX_KINDS = [
  'entity',
  'topic',
  'decision',
  'preference',
  'pattern',
  'human_feedback',
  'corrected',
] as const;
export type WikiInboxKind = (typeof WIKI_INBOX_KINDS)[number];

export type WikiTemplateId = 'team' | 'personal' | 'research';

export const PRIVACY_DOMAINS = ['team', 'personal', 'restricted'] as const;
export type PrivacyDomain = (typeof PRIVACY_DOMAINS)[number];

export const TRACE_MODES = ['oncall', 'general', 'unknown'] as const;
export type TraceMode = (typeof TRACE_MODES)[number];

export const TRUST_LEVELS = ['L0', 'L1', 'L2', 'L3'] as const;
export type TrustLevel = (typeof TRUST_LEVELS)[number];

export const OPEN_LOOP_KINDS = [
  'commitment',
  'question',
  'contradiction',
  'watch',
  'opportunity',
] as const;
export type OpenLoopKind = (typeof OPEN_LOOP_KINDS)[number];

export const OPEN_LOOP_STATUSES = [
  'watching',
  'nudged',
  'waiting_human',
  'escalated',
  'resolved',
  'dismissed',
] as const;
export type OpenLoopStatus = (typeof OPEN_LOOP_STATUSES)[number];

export const ACTIVE_OPEN_LOOP_STATUSES = [
  'watching',
  'nudged',
  'waiting_human',
  'escalated',
] as const;
export type ActiveOpenLoopStatus = (typeof ACTIVE_OPEN_LOOP_STATUSES)[number];

export type AttentionDeliveryChannel =
  | 'shadow'
  | 'digest'
  | 'live'
  | 'autonomous'
  | 'suppressed';

export const MICRO_FEEDBACK_VERDICTS = [
  'accepted',
  'snoozed',
  'dismissed_noisy',
  'corrected',
] as const;
export type MicroFeedbackVerdict = (typeof MICRO_FEEDBACK_VERDICTS)[number];

export const ACCEPTED_OBSERVATION_SOURCES = [
  'im.message',
  'vc.meeting',
  'schedule.run',
  'trigger.result',
  'trace.settled',
] as const;
export type AcceptedObservationSource = (typeof ACCEPTED_OBSERVATION_SOURCES)[number];

export interface OpenLoopRecord {
  schemaVersion: 1;
  loopId: string;
  wikiId?: string;
  privacyDomain?: PrivacyDomain;
  kind: OpenLoopKind;
  title: string;
  entities: string[];
  status: OpenLoopStatus;
  openedAt: string;
  updatedAt: string;
  dueAt?: string;
  lastEvidenceAt?: string;
  hypothesis?: string;
  evidenceRefs?: string[];
  lastNotifiedAt?: string;
  lastNotifiedHash?: string;
  snoozedUntil?: string;
}

export interface AttentionBudgetPolicy {
  trustLevel: TrustLevel;
  dailyNudgeCap: number;
  maxItemsPerDigest: number;
  quietHoursStart: number;
  quietHoursEnd: number;
  timezone: string;
  cooldownMinutes: number;
  snoozeMinutes: number;
  noisyDowngradeThreshold: number;
}

export interface AttentionBudgetDecision {
  allowed: boolean;
  delivery: AttentionDeliveryChannel;
  reason: string;
  deferToDigest: boolean;
  countsAgainstQuota: boolean;
}

export interface AttentionBudgetOverview {
  dailyNudgeCap: number;
  nudgesUsedToday: number;
  remainingNudges: number;
  inQuietHours: boolean;
  cooldownMinutes: number;
  consecutiveNoisy: number;
}

export interface AuditLogEntry {
  ts: string;
  event: string;
  from?: string;
  to?: string;
  reason: string;
  meta?: Record<string, string | number | boolean>;
}

export interface FeedbackIdempotencyRecord {
  status: 'pending' | 'applied';
  targetId: string;
  verdict: MicroFeedbackVerdict;
  source: 'card_action' | 'console';
  createdAt: string;
  updatedAt: string;
  appliedAt?: string;
  stateApplied: boolean;
  logAppended: boolean;
  inboxWritten: boolean;
  inboxFilename?: string;
  inboxWikiId?: string;
  inboxPrivacyDomain?: PrivacyDomain;
  snoozeMinutes?: number;
  correctionText?: string;
  resultTrustLevel?: TrustLevel;
  resultDowngraded?: boolean;
  resultConsecutiveNoisy?: number;
}

export interface PersistedState {
  schemaVersion: 1;
  trustLevel: TrustLevel;
  budgetDay: string;
  nudgesUsedToday: number;
  lastNudgeAt?: string;
  consecutiveNoisy: number;
  deferredCount: number;
  observations: {
    eventsIngested: number;
    eventsDeduplicated: number;
    droppedReported: number;
    lastDeliveryAt?: string;
  };
  traces: {
    lastIngestedAt?: string;
  };
  wikiStatus: Record<string, {
    lastCompiledAt?: string;
    lastLintAt?: string;
    lintStatus: 'pass' | 'fail' | 'unknown';
    lintErrorCount: number;
    lintWarningCount: number;
  }>;
  processedFeedbackKeys: string[];
  feedbackTransactions?: Record<string, FeedbackIdempotencyRecord>;
  auditLog: AuditLogEntry[];
}

export interface FeedbackLogEntry {
  ts: string;
  targetId: string;
  verdict: MicroFeedbackVerdict;
  source: 'card_action' | 'console';
  idempotencyKey?: string;
  snoozeMinutes?: number;
  hasCorrection: boolean;
  trustLevelAfter: TrustLevel;
  consecutiveNoisyAfter: number;
}

export interface WikiConfig {
  id: string;
  label: string;
  root: string;
  template: WikiTemplateId;
  strictPrivacy: boolean;
  indexMaxLines?: number;
  traceModes?: TraceMode[];
  allowedBusinessRepos?: string[];
}

export interface BusinessRepoConfig {
  name: string;
  root: string;
  skillGlobs: string[];
  knowledgeGlobs: string[];
}

export interface CompilerLlmConfig {
  baseUrl: string;
  model: string;
  apiKeyEnv: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface CompilerConfig {
  driver: 'heuristic' | 'http-llm' | 'mock';
  schedule?: {
    enabled: boolean;
    intervalMinutes: number;
  };
  llm?: CompilerLlmConfig;
}

export interface TokenSourceConfig {
  consoleToken?: string;
  consoleTokenFile?: string;
  observationsToken?: string;
  observationsTokenFile?: string;
  cardActionToken?: string;
  cardActionTokenFile?: string;
  telemetryToken?: string;
  telemetryTokenFile?: string;
}

export interface ResolvedTokens {
  consoleToken?: string;
  observationsToken?: string;
  cardActionToken?: string;
  telemetryToken?: string;
}

export interface PluginAuthConfig {
  requireForReads?: boolean;
}

export interface PluginConfig {
  host: string;
  port: number;
  stateDir: string;
  botmuxBin: string;
  botmuxArgs: string[];
  wikis: WikiConfig[];
  traceDirs: string[];
  traceHubDir: string;
  evalDir: string;
  evalModulePath?: string;
  evalThresholds?: Partial<EvalGateThresholds>;
  webDir?: string;
  businessRepos: BusinessRepoConfig[];
  compiler: CompilerConfig;
  budget: AttentionBudgetPolicy;
  tokens: TokenSourceConfig;
  auth?: PluginAuthConfig;
  requireRedactedImport?: boolean;
}

export interface WikiLintError {
  gate: string;
  file?: string;
  line?: number;
  message: string;
}

export interface WikiLintWarning {
  gate: string;
  file?: string;
  message: string;
}

export interface NormalizedLintReport {
  ok: boolean;
  errors: WikiLintError[];
  warnings: WikiLintWarning[];
  stats: {
    formalPages: number;
    indexedLinks: number;
    inboxNotes: number;
    indexLines: number;
  };
}

export interface WikiPageMeta {
  path: string;
  type: string;
  title: string;
  updated: string;
  summary: string;
  sources: string[];
  links: string[];
  bytes: number;
  lines: number;
}

export interface WikiInboxNoteItem {
  filename: string;
  relPath?: string;
  source?: string;
  entity?: string;
  kind?: string;
  title?: string;
  confidence?: string;
  createdAt?: string;
  content: string;
}

export interface WikiSummaryItem {
  id: string;
  label: string;
  template: WikiTemplateId;
  lintStatus: 'pass' | 'fail' | 'unknown';
  lintErrorCount: number;
  lintWarningCount: number;
  indexLines: number;
  indexMaxLines: number;
  indexBytes: number;
  pageCount: number;
  byType: Record<string, number>;
  pendingInboxNotes: number;
  lastCompiledAt?: string;
  revision?: string;
}

export interface WikiCommitItem {
  sha: string;
  shortSha: string;
  date: string;
  message: string;
  filesChanged: number;
  insertions: number;
  deletions: number;
}

export interface CompilerRunSummary {
  runId: string;
  wikiId: string;
  startedAt: string;
  finishedAt: string;
  dryRun: boolean;
  driver: string;
  status: 'completed' | 'rolled_back' | 'failed' | 'noop';
  tracesScanned: number;
  inboxConsumed: number;
  wikiPagesUpdated: number;
  wikiPagesCreated: number;
  skillProposalsCreated: number;
  openLoopsCreated: number;
  lintOk: boolean;
  commitSha?: string;
  summary: string;
  error?: string;
  warnings?: string[];
}

export type ProposalKind =
  | 'skill'
  | 'role'
  | 'business_skill'
  | 'business_knowledge'
  | 'wiki_policy';

export interface EvolutionProposal {
  proposalId: string;
  createdAt: string;
  status: 'pending' | 'approved' | 'rejected';
  wikiId?: string;
  privacyDomain?: PrivacyDomain;
  kind: ProposalKind;
  repoName?: string;
  targetPath: string;
  title: string;
  rationale: string;
  evidenceIds: string[];
  diff: string;
  beforeBytes: number;
  afterBytes: number;
  deltaBytes: number;
  deltaPct: number;
  bloatRisk: 'low' | 'medium' | 'high';
  evalGateStatus?: 'not_run' | 'pass' | 'fail';
  reviewedAt?: string;
  reviewNote?: string;
  patchPath?: string;
}

export interface BusinessRepoItem {
  path: string;
  kind: 'skill' | 'knowledge';
  title: string;
  lines: number;
  bytes: number;
  sha256: string;
  traceHits: number;
  status: 'active' | 'unused' | 'stale' | 'bloated';
}

export interface BusinessRepoSnapshot {
  name: string;
  skillsCount: number;
  knowledgeCount: number;
  bloatItems: number;
  coverage: number;
  items: BusinessRepoItem[];
}

export interface ExportedTraceRecord {
  traceId: string;
  sessionId: string;
  mode: TraceMode;
  scope: 'chat' | 'thread' | 'p2p';
  status: string;
  cliId?: string;
  chatRef: string;
  chatLabel?: string;
  contributor?: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string | null;
  turnCount: number;
  loadedSkills: string[];
  meta: Record<string, unknown>;
  origin?: Record<string, unknown> | null;
  summary?: Record<string, unknown> | null;
  events: Array<Record<string, unknown>>;
  metrics: {
    toolCallCount: number;
    errorCount: number;
    durationMs?: number;
    inputTokens?: number;
    outputTokens?: number;
  };
}

export interface TraceListItem {
  traceId: string;
  sessionId: string;
  mode: TraceMode;
  scope: 'chat' | 'thread' | 'p2p';
  status: string;
  cliId?: string;
  chatRef: string;
  chatLabel?: string;
  contributor: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string | null;
  turnCount: number;
  loadedSkills: string[];
  hasSummary: boolean;
  metrics: ExportedTraceRecord['metrics'];
}

export interface TraceBundleV1 {
  schemaVersion: 1;
  format: 'botmux-trace-bundle';
  exportedAt: string;
  contributor: string;
  redacted: boolean;
  traceCount: number;
  sha256: string;
  envelopeSha256?: string;
  traces: ExportedTraceRecord[];
}

export interface PluginObservationEvent {
  eventId: string;
  ts: string;
  source: AcceptedObservationSource;
  channelRef: {
    chatId?: string;
    meetingId?: string;
    scheduleId?: string;
    sessionId?: string;
  };
  actorRef?: {
    openId?: string;
    unionId?: string;
    isBot?: boolean;
  };
  kind: string;
  state: string;
  textPreview?: string;
  meta?: Record<string, string | number | boolean>;
}

export interface PluginObservationBatchEnvelope {
  schemaVersion: 1;
  deliveryId: string;
  larkAppId: string;
  sentAt: string;
  droppedSinceLastDelivery: number;
  events: PluginObservationEvent[];
}

export interface PluginMicroFeedbackPayload {
  schemaVersion: 1;
  verdict: MicroFeedbackVerdict;
  targetId: string;
  snoozeMinutes?: number;
  correctionText?: string;
  idempotencyKey: string;
}

export interface PluginCognitionHealthSnapshot {
  schemaVersion: 1;
  observedAt: number;
  trustLevel: TrustLevel;
  openLoops: {
    totalActive: number;
    byStatus: {
      watching: number;
      nudged: number;
      waiting_human: number;
      escalated: number;
    };
    overdueCount: number;
    topItems: Array<{
      loopId: string;
      kind: string;
      title: string;
      status: string;
      dueAt?: string;
    }>;
  };
  wikiHealth: {
    lintStatus: 'pass' | 'fail' | 'unknown';
    lintErrorCount: number;
    indexLines: number;
    indexBytes: number;
    pendingInboxNotes: number;
    lastCompiledAt?: string;
    revision?: string;
  };
  shadowMetrics: {
    windowDays: number;
    precisionRate?: number;
    quietDayFalseNudges?: number;
    dailyBudgetUsed: number;
    dailyBudgetLimit: number;
  };
  presence?: {
    mode: 'available' | 'focus' | 'meeting' | 'creative' | 'away' | 'unknown';
    deferringNudges: boolean;
    deferredCount?: number;
    updatedAt?: string;
  };
  observationStream?: {
    eventsIngested: number;
    eventsDeduplicated: number;
    droppedReported: number;
    lastDeliveryAt?: string;
  };
}

// ---- T4 Eval Module Interface (CONTRACT.md Section 4) ----

export interface EvalCase {
  caseId: string;
  schemaVersion: 1;
  createdAt: string;
  sourceTraceId: string;
  mode: TraceMode;
  title: string;
  tags: string[];
  difficulty: 'easy' | 'medium' | 'hard';
  inputSignal: string;
  keyEvidence: string[];
  expectedCheckpoints: Array<{
    id: string;
    description: string;
    requiredTerms?: string[];
    forbiddenTerms?: string[];
    weight: number;
  }>;
  referenceConclusion: string;
  baselineMetrics: {
    turnCount: number;
    toolCallCount: number;
    errorCount: number;
    durationMs?: number;
  };
  trustScore: number;
  feedbackVerdict?: MicroFeedbackVerdict;
}

export interface EvalGateThresholds {
  minAccuracyDelta: number;
  maxReworkRateDelta: number;
  maxTokenDeltaPct: number;
  maxIndexLines: number;
  maxSkillBloatPct: number;
  maxNoisyRate: number;
}

export interface EvalDimensionScore {
  accuracy: number;
  reworkRate: number;
  avgPromptTokens: number;
  avgToolSteps: number;
  wikiIndexLines: number;
  wikiPageCount: number;
  skillTotalBytes: number;
  noisyRate: number;
}

export interface EvalCaseComparison {
  caseId: string;
  title: string;
  mode: TraceMode;
  baselineScore: number;
  candidateScore: number;
  delta: number;
  matchedWikiPages: string[];
  matchedSkills: string[];
  baselineTokens: number;
  candidateTokens: number;
  status: 'improved' | 'unchanged' | 'regressed';
  checkpointResults: Array<{
    id: string;
    description: string;
    baselinePass: boolean;
    candidatePass: boolean;
  }>;
}

export interface EvalRunSummary {
  runId: string;
  createdAt: string;
  baselineLabel: string;
  candidateLabel: string;
  wikiId?: string;
  caseCount: number;
  gate: 'pass' | 'fail' | 'insufficient_data';
  gateReasons: string[];
  skillsCompared?: boolean;
  baseline: EvalDimensionScore;
  candidate: EvalDimensionScore;
  improved: number;
  unchanged: number;
  regressed: number;
}

export interface EvalRunResult extends EvalRunSummary {
  thresholds: EvalGateThresholds;
  comparisons: EvalCaseComparison[];
}

export interface TeamTraceAnalytics {
  generatedAt: string;
  totalTraces: number;
  byMode: { oncall: number; general: number; unknown?: number };
  byStatus: Record<string, number>;
  byContributor: Array<{
    contributor: string;
    count: number;
    avgTurns: number;
    avgTools: number;
    errorCount: number;
  }>;
  byDay: Array<{ date: string; oncall: number; general: number; unknown?: number }>;
  avgTurns: number;
  avgToolCalls: number;
  errorRate: number;
  topSkills: Array<{ skill: string; hits: number; avgTurns: number }>;
  uncoveredTraces: number;
  detourTraces: Array<{
    traceId: string;
    title: string;
    mode: string;
    turnCount: number;
    toolCallCount: number;
    errorCount: number;
  }>;
  topKeywords: Array<{ term: string; count: number }>;
  feedbackSummary: {
    accepted: number;
    snoozed: number;
    dismissed_noisy: number;
    corrected: number;
    noisyRate: number;
  };
}

export interface EvalSnapshotInput {
  indexLines: number;
  pages: Array<{ path: string; title: string; summary: string; content: string }>;
  skills: Array<{ name: string; bytes: number; content: string }>;
}

export interface EvalEngine {
  distillCase(
    trace: unknown,
    opts?: { feedbackVerdict?: string; correctionText?: string },
  ): EvalCase;
  listCases(): EvalCase[];
  saveCase(c: EvalCase): void;
  deleteCase(caseId: string): boolean;
  computeAnalytics(
    traces: unknown[],
    feedbackEvents?: Array<{ verdict: string }>,
  ): TeamTraceAnalytics;
  runBenchmark(input: {
    baselineLabel: string;
    candidateLabel: string;
    wikiId?: string;
    cases?: EvalCase[];
    baselineSnapshot: EvalSnapshotInput;
    candidateSnapshot: EvalSnapshotInput;
    noisyRate?: number;
    skillsCompared?: boolean;
  }): EvalRunResult;
  listRuns(): EvalRunSummary[];
  getRun(runId: string): EvalRunResult | null;
}

export interface DigestPreview {
  trustLevel: TrustLevel;
  allowed: boolean;
  delivery: AttentionDeliveryChannel;
  reason: string;
  cardJson: Record<string, unknown> | null;
  items: OpenLoopRecord[];
}

export interface CompilerWikiUpdate {
  path: string;
  title: string;
  type: WikiPageType;
  summary: string;
  body: string;
  sources: string[];
  mode: 'create' | 'merge' | 'replace';
}

export interface CompilerSkillProposalDraft {
  kind: ProposalKind;
  repoName?: string;
  targetPath: string;
  title: string;
  rationale: string;
  evidenceIds: string[];
  beforeContent: string;
  beforeBytes?: number;
  afterContent: string;
  diff?: string;
}

export interface CompilerOpenLoopDraft {
  kind: OpenLoopKind;
  title: string;
  entities: string[];
  hypothesis?: string;
  evidenceRefs: string[];
  dueAt?: string;
}

export interface CompilerDriverOutput {
  wikiUpdates: CompilerWikiUpdate[];
  skillProposals: CompilerSkillProposalDraft[];
  openLoops: CompilerOpenLoopDraft[];
  consumedInboxPaths: string[];
  processedTraceKeys: string[];
  summary: string;
  /** True when additional inputs remained outside this batch (not acknowledged; deferred to a later run) without triggering convergence on legitimately empty in-batch items. */
  hasMoreInput?: boolean;
  truncatedOrFiltered?: boolean;
}

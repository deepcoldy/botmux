/**
 * Shared types for the RSI Eval Engine & Team Trace Analytics module.
 *
 * Strictly aligned with `CONTRACT.md` Section 4 (`createEvalEngine` contract)
 * and Section 2.3 (`ExportedTraceRecord`). Pure erasable TypeScript ESM so
 * `tsc`, `esbuild`, `bun`, and Node 22+ compiled output all interoperate cleanly.
 */

export type EvalMode = 'oncall' | 'general' | 'unknown';

export type EvalDifficulty = 'easy' | 'medium' | 'hard';

export type EvalFeedbackVerdict =
  | 'accepted'
  | 'corrected'
  | 'snoozed'
  | 'dismissed_noisy';

export interface EvalCheckpoint {
  id: string;
  description: string;
  requiredTerms?: string[];
  forbiddenTerms?: string[];
  weight: number;
}

export interface EvalCase {
  caseId: string;
  schemaVersion: 1;
  createdAt: string;
  sourceTraceId: string;
  mode: EvalMode;
  title: string;
  tags: string[];
  difficulty: EvalDifficulty;
  inputSignal: string;
  keyEvidence: string[];
  expectedCheckpoints: EvalCheckpoint[];
  referenceConclusion: string;
  baselineMetrics: {
    turnCount: number;
    toolCallCount: number;
    errorCount: number;
    durationMs?: number;
  };
  /** 0..1 confidence in ground truth (higher when summary + zero errors or accepted/corrected feedback). */
  trustScore: number;
  feedbackVerdict?: EvalFeedbackVerdict;
}

export interface EvalGateThresholds {
  /** Minimum allowed accuracy delta (candidate - baseline), e.g. -0.02 (no regression > 2%). */
  minAccuracyDelta: number;
  /** Maximum allowed rework-rate delta (candidate - baseline), e.g. 0.05. */
  maxReworkRateDelta: number;
  /** Maximum allowed prompt-token increase in percent, e.g. 15. */
  maxTokenDeltaPct: number;
  /** Hard upper bound on L1 wiki index line count, e.g. 200. */
  maxIndexLines: number;
  /** Maximum allowed skill total byte increase in percent, e.g. 20. */
  maxSkillBloatPct: number;
  /** Maximum allowed micro-feedback noise rate (0..1), e.g. 0.25. */
  maxNoisyRate: number;
}

export const DEFAULT_EVAL_GATE_THRESHOLDS: Readonly<EvalGateThresholds> = Object.freeze({
  minAccuracyDelta: -0.02,
  maxReworkRateDelta: 0.05,
  maxTokenDeltaPct: 15,
  maxIndexLines: 200,
  maxSkillBloatPct: 20,
  maxNoisyRate: 0.25,
});

export interface EvalDimensionScore {
  accuracy: number;        // 0..1
  reworkRate: number;      // 0..1
  avgPromptTokens: number;
  avgToolSteps: number;
  wikiIndexLines: number;
  wikiPageCount: number;
  skillTotalBytes: number;
  noisyRate: number;       // 0..1
}

export interface EvalCheckpointResult {
  id: string;
  description: string;
  baselinePass: boolean;
  candidatePass: boolean;
}

export interface EvalCaseComparison {
  caseId: string;
  title: string;
  mode: EvalMode;
  baselineScore: number;
  candidateScore: number;
  delta: number;
  matchedWikiPages: string[];
  matchedSkills: string[];
  baselineTokens: number;
  candidateTokens: number;
  status: 'improved' | 'unchanged' | 'regressed';
  checkpointResults: EvalCheckpointResult[];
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
  /** Count of traces where `loadedSkills.length === 0`. */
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

/** Contract-compatible trace record shape (see CONTRACT.md Section 2.3). */
export interface ExportedTraceRecord {
  traceId: string;
  sessionId: string;
  mode: EvalMode;
  scope: 'chat' | 'thread' | 'p2p';
  status: string;
  cliId?: string;
  chatRef: string;
  chatLabel?: string;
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
  contributor?: string;
  feedbackVerdict?: string;
  correctionText?: string;
}

export interface EvalWikiPage {
  path: string;
  title: string;
  summary: string;
  content: string;
}

export interface EvalSkillDoc {
  name: string;
  bytes: number;
  content: string;
}

export interface EvalKnowledgeSnapshot {
  indexLines: number;
  pages: EvalWikiPage[];
  skills: EvalSkillDoc[];
}

export interface ReplayScorerContext {
  side: 'baseline' | 'candidate';
  evalCase: EvalCase;
  snapshot: EvalKnowledgeSnapshot;
  retrievedPages: EvalWikiPage[];
  retrievedSkills: EvalSkillDoc[];
  assembledContext: string;
  estimatedTokens: number;
  deterministicScore: number;
  deterministicCheckpoints: Array<{ id: string; pass: boolean }>;
}

export interface ReplayScorerOutput {
  score: number;
  checkpointResults?: Record<string, boolean>;
  promptTokens?: number;
  toolSteps?: number;
  rework?: boolean;
}

/**
 * Optional scoring hook reserved for future LLM-as-judge or model replay.
 * Synchronous `runBenchmark` accepts only synchronous return values; use
 * `runBenchmarkAsync` when the scorer returns a Promise.
 */
export type ReplayScorer = (
  ctx: ReplayScorerContext,
) => ReplayScorerOutput | Promise<ReplayScorerOutput>;

export interface DistillCaseOptions {
  feedbackVerdict?: string;
  correctionText?: string;
  createdAt?: string;
}

export interface EvalBenchmarkInput {
  baselineLabel: string;
  candidateLabel: string;
  wikiId?: string;
  cases?: EvalCase[];
  baselineSnapshot: EvalKnowledgeSnapshot;
  candidateSnapshot: EvalKnowledgeSnapshot;
  noisyRate?: number;
  skillsCompared?: boolean;
  thresholds?: Partial<EvalGateThresholds>;
  replayScorer?: ReplayScorer;
  createdAt?: string;
}

export interface EvalFeedbackEvent {
  verdict: string;
}

export interface EvalEngineOptions {
  evalDir: string;
  thresholds?: Partial<EvalGateThresholds>;
  replayScorer?: ReplayScorer;
}

export interface EvalEngine {
  distillCase(trace: unknown, opts?: DistillCaseOptions): EvalCase;
  listCases(): EvalCase[];
  saveCase(c: EvalCase): void;
  deleteCase(caseId: string): boolean;
  computeAnalytics(traces: unknown[], feedbackEvents?: EvalFeedbackEvent[]): TeamTraceAnalytics;
  runBenchmark(input: EvalBenchmarkInput): EvalRunResult;
  runBenchmarkAsync(input: EvalBenchmarkInput): Promise<EvalRunResult>;
  listRuns(): EvalRunSummary[];
  getRun(runId: string): EvalRunResult | null;
}

/**
 * Public entrypoint for the Cognition Compiler Plugin's RSI Eval Engine and
 * Team Trace Analytics module.
 *
 * Strictly aligns with `CONTRACT.md` Section 4 (`createEvalEngine`).
 */

import { computeAnalytics } from './analytics.js';
import {
  evaluateGate,
  resolveThresholds,
  runBenchmark,
  runBenchmarkAsync,
} from './benchmark.js';
import { distillCase, scrubSensitiveText } from './distiller.js';
import {
  assertSafeId,
  createEvalStore,
  SAFE_ID_PATTERN,
  sanitizeJsonValue,
  type EvalStore,
} from './store.js';
import {
  bm25Score,
  createBm25Index,
  estimateTokens,
  extractOpsIdentifiers,
  matchTerm,
  stemEnglish,
  tokenize,
  uniqueTokens,
  type Bm25CorpusStats,
  type Bm25Document,
  type Bm25Hit,
  type Bm25Index,
  type Bm25Options,
  type TokenizeOptions,
} from './tokenizer.js';
import {
  DEFAULT_EVAL_GATE_THRESHOLDS,
  type DistillCaseOptions,
  type EvalBenchmarkInput,
  type EvalCase,
  type EvalCaseComparison,
  type EvalCheckpoint,
  type EvalCheckpointResult,
  type EvalDifficulty,
  type EvalDimensionScore,
  type EvalEngine,
  type EvalEngineOptions,
  type EvalFeedbackEvent,
  type EvalFeedbackVerdict,
  type EvalGateThresholds,
  type EvalKnowledgeSnapshot,
  type EvalMode,
  type EvalRunResult,
  type EvalRunSummary,
  type EvalSkillDoc,
  type EvalWikiPage,
  type ExportedTraceRecord,
  type ReplayScorer,
  type ReplayScorerContext,
  type ReplayScorerOutput,
  type TeamTraceAnalytics,
} from './types.js';

export {
  DEFAULT_EVAL_GATE_THRESHOLDS,
  SAFE_ID_PATTERN,
  assertSafeId,
  bm25Score,
  computeAnalytics,
  createBm25Index,
  createEvalStore,
  distillCase,
  estimateTokens,
  evaluateGate,
  extractOpsIdentifiers,
  matchTerm,
  resolveThresholds,
  runBenchmark,
  runBenchmarkAsync,
  sanitizeJsonValue,
  scrubSensitiveText,
  stemEnglish,
  tokenize,
  uniqueTokens,
};

export type {
  Bm25CorpusStats,
  Bm25Document,
  Bm25Hit,
  Bm25Index,
  Bm25Options,
  DistillCaseOptions,
  EvalBenchmarkInput,
  EvalCase,
  EvalCaseComparison,
  EvalCheckpoint,
  EvalCheckpointResult,
  EvalDifficulty,
  EvalDimensionScore,
  EvalEngine,
  EvalEngineOptions,
  EvalFeedbackEvent,
  EvalFeedbackVerdict,
  EvalGateThresholds,
  EvalKnowledgeSnapshot,
  EvalMode,
  EvalRunResult,
  EvalRunSummary,
  EvalSkillDoc,
  EvalStore,
  EvalWikiPage,
  ExportedTraceRecord,
  ReplayScorer,
  ReplayScorerContext,
  ReplayScorerOutput,
  TeamTraceAnalytics,
  TokenizeOptions,
};

/**
 * Create a persisted RSI Eval Engine bound to `opts.evalDir`.
 *
 * `runBenchmark` defaults `input.cases` to persisted cases when omitted (while
 * honoring an explicit empty array `[]`) and atomically stores every completed
 * `EvalRunResult` under `<evalDir>/runs/<runId>.json`.
 */
export function createEvalEngine(opts: EvalEngineOptions): EvalEngine {
  const store = createEvalStore(opts.evalDir);
  const defaultThresholds = resolveThresholds(opts.thresholds);
  const defaultReplayScorer = opts.replayScorer;

  return {
    distillCase(trace: unknown, distillOpts?: DistillCaseOptions): EvalCase {
      return distillCase(trace, distillOpts);
    },

    listCases(): EvalCase[] {
      return store.listCases();
    },

    saveCase(c: EvalCase): void {
      store.saveCase(c);
    },

    deleteCase(caseId: string): boolean {
      return store.deleteCase(caseId);
    },

    computeAnalytics(
      traces: unknown[],
      feedbackEvents?: EvalFeedbackEvent[],
    ): TeamTraceAnalytics {
      return computeAnalytics(traces, feedbackEvents);
    },

    runBenchmark(input: EvalBenchmarkInput): EvalRunResult {
      const cases = input.cases === undefined ? store.listCases() : input.cases;
      const result = runBenchmark(
        { ...input, cases },
        { thresholds: defaultThresholds, replayScorer: defaultReplayScorer },
      );
      store.saveRun(result);
      return result;
    },

    async runBenchmarkAsync(input: EvalBenchmarkInput): Promise<EvalRunResult> {
      const cases = input.cases === undefined ? store.listCases() : input.cases;
      const result = await runBenchmarkAsync(
        { ...input, cases },
        { thresholds: defaultThresholds, replayScorer: defaultReplayScorer },
      );
      store.saveRun(result);
      return result;
    },

    listRuns(): EvalRunSummary[] {
      return store.listRuns();
    },

    getRun(runId: string): EvalRunResult | null {
      return store.getRun(runId);
    },
  };
}

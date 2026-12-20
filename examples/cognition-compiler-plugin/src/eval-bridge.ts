import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getPluginRootDir, validateEvalModulePath } from './config.js';
import {
  atomicWriteFile,
  ensureSafeSubdir,
  FORBIDDEN_OBJECT_KEYS,
  isPlainRecord,
  readBoundedFileNoFollow,
  safeJsonParse,
  sanitizeSingleLine,
  SecurityError,
  sha256Hex,
  tryLstat,
  validateSafeFilenameId,
} from './security.js';
import type {
  EvalCase,
  EvalCaseComparison,
  EvalDimensionScore,
  EvalEngine,
  EvalGateThresholds,
  EvalRunResult,
  EvalRunSummary,
  EvalSnapshotInput,
  ExportedTraceRecord,
  TeamTraceAnalytics,
  TraceMode,
} from './types.js';
import { deriveTraceTitle, isProtectedTraceRecord } from './traces.js';

export const DEFAULT_EVAL_THRESHOLDS: EvalGateThresholds = {
  minAccuracyDelta: -0.02,
  maxReworkRateDelta: 0.05,
  maxTokenDeltaPct: 15,
  maxIndexLines: 200,
  maxSkillBloatPct: 20,
  maxNoisyRate: 0.25,
};

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'were', 'been',
  'into', 'when', 'then', 'than', 'only', 'also', 'not', 'but', 'are', 'was',
  'has', 'had', 'its', 'via', 'per', 'use', 'used', 'using', 'all', 'any',
  'none', 'null', 'true', 'false', 'error', 'info', 'warn', 'trace', 'session',
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff_-]+/u)
    .filter((tok) => tok.length >= 3 && !STOP_WORDS.has(tok) && !/^\d+$/.test(tok));
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(Buffer.byteLength(text, 'utf8') / 4));
}

function createFallbackEvalEngine(opts: {
  evalDir: string;
  thresholds?: Partial<EvalGateThresholds>;
}): EvalEngine {
  const evalRoot = resolve(opts.evalDir);
  mkdirSync(evalRoot, { recursive: true, mode: 0o700 });
  const casesDir = ensureSafeSubdir(evalRoot, ['cases'], 0o700);
  const runsDir = ensureSafeSubdir(evalRoot, ['runs'], 0o700);

  const thresholds: EvalGateThresholds = {
    ...DEFAULT_EVAL_THRESHOLDS,
    ...(opts.thresholds ?? {}),
  };

  const readJsonFiles = <T>(dir: string): T[] => {
    const out: T[] = [];
    if (!existsSync(dir)) return out;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const raw = readBoundedFileNoFollow(join(dir, entry.name), 4 * 1024 * 1024).toString('utf8');
        out.push(safeJsonParse<T>(raw));
      } catch {
        continue;
      }
    }
    return out;
  };

  const listCases = (): EvalCase[] =>
    readJsonFiles<EvalCase>(casesDir).sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));

  const saveCase = (c: EvalCase): void => {
    const safeId = validateSafeFilenameId(c.caseId, 'case_id');
    const dir = ensureSafeSubdir(evalRoot, ['cases'], 0o700);
    atomicWriteFile(join(dir, `${safeId}.json`), `${JSON.stringify(c, null, 2)}\n`, 0o600, evalRoot);
  };

  const deleteCase = (caseId: string): boolean => {
    const safeId = validateSafeFilenameId(caseId, 'case_id');
    const target = join(casesDir, `${safeId}.json`);
    if (!tryLstat(target)) return false;
    try {
      unlinkSync(target);
      return true;
    } catch {
      return false;
    }
  };

  const distillCase = (
    rawTrace: unknown,
    distillOpts?: { feedbackVerdict?: string; correctionText?: string },
  ): EvalCase => {
    if (isProtectedTraceRecord(rawTrace)) {
      throw new SecurityError('protected_trace_forbidden', 'Cannot distill protected or restricted trace', 403);
    }
    const trace = (isPlainRecord(rawTrace) ? rawTrace : {}) as Partial<ExportedTraceRecord>;
    const traceId = typeof trace.traceId === 'string' && trace.traceId ? trace.traceId : `tr-${randomUUID().slice(0, 8)}`;
    const mode: TraceMode = trace.mode === 'general' ? 'general' : trace.mode === 'oncall' ? 'oncall' : 'unknown';
    const summary = isPlainRecord(trace.summary) ? trace.summary : {};
    const signal = typeof summary.signal === 'string' ? summary.signal : '';
    const finding = typeof summary.finding === 'string' ? summary.finding : '';
    const problem = typeof summary.problem === 'string' ? summary.problem : '';
    const title = trace.traceId
      ? deriveTraceTitle(trace as ExportedTraceRecord)
      : sanitizeSingleLine(signal || problem || traceId, 120);
    const referenceConclusion = sanitizeSingleLine(
      distillOpts?.correctionText || finding || problem || signal || 'No recorded conclusion',
      500,
    );
    const inputSignal = sanitizeSingleLine(signal || problem || title, 500);
    const terms = [...new Set(tokenize(`${referenceConclusion} ${inputSignal}`))].slice(0, 8);
    const loadedSkills = Array.isArray(trace.loadedSkills)
      ? trace.loadedSkills.filter((s): s is string => typeof s === 'string')
      : [];
    const metrics: Record<string, unknown> = isPlainRecord(trace.metrics) ? trace.metrics : {};
    const turnCount = typeof trace.turnCount === 'number' ? trace.turnCount : 0;
    const toolCallCount = typeof metrics.toolCallCount === 'number' ? metrics.toolCallCount : 0;
    const errorCount = typeof metrics.errorCount === 'number' ? metrics.errorCount : 0;

    const difficulty: EvalCase['difficulty'] =
      turnCount >= 6 || errorCount >= 3 ? 'hard' : turnCount >= 3 || errorCount >= 1 ? 'medium' : 'easy';

    let trustScore = 0.5;
    if (finding || problem) trustScore += 0.2;
    if (errorCount === 0) trustScore += 0.1;
    if (distillOpts?.feedbackVerdict === 'accepted') trustScore += 0.15;
    if (distillOpts?.feedbackVerdict === 'corrected') trustScore += 0.1;
    if (distillOpts?.feedbackVerdict === 'dismissed_noisy') trustScore -= 0.25;
    trustScore = Math.max(0, Math.min(1, Math.round(trustScore * 100) / 100));

    const checkpoints: EvalCase['expectedCheckpoints'] = [];
    if (terms.length > 0) {
      checkpoints.push({
        id: 'cp-signal-match',
        description: 'Covers primary signal terms',
        requiredTerms: terms.slice(0, Math.min(3, terms.length)),
        weight: 0.5,
      });
    }
    if (terms.length > 2) {
      checkpoints.push({
        id: 'cp-conclusion-match',
        description: 'Matches key conclusion terms',
        requiredTerms: terms.slice(2, Math.min(6, terms.length)),
        weight: 0.5,
      });
    }
    if (checkpoints.length === 0) {
      checkpoints.push({
        id: 'cp-basic',
        description: 'Produces grounded response',
        weight: 1,
      });
    }

    const caseId = `case-${sha256Hex(`${traceId}:${distillOpts?.feedbackVerdict ?? ''}`).slice(0, 12)}`;
    return {
      caseId,
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      sourceTraceId: traceId,
      mode,
      title,
      tags: [...new Set([mode, ...loadedSkills.slice(0, 4)])],
      difficulty,
      inputSignal,
      keyEvidence: [finding, problem].filter((s): s is string => Boolean(s && s.trim())).slice(0, 4),
      expectedCheckpoints: checkpoints,
      referenceConclusion,
      baselineMetrics: {
        turnCount,
        toolCallCount,
        errorCount,
        ...(typeof metrics.durationMs === 'number' ? { durationMs: metrics.durationMs } : {}),
      },
      trustScore,
      ...(distillOpts?.feedbackVerdict ? { feedbackVerdict: distillOpts.feedbackVerdict as EvalCase['feedbackVerdict'] } : {}),
    };
  };

  const computeAnalytics = (
    rawTraces: unknown[],
    feedbackEvents: Array<{ verdict: string }> = [],
  ): TeamTraceAnalytics => {
    const traces = rawTraces.filter(isPlainRecord) as unknown as ExportedTraceRecord[];
    const byMode: { oncall: number; general: number; unknown?: number } = { oncall: 0, general: 0 };
    let unknownModeCount = 0;
    const byStatus: Record<string, number> = Object.create(null) as Record<string, number>;
    const contribMap = new Map<string, { count: number; turns: number; tools: number; errors: number }>();
    const dayMap = new Map<string, { oncall: number; general: number; unknown: number }>();
    const skillMap = new Map<string, { hits: number; turns: number }>();
    const keywordMap = new Map<string, number>();
    let totalTurns = 0;
    let totalTools = 0;
    let errorTraces = 0;
    let uncoveredTraces = 0;
    const detourTraces: TeamTraceAnalytics['detourTraces'] = [];

    for (const t of traces) {
      const mode: TraceMode = t.mode === 'general' ? 'general' : t.mode === 'oncall' ? 'oncall' : 'unknown';
      if (mode === 'oncall') byMode.oncall += 1;
      else if (mode === 'general') byMode.general += 1;
      else unknownModeCount += 1;
      const rawStatus = typeof t.status === 'string' ? t.status : 'unknown';
      const status = FORBIDDEN_OBJECT_KEYS.has(rawStatus) || !rawStatus ? 'unknown' : rawStatus;
      byStatus[status] = (byStatus[status] ?? 0) + 1;

      const turns = Number(t.turnCount) || 0;
      const tools = Number(t.metrics?.toolCallCount) || 0;
      const errors = Number(t.metrics?.errorCount) || 0;
      totalTurns += turns;
      totalTools += tools;
      if (errors > 0 || status === 'failed') errorTraces += 1;

      const contrib = (typeof t.contributor === 'string' && t.contributor.trim()) ? t.contributor.trim() : 'local';
      const c = contribMap.get(contrib) ?? { count: 0, turns: 0, tools: 0, errors: 0 };
      c.count += 1;
      c.turns += turns;
      c.tools += tools;
      c.errors += errors;
      contribMap.set(contrib, c);

      const day = typeof t.createdAt === 'string' && t.createdAt.length >= 10
        ? t.createdAt.slice(0, 10)
        : 'unknown';
      const d = dayMap.get(day) ?? { oncall: 0, general: 0, unknown: 0 };
      d[mode] += 1;
      dayMap.set(day, d);

      const skills = Array.isArray(t.loadedSkills) ? t.loadedSkills : [];
      if (skills.length === 0) {
        uncoveredTraces += 1;
      } else {
        for (const s of skills) {
          const sk = skillMap.get(s) ?? { hits: 0, turns: 0 };
          sk.hits += 1;
          sk.turns += turns;
          skillMap.set(s, sk);
        }
      }

      const title = deriveTraceTitle(t);
      if (turns >= 5 || tools >= 10 || errors >= 2) {
        detourTraces.push({
          traceId: t.traceId,
          title,
          mode,
          turnCount: turns,
          toolCallCount: tools,
          errorCount: errors,
        });
      }

      for (const tok of tokenize(title)) {
        keywordMap.set(tok, (keywordMap.get(tok) ?? 0) + 1);
      }
    }

    const n = traces.length;
    const round2 = (v: number): number => Math.round(v * 100) / 100;
    const round4 = (v: number): number => Math.round(v * 10000) / 10000;

    let accepted = 0;
    let snoozed = 0;
    let dismissed_noisy = 0;
    let corrected = 0;
    for (const ev of feedbackEvents) {
      if (ev.verdict === 'accepted') accepted += 1;
      else if (ev.verdict === 'snoozed') snoozed += 1;
      else if (ev.verdict === 'dismissed_noisy') dismissed_noisy += 1;
      else if (ev.verdict === 'corrected') corrected += 1;
    }
    const scored = accepted + corrected + dismissed_noisy;

    if (unknownModeCount > 0) {
      byMode.unknown = unknownModeCount;
    }

    return {
      generatedAt: new Date().toISOString(),
      totalTraces: n,
      byMode,
      byStatus,
      byContributor: [...contribMap.entries()]
        .map(([contributor, v]) => ({
          contributor,
          count: v.count,
          avgTurns: round2(v.turns / v.count),
          avgTools: round2(v.tools / v.count),
          errorCount: v.errors,
        }))
        .sort((a, b) => b.count - a.count),
      byDay: [...dayMap.entries()]
        .map(([date, v]) => ({ date, oncall: v.oncall, general: v.general, ...(v.unknown > 0 ? { unknown: v.unknown } : {}) }))
        .sort((a, b) => a.date.localeCompare(b.date)),
      avgTurns: n === 0 ? 0 : round2(totalTurns / n),
      avgToolCalls: n === 0 ? 0 : round2(totalTools / n),
      errorRate: n === 0 ? 0 : round4(errorTraces / n),
      topSkills: [...skillMap.entries()]
        .map(([skill, v]) => ({ skill, hits: v.hits, avgTurns: round2(v.turns / v.hits) }))
        .sort((a, b) => b.hits - a.hits)
        .slice(0, 15),
      uncoveredTraces,
      detourTraces: detourTraces
        .sort((a, b) => b.errorCount - a.errorCount || b.turnCount - a.turnCount)
        .slice(0, 15),
      topKeywords: [...keywordMap.entries()]
        .map(([term, count]) => ({ term, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 20),
      feedbackSummary: {
        accepted,
        snoozed,
        dismissed_noisy,
        corrected,
        noisyRate: scored === 0 ? 0 : round4(dismissed_noisy / scored),
      },
    };
  };

  const scoreCaseAgainstSnapshot = (c: EvalCase, snap: EvalSnapshotInput) => {
    const queryTokens = new Set(tokenize(`${c.title} ${c.inputSignal} ${c.tags.join(' ')}`));
    const scoredPages = snap.pages
      .map((p) => {
        const hay = `${p.path} ${p.title} ${p.summary} ${p.content}`.toLowerCase();
        let hits = 0;
        for (const tok of queryTokens) {
          if (hay.includes(tok)) hits += 1;
        }
        return { p, hits };
      })
      .filter((x) => x.hits > 0)
      .sort((a, b) => b.hits - a.hits)
      .slice(0, 3);

    const matchedSkills = snap.skills
      .filter((s) => {
        const hay = `${s.name} ${s.content}`.toLowerCase();
        return [...queryTokens].some((tok) => hay.includes(tok));
      })
      .slice(0, 3);

    const corpus = [
      ...scoredPages.map((x) => `${x.p.title} ${x.p.summary} ${x.p.content}`),
      ...matchedSkills.map((s) => s.content),
    ].join('\n').toLowerCase();

    const tokens = estimateTokens(c.inputSignal)
      + scoredPages.reduce((acc, x) => acc + estimateTokens(x.p.content), 0)
      + matchedSkills.reduce((acc, s) => acc + estimateTokens(s.content), 0);

    let totalWeight = 0;
    let earnedWeight = 0;
    const checks: Array<{ id: string; description: string; pass: boolean }> = [];
    for (const cp of c.expectedCheckpoints) {
      const weight = cp.weight > 0 ? cp.weight : 1;
      totalWeight += weight;
      const req = cp.requiredTerms ?? [];
      const forbid = cp.forbiddenTerms ?? [];
      const reqOk = req.length === 0 || req.some((t) => corpus.includes(t.toLowerCase()));
      const forbidOk = forbid.every((t) => !corpus.includes(t.toLowerCase()));
      const pass = corpus.length > 0 && reqOk && forbidOk;
      if (pass) earnedWeight += weight;
      checks.push({ id: cp.id, description: cp.description, pass });
    }
    const score = totalWeight === 0 ? 0 : Math.round((earnedWeight / totalWeight) * 10000) / 10000;
    return {
      score,
      tokens,
      matchedWikiPages: scoredPages.map((x) => x.p.path),
      matchedSkills: matchedSkills.map((s) => s.name),
      checks,
    };
  };

  const runBenchmark: EvalEngine['runBenchmark'] = (input) => {
    const cases = input.cases ?? listCases();
    const comparisons: EvalCaseComparison[] = [];
    let baseAccSum = 0;
    let candAccSum = 0;
    let baseTokSum = 0;
    let candTokSum = 0;
    let baseReworkSum = 0;
    let candReworkSum = 0;
    let improved = 0;
    let unchanged = 0;
    let regressed = 0;

    for (const c of cases) {
      const base = scoreCaseAgainstSnapshot(c, input.baselineSnapshot);
      const cand = scoreCaseAgainstSnapshot(c, input.candidateSnapshot);
      const delta = Math.round((cand.score - base.score) * 10000) / 10000;
      const status: EvalCaseComparison['status'] =
        delta > 0.001 ? 'improved' : delta < -0.001 ? 'regressed' : 'unchanged';
      if (status === 'improved') improved += 1;
      else if (status === 'regressed') regressed += 1;
      else unchanged += 1;

      baseAccSum += base.score;
      candAccSum += cand.score;
      baseTokSum += base.tokens;
      candTokSum += cand.tokens;
      baseReworkSum += 1 - base.score;
      candReworkSum += 1 - cand.score;

      comparisons.push({
        caseId: c.caseId,
        title: c.title,
        mode: c.mode,
        baselineScore: base.score,
        candidateScore: cand.score,
        delta,
        matchedWikiPages: cand.matchedWikiPages,
        matchedSkills: cand.matchedSkills,
        baselineTokens: base.tokens,
        candidateTokens: cand.tokens,
        status,
        checkpointResults: c.expectedCheckpoints.map((cp, idx) => ({
          id: cp.id,
          description: cp.description,
          baselinePass: base.checks[idx]?.pass ?? false,
          candidatePass: cand.checks[idx]?.pass ?? false,
        })),
      });
    }

    const n = cases.length;
    const avg = (sum: number) => (n === 0 ? 0 : Math.round((sum / n) * 10000) / 10000);
    const baseSkillBytes = input.baselineSnapshot.skills.reduce((a, s) => a + s.bytes, 0);
    const candSkillBytes = input.candidateSnapshot.skills.reduce((a, s) => a + s.bytes, 0);
    const noisyRate = typeof input.noisyRate === 'number' && Number.isFinite(input.noisyRate) ? input.noisyRate : 0;

    const baseline: EvalDimensionScore = {
      accuracy: avg(baseAccSum),
      reworkRate: avg(baseReworkSum),
      avgPromptTokens: n === 0 ? 0 : Math.round(baseTokSum / n),
      avgToolSteps: n === 0 ? 0 : Math.round(cases.reduce((a, c) => a + c.baselineMetrics.toolCallCount, 0) / n),
      wikiIndexLines: input.baselineSnapshot.indexLines,
      wikiPageCount: input.baselineSnapshot.pages.length,
      skillTotalBytes: baseSkillBytes,
      noisyRate,
    };
    const candidate: EvalDimensionScore = {
      accuracy: avg(candAccSum),
      reworkRate: avg(candReworkSum),
      avgPromptTokens: n === 0 ? 0 : Math.round(candTokSum / n),
      avgToolSteps: baseline.avgToolSteps,
      wikiIndexLines: input.candidateSnapshot.indexLines,
      wikiPageCount: input.candidateSnapshot.pages.length,
      skillTotalBytes: candSkillBytes,
      noisyRate,
    };

    const gateReasons: string[] = [];
    if (n > 0) {
      const accDelta = candidate.accuracy - baseline.accuracy;
      if (accDelta < thresholds.minAccuracyDelta) {
        gateReasons.push(`accuracy delta ${accDelta.toFixed(4)} < ${thresholds.minAccuracyDelta}`);
      }
      const reworkDelta = candidate.reworkRate - baseline.reworkRate;
      if (reworkDelta > thresholds.maxReworkRateDelta) {
        gateReasons.push(`reworkRate delta ${reworkDelta.toFixed(4)} > ${thresholds.maxReworkRateDelta}`);
      }
      if (baseline.avgPromptTokens > 0) {
        const tokPct = ((candidate.avgPromptTokens - baseline.avgPromptTokens) / baseline.avgPromptTokens) * 100;
        if (tokPct > thresholds.maxTokenDeltaPct) {
          gateReasons.push(`avgPromptTokens delta ${tokPct.toFixed(1)}% > ${thresholds.maxTokenDeltaPct}%`);
        }
      }
    }
    if (candidate.wikiIndexLines > thresholds.maxIndexLines) {
      gateReasons.push(`wikiIndexLines ${candidate.wikiIndexLines} > ${thresholds.maxIndexLines}`);
    }
    if (baseSkillBytes > 0) {
      const bloatPct = ((candSkillBytes - baseSkillBytes) / baseSkillBytes) * 100;
      if (bloatPct > thresholds.maxSkillBloatPct) {
        gateReasons.push(`skillTotalBytes delta ${bloatPct.toFixed(1)}% > ${thresholds.maxSkillBloatPct}%`);
      }
    }
    if (noisyRate > thresholds.maxNoisyRate) {
      gateReasons.push(`noisyRate ${noisyRate.toFixed(4)} > ${thresholds.maxNoisyRate}`);
    }

    let gate: EvalRunResult['gate'];
    if (gateReasons.length > 0) {
      gate = 'fail';
    } else if (n === 0) {
      gate = 'insufficient_data';
      gateReasons.push('No eval cases (caseCount = 0); cannot evaluate accuracy or rework gate.');
    } else {
      gate = 'pass';
    }

    const runId = `eval-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${randomUUID().slice(0, 8)}`;
    const result: EvalRunResult = {
      runId,
      createdAt: new Date().toISOString(),
      baselineLabel: input.baselineLabel,
      candidateLabel: input.candidateLabel,
      ...(input.wikiId ? { wikiId: input.wikiId } : {}),
      caseCount: n,
      gate,
      gateReasons,
      ...(input.skillsCompared !== undefined ? { skillsCompared: input.skillsCompared } : {}),
      baseline,
      candidate,
      improved,
      unchanged,
      regressed,
      thresholds,
      comparisons,
    };

    const dir = ensureSafeSubdir(evalRoot, ['runs'], 0o700);
    atomicWriteFile(join(dir, `${runId}.json`), `${JSON.stringify(result, null, 2)}\n`, 0o600, evalRoot);
    return result;
  };

  const listRuns = (): EvalRunSummary[] =>
    readJsonFiles<EvalRunResult>(runsDir)
      .map(({ thresholds: _t, comparisons: _c, ...summary }) => summary)
      .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));

  const getRun = (runId: string): EvalRunResult | null => {
    let safeId: string;
    try {
      safeId = validateSafeFilenameId(runId, 'run_id');
    } catch {
      return null;
    }
    const target = join(runsDir, `${safeId}.json`);
    if (!tryLstat(target)) return null;
    try {
      return safeJsonParse<EvalRunResult>(readBoundedFileNoFollow(target, 8 * 1024 * 1024).toString('utf8'));
    } catch {
      return null;
    }
  };

  return {
    distillCase,
    listCases,
    saveCase,
    deleteCase,
    computeAnalytics,
    runBenchmark,
    listRuns,
    getRun,
  };
}

export interface EvalBridgeHandle {
  readonly engine: EvalEngine;
  readonly isExternalModule: boolean;
}

export async function loadEvalBridge(opts: {
  evalDir: string;
  stateDir?: string;
  evalModulePath?: string;
  allowedModuleRoots?: readonly string[];
  thresholds?: Partial<EvalGateThresholds>;
}): Promise<EvalBridgeHandle> {
  const thisDir = dirname(fileURLToPath(import.meta.url));
  const candidates: string[] = [];
  if (opts.evalModulePath) {
    const allowedRoots = [
      getPluginRootDir(),
      ...(opts.stateDir ? [opts.stateDir] : []),
      ...(opts.allowedModuleRoots ?? []),
    ];
    const validated = validateEvalModulePath(opts.evalModulePath, allowedRoots);
    candidates.push(validated);
  }
  candidates.push(
    resolve(thisDir, '../eval/index.js'),
    resolve(thisDir, '../eval/index.ts'),
  );

  for (const candidate of candidates) {
    const st = tryLstat(candidate);
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    try {
      const mod = await import(pathToFileURL(candidate).href) as {
        createEvalEngine?: (args: { evalDir: string; thresholds?: Partial<EvalGateThresholds> }) => EvalEngine;
      };
      if (typeof mod.createEvalEngine === 'function') {
        return {
          engine: mod.createEvalEngine({ evalDir: opts.evalDir, thresholds: opts.thresholds }),
          isExternalModule: true,
        };
      }
    } catch {
      // Fall back cleanly if the optional eval module cannot be loaded in the current runtime.
    }
  }

  return {
    engine: createFallbackEvalEngine({ evalDir: opts.evalDir, thresholds: opts.thresholds }),
    isExternalModule: false,
  };
}

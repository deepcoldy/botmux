/**
 * Deterministic A/B Benchmark Runner (Baseline vs Candidate).
 *
 * Simulates L1 index overhead + on-demand BM25 lazy retrieval of Top-K (<= 3)
 * L2 Wiki pages and matched Skills, then evaluates each EvalCase's weighted
 * checkpoints using boundary-aware lexical matching (requiredTerms coverage +
 * zero forbiddenTerms hits).
 *
 * NOTE on `avgToolSteps`: tool step counts in deterministic mode are a
 * **deterministic proxy estimate derived from key-evidence token coverage**
 * against retrieved pages/skills — NOT measured online LLM latency or actual
 * executed tool calls. Supply a `replayScorer` hook (via `runBenchmark` or
 * `runBenchmarkAsync`) to plug in real model replay or LLM-as-judge scoring.
 */

import { randomBytes } from 'node:crypto';
import {
  createBm25Index,
  estimateTokens,
  matchTerm,
  stemEnglish,
  uniqueTokens,
  type Bm25Index,
} from './tokenizer.js';
import {
  DEFAULT_EVAL_GATE_THRESHOLDS,
  type EvalBenchmarkInput,
  type EvalCase,
  type EvalCaseComparison,
  type EvalCheckpointResult,
  type EvalDimensionScore,
  type EvalGateThresholds,
  type EvalKnowledgeSnapshot,
  type EvalRunResult,
  type EvalSkillDoc,
  type EvalWikiPage,
  type ReplayScorer,
  type ReplayScorerContext,
  type ReplayScorerOutput,
} from './types.js';

const MAX_RETRIEVED_PAGES = 3;
const MAX_RETRIEVED_SKILLS = 3;
const SECONDARY_PAGE_SCORE_RATIO = 0.12;
const SECONDARY_SKILL_SCORE_RATIO = 0.15;
const CHECKPOINT_PASS_COVERAGE = 0.6;
const FORBIDDEN_HIT_CASE_PENALTY = 0.35;
const UNCHANGED_DELTA_THRESHOLD = 0.02;
const MAX_EVIDENCE_STEP_SAVINGS_RATIO = 0.6;
const MISLEADING_DETOUR_STEP_PENALTY = 0.25;
const DEFAULT_TOKENS_PER_INDEX_LINE = 12;
const EPS = 1e-9;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

function finiteOrDefault(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function resolveThresholds(
  base?: Partial<EvalGateThresholds>,
  override?: Partial<EvalGateThresholds>,
): EvalGateThresholds {
  return {
    minAccuracyDelta: finiteOrDefault(
      override?.minAccuracyDelta ?? base?.minAccuracyDelta,
      DEFAULT_EVAL_GATE_THRESHOLDS.minAccuracyDelta,
    ),
    maxReworkRateDelta: finiteOrDefault(
      override?.maxReworkRateDelta ?? base?.maxReworkRateDelta,
      DEFAULT_EVAL_GATE_THRESHOLDS.maxReworkRateDelta,
    ),
    maxTokenDeltaPct: finiteOrDefault(
      override?.maxTokenDeltaPct ?? base?.maxTokenDeltaPct,
      DEFAULT_EVAL_GATE_THRESHOLDS.maxTokenDeltaPct,
    ),
    maxIndexLines: finiteOrDefault(
      override?.maxIndexLines ?? base?.maxIndexLines,
      DEFAULT_EVAL_GATE_THRESHOLDS.maxIndexLines,
    ),
    maxSkillBloatPct: finiteOrDefault(
      override?.maxSkillBloatPct ?? base?.maxSkillBloatPct,
      DEFAULT_EVAL_GATE_THRESHOLDS.maxSkillBloatPct,
    ),
    maxNoisyRate: finiteOrDefault(
      override?.maxNoisyRate ?? base?.maxNoisyRate,
      DEFAULT_EVAL_GATE_THRESHOLDS.maxNoisyRate,
    ),
  };
}

interface PreparedSnapshot {
  snapshot: EvalKnowledgeSnapshot;
  indexLines: number;
  indexTokens: number;
  pageCount: number;
  skillTotalBytes: number;
  pageIndex: Bm25Index<EvalWikiPage>;
  skillIndex: Bm25Index<EvalSkillDoc>;
}

function safeIndexLines(snapshot: EvalKnowledgeSnapshot): number {
  const raw = snapshot?.indexLines;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return 0;
  return Math.floor(raw);
}

function safeSkillBytes(skill: EvalSkillDoc): number {
  if (typeof skill.bytes === 'number' && Number.isFinite(skill.bytes) && skill.bytes >= 0) {
    return skill.bytes;
  }
  return Buffer.byteLength(skill.content ?? '', 'utf8');
}

function estimateIndexTokens(indexLines: number, pages: readonly EvalWikiPage[]): number {
  if (indexLines <= 0) return 0;
  if (pages.length === 0) return indexLines * DEFAULT_TOKENS_PER_INDEX_LINE;
  let totalLineTokens = 0;
  for (const p of pages) {
    totalLineTokens += estimateTokens(`- ${p.title} (${p.path}): ${p.summary}`);
  }
  const avgLineTokens = Math.min(40, Math.max(8, totalLineTokens / pages.length));
  return Math.round(indexLines * avgLineTokens);
}

function prepareSnapshot(snapshot: EvalKnowledgeSnapshot): PreparedSnapshot {
  const pages = Array.isArray(snapshot?.pages) ? snapshot.pages : [];
  const skills = Array.isArray(snapshot?.skills) ? snapshot.skills : [];
  const indexLines = safeIndexLines(snapshot);
  const indexTokens = estimateIndexTokens(indexLines, pages);

  let skillTotalBytes = 0;
  for (const s of skills) {
    skillTotalBytes += safeSkillBytes(s);
  }

  // Weight L1 title & summary above raw L2 body so index relevance guides lazy fetches.
  const pageIndex = createBm25Index(
    pages.map((page, idx) => ({
      id: page.path || `page_${idx}`,
      text: `${page.title}\n${page.title}\n${page.summary}\n${page.summary}\n${page.content}`,
      item: page,
    })),
  );

  const skillIndex = createBm25Index(
    skills.map((skill, idx) => ({
      id: skill.name || `skill_${idx}`,
      text: `${skill.name}\n${skill.name}\n${skill.content}`,
      item: skill,
    })),
  );

  return {
    snapshot: { indexLines, pages, skills },
    indexLines,
    indexTokens,
    pageCount: pages.length,
    skillTotalBytes,
    pageIndex,
    skillIndex,
  };
}

interface RetrievalResult {
  pages: EvalWikiPage[];
  skills: EvalSkillDoc[];
  assembledContext: string;
  estimatedTokens: number;
}

function retrieveForCase(prepared: PreparedSnapshot, evalCase: EvalCase): RetrievalResult {
  // Never include referenceConclusion or expectedCheckpoints in the retrieval query.
  const primaryQuery = [evalCase.title, evalCase.inputSignal, ...evalCase.tags]
    .filter(Boolean)
    .join('\n');

  const selectedPages: EvalWikiPage[] = [];
  const seenPageIds = new Set<string>();

  const primaryPageHits = prepared.pageIndex.search(primaryQuery, MAX_RETRIEVED_PAGES);
  if (primaryPageHits.length > 0) {
    const topScore = primaryPageHits[0]!.score;
    for (let i = 0; i < primaryPageHits.length; i++) {
      const hit = primaryPageHits[i]!;
      if (i > 0 && hit.score < topScore * SECONDARY_PAGE_SCORE_RATIO) continue;
      seenPageIds.add(hit.id);
      selectedPages.push(hit.item);
    }
  }

  // Secondary lazy L2 fetch triggered by observed key evidence when budget remains.
  if (selectedPages.length < MAX_RETRIEVED_PAGES && evalCase.keyEvidence.length > 0) {
    const evidenceQuery = evalCase.keyEvidence.join('\n');
    const evidenceHits = prepared.pageIndex.search(evidenceQuery, MAX_RETRIEVED_PAGES);
    if (evidenceHits.length > 0) {
      const topEvScore = evidenceHits[0]!.score;
      for (const hit of evidenceHits) {
        if (selectedPages.length >= MAX_RETRIEVED_PAGES) break;
        if (seenPageIds.has(hit.id)) continue;
        if (hit.score < topEvScore * SECONDARY_PAGE_SCORE_RATIO) continue;
        seenPageIds.add(hit.id);
        selectedPages.push(hit.item);
      }
    }
  }

  const selectedSkills: EvalSkillDoc[] = [];
  const skillHits = prepared.skillIndex.search(primaryQuery, MAX_RETRIEVED_SKILLS);
  if (skillHits.length > 0) {
    const topSkillScore = skillHits[0]!.score;
    for (let i = 0; i < skillHits.length; i++) {
      const hit = skillHits[i]!;
      if (i > 0 && hit.score < topSkillScore * SECONDARY_SKILL_SCORE_RATIO) continue;
      selectedSkills.push(hit.item);
    }
  }

  const sections: string[] = [];
  let loadedTokens = prepared.indexTokens;
  for (const page of selectedPages) {
    const block = `${page.title}\n${page.summary}\n${page.content}`;
    sections.push(block);
    loadedTokens += estimateTokens(block);
  }
  for (const skill of selectedSkills) {
    const block = `${skill.name}\n${skill.content}`;
    sections.push(block);
    loadedTokens += estimateTokens(block);
  }

  return {
    pages: selectedPages,
    skills: selectedSkills,
    assembledContext: sections.join('\n\n'),
    estimatedTokens: Math.round(loadedTokens),
  };
}

interface SideEvaluation {
  score: number;
  rework: boolean;
  promptTokens: number;
  toolSteps: number;
  checkpointPasses: Map<string, boolean>;
  retrieved: RetrievalResult;
}

/**
 * Deterministic proxy estimate of tool steps based on key-evidence token
 * coverage in the retrieved context (not real online LLM execution time).
 */
function estimateProxyToolSteps(
  evalCase: EvalCase,
  contextTokens: ReadonlySet<string>,
  hasForbiddenHit: boolean,
): number {
  const baseSteps = Math.max(
    1,
    evalCase.baselineMetrics?.toolCallCount || evalCase.baselineMetrics?.turnCount || 1,
  );
  if (hasForbiddenHit) {
    return round2(baseSteps * (1 + MISLEADING_DETOUR_STEP_PENALTY));
  }
  if (contextTokens.size === 0 || evalCase.keyEvidence.length === 0) {
    return round2(baseSteps);
  }

  let sumCoverage = 0;
  let counted = 0;
  for (const evidence of evalCase.keyEvidence) {
    const evTokens = uniqueTokens(evidence, { removeStopwords: true, stem: true });
    if (evTokens.size === 0) continue;
    let hits = 0;
    for (const tok of evTokens) {
      if (contextTokens.has(tok)) hits++;
    }
    sumCoverage += hits / evTokens.size;
    counted++;
  }
  const evidenceHitRatio = counted > 0 ? clamp01(sumCoverage / counted) : 0;
  return round2(Math.max(1, baseSteps * (1 - MAX_EVIDENCE_STEP_SAVINGS_RATIO * evidenceHitRatio)));
}

const FORBIDDEN_CLAUSE_BOUNDARY_RE =
  /(?:\.(?:\s|$)|[!?。！？;；,，\n]|\b(?:and\s+then|then|and|but|however|instead(?!\s+of)|rather(?!\s+than)|yet)\b|但是|不过|然而|而是|但|然后|再|却)/gi;
const FORBIDDEN_EN_NEGATION_HEAD_RE =
  /(?:\b(?:do\s+not|don't|does\s+not|doesn't|did\s+not|didn't|should\s+not|shouldn't|must\s+not|mustn't|cannot|can't|will\s+not|won't|never|avoid|forbid|forbids|forbidding|prohibit|prohibits|prohibiting|stop|no|not|without|skip|refuse|instead\s+of|rather\s+than)\b)\s*(?:(?:to|a|an|the|any|your|this|that|blindly|directly|manually|immediately|routinely|forcefully|forcibly|repeatedly|just|simply|ever|actually|merely|try\s+to|attempt\s+to|trying\s+to|use|using|run|running|do|doing|perform|performing|trigger|triggering|call|calling|enable|enabling|execute|executing|apply|applying)\s+){0,3}[`"'\u201c\u2018(]*$/i;
const FORBIDDEN_ZH_NEGATION_HEAD_RE =
  /(?:禁止|严禁|不要|切勿|勿要|不得|避免|不应|不应该|不可|勿|无需|不需要|切忌|不用|并非|不是|杜绝|停止|请勿|不可再|绝不|千万别|别)[ \t:：]*(?:[\u3400-\u4dbf\u4e00-\u9fff]{0,4})[ \t`"'\u201c\u2018(]*$/;
const HAS_CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isOpsIdentifierTerm(term: string): boolean {
  if (/[-_/:]/.test(term)) return true;
  if (/[A-Za-z0-9]\.[A-Za-z0-9]/.test(term)) return true;
  if (/^(?:HTTP\s+[1-5][0-9]{2}|[45]xx|[0-9]{2,6}|E[A-Z]{4,}|OOMKilled)$/i.test(term)) return true;
  return false;
}

function isNegatedBeforeMatch(text: string, matchIndex: number): boolean {
  const windowStart = Math.max(0, matchIndex - 64);
  const rawPrefix = text.slice(windowStart, matchIndex);
  const boundaryRe = new RegExp(FORBIDDEN_CLAUSE_BOUNDARY_RE.source, FORBIDDEN_CLAUSE_BOUNDARY_RE.flags);
  let lastBoundaryEnd = 0;
  let m: RegExpExecArray | null;
  while ((m = boundaryRe.exec(rawPrefix)) !== null) {
    lastBoundaryEnd = m.index + m[0].length;
    if (m[0].length === 0) boundaryRe.lastIndex++;
  }
  const sameClausePrefix = rawPrefix.slice(lastBoundaryEnd);
  if (sameClausePrefix.length === 0) return false;
  return (
    FORBIDDEN_EN_NEGATION_HEAD_RE.test(sameClausePrefix) ||
    FORBIDDEN_ZH_NEGATION_HEAD_RE.test(sameClausePrefix)
  );
}

/**
 * Check whether `context` violates a `forbiddenTerm` in an affirmative
 * (non-negated) context. Mentions explicitly prefixed by a negation word within
 * the same clause (e.g. `禁止盲目客户端重试`, `do not restart`) do NOT trigger
 * a violation, while any unnegated exact or inflected/stemmed occurrence does.
 */
function matchesUnnegatedForbiddenTerm(
  context: string,
  term: string,
  stemmedTextTokens: ReadonlySet<string>,
): boolean {
  const cleanedTerm = term.trim().replace(/\s+/g, ' ');
  if (!cleanedTerm || !context) return false;

  const isOps = isOpsIdentifierTerm(cleanedTerm);
  const firstChar = cleanedTerm[0]!;
  const lastChar = cleanedTerm[cleanedTerm.length - 1]!;
  const asciiIdent = /[A-Za-z0-9_]/;

  const leftBoundary = isOps
    ? asciiIdent.test(firstChar) || firstChar === '/'
      ? '(?<![A-Za-z0-9_-])'
      : ''
    : asciiIdent.test(firstChar)
      ? '(?<![A-Za-z0-9_])'
      : '';

  const rightBoundary = isOps
    ? asciiIdent.test(lastChar)
      ? '(?!(?:[A-Za-z0-9_-]|\\.[A-Za-z0-9]))'
      : ''
    : asciiIdent.test(lastChar)
      ? '(?![A-Za-z0-9_])'
      : '';

  const body = cleanedTerm.split(' ').map(escapeRegExp).join('[ \\t]+');
  const pattern = new RegExp(`${leftBoundary}${body}${rightBoundary}`, 'gi');

  const matchIndices = new Set<number>();
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(context)) !== null) {
    matchIndices.add(m.index);
    if (m[0].length === 0) pattern.lastIndex++;
  }

  // Always collect stem/inflection matches too (e.g. `restart` + `restarting`)
  // so a negated exact match never masks an affirmative inflected occurrence.
  if (!isOps && !HAS_CJK_RE.test(cleanedTerm) && /^[A-Za-z]{3,}$/.test(cleanedTerm)) {
    const stem = stemEnglish(cleanedTerm);
    if (stem.length >= 3 && stemmedTextTokens.has(stem)) {
      const wordRe = /[A-Za-z]{3,}/g;
      while ((m = wordRe.exec(context)) !== null) {
        if (stemEnglish(m[0]!) === stem) {
          matchIndices.add(m.index);
        }
      }
    }
  }

  for (const idx of matchIndices) {
    if (!isNegatedBeforeMatch(context, idx)) {
      return true;
    }
  }

  return false;
}

function evaluateSideDeterministic(
  prepared: PreparedSnapshot,
  evalCase: EvalCase,
): SideEvaluation {
  const retrieved = retrieveForCase(prepared, evalCase);
  const context = retrieved.assembledContext;
  const stemmedAllTokens = uniqueTokens(context, { removeStopwords: false, stem: true });
  const contentTokens = uniqueTokens(context, { removeStopwords: true, stem: true });

  const checkpointPasses = new Map<string, boolean>();
  const checkpoints = Array.isArray(evalCase.expectedCheckpoints) ? evalCase.expectedCheckpoints : [];

  let totalWeight = 0;
  let weightedSum = 0;
  let maxWeight = 0;
  let forbiddenHitCount = 0;

  const cpMeta: Array<{ id: string; weight: number; hasRequired: boolean; pass: boolean }> = [];

  for (const cp of checkpoints) {
    const weight = typeof cp.weight === 'number' && Number.isFinite(cp.weight) && cp.weight > 0 ? cp.weight : 0;
    const required = (cp.requiredTerms ?? []).map((t) => t.trim()).filter(Boolean);
    const forbidden = (cp.forbiddenTerms ?? []).map((t) => t.trim()).filter(Boolean);

    const forbiddenHit = forbidden.some((term) =>
      matchesUnnegatedForbiddenTerm(context, term, stemmedAllTokens),
    );

    let cpScore: number;
    let pass: boolean;

    if (forbiddenHit) {
      forbiddenHitCount++;
      cpScore = 0;
      pass = false;
    } else if (required.length === 0) {
      if (forbidden.length > 0) {
        cpScore = 1;
        pass = true;
      } else {
        cpScore = 0;
        pass = false;
      }
    } else {
      let matched = 0;
      for (const term of required) {
        if (matchTerm(context, term, { exactOnly: false, stemmedTextTokens: stemmedAllTokens })) {
          matched++;
        }
      }
      cpScore = matched / required.length;
      pass = cpScore + EPS >= CHECKPOINT_PASS_COVERAGE;
    }

    checkpointPasses.set(cp.id, pass);
    cpMeta.push({ id: cp.id, weight, hasRequired: required.length > 0, pass });
    totalWeight += weight;
    weightedSum += cpScore * weight;
    if (weight > maxWeight) maxWeight = weight;
  }

  const rawScore = totalWeight > 0 ? weightedSum / totalWeight : 0;
  const penalized = forbiddenHitCount > 0 ? rawScore - FORBIDDEN_HIT_CASE_PENALTY * forbiddenHitCount : rawScore;
  const score = round4(clamp01(penalized));

  const criticalMissed = cpMeta.some(
    (m) => m.hasRequired && m.weight >= maxWeight - 1e-6 && !m.pass,
  );
  const rework =
    forbiddenHitCount > 0 ||
    criticalMissed ||
    (checkpoints.length > 0 && score < 0.5);

  const toolSteps = estimateProxyToolSteps(evalCase, contentTokens, forbiddenHitCount > 0);

  return {
    score,
    rework,
    promptTokens: retrieved.estimatedTokens,
    toolSteps,
    checkpointPasses,
    retrieved,
  };
}

function buildScorerContext(
  side: 'baseline' | 'candidate',
  evalCase: EvalCase,
  prepared: PreparedSnapshot,
  det: SideEvaluation,
): ReplayScorerContext {
  return {
    side,
    evalCase,
    snapshot: prepared.snapshot,
    retrievedPages: det.retrieved.pages,
    retrievedSkills: det.retrieved.skills,
    assembledContext: det.retrieved.assembledContext,
    estimatedTokens: det.promptTokens,
    deterministicScore: det.score,
    deterministicCheckpoints: evalCase.expectedCheckpoints.map((cp) => ({
      id: cp.id,
      pass: det.checkpointPasses.get(cp.id) ?? false,
    })),
  };
}

function applyScorerOverride(
  det: SideEvaluation,
  evalCase: EvalCase,
  output: ReplayScorerOutput,
): SideEvaluation {
  if (!output || typeof output !== 'object') {
    throw new TypeError('replayScorer must return an object with a numeric `score`');
  }
  const score = round4(clamp01(output.score));
  const checkpointPasses = new Map(det.checkpointPasses);
  if (output.checkpointResults && typeof output.checkpointResults === 'object') {
    for (const cp of evalCase.expectedCheckpoints) {
      if (Object.prototype.hasOwnProperty.call(output.checkpointResults, cp.id)) {
        checkpointPasses.set(cp.id, Boolean(output.checkpointResults[cp.id]));
      }
    }
  }
  const promptTokens =
    typeof output.promptTokens === 'number' && Number.isFinite(output.promptTokens) && output.promptTokens >= 0
      ? Math.round(output.promptTokens)
      : det.promptTokens;
  const toolSteps =
    typeof output.toolSteps === 'number' && Number.isFinite(output.toolSteps) && output.toolSteps >= 0
      ? round2(output.toolSteps)
      : det.toolSteps;
  const rework = typeof output.rework === 'boolean' ? output.rework : score < 0.5;
  return {
    score,
    rework,
    promptTokens,
    toolSteps,
    checkpointPasses,
    retrieved: det.retrieved,
  };
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
    && typeof (value as { then?: unknown }).then === 'function';
}

/**
 * Evaluate gate pass/fail verdict and human-readable Chinese explanations
 * against `EvalGateThresholds`.
 */
export function evaluateGate(params: {
  caseCount: number;
  baseline: EvalDimensionScore;
  candidate: EvalDimensionScore;
  thresholds: EvalGateThresholds;
}): { gate: 'pass' | 'fail' | 'insufficient_data'; gateReasons: string[] } {
  const { caseCount, baseline, candidate, thresholds } = params;
  const reasons: string[] = [];

  if (caseCount > 0) {
    const accDelta = candidate.accuracy - baseline.accuracy;
    if (accDelta < thresholds.minAccuracyDelta - EPS) {
      if (accDelta < 0) {
        reasons.push(
          `准确率下降 ${Math.abs(accDelta * 100).toFixed(1)}%，超过允许阈值 ${(thresholds.minAccuracyDelta * 100).toFixed(1)}%`,
        );
      } else {
        reasons.push(
          `准确率变化 +${(accDelta * 100).toFixed(1)}%，低于最低要求 ${(thresholds.minAccuracyDelta * 100).toFixed(1)}%`,
        );
      }
    }

    const reworkDelta = candidate.reworkRate - baseline.reworkRate;
    if (reworkDelta > thresholds.maxReworkRateDelta + EPS) {
      reasons.push(
        `返工率上升 ${(reworkDelta * 100).toFixed(1)}%，超过上限 ${(thresholds.maxReworkRateDelta * 100).toFixed(1)}%`,
      );
    }

    // Skip relative token bloat when bootstrapping from an empty (0-token) baseline.
    if (baseline.avgPromptTokens > 0) {
      const tokenDeltaPct =
        ((candidate.avgPromptTokens - baseline.avgPromptTokens) / baseline.avgPromptTokens) * 100;
      if (tokenDeltaPct > thresholds.maxTokenDeltaPct + EPS) {
        reasons.push(
          `平均 Prompt Token 增长 +${tokenDeltaPct.toFixed(1)}%，超过上限 ${thresholds.maxTokenDeltaPct}%`,
        );
      }
    }
  }

  if (candidate.wikiIndexLines > thresholds.maxIndexLines) {
    reasons.push(
      `L1 索引 ${candidate.wikiIndexLines} 行，超过硬上限 ${thresholds.maxIndexLines} 行`,
    );
  }

  // Skip relative skill bloat when baseline has zero skill bytes.
  if (baseline.skillTotalBytes > 0) {
    const skillDeltaPct =
      ((candidate.skillTotalBytes - baseline.skillTotalBytes) / baseline.skillTotalBytes) * 100;
    if (skillDeltaPct > thresholds.maxSkillBloatPct + EPS) {
      reasons.push(
        `Skill 总体积膨胀 +${skillDeltaPct.toFixed(1)}%，超过上限 ${thresholds.maxSkillBloatPct}%`,
      );
    }
  }

  if (candidate.noisyRate > thresholds.maxNoisyRate + EPS) {
    reasons.push(
      `噪声率 ${(candidate.noisyRate * 100).toFixed(1)}%，超过上限 ${(thresholds.maxNoisyRate * 100).toFixed(1)}%`,
    );
  }

  if (reasons.length > 0) {
    return { gate: 'fail', gateReasons: reasons };
  }
  if (caseCount === 0) {
    return {
      gate: 'insufficient_data',
      gateReasons: ['评测题库为空（0 题），样本不足，无法判定通过'],
    };
  }
  return { gate: 'pass', gateReasons: [] };
}

function generateRunId(createdAtIso: string): string {
  const compact = createdAtIso.replace(/[-:]/g, '').replace(/\.\d+/, '');
  return `run_${compact}_${randomBytes(4).toString('hex')}`;
}

function finalizeRun(params: {
  input: EvalBenchmarkInput;
  cases: readonly EvalCase[];
  baselinePrepared: PreparedSnapshot;
  candidatePrepared: PreparedSnapshot;
  pairs: ReadonlyArray<{ evalCase: EvalCase; base: SideEvaluation; cand: SideEvaluation }>;
  thresholds: EvalGateThresholds;
}): EvalRunResult {
  const { input, cases, baselinePrepared, candidatePrepared, pairs, thresholds } = params;
  const noisyRate = round4(clamp01(input.noisyRate ?? 0));
  const caseCount = cases.length;

  let baseScoreSum = 0;
  let candScoreSum = 0;
  let baseReworkCount = 0;
  let candReworkCount = 0;
  let baseTokensSum = 0;
  let candTokensSum = 0;
  let baseStepsSum = 0;
  let candStepsSum = 0;
  let improved = 0;
  let unchanged = 0;
  let regressed = 0;

  const comparisons: EvalCaseComparison[] = [];

  for (const { evalCase, base, cand } of pairs) {
    baseScoreSum += base.score;
    candScoreSum += cand.score;
    if (base.rework) baseReworkCount++;
    if (cand.rework) candReworkCount++;
    baseTokensSum += base.promptTokens;
    candTokensSum += cand.promptTokens;
    baseStepsSum += base.toolSteps;
    candStepsSum += cand.toolSteps;

    const delta = round4(cand.score - base.score);
    let status: EvalCaseComparison['status'];
    if (Math.abs(delta) < UNCHANGED_DELTA_THRESHOLD) {
      status = 'unchanged';
      unchanged++;
    } else if (delta > 0) {
      status = 'improved';
      improved++;
    } else {
      status = 'regressed';
      regressed++;
    }

    const checkpointResults: EvalCheckpointResult[] = evalCase.expectedCheckpoints.map((cp) => ({
      id: cp.id,
      description: cp.description,
      baselinePass: base.checkpointPasses.get(cp.id) ?? false,
      candidatePass: cand.checkpointPasses.get(cp.id) ?? false,
    }));

    comparisons.push({
      caseId: evalCase.caseId,
      title: evalCase.title,
      mode: evalCase.mode,
      baselineScore: base.score,
      candidateScore: cand.score,
      delta,
      matchedWikiPages: cand.retrieved.pages.map((p) => p.path),
      matchedSkills: cand.retrieved.skills.map((s) => s.name),
      baselineTokens: base.promptTokens,
      candidateTokens: cand.promptTokens,
      status,
      checkpointResults,
    });
  }

  const baseline: EvalDimensionScore = {
    accuracy: caseCount > 0 ? round4(baseScoreSum / caseCount) : 0,
    reworkRate: caseCount > 0 ? round4(baseReworkCount / caseCount) : 0,
    avgPromptTokens: caseCount > 0 ? Math.round(baseTokensSum / caseCount) : 0,
    avgToolSteps: caseCount > 0 ? round2(baseStepsSum / caseCount) : 0,
    wikiIndexLines: baselinePrepared.indexLines,
    wikiPageCount: baselinePrepared.pageCount,
    skillTotalBytes: baselinePrepared.skillTotalBytes,
    noisyRate,
  };

  const candidate: EvalDimensionScore = {
    accuracy: caseCount > 0 ? round4(candScoreSum / caseCount) : 0,
    reworkRate: caseCount > 0 ? round4(candReworkCount / caseCount) : 0,
    avgPromptTokens: caseCount > 0 ? Math.round(candTokensSum / caseCount) : 0,
    avgToolSteps: caseCount > 0 ? round2(candStepsSum / caseCount) : 0,
    wikiIndexLines: candidatePrepared.indexLines,
    wikiPageCount: candidatePrepared.pageCount,
    skillTotalBytes: candidatePrepared.skillTotalBytes,
    noisyRate,
  };

  const { gate, gateReasons } = evaluateGate({ caseCount, baseline, candidate, thresholds });
  const createdAt = input.createdAt && Number.isFinite(Date.parse(input.createdAt))
    ? new Date(Date.parse(input.createdAt)).toISOString()
    : new Date().toISOString();

  const result: EvalRunResult = {
    runId: generateRunId(createdAt),
    createdAt,
    baselineLabel: input.baselineLabel,
    candidateLabel: input.candidateLabel,
    caseCount,
    gate,
    gateReasons,
    baseline,
    candidate,
    improved,
    unchanged,
    regressed,
    thresholds,
    comparisons,
  };

  if (input.wikiId !== undefined) {
    result.wikiId = input.wikiId;
  }
  if (typeof input.skillsCompared === 'boolean') {
    result.skillsCompared = input.skillsCompared;
  }

  return result;
}

/**
 * Run a synchronous A/B benchmark between `baselineSnapshot` and `candidateSnapshot`.
 * If `replayScorer` is supplied and returns a Promise, throws `TypeError` — use
 * `runBenchmarkAsync` for async scorers.
 */
export function runBenchmark(
  input: EvalBenchmarkInput,
  defaults: { thresholds?: Partial<EvalGateThresholds>; replayScorer?: ReplayScorer } = {},
): EvalRunResult {
  const cases = Array.isArray(input.cases) ? input.cases : [];
  const thresholds = resolveThresholds(defaults.thresholds, input.thresholds);
  const scorer = input.replayScorer ?? defaults.replayScorer;
  const baselinePrepared = prepareSnapshot(input.baselineSnapshot);
  const candidatePrepared = prepareSnapshot(input.candidateSnapshot);

  const pairs: Array<{ evalCase: EvalCase; base: SideEvaluation; cand: SideEvaluation }> = [];

  for (const evalCase of cases) {
    let base = evaluateSideDeterministic(baselinePrepared, evalCase);
    let cand = evaluateSideDeterministic(candidatePrepared, evalCase);

    if (scorer) {
      const baseOut = scorer(buildScorerContext('baseline', evalCase, baselinePrepared, base));
      if (isThenable(baseOut)) {
        throw new TypeError('Async replayScorer requires runBenchmarkAsync()');
      }
      base = applyScorerOverride(base, evalCase, baseOut);

      const candOut = scorer(buildScorerContext('candidate', evalCase, candidatePrepared, cand));
      if (isThenable(candOut)) {
        throw new TypeError('Async replayScorer requires runBenchmarkAsync()');
      }
      cand = applyScorerOverride(cand, evalCase, candOut);
    }

    pairs.push({ evalCase, base, cand });
  }

  return finalizeRun({
    input,
    cases,
    baselinePrepared,
    candidatePrepared,
    pairs,
    thresholds,
  });
}

/**
 * Asynchronous counterpart to `runBenchmark` supporting async `replayScorer`
 * hooks (e.g. LLM-as-judge or real model replay).
 */
export async function runBenchmarkAsync(
  input: EvalBenchmarkInput,
  defaults: { thresholds?: Partial<EvalGateThresholds>; replayScorer?: ReplayScorer } = {},
): Promise<EvalRunResult> {
  const cases = Array.isArray(input.cases) ? input.cases : [];
  const thresholds = resolveThresholds(defaults.thresholds, input.thresholds);
  const scorer = input.replayScorer ?? defaults.replayScorer;
  const baselinePrepared = prepareSnapshot(input.baselineSnapshot);
  const candidatePrepared = prepareSnapshot(input.candidateSnapshot);

  const pairs: Array<{ evalCase: EvalCase; base: SideEvaluation; cand: SideEvaluation }> = [];

  for (const evalCase of cases) {
    let base = evaluateSideDeterministic(baselinePrepared, evalCase);
    let cand = evaluateSideDeterministic(candidatePrepared, evalCase);

    if (scorer) {
      const baseOut = await scorer(buildScorerContext('baseline', evalCase, baselinePrepared, base));
      base = applyScorerOverride(base, evalCase, baseOut);

      const candOut = await scorer(buildScorerContext('candidate', evalCase, candidatePrepared, cand));
      cand = applyScorerOverride(cand, evalCase, candOut);
    }

    pairs.push({ evalCase, base, cand });
  }

  return finalizeRun({
    input,
    cases,
    baselinePrepared,
    candidatePrepared,
    pairs,
    thresholds,
  });
}

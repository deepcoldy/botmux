/**
 * Team Trace Analytics aggregator aligned with `CONTRACT.md` Section 4.
 *
 * Uses `Map` / prototype-safe plain-object projection so untrusted `status`
 * values (e.g. `"__proto__"`) can never pollute prototypes.
 */

import {
  extractTraceAnalyticsSnippet,
  normalizeTrace,
  scrubSensitiveText,
} from './distiller.js';
import { uniqueTokens } from './tokenizer.js';
import type { EvalFeedbackEvent, TeamTraceAnalytics } from './types.js';

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_TOP_SKILLS = 20;
const MAX_DETOUR_TRACES = 10;
const MAX_TOP_KEYWORDS = 20;

const ANALYTICS_NOISE_TERMS = new Set([
  'http', 'https', 'get', 'post', 'put', 'delete', 'patch', 'head', 'options',
  'empty', 'signal', 'unknown', 'default', 'general', 'oncall', 'status',
  'check', 'checked', 'checking', 'result', 'results', 'value', 'values',
  'item', 'items', 'data', 'info', 'warn', 'debug', 'trace', 'traces',
  'message', 'messages', 'session', 'sessions', 'user', 'users', 'line', 'lines',
  'file', 'files', 'text', 'note', 'notes', 'summary', 'report',
]);

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function extractUtcDay(iso?: string): string | null {
  if (!iso) return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(iso);
  if (match) return match[1]!;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Aggregate team-level trace metrics and micro-feedback statistics.
 */
export function computeAnalytics(
  traces: readonly unknown[],
  feedbackEvents: readonly EvalFeedbackEvent[] = [],
  opts: { generatedAt?: string } = {},
): TeamTraceAnalytics {
  const generatedAt = opts.generatedAt ?? new Date().toISOString();
  const list = Array.isArray(traces) ? traces : [];
  const totalTraces = list.length;

  const byModeCounts = { oncall: 0, general: 0, unknown: 0 };
  const statusMap = new Map<string, number>();
  const contributorMap = new Map<
    string,
    { count: number; sumTurns: number; sumTools: number; errorCount: number }
  >();
  const dayMap = new Map<string, { oncall: number; general: number; unknown: number }>();
  const skillMap = new Map<string, { hits: number; sumTurns: number }>();
  const keywordDf = new Map<string, number>();
  const detours: Array<{
    score: number;
    traceId: string;
    title: string;
    mode: string;
    turnCount: number;
    toolCallCount: number;
    errorCount: number;
  }> = [];

  let sumTurns = 0;
  let sumTools = 0;
  let tracesWithErrors = 0;
  let uncoveredTraces = 0;

  for (const raw of list) {
    const norm = normalizeTrace(raw);
    if (norm.mode === 'oncall') {
      byModeCounts.oncall++;
    } else if (norm.mode === 'general') {
      byModeCounts.general++;
    } else {
      byModeCounts.unknown++;
    }

    const statusKey = FORBIDDEN_RECORD_KEYS.has(norm.status) ? 'unknown' : norm.status || 'unknown';
    statusMap.set(statusKey, (statusMap.get(statusKey) ?? 0) + 1);

    const contrib = contributorMap.get(norm.contributor) ?? {
      count: 0,
      sumTurns: 0,
      sumTools: 0,
      errorCount: 0,
    };
    contrib.count++;
    contrib.sumTurns += norm.turnCount;
    contrib.sumTools += norm.toolCallCount;
    contrib.errorCount += norm.errorCount;
    contributorMap.set(norm.contributor, contrib);

    const day = extractUtcDay(norm.createdAt ?? norm.updatedAt);
    if (day) {
      const bucket = dayMap.get(day) ?? { oncall: 0, general: 0, unknown: 0 };
      if (norm.mode === 'oncall') bucket.oncall++;
      else if (norm.mode === 'general') bucket.general++;
      else bucket.unknown++;
      dayMap.set(day, bucket);
    }

    sumTurns += norm.turnCount;
    sumTools += norm.toolCallCount;
    if (norm.errorCount > 0) tracesWithErrors++;

    if (norm.loadedSkills.length === 0) {
      uncoveredTraces++;
    } else {
      // `norm.loadedSkills` is already deduplicated per trace.
      for (const skill of norm.loadedSkills) {
        const entry = skillMap.get(skill) ?? { hits: 0, sumTurns: 0 };
        entry.hits++;
        entry.sumTurns += norm.turnCount;
        skillMap.set(skill, entry);
      }
    }

    const { title, searchText } = extractTraceAnalyticsSnippet(norm);
    const safeTraceId = scrubSensitiveText(norm.sourceTraceId).trim() || 'unknown';
    detours.push({
      score: norm.turnCount * 2 + norm.toolCallCount + norm.errorCount * 3,
      traceId: safeTraceId,
      title,
      mode: norm.mode,
      turnCount: norm.turnCount,
      toolCallCount: norm.toolCallCount,
      errorCount: norm.errorCount,
    });

    // Count document frequency (at most once per trace per term).
    const terms = uniqueTokens(searchText, { removeStopwords: true, stem: true });
    for (const term of terms) {
      if (term.length < 2) continue;
      if (ANALYTICS_NOISE_TERMS.has(term)) continue;
      if (/^\d+$/.test(term) && !/^[45][0-9]{2}$/.test(term)) continue;
      keywordDf.set(term, (keywordDf.get(term) ?? 0) + 1);
    }
  }

  const byStatus: Record<string, number> = {};
  for (const [status, count] of Array.from(statusMap.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
    if (FORBIDDEN_RECORD_KEYS.has(status)) continue;
    Object.defineProperty(byStatus, status, {
      value: count,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  const byContributor = Array.from(contributorMap.entries())
    .map(([contributor, stats]) => ({
      contributor,
      count: stats.count,
      avgTurns: round2(stats.sumTurns / stats.count),
      avgTools: round2(stats.sumTools / stats.count),
      errorCount: stats.errorCount,
    }))
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.contributor.localeCompare(b.contributor);
    });

  const byMode: TeamTraceAnalytics['byMode'] =
    byModeCounts.unknown > 0
      ? { oncall: byModeCounts.oncall, general: byModeCounts.general, unknown: byModeCounts.unknown }
      : { oncall: byModeCounts.oncall, general: byModeCounts.general };

  const byDay = Array.from(dayMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, counts]) =>
      counts.unknown > 0
        ? { date, oncall: counts.oncall, general: counts.general, unknown: counts.unknown }
        : { date, oncall: counts.oncall, general: counts.general },
    );

  const topSkills = Array.from(skillMap.entries())
    .map(([skill, stats]) => ({
      skill,
      hits: stats.hits,
      avgTurns: round2(stats.sumTurns / stats.hits),
    }))
    .sort((a, b) => {
      if (b.hits !== a.hits) return b.hits - a.hits;
      return a.skill.localeCompare(b.skill);
    })
    .slice(0, MAX_TOP_SKILLS);

  const detourTraces = detours
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.traceId.localeCompare(b.traceId);
    })
    .slice(0, MAX_DETOUR_TRACES)
    .map(({ traceId, title, mode, turnCount, toolCallCount, errorCount }) => ({
      traceId,
      title,
      mode,
      turnCount,
      toolCallCount,
      errorCount,
    }));

  const topKeywords = Array.from(keywordDf.entries())
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      if (b[0].length !== a[0].length) return b[0].length - a[0].length;
      return a[0].localeCompare(b[0]);
    })
    .slice(0, MAX_TOP_KEYWORDS)
    .map(([term, count]) => ({ term, count }));

  const feedbackSummary = {
    accepted: 0,
    snoozed: 0,
    dismissed_noisy: 0,
    corrected: 0,
    noisyRate: 0,
  };
  if (Array.isArray(feedbackEvents)) {
    for (const ev of feedbackEvents) {
      const verdict = typeof ev?.verdict === 'string' ? ev.verdict.trim().toLowerCase() : '';
      if (verdict === 'accepted') feedbackSummary.accepted++;
      else if (verdict === 'snoozed') feedbackSummary.snoozed++;
      else if (verdict === 'dismissed_noisy') feedbackSummary.dismissed_noisy++;
      else if (verdict === 'corrected') feedbackSummary.corrected++;
    }
  }
  const totalFeedback =
    feedbackSummary.accepted +
    feedbackSummary.snoozed +
    feedbackSummary.dismissed_noisy +
    feedbackSummary.corrected;
  feedbackSummary.noisyRate =
    totalFeedback > 0 ? round4(feedbackSummary.dismissed_noisy / totalFeedback) : 0;

  return {
    generatedAt,
    totalTraces,
    byMode,
    byStatus,
    byContributor,
    byDay,
    avgTurns: totalTraces > 0 ? round2(sumTurns / totalTraces) : 0,
    avgToolCalls: totalTraces > 0 ? round2(sumTools / totalTraces) : 0,
    errorRate: totalTraces > 0 ? round4(tracesWithErrors / totalTraces) : 0,
    topSkills,
    uncoveredTraces,
    detourTraces,
    topKeywords,
    feedbackSummary,
  };
}

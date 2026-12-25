import { createHash } from 'node:crypto';
import { sanitizeWikiSingleLine } from '../wiki/inbox-format.js';
import { writeWikiInboxNote, type WikiInboxNoteResult } from '../wiki/index.js';
import { COGNITION_CONTRACT_SCHEMA_VERSION } from './types.js';

/** Canonical failure attribution categories separating ontology gaps from model reasoning errors. */
export const TRAJECTORY_ATTRIBUTION_CATEGORIES = [
  'missing_ontology_context',
  'stale_entity',
  'ambiguous_alias',
  'permission_boundary',
  'reasoning_error',
  'external_failure',
] as const;

export type TrajectoryAttributionCategory = (typeof TRAJECTORY_ATTRIBUTION_CATEGORIES)[number];

export interface TrajectoryAttributionEvent {
  schemaVersion?: typeof COGNITION_CONTRACT_SCHEMA_VERSION;
  eventId: string;
  traceId: string;
  category: TrajectoryAttributionCategory;
  summary: string;
  /** Target entity ID, alias, or logical subject where the gap occurred. */
  targetSubject: string;
  /** Optional suggested relation predicate (e.g. `depends_on`, `owns`). */
  suggestedRelation?: string;
  /** Optional suggested target entity ID for a missing relation edge. */
  suggestedTargetEntity?: string;
  evidenceRefs?: string[];
  observedAt: string;
}

export type OntologyEvolutionProposalKind =
  | 'add_entity_or_relation'
  | 'update_or_supersede'
  | 'disambiguate_alias';

export interface OntologyEvolutionProposal {
  proposalId: string;
  kind: OntologyEvolutionProposalKind;
  category: 'missing_ontology_context' | 'stale_entity' | 'ambiguous_alias';
  targetSubject: string;
  suggestedRelation?: string;
  suggestedTargetEntity?: string;
  frequency: number;
  traceIds: string[];
  evidenceRefs: string[];
  summary: string;
  latestObservedAt: string;
}

export interface AggregateTrajectoryAttributionResult {
  totalEvents: number;
  ontologyActionableEvents: number;
  ignoredNonOntologyEvents: number;
  proposals: OntologyEvolutionProposal[];
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function proposalKindForCategory(
  category: TrajectoryAttributionCategory,
): OntologyEvolutionProposalKind | null {
  switch (category) {
    case 'missing_ontology_context':
      return 'add_entity_or_relation';
    case 'stale_entity':
      return 'update_or_supersede';
    case 'ambiguous_alias':
      return 'disambiguate_alias';
    // Reasoning errors, external infra faults, and legitimate Ring 0 permission denials
    // MUST NEVER mutate or pollute the ontology.
    case 'permission_boundary':
    case 'reasoning_error':
    case 'external_failure':
      return null;
  }
}

/**
 * Deterministically aggregates failure trajectory attribution events into
 * concrete ontology evolution proposals, filtering out model reasoning errors,
 * transient external failures, and legitimate security boundary denials.
 */
export function aggregateTrajectoryAttributions(
  events: readonly TrajectoryAttributionEvent[],
  opts?: { minFrequency?: number; maxProposals?: number },
): AggregateTrajectoryAttributionResult {
  const minFrequency = Math.max(1, Math.floor(opts?.minFrequency ?? 2));
  const maxProposals = Math.max(1, Math.min(100, Math.floor(opts?.maxProposals ?? 20)));

  interface Cluster {
    kind: OntologyEvolutionProposalKind;
    category: 'missing_ontology_context' | 'stale_entity' | 'ambiguous_alias';
    targetSubject: string;
    suggestedRelation?: string;
    suggestedTargetEntity?: string;
    traceIds: Set<string>;
    evidenceRefs: Set<string>;
    summaries: string[];
    latestObservedAt: string;
  }

  const clusters = new Map<string, Cluster>();
  let ontologyActionableEvents = 0;
  let ignoredNonOntologyEvents = 0;

  for (const event of events) {
    const kind = proposalKindForCategory(event.category);
    if (!kind) {
      ignoredNonOntologyEvents += 1;
      continue;
    }
    const targetSubject = sanitizeWikiSingleLine(event.targetSubject);
    if (!targetSubject) {
      ignoredNonOntologyEvents += 1;
      continue;
    }
    ontologyActionableEvents += 1;

    const suggestedRelation = event.suggestedRelation
      ? sanitizeWikiSingleLine(event.suggestedRelation)
      : undefined;
    const suggestedTargetEntity = event.suggestedTargetEntity
      ? sanitizeWikiSingleLine(event.suggestedTargetEntity)
      : undefined;

    const clusterKey = [
      event.category,
      targetSubject.toLowerCase(),
      (suggestedRelation ?? '').toLowerCase(),
      (suggestedTargetEntity ?? '').toLowerCase(),
    ].join('\0');

    let cluster = clusters.get(clusterKey);
    if (!cluster) {
      cluster = {
        kind,
        category: event.category as Cluster['category'],
        targetSubject,
        ...(suggestedRelation ? { suggestedRelation } : {}),
        ...(suggestedTargetEntity ? { suggestedTargetEntity } : {}),
        traceIds: new Set<string>(),
        evidenceRefs: new Set<string>(),
        summaries: [],
        latestObservedAt: event.observedAt,
      };
      clusters.set(clusterKey, cluster);
    }

    cluster.traceIds.add(sanitizeWikiSingleLine(event.traceId) || event.eventId);
    for (const ref of event.evidenceRefs ?? []) {
      const cleaned = sanitizeWikiSingleLine(ref);
      if (cleaned) cluster.evidenceRefs.add(cleaned);
    }
    const cleanedSummary = sanitizeWikiSingleLine(event.summary);
    if (cleanedSummary && cluster.summaries.length < 3 && !cluster.summaries.includes(cleanedSummary)) {
      cluster.summaries.push(cleanedSummary);
    }
    if (event.observedAt > cluster.latestObservedAt) {
      cluster.latestObservedAt = event.observedAt;
    }
  }

  const proposals: OntologyEvolutionProposal[] = [];
  for (const [clusterKey, cluster] of clusters.entries()) {
    const frequency = cluster.traceIds.size;
    if (frequency < minFrequency) continue;
    const proposalId = `prop-${createHash('sha256').update(clusterKey).digest('hex').slice(0, 12)}`;
    const relationHint =
      cluster.suggestedRelation && cluster.suggestedTargetEntity
        ? ` (${cluster.targetSubject} -[${cluster.suggestedRelation}]-> ${cluster.suggestedTargetEntity})`
        : '';
    proposals.push({
      proposalId,
      kind: cluster.kind,
      category: cluster.category,
      targetSubject: cluster.targetSubject,
      ...(cluster.suggestedRelation ? { suggestedRelation: cluster.suggestedRelation } : {}),
      ...(cluster.suggestedTargetEntity ? { suggestedTargetEntity: cluster.suggestedTargetEntity } : {}),
      frequency,
      traceIds: [...cluster.traceIds].sort(compareAscii),
      evidenceRefs: [...cluster.evidenceRefs].sort(compareAscii),
      summary: `${cluster.kind}${relationHint}: ${cluster.summaries[0] ?? cluster.category}`,
      latestObservedAt: cluster.latestObservedAt,
    });
  }

  proposals.sort((a, b) => {
    if (b.frequency !== a.frequency) return b.frequency - a.frequency;
    return compareAscii(a.proposalId, b.proposalId);
  });

  return {
    totalEvents: events.length,
    ontologyActionableEvents,
    ignoredNonOntologyEvents,
    proposals: proposals.slice(0, maxProposals),
  };
}

/**
 * Stages qualifying ontology evolution proposals into `<wikiDir>/inbox/` using
 * the single-writer atomic inbox protocol so downstream Wiki Compilers / RSI
 * gates can review, compile, and lint them without concurrent write conflicts.
 */
export function stageOntologyEvolutionProposals(
  wikiDir: string,
  proposals: readonly OntologyEvolutionProposal[],
  opts?: { createdAt?: string },
): WikiInboxNoteResult[] {
  const results: WikiInboxNoteResult[] = [];
  for (const proposal of proposals) {
    const bodyLines = [
      `Proposal ID: ${proposal.proposalId}`,
      `Category: ${proposal.category} (frequency=${proposal.frequency} traces)`,
      `Summary: ${proposal.summary}`,
      ...(proposal.suggestedRelation && proposal.suggestedTargetEntity
        ? [`Suggested edge: ${proposal.targetSubject} -[${proposal.suggestedRelation}]-> ${proposal.suggestedTargetEntity}`]
        : []),
      `Traces: ${proposal.traceIds.slice(0, 8).join(', ')}`,
    ];
    const written = writeWikiInboxNote(wikiDir, {
      source: 'trajectory_attribution',
      entity: proposal.targetSubject,
      kind: proposal.kind === 'update_or_supersede' ? 'decision' : 'entity',
      title: `Ontology proposal: ${proposal.kind} (${proposal.targetSubject})`,
      body: bodyLines.join('\n'),
      refs: [...proposal.traceIds.slice(0, 8), ...proposal.evidenceRefs.slice(0, 8)],
      confidence: proposal.frequency >= 3 ? 'high' : 'medium',
      createdAt: opts?.createdAt ?? proposal.latestObservedAt,
    });
    results.push(written);
  }
  return results;
}

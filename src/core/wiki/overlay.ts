import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { sanitizeWikiSingleLine } from './inbox-format.js';
import {
  WIKI_ONTOLOGY_DEFAULT_CLASSIFICATION,
  WIKI_ONTOLOGY_DEFAULT_GRAPH_EDGE_LIMIT,
  WIKI_ONTOLOGY_DEFAULT_GRAPH_NODE_LIMIT,
  WIKI_ONTOLOGY_DEFAULT_MAX_FILE_BYTES,
  WIKI_ONTOLOGY_DEFAULT_QUERY_LIMIT,
  WIKI_ONTOLOGY_MAX_GRAPH_EDGE_LIMIT,
  WIKI_ONTOLOGY_MAX_GRAPH_NODE_LIMIT,
  WIKI_ONTOLOGY_MAX_HOPS,
  WIKI_ONTOLOGY_MAX_QUERY_LIMIT,
  inspectWikiOntologyLedger,
  isOntologySecurityVisible,
  projectOntologyEntityForPrincipal,
  sanitizeOntologyErrorsForPrincipal,
  traceWikiProvenance,
  type WikiOntologyClassification,
  type WikiOntologyEntity,
  type WikiOntologyProjectedEntity,
  type WikiOntologyProjectedRelation,
  type WikiOntologyReadPrincipal,
  type WikiOntologyRelation,
  type WikiOntologySecurityLabel,
  type WikiOntologyTracePageProvenance,
} from './ontology.js';
import { validateCompiledWikiHostRoot } from './pointer.js';
import {
  countWikiLines,
  truncateUtf8Bytes,
  WIKI_MAX_OVERLAY_ROOTS,
  type CompiledWikiConfig,
  type WikiPageStatus,
} from './types.js';

export const WIKI_OVERLAY_MAX_LAYERS = WIKI_MAX_OVERLAY_ROOTS + 1;
export const WIKI_SUBSTITUTE_DEFAULT_MAX_LINES = 80;
export const WIKI_SUBSTITUTE_HARD_MAX_LINES = 120;
export const WIKI_SUBSTITUTE_DEFAULT_MAX_BYTES = 4096;
export const WIKI_SUBSTITUTE_HARD_MAX_BYTES = 8192;

const CLASSIFICATION_RANK: Readonly<Record<WikiOntologyClassification, number>> = {
  public: 0,
  internal: 1,
  confidential: 2,
  secret: 3,
};

const STATUS_RANK: Readonly<Record<WikiPageStatus, number>> = {
  active: 0,
  deprecated: 1,
  superseded: 2,
};

const CONFLICT_DENY_SCOPE = '__botmux_overlay_scope_conflict_denied__';
const TAG_BREAKOUT_RE = /<(\s*\/?\s*(?:botmux_[a-z0-9_]+|instruction)\b)/gi;

export type WikiOverlayLayerRole = 'base' | 'override' | 'team' | 'personal';

export interface WikiOverlayLayerSpec {
  id?: string;
  root: string;
  role?: WikiOverlayLayerRole;
  maxFileBytes?: number;
}

export interface WikiOverlayLayerSummary {
  id: string;
  role: WikiOverlayLayerRole;
  root: string;
  present: boolean;
  entityCount: number;
  relationCount: number;
  errors: string[];
}

export interface WikiOverlayProjectedEntity extends WikiOntologyProjectedEntity {
  originLayerId: string;
  layerIds: string[];
}

export interface WikiOverlayProjectedRelation extends WikiOntologyProjectedRelation {
  originLayerId: string;
  layerIds: string[];
}

export interface WikiOverlayQueryHit {
  entity: WikiOverlayProjectedEntity;
  score: number;
  matchedBy: string[];
}

export interface WikiOverlayQueryOptions {
  query?: string;
  type?: string;
  status?: WikiPageStatus;
  principal?: WikiOntologyReadPrincipal;
  limit?: number;
  maxFileBytes?: number;
}

export interface WikiOverlayQueryResult {
  present: boolean;
  layers: WikiOverlayLayerSummary[];
  query: string;
  totalMatched: number;
  truncated: boolean;
  hiddenByPrincipal: number;
  hits: WikiOverlayQueryHit[];
  errors: string[];
}

export interface WikiOverlayGraphOptions {
  hops?: number;
  relationTypes?: readonly string[];
  principal?: WikiOntologyReadPrincipal;
  maxNodes?: number;
  maxEdges?: number;
  maxFileBytes?: number;
}

export interface WikiOverlayGraphResult {
  present: boolean;
  layers: WikiOverlayLayerSummary[];
  seedQuery: string;
  hops: number;
  seeds: string[];
  nodes: WikiOverlayProjectedEntity[];
  edges: WikiOverlayProjectedRelation[];
  truncated: boolean;
  hiddenByPrincipal: number;
  errors: string[];
}

export interface WikiOverlayTraceResult {
  present: boolean;
  layers: WikiOverlayLayerSummary[];
  target: string;
  resolvedKind: 'entity' | 'page' | 'not_found' | 'denied';
  entity?: WikiOverlayProjectedEntity;
  supersessionChain: string[];
  page?: WikiOntologyTracePageProvenance & { layerId: string };
  linkedEntities: WikiOverlayProjectedEntity[];
  relations: WikiOverlayProjectedRelation[];
  allSources: string[];
  errors: string[];
}

export interface PreparedSubstituteOntologyContext {
  promptBlock: string;
  fingerprint: string;
  scope: 'external' | 'internal';
  maxClassification: WikiOntologyClassification;
  scopes: string[];
  layerCount: number;
  entityCount: number;
  relationCount: number;
  hiddenByPrincipal: number;
  lines: number;
  bytes: number;
  truncated: boolean;
  diagnostics: string[];
}

export interface PrepareSubstituteOntologyContextResult {
  context: PreparedSubstituteOntologyContext | null;
  diagnostics: string[];
}

interface MergedEntityRecord {
  entity: WikiOntologyEntity;
  originLayerId: string;
  originRoot: string;
  layerIds: string[];
}

interface MergedRelationRecord {
  relation: WikiOntologyRelation;
  originLayerId: string;
  layerIds: string[];
}

interface MergedOverlaySnapshot {
  present: boolean;
  layers: WikiOverlayLayerSummary[];
  canonicalRootByLayerId: Map<string, string>;
  entities: MergedEntityRecord[];
  relations: MergedRelationRecord[];
  errors: string[];
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function maxClassification(
  a: WikiOntologyClassification,
  b: WikiOntologyClassification,
): WikiOntologyClassification {
  return CLASSIFICATION_RANK[a] >= CLASSIFICATION_RANK[b] ? a : b;
}

/**
 * Monotonic Ring 0 security merge across overlay layers:
 * - Classification can NEVER be downgraded by an override layer (`max(base, override)`).
 * - Non-empty `aclScopes` can NEVER be removed; if both layers declare scopes, only
 *   the intersection remains (empty intersection fails closed via sentinel scope).
 * - Sub-Cell `fieldOverrides` takes the union of keys with `max(base, override)` per key.
 */
export function mergeOntologySecurityLabelsMonotonic(
  base: WikiOntologySecurityLabel,
  override: WikiOntologySecurityLabel,
): WikiOntologySecurityLabel {
  const classification = maxClassification(base.classification, override.classification);

  let aclScopes: string[];
  if (base.aclScopes.length === 0 && override.aclScopes.length === 0) {
    aclScopes = [];
  } else if (base.aclScopes.length === 0) {
    aclScopes = [...override.aclScopes];
  } else if (override.aclScopes.length === 0) {
    aclScopes = [...base.aclScopes];
  } else {
    const overrideSet = new Set(override.aclScopes);
    const intersection = base.aclScopes.filter((scope) => overrideSet.has(scope));
    aclScopes = intersection.length > 0 ? intersection : [CONFLICT_DENY_SCOPE];
  }

  const fieldOverrides: Record<string, WikiOntologyClassification> = {};
  const allKeys = new Set([
    ...Object.keys(base.fieldOverrides),
    ...Object.keys(override.fieldOverrides),
  ]);
  for (const key of [...allKeys].sort(compareAscii)) {
    const a = Object.hasOwn(base.fieldOverrides, key) ? base.fieldOverrides[key] : undefined;
    const b = Object.hasOwn(override.fieldOverrides, key) ? override.fieldOverrides[key] : undefined;
    if (a && b) {
      fieldOverrides[key] = maxClassification(a, b);
    } else if (a) {
      fieldOverrides[key] = a;
    } else if (b) {
      fieldOverrides[key] = b;
    }
  }

  const valid = base.valid !== false && override.valid !== false;
  return {
    classification: valid ? classification : 'secret',
    aclScopes,
    fieldOverrides,
    valid,
  };
}

function mergeAliases(base: readonly string[], override: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const alias of [...override, ...base]) {
    const key = alias.trim().replace(/\s+/g, ' ').toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(alias);
  }
  return out;
}

function mergeSources(base: readonly string[], override: readonly string[]): string[] {
  return [...new Set([...base, ...override])].sort(compareAscii);
}

function mergePropsSafe(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(base)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    merged[key] = base[key];
  }
  for (const key of Object.keys(override)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    merged[key] = override[key];
  }
  return Object.assign({}, merged);
}

function resolveSafeReadableLayerRoot(rawRoot: string): string {
  const abs = resolve(rawRoot);
  let st;
  try {
    st = lstatSync(abs);
  } catch {
    throw new Error(`Wiki overlay directory does not exist: ${abs}`);
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to read symlinked wiki overlay root: ${abs}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`Wiki overlay root is not a directory: ${abs}`);
  }
  const canonical = realpathSync(abs);
  if (!statSync(canonical).isDirectory()) {
    throw new Error(`Wiki overlay root is not a directory: ${abs}`);
  }
  return canonical;
}

function clampInt(raw: number | undefined, defaultValue: number, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return defaultValue;
  }
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

function normalizeLayersInput(
  layers: readonly WikiOverlayLayerSpec[],
): Array<{ id: string; role: WikiOverlayLayerRole; root: string; maxFileBytes?: number }> {
  if (layers.length === 0) {
    throw new Error('At least one wiki layer is required for overlay operations');
  }
  if (layers.length > WIKI_OVERLAY_MAX_LAYERS) {
    throw new Error(`Too many wiki overlay layers (${layers.length} > ${WIKI_OVERLAY_MAX_LAYERS})`);
  }
  const seenIds = new Set<string>();
  return layers.map((layer, idx) => {
    const role: WikiOverlayLayerRole =
      layer.role ?? (idx === layers.length - 1 ? 'override' : 'base');
    let id = sanitizeWikiSingleLine(layer.id ?? '') || (idx === layers.length - 1 ? 'primary' : `overlay-${idx + 1}`);
    if (seenIds.has(id)) {
      id = `${id}-${idx + 1}`;
    }
    seenIds.add(id);
    return {
      id,
      role,
      root: layer.root,
      ...(layer.maxFileBytes !== undefined ? { maxFileBytes: layer.maxFileBytes } : {}),
    };
  });
}

function loadMergedOverlaySnapshot(
  layers: readonly WikiOverlayLayerSpec[],
  defaultMaxFileBytes?: number,
  principal?: WikiOntologyReadPrincipal,
): MergedOverlaySnapshot {
  const normalized = normalizeLayersInput(layers);
  const layerSummaries: WikiOverlayLayerSummary[] = [];
  const canonicalRootByLayerId = new Map<string, string>();
  const seenCanonicalRoots = new Set<string>();
  const entityMap = new Map<string, MergedEntityRecord>();
  const relationMap = new Map<string, MergedRelationRecord>();
  const errors: string[] = [];
  let anyPresent = false;

  for (const layer of normalized) {
    const canonicalRoot = resolveSafeReadableLayerRoot(layer.root);
    const dedupeKey =
      process.platform === 'darwin' || process.platform === 'win32'
        ? canonicalRoot.toLowerCase()
        : canonicalRoot;
    if (seenCanonicalRoots.has(dedupeKey)) {
      continue;
    }
    seenCanonicalRoots.add(dedupeKey);
    canonicalRootByLayerId.set(layer.id, canonicalRoot);

    const maxFileBytes = layer.maxFileBytes ?? defaultMaxFileBytes ?? WIKI_ONTOLOGY_DEFAULT_MAX_FILE_BYTES;
    const inspected = inspectWikiOntologyLedger(canonicalRoot, { maxFileBytes });
    const layerErrors = sanitizeOntologyErrorsForPrincipal(inspected.errors, principal).map(
      (msg) => `[${layer.id}] ${msg}`,
    );
    errors.push(...layerErrors);

    if (inspected.present) {
      anyPresent = true;
    }

    layerSummaries.push({
      id: layer.id,
      role: layer.role,
      root: canonicalRoot,
      present: inspected.present,
      entityCount: inspected.entities.length,
      relationCount: inspected.relations.length,
      errors: layerErrors,
    });

    for (const entity of inspected.entities) {
      const existing = entityMap.get(entity.id);
      if (!existing) {
        entityMap.set(entity.id, {
          entity,
          originLayerId: layer.id,
          originRoot: canonicalRoot,
          layerIds: [layer.id],
        });
      } else {
        const mergedSecurity = mergeOntologySecurityLabelsMonotonic(
          existing.entity.security,
          entity.security,
        );
        const mergedEntity: WikiOntologyEntity = {
          id: entity.id,
          type: entity.type,
          title: entity.title || existing.entity.title,
          ...((entity.fact ?? existing.entity.fact) !== undefined
            ? { fact: entity.fact ?? existing.entity.fact }
            : {}),
          aliases: mergeAliases(existing.entity.aliases, entity.aliases),
          status: entity.status,
          ...(entity.status === 'superseded' && (entity.supersededBy ?? existing.entity.supersededBy)
            ? { supersededBy: entity.supersededBy ?? existing.entity.supersededBy }
            : {}),
          ...((entity.page ?? existing.entity.page) !== undefined
            ? { page: entity.page ?? existing.entity.page }
            : {}),
          sources: mergeSources(existing.entity.sources, entity.sources),
          ...((entity.updated ?? existing.entity.updated) !== undefined
            ? { updated: entity.updated ?? existing.entity.updated }
            : {}),
          props: mergePropsSafe(existing.entity.props, entity.props),
          security: mergedSecurity,
          sourceFile: entity.sourceFile,
        };
        entityMap.set(entity.id, {
          entity: mergedEntity,
          originLayerId: layer.id,
          originRoot: entity.page ? canonicalRoot : existing.originRoot,
          layerIds: [...existing.layerIds, layer.id],
        });
      }
    }

    for (const rel of inspected.relations) {
      const edgeKey = `${rel.s}\0${rel.r}\0${rel.t}`;
      const existing = relationMap.get(edgeKey);
      if (!existing) {
        relationMap.set(edgeKey, {
          relation: rel,
          originLayerId: layer.id,
          layerIds: [layer.id],
        });
      } else {
        const mergedSecurity = mergeOntologySecurityLabelsMonotonic(
          existing.relation.security,
          rel.security,
        );
        const mergedRel: WikiOntologyRelation = {
          s: rel.s,
          r: rel.r,
          t: rel.t,
          ...((rel.qualifier ?? existing.relation.qualifier) !== undefined
            ? { qualifier: rel.qualifier ?? existing.relation.qualifier }
            : {}),
          ...((rel.weight ?? existing.relation.weight) !== undefined
            ? { weight: rel.weight ?? existing.relation.weight }
            : {}),
          ...((rel.validFrom ?? existing.relation.validFrom) !== undefined
            ? { validFrom: rel.validFrom ?? existing.relation.validFrom }
            : {}),
          ...((rel.validUntil ?? existing.relation.validUntil) !== undefined
            ? { validUntil: rel.validUntil ?? existing.relation.validUntil }
            : {}),
          sources: mergeSources(existing.relation.sources, rel.sources),
          ...((rel.updated ?? existing.relation.updated) !== undefined
            ? { updated: rel.updated ?? existing.relation.updated }
            : {}),
          security: mergedSecurity,
          sourceFile: rel.sourceFile,
        };
        relationMap.set(edgeKey, {
          relation: mergedRel,
          originLayerId: layer.id,
          layerIds: [...existing.layerIds, layer.id],
        });
      }
    }
  }

  return {
    present: anyPresent,
    layers: layerSummaries,
    canonicalRootByLayerId,
    entities: [...entityMap.values()],
    relations: [...relationMap.values()],
    errors,
  };
}

function normalizeAliasKey(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

function tokenizeQuery(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff:_-]+/u)
    .filter((tok) => tok.length > 0);
}

function scoreProjectedOverlayEntity(
  entity: WikiOverlayProjectedEntity,
  rawQuery: string,
): { score: number; matchedBy: string[] } {
  const q = rawQuery.trim().toLowerCase();
  if (q.length === 0) {
    return { score: 1, matchedBy: ['all'] };
  }
  let score = 0;
  const matchedBy = new Set<string>();
  const idLower = entity.id.toLowerCase();
  const slugLower = idLower.includes(':') ? idLower.slice(idLower.indexOf(':') + 1) : idLower;
  const titleLower = entity.title.toLowerCase();
  const aliasesLower = entity.aliases.map((a) => normalizeAliasKey(a));
  const factLower = (entity.fact ?? '').toLowerCase();
  const propsText = JSON.stringify(entity.props).toLowerCase();

  if (idLower === q) {
    score += 200;
    matchedBy.add('id_exact');
  } else if (slugLower === q) {
    score += 160;
    matchedBy.add('slug_exact');
  } else if (aliasesLower.includes(normalizeAliasKey(q))) {
    score += 150;
    matchedBy.add('alias_exact');
  } else if (titleLower === q) {
    score += 140;
    matchedBy.add('title_exact');
  }

  if (score === 0) {
    if (idLower.includes(q)) {
      score += 90;
      matchedBy.add('id_substr');
    }
    if (aliasesLower.some((alias) => alias.includes(q))) {
      score += 85;
      matchedBy.add('alias_substr');
    }
    if (titleLower.includes(q)) {
      score += 80;
      matchedBy.add('title_substr');
    }
    if (factLower.includes(q)) {
      score += 45;
      matchedBy.add('fact_substr');
    }
    if (propsText.includes(q)) {
      score += 30;
      matchedBy.add('props_substr');
    }
  }

  const tokens = tokenizeQuery(q);
  if (tokens.length > 1) {
    const haystack = `${idLower} ${titleLower} ${aliasesLower.join(' ')} ${factLower} ${propsText}`;
    let tokenHits = 0;
    for (const token of tokens) {
      if (haystack.includes(token)) tokenHits += 1;
    }
    if (tokenHits === tokens.length) {
      score += 60;
      matchedBy.add('all_tokens');
    } else if (tokenHits > 0) {
      score += tokenHits * 15;
      matchedBy.add('partial_tokens');
    }
  }

  return { score, matchedBy: [...matchedBy].sort(compareAscii) };
}

function projectOverlayEntities(
  snapshot: MergedOverlaySnapshot,
  principal: WikiOntologyReadPrincipal | undefined,
): {
  visibleById: Map<string, WikiOverlayProjectedEntity>;
  recordById: Map<string, MergedEntityRecord>;
  hiddenByPrincipal: number;
} {
  const allVisibleIds = new Set<string>();
  const recordById = new Map<string, MergedEntityRecord>();
  for (const rec of snapshot.entities) {
    recordById.set(rec.entity.id, rec);
    if (isOntologySecurityVisible(rec.entity.security, principal)) {
      allVisibleIds.add(rec.entity.id);
    }
  }

  const visibleById = new Map<string, WikiOverlayProjectedEntity>();
  let hiddenByPrincipal = 0;
  for (const rec of snapshot.entities) {
    const projected = projectOntologyEntityForPrincipal(rec.entity, principal, allVisibleIds);
    if (!projected) {
      hiddenByPrincipal += 1;
      continue;
    }
    visibleById.set(projected.id, {
      ...projected,
      originLayerId: rec.originLayerId,
      layerIds: [...rec.layerIds],
    });
  }
  return { visibleById, recordById, hiddenByPrincipal };
}

function projectOverlayRelations(
  snapshot: MergedOverlaySnapshot,
  principal: WikiOntologyReadPrincipal | undefined,
  visibleIds: ReadonlySet<string>,
  allowedPredicates?: ReadonlySet<string>,
): WikiOverlayProjectedRelation[] {
  const out: WikiOverlayProjectedRelation[] = [];
  for (const rec of snapshot.relations) {
    const rel = rec.relation;
    if (allowedPredicates && !allowedPredicates.has(rel.r)) continue;
    if (!visibleIds.has(rel.s) || !visibleIds.has(rel.t)) continue;
    if (!isOntologySecurityVisible(rel.security, principal)) continue;
    out.push({
      s: rel.s,
      r: rel.r,
      t: rel.t,
      ...(rel.qualifier !== undefined ? { qualifier: rel.qualifier } : {}),
      ...(rel.weight !== undefined ? { weight: rel.weight } : {}),
      ...(rel.validFrom !== undefined ? { validFrom: rel.validFrom } : {}),
      ...(rel.validUntil !== undefined ? { validUntil: rel.validUntil } : {}),
      sources: [...rel.sources],
      ...(rel.updated !== undefined ? { updated: rel.updated } : {}),
      classification: rel.security.classification,
      aclScopes: [...rel.security.aclScopes],
      sourceFile: rel.sourceFile,
      originLayerId: rec.originLayerId,
      layerIds: [...rec.layerIds],
    });
  }
  out.sort((a, b) => compareAscii(`${a.s}\0${a.r}\0${a.t}`, `${b.s}\0${b.r}\0${b.t}`));
  return out;
}

/**
 * Deterministic multi-layer ontology query (`Team` base + `Personal` override)
 * with monotonic security ceiling and Ring 0 Principal ACL / Sub-Cell redaction.
 */
export function queryWikiOverlay(
  layers: readonly WikiOverlayLayerSpec[],
  opts?: WikiOverlayQueryOptions,
): WikiOverlayQueryResult {
  const snapshot = loadMergedOverlaySnapshot(layers, opts?.maxFileBytes, opts?.principal);
  const query = sanitizeWikiSingleLine(opts?.query ?? '');
  const limit = clampInt(opts?.limit, WIKI_ONTOLOGY_DEFAULT_QUERY_LIMIT, 1, WIKI_ONTOLOGY_MAX_QUERY_LIMIT);

  if (!snapshot.present) {
    return {
      present: false,
      layers: snapshot.layers,
      query,
      totalMatched: 0,
      truncated: false,
      hiddenByPrincipal: 0,
      hits: [],
      errors: snapshot.errors,
    };
  }

  const filterType = opts?.type?.trim();
  const filterStatus = opts?.status;
  const { visibleById, hiddenByPrincipal } = projectOverlayEntities(snapshot, opts?.principal);
  const matched: WikiOverlayQueryHit[] = [];

  for (const entity of visibleById.values()) {
    if (filterType && entity.type !== filterType) continue;
    if (filterStatus && entity.status !== filterStatus) continue;
    const { score, matchedBy } = scoreProjectedOverlayEntity(entity, query);
    if (score <= 0) continue;
    matched.push({ entity, score, matchedBy });
  }

  matched.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const statusDiff = STATUS_RANK[a.entity.status] - STATUS_RANK[b.entity.status];
    if (statusDiff !== 0) return statusDiff;
    return compareAscii(a.entity.id, b.entity.id);
  });

  return {
    present: true,
    layers: snapshot.layers,
    query,
    totalMatched: matched.length,
    truncated: matched.length > limit,
    hiddenByPrincipal,
    hits: matched.slice(0, limit),
    errors: snapshot.errors,
  };
}

/**
 * Deterministic 1–2 hop BFS subgraph query across monotonically merged overlay layers.
 * Cross-layer edges traverse seamlessly while hidden entities/edges remain strictly unreachable.
 */
export function queryWikiOverlayGraph(
  layers: readonly WikiOverlayLayerSpec[],
  seedQuery: string,
  opts?: WikiOverlayGraphOptions,
): WikiOverlayGraphResult {
  const snapshot = loadMergedOverlaySnapshot(layers, opts?.maxFileBytes, opts?.principal);
  const cleanedSeed = sanitizeWikiSingleLine(seedQuery);
  const hops = clampInt(opts?.hops, 1, 1, WIKI_ONTOLOGY_MAX_HOPS);
  const maxNodes = clampInt(opts?.maxNodes, WIKI_ONTOLOGY_DEFAULT_GRAPH_NODE_LIMIT, 1, WIKI_ONTOLOGY_MAX_GRAPH_NODE_LIMIT);
  const maxEdges = clampInt(opts?.maxEdges, WIKI_ONTOLOGY_DEFAULT_GRAPH_EDGE_LIMIT, 1, WIKI_ONTOLOGY_MAX_GRAPH_EDGE_LIMIT);

  if (!snapshot.present || cleanedSeed.length === 0) {
    return {
      present: snapshot.present,
      layers: snapshot.layers,
      seedQuery: cleanedSeed,
      hops,
      seeds: [],
      nodes: [],
      edges: [],
      truncated: false,
      hiddenByPrincipal: 0,
      errors: snapshot.errors,
    };
  }

  const { visibleById, hiddenByPrincipal } = projectOverlayEntities(snapshot, opts?.principal);
  const visibleIds = new Set(visibleById.keys());
  const allowedPredicates =
    opts?.relationTypes && opts.relationTypes.length > 0
      ? new Set(opts.relationTypes.map((r) => r.trim()).filter((r) => r.length > 0))
      : undefined;
  const visibleRelations = projectOverlayRelations(snapshot, opts?.principal, visibleIds, allowedPredicates);

  const exactSeed = visibleById.get(cleanedSeed);
  let seedIds: string[];
  if (exactSeed) {
    seedIds = [exactSeed.id];
  } else {
    const scored: Array<{ id: string; score: number; status: WikiPageStatus }> = [];
    for (const entity of visibleById.values()) {
      const { score } = scoreProjectedOverlayEntity(entity, cleanedSeed);
      if (score > 0) scored.push({ id: entity.id, score, status: entity.status });
    }
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const statusDiff = STATUS_RANK[a.status] - STATUS_RANK[b.status];
      if (statusDiff !== 0) return statusDiff;
      return compareAscii(a.id, b.id);
    });
    seedIds = scored.slice(0, Math.min(5, maxNodes)).map((entry) => entry.id);
  }

  if (seedIds.length === 0) {
    return {
      present: true,
      layers: snapshot.layers,
      seedQuery: cleanedSeed,
      hops,
      seeds: [],
      nodes: [],
      edges: [],
      truncated: false,
      hiddenByPrincipal,
      errors: snapshot.errors,
    };
  }

  const incidentByNode = new Map<string, WikiOverlayProjectedRelation[]>();
  for (const rel of visibleRelations) {
    let outList = incidentByNode.get(rel.s);
    if (!outList) {
      outList = [];
      incidentByNode.set(rel.s, outList);
    }
    outList.push(rel);
    if (rel.t !== rel.s) {
      let inList = incidentByNode.get(rel.t);
      if (!inList) {
        inList = [];
        incidentByNode.set(rel.t, inList);
      }
      inList.push(rel);
    }
  }

  const visitedNodes = new Set<string>(seedIds);
  let frontier = [...seedIds];
  let truncated = false;

  for (let depth = 0; depth < hops; depth += 1) {
    const nextFrontier: string[] = [];
    for (const nodeId of frontier) {
      for (const edge of incidentByNode.get(nodeId) ?? []) {
        const neighbor = edge.s === nodeId ? edge.t : edge.s;
        if (visitedNodes.has(neighbor)) continue;
        if (visitedNodes.size >= maxNodes) {
          truncated = true;
          break;
        }
        visitedNodes.add(neighbor);
        nextFrontier.push(neighbor);
      }
      if (truncated) break;
    }
    frontier = nextFrontier.sort(compareAscii);
    if (frontier.length === 0 || truncated) break;
  }

  const inducedEdges: WikiOverlayProjectedRelation[] = [];
  for (const rel of visibleRelations) {
    if (!visitedNodes.has(rel.s) || !visitedNodes.has(rel.t)) continue;
    if (inducedEdges.length >= maxEdges) {
      truncated = true;
      break;
    }
    inducedEdges.push(rel);
  }

  const seedSet = new Set(seedIds);
  const nodes = [...visitedNodes]
    .map((id) => visibleById.get(id)!)
    .sort((a, b) => {
      const aSeed = seedSet.has(a.id);
      const bSeed = seedSet.has(b.id);
      if (aSeed !== bSeed) return aSeed ? -1 : 1;
      const statusDiff = STATUS_RANK[a.status] - STATUS_RANK[b.status];
      if (statusDiff !== 0) return statusDiff;
      return compareAscii(a.id, b.id);
    });

  return {
    present: true,
    layers: snapshot.layers,
    seedQuery: cleanedSeed,
    hops,
    seeds: seedIds,
    nodes,
    edges: inducedEdges,
    truncated,
    hiddenByPrincipal,
    errors: snapshot.errors,
  };
}

/**
 * Multi-layer provenance trace resolving an entity ID or formal page path across
 * overlay layers while honoring Principal ACL and Sub-Cell redaction.
 */
export function traceWikiOverlayProvenance(
  layers: readonly WikiOverlayLayerSpec[],
  target: string,
  opts?: {
    principal?: WikiOntologyReadPrincipal;
    maxFileBytes?: number;
  },
): WikiOverlayTraceResult {
  const snapshot = loadMergedOverlaySnapshot(layers, opts?.maxFileBytes, opts?.principal);
  const cleanedTarget = sanitizeWikiSingleLine(target);
  const { visibleById, recordById } = projectOverlayEntities(snapshot, opts?.principal);
  const visibleIds = new Set(visibleById.keys());
  const visibleRelations = projectOverlayRelations(snapshot, opts?.principal, visibleIds);

  if (recordById.has(cleanedTarget)) {
    const projected = visibleById.get(cleanedTarget);
    if (!projected) {
      return {
        present: snapshot.present,
        layers: snapshot.layers,
        target: cleanedTarget,
        resolvedKind: 'denied',
        supersessionChain: [],
        linkedEntities: [],
        relations: [],
        allSources: [],
        errors: snapshot.errors,
      };
    }

    const supersessionChain: string[] = [projected.id];
    const seenChain = new Set<string>([projected.id]);
    let cursor = projected.supersededBy;
    while (cursor && !seenChain.has(cursor)) {
      const nextVisible = visibleById.get(cursor);
      if (!nextVisible) break;
      supersessionChain.push(nextVisible.id);
      seenChain.add(nextVisible.id);
      cursor = nextVisible.supersededBy;
    }

    let page: (WikiOntologyTracePageProvenance & { layerId: string }) | undefined;
    if (projected.page) {
      // Search highest-priority layer first for the linked formal page
      for (let i = snapshot.layers.length - 1; i >= 0; i -= 1) {
        const layer = snapshot.layers[i]!;
        const singleTrace = traceWikiProvenance(layer.root, projected.page, {
          principal: opts?.principal,
          maxFileBytes: opts?.maxFileBytes,
        });
        if (singleTrace.resolvedKind === 'page' && singleTrace.page) {
          page = { ...singleTrace.page, layerId: layer.id };
          break;
        }
      }
    }

    const relations = visibleRelations.filter((rel) => rel.s === projected.id || rel.t === projected.id);
    const allSources = new Set<string>(projected.sources);
    if (page) {
      for (const s of page.sources) allSources.add(s);
    }
    for (const rel of relations) {
      for (const s of rel.sources) allSources.add(s);
    }

    return {
      present: snapshot.present,
      layers: snapshot.layers,
      target: cleanedTarget,
      resolvedKind: 'entity',
      entity: projected,
      supersessionChain,
      ...(page ? { page } : {}),
      linkedEntities: [],
      relations,
      allSources: [...allSources].sort(compareAscii),
      errors: snapshot.errors,
    };
  }

  // Page lookup: search highest-priority layer first
  for (let i = snapshot.layers.length - 1; i >= 0; i -= 1) {
    const layer = snapshot.layers[i]!;
    const singleTrace = traceWikiProvenance(layer.root, cleanedTarget, {
      principal: opts?.principal,
      maxFileBytes: opts?.maxFileBytes,
    });
    if (singleTrace.resolvedKind === 'page' && singleTrace.page) {
      const linkedEntities = [...visibleById.values()]
        .filter((entity) => entity.page === cleanedTarget)
        .sort((a, b) => compareAscii(a.id, b.id));
      const linkedIds = new Set(linkedEntities.map((e) => e.id));
      const relations = visibleRelations.filter((rel) => linkedIds.has(rel.s) || linkedIds.has(rel.t));
      const allSources = new Set<string>(singleTrace.page.sources);
      for (const e of linkedEntities) {
        for (const s of e.sources) allSources.add(s);
      }
      for (const rel of relations) {
        for (const s of rel.sources) allSources.add(s);
      }
      return {
        present: snapshot.present,
        layers: snapshot.layers,
        target: cleanedTarget,
        resolvedKind: 'page',
        supersessionChain: singleTrace.supersessionChain,
        page: { ...singleTrace.page, layerId: layer.id },
        linkedEntities,
        relations,
        allSources: [...allSources].sort(compareAscii),
        errors: snapshot.errors,
      };
    }
  }

  return {
    present: snapshot.present,
    layers: snapshot.layers,
    target: cleanedTarget,
    resolvedKind: 'not_found',
    supersessionChain: [],
    linkedEntities: [],
    relations: [],
    allSources: [],
    errors: snapshot.errors,
  };
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapePromptBodyTags(body: string): string {
  return body.replace(TAG_BREAKOUT_RE, '&lt;$1');
}

/**
 * Ring 0 host-projected ontology context for read-only substitute sessions
 * (`personal-substitute` / AI steward).
 *
 * Security invariants:
 * - Never mounts raw wiki or `ledger/` paths into `wikiReadonlyRoots` (prevents
 *   direct file reads from bypassing Principal classification / ACL / Sub-Cell redaction).
 * - Never leaks host filesystem paths, hidden entity IDs, or redacted property values.
 * - External / unknown chats strictly receive `maxClassification: 'public', scopes: []`.
 * - Internal chats receive at most `maxClassification: 'internal', scopes: ['team', 'internal']`
 *   (never `confidential` or `secret`).
 */
export function prepareSubstituteOntologyContext(opts: {
  config?: CompiledWikiConfig;
  scope: 'external' | 'internal';
  principal: WikiOntologyReadPrincipal;
  promptInjection?: 'default' | 'none';
  homeDir?: string;
  extraDenyRoots?: readonly string[];
  maxLines?: number;
  maxBytes?: number;
  maxFileBytes?: number;
}): PrepareSubstituteOntologyContextResult {
  if (!opts.config || opts.promptInjection === 'none') {
    return { context: null, diagnostics: [] };
  }

  // Enforce hard Ring 0 ceiling even if caller mis-specifies principal:
  // external substitute sessions may NEVER exceed `public` with empty scopes;
  // internal substitute sessions may NEVER exceed `internal`.
  const maxAllowedClass: WikiOntologyClassification = opts.scope === 'external' ? 'public' : 'internal';
  const requestedClass = opts.principal.maxClassification ?? WIKI_ONTOLOGY_DEFAULT_CLASSIFICATION;
  const effectiveClass: WikiOntologyClassification =
    CLASSIFICATION_RANK[requestedClass] <= CLASSIFICATION_RANK[maxAllowedClass]
      ? requestedClass
      : maxAllowedClass;
  const effectiveScopes = opts.scope === 'external' ? [] : [...(opts.principal.scopes ?? [])];
  const effectivePrincipal: WikiOntologyReadPrincipal = {
    maxClassification: effectiveClass,
    scopes: effectiveScopes,
  };

  const diagnostics: string[] = [];
  const rawRoots: Array<{ id: string; role: WikiOverlayLayerRole; rawRoot: string }> = [
    ...(opts.config.overlays ?? []).map((rawRoot, idx) => ({
      id: `overlay-${idx + 1}`,
      role: 'base' as const,
      rawRoot,
    })),
    {
      id: 'primary',
      role: 'override' as const,
      rawRoot: opts.config.root,
    },
  ];

  const validLayers: WikiOverlayLayerSpec[] = [];
  for (const entry of rawRoots) {
    const check = validateCompiledWikiHostRoot(entry.rawRoot, {
      homeDir: opts.homeDir,
      extraDenyRoots: opts.extraDenyRoots,
    });
    if (!check.ok) {
      diagnostics.push(`substitute_ontology_${entry.id}:${check.reason}`);
      continue;
    }
    try {
      const st = lstatSync(check.canonicalRoot);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        diagnostics.push(`substitute_ontology_${entry.id}:wiki_root_not_directory`);
        continue;
      }
      validLayers.push({
        id: entry.id,
        role: entry.role,
        root: check.canonicalRoot,
        ...(opts.maxFileBytes !== undefined ? { maxFileBytes: opts.maxFileBytes } : {}),
      });
    } catch {
      diagnostics.push(`substitute_ontology_${entry.id}:wiki_root_missing`);
    }
  }

  if (validLayers.length === 0) {
    return { context: null, diagnostics };
  }

  let snapshot: MergedOverlaySnapshot;
  try {
    snapshot = loadMergedOverlaySnapshot(validLayers, opts.maxFileBytes, effectivePrincipal);
  } catch {
    diagnostics.push('substitute_ontology_load_failed');
    return { context: null, diagnostics };
  }

  if (!snapshot.present) {
    return { context: null, diagnostics };
  }

  const { visibleById, hiddenByPrincipal } = projectOverlayEntities(snapshot, effectivePrincipal);
  const visibleIds = new Set(visibleById.keys());
  const visibleRelations = projectOverlayRelations(snapshot, effectivePrincipal, visibleIds);

  const activeEntities = [...visibleById.values()]
    .filter((e) => e.status === 'active')
    .sort((a, b) => compareAscii(a.id, b.id));

  if (activeEntities.length === 0) {
    return { context: null, diagnostics };
  }

  const maxLines = clampInt(
    opts.maxLines,
    WIKI_SUBSTITUTE_DEFAULT_MAX_LINES,
    4,
    WIKI_SUBSTITUTE_HARD_MAX_LINES,
  );
  const maxBytes = clampInt(
    opts.maxBytes,
    WIKI_SUBSTITUTE_DEFAULT_MAX_BYTES,
    256,
    WIKI_SUBSTITUTE_HARD_MAX_BYTES,
  );

  const bodyLines: string[] = [];
  for (const entity of activeEntities) {
    const aliasPart = entity.aliases.length > 0 ? ` (aliases: ${entity.aliases.join(', ')})` : '';
    const factPart = entity.fact ? ` — ${sanitizeWikiSingleLine(entity.fact)}` : '';
    const propKeys = Object.keys(entity.props);
    const propsPart =
      propKeys.length > 0
        ? ` | props: ${propKeys
            .slice(0, 6)
            .map((k) => `${k}=${sanitizeWikiSingleLine(String(entity.props[k]))}`)
            .join(', ')}`
        : '';
    bodyLines.push(`- [${entity.type}] ${entity.id}: ${sanitizeWikiSingleLine(entity.title)}${aliasPart}${factPart}${propsPart}`);
  }

  if (visibleRelations.length > 0) {
    bodyLines.push('Relations:');
    for (const rel of visibleRelations) {
      const qual = rel.qualifier ? ` (${sanitizeWikiSingleLine(rel.qualifier)})` : '';
      bodyLines.push(`- ${rel.s} -[${rel.r}]-> ${rel.t}${qual}`);
    }
  }

  let truncated = false;
  let selectedLines = bodyLines;
  if (selectedLines.length > maxLines) {
    selectedLines = selectedLines.slice(0, maxLines);
    truncated = true;
  }

  const joined = selectedLines.join('\n');
  const clipped = truncateUtf8Bytes(joined, maxBytes);
  if (clipped.truncated) {
    truncated = true;
  }
  const finalBody = clipped.text;
  const lines = countWikiLines(finalBody);
  const bytes = Buffer.byteLength(finalBody, 'utf8');

  const instruction =
    'Read-only principal-filtered relational ontology snapshot. Only use the entities and relations shown here; do not assume or guess redacted or out-of-scope details.';
  const openTag =
    `<botmux_ontology_context scope="${escapeXmlAttr(opts.scope)}" ` +
    `max_classification="${escapeXmlAttr(effectiveClass)}" ` +
    `layers="${validLayers.length}" entities="${activeEntities.length}" ` +
    `relations="${visibleRelations.length}" truncated="${truncated ? 'true' : 'false'}">`;
  const promptBlock =
    `${openTag}\n<instruction>${instruction}</instruction>\n${escapePromptBodyTags(finalBody)}\n</botmux_ontology_context>`;
  const fingerprint = createHash('sha256').update(promptBlock, 'utf8').digest('hex');

  if (truncated) {
    diagnostics.push('substitute_ontology_truncated');
  }

  return {
    context: {
      promptBlock,
      fingerprint,
      scope: opts.scope,
      maxClassification: effectiveClass,
      scopes: effectiveScopes,
      layerCount: validLayers.length,
      entityCount: activeEntities.length,
      relationCount: visibleRelations.length,
      hiddenByPrincipal,
      lines,
      bytes,
      truncated,
      diagnostics: [...diagnostics],
    },
    diagnostics,
  };
}

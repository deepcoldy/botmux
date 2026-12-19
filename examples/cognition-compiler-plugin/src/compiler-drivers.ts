import {
  buildUnifiedDiff,
  detectDominantEol,
  matchesBusinessGlobPatterns,
  type ScannedBusinessSkillContent,
} from './business-repos.js';
import {
  ENV_VAR_NAME_RE,
  isPlainRecord,
  neutralizeMarkdownLinks,
  SAFE_FILENAME_ID_RE,
  safeJsonParse,
  sanitizeMultiline,
  sanitizeSingleLine,
  scrubText,
  scrubValue,
  SecurityError,
  toSlug,
} from './security.js';
import { deriveTraceTitle, isProtectedTraceRecord } from './traces.js';
import {
  OPEN_LOOP_KINDS,
  WIKI_PAGE_DIRS,
  WIKI_PAGE_TYPES,
  type BusinessRepoConfig,
  type BusinessRepoSnapshot,
  type CompilerConfig,
  type CompilerDriverOutput,
  type CompilerOpenLoopDraft,
  type CompilerSkillProposalDraft,
  type CompilerWikiUpdate,
  type ExportedTraceRecord,
  type OpenLoopKind,
  type ProposalKind,
  type WikiConfig,
  type WikiInboxNoteItem,
  type WikiPageMeta,
  type WikiPageType,
} from './types.js';

export type CompilerTrack = 'both' | 'wiki' | 'business';

export interface CompilerDriverInput {
  wiki: WikiConfig;
  inboxNotes: WikiInboxNoteItem[];
  newTraces: ExportedTraceRecord[];
  traceKeysById?: Record<string, string>;
  existingIndex: string;
  relevantPages: WikiPageMeta[];
  businessRepoSummaries: BusinessRepoSnapshot[];
  businessSkillContents?: readonly ScannedBusinessSkillContent[];
  salt: string;
  compileTrack?: CompilerTrack;
  allowBusinessProposals?: boolean;
}

export interface CompilerDriver {
  readonly name: string;
  compile(input: CompilerDriverInput): Promise<CompilerDriverOutput>;
}

export type MockCompilerHandlerOutput = Omit<
  CompilerDriverOutput,
  'consumedInboxPaths' | 'processedTraceKeys'
> & {
  consumedInboxPaths?: string[];
  processedTraceKeys?: string[];
};

const VALID_PAGE_TYPES = new Set<string>(WIKI_PAGE_TYPES);
const VALID_LOOP_KINDS = new Set<string>(OPEN_LOOP_KINDS);
const VALID_PROPOSAL_KINDS = new Set<string>([
  'skill',
  'role',
  'business_skill',
  'business_knowledge',
  'wiki_policy',
]);

export const MAX_INBOX_BATCH = 40;
export const MAX_TRACE_BATCH = 30;
export const MAX_WIKI_UPDATES = 25;
export const MAX_PROPOSALS = 10;
export const MAX_OPEN_LOOPS = 15;
export const MAX_RAW_EVIDENCE_IDS = 64;
const MAX_BULLETS_PER_PAGE = 20;
const MAX_CORRECTIONS_PER_PAGE = 10;
const DEFAULT_LLM_TIMEOUT_MS = 60_000;
const DEFAULT_LLM_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const HASH_FALLBACK_SLUG_RE = /^(?:topic|pref|item|entity|dec|pat|src|u)-[0-9a-f]{8,}$/i;
const MIXED_TITLE_HASH_LOOP_TOKEN_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*-[0-9a-f]{8}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function slugPrefixForPageType(type: WikiPageType): string {
  if (type === 'preference') return 'pref-';
  if (type === 'entity') return 'item-';
  if (type === 'decision') return 'dec-';
  if (type === 'pattern') return 'pat-';
  return 'topic-';
}

export function isHashFallbackSlug(slug: string): boolean {
  return HASH_FALLBACK_SLUG_RE.test(slug.trim());
}

export function isBusinessProposalKind(kind: string): kind is 'business_skill' | 'business_knowledge' {
  return kind === 'business_skill' || kind === 'business_knowledge';
}

export function isBusinessTarget(draft: { kind: string; repoName?: string }): boolean {
  const hasRepo = typeof draft.repoName === 'string'
    ? draft.repoName.trim().length > 0
    : Boolean(draft.repoName);
  return isBusinessProposalKind(draft.kind) || hasRepo;
}

export function normalizeProposalTargetPath(targetPath: string): string {
  return targetPath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
}

export function isHashFallbackBusinessTarget(targetPath: string): boolean {
  const norm = normalizeProposalTargetPath(targetPath);
  if (!norm) return false;
  const segments = norm.split('/').filter(Boolean);
  if (segments.length === 0) return false;
  const last = segments[segments.length - 1]!;
  const stem = last.toLowerCase().endsWith('.md') ? last.slice(0, -3) : last;
  if (isHashFallbackSlug(stem)) return true;
  if (segments.length >= 2 && isHashFallbackSlug(segments[segments.length - 2]!)) return true;
  return false;
}

export function isValidBusinessTargetPath(
  kind: 'business_skill' | 'business_knowledge',
  rawTargetPath: string,
  repoConfig?: Pick<BusinessRepoConfig, 'skillGlobs' | 'knowledgeGlobs'>,
): boolean {
  if (typeof rawTargetPath !== 'string' || CONTROL_CHAR_RE.test(rawTargetPath)) return false;
  const trimmed = rawTargetPath.trim().replace(/\\/g, '/');
  if (!trimmed || trimmed.startsWith('/') || trimmed.includes('..')) return false;
  const segments = trimmed.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..' || s.startsWith('.'))) return false;
  if (!trimmed.toLowerCase().endsWith('.md')) return false;
  const base = segments[segments.length - 1]!;
  const isSkillMd = base === 'SKILL.md';
  if (kind === 'business_skill') {
    if (repoConfig) {
      return isSkillMd || matchesBusinessGlobPatterns(trimmed, repoConfig.skillGlobs);
    }
    return isSkillMd || /(?:^|\/)skills\/.+\.md$/i.test(trimmed);
  }
  // business_knowledge
  if (isSkillMd || base.toLowerCase() === 'skill.md') return false;
  if (repoConfig) {
    if (matchesBusinessGlobPatterns(trimmed, repoConfig.skillGlobs)) return false;
    if (repoConfig.knowledgeGlobs.length > 0) {
      return matchesBusinessGlobPatterns(trimmed, repoConfig.knowledgeGlobs);
    }
    return !/(?:^|\/)skills\//i.test(trimmed);
  }
  return !/(?:^|\/)skills\//i.test(trimmed);
}

export function getInboxNoteRelPath(note: Pick<WikiInboxNoteItem, 'filename' | 'relPath'>): string {
  return note.relPath ? note.relPath.replace(/\\/g, '/') : `inbox/${note.filename}`;
}

export function getTraceCursorKey(
  trace: Pick<ExportedTraceRecord, 'traceId'>,
  traceKeysById?: Readonly<Record<string, string>>,
): string {
  return traceKeysById?.[trace.traceId] ?? trace.traceId;
}

export function validateUnifiedDiffTarget(diff: string, targetPath: string): boolean {
  if (typeof diff !== 'string' || !diff.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(diff)) {
    return false;
  }
  const cleanTarget = targetPath.trim().replace(/^\/+/, '').replace(/\\/g, '/');
  if (!cleanTarget || cleanTarget.includes('..') || cleanTarget.split('/').some((s) => !s || s === '.' || s.startsWith('.'))) {
    return false;
  }
  const lines = diff.replace(/\r\n?/g, '\n').split('\n');
  const minusHeaders: string[] = [];
  const plusHeaders: string[] = [];
  const gitHeaders: string[] = [];
  let oldRem = 0;
  let newRem = 0;
  const hunkRe = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
  for (const line of lines) {
    if (oldRem > 0 || newRem > 0) {
      if (line.startsWith(' ')) {
        oldRem -= 1;
        newRem -= 1;
        continue;
      }
      if (line.startsWith('-')) {
        oldRem -= 1;
        continue;
      }
      if (line.startsWith('+')) {
        newRem -= 1;
        continue;
      }
      if (line.startsWith('\\')) {
        continue;
      }
      return false;
    }
    const hm = hunkRe.exec(line);
    if (hm) {
      oldRem = hm[1] !== undefined ? Number(hm[1]) : 1;
      newRem = hm[2] !== undefined ? Number(hm[2]) : 1;
      continue;
    }
    if (line.startsWith('diff --git ')) {
      gitHeaders.push(line.slice('diff --git '.length).trim());
    } else if (line.startsWith('--- ')) {
      minusHeaders.push(line.slice(4).split('\t')[0]!.trim());
    } else if (line.startsWith('+++ ')) {
      plusHeaders.push(line.slice(4).split('\t')[0]!.trim());
    }
  }
  if (minusHeaders.length !== 1 || plusHeaders.length !== 1) return false;
  if (gitHeaders.length > 1) return false;
  if (gitHeaders.length === 1 && gitHeaders[0] !== `a/${cleanTarget} b/${cleanTarget}`) return false;
  const minus = minusHeaders[0]!;
  const plus = plusHeaders[0]!;
  const minusOk = minus === '/dev/null' || minus === `a/${cleanTarget}`;
  const plusOk = plus === '/dev/null' || plus === `b/${cleanTarget}`;
  if (!minusOk || !plusOk) return false;
  if (minus === '/dev/null' && plus === '/dev/null') return false;
  return true;
}

function legacyAsciiSlug(raw: string, maxLen = 40): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '');
}

function normalizePageTitleKey(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function normalizePageTitleTypographyKey(value: string): string {
  // Treat only spacing and colons as insignificant. Other punctuation can carry meaning
  // (for example C++ vs C#, or version numbers), so it remains part of the identity key.
  return normalizePageTitleKey(value).replace(/[\s:：]+/g, '');
}

function normalizeInboxPathEntry(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^inbox:/, '');
  if (!cleaned) return '';
  if (cleaned.startsWith('inbox/')) return cleaned;
  return `inbox/${cleaned}`;
}

interface ValidatedCompilerOutputMeta {
  output: CompilerDriverOutput;
  hasExplicitConsumedInbox: boolean;
  hasExplicitProcessedTraces: boolean;
  anyOutputTruncatedOrFiltered: boolean;
}

function validateCompilerOutputWithMeta(raw: unknown): ValidatedCompilerOutputMeta {
  if (!isPlainRecord(raw)) {
    throw new SecurityError('invalid_compiler_output', 'Compiler driver must return a JSON object', 500);
  }
  const rawWikiUpdates = Array.isArray(raw.wikiUpdates) ? raw.wikiUpdates : [];
  let anyOutputTruncatedOrFiltered = (raw.wikiUpdates !== undefined && !Array.isArray(raw.wikiUpdates))
    || rawWikiUpdates.length > MAX_WIKI_UPDATES;
  const wikiUpdates: CompilerWikiUpdate[] = [];
  for (const item of rawWikiUpdates.slice(0, MAX_WIKI_UPDATES)) {
    if (!isPlainRecord(item)) {
      anyOutputTruncatedOrFiltered = true;
      continue;
    }
    const type = typeof item.type === 'string' && VALID_PAGE_TYPES.has(item.type)
      ? (item.type as WikiPageType)
      : undefined;
    if (!type) {
      anyOutputTruncatedOrFiltered = true;
      continue;
    }
    const expectedDir = WIKI_PAGE_DIRS[type];
    let relPath = typeof item.path === 'string' ? item.path.trim().replace(/\\/g, '/') : '';
    const title = sanitizeSingleLine(item.title, 160);
    if (!title) {
      anyOutputTruncatedOrFiltered = true;
      continue;
    }
    if (!relPath) {
      relPath = `${expectedDir}/${toSlug(title, 40, slugPrefixForPageType(type))}.md`;
    }
    if (
      !relPath.startsWith(`${expectedDir}/`)
      || !relPath.endsWith('.md')
      || relPath.includes('..')
      || relPath.split('/').some((seg) => !seg || seg === '.' || seg.startsWith('.'))
    ) {
      throw new SecurityError('invalid_wiki_update_path', `Invalid wiki update path: ${relPath}`, 400);
    }
    const summary = sanitizeSingleLine(item.summary, 240) || title;
    const body = sanitizeMultiline(item.body, 32768);
    if (!body) {
      anyOutputTruncatedOrFiltered = true;
      continue;
    }
    const sources = Array.isArray(item.sources)
      ? item.sources.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 32)
      : [];
    const mode = item.mode === 'replace' || item.mode === 'create' ? item.mode : 'merge';
    wikiUpdates.push({ path: relPath, title, type, summary, body, sources, mode });
  }

  const skillProposals: CompilerSkillProposalDraft[] = [];
  if (raw.skillProposals !== undefined && !Array.isArray(raw.skillProposals)) {
    anyOutputTruncatedOrFiltered = true;
  } else if (Array.isArray(raw.skillProposals)) {
    if (raw.skillProposals.length > MAX_PROPOSALS) {
      anyOutputTruncatedOrFiltered = true;
    }
    for (const item of raw.skillProposals.slice(0, MAX_PROPOSALS)) {
      if (!isPlainRecord(item)) {
        anyOutputTruncatedOrFiltered = true;
        continue;
      }
      if (item.kind !== undefined && (typeof item.kind !== 'string' || !VALID_PROPOSAL_KINDS.has(item.kind))) {
        anyOutputTruncatedOrFiltered = true;
        continue;
      }
      const kind: ProposalKind = typeof item.kind === 'string'
        ? (item.kind as ProposalKind)
        : 'skill';
      if (item.repoName !== undefined && typeof item.repoName !== 'string') {
        anyOutputTruncatedOrFiltered = true;
        continue;
      }
      let repoName: string | undefined;
      if (typeof item.repoName === 'string' && item.repoName.trim().length > 0) {
        if (CONTROL_CHAR_RE.test(item.repoName)) {
          anyOutputTruncatedOrFiltered = true;
          continue;
        }
        const trimmedRepo = item.repoName.trim();
        if (trimmedRepo.length > 64 || !SAFE_FILENAME_ID_RE.test(trimmedRepo)) {
          anyOutputTruncatedOrFiltered = true;
          continue;
        }
        repoName = trimmedRepo;
      }
      const rawTargetPath = typeof item.targetPath === 'string' ? item.targetPath : '';
      if (!rawTargetPath || CONTROL_CHAR_RE.test(rawTargetPath)) {
        anyOutputTruncatedOrFiltered = true;
        continue;
      }
      const targetPath = sanitizeSingleLine(rawTargetPath, 256).replace(/\\/g, '/');
      if (!targetPath || targetPath.includes('..') || targetPath.startsWith('/')) {
        anyOutputTruncatedOrFiltered = true;
        continue;
      }
      const title = sanitizeSingleLine(item.title, 160);
      const rationale = sanitizeMultiline(item.rationale, 2000);
      if (!title || !rationale) {
        anyOutputTruncatedOrFiltered = true;
        continue;
      }
      const targetsBusiness = isBusinessTarget({ kind, repoName });
      if (item.evidenceIds !== undefined && !Array.isArray(item.evidenceIds)) {
        anyOutputTruncatedOrFiltered = true;
        continue;
      }
      const rawEvidence = Array.isArray(item.evidenceIds) ? item.evidenceIds : [];
      // Validate the full raw evidence list before any downstream truncation so invalid/unresolvable
      // entries past index 15 (e.g., item #17) can never be silently sliced away.
      if (rawEvidence.length > MAX_RAW_EVIDENCE_IDS) {
        anyOutputTruncatedOrFiltered = true;
        continue;
      }
      const evidenceIds: string[] = [];
      let evidenceInvalid = false;
      for (const entry of rawEvidence) {
        if (typeof entry !== 'string') {
          evidenceInvalid = true;
          break;
        }
        const trimmed = entry.trim();
        if (!trimmed) {
          evidenceInvalid = true;
          break;
        }
        if (targetsBusiness && (trimmed.length > 256 || CONTROL_CHAR_RE.test(entry))) {
          evidenceInvalid = true;
          break;
        }
        evidenceIds.push(targetsBusiness ? trimmed : entry);
      }
      if (evidenceInvalid) {
        anyOutputTruncatedOrFiltered = true;
        continue;
      }
      const beforeContent = typeof item.beforeContent === 'string' ? item.beforeContent : '';
      const afterContent = typeof item.afterContent === 'string' ? item.afterContent : '';
      const rawDiff = typeof item.diff === 'string' && item.diff.trim() ? item.diff : '';
      const diff = rawDiff && validateUnifiedDiffTarget(rawDiff, targetPath)
        ? rawDiff
        : buildUnifiedDiff(targetPath, beforeContent, afterContent);
      skillProposals.push({
        kind,
        ...(repoName ? { repoName } : {}),
        targetPath,
        title,
        rationale,
        evidenceIds,
        beforeContent,
        afterContent,
        diff,
      });
    }
  }

  const openLoops: CompilerOpenLoopDraft[] = [];
  if (raw.openLoops !== undefined && !Array.isArray(raw.openLoops)) {
    anyOutputTruncatedOrFiltered = true;
  } else if (Array.isArray(raw.openLoops)) {
    if (raw.openLoops.length > MAX_OPEN_LOOPS) {
      anyOutputTruncatedOrFiltered = true;
    }
    for (const item of raw.openLoops.slice(0, MAX_OPEN_LOOPS)) {
      if (!isPlainRecord(item)) {
        anyOutputTruncatedOrFiltered = true;
        continue;
      }
      const kind = typeof item.kind === 'string' && VALID_LOOP_KINDS.has(item.kind)
        ? (item.kind as OpenLoopKind)
        : 'question';
      const title = sanitizeSingleLine(item.title, 180);
      if (!title) {
        anyOutputTruncatedOrFiltered = true;
        continue;
      }
      const entities = Array.isArray(item.entities)
        ? item.entities.filter((e): e is string => typeof e === 'string' && e.trim().length > 0).slice(0, 12)
        : [];
      if (item.evidenceRefs !== undefined && !Array.isArray(item.evidenceRefs)) {
        anyOutputTruncatedOrFiltered = true;
        continue;
      }
      const rawLoopEvidence = Array.isArray(item.evidenceRefs) ? item.evidenceRefs : [];
      if (rawLoopEvidence.length > MAX_RAW_EVIDENCE_IDS) {
        anyOutputTruncatedOrFiltered = true;
        continue;
      }
      const evidenceRefs = rawLoopEvidence.filter((e): e is string => typeof e === 'string' && e.trim().length > 0);
      if (evidenceRefs.length !== rawLoopEvidence.length) {
        anyOutputTruncatedOrFiltered = true;
        continue;
      }
      openLoops.push({
        kind,
        title,
        entities,
        ...(typeof item.hypothesis === 'string' && item.hypothesis.trim()
          ? { hypothesis: sanitizeSingleLine(item.hypothesis, 400) }
          : {}),
        evidenceRefs,
        ...(typeof item.dueAt === 'string' && item.dueAt.trim() ? { dueAt: item.dueAt.trim() } : {}),
      });
    }
  }

  const hasExplicitConsumedInbox = Array.isArray(raw.consumedInboxPaths);
  const consumedInboxPaths = hasExplicitConsumedInbox
    ? [...new Set(
        (raw.consumedInboxPaths as unknown[])
          .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          .map(normalizeInboxPathEntry)
          .filter((p) => p.length > 0 && !p.includes('..')),
      )]
    : [];

  const hasExplicitProcessedTraces = Array.isArray(raw.processedTraceKeys);
  const processedTraceKeys = hasExplicitProcessedTraces
    ? [...new Set(
        (raw.processedTraceKeys as unknown[])
          .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
          .map((k) => k.trim()),
      )]
    : [];

  const summary = sanitizeSingleLine(raw.summary, 300)
    || `Compiled ${wikiUpdates.length} wiki updates, ${skillProposals.length} proposals, ${openLoops.length} open loops.`;

  return {
    output: {
      wikiUpdates,
      skillProposals,
      openLoops,
      consumedInboxPaths,
      processedTraceKeys,
      summary,
      ...(anyOutputTruncatedOrFiltered ? { truncatedOrFiltered: true } : {}),
    },
    hasExplicitConsumedInbox,
    hasExplicitProcessedTraces,
    anyOutputTruncatedOrFiltered,
  };
}

export function validateCompilerOutput(raw: unknown): CompilerDriverOutput {
  return validateCompilerOutputWithMeta(raw).output;
}

export function collectReferencedInputs(
  output: Pick<CompilerDriverOutput, 'wikiUpdates' | 'openLoops' | 'skillProposals'>,
  traceIdToKey: ReadonlyMap<string, string>,
  allowedTraceKeys?: ReadonlySet<string>,
): { inboxPaths: Set<string>; traceKeys: Set<string> } {
  const inboxPaths = new Set<string>();
  const traceKeys = new Set<string>();
  const inspectRef = (ref: string) => {
    const trimmed = ref.trim();
    if (!trimmed) return;
    if (trimmed.startsWith('inbox:')) {
      inboxPaths.add(normalizeInboxPathEntry(trimmed.slice('inbox:'.length)));
    } else if (trimmed.startsWith('inbox/')) {
      inboxPaths.add(normalizeInboxPathEntry(trimmed));
    } else if (trimmed.startsWith('trace:')) {
      const id = trimmed.slice('trace:'.length);
      traceKeys.add(traceIdToKey.get(id) ?? id);
    } else if (traceIdToKey.has(trimmed)) {
      traceKeys.add(traceIdToKey.get(trimmed)!);
    } else if (allowedTraceKeys?.has(trimmed)) {
      traceKeys.add(trimmed);
    }
  };
  for (const u of output.wikiUpdates) {
    for (const s of u.sources) inspectRef(s);
  }
  for (const l of output.openLoops) {
    for (const r of l.evidenceRefs) inspectRef(r);
  }
  for (const p of output.skillProposals) {
    for (const id of p.evidenceIds) inspectRef(id);
  }
  return { inboxPaths, traceKeys };
}

function reconcileAcknowledgedInputs(params: {
  meta: ValidatedCompilerOutputMeta;
  allowedInboxPaths: ReadonlySet<string>;
  allowedTraceKeys: ReadonlySet<string>;
  traceIdToKey: ReadonlyMap<string, string>;
  defaultWhenOmitted: boolean;
}): { consumedInboxPaths: string[]; processedTraceKeys: string[] } {
  const { meta, allowedInboxPaths, allowedTraceKeys, traceIdToKey, defaultWhenOmitted } = params;
  const referenced = meta.anyOutputTruncatedOrFiltered
    ? collectReferencedInputs(meta.output, traceIdToKey, allowedTraceKeys)
    : null;

  const filterInbox = (items: Iterable<string>): string[] => {
    const out: string[] = [];
    for (const item of items) {
      const norm = normalizeInboxPathEntry(item);
      if (!allowedInboxPaths.has(norm)) continue;
      if (referenced && !referenced.inboxPaths.has(norm)) continue;
      if (!out.includes(norm)) out.push(norm);
    }
    return out;
  };

  const filterTraces = (items: Iterable<string>): string[] => {
    const out: string[] = [];
    for (const rawKey of items) {
      const resolved = allowedTraceKeys.has(rawKey) ? rawKey : traceIdToKey.get(rawKey);
      if (!resolved || !allowedTraceKeys.has(resolved)) continue;
      if (referenced && !referenced.traceKeys.has(resolved)) continue;
      if (!out.includes(resolved)) out.push(resolved);
    }
    return out;
  };

  const consumedInboxPaths = meta.hasExplicitConsumedInbox
    ? filterInbox(meta.output.consumedInboxPaths)
    : defaultWhenOmitted
      ? filterInbox(allowedInboxPaths)
      : [];

  const processedTraceKeys = meta.hasExplicitProcessedTraces
    ? filterTraces(meta.output.processedTraceKeys)
    : defaultWhenOmitted
      ? filterTraces(allowedTraceKeys)
      : [];

  return { consumedInboxPaths, processedTraceKeys };
}

export function validateLlmBaseUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SecurityError('invalid_llm_url', 'compiler.llm.baseUrl must be a valid URL', 400);
  }
  if (parsed.username || parsed.password) {
    throw new SecurityError('invalid_llm_url', 'compiler.llm.baseUrl must not embed credentials', 400);
  }
  if (parsed.protocol === 'https:') return parsed;
  if (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
    return parsed;
  }
  throw new SecurityError(
    'insecure_llm_url',
    'compiler.llm.baseUrl must use https:// or http://127.0.0.1 / http://localhost',
    400,
  );
}

async function readResponseTextBounded(
  response: Response,
  maxBytes: number,
  controller: AbortController,
): Promise<string> {
  const cl = response.headers.get('content-length');
  if (cl && /^\d+$/.test(cl.trim())) {
    const declared = Number(cl.trim());
    if (Number.isSafeInteger(declared) && declared > maxBytes) {
      controller.abort();
      await response.body?.cancel().catch(() => {});
      throw new SecurityError('llm_response_too_large', `LLM response exceeds ${maxBytes} byte limit`, 502);
    }
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new SecurityError('llm_response_too_large', `LLM response exceeds ${maxBytes} byte limit`, 502);
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    if (controller.signal.aborted) {
      const e = new Error('Aborted');
      e.name = 'AbortError';
      reject(e);
      return;
    }
    onAbort = () => {
      void reader.cancel().catch(() => {});
      const e = new Error('Aborted');
      e.name = 'AbortError';
      reject(e);
    };
    controller.signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), abortPromise]);
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        controller.abort();
        await reader.cancel().catch(() => {});
        throw new SecurityError('llm_response_too_large', `LLM response exceeds ${maxBytes} byte limit`, 502);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    if (onAbort) controller.signal.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export class HttpLlmCompilerDriver implements CompilerDriver {
  readonly name = 'http-llm';
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKeyEnv: string;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;

  constructor(cfg: NonNullable<CompilerConfig['llm']>) {
    validateLlmBaseUrl(cfg.baseUrl);
    if (!cfg.model?.trim()) {
      throw new SecurityError('invalid_llm_model', 'compiler.llm.model is required', 400);
    }
    if (!cfg.apiKeyEnv || !ENV_VAR_NAME_RE.test(cfg.apiKeyEnv)) {
      throw new SecurityError('invalid_api_key_env', 'compiler.llm.apiKeyEnv is invalid', 400);
    }
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, '');
    this.model = cfg.model.trim();
    this.apiKeyEnv = cfg.apiKeyEnv;
    this.timeoutMs = typeof cfg.timeoutMs === 'number' && Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs > 0
      ? Math.floor(cfg.timeoutMs)
      : DEFAULT_LLM_TIMEOUT_MS;
    this.maxResponseBytes = typeof cfg.maxResponseBytes === 'number' && Number.isFinite(cfg.maxResponseBytes) && cfg.maxResponseBytes > 0
      ? Math.floor(cfg.maxResponseBytes)
      : DEFAULT_LLM_MAX_RESPONSE_BYTES;
  }

  async compile(input: CompilerDriverInput): Promise<CompilerDriverOutput> {
    const track = input.compileTrack ?? 'wiki';
    // Business proposals are strictly allowed only in an isolated `business` track pass so
    // historical wiki index/page summaries and inbox notes can never enter a business request.
    const allowBusiness = track === 'business'
      && input.allowBusinessProposals !== false
      && input.wiki.template === 'team'
      && input.businessRepoSummaries.length > 0;
    const hasBloatedBiz = allowBusiness && input.businessRepoSummaries.some((r) => r.bloatItems > 0);
    if (input.inboxNotes.length === 0 && input.newTraces.length === 0 && !(track === 'business' && hasBloatedBiz)) {
      return {
        wikiUpdates: [],
        skillProposals: [],
        openLoops: [],
        consumedInboxPaths: [],
        processedTraceKeys: [],
        summary: 'No new inputs to compile.',
      };
    }
    const apiKey = process.env[this.apiKeyEnv]?.trim();
    if (!apiKey) {
      throw new SecurityError(
        'missing_llm_api_key',
        `Environment variable ${this.apiKeyEnv} is not set`,
        500,
      );
    }

    const batchInbox = track === 'business' ? [] : input.inboxNotes.slice(0, MAX_INBOX_BATCH);
    const eligibleTraces = track === 'business'
      ? input.newTraces.filter((t) => t.mode === 'oncall' && t.scope !== 'p2p' && !isProtectedTraceRecord(t))
      : input.newTraces;
    const batchTraces = eligibleTraces.slice(0, MAX_TRACE_BATCH);
    const allowedInboxPaths = new Set(batchInbox.map(getInboxNoteRelPath));
    const traceIdToKey = new Map<string, string>();
    const allowedTraceKeys = new Set<string>();
    for (const t of batchTraces) {
      const key = getTraceCursorKey(t, input.traceKeysById);
      traceIdToKey.set(t.traceId, key);
      allowedTraceKeys.add(key);
    }

    const scrubOpts = {
      salt: input.salt,
      redactImIds: input.wiki.strictPrivacy,
      stripHostPaths: true,
    };
    const payload = {
      wiki: { id: input.wiki.id, template: input.wiki.template, strictPrivacy: input.wiki.strictPrivacy },
      existingIndex: track === 'business' ? '' : scrubText(input.existingIndex, scrubOpts).slice(0, 8192),
      relevantPages: track === 'business'
        ? []
        : input.relevantPages.slice(0, 30).map((p) => ({
            path: p.path,
            type: p.type,
            title: scrubText(p.title, scrubOpts),
            summary: scrubText(p.summary, scrubOpts),
          })),
      inboxNotes: batchInbox.map((n) => ({
        path: getInboxNoteRelPath(n),
        filename: n.filename,
        ...(n.source ? { source: scrubText(n.source, scrubOpts) } : {}),
        ...(n.entity ? { entity: scrubText(n.entity, scrubOpts) } : {}),
        ...(n.kind ? { kind: n.kind } : {}),
        ...(n.title ? { title: scrubText(n.title, scrubOpts) } : {}),
        ...(n.confidence ? { confidence: n.confidence } : {}),
        content: scrubText(n.content, scrubOpts).slice(0, 2000),
      })),
      newTraces: batchTraces.map((t) => ({
        traceKey: getTraceCursorKey(t, input.traceKeysById),
        traceId: t.traceId,
        mode: t.mode,
        scope: t.scope,
        status: scrubText(t.status, scrubOpts),
        turnCount: t.turnCount,
        loadedSkills: t.loadedSkills.map((s) => scrubText(s, scrubOpts)),
        metrics: t.metrics,
        summary: t.summary ? scrubValue(t.summary, scrubOpts) : null,
        title: scrubText(deriveTraceTitle(t), scrubOpts),
      })),
      businessRepos: allowBusiness
        ? input.businessRepoSummaries.map((r) => ({
            name: scrubText(r.name, scrubOpts),
            skillsCount: r.skillsCount,
            bloatItems: r.bloatItems,
            coverage: r.coverage,
            items: r.items.slice(0, 100).map((it) => ({
              path: it.path,
              kind: it.kind,
              status: it.status,
              lines: it.lines,
              bytes: it.bytes,
            })),
          }))
        : [],
    };

    const trackGuidance = track === 'business'
      ? 'This is an isolated business-proposal pass. Leave wikiUpdates and openLoops empty. Only emit business_skill or business_knowledge proposals grounded in the provided oncall non-P2P trace IDs or repo:<repoName>:<relPath> entries from businessRepos.items.'
      : allowBusiness
        ? 'Any business_skill or business_knowledge proposal MUST cite non-empty evidenceIds from the provided oncall non-P2P trace IDs or repo:<repoName>:<relPath> entries from businessRepos.items.'
        : 'Do NOT emit business_skill or business_knowledge proposals and do NOT set repoName.';

    const systemPrompt = [
      'You are a single-writer Compiled Wiki compiler.',
      'Return ONLY a valid JSON object matching:',
      '{"wikiUpdates":[{"path":"entities/foo.md","title":"...","type":"entity|topic|decision|preference|pattern","summary":"...","body":"markdown","sources":["..."],"mode":"merge|create|replace"}],"skillProposals":[{"kind":"skill|role|business_skill|business_knowledge|wiki_policy","repoName?":"...","targetPath":"...","title":"...","rationale":"...","evidenceIds":["..."],"beforeContent":"","afterContent":"..."}],"openLoops":[{"kind":"commitment|question|contradiction|watch|opportunity","title":"...","entities":["..."],"hypothesis":"...","evidenceRefs":["..."]}],"consumedInboxPaths":["inbox/..."],"processedTraceKeys":["..."],"summary":"..."}',
      trackGuidance,
      'You MUST explicitly list only the inbox paths and trace keys that you actually processed and incorporated; omitting them acknowledges nothing.',
      'Never include secrets, tokens, host paths, or raw platform IDs.',
      'Never emit broken relative markdown links.',
    ].join('\n');

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    let rawBody: string;
    try {
      const response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          temperature: 0.1,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: JSON.stringify(payload) },
          ],
        }),
        redirect: 'error',
        signal: controller.signal,
      });

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new SecurityError('llm_http_error', `LLM compiler returned HTTP ${response.status}`, 502);
      }

      rawBody = await readResponseTextBounded(response, this.maxResponseBytes, controller);
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      const isAbort = timedOut || (err instanceof Error && err.name === 'AbortError');
      const msg = isAbort
        ? `LLM compiler request timed out (${this.timeoutMs}ms)`
        : 'LLM compiler network request failed';
      throw new SecurityError('llm_request_failed', msg, 502);
    } finally {
      clearTimeout(timer);
    }

    const envelope = safeJsonParse<unknown>(rawBody);
    if (!isPlainRecord(envelope) || !Array.isArray(envelope.choices) || envelope.choices.length === 0) {
      throw new SecurityError('llm_invalid_response', 'LLM response missing choices', 502);
    }
    const first = envelope.choices[0];
    if (!isPlainRecord(first) || !isPlainRecord(first.message) || typeof first.message.content !== 'string') {
      throw new SecurityError('llm_invalid_response', 'LLM response missing message content', 502);
    }
    const parsedContent = safeJsonParse<unknown>(first.message.content);
    const meta = validateCompilerOutputWithMeta(parsedContent);
    const ack = reconcileAcknowledgedInputs({
      meta,
      allowedInboxPaths,
      allowedTraceKeys,
      traceIdToKey,
      defaultWhenOmitted: false,
    });
    return {
      ...meta.output,
      consumedInboxPaths: ack.consumedInboxPaths,
      processedTraceKeys: ack.processedTraceKeys,
    };
  }
}

const SERVICE_ENTITY_RE = /\b([a-z][a-z0-9-]{1,36}-(?:service|api|worker|gateway|db|redis|mq|server|proxy|scheduler|auth|billing|payment|order|search|cache|queue|daemon|agent|plugin))\b/gi;
const DECISION_RE = /\b(decided|decision|migrate[ds]? to|switch(?:ed)? to|adopt(?:ed)?|standardize)\b|决定|采用|迁移到|切换为|拍板/i;
const PREFERENCE_RE = /\b(prefer|preference|convention|always use|avoid using|do not)\b|偏好|约定|不要使用|默认使用/i;
const CONTRADICTION_RE = /\b(conflict|contradict|inconsistent|rollback|reverted|disagree)\b|冲突|不一致|矛盾|回滚|推翻/i;
const PATTERN_RE = /\b(root cause|timeout|oom|deadlock|retry|backoff|circuit breaker|rate limit|leak|cache miss|workaround|runbook)\b|根因|超时|死锁|重试|限流|泄漏|排查|绕过/i;
const PROTECTED_SOP_SECTION_RE = /\b(sop|runbook|steps?|procedure|playbook|rollback|revert|verify|verification|validation|troubleshoot(?:ing)?|remediation|mitigation|how[\s-]?to)\b|步骤|SOP|排查|回滚|验证|操作|手册|处置|核验/i;
const PRUNABLE_FACTUAL_SECTION_RE = /\b(history|historical|background|changelog|change[\s-]?log|release[\s-]?notes?|case[\s-]?stud(?:y|ies)|cases?|examples?|incident|incidents|postmortem|architecture|facts|reference|references|context|timeline|appendix|overview|legacy|archive)\b|历史|背景|变更记录|变更日志|案例|示例|故障|架构|参考|事实|附录|事件|回顾|复盘/i;

function extractEntitiesFromText(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  SERVICE_ENTITY_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SERVICE_ENTITY_RE.exec(text)) !== null) {
    const name = m[1]!.toLowerCase();
    if (!seen.has(name)) {
      seen.add(name);
      found.push(name);
    }
  }
  return found.slice(0, 6);
}

function stripFrontmatterBody(raw: string): string {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  if (lines[0]?.trim() !== '---') return raw.trim();
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]?.trim() === '---') {
      return lines.slice(i + 1).join('\n').trim();
    }
  }
  return raw.trim();
}

function mapInboxKindToPageType(kind: string | undefined): WikiPageType {
  if (kind === 'entity') return 'entity';
  if (kind === 'decision') return 'decision';
  if (kind === 'preference') return 'preference';
  if (kind === 'pattern') return 'pattern';
  return 'topic';
}

/**
 * Produce a non-destructive slimming draft for a bloated SKILL.md:
 * - Only prunes explicitly historical/background/changelog/case/factual sections into review comments.
 * - Preserves frontmatter, all headings, all fenced code blocks, and all operational SOP/steps/verify/rollback
 *   (and neutral) sections verbatim without truncating them to TODO.
 * - If no safe reduction is possible, returns the original content unchanged (caller skips emitting a proposal).
 */
export function buildSkeletonSlimmedSkill(
  _title: string,
  beforeContent: string,
  beforeBytes: number,
  beforeLineCount: number,
): string {
  if (!beforeContent.trim()) {
    return beforeContent;
  }
  const eol = detectDominantEol(beforeContent);
  const hadTrailingNewline = beforeContent.endsWith('\n');
  const norm = beforeContent.replace(/\r\n/g, '\n');
  const allLines = norm.endsWith('\n') ? norm.slice(0, -1).split('\n') : norm.split('\n');

  const frontmatter: string[] = [];
  let bodyStart = 0;
  if (allLines[0]?.trim() === '---') {
    for (let i = 1; i < allLines.length; i += 1) {
      if (allLines[i]?.trim() === '---') {
        frontmatter.push(...allLines.slice(0, i + 1));
        bodyStart = i + 1;
        break;
      }
    }
  }

  const bodyLines = allLines.slice(bodyStart);
  const out: string[] = [...frontmatter];
  const headerComment = `<!-- Slimming suggestion: original ${beforeBytes} bytes / ${beforeLineCount} lines. Operational SOP sections and fenced code blocks are preserved verbatim; only historical/background/factual prose blocks are collapsed for extraction into Compiled Wiki L2 pages. -->`;

  let insertedHeaderComment = false;
  let sectionMode: 'neutral' | 'protected' | 'prunable' = 'neutral';
  let omittedLines = 0;
  let omittedBytes = 0;
  let totalOmittedLines = 0;
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  const flushOmitted = () => {
    if (omittedLines > 0) {
      out.push(`<!-- TODO(review): inspect and move ~${omittedLines} factual/historical line(s) (~${omittedBytes} B) into Compiled Wiki L2 pages -->`);
      totalOmittedLines += omittedLines;
      omittedLines = 0;
      omittedBytes = 0;
    }
  };

  for (const line of bodyLines) {
    const trimmed = line.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!inFence) {
        flushOmitted();
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
        out.push(line);
        continue;
      }
      if (marker[0] === fenceChar && marker.length >= fenceLen && trimmed.slice(marker.length).trim() === '') {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        out.push(line);
        continue;
      }
    }

    // Never truncate fenced code blocks in any section.
    if (inFence) {
      out.push(line);
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      flushOmitted();
      const headingText = headingMatch[2]!;
      if (PROTECTED_SOP_SECTION_RE.test(headingText)) {
        sectionMode = 'protected';
      } else if (PRUNABLE_FACTUAL_SECTION_RE.test(headingText)) {
        sectionMode = 'prunable';
      } else {
        sectionMode = 'neutral';
      }
      out.push(line);
      if (!insertedHeaderComment && headingMatch[1] === '#') {
        out.push('', headerComment);
        insertedHeaderComment = true;
      }
      continue;
    }

    if (sectionMode !== 'prunable') {
      out.push(line);
      continue;
    }

    // Inside a prunable factual/historical section (outside fenced code blocks).
    if (!trimmed) {
      if (omittedLines === 0 && out.length > 0 && out[out.length - 1] !== '') {
        out.push('');
      }
      continue;
    }
    omittedLines += 1;
    omittedBytes += Buffer.byteLength(line, 'utf8') + 1;
  }
  flushOmitted();

  if (totalOmittedLines === 0) {
    return beforeContent;
  }

  if (!insertedHeaderComment) {
    out.splice(frontmatter.length, 0, headerComment, '');
  }

  const joined = out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  const withEol = (hadTrailingNewline ? `${joined}\n` : joined).replace(/\n/g, eol);
  if (Buffer.byteLength(withEol, 'utf8') >= Buffer.byteLength(beforeContent, 'utf8')) {
    return beforeContent;
  }
  return withEol;
}

function extractTraceText(trace: ExportedTraceRecord): {
  signal: string;
  finding: string;
  problem: string;
  notes: string;
  originText: string;
  errorSnippets: string[];
  toolNames: string[];
} {
  const rawS = trace.summary ?? {};
  const s = isPlainRecord(rawS.value) ? rawS.value : rawS;
  const signal = typeof s.signal === 'string' ? s.signal : '';
  const finding = typeof s.finding === 'string'
    ? s.finding
    : typeof s.conclusion === 'string'
      ? s.conclusion
      : typeof s.resolution === 'string'
        ? s.resolution
        : '';
  const problem = typeof s.problem === 'string' ? s.problem : '';
  const notes = typeof s.notes === 'string'
    ? s.notes
    : Array.isArray(s.notes)
      ? s.notes.filter((n): n is string => typeof n === 'string' && n.trim().length > 0).join(' | ')
      : '';
  let originText = '';
  if (trace.origin) {
    if (typeof trace.origin.text === 'string') {
      originText = trace.origin.text;
    } else if (Array.isArray(trace.origin.value)) {
      originText = trace.origin.value
        .map((sig) => (typeof sig === 'string' ? sig : isPlainRecord(sig) && typeof sig.text === 'string' ? sig.text : ''))
        .filter(Boolean)
        .join(' | ');
    } else if (Array.isArray(trace.origin.signals)) {
      originText = trace.origin.signals
        .filter(isPlainRecord)
        .map((sig) => (typeof sig.text === 'string' ? sig.text : ''))
        .filter(Boolean)
        .join(' | ');
    }
  }
  const errorSnippets: string[] = [];
  const toolSet = new Set<string>();
  for (const ev of trace.events) {
    const tool = ev.toolName ?? ev.tool ?? ev.tool_name;
    if (typeof tool === 'string' && tool.trim()) toolSet.add(tool.trim());
    if (typeof ev.error === 'string' && ev.error.trim() && errorSnippets.length < 3) {
      errorSnippets.push(sanitizeSingleLine(ev.error, 180));
    }
  }
  return {
    signal,
    finding,
    problem,
    notes,
    originText,
    errorSnippets,
    toolNames: [...toolSet].slice(0, 8),
  };
}

function pickTargetBusinessRepo(
  entity: string,
  repos: readonly BusinessRepoSnapshot[],
): BusinessRepoSnapshot | undefined {
  if (repos.length === 0) return undefined;
  const lower = entity.toLowerCase();
  const matched = repos.find(
    (r) => r.name.toLowerCase().includes(lower) || lower.includes(r.name.toLowerCase()),
  );
  return matched ?? repos[0];
}

export class HeuristicCompilerDriver implements CompilerDriver {
  readonly name = 'heuristic';

  async compile(input: CompilerDriverInput): Promise<CompilerDriverOutput> {
    const track = input.compileTrack ?? 'wiki';
    const allowBusiness = track === 'business'
      && input.allowBusinessProposals !== false
      && input.wiki.template === 'team';
    const allowedRepoSet = new Set(
      allowBusiness ? (input.wiki.allowedBusinessRepos ?? []) : [],
    );
    const eligibleBusinessRepos = allowBusiness
      ? input.businessRepoSummaries.filter((r) => allowedRepoSet.has(r.name))
      : [];
    const hasBloatedBiz = eligibleBusinessRepos.some((r) => r.bloatItems > 0);
    if (input.inboxNotes.length === 0 && input.newTraces.length === 0 && !(track === 'business' && hasBloatedBiz)) {
      return {
        wikiUpdates: [],
        skillProposals: [],
        openLoops: [],
        consumedInboxPaths: [],
        processedTraceKeys: [],
        summary: 'No new inbox notes or traces to compile.',
      };
    }

    const scrubOpts = {
      salt: input.salt,
      redactImIds: input.wiki.strictPrivacy,
      stripHostPaths: true,
    };
    const cleanLine = (raw: string, max = 260): string =>
      neutralizeMarkdownLinks(sanitizeSingleLine(scrubText(raw, scrubOpts), max));

    const updatesByPath = new Map<string, {
      path: string;
      title: string;
      type: WikiPageType;
      summary: string;
      bullets: string[];
      corrections: string[];
      sources: Set<string>;
    }>();

    const openLoops: CompilerOpenLoopDraft[] = [];
    const skillProposals: CompilerSkillProposalDraft[] = [];
    const consumedInboxPaths: string[] = [];
    const processedTraceKeys: string[] = [];
    const existingByPath = new Map(input.relevantPages.map((p) => [p.path, p]));
    const existingPathByCanonicalTitleSlug = new Map<string, string | null>();
    for (const existing of existingByPath.values()) {
      if (!VALID_PAGE_TYPES.has(existing.type)) continue;
      const existingType = existing.type as WikiPageType;
      if (!existing.path.startsWith(`${WIKI_PAGE_DIRS[existingType]}/`)) continue;
      // Persisted loops historically normalize every target with item-, even for non-entity pages.
      const titleSlugs = new Set([
        toSlug(existing.title, 40, slugPrefixForPageType(existingType)),
        toSlug(existing.title, 40, 'item-'),
      ]);
      for (const titleSlug of titleSlugs) {
        const key = `${existingType}:${titleSlug}`;
        const previous = existingPathByCanonicalTitleSlug.get(key);
        if (previous === undefined) {
          existingPathByCanonicalTitleSlug.set(key, existing.path);
        } else if (previous !== existing.path) {
          // Never pick arbitrarily when duplicate title identities have already split.
          existingPathByCanonicalTitleSlug.set(key, null);
        }
      }
    }

    const buildBucketPath = (type: WikiPageType, slugBase: string, title?: string): string => {
      const dir = WIKI_PAGE_DIRS[type];
      const canonicalSlug = toSlug(slugBase, 40, slugPrefixForPageType(type));
      const canonical = `${dir}/${canonicalSlug}.md`;
      if (existingByPath.has(canonical)) {
        return canonical;
      }
      const legacy = legacyAsciiSlug(slugBase, 40);
      if (legacy) {
        const legacyPath = `${dir}/${legacy}.md`;
        if (legacyPath !== canonical) {
          const existing = existingByPath.get(legacyPath);
          if (existing && existing.type === type) {
            const existingTitleKey = normalizePageTitleKey(existing.title);
            const slugTitleKey = normalizePageTitleKey(slugBase);
            const explicitTitleKey = title ? normalizePageTitleKey(title) : '';
            const existingTypographyKey = normalizePageTitleTypographyKey(existing.title);
            const slugTypographyKey = normalizePageTitleTypographyKey(slugBase);
            const explicitTypographyKey = title ? normalizePageTitleTypographyKey(title) : '';
            if (
              (slugTitleKey.length > 0 && existingTitleKey === slugTitleKey)
              || (explicitTitleKey.length > 0 && existingTitleKey === explicitTitleKey)
              || (slugTypographyKey.length > 0 && existingTypographyKey === slugTypographyKey)
              || (explicitTypographyKey.length > 0 && existingTypographyKey === explicitTypographyKey)
            ) {
              return legacyPath;
            }
          }
        }
      }
      // Reverse lookup is safe only for hash-bearing canonical identities: both a raw mixed title
      // and its persisted loop token must resolve to the same alias. Lossy pure-ASCII raw titles
      // such as C#, Order/API, or Build#deadbeef can collide with another entity and are excluded;
      // an exact canonical token remains eligible for persisted-loop migration.
      const hasHashIdentity = MIXED_TITLE_HASH_LOOP_TOKEN_RE.test(canonicalSlug)
        || isHashFallbackSlug(canonicalSlug);
      const isExactCanonicalToken = slugBase === canonicalSlug;
      const hasNonAsciiWordIdentity = /[\p{L}\p{N}]/u.test(slugBase.replace(/[\x00-\x7f]+/g, ''));
      if (!hasHashIdentity || (!isExactCanonicalToken && !hasNonAsciiWordIdentity)) return canonical;
      const titleAlias = existingPathByCanonicalTitleSlug.get(`${type}:${canonicalSlug}`);
      return titleAlias ?? canonical;
    };

    const upsertBucket = (
      type: WikiPageType,
      slugBase: string,
      title: string,
      summary: string,
    ) => {
      const relPath = buildBucketPath(type, slugBase, title);
      let bucket = updatesByPath.get(relPath);
      if (!bucket) {
        const existing = existingByPath.get(relPath);
        bucket = {
          path: relPath,
          title: existing?.title ?? cleanLine(title, 120),
          type,
          summary: cleanLine(summary || existing?.summary || title, 200),
          bullets: [],
          corrections: [],
          sources: new Set<string>(),
        };
        updatesByPath.set(relPath, bucket);
      }
      return bucket;
    };

    const batchInbox = track === 'business' ? [] : input.inboxNotes.slice(0, MAX_INBOX_BATCH);
    const eligibleInputTraces = track === 'business'
      ? input.newTraces.filter((t) => t.mode === 'oncall' && t.scope !== 'p2p' && !isProtectedTraceRecord(t))
      : input.newTraces;
    const batchTraces = eligibleInputTraces.slice(0, MAX_TRACE_BATCH);
    const hasMoreInput =
      (track !== 'business' && input.inboxNotes.length > batchInbox.length)
      || eligibleInputTraces.length > batchTraces.length;
    let truncatedOrFiltered = false;

    // 1. Ingest bounded inbox notes without silently dropping overflow past page/bucket/loop caps.
    for (const note of batchInbox) {
      const rawBody = stripFrontmatterBody(note.content)
        .replace(/^#\s+.*$/gm, '')
        .trim();
      const bodyLines = rawBody
        .split('\n')
        .map((l) => cleanLine(l.replace(/^[-*]\s+/, ''), 260))
        .filter((l) => l.length > 0)
        .slice(0, 8);

      const noteTitle = cleanLine(note.title || note.entity || note.filename.replace(/\.md$/, ''), 120);
      const entity = cleanLine(note.entity || noteTitle, 80);
      let pageType = mapInboxKindToPageType(note.kind);
      if (note.kind === 'corrected' || note.kind === 'human_feedback') {
        const entityPath = buildBucketPath('entity', entity, entity);
        if (existingByPath.has(entityPath) || extractEntitiesFromText(entity).length > 0) {
          pageType = 'entity';
        }
      }

      const bucketTitle = pageType === 'entity' ? entity : noteTitle;
      const relPath = buildBucketPath(pageType, entity, bucketTitle);
      // Once an alias is reused, future loops must use the persisted page title rather than
      // this note's typography so the next hash token resolves back to the same page.
      const loopEntityTitle = existingByPath.get(relPath)?.title ?? entity;
      const existingBucket = updatesByPath.get(relPath);
      if (bodyLines.length > 0 && !existingBucket && updatesByPath.size >= MAX_WIKI_UPDATES) {
        truncatedOrFiltered = true;
        continue;
      }

      const isCorrection = note.kind === 'corrected';
      const existingList = isCorrection ? (existingBucket?.corrections ?? []) : (existingBucket?.bullets ?? []);
      const uniqueIncoming = [...new Set(bodyLines)].filter((l) => !existingList.includes(l));
      const cap = isCorrection ? MAX_CORRECTIONS_PER_PAGE : MAX_BULLETS_PER_PAGE;
      if (existingBucket && existingList.length > 0 && existingList.length + uniqueIncoming.length > cap) {
        truncatedOrFiltered = true;
        continue;
      }

      const loopsNeeded = (note.confidence === 'low' ? 1 : 0) + (isCorrection ? 1 : 0);
      if (loopsNeeded > 0 && openLoops.length + loopsNeeded > MAX_OPEN_LOOPS) {
        truncatedOrFiltered = true;
        continue;
      }

      if (bodyLines.length > 0) {
        const bucket = upsertBucket(
          pageType,
          entity,
          bucketTitle,
          bodyLines[0] || noteTitle,
        );
        bucket.sources.add(`inbox:${note.filename}`);
        for (const line of uniqueIncoming.slice(0, cap)) {
          if (isCorrection) bucket.corrections.push(line);
          else bucket.bullets.push(line);
        }
      }

      if (note.confidence === 'low') {
        openLoops.push({
          kind: 'question',
          title: cleanLine(`待核实低置信度记录：${noteTitle}`, 160),
          entities: [toSlug(loopEntityTitle, 40, 'item-')],
          hypothesis: bodyLines[0] || noteTitle,
          evidenceRefs: [`inbox:${note.filename}`],
        });
      }
      if (isCorrection) {
        openLoops.push({
          kind: 'contradiction',
          title: cleanLine(`已收到人工纠正，需确认上下游页一致：${noteTitle}`, 160),
          entities: [toSlug(loopEntityTitle, 40, 'item-')],
          hypothesis: bodyLines[0] || 'Human correction received via inbox',
          evidenceRefs: [`inbox:${note.filename}`],
        });
      }

      consumedInboxPaths.push(getInboxNoteRelPath(note));
    }

    // 2. Process bounded incremental traces, tracking only traces fully accepted into this pass.
    const teamHasConfiguredBizRepos =
      input.wiki.template === 'team' && (input.wiki.allowedBusinessRepos?.length ?? 0) > 0;

    const uncoveredByTopic = new Map<string, {
      slugSeed: string;
      label: string;
      hasExplicitEntity: boolean;
      businessEligible: boolean;
      traces: ExportedTraceRecord[];
      findings: string[];
    }>();

    for (const trace of batchTraces) {
      if (isProtectedTraceRecord(trace)) continue;
      const traceKey = getTraceCursorKey(trace, input.traceKeysById);
      const info = extractTraceText(trace);
      const combined = [info.signal, info.problem, info.finding, info.notes, info.originText, ...info.errorSnippets]
        .filter(Boolean)
        .join('\n');
      if (!combined.trim()) {
        processedTraceKeys.push(traceKey);
        continue;
      }

      const entities = extractEntitiesFromText(combined);
      const traceTitle = cleanLine(deriveTraceTitle(trace), 120);
      const primaryFinding = cleanLine(info.finding || info.problem || info.signal || traceTitle, 260);
      const sourceRef = `trace:${trace.traceId}`;

      const plannedWrites: Array<{
        type: WikiPageType;
        slugBase: string;
        title: string;
        summary: string;
        bullets: string[];
        relPath: string;
      }> = [];

      for (const entity of entities.slice(0, 2)) {
        plannedWrites.push({
          type: 'entity',
          slugBase: entity,
          title: entity,
          summary: `Operational findings and notes for ${entity}.`,
          bullets: [`[${trace.mode}] ${traceTitle} — ${primaryFinding}`],
          relPath: buildBucketPath('entity', entity, entity),
        });
      }

      if (DECISION_RE.test(combined)) {
        plannedWrites.push({
          type: 'decision',
          slugBase: traceTitle,
          title: traceTitle,
          summary: primaryFinding,
          bullets: [
            `Context: ${cleanLine(info.signal || info.originText || traceTitle, 220)}`,
            `Outcome: ${primaryFinding}`,
          ],
          relPath: buildBucketPath('decision', traceTitle, traceTitle),
        });
      } else if (PREFERENCE_RE.test(combined)) {
        plannedWrites.push({
          type: 'preference',
          slugBase: traceTitle,
          title: traceTitle,
          summary: primaryFinding,
          bullets: [primaryFinding],
          relPath: buildBucketPath('preference', traceTitle, traceTitle),
        });
      } else if (info.finding || info.problem || PATTERN_RE.test(combined)) {
        const slugSeed = entities[0] ? `${entities[0]}-troubleshooting` : traceTitle;
        const pageTitle = entities[0] ? `${entities[0]} Troubleshooting Pattern` : traceTitle;
        const bullets: string[] = [];
        if (info.signal) bullets.push(`Signal: ${cleanLine(info.signal, 220)}`);
        if (info.finding || info.problem) bullets.push(`Finding: ${cleanLine(info.finding || info.problem, 240)}`);
        if (info.errorSnippets.length > 0) {
          bullets.push(`Observed error: ${cleanLine(info.errorSnippets[0]!, 180)}`);
        }
        if (bullets.length > 0) {
          plannedWrites.push({
            type: 'pattern',
            slugBase: slugSeed,
            title: pageTitle,
            summary: primaryFinding,
            bullets,
            relPath: buildBucketPath('pattern', slugSeed, pageTitle),
          });
        }
      } else if (entities.length === 0) {
        plannedWrites.push({
          type: 'topic',
          slugBase: traceTitle,
          title: traceTitle,
          summary: primaryFinding,
          bullets: [primaryFinding],
          relPath: buildBucketPath('topic', traceTitle, traceTitle),
        });
      }

      if (track !== 'business') {
        const newPaths = new Set<string>();
        for (const pw of plannedWrites) {
          if (!updatesByPath.has(pw.relPath)) newPaths.add(pw.relPath);
        }
        if (updatesByPath.size + newPaths.size > MAX_WIKI_UPDATES) {
          truncatedOrFiltered = true;
          continue;
        }

        let overflowsBullets = false;
        const addedCounts = new Map<string, number>();
        for (const pw of plannedWrites) {
          const existingBucket = updatesByPath.get(pw.relPath);
          if (!existingBucket || existingBucket.bullets.length === 0) continue;
          const extra = pw.bullets.filter((b) => !existingBucket.bullets.includes(b)).length;
          const nextTotal = existingBucket.bullets.length + (addedCounts.get(pw.relPath) ?? 0) + extra;
          if (nextTotal > MAX_BULLETS_PER_PAGE) {
            overflowsBullets = true;
            break;
          }
          addedCounts.set(pw.relPath, (addedCounts.get(pw.relPath) ?? 0) + extra);
        }
        if (overflowsBullets) {
          truncatedOrFiltered = true;
          continue;
        }

        const isContradiction = CONTRADICTION_RE.test(combined);
        const isWatch = !isContradiction && (trace.status === 'failed' || trace.turnCount >= 6 || trace.metrics.errorCount >= 3);
        if ((isContradiction || isWatch) && openLoops.length >= MAX_OPEN_LOOPS) {
          truncatedOrFiltered = true;
          continue;
        }

        for (const pw of plannedWrites) {
          const bucket = upsertBucket(pw.type, pw.slugBase, pw.title, pw.summary);
          bucket.sources.add(sourceRef);
          for (const bullet of pw.bullets) {
            if (!bucket.bullets.includes(bullet)) {
              if (bucket.bullets.length < MAX_BULLETS_PER_PAGE) {
                bucket.bullets.push(bullet);
              } else {
                truncatedOrFiltered = true;
              }
            }
          }
        }

        if (isContradiction) {
          openLoops.push({
            kind: 'contradiction',
            title: cleanLine(`检测到冲突/回滚信号：${traceTitle}`, 160),
            entities,
            hypothesis: primaryFinding,
            evidenceRefs: [sourceRef],
          });
        } else if (isWatch) {
          openLoops.push({
            kind: 'watch',
            title: cleanLine(`高返工/异常会话：${traceTitle}`, 160),
            entities,
            hypothesis: `turns=${trace.turnCount}, errors=${trace.metrics.errorCount}, status=${trace.status}`,
            evidenceRefs: [sourceRef],
          });
        }
      }

      // Track uncovered traces for skill gap detection, separating shared business track from local/personal track.
      if (trace.loadedSkills.length === 0 && (info.finding || trace.metrics.errorCount >= 2 || trace.turnCount >= 4)) {
        const hasExplicitEntity = Boolean(entities[0]);
        const slugSeed = entities[0] ?? toSlug(traceTitle, 28, 'topic-');
        const isOncallBusinessCandidate =
          trace.mode === 'oncall'
          && trace.scope !== 'p2p'
          && hasExplicitEntity;
        const businessEligible =
          allowBusiness
          && isOncallBusinessCandidate
          && eligibleBusinessRepos.length > 0;
        if (track === 'wiki' && teamHasConfiguredBizRepos && isOncallBusinessCandidate) {
          processedTraceKeys.push(traceKey);
          continue;
        }
        if (track === 'business' && !businessEligible) {
          processedTraceKeys.push(traceKey);
          continue;
        }
        const groupKey = `${businessEligible ? 'biz' : 'local'}:${slugSeed}`;
        const entry = uncoveredByTopic.get(groupKey) ?? {
          slugSeed,
          label: entities[0] ?? slugSeed,
          hasExplicitEntity,
          businessEligible,
          traces: [],
          findings: [],
        };
        entry.traces.push(trace);
        entry.findings.push(primaryFinding);
        uncoveredByTopic.set(groupKey, entry);
      }

      processedTraceKeys.push(traceKey);
    }

    // 3. Generate missing skill proposals from repeated/high-rework uncovered traces.
    const droppedProposalTraceKeys = new Set<string>();
    for (const group of uncoveredByTopic.values()) {
      const hasRepeated = group.traces.length >= 2;
      const hasHeavyRework = group.traces.some((t) => t.metrics.errorCount >= 2 || t.turnCount >= 6);
      if (!hasRepeated && !hasHeavyRework) continue;
      if (skillProposals.length >= MAX_PROPOSALS) {
        truncatedOrFiltered = true;
        for (const t of group.traces) {
          droppedProposalTraceKeys.add(getTraceCursorKey(t, input.traceKeysById));
        }
        continue;
      }

      const skillSlug = toSlug(group.slugSeed, 32, 'topic-');
      const targetPath = `skills/${skillSlug}/SKILL.md`;
      const uniqueFindings = [...new Set(group.findings)].slice(0, 5);
      const afterContent = [
        '---',
        `name: ${skillSlug}`,
        `description: ${JSON.stringify(`Guided troubleshooting workflow for ${group.label}.`)}`,
        '---',
        '',
        `# ${group.label} Troubleshooting`,
        '',
        '## When to Use',
        `- Triggered on recurring ${group.label} incidents or high-rework investigations.`,
        '',
        '## Checkpoints',
        ...uniqueFindings.map((f, idx) => `${idx + 1}. Verify: ${f}`),
        '',
      ].join('\n');

      const canTargetBusiness =
        group.businessEligible
        && group.hasExplicitEntity
        && !isHashFallbackSlug(skillSlug)
        && eligibleBusinessRepos.length > 0;
      const targetRepo = canTargetBusiness
        ? pickTargetBusinessRepo(group.label, eligibleBusinessRepos)
        : undefined;

      skillProposals.push({
        kind: targetRepo ? 'business_skill' : 'skill',
        ...(targetRepo ? { repoName: targetRepo.name } : {}),
        targetPath,
        title: `Add ${skillSlug} skill for uncovered traces`,
        rationale: `${group.traces.length} uncovered trace(s) hit ${group.label} without a loaded skill.`,
        evidenceIds: group.traces.slice(0, 6).map((t) => t.traceId),
        beforeContent: '',
        afterContent,
        diff: buildUnifiedDiff(targetPath, '', afterContent),
      });
    }

    // 4. Generate non-destructive slimming proposals ONLY for explicitly bound team business repos.
    const skillContentByKey = new Map<string, ScannedBusinessSkillContent>();
    for (const sc of input.businessSkillContents ?? []) {
      if (allowedRepoSet.has(sc.repoName)) {
        skillContentByKey.set(`${sc.repoName}:${sc.path}`, sc);
      }
    }
    for (const repo of eligibleBusinessRepos) {
      let proposalsFull = false;
      for (const item of repo.items) {
        if (item.status !== 'bloated') continue;
        const existingSkill = skillContentByKey.get(`${repo.name}:${item.path}`);
        if (!existingSkill?.content) continue;
        const realBeforeContent = existingSkill.content;
        const realBeforeBytes = existingSkill.bytes;
        const slimmedContent = buildSkeletonSlimmedSkill(item.title, realBeforeContent, realBeforeBytes, item.lines);
        if (Buffer.byteLength(slimmedContent, 'utf8') >= realBeforeBytes) {
          continue;
        }
        if (skillProposals.length >= MAX_PROPOSALS) {
          truncatedOrFiltered = true;
          proposalsFull = true;
          break;
        }
        skillProposals.push({
          kind: 'business_skill',
          repoName: repo.name,
          targetPath: item.path,
          title: `Slim bloated skill ${item.title} (${realBeforeBytes}B / ${item.lines}L)`,
          rationale: `Skill exceeds bloat threshold (${realBeforeBytes} bytes, ${item.lines} lines). Collapses historical/background prose for extraction to Compiled Wiki while keeping operational SOP sections and fenced code blocks verbatim.`,
          evidenceIds: [`repo:${repo.name}:${item.path}`],
          beforeContent: realBeforeContent,
          beforeBytes: realBeforeBytes,
          afterContent: slimmedContent,
          diff: buildUnifiedDiff(item.path, realBeforeContent, slimmedContent),
        });
      }
      if (proposalsFull) break;
    }

    const wikiUpdates: CompilerWikiUpdate[] = [];
    for (const bucket of [...updatesByPath.values()].slice(0, MAX_WIKI_UPDATES)) {
      const sections: string[] = [];
      if (bucket.bullets.length > 0) {
        sections.push('## Notes & Findings', '', ...bucket.bullets.slice(0, MAX_BULLETS_PER_PAGE).map((b) => `- ${b}`));
      }
      if (bucket.corrections.length > 0) {
        if (sections.length > 0) sections.push('');
        sections.push('## Corrections & Updates', '', ...bucket.corrections.slice(0, MAX_CORRECTIONS_PER_PAGE).map((c) => `- ${c}`));
      }
      if (sections.length === 0) continue;
      wikiUpdates.push({
        path: bucket.path,
        title: bucket.title,
        type: bucket.type,
        summary: bucket.summary,
        body: sections.join('\n'),
        sources: [...bucket.sources].sort(),
        mode: existingByPath.has(bucket.path) ? 'merge' : 'create',
      });
    }

    const finalProcessedTraceKeys = droppedProposalTraceKeys.size > 0
      ? processedTraceKeys.filter((k) => !droppedProposalTraceKeys.has(k))
      : processedTraceKeys;

    return {
      wikiUpdates,
      skillProposals,
      openLoops,
      consumedInboxPaths,
      processedTraceKeys: finalProcessedTraceKeys,
      summary: `Heuristic compile produced ${wikiUpdates.length} wiki update(s), ${skillProposals.length} proposal(s), ${openLoops.length} open loop(s) from ${consumedInboxPaths.length} inbox note(s) and ${finalProcessedTraceKeys.length} trace(s).`,
      ...(hasMoreInput ? { hasMoreInput: true } : {}),
      ...(truncatedOrFiltered ? { truncatedOrFiltered: true } : {}),
    };
  }
}

export class MockCompilerDriver implements CompilerDriver {
  readonly name = 'mock';
  private readonly handler?: (input: CompilerDriverInput) => MockCompilerHandlerOutput | Promise<MockCompilerHandlerOutput>;

  constructor(handler?: (input: CompilerDriverInput) => MockCompilerHandlerOutput | Promise<MockCompilerHandlerOutput>) {
    this.handler = handler;
  }

  async compile(input: CompilerDriverInput): Promise<CompilerDriverOutput> {
    const track = input.compileTrack ?? 'wiki';
    if (this.handler) {
      const scopedInput: CompilerDriverInput = track === 'business'
        ? {
            ...input,
            inboxNotes: [],
            existingIndex: '',
            relevantPages: [],
            newTraces: input.newTraces.filter((t) => t.mode === 'oncall' && t.scope !== 'p2p' && !isProtectedTraceRecord(t)),
          }
        : { ...input, businessRepoSummaries: [], businessSkillContents: [] };
      const raw = await this.handler(scopedInput);
      const meta = validateCompilerOutputWithMeta(raw);
      const allowedInboxPaths = new Set(scopedInput.inboxNotes.map(getInboxNoteRelPath));
      const traceIdToKey = new Map<string, string>();
      const allowedTraceKeys = new Set<string>();
      for (const t of scopedInput.newTraces) {
        const key = getTraceCursorKey(t, scopedInput.traceKeysById);
        traceIdToKey.set(t.traceId, key);
        allowedTraceKeys.add(key);
      }
      const ack = reconcileAcknowledgedInputs({
        meta,
        allowedInboxPaths,
        allowedTraceKeys,
        traceIdToKey,
        defaultWhenOmitted: false,
      });
      return {
        ...meta.output,
        consumedInboxPaths: ack.consumedInboxPaths,
        processedTraceKeys: ack.processedTraceKeys,
      };
    }
    if (track === 'business') {
      const eligibleBizTraces = input.newTraces
        .filter((t) => t.mode === 'oncall' && t.scope !== 'p2p' && !isProtectedTraceRecord(t))
        .slice(0, MAX_TRACE_BATCH);
      return {
        wikiUpdates: [],
        skillProposals: [],
        openLoops: [],
        consumedInboxPaths: [],
        processedTraceKeys: eligibleBizTraces.map((t) => getTraceCursorKey(t, input.traceKeysById)),
        summary: 'Mock business noop.',
      };
    }
    if (input.inboxNotes.length === 0 && input.newTraces.length === 0) {
      return {
        wikiUpdates: [],
        skillProposals: [],
        openLoops: [],
        consumedInboxPaths: [],
        processedTraceKeys: [],
        summary: 'Mock noop.',
      };
    }
    const batchInbox = input.inboxNotes.slice(0, MAX_INBOX_BATCH);
    const batchTraces = input.newTraces.slice(0, MAX_TRACE_BATCH);
    return {
      wikiUpdates: [
        {
          path: 'topics/mock-compiled.md',
          title: 'Mock Compiled Note',
          type: 'topic',
          summary: 'Deterministic output produced by mock compiler driver.',
          body: `## Summary\n\n- Processed ${batchInbox.length} inbox note(s) and ${batchTraces.length} trace(s).`,
          sources: ['mock-driver'],
          mode: 'merge',
        },
      ],
      skillProposals: [],
      openLoops: [],
      consumedInboxPaths: batchInbox.map(getInboxNoteRelPath),
      processedTraceKeys: batchTraces.map((t) => getTraceCursorKey(t, input.traceKeysById)),
      summary: 'Mock compile completed.',
    };
  }
}

export function createCompilerDriver(
  config: CompilerConfig,
  customMock?: (input: CompilerDriverInput) => MockCompilerHandlerOutput | Promise<MockCompilerHandlerOutput>,
): CompilerDriver {
  if (config.driver === 'mock') {
    return new MockCompilerDriver(customMock);
  }
  if (config.driver === 'http-llm') {
    if (!config.llm) {
      throw new SecurityError('missing_llm_config', 'compiler.llm configuration is required for http-llm driver', 400);
    }
    return new HttpLlmCompilerDriver(config.llm);
  }
  return new HeuristicCompilerDriver();
}

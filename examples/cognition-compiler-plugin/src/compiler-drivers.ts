import { buildUnifiedDiff, type ScannedBusinessSkillContent } from './business-repos.js';
import {
  ENV_VAR_NAME_RE,
  isPlainRecord,
  neutralizeMarkdownLinks,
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
const MAX_BULLETS_PER_PAGE = 20;
const MAX_CORRECTIONS_PER_PAGE = 10;
const DEFAULT_LLM_TIMEOUT_MS = 60_000;
const DEFAULT_LLM_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const HASH_FALLBACK_SLUG_RE = /^(?:topic|pref|item|entity|dec|pat|src|u)-[0-9a-f]{8,}$/i;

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
  wikiUpdatesTruncated: boolean;
}

function validateCompilerOutputWithMeta(raw: unknown): ValidatedCompilerOutputMeta {
  if (!isPlainRecord(raw)) {
    throw new SecurityError('invalid_compiler_output', 'Compiler driver must return a JSON object', 500);
  }
  const rawWikiUpdates = Array.isArray(raw.wikiUpdates) ? raw.wikiUpdates : [];
  const wikiUpdatesTruncated = rawWikiUpdates.length > MAX_WIKI_UPDATES;
  const wikiUpdates: CompilerWikiUpdate[] = [];
  for (const item of rawWikiUpdates.slice(0, MAX_WIKI_UPDATES)) {
    if (!isPlainRecord(item)) continue;
    const type = typeof item.type === 'string' && VALID_PAGE_TYPES.has(item.type)
      ? (item.type as WikiPageType)
      : undefined;
    if (!type) continue;
    const expectedDir = WIKI_PAGE_DIRS[type];
    let relPath = typeof item.path === 'string' ? item.path.trim().replace(/\\/g, '/') : '';
    const title = sanitizeSingleLine(item.title, 160);
    if (!title) continue;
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
    if (!body) continue;
    const sources = Array.isArray(item.sources)
      ? item.sources.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 32)
      : [];
    const mode = item.mode === 'replace' || item.mode === 'create' ? item.mode : 'merge';
    wikiUpdates.push({ path: relPath, title, type, summary, body, sources, mode });
  }

  const skillProposals: CompilerSkillProposalDraft[] = [];
  if (Array.isArray(raw.skillProposals)) {
    for (const item of raw.skillProposals.slice(0, MAX_PROPOSALS)) {
      if (!isPlainRecord(item)) continue;
      const kind = typeof item.kind === 'string' && VALID_PROPOSAL_KINDS.has(item.kind)
        ? (item.kind as ProposalKind)
        : 'skill';
      const targetPath = sanitizeSingleLine(item.targetPath, 256).replace(/\\/g, '/');
      if (!targetPath || targetPath.includes('..') || targetPath.startsWith('/')) continue;
      const title = sanitizeSingleLine(item.title, 160);
      const rationale = sanitizeMultiline(item.rationale, 2000);
      if (!title || !rationale) continue;
      const beforeContent = typeof item.beforeContent === 'string' ? item.beforeContent : '';
      const afterContent = typeof item.afterContent === 'string' ? item.afterContent : '';
      const rawDiff = typeof item.diff === 'string' && item.diff.trim() ? item.diff : '';
      const diff = rawDiff && validateUnifiedDiffTarget(rawDiff, targetPath)
        ? rawDiff
        : buildUnifiedDiff(targetPath, beforeContent, afterContent);
      const evidenceIds = Array.isArray(item.evidenceIds)
        ? item.evidenceIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 16)
        : [];
      skillProposals.push({
        kind,
        ...(typeof item.repoName === 'string' && item.repoName.trim() ? { repoName: sanitizeSingleLine(item.repoName, 64) } : {}),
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
  if (Array.isArray(raw.openLoops)) {
    for (const item of raw.openLoops.slice(0, MAX_OPEN_LOOPS)) {
      if (!isPlainRecord(item)) continue;
      const kind = typeof item.kind === 'string' && VALID_LOOP_KINDS.has(item.kind)
        ? (item.kind as OpenLoopKind)
        : 'question';
      const title = sanitizeSingleLine(item.title, 180);
      if (!title) continue;
      const entities = Array.isArray(item.entities)
        ? item.entities.filter((e): e is string => typeof e === 'string' && e.trim().length > 0).slice(0, 12)
        : [];
      const evidenceRefs = Array.isArray(item.evidenceRefs)
        ? item.evidenceRefs.filter((e): e is string => typeof e === 'string' && e.trim().length > 0).slice(0, 16)
        : [];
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
    output: { wikiUpdates, skillProposals, openLoops, consumedInboxPaths, processedTraceKeys, summary },
    hasExplicitConsumedInbox,
    hasExplicitProcessedTraces,
    wikiUpdatesTruncated,
  };
}

export function validateCompilerOutput(raw: unknown): CompilerDriverOutput {
  return validateCompilerOutputWithMeta(raw).output;
}

function collectReferencedInputs(
  output: CompilerDriverOutput,
  traceIdToKey: ReadonlyMap<string, string>,
): { inboxPaths: Set<string>; traceKeys: Set<string> } {
  const inboxPaths = new Set<string>();
  const traceKeys = new Set<string>();
  const inspectRef = (ref: string) => {
    const trimmed = ref.trim();
    if (trimmed.startsWith('inbox:')) {
      inboxPaths.add(normalizeInboxPathEntry(trimmed.slice('inbox:'.length)));
    } else if (trimmed.startsWith('inbox/')) {
      inboxPaths.add(normalizeInboxPathEntry(trimmed));
    } else if (trimmed.startsWith('trace:')) {
      const id = trimmed.slice('trace:'.length);
      traceKeys.add(traceIdToKey.get(id) ?? id);
    } else if (traceIdToKey.has(trimmed)) {
      traceKeys.add(traceIdToKey.get(trimmed)!);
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
  const referenced = meta.wikiUpdatesTruncated
    ? collectReferencedInputs(meta.output, traceIdToKey)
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
    if (input.inboxNotes.length === 0 && input.newTraces.length === 0) {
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

    const batchInbox = input.inboxNotes.slice(0, MAX_INBOX_BATCH);
    const batchTraces = input.newTraces.slice(0, MAX_TRACE_BATCH);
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
      existingIndex: scrubText(input.existingIndex, scrubOpts).slice(0, 8192),
      relevantPages: input.relevantPages.slice(0, 30).map((p) => ({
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
      businessRepos: input.businessRepoSummaries.map((r) => ({
        name: scrubText(r.name, scrubOpts),
        skillsCount: r.skillsCount,
        bloatItems: r.bloatItems,
        coverage: r.coverage,
      })),
    };

    const systemPrompt = [
      'You are a single-writer Compiled Wiki compiler.',
      'Return ONLY a valid JSON object matching:',
      '{"wikiUpdates":[{"path":"entities/foo.md","title":"...","type":"entity|topic|decision|preference|pattern","summary":"...","body":"markdown","sources":["..."],"mode":"merge|create|replace"}],"skillProposals":[{"kind":"skill|role|business_skill|business_knowledge|wiki_policy","repoName?":"...","targetPath":"...","title":"...","rationale":"...","evidenceIds":["..."],"beforeContent":"","afterContent":"..."}],"openLoops":[{"kind":"commitment|question|contradiction|watch|opportunity","title":"...","entities":["..."],"hypothesis":"...","evidenceRefs":["..."]}],"consumedInboxPaths":["inbox/..."],"processedTraceKeys":["..."],"summary":"..."}',
      'Only include inbox paths and trace keys that you actually processed and incorporated.',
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
    const hasOutputs =
      meta.output.wikiUpdates.length > 0
      || meta.output.skillProposals.length > 0
      || meta.output.openLoops.length > 0;
    const ack = reconcileAcknowledgedInputs({
      meta,
      allowedInboxPaths,
      allowedTraceKeys,
      traceIdToKey,
      defaultWhenOmitted: hasOutputs,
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
const FACTUAL_SECTION_RE = /\b(history|background|changelog|incident|incidents|architecture|facts|reference|context|timeline|appendix|overview)\b|历史|背景|架构|故障|变更记录|参考|事实|附录|事件/i;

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

function trimLineWithEllipsis(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line;
  return `${line.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Produce a skeleton-preserving slimming draft for a bloated SKILL.md:
 * retains frontmatter, headings, and concise SOP steps while marking verbose/factual
 * sections for manual extraction into Compiled Wiki L2 pages.
 */
export function buildSkeletonSlimmedSkill(
  title: string,
  beforeContent: string,
  beforeBytes: number,
  beforeLineCount: number,
): string {
  const norm = beforeContent.replace(/\r\n?/g, '\n');
  if (!norm.trim()) {
    return [
      `# ${title}`,
      '',
      `<!-- Review note: original skill (${beforeBytes} B / ${beforeLineCount} L) could not be read for inline skeleton preservation. Move static facts into Compiled Wiki L2 pages and keep SOP steps concise (<= 180 lines / <= 6000 bytes). -->`,
      '',
    ].join('\n');
  }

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
  const headerComment = `<!-- Slimming suggestion: original ${beforeBytes} bytes / ${beforeLineCount} lines. Original headings and SOP skeleton are preserved below; extract verbose factual/historical blocks into Compiled Wiki L2 pages (target <= 180 lines / <= 6000 bytes). -->`;

  let insertedHeaderComment = false;
  let headingCount = 0;
  let sectionKeptItems = 0;
  let sectionFactual = false;
  let omittedLines = 0;
  let omittedBytes = 0;
  let inFence = false;
  let fenceLinesKept = 0;
  let totalBodyKept = 0;
  const maxBodyKept = 80;
  const byteBudget = Math.max(400, Math.min(4800, Math.floor(beforeBytes * 0.5)));

  const flushOmitted = () => {
    if (omittedLines > 0) {
      const hint = sectionFactual ? 'factual/historical' : 'verbose/excess';
      out.push(`<!-- TODO(review): inspect and move ~${omittedLines} ${hint} line(s) (~${omittedBytes} B) into Compiled Wiki L2 pages -->`);
      omittedLines = 0;
      omittedBytes = 0;
    }
  };

  for (const line of bodyLines) {
    const trimmed = line.trim();
    if (/^(?:```|~~~)/.test(trimmed)) {
      if (!inFence) {
        inFence = true;
        fenceLinesKept = 0;
        if (totalBodyKept < maxBodyKept && Buffer.byteLength(out.join('\n'), 'utf8') < byteBudget) {
          flushOmitted();
          out.push(line);
          totalBodyKept += 1;
        } else {
          omittedLines += 1;
          omittedBytes += Buffer.byteLength(line, 'utf8') + 1;
        }
      } else {
        inFence = false;
        if (fenceLinesKept > 0 || (out[out.length - 1] ?? '').trim().startsWith('```')) {
          out.push(line);
          totalBodyKept += 1;
        }
      }
      continue;
    }

    if (inFence) {
      if (fenceLinesKept < 4 && totalBodyKept < maxBodyKept && Buffer.byteLength(out.join('\n'), 'utf8') < byteBudget) {
        out.push(trimLineWithEllipsis(line, 120));
        fenceLinesKept += 1;
        totalBodyKept += 1;
      } else {
        if (fenceLinesKept === 4) {
          out.push('# ... (code block omitted; trim or move reference snippet to Wiki)');
          fenceLinesKept += 1;
        }
        omittedLines += 1;
        omittedBytes += Buffer.byteLength(line, 'utf8') + 1;
      }
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      flushOmitted();
      sectionKeptItems = 0;
      sectionFactual = FACTUAL_SECTION_RE.test(headingMatch[2]!);
      if (headingCount < 24 && Buffer.byteLength(out.join('\n'), 'utf8') < byteBudget) {
        out.push(trimLineWithEllipsis(line, 140));
        headingCount += 1;
        totalBodyKept += 1;
        if (!insertedHeaderComment && headingMatch[1] === '#') {
          out.push('', headerComment);
          insertedHeaderComment = true;
        }
      } else {
        omittedLines += 1;
        omittedBytes += Buffer.byteLength(line, 'utf8') + 1;
      }
      continue;
    }

    if (!trimmed) {
      if (out.length > 0 && out[out.length - 1] !== '' && omittedLines === 0) {
        out.push('');
      }
      continue;
    }

    const isStepOrBullet = /^\s*(?:\d+[.)]|[-*+])\s+/.test(line);
    const maxItems = sectionFactual ? 1 : 4;
    const withinBudget =
      totalBodyKept < maxBodyKept
      && Buffer.byteLength(out.join('\n'), 'utf8') + Math.min(line.length, 140) < byteBudget;

    if (isStepOrBullet && sectionKeptItems < maxItems && withinBudget) {
      out.push(trimLineWithEllipsis(line, 140));
      sectionKeptItems += 1;
      totalBodyKept += 1;
    } else if (!isStepOrBullet && sectionKeptItems === 0 && !sectionFactual && line.length <= 160 && withinBudget) {
      out.push(line);
      sectionKeptItems += 1;
      totalBodyKept += 1;
    } else {
      omittedLines += 1;
      omittedBytes += Buffer.byteLength(line, 'utf8') + 1;
    }
  }
  flushOmitted();

  if (!insertedHeaderComment) {
    const insertIdx = frontmatter.length;
    out.splice(insertIdx, 0, headerComment, '');
  }

  let result = `${out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
  if (Buffer.byteLength(result, 'utf8') >= beforeBytes) {
    const headingsOnly = bodyLines
      .filter((l) => /^#{1,6}\s+/.test(l.trim()))
      .slice(0, 12)
      .map((l) => trimLineWithEllipsis(l, 100));
    if (headingsOnly.length === 0) headingsOnly.push(`# ${title}`);
    result = `${[
      ...frontmatter,
      ...headingsOnly,
      '',
      `<!-- TODO(review): original ${beforeBytes} B / ${beforeLineCount} L; extract factual content to Wiki and retain concise SOP steps -->`,
    ].join('\n').trimEnd()}\n`;
  }
  return result;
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
    if (input.inboxNotes.length === 0 && input.newTraces.length === 0) {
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

    const buildBucketPath = (type: WikiPageType, slugBase: string): string =>
      `${WIKI_PAGE_DIRS[type]}/${toSlug(slugBase, 40, slugPrefixForPageType(type))}.md`;

    const upsertBucket = (
      type: WikiPageType,
      slugBase: string,
      title: string,
      summary: string,
    ) => {
      const relPath = buildBucketPath(type, slugBase);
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

    const batchInbox = input.inboxNotes.slice(0, MAX_INBOX_BATCH);
    const batchTraces = input.newTraces.slice(0, MAX_TRACE_BATCH);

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
        const entityPath = `entities/${toSlug(entity, 40, 'item-')}.md`;
        if (existingByPath.has(entityPath) || extractEntitiesFromText(entity).length > 0) {
          pageType = 'entity';
        }
      }

      const relPath = buildBucketPath(pageType, entity);
      const existingBucket = updatesByPath.get(relPath);
      if (bodyLines.length > 0 && !existingBucket && updatesByPath.size >= MAX_WIKI_UPDATES) {
        continue;
      }

      const isCorrection = note.kind === 'corrected';
      const existingList = isCorrection ? (existingBucket?.corrections ?? []) : (existingBucket?.bullets ?? []);
      const uniqueIncoming = [...new Set(bodyLines)].filter((l) => !existingList.includes(l));
      const cap = isCorrection ? MAX_CORRECTIONS_PER_PAGE : MAX_BULLETS_PER_PAGE;
      if (existingBucket && existingList.length > 0 && existingList.length + uniqueIncoming.length > cap) {
        continue;
      }

      const loopsNeeded = (note.confidence === 'low' ? 1 : 0) + (isCorrection ? 1 : 0);
      if (loopsNeeded > 0 && openLoops.length + loopsNeeded > MAX_OPEN_LOOPS) {
        continue;
      }

      if (bodyLines.length > 0) {
        const bucket = upsertBucket(
          pageType,
          entity,
          pageType === 'entity' ? entity : noteTitle,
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
          entities: [toSlug(entity, 40, 'item-')],
          hypothesis: bodyLines[0] || noteTitle,
          evidenceRefs: [`inbox:${note.filename}`],
        });
      }
      if (isCorrection) {
        openLoops.push({
          kind: 'contradiction',
          title: cleanLine(`已收到人工纠正，需确认上下游页一致：${noteTitle}`, 160),
          entities: [toSlug(entity, 40, 'item-')],
          hypothesis: bodyLines[0] || 'Human correction received via inbox',
          evidenceRefs: [`inbox:${note.filename}`],
        });
      }

      consumedInboxPaths.push(getInboxNoteRelPath(note));
    }

    // 2. Process bounded incremental traces, tracking only traces fully accepted into this pass.
    const allowedRepoSet = new Set(
      input.wiki.template === 'team' ? (input.wiki.allowedBusinessRepos ?? []) : [],
    );
    const eligibleBusinessRepos = input.businessRepoSummaries.filter((r) => allowedRepoSet.has(r.name));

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
          relPath: buildBucketPath('entity', entity),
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
          relPath: buildBucketPath('decision', traceTitle),
        });
      } else if (PREFERENCE_RE.test(combined)) {
        plannedWrites.push({
          type: 'preference',
          slugBase: traceTitle,
          title: traceTitle,
          summary: primaryFinding,
          bullets: [primaryFinding],
          relPath: buildBucketPath('preference', traceTitle),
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
            relPath: buildBucketPath('pattern', slugSeed),
          });
        }
      } else if (entities.length === 0) {
        plannedWrites.push({
          type: 'topic',
          slugBase: traceTitle,
          title: traceTitle,
          summary: primaryFinding,
          bullets: [primaryFinding],
          relPath: buildBucketPath('topic', traceTitle),
        });
      }

      const newPaths = new Set<string>();
      for (const pw of plannedWrites) {
        if (!updatesByPath.has(pw.relPath)) newPaths.add(pw.relPath);
      }
      if (updatesByPath.size + newPaths.size > MAX_WIKI_UPDATES) {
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
        continue;
      }

      const isContradiction = CONTRADICTION_RE.test(combined);
      const isWatch = !isContradiction && (trace.status === 'failed' || trace.turnCount >= 6 || trace.metrics.errorCount >= 3);
      if ((isContradiction || isWatch) && openLoops.length >= MAX_OPEN_LOOPS) {
        continue;
      }

      for (const pw of plannedWrites) {
        const bucket = upsertBucket(pw.type, pw.slugBase, pw.title, pw.summary);
        bucket.sources.add(sourceRef);
        for (const bullet of pw.bullets) {
          if (!bucket.bullets.includes(bullet) && bucket.bullets.length < MAX_BULLETS_PER_PAGE) {
            bucket.bullets.push(bullet);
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

      // Track uncovered traces for skill gap detection, separating shared business track from local/personal track.
      if (trace.loadedSkills.length === 0 && (info.finding || trace.metrics.errorCount >= 2 || trace.turnCount >= 4)) {
        const hasExplicitEntity = Boolean(entities[0]);
        const slugSeed = entities[0] ?? toSlug(traceTitle, 28, 'topic-');
        const businessEligible =
          input.wiki.template === 'team'
          && trace.mode === 'oncall'
          && trace.scope !== 'p2p'
          && hasExplicitEntity
          && eligibleBusinessRepos.length > 0;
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
    for (const group of uncoveredByTopic.values()) {
      if (skillProposals.length >= MAX_PROPOSALS) break;
      const hasRepeated = group.traces.length >= 2;
      const hasHeavyRework = group.traces.some((t) => t.metrics.errorCount >= 2 || t.turnCount >= 6);
      if (!hasRepeated && !hasHeavyRework) continue;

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

    // 4. Generate skeleton-preserving slimming proposals ONLY for explicitly bound team business repos.
    const skillContentByKey = new Map<string, ScannedBusinessSkillContent>();
    for (const sc of input.businessSkillContents ?? []) {
      if (allowedRepoSet.has(sc.repoName)) {
        skillContentByKey.set(`${sc.repoName}:${sc.path}`, sc);
      }
    }
    for (const repo of eligibleBusinessRepos) {
      for (const item of repo.items) {
        if (skillProposals.length >= MAX_PROPOSALS) break;
        if (item.status !== 'bloated') continue;
        const existingSkill = skillContentByKey.get(`${repo.name}:${item.path}`);
        const realBeforeContent = existingSkill?.content ?? '';
        const realBeforeBytes = existingSkill?.bytes ?? item.bytes;
        const slimmedContent = buildSkeletonSlimmedSkill(item.title, realBeforeContent, realBeforeBytes, item.lines);
        const diffBefore = realBeforeContent
          || `# ${item.title}\n(Existing bloated skill file: ${realBeforeBytes} bytes, ${item.lines} lines)\n`;
        skillProposals.push({
          kind: 'business_skill',
          repoName: repo.name,
          targetPath: item.path,
          title: `Slim bloated skill ${item.title} (${realBeforeBytes}B / ${item.lines}L)`,
          rationale: `Skill exceeds bloat threshold (${realBeforeBytes} bytes, ${item.lines} lines). Extract factual knowledge to Compiled Wiki while keeping headings and SOP skeleton intact.`,
          evidenceIds: [`repo:${repo.name}:${item.path}`],
          beforeContent: realBeforeContent,
          beforeBytes: realBeforeBytes,
          afterContent: slimmedContent,
          diff: buildUnifiedDiff(item.path, diffBefore, slimmedContent),
        });
      }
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

    return {
      wikiUpdates,
      skillProposals,
      openLoops,
      consumedInboxPaths,
      processedTraceKeys,
      summary: `Heuristic compile produced ${wikiUpdates.length} wiki update(s), ${skillProposals.length} proposal(s), ${openLoops.length} open loop(s) from ${consumedInboxPaths.length} inbox note(s) and ${processedTraceKeys.length} trace(s).`,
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
    if (this.handler) {
      const raw = await this.handler(input);
      const meta = validateCompilerOutputWithMeta(raw);
      const allowedInboxPaths = new Set(input.inboxNotes.map(getInboxNoteRelPath));
      const traceIdToKey = new Map<string, string>();
      const allowedTraceKeys = new Set<string>();
      for (const t of input.newTraces) {
        const key = getTraceCursorKey(t, input.traceKeysById);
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

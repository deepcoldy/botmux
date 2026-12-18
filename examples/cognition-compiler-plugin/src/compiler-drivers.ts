import { buildUnifiedDiff, type ScannedBusinessSkillContent } from './business-repos.js';
import {
  ENV_VAR_NAME_RE,
  isPlainRecord,
  neutralizeMarkdownLinks,
  safeJsonParse,
  sanitizeMultiline,
  sanitizeSingleLine,
  scrubText,
  SecurityError,
  toSlug,
} from './security.js';
import { deriveTraceTitle } from './traces.js';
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

const VALID_PAGE_TYPES = new Set<string>(WIKI_PAGE_TYPES);
const VALID_LOOP_KINDS = new Set<string>(OPEN_LOOP_KINDS);
const VALID_PROPOSAL_KINDS = new Set<string>([
  'skill',
  'role',
  'business_skill',
  'business_knowledge',
  'wiki_policy',
]);
const MAX_WIKI_UPDATES = 25;
const MAX_PROPOSALS = 10;
const MAX_OPEN_LOOPS = 15;

export function validateCompilerOutput(raw: unknown): CompilerDriverOutput {
  if (!isPlainRecord(raw)) {
    throw new SecurityError('invalid_compiler_output', 'Compiler driver must return a JSON object', 500);
  }
  const wikiUpdates: CompilerWikiUpdate[] = [];
  if (Array.isArray(raw.wikiUpdates)) {
    for (const item of raw.wikiUpdates.slice(0, MAX_WIKI_UPDATES)) {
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
        relPath = `${expectedDir}/${toSlug(title)}.md`;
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
      const diff = typeof item.diff === 'string' && item.diff.trim()
        ? item.diff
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

  const summary = sanitizeSingleLine(raw.summary, 300)
    || `Compiled ${wikiUpdates.length} wiki updates, ${skillProposals.length} proposals, ${openLoops.length} open loops.`;

  return { wikiUpdates, skillProposals, openLoops, summary };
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

export class HttpLlmCompilerDriver implements CompilerDriver {
  readonly name = 'http-llm';
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKeyEnv: string;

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
  }

  async compile(input: CompilerDriverInput): Promise<CompilerDriverOutput> {
    if (input.inboxNotes.length === 0 && input.newTraces.length === 0) {
      return { wikiUpdates: [], skillProposals: [], openLoops: [], summary: 'No new inputs to compile.' };
    }
    const apiKey = process.env[this.apiKeyEnv]?.trim();
    if (!apiKey) {
      throw new SecurityError(
        'missing_llm_api_key',
        `Environment variable ${this.apiKeyEnv} is not set`,
        500,
      );
    }

    const scrubOpts = { salt: input.salt, redactImIds: input.wiki.strictPrivacy, stripHostPaths: true };
    const payload = {
      wiki: { id: input.wiki.id, template: input.wiki.template, strictPrivacy: input.wiki.strictPrivacy },
      existingIndex: input.existingIndex.slice(0, 8192),
      relevantPages: input.relevantPages.slice(0, 30).map((p) => ({
        path: p.path,
        type: p.type,
        title: p.title,
        summary: p.summary,
      })),
      inboxNotes: input.inboxNotes.slice(0, 40).map((n) => ({
        filename: n.filename,
        source: n.source,
        entity: n.entity,
        kind: n.kind,
        title: n.title,
        confidence: n.confidence,
        content: scrubText(n.content, scrubOpts).slice(0, 2000),
      })),
      newTraces: input.newTraces.slice(0, 30).map((t) => ({
        traceId: t.traceId,
        mode: t.mode,
        status: t.status,
        turnCount: t.turnCount,
        loadedSkills: t.loadedSkills,
        metrics: t.metrics,
        summary: t.summary,
        title: deriveTraceTitle(t),
      })),
      businessRepos: input.businessRepoSummaries.map((r) => ({
        name: r.name,
        skillsCount: r.skillsCount,
        bloatItems: r.bloatItems,
        coverage: r.coverage,
      })),
    };

    const systemPrompt = [
      'You are a single-writer Compiled Wiki compiler.',
      'Return ONLY a valid JSON object matching:',
      '{"wikiUpdates":[{"path":"entities/foo.md","title":"...","type":"entity|topic|decision|preference|pattern","summary":"...","body":"markdown","sources":["..."],"mode":"merge|create|replace"}],"skillProposals":[{"kind":"skill|role|business_skill|business_knowledge|wiki_policy","repoName?":"...","targetPath":"...","title":"...","rationale":"...","evidenceIds":["..."],"beforeContent":"","afterContent":"..."}],"openLoops":[{"kind":"commitment|question|contradiction|watch|opportunity","title":"...","entities":["..."],"hypothesis":"...","evidenceRefs":["..."]}],"summary":"..."}',
      'Never include secrets, tokens, host paths, or raw platform IDs.',
      'Never emit broken relative markdown links.',
    ].join('\n');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000);
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/chat/completions`, {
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
    } catch (err) {
      const msg = err instanceof Error && err.name === 'AbortError'
        ? 'LLM compiler request timed out (60s)'
        : 'LLM compiler network request failed';
      throw new SecurityError('llm_request_failed', msg, 502);
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new SecurityError('llm_http_error', `LLM compiler returned HTTP ${response.status}`, 502);
    }

    const rawBody = await response.text();
    const envelope = safeJsonParse<unknown>(rawBody);
    if (!isPlainRecord(envelope) || !Array.isArray(envelope.choices) || envelope.choices.length === 0) {
      throw new SecurityError('llm_invalid_response', 'LLM response missing choices', 502);
    }
    const first = envelope.choices[0];
    if (!isPlainRecord(first) || !isPlainRecord(first.message) || typeof first.message.content !== 'string') {
      throw new SecurityError('llm_invalid_response', 'LLM response missing message content', 502);
    }
    const parsedContent = safeJsonParse<unknown>(first.message.content);
    return validateCompilerOutput(parsedContent);
  }
}

const SERVICE_ENTITY_RE = /\b([a-z][a-z0-9-]{1,36}-(?:service|api|worker|gateway|db|redis|mq|server|proxy|scheduler|auth|billing|payment|order|search|cache|queue|daemon|agent|plugin))\b/gi;
const DECISION_RE = /\b(decided|decision|migrate[ds]? to|switch(?:ed)? to|adopt(?:ed)?|standardize)\b|决定|采用|迁移到|切换为|拍板/i;
const PREFERENCE_RE = /\b(prefer|preference|convention|always use|avoid using|do not)\b|偏好|约定|不要使用|默认使用/i;
const CONTRADICTION_RE = /\b(conflict|contradict|inconsistent|rollback|reverted|disagree)\b|冲突|不一致|矛盾|回滚|推翻/i;
const PATTERN_RE = /\b(root cause|timeout|oom|deadlock|retry|backoff|circuit breaker|rate limit|leak|cache miss|workaround|runbook)\b|根因|超时|死锁|重试|限流|泄漏|排查|绕过/i;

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

export class HeuristicCompilerDriver implements CompilerDriver {
  readonly name = 'heuristic';

  async compile(input: CompilerDriverInput): Promise<CompilerDriverOutput> {
    if (input.inboxNotes.length === 0 && input.newTraces.length === 0) {
      return {
        wikiUpdates: [],
        skillProposals: [],
        openLoops: [],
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
    const existingByPath = new Map(input.relevantPages.map((p) => [p.path, p]));

    const upsertBucket = (
      type: WikiPageType,
      slugBase: string,
      title: string,
      summary: string,
    ) => {
      const dir = WIKI_PAGE_DIRS[type];
      const slug = toSlug(slugBase, 40);
      const relPath = `${dir}/${slug}.md`;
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

    // 1. Ingest inbox notes.
    for (const note of input.inboxNotes) {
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
        const entityPath = `entities/${toSlug(entity, 40)}.md`;
        if (existingByPath.has(entityPath) || extractEntitiesFromText(entity).length > 0) {
          pageType = 'entity';
        }
      }

      const bucket = upsertBucket(
        pageType,
        entity,
        pageType === 'entity' ? entity : noteTitle,
        bodyLines[0] || noteTitle,
      );
      bucket.sources.add(`inbox:${note.filename}`);
      for (const line of bodyLines) {
        if (note.kind === 'corrected') {
          if (!bucket.corrections.includes(line)) bucket.corrections.push(line);
        } else if (!bucket.bullets.includes(line)) {
          bucket.bullets.push(line);
        }
      }

      if (note.confidence === 'low' && openLoops.length < MAX_OPEN_LOOPS) {
        openLoops.push({
          kind: 'question',
          title: cleanLine(`待核实低置信度记录：${noteTitle}`, 160),
          entities: [toSlug(entity, 40)],
          hypothesis: bodyLines[0] || noteTitle,
          evidenceRefs: [`inbox:${note.filename}`],
        });
      }
      if (note.kind === 'corrected' && openLoops.length < MAX_OPEN_LOOPS) {
        openLoops.push({
          kind: 'contradiction',
          title: cleanLine(`已收到人工纠正，需确认上下游页一致：${noteTitle}`, 160),
          entities: [toSlug(entity, 40)],
          hypothesis: bodyLines[0] || 'Human correction received via inbox',
          evidenceRefs: [`inbox:${note.filename}`],
        });
      }
    }

    // 2. Process incremental traces.
    const uncoveredByTopic = new Map<string, { label: string; traces: ExportedTraceRecord[]; findings: string[] }>();

    for (const trace of input.newTraces) {
      const info = extractTraceText(trace);
      const combined = [info.signal, info.problem, info.finding, info.notes, info.originText, ...info.errorSnippets]
        .filter(Boolean)
        .join('\n');
      if (!combined.trim()) continue;

      const entities = extractEntitiesFromText(combined);
      const traceTitle = cleanLine(deriveTraceTitle(trace), 120);
      const primaryFinding = cleanLine(info.finding || info.problem || info.signal || traceTitle, 260);
      const sourceRef = `trace:${trace.traceId}`;

      // Entity updates when services are referenced.
      for (const entity of entities.slice(0, 2)) {
        const bucket = upsertBucket(
          'entity',
          entity,
          entity,
          `Operational findings and notes for ${entity}.`,
        );
        bucket.sources.add(sourceRef);
        const bullet = `[${trace.mode}] ${traceTitle} — ${primaryFinding}`;
        if (!bucket.bullets.includes(bullet)) bucket.bullets.push(bullet);
      }

      // Pattern / Decision / Preference classification.
      if (DECISION_RE.test(combined)) {
        const bucket = upsertBucket('decision', traceTitle, traceTitle, primaryFinding);
        bucket.sources.add(sourceRef);
        bucket.bullets.push(`Context: ${cleanLine(info.signal || info.originText || traceTitle, 220)}`);
        bucket.bullets.push(`Outcome: ${primaryFinding}`);
      } else if (PREFERENCE_RE.test(combined)) {
        const bucket = upsertBucket('preference', traceTitle, traceTitle, primaryFinding);
        bucket.sources.add(sourceRef);
        bucket.bullets.push(primaryFinding);
      } else if (info.finding || info.problem || PATTERN_RE.test(combined)) {
        const slugSeed = entities[0] ? `${entities[0]}-troubleshooting` : traceTitle;
        const pageTitle = entities[0] ? `${entities[0]} Troubleshooting Pattern` : traceTitle;
        const bucket = upsertBucket('pattern', slugSeed, pageTitle, primaryFinding);
        bucket.sources.add(sourceRef);
        if (info.signal) bucket.bullets.push(`Signal: ${cleanLine(info.signal, 220)}`);
        if (info.finding || info.problem) bucket.bullets.push(`Finding: ${cleanLine(info.finding || info.problem, 240)}`);
        if (info.errorSnippets.length > 0) {
          bucket.bullets.push(`Observed error: ${cleanLine(info.errorSnippets[0]!, 180)}`);
        }
      } else if (entities.length === 0) {
        const bucket = upsertBucket('topic', traceTitle, traceTitle, primaryFinding);
        bucket.sources.add(sourceRef);
        bucket.bullets.push(primaryFinding);
      }

      // OpenLoop detection.
      if (CONTRADICTION_RE.test(combined) && openLoops.length < MAX_OPEN_LOOPS) {
        openLoops.push({
          kind: 'contradiction',
          title: cleanLine(`检测到冲突/回滚信号：${traceTitle}`, 160),
          entities,
          hypothesis: primaryFinding,
          evidenceRefs: [sourceRef],
        });
      } else if (
        (trace.status === 'failed' || trace.turnCount >= 6 || trace.metrics.errorCount >= 3)
        && openLoops.length < MAX_OPEN_LOOPS
      ) {
        openLoops.push({
          kind: 'watch',
          title: cleanLine(`高返工/异常会话：${traceTitle}`, 160),
          entities,
          hypothesis: `turns=${trace.turnCount}, errors=${trace.metrics.errorCount}, status=${trace.status}`,
          evidenceRefs: [sourceRef],
        });
      }

      // Track uncovered traces for skill gap detection.
      if (trace.loadedSkills.length === 0 && (info.finding || trace.metrics.errorCount >= 2 || trace.turnCount >= 4)) {
        const key = entities[0] ?? toSlug(traceTitle, 28);
        const entry = uncoveredByTopic.get(key) ?? { label: entities[0] ?? key, traces: [], findings: [] };
        entry.traces.push(trace);
        entry.findings.push(primaryFinding);
        uncoveredByTopic.set(key, entry);
      }
    }

    // 3. Generate missing skill proposals from repeated/high-rework uncovered traces.
    for (const [key, group] of uncoveredByTopic.entries()) {
      if (skillProposals.length >= MAX_PROPOSALS) break;
      const hasRepeated = group.traces.length >= 2;
      const hasHeavyRework = group.traces.some((t) => t.metrics.errorCount >= 2 || t.turnCount >= 6);
      if (!hasRepeated && !hasHeavyRework) continue;

      const skillSlug = toSlug(key, 32);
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

      skillProposals.push({
        kind: input.businessRepoSummaries.length > 0 ? 'business_skill' : 'skill',
        ...(input.businessRepoSummaries[0] ? { repoName: input.businessRepoSummaries[0].name } : {}),
        targetPath,
        title: `Add ${skillSlug} skill for uncovered traces`,
        rationale: `${group.traces.length} uncovered trace(s) hit ${group.label} without a loaded skill.`,
        evidenceIds: group.traces.slice(0, 6).map((t) => t.traceId),
        beforeContent: '',
        afterContent,
        diff: buildUnifiedDiff(targetPath, '', afterContent),
      });
    }

    // 4. Generate slimming proposals for bloated business skills.
    const skillContentByKey = new Map<string, ScannedBusinessSkillContent>();
    for (const sc of input.businessSkillContents ?? []) {
      skillContentByKey.set(`${sc.repoName}:${sc.path}`, sc);
    }
    for (const repo of input.businessRepoSummaries) {
      for (const item of repo.items) {
        if (skillProposals.length >= MAX_PROPOSALS) break;
        if (item.status !== 'bloated') continue;
        const existingSkill = skillContentByKey.get(`${repo.name}:${item.path}`);
        const realBeforeContent = existingSkill?.content ?? '';
        const realBeforeBytes = existingSkill?.bytes ?? item.bytes;
        const placeholderNote = [
          '<!-- Review note: split factual domain knowledge into Compiled Wiki L2 pages -->',
          `<!-- Current size: ${realBeforeBytes} bytes, ${item.lines} lines -->`,
          '',
          `# ${item.title} (Slimmed Outline)`,
          '',
          '- Keep procedural SOP steps concise (<= 180 lines / <= 6000 bytes).',
          '- Move static architecture facts and historical incidents into Compiled Wiki.',
          '',
        ].join('\n');
        const diffBefore = realBeforeContent
          || `# ${item.title}\n(Existing bloated skill file: ${realBeforeBytes} bytes, ${item.lines} lines)\n`;
        skillProposals.push({
          kind: 'business_skill',
          repoName: repo.name,
          targetPath: item.path,
          title: `Slim bloated skill ${item.title} (${realBeforeBytes}B / ${item.lines}L)`,
          rationale: `Skill exceeds bloat threshold (${realBeforeBytes} bytes, ${item.lines} lines). Extract factual knowledge to Compiled Wiki.`,
          evidenceIds: [`repo:${repo.name}:${item.path}`],
          beforeContent: realBeforeContent,
          beforeBytes: realBeforeBytes,
          afterContent: placeholderNote,
          diff: buildUnifiedDiff(item.path, diffBefore, placeholderNote),
        });
      }
    }

    const wikiUpdates: CompilerWikiUpdate[] = [];
    for (const bucket of [...updatesByPath.values()].slice(0, MAX_WIKI_UPDATES)) {
      const sections: string[] = [];
      if (bucket.bullets.length > 0) {
        sections.push('## Notes & Findings', '', ...bucket.bullets.slice(0, 20).map((b) => `- ${b}`));
      }
      if (bucket.corrections.length > 0) {
        if (sections.length > 0) sections.push('');
        sections.push('## Corrections & Updates', '', ...bucket.corrections.slice(0, 10).map((c) => `- ${c}`));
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
      summary: `Heuristic compile produced ${wikiUpdates.length} wiki update(s), ${skillProposals.length} proposal(s), ${openLoops.length} open loop(s) from ${input.inboxNotes.length} inbox note(s) and ${input.newTraces.length} trace(s).`,
    };
  }
}

export class MockCompilerDriver implements CompilerDriver {
  readonly name = 'mock';
  private readonly handler?: (input: CompilerDriverInput) => CompilerDriverOutput | Promise<CompilerDriverOutput>;

  constructor(handler?: (input: CompilerDriverInput) => CompilerDriverOutput | Promise<CompilerDriverOutput>) {
    this.handler = handler;
  }

  async compile(input: CompilerDriverInput): Promise<CompilerDriverOutput> {
    if (this.handler) {
      return validateCompilerOutput(await this.handler(input));
    }
    if (input.inboxNotes.length === 0 && input.newTraces.length === 0) {
      return { wikiUpdates: [], skillProposals: [], openLoops: [], summary: 'Mock noop.' };
    }
    return {
      wikiUpdates: [
        {
          path: 'topics/mock-compiled.md',
          title: 'Mock Compiled Note',
          type: 'topic',
          summary: 'Deterministic output produced by mock compiler driver.',
          body: `## Summary\n\n- Processed ${input.inboxNotes.length} inbox note(s) and ${input.newTraces.length} trace(s).`,
          sources: ['mock-driver'],
          mode: 'merge',
        },
      ],
      skillProposals: [],
      openLoops: [],
      summary: 'Mock compile completed.',
    };
  }
}

export function createCompilerDriver(
  config: CompilerConfig,
  customMock?: (input: CompilerDriverInput) => CompilerDriverOutput | Promise<CompilerDriverOutput>,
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

import { isUserRejectionText, normalizeToolName, phaseForTool } from './classify.js';
import { intentForToolInput, resultForToolOutput } from './intent.js';
import { readCompleteJsonlObjects } from './jsonl.js';
import { safePromptPreview } from './prompt.js';
import { safeCommandPreview, safeOutputPreview, safeTextPreview } from './safe-detail.js';
import type { AgentSay, InsightParseResult, InsightReaderOptions, RawInsightSpan, TurnContextPoint } from './types.js';

// Per-turn agent narration cap (matches Claude / Codex readers; scrubbed + truncated).
const AGENT_SAY_MAX = 1500;

const USER_INTERRUPT_RE = /^\[Request interrupted by user(?: for tool use)?\]$/;
const LOCAL_COMMAND_PREFIXES = [
  '<command-name>',
  '<command-message>',
  '<command-args>',
  '<local-command-caveat>',
  '<local-command-stdout>',
  '<local-command-stderr>',
  // Aligned with the shared Claude synthetic-prefix list (also used by the Qoder
  // usage parser): background-task notifications are transport noise, not turns.
  '<task-notification>',
];

function tsMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.round(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? Math.round(ms) : undefined;
  }
  return undefined;
}

function blocks(entry: any): any[] {
  const content = entry?.message?.content;
  return Array.isArray(content) ? content : [];
}

function isToolResultBlock(block: any): boolean {
  return block?.type === 'tool_result' && typeof block.tool_use_id === 'string' && block.tool_use_id.length > 0;
}

function extractTextFromContent(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = content
      .filter((b: any) => b?.type !== 'tool_result')
      .map((b: any) => (typeof b === 'string' ? b : b?.type === 'text' && typeof b.text === 'string' ? b.text : ''))
      .filter((s: string) => s.trim().length > 0);
    return parts.length ? parts.join('\n') : undefined;
  }
  return undefined;
}

function isSyntheticLocalUserPrompt(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (USER_INTERRUPT_RE.test(trimmed)) return true;
  return LOCAL_COMMAND_PREFIXES.some(prefix => trimmed.startsWith(prefix));
}

function promptText(entry: any): string | undefined {
  const role = entry?.message?.role ?? entry?.type;
  if (role !== 'user') return undefined;
  if (entry?.isMeta === true || entry?.isCompactSummary === true) return undefined;
  if (typeof entry?.interruptedMessageId === 'string' && entry.interruptedMessageId.length > 0) return undefined;
  const text = extractTextFromContent(entry?.message?.content);
  if (!text || isSyntheticLocalUserPrompt(text)) return undefined;
  return text;
}

function compact(value: unknown, max = 160): string | undefined {
  if (value === undefined || value === null) return undefined;
  let text: string;
  if (typeof value === 'string') text = value;
  else {
    try { text = JSON.stringify(value); }
    catch { text = String(value); }
  }
  text = text.replace(/\s+/g, ' ').trim();
  return text ? (text.length > max ? `${text.slice(0, max - 1)}…` : text) : undefined;
}

function inputObject(input: unknown): Record<string, unknown> | undefined {
  if (input && typeof input === 'object' && !Array.isArray(input)) return input as Record<string, unknown>;
  if (typeof input !== 'string') return undefined;
  try {
    const parsed = JSON.parse(input);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function normalizeQoderToolName(value: unknown): string {
  const normalized = normalizeToolName(value);
  const lower = normalized.toLowerCase();
  // Qoder's native edit tool is `edit_file` (also seen on the ACP surface with
  // `old_str`/`new_str`); `str_replace` / `str_replace_editor` are the legacy
  // editor-style names. Canonicalize all of them to the shared Edit label.
  if (lower === 'str_replace' || lower === 'str_replace_editor' || lower === 'edit_file') return 'Edit';
  return normalized;
}

function filePathsFromPatch(patch: string | undefined): string[] {
  if (!patch) return [];
  const paths: string[] = [];
  const re = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(patch))) {
    const p = (m[1] ?? '').trim();
    if (p) paths.push(p);
  }
  return paths;
}

function patchTextFromInput(input: unknown): string | undefined {
  const obj = inputObject(input);
  for (const key of ['patch', 'diff', 'content']) {
    if (typeof obj?.[key] === 'string') return obj[key] as string;
  }
  return typeof input === 'string' && input.includes('*** Begin Patch') ? input : undefined;
}

function filePathsFromInput(input: unknown): string[] | undefined {
  const obj = inputObject(input);
  const patch = patchTextFromInput(input);
  const paths = [
    obj?.file_path,
    obj?.path,
    obj?.filePath,
    obj?.target_file,
    ...filePathsFromPatch(patch),
  ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  return paths.length ? [...new Set(paths)] : undefined;
}

function countLines(value: string): number {
  if (!value) return 0;
  // A single trailing line terminator ends the last line; it must not create an
  // extra empty segment ("x\n" is one line). Remove only that final terminator,
  // so internal blank lines ("a\n\nb" -> 3) still count.
  const withoutFinalTerminator = value.replace(/(?:\r\n|\r|\n)$/, '');
  return withoutFinalTerminator.split(/\r\n|\r|\n/).length;
}

function assistantMessageAliases(entry: any): string[] {
  const msg = entry?.message;
  const messageId = typeof msg?.id === 'string' && msg.id.trim() ? `mid:${msg.id.trim()}` : '';
  const usage = msg?.usage;
  const rawReqId = usage?.request_id ?? entry?.requestId ?? entry?.request_id;
  const requestId = typeof rawReqId === 'string' && rawReqId.trim() ? `rid:${rawReqId.trim()}` : '';
  return [messageId, requestId].filter(Boolean);
}

function editLineCountsFromInput(input: unknown): { added: number; removed: number } | undefined {
  const obj = inputObject(input);
  if (!obj) return undefined;
  if (Array.isArray(obj.edits)) {
    let added = 0;
    let removed = 0;
    for (const edit of obj.edits) {
      const sub = editLineCountsFromInput(edit);
      if (sub) {
        added += sub.added;
        removed += sub.removed;
      }
    }
    return added > 0 || removed > 0 ? { added, removed } : undefined;
  }
  // `old_str`/`new_str` are Qoder's native edit_file parameter names (see the
  // Qoder runner fixtures); the rest cover Claude-style and editor variants.
  const oldValue = ['old_string', 'old_str', 'oldStr', 'oldText', 'before', 'search']
    .map(key => obj[key])
    .find((v): v is string => typeof v === 'string');
  const newValue = ['new_string', 'new_str', 'newStr', 'newText', 'replacement', 'replace', 'after', 'content']
    .map(key => obj[key])
    .find((v): v is string => typeof v === 'string');
  if (oldValue === undefined && newValue === undefined) return undefined;
  const removed = oldValue === undefined ? 0 : countLines(oldValue);
  const added = newValue === undefined ? 0 : countLines(newValue);
  return added > 0 || removed > 0 ? { added, removed } : undefined;
}

function summarizeToolInput(tool: string, input: unknown): string | undefined {
  const phase = phaseForTool(tool);
  if (phase === 'run') return 'shell command';
  if (phase === 'edit') return 'file edit';
  if (phase === 'research') return 'read/search';
  if (phase === 'delegate') return 'agent task';
  return compact(input, 80) ? 'tool input' : undefined;
}

function extractToolResultText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const joined = content
      .map((c: any) => (typeof c === 'string' ? c : typeof c?.text === 'string' ? c.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
    return joined || undefined;
  }
  if (content && typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (typeof obj.content === 'string') return obj.content;
  }
  return undefined;
}

function failedExit(output: string | undefined): number | undefined {
  if (!output) return undefined;
  const m = /(?:process\s+)?exit(?:ed)?(?:\s+with)?(?:\s+code)?[\s:=]{0,4}(-?\d+)/i.exec(output);
  if (!m) return undefined;
  const code = Number(m[1]);
  return Number.isFinite(code) && code !== 0 ? code : undefined;
}

function summarizeToolOutput(errored: boolean, content: unknown, exitCode?: number): string | undefined {
  if (errored && exitCode !== undefined) return `exit ${exitCode}`;
  if (errored) return 'tool error';
  if (content === undefined) return undefined;
  return 'tool result';
}

function isCompactionEvent(entry: any): boolean {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.type === 'system' && (entry.subtype === 'compact_boundary' || entry.subtype === 'context_compacted')) {
    return true;
  }
  return entry.type === 'compact_boundary' || entry.type === 'compacted' || entry.type === 'context_compacted';
}

function nonNegativeNum(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function cleanModel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === '<synthetic>') return undefined;
  return trimmed;
}

interface UsageAccumulator {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  model?: string;
}

function toContextPoint(turnIndex: number, acc: UsageAccumulator): TurnContextPoint | undefined {
  if (acc.inputTokens + acc.outputTokens + acc.cacheReadTokens + acc.cacheCreateTokens <= 0) {
    return undefined;
  }
  const contextTokens = acc.inputTokens + acc.cacheReadTokens + acc.cacheCreateTokens;
  return {
    turnIndex: Math.max(turnIndex, 0),
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    cacheCreateTokens: acc.cacheCreateTokens,
    contextTokens,
    totalTokens: contextTokens + acc.outputTokens,
    ...(acc.model ? { model: acc.model } : {}),
  };
}

// Union-find over assistant-message aliases (mid:/rid:) and the earliest turn
// each connected message was first observed in. Mirrors the turn boundary
// counting of the main pass (sidechain rows skipped; only real user prompts
// advance the turn).
function resolveAssistantAliasTurns(entries: any[]): Map<string, number> {
  const parent = new Map<string, string>();
  const firstTurn = new Map<string, number>();
  const findRoot = (x: string): string => {
    let root = x;
    while (parent.get(root) !== undefined && parent.get(root) !== root) root = parent.get(root)!;
    let cur = x;
    while (cur !== root) {
      const next = parent.get(cur)!;
      parent.set(cur, root);
      cur = next;
    }
    return root;
  };
  const union = (a: string, b: string) => {
    if (!parent.has(a)) parent.set(a, a);
    if (!parent.has(b)) parent.set(b, b);
    const ra = findRoot(a);
    const rb = findRoot(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  let cursor = -1;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || entry.isSidechain === true) continue;
    if (promptText(entry) !== undefined) cursor++;
    const isAssistant = entry.type === 'assistant' || entry.message?.role === 'assistant';
    if (!isAssistant) continue;
    const aliases = assistantMessageAliases(entry);
    if (aliases.length === 0) continue;
    const turn = Math.max(cursor, 0);
    for (const alias of aliases) {
      if (!firstTurn.has(alias)) firstTurn.set(alias, turn);
      else firstTurn.set(alias, Math.min(firstTurn.get(alias)!, turn));
    }
    for (let i = 1; i < aliases.length; i++) union(aliases[0]!, aliases[i]!);
  }

  const componentTurn = new Map<string, number>();
  for (const [alias, turn] of firstTurn) {
    const root = findRoot(alias);
    componentTurn.set(root, Math.min(componentTurn.get(root) ?? Number.POSITIVE_INFINITY, turn));
  }
  const resolved = new Map<string, number>();
  for (const alias of firstTurn.keys()) {
    resolved.set(alias, componentTurn.get(findRoot(alias))!);
  }
  return resolved;
}

export function parseQoderInsight(path: string, opts: InsightReaderOptions = {}): InsightParseResult {
  const read = readCompleteJsonlObjects(path, {
    maxBytes: opts.maxTranscriptBytes,
    writableTreeRoot: opts.writableTreeRoot,
  });

  const spans: RawInsightSpan[] = [];
  const pending = new Map<string, RawInsightSpan>();
  const usageByAlias = new Map<string, UsageAccumulator>();
  // Resolve each assistant-message alias (mid:/rid:) to the turn its message
  // first appeared in. Aliases can be discovered in any order across streaming
  // rows (mid-only -> rid-only -> mid+rid is supported by the Qoder usage
  // parser); a pre-pass unions co-occurring aliases and takes the earliest
  // turn, so a rid-only fragment that physically lands after a queued user
  // prompt is still attributed to the message's original turn.
  const turnForAlias = resolveAssistantAliasTurns(read.entries);
  let firstEventMs: number | undefined;
  let currentTurn = -1;
  let compactions = 0;
  let runtimeModel: string | undefined;
  const turnPrompts: InsightParseResult['turnPrompts'] = [];
  const turnActivityMs: Array<number | undefined> = [];
  const turnContext: TurnContextPoint[] = [];
  const sayBuf: string[][] = [];

  for (const entry of read.entries) {
    if (!entry || typeof entry !== 'object') continue;
    // Exclude sub-agent sidechain rows from main-session metrics, turns, and narration.
    if (entry.isSidechain === true) continue;

    const ms = tsMs(entry.timestamp);
    if (ms !== undefined) {
      firstEventMs = firstEventMs === undefined ? ms : Math.min(firstEventMs, ms);
    }

    if (entry.type === 'runtime-config') {
      if ('model' in entry) runtimeModel = cleanModel(entry.model);
      continue;
    }

    if (isCompactionEvent(entry)) {
      compactions++;
      continue;
    }

    const userPrompt = promptText(entry);
    if (userPrompt !== undefined) {
      currentTurn++;
      turnActivityMs[currentTurn] = ms;
      const preview = safePromptPreview(userPrompt, opts);
      if (preview) turnPrompts[currentTurn] = preview;
    }

    const isAssistant = entry.type === 'assistant' || entry.message?.role === 'assistant';
    // Turn this entry's blocks are attributed to. Assistant rows resolve to the
    // message's earliest owning turn (pre-pass alias union); other rows (tool
    // results) fall back to the latest turn, though tool_result pairing carries
    // the span's own turnIndex.
    let entryTurn = Math.max(currentTurn, 0);
    if (isAssistant) {
      const msg = entry.message;
      const aliases = assistantMessageAliases(entry);
      if (aliases.length > 0) {
        entryTurn = Math.min(...aliases.map(a => turnForAlias.get(a) ?? Math.max(currentTurn, 0)));
      }

      if (ms !== undefined) {
        turnActivityMs[entryTurn] = Math.max(ms, turnActivityMs[entryTurn] ?? ms);
      }

      const usage = msg?.usage;
      if (usage && typeof usage === 'object') {
        const linked = [...new Set(
          aliases.map(a => usageByAlias.get(a)).filter((v): v is UsageAccumulator => v !== undefined),
        )];
        const acc: UsageAccumulator = linked[0] ?? {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
        };
        for (let i = 1; i < linked.length; i++) {
          const other = linked[i]!;
          acc.inputTokens = Math.max(acc.inputTokens, other.inputTokens);
          acc.outputTokens = Math.max(acc.outputTokens, other.outputTokens);
          acc.cacheReadTokens = Math.max(acc.cacheReadTokens, other.cacheReadTokens);
          acc.cacheCreateTokens = Math.max(acc.cacheCreateTokens, other.cacheCreateTokens);
          if (!acc.model && other.model) acc.model = other.model;
        }
        acc.inputTokens = Math.max(acc.inputTokens, nonNegativeNum(usage.input_tokens));
        acc.outputTokens = Math.max(acc.outputTokens, nonNegativeNum(usage.output_tokens));
        acc.cacheReadTokens = Math.max(acc.cacheReadTokens, nonNegativeNum(usage.cache_read_input_tokens));
        acc.cacheCreateTokens = Math.max(acc.cacheCreateTokens, nonNegativeNum(usage.cache_creation_input_tokens));
        const model = cleanModel(msg?.model) ?? runtimeModel;
        if (model) acc.model = model;
        for (const alias of aliases) usageByAlias.set(alias, acc);

        const point = toContextPoint(entryTurn, acc);
        if (point) {
          turnContext[point.turnIndex] = { ...(turnContext[point.turnIndex] ?? {}), ...point };
        }
      }

      if (entry.isApiErrorMessage !== true && typeof msg?.content === 'string' && msg.content.trim()) {
        (sayBuf[entryTurn] ??= []).push(msg.content);
      }
    }

    for (const block of blocks(entry)) {
      if (!block || typeof block !== 'object') continue;
      if (isAssistant && entry.isApiErrorMessage !== true && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        // Capture public assistant narration only; never capture `thinking` / private reasoning blocks.
        (sayBuf[entryTurn] ??= []).push(block.text);
      } else if (block.type === 'tool_use' && typeof block.id === 'string' && block.id.length > 0) {
        const tool = normalizeQoderToolName(block.name);
        const rawInput = block.input ?? block.arguments;
        const parsedInput = inputObject(rawInput) ?? rawInput;
        const span: RawInsightSpan = {
          tool,
          phase: phaseForTool(tool),
          turnIndex: entryTurn,
          startMs: ms,
          status: 'running',
          inputSummary: summarizeToolInput(tool, parsedInput),
          intent: intentForToolInput(tool, parsedInput),
        };
        if (span.phase === 'run') {
          const command = safeCommandPreview(parsedInput);
          if (command) span.evidence = { command };
        }
        const filePaths = filePathsFromInput(parsedInput);
        if (filePaths) span.filePaths = filePaths;
        const patchText = patchTextFromInput(parsedInput);
        if (patchText) span.patchText = patchText;
        const lineCounts = editLineCountsFromInput(parsedInput);
        if (lineCounts) span.lineCounts = lineCounts;
        spans.push(span);
        pending.set(block.id, span);
      } else if (isToolResultBlock(block)) {
        const span = pending.get(block.tool_use_id);
        if (!span) continue;
        const output = extractToolResultText(block.content);
        const errored = block.is_error === true && !isUserRejectionText(output);
        const exitCode = errored && span.phase === 'run' ? failedExit(output) : undefined;
        span.status = errored ? 'error' : 'ok';
        span.outputSummary = summarizeToolOutput(errored, block.content, exitCode);
        span.result = resultForToolOutput(span, output, errored, exitCode);
        if (span.phase === 'run') {
          const safeOutput = safeOutputPreview(output ?? block.content);
          if (safeOutput) span.evidence = { ...(span.evidence ?? {}), output: safeOutput };
        }
        if (ms !== undefined && span.startMs !== undefined) {
          span.durationMs = Math.max(0, ms - span.startMs);
        } else if (
          typeof entry.toolUseResult?.durationMs === 'number'
          && Number.isFinite(entry.toolUseResult.durationMs)
          && entry.toolUseResult.durationMs >= 0
        ) {
          span.durationMs = Math.round(entry.toolUseResult.durationMs);
        }
        pending.delete(block.tool_use_id);
      }
    }
  }

  const turnAgentSay: AgentSay[] = [];
  sayBuf.forEach((chunks, i) => {
    if (!chunks?.length) return;
    const p = safeTextPreview(chunks.join('\n\n'), AGENT_SAY_MAX);
    if (p) turnAgentSay[i] = { text: p.text, truncated: p.truncated };
  });

  return {
    spans,
    compactions,
    partial: read.partial,
    asOf: read.asOf,
    firstEventMs,
    turnPrompts,
    turnActivityMs,
    turnContext,
    turnAgentSay,
  };
}

import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  appendLineDurable,
  atomicWriteFile,
  canonicalJson,
  isPathInsideRoot,
  isPlainRecord,
  pseudonymizeImId,
  readBoundedFileNoFollow,
  safeJsonParse,
  sanitizeSingleLine,
  scrubText,
  scrubValue,
  SecurityError,
  sha256Hex,
  timingSafeTokenEqual,
  tryLstat,
  validateSafeFilenameId,
} from './security.js';
import type { TraceCursorMap } from './storage.js';
import type {
  ExportedTraceRecord,
  TraceBundleV1,
  TraceListItem,
} from './types.js';

const MAX_META_BYTES = 512 * 1024;
const MAX_REPORT_BYTES = 256 * 1024;
const MAX_EVENTS_BYTES = 4 * 1024 * 1024;
const MAX_HUB_RECORD_BYTES = 8 * 1024 * 1024;
const MAX_EVENTS_KEPT = 200;
const DATE_DIR_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function readOptionalJson(filePath: string, maxBytes: number): unknown {
  const st = tryLstat(filePath);
  if (!st || st.isSymbolicLink() || !st.isFile()) return undefined;
  try {
    return safeJsonParse(readBoundedFileNoFollow(filePath, maxBytes).toString('utf8'));
  } catch {
    return undefined;
  }
}

function readOptionalEvents(filePath: string): Array<Record<string, unknown>> {
  const st = tryLstat(filePath);
  if (!st || st.isSymbolicLink() || !st.isFile()) return [];
  let text: string;
  try {
    text = readBoundedFileNoFollow(filePath, Math.min(st.size, MAX_EVENTS_BYTES)).toString('utf8');
  } catch {
    return [];
  }
  const events: Array<Record<string, unknown>> = [];
  for (const line of text.split('\n')) {
    if (events.length >= MAX_EVENTS_KEPT) break;
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = safeJsonParse(trimmed);
      if (isPlainRecord(parsed)) {
        events.push(parsed);
      }
    } catch {
      // Skip malformed line.
    }
  }
  return events;
}

function unwrapTraceEnvelope(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null;
  if (Array.isArray(raw)) return { signals: raw };
  const rec = raw as Record<string, unknown>;
  if (rec.schemaVersion === 1 && 'value' in rec && rec.value !== undefined) {
    if (Array.isArray(rec.value)) return { signals: rec.value, at: rec.at };
    if (isPlainRecord(rec.value)) return { ...rec.value };
  }
  return { ...rec };
}

function deriveScope(raw: unknown): 'chat' | 'thread' | 'p2p' {
  if (raw === 'thread' || raw === 'topic') return 'thread';
  if (raw === 'p2p' || raw === 'private' || raw === 'dm') return 'p2p';
  return 'chat';
}

function deriveMode(meta: Record<string, unknown>): 'oncall' | 'general' {
  if (meta.mode === 'general' || meta.traceMode === 'general') return 'general';
  if (meta.mode === 'oncall' || meta.traceMode === 'oncall') return 'oncall';
  return 'oncall';
}

function extractLoadedSkills(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const names: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    let name = '';
    if (typeof item === 'string') name = item.trim();
    else if (isPlainRecord(item) && typeof item.name === 'string') name = item.name.trim();
    if (name && !seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

function computeTraceMetrics(
  meta: Record<string, unknown>,
  events: readonly Record<string, unknown>[],
): ExportedTraceRecord['metrics'] {
  let toolCallCount = 0;
  let errorCount = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let hasTokens = false;

  for (const ev of events) {
    const type = String(ev.type ?? ev.kind ?? '').toLowerCase();
    const status = String(ev.status ?? ev.outcome ?? '').toLowerCase();
    if (type.includes('tool') || ev.toolName || ev.tool || ev.tool_name) {
      toolCallCount += 1;
    }
    if (Array.isArray(ev.toolCalls)) {
      toolCallCount += ev.toolCalls.length;
    }
    if (typeof ev.toolCallCount === 'number' && Number.isFinite(ev.toolCallCount)) {
      toolCallCount += Math.max(0, Math.floor(ev.toolCallCount));
    }
    if (
      status === 'failed'
      || status === 'error'
      || type.includes('error')
      || ev.isError === true
      || (typeof ev.error === 'string' && ev.error.length > 0)
    ) {
      errorCount += 1;
    }
    const usage = isPlainRecord(ev.usage) ? ev.usage : ev;
    if (typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens)) {
      inputTokens += Math.max(0, Math.floor(usage.inputTokens));
      hasTokens = true;
    }
    if (typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens)) {
      outputTokens += Math.max(0, Math.floor(usage.outputTokens));
      hasTokens = true;
    }
  }

  let durationMs: number | undefined;
  const created = typeof meta.createdAt === 'string' ? Date.parse(meta.createdAt) : NaN;
  const endStr = typeof meta.closedAt === 'string' ? meta.closedAt : typeof meta.updatedAt === 'string' ? meta.updatedAt : '';
  const ended = Date.parse(endStr);
  if (Number.isFinite(created) && Number.isFinite(ended) && ended >= created) {
    durationMs = ended - created;
  }

  return {
    toolCallCount,
    errorCount,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(hasTokens ? { inputTokens, outputTokens } : {}),
  };
}

function makeSafeTraceId(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, '_').replace(/\.+/g, '.').replace(/^\.+/, '');
  if (cleaned.length >= 1 && cleaned.length <= 120 && !cleaned.includes('..')) {
    return cleaned;
  }
  return `tr-${sha256Hex(raw).slice(0, 16)}`;
}

function readRawTraceDirectory(dirAbs: string): {
  record: ExportedTraceRecord;
  mtimeMs: number;
  size: number;
  rawHostPaths: string[];
} | null {
  const metaPath = join(dirAbs, 'meta.json');
  const metaStat = tryLstat(metaPath);
  if (!metaStat || metaStat.isSymbolicLink() || !metaStat.isFile()) return null;

  const rawMeta = readOptionalJson(metaPath, MAX_META_BYTES);
  if (!isPlainRecord(rawMeta)) return null;

  const originPath = join(dirAbs, 'origin.json');
  const summaryPath = join(dirAbs, 'summary.json');
  const eventsPath = join(dirAbs, 'events.jsonl');

  const origin = unwrapTraceEnvelope(readOptionalJson(originPath, MAX_REPORT_BYTES));
  const summary = unwrapTraceEnvelope(readOptionalJson(summaryPath, MAX_REPORT_BYTES));
  const events = readOptionalEvents(eventsPath);

  const sessionId = typeof rawMeta.sessionId === 'string' && rawMeta.sessionId.trim()
    ? rawMeta.sessionId.trim()
    : basename(dirAbs);
  const traceId = makeSafeTraceId(sessionId);
  const createdAt = typeof rawMeta.createdAt === 'string' ? rawMeta.createdAt : new Date(metaStat.mtimeMs).toISOString();
  const updatedAt = typeof rawMeta.updatedAt === 'string' ? rawMeta.updatedAt : createdAt;
  const closedAt = typeof rawMeta.closedAt === 'string' ? rawMeta.closedAt : null;

  let maxMtime = metaStat.mtimeMs;
  let totalSize = metaStat.size;
  for (const p of [originPath, summaryPath, eventsPath]) {
    const st = tryLstat(p);
    if (st && st.isFile() && !st.isSymbolicLink()) {
      if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
      totalSize += st.size;
    }
  }

  const rawHostPaths: string[] = [dirAbs];
  if (typeof rawMeta.workingDir === 'string' && rawMeta.workingDir) rawHostPaths.push(rawMeta.workingDir);
  if (typeof rawMeta.transcriptPath === 'string' && rawMeta.transcriptPath) rawHostPaths.push(rawMeta.transcriptPath);

  const record: ExportedTraceRecord = {
    traceId,
    sessionId,
    mode: deriveMode(rawMeta),
    scope: deriveScope(rawMeta.scope),
    status: typeof rawMeta.status === 'string' ? rawMeta.status : 'unknown',
    ...(typeof rawMeta.cliId === 'string' ? { cliId: rawMeta.cliId } : {}),
    chatRef: typeof rawMeta.chatId === 'string' ? rawMeta.chatId : 'unknown',
    ...(typeof rawMeta.chatName === 'string' ? { chatLabel: rawMeta.chatName } : {}),
    contributor: typeof rawMeta.contributor === 'string' ? rawMeta.contributor : 'local',
    createdAt,
    updatedAt,
    closedAt,
    turnCount: typeof rawMeta.turnCount === 'number' && Number.isFinite(rawMeta.turnCount)
      ? Math.max(0, Math.floor(rawMeta.turnCount))
      : 0,
    loadedSkills: extractLoadedSkills(rawMeta.loadedSkills),
    meta: { ...rawMeta },
    origin,
    summary,
    events,
    metrics: computeTraceMetrics(rawMeta, events),
  };

  return { record, mtimeMs: maxMtime, size: totalSize, rawHostPaths };
}

const RAW_IM_ID_DETECT_RE = /(?<![A-Za-z0-9_-])(?:oc|ou|om|omt|on|cli)_[A-Za-z0-9]{8,}(?![A-Za-z0-9_-])/;

function sanitizeSafeChatLabel(
  rawLabel: string | undefined,
  scrubOpts: { salt: string; redactImIds: boolean; stripHostPaths: boolean; extraHostPaths?: readonly string[] },
): string | undefined {
  if (typeof rawLabel !== 'string' || !rawLabel.trim()) return undefined;
  const trimmed = rawLabel.trim();
  if (RAW_IM_ID_DETECT_RE.test(trimmed)) return undefined;
  const scrubbed = scrubText(trimmed, scrubOpts);
  if (scrubbed !== trimmed || scrubbed.includes('<redacted') || scrubbed.includes('<host_path>')) {
    return undefined;
  }
  const clean = sanitizeSingleLine(scrubbed, 120);
  return clean || undefined;
}

export function redactTraceRecord(
  record: ExportedTraceRecord,
  opts: { salt: string; keepNames?: boolean; keepSafeChatLabel?: boolean; extraHostPaths?: readonly string[] },
): ExportedTraceRecord {
  const scrubOpts = {
    salt: opts.salt,
    redactImIds: true,
    stripHostPaths: true,
    extraHostPaths: opts.extraHostPaths,
  };

  const redactIdField = (raw: string): string => {
    if (/^(oc|ou|om|omt|on|cli)_[A-Za-z0-9]{8,}$/.test(raw)) {
      return pseudonymizeImId(raw, opts.salt);
    }
    return scrubText(raw, scrubOpts);
  };

  const scrubbedMeta = scrubValue(record.meta, scrubOpts) as Record<string, unknown>;
  if (!opts.keepNames && 'chatName' in scrubbedMeta) {
    delete scrubbedMeta.chatName;
  }
  if ('transcriptPath' in scrubbedMeta && typeof scrubbedMeta.transcriptPath === 'string') {
    scrubbedMeta.transcriptPath = '<workspace>';
  }
  if ('workingDir' in scrubbedMeta && typeof scrubbedMeta.workingDir === 'string') {
    scrubbedMeta.workingDir = '<workspace>';
  }

  const safeChatLabel = opts.keepNames && record.chatLabel
    ? sanitizeSingleLine(scrubText(record.chatLabel, scrubOpts), 120)
    : opts.keepSafeChatLabel
      ? sanitizeSafeChatLabel(record.chatLabel, scrubOpts)
      : undefined;

  return {
    traceId: redactIdField(record.traceId),
    sessionId: redactIdField(record.sessionId),
    mode: record.mode,
    scope: record.scope,
    status: sanitizeSingleLine(record.status, 32) || 'unknown',
    ...(record.cliId ? { cliId: sanitizeSingleLine(record.cliId, 64) } : {}),
    chatRef: redactIdField(record.chatRef),
    ...(safeChatLabel ? { chatLabel: safeChatLabel } : {}),
    ...(record.contributor ? { contributor: sanitizeSingleLine(scrubText(record.contributor, scrubOpts), 64) } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.closedAt !== undefined ? { closedAt: record.closedAt } : {}),
    turnCount: record.turnCount,
    loadedSkills: record.loadedSkills.map((s) => sanitizeSingleLine(scrubText(s, scrubOpts), 120)),
    meta: scrubbedMeta,
    origin: record.origin ? (scrubValue(record.origin, scrubOpts) as Record<string, unknown>) : null,
    summary: record.summary ? (scrubValue(record.summary, scrubOpts) as Record<string, unknown>) : null,
    events: record.events
      .slice(0, MAX_EVENTS_KEPT)
      .map((ev) => scrubValue(ev, scrubOpts) as Record<string, unknown>),
    metrics: { ...record.metrics },
  };
}

function discoverRawTraceDirs(traceDirs: readonly string[]): string[] {
  const discovered: string[] = [];
  const seen = new Set<string>();

  for (const rootRaw of traceDirs) {
    const absRoot = resolve(rootRaw);
    const rootStat = tryLstat(absRoot);
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;
    let canonicalRoot: string;
    try {
      canonicalRoot = realpathSync(absRoot);
    } catch {
      continue;
    }

    let entries;
    try {
      entries = readdirSync(canonicalRoot, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || entry.name.startsWith('.')) continue;
      const childAbs = join(canonicalRoot, entry.name);
      let realChild: string;
      try {
        realChild = realpathSync(childAbs);
        if (!isPathInsideRoot(realChild, canonicalRoot)) continue;
      } catch {
        continue;
      }

      if (DATE_DIR_RE.test(entry.name)) {
        let dayEntries;
        try {
          dayEntries = readdirSync(realChild, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
        } catch {
          continue;
        }
        for (const sub of dayEntries) {
          if (sub.isSymbolicLink() || !sub.isDirectory() || sub.name.startsWith('.')) continue;
          const subAbs = join(realChild, sub.name);
          try {
            const realSub = realpathSync(subAbs);
            if (!isPathInsideRoot(realSub, canonicalRoot)) continue;
            if (!seen.has(realSub)) {
              seen.add(realSub);
              discovered.push(realSub);
            }
          } catch {
            continue;
          }
        }
      } else if (tryLstat(join(realChild, 'meta.json'))?.isFile()) {
        if (!seen.has(realChild)) {
          seen.add(realChild);
          discovered.push(realChild);
        }
      }
    }
  }

  return discovered;
}

function readHubTraces(hubDir: string): Array<{ key: string; record: ExportedTraceRecord; mtimeMs: number; size: number }> {
  const recordsDir = join(resolve(hubDir), 'records');
  const st = tryLstat(recordsDir);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];
  let canonical: string;
  try {
    canonical = realpathSync(recordsDir);
  } catch {
    return [];
  }
  const out: Array<{ key: string; record: ExportedTraceRecord; mtimeMs: number; size: number }> = [];
  let entries;
  try {
    entries = readdirSync(canonical, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
    const abs = join(canonical, entry.name);
    const fstat = tryLstat(abs);
    if (!fstat || fstat.isSymbolicLink() || !fstat.isFile()) continue;
    try {
      const parsed = safeJsonParse<unknown>(readBoundedFileNoFollow(abs, MAX_HUB_RECORD_BYTES).toString('utf8'));
      if (!isPlainRecord(parsed) || typeof parsed.traceId !== 'string') continue;
      out.push({
        key: `hub:${entry.name}`,
        record: normalizeImportedRecord(parsed, typeof parsed.contributor === 'string' ? parsed.contributor : 'imported'),
        mtimeMs: fstat.mtimeMs,
        size: fstat.size,
      });
    } catch {
      continue;
    }
  }
  return out;
}

function normalizeImportedRecord(raw: Record<string, unknown>, defaultContributor: string): ExportedTraceRecord {
  const traceId = validateSafeFilenameId(raw.traceId, 'trace_id');
  const sessionId = typeof raw.sessionId === 'string' && raw.sessionId.trim() ? raw.sessionId.trim() : traceId;
  const nowIso = new Date().toISOString();
  const metricsRaw = isPlainRecord(raw.metrics) ? raw.metrics : {};
  const metaRec = isPlainRecord(raw.meta) ? raw.meta : {};
  const ownContributor =
    (typeof metaRec.contributor === 'string' && metaRec.contributor.trim() ? metaRec.contributor.trim() : undefined)
    ?? (typeof raw.contributor === 'string' && raw.contributor.trim() ? raw.contributor.trim() : undefined);
  const resolvedContributor = sanitizeSingleLine(ownContributor || defaultContributor, 64) || 'imported';
  return {
    traceId,
    sessionId,
    mode: raw.mode === 'general' ? 'general' : 'oncall',
    scope: deriveScope(raw.scope),
    status: typeof raw.status === 'string' ? raw.status : 'unknown',
    ...(typeof raw.cliId === 'string' ? { cliId: raw.cliId } : {}),
    chatRef: typeof raw.chatRef === 'string' ? raw.chatRef : 'unknown',
    ...(typeof raw.chatLabel === 'string' && raw.chatLabel.trim() ? { chatLabel: raw.chatLabel.trim() } : {}),
    contributor: resolvedContributor,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : nowIso,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : nowIso,
    closedAt: typeof raw.closedAt === 'string' ? raw.closedAt : null,
    turnCount: typeof raw.turnCount === 'number' && Number.isFinite(raw.turnCount) ? Math.max(0, Math.floor(raw.turnCount)) : 0,
    loadedSkills: extractLoadedSkills(raw.loadedSkills),
    meta: metaRec,
    origin: isPlainRecord(raw.origin) ? raw.origin : null,
    summary: isPlainRecord(raw.summary) ? raw.summary : null,
    events: Array.isArray(raw.events) ? raw.events.filter(isPlainRecord).slice(0, MAX_EVENTS_KEPT) : [],
    metrics: {
      toolCallCount: typeof metricsRaw.toolCallCount === 'number' && Number.isFinite(metricsRaw.toolCallCount) ? Math.max(0, Math.floor(metricsRaw.toolCallCount)) : 0,
      errorCount: typeof metricsRaw.errorCount === 'number' && Number.isFinite(metricsRaw.errorCount) ? Math.max(0, Math.floor(metricsRaw.errorCount)) : 0,
      ...(typeof metricsRaw.durationMs === 'number' && Number.isFinite(metricsRaw.durationMs) ? { durationMs: Math.max(0, Math.floor(metricsRaw.durationMs)) } : {}),
      ...(typeof metricsRaw.inputTokens === 'number' && Number.isFinite(metricsRaw.inputTokens) ? { inputTokens: Math.max(0, Math.floor(metricsRaw.inputTokens)) } : {}),
      ...(typeof metricsRaw.outputTokens === 'number' && Number.isFinite(metricsRaw.outputTokens) ? { outputTokens: Math.max(0, Math.floor(metricsRaw.outputTokens)) } : {}),
    },
  };
}

export function loadAllTraces(input: {
  traceDirs: readonly string[];
  traceHubDir: string;
  salt: string;
  redact?: boolean;
  keepNames?: boolean;
}): ExportedTraceRecord[] {
  const byId = new Map<string, ExportedTraceRecord>();
  const shouldRedact = input.redact !== false;

  for (const dirAbs of discoverRawTraceDirs(input.traceDirs)) {
    const read = readRawTraceDirectory(dirAbs);
    if (!read) continue;
    const rec = shouldRedact
      ? redactTraceRecord(read.record, { salt: input.salt, keepNames: input.keepNames, extraHostPaths: read.rawHostPaths })
      : read.record;
    byId.set(rec.traceId, rec);
  }

  for (const item of readHubTraces(input.traceHubDir)) {
    if (byId.has(item.record.traceId)) continue;
    const rec = shouldRedact
      ? redactTraceRecord(item.record, {
          salt: input.salt,
          keepNames: input.keepNames,
          keepSafeChatLabel: input.keepNames !== false,
        })
      : item.record;
    byId.set(rec.traceId, rec);
  }

  return [...byId.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function scanIncrementalTraces(input: {
  traceDirs: readonly string[];
  traceHubDir: string;
  cursor: TraceCursorMap;
  salt: string;
  allowedModes?: readonly ('oncall' | 'general')[];
}): { newTraces: ExportedTraceRecord[]; nextCursor: TraceCursorMap; scannedCount: number } {
  const nextCursor: TraceCursorMap = { ...input.cursor };
  const newTraces: ExportedTraceRecord[] = [];
  const seenIds = new Set<string>();
  const allowedModeSet = input.allowedModes && input.allowedModes.length > 0
    ? new Set(input.allowedModes)
    : null;
  let scannedCount = 0;

  for (const dirAbs of discoverRawTraceDirs(input.traceDirs)) {
    const key = `raw:${sha256Hex(dirAbs).slice(0, 24)}`;
    const read = readRawTraceDirectory(dirAbs);
    if (!read) continue;
    if (allowedModeSet && !allowedModeSet.has(read.record.mode)) continue;
    scannedCount += 1;
    const prev = input.cursor[key];
    if (prev && prev.mtimeMs === read.mtimeMs && prev.size === read.size && prev.updatedAt === read.record.updatedAt) {
      continue;
    }
    const rec = redactTraceRecord(read.record, {
      salt: input.salt,
      keepNames: false,
      extraHostPaths: read.rawHostPaths,
    });
    if (!seenIds.has(rec.traceId)) {
      seenIds.add(rec.traceId);
      newTraces.push(rec);
    }
    nextCursor[key] = {
      mtimeMs: read.mtimeMs,
      size: read.size,
      updatedAt: read.record.updatedAt,
      traceId: rec.traceId,
    };
  }

  for (const item of readHubTraces(input.traceHubDir)) {
    if (allowedModeSet && !allowedModeSet.has(item.record.mode)) continue;
    scannedCount += 1;
    const prev = input.cursor[item.key];
    if (prev && prev.mtimeMs === item.mtimeMs && prev.size === item.size && prev.updatedAt === item.record.updatedAt) {
      continue;
    }
    const rec = redactTraceRecord(item.record, { salt: input.salt, keepNames: false, keepSafeChatLabel: true });
    if (!seenIds.has(rec.traceId)) {
      seenIds.add(rec.traceId);
      newTraces.push(rec);
    }
    nextCursor[item.key] = {
      mtimeMs: item.mtimeMs,
      size: item.size,
      updatedAt: item.record.updatedAt,
      traceId: rec.traceId,
    };
  }

  return { newTraces, nextCursor, scannedCount };
}

function extractTextFromSignalList(list: readonly unknown[]): string | undefined {
  const candidates: Array<{ kind?: string; text: string }> = [];
  for (const item of list) {
    if (typeof item === 'string' && item.trim()) {
      candidates.push({ text: item.trim() });
    } else if (isPlainRecord(item)) {
      const text = item.text ?? item.content ?? item.message ?? item.signal;
      if (typeof text === 'string' && text.trim()) {
        candidates.push({
          kind: typeof item.kind === 'string' ? item.kind : undefined,
          text: text.trim(),
        });
      }
    }
  }
  const trigger = candidates.find((c) => c.kind === 'trigger');
  return (trigger ?? candidates[0])?.text;
}

function extractFirstUserEventText(events: readonly Record<string, unknown>[]): string | undefined {
  for (const ev of events) {
    const role = typeof ev.role === 'string' ? ev.role.toLowerCase() : '';
    const type = typeof ev.type === 'string' ? ev.type.toLowerCase() : typeof ev.kind === 'string' ? ev.kind.toLowerCase() : '';
    if (role === 'user' || type === 'user_message' || type === 'input') {
      const txt = ev.text ?? ev.content ?? ev.prompt ?? ev.message;
      if (typeof txt === 'string' && txt.trim()) return txt.trim();
    }
    const delta = isPlainRecord(ev.conversationDelta) ? ev.conversationDelta : undefined;
    const nested = Array.isArray(delta?.messages)
      ? delta.messages
      : Array.isArray(ev.messages)
        ? ev.messages
        : undefined;
    if (nested) {
      for (const msg of nested) {
        if (isPlainRecord(msg) && typeof msg.role === 'string' && msg.role.toLowerCase() === 'user') {
          const txt = msg.text ?? msg.content ?? msg.message;
          if (typeof txt === 'string' && txt.trim()) return txt.trim();
        }
      }
    }
  }
  return undefined;
}

export function deriveTraceTitle(trace: ExportedTraceRecord): string {
  const summary = trace.summary;
  if (summary) {
    const summaryValue = isPlainRecord(summary.value) ? summary.value : undefined;
    if (summaryValue) {
      for (const key of ['signal', 'title', 'problem', 'finding', 'conclusion']) {
        if (typeof summaryValue[key] === 'string' && summaryValue[key]!.trim()) {
          return sanitizeSingleLine(summaryValue[key], 120);
        }
      }
    }
    for (const key of ['signal', 'title', 'problem', 'finding', 'conclusion']) {
      if (typeof summary[key] === 'string' && summary[key]!.trim()) {
        return sanitizeSingleLine(summary[key], 120);
      }
    }
  }
  const origin = trace.origin;
  if (origin) {
    if (Array.isArray(origin.value)) {
      const fromVal = extractTextFromSignalList(origin.value);
      if (fromVal) return sanitizeSingleLine(fromVal, 120);
    }
    if (Array.isArray(origin.signals)) {
      const fromSig = extractTextFromSignalList(origin.signals);
      if (fromSig) return sanitizeSingleLine(fromSig, 120);
    }
    for (const key of ['text', 'signal', 'title', 'prompt']) {
      if (typeof origin[key] === 'string' && origin[key]!.trim()) {
        return sanitizeSingleLine(origin[key], 120);
      }
    }
  }
  if (typeof trace.chatLabel === 'string' && trace.chatLabel.trim()) {
    return sanitizeSingleLine(trace.chatLabel, 120);
  }
  const firstUser = extractFirstUserEventText(trace.events);
  if (firstUser) {
    return sanitizeSingleLine(firstUser, 120);
  }
  return `Trace ${trace.traceId}`;
}

export function toTraceListItem(trace: ExportedTraceRecord): TraceListItem {
  return {
    traceId: trace.traceId,
    sessionId: trace.sessionId,
    mode: trace.mode,
    scope: trace.scope,
    status: trace.status,
    ...(trace.cliId ? { cliId: trace.cliId } : {}),
    chatRef: trace.chatRef,
    ...(trace.chatLabel ? { chatLabel: trace.chatLabel } : {}),
    contributor: trace.contributor || 'local',
    title: deriveTraceTitle(trace),
    createdAt: trace.createdAt,
    updatedAt: trace.updatedAt,
    closedAt: trace.closedAt ?? null,
    turnCount: trace.turnCount,
    loadedSkills: [...trace.loadedSkills],
    hasSummary: Boolean(trace.summary && Object.keys(trace.summary).length > 0),
    metrics: { ...trace.metrics },
  };
}

export function filterTraces(
  traces: readonly ExportedTraceRecord[],
  query: {
    mode?: string;
    status?: string;
    skill?: string;
    contributor?: string;
    q?: string;
    since?: string;
  },
): ExportedTraceRecord[] {
  const sinceMs = query.since ? Date.parse(query.since) : NaN;
  const qLower = query.q?.trim().toLowerCase() ?? '';
  const skillLower = query.skill?.trim().toLowerCase() ?? '';
  const contributorLower = query.contributor?.trim().toLowerCase() ?? '';
  const modeFilter = query.mode && query.mode !== 'all' ? query.mode : '';
  const statusFilter = query.status && query.status !== 'all' ? query.status : '';

  return traces.filter((trace) => {
    if (modeFilter && trace.mode !== modeFilter) return false;
    if (statusFilter && trace.status !== statusFilter) return false;
    if (Number.isFinite(sinceMs)) {
      const updatedMs = Date.parse(trace.updatedAt);
      if (!Number.isFinite(updatedMs) || updatedMs < sinceMs) return false;
    }
    if (skillLower && !trace.loadedSkills.some((s) => s.toLowerCase().includes(skillLower))) {
      return false;
    }
    if (contributorLower && (trace.contributor || 'local').toLowerCase() !== contributorLower) {
      return false;
    }
    if (qLower) {
      const hay = [
        trace.traceId,
        deriveTraceTitle(trace),
        trace.loadedSkills.join(' '),
        trace.summary ? JSON.stringify(trace.summary) : '',
      ].join(' ').toLowerCase();
      if (!hay.includes(qLower)) return false;
    }
    return true;
  });
}

export function exportTraceBundle(input: {
  traceDirs: readonly string[];
  traceHubDir: string;
  mode?: string;
  since?: string;
  contributor?: string;
  redact?: boolean;
  keepNames?: boolean;
  salt?: string;
  now?: Date;
}): TraceBundleV1 {
  const redact = input.redact !== false;
  const exportSalt = input.salt ?? randomBytes(16).toString('hex');
  const all = loadAllTraces({
    traceDirs: input.traceDirs,
    traceHubDir: input.traceHubDir,
    salt: exportSalt,
    redact,
    keepNames: input.keepNames === true,
  });
  const filtered = filterTraces(all, {
    mode: input.mode,
    since: input.since,
  });
  const contributorTag = sanitizeSingleLine(input.contributor || 'anonymous', 64) || 'anonymous';
  const tagged = filtered.map((t) => ({
    ...t,
    contributor: input.contributor && (!t.contributor || t.contributor === 'local')
      ? contributorTag
      : (t.contributor || contributorTag),
  }));
  const canonical = canonicalJson(tagged);
  return {
    schemaVersion: 1,
    format: 'botmux-trace-bundle',
    exportedAt: (input.now ?? new Date()).toISOString(),
    contributor: contributorTag,
    redacted: redact,
    traceCount: tagged.length,
    sha256: sha256Hex(canonical),
    traces: tagged,
  };
}

export function verifyAndImportTraceBundle(input: {
  bundle: unknown;
  hubDir: string;
  salt: string;
  verifyOnly?: boolean;
}): { imported: number; skipped: number; total: number } {
  if (!isPlainRecord(input.bundle)) {
    throw new SecurityError('invalid_bundle', 'Trace bundle must be a JSON object', 400);
  }
  const b = input.bundle;
  if (b.schemaVersion !== 1 || b.format !== 'botmux-trace-bundle') {
    throw new SecurityError('invalid_bundle_format', 'Unsupported trace bundle schema or format', 400);
  }
  if (!Array.isArray(b.traces)) {
    throw new SecurityError('invalid_bundle_traces', 'Trace bundle traces must be an array', 400);
  }
  if (typeof b.sha256 !== 'string' || !SHA256_RE.test(b.sha256)) {
    throw new SecurityError('invalid_bundle_sha256', 'Trace bundle sha256 must be 64 lowercase hex chars', 400);
  }
  if (b.traceCount !== undefined && b.traceCount !== b.traces.length) {
    throw new SecurityError('bundle_count_mismatch', 'Trace bundle traceCount does not match traces length', 400);
  }

  const expectedHash = sha256Hex(canonicalJson(b.traces));
  if (!timingSafeTokenEqual(expectedHash, b.sha256)) {
    throw new SecurityError('bundle_sha256_mismatch', 'Trace bundle sha256 checksum verification failed', 400);
  }

  const contributor = typeof b.contributor === 'string' && b.contributor.trim()
    ? sanitizeSingleLine(b.contributor, 64)
    : 'imported';

  const normalized: ExportedTraceRecord[] = [];
  const seenInBundle = new Set<string>();
  for (const item of b.traces) {
    if (!isPlainRecord(item)) {
      throw new SecurityError('invalid_trace_record', 'Each trace entry must be an object', 400);
    }
    const rec = normalizeImportedRecord(item, contributor);
    if (seenInBundle.has(rec.traceId)) continue;
    seenInBundle.add(rec.traceId);
    // Always scrub imported records to defend against unredacted or tainted bundles,
    // preserving safe sanitized chatLabel when it contains no private IDs or secrets.
    normalized.push(redactTraceRecord(rec, { salt: input.salt, keepNames: false, keepSafeChatLabel: true }));
  }

  const hubRoot = resolve(input.hubDir);
  const recordsDir = join(hubRoot, 'records');
  if (!input.verifyOnly) {
    mkdirSync(recordsDir, { recursive: true, mode: 0o700 });
  }

  let imported = 0;
  let skipped = 0;
  for (const rec of normalized) {
    const safeId = validateSafeFilenameId(rec.traceId, 'trace_id');
    const targetPath = join(recordsDir, `${safeId}.json`);
    if (tryLstat(targetPath)) {
      skipped += 1;
      continue;
    }
    if (!input.verifyOnly) {
      atomicWriteFile(targetPath, `${JSON.stringify(rec, null, 2)}\n`, 0o600);
      appendLineDurable(
        join(hubRoot, 'index.jsonl'),
        JSON.stringify({
          traceId: rec.traceId,
          mode: rec.mode,
          status: rec.status,
          contributor: rec.contributor,
          updatedAt: rec.updatedAt,
          turnCount: rec.turnCount,
          loadedSkills: rec.loadedSkills,
        }),
        0o600,
      );
    }
    imported += 1;
  }

  let hubTotal = 0;
  const recordsStat = tryLstat(recordsDir);
  if (recordsStat && !recordsStat.isSymbolicLink() && recordsStat.isDirectory()) {
    try {
      hubTotal = readdirSync(recordsDir, { withFileTypes: true }).filter(
        (e) => !e.isSymbolicLink() && e.isFile() && e.name.endsWith('.json') && !e.name.startsWith('.'),
      ).length;
    } catch {
      hubTotal = 0;
    }
  }

  return { imported, skipped, total: input.verifyOnly ? hubTotal + imported : hubTotal };
}

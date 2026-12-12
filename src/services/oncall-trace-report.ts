import { traceCommandHelp, tracePromptDefaults } from '../utils/oncall-trace-prompts.js';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileAtSync, atomicWriteFileSync } from '../utils/atomic-write.js';
import { readBoundedFileSync } from '../utils/bounded-file.js';
import { scrubSecrets } from './insight/scrub.js';
import { boundedTraceText } from './oncall-trace-artifact.js';
import { scrubTraceArtifactText } from './oncall-trace-scrub.js';
import { withActiveOncallTrace, type OncallTraceMeta } from './oncall-trace.js';

export type TraceReportContext = Parameters<typeof withActiveOncallTrace>[0];
type Files = { dir: string; fd?: number };
type Identity = Pick<OncallTraceMeta, 'sessionId' | 'chatId' | 'larkAppId'>;
export type Signal = {
  kind: 'trigger' | 'root' | 'parent' | 'forward';
  messageId: string;
  type?: string;
  time?: string;
  text?: string;
  truncated?: boolean;
  attachments?: string[];
};
export type Report = {
  signal?: string;
  finding?: string;
  /** Legacy free-form analysis has no reliable split between observation and diagnosis. */
  problem?: string;
  notes?: string;
  quote?: string;
};
type RecordName = 'origin.json' | 'summary.json';
const maxBytes = 256 * 1024;
const fields = ['signal', 'finding', 'problem', 'notes', 'quote'] as const;

export function cleanSignal(value: string, limit = 16384) {
  return boundedTraceText(scrubSecrets(scrubTraceArtifactText(value)).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ''), limit);
}

function projectSignal(input: Signal): Signal {
  if (!input || !['trigger', 'root', 'parent', 'forward'].includes(input.kind)
      || typeof input.messageId !== 'string' || !/^om_[\w-]{1,128}$/.test(input.messageId)) throw new Error('invalid_signal');
  const content = typeof input.text === 'string' ? cleanSignal(input.text) : undefined;
  return {
    kind: input.kind, messageId: input.messageId,
    time: typeof input.time === 'string' && /^\d{10,13}$/.test(input.time) ? input.time : undefined,
    type: typeof input.type === 'string' && /^[a-z_]{1,48}$/.test(input.type) ? input.type : undefined,
    text: content?.text, truncated: input.truncated === true || content?.truncated || undefined,
    attachments: Array.isArray(input.attachments)
      ? input.attachments.slice(0, 12).filter(v => typeof v === 'string').map(v => cleanSignal(v, 300).text) : undefined,
  };
}

function projectReport(input: unknown): Report {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid_report');
  const out: Partial<Report> = {};
  for (const field of fields) {
    const raw = (input as Record<string, unknown>)[field];
    if (raw == null) continue;
    if (typeof raw !== 'string' || raw.length > 4096) throw new Error('invalid_report');
    const value = cleanSignal(raw.trim(), 4096);
    if (value.truncated) throw new Error('invalid_report');
    if (value.text) out[field] = value.text;
  }
  return out;
}

// These files are inside an agent-writable directory. Never trust arbitrary
// keys, follow links or pass raw JSON through to the dashboard or the CLI.
function read(files: Files, meta: Identity, name: RecordName) {
  let fd;
  try { fd = openSync(join(files.dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return; throw err; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('invalid_trace_report');
    const bytes = readBoundedFileSync(fd, maxBytes);
    const data = bytes && JSON.parse(bytes.toString());
    if (data?.schemaVersion !== 1 || data.sessionId !== meta.sessionId || data.larkAppId !== meta.larkAppId
      || data.chatId !== meta.chatId || data.kind !== name) throw new Error('invalid_trace_report');
    return data.value as unknown;
  } finally { closeSync(fd); }
}

export function readTraceOrigin(files: Files, meta: Identity): Signal[] | undefined {
  const value = read(files, meta, 'origin.json');
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 4 || value[0]?.kind !== 'trigger') throw new Error('invalid_trace_origin');
  return value.map(projectSignal);
}

export function readTraceSummary(files: Files, meta: Identity) {
  const value = read(files, meta, 'summary.json');
  if (value === undefined) return;
  const report = projectReport(value);
  if (!report.signal && !report.problem) throw new Error('invalid_report');
  return report;
}

function publish(files: Files, meta: Identity, name: RecordName, value: Signal[] | Report) {
  const data = JSON.stringify({ schemaVersion: 1, kind: name, larkAppId: meta.larkAppId,
    sessionId: meta.sessionId, chatId: meta.chatId, at: new Date().toISOString(), value }, null, 2) + '\n';
  if (Buffer.byteLength(data) > maxBytes) throw new Error('trace_report_too_large');
  // Existing records have already been identity-checked under the archive lock.
  // A single atomic rename leaves no link/unlink recovery window.
  const options = { mode: 0o600, durable: true, followTargetSymlink: false };
  if (files.fd === undefined) atomicWriteFileSync(join(files.dir, name), data, options);
  else atomicWriteFileAtSync(files.fd, name, data, options);
}

type ResolveSignal = (ref: Signal) => Promise<Signal | undefined>;
const collecting = new Map<string, Promise<void>>();

// The daemon does not wait for provider I/O on the dispatch path. A CLI
// reading the source does wait for the matching lookup, outside the lock.
export async function recordTraceOrigin(ctx: TraceReportContext, signals: Signal[], resolve: ResolveSignal) {
  const key = ctx.session.oncallTraceDir;
  if (!key || collecting.has(key)) return;
  const task = collect(ctx, signals, resolve);
  collecting.set(key, task);
  try { await task; } finally { collecting.delete(key); }
}

/** Persist the inbound signal before starting any network request. The only
 * permitted enrichment fills empty references from this same inbound event. */
async function collect(ctx: TraceReportContext, signals: Signal[], resolve: ResolveSignal) {
  const initial = signals.map(projectSignal);
  const created = await withActiveOncallTrace(ctx, (files, meta) => {
    if (meta.turnCount || meta.retentionBoundary || readTraceOrigin(files, meta)) return false;
    publish(files, meta, 'origin.json', initial);
    return true;
  });
  if (!created || !initial.some(s => !s.type)) return;
  const enriched = await Promise.all(initial.map(async ref => {
    if (ref.type) return ref;
    try {
      const result = await resolve(ref);
      if (result && result.messageId === ref.messageId && result.kind === ref.kind) return projectSignal(result);
    } catch { /* Keep the provider id so the gap remains visible. */ }
    return ref;
  }));
  if (enriched.every((s, i) => s === initial[i])) return;
  await withActiveOncallTrace(ctx, (files, meta) => {
    if (JSON.stringify(readTraceOrigin(files, meta)) !== JSON.stringify(initial)) return;
    publish(files, meta, 'origin.json', enriched);
  });
}

function hasQuote(quote: string, origin: Signal[]) {
  const normalized = (s: string) => s.replace(/\s+/gu, ' ').trim();
  const excerpt = normalized(quote);
  return excerpt.length > 0 && origin.some(s => normalized(s.text || '').includes(excerpt));
}

export async function traceReportRequest(ctx: TraceReportContext, request: Record<string, unknown>) {
  const pending = collecting.get(ctx.session.oncallTraceDir ?? '');
  if (pending) await pending;
  return withActiveOncallTrace(ctx, (files, meta) => {
    const origin = readTraceOrigin(files, meta);
    if (!origin) return { ok: false, error: 'missing_origin' };
    const summary = readTraceSummary(files, meta);
    const revision = createHash('sha256').update(JSON.stringify([meta.sessionId, origin, summary])).digest('hex').slice(0, 20);
    if (request.operation === 'origin') {
      const guidance = ctx.bot.oncallTracePrompts?.guidance ?? tracePromptDefaults.guidance;
      return { ok: true, origin, summary, revision, guidance: traceCommandHelp + '\n' + guidance };
    }
    if (request.operation !== 'report') return { ok: false, error: 'invalid_operation' };
    if (request.revision !== revision) return { ok: false, error: 'stale_origin' };
    let report: Report;
    try { report = projectReport(request.report); }
    catch { return { ok: false, error: 'invalid_report' }; }
    const clear = request.clearFinding === true;
    if ((clear && report.finding) || (!clear && !Object.keys(report).length)) return { ok: false, error: 'invalid_report' };
    if (report.quote && !hasQuote(report.quote, origin)) return { ok: false, error: 'quote_not_in_origin' };
    // Only explicitly supplied fields change. An old client writing --problem
    // cannot replace either the observed signal or the confirmed finding.
    const next = { ...summary, ...report };
    if (!next.signal && !next.problem) return { ok: false, error: 'missing_signal' };
    if (clear) delete next.finding;
    publish(files, meta, 'summary.json', next);
    return { ok: true };
  });
}

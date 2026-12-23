import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, realpathSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { findOncallChat, type BotConfig } from '../bot-registry.js';
import type { Session } from '../types.js';
import { readBoundedFileSync } from '../utils/bounded-file.js';
import {
  hasExplicitOncallMetaMarker, hasTraceRecordingConfigured, resolveStoredTraceMode, type TraceDisplayMode,
} from '../utils/trace-group-regex.js';
import { reverseTraceEvents } from './oncall-trace-events.js';
import { maxArtifactBytes, traceLabel } from './oncall-trace-artifact.js';
import { parseBytedcliTrace } from './oncall-trace-bytedcli.js';
import { hasManualSessionTitle } from '../core/session-title-content.js';
import { readTraceOrigin, readTraceSummary, type Report, type Signal } from './oncall-trace-report.js';
import { stripUrlCredentials } from './oncall-trace-repo.js';
import { validateOncallTraceDir, withStoredOncallTrace, type OncallTraceMeta } from './oncall-trace.js';
import type { ProtectedResultStore } from './protected-result-store.js';

export interface TraceRow {
  sessionId: string;
  chatId: string;
  chatType?: 'group' | 'p2p';
  chatName: string;
  traceMode?: TraceDisplayMode;
  status?: 'active' | 'closed' | 'unknown';
  skills?: string[];
  topic?: string;
  signal?: string;
  problem?: string;
  createdAt: string;
  restricted: boolean;
  turnCount: number;
  bytes?: number;
}
type TraceSkill = { name: string; hash?: string };
export interface TraceDetail {
  row: TraceRow;
  origin?: Signal[];
  summary?: Report;
  closedAt: string | null;
  cli: string;
  model?: string;
  workingDir?: string;
  path: string;
  snapshotAt?: string;
  repos: { root: string; remote?: string; branch?: string; head?: string; dirty?: boolean }[];
  skills: TraceSkill[];
  userSkills: TraceSkill[];
  partial: boolean;
}
export interface TraceList { rows: TraceRow[]; partial: boolean; bytes: number; sizePartial: boolean }

type Stored = Parameters<typeof withStoredOncallTrace>[1] & Pick<Session, 'larkAppId' | 'closedAt'
  | 'titleSource' | 'nativeSessionTitleUserDefined' | 'cliTitleNativeSessionId' | 'cliAutoTitle'>;
type Location = { dir: string; path: string };

const managed = {
  followups: /^[a-f0-9]{64}\.json$/,
  changes: /^[a-f0-9]{64}\.json$/,
  bytedcli: /^[a-f0-9]{32}-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.json$/,
  inputs: /^[\w-]{1,80}\.json$/,
  tools: /^[\w-]{1,80}-(?:\d{3,4}|index-[a-f0-9]{32})\.json$/,
  skills: /^[a-f0-9]{64}\.json$/,
  versions: /^(?:repo-)?[a-f0-9]{32}\.json$/,
};
function openFile(files: Location, name: string) {
  const fd = openSync(join(files.dir, name), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    const actual = process.platform === 'linux' ? '/proc/self/fd/' + fd : join(files.dir, name);
    const entry = lstatSync(join(files.dir, name));
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== entry.ino || stat.dev !== entry.dev ||
      realpathSync(actual) !== join(files.path, name)) throw new Error('trace_file_changed');
    return fd;
  } catch (err) { closeSync(fd); throw err; }
}

function label(value: unknown, limit = 200): string | undefined {
  return typeof value === 'string' ? traceLabel(value.trim(), limit) || undefined : undefined;
}

// A session's initial title can be its entire first prompt. Use only an
// explicit title or a CLI title associated with the current native session.
function topicName(session: Stored): string | undefined {
  if (session.scope !== 'thread') return;
  if (hasManualSessionTitle(session)) return label(session.title);
  if (session.cliSessionId && session.cliTitleNativeSessionId === session.cliSessionId) {
    return label(session.cliAutoTitle) || (session.titleSource === 'cli' ? label(session.title) : undefined);
  }
}

function skillVersions(value: unknown): TraceSkill[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 500).flatMap(item => {
    const name = label(item?.name);
    const hash = item?.dirSha256 ?? item?.fileSha256 ?? item?.sha256;
    return name ? [{ name, hash: typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash) ? hash : undefined }] : [];
  });
}

// Read only the version snapshot of the last CLI launch. Never serialize
// arbitrary manifest fields or consult a possibly changed checkout.
function traceEnvironment(files: Location, row: TraceRow, meta: OncallTraceMeta): TraceDetail {
  const snapshot = meta.startVersions;
  const detail: TraceDetail = {
    row, closedAt: meta.closedAt, cli: label(meta.cliId) ?? '', model: label(meta.model),
    workingDir: label(meta.workingDir, 4096), path: files.path, snapshotAt: snapshot?.at,
    partial: !snapshot, skills: skillVersions(meta.loadedSkills), userSkills: [], repos: [],
  };
  let repos: unknown = snapshot?.repos;
  if (snapshot) {
    try {
      const name = snapshot.versionsFile;
      if (!/^versions\/[a-f0-9]{32}\.json$/.test(name)) throw new Error('invalid_manifest');
      const fd = openFile(files, name);
      try {
        const bytes = readBoundedFileSync(fd, maxArtifactBytes);
        if (!bytes || createHash('sha256').update(bytes).digest('hex').slice(0, 32) !== name.slice(9, 41))
          throw new Error('invalid_manifest');
        const manifest = JSON.parse(bytes.toString());
        if (manifest?.schemaVersion !== 1) throw new Error('invalid_manifest');
        if (Array.isArray(manifest.repos)) repos = manifest.repos;
        const skills = skillVersions(manifest.skills);
        if (skills.length) detail.skills = skills;
        detail.userSkills = skillVersions(manifest.userSkills);
      } finally { closeSync(fd); }
    } catch { detail.partial = true; }
  }
  if (Array.isArray(repos)) {
    for (const repo of repos.slice(0, 16)) {
      const root = label(repo?.root, 4096);
      if (!root) continue;
      const remote = typeof repo.remote === 'string' ? stripUrlCredentials(repo.remote) : undefined;
      detail.repos.push({
        root, remote: label(remote, 1024), branch: label(repo.branch),
        head: typeof repo.head === 'string' && /^[0-9a-f]{40,64}$/.test(repo.head) ? repo.head : undefined,
        dirty: !repo.incomplete && typeof repo.dirty === 'boolean' ? repo.dirty : undefined,
      });
    }
  }
  return detail;
}

/** Only known writer outputs count toward usage or qualify for removal.
 * Unknown files, links and nested directories are never traversed. */
function inventory(files: Location, limit: number) {
  const items: string[] = [];
  let bytes = 0;
  function add(name: string) {
    const path = join(files.dir, name);
    const entry = lstatSync(path);
    if (!entry.isFile() || entry.nlink !== 1 || realpathSync(path) !== join(files.path, name)) throw new Error('invalid_trace_file');
    items.push(name);
    bytes += entry.size;
  }
  add('meta.json');
  for (const name of ['origin.json', 'summary.json']) {
    try { add(name); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
  }
  try { add('events.jsonl'); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
  for (const [group, pattern] of Object.entries(managed)) {
    const dir = join(files.dir, group);
    try {
      if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== join(files.path, group)) throw new Error('invalid_trace_dir');
    } catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue; throw err; }
    const handle = opendirSync(dir);
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        if (--limit < 0) throw new Error('trace_too_large');
        if (entry.isFile() && pattern.test(entry.name)) add(join(group, entry.name));
      }
    } finally { handle.closeSync(); }
  }
  return { items, bytes };
}

export async function readOncallTraces(
  bot: BotConfig, sessions: Stored[], protection: Pick<ProtectedResultStore, 'sessionHasProtection'>,
  target?: string,
): Promise<TraceList | TraceDetail | undefined> {
  const list: TraceList = { rows: [], partial: false, bytes: 0, sizePartial: false };
  const settings = bot.defaultOncall;
  if (!hasTraceRecordingConfigured(settings)) return target ? undefined : list;
  const root = validateOncallTraceDir(settings.traceDir);
  if (!root.ok) throw new Error(root.error);
  const candidates = sessions.filter(s => s.oncallTraceDir && (s.chatType === 'group' || s.chatType === 'p2p')
    && (!s.larkAppId || s.larkAppId === bot.larkAppId)
    && (!target || target === s.sessionId) && dirname(dirname(s.oncallTraceDir)) === root.resolvedPath)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  let fileLimit = 10000;
  for (const [n, session] of candidates.entries()) {
    if (n >= 500) { list.partial = list.sizePartial = true; break; }
    if (n) await yieldTurn();
    try {
      const detail = withStoredOncallTrace(bot, session, root.resolvedPath, (files, meta) => {
        if (meta.expired) return;
        const hidden = bot.protectedResults || session.protectedResults || protection.sessionHasProtection(bot.larkAppId, session.sessionId);
        const traceMode: TraceDisplayMode = resolveStoredTraceMode({
          traceMode: meta.traceMode,
          mode: (meta as { mode?: unknown }).mode,
          chatType: meta.chatType ?? session.chatType,
          scope: meta.scope ?? session.scope,
          isBoundOncallChat: (meta.chatType ?? session.chatType) === 'group' && !!findOncallChat(bot.larkAppId, session.chatId),
          hasExplicitOncallMarker: hasExplicitOncallMetaMarker(meta as unknown as Record<string, unknown>),
        });
        const skills = hidden ? undefined : Array.from(new Set(skillVersions(meta.loadedSkills).map(item => item.name))).slice(0, 64);
        const row: TraceRow = {
          sessionId: session.sessionId, chatId: session.chatId,
          chatType: meta.chatType === 'p2p' || meta.chatType === 'group' ? meta.chatType : session.chatType,
          chatName: label(meta.chatName || session.chatDisplayName) || session.chatId,
          traceMode,
          status: meta.status === 'closed' ? 'closed' : meta.status === 'active' ? 'active' : 'unknown',
          ...(skills?.length ? { skills } : {}),
          topic: hidden ? undefined : topicName(session), createdAt: meta.createdAt,
          restricted: hidden, turnCount: meta.turnCount,
        };
        if (target && hidden) return;
        if (fileLimit > 0) {
          try {
            const usage = inventory(files, Math.min(target ? 10000 : 2000, fileLimit));
            row.bytes = usage.bytes;
            list.bytes += usage.bytes;
            fileLimit -= usage.items.length;
          } catch { list.sizePartial = true; }
        } else list.sizePartial = true;
        let summary: Report | undefined;
        if (!hidden) {
          try {
            summary = readTraceSummary(files, meta);
            if (summary?.signal) row.signal = label(summary.signal, 360);
            else if (summary?.problem) row.problem = label(summary.problem, 360);
          } catch { list.partial = true; }
        }
        if (target) {
          const detail = traceEnvironment(files, row, meta);
          try { detail.origin = readTraceOrigin(files, meta); }
          catch { detail.partial = true; }
          if (summary) detail.summary = summary;
          return detail;
        }
        list.rows.push(row);
      });
      if (target) return detail;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') list.partial = list.sizePartial = true;
    }
  }
  if (target) return;
  // An earlier row can become protected while the scan yields for later sessions.
  for (const row of list.rows) {
    if (!row.restricted && (row.signal || row.problem || row.topic || row.skills?.length)
      && (bot.protectedResults || protection.sessionHasProtection(bot.larkAppId, row.sessionId))) {
      delete row.signal;
      delete row.problem;
      delete row.topic;
      delete row.skills;
      row.restricted = true;
    }
  }
  list.rows.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return list;
}

// The CLI can write here too. A filename alone does not prove ownership.
function isTraceArtifact(files: Location, name: string): boolean {
  const fd = openFile(files, name);
  try {
    const bytes = readBoundedFileSync(fd, maxArtifactBytes);
    if (!bytes) return false;
    const [group, leaf] = name.split('/');
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (group === 'skills' || group === 'changes' || group === 'followups') return leaf === digest + '.json';
    if (group === 'versions' && leaf === digest.slice(0, 32) + '.json') return true;
    let data;
    try { data = JSON.parse(bytes.toString()); } catch { return false; }
    if (data?.schemaVersion !== 1) return false;
    if (group === 'versions') return leaf.startsWith('repo-') && Array.isArray(data.repos);
    if (group === 'bytedcli') return typeof data.turnId === 'string' && !!parseBytedcliTrace(data);
    if (group === 'tools' && Array.isArray(data.toolFiles)) {
      const hash = createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 32);
      return typeof data.turnId === 'string' && leaf.endsWith('-index-' + hash + '.json');
    }
    if (typeof data.turnId !== 'string' || typeof data.truncated !== 'boolean' || !Number.isFinite(Date.parse(data.at))) return false;
    if (group === 'inputs') return typeof data.text === 'string' && ['dispatch', 'transcript'].includes(data.source);
    return group === 'tools' && (data.callId === undefined || typeof data.callId === 'string') && typeof data.toolName === 'string' &&
      leaf.endsWith('-' + String(data.seq).padStart(3, '0') + '.json');
  } finally { closeSync(fd); }
}

// Match the terminal record to the locked archive before deleting anything.
function matchingClose(files: Location, closedAt: string) {
  const fd = openFile(files, 'events.jsonl');
  try {
    for (const event of reverseTraceEvents(fd)) {
      if (event?.type === 'feedback' || event?.type === 'thread_followup' || event?.type === 'chat_followup') continue;
      return event?.type === 'session_closed' && event.at === closedAt;
    }
    return false;
  } finally { closeSync(fd); }
}

/** Explicit opt-in only. Check the durable session AND archive close time
 * under the writer lock. A failed pass leaves meta intact for the next pass. */
export async function expireOncallTraces(
  bot: BotConfig, sessions: Stored[], fresh: (id: string) => Stored | undefined, now: number,
) {
  const settings = bot.defaultOncall;
  const days = settings?.traceRetentionDays;
  if (!hasTraceRecordingConfigured(settings) || !days || ![7, 30, 90].includes(days)) return;
  const root = validateOncallTraceDir(settings.traceDir);
  if (!root.ok) return;
  const configuredDir = settings.traceDir;
  const cutoff = now - days * 86400000;
  const closed = (s?: Stored) => s?.status === 'closed' && s.closedAt && Date.parse(s.closedAt) <= cutoff;
  for (const session of sessions) {
    if (!closed(session) || !session.oncallTraceDir || dirname(dirname(session.oncallTraceDir)) !== root.resolvedPath ||
        (session.chatType !== 'group' && session.chatType !== 'p2p') || session.larkAppId && session.larkAppId !== bot.larkAppId) continue;
    await yieldTurn();
    if (settings !== bot.defaultOncall || !hasTraceRecordingConfigured(settings)
      || settings.traceDir !== configuredDir || settings.traceRetentionDays !== days) break;
    try {
      withStoredOncallTrace(bot, session, root.resolvedPath, (files, meta) => {
        if (meta.expired || meta.status !== 'closed' || !meta.closedAt || !(Date.parse(meta.closedAt) <= cutoff)) return false;
        const row = fresh(session.sessionId);
        if (!closed(row) || row?.oncallTraceDir !== files.path || row.chatId !== session.chatId) return false;
        const { items } = inventory(files, 10000);
        if (items.includes('events.jsonl') && !matchingClose(files, meta.closedAt)) return false;
        for (const name of items.reverse()) {
          if (name === 'meta.json') continue;
          if (name === 'origin.json' || name === 'summary.json') {
            try {
              if (!(name === 'origin.json' ? readTraceOrigin(files, meta) : readTraceSummary(files, meta))) continue;
            } catch { continue; } // Preserve unrelated files with colliding names.
          } else if (name !== 'events.jsonl' && !isTraceArtifact(files, name)) continue;
          const path = join(files.dir, name);
          if (realpathSync(path) !== join(files.path, name)) throw new Error('trace_changed');
          unlinkSync(path);
        }
        return true;
      }, true);
    } catch { /* Changed identity, busy lock or partial cleanup. Retry next pass. */ }
  }
}

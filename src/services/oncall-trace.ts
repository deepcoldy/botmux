import { createHash } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, ftruncateSync, lstatSync,
  mkdirSync, openSync, readSync, realpathSync, statSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { findOncallChat, type BotConfig } from '../bot-registry.js';
import { config } from '../config.js';
import { turnFinishedStatus, type TurnFinishedTerminalStatus } from '../core/turn-finished-event.js';
import { readSkillFrontmatter } from '../core/skills/frontmatter.js';
import { directSkillNames, packIdsInPolicy } from '../core/skills/references.js';
import type { Session } from '../types.js';
import { atomicWriteFileAtSync, atomicWriteFileSync } from '../utils/atomic-write.js';
import { readBoundedFileSync } from '../utils/bounded-file.js';
import { FileLockTimeoutError, withFileLockSync } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';
import { expandHomePath } from '../utils/working-dir.js';
import { buildSafeInsightConversation } from './insight/report.js';
import { scrubSecrets } from './insight/scrub.js';
import type { InsightConversationMessage } from './insight/types.js';
import { improvementSkillCandidates } from './oncall-improvement/apply.js';
import { oncallTraceLockDirectory } from './project-authority-paths.js';
import type { ProtectedResultStore } from './protected-result-store.js';
import { readSkillPackRegistry } from './skill-pack-store.js';
import { readSkillRegistry } from './skill-registry-store.js';
import { resolveSessionTranscriptPath } from './transcript-resolver.js';

export { suggestOncallTraceDir } from '../utils/oncall-trace-path.js';

export interface OncallTraceMeta {
  schemaVersion: 1;
  sessionId: string;
  larkAppId: string;
  cliId: string;
  model?: string;
  chatId: string;
  chatName?: string;
  rootMessageId?: string;
  scope?: string;
  workingDir?: string;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  status: 'active' | 'closed';
  turnCount: number;
  /** Serialized [turnId, dispatchAttempt] keys, newest 200. */
  recordedTurnIds: string[];
  loadedSkills: Array<{ name: string; path: string; sha256: string }>;
}

type TraceDirValidation = { ok: true; resolvedPath: string } | { ok: false; error: string };
type MessageCursor = { transcript: string; offset: number; prefixSha256?: string };
type TraceProgress = Pick<OncallTraceMeta, 'status' | 'updatedAt' | 'closedAt' | 'turnCount' | 'recordedTurnIds'
  | 'cliId' | 'model' | 'workingDir'>
  & { messageCursor?: MessageCursor };
type DiskMeta = OncallTraceMeta & {
  messageCursor?: MessageCursor;
  // The checkpoint is enough to reconcile a crashed append without copying any
  // message body into meta.json or rescanning the entire events file.
  pendingAppend?: { offset: number; bytes: number; sha256: string; progress: TraceProgress };
};

type TraceSession = Pick<Session, 'sessionId' | 'chatId' | 'chatType' | 'chatDisplayName' | 'title'
  | 'createdAt' | 'rootMessageId' | 'scope' | 'workingDir' | 'cliId' | 'cliSessionId'
  | 'cliLaunchSnapshot' | 'model' | 'protectedResults' | 'oncallTraceDir' | 'oncallTraceRoot' | 'status'>;
type Protection = Pick<ProtectedResultStore, 'sessionHasProtection'>;
type TraceContext = {
  bot: BotConfig;
  session: TraceSession;
  now?: Date;
};
type TraceTurn = {
  turnId: string;
  dispatchAttempt?: number;
  status: TurnFinishedTerminalStatus;
  senderOpenId?: string;
};

const maxEventBytes = 64 * 1024;
const maxMetaBytes = 512 * 1024;
const maxSkillBytes = 64 * 1024;
const maxTraceTranscriptBytes = 2 * 1024 * 1024;
const maxRecordedTurns = 200;
const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const pendingTraceWrites = new Map<string, Promise<unknown>>();

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function invalidRoot(path: string): boolean {
  return path === sep || path.split(sep).includes('.git');
}

export function validateOncallTraceDir(raw: string, opts?: { createIfMissing?: boolean }): TraceDirValidation {
  const input = raw.trim();
  const expanded = input.startsWith('~/') ? expandHomePath(input) : input;
  if (!isAbsolute(expanded) || expanded.includes('\0') || expanded.split(sep).includes('.git')) {
    return { ok: false, error: 'invalid_trace_dir' };
  }
  const target = normalize(expanded).replace(/\/+$/, '') || sep;
  if (invalidRoot(target)) return { ok: false, error: 'invalid_trace_dir' };

  try {
    let ancestor = target;
    for (;;) {
      try {
        // lstat distinguishes a missing leaf from a dangling symlink. Do not
        // treat the latter as a directory we are allowed to create.
        lstatSync(ancestor);
        break;
      } catch (error) {
        if (!isMissing(error)) throw error;
        ancestor = dirname(ancestor);
      }
    }
    const canonical = realpathSync(ancestor);
    if (!statSync(canonical).isDirectory()) return { ok: false, error: 'traceDir_not_directory' };
    if (canonical.split(sep).includes('.git')) return { ok: false, error: 'invalid_trace_dir' };
    if (ancestor === target) {
      return invalidRoot(canonical)
        ? { ok: false, error: 'invalid_trace_dir' }
        : { ok: true, resolvedPath: canonical };
    }
    if (opts?.createIfMissing !== true) return { ok: false, error: 'traceDir_not_found' };

    const destination = join(canonical, relative(ancestor, target));
    mkdirSync(destination, { recursive: true, mode: 0o700 });
    const resolvedPath = realpathSync(destination);
    if (resolvedPath !== destination || invalidRoot(resolvedPath) || !statSync(resolvedPath).isDirectory()) {
      return { ok: false, error: 'invalid_trace_dir' };
    }
    return { ok: true, resolvedPath };
  } catch (error) {
    return { ok: false, error: isMissing(error) ? 'invalid_trace_dir' : 'traceDir_unavailable' };
  }
}

export function isOncallTraceEligible(bot: BotConfig, session: Pick<Session, 'chatId' | 'chatType'>): boolean {
  return bot.defaultOncall?.enabled === true && !!bot.defaultOncall.traceDir?.trim()
    && session.chatType === 'group' && !!findOncallChat(bot.larkAppId, session.chatId);
}

function traceRoot(bot: BotConfig): string {
  const result = validateOncallTraceDir(bot.defaultOncall?.traceDir ?? '');
  if (!result.ok) throw new Error(result.error);
  return result.resolvedPath;
}

function sessionTraceRoot(bot: BotConfig, session: TraceSession): string {
  if (!session.oncallTraceDir) return traceRoot(bot);
  // Rows allocated before oncallTraceRoot existed still carry the canonical
  // <root>/<day>/<session> directory. Recover that root instead of stranding
  // them when the operator later chooses a different root for new sessions.
  const root = session.oncallTraceRoot ?? dirname(dirname(session.oncallTraceDir));
  if (dirname(dirname(session.oncallTraceDir)) !== root || invalidRoot(root) || realpathSync(root) !== root) {
    throw new Error('invalid_persisted_trace_root');
  }
  return root;
}

function sha256(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function scrubTraceText(value: string): string {
  return scrubSecrets(value.replace(/\b(?:Bearer|Basic)\s+[\w.+/=:-]{8,}/gi, '<redacted>')
    .replace(/\b[ut]-[\w-]{12,}\b/g, '<redacted>'));
}

function warn(operation: string, error: unknown): void {
  // File/parser exceptions can embed path components or document contents.
  const code = (error as NodeJS.ErrnoException)?.code;
  logger.warn(`[oncall-trace] WARN ${operation}${code ? ` (${code})` : ''}`);
}

function traceAttempt<T>(operation: string, action: () => T): T | undefined {
  try { return action(); } catch (error) { warn(operation, error); return undefined; }
}

function isBelow(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function checkTraceDirectory(root: string, path: string): void {
  if (!isAbsolute(path) || normalize(path) !== path || !isBelow(root, path)
    || invalidRoot(path) || realpathSync(path) !== path || !statSync(path).isDirectory()) {
    throw new Error('invalid_session_trace_directory');
  }
}

type TraceFiles = { dir: string; fd?: number };

function withTraceFiles<T>(root: string, path: string, operation: (files: TraceFiles) => T): T {
  checkTraceDirectory(root, path);
  if (process.platform !== 'linux') return operation({ dir: path });
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const dir = `/proc/self/fd/${fd}`;
  try {
    // Anchor file operations to the validated directory even if a CLI swaps
    // out a leaf or a parent path between the check and the actual write.
    if (realpathSync(dir) !== path) throw new Error('session_trace_directory_changed');
    return operation({ dir, fd });
  } finally { closeSync(fd); }
}

function traceLockTarget(bot: BotConfig, session: TraceSession): string {
  // Keep host-owned coordination files outside the artifact directory that
  // the sandbox grants to the CLI.
  const dir = oncallTraceLockDirectory(config.session.dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = sha256(Buffer.from(JSON.stringify([bot.larkAppId, session.sessionId])));
  return join(dir, key);
}

async function withQueuedTraceLock<T>(target: string, operation: () => T): Promise<T> {
  const previous = pendingTraceWrites.get(target);
  const pending = (async () => {
    await previous?.catch(() => {});
    const deadline = performance.now() + 5_000;
    for (;;) {
      try {
        return withFileLockSync(target, operation, { maxWaitMs: 0 });
      } catch (error) {
        if (!(error instanceof FileLockTimeoutError) || performance.now() >= deadline) throw error;
      }
      // Yield the daemon event loop while another process owns the lock.
      await delay(25);
    }
  })();
  pendingTraceWrites.set(target, pending);
  try { return await pending; }
  finally { if (pendingTraceWrites.get(target) === pending) pendingTraceWrites.delete(target); }
}

function openTraceFile(path: string, flags: number): number {
  const fd = openSync(path, flags | noFollow, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('invalid_session_trace_file');
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function readMeta(files: TraceFiles, bot: BotConfig, session: TraceSession): DiskMeta {
  const fd = openTraceFile(join(files.dir, 'meta.json'), constants.O_RDONLY);
  try {
    const data = readBoundedFileSync(fd, maxMetaBytes);
    if (!data) throw new Error('session_trace_meta_too_large');
    const meta: DiskMeta = JSON.parse(data.toString('utf8'));
    if (meta.schemaVersion !== 1 || meta.sessionId !== session.sessionId || meta.larkAppId !== bot.larkAppId
      || meta.chatId !== session.chatId) throw new Error('session_trace_identity_mismatch');
    return meta;
  } finally { closeSync(fd); }
}

function writeMeta(files: TraceFiles, meta: DiskMeta): void {
  const data = JSON.stringify(meta, null, 2) + '\n';
  if (Buffer.byteLength(data) > maxMetaBytes) throw new Error('session_trace_meta_too_large');
  const opts = { mode: 0o600, durable: true, followTargetSymlink: false };
  if (files.fd === undefined) atomicWriteFileSync(join(files.dir, 'meta.json'), data, opts);
  else atomicWriteFileAtSync(files.fd, 'meta.json', data, opts);
}

function snapshotSkills(bot: BotConfig, workingDir: string | undefined, cliId: BotConfig['cliId']): OncallTraceMeta['loadedSkills'] {
  const bound = bot.oncallSelfImprovement?.skillPaths ?? [];
  const selected = new Set(directSkillNames(bot.skills));
  const packIds = packIdsInPolicy(bot.skills);
  if (packIds.length) {
    const { packs } = readSkillPackRegistry();
    for (const id of packIds) {
      for (const name of directSkillNames(packs[id])) selected.add(name);
    }
  }
  const candidates = improvementSkillCandidates(workingDir, { cliId, includeUserSkills: selected.size > 0 });
  const chosen = candidates.filter(candidate => candidate.scope === 'project' || selected.has(candidate.name));
  for (const path of bound) chosen.push({ name: basename(dirname(path)), path });
  if (selected.size) {
    for (const skill of Object.values(readSkillRegistry().skills)) {
      if (selected.has(skill.name)) chosen.push({ name: skill.name, path: join(skill.rootDir, skill.entrypoint) });
    }
  }

  const skills = new Map<string, OncallTraceMeta['loadedSkills'][number]>();
  for (const candidate of chosen) {
    try {
      const path = realpathSync(candidate.path);
      if (skills.has(path)) continue;
      const fd = openTraceFile(path, constants.O_RDONLY);
      try {
        const content = readBoundedFileSync(fd, maxSkillBytes);
        if (!content) continue;
        const name = readSkillFrontmatter(content.toString('utf8')).name || candidate.name;
        skills.set(path, { name, path, sha256: sha256(content) });
      } finally { closeSync(fd); }
    } catch { /* One unavailable skill must not hide the rest of the snapshot. */ }
  }
  return [...skills.values()];
}

function isProtected(bot: BotConfig, session: TraceSession, protection: Protection): boolean {
  return session.protectedResults === true || protection.sessionHasProtection(bot.larkAppId, session.sessionId);
}

function sessionTracePath(root: string, session: TraceSession, title: string, now: Date): string {
  const created = new Date(session.createdAt);
  const time = Number.isNaN(created.getTime()) ? now : created;
  const pad = (part: number) => String(part).padStart(2, '0');
  const day = `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`;
  const clock = [time.getHours(), time.getMinutes(), time.getSeconds()].map(pad).join('');
  const clean = (value: string) => scrubTraceText(value).replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-').replace(/^-|-$/g, '');
  const slug = Array.from(clean(title)).slice(0, 32).join('') || `chat-${clean(session.chatId.slice(-6))}`;
  const id = session.sessionId.slice(0, 8).replace(/[^A-Za-z0-9_-]/g, '_');
  return join(root, day, `${clock}-${slug}-${id}`);
}

export function ensureSessionOncallTraceDir({
  bot, session, protection, now = new Date(), cliId = session.cliId ?? bot.cliId,
  model = session.model ?? bot.model, workingDir = session.workingDir, stillActive,
}: TraceContext & {
  protection: Protection; cliId?: BotConfig['cliId']; model?: string; workingDir?: string; stillActive?: () => boolean;
}): string | undefined {
  return traceAttempt('prepare session directory', () => {
    if (session.status === 'closed' || !isOncallTraceEligible(bot, session)) return undefined;
    const root = sessionTraceRoot(bot, session);
    const path = session.oncallTraceDir ?? sessionTracePath(
      root, session, session.chatDisplayName || (isProtected(bot, session, protection) ? '' : session.title), now,
    );
    if (!session.oncallTraceDir) {
      const day = dirname(path);
      mkdirSync(day, { recursive: true, mode: 0o700 });
      checkTraceDirectory(root, day);
      mkdirSync(path, { recursive: true, mode: 0o700 });
    }

    const target = traceLockTarget(bot, session);
    const prepare = () => withTraceFiles(root, path, files => {
      let meta: DiskMeta;
      try {
        meta = readMeta(files, bot, session);
      } catch (error) {
        if (session.oncallTraceDir || !isMissing(error)) throw error;
        const at = now.toISOString();
        meta = {
          schemaVersion: 1,
          sessionId: session.sessionId,
          larkAppId: bot.larkAppId,
          cliId,
          model,
          chatId: session.chatId,
          chatName: session.chatDisplayName ? scrubTraceText(session.chatDisplayName) : undefined,
          rootMessageId: session.rootMessageId,
          scope: session.scope,
          workingDir,
          createdAt: session.createdAt || at,
          updatedAt: at,
          closedAt: null,
          status: 'active',
          turnCount: 0,
          recordedTurnIds: [],
          loadedSkills: snapshotSkills(bot, workingDir, cliId),
        };
        writeMeta(files, meta);
        return path;
      }
      if (meta.pendingAppend) {
        const pending = meta;
        withEventFile(join(files.dir, 'events.jsonl'), fd => { meta = reconcileAppend(files, fd, pending); });
      }
      // An explicit resume can reactivate a closed BotMux session under the
      // same ID. Keep its directory and history and reset the active metadata.
      if (meta.status === 'closed' && stillActive && !stillActive()) return undefined;
      const loadedSkills = snapshotSkills(bot, workingDir, cliId);
      if (meta.status === 'closed' || meta.cliId !== cliId || meta.model !== model || meta.workingDir !== workingDir
        || JSON.stringify(meta.loadedSkills) !== JSON.stringify(loadedSkills)) {
        writeMeta(files, {
          ...meta, cliId, model, workingDir, loadedSkills, status: 'active', closedAt: null, updatedAt: now.toISOString(),
        });
      }
      return path;
    });
    try { return withFileLockSync(target, prepare, { maxWaitMs: 0 }); }
    catch (error) {
      if (!(error instanceof FileLockTimeoutError) || !session.oncallTraceDir) throw error;
      // Reuse the durable directory without stalling launch. Queue metadata
      // refresh/reactivation ahead of upcoming turns, including when the
      // current writer is about to finalize a close.
      withTraceFiles(root, path, files => readMeta(files, bot, session));
      void withQueuedTraceLock(target, () => {
        if (session.status !== 'active' || stillActive && !stillActive() || !isOncallTraceEligible(bot, session)) return;
        prepare();
      }).catch(error => warn('refresh session directory', error));
      return path;
    }
  });
}

function reconcileAppend(files: TraceFiles, fd: number, meta: DiskMeta): DiskMeta {
  const { pendingAppend: pending, ...previous } = meta;
  if (!pending) return meta;
  const size = fstatSync(fd).size;
  if (size < pending.offset || size > pending.offset + pending.bytes
    || pending.bytes < 1 || pending.bytes > maxEventBytes) throw new Error('session_trace_events_changed');
  let recovered: DiskMeta = previous;
  if (size === pending.offset + pending.bytes) {
    const data = Buffer.alloc(pending.bytes);
    if (readSync(fd, data, 0, data.length, pending.offset) !== data.length || sha256(data) !== pending.sha256) {
      throw new Error('session_trace_events_changed');
    }
    recovered = { ...previous, ...pending.progress };
  } else if (size > pending.offset) {
    // Only an incomplete record is removed. All completed history stays intact.
    ftruncateSync(fd, pending.offset);
  }
  fsyncSync(fd);
  writeMeta(files, recovered);
  return recovered;
}

function appendEvent(files: TraceFiles, fd: number, meta: DiskMeta, event: string, progress: TraceProgress): void {
  const data = Buffer.from(event + '\n');
  if (data.length > maxEventBytes) throw new Error('session_trace_event_too_large');
  const pendingAppend = { offset: fstatSync(fd).size, bytes: data.length, sha256: sha256(data), progress };
  writeMeta(files, { ...meta, pendingAppend });
  writeFileSync(fd, data);
  fsyncSync(fd);
  writeMeta(files, { ...meta, ...progress });
}

function withEventFile(path: string, operation: (fd: number) => void): void {
  const fd = openTraceFile(path, constants.O_CREAT | constants.O_RDWR | constants.O_APPEND);
  try {
    fchmodSync(fd, 0o600);
    operation(fd);
  } finally { closeSync(fd); }
}

function encodeSafeEvent(value: object): string {
  return JSON.stringify(value, (_key, item: unknown) => typeof item === 'string' ? scrubTraceText(item) : item);
}

function stableMessageSha256(message: InsightConversationMessage): string {
  // Insight recomputes retry tags, severity, diagnostics and completion context
  // from the WHOLE transcript. Anchor only source-stable identity and intent so
  // an ordinary append cannot retroactively invalidate an already-written turn.
  return sha256(Buffer.from(JSON.stringify([
    message.id, message.text, message.event?.kind, message.event?.intent,
  ])));
}

const emptyPrefixSha256 = 'oncall-trace-prefix-v1';
function stablePrefixSha256(messages: readonly InsightConversationMessage[], seed = emptyPrefixSha256): string {
  let hash = seed;
  for (const message of messages) hash = sha256(Buffer.from(`${hash}:${stableMessageSha256(message)}`));
  return hash;
}

function encodeTurn(
  header: object, delta: object, messages: InsightConversationMessage[], hasMore: boolean,
): { event: string; encodedCount: number } {
  const prefix = encodeSafeEvent({ ...header, conversationDelta: delta }).slice(0, -2) + ',"messages":[';
  const fromOffset = (delta as { fromOffset: number }).fromOffset;
  const suffix = (throughOffset: number, truncated: boolean) =>
    `],"throughOffset":${throughOffset}${truncated ? ',"truncated":true' : ''}}}`;
  // Reserve the longest possible suffix up front. throughOffset lives after the
  // message array so its final value can reflect exactly what was encoded.
  const limit = maxEventBytes - Buffer.byteLength(suffix(fromOffset + messages.length, true)) - 1;
  const entries: string[] = [];
  let bytes = Buffer.byteLength(prefix);
  for (const message of messages) {
    if (entries.length >= 200) break;
    const encoded = encodeSafeEvent(message);
    bytes += Buffer.byteLength(encoded) + Number(entries.length > 0);
    if (bytes > limit) break;
    entries.push(encoded);
  }
  const truncated = hasMore || entries.length < messages.length;
  return {
    event: prefix + entries.join(',') + suffix(fromOffset + entries.length, truncated),
    encodedCount: entries.length,
  };
}

export async function recordOncallTraceTurn({
  bot, session, protection, turn, now = new Date(),
}: TraceContext & { protection: Protection; turn: TraceTurn }): Promise<void> {
  try {
    const path = session.oncallTraceDir;
    if (!path || !isOncallTraceEligible(bot, session)) return;
    await withQueuedTraceLock(traceLockTarget(bot, session), () => {
      if (!isOncallTraceEligible(bot, session)) return;
      const redacted = isProtected(bot, session, protection);
      withTraceFiles(sessionTraceRoot(bot, session), path, files => {
        const stored = readMeta(files, bot, session);
        withEventFile(join(files.dir, 'events.jsonl'), fd => {
          const meta = reconcileAppend(files, fd, stored);
          const key = JSON.stringify([turn.turnId, turn.dispatchAttempt ?? null]);
          if (meta.status === 'closed') return;
          const alreadyRecorded = meta.recordedTurnIds.includes(key);
          const at = now.toISOString();
          const { turnId, dispatchAttempt, senderOpenId, status: terminalStatus } = turn;
          const status = turnFinishedStatus(terminalStatus);
          const cliId = session.cliId ?? session.cliLaunchSnapshot?.cliId ?? bot.cliId;
          const model = session.model ?? bot.model;
          const workingDir = session.workingDir ?? meta.workingDir;
          const progressBase: TraceProgress = {
            cliId, model, workingDir,
            status: meta.status, closedAt: meta.closedAt, updatedAt: at,
            turnCount: meta.turnCount + (alreadyRecorded ? 0 : 1),
            recordedTurnIds: alreadyRecorded
              ? meta.recordedTurnIds : [...meta.recordedTurnIds, key].slice(-maxRecordedTurns),
          };
          if (redacted) {
            if (!alreadyRecorded) {
              appendEvent(files, fd, meta,
                encodeSafeEvent({ type: 'turn_redacted', at, turnId, status, terminalStatus, reason: 'protected_results' }),
                { ...progressBase, messageCursor: meta.messageCursor });
            }
            return;
          }

          let cursor = meta.messageCursor;
          let project = workingDir;
          try { if (workingDir) project = realpathSync(expandHomePath(workingDir)); } catch { /* use the selected path */ }
          const query = {
            sessionId: session.sessionId, larkAppId: bot.larkAppId, cliId,
            cliSessionId: session.cliSessionId, cwd: workingDir,
          };
          const resolved = resolveSessionTranscriptPath(query);
          let transcriptPath = resolved?.path ?? project;
          if (resolved) {
            try { transcriptPath = realpathSync(resolved.path); } catch { transcriptPath = resolved.path; }
          }
          const transcript = JSON.stringify([cliId, session.cliSessionId, transcriptPath]);
          let offset = cursor?.transcript === transcript ? cursor.offset : 0;
          const projection = buildSafeInsightConversation(query, {
            offset: 0, limit: 200, maxTranscriptBytes: maxTraceTranscriptBytes,
            transcriptResolution: resolved, returnAll: true,
          });
          let messages = projection.messages;
          let prefixSha256: string | undefined;
          if (offset > 0 && projection.status === 'ok') {
            if (projection.messages.length < offset) {
              if (!projection.partial) offset = 0;
              else {
                // An over-budget projection cannot prove a shorter prefix. Keep
                // the old offset without pretending the file was truncated.
                messages = [];
                prefixSha256 = cursor?.prefixSha256;
              }
            } else {
              const candidate = stablePrefixSha256(projection.messages.slice(0, offset));
              if (cursor?.prefixSha256 !== candidate) offset = 0;
              else {
                prefixSha256 = candidate;
                messages = projection.messages.slice(offset);
              }
            }
          }
          if (offset === 0) messages = projection.messages;
          const observed = projection.status === 'ok' && (!projection.partial || projection.total > offset);
          let currentMeta = meta;
          let wroteBatch = false;
          for (;;) {
            if (messages.length === 0) {
              if (!alreadyRecorded && !wroteBatch) {
                if (observed) cursor = { transcript, offset, ...(prefixSha256 ? { prefixSha256 } : {}) };
                const encoded = encodeTurn(
                  { type: 'turn', at, turnId, dispatchAttempt, status, terminalStatus, senderOpenId },
                  {
                    status: projection.status, ...(projection.partial ? { partial: true } : {}),
                    fromOffset: offset,
                  },
                  [], false,
                );
                appendEvent(files, fd, currentMeta, encoded.event, { ...progressBase, messageCursor: cursor });
              }
              break;
            }
            // Native conversation entries carry native turn indexes, which aren't
            // BotMux settlement IDs. Each batch is an honest transcript delta;
            // only actually encoded entries advance the durable cursor.
            const encoded = encodeTurn(
              { type: 'turn', at, turnId, dispatchAttempt, status, terminalStatus, senderOpenId },
              {
                status: projection.status, ...(projection.partial ? { partial: true } : {}),
                fromOffset: offset,
              },
              messages, false,
            );
            if (encoded.encodedCount < 1) throw new Error('session_trace_message_too_large');
            const consumed = messages.slice(0, encoded.encodedCount);
            offset += encoded.encodedCount;
            prefixSha256 = stablePrefixSha256(consumed, prefixSha256);
            cursor = { transcript, offset, prefixSha256 };
            appendEvent(files, fd, currentMeta, encoded.event, { ...progressBase, messageCursor: cursor });
            currentMeta = { ...currentMeta, ...progressBase, messageCursor: cursor };
            messages = messages.slice(encoded.encodedCount);
            wroteBatch = true;
          }
      });
      });
    });
  } catch (error) { warn('record settled turn', error); }
}

export async function recordOncallTraceClosed({
  bot, session, reason, stillClosed, now = new Date(),
}: TraceContext & { reason: string; stillClosed?: () => boolean }): Promise<void> {
  try {
    const path = session.oncallTraceDir;
    if (!path) return;
    await withQueuedTraceLock(traceLockTarget(bot, session), () => {
      if (stillClosed && !stillClosed()) return;
      withTraceFiles(sessionTraceRoot(bot, session), path, files => {
        const stored = readMeta(files, bot, session);
        withEventFile(join(files.dir, 'events.jsonl'), fd => {
          const meta = reconcileAppend(files, fd, stored);
          if (meta.status === 'closed') return;
          const at = now.toISOString();
          appendEvent(files, fd, meta, encodeSafeEvent({ type: 'session_closed', at, reason }), {
            cliId: meta.cliId, model: meta.model, workingDir: meta.workingDir,
            status: 'closed', closedAt: at, updatedAt: at, turnCount: meta.turnCount,
            recordedTurnIds: meta.recordedTurnIds, messageCursor: meta.messageCursor,
          });
      });
      });
    });
  } catch (error) { warn('record session close', error); }
}

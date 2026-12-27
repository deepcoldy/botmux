import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, ftruncateSync, lstatSync,
  mkdirSync, openSync, readdirSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { findOncallChat, type BotConfig } from '../bot-registry.js';
import { config } from '../config.js';
import { normalizeTraceFollowup } from '../core/oncall-trace-followup.js';
import { turnFinishedStatus, type TurnFinishedTerminalStatus } from '../core/turn-finished-event.js';
import { readSkillFrontmatter } from '../core/skills/frontmatter.js';
import { directSkillNames, packIdsInPolicy } from '../core/skills/references.js';
import type { Session } from '../types.js';
import { getCachedChatName } from '../im/lark/client.js';
import {
  matchesTraceGroupNameRegex, needsGroupNameForTraceScope, resolveEffectiveTraceScope, validateTraceGroupNameRegex, type TraceMode,
} from '../utils/trace-group-regex.js';
import { atomicWriteFileAtSync, atomicWriteFileSync } from '../utils/atomic-write.js';
import { readBoundedFileSync } from '../utils/bounded-file.js';
import { FileLockTimeoutError, withFileLock, withFileLockSync } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';
import { expandHomePath } from '../utils/working-dir.js';
import { buildSafeInsightConversation } from './insight/report.js';
import { scrubSecrets } from './insight/scrub.js';
import type { InsightConversationMessage } from './insight/types.js';
import { improvementSkillCandidates } from './oncall-improvement/apply.js';
import { oncallTraceLockDirectory } from './project-authority-paths.js';
import {
  boundedTraceText, encodeTraceArtifact, maxArtifactBytes, persistTraceArtifact, safeTraceTurnId, traceLabel,
} from './oncall-trace-artifact.js';
import { maxEventBytes, reverseTraceEvents } from './oncall-trace-events.js';
import type { FollowupCursor } from './oncall-trace-followup.js';
import { scrubTraceArtifactText } from './oncall-trace-scrub.js';
import { traceRepoVersions, type TraceRepoVersion } from './oncall-trace-repo.js';
import { hashTraceSkill, type SkillHash } from './oncall-trace-skills.js';
import { botHomeForSessionDataDir, botUsesIsolatedCodexHome } from './codex-isolated-config.js';
import {
  readTranscriptArtifacts, traceTranscriptEnd, traceTranscriptSnapshot, withTraceTranscript,
  type ArtifactCursor, type TranscriptArtifacts,
} from './oncall-trace-transcript.js';
import type { ProtectedResultStore } from './protected-result-store.js';
import { encodeBytedcliTrace, type BytedcliTrace } from './oncall-trace-bytedcli.js';
import { readSkillPackRegistry } from './skill-pack-store.js';
import { readSkillRegistry } from './skill-registry-store.js';
import { resolveSessionTranscriptPath } from './transcript-resolver.js';

import type { ImprovementProposal } from './oncall-improvement/store.js';

export { suggestOncallTraceDir } from '../utils/oncall-trace-path.js';

export interface OncallTraceMeta {
  schemaVersion: 1;
  recordedFeedbackKeys?: string[];
  interruptedFeedbackKeys?: string[];
  threadFollowup?: FollowupCursor;
  chatFollowup?: FollowupCursor;
  /** Never collect replies from before a resume or a settled turn. */
  followupAfter?: string;
  expired?: true;
  retentionBoundary?: true;
  /** Code and Skill versions when the CLI last started, before any turn. */
  startVersions?: { at: string } & TraceVersionsRef;
  sessionId: string;
  larkAppId: string;
  cliId: string;
  cliSessionId?: string;
  transcriptPath?: string;
  model?: string;
  chatId: string;
  chatType?: 'group' | 'p2p';
  chatName?: string;
  traceMode?: TraceMode;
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
  loadedSkills: Array<{ name: string; path: string } & ({ sha256: string } | { skipped: 'too_large' })>;
}

type TraceDirValidation = { ok: true; resolvedPath: string } | { ok: false; error: string };
type MessageCursor = { transcript: string; offset: number; prefixSha256?: string };
type TraceProgress = Pick<OncallTraceMeta, 'recordedFeedbackKeys' | 'interruptedFeedbackKeys' | 'threadFollowup' | 'chatFollowup' | 'followupAfter'
  | 'status' | 'updatedAt' | 'closedAt' | 'turnCount' | 'recordedTurnIds'
  | 'cliId' | 'cliSessionId' | 'transcriptPath' | 'model' | 'workingDir'>
  & TraceCursors;
type TraceCursors = {
  messageCursor?: MessageCursor;
  artifactCursor?: ArtifactCursor;
  protectedGap?: boolean;
  /**
   * A history-bearing archive needs an artifact baseline (legacy #4772 meta,
   * rotated identity, or shrink) but the transcript was unreadable at refresh.
   * Settlement must fail closed (no scan-zero attribution, toolFilesTruncated)
   * until a later refresh establishes a matching checkpoint and clears it.
   */
  artifactBaselineRequired?: boolean;
  /** The first native transcript was verified absent at archive creation. */
  artifactBaselineEmpty?: true;
};
const clearedProgressFields = [
  'cliSessionId', 'transcriptPath', 'model', 'protectedGap', 'artifactCursor', 'artifactBaselineRequired', 'artifactBaselineEmpty',
] as const;

type DiskMeta = OncallTraceMeta & TraceCursors & {
  startVersionsCaptureId?: string;
  // The checkpoint is enough to reconcile a crashed append without copying any
  // message body into meta.json or rescanning the entire events file.
  pendingAppend?: {
    offset: number; bytes: number; sha256: string; progress: TraceProgress;
    cleared?: Array<typeof clearedProgressFields[number]>;
  };
};

type TraceSession = Pick<Session, 'larkAppId' | 'closedAt' | 'lastTurn' | 'sessionId' | 'chatId' | 'chatType' | 'chatDisplayName' | 'title'
  | 'createdAt' | 'rootMessageId' | 'scope' | 'workingDir' | 'cliId' | 'cliSessionId'
  | 'cliLaunchSnapshot' | 'model' | 'protectedResults' | 'oncallTraceDir' | 'oncallTraceRoot' | 'status'>;
type Protection = Pick<ProtectedResultStore, 'sessionHasProtection'>
  & Partial<Pick<ProtectedResultStore, 'withTraceProtectionFence'>>;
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

const maxMetaBytes = 512 * 1024;
const maxSkillBytes = 64 * 1024;
const maxTraceTranscriptBytes = 2 * 1024 * 1024;
const maxRecordedTurns = 200;
const maxUserSkills = 500;
const maxSkillSnapshotBytes = 900 * 1024;
const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const pendingTraceWrites = new Map<string, Promise<unknown>>();
type CapturedInput = ReturnType<typeof boundedTraceText> & { sessionId: string };
const capturedInputs = new Map<string, CapturedInput>();
const maxCapturedInputs = 256;
type CapturedBytedcli = { sessionId: string; entries: Array<{ id: string; encoded: string }>; bytes: number; omitted: number };
const capturedBytedcli = new Map<string, CapturedBytedcli>();
const maxCapturedBytedcliBytes = 64 * 1024 * 1024;
const maxBytedcliBytesPerTurn = 16 * 1024 * 1024;
const maxBytedcliCallsPerTurn = 256;
let capturedBytedcliBytes = 0;

function inputKey(sessionId: string, turnId: string, attempt?: number): string {
  return JSON.stringify([sessionId, turnId, attempt ?? null]);
}

export function captureOncallTraceInput(
  session: Pick<TraceSession, 'sessionId' | 'protectedResults'>, turnId: string | undefined, text: string, attempt?: number,
): void {
  if (!turnId || !text || session.protectedResults) return;
  const key = inputKey(session.sessionId, turnId, attempt);
  if (capturedInputs.has(key)) return;
  const input = boundedTraceText(text, maxArtifactBytes);
  // The last token may be only a prefix of a credential. Omit it when the
  // dispatch exceeds the in-memory byte cap, before running the scrubber.
  if (input.truncated) {
    let cutoff = input.text.length;
    while (cutoff > 0 && !/\s/.test(input.text[cutoff - 1]!)) cutoff--;
    input.text = scrubTraceArtifactText(input.text.slice(0, cutoff));
  }
  capturedInputs.set(key, { ...input, sessionId: session.sessionId });
  if (capturedInputs.size > maxCapturedInputs) capturedInputs.delete(capturedInputs.keys().next().value!);
}

export function clearOncallTraceInputs(sessionId: string): void {
  for (const [key, input] of capturedInputs) if (input.sessionId === sessionId) capturedInputs.delete(key);
  for (const [key, evidence] of capturedBytedcli) if (evidence.sessionId === sessionId) deleteBytedcliCapture(key);
}

function deleteBytedcliCapture(key: string): void {
  const capture = capturedBytedcli.get(key);
  if (!capture) return;
  capturedBytedcli.delete(key);
  capturedBytedcliBytes -= capture.bytes;
}

export function captureOncallBytedcliTrace({
  bot, session, protection, evidence, turn,
}: TraceContext & {
  protection: Protection; evidence: BytedcliTrace; turn: Pick<TraceTurn, 'turnId' | 'dispatchAttempt'>;
}): boolean {
  const path = session.oncallTraceDir;
  if (!path || session.status !== 'active' || bot.defaultOncall?.traceBytedcli !== true
    || !isOncallTraceEligible(bot, session) || isProtected(bot, session, protection)) return false;
  const receipt = JSON.stringify([turn.turnId, turn.dispatchAttempt ?? null]);
  const key = inputKey(session.sessionId, turn.turnId, turn.dispatchAttempt);
  return traceAttempt('accept bytedcli evidence', () => withFileLockSync(traceLockTarget(bot, session), () =>
    withTraceFiles(sessionTraceRoot(bot, session), path, files => {
      const meta = readMeta(files, bot, session);
      // A background tool may outlive the turn that started it. Once the
      // receipt has been written or reserved, no settlement will drain it.
      if (meta.status !== 'active' || meta.pendingAppend?.progress.status === 'closed' || meta.recordedTurnIds.includes(receipt)
        || meta.pendingAppend?.progress.recordedTurnIds.includes(receipt)) return false;
      return stashBytedcliCapture(key, session.sessionId, turn, evidence);
    }), { maxWaitMs: 0 })) === true;
}

function stashBytedcliCapture(
  key: string, sessionId: string, turn: Pick<TraceTurn, 'turnId' | 'dispatchAttempt'>, evidence: BytedcliTrace,
): boolean {
  let capture = capturedBytedcli.get(key);
  if (!capture) {
    if (capturedBytedcli.size >= maxCapturedInputs) return false;
    capture = { sessionId, entries: [], bytes: 0, omitted: 0 };
    capturedBytedcli.set(key, capture);
  }
  if (capture.entries.length >= maxBytedcliCallsPerTurn) { capture.omitted++; return true; }
  const encoded = encodeBytedcliTrace(evidence, { turnId: traceLabel(turn.turnId, 256), dispatchAttempt: turn.dispatchAttempt });
  const bytes = Buffer.byteLength(encoded);
  if (capture.bytes + bytes > maxBytedcliBytesPerTurn || capturedBytedcliBytes + bytes > maxCapturedBytedcliBytes) {
    capture.omitted++;
    return true;
  }
  capture.entries.push({ id: randomUUID(), encoded });
  capture.bytes += bytes;
  capturedBytedcliBytes += bytes;
  return true;
}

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

export function resolveOncallTraceMode(
  bot: BotConfig,
  session: Pick<Session, 'chatId' | 'chatType' | 'chatDisplayName'>,
): TraceMode | undefined {
  const settings = bot.defaultOncall;
  if (!settings?.traceDir?.trim()) return undefined;
  if (session.chatType === 'group') {
    if (settings.enabled === true && findOncallChat(bot.larkAppId, session.chatId)) return 'oncall';
    const scope = resolveEffectiveTraceScope(settings);
    if (scope === 'all_chats') return 'general';
    if (scope === 'group_regex') {
      // Name matching is for trace collection only. It never creates a chat binding.
      return matchesTraceGroupNameRegex(
        settings.traceGroupNameRegex, session.chatDisplayName?.trim() || getCachedChatName(bot.larkAppId, session.chatId),
      ) ? 'general' : undefined;
    }
    return undefined;
  }
  if (session.chatType === 'p2p') {
    if (settings.traceIncludePrivate !== true) return undefined;
    const scope = resolveEffectiveTraceScope(settings);
    if (scope === 'all_chats') return 'general';
    if (scope === 'group_regex') {
      return validateTraceGroupNameRegex(settings.traceGroupNameRegex) ? 'general' : undefined;
    }
    return undefined;
  }
  return undefined;
}

export function isOncallTraceEligible(bot: BotConfig, session: Pick<Session, 'chatId' | 'chatType' | 'chatDisplayName'>): boolean {
  return resolveOncallTraceMode(bot, session) !== undefined;
}

/** Whether Oncall report prompt hints should be injected for this session.
 *  Bound Oncall groups and matching group_regex groups retain the PR #5531
 *  hint; unbound all_chats groups and p2p chats are recorded silently. */
export function isOncallPromptEligible(
  bot: BotConfig,
  session: Pick<Session, 'chatId' | 'chatType' | 'chatDisplayName'>,
): boolean {
  const settings = bot.defaultOncall;
  if (session.chatType !== 'group' || !settings?.traceDir?.trim()) return false;
  if (settings.enabled === true && findOncallChat(bot.larkAppId, session.chatId)) return true;
  if (resolveEffectiveTraceScope(settings) === 'group_regex') {
    return matchesTraceGroupNameRegex(
      settings.traceGroupNameRegex, session.chatDisplayName?.trim() || getCachedChatName(bot.larkAppId, session.chatId),
    );
  }
  return false;
}

/** Whether daemon admission should look up a group's display name for trace
 *  matching or prompt eligibility. */
export function shouldResolveGroupChatNameForTrace(
  bot: BotConfig,
  chatId: string,
  chatType: 'group' | 'p2p' | undefined,
): boolean {
  if (chatType !== 'group' || !chatId) return false;
  const settings = bot.defaultOncall;
  if (!settings?.traceDir?.trim()) return false;
  return needsGroupNameForTraceScope(settings)
    || (settings.enabled === true && !!findOncallChat(bot.larkAppId, chatId));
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
  return scrubSecrets(scrubTraceArtifactText(value));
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

type TraceFiles = { dir: string; path: string; fd?: number };

function withTraceFiles<T>(root: string, path: string, operation: (files: TraceFiles) => T): T {
  checkTraceDirectory(root, path);
  if (process.platform !== 'linux') return operation({ dir: path, path });
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const dir = `/proc/self/fd/${fd}`;
  try {
    // Anchor file operations to the validated directory even if a CLI swaps
    // out a leaf or a parent path between the check and the actual write.
    if (realpathSync(dir) !== path) throw new Error('session_trace_directory_changed');
    return operation({ dir, path, fd });
  } finally { closeSync(fd); }
}

function withArtifactDir<T>(parent: TraceFiles, name: 'inputs' | 'tools' | 'skills' | 'versions' | 'improvements' | 'changes' | 'bytedcli' | 'followups', operation: (files: TraceFiles) => T): T {
  const child = join(parent.dir, name);
  const path = join(parent.path, name);
  let created = false;
  try { mkdirSync(child, { mode: 0o700 }); created = true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }

  const fd = openSync(child, constants.O_RDONLY | constants.O_DIRECTORY | noFollow);
  try {
    const stat = fstatSync(fd);
    const entry = lstatSync(child);
    const dir = process.platform === 'linux' ? `/proc/self/fd/${fd}` : child;
    if (!stat.isDirectory() || !entry.isDirectory() || entry.dev !== stat.dev || entry.ino !== stat.ino
      || (stat.mode & 0o777) !== 0o700 || realpathSync(dir) !== path) throw new Error('invalid_trace_artifact_directory');
    if (created && parent.fd !== undefined) fsyncSync(parent.fd);
    return operation({ dir, path, fd });
  } finally { closeSync(fd); }
}

export function resolveOncallTraceLockTarget(
  larkAppId: string,
  sessionId: string,
  dataDir = config.session.dataDir,
): string {
  // Keep host-owned coordination files outside the artifact directory that
  // the sandbox grants to the CLI.
  const dir = oncallTraceLockDirectory(dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = sha256(Buffer.from(JSON.stringify([larkAppId, sessionId])));
  return join(dir, key);
}

function traceLockTarget(bot: BotConfig, session: TraceSession): string {
  return resolveOncallTraceLockTarget(bot.larkAppId, session.sessionId, config.session.dataDir);
}

/**
 * Acquires the cross-process + in-process trace file locks for one or more targets
 * in deterministic lexicographical order, serializing async consumers (such as
 * Bot Memory Phase 3 commit) with trace recording and retention expiry cleanup.
 */
export async function withOncallTraceLocks<T>(
  targets: readonly string[],
  operation: () => Promise<T>,
  opts?: { maxWaitMs?: number },
): Promise<T> {
  const sorted = [...new Set(targets)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const waitMs = opts?.maxWaitMs ?? traceLockWaitMs();
  const acquire = async (idx: number): Promise<T> => {
    if (idx >= sorted.length) return operation();
    const target = sorted[idx]!;
    const previous = pendingTraceWrites.get(target);
    let releaseQueue!: () => void;
    const queueTail = new Promise<void>((resolve) => { releaseQueue = resolve; });
    pendingTraceWrites.set(target, queueTail);
    try {
      await previous?.catch(() => {});
      return await withFileLock(target, () => acquire(idx + 1), { maxWaitMs: waitMs });
    } finally {
      releaseQueue();
      if (pendingTraceWrites.get(target) === queueTail) {
        pendingTraceWrites.delete(target);
      }
    }
  };
  return acquire(0);
}

// A cross-process trace critical section performs transcript/skill reads plus
// a meta + events.jsonl append/fsync commit. Under heavy CI oversubscription a
// live holder can be descheduled for far longer than the old fixed 5s give-up.
// Giving up used to throw FileLockTimeoutError that recordOncallTraceTurn then
// swallowed, so the settlement was permanently lost while the spawned record
// process still exited 0 (observed as 79/80 missing settlements). Wait
// generously; the underlying file lock reclaims dead holders via its stale-break
// protocol, so a live holder is the only thing we wait on. Tests can shrink it.
const DEFAULT_TRACE_LOCK_WAIT_MS = 60_000;
function traceLockWaitMs(): number {
  const raw = Number(process.env.BOTMUX_ONCALL_TRACE_LOCK_WAIT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TRACE_LOCK_WAIT_MS;
}

async function withQueuedTraceLock<T>(target: string, operation: () => T): Promise<T> {
  const previous = pendingTraceWrites.get(target);
  const waitMs = traceLockWaitMs();
  const pending = (async () => {
    await previous?.catch(() => {});
    const deadline = performance.now() + waitMs;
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

class SessionTraceMetaExistsError extends Error {
  constructor() {
    super('session_trace_meta_exists');
  }
}

function writeMeta(files: TraceFiles, meta: DiskMeta): void {
  const data = JSON.stringify(meta, null, 2) + '\n';
  if (Buffer.byteLength(data) > maxMetaBytes) throw new Error('session_trace_meta_too_large');
  const opts = { mode: 0o600, durable: true, followTargetSymlink: false };
  if (files.fd === undefined) atomicWriteFileSync(join(files.dir, 'meta.json'), data, opts);
  else atomicWriteFileAtSync(files.fd, 'meta.json', data, opts);
}

function writeMetaExclusive(files: TraceFiles, meta: DiskMeta): void {
  const data = JSON.stringify(meta, null, 2) + '\n';
  if (Buffer.byteLength(data) > maxMetaBytes) throw new Error('session_trace_meta_too_large');
  const metaPath = join(files.dir, 'meta.json');
  let fd: number;
  try {
    fd = openSync(metaPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ELOOP') throw new SessionTraceMetaExistsError();
    throw error;
  }
  let closed = false;
  try {
    writeFileSync(fd, data, 'utf8');
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
  } catch (error) {
    try { closeSync(fd); closed = true; } catch {}
    try { unlinkSync(metaPath); } catch {}
    throw error;
  } finally {
    if (!closed) closeSync(fd);
  }
  if (files.fd !== undefined) fsyncSync(files.fd);
  else if (process.platform !== 'win32') {
    const directoryFd = openSync(files.dir, 'r');
    try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
  }
}

/** An improvement can span multiple sessions. Store its receipt at the Oncall trace root. */
export function recordOncallSkillPublication(bot: BotConfig, proposal: ImprovementProposal): boolean {
  if (!bot.defaultOncall?.traceDir?.trim()) return true;
  return traceAttempt('write Skill publication receipt', () => {
    const root = traceRoot(bot);
    const key = sha256(Buffer.from(JSON.stringify([bot.larkAppId, proposal.id])));
    const data = JSON.stringify({
      schemaVersion: 1, type: 'oncall_skill_publication', proposalId: proposal.id,
      publications: proposal.publications?.map(({ targetId, registry, name, baseVersion, latestVersion, version, status, reason }) =>
        ({ targetId, registry, name, baseVersion, latestVersion, version, status, reason })),
    }, null, 2) + '\n';
    withTraceFiles(dirname(root), root, files => withArtifactDir(files, 'improvements', dir => {
      const opts = { mode: 0o600, durable: true, followTargetSymlink: false };
      if (process.platform === 'linux' && dir.fd !== undefined) atomicWriteFileAtSync(dir.fd, `${key}.json`, data, opts);
      else atomicWriteFileSync(join(dir.dir, `${key}.json`), data, opts);
    }));
    return true;
  }) === true;
}

function snapshotSkills(
  bot: BotConfig, workingDir: string | undefined, cliId: BotConfig['cliId'], hashDirectories = false,
): { loadedSkills: OncallTraceMeta['loadedSkills']; hashes: SkillHash[]; files: Map<SkillHash, Map<string, Buffer>>;
  userHashes: SkillHash[] } {
  const bound = bot.oncallSelfImprovement?.skillPaths ?? [];
  const selected = new Set(directSkillNames(bot.skills));
  const packIds = packIdsInPolicy(bot.skills);
  if (packIds.length) {
    const { packs } = readSkillPackRegistry();
    for (const id of packIds) {
      for (const name of directSkillNames(packs[id])) selected.add(name);
    }
  }
  const candidates = improvementSkillCandidates(workingDir, { cliId, includeUserSkills: selected.size > 0, includeOversizedEntrypoints: true });
  const chosen = candidates.filter(candidate => candidate.scope === 'project' || selected.has(candidate.name));
  for (const path of bound) chosen.push({ name: basename(dirname(path)), path });
  if (selected.size) {
    for (const skill of Object.values(readSkillRegistry().skills)) {
      if (selected.has(skill.name)) chosen.push({ name: skill.name, path: join(skill.rootDir, skill.entrypoint) });
    }
  }

  const skills = new Map<string, OncallTraceMeta['loadedSkills'][number]>();
  const hashes: SkillHash[] = [];
  const files = new Map<SkillHash, Map<string, Buffer>>();
  let project: string | undefined;
  try { if (workingDir) project = realpathSync(expandHomePath(workingDir)); } catch { /* unavailable project */ }
  for (const candidate of chosen) {
    try {
      const path = realpathSync(candidate.path);
      if (skills.has(path)) continue;
      const fd = openTraceFile(path, constants.O_RDONLY);
      try {
        const content = readBoundedFileSync(fd, maxSkillBytes);
        const name = content ? readSkillFrontmatter(content.toString('utf8')).name || candidate.name : candidate.name;
        skills.set(path, content ? { name, path, sha256: sha256(content) } : { name, path, skipped: 'too_large' });
        if (hashDirectories) {
          const contents = new Map<string, Buffer>();
          const hash = hashTraceSkill(name, path, project, contents);
          hashes.push(hash);
          if (contents.size) files.set(hash, contents);
        }
      } finally { closeSync(fd); }
    } catch { /* One unavailable skill must not hide the rest of the snapshot. */ }
  }
  return { loadedSkills: [...skills.values()], hashes, files,
    userHashes: hashDirectories ? hashUserSkills(bot, cliId, new Set(skills.keys())) : [] };
}

/**
 * User-level Skills (~/.agents/skills, ~/.codex/skills, a bot's own
 * CODEX_HOME/skills, ...) load into every session. There can be hundreds, so
 * record only each SKILL.md's hash, which is enough to tell versions apart.
 */
function hashUserSkills(bot: BotConfig, cliId: BotConfig['cliId'], seen: Set<string>): SkillHash[] {
  const candidates: Array<{ name: string; path: string }> = improvementSkillCandidates(undefined,
    { cliId, includeUserSkills: true, includeOversizedEntrypoints: true }).filter(candidate => candidate.scope === 'user');
  if (botUsesIsolatedCodexHome(bot)) {
    const root = join(botHomeForSessionDataDir(config.session.dataDir, bot.larkAppId), 'codex', 'skills');
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory()) candidates.push({ name: entry.name, path: join(root, entry.name, 'SKILL.md') });
      }
    } catch { /* No private Skills for this bot. */ }
  }
  const hashes: SkillHash[] = [];
  for (const candidate of candidates.slice(0, maxUserSkills)) {
    try {
      const path = realpathSync(candidate.path);
      if (seen.has(path)) continue;
      seen.add(path);
      const fd = openTraceFile(path, constants.O_RDONLY);
      try {
        const content = readBoundedFileSync(fd, maxSkillBytes);
        hashes.push(content ? { name: candidate.name, path, scope: 'entrypoint', fileSha256: sha256(content) }
          : { name: candidate.name, path, skipped: 'too_large' });
      } finally { closeSync(fd); }
    } catch { /* One unreadable Skill must not hide the rest. */ }
  }
  return hashes;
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
  const clean = (value: string) => scrubTraceText(value.normalize('NFC')).replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-').replace(/^-|-$/g, '');
  const slug = Array.from(clean(title)).slice(0, 32).join('') || `chat-${clean(session.chatId.slice(-6))}`;
  const id = session.sessionId.slice(0, 8).replace(/[^A-Za-z0-9_-]/g, '_');
  // The date is in the folder name too, so a copied-out trace still says which day it is.
  return join(root, day, `${day.replaceAll('-', '')}-${clock}-${slug}-${id}`);
}

export function ensureSessionOncallTraceDir({
  bot, session, protection, now = new Date(), cliId = session.cliId ?? bot.cliId,
  model = session.model ?? bot.model, workingDir = session.workingDir, stillActive,
}: TraceContext & {
  protection: Protection; cliId?: BotConfig['cliId']; model?: string; workingDir?: string; stillActive?: () => boolean;
}): string | undefined {
  const captureId = randomUUID();
  const path = prepareSessionOncallTraceDir({ bot, session, protection, now, cliId, model, workingDir, stillActive, captureId });
  if (path) void recordStartVersions(bot, session, protection, path, cliId, workingDir, captureId, now);
  return path;
}

/**
 * Record which code and Skills the CLI starts with, without waiting for the
 * first turn. git runs off the event loop, so launch never waits for it.
 */
async function recordStartVersions(
  bot: BotConfig, session: TraceSession, protection: Protection, path: string,
  cliId: BotConfig['cliId'], workingDir: string | undefined, captureId: string, now: Date,
): Promise<void> {
  try {
    if (isProtected(bot, session, protection)) return;
    const snapshot = snapshotSkills(bot, workingDir, cliId, true);
    const repos = await traceRepoVersions(traceRepoDirs(bot, workingDir)).catch(() => []);
    await withQueuedTraceLock(traceLockTarget(bot, session), () => {
      const publish = () => {
        if (session.status === 'closed' || !isOncallTraceEligible(bot, session) || isProtected(bot, session, protection)) return;
        withTraceFiles(sessionTraceRoot(bot, session), path, files => {
          const { startVersionsCaptureId, ...meta } = readMeta(files, bot, session);
          if (meta.status === 'closed' || startVersionsCaptureId !== captureId) return;
          const versions = publishVersions(files, repos, snapshot);
          writeMeta(files, { ...meta, startVersions: { at: now.toISOString(), ...versions } });
        });
      };
      if (protection.withTraceProtectionFence) protection.withTraceProtectionFence(session.chatId, publish);
      else publish();
    });
  } catch (error) { warn('record start versions', error); }
}

const maxSessionTraceDirAttempts = 32;

function isClaimableMeta(meta: DiskMeta): boolean {
  if (!Array.isArray(meta.recordedTurnIds) || !Array.isArray(meta.loadedSkills)) return false;
  if (typeof meta.turnCount !== 'number' || !Number.isFinite(meta.turnCount)) return false;
  if (meta.status === 'active') return true;
  return meta.status === 'closed'
    && typeof meta.closedAt === 'string'
    && Number.isFinite(Date.parse(meta.closedAt));
}

function tryWithClaimedSessionTraceDir<T>(
  root: string,
  candidate: string,
  bot: BotConfig,
  session: TraceSession,
  use: (path: string, files: TraceFiles, claimedMeta: DiskMeta) => T,
): { matched: true; value: T } | { matched: false } {
  let invoked = false;
  try {
    const stat = lstatSync(candidate);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return { matched: false };
    return withTraceFiles(root, candidate, files => {
      const meta = readMeta(files, bot, session);
      if (!isClaimableMeta(meta)) return { matched: false as const };
      invoked = true;
      return { matched: true as const, value: use(candidate, files, meta) };
    });
  } catch (error) {
    if (invoked) throw error;
    return { matched: false };
  }
}

let beforeOpenCreatedDirForTest: ((candidate: string) => void) | undefined;

export function __testOnly_setBeforeOpenCreatedSessionTraceDir(
  hook: ((candidate: string) => void) | undefined,
): void {
  beforeOpenCreatedDirForTest = hook;
}

function withAllocatedSessionTraceDir<T>(
  root: string,
  basePath: string,
  bot: BotConfig,
  session: TraceSession,
  use: (path: string, files: TraceFiles, claimedMeta: DiskMeta | undefined) => T,
): T {
  const day = dirname(basePath);
  // Pass 1: prefer reusing an already-owned, structurally valid directory
  // (e.g. -2 when basePath was removed) before allocating a fresh slot.
  let dayExists = false;
  try {
    const dayStat = lstatSync(day);
    dayExists = dayStat.isDirectory() && !dayStat.isSymbolicLink();
  } catch {
    dayExists = false;
  }
  if (dayExists) {
    for (let attempt = 1; attempt <= maxSessionTraceDirAttempts; attempt++) {
      const candidate = attempt === 1 ? basePath : `${basePath}-${attempt}`;
      const claimed = tryWithClaimedSessionTraceDir(root, candidate, bot, session, use);
      if (claimed.matched) return claimed.value;
    }
  }

  // Pass 2: atomically claim a free slot or adopt a valid slot raced into existence.
  mkdirSync(day, { recursive: true, mode: 0o700 });
  checkTraceDirectory(root, day);
  for (let attempt = 1; attempt <= maxSessionTraceDirAttempts; attempt++) {
    const candidate = attempt === 1 ? basePath : `${basePath}-${attempt}`;
    try {
      mkdirSync(candidate, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const claimed = tryWithClaimedSessionTraceDir(root, candidate, bot, session, use);
      if (claimed.matched) return claimed.value;
      continue;
    }
    beforeOpenCreatedDirForTest?.(candidate);
    const created = withTraceFiles(root, candidate, (files): { done: true; value: T } | { done: false } => {
      try {
        return { done: true, value: use(candidate, files, undefined) };
      } catch (error) {
        if (!(error instanceof SessionTraceMetaExistsError)) throw error;
        let invoked = false;
        try {
          const meta = readMeta(files, bot, session);
          if (!isClaimableMeta(meta)) return { done: false };
          invoked = true;
          return { done: true, value: use(candidate, files, meta) };
        } catch (claimError) {
          if (invoked) throw claimError;
          return { done: false };
        }
      }
    });
    if (created.done) return created.value;
  }
  throw new Error('session_trace_directory_collision');
}

function prepareSessionOncallTraceDir({
  bot, session, protection, now, cliId, model, workingDir, stillActive, captureId,
}: TraceContext & {
  protection: Protection; now: Date; cliId: BotConfig['cliId']; model?: string; workingDir?: string;
  stillActive?: () => boolean; captureId: string;
}): string | undefined {
  return traceAttempt('prepare session directory', () => {
    const traceMode = resolveOncallTraceMode(bot, session);
    if (session.status === 'closed' || !traceMode) return undefined;
    // A cold lookup can finish after the daemon's title budget but before
    // worker launch. Persist the admitting name with the new trace path.
    if (!session.oncallTraceDir && session.chatType === 'group' && !session.chatDisplayName?.trim()
      && resolveEffectiveTraceScope(bot.defaultOncall) !== 'oncall_only') {
      session.chatDisplayName = getCachedChatName(bot.larkAppId, session.chatId);
    }
    const root = sessionTraceRoot(bot, session);
    // Avoid embedding private message titles or personal names in p2p folder names.
    const dirTitle = session.chatType === 'p2p'
      ? '' : (session.chatDisplayName || (isProtected(bot, session, protection) ? '' : session.title));
    const existingPath = session.oncallTraceDir;
    const basePath = existingPath ? undefined : sessionTracePath(root, session, dirTitle, now);

    const target = traceLockTarget(bot, session);
    const cliSessionId = session.cliSessionId;
    const query = traceQuery(bot, session, cliId, workingDir);
    const readCheckpoint = () => traceAttempt('resolve transcript', () => {
      const resolved = resolveSessionTranscriptPath(query);
      if (!resolved) return 'missing' as const;
      return withTraceTranscript(resolved, (path, _kind, fd) => traceTranscriptEnd(path, fd));
    });
    // The worker can start as soon as this method returns, even if metadata
    // refresh is queued. Capture its launch boundary before waiting for a lock.
    const opened = readCheckpoint();
    const prepareInFiles = (path: string, files: TraceFiles, initialMeta: DiskMeta | undefined): string | undefined => {
      const readback = readCheckpoint();
      const observed = readback === 'missing' ? undefined : readback;
      const transcriptPath = observed?.path;
      const emptyAtOpen = opened === 'missing' && readback === 'missing';
      const checkpoint = opened && opened !== 'missing' && observed
        && sameArtifactFile(opened, observed) && opened.offset <= observed.offset
        ? opened : undefined;
      if (initialMeta === undefined) {
        const at = now.toISOString();
        const freshMeta: DiskMeta = {
          schemaVersion: 1,
          startVersionsCaptureId: captureId,
          sessionId: session.sessionId,
          larkAppId: bot.larkAppId,
          cliId,
          cliSessionId,
          transcriptPath,
          model,
          chatId: session.chatId,
          ...(session.chatType === 'group' || session.chatType === 'p2p' ? { chatType: session.chatType } : {}),
          chatName: session.chatDisplayName ? scrubTraceText(session.chatDisplayName) : undefined,
          traceMode,
          rootMessageId: session.rootMessageId,
          scope: session.scope,
          workingDir,
          createdAt: session.createdAt || at,
          updatedAt: at,
          closedAt: null,
          status: 'active',
          turnCount: 0,
          recordedTurnIds: [],
          loadedSkills: snapshotSkills(bot, workingDir, cliId).loadedSkills,
          artifactCursor: checkpoint,
          artifactBaselineRequired: !checkpoint && !emptyAtOpen || undefined,
          artifactBaselineEmpty: !checkpoint && emptyAtOpen || undefined,
        };
        writeMetaExclusive(files, freshMeta);
        return path;
      }
      let meta = initialMeta;
      if (meta.pendingAppend !== undefined) {
        const pending = meta;
        withEventFile(join(files.dir, 'events.jsonl'), fd => { meta = reconcileAppend(files, fd, pending); });
      }
      // An explicit resume can reactivate a closed BotMux session under the
      // same ID. Keep its directory and history and reset the active metadata.
      if (meta.status === 'closed' && stillActive && !stillActive()) return undefined;
      const { loadedSkills } = snapshotSkills(bot, workingDir, cliId);
      // Start new/legacy transcript generations at the open-time watermark.
      // An ordinary refresh of the same file must keep unsettled bytes and
      // deferred native turns available for the next settlement.
      const previous = meta.artifactCursor;
      // A confirmed-empty first generation stays pending across refreshes for
      // the same CLI/native session/workingDir until the first successful native
      // settlement advances the cursor and clears artifactBaselineEmpty. A late
      // refresh must not baseline to the current EOF: the worker may already
      // have written the first turn, and advancing would swallow its evidence.
      const stickyFirstGeneration = canScanFirstArtifactWindow(meta)
        && meta.cliId === cliId && meta.cliSessionId === cliSessionId
        && meta.workingDir === workingDir;
      let artifactCursor: ArtifactCursor | undefined = previous;
      let artifactBaselineRequired: boolean | undefined;
      let artifactBaselineEmpty: true | undefined = meta.artifactBaselineEmpty;
      if (stickyFirstGeneration) {
        // Keep the absent cursor and the empty marker; settlement scans from
        // zero under the confirmed-empty first-generation exception.
        artifactCursor = previous;
        artifactBaselineRequired = undefined;
        artifactBaselineEmpty = true;
      } else {
        const sameBoundary = previous && observed && sameArtifactFile(previous, observed)
          && previous.offset <= observed.offset;
        const establishBaseline = meta.artifactBaselineRequired === true || !sameBoundary;
        artifactCursor = establishBaseline && checkpoint ? checkpoint : previous;
        artifactBaselineRequired = establishBaseline && !checkpoint || undefined;
        artifactBaselineEmpty = !establishBaseline ? meta.artifactBaselineEmpty : undefined;
      }
      writeMeta(files, {
        ...meta, cliId, cliSessionId, transcriptPath, model, workingDir, loadedSkills, artifactCursor,
        artifactBaselineRequired, artifactBaselineEmpty, startVersionsCaptureId: captureId, startVersions: undefined,
        followupAfter: meta.status === 'closed' ? new Date(Math.max(now.getTime(), Date.parse(meta.closedAt!) || 0)).toISOString()
          : meta.followupAfter,
        status: 'active', expired: undefined, threadFollowup: undefined, chatFollowup: undefined, closedAt: null, updatedAt: now.toISOString(),
      });
      return path;
    };

    if (!existingPath) {
      // Do not reject on the in-process queued-write map alone: its entry can
      // exist while the OS lock is free (between queued retries / before the
      // first lock open). The file lock below is the real mutual-exclusion
      // boundary, and Pass 1 claims an already-owned, identity-matching dir.
      return withFileLockSync(
        target,
        () => withAllocatedSessionTraceDir(root, basePath!, bot, session, (path, files, claimedMeta) =>
          prepareInFiles(path, files, claimedMeta)),
        { maxWaitMs: 0 },
      );
    }

    const prepareExisting = () => withTraceFiles(root, existingPath, files => {
      let meta: DiskMeta;
      try {
        meta = readMeta(files, bot, session);
      } catch (error) {
        if (session.oncallTraceDir || !isMissing(error)) throw error;
        return prepareInFiles(existingPath, files, undefined);
      }
      return prepareInFiles(existingPath, files, meta);
    });
    if (!pendingTraceWrites.has(target)) {
      try { return withFileLockSync(target, prepareExisting, { maxWaitMs: 0 }); }
      catch (error) {
        if (!(error instanceof FileLockTimeoutError)) throw error;
      }
    }
    // Reuse the durable directory without stalling launch. Queue metadata
    // refresh/reactivation ahead of upcoming turns and later launches.
    withTraceFiles(root, existingPath, files => readMeta(files, bot, session));
    void withQueuedTraceLock(target, () => {
      if (session.status !== 'active' || stillActive && !stillActive() || !isOncallTraceEligible(bot, session)) return;
      prepareExisting();
    }).catch(error => warn('refresh session directory', error));
    return existingPath;
  });
}

function sameArtifactFile(left: ArtifactCursor, right: ArtifactCursor): boolean {
  return left.path === right.path && left.dev === right.dev && left.ino === right.ino;
}

function canScanFirstArtifactWindow(meta: TraceCursors): boolean {
  // Older archives may retain the empty marker after the projection crossed
  // a protected gap. Even an empty verified projection sets messageCursor.
  return meta.artifactBaselineEmpty === true && !meta.artifactBaselineRequired
    && !meta.protectedGap && !meta.messageCursor;
}

export type RecoveredTraceCloseInfo = {
  larkAppId: string;
  sessionId: string;
  chatId: string;
  traceDir: string;
};

let recoveredTraceCloseHook: ((info: RecoveredTraceCloseInfo) => void) | undefined;

/** Register a non-blocking hook invoked when `reconcileAppend` recovers an interrupted `session_closed` entry. */
export function setRecoveredTraceCloseHook(hook: ((info: RecoveredTraceCloseInfo) => void) | undefined): void {
  recoveredTraceCloseHook = hook;
}

function isValidPendingAppend(pending: DiskMeta['pendingAppend']): pending is NonNullable<DiskMeta['pendingAppend']> {
  return !!pending
    && typeof pending === 'object'
    && !Array.isArray(pending)
    && Number.isSafeInteger(pending.offset)
    && pending.offset >= 0
    && Number.isSafeInteger(pending.bytes)
    && pending.bytes >= 1
    && pending.bytes <= maxEventBytes
    && Number.isSafeInteger(pending.offset + pending.bytes)
    && typeof pending.sha256 === 'string'
    && /^[0-9a-f]{64}$/.test(pending.sha256)
    && !!pending.progress
    && typeof pending.progress === 'object'
    && !Array.isArray(pending.progress)
    && (pending.cleared === undefined || Array.isArray(pending.cleared));
}

function reconcileAppend(files: TraceFiles, fd: number, meta: DiskMeta): DiskMeta {
  const { pendingAppend: pending, ...previous } = meta;
  if (pending === undefined) return meta;
  if (!isValidPendingAppend(pending)) throw new Error('session_trace_events_changed');
  let size = fstatSync(fd).size;
  if (size < pending.offset || size > pending.offset + pending.bytes) throw new Error('session_trace_events_changed');
  // The daemon has no live session to re-emit an interrupted close. Recover
  // only its exact deterministic event, never synthesize opt-in from today's
  // settings. The usual digest check below still verifies the completed line.
  if (size < pending.offset + pending.bytes && previous.status === 'active'
    && pending.progress.status === 'closed' && typeof pending.progress.closedAt === 'string'
    && (pending.progress.threadFollowup ?? pending.progress.chatFollowup)?.phase === 'initial') {
    const close = Buffer.from(encodeSafeEvent({ type: 'session_closed', at: pending.progress.closedAt, reason: 'closed' }) + '\n');
    if (close.length === pending.bytes && sha256(close) === pending.sha256) {
      ftruncateSync(fd, pending.offset);
      writeFileSync(fd, close);
      size = fstatSync(fd).size;
    }
  }
  let recovered: DiskMeta = previous;
  if (size === pending.offset + pending.bytes) {
    const data = Buffer.alloc(pending.bytes);
    if (readSync(fd, data, 0, data.length, pending.offset) !== data.length || sha256(data) !== pending.sha256) {
      throw new Error('session_trace_events_changed');
    }
    recovered = { ...previous, ...pending.progress };
    for (const field of clearedProgressFields) {
      if (pending.cleared?.includes(field)) delete recovered[field];
    }
  } else {
    // Only an incomplete record is removed. All completed history stays intact.
    if (size > pending.offset) ftruncateSync(fd, pending.offset);
    // A turn or close may reconcile the torn line before the card callback
    // is retried. Keep only newly attempted receipt hashes, never historical
    // committed keys, comments, or operators.
    const pendingKeys = Array.isArray(pending.progress.recordedFeedbackKeys)
      ? pending.progress.recordedFeedbackKeys
      : [];
    const committedKeys = new Set(Array.isArray(previous.recordedFeedbackKeys) ? previous.recordedFeedbackKeys : []);
    const interruptedKeys = new Set(Array.isArray(previous.interruptedFeedbackKeys) ? previous.interruptedFeedbackKeys : []);
    const newlyInterrupted: string[] = [];
    for (const key of pendingKeys) {
      if (typeof key === 'string' && key.length > 0 && !committedKeys.has(key) && !interruptedKeys.has(key)) {
        interruptedKeys.add(key);
        newlyInterrupted.push(key);
      }
    }
    if (newlyInterrupted.length > 0) {
      recovered.interruptedFeedbackKeys = [...(previous.interruptedFeedbackKeys ?? []), ...newlyInterrupted].slice(-32);
    }
  }
  fsyncSync(fd);
  writeMeta(files, recovered);
  if (previous.status === 'active' && recovered.status === 'closed' && recoveredTraceCloseHook) {
    try { recoveredTraceCloseHook({ larkAppId: recovered.larkAppId, sessionId: recovered.sessionId, chatId: recovered.chatId, traceDir: files.path }); } catch { /* best effort */ }
  }
  return recovered;
}

function appendEvent(files: TraceFiles, fd: number, meta: DiskMeta, event: string, progress: TraceProgress): DiskMeta {
  const data = Buffer.from(event + '\n');
  if (data.length > maxEventBytes) throw new Error('session_trace_event_too_large');
  const cleared = clearedProgressFields.filter(field => meta[field] !== undefined && progress[field] === undefined);
  const pendingAppend = { offset: fstatSync(fd).size, bytes: data.length, sha256: sha256(data), progress, cleared };
  writeMeta(files, { ...meta, pendingAppend });
  writeFileSync(fd, data);
  fsyncSync(fd);
  const next: DiskMeta = { ...meta, ...progress };
  for (const field of cleared) delete next[field];
  writeMeta(files, next);
  return next;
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

function safeTraceLabel(text: string, maxBytes: number): string {
  return traceLabel(scrubTraceText(text), maxBytes);
}

function turnPrefix(header: object, delta: { fromOffset: number }): string {
  return encodeSafeEvent({ ...header, conversationDelta: delta }).slice(0, -2) + ',"messages":[';
}

function turnSuffix(throughOffset: number, truncated: boolean): string {
  return `],"throughOffset":${throughOffset}${truncated ? ',"truncated":true' : ''}}}`;
}

function fitScrubbedText(
  rawText: string,
  build: (text: string) => string,
  maxBytes: number,
): string | undefined {
  const clean = scrubTraceText(rawText);
  const bounded = boundedTraceText(clean, Math.max(0, maxBytes)).text;
  const full = build(bounded);
  if (Buffer.byteLength(full) <= maxBytes) return full;
  let low = 0;
  let high = bounded.length;
  let best = build('');
  if (Buffer.byteLength(best) > maxBytes) return undefined;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const cut = mid > 0 && /[\uD800-\uDBFF]/.test(bounded[mid - 1]!) ? mid - 1 : mid;
    const candidate = build(bounded.slice(0, cut));
    if (Buffer.byteLength(candidate) <= maxBytes) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function encodeBoundedFallbackMessage(message: InsightConversationMessage, maxBytes: number): string | undefined {
  if (maxBytes <= 0) return undefined;
  if (typeof message.text === 'string') {
    const base: Record<string, unknown> = {
      ...(message.turnAtMs !== undefined ? { turnAtMs: message.turnAtMs } : {}),
      id: message.id,
      turnIndex: message.turnIndex,
      role: message.role,
      ...(message.severity !== undefined ? { severity: message.severity } : {}),
      ...(message.tags !== undefined ? { tags: message.tags } : {}),
      ...(message.author !== undefined ? { author: message.author } : {}),
      ...(message.source !== undefined ? { source: message.source } : {}),
      ...(message.event !== undefined ? { event: message.event } : {}),
      truncated: true,
    };
    const fitted = fitScrubbedText(message.text, text => encodeSafeEvent({ ...base, text }), maxBytes);
    if (fitted) return fitted;
  }
  const compactBase: Record<string, unknown> = {
    ...(typeof message.turnAtMs === 'number' && Number.isFinite(message.turnAtMs) ? { turnAtMs: message.turnAtMs } : {}),
    id: safeTraceLabel(String(message.id ?? ''), 256),
    turnIndex: typeof message.turnIndex === 'number' && Number.isFinite(message.turnIndex) ? message.turnIndex : 0,
    role: typeof message.role === 'string' ? safeTraceLabel(message.role, 32) : 'system',
    ...(message.severity !== undefined ? { severity: message.severity } : {}),
    ...(typeof message.author === 'string' ? { author: safeTraceLabel(message.author, 256) } : {}),
    ...(message.event ? {
      event: {
        kind: message.event.kind,
        spanIndex: message.event.spanIndex,
        phase: message.event.phase,
        status: message.event.status,
      },
    } : {}),
    truncated: true,
  };
  if (typeof message.text === 'string') {
    const fitted = fitScrubbedText(message.text, text => encodeSafeEvent({ ...compactBase, text }), maxBytes);
    if (fitted) return fitted;
  }
  const compactOnly = encodeSafeEvent({ ...compactBase, text: '[truncated]' });
  if (Buffer.byteLength(compactOnly) <= maxBytes) return compactOnly;
  const minimal = encodeSafeEvent({
    id: safeTraceLabel(String(message.id ?? ''), 128),
    role: typeof message.role === 'string' ? safeTraceLabel(message.role, 32) : 'system',
    truncated: true,
    text: '[truncated]',
  });
  return Buffer.byteLength(minimal) <= maxBytes ? minimal : undefined;
}

function encodeTurn(
  header: object,
  delta: { fromOffset: number },
  messages: InsightConversationMessage[],
  hasMore: boolean,
  opts?: { allowDegradeOversized?: boolean },
): { event: string; encodedCount: number } {
  const prefix = turnPrefix(header, delta);
  const { fromOffset } = delta;
  // Reserve the longest possible suffix up front. throughOffset lives after the
  // message array so its final value can reflect exactly what was encoded.
  const limit = maxEventBytes - Buffer.byteLength(turnSuffix(fromOffset + messages.length, true)) - 1;
  const entries: string[] = [];
  const prefixBytes = Buffer.byteLength(prefix);
  let bytes = prefixBytes;
  for (const message of messages) {
    if (entries.length >= 200) break;
    const encoded = encodeSafeEvent(message);
    const nextBytes = bytes + Buffer.byteLength(encoded) + Number(entries.length > 0);
    if (nextBytes > limit) {
      if (entries.length === 0 && opts?.allowDegradeOversized !== false) {
        const degraded = encodeBoundedFallbackMessage(message, limit - prefixBytes);
        if (degraded) entries.push(degraded);
      }
      break;
    }
    bytes = nextBytes;
    entries.push(encoded);
  }
  const truncated = hasMore || entries.length < messages.length;
  return {
    event: prefix + entries.join(',') + turnSuffix(fromOffset + entries.length, truncated),
    encodedCount: entries.length,
  };
}

function traceQuery(bot: BotConfig, session: TraceSession, cliId: BotConfig['cliId'], cwd?: string) {
  return { sessionId: session.sessionId, larkAppId: bot.larkAppId, cliId, cliSessionId: session.cliSessionId, cwd, fresh: true };
}

type ToolFile = { seq: number; callId?: string; toolName: string; file: string; truncated: boolean };

function publishBytedcliArtifacts(files: TraceFiles, key: string) {
  const capture = capturedBytedcli.get(key);
  if (!capture) return;
  const prefix = sha256(Buffer.from(key)).slice(0, 32);
  let count = 0;
  if (capture.entries.length) traceAttempt('write bytedcli artifacts', () => withArtifactDir(files, 'bytedcli', dir => {
    for (const { id, encoded } of capture.entries) {
      const written = traceAttempt('write bytedcli artifact', () => {
        persistTraceArtifact(dir.dir, dir.fd, `${prefix}-${id}.json`, () => encoded);
        return true;
      });
      if (written) count++;
    }
  }));
  return {
    ...(count ? { bytedcliFilesPrefix: 'bytedcli/' + prefix + '-' } : {}), bytedcliFilesCount: count,
    bytedcliFilesOmitted: capture.omitted + capture.entries.length - count || undefined,
  };
}

function publishTurnArtifacts(
  files: TraceFiles, turn: TraceTurn, at: string, captured: CapturedInput | undefined, artifacts?: TranscriptArtifacts,
): { inputFile?: string; toolFiles?: ToolFile[]; toolFilesIndex?: string; toolFilesOmitted?: number; toolFilesTruncated?: true } {
  const safeId = safeTraceTurnId(turn.turnId);
  const turnId = traceLabel(turn.turnId, 256);
  let inputFile: string | undefined;
  const text = captured?.text ?? artifacts?.prompt;
  if (text || captured?.truncated) {
    const leaf = safeId + '.json';
    inputFile = traceAttempt('write input artifact', () => withArtifactDir(files, 'inputs', dir => {
      const saved = persistTraceArtifact(dir.dir, dir.fd, leaf, () => encodeTraceArtifact({
        schemaVersion: 1, turnId, at, dispatchAttempt: turn.dispatchAttempt,
        senderOpenId: turn.senderOpenId && traceLabel(turn.senderOpenId, 128),
        source: captured ? 'dispatch' : 'transcript',
      }, { text }, captured?.truncated));
      if (saved.schemaVersion !== 1 || saved.turnId !== turnId || typeof saved.text !== 'string') {
        throw new Error('invalid_trace_input_artifact');
      }
      return 'inputs/' + leaf;
    }));
  }
  const inlineToolLimit = 100;
  const maxToolSlots = 1024;
  let toolFilesIndex: string | undefined;
  let toolFilesTruncated = artifacts?.truncated === true;
  const toolFiles: ToolFile[] = [];
  if (artifacts?.tools.length) {
    const written = traceAttempt('write tool artifacts', () => withArtifactDir(files, 'tools', dir => {
      let next = 1;
      for (const tool of artifacts.tools) {
        const callId = traceLabel(tool.callId, 96);
        const toolName = traceLabel(tool.toolName, 96);
        const fields = { input: tool.input, ...(tool.status === 'pending' ? {} : { output: tool.output }) };
        let matched = false;
        while (next <= maxToolSlots) {
          const seq = next++;
          const leaf = `${safeId}-${String(seq).padStart(3, '0')}.json`;
          const saved = traceAttempt('write tool artifact', () =>
            persistTraceArtifact(dir.dir, dir.fd, leaf, () => encodeTraceArtifact(
              { schemaVersion: 1, turnId, seq, callId, toolName, status: tool.status, at },
              fields, artifacts.truncated && tool.status === 'pending',
            )));
          if (!saved || saved.schemaVersion !== 1 || saved.turnId !== turnId || saved.seq !== seq
            || typeof saved.truncated !== 'boolean') break;
          // A later dispatch attempt of this turn shares the filename
          // namespace. Leave earlier calls in place and append new ones.
          if (saved.callId !== callId || saved.toolName !== toolName) continue;
          toolFiles.push({ seq, callId, toolName, file: 'tools/' + leaf, truncated: saved.truncated });
          matched = true;
          break;
        }
        if (!matched) toolFilesTruncated = true;
      }
      if (toolFiles.length > inlineToolLimit) {
        const index = encodeSafeEvent({ schemaVersion: 1, turnId, toolFiles });
        const leaf = `${safeId}-index-${sha256(Buffer.from(index)).slice(0, 32)}.json`;
        const saved = persistTraceArtifact(dir.dir, dir.fd, leaf, () => index + '\n');
        if (JSON.stringify(saved) !== index) throw new Error('invalid_trace_tools_index');
        toolFilesIndex = 'tools/' + leaf;
      }
      return true;
    }));
    if (!written) toolFilesTruncated = true;
  }
  const inline = toolFiles.slice(0, inlineToolLimit);
  const toolFilesOmitted = artifacts
    ? artifacts.omittedTools + artifacts.tools.length - (toolFilesIndex ? toolFiles.length : inline.length)
    : 0;
  return {
    inputFile, toolFiles: inline.length ? inline : undefined, toolFilesIndex,
    toolFilesOmitted: toolFilesOmitted || undefined,
    toolFilesTruncated: toolFilesTruncated ? true : undefined,
  };
}

/** Directories whose git checkout a turn depends on: the working directory and every Skill folder outside it. */
function traceRepoDirs(bot: BotConfig, workingDir: string | undefined): string[] {
  const dirs: string[] = [];
  if (workingDir) dirs.push(expandHomePath(workingDir));
  for (const path of bot.oncallSelfImprovement?.skillPaths ?? []) dirs.push(dirname(expandHomePath(path)));
  const selected = new Set(directSkillNames(bot.skills));
  if (selected.size) {
    try {
      for (const skill of Object.values(readSkillRegistry().skills)) if (selected.has(skill.name)) dirs.push(skill.rootDir);
    } catch { /* Registry unavailable: version the working directory alone. */ }
  }
  return dirs;
}

function skillSnapshotFile(files: Map<string, Buffer>): string | undefined {
  let bytes = 0;
  const entries: Array<Record<string, string>> = [];
  for (const [path, content] of [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    bytes += content.length;
    if (bytes > maxSkillSnapshotBytes) return undefined;
    const text = content.toString('utf8');
    // The hash still covers it; only the copy is left out.
    if (scrubTraceText(text) !== text) entries.push({ path, omitted: 'possible_secret' });
    else if (!Buffer.from(text, 'utf8').equals(content)) entries.push({ path, encoding: 'base64', content: content.toString('base64') });
    else entries.push({ path, encoding: 'utf8', content: text });
  }
  const encoded = JSON.stringify({ schemaVersion: 1, files: entries }) + '\n';
  return Buffer.byteLength(encoded) <= maxArtifactBytes ? encoded : undefined;
}

/**
 * Write the turn's version manifest: git checkouts and every Skill hash.
 * Skill contents and manifests are stored under their own hash, so an
 * unchanged version is written once per session and later turns only point to it.
 */
type TraceVersionsRef = { versionsFile: string; repos?: Array<Pick<TraceRepoVersion, 'root' | 'head' | 'branch' | 'dirty' | 'incomplete'>> };

function publishRepoChanges(files: TraceFiles, repos: TraceRepoVersion[]) {
  return repos.map(({ changes, ...repo }) => {
    if (!changes) return repo;
    const changesFile = traceAttempt('write repository changes', () => {
      const encoded = encodeSafeEvent({ schemaVersion: 1, head: repo.head, ...changes }) + '\n';
      const leaf = sha256(Buffer.from(encoded)) + '.json';
      return withArtifactDir(files, 'changes', dir => {
        const saved = persistTraceArtifact(dir.dir, dir.fd, leaf, () => encoded);
        if (JSON.stringify(saved) + '\n' !== encoded) throw new Error('invalid_trace_repo_changes');
        return 'changes/' + leaf;
      });
    });
    return { ...repo, changesFile, incomplete: repo.incomplete || !changesFile || undefined };
  });
}

function publishVersions(
  files: TraceFiles, repos: TraceRepoVersion[], snapshot: ReturnType<typeof snapshotSkills> | undefined,
): TraceVersionsRef {
  const skills = (snapshot?.hashes ?? []).map(hash => {
    const sha = 'dirSha256' in hash ? hash.dirSha256 : 'fileSha256' in hash ? hash.fileSha256 : undefined;
    const contents = snapshot?.files.get(hash);
    if (!sha || !contents) return hash;
    const saved = traceAttempt('write skill snapshot', () => {
      const encoded = skillSnapshotFile(contents);
      if (!encoded) return undefined;
      // Use the bytes we write so a tighter filter never reuses an earlier snapshot.
      const leaf = `${sha256(Buffer.from(encoded))}.json`;
      return withArtifactDir(files, 'skills', dir => {
        persistTraceArtifact(dir.dir, dir.fd, leaf, () => encoded);
        return 'skills/' + leaf;
      });
    });
    return saved ? { ...hash, snapshot: saved } : { ...hash, snapshotSkipped: true };
  });
  const publishedRepos = publishRepoChanges(files, repos);
  const manifest = encodeSafeEvent({ schemaVersion: 1, repos: publishedRepos, skills, userSkills: snapshot?.userHashes ?? [] }) + '\n';
  const leaf = `${sha256(Buffer.from(manifest)).slice(0, 32)}.json`;
  const versionsFile = withArtifactDir(files, 'versions', dir => {
    persistTraceArtifact(dir.dir, dir.fd, leaf, () => manifest);
    return 'versions/' + leaf;
  });
  return {
    versionsFile,
    ...(repos.length ? {
      repos: publishedRepos.slice(0, 8).map(({ root, head, branch, dirty, incomplete }) => ({
        root: safeTraceLabel(root, 512),
        head,
        ...(branch !== undefined ? { branch: safeTraceLabel(branch, 256) } : {}),
        dirty,
        ...(incomplete ? { incomplete } : {}),
      })),
    } : {}),
  };
}

type TurnHeader = Record<string, unknown> & {
  repos?: Array<Pick<TraceRepoVersion, 'root' | 'head' | 'branch' | 'dirty' | 'incomplete'>>;
  toolFiles?: ToolFile[];
  toolFilesOmitted?: number;
  toolFilesTruncated?: true;
};

function turnWithSkills(
  header: TurnHeader, hashes: SkillHash[], delta: { fromOffset: number }, messages: InsightConversationMessage[], hasMore: boolean,
) {
  const maxSuffixBytes = Buffer.byteLength(turnSuffix(delta.fromOffset + messages.length, true));
  const limit = maxEventBytes - maxSuffixBytes - 1;
  const prefixBytesFor = (candidate: object) => Buffer.byteLength(turnPrefix(candidate, delta));
  const headerFits = (candidate: TurnHeader, skillsHash: SkillHash[]) =>
    prefixBytesFor({
      ...candidate,
      skillsHash,
      skillsHashTruncated: skillsHash.length < hashes.length || undefined,
    }) <= limit;

  let boundedHeader: TurnHeader = { ...header };
  if (Array.isArray(boundedHeader.repos)) {
    boundedHeader.repos = boundedHeader.repos.map(repo => ({
      ...repo,
      root: safeTraceLabel(repo.root, 512),
      ...(repo.branch !== undefined ? { branch: safeTraceLabel(repo.branch, 256) } : {}),
    }));
  }

  if (!headerFits(boundedHeader, []) && Array.isArray(boundedHeader.toolFiles) && boundedHeader.toolFiles.length > 0) {
    const originalTools = boundedHeader.toolFiles;
    const baseOmitted = boundedHeader.toolFilesOmitted ?? 0;
    const withTools = (kept: number): TurnHeader => ({
      ...boundedHeader,
      toolFiles: kept > 0 ? originalTools.slice(0, kept) : undefined,
      toolFilesOmitted: baseOmitted + (originalTools.length - kept),
      toolFilesTruncated: true,
    });
    let low = 0;
    let high = originalTools.length - 1;
    let best = 0;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      if (headerFits(withTools(mid), [])) {
        best = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    boundedHeader = withTools(best);
  }

  if (!headerFits(boundedHeader, []) && Array.isArray(boundedHeader.repos) && boundedHeader.repos.length > 0) {
    const originalRepos = boundedHeader.repos;
    let kept = originalRepos.length;
    while (kept > 0 && !headerFits({ ...boundedHeader, repos: originalRepos.slice(0, kept) }, [])) {
      kept--;
    }
    boundedHeader = { ...boundedHeader, repos: kept > 0 ? originalRepos.slice(0, kept) : undefined };
  }

  const skillsHash: SkillHash[] = [];
  // Keep artifact references first. Fill the remaining header budget before
  // giving any space to conversation messages.
  const baseNoTrunc = prefixBytesFor({ ...boundedHeader, skillsHash: [] });
  const baseWithTrunc = hashes.length > 0
    ? prefixBytesFor({ ...boundedHeader, skillsHash: [], skillsHashTruncated: true })
    : baseNoTrunc;
  let skillsBytes = 0;
  for (let i = 0; i < hashes.length; i++) {
    const skill = hashes[i]!;
    const clean = { ...skill, name: traceLabel(skill.name, 256), path: traceLabel(skill.path, 4096) };
    const entryBytes = Buffer.byteLength(encodeSafeEvent(clean)) + Number(skillsHash.length > 0);
    const candidateBase = i === hashes.length - 1 ? baseNoTrunc : baseWithTrunc;
    if (candidateBase + skillsBytes + entryBytes > limit) break;
    skillsBytes += entryBytes;
    skillsHash.push(clean);
  }
  return encodeTurn(
    { ...boundedHeader, skillsHash, skillsHashTruncated: skillsHash.length < hashes.length || undefined },
    delta,
    messages,
    hasMore,
    { allowDegradeOversized: false },
  );
}

function traceConversationRange(
  previous: MessageCursor | undefined, transcript: string,
  projection: ReturnType<typeof buildSafeInsightConversation> | undefined, gap: boolean, retentionBoundary: boolean,
) {
  const available = projection?.messages ?? [];
  let offset = previous?.transcript === transcript ? previous.offset : 0;
  let cursor = previous;
  let prefixSha256: string | undefined;
  let messages = available;
  let gapCleared = false;
  // An expired archive must never re-import the full transcript on rotation
  // or prefix drift. Establish a new checkpoint before showing more deltas.
  const unverified = retentionBoundary && (!offset || available.length < offset ||
    previous?.prefixSha256 !== stablePrefixSha256(available.slice(0, offset)));
  if (gap || unverified) {
    // A protected turn may have advanced the transcript without publishing
    // conversation. Prove a complete prefix before resuming visible deltas.
    messages = [];
    if (projection?.status === 'ok' && !projection.partial) {
      offset = available.length;
      prefixSha256 = stablePrefixSha256(available);
      cursor = { transcript, offset, prefixSha256 };
      gapCleared = true;
    }
    return { cursor, offset, messages, prefixSha256, gapCleared };
  }
  if (offset > 0 && projection?.status === 'ok') {
    if (available.length < offset) {
      if (!projection.partial) offset = 0;
      else {
        messages = [];
        prefixSha256 = previous?.prefixSha256;
      }
    } else {
      const candidate = stablePrefixSha256(available.slice(0, offset));
      if (previous?.prefixSha256 !== candidate) offset = 0;
      else {
        prefixSha256 = candidate;
        messages = available.slice(offset);
      }
    }
  }
  if (projection?.status === 'ok' && (!projection.partial || projection.total > offset)) {
    cursor = { transcript, offset, ...(prefixSha256 ? { prefixSha256 } : {}) };
  }
  return { cursor, offset, messages, prefixSha256, gapCleared };
}

export async function recordOncallTraceTurn({
  bot, session, protection, turn, now = new Date(), isSessionProtected,
}: TraceContext & { protection: Protection; turn: TraceTurn; isSessionProtected?: () => boolean }): Promise<void> {
  const captureKey = inputKey(session.sessionId, turn.turnId, turn.dispatchAttempt);
  const protectedNow = () => isProtected(bot, session, protection) || isSessionProtected?.() === true;
  let repoWrite: Promise<TraceRepoVersion[]> | undefined;
  let repoLeaf: string | undefined;
  let repoReferenced = false;
  const path = session.oncallTraceDir;
  try {
    if (!path || !isOncallTraceEligible(bot, session)) return;
    const target = traceLockTarget(bot, session);
    await withQueuedTraceLock(target, () => {
      if (!isOncallTraceEligible(bot, session)) return;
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
          const cliSessionId = session.cliSessionId;
          const model = session.model ?? bot.model;
          const workingDir = session.workingDir ?? meta.workingDir;
          const query = traceQuery(bot, session, cliId, workingDir);
          const header = { at, turnId: traceLabel(turnId, 256), status, terminalStatus };
          const gap = meta.protectedGap === true;
          const firstArtifactWindow = canScanFirstArtifactWindow(meta);
          const baselineRequired = meta.artifactBaselineRequired === true
            || (!meta.artifactCursor && !firstArtifactWindow);
          const progressBase: TraceProgress = {
            cliId, cliSessionId, transcriptPath: meta.transcriptPath, model, workingDir,
            status: meta.status, closedAt: meta.closedAt, updatedAt: at,
            followupAfter: session.scope === 'chat' ? meta.followupAfter : at,
            turnCount: meta.turnCount + Number(!alreadyRecorded),
            recordedTurnIds: alreadyRecorded
              ? meta.recordedTurnIds : [...meta.recordedTurnIds, key].slice(-maxRecordedTurns),
            artifactCursor: meta.artifactCursor, protectedGap: meta.protectedGap,
            artifactBaselineRequired: baselineRequired || meta.artifactBaselineRequired,
            artifactBaselineEmpty: meta.artifactBaselineEmpty,
          };

          const redacted = protectedNow();
          const resolved = redacted ? null
            : traceAttempt('resolve settled transcript', () => resolveSessionTranscriptPath(query)) ?? null;
          const native = redacted || alreadyRecorded ? undefined
            : traceAttempt('read transcript artifacts', () => withTraceTranscript(resolved, (path, kind, transcriptFd) => {
              const boundary = meta.artifactCursor;
              const canSample = !baselineRequired && (!gap || !!boundary) && (kind === 'claude' || kind === 'codex');
              // Capture the bytes along with EOF; a separate EOF-only sample
              // can become stale before the window is read.
              const snapshot = canSample ? traceTranscriptSnapshot(path, transcriptFd, boundary) : undefined;
              const end = snapshot?.end ?? traceTranscriptEnd(path, transcriptFd);
              // Every settlement must validate the persisted checkpoint against
              // the transcript actually read: a rotated/replaced file (new
              // dev/ino) or a shrunk offset must not reopen scan-zero
              // attribution. The only scan-zero exception is a confirmed-empty
              // first generation (no cursor + artifactBaselineEmpty).
              const boundaryMatches = !boundary
                ? firstArtifactWindow
                : sameArtifactFile(boundary, end) && boundary.offset <= end.offset;
              const canRead = !baselineRequired && boundaryMatches
                && (!gap || (!!boundary && sameArtifactFile(boundary, end) && boundary.offset <= end.offset));
              const captured = capturedInputs.get(captureKey);
              const artifacts = canRead
                ? readTranscriptArtifacts(kind, transcriptFd, snapshot ?? { end, from: end.offset }, boundary, turnId, captured)
                : undefined;
              const readValid = artifacts?.boundaryChanged !== true;
              return {
                end, canRead: canRead && readValid, boundaryValid: boundaryMatches && readValid,
                artifacts: readValid ? artifacts : undefined,
              };
            }));
          const projection = redacted || alreadyRecorded && gap ? undefined : traceAttempt('read conversation delta', () =>
            buildSafeInsightConversation(query, {
              offset: 0, limit: 200, maxTranscriptBytes: maxTraceTranscriptBytes,
              transcriptResolution: resolved, returnAll: true,
            }));
          const skillSnapshot = redacted || alreadyRecorded ? undefined :
            traceAttempt('hash skills', () => snapshotSkills(bot, workingDir, cliId, true));
          const hashes = skillSnapshot?.hashes ?? [];
          // A resolved Claude/Codex transcript whose native read produced no
          // result (anchor rejection or I/O failure) means tool evidence is
          // incomplete; surface that instead of looking like a turn with no tools.
          const nativeReadFailed = !!resolved
            && (resolved.kind === 'claude' || resolved.kind === 'codex')
            && !native;
          // A persisted checkpoint that no longer matches the readable transcript
          // (rotation/shrink between refresh and settlement) forbids native
          // selection. Persist the baseline-required state so a later refresh
          // rebuilds the checkpoint, and mark this event truncated.
          const boundaryInvalid = native?.boundaryValid === false;
          if (boundaryInvalid) progressBase.artifactBaselineRequired = true;

          const publish = () => {
            if (redacted || protectedNow()) {
              if (alreadyRecorded) return;
              const checkpoint = traceAttempt('checkpoint protected transcript', () =>
                withTraceTranscript(resolveSessionTranscriptPath(query), (path, _kind, transcriptFd) =>
                  traceTranscriptEnd(path, transcriptFd)));
              appendEvent(files, fd, meta,
                encodeSafeEvent({ type: 'turn_redacted', ...header, reason: 'protected_results' }),
                { ...progressBase, transcriptPath: checkpoint?.path, messageCursor: meta.messageCursor,
                  artifactCursor: checkpoint, protectedGap: true,
                  // Missing a protected checkpoint leaves an unknown history.
                  // Reestablish it even if projection clears the protected gap.
                  artifactBaselineRequired: checkpoint ? undefined : true,
                  artifactBaselineEmpty: undefined });
              return;
            }
            if (alreadyRecorded && gap) return;

            let transcriptPath = resolved?.path ?? workingDir;
            try { if (transcriptPath) transcriptPath = realpathSync(expandHomePath(transcriptPath)); }
            catch { /* Use the resolved path as the projection identity. */ }
            const transcript = JSON.stringify([cliId, cliSessionId, transcriptPath]);
            const range = traceConversationRange(meta.messageCursor, transcript, projection, gap, !!meta.retentionBoundary);
            let { cursor, offset, messages, prefixSha256 } = range;
            const delta = {
              status: projection?.status ?? 'parse_error',
              ...(projection?.partial ? { partial: true } : {}),
            };
            const turnHeader = {
              type: 'turn', ...header, dispatchAttempt,
              senderOpenId: senderOpenId && traceLabel(senderOpenId, 128),
            };
            let firstHeader: TurnHeader | undefined;
            if (!alreadyRecorded) {
              const artifacts = publishTurnArtifacts(files, turn, at, capturedInputs.get(captureKey), native?.artifacts);
              const bytedcli = bot.defaultOncall?.traceBytedcli === true ? publishBytedcliArtifacts(files, captureKey) : undefined;
              const versions = traceAttempt('write Skill version manifest', () => publishVersions(files, [], skillSnapshot));
              const dirs = traceRepoDirs(bot, workingDir);
              if (dirs.length) {
                // The optional sidecar may be absent if a shutdown or
                // protection change prevents the background write.
                repoLeaf = `repo-${sha256(Buffer.from(key)).slice(0, 32)}.json`;
                repoWrite = traceRepoVersions(dirs).catch(() => []);
              }
              firstHeader = {
                ...turnHeader, ...artifacts, ...bytedcli, ...versions,
                ...(repoLeaf ? { repoVersionsFile: `versions/${repoLeaf}` } : {}),
                toolFilesTruncated: baselineRequired || boundaryInvalid
                  || (gap && !native?.canRead) || nativeReadFailed || artifacts.toolFilesTruncated || undefined,
              };
              progressBase.transcriptPath = native?.end.path;
              if (native && !baselineRequired && native.canRead) {
                progressBase.artifactCursor = native.artifacts?.cursor ?? native.end;
                progressBase.artifactBaselineEmpty = undefined;
              }
              progressBase.protectedGap = gap && !range.gapCleared || undefined;
            }

            let currentMeta = meta;
            while (messages.length || firstHeader) {
              const batchDelta = { ...delta, fromOffset: offset };
              const batch = firstHeader
                ? turnWithSkills(firstHeader, hashes, batchDelta, messages, gap)
                : encodeTurn(turnHeader, batchDelta, messages, false);
              if (batch.encodedCount) {
                const consumed = messages.slice(0, batch.encodedCount);
                offset += batch.encodedCount;
                prefixSha256 = stablePrefixSha256(consumed, prefixSha256);
                cursor = { transcript, offset, prefixSha256 };
                messages = messages.slice(batch.encodedCount);
              } else if (!firstHeader) {
                throw new Error('session_trace_message_too_large');
              }
              // Advance only the conversation messages this event actually
              // contains. The first event also commits the artifact cursor and
              // receipt. Retried continuations never reassign native tools.
              const progress = { ...progressBase, messageCursor: cursor };
              currentMeta = appendEvent(files, fd, currentMeta, batch.event, progress);
              if (firstHeader && repoLeaf) repoReferenced = true;
              firstHeader = undefined;
            }
          };

          if (protection.withTraceProtectionFence) protection.withTraceProtectionFence(session.chatId, publish);
          else publish();
        });
      });
    });
  } catch (error) {
    warn('record settled turn', error);
    // A settled turn could not be committed within the lock-wait budget.
    // Swallowing this used to make direct record subprocesses exit 0 while
    // permanently dropping the settlement (CI 79/80). Propagate so direct
    // recorders fail non-zero and worker callers can observe/log it; the
    // business turn itself must not depend on trace recording.
    if (error instanceof FileLockTimeoutError) throw error;
  }
  finally {
    capturedInputs.delete(captureKey);
    deleteBytedcliCapture(captureKey);
  }

  if (!path || !repoReferenced || !repoWrite || !repoLeaf) return;
  // A slow Git probe must not delay sampling the transcript or a later close.
  // The turn points at a separate immutable manifest, even if it arrives after close.
  const leaf = repoLeaf;
  try {
    const repos = await repoWrite;
    await withQueuedTraceLock(traceLockTarget(bot, session), () => {
      const persist = () => {
        if (!isOncallTraceEligible(bot, session) || protectedNow()) return;
        withTraceFiles(sessionTraceRoot(bot, session), path, files => {
          const publishedRepos = publishRepoChanges(files, repos);
          withArtifactDir(files, 'versions', dir => {
            persistTraceArtifact(dir.dir, dir.fd, leaf, () => encodeSafeEvent({ schemaVersion: 1, repos: publishedRepos }) + '\n');
          });
        });
      };
      if (protection.withTraceProtectionFence) protection.withTraceProtectionFence(session.chatId, persist);
      else persist();
    });
  } catch (error) { warn('record turn repository versions', error); }
}

function unchangedProgress(meta: DiskMeta): TraceProgress {
  const {
    recordedFeedbackKeys, interruptedFeedbackKeys, threadFollowup, chatFollowup, followupAfter,
    cliId, cliSessionId, transcriptPath, model, workingDir, status, closedAt, updatedAt,
    turnCount, recordedTurnIds, messageCursor, artifactCursor, protectedGap, artifactBaselineRequired, artifactBaselineEmpty,
  } = meta;
  return {
    recordedFeedbackKeys, interruptedFeedbackKeys, threadFollowup, chatFollowup, followupAfter,
    cliId, cliSessionId, transcriptPath, model, workingDir, status, closedAt, updatedAt,
    turnCount, recordedTurnIds, messageCursor, artifactCursor, protectedGap, artifactBaselineRequired, artifactBaselineEmpty,
  };
}

/** Only the daemon's current owned session can authorize supplementary reads
 * or writes. Never trust an app, chat, thread or path from a trace artifact. */
export async function withOncallTraceSupplement<T>(
  { bot, session, protection, fresh }: TraceContext & { protection: Protection; fresh(): TraceSession | undefined },
  use: (meta: OncallTraceMeta, writer: {
    append(event: object, progress: Pick<TraceProgress, 'threadFollowup' | 'chatFollowup' | 'recordedFeedbackKeys' | 'interruptedFeedbackKeys'>): void;
    save(cursor: FollowupCursor): void;
    publish(data: string): string;
    hasFeedback(id: string, revision: number): boolean;
  }) => T,
): Promise<T | undefined> {
  const path = session.oncallTraceDir;
  if (!path || !isOncallTraceEligible(bot, session)) return;
  try {
    return await withQueuedTraceLock(traceLockTarget(bot, session), () => {
      const publish = () => {
        const row = fresh();
        if (!row || row.sessionId !== session.sessionId || row.chatId !== session.chatId
          || row.larkAppId && row.larkAppId !== bot.larkAppId || row.oncallTraceDir !== path
          || row.rootMessageId !== session.rootMessageId || row.scope !== session.scope
          || bot.protectedResults || session.protectedResults || !isOncallTraceEligible(bot, row)
          || isProtected(bot, row, protection)) return;
        return withTraceFiles(sessionTraceRoot(bot, row), path, files => {
          const stored = readMeta(files, bot, row);
          if (stored.expired) return;
          let result: T | undefined;
          withEventFile(join(files.dir, 'events.jsonl'), fd => {
            let currentMeta = reconcileAppend(files, fd, stored);
            if (currentMeta.expired || currentMeta.protectedGap || currentMeta.rootMessageId !== row.rootMessageId) return;
            result = use(currentMeta, {
              append: (event, progress) => {
                currentMeta = appendEvent(
                  files,
                  fd,
                  currentMeta,
                  encodeSafeEvent(event),
                  { ...unchangedProgress(currentMeta), ...progress },
                );
              },
              save: cursor => {
                const next: DiskMeta = {
                  ...currentMeta,
                  [row.scope === 'chat' ? 'chatFollowup' : 'threadFollowup']: cursor,
                };
                writeMeta(files, next);
                currentMeta = next;
              },
              publish: data => {
                if (Buffer.byteLength(data) > maxArtifactBytes) throw new Error('trace_artifact_too_large');
                return withArtifactDir(files, 'followups', dir => {
                  const leaf = sha256(Buffer.from(data)) + '.json';
                  const saved = persistTraceArtifact(dir.dir, dir.fd, leaf, () => data);
                  if (JSON.stringify(saved) + '\n' !== data) throw new Error('trace_followup_changed');
                  return 'followups/' + leaf;
                });
              },
              hasFeedback: (id, revision) => {
                for (const event of reverseTraceEvents(fd)) {
                  if (event.type === 'feedback' && event.feedbackId === id && event.revision === revision) return true;
                }
                return false;
              },
            });
          });
          return result;
        });
      };
      return protection.withTraceProtectionFence ? protection.withTraceProtectionFence(session.chatId, publish) : publish();
    });
  } catch (error) {
    if (!isMissing(error)) warn('write supplement', error);
  }
}

export async function recordOncallTraceClosed({
  bot, session, reason, stillClosed, onFollowupDue, now = new Date(),
}: TraceContext & { reason: string; stillClosed?: () => boolean; onFollowupDue?: () => Promise<void> }): Promise<void> {
  try {
    const path = session.oncallTraceDir;
    if (!path) return;
    let due = false;
    await withQueuedTraceLock(traceLockTarget(bot, session), () => {
      if (stillClosed && !stillClosed()) return;
      clearOncallTraceInputs(session.sessionId);
      withTraceFiles(sessionTraceRoot(bot, session), path, files => {
        const stored = readMeta(files, bot, session);
        withEventFile(join(files.dir, 'events.jsonl'), fd => {
          const meta = reconcileAppend(files, fd, stored);
          if (meta.status === 'closed') return;
          const at = now.toISOString();
          const chat = session.scope === 'chat';
          const settings = normalizeTraceFollowup(chat ? bot.defaultOncall?.traceChatFollowup : bot.defaultOncall?.traceThreadFollowup);
          // A flat chat has no thread boundary. Require a delivered reply, and
          // measure its window from delivery even if the idle close is late.
          const deliveredAt = session.lastTurn?.outcome === 'delivered' ? session.lastTurn.deliveredAt ?? session.lastTurn.at : NaN;
          const start = chat ? deliveredAt : now.getTime();
          const cursor: FollowupCursor | undefined = session.chatType === 'group' && settings?.enabled && !meta.expired && !meta.protectedGap
            && !bot.protectedResults && !session.protectedResults && (chat || session.rootMessageId)
            && (!chat || (Number.isSafeInteger(start) && start >= Date.parse(session.createdAt) && start <= now.getTime()))
            && session.rootMessageId === meta.rootMessageId && isOncallTraceEligible(bot, session)
            ? { phase: 'initial', until: start + settings.delayHours * 3600_000,
              sessionClosedAt: session.closedAt, nextAt: now.getTime(), failures: 0, messageKeys: [] } : undefined;
          appendEvent(files, fd, meta, encodeSafeEvent({ type: 'session_closed', at, reason }), {
            ...unchangedProgress(meta), status: 'closed', closedAt: at, updatedAt: at,
            [chat ? 'chatFollowup' : 'threadFollowup']: cursor,
          });
          due = !!cursor;
        });
      });
    });
    // The durable cursor is committed before any network request or callback.
    if (due && onFollowupDue) void onFollowupDue().catch(() => warn('start thread followup', undefined));
  } catch (error) {
    warn('record session close', error);
    // Same durability contract as the turn path: a lock exhaustion must not
    // look like a successful close (the audit session_closed line would be
    // permanently missing and a direct recorder would exit 0).
    if (error instanceof FileLockTimeoutError) throw error;
  }
}

/**
 * Worker/daemon policy seam: trace is best-effort telemetry and must never
 * reject into the business turn. The strict `recordOncallTraceTurn` /
 * `recordOncallTraceClosed` propagate durable lock/commit failures so direct
 * recorders exit non-zero; these wrappers contain and observe them. Keeping the
 * catch here (rather than inline in worker-pool) makes the contract unit-testable.
 */
export async function recordOncallTraceTurnBestEffort(
  args: Parameters<typeof recordOncallTraceTurn>[0],
): Promise<void> {
  try {
    await recordOncallTraceTurn(args);
  } catch (error) {
    logger.error('[oncall-trace] failed to durably record settled turn', error);
  }
}

export async function recordOncallTraceClosedBestEffort(
  args: Parameters<typeof recordOncallTraceClosed>[0],
): Promise<void> {
  try {
    await recordOncallTraceClosed(args);
  } catch (error) {
    logger.error('[oncall-trace] failed to durably record session close', error);
  }
}

/** Only use session-store paths. Never resolve a path supplied by the browser. */
export function withStoredOncallTrace<T>(
  bot: BotConfig, session: TraceSession, root: string,
  use: (files: TraceFiles, meta: OncallTraceMeta) => T, expire = false,
): T | undefined {
  const path = session.oncallTraceDir;
  if (!path || sessionTraceRoot(bot, session) !== root || !/^\d{4}-\d\d-\d\d$/.test(basename(dirname(path)))) return;
  const read = () => withTraceFiles(root, path, files => {
    let meta = readMeta(files, bot, session);
    if (meta.pendingAppend !== undefined) {
      if (!expire) throw new Error('trace_write_pending');
      withEventFile(join(files.dir, 'events.jsonl'), fd => { meta = reconcileAppend(files, fd, meta); });
      if (meta.sessionId !== session.sessionId || meta.larkAppId !== bot.larkAppId || meta.chatId !== session.chatId) return;
    }
    const value = use(files, meta);
    // Keep cursor watermarks so an explicit resume cannot re-import expired messages.
    if (expire && value === true) writeMeta(files, {
      ...meta, expired: true, retentionBoundary: true, artifactBaselineRequired: true, artifactBaselineEmpty: undefined,
      turnCount: 0, recordedTurnIds: [], recordedFeedbackKeys: undefined, interruptedFeedbackKeys: undefined,
      threadFollowup: undefined, chatFollowup: undefined, startVersions: undefined, loadedSkills: [],
    });
    return value;
  });
  return expire ? withFileLockSync(traceLockTarget(bot, session), read, { maxWaitMs: 0 }) : read();
}

/** Serialize report updates with turn settlement, protection changes and retention. */
export async function withActiveOncallTrace<T>(
  { bot, session, protection, current }: TraceContext & { protection: Protection; current?(): boolean },
  use: (files: TraceFiles, meta: OncallTraceMeta) => T,
): Promise<T | undefined> {
  const path = session.oncallTraceDir;
  if (!path || !isOncallTraceEligible(bot, session)) return;
  return withQueuedTraceLock(traceLockTarget(bot, session), () => {
    const publish = () => {
      if (bot.protectedResults || current && !current() || session.status !== 'active' || session.oncallTraceDir !== path ||
        !isOncallTraceEligible(bot, session) || isProtected(bot, session, protection)) return;
      return withStoredOncallTrace(bot, session, sessionTraceRoot(bot, session), (files, meta) => {
        if (meta.expired || meta.status !== 'active') return;
        return use(files, meta);
      });
    };
    return protection.withTraceProtectionFence ? protection.withTraceProtectionFence(session.chatId, publish) : publish();
  });
}

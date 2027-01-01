import { claudePromptSuggestion } from '../../utils/claude-prompt-suggestion.js';
import { DARWIN_SZOMB, darwinReadLiveProcessBsdInfo, darwinReadProcessLstart } from '../../utils/darwin-libproc.js';
import { FLEET_LSTART_UTC_V1_PREFIX, readFleetDurableProcessIdentity } from '../../utils/process-identity.js';
import { procStatFieldsAfterComm } from '../../utils/proc-stat.js';
import { probeProcessOpenFiles, type ProcessOpenFilesProbe } from '../../utils/process-open-files.js';
import { stripBotmuxEnvelopeBlocks, unwrapBotmuxTaskTags } from '../../utils/prompt-display-strip.js';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { shellQuote } from '../../core/cli-launch-mode.js';
import { CLI_MODEL_CHOICES } from './model-choices.js';
import { detectClaudeModels } from './claude-model-catalog.js';
import { resolveCommand } from './registry.js';
import { claudeCompactionHookCommand, claudeStopFailureHookCommand, guestGuardHookCommand, hookCommandFor, sessionReadyHookCommand, statuslineHookCommand, userPromptHookCommand } from '../hook-command.js';
import { GUEST_GUARD_HOOK_TIMEOUT_SECONDS } from '../../services/guest-guard-command.js';
import { buildAuditedClaudeHooks } from '../hook-installer.js';
import { GUEST_GUARD_SWITCHES_OFF } from '../guest-guard-hooks.js';
import type { CliAdapter, CliId, CliModelDetectionOptions, PtyHandle, SubmitRecheckResult, WriteInputContext } from './types.js';
import { createClaudeQueuedSubmitProbe } from '../../services/claude-queued-submit.js';
import {
  CLAUDE_STRIPPED_INVISIBLE_RE,
  findJsonlContainingFingerprint,
  jsonlContainsFingerprint,
  normaliseForFingerprint,
  normaliseTranscriptFingerprintCandidateSet,
  stringifyUserContent,
} from '../../services/claude-transcript.js';
import { compareClaudeTranscriptActivity, type ClaudeTranscriptActivity } from '../../services/claude-transcript-activity.js';
import { CLAUDE_REASONING_EFFORTS } from '../../services/codex-reasoning-effort.js';
import { GOAL_ENV } from '../../workflows/v3/contract.js';
import { buildBotmuxSystemPromptText } from './shared-hints.js';
import { wrapBracketedPaste } from './tui-input.js';
import { delay, scaleMs } from '../../utils/timing.js';
import { discoverClaudeFamilySessions } from '../../services/resumable-session-discovery.js';
import { builtinPluginDirForSession } from '../../skills/workflow-node-plugin-dir.js';
import { builtinSkillsOffered } from '../../skills/injection-mode.js';
import { ensureLeadOnlyPluginDir } from '../../skills/lead-only-guard.js';
import { ensureBotReadOnlyPluginDir } from '../../skills/bot-read-only-guard.js';
import { effectiveReadOnlyToolOptions } from '../../core/read-only-tool-options.js';
import { withSubstituteReadOnlyGuard } from '../../skills/substitute-read-only-guard.js';
import { ensureClaudeWakeMod } from '../../skills/claude-wake-mod.js';
import { CLAUDE_NATIVE_WAKE_MARKER, supportsClaudeNativeWakeMod } from '../../services/claude-native-wake.js';
import { resolveClaudeAdvisorLaunch } from '../../services/claude-advisor-session.js';
import { decideStartupSwitchConfirm } from '../../utils/claude-switch-confirm.js';
import { unwrapClaudePastedContent } from '../../utils/prompt-display-strip.js';
import { botmuxGatewayServerConfig } from '../../core/plugins/mcp/gateway-installer.js';

/** Resolve cwd to its canonical (symlink-free) absolute path for project-hash
 *  computation. Claude Code itself runs `process.cwd()` which the kernel returns
 *  already realpath'd via getcwd(3) — so its on-disk project hash always reflects
 *  the realpath, not the symlink we may have spawned it under. We must mirror
 *  that here, otherwise a deployment whose `workingDir` is a symlink (e.g.
 *  `/home/user` → `/data00/home/user`) computes the wrong project dir, the
 *  bridge watcher tails a non-existent file, submit-confirm never sees the
 *  user line, and the no-`botmux send` fallback never emits. realpathSync
 *  throws on non-existent paths — fall back to the raw cwd in that case so a
 *  pre-existence check upstream can still report a useful error. */
function realpathCwd(cwd: string): string {
  try { return realpathSync(cwd); } catch { return cwd; }
}

/** The default Claude Code data root (`CLAUDE_CONFIG_DIR` equivalent): where
 *  `projects/`, `sessions/`, `tasks/`, `keybindings.json` and `settings.json`
 *  live. Claude-family forks (e.g. Seed CLI) relocate this — every helper below
 *  takes an optional `dataDir` so the same machinery drives both. Defaulting to
 *  `~/.claude` keeps all existing call sites byte-for-byte unchanged. */
export const DEFAULT_CLAUDE_DATA_DIR = join(homedir(), '.claude');

/** Maximum UTF-8 payload for one tmux `send-keys -l` burst. A whole long line
 *  is enough to trip Claude Code's paste detector even when line-to-line sends
 *  are throttled, so split every non-empty line into small, paced chunks. */
export const CLAUDE_INPUT_CHUNK_BYTES = 96;

/** Split without cutting a Unicode code point or exceeding the byte budget. */
export function chunkTextByUtf8Bytes(
  text: string,
  maxBytes: number = CLAUDE_INPUT_CHUNK_BYTES,
): string[] {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 4) {
    throw new RangeError('maxBytes must be an integer >= 4');
  }
  const chunks: string[] = [];
  let chunk = '';
  let chunkBytes = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, 'utf8');
    if (chunk && chunkBytes + charBytes > maxBytes) {
      chunks.push(chunk);
      chunk = '';
      chunkBytes = 0;
    }
    chunk += char;
    chunkBytes += charBytes;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

/** Resolve the JSONL transcript path Claude Code writes user/assistant turns to.
 *  Claude Code's project-hash scheme replaces every non-[A-Za-z0-9-] char with `-`
 *  (observed: `/foo/life_workspace` → `-foo-life-workspace`; `/`, `.`, `_` all become `-`).
 *  Always operates on realpath(cwd) — see realpathCwd above. */
export function claudeJsonlPathForSession(sessionId: string, cwd: string, dataDir: string = DEFAULT_CLAUDE_DATA_DIR): string {
  const projectHash = realpathCwd(cwd).replace(/[^A-Za-z0-9-]/g, '-');
  return join(dataDir, 'projects', projectHash, `${sessionId}.jsonl`);
}

/** Resolve the actual jsonl path, handling Claude's long-cwd truncation: for a
 *  >200-char slug the project dir is `slug[0:200]-<opaque6>`, so glob by the
 *  session UUID (collision-free) instead of guessing the hash. Returns the
 *  exact slug path when it exists (normal case), the unique glob hit for long
 *  slugs, or null when absent/ambiguous. */
export function resolveClaudeJsonlPath(sessionId: string, cwd: string, dataDir: string = DEFAULT_CLAUDE_DATA_DIR): string | null {
  const isFile = (path: string): boolean => {
    try { return statSync(path).isFile(); } catch { return false; }
  };
  const exact = claudeJsonlPathForSession(sessionId, cwd, dataDir);
  if (isFile(exact)) return exact;
  const projectHash = realpathCwd(cwd).replace(/[^A-Za-z0-9-]/g, '-');
  if (projectHash.length <= 200) return null;
  const projectsDir = join(dataDir, 'projects');
  const target = `${sessionId}.jsonl`;
  let entries: string[];
  try { entries = readdirSync(projectsDir); } catch { return null; }
  const prefix = projectHash.slice(0, 200);
  const hits = entries
    .filter(name => name === projectHash || name.startsWith(`${prefix}-`))
    .map(name => join(projectsDir, name, target))
    .filter(isFile);
  return hits.length === 1 ? hits[0]! : null;
}

export interface ClaudeResumeTargetSyncResult {
  targetPath: string;
  sourcePath?: string;
  copied: boolean;
}

const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESUME_COPY_BUFFER_BYTES = 64 * 1024;

interface ClaudeResumeCandidate {
  path: string;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  dev: number;
  ino: number;
}

function isStrictDescendant(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function lstatIfPresent(path: string): import('node:fs').Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function assertSafeResumeTargetLeaf(targetPath: string, projectsRootReal: string): void {
  const targetStats = lstatIfPresent(targetPath);
  if (!targetStats) return;
  if (targetStats.isSymbolicLink() || !targetStats.isFile()) {
    throw new Error(`unsafe Claude resume target (expected a regular file): ${targetPath}`);
  }
  const targetReal = realpathSync(targetPath);
  if (!isStrictDescendant(projectsRootReal, targetReal)) {
    throw new Error(`unsafe Claude resume target outside projects root: ${targetPath}`);
  }
}

function writeAllSync(fd: number, buffer: Buffer, length: number): void {
  let offset = 0;
  while (offset < length) {
    const written = writeSync(fd, buffer, offset, length - offset);
    if (written <= 0) throw new Error('short write while syncing Claude resume transcript');
    offset += written;
  }
}

/**
 * Copy a scanned regular source into a same-directory private temp file, then
 * atomically replace the target leaf. Source and temp descriptors are pinned
 * with O_NOFOLLOW + inode checks so a child-planted symlink cannot redirect
 * the privileged worker between scan and copy.
 */
function atomicCopyClaudeResumeTranscript(
  source: ClaudeResumeCandidate,
  targetPath: string,
  projectsRootReal: string,
): void {
  const targetDir = dirname(targetPath);
  mkdirSync(targetDir, { recursive: true });
  const targetDirStats = lstatSync(targetDir);
  if (targetDirStats.isSymbolicLink() || !targetDirStats.isDirectory()) {
    throw new Error(`unsafe Claude resume target directory: ${targetDir}`);
  }
  const targetDirReal = realpathSync(targetDir);
  if (!isStrictDescendant(projectsRootReal, targetDirReal)) {
    throw new Error(`unsafe Claude resume target directory outside projects root: ${targetDir}`);
  }

  const resolvedTargetPath = join(targetDirReal, basename(targetPath));
  assertSafeResumeTargetLeaf(resolvedTargetPath, projectsRootReal);

  const tempPath = join(
    targetDirReal,
    `.${basename(targetPath)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
  );
  const noFollow = process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW ?? 0);
  let sourceFd: number | undefined;
  let tempFd: number | undefined;
  try {
    const rescanned = lstatSync(source.path);
    if (
      rescanned.isSymbolicLink()
      || !rescanned.isFile()
      || rescanned.dev !== source.dev
      || rescanned.ino !== source.ino
      || rescanned.size !== source.size
      || rescanned.mtimeMs !== source.mtimeMs
      || rescanned.ctimeMs !== source.ctimeMs
    ) {
      throw new Error(`unsafe Claude resume source changed after scan: ${source.path}`);
    }
    const sourceReal = realpathSync(source.path);
    if (!isStrictDescendant(projectsRootReal, sourceReal)) {
      throw new Error(`unsafe Claude resume source outside projects root: ${source.path}`);
    }

    sourceFd = openSync(source.path, fsConstants.O_RDONLY | noFollow);
    const openedSource = fstatSync(sourceFd);
    if (
      !openedSource.isFile()
      || openedSource.dev !== source.dev
      || openedSource.ino !== source.ino
    ) {
      throw new Error(`unsafe Claude resume source raced while opening: ${source.path}`);
    }

    tempFd = openSync(
      tempPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow,
      0o600,
    );
    const buffer = Buffer.allocUnsafe(RESUME_COPY_BUFFER_BYTES);
    let copiedBytes = 0;
    while (true) {
      const count = readSync(sourceFd, buffer, 0, buffer.length, null);
      if (count === 0) break;
      writeAllSync(tempFd, buffer, count);
      copiedBytes += count;
    }

    const sourceAfterCopy = fstatSync(sourceFd);
    if (
      sourceAfterCopy.dev !== openedSource.dev
      || sourceAfterCopy.ino !== openedSource.ino
      || sourceAfterCopy.size !== openedSource.size
      || sourceAfterCopy.mtimeMs !== openedSource.mtimeMs
      || sourceAfterCopy.ctimeMs !== openedSource.ctimeMs
      || copiedBytes !== openedSource.size
    ) {
      throw new Error(`Claude resume source changed while copying: ${source.path}`);
    }
    const tempStats = fstatSync(tempFd);
    if (!tempStats.isFile() || tempStats.nlink !== 1 || tempStats.size !== copiedBytes) {
      throw new Error(`unsafe Claude resume temporary copy: ${tempPath}`);
    }

    closeSync(sourceFd);
    sourceFd = undefined;
    closeSync(tempFd);
    tempFd = undefined;

    // Re-check immediately before rename. rename replaces a raced leaf symlink
    // itself instead of following it, so the destination can never write
    // through to the symlink target.
    assertSafeResumeTargetLeaf(resolvedTargetPath, projectsRootReal);
    const tempPathStats = lstatSync(tempPath);
    if (
      tempPathStats.isSymbolicLink()
      || !tempPathStats.isFile()
      || tempPathStats.dev !== tempStats.dev
      || tempPathStats.ino !== tempStats.ino
    ) {
      throw new Error(`unsafe Claude resume temporary path changed before rename: ${tempPath}`);
    }
    renameSync(tempPath, resolvedTargetPath);
  } catch (error) {
    if (sourceFd !== undefined) {
      try { closeSync(sourceFd); } catch { /* best effort */ }
    }
    if (tempFd !== undefined) {
      try { closeSync(tempFd); } catch { /* best effort */ }
    }
    try { unlinkSync(tempPath); } catch { /* absent or already renamed */ }
    throw error;
  }
}

/**
 * Claude stores a session transcript under the hash of the cwd where that
 * session last ran. Botmux's `/cd` deliberately keeps the logical session id,
 * so a later `claude --resume <id>` from the new cwd would otherwise look in a
 * different project directory and fail twice before falling back to a clean
 * session.
 *
 * Before a cold resume, find the newest copy of this exact session id anywhere
 * under the effective Claude data root and mirror it into the new cwd's project
 * directory. Copies are retained in older project directories because they are
 * useful native Claude history; choosing the newest candidate on every resume
 * prevents a later `/cd` back to an earlier cwd from reviving a stale branch.
 *
 * The Claude data root is writable by the sandboxed CLI while this helper runs
 * in the unsandboxed worker. Treat every scanned leaf as hostile: UUID-gate the
 * filename, reject symlink/non-regular source and target entries, enforce
 * realpath containment, and atomically replace the target via a private temp
 * inode so copy cannot read or write through a child-planted symlink.
 */
export function syncClaudeResumeTargetToCwd(
  sessionId: string,
  cwd: string,
  dataDir: string = DEFAULT_CLAUDE_DATA_DIR,
): ClaudeResumeTargetSyncResult {
  if (!SESSION_UUID_RE.test(sessionId)) {
    throw new Error(`invalid Claude resume session id: ${sessionId}`);
  }
  const targetPath = claudeJsonlPathForSession(sessionId, cwd, dataDir);
  const projectsDir = join(dataDir, 'projects');
  if (!existsSync(projectsDir)) return { targetPath, copied: false };

  const dataDirStats = lstatSync(dataDir);
  if (dataDirStats.isSymbolicLink() || !dataDirStats.isDirectory()) {
    throw new Error(`unsafe Claude data root: ${dataDir}`);
  }
  const dataRootReal = realpathSync(dataDir);
  const projectsDirStats = lstatSync(projectsDir);
  if (projectsDirStats.isSymbolicLink() || !projectsDirStats.isDirectory()) {
    throw new Error(`unsafe Claude projects root: ${projectsDir}`);
  }
  const projectsRootReal = realpathSync(projectsDir);
  if (dirname(projectsRootReal) !== dataRootReal) {
    throw new Error(`unsafe Claude projects root outside data root: ${projectsDir}`);
  }
  assertSafeResumeTargetLeaf(targetPath, projectsRootReal);

  const candidates: ClaudeResumeCandidate[] = [];
  for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const bucketDir = join(projectsDir, entry.name);
    let bucketReal: string;
    try {
      const bucketStats = lstatSync(bucketDir);
      if (bucketStats.isSymbolicLink() || !bucketStats.isDirectory()) continue;
      bucketReal = realpathSync(bucketDir);
      if (!isStrictDescendant(projectsRootReal, bucketReal)) continue;
    } catch { continue; }
    const path = join(projectsDir, entry.name, `${sessionId}.jsonl`);
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      const candidateReal = realpathSync(path);
      if (!isStrictDescendant(projectsRootReal, candidateReal)) continue;
      candidates.push({
        path,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        size: stat.size,
        dev: stat.dev,
        ino: stat.ino,
      });
    } catch { /* candidate disappeared while scanning */ }
  }
  if (candidates.length === 0) return { targetPath, copied: false };

  candidates.sort((a, b) => compareClaudeTranscriptActivity(b, a) || a.path.localeCompare(b.path));
  const newest = candidates[0];
  if (newest.path === targetPath) return { targetPath, sourcePath: newest.path, copied: false };

  atomicCopyClaudeResumeTranscript(newest, targetPath, projectsRootReal);
  return { targetPath, sourcePath: newest.path, copied: true };
}

/** botmux ships its built-in skills as a Claude Code plugin here and injects it
 *  per-session via `--plugin-dir` (see buildArgs). Kept out of the global
 *  `~/.claude/skills` so a standalone `claude` never surfaces (and mis-fires)
 *  them. Single source of truth for both the adapter's `pluginDir` field and
 *  the spawn-time flag. */
const CLAUDE_PLUGIN_DIR = join(homedir(), '.botmux', 'claude-plugin');

/** Effort levels Claude Code's `--effort` flag accepts (claude 2.1.259), taken
 *  from the same catalog the config gate and the dashboard selector read, so the
 *  accepted set cannot drift between them. The shared `reasoningEffort` type is a
 *  superset — `ultra` is a codex/traex level Claude rejects. */
const CLAUDE_EFFORT_LEVELS = new Set<string>(CLAUDE_REASONING_EFFORTS);

function currentFileSize(path: string): number {
  if (!existsSync(path)) return 0;
  try { return statSync(path).size; } catch { return 0; }
}

function readDeltaText(path: string, fromByte: number): string | undefined {
  if (!existsSync(path)) return undefined;
  let size: number;
  try { size = statSync(path).size; } catch { return undefined; }
  if (size <= fromByte) return undefined;
  const len = size - fromByte;
  const buf = Buffer.alloc(len);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buf, 0, len, fromByte);
  } finally {
    closeSync(fd);
  }
  return buf.toString('utf8');
}

function deltaHasSubmit(
  path: string,
  fromByte: number,
  payloadMatches: (candidate: string) => boolean,
): boolean {
  const text = readDeltaText(path, fromByte);
  if (!text) return false;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let event: any;
    try { event = JSON.parse(line); } catch { continue; }
    let content: string;
    if (event?.message?.role === 'user' && typeof event.message.content === 'string') {
      content = event.message.content;
    } else if (event?.type === 'queue-operation' && event.operation === 'enqueue') {
      content = typeof event.content === 'string' ? event.content : stringifyUserContent(event.content);
    } else {
      continue;
    }
    const candidates = normaliseTranscriptFingerprintCandidateSet(content).candidates;
    if (candidates.some(payloadMatches)) return true;
  }
  return false;
}

/** Transcript marker of an executed slash command. Claude Code records every
 *  command it runs as a user line carrying `<command-name>/name</command-name>`:
 *  local commands (`/effort`, `/model`, `/rename`, `/clear`…) together with
 *  their `<local-command-stdout>`, prompt commands as the submitted message.
 *  A line left in the composer (its Enter coalesced into a paste burst) or
 *  still buffered by a CLI that is not reading input yet records nothing. */
export function claudeCommandRecordMarker(commandLine: string): string | undefined {
  const name = commandLine.trim().split(/\s+/, 1)[0] ?? '';
  if (!/^\/[\w:.-]+$/.test(name)) return undefined;
  return `<command-name>${name}</command-name>`;
}

async function waitForSubmit(
  path: string,
  baseByte: number,
  timeoutMs: number,
  payloadMatches: (candidate: string) => boolean,
): Promise<boolean> {
  const deadline = Date.now() + scaleMs(timeoutMs);
  while (Date.now() < deadline) {
    if (deltaHasSubmit(path, baseByte, payloadMatches)) return true;
    await delay(100);
  }
  return false;
}

export const CLAUDE_MIN_FALLBACK_FINGERPRINT_LEN = 10;

/**
 * Normalize line endings and strip invisible/formatting characters that trigger
 * Claude Code 2.1's "Removed X invisible characters · review and press Enter to send"
 * barrier.
 *
 * Note on ZWJ/ZWNJ: Stripping \u200C (ZWNJ) and \u200D (ZWJ) here is an intentional
 * trade-off: it simplifies TUI input sanitization and eliminates review prompts,
 * even though it may decompose emoji sequences or certain non-Latin ligatures in TUI input.
 */
export function sanitizeClaudeInput(content: string): string {
  if (typeof content !== 'string') return '';
  return content
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(CLAUDE_STRIPPED_INVISIBLE_RE, '');
}

/** Lark metadata headers prepended to user messages (e.g. quote hint and foreign bot handoff).
 *  Supports both Chinese and English i18n templates. Sticky matching is driven
 *  only at line starts (or where a prior removal creates one) by the scanner below. */
const LARK_METADATA_HEADER_STICKY_RE = /\[(?:(?:用户引用了消息|User quoted a message)[^\]\n]*|来自\s+[^\]\n]+?\s+的 @mention|@mention from\s+[^\]\n]+?)\]\s*/y;
const JAVASCRIPT_MULTILINE_BREAK_RE = new RegExp(`[${String.fromCharCode(13, 10, 0x2028, 0x2029)}]`, 'g');

function stripLarkMetadataHeaders(text: string): string {
  const source = text.trimStart();
  const kept: string[] = [];
  let copyFrom = 0;
  let cursor = 0;
  while (cursor < source.length) {
    LARK_METADATA_HEADER_STICKY_RE.lastIndex = cursor;
    if (LARK_METADATA_HEADER_STICKY_RE.exec(source)) {
      kept.push(source.slice(copyFrom, cursor));
      cursor = LARK_METADATA_HEADER_STICKY_RE.lastIndex;
      copyFrom = cursor;
      continue;
    }
    JAVASCRIPT_MULTILINE_BREAK_RE.lastIndex = cursor;
    if (!JAVASCRIPT_MULTILINE_BREAK_RE.exec(source)) break;
    cursor = JAVASCRIPT_MULTILINE_BREAK_RE.lastIndex;
  }
  kept.push(source.slice(copyFrom));
  return kept.join('').trim();
}

/** Strip BotMux system envelopes and metadata headers from prompt content
 *  to extract the unique user payload for submit fingerprinting.
 *
 *  All BotMux turns share identical XML wrappers (<botmux_reminder>,
 *  <botmux_routing>, <identity>, etc.) and header annotations ([用户引用了消息...],
 *  [来自...的 @mention], [@mention from ...]). Using the raw envelope causes all sessions
 *  across the machine to share the exact same 30-char fingerprint, leading to false-positive
 *  submit confirmations against sibling/other sessions and leaving prompts
 *  stuck unsubmitted in the CLI input box.
 *
 *  Semantics: exact for every well-formed block shape botmux renders (plain / attributed /
 *  self-closing open tags, matched close tags). Inputs whose *user text itself* contains
 *  malformed nests of these tag literals (e.g. a literal '<role <sender/>' soup botmux never
 *  emits) are handled on a best-effort basis with no byte-for-byte guarantee; the scanner is
 *  linear (O(N)) even on such pathological input. */
export function extractMessageContentForFingerprint(
  content: string,
  options: { unwrapPastedContent?: boolean } = {},
): string {
  if (typeof content !== 'string') return '';
  // Only transcript read-back may discard Claude's transport shell. Outbound
  // logical input keeps a literal pasted_content element as part of its identity.
  const unwrappedContent = options.unwrapPastedContent === false
    ? content
    : unwrapClaudePastedContent(content);

  // 1. Fast, linear search for <user_message>...</user_message> (avoids regex quadratic backtracking)
  const openTag = '<user_message>';
  const closeTag = '</user_message>';
  const openIdx = unwrappedContent.indexOf(openTag);
  if (openIdx !== -1) {
    const closeIdx = unwrappedContent.indexOf(closeTag, openIdx + openTag.length);
    if (closeIdx !== -1) {
      const inner = unwrappedContent.slice(openIdx + openTag.length, closeIdx);
      // Unwrap <botmux_task ...>...</botmux_task> wrapper tags (preserving the
      // inner instruction body) so truncated task-envelope turns still produce
      // a submit fingerprint matching the recorded user line.
      const unwrapped = inner
        .replace(/^\s*<botmux_task\b[^>]*>\s*/i, '')
        .replace(/\s*<\/botmux_task>\s*$/i, '');
      const cleaned = stripLarkMetadataHeaders(unwrapped);
      if (cleaned.length > 0) return cleaned;
      const rawCleaned = inner.trim();
      if (rawCleaned.length > 0) return rawCleaned;
    }
  }

  // 2. Fallback for hook injection mode or bare transcript mode where <user_message> is omitted.
  //    Walks all known envelope blocks (<summary_memory>, <chat_context_policy>, <chat_context>, etc.),
  //    unwraps <botmux_task> tags (keeping the task body), and strips metadata headers.
  const stripped = unwrapBotmuxTaskTags(stripBotmuxEnvelopeBlocks(unwrappedContent));
  const cleaned = stripLarkMetadataHeaders(stripped);
  return cleaned.length > 0 ? cleaned : unwrappedContent.trim();
}

export function makeSubmitFingerprint(
  content: string,
  len = 30,
  options: { unwrapPastedContent?: boolean } = {},
): string | undefined {
  const sanitized = sanitizeClaudeInput(content);
  // Submit fingerprints describe outbound logical input by default. Transcript
  // read-back callers must opt into transport-shell removal explicitly.
  const payload = extractMessageContentForFingerprint(sanitized, {
    unwrapPastedContent: options.unwrapPastedContent ?? false,
  });
  const collapsed = normaliseForFingerprint(payload || sanitized);
  return collapsed.length > 0 ? collapsed.substring(0, len) : undefined;
}

/** Returns the absolute path to Claude Code's per-process session state file.
 *  Claude writes `{pid, sessionId, cwd, procStart, status, updatedAt, ...}`
 *  here. Empirical scope (Claude Code 2.1.123): `status` and `updatedAt`
 *  refresh on every state change, but `sessionId` is written ONCE at
 *  process start. `--resume` is a fresh spawn → fresh pid file with the
 *  resumed id; in-pane `/clear` does NOT rewrite the pid file's
 *  `sessionId` even though it rotates the on-disk jsonl. Callers that
 *  rely on this for rotation tracking must therefore treat a "matching
 *  sessionId" answer as "no spawn-time rotation observed", not "no
 *  rotation at all" — the latter requires fingerprint corroboration.
 *  Claude Code 2.1.305/2.1.306 rewrite `sessionId` on `/clear` as well
 *  (observed 2026-10-22: the record named the post-clear transcript). */
export function claudePidStatePath(pid: number, dataDir: string = DEFAULT_CLAUDE_DATA_DIR): string {
  return join(dataDir, 'sessions', `${pid}.json`);
}

/** Linux-only: read /proc/<pid>/stat field 22 (starttime). Returns null when
 *  /proc isn't available or the stat line is unreadable/malformed; callers
 *  decide whether to fail closed or skip validation for their platform. */
function readProcStarttime(pid: number): string | null {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // pid (comm) state ppid pgrp ... — comm may contain spaces/parens, so
    // anchor on the LAST ')' before splitting the remaining fields.
    const closeParen = raw.lastIndexOf(')');
    if (closeParen < 0) return null;
    const fields = raw.slice(closeParen + 2).trim().split(/\s+/);
    // Post-')' field 1 is state; starttime is field 22 → index 19 here.
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

/** Re-read delays for a pid-state record caught mid-rewrite. Claude rewrites
 *  the record in place — never through a rename — on every state change,
 *  including the busy→idle edge the worker judges a finished turn on:
 *    - the native build opens it without O_TRUNC, writes, then ftruncates
 *      (strace, 2.1.309): a record that shrinks reads as the new JSON followed
 *      by the old record's tail until the ftruncate lands;
 *    - a writer that truncates first (Node's writeFileSync: O_TRUNC → write)
 *      leaves it empty until the write lands.
 *  Either window lies between two consecutive syscalls of the writer and stays
 *  open only while it waits to be scheduled again; 45ms of re-reads outlasts
 *  that on a loaded host. Read once, such a record made the unread-turn check
 *  tell the group a reply was lost that the next bridge tick delivered. */
const PID_STATE_REREAD_DELAYS_MS = [5, 15, 25];

function sleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

let pidStateRereadSleepFn: (ms: number) => void = sleepSyncMs;

/** Test seam: the re-reads sleep SYNCHRONOUSLY, so a test cannot finish the
 *  rewrite from a timer; it passes a sleep that does. Pass null to restore the
 *  real sleep. */
export function setClaudePidStateRereadSleepForTests(fn: ((ms: number) => void) | null): void {
  pidStateRereadSleepFn = fn ?? sleepSyncMs;
}

/** readClaudePidState's answer for a record that exists but never parsed
 *  within the re-reads: still mid-rewrite, not absent. */
const PID_STATE_MID_REWRITE = Symbol('pid-state record mid-rewrite');

/** The parsed pid-state record; undefined when there is none, or
 *  PID_STATE_MID_REWRITE when it never parses. Only a record that exists but
 *  does not parse is re-read: a missing one is the common answer for a pid that
 *  is not Claude, polled every tick. */
function readClaudePidState(path: string): unknown {
  for (let attempt = 0; ; attempt++) {
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      return undefined;
    }
    try {
      return JSON.parse(text);
    } catch {
      if (attempt >= PID_STATE_REREAD_DELAYS_MS.length) return PID_STATE_MID_REWRITE;
      pidStateRereadSleepFn(PID_STATE_REREAD_DELAYS_MS[attempt]!);
    }
  }
}

export interface ClaudePidJsonlResolveOptions {
  /** An adopted pane's recorded cwd is the stable anchor when two copies are
   *  byte-for-byte equally active. Managed cold resumes instead prefer the
   *  launch cwd: syncClaudeResumeTargetToCwd has just mirrored the resume
   *  source there, and worktree-state restoration may move only the pid cwd. */
  preferPidCwdOnTie?: boolean;
}

/** Resolve Claude Code's authoritative current session id via
 *  ~/.claude/sessions/<pid>.json. Validates pid + sessionId UUID + cwd so a
 *  stale or unrelated pid file can't redirect us to the wrong jsonl. On Linux
 *  also matches procStart against /proc/<pid>/stat to reject PID reuse. If
 *  procStart is present but cannot be verified on Linux, fail closed; callers
 *  fall back to fingerprint detection. */
export function resolveJsonlFromPid(pid: number, expectedCwd: string, dataDir: string = DEFAULT_CLAUDE_DATA_DIR, opts: ClaudePidJsonlResolveOptions = {}): { path: string; cliSessionId: string } | null {
  const resolved = resolveJsonlFromPidState(pid, expectedCwd, dataDir, opts);
  return resolved === 'mid-rewrite' ? null : resolved;
}

function claudeTranscriptActivity(path: string): (ClaudeTranscriptActivity & { path: string }) | null {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return null;
    return { path, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  }
}

/** resolveJsonlFromPid, telling a record Claude is still rewriting past the
 *  re-reads ('mid-rewrite': an answer exists but cannot be read yet) apart
 *  from no usable answer at all (null). */
export function resolveJsonlFromPidState(pid: number, expectedCwd: string, dataDir: string = DEFAULT_CLAUDE_DATA_DIR, opts: ClaudePidJsonlResolveOptions = {}): { path: string; cliSessionId: string } | 'mid-rewrite' | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const parsed: any = readClaudePidState(claudePidStatePath(pid, dataDir));
  if (parsed === PID_STATE_MID_REWRITE) return 'mid-rewrite';
  if (!parsed || typeof parsed !== 'object') return null;
  if (parsed.pid !== pid) return null;
  if (typeof parsed.sessionId !== 'string' || !SESSION_UUID_RE.test(parsed.sessionId)) return null;
  if (typeof parsed.cwd !== 'string') return null;
  // Identity check: procStart matching against /proc/<pid>/stat field 22 is
  // the strong signal that this pid file belongs to the live process (rules
  // out pid reuse). When that holds, Claude's recorded cwd is authoritative
  // even if it disagrees with `expectedCwd` — the worker's cliCwd can drift
  // (e.g. a schedule resumes a session with a different workingDir than the
  // original spawn, but Claude itself loads the session with its own cwd).
  // When procStart is unavailable/unverifiable, fall back to cwd equality as
  // the only remaining sanity check. Realpath both sides so a symlinked
  // workingDir (/home/x → /data00/home/x) still matches Claude's canonical
  // cwd from getcwd(3).
  let procStartVerified = false;
  if (typeof parsed.procStart === 'string') {
    const live = readProcStarttime(pid);
    if (live === null && process.platform === 'linux') return null;
    if (live !== null) {
      if (live !== parsed.procStart) return null;
      procStartVerified = true;
    }
  }
  if (!procStartVerified && realpathCwd(parsed.cwd) !== realpathCwd(expectedCwd)) return null;

  // An in-session cwd change updates the pid record, not necessarily the
  // transcript's bucket. Worktree restoration can likewise chdir while Claude
  // continues appending to the launch-cwd copy synced for --resume. When both
  // buckets hold this sid, select by observed file activity instead of blindly
  // preferring either cwd. Exact ties are stable: expected cwd for managed
  // resumes, pid cwd for adopted panes.
  const pidPath = resolveClaudeJsonlPath(parsed.sessionId, parsed.cwd, dataDir);
  const expectedPath = resolveClaudeJsonlPath(parsed.sessionId, expectedCwd, dataDir);
  let path = pidPath ?? expectedPath
    ?? claudeJsonlPathForSession(parsed.sessionId, parsed.cwd, dataDir);
  if (pidPath && expectedPath && pidPath !== expectedPath) {
    const pidActivity = claudeTranscriptActivity(pidPath);
    const expectedActivity = claudeTranscriptActivity(expectedPath);
    if (pidActivity && expectedActivity) {
      const activityOrder = compareClaudeTranscriptActivity(pidActivity, expectedActivity);
      path = activityOrder > 0 ? pidPath
        : activityOrder < 0 ? expectedPath
        : opts.preferPidCwdOnTie ? pidPath : expectedPath;
    } else if (expectedActivity) {
      path = expectedPath;
    }
  }
  return { path, cliSessionId: parsed.sessionId };
}

interface OpenClaudeSessionFiles {
  sessionIds: string[];
  /** Full paths from direct top-level transcript fds. Tasks fds intentionally
   *  have no path here: they prove only a session id, not its project bucket. */
  transcriptPaths: string[];
}

/** The raw open-file paths of a Linux process, or undefined when its fd table
 *  is unreadable (a gone process, or permission refused). */
function readLinuxProcOpenFilePaths(pid: number): string[] | undefined {
  let entries: string[];
  try {
    entries = readdirSync(`/proc/${pid}/fd`);
  } catch {
    return undefined;
  }
  const targets: string[] = [];
  for (const name of entries) {
    try {
      targets.push(readlinkSync(`/proc/${pid}/fd/${name}`));
    } catch {
      // The descriptor closed between readdir and readlink.
    }
  }
  return targets;
}

function classifyOpenClaudeSessionFiles(targets: readonly string[], dataDir: string): OpenClaudeSessionFiles {
  const canonicalDataDir = realpathCwd(dataDir);
  const tasksPrefixes = [...new Set([dataDir, canonicalDataDir])]
    .map(root => join(root, 'tasks') + '/');
  // The kernel returns realpath'd fd targets while callers may use a logical
  // dataDir. Match both task roots, and likewise both config-dir basenames for
  // direct transcript fds. Every prefix keeps its trailing slash boundary.
  const projectsInfixes = [...new Set([basename(dataDir), basename(canonicalDataDir)])]
    .map(name => `/${name}/projects/`);
  const sessionIds = new Set<string>();
  const transcriptPaths = new Set<string>();
  for (const target of targets) {
    const tasksPrefix = tasksPrefixes.find(prefix => target.startsWith(prefix));
    if (tasksPrefix) {
      const sid = target.slice(tasksPrefix.length).split('/')[0];
      if (sid && SESSION_UUID_RE.test(sid)) sessionIds.add(sid);
      continue;
    }
    if (!target.endsWith('.jsonl')) continue;
    const projectsInfix = projectsInfixes.find(infix => target.includes(infix));
    if (!projectsInfix) continue;
    const projectsAt = target.lastIndexOf(projectsInfix);
    if (projectsAt < 0) continue;
    const base = target.split('/').pop() ?? '';
    const sid = base.endsWith('.jsonl') ? base.slice(0, -'.jsonl'.length) : '';
    if (!sid || !SESSION_UUID_RE.test(sid)) continue;
    sessionIds.add(sid);
    const relative = target.slice(projectsAt + projectsInfix.length);
    // Never pin a subagent transcript as the main session. Only the exact
    // <project-bucket>/<sid>.jsonl shape carries path-level session evidence.
    if (relative.split('/').length === 2) transcriptPaths.add(target);
  }
  return { sessionIds: [...sessionIds], transcriptPaths: [...transcriptPaths] };
}

function probeOpenClaudeSessionFiles(pid: number, dataDir: string): OpenClaudeSessionFiles {
  const empty: OpenClaudeSessionFiles = { sessionIds: [], transcriptPaths: [] };
  if (!Number.isInteger(pid) || pid <= 0) return empty;
  if (process.platform !== 'linux') return empty;
  const targets = readLinuxProcOpenFilePaths(pid);
  if (targets === undefined) return empty;
  return classifyOpenClaudeSessionFiles(targets, dataDir);
}

/** Linux-only: probe `/proc/<pid>/fd` for any signal that reveals Claude's
 *  CURRENT sessionId — not the spawn-time one the pid file records. Two
 *  signals are checked:
 *    1. Direct `.jsonl` symlinks under `~/.claude/projects/...` — Claude
 *       opens-writes-closes per event, so this only hits if the probe
 *       lands during a write window.
 *    2. `~/.claude/tasks/<sessionId>(/...)` symlinks — Claude holds the
 *       tasks directory and its `.lock` file open continuously for the
 *       duration of the active session, so this signal is reliable even
 *       between writes. This is the path that catches in-pane `/clear`
 *       rotations the pid file can't see (pid file's `sessionId` is set
 *       once at process start; tasks dir tracks every rotation).
 *  Returns deduplicated sessionIds in arbitrary order; caller picks one
 *  (typically by mtime of the corresponding jsonl). Returns [] on
 *  non-Linux platforms or if /proc lookup fails. */
export function findOpenClaudeSessionIds(pid: number, dataDir: string = DEFAULT_CLAUDE_DATA_DIR): string[] {
  return probeOpenClaudeSessionFiles(pid, dataDir).sessionIds;
}

/** Direct, full transcript paths held open by this Claude process. Unlike a
 *  tasks-derived session id, these preserve the actual project bucket and can
 *  therefore arbitrate duplicate <sid>.jsonl copies without guessing. */
export function findOpenClaudeTranscriptPaths(pid: number, dataDir: string = DEFAULT_CLAUDE_DATA_DIR): string[] {
  return probeOpenClaudeSessionFiles(pid, dataDir).transcriptPaths;
}

export type ClaudeLiveProcessState = 'live' | 'zombie' | 'gone';

/** Liveness from the OS, distinguishing a zombie (whose birth time and pid
 *  record survive until it is reaped) from a live process and from an
 *  exited/unreadable one. Anything other than `live` must fail closed. */
function readClaudeProcessState(pid: number, platform: NodeJS.Platform): ClaudeLiveProcessState {
  if (platform === 'linux') {
    let raw: string;
    try {
      raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    } catch {
      return 'gone';
    }
    const state = procStatFieldsAfterComm(raw)?.[0];
    if (!state) return 'gone';
    if (state === 'Z') return 'zombie';
    if (state === 'X' || state === 'x') return 'gone';
    return 'live';
  }
  if (platform === 'darwin') {
    let info: ReturnType<typeof darwinReadLiveProcessBsdInfo>;
    try {
      info = darwinReadLiveProcessBsdInfo(pid, { includeZombie: true });
    } catch {
      return 'gone';
    }
    if (!info) return 'gone';
    return info.status === DARWIN_SZOMB ? 'zombie' : 'live';
  }
  return 'gone';
}

/** A failed lsof can consume its whole timeout while the transcript bridge
 *  polls every second. Back off failures per pid; never cache successful fd
 *  evidence, which must remain live across in-pane session rotation. */
const DARWIN_OPEN_FILE_FAILURE_RETRY_MS = 30_000;
const DARWIN_OPEN_FILE_RETRY_CACHE_MAX = 64;
const darwinOpenFileFailures = new Map<number, { procStart: string; retryAt: number }>();

/** All filesystem paths the process currently holds open, or undefined when
 *  the open-file probe is unavailable or incomplete (identity checks fail
 *  closed). Darwin failures back off so a stalled lsof cannot block every tick. */
function readClaudeOpenFilePaths(
  pid: number,
  platform: NodeJS.Platform,
  procStart: string,
  options: ClaudeLiveSessionIdentityOptions,
): string[] | undefined {
  if (platform !== 'linux' && platform !== 'darwin') return undefined;
  const now = platform === 'darwin' ? (options.now?.() ?? Date.now()) : undefined;
  if (platform === 'darwin') {
    const failure = darwinOpenFileFailures.get(pid);
    if (failure) {
      if (failure.procStart === procStart && failure.retryAt > now!) return undefined;
      // A new incarnation of the same pid never inherits the old one's stall.
      darwinOpenFileFailures.delete(pid);
    }
  }
  const probe = options.probeOpenFiles ? options.probeOpenFiles(pid) : probeProcessOpenFiles(pid);
  if (probe.status === 'ok' && !probe.refused) {
    if (platform === 'darwin') darwinOpenFileFailures.delete(pid);
    return probe.targets;
  }
  if (platform === 'darwin') {
    darwinOpenFileFailures.delete(pid);
    darwinOpenFileFailures.set(pid, { procStart, retryAt: now! + DARWIN_OPEN_FILE_FAILURE_RETRY_MS });
    if (darwinOpenFileFailures.size > DARWIN_OPEN_FILE_RETRY_CACHE_MAX) {
      const oldest = darwinOpenFileFailures.keys().next().value as number | undefined;
      if (oldest !== undefined) darwinOpenFileFailures.delete(oldest);
    }
  }
  return undefined;
}

/** Live process start token rendered in the same format Claude records in
 *  `procStart`: Linux `/proc/<pid>/stat` starttime, macOS `ps` lstart in UTC. */
function readLiveProcessStartToken(pid: number, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'darwin') return readProcStarttime(pid) ?? undefined;
  let live: string | undefined;
  // Polled every second until the session is bound: spawn `ps` only as a fallback.
  try { live = darwinReadProcessLstart(pid, 'UTC0', { allowNodeBridge: false }); } catch { /* fall back */ }
  live ??= readFleetDurableProcessIdentity(pid)?.slice(FLEET_LSTART_UTC_V1_PREFIX.length);
  return live;
}

export interface ClaudeLiveSessionIdentityOptions {
  /** Platform override for tests; defaults to process.platform. */
  platform?: NodeJS.Platform;
  /** Raw open-file paths held by pid; undefined means the probe is unavailable
   *  and the identity check fails closed. */
  listOpenFilePaths?: (pid: number) => string[] | undefined;
  /** Complete probe injection for deterministic refusal/backoff tests. */
  probeOpenFiles?: (pid: number) => ProcessOpenFilesProbe;
  /** Clock for the Darwin failure backoff; defaults to Date.now. */
  now?: () => number;
  /** Process liveness: only `live` may produce a native session id. */
  processState?: (pid: number) => ClaudeLiveProcessState;
  /** Live process start token in the same format as the record's procStart. */
  readStartToken?: (pid: number) => string | undefined;
}

/** Whether the record's start time is the live process's. Claude records
 *  /proc's starttime on Linux and `ps` lstart in UTC on macOS. */
function pidStateStartMatches(
  pid: number,
  recorded: string,
  platform: NodeJS.Platform,
  options: ClaudeLiveSessionIdentityOptions,
): boolean {
  const live = options.readStartToken
    ? options.readStartToken(pid)
    : readLiveProcessStartToken(pid, platform);
  if (live === undefined) return false;
  if (platform !== 'darwin') return live === recorded;
  return live.replace(/\s+/g, ' ').trim() === recorded.replace(/\s+/g, ' ').trim();
}

/** The conversation a live Claude process itself declares, for its runtime
 *  identity: its own pid-state record (the source a write's session id comes
 *  from), held to the stricter standard an identity needs. The record must name
 *  this pid and carry a start time equal to the live process's, so a recycled
 *  pid's leftover never counts; a platform where that cannot be checked gets
 *  nothing. Any session file the process holds open must be that same
 *  conversation: a pre-2.1.305 record keeps its spawn-time id across `/clear`,
 *  and an answer that disagrees with what the process has open is no answer.
 *  Linux reads `/proc/<pid>/fd`; macOS uses the bounded lsof open-file probe.
 *  Zombies and exited/unreadable processes always fail closed, and an
 *  unavailable open-file probe also yields no answer. */
export function readClaudeLiveSessionId(
  pid: number,
  dataDir: string = DEFAULT_CLAUDE_DATA_DIR,
  options: ClaudeLiveSessionIdentityOptions = {},
): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const platform = options.platform ?? process.platform;
  const parsed: any = readClaudePidState(claudePidStatePath(pid, dataDir));
  if (!parsed || typeof parsed !== 'object' || parsed.pid !== pid) return undefined;
  if (typeof parsed.sessionId !== 'string' || !SESSION_UUID_RE.test(parsed.sessionId)) return undefined;
  const readProcessState = () => options.processState
    ? options.processState(pid)
    : readClaudeProcessState(pid, platform);
  if (readProcessState() !== 'live') return undefined;
  if (typeof parsed.procStart !== 'string'
    || !pidStateStartMatches(pid, parsed.procStart, platform, options)) return undefined;
  const openTargets = options.listOpenFilePaths
    ? options.listOpenFilePaths(pid)
    : readClaudeOpenFilePaths(pid, platform, parsed.procStart, options);
  if (openTargets === undefined) return undefined;
  const open = classifyOpenClaudeSessionFiles(openTargets, dataDir);
  if (open.sessionIds.some(sid => sid !== parsed.sessionId)) return undefined;
  // lsof/procfs enumeration can be slow enough for the process to die or the
  // pid to be recycled. Only a still-live, same-incarnation process may return
  // the identity validated by the fd evidence above.
  if (readProcessState() !== 'live'
    || !pidStateStartMatches(pid, parsed.procStart, platform, options)) return undefined;
  return parsed.sessionId;
}

/** Fingerprint search that fans out from the pinned project dir to every
 *  sibling under `~/.claude/projects/`. Used as the writeInput fallback
 *  when the pinned `claudeJsonlPath` doesn't contain the submit marker —
 *  Claude may have written to a different project hash than the worker
 *  expected (e.g. a schedule resumed the session with a workingDir that
 *  differs from Claude's internal cwd, so the worker computes the wrong
 *  -project-hash- but Claude appends to the original session's hash dir).
 *  Tries the primary dir first (fast path, unchanged behavior); only fans
 *  out when no match is found there. Per-dir, `findJsonlContainingFingerprint`
 *  still applies its newest-first ordering and the minMtimeMs guard, so a
 *  stale historical match in some unrelated project can't false-positive. */
function findJsonlAcrossProjectsRoot(
  searchPath: string,
  fingerprint: string,
  options: {
    minMtimeMs?: number;
    minEventTimestampMs?: number;
    includeQueueOperations?: boolean;
    /** Include Task/Agent subagent transcripts (<sid>/subagents/*.jsonl).
     *  Only safe for boolean "did the prompt land" checks: the matched
     *  subagent path must NOT be pinned as the watched session jsonl. */
    includeSubagentTranscripts?: boolean;
    /** Also match queued_command attachments. Same restriction: boolean
     *  checks only, never pin the match. */
    includeQueuedCommandAttachments?: boolean;
    /** Optional strong matcher used for whole-payload proof. It propagates
     *  into both the primary and sibling-project transcript scans. */
    candidateMatcher?: (candidate: string) => boolean;
  },
): string | null {
  if (fingerprint.length < CLAUDE_MIN_FALLBACK_FINGERPRINT_LEN) return null;
  return findJsonlContainingFingerprint(dirname(searchPath), fingerprint, {
    excludePath: searchPath,
    searchAcrossProjects: true,
    ...options,
  });
}

const COMPLETION_RE = /\u2733\s*(?:Worked|Crunched|Cogitated|Cooked|Churned|Saut[eé]ed|Baked|Brewed) for \d+[smh]/;
/** Busy footer for idle detection: the working-state status bar carries an
 *  extra 「· esc to interrupt ·」 segment the idle composer lacks. Anchored to
 *  the footer's STRUCTURE — a leading mode glyph (⏵⏵/⏸, mode name NOT
 *  enumerated: manual/bypass strings are runtime-assembled, absent from the
 *  binary) or a retry segment, joined by mid-dots — because the bare phrase
 *  also appears in transcript prose on the same screen (busyProbeRegion scans
 *  the bottom third), which would pin an idle session busy forever. */
const CLAUDE_BUSY_FOOTER_RE = /^\s*(?:[⏵⏸]+\s.*\bon\b|.*next try).*·\s*esc to interrupt\b/m;
/** Escape hatch: force a specific chat:submit key regardless of
 *  keybindings.json. Accepts the same spellings as the config (e.g.
 *  `meta+enter`, `alt+enter`, `enter`). A value that can't be sent through the
 *  terminal makes writeInput fail fast with a clear reason. */
const CLAUDE_SUBMIT_KEY_ENV = 'CLAUDE_CODE_SUBMIT_KEY';
const CHAT_CONTEXT = 'Chat';
const CHAT_SUBMIT_ACTION = 'chat:submit';
const CHAT_NEWLINE_ACTION = 'chat:newline';
const DEFAULT_SUBMIT_KEY = 'Enter';
const UNSUPPORTED_SUBMIT_KEY_FAILURE =
  'Claude Code Chat keybindings have no terminal-sendable chat:submit key. ' +
  'Only Enter, Meta+Enter (Alt+Enter) can be delivered through tmux/PTY; ' +
  'keys such as Cmd+Enter, Ctrl+Enter or Shift+Enter cannot.';

interface ClaudeChatKeybindings {
  submitKeys: string[] | null;
  rawSubmitSequence: string | null;
  enterIsNewline: boolean;
  failureReason?: string;
}

function readClaudeChatBindings(keybindingsPath: string): Record<string, string> | null {
  let parsed: any;
  try {
    parsed = JSON.parse(readFileSync(keybindingsPath, 'utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed?.bindings)) return null;
  const chat = parsed.bindings.find((entry: any) => (
    entry?.context === CHAT_CONTEXT &&
    entry?.bindings &&
    typeof entry.bindings === 'object' &&
    !Array.isArray(entry.bindings)
  ));
  return chat?.bindings ?? null;
}

// Only keys that a terminal can actually deliver to Claude Code's Ink input
// are listed here. Plain Enter is `\r`; Meta/Alt+Enter is the widely-supported
// ESC-prefix (`\x1b\r`). Ctrl+Enter and Shift+Enter are deliberately omitted:
// terminals can't distinguish them from a bare Enter unless the Kitty keyboard
// protocol / modifyOtherKeys is negotiated, so sending `C-Enter`/`S-Enter`
// would silently fail to submit. Anything not listed falls through to a
// fail-fast with a clear reason rather than a phantom submit.
function toTmuxSubmitKey(key: string): string | null {
  const normalized = key.trim().toLowerCase();
  switch (normalized) {
    case 'enter':
      return 'Enter';
    case 'meta+enter':
    case 'alt+enter':
    case 'm-enter':
      return 'M-Enter';
    default:
      return null;
  }
}

function toRawSubmitSequence(key: string): string | null {
  const normalized = key.trim().toLowerCase();
  switch (normalized) {
    case 'enter':
      return '\r';
    case 'meta+enter':
    case 'alt+enter':
    case 'm-enter':
      return '\x1b\r';
    default:
      return null;
  }
}

function selectSubmitKey(bindings: Record<string, string> | null): string | null {
  const override = process.env[CLAUDE_SUBMIT_KEY_ENV]?.trim();
  if (override) return toTmuxSubmitKey(override) ? override : null;
  if (!bindings) return DEFAULT_SUBMIT_KEY;

  const submitKeys = Object.entries(bindings)
    .filter(([, action]) => action === CHAT_SUBMIT_ACTION)
    .map(([key]) => key);

  const terminalFriendlyOrder = ['meta+enter', 'alt+enter', 'enter'];
  for (const candidate of terminalFriendlyOrder) {
    if (submitKeys.some(key => key.toLowerCase() === candidate)) return candidate;
  }
  const supportedSubmitKey = submitKeys.find(key => toTmuxSubmitKey(key));
  if (supportedSubmitKey) return supportedSubmitKey;
  // No terminal-sendable submit binding (none configured, or only unsendable
  // ones like cmd+enter). Fall back to plain Enter only when Enter is still
  // unbound — i.e. Claude Code's built-in Enter=submit is intact. If Enter was
  // remapped (e.g. to chat:newline), sending Enter would never submit, so we
  // must fail fast instead.
  return bindingActionForKey(bindings, DEFAULT_SUBMIT_KEY) === undefined ? DEFAULT_SUBMIT_KEY : null;
}

function bindingActionForKey(bindings: Record<string, string> | null, targetKey: string): string | undefined {
  const normalizedTarget = targetKey.toLowerCase();
  return Object.entries(bindings ?? {})
    .find(([key]) => key.toLowerCase() === normalizedTarget)?.[1];
}

function resolveClaudeChatKeybindings(keybindingsPath: string): ClaudeChatKeybindings {
  const bindings = readClaudeChatBindings(keybindingsPath);
  const submitKey = selectSubmitKey(bindings);
  const tmuxSubmitKey = submitKey ? toTmuxSubmitKey(submitKey) : null;
  const rawSubmitSequence = submitKey ? toRawSubmitSequence(submitKey) : null;
  return {
    submitKeys: tmuxSubmitKey ? [tmuxSubmitKey] : null,
    rawSubmitSequence,
    enterIsNewline: bindingActionForKey(bindings, DEFAULT_SUBMIT_KEY) === CHAT_NEWLINE_ACTION,
    failureReason: submitKey === null ? UNSUPPORTED_SUBMIT_KEY_FAILURE : undefined,
  };
}

/** PTYs that have already received at least one writeInput. The first write
 *  lands while Ink is still doing its startup render pass (banner, model
 *  line, ❯ arrow) — keystrokes batched into that frame trip Claude Code's
 *  paste-burst detector and `\` + Enter soft-newlines stick as literal
 *  characters in the input box. Tracked by identity so the same pty handle
 *  across multiple adapter instances shares the warmup state. */
const claudeFirstWriteSeen = new WeakSet<PtyHandle>();

/** 用户自己配置的 statusLine（被 botmux 进程级 --settings 遮蔽的那一条）。 */
export interface ShadowedStatusLine {
  command?: string;
  padding?: number;
  refreshInterval?: number;
}

/**
 * 找回被 botmux 进程级 `--settings` 遮蔽的用户 statusLine。
 *
 * 背景：Claude 的 settings 里 `statusLine` 是**单值**（不像 hooks 按事件合并数组），
 * 而 --settings 优先级最高，所以 botmux 一注入，用户在项目 / 用户 settings 里配的
 * statusline 命令就再也不会被 Claude 调用。为了不吞掉它，worker 在 spawn 前按 Claude
 * 自己的优先级找到那条命令，经 `BOTMUX_STATUSLINE_CHAIN` 交给 `botmux statusline`：
 * 落盘之后把**原始 stdin 字节**转发给它并透传其 stdout / 退出码——对用户的终端来说
 * 状态栏行为不变。
 *
 * 优先级（高 → 低，取第一个 `type === 'command'` 且 command 非空的）：
 *   `<cwd>/.claude/settings.local.json` > `<cwd>/.claude/settings.json` > `userSettingsPath`
 * （后者通常是 `~/.claude/settings.json`；read-isolation 下是 `<BOT_HOME>/claude/settings.json`）。
 * 不看 managed / enterprise 策略层：那一层 botmux 本来就无权覆盖，Claude 会自行处理。
 *
 * 纯函数、fail-open：任何读 / parse 失败视为该层无配置，继续向下找；全部没有 ⇒ `{}`。
 * 不做全局 settings 兜底写入——全局只能有一个 statusLine，写进去就覆盖用户自己的。
 * wrapperCli=aiden 会把 --settings 整个剥掉，此时 Claude 直接用用户自己的 statusLine，
 * `botmux statusline` 不会被调用，worker 照常算出的 BOTMUX_STATUSLINE_CHAIN 只是闲置无害
 * （cjadk / ccr / ttadk 会透传 --settings，沙盒开启时 wrapperCli 又被整体忽略，都需要链）。
 */
export function resolveShadowedStatusLine(opts: { workingDir: string; userSettingsPath?: string }): ShadowedStatusLine {
  const candidates = [
    join(opts.workingDir, '.claude', 'settings.local.json'),
    join(opts.workingDir, '.claude', 'settings.json'),
    ...(opts.userSettingsPath ? [opts.userSettingsPath] : []),
  ];
  for (const path of candidates) {
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(path, 'utf-8')); } catch { continue; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const sl = (parsed as Record<string, unknown>).statusLine;
    if (!sl || typeof sl !== 'object' || Array.isArray(sl)) continue;
    const o = sl as Record<string, unknown>;
    if (o.type !== 'command' || typeof o.command !== 'string' || o.command.trim() === '') continue;
    const out: ShadowedStatusLine = { command: o.command };
    if (typeof o.padding === 'number' && Number.isFinite(o.padding)) out.padding = o.padding;
    if (typeof o.refreshInterval === 'number' && Number.isFinite(o.refreshInterval)) out.refreshInterval = o.refreshInterval;
    return out;
  }
  return {};
}

/** A member of the Claude-family CLIs: Claude Code itself and forks that share
 *  its on-disk session layout (per-project JSONL transcripts, `sessions/<pid>.json`
 *  pid-state, `tasks/` fd locks, keybindings.json, settings.json hooks) but
 *  relocate the data root and/or rename the binary. Seed CLI
 *  is one such fork — it reuses
 *  this entire adapter, only swapping `dataDir`/`stateJsonPath`/binary. */
export interface ClaudeFamilyVariant {
  /** CliId for this variant (`claude-code`, `seed`, …). */
  readonly id: CliId;
  /** Binary name printed in the user-facing `buildResumeCommand` handoff. */
  readonly resumeBin: string;
  /** Data root: `projects/`, `sessions/`, `tasks/`, `keybindings.json`,
   *  `settings.json`. `~/.claude` for Claude Code; Seed's `.claude-runtime`. */
  readonly dataDir: string;
  /** Path to the `.claude.json` state / folder-trust file. Lives at
   *  `~/.claude.json` (home) for Claude Code, but *inside* the data root for
   *  forks that set CLAUDE_CONFIG_DIR — so it can't be derived from dataDir. */
  readonly stateJsonPath: string;
  /** Env injected at spawn so the forked CLI actually writes to `dataDir`.
   *  undefined for Claude Code, which already
   *  defaults to ~/.claude. */
  readonly spawnEnv?: Readonly<Record<string, string>>;
  /** Curated `botmux setup` model candidates. Claude Code lists Anthropic
   *  aliases; forks whose model set is gateway-defined
   *  pass undefined so setup skips the prompt. */
  readonly modelChoices?: readonly string[];
  /** Live model catalogue probe for the dashboard / session model picker:
   *  the endpoint this bot actually points at, then the signed catalogue the
   *  CLI caches on disk (`<config dir>/cache/model-catalog/published-*.json`).
   *  Forks whose model set is gateway-defined leave it undefined so the
   *  static list applies. */
  readonly detectModels?: (options?: CliModelDetectionOptions) => Promise<readonly string[] | null>;
  /** Auth/login paths kept real+writable in the file sandbox (see CliAdapter.authPaths). */
  readonly authPaths?: readonly string[];
  /** Opt in only after this concrete fork passes the terminal contract. */
  readonly reliableTurnTerminal?: boolean;
  /** Whether this variant supports the Program Status Protocol (OSC 7501). */
  readonly supportsProgramStatus?: boolean;
  /** True when this variant's CLI accepts `--effort <level>` (Claude Code
   *  2.1.x). Forks and gateway variants whose flag surface is not Claude's
   *  own leave it undefined, so `reasoningEffort` is silently ignored for
   *  them rather than producing an unknown-flag launch. */
  readonly supportsEffortFlag?: boolean;
  /** Env the user must prefix to `resumeBin` to resume by hand. Only set when the
   *  data root is a non-default profile a bare binary would not resolve on its own
   *  (relay/seed pin their own default, so they need none). */
  readonly resumeEnv?: Readonly<Record<string, string>>;
}

/**
 * Claude Code launched against a non-default config profile (`cliConfigDir`):
 * the same binary with `CLAUDE_CONFIG_DIR=<dir>`, so settings.json / login /
 * transcripts all come from that dir and the global `~/.claude/settings.json`
 * (whose `env` and `model` outrank process env) is never read.
 *
 * 与 relay/seed 共用变体机制，hook、transcript、PID 状态、目录信任和旧网关清理都跟随 profile。
 */
export function claudeConfigProfileVariant(configDir: string): Pick<ClaudeFamilyVariant, 'dataDir' | 'stateJsonPath' | 'spawnEnv' | 'authPaths' | 'resumeEnv'> {
  const dataDir = resolve(expandHomePath(configDir));
  return {
    dataDir,
    // With CLAUDE_CONFIG_DIR set, Claude keeps `.claude.json` INSIDE the dir.
    stateJsonPath: join(dataDir, '.claude.json'),
    spawnEnv: { CLAUDE_CONFIG_DIR: dataDir },
    authPaths: [join(dataDir, '.credentials.json')],
    resumeEnv: { CLAUDE_CONFIG_DIR: dataDir },
  };
}

function expandHomePath(p: string): string {
  return p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p;
}

/**
 * strict 模式的 botmux 是保留名，始终使用托管网关定义。
 * 白名单里的其他 server 必须已定义，配置损坏或缺失定义时拒绝启动。
 */
function strictMcpConfigArgs(
  stateJsonPath: string,
  allowedMcpServers: string[] = [],
): string[] {
  const names = [...new Set([...allowedMcpServers.map((n) => n.trim()).filter(Boolean), 'botmux'])];
  let installed: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(stateJsonPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const servers = (parsed as Record<string, unknown>).mcpServers;
      if (servers !== undefined) {
        if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
          throw new Error(`mcpServers in ${stateJsonPath} is not an object`);
        }
        installed = servers as Record<string, unknown>;
      }
    } else if (parsed !== null) {
      throw new Error(`${stateJsonPath} is not a JSON object`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') installed = {};
    else throw new Error(`claude-code MCP isolation: cannot read ${stateJsonPath}: ${(error as Error).message}`);
  }
  // Null prototype so a server literally named "__proto__" is kept as an own
  // key instead of invoking Object.prototype's setter and vanishing from JSON.
  const servers: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const name of names) {
    if (name === 'botmux') {
      servers[name] = botmuxGatewayServerConfig();
      continue;
    }
    // Own-property check is required: reading installed["__proto__"] on a
    // config without that server inherits Object.prototype (an object), which
    // would otherwise look like a valid definition and emit a bogus entry
    // instead of failing closed.
    const entry = Object.hasOwn(installed, name) ? installed[name] : undefined;
    if (entry !== undefined) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`claude-code MCP isolation: server "${name}" in ${stateJsonPath} is not an object`);
      }
      servers[name] = entry;
    } else {
      throw new Error(`claude-code MCP isolation: allowed server "${name}" has no definition in ${stateJsonPath}`);
    }
  }
  if (Object.keys(servers).length === 0) {
    throw new Error('claude-code MCP isolation: empty MCP allowlist');
  }
  return ['--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: servers })];
}

export function createClaudeCodeAdapter(pathOverride?: string, configDir?: string): CliAdapter {
  return createClaudeFamilyAdapter({
    id: 'claude-code',
    // Claude Code JSONL carries authoritative final boundaries: final
    // assistant stop_reason (non-tool) and system/turn_duration. The worker
    // refuses durable submits unless it has first installed an attributable
    // bridge mark, and failure/exit paths share the same terminal deduper.
    reliableTurnTerminal: true,
    supportsProgramStatus: true,
    // Claude Code 2.1.x accepts `--effort low|medium|high|xhigh|max`.
    supportsEffortFlag: true,
    authPaths: ['~/.claude/.credentials.json'],
    resumeBin: 'claude',
    dataDir: DEFAULT_CLAUDE_DATA_DIR,
    stateJsonPath: join(homedir(), '.claude.json'),
    ...(configDir ? claudeConfigProfileVariant(configDir) : {}),
    // alias（fable/opus/sonnet/haiku）由 Claude Code 解析到当前推荐版本
    // （`claude --help` 确认）；具体 ID 锁版本。候选按「bot 实际指向的端点 →
    // CLI 缓存的签名目录 → 静态表」取（见 claude-model-catalog.ts）：网关 bot 的
    // 可选集合只有 /v1/models 知道，官方账户则与 /model 选择器同源。
    modelChoices: CLI_MODEL_CHOICES['claude-code'],
    detectModels: (options) => detectClaudeModels({
      env: options?.env,
      settingsEnv: options?.settingsEnv,
      allowImplicitConfigRoot: options?.allowImplicitConfigRoot,
      configDir,
      claudeSettingsSnapshot: options?.claudeSettingsSnapshot,
    }),
  }, pathOverride ?? 'claude');
}

export function createClaudeFamilyAdapter(variant: ClaudeFamilyVariant, rawBin: string): CliAdapter {
  // resolvedBin is resolved lazily on first read (memoised) so merely
  // constructing the adapter — e.g. `botmux setup` reading modelChoices — never
  // shells out via resolveCommand. The binary path is a spawn-time concern.
  // (Seed passes an already-absolute bin here, so this getter is a no-op for it.)
  let cachedBin: string | undefined;
  return {
    id: variant.id,
    // Only the captured Claude billing notice; other family variants retain
    // their existing blocking-page policy. No permission mode is changed.
    ...(variant.id === 'claude-code' ? { stuckPageFamily: 'claude' as const } : {}),
    mcpGateway: {
      delivery: variant.id === 'claude-code' ? 'session-flag' : 'global-config',
      configPath: variant.stateJsonPath,
      format: 'claude-json',
    },
    get resolvedBin(): string { return (cachedBin ??= resolveCommand(rawBin)); },
    supportsTypeAhead: true,
    // Every Claude-family variant runs the same TUI and input box.
    promptSuggestion: claudePromptSuggestion,
    supportsProgramStatus: variant.supportsProgramStatus,
    reliableTurnTerminal: variant.reliableTurnTerminal,
    // Isolation = worker-side whole-process Seatbelt wrapper. Claude's built-in
    // --settings sandbox is NOT used: it only sandboxes Bash (main process
    // unsandboxed, and network Bash commands can ESCAPE it). Claude's own data
    // is redirected into BOT_HOME via CLAUDE_CONFIG_DIR, so resume/memory work
    // while the global ~/.claude stays denied.
    supportsReadIsolation: true,
    supportsSessionCwdMove: true,
    claudeDataDir: variant.dataDir,
    claudeStateJsonPath: variant.stateJsonPath,
    spawnEnv: variant.spawnEnv,
    // Only the CLI's own login/creds (variant.authPaths) are kept real+writable in the
    // FILE sandbox. Deliberately NOT ~/.claude.json: read isolation is enforced by the
    // worker's whole-process Seatbelt wrapper, which does NOT consult authPaths — it
    // redirects ~/.claude via CLAUDE_CONFIG_DIR and denies the global. So adding the
    // state file here had zero isolation benefit and only side-effected the (unrelated)
    // file sandbox — binding ~/.claude.json real+writable, weakening its write isolation.
    authPaths: variant.authPaths,
    skillDelivery: { nativeKind: 'claude-plugin', supportsScopedSession: true, supportsExclusive: false, supportsHistoricalCatalogSystemPrompt: true },

    /** Prove the resume JSONL exists (or at least the project dir does, so the
     *  sessionId lookup will find it). Conservative: only returns true when we
     *  can stat the exact file; false when the file is provably absent;
     *  undefined on any weirdness (caller will still try the spawn and rely on
     *  the secondary guard).
     *
     *  The `dataDir` parameter carries the EFFECTIVE data root, i.e. after any
     *  sandbox data redirection — the worker mirrors the same calculation
     *  into `(backend).claudeJsonlPath = claudeJsonlPathForSession(...)` so
     *  this probe sees the same filesystem the spawned CLI will write to. */
    checkResumeTargetExists({ sessionId, cliSessionId, workingDir, dataDir }) {
      if (!workingDir) return undefined;
      const effectiveDataDir = dataDir ?? variant.dataDir;
      const sid = cliSessionId ?? sessionId;
      if (!sid) return undefined;
      try {
        const p = claudeJsonlPathForSession(sid, workingDir, effectiveDataDir);
        if (existsSync(p)) return true;
        // Also try the project directory (allows partial matches): absent
        // projectDir means no resume target could possibly exist — Claude
        // writes `<sid>.jsonl` there on first submit and never moves it.
        if (!existsSync(dirname(p))) return false;
        // No CLI-native id was ever recorded, so the only resumable transcript
        // is the botmux id's own, which Claude writes on the first submit. Its
        // absence means a launch that died before any turn landed; `--resume`
        // would only exit with "No conversation found".
        if (!cliSessionId) return false;
        // Project dir exists but this specific sid doesn't. Could be a
        // mid-session rotation the adapter's pid resolver would catch — don't
        // block, let spawn try; the secondary guard still covers it.
        return undefined;
      } catch {
        return undefined;
      }
    },

    buildResumeCommand({ sessionId, cliSessionId }) {
      // Claude resumes by reading <id>.jsonl, so we need the most recently
      // observed CLI-native id (rotation can happen mid-run); fall back to the
      // botmux sessionId for the first-turn case where they coincide.
      const envPrefix = Object.entries(variant.resumeEnv ?? {})
        .map(([key, value]) => `${key}=${shellQuote(value)} `)
        .join('');
      return `${envPrefix}${variant.resumeBin} --resume ${cliSessionId ?? sessionId}`;
    },

    /** Import path: scan this variant's data root (`<dataDir>/projects/<hash>/<id>.jsonl`)
     *  for resumable sessions. The session id is the jsonl basename; cwd + first
     *  prompt come from the transcript. */
    listResumableSessions({ limit, exclude }) {
      return discoverClaudeFamilySessions(variant.dataDir, limit, exclude);
    },

    buildArgs({ sessionId, resume, resumeSessionId, onResumeTarget, forkSession, botName, botOpenId, larkAppId, locale, model, reasoningEffort, claudeAdvisor, disableCliBypass, cliVersion, skillPluginDir, skillSystemPrompt, wikiSystemPrompt, noTransport, attentionSendSupported, triggerUserAuth, larkToolAppId, settingsEnv, settingsFilePath, claudeStateJsonPath, replyDelivery, solo, substituteReadOnly, guestGuard, readOnlyTools, leadOnly, promptInjection, promptCacheTtl, claudeCodeIsolation, mcpGatewayActive }) {
      const args: string[] = [];
      if (resume) {
        const target = resumeSessionId ?? sessionId;
        args.push('--resume', target);
        onResumeTarget?.(target);
        // Session fork: resume the source transcript but write forward into a
        // fresh CLI-minted session id, leaving the source untouched. Claude's
        // interactive `/fork` refuses when the session was launched with
        // restriction flags (skip-permissions / custom system prompt / tool
        // allowlist), but the cold-start `--fork-session` flag does NOT — botmux
        // re-passes those same flags to the forked spawn, so the copy runs with
        // identical restrictions and the anti-privilege-escalation guard never
        // fires (verified 2026-08-02, claude 2.1.220). Claude mints the new id
        // and rewrites the copy's internal per-line ids itself; botmux reads the
        // new id back from the fresh transcript (resolveJsonlFromPid).
        if (forkSession) {
          args.push('--fork-session');
        }
      } else {
        args.push('--session-id', sessionId);
      }
      if (model && model.trim()) {
        args.push('--model', model.trim());
      }
      // Per-bot reasoning effort. Claude's flag is `--effort` (not grok's
      // `--reasoning-effort`), and its accepted set is low|medium|high|xhigh|max
      // — `ultra` is NOT one of them: claude 2.1.259 answers an unknown value
      // with `Warning: Unknown --effort value '<v>' — ignoring it and using the
      // default effort.` and runs on regardless, so passing the shared type's
      // `ultra` through would be a silent no-op plus a warning on every spawn.
      // (Claude's own `ultracode` level is deliberately not mapped here: it is
      // session-scoped — `/effort ultracode` inside the TUI — and additionally
      // gated, so a declarative config value would silently resolve to `high`.)
      if (variant.supportsEffortFlag && reasoningEffort && CLAUDE_EFFORT_LEVELS.has(reasoningEffort)) {
        args.push('--effort', reasoningEffort);
      }
      // This session's Advisor (live-card choice): `--advisor <model>` for this
      // process only. Claude Code's own /advisor would save it as the default
      // for every later session. Off rides the environment (worker.ts).
      args.push(...resolveClaudeAdvisorLaunch({ launch: claudeAdvisor, adapterId: variant.id, cliVersion }).args);
      if (!disableCliBypass) {
        args.push('--dangerously-skip-permissions');
      }
      // 进程级 --settings JSON：作用域仅限本次 spawn，与用户自有 settings.json 合并
      // （Claude 把多个 settings 源按事件 **合并** hooks 数组，不互相覆盖）。这里只承载
      // bypass 权限相关键（仅 !disableCliBypass）。
      //
      // SessionStart 就绪 hook（→ `botmux session-ready`）**不**再注入这里，改走全局
      // settings.json（见下方 hookInstall.sessionStartCommand）。原因有二：
      //   1. wrapperCli=`aiden x claude` 会剥掉本 --settings（aiden 硬拒），进程级那份它拿
      //      不到；全局是它唯一能读到就绪 hook 的渠道。
      //   2. 避免重复执行同一 botmux hook。项目级的其它 SessionStart hook 仍会按
      //      Claude 语义并行执行；worker 把本 hook 当 selector 边界，并等待 hook 后
      //      新 prompt 证据，所以慢项目 hook 不会让首条消息提前落地。
      // 全局即足够：Claude（含 cjadk / aiden 等启动器跑的真 claude）默认读 ~/.claude/settings.json，
      // 与 askUserQuestion hook 同源同渠道，比进程级更稳（还覆盖 adopt / 剥 --settings 的场景）。
      const inlineSettings: Record<string, unknown> = {};
      if (substituteReadOnly === true) {
        // No user/project/local settings or lifecycle commands are inherited.
        // Audited Botmux hooks live only in this process-level JSON; provider env
        // is merged into the child environment by the worker instead of argv.
        args.push('--setting-sources', '');
        inlineSettings.hooks = withSubstituteReadOnlyGuard(buildAuditedClaudeHooks(
          hookCommandFor(variant.id), sessionReadyHookCommand(), userPromptHookCommand(),
          claudeStopFailureHookCommand(), claudeCompactionHookCommand(),
        ));
      }
      if (guestGuard) {
        // The user's own `disableAllHooks` would switch the guard off with the rest.
        inlineSettings.disableAllHooks = false;
        inlineSettings.hooks = {
          PreToolUse: [{ matcher: '*', hooks: [{
            type: 'command', command: guestGuardHookCommand('pre-tool-use', 'session'),
            timeout: GUEST_GUARD_HOOK_TIMEOUT_SECONDS, onFailure: 'block',
          }] }],
        };
      }
      if (!disableCliBypass) {
        inlineSettings.skipDangerousModePermissionPrompt = true;
        inlineSettings.permissions = { defaultMode: 'bypassPermissions' };
      }
      // Per-bot env（bots.json `env`，如 ANTHROPIC_BASE_URL/AUTH_TOKEN/MODEL）提升进
      // --settings：Claude 会把 settings 源的 `env` 覆盖到进程环境之上（用户级
      // ~/.claude/settings.json 的 env 会盖掉 pane 注入的进程 env），只走进程 env
      // 的 bot 供应商配置会被用户全局 settings 静默改写。--settings 优先级高于
      // 用户/项目 settings 文件，是能把 bot env 顶到最上面的最稳渠道。
      const { [CLAUDE_NATIVE_WAKE_MARKER]: _inheritedWakeMarker, ...claudeSettingsEnv } = settingsEnv ?? {};
      const hasSettingsEnv = substituteReadOnly !== true && Object.keys(claudeSettingsEnv).length > 0;
      if (hasSettingsEnv) inlineSettings.env = claudeSettingsEnv;
      // Any settings file may carry these switches in `env`; only this source outranks them.
      if (guestGuard) inlineSettings.env = { ...(hasSettingsEnv ? claudeSettingsEnv : {}), ...GUEST_GUARD_SWITCHES_OFF };
      // statusLine（仅 claude-code）：Claude 把 context_window / rate_limits 等 JSON 喂给
      // 这条命令的 stdin，`botmux statusline` 落盘到 `<DATA_DIR>/statusline/<sid>/`，
      // 卡片用量段据此渲染 `ctx 23% · 5h 18% · 7d 5%`。它**必须**走进程级 --settings 而
      // 不能像就绪 hook 那样写全局：settings 里 statusLine 只能有一个（不是 hooks 那样按
      // 事件合并的数组），写全局会覆盖用户自己的 statusline。进程级这份优先级最高，会
      // **遮蔽**用户在项目 / 用户 settings 里的 statusLine——worker 用
      // resolveShadowedStatusLine 找回它并经 BOTMUX_STATUSLINE_CHAIN 交给 `botmux
      // statusline` 转发，用户终端里的状态栏不受影响。wrapperCli=aiden 会剥掉本
      // --settings ⇒ 无数据 ⇒ 卡片省略配额段（fail-open），不做全局兜底。
      // refreshInterval=60：实测冷启动 0.24–0.34s，每分钟一次可承受，且能在无消息时
      // 跟上 5h/7d 窗口滚动；快照 10 min 陈旧自动失效（STATUSLINE_STALE_MS）。
      if (variant.id === 'claude-code') {
        inlineSettings.statusLine = { type: 'command', command: statuslineHookCommand(), refreshInterval: 60 };
      }
      // Prompt-cache lifetime (bots.json / config.json `promptCache.ttl`). Through a
      // gateway Claude Code treats itself as an API-key client and asks for 5m;
      // `promptCacheTtl` makes it request the lifetime the operator chose.
      if (variant.id === 'claude-code' && promptCacheTtl) {
        inlineSettings.promptCacheTtl = promptCacheTtl;
      }
      // claude-code 恒传 --settings（statusLine 总在）；其它 variant 仅在有内容（bypass
      // 键 / env）时才传，disableCliBypass 且无 env 下没东西可传就不传。
      // （读隔离由 worker 的整进程 Seatbelt wrapper 强制，这里不注入任何 sandbox 设置——
      // 注入内置 sandbox 会嵌套沙箱且 permissions deny>allow 会挡掉 memory carve-out。）
      if (Object.keys(inlineSettings).length > 0) {
        if (hasSettingsEnv && settingsFilePath) {
          // env 含 AUTH_TOKEN 类密钥：写文件（0600）传路径，不走 inline JSON——
          // argv 可被 `ps` 读到。同 bot 内容恒定，覆写幂等。
          try {
            mkdirSync(dirname(settingsFilePath), { recursive: true });
            writeFileSync(settingsFilePath, JSON.stringify(inlineSettings), { mode: 0o600 });
            args.push('--settings', settingsFilePath);
          } catch (error) {
            if (guestGuard) throw error;
            // 写不进去则放弃 --settings：env 仍经 pane injectEnv 走进程环境（旧行为），
            // 绝不把密钥 fallback 进 argv。
          }
        } else if (!hasSettingsEnv) {
          args.push('--settings', JSON.stringify(inlineSettings));
        }
        else if (guestGuard) throw new Error('Claude settings file is unavailable; refusing to start without the guest guard');
        // hasSettingsEnv 但 worker 没给 settingsFilePath：不内联（防密钥进 argv），
        // env 仍经进程 env 传递，与旧行为一致。
      }
      const disallowedTools = ['EnterPlanMode', 'ExitPlanMode'];
      const readOnlyCategories = effectiveReadOnlyToolOptions(readOnlyTools);
      let botReadOnlyPluginDir: string | undefined;
      if (substituteReadOnly === true) {
        botReadOnlyPluginDir = ensureBotReadOnlyPluginDir(CLAUDE_PLUGIN_DIR, {
          sessionId,
          workspaceCode: readOnlyCategories.workspaceCode,
          webRead: readOnlyCategories.webRead,
        });
        if (!botReadOnlyPluginDir) throw new Error('readonly tool guard plugin is unavailable; refusing to spawn');
        // This is a hard CLI deny list, not prompt guidance. In particular Bash
        // stays denied even when bypassPermissions is used for unattended reads.
        disallowedTools.push(
          'Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit',
          'Agent', 'Task', 'CronCreate', 'CronDelete', 'Workflow',
          'TaskCreate', 'TaskUpdate', 'TodoWrite', 'Skill', 'BashOutput', 'KillShell',
        );
        if (!readOnlyCategories.workspaceCode) disallowedTools.push('Read', 'Grep', 'Glob', 'NotebookRead');
        if (!readOnlyCategories.webRead) disallowedTools.push('WebFetch', 'WebSearch');
      }
      if (process.env[GOAL_ENV.V3_MARKER] === '1') {
        disallowedTools.push('AskUserQuestion');
      }
      const leadOnlyActive = leadOnly === true && variant.id === 'claude-code';
      // Lead-only chat manager: no self-service reading/research either. The plugin
      // PreToolUse guard additionally limits Bash to `botmux ...` and blocks MCP tools.
      let leadOnlyPluginDir: string | undefined;
      if (leadOnlyActive) {
        disallowedTools.push('Edit', 'Write', 'NotebookEdit', 'MultiEdit', 'Read', 'Grep', 'Glob', 'Agent', 'Task', 'WebFetch', 'WebSearch');
        leadOnlyPluginDir = ensureLeadOnlyPluginDir(CLAUDE_PLUGIN_DIR);
        // Guard plugin unavailable: fail closed rather than leave Bash unrestricted.
        if (!leadOnlyPluginDir) disallowedTools.push('Bash');
      }
      // 紧随其后的 --disallowed-tools 结束 --mcp-config 的可变长参数列表。
      if (variant.id === 'claude-code') {
        if (substituteReadOnly === true || claudeCodeIsolation?.strictMcpConfig === true) {
          const allowed = substituteReadOnly ? [] : claudeCodeIsolation?.allowedMcpServers;
          args.push(...strictMcpConfigArgs(claudeStateJsonPath ?? variant.stateJsonPath, allowed));
        } else if (mcpGatewayActive) {
          args.push('--mcp-config', JSON.stringify({ mcpServers: { botmux: botmuxGatewayServerConfig() } }));
        }
      }
      args.push('--disallowed-tools', disallowedTools.join(','));
      // Enforcement is orthogonal to promptInjection: mount the guard plugin before the early return below.
      if (botReadOnlyPluginDir) args.push('--plugin-dir', botReadOnlyPluginDir);
      if (leadOnlyPluginDir) args.push('--plugin-dir', leadOnlyPluginDir);
      // A predicted persistent reattach does not consume these args. Keeping the
      // Mod in them lets Zellij's authoritative reattach→fresh fallback launch
      // with the same wake protection instead of reusing an unprotected argv.
      if (variant.id === 'claude-code' && supportsClaudeNativeWakeMod(cliVersion)) {
        const wakeMod = ensureClaudeWakeMod(CLAUDE_PLUGIN_DIR);
        if (wakeMod) args.push('--plugin-dir', wakeMod);
      }
      // Inject botmux's built-in skills as a plugin scoped to THIS session only.
      // Keeps them out of the user's global ~/.claude/skills so a standalone
      // `claude` never surfaces/mis-fires `botmux send` etc.
      if (promptInjection === 'none') return args;
      // Not in a native gateway's core: its built-ins drive the Feishu transport
      // that core lacks, and this dir is shared with the Feishu fleet
      // (builtinSkillsOffered). The bot's own skills below are unaffected.
      if (builtinSkillsOffered() && substituteReadOnly !== true) args.push('--plugin-dir', builtinPluginDirForSession(CLAUDE_PLUGIN_DIR));
      if (skillPluginDir && substituteReadOnly !== true) args.push('--plugin-dir', skillPluginDir);
      // replyDelivery=transcript：系统提示改口为「最终回复由 botmux 自动转发」。v3 workflow
      // 子会话（GOAL_ENV.V3_MARKER）的收口靠 botmux send，强制保持 send 措辞。
      const effectiveReplyDelivery = process.env[GOAL_ENV.V3_MARKER] === '1' ? 'send' : replyDelivery;
      const systemPrompt = buildBotmuxSystemPromptText({ locale, botName, botOpenId, larkAppId, noTransport, attentionSendSupported, triggerUserAuth, larkToolAppId, replyDelivery: effectiveReplyDelivery, solo, leadOnly: leadOnlyActive, cliId: 'claude-code' });
      const substitutePrompt = substituteReadOnly === true ? [
        '只读工具会话补充规则（覆盖上方任何通用 shell / botmux CLI 指引）：',
        '- 只能使用本次 tools/list 中实际出现的只读工具。宿主 Git、飞书文档、GitHub 与扩展查询分别使用 botmux_git_read、botmux_lark_read、botmux_gh_read、botmux_extension_read；未出现即代表管理员已关闭，不得寻找旁路。',
        '- 读取当前群或话题的真实飞书消息时，使用 MCP 工具 mcp__botmux__botmux_history；定向读取被引用消息、合并转发或附件时使用 mcp__botmux__botmux_quoted；识别群成员与 @ 提及时使用 mcp__botmux__botmux_chat_info。不要传 sessionId/chatId，宿主已锁定当前会话。',
        '- 不要执行 Bash 或任何形式的 botmux history / botmux quoted shell 命令。不要用 Read/Grep/Glob/NotebookRead 读取 ~/.botmux、会话数据库、队列文件或其他 bot 的本地状态；那些文件不是当前群消息来源。',
        '- 需要附件时把 botmux_quoted 的 download 设为 true，只读取结果返回的本会话受控路径。缺用户授权或工具不可用时如实说明限制，不要改用本地文件或其他传输方式绕过。',
        'English: use only the three botmux MCP read tools for current-chat context; never fall back to Bash or ~/.botmux local state.',
      ].join('\n') : '';
      // Keep the latest Wiki at the tail so the stable Botmux system prefix
      // remains cacheable across cold resume and Wiki edits. Native Skill
      // revocation sits between the stable prefix and that latest Wiki block.
      args.push('--append-system-prompt', [systemPrompt, substitutePrompt, skillSystemPrompt, wikiSystemPrompt].filter(Boolean).join('\n\n'));
      return args;
    },

    injectsSessionContext: true,

    commandExecutionProbe(pty, commandLine) {
      const marker = claudeCommandRecordMarker(commandLine);
      if (!marker) return undefined;
      const resolvePath = (): string | undefined => {
        if (pty.cliPid && pty.cliCwd) {
          const resolved = resolveJsonlFromPid(pty.cliPid, pty.cliCwd, variant.dataDir);
          if (resolved) return resolved.path;
        }
        return pty.claudeJsonlPath;
      };
      const path = resolvePath();
      if (!path) return undefined;
      const baseByte = currentFileSize(path);
      return () => {
        if (readDeltaText(path, baseByte)?.includes(marker)) return true;
        // `/clear` & co. move Claude onto a new transcript and record the
        // command there; that file did not exist at baseline time.
        const current = resolvePath();
        return !!current && current !== path && !!readDeltaText(current, 0)?.includes(marker);
      };
    },

    // `/effort <level>` / `/model <name>` replayed into a resumed conversation
    // whose prompt cache may still be warm: Claude asks before re-reading the
    // history, and records the command only once that is answered.
    startupCommandConfirmation: decideStartupSwitchConfirm,

    async writeInput(pty, content, context?: WriteInputContext) {
      // Backends with explicit bracketed paste (`TmuxPipeBackend` via explicit
      // ESC[200~ + `paste-buffer -r` + ESC[201~, and HERDR) send the complete
      // sanitized payload in one frame so embedded newlines and `@mention`
      // lines stay literal rather than splitting on `\` + Enter.
      //
      // Backends that omit `sendBracketedPaste` fall back to keyed typing:
      // literal text via `sendText` with each newline encoded as `\` + Enter
      // (or raw Enter when `enterIsNewline`), throttled and byte-bounded below
      // Claude Code's paste-burst threshold. Keep the JSONL retry loop below
      // as the shared source of truth for submit confirmation across transports.
      const hasImagePath = /\.(jpe?g|png|gif|webp|svg|bmp)\b/i.test(content);
      const submitDelay = hasImagePath ? 800 : 500;
      const isFirstWrite = !claudeFirstWriteSeen.has(pty);
      if (isFirstWrite) {
        claudeFirstWriteSeen.add(pty);
        await delay(200);
      }
      const TYPING_THROTTLE_MS = isFirstWrite ? 80 : 30;

      const tick = () => delay(TYPING_THROTTLE_MS);
      const keybindings = resolveClaudeChatKeybindings(join(variant.dataDir, 'keybindings.json'));

      const sendSubmit = (): boolean => {
        if (pty.sendSpecialKeys && keybindings.submitKeys) {
          return pty.sendSpecialKeys(...keybindings.submitKeys) !== false;
        }
        if (!pty.sendSpecialKeys && keybindings.rawSubmitSequence) {
          return pty.write(keybindings.rawSubmitSequence) !== false;
        }
        return false;
      };

      // Pid-state path resolver: ~/.claude/sessions/<pid>.json carries
      // the spawn-time sessionId (written once at process start; see
      // claudePidStatePath). Read it first so byte accounting locks onto
      // the resume target right away when Claude was started with
      // `--resume`. In-pane `/clear` won't appear here — that's covered
      // by the fingerprint-based mid-flight rotation check below.
      let observedCliSessionId: string | undefined;
      const applyResolved = (resolved: { path: string; cliSessionId: string }): boolean => {
        if (resolved.cliSessionId !== observedCliSessionId) observedCliSessionId = resolved.cliSessionId;
        if (resolved.path !== pty.claudeJsonlPath) {
          pty.claudeJsonlPath = resolved.path;
          return true;
        }
        return false;
      };
      if (pty.cliPid && pty.cliCwd) {
        const resolved = resolveJsonlFromPid(pty.cliPid, pty.cliCwd, variant.dataDir);
        if (resolved) applyResolved(resolved);
      }
      // baseByte is recomputed at this point (after any entry-time path swap)
      // so future writes are measured against the right transcript. Inside
      // confirmSubmit a mid-flight rotation does NOT advance baseByte — the
      // submit may already be in the rotated jsonl from before our re-resolve.
      const sanitizedContent = sanitizeClaudeInput(content);
      let baseByte = pty.claudeJsonlPath ? currentFileSize(pty.claudeJsonlPath) : 0;
      const submitFingerprint = makeSubmitFingerprint(sanitizedContent, 30, { unwrapPastedContent: false });
      // Deferred activation settlement must not turn a 30-char prefix into
      // whole-input proof. Match the entire normalized user payload instead;
      // this still tolerates BotMux envelopes and soft-newline read-back through
      // the JSONL matcher's existing transcript candidates.
      const submitFullContent = normaliseForFingerprint(
        extractMessageContentForFingerprint(sanitizedContent, { unwrapPastedContent: false }) || sanitizedContent,
      );
      // Exact payload equality on BOTH sides, not substring containment. This
      // rejects a short input (e.g. "ok") found inside an unrelated longer user
      // message while allowing legal BotMux wrappers and soft-newline variants.
      // The candidate generator has already removed at most one transport shell.
      // Do not unwrap again here: nested literal wrappers are distinct user input.
      const submitPayloadMatches = (candidate: string): boolean => (
        normaliseForFingerprint(extractMessageContentForFingerprint(candidate, { unwrapPastedContent: false }) || candidate)
        === submitFullContent
      );
      const submitSearchMinMtime = Date.now() - 60_000;
      const buildResult = (submitted: boolean, failureReason?: string): { submitted: boolean; cliSessionId?: string; failureReason?: string } => {
        const result = observedCliSessionId
          ? { submitted, cliSessionId: observedCliSessionId }
          : { submitted };
        return failureReason ? { ...result, failureReason } : result;
      };
      const probeQueuedSubmit = createClaudeQueuedSubmitProbe({
        writtenAtMs: Date.now(),
        contentMatches: content => normaliseTranscriptFingerprintCandidateSet(content)
          .candidates.some(submitPayloadMatches),
      });
      let queuedLooks = 0;
      const recheck = (): SubmitRecheckResult => {
        if (!submitFullContent) return false;
        // Latest pid → path; covers post-failure rotations (/clear, /resume).
        if (pty.cliPid && pty.cliCwd) {
          const resolved = resolveJsonlFromPid(pty.cliPid, pty.cliCwd, variant.dataDir);
          if (resolved) applyResolved(resolved);
        }
        const currentPath = pty.claudeJsonlPath;
        if (currentPath && jsonlContainsFingerprint(currentPath, submitFullContent, {
          includeQueueOperations: true,
          minEventTimestampMs: submitSearchMinMtime,
          candidateMatcher: submitPayloadMatches,
        })) {
          return true;
        }
        // Fan out to sibling jsonls in the project dir, then across every
        // sibling project dir under `~/.claude/projects/` (catches workingDir
        // drift like worker thinking `-foo-bar/` while Claude actually appends
        // to `-foo-bar-baz/`). Same minMtime guard as the in-band fingerprint
        // fallback so a stale historical match can't suppress the warning.
        // Subagent transcripts and queued_command attachments are included
        // here only (boolean use — the matched path is never pinned): while
        // the TUI views a subagent, a prompt is recorded solely in
        // <sid>/subagents/*.jsonl, as a queued_command attachment written at
        // the agent's next step when it is still running.
        const searchPath = currentPath ?? pty.claudeJsonlPath;
        if (!searchPath) return false;
        const queued = probeQueuedSubmit(searchPath);
        const queueDequeueAtMs = probeQueuedSubmit.dequeueAtMs();
        if (queued === 'absorbed') return true;
        // The fan-out reads every recently written transcript, and a queue can
        // hold for many rechecks: past the first few, run it every sixth time.
        // A dequeue can make the worker consider a definite local rejection, so
        // never skip the full receipt search while that evidence is present.
        if (queued === 'queued') {
          queuedLooks += 1;
          if (queuedLooks > 3 && queuedLooks % 6 !== 0 && queueDequeueAtMs === undefined) {
            return { submitted: false, maybeQueued: true };
          }
        }
        const matched = findJsonlAcrossProjectsRoot(searchPath, submitFullContent, {
          minMtimeMs: submitSearchMinMtime,
          minEventTimestampMs: submitSearchMinMtime,
          includeQueueOperations: true,
          includeSubagentTranscripts: true,
          includeQueuedCommandAttachments: true,
          candidateMatcher: submitPayloadMatches,
        });
        if (matched) return true;
        if (queued === 'queued' || queueDequeueAtMs !== undefined) {
          return {
            submitted: false,
            ...(queued === 'queued' ? { maybeQueued: true } : {}),
            ...(queueDequeueAtMs !== undefined ? { queueDequeueAtMs } : {}),
          };
        }
        return false;
      };
      const unconfirmed = () => ({ ...buildResult(false), recheck });
      // Transport delimiters are not user input. Sanitizers can remove the
      // entire logical payload (for example U+200B); do not paste an empty
      // frame or press Enter, and never present that as unanswered CLI work.
      // An actually empty original input still submits an existing draft.
      if (content.length > 0 && !sanitizedContent.trim()) return buildResult(false);
      const submitKeySupportedByBackend = pty.sendSpecialKeys
        ? !!keybindings.submitKeys
        : !!keybindings.rawSubmitSequence;
      if (!submitKeySupportedByBackend) {
        return buildResult(false, keybindings.failureReason ?? UNSUPPORTED_SUBMIT_KEY_FAILURE);
      }

      if (pty.sendBracketedPaste) {
        if (pty.sendBracketedPaste(sanitizedContent) === false) return unconfirmed();
      } else if (pty.sendText && pty.sendSpecialKeys) {
        const lines = sanitizedContent.split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].length > 0) {
            for (const chunk of chunkTextByUtf8Bytes(lines[i])) {
              if (pty.sendText(chunk) === false) return unconfirmed();
              await tick();
            }
          }
          if (i < lines.length - 1) {
            if (!keybindings.enterIsNewline) {
              // Soft-newline: backslash + Enter inserts a newline in Claude
              // Code's input box without submitting.
              if (pty.sendText('\\') === false) return unconfirmed();
              await tick();
            }
            if (pty.sendSpecialKeys('Enter') === false) return unconfirmed();
            await tick();
          }
        }
      } else {
        // Non-tmux fallback (raw PTY): bracketed paste is reliable here since
        // we control the markers directly.
        if (pty.write(wrapBracketedPaste(sanitizedContent)) === false) return unconfirmed();
      }
      await delay(submitDelay);
      if (!sendSubmit()) {
        return unconfirmed();
      }
      // All payload writes and the FINAL submit key were accepted. Enters used
      // for soft newlines above never reach this callback.
      context?.onPasteAcknowledged?.();

      // Without a JSONL path we can't verify — trust the fixed delay and return.
      // Still surface any sessionId we observed via the pid resolver so the
      // worker can persist it even on this unverified path.
      if (!pty.claudeJsonlPath) {
        return observedCliSessionId ? { submitted: true, cliSessionId: observedCliSessionId } : undefined;
      }

      const confirmSubmit = async (timeoutMs: number): Promise<boolean> => {
        const startPath = pty.claudeJsonlPath;
        if (!startPath) return false;

        // First check: did our submit land past baseByte on the currently
        // pinned path? Fast path for the common case (no rotation).
        if (await waitForSubmit(startPath, baseByte, timeoutMs, submitPayloadMatches)) return true;

        // Second: did Claude rotate sessionId mid-flight? The pid file
        // is rewritten by `--resume` (fresh spawn) but NOT by in-pane
        // `/clear` — so this catches the resume case. We re-read and
        // check both:
        //   a) the rotated jsonl already contains our submit (the rotation
        //      happened between our type+Enter and this resolve — the
        //      content lives in the new file from before we knew about it),
        //   b) the rotated jsonl is empty / pre-existing but a fresh
        //      append is on its way (briefly poll).
        // We do NOT overwrite the original baseByte before the fingerprint
        // check because (a) requires matching content that may already be in
        // the rotated file. For (b), poll from the rotated file's own current
        // size so an older, larger startPath cannot hide a delayed append.
        if (pty.cliPid && pty.cliCwd) {
          const resolved = resolveJsonlFromPid(pty.cliPid, pty.cliCwd, variant.dataDir);
          if (resolved) {
            const switched = applyResolved(resolved);
            const newPath = pty.claudeJsonlPath;
            const rotatedBaseByte = switched && newPath ? currentFileSize(newPath) : baseByte;
            if (switched && newPath && submitFingerprint) {
              if (jsonlContainsFingerprint(newPath, submitFingerprint, {
                includeQueueOperations: true,
                minEventTimestampMs: submitSearchMinMtime,
                candidateMatcher: submitPayloadMatches,
              })) {
                // Sync baseByte to end-of-file so subsequent confirms in
                // this writeInput pass don't re-trigger on the same line.
                baseByte = currentFileSize(newPath);
                return true;
              }
            }
            if (newPath) {
              if (await waitForSubmit(newPath, rotatedBaseByte, switched ? 200 : 0, submitPayloadMatches)) {
                if (switched) baseByte = currentFileSize(newPath);
                return true;
              }
            }
          }
        }

        // Final fallback when the pid file is unavailable / fails validation:
        // scan the pinned project dir for a recently-written jsonl whose
        // tail contains our content fingerprint. Stricter than mtime-based
        // detection so a sibling pane in the same dir can't hijack us.
        // Per-attempt scope is intentionally narrow (dirname only) — the
        // cross-project fan-out only runs once at end-of-writeInput and in
        // the recheck closure, not per retry, to keep the worst case bounded.
        if (submitFingerprint && submitFingerprint.length >= CLAUDE_MIN_FALLBACK_FINGERPRINT_LEN) {
          const searchPath = pty.claudeJsonlPath ?? startPath;
          const matched = findJsonlContainingFingerprint(dirname(searchPath), submitFingerprint, {
            excludePath: searchPath,
            minMtimeMs: submitSearchMinMtime,
            minEventTimestampMs: submitSearchMinMtime,
            includeQueueOperations: true,
            candidateMatcher: submitPayloadMatches,
          });
          if (matched) {
            pty.claudeJsonlPath = matched;
            return true;
          }
        }
        return false;
      };

      // Retry budget: up to 2 extra Enters (3 sends total), each followed by
      // an 800ms wait for the JSONL to record either a direct user-submit line
      // or a type-ahead enqueue line. If the user is concurrently typing in the
      // web terminal, a stray Enter may submit their half-typed text — but we
      // only retry when the JSONL is provably unchanged, so the race window is
      // bounded to cases where submit really did fail.
      for (let attempt = 0; attempt < 3; attempt++) {
        if (await confirmSubmit(800)) {
          return observedCliSessionId ? buildResult(true) : undefined;
        }
        if (!sendSubmit()) break;
      }
      // Final grace check.
      if (await confirmSubmit(800)) {
        return observedCliSessionId ? buildResult(true) : undefined;
      }
      // Last-resort cross-project fan-out, run ONCE before declaring failure:
      // catches the case where workingDir/cwd drift made every per-attempt
      // scan look in the wrong project dir AND the pid resolver also failed
      // (e.g. pid file missing, /proc unavailable). minMtimeMs filtering and
      // newest-first ordering keep the cost bounded — only jsonls touched in
      // the last 60s are actually read, which is typically a handful even
      // across all sibling project dirs. Per-attempt scans stay narrow
      // (dirname only) so this work doesn't repeat 4×.
      if (submitFingerprint && pty.claudeJsonlPath) {
        const matched = findJsonlAcrossProjectsRoot(pty.claudeJsonlPath, submitFingerprint, {
          minMtimeMs: submitSearchMinMtime,
          minEventTimestampMs: submitSearchMinMtime,
          includeQueueOperations: true,
          candidateMatcher: submitPayloadMatches,
        });
        if (matched) {
          pty.claudeJsonlPath = matched;
          return observedCliSessionId ? buildResult(true) : undefined;
        }
      }
      // All retries exhausted and still no submit marker in JSONL. Signal failure
      // so the worker can notify the user in Lark instead of silently dropping.
      // We still surface observedCliSessionId so the worker can persist Claude's
      // current id even when this particular submit didn't land.
      //
      // Attach a recheck closure: the in-band budget (4 × 800ms) is too short
      // for cold-start sessions and for environments where a slow third-party
      // UserPromptSubmit / SessionStart hook (e.g. superpowers) defers Claude's
      // jsonl append by 5–15s. The worker calls recheck() after a delay, and
      // suppresses the user-facing warning when the line shows up by then.
      return { ...buildResult(false), recheck };
    },

    // One-shot re-submit for a draft parked in the composer (the cold-start
    // late-SessionStart rescue in scheduleSubmitFailureNotify). Uses the SAME
    // submit-key resolution as writeInput: with a remapped submit
    // (keybindings.json / CLAUDE_CODE_SUBMIT_KEY, Enter possibly bound to
    // chat:newline) plain Enter would only insert a newline and strand the
    // draft again. False means no terminal-sendable submit key or an
    // unconfirmed backend send — the caller must not guess with another key.
    pressComposerSubmit(pty) {
      const keybindings = resolveClaudeChatKeybindings(join(variant.dataDir, 'keybindings.json'));
      try {
        if (pty.sendSpecialKeys && keybindings.submitKeys) {
          return pty.sendSpecialKeys(...keybindings.submitKeys) !== false;
        }
        if (!pty.sendSpecialKeys && keybindings.rawSubmitSequence) {
          return pty.write(keybindings.rawSubmitSequence) !== false;
        }
      } catch {
        return false;
      }
      return false;
    },

    completionPattern: COMPLETION_RE,
    readyPattern: /❯/,
    // 忙碌正证据：Claude Code 工作时输入框 ❯ 常驻（readyPattern 在忙时也命中），
    // idle 判定只剩 2s 静默这一条负证据——长思考/网关延迟造成的一次 ≥2s 停顿
    // 就会把工作中的会话错翻成 idle，且没有拉回手段。工作时 footer 比空闲态
    // （⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents）多出
    // 「· esc to interrupt ·」一段：busyPattern 让 deferPromptReadyWhileBusy
    // 在翻绿前先查一次屏幕（否决错翻），idleToBusyPattern 让已错翻的绿卡在
    // 下一帧拉回工作中。
    //
    // ⚠️ 必须锚 footer 的结构而不是裸短语：transcript 与 footer 同屏，busyProbeRegion
    // 扫的是末 max(12, ⌈行数/3⌉) 行——正文只要出现裸短语（讨论中断快捷键、贴 diff、
    // grep 源码）就会命中，把已空闲的会话钉死在「工作中」（probe 重试无上限）。
    // 行首模式字形（⏵⏵/⏸，不枚举 mode 名——binary 里 manual/bypass 是运行时拼的）
    // 或重试段「next try」+ `·` 分隔联合锚定：真 footer 7/7 命中（5 种模式 + 重试
    // footer + ctrl+t 变体），散文 8/8 不误报（reviewer 与本机双向实测）。
    // 窄视口（<80 列）footer 截断时拿不到中断段——安全降级回 2s 静默裸奔，
    // 不产生误报。本机 242 个 tmux pane 扫末行实测 0 误报。
    busyPattern: CLAUDE_BUSY_FOOTER_RE,
    idleToBusyPattern: CLAUDE_BUSY_FOOTER_RE,
    // Claude 家族在 spawn 时注入 SessionStart hook，回调
    // `botmux session-ready` 给出启动 selector 边界。worker 收到后清掉旧
    // readyPattern 证据，并等待新 prompt 再投首条消息。
    injectsReadyHook: true,
    // `/effort` 不在此处——它是全局 PASSTHROUGH_COMMANDS 的成员（所有 CLI 尽力透传，
    // 且刻意不带冷启动语义）。这里只保留 `/goal`：它是「开启一段目标工作」的命令，需要
    // 空 topic 冷启动能力（isInitialSessionPassthrough 只认 adapter 层的这个字段）。
    defaultPassthroughCommands: ['claude-code', 'seed', 'relay'].includes(variant.id) ? ['/goal'] : undefined,
    // Seed shares most of this adapter but has not been verified to expose the
    // same native session-rename command. Keep the capability exact to Claude.
    buildSessionRenameCommand: variant.id === 'claude-code'
      ? (title) => `/rename ${title}`
      : undefined,
    // Bare `/rename` makes Claude Code pick a name from the conversation and
    // answer "Session renamed to: …" (verified on 2.1.323).
    sessionAutoRenameCommand: variant.id === 'claude-code' ? '/rename' : undefined,
    systemHints: [],
    altScreen: false,
    // Claude Code (及 seed 同源 fork) 的 TUI 自管重绘整段 transcript，xterm/tmux
    // 两边都无 scrollback；只读 Web 终端要把滚轮转成 SGR wheel 发回 CLI 才能翻页。
    // 只读滚动走 worker 侧严格校验 + 限流的 `type:'scroll'` 通路（见 web-terminal-scroll.ts），
    // 与 write 权限完全隔离，安全上与 opencode 一致。
    readOnlyRemoteScroll: true,
    // Skills are injected per-session via --plugin-dir (see buildArgs), NOT
    // installed into the global ~/.claude/skills — so they never leak into the
    // user's standalone `claude`. pluginDir is consumed by ensurePluginSkills.
    pluginDir: CLAUDE_PLUGIN_DIR,
    // 候选 model 由 variant 决定（Claude 给 Anthropic alias；Seed 走网关交给 setup 跳过）。
    // setup 选 Other 可自由填，比如要回退或试 canary 模型。
    modelChoices: variant.modelChoices,
    ...(variant.detectModels ? { detectModels: variant.detectModels } : {}),
    // askUserQuestion hook 写各 variant 的 settings.json（matcher='AskUserQuestion' 的
    // PreToolUse），把事件转发到 `botmux hook <id>`。Claude 用全局 ~/.claude/settings.json
    // 是为了 adopt 模式（接管的 claude 会话拿不到进程级 --settings，只读全局那条）；hook
    // 客户端缺 BOTMUX_* env 时直接 passthrough 放行，不破坏非 botmux 的会话。Seed 写自己
    // 的 .claude-runtime/settings.json，只作用于走该 CLAUDE_CONFIG_DIR 的 seed 会话。
    hookInstall: {
      configPath: join(variant.dataDir, 'settings.json'),
      format: 'claude-settings',
      // SessionStart 就绪 hook 也写全局：进程级 --settings 那份会被 wrapperCli=`aiden x
      // claude` 剥掉（aiden 硬拒 --settings），全局这条是它唯一能拿到就绪信号的渠道，
      // 避免首条 prompt 空等 45s；原生 Claude 也只从这一个来源读取 ready hook。
      sessionStartCommand: sessionReadyHookCommand(),
      preCompactCommand: variant.id === 'claude-code' ? claudeCompactionHookCommand() : undefined,
      // UserPromptSubmit per-turn 上下文 hook（#794，默认开启）：同样写 settings.json。
      // 本地非零注入且通过 preflight 时 daemon 写 sidecar 经 hook 注入；其余情况
      // hook 触发但读不到 sidecar，空输出 no-op（同时上报 prompt_submitted）。
      // 仅 claude-code 安装 UserPromptSubmit hook；seed/relay 等共享 adapter 的
      // variant 不装（supportsInvisiblePromptHook 也只对 claude-code 为 true，
      // 装了也是每轮空跑一个子进程）。
      userPromptSubmitCommand: variant.id === 'claude-code' ? userPromptHookCommand() : undefined,
      // StopFailure 兜底（API 错误结束的回合不跑 Stop hook，transcript 跟丢时没人收口）：
      // 同样写全局 settings.json。只给 claude-code：该事件在 Claude Code 2.1.x 实测存在，
      // seed/relay 等共享 adapter 的 variant 未验证。
      stopFailureCommand: variant.id === 'claude-code' ? claudeStopFailureHookCommand() : undefined,
    },
    // Claude Code 把 UserPromptSubmit 的 additionalContext 注入为不可见的
    // system-reminder（TUI transcript 不可见，仅落 JSONL）。Codex 在独立
    // adapter 中用同一 stdout 协议注入 developer context，也不污染用户正文。
    supportsInvisiblePromptHook: variant.id === 'claude-code',
    asksViaHook: true,
  };
}

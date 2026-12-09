import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CLI_MODEL_CHOICES } from './model-choices.js';
import { resolveCommand } from './registry.js';
import { buildBotmuxSystemPromptText } from './shared-hints.js';
import { wrapBracketedPaste } from './tui-input.js';
import type { CliAdapter, PtyHandle, StructuredBridgeSpec } from './types.js';
import { drainCodebuddyTranscript, type CodebuddyTranscriptState } from '../../services/codebuddy-transcript.js';
import { builtinSkillBlockForInjectsSessionContext } from '../../skills/injection-mode.js';
import { whiteboardEnabled } from '../../services/whiteboard-store.js';
import { GOAL_ENV } from '../../workflows/v3/contract.js';
import { CODEBUDDY_REASONING_EFFORTS } from '../../services/codex-reasoning-effort.js';
import { delay, scaleMs } from '../../utils/timing.js';

/** CodeBuddy Code (`@tencent-ai/codebuddy-code`, binaries `codebuddy` / `cbc`).
 *
 *  An Ink TUI whose flag surface follows Claude Code (`--session-id`,
 *  `--resume`, `--fork-session`, `--append-system-prompt`, `--settings`,
 *  `-y/--dangerously-skip-permissions`, `--effort`) but whose on-disk layout
 *  does NOT: transcripts are OpenAI-agents style records
 *  (`{"type":"message","role":"user","content":[{"type":"input_text",…}]}`)
 *  under `<data>/projects/<project key>/<session id>.jsonl`, with a project key
 *  that differs from Claude's slug. So this is a standalone adapter, not a
 *  Claude-family variant. Behaviour below was measured on 2.188.0:
 *
 *  - `--session-id <id>` pins the native id to botmux's, so resume is exact.
 *    Passing an id that already exists reopens it (no exit), so a fresh
 *    fallback for a known id cannot crash-loop. `--resume <missing id>` exits
 *    1 ("No conversation found"): checkResumeTargetExists guards it.
 *  - The folder-trust dialog is skipped per process by `--settings
 *    {"trustedDirectories":[cwd]}`; nothing is written to the user settings.
 *  - Stdin written before the composer mounts (~3s on a cold start) is
 *    dropped, hence the readyPattern gate + deferFirstPromptTimeoutUntilReady.
 *  - Ctrl+C does not stop a running turn; Esc does (`interruptKey: 'esc'`).
 *  - While busy, Enter parks the input in a "submitted after next tool call"
 *    panel and writes no transcript record until it is injected, so botmux
 *    keeps queueing on its side (no type-ahead) and every write lands on an
 *    idle composer, where the user record is appended immediately.
 *  - After a turn CodeBuddy can pre-fill the composer with a suggested next
 *    prompt that a bare Enter would send; `promptSuggestionEnabled: false`
 *    turns that off so a retried Enter is always harmless. */

const CODEBUDDY_BOTMUX_SEND_TOOL = 'Bash(botmux send:*)';

const CODEBUDDY_EFFORT_SET: ReadonlySet<string> = new Set(CODEBUDDY_REASONING_EFFORTS);

/** CodeBuddy's data root: a non-blank `CODEBUDDY_CONFIG_DIR` verbatim, else
 *  `~/.codebuddy` (same rule as the CLI's own home-dir resolution). */
export function codebuddyDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.CODEBUDDY_CONFIG_DIR;
  return override && override.trim() ? override : join(homedir(), '.codebuddy');
}

function djb2Base36(text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  let hash = 5381;
  // Same JS number arithmetic as the CLI: `33*h` stays exact and `^` folds it
  // back to int32 every step, so the result matches byte for byte.
  for (let i = 0; i < bytes.length; i++) hash = (33 * hash) ^ bytes[i];
  return (hash >>> 0).toString(36);
}

function truncateUtf8OnCodePoint(text: string, maxBytes: number): string {
  let used = 0;
  let out = '';
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > maxBytes) break;
    used += size;
    out += ch;
  }
  return out;
}

/** Directory name CodeBuddy files a workspace's transcripts under: the
 *  realpath with `/`, `\` and `:` turned into `-`, edge dashes trimmed and
 *  runs collapsed (`/data/x/my.repo` → `data-x-my.repo`); names over 255 bytes
 *  are cut to 180 bytes plus a djb2 suffix. */
export function codebuddyProjectKey(cwd: string): string {
  let real = cwd;
  try { real = realpathSync(cwd); } catch { /* CodeBuddy falls back to the raw path too */ }
  const normalized = real
    .replace(/[/\\:]/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
    .replace(/-+/g, '-');
  if (Buffer.byteLength(normalized, 'utf8') <= 255) return normalized;
  return `${truncateUtf8OnCodePoint(normalized, 180)}-${djb2Base36(normalized)}`;
}

export function codebuddyProjectDir(cwd: string, env?: NodeJS.ProcessEnv): string {
  return join(codebuddyDataDir(env), 'projects', codebuddyProjectKey(cwd));
}

export function codebuddyTranscriptPath(sessionId: string, cwd: string, env?: NodeJS.ProcessEnv): string {
  return join(codebuddyProjectDir(cwd, env), `${sessionId}.jsonl`);
}

/** Ids `--session-id` accepts; anything else must not become a path segment. */
const NATIVE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,200}$/;

/** The transcript of native session `sessionId`: the cwd's own project dir
 *  first; when the cwd is unknown or moved, the one project dir holding it. */
export function locateCodebuddyTranscript(sessionId: string, cwd?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!NATIVE_SESSION_ID.test(sessionId)) return undefined;
  if (cwd) {
    const exact = codebuddyTranscriptPath(sessionId, cwd, env);
    if (existsSync(exact)) return exact;
  }
  const projects = join(codebuddyDataDir(env), 'projects');
  let dirs: string[];
  try { dirs = readdirSync(projects); } catch { return undefined; }
  const hits = dirs.map(dir => join(projects, dir, `${sessionId}.jsonl`)).filter(path => existsSync(path));
  return hits.length === 1 ? hits[0] : undefined;
}

/** CodeBuddy keeps `<data>/sessions/<pid>.json` ({pid, sessionId, cwd}) for
 *  every live interactive process. The sessionId is only guaranteed to describe
 *  the initial conversation: 2.188.0 syncs it once, so /clear and /new need the
 *  post-launch file discovery below as well. */
function locateCodebuddyTranscriptByPid(pid: number, env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    const info = JSON.parse(readFileSync(join(codebuddyDataDir(env), 'sessions', `${pid}.json`), 'utf8')) as
      { pid?: unknown; sessionId?: unknown; cwd?: unknown };
    if (info.pid !== pid || typeof info.sessionId !== 'string') return undefined;
    return locateCodebuddyTranscript(info.sessionId, typeof info.cwd === 'string' ? info.cwd : undefined, env);
  } catch {
    return undefined;
  }
}

interface LaunchedCodebuddySession {
  sessionId: string;
  workingDir?: string;
  dataDir: string;
  /** Transcripts already present at launch plus every identity accepted since.
   *  Only a post-launch file can be a /clear or /new rotation candidate. */
  knownSessionIds: Set<string>;
  /** Native reset commands prepared through raw passthrough. Each carries a
   *  per-command unique token recorded by CodeBuddy in the new JSONL, so a
   *  sibling issuing the same slash command cannot supply the same proof. */
  pendingResets: Array<{ command: '/clear' | '/new'; token: string }>;
}

function codebuddyProjectSessionIds(cwd: string, env: NodeJS.ProcessEnv): Set<string> {
  const ids = new Set<string>();
  try {
    for (const entry of readdirSync(codebuddyProjectDir(cwd, env), { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const id = entry.name.slice(0, -'.jsonl'.length);
      if (NATIVE_SESSION_ID.test(id)) ids.add(id);
    }
  } catch { /* A missing/unreadable project dir has no candidates. */ }
  return ids;
}

function adoptCodebuddySession(launched: LaunchedCodebuddySession, sessionId: string): void {
  launched.knownSessionIds.add(sessionId);
  launched.sessionId = sessionId;
  launched.pendingResets.length = 0;
}

/** Accept a new transcript only when it contains THIS reset's unique command
 *  argument. CodeBuddy writes command-name + command-args into the new file
 *  after switching sessions. Directory uniqueness and same-command sibling
 *  records are not ownership evidence; ambiguous matches keep the old binding. */
function followCodebuddyResetFile(launched: LaunchedCodebuddySession, cwd: string | undefined): boolean {
  const reset = launched.pendingResets.at(-1);
  if (!reset || !cwd) return false;
  const env = { CODEBUDDY_CONFIG_DIR: launched.dataDir };
  const marker = `<command-name>${reset.command}</command-name><command-args>${reset.token}</command-args>`;
  const hits = [...codebuddyProjectSessionIds(cwd, env)]
    .filter(id => !launched.knownSessionIds.has(id))
    .filter(id => codebuddyTranscriptHasUserMessage(codebuddyTranscriptPath(id, cwd, env), 0, marker));
  if (hits.length !== 1) return false;
  adoptCodebuddySession(launched, hits[0]!);
  return true;
}

/** A direct terminal /clear does not pass through prepareRawCommand. Recover on the
 *  next botmux input only when exactly one post-launch transcript contains that
 *  exact new user record; never pick a new file by mtime or by directory order. */
function followCodebuddyInputFile(
  launched: LaunchedCodebuddySession,
  cwd: string | undefined,
  expected: string,
): boolean {
  if (!cwd) return false;
  const env = { CODEBUDDY_CONFIG_DIR: launched.dataDir };
  const hits = [...codebuddyProjectSessionIds(cwd, env)]
    .filter(id => !launched.knownSessionIds.has(id))
    .filter(id => codebuddyTranscriptHasUserMessage(codebuddyTranscriptPath(id, cwd, env), 0, expected));
  if (hits.length !== 1) return false;
  adoptCodebuddySession(launched, hits[0]!);
  return true;
}

/** Final answers come from the session transcript (see codebuddy-transcript.ts):
 *  required wherever the model cannot `botmux send` (HTTP / WeCom core), and
 *  the fallback when it forgets to in Lark. Turn boundaries stay with the
 *  screen-idle heuristic; this bridge only attributes inputs and harvests. */
export const codebuddyBridgeSpec: StructuredBridgeSpec = {
  drain: (path, offset, context) => drainCodebuddyTranscript(path, offset, context.state as CodebuddyTranscriptState | undefined),
  stateCommit: 'drain',
  locate: {
    bySessionId: (sessionId, cwd) => locateCodebuddyTranscript(sessionId, cwd),
    byPid: pid => locateCodebuddyTranscriptByPid(pid),
  },
  // `--session-id` pins the native id to botmux's, and the file exists from
  // startup: a resume baselines its history, a fresh spawn starts empty.
  spawn: { sessionId: 'cli-or-adapter', baseline: 'resume-aware' },
};

function fileSize(path: string): number {
  try { return statSync(path).size; } catch { return 0; }
}

/** Text of a CodeBuddy user message record, or undefined for any other line. */
function userMessageText(record: unknown): string | undefined {
  if (!record || typeof record !== 'object') return undefined;
  const r = record as { type?: unknown; role?: unknown; content?: unknown };
  if (r.type !== 'message' || r.role !== 'user') return undefined;
  if (typeof r.content === 'string') return r.content;
  if (!Array.isArray(r.content)) return undefined;
  return r.content
    .filter((part): part is { type: string; text: string } =>
      !!part && typeof part === 'object'
      && ((part as { type?: unknown }).type === 'input_text' || (part as { type?: unknown }).type === 'text')
      && typeof (part as { text?: unknown }).text === 'string')
    .map(part => part.text)
    .join('');
}

function normalizeSubmittedText(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim();
}

/** True once a user message equal to `expected` was appended after `fromByte`. */
export function codebuddyTranscriptHasUserMessage(path: string, fromByte: number, expected: string): boolean {
  if (!existsSync(path)) return false;
  const size = fileSize(path);
  if (size <= fromByte) return false;
  const buf = Buffer.alloc(size - fromByte);
  const fd = openSync(path, 'r');
  try { readSync(fd, buf, 0, buf.length, fromByte); } finally { closeSync(fd); }
  const delta = buf.toString('utf8');
  // A trailing line without its newline may still be mid-write; the next poll
  // sees it whole.
  const lines = delta.endsWith('\n') ? delta.split('\n') : delta.split('\n').slice(0, -1);
  const want = normalizeSubmittedText(expected);
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const text = userMessageText(JSON.parse(line));
      if (text !== undefined && normalizeSubmittedText(text) === want) return true;
    } catch { /* partial or foreign line */ }
  }
  return false;
}

/** Controls that would act as keys inside the paste frame (ESC, C1, …). Tab
 *  and LF are content; CR is folded into LF first. */
function sanitizeForPaste(content: string): string {
  return content.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F]/g, '');
}

export function createCodebuddyAdapter(pathOverride?: string): CliAdapter {
  // resolvedBin is lazy: setup / dashboard construct adapters only to read
  // static fields and must not shell out (see resolveCommand).
  const rawBin = pathOverride ?? 'codebuddy';
  let cachedBin: string | undefined;
  const dataDir = codebuddyDataDir();
  // The native session this process runs, recorded at launch so writeInput can
  // find its transcript. One adapter instance serves one worker / session.
  let launched: LaunchedCodebuddySession | undefined;

  return {
    id: 'codebuddy',
    bridgeSpec: codebuddyBridgeSpec,
    get resolvedBin(): string { return (cachedBin ??= resolveCommand(rawBin)); },
    // Login state, settings and transcripts all live in the data root; bind it
    // whole so a sandboxed session keeps its login and its history.
    authPaths: [dataDir],
    injectsSessionContext: true,
    deferFirstPromptTimeoutUntilReady: true,
    interruptKey: 'esc',

    checkResumeTargetExists({ sessionId, cliSessionId, workingDir, env }) {
      if (!workingDir) return undefined;
      const sid = cliSessionId ?? sessionId;
      if (!sid) return undefined;
      try {
        if (existsSync(codebuddyTranscriptPath(sid, workingDir, env))) return true;
        // Only a project dir we can see proves the miss; otherwise we may just
        // be looking in the wrong place, so let the resume try.
        return existsSync(codebuddyProjectDir(workingDir, env)) ? false : undefined;
      } catch {
        return undefined;
      }
    },

    buildArgs({
      sessionId, resume, resumeSessionId, forkSession, workingDir, model, reasoningEffort,
      disableCliBypass, botName, botOpenId, larkAppId, locale, noTransport, attentionSendSupported, triggerUserAuth,
      larkToolAppId, promptInjection, replyDelivery, solo, env, envUnset, readIsolation,
    }) {
      const args: string[] = [];
      let nativeId = sessionId;
      if (resume) {
        const source = resumeSessionId ?? sessionId;
        args.push('--resume', source);
        if (forkSession) {
          // Branch into botmux's own id; the source transcript stays untouched.
          args.push('--fork-session', '--session-id', sessionId);
        } else {
          nativeId = source;
        }
      } else {
        args.push('--session-id', sessionId);
      }
      // `env` is only the per-bot overlay. The CLI child inherits the worker
      // environment minus `envUnset` with that overlay on top, so a
      // CODEBUDDY_CONFIG_DIR set on the daemon still decides where it writes.
      const inheritedEnv: NodeJS.ProcessEnv = { ...process.env };
      for (const key of envUnset ?? []) delete inheritedEnv[key];
      const launchEnv = { ...inheritedEnv, ...env };
      const launchDataDir = codebuddyDataDir(launchEnv);
      const knownSessionIds = workingDir
        ? codebuddyProjectSessionIds(workingDir, { CODEBUDDY_CONFIG_DIR: launchDataDir })
        : new Set<string>();
      knownSessionIds.add(nativeId);
      launched = { sessionId: nativeId, workingDir, dataDir: launchDataDir, knownSessionIds, pendingResets: [] };

      if (!disableCliBypass) {
        args.push('--dangerously-skip-permissions');
      } else {
        // Keep approvals on, but let the model reply into Lark.
        args.push('--permission-mode', 'default', '--allowedTools', CODEBUDDY_BOTMUX_SEND_TOOL);
      }
      args.push('--settings', JSON.stringify({
        ...(workingDir ? { trustedDirectories: [workingDir] } : {}),
        promptSuggestionEnabled: false,
        // The bridge closes a turn on `turn-metrics`, which CodeBuddy writes
        // only while this display setting is on.
        showTurnDuration: true,
      }));
      if (model && model.trim()) args.push('--model', model.trim());
      if (reasoningEffort && CODEBUDDY_EFFORT_SET.has(reasoningEffort)) args.push('--effort', reasoningEffort);

      if (promptInjection !== 'none') {
        args.push('--append-system-prompt', buildBotmuxSystemPromptText({
          locale,
          botName,
          botOpenId,
          larkAppId,
          noTransport,
          attentionSendSupported,
          triggerUserAuth,
          larkToolAppId,
          builtinSkillBlock: builtinSkillBlockForInjectsSessionContext(larkAppId, locale, {
            asksViaHook: false,
            whiteboardEnabled: whiteboardEnabled(),
            launch: { cliId: 'codebuddy', redirected: readIsolation === true },
          }),
          // v3 workflow nodes keep the send wording (as grok / claude do).
          replyDelivery: process.env[GOAL_ENV.V3_MARKER] === '1' ? 'send' : replyDelivery,
          solo,
          cliId: 'codebuddy',
        }));
      }
      return args;
    },

    buildResumeCommand({ sessionId, cliSessionId }) {
      return `codebuddy --resume ${cliSessionId ?? sessionId}`;
    },

    prepareRawCommand(command) {
      if (!launched) return command;
      const cmd = command.trim().toLowerCase();
      const reset = cmd === '/clear' || cmd.startsWith('/clear ') ? '/clear'
        : cmd === '/new' || cmd.startsWith('/new ') ? '/new' : undefined;
      if (!reset) return command;
      const token = `botmux-reset-${randomUUID()}`;
      // Native command-args is the original argument list followed by our
      // token, canonicalised to single spaces. Match that complete value, not
      // just the token, so `/clear existing-args` remains reconcilable.
      const originalArgs = command.trim().slice(reset.length).trim().split(/\s+/).filter(Boolean).join(' ');
      const recordedArgs = originalArgs ? `${originalArgs} ${token}` : token;
      launched.pendingResets.push({ command: reset, token: recordedArgs });
      return `${command} ${token}`;
    },

    resolveActiveSessionId(pty) {
      if (!launched) return undefined;
      followCodebuddyResetFile(launched, pty.cliCwd ?? launched.workingDir);
      return launched.sessionId;
    },

    async writeInput(pty: PtyHandle, content: string) {
      const text = sanitizeForPaste(content);
      if (!text.trim()) return { submitted: false };
      const cwd = pty.cliCwd ?? launched?.workingDir;
      if (launched) followCodebuddyResetFile(launched, cwd);
      let transcript = launched && cwd
        ? codebuddyTranscriptPath(launched.sessionId, cwd, { CODEBUDDY_CONFIG_DIR: launched.dataDir })
        : undefined;
      let baseByte = transcript ? fileSize(transcript) : 0;

      // One bracketed paste keeps multi-line input in one turn (CodeBuddy
      // folds big pastes into `[Pasted text #n]` but stores the full text);
      // only the following Enter submits. tmux's paste-buffer brackets it
      // because CodeBuddy enables bracketed-paste mode; a bare PTY gets the
      // frame written directly.
      const pasted = pty.sendBracketedPaste
        ? pty.sendBracketedPaste(text)
        : pty.pasteText
          ? pty.pasteText(text)
          : pty.write(wrapBracketedPaste(text));
      if (pasted === false) return { submitted: false };
      await delay(200);
      const pressEnter = () => (pty.sendSpecialKeys ? pty.sendSpecialKeys('Enter') : pty.write('\r'));
      if (pressEnter() === false) return { submitted: false };

      // Slash commands are handled by the TUI and leave no user record.
      if (!transcript || text.trimStart().startsWith('/')) return;
      const seen = () => {
        if (transcript && codebuddyTranscriptHasUserMessage(transcript, baseByte, text)) return true;
        if (!launched || !followCodebuddyInputFile(launched, cwd, text)) return false;
        transcript = codebuddyTranscriptPath(launched.sessionId, cwd!, { CODEBUDDY_CONFIG_DIR: launched.dataDir });
        baseByte = 0;
        return true;
      };
      for (let attempt = 0; attempt < 3; attempt++) {
        const deadline = Date.now() + scaleMs(800);
        while (Date.now() < deadline) {
          if (seen()) return { submitted: true, cliSessionId: launched!.sessionId };
          await delay(100);
        }
        // A lost Enter leaves the draft in the composer; on an empty composer
        // Enter is a no-op (prompt suggestions are off), so retrying is safe.
        if (attempt < 2 && pressEnter() === false) break;
      }
      return {
        submitted: false,
        recheck: () => (seen() ? { submitted: true, cliSessionId: launched!.sessionId } : false),
      };
    },

    completionPattern: undefined,
    // Spinner row: `✶ Waking… (12s · running Bash · ⚒ 11 tokens)`.
    busyPattern: /…\s*\((?:\d+[hms]\s*)+·|esc to (?:interrupt|stop)/,
    // The empty composer: a line holding nothing but `>`. Echoed user turns
    // read `> text`, the login menu uses `❯`. Checked against the raw PTY
    // stream and against rendered viewports, which blank out the composer's
    // `─` rules, so the rules themselves cannot be part of the match.
    readyPattern: /(?:^|[\r\n])[ \t]*>[ \t]*(?:\r?\n|$)/,
    systemHints: [],
    altScreen: false,
    skillsDir: dataDir === join(homedir(), '.codebuddy') ? '~/.codebuddy/skills' : join(dataDir, 'skills'),
    modelChoices: CLI_MODEL_CHOICES['codebuddy'],
  };
}

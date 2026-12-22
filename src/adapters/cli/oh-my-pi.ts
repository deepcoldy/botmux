import { homedir } from 'node:os';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { resolveCommand } from './registry.js';
import type { CliAdapter, PtyHandle, StructuredBridgeSpec } from './types.js';
import { TERMINAL_CANCEL_COOLDOWN_MS } from '../backend/critical-control-key.js';
import { GOAL_ENV } from '../../workflows/v3/contract.js';
import { buildBotmuxSystemPromptText } from './shared-hints.js';
import { piTurnBoundaryExtensionPath } from './pi.js';
import { clearBotmuxPromptEnv } from '../../skills/zero-injection.js';

import { findLatestJsonl } from '../../services/claude-transcript.js';
import { drainOmpTranscript, type OmpTranscriptState } from '../../services/omp-transcript.js';
import { delay } from '../../utils/timing.js';
import { wrapBracketedPaste } from './tui-input.js';
import { detectModelsViaExec } from './model-catalog-json.js';
import { builtinPluginDirForSession } from '../../skills/workflow-node-plugin-dir.js';
import { builtinSkillsOffered, nativeGatewayAskHintBlock } from '../../skills/injection-mode.js';

export const OMP_PLUGIN_DIR = join(homedir(), '.botmux', 'omp-plugin');

const OMP_INPUT_CHUNK_CHARS = 512;
const OMP_INPUT_CHUNK_NEWLINES = 9;
const OMP_INPUT_THROTTLE_MS = 20;
// A local terminal submit bypasses botmux's input gate. Only active footer
// shapes may revive an idle cycle; plain "Working..." can be transcript text.
// Match ANSI-stripped lines (IdleDetector and the viewport probe strip them).
// omp >= 18.10 reports the same edge over OSC 7501 (supportsProgramStatus);
// this screen shape is the fallback for older omp or `terminal.programStatus`
// off. The default `band` composer (nerd symbols) starts the footer with a
// powerline cap (U+E0B6), then the activity spinner + elapsed time, and puts
// the context percentage before a `─` rule (other themes use `┃`). omp
// repositions the cursor (CSI H) instead of writing a newline, so once ANSI is
// stripped the footer follows the previous row on the same line: the private-
// use cap is accepted as an anchor in place of `^`. The idle footer shows a
// status glyph instead of a braille spinner, so it never matches.
const OMP_ACTIVE_FOOTER_PATTERN =
  /(?:^[ \t]*|\ue0b6[ \t]*)(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏][ \t]+\d+(?:\.\d+)?(?:ms|s|m|h)(?:\d+(?:\.\d+)?(?:ms|s|m|h))*[ \t]+[^\r\n]*?\d(?:\.\d+)?%[─┃]|●[ \t]+🐴[ \t]+ponytail:)/m;
const OMP_BUSY_PATTERN = new RegExp(`Working(?:\\.\\.\\.|…)|${OMP_ACTIVE_FOOTER_PATTERN.source}`, 'm');

export function ompSessionDir(sessionId: string): string {
  if (!sessionId || sessionId === '.' || sessionId === '..' || /[/\\]/.test(sessionId)) {
    throw new Error(`Invalid Botmux session id for OMP: ${sessionId}`);
  }
  const lexicalHome = homedir();
  let canonicalHome = lexicalHome;
  try { canonicalHome = realpathSync(lexicalHome); } catch { /* lexical fallback */ }
  return join(canonicalHome, '.omp', 'agent', 'sessions', 'botmux', sessionId);
}

export function ompTranscriptPath(sessionId: string): string | null {
  return findLatestJsonl(ompSessionDir(sessionId));
}

/**
 * Extract launchable model identifiers from OMP's `models --json` response.
 *
 * OMP currently returns `{ models: [...] }`; keep this deliberately narrow at
 * the top level so a diagnostic JSON response cannot become a picker entry.
 * Entries have been strings in some releases and records in others.  Current
 * records carry a bare `id` plus the canonical qualified `selector`
 * (`provider/id`, which is also OMP's own model identity and the documented
 * `--model` form); prefer `selector` so two providers sharing a bare id cannot
 * resolve ambiguously. Older releases used `id`/`model`/`slug` as the launch
 * value, so those remain fallbacks. Display names are never used as IDs.
 */
export function parseOmpModelsJson(stdout: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return [];
  const entries = (parsed as { models?: unknown }).models;
  if (!Array.isArray(entries)) return [];

  const seen = new Set<string>();
  const models: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const model = value.trim();
    if (!model || seen.has(model)) return;
    seen.add(model);
    models.push(model);
  };
  for (const entry of entries) {
    if (typeof entry === 'string') {
      add(entry);
    } else if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
      const record = entry as { selector?: unknown; id?: unknown; model?: unknown; slug?: unknown };
      // Prefer the qualified selector, then the native identifier, then older
      // machine-readable shapes without ever treating a human name as an ID.
      const launchValue = [record.selector, record.id, record.model, record.slug]
        .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
      add(launchValue);
    }
  }
  return models;
}

// A cold `omp models --json` (no ~/.omp/models.db yet) fetches the catalog and
// measured ~12s on a first run; the shared 8s exec cap kills it before the
// fetch finishes and the cache is never warmed, so the picker stays empty on
// every retry. Give OMP enough headroom for that one-time refresh.
const OMP_MODEL_CATALOG_TIMEOUT_MS = 30_000;

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Match OMP's paste semantics before putting content on a key-event path. */
function normalizeOmpInput(text: string): string {
  return text
    // Strip ANSI/VT sequences as whole units so removing ESC does not leave
    // printable tails such as `[31m` in pasted terminal logs.
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[ -/]*[@-~]/g, '')
    .replace(/\r\n?/g, '\n')
    .normalize('NFC')
    .replace(/\t/g, '   ')
    // Literal terminal input would interpret these as keys (Backspace, DEL,
    // Escape, etc.). Newlines are preserved and delivered inside paste mode.
    .replace(/[\x00-\x09\x0B-\x1F\x7F-\x9F]/g, '');
}

/** Keep every paste below OMP's `[Paste #N]` thresholds (>1000 chars or >10 lines). */
function chunkOmpInput(text: string): string[] {
  const chunks: string[] = [];
  let current = '';
  let newlines = 0;
  for (const ch of text) {
    if (
      current &&
      (current.length + ch.length > OMP_INPUT_CHUNK_CHARS ||
        (ch === '\n' && newlines >= OMP_INPUT_CHUNK_NEWLINES))
    ) {
      chunks.push(current);
      current = '';
      newlines = 0;
    }
    current += ch;
    if (ch === '\n') newlines++;
  }
  if (current) chunks.push(current);
  return chunks;
}

function sendLiteral(pty: PtyHandle, text: string): boolean {
  try {
    if (pty.sendText) return pty.sendText(text) !== false;
    pty.write(text);
    return true;
  } catch {
    return false;
  }
}

async function pasteTextInSafeChunks(pty: PtyHandle, content: string): Promise<boolean> {
  const chunks = chunkOmpInput(content);
  for (const chunk of chunks) {
    // Emit the markers ourselves instead of relying on backend pasteText():
    // tmux/zellij implement bracketed paste, while herdr's pasteText is only a
    // literal write. One explicit wire format keeps every backend equivalent.
    if (!sendLiteral(pty, wrapBracketedPaste(chunk))) return false;
    await delay(OMP_INPUT_THROTTLE_MS);
  }
  return true;
}

function submitEnter(pty: PtyHandle, attempts = 3): boolean {
  for (let i = 0; i < attempts; i++) {
    try {
      if (pty.sendSpecialKeys) {
        if (pty.sendSpecialKeys('Enter') !== false) return true;
      } else {
        pty.write('\r');
        return true;
      }
    } catch {
      // retry below
    }
  }
  return false;
}

/** Adapter for oh-my-pi coding agent's native TUI (`omp`). */
/** OMP isolated-session JSONL, addressed only by the botmux adapter session id (no pid
 *  or cwd discovery). Holds a provisional terminal in driver state until a decisive
 *  record or a quiet tick proves no plugin continuation follows. */
export const ompBridgeSpec: StructuredBridgeSpec = {
  drain: (path, offset, ctx) => drainOmpTranscript(
    path,
    offset,
    (ctx.state as OmpTranscriptState | undefined) ?? {},
    { flushTrailingFinal: ctx.flushTrailingFinal },
  ),
  stateCommit: 'drain',
  locate: {
    bySessionId: sessionId => ompTranscriptPath(sessionId) ?? undefined,
  },
  spawn: { sessionId: 'cli-or-adapter', baseline: 'resume-aware' },
};

export function createOhMyPiAdapter(
  pathOverride?: string,
  resolveExtensionPath: () => string | undefined = piTurnBoundaryExtensionPath,
): CliAdapter {
  const bin = resolveCommand(pathOverride ?? 'omp');
  let composerDirty = false;
  let lastClearAttemptAt = 0;

  const clearComposer = async (pty: PtyHandle): Promise<boolean> => {
    // OMP treats a second Ctrl+C within 500 ms as exit. Keep recovery clears
    // outside that window even when the backend already injected the first one
    // while recovering an ambiguous ZMX frame.
    const mostRecentCancelAt = Math.max(
      lastClearAttemptAt,
      pty.lastInjectedCancelAt ?? 0,
    );
    const waitMs = TERMINAL_CANCEL_COOLDOWN_MS - (Date.now() - mostRecentCancelAt);
    if (waitMs > 0) await delay(waitMs);
    lastClearAttemptAt = Date.now();
    try {
      if (pty.sendSpecialKeys) return pty.sendSpecialKeys('C-c') !== false;
      pty.write('\x03');
      return true;
    } catch {
      return false;
    }
  };

  return {
    id: 'oh-my-pi',
    bridgeSpec: ompBridgeSpec,
    authPaths: ['~/.omp/agent'],
    resolvedBin: bin,
    // Precise per-spawn grant for the selected + verified extension dir (same
    // rationale as the pi adapter: no broad static <sd>/pi-skills symlink exposure).
    sandboxReadonlyPaths: () => {
      const ext = resolveExtensionPath();
      return ext ? [dirname(ext)] : [];
    },
    // Survives no-transport dropAuthority and the Darwin HOME seal via the final carve.
    sandboxVerifiedReadonlyPaths: () => {
      const ext = resolveExtensionPath();
      return ext ? [dirname(ext)] : [];
    },
    async detectModels(options) {
      return detectModelsViaExec(
        bin,
        ['models', '--json'],
        parseOmpModelsJson,
        options?.env ?? process.env,
        OMP_MODEL_CATALOG_TIMEOUT_MS,
      );
    },

    // oh-my-pi has no --session-id. Keep each Botmux session in its own OMP
    // directory and resume only an exact transcript from that directory.
    // Do NOT pass Lark prompts
    // as positional launch args: OMP deposits those in the TUI composer but
    // does not auto-submit them. Route prompts through writeInput, where botmux
    // controls the final submit key.
    buildArgs({
      sessionId,
      resume,
      model,
      workingDir,
      disableCliBypass,
      locale,
      botName,
      botOpenId,
      larkAppId,
      replyDelivery,
      triggerUserAuth,
      larkToolAppId,
      noTransport,
      attentionSendSupported,
      solo,
      skillPluginDir,
      skillSystemPrompt,
      env,
      promptInjection,
    }) {
      const sessionDir = ompSessionDir(sessionId);
      const args = ['--no-title'];
      if (resume) {
        const transcript = ompTranscriptPath(sessionId);
        if (transcript) args.push('--resume', transcript);
      }
      args.push('--session-dir', sessionDir);
      if (!disableCliBypass) {
        args.push('--approval-mode', 'yolo');
      }
      if (model?.trim()) args.push('--model', model.trim());
      if (workingDir) args.push('--cwd', workingDir);
      if (promptInjection !== 'none') {
        // Shared with the Feishu fleet; not offered in a native gateway's core.
        if (builtinSkillsOffered()) args.push('--plugin-dir', builtinPluginDirForSession(OMP_PLUGIN_DIR));
        if (skillPluginDir) args.push('--plugin-dir', skillPluginDir);
      }
      const effectiveReplyDelivery = process.env[GOAL_ENV.V3_MARKER] === '1' ? 'send' : replyDelivery;
      const botmuxBasePrompt = promptInjection === 'none' ? '' : buildBotmuxSystemPromptText({
        locale,
        botName,
        botOpenId,
        larkAppId,
        noTransport,
        attentionSendSupported,
        triggerUserAuth,
        larkToolAppId,
        replyDelivery: effectiveReplyDelivery,
        solo,
        // A native gateway's core gives this CLI no built-in plugin dir, which
        // is where it found the ask skill; it gets the ask hint here instead.
        builtinSkillBlock: builtinSkillsOffered() ? undefined : nativeGatewayAskHintBlock(locale),
        cliId: 'oh-my-pi',
      });
      const botmuxAppendPrompt = promptInjection === 'none'
        ? ''
        : [botmuxBasePrompt, skillSystemPrompt].filter(Boolean).join('\n\n');

      // Inject the Botmux routing prompt into the process environment so that
      // the extension can append it during `before_agent_start`.
      // We deliberately do NOT pass `--append-system-prompt` via argv: OMP's CLI
      // disables native automatic discovery of project/user/foreign APPEND_SYSTEM.md
      // whenever `--append-system-prompt` is present on argv, and ahead-of-time argv
      // cannot predict complex profile/project/overlay Settings precedence. Appending
      // via the extension after native discovery completes preserves 100% faithful
      // native Settings resolution while cleanly injecting Botmux rules.
      const turnBoundaryExt = resolveExtensionPath();
      if (!turnBoundaryExt) {
        throw new Error(
          'Failed to resolve or materialize Pi turn-boundary extension for OMP; ' +
          'refusing to start without extension to avoid suppressing native APPEND_SYSTEM.md discovery',
        );
      }
      args.push('--extension', turnBoundaryExt);

      if (env && promptInjection === 'none') clearBotmuxPromptEnv(env);
      else if (env && botmuxAppendPrompt) {
        env.BOTMUX_APPEND_SYSTEM_PROMPT = botmuxAppendPrompt;
      }
      return args;
    },

    injectsSessionContext: true,
    pluginDir: OMP_PLUGIN_DIR,
    skillDelivery: { nativeKind: 'claude-plugin', supportsScopedSession: true, supportsExclusive: false, supportsHistoricalCatalogSystemPrompt: true },

    // OMP positional prompts are not an auto-submit channel; stdin injection is
    // the reliable path.
    passesInitialPromptViaArgs: false,

    buildResumeCommand({ sessionId }) {
      const transcript = ompTranscriptPath(sessionId);
      if (!transcript) return null;
      return `omp --resume ${shellQuote(transcript)} --session-dir ${shellQuote(ompSessionDir(sessionId))}`;
    },

    checkResumeTargetExists({ sessionId }) {
      return ompTranscriptPath(sessionId) !== null;
    },

    async writeInput(pty: PtyHandle, content: string) {
      const normalized = normalizeOmpInput(content);
      if (!normalized) {
        return {
          submitted: false,
          failureReason: 'OMP 输入清理控制字符后为空，未发送空消息。',
        };
      }

      // A previous best-effort clear may itself have been dropped. Never append
      // a new message to that unknown buffer: clear it successfully first.
      if (composerDirty) {
        if (!(await clearComposer(pty))) {
          return {
            submitted: false,
            failureReason: 'OMP 输入框可能残留未完整消息，自动清理失败；请在终端按 Ctrl+C 清空后重试。',
          };
        }
        composerDirty = false;
      }

      // OMP collapses a single large bracketed paste into `[Paste #N]`, whose
      // immediately-following programmatic Enter can be ignored. Preserve paste
      // sanitization (so tabs/newlines/control bytes are text, not key events),
      // but split below both placeholder thresholds before the final real Enter.
      const pasted = await pasteTextInSafeChunks(pty, normalized);
      if (!pasted) {
        composerDirty = !(await clearComposer(pty));
        return { submitted: false };
      }
      if (!submitEnter(pty)) {
        composerDirty = !(await clearComposer(pty));
        return { submitted: false };
      }
      composerDirty = false;
      return { submitted: true };
    },

    completionPattern: undefined,
    readyPattern: undefined,
    busyPattern: OMP_BUSY_PATTERN,
    idleToBusyPattern: OMP_ACTIVE_FOOTER_PATTERN,
    // omp >= 18.10 emits OSC 7501 (state=working/blocked/done/idle/error)
    // unprompted on a TTY. Without reports (older omp, or
    // `terminal.programStatus` off, which sends state=clear) the detector
    // stays on the screen patterns above.
    // omp never sends the `ESC]7501;?` probe, so there is no handshake for
    // tmux's own DA1 answer to win: tmux pipe-pane carries the reports as-is
    // and the in-pane probe relay (worker, claude-code only) is not needed.
    supportsProgramStatus: true,
    // omp reports `state=idle` from InteractiveMode.init() before its
    // session_start hooks run; a first prompt pasted then is dropped. Startup
    // readiness stays on screen quiescence; reports after the first idle (or
    // any working/blocked report) are authoritative.
    programStatusStartupIdleUntrusted: true,
    supportsTypeAhead: true,
    systemHints: [],
    altScreen: true,
    skillsDir: '~/.omp/agent/skills',
  };
}

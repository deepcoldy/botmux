import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { CLI_MODEL_CHOICES } from './model-choices.js';
import { resolveCommand } from './registry.js';
import { BOTMUX_SHELL_HINTS } from './shared-hints.js';
import type { CliAdapter, PtyHandle, StructuredBridgeSpec } from './types.js';

import { busyProbeRegion } from '../../utils/busy-probe.js';
import { stripAnsiScreenText } from '../../utils/idle-detector.js';
import { delay } from '../../utils/timing.js';
import { normaliseTranscriptFingerprintCandidates } from '../../services/claude-transcript.js';
import { drainCursorTranscript, findCursorTranscriptByChatId, findCursorTranscriptByPid } from '../../services/cursor-transcript.js';
import { readCursorInputMarker, type CodexBridgeEvent } from '../../services/codex-transcript.js';
import { builtinPluginDirForSession } from '../../skills/workflow-node-plugin-dir.js';
import { builtinSkillsOffered } from '../../skills/injection-mode.js';

/** PTYs that have already received a writeInput. A first write that may land
 *  while cursor-agent's TUI is still doing its startup render needs a longer
 *  settle + throttle than later writes. Tracked by identity so the warmup state
 *  is shared across adapter instances. Mirrors claude-code's first-write guard. */
const cursorFirstWriteSeen = new WeakSet<PtyHandle>();

/** Does the backend's own screen show Cursor's composer (idle, or busy with an
 *  argv-baked opening turn) right now, i.e. is the startup render over? The
 *  worker normally flushes the opening input only after this readyPattern,
 *  but its first-prompt hard timeout writes regardless; only such an
 *  unconfirmed first write still needs the startup settle. Backends without
 *  a screen capture (raw PTY) count as unconfirmed. */
async function cursorComposerOnScreen(pty: PtyHandle): Promise<boolean> {
  let screen: string | undefined;
  try {
    screen = pty.captureViewportAsync ? await pty.captureViewportAsync() : pty.captureCurrentScreen?.();
  } catch {
    return false;
  }
  return !!screen && CURSOR_READY_COMPOSER.test(busyProbeRegion(screen, 'cursor'));
}

/** UTF-8 budget for an opening prompt baked into cursor-agent's launch argv.
 *  The shared `TMUX_INITIAL_PROMPT_ARG_BUDGET` (8 KB) was sized for the
 *  old inline tmux command; botmux's Lark envelope alone (routing, skill
 *  catalog, sender/attachments blocks; mostly CJK at 3 bytes a character)
 *  already puts ordinary opening prompts at 10–19 KB, so under it every one
 *  of them was typed. Every launch layer — the private pane-launch file,
 *  `/usr/bin/env`, the session-scope `sh` and `systemd-run --scope` (which
 *  also copies the command line into the scope's description), bwrap, the
 *  cursor-agent shell wrappers — hands the prompt on as its own argv element,
 *  so the binding limit is Linux's MAX_ARG_STRLEN: through that chain a
 *  131071-byte argument still arrives intact and 131072 fails to exec.
 *  64 KiB keeps half of it in reserve. */
export const CURSOR_INITIAL_PROMPT_ARG_BUDGET = 64 * 1024;

/** botmux ships its built-in skills as a plugin here and injects it per-session via
 *  `--plugin-dir` (see buildArgs). Kept out of the global `~/.cursor/skills` so a
 *  user's standalone `cursor-agent` does not see (and mis-fire) them. Single source
 *  of truth for both the adapter's `pluginDir` field and the spawn-time flag. */
export const CURSOR_PLUGIN_DIR = join(homedir(), '.botmux', 'cursor-plugin');

export function createCursorInputMarker(): string {
  return `<botmux_routing>botmux_input_id: ${randomBytes(16).toString('hex')}</botmux_routing>`;
}

export function appendCursorInputMarker(content: string, marker: string): string {
  return `${content}\n\n${marker}`;
}

/** A fresh Cursor process gets its own opening-input nonce. Unlike the stable
 * botmux session id, this marker proves which physical spawn wrote the first
 * user record. Precise resume, persistent reattach, adopt and zero-injection
 * launches must not mint one: none has a new botmux-owned opening envelope. */
export function createCursorOpeningPromptMarker(opts: {
  cliId: string;
  prompt?: string;
  promptInjection?: string;
  adoptMode?: boolean;
  resume?: boolean;
  reattach?: boolean;
}): string | undefined {
  if (opts.cliId !== 'cursor' || !opts.prompt || opts.promptInjection === 'none'
    || opts.adoptMode || opts.resume || opts.reattach) return undefined;
  return createCursorInputMarker();
}

/** Mark both physical opening-prompt transports with the same spawn nonce.
 * logicalContent deliberately stays untouched for turn attribution. */
export function applyCursorOpeningPromptMarker(
  delivery: { argvPrompt?: string; queuedContent?: string; logicalContent?: string },
  marker: string | undefined,
): { argvPrompt?: string; queuedContent?: string; logicalContent?: string } {
  if (!marker) return delivery;
  return {
    ...delivery,
    ...(delivery.argvPrompt ? { argvPrompt: appendCursorInputMarker(delivery.argvPrompt, marker) } : {}),
    ...(delivery.queuedContent ? { queuedContent: appendCursorInputMarker(delivery.queuedContent, marker) } : {}),
  };
}

/** The queued opening prompt already carries its spawn nonce. Reuse that exact
 * marker for the first managed write instead of appending a second input id;
 * ordinary follow-ups (and marker-shaped user text) still get a fresh id. */
export function prepareCursorManagedWrite(opts: {
  content: string;
  eligible: boolean;
  currentSpawnMarker?: string;
}): { content: string; marker?: string } {
  if (!opts.eligible) return { content: opts.content };
  if (opts.currentSpawnMarker && readCursorInputMarker(opts.content) === opts.currentSpawnMarker) {
    return { content: opts.content, marker: opts.currentSpawnMarker };
  }
  const marker = createCursorInputMarker();
  return { content: appendCursorInputMarker(opts.content, marker), marker };
}

/** Physical argv text is needed for whole-input proof on every backend. Only
 * raw PTY attaches marker identity to drained events; tmux keeps its literal-
 * marker behavior and uses the unchanged text-fingerprint matching path. */
export function cursorOpeningBridgeMarkInput(opts: {
  logicalPrompt: string;
  physicalPrompt: string;
  spawnMarker?: string;
  backendType?: string;
}): { submittedMessage?: string; cursorInputMarker?: string } {
  if (!opts.spawnMarker || opts.physicalPrompt === opts.logicalPrompt) return {};
  return {
    submittedMessage: opts.physicalPrompt,
    ...(opts.backendType === 'hc' ? { cursorInputMarker: opts.spawnMarker } : {}),
  };
}

type CursorDrainState = Pick<CodexBridgeEvent, 'softNewlineInput' | 'cursorInputMarker'> & { turnOpen?: boolean };

/** Cursor agent-transcripts JSONL. Always-on structured fallback (adopt,
 *  ordinary spawns and zero-prompt spawns share the same send-marker-gated
 *  harvest — except under the scratch COW sandbox, where the host cannot read
 *  the overlay mirror). The transcript carries no per-event timestamps, so
 *  adopt baselines history by byte offset instead of the timestamp-cutoff
 *  split-live. */
export const cursorBridgeSpec: StructuredBridgeSpec = {
  drain(path, offset, ctx) {
    // Adopt mode changes the sentinel contract: the adopted CLI is
    // botmux-unaware and a leading BOTMUX_NOTHING_TO_SEND is content, so the
    // reader must not apply the sentinel-prefix leak strip (rule 1).
    const result = drainCursorTranscript(path, offset, { adoptMode: ctx.adoptMode === true, identity: ctx.cursorTranscriptIdentity });
    const prior = ctx.state as CursorDrainState | undefined;
    // An error footer is re-read on every poll until the next turn truncates
    // it. It fails a turn only after a user line read since attach, and only
    // while the queue still holds that turn open (it retires turns no record
    // ends) or the line arrived in this same read, ahead of its mark.
    let turnOpen = prior?.turnOpen === true;
    let userInRead = false;
    const events = result.events.filter(event => {
      if (event.kind === 'user') turnOpen = userInRead = true;
      if (event.kind !== 'assistant_final') return true;
      const ownsFailure = turnOpen && (userInRead || (ctx.openTurns ?? 0) > 0);
      turnOpen = userInRead = false;
      return event.terminalStatus !== 'failed' || ownsFailure;
    });
    if (ctx.backendType !== 'hc' || ctx.adoptMode) return { ...result, events, state: { turnOpen } };
    let { softNewlineInput, cursorInputMarker } = prior ?? {};
    if (!ctx.cursorInputMarkers) cursorInputMarker = undefined;
    for (const event of events) {
      if (event.kind === 'user') {
        const marker = ctx.cursorInputMarkers ? readCursorInputMarker(event.text) : undefined;
        const userOffset = Number(event.uuid.slice(path.length + 1));
        cursorInputMarker = marker === undefined ? undefined : { value: marker, userUuid: event.uuid, jsonlPath: path, userOffset };
        const [, candidate] = cursorInputMarker ? [] : normaliseTranscriptFingerprintCandidates(event.text);
        softNewlineInput = candidate === undefined ? undefined : { candidate };
        if (cursorInputMarker) event.cursorInputMarker = cursorInputMarker;
        if (softNewlineInput) event.softNewlineInput = softNewlineInput;
      } else if (event.kind === 'assistant_final') {
        if (cursorInputMarker) event.cursorInputMarker = cursorInputMarker;
        if (softNewlineInput) event.softNewlineInput = softNewlineInput;
        softNewlineInput = undefined;
        // Agent Local can emit multiple text-only rows after the same user
        // record. Keep their route even if the first row was unclaimed.
      }
    }
    return { ...result, events, state: { softNewlineInput, cursorInputMarker, turnOpen } };
  },
  stateCommit: 'ingest',
  locate: {
    bySessionId: sessionId => findCursorTranscriptByChatId(sessionId),
    byPid: pid => findCursorTranscriptByPid(pid)?.path,
  },
  spawn: { sessionId: 'cli', baseline: 'resume-aware' },
  adopt: { attach: 'baseline-skip-tail' },
};

const CURSOR_PLACEHOLDER = /(?:Plan, search, build anything|Add a follow-up(?: — \/plan to review and build)?)/;
const CURSOR_ARROW_PLACEHOLDER = new RegExp(`→\\s+${CURSOR_PLACEHOLDER.source}`);
const CURSOR_LOCAL_PLACEHOLDER_ROW = `^[ \\t]*>[ \\t]+${CURSOR_PLACEHOLDER.source}`;
const CURSOR_LOCAL_STOP_HINT = String.raw`[ \t]{2,}ctrl\+c to stop`;
// Preserve the regular Cursor Agent's stream matcher. Agent Local uses `>`,
// which also appears in quoted output, so require its full composer row.
const CURSOR_READY_COMPOSER = new RegExp(
  `${CURSOR_ARROW_PLACEHOLDER.source}|${CURSOR_LOCAL_PLACEHOLDER_ROW}(?:${CURSOR_LOCAL_STOP_HINT})?[ \\t]*\\r?$`,
  'm',
);
const CURSOR_LOCAL_EMPTY_COMPOSER = new RegExp(`${CURSOR_LOCAL_PLACEHOLDER_ROW}[ \\t]*$`);

/** Active-turn composer row: Cursor renders `rightPlaceholder: "ctrl+c to stop"`
 *  on the same row as the composer prompt while a turn runs, and clears it
 *  when the turn ends. Agent Local shows the hint only in an empty composer.
 *  Require its placeholder and the padding before the hint on the same row.
 *  A later composer row takes precedence over a busy row printed in output. */
export const CURSOR_BUSY_COMPOSER = new RegExp(
  String.raw`^\s*→\s+.*\bctrl\+c to stop\s*$|${CURSOR_LOCAL_PLACEHOLDER_ROW}${CURSOR_LOCAL_STOP_HINT}[ \t]*\r?$(?![\s\S]*^[ \t]*[→>](?:[ \t]|$))`,
  'im',
);

/** Cursor's `follow-ups` queue box (`┌─ follow-ups ────┐`), drawn directly
 *  above the composer while one or more submitted follow-ups remain queued. */
export const CURSOR_FOLLOW_UPS_PANEL = /^\s*┌─ follow-ups ─+┐\s*$/m;

/** Cursor is visibly still holding input it already accepted: a turn is
 *  running (`ctrl+c to stop` on the composer row) or its `follow-ups` queue
 *  panel is drawn. Cursor appends a queued follow-up's `user` record to
 *  `transcript.jsonl` only after the predecessor turn ends AND the dequeued
 *  turn's first model step flushes, so unstarted queue heads keep their
 *  pre-start lease while either signal is visible. */
export function cursorScreenHoldsSubmittedInput(screen: string): boolean {
  const region = busyProbeRegion(screen, 'cursor');
  return CURSOR_BUSY_COMPOSER.test(region) || CURSOR_FOLLOW_UPS_PANEL.test(region);
}

function cursorComposerRow(screen: string): string | undefined {
  const lines = screen.split(/\r?\n/);
  let localRow: string | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    // A later Local row can be the real composer. If the glyphs disagree,
    // preserve evidence of a draft rather than declaring the input empty.
    if (/^\s*→(?:\s|$)/.test(line)) {
      return CURSOR_ARROW_PLACEHOLDER.test(line) ? localRow ?? line : line;
    }
    if (localRow === undefined && /^[ \t]*>(?:[ \t]|$)/.test(line)) localRow = line;
  }
  return localRow;
}

/** Cursor holds no pending input at all: no turn is running, no `follow-ups`
 *  panel is drawn, and the bottom composer row shows its empty placeholder. */
export function cursorScreenShowsNoPendingInput(screen: string): boolean {
  const region = busyProbeRegion(screen, 'cursor');
  if (CURSOR_BUSY_COMPOSER.test(region) || CURSOR_FOLLOW_UPS_PANEL.test(region)) return false;
  const composer = cursorComposerRow(region);
  if (composer === undefined) return false;
  return composer.trimStart().startsWith('>')
    ? CURSOR_LOCAL_EMPTY_COMPOSER.test(composer)
    : CURSOR_ARROW_PLACEHOLDER.test(composer);
}

/** True when a stopped Cursor turn left a queued follow-up parked: the turn has
 *  ended, the follow-ups panel offers `enter steer`, and the composer is empty,
 *  so exactly one Enter submits that item as the next turn. Cursor flushes the
 *  queue only when a turn ends naturally; after Ctrl-C the item stays parked. */
export function cursorStopLeftParkedFollowUp(screen: string): boolean {
  const text = stripAnsiScreenText(screen);
  if (!/\benter steer\b/.test(text) || /ctrl\+c to stop/i.test(text)) return false;
  const composer = cursorComposerRow(text);
  if (composer?.trimStart().startsWith('>')) {
    return CURSOR_FOLLOW_UPS_PANEL.test(text) && CURSOR_LOCAL_EMPTY_COMPOSER.test(composer);
  }
  return composer !== undefined && CURSOR_ARROW_PLACEHOLDER.test(composer);
}

export function createCursorAdapter(pathOverride?: string): CliAdapter {
  // resolvedBin is lazy: setup constructs adapters only to read static
  // modelChoices and must not shell out (see resolveCommand); the binary path
  // is a spawn-time concern.
  const rawBin = pathOverride ?? 'cursor-agent';
  let cachedBin: string | undefined;
  return {
    id: 'cursor',
    bridgeSpec: cursorBridgeSpec,
    // Whole ~/.cursor (chats store.db + projects agent-transcripts + skills):
    // a directory-level readWrite bind under the sandbox, so the host daemon
    // reads the same transcript the CLI writes (zero-prompt final harvest) and
    // store.db keeps working fcntl locks. The worker pre-creates the dir at
    // spawn (bwrap cannot bind a missing source) — see pre-create block.
    authPaths: ['~/.cursor'],
    get resolvedBin(): string { return (cachedBin ??= resolveCommand(rawBin)); },

    buildArgs({ resume, resumeSessionId, initialPrompt, model, disableCliBypass, skillPluginDir, promptInjection }) {
      // --trust pre-answers the "Workspace Trust Required" startup dialog.
      // Without it, the first spawn in a never-trusted directory (= every
      // fresh-worktree topic) blocks on that dialog; the dialog sits silent,
      // so quiescence-based idle fires and the worker types the first prompt
      // INTO it — the first literal `a` in the text answers [a] Trust (a `q`
      // would quit the CLI outright) and everything typed before the composer
      // renders scatters into scrollback, truncating the prompt head.
      // Deliberately NOT gated by disableCliBypass: this is a startup gate no
      // headless spawn can answer, orthogonal to --force's approval bypass
      // (--force alone does not suppress the dialog — verified empirically).
      const base = ['--trust'];
      // --force skips approvals so the model can act inside the topic without
      // every shell/edit bouncing back to Lark for confirmation — same posture
      // as codex's --dangerously-bypass-approvals-and-sandbox and claude-code's
      // --dangerously-skip-permissions.
      if (!disableCliBypass) base.push('--force');
      if (model && model.trim()) {
        base.push('--model', model.trim());
      }
      if (promptInjection !== 'none') {
        // Shared with the Feishu fleet; not offered in a native gateway's core.
        if (builtinSkillsOffered()) base.push('--plugin-dir', builtinPluginDirForSession(CURSOR_PLUGIN_DIR));
        if (skillPluginDir) base.push('--plugin-dir', skillPluginDir);
      }
      if (!resume) {
        if (initialPrompt) base.push(initialPrompt);
        return base;
      }
      if (resumeSessionId) {
        base.push('--resume', resumeSessionId);
        if (initialPrompt) base.push(initialPrompt);
        return base;
      }
      // No persisted chat id: start FRESH, never `--continue`. Cursor's
      // `--continue` (= `--resume=-1`) resumes the globally most recent chat,
      // which is shared across every botmux session of this bot (same Cursor
      // config home). A worker restart whose cliSessionId was never captured
      // would then silently load a SIBLING session's conversation — e.g. a
      // topic group's context leaking into a private chat. Losing this
      // session's context is the lesser evil; matches reasonix/antigravity,
      // which reject `--continue` for the same "most recent is racy" reason.
      if (initialPrompt) base.push(initialPrompt);
      return base;
    },

    // Cursor accepts a positional prompt and does not hand it to the TUI until
    // authentication and startup have completed. Keep opening turns on that
    // path: writing them to the PTY after the worker's bounded startup
    // timeout can otherwise feed the prompt into a still-active browser-login
    // flow, and typing a ~100-line prompt line by line takes 15–30 s before
    // Cursor even opens the chat. Over-budget prompts defer to the post-start
    // queue, which waits for readyPattern (composer mounted) before typing.
    passesInitialPromptViaArgs: true,
    maxInitialPromptArgBytes: CURSOR_INITIAL_PROMPT_ARG_BUDGET,

    buildSessionRenameCommand: (title) => `/rename ${title}`,

    buildResumeCommand({ cliSessionId }) {
      // Cursor's chat id is opaque and not derivable from botmux's sessionId;
      // without one we can't print a precise one-liner, so let the closed-session
      // card fall back to its generic note.
      if (!cliSessionId) return null;
      return `cursor-agent --resume ${cliSessionId}`;
    },

    // buildArgs can only resume a precise id (no --continue fallback — it
    // would resume the globally most recent chat, a sibling-context leak).
    // Tells the worker to demote resume-without-id to a fresh launch + notify.
    resumeRequiresCliSessionId: true,

    async writeInput(pty: PtyHandle, content: string) {
      // Emit line-by-line instead of writing the whole message at once.
      // cursor-agent's paste detector folds a multi-line chunk that arrives in
      // one burst into a `[Pasted text +N lines]` placeholder the model can't
      // read; typing each line with a throttle between keeps it under that
      // threshold so the text lands verbatim. Covers both backends — tmux
      // (send-keys) and raw PTY (write only). Never use bracketed-paste markers
      // (\x1b[200~ … \x1b[201~): they trigger the fold.
      //
      // Soft-newline differs per backend because the detector counts LF (0x0a)
      // bytes arriving densely:
      //   - tmux: Ctrl+J, cursor's native soft-newline — renders cleanly and
      //     send-keys spaces the bytes out enough to never fold.
      //   - raw PTY: a fast write('\n') folds, so send `\` + CR. No LF byte
      //     hits the stream. Some Cursor versions retain the backslash in
      //     the submitted text; the transcript bridge handles that residue.
      // Submit is always a bare Enter (\r). No on-disk submit verification —
      // cursor's transcript path isn't documented, so the worker relies on
      // idle detection + the bridge fallback timer.
      const useKeys = !!(pty.sendText && pty.sendSpecialKeys);
      const emitText = (s: string) => (useKeys ? pty.sendText!(s) : pty.write(s));
      const emitSoftNewline = () => {
        if (useKeys) {
          pty.sendSpecialKeys!('C-j');
        } else {
          pty.write('\\');
          pty.write('\r');
        }
      };
      const emitEnter = () => (useKeys ? pty.sendSpecialKeys!('Enter') : pty.write('\r'));

      // Typing pace is 30 ms a line once Cursor's composer is up: 80 ms on a
      // ~100-line opening prompt cost 13–17 s of pure waiting. A first write
      // whose composer is not confirmed on screen keeps the startup settle and
      // the slower pace.
      let warmup = false;
      if (!cursorFirstWriteSeen.has(pty)) {
        cursorFirstWriteSeen.add(pty);
        warmup = !(await cursorComposerOnScreen(pty));
        if (warmup) await delay(200);
      }
      const throttleMs = warmup ? 80 : 30;
      const tick = () => delay(throttleMs);

      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].length > 0) {
          emitText(lines[i]);
          await tick();
        }
        if (i < lines.length - 1) {
          emitSoftNewline();
          await tick();
        }
      }
      await delay(200);
      emitEnter();
      // Exactly ONE Enter. Idle composer → submits. Busy turn → Cursor parks
      // the text in its "follow-ups" panel as a QUEUED item, which it submits
      // by itself as the next turn the moment the current turn ends (verified
      // on cursor-agent 2026.09.18; the TUI's `chat.queued` processing does
      // exactly that). That is the same serial queue semantics the worker
      // already relies on for Claude Code type-ahead.
      //
      // Do NOT press Enter a second time (#996 did, #1504 is the fallout):
      //   - on a queued item, Enter means "steer" — inject into the ACTIVE
      //     turn. If a shell tool is running, Cursor detaches it into a
      //     background task; when that task later completes Cursor injects a
      //     synthetic user turn ("Briefly inform the user about the task
      //     result…") with no Lark message behind it, and the model dutifully
      //     `botmux send`s again → the "auto-continue after final" symptom.
      //   - the second Enter races the follow-ups panel re-render (long
      //     multi-line prompts, loaded hosts). When it is lost the item sits
      //     at "enter steer" and the worker believes it was delivered.
      // A single Enter has no half-state: either it submitted, or the item is
      // queued and Cursor flushes it at the turn boundary.
    },

    completionPattern: undefined,
    busyPattern: CURSOR_BUSY_COMPOSER,
    idleToBusyPattern: CURSOR_BUSY_COMPOSER,
    screenHoldsSubmittedInput: cursorScreenHoldsSubmittedInput,
    screenShowsNoPendingInput: cursorScreenShowsNoPendingInput,
    // The mounted composer's placeholder, matched to prove the real input box
    // exists (unlike the browser-login and startup screens). Once it has
    // appeared at least once the worker may safely type-ahead subsequent Lark
    // messages.
    //
    // BOTH placeholder states must match. Cursor Agent 2026.08.11 picks the
    // placeholder as `sessionEmpty ? "Plan, search, build anything" : "Add a
    // follow-up"` and never switches back once the chat has any history. The
    // worker resets the IdleDetector (clearing readySeen) before every write,
    // and the IdleDetector suppresses quiescence-idle until readyPattern is seen
    // again — so a first-turn-only pattern would match on turn 1 but never on
    // turn 2+, leaving the CLI stuck reporting "working" forever (quiescence
    // permanently suppressed, no idle edge). Matching the post-turn placeholder
    // too keeps every turn's idle edge alive. Neither placeholder appears on the
    // login/startup screens, so the boot-time guard is unchanged.
    readyPattern: CURSOR_READY_COMPOSER,
    deferFirstPromptTimeoutUntilReady: true,
    supportsTypeAhead: true,
    pluginDir: CURSOR_PLUGIN_DIR,
    skillDelivery: { nativeKind: 'claude-plugin', supportsScopedSession: true, supportsExclusive: false },
    skillsDir: '~/.cursor/skills',
    systemHints: BOTMUX_SHELL_HINTS,
    altScreen: true,
    modelChoices: CLI_MODEL_CHOICES['cursor'],
  };
}

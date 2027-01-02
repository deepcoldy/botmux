/**
 * Pi turn-boundary extension.
 *
 * ## Why this exists
 *
 * Pi is an agent-loop CLI: its `stopReason` describes ONE model request, not
 * the user turn. When a provider request fails transiently, Pi persists an
 * assistant record with `stopReason:"error"` and then RETRIES inside the same
 * turn — `agent-session.ts` even strips that record from the LLM context while
 * deliberately keeping it in the session file ("Remove error message from agent
 * state (keep in session for history)"). So a mid-turn `error` record is a
 * historical breadcrumb, not a verdict.
 *
 * Reading those records as turn terminals made Botmux post a "model gateway
 * failure" card — and @mention a human — for turns that went on to succeed.
 * Measured over 231 real local sessions: 229 of 339 `error` records (67.6%)
 * were followed by the SAME turn continuing.
 *
 * Neither the error text nor the record shape separates the two cases (the
 * identical "EOF wait read" string appears 34x continuing and 1x ending; the
 * field sets are byte-identical). Only Pi itself knows, and it already says so:
 * `agent_settled` fires exactly once, after the whole retry / compaction /
 * queued-continuation loop drains.
 *
 * ## What it writes
 *
 * On `agent_settled` we append ONE `custom` entry to Pi's own session JSONL —
 * the very file the Botmux bridge already tails:
 *
 *   {"type":"custom","customType":"botmux-turn-settled","data":{"lastStopReason":"error"}}
 *
 * In-band placement is the point: the entry is ordered AFTER the assistant
 * records of the turn it closes, so the reader never has to correlate two files
 * by timestamp or worry about cross-file write races. `lastStopReason` is the
 * stop reason of the last assistant message of the last agent run — `"error"`
 * means the turn really ended in failure, anything else means it recovered.
 *
 * Custom entries never enter LLM context (`sessionEntryToContextMessages`
 * returns [] for them), so this cannot perturb the model.
 *
 * ## Queued input
 *
 * Input submitted while Pi is busy is not written to the session until Pi
 * dequeues it (a steer after the current assistant turn, a follow-up after the
 * pending work), which can be minutes later. Pi fires `input` at submit time
 * with `streamingBehavior` set in exactly that case, so we append
 *
 *   {"type":"custom","customType":"botmux-input-queued","data":{"behavior":"steer"}}
 *
 * at once. It tells the bridge the turn is queued inside Pi, not lost.
 *
 * Loaded per-invocation via `--extension`, so it applies ONLY to Pi processes
 * Botmux spawns — a Pi the user starts by hand in a terminal is unaffected.
 */

export const PI_TURN_BOUNDARY_CUSTOM_TYPE = 'botmux-turn-settled';

/** Value written when the settled turn's last agent run ended in a provider
 *  error. The reader treats exactly this value as "report the failure". */
export const PI_TURN_BOUNDARY_STOP_REASON_ERROR = 'error';

/** Custom entry appended when Pi accepts an input while busy and queues it. */
export const PI_INPUT_QUEUED_CUSTOM_TYPE = 'botmux-input-queued';

/** Env carrying this spawn's submit-ready nonce (see pi-submit-ready.ts). */
export const PI_SUBMIT_READY_NONCE_ENV = 'BOTMUX_PI_SUBMIT_READY_NONCE';

/** `kind` of the transient OSC 7501 startup proof; never a turn-idle report. */
export const PI_SUBMIT_READY_KIND = 'botmux-submit-ready';

/** Env carrying the per-session path where Pi publishes its active session id/file
 *  on `session_start` (startup, /new, /resume, /fork, /clone, /import, /reload). */
export const PI_SESSION_STATE_FILE_ENV = 'BOTMUX_PI_SESSION_STATE_FILE';

let submitReadyEmitted = false;
let sessionStateSeq = 0;

/** Emit the native session_start proof once per process (see the .mjs twin). */
function emitSubmitReady(): void {
  if (submitReadyEmitted) return;
  const nonce = process.env[PI_SUBMIT_READY_NONCE_ENV];
  if (!nonce || !/^[A-Za-z0-9_.+-]{1,32}$/.test(nonce)) return;
  submitReadyEmitted = true;
  delete process.env[PI_SUBMIT_READY_NONCE_ENV];
  try {
    process.stdout.write(`\x1b]7501;state=idle:kind=${PI_SUBMIT_READY_KIND}:id=${nonce}\x07`);
  } catch { /* a closed stdout must not break native startup */ }
}

export interface PiInputQueuedEntryData {
  /** How Pi will deliver the queued input: after the current assistant turn
   *  (`steer`) or after all pending work (`followUp`). */
  behavior: 'steer' | 'followUp';
}

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';

function writeSessionState(
  event: { reason?: string; model?: { id?: string } } | undefined,
  ctx?: { model?: { id?: string }; sessionManager?: {
    getSessionId?: () => string | undefined;
    getSessionFile?: () => string | undefined;
  } },
): void {
  const stateFile = process.env[PI_SESSION_STATE_FILE_ENV];
  if (!stateFile) return;
  try {
    const manager = ctx?.sessionManager;
    const sessionFile = typeof manager?.getSessionFile === 'function' ? manager.getSessionFile() : undefined;
    let sessionId = typeof manager?.getSessionId === 'function' ? manager.getSessionId() : undefined;
    if ((!sessionId || typeof sessionId !== 'string') && typeof sessionFile === 'string') {
      const match = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(sessionFile);
      if (match) sessionId = match[1];
    }
    if (!sessionId || typeof sessionId !== 'string') return;
    const reason = typeof event?.reason === 'string' && event.reason ? event.reason : undefined;
    const selectedModel = ctx?.model ?? event?.model;
    const runtimeModel = typeof selectedModel?.id === 'string' && selectedModel.id.trim()
      && selectedModel.id.trim() !== '<synthetic>' ? selectedModel.id.trim() : undefined;
    // Captured before our declaration marker and before any later user turn:
    // an exact resumed-history boundary for a worker that attaches late.
    let sessionFileOffset: number | undefined;
    if (sessionFile) {
      try { sessionFileOffset = statSync(sessionFile).size; } catch { /* lazy new session */ }
    }
    const payload = JSON.stringify({
      sessionId,
      ...(typeof sessionFile === 'string' && sessionFile ? { sessionFile } : {}),
      ...(sessionFileOffset !== undefined ? { sessionFileOffset } : {}),
      ...(runtimeModel ? { runtimeModel } : {}),
      ...(reason ? { reason } : {}),
      updatedAtMs: Date.now(),
    });
    const tmp = `${stateFile}.${process.pid}.${++sessionStateSeq}.tmp`;
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    try {
      renameSync(tmp, stateFile);
    } catch {
      try { unlinkSync(tmp); } catch { /* ignore */ }
      writeFileSync(stateFile, payload, { encoding: 'utf8', mode: 0o600 });
    }
  } catch { /* never break Pi session lifecycle */ }
}

export interface PiTurnBoundaryEntryData {
  /** Stop reason of the final assistant message in the settled turn, or null
   *  when the run produced no assistant message at all. */
  lastStopReason: string | null;
  /** Opening user message entry id of the settled turn, when available from
   *  Pi's session manager. Preserved across mid-turn retries, steer, and
   *  follow-up continuations. */
  nativeTurnId?: string;
}

interface PiStructuredSystemPromptOptions {
  sections: Record<string, string>;
  forceSystemPrompt?: unknown;
  [key: string]: unknown;
}

interface PiBeforeAgentStartEvent {
  systemPrompt?: string | string[];
  systemPromptOptions?: unknown;
}

function hasStructuredSystemPromptSections(opts: unknown): opts is PiStructuredSystemPromptOptions {
  if (opts === null || typeof opts !== 'object' || Array.isArray(opts)) return false;
  const sections = (opts as { sections?: unknown }).sections;
  return sections !== null && typeof sections === 'object' && !Array.isArray(sections);
}

function appendPromptToForcedSystemPrompt(
  forced: unknown,
  prompt: string,
): unknown {
  if (typeof forced === 'string') {
    if (forced.includes(prompt)) return forced;
    return forced ? `${forced}\n\n${prompt}` : prompt;
  }
  if (Array.isArray(forced)) {
    if (forced.some(item => typeof item === 'string' && item.includes(prompt))) return forced;
    return [...forced, prompt];
  }
  return forced;
}

interface PiSessionEntryLike {
  type?: string;
  id?: unknown;
  customType?: unknown;
  message?: { role?: unknown };
}

interface PiSessionContextLike {
  model?: { id?: string };
  sessionManager?: {
    getSessionId?: () => string | undefined;
    getSessionFile?: () => string | undefined;
    getEntries?: () => readonly PiSessionEntryLike[];
    getBranch?: () => readonly PiSessionEntryLike[];
  };
}

interface PiTurnBoundaryExtensionApi {
  on(event: 'session_start', handler: (
    event: { reason?: string } | undefined,
    ctx?: PiSessionContextLike,
  ) => void): void;
  setThinkingLevel?(level: string): void;
  on(event: 'model_select', handler: (event: { source?: string; model?: { id?: string } }, ctx?: PiSessionContextLike) => void): void;
  on(event: 'session_tree', handler: (event: unknown, ctx?: PiSessionContextLike) => void): void;
  on(event: 'agent_end', handler: (event: unknown, ctx?: PiSessionContextLike) => void): void;
  on(event: 'agent_settled', handler: (event: unknown, ctx?: PiSessionContextLike) => void): void;
  on(event: 'before_agent_start', handler: (event: PiBeforeAgentStartEvent | undefined) => { systemPrompt?: string | string[] } | void | Promise<{ systemPrompt?: string | string[] } | void>): void;
  on(event: 'input', handler: (event: unknown) => void): void;
  on(event: 'tool_call', handler: (event: { toolName: string; input: unknown }, ctx?: PiSessionContextLike) => Promise<{ block: true; reason: string } | undefined>): void;
  appendEntry(customType: string, data?: unknown): void;
}

function readSessionEntries(ctx?: PiSessionContextLike): readonly PiSessionEntryLike[] | undefined {
  try {
    const manager = ctx?.sessionManager;
    const branch = typeof manager?.getBranch === 'function' ? manager.getBranch() : undefined;
    if (Array.isArray(branch)) return branch;
    const entries = typeof manager?.getEntries === 'function' ? manager.getEntries() : undefined;
    return Array.isArray(entries) ? entries : undefined;
  } catch {
    return undefined;
  }
}

function snapshotEntryBaseline(ctx?: PiSessionContextLike): { count: number; lastId?: string } {
  const entries = readSessionEntries(ctx);
  if (!entries) return { count: 0, lastId: undefined };
  const last = entries[entries.length - 1];
  const lastId = typeof last?.id === 'string' && last.id.trim() ? last.id.trim() : undefined;
  return { count: entries.length, lastId };
}

function findTurnOpeningUserEntryId(
  ctx: PiSessionContextLike | undefined,
  baseline: { count: number; lastId?: string },
): string | undefined {
  const entries = readSessionEntries(ctx);
  if (!entries || entries.length === 0) return undefined;
  let lastBoundaryIdx = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type === 'custom' && entry.customType === PI_TURN_BOUNDARY_CUSTOM_TYPE) {
      lastBoundaryIdx = i;
      break;
    }
  }
  let baselineStart = 0;
  if (baseline.lastId) {
    let foundBaseline = false;
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i]?.id === baseline.lastId) {
        baselineStart = i + 1;
        foundBaseline = true;
        break;
      }
    }
    if (!foundBaseline) return undefined;
  } else if (baseline.count > 0 && baseline.count <= entries.length) {
    baselineStart = baseline.count;
  } else if (baseline.count > entries.length) {
    return undefined;
  }
  const startIdx = lastBoundaryIdx >= 0 ? Math.max(lastBoundaryIdx + 1, baselineStart) : baselineStart;
  for (let i = startIdx; i < entries.length; i++) {
    const entry = entries[i];
    if (entry?.type !== 'message' || entry.message?.role !== 'user') continue;
    if (typeof entry.id === 'string' && entry.id.trim()) return entry.id.trim();
  }
  return undefined;
}

/** Last assistant message's stopReason within one agent run, or undefined when
 *  the run carried none. Exported for direct unit testing: the event payload
 *  shape (`messages[]`, newest last) is the part most likely to drift with Pi
 *  versions, and it must never throw inside a lifecycle handler. */
export function lastAssistantStopReason(event: unknown): string | undefined {
  const messages = (event as { messages?: unknown[] } | undefined)?.messages;
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as { role?: unknown; stopReason?: unknown } | undefined;
    if (!message || typeof message !== 'object' || message.role !== 'assistant') continue;
    return typeof message.stopReason === 'string' ? message.stopReason : undefined;
  }
  return undefined;
}

/** Resolves to a refusal, or to undefined when the call may run. */
function askGuestGuard(payload: unknown): Promise<{ block: true; reason: string } | undefined> {
  return new Promise((resolve) => {
    const refuse = (reason?: string) => resolve({ block: true, reason: reason || 'Botmux guest guard could not check this call, so it was not run.' });
    try {
      const { hook } = JSON.parse(process.env.BOTMUX_GUEST_GUARD!) as { hook: { cmd: string; args: string[] } };
      const child = spawn(hook.cmd, hook.args, { stdio: ['pipe', 'pipe', 'ignore'] });
      let output = '';
      child.stdout.on('data', (chunk) => { output += chunk; });
      child.on('error', () => refuse());
      child.on('close', (code) => {
        if (code !== 0) return refuse();
        if (!output.trim()) return resolve(undefined);
        try { refuse(JSON.parse(output).reason); } catch { refuse(); }
      });
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(payload));
    } catch { refuse(); }
  });
}

export default function registerBotmuxTurnBoundaryExtension(pi: PiTurnBoundaryExtensionApi): void {
  if (process.env.BOTMUX_GUEST_GUARD !== undefined) {
    pi.on('tool_call', (event, ctx) => askGuestGuard({
      tool_name: event.toolName, tool_input: event.input, cwd: process.cwd(), session_id: ctx?.sessionManager?.getSessionId?.(),
    }));
  }

  // Tracks the most recent agent run. Pi emits one `agent_end` per ATTEMPT
  // (retries included) and a single `agent_settled` once the turn is really
  // over, so the value standing at settle time is the outcome that decides
  // whether this turn failed. Reset after each settle so a later turn can
  // never inherit a previous turn's verdict.
  let lastStopReason: string | undefined;
  let turnOpeningUserEntryId: string | undefined;
  let entryBaseline: { count: number; lastId?: string } = { count: 0, lastId: undefined };

  // Announce presence before any turn can run. The reader uses the first
  // marker as proof that boundaries are coming, and until it sees one it must
  // fall back to weaker heuristics (releasing a held error on the next user
  // record). Without this announcement the session's FIRST turn has no such
  // proof, so a steer landing in that turn's retry backoff would be misread as
  // a new turn. `lastStopReason: null` carries no verdict — it only says
  // "the extension is live here".
  pi.on('session_start', (event, ctx) => {
    lastStopReason = undefined;
    turnOpeningUserEntryId = undefined;
    emitSubmitReady();
    writeSessionState(event, ctx);
    const fallbackThinking = process.env.BOTMUX_PI_RESUME_FALLBACK_THINKING;
    delete process.env.BOTMUX_PI_RESUME_FALLBACK_THINKING;
    if (fallbackThinking && (event?.reason === undefined || event.reason === 'startup')) {
      try {
        const manager = ctx?.sessionManager;
        const sessionFile = manager?.getSessionFile?.();
        // Pi defers the first write until there is a conversation. An already
        // loaded conversation still owns its thinking if its file moved during startup.
        if (sessionFile && statSync(sessionFile, { throwIfNoEntry: false }) === undefined) {
          const loadedEntries = manager?.getEntries?.();
          if (loadedEntries && !loadedEntries.some(entry => entry.type === 'message')) {
            pi.setThinkingLevel?.(fallbackThinking);
          }
        }
      } catch { /* Preserve native startup if the transcript or extension API is unavailable. */ }
    }
    try {
      const data: PiTurnBoundaryEntryData = { lastStopReason: null };
      pi.appendEntry(PI_TURN_BOUNDARY_CUSTOM_TYPE, data);
    } catch { /* see the agent_settled handler */ }
    entryBaseline = snapshotEntryBaseline(ctx);
  });

  try {
    pi.on('model_select', (event, ctx) => {
      writeSessionState({ ...event, reason: event?.source === 'restore' ? 'model-restore' : 'model-select' }, ctx);
    });
  } catch { /* Older Pi without model_select keeps session_start behavior. */ }
  try {
    pi.on('session_tree', (event, ctx) => {
      writeSessionState({ ...(event && typeof event === 'object' ? event : {}), reason: 'tree' }, ctx);
    });
  } catch { /* Older Pi without session_tree keeps session_start behavior. */ }

  pi.on('agent_end', (event, ctx) => {
    const stopReason = lastAssistantStopReason(event);
    // An agent run with no assistant message leaves the previous attempt's
    // reason standing: that is the retry shape (attempt N errored, attempt N+1
    // produced nothing yet), and forgetting it would lose the failure.
    if (stopReason !== undefined) lastStopReason = stopReason;
    if (turnOpeningUserEntryId === undefined) {
      turnOpeningUserEntryId = findTurnOpeningUserEntryId(ctx, entryBaseline);
    }
  });

  pi.on('agent_settled', (_event, ctx) => {
    if (turnOpeningUserEntryId === undefined) {
      turnOpeningUserEntryId = findTurnOpeningUserEntryId(ctx, entryBaseline);
    }
    const nativeTurnId = turnOpeningUserEntryId;
    const data: PiTurnBoundaryEntryData = {
      lastStopReason: lastStopReason ?? null,
      ...(nativeTurnId ? { nativeTurnId } : {}),
    };
    lastStopReason = undefined;
    turnOpeningUserEntryId = undefined;
    try {
      pi.appendEntry(PI_TURN_BOUNDARY_CUSTOM_TYPE, data);
    } catch {
      // Never let bookkeeping break the user's session. A missing boundary
      // degrades to the reader's timeout backstop, which is the same state as
      // an extension that failed to load at all.
    }
    entryBaseline = snapshotEntryBaseline(ctx);
  });

  // `streamingBehavior` is set only when Pi is busy and will hold the input;
  // idle input is written to the session straight away and needs no marker.
  // oh-my-pi shares this extension; its `input` event has no
  // streamingBehavior, so it never writes the marker. A Pi build that rejects
  // the event name keeps everything else working.
  try {
    pi.on('input', (event) => {
      const behavior = (event as { streamingBehavior?: unknown } | undefined)?.streamingBehavior;
      if (behavior !== 'steer' && behavior !== 'followUp') return;
      try {
        const data: PiInputQueuedEntryData = { behavior };
        pi.appendEntry(PI_INPUT_QUEUED_CUSTOM_TYPE, data);
      } catch { /* see the agent_settled handler */ }
    });
  } catch { /* older Pi without the input event: behave as before */ }

  // Append Botmux routing rules after CLI native resource discovery and final
  // runtime project trust resolution are completed. This preserves existing
  // project/user APPEND_SYSTEM.md auto-discovery, respects interactive session
  // trust decisions and project_trust extensions, while injecting the session's
  // Botmux system prompt into every turn.
  //
  // Pi 1.10+ builds the system prompt from structured `systemPromptOptions.sections`.
  // Returning `{ systemPrompt }` locks `forceSystemPrompt` and discards sections
  // added by other extensions (e.g. built-in `codemode`). Older `pi-mono` also
  // passes `systemPromptOptions` without `sections` and only honors the return value.
  pi.on('before_agent_start', (event) => {
    let prompt = process.env.BOTMUX_APPEND_SYSTEM_PROMPT;
    const promptFile = process.env.BOTMUX_APPEND_SYSTEM_PROMPT_FILE;
    if (!prompt && promptFile && existsSync(promptFile)) {
      try {
        prompt = readFileSync(promptFile, 'utf-8');
      } catch {
        // ignore read failure
      }
    }
    if (!prompt) return;
    const opts = event?.systemPromptOptions;
    if (hasStructuredSystemPromptSections(opts)) {
      opts.sections.botmux = prompt;
      if (opts.forceSystemPrompt != null) {
        opts.forceSystemPrompt = appendPromptToForcedSystemPrompt(opts.forceSystemPrompt, prompt);
      }
      return;
    }
    const current = event?.systemPrompt;
    if (Array.isArray(current)) {
      return {
        systemPrompt: [...current, prompt],
      };
    }
    return {
      systemPrompt: current ? `${current}\n\n${prompt}` : prompt,
    };
  });
}

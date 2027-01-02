/**
 * Fallback for an OSC 7501 `working` hold that never ends.
 *
 * OSC 7501 has no heartbeat: once Claude Code reports `working`, the idle
 * detector waits for its terminal report and ignores the screen. If that report
 * is lost (or a child id never reports back), the session stays `working`
 * forever — prompt on screen, transcript long finished. The release here needs
 * every independent signal to agree: the transcript closed the turn with
 * nothing written since, OSC itself has been silent, and the screen shows the
 * idle prompt with no busy marker. The screen is only the last check.
 *
 * In Claude Code sessions, background work the ended turn launched (shell,
 * Monitor, or agent) is the one exception to the OSC silence window: Claude
 * Code reports `working` for it on purpose, so nothing was lost — the turn is
 * over and the model is idle. The screen still decides.
 */
import {
  claudeToolResponseId,
  hasTranscriptRole,
  isClaudeApiRequestBlob,
  isClaudeStopHookContinuationEvent,
  isClaudeStopHookStoppedContinuationEvent,
  isClaudeTurnDurationEvent,
  isClaudeTurnTerminalEvent,
  isClaudeUserInterruptEvent,
  isMainThreadApiRequestEvent,
  isMeaningfulQueuedCommand,
  isPureToolResultUserEvent,
  isScheduledTurnStartEvent,
  isSyntheticNoModelReplyEvent,
  isSyntheticUserPrefixEvent,
  isTranscriptRateLimitEvent,
  type TranscriptEvent,
} from '../services/claude-transcript.js';
import { baselineJsonlCursor, scanJsonlBackward } from '../services/jsonl-cursor.js';

/** How long the transcript must have been closed AND OSC silent. Claude writes
 *  its terminal record and its OSC `idle` within about a second of each other. */
export const STALE_PROGRAM_STATUS_QUIET_MS = 60_000;
/** Re-check cadence while a closed turn's OSC hold persists. */
export const STALE_PROGRAM_STATUS_CHECK_MS = 15_000;

/** These boundaries close even when nearby blocks belong to a tool response. */
function isDefinitiveMainThreadTurnClose(ev: TranscriptEvent): boolean {
  if (!ev || typeof ev !== 'object' || ev.isSidechain === true || isClaudeApiRequestBlob(ev)) return false;
  return isClaudeTurnDurationEvent(ev)
    || isClaudeUserInterruptEvent(ev)
    || isClaudeStopHookStoppedContinuationEvent(ev)
    || ev.isApiErrorMessage === true
    || isTranscriptRateLimitEvent(ev)
    || isSyntheticNoModelReplyEvent(ev);
}

function isMainThreadToolResult(ev: TranscriptEvent): boolean {
  return hasTranscriptRole(ev, 'user') && isPureToolResultUserEvent(ev.message?.content);
}

/** Intra-turn `queued_command` machinery — peer progress reports, absorbed
 *  task-notifications and other non-submitted queued attachments — is part of
 *  the running response like a pure tool result: it must not displace the split
 *  tool-response identity while correlating blocks. A real human type-ahead
 *  queued prompt (`isMeaningfulQueuedCommand`) is a genuine new turn boundary
 *  and is intentionally not skipped. */
function isIntraTurnQueuedAttachment(ev: TranscriptEvent): boolean {
  return ev.type === 'attachment' && ev.attachment?.type === 'queued_command'
    && !isMeaningfulQueuedCommand(ev);
}

/** Main-thread conversation records — anything else (metadata, snapshots,
 *  queue bookkeeping, sidechains, `api-request-blob`, slash-command wrappers,
 *  non-scheduled meta lines) neither opens nor closes the turn. */
function isMainThreadActivity(ev: TranscriptEvent): boolean {
  if (!ev || typeof ev !== 'object' || isClaudeApiRequestBlob(ev) || (ev as { isSidechain?: unknown }).isSidechain === true) return false;
  if (isClaudeStopHookContinuationEvent(ev) || isMainThreadApiRequestEvent(ev)) return true;
  const role = ev.message?.role ?? ev.type;
  if (role === 'assistant') return true;
  if (role === 'user') {
    if (isPureToolResultUserEvent(ev.message?.content)) return true;
    if (isScheduledTurnStartEvent(ev)) return true;
    if ((ev as { isMeta?: unknown }).isMeta === true) return false;
    if ((ev as { isCompactSummary?: unknown }).isCompactSummary === true) return false;
    if (isSyntheticUserPrefixEvent(ev)) return false;
    return true;
  }
  return ev.type === 'attachment' && ev.attachment?.type === 'queued_command';
}

/** How far back claudeTranscriptLatestTurnState looks for the latest
 *  main-thread record. Tool results and attachments can make single records
 *  large; past this bound the answer is "unknown" and callers keep their
 *  previous behavior. */
const LATEST_TURN_STATE_PROBE_MAX_BYTES = 4 * 1024 * 1024;

/** Whether a Claude transcript's latest main-thread record leaves its turn
 *  open (`open`: a user prompt, tool result or an assistant `tool_use` with no
 *  closing record after it) or closed it (`closed`); `undefined` when the file
 *  is missing, unreadable, or holds no main-thread record within the bound.
 *  Same record classes as ClaudeTranscriptTurnEnd, read from the file tail
 *  instead of the bridge's live drain, so it answers at a re-attach baseline
 *  that cursored straight to EOF. */
export function claudeTranscriptLatestTurnState(path: string): 'open' | 'closed' | undefined {
  let completeEnd: number;
  try { completeEnd = baselineJsonlCursor(path).newOffset; } catch { return undefined; }
  if (completeEnd <= 0) return undefined;
  let state: 'open' | 'closed' | undefined;
  let terminalResponseId: string | undefined;
  let scanStoppedByBoundary = false;
  const scanFloor = Math.max(0, completeEnd - LATEST_TURN_STATE_PROBE_MAX_BYTES);
  try {
    scanStoppedByBoundary = scanJsonlBackward(path, {
      endOffset: completeEnd,
      floor: scanFloor,
      dropPartialAtFloor: true,
      onLine: (line) => {
        let ev: TranscriptEvent;
        try { ev = JSON.parse(line.toString('utf8')) as TranscriptEvent; } catch { return false; }
        if (isDefinitiveMainThreadTurnClose(ev)) { state = 'closed'; return true; }
        if (!isMainThreadActivity(ev)) return false;
        if (terminalResponseId !== undefined) {
          // Earlier tool results do not start a new response. Stop at the
          // next request, a real prompt, or an assistant with another ID.
          if (isMainThreadToolResult(ev) || isIntraTurnQueuedAttachment(ev)) return false;
          if (claudeToolResponseId(ev, terminalResponseId) !== terminalResponseId) return true;
          if (claudeToolResponseId(ev, undefined) !== terminalResponseId) return false;
          state = 'open';
          return true;
        }
        if (!isClaudeTurnTerminalEvent(ev)) { state = 'open'; return true; }
        state = 'closed';
        // A terminal-looking suffix can still be part of a tool response.
        // Search only for sibling blocks inside the same byte budget.
        const id = ev.message?.id;
        if (typeof id !== 'string' || id.length === 0) return true;
        terminalResponseId = id;
        return false;
      },
    }) === true;
  } catch {
    return undefined;
  }
  // The terminal suffix armed a same-response tool-block search. If the scan
  // exhausted its byte range without a deciding callback stop, the sibling
  // tool block may lie beyond the 4 MiB tail budget (a very large record).
  // The unknown fallback applies only when the budget actually clipped the
  // scan (floor > 0); a whole-file scan (floor === 0) keeps the historical
  // closed verdict. A callback stop (definitive close, a different-id
  // boundary, or the tool block itself) is a decided answer and keeps state.
  if (scanFloor > 0 && !scanStoppedByBoundary && state === 'closed' && terminalResponseId !== undefined) {
    state = undefined;
  }
  return state;
}

/** Whether the latest main-thread record of a Claude transcript closed its turn. */
export class ClaudeTranscriptTurnEnd {
  private endedAtMs: number | undefined;
  private toolResponseId: string | undefined;

  /** Fold newly drained records, in transcript order. */
  observe(events: readonly TranscriptEvent[], now: number = Date.now()): void {
    for (const ev of events) {
      if (isDefinitiveMainThreadTurnClose(ev)) {
        this.toolResponseId = undefined;
        this.endedAtMs ??= now;
      } else if (isMainThreadActivity(ev)) {
        if (!isMainThreadToolResult(ev) && !isIntraTurnQueuedAttachment(ev)) this.toolResponseId = claudeToolResponseId(ev, this.toolResponseId);
        if (this.toolResponseId === undefined && isClaudeTurnTerminalEvent(ev)) {
          this.endedAtMs ??= now;
        } else {
          this.endedAtMs = undefined;
        }
      }
    }
  }

  /** Milliseconds since the transcript closed the turn; undefined while open. */
  endedForMs(now: number = Date.now()): number | undefined {
    return this.endedAtMs === undefined ? undefined : now - this.endedAtMs;
  }

  reset(): void {
    this.endedAtMs = undefined;
    this.toolResponseId = undefined;
  }
}

export interface StaleProgramStatusEvidence {
  /** The detector holds a `working` record (not `blocked`). */
  heldWorking: boolean;
  /** Since the last OSC 7501 report. */
  programStatusQuietMs: number;
  /** Since the transcript closed the turn; undefined while it is open. */
  transcriptEndedForMs: number | undefined;
  /** Background tasks (shell, Monitor, or agent) the transcript shows
   *  launched and not yet stopped. */
  backgroundTasksRunning: number;
  /** True for a Claude Code family session (claude-code and its claudeDataDir
   *  variants). Claude Code's background work (shell, Monitor, or agent) stays
   *  detached from the main conversation: it reports `working` for that work
   *  on purpose and compaction is safe while it runs, so the screen decides.
   *  Other CLIs keep waiting. */
  claudeCode: boolean;
}

/** `wait`: keep checking; `stop`: nothing to release; `check-screen`: every
 *  deterministic signal agrees — release if the screen shows the idle prompt. */
export function staleProgramStatusVerdict(e: StaleProgramStatusEvidence): 'stop' | 'wait' | 'check-screen' {
  if (!e.heldWorking || e.transcriptEndedForMs === undefined) return 'stop';
  if (e.backgroundTasksRunning > 0) {
    // Claude Code only: background work belongs to the background, not to the
    // ended turn. The transcript closed the turn, so the model is processing
    // nothing and the session is idle — its completion notification re-wakes
    // the model like any other background task, and the main session must
    // stay compactable while it runs. Nothing was lost here, so the "is the
    // terminal report still on its way" quiet window does not apply — the
    // screen decides (a painted busy footer means the model started working
    // again). Other CLIs (e.g. TraeX) keep the wait-for-background-work hold.
    return e.claudeCode ? 'check-screen' : 'wait';
  }
  // Otherwise the hold is only stale if OSC and the transcript have both been
  // quiet long enough: the terminal report may still be on its way.
  if (e.transcriptEndedForMs < STALE_PROGRAM_STATUS_QUIET_MS
    || e.programStatusQuietMs < STALE_PROGRAM_STATUS_QUIET_MS) return 'wait';
  return 'check-screen';
}

/** Hard ceiling for a single TRAE unarmed-latch stale-OSC recovery episode.
 *  The normal multi-signal release lands around STALE_PROGRAM_STATUS_QUIET_MS;
 *  this only bounds repeated revalidation while rollout evidence is missing. */
export const TRAEX_STALE_RECOVERY_MAX_MS = 180_000;

/** Whether a TRAE stale-OSC recovery attempt may keep retrying given how long
 *  the OSC stream has been silent. The bound is measured from the LAST OSC
 *  report (not a shared episode start) so an overlapping/new working episode
 *  resets it and a long-lived successor that keeps reporting is never cut off. */
export function traexStaleRecoveryWithinQuietWindow(
  programStatusQuietMs: number,
  maxQuietMs: number = TRAEX_STALE_RECOVERY_MAX_MS,
): boolean {
  return Number.isFinite(programStatusQuietMs) && programStatusQuietMs < maxQuietMs;
}

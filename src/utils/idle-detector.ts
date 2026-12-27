import type { CliAdapter } from '../adapters/cli/types.js';
import { parseTestMsEnv } from './timing.js';

export type IdleEvidenceSource = 'screen' | 'external' | 'program-status';

/** OSC 7501 report after the worker has decoded `msg`. Unknown keys are ignored. */
export interface ProgramStatusEvent {
  state: 'idle' | 'working' | 'done' | 'blocked' | 'error' | 'clear';
  id?: string;
  app?: string;
  kind?: string;
  msg?: string;
  progress?: number;
}

export interface ProgramStatusBlock {
  kind?: 'permission' | 'question' | 'auth';
  msg?: string;
}

/**
 * After our own submit, how long to wait for the next OSC 7501 report before
 * leaving authority mode. Silence while a `working` record is held does not
 * use this timer: the spec has no heartbeat, and a long think must stay busy.
 */
export const PROGRAM_STATUS_FALLBACK_MS = 15_000;

/**
 * Outer backstop bound for a pending predecessor hold. The worker's
 * pre-start deferral bounds its own recheck to write +
 * CLAUDE_PTY_BUSY_START_CAP_MS (60s); some recheck exits (a stale-output
 * screen feed in authority mode, a busy cap return) do not drive an idle
 * edge themselves. This watchdog guarantees the hold can never become
 * permanent: on expiry it releases the hold and re-evaluates the folded
 * terminal through the normal publish path. Test-scalable via
 * BOTMUX_TEST_PREDECESSOR_HOLD_MS.
 */
const PREDECESSOR_HOLD_WATCHDOG_MS = 60_000;
const effectivePredecessorHoldWatchdogMs = (): number =>
  parseTestMsEnv('BOTMUX_TEST_PREDECESSOR_HOLD_MS') ?? PREDECESSOR_HOLD_WATCHDOG_MS;

export const PROGRAM_STATUS_RECORD_CAP = 64;
const PROGRAM_STATUS_EVICTED_BUSY_CAP = 256;
const PROGRAM_STATUS_STATES = new Set<ProgramStatusEvent['state']>([
  'idle', 'working', 'done', 'blocked', 'error', 'clear',
]);
const PROGRAM_STATUS_ID_SEGMENT = /^[A-Za-z0-9_.+-]{1,32}$/;
const PROGRAM_STATUS_APP = /^[A-Za-z0-9_.+-]{1,32}$/;
const PROGRAM_STATUS_KINDS = new Set(['permission', 'question', 'auth']);
const PROGRAM_STATUS_CONTROL = /[\u0000-\u001f\u007f\u0080-\u009f]/g;
/** Bidi overrides and isolates. Stripped from `msg` so a status line cannot
 *  reverse surrounding text. The event itself is kept. */
const PROGRAM_STATUS_BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
/** Zero-width spaces and joiners that can be abused for invisible text injection. */
const PROGRAM_STATUS_ZERO_WIDTH = /[\u200b-\u200d\ufeff]/g;

/** Spinner frames — animate while CLI is working.
 *  Includes Claude Code symbols, all Unicode braille patterns (6-dot & 8-dot
 *  such as Ink / Antigravity dots ⣾⣽⣻⢿⡿⣟⣯⣷), and OpenCode progress bar chars (■⬝). */
const SPINNER_RE = /[·✢✳✶✻✽\u2800-\u28ff■⬝]/;

/** Keep in sync with the rule-joined composer arm in the TraeX adapter. */
const RULE_JOINED_CLEAR_CHAR = /[─━]/;

/** Default quiescence timeout (ms) — idle if PTY silent + no recent spinner */
const QUIESCENCE_MS = 2_000;
/** Spinner guard — don't declare idle if spinner seen within this window */
const SPINNER_GUARD_MS = 3_000;
const effectiveQuiescenceMs = (): number => parseTestMsEnv('BOTMUX_TEST_IDLE_QUIESCENCE_MS') ?? QUIESCENCE_MS;
const effectiveSpinnerGuardMs = (): number => parseTestMsEnv('BOTMUX_TEST_IDLE_SPINNER_GUARD_MS') ?? SPINNER_GUARD_MS;

const ANSI_OR_SHIFT_RE = /[\x1b\x0e\x0f]/;
const ANSI_CURSOR_FORWARD_RE = /\x1b\[(\d*)C/g;
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g;
const ANSI_CHARSET_RE = /\x1b[()][0-9A-B]/g;
const ANSI_TWO_BYTE_RE = /\x1b[ -/]*[@-~]/g;
const ANSI_SHIFT_RE = /[\x0e\x0f]/g;

/** Strip ANSI escape sequences from a screen/PTY text before running
 *  line-anchored adapter patterns. Shared by the IdleDetector PTY stream path
 *  and the worker's viewport busy probes: both must see IDENTICAL text, since
 *  patterns (e.g. claude-code's footer regex) anchor on `^` and tmux
 *  `capture-pane -e` emits SGR color codes at line starts that break the
 *  anchor unless stripped first. Cursor-forward sequences (`ESC[nC`) are
 *  expanded to spaces because they represent real horizontal gaps.
 *
 *  Covers what tmux capture-pane actually emits (verified against tmux 3.5a
 *  grid output): CSI with `:` subparameters (e.g. `ESC[4:3m`), OSC hyperlinks
 *  terminated by ST (`ESC \`) as well as BEL, charset designation (`ESC( B`),
 *  and bare SO/SI charset-shift bytes (0x0e/0x0f). Leaving any of these at a
 *  line start keeps a `^`-anchored pattern from binding. */
export function stripAnsiScreenText(str: string): string {
  // Zero-allocation fast path for plain text containing no ESC or SO/SI shift bytes.
  if (!ANSI_OR_SHIFT_RE.test(str)) return str;
  if (str.indexOf('\x1b') === -1) return str.replace(ANSI_SHIFT_RE, '');
  return str
    // Cursor-forward: ESC[nC moves the cursor right n columns, which renders
    // as real horizontal whitespace on screen — preserve it as spaces.
    .replace(ANSI_CURSOR_FORWARD_RE, (_m, n) => ' '.repeat(Number(n) || 1))
    // CSI: ESC[ params(0x30–0x3F, includes ':' ';' '?') intermediates final.
    .replace(ANSI_CSI_RE, '')
    // OSC: ESC] ... terminated by BEL (0x07) or ST (ESC \).
    .replace(ANSI_OSC_RE, '')
    // Charset designation: ESC ( B / ESC ) 0 etc.
    .replace(ANSI_CHARSET_RE, '')
    // Remaining two-byte escape sequences.
    .replace(ANSI_TWO_BYTE_RE, '')
    // Bare SO/SI (G0/G1 charset shift) control bytes.
    .replace(ANSI_SHIFT_RE, '');
}

interface PredecessorHold {
  defer: () => boolean;
  folded: boolean;
  /** Monotonic deadline (performance.now ms) anchoring the original arm so a
   *  carry/re-arm never extends the bound and a wall-clock step cannot move it. */
  deadlineMonotonic: number;
}

/** Monotonic clock for timer bounds. `Date.now()` is wall time and can step
 *  backwards (NTP/manual); the watchdog must track the monotonic clock. */
const monotonicNowMs = (): number => performance.now();

export class IdleDetector {
  private outputTail = '';
  private lastSpinnerAt = 0;
  private quiescenceTimer: ReturnType<typeof setTimeout> | null = null;
  private isIdle = false;
  /** One-shot latch: true forever after this IdleDetector instance publishes
   *  its first idle (screen or external). Gates the opt-in extended
   *  first-prompt quiescence and intentionally survives reset() — one
   *  IdleDetector exists per spawn, so "first" happens only once. */
  private firstIdlePublished = false;
  private idleCallback: ((source: IdleEvidenceSource) => void) | null = null;
  private busyCallback: (() => void) | null = null;
  private completionPattern: RegExp | undefined;
  private idleToBusyPattern: RegExp | undefined;
  private staticBusyPattern: RegExp | undefined;
  private staticBusyClearPattern: RegExp | undefined;
  private busyTransitionArmed = false;
  private readyPattern: RegExp | undefined;
  /** Stricter readyPattern without the cursor-addressed rule arm. */
  private readyPatternStrong: RegExp | undefined;
  /** Whether the current ready evidence matches ONLY via a weak rule arm. */
  private readyEvidenceWeak = false;
  private readySeen = false;
  private startupPendingPattern: RegExp | undefined;
  private startupReadyPattern: RegExp | undefined;
  private firstPromptQuiescenceMs: number | undefined;
  private startupReadyFromHistory: CliAdapter['startupReadyFromHistory'];
  private startupTail = '';
  /** Stripped form of `startupTail` when `startupTail` contains no ESC (`\x1b`),
   *  allowing incremental concatenation without re-stripping the 8 KiB rolling tail. */
  private startupTailStripped: string | null = '';
  private startupPending = false;
  private startupComplete = false;
  private startupResume: CliAdapter['startupResume'];
  private startupHistorySeen = false;
  /** Pre-idle latch for static busy screens (capacity queue). Set from PTY
   *  chunks carrying explicit static-busy evidence (scanned across chunks
   *  via the rolling tail); suppresses screen-derived idle until a chunk
   *  with explicit composer evidence (staticBusyClearPattern) redraws.
   *  See CliAdapter.staticBusyPattern / staticBusyClearPattern. */
  private staticBusyLatch = false;
  /** Tail position of the last composer clear evidence. Queue evidence in
   *  the tail at or before this position is stale (from before the clear)
   *  and must not re-set the latch. -1 = no clear recorded. */
  private staticBusyClearTailPos = -1;
  /** True after the first accepted OSC 7501 report. Screen bytes no longer
   *  move idle until `clear` or the post-submit fallback. */
  private programStatusAuthority = false;
  private programStatusRecords = new Map<string, ProgramStatusRecord>();
  private evictedBusyIds = new Set<string>();
  private programStatusClock = 0;
  private programStatusFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private programStatusBlockInfo: ProgramStatusBlock | null = null;
  private programStatusErrorMsg: string | undefined;
  /** True when the root record was retracted via `clearRootProgramStatus()`
   *  while active child records or `evictedBusyIds` remained. Once those
   *  children finish (with no new root record), exit OSC authority cleanly
   *  instead of stranding `programStatusAuthority = true` with zero busy records. */
  private rootClearedAwaitingChildren = false;
  /** Wall clock of the last accepted OSC 7501 report (0 = none yet). */
  private programStatusLastAtMs = 0;
  /** Monotonic id of the current/last program-status busy episode. Increments
   *  when an accepted working/blocked report starts a held-busy interval after
   *  any terminal/clear/stale release. Survives reset() so a reused detector
   *  never reuses an episode id. */
  private programStatusBusyEpisode = 0;
  /** Exact transcript completion in the current input cycle. Screen idle is
   * not sufficient to retire a native question that has not drawn yet. */
  private transcriptTerminalObservedAtMs: number | undefined;
  /** CliAdapter.programStatusSubmitAwaitsBusy. */
  private readonly submitAwaitsBusy: boolean;
  /** Deadline set by reset() when submitAwaitsBusy (0 = not waiting). Until a
   *  `working` / `blocked` report arrives, a terminal report is left over from
   *  before the submit and does not complete the turn. */
  private submitBusyDeadlineMs = 0;
  /** See CliAdapter.programStatusStartupIdleUntrusted. */
  private readonly programStatusStartupIdleUntrusted: boolean;
  /** See CliAdapter.programStatusFollowsInputCycle. */
  private readonly followsInputCycle: boolean;
  /** Shared-server opt-in: once startup first ready is confirmed, allow a
   *  top-level external `working` report to engage the cycle before BotMux's
   *  first write so external WebUI/SSH turns still revoke prompt readiness. */
  private readonly externalTurnsAfterFirstReady: boolean;
  /** See CliAdapter.programStatusYieldsToTranscriptTerminal. */
  private readonly yieldsToTranscriptTerminal: boolean;
  /** followsInputCycle: a botmux write cycle has begun on this process
   *  (reset({ inputCycle: true })). Until then every report is ignored. */
  private inputCycleStarted = false;
  /** followsInputCycle: the current write cycle has not seen the CLI report
   *  busy yet, so the screen decides and terminal reports are ignored. */
  private awaitingCycleBusy = false;
  /** The latest root report this process sent, whether or not it was acted on. */
  private lastRootReport: ProgramStatusEvent | undefined;
  private rootDoneAvailableForWrite = false;
  private previousClaudeDone?: { report: ProgramStatusEvent; defer: () => boolean };
  /**
   * A Claude write that landed while the previous turn was still reporting
   * working/blocked: the next root terminal may still be that predecessor
   * turn's. The hold persists across the first folded terminal (`folded`
   * becomes true) so revised summaries, a following idle, or child-record
   * closures cannot publish the stale terminal while the owning write's
   * submission is unconfirmed. It is released by the new turn's own root
   * busy evidence after a fold, a defer gate returning false at a later root
   * terminal, a new input cycle, or the worker's bounded start-grace recheck
   * taking over via fireIdle().
   */
  private predecessorHold?: PredecessorHold;
  /**
   * A predecessor guard carried across `reset({ inputCycle: true })`. The
   * worker runs that reset more than once around one write (flush entry and
   * immediately before the item's literal-write hook), so reset alone cannot
   * tell a same-write reset from a genuinely new cycle. The guard survives
   * those resets here and is adopted by the next `noteClaudePtyWrite`; a root
   * terminal or folded successor busy that arrives before adoption settles
   * the old cycle and drops the carry. The watchdog deadline is anchored on
   * the monotonic clock and re-armed for its remaining span at adoption, so
   * the bound is unaffected by wall-clock changes.
   */
  private pendingPredecessorInheritance?: PredecessorHold;
  private predecessorHoldTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    cli: CliAdapter,
    private readonly captureStartupScreen?: () => string,
    options?: { programStatusExternalTurnsAfterFirstReady?: boolean },
  ) {
    this.submitAwaitsBusy = cli.programStatusSubmitAwaitsBusy === true;
    this.followsInputCycle = cli.programStatusFollowsInputCycle === true;
    this.externalTurnsAfterFirstReady = options?.programStatusExternalTurnsAfterFirstReady === true;
    this.yieldsToTranscriptTerminal = cli.programStatusYieldsToTranscriptTerminal === true;
    this.completionPattern = cli.completionPattern;
    this.idleToBusyPattern = cli.idleToBusyPattern;
    this.staticBusyPattern = cli.staticBusyPattern;
    this.staticBusyClearPattern = cli.staticBusyClearPattern;
    this.readyPattern = cli.readyPattern;
    this.readyPatternStrong = cli.readyPatternStrong;
    this.startupPendingPattern = cli.startupPendingPattern;
    this.startupReadyPattern = cli.startupReadyPattern;
    this.startupResume = cli.startupResume;
    this.firstPromptQuiescenceMs = cli.firstPromptQuiescenceMs;
    this.startupReadyFromHistory = cli.startupReadyFromHistory;
    this.programStatusStartupIdleUntrusted = cli.programStatusStartupIdleUntrusted === true;
  }

  onIdle(cb: (source: IdleEvidenceSource) => void): void {
    this.idleCallback = cb;
  }

  onBusy(cb: () => void): void {
    this.busyCallback = cb;
  }

  /**
   * Seed readyPattern evidence for a prompt that IS on screen but was rendered
   * before resetReadyEvidence() cleared the flag. A new session (SessionStart
   * source=startup) never redraws after that boundary, so Strategy 2's
   * `!readySeen` early return would suppress quiescence detection forever.
   *
   * The caller must first confirm the PTY is quiet AND the current rendered
   * screen matches readyPattern. This only restores readySeen — a full
   * quiescence check (spinner guard included) still runs on top of it, so no
   * existing check is bypassed. A newly initialized restored composer can opt
   * into rechecking evidence whose timer already expired behind startup loading.
   */
  seedReadyEvidence(recheckExisting = false): boolean {
    if (this.programStatusAuthority) {
      // The post-SessionStart fallback only calls this once the viewport
      // already shows a prompt. Re-publish the OSC terminal state; do not
      // let the screen timer declare idle while a child is still working.
      // Already being idle is no reason to skip it: when OSC reports idle
      // before the SessionStart signal, resetReadyEvidence() republishes that
      // edge while the worker's ready gate still holds, the worker drops it,
      // and every caller of this method is one still waiting for an edge.
      // Skipping it left the first prompt to the 15s timeout (#2178).
      if (!this.isTerminalProgramStatus() || this.submitBusyDeadlineMs !== 0) return false;
      this.markIdle('program-status');
      return true;
    }
    if (!recheckExisting && (this.isIdle || this.readySeen)) return false;
    // A startup fence may have declined an earlier idle callback. A freshly
    // verified viewport must be able to re-publish that edge, as the OSC path
    // above already does. Re-run every quiescence guard instead of treating
    // the detector's old idle bit as proof that the Worker accepted readiness.
    this.isIdle = false;
    this.readySeen = true;
    // Viewport-verified seeding (recheckExisting) has already passed the
    // adapter's rendered composer predicate; it is never weak evidence.
    if (recheckExisting) this.readyEvidenceWeak = false;
    this.clearTimer();
    this.quiescenceCheck();
    return true;
  }

  feed(data: string): void {
    // Authority mode: a prompt redraw after `done` must not clear isIdle and
    // re-arm the 2s timer. Startup-banner tracking still runs; the tail is
    // kept only so a later fallback can see a prompt that already scrolled by.
    if (this.programStatusAuthority) {
      const stripped = this.stripAnsi(data);
      this.observeStartupChunk(data, stripped);
      this.rememberHeuristicTail(stripped);
      return;
    }

    // A botmux-owned submit calls reset() before writing input, but adopted
    // panes can also receive local terminal input while we are already idle.
    // Treat any later PTY data as a fresh cycle so that local work can become
    // idle and flush transcript-driven fallback output.
    if (this.isIdle) {
      this.isIdle = false;
      this.outputTail = '';
      this.readySeen = false;
      this.staticBusyClearTailPos = -1;
      this.lastSpinnerAt = Date.now();
    }

    const stripped = this.stripAnsi(data);
    this.observeStartupChunk(data, stripped);
    // Shift the clear position left when the tail window drops characters
    // from the head, so it stays relative to the current window.
    if (this.outputTail.length === 0 && stripped.length <= 500) {
      this.outputTail = stripped;
    } else {
      const combined = this.outputTail + stripped;
      const dropped = Math.max(0, combined.length - 500);
      this.outputTail = combined.slice(-500);
      if (this.staticBusyClearTailPos >= 0) {
        this.staticBusyClearTailPos = Math.max(-1, this.staticBusyClearTailPos - dropped);
      }
    }
    const tailDiffers = this.outputTail !== stripped;

    // Only an explicitly opted-in CLI marker may turn a previously reported
    // idle cycle back into busy. Plain PTY activity — and legacy busyPattern
    // matches — can be a transcript redraw, so they are insufficient evidence.
    // Keep the edge armed across chunks, then emit at most once per cycle.
    if (
      this.busyTransitionArmed
      && this.idleToBusyPattern
      && (
        this.idleToBusyPattern.test(stripped)
        || (tailDiffers && this.idleToBusyPattern.test(this.outputTail))
      )
    ) {
      this.busyTransitionArmed = false;
      this.busyCallback?.();
    }

    // Track when the CLI's input prompt appears.
    // Check the current chunk too — a single chunk can contain the prompt
    // AND a full status-bar redraw (hundreds of chars), pushing the prompt
    // out of the 500-char outputTail before the check runs.
    const readyMatched = this.readyPattern && (
      this.readyPattern.test(stripped)
      || (tailDiffers && this.readyPattern.test(this.outputTail))
    );
    if (readyMatched) {
      this.readySeen = true;
      this.tagReadyEvidence(stripped, tailDiffers);
    }

    // Pre-idle static-busy latch (capacity-queue screens).
    // SET: scan both the current chunk AND the rolling tail — the queue
    //  marker can be split across chunks ("Queued for cap" + "acity"), and
    //  the tail already holds the full text by the time the second chunk
    //  arrives (consistent with idleToBusy/completionPattern split-chunk
    //  handling).
    // CLEAR: explicit composer evidence (staticBusyClearPattern) in the
    //  CURRENT chunk. The broad readyPattern includes the context meter
    //  (`\d+% left|unused` for TraeX; `used` is intentionally absent from
    //  that unanchored arm), which the queue screen itself carries — using
    //  it to clear would re-open the false-idle bug when queue and status
    //  bar arrive in separate chunks.
    // ORDER: within a single chunk, whichever evidence appears LAST wins —
    //  a submitted user message (`› text`) followed by a fresh queue line
    //  must NOT clear the latch (the queue is fresher), while a queue line
    //  followed by a real composer redraw must clear it.
    //  Rule-joined composer matches are weaker: a cursor-addressed queue
    //  repaint can retain the composer underneath the queue notice. Such
    //  a match may clear only when this chunk has no queue evidence.
    // STALE-TAIL: after a clear, queue text lingering in the tail must not
    //  re-set the latch. Record the clear position in the tail; only queue
    //  evidence AFTER that position is fresh enough to set.
    if (this.staticBusyPattern) {
      const clearIdx = this.staticBusyClearPattern
        ? lastMatchIndex(this.staticBusyClearPattern, stripped)
        : -1;
      if (clearIdx >= 0 || !this.staticBusyLatch) {
        const staticChunkIdx = lastMatchIndex(this.staticBusyPattern, stripped);
        const clearStartsOnRule = clearIdx >= 0 && RULE_JOINED_CLEAR_CHAR.test(stripped[clearIdx]!);
        if (clearIdx >= 0 && clearIdx > staticChunkIdx
          && (!clearStartsOnRule || staticChunkIdx < 0)) {
          this.staticBusyLatch = false;
          // Record where the clear landed in the tail so stale queue text
          // before it doesn't re-set the latch on the next chunk.
          const chunkStart = this.outputTail.length - stripped.length;
          this.staticBusyClearTailPos = chunkStart >= 0
            ? chunkStart + clearIdx
            : this.outputTail.length;
        } else if (staticChunkIdx >= 0) {
          // A large repaint can evict its queue line from the rolling tail.
          // Fresh evidence in the current chunk must still establish the hold.
          this.staticBusyLatch = true;
        } else if (!this.staticBusyLatch && tailDiffers) {
          const staticTailIdx = lastMatchIndex(this.staticBusyPattern, this.outputTail);
          if (staticTailIdx >= 0 && staticTailIdx > this.staticBusyClearTailPos) {
            this.staticBusyLatch = true;
          }
        }
      }
    }

    const completionMatched = this.completionPattern
      ? (
        this.completionPattern.test(stripped)
        || (tailDiffers && this.completionPattern.test(this.outputTail))
      )
      : false;

    // Track spinner — but not if it's part of completion marker,
    // and not after ready pattern is seen (status bar chars like · are not real spinners)
    if (!this.readySeen && !completionMatched && SPINNER_RE.test(stripped)) {
      this.lastSpinnerAt = Date.now();
    }

    // Strategy 1: CLI-specific completion marker
    // Check the current chunk too: a single full-screen redraw can contain
    // the completion line and enough trailing status text to push it out of
    // the 500-char tail before this check runs.
    if (completionMatched) {
      this.clearTimer();
      this.quiescenceTimer = setTimeout(() => {
        this.quiescenceTimer = null;
        // A static-busy latch outranks a completion marker: the queue screen
        // can carry both, and the latch only clears on a composer redraw.
        if (!this.isIdle && !this.staticBusyLatch && !this.isStartupPending()) this.markIdle('screen');
      }, 500);
      return;
    }

    // Strategy 2: quiescence (PTY silence + no recent spinner)
    // When readyPattern is set, suppress quiescence until the input prompt appears.
    if (this.readyPattern && !this.readySeen) return;

    this.clearTimer();
    // Adapters without a prompt anchor (Bubble Tea TUIs such as OpenCode) can
    // still be booting when the default 2s quiet window expires; an opt-in
    // longer window applies only before THIS process's first idle. It buys a
    // couple more cold-start cycles but changes no readiness criterion: the
    // startup hold, spinner guard and static-busy latch all still apply, and
    // the completion branch above keeps its fixed 500ms.
    const baseQuiescenceMs = effectiveQuiescenceMs();
    const quiescenceMs = !this.firstIdlePublished
      && !this.readyPattern
      && typeof this.firstPromptQuiescenceMs === 'number'
      && this.firstPromptQuiescenceMs > baseQuiescenceMs
      ? this.firstPromptQuiescenceMs
      : baseQuiescenceMs;
    this.quiescenceTimer = setTimeout(() => this.quiescenceCheck(), quiescenceMs);
  }

  /** Start a new detection cycle. `inputCycle`: a botmux write is about to
   *  reach the CLI (or a flush is about to try one); it also ends the startup
   *  phase of `programStatusFollowsInputCycle`. */
  reset(opts: { inputCycle?: boolean } = {}): void {
    // When a folded guard is live, its folded root terminal is the evidence the
    // watchdog/defer still has to publish on release; keep it across ANY reset
    // (the production defer gate calls a plain reset() too), instead of deleting
    // it and arming the generic 15s fallback that would tear the guard down
    // early. The guard may be active or already in the carry slot.
    const preserveFoldedRootTerminal =
      !!this.predecessorHold?.folded || !!this.pendingPredecessorInheritance?.folded;
    if (opts.inputCycle) {
      this.previousClaudeDone = undefined;
      // The worker issues this reset more than once around one write (flush
      // entry and again immediately before the item's literal-write hook), so a
      // reset cannot distinguish a same-write reset from a new cycle. Move an
      // active guard into the carry and leave it there across repeated resets;
      // the next noteClaudePtyWrite adopts it. The watchdog is disarmed while
      // carried and re-armed for the remaining monotonic span on adoption, so
      // its bound stays anchored to the first arm and is wall-clock immune.
      // A terminal or folded successor busy before adoption, an explicit
      // release, or a new defer-bearing write drops the carry instead.
      if (this.predecessorHold) {
        this.pendingPredecessorInheritance = this.predecessorHold;
        const hold = this.predecessorHold;
        this.predecessorHold = undefined;
        // Keep the fail-open watchdog live while the guard is only a carry: if
        // the next write is refused before its note, nothing else re-arms it.
        // Re-arm for the remaining monotonic span; schedule() replaces any
        // prior timer. A second same-write reset finds no active hold and
        // leaves this pending watchdog running.
        this.rearmPredecessorHoldWatchdog(hold);
      }
      this.inputCycleStarted = true;
      this.transcriptTerminalObservedAtMs = undefined;
    }
    const keepAuthority = this.programStatusAuthority;
    this.isIdle = false;
    this.busyTransitionArmed = false;
    this.outputTail = '';
    this.readySeen = false;
    this.readyEvidenceWeak = false;
    this.staticBusyLatch = false;
    this.staticBusyClearTailPos = -1;
    this.lastSpinnerAt = Date.now();
    this.clearTimer();
    this.submitBusyDeadlineMs = this.submitAwaitsBusy ? Date.now() + PROGRAM_STATUS_FALLBACK_MS : 0;
    // A new submit invalidates the previous snapshot. Stale terminal states
    // (idle / done / error) must not immediately complete the turn we just started.
    // If any working or blocked record remains, keep authority and do not arm
    // the fallback timer — silence under an ongoing operation never takes fallback.
    for (const [id, rec] of [...this.programStatusRecords]) {
      if (rec.state === 'idle' || rec.state === 'done' || rec.state === 'error') {
        // Keep the folded root terminal that a carried guard still owns.
        if (preserveFoldedRootTerminal && id === '') continue;
        this.programStatusRecords.delete(id);
      }
    }
    const hasBusyRecord = this.hasBusyProgramStatus();
    if (!hasBusyRecord) {
      this.programStatusBlockInfo = null;
      this.programStatusErrorMsg = undefined;
    }
    this.clearProgramStatusFallback();
    if (this.followsInputCycle) {
      // A cycle re-armed inside a turn OSC 7501 holds busy (input typed ahead,
      // a deferred ready) stays with the CLI: its next terminal report covers
      // it. So does a write that lands while the CLI's latest report, ignored
      // until now (startup), says busy: neither CLI re-reports `working` for
      // input queued behind work it is already doing (recorded: a first
      // message during MCP boot gets only the turn's `done`). Otherwise the
      // screen decides until the CLI reports busy again; an idle in between
      // only acknowledges the previous result, and a command that starts no
      // work (`/status`, `/rename`) reports nothing at all.
      if (keepAuthority && hasBusyRecord) {
        this.awaitingCycleBusy = false;
        return;
      }
      this.dropProgramStatusState({ keepInheritance: true });
      const latest = this.lastRootReport;
      if (opts.inputCycle && (latest?.state === 'working' || latest?.state === 'blocked')) {
        this.awaitingCycleBusy = false;
        // Same record a live report would have made (blocked keeps its kind
        // and message, so programStatusBlock() holds type-ahead).
        this.programStatusRecords.set('', this.programStatusRecordFrom(latest));
        this.programStatusAuthority = true;
        this.applyProgramStatus();
      } else {
        this.awaitingCycleBusy = true;
      }
      return;
    }
    if (keepAuthority) {
      this.programStatusAuthority = true;
      if (!hasBusyRecord && this.programStatusRecords.size === 0) {
        this.programStatusFallbackTimer = setTimeout(() => {
          this.programStatusFallbackTimer = null;
          this.exitProgramStatusAuthority();
        }, PROGRAM_STATUS_FALLBACK_MS);
      }
    }
  }

  /**
   * Drop prompt evidence observed before a SessionStart boundary. Unlike the
   * ordinary per-turn reset, this does not synthesize a recent spinner: once
   * Claude finishes the remaining parallel hooks, its newly rendered prompt
   * should need only the normal quiescence window.
   */
  resetReadyEvidence(): void {
    // SessionStart drops screen-prompt evidence. An OSC terminal snapshot
    // is not a selector's ❯: republish it so the post-hook fence, which is
    // armed before this call, sees a fresh program-status edge. A working
    // or blocked snapshot stays busy; Claude emits `idle` when the prompt
    // is actually ready.
    const republishTerminal = this.programStatusAuthority && this.isTerminalProgramStatus()
      && this.submitBusyDeadlineMs === 0;
    this.isIdle = false;
    this.busyTransitionArmed = false;
    this.outputTail = '';
    this.readySeen = false;
    this.staticBusyLatch = false;
    this.staticBusyClearTailPos = -1;
    this.lastSpinnerAt = 0;
    this.clearTimer();
    if (republishTerminal) this.markIdle('program-status');
  }

  /**
   * OSC 7501 (Program Status Protocol). The first accepted report makes this
   * detector authoritative: `working`/`blocked` cannot be cleared by a quiet
   * screen, and `done`/`idle`/`error` complete the turn without the 2s wait.
   * `blocked` never completes the turn — that would flush queued input into
   * a permission or question prompt.
   */
  observeProgramStatus(event: ProgramStatusEvent): void {
    if (!PROGRAM_STATUS_STATES.has(event.state)) return;
    if (event.id !== undefined && !isProgramStatusId(event.id)) return;
    // A terminal report the CLI sends before its composer accepts input
    // (omp: InteractiveMode.init() reports idle ahead of session_start hooks)
    // must not release the queued first prompt. Leave startup on the screen
    // heuristics; a busy report or this process's first idle lifts the gate.
    if (
      this.programStatusStartupIdleUntrusted
      && !this.programStatusAuthority
      && !this.firstIdlePublished
      && (event.state === 'idle' || event.state === 'done' || event.state === 'error')
    ) {
      return;
    }
    const busyReport = event.state === 'working' || event.state === 'blocked';
    const previous = this.previousClaudeDone;
    const predecessor = this.predecessorHold;
    if (event.id === undefined && predecessor
      && (event.state === 'done' || event.state === 'idle' || event.state === 'error')) {
      // The write overtook a turn that was still finishing (its final answer
      // was already delivered). This terminal can be that turn ending, not
      // the new one: the owning write's defer gate decides while its
      // submission is unconfirmed. The hold is intentionally NOT consumed
      // here: a revised summary done, a following idle, or child-record
      // closures can produce more predecessor terminals before the new
      // turn is confirmed.
      const deferred = predecessor.defer();
      // A re-entrant write inside defer() may have armed a fresh hold.
      const rearmed = this.predecessorHold !== predecessor;
      if (deferred || rearmed) {
        // Fold this terminal as the current root record without publishing.
        // A root left at working/blocked would hold the deferred write busy
        // forever; the folded flag also withholds child-driven publishes.
        this.lastRootReport = event;
        this.programStatusRecords.set('', this.programStatusRecordFrom(event));
        this.programStatusLastAtMs = Date.now();
        this.refreshProgramStatusInfo();
        const activeHold = this.predecessorHold ?? predecessor;
        activeHold.folded = true;
        this.predecessorHold = activeHold;
        // The folded hold now owns this terminal's bounded release (its own
        // watchdog). A reset re-entered from defer() may have armed the generic
        // 15s authority fallback with the root temporarily empty; cancel it so
        // it cannot tear the guard down before the hold watchdog fires.
        this.clearProgramStatusFallback();
        return;
      }
      // The owning write no longer defers (submission confirmed, grace
      // expired, or evidence mismatch): release the hold and let this
      // terminal take the ordinary publish path below.
      this.predecessorHold = undefined;
    }
    if (event.id === undefined && !predecessor
      && (event.state === 'done' || event.state === 'idle' || event.state === 'error')
      && this.pendingPredecessorInheritance) {
      // A terminal reached the detector after the cycle reset but before the
      // next write adopted the carried guard. The old cycle settles through
      // the normal path now; the carry must not survive into a later write.
      this.pendingPredecessorInheritance = undefined;
    }
    if (event.id === undefined && busyReport
      && (this.predecessorHold?.folded || this.pendingPredecessorInheritance?.folded)) {
      // A root busy report arriving AFTER a folded predecessor terminal is
      // the new turn's own start evidence. A busy re-report that precedes
      // the first folded terminal arrives while folded=false and stays on
      // the normal path (it may still be the predecessor wrapping up).
      // The folded old terminal is superseded; normal busy processing takes
      // over and the new turn's terminal publishes in due course. This applies
      // equally to a guard the cycle reset moved into pending inheritance and
      // the next write has not adopted yet.
      this.predecessorHold = undefined;
      this.pendingPredecessorInheritance = undefined;
    }
    if (event.id === undefined) {
      this.rootClearedAwaitingChildren = false;
      // A changed summary can re-publish the previous turn's root done.
      // The owning write decides synchronously whether it is still pending.
      if (previous && event.state === 'done' && event.app === previous.report.app
        && event.kind === previous.report.kind && event.progress === previous.report.progress
        && event.msg && event.msg !== previous.report.msg) {
        // The transcript drain can also settle this write and start another
        // one. The old observation must not publish idle on the new cycle.
        if (previous.defer() || this.previousClaudeDone !== previous) return;
      }
      this.lastRootReport = event;
      this.rootDoneAvailableForWrite = event.state === 'done';
      this.previousClaudeDone = undefined;
    } else if (busyReport) {
      this.rootDoneAvailableForWrite = false;
      this.previousClaudeDone = undefined;
    }
    if (this.followsInputCycle) {
      // Before the first write the screen gates own readiness: Codex reports
      // idle on its provisional composer (#3289), both CLIs report working
      // while MCP servers boot although input is accepted, and a resumed
      // TraeX reports idle in the very burst that draws its session-lock page.
      // Shared-server opt-in (`externalTurnsAfterFirstReady`): once startup
      // first ready has been published, accept a top-level `working`/`blocked`
      // report from an external WebUI/SSH turn before BotMux's first write so
      // busy authority and the matching `idle` edge engage normally.
      if (!this.inputCycleStarted) {
        if (!(this.externalTurnsAfterFirstReady && this.firstIdlePublished
          && event.id === undefined && busyReport)) {
          return;
        }
        this.inputCycleStarted = true;
        this.awaitingCycleBusy = false;
      }
      if (this.awaitingCycleBusy) {
        if (!busyReport) return;
        this.awaitingCycleBusy = false;
      }
    }
    this.programStatusLastAtMs = Date.now();
    if (busyReport && !this.programStatusHeldBusy()) {
      this.programStatusBusyEpisode += 1;
    }
    if (event.state === 'working' || event.state === 'blocked') {
      this.transcriptTerminalObservedAtMs = undefined;
    }

    if (event.state === 'clear') {
      if (event.id === undefined) {
        // A bare `clear` empties the whole state table.
        this.programStatusRecords.clear();
        this.evictedBusyIds.clear();
        this.programStatusBlockInfo = null;
        this.programStatusErrorMsg = undefined;
        // programStatusSubmitAwaitsBusy: Kimi's cold-start session reset emits
        // this `clear` between the submit and the first busy report. Dropping
        // authority here would hand the turn to the 2s screen-quiet path while
        // a static approval dialog may already be painted. Keep authority until
        // the busy report or the submit deadline.
        if (!this.armSubmitBusyFallback()) this.exitProgramStatusAuthority();
        return;
      }
      this.deleteProgramStatusSubtree(event.id);
      if (this.programStatusRecords.size === 0 && this.evictedBusyIds.size === 0) {
        if (!this.armSubmitBusyFallback()) {
          this.exitProgramStatusAuthority();
        }
        return;
      }
      this.programStatusAuthority = true;
      this.clearProgramStatusFallback();
      this.applyProgramStatus();
      return;
    }

    const id = event.id ?? '';
    if (id) {
      this.evictedBusyIds.delete(id);
    }
    this.programStatusRecords.set(id, this.programStatusRecordFrom(event));
    if (event.state === 'working' || event.state === 'blocked') this.submitBusyDeadlineMs = 0;
    this.evictProgramStatusRecords();
    this.programStatusAuthority = true;
    this.clearProgramStatusFallback();
    this.applyProgramStatus();
  }

  /**
   * Retract ONLY the root (`''`) program-status record without disturbing any
   * child/subtask records (`id !== ''`) or `evictedBusyIds`.
   *
   * Used when an adapter normalizes a non-modal root `blocked` report (such as
   * Antigravity's `Approve plan` artifact-review hint):
   * - If no busy child records or `evictedBusyIds` remain, drops OSC authority
   *   and hands turn settlement back to the screen/transcript path.
   * - If any child `working` or `blocked` record (or `evictedBusyIds`) remains,
   *   preserves those records and keeps OSC authority active until they settle,
   *   then exits authority once the last busy child closes (unless a new root
   *   report has arrived in the meantime).
   */
  clearRootProgramStatus(opts?: { app?: string }): void {
    const clearReport: ProgramStatusEvent = {
      state: 'clear',
      ...(opts?.app ? { app: opts.app } : {}),
    };
    this.lastRootReport = clearReport;
    this.rootDoneAvailableForWrite = false;
    this.previousClaudeDone = undefined;
    if (this.followsInputCycle) {
      if (!this.inputCycleStarted) return;
      if (this.awaitingCycleBusy) return;
    }
    this.programStatusLastAtMs = Date.now();
    this.programStatusRecords.delete('');
    if (!this.hasBusyProgramStatus()) {
      this.rootClearedAwaitingChildren = false;
      this.programStatusBlockInfo = null;
      this.programStatusErrorMsg = undefined;
      if (!this.armSubmitBusyFallback()) this.exitProgramStatusAuthority();
      return;
    }
    this.rootClearedAwaitingChildren = true;
    this.programStatusAuthority = true;
    this.clearProgramStatusFallback();
    this.applyProgramStatus();
  }

  programStatusActive(): boolean {
    return this.programStatusAuthority;
  }

  /** Monotonic busy-episode id (see `programStatusBusyEpisode`). */
  programStatusBusyEpisodeId(): number {
    return this.programStatusBusyEpisode;
  }

  /** Called at the literal write of a managed Claude PTY turn. A root done
   * with live children does not describe a completed CLI. */
  noteClaudePtyWrite(defer?: () => boolean): void {
    this.previousClaudeDone = defer && this.rootDoneAvailableForWrite && this.programStatusAuthority
      && this.lastRootReport?.state === 'done' && !this.hasBusyProgramStatus()
      ? { report: this.lastRootReport, defer } : undefined;
    // A defer-less (type-ahead / evidence-unmatched) write inherits an armed
    // predecessor guard rather than clearing it. The guard may still be active
    // (two writes with no cycle reset between them) or carried across the
    // inputCycle reset that beginCliWriteCycle() runs before every write. The
    // original owning write's defer keeps deciding whether the predecessor
    // terminal is still ambiguous.
    let droppedFoldedCarry = false;
    if (!defer) {
      const inherited = this.predecessorHold ?? this.pendingPredecessorInheritance;
      if (inherited) {
        this.pendingPredecessorInheritance = undefined;
        if (this.predecessorHold !== inherited) {
          this.predecessorHold = inherited;
          // Re-arm only the remaining monotonic span: the bound is anchored to
          // the first arm and is immune to wall-clock steps.
          this.rearmPredecessorHoldWatchdog(inherited);
        }
        this.rootDoneAvailableForWrite = false;
        return;
      }
    } else {
      // A new owning write supersedes any guard carried across the reset.
      droppedFoldedCarry = !!this.pendingPredecessorInheritance?.folded
        || !!this.predecessorHold?.folded;
      this.pendingPredecessorInheritance = undefined;
    }
    this.clearPredecessorHoldTimer();
    const hold = defer && this.programStatusAuthority
      && this.lastRootReport !== undefined
      && (this.lastRootReport.state === 'working' || this.lastRootReport.state === 'blocked')
      ? { defer, folded: false, deadlineMonotonic: 0 } : undefined;
    this.predecessorHold = hold;
    if (hold) {
      this.armPredecessorHoldWatchdog(hold);
    } else if (droppedFoldedCarry) {
      // The reset preserved the folded root terminal so the carry could publish
      // it. A defer-bearing write now owns the cycle but cannot arm a fresh
      // hold (the root is already terminal), so hand that terminal back to the
      // normal empty-table authority fallback instead of leaving an orphan
      // terminal record with no release path.
      this.releaseCarriedFoldedTerminal();
    }
    this.rootDoneAvailableForWrite = false;
  }

  /** Drop a folded root terminal a carried guard preserved across reset and
   *  arm the standard bounded authority fallback when nothing is busy. When
   *  busy children/evicted ids remain, keep the root terminal so the child
   *  closure publishes it once the busy set drains; deleting it would strand
   *  authority with no timer and no terminal. */
  private releaseCarriedFoldedTerminal(): void {
    const hasBusy = this.hasBusyProgramStatus();
    const root = this.programStatusRecords.get('');
    const rootTerminal = !!root && (root.state === 'done' || root.state === 'idle' || root.state === 'error');
    if (!hasBusy && rootTerminal) {
      this.programStatusRecords.delete('');
    }
    // Recompute cached block/error DTOs from the surviving records: with busy
    // children retained (ADV2) a blocked child must keep its block info rather
    // than being wiped by an unconditional clear.
    this.refreshProgramStatusInfo();
    this.clearProgramStatusFallback();
    this.programStatusAuthority = true;
    if (!hasBusy && this.programStatusRecords.size === 0) {
      this.programStatusFallbackTimer = setTimeout(() => {
        this.programStatusFallbackTimer = null;
        this.exitProgramStatusAuthority();
      }, PROGRAM_STATUS_FALLBACK_MS);
      this.programStatusFallbackTimer.unref?.();
    }
  }

  /**
   * Worker bounded recheck reached a terminal exit that does not publish an
   * idle edge itself (e.g. the start-cap busy return): release the hold so a
   * later child closure or root terminal takes the normal publish path.
   */
  releasePredecessorHold(): void {
    // A folded guard may have preserved the root terminal across resets. Once
    // released explicitly, hand that terminal back to the normal settlement
    // path (empty-table fallback, or retained root for a busy child drain) so
    // the release cannot strand authority with no timer.
    const hadFolded = !!this.predecessorHold?.folded
      || !!this.pendingPredecessorInheritance?.folded;
    this.predecessorHold = undefined;
    this.pendingPredecessorInheritance = undefined;
    this.clearPredecessorHoldTimer();
    if (hadFolded) this.releaseCarriedFoldedTerminal();
  }

  private armPredecessorHoldWatchdog(hold: PredecessorHold): void {
    const ms = effectivePredecessorHoldWatchdogMs();
    // Anchor the outer bound to the first arm on the monotonic clock so a
    // burst of inheriting writes cannot extend it and a wall-clock step cannot
    // move it.
    hold.deadlineMonotonic = monotonicNowMs() + ms;
    this.schedulePredecessorHoldWatchdog(hold, ms);
  }

  /** Re-arm a carried guard after its cycle reset disarmed the timer, keeping
   *  the original monotonic deadline (remaining span) rather than a fresh bound. */
  private rearmPredecessorHoldWatchdog(hold: PredecessorHold): void {
    const remainingMs = Math.max(0, hold.deadlineMonotonic - monotonicNowMs());
    this.schedulePredecessorHoldWatchdog(hold, remainingMs);
  }

  private schedulePredecessorHoldWatchdog(hold: PredecessorHold, delayMs: number): void {
    this.clearPredecessorHoldTimer();
    this.predecessorHoldTimer = setTimeout(() => {
      this.predecessorHoldTimer = null;
      // A newer write or an explicit release replaced the hold; it may live in
      // either the active slot or the reset carry.
      if (this.predecessorHold !== hold && this.pendingPredecessorInheritance !== hold) return;
      // Bounded fail-open backstop for recheck exits that consumed their
      // timer without driving an idle edge. Release and re-evaluate the
      // folded terminal through the normal publish path (applyProgramStatus
      // still refuses while busy).
      this.predecessorHold = undefined;
      this.pendingPredecessorInheritance = undefined;
      this.applyProgramStatus();
    }, delayMs);
    this.predecessorHoldTimer.unref?.();
  }

  private clearPredecessorHoldTimer(): void {
    if (this.predecessorHoldTimer) {
      clearTimeout(this.predecessorHoldTimer);
      this.predecessorHoldTimer = null;
    }
  }

  /** The latest root state this CLI process reported, including reports the
   *  detector did not act on (before the first write cycle). */
  lastProgramStatusReport(): ProgramStatusEvent['state'] | undefined {
    return this.lastRootReport?.state;
  }

  /** OSC 7501 currently holds the session busy with a `working` record (a
   *  `blocked` one waits on a human and is reported separately). */
  programStatusHeldWorking(): boolean {
    if (!this.programStatusAuthority || this.isIdle) return false;
    let working = this.evictedBusyIds.size > 0;
    for (const rec of this.programStatusRecords.values()) {
      if (rec.state === 'blocked') return false;
      if (rec.state === 'working') working = true;
    }
    return working;
  }

  /** Whether the current `working` hold arrived after the latest transcript
   *  terminal note. A busy report clears `transcriptTerminalObservedAtMs`;
   *  {@link noteTranscriptTerminal} sets it. This separates a successor's new
   *  working (which fireIdle() must not attribute to the completed predecessor)
   *  from the predecessor's own lingering working that predates its terminal
   *  and that fireIdle() is allowed to supersede via the transcript terminal. */
  hasWorkingAfterTranscriptTerminal(): boolean {
    return this.programStatusHeldWorking() && this.transcriptTerminalObservedAtMs === undefined;
  }

  /** Milliseconds since the last accepted OSC 7501 report. */
  programStatusQuietMs(now: number = Date.now()): number {
    return this.programStatusLastAtMs === 0 ? Number.POSITIVE_INFINITY : now - this.programStatusLastAtMs;
  }

  /** OSC 7501 holds the session busy: a `working` or `blocked` record. The
   *  same condition on which fireIdle() and adoptPromptReady() refuse to end
   *  the turn — for a caller that would otherwise end it from the screen. */
  programStatusHeldBusy(): boolean {
    return this.programStatusAuthority && this.hasBusyProgramStatus();
  }

  /**
   * Drop a `working` hold the caller has proven stale from other evidence: the
   * CLI's transcript closed the turn with nothing written since, and the
   * screen shows its idle prompt. OSC 7501 has no heartbeat, so a lost
   * terminal report (or a child id that never reports back) would otherwise
   * keep the session busy forever. Leaves authority mode — the next report
   * re-engages it, and until then a busy redraw can still flip the session
   * back through idleToBusyPattern. Never releases a `blocked` record.
   */
  releaseStaleProgramStatus(): boolean {
    if (!this.programStatusHeldWorking() || this.isStartupPending()) return false;
    this.dropProgramStatusState({ clearLastRootReport: true });
    this.markStartupComplete();
    this.markIdle('external');
    return true;
  }

  /**
   * Drop a startup-era OSC 7501 `blocked` or `working` hold that outlived the
   * first-prompt hard cap while OSC and PTY stayed silent and the live screen
   * positively proved an unblocked, empty composer. Scoped strictly to pre-first-
   * idle startup so a post-startup `blocked` permission gate is never dropped
   * here. Leaves authority mode cleanly without firing a synthetic idle edge —
   * the caller's first-prompt hard-cap path drives readiness from here, and any
   * later OSC 7501 report re-engages authority as usual.
   */
  releaseStaleStartupProgramStatus(): boolean {
    if (this.firstIdlePublished || !this.programStatusAuthority || !this.hasBusyProgramStatus()) return false;
    if (this.isStartupPending()) return false;
    this.dropProgramStatusState({ clearLastRootReport: true });
    return true;
  }

  /** Latest blocked record, for a later wait-card. Never logged here. */
  programStatusBlock(): ProgramStatusBlock | null {
    return this.programStatusBlockInfo;
  }

  /** The structured bridge closed the latest native turn in this input cycle.
   * Ordinary screen/pre-start ready signals do not provide this evidence. */
  noteTranscriptTerminal(): void {
    if (this.yieldsToTranscriptTerminal) this.transcriptTerminalObservedAtMs ??= Date.now();
  }

  noteTranscriptTurnStarted(): void {
    this.transcriptTerminalObservedAtMs = undefined;
  }

  /** Called only after a fresh authoritative screen proves the idle composer.
   * A completed async question may retain a blocked child record. Retire only
   * question records after both the transcript and OSC have settled; preserve
   * permission gates, active children and unknown evicted busy records. */
  releaseStaleQuestionStatus(): boolean {
    const quiescenceMs = effectiveQuiescenceMs();
    if (!this.yieldsToTranscriptTerminal || this.isStartupPending()
      || this.transcriptTerminalObservedAtMs === undefined
      || Date.now() - this.transcriptTerminalObservedAtMs < quiescenceMs
      || this.programStatusQuietMs() < quiescenceMs
      || this.programStatusBlockInfo?.kind !== 'question'
      || this.evictedBusyIds.size > 0) return false;
    for (const [id, record] of this.programStatusRecords) {
      if (record.state === 'blocked' && record.kind !== 'question') return false;
      if (id !== '' && record.state === 'working') return false;
    }
    this.dropProgramStatusState({ clearLastRootReport: true });
    this.markStartupComplete();
    this.markIdle('external');
    return true;
  }

  programStatusError(): string | undefined {
    return this.programStatusErrorMsg;
  }

  /** External idle source — lets transcript-driven detectors (Claude jsonl
   *  Stop, Codex rollout assistant_final, CoCo events.jsonl finish_reason
   *  stop) push idle without waiting for screen-pattern + quiescence to
   *  agree. Idempotent within a turn (gated by isIdle); reset() re-arms it
   *  for the next turn — same lifecycle as the internal markIdle path. */
  fireIdle(): void {
    if (this.isIdle) return;
    // A transcript Stop must not flush queued input into a permission or
    // question prompt that OSC 7501 still reports as working or blocked.
    if (this.programStatusAuthority && this.hasBusyProgramStatus()) {
      // Opt-in: the transcript's exact terminal outranks a `working` that
      // also covers work beyond the turn (an active goal), or whose closing
      // report never arrived. Never a `blocked` record: a human gate.
      if (!this.yieldsToTranscriptTerminal || this.hasBlockedProgramStatus()) return;
      // Clear lastRootReport too: otherwise the very next inputCycle reset
      // (such as a post-turn /rename, which emits no OSC 7501 reports) would
      // resurrect this superseded working report as authoritative busy.
      this.dropProgramStatusState({ clearLastRootReport: true });
    }
    // The worker's bounded start-grace recheck drives this edge as the
    // designated takeover for an unconfirmed write; the pending-predecessor
    // hold must not withhold it.
    this.predecessorHold = undefined;
    this.pendingPredecessorInheritance = undefined;
    // Actual transcript completion proves the session initialized, even if
    // its loaded banner was omitted or the operator customized the footer.
    this.markStartupComplete();
    this.markIdle('external');
  }

  /** The worker published prompt-ready on evidence of its own (the
   *  first-prompt-timeout screen probe, a ready-gate settle, …) without this
   *  detector having reported idle. Take that as this cycle's idle edge, minus
   *  the callback the worker has just acted on, so the next explicit busy
   *  marker is reported. Otherwise the edge stays disarmed until the detector
   *  publishes an idle of its own — after the next turn — and that whole turn
   *  reads as idle. No-op once this cycle already has its idle edge. */
  adoptPromptReady(): void {
    if (this.isIdle || this.busyTransitionArmed) return;
    // An OSC 7501 working/blocked turn outranks a worker-side ready, as in
    // fireIdle(): adopting it would mask the stale-working release and the
    // busy edge that report must still produce.
    if (this.programStatusAuthority && this.hasBusyProgramStatus()) return;
    // The worker accepted a ready edge on its own evidence; any pending
    // predecessor hold is superseded by this cycle's ready commit.
    this.predecessorHold = undefined;
    this.pendingPredecessorInheritance = undefined;
    // The next feed() starts a fresh cycle from here (and drops the stale tail).
    this.isIdle = true;
    this.firstIdlePublished = true;
    this.busyTransitionArmed = true;
  }

  /** Read-only view of the current cycle's idle edge (no side effects). */
  isIdleNow(): boolean {
    return this.isIdle;
  }

  /** Whether the input prompt is CURRENTLY rendered on screen, regardless of
   *  the quiescence window that gates `isIdle`. The prompt can be visible
   *  hundreds of milliseconds before the idle edge fires: callers that hold a
   *  bounded wait for transcript closing records use this to stand down when
   *  the idle edge is imminent instead of racing it. A `working` screen
   *  (spinner, no prompt) returns false, so a turn stuck under a held busy
   *  status with no idle edge still gets its fallback exit. */
  screenShowsPrompt(): boolean {
    if (!this.readyPattern) return false;
    let screen = '';
    try { screen = this.captureStartupScreen?.() ?? ''; } catch { return false; }
    const stripped = this.stripAnsi(screen);
    return this.readyPattern.test(stripped) || this.readyPattern.test(this.outputTail);
  }

  /** Shared by the worker's screen-ready and hard-timeout write paths. */
  isStartupPending(): boolean {
    return this.startupPending && !this.startupComplete;
  }

  /** Initialization is not a synthetic turn completion. */
  private markStartupComplete(): void {
    this.startupComplete = true;
    this.startupPending = false;
    this.startupTail = '';
    this.startupTailStripped = '';
    this.startupHistorySeen = false;
  }

  /** Positive initialization evidence, retained across resync/turn resets. */
  isStartupComplete(): boolean {
    return this.startupComplete;
  }

  /**
   * Startup-banner evidence read from an authoritative screen snapshot.
   *
   * feed() is the only other source of that evidence, and on a snapshot-based
   * backend it cannot carry it: ZMX's screen source is `zmx history`, which
   * returns the current screen instead of an append-only byte stream. Only a
   * snapshot that extends the previous one is published as PTY data; an
   * in-place repaint — exactly what `model: loading` → `model: <real>` is — is
   * published as a screen resync, which deliberately never reaches feed(). The
   * startup hold could therefore never be released on that backend and queued
   * input was held for the lifetime of the session.
   *
   * Deliberately narrower than feed(): it touches ONLY the startup latch, never
   * outputTail / readySeen / spinner / quiescence state, and it neither arms
   * nor fires a timer. Initialization allows the worker's existing type-ahead
   * path, but does not prove idle: readyPattern plus quiescence still gate that
   * independently. It does lift a veto: a quiescence check that
   * fed data had already armed, and that isStartupPending() was rejecting, can
   * complete afterwards. That is the point of the hold, not a bypass of it —
   * the evidence behind that check still came from feed().
   *
   * Unlike feed(), ready does NOT win unconditionally here. A snapshot carries
   * spatial order, and history includes scrollback: an initialized banner left
   * above the viewport by an earlier CLI generation must not release a hold
   * that the live banner still reports as loading. The lower banner wins.
   *
   * Returns true only on the transition that completes startup (for logging).
   */
  observeStartupScreen(screen: string): boolean {
    if (this.startupComplete || !this.startupPendingPattern) return false;
    const text = this.stripAnsi(screen);
    const pendingAt = lastMatchIndex(this.startupPendingPattern, text);
    const readyAt = this.startupReadyPattern
      ? lastMatchIndex(this.startupReadyPattern, text)
      : -1;
    if (readyAt >= 0 && readyAt > pendingAt) {
      this.startupComplete = true;
      this.startupPending = false;
      this.startupTail = '';
      this.startupTailStripped = '';
      this.publishHeldProgramStatusTerminal();
      return true;
    }
    if (pendingAt >= 0) this.startupPending = true;
    return false;
  }

  /** Full snapshot evidence, separate from feed(): history must never seed
   * readySeen, quiescence, or a synthetic turn completion. Also handles warm
   * reattach, where this detector has never observed the loading banner. */
  observeStartupHistory(history: string): boolean {
    if (this.startupComplete || !this.startupReadyFromHistory?.(this.stripAnsi(history))) return false;
    this.startupComplete = true;
    this.startupPending = false;
    this.startupTail = '';
    this.startupTailStripped = '';
    this.publishHeldProgramStatusTerminal();
    return true;
  }

  dispose(): void {
    this.clearTimer();
    this.clearProgramStatusFallback();
    this.clearPredecessorHoldTimer();
    this.awaitingCycleBusy = false;
    this.programStatusAuthority = false;
    this.programStatusRecords.clear();
    this.evictedBusyIds.clear();
    this.programStatusBlockInfo = null;
    this.programStatusErrorMsg = undefined;
    this.rootClearedAwaitingChildren = false;
    this.predecessorHold = undefined;
    this.pendingPredecessorInheritance = undefined;
    this.idleCallback = null;
    this.busyCallback = null;
    this.busyTransitionArmed = false;
    this.staticBusyLatch = false;
    this.staticBusyClearTailPos = -1;
  }

  private quiescenceCheck(): void {
    this.quiescenceTimer = null;
    if (this.programStatusAuthority) return;
    if (this.isIdle) return;
    if (this.isStartupPending()) {
      if (!this.startupHistorySeen || !this.startupResume || !this.captureStartupScreen) return;
      let screen: string;
      try { screen = this.captureStartupScreen(); } catch { return; }
      if (!this.startupResume.isReady(screen)) return;
      this.markStartupComplete();
    }
    // Explicit static-busy evidence (capacity queue): the screen is not
    // quiescing into a prompt — it is parked on a queue notice. Do not mark
    // idle and do not re-arm: the latch clears on the composer redraw, whose
    // feed() re-arms quiescence.
    if (this.staticBusyLatch) return;
    const spinnerGuardMs = effectiveSpinnerGuardMs();
    const sinceSpinner = Date.now() - this.lastSpinnerAt;
    if (sinceSpinner < spinnerGuardMs) {
      this.quiescenceTimer = setTimeout(
        () => this.quiescenceCheck(),
        spinnerGuardMs - sinceSpinner + 200,
      );
      return;
    }
    this.markIdle('screen');
  }

  private markIdle(source: IdleEvidenceSource): void {
    // Single chokepoint for every program-status terminal outlet
    // (applyProgramStatus, seedReadyEvidence, resetReadyEvidence,
    // publishHeldProgramStatusTerminal): a folded predecessor hold still
    // withholds the stale predecessor terminal while the owning write is
    // unconfirmed. The worker only applies its pre-start defer gate to
    // non-program-status sources, so this guard is what closes the OSC
    // bypass. External/screen edges are not blocked — fireIdle() clears the
    // hold before the bounded recheck takes over.
    if (source === 'program-status'
      && (this.predecessorHold?.folded || this.pendingPredecessorInheritance?.folded)) return;
    this.isIdle = true;
    // One-shot, permanent for this spawn: reset()/resetReadyEvidence() do not
    // clear it, so the extended first-prompt window never applies twice.
    this.firstIdlePublished = true;
    // Arm before the callback: markPromptReady may synchronously flush queued
    // botmux input and call reset(), which must win and disarm this edge.
    this.busyTransitionArmed = true;
    this.outputTail = '';
    this.clearTimer();
    this.idleCallback?.(source);
  }

  private clearTimer(): void {
    if (this.quiescenceTimer) {
      clearTimeout(this.quiescenceTimer);
      this.quiescenceTimer = null;
    }
  }

  private stripAnsi(str: string): string {
    return stripAnsiScreenText(str);
  }

  private observeStartupChunk(data: string, strippedData?: string): void {
    if (this.startupComplete || !this.startupPendingPattern) return;
    // Preserve raw chunks until decoding: an ANSI style sequence can be
    // split between reads right before `loading`. Per-chunk stripping would
    // leave escape fragments inside the word and miss the startup hold.
    const prevTail = this.startupTail;
    const rawStartup = prevTail.length === 0 ? data : prevTail + data;
    let startup: string;
    let prevSafe = false;
    if (prevTail.length === 0) {
      startup = strippedData ?? this.stripAnsi(data);
      prevSafe = true;
    } else if (this.startupTailStripped !== null) {
      // Previous tail had no ESC (\x1b), so no multi-byte ANSI escape sequence
      // can straddle the prevTail/data boundary.
      startup = this.startupTailStripped + (strippedData ?? this.stripAnsi(data));
      prevSafe = true;
    } else {
      startup = this.stripAnsi(rawStartup);
    }

    // Initialization is monotonic for this CLI process. A restored pane may
    // seed its entire history in one chunk, including a quoted loading
    // banner after the actual loaded banner. Treat that exactly like two
    // feeds: once fully initialized, later text cannot re-arm startup.
    if (this.startupReadyPattern && testRegex(this.startupReadyPattern, startup)) {
      this.markStartupComplete();
      this.publishHeldProgramStatusTerminal();
      return;
    }
    if (!this.startupHistorySeen && this.startupResume && testRegex(this.startupResume.historyPattern, startup)) {
      this.startupHistorySeen = true;
    }
    if (!this.startupPending && testRegex(this.startupPendingPattern, startup)) {
      this.startupPending = true;
    }
    // Keep split banner evidence without retaining startup output
    // indefinitely. Unlike outputTail this survives a per-turn reset.
    if (rawStartup.length > 8_192) {
      this.startupTail = rawStartup.slice(-8_192);
      this.startupTailStripped = ANSI_OR_SHIFT_RE.test(this.startupTail) ? null : this.startupTail;
    } else {
      this.startupTail = rawStartup;
      this.startupTailStripped = prevSafe && data.indexOf('\x1b') === -1 ? startup : null;
    }
  }

  /** Prompt evidence retained while OSC 7501 owns idle, for the fallback only. */
  private rememberHeuristicTail(stripped: string): void {
    if (this.outputTail.length === 0 && stripped.length <= 500) {
      this.outputTail = stripped;
    } else {
      this.outputTail = (this.outputTail + stripped).slice(-500);
    }
    const tailDiffers = this.outputTail !== stripped;
    if (this.readyPattern && (
      this.readyPattern.test(stripped)
      || (tailDiffers && this.readyPattern.test(this.outputTail))
    )) {
      this.readySeen = true;
      this.tagReadyEvidence(stripped, tailDiffers);
    }
  }

  /** Tag the latest ready match weak when it exists only through the
   *  cursor-addressed rule arm (the strong sibling matches neither the
   *  current chunk nor the rolling tail). Adapters without a declared strong
   *  pattern always produce strong evidence. */
  private tagReadyEvidence(stripped: string, tailDiffers = true): void {
    if (!this.readyPatternStrong) {
      this.readyEvidenceWeak = false;
      return;
    }
    const strong = this.readyPatternStrong.test(stripped)
      || (tailDiffers && this.readyPatternStrong.test(this.outputTail));
    this.readyEvidenceWeak = !strong;
  }

  /** True when the current ready evidence matched ONLY the weak rule-joined
   *  arm. The worker requires a rendered-viewport composer check before
   *  admitting a first prompt on weak traex evidence. */
  isReadyEvidenceWeak(): boolean {
    return this.readyEvidenceWeak;
  }

  private hasBusyProgramStatus(): boolean {
    if (this.evictedBusyIds.size > 0) return true;
    for (const rec of this.programStatusRecords.values()) {
      if (rec.state === 'working' || rec.state === 'blocked') return true;
    }
    return false;
  }

  private hasBlockedProgramStatus(): boolean {
    for (const rec of this.programStatusRecords.values()) {
      if (rec.state === 'blocked') return true;
    }
    return false;
  }

  private isTerminalProgramStatus(): boolean {
    if (this.hasBusyProgramStatus()) return false;
    const root = this.programStatusRecords.get('');
    return !!root && (root.state === 'done' || root.state === 'idle' || root.state === 'error');
  }

  /** A terminal OSC snapshot waits out an explicit loading banner. Publishing
   *  idle first would be swallowed by the startup hold and never retried. */
  private publishHeldProgramStatusTerminal(): void {
    if (!this.programStatusAuthority || this.isStartupPending()) return;
    if (!this.isTerminalProgramStatus() || this.isIdle) return;
    if (this.holdTerminalForSubmitBusy()) return;
    this.markIdle('program-status');
  }

  /** programStatusSubmitAwaitsBusy: whether this terminal report must wait for
   *  the submit's busy report. While it waits, a fallback timer runs to the
   *  deadline fixed at reset(); repeated reports re-arm it for the remaining
   *  time only. At the deadline the detector leaves authority and the screen
   *  decides. */
  private holdTerminalForSubmitBusy(): boolean {
    return this.armSubmitBusyFallback();
  }

  /** While a submit is waiting for its first busy report, keep authority alive
   *  to the deadline fixed at reset() and arm (or re-arm for the remaining time
   *  only) the timer that drops it. Returns false when no submit is waiting
   *  (opt-in off, busy already seen, or deadline passed); the caller then takes
   *  the ordinary path (publish the terminal, or leave authority). A `clear`
   *  that empties the records must call this: reset() withholds its own timer
   *  while a busy record is held, so the record the clear just removed leaves
   *  nothing that would otherwise release the hold. */
  private armSubmitBusyFallback(): boolean {
    if (this.submitBusyDeadlineMs === 0) return false;
    const remaining = this.submitBusyDeadlineMs - Date.now();
    if (remaining <= 0) {
      this.submitBusyDeadlineMs = 0;
      return false;
    }
    this.clearProgramStatusFallback();
    this.programStatusFallbackTimer = setTimeout(() => {
      this.programStatusFallbackTimer = null;
      this.submitBusyDeadlineMs = 0;
      this.exitProgramStatusAuthority();
    }, remaining);
    return true;
  }

  /** The validated table record for a non-`clear` report. */
  private programStatusRecordFrom(event: ProgramStatusEvent): ProgramStatusRecord {
    const state = event.state as ProgramStatusRecord['state'];
    const kind = state === 'blocked' && event.kind && PROGRAM_STATUS_KINDS.has(event.kind)
      ? event.kind as ProgramStatusBlock['kind']
      : undefined;
    const progress = (state === 'working' || state === 'blocked')
      && typeof event.progress === 'number'
      && Number.isInteger(event.progress)
      && event.progress >= 0
      && event.progress <= 100
      ? event.progress
      : undefined;
    const app = typeof event.app === 'string' && PROGRAM_STATUS_APP.test(event.app)
      ? event.app
      : undefined;
    return {
      state,
      kind,
      msg: typeof event.msg === 'string' ? sanitizeProgramStatusMsg(event.msg) : undefined,
      progress,
      app,
      at: ++this.programStatusClock,
    };
  }

  private applyProgramStatus(): void {
    const busy = this.hasBusyProgramStatus();
    this.refreshProgramStatusInfo();
    if (busy) {
      this.lockProgramStatusBusy();
      return;
    }
    if (this.isTerminalProgramStatus()) {
      // A loading banner is still explicit evidence. OSC idle/done/error
      // must not retire that hold; the ready banner publishes the turn.
      if (this.isStartupPending()) return;
      this.markStartupComplete();
      if (this.holdTerminalForSubmitBusy()) return;
      if (!this.isIdle) this.markIdle('program-status');
      return;
    }
    if (this.rootClearedAwaitingChildren && !this.programStatusRecords.has('')) {
      this.rootClearedAwaitingChildren = false;
      if (!this.armSubmitBusyFallback()) this.exitProgramStatusAuthority();
    }
  }

  /** Block and error details derived from the current records. */
  private refreshProgramStatusInfo(): void {
    let blocked: ProgramStatusRecord | undefined;
    for (const rec of this.programStatusRecords.values()) {
      if (rec.state === 'blocked' && (!blocked || rec.at > blocked.at)) blocked = rec;
    }
    if (blocked) {
      this.programStatusBlockInfo = {
        ...(blocked.kind ? { kind: blocked.kind } : {}),
        ...(blocked.msg !== undefined ? { msg: blocked.msg } : {}),
      };
    } else {
      this.programStatusBlockInfo = null;
    }
    const root = this.programStatusRecords.get('');
    this.programStatusErrorMsg = root?.state === 'error' ? root.msg : undefined;
  }

  private lockProgramStatusBusy(): void {
    this.clearTimer();
    // PTY output between the published idle edge and this report (a local /
    // web-terminal input, or a report-less command the screen just settled)
    // already cleared `isIdle`, while the one-shot busy edge stays armed.
    // Taking OSC authority here must still emit that edge: once authoritative,
    // the later painted Working row can no longer trip idleToBusyPattern in
    // feed(), so without this the whole locally started turn reads as idle.
    const wasIdle = this.isIdle || this.busyTransitionArmed;
    this.isIdle = false;
    this.busyTransitionArmed = false;
    if (wasIdle) this.busyCallback?.();
  }

  private deleteProgramStatusSubtree(id: string): void {
    const prefix = `${id}/`;
    for (const key of [...this.programStatusRecords.keys()]) {
      if (key === id || key.startsWith(prefix)) this.programStatusRecords.delete(key);
    }
    for (const key of [...this.evictedBusyIds]) {
      if (key === id || key.startsWith(prefix)) this.evictedBusyIds.delete(key);
    }
  }

  private evictProgramStatusRecords(): void {
    while (this.programStatusRecords.size > PROGRAM_STATUS_RECORD_CAP) {
      let oldestId: string | null = null;
      let oldestAt = Infinity;
      // Pass 1: Prioritize evicting terminal child records (idle / done / error)
      // so long-running working/blocked children are not prematurely purged.
      for (const [id, rec] of this.programStatusRecords) {
        if (id === '') continue;
        const isTerminal = rec.state === 'idle' || rec.state === 'done' || rec.state === 'error';
        if (isTerminal && rec.at < oldestAt) {
          oldestAt = rec.at;
          oldestId = id;
        }
      }
      // Pass 2: If no terminal children remain, evict oldest non-root child,
      // and retain sticky busy evidence so a terminal root cannot prematurely idle.
      if (oldestId === null) {
        for (const [id, rec] of this.programStatusRecords) {
          if (id === '') continue;
          if (rec.at < oldestAt) {
            oldestAt = rec.at;
            oldestId = id;
          }
        }
      }
      if (oldestId === null) return;
      const rec = this.programStatusRecords.get(oldestId);
      if (rec && (rec.state === 'working' || rec.state === 'blocked')) {
        this.evictedBusyIds.add(oldestId);
        if (this.evictedBusyIds.size > PROGRAM_STATUS_EVICTED_BUSY_CAP) {
          const oldest = this.evictedBusyIds.values().next().value;
          if (oldest) this.evictedBusyIds.delete(oldest);
        }
      }
      this.programStatusRecords.delete(oldestId);
    }
  }

  /** Leave authority with an empty state table; the screen path owns idle. */
  private dropProgramStatusState(opts: { clearLastRootReport?: boolean; keepInheritance?: boolean } = {}): void {
    this.programStatusAuthority = false;
    this.programStatusRecords.clear();
    this.evictedBusyIds.clear();
    this.programStatusBlockInfo = null;
    this.programStatusErrorMsg = undefined;
    this.rootClearedAwaitingChildren = false;
    this.predecessorHold = undefined;
    if (!opts.keepInheritance) this.pendingPredecessorInheritance = undefined;
    this.clearProgramStatusFallback();
    // reset() only rehydrates busy roots. Preserve terminal reports as native
    // readiness evidence: TraeX first-input admission still consumes them.
    if (opts.clearLastRootReport
      && (this.lastRootReport?.state === 'working' || this.lastRootReport?.state === 'blocked')) {
      this.lastRootReport = undefined;
      this.rootDoneAvailableForWrite = false;
      this.previousClaudeDone = undefined;
    }
  }

  private exitProgramStatusAuthority(): void {
    const wasActive = this.programStatusAuthority;
    this.programStatusAuthority = false;
    this.programStatusRecords.clear();
    this.evictedBusyIds.clear();
    this.programStatusBlockInfo = null;
    this.programStatusErrorMsg = undefined;
    this.rootClearedAwaitingChildren = false;
    this.predecessorHold = undefined;
    this.pendingPredecessorInheritance = undefined;
    this.clearProgramStatusFallback();
    if (!wasActive || this.isIdle) return;
    if (this.readyPattern && !this.readySeen) return;
    this.clearTimer();
    this.quiescenceTimer = setTimeout(() => this.quiescenceCheck(), effectiveQuiescenceMs());
  }

  private clearProgramStatusFallback(): void {
    if (this.programStatusFallbackTimer) {
      clearTimeout(this.programStatusFallbackTimer);
      this.programStatusFallbackTimer = null;
    }
  }
}

interface ProgramStatusRecord {
  state: Exclude<ProgramStatusEvent['state'], 'clear'>;
  kind?: ProgramStatusBlock['kind'];
  msg?: string;
  progress?: number;
  app?: string;
  at: number;
}

function sanitizeProgramStatusMsg(msg: string): string | undefined {
  const cleaned = msg
    .replace(PROGRAM_STATUS_CONTROL, '')
    .replace(PROGRAM_STATUS_BIDI, '')
    .replace(PROGRAM_STATUS_ZERO_WIDTH, '')
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function isProgramStatusId(id: string): boolean {
  if (id.length === 0 || id.length > 128) return false;
  const parts = id.split('/');
  if (parts.length > 8) return false;
  return parts.every(part => PROGRAM_STATUS_ID_SEGMENT.test(part));
}

const globalRegexCache = new WeakMap<RegExp, RegExp>();

/** Return a cached global clone of `re` with `lastIndex` reset to 0.
 *  Always clones (even when `re` already carries the `g` flag) so caller-owned
 *  `RegExp.lastIndex` state is never observed or mutated. */
function getGlobalRegex(re: RegExp): RegExp {
  let cached = globalRegexCache.get(re);
  if (!cached) {
    const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
    cached = new RegExp(re.source, flags);
    globalRegexCache.set(re, cached);
  }
  cached.lastIndex = 0;
  return cached;
}

/** Test whether `re` matches anywhere in `s` without mutating caller `lastIndex`. */
function testRegex(re: RegExp, s: string): boolean {
  if (!re.global && !re.sticky) return re.test(s);
  return getGlobalRegex(re).test(s);
}

/** Find the LAST match index of a regex in a string, or -1. Handles
 *  non-global regexes via a cached global clone without mutating `re.lastIndex`. */
function lastMatchIndex(re: RegExp, s: string): number {
  const g = getGlobalRegex(re);
  let last = -1;
  let m: RegExpExecArray | null;
  while ((m = g.exec(s)) !== null) {
    last = m.index;
    if (g.lastIndex === m.index) g.lastIndex++;
  }
  return last;
}

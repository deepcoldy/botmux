/** Read-only classification. Time is measured on the receiving daemon's monotonic clock. */
export type WatchdogMode = 'off' | 'dry-run' | 'enforce';

export interface WatchdogPolicy {
  mode: WatchdogMode;
  bEnforce: boolean;
  tickMs: number;
  ttlMs: number;
  aMs: number;
  bMs: number;
  escalateMs: number;
  invalid: boolean;
}

const PREFIX = 'BOTMUX_WORKER_WATCHDOG_';
const DEFAULTS: WatchdogPolicy = {
  mode: 'dry-run', bEnforce: false, invalid: false,
  tickMs: 30_000, ttlMs: 45_000, aMs: 120_000, bMs: 600_000, escalateMs: 65 * 60_000,
};

export function readWatchdogPolicy(env: Readonly<Record<string, string | undefined>>): WatchdogPolicy {
  const mode = env[`${PREFIX}MODE`] ?? DEFAULTS.mode;
  const b = env[`${PREFIX}B_ENFORCE`] ?? '0';
  const ms = (name: string, fallback: number): number => {
    const raw = env[PREFIX + name];
    return raw === undefined ? fallback : /^\d{1,8}$/.test(raw) ? Number(raw) : NaN;
  };
  const tickMs = ms('TICK_MS', DEFAULTS.tickMs);
  const ttlMs = ms('TTL_MS', DEFAULTS.ttlMs);
  const aMs = ms('A_MS', DEFAULTS.aMs);
  const bMs = ms('B_MS', DEFAULTS.bMs);
  const escalateMs = ms('ESCALATE_MS', DEFAULTS.escalateMs);
  const valid = (mode === 'off' || mode === 'dry-run' || mode === 'enforce')
    && (b === '0' || b === '1') && tickMs >= 1_000 && tickMs <= 60_000
    && ttlMs >= tickMs && ttlMs <= 120_000 && aMs >= DEFAULTS.aMs && aMs > ttlMs
    && bMs >= DEFAULTS.bMs && bMs > aMs
    && escalateMs >= DEFAULTS.escalateMs && escalateMs > bMs && escalateMs <= 24 * 60 * 60_000;
  if (!valid) return { ...DEFAULTS, invalid: true };
  return { mode, bEnforce: b === '1', tickMs, ttlMs, aMs, bMs, escalateMs, invalid: false };
}

export function watchdogPolicyKey(p: WatchdogPolicy): string {
  return JSON.stringify([p.mode, p.bEnforce, p.tickMs, p.ttlMs, p.aMs, p.bMs, p.escalateMs, p.invalid]);
}

export interface WatchdogCursor {
  /** Changes on a source change, rotation, lost coverage, or a turn/generation change. */
  source: string;
  epoch: number;
  sequence: number;
}

/** No terminal text, prompt, command, caller identity or CLI credentials cross this port. */
export interface WorkerWatchdogEvidence {
  cliGeneration: number;
  captureRevision: number;
  turnId?: string;
  dispatchAttempt?: number;
  started: boolean;
  readyAfterStartup: boolean;
  queueDepth: number;
  eligibleAgeMs?: number;
  headSequence?: number;
  queueGate: 'busy' | 'other' | 'unknown';
  turn: 'open' | 'ended' | 'unknown';
  composer: 'ready' | 'busy' | 'unknown';
  wait: 'clear' | 'waiting' | 'unknown';
  cliAlive?: boolean;
  /** Positive same-turn evidence supplied by an adapter with complete wait coverage. */
  runnableDeadlinePassed?: boolean;
  /** Corroboration only; never a substitute for the exact native terminal. */
  sawEviction?: boolean;
  pty?: WatchdogCursor;
  api?: WatchdogCursor;
  state?: WatchdogCursor;
  /** Even a partial/uncategorized output stream can disprove quiet. */
  outputSequence: number;
  /** Changes if the worker's structured source changes, even without a qualified cursor. */
  bridgeSequence: number;
  capabilityVersion: number;
}

export interface WatchdogSample {
  sequence: number;
  requestedAt: number;
  workerGeneration: number;
  processStart: string;
  /** These are receiver observations, not claims made by the worker. */
  ownsCurrentWorker: boolean;
  daemonGate: 'busy' | 'other' | 'unknown';
  evidence?: WorkerWatchdogEvidence;
}

export type WatchdogCase = 'A' | 'B' | 'A_suspect' | 'B_suspect' | 'UNKNOWN' | 'none';
export type WatchdogVerdict = 'clear' | 'observing' | 'suspect' | 'would_term' | 'manual_attention' | 'unknown';
export type WatchdogReason = 'not_current' | 'probe_unavailable' | 'stale_sample' | 'observation_gap'
  | 'startup_or_no_turn' | 'not_busy' | 'legitimate_wait' | 'queue_unknown' | 'no_eligible_head'
  | 'no_terminal' | 'no_composer' | 'no_progress_coverage' | 'no_wait_coverage' | 'cli_unverified'
  | 'waiting_window' | 'missing_busy_release' | 'open_turn_stalled' | 'manual_window';

export interface WatchdogDecision {
  case: WatchdogCase;
  verdict: WatchdogVerdict;
  reasonCodes: readonly WatchdogReason[];
  busyAgeMs: number;
}

function validCounter(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0;
}

function validCursor(c: WatchdogCursor | undefined): c is WatchdogCursor {
  return !!c && typeof c.source === 'string' && c.source.length > 0
    && validCounter(c.epoch) && validCounter(c.sequence);
}

function cursorChanged(a: WatchdogCursor | undefined, b: WatchdogCursor | undefined): boolean {
  return a?.source !== b?.source || a?.epoch !== b?.epoch || a?.sequence !== b?.sequence;
}

export class WorkerWatchdogTracking {
  private window?: {
    key: string;
    last: WatchdogSample;
    at: number;
    quietSince: number;
    subtype: WatchdogCase;
    subtypeSince: number;
    samples: number;
  };

  record(sample: WatchdogSample, p: WatchdogPolicy, now: number): WatchdogDecision {
    const clear = (reason: WatchdogReason, verdict: 'clear' | 'unknown' = 'clear'): WatchdogDecision => {
      this.window = undefined;
      return { case: verdict === 'unknown' ? 'UNKNOWN' : 'none', verdict, reasonCodes: [reason], busyAgeMs: 0 };
    };
    if (p.mode === 'off') return clear('not_busy');
    if (!sample.ownsCurrentWorker || !sample.processStart || !validCounter(sample.workerGeneration)) {
      return clear('not_current', 'unknown');
    }
    if (sample.daemonGate === 'other') return clear('not_busy');
    const e = sample.evidence;
    if (!e || sample.daemonGate !== 'busy') return clear('probe_unavailable', 'unknown');
    if (!validCounter(sample.sequence) || !Number.isFinite(now) || !Number.isFinite(sample.requestedAt)
      || sample.requestedAt > now || now - sample.requestedAt > p.ttlMs) return clear('stale_sample', 'unknown');
    if (e.readyAfterStartup !== true || e.started !== true || typeof e.turnId !== 'string' || !e.turnId
      || !validCounter(e.cliGeneration) || !validCounter(e.captureRevision)) return clear('startup_or_no_turn');
    if (e.wait === 'waiting') return clear('legitimate_wait');
    if (e.queueGate === 'other' || e.queueDepth === 0) return clear('no_eligible_head');
    if (e.queueGate !== 'busy' || !validCounter(e.queueDepth) || e.eligibleAgeMs === undefined
      || !Number.isFinite(e.eligibleAgeMs) || e.eligibleAgeMs < 0 || e.headSequence === undefined
      || !validCounter(e.headSequence)) return clear('queue_unknown', 'unknown');
    if (!validCounter(e.outputSequence) || !validCounter(e.bridgeSequence) || !validCounter(e.capabilityVersion)) {
      return clear('probe_unavailable', 'unknown');
    }

    const key = JSON.stringify([watchdogPolicyKey(p), sample.workerGeneration, sample.processStart,
      e.cliGeneration, e.captureRevision, e.turnId, e.dispatchAttempt, e.capabilityVersion, e.headSequence]);
    const prev = this.window;
    const same = prev?.key === key;
    if (same && (sample.sequence <= prev.last.sequence || now <= prev.at)) return clear('stale_sample', 'unknown');
    const contiguous = same && now - prev.at <= p.ttlMs;
    const v = prev?.last.evidence;
    const progress = !contiguous || !v || e.outputSequence !== v.outputSequence
      || e.bridgeSequence !== v.bridgeSequence || e.cliAlive !== v.cliAlive || e.wait !== v.wait
      || cursorChanged(e.pty, v.pty) || cursorChanged(e.api, v.api) || cursorChanged(e.state, v.state)
      || e.turn !== v.turn || e.composer !== v.composer || e.runnableDeadlinePassed !== v.runnableDeadlinePassed;
    const quietSince = contiguous && !progress ? prev.quietSince : now;
    const coverage = validCursor(e.pty) && validCursor(e.api) && validCursor(e.state)
      && new Set([e.pty.source, e.api.source, e.state.source]).size === 3;
    const reasons: WatchdogReason[] = [];
    let subtype: WatchdogCase = 'UNKNOWN';
    if (e.composer === 'ready' && e.cliAlive !== false && validCursor(e.pty)) {
      if (e.turn === 'ended' && e.wait === 'clear' && e.cliAlive === true) subtype = 'A';
      else if (e.sawEviction === true && e.turn !== 'open') subtype = 'A_suspect';
      else reasons.push(e.turn !== 'ended' ? 'no_terminal' : e.cliAlive !== true ? 'cli_unverified' : 'no_wait_coverage');
    } else if (e.turn === 'open' && e.cliAlive === true && coverage) {
      subtype = e.wait === 'clear' && e.runnableDeadlinePassed === true ? 'B' : 'B_suspect';
      if (subtype === 'B_suspect') reasons.push('no_wait_coverage');
    } else {
      if (!coverage) reasons.push('no_progress_coverage');
      if (e.cliAlive !== true) reasons.push('cli_unverified');
      if (e.turn === 'ended') reasons.push('no_composer');
    }
    if (same && !contiguous) reasons.push('observation_gap');
    const extend = contiguous && !progress && prev.subtype === subtype;
    const subtypeSince = extend ? prev.subtypeSince : now;
    const samples = extend ? prev.samples + 1 : 1;
    this.window = { key, last: sample, at: now, quietSince, subtype, subtypeSince, samples };
    const busyAgeMs = now - quietSince;
    if (subtype === 'UNKNOWN' || subtype === 'B_suspect') {
      if (e.cliAlive !== false && busyAgeMs >= p.escalateMs) {
        return { case: subtype, verdict: 'manual_attention', reasonCodes: [...reasons, 'manual_window'], busyAgeMs };
      }
    }
    if (subtype === 'UNKNOWN') return { case: subtype, verdict: 'unknown', reasonCodes: reasons, busyAgeMs };
    const threshold = subtype === 'A' || subtype === 'A_suspect' ? p.aMs : p.bMs;
    if (samples < 2 || now - subtypeSince < threshold) {
      return { case: subtype, verdict: 'observing', reasonCodes: [...reasons, 'waiting_window'], busyAgeMs };
    }
    if (subtype === 'A_suspect' || subtype === 'B_suspect') {
      return { case: subtype, verdict: 'suspect', reasonCodes: subtype === 'A_suspect' ? ['no_terminal'] : reasons, busyAgeMs };
    }
    return { case: subtype, verdict: 'would_term',
      reasonCodes: [subtype === 'A' ? 'missing_busy_release' : 'open_turn_stalled'], busyAgeMs };
  }
}

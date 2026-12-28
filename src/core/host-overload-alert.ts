/**
 * Host-overload alerting: watch the machine's 15-minute load average and memory
 * pressure, and fire a single Feishu DM to the bot owner when the host crosses
 * into an overloaded state (and one more when it recovers).
 *
 * Motivation: botmux already samples load/cpu/mem for the dashboard
 * (dashboard/resource-monitor-service.ts), but that path is purely passive — it
 * only feeds charts and never warns anyone. A cold-start that misses the 15s
 * readiness window (see the "bare-shell" false-death path) usually traces back
 * to the machine being overloaded, not to a config bug. This module turns the
 * already-collected signal into an actionable heads-up.
 *
 * Design:
 *  - Pure decision function {@link evaluateOverload} maps a reading + previous
 *    state to a next state and an optional alert action. No I/O, no timers, no
 *    Node globals — trivially unit-testable.
 *  - Hysteresis: enter at `load15 > cpuCount * enterLoadRatio` (or mem/swap over
 *    their enter thresholds); only clear once BELOW a lower exit threshold so a
 *    load hovering around the line can't flap and spam the owner.
 *  - Edge-triggered: exactly one "entered" alert per overload episode and one
 *    "recovered" alert when it ends. Steady-state (still overloaded / still
 *    healthy) produces no action.
 *  - A minimum re-alert interval guards against a long episode that dips just
 *    under the exit line and back repeatedly within a short window.
 */

import {
  TURN_REPLY_CARD_MAX_BYTES,
  turnReplyCardRequestBytes,
} from '../im/lark/turn-reply-card-size.js';

export interface OverloadThresholds {
  /** Logical CPU count used to normalise load average (os.cpus().length). */
  cpuCount: number;
  /** Enter overload when load15 > cpuCount * this. Default 1.5. */
  enterLoadRatio: number;
  /** Leave overload only when load15 <= cpuCount * this. Default 1.0. Must be <= enterLoadRatio. */
  exitLoadRatio: number;
  /** Enter memory overload at this used fraction (0..1), with PSI confirmation when sampled. Default 0.92. */
  enterMemUsedFrac: number;
  /** Clear memory overload at this used fraction (0..1) or when PSI has subsided. Default 0.85. */
  exitMemUsedFrac: number;
  /** Enter overload when swap-used fraction (0..1) >= this. Default 0.5. 0 disables. */
  enterSwapUsedFrac: number;
  /** Leave overload only when swap-used fraction <= this. Default 0.25. */
  exitSwapUsedFrac: number;
  /**
   * Optional host-wide CPU utilization dimension (0..100). The alert path
   * leaves this undefined (unchanged behaviour); the host-pressure reclaim
   * path supplies it so a CPU-bound host trips even when load15 lags.
   */
  enterCpuPct?: number;
  /** Leave only when host CPU <= this percent. Must be < enterCpuPct. */
  exitCpuPct?: number;
  /**
   * Minimum ms between two "entered" alerts. Even if the state machine leaves
   * and re-enters overload, suppress a fresh entered-alert within this window.
   * Default 15 min. The recovered-alert is never rate-limited (it ends noise).
   */
  minReAlertMs: number;
}

export const DEFAULT_OVERLOAD_THRESHOLDS: Omit<OverloadThresholds, 'cpuCount'> = {
  enterLoadRatio: 1.5,
  exitLoadRatio: 1.0,
  enterMemUsedFrac: 0.92,
  exitMemUsedFrac: 0.85,
  enterSwapUsedFrac: 0.5,
  exitSwapUsedFrac: 0.25,
  minReAlertMs: 15 * 60_000,
};

/** Parse a finite float from a raw env string; blank/garbage/failing-`isValid`
 *  → `fallback`. `isValid` defaults to non-negative (right for exit lines +
 *  minReAlertMs, where 0 is a legal "off"/"immediate" value); the enter
 *  thresholds pass stricter predicates (load must be > 0, mem must be in (0,1])
 *  so a degenerate `enter=0` can't sneak in — at enter=0 the 95% hysteresis
 *  clamp is still 0, breaking "exit strictly below enter" and (for mem) flapping
 *  entered/recovered every tick. Shared by {@link computeOverloadThresholds} so
 *  env-override precedence is testable without a live `process.env`. */
export function parseOverloadEnvFloat(
  raw: string | undefined,
  fallback: number,
  isValid: (n: number) => boolean = (n) => n >= 0,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && isValid(n) ? n : fallback;
}

const MIN_POSITIVE_THRESHOLD = 1e-6;
const MAX_CPU_COUNT = 1_000_000;
const HYSTERESIS_MARGIN = 0.95; // exit = 95% of enter when derived or misconfigured

/** Load threshold product; clamps overflow so a huge operator ratio can never
 *  poison comparisons with Infinity (the dimension simply never trips). */
function loadBar(cpuCount: number, ratio: number): number {
  const product = cpuCount * ratio;
  return Number.isFinite(product) ? product : Number.MAX_VALUE;
}

/** Validity predicates for the two enter dimensions — exported so the config
 *  normalizer, settings-write applier and Dashboard input share the exact same
 *  rule (single source of truth). The released config range is any finite
 *  positive load ratio / mem fraction in (0,1]; the strict exit<enter invariant
 *  for degenerate values (e.g. subnormal `5e-324`) is handled by
 *  {@link deriveStrictExit} rather than rejecting the saved value, so config
 *  that worked before keeps working (G5). */
export const isValidEnterLoadRatio = (n: number): boolean =>
  Number.isFinite(n) && n > 0;
export const isValidEnterMemUsedFrac = (n: number): boolean =>
  Number.isFinite(n) && n > 0 && n <= 1;

function deriveStrictExit(enter: number): number {
  const derived = enter * HYSTERESIS_MARGIN;
  return Number.isFinite(derived) && derived < enter ? Math.max(0, derived) : 0;
}

function safeWarn(warn: ((message: string) => void) | undefined, message: string): void {
  if (typeof warn !== 'function') return;
  try {
    warn(message);
  } catch {
    // Isolate logging sink failures so overload detection stays alive under host distress.
  }
}

/**
 * Should THIS daemon sample host pressure and own the overload alert?
 *
 * The alert is machine-level: the global `hostOverloadAlert` config names ONE
 * notifier bot, and only that bot's own daemon samples + advances the state
 * machine + DMs (it runs on this host, so no cross-daemon delivery is needed).
 * Every other daemon must no-op AND reset its local state, so that when the
 * target later switches TO this bot the state machine starts clean (no stale
 * "already overloaded" edge from a previous ownership). Pure predicate over the
 * config + this daemon's identity — the reset is the caller's responsibility.
 *
 * FAIL-CLOSED on apiOnly: a core-only (apiOnly) bot has no Feishu transport, so
 * it can never DM an admin. Even if a hand-edited config or a pre-`apiOnly`-aware
 * migration names an apiOnly bot as the target, this daemon must NOT sample —
 * it would advance the state machine and then silently drop every alert. The
 * migration also excludes apiOnly candidates; this is the runtime backstop for
 * configs that bypass it.
 *
 * @param alertCfg the global `hostOverloadAlert` block (or {} when unset).
 * @param self this daemon's identity: `larkAppId` + whether it's apiOnly.
 */
export function isOverloadAlertTarget(
  alertCfg: { enabled?: boolean; targetBotAppId?: string } | undefined,
  self: { larkAppId: string; apiOnly?: boolean } | string,
): boolean {
  if (!alertCfg || !self) return false;
  if (typeof self !== 'string' && typeof self !== 'object') return false;
  const selfAppId = typeof self === 'string' ? self : self.larkAppId;
  const selfApiOnly = typeof self === 'string' ? false : self.apiOnly === true;
  if (selfApiOnly) return false; // apiOnly bots can't deliver a DM — never sample.
  if (alertCfg.enabled !== true) return false;
  if (typeof alertCfg.targetBotAppId !== 'string' || typeof selfAppId !== 'string') return false;
  if (alertCfg.targetBotAppId.trim().length === 0 || selfAppId.trim().length === 0) return false;
  return alertCfg.targetBotAppId === selfAppId;
}

/** Raw inputs for {@link computeOverloadThresholds}: the host CPU count, the
 *  operator's enter thresholds from global config (already-parsed numbers or
 *  undefined), and the relevant `BOTMUX_OVERLOAD_*` env strings. Kept as plain
 *  data so the priority + hysteresis logic is pure and unit-testable. */
export interface OverloadThresholdInputs {
  cpuCount: number;
  configEnterLoadRatio?: number;
  configEnterMemUsedFrac?: number;
  env?: {
    enterLoadRatio?: string;
    exitLoadRatio?: string;
    enterMemUsedFrac?: string;
    exitMemUsedFrac?: string;
    minReAlertMs?: string;
  };
  /** Optional sink for the hysteresis-clamp warning (daemon passes logger.warn). */
  warn?: (message: string) => void;
}

/**
 * Resolve the effective {@link OverloadThresholds} from env > global config >
 * built-in default for the ENTER lines, deriving the EXIT lines with hysteresis.
 *
 * Precedence (enter load/mem): a valid `BOTMUX_OVERLOAD_ENTER_*` env wins; else
 * a sane positive config value; else the built-in default. Config values are
 * re-validated defensively here (finite, positive, mem ≤ 1) so a bad persisted
 * value can't leak past the resolver.
 *
 * Hysteresis: the recover (exit) line MUST sit strictly below the enter line, or
 * a reading pinned at the threshold flaps entered/recovered every tick (enter
 * uses `>=`, recover uses `<=`). If a misconfigured exit ≥ enter, clamp it to
 * 95% of enter and warn. Swap thresholds + minReAlertMs pass through (env or
 * default). Pure: no `os`, no `process.env`, no clock.
 */
export function computeOverloadThresholds(inputs: OverloadThresholdInputs): OverloadThresholds {
  const cpuCount = Number.isFinite(inputs.cpuCount) && inputs.cpuCount >= 1
    ? Math.min(MAX_CPU_COUNT, inputs.cpuCount)
    : 1;
  const env = inputs.env ?? {};
  // Config enter values are re-validated with the SAME per-dimension predicates
  // as env (load in [1e-6, 1e6], mem in [1e-6, 1]) so a bad persisted value
  // falls through to the built-in default instead of poisoning the derived exit line.
  const cfgEnterLoad = typeof inputs.configEnterLoadRatio === 'number' && isValidEnterLoadRatio(inputs.configEnterLoadRatio)
    ? inputs.configEnterLoadRatio : DEFAULT_OVERLOAD_THRESHOLDS.enterLoadRatio;
  const cfgEnterMem = typeof inputs.configEnterMemUsedFrac === 'number' && isValidEnterMemUsedFrac(inputs.configEnterMemUsedFrac)
    ? inputs.configEnterMemUsedFrac : DEFAULT_OVERLOAD_THRESHOLDS.enterMemUsedFrac;
  // Enter thresholds: env wins, but only if it passes the strict predicate;
  // otherwise fall back to the (already-validated) config/default value.
  const enterLoadRatio = parseOverloadEnvFloat(env.enterLoadRatio, cfgEnterLoad, isValidEnterLoadRatio);
  const explicitExitLoad = parseOverloadEnvFloat(env.exitLoadRatio, Number.NaN);
  let exitLoadRatio = Number.isFinite(explicitExitLoad) ? explicitExitLoad : DEFAULT_OVERLOAD_THRESHOLDS.exitLoadRatio;
  const enterMemUsedFrac = parseOverloadEnvFloat(env.enterMemUsedFrac, cfgEnterMem, isValidEnterMemUsedFrac);
  const explicitExitMem = parseOverloadEnvFloat(env.exitMemUsedFrac, Number.NaN);
  let exitMemUsedFrac = Number.isFinite(explicitExitMem) ? explicitExitMem : DEFAULT_OVERLOAD_THRESHOLDS.exitMemUsedFrac;
  if (!Number.isFinite(exitLoadRatio) || exitLoadRatio >= enterLoadRatio) {
    const clamped = deriveStrictExit(enterLoadRatio);
    if (Number.isFinite(explicitExitLoad)) {
      safeWarn(inputs.warn, `[overload] BOTMUX_OVERLOAD_EXIT_LOAD_RATIO (${exitLoadRatio}) >= ENTER (${enterLoadRatio}); clamping exit to ${clamped}`);
    }
    exitLoadRatio = clamped;
  }
  if (!Number.isFinite(exitMemUsedFrac) || exitMemUsedFrac >= enterMemUsedFrac) {
    const clamped = deriveStrictExit(enterMemUsedFrac);
    if (Number.isFinite(explicitExitMem)) {
      safeWarn(inputs.warn, `[overload] BOTMUX_OVERLOAD_EXIT_MEM_FRAC (${exitMemUsedFrac}) >= ENTER (${enterMemUsedFrac}); clamping exit to ${clamped}`);
    }
    exitMemUsedFrac = clamped;
  }
  return {
    cpuCount,
    enterLoadRatio,
    exitLoadRatio,
    enterMemUsedFrac,
    exitMemUsedFrac,
    enterSwapUsedFrac: DEFAULT_OVERLOAD_THRESHOLDS.enterSwapUsedFrac,
    exitSwapUsedFrac: DEFAULT_OVERLOAD_THRESHOLDS.exitSwapUsedFrac,
    minReAlertMs: parseOverloadEnvFloat(env.minReAlertMs, DEFAULT_OVERLOAD_THRESHOLDS.minReAlertMs),
  };
}

/** Linux host memory PSI, in percent of time stalled over the avg60 window. */
export interface MemoryPsi {
  someAvg60: number;
  fullAvg60: number;
}

// Full stalls all non-idle tasks, so its thresholds are lower than some.
const MEMORY_PSI_ENTER = { someAvg60: 5, fullAvg60: 1 };
const MEMORY_PSI_EXIT = { someAvg60: 2.5, fullAvg60: 0.5 };

/** A single sampled reading of host pressure. */
export interface HostReading {
  /** 15-minute load average (os.loadavg()[2]). */
  load15: number;
  /** Total physical memory in bytes (os.totalmem()). */
  memTotalBytes: number;
  /** Free physical memory in bytes (os.freemem()). */
  memFreeBytes: number;
  /** Free + reclaimable memory, using the resource monitor's platform metric.
   * When supplied, both alert decisions and displayed usage use this value. */
  memAvailableBytes?: number;
  /** Supplied by the alert watcher on Linux when both PSI counters are readable. */
  memoryPsi?: MemoryPsi;
  /**
   * Swap total/used in bytes, if known. macOS/Node has no built-in swap read;
   * pass undefined to skip the swap dimension entirely.
   */
  swapTotalBytes?: number;
  swapUsedBytes?: number;
  /** Optional host-wide CPU utilization (0..100). Only consumers that opt
   *  into the CPU dimension (host-pressure reclaim) supply it. */
  cpuPct?: number;
}

/** Which dimension(s) tripped the enter threshold — used for the alert copy. */
export type OverloadReason = 'load' | 'memory' | 'swap' | 'cpu';

export interface OverloadState {
  overloaded: boolean;
  /** ms timestamp of the last "entered" alert we emitted (0 = never). */
  lastEnteredAlertAt: number;
  /** The preceding healthy sample satisfied both memory entry conditions. */
  memoryPressurePending?: boolean;
  /**
   * The `enterMemUsedFrac` under which {@link memoryPressurePending} was armed.
   * Thresholds are re-read every tick and can change live (Dashboard/env), so a
   * pending confirmation must not be stitched across two different thresholds:
   * a raised enter line would otherwise let one sample under the old line count
   * as the first of two samples under the new line.
   */
  pendingEnterMemFrac?: number;
  /** A single missed read after valid PSI should not flip to usage-only alerting. */
  hadMemoryPsi?: boolean;
  /**
   * Whether the current overloaded episode's entered edge actually produced an
   * alert action. A rate-suppressed re-entry starts silent; while it persists
   * past the re-alert window the machine re-emits an entered alert (cross-window
   * renotify) and flips this to true. Its recovery is announced only when the
   * episode was announced, so a burst of short suppressed cycles cannot emit one
   * "recovered" DM per burst. Absent on states built before this field existed ⇒
   * treat as announced to preserve the always-announce-recovery contract.
   */
  enterAnnounced?: boolean;
  /**
   * The dimensions confirmed at this episode's enter edge. The cross-window
   * renotify re-alerts the same episode, so it must label the dimensions that
   * were actually confirmed at entry — not a fresh recomputation from the
   * current reading, which can be empty in the enter/exit hysteresis band or
   * admit a not-yet-confirmed transient dimension (e.g. one high-PSI tick).
   */
  episodeReasons?: OverloadReason[];
}

export const INITIAL_OVERLOAD_STATE: OverloadState = { overloaded: false, lastEnteredAlertAt: 0 };

export interface OverloadAlertAction {
  kind: 'entered' | 'recovered';
  reasons: OverloadReason[];
  reading: HostReading;
  /** Derived, human-friendly numbers for the alert copy. */
  metrics: {
    load15: number;
    loadPerCpu: number;
    cpuCount: number;
    memUsedFrac: number;
    swapUsedFrac: number | undefined;
    memoryPsi?: MemoryPsi;
    cpuPct?: number;
  };
}

export interface OverloadEvaluation {
  nextState: OverloadState;
  /** Present only on a state edge that should notify the owner. */
  action?: OverloadAlertAction;
  /**
   * True when the sample contained an invalid present reading for an active
   * dimension. Callers must treat the tick as a no-op: do not advance strikes,
   * arm cooldowns, renotify, or move the state machine. `nextState` is `prev`.
   */
  skipped?: boolean;
}

function finiteNumberOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function validMemoryPsi(psi: unknown): MemoryPsi | undefined {
  if (!psi || typeof psi !== 'object') return undefined;
  const { someAvg60, fullAvg60 } = psi as Partial<MemoryPsi>;
  if (typeof someAvg60 !== 'number' || typeof fullAvg60 !== 'number') return undefined;
  if (!Number.isFinite(someAvg60) || someAvg60 < 0 || !Number.isFinite(fullAvg60) || fullAvg60 < 0) {
    return undefined;
  }
  return { someAvg60, fullAvg60 };
}

function memAvailableBytes(reading: HostReading): number | undefined {
  if (reading.memAvailableBytes !== undefined && Number.isFinite(reading.memAvailableBytes)) {
    return reading.memAvailableBytes;
  }
  return Number.isFinite(reading.memFreeBytes) ? reading.memFreeBytes : undefined;
}

/** A memory sample is usable only when total and an available/free byte count
 *  are finite and positive. Invalid samples are "unknown", not 0% used. */
function memReadingValid(reading: HostReading): boolean {
  return Number.isFinite(reading.memTotalBytes)
    && reading.memTotalBytes > 0
    && memAvailableBytes(reading) !== undefined;
}

function memUsedFrac(reading: HostReading): number {
  if (!memReadingValid(reading)) return 0;
  const avail = memAvailableBytes(reading)!;
  const used = reading.memTotalBytes - avail;
  if (!Number.isFinite(used)) return 0;
  return Math.max(0, Math.min(1, used / reading.memTotalBytes));
}

/** Current PSI pressure whether either stall metric clears the enter bar. */
function psiPressureHigh(psi: MemoryPsi | undefined): boolean {
  return psi !== undefined
    && (psi.someAvg60 >= MEMORY_PSI_ENTER.someAvg60 || psi.fullAvg60 >= MEMORY_PSI_ENTER.fullAvg60);
}

function swapUsedFrac(reading: HostReading): number | undefined {
  if (reading.swapTotalBytes === undefined || reading.swapUsedBytes === undefined) return undefined;
  if (!Number.isFinite(reading.swapTotalBytes) || reading.swapTotalBytes < 0) return undefined;
  if (!Number.isFinite(reading.swapUsedBytes) || reading.swapUsedBytes < 0) return undefined;
  if (reading.swapTotalBytes === 0) return 0;
  return Math.max(0, Math.min(1, reading.swapUsedBytes / reading.swapTotalBytes));
}

/**
 * Defensively normalize caller-supplied thresholds inside evaluateOverload so
 * direct callers cannot break strict hysteresis (exit < enter), overflow
 * `cpuCount * enterLoadRatio`, or omit `exitCpuPct` when `enterCpuPct` is set.
 * Preserves `cpuCount <= 0` (and non-finite) as "load dimension disabled".
 */
function normalizeThresholdsForEval(t: OverloadThresholds): OverloadThresholds {
  const cpuCount = Number.isFinite(t.cpuCount) && t.cpuCount > 0
    ? Math.min(MAX_CPU_COUNT, t.cpuCount)
    : 0;
  const enterLoadRatio = isValidEnterLoadRatio(t.enterLoadRatio)
    ? t.enterLoadRatio
    : DEFAULT_OVERLOAD_THRESHOLDS.enterLoadRatio;
  const exitLoadRatio = Number.isFinite(t.exitLoadRatio) && t.exitLoadRatio >= 0 && t.exitLoadRatio < enterLoadRatio
    ? t.exitLoadRatio
    : deriveStrictExit(enterLoadRatio);
  const enterMemUsedFrac = isValidEnterMemUsedFrac(t.enterMemUsedFrac)
    ? t.enterMemUsedFrac
    : DEFAULT_OVERLOAD_THRESHOLDS.enterMemUsedFrac;
  const exitMemUsedFrac = Number.isFinite(t.exitMemUsedFrac) && t.exitMemUsedFrac >= 0 && t.exitMemUsedFrac < enterMemUsedFrac
    ? t.exitMemUsedFrac
    : deriveStrictExit(enterMemUsedFrac);
  const enterSwapUsedFrac = Number.isFinite(t.enterSwapUsedFrac)
    && t.enterSwapUsedFrac >= MIN_POSITIVE_THRESHOLD
    && t.enterSwapUsedFrac <= 1
    ? t.enterSwapUsedFrac
    : 0;
  const exitSwapUsedFrac = enterSwapUsedFrac > 0
    ? (Number.isFinite(t.exitSwapUsedFrac) && t.exitSwapUsedFrac >= 0 && t.exitSwapUsedFrac < enterSwapUsedFrac
        ? t.exitSwapUsedFrac
        : deriveStrictExit(enterSwapUsedFrac))
    : 0;
  const enterCpuPct = t.enterCpuPct !== undefined
    && Number.isFinite(t.enterCpuPct)
    && t.enterCpuPct >= MIN_POSITIVE_THRESHOLD
    && t.enterCpuPct <= 100
    ? t.enterCpuPct
    : undefined;
  const exitCpuPct = enterCpuPct !== undefined
    ? (t.exitCpuPct !== undefined && Number.isFinite(t.exitCpuPct) && t.exitCpuPct >= 0 && t.exitCpuPct < enterCpuPct
        ? t.exitCpuPct
        : deriveStrictExit(enterCpuPct))
    : undefined;
  const minReAlertMs = Number.isFinite(t.minReAlertMs)
    ? Math.max(0, t.minReAlertMs)
    : DEFAULT_OVERLOAD_THRESHOLDS.minReAlertMs;
  return {
    cpuCount,
    enterLoadRatio,
    exitLoadRatio,
    enterMemUsedFrac,
    exitMemUsedFrac,
    enterSwapUsedFrac,
    exitSwapUsedFrac,
    ...(enterCpuPct !== undefined ? { enterCpuPct, exitCpuPct } : {}),
    minReAlertMs,
  };
}

/**
 * Whether the tick carries a non-finite reading for a dimension that is
 * actually active. A dimension the caller omitted (`undefined`, e.g. cpuPct on
 * the alert-only path or swap on Linux) is unavailable rather than unknown and
 * does not skip the tick.
 */
function hasUnknownReading(reading: HostReading, t: OverloadThresholds): boolean {
  if (t.cpuCount > 0 && !Number.isFinite(reading.load15)) return true;
  if (!memReadingValid(reading)) return true;
  if (t.enterSwapUsedFrac > 0) {
    const swapPresent = reading.swapTotalBytes !== undefined || reading.swapUsedBytes !== undefined;
    if (swapPresent && swapUsedFrac(reading) === undefined) return true;
  }
  if (t.enterCpuPct !== undefined
    && reading.cpuPct !== undefined
    && !Number.isFinite(reading.cpuPct)) {
    return true;
  }
  return false;
}

/**
 * Which dimensions are over their ENTER thresholds right now. Non-empty ⇒ the
 * reading looks overloaded (used to trip a healthy→overloaded transition).
 */
function enterReasons(reading: HostReading, t: OverloadThresholds, memoryOverloaded: boolean): OverloadReason[] {
  const reasons: OverloadReason[] = [];
  if (t.cpuCount > 0 && Number.isFinite(reading.load15) && reading.load15 > loadBar(t.cpuCount, t.enterLoadRatio)) {
    reasons.push('load');
  }
  if (memoryOverloaded) reasons.push('memory');
  const swap = swapUsedFrac(reading);
  if (t.enterSwapUsedFrac > 0 && swap !== undefined && swap >= t.enterSwapUsedFrac) reasons.push('swap');
  if (t.enterCpuPct !== undefined
    && reading.cpuPct !== undefined
    && Number.isFinite(reading.cpuPct)
    && reading.cpuPct >= t.enterCpuPct) {
    reasons.push('cpu');
  }
  return reasons;
}

/** Per-dimension EXIT status; `allOk` is the hysteresis recovery conjunction. */
interface RecoveryFlags {
  loadOk: boolean;
  memOk: boolean;
  swapOk: boolean;
  cpuOk: boolean;
  allOk: boolean;
}

/**
 * Which dimensions have fallen back under their EXIT threshold. Requiring all
 * dimensions to clear (with a lower exit bar than the enter bar) is the
 * hysteresis that prevents flapping.
 */
function recoveryFlags(reading: HostReading, t: OverloadThresholds, psi: MemoryPsi | undefined): RecoveryFlags {
  // A dimension whose reading is present but non-finite is UNKNOWN, not cleared:
  // one corrupt sample must not emit a false recovery edge (which would reset
  // the reclaim strikes / arm the cooldown and suppress the next real episode).
  // A dimension the caller did not supply at all (`undefined`) is skipped.
  const loadValid = Number.isFinite(reading.load15);
  const loadOk = t.cpuCount <= 0
    || (loadValid && reading.load15 <= loadBar(t.cpuCount, t.exitLoadRatio));
  const stallsCleared = psi !== undefined
    && psi.someAvg60 <= MEMORY_PSI_EXIT.someAvg60
    && psi.fullAvg60 <= MEMORY_PSI_EXIT.fullAvg60;
  const memOk = (memReadingValid(reading) && memUsedFrac(reading) <= t.exitMemUsedFrac) || stallsCleared;
  const swap = swapUsedFrac(reading);
  const swapPresent = reading.swapTotalBytes !== undefined || reading.swapUsedBytes !== undefined;
  const swapOk = t.enterSwapUsedFrac <= 0
    || (!swapPresent && swap === undefined)
    || (swap !== undefined && swap <= t.exitSwapUsedFrac);
  const cpuOk = t.enterCpuPct === undefined
    || reading.cpuPct === undefined
    || (Number.isFinite(reading.cpuPct)
      && t.exitCpuPct !== undefined
      && reading.cpuPct <= t.exitCpuPct);
  return { loadOk, memOk, swapOk, cpuOk, allOk: loadOk && memOk && swapOk && cpuOk };
}

function metricsFor(reading: HostReading, t: OverloadThresholds, psi: MemoryPsi | undefined): OverloadAlertAction['metrics'] {
  const load15 = Number.isFinite(reading.load15) && reading.load15 >= 0 ? reading.load15 : 0;
  const loadPerCpu = t.cpuCount > 0 ? load15 / t.cpuCount : 0;
  const cpuPct = reading.cpuPct !== undefined && Number.isFinite(reading.cpuPct) ? reading.cpuPct : undefined;
  return {
    load15,
    loadPerCpu: Number.isFinite(loadPerCpu) ? loadPerCpu : 0,
    cpuCount: t.cpuCount,
    memUsedFrac: memUsedFrac(reading),
    swapUsedFrac: swapUsedFrac(reading),
    ...(psi !== undefined ? { memoryPsi: psi } : {}),
    ...(cpuPct !== undefined ? { cpuPct } : {}),
  };
}

/**
 * Core state-machine step. Given the previous state, the current reading and
 * thresholds (plus `now` for rate-limiting), return the next state and, on a
 * notable edge, the alert action to deliver.
 *
 * Transitions:
 *  - healthy → overloaded: any enter reason trips. Emit `entered` UNLESS a prior
 *    entered-alert fired within `minReAlertMs` (then flip state silently and
 *    mark the episode unannounced). A silent episode that stays overloaded past
 *    the window gets one cross-window `entered` renotify.
 *  - overloaded → healthy: only once every dimension clears its exit bar
 *    (`recoveryFlags().allOk`).
 *    Emit `recovered` only when the episode was announced; a short suppressed
 *    cycle that never crossed the window clears silently (paired edges).
 *  - no change: no action.
 */
export function evaluateOverload(
  prev: OverloadState,
  reading: HostReading,
  thresholds: OverloadThresholds,
  now: number,
): OverloadEvaluation {
  const normT = normalizeThresholdsForEval(thresholds);
  // An invalid present reading must not move the machine: skip the whole tick
  // (no enter/recovery/renotify, no latch or anchor change).
  if (hasUnknownReading(reading, normT)) {
    return { nextState: prev, skipped: true };
  }
  const psi = validMemoryPsi(reading.memoryPsi);
  const hasValidNow = Number.isFinite(now) && now >= 0;
  const safeNow = hasValidNow ? now : 0;
  const prevLast = Number.isFinite(prev.lastEnteredAlertAt) && prev.lastEnteredAlertAt > 0
    ? prev.lastEnteredAlertAt
    : 0;
  const elapsed = hasValidNow ? safeNow - prevLast : Number.NaN;
  const clockMovedBack = hasValidNow && prevLast > 0 && elapsed < 0;

  if (!prev.overloaded) {
    const memoryHigh = memUsedFrac(reading) >= normT.enterMemUsedFrac;
    const pressureHigh = memoryHigh && psi !== undefined && psiPressureHigh(psi);
    // Confirm sustained stalls across two watcher ticks. Without PSI, keep the
    // usage-only behavior used on other platforms and older kernels. A pending
    // armed under a different live enter threshold is invalidated so the two
    // samples can't be stitched across a threshold change.
    const pendingMatchesThreshold = prev.memoryPressurePending === true
      && prev.pendingEnterMemFrac === normT.enterMemUsedFrac;
    const memoryOverloaded = psi === undefined
      ? memoryHigh && !prev.hadMemoryPsi
      : pressureHigh && pendingMatchesThreshold;
    const reasons = enterReasons(reading, normT, memoryOverloaded);
    if (reasons.length === 0) {
      const hadMemoryPsi = psi !== undefined;
      const pending = pressureHigh;
      const pendingFrac = pressureHigh ? normT.enterMemUsedFrac : undefined;
      const nextLast = clockMovedBack ? 0 : prevLast;
      if (pending === !!prev.memoryPressurePending
        && pendingFrac === prev.pendingEnterMemFrac
        && hadMemoryPsi === !!prev.hadMemoryPsi
        && nextLast === prev.lastEnteredAlertAt) {
        return { nextState: prev };
      }
      return {
        nextState: {
          ...prev,
          lastEnteredAlertAt: nextLast,
          memoryPressurePending: pending,
          pendingEnterMemFrac: pendingFrac,
          hadMemoryPsi,
        },
      };
    }
    // healthy → overloaded edge.
    // Fail open on backward wall-clock jump (elapsed < 0) so NTP / snapshot
    // rollbacks cannot black-hole overload alerts for hours; never overwrite
    // lastEnteredAlertAt with a non-finite or negative `now`.
    const suppressed = prevLast > 0
      && normT.minReAlertMs > 0
      && (!hasValidNow || (elapsed >= 0 && elapsed < normT.minReAlertMs));
    const nextState: OverloadState = {
      overloaded: true,
      lastEnteredAlertAt: suppressed ? prevLast : (hasValidNow ? safeNow : prevLast),
      // A suppressed enter sends no DM; its recovery must not announce one.
      enterAnnounced: !suppressed,
      // Keep the confirmed dimensions for a possible cross-window renotify.
      episodeReasons: reasons,
      // Carry the PSI latch from this sample: a silent enter on a valid-PSI
      // reading must not reset it, otherwise the very next gap is wrongly
      // treated as "never had PSI" and falls back to usage-only alerting.
      hadMemoryPsi: psi !== undefined,
    };
    if (suppressed) return { nextState };
    return {
      nextState,
      action: { kind: 'entered', reasons, reading, metrics: metricsFor(reading, normT, psi) },
    };
  }

  // Currently overloaded: stay until every dimension clears its exit bar.
  const flags = recoveryFlags(reading, normT, psi);
  if (!flags.allOk) {
    const windowDue = prev.enterAnnounced === false
      && prevLast > 0
      && ((hasValidNow && (elapsed < 0 || elapsed >= normT.minReAlertMs))
        || (!hasValidNow && normT.minReAlertMs === 0));
    const savedReasons = Array.isArray(prev.episodeReasons) ? prev.episodeReasons : [];
    const memBlocking = !flags.memOk;

    // The single set that decides BOTH renotify eligibility and the card label:
    // dimensions still blocking their exit bar AND confirmation-eligible.
    // load/swap/cpu are immediate (no two-sample gate). PSI memory is gated:
    //  - valid PSI sample counts only once confirmed at entry (in episodeReasons);
    //  - a missing sample defers on the first gap after a valid one (the
    //    hadMemoryPsi latch) and falls back to usage-only after a sustained gap.
    const activeReasons: OverloadReason[] = [];
    if (!flags.loadOk) activeReasons.push('load');
    let memoryEligible = false;
    if (memBlocking) {
      if (psi !== undefined) {
        memoryEligible = savedReasons.includes('memory');
      } else {
        memoryEligible = !prev.hadMemoryPsi;
      }
    }
    if (memoryEligible) activeReasons.push('memory');
    if (!flags.swapOk) activeReasons.push('swap');
    if (!flags.cpuOk) activeReasons.push('cpu');
    const hadPsi = psi !== undefined;

    // A suppressed (silent) re-entry whose confirmed episode persists past the
    // re-alert window gets exactly one fresh "entered" alert, labeled with the
    // same currently-active confirmed set that made it eligible. The anchor is
    // the last ANNOUNCED enter (preserved across suppression); after renotify
    // enterAnnounced flips true, so this fires at most once per episode.
    if (windowDue && activeReasons.length > 0) {
      const nextState: OverloadState = {
        ...prev,
        enterAnnounced: true,
        lastEnteredAlertAt: hasValidNow ? safeNow : prevLast,
        hadMemoryPsi: hadPsi,
      };
      return {
        nextState,
        action: { kind: 'entered', reasons: activeReasons, reading, metrics: metricsFor(reading, normT, psi) },
      };
    }

    // The silent episode's immediate dimensions have all cleared, while a NEW
    // PSI-gated memory dimension blocks on its first high-pressure sample. Close
    // the old episode WITHOUT an action (so this tick matches the low-PSI and
    // single-gap controls) and arm memory confirmation: the next consecutive
    // high sample enters through the normal two-sample path. The first tick must
    // not set enterAnnounced, otherwise it would invalidate that confirmation.
    const memoryHigh = memUsedFrac(reading) >= normT.enterMemUsedFrac;
    if (prev.enterAnnounced === false
      && psi !== undefined
      && memBlocking
      && !savedReasons.includes('memory')
      && flags.loadOk && flags.swapOk && flags.cpuOk
      && memoryHigh && psiPressureHigh(psi)) {
      return {
        nextState: {
          overloaded: false,
          lastEnteredAlertAt: clockMovedBack ? 0 : prevLast,
          memoryPressurePending: true,
          pendingEnterMemFrac: normT.enterMemUsedFrac,
          hadMemoryPsi: true,
        },
      };
    }

    // Advance the PSI-gap latch so a sustained missing sample falls back on the
    // next tick while a single gap stays deferred.
    const nextLast = prev.enterAnnounced === false ? prevLast : (clockMovedBack ? 0 : prevLast);
    if (hadPsi === !!prev.hadMemoryPsi && nextLast === prev.lastEnteredAlertAt) {
      return { nextState: prev };
    }
    return { nextState: { ...prev, lastEnteredAlertAt: nextLast, hadMemoryPsi: hadPsi } };
  }
  const recoveredLast = clockMovedBack ? 0 : prevLast;
  // An enter that was rate-suppressed never notified the owner; pairing the
  // recovery edge with the enter edge keeps a bursty host from sending a
  // "recovered" DM for every suppressed re-entry within the re-alert window.
  if (prev.enterAnnounced === false) {
    return {
      nextState: {
        overloaded: false,
        lastEnteredAlertAt: recoveredLast,
        ...(psi ? { hadMemoryPsi: true } : {}),
      },
    };
  }
  // overloaded → healthy edge; always announce recovery for an announced enter.
  return {
    nextState: {
      overloaded: false,
      lastEnteredAlertAt: recoveredLast,
      ...(psi ? { hadMemoryPsi: true } : {}),
    },
    action: {
      kind: 'recovered',
      // On recovery the reasons list is whatever was still elevated at the last
      // sample; report the (now-cleared) dimensions best-effort as empty.
      reasons: [],
      reading,
      metrics: metricsFor(reading, normT, psi),
    },
  };
}

const REASON_LABEL: Record<OverloadReason, string> = Object.freeze(
  Object.assign(Object.create(null), {
    load: 'CPU 负载',
    memory: '内存',
    swap: 'Swap',
    cpu: '整机 CPU',
  }),
);

const MAX_CARD_BROWSERS = 12;
/**
 * Representative receive id for the request-size ruler: same `oc_` + 32 hex
 * length class as the real DM `ou_` owner id. The ruler includes callback
 * marker stamping, the JSON-in-JSON `content` escaping and the request envelope,
 * i.e. the same wire payload Feishu limits to 30 KB (see
 * `TURN_REPLY_CARD_MAX_BYTES` in im/lark/turn-reply-card-size.ts). The same
 * serialized `st` is repeated inside every live button, so measuring only the
 * raw card JSON under-counts badly for multibyte labels.
 */
const BUDGET_PROBE_RECEIVE_ID = `oc_${'0'.repeat(32)}`;
const MAX_NONCE_LEN = 64;
const MAX_BROWSER_LABEL_LEN = 40;
const MAX_HOST_LABEL_LEN = 80;
const MAX_DETAIL_LEN = 500;

function stripControlChars(input: string): string {
  return input
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, '')
    .trim();
}

function truncateText(input: string, maxLen: number): string {
  if (input.length <= maxLen) return input;
  return maxLen > 1 ? `${input.slice(0, maxLen - 1)}…` : input.slice(0, maxLen);
}

function sanitizePlainText(input: unknown, maxLen: number): string {
  if (typeof input !== 'string') return '';
  return truncateText(stripControlChars(input), maxLen);
}

/**
 * Callback identity (bundleId): strip control characters but NEVER truncate —
 * the card handler matches the button value against the live configured id by
 * exact equality, so rewriting it (or collapsing two long ids to one prefix)
 * would produce a button that can never pass the config-drift check. The
 * whole-card byte budget drops rows that cannot fit instead.
 */
function sanitizeIdentity(input: unknown): string {
  if (typeof input !== 'string') return '';
  return stripControlChars(input);
}

function sanitizeLarkMdInline(input: unknown, maxLen: number): string {
  const plain = sanitizePlainText(input, maxLen);
  if (!plain) return '';
  return plain
    .replace(/\\/g, '\\\\')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([[\]*~`])/g, '\\$1');
}

function normalizeReasons(raw: unknown): OverloadReason[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<OverloadReason>();
  const out: OverloadReason[] = [];
  for (const r of raw) {
    if (typeof r === 'string' && Object.hasOwn(REASON_LABEL, r)) {
      const reason = r as OverloadReason;
      if (!seen.has(reason)) {
        seen.add(reason);
        out.push(reason);
      }
    }
  }
  return out;
}

function formatReasonLabels(raw: unknown): string {
  const reasons = normalizeReasons(raw);
  return reasons.map(r => REASON_LABEL[r]).join(' + ') || '资源';
}

/** Build the Feishu text body for an alert action. Kept here so it's testable. */
export function formatOverloadAlert(action: OverloadAlertAction, hostLabel?: string): string {
  const safeHost = sanitizePlainText(hostLabel, MAX_HOST_LABEL_LEN);
  const host = safeHost ? `（${safeHost}）` : '';
  const metrics = metricsLine(action.metrics);
  if (action.kind === 'recovered') {
    return `✅ 机器负载已恢复${host}\n${metrics}\n（botmux 会话可以正常冷启动了）`;
  }
  const why = formatReasonLabels(action.reasons);
  return (
    `⚠️ 机器过载告警${host}\n` +
    `触发维度：${why}\n` +
    `${metrics}\n` +
    `此时 botmux 会话冷启动可能超时假死。建议：\`botmux delete stopped\` 清僵尸、挂起闲置会话、或调低各 bot 的 maxLiveWorkers。`
  );
}

/** action.value.action strings emitted by the alert card buttons; the daemon's
 *  card handler matches on these. Exported so the handler and tests share the
 *  exact literals (typo-proof). */
export const OVERLOAD_ACTION_CLEAN_STOPPED = 'overload_clean_stopped';
export const OVERLOAD_ACTION_SUSPEND_IDLE = 'overload_suspend_idle';
/** Restart a specific browser (bundleId carried on the button value). One action
 *  literal for all browsers; the per-browser one-shot claim keys on bundleId. */
export const OVERLOAD_ACTION_RESTART_BROWSER = 'overload_restart_browser';
/** Fail-safe action on a disabled (already-run) button — clients that don't
 *  suppress disabled callbacks just get a harmless toast, no side effect. */
export const OVERLOAD_ACTION_NOOP = 'overload_noop';

function formatMemoryPsi(psi?: MemoryPsi): string {
  const valid = validMemoryPsi(psi);
  if (!valid) return '';
  return ` · 内存 PSI avg60 some ${valid.someAvg60.toFixed(2)}% / full ${valid.fullAvg60.toFixed(2)}%`;
}

/** One-line metrics summary reused by both the text and card renderers. */
function metricsLine(m: OverloadAlertAction['metrics']): string {
  const load15 = finiteNumberOr(m?.load15, 0);
  const cpuCount = Math.max(0, finiteNumberOr(m?.cpuCount, 0));
  const loadPerCpu = finiteNumberOr(m?.loadPerCpu, cpuCount > 0 ? load15 / cpuCount : 0);
  const memFrac = Math.max(0, Math.min(1, finiteNumberOr(m?.memUsedFrac, 0)));
  const swapFrac = typeof m?.swapUsedFrac === 'number' && Number.isFinite(m.swapUsedFrac)
    ? Math.max(0, Math.min(1, m.swapUsedFrac))
    : undefined;
  const load = `load15 ${load15.toFixed(1)} / ${cpuCount} 核 = 每核 ${loadPerCpu.toFixed(2)}`;
  const mem = `内存已用 ${(memFrac * 100).toFixed(0)}%`;
  const swap = swapFrac === undefined ? '' : ` · Swap ${(swapFrac * 100).toFixed(0)}%`;
  return `${load} · ${mem}${swap}${formatMemoryPsi(m?.memoryPsi)}`;
}

/**
 * Per-button state carried on the card so any daemon can rebuild it after a
 * click without external storage. `done`/`n` record whether an action already
 * ran and how many sessions it affected (−1 = not yet run). Counts are the
 * machine-wide candidate totals shown in the button labels before clicking.
 */
export interface OverloadCardState {
  nonce: string;
  /** metrics for the summary line (kept compact). */
  load15: number;
  cpu: number;
  mem: number; // used fraction 0..1
  memoryPsi?: MemoryPsi;
  swap?: number; // used fraction 0..1, optional
  reasons: OverloadReason[];
  /** machine-wide candidate counts (refreshed on every rebuild). */
  stopped: number;
  idle: number;
  /** result of each action once run; -1 = not run yet. */
  cleanedN: number;
  suspendedN: number;
  /** Browsers currently running + holding memory on this host, in display order.
   *  Empty ⇒ no browser buttons (nothing to reclaim). */
  browsers?: OverloadCardBrowser[];
  /** bundleIds whose restart button has already been clicked (✓ done). */
  restartedBrowsers?: string[];
  /** Sessions automatically parked by the host-pressure backstop during this
   *  episode. Rendered as one extra line on the same edge card; never a new DM. */
  autoSuspendedN?: number;
}

/** A per-browser restart button descriptor carried on the card. */
export interface OverloadCardBrowser {
  bundleId: string;
  label: string;
  memMB: number;
}

/** Build the machine-wide summary/metrics line from card state. */
function stateMetricsLine(st: OverloadCardState): string {
  const load15 = finiteNumberOr(st.load15, 0);
  const cpu = Math.max(0, finiteNumberOr(st.cpu, 0));
  const loadPerCpu = cpu > 0 ? load15 / cpu : 0;
  const mem = Math.max(0, Math.min(1, finiteNumberOr(st.mem, 0)));
  const swap = typeof st.swap === 'number' && Number.isFinite(st.swap)
    ? Math.max(0, Math.min(1, st.swap))
    : undefined;
  const load = `load15 ${load15.toFixed(1)} / ${cpu} 核 = 每核 ${(Number.isFinite(loadPerCpu) ? loadPerCpu : 0).toFixed(2)}`;
  const memText = `内存已用 ${(mem * 100).toFixed(0)}%`;
  const swapText = swap === undefined ? '' : ` · Swap ${(swap * 100).toFixed(0)}%`;
  return `${load} · ${memText}${swapText}${formatMemoryPsi(st.memoryPsi)}`;
}

function normalizeCardStateForSerialization(st: OverloadCardState): {
  state: OverloadCardState;
  serializedState: string;
} {
  const raw = (st && typeof st === 'object' ? st : {}) as Partial<OverloadCardState>;
  const load15 = finiteNumberOr(raw.load15, 0);
  const cpu = Math.max(0, finiteNumberOr(raw.cpu, 0));
  const mem = Math.max(0, Math.min(1, finiteNumberOr(raw.mem, 0)));
  const memoryPsi = validMemoryPsi(raw.memoryPsi);
  const swap = typeof raw.swap === 'number' && Number.isFinite(raw.swap)
    ? Math.max(0, Math.min(1, raw.swap))
    : undefined;
  const reasons = normalizeReasons(raw.reasons);
  const stopped = typeof raw.stopped === 'number' && Number.isFinite(raw.stopped)
    ? Math.max(0, Math.trunc(raw.stopped))
    : 0;
  const idle = typeof raw.idle === 'number' && Number.isFinite(raw.idle)
    ? Math.max(0, Math.trunc(raw.idle))
    : 0;
  const cleanedN = typeof raw.cleanedN === 'number' && Number.isFinite(raw.cleanedN)
    ? Math.trunc(raw.cleanedN)
    : -1;
  const suspendedN = typeof raw.suspendedN === 'number' && Number.isFinite(raw.suspendedN)
    ? Math.trunc(raw.suspendedN)
    : -1;
  const autoSuspendedN = typeof raw.autoSuspendedN === 'number' && Number.isFinite(raw.autoSuspendedN) && raw.autoSuspendedN > 0
    ? Math.trunc(raw.autoSuspendedN)
    : undefined;

  const browsers: OverloadCardBrowser[] = [];
  const seenBundleIds = new Set<string>();
  if (Array.isArray(raw.browsers)) {
    for (const item of raw.browsers) {
      if (browsers.length >= MAX_CARD_BROWSERS) break;
      if (!item || typeof item !== 'object') continue;
      const bundleId = sanitizeIdentity((item as Partial<OverloadCardBrowser>).bundleId);
      if (!bundleId || seenBundleIds.has(bundleId)) continue;
      seenBundleIds.add(bundleId);
      const label = sanitizePlainText((item as Partial<OverloadCardBrowser>).label, MAX_BROWSER_LABEL_LEN) || bundleId;
      const rawMem = (item as Partial<OverloadCardBrowser>).memMB;
      const memMB = typeof rawMem === 'number' && Number.isFinite(rawMem) && rawMem > 0 ? rawMem : 0;
      browsers.push({ bundleId, label, memMB });
    }
  }

  const rawRestarted = new Set<string>();
  if (Array.isArray(raw.restartedBrowsers)) {
    for (const id of raw.restartedBrowsers) {
      const cleanId = sanitizeIdentity(id);
      if (cleanId && seenBundleIds.has(cleanId)) rawRestarted.add(cleanId);
    }
  }

  const buildBounded = (list: OverloadCardBrowser[]): OverloadCardState => {
    const allowed = new Set(list.map(b => b.bundleId));
    const restartedBrowsers = [...rawRestarted].filter(id => allowed.has(id));
    return {
      nonce: sanitizePlainText(raw.nonce, MAX_NONCE_LEN),
      load15,
      cpu,
      mem,
      ...(memoryPsi === undefined ? {} : { memoryPsi }),
      ...(swap === undefined ? {} : { swap }),
      reasons,
      stopped,
      idle,
      cleanedN,
      suspendedN,
      ...(list.length ? { browsers: list, restartedBrowsers } : {}),
      ...(autoSuspendedN !== undefined ? { autoSuspendedN } : {}),
    };
  };

  // Cap + dedupe only here; the whole-card byte budget in the card builder trims
  // trailing rows once the repeated per-button state actually exceeds Feishu's
  // limit (a character-count budget misses multibyte expansion and the copies).
  const bounded = buildBounded(browsers);
  return { state: bounded, serializedState: JSON.stringify(bounded) };
}

/** Seed initial card state from an `entered` action + counts + nonce. */
export function initialOverloadCardState(
  action: OverloadAlertAction,
  counts: { stopped: number; idle: number },
  nonce: string,
  browsers: OverloadCardBrowser[] = [],
): OverloadCardState {
  const psi = validMemoryPsi(action.metrics.memoryPsi);
  const swap = typeof action.metrics.swapUsedFrac === 'number' && Number.isFinite(action.metrics.swapUsedFrac)
    ? action.metrics.swapUsedFrac
    : undefined;
  return {
    nonce: sanitizePlainText(nonce, MAX_NONCE_LEN),
    load15: finiteNumberOr(action.metrics.load15, 0),
    cpu: Math.max(0, finiteNumberOr(action.metrics.cpuCount, 0)),
    mem: Math.max(0, Math.min(1, finiteNumberOr(action.metrics.memUsedFrac, 0))),
    ...(psi === undefined ? {} : { memoryPsi: psi }),
    ...(swap === undefined ? {} : { swap }),
    reasons: normalizeReasons(action.reasons),
    stopped: Math.max(0, Math.trunc(finiteNumberOr(counts.stopped, 0))),
    idle: Math.max(0, Math.trunc(finiteNumberOr(counts.idle, 0))),
    cleanedN: -1,
    suspendedN: -1,
    ...(browsers.length ? { browsers, restartedBrowsers: [] } : {}),
  };
}

/** Card button label for a browser restart, e.g. `♻️ 重启 Arc · 6.2 GB`. Inlined
 *  here (rather than imported from core/browser-restart) so this card module
 *  stays free of node:child_process and trivially unit-testable. Pure. */
function browserButtonLabel(label: string, memMB: number): string {
  if (!Number.isFinite(memMB) || memMB <= 0) return `♻️ 重启 ${label}`;
  const mem = memMB >= 1024 ? `${(memMB / 1024).toFixed(1)} GB` : `${Math.round(memMB)} MB`;
  return `♻️ 重启 ${label} · ${mem}`;
}

interface OverloadCardObject {
  config: { wide_screen_mode: boolean };
  header: { template: string; title: { tag: 'plain_text'; content: string } };
  elements: unknown[];
}

function assembleOverloadAlertCard(
  bounded: OverloadCardState,
  serializedState: string,
  safeHost: string,
): OverloadCardObject {
  const host = safeHost ? `（${safeHost}）` : '';
  const why = formatReasonLabels(bounded.reasons);

  const cleanBtn = bounded.cleanedN >= 0
    ? { tag: 'button', type: 'default', disabled: true,
        text: { tag: 'plain_text', content: `✓ 已清理 ${bounded.cleanedN} 个僵尸` },
        value: { action: OVERLOAD_ACTION_NOOP } }
    : { tag: 'button', type: 'primary',
        text: { tag: 'plain_text', content: `🧹 清僵尸会话 (${bounded.stopped})` },
        value: { action: OVERLOAD_ACTION_CLEAN_STOPPED, st: serializedState } };

  const suspendBtn = bounded.suspendedN >= 0
    ? { tag: 'button', type: 'default', disabled: true,
        text: { tag: 'plain_text', content: `✓ 已挂起 ${bounded.suspendedN} 个闲置` },
        value: { action: OVERLOAD_ACTION_NOOP } }
    : { tag: 'button', type: 'default',
        text: { tag: 'plain_text', content: `💤 挂起闲置会话 (${bounded.idle})` },
        value: { action: OVERLOAD_ACTION_SUSPEND_IDLE, st: serializedState } };

  // Per-browser restart buttons: one per browser that's running + holding memory
  // on this host. Each carries its own bundleId so the one-shot claim keys on it
  // (the owner can bounce Arc AND Chrome on one card, but neither twice). A
  // clicked browser → disabled ✓; the memory tag reflects what was reclaimed.
  const browsers = bounded.browsers ?? [];
  const restarted = new Set(bounded.restartedBrowsers ?? []);
  const browserBtns = browsers.map((b) => restarted.has(b.bundleId)
    ? { tag: 'button', type: 'default', disabled: true,
        text: { tag: 'plain_text', content: `✓ 已重启 ${b.label}` },
        value: { action: OVERLOAD_ACTION_NOOP } }
    : { tag: 'button', type: 'danger',
        text: { tag: 'plain_text', content: browserButtonLabel(b.label, b.memMB) },
        value: { action: OVERLOAD_ACTION_RESTART_BROWSER, bundleId: b.bundleId, st: serializedState } });

  const memEntries = browsers
    .filter(b => Number.isFinite(b.memMB) && b.memMB > 0)
    .map(b => {
      const safeLabel = sanitizeLarkMdInline(b.label, MAX_BROWSER_LABEL_LEN);
      const memTag = b.memMB >= 1024 ? `${(b.memMB / 1024).toFixed(1)}G` : `${Math.round(b.memMB)}M`;
      return `**${safeLabel} ${memTag}**`;
    });
  const memList = memEntries.length ? `内存占用：${memEntries.join(' · ')}` : '';

  const actionRows: unknown[] = [{ tag: 'action', actions: [cleanBtn, suspendBtn] }];
  // Repo convention: <= 4 buttons per `action` row. With 5+ custom browser
  // targets we'd otherwise cram them all into one row; chunk into rows of 4.
  for (let i = 0; i < browserBtns.length; i += 4) {
    actionRows.push({ tag: 'action', actions: browserBtns.slice(i, i + 4) });
  }

  const noteLines = [
    '清僵尸=关闭进程已退出的僵尸会话；挂起闲置=挂起空闲可恢复会话（下条消息冷恢复）。',
  ];
  if (browsers.length) noteLines.push('重启浏览器=优雅退出并重开该浏览器（会恢复标签页），用于释放浏览器占用的大块内存。');
  noteLines.push('仅管理员可操作，每个按钮可点一次。');

  const elements: unknown[] = [
    { tag: 'div', text: { tag: 'lark_md', content: `**触发维度：**${why}\n${stateMetricsLine(bounded)}` } },
    { tag: 'div', text: { tag: 'lark_md', content: `当前可降压：**僵尸会话 ${bounded.stopped} 个** · **闲置会话 ${bounded.idle} 个**` } },
  ];
  if (bounded.autoSuspendedN !== undefined && bounded.autoSuspendedN > 0) {
    elements.push({
      tag: 'div',
      text: { tag: 'lark_md', content: `本 bot 已因整机过载自动挂起 **${bounded.autoSuspendedN}** 个闲置会话（下条消息冷恢复）` },
    });
  }
  if (memList) elements.push({ tag: 'div', text: { tag: 'lark_md', content: memList } });
  elements.push({ tag: 'hr' });
  elements.push(...actionRows);
  elements.push({ tag: 'note', elements: [{ tag: 'lark_md', content: noteLines.join('') }] });

  return {
    config: { wide_screen_mode: true },
    header: { template: 'red', title: { tag: 'plain_text', content: `⚠️ 机器过载告警${host}` } },
    elements,
  };
}

/**
 * Normalize card state and assemble the card, dropping trailing browser rows
 * until the FULL serialized payload fits the Feishu byte budget. The same
 * `st` is copied into every live button, so a single-state character cap is
 * not enough; re-normalizing the reduced state also keeps `restartedBrowsers`
 * consistent with the rows that remain. `noteContent` (already escaped) is
 * appended for the browser-failure card so its extra note is counted too.
 */
function buildOverloadAlertCardObject(
  st: OverloadCardState,
  hostLabel?: string,
  noteContent?: string,
): OverloadCardObject {
  const safeHost = sanitizePlainText(hostLabel, MAX_HOST_LABEL_LEN);
  let { state: bounded, serializedState } = normalizeCardStateForSerialization(st);

  const assemble = (): OverloadCardObject => {
    const card = assembleOverloadAlertCard(bounded, serializedState, safeHost);
    if (noteContent) {
      card.elements.push({ tag: 'note', elements: [{ tag: 'lark_md', content: noteContent }] });
    }
    return card;
  };

  let card = assemble();
  let requestBytes = turnReplyCardRequestBytes(JSON.stringify(card), BUDGET_PROBE_RECEIVE_ID);
  while (
    requestBytes > TURN_REPLY_CARD_MAX_BYTES
    && (bounded.browsers?.length ?? 0) > 0
  ) {
    const browsers = bounded.browsers!;
    const reduced: OverloadCardState = {
      ...bounded,
      browsers: browsers.slice(0, browsers.length - 1),
    };
    const renormalized = normalizeCardStateForSerialization(reduced);
    bounded = renormalized.state;
    serializedState = renormalized.serializedState;
    card = assemble();
    requestBytes = turnReplyCardRequestBytes(JSON.stringify(card), BUDGET_PROBE_RECEIVE_ID);
  }
  return card;
}

/**
 * Build the interactive Feishu overload card from card state (returns a JSON
 * string). This one builder renders BOTH the initial alert and every post-click
 * rebuild: it always shows two buttons so clicking one never removes the other.
 *
 *  - Not-yet-run button → live callback, label shows the candidate count
 *    (「🧹 清僵尸会话 (N)」). Carries the full `st` so the handler can rebuild.
 *  - Already-run button → disabled + a `✓ 已清理 X 个` label (with a `noop`
 *    fail-safe action for clients that don't suppress disabled callbacks).
 *
 * Each button also carries its own nonce claim (one-shot per action), so the
 * owner can click both buttons on one card, but neither twice.
 */
export function buildOverloadAlertCard(st: OverloadCardState, hostLabel?: string): string {
  return JSON.stringify(buildOverloadAlertCardObject(st, hostLabel));
}

/** Display-only card for the `recovered` edge (no buttons). */
export function buildOverloadRecoveredCard(action: OverloadAlertAction, hostLabel?: string): string {
  const safeHost = sanitizePlainText(hostLabel, MAX_HOST_LABEL_LEN);
  const host = safeHost ? `（${safeHost}）` : '';
  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: { template: 'green', title: { tag: 'plain_text', content: `✅ 机器负载已恢复${host}` } },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: metricsLine(action.metrics) } },
      { tag: 'note', elements: [{ tag: 'lark_md', content: 'botmux 会话可以正常冷启动了。' }] },
    ],
  });
}

/** Grey "this alert card has expired" card (daemon restart lost the nonce, etc.). */
export function buildOverloadExpiredCard(detail = ''): string {
  const safeDetail = sanitizeLarkMdInline(detail, MAX_DETAIL_LEN);
  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: { template: 'grey', title: { tag: 'plain_text', content: '⏳ 操作已失效' } },
    elements: [{ tag: 'div', text: { tag: 'lark_md', content: safeDetail || '这张告警卡已过期（daemon 重启或超时）。等待下一次告警即可。' } }],
  });
}

/**
 * Failure card for a browser-restart click that could not complete (quit failed,
 * refused to quit within the window, or quit-but-relaunch-failed). Rendered as a
 * FULL patchable alert card (not a toast): the browser-restart handler can run up
 * to ~12s, past the 2.5s card-ACK window, after which a toast-only result is
 * dropped by the dispatcher — so the failure must ride a card the dispatcher can
 * patch in. Carries the rebuilt alert `st` so every still-live button (including
 * this browser's, whose claim was released for retry) stays clickable.
 */
export function buildOverloadBrowserFailureCard(st: OverloadCardState, label: string, detail: string, hostLabel?: string): string {
  const safeLabel = sanitizeLarkMdInline(label, MAX_BROWSER_LABEL_LEN) || '浏览器';
  const safeDetail = sanitizeLarkMdInline(detail, MAX_DETAIL_LEN) || '重启失败';
  const noteContent = `⚠️ **${safeLabel}**：${safeDetail}`;
  return JSON.stringify(buildOverloadAlertCardObject(st, hostLabel, noteContent));
}

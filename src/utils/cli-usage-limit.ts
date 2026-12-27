export type CliUsageLimitKind = 'usage' | 'rate';
export type CliUsageLimitSource = 'antigravity-error-composer' | 'antigravity-native-log' | 'codex-app-terminal';

/** Serializable transcript position sampled immediately before an Antigravity
 * input was written. A no-output/answered proof may only use USER_INPUT records
 * at or after this boundary, including when the full/compact view changes. */
export interface AntigravityTranscriptWriteBoundary {
  readonly sampledTranscriptPath?: string;
  readonly minByteOffset: number;
  readonly skipPriorMatches?: number;
}

export function sameAntigravityTranscriptWriteBoundary(
  a: AntigravityTranscriptWriteBoundary | undefined,
  b: AntigravityTranscriptWriteBoundary | undefined,
): boolean {
  return a === b || Boolean(a && b
    && a.sampledTranscriptPath === b.sampledTranscriptPath
    && a.minByteOffset === b.minByteOffset
    && (a.skipPriorMatches ?? 0) === (b.skipPriorMatches ?? 0));
}

export interface CliUsageLimitState {
  limited: true;
  kind: CliUsageLimitKind;
  retryAtMs: number;
  retryLabel: string;
  retryReady: boolean;
  /** Stable identity of one relative-countdown refusal, persisted so a
   * reattached worker cannot move its already-observed reset deadline. */
  relativeResetKey?: string;
  /** A confirmed native quota source must survive unrelated PTY output. */
  source?: CliUsageLimitSource;
  /** Canonical primary native episode key: `log:<glog-ts>` when log-backed,
   *  else `composer:<errorId>`. Independent of countdown wording. */
  nativeEpisodeKey?: string;
  /** Companion native key when one episode was observed simultaneously on both
   *  a footerless composer and a native executor log (`composer:<errorId>`).
   *  Never populated for replacement logs on an already-known composer. */
  linkedNativeEpisodeKey?: string;
  /** Paired native transcript proof that the turn produced zero output or side
   *  effects after USER_INPUT and may be safely auto-replayed after rotation. */
  directFailure?: true;
  /** Current-turn pre-write boundary backing directFailure. It is persisted
   *  alongside the provisional failed turn so daemon settlement re-proves the
   *  same input window instead of accepting an older identical prompt. */
  antigravityWriteBoundary?: AntigravityTranscriptWriteBoundary;
}

export interface CliUsageLimitNotDetected {
  limited: false;
}

export type CliUsageLimitDetection = CliUsageLimitState | CliUsageLimitNotDetected;

/** Maximum accepted parsed reset horizon (1 leap year). Covers daily, weekly,
 *  monthly and annual quotas while rejecting pathological durations (e.g.
 *  "99999999d" or year-9999 stamps) that would lock sessions or overflow
 *  downstream 32-bit timers. */
export const MAX_PARSED_RESET_DURATION_MS = 366 * 86_400_000;

const USAGE_LIMIT_LINE_PATTERNS = [
  /\bhit (?:your )?(?:usage )?limits?\b/i,
  /\b(?:quota|limit)[ \t]+(?:reached|exceeded)\b/i,
  /\b(?:reached|exceeded) (?:your )?(?:usage )?(?:limit|quota)\b/i,
];

const USAGE_LIMIT_PREFIX_PATTERN = /\busage limits?/i;
const USAGE_LIMIT_VERB_PATTERN = /(?:reached|exceeded|try again)\b/i;

const RATE_LIMIT_LINE_PATTERNS = [
  /\brate limited\b/i,
  /\bexceeded retry limit\b/i,
];

const RATE_LIMIT_PREFIX_PATTERN = /\brate limits?/i;
const RATE_LIMIT_VERB_PATTERN = /(?:reached|exceeded)\b/i;

// Provider error ENVELOPE whose 429 is the status code, not a status word:
//   Error: 429: {"code":"429","message":"Too many requests","type":"limitation"}
//   Retry failed after 3 attempts: 429: {"code":"429", ...}
// (OpenAI-compatible providers such as MiMo v2.6 Flash; Pi shows these lines
// verbatim). Three guards keep ordinary code/tool output from matching — this
// detector runs on every screen frame:
//  1. The `error:` / retry-exhaustion label is anchored to the logical line
//     start (lookbehind, optional indent), so an identifier or string merely
//     CONTAINING the token — `const error: …`, `parseError: …`,
//     `console.log("error:", …)` — cannot anchor a match. A line whose first
//     token is a different label (e.g. `HTTPError: …`) is likewise excluded.
//  2. The outer 429 keeps its `\b`, so `1429:` / `x429:` cannot match.
//  3. No `{` may appear between the label and the outer 429 (the envelope's
//     own brace is the first one), and the gap is one line / ≤40 chars, so a
//     line-start object property such as `error: {429: {code: 429}}` cannot.
const RATE_LIMIT_ENVELOPE_PATTERN = /(?<=^|\n)[ \t]*(?:error:|retry failed after \d+ attempts:)[^\n{]{0,40}?\b429:\s*\{\s*"?code"?\s*:\s*"?429\b/i;

// HTTP-style hard rate limits from CLI/provider retries (Codex/OpenAI path).
// Anchor 429 to rate-limit context. A bare /\b429\b/ (or a bare "too many
// requests") false-positives on ordinary TUI content — port numbers, log
// line numbers, and especially agent command output (e.g. code/docs that
// literally print "Too Many Requests"). This detector runs on every screen
// frame, so keep it tight: only 429 that sits next to a status word or the
// full "429 Too Many Requests" phrase, plus the explicit retry-exhaustion line.
// These patterns may span a line break via `\s`, so they scan full text via
// precompiled global regexes rather than per-line matching.
const RATE_LIMIT_MULTILINE_PATTERNS = [
  /status:\s*429\b/i,
  /\b429\s+too many requests\b/i,
  RATE_LIMIT_ENVELOPE_PATTERN,
];

const RATE_LIMIT_MULTILINE_PATTERNS_G = RATE_LIMIT_MULTILINE_PATTERNS.map(
  pattern => new RegExp(pattern.source, 'gi'),
);

// Hard rate-limit signatures that often omit a wall-clock retry time.
// Only these get the fixed-cooldown fallback so generic "try again later"
// usage copy stays non-blocking (existing product decision). Same tightened
// contexts as above — never a bare 429 / bare "too many requests".
const HARD_RATE_LIMIT_WITHOUT_TIME_PATTERNS = [
  ...RATE_LIMIT_MULTILINE_PATTERNS,
  /\bexceeded retry limit\b/i,
];

const COMPOUND_DURATION_PART_PATTERN = /(\d+(?:\.\d+)?)([dhms])/gi;
const DEFAULT_CONSUMED_QUOTA_KEYS_LIMIT = 32;

// Quantized cooldown for hard 429-style errors without a parseable clock time.
// Bucketed so repeated screen ticks produce a stable usageLimitStateKey.
export const HARD_RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;

const RETRY_TIME_PATTERNS = [
  /\btry\s+again\s+at\s+(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)\b/i,
  /\bresets?(?:\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)\b/i,
];

function validEpochMs(now: Date): number | null {
  const ms = now.getTime();
  return Number.isFinite(ms) ? ms : null;
}

function hasPattern(text: string, patterns: RegExp[]): boolean {
  return patterns.some(pattern => pattern.test(text));
}

/** Linear-time equivalent of `/<prefix>.*<verb>/i` within a single JS line
 *  segment (no `\n`, `\r`, `\u2028`, or `\u2029`), eliminating O(N^2) regex
 *  backtracking on pathological single-line inputs. */
function hasInlinePrefixThenVerb(line: string, prefix: RegExp, verb: RegExp): boolean {
  if (line.includes('\r') || line.includes('\u2028') || line.includes('\u2029')) {
    for (const segment of line.split(/[\r\u2028\u2029]/)) {
      const prefixMatch = prefix.exec(segment);
      if (prefixMatch && verb.test(segment.slice(prefixMatch.index + prefixMatch[0].length))) {
        return true;
      }
    }
    return false;
  }
  const prefixMatch = prefix.exec(line);
  return Boolean(prefixMatch && verb.test(line.slice(prefixMatch.index + prefixMatch[0].length)));
}

function lineMatchesUsageLimit(line: string): boolean {
  return hasPattern(line, USAGE_LIMIT_LINE_PATTERNS)
    || hasInlinePrefixThenVerb(line, USAGE_LIMIT_PREFIX_PATTERN, USAGE_LIMIT_VERB_PATTERN);
}

function lineMatchesRateLimit(line: string): boolean {
  return hasPattern(line, RATE_LIMIT_LINE_PATTERNS)
    || hasInlinePrefixThenVerb(line, RATE_LIMIT_PREFIX_PATTERN, RATE_LIMIT_VERB_PATTERN);
}

/** Reverse-scan LF-delimited lines and return the start offset of the latest
 *  matching line, or -1 if none match. */
function lastMatchingLineStart(text: string, matcher: (line: string) => boolean): number {
  let lineEnd = text.length;
  while (lineEnd >= 0) {
    const prevNewline = lineEnd > 0 ? text.lastIndexOf('\n', lineEnd - 1) : -1;
    const lineStart = prevNewline + 1;
    if (matcher(text.slice(lineStart, lineEnd))) {
      return lineStart;
    }
    if (prevNewline < 0) break;
    lineEnd = prevNewline;
  }
  return -1;
}

function lastUsageRefusalLine(text: string): number {
  return lastMatchingLineStart(text, lineMatchesUsageLimit);
}

function lastRateRefusalLine(text: string): number {
  let start = lastMatchingLineStart(text, lineMatchesRateLimit);
  for (const pattern of RATE_LIMIT_MULTILINE_PATTERNS_G) {
    for (const match of text.matchAll(pattern)) {
      start = Math.max(start, text.lastIndexOf('\n', match.index - 1) + 1);
    }
  }
  return start;
}

function hasUsageLimitPattern(text: string): boolean {
  return lastUsageRefusalLine(text) >= 0;
}

function hasRateLimitPattern(text: string): boolean {
  return lastMatchingLineStart(text, lineMatchesRateLimit) >= 0
    || hasPattern(text, RATE_LIMIT_MULTILINE_PATTERNS);
}

/** Allocation-free check that every character in `text[start..end)` is
 *  whitespace (matching `String.prototype.trim()`). */
function isOnlyWhitespaceBetween(text: string, start: number, end: number): boolean {
  for (let i = end - 1; i >= start; i--) {
    const code = text.charCodeAt(i);
    if (code === 32 || (code >= 9 && code <= 13)) continue;
    if (code < 128 || !/\s/.test(text[i]!)) return false;
  }
  return true;
}

function parseMeridiemTime(text: string, now: Date): { retryAtMs: number; retryLabel: string } | null {
  const nowMs = validEpochMs(now);
  if (nowMs === null) return null;

  for (const pattern of RETRY_TIME_PATTERNS) {
    const match = pattern.exec(text);
    if (!match) continue;

    const rawHour = Number(match[1]);
    const minute = match[2] === undefined ? 0 : Number(match[2]);
    const meridiem = match[3].toLowerCase().replace(/\./g, '');
    if (!Number.isInteger(rawHour) || rawHour < 1 || rawHour > 12) return null;
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;

    let hour = rawHour % 12;
    if (meridiem === 'pm') hour += 12;

    const retryAt = new Date(nowMs);
    retryAt.setHours(hour, minute, 0, 0);
    // CLI output only includes a wall-clock time, not a date. Roll passed AM
    // times into tomorrow because afternoon→midnight resets are common. Passed
    // PM times stay on today: they might mean "just reset" or "tomorrow PM",
    // and a wrong ready state self-heals when the CLI rejects the retry again.
    if (retryAt.getTime() < nowMs && hour < 12) {
      retryAt.setDate(retryAt.getDate() + 1);
    }

    const retryAtMs = retryAt.getTime();
    if (!Number.isFinite(retryAtMs)) return null;

    return {
      retryAtMs,
      retryLabel: match[0].replace(/^(?:try\s+again\s+at|resets?(?:\s+at)?)\s+/i, '').trim(),
    };
  }
  return null;
}

/** `2d4h` / `3h20m` / `45s` in milliseconds; units must strictly descend. */
function parseCompoundDuration(label: string): number | null {
  const scales: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };
  let duration = 0;
  let previousScale = Infinity;
  let matched = false;
  let matchedLength = 0;
  for (const part of label.matchAll(COMPOUND_DURATION_PART_PATTERN)) {
    const scale = scales[part[2]!.toLowerCase()]!;
    if (scale >= previousScale) return null;
    previousScale = scale;
    const value = Number(part[1]);
    if (!Number.isFinite(value) || value < 0) return null;
    const segmentMs = value * scale;
    if (!Number.isFinite(segmentMs) || segmentMs > MAX_PARSED_RESET_DURATION_MS) return null;
    duration += segmentMs;
    if (!Number.isFinite(duration) || duration > MAX_PARSED_RESET_DURATION_MS) return null;
    matched = true;
    matchedLength += part[0].length;
  }
  if (!matched || matchedLength !== label.length) return null;
  const rounded = Math.round(duration);
  return Number.isSafeInteger(rounded) && rounded >= 0 && rounded <= MAX_PARSED_RESET_DURATION_MS
    ? rounded
    : null;
}

// A dated reset with an explicit zone, as gateways and proxies phrase account
// quota exhaustion: "available again at 2026-12-05 17:03 UTC",
// "resets at 2026-12-05T17:03:00Z", "until 2026-12-05T17:03:00+08:00".
// The preposition alone is not enough: "token valid until …", "expires after …"
// and "request rejected at …" use the same words. A match therefore also has to
// sit in a clause carrying reset/retry/again or quota/limit-exhaustion wording
// (see datedResetHasResetContext). Zone-less stamps are ambiguous and skipped,
// and so are a named zone followed by an offset ("UTC+8", which is not UTC) and
// a zone letter that starts a word ("17:03 zone").
const DATED_RESET_PATTERN = /\b(?:at|until|after)\s+(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|UTC|GMT|[+-]\d{2}:?\d{2})(?![A-Za-z\d+-]|:\d)/gi;

// Relative resets in a structured 429: "resets in 3h20m", "try again in 2d4h",
// "available again in 2d4h", and the "(in 2d4h)" gateways append to a dated one.
const STATED_RELATIVE_RESET_PATTERNS = [
  /\b(?:resets?|try\s+again|available\s+again)\s+in\s+((?:\d+(?:\.\d+)?[dhms]\s*)+)(?=$|[.,!;)\]\r\n])/gi,
  /\(\s*in\s+((?:\d+(?:\.\d+)?[dhms]\s*)+)\)/gi,
];

interface StatedReset { retryAtMs: number; retryLabel: string }

/** Whether the clause immediately governing a time expression states a
 *  rate-limit reset rather than an unrelated timestamp/duration (token
 *  validity, expiry, request/log time). Used for dated matches (whose only
 *  anchor is the at/until/after preposition) and for bare "(in …)"
 *  parentheticals (which carry no reset verb of their own). Worded relative
 *  forms ("resets in …", "try again in …") are self-contextual and do not
 *  call this. Only the ≤60 chars before the match are inspected, cut at the
 *  last clause boundary including commas, so an earlier clause such as
 *  "try again later," cannot launder a later "session expires after …"
 *  stamp; a bare "again" in "request rejected again at …" does not qualify —
 *  only full phrases ("try again", "available again") do. Failing closed
 *  keeps the transient cooldown: the chain still retries same-CLI and then
 *  switches. */
function clauseHasResetContext(text: string, matchIndex: number): boolean {
  const windowStart = Math.max(0, matchIndex - 60);
  let clause = text.slice(windowStart, matchIndex);
  const boundary = Math.max(
    clause.lastIndexOf(';'), clause.lastIndexOf(','), clause.lastIndexOf('\n'),
    clause.lastIndexOf('.'), clause.lastIndexOf('!'), clause.lastIndexOf('?'),
  );
  if (boundary >= 0) clause = clause.slice(boundary + 1);
  if (/\b(?:resets?|resetting|retry(?:ing)?|try\s+again|available(?:\s+again)?|usable\s+again|ready\s+again|recovers?|recovery|unblocks?|cooldown|cooling\s+down|restored?|returns?|backoff|back-off)\b/i.test(clause)) {
    return true;
  }
  return /\b(?:quota|usage|rate|limit)\b[^,;.\n]{0,40}?\b(?:reached|exceeded|exhausted|hit|used\s+up|depleted)\b/i.test(clause);
}

function datedResetFromMatch(match: RegExpMatchArray): StatedReset | null {
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(v => (v === undefined ? 0 : Number(v)));
  if (hour! > 23 || minute! > 59 || second! > 59) return null;
  const zone = match[7]!.toUpperCase();
  let offsetMs = 0;
  if (zone !== 'Z' && zone !== 'UTC' && zone !== 'GMT') {
    const sign = zone.startsWith('-') ? -1 : 1;
    const digits = zone.slice(1).replace(':', '');
    const offsetHours = Number(digits.slice(0, 2));
    const offsetMinutes = Number(digits.slice(2));
    if (offsetHours > 14 || offsetMinutes > 59) return null;
    offsetMs = sign * (offsetHours * 60 + offsetMinutes) * 60_000;
  }
  const wallClock = new Date(Date.UTC(year!, month! - 1, day!, hour!, minute!, second!));
  // Date.UTC rolls 2026-02-31 into March; a stated reset must be a real date.
  if (wallClock.getUTCFullYear() !== year || wallClock.getUTCMonth() !== month! - 1
    || wallClock.getUTCDate() !== day) return null;
  const retryAtMs = wallClock.getTime() - offsetMs;
  if (!Number.isSafeInteger(retryAtMs) || !Number.isFinite(new Date(retryAtMs).getTime())) return null;
  return { retryAtMs, retryLabel: match[0].replace(/^(?:at|until|after)\s+/i, '').trim() };
}

/** Every well-formed dated or relative reset in `text`. A parenthesized
 *  "(in …)" that directly follows a dated one ("at 2026-12-05 17:03 UTC
 *  (in 2d4h)") restates that timestamp, so it is not a separate candidate:
 *  once the date has passed, the stale "(in 2d4h)" must not revive it. Worded
 *  forms ("resets in 3h") are their own statement and always count.
 *
 * `nowMs` is the decision/reading clock (used only by the caller's expiry and
 * threshold checks); `anchorMs` is the failure record's own time, which
 * relative durations are phrased against ("in 30m" means 30m after the record,
 * not after a late drain). Dated stamps are absolute and ignore the anchor. */
function statedResetCandidates(text: string, nowMs: number, anchorMs: number): StatedReset[] {
  const candidates: StatedReset[] = [];
  const datedEnds: number[] = [];
  const maxRetryAtMs = nowMs + MAX_PARSED_RESET_DURATION_MS;
  for (const match of text.matchAll(DATED_RESET_PATTERN)) {
    const reset = datedResetFromMatch(match);
    // Register the endpoint only for a usable reset in reset context: an
    // invalid date, an out-of-horizon stamp, or an unrelated validity/request
    // stamp must not suppress an adjacent "(in …)" that states its own
    // well-formed wait.
    if (!reset || reset.retryAtMs > maxRetryAtMs || !clauseHasResetContext(text, match.index)) continue;
    datedEnds.push(match.index + match[0].length);
    candidates.push(reset);
  }
  for (const pattern of STATED_RELATIVE_RESET_PATTERNS) {
    let datedCursor = 0;
    let checkedDatedCursor = -1;
    for (const match of text.matchAll(pattern)) {
      if (match[0].startsWith('(')) {
        if (datedEnds.length > 0) {
          while (datedCursor + 1 < datedEnds.length && datedEnds[datedCursor + 1]! <= match.index) {
            datedCursor++;
          }
          if (datedEnds[datedCursor]! <= match.index && datedCursor !== checkedDatedCursor) {
            checkedDatedCursor = datedCursor;
            if (isOnlyWhitespaceBetween(text, datedEnds[datedCursor]!, match.index)) continue;
          }
        }
        // A bare "(in …)" carries no reset verb; its governing clause must
        // state a reset/exhaustion context, or a token-expiry duration in the
        // same error body would be read as the rate-limit reset wait.
        if (!clauseHasResetContext(text, match.index)) continue;
      }
      const label = match[1]!.replace(/\s+/g, '');
      const duration = parseCompoundDuration(label);
      if (duration === null) continue;
      const retryAtMs = anchorMs + duration;
      if (
        Number.isSafeInteger(retryAtMs)
        && retryAtMs <= maxRetryAtMs
        && Number.isFinite(new Date(retryAtMs).getTime())
      ) {
        candidates.push({ retryAtMs, retryLabel: label });
      }
    }
  }
  return candidates;
}

function parseRelativeReset(text: string, now: Date): {
  retryAtMs: number; retryLabel: string; relativeResetKey: string;
} | null {
  const nowMs = validEpochMs(now);
  if (nowMs === null) return null;
  const match = /\bresets?\s+in\s+((?:\d+(?:\.\d+)?[dhms]\s*)+)(?=$|[.,!;)\]\r\n])/i.exec(text);
  if (!match) return null;
  const label = match[1]!.replace(/\s+/g, '');
  const duration = parseCompoundDuration(label);
  if (duration === null) return null;
  const retryAtMs = nowMs + duration;
  if (
    !Number.isSafeInteger(retryAtMs)
    || retryAtMs > nowMs + MAX_PARSED_RESET_DURATION_MS
    || !Number.isFinite(new Date(retryAtMs).getTime())
  ) {
    return null;
  }
  const errorId = /(?:^|\n)[ \t]*Error ID:[ \t]*([a-zA-Z0-9-]+)/.exec(text)?.[1] ?? '';
  return { retryAtMs, retryLabel: label, relativeResetKey: `${duration}:${errorId}` };
}

/** Stable fixed cooldown pinned to wall-clock buckets for hard 429 fallbacks. */
const HARD_RATE_LIMIT_FALLBACK_LABEL = '5-10 min';

/** A dated or relative reset in a structured 429 counts as the retry time only
 *  when it is at least this far away; a shorter one ("resets at 18:48 UTC
 *  (in 30s)", a per-minute gateway limit) stays transient so the quota fallback
 *  chain retries the same CLI instead of leaving it. The chain only moves down
 *  and never returns, and its ~15.5 minutes of same-CLI retries come on top of
 *  the CLI's own internal 429 retries, so this is about twice the sum of the
 *  chain's retry delays for headroom. Must stay at or above that sum (asserted
 *  in the chain's tests). */
export const STATED_RESET_EXHAUSTED_MIN_WAIT_MS = 30 * 60_000;

/** A rate limit that carried no provider reset time, so botmux applied its own
 * cooldown: usually transient, unlike a quota with a stated reset clock. */
export function isTransientRateLimit(state: CliUsageLimitState): boolean {
  return state.kind === 'rate' && state.retryLabel === HARD_RATE_LIMIT_FALLBACK_LABEL;
}

function hardRateLimitFallbackTime(now: Date): { retryAtMs: number; retryLabel: string } {
  const nowMs = validEpochMs(now) ?? Date.now();
  const bucketStart = Math.floor(nowMs / HARD_RATE_LIMIT_COOLDOWN_MS) * HARD_RATE_LIMIT_COOLDOWN_MS;
  // End of the *next* full bucket so the wait is always in (5min, 10min].
  // Within one bucket every screen tick returns the same retryAtMs/key.
  const retryAtMs = bucketStart + 2 * HARD_RATE_LIMIT_COOLDOWN_MS;
  return {
    retryAtMs,
    // Label reflects the real (5min, 10min] window, not an optimistic "~5 min":
    // the card's countdown text must not undersell how long the wait can be.
    retryLabel: HARD_RATE_LIMIT_FALLBACK_LABEL,
  };
}

export interface DetectUsageLimitOptions {
  /**
   * Suppress the screen-scan `rate` verdict entirely. Set for CLIs that have an
   * authoritative structured rate-limit signal (Claude family via transcript
   * `error:"rate_limit"`): there, scraping the screen for "429" / "rate limit"
   * only produces false positives (the model's own output, or a dev editing
   * rate-limit code, puts those phrases on screen). `usage` quota detection is
   * unaffected — it has no structured equivalent yet.
   */
  suppressRateKind?: boolean;
  /**
   * Whether the CLI is demonstrably producing output (PTY activity within the
   * caller's freshness window). The active-work gate in detectScreenUsageLimit
   * only suppresses the verdict while this is true. `working`/`analyzing`
   * alone do not prove output is progressing — `working` is the default
   * projection whenever promptReady === false — so a non-structured CLI
   * blocked at a rate/quota error screen that never renders its configured
   * ready prompt stays `working` forever (only Codex App projects `stalled`),
   * and a genuine blocking 429 would be suppressed indefinitely. Pass `false`
   * when PTY output has been quiescent past the window so the detector still
   * runs on a parked error screen. Omit (or pass `true`) to keep the
   * conservative suppress-on-working behavior.
   */
  outputActive?: boolean;
}

/**
 * Whether a runtime screen status proves the CLI is actively doing work.
 *
 * The screen-scan detector cannot tell a live limit block from limit-shaped
 * text the CLI itself put on screen — a model answer quoting a business 429,
 * tool output, docs, test fixtures. The runtime status disambiguates: a
 * rate/usage limit blocks the CLI, and a blocked CLI sits at an error/prompt
 * screen (`idle`/`stalled`); it does not keep producing output. So while the
 * CLI is `working`/`analyzing`, any "429 / rate limit / usage limit" text on
 * screen is the CLI's own output or a transient retry it is handling
 * internally, and a screen-scan verdict must be suppressed. Root cause of the
 * "CLI 还在跑却提示限额已达" false reports (Codex/Hermes, 2026-08).
 *
 * Caveat (refined by detectScreenUsageLimit's `outputActive` option): in this
 * worker `working` is the DEFAULT projection whenever promptReady === false,
 * not proof that output is progressing. A non-structured CLI blocked at a
 * rate-limit error screen that never renders its ready prompt stays `working`
 * forever (only Codex App projects `stalled`), so the status alone is not a
 * safe suppression gate — pair it with an output-activity signal.
 */
export function isActiveWorkRuntimeStatus(status: string | null | undefined): boolean {
  return status === 'working' || status === 'analyzing';
}

/**
 * Screen-frame detection: `detectCliUsageLimit` gated on the frame's runtime
 * status. The worker's per-frame classify path goes through here so a single
 * choke point owns the "active work suppresses the verdict" policy — keeping
 * it out of the pure text classifier, whose existing callers (turn-start
 * stale-banner snapshot) have no fresh status context.
 *
 * The suppression requires BOTH an active-work status AND actively progressing
 * output (`outputActive !== false`). When `outputActive` is `false` the CLI is
 * parked (PTY quiescent) even though the status says `working` — a blocked
 * non-structured CLI's error screen — so the detector must still run. Callers
 * that cannot assess output activity omit the hint and keep suppressing on
 * working/analyzing (the conservative default).
 */
export function detectScreenUsageLimit(
  text: string,
  status: string | null | undefined,
  now: Date = new Date(),
  opts: DetectUsageLimitOptions = {},
): CliUsageLimitDetection {
  if (isActiveWorkRuntimeStatus(status) && opts.outputActive !== false) {
    return { limited: false };
  }
  return detectCliUsageLimit(text, now, opts);
}

/**
 * Whether a CLI adapter is authoritative for structured rate limits — i.e. it
 * actually PUBLISHES a `limited` screen_update from a machine signal in its
 * transcript or signed final rather than from scraping screen text:
 *
 *  - The Claude family (`claudeDataDir`): the worker's
 *    `maybeEmitStructuredRateLimit` reads the transcript's `error:"rate_limit"`
 *    record on the `bridgeJsonlPath` path.
 *  - Codex (`emitsStructuredRateLimit`): `maybeEmitCodexStructuredRateLimit`
 *    reads the rollout's `codex_rate_limited` terminal (`isCodexRateLimitEvent`)
 *    and emits `limited`. This emit runs only under the `structuredBridgeIsCodex`
 *    gate, so among codexBridgeQueue CLIs only codex sets the flag.
 *
 *  - Codex App publishes from the signed final after matching the worker dispatch.
 *
 * When true the worker passes `suppressRateKind` so the screen-scan `rate`
 * verdict is dropped in favor of the structured signal — otherwise the model's
 * own output (or a dev editing rate-limit code) puts "429" / "exceeded retry
 * limit" on screen and the scraper cannot tell a printed 429 from a request
 * that actually returned 429.
 *
 * The other codexBridgeQueue CLIs (grok / traex / pi / hermes / mtr / cursor)
 * emit NO structured `limited` state, so they must keep screen-scanning: set
 * neither field on them or a real 429 silently loses its backoff + Dashboard
 * 「需要你」signal. Most set `reliableTurnTerminal`, so gating on that flag would
 * wrongly suppress them; gating on these two explicit capability fields keeps
 * the split exact. Extracted as a pure predicate so it has a direct unit-test
 * surface (see cli-usage-limit.test.ts) — a future adapter can't silently
 * re-broaden it.
 */
export function isStructuredRateLimitAuthoritative(
  adapter: { readonly claudeDataDir?: string; readonly emitsStructuredRateLimit?: boolean } | null | undefined,
): boolean {
  return !!adapter?.claudeDataDir || !!adapter?.emitsStructuredRateLimit;
}

export function detectCliUsageLimit(
  text: string,
  now = new Date(),
  opts: DetectUsageLimitOptions = {},
): CliUsageLimitDetection {
  const nowMs = validEpochMs(now);
  if (nowMs === null) {
    return { limited: false };
  }

  // Hot path: runs on every screen tick for every active session. Gate heavier
  // regex work behind one cheap scan for the >99% no-limit case.
  // Include 429 / retry-limit tokens — "retry" does not contain "again".
  if (!/again|reset|429|too many requests|rate limit|retry limit/i.test(text)) {
    return { limited: false };
  }

  // A viewport may retain several refusals. Parse the newest matching line
  // and the reset/Error ID below it, never a previous episode above it.
  // When rate detection is suppressed (structured-authoritative CLIs), skip
  // scanning rate patterns entirely so residual 429/rate-limit text below or
  // alongside a genuine usage quota banner never shadows it.
  const rateLine = opts.suppressRateKind ? -1 : lastRateRefusalLine(text);
  const usageLine = lastUsageRefusalLine(text);
  const start = Math.max(rateLine, usageLine);
  if (start < 0) return { limited: false };
  const latest = text.slice(start);
  const isRate = rateLine >= 0 && rateLine >= usageLine;
  const isUsage = !isRate && usageLine >= 0;
  const time = parseMeridiemTime(latest, now) ?? parseRelativeReset(latest, now);
  if (!isRate && !isUsage) return { limited: false };

  if (time) {
    return {
      limited: true,
      kind: isRate ? 'rate' : 'usage',
      retryAtMs: time.retryAtMs,
      retryLabel: time.retryLabel,
      retryReady: nowMs >= time.retryAtMs,
      ...('relativeResetKey' in time ? { relativeResetKey: `${isRate ? 'rate' : 'usage'}:${time.relativeResetKey}` } : {}),
    };
  }

  // Usage limits without a concrete clock time stay non-blocking (existing tests).
  // Hard HTTP 429 / exceeded-retry-limit paths get a stable cooldown fallback so
  // the session can still surface as limited → Dashboard「需要你」.
  if (isRate && hasPattern(latest, HARD_RATE_LIMIT_WITHOUT_TIME_PATTERNS)) {
    const fallback = hardRateLimitFallbackTime(now);
    return {
      limited: true,
      kind: 'rate',
      retryAtMs: fallback.retryAtMs,
      retryLabel: fallback.retryLabel,
      retryReady: nowMs >= fallback.retryAtMs,
    };
  }

  return { limited: false };
}

export function isAntigravityNativeLimit(state: CliUsageLimitState | undefined): boolean {
  return state?.source === 'antigravity-error-composer' || state?.source === 'antigravity-native-log';
}

export function isExpiredNativeAntigravityQuota(
  limit: CliUsageLimitState | undefined,
  nowMs = Date.now(),
): boolean {
  return isAntigravityNativeLimit(limit) && Boolean(limit?.relativeResetKey) && limit!.retryAtMs <= nowMs;
}

function legacyComposerKeyFromRelativeReset(state: CliUsageLimitState | undefined): string | undefined {
  if (state?.source !== 'antigravity-error-composer' || !state.relativeResetKey) return undefined;
  const first = state.relativeResetKey.indexOf(':');
  const second = first >= 0 ? state.relativeResetKey.indexOf(':', first + 1) : -1;
  const errorId = second >= 0 ? state.relativeResetKey.slice(second + 1) : '';
  return errorId ? `composer:${errorId}` : undefined;
}

/** All native episode keys carried by a confirmed Antigravity limit state.
 *  Falls back to deriving `composer:<errorId>` from legacy `relativeResetKey`
 *  so persisted pre-refactor rows match new rows with zero migration. */
export function cliUsageLimitNativeKeys(state: CliUsageLimitState | undefined): string[] {
  if (!state) return [];
  const keys: string[] = [];
  if (state.nativeEpisodeKey) keys.push(state.nativeEpisodeKey);
  if (state.linkedNativeEpisodeKey && !keys.includes(state.linkedNativeEpisodeKey)) {
    keys.push(state.linkedNativeEpisodeKey);
  }
  if (keys.length === 0) {
    const legacy = legacyComposerKeyFromRelativeReset(state);
    if (legacy) keys.push(legacy);
  }
  return keys;
}

/** Canonical primary episode key across worker, daemon, history, tombstones,
 *  and notifications. Always prefers `log:*` over `composer:*`, then falls back
 *  to `relativeResetKey` for generic/legacy states. */
export function cliUsageLimitEpisodeKey(state: CliUsageLimitState | undefined): string | undefined {
  if (!state) return undefined;
  if (state.nativeEpisodeKey?.startsWith('log:')) return state.nativeEpisodeKey;
  if (state.linkedNativeEpisodeKey?.startsWith('log:')) return state.linkedNativeEpisodeKey;
  return state.nativeEpisodeKey
    ?? state.linkedNativeEpisodeKey
    ?? legacyComposerKeyFromRelativeReset(state)
    ?? state.relativeResetKey;
}

/** Whether two usage-limit states represent the same underlying episode.
 *  Conflicting `log:*` keys never match even if they share a composer Error ID;
 *  linked `log:* <-> composer:*` pairs match bidirectionally. */
export function isSameUsageLimitEpisode(
  a: CliUsageLimitState | undefined,
  b: CliUsageLimitState | undefined,
): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  const aKeys = cliUsageLimitNativeKeys(a);
  const bKeys = cliUsageLimitNativeKeys(b);
  if (aKeys.length > 0 && bKeys.length > 0) {
    const aLog = aKeys.find(k => k.startsWith('log:'));
    const bLog = bKeys.find(k => k.startsWith('log:'));
    if (aLog && bLog) return aLog === bLog;
    return aKeys.some(k => bKeys.includes(k));
  }
  if (aKeys.length > 0 || bKeys.length > 0) return false;
  if (a.relativeResetKey || b.relativeResetKey) {
    return a.relativeResetKey === b.relativeResetKey;
  }
  return a.source === b.source && a.retryLabel === b.retryLabel && a.retryAtMs === b.retryAtMs;
}

/** Exact structural equality for persistence diffing and skip-write guards. */
export function sameUsageLimit(
  a: CliUsageLimitState | undefined,
  b: CliUsageLimitState | undefined,
): boolean {
  if (!a || !b) return a === b;
  return a.kind === b.kind
    && a.retryAtMs === b.retryAtMs
    && a.retryLabel === b.retryLabel
    && a.retryReady === b.retryReady
    && a.relativeResetKey === b.relativeResetKey
    && a.source === b.source
    && a.nativeEpisodeKey === b.nativeEpisodeKey
    && a.linkedNativeEpisodeKey === b.linkedNativeEpisodeKey
    && a.directFailure === b.directFailure
    && sameAntigravityTranscriptWriteBoundary(a.antigravityWriteBoundary, b.antigravityWriteBoundary);
}

/** Whether any native key of `state` is present in the durable consumed set. */
export function isAntigravityEpisodeConsumed(
  consumedKeys: readonly string[] | undefined,
  state: CliUsageLimitState | undefined,
): boolean {
  if (!consumedKeys?.length || !state) return false;
  const keys = cliUsageLimitNativeKeys(state);
  if (keys.length === 0) return false;
  return keys.some(key => consumedKeys.includes(key));
}

/** Append all native keys of one or more settled episodes into a bounded FIFO
 *  consumed list (default cap 32), avoiding duplicates. Enforces cap and
 *  uniqueness even when `existing` was already oversized or contained duplicates. */
export function appendConsumedAntigravityQuotaKeys(
  existing: readonly string[] | undefined,
  episodes: readonly (CliUsageLimitState | undefined)[],
  limit = DEFAULT_CONSUMED_QUOTA_KEYS_LIMIT,
): readonly string[] | undefined {
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : DEFAULT_CONSUMED_QUOTA_KEYS_LIMIT;
  const seen = new Set<string>();
  const next: string[] = [];
  let hadDuplicates = false;
  if (existing) {
    for (const key of existing) {
      if (seen.has(key)) {
        hadDuplicates = true;
        continue;
      }
      seen.add(key);
      next.push(key);
    }
  }
  let added = false;
  for (const episode of episodes) {
    for (const key of cliUsageLimitNativeKeys(episode)) {
      if (!seen.has(key)) {
        seen.add(key);
        next.push(key);
        added = true;
      }
    }
  }
  const exceedsCap = next.length > cap;
  if (!added && !hadDuplicates && !exceedsCap) return existing;
  if (cap === 0) return [];
  return exceedsCap ? next.slice(next.length - cap) : next;
}

export function usageLimitStateKey(state: CliUsageLimitState): string {
  const key = `${state.kind}:${state.retryAtMs}:${state.retryLabel}`;
  const episode = cliUsageLimitEpisodeKey(state);
  return episode ? `${key}:${episode}` : key;
}

/** Stable worker-side evidence fingerprint for frame deduplication. Omits
 *  per-tick recomputed `retryAtMs` when an explicit episode key exists or the
 *  state is a synthetic bare-429 cooldown, preventing per-tick IPC spam while
 *  still firing on proof, source, episode, or `retryReady` transitions. */
export function usageLimitEvidenceKey(state: CliUsageLimitState | undefined): string {
  if (!state) return '';
  const episode = cliUsageLimitEpisodeKey(state);
  const includeRetryAt = !episode && !isTransientRateLimit(state);
  return JSON.stringify([
    state.kind,
    includeRetryAt ? state.retryAtMs : null,
    state.retryLabel,
    state.retryReady,
    state.source ?? null,
    state.nativeEpisodeKey ?? null,
    state.linkedNativeEpisodeKey ?? null,
    state.relativeResetKey ?? null,
    state.directFailure === true,
    state.antigravityWriteBoundary
      ? [
        state.antigravityWriteBoundary.sampledTranscriptPath ?? null,
        state.antigravityWriteBoundary.minByteOffset,
        state.antigravityWriteBoundary.skipPriorMatches ?? 0,
      ]
      : null,
  ]);
}

/** Semantic dedup suffix folded into screenshot pixel keys so static-pixel
 *  frames still emit on proof, episode, expiry, or recovery transitions. */
export function screenshotUsageLimitDedupSuffix(frame: {
  status: string;
  usageLimit?: CliUsageLimitState;
  expiredAntigravityQuota?: CliUsageLimitState;
  usageLimitRecovery?: string;
}): string {
  const parts: string[] = [];
  if (frame.status === 'limited' || frame.usageLimit) {
    parts.push(`status=${frame.status}`);
    parts.push(`limit=${usageLimitEvidenceKey(frame.usageLimit)}`);
  }
  if (frame.expiredAntigravityQuota) {
    parts.push(`expired=${cliUsageLimitEpisodeKey(frame.expiredAntigravityQuota) ?? usageLimitStateKey(frame.expiredAntigravityQuota)}`);
  }
  if (frame.usageLimitRecovery) {
    parts.push(`recovery=${frame.usageLimitRecovery}`);
  }
  return parts.length > 0 ? `:${parts.join(':')}` : '';
}

/** Stable scope identifying the logical turn / direct-input generation that
 *  produced a usage-limit observation. Used to pin synthetic bare-429 cooldowns
 *  within a single turn without leaking expired cooldowns across turns. */
export function computeUsageLimitTurnScope(
  turnId: string | undefined,
  dispatchAttempt: number | undefined,
  directInputEpoch: number | undefined,
): string {
  const normalizedAttempt = typeof dispatchAttempt === 'number' && Number.isFinite(dispatchAttempt)
    ? dispatchAttempt
    : null;
  const normalizedEpoch = typeof directInputEpoch === 'number' && Number.isFinite(directInputEpoch)
    ? directInputEpoch
    : 0;
  return JSON.stringify([turnId ?? null, normalizedAttempt, normalizedEpoch]);
}

/** Fields of a {@link computeUsageLimitTurnScope} scope, or `undefined` when unparsable. */
export function parseUsageLimitTurnScope(scope: string | undefined):
  { turnId: string | null; dispatchAttempt: number | null; directInputEpoch: number } | undefined {
  if (!scope) return undefined;
  try {
    const parsed = JSON.parse(scope);
    if (!Array.isArray(parsed) || parsed.length !== 3) return undefined;
    const [turnId, dispatchAttempt, directInputEpoch] = parsed;
    if (turnId !== null && typeof turnId !== 'string') return undefined;
    if (dispatchAttempt !== null && (typeof dispatchAttempt !== 'number' || !Number.isFinite(dispatchAttempt))) return undefined;
    if (typeof directInputEpoch !== 'number' || !Number.isFinite(directInputEpoch)) return undefined;
    return { turnId, dispatchAttempt, directInputEpoch };
  } catch {
    return undefined;
  }
}

/** Exact attempt identity for limit-recovery evidence. Missing attempts match
 *  only other missing attempts: a compatibility terminal must never wildcard
 *  an explicitly attempt-scoped refusal (or vice versa). */
export function sameUsageLimitDispatchAttempt(
  left: number | null | undefined,
  right: number | null | undefined,
): boolean {
  return left == null ? right == null : left === right;
}

export interface ReconcileUsageLimitOptions {
  nowMs?: number;
  /** Explicitly opt into pinning synthetic `5-10 min` hard-429 cooldowns across
   *  5-minute bucket rollovers ONLY within the same turn/input generation.
   *  Defaults fail-closed to `false` so new turns never inherit expired cooldowns. */
  sameTransientTurn?: boolean;
}

/** Repeated screenshots contain the same relative duration, not a new reset.
 * Keep the first deadline, including after session-state restore. Clearing the
 * prior state or seeing a new error episode starts a fresh deadline. */
export function reconcileUsageLimitState(
  previous: CliUsageLimitState | undefined,
  incoming: CliUsageLimitState,
  nowMsOrOpts: number | ReconcileUsageLimitOptions = Date.now(),
): CliUsageLimitState {
  const prevValid = Boolean(previous && Number.isFinite(previous.retryAtMs));
  if (!Number.isFinite(incoming.retryAtMs)) {
    return prevValid ? previous! : incoming;
  }
  if (!prevValid) return incoming;
  const prev = previous!;
  const rawNowMs = typeof nowMsOrOpts === 'number' ? nowMsOrOpts : nowMsOrOpts.nowMs;
  const nowMs = typeof rawNowMs === 'number' && Number.isFinite(rawNowMs) ? rawNowMs : Date.now();
  const sameTransientTurn = typeof nowMsOrOpts === 'number' ? false : nowMsOrOpts.sameTransientTurn === true;

  if (sameTransientTurn && isTransientRateLimit(prev) && isTransientRateLimit(incoming)) {
    // Under monotonic wall-clock progress incoming >= prev so Math.min keeps
    // prev's pinned bucket deadline; on backward clock jumps (NTP step back),
    // Math.min converges downward instead of freezing the session for hours.
    const retryAtMs = Math.min(prev.retryAtMs, incoming.retryAtMs);
    return {
      ...incoming,
      retryAtMs,
      retryReady: prev.retryReady || nowMs >= retryAtMs,
    };
  }

  const prevKeys = cliUsageLimitNativeKeys(prev);
  const nextKeys = cliUsageLimitNativeKeys(incoming);
  const sameRelativeReset = Boolean(prev.relativeResetKey && prev.relativeResetKey === incoming.relativeResetKey);

  // 1. Same native or linked episode, or same generic relativeResetKey.
  if (isSameUsageLimitEpisode(prev, incoming)) {
    const mergedKeys = [...new Set([...nextKeys, ...prevKeys])];
    const logKey = mergedKeys.find(k => k.startsWith('log:'));
    const composerKey = mergedKeys.find(k => k.startsWith('composer:'));
    const primaryKey = logKey ?? composerKey;
    const linkedKey = logKey && composerKey ? composerKey : undefined;
    const source = incoming.source ?? prev.source;
    const retryAtMs = sameRelativeReset ? Math.min(prev.retryAtMs, incoming.retryAtMs) : prev.retryAtMs;
    const next: CliUsageLimitState = {
      ...incoming,
      retryAtMs,
      retryReady: prev.retryReady || nowMs >= retryAtMs,
      ...(source ? { source } : {}),
    };
    if (primaryKey) next.nativeEpisodeKey = primaryKey;
    else delete next.nativeEpisodeKey;
    if (linkedKey) next.linkedNativeEpisodeKey = linkedKey;
    else delete next.linkedNativeEpisodeKey;
    return next;
  }

  // 2. Generic partial frame upgraded to a confirmed native episode on the same relativeResetKey.
  if (
    prevKeys.length === 0
    && nextKeys.length > 0
    && prev.kind === incoming.kind
    && sameRelativeReset
  ) {
    const retryAtMs = Math.min(prev.retryAtMs, incoming.retryAtMs);
    return {
      ...incoming,
      retryAtMs,
      retryReady: prev.retryReady || nowMs >= retryAtMs,
    };
  }

  // 3. Active (unexpired) native episode followed by a partial generic frame on the same relativeResetKey:
  //    keep first deadline and native provenance so a truncated capture cannot strip native identity.
  if (
    prevKeys.length > 0
    && nextKeys.length === 0
    && prev.kind === incoming.kind
    && sameRelativeReset
    && !isExpiredNativeAntigravityQuota(prev, nowMs)
  ) {
    const retryAtMs = Math.min(prev.retryAtMs, incoming.retryAtMs);
    return {
      ...incoming,
      retryAtMs,
      retryReady: prev.retryReady || nowMs >= retryAtMs,
      ...(prev.source ? { source: prev.source } : {}),
      ...(prev.nativeEpisodeKey ? { nativeEpisodeKey: prev.nativeEpisodeKey } : {}),
      ...(prev.linkedNativeEpisodeKey ? { linkedNativeEpisodeKey: prev.linkedNativeEpisodeKey } : {}),
    };
  }

  return incoming;
}

export type UsageLimitTriggerEdge =
  | { readonly kind: 'entered'; readonly notificationKey: string }
  | { readonly kind: 'replaced_expired'; readonly notificationKey: string }
  | { readonly kind: 'native_confirmation'; readonly notificationKey: string }
  | { readonly kind: 'replaced_native'; readonly notificationKey: string }
  | { readonly kind: 'replaced_transient_turn'; readonly notificationKey: string };

/** Single canonical daemon trigger-edge classifier shared by `screen_update`
 *  and `screenshot_uploaded`. Returns an edge iff rotation / fallback / owner
 *  notification should be evaluated for this state transition. */
export function classifyUsageLimitTriggerEdge(input: {
  prevStatus?: string;
  prevLimit?: CliUsageLimitState;
  prevTurnScope?: string;
  nextLimit: CliUsageLimitState;
  nextTurnScope?: string;
  nowMs?: number;
}): UsageLimitTriggerEdge | undefined {
  const { prevStatus, prevLimit, prevTurnScope, nextLimit, nextTurnScope } = input;
  const nowMs = input.nowMs ?? Date.now();
  const nextKey = usageLimitStateKey(nextLimit);

  if (prevStatus !== 'limited' || !prevLimit) {
    return { kind: 'entered', notificationKey: nextKey };
  }
  if (isExpiredNativeAntigravityQuota(prevLimit, nowMs) && !isSameUsageLimitEpisode(prevLimit, nextLimit)) {
    return { kind: 'replaced_expired', notificationKey: nextKey };
  }
  if (!isAntigravityNativeLimit(prevLimit) && isAntigravityNativeLimit(nextLimit)) {
    const sameBanner = prevLimit.kind === nextLimit.kind
      && prevLimit.retryLabel === nextLimit.retryLabel
      && prevLimit.relativeResetKey === nextLimit.relativeResetKey;
    return {
      kind: 'native_confirmation',
      notificationKey: sameBanner ? usageLimitStateKey(prevLimit) : nextKey,
    };
  }
  if (isAntigravityNativeLimit(nextLimit) && !isSameUsageLimitEpisode(prevLimit, nextLimit)) {
    return { kind: 'replaced_native', notificationKey: nextKey };
  }
  if (
    isTransientRateLimit(prevLimit)
    && isTransientRateLimit(nextLimit)
    && prevTurnScope !== undefined
    && nextTurnScope !== undefined
    && prevTurnScope !== nextTurnScope
    // The same retry-ready episode carried into a later turn is a replay of
    // the old refusal, not a new one: a fresh hard 429 always gets a future
    // deadline, so it can never share an already-elapsed `retryAtMs` (#4501).
    // Both facts come from the record the daemon already holds, not from
    // comparing the incoming deadline with the daemon clock.
    && !(prevLimit.retryReady && isSameUsageLimitEpisode(prevLimit, nextLimit))
  ) {
    return { kind: 'replaced_transient_turn', notificationKey: `${nextKey}@${nextTurnScope}` };
  }
  if (
    isTransientRateLimit(prevLimit)
    && isTransientRateLimit(nextLimit)
    && prevLimit.retryReady
    && !nextLimit.retryReady
  ) {
    return {
      kind: 'replaced_transient_turn',
      notificationKey: nextTurnScope ? `${nextKey}@${nextTurnScope}` : nextKey,
    };
  }
  return undefined;
}

/**
 * Build a rate-limit state from a STRUCTURED signal (e.g. Claude Code's
 * transcript `error: "rate_limit"` record) instead of screen text.
 *
 * The caller has already decided this IS a rate limit via a machine field, so
 * unlike detectCliUsageLimit() there is no pattern gate here — we only need to
 * fix the retry time. Claude's rate-limit records usually carry a human clock
 * in their text ("You've hit your session limit · resets 10:40pm"); gateway
 * quota 429s may instead state a dated or relative reset ("available again at
 * 2026-12-05 17:03 UTC (in 2d4h)"). When `text` yields a usable time we
 * honor it (accurate retry_ready flip), otherwise we reuse the same
 * wall-clock-bucketed fallback the screen-text hard-429 path uses so the usageLimitStateKey stays stable across repeated
 * ticks within a bucket (no persist/timer churn on the daemon side).
 */
export function structuredRateLimitState(
  text = '',
  now: Date = new Date(),
  /** Epoch ms of the failure record the text came from. Relative hints are
   *  anchored to it; omit (or pass undefined) to anchor at `now`. */
  eventAtMs?: number,
): CliUsageLimitState {
  // A parsed reset marks the limit as not transient, so the quota fallback
  // chain switches at once instead of retrying the same CLI. A wall clock keeps
  // that meaning as before. For dated and relative resets, drop the ones that
  // have passed relative to the decision clock and take the earliest; it counts
  // only when it is past the same-CLI retry window, otherwise the transient
  // cooldown applies and the chain still retries.
  const nowMs = validEpochMs(now) ?? Date.now();
  const effectiveNow = nowMs === now.getTime() ? now : new Date(nowMs);
  // Clamp eventAtMs to [0, nowMs] so backward host clock jumps, skewing remote
  // clocks, or mis-scaled microsecond timestamps cannot inflate a short
  // transient hint ("resets in 30s") past STATED_RESET_EXHAUSTED_MIN_WAIT_MS.
  const anchorMs = typeof eventAtMs === 'number' && Number.isFinite(eventAtMs) && eventAtMs >= 0
    ? Math.min(eventAtMs, nowMs)
    : nowMs;
  const earliest = statedResetCandidates(text, nowMs, anchorMs)
    .filter(reset => reset.retryAtMs > nowMs)
    .reduce<StatedReset | null>((min, reset) => (!min || reset.retryAtMs < min.retryAtMs ? reset : min), null);
  const parsed = parseMeridiemTime(text, effectiveNow)
    ?? (earliest && earliest.retryAtMs - nowMs >= STATED_RESET_EXHAUSTED_MIN_WAIT_MS ? earliest : null);
  const { retryAtMs, retryLabel } = parsed ?? hardRateLimitFallbackTime(effectiveNow);
  return {
    limited: true,
    kind: 'rate',
    retryAtMs,
    retryLabel,
    retryReady: nowMs >= retryAtMs,
  };
}

/**
 * Same as structuredRateLimitState, but keeps the quota/rate distinction.
 * Codex reports both 429s and account quota exhaustion ("You’ve hit your usage
 * limit … try again at 9:00 AM") through one structured `codex_rate_limited`
 * terminal. `kind` is the reader's structured verdict (from the raw error's
 * `codex_error_info` / message) and wins; `text` is only the redacted display
 * summary — it supplies the retry time, and the kind only when none was given.
 */
export function structuredCodexLimitState(
  text = '',
  kind?: CliUsageLimitKind,
  now = new Date(),
  eventAtMs?: number,
): CliUsageLimitState {
  const state = structuredRateLimitState(text, now, eventAtMs);
  const resolved = kind
    ?? (!hasRateLimitPattern(text) && hasUsageLimitPattern(text) ? 'usage' : 'rate');
  return { ...state, kind: resolved };
}

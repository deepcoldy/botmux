/**
 * Bounded, sanitized capture of a terminal pane's RECENT text for diagnostic
 * surfaces (observe/adopt helpers, stalled-session cards). Leaf module: it
 * imports nothing from worker/daemon, so the parsing/sanitizing contract is
 * unit-testable in isolation and reusable across backends.
 *
 * Safety model, in execution order:
 *   1. strip terminal/SSH-multiplexer control sequences (OSC, DCS/APC, CSI,
 *      bare ESC, C0/C1 control bytes) — every pattern is linear and only
 *      DELETES bytes, so stripping can never expand the text;
 *   2. mask secrets on the FULL captured text (PEM blocks including PGP-style
 *      `PRIVATE KEY BLOCK` markers and cut blocks, provider token shapes,
 *      credential assignments — quoted values whole — URL userinfo, every long
 *      enough value found in the supplied environment, and secrets a terminal
 *      hard-wrapped across a line break, both split env needles and masked-row
 *      continuations) — sanitizing BEFORE clipping means a secret can never
 *      survive merely because it sat above the line cutoff;
 *   3. only then split into lines, keep the recent `lines` window, and apply
 *      the per-line / total output budgets.
 *
 * Every mask substitutes a fixed placeholder that is no longer than most
 * matched secrets, and all output caps are hard, so a hostile or huge pane
 * cannot produce an unbounded response.
 */

import { maskFailureText, maskWrappedRowsForMarkers } from '../workflows/v3/draft-failure.js';

/** Default recent-window size when a caller omits/invalidates the count. */
export const OBSERVE_TAIL_DEFAULT_LINES = 200;
/** Hard ceiling for any requested line count. */
export const OBSERVE_TAIL_MAX_LINES = 1000;
/** Hard floor; counts below one are rejected rather than silently emptied. */
export const OBSERVE_TAIL_MIN_LINES = 1;
/** Per-line output cap; longer lines are truncated (never wrapped, never
 *  expanded with an ellipsis, so the cap is exact). */
export const OBSERVE_TAIL_MAX_LINE_CHARS = 2000;
/** Hard cap on the returned UTF-8 rows (including one separator per row). When exceeded,
 *  the OLDEST surviving lines are dropped first so recency is preserved. */
export const OBSERVE_TAIL_MAX_BYTES = 256 * 1024;
/** Native read deadline shared by the backend implementations. A hung
 *  multiplexer client is SIGKILL-killed at this bound instead of stalling the
 *  worker event loop. */
export const OBSERVE_TAIL_READ_TIMEOUT_MS = 2000;
/** Native read maxBuffer: the capture process itself can never emit more
 *  than this, so the sanitizer's input is always bounded upstream. */
export const OBSERVE_TAIL_MAX_BUFFER_BYTES = 1024 * 1024;

/** At most this many environment values become mask needles. */
const ENV_NEEDLE_MAX_COUNT = 512;
/** Generic (non-sensitive-named) env values shorter than this are not masked:
 *  keeps short structural values (paths, flags, ports) from blanking output. */
const ENV_NEEDLE_GENERIC_MIN_LEN = 16;
/** Values of sensitive-named variables only need to beat this bar. */
const ENV_NEEDLE_SENSITIVE_MIN_LEN = 4;
/** Needles longer than this are matched on this prefix only (still masks the
 *  bulk of a long secret while bounding regex work). */
const ENV_NEEDLE_MAX_LEN = 1024;
/** Hard-wrap matching: each side of the line break must be at least this long,
 *  so ordinary short output cannot trip a fragment match. */
const ENV_WRAP_FRAGMENT_MIN = 12;
/** Only needles up to this length participate in single-wrap matching: bounds
 *  the prefix table and the per-row suffix scans. */
const ENV_WRAP_NEEDLE_MAX = 256;
/** Cap on prefix-table entries per call: bounds memory and build work. */
const ENV_WRAP_PREFIX_CAP = 20_000;
/** Hard cap on collected redaction spans per sanitize call: duplicate needles
 *  × repeated matches must not be able to allocate hundreds of millions of
 *  span objects (worker blocking/OOM). When the cap is hit collection stops and
 *  the sanitizer fails closed by redacting the whole capture. */
const MAX_COLLECTED_SPANS = 100_000;

const REDACTED = '[REDACTED]';
const REDACTED_PEM = '[REDACTED-PEM]';

const SENSITIVE_NAME_RE = /token|secret|passw(?:or)?d|api[_-]?key|credential|auth|private/i;

/**
 * Structural, non-secret environment variables whose values routinely appear
 * in ordinary shell output. They are skipped as mask needles ONLY because
 * their names are not credential-shaped: a sensitive-looking name always
 * wins (see SENSITIVE_NAME_RE), e.g. `DB_PASSWORD_PATH` is still masked.
 */
const STRUCTURAL_ENV_NAMES = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PWD', 'OLDPWD', 'LANG', 'LC_ALL',
  'LC_CTYPE', 'TERM', 'TZ', 'HOSTNAME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME',
  'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'TMPDIR', 'EDITOR', 'PAGER', 'COLORTERM',
]);

/** Provider/credential token shapes, mirroring the proven backstop set in
 *  core/stuck-page-catalog.ts plus a few common provider prefixes. Every
 *  pattern is a fixed-shape linear regex. */
const TOKEN_SHAPES: readonly RegExp[] = [
  /\bBearer\s+\S+/gi,
  /\bgh[pousr]_[A-Za-z0-9_]{8,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{8,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
];

/** `NAME=value` / `NAME: value` assignments whose NAME is credential-shaped,
 *  including an optional leading `export `. Keeps the label, hides the value.
 *  A quoted value (double or single, escapes allowed) is consumed whole so a
 *  credential containing spaces cannot survive past its opening quote. */
const CREDENTIAL_ASSIGNMENT_RE =
  /(\b(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*(?:token|secret|passw(?:or)?d|api[_-]?key|credential|auth)[A-Za-z0-9_]*\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S+)/gi;

/** URL userinfo (`scheme://user:secret@host`). Keeps scheme/user, hides the
 *  password component. The leading `\b` is load-bearing for linearity: without
 *  it the scheme class `[A-Za-z][A-Za-z0-9+.-]*` can start at every letter of
 *  a long unbroken run, greedily consume to EOF and backtrack O(n) lengths at
 *  each start — an O(n^2) stall measured at ~14s on 200k `a`. A real URL is
 *  always preceded by a non-word boundary (space, quote, `(`, `>`, start). */
const URL_USERINFO_RE = /\b([A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/@:]+:)[^\s/@]+(?=@)/g;

/** A complete PEM private-key block. `BLOCK` covers PGP's `PRIVATE KEY BLOCK`
 *  marker, which the failure sanitizer also accepts. */
const PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;

export interface SanitizeObserveTailOptions {
  /**
   * Environment whose values are treated as secrets and masked wherever they
   * appear in the tail. The worker passes `process.env` merged with the
   * session's init env: a token handed to the CLI never comes back out of a
   * diagnostic, even when no credential-shape regex would recognise it.
   * Values below the length/entropy bars (see ENV_NEEDLE_* constants) are
   * ignored so structural variables cannot blank ordinary output.
   */
  env?: Record<string, string | undefined>;
}

/**
 * Parse a tail line count coming from either an IPC numeric field or a
 * decimal string (CLI/HTTP query parameter).
 *
 *   - safe positive integers (or decimal strings consisting only of digits)
 *     are accepted within the configured bounds;
 *   - floats, negatives, zero, NaN/Infinity, empty/non-decimal strings and
 *     any other type resolve to `undefined` so the caller can fall back to
 *     its own default instead of issuing a malformed native read.
 */
export function parseObserveTailLines(value: unknown): number | undefined {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < OBSERVE_TAIL_MIN_LINES || value > OBSERVE_TAIL_MAX_LINES) return undefined;
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < OBSERVE_TAIL_MIN_LINES || parsed > OBSERVE_TAIL_MAX_LINES) return undefined;
    return parsed;
  }
  return undefined;
}

/** Coerce an already-numeric count for internal callers: invalid input falls
 *  back to {@link OBSERVE_TAIL_DEFAULT_LINES} instead of failing the read. */
export function clampObserveTailLines(lines: number): number {
  if (!Number.isSafeInteger(lines) || lines < OBSERVE_TAIL_MIN_LINES) return OBSERVE_TAIL_DEFAULT_LINES;
  return Math.min(lines, OBSERVE_TAIL_MAX_LINES);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface RedactionSpan {
  start: number;
  end: number;
  /** Placeholder used when this span is the longest covering span. */
  marker: string;
}

/**
 * Apply masking spans computed from the SAME pre-mask text. Multiple rules
 * overlap (a short env value such as the scheme word `Bearer` sits inside a
 * longer `Bearer <token>` match; a long env secret can contain a token-shaped
 * sub-span). Sequential replacements let an earlier short replacement destroy
 * the context a longer rule needs and leak the longer secret. Overlapping
 * spans are merged into their covered region and the marker of the longest
 * span wins, so the longest secret span always covers the overlap. Spans are
 * applied right-to-left so earlier indices stay valid.
 */
function applyLongestWinsRedactions(text: string, spans: readonly RedactionSpan[]): string {
  if (spans.length === 0) return text;
  const sorted = [...spans].sort((a, b) => a.start - b.start
    || (b.end - b.start) - (a.end - a.start));
  const groups: Array<{ start: number; end: number; marker: string; maxLen: number }> = [];
  for (const span of sorted) {
    const len = span.end - span.start;
    const last = groups[groups.length - 1];
    if (last && span.start < last.end) {
      if (len > last.maxLen) {
        last.marker = span.marker;
        last.maxLen = len;
      }
      if (span.end > last.end) last.end = span.end;
    } else {
      groups.push({ start: span.start, end: span.end, marker: span.marker, maxLen: len });
    }
  }
  const parts: string[] = [];
  let cursor = 0;
  for (const group of groups) {
    parts.push(text.slice(cursor, group.start), group.marker);
    cursor = group.end;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

interface EnvNeedles {
  /** Values that fit the needle cap: matched literally. */
  exact: string[];
  /** Full values longer than the cap: matched literally as a whole; the
   *  prefix backstop for truncated captures is derived from these. */
  long: string[];
}

/**
 * Return the closed PEM span containing `pos`, if any. Closed PEM matches are
 * disjoint and emitted by `matchAll` in ascending start order, so the last
 * span whose `start <= pos` is the only candidate that can contain `pos`.
 * Interval containment (rather than a Set of block-start positions) is required
 * for a BEGIN marker nested inside an already-closed block: a start-only lookup
 * treats the nested BEGIN as a genuine unclosed block and spans to EOF,
 * deleting diagnostic text after the outer block.
 */
function findClosedPemContaining(pos: number, closed: readonly RedactionSpan[]): RedactionSpan | undefined {
  let lo = 0;
  let hi = closed.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (closed[mid]!.start <= pos) lo = mid + 1;
    else hi = mid;
  }
  const candidate = closed[lo - 1];
  return candidate !== undefined && pos < candidate.end ? candidate : undefined;
}

/** Build the bounded list of env-value mask needles. Pure and deterministic. */
function envNeedles(env: Record<string, string | undefined> | undefined): EnvNeedles {
  const needles: EnvNeedles = { exact: [], long: [] };
  if (!env) return needles;
  let count = 0;
  // Dedup only values that actually become needles (after eligibility
  // filters): an ineligible entry (e.g. a short generic value) must not occupy
  // the value and skip a later sensitive-named variable carrying the same
  // value (insertion-order dependent leak).
  const seenValues = new Set<string>();
  for (const [name, raw] of Object.entries(env)) {
    if (count >= ENV_NEEDLE_MAX_COUNT) break;
    if (typeof raw !== 'string') continue;
    // Normalize line endings exactly like the captured text in Step 1
    // (CRLF/CR -> LF), otherwise a CRLF env needle cannot match the
    // LF-normalized capture and leaks its second line.
    const value = raw.trim().replace(/\r\n?/g, '\n');
    const sensitive = SENSITIVE_NAME_RE.test(name);
    if (!sensitive && STRUCTURAL_ENV_NAMES.has(name)) continue;
    const minLen = sensitive ? ENV_NEEDLE_SENSITIVE_MIN_LEN : ENV_NEEDLE_GENERIC_MIN_LEN;
    if (value.length < minLen) continue;
    // Generic needles must contain a letter: pure numbers/flags/symbols are
    // too likely to be ordinary output.
    if (!sensitive && !/[A-Za-z]/.test(value)) continue;
    if (seenValues.has(value)) continue;
    seenValues.add(value);
    count += 1;
    if (value.length > ENV_NEEDLE_MAX_LEN) needles.long.push(value);
    else needles.exact.push(value);
  }
  // Longest first so a compound value never leaves its longer prefix exposed.
  needles.exact.sort((a, b) => b.length - a.length);
  needles.long.sort((a, b) => b.length - a.length);
  return needles;
}

/**
 * Prefix backstop for over-cap env values in captures that truncate the
 * secret: match the known first {@link ENV_NEEDLE_MAX_LEN} chars and extend
 * the span over characters that actually continue the SAME env value (the
 * real suffix, including `~`, `.` or other punctuation), stopping at the first
 * divergence so adjacent diagnostic text (e.g. `,permission_denied`) is
 * preserved. This replaces a generic `\S*`/character-class extension that
 * either leaked suffix chars outside its class or swallowed neighboring
 * diagnostics.
 *
 * Prefix occurrences are scanned at EVERY start (advance by one, not by the
 * prefix length): a capture can contain a shifted/extra run of the prefix's
 * repeated lead character — e.g. the known value starts with 1024 `a` while
 * the capture shows 1025 `a` followed by the real suffix — and the occurrence
 * offset by one is the one whose continuation aligns with the value. The
 * longest-wins merger unions the overlapping covers. `addSpan` returns false
 * once the global span budget is exhausted; the collector then stops scanning
 * immediately instead of burning CPU on matches that will never be applied.
 */
function collectPrefixBackstopSpans(
  text: string,
  longValues: readonly string[],
  addSpan: (span: RedactionSpan) => boolean,
): void {
  for (const value of longValues) {
    const prefix = value.slice(0, ENV_NEEDLE_MAX_LEN);
    if (prefix.length < ENV_NEEDLE_MAX_LEN) continue;
    let from = 0;
    while (from <= text.length - prefix.length) {
      const at = text.indexOf(prefix, from);
      if (at === -1) break;
      let end = at + prefix.length;
      while (end < text.length && end - at < value.length && text[end] === value[end - at]) {
        end += 1;
      }
      if (!addSpan({ start: at, end, marker: REDACTED })) return;
      from = at + 1;
    }
  }
}

/**
 * Collect redaction spans for env-needle secrets that the terminal hard-wrapped
 * across a line break: the literal needle can no longer match once a `\n` sits
 * inside it, and no credential-shape regex may recognize either fragment. For
 * every eligible needle, index its interior split points (prefix fragment →
 * suffix fragment, both at least {@link ENV_WRAP_FRAGMENT_MIN} chars), then
 * scan row boundaries: a row ending in a prefix fragment whose next row starts
 * with the matching suffix yields two spans in ORIGINAL text coordinates. The
 * spans join the unified longest-wins merge, so a short overlapping env needle
 * cannot destroy the reconstruction prefix first. The fragments reconstruct the
 * exact secret, so this can only cover the secret's own text. Bounded by
 * {@link ENV_WRAP_NEEDLE_MAX} / {@link ENV_WRAP_PREFIX_CAP}; a secret broken
 * across two or more wraps is outside this single-break model.
 */
function collectWrappedEnvSpans(
  text: string,
  exact: readonly string[],
  addSpan: (span: RedactionSpan) => boolean,
): void {
  const prefixes = new Map<string, string[]>();
  let entries = 0;
  for (const needle of exact) {
    if (needle.length < ENV_WRAP_FRAGMENT_MIN * 2 || needle.length > ENV_WRAP_NEEDLE_MAX) continue;
    for (let k = ENV_WRAP_FRAGMENT_MIN; k <= needle.length - ENV_WRAP_FRAGMENT_MIN; k += 1) {
      if (entries >= ENV_WRAP_PREFIX_CAP) break;
      const pre = needle.slice(0, k);
      const suffix = needle.slice(k);
      const list = prefixes.get(pre);
      if (list) list.push(suffix);
      else {
        prefixes.set(pre, [suffix]);
        entries += 1;
      }
    }
  }
  if (prefixes.size === 0) return;

  const rows = text.split('\n');
  const rowStarts: number[] = [];
  let offset = 0;
  for (const row of rows) {
    rowStarts.push(offset);
    offset += row.length + 1; // row + the '\n' separator
  }
  for (let i = 0; i < rows.length - 1; i += 1) {
    const row = rows[i]!;
    // Longest viable row suffix first: the shortest prefix would otherwise win
    // and leave part of the fragment unmasked.
    for (let k = Math.min(row.length, ENV_WRAP_NEEDLE_MAX); k >= ENV_WRAP_FRAGMENT_MIN; k -= 1) {
      const suffixes = prefixes.get(row.slice(row.length - k));
      if (!suffixes) continue;
      const next = rows[i + 1]!;
      const suffix = suffixes.find(candidate => next.startsWith(candidate));
      if (!suffix) continue;
      // First fragment = last k chars of row i; second = first suffix.length
      // chars of row i+1. Both are exact pieces of the wrapped secret.
      if (!addSpan({ start: rowStarts[i]! + row.length - k, end: rowStarts[i]! + row.length, marker: REDACTED })) return;
      if (!addSpan({ start: rowStarts[i + 1]!, end: rowStarts[i + 1]! + suffix.length, marker: REDACTED })) return;
      // Longest matching fragment handled; shorter prefixes cannot match again.
      break;
    }
  }
}

/**
 * Sanitize a raw terminal capture into a bounded array of recent plaintext
 * lines. Never throws: any internal failure degrades to an empty result
 * rather than crashing the diagnostic path.
 *
 * Returns at most `lines` lines (clamped to {@link OBSERVE_TAIL_MAX_LINES},
 * defaulting to {@link OBSERVE_TAIL_DEFAULT_LINES} when invalid), each no
 * longer than {@link OBSERVE_TAIL_MAX_LINE_CHARS}, with the joined result
 * within {@link OBSERVE_TAIL_MAX_BYTES}.
 */
export function sanitizeObserveTerminalTail(
  text: string,
  lines: number,
  opts?: SanitizeObserveTailOptions,
): string[] {
  try {
    if (typeof text !== 'string' || text.length === 0) return [];
    const count = clampObserveTailLines(Number.isFinite(lines) ? lines : NaN);

    // ── Step 1: strip control sequences/bytes (deletions only) ──────────────
    let clean = text
      // OSC (titles, OSC-8 hyperlinks, OSC-52 clipboard — the last one can
      // itself carry secrets, so the whole sequence is removed, not decoded).
      .replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x9c|\x1b\\)?/g, '')
      // DCS (tmux -CC control protocol), APC/SOS/PM blocks.
      .replace(/(?:\x1b[\x50\x58\x5e\x5f]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x9c|\x1b\\)?/g, '')
      // CSI/SGR and cursor sequences.
      .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '')
      // Remaining fixed-length ESC commands.
      .replace(/\x1b[ -/]*[@-~]/g, '')
      // Any lone ESC byte.
      .replace(/\x1b/g, '')
      // C0 controls except TAB and LF; DEL (0x7f) and the C1 range.
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '')
      // Normalize CRLF / lone CR to LF.
      .replace(/\r\n?/g, '\n');

    // ── Step 2: collect every masking span on the FULL pre-mask text ───────
    // Env literals (caller-supplied known secrets) and the fixed-shape
    // heuristics are matched against the same `clean` first; overlapping spans
    // are resolved longest-wins (applyLongestWinsRedactions) so rule order
    // cannot let a short replacement shadow a longer secret (e.g. a short env
    // value `Bearer` inside a longer `Bearer <token>` match, or a long env
    // secret containing a token-shaped sub-span).
    const needles = envNeedles(opts?.env);
    const spans: RedactionSpan[] = [];
    let spanCount = 0;
    let budgetExceeded = false;
    // Returns false once the hard span budget is exhausted. Every collector
    // must treat that as "stop scanning now": the fail-closed whole-capture
    // redaction is already decided, and continuing matchAll/indexOf scans on a
    // hostile input would keep the worker event loop blocked for seconds.
    const addSpan = (span: RedactionSpan): boolean => {
      if (spanCount >= MAX_COLLECTED_SPANS) {
        budgetExceeded = true;
        return false;
      }
      spans.push(span);
      spanCount += 1;
      return true;
    };
    const addRegexSpans = (re: RegExp, marker: string, secretGroup?: number): void => {
      if (budgetExceeded) return;
      re.lastIndex = 0;
      for (const match of clean.matchAll(re)) {
        if (budgetExceeded) break;
        const base = match.index ?? 0;
        if (secretGroup !== undefined && match[secretGroup] !== undefined) {
          // Rules that keep a label/prefix (`NAME=`, `scheme://user:`) only
          // redact the secret sub-range after that captured group.
          addSpan({ start: base + match[secretGroup]!.length, end: base + match[0].length, marker });
        } else {
          addSpan({ start: base, end: base + match[0].length, marker });
        }
      }
    };

    // PEM spans are collected on the same original text. Closed blocks define
    // complete PEM regions; a BEGIN marker nested inside a closed block is part
    // of that region and must not start a greedy-to-EOF unclosed span.
    const pemClosedSpans: RedactionSpan[] = [];
    PEM_BLOCK_RE.lastIndex = 0;
    for (const match of clean.matchAll(PEM_BLOCK_RE)) {
      if (budgetExceeded) break;
      const base = match.index ?? 0;
      const span: RedactionSpan = { start: base, end: base + match[0].length, marker: REDACTED_PEM };
      pemClosedSpans.push(span);
      addSpan(span);
    }
    // Scan every PEM begin marker; skip those contained in a closed span
    // (including the closed block's own BEGIN at its start and any nested
    // BEGIN). Cover from the first genuinely unclosed begin to EOF. This is
    // equivalent to the old sequential PEM_UNCLOSED pass after closed blocks
    // were masked, but in original coordinates so the span merger can
    // coordinate with env needles.
    let firstUnclosedPemStart = -1;
    if (!budgetExceeded) {
      const pemBeginRe = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
      pemBeginRe.lastIndex = 0;
      for (const match of clean.matchAll(pemBeginRe)) {
        const base = match.index ?? 0;
        if (findClosedPemContaining(base, pemClosedSpans) !== undefined) continue;
        if (firstUnclosedPemStart === -1) firstUnclosedPemStart = base;
      }
    }
    if (firstUnclosedPemStart !== -1) {
      addSpan({ start: firstUnclosedPemStart, end: clean.length, marker: REDACTED_PEM });
    }

    if (!budgetExceeded) {
      for (const shape of TOKEN_SHAPES) addRegexSpans(shape, REDACTED);
      addRegexSpans(CREDENTIAL_ASSIGNMENT_RE, REDACTED, 1);
      addRegexSpans(URL_USERINFO_RE, REDACTED, 1);
      for (const needle of needles.exact) {
        if (budgetExceeded) break;
        addRegexSpans(new RegExp(escapeRegExp(needle), 'g'), REDACTED);
      }
      for (const needle of needles.long) {
        if (budgetExceeded) break;
        addRegexSpans(new RegExp(escapeRegExp(needle), 'g'), REDACTED);
      }
      // Prefix backstop for truncated over-cap values, extended along the real
      // env value suffix rather than a generic character class.
      collectPrefixBackstopSpans(clean, needles.long, addSpan);
    }
    if (!budgetExceeded) {
      // Cross-line hard wraps of short env secrets derive fragment spans from
      // the original text here, so the longest-wins merge beats a short
      // overlapping env needle that would otherwise destroy the reconstruction.
      collectWrappedEnvSpans(clean, needles.exact, addSpan);
    }

    if (budgetExceeded) {
      // Span budget exhausted: some matches were not collected. Fail closed by
      // redacting the whole capture rather than returning unmasked secret spans.
      clean = REDACTED;
    } else {
      clean = applyLongestWinsRedactions(clean, spans);
    }

    // Reuse failure-diagnostic masking for wrapped values, quoted credentials,
    // and signed URL query strings. It chains wrapped rows only for its own
    // ‹hidden› marker, so re-run the same heuristics for this module's generic
    // placeholder: a token/env secret masked on one row must not re-appear as
    // a token-shaped continuation on the next. Normalize remaining tabs after.
    //
    // `[REDACTED-PEM]` is deliberately NOT fed to the row-continuation chainer:
    // every PEM marker here comes from a span that already covers the whole
    // region in original coordinates — a closed block through its END row, or a
    // genuinely unclosed BEGIN through EOF. The row after a standalone PEM
    // marker is therefore block-external diagnostic text; chaining would
    // over-redact it (e.g. `visible-after` matching the token-tail shape).
    clean = maskFailureText(clean);
    clean = maskWrappedRowsForMarkers(clean, [REDACTED]).replace(/\t/g, ' ');

    // ── Step 3: split, clip to the recent window, enforce output budgets ────
    const rows = clean.split('\n').map(row => row.trimEnd());
    while (rows.length > 0 && rows[rows.length - 1] === '') rows.pop();
    const windowed = rows.slice(-count).map(row => (
      row.length > OBSERVE_TAIL_MAX_LINE_CHARS ? row.slice(0, OBSERVE_TAIL_MAX_LINE_CHARS).replace(/[\uD800-\uDBFF]$/, '') : row
    ));

    // Drop oldest rows until the joined text fits the total budget. A single
    // over-long row can never fit (it is already capped at MAX_LINE_CHARS,
    // which is below MAX_OUTPUT_CHARS), so at least the newest row survives.
    let total = 0;
    let keepFrom = 0;
    for (let i = windowed.length - 1; i >= 0; i -= 1) {
      const addition = Buffer.byteLength(windowed[i]!) + 1;
      if (total + addition > OBSERVE_TAIL_MAX_BYTES) {
        keepFrom = i + 1;
        break;
      }
      total += addition;
    }
    return windowed.slice(keepFrom);
  } catch {
    // A diagnostic helper must never take down the worker with it.
    return [];
  }
}

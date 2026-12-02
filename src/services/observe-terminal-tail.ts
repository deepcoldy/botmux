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
 *  password component. */
const URL_USERINFO_RE = /([A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/@:]+:)[^\s/@]+(?=@)/g;

/** A complete PEM private-key block. `BLOCK` covers PGP's `PRIVATE KEY BLOCK`
 *  marker, which the failure sanitizer also accepts. */
const PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
/** An unterminated PEM header (capture cut mid-block): hide to end of text. */
const PEM_UNCLOSED_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*$/g;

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
  let out = text;
  for (let i = groups.length - 1; i >= 0; i -= 1) {
    const group = groups[i]!;
    out = out.slice(0, group.start) + group.marker + out.slice(group.end);
  }
  return out;
}

interface EnvNeedles {
  /** Values that fit the needle cap: matched literally. */
  exact: string[];
  /** Full values longer than the cap: matched literally as a whole so internal
   *  spaces/newlines are covered (the prefix-only regex stopped at the first
   *  whitespace and leaked the remainder of a long secret). */
  long: string[];
  /** Prefixes of values longer than the cap: a backstop for captures that cut
   *  the secret mid-value; the regex extends over the rest of the token. */
  prefix: string[];
}

/** Build the bounded list of env-value mask needles. Pure and deterministic. */
function envNeedles(env: Record<string, string | undefined> | undefined): EnvNeedles {
  const needles: EnvNeedles = { exact: [], long: [], prefix: [] };
  if (!env) return needles;
  let count = 0;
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
    count += 1;
    if (value.length > ENV_NEEDLE_MAX_LEN) {
      needles.long.push(value);
      needles.prefix.push(value.slice(0, ENV_NEEDLE_MAX_LEN));
    } else {
      needles.exact.push(value);
    }
  }
  // Longest first so a compound value never leaves its longer prefix exposed.
  needles.exact.sort((a, b) => b.length - a.length);
  needles.long.sort((a, b) => b.length - a.length);
  needles.prefix.sort((a, b) => b.length - a.length);
  return needles;
}

/**
 * Mask env-needle secrets that the terminal hard-wrapped across a line break:
 * the literal needle can no longer match once a `\n` sits inside it, and no
 * credential-shape regex may recognize either fragment. For every eligible
 * needle, index its interior split points (prefix fragment → suffix fragment,
 * both at least {@link ENV_WRAP_FRAGMENT_MIN} chars), then scan row boundaries:
 * a row ending in a prefix fragment whose next row starts with the matching
 * suffix has both fragments masked. The fragments reconstruct the exact secret,
 * so this can only over-mask the secret's own text — never ordinary output.
 * Bounded by {@link ENV_WRAP_NEEDLE_MAX} / {@link ENV_WRAP_PREFIX_CAP}; a
 * secret broken across two or more wraps is outside this single-break model.
 */
function maskWrappedEnvNeedles(text: string, exact: readonly string[]): string {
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
  if (prefixes.size === 0) return text;

  const rows = text.split('\n');
  for (let i = 0; i < rows.length - 1; i += 1) {
    const row = rows[i]!;
    // Longest viable row suffix first: the shortest prefix would otherwise win
    // and leave part of the fragment unmasked.
    for (let k = Math.min(row.length, ENV_WRAP_NEEDLE_MAX); k >= ENV_WRAP_FRAGMENT_MIN; k -= 1) {
      const suffixes = prefixes.get(row.slice(row.length - k));
      if (!suffixes) continue;
      const next = rows[i + 1]!;
      const suffix = suffixes.find((candidate) => next.startsWith(candidate));
      if (!suffix) continue;
      rows[i] = `${row.slice(0, row.length - k)}${REDACTED}`;
      rows[i + 1] = `${REDACTED}${next.slice(suffix.length)}`;
      // Longest matching fragment handled; the rewritten row ends in the
      // placeholder, so shorter prefixes cannot match it again.
      break;
    }
  }
  return rows.join('\n');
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
    // PEM blocks keep their intentional sequential pair: the closed-block
    // regex runs first so the greedy unterminated-block regex (`...[\s\S]*$`,
    // which spans to EOF) only covers genuinely cut blocks after the complete
    // blocks' markers are gone. This must not be collected as a span on the
    // original text, or its whole-tail match would win longest-span merging.
    clean = clean
      .replace(PEM_BLOCK_RE, REDACTED_PEM)
      .replace(PEM_UNCLOSED_RE, REDACTED_PEM);

    const needles = envNeedles(opts?.env);
    const spans: RedactionSpan[] = [];
    const addRegexSpans = (re: RegExp, marker: string, secretGroup?: number): void => {
      re.lastIndex = 0;
      for (const match of clean.matchAll(re)) {
        const base = match.index ?? 0;
        if (secretGroup !== undefined && match[secretGroup] !== undefined) {
          // Rules that keep a label/prefix (`NAME=`, `scheme://user:`) only
          // redact the secret sub-range after that captured group.
          spans.push({ start: base + match[secretGroup]!.length, end: base + match[0].length, marker });
        } else {
          spans.push({ start: base, end: base + match[0].length, marker });
        }
      }
    };
    for (const shape of TOKEN_SHAPES) addRegexSpans(shape, REDACTED);
    addRegexSpans(CREDENTIAL_ASSIGNMENT_RE, REDACTED, 1);
    addRegexSpans(URL_USERINFO_RE, REDACTED, 1);
    for (const needle of needles.exact) {
      addRegexSpans(new RegExp(escapeRegExp(needle), 'g'), REDACTED);
    }
    for (const needle of needles.long) {
      addRegexSpans(new RegExp(escapeRegExp(needle), 'g'), REDACTED);
    }
    for (const prefix of needles.prefix) {
      addRegexSpans(new RegExp(`${escapeRegExp(prefix)}\\S*`, 'g'), REDACTED);
    }
    clean = applyLongestWinsRedactions(clean, spans);

    // A hard line break inside an env secret defeats literal needle matching;
    // reconstruct it from split-point fragments before any clipping.
    clean = maskWrappedEnvNeedles(clean, needles.exact);

    // Reuse failure-diagnostic masking for wrapped values, quoted credentials,
    // and signed URL query strings. It chains wrapped rows only for its own
    // ‹hidden› marker, so re-run the same heuristics for this module's
    // placeholders: a token/env secret masked on one row must not re-appear as
    // a token-shaped continuation on the next. Normalize remaining tabs after.
    clean = maskFailureText(clean);
    clean = maskWrappedRowsForMarkers(clean, [REDACTED_PEM, REDACTED]).replace(/\t/g, ' ');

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

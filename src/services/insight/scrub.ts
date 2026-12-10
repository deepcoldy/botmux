/** Shared secret scrubbing for insight previews (command / output / prompt /
 *  conversation owner-only relaxed path).
 *
 *  ReDoS note: the earlier per-file copies used an UNBOUNDED prefix/suffix around
 *  the keyword — `[A-Za-z0-9_-]*(?:token|secret|key|…)[A-Za-z0-9_-]*` — which
 *  backtracked quadratically on keyword-dense input lacking a `=`/`:` separator
 *  (measured ~2.4s on 80KB). Because insight parse runs synchronously inside the
 *  daemon IPC handler, that stalled the single event loop (all Lark dispatch + PTY
 *  IO). Here the quantifiers around the keyword are BOUNDED ({0,48}) so per-start
 *  cost is constant → the scan is linear in input length, and callers additionally
 *  cap the bytes scrubbed via safeScrubAndTruncate. */

const KEY = '(?:token|secret|key|password|passwd|pwd)';

const SECRET_WORD_SEGMENTS = new Set([
  'token', 'tokens', 'secret', 'secrets', 'key', 'keys',
  'password', 'passwords', 'passwd', 'pwd',
]);
/** Trailing credential-family suffixes for the non-`key` families. The `key`
 *  family is handled structurally by the trailing-`key(s)` rule in
 *  isSecretIdentifier, which fails closed for unknown concatenations
 *  (`mykey`, `dbkey`, `sshkey`, `hmackey`, `sharedkey`, `serverkey`, `passkey`…). */
const SECRET_COMPOUND_SUFFIX = /(?:token|tokens|secret|secrets|password|passwords|passwd|pwd)$/;
/** Ordinary English/UI words that happen to end in `-key` but do not name a
 *  credential field. The trailing-`key` rule defaults to secret; this is the
 *  finite exemption list for the ordinary words the word-boundary fix exists
 *  to keep clean (the documented `monkey=banana` case, common nouns, and the
 *  keyboard-shortcut term `hotkey`). Any unlisted `*key` concatenation stays
 *  blocked at the sensitive-content gate. */
const ORDINARY_KEY_WORDS = new Set([
  'monkey', 'monkeys',
  'donkey', 'donkeys',
  'turkey', 'turkeys',
  'hockey', 'hockeys',
  'jockey', 'jockeys',
  'whiskey', 'whiskeys',
  'mickey', 'mickeys',
  'hotkey', 'hotkeys',
  'flakey',
]);
const TRAILING_KEY_SUFFIX = /keys?$/;

/** Whether an identifier or CLI flag denotes a secret/credential field rather
 *  than an unrelated word containing "key"/"token" as a substring (e.g.
 *  `--keyword`, `keypoint`, `keyframe`, `keyboard`, `tokenizer`, `monkey`).
 *  Unknown lowercase concatenations ending in `key` are treated as secret
 *  (fail closed) so the sensitive-target gate cannot be bypassed by an
 *  unlisted credential compound (R2 P2-1). */
export function isSecretIdentifier(raw: string): boolean {
  const stripped = raw.replace(/^-+/, '');
  if (!stripped) return false;
  // Feature Gating keys name switches rather than credentials.
  if (/^(?:feature[-_]key|featureKey)$/.test(stripped)) return false;
  const normalized = stripped
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([A-Za-z])([0-9])/g, '$1_$2')
    .replace(/([0-9])([A-Za-z])/g, '$1_$2');
  for (const part of normalized.split(/[-_]+/)) {
    const lower = part.toLowerCase();
    if (!lower) continue;
    if (SECRET_WORD_SEGMENTS.has(lower)) return true;
    if (SECRET_COMPOUND_SUFFIX.test(lower)) return true;
    if (TRAILING_KEY_SUFFIX.test(lower) && !ORDINARY_KEY_WORDS.has(lower)) return true;
  }
  return false;
}

/** Whole-token secret shapes that can be redacted wholesale (no key=value). */
const DIRECT_SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{6,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, // GitHub PAT / OAuth / refresh / server tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\b/g, // JWT (header.payload.sig)
];

/** Candidate prefixes match ONLY the identifier plus its separator and the
 *  surrounding whitespace — never the value. The scan is one forward pass:
 *  a non-secret candidate is skipped at its prefix end so the value slot is
 *  still scanned for nested secrets (`keyword: api_key=real`); a secret
 *  candidate consumes its whole value run exactly once. Matching a greedy
 *  value inside the candidate and then rewinding lastIndex to the identifier
 *  end (the R1 implementation) made whitespace-free chains such as
 *  `'keyword:'.repeat(n)` O(n²) — ~3s at 256KiB in the daemon's synchronous
 *  path (R2 P2-2). The identifier core stays bounded ({0,48}) so per-start
 *  cost is constant and the whole scan is linear. */
const IDENT_CORE = `[A-Za-z0-9_-]{0,48}${KEY}[A-Za-z0-9_-]{0,48}`;
const ASSIGN_CANDIDATE_PATTERN = new RegExp(`\\b(${IDENT_CORE})\\s*([=:])\\s*`, 'gi');
const FLAG_CANDIDATE_PATTERN = new RegExp(`(--?${IDENT_CORE})(\\s+)`, 'gi');
const EXPLICIT_ENV_PATTERN = /\b(BOTMUX_[A-Z0-9_]{0,64}|LARK_APP_SECRET|OPENAI_API_KEY|ANTHROPIC_API_KEY)\s*(=|:)\s*([^\s&]+)/g;
// Accept conventional doc labels, since opaque credentials can contain the
// same characters as a placeholder and may also appear in angle brackets.
const PLACEHOLDER_LABELS = new Set([
  'key', 'id', 'uid', 'value', 'user_id', 'app_id',
  'feature_key', 'fg_name', 'fg名称',
  'token', 'your_token', 'secret', 'password', 'api_key',
  'app_secret', 'access_key', 'secret_key', 'ssh_key',
]);
const URL_QUERY_PATTERN = /(https?:\/\/[^\s?]+)\?([^\s]+)/gi;

function isPlaceholderValue(value: string): boolean {
  return value.startsWith('<') && value.endsWith('>')
    && PLACEHOLDER_LABELS.has(value.slice(1, -1).toLowerCase());
}

/** Scan key=value / --flag value candidates linearly. `valueIsDelimiter`
 *  defines the value run boundary (assign: whitespace or `&`; flag: any
 *  whitespace). Redaction output keeps the identifier and (for assignments)
 *  the separator, matching the historical replacement shape. */
function redactKeyCandidates(
  text: string,
  candidate: RegExp,
  valueIsDelimiter: (ch: string) => boolean,
  format: (ident: string, separator: string) => string,
): string {
  const re = new RegExp(candidate.source, candidate.flags);
  let out = '';
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const ident = match[1]!;
    const prefixEnd = re.lastIndex; // right after identifier + separator + ws
    if (!isSecretIdentifier(ident)) {
      // re.lastIndex already sits at the value start; the next exec scans the
      // value slot for nested candidates without re-consuming a greedy value.
      continue;
    }
    // Consume the complete value run once. It stays unbounded to the
    // delimiter: bounding it would redact only the first N chars and leak
    // the tail (regression covered by the long-value test).
    let valueEnd = prefixEnd;
    while (valueEnd < text.length && !valueIsDelimiter(text[valueEnd]!)) valueEnd++;
    if (valueEnd === prefixEnd) continue; // separator at end / no value
    re.lastIndex = valueEnd;
    if (text[prefixEnd] === '<' && isPlaceholderValue(text.slice(prefixEnd, valueEnd))) continue;
    out += text.slice(last, match.index) + format(ident, match[2] ?? '');
    last = valueEnd;
  }
  return last === 0 ? text : out + text.slice(last);
}

/** Scrub known secret shapes. Linear in input length (bounded quantifiers and
 *  a single forward candidate scan). Callers should bound input length first
 *  (see safeScrubAndTruncate). */
export function scrubSecrets(text: string): string {
  let out = text;
  for (const re of DIRECT_SECRET_PATTERNS) out = out.replace(re, '<redacted>');
  out = redactKeyCandidates(out, ASSIGN_CANDIDATE_PATTERN, ch => /[\s&]/.test(ch), (ident, sep) => `${ident}${sep}<redacted>`);
  out = out.replace(EXPLICIT_ENV_PATTERN, (match, ident: string, sep: string, value: string) =>
    isPlaceholderValue(value) ? match : `${ident}${sep}<redacted>`);
  out = redactKeyCandidates(out, FLAG_CANDIDATE_PATTERN, ch => /\s/.test(ch), ident => `${ident} <redacted>`);
  out = out.replace(URL_QUERY_PATTERN, (_m, a: string) => `${a}?<redacted>`);
  return out;
}

/** Extra bytes scrubbed beyond `max` so a secret straddling the display cut is
 *  still redacted before the tail is dropped. */
const SCRUB_OVERSCAN = 256;
/** Absolute backstop on bytes ever scanned, independent of `max` (some callers
 *  pass an effectively unbounded `max` for the full-prompt modal). */
const MAX_SCRUB_INPUT = 256 * 1024;

/** Bound the bytes scrubbed AND displayed to `max` (+overscan), with an absolute
 *  backstop. The discarded tail is never shown, so leaving it unscrubbed is safe;
 *  this keeps redaction work O(displayed length) regardless of raw size. */
export function safeScrubAndTruncate(raw: string, max: number): { text: string; truncated: boolean } {
  const cap = Math.min(Math.max(max, 0) + SCRUB_OVERSCAN, MAX_SCRUB_INPUT);
  const capped = raw.length > cap ? raw.slice(0, cap) : raw;
  const scrubbed = scrubSecrets(capped);
  const truncated = scrubbed.length > max || capped.length < raw.length;
  return {
    text: truncated ? `${scrubbed.slice(0, Math.max(0, max - 1))}…` : scrubbed,
    truncated,
  };
}

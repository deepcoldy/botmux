import { isSecretIdentifier } from './insight/scrub.js';

const redacted = '<redacted>';
// The shared classifier already covers camelCase/snake/kebab compounds
// (accessToken, privateKey, aws_secret_access_key, …) and keeps ordinary
// key-prefix words (keyword/keypoint/keyboard) non-secret. The trace-specific
// regex adds the URL/query and BOTMUX_/sig/credential families it owns.
const sensitiveKey = /^(?:api[-_]?key|auth(?:orization)?|cookie|set[-_]?cookie|session[-_]?id|sid|key|pass(?:word|wd)|pwd|(?:access[-_]|refresh[-_]|session[-_]|view[-_]?)?token|secret|sig(?:nature)?|credential|botmux_[\w-]{1,128}|[\w-]{1,128}[-_](?:api[-_]?key|token|secret|password|passwd|pwd|signature|credential))$/i;

// Recognize bounded prefixes. Scan values forward to their delimiters so a
// long credential is removed whole without backtracking or exposing a suffix.
// Bearer/Basic credentials may follow on the next line (LF/CRLF), matching the
// pre-#4805 scrubTraceText \s+ semantics.
const direct = /\b(?:sk-[\w-]{6}|xox[baprs]-[\w-]{10}|(?:AKIA|ASIA)[A-Z0-9]{16}|gh[pousr]_[\da-zA-Z]{20}|github_pat_[\w]{20}|[ut]-[\w-]{12}|eyJ[\w-]{8}|(?:Bearer|Basic)\s+)/;
// The trailing `\\?["']?` also consumes the escaped quote in double-serialized
// JSON (`\"key\":\"value\"`) so the separator lookahead still lines up.
const assignment = /(?<![\w-])(?:--?([\w-]{1,128})\\?["']?(?=[\s=:])|["']?([a-zA-Z][\w-]{0,127})\\?["']?(?=\s{0,64}[=:]))/;
const tokenChar = /[\w-]/;
const authChar = /[^\s<>"'`&,;\])}]/;
const urlChar = /[^\s<>"'`]/;
const urlPrefix = /https?:\/\//;
const authPrefix = /^(?:bearer|basic)\s/i;
// Authority delimiters for the arbitrary-scheme userinfo pass. Apostrophe is a
// legal RFC 3986 userinfo sub-delim and may appear in a password (pa'ss), so it
// is intentionally NOT a terminator. Whitespace/markup chars and / ? # end it.
const uriAuthorityEnd = /[\s<>"`/?#]/;
// The trailing label is optional so PGP armor (`PGP PRIVATE KEY BLOCK`) is
// covered too. Case-insensitive: PEM headers are uppercase by convention, but a
// lowercased copy in a trace is still key material. All label quantifiers are
// bounded so a long marker cannot backtrack.
// Linear keyword discovery for PEM markers (literal alternation, no quantifier
// backtracking on dash runs). Lead dash/glue is resolved from a precomputed
// dash-run index so arbitrary glue (`-----XEND`, `-----!BEGIN`, long letters)
// is recognized without a capped backward scan. The cursor jumps past each
// parsed header, so overlapping `---BEGIN` runs are consumed once.
const pemKeywordPattern = /(BEGIN|END)/gi;
// Cookie/Set-Cookie whole-value header. Accept ':' (HTTP header) or '='
// (assignment/query form) and an optional backslash before the closing quote
// so double-serialized JSON (`\"Cookie\":\"...\"`) is still caught. The value
// runs to end of line plus folded continuation lines, including ';'-separated
// cookie pairs/attributes.
const cookieHeaderPattern = /(^|[^\w-])(cookie|set-cookie)(\\?["']?)(\s*[:=]\s*)([^\r\n]*(?:\r?\n[ \t][^\r\n]*)*)/gim;

// Trace-owned credential families that the shared isSecretIdentifier does not
// cover (it knows token/secret/key/password/passwd/pwd). Match them on
// camelCase/digit-normalized segments so userCredential / requestSignature /
// proxyAuthorization and snake/kebab variants all classify, while exact segment
// matching keeps ordinary words such as "authorizationish" non-secret.
const traceSecretSegments = new Set([
  'auth', 'authorization', 'credential', 'credentials', 'sig', 'signature', 'signatures',
  // Cookie/session families: bare `cookie`/`sid` are also in sensitiveKey, but
  // compounds such as requestCookie / cookieHeader / requestSid normalize to
  // these segments and must classify too. `session` alone is deliberately NOT
  // here (sessionName/sessionCount are not credentials); the session-id family
  // is matched as an adjacent session+id pair below.
  'cookie', 'cookies', 'sid', 'sids',
]);

/** Normalize an identifier to lower-case `[-_]` segments, splitting
 *  camelCase / acronyms / digit boundaries. A trailing lower-case plural `s`
 *  after an upper-case acronym (`SIDs`, `IDsList`) is split off first so the
 *  acronym itself stays intact instead of being re-split into `si`/`ds`. */
function normalizeKeyParts(key: string): string[] {
  return key
    .replace(/^-+/, '')
    .replace(/([A-Z]{2,})s(?=[A-Z]|$)/g, '$1_s')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([A-Za-z])([0-9])/g, '$1_$2')
    .replace(/([0-9])([A-Za-z])/g, '$1_$2')
    // Dotted flattened paths (`request.sid`, `session.id`) are common in
    // structured artifacts; `.` is a segment separator like `-_`/whitespace.
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .map(part => part.toLowerCase());
}

/** Cookie-carrier keys whose unquoted value may contain ';'-separated pairs. */
function isCookieFamilyKey(key: string): boolean {
  if (normalizeKeyParts(key).some(part => part === 'cookie' || part === 'cookies')) return true;
  // Compact one-token forms without separators/case (`setcookie`,
  // `requestcookie`): "cookie" is an unambiguous suffix morpheme.
  return /cookies?$/.test(key.toLowerCase().replace(/[-_\s]+/g, ''));
}

/** Compact (no case/separator boundary) session-id carriers we deliberately
 *  support. An arbitrary `*sid` suffix is not a reliable boundary model: it
 *  glues the final `s` of ordinary stems onto `id` (`hasid` = has+id,
 *  `thisid`, `statusid`, `possessionid`) and over-redacts. Only the bare
 *  `sessionid(s)` form (empty prefix) and the explicitly supported `request`
 *  carrier (`requestsid`, `requestsessionid`) are trusted. CamelCase /
 *  snake_case carriers are already split into segments and matched above. */
const compactSessionIdPrefixes = new Set(['', 'request']);

function compactPartIsSessionId(part: string): boolean {
  let m = part.match(/^(.*?)sessionids?$/);
  if (m) return compactSessionIdPrefixes.has(m[1]!);
  m = part.match(/^(.*?)sids?$/);
  return m ? compactSessionIdPrefixes.has(m[1]!) : false;
}

/** Session/SID keys whose value may be a comma-separated list of IDs.
 *  Matching is segment-based so a word merely containing "session"
 *  (`obsessionId`, `nonsessionIds`) is not treated as a session id. */
function isIdListKey(key: string, parts: string[] = normalizeKeyParts(key)): boolean {
  if (parts.includes('sid') || parts.includes('sids')) return true;
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] !== 'session') continue;
    // The id segment may be `id`/`ids`, or `id` followed by a split plural `s`.
    const next = parts[i + 1];
    if (next === 'id' || next === 'ids') return true;
    if (next === 'id' && parts[i + 2] === 's') return true;
  }
  // Compact one-token suffixes (`requestsid`, `requestsessionid`,
  // `sessionids`) are evaluated per normalized segment so a prefix separated by
  // `-`/`_` still reaches the compact carrier segment.
  return parts.some(compactPartIsSessionId);
}

/** Whether an unquoted value may itself contain separator-delimited items
 *  (';'-pairs for cookies, comma lists for IDs), so the whole run is redacted. */
function valueSpansList(key: string): boolean {
  return isCookieFamilyKey(key) || isIdListKey(key);
}

function hasTraceSecretSegment(key: string): boolean {
  const parts = normalizeKeyParts(key);
  if (parts.some(part => traceSecretSegments.has(part))) return true;
  // requestSessionId / session_id / sessionIds: the adjacent session+id(s) pair.
  if (isIdListKey(key, parts)) return true;
  // Compact cookie forms (`requestcookie`, `setcookies`, `--setcookie` group
  // captures the bare name) must be classified, not only used for value bounds.
  if (isCookieFamilyKey(key)) return true;
  return false;
}

export function isTraceSecretKey(key: string): boolean {
  return key.length <= 128
    && (sensitiveKey.test(key) || isSecretIdentifier(key) || hasTraceSecretSegment(key));
}

function scan(text: string, start: number, predicate: RegExp): number {
  let end = start;
  while (end < text.length && predicate.test(text[end]!)) end++;
  return end;
}

function urlEnd(text: string, start: number): number {
  let end = scan(text, start, urlChar);
  while (text.startsWith(redacted, end)) end = scan(text, end + redacted.length, urlChar);
  return end;
}

function directEnd(text: string, head: string, start: number): number {
  if (authPrefix.test(head)) return scan(text, scan(text, start, /\s/), authChar);
  const end = scan(text, start, tokenChar);
  if (!/^eyJ/i.test(head)) return end;
  if (text[end] !== '.') return -1;
  const payload = scan(text, end + 1, tokenChar);
  if (payload < end + 7 || text[payload] !== '.') return -1;
  const signature = scan(text, payload + 1, tokenChar);
  return signature >= payload + 5 ? signature : -1;
}

function assignmentEnd(text: string, start: number): number {
  const quote = text[start];
  if (quote === '"' || quote === "'") {
    let end = start + 1;
    while (end < text.length && text[end] !== quote) end += text[end] === '\\' && end + 1 < text.length ? 2 : 1;
    return end;
  }
  const prefix = text.slice(start, start + 8);
  const auth = authPrefix.exec(prefix);
  if (auth) return directEnd(text, auth[0], start + auth[0].length);
  if (/^https?:\/\//i.test(prefix)) return urlEnd(text, start);
  return scan(text, start, /[^\s&,"'`\])}<>;]/);
}

/** End of an escaped-quoted value in (possibly multi-layer) serialized JSON.
 *  `start` is just after the opening `\quote`. The closing delimiter is a
 *  quote preceded by the same number of consecutive backslashes as the opener;
 *  an inner content quote sits one escaping layer deeper (more backslashes),
 *  e.g. double-stringified `SECRET"X` renders the inner quote as `\\\"`.
 *  Returns the start of the closing backslash run (caller keeps the delimiter).
 *  Linear. */
function escapedQuotedValueEnd(text: string, start: number, quote: string, openRun: number): number {
  let i = start;
  while (i < text.length) {
    if (text[i] === quote) {
      let runStart = i;
      while (runStart > 0 && text[runStart - 1] === '\\') runStart--;
      const run = i - runStart;
      if (run === openRun) return runStart; // matching-layer closing delimiter
      i++; // deeper escaped inner quote: keep scanning the value
      continue;
    }
    // A literal CR/LF does NOT end a serialized value: malformed/multi-line
    // JSON can embed a raw newline inside `\"...\"`. Keep scanning to the
    // matching-layer delimiter (the ordinary quoted path does the same); an
    // unclosed value runs to EOF, which is fail-closed.
    i++;
  }
  return text.length; // unclosed -> consume to EOF (fail closed)
}

/** Unquoted list value (cookie ';'-pairs or comma-separated IDs): the run may
 *  contain separators and spaces, so it extends to end of line plus folded
 *  continuation lines. Linear. */
function listValueEnd(text: string, start: number): number {
  let nl = text.indexOf('\n', start);
  if (nl === -1) return text.length;
  // Include obs-fold continuation lines: the line after an LF (or CRLF) that
  // begins with a space/tab. nl always points at the '\n'.
  for (;;) {
    const after = nl + 1;
    if (after < text.length && (text[after] === ' ' || text[after] === '\t')) {
      const nextNl = text.indexOf('\n', after);
      if (nextNl === -1) return text.length;
      nl = nextNl;
    } else {
      return nl;
    }
  }
}

function scrub(text: string, includeUrls: boolean): string {
  const matches = new RegExp((includeUrls ? urlPrefix.source + '|' : '') + direct.source + '|' + assignment.source, 'gi');
  const parts: string[] = [];
  let used = 0;
  for (let match; (match = matches.exec(text));) {
    const head = match[0];
    let start = match.index;
    let end: number;
    let substitute = redacted;
    if (includeUrls && /^https?:\/\//i.test(head)) {
      end = urlEnd(text, matches.lastIndex);
      substitute = scrubUrl(text.slice(start, end), head.length);
    } else if (match[1] || match[2]) {
      const keyName = match[1] ?? match[2]!;
      if (!isTraceSecretKey(keyName)) continue;
      // Whitespace around the separator may span LF/CRLF (folded headers, pretty
      // JSON); use \s so a value on the next line is still redacted.
      start = scan(text, matches.lastIndex, /\s/);
      if (text[start] === '=' || text[start] === ':') start = scan(text, start + 1, /\s/);
      else if (start === matches.lastIndex || !match[1]) continue;
      // Serialized JSON escapes the value quotes as one or more backslashes +
      // quote (\" for one layer, \\\" for two). Record the opener run length so
      // the matching-layer closer is distinguished from deeper inner quotes.
      let escapedQuote: string | null = null;
      let openRun = 0;
      if (text[start] === '\\') {
        let runEnd = start;
        while (runEnd < text.length && text[runEnd] === '\\') runEnd++;
        if (text[runEnd] === '"' || text[runEnd] === "'") {
          escapedQuote = text[runEnd]!;
          openRun = runEnd - start;
          start = runEnd + 1; // inner content starts after the opening quote
        }
      }
      const quoted = escapedQuote !== null || text[start] === '"' || text[start] === "'";
      // Cookie values carry ';'-pairs and ID lists carry commas; span the whole
      // run so a later item cannot survive. Quoted values end at their quote.
      if (escapedQuote) {
        end = escapedQuotedValueEnd(text, start, escapedQuote, openRun);
      } else if (!quoted && valueSpansList(keyName)) {
        end = listValueEnd(text, start);
      } else {
        end = assignmentEnd(text, start);
      }
      if (quoted && escapedQuote === null) start++;
    } else {
      end = directEnd(text, head, matches.lastIndex);
      if (end === matches.lastIndex && authPrefix.test(head)) continue;
    }
    if (end <= start) continue;
    parts.push(text.slice(used, start), substitute);
    used = matches.lastIndex = end;
  }
  return used ? parts.join('') + text.slice(used) : text;
}

function decodeQuery(value: string): string {
  const normalized = value.replace(/\+/g, ' ');
  try { return decodeURIComponent(normalized); }
  catch { return normalized.replace(/%([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))); }
}

function scrubUrl(url: string, schemeLength: number): string {
  const queryAt = url.indexOf('?');
  const fragmentAt = url.indexOf('#');
  const hasQuery = queryAt !== -1 && (fragmentAt === -1 || fragmentAt > queryAt);
  const pathEnd = hasQuery ? queryAt : fragmentAt === -1 ? url.length : fragmentAt;
  let path = url.slice(0, pathEnd);
  const authority = path.slice(schemeLength).split('/', 1)[0]!;
  const userInfoEnd = authority.lastIndexOf('@');
  if (userInfoEnd !== -1) path = path.slice(0, schemeLength) + redacted + path.slice(schemeLength + userInfoEnd);
  const fragment = fragmentAt === -1 ? '' : scrub(url.slice(fragmentAt), false);
  if (!hasQuery) return scrub(path, false) + fragment;

  const query = url.slice(queryAt + 1, fragmentAt === -1 ? undefined : fragmentAt);
  const entries = query.split(/(&(?:amp;)?)/i).map((entry, index) => {
    if (index % 2) return entry;
    const equal = entry.indexOf('=');
    if (equal === -1) return scrub(entry, false);
    const value = entry.slice(equal + 1);
    const key = decodeQuery(entry.slice(0, equal));
    const decoded = decodeQuery(value);
    return entry.slice(0, equal + 1) + (
      isTraceSecretKey(key) || key.toLowerCase() === 't' && decoded.length >= 8 || scrub(decoded, false) !== decoded
        ? redacted : value
    );
  });
  return scrub(path, false) + '?' + entries.join('') + fragment;
}

export function scrubTraceArtifactText(value: string): string {
  const pemScrubbed = scrubPemBlocks(value);
  const cookieScrubbed = scrubCookieHeaders(pemScrubbed);
  const userInfoScrubbed = scrubUriUserInfo(cookieScrubbed);
  return scrub(userInfoScrubbed, true);
}

function scrubCookieHeaders(text: string): string {
  return text.replace(
    cookieHeaderPattern,
    (_match, prefix: string, name: string, quote: string, separator: string) =>
      `${prefix}${name}${quote}${separator}${redacted}`,
  );
}

interface PemMarker {
  kind: 'BEGIN' | 'END';
  /** Offset of the first leading dash. */
  start: number;
  /** Offset just after the closing dash run. */
  end: number;
  label: string;
  privateKey: boolean;
  /** Exact `-----LABEL-----` shape with no trailing non-whitespace. */
  canonical: boolean;
  /** The label scan crossed a dash run directly followed by another
   *  BEGIN/END keyword (two markers crammed together, e.g.
   *  `-----END CERT----------BEGIN PRIVATE KEY-----`). */
  adjacentKeyword: boolean;
  /** The keyword is glued to an adjacent ASCII letter (`XBEGIN`, `BEGINX`,
   *  `BEGINNING`). Idle text treats it as a prose word; inside an active block
   *  the state machine still converges closed on such a private declaration. */
  wordGlued: boolean;
  /** The bound PRIVATE KEY label is followed by a non-empty closing dash run
   *  (marker form), even if the run is only 1-2 dashes or has trailing text. */
  markerClosed: boolean;
  /** Bare private candidate that is not an eligible marker on its own (word
   *  glued, or trailing prose after KEY). Idle state defers it until a later
   *  matching canonical END confirms the block; active state fails closed. */
  deferred: boolean;
  /** Physical line index of the matched keyword (index into lineStarts). */
  lineIndex: number;
  /** Label was assembled across a line break (malformed split header). */
  splitLabel?: boolean;
  /** Budget exhausted with the split still unresolved while a private-shaped
   *  prefix was seen. For dash-led markers an empty/unknown label is also
   *  ambiguous enough to fail closed. */
  splitTruncated?: boolean;
  /** A split label carried a PRIVATE/PGP prefix but never completed to
   *  PRIVATE KEY before EOF (e.g. `-----BEGIN PRIVATE\n<body>`). */
  privatePrefix?: boolean;
  /** A definite non-private kind (PUBLIC/CERTIFICATE) was already assembled, so
   *  a budget/EOF truncation must be preserved rather than erased. */
  definiteNonPrivate?: boolean;
}

/** A compact PRIVATEKEY phrase on one line with its original offsets.
 *  `terminal`/`markerClosed` are computed once per line so the parser never
 *  rescans/slices the KEY suffix per bare keyword (that was quadratic on a line
 *  with many keywords and a long tail). */
interface PrivateKeyOccurrence {
  keyAt: number;
  keyEnd: number;
  /** No alphanumeric follows KEY on the line (KEY is the terminal label).
   *  Only the last occurrence on a line can be terminal. */
  terminal: boolean;
  /** A >=3-dash close run starts right after optional horizontal whitespace,
   *  i.e. this occurrence has marker form even if trailing content is malformed. */
  markerClosed: boolean;
}

/** Result of the once-per-line bounded cross-line private-label scan. */
interface CrossLineResult {
  found: boolean;
  eligible: boolean;
  closed: boolean;
  truncated: boolean;
}

function isAsciiLetter(c: string | undefined): boolean {
  return c !== undefined && ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z'));
}

const EMPTY_KEYS: ReadonlyArray<PrivateKeyOccurrence> = [];

/** Result of a per-candidate bounded cross-line label resolution. Unlike the
 *  old once-per-line scan this is evaluated from the exact BEGIN keyword offset,
 *  so a leading base64/prose BEGIN on the same line cannot mask a later real one.
 *  `found` means a complete label token (PRIVATEKEY/PUBLICKEY/…) was assembled;
 *  `private` distinguishes PRIVATEKEY from a non-private structural label.
 *  `truncated` means the bound/EOF left an unresolved private-shaped prefix. */
interface CrossLineResult {
  found: boolean;
  eligible: boolean;
  closed: boolean;
  truncated: boolean;
  private: boolean;
  structural: boolean;
}

const CROSS_MAX_LINES = 8;
const CROSS_MAX_CHARS = 2048;

/** Precomputed per-line compact view used by the per-candidate resolver.
 *  `compact` is the upper-cased alnum concatenation of the line; `offsets` maps
 *  each compact char back to its global offset. Sparse Maps keep the 500k
 *  newline-only input flat (no empty array per line). */
interface CrossLineIndex {
  compact: ReadonlyMap<number, string>;
  offsets: ReadonlyMap<number, number[]>;
  /** Physical lines that themselves carry a dash-led BEGIN/END marker; a
   *  BEGIN label scan must never borrow their PRIVATE KEY label (#2). */
  markerLines: ReadonlySet<number>;
  dashRuns: ReadonlyArray<readonly [number, number]>;
  lineStarts: ReadonlyArray<number>;
}

function isMarkerLine(rawLine: string): boolean {
  // Linear marker detection. A dash-quantifier regex like `/-{2,}[ \t]*BEGIN/`
  // is quadratic on a long run of dashes (the unanchored engine restarts the
  // run match at every dash). Use `includes`/`indexOf` only. A real PEM marker
  // line carries a BEGIN/END keyword plus marker punctuation: a >=3 dash run
  // anywhere (`-----END PRIVATE KEY-----`, `END PRIVATE KEY-----`), or a >=2
  // run directly adjacent to the keyword (`--BEGIN`, `END--`). A base64 line
  // such as `AAABEGINCCC` or `/BEGIN/A` has no dash run and is not a marker.
  if (!rawLine.includes('-')) return false;
  const upper = rawLine.toUpperCase();
  const hasBegin = upper.includes('BEGIN');
  const hasEnd = upper.includes('END');
  if (!hasBegin && !hasEnd) return false;
  if (rawLine.includes('---')) return true;
  // Only 1-2 dash runs: require direct adjacency across spaces/tabs.
  const keywords: string[] = [];
  if (hasBegin) keywords.push('BEGIN');
  if (hasEnd) keywords.push('END');
  for (const keyword of keywords) {
    let from = 0;
    let at: number;
    while ((at = upper.indexOf(keyword, from)) !== -1) {
      let i = at;
      while (i > 0 && (rawLine[i - 1] === ' ' || rawLine[i - 1] === '\t')) i--;
      if (i >= 2 && rawLine[i - 1] === '-' && rawLine[i - 2] === '-') return true;
      let j = at + keyword.length;
      while (j < rawLine.length && (rawLine[j] === ' ' || rawLine[j] === '\t')) j++;
      if (j + 1 < rawLine.length && rawLine[j] === '-' && rawLine[j + 1] === '-') return true;
      from = at + keyword.length;
    }
  }
  return false;
}

/** Offset of the first compact char at/after `kwEnd` on line `li`, or the
 *  compact length when none. */
function compactIndexAtOrAfter(offs: number[] | undefined, kwEnd: number): number {
  if (!offs) return 0;
  let lo = 0;
  let hi = offs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offs[mid]! < kwEnd) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Resolve the label that follows a dash-less BEGIN candidate at `kwEnd` on
 *  `li`, assembling the compacted alnum stream across at most
 *  CROSS_MAX_LINES / CROSS_MAX_CHARS. A marker line after the candidate stops
 *  the scan so a closing `-----END PRIVATE KEY-----` can never complete a
 *  BEGIN label. Linear per candidate over a bounded window; the shared
 *  per-line compact maps make 40k candidates ~tens of ms. */
function resolveCrossLine(text: string, index: CrossLineIndex, li: number, kwEnd: number): CrossLineResult {
  const empty: CrossLineResult = { found: false, eligible: false, closed: false, truncated: false, private: false, structural: false };
  const ownCompact = index.compact.get(li) ?? '';
  const ownOffsets = index.offsets.get(li);
  const ci = compactIndexAtOrAfter(ownOffsets, kwEnd);

  // Build the bounded compact stream plus segment map (stream index -> global
  // offset). Each segment is a slice of one physical line's compact.
  const streamParts: string[] = [];
  const segLine: number[] = [];
  const segCompactStart: number[] = [];
  const segLen: number[] = [];
  let chars = 0;
  const appendSegment = (L: number, c: string, startIdx: number, take: number): void => {
    if (take <= 0) return;
    streamParts.push(c.slice(startIdx, startIdx + take));
    segLine.push(L);
    segCompactStart.push(startIdx);
    segLen.push(take);
    chars += take;
  };
  const ownTake = Math.max(0, Math.min(ownCompact.length - ci, CROSS_MAX_CHARS));
  appendSegment(li, ownCompact, ci, ownTake);

  let linesVisited = 1;
  // A cap hit on the candidate's OWN huge line is not a cross-line truncation
  // (the dense BEGIN storm must stay prose); only a cap on a continuation line
  // or the line-count budget with a private prefix is fail-closed.
  let capContinuation = false;
  let hitLineCap = false;
  let stoppedAtMarker = false;
  for (let L = li + 1; L < index.lineStarts.length && chars < CROSS_MAX_CHARS; L++) {
    if (linesVisited >= CROSS_MAX_LINES) { hitLineCap = true; break; }
    if (index.markerLines.has(L)) { stoppedAtMarker = true; break; }
    const c = index.compact.get(L);
    linesVisited++;
    if (!c) continue; // blank line consumes a line slot but no chars
    const take = Math.min(c.length, CROSS_MAX_CHARS - chars);
    appendSegment(L, c, 0, take);
    if (take < c.length) { capContinuation = true; break; }
  }
  const stream = streamParts.join('');

  // Map a compact-stream index back to a global text offset.
  const offsetAt = (streamIdx: number): number => {
    let base = 0;
    for (let s = 0; s < segLen.length; s++) {
      const len = segLen[s]!;
      if (streamIdx < base + len) {
        const local = streamIdx - base;
        const L = segLine[s]!;
        const offs = index.offsets.get(L);
        const cStart = segCompactStart[s]!;
        if (offs) return offs[cStart + local]!;
        // Fallback (should not happen): derive from line start.
        return index.lineStarts[L]!;
      }
      base += len;
    }
    return text.length;
  };

  // Eligibility of a completed label ending just after `tokenEndIdx` (the
  // stream index of its last char). Terminal = no alnum after KEY on its
  // physical line; closed = a dash run follows.
  const eligibilityAt = (tokenEndIdx: number): { eligible: boolean; closed: boolean; keyEnd: number; endLi: number } => {
    const keyEnd = offsetAt(tokenEndIdx) + 1;
    const endLi = lineIndexAt(index.lineStarts, keyEnd);
    const nextStart = index.lineStarts[endLi + 1] ?? text.length;
    let lineEnd = nextStart;
    if (lineEnd > 0 && text[lineEnd - 1] === '\n') {
      lineEnd--;
      if (lineEnd > 0 && text[lineEnd - 1] === '\r') lineEnd--;
    } else if (lineEnd > 0 && text[lineEnd - 1] === '\r') {
      lineEnd--;
    }
    let terminal = true;
    for (let p = keyEnd; p < lineEnd; p++) {
      if (isAlnumChar(text[p])) { terminal = false; break; }
    }
    let q = keyEnd;
    while (q < lineEnd && (text[q] === ' ' || text[q] === '\t')) q++;
    let dashes = 0;
    while (q + dashes < lineEnd && text[q + dashes] === '-') dashes++;
    let closed = dashes >= 1;
    if (!closed) {
      let lo = 0;
      let hi = index.dashRuns.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (index.dashRuns[mid]![1] <= keyEnd) lo = mid + 1;
        else hi = mid;
      }
      const later = lo < index.dashRuns.length ? index.dashRuns[lo] : undefined;
      if (later && later[0] < lineEnd) closed = true;
    }
    return { eligible: terminal || closed, closed, keyEnd, endLi };
  };

  // Find the earliest ELIGIBLE private KEY; a non-eligible earlier KEY defers
  // like the same-line rule (R15). Also note any private occurrence.
  let privateAt = stream.indexOf('PRIVATEKEY');
  let privateEligible: { at: number; elig: ReturnType<typeof eligibilityAt> } | null = null;
  let privateAny: ReturnType<typeof eligibilityAt> | null = null;
  while (privateAt >= 0) {
    const e = eligibilityAt(privateAt + 'PRIVATEKEY'.length - 1);
    if (!privateAny) privateAny = e;
    if (e.eligible && !privateEligible) privateEligible = { at: privateAt, elig: e };
    privateAt = stream.indexOf('PRIVATEKEY', privateAt + 1);
  }
  if (privateEligible) {
    return { found: true, eligible: true, closed: privateEligible.elig.closed, truncated: false, private: true, structural: false };
  }
  if (privateAny) {
    // Complete PRIVATE KEY but trailing prose (non-eligible): deferred.
    return { found: true, eligible: false, closed: privateAny.closed, truncated: false, private: true, structural: false };
  }

  // Non-private structural label assembled across the window (PUBLIC KEY,
  // CERTIFICATE). Active blocks close on any nested BEGIN; idle preserves it.
  for (const token of ['PUBLICKEY', 'CERTIFICATE']) {
    const at = stream.indexOf(token);
    if (at >= 0) {
      const e = eligibilityAt(at + token.length - 1);
      return { found: true, eligible: e.eligible, closed: e.closed, truncated: false, private: false, structural: true };
    }
  }

  // No complete label. A private/PGP prefix left unresolved at a bound or at
  // EOF with body following the line break is a truncated private declaration.
  const hasPrivatePrefix = stream.includes('PRIVATE') || stream.includes('PGP');
  if (hasPrivatePrefix && (hitLineCap || capContinuation)) {
    return { ...empty, truncated: true };
  }
  if (hasPrivatePrefix) {
    // EOF / marker stop: fail closed only when the prefix sat at the END of a
    // physical line and a later non-empty line (body) was consumed — e.g.
    // `BEGIN PRIVATE\nSECRET-PARTIAL-BARE`. A same-line trailing prefix at EOF
    // inside a dense BEGIN storm (`BEGIN … BEGIN PRIVATE`) has no body and stays
    // prose. Marker stop with a prefix before the marker is still ambiguous.
    const isPrivate = stream.includes('PRIVATE');
    const prefixAt = isPrivate ? stream.indexOf('PRIVATE') : stream.indexOf('PGP');
    const prefixLen = isPrivate ? 7 : 3;
    const prefixEndExclusive = prefixAt + prefixLen;
    // Walk segments to find the one containing the prefix's exclusive end.
    let base = 0;
    for (let s = 0; s < segLen.length; s++) {
      const len = segLen[s]!;
      if (prefixEndExclusive <= base + len) {
        const endsAtSegmentBoundary = prefixEndExclusive === base + len;
        const L = segLine[s]!;
        const c = index.compact.get(L) ?? '';
        const cStart = segCompactStart[s]!;
        const consumedToLineEnd = cStart + segLen[s]! >= c.length;
        let laterBody = false;
        for (let t = s + 1; t < segLen.length; t++) {
          if (segLen[t]! > 0) { laterBody = true; break; }
        }
        if (stoppedAtMarker || (endsAtSegmentBoundary && consumedToLineEnd && laterBody)) {
          return { ...empty, truncated: true };
        }
        break;
      }
      base += len;
    }
  }
  return empty;
}

function isAlnumChar(c: string | undefined): boolean {
  return c !== undefined && /[A-Za-z0-9]/.test(c);
}

/** Word-bounded PEM label evidence. Boundaries must be non-alphanumeric so an
 *  incidental substring inside base64 (`AAABEGINECCC` matching `EC`, or a random
 *  `CERT` run) is not treated as a declaration. `CERTIFICATE` is listed before
 *  `CERT` so the longer token matches as one word. */
const STRUCTURAL_LABEL_RE = /(?:^|[^A-Za-z0-9])(PRIVATE|PUBLIC|CERTIFICATE|CERT|PGP|RSA|DSA)(?![A-Za-z0-9])/i;

/** Line index (into `lineStarts`) containing `offset`, O(log L). */
function lineIndexAt(lineStarts: ReadonlyArray<number>, offset: number): number {
  let lo = 0;
  let hi = lineStarts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** Parse a PEM marker for a linear keyword regex match. `dashRuns` is the
 *  precomputed list of `[start,end)` runs of >=3 dashes; the nearest run on the
 *  same line before the keyword supplies the lead dashes and any glue.
 *  `lineStarts` (offset of every line's first char) makes the same-line test
 *  O(log n) instead of slicing/scanning the whole preceding prefix.
 *  `lineEligibleKeys[i]` is the per-line sequence of terminal/marker-closed
 *  PRIVATEKEY labels (each line scanned once by the caller), so a dash-less
 *  keyword whose eligible private label sits behind arbitrarily long glue or a
 *  non-eligible first KEY is recognized via binary search. The forward label
 *  scan is cursor-consumed by the caller, so total work is linear even for
 *  overlapping dash-keyword runs. */
function parsePemMarker(
  text: string,
  kw: RegExpExecArray,
  dashRuns: ReadonlyArray<readonly [number, number]>,
  lineStarts: ReadonlyArray<number>,
  lineEligibleKeys: ReadonlyMap<number, ReadonlyArray<PrivateKeyOccurrence>>,
  linePrivateKeys: ReadonlyMap<number, ReadonlyArray<PrivateKeyOccurrence>>,
  lineStructural: ReadonlySet<number>,
  crossIndex: CrossLineIndex,
): PemMarker | null {
  const kind = kw[1]!.toUpperCase() as 'BEGIN' | 'END';
  const kwStart = kw.index;
  const kwEnd = kwStart + kind.length;

  // Locate the line containing the keyword (last line start <= kwStart).
  let li = 0;
  let hi = lineStarts.length;
  while (li < hi) {
    const mid = (li + hi) >> 1;
    if (lineStarts[mid]! <= kwStart) li = mid + 1;
    else hi = mid;
  }
  const lineIndex = li - 1;
  const lineStart = lineStarts[lineIndex]!;

  // Resolve the lead dash run. First prefer the dash run IMMEDIATELY adjacent
  // to the keyword (counted backward): this is orthogonal to any older long run
  // on a previous line (a `---` divider or prior block must not hide a later
  // `--BEGIN`). Otherwise the dash run is separated by glue (`-----XEND`), so
  // binary-search the precomputed >=3 runs and require it to be on this line.
  let leadStart = -1;
  let leadEnd = -1;
  let leadDashes = 0;
  let leadGlue = '';

  let adjacent = kwStart;
  while (adjacent > 0 && text[adjacent - 1] === '-') adjacent--;
  const immediateDashes = kwStart - adjacent;
  if (immediateDashes >= 1) {
    leadStart = adjacent;
    leadEnd = kwStart;
    leadDashes = immediateDashes;
    leadGlue = '';
  } else {
    let lo = 0;
    let hiRun = dashRuns.length;
    while (lo < hiRun) {
      const mid = (lo + hiRun) >> 1;
      if (dashRuns[mid]![1] <= kwStart) lo = mid + 1;
      else hiRun = mid;
    }
    const lead = lo > 0 ? dashRuns[lo - 1] : undefined;
    // The run must start on the keyword's own line; a run on a prior line (a
    // long divider followed by a huge line) must not be treated as lead. This
    // O(1) boundary check replaces the former `slice(...).test(/[\r\n]/)` that
    // rescanned the same long prefix per dense keyword.
    if (lead && lead[0] >= lineStart) {
      [leadStart, leadEnd] = lead;
      leadGlue = text.slice(leadEnd, kwStart);
      leadDashes = leadEnd - leadStart;
    }
  }
  if (leadDashes < 1) {
    // A dash-less keyword may be glued into a longer alphabetic word
    // (`XBEGIN`, `BEGINX`, `BEGINNING`). That is prose while idle, but inside an
    // active private block such a recognizable private declaration must still
    // converge closed; the state machine decides via `wordGlued`.
    const wordGlued = isAsciiLetter(text[kwStart - 1]) || isAsciiLetter(text[kwEnd]);
    // Binary-search a sorted occurrence list for the first key at/after kwEnd.
    const firstAtOrAfter = (list: ReadonlyArray<PrivateKeyOccurrence>): PrivateKeyOccurrence | undefined => {
      let lo = 0;
      let hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (list[mid]!.keyAt < kwEnd) lo = mid + 1;
        else hi = mid;
      }
      return lo < list.length ? list[lo] : undefined;
    };
    // Prefer the first ELIGIBLE key (terminal or marker-closed): a non-eligible
    // first KEY must not preempt a later closed one (R15).
    const eligible = firstAtOrAfter(lineEligibleKeys.get(lineIndex) ?? EMPTY_KEYS);
    if (eligible) {
      return {
        kind,
        start: kwStart,
        end: kwEnd,
        label: 'PRIVATE KEY',
        privateKey: true,
        canonical: false,
        adjacentKeyword: false,
        wordGlued,
        markerClosed: eligible.markerClosed,
        deferred: false,
        lineIndex,
      };
    }
    // No eligible label, but a PRIVATE KEY follows in prose/trailing form or the
    // keyword is glued: surface it as deferred so idle can wait for a matching
    // END and active blocks fail closed.
    const anyKey = firstAtOrAfter(linePrivateKeys.get(lineIndex) ?? EMPTY_KEYS);
    if (anyKey) {
      return {
        kind,
        start: kwStart,
        end: kwEnd,
        label: 'PRIVATE KEY',
        privateKey: true,
        canonical: false,
        adjacentKeyword: false,
        wordGlued,
        markerClosed: false,
        deferred: true,
        lineIndex,
      };
    }
    // Per-candidate cross-line resolution (`BEGIN PRIVATE` / `KEY`, partial
    // labels, next-line explicit `PRIVATE KEY`/`PUBLIC KEY`). Evaluated from
    // THIS keyword offset, so a leading base64/prose BEGIN or an earlier same-
    // line KEY cannot mask the real candidate; marker lines are excluded by
    // the resolver so a closing END never completes a BEGIN label.
    const cross = resolveCrossLine(text, crossIndex, lineIndex, kwEnd);
    if (cross.found && cross.private && cross.eligible) {
      return {
        kind,
        start: kwStart,
        end: kwEnd,
        label: 'PRIVATE KEY',
        privateKey: true,
        canonical: false,
        adjacentKeyword: false,
        wordGlued,
        markerClosed: cross.closed,
        deferred: false,
        lineIndex,
        splitLabel: true,
      };
    }
    // Cross-line completion with trailing label prose after KEY (`BEGIN PRIVATE`
    // / `KEY migration notes`) is the split analogue of same-line deferred prose.
    if (cross.found && cross.private) {
      return {
        kind,
        start: kwStart,
        end: kwEnd,
        label: 'PRIVATE KEY',
        privateKey: true,
        canonical: false,
        adjacentKeyword: false,
        wordGlued,
        markerClosed: false,
        deferred: true,
        lineIndex,
      };
    }
    // A non-private structural label assembled across lines (`XBEGIN` /
    // `PUBLIC KEY`) is returned as a non-private BEGIN: idle preserves it, an
    // active private block converges closed on the nested declaration.
    if (cross.found && cross.structural) {
      return {
        kind,
        start: kwStart,
        end: kwEnd,
        label: 'STRUCTURAL',
        privateKey: false,
        canonical: false,
        adjacentKeyword: false,
        wordGlued,
        markerClosed: cross.closed,
        deferred: false,
        lineIndex,
        splitLabel: true,
      };
    }
    // Budget exhausted or a private prefix left unresolved at EOF/body: fail
    // closed at the start.
    if (cross.truncated) {
      return {
        kind,
        start: kwStart,
        end: kwEnd,
        label: 'PRIVATE KEY',
        privateKey: true,
        canonical: false,
        adjacentKeyword: false,
        wordGlued,
        markerClosed: false,
        deferred: false,
        lineIndex,
        splitTruncated: true,
      };
    }
    // No per-candidate whole-line suffix scan here: slicing the remainder of a
    // dense line per keyword was quadratic. Same-line dash/compact-label
    // evidence is tracked once per line in `lineStructural` and consumed by the
    // active-block fallback.
    return null;
  }
  // Strict PEM has the keyword directly after the dash run, and the dash run
  // directly after line-start/whitespace. Any glue on either side (`X-----END`,
  // `-----XEND`, `----- END`) makes the header malformed.
  const leadGlueNonEmpty = leadGlue.length > 0;
  // Strict PEM headers start at column 0. Any character directly before the
  // lead dash run that is not a line start (a glued `X`/`_`/digit/`!` or even
  // an indentation space) makes the marker malformed so it cannot forge a close.
  const prefixGlue = leadStart > 0
    && text[leadStart - 1] !== '\n' && text[leadStart - 1] !== '\r';
  const leadCanonical = leadDashes === 5 && !leadGlueNonEmpty && !prefixGlue;

  // Label runs from after the keyword to the closing dash run. A dash run
  // directly followed by a label character is an intra-label hyphen (e.g.
  // `BEGIN-PRIVATE`); the closing run is followed by whitespace/newline/end.
  let f = kwEnd;
  const sepStart = f;
  while (f < text.length && (text[f] === ' ' || text[f] === '\t')) f++;
  // Exact whitespace between keyword and label matters for canonical form:
  // strict PEM uses exactly one space, so `END  PRIVATE KEY` / a tab is malformed.
  const sep = text.slice(sepStart, f);
  // Scan one physical label line from `from` to its CR/LF. A dash run directly
  // followed by a label character is an intra-label hyphen (e.g. `BEGIN-PRIVATE`);
  // the closing run is followed by whitespace/newline/end.
  const scanLabelLine = (from: number): { closeStart: number; closeEnd: number; closed: boolean } => {
    let g = from;
    let cs = -1;
    let closed = false;
    while (g < text.length && text[g] !== '\n' && text[g] !== '\r') {
      if (text[g] === '-') {
        const runStart = g;
        let runEnd = g;
        while (runEnd < text.length && text[runEnd] === '-') runEnd++;
        const runLen = runEnd - runStart;
        const after = text[runEnd];
        if (runLen < 3) {
          // A 1-2 dash run is never a PEM delimiter: treat it as intra-label
          // punctuation so `PRIVATE- KEY` is not truncated to `PRIVATE`.
          g = runEnd;
          continue;
        }
        if (after !== undefined && /[A-Za-z0-9_]/.test(after)) {
          // A >=3 dash run glued to a label character is an intra-label hyphen
          // (e.g. `BEGIN-PRIVATE`, or a run separating an adjacent marker).
          g = runEnd;
          continue;
        }
        cs = runStart;
        g = runEnd;
        closed = true;
        break;
      }
      g++;
    }
    if (cs === -1) cs = g; // no closing dash run on the line
    return { closeStart: cs, closeEnd: g, closed };
  };

  const labelStart0 = f;
  let scanned = scanLabelLine(labelStart0);
  let closeStart = scanned.closeStart;
  let closeEnd = scanned.closeEnd;
  // Accumulate label segments across line breaks. A split header may carry a
  // partial label on the keyword line (`-----BEGIN PRIVATE` then `KEY-----`,
  // `BEGIN PGP` then `PRIVATE KEY BLOCK-----`, with blank lines possible); the
  // previous empty-only continuation missed these and leaked the body.
  const labelSegments: string[] = [text.slice(labelStart0, closeStart)];
  let splitLabel = false;
  let continuationLines = 0;
  let cursor = closeEnd;
  const MAX_CONTINUATION_LINES = 8;
  while (!scanned.closed && continuationLines < MAX_CONTINUATION_LINES
    && (text[cursor] === '\n' || text[cursor] === '\r')) {
    let nl = cursor;
    if (text[nl] === '\r' && text[nl + 1] === '\n') nl += 2;
    else nl += 1;
    let nextStart = nl;
    while (nextStart < text.length && (text[nextStart] === ' ' || text[nextStart] === '\t')) nextStart++;
    const next = scanLabelLine(nextStart);
    labelSegments.push(text.slice(nextStart, next.closeStart));
    closeStart = next.closeStart;
    closeEnd = next.closeEnd;
    scanned = next;
    cursor = next.closeEnd;
    splitLabel = true;
    continuationLines++;
  }
  // Budget exhausted with the split still unresolved at a line break: fail closed
  // at the recognizable dash-led start rather than ignore a deeper split label.
  const splitTruncated = splitLabel && !scanned.closed
    && continuationLines >= MAX_CONTINUATION_LINES
    && (text[cursor] === '\n' || text[cursor] === '\r');
  const labelRaw = labelSegments.join(' ');
  const closeDashes = closeEnd - closeStart;
  // The label swallowed another marker keyword (possibly with `2`/`_` glue,
  // e.g. `CERT-----2BEGIN PRIVATE KEY`); that signals adjacent crammed markers.
  const adjacentKeyword = /BEGIN|END/i.test(labelRaw);

  // The END header is clean only if nothing but horizontal whitespace follows
  // its closing dash run on the line; the line may end with LF, CRLF or a lone
  // CR (classic Mac). A directly appended token
  // (`-----END PRIVATE KEY-----SECRET`) is malformed and must fail closed.
  let tail = closeEnd;
  while (tail < text.length && (text[tail] === ' ' || text[tail] === '\t')) tail++;
  const tailClean = tail >= text.length || text[tail] === '\n' || text[tail] === '\r';

  const label = labelRaw.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
  // Compact the label to alphanumerics before testing: this accepts the strict
  // `PRIVATE KEY` as well as glue/omitted separators (`PRIVATEKEY`,
  // `PRIVATE- KEY`, `PRIVATE_KEY`) without weakening the canonical shape check
  // above (those malformed labels still fail `canonical` and converge closed).
  const compactLabel = labelRaw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const privateKey = compactLabel.includes('PRIVATEKEY');
  // A split header that only reached a PRIVATE/PGP prefix before EOF/budget is
  // a truncated private declaration. A definite PUBLIC/CERTIFICATE kind is not.
  const privatePrefix = splitLabel && !privateKey && /(?:PRIVATE|PGP)/.test(compactLabel);
  const definiteNonPrivate = !privateKey
    && /(?:PUBLICKEY|PUBLIC|CERTIFICATE|CERT)/.test(compactLabel)
    && !/PRIVATE/.test(compactLabel);
  // Budget exhaustion is only fail-closed when the unresolved label is private-
  // shaped or completely unknown (an empty `-----BEGIN` could hide a deep
  // PRIVATE KEY). A label that already declares PUBLIC/CERTIFICATE is preserved.
  const truncationPrivate = splitTruncated && (!definiteNonPrivate || /PRIVATE|PGP/.test(compactLabel));
  // Structural whitespace is significant: canonical PEM has exactly one space
  // after the keyword, single spaces between label words, no leading/trailing
  // space, and the close run directly after the last label word. Folding these
  // differences away let `END  PRIVATE KEY` / `END PRIVATE KEY -----` forge a
  // clean close. Malformed shapes stay non-canonical and fail closed.
  const strictLabel = /^[A-Za-z0-9]+(?: [A-Za-z0-9]+)*$/.test(labelRaw);
  const canonical = leadDashes === 5 && closeDashes === 5
    && leadCanonical
    && sep === ' '
    && !splitLabel
    && strictLabel
    && tailClean;

  return {
    kind,
    start: leadStart,
    end: closeEnd,
    label,
    privateKey,
    canonical,
    adjacentKeyword,
    wordGlued: false,
    markerClosed: closeDashes >= 1,
    deferred: false,
    lineIndex,
    splitLabel,
    splitTruncated: truncationPrivate,
    privatePrefix,
    definiteNonPrivate,
  };
}

function scrubPemBlocks(text: string): string {
  // output holds finalized prefixes; last is the offset just after the last
  // cleanly closed block. Any structural ambiguity inside a private-key block
  // (nested BEGIN, label mismatch, malformed header/END or trailing material,
  // truncation) converges to one redaction spanning the active block through
  // EOF, so no key material can survive on a trailing segment.
  let output = '';
  let last = 0;
  let activeBegin = -1;
  let activeLabel: string | null = null;
  // Earliest start of a loose idle private BEGIN (word-glued or trailing prose
  // after KEY) that is not a block on its own. Keeping the EARLIEST anchor means
  // several loose candidates followed by one END redact the whole span, and a
  // later canonical block cannot discard an earlier unconfirmed candidate.
  let idlePendingStart: number | null = null;
  const noteIdlePending = (start: number): void => {
    if (idlePendingStart === null || start < idlePendingStart) idlePendingStart = start;
  };
  // One linear pass to index every >=3-dash run for O(log D) lead lookup.
  const dashRuns: Array<[number, number]> = [];
  // One linear pass to index line starts for O(log L) same-line checks. Both LF
  // and lone CR (classic Mac line endings) are separators; CRLF is one boundary.
  const lineStarts: number[] = [0];
  for (let q = 0; q < text.length;) {
    const c = text[q]!;
    if (c === '-') {
      const s = q;
      while (q < text.length && text[q] === '-') q++;
      if (q - s >= 3) dashRuns.push([s, q]);
    } else if (c === '\n') {
      lineStarts.push(q + 1);
      q++;
    } else if (c === '\r') {
      if (text[q + 1] === '\n') {
        lineStarts.push(q + 2);
        q += 2;
      } else {
        lineStarts.push(q + 1);
        q++;
      }
    } else {
      q++;
    }
  }
  // Position-aware bare-declaration cache. A dash-less keyword is only a
  // private declaration when it is a standalone/state-appropriate word and an
  // ELIGIBLE PRIVATE KEY label follows it: eligible = terminal (KEY ends the
  // line) or marker-closed (a >=3 dash run follows). A non-eligible first KEY
  // (`BEGIN PRIVATE KEY migration PRIVATE KEY-----`) must not preempt a later
  // eligible KEY, so we keep the filtered eligible sequence (not just the first
  // occurrence). Each line is compacted once in O(n); the parser binary-searches
  // the first eligible key at/after the keyword in O(log E), never skipping
  // occurrences one by one (which would be quadratic).
  // Sparse per-line caches: only lines that actually contain PRIVATE KEY allocate
  // occurrence arrays. Pre-allocating one array per line for 500k newline-only
  // input retained ~1M empty arrays (tens of MB); a Map keeps the dense case flat.
  const lineEligibleKeys = new Map<number, PrivateKeyOccurrence[]>();
  // All PRIVATEKEY occurrences (including non-eligible trailing prose), used to
  // surface a deferred idle candidate that a later matching END may confirm.
  const linePrivateKeys = new Map<number, PrivateKeyOccurrence[]>();
  // Lines carrying a word-bounded PEM label token or a dash run. Used O(1) in
  // the active nested-BEGIN fallback so a glued match (`XBEGIN … PUBLIC KEY`,
  // evidence arbitrarily far past a fixed window) is structural without a
  // per-keyword EOL scan (which was quadratic on repeated `XBEGIN` lines).
  const lineStructural = new Set<number>();
  // Per-line compact view retained for the per-candidate cross-line resolver.
  // Sparse: only lines carrying alnum content allocate strings/offset arrays.
  const lineCompact = new Map<number, string>();
  const lineOffsets = new Map<number, number[]>();
  // Lines that are themselves dash-led BEGIN/END markers (must not be borrowed
  // to complete a BEGIN label).
  const markerLines = new Set<number>();
  for (let li = 0; li < lineStarts.length; li++) {
    const s = lineStarts[li]!;
    const e = lineStarts[li + 1] ?? text.length;
    let compact = '';
    let compactOffset: number[] | null = null;
    for (let p = s; p < e; p++) {
      const c = text[p]!;
      if (/[A-Za-z0-9]/.test(c)) {
        compact += c.toUpperCase();
        if (compactOffset === null) compactOffset = [];
        compactOffset.push(p);
      }
    }
    const rawLine = text.slice(s, e);
    // Any non-empty dash run (even 1-2) is malformed-marker evidence for a
    // candidate BEGIN on this line (`XBEGIN UNKNOWN-`); the per-candidate
    // parser binds labels, while this once-per-line flag backs the active
    // nested-BEGIN fallback. Compact label tokens catch `PUBLICKEY`.
    if (STRUCTURAL_LABEL_RE.test(rawLine) || /-/.test(rawLine)
      || /(?:PRIVATEKEY|PUBLICKEY|CERTIFICATE)/.test(compact)) {
      lineStructural.add(li);
    }
    if (isMarkerLine(rawLine)) markerLines.add(li);
    if (compact.length > 0) {
      lineCompact.set(li, compact);
      if (compactOffset) lineOffsets.set(li, compactOffset);
    }
    const firstAt = compact.indexOf('PRIVATEKEY');
    if (firstAt < 0 || compactOffset === null) {
      continue;
    }
    const occurrences: PrivateKeyOccurrence[] = [];
    let at = firstAt;
    while (at >= 0) {
      const keyAt = compactOffset[at]!;
      const keyEnd = compactOffset[at + 9]! + 1;
      // Marker form A: optional horizontal whitespace then a NON-EMPTY dash run
      // immediately after KEY. Even 1-2 dashes is malformed close evidence.
      let q = keyEnd;
      while (q < e && (text[q] === ' ' || text[q] === '\t')) q++;
      let dashes = 0;
      while (q + dashes < e && text[q + dashes] === '-') dashes++;
      let markerClosed = dashes >= 1;
      // Marker form B: a >=3 dash run later on the same line after KEY, covering
      // multi-word labels (`BEGIN PGP PRIVATE KEY BLOCK-----`). Binary-search the
      // global run index so this stays O(log D) per occurrence.
      if (!markerClosed) {
        let lo = 0;
        let hi = dashRuns.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (dashRuns[mid]![1] <= keyEnd) lo = mid + 1;
          else hi = mid;
        }
        const later = lo < dashRuns.length ? dashRuns[lo] : undefined;
        if (later && later[0] < e) markerClosed = true;
      }
      occurrences.push({ keyAt, keyEnd, terminal: false, markerClosed });
      at = compact.indexOf('PRIVATEKEY', at + 1);
    }
    // Only the last occurrence can be terminal: every earlier KEY has the later
    // KEY's letters after it. Scan that suffix once.
    const lastOcc = occurrences[occurrences.length - 1]!;
    let terminal = true;
    for (let p = lastOcc.keyEnd; p < e; p++) {
      if (/[A-Za-z0-9]/.test(text[p]!)) { terminal = false; break; }
    }
    lastOcc.terminal = terminal;
    linePrivateKeys.set(li, occurrences);
    const eligible = occurrences.filter(o => o.markerClosed || o.terminal);
    if (eligible.length > 0) lineEligibleKeys.set(li, eligible);
  }
  const crossIndex: CrossLineIndex = {
    compact: lineCompact,
    offsets: lineOffsets,
    markerLines,
    dashRuns,
    lineStarts,
  };
  pemKeywordPattern.lastIndex = 0;

  const failClosed = (badMarker: number): string => {
    const start = activeLabel !== null ? activeBegin : badMarker;
    output += text.slice(last, start) + redacted;
    return output;
  };

  let markerMatch: RegExpExecArray | null;
  while ((markerMatch = pemKeywordPattern.exec(text))) {
    const marker = parsePemMarker(text, markerMatch, dashRuns, lineStarts, lineEligibleKeys, linePrivateKeys, lineStructural, crossIndex);
    if (!marker) {
      // Inside an active private block, a structural nested BEGIN the bare
      // parser did not classify converges closed: a label/dash/compact-label
      // evidence anywhere on its line (the per-candidate parser already binds
      // same-line and bounded cross-line labels). A mere token-boundary BEGIN
      // substring with NO structural evidence is base64/prose (`/BEGIN/A` is
      // valid base64; `AAABEGINCCC`, `1BEGIN0=` are glued) and must leave the
      // real block end intact so the post-block tail survives.
      if (activeLabel !== null && markerMatch[1]!.toUpperCase() === 'BEGIN') {
        const bs = markerMatch.index;
        const li = lineIndexAt(lineStarts, bs);
        if (lineStructural.has(li)) return failClosed(bs);
      }
      continue;
    }
    // Consume this whole header so overlapping keywords inside its label are
    // not re-parsed (that overlap made the label scan O(n^2)). A later marker
    // on the same line starts after marker.end and is still visited.
    pemKeywordPattern.lastIndex = marker.end;

    // A header that glued another marker keyword into its label can hide a real
    // nested BEGIN (e.g. `-----END CERTIFICATE-----BEGIN PUBLIC KEY-----`). In
    // idle a private swallowed region converges (existing conservative rule);
    // inside an active block ANY swallowed nested keyword closes. When an
    // earliest idle pending anchor exists, redact from it so an earlier secret is
    // not left in the prefix.
    if (marker.adjacentKeyword && (marker.privateKey || activeLabel !== null)) {
      const guardStart = activeLabel === null && idlePendingStart !== null
        ? idlePendingStart
        : marker.start;
      return failClosed(guardStart);
    }

    // A cross-line scan hit its budget on an unresolved private-shaped split
    // label: fail closed at the recognizable start in either state.
    // A cross-line scan hit its budget on an unresolved split label. For a
    // dash-led `-----BEGIN/END` the lead is itself strong malformed-marker
    // evidence (a valid PEM header closes on its own line), so fail closed in
    // either state even before PRIVATEKEY is accumulated. Bare truncation is only
    // flagged after a PRIVATE/PGP prefix.
    // An unresolved private-shaped split (budget exhausted, or a PRIVATE/PGP
    // prefix left dangling to EOF with body after it) fails closed at the
    // recognizable start in either state. A definite PUBLIC/CERT truncation is
    // classified non-private by the parser and does not reach here.
    if (marker.splitTruncated || marker.privatePrefix) {
      return failClosed(activeLabel !== null ? activeBegin : (idlePendingStart ?? marker.start));
    }

    if (activeLabel === null) {
      // A label genuinely assembled across line breaks is strong structural
      // evidence for a PRIVATE declaration (even when glued, e.g.
      // `XBEGIN PRIVATE`/`KEY` with no close/END): converge. A non-private
      // split (PUBLIC/CERTIFICATE) is preserved like the canonical negative.
      if (marker.splitLabel && marker.privateKey) {
        return failClosed(idlePendingStart ?? marker.start);
      }
      // A private END confirms the earliest loose BEGIN on any line.
      if (marker.kind === 'END' && marker.privateKey) {
        if (idlePendingStart !== null) return failClosed(idlePendingStart);
        // Orphan private END with no BEGIN/pending candidate: the trace likely
        // starts in the middle of a private block, so the whole unconsumed
        // prefix through this END is suspected key material. Redact that span
        // but keep the tail after the marker. An ordinary non-private orphan
        // END (PUBLIC/CERTIFICATE) is ignored below and stays intact.
        output += redacted;
        last = marker.end;
        continue;
      }
      // Deferred loose private BEGINs (non-eligible trailing/prose KEY, or the
      // repeated same-line BEGIN words of a dense prose line such as
      // `BEGIN BEGIN … PRIVATE KEY …`) are recorded, not converged; prose with
      // no confirming END stays untouched.
      if (marker.deferred) {
        noteIdlePending(marker.start);
        continue;
      }
      // A letter-glued keyword with no marker-form close is ordinary prose while
      // idle (e.g. `XBEGIN PRIVATE KEY`); record it so a later END can confirm.
      if (marker.wordGlued && !marker.markerClosed) {
        noteIdlePending(marker.start);
        continue;
      }
      if (marker.kind !== 'BEGIN' || !marker.privateKey) continue;
      // Any private BEGIN that actually converges (eligible bare non-canonical,
      // or a canonical header) must anchor to the EARLIEST pending candidate so a
      // same-line `… LEAKME BEGIN PRIVATE KEY` cannot leave the earlier span.
      if (idlePendingStart !== null) return failClosed(idlePendingStart);
      if (!marker.canonical) return failClosed(marker.start); // malformed private header
      activeLabel = marker.label;
      activeBegin = marker.start;
      continue;
    }

    // Inside an active block, a nested BEGIN precedes any valid close.
    if (marker.kind === 'BEGIN') return failClosed(marker.start);
    // A non-private END (PUBLIC/CERTIFICATE/decoy) does not close a private block.
    if (!marker.privateKey) continue;

    if (!marker.canonical) return failClosed(marker.start); // malformed END / trailing token
    if (marker.label !== activeLabel) return failClosed(marker.start); // label mismatch

    output += text.slice(last, activeBegin) + redacted;
    last = marker.end;
    activeLabel = null;
    activeBegin = -1;
  }

  if (activeLabel !== null) return failClosed(activeBegin); // truncated, no matching END
  return last === 0 ? text : output + text.slice(last);
}

function scrubUriUserInfo(text: string): string {
  let output = '';
  let last = 0;
  // Linear search for '://' instead of an unbounded `[a-z0-9+.-]*://` regex,
  // which backtracked quadratically on long scheme-like tokens.
  let from = 0;

  for (;;) {
    const colon = text.indexOf('://', from);
    if (colon === -1) break;
    const schemeEnd = colon + 3;

    // Validate the scheme token immediately before the colon.
    let schemeStart = colon;
    while (schemeStart > 0 && /[A-Za-z0-9+.-]/.test(text[schemeStart - 1]!)) schemeStart--;
    if (schemeStart === colon || !/[A-Za-z]/.test(text[schemeStart]!)) {
      from = schemeEnd;
      continue;
    }

    let authorityEnd = schemeEnd;
    while (authorityEnd < text.length && !uriAuthorityEnd.test(text[authorityEnd]!)) authorityEnd++;

    // Search only inside the authority segment (bounded, disjoint slices keep
    // this linear; a global lastIndexOf over the whole prefix was O(n^2)).
    const authority = text.slice(schemeEnd, authorityEnd);
    const atRel = authority.lastIndexOf('@');
    if (atRel === -1) {
      from = schemeEnd;
      continue;
    }
    const at = schemeEnd + atRel;

    const colonRel = authority.indexOf(':');
    if (colonRel === -1 || colonRel >= atRel) {
      from = schemeEnd;
      continue;
    }
    const pwColon = schemeEnd + colonRel;

    output += text.slice(last, pwColon + 1) + redacted;
    last = at;
    // Skip past the whole userinfo so a '://' inside the password is not
    // re-parsed.
    from = at + 1;
  }

  return last === 0 ? text : output + text.slice(last);
}

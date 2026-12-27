import { isSecretIdentifier } from './insight/scrub.js';

const redacted = '<redacted>';
// The shared classifier already covers camelCase/snake/kebab compounds
// (accessToken, privateKey, aws_secret_access_key, …) and keeps ordinary
// key-prefix words (keyword/keypoint/keyboard) non-secret. The trace-specific
// regex adds the URL/query and BOTMUX_/sig/credential families it owns.
const sensitiveKey = /^(?:api[-_]?key|auth(?:orization)?|cookie|set[-_]?cookie|session[-_]?id|j?sessionid|phpsessid|aspsessionid|sess[-_]?id|sid|key|pass(?:word|wd)|pwd|(?:access[-_]|refresh[-_]|session[-_]|view[-_]?)?token|secret|sig(?:nature)?|credential|botmux_[\w-]{1,128}|[\w-]{1,128}[-_](?:api[-_]?key|token|secret|password|passwd|pwd|signature|credential))$/i;

// Recognize bounded prefixes. Scan values forward to their delimiters so a
// long credential is removed whole without backtracking or exposing a suffix.
// Bearer/Basic credentials may follow on the next line (LF/CRLF), matching the
// pre-#4805 scrubTraceText \s+ semantics.
const direct = /(?:\b|(?<=\\[nrt]))(?:sk-[\w-]{6}|xox[baprs]-[\w-]{10}|(?:AKIA|ASIA)[A-Z0-9]{16}|gh[pousr]_[\da-zA-Z]{20}|github_pat_[\w]{20}|[ut]-[\w-]{12}|eyJ[\w-]{8}|(?:Bearer|Basic)\s+)/;
// The trailing `(?:\\{0,15}["'])?` also consumes escaped quotes across up to
// 4 JSON.stringify layers (`\"`, `\\\"`, `\\\\\\\"`, `\\\\\\\\\\\\\\\"`) with
// bounded quantification so the separator lookahead still lines up.
const assignment = /(?<![\w-])(?:--?([\w.-]{1,128})(?:\\{0,15}["'])?(?=[\s=:])|["']?([a-zA-Z_][\w.-]{0,127})(?:\\{0,15}["'])?(?=\s{0,64}(?:=|:(?!\/\/))))/;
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
// Cookie/Set-Cookie whole-value headers are scrubbed by the linear
// scrubCookieHeaders scanner below (quote-aware across literal newlines).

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
function isCookieFamilyKey(key: string, parts: string[] = normalizeKeyParts(key)): boolean {
  if (parts.some(part => part === 'cookie' || part === 'cookies')) return true;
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

/** Standard web-framework cookie session identifiers whose compact forms do not
 *  split into `session` + `id` segments (e.g. Java `JSESSIONID`, PHP `PHPSESSID`,
 *  ASP `ASPSESSIONID`, generic `sessid`). Exact segment matching prevents false
 *  positives on ordinary stems such as `consider`, `inside`, or `session_count`. */
const cookieSessionIdSegments = new Set([
  'jsessionid', 'jsessionids',
  'phpsessid', 'phpsessids',
  'aspsessionid', 'aspsessionids',
  'sessid', 'sessids',
]);
const cookieSessionIdPluralSegments = new Set([
  'jsessionids', 'phpsessids', 'aspsessionids', 'sessids',
]);

/** Prefix-bearing session stems that pair with a following `id`/`ids` segment
 *  when separators are present (`jsession_id` → jsession/id, `phpsess-id` →
 *  phpsess/id, `aspsession.id` → aspsession/id). Exact-segment matching keeps
 *  ordinary stems (`obsession`, `assess`, `possess`) out. */
const cookieSessionStemSegments = new Set([
  'session', 'sess', 'jsession', 'phpsess', 'aspsession',
]);

/** Canonical classic-ASP wire cookie name: the uppercase `ASPSESSIONID` prefix
 *  followed by exactly 8 uppercase/digit random chars (e.g.
 *  `ASPSESSIONIDQSTQBSCD`). The check is case-SENSITIVE on the raw key: the
 *  all-lower compact form is indistinguishable from ordinary config keys such
 *  as `aspsessionidtimeout`/`aspsessionidencoding`, which must stay visible.
 *  Real ASP names in `Cookie:` headers are also covered wholesale by the
 *  cookie-header scanner regardless of suffix. */
function isCanonicalAspSessionCookieName(key: string): boolean {
  return /^ASPSESSIONID[A-Z0-9]{8}$/.test(key);
}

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
  if (parts.some(part => cookieSessionIdSegments.has(part))) return true;
  for (let i = 0; i < parts.length; i++) {
    if (!cookieSessionStemSegments.has(parts[i]!)) continue;
    // The id segment may be `id`/`ids`, or `id` followed by a split plural `s`.
    const next = parts[i + 1];
    if (next === 'id' || next === 'ids') return true;
    if (next === 'id' && parts[i + 2] === 's') return true;
    // Bounded numeric version/index infix: `session2Id` -> session/2/id. Only
    // an exact session-stem segment triggers this, so `status2Id`/`possession2Id`
    // (whose segment is `status`/`possession`) stay ordinary IDs.
    if (next !== undefined && /^\d{1,4}$/.test(next)) {
      const after = parts[i + 2];
      if (after === 'id' || after === 'ids') return true;
      if (after === 'id' && parts[i + 3] === 's') return true;
    }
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

/** Compact one-token PLURAL session/sid carriers only (`sessionids`,
 *  `requestsessionids`, `sids`, `requestsids`). The singular `sessionid`/`sid`
 *  forms are scalar and must not be classified here. */
function compactPartIsPluralSessionId(part: string): boolean {
  let m = part.match(/^(.*?)sessionids$/);
  if (m) return compactSessionIdPrefixes.has(m[1]!);
  m = part.match(/^(.*?)sids$/);
  return m ? compactSessionIdPrefixes.has(m[1]!) : false;
}

/** Whether a raw comma-separated value may itself be a sequence of
 *  `name=value` assignment items. Cookie carriers are inherently pairs, and
 *  PLURAL id carriers (`sessionIds`, `sids`, `sessionIDs`) may carry
 *  assignment-shaped members; such keys keep consuming `,two="…"` /
 *  `,two=…` regardless of quoting. Singular scalar carriers (`sessionId`,
 *  `sid`) are excluded so a quoted common sibling (`after="PUBLIC"`) is
 *  released instead of being swallowed (review 6286755333 P2). */
function isAssignmentListKey(key: string, parts: string[] = normalizeKeyParts(key)): boolean {
  if (isCookieFamilyKey(key, parts)) return true;
  if (parts.includes('ids') || parts.includes('sids')) return true;
  if (parts.some(part => cookieSessionIdPluralSegments.has(part))) return true;
  for (let i = 0; i < parts.length; i++) {
    // `sessionIDs` normalizes to session/id/s; `sidS` style to sid/s;
    // `JSESSIONIDs` normalizes to jsessionid/s.
    if ((parts[i] === 'id' || parts[i] === 'sid' || cookieSessionIdSegments.has(parts[i]!)) && parts[i + 1] === 's') {
      return true;
    }
  }
  // Explicit `…IdList` / `…SidList` carriers (`sessionIdList`,
  // `requestSidList`) are comma lists too. Gate on the trusted session/SID
  // id-list classification so a bare non-credential `idList` is untouched and
  // a singular `sessionId` (no `list` tail) stays scalar (review 6287726902).
  if (parts[parts.length - 1] === 'list' && isIdListKey(key, parts)) return true;
  return parts.some(compactPartIsPluralSessionId);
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
  if (key.length > 128) return false;
  // Normalize transport wrappers ONCE while preserving case: dotted paths become
  // underscore separators and leading/trailing underscore wrappers are removed
  // (`_ASPSESSIONIDQSTQBSCD_` -> `ASPSESSIONIDQSTQBSCD`). Segment normalization
  // already ignores wrappers, but the case-sensitive canonical-ASP rule and the
  // shared classifier's anchored feature-key exemption need the same inner
  // spelling, otherwise a wrapper makes one rule see the key and another not.
  const unwrapped = (key.includes('.') ? key.replace(/\./g, '_') : key).replace(/^_+|_+$/g, '');
  return sensitiveKey.test(key)
    || sensitiveKey.test(unwrapped)
    || isCanonicalAspSessionCookieName(unwrapped)
    || isSecretIdentifier(unwrapped)
    || hasTraceSecretSegment(key);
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
  if (authPrefix.test(head)) {
    let end = scan(text, start, /\s/);
    while (end < text.length && authChar.test(text[end]!)) {
      if (text[end] === '\\') {
        let bsEnd = end;
        while (bsEnd < text.length && text[bsEnd] === '\\') bsEnd++;
        const next = text[bsEnd];
        if (next === '"' || next === "'" || next === 'n' || next === 'r' || next === 't') break;
        end = bsEnd;
        continue;
      }
      end++;
    }
    return end;
  }
  const end = scan(text, start, tokenChar);
  if (!/^eyJ/i.test(head)) return end;
  if (text[end] !== '.') return -1;
  const payload = scan(text, end + 1, tokenChar);
  if (payload < end + 7 || text[payload] !== '.') return -1;
  const signature = scan(text, payload + 1, tokenChar);
  return signature >= payload + 5 ? signature : -1;
}

/** Unquoted scalar value run for a non-list sensitive assignment (password,
 *  apiKey, …). Mirrors the list scanner's sibling-vs-opaque boundary (review
 *  6286911314 P2-5): `&` only stops for a real `key=` sibling; raw `}`/`]`/`)`
 *  are opaque token characters and are consumed, while in JSON structural
 *  context `}`/`]` remain the closing delimiter; a comma stops only for a
 *  JSON-colon / quoted-assignment sibling. Whitespace, semicolon, quotes and
 *  markup/backtick still terminate the value. */
function scalarUnquotedEnd(text: string, start: number, jsonStructural: boolean): number {
  const n = text.length;
  let i = start;
  while (i < n) {
    const c = text[i]!;
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r'
      || c === ';' || c === '"' || c === "'" || c === '`'
      || c === '<' || c === '>') {
      return i;
    }
    if (c === '\\') {
      let bsEnd = i;
      while (bsEnd < n && text[bsEnd] === '\\') bsEnd++;
      const next = text[bsEnd];
      if (bsEnd - i === 1 && (next === 'n' || next === 'r' || next === 't')) return i;
      if (next === '"' || next === "'") return i;
      i = bsEnd;
      continue;
    }
    if (c === ',') {
      // Same scalar rule as the list scanner: stop only at a JSON-colon sibling
      // or a confidently QUOTED raw assignment (`after="P"`); a comma-glued
      // opaque suffix (`abc,SECRET`) is consumed fail-closed.
      if (commaIntroducesSibling(text, i, jsonStructural, false)) return i;
      i++;
      continue;
    }
    if (c === '&') {
      if (ampIntroducesSibling(text, i)) return i;
      i++;
      continue;
    }
    if (c === '}' || c === ']') {
      if (jsonStructural) return i;
      i++;
      continue;
    }
    if (c === ')') {
      // Raw opaque token char (`abc)SECRET`); align with the list path.
      i++;
      continue;
    }
    i++;
  }
  return i;
}

function assignmentEnd(text: string, start: number, opts: { jsonStructural?: boolean } = {}): number {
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
  return scalarUnquotedEnd(text, start, opts.jsonStructural === true);
}

/** Whether a quote at `quoteIndex` sits at a value boundary (JSON structural
 *  punctuation / an outer wrapper quote / line end). Used only to confirm an
 *  extended backslash-run candidate that may be a trailing-content-backslash
 *  closer rather than a deeper inner quote. */
function atQuotedValueEnd(text: string, quoteIndex: number): boolean {
  let j = quoteIndex + 1;
  while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++;
  if (j >= text.length) return true;
  const c = text[j]!;
  return c === '}' || c === ']' || c === ',' || c === ':' || c === '"' || c === "'" || c === '\n' || c === '\r';
}

/** End of an escaped-quoted value in (possibly multi-layer) serialized JSON.
 *  `start` is just after the opening `\quote`. The closing delimiter is a
 *  quote preceded by the same number of consecutive backslashes as the opener;
 *  an inner content quote sits one escaping layer deeper (more backslashes),
 *  e.g. double-stringified `SECRET"X` renders the inner quote as `\\\"`.
 *
 *  A value whose CONTENT ends in a backslash adds `2 * (openRun + 1)`
 *  backslashes per trailing content backslash directly before the closing
 *  delimiter (step 2 at layer 0, 4 at layer 1, 8 at layer 2, 16 at layer 3),
 *  whereas a deeper inner quote adds `openRun + 1` (half a step) and is
 *  never congruent. That extended candidate is accepted only when it is also
 *  at a structural value boundary, and returns `i - openRun` so trailing
 *  content backslashes are scrubbed while the closing delimiter survives. Linear. */
function escapedQuotedValueEnd(text: string, start: number, quote: string, openRun: number): number {
  const contentStep = 2 * (openRun + 1);
  let i = start;
  while (i < text.length) {
    if (text[i] === quote) {
      let runStart = i;
      while (runStart > 0 && text[runStart - 1] === '\\') runStart--;
      const run = i - runStart;
      if (run === openRun) return i - openRun; // matching-layer closing delimiter
      if (run > openRun && (run - openRun) % contentStep === 0 && atQuotedValueEnd(text, i)) {
        return i - openRun; // trailing content backslash(es) before the real closer
      }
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

/** End of a multi-line structured array/object value starting at `[` or `{`.
 *  Quote/comment/template-aware bracket matching so a brace inside a string,
 *  a `//` line comment, a block comment or a backtick template does not close
 *  the structure early. Braces inside a template dollar-brace expression still
 *  count (the expression returns to template mode on its matching close).
 *  Returns -1 when `start` is not an opening bracket; an unbalanced or
 *  unparseable structure runs to EOF (fail closed) so no nested secret survives. */
function structuredValueEnd(text: string, start: number): number {
  const open = text[start];
  if (open !== '[' && open !== '{') return -1;
  const n = text.length;
  // Bracket stack; `tplExpr` marks a `{` opened by a template `${`.
  const stack: Array<{ ch: string; tplExpr: boolean }> = [{ ch: open, tplExpr: false }];
  let mode: 'code' | 'sq' | 'dq' | 'line' | 'block' | 'tpl' | 'regex' = 'code';
  // Last significant code char, used to tell a regex literal (`= /}/`) from
  // division (`a / b`).
  let prevSig = '';
  // Forward token tracking so a regex-introducing keyword stays in scope across
  // whitespace/comments (`return /*c*/ /}/`, review 6287949430). `lastWord` is
  // the most recent completed identifier; `lastWordAfterDot` marks a property
  // access (`obj.in / 2` stays division).
  let word = '';
  let lastWord = '';
  let wordAfterDot = false;
  let lastWordAfterDot = false;
  let dotPending = false;
  // Kind of each open paren: true for a control-statement condition
  // (`if/while/for/switch/catch/with (`), false for a call/grouping paren.
  // A regex statement may follow a control `)` (`if (ok) /re/.test(x)`), but a
  // call/grouping `)` still precedes division (`foo() / 2`, `(a+b) / 2`).
  const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'switch', 'catch', 'with']);
  const parenControl: boolean[] = [];
  let lastCloseParenControl = false;
  for (let i = start + 1; i < n; i++) {
    const c = text[i]!;
    if (mode === 'sq' || mode === 'dq') {
      if (c === '\\') { i++; continue; }
      if (c === (mode === 'sq' ? "'" : '"')) {
        mode = 'code'; prevSig = c;
        // A completed literal is an operand and consumes any pending keyword
        // context (`typeof "x" / 2` is division, not regex) (review 6289421583).
        word = ''; lastWord = ''; lastWordAfterDot = false; dotPending = false;
      }
      continue;
    }
    if (mode === 'line') {
      if (c === '\n' || c === '\r') mode = 'code';
      continue;
    }
    if (mode === 'block') {
      if (c === '*' && text[i + 1] === '/') { mode = 'code'; i++; }
      continue;
    }
    if (mode === 'regex') {
      if (c === '\\') { i++; continue; }
      if (c === '[') { let k = i + 1; while (k < n && text[k] !== ']') { if (text[k] === '\\') k++; k++; } i = k; continue; }
      if (c === '/') {
        mode = 'code';
        // Consume regex flags.
        let k = i + 1;
        while (k < n && /[a-z]/i.test(text[k]!)) k++;
        i = k - 1;
        prevSig = '/';
      }
      continue;
    }
    if (mode === 'tpl') {
      if (c === '\\') { i++; continue; }
      if (c === '`') {
        mode = 'code'; prevSig = '`';
        word = ''; lastWord = ''; lastWordAfterDot = false; dotPending = false;
        continue;
      }
      if (c === '$' && text[i + 1] === '{') {
        stack.push({ ch: '{', tplExpr: true });
        mode = 'code';
        i++;
      }
      continue;
    }
    // code — track the current identifier token (strings/comments are in other
    // modes and never update this, so a keyword survives intervening comments).
    if (/[A-Za-z0-9_$]/.test(c)) {
      if (word === '') wordAfterDot = dotPending;
      word += c;
    } else {
      if (word !== '') { lastWord = word; lastWordAfterDot = wordAfterDot; word = ''; }
      if (c === '.') dotPending = true;
      else if (!/\s/.test(c)) dotPending = false;
    }
    if (c === '/' && text[i + 1] === '/') { mode = 'line'; i++; continue; }
    if (c === '/' && text[i + 1] === '*') { mode = 'block'; i++; continue; }
    if (c === '/' && (regexCanStart(prevSig)
      || (REGEX_INTRODUCING_KEYWORDS.has(lastWord) && !lastWordAfterDot)
      || (prevSig === ')' && lastCloseParenControl))) {
      mode = 'regex';
      continue;
    }
    if (c === "'") { mode = 'sq'; prevSig = c; continue; }
    if (c === '"') { mode = 'dq'; prevSig = c; continue; }
    if (c === '`') { mode = 'tpl'; continue; }
    if (c === '[' || c === '{') { stack.push({ ch: c, tplExpr: false }); prevSig = c; continue; }
    if (c === ']' || c === '}') {
      const top = stack[stack.length - 1];
      if (!top || (c === ']' && top.ch !== '[') || (c === '}' && top.ch !== '{')) return n;
      stack.pop();
      // Closing a template `${...}` expression returns to template literal mode.
      if (top.tplExpr) mode = 'tpl';
      if (stack.length === 0) return i + 1;
      prevSig = c;
      continue;
    }
    if (c === '(') parenControl.push(CONTROL_PAREN_KEYWORDS.has(lastWord) && !lastWordAfterDot);
    if (c === ')') lastCloseParenControl = parenControl.pop() ?? false;
    if (!/\s/.test(c)) prevSig = c;
  }
  return n; // unbalanced/unclosed -> consume to EOF
}

/** Keywords after which a `/` starts a regex literal rather than division.
 *  These introduce an expression position, so `return /}/` is a regex while
 *  `return a / b` keeps `/` as division (the immediately preceding token is
 *  `a`, not the keyword). */
const REGEX_INTRODUCING_KEYWORDS = new Set([
  'return', 'throw', 'typeof', 'instanceof', 'case', 'in', 'of',
  'delete', 'void', 'yield', 'await', 'new', 'else', 'do', 'extends',
]);

/** Whether a `/` after `prevSig` begins a regex literal rather than division.
 *  A regex starts after an operator/punctuation/keyword position; after an
 *  identifier, digit or closing bracket it is division. The keyword case is
 *  handled separately via `REGEX_INTRODUCING_KEYWORDS` + the forward-tracked
 *  previous word, which stays correct across comments and inside strings. */
function regexCanStart(prevSig: string): boolean {
  if (prevSig === '') return true;
  // A completed identifier/digit, closing bracket/paren, or a finished string
  // /template literal is an operand, so a following `/` is division
  // (`"x" / 2`, `'y' / 2`, `` `z` / 2 ``) rather than a regex (review 6289133555).
  return !/[A-Za-z0-9_$\])"'`]/.test(prevSig);
}

/** Whether a comma at `commaIndex` separates a sibling rather than a list item.
 *  In JSON structural context (quoted JSON key + `:`) a following `key:` is a
 *  sibling. In raw `key=value` context the decision is bound to the CURRENT
 *  key's list/scalar semantics: for an assignment-list carrier
 *  (`sessionIds`, Cookie family) every assignment-shaped item is a member
 *  regardless of quoting (`two="SECRET"` / `two=SECRET`); for a scalar key
 *  only a QUOTED assignment is a confident sibling (`after="PUBLIC"`), while an
 *  unquoted assignment stays fail-closed. A bare comma item (`one,two`) is a
 *  list continuation in either case. Optional backslashes cover escaped JSON. */
const RAW_ASSIGN_SHAPE_RE = /^\s*\\?["']?[A-Za-z_][\w.\-]*\\?["']?\s*=/;
const RAW_QUOTED_ASSIGN_RE = /^\s*\\?["']?[A-Za-z_][\w.\-]*\\?["']?\s*=\s*\\?["']/;

/** Whether a JSON object key starts at `pos` and is followed by `:`. Quoted
 *  keys scan strictly to the FIRST closing quote at the same escaping layer as
 *  the opener (`openRun === 0` via `findUnescapedQuote`, `openRun > 0` via
 *  `escapedQuotedValueEnd`), then check only whether the immediately following
 *  non-whitespace char is `:`. Never scans past the current string, preventing
 *  both O(n²) DoS on quoted lists and premature sibling splits that leak later
 *  list items. Keys may contain spaces/punctuation and escaped inner quotes
 *  across serialization layers (`"api\"key":`, `\"api\\\"key\":`, etc.). */
function jsonKeyIntroducesColonAt(text: string, pos: number): boolean {
  const n = text.length;
  let i = pos;
  while (i < n && /\s/.test(text[i]!)) i++;
  const bsStart = i;
  while (i < n && text[i] === '\\') i++;
  const openRun = i - bsStart;
  const q = text[i];
  if (q === '"' || q === "'") {
    let closeQuote: number;
    if (openRun === 0) {
      closeQuote = findUnescapedQuote(text, i + 1, q);
      if (closeQuote === -1) return false;
    } else {
      const closeRunStart = escapedQuotedValueEnd(text, i + 1, q, openRun);
      if (closeRunStart >= n) return false;
      closeQuote = closeRunStart + openRun;
    }
    let j = closeQuote + 1;
    while (j < n && /\s/.test(text[j]!)) j++;
    return text[j] === ':';
  }
  if (openRun > 0) return false;
  const ident = /^[A-Za-z_][\w.\-]*/.exec(text.slice(i, i + 128));
  if (!ident) return false;
  i += ident[0].length;
  while (i < n && /\s/.test(text[i]!)) i++;
  return text[i] === ':';
}

function commaIntroducesSibling(
  text: string,
  commaIndex: number,
  jsonStructural: boolean,
  assignmentList: boolean,
): boolean {
  const head = text.slice(commaIndex + 1, commaIndex + 1 + 160);
  // Scan the real text (no 160 cap) so a long whitespace run before the next
  // JSON key does not hide the sibling (review 6289133555).
  if (jsonStructural) return jsonKeyIntroducesColonAt(text, commaIndex + 1);
  // A non-assignment comma item (`two`, `opaque`) is always a list member.
  if (!RAW_ASSIGN_SHAPE_RE.test(head)) return false;
  // List-valued current key: assignment-shaped items are members, quoted or not.
  if (assignmentList) return false;
  // Scalar key: a quoted value is the confident sibling boundary; an unquoted
  // assignment is ambiguous and is consumed fail-closed.
  return RAW_QUOTED_ASSIGN_RE.test(head);
}

/** Whether `&` at `ampIndex` starts a real query/form sibling field
 *  (`&user=alice`) rather than an opaque token char (`&SECRET`). */
function ampIntroducesSibling(text: string, ampIndex: number): boolean {
  return /^&[A-Za-z_][\w.\-]*\s*=/.test(text.slice(ampIndex, ampIndex + 80));
}

/** Whether a line break at `br` is a list continuation: the next line is
 *  obs-fold indented, or the last token before the break ends with a comma/
 *  semicolon (a trailing list delimiter). */
function listBreakContinues(text: string, br: number): boolean {
  let j = br - 1;
  while (j >= 0 && (text[j] === ' ' || text[j] === '\t')) j--;
  if (j >= 0 && (text[j] === ',' || text[j] === ';')) return true;
  const after = br + (text[br] === '\r' && text[br + 1] === '\n' ? 2 : 1);
  return after < text.length && (text[after] === ' ' || text[after] === '\t');
}

/** Return the index of the closing quote for a quoted item starting at `i`
 *  (quote at `i`), or -1 when the quote is unclosed. Escape-aware. */
function skipQuotedItem(text: string, i: number): number {
  const n = text.length;
  const q = text[i]!;
  i++;
  while (i < n) {
    const c = text[i]!;
    if (c === '\\') { i += 2; continue; }
    if (c === q) return i;
    i++;
  }
  return -1;
}

/** End of a separator-delimited list value (cookie ';'-pairs, comma ID lists),
 *  starting at the first item (which may be quoted). Linear and newline-aware
 *  (LF/CRLF/CR). Continues across a line break only when the prior item ended
 *  with a trailing `,`/`;` or the next line is indented (obs-fold). A scalar
 *  with no list delimiter ends at its first whitespace, so adjacent public
 *  fields (`sessionId=abc user=alice`) are preserved. When `jsonStructural` is
 *  set (a quoted JSON key followed by `:`), `}`/`]` also terminate so a numeric
 *  JSON scalar keeps its closing brace; in raw `=` context those chars may be
 *  part of an opaque token (`abc)SECRET`) and are consumed. Returns the
 *  exclusive end offset. */
function listValueEnd(
  text: string,
  start: number,
  opts: { jsonStructural?: boolean; assignmentList?: boolean } = {},
): number {
  const n = text.length;
  const jsonStructural = opts.jsonStructural === true;
  const assignmentList = opts.assignmentList === true;
  let i = start;
  while (i < n) {
    while (i < n && (text[i] === ' ' || text[i] === '\t')) i++;
    if (i >= n) return n;
    if (text[i] === '\n' || text[i] === '\r') {
      if (!listBreakContinues(text, i)) return i;
      i += text[i] === '\r' && text[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    if (text[i] === '"' || text[i] === "'") {
      const closeQuote = skipQuotedItem(text, i);
      if (closeQuote === -1) return n; // unclosed quote -> fail closed to EOF
      i = closeQuote + 1;
      while (i < n && (text[i] === ' ' || text[i] === '\t')) i++;
      if (text[i] === ';') { i++; continue; }
      if (text[i] === ',') {
        // A comma introducing a sibling ends this value (context-dependent).
        if (commaIntroducesSibling(text, i, jsonStructural, assignmentList)) return closeQuote;
        i++; continue;
      }
      if (text[i] === '\n' || text[i] === '\r') {
        if (listBreakContinues(text, i)) { i += text[i] === '\r' && text[i + 1] === '\n' ? 2 : 1; continue; }
      }
      // Lone quoted scalar: end before its closing quote so the delimiter is kept.
      return closeQuote;
    }
    // Unquoted item: run until a delimiter / horizontal ws / line break. JSON
    // structural closers only stop in quoted-JSON-key context. `&` stops only
    // when it starts a real `key=` sibling; otherwise it is an opaque token char.
    while (i < n) {
      const c = text[i]!;
      if (c === ',' || c === ';' || c === ' ' || c === '\t' || c === '\n' || c === '\r') break;
      if (c === '\\') {
        let bsEnd = i;
        while (bsEnd < n && text[bsEnd] === '\\') bsEnd++;
        const next = text[bsEnd];
        if (bsEnd - i === 1 && (next === 'n' || next === 'r' || next === 't')) break;
        i = bsEnd;
        continue;
      }
      if (c === '&' && ampIntroducesSibling(text, i)) break;
      if (jsonStructural && (c === '}' || c === ']')) break;
      i++;
    }
    if (i >= n) return n;
    const c = text[i]!;
    if (c === '&' || c === '\\') return i; // `&user=alice` or serialized `\n`/`\r`/`\t` boundary
    if (c === ';') { i++; continue; }
    if (c === ',') {
      // Sibling after a scalar (`null,"after":…` / `one,after="P"`): stop only
      // when the context-specific sibling shape matches.
      if (commaIntroducesSibling(text, i, jsonStructural, assignmentList)) return i;
      i++; continue;
    }
    if (c === ' ' || c === '\t') {
      // A bare whitespace-separated token (no list delimiter) ends the value;
      // return at the whitespace so the following public field is preserved.
      return i;
    }
    // Line break without a trailing delimiter / indentation ends the list.
    if (listBreakContinues(text, i)) {
      i += c === '\r' && text[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    return i;
  }
  return i;
}

const MAX_URL_SCRUB_DEPTH = 2;

function scrub(text: string, includeUrls: boolean, depth = 0): string {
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
      substitute = scrubUrl(text.slice(start, end), head.length, depth);
    } else if (match[1] || match[2]) {
      let keyName = match[1] ?? match[2]!;
      // A serialized line-break/tab escape glues its trailing letter to the key:
      // raw `\nsessionId=` / `\tsessionId=` is matched as `nsessionId`/`tsessionId`.
      // Strip that escape letter for classification only; the verbatim prefix preserves it.
      if (match[2] !== undefined && keyName.length > 1 && isEscapedBreakLetter(text, match.index)) {
        keyName = keyName.slice(1);
      }
      if (!isTraceSecretKey(keyName)) continue;
      // Whitespace around the separator may span LF/CRLF (folded headers, pretty
      // JSON); use \s so a value on the next line is still redacted.
      start = scan(text, matches.lastIndex, /\s/);
      const sepChar = text[start];
      if (sepChar === '=' || sepChar === ':') start = scan(text, start + 1, /\s/);
      else if (start === matches.lastIndex || !match[1]) continue;
      // A quoted JSON key with a ':' separator is a real structural context: a
      // trailing `}`/`]` closes the enclosing JSON and must survive, and an
      // unquoted scalar value gets a balanced quoted placeholder so the result
      // still parses. A raw `key=value` token may contain those chars opaquely
      // (`abc)SECRET`). Detect the key quote across both capture branches
      // (dash-prefixed JSON keys such as `"--sessionId":123` go through match[1]).
      let keyQuote = '';
      let keyQuoteIdx = -1;
      if (match[2] !== undefined && (head[0] === '"' || head[0] === "'")) {
        keyQuote = head[0]!;
        keyQuoteIdx = match.index;
      } else if (match[1] !== undefined && (text[match.index - 1] === '"' || text[match.index - 1] === "'")) {
        keyQuote = text[match.index - 1]!;
        keyQuoteIdx = match.index - 1;
      }
      // Count the full backslash run immediately before the key's opening quote
      // (0 = plain JSON, 1 = 2x stringify `\"`, 3 = 3x stringify `\\\"`, ...).
      let keyQuoteRun = 0;
      if (keyQuoteIdx > 0) {
        let bi = keyQuoteIdx - 1;
        while (bi >= 0 && text[bi] === '\\') { keyQuoteRun++; bi--; }
      }
      const jsonStructural = keyQuote !== '' && sepChar === ':';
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
      // In JSON structural context an unquoted scalar (number/bool/null) is
      // replaced with a balanced quoted placeholder so the output still parses.
      // Emit the exact escaping layer's backslash count so multi-layer JSON stays parseable.
      if (jsonStructural && !quoted) {
        const escapedDelim = '\\'.repeat(keyQuoteRun) + '"';
        substitute = escapedDelim + redacted + escapedDelim;
      }
      // Cookie values carry ';'-pairs and ID lists carry commas; span the whole
      // run so a later item cannot survive. Quoted values end at their quote.
      const assignmentList = isAssignmentListKey(keyName);
      if (escapedQuote) {
        end = escapedQuotedValueEnd(text, start, escapedQuote, openRun);
      } else if (!quoted) {
        // A multi-line structured object/array (`password={...}`,
        // `sessionIds=[...]`) balances to its matching close first, for every
        // classified secret key. Otherwise cookie/id lists use the precise list
        // scanner; a plain scalar uses the normal run.
        const structured = structuredValueEnd(text, start);
        if (structured >= 0) end = structured;
        else if (valueSpansList(keyName)) end = listValueEnd(text, start, { jsonStructural, assignmentList });
        else end = assignmentEnd(text, start, { jsonStructural });
      } else if (valueSpansList(keyName)) {
        // Plain-quoted cookie/id list (`"a", "b"` / `"x"; y=z`): scan all
        // items, honoring JSON-colon sibling boundaries when in JSON context.
        end = listValueEnd(text, start, { jsonStructural, assignmentList });
      } else {
        end = assignmentEnd(text, start, { jsonStructural });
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

/** Bounded multi-round URL query decoding (stops as soon as output stabilizes)
 *  so doubly/triply percent-encoded secret keys and values cannot bypass detection. */
function decodeQueryDeep(value: string, maxRounds = 3): string {
  let current = value;
  for (let round = 0; round < maxRounds; round++) {
    const next = decodeQuery(current);
    if (next === current) break;
    current = next;
  }
  return current;
}

function scrubTextPipeline(value: string, depth: number): string {
  const escapedPemScrubbed = scrubEscapedPemBlocks(value);
  const pemScrubbed = scrubPemBlocks(escapedPemScrubbed);
  const cookieScrubbed = scrubCookieHeaders(pemScrubbed);
  const userInfoScrubbed = scrubUriUserInfo(cookieScrubbed);
  return scrub(userInfoScrubbed, depth < MAX_URL_SCRUB_DEPTH, depth);
}

function scrubUrl(url: string, schemeLength: number, depth = 0): string {
  const queryAt = url.indexOf('?');
  const fragmentAt = url.indexOf('#');
  const hasQuery = queryAt !== -1 && (fragmentAt === -1 || fragmentAt > queryAt);
  const pathEnd = hasQuery ? queryAt : fragmentAt === -1 ? url.length : fragmentAt;
  let path = url.slice(0, pathEnd);
  const authority = path.slice(schemeLength).split('/', 1)[0]!;
  const userInfoEnd = authority.lastIndexOf('@');
  if (userInfoEnd !== -1) path = path.slice(0, schemeLength) + redacted + path.slice(schemeLength + userInfoEnd);

  const containsSensitive = (candidate: string): boolean => {
    if (!candidate) return false;
    return scrubTextPipeline(candidate, depth + 1) !== candidate;
  };

  let fragment = '';
  if (fragmentAt !== -1) {
    const rawFragment = url.slice(fragmentAt);
    const fragmentBody = rawFragment.slice(1);
    if (fragmentBody === '') {
      fragment = rawFragment;
    } else {
      const decodedFragment = decodeQueryDeep(fragmentBody);
      fragment = (containsSensitive(fragmentBody)
        || (decodedFragment !== fragmentBody && containsSensitive(decodedFragment)))
        ? '#' + redacted
        : rawFragment;
    }
  }
  if (!hasQuery) return scrub(path, false, depth) + fragment;

  const query = url.slice(queryAt + 1, fragmentAt === -1 ? undefined : fragmentAt);
  const entries = query.split(/(&(?:amp;)?|\\u0026)/i).map((entry, index) => {
    if (index % 2) return entry;
    const equal = entry.indexOf('=');
    if (equal === -1) {
      if (!entry) return entry;
      const decoded = decodeQueryDeep(entry);
      const decodedEq = decoded.indexOf('=');
      const decodedKeySecret = decodedEq !== -1 && (
        isTraceSecretKey(decoded.slice(0, decodedEq))
        || (decoded.slice(0, decodedEq).toLowerCase() === 't' && decoded.slice(decodedEq + 1).length >= 8)
      );
      return (decodedKeySecret
        || containsSensitive(entry)
        || (decoded !== entry && containsSensitive(decoded)))
        ? redacted
        : entry;
    }
    const value = entry.slice(equal + 1);
    const key = decodeQueryDeep(entry.slice(0, equal));
    const decoded = decodeQueryDeep(value);
    const isSensitive = isTraceSecretKey(key)
      || (key.toLowerCase() === 't' && decoded.length >= 8)
      || (value !== '' && containsSensitive(value))
      || (decoded !== value && decoded !== '' && containsSensitive(decoded));
    return entry.slice(0, equal + 1) + (isSensitive ? redacted : value);
  });
  return scrub(path, false, depth) + '?' + entries.join('') + fragment;
}

export function scrubTraceArtifactText(value: string): string {
  return scrubTextPipeline(value, 0);
}

/** Index of the next unescaped `quote` at/after `from`, or -1. Backslash
 *  escapes the following char (so `\"` does not terminate a JSON string). */
function findUnescapedQuote(text: string, from: number, quote: string): number {
  const n = text.length;
  for (let i = from; i < n; i++) {
    if (text[i] === '\\') { i++; continue; }
    if (text[i] === quote) return i;
  }
  return -1;
}

/** Index of the backslash starting the first serialized line-break escape
 *  (`\n`/`\r`/`\r\n`) within `[from, limit)` whose backslash run has EXACTLY
 *  `expectedRun` backslashes (the layer of the Cookie-leading break). A literal
 *  backslash+n content is encoded with a doubled run and is therefore skipped.
 *  When `\r` is immediately followed by a same-layer `\n`, the obs-fold
 *  whitespace check advances past the entire `\r\n` pair (accepting raw space/
 *  tab as well as same-layer serialized `\t`). Returns -1. */
function firstSerializedLineEnd(
  text: string,
  from: number,
  expectedRun: number,
  limit: number = text.length,
): number {
  const n = Math.min(limit, text.length);
  for (let i = from; i < n; ) {
    if (text[i] !== '\\') { i++; continue; }
    let j = i;
    let run = 0;
    while (j < n && text[j] === '\\') { run++; j++; }
    if (j < n && (text[j] === 'n' || text[j] === 'r') && run === expectedRun) {
      let after = j + 1;
      if (text[j] === 'r') {
        let k = after;
        while (k < n && text[k] === '\\') k++;
        if (k - after === expectedRun && k < n && text[k] === 'n') {
          after = k + 1;
        }
      }
      if (after < n && (text[after] === ' ' || text[after] === '\t')) {
        i = after + 1;
        continue;
      }
      if (after < n && text[after] === '\\') {
        let tk = after;
        while (tk < n && text[tk] === '\\') tk++;
        if (tk - after === expectedRun && tk < n && text[tk] === 't') {
          i = tk + 1;
          continue;
        }
      }
      return i; // start of the matching run
    }
    i = j + 1; // skip run + letter
  }
  return -1;
}

/** Full backslash-run length immediately before the `n`/`r` at `nrIdx`. */
function backslashRunBefore(text: string, nrIdx: number): number {
  let k = nrIdx - 1;
  let run = 0;
  while (k >= 0 && text[k] === '\\') { run++; k--; }
  return run;
}

/** Build, in one linear pass, quote positions grouped by the length of the
 *  consecutive backslash run immediately before each quote (its escaping
 *  layer). Each inner array is sorted by position. This lets the Cookie scan
 *  locate an enclosing opener in O(log Q) instead of rescanning backward per
 *  Cookie (which was quadratic over many repeated Cookie headers). */
function buildQuoteRunIndex(text: string): Map<number, number[]> {
  const byRun = new Map<number, number[]>();
  let bs = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\\') { bs++; continue; }
    if (ch === '"' || ch === "'") {
      let arr = byRun.get(bs);
      if (!arr) { arr = []; byRun.set(bs, arr); }
      arr.push(i);
    }
    bs = 0;
  }
  return byRun;
}

/** Nearest quote index strictly before `pos` in a sorted position list. */
function nearestIndexBefore(sorted: number[], pos: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? sorted[lo - 1]! : -1;
}

function scrubCookieHeaders(text: string): string {
  if (!/(?:set-cookie|cookie)/i.test(text)) return text;
  // Linear scan for Cookie/Set-Cookie headers. Unlike a single regex this can
  // pair an escaped/quoted value across literal CR/LF (multi-line serialized
  // JSON), so the second cookie pair on a continuation line cannot survive.
  // The boundary also accepts a serialized line-break/tab escape (`\n`/`\r`/`\t`)
  // as the prefix: in JSON text `…"\nCookie: …` the trailing `n`/`r`/`t` glues
  // to Cookie and the plain `[^\w-]` boundary would miss it (review 6288448435 P5).
  const nameRe = /(^|[^\w-]|\\[nrt])(set-cookie|cookie)/gim;
  // Linear quote-run index for O(log Q) enclosing-opener lookup (avoids the
  // per-Cookie backward rescan that was quadratic over repeated headers).
  const quotesByRun = buildQuoteRunIndex(text);
  // Cache each enclosing string opener's closing boundary so repeated Cookie
  // headers inside one long serialized string stay strictly linear.
  const enclosingCloseCache = new Map<number, number>();
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = nameRe.exec(text))) {
    const prefix = m[1] ?? '';
    const name = m[2]!;
    const nameStart = m.index + prefix.length;
    const nameEnd = nameStart + name.length;
    // A quoted JSON object key (`{"Cookie":"…","after":…}`) is handled by the
    // generic assignment scrub with balanced quote/sibling boundaries; the
    // header-oriented cookie pass must not span the JSON comma into siblings.
    // Both plain (`"Cookie"`) and escaped (`\"Cookie\"`, `\\\"Cookie\\\"`, …)
    // key forms are skipped; the generic escaped-value scanner pairs the layer
    // delimiter and crosses literal newlines.
    const plainQuotedKey = (prefix === '"' || prefix === "'") && text[nameEnd] === prefix;
    let kqEnd = nameEnd;
    while (kqEnd < text.length && text[kqEnd] === '\\') kqEnd++;
    const escapedQuotedKey = kqEnd > nameEnd && (text[kqEnd] === '"' || text[kqEnd] === "'");
    if (plainQuotedKey || escapedQuotedKey) continue;
    let p = nameEnd;
    // Faithful to the old `(\\?["']?)` key-quote group: at most one backslash
    // then at most one quote immediately after the name.
    if (text[p] === '\\') p++;
    if (text[p] === '"' || text[p] === "'") p++;
    while (p < text.length && /\s/.test(text[p]!)) p++;
    if (text[p] !== ':' && text[p] !== '=') continue; // not a cookie assignment
    p++; // consume ':' / '='
    while (p < text.length && (text[p] === ' ' || text[p] === '\t')) p++;
    // A value on the next physical line (`Cookie:\nSECRET`) is left to the
    // generic assignment scanner, which already crosses newlines; emitting an
    // empty redaction here would strand the real value on the following line.
    if (p < text.length && (text[p] === '\n' || text[p] === '\r')) continue;
    const valueStart = p;
    // The Cookie text occurs inside a quoted JSON/array string value
    // (`{"header":"Cookie: a=b",…}` / `["Cookie: a=b", …]`): bound the redaction
    // to the enclosing string's closing quote so the quote and siblings survive.
    // When a serialized `\n`/`\r`/`\t` sits between the opening quote and Cookie,
    // the regex prefix is the two-char escape; recover the enclosing quote by
    // scanning back (review 6288448435 P5).
    const directQuote = (prefix === '"' || prefix === "'") ? prefix : null;
    // A serialized line-break/tab prefix: the char before Cookie is n/r/t; count
    // its full backslash run (1 = single layer `\n`, 2 = double `\\n`).
    let prefixRun = 0;
    const nrIdx = nameStart - 1;
    if (!directQuote && (text[nrIdx] === 'n' || text[nrIdx] === 'r' || text[nrIdx] === 't')) {
      prefixRun = backslashRunBefore(text, nrIdx);
    }
    const escapePrefix = prefixRun > 0;
    // The enclosing value opener carries backslash run `prefixRun - 1` at the
    // same layer; locate it by scanning back (it may be far before the Cookie
    // when other headers precede it) (review 6289421583 P2).
    let enclosingQuote: string | null = null;
    let enclosingOpenRun = 0;
    let enclosingOpenIdx = -1;
    if (escapePrefix) {
      const runStart = nrIdx - prefixRun; // first backslash of the newline run
      const openRun = prefixRun - 1;
      const runQuotes = quotesByRun.get(openRun);
      const qIdx = runQuotes ? nearestIndexBefore(runQuotes, runStart) : -1;
      if (qIdx >= 0) {
        enclosingQuote = text[qIdx]!;
        enclosingOpenIdx = qIdx;
        enclosingOpenRun = openRun;
      }
    }
    const stringQuote = directQuote ?? enclosingQuote;
    const insideString = !!stringQuote && !plainQuotedKey && !escapedQuotedKey;

    let valueEnd: number;
    if (insideString) {
      if (escapePrefix) {
        // Compute the enclosing string's closing delimiter first and pass it as
        // an upper bound to `firstSerializedLineEnd` so a Cookie at the end of
        // one JSON string field cannot scan into a later field's `\n` and
        // corrupt the enclosing JSON structure.
        let closeLimit = enclosingCloseCache.get(enclosingOpenIdx);
        if (closeLimit === undefined) {
          if (enclosingOpenRun === 0) {
            const close = findUnescapedQuote(text, enclosingOpenIdx + 1, stringQuote!);
            closeLimit = close === -1 ? text.length : close;
          } else {
            const runStart = escapedQuotedValueEnd(text, enclosingOpenIdx + 1, stringQuote!, enclosingOpenRun);
            closeLimit = runStart >= text.length ? text.length : runStart;
          }
          enclosingCloseCache.set(enclosingOpenIdx, closeLimit);
        }
        if (closeLimit < valueStart) {
          if (enclosingOpenRun === 0) {
            const close = findUnescapedQuote(text, valueStart, stringQuote!);
            closeLimit = close === -1 ? text.length : close;
          } else {
            const runStart = escapedQuotedValueEnd(text, valueStart, stringQuote!, enclosingOpenRun);
            closeLimit = runStart >= text.length ? text.length : runStart;
          }
        }
        // Bound at a same-layer line break within the enclosing string so a
        // following header survives; literal backslash-n content has a doubled
        // run and is not matched.
        const lineEnd = firstSerializedLineEnd(text, valueStart, prefixRun, closeLimit);
        valueEnd = lineEnd !== -1 ? lineEnd : closeLimit;
      } else {
      // Pair the enclosing string's close at the SAME escaping layer as its
      // opening quote. For a direct-quote match m.index is the quote; for an
      // escape-prefix match m.index is the backslash of `\n` and the opener is
      // just before it (openRun stays 0).
      let openRun = 0;
      let bi = m.index - 1;
      while (bi >= 0 && text[bi] === '\\') { openRun++; bi--; }
      if (openRun === 0) {
        // Plain (single-layer) quoted string: the first quote not escaped by a
        // preceding backslash is the close.
        const close = findUnescapedQuote(text, valueStart, stringQuote!);
        valueEnd = close === -1 ? text.length : close; // exclusive; keep the quote
      } else {
        // Serialized (double+ JSON.stringify) string: the opener quote is
        // backslash-escaped, and findUnescapedQuote would skip the inner closing
        // `\"` too and run to the outer quote, swallowing siblings/structure
        // (review 6286911314 P2-3). Match the close by backslash-run layer.
        const runStart = escapedQuotedValueEnd(text, m.index + 1, stringQuote!, openRun);
        if (runStart >= text.length) {
          valueEnd = text.length; // unclosed layer -> fail closed to EOF
        } else {
          // Start the retained suffix at the first closing backslash so the whole
          // delimiter (`\"` / `\\\"` …) is preserved; the emit kept the opener.
          valueEnd = runStart;
        }
      }
      }
    } else {
    let bs = 0;
    let q = valueStart;
    while (q < text.length && text[q] === '\\') { bs++; q++; }
    if (text[q] === '"' || text[q] === "'") {
      if (bs === 0) {
        // Plain quoted cookie/list value: use the list scanner so a following
        // `;`/`,` item or trailing-delimiter continuation is also covered.
        valueEnd = listValueEnd(text, valueStart, { assignmentList: true });
      } else {
        // Escaped-quoted (serialized JSON) value: pair the layer delimiter across
        // newlines. `escapedQuotedValueEnd` returns the closing backslash run.
        const runStart = escapedQuotedValueEnd(text, q + 1, text[q]!, bs);
        if (runStart >= text.length) valueEnd = text.length;
        else {
          let qi = runStart;
          while (qi < text.length && text[qi] === '\\') qi++;
          valueEnd = qi + 1; // consume the closing quote too
        }
      }
    } else {
      // Unquoted value: a structured `{...}`/`[...]` body balances across
      // lines first; otherwise end-of-line + obs-fold list spanning.
      const structured = structuredValueEnd(text, valueStart);
      valueEnd = structured >= 0 ? structured : listValueEnd(text, valueStart, { assignmentList: true });
    }
    }

    if (insideString) {
      // Drop the whole `Cookie: value` text (including the Cookie word) so the
      // generic pass cannot re-match it, while keeping the enclosing quote
      // `prefix` and the closing quote at valueEnd.
      out += text.slice(last, m.index) + prefix + redacted;
    } else {
      out += text.slice(last, m.index) + prefix + name + text.slice(nameEnd, valueStart) + redacted;
    }
    last = valueEnd;
    nameRe.lastIndex = Math.max(nameRe.lastIndex, valueEnd);
  }
  return last === 0 ? text : out + text.slice(last);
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

/** A boundary-valid PEM label occurrence. `start` is the first label char;
 *  `end` is exclusive just after KEY (or the label word). Only labels whose
 *  edges are non-alphanumeric (or line start/end) are recorded, so base64
 *  substrings such as `CCCPRIVATEKEYAAA` or `PUBLICFOO` are NOT labels. */
interface LabelEvent {
  kind: 'private' | 'public' | 'cert' | 'pgp';
  start: number;
  end: number;
  line: number;
  /** PRIVATE/PUBLIC with a completing KEY. */
  complete: boolean;
  /** KEY is the last alnum on its line or is dash-closed. */
  eligible: boolean;
  closed: boolean;
  /** Assembled across a line break (PRIVATE at line end + KEY next line). */
  cross: boolean;
}

/** An unresolved PRIVATE/PGP prefix that may be a truncated declaration. */
interface TruncPrefix {
  start: number;
  line: number;
  /** Budget (lines/chars) exhausted before KEY; otherwise EOF/barrier. */
  cap: boolean;
}

interface PemIndex {
  lineStarts: ReadonlyArray<number>;
  dashRuns: ReadonlyArray<readonly [number, number]>;
  /** Every BEGIN/END keyword start, sorted (candidate barriers). */
  keywordOffsets: ReadonlyArray<number>;
  /** BEGIN/END keyword starts that lie on a real marker line (dash-led /
   *  dash-adjacent). Excludes keyword substrings glued inside base64 tokens
   *  such as `AAABEGINCCC` / `AAABENDCCC`, which must not act as barriers. */
  structuralKeywordOffsets: ReadonlyArray<number>;
  /** Keyword starts that are not alnum-glued on BOTH sides. Excludes a keyword
   *  embedded inside a base64-looking token (`AAABENDCCC`, `AAABEGINCCC`) while
   *  keeping real bare markers and single-side glue (`XBEGIN …`), which still
   *  participate in candidate anchoring (review 6288148355 P4). */
  boundaryKeywordOffsets: ReadonlyArray<number>;
  /** Boundary-valid label events sorted by `start`. */
  events: ReadonlyArray<LabelEvent>;
  /** Unresolved private/pgp prefixes sorted by `start`. */
  trunc: ReadonlyArray<TruncPrefix>;
  markerLines: ReadonlySet<number>;
  /** Lines carrying structural label evidence or any dash run. */
  lineStructural: ReadonlySet<number>;
  /** Last alphanumeric offset per line (-1 when none). */
  lineLastAlnum: ReadonlyArray<number>;
}

/** Word/boundary-aware PEM label matcher. The optional KEY is joined only by
 *  whitespace / `_` / `.` / `-` (never alphanumerics), so alnum-glued base64
 *  tokens (`PRIVATEKEYAAA`, `PUBLICFOO`, `CERTAIN`) fail the edge lookarounds.
 *  The edge class also excludes base64 alphabet chars `/`, `+`, `=` so a
 *  slash-delimited base64 token such as `/BEGIN/CERT/` is not read as a label
 *  (slashes are never PEM label separators). `g`/`i`; reset lastIndex per line. */
const PEM_LABEL_RE = /(?:^|[^A-Za-z0-9+/=])(PRIVATE(?:[\s_.\-]*KEY)?|PUBLIC(?:[\s_.\-]*KEY)?|CERTIFICATE|CERT|PGP|RSA|DSA)(?![A-Za-z0-9+/=])/gi;

/** Strong two-word phrase with a REQUIRED separator between PRIVATE/PUBLIC and
 *  KEY. A separator (esp. whitespace) cannot occur in compact base64, so the
 *  leading edge may be any glue char incl `/ + =` or alnum (`XBEGIN /PRIVATE
 *  KEY`, `+PRIVATE KEY`). This is the permissive counterpart to the strict
 *  PEM_LABEL_RE that rejects slash-embedded single words like `/BEGIN/CERT/`. */
const STRONG_PHRASE_RE = /(PRIVATE|PUBLIC)[\s_.\-]+KEY(?![A-Za-z0-9])/gi;

const CROSS_MAX_LINES = 8;
const CROSS_MAX_CHARS = 2048;

function isAsciiLetter(c: string | undefined): boolean {
  return c !== undefined && ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z'));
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
  // NOTE: do NOT blanket-return on an arbitrary `---` substring. A line such as
  // `AAABENDCCC---` contains an END inside a base64-looking token and a dash
  // run glued to the token tail, neither adjacent to the keyword; treating it as
  // a marker forged a barrier that hid a deeper PRIVATE KEY event
  // (review 6288148355 P5). Only a keyword adjacent (modulo spaces/tabs) to a
  // >=2 dash lead/closing run is a real marker, checked below.
  // Only 1-2 dash runs: require direct adjacency across spaces/tabs.
  const keywords: string[] = [];
  if (hasBegin) keywords.push('BEGIN');
  if (hasEnd) keywords.push('END');
  for (const keyword of keywords) {
    let from = 0;
    let at: number;
    while ((at = upper.indexOf(keyword, from)) !== -1) {
      // Lead-dash form: `--…BEGIN` (spaces/tabs between run and keyword allowed).
      let i = at;
      while (i > 0 && (rawLine[i - 1] === ' ' || rawLine[i - 1] === '\t')) i--;
      if (i >= 2 && rawLine[i - 1] === '-' && rawLine[i - 2] === '-') {
        // The dash run must start at a token boundary, not be glued to a prefix
        // (`X-----BEGIN`); walk to the run start and check its predecessor.
        let d = i - 1;
        while (d > 0 && rawLine[d - 1] === '-') d--;
        if (d === 0 || !/[A-Za-z0-9_$]/.test(rawLine[d - 1]!)) return true;
      }
      // Close-dash form: `BEGIN--…`; the keyword itself must sit at a boundary
      // (`AAABEGIN---CCC` is alnum-glued and is not a marker).
      let j = at + keyword.length;
      while (j < rawLine.length && (rawLine[j] === ' ' || rawLine[j] === '\t')) j++;
      if (j + 1 < rawLine.length && rawLine[j] === '-' && rawLine[j + 1] === '-') {
        if (at === 0 || !/[A-Za-z0-9_$]/.test(rawLine[at - 1]!)) return true;
      }
      from = at + keyword.length;
    }
  }
  return false;
}

function lowerBoundNumber(arr: ReadonlyArray<number>, value: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid]! < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Content range `[start,end)` of physical line `li`, excluding CR/LF. */
function lineContentRange(text: string, lineStarts: ReadonlyArray<number>, li: number): [number, number] {
  const s = lineStarts[li]!;
  const next = lineStarts[li + 1] ?? text.length;
  let e = next;
  if (e > s && text[e - 1] === '\n') {
    e--;
    if (e > s && text[e - 1] === '\r') e--;
  } else if (e > s && text[e - 1] === '\r') {
    e--;
  }
  return [s, e];
}

/** Whether a KEY end is closed by a dash run on the same line. A direct `-`
 *  covers 1-2 dash malformed closes; the binary search covers a spaced >=3 run. */
function dashClosedAfter(
  text: string,
  keyEnd: number,
  lineEnd: number,
  dashRuns: ReadonlyArray<readonly [number, number]>,
): boolean {
  if (keyEnd < lineEnd && text[keyEnd] === '-') return true;
  let lo = 0;
  let hi = dashRuns.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (dashRuns[mid]![1] <= keyEnd) lo = mid + 1;
    else hi = mid;
  }
  const run = lo < dashRuns.length ? dashRuns[lo] : undefined;
  return !!run && run[0] < lineEnd && run[1] > keyEnd;
}

/** Whether the remainder after KEY on its line is only the PGP `BLOCK` label
 *  word plus optional closing dashes (`PRIVATE KEY BLOCK` / `… BLOCK-----`). */
function pgpBlockTail(text: string, keyEnd: number, lineEnd: number): boolean {
  return /^\s*BLOCK\s*-*$/i.test(text.slice(keyEnd, lineEnd));
}

/** Build the O(n) boundary-aware label/barrier index once per scrub. Every
 *  candidate query is then O(log E), so 100 BEGINs over one huge continuation
 *  line never rescan the same text (the R26 perf amplification). */
function buildPemIndex(
  text: string,
  lineStarts: ReadonlyArray<number>,
  dashRuns: ReadonlyArray<readonly [number, number]>,
): PemIndex {
  const keywordOffsets: number[] = [];
  pemKeywordPattern.lastIndex = 0;
  let km: RegExpExecArray | null;
  while ((km = pemKeywordPattern.exec(text))) keywordOffsets.push(km.index);
  pemKeywordPattern.lastIndex = 0;

  const markerLines = new Set<number>();
  const lineStructural = new Set<number>();
  const lineLastAlnum: number[] = new Array(lineStarts.length).fill(-1);
  const events: LabelEvent[] = [];
  const dangling: Array<{ start: number; end: number; line: number; kind: 'private' | 'public' }> = [];

  for (let li = 0; li < lineStarts.length; li++) {
    const s = lineStarts[li]!;
    const next = lineStarts[li + 1] ?? text.length;
    let e = next;
    if (e > s && text[e - 1] === '\n') {
      e--;
      if (e > s && text[e - 1] === '\r') e--;
    } else if (e > s && text[e - 1] === '\r') {
      e--;
    }
    let lastAlnum = -1;
    for (let p = e - 1; p >= s; p--) {
      if (isAlnumChar(text[p])) { lastAlnum = p; break; }
    }
    lineLastAlnum[li] = lastAlnum;
    const raw = text.slice(s, e);
    if (isMarkerLine(raw)) markerLines.add(li);
    // Any non-empty dash run is malformed-marker evidence (`XBEGIN UNKNOWN-`).
    if (raw.includes('-')) lineStructural.add(li);

    let foundLabel = false;
    let m: RegExpExecArray | null;
    const handledStarts = new Set<number>();
    const addLabel = (labelRaw: string, start: number, end: number, completeKey: boolean): void => {
      if (handledStarts.has(start)) return;
      handledStarts.add(start);
      foundLabel = true;
      const label = labelRaw.toUpperCase();
      if (label.startsWith('PRIVATE') || label.startsWith('PUBLIC')) {
        const kind: 'private' | 'public' = label.startsWith('PRIVATE') ? 'private' : 'public';
        if (completeKey) {
          const terminal = lastAlnum < end;
          const closed = dashClosedAfter(text, end, e, dashRuns);
          // `PGP PRIVATE KEY BLOCK` treats the trailing BLOCK word as part of
          // the label (terminal even without closing dashes/END); trailing dashes
          // are already covered by `closed`.
          const pgpBlock = /^\s*BLOCK\s*-*$/i.test(text.slice(end, e));
          events.push({ kind, start, end, line: li, complete: true, eligible: terminal || closed || pgpBlock, closed, cross: false });
        } else if (lastAlnum === end - 1) {
          // PRIVATE/PUBLIC is the last alnum token on the line: a candidate
          // split may complete with KEY on a later line (Tier B below).
          dangling.push({ start, end, line: li, kind });
        }
      } else if (label.startsWith('CERT')) {
        const terminal = lastAlnum < end;
        const closed = dashClosedAfter(text, end, e, dashRuns);
        events.push({ kind: 'cert', start, end, line: li, complete: true, eligible: terminal || closed, closed, cross: false });
      } else {
        events.push({ kind: 'pgp', start, end, line: li, complete: false, eligible: true, closed: false, cross: false });
      }
    };

    // Strong separated-phrase pass FIRST: at a shared start the complete
    // `PRIVATE KEY` must win over the strict regex's backtracked bare PRIVATE
    // partial (e.g. `PRIVATE KEY/` where `/` blocks the strict trailing edge).
    STRONG_PHRASE_RE.lastIndex = 0;
    while ((m = STRONG_PHRASE_RE.exec(raw))) {
      const start = s + m.index;
      const end = s + m.index + m[0].length;
      addLabel(m[1]!.toUpperCase(), start, end, true);
    }
    PEM_LABEL_RE.lastIndex = 0;
    while ((m = PEM_LABEL_RE.exec(raw))) {
      const label = m[1]!.toUpperCase();
      const start = s + m.index + (m.index > 0 ? 1 : 0);
      const end = s + m.index + m[0].length;
      addLabel(label, start, end, /KEY/.test(label));
    }
    if (foundLabel) lineStructural.add(li);
  }

  // Structural-only keyword offsets for the "real next marker" barriers. A
  // BEGIN/END glued into a base64 token on a non-marker line (`AAABEGINCCC`,
  // `AAABENDCCC`) is not a structural boundary and must not hide a later
  // provable PRIVATE KEY event (review 6286911314 P2-2).
  const structuralKeywordOffsets = keywordOffsets.filter(off =>
    markerLines.has(lineIndexAt(lineStarts, off)));

  // Boundary-aware barriers for candidate anchoring. A keyword whose immediate
  // preceding char is an identifier continuation is word-internal: the `END` in
  // `recommend`/`friend`, or the embedded `BEGIN/END` in `AAABEGINCCC`, must not
  // bound a candidate (review 6288448435 P4). Real bare markers sit at a token
  // boundary (start / whitespace / punctuation) and dash-led markers have a `-`
  // immediately before the keyword, so they are retained.
  const boundaryKeywordOffsets = keywordOffsets.filter((off) => {
    const before = off > 0 ? text[off - 1]! : '';
    return !/[A-Za-z0-9_$]/.test(before);
  });

  // Tier B: bridge a dangling PRIVATE/PUBLIC prefix to a boundary-valid KEY on
  // a following line within the shared budget. Computed once per prefix line.
  const trunc: TruncPrefix[] = [];
  for (const p of dangling) {
    const charEnd = Math.min(text.length, p.end + CROSS_MAX_CHARS);
    // Boundary after CROSS_MAX_LINES continuation lines = start of line
    // p.line + CROSS_MAX_LINES + 1 (or EOF when there are fewer lines).
    const capLineIdx = p.line + CROSS_MAX_LINES + 1;
    const lineEndCap = capLineIdx < lineStarts.length ? lineStarts[capLineIdx]! : text.length;
    const scanEnd = Math.min(charEnd, lineEndCap);
    const window = text.slice(p.end, scanEnd);
    // Boundary must match PEM_LABEL_RE: `KEY=`/`KEY/`/`KEY+` are base64 padding
    // or alphabet chars, not a label end (three-line concatenation can form a
    // strict base64 token such as …PRIVATEKEY=).
    const bridge = /^[\s_.\-]*KEY(?![A-Za-z0-9+/=])/i.exec(window);
    if (bridge) {
      const keyEnd = p.end + bridge[0].length;
      const bi = lowerBoundNumber(boundaryKeywordOffsets, p.end);
      const barrier = bi < boundaryKeywordOffsets.length ? boundaryKeywordOffsets[bi]! : Number.POSITIVE_INFINITY;
      if (keyEnd <= barrier) {
        const keyLine = lineIndexAt(lineStarts, keyEnd - 1);
        const [, keyLineEnd] = lineContentRange(text, lineStarts, keyLine);
        const terminal = (lineLastAlnum[keyLine] ?? -1) < keyEnd;
        const closed = dashClosedAfter(text, keyEnd, keyLineEnd, dashRuns);
        // Cross-line `PRIVATE\nKEY BLOCK`: BLOCK stays part of the PGP label.
        const pgpBlock = p.kind === 'private' && pgpBlockTail(text, keyEnd, keyLineEnd);
        events.push({ kind: p.kind, start: p.start, end: keyEnd, line: keyLine, complete: true, eligible: terminal || closed || pgpBlock, closed, cross: true });
        continue;
      }
    }
    // A near-KEY token ending in base64 padding `=` (`KEY=`) means the
    // PRIVATE/KEY fragments are likely one base64 token split across lines;
    // `/`/`+` are mere base64 alphabet chars and must still fail closed.
    if (/^[\s_.\-]*KEY=/i.test(window)) continue;
    const capped = scanEnd < text.length && (scanEnd >= charEnd || scanEnd >= lineEndCap);
    if (capped) {
      trunc.push({ start: p.start, line: p.line, cap: true });
    } else {
      // EOF/barrier stop: fail closed only when a later non-empty body line
      // exists; a trailing prefix at EOF with no body stays prose.
      let hasBody = false;
      for (let L = p.line + 1; L < lineStarts.length; L++) {
        const [ls, le] = lineContentRange(text, lineStarts, L);
        if (le > ls) { hasBody = true; break; }
      }
      if (hasBody) trunc.push({ start: p.start, line: p.line, cap: false });
    }
  }

  events.sort((a, b) => a.start - b.start);
  trunc.sort((a, b) => a.start - b.start);
  return { lineStarts, dashRuns, keywordOffsets, structuralKeywordOffsets, boundaryKeywordOffsets, events, trunc, markerLines, lineStructural, lineLastAlnum };
}

interface CandidateQuery {
  privEligible: LabelEvent | null;
  privAny: LabelEvent | null;
  structural: LabelEvent | null;
  trunc: TruncPrefix | null;
}

/** Resolve which label (if any) belongs to the bare keyword candidate at
 *  `kwEnd`. A later BEGIN/END keyword is a barrier: a label past it belongs to
 *  that later candidate (fixes the embedded-base64-BEGIN anchor bypass). */
function queryCandidate(index: PemIndex, kwEnd: number, li: number): CandidateQuery {
  // Barrier keywords exclude double-alnum-glued base64 substrings
  // (`AAABENDCCC`) so they cannot hide a real PRIVATE KEY event, while keeping
  // boundary-valid and single-side-glue markers for multi-BEGIN anchoring
  // (review 6288148355 P4).
  const kw = index.boundaryKeywordOffsets as number[];
  const bi = lowerBoundNumber(kw, kwEnd);
  const barrier = bi < kw.length ? kw[bi]! : Number.POSITIVE_INFINITY;

  let lo = 0;
  let hi = index.events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (index.events[mid]!.start < kwEnd) lo = mid + 1;
    else hi = mid;
  }
  let privEligible: LabelEvent | null = null;
  let privAny: LabelEvent | null = null;
  let structural: LabelEvent | null = null;
  for (let i = lo; i < index.events.length; i++) {
    const ev = index.events[i]!;
    if (ev.start >= barrier) break;
    if (ev.cross && (ev.line - li > CROSS_MAX_LINES || ev.end - kwEnd > CROSS_MAX_CHARS)) continue;
    if (ev.kind === 'private' && ev.complete) {
      if (ev.eligible) { if (!privEligible) privEligible = ev; }
      else if (!privAny) privAny = ev;
    } else if ((ev.kind === 'public' || ev.kind === 'cert') && ev.complete && !structural) {
      structural = ev;
    }
  }

  let tlo = 0;
  let thi = index.trunc.length;
  while (tlo < thi) {
    const mid = (tlo + thi) >> 1;
    if (index.trunc[mid]!.start < kwEnd) tlo = mid + 1;
    else thi = mid;
  }
  let trunc: TruncPrefix | null = null;
  for (let i = tlo; i < index.trunc.length; i++) {
    const tp = index.trunc[i]!;
    if (tp.start >= barrier) break;
    if (tp.line - li > CROSS_MAX_LINES) continue;
    trunc = tp;
    break;
  }
  return { privEligible, privAny, structural, trunc };
}

/** Whether the keyword is the only token on its physical line: every other
 *  character must be horizontal whitespace. A bare `BEGIN` line (length 5, not
 *  valid base64) qualifies; punctuated strict-base64 tokens such as
 *  `/BEGIN//`, `+BEGIN++` or `/BEGIN/A` contain extra `/`/`+` chars and do not.
 *  (The line range already excludes CR/LF.) */
function isSoleKeywordLine(text: string, kwStart: number, kwEnd: number, lineStarts: ReadonlyArray<number>, li: number): boolean {
  const [s, e] = lineContentRange(text, lineStarts, li);
  for (let p = s; p < kwStart; p++) {
    if (text[p] !== ' ' && text[p] !== '\t') return false;
  }
  for (let p = kwEnd; p < e; p++) {
    if (text[p] !== ' ' && text[p] !== '\t') return false;
  }
  return true;
}

function isAlnumChar(c: string | undefined): boolean {
  return c !== undefined && /[A-Za-z0-9]/.test(c);
}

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
  index: PemIndex,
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
    // Shared boundary-aware index query: O(log E), barrier-aware, so a leading
    // base64/prose BEGIN cannot bind a label that belongs to a later BEGIN.
    const q = queryCandidate(index, kwEnd, lineIndex);
    if (q.privEligible) {
      return {
        kind,
        start: kwStart,
        end: kwEnd,
        label: 'PRIVATE KEY',
        privateKey: true,
        canonical: false,
        adjacentKeyword: false,
        wordGlued,
        markerClosed: q.privEligible.closed,
        deferred: false,
        lineIndex,
        splitLabel: q.privEligible.cross || undefined,
      };
    }
    // A PRIVATE KEY follows in prose/trailing form: defer so idle can wait for a
    // matching END and active blocks fail closed.
    if (q.privAny) {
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
    // Non-private structural label (PUBLIC KEY / CERTIFICATE): idle preserves,
    // an active private block converges on the nested declaration.
    if (q.structural) {
      return {
        kind,
        start: kwStart,
        end: kwEnd,
        label: 'STRUCTURAL',
        privateKey: false,
        canonical: false,
        adjacentKeyword: false,
        wordGlued,
        markerClosed: q.structural.closed,
        deferred: false,
        lineIndex,
        splitLabel: q.structural.cross || undefined,
      };
    }
    // Unresolved PRIVATE/PGP prefix at budget/EOF+body: fail closed at start.
    if (q.trunc) {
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
  // Boundary-aware: `PUBLICFOO`/`PUBLICLY`/`CERTAIN` are unknown labels and must
  // NOT count as a definite non-private kind (otherwise a deep PRIVATE KEY past
  // the continuation budget would fail open). Only a complete bounded
  // PUBLIC / PUBLIC KEY / CERTIFICATE / CERT label qualifies.
  const hasBoundedPrivate = /(?:^|[^A-Za-z0-9])PRIVATE(?:[\s_.\-]*KEY)?(?![A-Za-z0-9])/i.test(labelRaw);
  const hasBoundedNonPrivate = /(?:^|[^A-Za-z0-9])(?:PUBLIC(?:[\s_.\-]*KEY)?|CERTIFICATE|CERT)(?![A-Za-z0-9])/i.test(labelRaw);
  const definiteNonPrivate = !privateKey && hasBoundedNonPrivate && !hasBoundedPrivate;
  // A definite PUBLIC/CERT label inside the first budget lines cannot prove the
  // cap hides no private declaration: consult the whole-text label index for a
  // complete PRIVATE KEY event after this BEGIN. If one exists (e.g. 12 glue
  // lines then `PRIVATE KEY-----`), fail closed; a PUBLIC ordinary truncation
  // with no later private event is still preserved.
  let hasLaterPrivateEvent = false;
  if (splitTruncated && definiteNonPrivate) {
    // Bound the search to the current truncated candidate: the next REAL marker
    // (structural BEGIN/END on a marker line) is a barrier. A keyword substring
    // inside a base64 token (`AAABEGINCCC`) is not a barrier, otherwise it would
    // hide a deep `PRIVATE KEY-----` in the same malformed region (review
    // 6286911314 P2-2). A later independent canonical block (its own dash-led
    // BEGIN) still bounds the search and must not pollute this PUBLIC
    // truncation / swallow its tail AFTER.
    const barrierIdx = lowerBoundNumber(index.structuralKeywordOffsets as number[], kwStart + 1);
    const barrier = barrierIdx < index.structuralKeywordOffsets.length ? index.structuralKeywordOffsets[barrierIdx]! : Number.POSITIVE_INFINITY;
    let lo = 0;
    let hi = index.events.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (index.events[mid]!.start <= kwStart) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < index.events.length; i++) {
      const ev = index.events[i]!;
      if (ev.start >= barrier) break;
      if (ev.kind === 'private' && ev.complete) { hasLaterPrivateEvent = true; break; }
    }
  }
  // Budget exhaustion is only fail-closed when the unresolved label is private-
  // shaped or completely unknown (an empty `-----BEGIN` could hide a deep
  // PRIVATE KEY). A label that already declares PUBLIC/CERTIFICATE is preserved
  // unless a later private event proves the cap hid one.
  const truncationPrivate = splitTruncated
    && (!definiteNonPrivate || /PRIVATE|PGP/.test(compactLabel) || hasLaterPrivateEvent);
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

/** A PEM header marker `-----BEGIN|END <label>-----`, case-insensitive (the
 *  serialized form may lowercase the END keyword, review 6287322055 C). The
 *  label is bounded and lazy; markers never contain base64 chars (`-` absent
 *  from the base64 alphabet). */
const ESCAPED_PEM_MARKER_RE = /-{5}(BEGIN|END)[ \t]+([A-Z0-9][A-Z0-9 ]{0,120}?)-{5}/gi;

/** Canonical form of a PEM label for exact BEGIN/END pairing: uppercase, every
 *  non-alphanumeric run folded to one space and trimmed. `PRIVATE KEY` and
 *  `RSA PRIVATE KEY` are distinct labels; a substring such as
 *  `NOTPRIVATE KEY` must NOT match `PRIVATE KEY` (review 6287557178). */
function normalizePemLabel(label: string): string {
  return label.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
}

/** Whether `idx` is the `n`/`r`/`t` letter of a serialized line-break or tab
 *  escape (`\n` / `\r` / `\t`, one or more backslashes) — e.g. the trailing `n`
 *  or `t` in the raw text `\nsessionId` / `\tapi_key` must act as a boundary
 *  rather than glue to the key. */
function isEscapedBreakLetter(text: string, idx: number): boolean {
  return idx > 0 && text[idx - 1] === '\\' && (text[idx] === 'n' || text[idx] === 'r' || text[idx] === 't');
}

/** Whether the lead dash run of an escaped BEGIN sits at a canonical line/string
 *  start: start of text, the enclosing JSON quote, or right after a serialized
 *  line-break escape (`\n`/`\r`). A leading space, tab, `.`, `/` or alnum glue
 *  is not a canonical start and must fail closed rather than settle the
 *  pre-pass (review 6288829241 P3). */
function escapedBeginPrefixCanonical(text: string, start: number): boolean {
  const p = start - 1;
  if (p < 0) return true;
  const ch = text[p]!;
  if (ch === '"' || ch === "'") return true; // enclosing string opener
  return ch !== 't' && isEscapedBreakLetter(text, p); // after \n / \r escape
}

/** Whether a keyword starting at `start` has a token boundary immediately before
 *  it: start-of-text / non-identifier char, or the trailing letter of a
 *  serialized `\n`/`\r` escape. */
function keywordHasBoundaryBefore(text: string, start: number): boolean {
  const p = start - 1;
  if (p < 0) return true;
  if (!/[A-Za-z0-9_$]/.test(text[p]!)) return true;
  return isEscapedBreakLetter(text, p);
}

/** Whether a BEGIN/END keyword at `off` is the keyword of a canonical dash-led
 *  marker (a `--` run immediately precedes it modulo spaces/tabs). */
function keywordIsDashLed(text: string, off: number): boolean {
  let i = off;
  while (i > 0 && (text[i - 1] === ' ' || text[i - 1] === '\t')) i--;
  return i >= 2 && text[i - 1] === '-' && text[i - 2] === '-';
}

/** Detect a bare (non-dash-led) declaration inside a candidate region, e.g. a
 *  nested `BEGIN PRIVATE KEY` written without dashes (possibly glued to a
 *  serialized `\n`). Such a declaration makes the close ambiguous; the pre-pass
 *  must not prove the outer block (review 6288448435 P3). Word-internal
 *  substrings (`recommend`-END) and base64 tokens are excluded. */
function regionHasBareDeclaration(text: string, from: number, to: number): boolean {
  const re = /(BEGIN|END)/gi;
  re.lastIndex = from;
  let mm: RegExpExecArray | null;
  while ((mm = re.exec(text)) !== null) {
    if (mm.index >= to) break;
    if (keywordIsDashLed(text, mm.index)) continue;
    if (!keywordHasBoundaryBefore(text, mm.index)) continue;
    // Require a declaration-like label after the keyword so a base64 token that
    // happens to contain a boundary `BEGIN` is not mistaken for a declaration.
    const after = text.slice(mm.index + mm[0].length, mm.index + mm[0].length + 40);
    if (/^\s*(?:PRIVATE|PUBLIC|PGP|CERTIFICATE|CERT|RSA|DSA|KEY|BLOCK)\b/i.test(after)) return true;
  }
  return false;
}

/** Locate the quote that opens the JSON/string value containing a BEGIN at
 *  `beginStart`, along with its backslash-run layer (0 = single serialization,
 *  1 = double). Returns null when no enclosing quote can be found. */
function enclosingStringOpen(text: string, beginStart: number): { q: string; run: number; idx: number } | null {
  const quoteAt = (k: number): { q: string; run: number } | null => {
    if (k < 0 || (text[k] !== '"' && text[k] !== "'")) return null;
    let run = 0;
    let j = k - 1;
    while (j >= 0 && text[j] === '\\') { run++; j--; }
    return { q: text[k]!, run };
  };
  // Canonical direct prefix: the quote is immediately before the dash run.
  let found = quoteAt(beginStart - 1);
  if (found) return { ...found, idx: beginStart - 1 };
  // Otherwise scan back for the nearest unescaped quote.
  for (let k = beginStart - 1; k >= 0; k--) {
    if (text[k] !== '"' && text[k] !== "'") continue;
    let bs = 0;
    let j = k - 1;
    while (j >= 0 && text[j] === '\\') { bs++; j--; }
    if (bs % 2 === 1) continue; // escaped quote
    const run = quoteAt(k)!.run;
    return { q: text[k]!, run, idx: k };
  }
  return null;
}

/** The region between the END closing run and the matching-layer string close
 *  may contain only horizontal whitespace and serialized line-break escapes;
 *  any other content (escaped backslash/quote + secret tail, punctuation, …)
 *  means the END is not a clean terminator. */
function tailOnlyTrailingBreaks(region: string): boolean {
  let i = 0;
  while (i < region.length) {
    if (region[i] === ' ' || region[i] === '\t') { i++; continue; }
    if (region[i] === '\\') {
      let bs = 0;
      while (i < region.length && region[i] === '\\') { bs++; i++; }
      if (i >= region.length || (region[i] !== 'n' && region[i] !== 'r')) return false;
      i++; // consume n/r
      continue;
    }
    return false;
  }
  return true;
}

/** Whether the OUTERMOST END marker is canonical enough to prove a close in the
 *  serialized form: exact five lead dashes, and the region from its closing run
 *  to the matching-layer enclosing string quote contains only whitespace / a
 *  trailing escaped newline. Escaped content such as `\\LEAK`, `\'LEAK`,
 *  `\"LEAK`, or structural punctuation before the real close is string content
 *  and must fail closed (reviews 6288148355 / 6289041249). */
function escapedEndIsCanonical(text: string, mm: RegExpExecArray, beginStart: number): boolean {
  if (mm.index > 0 && text[mm.index - 1] === '-') return false; // longer lead dash run
  const end = mm.index + mm[0]!.length;
  const open = enclosingStringOpen(text, beginStart);
  if (!open) {
    // No enclosing quote to pair against: only an empty/whitespace/break tail
    // is acceptable.
    return tailOnlyTrailingBreaks(text.slice(end));
  }
  const closeRunStart = escapedQuotedValueEnd(text, open.idx + 1, open.q, open.run);
  if (closeRunStart >= text.length) return false; // unclosed -> fail closed
  // The paired close must lie AFTER this END. A body quote before the END means
  // the opener was mismatched (e.g. an earlier string in the prefix); accepting
  // it would make the empty tail look clean and release the post-END secret
  // (review 6289421583 P1).
  if (closeRunStart < end) return false;
  return tailOnlyTrailingBreaks(text.slice(end, closeRunStart));
}

/** Serialized (JSON.stringify) PEM blocks encode their line breaks as the
 *  escape sequence `\n` (one backslash) or `\\n` (two, double stringify) rather
 *  than real newlines. The line-oriented PEM state machine then rejects the END
 *  tail and fail-closes to EOF, swallowing later JSON sibling fields and the
 *  closing structure (review 6286911314 P2-4).
 *
 *  This pre-pass only settles a span when it can PROVE a safe close using the
 *  same nesting / label-compatibility rules as the main state machine
 *  (review 6287322055): case-insensitive markers, a depth counter for nested
 *  BEGINs, and a private-label match on the depth-0 END. A mismatched
 *  PUBLIC/CERT END, an inner END that leaves an outer block open, a lowercase
 *  unknown label, or an unclosed block is NOT released here: it is left
 *  untouched for `scrubPemBlocks`, whose mismatch/nesting/truncation path
 *  fail-closes. Ordinary real-newline PEM (no escaped break after the header)
 *  is likewise left to the main scanner. `<redacted>` has no quote/backslash
 *  so a precise replacement stays valid at every serialization layer. */
function scrubEscapedPemBlocks(text: string): string {
  // Only PRIVATE material is a secret candidate. A bare `PGP` prefix is not
  // sufficient: `PGP PUBLIC KEY BLOCK` is public key material and must be kept
  // (review 6287726902 P3); `PGP PRIVATE KEY BLOCK` still matches PRIVATE.
  // Capture the outer label so it can seed the exact-match stack.
  const beginRe = /-{5}BEGIN[ \t]+([A-Z0-9 ]{0,120}?PRIVATE[A-Z0-9 ]{0,64}?)-{5}/gi;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = beginRe.exec(text)) !== null) {
    const bStart = m.index;
    const bEnd = beginRe.lastIndex;
    let p = bEnd;
    let bs = 0;
    while (p < text.length && text[p] === '\\') { bs++; p++; }
    // Must be an escaped line break (one-or-more backslashes + n/r).
    if (bs === 0 || (text[p] !== 'n' && text[p] !== 'r')) continue;
    // Require a canonical BEGIN prefix (line/string start or escaped newline);
    // a space, `.`, `/` or alnum glue (` X-----BEGIN`, `X.-----BEGIN`) makes
    // the marker malformed and the main state machine fail-closes, whereas
    // settling here would release the post-END tail (review 6288829241 P3).
    if (!escapedBeginPrefixCanonical(text, bStart)) break;
    // Exact case-insensitive normalized label stack (review 6287557178): an END
    // must match the stack top, not merely contain PRIVATE/PGP, so
    // PRIVATE→RSA / RSA→EC / PGP-BLOCK→PRIVATE / NOTPRIVATE mismatches cannot
    // settle early and release their tail.
    const stack: string[] = [normalizePemLabel(m[1] ?? '')];
    let closeEnd = -1;
    let proven = false;
    ESCAPED_PEM_MARKER_RE.lastIndex = bEnd;
    let mm: RegExpExecArray | null;
    while ((mm = ESCAPED_PEM_MARKER_RE.exec(text)) !== null) {
      const kind = mm[1]!.toUpperCase();
      const label = normalizePemLabel(mm[2] ?? '');
      const markerEnd = ESCAPED_PEM_MARKER_RE.lastIndex;
      if (kind === 'BEGIN') { stack.push(label); continue; }
      const top = stack.pop();
      if (top === undefined || label !== top) break; // underflow / label mismatch
      if (stack.length === 0) {
        // Only the OUTERMOST close needs the canonical tail check: an
        // intermediate nested END may legitimately be followed by outer body
        // across an escaped newline (review R37 nested-closed regression).
        if (!escapedEndIsCanonical(text, mm, bStart)) break; // malformed tail/dashes -> fail closed
        closeEnd = markerEnd; proven = true; break;
      }
      // Matched a nested block; the outer label is still on the stack.
    }
    // A bare (non-dash-led) nested declaration makes the close ambiguous; do
    // not settle (review 6288448435 P3B).
    if (proven && regionHasBareDeclaration(text, bStart, closeEnd)) proven = false;
    if (!proven) {
      // Mismatch/underflow/unclosed: leave this candidate and the whole tail
      // verbatim for scrubPemBlocks' mismatch/nesting/truncation fail-closed
      // path. Stop the pre-pass here so nested-unclosed inputs cannot rescan to
      // EOF per BEGIN (keeps this pass linear); earlier proven spans are already
      // sealed in `out` and the tail is copied through unchanged.
      break;
    }
    out += text.slice(last, bStart) + redacted;
    last = closeEnd;
    beginRe.lastIndex = closeEnd;
  }
  return last === 0 ? text : out + text.slice(last);
}

function scrubPemBlocks(text: string): string {
  pemKeywordPattern.lastIndex = 0;
  if (!pemKeywordPattern.test(text)) return text;
  pemKeywordPattern.lastIndex = 0;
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
  // One O(n) boundary-aware label/barrier index shared by every candidate
  // query (avoids per-keyword rescans of a long continuation line).
  const index = buildPemIndex(text, lineStarts, dashRuns);
  pemKeywordPattern.lastIndex = 0;

  const failClosed = (badMarker: number): string => {
    const start = activeLabel !== null ? activeBegin : badMarker;
    output += text.slice(last, start) + redacted;
    return output;
  };

  let markerMatch: RegExpExecArray | null;
  while ((markerMatch = pemKeywordPattern.exec(text))) {
    const marker = parsePemMarker(text, markerMatch, dashRuns, lineStarts, index);
    if (!marker) {
      // Inside an active private block, a structural nested BEGIN the parser
      // did not classify converges closed: boundary label/dash evidence on its
      // line, or a standalone bare `BEGIN` line (length 5 is not valid base64).
      // A glued base64 substring (`/BEGIN/A`, `AAABEGINCCC`, `1BEGIN0=`) has
      // extra alnum/slash chars and no evidence, so it leaves the real block end
      // intact and the post-block tail survives.
      if (activeLabel !== null && markerMatch[1]!.toUpperCase() === 'BEGIN') {
        const bs = markerMatch.index;
        const be = bs + markerMatch[0].length;
        const li = lineIndexAt(lineStarts, bs);
        if (index.lineStructural.has(li) || isSoleKeywordLine(text, bs, be, lineStarts, li)) {
          return failClosed(bs);
        }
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
        // An END glued inside a prose word (`recommend`/`friend`/`amend` all
        // contain the case-insensitive END substring) is not a marker.
        if (marker.wordGlued) continue;
        // A bare (dash-less) non-canonical END is prose too; only a dash-led
        // malformed orphan (`-----END PRIVATE KEY----- trailing`) is a strong
        // structural signal and fails closed over the unconsumed tail.
        const dashLed = text[marker.start] === '-';
        if (!marker.canonical && !dashLed) continue;
        // A dash-led malformed orphan END (trailing token / bad closing dash)
        // is not a safe boundary: fail closed over the whole unconsumed tail to
        // EOF, exactly like a malformed END inside an active block. A canonical
        // orphan END is a clean boundary: redact the prefix through it and keep
        // the tail after the marker.
        if (!marker.canonical) return failClosed(last);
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

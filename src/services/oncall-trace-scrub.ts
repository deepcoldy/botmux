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
const assignment = /(?<![\w-])(?:--?([\w-]{1,128})(?=[\s=:])|["']?([a-zA-Z][\w-]{0,127})["']?(?=\s{0,64}[=:]))/;
const tokenChar = /[\w-]/;
const authChar = /[^\s<>"'`&,;\])}]/;
const urlChar = /[^\s<>"'`]/;
const urlPrefix = /https?:\/\//;
const authPrefix = /^(?:bearer|basic)\s/i;
const anySchemePrefix = /[a-z][a-z0-9+.-]*:\/\//gi;
// The trailing label is optional so PGP armor (`PGP PRIVATE KEY BLOCK`) is
// covered too. Case-insensitive: PEM headers are uppercase by convention, but a
// lowercased copy in a trace is still key material. All label quantifiers are
// bounded so a long marker cannot backtrack.
const pemBeginPattern = /-----BEGIN [A-Z0-9 ]{0,64}PRIVATE KEY(?: [A-Z0-9 ]{0,64})?-----/yi;
const pemEndPattern = /-----END [A-Z0-9 ]{0,64}PRIVATE KEY(?: [A-Z0-9 ]{0,64})?-----/yi;
// Broad, linear marker walker used to order BEGIN/END markers. It tolerates
// malformed dash counts so a malformed private header is classified and fails
// closed instead of being ignored. The strict patterns decide canonical shape.
const pemMarkerPattern = /-{3,}[ \t]*(BEGIN|END)\b/gi;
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
  'cookie', 'cookies', 'sid',
]);

function hasTraceSecretSegment(key: string): boolean {
  const normalized = key
    .replace(/^-+/, '')
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([A-Za-z])([0-9])/g, '$1_$2')
    .replace(/([0-9])([A-Za-z])/g, '$1_$2');
  const parts = normalized.split(/[-_]+/).filter(Boolean).map(part => part.toLowerCase());
  if (parts.some(part => traceSecretSegments.has(part))) return true;
  // requestSessionId / session_id / xSessionID: the adjacent session+id pair.
  for (let i = 0; i + 1 < parts.length; i++) {
    if (parts[i] === 'session' && parts[i + 1] === 'id') return true;
  }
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
      if (!isTraceSecretKey(match[1] ?? match[2]!)) continue;
      // Whitespace around the separator may span LF/CRLF (folded headers, pretty
      // JSON); use \s so a value on the next line is still redacted.
      start = scan(text, matches.lastIndex, /\s/);
      if (text[start] === '=' || text[start] === ':') start = scan(text, start + 1, /\s/);
      else if (start === matches.lastIndex || !match[1]) continue;
      end = assignmentEnd(text, start);
      if (text[start] === '"' || text[start] === "'") start++;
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

function pemNormalizeLabel(header: string): string {
  return header
    .replace(/^-{2,}[ \t]*(?:BEGIN|END)[ \t]+/i, '')
    .replace(/[ \t]*-{2,}[ \t]*$/i, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

function scrubPemBlocks(text: string): string {
  // output holds finalized prefixes; last is the offset just after the last
  // cleanly closed block. Any structural ambiguity inside a private-key block
  // (nested BEGIN, label mismatch, malformed header/END, truncation) converges
  // to one redaction spanning the active block through EOF, so no key material
  // can survive on a trailing segment.
  let output = '';
  let last = 0;
  let activeBegin = -1;
  let activeLabel: string | null = null;
  pemMarkerPattern.lastIndex = 0;

  const failClosed = (badMarker: number): string => {
    const start = activeLabel !== null ? activeBegin : badMarker;
    output += text.slice(last, start) + redacted;
    return output;
  };

  let marker: RegExpExecArray | null;
  while ((marker = pemMarkerPattern.exec(text))) {
    const at = marker.index;
    const kind = marker[1]!.toUpperCase();
    const newline = text.indexOf('\n', at);
    const lineEnd = newline === -1 ? text.length : newline;
    const header = text.slice(at, lineEnd);
    const isPrivateKey = /PRIVATE[ \t]+KEY/i.test(header);
    pemMarkerPattern.lastIndex = lineEnd;

    if (activeLabel === null) {
      if (kind !== 'BEGIN' || !isPrivateKey) continue;
      pemBeginPattern.lastIndex = at;
      const beginMatch = pemBeginPattern.exec(text);
      if (!beginMatch || beginMatch.index !== at) {
        // A recognizable private-key declaration with a malformed or oversized
        // header has an untrustworthy extent; redact through EOF.
        return failClosed(at);
      }
      activeLabel = pemNormalizeLabel(beginMatch[0]);
      activeBegin = at;
      continue;
    }

    // Inside an active block, a nested BEGIN precedes any valid close.
    if (kind === 'BEGIN') return failClosed(at);
    // A non-private END (PUBLIC/CERTIFICATE/decoy) does not close a private block.
    if (!isPrivateKey) continue;

    pemEndPattern.lastIndex = at;
    const endMatch = pemEndPattern.exec(text);
    if (!endMatch || endMatch.index !== at) return failClosed(at); // malformed private END
    if (pemNormalizeLabel(endMatch[0]) !== activeLabel) return failClosed(at); // label mismatch

    const blockEnd = at + endMatch[0].length;
    output += text.slice(last, activeBegin) + redacted;
    last = blockEnd;
    activeLabel = null;
    activeBegin = -1;
  }

  if (activeLabel !== null) return failClosed(activeBegin); // truncated, no matching END
  return last === 0 ? text : output + text.slice(last);
}

function scrubUriUserInfo(text: string): string {
  let output = '';
  let last = 0;
  anySchemePrefix.lastIndex = 0;

  for (let match; (match = anySchemePrefix.exec(text));) {
    const schemeEnd = match.index + match[0].length;
    let authorityEnd = schemeEnd;
    while (
      authorityEnd < text.length
      && !/[\s<>"'`]/.test(text[authorityEnd]!)
      && text[authorityEnd] !== '/'
      && text[authorityEnd] !== '?'
      && text[authorityEnd] !== '#'
    ) {
      authorityEnd++;
    }

    // Search only inside the authority segment. A global lastIndexOf('@', pos)
    // with no '@' in the text scans all the way back to index 0, so across many
    // scheme matches it is O(n^2) (measured ~11s at 800KB on Node). The
    // authority slices are disjoint and bounded by the first delimiter, which
    // keeps the whole pass linear.
    const authority = text.slice(schemeEnd, authorityEnd);
    const atRel = authority.lastIndexOf('@');
    if (atRel === -1) continue;
    const at = schemeEnd + atRel;

    const colonRel = authority.indexOf(':');
    if (colonRel === -1 || colonRel >= atRel) continue;
    const colon = schemeEnd + colonRel;

    output += text.slice(last, colon + 1) + redacted;
    last = at;
    anySchemePrefix.lastIndex = at;
  }

  return last === 0 ? text : output + text.slice(last);
}

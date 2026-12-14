import MarkdownIt from 'markdown-it';
import { isIP } from 'node:net';
import { homedir, hostname, networkInterfaces } from 'node:os';
import { posix } from 'node:path';
import { extractHttpUrlSpans, INLINE_LABEL_SCAN_WORK_BUDGET } from '../../services/link-ref-extractor.js';
import { OutputDeliveryTerminalError } from '../../services/output-delivery-coordinator.js';
import { FEISHU_IMG_KEY } from './card-markdown-image-references.js';

/** Presentation policy only: upload sources and opaque callback values are
 * execution inputs, not prose. No filesystem probing or DNS lookup is needed. */
export interface LocalAddressContext {
  workspaceRoots?: readonly string[];
  localHosts?: readonly string[];
  internalFileLabel?: string;
  unavailableLinkLabel?: string;
  /** Capability links the host builds for its own pages. Consulted only for
   * card link fields; prose keeps the text policy. */
  hostIssuedLink?: (url: string) => boolean;
  /** Check card link fields and leave prose as written. The transport sees
   * host-written bodies too; prose is rewritten where model output enters. */
  linkFieldsOnly?: boolean;
  /** The bot has not opted into the policy (BotConfig.hideLocalAddresses):
   * every entry returns its input unchanged and nothing is refused. */
  disabled?: boolean;
}

interface Context {
  roots: string[];
  hosts: Set<string>;
  hostPaths: RegExp;
  hostNames: RegExp;
  bracketedHostNames: RegExp;
  internalFile: string;
  unavailableLink: string;
  hostIssuedLink?: (url: string) => boolean;
  prose: boolean;
}

export class LocalAddressOutboundError extends OutputDeliveryTerminalError {
  readonly code = 'LOCAL_ADDRESS_OUTBOUND_REJECTED';
  constructor() {
    super('LOCAL_ADDRESS_OUTBOUND_REJECTED: use an attachment or an accessible remote URL; local jump targets cannot be sent.');
    this.name = 'LocalAddressOutboundError';
  }
}

const md = new MarkdownIt({ html: false, linkify: false });
// Detect file links too; the renderer's default protocol filter would hide them.
md.validateLink = () => true;
// Reference definitions are collected in the block phase. Skipping the inline
// phase keeps dense bracket runs from costing a full link-label parse here.
const mdBlocks = new MarkdownIt({ html: false, linkify: false });
mdBlocks.validateLink = () => true;
mdBlocks.core.ruler.enableOnly(['normalize', 'block']);
const LOCAL_SCHEME = /^(?:file|vscode(?:-insiders)?|vscode-remote|cursor|idea|jetbrains|subl|atom|skill):/i;
const ROOT_PATH = /^(?:\/(?:home|Users|root|tmp|private|var|run|mnt|media|Volumes|opt|srv|etc|usr|bin|sbin|dev|proc|sys|data\d*|workspace|workspaces)(?:\/|$)|~(?:\/|$)|\$(?:HOME|\{HOME\})(?:\/|$)|%USERPROFILE%(?:[\\/]|$)|[a-z]:[\\/]|\\\\)/i;
// /dev streams and the kernel's /proc and /sys views name no user file, so shell
// text like `2>/dev/null` stays readable. A process's cwd and root under /proc
// lead back into the filesystem and stay covered.
// Scheme-like prose needs a path marker so OAuth scopes and code keys stay
// readable. File URLs accept Windows drives, explicit relative paths and
// percent-encoded path separators as well as literal slashes and backslashes.
// UNC paths require a server/device segment and a single-backslash share/target
// separator so regex escapes like `(?:\\.|[^'\\])*` and `\\n` stay intact.
// Multi-character servers (ASCII or Unicode) use the same one-character share
// lookahead as the original ASCII branch. A one-character server is ambiguous
// with escape text such as `(?:\\a\b)`, so it only matches when the share is
// substantial or a deeper path follows.
const ADDRESS_TOKEN = /(?:\b(?:file:(?:(?:[a-z][:|])?[\\/]|\.{1,2}[\\/]|%(?:2f|5c))|(?:vscode(?:-insiders)?|vscode-remote|cursor|idea|jetbrains|subl|atom|skill):\/)[^\s<>"'\x60，。、；！？]*|(?<![\w/])(?!\/dev\/(?:null|stdin|stdout|stderr|fd\/\d+)(?![\w.\/-])|\/(?:proc|sys)(?:\/|$)(?!(?:self|thread-self|\d+)\/(?:task\/\d+\/)?(?:cwd|root)(?:\/|$)))(?:\/(?:home|Users|root|tmp|private|var|run|mnt|media|Volumes|opt|srv|etc|usr|bin|sbin|dev|proc|sys|data\d*|workspace|workspaces)(?=\/|$)|~(?=\/)|\$(?:HOME|\{HOME\})(?=\/|$)|%USERPROFILE%(?=[\\/]|$)|[a-z]:[\\/]|(?<!\\)\\\\(?:[?.]\\(?:[a-z]:|[a-z0-9]{2,})|[\p{L}\p{N}][\p{L}\p{N}._$-]+\\(?=[^\s\\<>"'\x60，。、；！？()[\]])|[\p{L}\p{N}]\\(?=(?:[^\s\\<>"'\x60，。、；！？()[\]]{2,}|[^\s\\<>"'\x60，。、；！？()[\]]+\\))))[^\s<>"'\x60，。、；！？()[\]]*)/giu;
const LINK_KEYS = new Set(['href', 'url', 'pc_url', 'android_url', 'ios_url', 'default_url']);
const STRUCTURAL_KEYS = new Set([
  'tag', 'element_id', 'name', 'data_type', 'img_key', 'image_key', 'file_key',
  'template_id', 'template_version_name', 'uuid', 'schema', 'user_id', 'open_id',
  'union_id', 'chat_id', 'message_id', 'type', 'mode', 'style', 'token',
]);
const OPAQUE_SUBTREES = new Set(['value', 'confirm_value', 'form_value']);

function normalizedHost(value: string): string {
  return value.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function escaped(value: string): string {
  return value.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
}

function contextFor(input: LocalAddressContext): Context {
  const hosts = new Set([hostname(), hostname().split('.')[0]!, ...(input.localHosts ?? [])].map(normalizedHost));
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) hosts.add(normalizedHost(entry.address));
  }
  // WHATWG normalizes IPv4-mapped IPv6 to hex; both spellings still name
  // the same host interface and must share its presentation policy.
  for (const host of [...hosts]) {
    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) continue;
    const octets = host.split('.').map(Number);
    hosts.add('::ffff:' + host);
    hosts.add('::ffff:' + ((octets[0]! << 8) | octets[1]!).toString(16)
      + ':' + ((octets[2]! << 8) | octets[3]!).toString(16));
  }
  const roots = (input.workspaceRoots ?? [process.cwd()]).map(root => root.replace(/\\/g, '/').replace(/\/+$/, ''));
  const hostPaths = [...roots, homedir()].filter(root => root && root !== '/').map(escaped);
  const bracketedHosts: string[] = [];
  const hostNames = ['0.0.0.0', '::', '::1', ...hosts].filter(host => isIP(host))
    .map(host => {
      if (host.includes(':')) bracketedHosts.push(escaped(host));
      // Bare :: is also a code operator. A bare ::1 can name loopback, but
      // starting in the middle of a colon run would turn field:::1 into an address.
      if (host === '::') return '(?:\\[::\\]|(?<=\\[)::(?=\\s|$))';
      if (host === '::1') return '(?:\\[::1\\]|(?<!:)::1)';
      return host.includes(':') ? '(?:\\[' + escaped(host) + '\\]|' + escaped(host) + ')' : escaped(host);
    });
  const mappedLoopback = '::ffff:(?:127(?:\\.\\d{1,3}){3}|7f[0-9a-f]{2}:[0-9a-f]{1,4})';
  bracketedHosts.push(mappedLoopback);
  hostNames.push('(?:\\[' + mappedLoopback + '\\]|' + mappedLoopback + ')');
  // Machine names are often ordinary words (ubuntu, master, devbox). In prose
  // one only names this host when it carries a port; URLs are judged by authority.
  const machineNames = [...hosts].filter(host => host && !isIP(host)).map(escaped);
  const machineAddress = machineNames.length ? '|(?:' + machineNames.join('|') + '):\\d+' : '';
  const hostPath = '(?:/[^\\s<>"\\x27\\x60，。、；！？()[\\]]*)?';
  return {
    roots,
    hosts,
    hostPaths: new RegExp('(?<![\\w/])(?:' + hostPaths.join('|') + ')(?=/|$)[^\\s<>"\\x27\\x60，。、；！？()[\\]]*', 'gu'),
    hostNames: new RegExp('(?<![\\w.-])(?:(?:localhost|127(?:\\.\\d{1,3}){3}|' + hostNames.join('|') + ')(?::\\d+)?' + machineAddress + ')(?![\\w.:-])' + hostPath, 'giu'),
    // Brackets already delimit an IPv6 host, so a preceding word or a following
    // colon cannot make it a domain suffix. Consume a numeric port and legal
    // horizontal whitespace when present; otherwise still mask the bracketed IP.
    bracketedHostNames: new RegExp('\\[[ \\t]*(?:' + bracketedHosts.join('|') + ')[ \\t]*\\](?::[ \\t]*\\d+(?![\\w.:-]))?' + hostPath, 'giu'),
    internalFile: input.internalFileLabel ?? '【内部文件】',
    unavailableLink: input.unavailableLinkLabel ?? '（未提供可访问链接）',
    hostIssuedLink: input.hostIssuedLink,
    prose: !input.linkFieldsOnly,
  };
}

function decoded(value: string): string {
  let out = md.utils.unescapeAll(value.trim());
  // Bounded decoding recognizes percent-encoded local destinations without
  // changing a remote business URL's spelling or query parameters.
  for (let i = 0; i < 4; i++) {
    try {
      const next = decodeURIComponent(out);
      if (next === out) break;
      out = next;
    } catch { break; }
  }
  return out;
}

function localServiceUrl(value: string, ctx: Context): boolean {
  try {
    const url = new URL(value);
    const host = normalizedHost(url.hostname);
    return host === 'localhost' || host.endsWith('.localhost')
      || host === '0.0.0.0' || host === '::' || host === '::1'
      || /^127(?:\.\d{1,3}){3}$/.test(host)
      || /^::ffff:(?:127\.|7f[0-9a-f]{2}:)/i.test(host)
      || ctx.hosts.has(host);
  } catch { return false; }
}

// Remote wrappers (Lark's open-in-client link, login redirects) carry their
// target in the query, path or fragment; a local target makes the link local.
const NESTED_URL = /[a-z][a-z0-9+.-]*:\/\/[^\s/?#&"'<>\\]+/gi;

function carriesLocalUrl(target: string, ctx: Context): boolean {
  if (/file:\/\//i.test(target)) return true;
  for (const [nested] of target.matchAll(NESTED_URL)) {
    if (localServiceUrl(nested, ctx)) return true;
  }
  return false;
}

function inWorkspace(value: string, ctx: Context): string | undefined {
  const path = posix.normalize(decoded(value).replace(/\\/g, '/').replace(/:\d+(?::\d+)?$/, ''));
  for (const root of ctx.roots) {
    const normalized = posix.normalize(root);
    if (normalized !== '/' && path.startsWith(normalized + '/')) {
      const relative = path.slice(normalized.length + 1);
      const position = /:\d+(?::\d+)?$/.exec(value)?.[0] ?? '';
      return relative + position;
    }
  }
  return undefined;
}

function localDestination(value: string, ctx: Context): boolean {
  const target = decoded(value);
  if (target.startsWith('//')) return localServiceUrl('https:' + target, ctx) || carriesLocalUrl(target, ctx);
  if (LOCAL_SCHEME.test(target) || ROOT_PATH.test(target) || inWorkspace(target, ctx)) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return localServiceUrl(target, ctx) || carriesLocalUrl(target, ctx);
  // A link needs a remote scheme to be useful in Lark. Relative source text
  // and API paths outside link destinations are left alone.
  return !!target && !target.startsWith('#') && !/^[a-z][a-z0-9+.-]*:/i.test(target);
}

function localLinkLabel(label: string, target: string, ctx: Context): string {
  // Link rewriting strips brackets; never turn a local IPv6 label back into
  // bare prose that the narrowed colon-run matcher deliberately leaves alone.
  const ipLabel = label.trim();
  if (isIP(ipLabel) === 6 && localServiceUrl(`http://[${ipLabel}]`, ctx)) label = ctx.internalFile;
  if (/(?:^|[\\/])SKILL\.md(?:[?#:]|$)/i.test(decoded(target))) return label;
  const relative = inWorkspace(target, ctx);
  if (relative) return label === relative ? relative : label + ' (' + relative + ')';
  return label + ctx.unavailableLink;
}

/** Where parseLinkDestination stops reading from `pos`, or later: an angle
 * destination ends at '<', a newline or after '>'; a plain one at a space, a
 * control character or an unmatched ')'. */
function destinationEnd(input: string, pos: number): number {
  let end = pos;
  if (input[pos] === '<') {
    for (end++; end < input.length && !'<>\n'.includes(input[end]!); end++) if (input[end] === '\\') end++;
    if (input[end] === '>') end++;
  } else {
    for (let depth = 0; end < input.length; end++) {
      const code = input.charCodeAt(end);
      if (code <= 0x20 || code === 0x7f) break;
      if (code === 0x5c) end++;
      else if (code === 0x28) depth++;
      else if (code === 0x29 && depth-- === 0) break;
    }
  }
  return Math.min(end, input.length);
}

/** Single forward scan of the destination opened by the `](` whose `]` is at
 * `at`. Each candidate is scanned once and candidate ranges are disjoint, so
 * the tail pass stays linear. It is fail-closed and nesting-aware: a nested
 * `](<...>)` angle target may contain spaces/newlines, and an angle scan keeps
 * going past those and past a nested '<' until the next unescaped '>'; with no
 * closing '>' it consumes to end of input. This covers LF/CRLF splits and
 * multiple/escaped angle openers without the global last-'>' heuristic.
 * Returns the destination text (wrapping angle brackets removed) and the index
 * after the destination plus its optional closing ')'. */
function scanTailDestination(input: string, at: number): { end: number; target: string } | undefined {
  let pos = at + 2;
  while (pos < input.length && /\s/.test(input[pos]!)) pos++;
  if (pos >= input.length) return undefined;
  const start = pos;
  let destEnd = input.length;

  if (input[pos] === '<') {
    // Fail-closed angle scan: skip escaped '>' and cross spaces, newlines and
    // nested '<'; stop only at the next unescaped '>'. No '>' -> end of input.
    let i = pos + 1;
    while (i < input.length) {
      if (input[i] === '\\') { i += 2; continue; }
      if (input[i] === '>') { i++; break; }
      i++;
    }
    destEnd = i;
  } else {
    let i = pos;
    let depth = 0;
    let angle = 0;
    while (i < input.length) {
      const ch = input[i]!;
      if (angle > 0) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === '>') angle--;
        i++;
        continue;
      }
      const code = input.charCodeAt(i);
      if (code <= 0x20 || code === 0x7f) { destEnd = i; break; }
      if (ch === '\\') { i += 2; continue; }
      if (ch === '(') { depth++; i++; continue; }
      if (ch === ')') {
        if (depth === 0) { destEnd = i; break; }
        depth--; i++; continue;
      }
      // A nested `](<` opens an angle target whose spaces must not terminate
      // the outer destination scan.
      if (ch === '<' && i >= 2 && input[i - 1] === '(' && input[i - 2] === ']') {
        angle++;
      }
      i++;
    }
    if (i >= input.length) destEnd = input.length;
  }

  // An empty destination (`]()` or `]( )`) is left for neutralizeClosers,
  // which neutralizes the ']' because it is immediately followed by '('.
  if (destEnd <= start) return undefined;

  const raw = input.slice(start, destEnd);
  const target = raw.startsWith('<') ? raw.slice(1, raw.endsWith('>') && raw.length > 1 ? -1 : undefined) : raw;
  let end = destEnd;
  let after = destEnd;
  while (after < input.length && /\s/.test(input[after]!)) after++;
  if (input[after] === ')') end = after + 1;
  return { end, target };
}

/** Past the label-scan budget the rest of the text is not read as links.
 * Every destination after a `](` is replaced: a local one as the label walk
 * would rewrite it, any other with the unavailable label, so no destination
 * bytes are left for later text rules to misread. Candidates are scanned once
 * over disjoint ranges, so the pass is linear even for dense `]((` runs.
 * neutralizeClosers then keeps the labels left behind from closing. */
function maskTailDestinations(input: string, from: number, ctx: Context): string {
  let out = '';
  let cursor = from;
  let at = input.indexOf('](', from);
  while (at >= 0) {
    const span = scanTailDestination(input, at);
    if (span) {
      // A destination holding a link tail spans more than one link; echoed as
      // a workspace path it would bring the inner destination back.
      const local = !span.target.includes('](') && localDestination(span.target, ctx);
      out += input.slice(cursor, at + 1) + (local ? localLinkLabel('', span.target, ctx) : ctx.unavailableLink);
      cursor = span.end;
      at = input.indexOf('](', Math.max(span.end, at + 2));
    } else {
      at = input.indexOf('](', at + 2);
    }
  }
  return out + input.slice(cursor);
}

const IPV6_LITERAL = /\[[ \t]*([0-9a-f:.]{2,45})(?:%[\w.-]{1,64})?[ \t]*\](?![([])/iy;
// Same URL candidates scrubText protects, including protocol-relative ones.
const URL_TOKEN = /[a-z][a-z0-9+.-]*(?::\/\/[^\s<>"'\x60]*)?|(?<![:/])\/\/(?=[a-z0-9[])[^\s<>"'\x60]*/gi;

/** Replace every unescaped ']' from `from` on with a space so labels cannot
 * close. A space rather than an escape also keeps escaped link tails out of
 * the text; the link extractor in scrubText reads those slowly. Two kinds of
 * pair keep their ']': one inside a bare remote URL, and a bracketed IPv6 host
 * so URL and endpoint masking in scrubText still see it. Neither is kept when
 * it is followed by '(' or names a local definition. */
function neutralizeClosers(text: string, from: number, localDefinitions: Set<string>, ctx: Context): string {
  const namesLocal = (key: string): boolean => localDefinitions.size > 0 && localDefinitions.has(md.utils.normalizeReference(key));
  // A remote URL keeps its bytes: a bracket pair inside one, such as a
  // `filter[status]` query, stays unless it could still form a link. URLs are
  // read from the whole text so one that starts before `from` keeps its pairs.
  const kept = new Set<number>();
  for (const { 0: token, index } of text.matchAll(URL_TOKEN)) {
    if (index + token.length <= from || (!token.includes('://') && !token.startsWith('//'))) continue;
    // Each open pair remembers whether an unescaped '[' came inside it; such a
    // pair cannot be a reference key, so only innermost pairs are normalized.
    const opens: Array<{ at: number; nested: boolean }> = [];
    for (let i = index, slashes = 0; i < index + token.length; i++) {
      const ch = text[i];
      if (slashes % 2 === 0 && ch === '[') {
        if (opens.length) opens[opens.length - 1]!.nested = true;
        opens.push({ at: i, nested: false });
      } else if (slashes % 2 === 0 && ch === ']' && opens.length) {
        const open = opens.pop()!;
        // A pair before '(' would close an inline link; a pair naming a local
        // definition would close a reference link to it.
        if (text[i + 1] !== '(' && (open.nested || !namesLocal(text.slice(open.at + 1, i)))) kept.add(i);
      }
      slashes = ch === '\\' ? slashes + 1 : 0;
    }
  }
  let out = '';
  let cursor = from;
  let slashes = 0;
  for (let k = from - 1; k >= 0 && text[k] === '\\'; k--) slashes++;
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (ch === '[' && slashes % 2 === 0) {
      IPV6_LITERAL.lastIndex = i;
      const host = IPV6_LITERAL.exec(text);
      const end = IPV6_LITERAL.lastIndex;
      if (host && isIP(host[1]!) === 6
        && (localServiceUrl(`http://[${host[1]}]`, ctx) || !namesLocal(text.slice(i + 1, end - 1)))) {
        i = end - 1;
        slashes = 0;
        continue;
      }
    }
    if (ch === ']' && slashes % 2 === 0 && !kept.has(i)) {
      out += text.slice(cursor, i) + ' ';
      cursor = i + 1;
    }
    slashes = ch === '\\' ? slashes + 1 : 0;
  }
  return text.slice(0, from) + out + text.slice(cursor);
}

/** Use MarkdownIt's destination/label helpers so angle brackets, escaped
 * punctuation and nested parentheses follow the renderer's syntax. */
function scrubLinks(input: string, ctx: Context): string {
  if (!input.includes('[')) return input;
  const env: { references?: Record<string, { href: string }> } = {};
  mdBlocks.parse(input, env);
  const replacements: Array<{ start: number; end: number; text: string }> = [];
  const localDefinitions = new Set<string>();
  for (const [name, reference] of Object.entries(env.references ?? {})) {
    if (localDestination(reference.href, ctx)) localDefinitions.add(name);
  }
  const state = new md.inline.State(input, md, env, []);
  const lastAngleClose = input.lastIndexOf('>');
  // parseLinkLabel scans to the closing bracket or the end of the text, so a
  // dense bracket run makes this walk quadratic. Scan cost is counted against
  // the #5027 budget (unclosed openers count to the end of the text); past it
  // the walk stops and the rest is not read as links.
  let work = 0;
  // The span of inline links the walk read but left as written, from the
  // outermost one's start. The walk goes on inside them, so it may stop inside
  // one of their destinations.
  let kept: { start: number; end: number } | undefined;
  let start = input.indexOf('[');
  for (; start >= 0; start = input.indexOf('[', start + 1)) {
    if (work > INLINE_LABEL_SCAN_WORK_BUDGET) {
      // Start the fallback at that link instead, so its destination is
      // replaced whole rather than cut and partly rewritten.
      if (kept && start < kept.end) {
        start = kept.start;
        while (replacements.length && replacements[replacements.length - 1]!.start >= start) replacements.pop();
      }
      break;
    }
    const labelEnd = md.helpers.parseLinkLabel(state, start, true);
    work += (labelEnd < 0 ? input.length : labelEnd) - start;
    if (labelEnd < 0) continue;
    const label = input.slice(start + 1, labelEnd);
    let pos = labelEnd + 1;
    let target: string | undefined;
    let end: number | undefined;
    if (input[pos] === '(') {
      pos++;
      while (/\s/.test(input[pos] ?? '') && pos < input.length) pos++;
      const destination = md.helpers.parseLinkDestination(input, pos, input.length);
      // A failed destination is charged up to where destinationEnd stops, at or
      // past where the parser stopped; an unfinished angle destination is
      // classified to the end of the text.
      let scanned = destination.ok || (input[pos] === '<' && lastAngleClose < pos)
        ? input.length : destinationEnd(input, pos) + 1;
      if (destination.ok) {
        target = destination.str;
        pos = destination.pos;
        while (pos < input.length && /\s/.test(input[pos]!)) pos++;
        if (input[pos] !== ')' && pos < input.length) {
          const title = md.helpers.parseLinkTitle(input, pos, input.length);
          if (title.ok) {
            pos = title.pos;
            while (pos < input.length && /\s/.test(input[pos]!)) pos++;
            scanned = pos;
          } else if (!'"\'('.includes(input[pos]!)) {
            // Only a missing title marker fails at once; an opened title may
            // fail late, so it keeps the conservative charge.
            scanned = pos + 1;
          }
        } else {
          scanned = pos;
        }
        if (input[pos] === ')') end = pos + 1;
        // A stream may end halfway through a local destination. Never emit it.
        else if (pos === input.length && localDestination(target, ctx)) end = input.length;
      } else if (input[pos] === '<' && lastAngleClose < pos) {
        // Angle-bracket destinations can contain spaces. The parser rejects
        // an unfinished one, so consume the complete local tail ourselves.
        const unfinished = input.slice(pos + 1);
        if (localDestination(unfinished, ctx)) { target = unfinished; end = input.length; }
      }
      work += scanned - labelEnd;
    } else {
      let reference = label;
      if (input[pos] === '[') {
        const close = input.indexOf(']', pos + 1);
        work += (close < 0 ? input.length : close) - pos;
        if (close < 0) continue;
        reference = input.slice(pos + 1, close) || label;
        pos = close + 1;
      }
      const normalized = md.utils.normalizeReference(reference);
      if (localDefinitions.has(normalized)) {
        // A line like "[::]:8080/health" is also a Markdown reference definition.
        // Match the whole endpoint before link rewriting strips its brackets.
        if (input[labelEnd + 1] === ':' && isIP(label) === 6) {
          const hostAt = new RegExp(ctx.bracketedHostNames, 'iyu');
          hostAt.lastIndex = start;
          if (hostAt.test(input) && hostAt.lastIndex > labelEnd + 1) {
            replacements.push({ start, end: hostAt.lastIndex, text: ctx.internalFile });
            start = hostAt.lastIndex - 1;
            continue;
          }
          // A bracket-only match is not a numeric endpoint. Fall through to
          // the normal local-reference label instead of manufacturing a new definition.
        }
        target = env.references![normalized]!.href;
        end = pos;
      }
    }
    const image = start > 0 && input[start - 1] === '!';
    if (target === undefined || end === undefined || !localDestination(target, ctx)
      // Feishu Markdown accepts uploaded image keys as native media sources.
      || (image && FEISHU_IMG_KEY.test(decoded(target)))) {
      // A link that starts inside the kept one may end past it; extend the
      // span so a later stop inside that link still falls back to the start.
      if (end !== undefined && input[labelEnd + 1] === '(') {
        if (kept && start < kept.end) kept.end = Math.max(kept.end, end);
        else kept = { start, end };
      }
      continue;
    }
    replacements.push({ start: image ? start - 1 : start, end, text: localLinkLabel(label, target, ctx) });
    start = end - 1;
  }
  let out = '';
  let cursor = 0;
  for (const replacement of replacements) {
    out += input.slice(cursor, replacement.start) + replacement.text;
    cursor = replacement.end;
  }
  let tail = -1;
  if (start >= 0) {
    out += input.slice(cursor, start);
    tail = out.length;
    out += maskTailDestinations(input, start, ctx);
  } else {
    out += input.slice(cursor);
  }
  if (localDefinitions.size) {
    let removed = 0;
    out = out.replace(/^ {0,3}\[([^\]\n]+)\]:[^\n]*(?:\n|$)/gm, (line, name: string, offset: number) => {
      if (!localDefinitions.has(md.utils.normalizeReference(name))) return line;
      if (offset < tail) removed += Math.min(line.length, tail - offset);
      return '';
    });
    tail -= removed;
  }
  if (tail >= 0) out = neutralizeClosers(out, tail, localDefinitions, ctx);
  return out;
}

function scrubText(input: string, ctx: Context): string {
  if (!ctx.prose) return input;
  const linked = scrubLinks(input, ctx);
  const scrubAddress = (address: string): string => {
    const trailing = /[.,;:]+$/.exec(address)?.[0] ?? '';
    const value = trailing ? address.slice(0, -trailing.length) : address;
    return (inWorkspace(value, ctx) ?? ctx.internalFile) + trailing;
  };
  const scrubSegment = (segment: string): string => segment
    .replace(ADDRESS_TOKEN, scrubAddress)
    .replace(ctx.hostPaths, scrubAddress)
    .replace(ctx.bracketedHostNames, ctx.internalFile)
    .replace(ctx.hostNames, ctx.internalFile);
  // URL spans are protected as whole strings: /home in a business URL is not
  // a host filesystem path. Only the URL's authority determines locality.
  let out = '';
  let cursor = 0;
  const spans = extractHttpUrlSpans(linked);
  const httpStarts = new Set(spans.map(span => span.start));
  // The link ledger excludes credentials. Locality checks must still inspect
  // such URLs, and protocol-relative web links must be protected too.
  // A large Markdown attachment can contain long unbroken words. Consume a
  // whole candidate even without a colon instead of rescanning its suffixes.
  const urlCandidates = linked.includes(':') || linked.includes('//') ? linked : '';
  for (const match of urlCandidates.matchAll(/[a-z][a-z0-9+.-]*(?::[^\s<>"'\x60，。、；！？]+)?|(?<![:/])\/\/(?=[a-z0-9[])[^\s<>"'\x60，。、；！？]+/giu)) {
    if (!match[0].includes(':') && !match[0].startsWith('//')) continue;
    if (httpStarts.has(match.index)) continue;
    const value = match[0].replace(/[)\].,;]+$/, '');
    try {
      const url = new URL(value.startsWith('//') ? 'https:' + value : value);
      if (!url.hostname || LOCAL_SCHEME.test(value)) continue;
      spans.push({ start: match.index!, end: match.index! + value.length, originalUrl: value });
    } catch { /* A non-URL path remains eligible for the path scan. */ }
  }
  spans.sort((a, b) => a.start - b.start);
  for (const span of spans) {
    // An outer span (`git+https://...`) already covers the http(s) span inside it.
    if (span.start < cursor) continue;
    out += scrubSegment(linked.slice(cursor, span.start));
    out += localServiceUrl(span.originalUrl.startsWith('//') ? 'https:' + span.originalUrl : span.originalUrl, ctx)
      || carriesLocalUrl(decoded(span.originalUrl), ctx)
      ? ctx.internalFile : span.originalUrl;
    cursor = span.end;
  }
  return out + scrubSegment(linked.slice(cursor));
}

export function sanitizeLocalAddressText(text: string, context: LocalAddressContext = {}): string {
  if (context.disabled) return text;
  return scrubText(text, contextFor(context));
}

/** Lark's open-in-client link around one page: the terminal sidebar and the
 * workflow and decision-board entries wrap a host link this way. */
function larkWebUrlTarget(value: string): string | undefined {
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  if (url.protocol !== 'https:' || !/^applink\.(?:feishu\.cn|larksuite\.com)$/.test(url.hostname)
    || url.pathname !== '/client/web_url/open' || url.username || url.password || url.hash) return undefined;
  const params = [...url.searchParams];
  const targets = params.filter(([name]) => name === 'url');
  if (targets.length !== 1 || params.some(([name, param]) => name !== 'url' && !/^[\w.-]*$/.test(param))) return undefined;
  return targets[0]![1];
}

function hostLink(value: string, ctx: Context): boolean {
  if (!ctx.hostIssuedLink) return false;
  if (ctx.hostIssuedLink(value)) return true;
  const target = larkWebUrlTarget(value);
  return target !== undefined && ctx.hostIssuedLink(target);
}

function scrubNode(node: unknown, key: string | undefined, ctx: Context): unknown {
  if (typeof node === 'string') {
    if (key && STRUCTURAL_KEYS.has(key)) return node;
    if (key && LINK_KEYS.has(key)) {
      // Without a public external host, Web terminal and Dashboard buttons point
      // at this machine's own interface; only the host's own link shapes pass.
      if (localDestination(node, ctx) && !hostLink(node, ctx)) throw new LocalAddressOutboundError();
      return node;
    }
    return scrubText(node, ctx);
  }
  if (Array.isArray(node)) {
    if (key === 'rows') return node.map(row => row && typeof row === 'object' && !Array.isArray(row)
      ? Object.fromEntries(Object.entries(row).map(([name, cell]) => [name, scrubNode(cell, undefined, ctx)]))
      : scrubNode(row, undefined, ctx));
    return node.map(item => scrubNode(item, undefined, ctx));
  }
  if (!node || typeof node !== 'object') return node;
  return Object.fromEntries(Object.entries(node).map(([childKey, child]) => [
    childKey, OPAQUE_SUBTREES.has(childKey) ? child : scrubNode(child, childKey, ctx),
  ]));
}

export function sanitizeLocalAddressNode<T>(node: T, context: LocalAddressContext = {}): T {
  if (context.disabled) return node;
  return scrubNode(node, undefined, contextFor(context)) as T;
}

function isPrivateOrLocalIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map(Number);
  if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums as [number, number, number, number];
  return a === 0
    || a === 10
    || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168);
}

function isPrivateOrLocalHostname(rawHost: string): boolean {
  const host = normalizedHost(rawHost);
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')
    || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan')
    // RFC 8375 special-use home network domain (and its subdomains).
    || host === 'home.arpa' || host.endsWith('.home.arpa')
    || host === '0.0.0.0' || host === '::' || host === '::1') {
    return true;
  }
  if (isPrivateOrLocalIpv4(host)) return true;
  const mappedDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(host);
  if (mappedDotted && isPrivateOrLocalIpv4(mappedDotted[1]!)) return true;
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16);
    const lo = parseInt(mappedHex[2]!, 16);
    const ipv4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
    if (isPrivateOrLocalIpv4(ipv4)) return true;
  }
  if (/^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) return true;
  // Bare single-label hostname (e.g. `http://devbox:8800/...`) has no public DNS suffix.
  if (!host.includes('.') && !host.includes(':')) return true;
  return false;
}

/**
 * Whether `value` targets a local/private/loopback/this-host address (without
 * host-capability-link exemption). Used when `BotConfig.hideLocalAddresses` is
 * enabled to keep local terminal URLs and local addresses off public failure /
 * recovery cards.
 */
export function isLocalAddressUrl(value: string, localHosts?: readonly string[]): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const ctx = contextFor(localHosts?.length ? { localHosts } : {});
  if (localDestination(trimmed, ctx)) return true;
  const wrapped = larkWebUrlTarget(trimmed);
  if (wrapped !== undefined) return isLocalAddressUrl(wrapped, localHosts);
  try {
    const parsed = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed);
    if (isPrivateOrLocalHostname(parsed.hostname)) return true;
  } catch {
    return true;
  }
  return false;
}

// One combined pass. The URL-like alternative is tried first and consumes the
// whole span, so the bare-endpoint alternative can never re-carve a public URL's
// path (e.g. `https://example.com/home.arpa`). It covers both `scheme://…` and
// protocol-relative `//…`. The URL class keeps bracket IPv6 authorities
// (`http://[fd00::1]:8800/…`), dotted-mapped IPv6 (`[::ffff:192.168.1.1]`) and
// parentheses/brackets in a path or query (`/s/(x)?viewToken=…`) in one match.
const ENDPOINT_URL_PART = '(?<![\\w.])(?:[a-z][a-z0-9+.-]*:)?//[^\\s<>"\'`，。、；！？]+';
const ENDPOINT_BARE_PART = [
  // A host authority never starts right after `/` (that is a path segment, and
  // URL-like spans are already consumed by the alternative above).
  '(?<![\\w./])',
  '(?:',
  // bracketed IPv6, including dotted mapped form and optional zone
  '\\[[0-9a-fA-F:.]+(?:%[\\w.-]+)?\\]',
  // plain IPv4, optionally with the root trailing dot (`192.168.1.1.`). The
  // trailing boundary rejects `10.0.0.2.evil.com` (the dot starts another
  // label) while still allowing `10.0.0.2.:80` / `10.0.0.2.` at an end.
  '|(?:\\d{1,3}\\.){3}\\d{1,3}(?!\\d)\\.?(?![A-Za-z0-9.-])',
  // localhost / home.arpa as bare names, or a host under a definitive local
  // suffix. The optional root dot (`localhost.`, `build.localhost.`) is consumed;
  // the boundary stops `local` matching inside `localhost` and `home.arpa`
  // matching the prefix of `home.arpa.evil.com`.
  '|(?:localhost|home\\.arpa)\\.?(?![A-Za-z0-9.-])',
  '|(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+(?:localhost|local|internal|lan|home\\.arpa)\\.?(?![A-Za-z0-9.-])',
  ')',
  // shared optional port + path/query, so host:port/token is one span
  '(?::\\d{1,5})?(?:[/?#][^\\s<>"\'`，。、；！？]*)?',
].join('');
const ENDPOINT_RE = new RegExp(`(?:${ENDPOINT_URL_PART})|(?:${ENDPOINT_BARE_PART})`, 'gi');
const ENDPOINT_PROSE_PUNCT = new Set([...'.,;:!?。，；：！？\'"]}）】']);

type BracketCounts = { '[': number; ']': number; '(': number; ')': number; '{': number; '}': number };

function countBrackets(value: string): BracketCounts {
  const c: BracketCounts = { '[': 0, ']': 0, '(': 0, ')': 0, '{': 0, '}': 0 };
  for (const ch of value) {
    if (ch === '[' || ch === ']' || ch === '(' || ch === ')' || ch === '{' || ch === '}') c[ch]++;
  }
  return c;
}

/**
 * Peel trailing sentence punctuation that belongs to the surrounding prose,
 * keeping bracket closers that structurally close an IPv6 literal / parenthesised
 * URL. Linear in the span length: bracket counts are computed once and updated
 * as the suffix is peeled (the previous per-char full rescans were O(n²) on a
 * long run of unmatched `)`). Returns the endpoint core to classify and the
 * tail to preserve.
 */
function splitTrailingProse(whole: string): { core: string; tail: string } {
  let end = whole.length;
  let tail = '';
  const counts = countBrackets(whole);
  while (end > 0) {
    const ch = whole[end - 1]!;
    if (ch === ']' || ch === ')' || ch === '}') {
      const opener = ch === ']' ? '[' : ch === ')' ? '(' : '{';
      // The closer is structural when the prefix before it has an unmatched
      // opener. With counts describing whole[0..end) (which includes ch), this
      // is `openCount >= closeCount` (closeCount includes ch).
      if (counts[opener] >= counts[ch]) break;
      counts[ch]--;
      tail = ch + tail;
      end--;
    } else if (ENDPOINT_PROSE_PUNCT.has(ch)) {
      tail = ch + tail;
      end--;
    } else {
      break;
    }
  }
  return { core: whole.slice(0, end), tail };
}

/** Classify a scheme-less endpoint core (host[:port][/path…]). */
function bareEndpointIsLocal(core: string): boolean {
  const authority = core.split(/[/?#]/)[0] ?? '';
  if (authority.startsWith('[')) {
    // Canonicalise through WHATWG so dotted-mapped (`::ffff:192.168.1.1`) and
    // non-compressed loopback (`0:0:0:0:0:0:0:1`) resolve to a normal form.
    try {
      const parsed = new URL(`http://${authority}`);
      return isPrivateOrLocalHostname(normalizedHost(parsed.hostname));
    } catch {
      // Malformed bracketed literal: fail closed for a privacy redaction.
      return true;
    }
  }
  const portColon = authority.lastIndexOf(':');
  const host = portColon >= 0 && /^\d{1,5}$/.test(authority.slice(portColon + 1))
    ? authority.slice(0, portColon)
    : authority;
  return isPrivateOrLocalHostname(host);
}

/**
 * Replace every local/private endpoint span in free prose with `replacement`.
 * Covers any `scheme://` URL (http/https/ssh/…) including bracketed IPv6 and
 * parenthesized paths/queries, plus scheme-less private IP endpoints and
 * definitive local-suffix hosts. Public endpoints are left untouched. Used by
 * card prose scrubbing when `hideLocalAddresses` is enabled.
 */
export function redactLocalEndpointSpans(text: string, replacement: string): string {
  if (!text) return text;
  return text.replace(ENDPOINT_RE, whole => {
    const { core, tail } = splitTrailingProse(whole);
    if (!core) return whole;
    const isUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(core) || core.startsWith('//');
    const local = isUrl ? isLocalAddressUrl(core) : bareEndpointIsLocal(core);
    return local ? `${replacement}${tail}` : whole;
  });
}

/** Card link fields of a body that point at this machine. A body the host
 * vetted before persisting it for replay trusts these when it is sent again. */
export function localJumpTargets(content: string, msgType: string, context: LocalAddressContext = {}): string[] {
  if (msgType !== 'interactive' && msgType !== 'post') return [];
  let parsed: unknown;
  try { parsed = JSON.parse(content); } catch { return []; }
  const ctx = contextFor(context);
  const found: string[] = [];
  const visit = (node: unknown, key: string | undefined): void => {
    if (typeof node === 'string') {
      if (key && LINK_KEYS.has(key) && localDestination(node, ctx)) found.push(node);
    } else if (Array.isArray(node)) {
      for (const item of node) visit(item, undefined);
    } else if (node && typeof node === 'object') {
      for (const [childKey, child] of Object.entries(node)) if (!OPAQUE_SUBTREES.has(childKey)) visit(child, childKey);
    }
  };
  visit(parsed, undefined);
  return found;
}

export function prepareLocalAddressContent(
  content: string, msgType = 'text', context: LocalAddressContext = {},
): string {
  if (msgType === 'text') return sanitizeLocalAddressText(content, context);
  if (msgType !== 'interactive' && msgType !== 'post') return content;
  let parsed: unknown;
  try { parsed = JSON.parse(content); }
  catch {
    // A malformed safe body still gets the provider's normal validation;
    // malformed bodies carrying local addresses cannot skip the policy.
    if (sanitizeLocalAddressText(content, context) !== content) throw new LocalAddressOutboundError();
    return content;
  }
  const clean = sanitizeLocalAddressNode(parsed, context);
  return JSON.stringify(clean) === JSON.stringify(parsed) ? content : JSON.stringify(clean);
}

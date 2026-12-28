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

const URL_BRACKETED_IPV6_ZONE = /^((?:[a-z][a-z0-9+.-]*:)?[/\\]*[^/?#@]*@?\[[0-9a-f:.]+)(?:%25|%)[0-9a-z._-]+(\])/i;
const NETWORK_URL_PREFIX = /^(?:(?:https?|wss?|ftp):|[a-z][a-z0-9+.-]*:\/\/|\/\/)/i;

function stripIpv6ZoneInUrl(value: string): string {
  return value.replace(URL_BRACKETED_IPV6_ZONE, '$1$2');
}

function parseUrlNormalized(value: string): URL | undefined {
  const cleaned = stripIpv6ZoneInUrl(value.replace(/[\t\r\n]+/g, ''));
  try {
    return new URL(cleaned);
  } catch {
    return undefined;
  }
}

/**
 * Canonicalize any host (including non-special URL hosts, abbreviated/octal/hex
 * IPv4, expanded IPv6, IPv6 zone suffixes, IDNA and percent-encoded hosts) via
 * WHATWG special-scheme URL parsing. Returns undefined when malformed so
 * callers can fail closed.
 */
function canonicalizeHost(rawHost: string): string | undefined {
  let bare = rawHost.trim();
  if (!bare) return undefined;
  if (bare.startsWith('[') && bare.endsWith(']')) {
    bare = bare.slice(1, -1).trim();
  }
  if (!bare) return undefined;
  if (bare.includes(':')) {
    const zoneAt = bare.indexOf('%');
    if (zoneAt >= 0) bare = bare.slice(0, zoneAt);
    if (!bare) return undefined;
  }
  if (/[\s/?#@\\]/.test(bare)) return undefined;
  try {
    const url = new URL(`http://${bare.includes(':') ? `[${bare}]` : bare}`);
    if (!url.hostname) return undefined;
    return normalizedHost(url.hostname);
  } catch {
    return undefined;
  }
}

function parseIpv6Hextets(host: string): number[] | undefined {
  if (!host.includes(':')) return undefined;
  let body = host.toLowerCase();
  let embeddedLow: [number, number] | undefined;
  const lastColon = body.lastIndexOf(':');
  const tail = body.slice(lastColon + 1);
  if (tail.includes('.')) {
    const parts = tail.split('.');
    if (parts.length !== 4 || parts.some(p => !/^(?:0|[1-9]\d{0,2})$/.test(p))) return undefined;
    const nums = parts.map(Number);
    if (nums.some(n => n > 255)) return undefined;
    embeddedLow = [((nums[0]! << 8) | nums[1]!), ((nums[2]! << 8) | nums[3]!)];
    body = body.slice(0, lastColon);
    if (body.endsWith(':')) body += ':';
  }
  const targetGroups = embeddedLow ? 6 : 8;
  const doubleColons = body.split('::');
  if (doubleColons.length > 2) return undefined;
  const parseGroup = (segment: string): number[] | undefined => {
    if (!segment) return [];
    const parts = segment.split(':');
    const out: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return undefined;
      out.push(parseInt(part, 16));
    }
    return out;
  };
  let groups: number[];
  if (doubleColons.length === 2) {
    const left = parseGroup(doubleColons[0]!);
    const right = parseGroup(doubleColons[1]!);
    if (!left || !right) return undefined;
    const missing = targetGroups - left.length - right.length;
    if (missing < 1) return undefined;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const parsed = parseGroup(body);
    if (!parsed || parsed.length !== targetGroups) return undefined;
    groups = parsed;
  }
  if (embeddedLow) groups.push(embeddedLow[0], embeddedLow[1]);
  return groups.length === 8 ? groups : undefined;
}

function formatEmbeddedIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

/**
 * Extract an embedded IPv4 address from RFC IPv6 transition prefixes:
 * - ::ffff:0:0/96 (IPv4-mapped)
 * - ::ffff:0:0:0/96 (RFC 2765 IPv4-translated)
 * - ::/96 (RFC 4291 IPv4-compatible, excluding :: and ::1)
 * - 64:ff9b::/96 (RFC 6052 well-known NAT64)
 * - 2002::/16 (RFC 3056 6to4)
 */
function extractEmbeddedIpv4(h: readonly number[]): string | undefined {
  if (h.length !== 8) return undefined;
  const h0 = h[0]!, h1 = h[1]!, h2 = h[2]!, h3 = h[3]!, h4 = h[4]!, h5 = h[5]!, h6 = h[6]!, h7 = h[7]!;
  // ::ffff:0:0/96 (IPv4-mapped)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return formatEmbeddedIpv4(h6, h7);
  }
  // ::ffff:0:0:0/96 (IPv4-translated / SIIT)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
    return formatEmbeddedIpv4(h6, h7);
  }
  // ::/96 (IPv4-compatible), excluding unspecified (::) and loopback (::1)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    if (h6 === 0 && (h7 === 0 || h7 === 1)) return undefined;
    return formatEmbeddedIpv4(h6, h7);
  }
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return formatEmbeddedIpv4(h6, h7);
  }
  // 2002::/16 (6to4)
  if (h0 === 0x2002) {
    return formatEmbeddedIpv4(h1, h2);
  }
  return undefined;
}

function isLoopbackOrUnspecifiedIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some(p => !/^(?:0|[1-9]\d{0,2})$/.test(p))) return false;
  const nums = parts.map(Number);
  if (nums.some(n => n > 255)) return false;
  return nums[0] === 127 || nums[0] === 0;
}

function isLocalServiceHost(host: string, ctx: Context): boolean {
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')
    || host === '::' || host === '::1'
    || isLoopbackOrUnspecifiedIpv4(host)
    || ctx.hosts.has(host)) {
    return true;
  }
  const hextets = parseIpv6Hextets(host);
  if (hextets) {
    const embedded = extractEmbeddedIpv4(hextets);
    if (embedded && (isLoopbackOrUnspecifiedIpv4(embedded) || ctx.hosts.has(embedded))) {
      return true;
    }
  }
  return false;
}

function escaped(value: string): string {
  return value.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
}

function contextFor(input: LocalAddressContext): Context {
  const hosts = new Set<string>();
  const addHost = (raw: string | undefined): void => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    const canonical = canonicalizeHost(trimmed);
    if (canonical) {
      hosts.add(canonical);
    } else {
      const normalized = normalizedHost(trimmed);
      if (normalized) hosts.add(normalized);
    }
  };
  addHost(hostname());
  addHost(hostname().split('.')[0]);
  for (const host of input.localHosts ?? []) addHost(host);
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) addHost(entry.address);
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
  const homePath = homedir().replace(/\\/g, '/').replace(/\/+$/, '');
  const hostPaths = [...roots, homePath].filter(root => root && root !== '/').map(escaped);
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
  const mappedLoopback = '::ffff:(?:(?:127|0)(?:\\.\\d{1,3}){3}|(?:7f[0-9a-f]{2}|0{1,4}):[0-9a-f]{1,4})';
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
    hostPaths: hostPaths.length
      ? new RegExp('(?<![\\w/])(?:' + hostPaths.join('|') + ')(?=/|$)[^\\s<>"\\x27\\x60，。、；！？()[\\]]*', 'gu')
      : /(?!)/gu,
    hostNames: new RegExp('(?<![\\w.-])(?:(?:(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)*localhost|127(?:\\.\\d{1,3}){3}|' + hostNames.join('|') + ')(?::\\d+)?' + machineAddress + ')(?![\\w.:-])' + hostPath, 'giu'),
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

function decodePercentOnce(input: string): string {
  if (!input.includes('%')) return input;
  return input.replace(/(?:%[0-9a-fA-F]{2})+/g, seq => {
    try {
      return decodeURIComponent(seq);
    } catch {
      return seq.replace(/%[0-9a-fA-F]{2}/g, byte => {
        const code = parseInt(byte.slice(1), 16);
        return code < 0x80 ? String.fromCharCode(code) : byte;
      });
    }
  });
}

function decoded(value: string): string {
  let out = md.utils.unescapeAll(value.trim());
  // Bounded segment decoding recognizes percent-encoded local destinations
  // even when a sibling parameter carries malformed escapes such as %ZZ.
  for (let i = 0; i < 4; i++) {
    const next = decodePercentOnce(out);
    if (next === out) break;
    out = next;
  }
  return out;
}

function localServiceUrl(value: string, ctx: Context, failClosedOnMalformed = false): boolean {
  const url = parseUrlNormalized(value);
  if (!url) return failClosedOnMalformed && NETWORK_URL_PREFIX.test(value.trim());
  if (!url.hostname) return false;
  const host = canonicalizeHost(url.hostname);
  if (host === undefined) return true;
  return isLocalServiceHost(host, ctx);
}

// Remote wrappers (Lark's open-in-client link, login redirects) carry their
// target in the query, path or fragment; a local target makes the link local.
const LOCAL_NESTED_SCHEME = /(?:^|[?&=#/,;(\s])(?:file:(?:(?:[a-z][:|])?[\\/]|\.{1,2}[\\/])|(?:vscode(?:-insiders)?|vscode-remote|cursor|idea|jetbrains|subl|atom|skill):[\\/])/i;
// Scheme starts only at a scheme/non-word boundary: without it the engine
// retries the greedy scheme token at every position inside a long colonless
// word (e.g. a 100k-char URL path), which is quadratic. Nested URLs follow
// delimiters such as `=`, `&`, `#`, `/`, `(` or whitespace, all allowed.
const NESTED_URL_RE = /(?<![A-Za-z0-9+.-])(?:(?:https?|wss?|ftp):[/\\]+|[a-z][a-z0-9+.-]*:\/\/)(?:[^\s/?#&"'<>\\,;)\]@]*@)?(?:\[[^\]\s"'<>\\]+\]|[^\s/?#&"'<>\\,;)\]@:]+)(?::\d*)?|(?:^|[?&=#,;(\s])(\/\/(?:[^\s/?#&"'<>\\,;)\]@]*@)?(?:\[[^\]\s"'<>\\]+\]|[a-z0-9%][^\s/?#&"'<>\\,;)\]@:]*)(?::\d*)?)/gi;

function extractNestedUrlCandidates(target: string, skipOuterAtZero = false): string[] {
  const candidates: string[] = [];
  for (const match of target.matchAll(NESTED_URL_RE)) {
    if (match[1] !== undefined) {
      if (skipOuterAtZero && match.index === 0 && match[0].startsWith('//')) continue;
      candidates.push(match[1]);
    } else {
      if (skipOuterAtZero && match.index === 0) continue;
      candidates.push(match[0]);
    }
  }
  return candidates;
}

function carriesLocalUrl(target: string, ctx: Context): boolean {
  const cleaned = target.replace(/[\t\r\n]+/g, '');
  if (LOCAL_NESTED_SCHEME.test(cleaned)) return true;
  for (const nested of extractNestedUrlCandidates(cleaned, false)) {
    const candidate = nested.startsWith('//') ? 'https:' + nested : nested;
    if (localServiceUrl(candidate, ctx, true)) return true;
  }
  const outer = parseUrlNormalized(cleaned.startsWith('//') ? 'https:' + cleaned : cleaned);
  if (outer) {
    for (const [, paramVal] of outer.searchParams) {
      const value = decoded(paramVal).replace(/[\t\r\n]+/g, '');
      if (!value) continue;
      if (LOCAL_NESTED_SCHEME.test(value)) return true;
      if (NETWORK_URL_PREFIX.test(value)) {
        const candidate = value.startsWith('//') ? 'https:' + value : value;
        if (localServiceUrl(candidate, ctx, true)) return true;
      }
      for (const nested of extractNestedUrlCandidates(value, false)) {
        const candidate = nested.startsWith('//') ? 'https:' + nested : nested;
        if (localServiceUrl(candidate, ctx, true)) return true;
      }
    }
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
  if (target.startsWith('//')) return localServiceUrl('https:' + target, ctx, true) || carriesLocalUrl(target, ctx);
  if (LOCAL_SCHEME.test(target) || ROOT_PATH.test(target) || inWorkspace(target, ctx)) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
    return localServiceUrl(target, ctx, NETWORK_URL_PREFIX.test(target)) || carriesLocalUrl(target, ctx);
  }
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

/** Check whether the `[` at `start` is the start of a CommonMark reference
 * definition line (`^ {0,3}(?:> ?)* {0,3}[label]:`) or a `[label]:` line
 * inside a fenced code block. Used by `scrubLinks` so non-IPv6 definitions
 * stay intact for `removeLocalReferenceDefinitions` and fenced code examples
 * are not rewritten as shortcut links. */
function isLineStartRefDefOrFenced(input: string, start: number, fencedRanges: readonly [number, number][]): boolean {
  for (const [fStart, fEnd] of fencedRanges) {
    if (start >= fStart && start < fEnd) return true;
    if (fStart > start) break;
  }
  const lineStart = input.lastIndexOf('\n', start - 1) + 1;
  const prefix = input.slice(lineStart, start);
  // Reference definitions may sit inside nested lists and blockquotes in
  // any order (`- - [label]:`, `> - [label]:`, `- > [label]:`).
  return isContainerOnlyPrefix(prefix);
}

/** Whether a line prefix before `[` consists only of whitespace and CommonMark
 * blockquote/list container markers, repeated for nesting. A prefix with no
 * marker allows at most three spaces (four spaces would be indented code). */
function isContainerOnlyPrefix(prefix: string): boolean {
  if (/^ {0,3}$/.test(prefix)) return true;
  let rest = prefix;
  while (rest.length > 0) {
    const marker = /^ {0,3}(?:>[ \t]*|[-*+][ \t]+|\d{1,9}[.)][ \t]+)/.exec(rest);
    if (!marker) return false;
    rest = rest.slice(marker[0].length);
  }
  return true;
}

function collectFencedCodeRanges(input: string): Array<[number, number]> {
  if (!input.includes('```') && !input.includes('~~~')) return [];
  const lines = splitTextLines(input);
  const ranges: Array<[number, number]> = [];
  let fence: { char: '`' | '~'; length: number; quoteDepth: number; start: number } | undefined;
  for (const line of lines) {
    const { depth: quoteDepth, rest } = parseQuotePrefix(line.content);
    const content = stripContainerMarkers(rest);
    if (fence) {
      if (quoteDepth < fence.quoteDepth) {
        ranges.push([fence.start, line.start]);
        fence = undefined;
      } else {
        if (quoteDepth === fence.quoteDepth) {
          const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(rest);
          if (closeMatch && closeMatch[1]![0] === fence.char && closeMatch[1]!.length >= fence.length) {
            ranges.push([fence.start, line.end]);
            fence = undefined;
          }
        }
        continue;
      }
    }
    const openFence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content);
    if (openFence && (openFence[1]![0] === '~' || !openFence[2]!.includes('`'))) {
      fence = {
        char: openFence[1]![0] as '`' | '~',
        length: openFence[1]!.length,
        quoteDepth,
        start: line.start,
      };
    }
  }
  if (fence) ranges.push([fence.start, input.length]);
  return ranges;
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
  const fencedRanges = localDefinitions.size ? collectFencedCodeRanges(input) : [];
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
      let isFullOrCollapsedRef = false;
      if (input[pos] === '[') {
        const close = md.helpers.parseLinkLabel(state, pos, true);
        work += (close < 0 ? input.length : close) - pos;
        if (close < 0) continue;
        reference = input.slice(pos + 1, close) || label;
        pos = close + 1;
        isFullOrCollapsedRef = true;
      }
      const normalized = md.utils.normalizeReference(reference);
      if (localDefinitions.has(normalized)) {
        // A line like "[::]:8080/health" is also a Markdown reference definition.
        // Match the whole endpoint before link rewriting strips its brackets.
        if (!isFullOrCollapsedRef && input[labelEnd + 1] === ':') {
          if (isIP(label) === 6) {
            const hostAt = new RegExp(ctx.bracketedHostNames, 'iyu');
            hostAt.lastIndex = start;
            if (hostAt.test(input) && hostAt.lastIndex > labelEnd + 1) {
              replacements.push({ start, end: hostAt.lastIndex, text: ctx.internalFile });
              start = hostAt.lastIndex - 1;
              continue;
            }
            // A bracket-only match is not a numeric endpoint. Fall through to
            // the normal local-reference label instead of manufacturing a new definition.
          } else if (isIP(label.trim()) !== 6 && isLineStartRefDefOrFenced(input, start, fencedRanges)) {
            // Preserve the `[label]:` header so removeLocalReferenceDefinitions
            // can delete the full (possibly multi-line / blockquoted) definition
            // and keep fenced code block examples untouched.
            start = labelEnd;
            continue;
          }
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
    const cleaned = removeLocalReferenceDefinitions(out, localDefinitions, tail);
    out = cleaned.text;
    tail = cleaned.tail;
  }
  if (tail >= 0) out = neutralizeClosers(out, tail, localDefinitions, ctx);
  return out;
}

interface TextLine {
  start: number;
  end: number;
  content: string;
  eol: string;
}

function splitTextLines(text: string): TextLine[] {
  const lines: TextLine[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      const cr = i > start && text[i - 1] === '\r';
      const contentEnd = cr ? i - 1 : i;
      lines.push({
        start,
        end: i + 1,
        content: text.slice(start, contentEnd),
        eol: cr ? '\r\n' : '\n',
      });
      start = i + 1;
    }
  }
  if (start < text.length) {
    lines.push({
      start,
      end: text.length,
      content: text.slice(start),
      eol: '',
    });
  }
  return lines;
}

function parseQuotePrefix(line: string): { depth: number; rest: string } {
  const m = /^((?: {0,3}> ?)*)/.exec(line);
  const prefix = m ? m[1]! : '';
  let depth = 0;
  for (let i = 0; i < prefix.length; i++) if (prefix[i] === '>') depth++;
  return { depth, rest: line.slice(prefix.length) };
}

/** Strip leading CommonMark blockquote/list container markers (any order,
 * repeated for nested lists) so a fence or definition header is reachable. */
function stripContainerMarkers(line: string): string {
  let rest = line;
  for (;;) {
    const marker = /^ {0,3}(?:>[ \t]*|[-*+][ \t]+|\d{1,9}[.)][ \t]+)/.exec(rest);
    if (!marker) return rest;
    rest = rest.slice(marker[0].length);
  }
}

// CommonMark limits a link label to 999 characters; titles have no small
// line limit, so bound the multi-line scan by characters instead of lines.
const REF_LABEL_MAX_CHARS = 999;
const REF_TITLE_MAX_CHARS = 20_000;

// CommonMark backslash escapes: a closer preceded by an odd run of backslashes
// is escaped and does not close the title.
function hasUnescapedCloser(line: string, closer: string): boolean {
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== closer) continue;
    let backslashes = 0;
    let j = i - 1;
    while (j >= 0 && line[j] === '\\') {
      backslashes++;
      j--;
    }
    if (backslashes % 2 === 0) return true;
  }
  return false;
}

function consumeRefTitleLines(
  lines: readonly TextLine[],
  startLine: number,
  firstLineRemainder: string,
): number | undefined {
  const trimmed = firstLineRemainder.trimStart();
  if (!trimmed || !"\"'(".includes(trimmed[0]!)) return undefined;
  const opener = trimmed[0]!;
  const closer = opener === '(' ? ')' : opener;
  // Gather the contiguous continuation block once and parse it a single time
  // (linear even for a very long title). A blank line ends the definition.
  const parts = [trimmed];
  let lastGathered = startLine;
  let total = trimmed.length;
  let overflow = total > REF_TITLE_MAX_CHARS;
  for (let j = startLine + 1; j < lines.length; j++) {
    const cont = stripContainerMarkers(lines[j]!.content);
    if (cont.trim() === '') break;
    lastGathered = j;
    if (overflow) {
      // Past the budget, only scan cheaply for an unescaped closing delimiter.
      if (hasUnescapedCloser(cont, closer)) break;
      continue;
    }
    parts.push(cont);
    total += cont.length + 1;
    if (total > REF_TITLE_MAX_CHARS) overflow = true;
  }
  const combined = parts.join('\n');
  const parsed = md.helpers.parseLinkTitle(combined, 0, combined.length);
  if (parsed.ok) {
    // Only accept a title whose own closing line has no trailing prose; the
    // rest of that line is a paragraph when the title is invalid.
    const closeLineRemainder = (combined.slice(parsed.pos).split('\n')[0] ?? '').trim();
    if (closeLineRemainder !== '') return undefined;
    // Remove through the line holding the closing delimiter; later gathered
    // lines (e.g. a following paragraph) stay intact.
    const newlines = (combined.slice(0, parsed.pos).match(/\n/g) ?? []).length;
    return startLine + newlines;
  }
  // A title opener was present but the bounded scan could not confirm its
  // end: fail closed and remove the gathered continuation lines.
  return overflow ? lastGathered : undefined;
}

/**
 * Remove CommonMark link reference definitions whose labels are in
 * `localDefinitions`, including nested list/blockquote definitions, labels
 * with escaped brackets (`[a\]b]:`), multi-line destinations and optional
 * continuation titles, while skipping fenced code blocks and keeping `tail`
 * aligned.
 */
function removeLocalReferenceDefinitions(
  text: string,
  localDefinitions: Set<string>,
  tail: number,
): { text: string; tail: number } {
  const lines = splitTextLines(text);
  let out = '';
  let removed = 0;
  let fence: { char: '`' | '~'; length: number; quoteDepth: number } | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const { depth: quoteDepth, rest } = parseQuotePrefix(line.content);
    const content = stripContainerMarkers(rest);

    if (fence) {
      if (quoteDepth < fence.quoteDepth) {
        fence = undefined;
      } else {
        out += text.slice(line.start, line.end);
        if (quoteDepth === fence.quoteDepth) {
          const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(content);
          if (closeMatch && closeMatch[1]![0] === fence.char && closeMatch[1]!.length >= fence.length) {
            fence = undefined;
          }
        }
        continue;
      }
    }

    const openFence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content);
    if (openFence && (openFence[1]![0] === '~' || !openFence[2]!.includes('`'))) {
      fence = {
        char: openFence[1]![0] as '`' | '~',
        length: openFence[1]!.length,
        quoteDepth,
      };
      out += text.slice(line.start, line.end);
      continue;
    }

    let defEndLine = i;
    let label: string | undefined;
    let afterColon: string | undefined;
    const single = /^ {0,3}\[((?:\\.|[^[\]\\\n])+)\]:(.*)$/.exec(content);
    if (single) {
      label = single[1]!;
      afterColon = single[2]!;
    } else if (/^ {0,3}\[(?:\\.|[^[\]\\\n])*$/.test(content)) {
      let acc = content.replace(/^ {0,3}\[/, '');
      for (let j = i + 1; j < lines.length && acc.length <= REF_LABEL_MAX_CHARS; j++) {
        const cont = stripContainerMarkers(lines[j]!.content);
        if (cont.trim() === '') break;
        const close = /^((?:\\.|[^[\]\\\n])*)\]:(.*)$/.exec(cont);
        if (close) {
          acc += '\n' + close[1]!;
          label = acc;
          afterColon = close[2]!;
          defEndLine = j;
          break;
        }
        if (/^(?:\\.|[^[\]\\\n])*$/.test(cont)) {
          acc += '\n' + cont;
        } else {
          break;
        }
      }
    }

    if (label === undefined || afterColon === undefined
      || !localDefinitions.has(md.utils.normalizeReference(label))) {
      out += text.slice(line.start, line.end);
      continue;
    }

    let lastRemoved = defEndLine;
    const afterTrimmed = afterColon.trim();
    if (afterTrimmed === '') {
      if (defEndLine + 1 < lines.length) {
        const destLine = stripContainerMarkers(lines[defEndLine + 1]!.content);
        const destStart = destLine.length - destLine.trimStart().length;
        if (destStart < destLine.length) {
          const dest = md.helpers.parseLinkDestination(destLine, destStart, destLine.length);
          if (dest.ok) {
            lastRemoved = defEndLine + 1;
            const tailAfterDest = destLine.slice(dest.pos);
            if (tailAfterDest.trim() === '') {
              if (lastRemoved + 1 < lines.length) {
                const nextLine = stripContainerMarkers(lines[lastRemoved + 1]!.content);
                const titleEnd = consumeRefTitleLines(lines, lastRemoved + 1, nextLine);
                if (titleEnd !== undefined) lastRemoved = titleEnd;
              }
            } else {
              const titleEnd = consumeRefTitleLines(lines, lastRemoved, tailAfterDest);
              if (titleEnd !== undefined) lastRemoved = titleEnd;
            }
          }
        }
      }
    } else {
      const destStart = afterColon.length - afterColon.trimStart().length;
      const dest = md.helpers.parseLinkDestination(afterColon, destStart, afterColon.length);
      if (dest.ok) {
        const tailAfterDest = afterColon.slice(dest.pos);
        if (tailAfterDest.trim() === '') {
          if (lastRemoved + 1 < lines.length) {
            const nextLine = stripContainerMarkers(lines[lastRemoved + 1]!.content);
            const titleEnd = consumeRefTitleLines(lines, lastRemoved + 1, nextLine);
            if (titleEnd !== undefined) lastRemoved = titleEnd;
          }
        } else {
          const titleEnd = consumeRefTitleLines(lines, lastRemoved, tailAfterDest);
          if (titleEnd !== undefined) lastRemoved = titleEnd;
        }
      }
    }

    const spanStart = line.start;
    const spanEnd = lines[lastRemoved]!.end;
    if (tail >= 0 && spanStart < tail) {
      removed += Math.min(spanEnd, tail) - spanStart;
    }
    i = lastRemoved;
  }

  return { text: out, tail: tail >= 0 ? tail - removed : -1 };
}

function scrubText(input: string, ctx: Context): string {
  if (!ctx.prose) return input;
  const linked = scrubLinks(input, ctx);
  const scrubAddress = (address: string): string => {
    const trailing = /[.,;:]+$/.exec(address)?.[0] ?? '';
    const value = trailing ? address.slice(0, -trailing.length) : address;
    return (inWorkspace(value, ctx) ?? ctx.internalFile) + trailing;
  };
  const scrubBareEndpoint = (match: string): string => {
    const { core, tail } = splitTrailingProse(match);
    if (!core || !bareEndpointIsLocal(core, ctx, true)) return match;
    return ctx.internalFile + tail;
  };
  const scrubSegment = (segment: string): string => segment
    .replace(ADDRESS_TOKEN, scrubAddress)
    .replace(ctx.hostPaths, scrubAddress)
    .replace(ctx.bracketedHostNames, ctx.internalFile)
    .replace(ctx.hostNames, ctx.internalFile)
    .replace(BARE_ENDPOINT_RE, scrubBareEndpoint);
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
    const value = splitTrailingProse(match[0]).core;
    if (!value) continue;
    const url = parseUrlNormalized(value.startsWith('//') ? 'https:' + value : value);
    if (!url || !url.hostname || LOCAL_SCHEME.test(value)) continue;
    spans.push({ start: match.index!, end: match.index! + value.length, originalUrl: value });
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
  if (parts.length !== 4 || parts.some(p => !/^(?:0|[1-9]\d{0,2})$/.test(p))) return false;
  const nums = parts.map(Number);
  if (nums.some(n => n > 255)) return false;
  const [a, b, c, d] = nums as [number, number, number, number];
  return a === 0
    || a === 10
    || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 255 && b === 255 && c === 255 && d === 255);
}

function isPrivateOrLocalHostname(rawHost: string): boolean {
  const host = canonicalizeHost(rawHost);
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')
    || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan')
    // RFC 8375 special-use home network domain (and its subdomains).
    || host === 'home.arpa' || host.endsWith('.home.arpa')
    || host === '0.0.0.0' || host === '::' || host === '::1') {
    return true;
  }
  if (isPrivateOrLocalIpv4(host)) return true;
  const hextets = parseIpv6Hextets(host);
  if (hextets) {
    const h0 = hextets[0]!;
    const h1 = hextets[1]!;
    const h2 = hextets[2]!;
    // Unspecified (::) and loopback (::1)
    if (hextets.slice(0, 7).every(h => h === 0) && (hextets[7] === 0 || hextets[7] === 1)) return true;
    // ULA (fc00::/7), link-local (fe80::/10), deprecated site-local (fec0::/10), multicast (ff00::/8)
    if ((h0 & 0xfe00) === 0xfc00
      || (h0 & 0xffc0) === 0xfe80
      || (h0 & 0xffc0) === 0xfec0
      || (h0 & 0xff00) === 0xff00) {
      return true;
    }
    // RFC 8215 local-use NAT64 prefix (64:ff9b:1::/48)
    if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0x0001) return true;
    const embedded = extractEmbeddedIpv4(hextets);
    if (embedded && isPrivateOrLocalIpv4(embedded)) return true;
    return false;
  }
  // Bare single-label hostname (e.g. `http://devbox:8800/...`) has no public DNS suffix.
  if (!host.includes('.') && !host.includes(':')) return true;
  return false;
}

function isLocalAddressUrlInner(value: string, ctx: Context, depth: number): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (depth > 4) return true;
  if (localDestination(trimmed, ctx)) return true;
  const parsed = parseUrlNormalized(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed);
  if (!parsed) return true;
  if (isPrivateOrLocalHostname(parsed.hostname)) return true;
  for (const [, paramVal] of parsed.searchParams) {
    const cleanVal = decoded(paramVal).replace(/[\t\r\n]+/g, '');
    if (!cleanVal) continue;
    if (LOCAL_NESTED_SCHEME.test(cleanVal)) return true;
    if (NETWORK_URL_PREFIX.test(cleanVal) && isLocalAddressUrlInner(cleanVal, ctx, depth + 1)) {
      return true;
    }
    for (const nested of extractNestedUrlCandidates(cleanVal, false)) {
      if (isLocalAddressUrlInner(nested, ctx, depth + 1)) return true;
    }
  }
  const decodedFull = decoded(trimmed).replace(/[\t\r\n]+/g, '');
  if (LOCAL_NESTED_SCHEME.test(decodedFull)) return true;
  for (const nested of extractNestedUrlCandidates(decodedFull, true)) {
    if (isLocalAddressUrlInner(nested, ctx, depth + 1)) return true;
  }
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
  return isLocalAddressUrlInner(trimmed, ctx, 0);
}

// One combined pass. The URL-like alternative is tried first and consumes the
// whole span, so the bare-endpoint alternative can never re-carve a public URL's
// path (e.g. `https://example.com/home.arpa`). It covers `scheme://…`,
// special-scheme single-slash/backslash variants (`http:/…`, `http:\…`) and
// protocol-relative `//…`. The URL class keeps bracket IPv6 authorities
// (`http://[fd00::1]:8800/…`), dotted-mapped IPv6 (`[::ffff:192.168.1.1]`) and
// parentheses/brackets in a path or query (`/s/(x)?viewToken=…`) in one match.
const ENDPOINT_URL_PART = '(?<![\\w.])(?:(?:[a-z][a-z0-9+.-]*:)?//|(?:https?|wss?|ftp|file):[/\\\\]+)[^\\s<>"\'`，。、；！？]+';
// One IPv4 part as WHATWG accepts it: decimal (1-3 digits), octal (`0177`)
// or hex (`0xff`); the host parser canonicalizes shorthand forms such as
// `127.1` and the integer/hex spellings.
const IPV4_PART = '(?:0[xX][0-9a-fA-F]+|0[0-7]+|\\d{1,3})';
// Full dotted quad, optionally with the root trailing dot. It stays
// context-free so bare IP endpoints are masked even without a port.
const IPV4_QUAD = `(?:${IPV4_PART}\\.){3}${IPV4_PART}(?!\\d)\\.?(?![A-Za-z0-9.-])`;
// 2-3 part shorthand (`127.1`) overlaps common version strings (`10.2.3`),
// so only accept it when followed by an explicit port.
const IPV4_SHORT = `(?:${IPV4_PART}\\.){1,2}${IPV4_PART}(?!\\d)(?=:\\d{1,5})`;
// Single-part integer/octal/hex IPv4 (`0`, `0177`, `017700000001`,
// `2130706433.`, `0x7f000001.`), optionally root-dotted. Endpoint context
// is required to avoid matching build numbers and versions.
const IPV4_INT = '(?:0[xX][0-9a-fA-F]{1,8}|0[0-7]{1,12}|\\d{1,10})\\.?(?=:\\d{1,5})(?!\\d)';
const ENDPOINT_BARE_PART = [
  // A host authority never starts right after `/` (that is a path segment, and
  // URL-like spans are already consumed by the alternative above).
  '(?<![\\w./])',
  '(?:',
  // bracketed IPv6 (must contain a colon) or dotted IPv4, with optional zone.
  // Requiring an IP-shaped body keeps the prose pass from re-matching an
  // internal-file placeholder such as `[F]` followed by `:port/path`.
  '\\[(?:[0-9a-fA-F:.]*:[0-9a-fA-F:.]*|[0-9]{1,3}(?:\\.[0-9]{1,3}){3})(?:%[\\w.-]+)?\\]',
  `|${IPV4_QUAD}`,
  `|${IPV4_SHORT}`,
  `|${IPV4_INT}`,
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
// Bare endpoints only, for the prose pass that must keep unrelated RFC1918
// peers readable (narrow classification via `isLocalServiceHost`).
const BARE_ENDPOINT_RE = new RegExp(`(?:${ENDPOINT_BARE_PART})`, 'gi');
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

/** Extract the host authority from a scheme-less endpoint core. A malformed
 * bracket literal is reported as `malformed` so callers fail closed. */
function bareEndpointHost(core: string): { host: string; malformed: boolean } {
  const authority = core.split(/[/?#]/)[0] ?? '';
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close < 0) return { host: '', malformed: true };
    const after = authority.slice(close + 1);
    if (after && !/^:\d{1,5}$/.test(after)) return { host: '', malformed: true };
    return { host: authority.slice(0, close + 1), malformed: false };
  }
  const portColon = authority.lastIndexOf(':');
  const host = portColon >= 0 && /^\d{1,5}$/.test(authority.slice(portColon + 1))
    ? authority.slice(0, portColon)
    : authority;
  return { host, malformed: false };
}

/** Classify a scheme-less endpoint core (host[:port][/path…]). With `narrow`,
 * only loopback/unspecified/this-host addresses count (prose contract: unrelated
 * RFC1918 peers stay readable); otherwise all private ranges count. */
function bareEndpointIsLocal(core: string, ctx?: Context, narrow = false): boolean {
  const { host, malformed } = bareEndpointHost(core);
  if (malformed) return true;
  const canonical = canonicalizeHost(host);
  if (canonical === undefined) return true;
  return narrow && ctx
    ? isLocalServiceHost(canonical, ctx)
    : isPrivateOrLocalHostname(canonical);
}

/**
 * Replace every local/private endpoint span in free prose with `replacement`.
 * Covers any `scheme://` URL (http/https/ssh/…), special-scheme single-slash
 * variants (`http:/…`), bracketed IPv6 and parenthesized paths/queries, plus
 * scheme-less private IP endpoints and definitive local-suffix hosts. Public
 * endpoints are left untouched. Used by card prose scrubbing when
 * `hideLocalAddresses` is enabled.
 */
export function redactLocalEndpointSpans(text: string, replacement: string): string {
  if (!text) return text;
  return text.replace(ENDPOINT_RE, whole => {
    const { core, tail } = splitTrailingProse(whole);
    if (!core) return whole;
    const isUrl = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:https?|wss?|ftp|file):[/\\]|\/\/)/i.test(core);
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

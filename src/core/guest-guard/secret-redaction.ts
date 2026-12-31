import { CREDENTIAL_TOKEN_PATTERNS, redactJwtRuns } from '../credential-shapes.js';
import { hasVisitorPolicy } from './visitor-policy-switch.js';

/**
 * Credentials in what a Bot with a visitor policy sends to chat.
 *
 * The tool guard decides what a visitor's turn may read. This is the last step
 * after it: an answer the owner approved, or a file nobody thought of as
 * sensitive, can still carry a key. Only things shaped like a credential are
 * replaced; it cannot recognise a secret that reads like ordinary prose.
 *
 * Every pass is linear in the text: this runs on each streaming card frame.
 */
const REDACTED = '[REDACTED]';

const LARK_ACCESS_TOKEN = /(?<![A-Za-z0-9_-])[ut]-(?=[A-Za-z_.-]{0,64}\d)[A-Za-z0-9_.-]{24,}/g;
const AUTH_HEADER = /(\b(?:proxy-)?authorization["']?[ \t]{0,4}[:=][ \t]{0,4}["']?(?:bearer|basic|token|digest)[ \t]{1,4})([^\s"'`,;，；<${]{8,})/gi;
const BEARER = /(\bbearer[ \t]{1,4})([A-Za-z0-9_\-.~+/=]{12,})/gi;
const COOKIE_HEADER = /(\b(?:set-)?cookie["']?[ \t]{0,4}[:=：＝︰][ \t]{0,4}["']?)([^\s=;"'`]{1,128}=[^\r\n"'`]{4,})/gi;
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@"'`]{0,128}:)([^\s/@"'`]{1,256})(?=@)/gi;
const URL_TOKEN = /(\bhttps?:\/\/)([^\s/:@"'`]{8,256})(?=@)/gi;

const SECRET_WORD = 'secret[_-]?key|token|secret|passw(?:or)?d|passphrase|pwd|api[_-]?key|access[_-]?key(?:[_-]?id)?|private[_-]?key|encrypt(?:ion)?[_-]?key|signing[_-]?key|credential|authorization';
const KEY_VALUE = new RegExp(
  `(?<![A-Za-z0-9])([A-Za-z0-9_-]{0,64}?(?:${SECRET_WORD})|密码|密钥|口令|令牌)(["'\`]{0,2}[ \\t]{0,4}(?:[:=：＝︰]|=>|%3d)[ \\t]{0,4}["'\`]?)([^\\s"'\`,;，；。、]{8,512})`, 'gi');
/** Lark and pagination "tokens" name a resource, not a credential. */
const RESOURCE_TOKEN = /(?:^|[_-]|(?<=[a-z]))(?:page|file|doc|docx|obj|object|node|space|wiki|app|spreadsheet|sheet|folder|image|img|media|minutes?|base|bitable|table|next|parent|drive|whiteboard|board|resource|view|sync|continuation|cancellation|max|min|eos|bos|pad)[_-]?token$/i;

/** Code that names a secret is not the secret: `apiKey = process.env.KEY_2`. */
function looksGenerated(value: string): boolean {
  if (!/\d/.test(value) || !/[A-Za-z]/.test(value)) return false;
  if (/^[$%<{([]/.test(value) || value.includes('(') || value.includes('${')) return false;
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(value)) return false;
  return !/^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+[;,)]*$/.test(value);
}

/** A key block counts from its first line, so a cut-off one is covered too. */
function redactPrivateKeys(text: string): string {
  let from = text.indexOf('-----BEGIN ');
  if (from < 0) return text;
  let out = '';
  let at = 0;
  while (from >= 0) {
    const label = /^-----BEGIN ([A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?)-----/.exec(text.slice(from, from + 80));
    if (!label) { from = text.indexOf('-----BEGIN ', from + 11); continue; }
    const footer = `-----END ${label[1]}-----`;
    const end = text.indexOf(footer, from);
    out += `${text.slice(at, from)}${REDACTED}`;
    if (end < 0) return out;
    at = end + footer.length;
    from = text.indexOf('-----BEGIN ', at);
  }
  return out + text.slice(at);
}

export function redactSecrets(text: string): string {
  let out = redactJwtRuns(redactPrivateKeys(text));
  for (const pattern of CREDENTIAL_TOKEN_PATTERNS) out = out.replace(pattern, REDACTED);
  return out
    .replace(LARK_ACCESS_TOKEN, REDACTED)
    .replace(AUTH_HEADER, `$1${REDACTED}`)
    .replace(BEARER, (whole: string, scheme: string, value: string) =>
      looksGenerated(value) ? `${scheme}${REDACTED}` : whole)
    .replace(COOKIE_HEADER, `$1${REDACTED}`)
    .replace(URL_PASSWORD, `$1${REDACTED}`)
    .replace(URL_TOKEN, `$1${REDACTED}`)
    .replace(KEY_VALUE, (whole: string, key: string, separator: string, value: string) =>
      value.startsWith('[') || RESOURCE_TOKEN.test(key) || !looksGenerated(value)
        ? whole : `${key}${separator}${REDACTED}`);
}

/** Card links and callback payloads are the host's own; only shown text counts. */
const NOT_SHOWN = new Set(['url', 'href', 'pc_url', 'ios_url', 'android_url', 'default_url', 'multi_url',
  'value', 'confirm_value', 'form_value', 'behaviors']);

function redactNode<T>(node: T): T {
  if (typeof node === 'string') return redactSecrets(node) as T;
  if (Array.isArray(node)) return node.map(redactNode) as T;
  if (!node || typeof node !== 'object') return node;
  return Object.fromEntries(Object.entries(node).map(([key, child]) =>
    [key, NOT_SHOWN.has(key) ? child : redactNode(child)])) as T;
}

/** One outbound Lark body, in the wire form of its message type. */
export function redactMessageSecrets(content: string, msgType: string): string {
  if (msgType !== 'interactive' && msgType !== 'post') return msgType === 'text' ? redactSecrets(content) : content;
  let parsed: unknown;
  try { parsed = JSON.parse(content); } catch { return redactSecrets(content); }
  const clean = JSON.stringify(redactNode(parsed));
  return clean === JSON.stringify(parsed) ? content : clean;
}

/** Reply text of `larkAppId`, for paths that do not end in a Lark message body:
 * files, rendered images, document comments, replies sent as the owner. */
export function withoutReplySecrets(larkAppId: string | undefined, text: string): string {
  return hasVisitorPolicy(larkAppId) ? redactSecrets(text) : text;
}

/** A Bot with a visitor policy never posts something shaped like a credential,
 * whichever session, card or stream frame it came from. */
export function withoutMessageSecrets(larkAppId: string | undefined, content: string, msgType: string): string {
  return hasVisitorPolicy(larkAppId) ? redactMessageSecrets(content, msgType) : content;
}

/** Part of a card, for writers that patch one element. */
export function withoutNodeSecrets<T>(larkAppId: string | undefined, node: T): T {
  return hasVisitorPolicy(larkAppId) ? redactNode(node) : node;
}

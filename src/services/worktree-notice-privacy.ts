/**
 * Audience-aware privacy presentation for host-generated auto-worktree notices
 * (#4961).
 *
 * The model-output policy (`local-address-policy.ts`) rewrites prose where model
 * output enters, while the Lark transport deliberately runs host prose through
 * `linkFieldContext` (`linkFieldsOnly: true`) so admin diagnostics keep their
 * cwd/paths. Auto-worktree notices are HOST prose and are posted straight into
 * the group/topic anchor, so that transport choice leaves their absolute host
 * paths intact — the leak #4961 reports. This module is the explicit choke
 * point for those notices:
 *
 *   - {@link worktreeNoticeRedacted} decides the audience decision from the
 *     per-bot switch + chat type + operator;
 *   - {@link scrubWorktreeNoticeText} applies the shared deterministic policy
 *     to an already-composed notice and backstops arbitrary absolute paths the
 *     policy's finite root list does not enumerate (git/fs stderr can name
 *     sibling worktree dirs under any root).
 *
 * Server logs keep the raw paths (the callers log `baseDir`/`error` directly);
 * only the chat-bound text is redacted here.
 */
import { hostname as osHostname, networkInterfaces } from 'node:os';
import { getBot } from '../bot-registry.js';
import { DAEMON_COMMANDS, FORCE_TOPIC_COMMANDS } from '../core/command-schema.js';
import { hideLocalAddressesFor } from '../im/lark/local-address-switch.js';
import { sanitizeLocalAddressNode, sanitizeLocalAddressText, type LocalAddressContext } from '../im/lark/local-address-policy.js';
import { localeForBot, t } from '../i18n/index.js';
import type { Locale } from '../i18n/types.js';

export type WorktreeNoticeChatType = 'group' | 'p2p' | string | undefined;

/**
 * Whether auto-worktree notices for this delivery audience must omit host
 * absolute paths.
 *
 * The per-bot `hideLocalAddresses` switch is the master gate: off preserves the
 * historical raw copy for every audience. When on:
 *   - group / topic chats (`chatType === 'group'`) are public to every member,
 *     so they are always redacted — even when the operator is an admin;
 *   - a private (`p2p`) chat keeps full diagnostics only for a strict
 *     allowlist admin/owner (the same gate as `/botconfig`); any other or
 *     unknown sender is redacted;
 *   - an unknown chat type fails closed (redact): production callers always
 *     pass the session chatType, and headless/native-gateway notices only hit
 *     the server log anyway.
 */
export function worktreeNoticeRedacted(
  larkAppId: string,
  chatType: WorktreeNoticeChatType,
  senderOpenId?: string,
): boolean {
  if (!hideLocalAddressesFor(larkAppId)) return false;
  if (chatType === 'group') return true;
  if (chatType === 'p2p' && senderOpenId) {
    try {
      if (getBot(larkAppId).resolvedAllowedUsers.includes(senderOpenId)) return false;
    } catch {
      // Bot deregistered mid-flight: fall through to fail-closed redaction.
    }
  }
  return true;
}

/**
 * Absolute filesystem path token for the host-notice backstop. The shared
 * policy already masks the standard roots (/home, /root, /tmp, /data*, …) and
 * the workspace root; this catches any OTHER absolute POSIX path (at least one
 * segment after the leading slash) or Windows drive path. Delimiters mirror the
 * policy's prose token boundaries so punctuation and CJK text stay outside.
 */
const PATH_BODY = String.raw`[^\s<>"'` + '`' + String.raw`，。、；！？()\[\]{}]`;
/**
 * Absolute filesystem path token for the host-notice backstop. The shared
 * policy already masks the standard roots (/home, /root, /tmp, /data*, …) and
 * the workspace root; this catches any OTHER absolute POSIX path, including a
 * one-segment generated target such as `/repo-wt-1`. Delimiters mirror the
 * policy's prose token boundaries so punctuation and CJK text stay outside.
 * Slash-command examples (`/cd <路径>`, `/repo <路径|项目名>`) are protected
 * separately by {@link COMMAND_TOKEN_RE} before this runs.
 */
const ABSOLUTE_PATH_TOKEN = new RegExp(
  String.raw`(?:[A-Za-z]:[\\/]${PATH_BODY}*|(?<![\w./@-])/${PATH_BODY}+)`,
  'g',
);
/**
 * Whole bot slash-command tokens (the schema is the single source of truth)
 * that must survive the path backstop in instructional prose. A trailing
 * boundary keeps `/repo` from protecting the longer path `/repo-wt-1`
 * (the `-` is a path-name continuation), so generated one-segment targets are
 * still masked.
 */
/**
 * Allowed character immediately AFTER a command token for it to count as a
 * real slash command (a phrase separator, never a path-name continuation).
 * Anything else — letters/digits, `!=$%&@_-./+` and the like — means the
 * `/repo…` shape is a path prefix and must NOT be protected (the backstop then
 * masks the whole token). A whitelist avoids enumerating every legal filename
 * punctuation and fails closed on ambiguous shapes.
 */
const COMMAND_TRAILING_OK = String.raw`\s|$|[<>"'` + '`' + String.raw`，。、；：！？（）()\[\]{}「」『』]`;
const COMMAND_NAMES = [...new Set([...DAEMON_COMMANDS, ...FORCE_TOPIC_COMMANDS])].sort((a, b) => b.length - a.length);
const COMMAND_TOKEN_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_./@-])(?:${COMMAND_NAMES.map(escapeRegExp).join('|')})(?=${COMMAND_TRAILING_OK})`,
  'gu',
);
/** Quoted absolute paths may contain spaces (git stderr wraps them in quotes).
 *  Run BEFORE the policy, whose tokenizer truncates at whitespace. */
const QUOTED_ABS_PATH = /(['"])((?:[A-Za-z]:[\\/]|\/)[^'"]*)\1/g;
/** `scheme:///absolute/path` has an EMPTY host (e.g. git:///data00/x); the
 *  leading-slash lookbehind cannot see past the third slash, so match it whole. */
const EMPTY_HOST_SCHEME_PATH = /[a-z][a-z0-9+.-]*:\/\/\/[^\s<>"'`，。、；！？()\[\]{}]+/gi;
const TRAILING_PUNCT = /[.,;:!?。，；：！？'")\]]+$/;
/** Remote network URLs are protected from the path backstop so a push error
 *  keeps e.g. https://github.com/owner/repo.git readable. */
const REMOTE_URL_TOKEN = /[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`，。、；！？()\[\]{}]+/gi;
/** Stream/kernel pseudo paths the shared policy deliberately keeps readable. */
const SAFE_PSEUDO_PATH = /^\/(?:dev\/(?:null|stdin|stdout|stderr|fd(?:\/\d+)?)|proc\/(?:self|thread-self|\d+)(?:\/task\/\d+)?\/(?:cwd|root))$/;

function internalLabel(larkAppId: string, locale?: Locale): string {
  return t('card.local_address.internal_file', undefined, locale ?? localeForBot(larkAppId));
}

/** Hostnames of THIS machine (lower-cased) for URL locality checks. */
function localHostNames(): Set<string> {
  const names = new Set<string>(['localhost', osHostname().toLowerCase(), osHostname().split('.')[0]!.toLowerCase()]);
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) names.add(entry.address.toLowerCase());
  }
  return names;
}

/** A URL worth preserving verbatim: non-empty host that is not loopback/this host. */
function isRemoteNetworkUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (!url.hostname) return false;
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '::1' || /^127\./.test(host) || host === '0.0.0.0') return false;
    return !localHostNames().has(host);
  } catch {
    return false;
  }
}

function maskPathToken(token: string, label: string): string {
  const trailing = token.match(TRAILING_PUNCT)?.[0] ?? '';
  const pathPart = token.slice(0, token.length - trailing.length);
  if (pathPart === '/' || SAFE_PSEUDO_PATH.test(pathPart)) return token;
  return `${label}${trailing}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Read all target paths structurally attached to a caught worktree error
 *  (`WorktreePathError.worktreePaths`, with a legacy single `worktreePath`).
 *  Kept here rather than imported from git-worktree so the many narrow
 *  vi.mock factories of that module do not need to expose the symbol. */
export function attachedWorktreePaths(e: unknown): string[] {
  if (!e || typeof e !== 'object') return [];
  const record = e as { worktreePaths?: unknown; worktreePath?: unknown };
  const raw = Array.isArray(record.worktreePaths)
    ? record.worktreePaths
    : typeof record.worktreePath === 'string'
      ? [record.worktreePath]
      : [];
  return raw.filter((p): p is string => typeof p === 'string' && p.length > 0);
}

/**
 * Replace exact known host-path values with the label, including paths that
 * contain whitespace (the regex tokenizers truncate at spaces). Longest first;
 * a trailing boundary refuses a value that is only a prefix of a longer path
 * name so sibling paths (`/repo` vs `/repo-wt-x`) are left whole for the
 * backstop. Returns the text unchanged when there is nothing to replace.
 */
function replaceKnownPaths(text: string, literalPaths: readonly (string | undefined | null)[], label: string): string {
  const known = literalPaths
    .filter((p): p is string => !!p && p.length > 0)
    .sort((a, b) => b.length - a.length);
  let work = text;
  for (const knownPath of known) {
    // A `.` counts as a continuation only when it starts a file extension
    // (`.old`); a sentence period followed by whitespace still terminates.
    const re = new RegExp(
      `(?<![\\w./@-])${escapeRegExp(knownPath)}`
      + '(?![\\w/\\\\-])(?!\\.[A-Za-z0-9_-])',
      'g',
    );
    work = work.replace(re, () => label);
  }
  return work;
}

/** Paths carried as data by worktree, Node fs and file-lock errors. */
export function attachedHostDiagnosticPaths(error: unknown): string[] {
  if (!error || typeof error !== 'object') return [];
  const { path, dest, lockPath } = error as { path?: unknown; dest?: unknown; lockPath?: unknown };
  return [...attachedWorktreePaths(error), ...[path, dest, lockPath].filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  )];
}

/** Card callback subtrees that are execution inputs and must stay byte-identical.
 *  Mirrors the policy's OPAQUE_SUBTREES wire keys. */
const CARD_OPAQUE_KEYS = new Set(['value', 'confirm_value', 'form_value']);

/** Literal-redact known paths in rendered card strings, descending everywhere
 *  except opaque callback subtrees (so resume/rebuild actions keep their
 *  cwd values). */
function literalRedactCardNode(node: unknown, literalPaths: readonly string[], label: string): unknown {
  if (typeof node === 'string') return replaceKnownPaths(node, literalPaths, label);
  if (Array.isArray(node)) return node.map(item => literalRedactCardNode(item, literalPaths, label));
  if (node && typeof node === 'object') {
    return Object.fromEntries(Object.entries(node).map(([key, value]) => [
      key,
      CARD_OPAQUE_KEYS.has(key) ? value : literalRedactCardNode(value, literalPaths, label),
    ]));
  }
  return node;
}

/**
 * Scrub a composed host notice for a redacted audience. No-op when the bot has
 * the switch off. `baseDir` is added as a workspace root so paths inside the
 * default project resolve to the policy's relative-reference treatment; the
 * backstop then removes any remaining absolute path token (including quoted
 * paths with spaces and empty-host scheme URLs).
 */
export function scrubWorktreeNoticeText(
  larkAppId: string,
  text: string,
  baseDir?: string,
  locale?: Locale,
  literalPaths?: readonly (string | undefined | null)[],
): string {
  if (!text || !hideLocalAddressesFor(larkAppId)) return text;
  const label = internalLabel(larkAppId, locale);

  // 0) Structured known-path values are interpolated UNQUOTED into templates
  //    (e.g. `/cd /data00/Secret Team/x`). Replace each exact value as a
  //    literal BEFORE any regex pass so spaces/newlines stay inside the path
  //    and the surrounding command template (`/cd <路径>`) is untouched.
  let work = replaceKnownPaths(text, literalPaths ?? [], label);

  // 1) Quoted absolute paths can contain spaces; handle before the policy
  //    tokenizer truncates them at whitespace.
  work = work.replace(QUOTED_ABS_PATH, (_m, quote: string, inner: string) =>
    `${quote}${maskPathToken(inner, label)}${quote}`);

  // 2) Run the shared deterministic policy (standard roots, workspace-relative
  //    refs, markdown links, local schemes).
  const context: LocalAddressContext = {
    ...(baseDir ? { workspaceRoots: [baseDir] } : {}),
    internalFileLabel: label,
    unavailableLinkLabel: t('card.local_address.unavailable_link', undefined, locale ?? localeForBot(larkAppId)),
  };
  work = sanitizeLocalAddressText(work, context);

  // 3) Protect genuinely-remote URLs from the generic path backstop.
  const urls: string[] = [];
  work = work.replace(REMOTE_URL_TOKEN, url => {
    if (!isRemoteNetworkUrl(url)) return url;
    urls.push(url);
    return `\u0000BMURL${urls.length - 1}\u0000`;
  });

  // 4) Backstop: empty-host scheme URLs, then any remaining absolute token.
  //    Protect whole bot command examples first so `/cd <路径>` survives while
  //    `/repo-wt-1` (a path-name continuation) is still masked.
  const commands: string[] = [];
  work = work.replace(COMMAND_TOKEN_RE, cmd => {
    commands.push(cmd);
    return `\u0000BMCMD${commands.length - 1}\u0000`;
  });
  work = work.replace(EMPTY_HOST_SCHEME_PATH, () => label);
  work = work.replace(ABSOLUTE_PATH_TOKEN, token => maskPathToken(token, label));
  work = work.replace(/\u0000BMCMD(\d+)\u0000/g, (_m, index: string) => commands[Number(index)] ?? '');

  // 5) Restore remote URLs.
  return work.replace(/\u0000BMURL(\d+)\u0000/g, (_m, index: string) => urls[Number(index)] ?? '');
}

/**
 * Scrub an interactive card's PROSE for a redacted audience without rejecting
 * the card. Card link/button targets are preserved (the closed card's resume
 * is a callback value, not a URL); only rendered text/markdown strings are
 * masked. For a redacted audience, non-JSON input falls back to text scrubbing.
 * Other audiences get the original payload unchanged.
 */
export function scrubWorktreeCardForAudience(
  larkAppId: string,
  chatType: WorktreeNoticeChatType,
  senderOpenId: string | undefined,
  cardJson: string,
  workingDir?: string,
  locale?: Locale,
  literalPaths?: readonly (string | undefined | null)[],
): string {
  if (!worktreeNoticeRedacted(larkAppId, chatType, senderOpenId)) return cardJson;
  let node: unknown;
  try {
    node = JSON.parse(cardJson);
  } catch {
    return scrubWorktreeNoticeText(larkAppId, cardJson, workingDir, locale, literalPaths ?? [workingDir]);
  }
  const label = internalLabel(larkAppId, locale);
  // Literal-redact the known path in rendered prose first so a path containing
  // spaces is removed whole (the policy tokenizer truncates at whitespace),
  // while opaque callback subtrees are left intact.
  const knownPaths = literalPaths && literalPaths.length > 0 ? literalPaths : [workingDir];
  node = literalRedactCardNode(node, knownPaths.filter((p): p is string => !!p), label);
  const context: LocalAddressContext = {
    ...(workingDir ? { workspaceRoots: [workingDir] } : {}),
    internalFileLabel: label,
    unavailableLinkLabel: t('card.local_address.unavailable_link', undefined, locale ?? localeForBot(larkAppId)),
    // Preserve every link field: this is a host card we deliberately keep
    // deliverable; prose paths are still rewritten by scrubText.
    hostIssuedLink: () => true,
  };
  try {
    return JSON.stringify(sanitizeLocalAddressNode(node, context));
  } catch {
    return scrubWorktreeNoticeText(larkAppId, cardJson, workingDir, locale, knownPaths);
  }
}

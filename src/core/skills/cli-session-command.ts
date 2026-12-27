import { SEND_REFERENCES } from '../../skills/definitions.js';
import { isBuiltinSkillBodyOverridden } from '../../skills/effective-builtins.js';
import { readSendReference } from '../../skills/reply-style-guide.js';
import { isSafeSessionId, readSessionSkillManifest, SkillManifestReadError, SkillManifestParseError } from './manifest-store.js';
import { listSkillResources, readSkillEntrypoint, readSkillResource } from './resource-reader.js';
import { extractLegacySourcePathCandidates, isSafeRedactionCandidate, mergeRedactionCandidates } from './source-health.js';
import { builtinSkillContent, builtinSkillEntries, isWithheldFromWorkflowNodeSession } from '../../skills/injection-mode.js';
import type { SessionSkillManifest, SkillDiagnostic, SkillSource } from './types.js';
import { whiteboardEnabled } from '../../services/whiteboard-store.js';
import { workflowSessionKind } from '../../workflows/session-kind.js';
import { findActiveSessionIdsByCliSessionId } from '../../services/session-store.js';
import {
  extractOpencodeSessionIdFromEnv,
  resolveAmbientSessionCliId,
  resolveSharedServerActiveSessionId,
} from '../session-marker.js';

export interface SkillCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

function sessionIdFromEnv(env: Record<string, string | undefined>): string | undefined {
  return env.BOTMUX_SESSION_ID;
}

/** Doubao native conversation ids are decimal snowflakes. Mirrors
 *  DOUBAO_SESSION_ID in adapters/cli/doubao.ts; kept local so the lightweight
 *  skill CLI path does not pull in the TUI adapter module. */
const DOUBAO_CONVERSATION_ID_RE = /^\d{10,24}$/;

/** Reverse lookup handed to resolveSessionId. Kept narrower than the real
 *  store function (no dataDir) so the gating logic can be tested with a plain
 *  recording fake instead of a SQLite fixture. */
export type CliSessionIdLookup = (opts: {
  cliId: string;
  cliSessionId: string;
  requireSharedServerTransport?: string;
}) => string | readonly string[] | undefined;

export type AmbientSessionCliIdLookup = (
  sessionId: string,
) => ReturnType<typeof resolveAmbientSessionCliId>;

/**
 * Resolve the owning botmux session for a skill invocation.
 *
 * Normally BOTMUX_SESSION_ID is inherited from the CLI's tool shell. Both
 * Doubao's sbox and Antigravity's shared server launch tool shells from a
 * resident service without BotMux's pane env, but keep the native conversation
 * id (`MCP_VM_CONVERSATION_ID` for Doubao; `ANTIGRAVITY_ROOT_CONVERSATION_ID`
 * / `ANTIGRAVITY_CONVERSATION_ID` for Antigravity). Map that back to the
 * botmux session via the persisted cliSessionId binding. Unknown / ambiguous /
 * malformed ids stay undefined so the caller fails closed.
 */
export function resolveSessionId(
  env: Record<string, string | undefined>,
  lookup: CliSessionIdLookup = findActiveSessionIdsByCliSessionId,
  ambientLookup: AmbientSessionCliIdLookup = sessionId => resolveAmbientSessionCliId(undefined, sessionId),
): string | undefined {
  const rawExplicit = env.BOTMUX_SESSION_ID;
  if (rawExplicit !== undefined && rawExplicit !== '') {
    if (/[\x00-\x1f\x7f]/.test(rawExplicit)) return undefined;
    const trimmed = rawExplicit.trim();
    if (!trimmed || !isSafeSessionId(trimmed)) return undefined;
  }
  const explicit = rawExplicit?.trim();
  const opencodeSessionId = extractOpencodeSessionIdFromEnv(env);
  // Other CLIs keep their historical explicit-env precedence. OpenCode 2 must
  // first prove a unique active native binding because a shared service's
  // explicit env can belong to whichever client started the resident process.
  if (explicit && !opencodeSessionId) return explicit;

  let resolved: string | undefined;
  let lookupFailed = false;
  const doubaoId = env.MCP_VM_CONVERSATION_ID?.trim();
  if (doubaoId && DOUBAO_CONVERSATION_ID_RE.test(doubaoId)) {
    try {
      const owners = lookup({ cliId: 'doubao', cliSessionId: doubaoId });
      const matches = typeof owners === 'string' ? [owners] : owners ?? [];
      if (matches.length > 1) lookupFailed = true;
      else if (matches[0] !== undefined && !isSafeSessionId(matches[0])) lookupFailed = true;
      else resolved = matches[0];
    } catch {
      lookupFailed = true;
    }
  }
  const shared = resolveSharedServerActiveSessionId(undefined, env, ({
    cliId,
    cliSessionId,
    requireSharedServerTransport,
  }) => lookup({
    cliId,
    cliSessionId,
    ...(requireSharedServerTransport !== undefined ? { requireSharedServerTransport } : {}),
  }));

  let ambientIdentity: ReturnType<AmbientSessionCliIdLookup> | undefined;
  if (opencodeSessionId && explicit && !shared.opencode2Matched) {
    try {
      ambientIdentity = ambientLookup(explicit);
    } catch {
      return undefined;
    }
  }
  if (opencodeSessionId && (shared.conflicted
    || ambientIdentity?.conflicted
    || ambientIdentity?.cliId === 'opencode2')) {
    return undefined;
  }
  if (shared.opencode2Detected) {
    // A fresh per-invocation OpenCode 2 identity outranks stale ambient env,
    // but never outranks an ambiguous or partially unreadable identity set.
    if (lookupFailed || shared.conflicted || !shared.opencode2Matched || !shared.sessionId
      || !isSafeSessionId(shared.sessionId)) {
      return undefined;
    }
    if (resolved !== undefined && resolved !== shared.sessionId) return undefined;
    return shared.sessionId;
  }
  // No active opencode2 binding: this may be OpenCode v1 or another CLI, so
  // preserve its explicit env rather than failing it on the opencode2 lookup.
  if (explicit) return explicit;
  if (lookupFailed || shared.conflicted) return undefined;
  if (resolved !== undefined && shared.sessionId !== undefined && resolved !== shared.sessionId) {
    return undefined;
  }
  const candidate = resolved ?? shared.sessionId;
  return candidate !== undefined && isSafeSessionId(candidate) ? candidate : undefined;
}

/** The built-in botmux bridge skills — the ones the `prompt`-mode catalog
 *  advertises, so `botmux skill list` stays consistent with what the model was
 *  told even when there is no user-skill manifest. */
function builtinListEntries(env: Record<string, string | undefined>): Array<{ name: string; description: string }> {
  return builtinSkillEntries({
    asksViaHook: false,
    whiteboardEnabled: whiteboardEnabled(),
    sessionKind: workflowSessionKind(env),
  }).map((e) => ({ name: e.name, description: e.description }));
}

/** name\tdescription lines for the built-in bridge skills. */
function builtinListLines(env: Record<string, string | undefined>): string[] {
  return builtinListEntries(env).map((e) => `${e.name}\t${e.description}`.trimEnd());
}

function skillUsage(): string {
  return [
    'usage:',
    '  botmux skill list [--json]           list the skills available in this session (user + built-in)',
    '  botmux skill show <name>             print a skill\'s full SKILL.md',
    '  botmux skill resources <name>        list a skill\'s resource files',
    '  botmux skill read <name> <path>      print one of a skill\'s resource files',
  ].join('\n') + '\n';
}

/** JSON-safe view of a skill source: the kind plus non-path identifiers.
 *  Host roots (`root`, `path`, `originalPath`, `url`) are deliberately dropped
 *  so `skill list --json` never leaks where a skill lives on this machine. */
function jsonSkillSource(source: SkillSource | undefined): Record<string, string> {
  if (!source) return { type: 'unknown' };
  switch (source.type) {
    case 'bundled':
      return { type: 'bundled', packageName: source.packageName };
    case 'plugin':
      return { type: 'plugin', pluginId: source.pluginId };
    case 'git':
      return {
        type: 'git',
        ...(source.ref ? { ref: source.ref } : {}),
        ...(source.commit ? { commit: source.commit } : {}),
      };
    case 'github':
      return {
        type: 'github',
        owner: source.owner,
        repo: source.repo,
        ...(source.ref ? { ref: source.ref } : {}),
        ...(source.commit ? { commit: source.commit } : {}),
      };
    case 'agentbuddy':
      return {
        type: 'agentbuddy',
        identifier: source.identifier,
        ...(source.protocol ? { protocol: source.protocol } : {}),
        ...(source.collection ? { collection: source.collection } : {}),
        ...(source.group ? { group: source.group } : {}),
        ...(source.skill ? { skill: source.skill } : {}),
        ...(source.version ? { version: source.version } : {}),
      };
    case 'user':
    case 'project':
    case 'admin':
    case 'local-copy':
    case 'local-link':
      return { type: source.type };
    default: {
      const type = (source as { type?: unknown }).type;
      return { type: typeof type === 'string' && type ? type : 'unknown' };
    }
  }
}

interface KnownHostRedactions {
  urls: string[];
  paths: string[];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeHostCandidate(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = /^[A-Za-z]:[\\/]+$/.test(trimmed)
    ? trimmed.slice(0, 3)
    : trimmed.replace(/[\\/]+$/, '');
  return normalized.length > 1 ? normalized : null;
}

function isKnownUrlCandidate(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^[^\s/@]+@[^\s/:]+:/.test(value);
}

function isHostAbsolutePath(value: string): boolean {
  return value.startsWith('/')
    || value.startsWith('~/')
    || value.startsWith('~\\')
    || /^[A-Za-z]:[\\/]/.test(value)
    || value.startsWith('\\\\')
    || /^file:\/\//i.test(value);
}

/** Host paths and git source URLs a manifest diagnostic may mention: the
 *  working dir, every skill root / snapshot origin, and host-local path fields
 *  inside each source descriptor. Repo-relative `git`/`github` `source.path`
 *  values (e.g. `"skills"`, `"deploy"`) are intentionally excluded so ordinary
 *  diagnostic prose is never corrupted. Deduplicated and sorted longest-first
 *  so a short prefix (such as `workingDir=/home/alice`) cannot shadow a longer
 *  path (such as `rootDir=/home/alice/.botmux/skills/store/deploy`). */
function manifestHostPaths(manifest: SessionSkillManifest | null): KnownHostRedactions {
  if (!manifest) return { urls: [], paths: [] };
  const urls = new Set<string>();
  const paths = new Set<string>();
  const addPath = (raw: unknown): void => {
    const candidate = normalizeHostCandidate(raw);
    if (!candidate) return;
    if (isKnownUrlCandidate(candidate)) {
      urls.add(candidate);
      return;
    }
    if (isHostAbsolutePath(candidate)) paths.add(candidate);
  };
  const addGitUrl = (raw: unknown): void => {
    const candidate = normalizeHostCandidate(raw);
    if (!candidate) return;
    if (isKnownUrlCandidate(candidate)) urls.add(candidate);
    else if (isHostAbsolutePath(candidate)) paths.add(candidate);
  };

  addPath(manifest.workingDir);
  for (const skill of manifest?.prioritySkills ?? []) {
    addPath(skill.rootDir);
    if (skill.snapshotOf) addPath(skill.snapshotOf);
    const source = skill.source;
    if (!source) continue;
    switch (source.type) {
      case 'user':
      case 'project':
      case 'admin':
      case 'plugin':
        addPath(source.root);
        break;
      case 'local-copy':
        addPath(source.originalPath);
        break;
      case 'local-link':
        addPath(source.path);
        break;
      case 'git':
        addGitUrl(source.url);
        break;
      case 'github':
        break;
      default:
        break;
    }
  }
  return {
    urls: [...urls].sort((a, b) => b.length - a.length),
    paths: [...paths].sort((a, b) => b.length - a.length),
  };
}

/** Preserve non-manifest http(s) URLs so path rules never turn `https://…` into `https:<path>`. */
const HTTP_URL_RE = /https?:\/\/[^\s"'`()<>\[\],;]+/gi;

/** Common top-level POSIX directories that are host paths even as a single
 *  segment (unlike slash commands such as `/workflow` or `/compact`). */
const POSIX_TOP_LEVEL_ROOTS =
  '(?:Users|home|root|tmp|var|etc|opt|usr|srv|mnt|private|Volumes|proc|sys|dev|Library|Applications|System)';

const PATH_TOKEN_CHAR = `[^\\s"'\`()<>\\[\\],;]`;
const PATH_LEFT_BOUNDARY = '(^|[^A-Za-z0-9._/\\\\~-])';
const PATH_RIGHT_BOUNDARY = `(?=$|[^A-Za-z0-9_\\\\/.-]|\\.(?=$|[\\s"'\`()<>\\[\\],;]))`;
/** Right boundary for a path whose final component itself contains spaces:
 *  stop only at sentence punctuation, quotes/brackets, a newline, end of text,
 *  or whitespace followed by such a delimiter. A plain space followed by prose
 *  is not a boundary, so repair-guidance words are never absorbed. */
const PATH_SPACED_FINAL_BOUNDARY = `(?=$|[,;:!?)\\]}"'\`\\n]|\\.(?=$|[\\s"'\`()<>\\[\\],;])|\\s+(?:[.,;:!?)\\]}"'\`]|$))`;

function makeQuotedPathRe(quote: string): RegExp {
  const q = escapeRegExp(quote);
  const notQ = `[^\\r\\n${q}]`;
  const notQOrSep = `[^\\s\\\\/${q}]`;
  const body = [
    `[Ff][Ii][Ll][Ee]:\\/\\/${notQ}+`,
    `~[\\\\/]${notQ}*`,
    `[A-Za-z]:[\\\\/]${notQ}*`,
    `\\\\\\\\${notQOrSep}+\\\\[^\\\\/\\r\\n${q}]+(?:[\\\\/]${notQ}*)?`,
    `(?:\\.\\.[\\\\/])+${notQ}*`,
    `\\/${notQOrSep}+\\/${notQ}+`,
    `\\/${POSIX_TOP_LEVEL_ROOTS}\\/?`,
  ].join('|');
  return new RegExp(`(^|[\\s(=:,;\\[{<：，；（）【】])${q}(?:${body})${q}`, 'g');
}

const QUOTED_PATH_RES: ReadonlyArray<{ quote: string; re: RegExp }> = [
  { quote: '"', re: makeQuotedPathRe('"') },
  { quote: "'", re: makeQuotedPathRe("'") },
  { quote: '`', re: makeQuotedPathRe('`') },
];

const FILE_URI_RE = new RegExp(`${PATH_LEFT_BOUNDARY}([Ff][Ii][Ll][Ee]:\\/\\/${PATH_TOKEN_CHAR}+)`, 'g');
const UNC_PATH_RE = new RegExp(
  `${PATH_LEFT_BOUNDARY}(\\\\\\\\[^\\s\\\\/"'\`()<>\\[\\],;]+\\\\[^\\s\\\\/"'\`()<>\\[\\],;]+(?:[\\\\/]${PATH_TOKEN_CHAR}+)*)`,
  'g',
);
const WINDOWS_DRIVE_PATH_RE = new RegExp(`${PATH_LEFT_BOUNDARY}([A-Za-z]:[\\\\/]${PATH_TOKEN_CHAR}*)`, 'g');
const HOME_PATH_RE = new RegExp(`${PATH_LEFT_BOUNDARY}(~[\\\\/]${PATH_TOKEN_CHAR}*)`, 'g');
const RELATIVE_UP_PATH_RE = new RegExp(
  `${PATH_LEFT_BOUNDARY}((?:${PATH_TOKEN_CHAR}*[\\\\/])?(?:\\.\\.[\\\\/])+${PATH_TOKEN_CHAR}*)`,
  'g',
);
const POSIX_ABS_PATH_RE = new RegExp(
  `${PATH_LEFT_BOUNDARY}(\\/(?:[^\\s/"'\`()<>\\[\\],;]+\\/${PATH_TOKEN_CHAR}+|${POSIX_TOP_LEVEL_ROOTS}\\/?(?=$|[^A-Za-z0-9_/-])))`,
  'g',
);
const PATH_SUBPATH_COLLAPSE_RE = new RegExp(`<path>(?:[\\\\/]${PATH_TOKEN_CHAR}+)+`, 'g');

/** Strict (space-free) path component: no whitespace, separators, quotes,
 *  brackets, or sentence punctuation. */
const PATH_STRICT_SEG = `[^\\s\\\\/"'\`()<>\\[\\],;]+`;
/** Word atom inside a space-bearing component. Separators, quotes, brackets and
 *  sentence punctuation ('.', ':', ';') are excluded so a spaced component stops
 *  at the path boundary or the trailing sentence period (`at /path/My Skills.`)
 *  instead of absorbing following prose; the ':' exclusion also keeps it from
 *  swallowing a following `D:\` drive prefix. */
const PATH_SPACED_WORD = `[^\\s\\\\/"'\`()<>\\[\\],;.:]+`;
/** A path component that contains spaces (e.g. `Application Support`).
 *  Separators are horizontal whitespace only, so a component never crosses a
 *  newline into the next diagnostic line; the word count is capped so a greedy
 *  tail cannot swallow an unbounded run of guidance words. */
const PATH_SPACED_SEG = `${PATH_SPACED_WORD}(?:[ \\t]+${PATH_SPACED_WORD}){1,6}`;
/** One path component that is either strict or space-bearing. */
const PATH_COMP = `(?:${PATH_STRICT_SEG}|${PATH_SPACED_SEG})`;

/** Context that introduces a source path in the real diagnostic templates:
 *  `at ${sourcePath}.`, `from ${path}:`, and `: ${sourcePath}`. Anchoring the
 *  final-spaced rules to these delimiters keeps ordinary prose (e.g. a path
 *  followed by "because ...") from being mistaken for a spaced component. */
const DIAG_PATH_CONTEXT = `(^|[^A-Za-z0-9._/\\\\~-])((?:at|from|for)\\s|:\\s)`;

/** Rooted POSIX path whose FINAL component contains spaces, in a real
 *  diagnostic context (`at /home/alice/My Skills.`, `at /Users/Alice/Library/
 *  Application Support.`). The strict right boundary preserves the
 *  sentence-ending `.` and the repair guidance that follows it. */
const SPACED_FINAL_POSIX_PATH_RE = new RegExp(
  `${DIAG_PATH_CONTEXT}(`
    + `\\/${PATH_SPACED_SEG}(?:\\/${PATH_COMP})*`
    + `|\\/${PATH_STRICT_SEG}(?:\\/${PATH_COMP})*\\/${PATH_SPACED_SEG}(?:\\/${PATH_COMP})*`
    + `)${PATH_SPACED_FINAL_BOUNDARY}`,
  'g',
);

/** Windows drive path whose FINAL component contains spaces, in a real
 *  diagnostic context (`at D:\\Program Files.`, `at D:\\Acme Confidential
 *  Plans.`). */
const SPACED_FINAL_WINDOWS_PATH_RE = new RegExp(
  `${DIAG_PATH_CONTEXT}([A-Za-z]:[\\\\/]`
    + `(?:${PATH_SPACED_SEG}(?:[\\\\/]${PATH_COMP})*`
    + `|${PATH_STRICT_SEG}(?:[\\\\/]${PATH_COMP})*[\\\\/]${PATH_SPACED_SEG}(?:[\\\\/]${PATH_COMP})*)`
    + `)${PATH_SPACED_FINAL_BOUNDARY}`,
  'g',
);

/** `file://` URI whose path (or final component) contains spaces, in a real
 *  diagnostic context (`at file:///home/alice/Acme Confidential Plans.`).
 *  Space-free file URIs keep using FILE_URI_RE below. */
const SPACED_FINAL_FILE_URI_RE = new RegExp(
  `${DIAG_PATH_CONTEXT}([Ff][Ii][Ll][Ee]:\\/\\/[^\\s"'\`()<>\\[\\],;]*?${PATH_SPACED_SEG}(?:\\/${PATH_COMP})*)${PATH_SPACED_FINAL_BOUNDARY}`,
  'g',
);

/** Rooted POSIX path that contains a space in one of its components, with a
 *  space-free final component and a right boundary so trailing prose is never
 *  swallowed. Only space-bearing paths match; ordinary paths keep using the
 *  existing POSIX rule below. Closes the gap for real diagnostics embedding
 *  unquoted paths such as `/Users/Alice/Library/Application Support/Some Skill/foo`. */
const SPACED_POSIX_PATH_RE = new RegExp(
  `${PATH_LEFT_BOUNDARY}(`
    + `\\/${PATH_SPACED_SEG}(?:\\/${PATH_COMP})*\\/${PATH_STRICT_SEG}`
    + `|`
    + `\\/${PATH_STRICT_SEG}(?:\\/${PATH_STRICT_SEG})*\\/${PATH_SPACED_SEG}(?:\\/${PATH_COMP})*\\/${PATH_STRICT_SEG}`
    + `)${PATH_RIGHT_BOUNDARY}`,
  'g',
);

/** Windows drive path containing a space in a component, e.g.
 *  `D:\\Program Files\\Acme Tool\\SKILL.md` (separators may be `/` or `\\`). */
const SPACED_WINDOWS_PATH_RE = new RegExp(
  `${PATH_LEFT_BOUNDARY}([A-Za-z]:[\\\\/]`
    + `(?:${PATH_SPACED_SEG}(?:[\\\\/]${PATH_COMP})*[\\\\/]${PATH_STRICT_SEG}`
    + `|${PATH_STRICT_SEG}(?:[\\\\/]${PATH_STRICT_SEG})*[\\\\/]${PATH_SPACED_SEG}(?:[\\\\/]${PATH_COMP})*[\\\\/]${PATH_STRICT_SEG})`
    + `)${PATH_RIGHT_BOUNDARY}`,
  'g',
);

/** SCP-style git source addresses (`git@host:org/repo.git`) that are not among
 *  the manifest's known source URLs. Public http(s) URLs are split out and
 *  preserved before this segment is processed; everything matched here is a
 *  host/source identifier and is redacted. */
const SCP_GIT_URL_RE = new RegExp(`${PATH_LEFT_BOUNDARY}([A-Za-z0-9._-]+@[A-Za-z0-9.-]+:${PATH_TOKEN_CHAR}+)`, 'g');

/** Non-HTTP scheme URLs inside a text segment (`ssh://`, `git://`, `ftp://`);
 *  http(s) URLs were already preserved by the segment splitter. */
const NON_HTTP_SCHEME_URL_RE = new RegExp(
  `${PATH_LEFT_BOUNDARY}([A-Za-z][A-Za-z0-9+.-]*:\\/\\/${PATH_TOKEN_CHAR}+)`,
  'gi',
);

function replaceTokenPreservingPunctuation(token: string): string {
  if (token.endsWith(':')) return '<path>:';
  if (token.endsWith('.') && token.length >= 2) {
    const prev = token[token.length - 2];
    if (prev !== '.' && prev !== '/' && prev !== '\\') return '<path>.';
  }
  return '<path>';
}

function isWindowsDriveColonPrefix(text: string, colonOffset: number): boolean {
  if (colonOffset < 1 || text[colonOffset] !== ':') return false;
  const drive = text[colonOffset - 1] ?? '';
  if (!/[A-Za-z]/.test(drive)) return false;
  return colonOffset === 1 || !/[A-Za-z0-9_]/.test(text[colonOffset - 2] ?? '');
}

/** Replacement for a POSIX-shaped path match that must not split a Windows
 *  drive path (`C:/Users/...`): the match can start at the colon with the
 *  drive letter left outside, which would render `C:<path>`. Leave the whole
 *  match for the Windows drive rule. */
function replacePosixPathToken(
  text: string,
  match: string,
  prefix: string,
  token: string,
  offset: number,
): string {
  if (prefix === ':' && isWindowsDriveColonPrefix(text, offset)) return match;
  return `${prefix}${replaceTokenPreservingPunctuation(token)}`;
}

function replaceKnownEntries(text: string, entries: readonly string[]): string {
  let out = text;
  for (const entry of entries) {
    const isPosixEntry = entry.startsWith('/');
    const re = new RegExp(
      `${PATH_LEFT_BOUNDARY}(${escapeRegExp(entry)}(?:[\\\\/]${PATH_TOKEN_CHAR}+)*)${PATH_RIGHT_BOUNDARY}`,
      'g',
    );
    out = out.replace(re, (match, prefix: string, token: string, offset: number) => {
      // Do not split a Windows drive path like `C:/Users/alice/...` into `C:<path>`.
      if (isPosixEntry && prefix === ':' && isWindowsDriveColonPrefix(out, offset)) return match;
      return `${prefix}${replaceTokenPreservingPunctuation(token)}`;
    });
  }
  return out;
}

function redactNonUrlSegment(segment: string, knownPaths: readonly string[]): string {
  let out = segment;
  for (const { quote, re } of QUOTED_PATH_RES) {
    out = out.replace(re, (_match, prefix: string) => `${prefix}${quote}<path>${quote}`);
  }
  // Context-anchored final-spaced rules run FIRST: a path with several
  // space-bearing components (e.g. `/data00/work trees/my project/Acme Plans`)
  // must be claimed whole here; the unanchored intermediate rules below could
  // otherwise grab a strict word inside the final spaced component and leave
  // its tail (`Plans`) behind.
  out = out.replace(SPACED_FINAL_POSIX_PATH_RE, (_match, prefix: string, context: string, token: string) =>
    `${prefix}${context}${replaceTokenPreservingPunctuation(token)}`);
  out = out.replace(SPACED_FINAL_WINDOWS_PATH_RE, (_match, prefix: string, context: string, token: string) =>
    `${prefix}${context}${replaceTokenPreservingPunctuation(token)}`);
  out = out.replace(SPACED_FINAL_FILE_URI_RE, (_match, prefix: string, context: string, token: string) =>
    `${prefix}${context}${replaceTokenPreservingPunctuation(token)}`);
  out = out.replace(SPACED_POSIX_PATH_RE, (match, prefix: string, token: string, offset: number) =>
    replacePosixPathToken(out, match, prefix, token, offset));
  out = out.replace(SPACED_WINDOWS_PATH_RE, (_match, prefix: string, token: string) =>
    `${prefix}${replaceTokenPreservingPunctuation(token)}`);
  out = out.replace(SCP_GIT_URL_RE, (_match, prefix: string, token: string) =>
    `${prefix}${replaceTokenPreservingPunctuation(token)}`);
  out = out.replace(FILE_URI_RE, (_match, prefix: string, token: string) =>
    `${prefix}${replaceTokenPreservingPunctuation(token)}`);
  out = out.replace(NON_HTTP_SCHEME_URL_RE, (_match, prefix: string, token: string) =>
    `${prefix}${replaceTokenPreservingPunctuation(token)}`);
  out = replaceKnownEntries(out, knownPaths);
  out = out.replace(PATH_SUBPATH_COLLAPSE_RE, (match) => replaceTokenPreservingPunctuation(match));
  out = out.replace(UNC_PATH_RE, (_match, prefix: string, token: string) =>
    `${prefix}${replaceTokenPreservingPunctuation(token)}`);
  out = out.replace(WINDOWS_DRIVE_PATH_RE, (_match, prefix: string, token: string) =>
    `${prefix}${replaceTokenPreservingPunctuation(token)}`);
  out = out.replace(HOME_PATH_RE, (_match, prefix: string, token: string) =>
    `${prefix}${replaceTokenPreservingPunctuation(token)}`);
  out = out.replace(RELATIVE_UP_PATH_RE, (_match, prefix: string, token: string) =>
    `${prefix}${replaceTokenPreservingPunctuation(token)}`);
  out = out.replace(POSIX_ABS_PATH_RE, (_match, prefix: string, token: string) =>
    `${prefix}${replaceTokenPreservingPunctuation(token)}`);
  out = out.replace(PATH_SUBPATH_COLLAPSE_RE, (match) => replaceTokenPreservingPunctuation(match));
  return out;
}

/** Exact literal source-path candidates recorded by the preflight, longest
 *  first. The boundary check avoids replacing a prefix of a longer path and
 *  keeps the sentence-ending `.` and repair guidance intact. */
function redactExactCandidates(message: string, candidates: readonly string[] | undefined): string {
  if (!candidates || candidates.length === 0) return message;
  const ordered = [...candidates]
    .filter(isSafeRedactionCandidate)
    .sort((a, b) => b.length - a.length);
  let out = message;
  for (const candidate of ordered) {
    const re = new RegExp(
      `${PATH_LEFT_BOUNDARY}(${escapeRegExp(candidate)})${PATH_RIGHT_BOUNDARY}`,
      'g',
    );
    out = out.replace(re, (_match, prefix: string) => `${prefix}<path>`);
  }
  return out;
}

/** Redact one diagnostic message: exact internal source paths first, then the
 *  generic host-path rules for any free text left over. */
function redactDiagnosticMessage(
  message: string,
  manifest: SessionSkillManifest | null,
  known: KnownHostRedactions = manifestHostPaths(manifest),
): string {
  // New manifests carry structured redactionCandidates from preflight. Old
  // manifests lack the field; recover exact paths from the deterministic
  // formatter diagnostics so dotted / over-long / multi-space paths are
  // replaced precisely instead of falling through the capped regex rules.
  const candidates = mergeRedactionCandidates(
    manifest?.redactionCandidates,
    extractLegacySourcePathCandidates(manifest?.diagnostics),
  );
  return redactHostPaths(redactExactCandidates(message, candidates), known);
}

function redactHostPaths(message: string, known: KnownHostRedactions): string {
  // Manifest-owned git source URLs are redacted first, before preserving other http(s) URLs.
  const afterKnownUrls = replaceKnownEntries(message, known.urls);
  let out = '';
  let lastIndex = 0;
  for (const match of afterKnownUrls.matchAll(HTTP_URL_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      out += redactNonUrlSegment(afterKnownUrls.slice(lastIndex, idx), known.paths);
    }
    out += match[0];
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < afterKnownUrls.length) {
    out += redactNonUrlSegment(afterKnownUrls.slice(lastIndex), known.paths);
  }
  return out;
}

function parseSkillListArgs(listArgs: readonly string[]): { ok: true; json: boolean } | { ok: false; error: string } {
  let json = false;
  for (const arg of listArgs) {
    if (arg === '--json') {
      json = true;
      continue;
    }
    return {
      ok: false,
      error: `unknown argument for skill list: ${arg}\nusage: botmux skill list [--json]\n`,
    };
  }
  return { ok: true, json };
}

interface SkillListJsonSkill {
  name: string;
  description: string;
  source: Record<string, string>;
  tags: string[];
  version: string | null;
  /** Why this session resolved the skill: bot:include, bot:pack:<id>,
   *  plugin:<id>, or builtin. */
  priorityReason: string;
  /** True when the manifest entry points at this session's frozen snapshot. */
  snapshot: boolean;
}

interface SkillListJsonDiagnostic {
  level: SkillDiagnostic['level'];
  code: string;
  skillName?: string;
  message: string;
}

/** `skill list --json`: one parseable object with the same skill set the text
 *  listing shows, minus anything host-specific (absolute paths, file names). */
function skillListJson(
  sessionId: string,
  manifest: SessionSkillManifest | null,
  env: Record<string, string | undefined>,
): string {
  const knownPaths = manifestHostPaths(manifest);
  const skills: SkillListJsonSkill[] = [];
  for (const skill of manifest?.prioritySkills ?? []) {
    skills.push({
      name: skill.name,
      description: skill.description ?? '',
      source: jsonSkillSource(skill.source),
      tags: [...(skill.tags ?? [])],
      version: skill.version ?? null,
      priorityReason: skill.priorityReason,
      snapshot: !!skill.snapshotOf,
    });
  }
  for (const entry of builtinListEntries(env)) {
    skills.push({
      name: entry.name,
      description: entry.description,
      source: { type: 'builtin' },
      tags: [],
      version: null,
      priorityReason: 'builtin',
      snapshot: false,
    });
  }
  const diagnostics: SkillListJsonDiagnostic[] = (manifest?.diagnostics ?? []).map((d) => ({
    level: d.level,
    code: d.code,
    ...(d.skillName ? { skillName: d.skillName } : {}),
    message: redactDiagnosticMessage(typeof d.message === 'string' ? d.message : String(d.message ?? ''), manifest, knownPaths),
  }));
  return JSON.stringify({
    sessionId,
    delivery: manifest?.delivery ?? null,
    generatedAt: manifest?.generatedAt ?? null,
    skills,
    diagnostics,
  }, null, 2) + '\n';
}

/** `skill --help` / `-h` / `help` and `skill <sub> --help` must print usage
 *  without touching the session id or manifest. */
function isSkillHelpRequest(args: string[]): boolean {
  return args[0] === 'help' || args.some((arg) => arg === '--help' || arg === '-h');
}

export function runSkillSessionCommand(
  args: string[],
  env: Record<string, string | undefined> = process.env,
): SkillCommandResult {
  if (isSkillHelpRequest(args)) return { code: 0, stdout: skillUsage(), stderr: '' };
  const sub = args[0] ?? 'list';
  let listJson = false;
  if (sub === 'list') {
    const parsed = parseSkillListArgs(args.slice(1));
    if (!parsed.ok) return { code: 2, stdout: '', stderr: parsed.error };
    listJson = parsed.json;
  }
  const rawExplicitSessionId = env.BOTMUX_SESSION_ID;
  if (rawExplicitSessionId !== undefined && rawExplicitSessionId !== '') {
    const trimmedExplicit = rawExplicitSessionId.trim();
    if (/[\x00-\x1f\x7f]/.test(rawExplicitSessionId) || !isSafeSessionId(trimmedExplicit)) {
      return { code: 2, stdout: '', stderr: 'invalid BOTMUX_SESSION_ID\n' };
    }
  }
  // doubao sbox shells arrive without BOTMUX_SESSION_ID; resolve it from the
  // native conversation id and expose it through the canonical env so manifest
  // lookup and downstream helpers observe the same session identity.
  const resolvedSessionId = resolveSessionId(env);
  if (!resolvedSessionId && extractOpencodeSessionIdFromEnv(env)) {
    // A native OpenCode decision that failed must not silently reopen the
    // stale service-start env through built-ins or manifest lookup below.
    return { code: 2, stdout: '', stderr: 'missing BOTMUX_SESSION_ID\n' };
  }
  if (resolvedSessionId && resolvedSessionId !== env.BOTMUX_SESSION_ID) {
    env = { ...env, BOTMUX_SESSION_ID: resolvedSessionId };
  }
  // A session executing a workflow node does that node itself: it is not
  // offered the multi-bot dispatch skills or the workflow skills its kind does
  // not use, and asking for one by name gets the reason instead of "not found".
  if ((sub === 'show' || sub === 'resources' || sub === 'read') && args[1]
    && isWithheldFromWorkflowNodeSession(args[1], env)) {
    return {
      code: 1,
      stdout: '',
      stderr: `${args[1]} is not available while executing a workflow node: do this node's work in this session instead of starting a workflow or handing it to another bot.\n`,
    };
  }
  // Built-in botmux bridge skills are delivered by prompt-catalog (no user-skill
  // manifest), so `show <builtin>` must resolve even when a session has no user
  // skills registered. Check built-ins first for `show`.
  if (sub === 'show' || sub === 'resources' || sub === 'read') {
    const name = args[1];
    if (!name || (sub === 'read' && !args[2])) {
      return { code: 2, stdout: '', stderr: `usage: botmux skill ${sub} <name>${sub === 'read' ? ' <path>' : ''}\n` };
    }
    // An observe-only adopt pane is an already-running external process: it
    // deliberately receives neither BotMux session env nor skill injection.
    // Only trust a reply-style snapshot when all three worker-owned markers are
    // present; otherwise a global/native loader must render the stable default
    // guide instead of inheriting an unrelated ambient BOTMUX_REPLY_STYLE.
    const hasSessionReplyStyleSnapshot = !!env.BOTMUX_SESSION_ID
      && !!env.BOTMUX_LARK_APP_ID
      && Object.prototype.hasOwnProperty.call(env, 'BOTMUX_REPLY_STYLE');
    const builtinEnv = name === 'botmux-send' && !hasSessionReplyStyleSnapshot
      ? { ...env, BOTMUX_REPLY_STYLE: undefined }
      : env;
    const builtin = builtinSkillContent(name, builtinEnv);
    if (builtin) {
      if (sub === 'show') return { code: 0, stdout: builtin.endsWith('\n') ? builtin : builtin + '\n', stderr: '' };
      const hasReferences = name === 'botmux-send' && !isBuiltinSkillBodyOverridden(name);
      if (sub === 'resources') {
        const files = hasReferences ? Object.keys(SEND_REFERENCES) : [];
        return { code: 0, stdout: files.join('\n') + '\n', stderr: '' };
      }
      if (hasReferences) {
        const body = readSendReference(args[2], builtinEnv);
        return body === undefined
          ? { code: 1, stdout: '', stderr: 'built-in skill resource not found\n' }
          : { code: 0, stdout: body + '\n', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: `built-in skill ${name} has no resources\n` };
    }
  }
  const sessionId = sessionIdFromEnv(env)?.trim();
  if (!sessionId) return { code: 2, stdout: '', stderr: 'missing BOTMUX_SESSION_ID\n' };
  if (!isSafeSessionId(sessionId)) return { code: 2, stdout: '', stderr: 'invalid BOTMUX_SESSION_ID\n' };
  let manifest;
  try {
    manifest = readSessionSkillManifest(sessionId);
  } catch (err) {
    // Present-but-unreadable (sandbox/policy) or corrupt manifest — a real
    // fault, NOT "not found". Distinct message + exit 1 so the sandbox misconfig
    // is diagnosable instead of masquerading as an absent manifest (exit 2).
    if (err instanceof SkillManifestReadError) {
      return { code: 1, stdout: '', stderr: `skill manifest exists but is unreadable for session ${sessionId} (${(err.cause as any)?.code ?? 'read error'}) — check the file sandbox read-only policy: ${err.path}\n` };
    }
    if (err instanceof SkillManifestParseError) {
      return { code: 1, stdout: '', stderr: `skill manifest is corrupt for session ${sessionId}: ${err.path}\n` };
    }
    throw err;
  }
  if (!manifest) {
    // No user-skill manifest — still surface built-ins for discovery.
    if (sub === 'list') {
      if (listJson) return { code: 0, stdout: skillListJson(sessionId, null, env), stderr: '' };
      const lines = builtinListLines(env);
      return { code: 0, stdout: lines.join('\n') + (lines.length > 0 ? '\n' : ''), stderr: '' };
    }
    return { code: 2, stdout: '', stderr: `skill manifest not found for session ${sessionId}\n` };
  }
  try {
    if (sub === 'list') {
      if (listJson) return { code: 0, stdout: skillListJson(sessionId, manifest, env), stderr: '' };
      const userLines = manifest.prioritySkills.map((skill) => `${skill.name}\t${skill.description ?? ''}`.trimEnd());
      const lines = [...userLines, ...builtinListLines(env)];
      return { code: 0, stdout: lines.join('\n') + (lines.length > 0 ? '\n' : ''), stderr: '' };
    }
    if (sub === 'show') {
      const name = args[1];
      if (!name) return { code: 2, stdout: '', stderr: 'usage: botmux skill show <name>\n' };
      return { code: 0, stdout: readSkillEntrypoint(manifest, name).content, stderr: '' };
    }
    if (sub === 'read') {
      const name = args[1];
      const path = args[2];
      if (!name || !path) return { code: 2, stdout: '', stderr: 'usage: botmux skill read <name> <path>\n' };
      return { code: 0, stdout: readSkillResource(manifest, name, path).content, stderr: '' };
    }
    if (sub === 'resources') {
      const name = args[1];
      const skill = manifest.prioritySkills.find((candidate) => candidate.name === name);
      if (!name || !skill) return { code: 2, stdout: '', stderr: 'usage: botmux skill resources <name>\n' };
      return { code: 0, stdout: listSkillResources(manifest, name).join('\n') + '\n', stderr: '' };
    }
    return { code: 2, stdout: '', stderr: `unknown skill command: ${sub}\n` };
  } catch (err: any) {
    const reason = unavailableSkillReason(manifest, args[1], err, env);
    return { code: 1, stdout: '', stderr: `${reason ?? err?.message ?? err}\n` };
  }
}

/** A skill whose source this session cannot read: explain WHY instead of a raw
 *  ENOENT/EPERM. Only botmux-managed skills (store / plugin bundles) are
 *  snapshotted into the session (snapshot.ts); linked / external ones keep
 *  their own path, which the file sandbox does not expose. */
function unavailableSkillReason(
  manifest: SessionSkillManifest,
  name: string | undefined,
  err: any,
  env: Record<string, string | undefined>,
): string | null {
  if (!name) return null;
  const skill = manifest.prioritySkills.find((candidate) => candidate.name === name);
  if (!skill) {
    const skipped = manifest.diagnostics.find((d) => d.skillName === name && d.code === 'skill_source_missing');
    if (skipped) return `skill ${name} was skipped at session start because its source is unavailable: ${skipped.message}`;
    return null;
  }
  if (skill.snapshotOf || skill.source?.type === 'project') return null;
  if (!['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'ELOOP'].includes(err?.code)) return null;
  const sandboxed = env.BOTMUX_READ_ISOLATION === '1';
  const where = sandboxed ? 'inside this sandboxed session' : 'from this session';
  const failed = manifest.diagnostics.find((d) => d.skillName === skill.name && d.level === 'error'
    && d.code.startsWith('skill_snapshot_'));
  if (failed) return `skill ${skill.name} is not available ${where}: ${failed.message}`;
  if (!sandboxed && err?.code === 'ENOENT') {
    return `skill ${skill.name} (${skill.source?.type ?? 'unknown'}) source path no longer exists (${skill.rootDir}) — `
      + 'reinstall it in copy mode (`botmux skills install <path>` without --link) or run `botmux skills doctor`.';
  }
  return `skill ${skill.name} is a linked/external skill (source ${skill.source?.type ?? 'unknown'}: ${skill.rootDir}) and is not available ${where} — `
    + 'only skills installed into the botmux skill store are snapshotted into sandboxed sessions. '
    + 'Install it in copy mode (`botmux skills install <path>` without --link) to use it here.';
}

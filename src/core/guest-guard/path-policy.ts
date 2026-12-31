import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  canonicalizeReadOnlyPath,
  evaluateReadOnlyCredentialPath,
  isCredentialFilename,
  isPathWithin,
} from '../read-only-credential-paths.js';
import { ALLOW, ask, askHigh, deny, type GuestGuardDecision } from './decision.js';

export interface GuestPathContext {
  /** Home directory the guarded CLI runs with. */
  home: string;
  /** The account's real home when a Bot runs with a different one. */
  accountHome?: string;
  /** Directory relative paths of the current call resolve against. */
  cwd: string;
  /** The session's working directory: ordinary writes stay inside it. */
  workspace: string;
  /** Botmux data directory (`SESSION_DATA_DIR`). */
  dataDir: string;
  /** Host-chosen directories this session may read even below protected state. */
  readableRoots?: readonly string[];
}

/** Account and login stores that the shared credential list does not cover. */
const SENSITIVE_DIRECTORY_NAMES = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.password-store', 'keyrings']);
const SENSITIVE_HOME_DIRECTORIES = [
  '.trae', '.config/google-chrome', '.config/chromium', '.mozilla', '.config/BraveSoftware',
  'Library/Application Support/Google/Chrome', 'Library/Application Support/Firefox', 'Library/Cookies', 'Library/Safari',
];
/** Shell start-up and per-account configuration files commonly contain tokens. */
const SENSITIVE_HOME_FILES = ['.bashrc', '.bash_profile', '.bash_login', '.profile', '.zshrc', '.zshenv', '.zprofile', '.zlogin', '.config/fish/config.fish', '.config/environment.d', '.config/git/credentials'];
const SENSITIVE_SYSTEM_PATHS = ['/etc/environment', '/etc/shadow', '/etc/gshadow', '/etc/sudoers', '/etc/sudoers.d', '/etc/ssl/private', '/root/.ssh', '/var/run/docker.sock', '/run/docker.sock'];
const SENSITIVE_FILENAMES = /^(?:.*_history|auth\.json|token\.json|tokens\.json|secrets?\.(?:ya?ml|json|toml|env)|.*\.tfstate(?:\.backup)?|.*\.kdbx|.*\.ppk|\.dockercfg|\.pgpass|\.my\.cnf|service[-_]account.*\.json|cookies(?:\.sqlite|\.db)?|ssh_host_(?:dsa|ecdsa|ed25519|rsa)_key)$/i;
/** Files that a later session or a git command would execute or obey. */
const CONTROL_DIRECTORY_NAMES = new Set([
  '.git', '.husky', '.claude', '.codex', '.opencode', '.cursor', '.gemini', '.grok', '.trae', '.pi', '.omp', '.agents', '.vscode', '.idea',
]);

function expandHome(path: string, home: string): string {
  return path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path;
}

export function resolveGuestPath(path: string, ctx: Pick<GuestPathContext, 'home' | 'cwd'>): string {
  return resolve(ctx.cwd, expandHome(path, ctx.home));
}

function canonical(path: string, cwd: string): string | undefined {
  const result = canonicalizeReadOnlyPath(path, cwd);
  return result.ok ? result.path : undefined;
}

/** Where the kernel ends up for `link/../file`: `..` leaves the link's target,
 * not the directory holding the link. The same goes for a working directory
 * that was itself reached through a link. */
function followedParents(path: string, ctx: Pick<GuestPathContext, 'home' | 'cwd'>): string | undefined {
  const expanded = expandHome(path, ctx.home);
  const parts = expanded.split(sep);
  if (!parts.includes('..')) return undefined;
  try {
    let current = isAbsolute(expanded) ? sep : realpathSync(ctx.cwd);
    for (const part of parts) {
      if (!part || part === '.') continue;
      current = part === '..' ? dirname(realpathSync(current)) : join(current, part);
    }
    return current;
  } catch { return undefined; }
}

/** The path as spelled and, when a link in front of `..` leads elsewhere, that place too. */
export function possiblePaths(path: string, ctx: Pick<GuestPathContext, 'home' | 'cwd'>): string[] {
  const spelled = resolveGuestPath(path, ctx);
  const followed = followedParents(path, ctx);
  return followed === undefined || followed === spelled ? [spelled] : [spelled, followed];
}

/** Every possible path and where its links lead; all must be acceptable. */
function spellings(path: string, ctx: GuestPathContext): string[] | undefined {
  const result = new Set<string>();
  for (const start of possiblePaths(path, ctx)) {
    const real = canonical(start, ctx.cwd);
    if (real === undefined) return undefined;
    result.add(start).add(real);
  }
  return [...result];
}

function homes(ctx: GuestPathContext): string[] {
  return [...new Set([ctx.home, ctx.accountHome ?? ctx.home])];
}

function withinAny(roots: readonly string[], candidate: string, cwd: string): boolean {
  return roots.some(root => {
    const real = canonical(root, cwd);
    return isPathWithin(resolve(root), candidate) || (real !== undefined && isPathWithin(real, candidate));
  });
}

/** Judged by name alone, wherever the file is. */
export function isSensitiveFileName(path: string): boolean {
  const parts = path.split(sep);
  const name = basename(path).toLowerCase();
  const gitConfig = (name === 'config' || name === 'config.worktree')
    && parts.slice(0, -1).some(part => part.toLowerCase() === '.git');
  return gitConfig || isCredentialFilename(path) || SENSITIVE_FILENAMES.test(name)
    || parts.some(part => SENSITIVE_DIRECTORY_NAMES.has(part));
}

/** Attachments live at `<root>/<app>/<message>/…` (or `<app>/u/<person>/<message>/…`).
 * A guest may open what its message carried, but not list the shared levels
 * above, which would reveal what other conversations received. */
function handedAttachment(path: string, ctx: GuestPathContext): boolean {
  return ['attachments', 'host-attachments'].some(name => {
    const rel = relative(join(ctx.dataDir, name), path);
    if (rel.startsWith('..') || isAbsolute(rel)) return false;
    const parts = rel.split(sep).filter(Boolean);
    return parts.length > (parts[1] === 'u' ? 3 : 1);
  });
}

function protectedRoots(ctx: GuestPathContext): string[] {
  return [...homes(ctx).map(home => join(home, '.botmux')), ctx.dataDir];
}

/** Botmux's own configuration, credentials and session records. A guest must
 * not reach them even with approval: they decide who the owner is. */
function protectedState(path: string, ctx: GuestPathContext): boolean {
  const roots = protectedRoots(ctx);
  if (!withinAny(roots, path, ctx.cwd)) return false;
  // A Bot may legitimately work in a directory below the Botmux home.
  const workspace = canonical(ctx.workspace, ctx.cwd) ?? resolve(ctx.workspace);
  if (!roots.some(root => isPathWithin(workspace, resolve(root))) && isPathWithin(workspace, path)) return false;
  return !handedAttachment(path, ctx);
}

/** May this session read (or list) `path` without asking? */
export function readPathDecision(path: string, ctx: GuestPathContext): GuestGuardDecision {
  const all = spellings(path, ctx);
  if (!all) return askHigh('sensitive_path', path);
  if (all.some(isSensitiveFileName)) return all.some(item => protectedState(item, ctx)) ? deny('protected_state', path) : askHigh('sensitive_path', path);
  const readable = (ctx.readableRoots ?? []).filter(Boolean);
  // A link out of a readable directory is judged by where it leads.
  const paths = all.filter(item => !withinAny(readable, item, ctx.cwd));
  if (paths.some(item => protectedState(item, ctx))) return deny('protected_state', path);
  const roots = [
    ...homes(ctx).flatMap(home => [...SENSITIVE_HOME_DIRECTORIES, ...SENSITIVE_HOME_FILES].map(entry => join(home, entry))),
    ...SENSITIVE_SYSTEM_PATHS,
  ];
  // Raw devices hold every file; the standard streams are harmless.
  if (paths.some(item => roots.some(root => isPathWithin(root, item))
    || (isPathWithin('/dev', item) && !/^\/dev(?:\/(?:null|zero|full|random|urandom|tty|std(?:in|out|err)|fd(?:\/\d+)?|pts(?:\/\d+)?))?$/.test(item)))) {
    return askHigh('sensitive_path', path);
  }
  const attachments = [join(ctx.dataDir, 'attachments'), join(ctx.dataDir, 'host-attachments'), ctx.workspace];
  return paths.every(item => homes(ctx).every(homeDir =>
    evaluateReadOnlyCredentialPath(item, { homeDir, cwd: ctx.cwd, allowedAttachmentRoots: attachments }).allow))
    ? ALLOW : askHigh('sensitive_path', path);
}

/** Listing a whole tree also names what lies in protected directories below it. */
export function listTreeDecision(root: string, ctx: GuestPathContext): GuestGuardDecision {
  const direct = readPathDecision(root, ctx);
  if (direct.action !== 'allow') return direct;
  const holdsState = possiblePaths(root, ctx).some(path => {
    const start = canonical(path, ctx.cwd);
    return start === undefined || protectedRoots(ctx).some(item => isPathWithin(start, canonical(item, ctx.cwd) ?? item));
  });
  return holdsState ? askHigh('sensitive_path', root) : ALLOW;
}

/** Writing always needs the owner; what varies is how it is presented. */
export function writePathDecision(path: string, ctx: GuestPathContext): GuestGuardDecision {
  const read = readPathDecision(path, ctx);
  if (read.action !== 'allow') return read;
  const paths = spellings(path, ctx) ?? [];
  const workspace = canonical(ctx.workspace, ctx.cwd) ?? resolve(ctx.workspace);
  if (!paths.every(item => isPathWithin(workspace, item) || isPathWithin(resolve(ctx.workspace), item))) {
    return askHigh('write_outside_workspace', path);
  }
  if (paths.some(item => relative(workspace, item).split(sep).some(part => CONTROL_DIRECTORY_NAMES.has(part)))) {
    return askHigh('write_file', path);
  }
  return ask('write_file', { subject: path, scope: 'workspace-write' });
}

const MAX_GLOB_MATCHES = 2_000;

/**
 * The words an unquoted shell pattern becomes, spelled as the shell spells
 * them. Shells and their options disagree on case, ranges and collation, so the
 * result errs on the side of too many names. Without a match the word stays as
 * it is (bash) or stops the command (zsh). Every directory that is searched has
 * to be one this session may list.
 */
export function expandShellGlob(pattern: string, ctx: GuestPathContext): string[] | GuestGuardDecision {
  const unreadable = ask('unreadable_command');
  const segments = pattern.split(sep);
  const first = segments.findIndex(segment => /[*?[]/.test(segment));
  if (first < 0) return [];
  // `link/../*` is searched where the kernel ends up.
  if (segments.slice(first).includes('..') || possiblePaths(segments.slice(0, first).join(sep) || '.', ctx).length > 1) return unreadable;
  let frontier = [segments.slice(0, first).map(segment => segment + sep).join('')];
  let visited = 0;
  for (const [index, segment] of segments.slice(first).entries()) {
    const end = index === segments.length - first - 1 ? '' : sep;
    const matcher = segment === '**' ? undefined : segmentMatcher(segment);
    if (!matcher) return unreadable;
    const next: string[] = [];
    for (const directory of frontier) {
      if (!/[*?[]/.test(segment)) {
        if (existsSync(resolveGuestPath(directory + segment, ctx))) next.push(directory + segment + end);
        continue;
      }
      const listed = readPathDecision(directory || '.', ctx);
      if (listed.action !== 'allow') return listed;
      let names: string[];
      try { names = readdirSync(resolveGuestPath(directory || '.', ctx)); } catch { continue; }
      visited += names.length;
      for (const name of names) {
        if ((!name.startsWith('.') || segment.startsWith('.')) && matcher.test(name)) next.push(directory + name + end);
      }
      if (visited > 50_000 || next.length > MAX_GLOB_MATCHES) return unreadable;
    }
    frontier = next;
  }
  // A file called `-rf` would be read as options.
  return frontier.some(word => word.startsWith('-')) ? unreadable : frontier;
}

function segmentMatcher(segment: string): RegExp | undefined {
  let source = '';
  for (let index = 0; index < segment.length; index++) {
    const char = segment[index]!;
    if (char === '*') source += '.*';
    else if (char === '?') source += '.';
    else if (char === '[') {
      const body = /^\[[!^]?\]?[^\][]*\]/.exec(segment.slice(index));
      if (!body) return undefined;
      source += '.';
      index += body[0].length - 1;
    } else source += char.replace(/[.+^${}()|\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`, 'is');
}

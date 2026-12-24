/**
 * Working-directory path helpers, kept dependency-light so the CLI entrypoint
 * can import them without dragging in the daemon graph (worker-pool, PTY, …).
 */
import { existsSync, statSync, mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { t, type Locale } from '../i18n/index.js';
import { expandHomePath } from '../utils/working-dir.js';

/** `~` / `~/x` / `~x` → under the home dir (delegates to utils/working-dir's
 *  expandHomePath; this is the name the daemon-side callers import). A
 *  call-time wrapper, not a `const` alias, so a partial mock of the source
 *  module cannot break this module's load. */
export function expandHome(p: string): string {
  return expandHomePath(p);
}

/**
 * Parse `/cd` command arguments, supporting explicit `--create` or `-p` opt-in
 * to create a missing directory while preserving unquoted space-containing paths.
 */
export function parseCdArgs(raw: string): { targetPath: string; autoCreate: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { targetPath: '', autoCreate: false };
  const leadingFlag = trimmed.match(/^(?:--create|-p)(?:\s+([\s\S]*))?$/);
  if (leadingFlag) {
    return { targetPath: (leadingFlag[1] ?? '').trim(), autoCreate: true };
  }
  const trailingFlag = trimmed.match(/^([\s\S]+?)\s+(?:--create|-p)$/);
  if (trailingFlag) {
    return { targetPath: trailingFlag[1].trim(), autoCreate: true };
  }
  return { targetPath: trimmed, autoCreate: false };
}

/**
 * Validate a user-supplied path for `/cd` and `/oncall bind`. Trust model is
 * "owner explicitly chose a directory" — the daemon already runs CLI prompts
 * with full filesystem access, so an allowlist would be theater. We only do
 * the typo guards: exists and is a directory.
 *
 * Auto-create is opt-in (`opts.autoCreate`): only commands where the owner
 * explicitly requests directory creation (`/cd --create`, `/cd -p`, `/oncall bind`)
 * pass it — a missing path gets `mkdir -p` and `created: true` so the caller can
 * tell the user. Bare `/cd <path>` and every other call site (stored/derived
 * paths at trigger time, dashboard writes, repo cards) keep the exists-check as
 * a typo guard so a mistyped path never silently materializes an empty directory.
 */
export function validateWorkingDir(
  input: string,
  locale?: Locale,
  opts?: { autoCreate?: boolean },
): { ok: true; resolvedPath: string; created?: boolean } | { ok: false; error: string; path: string; code: 'not_found' | 'cannot_create' | 'cannot_read' | 'not_a_directory' } {
  const resolvedPath = resolve(expandHome(input));
  if (!existsSync(resolvedPath)) {
    if (!opts?.autoCreate) {
      return { ok: false, code: 'not_found', path: resolvedPath, error: t('cmd.cd.dir_not_exist', { path: resolvedPath }, locale) };
    }
    try {
      mkdirSync(resolvedPath, { recursive: true });
      return { ok: true, resolvedPath, created: true };
    } catch (e: any) {
      return { ok: false, code: 'cannot_create', path: resolvedPath, error: t('cmd.cd.cannot_create', { path: resolvedPath, msg: e?.message ?? String(e) }, locale) };
    }
  }
  let isDir = false;
  try { isDir = statSync(resolvedPath).isDirectory(); } catch (e: any) {
    return { ok: false, code: 'cannot_read', path: resolvedPath, error: t('cmd.cd.cannot_read', { path: resolvedPath, msg: e?.message ?? String(e) }, locale) };
  }
  if (!isDir) {
    return { ok: false, code: 'not_a_directory', path: resolvedPath, error: t('cmd.cd.not_a_directory', { path: resolvedPath }, locale) };
  }
  return { ok: true, resolvedPath };
}

export const NEW_BOT_DEFAULT_WORKING_DIR = '~/botmux-workspace';

export type NewBotDirectoryMode = 'fixed' | 'card' | undefined;

/**
 * Validate the directory for a NEW bot only. A blank fixed directory gets an
 * isolated workspace which this one path may create; a blank card scan root
 * remains `~`. Explicit paths (including an explicit `~`) keep their existing
 * must-already-exist semantics. Runtime fallbacks and persisted bot loading do
 * not call this helper, so old bots.json files never gain a mkdir side effect.
 */
export function validateNewBotWorkingDir(
  input: string | undefined,
  dirMode: NewBotDirectoryMode,
  locale?: Locale,
): { workingDir: string; validation: ReturnType<typeof validateWorkingDir> } {
  const explicit = input?.trim();
  const useDefaultWorkspace = dirMode === 'fixed' && !explicit;
  const workingDir = explicit || (useDefaultWorkspace ? NEW_BOT_DEFAULT_WORKING_DIR : '~');
  return {
    workingDir,
    validation: validateWorkingDir(workingDir, locale, { autoCreate: useDefaultWorkspace }),
  };
}

/**
 * Resolve a caller-chosen directory against an admin-configured root: the
 * core-only `options.connectorWorkingDirectory` and a webhook's `workingDir`
 * under the connector's `target.workingDirRoot`. Neither caller is trusted with
 * the directory itself, so this containment check is the only thing standing
 * between a caller and an arbitrary directory: the root and the candidate are
 * both resolved with realpath (symlinks followed) and the candidate must be the
 * root itself or lie below it. Returns the directory to run in, or undefined
 * when the candidate does not exist, escapes the root, or is not a usable
 * directory.
 */
export function resolveNativeGatewayWorkingDirectory(root: string, candidate: string, locale?: Locale): string | undefined {
  try {
    const realRoot = realpathSync(root);
    const realCandidate = realpathSync(candidate);
    const fromRoot = relative(realRoot, realCandidate);
    const escapesRoot = fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot);
    if (escapesRoot) return undefined;
    const validated = validateWorkingDir(realCandidate, locale);
    return validated.ok ? validated.resolvedPath : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Antigravity CLI (`agy`) OAuth credential file layout across versions.
 *
 * agy <= 1.5.29 stores file-fallback OAuth credentials in a single
 * `antigravity-oauth-token` JSON (mode 0600) under `~/.gemini/antigravity-cli/`.
 * agy 1.5.30 introduced the "unified" credential slot:
 *   - `antigravity-oauth-token-unified` holds the token JSON (same envelope as
 *     the legacy file, plus `unified: true`);
 *   - `antigravity-oauth-token-unified-session` is the file-backed selector
 *     flag for headless / file-storage hosts (SSH, containers, no D-Bus);
 *   - on desktop/keyring hosts the selector marker is instead
 *     `~/.gemini/antigravity-unified-session`.
 *
 * agy reads only the slot its selector flag chooses. A fresh 1.5.30 sign-in
 * writes the unified pair and may leave the legacy file empty (0 bytes).
 *
 * Botmux must accept every subset of these files: link/recognize whichever
 * exist, never fail when old and new layouts coexist, and never treat the
 * presence of one flavor as proof that another flavor is absent.
 *
 * This module is the single source of truth for the basenames/paths so that
 * topic isolation linking, account inspection/vault handling and diagnostic
 * snapshots cannot drift apart. It only touches metadata/paths; callers
 * validate contents and never print secrets.
 */
import { existsSync, lstatSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const ANTIGRAVITY_CONFIG_DIRNAME = '.gemini';
const ANTIGRAVITY_CLI_DIRNAME = 'antigravity-cli';

/** Legacy single-file OAuth credential (agy <= 1.5.29, still read as a fallback). */
export const ANTIGRAVITY_LEGACY_OAUTH_TOKEN_BASENAME = 'antigravity-oauth-token';
/** Unified OAuth credential JSON (agy >= 1.5.30). */
export const ANTIGRAVITY_UNIFIED_OAUTH_TOKEN_BASENAME = 'antigravity-oauth-token-unified';
/** File-backed unified selector flag / companion session inside the CLI dir. */
export const ANTIGRAVITY_UNIFIED_SESSION_BASENAME = 'antigravity-oauth-token-unified-session';
/** Desktop/keyring unified selector marker under `~/.gemini`. */
const ANTIGRAVITY_DESKTOP_UNIFIED_SESSION_BASENAME = 'antigravity-unified-session';

/**
 * Every OAuth credential basename inside the CLI dir that must be shared into
 * an isolated `--app_data_dir` store. Order is only for deterministic
 * processing. The inner `-unified-session` is the selector flag on file
 * storage hosts, so it has to travel with the unified token.
 */
export const ANTIGRAVITY_SHARED_OAUTH_BASENAMES: readonly string[] = [
  ANTIGRAVITY_LEGACY_OAUTH_TOKEN_BASENAME,
  ANTIGRAVITY_UNIFIED_OAUTH_TOKEN_BASENAME,
  ANTIGRAVITY_UNIFIED_SESSION_BASENAME,
];

function antigravityCliDir(home: string = homedir()): string {
  return join(home, ANTIGRAVITY_CONFIG_DIRNAME, ANTIGRAVITY_CLI_DIRNAME);
}

/** Resolve the credential layout for an explicit CLI data directory
 *  (`~/.gemini/antigravity-cli`, or a topic-isolated `--app_data_dir` root that
 *  is itself laid out like the CLI dir). */
export function resolveAntigravityCredentialLayoutFromCliDir(cliDir: string): AntigravityCredentialLayout {
  const home = dirname(dirname(cliDir));
  const legacyTokenPath = join(cliDir, ANTIGRAVITY_LEGACY_OAUTH_TOKEN_BASENAME);
  const unifiedTokenPath = join(cliDir, ANTIGRAVITY_UNIFIED_OAUTH_TOKEN_BASENAME);
  const unifiedSessionFlagPath = join(cliDir, ANTIGRAVITY_UNIFIED_SESSION_BASENAME);
  const desktopUnifiedSessionPath = join(home, ANTIGRAVITY_CONFIG_DIRNAME, ANTIGRAVITY_DESKTOP_UNIFIED_SESSION_BASENAME);
  return {
    home,
    cliDir,
    legacyTokenPath,
    unifiedTokenPath,
    unifiedSessionFlagPath,
    desktopUnifiedSessionPath,
    fileUnifiedSelected: isRegularFileOrSymlink(unifiedSessionFlagPath),
  };
}

export interface AntigravityCredentialLayout {
  home: string;
  cliDir: string;
  legacyTokenPath: string;
  unifiedTokenPath: string;
  /** File-backed unified selector flag inside the CLI dir. */
  unifiedSessionFlagPath: string;
  /** Desktop/keyring unified selector marker under `~/.gemini` (metadata only). */
  desktopUnifiedSessionPath: string;
  /** True when the FILE-backed unified selector flag is present. */
  fileUnifiedSelected: boolean;
}

function isRegularFileOrSymlink(path: string): boolean {
  try {
    return lstatSync(path).isFile() || lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Resolve all credential locations for a home. Presence checks tolerate
 * symlinks (the shared store may itself be linked); callers that must refuse
 * symlinks for writes re-check with lstat themselves.
 */
export function resolveAntigravityCredentialLayout(home: string = homedir()): AntigravityCredentialLayout {
  // Keep the caller-provided (possibly lexical/symlinked) home as the canonical
  // `home` while deriving every path from the standard CLI data dir.
  return { ...resolveAntigravityCredentialLayoutFromCliDir(antigravityCliDir(home)), home };
}

/** True for a non-empty regular file (an empty legacy file is the known
 *  agy 1.5.30 leftover after a unified sign-in and must not count as a token). */
export function isNonEmptyFile(path: string): boolean {
  try {
    const st = statSync(path);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

/**
 * Choose the token path Botmux's file-based account management should read and
 * write. The file-backed unified flag wins; otherwise an existing non-empty
 * unified token is adopted when the legacy file is absent/empty (a unified host
 * whose flag was cleaned up). The desktop/keyring marker is deliberately NOT a
 * signal here: on a keyring-first host the credential lives in the OS store,
 * and writing a unified file/flag must not redirect agy away from it. When
 * nothing exists yet the legacy path remains the default for pre-1.5.30.
 */
export function selectAntigravityTokenPath(layout: AntigravityCredentialLayout): string {
  if (layout.fileUnifiedSelected) return layout.unifiedTokenPath;
  if (existsSync(layout.unifiedTokenPath) && !isNonEmptyFile(layout.legacyTokenPath)) {
    return layout.unifiedTokenPath;
  }
  return layout.legacyTokenPath;
}

/** Env switch agy honors (>=1.5.28) to force file-backed token storage. */
export const ANTIGRAVITY_FORCE_FILE_TOKEN_ENV = 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE';

export interface ForceFileTokenInput {
  platform?: NodeJS.Platform | string;
  home?: string;
}

/**
 * Whether a local, file-isolated Antigravity session should force agy's file
 * token storage.
 *
 * Why this exists: agy 1.5.30 selects the unified slot from the file-backed
 * `<appDataDir>/antigravity-oauth-token-unified-session` flag only when it has
 * statically determined the OS keyring is bypassed. On a Linux host that
 * exposes a D-Bus session bus without a Secret Service provider (common on
 * bot hosts), startup can instead take the desktop-marker branch
 * (`~/.gemini/antigravity-unified-session`) and fall back to the legacy name,
 * so linking the unified pair alone still leaves the TUI on the sign-in menu.
 * `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` deterministically selects the file slot
 * Botmux linked into `--app_data_dir` (verified against agy 1.5.30: the linked
 * unified pair is read and the sign-in gate is passed).
 *
 * Gated to Linux AND a real file credential being present: macOS/Windows and
 * keyring-only Linux logins keep agy's native keyring path unchanged.
 */
export function shouldForceAntigravityFileTokenStorage(input: ForceFileTokenInput = {}): boolean {
  if ((input.platform ?? process.platform) !== 'linux') return false;
  const layout = resolveAntigravityCredentialLayout(input.home ?? homedir());
  // Use the same lstat-based signal as selectAntigravityTokenPath so a dangling
  // flag symlink cannot make selection and the force gate disagree.
  if (layout.fileUnifiedSelected) return true;
  return isNonEmptyFile(layout.unifiedTokenPath) && !isNonEmptyFile(layout.legacyTokenPath);
}

/**
 * Makes the official meegle CLI keep a person's login in its encrypted file
 * instead of the macOS keychain.
 *
 * meegle has no switch for this. On macOS it saves with
 * `security add-generic-password` and, when that command FAILS, falls back to
 * `$HOME/.meegle/credentials*.enc`. botmux runs it under per-person HOMEs that
 * hold no keychain, and there the command does not fail: it opens a "keychain
 * not found" dialog and waits for a click. The approved login was never saved.
 * So `security` has to fail right away, for that one process tree: a directory
 * holding a `security` that cannot be started goes first on its PATH.
 *
 * The stand-in is executable but has no `#!` line, on purpose. meegle passes
 * the login as an ARGUMENT of `security`; an interpreter script would run, and
 * the login would show in `ps` meanwhile. Without the line execve(2) itself
 * fails (ENOEXEC) and no process ever carries it. A caller that hands such a
 * file to sh instead gets exit 1 (not 44, which means "no such item").
 *
 * Used only where the keychain cannot work anyway ({@link needsMeegoFileStore}),
 * so a login that does live in a keychain stays where it is. Saving, refreshing
 * and reading must agree, so the daemon (services/meego-auth.ts) and the session
 * wrapper (core/cli-identity.ts, {@link MEEGO_FILE_STORE_FN}) apply the same rule.
 */
import { accessSync, constants, mkdirSync, readdirSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';

const STAND_IN_DIR = '.botmux-no-keychain';
const STAND_IN_BODY = 'exit 1';

function hasKeychain(home: string): boolean {
  try { return readdirSync(join(home, 'Library', 'Keychains')).some(name => name.includes('.keychain')); }
  catch { return false; }
}

/** macOS, and the person's Meego HOME holds no keychain file. Not for root, whose
 *  default keychain is the system one whatever HOME says. */
function needsMeegoFileStore(home: string, platform: NodeJS.Platform = process.platform, uid = process.getuid?.()): boolean {
  return platform === 'darwin' && uid !== 0 && !hasKeychain(home);
}

/** Environment to add to a bytedcli call that runs meegle under `home`. */
export function meegoFileStoreEnv(home: string, platform?: NodeJS.Platform, uid?: number): Record<string, string> {
  if (!needsMeegoFileStore(home, platform, uid)) return {};
  const dir = join(home, STAND_IN_DIR);
  const standIn = join(dir, 'security');
  try { accessSync(standIn, constants.X_OK); } catch {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(standIn, `${STAND_IN_BODY}\n`, { mode: 0o700 });
  }
  return { PATH: [dir, process.env.PATH].filter(Boolean).join(delimiter) };
}

/** The same for the session wrapper (POSIX sh). $1 = the exec's HOME, $2 = the
 *  person's Meego HOME. Changes PATH of the calling shell only when needed. */
export const MEEGO_FILE_STORE_FN: readonly string[] = [
  '__botmux_meego_file_store() {',
  '  [ "$(uname -s 2>/dev/null)" = Darwin ] && [ "$(id -u 2>/dev/null)" != 0 ] || return 0',
  '  for __botmux_mg_k in "$2"/Library/Keychains/*.keychain*; do',
  '    if [ -e "$__botmux_mg_k" ]; then return 0; fi',
  '  done',
  `  __botmux_mg_k="$1/${STAND_IN_DIR}"`,
  '  if [ ! -x "$__botmux_mg_k/security" ]; then',
  '    (umask 077; mkdir -p "$__botmux_mg_k" \\',
  `      && printf '%s\\n' '${STAND_IN_BODY}' > "$__botmux_mg_k/security.$$" && chmod 700 "$__botmux_mg_k/security.$$" \\`,
  '      && mv -f "$__botmux_mg_k/security.$$" "$__botmux_mg_k/security") 2>/dev/null || true',
  '  fi',
  '  if [ -x "$__botmux_mg_k/security" ]; then PATH="$__botmux_mg_k:$PATH"; export PATH; fi',
  '  return 0',
  '}',
];

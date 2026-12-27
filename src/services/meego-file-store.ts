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
 *
 * The daemon keeps its stand-in below the person's private Meego HOME. A session
 * MUST NOT create or trust one below its scratch HOME: the CLI can write there
 * and would receive the login arguments in a replacement executable. Instead the
 * host materializes the same file beside the per-session identity wrappers,
 * which the file sandbox exposes read-only.
 */
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';

const STAND_IN_DIR = '.botmux-no-keychain';
const STAND_IN_BODY = 'exit 1';
const STAND_IN_CONTENT = `${STAND_IN_BODY}\n`;

function hasKeychain(home: string): boolean {
  try { return readdirSync(join(home, 'Library', 'Keychains')).some(name => name.includes('.keychain')); }
  catch { return false; }
}

/** macOS, and the person's Meego HOME holds no keychain file. Not for root, whose
 *  default keychain is the system one whatever HOME says. */
function needsMeegoFileStore(home: string, platform: NodeJS.Platform = process.platform, uid = process.getuid?.()): boolean {
  return platform === 'darwin' && uid !== 0 && !hasKeychain(home);
}

/** The trusted stand-in directory below a daemon-managed wrapper directory. */
export function meegoFileStoreStandInDir(wrapperBinDir: string): string {
  return join(wrapperBinDir, STAND_IN_DIR);
}

/** Create or repair the exact trusted stand-in. An existing executable is not
 * trusted on its pathname or mode alone: a scratch/pre-upgrade file may have
 * been replaced. Atomic rename also replaces a symlink rather than following it. */
export function ensureMeegoFileStoreStandIn(wrapperBinDir: string): string {
  const dir = meegoFileStoreStandInDir(wrapperBinDir);
  const standIn = join(dir, 'security');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let valid = false;
  let executable = false;
  try {
    const stat = lstatSync(standIn);
    valid = stat.isFile() && readFileSync(standIn, 'utf8') === STAND_IN_CONTENT;
    executable = valid && (stat.mode & 0o111) !== 0;
  } catch { /* create or replace it below */ }
  if (!valid) atomicWriteFileSync(standIn, STAND_IN_CONTENT, { mode: 0o700, followTargetSymlink: false });
  else if (!executable) chmodSync(standIn, 0o700);
  // atomicWrite with followTargetSymlink:false renames over a leaf symlink. Do
  // not hand a caller-writable alias to meegle even if its target looked valid.
  if (!lstatSync(standIn).isFile()) throw new Error('[meego-file-store] stand-in is not a regular file');
  return standIn;
}

/** Environment to add to a bytedcli call that runs meegle under `home`. */
export function meegoFileStoreEnv(home: string, platform?: NodeJS.Platform, uid?: number): Record<string, string> {
  if (!needsMeegoFileStore(home, platform, uid)) return {};
  const dir = meegoFileStoreStandInDir(home);
  ensureMeegoFileStoreStandIn(home);
  return { PATH: [dir, process.env.PATH].filter(Boolean).join(delimiter) };
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** The session uses only the host-materialized stand-in beside its identity
 * wrappers. $1 = the person's Meego HOME (keychain detection), not the writable
 * scratch HOME. The absolute trusted path is embedded at install time; session
 * environment variables never select it. A missing trusted file fails closed. */
export function meegoFileStoreFn(wrapperBinDir?: string): readonly string[] {
  const trustedDir = wrapperBinDir ? meegoFileStoreStandInDir(wrapperBinDir) : undefined;
  return [
    '__botmux_meego_file_store() {',
    '  [ "$(uname -s 2>/dev/null)" = Darwin ] && [ "$(id -u 2>/dev/null)" != 0 ] || return 0',
    '  for __botmux_mg_k in "$1"/Library/Keychains/*.keychain*; do',
    '    if [ -e "$__botmux_mg_k" ]; then return 0; fi',
    '  done',
    ...(trustedDir ? [
      `  __botmux_mg_k=${shellSingleQuote(trustedDir)}`,
      '  if [ ! -x "$__botmux_mg_k/security" ]; then',
      `    printf '%s\\n' 'botmux: Meego 文件登录组件缺失，命令未执行；请重新打开会话后重试。' >&2`,
      '    return 1',
      '  fi',
      '  PATH="$__botmux_mg_k:$PATH"; export PATH',
      '  return 0',
    ] : [
      `    printf '%s\\n' 'botmux: Meego 文件登录组件缺失，命令未执行；请重新打开会话后重试。' >&2`,
      '    return 1',
    ]),
    '}',
  ];
}

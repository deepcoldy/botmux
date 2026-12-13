import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { compileToSeatbelt, type FsRule } from '../../adapters/cli/fs-policy.js';
import { secureHostFilePath } from '../../platform/secure-host-file.js';
import { applySessionOwnerEnv } from '../../utils/child-env.js';
import { locateExecutable } from '../../utils/executable.js';
import { claudeKeychainServiceName } from '../cli-credential-source.js';
import { canonicalReviewPath } from './review-sandbox.js';
import { readRegular, runNative } from './review-process.js';

// Read only fixed, single-component profile names.
// Check the ancestor chain (no /proc/self/fd on Darwin) and reject linked files.
export function readDarwinProfile(root: string, name: string, limit = 1024 * 1024): Buffer | undefined {
  if (name.includes('/') || name === '.' || name === '..') throw new Error('isolated_cli_profile_unreadable');
  try {
    const path = join(root, name);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o022)
      || secureHostFilePath(path) !== path) throw new Error('isolated_cli_profile_unreadable');
    return readRegular(path, limit, true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// The default config dir uses the unhashed service name; a custom dir hashes
// its NFC-normalized path. Compare canonical paths so a symlinked HOME still
// resolves the same default entry Claude Code uses.
export function claudeKeychainServiceFor(source: string, home: string = homedir()): string {
  return source === canonicalReviewPath(join(home, '.claude'))
    ? 'Claude Code-credentials'
    : claudeKeychainServiceName(source);
}

const KEYCHAIN_PROBE_TTL_MS = 30_000;
const keychainProbeCache = new Map<string, { at: number; available: boolean }>();

// Test-only isolation for the short probe cache.
export function __resetKeychainProbeCache(): void { keychainProbeCache.clear(); }

function keychainEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: homedir(), PATH: '/usr/bin:/bin' };
  applySessionOwnerEnv(env, undefined);
  return env;
}

// Dashboard status polls every few seconds. A synchronous `security` call can
// block the event loop up to its timeout when the keychain or securityd is
// unavailable, so cache only the existence boolean for a short window. The
// actual review never reads this cache: it fetches the secret fresh with -w.
export function claudeKeychainProbe(source: string, now: number = Date.now()): boolean {
  const service = claudeKeychainServiceFor(source);
  const hit = keychainProbeCache.get(service);
  if (hit && now - hit.at < KEYCHAIN_PROBE_TTL_MS) return hit.available;
  const result = spawnSync('/usr/bin/security',
    ['find-generic-password', '-s', service, '-a', userInfo().username],
    { env: keychainEnv(), timeout: 2500, maxBuffer: 128 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  const available = result.status === 0;
  keychainProbeCache.set(service, { at: now, available });
  return available;
}

// A GUI login can be Keychain-only. Fetch the stored credential JSON for the
// real review. The caller keeps only claudeAiOauth.accessToken; the refresh
// token never reaches the child environment, the login is unchanged, and no
// other profile is tried.
export function claudeKeychainLogin(source: string): Buffer | undefined {
  const service = claudeKeychainServiceFor(source);
  const result = spawnSync('/usr/bin/security',
    ['find-generic-password', '-s', service, '-a', userInfo().username, '-w'],
    { env: keychainEnv(), timeout: 2500, maxBuffer: 128 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  return result.status === 0 ? result.stdout : undefined;
}

// Accept only a transparent launcher (proxy exports + exec). Never run shell
// code, source a profile or let it supply additional CLI flags.
export function codexLauncher(path: string) {
  const lines = readRegular(path, 4096).toString().trim().split('\n');
  const exec = /^exec "(\/[^"$`\\]+\/codex)"( --no-daemon)? "\$@"$/.exec(lines.pop() ?? '');
  if (lines.shift() !== '#!/bin/sh' || !exec) throw new Error('isolated_cli_native_required');
  const env: NodeJS.ProcessEnv = {};
  for (const line of lines) {
    if (!line.startsWith('export ')) throw new Error('isolated_cli_native_required');
    for (const pair of line.slice(7).split(/\s+/)) {
      const entry = /^((?:https?|no|all)_proxy)=(\$?[a-z0-9.,:/_-]+)$/i.exec(pair);
      if (!entry) throw new Error('isolated_cli_native_required');
      const value = entry[2]!;
      const resolved = value.startsWith('$') ? env[value.slice(1)] : value;
      if (!resolved) throw new Error('isolated_cli_native_required');
      env[entry[1]!] = resolved;
    }
  }
  return { executable: realpathSync(exec[1]!), prefix: exec[2] ? ['--no-daemon'] : [], env };
}

export function inspectDarwinBinary(command: string, searchPath?: string, codex = false) {
  const path = locateExecutable(command, { PATH: searchPath });
  const sandbox = locateExecutable('/usr/bin/sandbox-exec');
  if (!path || !sandbox) throw new Error('isolated_cli_unavailable');
  const target = realpathSync(path);
  const { executable, prefix, env } = codex && lstatSync(target).size <= 4096
    ? codexLauncher(target) : { executable: target, prefix: [], env: {} };

  const fd = openSync(executable, constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    const magic = Buffer.alloc(4);
    if (!st.isFile() || readSync(fd, magic, 0, 4, 0) !== 4 ||
      ![0xcffaedfe, 0xcafebabe, 0xcafebabf].includes(magic.readUInt32BE())) {
      throw new Error('isolated_cli_native_required');
    }
    return { sandbox, executable, prefix, proxy: env, identity: [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs] };
  } finally { closeSync(fd); }
}

function profile(executable: string, scratch: string) {
  const rules: FsRule[] = [
    '/System', '/usr/lib', '/usr/share/icu', '/private/etc/hosts', '/private/etc/resolv.conf',
    '/private/etc/ssl/cert.pem', '/private/var/run/resolv.conf', '/private/var/db/timezone', executable,
  ].map(path => ({ path, access: 'readOnly', source: 'internal' }));
  rules.push({ path: scratch, access: 'readWrite', source: 'internal' });
  return compileToSeatbelt({ rules, net: true, hideHostProcessInfo: true, writeRegexes: [] })
    + '(deny process-exec)\n(allow process-exec (literal (param "REVIEW_BIN")))\n'
    + '(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.securityd.xpc") (global-name "com.apple.SecurityServer"))\n';
}

export function sandboxArgs(native: ReturnType<typeof inspectDarwinBinary>, dir: string) {
  return ['-D', 'REVIEW_BIN=' + native.executable, '-p', profile(native.executable, dir), native.executable, ...native.prefix];
}

type Inspection = ReturnType<typeof inspectDarwinBinary> & { env: NodeJS.ProcessEnv };
export async function runDarwinClaude(inspect: () => Inspection, argv: string[], input: string, signal: AbortSignal,
  verifyHelp: (help: string, bare: boolean) => void, answer: (output: string) => string): Promise<string> {
  const initial = inspect();
  const { sandbox } = initial;
  // --bare disables OAuth even when the caller supplies an access token.
  // The OAuth path still uses an empty HOME, no settings sources and no tools.
  const bare = !initial.env.CLAUDE_CODE_OAUTH_TOKEN;
  const scratch = realpathSync(await mkdtemp(join(tmpdir(), 'oncall-review-')));
  try {
    const invoke = async (probe: boolean) => {
      const dir = join(scratch, probe ? 'probe' : 'review');
      const cwd = join(dir, 'work');
      const config = join(dir, 'profile');
      await mkdir(cwd, { recursive: true, mode: 0o700 });
      await mkdir(config, { mode: 0o700 });
      const args = sandboxArgs(initial, dir);
      if (!probe && !isDeepStrictEqual(initial, inspect())) throw new Error('authority_changed');
      const env: NodeJS.ProcessEnv = {
        ...(probe ? {} : initial.env),
        PATH: '/no-executables', LANG: 'en_US.UTF-8', HOME: dir, TMPDIR: dir, CLAUDE_CODE_TMPDIR: dir, CLAUDE_CONFIG_DIR: config,
        ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1',
      };
      applySessionOwnerEnv(env, undefined);
      // stream-json includes escaped input, assistant events and a duplicate
      // final answer. The answer itself is still limited by validateImprovementOutput.
      const flags = probe ? ['--help'] : bare ? ['--bare', ...argv] : argv;
      return runNative(sandbox, [...args, ...flags], probe ? '' : input, signal, undefined, {
        cwd, env, maxOutputBytes: probe ? 300_000 : 2_000_000, answer: probe ? undefined : answer,
      });
    };
    verifyHelp(await invoke(true), bare);
    return await invoke(false);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

import { execFile } from 'node:child_process';
import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { FileLockLease } from '../utils/file-lock.js';
import { redactChildEnv } from '../utils/child-env.js';
import { spawnUpgradeCommand } from '../setup/tmux-upgrade-plan.js';
import type { CliUpdateId } from './cli-runtime-vendors.js';
import { isCanonicalStableVersion } from './update-check.js';

export type CliRuntimeInstallPlan = {
  binPath: string;
  cliId: CliUpdateId;
  version: string;
} & (
  | { kind: 'npm'; prefix: string; packageName: string }
  | { kind: 'self' }
);

/** Only the linked executable in a writable npm-style global prefix is
 * eligible. A package manifest alone also matches pnpm and local installs. */
export function npmGlobalPrefix(binPath: string, packageRoot: string, packageName: string): string | null {
  if (!isAbsolute(binPath) || basename(dirname(binPath)) !== 'bin') return null;
  try {
    const prefix = realpathSync(dirname(dirname(binPath)));
    const expectedRoot = join(prefix, 'lib', 'node_modules', packageName);
    if (realpathSync(packageRoot) !== expectedRoot || realpathSync(expectedRoot) !== expectedRoot) return null;
    if (!lstatSync(binPath).isSymbolicLink()) return null;
    accessSync(dirname(expectedRoot), constants.W_OK);
    accessSync(dirname(binPath), constants.W_OK);
    return prefix;
  } catch {
    return null;
  }
}

const NPM_DOWNLOAD_TIMEOUT_MS = 15 * 60_000;
const NPM_INSTALL_TIMEOUT_MS = 5 * 60_000;

// The mutation lock is inherited by the installer process. It stays held
// if the daemon exits while an install is still writing to the live prefix.
function withInstallerLock(lockPath: string, argv: string[]): string[] {
  if (process.platform === 'darwin') {
    return ['/usr/bin/perl', '-e', [
      'use Fcntl qw(O_RDWR O_CREAT LOCK_EX LOCK_NB);',
      '$^F = 1024; my $path = shift @ARGV;',
      'sysopen(my $lock, $path, O_RDWR | O_CREAT, 0600) or exit 1;',
      'flock($lock, LOCK_EX | LOCK_NB) or exit 1;',
      'exec { $ARGV[0] } @ARGV or exit 1;',
    ].join(' '), lockPath, ...argv];
  }
  return ['flock', '-n', '-F', lockPath, ...argv];
}

async function runInstall(argv: string[], cwd: string, timeoutMs: number, lease?: FileLockLease): Promise<void> {
  const result = await spawnUpgradeCommand(argv, {
    cwd, timeoutMs, env: redactChildEnv(process.env), onLine: () => {},
    claimBeforeExec: lease?.lendToChild,
  });
  if (result.code !== 0 || result.timedOut) throw new Error('CLI installer did not complete successfully');
}

function npmInstallArgv(plan: CliRuntimeInstallPlan & { kind: 'npm' }, prefix: string, offline: boolean): string[] {
  const registry = 'https://registry.npmjs.org/';
  return [
    'npm', 'install', '--global', '--prefix', prefix,
    '--no-audit', '--no-fund', `--registry=${registry}`,
    `--${plan.packageName.split('/')[0]}:registry=${registry}`,
    // Claude's published postinstall links the platform binary into bin/claude.exe.
    ...(plan.packageName === '@openai/codex' ? ['--ignore-scripts'] : []),
    ...(offline ? ['--offline'] : []),
    `${plan.packageName}@${plan.version}`,
  ];
}

/** Download both the launcher and its platform dependency before touching
 * the live prefix. The second install uses only the populated npm cache. */
export async function installCliRuntime(
  plan: CliRuntimeInstallPlan,
  stillCurrent: () => Promise<boolean>,
  lockPath: string,
  lease: FileLockLease,
): Promise<boolean> {
  if (plan.kind === 'self') {
    if (!await stillCurrent()) return false;
    const args = plan.cliId === 'cursor' ? ['update', '--channel', 'cursor'] : ['update'];
    await runInstall(withInstallerLock(lockPath, [plan.binPath, ...args]), tmpdir(), NPM_DOWNLOAD_TIMEOUT_MS, lease);
    return true;
  }
  if (!isCanonicalStableVersion(plan.version)) throw new Error('Invalid CLI version');
  const staging = await mkdtemp(join(tmpdir(), 'botmux-cli-install-'));
  try {
    const stagedPrefix = join(staging, 'prefix');
    await runInstall(npmInstallArgv(plan, stagedPrefix, false), staging, NPM_DOWNLOAD_TIMEOUT_MS);
    const stagedVersion = await readCliInstallVersion(join(stagedPrefix, 'bin', basename(plan.binPath)));
    if (stagedVersion !== plan.version) throw new Error('Staged CLI version does not match');
    if (!await stillCurrent()) return false;
    await runInstall(
      withInstallerLock(lockPath, npmInstallArgv(plan, plan.prefix, true)),
      staging, NPM_INSTALL_TIMEOUT_MS, lease,
    );
    return true;
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

export function readCliInstallVersion(binPath: string): Promise<string | null> {
  return new Promise(resolve => {
    execFile(binPath, ['--version'], { timeout: 5_000, killSignal: 'SIGKILL', env: redactChildEnv(process.env) }, (err, stdout) => {
      const match = err ? undefined : stdout.match(/\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/);
      resolve(match?.[0] ?? null);
    });
  });
}

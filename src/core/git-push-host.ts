import { constants, closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { BYTEDCLI_EXEC_LIMITS } from '../cli/bytedcli-exec-protocol.js';
import { BytedcliBrokerError, bytedcliMinimalEnv, runBoundedBytedcliChild,
  type BytedcliChildInvocation, type BytedcliChildResult, type BytedcliChildRunner, type BytedcliTrustedCli } from './bytedcli-broker-process.js';
import type { BytedcliCredentialLease } from './bytedcli-broker-credentials.js';
import type { BytedcliOperation } from './bytedcli-operation-policy.js';
import { isolateBytedcliInvocation } from './bytedcli-isolated-process.js';
import { validGitPushHost, validGitPushBranch, validGitPushRepo } from './git-push-operation.js';

export interface GitPushHostInput {
  readonly requestRoot: string; readonly home: string; readonly cwd: string;
  readonly operation: BytedcliOperation; readonly argv: readonly string[];
  readonly gitHost?: string;
  readonly cli: BytedcliTrustedCli; readonly lease: BytedcliCredentialLease;
  readonly signal: AbortSignal; readonly outputLimitBytes: number; readonly timeoutMs: number;
  readonly recheck: () => Promise<void>; readonly onDispatch: () => void; readonly reserveOutput: (bytes: number) => boolean;
}
export interface GitPushHostResult extends BytedcliChildResult { readonly writeRejected?: boolean }
export type GitPushHostRunner = (input: GitPushHostInput) => Promise<GitPushHostResult>;

/** System Git/helpers may legitimately be hardlinked by distro packaging.
 * Require root ownership throughout instead of accepting user-owned code. */
export function discoverGitPushRuntime(): BytedcliTrustedCli | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const core = ['/usr/lib/git-core', '/usr/libexec/git-core'].find(path => existsSync(join(path, 'git-remote-https')));
    if (!core) return undefined;
    const paths = ['/usr/bin/git', core, '/bin/sh', '/usr/bin/cat'];
    const snapshots = new Map<string, Stats>(), pending = [...paths];
    while (pending.length) {
      const path = pending.pop()!; if (snapshots.has(path)) continue;
      if (snapshots.size > 4096) return undefined;
      const stat = lstatSync(path);
      if (stat.uid !== 0 || !stat.isSymbolicLink() && stat.mode & 0o022) return undefined;
      snapshots.set(path, stat);
      if (stat.isSymbolicLink()) pending.push(realpathSync(path));
      else if (stat.isDirectory()) for (const name of readdirSync(path)) pending.push(join(path, name));
      else if (!stat.isFile()) return undefined;
      for (let parent = dirname(path); parent !== '/'; parent = dirname(parent)) {
        const metadata = lstatSync(parent);
        if (metadata.uid !== 0 || !metadata.isSymbolicLink() && metadata.mode & 0o022) return undefined;
        if (!snapshots.has(parent)) snapshots.set(parent, metadata);
      }
    }
    const current = () => {
      try { return [...snapshots].every(([path, before]) => {
        const now = lstatSync(path);
        return ['dev', 'ino', 'mode', 'uid', 'gid', 'size', 'mtimeMs', 'ctimeMs'].every(key => now[key as keyof Stats] === before[key as keyof Stats]);
      }); } catch { return false; }
    };
    return Object.freeze({ executable: realpathSync('/usr/bin/git'), path: '/usr/bin:/bin', version: 'system-git',
      protectedPaths: Object.freeze([...new Set(paths.flatMap(path => [path, realpathSync(path)]))]), stillCurrent: current });
  } catch { return undefined; }
}
function bundlePrerequisites(path: string, root: string, commit: string): string[] {
  if (dirname(path) !== root) throw new BytedcliBrokerError('invalid_request');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let bytes: Buffer;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > BYTEDCLI_EXEC_LIMITS.inputBytes) throw new BytedcliBrokerError('input_limit');
    bytes = readFileSync(fd);
  } finally { closeSync(fd); }
  const end = bytes.indexOf('\n\n');
  if (end < 0 || end > 65536 || bytes.subarray(end + 2, end + 6).toString() !== 'PACK') throw new BytedcliBrokerError('invalid_request');
  const lines = bytes.subarray(0, end).toString('utf8').split('\n');
  if (lines.shift() !== '# v2 git bundle') throw new BytedcliBrokerError('invalid_request');
  const prerequisites: string[] = [], heads: string[] = [];
  for (const line of lines) {
    if (/^-[a-f0-9]{40}(?: .*)?$/.test(line)) prerequisites.push(line.slice(1, 41));
    else if (/^[a-f0-9]{40} /.test(line)) {
      const ref = line.slice(41);
      if (ref !== 'HEAD' && (!ref.startsWith('refs/heads/') || !validGitPushBranch(ref.slice(11)))) throw new BytedcliBrokerError('invalid_request');
      heads.push(line.slice(0, 40));
    } else throw new BytedcliBrokerError('invalid_request');
  }
  if (heads.length !== 1 || heads[0] !== commit || prerequisites.length > 32) throw new BytedcliBrokerError('invalid_request');
  return [...new Set(prerequisites)];
}

/** No Agent worktree is mounted. Every subprocess gets a new root/PID view,
 * clean HOME, system executables and request-local credentials; no native fallback. */
export function createGitPushHostRunner(options: { readonly git: BytedcliTrustedCli | undefined;
  readonly networkEnv?: Readonly<NodeJS.ProcessEnv>; readonly run?: BytedcliChildRunner }): GitPushHostRunner {
  return async input => {
    const git = options.git;
    const check = async () => {
      if (input.signal.aborted) throw new BytedcliBrokerError('cancelled');
      await input.recheck(); const code = await input.lease.stillCurrent(); if (code) throw new BytedcliBrokerError(code);
      if (!git?.stillCurrent() || !input.cli.stillCurrent()) throw new BytedcliBrokerError('executor_unavailable');
    };
    await check();
    if (!validGitPushHost(input.gitHost ?? '')) throw new BytedcliBrokerError('git_host_required');
    if (input.lease.kind !== 'actor' || input.lease.region !== 'cn') throw new BytedcliBrokerError('actor_required');
    const { repo, branch, commit } = input.operation.resources;
    if (input.operation.execution !== 'host-git' || !validGitPushRepo(repo!) || !validGitPushBranch(branch!) || !/^[a-f0-9]{40}$/.test(commit!)) throw new BytedcliBrokerError('invalid_request');
    const bundle = input.operation.stagedInputs.length ? input.argv[input.operation.stagedInputs[0]!.argvIndex] : undefined;
    const prerequisites = bundle ? bundlePrerequisites(bundle, input.requestRoot, commit!) : [commit!];
    const stage = (name: string, data: Buffer | string, mode = 0o600) => {
      const path = join(input.requestRoot, name), fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
      try { writeFileSync(fd, data); } finally { closeSync(fd); } return path;
    };
    const run = options.run ?? runBoundedBytedcliChild;
    const env = bytedcliMinimalEnv(input.home, input.cwd, git!.path, options.networkEnv);
    const jwt = stage('git-actor.jwt', input.lease.jwt);
    const exchanged = await run(isolateBytedcliInvocation({ executable: input.cli.executable,
      argv: [...input.cli.prefixArgs ?? [], '--site', input.lease.region, '--json', '--bytecloud-user-jwt-file', jwt, 'auth', 'get-codebase-jwt-token'], cwd: input.cwd,
      env: bytedcliMinimalEnv(input.home, input.cwd, input.cli.path, options.networkEnv), signal: input.signal,
      timeoutMs: Math.min(input.timeoutMs, 30000), outputLimitBytes: 65536 }, input.cli, input.requestRoot));
    let token: string;
    try { const body = JSON.parse(exchanged.stdout.toString()); token = body?.data?.jwt;
      if (exchanged.exitCode !== 0 || typeof token !== 'string' || !/^[A-Za-z0-9_.-]{8,16384}$/.test(token)) throw new Error();
    } catch { throw new BytedcliBrokerError('actor_auth_required'); }
    await check();
    const tokenFile = stage('git-code.jwt', token);
    const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
    const askpass = stage('git-askpass', '#!/bin/sh\ncase "$1" in\n*Username*) printf %s x-access-token ;;\n*) /usr/bin/cat ' + quote(tokenFile) + ' ;;\nesac\n', 0o500);
    Object.assign(env, { GIT_ASKPASS: askpass, GIT_ALLOW_PROTOCOL: 'https' });
    // The protected mount is the whole system helper directory, whose frozen
    // files were checked above; infer its canonical name without caller PATH.
    env.GIT_EXEC_PATH = git!.protectedPaths!.find(path => path.endsWith('/git-core'));
    if (!env.GIT_EXEC_PATH) throw new BytedcliBrokerError('executor_unavailable');
    const configs = ['-c', 'http.followRedirects=false', '-c', 'transfer.fsckObjects=true', '-c', 'fetch.fsckObjects=true',
      '-c', 'core.askPass=' + askpass, '-c', 'credential.useHttpPath=true'];
    const url = `https://${input.gitHost!.toLowerCase()}/${repo}.git`;
    const execute = async (args: readonly string[], push = false): Promise<BytedcliChildResult> => {
      await check();
      const invocation: BytedcliChildInvocation = { executable: git!.executable, argv: [...configs, ...args], cwd: input.cwd, env,
        signal: input.signal, timeoutMs: Math.min(input.timeoutMs, 60000), outputLimitBytes: input.outputLimitBytes,
        ...(push ? { onDispatch: input.onDispatch, reserveOutput: input.reserveOutput } : {}) };
      const result = await run(isolateBytedcliInvocation(invocation, git!, input.requestRoot));
      await check();
      if (!push && result.exitCode !== 0) throw new BytedcliBrokerError('upstream_failed');
      return result;
    };
    await execute(['init', '--bare', '--initial-branch=botmux']);
    if (prerequisites.length) await execute(['fetch', '--no-tags', '--depth=1', '--', url, ...prerequisites]);
    if (bundle) { await execute(['bundle', 'verify', bundle]); await execute(['bundle', 'unbundle', bundle]); }
    if ((await execute(['cat-file', '-t', commit!])).stdout.toString().trim() !== 'commit') throw new BytedcliBrokerError('invalid_request');
    const result = await execute(['push', '--porcelain', '--', url, `${commit}:refs/heads/${branch}`], true);
    // A porcelain status for this one ref proves an upstream rejection. Lost
    // status/transport errors remain unknown after dispatch in the executor.
    const rejected = result.exitCode !== 0 && result.stdout.toString().split('\n').some(line => line.startsWith('!\t') && line.includes(`:refs/heads/${branch}\t`));
    const redact = (bytes: Buffer) => {
      let text = bytes.toString();
      for (const secret of [token, Buffer.from(`x-access-token:${token}`).toString('base64'), input.lease.jwt]) text = text.split(secret).join('[REDACTED]');
      return Buffer.from(text);
    };
    return { ...result, stdout: redact(result.stdout), stderr: redact(result.stderr), ...(rejected ? { writeRejected: true } : {}) };
  };
}

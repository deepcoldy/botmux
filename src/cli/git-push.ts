import { accessSync, constants, statSync } from 'node:fs';
import { runBoundedBytedcliChild, BytedcliBrokerError } from '../core/bytedcli-broker-process.js';
import { GIT_PUSH_COMMAND, validGitPushHost, validGitPushBranch, validGitPushRepo } from '../core/git-push-operation.js';
import { BYTEDCLI_EXEC_LIMITS } from './bytedcli-exec-protocol.js';
import { runBytedcliExecClient } from './bytedcli-exec.js';

export interface GitPushClientOptions {
  readonly realGit: string; readonly cwd?: string; readonly sessionId: string; readonly port: number;
  readonly gitHost?: string;
  readonly argv: readonly string[]; readonly stdout: (bytes: Buffer) => void; readonly stderr: (bytes: Buffer) => void;
  readonly signal?: AbortSignal;
}
function isReadableConfigFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.R_OK);
    return true;
  } catch { return false; }
}
/**
 * Environment for the client's local Git preparation children. The client only
 * parses the workspace repository and reconstructs the push resources; the
 * host broker performs the write with its own clean environment.
 *
 * Healthy system/global config keeps participating so remote/branch resolution
 * matches a normal `git push` (remote.pushDefault, push.default, ...); only a
 * config location Git cannot read is redirected to /dev/null, because Git 2.39
 * dies with exit 128 ("unknown error occurred while reading the configuration
 * files") when GIT_CONFIG_GLOBAL/SYSTEM points at a directory or an
 * unreadable file, which previously failed the whole preparation.
 *
 * GIT_CONFIG_PARAMETERS is an ambient `-c` channel that can carry
 * include.path to the same broken sources or override resolution past the
 * masked file scopes; it is dropped for these children. The turn's
 * authoritative Git config pairs travel via GIT_CONFIG_COUNT /
 * GIT_CONFIG_KEY_<n> / GIT_CONFIG_VALUE_<n> (injected by the worker) and are
 * preserved. The caller's process.env is never mutated.
 */
export function gitPushLocalChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_CONFIG_PARAMETERS;
  for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM'] as const) {
    const value = env[key];
    if (typeof value === 'string' && value.length > 0 && !isReadableConfigFile(value)) env[key] = '/dev/null';
  }
  return env;
}
function repoFromUrl(value: string, host: string): string {
  let repo: string;
  const scp = /^git@([^:]+):([^?#]+)$/.exec(value);
  if (scp) { if (scp[1]!.toLowerCase() !== host) throw new Error('git_push_remote_not_supported'); repo = scp[2]!; }
  else {
    const url = new URL(value);
    if (url.hostname !== host || url.search || url.hash || url.password
      || (url.protocol === 'https:' ? !!url.username || !!url.port : url.protocol !== 'ssh:' || url.username !== 'git' || !!url.port && url.port !== '22')) {
      throw new Error('git_push_remote_not_supported');
    }
    repo = url.pathname.slice(1);
  }
  repo = repo.replace(/\.git$/, '');
  if (!validGitPushRepo(repo)) throw new Error('git_push_remote_not_supported');
  return repo;
}
/** Only local object/config reads and bundle creation run in the Agent. The
 * host receives fixed object bytes and resource names, never this Git path/env. */
export async function runGitPushClient(options: GitPushClientOptions): Promise<number> {
  const fail = (code = 'git_push_unsupported_arguments'): never => { throw new Error(code); };
  const controller = new AbortController(), abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  const timer = setTimeout(abort, 180_000); let pushed = false;
  try {
    const gitHost = options.gitHost?.toLowerCase();
    if (!gitHost || !validGitPushHost(gitHost)) fail('git_push_host_not_configured');
    const argv = options.argv, globals: string[] = []; let index = 0;
    while (argv[index] === '-C') { const dir = argv[index + 1]; if (!dir) fail(); globals.push('-C', dir!); index += 2; }
    if (argv[index++] !== 'push') fail();
    let setUpstream = false; const positionals: string[] = []; let separator = false;
    for (; index < argv.length; index++) {
      const arg = argv[index]!;
      if (arg === '--' && !separator) { separator = true; continue; }
      if (!separator && (arg === '-u' || arg === '--set-upstream')) { setUpstream = true; continue; }
      if (!separator && (arg === '-v' || arg === '--verbose')) continue;
      if (arg.startsWith('-')) fail();
      positionals.push(arg);
    }
    if (positionals.length > 2) fail();
    const local = async (args: readonly string[], max = BYTEDCLI_EXEC_LIMITS.inputBytes, allowMissing = false) => {
      const result = await runBoundedBytedcliChild({ executable: options.realGit, argv: [...globals,
        '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], cwd: options.cwd ?? process.cwd(),
        env: gitPushLocalChildEnv(),
        signal: controller.signal, timeoutMs: 30_000, outputLimitBytes: max });
      if (result.exitCode !== 0 && !(allowMissing && result.exitCode === 1)) fail('git_push_local_preparation_failed');
      return result;
    };
    const config = async (key: string) => (await local(['config', '--get', key], 65536, true)).stdout.toString().trim();
    const current = (await local(['symbolic-ref', '--quiet', '--short', 'HEAD'], 65536, true)).stdout.toString().trim();
    if (current && !validGitPushBranch(current)) fail();
    const remote = positionals[0] ?? ((current ? await config(`branch.${current}.pushRemote`) : '')
      || await config('remote.pushDefault') || (current ? await config(`branch.${current}.remote`) : '') || 'origin');
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(remote)) fail('git_push_remote_not_supported');
    const urls = (await local(['config', '--get-all', `remote.${remote}.pushurl`], 65536, true)).stdout.toString().trim()
      || (await local(['config', '--get-all', `remote.${remote}.url`], 65536, true)).stdout.toString().trim();
    if (!urls || urls.includes('\n')) fail('git_push_remote_not_supported');
    const repo = repoFromUrl(urls, gitHost!);
    if (await config(`remote.${remote}.push`)) fail('git_push_configured_refspec_not_supported');
    const refspec = positionals[1];
    if (refspec && (refspec.startsWith('+') || refspec.split(':').length > 2)) fail();
    const [rawSource, rawDestination] = refspec?.split(':') ?? [current];
    const source = rawSource?.replace(/^refs\/heads\//, '') ?? '';
    if (source !== 'HEAD' && !validGitPushBranch(source)) fail();
    const sourceBranch = source === 'HEAD' ? current : source;
    let branch = rawDestination?.replace(/^refs\/heads\//, '') ?? sourceBranch;
    if (!refspec) {
      const mode = await config('push.default');
      if (mode && !['simple', 'current', 'upstream'].includes(mode)) fail('git_push_default_not_supported');
      const merge = await config(`branch.${current}.merge`), upstreamRemote = await config(`branch.${current}.remote`);
      if (mode === 'upstream') {
        if (upstreamRemote !== remote || !merge.startsWith('refs/heads/')) fail('git_push_upstream_not_supported');
        branch = merge.slice(11);
      } else if (mode !== 'current' && upstreamRemote === remote && merge && merge !== `refs/heads/${current}`) fail('git_push_upstream_not_supported');
    }
    if (!validGitPushBranch(branch) || setUpstream && !sourceBranch) fail();
    const sourceRef = source === 'HEAD' ? 'HEAD' : `refs/heads/${source}`;
    const commit = (await local(['rev-parse', '--verify', `${sourceRef}^{commit}`], 65536)).stdout.toString().trim();
    if (!/^[a-f0-9]{40}$/.test(commit)) fail('git_push_object_format_not_supported');
    // Only tracking refs for this selected remote are used as bundle bases.
    const bases = [...new Set((await local(['for-each-ref', '--format=%(objectname)', `refs/remotes/${remote}/`])).stdout.toString().trim().split('\n'))]
      .filter(oid => /^[a-f0-9]{40}$/.test(oid)).slice(0, 128);
    const hasNew = (await local(['rev-list', '--max-count=1', commit, '--not', ...bases], 65536)).stdout.length !== 0;
    let bundle: Buffer | undefined;
    if (hasNew) {
      try { bundle = (await local(['bundle', 'create', '--version=2', '-', sourceRef, '--not', ...bases])).stdout; }
      catch (error) { if (error instanceof BytedcliBrokerError && error.code === 'output_limit') fail('git_push_bundle_too_large'); throw error; }
      const end = bundle!.indexOf('\n\n');
      const heads = bundle!.subarray(0, end).toString().split('\n').filter(line => /^[a-f0-9]{40} /.test(line));
      if (end < 0 || heads.length !== 1 || !heads[0]!.startsWith(commit + ' ')) fail('git_push_source_changed');
    }
    const result = await runBytedcliExecClient({ sessionId: options.sessionId, port: options.port,
      argv: [GIT_PUSH_COMMAND, 'push', '--repo', repo, '--branch', branch, '--commit', commit, ...(bundle ? ['--body-file', 'bundle'] : [])],
      ...(bundle ? { inputs: { files: [{ id: 'bundle', dataBase64: bundle.toString('base64') }] } } : {}),
      stdout: options.stdout, stderr: options.stderr, signal: controller.signal });
    if (result === 0) {
      pushed = true;
      await local(['update-ref', `refs/remotes/${remote}/${branch}`, commit]);
      if (setUpstream) await local(['branch', '--set-upstream-to', `${remote}/${branch}`, sourceBranch]);
    }
    return result;
  } catch (error) {
    if (pushed) { options.stderr(Buffer.from('botmux: git_push_completed_local_tracking_failed; remote push succeeded, do not retry the push\n')); return 1; }
    const message = error instanceof BytedcliBrokerError ? error.code : (error as Error).message;
    options.stderr(Buffer.from(`botmux: ${/^git_push_[a-z_]+$/.test(message) ? message : 'git_push_local_preparation_failed'}\n`));
    return 77;
  } finally { clearTimeout(timer); options.signal?.removeEventListener('abort', abort); }
}

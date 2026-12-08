import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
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
 * Sanitize one Git config-file scope for a local preparation child.
 *
 * An explicit GIT_CONFIG_* path is resolved against `effectiveCwd` (the cwd
 * the Git child reaches after applying its leading `-C` options), because Git
 * resolves relative config paths only after that chdir. A readable file is
 * pinned to its absolute path so every local child judges the same location;
 * an unreadable location (directory, permission error, missing) is redirected
 * to /dev/null, since Git 2.39 dies with exit 128 ("unknown error occurred
 * while reading the configuration files") otherwise.
 *
 * With no explicit override, Git uses its compiled default location
 * (`$HOME/.gitconfig`, `/etc/gitconfig`); a default that exists but is not a
 * readable file gets the same degradation, while a missing default is the
 * normal case and is left alone.
 */
function sanitizeConfigLocation(
  env: NodeJS.ProcessEnv,
  key: 'GIT_CONFIG_GLOBAL' | 'GIT_CONFIG_SYSTEM',
  effectiveCwd: string,
  defaultPath?: string,
): void {
  const raw = env[key];
  if (typeof raw === 'string' && raw.length > 0) {
    const resolved = isAbsolute(raw) ? raw : resolve(effectiveCwd, raw);
    env[key] = isReadableConfigFile(resolved) ? resolved : '/dev/null';
    return;
  }
  if (defaultPath && existsSync(defaultPath) && !isReadableConfigFile(defaultPath)) env[key] = '/dev/null';
}
function resolveConfigPath(effectiveCwd: string, value: string): string {
  return isAbsolute(value) ? value : resolve(effectiveCwd, value);
}
/**
 * The two default global config files Git reads when GIT_CONFIG_GLOBAL is
 * unset: `$HOME/.gitconfig` (higher precedence) and
 * `$XDG_CONFIG_HOME/git/config`, falling back to `$HOME/.config/git/config`.
 */
function defaultGlobalConfigPaths(env: NodeJS.ProcessEnv, effectiveCwd: string): string[] {
  const home = env.HOME || homedir();
  const xdgConfigHome = env.XDG_CONFIG_HOME || join(home, '.config');
  return [
    resolveConfigPath(effectiveCwd, join(home, '.gitconfig')),
    resolveConfigPath(effectiveCwd, join(xdgConfigHome, 'git', 'config')),
  ];
}
/** Maximum numbered GIT_CONFIG_COUNT pairs this boundary will rewrite. The
 * worker-authored block has a handful of identity pairs; a larger or malformed
 * block is left untouched so Git's own validation rejects it. */
const MAX_NUMBERED_CONFIG_PAIRS = 64;
/**
 * Remove include* keys from the inherited GIT_CONFIG_COUNT/KEY/VALUE block.
 * Numbered pairs are the turn's authoritative identity channel (worker-authored
 * credential.helper / core.askPass / identity pairs), but an `include.path` or
 * `includeIf.*.path` pair would make Git follow a (possibly broken) chain and
 * die with exit 128. The block is re-encoded with contiguous indices.
 *
 * The block is validated strictly and bounded: a malformed COUNT or an
 * incomplete KEY/VALUE sequence is left exactly as inherited so native Git
 * validation (which rejects it) is preserved instead of being "fixed" into a
 * working but different configuration.
 */
function stripIncludeConfigPairs(env: NodeJS.ProcessEnv): void {
  const rawCount = env.GIT_CONFIG_COUNT;
  if (rawCount === undefined) return;
  if (!/^(?:0|[1-9][0-9]*)$/.test(rawCount)) return;
  const declared = Number(rawCount);
  if (!Number.isSafeInteger(declared) || declared > MAX_NUMBERED_CONFIG_PAIRS) return;
  const pairs: Array<[string, string]> = [];
  for (let i = 0; i < declared; i++) {
    const key = env[`GIT_CONFIG_KEY_${i}`];
    const value = env[`GIT_CONFIG_VALUE_${i}`];
    if (typeof key !== 'string' || typeof value !== 'string') return;
    if (/^include(?:If\.)?\./i.test(key)) continue;
    pairs.push([key, value]);
  }
  delete env.GIT_CONFIG_COUNT;
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)) delete env[key];
  }
  if (pairs.length) {
    env.GIT_CONFIG_COUNT = String(pairs.length);
    pairs.forEach(([key, value], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = key;
      env[`GIT_CONFIG_VALUE_${i}`] = value;
    });
  }
}
/**
 * Environment for the client's local Git preparation children. The client only
 * parses the workspace repository and reconstructs the push resources; the
 * host broker performs the write with its own clean environment.
 *
 * Healthy system/global config keeps participating so remote/branch resolution
 * matches a normal `git push` (remote.pushDefault, push.default, ...); only a
 * config location Git cannot read is degraded. The full include chain of the
 * selected file sources is validated asynchronously by
 * {@link hardenConfigChains} after this synchronous construction.
 *
 * Ambient config-injection channels are removed or constrained:
 *  - `GIT_CONFIG_PARAMETERS` (shell `-c` channel, can carry include.path): deleted.
 *  - `GIT_CONFIG` (makes `git config` reads use one file while other Git
 *    commands merge normal scopes, desynchronizing the client's parsing): deleted.
 *  - `GIT_CONFIG_COUNT` numbered pairs: include* keys filtered, identity pairs kept.
 * `GIT_CONFIG_GLOBAL` presence is distinguished from an empty value (empty means
 * Git disables the global scope). The caller's process.env is never mutated.
 *
 * @param effectiveCwd working directory the Git child ends up in after the
 *   leading `-C` chain (spawn cwd plus each `-C` directory, resolved in order).
 */
export function gitPushLocalChildEnv(
  base: NodeJS.ProcessEnv = process.env,
  effectiveCwd: string = process.cwd(),
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_CONFIG_PARAMETERS;
  delete env.GIT_CONFIG;
  stripIncludeConfigPairs(env);
  if (env.GIT_CONFIG_GLOBAL !== undefined) {
    // An explicit selector (including '' which Git treats as "no global file")
    // replaces the default global sources.
    sanitizeConfigLocation(env, 'GIT_CONFIG_GLOBAL', effectiveCwd);
  } else {
    // The default global scope is two files (~/.gitconfig and the XDG file).
    // When one source is unreadable at the top level, point GIT_CONFIG_GLOBAL
    // at the sole healthy source instead of masking the whole scope with
    // /dev/null; chain-level breakage is handled by hardenConfigChains.
    const healthy: string[] = [];
    let hasUnreadable = false;
    for (const path of defaultGlobalConfigPaths(env, effectiveCwd)) {
      if (!existsSync(path)) continue;
      if (isReadableConfigFile(path)) healthy.push(path); else hasUnreadable = true;
    }
    if (hasUnreadable) env.GIT_CONFIG_GLOBAL = healthy.length === 1 ? healthy[0]! : '/dev/null';
  }
  // GIT_CONFIG_NOSYSTEM=1 already makes Git skip the system scope entirely.
  if (env.GIT_CONFIG_NOSYSTEM !== '1') sanitizeConfigLocation(env, 'GIT_CONFIG_SYSTEM', effectiveCwd, '/etc/gitconfig');
  return env;
}
interface ChainProbeContext {
  readonly cwd: string;
  readonly globals: readonly string[];
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly realGit: string;
  readonly signal: AbortSignal;
}
/**
 * Bounded real-Git probe of a config file's full include chain in the SAME
 * repository/option context as the client's local children (same spawn cwd and
 * leading `-C` chain, same system-scope selectors). The candidate is installed
 * as GIT_CONFIG_GLOBAL/SYSTEM; `git config --get core.bare` forces a full
 * config-chain load while emitting almost no output, so a large healthy
 * configuration cannot trip the output limit. A broken include makes Git exit
 * 128; a missing key exits 1 and is still a healthy chain.
 */
async function configChainHealthy(
  file: string,
  scope: 'global' | 'system',
  ctx: ChainProbeContext,
): Promise<boolean> {
  try {
    const probeEnv: NodeJS.ProcessEnv = { ...ctx.baseEnv, PATH: '/usr/bin:/bin', GIT_TERMINAL_PROMPT: '0' };
    if (scope === 'global') probeEnv.GIT_CONFIG_GLOBAL = file;
    else { probeEnv.GIT_CONFIG_SYSTEM = file; probeEnv.GIT_CONFIG_GLOBAL = '/dev/null'; }
    const result = await runBoundedBytedcliChild({
      executable: ctx.realGit,
      argv: [...ctx.globals, 'config', '--get', 'core.bare'],
      cwd: ctx.cwd, env: probeEnv,
      signal: ctx.signal, timeoutMs: 5_000, outputLimitBytes: 65_536,
    });
    return result.exitCode === 0 || result.exitCode === 1;
  } catch { return false; }
}
/**
 * Validate the include chains of the file sources selected by
 * {@link gitPushLocalChildEnv} and downgrade any source whose chain is broken,
 * preserving a healthy sibling where possible. Runs once per push so every
 * local child shares the same finalized environment.
 */
async function hardenConfigChains(
  env: NodeJS.ProcessEnv,
  effectiveCwd: string,
  probeCwd: string,
  globals: readonly string[],
  realGit: string,
  signal: AbortSignal,
): Promise<void> {
  const ctx: ChainProbeContext = { cwd: probeCwd, globals, baseEnv: env, realGit, signal };
  const globalValue = env.GIT_CONFIG_GLOBAL;
  if (typeof globalValue === 'string' && globalValue.length > 0 && globalValue !== '/dev/null') {
    if (!await configChainHealthy(globalValue, 'global', ctx)) env.GIT_CONFIG_GLOBAL = '/dev/null';
  } else if (globalValue === undefined) {
    const paths = defaultGlobalConfigPaths(env, effectiveCwd);
    const healthy: string[] = [];
    let broken = false;
    for (const path of paths) {
      if (!existsSync(path)) continue;
      if (await configChainHealthy(path, 'global', ctx)) healthy.push(path); else broken = true;
    }
    if (broken) env.GIT_CONFIG_GLOBAL = healthy.length === 1 ? healthy[0]! : '/dev/null';
  }
  if (env.GIT_CONFIG_NOSYSTEM !== '1') {
    const systemValue = env.GIT_CONFIG_SYSTEM;
    if (typeof systemValue === 'string' && systemValue.length > 0 && systemValue !== '/dev/null') {
      if (!await configChainHealthy(systemValue, 'system', ctx)) env.GIT_CONFIG_SYSTEM = '/dev/null';
    } else if (systemValue === undefined && existsSync('/etc/gitconfig')) {
      if (!await configChainHealthy('/etc/gitconfig', 'system', ctx)) env.GIT_CONFIG_SYSTEM = '/dev/null';
    }
  }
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
    const argv = options.argv, globals: string[] = [], cwdDirs: string[] = []; let index = 0;
    while (argv[index] === '-C') { const dir = argv[index + 1]; if (!dir) fail(); globals.push('-C', dir!); cwdDirs.push(dir!); index += 2; }
    if (argv[index++] !== 'push') fail();
    const spawnCwd = options.cwd ?? process.cwd();
    // Git applies the leading -C chain before resolving relative config paths.
    let effectiveGitCwd = spawnCwd;
    for (const dir of cwdDirs) effectiveGitCwd = resolve(effectiveGitCwd, dir);
    // Build the child environment once and validate every selected config
    // source's include chain so all local children share the same sanitized env.
    const childEnv = gitPushLocalChildEnv(process.env, effectiveGitCwd);
    await hardenConfigChains(childEnv, effectiveGitCwd, spawnCwd, globals, options.realGit, controller.signal);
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
        '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], cwd: spawnCwd,
        env: childEnv,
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

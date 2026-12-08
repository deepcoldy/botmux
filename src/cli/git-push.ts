import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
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
/** Maximum numbered GIT_CONFIG_COUNT pairs the boundary will rewrite. The
 * worker-authored block has a handful of identity pairs; a valid but larger
 * block is rejected before HTTP rather than partially filtered. */
const MAX_NUMBERED_CONFIG_PAIRS = 64;
/** Git's GIT_CONFIG_COUNT accepts an optional leading '+' and leading zeros
 * (but not trailing junk such as "1junk"); mirror that numeric syntax. */
const COUNT_PATTERN = /^[+]?[0-9]+$/;
/**
 * Filter include* keys from the inherited GIT_CONFIG_COUNT/KEY/VALUE block
 * and re-encode it with contiguous indices. Numbered pairs are the turn's
 * authoritative identity channel (worker-authored credential.helper /
 * core.askPass / identity pairs); `include.path` / `includeIf.<condition>.path`
 * pairs would make Git follow a possibly broken chain and die with exit 128.
 *
 * Malformed/incomplete blocks are left untouched so native Git validation
 * rejects them; a valid block larger than MAX_NUMBERED_CONFIG_PAIRS throws so
 * the push fails closed instead of running with an unfiltered include.
 */
function sanitizeNumberedConfigPairs(env: NodeJS.ProcessEnv): void {
  const rawCount = env.GIT_CONFIG_COUNT;
  if (rawCount === undefined) return;
  if (!COUNT_PATTERN.test(rawCount)) return; // e.g. "1junk": leave for Git to reject
  const declared = Number(rawCount);
  if (!Number.isSafeInteger(declared) || declared < 0) return;
  if (declared > MAX_NUMBERED_CONFIG_PAIRS) throw new Error('git_push_config_env_invalid');
  const pairs: Array<[string, string]> = [];
  for (let i = 0; i < declared; i++) {
    const key = env[`GIT_CONFIG_KEY_${i}`];
    const value = env[`GIT_CONFIG_VALUE_${i}`];
    if (typeof key !== 'string' || typeof value !== 'string') return; // incomplete: native rejection
    if (/^include(?:If)?\./i.test(key)) continue; // include.path / includeIf.<cond>.path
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
 * Synchronous, deterministic environment cleanup for the client's local Git
 * preparation children. Ambient config-injection channels that cannot be
 * validated cheaply are removed; file-source include-chain hardening is done
 * once by {@link hardenConfigChains} with faithful Git probes. The caller's
 * process.env is never mutated.
 *
 *  - `GIT_CONFIG_PARAMETERS` (shell `-c` channel, can carry include.path): deleted.
 *  - `GIT_CONFIG` (makes `git config` reads use one file while other Git
 *    commands merge normal scopes, desynchronizing the client's parsing): deleted.
 *  - `GIT_CONFIG_COUNT` numbered pairs: include* keys filtered, identity pairs kept.
 * `GIT_CONFIG_GLOBAL`/`SYSTEM` selectors are left as inherited (including ''
 * which Git treats as disabled) for the async chain hardening to validate in
 * the real `-C`/cwd context.
 */
export function gitPushLocalChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_CONFIG_PARAMETERS;
  delete env.GIT_CONFIG;
  sanitizeNumberedConfigPairs(env);
  return env;
}
/**
 * The two default global config files Git reads when GIT_CONFIG_GLOBAL is
 * unset: `$HOME/.gitconfig` (higher precedence) and
 * `$XDG_CONFIG_HOME/git/config`, falling back to `$HOME/.config/git/config`.
 * Paths are joined from the environment as Git resolves them; no lexical
 * normalization is applied so symlink/`..` traversal is left to Git's own `-C`
 * handling in the faithful probes and real children.
 */
function defaultGlobalConfigPaths(env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME || homedir();
  const xdgConfigHome = env.XDG_CONFIG_HOME || join(home, '.config');
  return [join(home, '.gitconfig'), join(xdgConfigHome, 'git', 'config')];
}
type ChainVerdict = 'healthy' | 'broken' | 'error';
interface ChainProbeContext {
  readonly cwd: string;
  readonly globals: readonly string[];
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly realGit: string;
  readonly signal: AbortSignal;
}
/**
 * Physical working directory after applying the leading `-C` chain the way the
 * OS resolves it (symlinks and `..` included), so a relative config selector
 * is classified against the same directory Git enters. Pure lexical
 * `resolve()` would misfold `link/../repo` across a symlink.
 */
function physicalCwd(spawnCwd: string, globals: readonly string[]): string {
  let cwd = spawnCwd;
  for (let i = 0; i < globals.length; i++) {
    if (globals[i] !== '-C') continue;
    const dir = globals[++i]!;
    try { cwd = realpathSync(isAbsolute(dir) ? dir : join(cwd, dir)); }
    catch { cwd = isAbsolute(dir) ? dir : join(cwd, dir); }
  }
  return cwd;
}
/** Classify a selector's top-level path using physical filesystem semantics.
 * Only ENOENT means absent; ELOOP/EACCES/EIO etc. are unreadable and must be
 * degraded rather than treated as a healthy missing selector. */
function classifyTopLevel(file: string, physicalBase: string): 'file' | 'dir' | 'missing' | 'unreadable' {
  const path = isAbsolute(file) ? file : join(physicalBase, file);
  try { return statSync(path).isFile() ? 'file' : 'dir'; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable'; }
}
/**
 * Probe one config file's full include chain in the SAME repository/option
 * context as the real local children (same spawn cwd and leading `-C` chain,
 * same environment selectors). The candidate is installed as
 * GIT_CONFIG_GLOBAL/SYSTEM; `git config --get-regexp` with a non-matching
 * pattern forces a full config-chain load (including conditional includes)
 * while emitting almost no output, so a large healthy configuration cannot
 * trip the output limit. Exit 0/1 means the chain is readable (1 = no match);
 * exit 128 is a config-chain fatal. Runner/timeout/spawn failures are 'error'
 * and must fail closed, not be read as a broken config.
 */
async function probeConfigChain(
  file: string,
  scope: 'global' | 'system',
  ctx: ChainProbeContext,
): Promise<ChainVerdict> {
  try {
    const probeEnv: NodeJS.ProcessEnv = { ...ctx.baseEnv, PATH: '/usr/bin:/bin', GIT_TERMINAL_PROMPT: '0' };
    if (scope === 'global') probeEnv.GIT_CONFIG_GLOBAL = file;
    else { probeEnv.GIT_CONFIG_SYSTEM = file; probeEnv.GIT_CONFIG_GLOBAL = '/dev/null'; }
    const result = await runBoundedBytedcliChild({
      executable: ctx.realGit,
      argv: [...ctx.globals, 'config', '--get-regexp', '^__botmux_chain_probe__$'],
      cwd: ctx.cwd, env: probeEnv,
      signal: ctx.signal, timeoutMs: 5_000, outputLimitBytes: 65_536,
    });
    if (result.exitCode === 0 || result.exitCode === 1) return 'healthy';
    return 'broken';
  } catch { return 'error'; }
}
/**
 * Assess one selector: a direct directory is broken without a probe; a missing
 * selector file is ignored by Git (healthy); a regular file is chain-probed.
 */
async function assessSelector(
  file: string,
  scope: 'global' | 'system',
  ctx: ChainProbeContext,
  physicalBase: string,
): Promise<ChainVerdict> {
  const top = classifyTopLevel(file, physicalBase);
  if (top === 'dir' || top === 'unreadable') return 'broken';
  if (top === 'missing') return 'healthy';
  return probeConfigChain(file, scope, ctx);
}
/**
 * Single authority for config-source chain hardening, run once per push over
 * the shared child environment. The SYSTEM scope is purified FIRST so global
 * probes inherit the same system isolation as the real children (a broken
 * system chain must not poison a healthy global verdict). Chain-broken
 * sources are downgraded to /dev/null or to the sole healthy sibling; probe
 * infrastructure errors throw and fail the push closed (never silently push
 * to a different destination).
 */
async function hardenConfigChains(env: NodeJS.ProcessEnv, ctx: ChainProbeContext): Promise<void> {
  const failClosed = (): never => { throw new Error('git_push_config_probe_unavailable'); };
  const physicalBase = physicalCwd(ctx.cwd, ctx.globals);
  // 1) System scope first.
  if (env.GIT_CONFIG_NOSYSTEM !== '1') {
    const sys = env.GIT_CONFIG_SYSTEM;
    let candidate: string | undefined;
    if (typeof sys === 'string' && sys.length > 0 && sys !== '/dev/null') candidate = sys;
    else if (sys === undefined && existsSync('/etc/gitconfig')) candidate = '/etc/gitconfig';
    if (candidate) {
      const verdict = await assessSelector(candidate, 'system', { ...ctx, baseEnv: env }, physicalBase);
      if (verdict === 'error') failClosed();
      if (verdict === 'broken') env.GIT_CONFIG_SYSTEM = '/dev/null';
    }
  }
  // 2) Global scope (probe env now inherits the purified system selector).
  const g = env.GIT_CONFIG_GLOBAL;
  if (g !== undefined) {
    if (typeof g === 'string' && g.length > 0 && g !== '/dev/null') {
      const verdict = await assessSelector(g, 'global', { ...ctx, baseEnv: env }, physicalBase);
      if (verdict === 'error') failClosed();
      if (verdict === 'broken') env.GIT_CONFIG_GLOBAL = '/dev/null';
    }
    // '' (empty) is Git's "disable global" and '/dev/null' is already inert.
  } else {
    const paths = defaultGlobalConfigPaths(env);
    const healthy: string[] = [];
    let broken = false;
    for (const path of paths) {
      // Classify against the physical -C cwd (not the Node process cwd) and
      // let classifyTopLevel distinguish absent / directory / unreadable.
      const top = classifyTopLevel(path, physicalBase);
      if (top === 'missing') continue;
      if (top === 'dir' || top === 'unreadable') { broken = true; continue; }
      const verdict = await probeConfigChain(path, 'global', { ...ctx, baseEnv: env });
      if (verdict === 'error') failClosed();
      if (verdict === 'healthy') healthy.push(path); else broken = true;
    }
    if (broken) env.GIT_CONFIG_GLOBAL = healthy.length === 1 ? healthy[0]! : '/dev/null';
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
    const argv = options.argv, globals: string[] = []; let index = 0;
    while (argv[index] === '-C') { const dir = argv[index + 1]; if (!dir) fail(); globals.push('-C', dir!); index += 2; }
    if (argv[index++] !== 'push') fail();
    const spawnCwd = options.cwd ?? process.cwd();
    // Deterministic channel cleanup once; chain hardening runs faithful Git
    // probes in the same cwd/-C context as the local children.
    const childEnv = gitPushLocalChildEnv(process.env);
    await hardenConfigChains(childEnv, { cwd: spawnCwd, globals, baseEnv: childEnv, realGit: options.realGit, signal: controller.signal });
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

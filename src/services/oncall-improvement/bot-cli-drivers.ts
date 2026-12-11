import { closeSync, constants, lstatSync, openSync, realpathSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { resolveSandboxMode } from '../../adapters/cli/sandbox-mode.js';
import { baselineDeniedHostPaths } from '../../adapters/cli/fs-policy.js';
import { shouldRedirectCliData } from '../../adapters/cli/read-isolation.js';
import { effectiveDefaultWorkingDir, type BotConfig } from '../../bot-registry.js';
import { systemBwrapPath } from '../../core/system-bwrap.js';
import { applySessionOwnerEnv } from '../../utils/child-env.js';
import { locateExecutable } from '../../utils/executable.js';
import { expandHomePath } from '../../utils/working-dir.js';
import { stripAtomcodeRefreshToken } from '../atomcode-isolated-home.js';
import { CLAUDE_MANAGED_SETTINGS_PATHS, claudeAuthOverrideKeys } from '../cli-credential-source.js';
import { CodexAppServerProbe } from '../codex-app-threads.js';
import { botHomeForSessionDataDir } from '../codex-isolated-config.js';
import { assertPiCredential } from '../constrained-invocation/pi-runtime.js';
import { CONSTRAINED_CODEX_CONFIG } from '../constrained-invocation/codex-profile.js';
import { buildSeededQoderSettings, QODER_PAT_ENV_KEYS } from '../qoder-isolated-home.js';
import { buildOneShotEnv, hostRequiresCredentialIsolation, oneShotProfileEnv } from '../session-group-title.js';
import { isCurrentBotCliFailure, type CurrentBotCliFailure } from './cli-diagnostics.js';
import { canonicalReviewPath, reviewSandboxArgs, withinReviewPath } from './review-sandbox.js';
import { ANALYZER_TIMEOUT_MS, readRegular, runNative, withAnalyzerTimeout, type AnalyzerProvider } from './review-process.js';

type ConfigFailure = CurrentBotCliFailure | 'analyzer_network_policy_unsupported';
type UnavailableReason = ConfigFailure | 'isolated_cli_unavailable' | 'isolated_cli_login_required' | 'isolated_cli_unsupported';
interface ReviewLaunch {
  appId: string;
  cliId: string;
  backendType?: BotConfig['backendType'];
  command: string;
  commandOverride: boolean;
  searchPath?: string;
  home: string;
  source: string;
  botCodexHome: boolean;
  sandbox: boolean;
  paths?: BotConfig['sandboxPaths'];
  workingDir?: string;
  model?: string;
  env: NodeJS.ProcessEnv;
}
interface ReviewCliDriver {
  command: string;
  profile: { env: string; dir: string };
  preserveCodexLaunch?: boolean;
  validateEnv?: (env: NodeJS.ProcessEnv) => CurrentBotCliFailure | undefined;
  filterEnv?: (key: string) => boolean;
  inspect(launch: ReviewLaunch, dataDir: string): void;
  analyzer(launch: ReviewLaunch, dataDir: string, checkCurrent: () => void): AnalyzerProvider;
}

export function analyzerHasNetworkPolicy(bot: BotConfig): boolean {
  return bot.sandboxNetwork === false || !!bot.sandboxNetworkPolicy;
}

const localNativeBackends = new Set(['pty', 'tmux', 'herdr', 'zellij', 'zmx', 'hc']);
const unsupportedLaunchEnv = /^(?:node_extra_ca_certs|node_options|ssl_cert_file|ssl_cert_dir|curl_ca_bundle|requests_ca_bundle|cli_extra_args)$/i;
const proxyEnv = /^(?:https?_proxy|no_proxy|all_proxy)$/i;

function currentBotCliLaunch(bot: BotConfig, dataDir: string, driver: ReviewCliDriver): ReviewLaunch | ConfigFailure {
  if (analyzerHasNetworkPolicy(bot)) return 'analyzer_network_policy_unsupported';
  if (process.platform !== 'linux') return 'isolated_cli_platform';
  // wrapperCli selects an alternate launcher protocol. cliPathOverride is
  // the executable entry point and can be a regular script or symlink.
  if (bot.wrapperCli) return 'isolated_cli_native_required';
  if (bot.credentialsSourceDir) return 'isolated_cli_custom_login';
  if (bot.cliLaunchMode || bot.codexInstancePool || bot.codexProfile) return 'isolated_cli_launch_config';
  if (bot.existingAppServer || bot.remoteRunner || bot.codexRpcInput
    || (bot.backendType !== undefined && !localNativeBackends.has(bot.backendType))) return 'isolated_cli_backend';
  if (bot.readIsolation || hostRequiresCredentialIsolation(bot.plugins)
    || (!driver.preserveCodexLaunch && bot.codexAuthSync === 'isolated')) return 'isolated_cli_sandbox';
  try {
    const env = buildOneShotEnv(bot);
    const mode = resolveSandboxMode({ configSandbox: bot.sandbox, readIsolation: bot.readIsolation,
      envValue: process.env.BOTMUX_SANDBOX });
    const botCodexHome = !!driver.preserveCodexLaunch && mode !== 'scratch' && shouldRedirectCliData({
      sandboxRequested: mode !== 'off', forcePerBotHome: bot.codexAuthSync === 'isolated',
      supportsReadIsolation: true, sessionDataDir: dataDir,
    });
    const failure = driver.validateEnv?.(env);
    if (failure) return failure;
    const home = env.HOME || userInfo().homedir;
    const selectedProfile = driver.preserveCodexLaunch ? env.CODEX_HOME
      : (oneShotProfileEnv(bot)[driver.profile.env] ?? env[driver.profile.env])?.trim() || undefined;
    const source = botCodexHome ? join(botHomeForSessionDataDir(dataDir, bot.larkAppId), 'codex')
      : selectedProfile === '~' ? home : selectedProfile?.startsWith('~/') ? join(home, selectedProfile.slice(2))
        : selectedProfile ?? join(home, driver.profile.dir);
    if (!isAbsolute(home) || !isAbsolute(source)) return 'isolated_cli_launch_config';
    const workingDir = effectiveDefaultWorkingDir(bot) ?? bot.workingDir;
    const childEnv = driver.preserveCodexLaunch
      ? { ...env, ...(botCodexHome || selectedProfile ? { CODEX_HOME: source } : {}) }
      : Object.fromEntries(Object.entries(env).filter(([key]) => proxyEnv.test(key) || driver.filterEnv?.(key)));
    const paths = driver.preserveCodexLaunch && mode === 'off' ? undefined : structuredClone(bot.sandboxPaths);
    return {
      appId: bot.larkAppId, cliId: bot.cliId, backendType: bot.backendType,
      command: expandHomePath(bot.cliPathOverride?.trim() || driver.command),
      commandOverride: !!bot.cliPathOverride?.trim(), searchPath: env.PATH, home, source,
      botCodexHome, sandbox: !driver.preserveCodexLaunch || mode !== 'off',
      paths,
      workingDir: workingDir ? resolve(expandHomePath(workingDir)) : undefined,
      model: bot.model?.trim(), env: childEnv,
    };
  } catch { return 'isolated_cli_launch_config'; }
}

function checkedLaunch(bot: BotConfig, dataDir: string) {
  if (analyzerHasNetworkPolicy(bot)) return 'analyzer_network_policy_unsupported';
  if (process.platform !== 'linux') return 'isolated_cli_platform';
  const driver = drivers.get(bot.cliId);
  if (!driver) return 'isolated_cli_adapter';
  const launch = currentBotCliLaunch(bot, dataDir, driver);
  return typeof launch === 'string' ? launch : { driver, launch };
}

/** Static inspection for Dashboard status. Capability probes run only inside bwrap. */
export function currentBotCliUnavailableReason(bot: BotConfig, dataDir: string): UnavailableReason | undefined {
  const checked = checkedLaunch(bot, dataDir);
  if (typeof checked === 'string') return checked;
  try { checked.driver.inspect(checked.launch, dataDir); }
  catch (error) {
    if (error instanceof Error && (isCurrentBotCliFailure(error.message)
      || error.message === 'isolated_cli_login_required' || error.message === 'isolated_cli_unsupported')) return error.message;
    return 'isolated_cli_unavailable';
  }
}

export function supportsCurrentBotCli(bot: BotConfig, dataDir: string): boolean {
  return currentBotCliUnavailableReason(bot, dataDir) === undefined;
}

export function currentBotCliConfigReason(bot: BotConfig, dataDir: string): ConfigFailure | undefined {
  const checked = checkedLaunch(bot, dataDir);
  return typeof checked === 'string' ? checked : undefined;
}

export function currentBotCliAnalyzer(bot: BotConfig, dataDir: string, currentBot: () => BotConfig): AnalyzerProvider {
  const checked = checkedLaunch(bot, dataDir);
  if (typeof checked === 'string') throw new Error(checked);
  const { launch, driver } = checked;
  return driver.analyzer(launch, dataDir, () => {
    const current = checkedLaunch(currentBot(), dataDir);
    if (typeof current === 'string') throw new Error(current);
    if (!isDeepStrictEqual(launch, current.launch)) throw new Error('authority_changed');
  });
}
function optionalLoginSettings(path: string): string | undefined {
  try { return readRegular(path, 1024 * 1024).toString('utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function readCodexProfile(source: string, expectedSource: string, ownProfile: boolean) {
  const config = optionalLoginSettings(join(source, 'config.toml'));
  let auth: Buffer | undefined;
  try { auth = readRegular(join(source, 'auth.json'), 128 * 1024, ownProfile); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(ownProfile ? 'isolated_cli_isolated_login_required' : 'isolated_cli_login_required');
    }
  }
  if (ownProfile && config === undefined && !auth) throw new Error('isolated_cli_isolated_login_required');
  const catalogPath = config && parseToml(config).model_catalog_json;
  const localCatalog = typeof catalogPath === 'string' ? relative(expectedSource, resolve(expectedSource, catalogPath)) : '';
  let catalog: { name: string; bytes: Buffer } | undefined;
  // Other catalog locations are served by the Bot's existing read-only sandbox grants.
  if (localCatalog && !localCatalog.includes('/') && localCatalog !== '..'
    && localCatalog !== 'auth.json' && localCatalog !== 'config.toml') {
    try { catalog = { name: localCatalog, bytes: readRegular(join(source, localCatalog), 8_000_000, ownProfile) }; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return { config, auth, catalog };
}

function readBotCodexProfile(launch: ReviewLaunch, dataDir: string) {
  const root = dirname(dataDir);
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let directory: number | undefined;
  try {
    // Walk the Bot's profile without following aliases to any other Bot's files.
    directory = openSync(realpathSync(root), flags);
    for (const segment of relative(root, launch.source).split('/')) {
      const next = openSync(join('/proc/self/fd', String(directory), segment), flags);
      closeSync(directory);
      directory = next;
    }
    return readCodexProfile(`/proc/self/fd/${directory}`, launch.source, true);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new Error('isolated_cli_isolated_login_required');
    throw error;
  } finally {
    if (directory !== undefined) closeSync(directory);
  }
}

function currentCodexExecutable(launch: ReviewLaunch) {
  const executable = locateExecutable(launch.command, { PATH: launch.searchPath });
  const sandbox = launch.sandbox && systemBwrapPath();
  if (!executable || (launch.sandbox && !sandbox)) throw new Error('isolated_cli_unavailable');
  return { executable, sandbox };
}

function currentCodexProfile(launch: ReviewLaunch, dataDir: string, source: string, sandbox: boolean) {
  try {
    if (launch.botCodexHome) return readBotCodexProfile(launch, dataDir);
    if (sandbox) return readCodexProfile(source, source, false);
  } catch (error) {
    if (error instanceof Error && ['isolated_cli_isolated_login_required', 'isolated_cli_login_required'].includes(error.message)) {
      throw error;
    }
    throw new Error('isolated_cli_profile_unreadable');
  }
}

// Keep the Bot's profile and provider, while configuring the app-server to
// start an ephemeral thread with no execution environment or capability roots.
const { cli_auth_credentials_store: _authStore, ...codexReviewConfig } = parseToml(CONSTRAINED_CODEX_CONFIG);
const codexReviewOverrides = [
  '-c', 'features.hooks=false',
  '-c', 'features.plugins=false',
  '-c', 'features.remote_plugin=false',
  '-c', 'orchestrator.mcp.enabled=false',
  '-c', 'notify=[]',
  '-c', 'developer_instructions=""',
];

function currentCodexAnalyzer(launch: ReviewLaunch, dataDir: string,
  checkCurrent: () => void): AnalyzerProvider {
  return withAnalyzerTimeout({
    async analyze(system, input, signal) {
      checkCurrent();
      const { executable, sandbox } = currentCodexExecutable(launch);
      if (!isAbsolute(dataDir)) throw new Error('invalid_data_directory');
      const scratch = await mkdtemp(join(tmpdir(), 'oncall-analyzer-'));
      try {
        signal.throwIfAborted();
        checkCurrent();
        const source = canonicalReviewPath(launch.source);
        const home = canonicalReviewPath(launch.home);
        const work = join(scratch, 'work');
        await mkdir(work, { mode: 0o700 });
        const profile = currentCodexProfile(launch, dataDir, source, !!sandbox);
        const profileCopy = join(scratch, 'profile');
        const childEnv = { ...launch.env, ...(sandbox ? { HOME: home, CODEX_HOME: source } : {}) };
        applySessionOwnerEnv(childEnv, undefined);
        const bin = sandbox || executable;
        const launchArgs = async (catalog?: string) => sandbox
          ? [...await reviewSandboxArgs({
            cliId: launch.cliId, executable: realpathSync(executable), home, botmuxRoot: canonicalReviewPath(dirname(dataDir)),
            profile: source, profileCopy, scratch, work, paths: launch.paths, catalog,
          }), realpathSync(executable), ...codexReviewOverrides]
          : codexReviewOverrides;
        if (sandbox) {
          await mkdir(profileCopy, { mode: 0o700 });
          if (profile?.config !== undefined) await writeFile(join(profileCopy, 'config.toml'), profile.config, { mode: 0o600 });
          if (profile?.auth) await writeFile(join(profileCopy, 'auth.json'), profile.auth, { mode: 0o600 });
          if (profile?.catalog) await writeFile(join(profileCopy, profile.catalog.name), profile.catalog.bytes, { mode: 0o600 });
        }
        const catalogPath = join(scratch, 'models.json');
        return await appServerReview({
          launch, source, bin, work, cliWork: work, childEnv, launchArgs, catalogHostPath: catalogPath,
          catalogPath, system, input, signal, checkCurrent,
        });
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },
  });
}


interface AppServerReviewInput {
  launch: ReviewLaunch;
  source: string;
  bin: string;
  work: string;
  cliWork: string;
  childEnv: NodeJS.ProcessEnv;
  launchArgs: (catalog?: string) => Promise<string[]>;
  catalogHostPath: string;
  catalogPath: string;
  system: string;
  input: string;
  signal: AbortSignal;
  checkCurrent: () => void;
}

async function appServerReview(options: AppServerReviewInput): Promise<string> {
  const { launch, source, bin, work, cliWork, childEnv, launchArgs, catalogHostPath, catalogPath,
    system, input, signal, checkCurrent } = options;
  const catalog = JSON.parse(await runNative(bin, [...await launchArgs(), 'debug', 'models'], '', signal,
    undefined, { cwd: work, env: childEnv }));
  // Model metadata can advertise tools independently of the feature flags.
  // Keep the model IDs and transport metadata from this Bot's catalog.
  for (const model of catalog.models) {
    delete model.apply_patch_tool_type;
    model.experimental_supported_tools = [];
    model.tool_mode = 'direct';
  }
  await writeFile(catalogHostPath, JSON.stringify(catalog), { mode: 0o600 });
  signal.throwIfAborted();
  checkCurrent();
  const client = new CodexAppServerProbe(bin, work, childEnv, signal, true, undefined, await launchArgs(catalogHostPath));
  try {
    await client.initialize(ANALYZER_TIMEOUT_MS);
    const { requirements } = await client.request('configRequirements/read', {});
    if (requirements != null) throw new Error('isolated_cli_no_tool_mode_unverified');
    const { config, layers } = await client.request('config/read', { cwd: cliWork, includeLayers: launch.botCodexHome });
    if (launch.botCodexHome) {
      const userLayer = Array.isArray(layers) && layers.find(layer => layer.name?.type === 'user');
      if (!userLayer || typeof userLayer.name.file !== 'string'
        || canonicalReviewPath(userLayer.name.file) !== join(source, 'config.toml')) {
        throw new Error('isolated_cli_unsupported');
      }
    }
    // Native config overrides merge by key, so an empty table would leave
    // configured MCP servers active. Disable each configured server.
    const mcp_servers = Object.fromEntries(Object.keys(config?.mcp_servers ?? {}).map(name => [name, { enabled: false }]));
    const started = await client.request('thread/start', {
      cwd: cliWork, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only',
      runtimeWorkspaceRoots: [], selectedCapabilityRoots: [], environments: [],
      dynamicTools: null, baseInstructions: system, developerInstructions: '',
      ...(launch.model ? { model: launch.model } : {}),
      config: { ...codexReviewConfig, mcp_servers, model_catalog_json: catalogPath },
    });
    if (typeof started?.thread?.id !== 'string' || started.thread.ephemeral !== true
      || (launch.model !== undefined && started.model !== launch.model)
      || !Array.isArray(started.instructionSources) || started.instructionSources.length !== 0
      || !Array.isArray(started.runtimeWorkspaceRoots) || started.runtimeWorkspaceRoots.length !== 0) {
      throw new Error('isolated_cli_no_tool_mode_unverified');
    }
    signal.throwIfAborted();
    checkCurrent();
    return await client.generateStructuredTurn(started.thread.id,
      [{ type: 'text', text: input, text_elements: [] }], undefined, undefined, true, 220_000);
  } finally { client.forceClose(); }
}

interface ReviewProfile {
  files: Map<string, string | Buffer>;
  env?: NodeJS.ProcessEnv;
}

interface SandboxedDriver {
  command: string;
  profile: ReviewCliDriver['profile'];
  filterEnv?: ReviewCliDriver['filterEnv'];
  validateEnv?: ReviewCliDriver['validateEnv'];
  readProfile(launch: ReviewLaunch, read: ProfileReader): ReviewProfile;
}

interface PrintDriver extends SandboxedDriver {
  args(system: string, model?: string): string[];
  requiredFlags: readonly string[];
  answer(stdout: string): string;
  promptFile?: string;
}

type ProfileReader = (file: string, limit?: number) => Buffer | undefined;

function readPinnedProfileFile(root: string, file: string, limit = 1024 * 1024): Buffer | undefined {
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let directory = openSync('/', flags);
  try {
    const segments = join(root, file).slice(1).split('/');
    const leaf = segments.pop()!;
    for (const segment of segments) {
      const next = openSync(join('/proc/self/fd', String(directory), segment), flags);
      closeSync(directory);
      directory = next;
    }
    return readRegular(join('/proc/self/fd', String(directory), leaf), limit, true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  } finally { closeSync(directory); }
}

function reviewProfileRoot(launch: ReviewLaunch, dataDir: string): string {
  const source = canonicalReviewPath(launch.source);
  const userHome = canonicalReviewPath(homedir());
  const own = canonicalReviewPath(botHomeForSessionDataDir(dataDir, launch.appId));
  const stateRoots = [dirname(dataDir), join(userHome, '.botmux'), join(launch.home, '.botmux')].map(canonicalReviewPath);
  const allowedBotRoot = join(canonicalReviewPath(dirname(dataDir)), 'bots', launch.appId);
  const protectedRoots = ['/usr', '/bin', '/lib', '/lib64', '/etc', '/dev', '/proc', '/sys', '/run', '/work',
    ...baselineDeniedHostPaths('linux', userHome), ...baselineDeniedHostPaths('linux', canonicalReviewPath(launch.home))];
  const includes = (path: string, roots: string[]) => roots.some(root => withinReviewPath(path, root));
  if (own !== allowedBotRoot || ['/', '/tmp', '/var/tmp'].includes(source)
    || includes(source, protectedRoots.map(canonicalReviewPath))
    || (includes(source, stateRoots) && (!withinReviewPath(source, own) || source === own))
    || (includes(resolve(launch.source), stateRoots) && !withinReviewPath(source, own))) {
    throw new Error('isolated_cli_unsupported');
  }
  try {
    if (!lstatSync(launch.source).isDirectory()) throw new Error('isolated_cli_profile_unreadable');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return source;
}

function readSandboxedProfile(driver: SandboxedDriver, launch: ReviewLaunch, source: string): ReviewProfile {
  try {
    return driver.readProfile(launch, (file, limit) => readPinnedProfileFile(source, file, limit));
  } catch (error) {
    if (error instanceof Error && (isCurrentBotCliFailure(error.message) || error.message === 'isolated_cli_login_required')) throw error;
    throw new Error('isolated_cli_profile_unreadable');
  }
}

function objectJson(raw: string | Buffer): Record<string, unknown> {
  const value: unknown = JSON.parse(raw.toString());
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_model_response');
  return value as Record<string, unknown>;
}

function reviewEvents(stdout: string): Record<string, unknown>[] {
  const events = stdout.trim().split('\n').map(objectJson);
  // Inspect protocol objects, not strings inside model text or review edits.
  const pending: unknown[] = [...events];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object') continue;
    const event = value as Record<string, unknown>;
    if ([event.type, event.kind, event.stop_reason, event.finish_reason, event.stopReason].some(tag =>
      typeof tag === 'string' && /^(?:server_)?tool(?:[._-]|call|$)/i.test(tag))
      || (typeof event.tool_calls === 'number' && event.tool_calls > 0)
      || (Array.isArray(event.tool_calls) && event.tool_calls.length > 0)
      || event.function_call || event.role === 'tool'
      || (event.subtype === 'init' && [event.tools, event.mcp_servers].some(value => Array.isArray(value) && value.length > 0))) {
      throw new Error('analyzer_tool_call');
    }
    for (const nested of Object.values(event)) pending.push(nested);
  }
  return events;
}

function printResult(stdout: string): string {
  const result = reviewEvents(stdout).at(-1);
  if (result?.is_error || result?.type !== 'result' || result.subtype !== 'success' || typeof result.result !== 'string') {
    throw new Error('invalid_model_response');
  }
  return result.result;
}

function atomcodeResult(stdout: string): string {
  const events = reviewEvents(stdout);
  const done = events.at(-1);
  const text = events.filter(event => event.type === 'message.delta').map(event => event.text);
  if (events[0]?.type !== 'run.started' || events[0].schema_version !== 1
    || done?.type !== 'turn.completed' || done.stop_reason !== 'Stopped' || done.exit_code !== 0 || done.tool_calls !== 0
    || !text.length || !text.every(part => typeof part === 'string')) throw new Error('invalid_model_response');
  return text.join('');
}

function hasHelpFlag(help: string, flag: string): boolean {
  // Match an option declaration or a standalone flag in terse help. Longer
  // flags (--tools-config) and flags mentioned only in prose are insufficient.
  return help.split('\n').some(line => {
    const declaration = line.trimStart().split(/\s{2,}/, 1)[0];
    return declaration.split(/[\s,=]+/).includes(flag) && declaration.startsWith('-');
  });
}

function inspectSandboxedLaunch(driver: SandboxedDriver, launch: ReviewLaunch, dataDir: string) {
  const sandbox = systemBwrapPath();
  const executable = locateExecutable(launch.command, { PATH: launch.searchPath });
  if (!sandbox || !executable || !isAbsolute(executable)) throw new Error('isolated_cli_unavailable');
  const source = reviewProfileRoot(launch, dataDir);
  const stat = statSync(executable);
  const executableIdentity = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs];
  return { sandbox, executable, executableIdentity, source, profile: readSandboxedProfile(driver, launch, source) };
}

function prepareReviewSandbox(command: string, profileSpec: ReviewCliDriver['profile'], launch: ReviewLaunch,
  dataDir: string, scratch: string, work: string, executable: string, source: string, profile: ReviewProfile) {
  const home = resolve(launch.home);
  const profilePath = source === canonicalReviewPath(home) ? join(home, profileSpec.dir) : resolve(launch.source);
  const extraExecutables = [...new Set([command, 'node', 'bun'])]
    .map(command => locateExecutable(command, { PATH: launch.searchPath }))
    .filter((path): path is string => !!path && isAbsolute(path));
  const argsFor = async (name: string, files: ReviewProfile['files'], argv: string[], mountWork = work, stdinFile?: string) => {
    const profileCopy = join(scratch, name);
    await mkdir(profileCopy, { mode: 0o700 });
    for (const [file, contents] of files) {
      const dest = join(profileCopy, file);
      if (dirname(dest) !== profileCopy) await mkdir(dirname(dest), { mode: 0o700, recursive: true });
      await writeFile(dest, contents, { mode: 0o600, flag: 'wx' });
    }
    return [...await reviewSandboxArgs({
      cliId: launch.cliId, executable, home, botmuxRoot: canonicalReviewPath(dirname(dataDir)), scratch,
      profile: profilePath, profileCopy, work: mountWork, paths: launch.paths,
      isolated: { profileSource: source, hostHome: canonicalReviewPath(homedir()), executables: extraExecutables,
        stdinFile },
    }), executable, ...argv];
  };
  const childEnv = { PATH: launch.searchPath || '/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8',
    XDG_CONFIG_HOME: '/tmp/config', XDG_CACHE_HOME: '/tmp/cache', XDG_DATA_HOME: '/tmp/data',
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_UPDATES: '1',
    ...launch.env, ...profile.env, [profileSpec.env]: profilePath };
  applySessionOwnerEnv(childEnv, undefined);
  return { argsFor, childEnv };
}

function printDriver(driver: PrintDriver): ReviewCliDriver {
  return {
    ...driver,
    inspect(launch, dataDir) { inspectSandboxedLaunch(driver, launch, dataDir); },
    analyzer(launch, dataDir, checkCurrent) {
      return withAnalyzerTimeout({
        async analyze(system, input, signal) {
          checkCurrent();
          if (!isAbsolute(dataDir)) throw new Error('invalid_data_directory');
          const { sandbox, executable, executableIdentity, source, profile } = inspectSandboxedLaunch(driver, launch, dataDir);
          const scratch = await mkdtemp(join(tmpdir(), 'oncall-analyzer-'));
          try {
            const work = join(scratch, 'work');
            const probeWork = join(scratch, 'probe-work');
            await mkdir(work, { mode: 0o700 });
            await mkdir(probeWork, { mode: 0o700 });
            const { argsFor, childEnv } = prepareReviewSandbox(driver.command, driver.profile, launch, dataDir,
              scratch, work, executable, source, profile);
            const argv = driver.args(system, launch.model);
            const help = await runNative(sandbox, await argsFor('probe', profile.files, ['--help'], probeWork), '', signal,
              undefined, { cwd: work, env: childEnv, maxOutputBytes: 300_000 });
            const requiredFlags = launch.model ? [...driver.requiredFlags, '--model'] : driver.requiredFlags;
            if (requiredFlags.some(flag => !hasHelpFlag(help, flag))) {
              throw new Error('isolated_cli_no_tool_mode_unverified');
            }
            signal.throwIfAborted();
            checkCurrent();
            const current = inspectSandboxedLaunch(driver, launch, dataDir);
            if (current.executable !== executable || current.source !== source
              || !isDeepStrictEqual(executableIdentity, current.executableIdentity) || !isDeepStrictEqual(profile, current.profile)) {
              throw new Error('authority_changed');
            }
            const runArgs = await argsFor('profile', profile.files, argv, work, driver.promptFile);
            signal.throwIfAborted();
            checkCurrent();
            // AtomCode opens a file path, while Node's child stdio can be a
            // socket that cannot be reopened via /dev/stdin. Let bwrap copy
            // fd 3 into its private tmpfs so evidence stays off host disk.
            const file = driver.promptFile ? { inputFile: system + '\n\n' + input } : undefined;
            return await runNative(sandbox, runArgs, file ? '' : input, signal, file, {
              cwd: work, env: childEnv, maxOutputBytes: 300_000, answer: driver.answer,
            });
          } finally { await rm(scratch, { recursive: true, force: true }); }
        },
      });
    },
  };
}

const claudeConnectionEnv = /^(?:ANTHROPIC_(?:BASE_URL|AUTH_TOKEN|API_KEY|MODEL|SMALL_FAST_MODEL(?:_AWS_REGION)?|DEFAULT_(?:OPUS|SONNET|HAIKU)_MODEL)|CLAUDE_CODE_(?:OAUTH_TOKEN|SUBAGENT_MODEL))$/;
function claudeLoginOverride(env: Record<string, unknown> | undefined): boolean {
  return claudeAuthOverrideKeys(env).some(key => !claudeConnectionEnv.test(key));
}

const claude = printDriver({
  command: 'claude',
  profile: { env: 'CLAUDE_CONFIG_DIR', dir: '.claude' },
  filterEnv: key => claudeConnectionEnv.test(key),
  validateEnv: env => claudeLoginOverride(env) ? 'isolated_cli_custom_login'
    : Object.keys(env).some(key => !!env[key] && unsupportedLaunchEnv.test(key)) ? 'isolated_cli_environment' : undefined,
  readProfile(launch, read) {
    const project = launch.workingDir && join(launch.workingDir, '.claude');
    for (const path of [...(project ? [join(project, 'settings.json'), join(project, 'settings.local.json')] : []),
      ...CLAUDE_MANAGED_SETTINGS_PATHS]) {
      const raw = optionalLoginSettings(path);
      if (raw === undefined) continue;
      const settings = objectJson(raw);
      const env = settings.env as Record<string, unknown> | undefined;
      if (settings.apiKeyHelper || env?.ANTHROPIC_BASE_URL || claudeAuthOverrideKeys(env).length) {
        throw new Error('isolated_cli_custom_login');
      }
    }
    const raw = read('settings.json');
    const settings = raw ? objectJson(raw) : {};
    const env = settings.env as Record<string, unknown> | undefined;
    if (settings.apiKeyHelper || claudeLoginOverride(env)) throw new Error('isolated_cli_custom_login');
    if (env && Object.keys(env).some(key => !!env[key] && unsupportedLaunchEnv.test(key))) {
      throw new Error('isolated_cli_environment');
    }
    const connection = Object.fromEntries(Object.entries(env ?? {}).filter(([key, value]) =>
      typeof value === 'string' && (claudeConnectionEnv.test(key) || proxyEnv.test(key))));
    const files = new Map<string, string | Buffer>();
    files.set('settings.json', JSON.stringify({ model: typeof settings.model === 'string' ? settings.model : undefined,
      env: connection, disableAllHooks: true, disableClaudeAiConnectors: true, autoMemoryEnabled: false }));
    // This is the only auxiliary file granted to a wrapper. Both the
    // profile directories and the file are opened without following links.
    const key = launch.commandOverride ? read('api-key', 128 * 1024) : undefined;
    if (key) files.set('api-key', key);
    const login = { ...launch.env, ...connection };
    if (!login.ANTHROPIC_API_KEY && !login.ANTHROPIC_AUTH_TOKEN && !login.CLAUDE_CODE_OAUTH_TOKEN && !key) {
      const rawAuth = read('.credentials.json', 128 * 1024);
      const oauth = (rawAuth && objectJson(rawAuth).claudeAiOauth) as { expiresAt?: number; accessToken?: string } | undefined;
      if (oauth && typeof oauth.expiresAt === 'number' && oauth.expiresAt > Date.now() + 150_000
        && typeof oauth.accessToken === 'string' && /^sk-ant-oat[0-9]+-[A-Za-z0-9_-]+$/.test(oauth.accessToken)) {
        return { files, env: { CLAUDE_CODE_OAUTH_TOKEN: oauth.accessToken } };
      }
      // The wrapper may obtain its auth via its own configured environment.
      if (!launch.commandOverride) throw new Error('isolated_cli_login_required');
    }
    return { files };
  },
  args: (system, model) => ['--print', ...(model ? [`--model=${model}`] : []), '--tools', '',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--setting-sources', 'user',
    '--settings', '{"disableAllHooks":true,"disableClaudeAiConnectors":true}', '--system-prompt', system,
    '--no-session-persistence', '--permission-mode', 'dontAsk', '--disable-slash-commands',
    '--output-format', 'stream-json', '--verbose'],
  requiredFlags: ['--print', '--tools', '--strict-mcp-config', '--mcp-config', '--setting-sources', '--settings',
    '--system-prompt', '--no-session-persistence', '--permission-mode', '--disable-slash-commands',
    '--output-format', '--verbose'],
  answer: printResult,
});

const qoder = printDriver({
  command: 'qodercli',
  profile: { env: 'QODER_CONFIG_DIR', dir: '.qoder' },
  filterEnv: key => QODER_PAT_ENV_KEYS.some(candidate => candidate === key),
  readProfile(_launch, read) {
    const raw = read('settings.json');
    const files = new Map<string, string | Buffer>();
    files.set('settings.json', JSON.stringify({ ...buildSeededQoderSettings(raw ? objectJson(raw) : {}),
      general: { enableAutoUpdate: false } }));
    for (const name of ['.auth/user', '.auth/machine_id']) {
      const content = read(name, 128 * 1024);
      if (content) files.set(name, content);
    }
    return { files };
  },
  args: (system, model) => ['--permission-mode', 'dont_ask', '--tools', '', '--no-session-persistence',
    '--strict-mcp-config', '--output-format', 'stream-json', '--system-prompt', system,
    ...(model ? [`--model=${model}`] : []), '--print', '--'],
  requiredFlags: ['--permission-mode', '--tools', '--no-session-persistence', '--strict-mcp-config',
    '--output-format', '--system-prompt', '--print'],
  answer: printResult,
});

const atomcodePromptFile = '/tmp/oncall-review-input';
const atomcode = printDriver({
  command: 'atomcode',
  profile: { env: 'ATOMCODE_HOME', dir: '.atomcode' },
  filterEnv: key => /^(?:ATOMCODE_API_KEY|OPENAI_(?:API_KEY|BASE_URL)|ANTHROPIC_(?:API_KEY|BASE_URL))$/.test(key),
  readProfile(_launch, read) {
    const raw = read('config.toml');
    const config = raw ? parseToml(raw.toString()) : {};
    const files = new Map<string, string | Buffer>();
    // Keep provider selection only. Agent, plugin and hook configuration
    // can run startup commands independently of the model's tool catalog.
    const { provider_accounts, accounts, providers, models, default_provider, default_model, network } = config;
    files.set('config.toml', stringifyToml(Object.fromEntries(Object.entries({
      provider_accounts, accounts, providers, models, default_provider, default_model, network,
    }).filter(([, value]) => value !== undefined))));
    for (const name of ['auth.toml', 'device_id', 'codingplan_sync.json']) {
      const content = read(name, 128 * 1024);
      if (content) files.set(name, name === 'auth.toml' ? stripAtomcodeRefreshToken(content.toString()) : content);
    }
    return { files };
  },
  args: (_system, model) => ['--ephemeral', '--no-tools', '--no-telemetry', '--dev', '--output-format', 'jsonl',
    ...(model ? [`--model=${model}`] : []), '--prompt-file', atomcodePromptFile],
  requiredFlags: ['--ephemeral', '--no-tools', '--no-telemetry', '--dev', '--output-format', '--prompt-file'],
  promptFile: atomcodePromptFile,
  answer: atomcodeResult,
});

const piFlags = ['--print', '--mode', 'json', '--no-tools', '--no-extensions', '--no-skills',
  '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-session', '--offline'];
const pi = printDriver({
  command: 'pi',
  profile: { env: 'PI_CODING_AGENT_DIR', dir: '.pi/agent' },
  filterEnv: key => /^(?:OPENAI|ANTHROPIC|GEMINI|GOOGLE|GROQ|MISTRAL|OPENROUTER|DEEPSEEK|XAI)_API_KEY$/.test(key),
  readProfile(_launch, read) {
    const files = new Map<string, string | Buffer>();
    const auth = read('auth.json', 128 * 1024);
    if (auth) {
      try { assertPiCredential(auth.toString()); }
      catch { throw new Error('isolated_cli_custom_login'); }
      files.set('auth.json', auth);
    }
    const raw = read('settings.json');
    if (raw) {
      const { defaultProvider, defaultModel } = objectJson(raw);
      files.set('settings.json', JSON.stringify({ defaultProvider, defaultModel }));
    }
    // models.json may contain executable !command credential resolvers.
    // Reject that profile until its custom model definitions can be replayed safely.
    if (read('models.json')) throw new Error('isolated_cli_custom_login');
    return { files, env: { PI_TELEMETRY: '0' } };
  },
  args: (system, model) => [...piFlags, '--system-prompt', system, ...(model ? [`--model=${model}`] : [])],
  requiredFlags: [...piFlags.filter(flag => flag.startsWith('--')), '--system-prompt'],
  answer(stdout) {
    const events = reviewEvents(stdout);
    const messages = events.filter(event => event.type === 'message_end')
      .map(event => event.message as Record<string, unknown> | undefined).filter(message => message?.role === 'assistant');
    const message = messages[0];
    if (events.at(-1)?.type !== 'agent_end' || messages.length !== 1 || message?.stopReason !== 'stop'
      || !Array.isArray(message.content)) throw new Error('invalid_model_response');
    return message.content.filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('');
  },
});

const traeProfile: SandboxedDriver = {
  command: 'traex',
  profile: { env: 'TRAE_HOME', dir: '.trae' },
  filterEnv: key => /^(?:TRAE_(?:API_KEY|BASE_URL|AUTH_TOKEN)|OPENAI_(?:API_KEY|BASE_URL))$/.test(key),
  readProfile(_launch, read) {
    const files = new Map<string, string | Buffer>();
    const raw = read('traecli.toml');
    const config = raw ? parseToml(raw.toString()) : {};
    const { model, model_provider, model_reasoning_effort } = config;
    const providers = Object.fromEntries(Object.entries(config.model_providers ?? {}).map(([name, value]) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('isolated_cli_profile_unreadable');
      const { auth, ...provider } = value as Record<string, unknown>;
      if (auth !== undefined) throw new Error('isolated_cli_custom_login'); // startup auth commands
      return [name, provider];
    }));
    files.set('traecli.toml', stringifyToml(Object.fromEntries(Object.entries({
      model, model_provider, model_reasoning_effort, model_providers: providers,
    }).filter(([, value]) => value !== undefined))));
    for (const name of ['cli/auth.json', 'installation_id']) {
      const content = read(name, 128 * 1024);
      if (content) files.set(name, content);
    }
    return { files };
  },
};

const traex: ReviewCliDriver = {
  ...traeProfile,
  inspect(launch, dataDir) { inspectSandboxedLaunch(traeProfile, launch, dataDir); },
  analyzer(launch, dataDir, checkCurrent) {
    return withAnalyzerTimeout({
      async analyze(system, input, signal) {
        checkCurrent();
        if (!isAbsolute(dataDir)) throw new Error('invalid_data_directory');
        const { sandbox, executable, source, profile } = inspectSandboxedLaunch(traeProfile, launch, dataDir);
        const scratch = await mkdtemp(join(tmpdir(), 'oncall-analyzer-'));
        try {
          const work = join(scratch, 'work');
          await mkdir(work, { mode: 0o700 });
          const { argsFor, childEnv } = prepareReviewSandbox(traeProfile.command, traeProfile.profile, launch, dataDir,
            scratch, work, executable, source, profile);
          // Codex-family forks can silently ignore unknown RPC fields. Require
          // the native protocol schema to advertise the no-environment and
          // no-capability-root controls before starting a thread.
          try {
            await runNative(sandbox, await argsFor('protocol', new Map(),
              ['app-server', 'generate-json-schema', '--out', '/work/protocol']), '', signal,
            undefined, { cwd: work, env: childEnv });
            for (const [request, fields] of [
              ['ThreadStartParams', ['ephemeral', 'environments', 'runtimeWorkspaceRoots', 'selectedCapabilityRoots']],
              ['TurnStartParams', ['environments', 'runtimeWorkspaceRoots']],
            ] as const) {
              const schema = objectJson(readPinnedProfileFile(work, `protocol/v2/${request}.json`) ?? '');
              if (!schema.properties || fields.some(field => !Object.hasOwn(schema.properties as object, field))) {
                throw new Error('isolated_cli_no_tool_mode_unverified');
              }
            }
          } catch {
            signal.throwIfAborted();
            throw new Error('isolated_cli_no_tool_mode_unverified');
          }
          checkCurrent();
          return await appServerReview({
            launch, source, bin: sandbox, work, cliWork: '/work', childEnv,
            launchArgs: catalog => argsFor(catalog ? 'app-server' : 'model-catalog', profile.files, codexReviewOverrides),
            catalogHostPath: join(work, 'models.json'), catalogPath: '/work/models.json', system, input, signal, checkCurrent,
          });
        } finally { await rm(scratch, { recursive: true, force: true }); }
      },
    });
  },
};

const drivers = new Map<string, ReviewCliDriver>([
  ['codex', {
    command: 'codex',
    profile: { env: 'CODEX_HOME', dir: '.codex' },
    preserveCodexLaunch: true,
    validateEnv: env => env.CLI_EXTRA_ARGS?.trim() ? 'isolated_cli_environment' : undefined,
    inspect(launch, dataDir) {
      const { sandbox } = currentCodexExecutable(launch);
      currentCodexProfile(launch, dataDir, canonicalReviewPath(launch.source), !!sandbox);
    },
    analyzer: currentCodexAnalyzer,
  }],
  ['claude-code', claude],
  ['traex', traex],
  ['qodercli', qoder],
  ['atomcode', atomcode],
  ['pi', pi],
]);

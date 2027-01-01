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
import {
  ANTIGRAVITY_CONFIG_DIRNAME, ANTIGRAVITY_LEGACY_OAUTH_TOKEN_BASENAME,
  ANTIGRAVITY_UNIFIED_OAUTH_TOKEN_BASENAME, ANTIGRAVITY_UNIFIED_SESSION_BASENAME,
} from '../antigravity-credentials.js';
import { stripAtomcodeRefreshToken } from '../atomcode-isolated-home.js';
import { CLAUDE_MANAGED_SETTINGS_PATHS, claudeAuthOverrideKeys } from '../cli-credential-source.js';
import { CodexAppServerProbe } from '../codex-app-threads.js';
import { botHomeForSessionDataDir } from '../codex-isolated-config.js';
import { assertPiCredential } from '../constrained-invocation/pi-runtime.js';
import { CONSTRAINED_CODEX_CONFIG } from '../constrained-invocation/codex-profile.js';
import { buildSeededQoderSettings, QODER_PAT_ENV_KEYS } from '../qoder-isolated-home.js';
import { buildOneShotEnv, hostRequiresCredentialIsolation, oneShotProfileEnv } from '../session-group-title.js';
import { isCurrentBotCliFailure, type CurrentBotCliFailure } from './cli-diagnostics.js';
import { canonicalReviewPath, createReviewSandboxLauncher, withinReviewPath, type ReviewSandboxLaunch } from './review-sandbox.js';
import {
  antigravityKeychainLookup, claudeKeychainLookup, DARWIN_SSL_CERT_FILE, decodeAntigravityKeychainCredential, inspectDarwinBinary,
  readDarwinProfile, runDarwinAntigravity, runDarwinClaude, sandboxArgs, type AntigravityInspection,
} from './darwin-review.js';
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
  user?: string;
  source: string;
  botCodexHome: boolean;
  sandbox: boolean;
  paths?: BotConfig['sandboxPaths'];
  loginOnly?: boolean;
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

const localNativeBackends = new Set(['tmux', 'herdr', 'zellij', 'zmx', 'hc']);
const unsupportedLaunchEnv = /^(?:node_extra_ca_certs|node_options|ssl_cert_file|ssl_cert_dir|curl_ca_bundle|requests_ca_bundle|cli_extra_args)$/i;
const proxyEnv = /^(?:https?_proxy|no_proxy|all_proxy)$/i;

function currentBotCliLaunch(bot: BotConfig, dataDir: string, driver: ReviewCliDriver): ReviewLaunch | ConfigFailure {
  if (analyzerHasNetworkPolicy(bot)) return 'analyzer_network_policy_unsupported';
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
      user: process.platform === 'darwin' && ['claude-code', 'antigravity'].includes(bot.cliId) ? env.USER : undefined,
      botCodexHome, sandbox: !driver.preserveCodexLaunch || mode !== 'off',
      paths,
      workingDir: workingDir ? resolve(expandHomePath(workingDir)) : undefined,
      model: bot.model?.trim(), env: childEnv,
    };
  } catch { return 'isolated_cli_launch_config'; }
}

function checkedLaunch(bot: BotConfig, dataDir: string) {
  if (analyzerHasNetworkPolicy(bot)) return 'analyzer_network_policy_unsupported';
  if (!['linux', 'darwin'].includes(process.platform)) return 'isolated_cli_platform';
  if (process.platform === 'darwin' && !['claude-code', 'codex', 'antigravity'].includes(bot.cliId)) return 'isolated_cli_adapter';
  const driver = drivers.get(bot.cliId);
  if (!driver) return 'isolated_cli_adapter';
  const launch = currentBotCliLaunch(bot, dataDir, driver);
  return typeof launch === 'string' ? launch : { driver, launch };
}

/** Static inspection for Dashboard status. Capability probes run only inside the sandbox. */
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

export function currentBotCliAnalyzer(bot: BotConfig, dataDir: string, currentBot: () => BotConfig, loginOnly = false): AnalyzerProvider {
  const checked = checkedLaunch(bot, dataDir);
  if (typeof checked === 'string') throw new Error(checked);
  const { launch, driver } = checked;
  return driver.analyzer(loginOnly ? { ...launch, loginOnly } : launch, dataDir, () => {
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
// TRAE parses each agents entry as a named AgentRoleToml record, so Codex's
// agents.enabled=false cannot be replayed. Keep the feature/tool restrictions.
const { agents: _codexAgents, ...traexReviewConfig } = codexReviewConfig;
const codexReviewOverrides = [
  '-c', 'features.hooks=false',
  '-c', 'features.plugins=false',
  '-c', 'features.remote_plugin=false',
  '-c', 'orchestrator.mcp.enabled=false',
  '-c', 'notify=[]',
  '-c', 'developer_instructions=""',
];

function inspectMacCodex(launch: ReviewLaunch, dataDir: string) {
  if (!isAbsolute(dataDir)) throw new Error('invalid_data_directory');
  if (launch.paths?.deny?.length) throw new Error('isolated_cli_sandbox');
  const native = inspectDarwinBinary(launch.command, launch.searchPath, true);
  const source = reviewProfileRoot(launch, dataDir);
  const settings = parseToml(readDarwinProfile(source, 'config.toml')?.toString() ?? '');
  if (settings.profile || settings.openai_base_url || settings.chatgpt_base_url || launch.env.OPENAI_BASE_URL
    || settings.model_catalog_json || typeof settings.model_providers === 'object' && Object.hasOwn(settings.model_providers, 'openai'))
    throw new Error('isolated_cli_model_provider');
  const model = launch.model || (typeof settings.model === 'string' ? settings.model : undefined);
  if (settings.model_reasoning_effort !== undefined && typeof settings.model_reasoning_effort !== 'string')
    throw new Error('isolated_cli_profile_unreadable');
  const proxy = Object.fromEntries(Object.entries(launch.env).filter(([key]) => proxyEnv.test(key)));
  const base = { native, model, proxy: { ...proxy, ...native.proxy },
    config: { model_reasoning_effort: settings.model_reasoning_effort } };
  const id = settings.model_provider;
  if (id && id !== 'openai') {
    // No auth commands, ambient secrets, alternate login or inherited hooks.
    const providers = settings.model_providers;
    const provider = typeof id === 'string' && providers && typeof providers === 'object' && Object.hasOwn(providers, id)
      ? (providers as Record<string, Record<string, unknown>>)[id] : undefined;
    if (launch.loginOnly || typeof id !== 'string' || !provider || typeof provider.base_url !== 'string'
      || provider.wire_api !== 'responses' || provider.auth || provider.requires_openai_auth || provider.env_http_headers
      || provider.http_headers || provider.query_params || provider.env_key && provider.experimental_bearer_token)
      throw new Error('isolated_cli_model_provider');
    const url = new URL(provider.base_url);
    if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:'
      && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))))
      throw new Error('isolated_cli_model_provider');
    const key = typeof provider.env_key === 'string' && /^(?:OPENAI_API_KEY|[A-Z][A-Z0-9_]*_API_KEY)$/.test(provider.env_key)
      ? launch.env[provider.env_key] : provider.experimental_bearer_token;
    if (typeof key !== 'string' || !key) throw new Error('isolated_cli_login_required');
    return { ...base, auth: undefined, proxy: { ...base.proxy, REVIEW_API_KEY: key },
      config: { ...base.config, model_provider: id, model_providers: { [id]: { name: id,
        base_url: provider.base_url, wire_api: 'responses', env_key: 'REVIEW_API_KEY' } } } };
  }
  const raw = readDarwinProfile(source, 'auth.json', 128 * 1024);
  const credential = raw && JSON.parse(raw.toString());
  const tokens = credential?.tokens;
  const fileKey = credential?.OPENAI_API_KEY;
  const envKey = launch.env.OPENAI_API_KEY;
  const key = envKey || fileKey;
  const mode = credential?.auth_mode;
  if (credential?.preferred_auth_method !== undefined || (key && tokens)
    || (envKey && fileKey && envKey !== fileKey) || (key && mode && mode !== 'apikey')
    || (tokens && mode && mode !== 'chatgpt')) throw new Error('isolated_cli_login_conflict');
  let auth;
  if (typeof key === 'string' && key) {
    auth = { auth_mode: 'apikey', OPENAI_API_KEY: key };
  } else if (typeof tokens?.access_token === 'string' && tokens.access_token && typeof tokens.id_token === 'string' && tokens.id_token) {
    auth = { auth_mode: 'chatgpt', tokens: { access_token: tokens.access_token, id_token: tokens.id_token,
      account_id: tokens.account_id, refresh_token: '' } };
  } else throw new Error(launch.botCodexHome ? 'isolated_cli_isolated_login_required' : 'isolated_cli_login_required');
  return { ...base, auth };
}

async function macCodexReview(launch: ReviewLaunch, dataDir: string, checkCurrent: () => void,
  system: string, input: string, signal: AbortSignal) {
  const initial = inspectMacCodex(launch, dataDir);
  const { native, model, auth, proxy } = initial;
  const scratch = realpathSync(await mkdtemp(join(tmpdir(), 'oncall-review-')));
  try {
    const work = join(scratch, 'work');
    const source = join(scratch, 'profile');
    const catalogPath = join(scratch, 'models.json');
    await mkdir(work, { mode: 0o700 });
    await mkdir(source, { mode: 0o700 });
    if (auth) await writeFile(join(source, 'auth.json'), JSON.stringify({ ...auth, last_refresh: new Date().toISOString() }), { mode: 0o600 });
    const config = { ...parseToml(CONSTRAINED_CODEX_CONFIG), ...initial.config };
    await writeFile(join(source, 'config.toml'), stringifyToml(config), { mode: 0o600 });
    const childEnv = {
      ...proxy, HOME: scratch, CODEX_HOME: source, TMPDIR: scratch, PATH: '/no-executables',
      LANG: 'en_US.UTF-8', SSL_CERT_FILE: DARWIN_SSL_CERT_FILE,
    };
    applySessionOwnerEnv(childEnv, undefined);
    const verify = () => {
      checkCurrent();
      if (!isDeepStrictEqual(initial, inspectMacCodex(launch, dataDir))) throw new Error('authority_changed');
    };
    verify();
    return await appServerReview({ launch: { ...launch, model }, source, work, cliWork: work, childEnv,
      launchArgs: async () => ({ bin: native.sandbox, args: [...sandboxArgs(native, scratch), ...codexReviewOverrides] }),
      catalogHostPath: catalogPath, catalogPath, system, input, signal, checkCurrent: verify });
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

function currentCodexAnalyzer(launch: ReviewLaunch, dataDir: string,
  checkCurrent: () => void): AnalyzerProvider {
  return withAnalyzerTimeout({
    async analyze(system, input, signal) {
      checkCurrent();
      if (process.platform === 'darwin') return macCodexReview(launch, dataDir, checkCurrent, system, input, signal);
      const { executable, sandbox } = currentCodexExecutable(launch);
      if (!isAbsolute(dataDir)) throw new Error('invalid_data_directory');
      const scratch = realpathSync(await mkdtemp(join(tmpdir(), 'oncall-analyzer-')));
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
        const reviewSandbox = sandbox ? createReviewSandboxLauncher(sandbox) : undefined;
        const launchArgs = async (catalog?: string): Promise<ReviewSandboxLaunch> => reviewSandbox
          ? reviewSandbox.launch({
            cliId: launch.cliId, executable: realpathSync(executable), home, botmuxRoot: canonicalReviewPath(dirname(dataDir)),
            profile: source, profileCopy, scratch, work, paths: launch.paths, catalog,
          }, [realpathSync(executable), ...codexReviewOverrides])
          : { bin: executable, args: codexReviewOverrides };
        if (sandbox) {
          await mkdir(profileCopy, { mode: 0o700 });
          if (profile?.config !== undefined) await writeFile(join(profileCopy, 'config.toml'), profile.config, { mode: 0o600 });
          if (profile?.auth) await writeFile(join(profileCopy, 'auth.json'), profile.auth, { mode: 0o600 });
          if (profile?.catalog) await writeFile(join(profileCopy, profile.catalog.name), profile.catalog.bytes, { mode: 0o600 });
        }
        const catalogPath = join(scratch, 'models.json');
        return await appServerReview({
          launch, source, work, cliWork: work, childEnv, launchArgs, catalogHostPath: catalogPath,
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
  work: string;
  cliWork: string;
  childEnv: NodeJS.ProcessEnv;
  launchArgs: (catalog?: string) => Promise<ReviewSandboxLaunch>;
  catalogHostPath: string;
  catalogPath: string;
  system: string;
  input: string;
  signal: AbortSignal;
  checkCurrent: () => void;
}

async function appServerReview(options: AppServerReviewInput): Promise<string> {
  const { launch, source, work, cliWork, childEnv, launchArgs, catalogHostPath, catalogPath,
    system, input, signal, checkCurrent } = options;
  const catalogLaunch = await launchArgs();
  const catalog = JSON.parse(await runNative(catalogLaunch.bin, [...catalogLaunch.args, 'debug', 'models'], '', signal,
    undefined, { cwd: work, env: childEnv, seccompFilter: catalogLaunch.seccompFilter }));
  // Model metadata can advertise tools independently of the feature flags.
  // Keep the model IDs and transport metadata from this Bot's catalog.
  for (const model of catalog.models) {
    delete model.apply_patch_tool_type;
    model.experimental_supported_tools = [];
    model.tool_mode = 'direct';
  }
  await writeFile(catalogHostPath, JSON.stringify(catalog), { mode: 0o600, flag: 'wx' });
  signal.throwIfAborted();
  checkCurrent();
  const appServerLaunch = await launchArgs(catalogHostPath);
  const client = new CodexAppServerProbe(appServerLaunch.bin, work, childEnv, signal, true, undefined,
    appServerLaunch.args, appServerLaunch.seccompFilter);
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
      config: { ...(launch.cliId === 'traex' ? traexReviewConfig : codexReviewConfig),
        mcp_servers, model_catalog_json: catalogPath },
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
  // Only the host may execute this. Never include it in files or childEnv.
  apiKeyHelper?: string;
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
  stdin?: (system: string, input: string) => string;
  helpOnStderr?: boolean;
  inspectDarwin?: (launch: ReviewLaunch, dataDir: string, probe?: boolean) => void;
  runDarwin?: (launch: ReviewLaunch, dataDir: string, checkCurrent: () => void,
    system: string, input: string, signal: AbortSignal) => Promise<string>;
}

type ProfileReader = (file: string, limit?: number) => Buffer | undefined;

function readPinnedProfileFile(root: string, file: string, limit = 1024 * 1024): Buffer | undefined {
  if (process.platform === 'darwin') return readDarwinProfile(root, file, limit);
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
    ...baselineDeniedHostPaths(process.platform === 'darwin' ? 'darwin' : 'linux', userHome),
    ...baselineDeniedHostPaths(process.platform === 'darwin' ? 'darwin' : 'linux', canonicalReviewPath(launch.home))];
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

export interface SandboxedLaunchSnapshot {
  executable: string;
  executableIdentity: readonly number[];
  source: string;
  profile: ReviewProfile;
}

export function assertSandboxedLaunchUnchanged(
  initial: SandboxedLaunchSnapshot,
  current: SandboxedLaunchSnapshot,
): void {
  if (current.executable !== initial.executable
    || current.source !== initial.source
    || !isDeepStrictEqual(initial.executableIdentity, current.executableIdentity)
    || !isDeepStrictEqual(initial.profile, current.profile)) {
    throw new Error('authority_changed');
  }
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

export function prepareReviewSandbox(command: string, profileSpec: ReviewCliDriver['profile'], launch: ReviewLaunch,
  dataDir: string, scratch: string, work: string, executable: string, source: string, profile: ReviewProfile, sandbox: string) {
  const home = canonicalReviewPath(launch.home);
  const profilePath = source === home ? join(home, profileSpec.dir) : source;
  const reviewSandbox = createReviewSandboxLauncher(sandbox);
  const extraExecutables = [...new Set([command, 'node', 'bun'])]
    .map(command => locateExecutable(command, { PATH: launch.searchPath }))
    .filter((path): path is string => !!path && isAbsolute(path));
  const launchFor = async (name: string, files: ReviewProfile['files'], argv: string[], mountWork = work,
    stdinFile?: string, catalog?: string) => {
    const profileCopy = join(scratch, name);
    await mkdir(profileCopy, { mode: 0o700 });
    for (const [file, contents] of files) {
      const dest = join(profileCopy, file);
      if (dirname(dest) !== profileCopy) await mkdir(dirname(dest), { mode: 0o700, recursive: true });
      await writeFile(dest, contents, { mode: 0o600, flag: 'wx' });
    }
    return reviewSandbox.launch({
      cliId: launch.cliId, executable, home, botmuxRoot: canonicalReviewPath(dirname(dataDir)), scratch,
      profile: profilePath, profileCopy, work: mountWork, paths: launch.paths, catalog,
      isolated: { profileSource: source, hostHome: canonicalReviewPath(homedir()), executables: extraExecutables,
        stdinFile },
    }, [executable, ...argv]);
  };
  const childEnv = { PATH: launch.searchPath || '/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8',
    XDG_CONFIG_HOME: '/tmp/config', XDG_CACHE_HOME: '/tmp/cache', XDG_DATA_HOME: '/tmp/data',
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_UPDATES: '1',
    ...launch.env, ...profile.env, [profileSpec.env]: profilePath };
  applySessionOwnerEnv(childEnv, undefined);
  return { launchFor, childEnv };
}

function inspectMacReview(driver: PrintDriver, launch: ReviewLaunch, dataDir: string, probe = false) {
  if (launch.cliId !== 'claude-code' || launch.paths?.deny?.length) throw new Error('isolated_cli_sandbox');
  const native = inspectDarwinBinary(launch.command, launch.searchPath);
  const source = reviewProfileRoot(launch, dataDir);
  const { env } = readSandboxedProfile(driver, launch, source);
  const login = { ...env, ...launch.env };
  if (launch.loginOnly && (login.ANTHROPIC_BASE_URL || login.ANTHROPIC_AUTH_TOKEN || login.ANTHROPIC_API_KEY))
    throw new Error('isolated_cli_custom_login');
  if (login.CLAUDE_CODE_OAUTH_TOKEN && (login.ANTHROPIC_BASE_URL || login.ANTHROPIC_API_KEY || login.ANTHROPIC_AUTH_TOKEN))
    throw new Error('isolated_cli_login_conflict');
  if (!login.ANTHROPIC_API_KEY && !login.ANTHROPIC_AUTH_TOKEN && !login.CLAUDE_CODE_OAUTH_TOKEN) {
    if (login.ANTHROPIC_BASE_URL) throw new Error('isolated_cli_login_required');
    const keychain = claudeKeychainLookup(source, launch, probe);
    if (keychain.status === 'unavailable') throw new Error('isolated_cli_login_required');
    if (!probe || keychain.status === 'absent') {
      const raw = keychain.status === 'absent' ? readDarwinProfile(source, '.credentials.json', 128 * 1024)
        : keychain.credential;
      const oauth = raw && JSON.parse(raw.toString()).claudeAiOauth;
      if (!(oauth?.expiresAt > Date.now() + 150_000) || typeof oauth.accessToken !== 'string'
        || !/^sk-ant-oat[0-9]+-[A-Za-z0-9_-]+$/.test(oauth.accessToken)) throw new Error('isolated_cli_login_required');
      login.CLAUDE_CODE_OAUTH_TOKEN = oauth.accessToken;
    }
  }
  return { ...native, source, env: login };
}

async function resolveClaudeKey(profile: ReviewProfile, launch: ReviewLaunch, signal: AbortSignal) {
  if (!profile.apiKeyHelper) return profile.files;
  try {
    const output = await runNative('/bin/sh', ['-c', profile.apiKeyHelper], '',
      AbortSignal.any([signal, AbortSignal.timeout(10_000)]), undefined, {
        cwd: '/', env: { HOME: launch.home, PATH: '/usr/bin:/bin', CLAUDE_CONFIG_DIR: launch.source },
        maxOutputBytes: 64 * 1024, sensitive: true,
      });
    const key = output.replace(/\r?\n$/, '');
    if (!/^[!-~]+$/.test(key)) throw new Error();
    const files = new Map(profile.files);
    const settings = objectJson(files.get('settings.json')!);
    files.set('settings.json', JSON.stringify({ ...settings,
      env: { ...settings.env as Record<string, unknown>, ANTHROPIC_API_KEY: key } }));
    return files;
  } catch {
    signal.throwIfAborted();
    throw new Error('isolated_cli_login_required');
  }
}

function printDriver(driver: PrintDriver): ReviewCliDriver {
  return {
    ...driver,
    inspect(launch, dataDir) {
      if (process.platform === 'darwin') {
        if (driver.inspectDarwin) driver.inspectDarwin(launch, dataDir, true);
        else inspectMacReview(driver, launch, dataDir, true);
      } else inspectSandboxedLaunch(driver, launch, dataDir);
    },
    analyzer(launch, dataDir, checkCurrent) {
      return withAnalyzerTimeout({
        async analyze(system, input, signal) {
          checkCurrent();
          if (!isAbsolute(dataDir)) throw new Error('invalid_data_directory');
          if (process.platform === 'darwin') {
            if (driver.runDarwin) return driver.runDarwin(launch, dataDir, checkCurrent, system, input, signal);
            return runDarwinClaude(() => {
              checkCurrent();
              return inspectMacReview(driver, launch, dataDir);
            }, driver.args(system, launch.model), input, signal, (help, bare) => {
              if ([...(bare ? ['--bare'] : []), '--model', ...driver.requiredFlags].some(flag => !hasHelpFlag(help, flag))) {
                throw new Error('isolated_cli_no_tool_mode_unverified');
              }
            }, driver.answer);
          }
          const initial = inspectSandboxedLaunch(driver, launch, dataDir);
          const { sandbox, executable, source, profile } = initial;
          const scratch = realpathSync(await mkdtemp(join(tmpdir(), 'oncall-analyzer-')));
          try {
            const work = join(scratch, 'work');
            const probeWork = join(scratch, 'probe-work');
            await mkdir(work, { mode: 0o700 });
            await mkdir(probeWork, { mode: 0o700 });
            const { launchFor, childEnv } = prepareReviewSandbox(driver.command, driver.profile, launch, dataDir,
              scratch, work, executable, source, profile, sandbox);
            const argv = driver.args(system, launch.model);
            const helpLaunch = await launchFor('probe', profile.files, ['--help'], probeWork);
            const help = await runNative(helpLaunch.bin, helpLaunch.args, '', signal,
              undefined, { cwd: work, env: childEnv, maxOutputBytes: 300_000, seccompFilter: helpLaunch.seccompFilter, helpOnStderr: driver.helpOnStderr });
            const requiredFlags = launch.model ? [...driver.requiredFlags, '--model'] : driver.requiredFlags;
            if (requiredFlags.some(flag => !hasHelpFlag(help, flag))) {
              throw new Error('isolated_cli_no_tool_mode_unverified');
            }
            signal.throwIfAborted();
            checkCurrent();
            const verifyProfile = () => {
              assertSandboxedLaunchUnchanged(initial, inspectSandboxedLaunch(driver, launch, dataDir));
            };
            verifyProfile();
            const files = await resolveClaudeKey(profile, launch, signal);
            const runLaunch = await launchFor('profile', files, argv, work, driver.promptFile);
            signal.throwIfAborted();
            checkCurrent();
            if (profile.apiKeyHelper) verifyProfile();
            // AtomCode opens a file path, while Node's child stdio can be a
            // socket that cannot be reopened via /dev/stdin. Let bwrap copy
            // fd 5 (fd 3 carries the inherited seccomp filter) into its private
            // tmpfs so evidence stays off host disk.
            const file = driver.promptFile ? { inputFile: system + '\n\n' + input } : undefined;
            const stdin = file ? '' : driver.stdin?.(system, input) ?? input;
            return await runNative(runLaunch.bin, runLaunch.args, stdin, signal, file, {
              cwd: work, env: childEnv, maxOutputBytes: 300_000, answer: driver.answer,
              seccompFilter: runLaunch.seccompFilter,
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
    const helper = settings.apiKeyHelper;
    if (claudeLoginOverride(env) || (helper !== undefined &&
      (process.platform !== 'linux' || typeof helper !== 'string' || !helper.trim() || helper.includes('\0')))) {
      throw new Error('isolated_cli_custom_login');
    }
    if (env && Object.keys(env).some(key => !!env[key] && unsupportedLaunchEnv.test(key))) {
      throw new Error('isolated_cli_environment');
    }
    const connection = Object.fromEntries(Object.entries(env ?? {}).filter((entry): entry is [string, string] =>
      typeof entry[1] === 'string' && (claudeConnectionEnv.test(entry[0]) || proxyEnv.test(entry[0]))));
    if (process.platform === 'darwin') {
      // No wrapper or login helpers. Pass only the selected connection in memory.
      const env: NodeJS.ProcessEnv = { ...connection };
      if (!launch.model && !env.ANTHROPIC_MODEL && !launch.env.ANTHROPIC_MODEL && typeof settings.model === 'string') env.ANTHROPIC_MODEL = settings.model;
      return { files: new Map(), env };
    }
    const files = new Map<string, string | Buffer>();
    files.set('settings.json', JSON.stringify({ model: typeof settings.model === 'string' ? settings.model : undefined,
      env: connection, disableAllHooks: true, disableClaudeAiConnectors: true, autoMemoryEnabled: false }));
    if (typeof helper === 'string') return { files, apiKeyHelper: helper };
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
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--setting-sources', process.platform === 'darwin' ? '' : 'user',
    '--settings', '{"disableAllHooks":true,"disableClaudeAiConnectors":true}', '--system-prompt', system,
    '--no-session-persistence', '--permission-mode', 'dontAsk', '--disable-slash-commands',
    '--output-format', 'stream-json', '--verbose'],
  requiredFlags: ['--print', '--tools', '--strict-mcp-config', '--mcp-config', '--setting-sources', '--settings',
    '--system-prompt', '--no-session-persistence', '--permission-mode', '--disable-slash-commands',
    '--output-format', '--verbose'],
  answer: printResult,
});

function hasAntigravityToken(raw: Buffer): boolean {
  const token = objectJson(raw).token as Record<string, unknown> | undefined;
  return [token?.access_token, token?.refresh_token].some(value => typeof value === 'string' && value.trim());
}

function readMacAntigravityFiles(source: string): { files: Map<string, string | Buffer>; hasFileCredential: boolean } {
  const cliDir = join(source, 'antigravity-cli');
  const selector = 'antigravity-cli/' + ANTIGRAVITY_UNIFIED_SESSION_BASENAME;
  const unifiedPath = 'antigravity-cli/' + ANTIGRAVITY_UNIFIED_OAUTH_TOKEN_BASENAME;
  const legacyPath = 'antigravity-cli/' + ANTIGRAVITY_LEGACY_OAUTH_TOKEN_BASENAME;
  const files = new Map<string, string | Buffer>();
  try {
    const marker = readDarwinProfile(cliDir, ANTIGRAVITY_UNIFIED_SESSION_BASENAME);
    if (marker !== undefined) {
      const unifiedRaw = readDarwinProfile(cliDir, ANTIGRAVITY_UNIFIED_OAUTH_TOKEN_BASENAME);
      if (!unifiedRaw?.length || !hasAntigravityToken(unifiedRaw)) throw new Error('isolated_cli_login_required');
      files.set(selector, marker);
      files.set(unifiedPath, unifiedRaw);
      return { files, hasFileCredential: true };
    }
    const legacyRaw = readDarwinProfile(cliDir, ANTIGRAVITY_LEGACY_OAUTH_TOKEN_BASENAME);
    if (legacyRaw?.length) {
      if (!hasAntigravityToken(legacyRaw)) throw new Error('isolated_cli_login_required');
      files.set(legacyPath, legacyRaw);
      return { files, hasFileCredential: true };
    }
    const unifiedRaw = readDarwinProfile(cliDir, ANTIGRAVITY_UNIFIED_OAUTH_TOKEN_BASENAME);
    if (unifiedRaw?.length) {
      if (!hasAntigravityToken(unifiedRaw)) throw new Error('isolated_cli_login_required');
      files.set(selector, '1');
      files.set(unifiedPath, unifiedRaw);
      return { files, hasFileCredential: true };
    }
    return { files, hasFileCredential: false };
  } catch (error) {
    if (error instanceof Error && (isCurrentBotCliFailure(error.message) || error.message === 'isolated_cli_login_required')) {
      throw error;
    }
    throw new Error('isolated_cli_profile_unreadable');
  }
}

function inspectMacAntigravity(launch: ReviewLaunch, dataDir: string, probe = false): AntigravityInspection {
  if (launch.cliId !== 'antigravity' || launch.paths?.deny?.length) throw new Error('isolated_cli_sandbox');
  if (resolve(launch.source) !== join(launch.home, ANTIGRAVITY_CONFIG_DIRNAME)) {
    throw new Error('isolated_cli_launch_config');
  }
  const native = inspectDarwinBinary(launch.command, launch.searchPath);
  const source = reviewProfileRoot(launch, dataDir);
  const { files, hasFileCredential } = readMacAntigravityFiles(source);
  if (!hasFileCredential) {
    const keychain = antigravityKeychainLookup(launch, probe);
    if (keychain.status === 'absent') throw new Error('isolated_cli_login_required');
    if (keychain.status === 'unavailable') throw new Error('isolated_cli_profile_unreadable');
    if (!probe) {
      if (!keychain.credential) throw new Error('isolated_cli_profile_unreadable');
      const decoded = decodeAntigravityKeychainCredential(keychain.credential);
      let valid = false;
      try { valid = hasAntigravityToken(decoded); }
      catch { throw new Error('isolated_cli_profile_unreadable'); }
      if (!valid) throw new Error('isolated_cli_login_required');
      files.set('antigravity-cli/' + ANTIGRAVITY_LEGACY_OAUTH_TOKEN_BASENAME, decoded);
    }
  }
  files.set('config/mcp_config.json', '{"mcpServers":{}}');
  // Omit config/hooks.json on darwin: under Seatbelt's (deny process-exec) +
  // PATH=/no-executables, PreToolUse command hooks cannot run to deny tools.
  // The real guardrails are Seatbelt, empty mcp_config.json, and answer().
  return { ...native, source, files, env: { ...launch.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } };
}

const antigravityRequiredFlags = ['--input-format', '--no-server', '--disable-slash-commands', '--output-format',
  '--print-timeout', '--print'] as const;
// Exactly one NDJSON turn, including when evidence contains newlines or looks like another event.
const antigravityStdin = (system: string, input: string) => JSON.stringify({
  event: 'user', message: { role: 'user', content: system + '\n\n' + input },
}) + '\n';
const antigravityArgs = (_: string, model?: string) => ['--no-server', '--disable-slash-commands',
  '--output-format', 'stream-json', '--print-timeout', ANALYZER_TIMEOUT_MS / 1000 + 's',
  ...(model ? ['--model', model] : []), '--input-format', 'stream-json', '--print', ''];
function antigravityAnswer(stdout: string): string {
  let done: Record<string, unknown> | undefined;
  for (const line of stdout.trim().split('\n')) {
    const event = objectJson(line);
    if ((event.step_update as Record<string, unknown> | undefined)?.step_type === 'tool') throw new Error('analyzer_tool_call');
    done = event;
  }
  const result = done?.result as Record<string, unknown> | undefined;
  if (done?.event !== 'result' || result?.status !== 'SUCCESS' || typeof result.response !== 'string') {
    throw new Error('invalid_model_response');
  }
  return result.response;
}

const antigravity = printDriver({
  command: 'agy',
  profile: { env: 'GEMINI_CONFIG_DIR', dir: ANTIGRAVITY_CONFIG_DIRNAME },
  readProfile(launch, read) {
    if (resolve(launch.source) !== join(launch.home, ANTIGRAVITY_CONFIG_DIRNAME)) {
      throw new Error('isolated_cli_launch_config');
    }
    const files = new Map<string, string | Buffer>();
    const selector = 'antigravity-cli/' + ANTIGRAVITY_UNIFIED_SESSION_BASENAME;
    const marker = read(selector);
    const path = 'antigravity-cli/' + (marker ? ANTIGRAVITY_UNIFIED_OAUTH_TOKEN_BASENAME : ANTIGRAVITY_LEGACY_OAUTH_TOKEN_BASENAME);
    const raw = read(path);
    if (!raw?.length || !hasAntigravityToken(raw)) {
      throw new Error('isolated_cli_login_required');
    }
    if (marker) files.set(selector, marker);
    files.set(path, raw);
    files.set('config/mcp_config.json', '{"mcpServers":{}}');
    const command = `printf '%s' '{"decision":"deny","reason":"tools disabled"}'`;
    files.set('config/hooks.json', JSON.stringify({ botmux: {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command }] }],
    } }));
    return { files, env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } };
  },
  helpOnStderr: true,
  stdin: antigravityStdin,
  args: antigravityArgs,
  requiredFlags: antigravityRequiredFlags,
  answer: antigravityAnswer,
  inspectDarwin(launch, dataDir, probe) { inspectMacAntigravity(launch, dataDir, probe); },
  runDarwin(launch, dataDir, checkCurrent, system, input, signal) {
    return runDarwinAntigravity(
      () => {
        checkCurrent();
        return inspectMacAntigravity(launch, dataDir);
      },
      antigravityArgs(system, launch.model),
      antigravityStdin(system, input),
      signal,
      help => {
        const requiredFlags = launch.model ? [...antigravityRequiredFlags, '--model'] : antigravityRequiredFlags;
        if (requiredFlags.some(flag => !hasHelpFlag(help, flag))) {
          throw new Error('isolated_cli_no_tool_mode_unverified');
        }
      },
      antigravityAnswer,
    );
  },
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
        const initial = inspectSandboxedLaunch(traeProfile, launch, dataDir);
        const { sandbox, executable, source, profile } = initial;
        const scratch = realpathSync(await mkdtemp(join(tmpdir(), 'oncall-analyzer-')));
        try {
          const work = join(scratch, 'work');
          const probeWork = join(scratch, 'probe-work');
          const catalogWork = join(scratch, 'catalog-work');
          await mkdir(work, { mode: 0o700 });
          await mkdir(probeWork, { mode: 0o700 });
          await mkdir(catalogWork, { mode: 0o700 });
          const { launchFor, childEnv } = prepareReviewSandbox(traeProfile.command, traeProfile.profile, launch, dataDir,
            scratch, work, executable, source, profile, sandbox);
          // TRAE hides experimental isolation fields in the default schema.
          // Build the sandbox launch outside the probe catch so policy
          // rejections (isolated_cli_unsupported) are not masked.
          const protocolLaunch = await launchFor('protocol', new Map(),
            ['app-server', 'generate-json-schema', '--experimental', '--out', '/work/protocol'], probeWork);
          // Codex-family forks can silently ignore unknown RPC fields. Require
          // the native protocol schema to advertise the no-environment and
          // no-capability-root controls before starting a thread.
          try {
            await runNative(protocolLaunch.bin, protocolLaunch.args, '', signal,
              undefined, { cwd: probeWork, env: childEnv, seccompFilter: protocolLaunch.seccompFilter });
            for (const [request, fields] of [
              ['ThreadStartParams', ['ephemeral', 'environments', 'runtimeWorkspaceRoots', 'selectedCapabilityRoots']],
              ['TurnStartParams', ['environments', 'runtimeWorkspaceRoots']],
            ] as const) {
              const schema = objectJson(readPinnedProfileFile(probeWork, `protocol/v2/${request}.json`) ?? '');
              if (!schema.properties || fields.some(field => !Object.hasOwn(schema.properties as object, field))) {
                throw new Error('isolated_cli_no_tool_mode_unverified');
              }
            }
          } catch {
            signal.throwIfAborted();
            throw new Error('isolated_cli_no_tool_mode_unverified');
          }
          signal.throwIfAborted();
          const verify = () => {
            checkCurrent();
            assertSandboxedLaunchUnchanged(initial, inspectSandboxedLaunch(traeProfile, launch, dataDir));
          };
          verify();
          const catalogPath = join(scratch, 'models.json');
          return await appServerReview({
            launch, source, work, cliWork: '/work', childEnv,
            launchArgs: catalog => launchFor(
              catalog ? 'app-server' : 'model-catalog',
              profile.files,
              codexReviewOverrides,
              catalog ? work : catalogWork,
              undefined,
              catalog,
            ),
            catalogHostPath: catalogPath, catalogPath, system, input, signal, checkCurrent: verify,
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
      if (process.platform === 'darwin') { inspectMacCodex(launch, dataDir); return; }
      const { sandbox } = currentCodexExecutable(launch);
      currentCodexProfile(launch, dataDir, canonicalReviewPath(launch.source), !!sandbox);
    },
    analyzer: currentCodexAnalyzer,
  }],
  ['claude-code', claude],
  ['antigravity', antigravity],
  ['traex', traex],
  ['qodercli', qoder],
  ['atomcode', atomcode],
  ['pi', pi],
]);

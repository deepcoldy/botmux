import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, lstatSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { isHeadlessSessionChatId, isSchedulePrivateSessionChatId, larkTransportEnabled } from './types.js';
import { isRemoteBackendId } from './remote-cli-ids.js';
import { normalizeBrand, type Brand } from '../im/lark/lark-hosts.js';
import { applyLoginShellPathShim, findRealToolBinary, sessionIdentityDataDir, sessionIdentityBinDir, sessionVisiblePath } from './cli-identity.js';
import { resolveEntrySpawn } from './self-spawn.js';
import { headlessChatId, isHeadlessId } from '../services/headless-session-store.js';
import { clearLarkToolDelegations } from './lark-tool-delegation.js';
import { clearOwnerReadTurnDelegations } from './owner-read-delegation.js';
import { LARK_DOCUMENT_CLIENT_TIMEOUT_MS } from './lark-document-budget.js';
import { GRANT_ROUTE_CLIENT_TIMEOUT_MS } from '../platform/credential-grant-budget.js';
import type { ProtectedLoopbackService } from './protected-http-egress-host.js';

export const LARK_TOOL_BINDING_FILE = 'lark-tool-binding.json';
export const LARK_TOOL_ROUTE = 'lark-tool-identity';

export function larkToolLoopbackService(sessionId: string, ipcPort: number): ProtectedLoopbackService {
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(sessionId) || /^\.+$/.test(sessionId)
    || !Number.isSafeInteger(ipcPort) || ipcPort < 1 || ipcPort > 65535) {
    throw new Error('invalid_lark_tool_loopback_service');
  }
  return {
    id: LARK_TOOL_ROUTE,
    listenPort: ipcPort,
    upstreamPort: ipcPort,
    method: 'POST',
    path: `/api/sessions/${sessionId}/${LARK_TOOL_ROUTE}`,
    forwardHeaders: ['content-type', 'x-botmux-lark-session'],
    attestProcessPeer: true,
    // The route runs a platform credential grant for `--as user`; a sandboxed
    // runner reaches it through this relay, which must not cut it sooner.
    upstreamTimeoutMs: Math.max(GRANT_ROUTE_CLIENT_TIMEOUT_MS, LARK_DOCUMENT_CLIENT_TIMEOUT_MS),
  };
}
export interface LarkToolBinding {
  version: 2;
  sessionId: string;
  appId: string;
  brand: Brand;
  defaultAs: 'bot' | 'user';
  /** `--as user` runs natively (per-person auth is on without `lark-user`); only changes the guidance text. */
  userNative?: boolean;
  ipcPort?: number;
  accessKey: string;
  realBinary: string;
  configDir: string;
  dataDir: string;
}

export function larkToolBindingPath(dataDir: string, sessionId: string): string {
  return join(sessionIdentityDataDir(dataDir, sessionId), LARK_TOOL_BINDING_FILE);
}

/** Materialize the root before deriving paths used in the sandbox namespace. */
export function resolveLarkToolDataDir(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return realpathSync(dataDir);
}

export function readLarkToolBinding(path: string): LarkToolBinding {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16_384
    || (stat.mode & 0o077) !== 0 || process.getuid && stat.uid !== process.getuid()) {
    throw new Error('lark_tool_binding_untrusted');
  }
  const value = JSON.parse(readFileSync(path, 'utf8')) as LarkToolBinding;
  if (value.version !== 2 || !/^cli_[A-Za-z0-9_-]+$/.test(value.appId)
    || !/^[A-Za-z0-9._-]{1,200}$/.test(value.sessionId) || /^\.+$/.test(value.sessionId)
    || !['feishu', 'lark'].includes(value.brand) || !['bot', 'user'].includes(value.defaultAs)
    || !/^[a-f0-9]{64}$/.test(value.accessKey)
    || ![value.realBinary, value.configDir, value.dataDir].every(v => typeof v === 'string' && v.startsWith('/') && !/[\x00-\x1f]/.test(v))) {
    throw new Error('lark_tool_binding_invalid');
  }
  return value;
}

/** This process's bound-session access key for `sessionId`, as the request
 * header the daemon accepts as proof of session membership. */
export function sessionAccessKeyHeader(sessionId: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const path = env.BOTMUX_LARK_TOOL_BINDING;
  if (!path) return {};
  try {
    const binding = readLarkToolBinding(path);
    return binding.sessionId === sessionId ? { 'x-botmux-lark-session': binding.accessKey } : {};
  } catch { return {}; }
}

/** Tool identity is independent of chat delivery. A local headless runner on
 * a Lark bot can use that bot's tools without acquiring a chat transport. */
export function larkToolIdentityEnabled(config: { chatId: string; apiOnly?: boolean; headless?: { id: string; source: string } }): boolean {
  return config.apiOnly !== true
    && (larkTransportEnabled(config) || isSchedulePrivateSessionChatId(config.chatId) || !!config.headless
      && config.headless.source === 'cli' && isHeadlessId(config.headless.id)
      && headlessChatId(config.headless.id) === config.chatId);
}

/** Session facts that decide whether the managed lark-cli wrapper applies. */
export interface LarkToolBindingFacts {
  chatId: string;
  apiOnly?: boolean;
  headless?: { id: string; source: string };
  adoptMode?: boolean;
  existingAppServerEndpoint?: string;
  sharedServer?: unknown;
  /** The backend the session actually runs on, not the bot's default. */
  backendType: import('../adapters/backend/types.js').BackendType;
}

/** Workflow binding is opt-in per launch. Only the daemon-owned v3 ephemeral
 * attempt path may enable it; legacy/other workflow workers stay unwrapped. */
export type WorkflowLarkBindingMode = boolean | 'v3-ephemeral';

/** Whether this session shape runs the managed lark-cli wrapper, before the
 * bot's own larkToolBinding switch. The worker decides its spawn from this and
 * daemon-side mirrors (session env lock, identity model check) must too, or the
 * two sides disagree about whether ZDOTDIR/BASH_ENV belong to botmux.
 * Old/adopt/remote sessions, external app-servers and ordinary workflow workers
 * do not use it. A daemon-registered v3 ephemeral attempt is the sole exception. */
export function larkToolBindingEffective(config: LarkToolBindingFacts, workflow: WorkflowLarkBindingMode = false): boolean {
  return !(workflow === true || config.adoptMode || config.existingAppServerEndpoint || config.sharedServer
    || isRemoteBackendId(config.backendType) || !larkToolIdentityEnabled(config));
}

/** Ordinary local and headless sessions adopt the lark-cli binding unless explicitly disabled (larkToolBinding === false).
 * Note: _dataDir, resume, forkSession are preserved for caller signature compatibility. */
export function usesLarkToolBinding(config: LarkToolBindingFacts & {
  sessionId: string; larkAppId: string;
  resume?: boolean; forkSession?: boolean;
  larkToolBinding?: boolean;
}, _dataDir?: string, workflow: WorkflowLarkBindingMode = false): boolean {
  return larkToolBindingEffective(config, workflow) && config.larkToolBinding !== false;
}

/**
 * Which identity publication model a spawn runs.
 *
 * - `proven`: a supported managed entry proves its execution over the loopback
 *   current-execution channel and receives the identity CONTENT in memory; no
 *   token is written to disk. Requires the daemon loopback to be reachable
 *   inside the sandbox, so network-isolated sandboxes (`--unshare-net`, or a
 *   slirp policy that does not share host loopback) are excluded.
 * - `single`: every other path (adopt / remote / external app-server /
 *   workflow / non-Lark transport / unsupported platform or backend / loopback-isolated sandbox)
 *   keeps the legacy single-snapshot file that is overwritten or removed on
 *   every turn.
 *
 * SINGLE SOURCE OF TRUTH: the WORKER computes this from the actual spawn
 * decision — resolveLocalSandboxMode (including the BOTMUX_SANDBOX operator
 * override and remote-backend bypass) plus the spawn's real loopback
 * reachability (resolveSpawnNetworkShape, the same facts that compile the
 * bwrap/Seatbelt argv) — renders the wrapper from it and reports it to the
 * daemon. The daemon consumes ONLY that report; it must not re-derive the
 * sandbox or network side from frozen config or its own environment, or the
 * two sides can silently pick different models for one session.
 */
export type IdentityStorageModel = 'single' | 'proven';

function platformSupportsProven(platform: NodeJS.Platform, backendType?: LarkToolBindingFacts['backendType']): boolean {
  return platform === 'linux' || (platform === 'darwin' && (backendType === 'hc' || backendType === 'tmux'));
}

export function resolveIdentityStorageModel(input: {
  /** A live protected relay verifies the original process on each exact route. */
  attestedLoopback?: boolean;
  platform: NodeJS.Platform;
  /** The managed terminal backend, when this decision is for a terminal launch. */
  backendType?: LarkToolBindingFacts['backendType'];
  binding: boolean;
  /** Whether a local sandbox actually wraps the spawn (worker spawn fact). */
  sandboxEngaged: boolean;
  /** Whether the daemon loopback is reachable inside the spawn (worker spawn
   *  fact: false under --unshare-net and under a slirp policy). */
  loopbackShared: boolean;
}): IdentityStorageModel {
  if (!platformSupportsProven(input.platform, input.backendType) || !input.binding) return 'single';
  if (input.platform === 'darwin' && !input.loopbackShared) return 'single';
  if (input.sandboxEngaged && !input.loopbackShared && input.attestedLoopback !== true) return 'single';
  return 'proven';
}

/** Structural half the daemon can check independently of the worker: proven
 *  requires a supported platform/backend and the managed lark-tool binding (adopt / remote / external
 *  app-server / workflow / apiOnly / disabled transport are structurally
 *  single). Sandbox engagement and loopback reachability are deliberately NOT
 *  inputs here — they are spawn-time facts only the worker has. The daemon
 *  uses this solely to fail closed when a worker reports `proven` for a
 *  session whose structure cannot run proven (e.g. binding disabled after a
 *  daemon restart with newer config). */
export function identityBindingAllowsProven(input: Parameters<typeof usesLarkToolBinding>[0] & {
  platform: NodeJS.Platform;
}): boolean {
  if (input.platform === 'darwin' && input.headless) return false;
  return platformSupportsProven(input.platform, input.backendType) && usesLarkToolBinding(input);
}

/** Clean up managed lark-cli binding files and wrappers when binding is disabled. */
export function cleanupLarkToolBinding(dataDir: string, sessionId: string): void {
  try {
    const rootDir = resolveLarkToolDataDir(dataDir);
    rmSync(larkToolBindingPath(rootDir, sessionId), { force: true });
    rmSync(join(sessionIdentityDataDir(rootDir, sessionId), 'lark-config'), { recursive: true, force: true });
    clearLarkToolDelegations(dataDir, sessionId);
    clearLarkToolDelegations(rootDir, sessionId);
    clearOwnerReadTurnDelegations(dataDir, sessionId);
    clearOwnerReadTurnDelegations(rootDir, sessionId);
    const binDir = sessionIdentityBinDir(rootDir, sessionId);
    const wrapperPath = join(binDir, 'lark-cli');
    try {
      const content = readFileSync(wrapperPath, 'utf8');
      if (content.startsWith('#!/bin/sh') && content.includes('# botmux managed lark-cli')) {
        rmSync(wrapperPath, { force: true });
      }
    } catch {
      // wrapper doesn't exist or can't be read
    }
  } catch {
    // best-effort cleanup
  }
}

/** Returns whether a session has larkToolBinding enabled (default true) and its binding file is present. */
export function isLarkToolBound(
  botConfig: { larkToolBinding?: boolean } | undefined,
  dataDir: string,
  sessionId: string,
): boolean {
  return botConfig?.larkToolBinding !== false && hasLarkToolBinding(dataDir, sessionId);
}

/**
 * Which lark-cli identity a session's `/login` should authorize.
 *
 * The binding file is written when the worker spawns, but `/login` is often the
 * very first message of a new topic — no worker yet. Keying on the file alone
 * sent that first `/login` down the legacy device-code flow (an issuer app the
 * person may not even be allowed to use), and the same command answered with
 * the bot-app OAuth a message later. Before the first spawn, decide from the
 * same session facts the worker will use (usesLarkToolBinding). A live worker
 * without the file is a session that runs the legacy wrapper: keep it there.
 */
export function sessionLarkToolBound(input: {
  botConfig: { larkToolBinding?: boolean } | undefined;
  dataDir: string;
  sessionId: string;
  /** A worker process is running for this session right now. */
  workerLive: boolean;
  /** The facts the worker's own usesLarkToolBinding decision reads. */
  spawnFacts: Parameters<typeof usesLarkToolBinding>[0];
  workflow?: WorkflowLarkBindingMode;
}): boolean {
  if (input.botConfig?.larkToolBinding === false) return false;
  if (hasLarkToolBinding(input.dataDir, input.sessionId)) return true;
  if (input.workerLive) return false;
  return usesLarkToolBinding(input.spawnFacts, input.dataDir, input.workflow ?? false);
}

/** Bind only this session's tool. No global profile, account or user token is read. */
export function prepareLarkToolEnv(input: {
  env: NodeJS.ProcessEnv;
  dataDir: string;
  sessionId: string;
  appId: string;
  brand?: Brand;
  defaultAs?: 'bot' | 'user';
  userNative?: boolean;
  effectivePath?: string;
  effectiveShell?: string;
  runner?: { command: string; args: string[] };
  /** Sandboxed session: the wrapper must name its runner by realpath, since a
   *  fresh bwrap root has no alias for a symlinked home. */
  canonicalPaths?: boolean;
}): LarkToolBinding {
  const rootDir = resolveLarkToolDataDir(input.dataDir);
  const binDir = sessionIdentityBinDir(rootDir, input.sessionId);
  const dataDir = sessionIdentityDataDir(rootDir, input.sessionId);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const configDir = join(dataDir, 'lark-config');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(configDir, 'data'), { recursive: true, mode: 0o700 });
  const realBinary = findRealToolBinary('lark-cli', input.effectivePath ?? input.env.PATH, [binDir]);
  const bindingPath = larkToolBindingPath(rootDir, input.sessionId);
  let prior: LarkToolBinding | undefined;
  try { prior = readLarkToolBinding(bindingPath); } catch { /* first binding */ }
  const binding: LarkToolBinding = {
    version: 2, sessionId: input.sessionId, appId: input.appId,
    brand: normalizeBrand(input.brand), defaultAs: input.defaultAs ?? 'bot',
    ...(input.userNative ? { userNative: true } : {}),
    ipcPort: Number(input.env.BOTMUX_DAEMON_IPC_PORT) || undefined,
    accessKey: prior?.appId === input.appId && prior.brand === normalizeBrand(input.brand)
      ? prior.accessKey : randomBytes(32).toString('hex'),
    // Install a refusing entry even if the CLI is absent: a later PATH change
    // must not expose a newly installed, unbound machine CLI.
    // Keep the executable entry: name-sensitive dispatchers (e.g. Volta)
    // cannot be invoked through their realpath target.
    realBinary: realBinary ?? '/__botmux_lark_cli_not_installed__',
    configDir, dataDir: rootDir,
  };
  atomicWriteFileSync(bindingPath, JSON.stringify(binding), { mode: 0o600 });
  // New sessions use this entry instead of the legacy trigger-user wrapper.
  rmSync(join(dataDir, 'lark-cli.env'), { force: true });
  atomicWriteFileSync(join(configDir, 'config.json'), JSON.stringify({
    apps: [{ appId: binding.appId, brand: binding.brand, users: [] }],
  }), { mode: 0o600 });
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const sourceExecArgs = process.execArgv.map((arg, index, args) =>
    args[index - 1] === '--import' && arg === 'tsx' ? createRequire(import.meta.url).resolve('tsx') : arg);
  const runner = input.runner ?? (moduleDir.endsWith('/src/core')
    ? { command: process.execPath, args: [...sourceExecArgs, resolve(moduleDir, '../lark-tool-runner.ts')] }
    : resolveEntrySpawn('lark-tool-runner', resolve(moduleDir, '..')));
  const sourceTsconfigPath = moduleDir.endsWith('/src/core')
    ? sessionVisiblePath(join(process.cwd(), 'tsconfig.json'), input.canonicalPaths) : undefined;
  if (sourceTsconfigPath) input.env.TSX_TSCONFIG_PATH = sourceTsconfigPath;
  const quote = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;
  atomicWriteFileSync(join(binDir, 'lark-cli'), [
    '#!/bin/sh', '# botmux managed lark-cli — application and caller are host-bound.',
    ...(sourceTsconfigPath ? [`TSX_TSCONFIG_PATH=${quote(sourceTsconfigPath)}`, 'export TSX_TSCONFIG_PATH'] : []),
    `exec ${[...[runner.command, ...runner.args].map(p => sessionVisiblePath(p, input.canonicalPaths)), '--binding', bindingPath, '--'].map(quote).join(' ')} "$@"`, '',
  ].join('\n'), { mode: 0o755 });
  input.env.PATH = [binDir, ...(input.env.PATH ?? '').split(':').filter(p => p !== binDir)].join(':');
  applyLoginShellPathShim(input.env, binDir, {
    pathValue: input.effectivePath ?? input.env.PATH,
    effectiveShell: input.effectiveShell,
    canonicalPaths: input.canonicalPaths,
  });
  input.env.SESSION_DATA_DIR = rootDir;
  input.env.BOTMUX_SESSION_ID = input.sessionId;
  input.env.BOTMUX_LARK_TOOL_BINDING = bindingPath;
  return binding;
}

export function hasLarkToolBinding(dataDir: string, sessionId: string): boolean {
  try { return readLarkToolBinding(larkToolBindingPath(dataDir, sessionId)).sessionId === sessionId; }
  catch { return false; }
}

export function larkToolPrompt(appId: string, locale?: string, headlessNoUserChannel = false, userNative = false): string {
  if (userNative) return locale === 'en'
    ? `lark-cli uses application ${appId} by default and calls default to this bot. --as user runs with this machine's own lark-cli configuration and user login (the account is named on stderr by each call), not the current user's authorization; botmux neither picks nor requests an authorization for it. If it reports that the machine login is missing or lacks a permission, report that as is; do not run botmux auth request for it. To use a different application or profile, specify --profile <profile>. Do not repeat writes whose result is uncertain.`
    : `lark-cli 固定使用当前机器人的应用 ${appId} 作为默认，默认以 bot 身份调用。--as user 使用本机 lark-cli 自己的配置和用户登录（每次调用会在 stderr 提示所用账号），不是当前用户的授权，botmux 不为它选择或申请授权。提示本机未登录或缺权限时原样说明，不要为它运行 botmux auth request；若需使用其他应用或 profile，可显式指定 --profile <profile>。不要重复执行结果尚不确定的写操作。`;
  if (headlessNoUserChannel) return locale === 'en'
    ? `lark-cli uses application ${appId}. Calls default to this bot. This headless session has no human authorization channel; --as user is unavailable. If the bot lacks access, report the blocked resource through the session result channel so the caller can resolve it. Do not change profiles or repeat writes whose result is uncertain.`
    : `lark-cli 固定使用当前机器人的应用 ${appId}，默认以 bot 身份调用。本后台会话没有真人授权通道，--as user 不可用。bot 无权时，通过会话结果通道报告受阻资源，由调用方处理权限。不要切换 profile，也不要重复执行结果尚不确定的写操作。`;
  return locale === 'en'
    ? `lark-cli uses application ${appId} by default and calls default to this bot. For personal resources or a bot permission denial, use --as user to act as the current user; botmux picks that person's authorization (their grant to this application, or their botmux platform authorization). To use a different application or profile, specify --profile <profile>. When a read with --as user lacks a permission but the data is in a chat or document this bot can access (for example messages of a group the bot is in), retry that read with --as bot; never switch a write to --as bot. If the read also fails as bot, or the action must be done as the user, run botmux auth request --scope "<required scopes>" --json for the user's authorization. It returns a link only in a 1:1 chat with the requester for this application's own authorization; pass that link to the user. Otherwise (in a group, or for the botmux platform page) botmux sends the entry privately to the requester itself: never ask for a link, and never post one in the group. Do not repeat writes whose result is uncertain.`
    : `lark-cli 固定使用当前机器人的应用 ${appId} 作为默认，默认以 bot 身份调用。需要个人资源或 bot 无权时，可用 --as user 以当前用户身份调用，用谁的哪份授权由 botmux 决定（该用户对本应用的授权，或其在 botmux 中心化平台的授权）；若需使用其他应用或 profile，可显式指定 --profile <profile>。以 --as user 读取时缺权限、但数据在本机器人能访问的群或文档里（例如本机器人所在群的消息），改用 --as bot 重试这次读取；写操作不得改用 --as bot。bot 身份也读不到、或这件事必须以用户身份完成时，再运行 botmux auth request --scope "<所需权限>" --json 申请用户授权：只有在和发起人的单聊里走本应用授权时才会返回链接，把它发给用户；其余情况（群聊、中心化平台授权页）授权入口由 botmux 私发给本人，不要索要链接，也不要在群里贴授权链接。不要重复执行结果尚不确定的写操作。`;
}

export function larkToolPromptFromEnv(
  locale?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const path = env.BOTMUX_LARK_TOOL_BINDING;
  if (!path) return '';
  try {
    const binding = readLarkToolBinding(path);
    return larkToolPrompt(binding.appId, locale, isHeadlessSessionChatId(env.BOTMUX_CHAT_ID ?? ''), binding.userNative === true);
  }
  catch { return ''; }
}

export { parseLarkToolInvocation } from './lark-tool-command.js';

export function larkToolPassthroughEnv(inherited: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...inherited };
  env.LARKSUITE_CLI_NO_UPDATE_NOTIFIER = '1';
  env.LARKSUITE_CLI_NO_SKILLS_NOTIFIER = '1';
  return env;
}

export function larkToolChildEnv(
  inherited: NodeJS.ProcessEnv, binding: LarkToolBinding,
  /** A platform or machine user can belong to a different application. */
  identity?: { mode: 'bot' | 'user'; credential: string; appId?: string; brand?: Brand },
): NodeJS.ProcessEnv {
  const env = { ...inherited };
  for (const key of Object.keys(env)) {
    if (key.startsWith('LARKSUITE_CLI_') || key.startsWith('LARK_CLI_')
      || key.startsWith('LARK_APP_') || key === 'FEISHU_USER_ACCESS_TOKEN') delete env[key];
  }
  env.LARKSUITE_CLI_CONFIG_DIR = binding.configDir;
  env.LARKSUITE_CLI_DATA_DIR = join(binding.configDir, 'data');
  env.LARKSUITE_CLI_APP_ID = identity?.mode === 'user' && identity.appId ? identity.appId : binding.appId;
  env.LARKSUITE_CLI_BRAND = identity?.mode === 'user' && identity.brand ? identity.brand : binding.brand;
  env.LARKSUITE_CLI_NO_UPDATE_NOTIFIER = '1';
  env.LARKSUITE_CLI_NO_SKILLS_NOTIFIER = '1';
  if (identity?.mode === 'bot') env.LARKSUITE_CLI_TENANT_ACCESS_TOKEN = identity.credential;
  if (identity?.mode === 'user') env.LARKSUITE_CLI_USER_ACCESS_TOKEN = identity.credential;
  return env;
}

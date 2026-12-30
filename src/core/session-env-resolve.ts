/**
 * Spawn-time resolution of the session environment overlay (see
 * core/session-env.ts). The daemon calls this whenever it hands an env to a
 * worker (init, restart, v3 workflow worker) and whenever it launches a
 * one-shot CLI process on a bot's behalf, so every path composes the same
 * layers with the same lock context.
 */
import { resolveSessionCliConfigDir } from './cli-config-dir.js';
import { validateCodexConfigHome } from '../services/codex-config-home.js';
import type { BackendType } from '../adapters/backend/types.js';
import { readRawGlobalSessionEnv } from '../global-config.js';
import type { Session } from '../types.js';
import { botInjectedEnv, buildBotWorkerEnv, buildSessionChildEnv, type EnvPolicy } from './env-policy.js';
import type { SessionEnvLockContext } from './per-bot-env.js';
import { isRemoteBackendId } from './remote-cli-ids.js';
import {
  botEnvLayer,
  composeSessionEnv,
  globalEnvLayer,
  type ComposedSessionEnv,
  type EnvLayer,
} from './session-env.js';
import { sanitizePerBotEnv } from './per-bot-env.js';
import { sessionEnvFingerprint } from '../services/session-env-stamp.js';
import { capabilityOn, type TriggerUserAuthConfig } from '../services/trigger-user-auth.js';

/** The bot-config fields the overlay depends on. */
export interface SessionEnvBotInput {
  cliId?: string;
  cliConfigDir?: string;
  env?: Record<string, string>;
  envUnset?: string[];
  envPolicy?: EnvPolicy;
  triggerUserAuth?: Pick<TriggerUserAuthConfig, 'enabled' | 'tools' | 'capabilities'>;
  larkToolBinding?: boolean;
  apiOnly?: boolean;
  backendType?: BackendType;
}

/** Per-launch facts the bot config alone cannot tell. */
export interface SessionEnvLaunchFacts {
  /** The worker installs no identity wrapper for this launch at all: a
   *  one-shot CLI process, a v3 workflow worker. */
  unwrapped?: boolean;
  /** The lark tool binding is off for this session although the bot enables
   *  it. Daemon callers derive it from larkToolBindingEffective, the same
   *  predicate the worker's usesLarkToolBinding applies (HTTP virtual chat,
   *  adopt, external Codex App Server, remote backend; a verified headless
   *  session keeps the binding). */
  larkBindingOff?: boolean;
}

/**
 * Identity wrappers a launch runs (sessionEnvLock). Mirrors the worker's
 * gates: the lark tool binding is on unless disabled, apiOnly, remote or off
 * for the session (larkBindingOff, see usesLarkToolBinding); trigger-user auth is opt-in.
 * Without launch facts this is the bot-level view the Dashboard edits against.
 */
export function sessionEnvLockContextForBot(bot: SessionEnvBotInput, facts: SessionEnvLaunchFacts = {}): SessionEnvLockContext {
  if (facts.unwrapped) return {};
  const trigger = bot.triggerUserAuth?.enabled === true;
  const larkBinding = !facts.larkBindingOff && bot.larkToolBinding !== false && bot.apiOnly !== true
    && !isRemoteBackendId(bot.backendType ?? 'tmux');
  return { identityShell: trigger || larkBinding, identityGit: capabilityOn(bot.triggerUserAuth, 'bytecloud') };
}

/**
 * Backends whose CLI is NOT a local process inheriting this host's env keep
 * the historical contract (only the bot's own `env`): riff sends env to a
 * remote API, and mojo's device-isolation proof reasons over exactly the bot
 * `env` + its own block. Everything else, remote-runner included (a local
 * provider process), gets the full overlay.
 */
const BOT_ENV_ONLY_BACKENDS: ReadonlySet<BackendType> = new Set<BackendType>(['riff', 'mojo']);

export function sessionEnvOverlayApplies(backendType: BackendType): boolean {
  return !BOT_ENV_ONLY_BACKENDS.has(backendType);
}

/** Bot env values target its default CLI. Frozen selections keep Bot removals. */
export function sessionSkipsBotEnvSet(
  session: Pick<Session, 'cliLaunchSnapshot' | 'cliInstanceBinding'> | undefined,
): boolean {
  return !!(session?.cliLaunchSnapshot || session?.cliInstanceBinding);
}

/** Read straight from config.json (not the 2s readGlobalConfig cache) so a
 *  session started right after a Dashboard save already gets the new layer. */
export function readGlobalSessionEnvLayer(): EnvLayer {
  return globalEnvLayer(readRawGlobalSessionEnv());
}

export interface ResolvedSessionEnv {
  composed: ComposedSessionEnv;
  /** Wrapper ownership used to compose this launch's overlay. */
  lockContext: SessionEnvLockContext;
  /** Composed `set` for the worker's `env` field; undefined when empty. */
  env?: Record<string, string>;
  /** Composed `unset`; undefined when empty. */
  envUnset?: string[];
  fingerprint: string;
}

export function resolveSessionEnv(input: {
  bot: SessionEnvBotInput;
  backendType: BackendType;
  /** /cli-selected and Codex-instance-bound sessions never received the bot's
   *  `env` (it targets the bot's default CLI); removals still apply. */
  skipBotSet?: boolean;
  /** Defaults to config.json. */
  global?: EnvLayer;
  facts?: SessionEnvLaunchFacts;
}): ResolvedSessionEnv {
  // A session can pin a different backend than the bot default.
  const lockContext = sessionEnvLockContextForBot({ ...input.bot, backendType: input.backendType }, input.facts);
  let composed: ComposedSessionEnv;
  if (!sessionEnvOverlayApplies(input.backendType)) {
    composed = { set: input.skipBotSet ? {} : sanitizePerBotEnv(input.bot.env), unset: [] };
  } else {
    const bot = botEnvLayer(input.bot);
    composed = composeSessionEnv(
      [input.global ?? readGlobalSessionEnvLayer(), input.skipBotSet ? { set: {}, unset: bot.unset } : bot],
      lockContext,
    );
  }
  return {
    composed,
    lockContext,
    ...(Object.keys(composed.set).length ? { env: composed.set } : {}),
    ...(composed.unset.length ? { envUnset: composed.unset } : {}),
    fingerprint: sessionEnvFingerprint(composed, input.bot.envPolicy),
  };
}

/**
 * Env for a one-shot CLI process run on a bot's behalf (title generation,
 * model / service-tier probes): the same layers that bot's sessions get, so a
 * proxy or provider set in the Dashboard reaches these calls too.
 *
 * NOTE: this does NOT reset the GIT_CONFIG_* command-line channel. The
 * pane/PTY/strict spawns and the RPC app-server all funnel through
 * prepareTurnGitConfigEnv, but a one-shot probe runs without identity wrappers
 * by definition; an ambient/per-bot GIT_CONFIG_COUNT or numbered pair can
 * reach git here. Tracked as follow-up after #2203.
 */
export function botOneShotProbeEnv(base: NodeJS.ProcessEnv, bot: SessionEnvBotInput): {
  env: NodeJS.ProcessEnv;
  /** Composed global/Bot overlay promoted to the Claude launcher's --settings. */
  settingsEnv: NodeJS.ProcessEnv;
  fingerprint: string;
} {
  // A one-shot is launched directly, never behind the identity wrappers.
  const resolved = resolveSessionEnv({ bot, backendType: bot.backendType ?? 'tmux', facts: { unwrapped: true } });
  const inherited = buildSessionChildEnv(base, bot.envPolicy, resolved.envUnset);
  const settingsEnv = botInjectedEnv(resolved.env, bot.envPolicy);
  const codexHome = validateCodexConfigHome(bot);
  return {
    env: { ...inherited, ...settingsEnv, ...(codexHome ? { CODEX_HOME: codexHome } : {}) },
    settingsEnv,
    fingerprint: codexHome ? sessionEnvFingerprint({
      ...resolved.composed, set: { ...resolved.composed.set, CODEX_HOME: codexHome },
    }, bot.envPolicy) : resolved.fingerprint,
  };
}

export function botOneShotEnv(base: NodeJS.ProcessEnv, bot: SessionEnvBotInput): NodeJS.ProcessEnv {
  return botOneShotProbeEnv(base, bot).env;
}

/**
 * Disk history must follow the managed launch identity at initial discovery,
 * page refresh and confirmation. Live pane adoption is a separate path.
 */
export function resolveAdoptDiscoveryEnv(
  base: NodeJS.ProcessEnv,
  bot: SessionEnvBotInput | undefined,
  session?: Session,
): NodeJS.ProcessEnv | undefined {
  if (bot?.cliId === 'atomcode' || bot?.cliId === 'qodercli') {
    return resolveAtomcodeAdoptEnv(base, bot, session);
  }
  if (bot?.cliId !== 'codex') return undefined;
  // A frozen directory for another CLI cannot name a Codex store.
  const cli = session?.cliLaunchSnapshot?.cliId ?? session?.cliId;
  const current = cli && cli !== 'codex' ? undefined : session;
  const home = resolveSessionCliConfigDir({
    cliId: 'codex',
    agentFrozen: current?.agentFrozen,
    sessionCliConfigDir: current?.cliConfigDir,
    codexProfileHome: current?.codexProfileHome,
    botCliConfigDir: bot.cliConfigDir,
    adoptedFrom: current?.adoptedFrom,
    cliLaunchSnapshot: current?.cliLaunchSnapshot,
    cliInstanceBinding: current?.cliInstanceBinding,
  });
  return home ? { CODEX_HOME: home } : undefined;
}

/**
 * Effective env for AtomCode `/adopt` discovery on a topic. Mirrors the worker's
 * `resolveSessionEnvForSession` (`skipBotSet` when the session carries a `/cli`
 * launch snapshot or native instance binding) so `/adopt` scans the exact
 * `ATOMCODE_HOME` that `forkWorker` will launch against.
 */
export function resolveAtomcodeAdoptEnv(
  base: NodeJS.ProcessEnv,
  bot: SessionEnvBotInput | undefined,
  session?: { backendType?: BackendType; cliLaunchSnapshot?: unknown; cliInstanceBinding?: unknown },
): NodeJS.ProcessEnv | undefined {
  if (!bot) return undefined;
  try {
    const skipBotSet = !!(session?.cliLaunchSnapshot || session?.cliInstanceBinding);
    if (!skipBotSet) return botOneShotEnv(base, bot);
    const resolved = resolveSessionEnv({
      bot,
      backendType: session?.backendType ?? bot.backendType ?? 'tmux',
      skipBotSet: true,
      facts: { unwrapped: true },
    });
    return {
      ...buildSessionChildEnv(base, bot.envPolicy, resolved.envUnset),
      ...botInjectedEnv(resolved.env, bot.envPolicy),
    };
  } catch {
    return base;
  }
}

/**
 * The env view of worker spawnCli's network-policy pre-checks: it evaluates
 * `networkProxyError(policy, { ...process.env, ...cfg.env })` inside the
 * WORKER process, whose own environment is the daemon env filtered through
 * `buildBotWorkerEnv` at fork time (strict drops daemon proxy variables
 * unless granted via inherit). `cfg.env` is the composed global/bot overlay.
 * The check runs BEFORE the CLI child env is built, so `envUnset` (applied
 * only at that child boundary) is not visible here yet. Dashboard save-time
 * warnings must use this same view: with the raw daemon env they false-warn
 * on a strict bot whose daemon proxy the worker never inherits, and without
 * the composed overlay they miss a proxy set in the global sessionEnv layer
 * (which every new session then refuses to launch with).
 */
export function sessionNetworkPolicyEnvView(base: NodeJS.ProcessEnv, bot: SessionEnvBotInput, backendType: BackendType): NodeJS.ProcessEnv {
  const { env } = resolveSessionEnv({ bot, backendType });
  return { ...buildBotWorkerEnv(base, bot.envPolicy), ...env };
}

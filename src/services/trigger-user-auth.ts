/**
 * Trigger-user CLI authentication policy.
 *
 * Default OFF. Each capability (see {@link TRIGGER_USER_AUTH_CAPABILITIES}) is
 * either native (its CLI runs on whatever this machine is logged in as) or
 * trigger-user: its CLI calls run as **the person who sent the current
 * message**.
 *
 * ## The rule this file encodes
 *
 * A trigger-user call uses the credentials of the current message's sender, or
 * the call is refused with an authorization entry. There is no downgrade to a
 * bot or machine identity for writes, and falling back to *another person's* login is
 * never allowed — not even the owner's. That is what the feature exists to
 * remove (the old `fallback` field is parsed and ignored). The opt-in ByteCloud
 * broker mode separately allows catalogued reads with host credentials while
 * preserving that actor-only rule for writes.
 *
 * Why no owner exception: the moment one exists, "whose permissions ran this?"
 * loses its single answer, and every credential lookup grows a branch. Those
 * bugs are silent — nothing errors, the audit trail just names the wrong
 * person.
 *
 * Both tools support per-person credentials, by different mechanisms: Lark
 * through an OAuth user token injected as env, ByteCloud through that person's
 * own `bytedcli` login kept in a private HOME (see services/bytedcli-auth.ts).
 * Whether a *particular* lark-cli command accepts `--as bot` is not decided
 * here: the CLI itself declares it.
 */
import type { SandboxMode } from '../adapters/cli/sandbox-mode.js';
import { parseBytedcliOperationPolicy, type BytedcliOperationPolicy } from '../core/bytedcli-operation-policy-config.js';

/** Tools whose credentials botmux can inject per person. */
export const TRIGGER_USER_AUTH_TOOLS = ['lark-cli', 'bytedcli'] as const;
export type TriggerUserAuthTool = typeof TRIGGER_USER_AUTH_TOOLS[number];

/** Every tool whose wrapper asks the daemon for the turn's identity: the governed
 *  tools plus the Codebase and Bits CLIs, which follow bytedcli's identity. */
export const IDENTITY_ROUTE_TOOLS = [...TRIGGER_USER_AUTH_TOOLS, 'codebase', 'bitscli'] as const;
export type IdentityRouteTool = typeof IDENTITY_ROUTE_TOOLS[number];

/**
 * Where a person's credentials come from.
 *
 * - `auto` (default): use the central platform when this machine is bound.
 *   Managed lark-cli first prefers an existing grant to the bot's own app.
 *   An unbound machine uses the per-person local credentials.
 * - `platform`: platform only. An unbound machine, or an unreachable platform,
 *   refuses the call. For deployments that require central audit.
 * - `local`: today's behaviour — per-person HOME on this machine only, the
 *   platform is never consulted. The open-source default when unbound.
 *
 * Deliberately a separate field from `credentialsSourceDir` (the per-bot Claude
 * login directory): that one is the BOT's model account, this one is the
 * trigger PERSON's tool credentials.
 */
export const TRIGGER_USER_AUTH_CREDENTIAL_SOURCES = ['auto', 'platform', 'local'] as const;
export type TriggerUserAuthCredentialSource = typeof TRIGGER_USER_AUTH_CREDENTIAL_SOURCES[number];
export type TriggerUserAuthCredentialSourceCapability = 'lark-user' | 'bytecloud';
export type TriggerUserAuthCredentialSourceConfig =
  | TriggerUserAuthCredentialSource
  | Partial<Record<'default' | TriggerUserAuthCredentialSourceCapability, TriggerUserAuthCredentialSource>>;

export const BYTECLOUD_EXECUTION_MODES = ['trigger-user', 'read-machine-write-actor'] as const;
export type BytecloudExecutionMode = typeof BYTECLOUD_EXECUTION_MODES[number];

/**
 * Per-bot capability switches. Each is either native (off: the CLI runs with
 * this machine's own login, untouched) or trigger-user (on: the message
 * sender's own credentials, or a refusal).
 *
 * - `lark-user`: Feishu user identity (`lark-cli --as user`).
 * - `bytecloud`: bytedcli, codebase, git push, bitscli / bits-cli.
 * - `meego`: Meego through `bytedcli meego`. The standalone `meegle` command is not governed.
 */
export const TRIGGER_USER_AUTH_CAPABILITIES = ['lark-user', 'bytecloud', 'meego'] as const;
export type TriggerUserAuthCapability = typeof TRIGGER_USER_AUTH_CAPABILITIES[number];

export interface TriggerUserAuthConfig {
  enabled: boolean;
  /** Tools this applies to. Empty means the policy is inert. When
   *  `capabilities` is set this is derived from it. */
  tools: TriggerUserAuthTool[];
  /** Capability switches. Absent: derived from `tools` (lark-cli → lark-user,
   *  bytedcli → bytecloud + meego); see `policyFromConfig`. */
  capabilities?: TriggerUserAuthCapability[];
  /** See {@link TRIGGER_USER_AUTH_CREDENTIAL_SOURCES}. The parser always fills
   *  it; it is optional on the type only so hand-built configs (tests, legacy
   *  callers) keep compiling — read it through {@link credentialSourceOf}. */
  credentialSource?: TriggerUserAuthCredentialSourceConfig;
  /** Absent retains the legacy whole-capability actor identity. The broker
   * mode is effective only while ByteCloud and this policy are enabled. */
  bytecloudExecution?: BytecloudExecutionMode;
  /** Valid operation rules remain stored while disabled or in legacy modes.
   * Only the enabled ByteCloud broker applies them. Explicit null clears. */
  bytedcliOperationPolicy?: BytedcliOperationPolicy;
  /** The legacy `fallback` value as stored. Never acted on; it only keeps the
   *  background-job policy key of an unedited config what it was. */
  legacyFallback?: 'bot-identity' | 'none';
  /**
   * Whether `botmux send --mention <bot on this machine>` hands this turn's
   * sender to that bot, the way `botmux dispatch` already does: the daemon
   * signs a delegation for the exact handoff message, and the receiving bot
   * runs its governed tools as the same human after its own talk-permission
   * and chat-membership checks. Default ON; only an explicit `false` is
   * stored. Cross-machine bots never receive it (the signed record and its
   * key live on this machine).
   */
  delegateOnMention?: boolean;
  /**
   * Whether, in a turn several people spoke in, one command can run as another
   * speaker of that turn (`BOTMUX_AS=<open_id> <command>`). Default off; only
   * an explicit `true` is stored. Without it `BOTMUX_AS` is refused and the
   * prompts do not mention it.
   */
  allowSpeakerSwitch?: boolean;
  /**
   * On a bot whose transport is not hosted, whether someone who may only talk
   * to it in a chat can be the session principal (hosted bots already allow
   * it). Someone admitted by an allowed chat group, on-call or a per-chat grant
   * must still be a member of that chat, looked up on every use; other talk
   * permissions are only re-evaluated. Default off; only an explicit `true` is
   * stored.
   */
  allowTalkPrincipal?: boolean;
  allowOwnerActor?: boolean;
  /**
   * Whether a positively identified bot turn whose caller matched this bot's
   * canonical `botActorOwnerBindings` (`trustedCaller.botOwner` with
   * `source: 'bot_config'`) may act as that verified human owner for
   * `actor current`, `auth request/status`, and governed personal-tool
   * credentials. Default off; only an explicit `true` is stored.
   */
  allowBotActorOwner?: boolean;
  /** Extra tools signed for a direct human's dispatch, or allowed to pass
   * through from an already verified delegation, into the exact listed chat
   * and target apps. They never govern this bot's own CLI calls. */
  dispatchOnly?: {
    tools: TriggerUserAuthTool[];
    targetAppIds: string[];
    chatIds: string[];
  };
  /**
   * Code host whose git pushes should carry the acting identity, e.g.
   * `code.example.com`. Absent → git is left alone.
   *
   * Deployment-specific, so it is configured rather than compiled in: the host
   * differs per organization, and this repository keeps private hostnames out
   * of source.
   */
  gitHost?: string;
  gitCommitIdentity?: boolean;
  /**
   * Optional second source for a Codebase JWT, used only when `bytedcli` cannot
   * produce one (missing, broken, mid-upgrade). Same reason as `gitHost` for
   * being configuration: the endpoint is deployment-specific.
   */
  gitTokenExchangeUrl?: string;
}

/**
 * How well the on-disk token store is actually protected for this session.
 *
 * An honest report, not a reassurance. Botmux stores each person's token as a
 * 0600 file owned by the OS user — but the agent's CLI runs as that same OS
 * user, so it can simply read every token file in `~/.botmux/data/` unless
 * the OS stops it. The per-person storage still fixes attribution and the
 * overwrite bug, and the wrapper still injects only the current sender's
 * credentials; what is missing is any barrier against an agent that goes
 * looking on its own.
 *
 * Only the allowlist sandbox ('oncall') is such a barrier: the whole data dir
 * is deny-by-default and only this session's own identity file is granted.
 * The scratch sandbox isolates WRITES only — it keeps the real disk readable,
 * including other people's tokens and login state (lark-cli homes, tokens
 * created after the session started), so it counts as unprotected.
 *
 * Callers surface this so an operator can decide; it deliberately does not gate
 * the feature. Refusing to run without a sandbox would push people away from a
 * change that is an improvement either way, and claiming isolation we do not
 * have would be worse than both.
 */
export function tokenStoreProtection(mode: SandboxMode): {
  enforced: boolean;
  advisory?: string;
} {
  if (mode === 'oncall') return { enforced: true };
  const where = 'Dashboard → Bot 配置 → 权限与安全 → 文件沙盒';
  if (mode === 'scratch') {
    return {
      enforced: false,
      advisory:
        'token 文件按人隔离，但当前的 scratch 一次性沙盒只隔离写入、不隔离凭据：'
        + 'agent 仍能读到这台机器上其他人的 token 和登录态。'
        + `多人共用的 bot 要隔离凭据，请到 ${where} 改选「白名单隔离」。`,
    };
  }
  return {
    enforced: false,
    advisory:
      'token 文件按人隔离，但未开启白名单隔离：agent 与 botmux 跑在同一个系统用户下，'
      + '能直接读到 ~/.botmux/data/ 里其他人的 token 和登录态。'
      + `归因与覆盖问题已解决；要让隔离由操作系统强制，请到 ${where} 选「白名单隔离」`
      + '（scratch 一次性只隔离写入，不算）。',
  };
}

export class TriggerUserAuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TriggerUserAuthConfigError';
  }
}

function isTool(value: unknown): value is TriggerUserAuthTool {
  return typeof value === 'string' && (TRIGGER_USER_AUTH_TOOLS as readonly string[]).includes(value);
}

function isCapability(value: unknown): value is TriggerUserAuthCapability {
  return typeof value === 'string' && (TRIGGER_USER_AUTH_CAPABILITIES as readonly string[]).includes(value);
}

/** The governed tools that carry the given capabilities: Meego and ByteCloud
 *  both go through bytedcli. */
export function toolsForCapabilities(capabilities: readonly TriggerUserAuthCapability[]): TriggerUserAuthTool[] {
  return TRIGGER_USER_AUTH_TOOLS.filter(tool => tool === 'lark-cli'
    ? capabilities.includes('lark-user')
    : capabilities.includes('bytecloud') || capabilities.includes('meego'));
}

/**
 * Parse the `triggerUserAuth` entry from `bots.json`.
 *
 * Absent / `undefined` → `null`, meaning "feature off, take no part in credential
 * resolution at all". That is different from an explicit `{enabled: false}`,
 * which also reads as off but records a deliberate choice.
 *
 * Throws on malformed input rather than silently degrading: a typo'd tool name
 * would otherwise leave the operator believing a boundary is enforced when it
 * is not, which is worse than not having the feature.
 */
export function parseTriggerUserAuthConfig(raw: unknown): TriggerUserAuthConfig | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TriggerUserAuthConfigError('triggerUserAuth must be an object');
  }
  const rec = raw as Record<string, unknown>;

  if (rec.enabled !== undefined && typeof rec.enabled !== 'boolean') {
    throw new TriggerUserAuthConfigError('triggerUserAuth.enabled must be a boolean');
  }
  const enabled = rec.enabled === true;

  let tools: TriggerUserAuthTool[];
  let capabilities: TriggerUserAuthCapability[] | undefined;
  if (rec.capabilities !== undefined && rec.capabilities !== null) {
    if (!Array.isArray(rec.capabilities)) {
      throw new TriggerUserAuthConfigError('triggerUserAuth.capabilities must be an array');
    }
    const unknownCapabilities = rec.capabilities.filter(item => !isCapability(item));
    if (unknownCapabilities.length) {
      throw new TriggerUserAuthConfigError(
        `triggerUserAuth.capabilities has unknown entries: ${unknownCapabilities.map(String).join(', ')}`
        + ` (supported: ${TRIGGER_USER_AUTH_CAPABILITIES.join(', ')})`,
      );
    }
    capabilities = [...new Set(rec.capabilities as TriggerUserAuthCapability[])];
    tools = toolsForCapabilities(capabilities);
  } else if (rec.tools === undefined) {
    // Enabling without naming tools means "all of them" — the operator asked
    // for the boundary, so apply it everywhere rather than nowhere.
    tools = [...TRIGGER_USER_AUTH_TOOLS];
  } else if (Array.isArray(rec.tools)) {
    const unknownTools = rec.tools.filter(item => !isTool(item));
    if (unknownTools.length) {
      throw new TriggerUserAuthConfigError(
        `triggerUserAuth.tools has unknown entries: ${unknownTools.map(String).join(', ')}`
        + ` (supported: ${TRIGGER_USER_AUTH_TOOLS.join(', ')})`,
      );
    }
    tools = [...new Set(rec.tools as TriggerUserAuthTool[])];
  } else {
    throw new TriggerUserAuthConfigError('triggerUserAuth.tools must be an array');
  }

  const credentialSource = parseCredentialSource(rec.credentialSource);
  const bytecloudExecution = parseBytecloudExecution(rec.bytecloudExecution);
  const bytedcliOperationPolicy = parseBytedcliOperationPolicy(rec.bytedcliOperationPolicy);

  if (rec.delegateOnMention !== undefined && rec.delegateOnMention !== null
    && typeof rec.delegateOnMention !== 'boolean') {
    throw new TriggerUserAuthConfigError('triggerUserAuth.delegateOnMention must be a boolean');
  }

  if (rec.allowSpeakerSwitch !== undefined && rec.allowSpeakerSwitch !== null
    && typeof rec.allowSpeakerSwitch !== 'boolean') {
    throw new TriggerUserAuthConfigError('triggerUserAuth.allowSpeakerSwitch must be a boolean');
  }
  if (rec.allowTalkPrincipal !== undefined && typeof rec.allowTalkPrincipal !== 'boolean') {
    throw new TriggerUserAuthConfigError('triggerUserAuth.allowTalkPrincipal must be a boolean');
  }
  if (rec.allowOwnerActor !== undefined && typeof rec.allowOwnerActor !== 'boolean') {
    throw new TriggerUserAuthConfigError('triggerUserAuth.allowOwnerActor must be a boolean');
  }
  if (rec.allowBotActorOwner !== undefined && rec.allowBotActorOwner !== null
    && typeof rec.allowBotActorOwner !== 'boolean') {
    throw new TriggerUserAuthConfigError('triggerUserAuth.allowBotActorOwner must be a boolean');
  }

  if (rec.gitCommitIdentity !== undefined && typeof rec.gitCommitIdentity !== 'boolean') {
    throw new TriggerUserAuthConfigError('triggerUserAuth.gitCommitIdentity must be a boolean');
  }
  const gitHost = optionalHost(rec.gitHost, 'triggerUserAuth.gitHost');
  const gitTokenExchangeUrl = optionalHttpsUrl(
    rec.gitTokenExchangeUrl,
    'triggerUserAuth.gitTokenExchangeUrl',
  );

  let dispatchOnly: TriggerUserAuthConfig['dispatchOnly'];
  // Disabled policies keep valid scopes for a reversible UI toggle. A malformed
  // dormant scope still cannot prevent an emergency disable; enabling validates it.
  if (rec.dispatchOnly !== undefined) {
    try {
      if (typeof rec.dispatchOnly !== 'object' || rec.dispatchOnly === null
        || Array.isArray(rec.dispatchOnly)) {
        throw new TriggerUserAuthConfigError('triggerUserAuth.dispatchOnly requires an object');
      }
      const entry = rec.dispatchOnly as Record<string, unknown>;
      const identifiers = (key: 'targetAppIds' | 'chatIds', pattern: RegExp): string[] => {
        const value = entry[key];
        if (!Array.isArray(value) || value.length === 0 || value.some(id => typeof id !== 'string' || !pattern.test(id))) {
          throw new TriggerUserAuthConfigError(`triggerUserAuth.dispatchOnly.${key} must contain valid IDs`);
        }
        return [...new Set(value as string[])];
      };
      if (!Array.isArray(entry.tools) || entry.tools.length === 0 || entry.tools.some(tool => !isTool(tool))) {
        throw new TriggerUserAuthConfigError('triggerUserAuth.dispatchOnly.tools must contain supported tools');
      }
      dispatchOnly = {
        tools: [...new Set(entry.tools as TriggerUserAuthTool[])],
        targetAppIds: identifiers('targetAppIds', /^cli_[A-Za-z0-9_-]{1,128}$/),
        chatIds: identifiers('chatIds', /^oc_[A-Za-z0-9_-]{1,128}$/),
      };
    } catch (error) { if (enabled) throw error; }
  }

  return {
    enabled,
    tools,
    ...(capabilities ? { capabilities } : {}),
    credentialSource,
    ...(bytecloudExecution !== undefined ? { bytecloudExecution } : {}),
    ...(bytedcliOperationPolicy !== undefined ? { bytedcliOperationPolicy } : {}),
    ...(rec.fallback === 'none' || rec.fallback === 'bot-identity' ? { legacyFallback: rec.fallback } : {}),
    // Equal to the default → not stored.
    ...(rec.delegateOnMention === false ? { delegateOnMention: false } : {}),
    ...(rec.allowSpeakerSwitch === true ? { allowSpeakerSwitch: true } : {}),
    ...(rec.allowTalkPrincipal === true ? { allowTalkPrincipal: true } : {}),
    ...(rec.allowOwnerActor === true ? { allowOwnerActor: true } : {}),
    ...(rec.allowBotActorOwner === true ? { allowBotActorOwner: true } : {}),
    ...(dispatchOnly ? { dispatchOnly } : {}),
    ...(rec.gitCommitIdentity === true ? { gitCommitIdentity: true } : {}),
    ...(gitHost ? { gitHost } : {}),
    ...(gitTokenExchangeUrl ? { gitTokenExchangeUrl } : {}),
  };
}

function parseBytecloudExecution(value: unknown): BytecloudExecutionMode | undefined {
  if (value === undefined) return undefined;
  if (!(BYTECLOUD_EXECUTION_MODES as readonly unknown[]).includes(value)) {
    throw new TriggerUserAuthConfigError('triggerUserAuth.bytecloudExecution must be trigger-user | read-machine-write-actor');
  }
  return value as BytecloudExecutionMode;
}

/** Restrict dispatch-only credentials to a direct human or an already verified
 * delegation. Inherited authority is intersected with these tools by
 * authorityForDispatch, so a bot turn cannot mint a new human credential. */
export function dispatchOnlyToolsForTurn(
  config: TriggerUserAuthConfig | null | undefined,
  request: {
    sourceChatId: string;
    targetChatId: string;
    targetAppIds: string[];
    directHuman: boolean;
    inherited: boolean;
  },
): TriggerUserAuthTool[] {
  const policy = config?.enabled ? config.dispatchOnly : undefined;
  if (!policy || (!request.directHuman && !request.inherited)
    || request.sourceChatId !== request.targetChatId
    || !policy.chatIds.includes(request.targetChatId)
    || request.targetAppIds.length === 0
    || request.targetAppIds.some(id => !policy.targetAppIds.includes(id))) return [];
  return policy.tools;
}

/** A bare hostname. Rejects anything carrying a scheme, path, or shell-hostile
 *  character — the value is interpolated into git config keys and a shell
 *  script, so a loose value would corrupt both. */
function optionalHost(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !/^[A-Za-z0-9.-]{1,253}$/.test(value)) {
    throw new TriggerUserAuthConfigError(
      `${field} must be a bare hostname such as code.example.com`,
    );
  }
  return value;
}

/** HTTPS only: this endpoint receives a live ByteCloud JWT, so plaintext http
 *  would put a credential on the wire. */
function optionalHttpsUrl(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') {
    throw new TriggerUserAuthConfigError(`${field} must be a string`);
  }
  let parsed: URL;
  try { parsed = new URL(value); }
  catch { throw new TriggerUserAuthConfigError(`${field} must be an absolute URL`); }
  if (parsed.protocol !== 'https:') {
    throw new TriggerUserAuthConfigError(
      `${field} must use https (it carries a live credential)`,
    );
  }
  return value;
}

/** The capabilities that run as the message sender. `capabilities`, when
 *  present, overrides `tools` (lark-cli → lark-user, bytedcli → bytecloud + meego). */
export function capabilitiesOf(
  config: Pick<TriggerUserAuthConfig, 'enabled' | 'tools' | 'capabilities'> | null | undefined,
): Set<TriggerUserAuthCapability> {
  const caps = new Set<TriggerUserAuthCapability>();
  if (!config?.enabled) return caps;
  if (config.capabilities) {
    config.capabilities.forEach(c => caps.add(c));
  } else {
    if (config.tools.includes('lark-cli')) caps.add('lark-user');
    if (config.tools.includes('bytedcli')) { caps.add('bytecloud'); caps.add('meego'); }
  }
  return caps;
}

export function capabilityOn(
  config: Pick<TriggerUserAuthConfig, 'enabled' | 'tools' | 'capabilities'> | null | undefined,
  capability: TriggerUserAuthCapability,
): boolean {
  return capabilitiesOf(config).has(capability);
}

/**
 * Whether a bot with per-person auth on leaves `lark-cli --as user` to the machine's own lark-cli
 * login: an explicit `capabilities` list without `lark-user`. A config that only names `tools`
 * (legacy) keeps its upstream behaviour.
 */
export function larkUserNative(config: Pick<TriggerUserAuthConfig, 'enabled' | 'tools' | 'capabilities'> | null | undefined): boolean {
  return config?.enabled === true && config.capabilities !== undefined && !capabilityOn(config, 'lark-user');
}

function isCredentialSource(value: unknown): value is TriggerUserAuthCredentialSource {
  return (TRIGGER_USER_AUTH_CREDENTIAL_SOURCES as readonly unknown[]).includes(value);
}

function parseCredentialSource(raw: unknown): TriggerUserAuthCredentialSourceConfig {
  if (raw == null) return 'auto';
  if (isCredentialSource(raw)) return raw;
  const field = 'triggerUserAuth.credentialSource';
  const modes = TRIGGER_USER_AUTH_CREDENTIAL_SOURCES.join(' | ');
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TriggerUserAuthConfigError(`${field} must be one of ${modes}, or a per-capability object`);
  }
  const keys = ['default', 'lark-user', 'bytecloud'] as const;
  const entries = Object.keys(raw);
  if (!entries.length) throw new TriggerUserAuthConfigError(`${field} must not be empty`);
  const unknown = entries.find(key => !(keys as readonly string[]).includes(key));
  if (unknown !== undefined) throw new TriggerUserAuthConfigError(`${field} has unknown key: ${unknown}`);
  const result: Exclude<TriggerUserAuthCredentialSourceConfig, string> = {};
  for (const key of keys) {
    if (!Object.hasOwn(raw, key)) continue;
    const value = (raw as Record<string, unknown>)[key];
    if (!isCredentialSource(value)) throw new TriggerUserAuthConfigError(`${field}.${key} must be one of ${modes}`);
    result[key] = value;
  }
  return result;
}

/** Without a capability, return the configured default for legacy callers. */
export function credentialSourceOf(
  config: Pick<TriggerUserAuthConfig, 'credentialSource'> | null | undefined,
  capability?: TriggerUserAuthCredentialSourceCapability,
): TriggerUserAuthCredentialSource {
  const source = config?.credentialSource;
  if (!source || typeof source === 'string') return source ?? 'auto';
  return (capability ? source[capability] : undefined) ?? source.default ?? 'auto';
}

/** Whether this policy governs `tool` right now. */
export function triggerUserAuthApplies(
  config: TriggerUserAuthConfig | null | undefined,
  tool: TriggerUserAuthTool,
): boolean {
  return !!config?.enabled && config.tools.includes(tool);
}

/** Whether a `--mention` handoff from this bot can carry the turn's sender to
 *  a bot on the same machine. Dispatch-only tools can establish this boundary
 *  even when the source bot governs none of its own CLI tools. */
export function delegatesOnMention(
  config: TriggerUserAuthConfig | null | undefined,
): boolean {
  return !!config?.enabled && (config.tools.length > 0 || !!config.dispatchOnly)
    && config.delegateOnMention !== false;
}

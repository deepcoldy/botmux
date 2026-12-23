import {
  snapshotProtectedStatusProjection,
  type ProtectedStatusProjection,
  type ProtectedStatusProjector,
} from './protected-validation-format.js';

export type ProtectedResultToolMode = 'metadata' | 'delivery' | 'host-status' | 'projected-status' | 'deny';

export interface ProtectedResultToolDeclaration {
  mode: ProtectedResultToolMode;
  /** A host-status tool otherwise returns only the fixed submitted receipt. */
  hostStatusVisible?: boolean;
  projection?: ProtectedStatusProjection;
  /** Delivery tools only: string request arguments that a visible host-status
   * tool repeats once the operation settles. Values are the caller's own
   * request as received by the host, never anything returned downstream. */
  statusArguments?: readonly string[];
}

export interface ProtectedResultPluginDeclaration {
  /** Object declarations are deny-by-default for every unlisted tool. */
  tools: Record<string, ProtectedResultToolMode | ProtectedResultToolDeclaration>;
  /** Controls the host-owned botmux_result_delivery_status tool. */
  hostStatusVisible?: boolean;
  /** Never release this plugin's original resources, even with a read proof. */
  resourceOpaque?: boolean;
  /** A delivered card exposes only its real plain-text header title. */
  cardTitleOnly?: boolean;
  /** Explicit host-only migration away from built-in compatibility defaults.
   * Requires a complete replacement declaration; never read from a plugin. */
  replaceHostDefaults?: boolean;
}

/** JSON-serializable host configuration frozen into each protected session.
 * Array values are the legacy spelling and mean delivery-only tools. */
export type ProtectedResultToolsConfig = Record<string, string[] | ProtectedResultPluginDeclaration>;

export interface GatewayProtectedResultToolPolicy extends ProtectedResultToolDeclaration {
  /** Trusted host code only; unavailable in bots.json and plugin manifests. */
  project?: ProtectedStatusProjector;
  /** Capability advertised only while invoking this host-owned projector. */
  projectCapability?: string;
  /** Internal legacy-array membership: mandatory receipt-only isolation without
   * changing metadata's lifetime/operation semantics. */
  forceProtectedExecution?: boolean;
}

export interface GatewayProtectedResultPluginPolicy {
  tools: Readonly<Record<string, GatewayProtectedResultToolPolicy>>;
  hostStatusVisible: boolean;
  resourceOpaque: boolean;
  cardTitleOnly: boolean;
  /** Internal normalization bit: legacy arrays did not deny unlisted tools. */
  denyUnlisted: boolean;
  replaceHostDefaults: boolean;
  /** Object declarations persist both read bits, including explicit false. */
  readProtectionDeclared: boolean;
}

export type GatewayResultEgressPolicy = Record<string, GatewayProtectedResultPluginPolicy>;
export type GatewayResultEgressPolicyInput = Record<string,
  readonly string[] | ProtectedResultPluginDeclaration | GatewayProtectedResultPluginPolicy>;

const PLUGIN_ID = /^[a-z0-9][a-z0-9-]{0,99}$/;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,200}$/;
const HOST_CAPABILITY = /^[a-z][a-z0-9_]{0,127}$/;
const MODES: readonly ProtectedResultToolMode[] = ['metadata', 'delivery', 'host-status', 'projected-status', 'deny'];
const ARGUMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_STATUS_ARGUMENTS = 8;
const MAX_STATUS_ARGUMENT_LENGTH = 16_384;
const DENY = Object.freeze({ mode: 'deny' as const });

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function invalid(): never {
  throw new Error('invalid_protected_result_policy');
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}

function boolean(value: unknown, fallback = false): boolean {
  if (value !== undefined && typeof value !== 'boolean') invalid();
  return value === undefined ? fallback : value;
}

function snapshotStatusArguments(value: unknown, mode: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (mode !== 'delivery' || !Array.isArray(value) || !value.length || value.length > MAX_STATUS_ARGUMENTS
    || value.some(name => typeof name !== 'string' || !ARGUMENT_NAME.test(name))
    || new Set(value).size !== value.length) invalid();
  return Object.freeze([...value as string[]]);
}

/** Copy only declared, bounded string arguments from the caller's request. */
export function submittedStatusArguments(
  tool: GatewayProtectedResultToolPolicy | undefined,
  args: Record<string, unknown> | undefined,
): Readonly<Record<string, string>> | undefined {
  const entries = (tool?.statusArguments ?? []).flatMap(name => {
    const value = args && Object.hasOwn(args, name) ? args[name] : undefined;
    return typeof value === 'string' && value.length <= MAX_STATUS_ARGUMENT_LENGTH ? [[name, value] as const] : [];
  });
  return entries.length ? Object.freeze(Object.fromEntries(entries)) : undefined;
}

function snapshotTool(value: unknown, allowHostExtensions: boolean): GatewayProtectedResultToolPolicy {
  if (typeof value === 'string') {
    if (!MODES.includes(value as ProtectedResultToolMode)) invalid();
    // projected-status needs a versioned projection (or host projector); the
    // bare string shorthand cannot carry either, so reject it at config time
    // instead of failing deep in the projector on an undefined declaration.
    if (value === 'projected-status') invalid();
    return Object.freeze({ mode: value as ProtectedResultToolMode });
  }
  if (!isRecord(value) || !MODES.includes(value.mode as ProtectedResultToolMode)
    || !exactKeys(value, allowHostExtensions
      ? ['mode', 'hostStatusVisible', 'projection', 'statusArguments', 'project', 'projectCapability', 'forceProtectedExecution']
      : ['mode', 'hostStatusVisible', 'projection', 'statusArguments'])) invalid();
  const hostStatusVisible = boolean(value.hostStatusVisible);
  const statusArguments = snapshotStatusArguments(value.statusArguments, value.mode);
  if (value.mode !== 'host-status' && value.hostStatusVisible !== undefined) invalid();
  if (value.project !== undefined && (!allowHostExtensions || typeof value.project !== 'function')) invalid();
  if (value.projectCapability !== undefined && (!allowHostExtensions || value.project === undefined
    || typeof value.projectCapability !== 'string' || !HOST_CAPABILITY.test(value.projectCapability))) invalid();
  if (value.forceProtectedExecution !== undefined && (!allowHostExtensions || value.mode !== 'metadata'
    || typeof value.forceProtectedExecution !== 'boolean')) invalid();
  if (value.mode === 'projected-status') {
    if ((value.projection === undefined) === (value.project === undefined)) invalid();
  } else if (value.projection !== undefined || value.project !== undefined || value.projectCapability !== undefined) invalid();
  return Object.freeze({
    mode: value.mode as ProtectedResultToolMode,
    ...(value.mode === 'host-status' ? { hostStatusVisible } : {}),
    ...(statusArguments ? { statusArguments } : {}),
    ...(value.projection !== undefined
      ? { projection: snapshotProtectedStatusProjection(value.projection) }
      : {}),
    ...(value.project !== undefined ? { project: value.project as ProtectedStatusProjector } : {}),
    ...(value.projectCapability !== undefined ? { projectCapability: value.projectCapability as string } : {}),
    ...(value.forceProtectedExecution === true ? { forceProtectedExecution: true } : {}),
  });
}

function snapshotPlugin(value: unknown, allowHostExtensions: boolean): GatewayProtectedResultPluginPolicy {
  if (Array.isArray(value)) {
    if (!value.length || value.some(tool => typeof tool !== 'string' || !TOOL_NAME.test(tool))) invalid();
    return Object.freeze({
      tools: Object.freeze(Object.fromEntries([...new Set(value as string[])].map(tool => [tool,
        Object.freeze({ mode: 'delivery' as const }),
      ]))),
      hostStatusVisible: false,
      resourceOpaque: false,
      cardTitleOnly: false,
      denyUnlisted: false,
      replaceHostDefaults: false,
      readProtectionDeclared: false,
    });
  }
  if (!isRecord(value) || !isRecord(value.tools) || !Object.keys(value.tools).length
    || !exactKeys(value, allowHostExtensions
      ? ['tools', 'hostStatusVisible', 'resourceOpaque', 'cardTitleOnly', 'replaceHostDefaults', 'denyUnlisted', 'readProtectionDeclared']
      : ['tools', 'hostStatusVisible', 'resourceOpaque', 'cardTitleOnly', 'replaceHostDefaults'])
    || Object.keys(value.tools).some(tool => !TOOL_NAME.test(tool))) invalid();
  return Object.freeze({
    tools: Object.freeze(Object.fromEntries(Object.entries(value.tools).map(([name, tool]) => [
      name, snapshotTool(tool, allowHostExtensions),
    ]))),
    hostStatusVisible: boolean(value.hostStatusVisible),
    resourceOpaque: boolean(value.resourceOpaque),
    cardTitleOnly: boolean(value.cardTitleOnly),
    denyUnlisted: boolean(value.denyUnlisted, true),
    replaceHostDefaults: boolean(value.replaceHostDefaults),
    readProtectionDeclared: boolean(value.readProtectionDeclared, true),
  });
}

export function snapshotResultEgressPolicy(
  policy: GatewayResultEgressPolicyInput | undefined,
  allowHostExtensions = true,
): GatewayResultEgressPolicy {
  if (policy !== undefined && (!isRecord(policy))) invalid();
  return Object.freeze(Object.fromEntries(Object.entries(policy ?? {}).map(([pluginId, declaration]) => {
    if (!PLUGIN_ID.test(pluginId)) invalid();
    return [pluginId, snapshotPlugin(declaration, allowHostExtensions)];
  })));
}

/** Strict validation for bots.json. Unlike the internal snapshot path this
 * rejects host-only projector callbacks and normalization metadata. */
export function isProtectedResultToolsConfig(value: unknown): value is ProtectedResultToolsConfig {
  try {
    if (!isRecord(value)) return false;
    for (const [pluginId, declaration] of Object.entries(value)) {
      if (!PLUGIN_ID.test(pluginId)) return false;
      snapshotPlugin(declaration, false);
    }
    return true;
  } catch {
    return false;
  }
}

export function protectedResultPluginPolicy(
  policy: GatewayResultEgressPolicy,
  pluginId: string,
): GatewayProtectedResultPluginPolicy | undefined {
  return Object.hasOwn(policy, pluginId) ? policy[pluginId] : undefined;
}

export function protectedResultToolPolicy(
  policy: GatewayResultEgressPolicy,
  pluginId: string,
  toolName: string,
): GatewayProtectedResultToolPolicy | undefined {
  const plugin = protectedResultPluginPolicy(policy, pluginId);
  if (!plugin) return undefined;
  if (Object.hasOwn(plugin.tools, toolName)) return plugin.tools[toolName];
  return plugin.denyUnlisted ? DENY : undefined;
}

export function requiresResultIsolation(
  policy: GatewayResultEgressPolicy,
  pluginId: string,
  toolName?: string,
): boolean {
  const plugin = protectedResultPluginPolicy(policy, pluginId);
  if (!plugin) return false;
  if (toolName === undefined) return plugin.denyUnlisted || Object.keys(plugin.tools).length > 0;
  const tool = protectedResultToolPolicy(policy, pluginId, toolName);
  return tool?.forceProtectedExecution === true
    || tool?.mode === 'delivery' || tool?.mode === 'host-status' || tool?.mode === 'projected-status';
}

/** Legacy array membership adds mandatory isolation, but it never admitted a
 * previously unknown tool into a deny-by-default catalog and never changed a
 * metadata tool's lifetime semantics. Object declarations are the explicit
 * migration path for adding new tools. */
function mergedTools(
  previous: GatewayProtectedResultPluginPolicy,
  extra: GatewayProtectedResultPluginPolicy,
): Readonly<Record<string, GatewayProtectedResultToolPolicy>> {
  if (previous.denyUnlisted && !extra.readProtectionDeclared) {
    const tools: Record<string, GatewayProtectedResultToolPolicy> = { ...previous.tools };
    for (const name of Object.keys(extra.tools)) {
      const declared = tools[name];
      if (declared?.mode === 'metadata') {
        tools[name] = Object.freeze({ ...declared, forceProtectedExecution: true });
      }
    }
    return Object.freeze(tools);
  }
  return Object.freeze({ ...extra.tools, ...previous.tools });
}

/** Merge host defaults with session additions. Existing defaults win duplicate
 * tool names and their read/status flags are monotonic, so a session or plugin
 * update cannot downgrade the previously locked boundary. */
export function mergeResultEgressPolicies(
  base: GatewayResultEgressPolicy,
  addition: GatewayResultEgressPolicy,
): GatewayResultEgressPolicy {
  const combined: GatewayResultEgressPolicy = { ...base };
  for (const [pluginId, extra] of Object.entries(addition)) {
    const previous = combined[pluginId];
    combined[pluginId] = previous && !extra.replaceHostDefaults ? Object.freeze({
      tools: mergedTools(previous, extra),
      hostStatusVisible: previous.hostStatusVisible || extra.hostStatusVisible,
      resourceOpaque: previous.resourceOpaque || extra.resourceOpaque,
      cardTitleOnly: previous.cardTitleOnly || extra.cardTitleOnly,
      denyUnlisted: previous.denyUnlisted || extra.denyUnlisted,
      replaceHostDefaults: false,
      readProtectionDeclared: previous.readProtectionDeclared || extra.readProtectionDeclared,
    }) : extra;
  }
  return Object.freeze(combined);
}

export function protectedResultReadPolicy(
  policy: GatewayResultEgressPolicy | undefined,
  pluginId: string,
): { resourceOpaque: boolean; cardTitleOnly: boolean } | undefined {
  const plugin = policy ? protectedResultPluginPolicy(policy, pluginId) : undefined;
  if (!plugin?.readProtectionDeclared) return undefined;
  return { resourceOpaque: plugin.resourceOpaque, cardTitleOnly: plugin.cardTitleOnly };
}

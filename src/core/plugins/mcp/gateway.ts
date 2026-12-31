import { internalTaskExecutionPrincipal, isInternalTaskAuthorityContext, type InternalTaskAuthorityContext, type InternalTaskExecutor, type InternalTaskOrigin } from '../../../services/internal-task-authority.js';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createConnection, type Socket as NetSocket } from 'node:net';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { Duplex } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { BLIND_PROGRAM_CAPABILITY, BLIND_PROGRAM_DELIVERY_ID, clearBlindProgramTurn,
  readBlindProgramTurn, recordBlindProgramTurn } from './blind-program-receipt.js';
import type { ProtectedMcpCallLease, ProtectedMcpCallLifetimeHandler } from './protected-turn-lifetime.js';
import { TRUSTED_RESULT_DELIVERY_ACK_TIMEOUT_MS } from './trusted-result-delivery.js';
import { UriTemplate } from '@modelcontextprotocol/sdk/shared/uriTemplate.js';
import {
  CallToolRequestSchema,
  CompleteRequestSchema,
  CreateMessageRequestSchema,
  ElicitRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListRootsRequestSchema,
  ListToolsRequestSchema,
  LoggingMessageNotificationSchema,
  McpError,
  PromptListChangedNotificationSchema,
  ReadResourceRequestSchema,
  ResourceListChangedNotificationSchema,
  ResourceUpdatedNotificationSchema,
  RootsListChangedNotificationSchema,
  SetLevelRequestSchema,
  SubscribeRequestSchema,
  ToolListChangedNotificationSchema,
  UnsubscribeRequestSchema,
  type ClientCapabilities,
  type ServerCapabilities,
} from '@modelcontextprotocol/sdk/types.js';
import { resolveBotmuxDataDir } from '../../data-dir.js';
import { readGlobalConfig } from '../../../global-config.js';
import { readPluginRegistry } from '../../../services/plugin-registry-store.js';
import { atomicWriteFileSync } from '../../../utils/atomic-write.js';
import { pruneFilesByAge } from '../../../utils/prune-by-age.js';
import { resolveSessionContext } from '../../session-marker.js';
import { normalizePluginIdList } from '../ids.js';
import { pluginHome, pluginRuntimeDir, resolvePluginPath } from '../paths.js';
import { readSessionPluginManifest } from '../session-manifest.js';
import {
  readSessionMcpRuntimeManifest,
  type SessionMcpRuntimeManifest,
} from './session-runtime.js';
import {
  pluginMcpToolTimeoutOptions,
  HOST_READ_ONLY_EXEC_TOOL_NAMES,
  HOST_READ_ONLY_EXEC_TOOL_SCHEMAS,
  isHostReadOnlyExecToolName,
  readOnlyExecToolEnabled,
  type HostReadOnlyExecToolName,
} from './runtime-options.js';
import {
  runBotmuxExtensionRead,
  runBotmuxGhRead,
  runBotmuxGitRead,
  runBotmuxLarkRead,
  type ReadOnlyCommandResult,
  type ReadOnlyExecContext,
} from './host-read-only-exec.js';
import {
  effectiveReadOnlyToolOptions,
  normalizeReadOnlyExtensions,
  type ReadOnlyExtensionConfig,
  type ReadOnlyToolOptions,
} from '../../read-only-tool-options.js';
import { readPluginMcpDescriptor } from './private-store.js';
import type { PluginMcpServer } from '../types.js';
import type { TrustedCaller } from '../../../types.js';
import {
  hasTrustedResultPrincipal,
  hostResultDeliveryId,
  resultAuthorityScope,
  protectedExecutionSubmission,
  protectedResultPluginPolicy,
  protectedResultToolPolicy,
  requiresResultIsolation,
  snapshotResultEgressPolicy,
  type GatewayResultEgressPolicy,
  type GatewayResultEgressPolicyInput,
} from './result-egress-policy.js';
import { PROTECTED_STATUS_PROJECTION_CAPABILITY, projectProtectedStatus } from './protected-validation-format.js';
export type { GatewayResultEgressPolicy, GatewayResultEgressPolicyInput } from './result-egress-policy.js';
import {
  MCP_GATEWAY_REQUIRED_ENV,
  MCP_GATEWAY_SOCKET_ENV,
} from './environment.js';
import { readMcpGatewayAuthToken, sendMcpGatewayHandshake } from './socket-auth.js';
import {
  BOTMUX_HOST_DELIVERY_META_KEY,
  parseTrustedResultDelivery,
  TrustedResultDeliverySerialQueue,
  type TrustedResultDelivery,
  type TrustedResultDeliveryReceipt,
} from './trusted-result-delivery.js';
import {
  appendResourceLinkRefCompanion,
  appendToolLinkRefCompanion,
} from '../../../services/link-ref-presenter.js';
import type {
  LinkRefExtractionStats,
  LinkRefMode,
} from '../../../services/link-ref-types.js';
import {
  PROTECTED_MCP_CHILD_SECRET_FD,
  PROTECTED_MCP_EGRESS_GUARD_CONTAINMENT_PROFILE,
  PROTECTED_MCP_SECRET_FD_ENV,
  protectedMcpRedactedEnvKeys,
  type ProtectedMcpWorkerPolicy,
  type TrustedTurnPrincipal,
} from '../../protected-mcp-capabilities.js';
import { ProtectedSecretClientTransport } from './protected-secret-transport.js';
import { PROTECTED_HTTP_EGRESS_SOCKET_ENV } from '../../protected-http-egress-host.js';
import { approvedReadOnlyTools, assertHostRestrictedMcpRuntime, assertHostReadOnlyMcpRuntimeTree, readOnlyMcpTurnKey, type HostReadOnlyMcpTools } from './read-only-policy.js';
import { HOST_SESSION_READ_TOOL_NAMES, HOST_SESSION_READ_TOOL_SCHEMAS, isHostSessionReadToolName, type HostSessionReadToolName } from './session-read-tools.js';
import { appendOwnerSendSignature } from '../../owner-send-signature.js';
import { isAotBinary, isStandaloneBinary } from '../../self-spawn.js';
import { AOT_EXTERNAL_SERVICE_SUBCOMMAND } from '../external-service-entry.js';
import { ensurePluginServicePreload } from '../supervisor-store.js';

const GATEWAY_VERSION = '1.0.0';
const DOWNSTREAM_INITIALIZE_TIMEOUT_MS = 10_000;

function protectedResultFailure(): McpError {
  return new McpError(ErrorCode.InternalError, 'protected_result_unavailable');
}

export function resolveGatewayEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  startPid: number = process.ppid,
): NodeJS.ProcessEnv {
  const sessionId = resolveSessionContext(
    gatewayDataDir(env),
    env.BOTMUX_SESSION_ID?.trim() || undefined,
    startPid,
    undefined,
    env,
  )?.sessionId.trim();
  return sessionId ? { ...env, BOTMUX_SESSION_ID: sessionId } : env;
}

interface GatewayDescriptor {
  key: string;
  routeName: string;
  pluginId: string;
  server: PluginMcpServer;
  pluginDir: string;
  toolTimeoutMs?: number;
  readOnlyTools?: readonly string[];
}

interface GatewayConnection extends GatewayDescriptor {
  client: Client;
  transport: Transport;
  capabilities: ServerCapabilities;
  uriPrefix: string;
  protectedCapabilityId?: string;
}

interface NamedRoute {
  connection: GatewayConnection;
  originalName: string;
  blindProgram?: boolean;
}

interface ResourceRoute {
  connection: GatewayConnection;
  originalUri: string;
  exposedUri: string;
  template?: UriTemplate;
}

export interface GatewayTrustedTurnIdentity {
  /** Re-resolved by the host provider for this exact live worker on EVERY call. */
  internalTask?: true;
  internalAuthority?: InternalTaskAuthorityContext;
  internalExecution?: InternalTaskExecutor;
  sessionOrigin?: import('../../../services/session-event-scope.js').CapturedSessionOrigin;
  caller?: TrustedCaller;
  turnId?: string;
  identityTurnId?: string;
  dispatchAttempt?: number;
  linkRefMode?: Exclude<LinkRefMode, 'disabled'>;
  protectedMcpContainmentActiveCapabilityIds?: string[];
}

export type GatewayTrustedTurnIdentityProvider = () => GatewayTrustedTurnIdentity | undefined;
/** Host-owned live configuration lookup; the model cannot select or override it. */
export type GatewayOwnerSendSignatureProvider = (pluginId: string) => string | undefined;
export interface GatewayReadOnlyPolicy {
  tools: HostReadOnlyMcpTools;
  /** New bot-level read-only surface. Its presence opts into the host built-ins;
   * every missing category key still defaults to enabled. Legacy restricted
   * gateways that omit this field retain their previous catalog. */
  readOnlyTools?: ReadOnlyToolOptions;
  readOnlyExtensions?: ReadOnlyExtensionConfig[];
  /** Trusted session working directory for relative repository arguments. */
  workspaceDir?: string;
  /** Host-only live permission check. Both dispatch and result release must pass. */
  authorize: (pluginId: string, toolName: string, identity: GatewayTrustedTurnIdentity) => boolean;
  /** Mixed worker's live capability/config check, in addition to its attested grant. */
  authorizeProtected?: (pluginId: string, capabilityId: string, identity: GatewayTrustedTurnIdentity) => boolean;
}
export type GatewayTrustedResultDeliveryHandler = (input: {
  pluginId: string;
  identity: GatewayTrustedTurnIdentity;
  delivery: TrustedResultDelivery;
  /** Host-only check of the frozen call; never a model-supplied capability. */
  assertCurrent?: () => void;
}) => Promise<TrustedResultDeliveryReceipt>;
export const HOST_RESULT_STATUS_TOOL = 'botmux_result_delivery_status';
export interface GatewayResultStatus {
  status: 'not_found' | 'pending' | 'delivered' | 'unknown' | 'aborted';
  deliveryId?: string; chatId?: string; rootMessageId?: string;
  messageIds?: string[]; attachmentCount?: number;
}
export type GatewayTrustedResultStatusHandler = (input: {
  identity: GatewayTrustedTurnIdentity; pluginId: string; deliveryId: string;
}) => Promise<GatewayResultStatus>;
export interface GatewaySubstituteSessionReadCapability {
  /** Substitute-only live execution check; never consults a plugin grant. */
  authorize: (identity: GatewayTrustedTurnIdentity) => boolean;
  handle: (input: {
    tool: HostSessionReadToolName;
    arguments: unknown;
    identity: GatewayTrustedTurnIdentity;
    assertCurrent: () => void;
  }) => Promise<{ text: string; isError?: boolean }>;
}
export type GatewayLinkRefRegistrationHandler = (input: {
  pluginId: string;
  identity: GatewayTrustedTurnIdentity;
  sourceType: 'mcp';
  sourceId: string;
  value: unknown;
}) => Promise<{ companion?: string; stats: Partial<LinkRefExtractionStats> }>;
const BOTMUX_META_RESERVED_PREFIX = 'botmux';
const BOTMUX_TRUSTED_HEADER_PREFIX = 'x-botmux-trusted-';
const BOTMUX_TURN_HEADERS = [
  'x-botmux-turn-id',
  'x-botmux-dispatch-attempt',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function closedExecArguments(raw: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!isRecord(raw)) throw new McpError(ErrorCode.InvalidParams, 'invalid_arguments');
  if (Object.keys(raw).some(key => !allowed.includes(key))) {
    throw new McpError(ErrorCode.InvalidParams, 'invalid_arguments');
  }
  return raw;
}

function execStringArray(value: unknown, optional = false): string[] {
  if (optional && value === undefined) return [];
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new McpError(ErrorCode.InvalidParams, 'invalid_arguments');
  }
  return [...value] as string[];
}

function execString(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new McpError(ErrorCode.InvalidParams, 'invalid_arguments');
  return value;
}

export interface McpGatewayDiagnostic {
  pluginId: string;
  serverName: string;
  status: 'connected' | 'failed';
  transport: PluginMcpServer['transport'];
  error?: string;
  tools?: number;
  prompts?: number;
  resources?: number;
}

export interface McpGatewayDiagnosticsFile {
  schemaVersion: 1;
  sessionId?: string;
  pluginIds: string[];
  generatedAt: string;
  servers: McpGatewayDiagnostic[];
}

interface GatewayInputLifecycle {
  readonly readableEnded?: boolean;
  readonly destroyed?: boolean;
  once(event: 'end' | 'close', listener: () => void): unknown;
}

export function bindGatewayInputLifecycle(
  input: GatewayInputLifecycle,
  closeGateway: () => Promise<void>,
  onError: (error: unknown) => void = () => undefined,
): () => Promise<void> {
  let closing: Promise<void> | undefined;
  const closeOnce = () => {
    closing ??= closeGateway();
    return closing;
  };
  const requestClose = () => { void closeOnce().catch(onError); };

  input.once('end', requestClose);
  input.once('close', requestClose);
  if (input.readableEnded || input.destroyed) queueMicrotask(requestClose);

  return closeOnce;
}

function gatewayPluginIds(env: NodeJS.ProcessEnv = process.env): string[] {
  const sessionId = env.BOTMUX_SESSION_ID?.trim();
  if (sessionId) {
    const manifest = readSessionPluginManifest(sessionId, gatewayDataDir(env));
    if (manifest) return manifest.pluginIds;
  }
  return normalizePluginIdList(readGlobalConfig().plugins) ?? [];
}

function gatewayDataDir(env: NodeJS.ProcessEnv): string {
  return resolveBotmuxDataDir({ env });
}

function gatewayDescriptors(pluginIds: readonly string[]): GatewayDescriptor[] {
  const registry = readPluginRegistry();
  const descriptors: GatewayDescriptor[] = [];
  for (const pluginId of pluginIds) {
    const record = registry.plugins[pluginId];
    if (!record) continue;
    const contribution = record.contributions?.mcp;
    if (!contribution) continue;
    const server = readPluginMcpDescriptor(pluginId, contribution);
    descriptors.push({
      key: pluginId,
      pluginId,
      server,
      pluginDir: pluginRuntimeDir(pluginId),
      routeName: pluginId,
    });
  }
  return descriptors;
}

function snapshotGatewayDescriptors(snapshot: SessionMcpRuntimeManifest): GatewayDescriptor[] {
  return snapshot.entries.map(entry => ({
    key: entry.pluginId,
    routeName: entry.pluginId,
    pluginId: entry.pluginId,
    server: entry.server,
    pluginDir: entry.pluginDir,
    ...(entry.readOnlyTools ? { readOnlyTools: entry.readOnlyTools } : {}),
    ...(entry.toolTimeoutMs === undefined ? {} : { toolTimeoutMs: entry.toolTimeoutMs }),
  }));
}

function resolveGatewayRuntime(
  requestedPluginIds: string[] | undefined,
  env: NodeJS.ProcessEnv,
  readOnly?: GatewayReadOnlyPolicy,
  protectedMcpPolicy?: ProtectedMcpWorkerPolicy,
): { pluginIds: string[]; descriptors: GatewayDescriptor[]; readOnlyTools?: ReadOnlyToolOptions; readOnlyExtensions?: ReadOnlyExtensionConfig[] } {
  if (readOnly) {
    if (requestedPluginIds) throw new Error('host read-only MCP requires a session snapshot');
    const snapshot = env.BOTMUX_SESSION_ID ? readSessionMcpRuntimeManifest(env.BOTMUX_SESSION_ID, gatewayDataDir(env)) : null;
    assertHostRestrictedMcpRuntime(snapshot, readOnly.tools, protectedMcpPolicy);
    for (const entry of snapshot!.entries) assertHostReadOnlyMcpRuntimeTree(entry.pluginId, entry.pluginDir);
    return {
      pluginIds: snapshot!.pluginIds,
      descriptors: snapshotGatewayDescriptors(snapshot!),
      ...(snapshot!.readOnlyTools ? { readOnlyTools: snapshot!.readOnlyTools } : {}),
      ...(snapshot!.readOnlyExtensions ? { readOnlyExtensions: snapshot!.readOnlyExtensions } : {}),
    };
  }
  if (!requestedPluginIds) {
    const sessionId = env.BOTMUX_SESSION_ID?.trim();
    const snapshot = sessionId
      ? readSessionMcpRuntimeManifest(sessionId, gatewayDataDir(env))
      : null;
    if (snapshot) {
      if (snapshot.entries.some(entry => entry.readOnlyTools)) throw new Error('host read-only MCP snapshot requires a restricted gateway');
      return {
        pluginIds: snapshot.pluginIds,
        descriptors: snapshotGatewayDescriptors(snapshot),
      };
    }
  }
  const pluginIds = requestedPluginIds ?? gatewayPluginIds(env);
  return { pluginIds, descriptors: gatewayDescriptors(pluginIds) };
}

function diagnosticsPath(sessionId: string | undefined, dataDir: string): string {
  const safe = sessionId && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionId)
    ? sessionId
    : 'standalone';
  return join(dataDir, 'mcp-gateway', `${safe}.json`);
}

function writeDiagnostics(file: McpGatewayDiagnosticsFile, dataDir: string): void {
  const path = diagnosticsPath(file.sessionId, dataDir);
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  // 诊断快照每会话一个、只写不删；dashboard 只读最新 50 个。写入时顺手回收
  // 7 天前的旧快照（至少保留最新 50 个），避免随会话数无限累积。
  pruneFilesByAge({ dir: dirname(path), suffix: '.json', maxAgeMs: 7 * 24 * 60 * 60_000, retainMin: 50 });
}

export interface McpBunHostRuntime {
  standalone: boolean;
  aot: boolean;
  bun: boolean;
  executable: string;
  /** Preload script that strips the bootstrap-only BUN_BE_BUN switch before
   * plugin code runs. Required on the JIT standalone path, mirroring the
   * plugin service runtime; absent in hermetic resolver tests. */
  preloadPath?: string;
}

export interface ResolvedMcpStdioCommand {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/** A literal "bun" descriptor uses the current Bun host when one exists. JIT
 * standalone binaries expose their embedded Bun CLI through BUN_BE_BUN; AOT has
 * no CLI and enters the same disk-module loader used by external services. On a
 * Node host, preserve PATH resolution so an installed Bun remains sufficient.
 *
 * The JIT standalone switch is bootstrap-only: `--preload` removes it from the
 * plugin process environment, otherwise a nested host command spawned by the
 * MCP server inherits BUN_BE_BUN and the compiled executable is re-entered as
 * Bun CLI instead of botmux. */
export function resolveBunMcpCommand(
  command: string,
  args: string[],
  runtime: McpBunHostRuntime = {
    standalone: isStandaloneBinary(),
    aot: isAotBinary(),
    bun: typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined',
    executable: process.execPath,
  },
): ResolvedMcpStdioCommand {
  if (command !== 'bun') return { command, args };
  if (runtime.standalone && runtime.aot) {
    return { command: runtime.executable, args: [AOT_EXTERNAL_SERVICE_SUBCOMMAND, '--no-dotenv', ...args] };
  }
  if (runtime.standalone) {
    const preloadArgs = runtime.preloadPath ? ['--preload', runtime.preloadPath] : [];
    return { command: runtime.executable, args: [...preloadArgs, ...args], env: { BUN_BE_BUN: '1' } };
  }
  return runtime.bun ? { command: runtime.executable, args } : { command, args };
}

function resolveStdioCommand(descriptor: GatewayDescriptor): ResolvedMcpStdioCommand {
  if (descriptor.server.transport !== 'stdio') throw new Error('not_stdio_server');
  const command = descriptor.server.command.map((part) => {
    if (!part.startsWith('./')) return part;
    const target = resolvePluginPath(descriptor.pluginDir, part, `mcp_command_${descriptor.server.name}`);
    if (!existsSync(target)) throw new Error(`plugin_mcp_command_path_not_found:${descriptor.server.name}:${part}`);
    return target;
  });
  // Provision the bootstrap-stripping preload only on the JIT standalone path
  // that actually injects BUN_BE_BUN; node/PATH-bun/AOT do not need it.
  const runtime: McpBunHostRuntime = {
    standalone: isStandaloneBinary(),
    aot: isAotBinary(),
    bun: typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined',
    executable: process.execPath,
  };
  if (runtime.standalone && !runtime.aot) runtime.preloadPath = ensurePluginServicePreload();
  return resolveBunMcpCommand(command[0], command.slice(1), runtime);
}

function uriPrefix(key: string): string {
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 12);
  return `botmux+${digest}:`;
}

function methodUnsupported(method: string): McpError {
  return new McpError(ErrorCode.MethodNotFound, `No enabled plugin MCP handles ${method}`);
}

async function allPages<T>(
  fetchPage: (cursor?: string) => Promise<Record<string, unknown>>,
  field: string,
): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  const seen = new Set<string>();
  do {
    const page = await fetchPage(cursor);
    const values = page[field];
    if (Array.isArray(values)) out.push(...values as T[]);
    const next = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined;
    if (!next || seen.has(next)) break;
    seen.add(next);
    cursor = next;
  } while (seen.size < 10_000);
  return out;
}

function allocateName(
  candidate: string,
  fallback: string,
  used: Set<string>,
): string {
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  if (!used.has(fallback)) {
    used.add(fallback);
    return fallback;
  }
  let index = 2;
  while (used.has(`${fallback}__${index}`)) index += 1;
  const value = `${fallback}__${index}`;
  used.add(value);
  return value;
}

type ProtectedOperation = { status: 'pending' | 'delivered' | 'failed' | 'unknown'; current?: () => boolean };

function freezeReadOnlyExtensions(input: readonly ReadOnlyExtensionConfig[] | undefined): readonly ReadOnlyExtensionConfig[] {
  const snapshot = normalizeReadOnlyExtensions(input) ?? [];
  for (const extension of snapshot) {
    for (const prefix of Object.values(extension.commands)) Object.freeze(prefix);
    Object.freeze(extension.commands);
    Object.freeze(extension);
  }
  return Object.freeze(snapshot);
}

export class PluginMcpGateway {
  readonly server: Server;
  private readonly env: NodeJS.ProcessEnv;
  private readonly trustedTurnIdentity?: GatewayTrustedTurnIdentityProvider;
  private readonly refreshTrustedTurnIdentity?: () => Promise<GatewayTrustedTurnIdentity | undefined>;
  private readonly trustedResultDelivery?: GatewayTrustedResultDeliveryHandler;
  private readonly trustedResultStatus?: GatewayTrustedResultStatusHandler;
  private readonly protectedCallLifetime?: ProtectedMcpCallLifetimeHandler;
  private readonly observeScheduledHandoffUnknown?: (identity: GatewayTrustedTurnIdentity | undefined) => void;
  private readonly protectedResultDeliveryAvailable?: () => boolean;
  private readonly resultEgressPolicy: GatewayResultEgressPolicy;
  private readonly linkRefRegistration?: GatewayLinkRefRegistrationHandler;
  private readonly requestProtectedSecretChannel?: (capabilityId: string) => Promise<Duplex>;
  private readonly protectedMcpPolicy?: ProtectedMcpWorkerPolicy;
  private readonly protectedEgressSocketPath?: string;
  private readonly ownerSendSignature?: GatewayOwnerSendSignatureProvider;
  private readonly readOnly?: GatewayReadOnlyPolicy;
  private readonly substituteSessionRead?: GatewaySubstituteSessionReadCapability;
  private readonly readOnlyOptions: ReadOnlyToolOptions;
  private readonly readOnlyExtensions: readonly ReadOnlyExtensionConfig[];
  private readonly readOnlyExecOffered: boolean;
  private readonly pluginIds: string[];
  private readonly descriptors: GatewayDescriptor[];
  private readonly diagnostics: McpGatewayDiagnostic[] = [];
  private connections: GatewayConnection[] = [];
  private initializePromise?: Promise<void>;
  private toolRoutes = new Map<string, NamedRoute>();
  private promptRoutes = new Map<string, NamedRoute>();
  private resourceRoutes = new Map<string, ResourceRoute>();
  private resourceTemplateRoutes: ResourceRoute[] = [];
  private readonly toolCallIdentity = new AsyncLocalStorage<{ identity?: GatewayTrustedTurnIdentity }>();
  private readonly trustedResultDeliveryQueue = new TrustedResultDeliverySerialQueue();
  // Status-only, per authenticated caller; never retain result bodies here.
  // A restarted gateway reports unknown rather than manufacturing pending.
  private readonly protectedOperations = new Map<string, ProtectedOperation>();
  private readonly detachedResults = new Set<Promise<unknown>>();

  private protectedOperationKey(pluginId: string, identity: GatewayTrustedTurnIdentity): string {
    return JSON.stringify([pluginId, this.env.BOTMUX_SESSION_ID, identity.caller?.requestLarkAppId,
      identity.caller?.requestUserUnionId]);
  }

  constructor(
    pluginIds?: string[],
    env: NodeJS.ProcessEnv = process.env,
    opts: {
      trustedTurnIdentity?: GatewayTrustedTurnIdentityProvider;
      refreshTrustedTurnIdentity?: () => Promise<GatewayTrustedTurnIdentity | undefined>;
      trustedResultDelivery?: GatewayTrustedResultDeliveryHandler;
      trustedResultStatus?: GatewayTrustedResultStatusHandler;
      protectedCallLifetime?: ProtectedMcpCallLifetimeHandler;
      /** Observe only a scheduled handoff that could not reach the worker. */
      observeScheduledHandoffUnknown?: (identity: GatewayTrustedTurnIdentity | undefined) => void;
      protectedResultDeliveryAvailable?: () => boolean;
      resultEgressPolicy?: GatewayResultEgressPolicyInput;
      linkRefRegistration?: GatewayLinkRefRegistrationHandler;
      requestProtectedSecretChannel?: (capabilityId: string) => Promise<Duplex>;
      protectedMcpPolicy?: ProtectedMcpWorkerPolicy;
      protectedEgressSocketPath?: string;
      ownerSendSignature?: GatewayOwnerSendSignatureProvider;
      readOnly?: GatewayReadOnlyPolicy;
      substituteSessionRead?: GatewaySubstituteSessionReadCapability;
    } = {},
  ) {
    this.env = env;
    this.readOnly = opts.readOnly;
    this.substituteSessionRead = opts.readOnly ? opts.substituteSessionRead : undefined;
    this.resultEgressPolicy = snapshotResultEgressPolicy(opts.resultEgressPolicy);
    this.trustedTurnIdentity = opts.trustedTurnIdentity;
    this.refreshTrustedTurnIdentity = opts.refreshTrustedTurnIdentity;
    this.trustedResultDelivery = opts.readOnly ? undefined : opts.trustedResultDelivery;
    this.trustedResultStatus = opts.readOnly ? undefined : opts.trustedResultStatus;
    this.protectedCallLifetime = opts.readOnly ? undefined : opts.protectedCallLifetime;
    this.observeScheduledHandoffUnknown = opts.observeScheduledHandoffUnknown;
    this.protectedResultDeliveryAvailable = opts.protectedResultDeliveryAvailable;
    this.linkRefRegistration = opts.linkRefRegistration;
    this.requestProtectedSecretChannel = opts.requestProtectedSecretChannel;
    this.protectedMcpPolicy = opts.protectedMcpPolicy;
    this.protectedEgressSocketPath = opts.protectedEgressSocketPath;
    this.ownerSendSignature = opts.readOnly ? undefined : opts.ownerSendSignature;
    const runtime = resolveGatewayRuntime(pluginIds, env, opts.readOnly, opts.protectedMcpPolicy);
    this.readOnlyOptions = effectiveReadOnlyToolOptions(opts.readOnly?.readOnlyTools ?? runtime.readOnlyTools);
    this.readOnlyExtensions = freezeReadOnlyExtensions(opts.readOnly?.readOnlyExtensions ?? runtime.readOnlyExtensions);
    this.readOnlyExecOffered = opts.readOnly?.readOnlyTools !== undefined;
    this.pluginIds = runtime.pluginIds;
    this.descriptors = runtime.descriptors;
    this.server = new Server(
      { name: 'botmux', version: GATEWAY_VERSION },
      {
        capabilities: opts.readOnly ? { tools: { listChanged: true } } : {
          tools: { listChanged: true },
          resources: { subscribe: true, listChanged: true },
          prompts: { listChanged: true },
          completions: {},
          logging: {},
        },
        instructions: 'Aggregates MCP servers contributed by the plugins enabled for this Botmux session.',
      },
    );
    this.registerHandlers();
    this.server.oninitialized = () => { void this.ensureInitialized(); };
    this.server.onclose = () => { void this.closeAfterDetachedResults(); };
  }

  async connect(transport: Transport): Promise<void> {
    await this.server.connect(transport);
  }

  async close(): Promise<void> {
    await this.closeDownstreams();
    await this.server.close();
  }

  /** Losing the CLI relay does not revoke a result already owned by the
   * host turn. Explicit worker shutdown still calls close directly. */
  async closeAfterDetachedResults(): Promise<void> {
    await Promise.allSettled(this.detachedResults);
    await this.closeDownstreams();
  }

  private async closeDownstreams(): Promise<void> {
    if (this.initializePromise) await this.initializePromise.catch(() => undefined);
    const connections = this.connections;
    this.connections = [];
    await Promise.allSettled(connections.map(connection => connection.client.close()));
  }

  private persistDiagnostics(): void {
    try {
      writeDiagnostics({
        schemaVersion: 1,
        sessionId: this.env.BOTMUX_SESSION_ID?.trim() || undefined,
        pluginIds: this.pluginIds,
        generatedAt: new Date().toISOString(),
        servers: this.diagnostics,
      }, gatewayDataDir(this.env));
    } catch (error) {
      process.stderr.write(
        `[botmux-mcp] diagnostics write skipped: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }

  private ensureInitialized(): Promise<void> {
    if (!this.initializePromise) this.initializePromise = this.initializeDownstreams();
    return this.initializePromise;
  }

  private provisionedProtectedCapability(pluginId: string, capabilityId: string | undefined) {
    if (!capabilityId) return undefined;
    return this.protectedMcpPolicy?.capabilities.find(capability => (
      capability.id === capabilityId
      && capability.allowedPluginIds.includes(pluginId)
    ));
  }

  private async initializeDownstreams(): Promise<void> {
    const { tasks: _tasks, ...clientCapabilities } = this.server.getClientCapabilities() ?? {};
    const settled = await Promise.all(this.descriptors.map(descriptor => this.connectDownstream(descriptor, clientCapabilities)));
    this.connections = settled.filter((value): value is GatewayConnection => value !== null);
    this.persistDiagnostics();
  }

  private async connectDownstream(
    descriptor: GatewayDescriptor,
    clientCapabilities: ClientCapabilities,
  ): Promise<GatewayConnection | null> {
    let transport: Transport;
    const isolated = requiresResultIsolation(this.resultEgressPolicy, descriptor.pluginId);
    let activeProtectedCapabilityId: string | undefined;
    try {
      if (descriptor.server.transport === 'stdio') {
        const resolved = resolveStdioCommand(descriptor);
        const downstreamEnv: Record<string, string> = {
          ...getDefaultEnvironment(),
          ...descriptor.server.env,
          BOTMUX_PLUGIN_ID: descriptor.pluginId,
          BOTMUX_PLUGIN_DIR: descriptor.pluginDir,
          BOTMUX_PLUGIN_HOME: pluginHome(descriptor.pluginId),
          ...(resolved.env ?? {}),
          ...(this.env.BOTMUX_SESSION_ID ? { BOTMUX_SESSION_ID: this.env.BOTMUX_SESSION_ID } : {}),
          ...(descriptor.server.protectedEgressPolicy
            && this.protectedEgressSocketPath
            ? { [PROTECTED_HTTP_EGRESS_SOCKET_ENV]: this.protectedEgressSocketPath }
            : {}),
        };
        for (const key of protectedMcpRedactedEnvKeys(this.protectedMcpPolicy)) {
          delete downstreamEnv[key];
        }
        const parameters = {
          command: resolved.command,
          args: resolved.args,
          cwd: descriptor.pluginDir,
          env: downstreamEnv,
          stderr: isolated ? 'ignore' : 'inherit',
        } as const;
        const protectedCapability = this.provisionedProtectedCapability(
          descriptor.pluginId,
          descriptor.server.protectedCapability,
        );
        let protectedSecretChannel: Duplex | undefined;
        if (this.readOnly && !descriptor.readOnlyTools && (!protectedCapability
          || (protectedCapability.containmentProfile === PROTECTED_MCP_EGRESS_GUARD_CONTAINMENT_PROFILE && !this.protectedEgressSocketPath))) {
          throw new Error('host protected MCP capability or egress guard unavailable');
        }
        if (protectedCapability && this.requestProtectedSecretChannel) {
          try {
            protectedSecretChannel = await this.requestProtectedSecretChannel(protectedCapability.id);
          } catch {
            // Ordinary gateways retain the unprivileged startup fallback;
            // restricted gateways reject this protected connection below.
          }
        }
        if (this.readOnly && !descriptor.readOnlyTools && !protectedSecretChannel) {
          throw new Error('host protected MCP secret channel unavailable');
        }
        if (protectedCapability && protectedSecretChannel) {
          activeProtectedCapabilityId = protectedCapability.id;
          transport = new ProtectedSecretClientTransport({
              ...parameters,
              env: {
                ...parameters.env,
                [PROTECTED_MCP_SECRET_FD_ENV]: String(PROTECTED_MCP_CHILD_SECRET_FD),
              },
              requestSecretChannel: async () => protectedSecretChannel,
            });
        } else {
          transport = new StdioClientTransport(parameters);
        }
      } else {
        const staticHeaders = descriptor.server.headers;
        transport = new StreamableHTTPClientTransport(new URL(descriptor.server.url), {
          requestInit: staticHeaders ? { headers: staticHeaders } : undefined,
          fetch: (input, init) => fetch(input, {
            ...init,
            headers: this.httpHeaders(init?.headers, staticHeaders),
          }),
        });
      }

      const client = new Client(
        { name: `botmux/${descriptor.key}`, version: GATEWAY_VERSION },
        {
          capabilities: this.readOnly || isolated ? {} : clientCapabilities,
          ...(isolated ? {} : { listChanged: {
            tools: { onChanged: async () => { this.toolRoutes.clear(); await this.server.sendToolListChanged(); } },
            ...(this.readOnly ? {} : { prompts: { onChanged: async () => { this.promptRoutes.clear(); await this.server.sendPromptListChanged(); } },
            resources: {
              onChanged: async () => {
                this.resourceRoutes.clear();
                this.resourceTemplateRoutes = [];
                await this.server.sendResourceListChanged();
              },
            } }),
          } }),
        },
      );
      if (!this.readOnly && !isolated) {
        this.registerReverseHandlers(client, clientCapabilities);
        client.setNotificationHandler(LoggingMessageNotificationSchema, notification => this.server.sendLoggingMessage(notification.params));
        client.setNotificationHandler(ResourceUpdatedNotificationSchema, async (notification) => {
          const mapped = this.mapDownstreamUri(descriptor.key, notification.params.uri);
          await this.server.sendResourceUpdated({ ...notification.params, uri: mapped });
        });
        client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
          this.toolRoutes.clear();
          await this.server.sendToolListChanged();
        });
        client.setNotificationHandler(PromptListChangedNotificationSchema, async () => {
          this.promptRoutes.clear();
          await this.server.sendPromptListChanged();
        });
        client.setNotificationHandler(ResourceListChangedNotificationSchema, async () => {
          this.resourceRoutes.clear();
          this.resourceTemplateRoutes = [];
          await this.server.sendResourceListChanged();
        });
      }
      await client.connect(transport, { timeout: DOWNSTREAM_INITIALIZE_TIMEOUT_MS });
      const connection: GatewayConnection = {
        ...descriptor,
        client,
        transport,
        capabilities: client.getServerCapabilities() ?? {},
        uriPrefix: uriPrefix(descriptor.key),
        ...(activeProtectedCapabilityId ? { protectedCapabilityId: activeProtectedCapabilityId } : {}),
      };
      this.diagnostics.push({
        pluginId: descriptor.pluginId,
        serverName: descriptor.server.name,
        status: 'connected',
        transport: descriptor.server.transport,
      });
      return connection;
    } catch (err) {
      this.diagnostics.push({
        pluginId: descriptor.pluginId,
        serverName: descriptor.server.name,
        status: 'failed',
        transport: descriptor.server.transport,
        error: isolated ? 'protected_result_connection_failed' : err instanceof Error ? err.message : String(err),
      });
      process.stderr.write(`[botmux-mcp] ${descriptor.key} failed: ${isolated ? 'protected_result_connection_failed' : err instanceof Error ? err.message : String(err)}\n`);
      return null;
    }
  }

  private registerReverseHandlers(client: Client, capabilities: ClientCapabilities): void {
    if (capabilities.sampling) {
      client.setRequestHandler(CreateMessageRequestSchema, request => this.server.createMessage(request.params));
    }
    if (capabilities.elicitation) {
      client.setRequestHandler(ElicitRequestSchema, request => this.server.elicitInput(request.params));
    }
    if (capabilities.roots) {
      client.setRequestHandler(ListRootsRequestSchema, request => this.server.listRoots(request.params));
    }
  }

  private withOwnerSendSignature<T extends { name: string; arguments?: Record<string, unknown> }>(route: NamedRoute, params: T): T {
    const pluginToolName = `${route.connection.pluginId.replace(/[^A-Za-z0-9_]/g, '_')}_send_message`;
    if (!this.ownerSendSignature || (route.originalName !== 'send_message' && route.originalName !== pluginToolName)) return params;
    const args = params.arguments;
    if (!isRecord(args) || typeof args.text !== 'string') return params;
    const signature = this.ownerSendSignature(route.connection.pluginId);
    const text = appendOwnerSendSignature(args.text, signature);
    if (text === args.text) return params;
    return { ...params, arguments: { ...args, text } };
  }

  private requestOptions(
    request: { params?: { _meta?: { progressToken?: string | number } } },
    extra: { signal: AbortSignal },
    timeout?: number,
    suppressProgress = false,
  ) {
    const token = request.params?._meta?.progressToken;
    return {
      signal: extra.signal,
      resetTimeoutOnProgress: true,
      ...pluginMcpToolTimeoutOptions(timeout),
      ...(token === undefined || this.readOnly || suppressProgress ? {} : {
        onprogress: (progress: { progress: number; total?: number; message?: string }) => {
          void this.server.notification({ method: 'notifications/progress', params: { progressToken: token, ...progress } });
        },
      }),
    };
  }

  private internalPrincipal(identity: GatewayTrustedTurnIdentity | undefined): InternalTaskOrigin | undefined {
    if (!identity?.internalAuthority) {
      if (identity?.internalTask || identity?.internalExecution) throw new McpError(ErrorCode.InvalidRequest, 'internal_task_authority_unverified');
      return undefined;
    }
    const context = identity.internalAuthority, execution = identity.internalExecution;
    if (!isInternalTaskAuthorityContext(context) || context.status === 'blocked' || !execution
      || context.expiresAt <= Date.now() || context.executor.sessionId !== this.env.BOTMUX_SESSION_ID
      || context.executor.sessionId !== execution.sessionId || context.executor.appId !== execution.appId
      || context.executor.turnId !== identity.turnId || context.executor.turnId !== execution.turnId
      || context.executor.workerGeneration !== execution.workerGeneration) {
      throw new McpError(ErrorCode.InvalidRequest, 'internal_task_authority_unverified');
    }
    if (context.status === 'independent_remote') return undefined;
    const principal = internalTaskExecutionPrincipal(context, execution);
    if (!principal) throw new McpError(ErrorCode.InvalidRequest, 'internal_task_authority_unverified');
    return principal;
  }

  private trustedTurnMeta(identity: GatewayTrustedTurnIdentity | undefined, projectionCapability?: string): Record<string, unknown> | undefined {
    const caller = identity?.caller;
    if (identity?.internalTask || identity?.internalAuthority || identity?.internalExecution) {
      const principal = this.internalPrincipal(identity);
      const context = structuredClone(identity.internalAuthority!);
      // Email is reserved to protected grants, not every local plugin's metadata.
      if (context.status === 'verified') delete context.origin.verifiedEmail;
      return {
        source: 'internal_task', senderType: 'internal',
        // Explicit provenance requires the internal-authority aware adapter;
        // legacy access-manager must not be trusted to enforce this marker.
        ...(principal ? { requestLarkAppId: principal.appId, requestUserOpenId: principal.userOpenId,
          ...(principal.userUnionId ? { requestUserUnionId: principal.userUnionId } : {}) } : {}),
        internalTask: context, turnId: identity.turnId, sessionId: this.env.BOTMUX_SESSION_ID,
      };
    }
    if (!caller && !identity?.turnId) return undefined;
    const protectedStatusAvailable = !!this.trustedResultStatus && this.protectedResultDeliveryAvailable?.() === true;
    const hostCapabilities = this.trustedResultDelivery
      ? ['result_delivery_v1',
        ...(protectedStatusAvailable ? ['result_delivery_receipt_only_v1'] : []),
        // Projection capabilities are tool-specific so legacy and generic
        // sessions can coexist behind one plugin version.
        ...(protectedStatusAvailable && projectionCapability ? [projectionCapability] : [])]
      : [];
    return {
      ...(caller?.requestUserOpenId ? { requestUserOpenId: caller.requestUserOpenId } : {}),
      ...(caller?.requestUserUnionId ? { requestUserUnionId: caller.requestUserUnionId } : {}),
      ...(caller?.requestLarkAppId ? { requestLarkAppId: caller.requestLarkAppId } : {}),
      // Provenance travels with the identity so a plugin can tell "a human just
      // asked" from "a scheduled task is running as them". Deliberately NOT
      // mirrored into the `x-botmux-trusted-*` HTTP headers: those go to every
      // HTTP-transport MCP server, and widening what they carry widens what an
      // unrelated (possibly remote) plugin learns about the caller.
      ...(caller?.source ? { source: caller.source } : {}),
      ...(caller?.source === 'failed_turn_recovery' && caller.failedTurnOrigin
        && (!identity?.identityTurnId || identity.identityTurnId === identity.turnId)
        ? { failedTurnOrigin: { messageId: caller.failedTurnOrigin.messageId, chatId: caller.failedTurnOrigin.chatId } } : {}),
      ...(caller?.taskId ? { taskId: caller.taskId } : {}),
      // Whether a human or a bot opened this turn. Same local-only rule as the
      // two fields above: a plugin that maps the caller onto real access needs
      // it, an unrelated HTTP-transport server does not.
      ...(caller?.senderType ? { senderType: caller.senderType } : {}),
      ...(caller?.senderType === 'bot' && caller.observedByListener && !caller.source
        && /^bmx-recovery-[a-z0-9]+$/.test(identity?.turnId ?? '')
        && /^om_[A-Za-z0-9_-]+$/.test(caller.listenerSourceMessageId ?? '')
        ? { listenerSourceMessageId: caller.listenerSourceMessageId } : {}),
      // Project the public continuation fields even for persisted callers from
      // older workers; verified email belongs only to protected grants.
      ...(caller?.taskContinuation ? { taskContinuation: {
        appId: caller.taskContinuation.appId,
        openId: caller.taskContinuation.openId,
        ...(caller.taskContinuation.unionId ? { unionId: caller.taskContinuation.unionId } : {}),
        sourceSessionId: caller.taskContinuation.sourceSessionId,
        sourceTurnId: caller.taskContinuation.sourceTurnId,
      } } : {}),
      ...(identity?.turnId ? { turnId: identity.turnId } : {}),
      ...(this.env.BOTMUX_SESSION_ID ? { sessionId: this.env.BOTMUX_SESSION_ID } : {}),
      ...(identity?.dispatchAttempt !== undefined ? { dispatchAttempt: identity.dispatchAttempt } : {}),
      ...(hostCapabilities.length > 0 ? { hostCapabilities } : {}),
    };
  }

  private protectedTurnGrant(
    connection: GatewayConnection,
    identity: GatewayTrustedTurnIdentity | undefined,
  ): { principal?: TrustedTurnPrincipal; capabilities: string[] } | undefined {
    const server = connection.server;
    if (server.transport !== 'stdio'
      || !server.protectedCapability
      || connection.protectedCapabilityId !== server.protectedCapability
      || !identity?.protectedMcpContainmentActiveCapabilityIds?.includes(server.protectedCapability)) {
      return undefined;
    }
    const capability = this.provisionedProtectedCapability(
      connection.pluginId,
      server.protectedCapability,
    );
    if (!capability) return undefined;
    if (capability.principal !== 'verified-human-email') {
      return { capabilities: [capability.id] };
    }

    if (identity.internalTask || identity.internalAuthority || identity.internalExecution) {
      const principal = this.internalPrincipal(identity);
      if (!principal?.verifiedEmail) return undefined;
      return { principal: { type: 'human', openId: principal.userOpenId,
        ...(principal.userUnionId ? { unionId: principal.userUnionId } : {}),
        verifiedEmail: principal.verifiedEmail, appId: principal.appId, turnId: identity.turnId!,
        ...(identity.dispatchAttempt !== undefined ? { dispatchAttempt: identity.dispatchAttempt } : {}),
      }, capabilities: [capability.id] };
    }
    const caller = identity.caller;
    const actorBoundToEnvelope = !identity.identityTurnId
      || identity.identityTurnId === identity.turnId;
    if (!actorBoundToEnvelope
      || !identity.turnId
      || caller?.senderType !== 'user'
      || caller.source !== undefined
      || !caller.verifiedEmail
      || !caller.requestLarkAppId) return undefined;
    return {
      principal: {
        type: 'human',
        ...(caller.requestUserOpenId ? { openId: caller.requestUserOpenId } : {}),
        ...(caller.requestUserUnionId ? { unionId: caller.requestUserUnionId } : {}),
        verifiedEmail: caller.verifiedEmail,
        appId: caller.requestLarkAppId,
        turnId: identity.turnId,
        ...(identity.dispatchAttempt !== undefined ? { dispatchAttempt: identity.dispatchAttempt } : {}),
      },
      capabilities: [capability.id],
    };
  }

  private withTrustedTurnMeta<T extends { _meta?: Record<string, unknown> }>(
    params: T,
    identity: GatewayTrustedTurnIdentity | undefined,
    connection: GatewayConnection,
    projectionCapability?: string,
  ): T {
    // Invalid internal work is denied even for ordinary/unprotected tools; never
    // fall back to the immediate bot's owner, session owner or last human.
    if (identity?.internalTask || identity?.internalAuthority || identity?.internalExecution) this.internalPrincipal(identity);
    // Host-attested caller metadata is local-only. In particular,
    // taskContinuation carries the source human and exact source turn; putting
    // it in a streamable-http JSON-RPC _meta would disclose that authority to an
    // unrelated remote server even though the trusted HTTP headers are clean.
    const trusted = connection.server.transport === 'stdio'
      ? this.trustedTurnMeta(identity, projectionCapability)
      : undefined;
    const grant = this.protectedTurnGrant(connection, identity);
    const cleanedMeta = Object.fromEntries(
      Object.entries(params._meta ?? {})
        .filter(([key]) => !key.toLowerCase().startsWith(BOTMUX_META_RESERVED_PREFIX)),
    );
    if (!trusted && !grant) {
      return Object.keys(cleanedMeta).length > 0
        ? { ...params, _meta: cleanedMeta }
        : { ...params, _meta: undefined };
    }
    return {
      ...params,
      _meta: {
        ...cleanedMeta,
        ...(trusted ? { botmuxTrustedCaller: trusted } : {}),
        ...(grant?.principal ? { botmuxTrustedPrincipal: grant.principal } : {}),
        ...(grant ? { botmuxGrantedCapabilities: grant.capabilities } : {}),
      },
    };
  }

  private httpHeaders(
    initHeaders: HeadersInit | undefined,
    staticHeaders: Record<string, string> | undefined,
  ): Headers {
    const headers = new Headers(staticHeaders);
    if (initHeaders) {
      new Headers(initHeaders).forEach((value, key) => headers.set(key, value));
    }
    for (const key of Array.from(headers.keys())) {
      const lower = key.toLowerCase();
      if (lower.startsWith(BOTMUX_TRUSTED_HEADER_PREFIX) || (BOTMUX_TURN_HEADERS as readonly string[]).includes(lower)) {
        headers.delete(key);
      }
    }
    const activeToolCall = this.toolCallIdentity.getStore();
    const identity = activeToolCall ? activeToolCall.identity : this.trustedTurnIdentity?.();
    // Local delegation proof and original principal are not HTTP credentials.
    // Remote MCP servers must use their own explicitly configured authentication.
    if (identity?.internalTask || identity?.internalAuthority || identity?.internalExecution) this.internalPrincipal(identity);
    const trusted = identity?.internalTask || identity?.internalAuthority || identity?.internalExecution ? undefined : this.trustedTurnMeta(identity);
    if (trusted?.requestUserOpenId) headers.set('x-botmux-trusted-open-id', String(trusted.requestUserOpenId));
    if (trusted?.requestUserUnionId) headers.set('x-botmux-trusted-union-id', String(trusted.requestUserUnionId));
    if (trusted?.requestLarkAppId) headers.set('x-botmux-trusted-app-id', String(trusted.requestLarkAppId));
    if (trusted?.turnId) headers.set('x-botmux-turn-id', String(trusted.turnId));
    if (trusted?.dispatchAttempt !== undefined) headers.set('x-botmux-dispatch-attempt', String(trusted.dispatchAttempt));
    return headers;
  }

  private capable(capability: keyof ServerCapabilities): GatewayConnection[] {
    return this.connections.filter(connection => connection.capabilities[capability] !== undefined
      && (capability === 'tools' || !requiresResultIsolation(this.resultEgressPolicy, connection.pluginId)));
  }

  private async refreshTools(): Promise<any[]> {
    await this.ensureInitialized();
    const entries: Array<{ connection: GatewayConnection; tool: any }> = [];
    for (const connection of this.capable('tools')) {
      try {
        const tools = await allPages<any>(cursor => connection.client.listTools(cursor ? { cursor } : {}) as any, 'tools');
        entries.push(...tools.filter(tool => !this.readOnly || !connection.readOnlyTools || (this.readOnlyOptions.extensionsRead
          && connection.readOnlyTools.includes(tool.name)
          && approvedReadOnlyTools(this.readOnly.tools, connection.pluginId).includes(tool.name))).map(tool => ({ connection, tool })));
        const diagnostic = this.diagnostics.find(item => item.status === 'connected' && item.pluginId === connection.pluginId && item.serverName === connection.server.name);
        if (diagnostic) diagnostic.tools = tools.length;
      } catch (err) {
        process.stderr.write(`[botmux-mcp] ${connection.key} tools/list failed: ${requiresResultIsolation(this.resultEgressPolicy, connection.pluginId) ? 'protected_result_catalog_failed' : err instanceof Error ? err.message : String(err)}\n`);
      }
    }
    const counts = new Map<string, number>();
    for (const { tool } of entries) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1);
    const used = new Set<string>([
      ...(this.trustedResultStatus ? [HOST_RESULT_STATUS_TOOL] : []),
      // Host names stay reserved even when their category is disabled, so an
      // administrator plugin can never impersonate a rejected built-in call.
      ...(this.readOnly ? HOST_SESSION_READ_TOOL_NAMES : []),
      ...(this.readOnlyExecOffered ? HOST_READ_ONLY_EXEC_TOOL_NAMES : []),
    ]);
    this.toolRoutes.clear();
    const exposed = entries.map(({ connection, tool }) => {
      const candidate = counts.get(tool.name) === 1 ? tool.name : `${connection.routeName}__${tool.name}`;
      const name = allocateName(candidate, `${connection.pluginId}__${connection.server.name}__${tool.name}`, used);
      this.toolRoutes.set(name, { connection, originalName: tool.name,
        blindProgram: connection.pluginId === 'data-mcp'
          && ['deliver_query_result_for_user', 'continue_query_result_for_user'].includes(tool.name)
          && Object.hasOwn(tool.inputSchema?.properties ?? {}, 'analysis_program') });
      return name === tool.name ? tool : { ...tool, name };
    });
    this.persistDiagnostics();
    if (this.trustedResultStatus) exposed.push({
      name: HOST_RESULT_STATUS_TOOL,
      description: 'Acknowledge protected delivery for the trusted human/application/session with a fixed submitted receipt. Never exposes delivery state, IDs, counts, bodies, resource keys or paths, and never resends or queries data.',
      inputSchema: { type: 'object', properties: {
        plugin_id: { type: 'string', minLength: 1, maxLength: 100 },
        delivery_id: { type: 'string', minLength: 8, maxLength: 128 },
      }, required: ['plugin_id', 'delivery_id'], additionalProperties: false },
    });
    if (this.substituteSessionRead && this.readOnlyOptions.chatHistory) exposed.push(...HOST_SESSION_READ_TOOL_SCHEMAS);
    if (this.readOnlyExecOffered) {
      exposed.push(...HOST_READ_ONLY_EXEC_TOOL_SCHEMAS.filter(schema =>
        readOnlyExecToolEnabled(schema.name, this.readOnlyOptions)));
    }
    return exposed;
  }

  private async refreshPrompts(): Promise<any[]> {
    await this.ensureInitialized();
    const entries: Array<{ connection: GatewayConnection; prompt: any }> = [];
    for (const connection of this.capable('prompts')) {
      try {
        const prompts = await allPages<any>(cursor => connection.client.listPrompts(cursor ? { cursor } : {}) as any, 'prompts');
        entries.push(...prompts.map(prompt => ({ connection, prompt })));
        const diagnostic = this.diagnostics.find(item => item.status === 'connected' && item.pluginId === connection.pluginId && item.serverName === connection.server.name);
        if (diagnostic) diagnostic.prompts = prompts.length;
      } catch (err) {
        process.stderr.write(`[botmux-mcp] ${connection.key} prompts/list failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
    const counts = new Map<string, number>();
    for (const { prompt } of entries) counts.set(prompt.name, (counts.get(prompt.name) ?? 0) + 1);
    const used = new Set<string>();
    this.promptRoutes.clear();
    return entries.map(({ connection, prompt }) => {
      const candidate = counts.get(prompt.name) === 1 ? prompt.name : `${connection.routeName}__${prompt.name}`;
      const name = allocateName(candidate, `${connection.pluginId}__${connection.server.name}__${prompt.name}`, used);
      this.promptRoutes.set(name, { connection, originalName: prompt.name });
      return name === prompt.name ? prompt : { ...prompt, name };
    });
  }

  private async refreshResources(): Promise<{ resources: any[]; resourceTemplates: any[] }> {
    await this.ensureInitialized();
    const resources: Array<{ connection: GatewayConnection; value: any }> = [];
    const templates: Array<{ connection: GatewayConnection; value: any }> = [];
    for (const connection of this.capable('resources')) {
      try {
        const listed = await allPages<any>(cursor => connection.client.listResources(cursor ? { cursor } : {}) as any, 'resources');
        const listedTemplates = await allPages<any>(cursor => connection.client.listResourceTemplates(cursor ? { cursor } : {}) as any, 'resourceTemplates');
        resources.push(...listed.map(value => ({ connection, value })));
        templates.push(...listedTemplates.map(value => ({ connection, value })));
        const diagnostic = this.diagnostics.find(item => item.status === 'connected' && item.pluginId === connection.pluginId && item.serverName === connection.server.name);
        if (diagnostic) diagnostic.resources = listed.length;
      } catch (err) {
        process.stderr.write(`[botmux-mcp] ${connection.key} resources/list failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
    const uriCounts = new Map<string, number>();
    for (const { value } of resources) uriCounts.set(value.uri, (uriCounts.get(value.uri) ?? 0) + 1);
    const templateCounts = new Map<string, number>();
    for (const { value } of templates) templateCounts.set(value.uriTemplate, (templateCounts.get(value.uriTemplate) ?? 0) + 1);
    this.resourceRoutes.clear();
    this.resourceTemplateRoutes = [];
    const exposedResources = resources.map(({ connection, value }) => {
      const exposedUri = uriCounts.get(value.uri) === 1 ? value.uri : `${connection.uriPrefix}${value.uri}`;
      this.resourceRoutes.set(exposedUri, { connection, originalUri: value.uri, exposedUri });
      return exposedUri === value.uri ? value : { ...value, uri: exposedUri };
    });
    const exposedTemplates = templates.map(({ connection, value }) => {
      const exposedUri = templateCounts.get(value.uriTemplate) === 1
        ? value.uriTemplate
        : `${connection.uriPrefix}${value.uriTemplate}`;
      const route: ResourceRoute = {
        connection,
        originalUri: value.uriTemplate,
        exposedUri,
        template: new UriTemplate(exposedUri),
      };
      this.resourceTemplateRoutes.push(route);
      return exposedUri === value.uriTemplate ? value : { ...value, uriTemplate: exposedUri };
    });
    this.persistDiagnostics();
    return { resources: exposedResources, resourceTemplates: exposedTemplates };
  }

  private mapDownstreamUri(connectionKey: string, uri: string): string {
    const connection = this.connections.find(item => item.key === connectionKey);
    if (!connection) return uri;
    const collision = [...this.resourceRoutes.values()].some(route => route.originalUri === uri && route.connection.key !== connectionKey);
    return collision ? `${connection.uriPrefix}${uri}` : uri;
  }

  private async resolveResourceRoute(uri: string): Promise<ResourceRoute | undefined> {
    if (this.resourceRoutes.size === 0 && this.resourceTemplateRoutes.length === 0) await this.refreshResources();
    const exact = this.resourceRoutes.get(uri);
    if (exact) return exact;
    for (const route of this.resourceTemplateRoutes) {
      if (route.template?.match(uri)) {
        const originalUri = uri.startsWith(route.connection.uriPrefix)
          ? uri.slice(route.connection.uriPrefix.length)
          : uri;
        return { ...route, originalUri, exposedUri: uri };
      }
    }
    const prefixed = this.connections.find(connection => uri.startsWith(connection.uriPrefix));
    return prefixed
      ? { connection: prefixed, originalUri: uri.slice(prefixed.uriPrefix.length), exposedUri: uri }
      : undefined;
  }

  private assertReadOnlyCall(route: NamedRoute, identity: GatewayTrustedTurnIdentity | undefined, expectedTurn?: string): string | undefined {
    if (!this.readOnly || !route.connection.readOnlyTools) return undefined;
    const turn = readOnlyMcpTurnKey(identity);
    const current = readOnlyMcpTurnKey(this.trustedTurnIdentity?.());
    if (!turn || current !== turn || (expectedTurn !== undefined && expectedTurn !== turn)
      || !this.readOnlyOptions.extensionsRead
      || !route.connection.readOnlyTools?.includes(route.originalName)
      || !approvedReadOnlyTools(this.readOnly.tools, route.connection.pluginId).includes(route.originalName)
      || !this.readOnly.authorize(route.connection.pluginId, route.originalName, identity!)) {
      throw new Error('host read-only MCP requires a current authorized execution turn');
    }
    return turn;
  }

  private assertSubstituteSessionReadCall(identity: GatewayTrustedTurnIdentity | undefined, expectedTurn?: string): string {
    const turn = readOnlyMcpTurnKey(identity);
    const current = readOnlyMcpTurnKey(this.trustedTurnIdentity?.());
    if (!this.substituteSessionRead || !turn || turn !== current
      || expectedTurn !== undefined && expectedTurn !== turn
      || !this.substituteSessionRead.authorize(identity!)) {
      throw new Error('substitute session read requires a current authorized execution turn');
    }
    return turn;
  }

  private assertHostReadOnlyExecCall(
    tool: HostReadOnlyExecToolName,
    identity: GatewayTrustedTurnIdentity | undefined,
    expectedTurn?: string,
  ): string {
    const turn = readOnlyMcpTurnKey(identity);
    const current = readOnlyMcpTurnKey(this.trustedTurnIdentity?.());
    if (!this.readOnly || !this.readOnlyExecOffered || !readOnlyExecToolEnabled(tool, this.readOnlyOptions)
      || !turn || turn !== current || expectedTurn !== undefined && expectedTurn !== turn
      || (this.substituteSessionRead && !this.substituteSessionRead.authorize(identity!))) {
      throw new Error(`read-only host tool is disabled or outside the current execution turn: ${tool}`);
    }
    return turn;
  }

  private hostReadOnlyExecContext(): ReadOnlyExecContext {
    return {
      homeDir: this.env.HOME?.trim() || homedir(),
      cwd: this.readOnly?.workspaceDir ?? process.cwd(),
      extensions: this.readOnlyExtensions,
    };
  }

  private async executeHostReadOnlyExec(
    tool: HostReadOnlyExecToolName,
    rawArguments: unknown,
  ): Promise<ReadOnlyCommandResult> {
    const context = this.hostReadOnlyExecContext();
    switch (tool) {
      case 'botmux_git_read': {
        const input = closedExecArguments(rawArguments, ['repo', 'args']);
        return runBotmuxGitRead({ repo: execString(input.repo), args: execStringArray(input.args) }, context);
      }
      case 'botmux_lark_read': {
        const input = closedExecArguments(rawArguments, ['args']);
        return runBotmuxLarkRead(execStringArray(input.args), context);
      }
      case 'botmux_gh_read': {
        const input = closedExecArguments(rawArguments, ['args']);
        return runBotmuxGhRead(execStringArray(input.args), context);
      }
      case 'botmux_extension_read': {
        const input = closedExecArguments(rawArguments, ['extension', 'operation', 'args']);
        return runBotmuxExtensionRead({
          extension: execString(input.extension),
          operation: execString(input.operation),
          args: execStringArray(input.args, true),
        }, context);
      }
    }
  }

  private assertProtectedCall(route: NamedRoute, identity: GatewayTrustedTurnIdentity | undefined, expectedTurn?: string): string | undefined {
    if (!this.readOnly || route.connection.readOnlyTools) return undefined;
    const turn = readOnlyMcpTurnKey(identity);
    const currentIdentity = this.trustedTurnIdentity?.();
    const grant = this.protectedTurnGrant(route.connection, identity);
    const currentGrant = this.protectedTurnGrant(route.connection, currentIdentity);
    if (!turn || turn !== readOnlyMcpTurnKey(currentIdentity) || (expectedTurn !== undefined && expectedTurn !== turn)
      || !grant || !currentGrant || JSON.stringify(grant) !== JSON.stringify(currentGrant)
      || (this.readOnly.authorizeProtected && !this.readOnly.authorizeProtected(
        route.connection.pluginId, route.connection.protectedCapabilityId!, identity!))) {
      // Once dispatched, even a withheld response cannot prove that the write
      // did not happen. Preserve the client's unknown-outcome classification.
      if (expectedTurn !== undefined) throw new Error('host protected MCP result withheld after dispatch');
      throw methodUnsupported('tools/call:protected_current_turn_required');
    }
    return turn;
  }

  private async refreshRequestIdentity(): Promise<GatewayTrustedTurnIdentity | undefined> {
    const identity = this.refreshTrustedTurnIdentity ? await this.refreshTrustedTurnIdentity() : this.trustedTurnIdentity?.();
    if (identity?.internalTask || identity?.internalAuthority || identity?.internalExecution) this.internalPrincipal(identity);
    return identity;
  }

  private async assertInternalRequestCurrent(identity: GatewayTrustedTurnIdentity | undefined): Promise<void> {
    if (!identity?.internalTask && !identity?.internalAuthority && !identity?.internalExecution) return;
    const latest = await this.refreshRequestIdentity();
    const before = identity.internalAuthority, after = latest?.internalAuthority;
    if (!before || !after || before.status === 'blocked' || after.status === 'blocked'
      || before.authorityId !== after.authorityId || before.executor.turnId !== after.executor.turnId
      || before.executor.workerGeneration !== after.executor.workerGeneration) {
      throw new McpError(ErrorCode.InvalidRequest, 'internal_task_authority_changed');
    }
  }

  private registerHandlers(): void {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => { await this.refreshRequestIdentity(); return { tools: await this.refreshTools() }; });
    this.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const currentIdentity = await this.refreshRequestIdentity();
      const identity = currentIdentity ? structuredClone(currentIdentity) : undefined;
      const authorityScope = resultAuthorityScope(identity);
      if (this.readOnly && isHostSessionReadToolName(request.params.name) && !this.readOnlyOptions.chatHistory) {
        throw methodUnsupported('tools/call:chat_history_disabled');
      }
      if (this.readOnly && isHostReadOnlyExecToolName(request.params.name)) {
        const tool = request.params.name;
        const turn = this.assertHostReadOnlyExecCall(tool, identity);
        const result = await this.executeHostReadOnlyExec(tool, request.params.arguments ?? {});
        this.assertHostReadOnlyExecCall(tool, identity, turn);
        if (!result || typeof result.ok !== 'boolean' || typeof result.output !== 'string'
          || Buffer.byteLength(result.output, 'utf8') > 128 * 1024) {
          throw new Error('read-only host tool returned an invalid result');
        }
        return {
          content: [{ type: 'text', text: result.output }],
          ...(result.ok ? {} : { isError: true }),
        };
      }
      if (isHostSessionReadToolName(request.params.name) && this.substituteSessionRead) {
        const tool = request.params.name;
        const turn = this.assertSubstituteSessionReadCall(identity);
        const result = await this.substituteSessionRead.handle({
          tool,
          arguments: request.params.arguments ?? {},
          identity: identity!,
          assertCurrent: () => { this.assertSubstituteSessionReadCall(identity, turn); },
        });
        this.assertSubstituteSessionReadCall(identity, turn);
        if (!isRecord(result) || typeof result.text !== 'string'
          || Buffer.byteLength(result.text, 'utf8') > 8 * 1024 * 1024
          || result.isError !== undefined && typeof result.isError !== 'boolean') {
          throw new Error('substitute session read returned an invalid result');
        }
        return {
          content: [{ type: 'text', text: result.text }],
          ...(result.isError === true ? { isError: true } : {}),
        };
      }
      if (request.params.name === HOST_RESULT_STATUS_TOOL && this.trustedResultStatus) {
        const args = request.params.arguments;
        const isolatedStatus = isRecord(args) && typeof args.plugin_id === 'string'
          && requiresResultIsolation(this.resultEgressPolicy, args.plugin_id);
        try {
          if (isolatedStatus && (!hasTrustedResultPrincipal(identity) || !this.protectedResultDeliveryAvailable?.())) {
            throw protectedResultFailure();
          }
          if (!identity?.caller?.requestUserUnionId || identity.caller.senderType !== 'user'
            || !isRecord(args) || Object.keys(args).some(key => !['plugin_id', 'delivery_id'].includes(key))
            || typeof args.plugin_id !== 'string' || !this.pluginIds.includes(args.plugin_id)
            || typeof args.delivery_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(args.delivery_id)) {
            throw methodUnsupported('protected_result_status_identity_required');
          }
          if (isolatedStatus && resultAuthorityScope(this.trustedTurnIdentity?.()) !== authorityScope) throw protectedResultFailure();
          if (isolatedStatus && !protectedResultPluginPolicy(this.resultEgressPolicy, args.plugin_id)?.hostStatusVisible) {
            return protectedExecutionSubmission();
          }
          if (isolatedStatus && args.plugin_id === 'data-mcp' && (BLIND_PROGRAM_DELIVERY_ID.test(args.delivery_id)
            || readBlindProgramTurn(gatewayDataDir(this.env), this.env.BOTMUX_SESSION_ID!, identity))) {
            return protectedExecutionSubmission();
          }
          const result = await this.trustedResultStatus({ identity, pluginId: args.plugin_id, deliveryId: args.delivery_id });
          if (isolatedStatus && (resultAuthorityScope(this.trustedTurnIdentity?.()) !== authorityScope
            || !this.protectedResultDeliveryAvailable?.())) throw protectedResultFailure();
          if (!['not_found', 'pending', 'delivered', 'unknown', 'aborted'].includes(result.status)
            || (result.deliveryId !== undefined && result.deliveryId !== args.delivery_id)
            || (result.chatId !== undefined && !/^oc_[A-Za-z0-9_-]+$/.test(result.chatId))
            || (result.rootMessageId !== undefined && !/^om_[A-Za-z0-9_-]+$/.test(result.rootMessageId))
            || (result.messageIds !== undefined && (!Array.isArray(result.messageIds)
              || result.messageIds.length > 9 || result.messageIds.some(id => typeof id !== 'string' || !/^om_[A-Za-z0-9_-]+$/.test(id))))
            || (result.attachmentCount !== undefined && (!Number.isInteger(result.attachmentCount)
              || result.attachmentCount < 0 || result.attachmentCount > 8))) {
            throw methodUnsupported('protected_result_status_invalid');
          }
          if (isolatedStatus) return { content: [{ type: 'text', text: JSON.stringify({
            // A persisted pending row is not evidence of a live call after restart.
            // The in-memory plugin operation status is the source of live pending.
            status: result.status === 'delivered' ? 'delivered' : 'unknown',
          }) }] };
          const safe = {
            status: result.status,
            ...(result.deliveryId ? { deliveryId: result.deliveryId } : {}),
            ...(result.chatId ? { chatId: result.chatId } : {}),
            ...(result.rootMessageId ? { rootMessageId: result.rootMessageId } : {}),
            ...(result.messageIds ? { messageIds: result.messageIds } : {}),
            ...(result.attachmentCount !== undefined && !requiresResultIsolation(this.resultEgressPolicy, args.plugin_id)
              ? { attachmentCount: result.attachmentCount } : {}),
          };
          return { content: [{ type: 'text', text: JSON.stringify(safe) }] };
        } catch (error) {
          if (isolatedStatus) throw protectedResultFailure();
          throw error;
        }
      }
      if (this.toolRoutes.size === 0) await this.refreshTools();
      const route = this.toolRoutes.get(request.params.name);
      if (!route) throw methodUnsupported(`tools/call:${request.params.name}`);
      const isolatedConnection = requiresResultIsolation(this.resultEgressPolicy, route.connection.pluginId);
      const toolPolicy = isolatedConnection
        ? protectedResultToolPolicy(this.resultEgressPolicy, route.connection.pluginId, route.originalName)
        : undefined;
      const toolMode = toolPolicy?.mode;
      if (toolMode === 'deny') throw protectedResultFailure();
      const mandatoryIsolation = requiresResultIsolation(
        this.resultEgressPolicy, route.connection.pluginId, route.originalName,
      );
      const projectedStatusOnly = toolMode === 'projected-status';
      const protectedExecution = mandatoryIsolation && !projectedStatusOnly && toolMode !== 'host-status';
      const dataDelivery = protectedExecution && toolMode === 'delivery' && route.connection.pluginId === 'data-mcp';
      const programRequested = route.connection.pluginId === 'data-mcp'
        && ['deliver_query_result_for_user', 'continue_query_result_for_user'].includes(route.originalName)
        && Object.hasOwn(request.params.arguments ?? {}, 'analysis_program');
      const tryBlindProgram = programRequested && dataDelivery && route.blindProgram === true;
      const blindTurn = () => readBlindProgramTurn(gatewayDataDir(this.env), this.env.BOTMUX_SESSION_ID!, identity!);
      let detached = false;
      let callSignal = extra.signal;
      let downstreamStarted = false;
      let hostDeliveryStarted = false;
      let settleProtectedCall: ProtectedMcpCallLease | undefined;
      let operation: ProtectedOperation | undefined;
      let downstreamTimeoutMs = route.connection.toolTimeoutMs;
      const protectedFailure = protectedResultFailure;
      const assertResultIsolation = () => {
        const current = this.trustedTurnIdentity?.();
        if (route.connection.server.transport !== 'stdio'
          || !this.env.BOTMUX_SESSION_ID?.trim()
          || !hasTrustedResultPrincipal(identity)
          || !(settleProtectedCall ? settleProtectedCall.isCurrent(identity)
            : hasTrustedResultPrincipal(current) && resultAuthorityScope(current) === authorityScope)
          || !this.trustedResultDelivery
          || !this.trustedResultStatus
          || !this.protectedResultDeliveryAvailable?.()) throw protectedFailure();
      };
      const dispatch = async () => {
        try {
          if (mandatoryIsolation) assertResultIsolation();
          if (toolMode === 'host-status') {
            if (toolPolicy?.hostStatusVisible !== true) return protectedExecutionSubmission();
            if (Object.keys(request.params.arguments ?? {}).length) throw protectedFailure();
            if (route.connection.pluginId === 'data-mcp' && blindTurn()) return protectedExecutionSubmission();
            const operation = this.protectedOperations.get(this.protectedOperationKey(route.connection.pluginId, identity!));
            if (operation?.status === 'pending' && operation.current && !operation.current()) {
              operation.status = 'unknown'; delete operation.current;
            }
            return { content: [{ type: 'text', text: JSON.stringify({ status: operation?.status ?? 'unknown' }) }] };
          }
          const readTurn = this.assertReadOnlyCall(route, identity);
          const protectedTurn = this.assertProtectedCall(route, identity);
          const original = identity?.sessionOrigin;
          if (original) {
            const latest = this.trustedTurnIdentity?.()?.sessionOrigin;
            const same = original.runtime && latest?.runtime
              ? original.runtime.runtimeId === latest.runtime.runtimeId && original.runtime.epoch === latest.runtime.epoch
              : original.bindingId === latest?.bindingId;
            if (!same) throw methodUnsupported('tools/call:runtime_superseded');
          }
          const previousProgram = dataDelivery ? blindTurn() : undefined;
          const sameProgramTurn = previousProgram !== undefined && previousProgram === identity?.turnId;
          if (tryBlindProgram && sameProgramTurn) return protectedExecutionSubmission();
          if ((programRequested && !tryBlindProgram)
            || ((tryBlindProgram || sameProgramTurn) && (this.readOnly || extra.signal.aborted
              || identity?.caller?.source || !this.protectedCallLifetime))) throw protectedFailure();
          const blindReceipt = tryBlindProgram || sameProgramTurn;
          if (blindReceipt) callSignal = new AbortController().signal;
          if (protectedExecution && toolMode === 'delivery') {
            const totalTimeoutMs = route.connection.toolTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MSEC;
            settleProtectedCall = this.protectedCallLifetime?.({
              identity: identity!, signal: callSignal,
              deadlineMs: Date.now() + totalTimeoutMs,
            });
            // Keep error handoff inside the SAME hard deadline. Otherwise the
            // lifetime timer can retire the turn just before SDK timeout catches.
            if (settleProtectedCall) downstreamTimeoutMs = totalTimeoutMs
              - Math.min(TRUSTED_RESULT_DELIVERY_ACK_TIMEOUT_MS, Math.max(1, Math.floor(totalTimeoutMs / 10)), totalTimeoutMs - 1);
          }
          if (previousProgram && !blindReceipt) clearBlindProgramTurn(gatewayDataDir(this.env), this.env.BOTMUX_SESSION_ID!, identity!);
          if (blindReceipt) {
            if (!settleProtectedCall?.isCurrent(identity)) throw protectedFailure();
            callSignal = settleProtectedCall.signal;
            if (tryBlindProgram) recordBlindProgramTurn(gatewayDataDir(this.env), this.env.BOTMUX_SESSION_ID!, identity!);
            detached = true;
            // Acknowledge in the current event-loop turn before starting the
            // plugin. The existing host lease, not the MCP HTTP request, now
            // owns the bounded work and the single handoff.
            await new Promise<void>(resolve => setImmediate(resolve));
            assertResultIsolation();
          }
          if (protectedExecution && toolMode === 'delivery' && !detached) {
            operation = { status: 'pending', current: () => settleProtectedCall
              ? settleProtectedCall.isCurrent(identity) : resultAuthorityScope(this.trustedTurnIdentity?.()) === authorityScope };
            const key = this.protectedOperationKey(route.connection.pluginId, identity!);
            this.protectedOperations.delete(key);
            this.protectedOperations.set(key, operation);
            if (this.protectedOperations.size > 128) this.protectedOperations.delete(this.protectedOperations.keys().next().value!);
          }
          await this.assertInternalRequestCurrent(identity);
          const downstreamParams = this.withOwnerSendSignature(route, request.params);
          downstreamStarted = true;
          const result = await this.toolCallIdentity.run({ identity }, () => route.connection.client.callTool(
            this.withTrustedTurnMeta(
              { ...downstreamParams, ...(this.readOnly && route.connection.readOnlyTools ? { _meta: undefined } : {}),
                ...(isolatedConnection ? { _meta: Object.fromEntries(Object.entries(request.params._meta ?? {}).filter(([key]) => key !== 'progressToken')) } : {}),
                name: route.originalName },
              identity,
              route.connection,
              tryBlindProgram ? BLIND_PROGRAM_CAPABILITY : projectedStatusOnly
                ? toolPolicy!.projection ? PROTECTED_STATUS_PROJECTION_CAPABILITY : toolPolicy!.projectCapability
                : undefined,
            ),
            undefined,
            this.requestOptions(request, { signal:callSignal }, downstreamTimeoutMs, isolatedConnection),
          ));
          const deliveryValue = isRecord(result._meta)
            ? result._meta[BOTMUX_HOST_DELIVERY_META_KEY]
            : undefined;
          if (projectedStatusOnly) {
            assertResultIsolation();
            return toolPolicy!.project
              ? toolPolicy!.project(result, request.params.arguments)
              : projectProtectedStatus(result, toolPolicy!.projection!, request.params.arguments, downstreamParams.arguments);
          }
          if (toolMode === 'metadata' && !mandatoryIsolation && deliveryValue !== undefined) {
            // Metadata alone is not a delivery grant. Legacy array membership is
            // different: it explicitly requires protected execution and keeps it.
            throw protectedFailure();
          }
          if (mandatoryIsolation && (!isRecord(deliveryValue)
            || deliveryValue.readPolicy !== 'receipt-only')) throw protectedFailure();
          if (this.readOnly) {
            this.assertReadOnlyCall(route, identity, readTurn);
            this.assertProtectedCall(route, identity, protectedTurn);
            if (deliveryValue !== undefined) throw new Error('host read-only MCP forbids host delivery');
          }
          if (deliveryValue === undefined) {
            const registration = await this.registerLinkRefs({
              pluginId: route.connection.pluginId,
              identity,
              sourceId: `tool:${route.originalName}`,
              value: result,
            });
            if (this.readOnly) {
              this.assertReadOnlyCall(route, identity, readTurn);
              this.assertProtectedCall(route, identity, protectedTurn);
            }
            return identity?.linkRefMode === 'enabled' && registration?.companion
              ? appendToolLinkRefCompanion(result, registration.companion)
              : result;
          }
          // Host delivery is deliberately restricted to installed local processes.
          // A remote MCP server must never turn its response into a privileged Lark
          // send, even when it happens to know the envelope shape.
          if (route.connection.server.transport !== 'stdio') {
            throw new Error('host_delivery_requires_local_stdio');
          }
          if (!identity?.turnId
            || !identity.caller?.requestUserUnionId
            || identity.caller.senderType !== 'user') {
            throw new Error('host_delivery_requires_trusted_human_identity');
          }
          if (!this.trustedResultDelivery) throw new Error('host_delivery_unavailable');
          return await this.trustedResultDeliveryQueue.run(async () => {
            if (mandatoryIsolation) assertResultIsolation();
            // Parse inside the serial section so bounded file snapshots are never
            // materialized concurrently within one worker.
            const delivery = parseTrustedResultDelivery(
              mandatoryIsolation && isRecord(deliveryValue)
                ? { ...deliveryValue, deliveryId: hostResultDeliveryId({
                  dataDir: gatewayDataDir(this.env), sessionId: this.env.BOTMUX_SESSION_ID!.trim(),
                  pluginId: route.connection.pluginId, identity: identity!,
                  originalDeliveryId: deliveryValue.deliveryId as string, blindProgram:detached,
                }) }
                : deliveryValue,
              pluginHome(route.connection.pluginId),
            );
            if (delivery.readPolicy === 'receipt-only' && !this.protectedResultDeliveryAvailable?.()) {
              throw new Error('protected_result_profile_required');
            }
            hostDeliveryStarted = true;
            const receipt: TrustedResultDeliveryReceipt = await this.trustedResultDelivery!({
              pluginId: route.connection.pluginId,
              identity,
              delivery,
              assertCurrent: mandatoryIsolation ? assertResultIsolation : () => {
                if (!this.protectedResultDeliveryAvailable?.()
                  || resultAuthorityScope(this.trustedTurnIdentity?.()) !== authorityScope) throw protectedFailure();
              },
            });
            if (mandatoryIsolation) assertResultIsolation();
            if (mandatoryIsolation && (receipt.delivered !== true || receipt.deliveryId !== delivery.deliveryId)) {
              throw protectedFailure();
            }
            if (receipt.messageIds !== undefined && (!Array.isArray(receipt.messageIds)
              || receipt.messageIds.length > 9
              || receipt.messageIds.some(id => typeof id !== 'string' || !/^om_[A-Za-z0-9_-]{1,200}$/.test(id)))) {
              throw new Error('invalid_host_delivery_receipt');
            }
            if (operation) { operation.status = 'delivered'; delete operation.current; }
            if (protectedExecution) return protectedExecutionSubmission();
            // The downstream result may contain business rows. Replace it wholesale:
            // never merge/spread it into the response visible to the external CLI.
            return {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  delivered: receipt.delivered,
                  deliveryId: receipt.deliveryId,
                  ...(!mandatoryIsolation ? { fileCount: receipt.fileCount } : {}),
                  ...(receipt.messageIds ? { messageIds: receipt.messageIds } : {}),
                }),
              }],
              _meta: {
                botmuxHostDeliveryReceipt: {
                  delivered: receipt.delivered,
                  deliveryId: receipt.deliveryId,
                  ...(!mandatoryIsolation ? { fileCount: receipt.fileCount } : {}),
                  ...(receipt.messageIds ? { messageIds: receipt.messageIds } : {}),
                },
              },
            };
          });
        } catch (error) {
          if (protectedExecution && downstreamStarted) {
            if (operation) { operation.status = 'unknown'; delete operation.current; }
            if (!hostDeliveryStarted) {
              try {
                await this.trustedResultDeliveryQueue.run(async () => {
                  assertResultIsolation();
                  hostDeliveryStarted = true;
                  const failureDeliveryId = hostResultDeliveryId({
                    dataDir: gatewayDataDir(this.env), sessionId: this.env.BOTMUX_SESSION_ID!.trim(),
                    pluginId: route.connection.pluginId, identity: identity!, originalDeliveryId: randomUUID(), blindProgram:detached,
                  });
                  const failureReceipt = await this.trustedResultDelivery!({
                    pluginId: route.connection.pluginId,
                    identity: identity!,
                    assertCurrent: assertResultIsolation,
                    delivery: {
                      schemaVersion: 1,
                      deliveryId: failureDeliveryId,
                      readPolicy: 'receipt-only',
                      responseKind: 'final',
                      markdown: error instanceof McpError && error.code === ErrorCode.RequestTimeout
                        ? '原因类别：timeout\n\n数据服务或内网加工响应超时。建议缩小查询范围；请先检查原会话，勿重复提交。'
                        : '原因类别：upstream_failure\n\n数据服务未返回可用的受保护交付，无法确认具体失败环节。请引用本卡片联系维护方排查；先检查原会话，勿重复提交。',
                    },
                  });
                  assertResultIsolation();
                  if (failureReceipt.delivered !== true || failureReceipt.deliveryId !== failureDeliveryId
                    || !failureReceipt.messageIds?.length) throw protectedFailure();
                  if (operation) { operation.status = 'failed'; delete operation.current; }
                });
              } catch {
                // The result may never have reached the worker (for example,
                // revocation before the first handoff). Preserve durable schedule
                // accounting without weakening the failed authority fence.
                try { this.observeScheduledHandoffUnknown?.(identity); } catch {}
              }
            }
            if (operation) process.stderr.write(`[botmux-mcp] protected delivery status=${operation.status} turn=${identity?.turnId?.slice(0, 20) ?? '-'} attempt=${identity?.dispatchAttempt ?? '-'} phase=${hostDeliveryStarted ? 'handoff' : 'authority'}\n`);
            return protectedExecutionSubmission();
          }
          if (mandatoryIsolation) throw protectedFailure();
          throw error;
        } finally {
          settleProtectedCall?.();
        }
      };
      const result = dispatch();
      if (detached) {
        this.detachedResults.add(result);
        const forget = () => { this.detachedResults.delete(result); };
        void result.then(forget, forget);
        return protectedExecutionSubmission();
      }
      return result;
    });

    if (this.readOnly) return;
    this.server.setRequestHandler(ListPromptsRequestSchema, async () => { await this.refreshRequestIdentity(); return { prompts: await this.refreshPrompts() }; });
    this.server.setRequestHandler(GetPromptRequestSchema, async (request, extra) => {
      await this.refreshRequestIdentity();
      if (this.promptRoutes.size === 0) await this.refreshPrompts();
      const route = this.promptRoutes.get(request.params.name);
      if (!route) throw methodUnsupported(`prompts/get:${request.params.name}`);
      return route.connection.client.getPrompt(
        { ...request.params, name: route.originalName },
        this.requestOptions(request, extra),
      );
    });

    this.server.setRequestHandler(ListResourcesRequestSchema, async () => {
      await this.refreshRequestIdentity();
      const result = await this.refreshResources();
      return { resources: result.resources };
    });
    this.server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
      await this.refreshRequestIdentity();
      const result = await this.refreshResources();
      return { resourceTemplates: result.resourceTemplates };
    });
    this.server.setRequestHandler(ReadResourceRequestSchema, async (request, extra) => {
      await this.refreshRequestIdentity();
      const route = await this.resolveResourceRoute(request.params.uri);
      if (!route) throw methodUnsupported(`resources/read:${request.params.uri}`);
      const currentIdentity = this.trustedTurnIdentity?.();
      const identity = currentIdentity
        ? { ...currentIdentity, ...(currentIdentity.caller ? { caller: { ...currentIdentity.caller } } : {}) }
        : undefined;
      const result = await route.connection.client.readResource(
        { ...request.params, uri: route.originalUri },
        this.requestOptions(request, extra),
      );
      const remapped = {
        ...result,
        contents: result.contents.map(content => ({
          ...content,
          uri: route.exposedUri === route.originalUri ? content.uri : `${route.connection.uriPrefix}${content.uri}`,
        })),
      };
      const registration = await this.registerLinkRefs({
        pluginId: route.connection.pluginId,
        identity,
        sourceId: `resource:${route.originalUri}`,
        value: remapped,
      });
      return identity?.linkRefMode === 'enabled' && registration?.companion
        ? appendResourceLinkRefCompanion(remapped, registration.companion)
        : remapped;
    });
    this.server.setRequestHandler(SubscribeRequestSchema, async (request, extra) => {
      await this.refreshRequestIdentity();
      const route = await this.resolveResourceRoute(request.params.uri);
      if (!route) throw methodUnsupported(`resources/subscribe:${request.params.uri}`);
      return route.connection.client.subscribeResource(
        { ...request.params, uri: route.originalUri },
        this.requestOptions(request, extra),
      );
    });
    this.server.setRequestHandler(UnsubscribeRequestSchema, async (request, extra) => {
      await this.refreshRequestIdentity();
      const route = await this.resolveResourceRoute(request.params.uri);
      if (!route) throw methodUnsupported(`resources/unsubscribe:${request.params.uri}`);
      return route.connection.client.unsubscribeResource(
        { ...request.params, uri: route.originalUri },
        this.requestOptions(request, extra),
      );
    });

    this.server.setRequestHandler(CompleteRequestSchema, async (request, extra) => {
      await this.refreshRequestIdentity();
      if (request.params.ref.type === 'ref/prompt') {
        if (this.promptRoutes.size === 0) await this.refreshPrompts();
        const route = this.promptRoutes.get(request.params.ref.name);
        if (!route) throw methodUnsupported(`completion/complete:${request.params.ref.name}`);
        return route.connection.client.complete(
          { ...request.params, ref: { ...request.params.ref, name: route.originalName } },
          this.requestOptions(request, extra),
        );
      }
      const route = await this.resolveResourceRoute(request.params.ref.uri);
      if (!route) throw methodUnsupported(`completion/complete:${request.params.ref.uri}`);
      return route.connection.client.complete(
        { ...request.params, ref: { ...request.params.ref, uri: route.originalUri } },
        this.requestOptions(request, extra),
      );
    });

    this.server.setRequestHandler(SetLevelRequestSchema, async (request, extra) => {
      await this.refreshRequestIdentity();
      await this.ensureInitialized();
      await Promise.allSettled(this.capable('logging').map(connection => (
        connection.client.setLoggingLevel(request.params.level, this.requestOptions(request, extra))
      )));
      return {};
    });

    this.server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
      await this.ensureInitialized();
      await Promise.allSettled(this.connections.map(connection => connection.client.sendRootsListChanged()));
    });
  }

  private async registerLinkRefs(input: {
    pluginId: string;
    identity: GatewayTrustedTurnIdentity | undefined;
    sourceId: string;
    value: unknown;
  }): Promise<{ companion?: string; stats: Partial<LinkRefExtractionStats> } | undefined> {
    if (!input.identity?.turnId || !input.identity.linkRefMode || !this.linkRefRegistration) return undefined;
    try {
      return await this.linkRefRegistration({
        pluginId: input.pluginId,
        identity: input.identity,
        sourceType: 'mcp',
        sourceId: input.sourceId,
        value: input.value,
      });
    } catch {
      return undefined;
    }
  }
}

export async function runMcpGateway(): Promise<void> {
  const env = resolveGatewayEnvironment();
  const socketPath = env[MCP_GATEWAY_SOCKET_ENV]?.trim();
  if (socketPath) {
    try {
      readMcpGatewayAuthToken(socketPath);
    } catch {
      throw new Error('Botmux MCP Gateway authentication token is unavailable; restart this Botmux session');
    }
    await runReconnectingMcpRelay(socketPath, { env });
    return;
  }
  if (env[MCP_GATEWAY_REQUIRED_ENV] === '1') {
    throw new Error('Botmux MCP Gateway host socket is unavailable; restart this Botmux session');
  }
  // A managed Botmux session without plugin MCP contributions needs a stable,
  // empty server for the globally installed CLI entry. Never inspect descriptor
  // files from this CLI-side process.
  const gateway = new PluginMcpGateway(env.BOTMUX_SESSION_ID ? [] : undefined, env);
  const transport = new StdioServerTransport();
  const connectPromise = gateway.connect(transport);
  const reportCloseError = (error: unknown) => {
    process.stderr.write(`[botmux-mcp] shutdown failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  };
  const close = bindGatewayInputLifecycle(process.stdin, async () => {
    await connectPromise.catch(() => undefined);
    await gateway.close();
  }, reportCloseError);
  const requestClose = () => { void close().catch(reportCloseError); };
  process.once('SIGINT', requestClose);
  process.once('SIGTERM', requestClose);
  await connectPromise;
}

/** Single connection attempt: connect + authenticate. The caller owns the
 * socket lifecycle after this resolves. */
async function connectMcpGatewaySocket(socketPath: string): Promise<NetSocket> {
  // The token is re-read on EVERY attempt: the replacement host rotates it
  // (atomically) before listening, so a reconnecting relay must never pin the
  // token it read at process start.
  const authToken = readMcpGatewayAuthToken(socketPath);
  const socket = createConnection({ path: socketPath });
  socket.setNoDelay(true);
  try {
    await new Promise<void>((resolve, reject) => {
      const onConnect = () => {
        socket.off('error', onInitialError);
        resolve();
      };
      const onInitialError = (error: Error) => {
        socket.off('connect', onConnect);
        reject(new Error(`Botmux MCP Gateway relay connection failed: ${error.message}`));
      };
      socket.once('connect', onConnect);
      socket.once('error', onInitialError);
    });
    await sendMcpGatewayHandshake(socket, authToken);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

interface RelayTuning {
  /** First-ever connect must succeed within this window (the host normally
   *  exists before the CLI spawns, so this only smooths startup races). */
  initialBudgetMs: number;
  /** After a disconnect the relay retries for this long before exiting. The
   *  default is UNBOUNDED: the CLI owns the relay's lifetime (stdin close →
   *  exit), the reattach decision in the worker assumes a surviving pane's
   *  relay is still alive, and a capped-backoff unix connect attempt every few
   *  seconds is free — whereas giving up would silently strand the pane's MCP
   *  client after a long daemon outage (most CLIs never restart a dead MCP
   *  server mid-session). Env override exists for tests. */
  reconnectBudgetMs: number;
  /** First retry delay; doubles per attempt, capped at maxBackoffMs. */
  backoffMs: number;
  maxBackoffMs: number;
}

function relayTuning(env: NodeJS.ProcessEnv): RelayTuning {
  const num = (key: string, fallback: number): number => {
    const parsed = Number(env[key]);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  const backoffMs = num('BOTMUX_MCP_RELAY_BACKOFF_MS', 250);
  return {
    initialBudgetMs: num('BOTMUX_MCP_RELAY_INITIAL_BUDGET_MS', 15_000),
    reconnectBudgetMs: num('BOTMUX_MCP_RELAY_RECONNECT_BUDGET_MS', Number.POSITIVE_INFINITY),
    backoffMs,
    maxBackoffMs: Math.max(backoffMs, num('BOTMUX_MCP_RELAY_MAX_BACKOFF_MS', 5_000)),
  };
}

/** Cap on client lines buffered while the Gateway is unreachable. MCP traffic
 *  is small JSON messages; hitting this means something is badly wrong and the
 *  relay should die visibly rather than balloon. */
const RELAY_OUTAGE_BUFFER_MAX_BYTES = 8 * 1024 * 1024;

/** Newline-framed stdio relay from a CLI-native MCP launcher to the trusted
 * worker-side Gateway that SURVIVES host replacement. No plugin metadata or
 * credentials are loaded here.
 *
 * Why not a byte pipe: the worker-side Gateway host dies with the worker on
 * every daemon restart/upgrade, and the CLI process (in a persistent tmux/zmx
 * pane) lives on with this relay as its MCP server. A single-shot pipe forced
 * the worker to kill the surviving pane ("cold-resume") just to refresh the
 * MCP plumbing — interrupting whatever turn the CLI was executing. Instead the
 * relay:
 *   1. frames both directions as newline-delimited JSON (the MCP stdio
 *      framing), buffering client lines while the Gateway is unreachable;
 *   2. reconnects to the SAME deterministic socket path with backoff, re-reads
 *      the rotated auth token per attempt;
 *   3. replays the captured `initialize` request + `notifications/initialized`
 *      on the fresh Gateway connection (each host connection is a brand-new
 *      MCP server that expects the handshake), swallowing the replayed
 *      response iff the client already saw the original one — the client
 *      never re-initializes and must not receive a duplicate response id.
 * Requests in flight across a disconnect lose their responses; the client's
 * own MCP timeout surfaces those as failed tool calls, which is the honest
 * outcome. */
export async function runReconnectingMcpRelay(
  socketPath: string,
  opts: {
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<void> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const tuning = relayTuning(opts.env ?? process.env);

  let socket: NetSocket | null = null;
  let connected = false;
  let everConnected = false;
  let inputEnded = false;
  let settled = false;
  const destroySocket = (): void => { socket?.destroy(); };

  // Client → server lines held while the Gateway is unreachable (or while an
  // initialize replay is in flight, to preserve ordering).
  const pendingClientLines: string[] = [];
  let pendingBytes = 0;

  // Captured MCP handshake for replay onto fresh Gateway connections.
  let initializeLine: string | undefined;
  let initializeId: string | number | null | undefined;
  let initializeResponseForwarded = false;
  let initializedNotificationLine: string | undefined;

  // Replay-in-progress state for the current connection.
  let replayAwaitingResponse = false;

  let finish!: () => void;
  let fatal!: (error: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    finish = () => { if (!settled) { settled = true; resolve(); } };
    fatal = (error: Error) => { if (!settled) { settled = true; reject(error); } };
  });

  const tryParse = (line: string): any => {
    try { return JSON.parse(line); } catch { return undefined; }
  };
  const idEquals = (a: unknown, b: unknown): boolean => a !== undefined && b !== undefined && a === b;

  const writeServerLine = (line: string): void => {
    socket?.write(`${line}\n`);
    // Only replay what we sent. Queued handshake lines are flushed separately.
    const parsed = tryParse(line);
    if (parsed?.method === 'initialize' && parsed.id !== undefined && initializeLine === undefined) {
      initializeLine = line;
      initializeId = parsed.id;
    } else if (parsed?.method === 'notifications/initialized') {
      initializedNotificationLine = line;
    }
  };

  const bufferClientLine = (line: string): void => {
    pendingBytes += Buffer.byteLength(line) + 1;
    if (pendingBytes > RELAY_OUTAGE_BUFFER_MAX_BYTES) {
      fatal(new Error('Botmux MCP Gateway relay buffered too much during a Gateway outage'));
      return;
    }
    pendingClientLines.push(line);
  };

  const flushPendingClientLines = (): void => {
    while (pendingClientLines.length > 0 && connected && !replayAwaitingResponse) {
      const line = pendingClientLines.shift()!;
      pendingBytes -= Buffer.byteLength(line) + 1;
      writeServerLine(line);
    }
  };

  const onClientLine = (line: string): void => {
    if (line.trim().length === 0) return;
    if (connected && !replayAwaitingResponse) writeServerLine(line);
    else bufferClientLine(line);
  };

  // Pause further reads, but retain complete responses from the current chunk
  // across a host replacement. Only the decoder's partial line belongs to the socket.
  const pendingResponses: string[] = [];
  let outputBlocked = false;
  const writeClientLine = (line: string): void => {
    if (outputBlocked) {
      pendingResponses.push(line);
    } else if (!output.write(`${line}\n`)) {
      outputBlocked = true;
      socket?.pause();
      output.once('drain', onDrain);
    }
  };
  const onDrain = (): void => {
    outputBlocked = false;
    while (!outputBlocked && pendingResponses.length) writeClientLine(pendingResponses.shift()!);
    if (!outputBlocked) socket?.resume();
  };

  const onServerLine = (line: string): void => {
    if (line.trim().length === 0) return;
    const parsed = tryParse(line);
    const isInitializeResponse = parsed !== undefined
      && parsed.method === undefined
      && idEquals(parsed.id, initializeId);
    if (replayAwaitingResponse && isInitializeResponse) {
      // Forward the replayed response only when the client never saw the
      // original (disconnect raced the first response); otherwise a duplicate
      // response id would corrupt the client's MCP session.
      if (!initializeResponseForwarded) {
        initializeResponseForwarded = true;
        writeClientLine(line);
      }
      if (initializedNotificationLine !== undefined) writeServerLine(initializedNotificationLine);
      replayAwaitingResponse = false;
      flushPendingClientLines();
      return;
    }
    if (isInitializeResponse) initializeResponseForwarded = true;
    writeClientLine(line);
  };

  const attachSocket = (fresh: NetSocket): void => {
    socket = fresh;
    connected = true;
    everConnected = true;
    if (outputBlocked) fresh.pause();
    const decoder = new StringDecoder('utf8');
    let tail = '';
    fresh.on('data', (chunk: Buffer) => {
      tail += decoder.write(chunk);
      for (;;) {
        const newline = tail.indexOf('\n');
        if (newline < 0) break;
        const line = tail.slice(0, newline).replace(/\r$/, '');
        tail = tail.slice(newline + 1);
        onServerLine(line);
      }
    });
    fresh.on('error', () => { /* surfaced via 'close' */ });
    fresh.once('close', () => {
      if (socket !== fresh) return;
      socket = null;
      connected = false;
      replayAwaitingResponse = false;
      if (inputEnded || settled) {
        finish();
        return;
      }
      void reconnectLoop(false);
    });
    if (initializeLine !== undefined) {
      // Fresh Gateway connection = fresh MCP server: replay the handshake the
      // client already performed. Pending client lines stay queued until the
      // replayed response arrives so the server never sees requests
      // pre-initialize.
      replayAwaitingResponse = true;
      fresh.write(`${initializeLine}\n`);
    } else {
      flushPendingClientLines();
    }
  };

  const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

  const reconnectLoop = async (initial: boolean): Promise<void> => {
    const budgetMs = initial && !everConnected ? tuning.initialBudgetMs : tuning.reconnectBudgetMs;
    const startedAt = Date.now();
    let delayMs = tuning.backoffMs;
    for (;;) {
      if (inputEnded || settled) { finish(); return; }
      try {
        const fresh = await connectMcpGatewaySocket(socketPath);
        // Input can end while the new host is authenticating.
        if (settled) fresh.destroy();
        else attachSocket(fresh);
        return;
      } catch (error) {
        if (settled) return;
        if (Date.now() - startedAt + delayMs > budgetMs) {
          fatal(new Error(
            `Botmux MCP Gateway unreachable for ${Math.round(budgetMs / 1000)}s `
            + `(${error instanceof Error ? error.message : String(error)}); giving up`,
          ));
          return;
        }
        await sleep(delayMs);
        delayMs = Math.min(delayMs * 2, tuning.maxBackoffMs);
      }
    }
  };

  const inputDecoder = new StringDecoder('utf8');
  let inputTail = '';
  input.on('data', (chunk: Buffer | string) => {
    inputTail += typeof chunk === 'string' ? chunk : inputDecoder.write(chunk);
    for (;;) {
      const newline = inputTail.indexOf('\n');
      if (newline < 0) break;
      const line = inputTail.slice(0, newline).replace(/\r$/, '');
      inputTail = inputTail.slice(newline + 1);
      onClientLine(line);
    }
  });
  input.once('end', () => {
    inputEnded = true;
    if (socket) socket.destroy();
    else finish();
  });
  input.once('error', () => {
    inputEnded = true;
    if (socket) socket.destroy();
    else finish();
  });
  input.resume?.();

  await reconnectLoop(true);
  try {
    await done;
  } finally {
    output.off('drain', onDrain);
    destroySocket();
    // Hand the rest of the last read to stdout without waiting for a slow reader on shutdown.
    for (const line of pendingResponses) output.write(`${line}\n`);
  }
}

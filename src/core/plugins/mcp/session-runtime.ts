import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { config } from '../../../config.js';
import { readPluginRegistry } from '../../../services/plugin-registry-store.js';
import { atomicWriteFileSync } from '../../../utils/atomic-write.js';
import { pluginMcpPrivatePath, pluginRuntimeDir } from '../paths.js';
import { sessionPluginManifestPath } from '../session-manifest.js';
import type { PluginMcpServer } from '../types.js';
import { isPluginMcpServer, readPluginMcpDescriptor } from './private-store.js';
import { normalizeProtectedHttpEgressPolicy } from '../../protected-http-egress.js';
import {
  effectiveReadOnlyToolOptions,
  normalizeReadOnlyExtensions,
  normalizeReadOnlyToolOptions,
  type ReadOnlyExtensionConfig,
  type ReadOnlyToolOptions,
} from '../../read-only-tool-options.js';
import { approvedProtectedMcpServer, approvedReadOnlyTools, assertHostReadOnlyMcpRuntimeTree, parseHostReadOnlyMcpTools, type HostReadOnlyMcpTools } from './read-only-policy.js';
import type { ProtectedMcpWorkerPolicy } from '../../protected-mcp-capabilities.js';
import {
  ABSOLUTE_MAX_MCP_GATEWAY_TOOL_TIMEOUT_MS,
  effectiveMcpGatewayMaxToolTimeoutMs,
  type PluginMcpRuntimeOptions,
} from './runtime-options.js';

export interface SessionMcpRuntimeEntry {
  pluginId: string;
  pluginDir: string;
  server: PluginMcpServer;
  toolTimeoutMs?: number;
  readOnlyTools?: string[];
}

export interface SessionMcpRuntimeManifest {
  schemaVersion: 1;
  sessionId: string;
  pluginIds: string[];
  generatedAt: string;
  entries: SessionMcpRuntimeEntry[];
  readOnlyTools?: ReadOnlyToolOptions;
  readOnlyExtensions?: ReadOnlyExtensionConfig[];
}

export function sessionMcpRuntimeManifestPath(
  sessionId: string,
  dataDir: string = config.session.dataDir,
): string {
  return join(dirname(sessionPluginManifestPath(sessionId, dataDir)), 'plugin-mcp-runtime.json');
}

export function readSessionMcpRuntimeManifest(
  sessionId: string,
  dataDir: string = config.session.dataDir,
): SessionMcpRuntimeManifest | null {
  const path = sessionMcpRuntimeManifestPath(sessionId, dataDir);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<SessionMcpRuntimeManifest>;
    if (
      parsed.schemaVersion !== 1
      || parsed.sessionId !== sessionId
      || !Array.isArray(parsed.pluginIds)
      || !parsed.pluginIds.every(id => typeof id === 'string')
      || !Array.isArray(parsed.entries)
    ) return null;
    const enabled = new Set(parsed.pluginIds);
    if (!parsed.entries.every((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
      const value = entry as Partial<SessionMcpRuntimeEntry>;
      return typeof value.pluginId === 'string'
        && enabled.has(value.pluginId)
        && typeof value.pluginDir === 'string'
        && isAbsolute(value.pluginDir)
        && isPluginMcpServer(value.server)
        && (value.readOnlyTools === undefined || (Array.isArray(value.readOnlyTools)
          && value.readOnlyTools.length > 0
          && new Set(value.readOnlyTools).size === value.readOnlyTools.length
          && value.readOnlyTools.every(tool => typeof tool === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(tool))))
        && (value.toolTimeoutMs === undefined
          || (Number.isInteger(value.toolTimeoutMs)
            && value.toolTimeoutMs > 0
            && value.toolTimeoutMs <= ABSOLUTE_MAX_MCP_GATEWAY_TOOL_TIMEOUT_MS));
    })) return null;
    const readOnlyTools = normalizeReadOnlyToolOptions(parsed.readOnlyTools);
    const readOnlyExtensions = normalizeReadOnlyExtensions(parsed.readOnlyExtensions);
    return {
      ...parsed,
      ...(readOnlyTools ? { readOnlyTools } : {}),
      ...(readOnlyExtensions ? { readOnlyExtensions } : {}),
    } as SessionMcpRuntimeManifest;
  } catch {
    return null;
  }
}

export function refreshSessionMcpRuntimeManifest(opts: {
  sessionId: string;
  pluginIds: readonly string[];
  pluginRuntime?: Record<string, PluginMcpRuntimeOptions>;
  hostMcpEnabled?: boolean;
  hostReadOnlyMcpTools?: HostReadOnlyMcpTools;
  readOnlyTools?: ReadOnlyToolOptions;
  readOnlyExtensions?: ReadOnlyExtensionConfig[];
  protectedMcpPolicy?: ProtectedMcpWorkerPolicy;
  maxToolTimeoutMs?: number;
  dataDir?: string;
  now?: () => string;
}): SessionMcpRuntimeManifest {
  const registry = readPluginRegistry();
  const pluginIds = [...opts.pluginIds];
  const entries: SessionMcpRuntimeEntry[] = [];
  const maxToolTimeoutMs = effectiveMcpGatewayMaxToolTimeoutMs(opts.maxToolTimeoutMs);
  const readOnly = opts.hostMcpEnabled === false;
  const readOnlyOptions = readOnly
    ? effectiveReadOnlyToolOptions(normalizeReadOnlyToolOptions(opts.readOnlyTools))
    : undefined;
  // normalizeReadOnlyExtensions clones every command prefix. Persist a detached
  // snapshot so later caller/config mutation cannot rewrite an active launch.
  const readOnlyExtensions = readOnly ? normalizeReadOnlyExtensions(opts.readOnlyExtensions) ?? [] : undefined;
  const grants = readOnly ? parseHostReadOnlyMcpTools(opts.hostReadOnlyMcpTools) : undefined;
  for (const pluginId of pluginIds) {
    const readOnlyTools = readOnlyOptions?.extensionsRead ? approvedReadOnlyTools(grants, pluginId) : [];
    if (readOnly && !readOnlyTools.length && !opts.protectedMcpPolicy?.capabilities.some(capability => capability.allowedPluginIds.includes(pluginId))) continue;
    const contribution = registry.plugins[pluginId]?.contributions?.mcp;
    if (!contribution) continue;
    const server = readPluginMcpDescriptor(pluginId, contribution);
    const protectedServer = readOnly && approvedProtectedMcpServer(pluginId, server, opts.protectedMcpPolicy);
    if (readOnly && !protectedServer && !readOnlyTools.length) continue;
    if (readOnly && readOnlyTools.length && (server.transport !== 'stdio' || server.protectedCapability || server.protectedEgressPolicy)) {
      throw new Error(`host read-only MCP requires an unprotected local stdio server:${pluginId}`);
    }
    if (readOnly) assertHostReadOnlyMcpRuntimeTree(pluginId, pluginRuntimeDir(pluginId));
    const runtime = opts.pluginRuntime?.[pluginId];
    if (runtime?.toolTimeoutMs !== undefined && runtime.toolTimeoutMs > maxToolTimeoutMs) {
      throw new Error(`plugin_mcp_tool_timeout_exceeds_max:${pluginId}:${runtime.toolTimeoutMs}:${maxToolTimeoutMs}`);
    }
    const env = runtime?.env;
    const sessionServer: PluginMcpServer = server.transport === 'stdio'
      ? {
          ...server,
          ...(env && Object.keys(env).length > 0
            ? { env: { ...(server.env ?? {}), ...env } }
            : {}),
          ...(server.protectedEgressPolicy
            ? { protectedEgressPolicy: normalizeProtectedHttpEgressPolicy(server.protectedEgressPolicy)! }
            : {}),
        }
      : server;
    entries.push({
      pluginId,
      pluginDir: pluginRuntimeDir(pluginId),
      server: sessionServer,
      ...(readOnly && !protectedServer ? { readOnlyTools: [...readOnlyTools] } : {}),
      ...(runtime?.toolTimeoutMs === undefined ? {} : { toolTimeoutMs: runtime.toolTimeoutMs }),
    });
  }
  const manifest: SessionMcpRuntimeManifest = {
    schemaVersion: 1,
    sessionId: opts.sessionId,
    pluginIds,
    generatedAt: opts.now ? opts.now() : new Date().toISOString(),
    entries,
    ...(readOnlyOptions ? { readOnlyTools: readOnlyOptions } : {}),
    ...(readOnlyExtensions ? { readOnlyExtensions } : {}),
  };
  const path = sessionMcpRuntimeManifestPath(opts.sessionId, opts.dataDir);
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  return manifest;
}

/** Credential-bearing paths consumed only by the trusted Gateway host. They
 * must never become CLI sandbox read carve-outs. */
export function sessionMcpRuntimeHostOnlyPaths(
  manifest: SessionMcpRuntimeManifest,
  dataDir: string = config.session.dataDir,
): string[] {
  return [...new Set([
    sessionMcpRuntimeManifestPath(manifest.sessionId, dataDir),
    ...manifest.entries.flatMap(entry => [
      pluginMcpPrivatePath(entry.pluginId),
      join(entry.pluginDir, 'mcp', 'index.json'),
    ]),
    // Disabled downstreams still carry private descriptors on the host.
    ...manifest.pluginIds.flatMap(pluginId => [
      pluginMcpPrivatePath(pluginId),
      join(pluginRuntimeDir(pluginId), 'mcp', 'index.json'),
    ]),
  ])];
}

import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { assertValidPluginId } from './ids.js';

export function botmuxHome(): string {
  return join(homedir(), '.botmux');
}

export function pluginRegistryPath(): string {
  return join(botmuxHome(), 'plugins-registry.json');
}

export function pluginsHome(): string {
  return join(botmuxHome(), 'plugins');
}

export function pluginHome(pluginId: string): string {
  return join(pluginsHome(), assertValidPluginId(pluginId));
}

export function pluginRuntimeDir(pluginId: string): string {
  return join(pluginHome(pluginId), 'dist');
}

export function pluginPrivateDir(pluginId: string): string {
  return join(pluginHome(pluginId), 'private');
}

export function pluginMcpPrivatePath(pluginId: string): string {
  return join(pluginPrivateDir(pluginId), 'mcp.json');
}

export function pluginCardActionTokenPath(pluginId: string): string {
  return join(pluginPrivateDir(pluginId), 'card-actions.token');
}

export function pluginWebhookTokenPath(pluginId: string): string {
  return join(pluginPrivateDir(pluginId), 'webhooks.token');
}

export function pluginImUserBridgeTokenPath(pluginId: string): string {
  return join(pluginPrivateDir(pluginId), 'im-user-bridge.token');
}

export function pluginSubstituteIntentTokenPath(pluginId: string): string {
  return join(pluginPrivateDir(pluginId), 'substitute-intent.token');
}

export function pluginObservationsTokenPath(pluginId: string): string {
  return join(pluginPrivateDir(pluginId), 'observations.token');
}

export function pluginCognitionTelemetryTokenPath(pluginId: string): string {
  return join(pluginPrivateDir(pluginId), 'cognition-telemetry.token');
}

export function pluginConfigPath(pluginId: string): string {
  return join(pluginHome(pluginId), 'config.json');
}

export function pluginSettingsPath(pluginId: string): string {
  return join(pluginHome(pluginId), 'settings.json');
}

export function pluginServiceStatePath(pluginId: string): string {
  return join(pluginHome(pluginId), 'service.json');
}

export function pluginMaterializedPath(pluginId: string): string {
  return join(pluginHome(pluginId), 'materialized.json');
}

export function ensurePluginHome(pluginId: string): string {
  const dir = pluginHome(pluginId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function ensurePluginRegistryDir(): void {
  mkdirSync(dirname(pluginRegistryPath()), { recursive: true });
}

export function assertSafePluginRelativePath(path: string, field = 'path'): string {
  if (typeof path !== 'string' || !path.trim()) throw new Error(`invalid_plugin_${field}`);
  const trimmed = path.trim();
  if (isAbsolute(trimmed)) throw new Error(`plugin_${field}_must_be_relative`);
  const normalized = normalize(trimmed);
  if (normalized === '.' || normalized === '..') throw new Error(`plugin_${field}_escapes_root`);
  if (normalized.split(/[\\/]+/).some(part => part === '..')) throw new Error(`plugin_${field}_escapes_root`);
  return normalized;
}

export function resolvePluginPath(rootDir: string, relativePath: string, field = 'path'): string {
  const safe = assertSafePluginRelativePath(relativePath, field);
  const root = resolve(rootDir);
  const target = resolve(root, safe);
  const rel = relative(root, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`plugin_${field}_escapes_root`);
  return target;
}

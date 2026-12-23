import { assertValidPluginId, isValidPluginId } from './ids.js';
import { isPluginDashboardDisplayName } from './dashboard-summary-contract.js';
import type {
  BotmuxPluginManifest,
  PluginPackageManifest,
  PluginServiceConfig,
} from './types.js';

const PACKAGE_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
/** A declaration may narrow, never widen, the existing 32 MiB proxy ceiling. */
export const PLUGIN_SERVICE_DECLARED_MAX_BODY_BYTES_LIMIT = 32 * 1024 * 1024;
function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid_${field}`);
  return value as Record<string, unknown>;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function readDependencies(raw: unknown): BotmuxPluginManifest['dependencies'] {
  if (raw === undefined) return undefined;
  const record = asRecord(raw, 'botmux_dependencies');
  const out: BotmuxPluginManifest['dependencies'] = {};
  if (record.plugins !== undefined) {
    if (!Array.isArray(record.plugins)) throw new Error('invalid_botmux_dependencies_plugins');
    const deps: string[] = [];
    for (const id of record.plugins) {
      if (!isValidPluginId(id)) throw new Error(`invalid_plugin_dependency:${id}`);
      if (!deps.includes(id)) deps.push(id);
    }
    if (deps.length > 0) out.plugins = deps;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function readService(raw: unknown): PluginServiceConfig | undefined {
  if (raw === undefined) return undefined;
  const record = asRecord(raw, 'botmux_service');
  const mode = record.mode === undefined ? 'manual' : record.mode;
  if (mode !== 'manual' && mode !== 'auto') throw new Error('invalid_plugin_service_mode');
  if (record.hostAdminOnly !== undefined && record.hostAdminOnly !== true) {
    throw new Error('invalid_plugin_service_host_admin_only');
  }
  if (record.nativeGateway !== undefined && record.nativeGateway !== 1) {
    throw new Error('invalid_plugin_service_native_gateway');
  }
  if (record.maxBodyBytes !== undefined && (
    typeof record.maxBodyBytes !== 'number'
    || !Number.isSafeInteger(record.maxBodyBytes)
    || record.maxBodyBytes < 1
    || record.maxBodyBytes > PLUGIN_SERVICE_DECLARED_MAX_BODY_BYTES_LIMIT
  )) {
    throw new Error('invalid_plugin_service_max_body_bytes');
  }
  return {
    mode,
    ...(record.hostAdminOnly === true ? { hostAdminOnly: true as const } : {}),
    ...(record.maxBodyBytes !== undefined ? { maxBodyBytes: record.maxBodyBytes } : {}),
    ...(record.nativeGateway === 1 ? { nativeGateway: 1 as const } : {}),
  };
}

function readDashboard(raw: unknown): BotmuxPluginManifest['dashboard'] {
  if (raw === undefined) return undefined;
  // `dashboard` was historically an unconsumed forward-compatibility field and
  // old manifests may carry arrays/other shapes. Only the new object declaration
  // is interpreted; every other legacy value remains ignored.
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record.summary !== 1) throw new Error('invalid_plugin_dashboard_summary_declaration');
  return { summary: 1 };
}

export function parseBotmuxManifest(raw: unknown): BotmuxPluginManifest {
  const record = asRecord(raw, 'botmux_manifest');
  const id = assertValidPluginId(record.id, 'botmux_plugin_id');
  const displayName = optionalString(record.displayName);
  const dashboard = readDashboard(record.dashboard);
  if (dashboard?.summary === 1 && displayName !== undefined && !isPluginDashboardDisplayName(displayName)) {
    throw new Error('invalid_plugin_display_name');
  }
  const audience = optionalString(record.audience);
  const dependencies = readDependencies(record.dependencies);
  const service = readService(record.service);
  if (record.prerequisites !== undefined && record.prerequisites !== true) throw new Error('invalid_plugin_prerequisites');
  return {
    schemaVersion: 1,
    id,
    ...(displayName ? { displayName } : {}),
    ...(audience ? { audience } : {}),
    ...(dependencies ? { dependencies } : {}),
    ...(service ? { service } : {}),
    ...(dashboard ? { dashboard } : {}),
    ...(record.prerequisites === true ? { prerequisites: true as const } : {}),
  };
}

export function parsePluginPackageManifest(raw: unknown): PluginPackageManifest {
  const record = asRecord(raw, 'package_json');
  const name = optionalString(record.name);
  const version = optionalString(record.version);
  const description = optionalString(record.description);
  if (!name) throw new Error('plugin_package_missing_name');
  if (!version) throw new Error('plugin_package_missing_version');
  if (!PACKAGE_VERSION_RE.test(version)) throw new Error('invalid_plugin_package_version');
  const botmux = parseBotmuxManifest(record.botmux);
  const keywords = Array.isArray(record.keywords)
    ? record.keywords.filter((value): value is string => typeof value === 'string')
    : undefined;
  if (!keywords?.includes('botmux-plugin')) throw new Error('plugin_package_missing_keyword');
  return {
    name,
    version,
    ...(description ? { description } : {}),
    ...(typeof record.type === 'string' ? { type: record.type } : {}),
    keywords,
    botmux,
  };
}

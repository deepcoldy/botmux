import { createHash } from 'node:crypto';
import { externalEnvInheritance } from '../external-member-env.js';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../../config.js';
import { formatUrlHost } from '../dashboard-url.js';
import { resolveBotmuxDataDir } from '../data-dir.js';
import { botmuxWrapperFiles, resolveBotmuxBin, resolveBotmuxWrapperBinDir } from '../botmux-wrapper.js';
import { writeBotmuxWrapperFiles } from '../botmux-wrapper-writer.js';
import { globalInstallUpdateLockTargetIn } from '../global-install-lock.js';
import { atomicWriteFileSync } from '../../utils/atomic-write.js';
import { withFileLock, withFileLockSync } from '../../utils/file-lock.js';
import { readPluginRegistry } from '../../services/plugin-registry-store.js';
import {
  pluginHome,
  pluginRuntimeDir,
  pluginServiceStatePath,
  pluginsHome,
} from './paths.js';
import {
  getOrCreatePluginCardActionToken,
  getOrCreatePluginCognitionTelemetryToken,
  getOrCreatePluginImUserBridgeToken,
  getOrCreatePluginObservationsToken,
  getOrCreatePluginSubstituteIntentToken,
  getOrCreatePluginWebhookToken,
} from './card-actions/auth.js';
import {
  PLUGIN_CARD_ACTION_ENDPOINT_ENV,
  PLUGIN_CARD_ACTION_TOKEN_ENV,
} from './card-actions/protocol.js';
import {
  parsePluginCognitionTelemetryContribution,
  PLUGIN_COGNITION_TELEMETRY_ENDPOINT_ENV,
  PLUGIN_COGNITION_TELEMETRY_TOKEN_ENV,
} from './cognition-telemetry/protocol.js';
import { PLUGIN_COMMANDS_ENDPOINT_ENV } from './commands/protocol.js';
import { PLUGIN_IM_USER_BRIDGE_TOKEN_ENV } from './im-user-bridge/protocol.js';
import {
  PLUGIN_OBSERVATIONS_ENDPOINT_ENV,
  PLUGIN_OBSERVATIONS_TOKEN_ENV,
} from './observations/protocol.js';
import {
  PLUGIN_SUBSTITUTE_INTENT_ENDPOINT_ENV,
  PLUGIN_SUBSTITUTE_INTENT_TOKEN_ENV,
} from './substitute-intent/protocol.js';
import { PLUGIN_WEBHOOK_TOKEN_ENV } from './webhooks/protocol.js';
import { loadPluginServiceDefinition, type PluginServiceDefinition } from './runtime.js';
import {
  NATIVE_GATEWAY_CORE_LAUNCH_ENV,
} from '../native-gateway-contract.js';
import { resolveNativeGatewayCoreLaunch } from './native-gateway-launch.js';
import { resolvePluginServiceRuntime, PLUGIN_SERVICE_RUNTIME_PLACEHOLDER_COMMAND } from './service-runtime.js';
import { readStandalonePluginSupervisorSwapJournal } from './standalone-update-journal.js';
import { changeAllPluginServicesStopped, changePluginService, pluginSupervisorAlive, readPluginProcesses, shutdownPluginSupervisor, supervisorIdentityConflict, type PluginProcessInfo } from './supervisor-client.js';
import {
  ensurePluginServicePreload, pluginServiceName, pluginSupervisorDir,
  pluginSupervisorDesiredPath, pluginSupervisorStatePath,
  readPluginSupervisorDesired, readPluginSupervisorResult, readPluginSupervisorState,
  MAX_PLUGIN_KILL_TIMEOUT_MS, MAX_PLUGIN_WATCH_DELAY_MS,
  PLUGIN_SUPERVISOR_EXTERNAL_JAVASCRIPT_RUNTIME, type PluginServiceSpec,
} from './supervisor-store.js';

export { MAX_PLUGIN_KILL_TIMEOUT_MS, MAX_PLUGIN_WATCH_DELAY_MS };
import { isAotBinary, isStandaloneBinary } from '../self-spawn.js';
import { AOT_EXTERNAL_SERVICE_SUBCOMMAND } from './external-service-entry.js';
import type { InstalledPluginRecord, PluginServiceMode, PluginServiceState } from './types.js';

export interface PluginServiceReport {
  pluginId: string;
  action: 'started' | 'already-running' | 'stopped' | 'not-running' | 'failed' | 'status' | 'deleted';
  mode?: PluginServiceMode;
  status?: string;
  pid?: number;
  port?: number;
  openUrl?: string;
  healthUrl?: string;
  warning?: string;
}

export type PluginLifecycleOperation = 'install' | 'update' | 'uninstall';

export class PluginServiceRunningError extends Error {
  readonly code = 'plugin_service_running';

  constructor(
    readonly pluginId: string,
    readonly operation: PluginLifecycleOperation,
    readonly serviceStatus: string,
    readonly pid?: number,
  ) {
    super(`plugin_service_running:${pluginId}:${operation}:${serviceStatus}${pid ? `:${pid}` : ''}`);
    this.name = 'PluginServiceRunningError';
  }
}

export class PluginServiceDeleteError extends Error {
  readonly code = 'plugin_service_delete_failed';
  readonly failures: PluginServiceReport[];

  constructor(readonly reports: PluginServiceReport[]) {
    const failures = reports.filter(report => report.action === 'failed');
    super(`plugin_service_delete_failed:${failures.map(report => report.pluginId).join(',')}`);
    this.name = 'PluginServiceDeleteError';
    this.failures = failures;
  }
}

const DEFAULT_LINK_WATCH_DELAY_MS = 2_000;

function serviceLockTarget(): string {
  mkdirSync(pluginsHome(), { recursive: true });
  return `${pluginsHome()}/service-manager`;
}

/**
 * Serializes every plugin service lifecycle mutation on one file lock so a
 * concurrent plugin start/stop/delete can't interleave. The lock covers both
 * desired-state publication and acknowledgement before lifecycle file changes.
 */
export function withPluginServiceLockSync<T>(fn: () => T): T {
  return withFileLockSync(serviceLockTarget(), fn, { maxWaitMs: 30_000 });
}

export function withPluginServiceLock<T>(fn: () => Promise<T> | T): Promise<T> {
  return withFileLock(serviceLockTarget(), async () => fn(), { maxWaitMs: 30_000 });
}

const STRICT_TCP_PORT_RE = /^[1-9]\d{0,4}$/;

export function parseValidTcpPort(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 && value <= 65_535 ? value : undefined;
  }
  if (typeof value === 'string' && STRICT_TCP_PORT_RE.test(value)) {
    const parsed = Number(value);
    return parsed >= 1 && parsed <= 65_535 ? parsed : undefined;
  }
  return undefined;
}

export function resolveDeclaredServicePort(definition: PluginServiceDefinition): number | undefined {
  return parseValidTcpPort(definition.port) ?? parseValidTcpPort(definition.pm2.env?.PORT);
}

/** Host → plugin loopback callbacks require a fixed port and a bearer token. */
const hostCallbackContributions = (record: InstalledPluginRecord): boolean =>
  !!record.contributions?.cardActions
  || !!record.contributions?.commands
  || !!record.contributions?.substituteIntent
  || !!record.contributions?.webhooks
  || !!record.contributions?.imUserBridge
  || !!record.contributions?.observations
  || !!record.contributions?.cognitionTelemetry
  || !!record.contributions?.dashboard?.some(entry => entry.summary !== undefined);

const assertHostCallbackServicePort = (
  record: InstalledPluginRecord,
  definition: PluginServiceDefinition,
): number | undefined => {
  const fixedPort = parseValidTcpPort(definition.port);
  if (!hostCallbackContributions(record)) return fixedPort;
  if (fixedPort === undefined) {
    if (record.contributions?.cardActions) throw new Error(`plugin_card_actions_fixed_port_required:${record.id}`);
    if (record.contributions?.commands) throw new Error(`plugin_commands_fixed_port_required:${record.id}`);
    if (record.contributions?.webhooks) throw new Error(`plugin_webhooks_fixed_port_required:${record.id}`);
    if (record.contributions?.imUserBridge) throw new Error(`plugin_im_user_bridge_fixed_port_required:${record.id}`);
    if (record.contributions?.observations) throw new Error(`plugin_observations_fixed_port_required:${record.id}`);
    if (record.contributions?.cognitionTelemetry) {
      throw new Error(`plugin_cognition_telemetry_fixed_port_required:${record.id}`);
    }
    if (record.contributions?.dashboard?.some(entry => entry.summary !== undefined)) {
      throw new Error(`plugin_dashboard_summary_fixed_port_required:${record.id}`);
    }
    throw new Error(`plugin_substitute_intent_fixed_port_required:${record.id}`);
  }
  return fixedPort;
};

const publicDefinitionEnv = (record: InstalledPluginRecord, definition: PluginServiceDefinition): Record<string, string> => {
  const fixedPort = assertHostCallbackServicePort(record, definition);
  const dataDir = resolveBotmuxDataDir();
  const env: Record<string, string> = {
    ...(definition.pm2.env ?? {}),
    BOTMUX_PLUGIN_ID: record.id,
    BOTMUX_PLUGIN_DIR: pluginRuntimeDir(record.id),
    BOTMUX_PLUGIN_HOME: pluginHome(record.id),
    BOTMUX_DATA_DIR: dataDir,
    BOTMUX_BIN: resolveBotmuxBin(),
  };
  // Never let a plugin manifest forge host-managed loopback bearer tokens
  // or endpoint / launch descriptors into public env / urls() or survive on
  // services without the verified capability.
  delete env[PLUGIN_CARD_ACTION_TOKEN_ENV];
  delete env[PLUGIN_CARD_ACTION_ENDPOINT_ENV];
  delete env[PLUGIN_COMMANDS_ENDPOINT_ENV];
  delete env[PLUGIN_WEBHOOK_TOKEN_ENV];
  delete env[PLUGIN_IM_USER_BRIDGE_TOKEN_ENV];
  delete env[PLUGIN_SUBSTITUTE_INTENT_TOKEN_ENV];
  delete env[PLUGIN_SUBSTITUTE_INTENT_ENDPOINT_ENV];
  delete env[PLUGIN_OBSERVATIONS_TOKEN_ENV];
  delete env[PLUGIN_OBSERVATIONS_ENDPOINT_ENV];
  delete env[PLUGIN_COGNITION_TELEMETRY_TOKEN_ENV];
  delete env[PLUGIN_COGNITION_TELEMETRY_ENDPOINT_ENV];
  // The launch descriptor is host-derived internal env, never a pm2.env value
  // that urls() can observe or a plugin can replace.
  if (record.manifest.service?.nativeGateway === 1) {
    delete env[NATIVE_GATEWAY_CORE_LAUNCH_ENV];
  }
  if (process.env.SESSION_DATA_DIR?.trim()) {
    env.SESSION_DATA_DIR = dataDir;
  }
  if (record.contributions?.cardActions) {
    env[PLUGIN_CARD_ACTION_ENDPOINT_ENV] = record.contributions.cardActions.endpoint;
  }
  if (record.contributions?.commands) {
    env[PLUGIN_COMMANDS_ENDPOINT_ENV] = record.contributions.commands.endpoint;
  }
  if (record.contributions?.substituteIntent) {
    env[PLUGIN_SUBSTITUTE_INTENT_ENDPOINT_ENV] = record.contributions.substituteIntent.endpoint;
  }
  if (record.contributions?.observations) {
    env[PLUGIN_OBSERVATIONS_ENDPOINT_ENV] = record.contributions.observations.endpoint;
  }
  if (record.contributions?.cognitionTelemetry) {
    try {
      const validated = parsePluginCognitionTelemetryContribution(record.contributions.cognitionTelemetry);
      env[PLUGIN_COGNITION_TELEMETRY_ENDPOINT_ENV] = validated.endpoint;
    } catch {
      // Never inject a tampered or malformed telemetry endpoint into service env.
    }
  }
  if (fixedPort !== undefined) env.PORT = String(fixedPort);
  return env;
};

const definitionEnv = (record: InstalledPluginRecord, definition: PluginServiceDefinition): Record<string, string> => {
  const env = publicDefinitionEnv(record, definition);
  const needsLoopbackToken = hostCallbackContributions(record)
    || resolveDeclaredServicePort(definition) !== undefined;
  const out: Record<string, string> = needsLoopbackToken
    ? {
        ...env,
        [PLUGIN_CARD_ACTION_TOKEN_ENV]: getOrCreatePluginCardActionToken(record.id),
      }
    : { ...env };
  if (record.contributions?.webhooks) {
    out[PLUGIN_WEBHOOK_TOKEN_ENV] = getOrCreatePluginWebhookToken(record.id);
  }
  if (record.contributions?.imUserBridge) {
    out[PLUGIN_IM_USER_BRIDGE_TOKEN_ENV] = getOrCreatePluginImUserBridgeToken(record.id);
  }
  if (record.contributions?.substituteIntent) {
    out[PLUGIN_SUBSTITUTE_INTENT_TOKEN_ENV] = getOrCreatePluginSubstituteIntentToken(record.id);
  }
  if (record.contributions?.observations) {
    out[PLUGIN_OBSERVATIONS_TOKEN_ENV] = getOrCreatePluginObservationsToken(record.id);
  }
  if (record.contributions?.cognitionTelemetry && env[PLUGIN_COGNITION_TELEMETRY_ENDPOINT_ENV]) {
    out[PLUGIN_COGNITION_TELEMETRY_TOKEN_ENV] = getOrCreatePluginCognitionTelemetryToken(record.id);
  }
  // Apply after every configurable env merge so neither pm2.env nor inherited
  // parent env can forge the host's launch path. This is only a path descriptor;
  // native credentials and Dashboard secrets are deliberately not added here.
  if (record.manifest.service?.nativeGateway === 1) {
    out[NATIVE_GATEWAY_CORE_LAUNCH_ENV] = JSON.stringify(resolveNativeGatewayCoreLaunch());
  }
  return out;
};

function definitionCwd(record: InstalledPluginRecord, definition: PluginServiceDefinition): string {
  const cwd = definition.pm2.cwd || pluginRuntimeDir(record.id);
  return isAbsolute(cwd) ? cwd : resolve(pluginRuntimeDir(record.id), cwd);
}

function definitionScript(record: InstalledPluginRecord, definition: PluginServiceDefinition): string {
  const script = definition.pm2.script;
  return isAbsolute(script) ? script : resolve(definitionCwd(record, definition), script);
}

function isLinkedPlugin(record: InstalledPluginRecord): boolean {
  if (record.source.type !== 'local') return false;
  if (record.source.link === true) return true;
  try {
    return lstatSync(pluginRuntimeDir(record.id)).isSymbolicLink();
  } catch {
    return false;
  }
}

function linkedWatchPath(record: InstalledPluginRecord): string {
  if (record.source.type === 'local' && record.source.spec) {
    const runtimeDir = resolve(record.source.spec, 'dist');
    const buildWatchDir = resolve(runtimeDir, 'botmux-build');
    return existsSync(buildWatchDir) ? buildWatchDir : runtimeDir;
  }
  return pluginRuntimeDir(record.id);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

function normalizeWatchDelayMs(value: unknown): number {
  return Number.isFinite(value)
    ? Math.min(MAX_PLUGIN_WATCH_DELAY_MS, Math.max(0, Math.trunc(Number(value))))
    : DEFAULT_LINK_WATCH_DELAY_MS;
}

function normalizeKillTimeoutMs(value: unknown): number | undefined {
  return Number.isFinite(value)
    ? Math.min(MAX_PLUGIN_KILL_TIMEOUT_MS, Math.max(0, Math.trunc(Number(value))))
    : undefined;
}

function serviceConfigHash(
  record: InstalledPluginRecord,
  definition: PluginServiceDefinition,
  linked: boolean,
  baseEnv: Record<string, string>,
): string {
  return createHash('sha256').update(stableJson({
    script: definitionScript(record, definition),
    cwd: definitionCwd(record, definition),
    args: definition.pm2.args ?? [],
    env: baseEnv,
    ...(externalEnvInheritance(definition.pm2.envInheritance) === 'system' ? { envInheritance: 'system' } : {}),
    autorestart: definition.pm2.autorestart !== false,
    killTimeoutMs: normalizeKillTimeoutMs(definition.pm2.killTimeoutMs) ?? null,
    watch: linked ? linkedWatchPath(record) : false,
    watchDelayMs: linked ? normalizeWatchDelayMs(definition.pm2.watchDelayMs) : null,
  })).digest('hex').slice(0, 16);
}

export function resolvePluginServiceSpec(
  record: InstalledPluginRecord,
  definition: PluginServiceDefinition,
): PluginServiceSpec {
  const linked = isLinkedPlugin(record);
  const script = definitionScript(record, definition);
  const javascript = ['.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx'].includes(extname(script));
  const baseEnv = definitionEnv(record, definition);
  const envInheritance = externalEnvInheritance(definition.pm2.envInheritance);
  const standalone = isStandaloneBinary();
  const hostBun = standalone || typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
  const env: Record<string, string> = {
    ...baseEnv,
    BOTMUX_PLUGIN_LINKED: linked ? '1' : '0',
  };
  // A standalone JIT executable contains the Bun CLI, so BUN_BE_BUN runs the
  // installed JS service with that runtime. AOT has no CLI: enter through our
  // hidden external-service module and require/import the disk entry instead.
  // https://bun.sh/docs/bundler/executables#act-as-the-bun-cli
  delete env.BUN_BE_BUN;
  const runtimeArgs: string[] = [];
  if (javascript && isAotBinary()) {
    runtimeArgs.push(AOT_EXTERNAL_SERVICE_SUBCOMMAND, envInheritance === 'system' ? '--no-dotenv' : '--dotenv');
  } else {
    // Recognized JS uses the host runtime, so Node gets no Bun-only flag.
    // Direct executables are derived separately on every spawn below.
    if (javascript && envInheritance === 'system' && hostBun) {
      runtimeArgs.push('--no-env-file');
    }
    if (javascript && standalone) {
      env.BUN_BE_BUN = '1';
      runtimeArgs.push('--preload', ensurePluginServicePreload());
    }
  }
  const watchDelayMs = normalizeWatchDelayMs(definition.pm2.watchDelayMs);
  const killTimeoutMs = normalizeKillTimeoutMs(definition.pm2.killTimeoutMs);
  const baseConfigHash = serviceConfigHash(record, definition, linked, baseEnv);
  const jsRuntime = javascript
    ? {
        resolveOnSpawn: 'javascript' as const,
        pluginId: record.id,
        script,
        args: [...(definition.pm2.args ?? [])],
        baseConfigHash,
      }
    : undefined;
  const runtime = !javascript && envInheritance === 'system'
    ? {
        resolveOnSpawn: 'shebang' as const,
        pluginId: record.id,
        script,
        args: [...(definition.pm2.args ?? [])],
        baseConfigHash,
      }
    : undefined;
  const spec: PluginServiceSpec = {
    name: pluginServiceName(record.id), appId: '', botIndex: -1,
    logBaseName: record.id,
    external: {
      command: javascript ? process.execPath : script,
      args: [...runtimeArgs, ...(javascript ? [script] : []), ...(definition.pm2.args ?? [])],
      cwd: definitionCwd(record, definition), env,
      ...(envInheritance === 'system' ? { envInheritance } : {}),
      ...(runtime ? { runtime } : {}),
      ...(jsRuntime ? { jsRuntime } : {}),
      autorestart: definition.pm2.autorestart !== false,
      ...(killTimeoutMs !== undefined ? { killTimeoutMs } : {}),
      configHash: baseConfigHash,
    },
    ...(linked ? { watch: { path: linkedWatchPath(record), delayMs: watchDelayMs } } : {}),
  };
  if (!runtime && !jsRuntime) return spec;
  const resolved = resolvePluginServiceRuntime(spec);
  if (jsRuntime) {
    // Keep the fully-resolved JIT BUN_BE_BUN launch environment in desired.json:
    // a <= v3.83.1 supervisor ignores jsRuntime and must be able to run this
    // command/argv directly. New supervisors delete and derive it on every spawn.
    return resolved;
  }
  const persistedEnv = { ...resolved.external.env };
  delete persistedEnv.BUN_BE_BUN;
  return {
    ...resolved,
    external: {
      ...resolved.external,
      // A recovering legacy host ignores `runtime` but must not inherit the
      // current script in its executable/argv. Only the new spawn-time resolver
      // may turn this stable wire form back into a real launch.
      command: PLUGIN_SERVICE_RUNTIME_PLACEHOLDER_COMMAND,
      args: [],
      env: persistedEnv,
    },
  };
}

function findService(name: string): PluginProcessInfo | undefined {
  return readPluginProcesses().find(app => app.name === name);
}

function isStoppedService(app: PluginProcessInfo): boolean {
  // Requires BOTH no live pid and a terminal status. An 'unknown' row keeps its
  // live pid (birth identity unreadable/unmatched), so it never counts as
  // stopped: uninstall/update must fail closed rather than touch a process that
  // is still running but cannot be verified.
  return app.pid === undefined && (app.status === 'stopped' || app.status === 'errored');
}

export function assertPluginServiceStopped(pluginId: string, operation: PluginLifecycleOperation): void {
  const app = findService(pluginServiceName(pluginId));
  if (!app || isStoppedService(app)) return;
  throw new PluginServiceRunningError(pluginId, operation, app.status ?? 'unknown', app.pid);
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
}

export function rewriteLoopbackServiceUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const url = new URL(rawUrl);
    // The WHATWG hostname setter silently drops a bare IPv6 literal (`::1`), so
    // pass the bracketed form or the loopback rewrite would no-op.
    if (isLoopbackHost(url.hostname)) {
      url.hostname = formatUrlHost(config.dashboard.externalHost);
    }
    return url.toString();
  } catch {
    return rawUrl;
  }
}

export function serviceUrls(record: InstalledPluginRecord, definition: PluginServiceDefinition): Pick<PluginServiceState, 'port' | 'openUrl' | 'healthUrl'> {
  const env = publicDefinitionEnv(record, definition);
  const port = resolveDeclaredServicePort(definition);
  const host = formatUrlHost(config.dashboard.externalHost);
  const urls = definition.urls?.({ host, env, ...(port !== undefined ? { port } : {}) }) ?? {};
  return {
    ...(port !== undefined ? { port } : {}),
    ...(urls.openUrl ? { openUrl: rewriteLoopbackServiceUrl(urls.openUrl) } : port !== undefined ? { openUrl: `http://${host}:${port}/` } : {}),
    ...(urls.healthUrl ? { healthUrl: rewriteLoopbackServiceUrl(urls.healthUrl) } : {}),
  };
}

export function readPluginServiceState(pluginId: string): PluginServiceState | undefined {
  const file = pluginServiceStatePath(pluginId);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as PluginServiceState
      : undefined;
  } catch {
    return undefined;
  }
}

function writeServiceState(record: InstalledPluginRecord, definition: PluginServiceDefinition, app: PluginProcessInfo | undefined): PluginServiceState {
  const runtimeDir = pluginRuntimeDir(record.id);
  const runtimeRealpath = existsSync(runtimeDir) ? realpathSync(runtimeDir) : undefined;
  const state: PluginServiceState = {
    pluginId: record.id,
    version: record.version,
    runtimeDir,
    ...(runtimeRealpath ? { runtimeRealpath } : {}),
    updatedAt: new Date().toISOString(),
    status: app?.status ?? 'stopped',
    ...(typeof app?.pid === 'number' ? { pid: app.pid } : {}),
    ...(typeof app?.processStart === 'string' && app.processStart ? { processStart: app.processStart } : {}),
    ...serviceUrls(record, definition),
    processName: pluginServiceName(record.id),
    supervisor: 'builtin',
  };
  const file = pluginServiceStatePath(record.id);
  mkdirSync(dirname(file), { recursive: true });
  atomicWriteFileSync(file, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  return state;
}

function deleteServiceState(pluginId: string): void {
  rmSync(pluginServiceStatePath(pluginId), { force: true });
}

function selectedRecords(pluginIds?: readonly string[], autoOnly = false): InstalledPluginRecord[] {
  const registry = readPluginRegistry();
  const selected = pluginIds ? new Set(pluginIds) : undefined;
  return Object.values(registry.plugins)
    .filter(record => !selected || selected.has(record.id))
    .filter(record => !!record.manifest.service)
    .filter(record => !autoOnly || record.manifest.service?.mode === 'auto')
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Capture manually started services when planning an explicit service restart. */
export async function snapshotRunningManualPluginServiceIds(): Promise<string[]> {
  return withPluginServiceLock(async () => {
    return selectRunningManualPluginServiceIds(selectedRecords(), readPluginProcesses());
  });
}

export function selectRunningManualPluginServiceIds(
  records: readonly InstalledPluginRecord[],
  processes: readonly PluginProcessInfo[],
): string[] {
  const apps = new Map(processes.map(app => [app.name, app]));
  return records
    .filter(record => record.manifest.service?.mode === 'manual')
    .filter(record => {
      const app = apps.get(pluginServiceName(record.id));
      return !!app
        && app.status !== 'stopped'
        && app.status !== 'errored'
        && ((typeof app.pid === 'number' && app.pid > 1)
          || app.status === 'online'
          || app.status === 'launching');
    })
    .map(record => record.id);
}

function reportFromState(
  record: InstalledPluginRecord,
  action: PluginServiceReport['action'],
  state?: PluginServiceState,
  warning?: string,
): PluginServiceReport {
  return {
    pluginId: record.id,
    action,
    mode: record.manifest.service?.mode,
    ...(state?.status ? { status: state.status } : {}),
    ...(typeof state?.pid === 'number' ? { pid: state.pid } : {}),
    ...(typeof state?.port === 'number' ? { port: state.port } : {}),
    ...(typeof state?.openUrl === 'string' ? { openUrl: state.openUrl } : {}),
    ...(typeof state?.healthUrl === 'string' ? { healthUrl: state.healthUrl } : {}),
    ...(warning ? { warning } : {}),
  };
}

async function startService(record: InstalledPluginRecord, definition: PluginServiceDefinition): Promise<'started' | 'already-running'> {
  const spec = resolvePluginServiceSpec(record, definition);
  const existing = findService(spec.name);
  const hasSupervisorFiles = existsSync(pluginSupervisorDesiredPath()) || existsSync(pluginSupervisorStatePath());
  const desiredRunning = !hasSupervisorFiles
    || readPluginSupervisorDesired().services[record.id]?.running === true;
  const alreadyRunning = existing?.status === 'online'
    && typeof existing.pid === 'number' && existing.pid > 1
    && typeof existing.configHash === 'string' && existing.configHash === spec.external.configHash
    && desiredRunning;
  await changePluginService(record.id, 'start', spec);
  if (alreadyRunning) return 'already-running';
  return 'started';
}

function ensureBotmuxBinWrapperIfAbsent(): void {
  if (process.env.BOTMUX_NO_CLAIM === '1') return;
  const binPath = resolveBotmuxBin();
  if (existsSync(binPath)) return;
  const binDir = dirname(binPath);
  if (resolve(binDir) !== resolve(resolveBotmuxWrapperBinDir())) return;
  try {
    const standalone = isStandaloneBinary();
    let files;
    if (standalone) {
      let binaryPath = process.execPath;
      try { binaryPath = realpathSync(binaryPath); } catch { /* fall back to process.execPath */ }
      if (
        !isAbsolute(binaryPath)
        || binaryPath.startsWith('/$bunfs/')
        || binaryPath.endsWith(' (deleted)')
        || !existsSync(binaryPath)
      ) {
        return;
      }
      files = botmuxWrapperFiles('', binaryPath, process.platform, true);
    } else {
      const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
      const cliCandidates = [
        join(root, 'cli.js'),
        join(dirname(root), 'dist', 'cli.js'),
      ];
      const cliScript = cliCandidates.find(candidate => existsSync(candidate));
      if (!cliScript) return;
      files = botmuxWrapperFiles(cliScript, process.execPath, process.platform, false);
    }
    const missingFiles = files.filter(file => !existsSync(join(binDir, file.name)));
    if (missingFiles.length === 0) return;
    const dataDir = resolveBotmuxDataDir();
    mkdirSync(dataDir, { recursive: true });
    writeBotmuxWrapperFiles({
      binDir,
      files: missingFiles,
      runningExecutable: process.execPath,
      lockTarget: globalInstallUpdateLockTargetIn(dataDir),
    });
  } catch {
    // Best-effort only: never block plugin service start on wrapper lock contention
    // or read-only filesystems.
  }
}

function needsPluginSupervisorRuntimeConvergence(): boolean {
  if (readStandalonePluginSupervisorSwapJournal()) return true;
  const current = readPluginSupervisorResult();
  const alive = current !== undefined && pluginSupervisorAlive(current);
  return alive && !current.capabilities?.includes(PLUGIN_SUPERVISOR_EXTERNAL_JAVASCRIPT_RUNTIME);
}

async function convergePluginSupervisorRuntime(): Promise<void> {
  if (!needsPluginSupervisorRuntimeConvergence()) return;
  // Reuse the durable compile-mode handoff so a crash between stop and resume
  // cannot erase operator intent. The dynamic import avoids a module cycle:
  // standalone-update-handoff uses this module's lifecycle lock.
  const { prepareStandalonePluginSupervisorSwap } = await import('./standalone-update-handoff.js');
  const resume = await prepareStandalonePluginSupervisorSwap({
    requireCapabilities: [PLUGIN_SUPERVISOR_EXTERNAL_JAVASCRIPT_RUNTIME],
  });
  await resume();
}

export async function startPluginServices(
  pluginIds?: readonly string[],
  options: { autoOnly?: boolean } = {},
): Promise<PluginServiceReport[]> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await convergePluginSupervisorRuntime();
    const result = await withPluginServiceLock(async (): Promise<PluginServiceReport[] | null> => {
      if (needsPluginSupervisorRuntimeConvergence()) return null;
      const records = selectedRecords(pluginIds, options.autoOnly === true);
      if (records.length > 0) ensureBotmuxBinWrapperIfAbsent();
      const reports: PluginServiceReport[] = [];
      for (const record of records) {
        try {
          const definition = await loadPluginServiceDefinition(record);
          if (!definition) continue;
          const action = await startService(record, definition);
          const app = findService(pluginServiceName(record.id));
          const state = writeServiceState(record, definition, app);
          reports.push(reportFromState(record, action, state));
        } catch (err: any) {
          reports.push(reportFromState(record, 'failed', readPluginServiceState(record.id), err?.message ?? String(err)));
        }
      }
      return reports;
    });
    if (result !== null) return result;
  }
  throw new Error('plugin_supervisor_convergence_incomplete');
}

export async function stopPluginServices(
  pluginIds?: readonly string[],
  options: { autoOnly?: boolean; shutdownSupervisor?: boolean } = {},
): Promise<PluginServiceReport[]> {
  return withPluginServiceLock(async () => {
    const beforeShutdown = options.shutdownSupervisor ? (() => {
      try { return readPluginProcesses(); } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // A dead result may have lost its process projection. Recovery below
        // reconstructs it; corrupt rows and identity conflicts remain fatal.
        if (message === 'plugin_supervisor_missing_process_state'
          || message.startsWith('plugin_supervisor_missing_process:')) return [];
        throw error;
      }
    })() : undefined;
    const desired = options.shutdownSupervisor ? readPluginSupervisorDesired() : undefined;
    const result = options.shutdownSupervisor ? readPluginSupervisorResult() : undefined;
    const hostState = options.shutdownSupervisor ? readPluginSupervisorState() : undefined;
    const unfinishedProcs = !!hostState?.procs.some(
      proc => proc.pid > 1 || proc.status === 'online' || proc.status === 'launching',
    );
    const recoveryEvidence = result !== undefined
      || existsSync(join(pluginSupervisorDir(), 'owner.lock'))
      || (hostState?.supervisorPid ?? 0) > 0
      || unfinishedProcs;
    const shutdownIncomplete = !!desired && (
      Object.values(desired.services).some(item => item.running)
      || existsSync(join(pluginSupervisorDir(), 'owner.lock'))
      || (hostState?.supervisorPid ?? 0) > 0
      || unfinishedProcs
      || (result !== undefined && !hostState)
    );
    const atomicRecovery = shutdownIncomplete && !pluginSupervisorAlive(result)
      && recoveryEvidence && !supervisorIdentityConflict(result);
    if (atomicRecovery) {
      // Cover running desired AND unfinished owner state BEFORE any per-member
      // stopped shortcut or recovery launch. Even desired.running=false must
      // not strand a live owner lock / supervisorPid / process projection.
      await changeAllPluginServicesStopped();
    }
    const reports: PluginServiceReport[] = [];
    for (const record of selectedRecords(pluginIds, options.autoOnly === true)) {
      try {
        const definition = await loadPluginServiceDefinition(record);
        if (!definition) continue;
        const name = pluginServiceName(record.id);
        const before = beforeShutdown?.find(item => item.name === name) ?? findService(name);
        if (!before) {
          const state = writeServiceState(record, definition, before);
          reports.push(reportFromState(record, 'not-running', state));
          continue;
        }
        if (!options.shutdownSupervisor || (!atomicRecovery && !isStoppedService(before))) {
          const desiredRunning = readPluginSupervisorDesired().services[record.id]?.running === true;
          const skipLaunch = !options.shutdownSupervisor && isStoppedService(before) && !desiredRunning;
          await changePluginService(record.id, 'stop', undefined, {
            existingSupervisorOnly: options.shutdownSupervisor,
            ...(skipLaunch ? { allowSupervisorLaunch: false } : {}),
          });
        }
        const app = findService(name);
        const state = writeServiceState(record, definition, app);
        reports.push(reportFromState(record, isStoppedService(before) ? 'not-running' : 'stopped', state));
      } catch (err: any) {
        reports.push(reportFromState(record, 'failed', readPluginServiceState(record.id), err?.message ?? String(err)));
      }
    }
    if (options.shutdownSupervisor) {
      // When a handoff is pending, publish an explicit stop-all fence even if
      // its projection already stopped every member. Otherwise a later resume
      // from its own internal stops. No host is spawned solely for this fence.
      let fenceError: unknown;
      if (readStandalonePluginSupervisorSwapJournal()) {
        try {
          await changePluginService('', 'stop-all', undefined, { allowSupervisorLaunch: false });
        } catch (error) { fenceError = error; }
      }
      const failures = reports.filter(report => report.action === 'failed');
      if (failures.length > 0) {
        throw new Error(`plugin_service_stop_failed:${failures.map(report => `${report.pluginId}:${report.warning}`).join(';')}`);
      }
      if (fenceError) throw fenceError;
      await shutdownPluginSupervisor();
    }
    return reports;
  });
}

export async function deletePluginServicesUnlocked(pluginIds?: readonly string[]): Promise<PluginServiceReport[]> {
  const reports: PluginServiceReport[] = [];
  for (const record of selectedRecords(pluginIds)) {
    try {
      const name = pluginServiceName(record.id);
      if (findService(name)) {
        await changePluginService(record.id, 'remove');
        const remaining = findService(name);
        if (remaining) {
          throw new Error(`plugin_delete_not_applied:${name}:${remaining.status ?? 'unknown'}`);
        }
      }
      deleteServiceState(record.id);
      reports.push(reportFromState(record, 'deleted', undefined));
    } catch (err: any) {
      reports.push(reportFromState(record, 'failed', readPluginServiceState(record.id), err?.message ?? String(err)));
    }
  }
  return reports;
}

/** Destructive lifecycle callers use the strict variant so a supervisor failure
 * aborts before registry/runtime/binding cleanup can begin. */
export async function deletePluginServicesOrThrowUnlocked(
  pluginIds?: readonly string[],
): Promise<PluginServiceReport[]> {
  const reports = await deletePluginServicesUnlocked(pluginIds);
  if (reports.some(report => report.action === 'failed')) {
    throw new PluginServiceDeleteError(reports);
  }
  return reports;
}

export async function deletePluginServices(pluginIds?: readonly string[]): Promise<PluginServiceReport[]> {
  return withPluginServiceLock(() => deletePluginServicesUnlocked(pluginIds));
}

export async function listPluginServiceStatus(): Promise<PluginServiceReport[]> {
  // Keep each status snapshot ordered against lifecycle mutations. Reading it
  // never starts a supervisor or a service.
  return withPluginServiceLock(async () => {
    const reports: PluginServiceReport[] = [];
    for (const record of selectedRecords()) {
      try {
        const definition = await loadPluginServiceDefinition(record);
        if (!definition) continue;
        const app = findService(pluginServiceName(record.id));
        const state = writeServiceState(record, definition, app);
        reports.push(reportFromState(record, 'status', state));
      } catch (err: any) {
        reports.push(reportFromState(record, 'failed', readPluginServiceState(record.id), err?.message ?? String(err)));
      }
    }
    return reports;
  });
}

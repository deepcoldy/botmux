import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { botmuxHome } from './paths.js';
import { assertValidPluginId } from './ids.js';
import type { FleetBotSpec } from '../fleet-supervisor.js';
import { parseFleetState } from '../fleet-state-store.js';
import { assertProjectionIdentity } from '../fleet-supervisor-policy.js';
import { atomicWriteFileSync } from '../../utils/atomic-write.js';
import { externalEnvInheritance } from '../external-member-env.js';

/** Plugin services have their own instance of the shared fleet supervisor so
 * ordinary bot restarts and --with-plugin retain their existing semantics. */
export const pluginSupervisorDir = () => join(botmuxHome(), 'plugin-supervisor');
export const pluginSupervisorStatePath = () => join(pluginSupervisorDir(), 'state.json');
export const pluginSupervisorDesiredPath = () => join(pluginSupervisorDir(), 'desired.json');
export const pluginSupervisorResultPath = () => join(pluginSupervisorDir(), 'result.json');
export const pluginSupervisorSwapJournalPath = () => join(pluginSupervisorDir(), 'update-handoff.json');
export const pluginServiceName = (id: string) => `botmux-plugin-${assertValidPluginId(id)}`;

/** Present only in hosts that enforce externalParentEnv at the final spawn
 * boundary. Legacy hosts omit the whole capabilities field. */
export const PLUGIN_SUPERVISOR_EXTERNAL_ENV_INHERITANCE = 'external-env-inheritance-v1';
/** Hosts that re-resolve spec.external.runtime before every actual spawn. */
export const PLUGIN_SUPERVISOR_EXTERNAL_RUNTIME_RESOLUTION = 'external-runtime-resolution-v1';
/** Hosts that understand jsRuntime without treating it as a direct executable.
 * v3.83.1 and earlier interpret EVERY truthy external.runtime as a shebang
 * record, so JavaScript metadata must never use that field on the wire. */
export const PLUGIN_SUPERVISOR_EXTERNAL_JAVASCRIPT_RUNTIME = 'external-javascript-runtime-v1';

export interface PluginJavaScriptRuntime {
  resolveOnSpawn: 'javascript';
  pluginId: string;
  script: string;
  args: string[];
  baseConfigHash: string;
}

/** Bun reads BUN_BE_BUN before loading the entry. Remove that bootstrap-only
 * switch before plugin code runs, or nested botmux commands enter Bun's CLI.
 * A preload preserves the script's normal argv and require.main semantics. */
export function ensurePluginServicePreload(): string {
  const path = join(pluginSupervisorDir(), 'service-preload.cjs');
  mkdirSync(pluginSupervisorDir(), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(path, 'delete process.env.BUN_BE_BUN;\n', { mode: 0o600, followTargetSymlink: false });
  return path;
}

/** The general fleet reader tolerates partial historical records. Lifecycle
 * guards need stricter evidence: dropping a malformed row could hide a child. */
export function readPluginSupervisorState() {
  const file = pluginSupervisorStatePath();
  if (!existsSync(file)) return null;
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const state = parseFleetState(raw);
  if (!state || !Array.isArray(raw.procs) || raw.procs.length !== state.procs.length
    || raw.procs.some((p: any) => !p || !Number.isSafeInteger(p.pid) || p.pid < 0
      || !['online', 'launching', 'stopped', 'errored'].includes(p.status))) {
    throw new Error('plugin_supervisor_invalid_process_state');
  }
  assertProjectionIdentity(state.procs);
  return state;
}

export interface PluginServiceSpec extends FleetBotSpec {
  external: NonNullable<FleetBotSpec['external']> & {
    /** Stable JavaScript launch inputs, ignored by legacy supervisors. */
    jsRuntime?: PluginJavaScriptRuntime;
  };
  watch?: { path: string; delayMs: number };
}

/** Normalize the short-lived v3.84.0 JavaScript wire record before republishing.
 * Older supervisors safely ignore jsRuntime and execute the already-resolved
 * command/args; new supervisors re-resolve those stable inputs at every spawn. */
export function normalizePluginServiceSpec(spec: PluginServiceSpec): PluginServiceSpec {
  const runtime = spec.external.runtime;
  const historical = runtime?.resolveOnSpawn === 'javascript'
    ? { ...runtime, resolveOnSpawn: 'javascript' as const }
    : undefined;
  if (!historical) return spec;
  const { runtime: _legacy, ...external } = spec.external;
  return {
    ...spec,
    external: { ...external, jsRuntime: spec.external.jsRuntime ?? historical },
  };
}

export interface PluginSupervisorDesired {
  revision: string;
  target: string;
  services: Record<string, { spec: PluginServiceSpec; running: boolean; intentRevision?: string }>;
}

export interface PluginSupervisorResult {
  revision: string;
  pid: number;
  processStart?: string;
  capabilities?: string[];
  error?: string;
}

/** Corrupt state is uncertainty, never evidence that a service is stopped. */
export function readPluginSupervisorDesired(file = pluginSupervisorDesiredPath()): PluginSupervisorDesired {
  if (!existsSync(file)) return { revision: '', target: '', services: {} };
  const value = JSON.parse(readFileSync(file, 'utf8')) as PluginSupervisorDesired;
  if (!value || typeof value.revision !== 'string' || typeof value.target !== 'string'
    || !value.services || typeof value.services !== 'object' || Array.isArray(value.services)) {
    throw new Error('plugin_supervisor_invalid_desired_state');
  }
  if (value.target) assertValidPluginId(value.target);
  for (const [id, item] of Object.entries(value.services)) {
    if (item?.spec?.name !== pluginServiceName(id) || !item.spec.external
      || typeof item.running !== 'boolean' || typeof item.spec.external.command !== 'string'
      || (item.intentRevision !== undefined && typeof item.intentRevision !== 'string')) {
      throw new Error(`plugin_supervisor_invalid_spec:${id}`);
    }
    externalEnvInheritance(item.spec.external.envInheritance);
  }
  return value;
}

export function readPluginSupervisorResult(): PluginSupervisorResult | undefined {
  const file = pluginSupervisorResultPath();
  if (!existsSync(file)) return undefined;
  const value = JSON.parse(readFileSync(file, 'utf8')) as PluginSupervisorResult;
  if (!value || typeof value.revision !== 'string' || !Number.isSafeInteger(value.pid) || value.pid <= 1
    || (value.processStart !== undefined && typeof value.processStart !== 'string')
    || (value.capabilities !== undefined
      && (!Array.isArray(value.capabilities) || value.capabilities.some(item => typeof item !== 'string')))
    || (value.error !== undefined && typeof value.error !== 'string')) {
    throw new Error('plugin_supervisor_invalid_result');
  }
  return value;
}

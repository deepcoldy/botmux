import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { assertSafePluginRelativePath, resolvePluginPath } from './paths.js';
import { loadSkillPackage } from '../skills/package.js';
import { pluginCardActionSelectorOverlapsBotmux } from '../card-action-namespace.js';
import { isBuiltinSlashCommandName } from '../command-schema.js';
import { PASSTHROUGH_COMMANDS, SLASH_COMMAND_SHAPE } from '../passthrough-commands.js';
import type {
  BotmuxPluginManifest,
  PluginCliCommandIndexEntry,
  PluginCardActionsContribution,
  PluginCognitionTelemetryContribution,
  PluginCommandEntry,
  PluginCommandsContribution,
  PluginImUserBridgeContribution,
  PluginMcpServer,
  PluginObservationsContribution,
  PluginServiceMode,
  PluginWebhooksContribution,
  ScannedPluginContributions,
} from './types.js';
import { parsePluginCognitionTelemetryContribution } from './cognition-telemetry/protocol.js';
import { parsePluginImUserBridgeContribution } from './im-user-bridge/protocol.js';
import { parsePluginObservationsContribution } from './observations/protocol.js';
import {
  assertWebhookRoutesAvoidReservedEndpoints,
  collectReservedPluginCallbackEndpoints,
  parsePluginWebhooksContribution,
} from './webhooks/protocol.js';
import {
  isValidProtectedMcpCapabilityId,
  PROTECTED_MCP_SECRET_FD_ENV,
} from '../protected-mcp-capabilities.js';
import { normalizeProtectedHttpEgressPolicy } from '../protected-http-egress.js';
import { scanPluginBytedcliOperationPresets } from './bytedcli-operation-presets.js';
import { parsePluginSubstituteIntentContribution } from './substitute-intent/protocol.js';
import { PLUGIN_DASHBOARD_SUMMARY_ENDPOINT } from './dashboard-summary-contract.js';

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function optionalRecord(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid_${field}`);
  return value as Record<string, unknown>;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function readCommand(raw: unknown, field: string): string[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error(`invalid_${field}`);
  const command = raw.map(part => typeof part === 'string' ? part.trim() : '').filter(Boolean);
  if (command.length !== raw.length || command.length === 0) throw new Error(`invalid_${field}`);
  return command.map((part) => {
    if (part.startsWith('./')) {
      const normalized = assertSafePluginRelativePath(part, field).replace(/\\/g, '/');
      return `./${normalized}`;
    }
    if (/^\.\.[\\/]/.test(part)) assertSafePluginRelativePath(part, field);
    return part;
  });
}

function readEnv(raw: unknown, field: string): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  const record = optionalRecord(raw, field);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`invalid_plugin_env_key:${key}`);
    if (typeof value !== 'string') throw new Error(`invalid_plugin_env_value:${key}`);
    out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function readHeaders(raw: unknown, field: string): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  const record = optionalRecord(raw, field);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!key.trim() || /[\r\n]/.test(key)) throw new Error(`invalid_plugin_mcp_header:${key}`);
    if (typeof value !== 'string' || /[\r\n]/.test(value)) throw new Error(`invalid_plugin_mcp_header_value:${key}`);
    out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function readMcpServer(raw: unknown, source: string, runtimeDir: string, name: string): PluginMcpServer {
  const record = optionalRecord(raw, `mcp_${source}`);
  const transport = record.transport === undefined ? 'stdio' : record.transport;
  if (transport === 'streamable-http') {
    if (record.protectedCapability !== undefined) {
      throw new Error(`protected_capability_requires_stdio:${name}`);
    }
    if (record.protectedEgressPolicy !== undefined) {
      throw new Error(`protected_egress_policy_requires_stdio:${name}`);
    }
    const url = optionalString(record.url);
    if (!url) throw new Error(`invalid_plugin_mcp_url:${name}`);
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new Error(`invalid_plugin_mcp_url:${name}`); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`invalid_plugin_mcp_url_protocol:${name}`);
    }
    const headers = readHeaders(record.headers, `mcp_headers_${name}`);
    return { name, transport, url: parsed.toString(), ...(headers ? { headers } : {}) };
  }
  if (transport !== 'stdio') throw new Error(`invalid_plugin_mcp_transport:${name}`);
  const command = readCommand(record.command, `mcp_command_${name}`);
  const env = readEnv(record.env, `mcp_env_${name}`);
  if (env?.[PROTECTED_MCP_SECRET_FD_ENV] !== undefined) {
    throw new Error(`reserved_plugin_mcp_env:${PROTECTED_MCP_SECRET_FD_ENV}`);
  }
  const protectedCapability = record.protectedCapability;
  if (protectedCapability !== undefined && !isValidProtectedMcpCapabilityId(protectedCapability)) {
    throw new Error(`invalid_plugin_mcp_protected_capability:${name}`);
  }
  const protectedEgressPolicy = record.protectedEgressPolicy === undefined
    ? undefined
    : normalizeProtectedHttpEgressPolicy(record.protectedEgressPolicy);
  if (record.protectedEgressPolicy !== undefined && !protectedEgressPolicy) {
    throw new Error(`invalid_plugin_mcp_protected_egress_policy:${name}`);
  }
  const templated = [...command, ...Object.values(env ?? {})].find(value => /\$\{[^}]+\}/.test(value));
  if (templated) throw new Error(`unsupported_plugin_mcp_runtime_template:${name}`);
  for (const part of command) {
    if (!part.startsWith('./')) continue;
    const target = resolvePluginPath(runtimeDir, part, `mcp_command_${name}`);
    if (!existsSync(target)) throw new Error(`plugin_mcp_command_path_not_found:${name}:${part}`);
  }
  return {
    name,
    transport,
    command,
    ...(env ? { env } : {}),
    ...(protectedCapability ? { protectedCapability } : {}),
    ...(protectedEgressPolicy ? { protectedEgressPolicy } : {}),
  };
}

function readCliCommands(raw: unknown): PluginCliCommandIndexEntry[] {
  const record = optionalRecord(raw, 'cli_commands');
  if (record.schemaVersion !== 1) throw new Error('invalid_plugin_cli_commands_schema');
  if (!Array.isArray(record.commands)) throw new Error('invalid_plugin_cli_commands');
  const commands: PluginCliCommandIndexEntry[] = [];
  const seen = new Set<string>();
  for (const rawCommand of record.commands) {
    const command = optionalRecord(rawCommand, 'cli_command');
    const name = optionalString(command.name);
    if (!name || !/^[a-z][a-z0-9._:-]{0,63}$/.test(name)) throw new Error('invalid_plugin_cli_command_name');
    if (seen.has(name)) throw new Error(`duplicate_plugin_cli_command:${name}`);
    seen.add(name);
    const description = optionalString(command.description);
    commands.push({ name, ...(description ? { description } : {}) });
  }
  return commands;
}

function scanSkills(runtimeDir: string, pluginId: string): ScannedPluginContributions['skills'] {
  const root = join(runtimeDir, 'skills');
  if (!isDirectory(root)) return undefined;
  const skills = readdirSync(root)
    .filter(name => isDirectory(join(root, name)) && isFile(join(root, name, 'SKILL.md')))
    .sort()
    .map((name) => {
      const path = `skills/${name}`;
      const skill = loadSkillPackage(join(runtimeDir, path), {
        source: { type: 'plugin', pluginId, root: runtimeDir },
      });
      return { name: skill.name, path };
    });
  return skills.length > 0 ? skills : undefined;
}

function scanMcp(runtimeDir: string, pluginId: string): ScannedPluginContributions['mcp'] {
  const rel = 'mcp/index.json';
  if (!isFile(join(runtimeDir, rel))) return undefined;
  const file = resolvePluginPath(runtimeDir, rel, 'mcp_entry');
  return readMcpServer(JSON.parse(readFileSync(file, 'utf-8')), rel, runtimeDir, pluginId);
}

function scanDashboard(runtimeDir: string, pluginId: string, summaryOptIn: boolean): ScannedPluginContributions['dashboard'] {
  const entry = 'dashboard/index.js';
  const summaryPath = 'dashboard/summary.json';
  const hasEntry = isFile(join(runtimeDir, entry));
  if (!summaryOptIn) {
    // summary.json may be an existing page-local static asset. File existence
    // alone must never change the install/update contract of an old plugin.
    return hasEntry ? [{ id: pluginId, route: `#/plugins/${pluginId}`, entry }] : undefined;
  }
  if (!hasEntry) throw new Error('plugin_dashboard_summary_entry_required');
  if (!isFile(join(runtimeDir, summaryPath))) throw new Error('plugin_dashboard_summary_file_required');
  const record = optionalRecord(JSON.parse(readFileSync(join(runtimeDir, summaryPath), 'utf-8')), 'dashboard_summary');
  if (record.schemaVersion !== 1) throw new Error('invalid_plugin_dashboard_summary_schema');
  if (record.endpoint !== undefined && record.endpoint !== PLUGIN_DASHBOARD_SUMMARY_ENDPOINT) {
    throw new Error('invalid_plugin_dashboard_summary_endpoint');
  }
  const summary = { schemaVersion: 1 as const, endpoint: PLUGIN_DASHBOARD_SUMMARY_ENDPOINT };
  return [{ id: pluginId, route: `#/plugins/${pluginId}`, entry, summary }];
}

function scanCli(runtimeDir: string): ScannedPluginContributions['cli'] {
  const entry = 'cli/index.js';
  const commandsPath = 'cli/commands.json';
  const hasEntry = isFile(join(runtimeDir, entry));
  const hasCommands = isFile(join(runtimeDir, commandsPath));
  if (!hasEntry && !hasCommands) return undefined;
  if (!hasEntry) throw new Error('plugin_cli_entry_not_found');
  if (!hasCommands) throw new Error('plugin_cli_commands_not_found');
  const commands = readCliCommands(JSON.parse(readFileSync(join(runtimeDir, commandsPath), 'utf-8')));
  return { entry, commandsPath, commands };
}

function scanService(runtimeDir: string, mode: PluginServiceMode | undefined): ScannedPluginContributions['service'] {
  const entry = 'service/index.js';
  const exists = isFile(join(runtimeDir, entry));
  if (!exists && !mode) return undefined;
  if (exists && !mode) throw new Error('plugin_service_missing_manifest');
  if (!exists && mode) throw new Error('plugin_service_entry_not_found');
  return { entry, mode: mode! };
}

const isCardActionSelector = (value: unknown): value is string => {
  return typeof value === 'string'
    && value === value.trim()
    && Array.from(value).length > 0
    && Array.from(value).length <= 256
    && !/[\u0000-\u001f\u007f]/.test(value);
};

const readCardActionSelectors = (raw: unknown, field: 'actions' | 'actionPrefixes'): string[] | undefined => {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error(`invalid_plugin_card_${field}`);
  const selectors = raw.map((value) => {
    if (!isCardActionSelector(value)) {
      throw new Error(`invalid_plugin_card_${field}_selector`);
    }
    if (pluginCardActionSelectorOverlapsBotmux(
      value,
      field === 'actions' ? 'action' : 'prefix',
    )) {
      throw new Error(`plugin_card_${field}_selector_reserved:${value}`);
    }
    return value;
  });
  const seen = new Set(selectors);
  if (seen.size !== selectors.length) {
    const duplicate = selectors.find((value, index) => selectors.indexOf(value) !== index);
    throw new Error(`duplicate_plugin_card_${field}_selector:${duplicate}`);
  }
  return selectors.length > 0 ? selectors : undefined;
};

const readCardActionEndpoint = (raw: unknown): string => {
  if (
    typeof raw !== 'string'
    || raw !== raw.trim()
    || !raw.startsWith('/')
    || raw.startsWith('//')
    || raw.includes('\\')
    || raw.includes('?')
    || raw.includes('#')
    || /[\u0000-\u001f\u007f]/.test(raw)
  ) {
    throw new Error('invalid_plugin_card_actions_endpoint');
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new Error('invalid_plugin_card_actions_endpoint');
  }
  // Reject decoded `.` / `..` segments and decoded `?` / `#`. The runtime
  // canonicalizer returns null for all of these and the reserved-endpoint matcher
  // then fails closed; accepting them here would let one malformed endpoint
  // collide with the whole reserved list (or be silently blocked at runtime).
  if (
    decoded.includes('\\')
    || decoded.includes('?')
    || decoded.includes('#')
    || decoded.split('/').some(part => part === '.' || part === '..')
  ) {
    throw new Error('plugin_card_actions_endpoint_escapes_root');
  }
  return raw;
};

const scanCardActions = (
  runtimeDir: string,
  service: ScannedPluginContributions['service'],
): PluginCardActionsContribution | undefined => {
  const rel = 'card-actions/index.json';
  if (!isFile(join(runtimeDir, rel))) return undefined;
  if (!service) throw new Error('plugin_card_actions_service_required');
  const record = optionalRecord(JSON.parse(readFileSync(join(runtimeDir, rel), 'utf-8')), 'card_actions');
  if (record.schemaVersion !== 1) throw new Error('invalid_plugin_card_actions_schema');
  const actions = readCardActionSelectors(record.actions, 'actions');
  const actionPrefixes = readCardActionSelectors(record.actionPrefixes, 'actionPrefixes');
  let microFeedback: true | undefined;
  if (record.microFeedback !== undefined) {
    if (typeof record.microFeedback !== 'boolean') {
      throw new Error('invalid_plugin_card_actions_micro_feedback');
    }
    if (record.microFeedback) microFeedback = true;
  }
  if (!actions && !actionPrefixes && !microFeedback) throw new Error('plugin_card_actions_selectors_required');
  const endpoint = readCardActionEndpoint(record.endpoint);
  const contribution: PluginCardActionsContribution = {
    schemaVersion: 1,
    endpoint,
  };
  if (actions) contribution.actions = actions;
  if (actionPrefixes) contribution.actionPrefixes = actionPrefixes;
  if (microFeedback) contribution.microFeedback = true;
  return contribution;
};

const PLUGIN_COMMANDS_MAX = 16;
const PLUGIN_COMMAND_DESCRIPTION_MAX = 120;

const readPluginCommand = (raw: unknown): PluginCommandEntry => {
  const record = optionalRecord(raw, 'plugin_command');
  const name = record.name;
  if (typeof name !== 'string' || name !== name.trim().toLowerCase() || !SLASH_COMMAND_SHAPE.test(name)) {
    throw new Error('invalid_plugin_command_name');
  }
  // Built-in and CLI passthrough tokens stay Botmux's: a plugin can never
  // shadow /close, /help, /compact … even if it is the only plugin installed.
  if (isBuiltinSlashCommandName(name) || PASSTHROUGH_COMMANDS.has(name)) {
    throw new Error(`plugin_command_reserved:${name}`);
  }
  const description = record.description;
  if (description === undefined) return { name };
  if (
    typeof description !== 'string'
    || !description.trim()
    || Array.from(description).length > PLUGIN_COMMAND_DESCRIPTION_MAX
    || /[\u0000-\u001f\u007f]/.test(description)
  ) {
    throw new Error('invalid_plugin_command_description');
  }
  return { name, description };
};

const scanCommands = (
  runtimeDir: string,
  service: ScannedPluginContributions['service'],
): PluginCommandsContribution | undefined => {
  const rel = 'commands/index.json';
  if (!isFile(join(runtimeDir, rel))) return undefined;
  if (!service) throw new Error('plugin_commands_service_required');
  const record = optionalRecord(JSON.parse(readFileSync(join(runtimeDir, rel), 'utf-8')), 'commands');
  if (record.schemaVersion !== 1) throw new Error('invalid_plugin_commands_schema');
  if (!Array.isArray(record.commands) || record.commands.length === 0) {
    throw new Error('plugin_commands_required');
  }
  if (record.commands.length > PLUGIN_COMMANDS_MAX) throw new Error('plugin_commands_too_many');
  const commands = record.commands.map(readPluginCommand);
  const names = commands.map(command => command.name);
  const duplicate = names.find((name, index) => names.indexOf(name) !== index);
  if (duplicate) throw new Error(`duplicate_plugin_command:${duplicate}`);
  // Same relative-path rules as card actions: Botmux builds the loopback URL itself.
  let endpoint: string;
  try {
    endpoint = readCardActionEndpoint(record.endpoint);
  } catch {
    throw new Error('invalid_plugin_commands_endpoint');
  }
  if (record.afterClose !== undefined && record.afterClose !== true) throw new Error('invalid_plugin_after_close');
  if (record.replacesCloseTag !== undefined && (record.replacesCloseTag !== true || record.afterClose !== true)) throw new Error('invalid_plugin_close_tag_override');
  return { schemaVersion: 1, endpoint, commands, ...(record.afterClose === true ? { afterClose: true } : {}), ...(record.replacesCloseTag === true ? { replacesCloseTag: true } : {}) };
};

const scanWebhooks = (
  runtimeDir: string,
  service: ScannedPluginContributions['service'],
): PluginWebhooksContribution | undefined => {
  const rel = 'webhooks/index.json';
  if (!isFile(join(runtimeDir, rel))) return undefined;
  if (!service) throw new Error('plugin_webhooks_service_required');
  return parsePluginWebhooksContribution(JSON.parse(readFileSync(join(runtimeDir, rel), 'utf-8')));
};

const scanImUserBridge = (
  runtimeDir: string,
  service: ScannedPluginContributions['service'],
): PluginImUserBridgeContribution | undefined => {
  const rel = 'im-user-bridge/index.json';
  if (!isFile(join(runtimeDir, rel))) return undefined;
  if (!service) throw new Error('plugin_im_user_bridge_service_required');
  return parsePluginImUserBridgeContribution(JSON.parse(readFileSync(join(runtimeDir, rel), 'utf-8')));
};

const scanObservations = (
  runtimeDir: string,
  service: ScannedPluginContributions['service'],
): PluginObservationsContribution | undefined => {
  const rel = 'observations/index.json';
  if (!isFile(join(runtimeDir, rel))) return undefined;
  if (!service) throw new Error('plugin_observations_service_required');
  return parsePluginObservationsContribution(JSON.parse(readFileSync(join(runtimeDir, rel), 'utf-8')));
};

const scanCognitionTelemetry = (
  runtimeDir: string,
  service: ScannedPluginContributions['service'],
): PluginCognitionTelemetryContribution | undefined => {
  const rel = 'cognition-telemetry/index.json';
  if (!isFile(join(runtimeDir, rel))) return undefined;
  if (!service) throw new Error('plugin_cognition_telemetry_service_required');
  return parsePluginCognitionTelemetryContribution(JSON.parse(readFileSync(join(runtimeDir, rel), 'utf-8')));
};

export function scanPluginContributions(runtimeDir: string, manifest: BotmuxPluginManifest): ScannedPluginContributions | undefined {
  const bytedcliOperationPresets = scanPluginBytedcliOperationPresets(runtimeDir);
  const skills = scanSkills(runtimeDir, manifest.id);
  const mcp = scanMcp(runtimeDir, manifest.id);
  const service = scanService(runtimeDir, manifest.service?.mode);
  const dashboard = scanDashboard(runtimeDir, manifest.id, manifest.dashboard?.summary === 1);
  if (dashboard?.some(entry => entry.summary) && !service) {
    throw new Error('plugin_dashboard_summary_service_required');
  }
  const cli = scanCli(runtimeDir);
  const cardActions = scanCardActions(runtimeDir, service);
  const commands = scanCommands(runtimeDir, service);
  const substituteIntentPath = join(runtimeDir, 'substitute-intent', 'index.json');
  const hasSubstituteIntent = isFile(substituteIntentPath);
  if (hasSubstituteIntent && !service) throw new Error('plugin_substitute_intent_service_required');
  const substituteIntent = hasSubstituteIntent
    ? parsePluginSubstituteIntentContribution(JSON.parse(readFileSync(substituteIntentPath, 'utf-8')))
    : undefined;
  const webhooks = scanWebhooks(runtimeDir, service);
  const imUserBridge = scanImUserBridge(runtimeDir, service);
  const observations = scanObservations(runtimeDir, service);
  const cognitionTelemetry = scanCognitionTelemetry(runtimeDir, service);
  if (webhooks) {
    assertWebhookRoutesAvoidReservedEndpoints(
      webhooks,
      collectReservedPluginCallbackEndpoints({
        cardActions,
        commands,
        imUserBridge,
        substituteIntent,
        observations,
        cognitionTelemetry,
      }),
    );
  }
  const prerequisiteEntry = 'prerequisites/index.mjs';
  if (manifest.prerequisites && !isFile(resolvePluginPath(runtimeDir, prerequisiteEntry, 'prerequisites_entry'))) {
    throw new Error('plugin_prerequisites_entry_not_found');
  }
  const contributions: ScannedPluginContributions = {
    ...(bytedcliOperationPresets ? { bytedcliOperationPresets } : {}),
    ...(skills ? { skills } : {}),
    ...(mcp ? { mcp } : {}),
    ...(dashboard ? { dashboard } : {}),
    ...(cli ? { cli } : {}),
    ...(service ? { service } : {}),
    ...(manifest.prerequisites ? { prerequisites: { entry: prerequisiteEntry } } : {}),
  };
  if (cardActions) contributions.cardActions = cardActions;
  if (commands) contributions.commands = commands;
  if (substituteIntent) contributions.substituteIntent = substituteIntent;
  if (webhooks) contributions.webhooks = webhooks;
  if (imUserBridge) contributions.imUserBridge = imUserBridge;
  if (observations) contributions.observations = observations;
  if (cognitionTelemetry) contributions.cognitionTelemetry = cognitionTelemetry;
  return Object.keys(contributions).length > 0 ? contributions : undefined;
}

export function contributionSkills(contributions: ScannedPluginContributions | undefined): string[] {
  return contributions?.skills?.map(entry => entry.path) ?? [];
}

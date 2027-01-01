import type { ProtectedHttpEgressPolicy } from '../protected-http-egress.js';
import type { PluginObservationSource } from '../cognition/types.js';
import type { PluginBytedcliOperationPresetsContribution } from './bytedcli-operation-presets-protocol.js';

export type PluginRuntime = 'cli' | 'service';
export type PluginServiceMode = 'manual' | 'auto';

export interface PluginDashboardSummaryDeclaration {
  schemaVersion: 1;
  /** Fixed host-only endpoint; the Dashboard never accepts an arbitrary plugin URL. */
  endpoint: '/botmux/dashboard-summary';
}

export interface PluginDashboardEntry {
  id: string;
  route: string;
  entry: string;
  /** Opt-in read-only summary fetched by the host through the plugin Service token. */
  summary?: PluginDashboardSummaryDeclaration;
}

export interface PluginSkillEntry {
  name?: string;
  path: string;
}

export interface PluginStdioMcpServer {
  name: string;
  transport: 'stdio';
  command: string[];
  env?: Record<string, string>;
  protectedCapability?: string;
  protectedEgressPolicy?: ProtectedHttpEgressPolicy;
}

export interface PluginStreamableHttpMcpServer {
  name: string;
  transport: 'streamable-http';
  url: string;
  headers?: Record<string, string>;
}

export type PluginMcpServer = PluginStdioMcpServer | PluginStreamableHttpMcpServer;

/** Public registry metadata. The executable/URL and credentials live in the
 * plugin-private descriptor referenced here and are never copied into the
 * globally readable plugin registry. */
export interface PluginMcpContribution {
  name: string;
  transport: PluginMcpServer['transport'];
  privateRef: string;
}

export interface PluginServiceConfig {
  mode: PluginServiceMode;
  /** Require the legacy host administrator, not a platform co-manager or Workbench identity. */
  hostAdminOnly?: true;
  /** Per-plugin upload cap; the proxy still applies the lower configured/global limit. */
  maxBodyBytes?: number;
  /** Opt in to the versioned, host-owned direct core-only launch descriptor. */
  nativeGateway?: 1;
}

export interface PluginRuntimeEntrypoint {
  entry: string;
}

export interface PluginCliCommandIndexEntry {
  name: string;
  description?: string;
}

export interface PluginCliContribution extends PluginRuntimeEntrypoint {
  commandsPath: string;
  commands: PluginCliCommandIndexEntry[];
}

export interface PluginServiceContribution extends PluginRuntimeEntrypoint {
  mode: PluginServiceMode;
}

/** Public, install-time allowlist for card actions handled by a plugin service. */
export interface PluginCardActionsContribution {
  schemaVersion: 1;
  actions?: string[];
  actionPrefixes?: string[];
  /** Opt in to provenance-bound `botmux.micro_feedback.*` callback routing. */
  microFeedback?: true;
  endpoint: string;
}

/** One Lark slash command a plugin service handles (`/work-bind`). */
export interface PluginCommandEntry {
  name: string;
  description?: string;
}

/** Public, install-time declaration of Lark slash commands routed to a plugin service. */
export interface PluginCommandsContribution {
  /** Receive a host-authenticated /close notification only after a clean explicit close. */
  afterClose?: true;
  /** This close hook owns classification, replacing the legacy closed-name migration. */
  replacesCloseTag?: true;
  schemaVersion: 1;
  endpoint: string;
  commands: PluginCommandEntry[];
}

/** Install-time declaration of the internal substitute intent classifier endpoint. */
export interface PluginSubstituteIntentContribution {
  schemaVersion: 1;
  endpoint: string;
}

/** One external webhook route exposed at `POST /webhook/plugin/<pluginId><path>`. */
export interface PluginWebhookRouteEntry {
  /** Relative route path under `/webhook/plugin/<pluginId>` (starts with `/`, no trailing `/`). */
  path: string;
  /** When true, matches exact `path` or any sub-path under `path/*`. */
  prefix?: true;
  /** Optional upstream path on the plugin loopback HTTP server (defaults to the matched path). */
  endpoint?: string;
  /** Optional per-route request body byte limit (1..5 MiB; defaults to contribution maxBodyBytes or 1 MiB). */
  maxBodyBytes?: number;
}

/** Public, install-time declaration of external webhook routes routed to a plugin service. */
export interface PluginWebhooksContribution {
  schemaVersion: 1;
  /** Optional default request body byte limit across routes (1..5 MiB; defaults to 1 MiB). */
  maxBodyBytes?: number;
  routes: PluginWebhookRouteEntry[];
}

export type PluginImUserBridgeCapability = 'status' | 'send' | 'react' | 'inbound';

export interface PluginImUserBridgeEndpoints {
  status: string;
  send?: string;
  react?: string;
  inboundPoll?: string;
}

/** Public, install-time declaration of a user-identity IM bridge exposed by a plugin service. */
export interface PluginImUserBridgeContribution {
  schemaVersion: 1;
  platforms: string[];
  capabilities: PluginImUserBridgeCapability[];
  endpoints: PluginImUserBridgeEndpoints;
}

/** Public, install-time declaration of a read-only observation stream consumer. */
export interface PluginObservationsContribution {
  schemaVersion: 1;
  endpoint: string;
  sources: PluginObservationSource[];
  includeTextPreview?: boolean;
  maxBatchSize?: number;
}

/** Public, install-time declaration of a read-only cognition telemetry endpoint. */
export interface PluginCognitionTelemetryContribution {
  schemaVersion: 1;
  endpoint: string;
}

export interface PluginContributions {
  bytedcliOperationPresets?: PluginBytedcliOperationPresetsContribution;
  skills?: PluginSkillEntry[];
  dashboard?: PluginDashboardEntry[];
  mcp?: PluginMcpContribution;
  cli?: PluginCliContribution;
  service?: PluginServiceContribution;
  cardActions?: PluginCardActionsContribution;
  commands?: PluginCommandsContribution;
  substituteIntent?: PluginSubstituteIntentContribution;
  webhooks?: PluginWebhooksContribution;
  imUserBridge?: PluginImUserBridgeContribution;
  observations?: PluginObservationsContribution;
  cognitionTelemetry?: PluginCognitionTelemetryContribution;
  prerequisites?: PluginRuntimeEntrypoint;
}

/** Installation-time scan result before MCP details are moved to private
 * storage. This shape must never be persisted in plugins-registry.json. */
export type ScannedPluginContributions = Omit<PluginContributions, 'mcp'> & {
  mcp?: PluginMcpServer;
};

export interface BotmuxPluginManifest {
  schemaVersion: 1;
  id: string;
  displayName?: string;
  audience?: string;
  dependencies?: {
    plugins?: string[];
  };
  service?: PluginServiceConfig;
  /** Explicitly opt in to the host-owned dashboard summary convention. */
  dashboard?: { summary: 1 };
  /** Opt in to install-time preparation and a live check before enabling. */
  prerequisites?: true;
}

export interface PluginPackageManifest {
  name: string;
  version: string;
  description?: string;
  type?: string;
  keywords?: string[];
  botmux: BotmuxPluginManifest;
}

export type InstalledPluginSource =
  | {
      type: 'npm' | 'local';
      spec: string;
      link?: boolean;
    }
  | {
      type: 'github-release';
      repo: string;
      tag: string;
      asset: string;
      integrity: string;
    };

export interface InstalledPluginRecord {
  id: string;
  packageName: string;
  version: string;
  description?: string;
  integrity?: string;
  source: InstalledPluginSource;
  manifest: BotmuxPluginManifest;
  contributions?: PluginContributions;
  installedAt: string;
  updatedAt: string;
}

export interface PluginRegistryFile {
  schemaVersion: 1;
  plugins: Record<string, InstalledPluginRecord>;
  /** Monotonic per-file mutation counter, bumped on every atomic rewrite.
   *  Stat-based identity (inode/mtime) is not safe on ext4: back-to-back
   *  rewrites of equal-size content reuse the inode and land inside the same
   *  timestamp tick, so an install/uninstall A→B→A looked unchanged. */
  revision?: number;
}

export interface PluginSettingsFile {
  schemaVersion: 1;
  defaults: Record<string, unknown>;
  bots: Record<string, Record<string, unknown>>;
}

export interface PluginServiceState {
  pluginId: string;
  version?: string;
  runtimeDir?: string;
  runtimeRealpath?: string;
  updatedAt: string;
  status?: string;
  pid?: number;
  processStart?: string;
  port?: number;
  openUrl?: string;
  healthUrl?: string;
  [key: string]: unknown;
}

export interface PluginMaterializedFile {
  schemaVersion: 1;
  pluginId: string;
  updatedAt: string;
  skills?: Array<{ name: string; path: string }>;
  mcp?: Array<{ cliId: string; name: string; path: string }>;
  cli?: Array<{ name: string }>;
  dashboard?: Array<{ id: string; entry: string }>;
  service?: Array<{ name: string }>;
  cardActions?: PluginCardActionsContribution;
  commands?: PluginCommandsContribution;
  substituteIntent?: PluginSubstituteIntentContribution;
  webhooks?: PluginWebhooksContribution;
  imUserBridge?: PluginImUserBridgeContribution;
  observations?: PluginObservationsContribution;
  cognitionTelemetry?: PluginCognitionTelemetryContribution;
}

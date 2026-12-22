import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { config } from '../config.js';
import {
  assertDurableConfigMutationAllowed,
  runDurableConfigMutation,
} from './durable-config-mutation.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLock } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';

export const GROUP_CONTEXT_SETTINGS_STORE_FILE = 'group-context-settings.json';
export const GROUP_CONTEXT_SETTINGS_FILE_ENV = 'BOTMUX_GROUP_CONTEXT_SETTINGS_FILE';
const GROUP_CHAT_ID_PATTERN = /^oc_[a-zA-Z0-9_-]+$/;

export interface GroupContextSettings {
  enabled: boolean;
  mode?: 'progress' | 'history';
  allowHistoryLookup?: boolean;
  progressGeneration?: string;
  /** Monotonic fence for progress generations; lets the progress store reject
   *  a stale in-flight write from an older generation after a toggle. */
  progressGenerationSeq?: number;
  /** Apps that performed an enable action on this chat. Usage attribution only:
   *  settings remain group-wide and appId never authorizes policy. Used to scope
   *  per-app platform reconciliation (e.g. the recall event subscription). */
  enabledAppIds?: string[];
  maxContextChars: number;
  retentionDays: number;
  maxMessages: number;
}

const DEFAULT_GROUP_CONTEXT_SETTINGS: GroupContextSettings = {
  enabled: false,
  maxContextChars: 24_000,
  retentionDays: 30,
  maxMessages: 10_000,
};

function effectiveSettings(settings: GroupContextSettings): GroupContextSettings {
  if (!settings.enabled || settings.mode === 'progress') return { ...settings };
  return {
    ...settings, mode: 'progress', allowHistoryLookup: settings.allowHistoryLookup ?? true,
    progressGeneration: `upgrade:${settings.progressGeneration ?? ''}`,
    progressGenerationSeq: settings.progressGenerationSeq ?? 0,
  };
}

export interface GroupContextSettingsRegistry {
  schemaVersion: 1;
  configs: Record<string, GroupContextSettings>;
}

interface GroupContextSettingsReadSnapshot {
  path: string;
  read: () => GroupContextSettingsRegistry;
  /** Receives the registry a same-process write just committed. */
  publish?: (registry: GroupContextSettingsRegistry) => void;
}

let registrySnapshot: GroupContextSettingsReadSnapshot | null = null;

/** Serve reads of one settings file from memory instead of opening shared
 *  storage on every access. Returns a disposer. */
export function installGroupContextSettingsReadSnapshot(provider: GroupContextSettingsReadSnapshot): () => void {
  const previous = registrySnapshot;
  registrySnapshot = provider;
  return () => {
    if (registrySnapshot === provider) registrySnapshot = previous;
  };
}

export function groupContextSettingsStorePath(dataDir: string = config.session.dataDir): string {
  const configured = process.env[GROUP_CONTEXT_SETTINGS_FILE_ENV]?.trim();
  if (configured) {
    if (!isAbsolute(configured)) {
      throw new Error(`${GROUP_CONTEXT_SETTINGS_FILE_ENV} must be an absolute path`);
    }
    return configured;
  }
  if (process.env.BOTMUX_COORDINATION_MODE?.trim() === 'primary') {
    throw new Error(`${GROUP_CONTEXT_SETTINGS_FILE_ENV} is required in primary mode`);
  }
  return join(dataDir, GROUP_CONTEXT_SETTINGS_STORE_FILE);
}

function emptyRegistry(): GroupContextSettingsRegistry {
  return { schemaVersion: 1, configs: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isIntegerInRange(value: unknown, minimum: number, maximum: number): value is number {
  return Number.isInteger(value) && (value as number) >= minimum && (value as number) <= maximum;
}

function validateSettings(value: unknown, label: string): asserts value is GroupContextSettings {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  if (value.mode !== undefined && value.mode !== 'progress' && value.mode !== 'history') throw new Error(`${label}.mode is invalid`);
  if (value.allowHistoryLookup !== undefined && typeof value.allowHistoryLookup !== 'boolean') throw new Error(`${label}.allowHistoryLookup is invalid`);
  if (value.progressGeneration !== undefined && typeof value.progressGeneration !== 'string') throw new Error(`${label}.progressGeneration is invalid`);
  if (value.progressGenerationSeq !== undefined
      && (typeof value.progressGenerationSeq !== 'number' || !Number.isInteger(value.progressGenerationSeq) || value.progressGenerationSeq < 0)) {
    throw new Error(`${label}.progressGenerationSeq is invalid`);
  }
  if (typeof value.enabled !== 'boolean') throw new Error(`${label}.enabled must be a boolean`);
  if (!isIntegerInRange(value.maxContextChars, 1_000, 100_000)) {
    throw new Error(`${label}.maxContextChars must be an integer between 1000 and 100000`);
  }
  if (!isIntegerInRange(value.retentionDays, 1, 365)) {
    throw new Error(`${label}.retentionDays must be an integer between 1 and 365`);
  }
  if (!isIntegerInRange(value.maxMessages, 100, 100_000)) {
    throw new Error(`${label}.maxMessages must be an integer between 100 and 100000`);
  }
}

function readRegistry(path: string): GroupContextSettingsRegistry {
  if (!existsSync(path)) return emptyRegistry();
  return parseRegistry(JSON.parse(readFileSync(path, 'utf8')));
}

/** Read and validate the settings file off the event loop; a missing file is
 *  the empty registry, anything invalid rejects. */
export async function readGroupContextSettingsDocument(path: string): Promise<GroupContextSettingsRegistry> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return emptyRegistry();
  }
  return parseRegistry(JSON.parse(text));
}

function parseRegistry(parsed: unknown): GroupContextSettingsRegistry {
  if (!isRecord(parsed)) {
    throw new Error(`${GROUP_CONTEXT_SETTINGS_STORE_FILE} must contain an object`);
  }
  if (parsed.schemaVersion !== 1 || !isRecord(parsed.configs)) {
    throw new Error(`${GROUP_CONTEXT_SETTINGS_STORE_FILE} has an unsupported schema`);
  }
  for (const [chatId, settings] of Object.entries(parsed.configs)) {
    if (!GROUP_CHAT_ID_PATTERN.test(chatId)) {
      throw new Error(`${GROUP_CONTEXT_SETTINGS_STORE_FILE} contains an invalid chat ID`);
    }
    validateSettings(settings, `configs.${chatId}`);
  }
  return parsed as unknown as GroupContextSettingsRegistry;
}

function writeRegistry(path: string, registry: GroupContextSettingsRegistry): void {
  assertDurableConfigMutationAllowed('group-context');
  atomicWriteFileSync(path, JSON.stringify(registry, null, 2), {
    mode: 0o600,
    followTargetSymlink: false,
  });
}

export function getGroupContextSettings(
  appId: string,
  chatId: string,
  dataDir: string = config.session.dataDir,
): GroupContextSettings {
  // Reserved for future caller-aware policy. The setting itself is deliberately
  // group-wide and appId must not imply per-app authorization or configuration.
  void appId;
  if (!GROUP_CHAT_ID_PATTERN.test(chatId)) return { ...DEFAULT_GROUP_CONTEXT_SETTINGS };
  try {
    const path = groupContextSettingsStorePath(dataDir);
    const configs = (registrySnapshot?.path === path ? registrySnapshot.read() : readRegistry(path)).configs;
    const settings = Object.hasOwn(configs, chatId) ? configs[chatId] : undefined;
    return effectiveSettings(settings ?? DEFAULT_GROUP_CONTEXT_SETTINGS);
  } catch (error) {
    logger.warn(
      `[group-context-settings] failed to load settings; sharing disabled: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { ...DEFAULT_GROUP_CONTEXT_SETTINGS };
  }
}

export function groupContextReadState(chatId: string, dataDir: string = config.session.dataDir): {
  policy: 'normal' | 'strict' | 'on-demand'; generation?: string;
} {
  if (!GROUP_CHAT_ID_PATTERN.test(chatId)) return { policy: 'normal' };
  try {
    const path = groupContextSettingsStorePath(dataDir);
    const registry = registrySnapshot?.path === path ? registrySnapshot.read() : readRegistry(path);
    const settings = effectiveSettings(registry.configs[chatId] ?? DEFAULT_GROUP_CONTEXT_SETTINGS);
    const policy = !settings.enabled ? 'normal' : settings.allowHistoryLookup === true ? 'on-demand' : 'strict';
    return { policy, generation: settings.progressGeneration };
  } catch { return { policy: 'strict' }; }
}

export function groupContextReadPolicy(chatId: string, dataDir: string = config.session.dataDir) {
  return groupContextReadState(chatId, dataDir).policy;
}

/**
 * Chat IDs whose group-context setting is enabled in the shared registry.
 * The `/context-sharing` command is sessionless, so enablement can exist with
 * zero model sessions; startup reconciliation must use this record rather than
 * the session list. The registry is deliberately group-wide across managed
 * apps (see getGroupContextSettings appId handling).
 */
export function listEnabledGroupContextChatIds(dataDir: string = config.session.dataDir): string[] {
  try {
    const path = groupContextSettingsStorePath(dataDir);
    const registry = registrySnapshot?.path === path ? registrySnapshot.read() : readRegistry(path);
    return Object.keys(registry.configs).filter(chatId => registry.configs[chatId]?.enabled === true);
  } catch (error) {
    logger.warn(
      `[group-context-settings] failed to list enabled chats; skipping recall reconcile: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }
}

/** Chats this specific app has enabled (usage attribution), regardless of the
 *  group-wide policy semantics. */
export function listAttributedGroupContextChatIds(
  appId: string,
  dataDir: string = config.session.dataDir,
): string[] {
  if (!appId) return [];
  try {
    const path = groupContextSettingsStorePath(dataDir);
    const registry = registrySnapshot?.path === path ? registrySnapshot.read() : readRegistry(path);
    return Object.keys(registry.configs).filter(chatId =>
      registry.configs[chatId]?.enabled === true
      && Array.isArray(registry.configs[chatId].enabledAppIds)
      && registry.configs[chatId].enabledAppIds!.includes(appId));
  } catch {
    return [];
  }
}

function validatePatch(patch: Partial<GroupContextSettings>): void {
  if (!isRecord(patch)) throw new Error('group context settings patch must be an object');
  const supported = new Set(['enabled', 'mode', 'allowHistoryLookup', 'maxContextChars', 'retentionDays', 'maxMessages']);
  if (Object.hasOwn(patch, 'allowHistoryLookup') && typeof patch.allowHistoryLookup !== 'boolean') throw new Error('invalid group context lookup policy');
  if (Object.hasOwn(patch, 'mode') && patch.mode !== 'progress') throw new Error('invalid group context mode');
  for (const key of Object.keys(patch)) {
    if (!supported.has(key)) throw new Error(`unsupported group context setting: ${key}`);
  }
  if (Object.hasOwn(patch, 'enabled') && typeof patch.enabled !== 'boolean') {
    throw new Error('enabled must be a boolean');
  }
  if (Object.hasOwn(patch, 'maxContextChars') && !isIntegerInRange(patch.maxContextChars, 1_000, 100_000)) {
    throw new Error('maxContextChars must be an integer between 1000 and 100000');
  }
  if (Object.hasOwn(patch, 'retentionDays') && !isIntegerInRange(patch.retentionDays, 1, 365)) {
    throw new Error('retentionDays must be an integer between 1 and 365');
  }
  if (Object.hasOwn(patch, 'maxMessages') && !isIntegerInRange(patch.maxMessages, 100, 100_000)) {
    throw new Error('maxMessages must be an integer between 100 and 100000');
  }
}

export async function setGroupContextSettings(
  chatId: string,
  patch: Partial<GroupContextSettings>,
  dataDir: string = config.session.dataDir,
  options: { beforeWrite?: (previous: Readonly<GroupContextSettings>) => void; actingAppId?: string } = {},
): Promise<GroupContextSettings> {
  if (!GROUP_CHAT_ID_PATTERN.test(chatId)) throw new Error('invalid group chat ID');
  validatePatch(patch);
  const path = groupContextSettingsStorePath(dataDir);
  return runDurableConfigMutation({
    scope: 'group-context',
    path,
    mutation: async () => {
      let result!: GroupContextSettings;
      await withFileLock(path, async () => {
        const registry = readRegistry(path);
        const previous = effectiveSettings(registry.configs[chatId] ?? DEFAULT_GROUP_CONTEXT_SETTINGS);
        result = { ...previous, ...patch };
        if (result.enabled) {
          result.mode = 'progress';
          // Attribute the sessionless enable action to the acting app so
          // per-app platform reconciliation can be scoped correctly. This is
          // usage attribution only; policy stays group-wide.
          const actingAppId = options.actingAppId?.trim();
          if (actingAppId) {
            const attributed = new Set(result.enabledAppIds ?? []);
            attributed.add(actingAppId);
            result.enabledAppIds = [...attributed];
          }
        }
        const lookupChanged = (previous.allowHistoryLookup === true) !== (result.allowHistoryLookup === true);
        if (previous.enabled && (!result.enabled || lookupChanged)) {
          result.progressGeneration = randomUUID();
          result.progressGenerationSeq = Math.max(Date.now(), (previous.progressGenerationSeq ?? 0) + 1);
        }
        options.beforeWrite?.(previous);
        registry.configs[chatId] = result;
        writeRegistry(path, registry);
        if (registrySnapshot?.path === path) registrySnapshot.publish?.(registry);
      });
      return { ...result };
    },
  });
}

import { existsSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { config } from '../config.js';
import {
  assertDurableConfigMutationAllowed,
  runDurableConfigMutation,
} from './durable-config-mutation.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { resolveDurableConfigMutationPath } from '../utils/durable-config-path.js';
import { withFileLock } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';

export const GROUP_CONTEXT_SETTINGS_STORE_FILE = 'group-context-settings.json';
export const GROUP_CONTEXT_SETTINGS_FILE_ENV = 'BOTMUX_GROUP_CONTEXT_SETTINGS_FILE';
const GROUP_CHAT_ID_PATTERN = /^oc_[a-zA-Z0-9_-]+$/;
const APP_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

export interface GroupContextSettings {
  enabled: boolean;
  mode?: 'progress' | 'history';
  allowHistoryLookup?: boolean;
  progressGeneration?: string;
  /** Monotonic fence for progress generations; lets the progress store reject
   *  a stale in-flight write from an older generation after a toggle. */
  progressGenerationSeq?: number;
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
  /** 旧版按群的设置，只读：某个机器人在该群还没有自己的设置时沿用它，升级不改变任何群的现状。 */
  configs: Record<string, GroupContextSettings>;
  /** 按「机器人 + 群」的设置（appId → chatId）。放在独立字段，旧进程会忽略并原样保留它。 */
  botConfigs?: Record<string, Record<string, GroupContextSettings>>;
}

/** 某个机器人在某个群的生效设置：自己的设置优先，其次旧版按群的设置，都没有则默认关闭。 */
function resolveStoredSettings(
  registry: GroupContextSettingsRegistry, appId: string, chatId: string,
): GroupContextSettings {
  const bots = registry.botConfigs;
  const own = bots && Object.hasOwn(bots, appId) ? bots[appId] : undefined;
  if (own && Object.hasOwn(own, chatId)) return own[chatId]!;
  return Object.hasOwn(registry.configs, chatId) ? registry.configs[chatId]! : DEFAULT_GROUP_CONTEXT_SETTINGS;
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
    return resolveDurableConfigMutationPath(configured);
  }
  if (process.env.BOTMUX_COORDINATION_MODE?.trim() === 'primary') {
    throw new Error(`${GROUP_CONTEXT_SETTINGS_FILE_ENV} is required in primary mode`);
  }
  return resolveDurableConfigMutationPath(join(dataDir, GROUP_CONTEXT_SETTINGS_STORE_FILE));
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
  path = resolveDurableConfigMutationPath(path);
  if (!existsSync(path)) return emptyRegistry();
  return parseRegistry(JSON.parse(readFileSync(path, 'utf8')));
}

/** Read and validate the settings file off the event loop; a missing file is
 *  the empty registry, anything invalid rejects. */
export async function readGroupContextSettingsDocumentWithProof(path: string): Promise<{
  document: GroupContextSettingsRegistry;
  fileSha256: string;
}> {
  path = resolveDurableConfigMutationPath(path);
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    bytes = Buffer.from('{"schemaVersion":1,"configs":{}}\n', 'utf8');
  }
  return {
    document: parseRegistry(JSON.parse(bytes.toString('utf8'))),
    fileSha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

export async function readGroupContextSettingsDocument(path: string): Promise<GroupContextSettingsRegistry> {
  return (await readGroupContextSettingsDocumentWithProof(path)).document;
}

function validateChatConfigs(configs: Record<string, unknown>, label: string): void {
  for (const [chatId, settings] of Object.entries(configs)) {
    if (!GROUP_CHAT_ID_PATTERN.test(chatId)) {
      throw new Error(`${GROUP_CONTEXT_SETTINGS_STORE_FILE} contains an invalid chat ID`);
    }
    validateSettings(settings, `${label}.${chatId}`);
  }
}

function parseRegistry(parsed: unknown): GroupContextSettingsRegistry {
  if (!isRecord(parsed)) {
    throw new Error(`${GROUP_CONTEXT_SETTINGS_STORE_FILE} must contain an object`);
  }
  if (parsed.schemaVersion !== 1 || !isRecord(parsed.configs)) {
    throw new Error(`${GROUP_CONTEXT_SETTINGS_STORE_FILE} has an unsupported schema`);
  }
  validateChatConfigs(parsed.configs, 'configs');
  if (parsed.botConfigs !== undefined) {
    if (!isRecord(parsed.botConfigs)) throw new Error(`${GROUP_CONTEXT_SETTINGS_STORE_FILE} has invalid botConfigs`);
    for (const [appId, chats] of Object.entries(parsed.botConfigs)) {
      if (!APP_ID_PATTERN.test(appId) || !isRecord(chats)) {
        throw new Error(`${GROUP_CONTEXT_SETTINGS_STORE_FILE} contains an invalid app entry`);
      }
      validateChatConfigs(chats, `botConfigs.${appId}`);
    }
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
  if (!GROUP_CHAT_ID_PATTERN.test(chatId)) return { ...DEFAULT_GROUP_CONTEXT_SETTINGS };
  try {
    const path = groupContextSettingsStorePath(dataDir);
    const registry = registrySnapshot?.path === path ? registrySnapshot.read() : readRegistry(path);
    return effectiveSettings(resolveStoredSettings(registry, appId, chatId));
  } catch (error) {
    logger.warn(
      `[group-context-settings] failed to load settings; sharing disabled: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { ...DEFAULT_GROUP_CONTEXT_SETTINGS };
  }
}

/** 卡片上展示的开关状态；非群聊没有这个开关。 */
export type GroupContextSharingStatus = 'on' | 'strict' | 'off';

export function groupContextSharingStatus(
  appId: string, chatId: string, dataDir: string = config.session.dataDir,
): GroupContextSharingStatus | undefined {
  if (!GROUP_CHAT_ID_PATTERN.test(chatId)) return undefined;
  try {
    const path = groupContextSettingsStorePath(dataDir);
    const registry = registrySnapshot?.path === path ? registrySnapshot.read() : readRegistry(path);
    const settings = effectiveSettings(resolveStoredSettings(registry, appId, chatId));
    return !settings.enabled ? 'off' : settings.allowHistoryLookup === true ? 'on' : 'strict';
  } catch {
    // 设置读不出来时查阅按 strict 处理，卡片不能写成「关」，干脆不显示。
    return undefined;
  }
}

/** 在这个群里有自己设置的机器人。无法确认是谁在查历史时，用它们一起取最严策略。 */
export function groupContextConfiguredAppIds(
  chatId: string, dataDir: string = config.session.dataDir,
): string[] {
  try {
    const path = groupContextSettingsStorePath(dataDir);
    const registry = registrySnapshot?.path === path ? registrySnapshot.read() : readRegistry(path);
    return Object.entries(registry.botConfigs ?? {})
      .filter(([, chats]) => Object.hasOwn(chats, chatId)).map(([appId]) => appId);
  } catch {
    // 读不出来时 groupContextReadState 已按 strict 处理。
    return [];
  }
}

export interface GroupContextReadState {
  policy: 'normal' | 'strict' | 'on-demand';
  generation?: string;
}

function readStateFromRegistry(
  registry: GroupContextSettingsRegistry, appId: string | undefined, chatId: string,
): GroupContextReadState {
  const settings = effectiveSettings(appId === undefined
    ? (Object.hasOwn(registry.configs, chatId) ? registry.configs[chatId]! : DEFAULT_GROUP_CONTEXT_SETTINGS)
    : resolveStoredSettings(registry, appId, chatId));
  const policy = !settings.enabled ? 'normal' : settings.allowHistoryLookup === true ? 'on-demand' : 'strict';
  return { policy, generation: settings.progressGeneration };
}

export function groupContextReadState(
  appId: string, chatId: string, dataDir: string = config.session.dataDir,
): GroupContextReadState {
  if (!GROUP_CHAT_ID_PATTERN.test(chatId)) return { policy: 'normal' };
  try {
    const path = groupContextSettingsStorePath(dataDir);
    const registry = registrySnapshot?.path === path ? registrySnapshot.read() : readRegistry(path);
    return readStateFromRegistry(registry, appId, chatId);
  } catch { return { policy: 'strict' }; }
}

function legacyGroupContextReadState(chatId: string, dataDir: string): GroupContextReadState {
  if (!GROUP_CHAT_ID_PATTERN.test(chatId)) return { policy: 'normal' };
  try {
    const path = groupContextSettingsStorePath(dataDir);
    const registry = registrySnapshot?.path === path ? registrySnapshot.read() : readRegistry(path);
    return readStateFromRegistry(registry, undefined, chatId);
  } catch { return { policy: 'strict' }; }
}

export function groupContextReadPolicy(appId: string, chatId: string, dataDir: string = config.session.dataDir) {
  return groupContextReadState(appId, chatId, dataDir).policy;
}

/** 多个机器人共同参与一次读取时（如借同群另一个机器人的会话查历史）取最严的策略。
 *  任何一方的代次变化都会改变合并后的代次，撤权复核照常生效。
 *  includeLegacy 只用于无法识别调用方的场景：把旧版按群设置作为未单独设置
 *  机器人的继承策略一并合并；已知调用方只按其实际生效设置解析。 */
export function combinedGroupContextReadState(
  appIds: readonly string[], chatId: string, dataDir: string = config.session.dataDir,
  options: { includeLegacy?: boolean } = {},
): GroupContextReadState {
  const states = [...new Set(appIds)].map(appId => groupContextReadState(appId, chatId, dataDir));
  if (options.includeLegacy) states.push(legacyGroupContextReadState(chatId, dataDir));
  if (states.length === 1) return states[0]!;
  const policy = (['strict', 'on-demand'] as const).find(p => states.some(state => state.policy === p)) ?? 'normal';
  return { policy, generation: JSON.stringify(states.map(state => [state.policy, state.generation ?? null])) };
}

/**
 * Chat IDs whose group-context setting is enabled for this app.
 * The `/context-sharing` command is sessionless, so enablement can exist with
 * zero model sessions; startup reconciliation must use this record rather than
 * the session list. Legacy group-wide entries count for every app that has no
 * setting of its own, so callers still have to check group membership.
 */
export function listEnabledGroupContextChatIds(appId: string, dataDir: string = config.session.dataDir): string[] {
  try {
    const path = groupContextSettingsStorePath(dataDir);
    const registry = registrySnapshot?.path === path ? registrySnapshot.read() : readRegistry(path);
    const own = registry.botConfigs && Object.hasOwn(registry.botConfigs, appId) ? registry.botConfigs[appId]! : {};
    return [...new Set([...Object.keys(registry.configs), ...Object.keys(own)])]
      .filter(chatId => resolveStoredSettings(registry, appId, chatId).enabled);
  } catch (error) {
    logger.warn(
      `[group-context-settings] failed to list enabled chats; skipping recall reconcile: ${error instanceof Error ? error.message : String(error)}`,
    );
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

/** 只写这个机器人在这个群的设置；首次写入时从旧版按群的设置继承其余字段。 */
export async function setGroupContextSettings(
  appId: string,
  chatId: string,
  patch: Partial<GroupContextSettings>,
  dataDir: string = config.session.dataDir,
  options: { beforeWrite?: (previous: Readonly<GroupContextSettings>) => void } = {},
): Promise<GroupContextSettings> {
  if (!APP_ID_PATTERN.test(appId)) throw new Error('invalid app ID');
  if (!GROUP_CHAT_ID_PATTERN.test(chatId)) throw new Error('invalid group chat ID');
  validatePatch(patch);
  const path = groupContextSettingsStorePath(dataDir);
  return runDurableConfigMutation({
    scope: 'group-context',
    path,
    mutation: async boundPath => {
      let result!: GroupContextSettings;
      await withFileLock(boundPath, async () => {
        const registry = readRegistry(boundPath);
        const previous = effectiveSettings(resolveStoredSettings(registry, appId, chatId));
        result = { ...previous, ...patch };
        if (result.enabled) result.mode = 'progress';
        const lookupChanged = (previous.allowHistoryLookup === true) !== (result.allowHistoryLookup === true);
        if (previous.enabled && (!result.enabled || lookupChanged)) {
          result.progressGeneration = randomUUID();
          result.progressGenerationSeq = Math.max(Date.now(), (previous.progressGenerationSeq ?? 0) + 1);
        }
        options.beforeWrite?.(previous);
        const bots = registry.botConfigs ??= {};
        const own = Object.hasOwn(bots, appId) ? bots[appId]! : (bots[appId] = {});
        own[chatId] = result;
        writeRegistry(boundPath, registry);
        if (registrySnapshot?.path === path) registrySnapshot.publish?.(registry);
      });
      return { ...result };
    },
  });
}

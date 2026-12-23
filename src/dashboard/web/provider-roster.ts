// 部署里各平台机器人的数量，决定导航、创建入口和按需平台请求。
import { useSyncExternalStore } from 'react';
import { providerDescriptor } from './providers/registry.js';
import type { ProviderDeploymentCapabilities, ProviderId } from './providers/types.js';
import type { PluginDashboardPluginSummary } from '../../core/plugins/dashboard-summary-contract.js';

export interface PluginProviderRosterEntry {
  displayName?: string;
  count: number;
}

export type DingtalkLegacyMigrationPresence = 'absent' | 'present' | 'unknown';

export interface ProviderRosterSnapshot {
  /** 已知飞书与至少一个外接平台的数量，兼容旧的双平台发布者。 */
  loaded: boolean;
  /** 企业微信的数量已知（来自看板快照或企业微信名单）。 */
  wecomKnown: boolean;
  hasLarkBots: boolean;
  hasWecomBots: boolean;
  /** Read-only old-config presence; unknown is still recovery-required, never fresh. */
  dingtalkLegacyMigration?: DingtalkLegacyMigrationPresence;
  /** 已确认只有企业微信机器人：隐藏飞书专属的入口。 */
  onlyWecom: boolean;
  /** Read-only plugin summaries, keyed by the host-owned pluginId. */
  pluginsKnown: boolean;
  hasPluginBots: boolean;
  pluginProviders: Readonly<Record<string, PluginProviderRosterEntry>>;
}

const counts: Partial<Record<ProviderId, number>> = {};
let pluginProviders: Readonly<Record<string, PluginProviderRosterEntry>> = {};
let pluginProvidersSignature = '';
let pluginsKnown = false;
let dingtalkLegacyMigration: DingtalkLegacyMigrationPresence = 'absent';
let snapshot: ProviderRosterSnapshot = {
  loaded: false,
  wecomKnown: false,
  hasLarkBots: false,
  hasWecomBots: false,
  dingtalkLegacyMigration,
  onlyWecom: false,
  pluginsKnown: false,
  hasPluginBots: false,
  pluginProviders,
};
const listeners = new Set<() => void>();

function recompute(): void {
  const larkCount = counts.lark;
  const wecomCount = counts.wecom;
  const hasPluginBots = Object.values(pluginProviders).some(provider => provider.count > 0);
  const loaded = larkCount !== undefined && (wecomCount !== undefined || pluginsKnown);
  const next: ProviderRosterSnapshot = {
    loaded,
    wecomKnown: wecomCount !== undefined,
    hasLarkBots: !!larkCount,
    hasWecomBots: !!wecomCount,
    dingtalkLegacyMigration,
    onlyWecom: loaded && larkCount === 0 && !!wecomCount && !hasPluginBots,
    pluginsKnown,
    hasPluginBots,
    pluginProviders,
  };
  const unchanged = (Object.keys(next) as Array<keyof ProviderRosterSnapshot>)
    .every(key => next[key] === snapshot[key]);
  if (unchanged) return;
  snapshot = next;
  for (const listener of listeners) listener();
}

/**
 * 发布某个平台的机器人数量。数量只来自完整的名册来源：飞书 `/api/bots` 与名称快照，
 * 企业微信名单与看板快照里的连接数；从会话行推不出来，也不该推。
 */
export function publishProviderRoster(provider: 'lark' | 'wecom', count: number): void {
  publishProviderRosters({ [provider]: count });
}

/** One board snapshot is one publication, never an intermediate platform mix. */
export function publishProviderRosters(next: Partial<Record<'lark' | 'wecom', number>> & {
  dingtalkLegacyMigration?: DingtalkLegacyMigrationPresence;
}): void {
  for (const provider of ['lark', 'wecom'] as const) {
    const count = next[provider];
    if (count !== undefined && Number.isSafeInteger(count) && count >= 0) counts[provider] = count;
  }
  if (next.dingtalkLegacyMigration !== undefined) dingtalkLegacyMigration = next.dingtalkLegacyMigration;
  recompute();
}

/** Replace all plugin summary counts atomically. IDs and display names come from
 * the host registry; only the already-validated item count comes from a plugin. */
export function publishPluginProviderRoster(summaries: readonly PluginDashboardPluginSummary[]): void {
  const next: Record<string, PluginProviderRosterEntry> = {};
  for (const summary of [...summaries].sort((a, b) => a.pluginId.localeCompare(b.pluginId))) {
    next[summary.pluginId] = {
      count: summary.items.length,
      ...(summary.displayName ? { displayName: summary.displayName } : {}),
    };
  }
  const signature = JSON.stringify(next);
  pluginsKnown = true;
  if (signature === pluginProvidersSignature) { recompute(); return; }
  pluginProvidersSignature = signature;
  pluginProviders = next;
  recompute();
}

/** Logout and loss of host-admin authority must drop private plugin counts too. */
export function clearPluginProviderRoster(): void {
  if (!pluginsKnown && pluginProvidersSignature === '') return;
  pluginProviders = {};
  pluginProvidersSignature = '';
  pluginsKnown = false;
  recompute();
}

/**
 * 看板快照里的企业微信连接数。服务端只在本机管理身份、且确实有企业微信连接时才带
 * `wecomConnectionCount`；字段缺省就是 0（没有连接，或这个身份看不到企业微信）。
 */
export function wecomConnectionCountFromSnapshot(body: unknown): number {
  const value = (body as { wecomConnectionCount?: unknown } | null | undefined)?.wecomConnectionCount;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function dingtalkLegacyMigrationFromSnapshot(body: unknown): DingtalkLegacyMigrationPresence {
  const value = (body as { dingtalkLegacyMigration?: unknown } | null | undefined)?.dingtalkLegacyMigration;
  if (value === undefined) return 'absent';
  // A present but unrecognized migration field is not evidence of a fresh host.
  return value === 'present' || value === 'unknown' ? value : 'unknown';
}

export function providerRosterSnapshot(): ProviderRosterSnapshot {
  return snapshot;
}

export function subscribeProviderRoster(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useProviderRoster(): ProviderRosterSnapshot {
  return useSyncExternalStore(subscribeProviderRoster, providerRosterSnapshot, providerRosterSnapshot);
}

/**
 * 已知无飞书时按现有外接平台的能力；含飞书或尚未加载时保持飞书入口。
 * 一个纯插件部署返回 host-owned pluginId；registry 对未知插件默认全关。
 */
export function deploymentProvider(state = providerRosterSnapshot()): ProviderId {
  if (state.loaded && !state.hasLarkBots) {
    if (state.hasWecomBots) return 'wecom';
    if ((state.dingtalkLegacyMigration === 'present' || state.dingtalkLegacyMigration === 'unknown')
      && !state.hasPluginBots) return 'dingtalk';
    const plugins = Object.entries(state.pluginProviders);
    const plugin = plugins.find(([, provider]) => provider.count > 0) ?? plugins[0];
    if (plugin) return plugin[0];
  }
  return 'lark';
}

/**
 * 已知部署里主平台之外的其它平台；⌘K 仅列出它们声明支持的配置条目。
 */
export function deploymentAdditionalProviders(state = providerRosterSnapshot()): ProviderId[] {
  if (!state.loaded) return [];
  const primary = deploymentProvider(state);
  const present: ProviderId[] = [];
  if (state.hasLarkBots) present.push('lark');
  if (state.hasWecomBots) present.push('wecom');
  for (const [id, provider] of Object.entries(state.pluginProviders)) {
    if (provider.count > 0) present.push(id);
  }
  return present.filter(provider => provider !== primary);
}

/** 名册已经确认部署里没有这个平台的机器人（数量已知且为 0）；还不知道时为 false。 */
export function deploymentLacksProvider(provider: ProviderId): boolean {
  if (Object.hasOwn(counts, provider)) return counts[provider] === 0;
  return Object.hasOwn(providerRosterSnapshot().pluginProviders, provider)
    && providerRosterSnapshot().pluginProviders[provider]?.count === 0;
}

export function deploymentSupports(
  feature: keyof ProviderDeploymentCapabilities,
  state = providerRosterSnapshot(),
): boolean {
  return providerDescriptor(deploymentProvider(state)).deployment[feature];
}

/** 已确认部署不支持「群组」页时，导航里不放它。 */
export function providerNavigationItems<T extends { id: string }>(
  items: readonly T[],
  state = providerRosterSnapshot(),
): T[] {
  return deploymentSupports('groupsNavigation', state) ? [...items] : items.filter(item => item.id !== 'groups');
}

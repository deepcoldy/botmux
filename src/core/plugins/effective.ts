import { existsSync, readFileSync } from 'node:fs';
import type { BotConfig } from '../../bot-registry.js';
import type { GlobalConfig } from '../../global-config.js';
import { normalizePluginIdList } from './ids.js';

export function resolveEffectivePluginIds(bot: Pick<BotConfig, 'plugins'>, global: Pick<GlobalConfig, 'plugins'> = {}): string[] {
  const globalPlugins = normalizePluginIdList(global.plugins) ?? [];
  const botPlugins = normalizePluginIdList(bot.plugins) ?? [];
  const effective = new Set(globalPlugins);
  for (const pluginId of botPlugins) effective.add(pluginId);
  return [...effective];
}

export function updateBotPluginOverride(
  botPlugins: string[] | undefined,
  pluginId: string,
  enabled: boolean,
): string[] {
  const current = normalizePluginIdList(botPlugins) ?? [];
  if (enabled) return current.includes(pluginId) ? current : [...current, pluginId];
  return current.filter(id => id !== pluginId);
}

/** True when a plugin is enabled globally or on at least one configured Bot.
 * Accepts a lazy loader for bots so globally enabled plugins avoid reading bots.json. */
export function isPluginEnabledAnywhere(
  pluginId: string,
  global: Pick<GlobalConfig, 'plugins'> = {},
  bots: readonly Pick<BotConfig, 'plugins'>[] | (() => readonly Pick<BotConfig, 'plugins'>[]) = [],
): boolean {
  if ((normalizePluginIdList(global.plugins) ?? []).includes(pluginId)) return true;
  const list = typeof bots === 'function' ? bots() : bots;
  return list.some(bot => (normalizePluginIdList(bot.plugins) ?? []).includes(pluginId));
}

/** Non-fatal bots.json reader for post-install plugin materialization refresh.
 * Unlike loadBotsJson() (which must stay fail-closed for destructive disable /
 * uninstall checks), an unreadable or corrupt bots.json after plugin install
 * has already succeeded should warn clearly instead of aborting the command. */
export function tryReadBotsForPluginRefresh(
  botsJsonFile: string,
  parseBots: (raw: string, path: string) => readonly Pick<BotConfig, 'plugins'>[],
  warn: (message: string) => void = message => console.warn(message),
): readonly Pick<BotConfig, 'plugins'>[] {
  if (!existsSync(botsJsonFile)) return [];
  try {
    const raw = readFileSync(botsJsonFile, 'utf-8');
    return parseBots(raw, botsJsonFile);
  } catch (err: any) {
    warn(`⚠️ 读取 ${botsJsonFile} 失败，已跳过单 Bot 插件物化刷新: ${err?.message ?? String(err)}`);
    return [];
  }
}

import { loadBotConfigs } from '../bot-registry.js';
import { readBotAdminUnions } from './bot-admin-unions-store.js';

export function advertisedBotAdminUnions(dataDir: string, appId: string): string[] | undefined {
  try {
    const bot = loadBotConfigs().find(candidate => candidate.larkAppId === appId && !candidate.apiOnly);
    const snapshot = bot && readBotAdminUnions(dataDir, appId, bot.allowedUsers);
    return snapshot?.exact && snapshot.admins.size > 0 ? [...snapshot.admins].sort() : undefined;
  } catch { return undefined; }
}

export function advertisedDispatchAdminUnions(dataDir: string, appId: string): string[] | undefined {
  try {
    const bot = loadBotConfigs().find(candidate => candidate.larkAppId === appId && !candidate.apiOnly);
    const snapshot = bot && readBotAdminUnions(dataDir, appId, bot.allowedUsers);
    return snapshot && snapshot.admins.size > 0 ? [...snapshot.admins].sort() : undefined;
  } catch { return undefined; }
}

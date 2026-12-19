import { loadBotConfigsCached } from '../bot-registry.js';
import { readBotAdminUnions } from './bot-admin-unions-store.js';
import { getBotOwner } from './bot-owner-store.js';
import { getDefaultTeam } from './team-store.js';

export interface BytedcliReportAdmin { unionId: string; label: string }
export interface BytedcliReportAdminRoster { admins: BytedcliReportAdmin[]; complete: boolean }
/** Identity comes only from the selected Bot's current attested administrator
 * snapshot. Team/owner information supplies labels and never membership. */
export function readReportAdmins(dataDir: string, botAppId: string): BytedcliReportAdminRoster {
  try {
    const bot = loadBotConfigsCached().find(row => row.larkAppId === botAppId);
    if (!bot) return { admins: [], complete: true };
    if (!bot.allowedUsers?.length) return { admins: [], complete: true };
    const snapshot = readBotAdminUnions(dataDir, botAppId, bot.allowedUsers);
    if (!snapshot) return { admins: [], complete: false };
    const labels = new Map<string, string>();
    try {
      const members = getDefaultTeam(dataDir).members;
      for (const member of Array.isArray(members) ? members : []) if (typeof member?.unionId === 'string')
        labels.set(member.unionId, typeof member.name === 'string' && member.name || typeof member.email === 'string' && member.email || member.unionId);
      const owner = getBotOwner(dataDir, botAppId);
      if (typeof owner?.unionId === 'string' && typeof owner.name === 'string') labels.set(owner.unionId, owner.name);
    } catch { /* Missing display metadata never changes verified membership. */ }
    const ids = [...snapshot.admins].filter(id => /^on_[A-Za-z0-9_-]{1,128}$/.test(id)).sort();
    return { complete: snapshot.exact && ids.length === snapshot.admins.size,
      admins: ids.map(unionId => ({ unionId, label: labels.get(unionId) || unionId })) };
  } catch { return { admins: [], complete: false }; }
}
export function reportOwnerStatus(dataDir: string, botAppId: string, unionId: string): 'valid' | 'invalid' | 'unverified' {
  if (!/^on_[A-Za-z0-9_-]{1,128}$/.test(unionId)) return 'invalid';
  const roster = readReportAdmins(dataDir, botAppId);
  return roster.admins.some(admin => admin.unionId === unionId) ? 'valid' : roster.complete ? 'invalid' : 'unverified';
}

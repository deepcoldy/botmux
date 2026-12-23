import type { DaemonSession } from './types.js';
import type { ProjectInfo } from '../services/project-scanner.js';
import { listSessions } from '../services/session-store.js';

/** Only point at directories already present in this picker. Another bot,
 * chat or person's history must never add a path to a shared Feishu card. */
export function recentRepoChoices(ds: DaemonSession | undefined, projects: ProjectInfo[], viewer?: string): ProjectInfo[] {
  const owner = ds?.session.assistantOwnerOpenId ?? ds?.session.ownerOpenId;
  if (!ds || !owner || (viewer !== undefined && viewer !== owner) || projects.length < 2) return [];
  const candidates = new Set(projects.map(project => project.path));
  const lastUsed = new Map<string, number>();
  // This is an optional shortcut. The scanner remains sufficient to render
  // the full picker when the session store cannot be read or migrated.
  let history: ReturnType<typeof listSessions>;
  try { history = listSessions(); } catch { return []; }
  for (const row of history) {
    if (row.sessionId === ds.session.sessionId || row.chatId !== ds.chatId || row.larkAppId !== ds.larkAppId
        || (row.assistantOwnerOpenId ?? row.ownerOpenId) !== owner || (!row.lastCliInput && !row.cliSessionId)
        || !row.workingDir || !candidates.has(row.workingDir)) continue;
    const time = Date.parse(row.lastMessageAt ?? row.createdAt);
    if (Number.isFinite(time) && time > (lastUsed.get(row.workingDir) ?? 0)) lastUsed.set(row.workingDir, time);
  }
  return projects.filter(project => lastUsed.has(project.path))
    .sort((a, b) => lastUsed.get(b.path)! - lastUsed.get(a.path)!).slice(0, 3);
}

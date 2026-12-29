import { fetchDaemonIpc } from '../core/daemon-ipc-auth.js';
import { currentLastTurn, normalizeLastTurn } from '../core/session-task-status.js';
import type { Session } from '../types.js';
import { listOnlineDaemons, parseDaemonIpcPort } from '../utils/daemon-discovery.js';
import { blockedReasons, type ExecutionPulseSource, type PulseSession, type PulseSnapshot } from './pulse.js';

export type PersistedPulseSession = Pick<Session, 'larkAppId' | 'sessionId' | 'chatId' | 'chatType' | 'rootMessageId' | 'scope' | 'lastMessageAt' | 'status'>;

interface LocalOptions {
  dataDir: string;
  localAppIds: ReadonlySet<string>;
  offlineSessions: (appId: string, dataDir: string) => ReadonlyArray<PersistedPulseSession>;
  discover?: typeof listOnlineDaemons;
  request?: typeof fetchDaemonIpc;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function projectRows(appId: string, body: unknown): PulseSnapshot {
  if (!record(body) || !Array.isArray(body.sessions)) return { kind: 'unobserved' };
  const sessions: PulseSession[] = [];
  const unobservedChats = new Set<string>();
  for (const row of body.sessions) {
    if (!record(row)) continue;
    if (row.larkAppId && row.larkAppId !== appId) return { kind: 'unobserved' };
    if (row.chatType === 'p2p' || row.activeTurnSilentSchedule === true) continue;
    const { sessionId, chatId, scope, rootMessageId, lastMessageAt, busySinceAt, taskStatus } = row;
    if (typeof chatId !== 'string' || !chatId) continue;
    const topicId = scope === 'chat' ? undefined : rootMessageId;
    if (row.larkAppId !== appId || typeof sessionId !== 'string' || !sessionId
      || typeof lastMessageAt !== 'number' || !Number.isFinite(lastMessageAt) || !record(taskStatus)
      || (scope !== undefined && scope !== 'thread' && scope !== 'chat')
      || (scope !== 'chat' && (typeof topicId !== 'string' || !topicId))) {
      unobservedChats.add(chatId);
      continue;
    }
    const identity = { sessionId, chatId, topicId: typeof topicId === 'string' ? topicId : undefined };
    const turn = currentLastTurn(row);
    switch (taskStatus.kind) {
      case 'working':
        sessions.push({ ...identity, status: 'working', lastActivity: Math.max(lastMessageAt,
          typeof busySinceAt === 'number' && Number.isFinite(busySinceAt) ? busySinceAt : 0) });
        break;
      case 'needs_you': {
        const reason = blockedReasons.find(code => code === taskStatus.reason);
        if (!reason) { unobservedChats.add(chatId); continue; }
        sessions.push({ ...identity, status: 'needs_you', reason, lastActivity: lastMessageAt, turnId: turn?.turnId });
        break;
      }
      case 'closed': {
        const last = normalizeLastTurn(row.lastTurn);
        const spawned = typeof row.spawnedAt === 'number' && Number.isFinite(row.spawnedAt) ? row.spawnedAt : 0;
        sessions.push({ ...identity, status: 'closed', lastActivity: last?.startedAt ?? spawned, turnId: last?.turnId });
        break;
      }
      case 'delivered': case 'idle': case 'unfinished':
        sessions.push({ ...identity, status: 'idle', lastActivity: lastMessageAt, turnId: turn?.turnId });
        break;
      default: unobservedChats.add(chatId);
    }
  }
  return { kind: 'online', sessions, unobservedChats };
}

function offlineSnapshot(options: LocalOptions, appId: string): PulseSnapshot {
  const sessions: PulseSession[] = [];
  try {
    for (const row of options.offlineSessions(appId, options.dataDir)) {
      if (row.larkAppId !== appId || row.chatType === 'p2p' || !row.sessionId || !row.chatId
        || !row.lastMessageAt || (row.scope !== 'chat' && !row.rootMessageId)) continue;
      const lastActivity = Date.parse(row.lastMessageAt);
      if (!Number.isFinite(lastActivity)) continue;
      sessions.push({ sessionId: row.sessionId, chatId: row.chatId, topicId: row.scope === 'chat' ? undefined : row.rootMessageId,
        status: row.status === 'closed' ? 'closed' : 'idle', lastActivity });
    }
  } catch {
    return { kind: 'offline', sessions: [] };
  }
  return { kind: 'offline', sessions };
}

export function localPulseSource(options: LocalOptions): ExecutionPulseSource {
  const { dataDir, localAppIds, discover = listOnlineDaemons, request = fetchDaemonIpc } = options;
  let daemons: ReturnType<typeof listOnlineDaemons> | undefined;
  return {
    isLocal: appId => localAppIds.has(appId),
    async snapshot(appId) {
      if (!localAppIds.has(appId)) return { kind: 'unobserved' };
      try {
        daemons ??= discover(dataDir, { strict: true });
        const matches = daemons.filter(daemon => daemon.larkAppId === appId);
        if (!matches.length) return offlineSnapshot(options, appId);
        const port = matches.length === 1 && parseDaemonIpcPort(matches[0].ipcPort);
        if (!port) return { kind: 'unobserved' };
        const response = await request(port, '/api/sessions?include=taskStatus', { signal: AbortSignal.timeout(2000) });
        return response.ok ? projectRows(appId, await response.json()) : { kind: 'unobserved' };
      } catch {
        return { kind: 'unobserved' };
      }
    },
  };
}

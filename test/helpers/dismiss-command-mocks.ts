import { vi } from 'vitest';
import type { Session } from '../../src/types.js';
import type { SessionGroupEntry } from '../../src/services/session-groups-store.js';
import type { CloseSessionResult } from '../../src/core/worker-pool.js';
import type { LocalBotOnlyChatProof } from '../../src/services/groups-store.js';

export const h = {
  entry: undefined as SessionGroupEntry | undefined,
  rows: [] as Session[],
  peers: [] as Session[],
  close: vi.fn<(id: string) => Promise<CloseSessionResult>>(),
  disband: vi.fn(async (): Promise<{ ok: true } | { ok: false; error: string }> => ({ ok: true })),
  gone: vi.fn(async (): Promise<'disbanded' | 'bot_removed' | undefined> => undefined),
  retained: vi.fn(async (): Promise<true | undefined> => true),
  owns: vi.fn(async (): Promise<LocalBotOnlyChatProof> => ({ ok: true, multiBot: false, onlinePeers: [] })),
  inventory: vi.fn<() => Session[]>(),
  closedInventory: vi.fn<() => Session[]>(),
  cleanupTemp: vi.fn<(sessionId: string, dataDir?: string) => Promise<boolean>>(),
  remove: vi.fn(),
  online: vi.fn((app: string): { larkAppId: string; ipcPort: number } | null => ({ larkAppId: app, ipcPort: 4100 })),
  ipc: vi.fn(),
};

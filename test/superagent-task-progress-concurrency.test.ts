import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const interleave = vi.hoisted(() => ({
  dbPath: '',
  transitionActiveToDone: false,
  moveSelectedActiveBehindCursor: false,
  activeReads: 0,
  writes: 0,
}));

// Inject a real second-connection write at one exact read boundary. SQL parsing,
// snapshots and all ticket reads remain the production implementations.
vi.mock('../src/services/sqlite-compat.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/sqlite-compat.js')>();
  return {
    ...actual,
    openDatabaseSyncOrThrow(path: string, opts: { readOnly?: boolean } = {}) {
      const db = actual.openDatabaseSyncOrThrow(path, opts);
      if (!opts.readOnly || path !== interleave.dbPath) return db;
      return {
        get inTransaction() { return db.inTransaction; },
        exec: (sql: string) => db.exec(sql),
        close: () => db.close(),
        prepare(sql: string) {
          const statement = db.prepare(sql);
          return {
            get: (...params: unknown[]) => statement.get(...params),
            run: (...params: unknown[]) => statement.run(...params),
            all: (...params: unknown[]) => {
              if (sql.includes("status IN ('open', 'running', 'waiting')")) {
                interleave.activeReads++;
                if (interleave.moveSelectedActiveBehindCursor && interleave.activeReads === 2) {
                  interleave.moveSelectedActiveBehindCursor = false;
                  const writer = actual.openDatabaseSyncOrThrow(path);
                  try {
                    writer.prepare("UPDATE sa_tickets SET last_routed_at = 0 WHERE router_app_id = ? AND ticket_id = 'T-4'")
                      .run('cli_concurrent_router');
                    interleave.writes++;
                  } finally {
                    writer.close();
                  }
                }
              }
              if (interleave.transitionActiveToDone && sql.includes("status = 'done'")) {
                interleave.transitionActiveToDone = false;
                const writer = actual.openDatabaseSyncOrThrow(path);
                try {
                  writer.prepare("UPDATE sa_tickets SET status = 'done', updated_at = 3000 WHERE router_app_id = ? AND ticket_id = 'T-1'")
                    .run('cli_concurrent_router');
                  interleave.writes++;
                } finally {
                  writer.close();
                }
              }
              return statement.all(...params);
            },
          };
        },
      };
    },
  };
});

import { SuperAgentStore, superAgentDbPath } from '../src/core/superagent/store.js';
import { collectSuperAgentTicketProgress } from '../src/services/session-task-progress.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-sa-progress-concurrent-'));
  interleave.dbPath = superAgentDbPath(dir);
  interleave.transitionActiveToDone = false;
  interleave.moveSelectedActiveBehindCursor = false;
  interleave.activeReads = 0;
  interleave.writes = 0;
  const store = new SuperAgentStore(interleave.dbPath);
  try {
    store.createTicket({
      routerAppId: 'cli_concurrent_router', title: 'changes state during read', status: 'running',
      originChatId: 'oc_origin', now: 1000,
    });
    store.createTicket({
      routerAppId: 'cli_concurrent_router', title: 'distinct recent done', status: 'done',
      originChatId: 'oc_origin', now: 2000,
    });
  } finally {
    store.close();
  }
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function read() {
  return collectSuperAgentTicketProgress({
    routerAppId: 'cli_concurrent_router',
    sessionId: 'sess_router',
    chatId: 'oc_home',
    superAgentConfig: { enabled: true, routerSessionMode: 'unified', routerHomeChatId: 'oc_home' },
    dataDir: dir,
    maxRecentDone: 1,
  });
}

describe('SuperAgent progress concurrent reads', () => {
  it('returns the active ticket and the distinct done ticket once on a stable DB', () => {
    expect(read().map(item => `${item.id}:${item.state}`)).toEqual(['T-1:running', 'T-2:done']);
    expect(interleave.writes).toBe(0);
  });

  it('keeps one snapshot when a ticket settles between active and done reads', () => {
    interleave.transitionActiveToDone = true;
    const items = read();
    expect(interleave.writes).toBe(1);
    expect(items.map(item => `${item.id}:${item.state}`)).toEqual(['T-1:running', 'T-2:done']);
  });

  it('does not repeat a selected row when its ordering key moves behind the cursor between pages', () => {
    const raw = openDatabaseSyncOrThrow(interleave.dbPath);
    try {
      raw.exec('DELETE FROM sa_tickets; DELETE FROM sa_ticket_seq;');
    } finally {
      raw.close();
    }
    const store = new SuperAgentStore(interleave.dbPath);
    try {
      for (let i = 1; i <= 10; i++) {
        store.createTicket({
          routerAppId: 'cli_concurrent_router', title: `active ${i}`, status: 'running',
          originChatId: 'oc_origin', workerThreadRoot: `om_row_${i}`, now: 1000,
        });
      }
    } finally {
      store.close();
    }
    const readPages = () => collectSuperAgentTicketProgress({
      routerAppId: 'cli_concurrent_router', sessionId: 'sess_router', chatId: 'oc_home',
      superAgentConfig: { enabled: true, routerSessionMode: 'unified', routerHomeChatId: 'oc_home' },
      dataDir: dir, maxRecentDone: 0,
      excludeThreadRoots: new Set(Array.from({ length: 6 }, (_, i) => `om_row_${i + 5}`)),
    });
    const stable = readPages();
    expect(stable.map(item => item.id)).toEqual(['T-4', 'T-3', 'T-2', 'T-1']);

    interleave.activeReads = 0;
    interleave.moveSelectedActiveBehindCursor = true;
    const items = readPages();
    expect(interleave.writes).toBe(1);
    expect(items.map(item => item.id)).toEqual(stable.map(item => item.id));
  });
});

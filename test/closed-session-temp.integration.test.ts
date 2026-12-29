/** Real SQLite + filesystem proof for cross-Bot scratch identity collisions. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '../src/types.js';

let dataDir: string;
vi.mock('../src/config.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return {
    ...actual,
    config: {
      ...actual.config,
      session: { ...actual.config.session, get dataDir() { return dataDir; } },
    },
  };
});

import * as sessionStore from '../src/services/session-store.js';
import { setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { cleanupClosedSessionTemp } from '../src/core/closed-session-temp.js';
import { cleanupSessionTempDir, ensureSessionTempDir } from '../src/core/session-temp.js';
import {
  ensurePrivateGatewayDir,
  removeSessionMcpGatewayDir,
  sessionMcpGatewaySocketDir,
} from '../src/core/plugins/mcp/socket-dir.js';
import { readPersistedSessionRows, seedPersistedSessionRows } from './helpers/session-store-disk.js';

const ID = 'shared-session-id';
const TARGET_CHAT = 'oc_dismiss_target';
const OTHER_CHAT = 'oc_unrelated_active_chat';
const row = (status: 'active' | 'closed', chatId: string, larkAppId: string): Session => ({
  sessionId: ID,
  chatId,
  rootMessageId: `om_${status}`,
  title: `${status} session`,
  status,
  createdAt: '2026-01-01T00:00:00Z',
  larkAppId,
});

function seedStores(duplicate: boolean): void {
  seedPersistedSessionRows(dataDir, 'app-A', { [ID]: row('closed', TARGET_CHAT, 'app-A') });
  if (duplicate) {
    seedPersistedSessionRows(dataDir, 'app-B', { [ID]: row('active', OTHER_CHAT, 'app-B') });
  }
}

function realArtifacts(): { scratch: string; liveFile: string; gateway: string } {
  const scratch = ensureSessionTempDir(dataDir, ID);
  const liveFile = join(scratch, 'active-artifact');
  writeFileSync(liveFile, 'must survive ambiguous identity');
  const gateway = sessionMcpGatewaySocketDir(ID, dataDir);
  ensurePrivateGatewayDir(gateway);
  writeFileSync(join(gateway, 'auth-token'), 'test-only');
  return { scratch, liveFile, gateway };
}

beforeEach(() => {
  dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-closed-temp-integration-')));
  sessionStore.init('app-A');
  setActiveSessionsRegistry(new Map());
});

afterEach(async () => {
  setActiveSessionsRegistry(undefined);
  if (!dataDir) return;
  await cleanupSessionTempDir(dataDir, ID).catch(() => {});
  try { removeSessionMcpGatewayDir(ID, dataDir); } catch { /* test teardown */ }
  rmSync(dataDir, { recursive: true, force: true });
});

describe('cleanupClosedSessionTemp real cross-store identity', () => {
  it('cleans a unique durable closed session scratch and Gateway', async () => {
    seedStores(false);
    const artifacts = realArtifacts();
    expect(sessionStore.findClosedSessionsByChatStrict(TARGET_CHAT)).toEqual([
      expect.objectContaining({ sessionId: ID, larkAppId: 'app-A' }),
    ]);
    await expect(cleanupClosedSessionTemp(ID, dataDir)).resolves.toBe(true);
    expect(existsSync(artifacts.scratch)).toBe(false);
    expect(existsSync(artifacts.gateway)).toBe(false);
  });

  it('retains every artifact when another Bot owns the same active id in an unrelated chat', async () => {
    seedStores(true);
    const artifacts = realArtifacts();
    await expect(cleanupClosedSessionTemp(ID, dataDir)).resolves.toBe(false);
    expect(existsSync(artifacts.liveFile)).toBe(true);
    expect(existsSync(artifacts.gateway)).toBe(true);
    expect(readPersistedSessionRows(dataDir, 'app-B')[ID]).toMatchObject({
      sessionId: ID, status: 'active', chatId: OTHER_CHAT,
    });
  });
});

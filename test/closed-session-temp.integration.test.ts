/** Real SQLite + filesystem proof for cross-Bot scratch identity collisions. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { Session } from '../src/types.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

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
  sessionMcpGatewaySocketRoot,
} from '../src/core/plugins/mcp/socket-dir.js';
import { readPersistedSessionRows, seedPersistedSessionRows } from './helpers/session-store-disk.js';

const ID = 'shared-session-id';
const TARGET_CHAT = 'oc_dismiss_target';
const OTHER_CHAT = 'oc_unrelated_active_chat';
const children: ChildProcess[] = [];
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
  // Bun evaluates multiple test files in one process; another file may have
  // pinned and removed this root before this file runs. Never pin or delete a
  // shared root here, just restore the directory this test needs.
  mkdirSync(sessionMcpGatewaySocketRoot(), { recursive: true, mode: 0o700 });
  dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-closed-temp-integration-')));
  sessionStore.init('app-A');
  setActiveSessionsRegistry(new Map());
});

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGKILL');
      await exited;
    }
  }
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

  it('honours the ownership callback before retiring a Gateway directory', () => {
    seedStores(false);
    const artifacts = realArtifacts();
    expect(removeSessionMcpGatewayDir(ID, dataDir, () => false)).toBe(false);
    expect(existsSync(artifacts.gateway)).toBe(true);
    expect(existsSync(join(artifacts.gateway, 'auth-token'))).toBe(true);
  });

  it('atomically retires the old Gateway before a peer process can recreate it', async () => {
    seedStores(false);
    const artifacts = realArtifacts();
    const ready = join(dataDir, 'peer-ready');
    let child: ChildProcess | undefined;
    const removed = removeSessionMcpGatewayDir(ID, dataDir, () => {
      const ownWasClosed = sessionStore.getSessionFresh(ID)?.status === 'closed';
      // The peer becomes active only after the owner's predicate has passed.
      seedPersistedSessionRows(dataDir, 'app-B', { [ID]: row('active', OTHER_CHAT, 'app-B') });
      child = spawnTsEvalWithRepoImports(`
        import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { ensurePrivateGatewayDir, withSessionMcpGatewayLifecycleSync } from './src/core/plugins/mcp/socket-dir.js';
        writeFileSync(${JSON.stringify(ready)}, 'ready');
        withSessionMcpGatewayLifecycleSync(${JSON.stringify(ID)}, ${JSON.stringify(dataDir)}, () => {
          const dir = ${JSON.stringify(artifacts.gateway)};
          ensurePrivateGatewayDir(dir);
          writeFileSync(join(dir, 'auth'), 'live-peer-token');
        });
      `, { stdio: ['ignore', 'pipe', 'pipe'] });
      children.push(child);
      const deadline = Date.now() + 5_000;
      while (!existsSync(ready)) {
        if (Date.now() > deadline) throw new Error('peer did not reach the lifecycle lock');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
      // Without the shared lock the peer publishes its token inside this window
      // and the old recursive removal deletes it. With the lock it must wait
      // until after the atomic rename, then recreate a fresh live directory.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      return ownWasClosed;
    });
    expect(removed).toBe(true);
    expect(child).toBeDefined();
    let stderr = '';
    child!.stderr?.on('data', chunk => { stderr += String(chunk); });
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child!.once('error', reject);
      child!.once('exit', code => resolve(code));
    });
    expect(exitCode, stderr).toBe(0);
    expect(readPersistedSessionRows(dataDir, 'app-B')[ID]).toMatchObject({ status: 'active', chatId: OTHER_CHAT });
    expect(existsSync(join(artifacts.gateway, 'auth'))).toBe(true);
  });
});

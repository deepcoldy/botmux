// Real SQLite/filesystem coverage shared by Vitest and the Bun test leg.
// No module-registry mocks: run-bun-tests must execute the same behavior.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acquireChatDeletionGuardSync,
  ChatDeletionInProgressError,
} from '../src/services/chat-deletion-guard.js';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';

let dataDir: string;
let previousDataDir: string | undefined;
let store: typeof import('../src/services/session-store.js');

beforeAll(async () => {
  previousDataDir = process.env.SESSION_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-chat-deletion-guard-'));
  process.env.SESSION_DATA_DIR = dataDir;
  store = await import('../src/services/session-store.js');
});

beforeEach(() => {
  store.init('test-app');
  store.__testOnly_setAfterChatCreationFence(undefined);
});

afterAll(() => {
  if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

describe('chat deletion creation fence', () => {
  it('rejects creation while deletion is pending or completed, and reopens after abort', () => {
    const completed = acquireChatDeletionGuardSync(dataDir, 'chat-delete', () => true);
    expect(completed).toBeDefined();
    expect(() => store.createSession('chat-delete', 'root-before-delete', 'late')).toThrow(ChatDeletionInProgressError);
    expect(store.findActiveSessionsByChatStrict('chat-delete')).toEqual([]);

    completed!.complete();
    expect(() => store.createSession('chat-delete', 'root-after-delete', 'queued late')).toThrow(ChatDeletionInProgressError);
    expect(acquireChatDeletionGuardSync(dataDir, 'chat-delete', () => true)).toBeUndefined();

    const aborted = acquireChatDeletionGuardSync(dataDir, 'chat-abort', () => true);
    expect(aborted).toBeDefined();
    aborted!.abort();
    expect(store.createSession('chat-abort', 'root-after-abort', 'allowed').status).toBe('active');
  });

  it('fences a first active-row write through updateSession upsert', () => {
    const seed = store.createSession('chat-upsert-seed', 'root-upsert-seed', 'seed');
    const row = structuredClone(seed);
    row.sessionId = 'upsert-active-row';
    row.chatId = 'chat-upsert';
    const guard = acquireChatDeletionGuardSync(dataDir, 'chat-upsert', () => true);
    expect(guard).toBeDefined();
    try {
      expect(() => store.updateSession(row)).toThrow(ChatDeletionInProgressError);
      expect(store.findActiveSessionsByChatStrict('chat-upsert')).toEqual([]);
    } finally { guard!.abort(); }

    store.updateSession(row);
    expect(store.getOwnedSession(row.sessionId)?.status).toBe('active');
  });

  it('does not publish an in-memory dispatch row when the fence refuses creation', () => {
    const guard = acquireChatDeletionGuardSync(dataDir, 'chat-dispatch', () => true);
    expect(guard).toBeDefined();
    try {
      expect(() => store.createDispatchLaunchSession({
        dispatchId: 'dispatch-delete',
        chatId: 'chat-dispatch',
        rootMessageId: 'root-dispatch',
        title: 'refused dispatch',
        chatType: 'group',
        workingDir: '/tmp/project',
        larkAppId: 'test-app',
        requestedOverride: null,
        effectiveOverride: null,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })).toThrow(ChatDeletionInProgressError);
      expect(store.listSessionsStrict().filter(session => session.chatId === 'chat-dispatch')).toEqual([]);
    } finally { guard!.abort(); }
  });

  it('holds the creation lock through COMMIT and exposes the committed child to inventory', () => {
    const parent = store.createSession('chat-commit', 'root-parent', 'parent');
    let childId: string | undefined;
    const probeSource = `
      import { withChatSessionCreationFenceSync } from './src/services/chat-deletion-guard.js';
      try {
        withChatSessionCreationFenceSync(${JSON.stringify(dataDir)}, 'chat-commit', false, () => {
          console.log('CHILD_FENCE=entered');
        }, { maxWaitMs: 50 });
      } catch (error) {
        console.log('CHILD_FENCE=' + error.name);
      }
    `;
    const runProbe = () => spawnSyncTsEvalWithRepoImports(probeSource, {
      encoding: 'utf-8',
      env: { ...process.env, SESSION_DATA_DIR: dataDir },
      timeout: 10_000,
    });
    store.__testOnly_setAfterChatCreationFence(sessionId => {
      if (sessionId !== childId) return;
      const probe = runProbe();
      expect(probe.status, probe.stdout + probe.stderr).toBe(0);
      expect(probe.stdout).toContain('CHILD_FENCE=FileLockTimeoutError');
      expect(probe.stdout).not.toContain('CHILD_FENCE=entered');
    });
    try {
      store.createSessionWithOwnedMutation({
        chatId: 'chat-commit',
        rootMessageId: 'root-child',
        title: 'child',
        ownedSessionIds: [parent.sessionId],
      }, (_rows, child) => { childId = child.sessionId; });
    } finally {
      store.__testOnly_setAfterChatCreationFence(undefined);
    }
    expect(childId).toBeDefined();

    const afterCommit = runProbe();
    expect(afterCommit.status, afterCommit.stdout + afterCommit.stderr).toBe(0);
    expect(afterCommit.stdout).toContain('CHILD_FENCE=entered');
    expect(store.findActiveSessionsByChatStrict('chat-commit')).toHaveLength(2);
    expect(acquireChatDeletionGuardSync(
      dataDir,
      'chat-commit',
      () => store.findActiveSessionsByChatStrict('chat-commit').length === 0,
    )).toBeUndefined();
  });
});

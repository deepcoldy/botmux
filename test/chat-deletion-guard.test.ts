// Real SQLite/filesystem coverage shared by Vitest and the Bun test leg.
// No module-registry mocks: run-bun-tests must execute the same behavior.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acquireChatDeletionGuardSync,
  ChatDeletionGuardOwnershipError,
  ChatDeletionInProgressError,
  withChatSessionCreationFenceSync,
} from '../src/services/chat-deletion-guard.js';
import { spawnSyncTsEvalWithRepoImports, spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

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
    expect(() => completed!.abort()).toThrow(ChatDeletionGuardOwnershipError);
    expect(() => store.createSession('chat-delete', 'root-after-delete', 'queued late')).toThrow(ChatDeletionInProgressError);
    expect(acquireChatDeletionGuardSync(dataDir, 'chat-delete', () => true)).toBeUndefined();

    const aborted = acquireChatDeletionGuardSync(dataDir, 'chat-abort', () => true);
    expect(aborted).toBeDefined();
    aborted!.abort();
    expect(store.createSession('chat-abort', 'root-after-abort', 'allowed').status).toBe('active');
  });

  it('passes chat-less rows through the fence (CI regression: undefined chatId)', () => {
    // The fence coordinates a real Lark chat; rows without a chat id (terminal
    // and process-cleanup fixtures) have no deletion target and must write through.
    expect(withChatSessionCreationFenceSync(dataDir, undefined as unknown as string, false, () => 'written')).toBe('written');
    expect(withChatSessionCreationFenceSync(dataDir, '', false, () => 'written')).toBe('written');
    const seeded = store.createSession('chat-with-id', 'root-seed', 'seed');
    const chatless = structuredClone(seeded);
    chatless.sessionId = 'chatless-row-1';
    delete (chatless as { chatId?: string }).chatId;
    expect(() => store.updateSession(chatless)).not.toThrow();
    expect(store.getOwnedSession('chatless-row-1')?.status).toBe('active');
  });

  it('fences a closed-to-active resume as well as new-row creation', () => {
    const session = store.createSession('chat-resume', 'root-resume', 'resume target');
    store.closeSession(session.sessionId);
    expect(store.getOwnedSession(session.sessionId)?.status).toBe('closed');
    expect(store.getSessionFresh(session.sessionId)?.status).toBe('closed');
    const guard = acquireChatDeletionGuardSync(
      dataDir,
      'chat-resume',
      () => store.findActiveSessionsByChatStrict('chat-resume').length === 0,
    );
    expect(guard).toBeDefined();
    try {
      // Close replay remains legal under the marker; only new-active transitions are fenced.
      expect(() => store.closeSession(session.sessionId)).not.toThrow();
      expect(store.getOwnedSession(session.sessionId)?.status).toBe('closed');
      expect(() => store.createSession('chat-resume', 'root-resume-other', 'ordinary blocked')).toThrow(ChatDeletionInProgressError);
      expect(() => store.reactivateClosedSession(session.sessionId)).toThrow(ChatDeletionInProgressError);
      expect(store.getOwnedSession(session.sessionId)?.status).toBe('closed');
    } finally { guard!.abort(); }

    expect(store.reactivateClosedSession(session.sessionId)).toMatchObject({
      ok: true,
      session: { status: 'active' },
    });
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
        sandbox: undefined,
        requestedOverride: null,
        effectiveOverride: null,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })).toThrow(ChatDeletionInProgressError);
      expect(store.listSessionsStrict().filter(session => session.chatId === 'chat-dispatch')).toEqual([]);
    } finally { guard!.abort(); }
  });

  it('refuses a readonly dispatch before publishing any session row', () => {
    expect(() => store.createDispatchLaunchSession({
      dispatchId: 'dispatch-readonly',
      chatId: 'chat-dispatch-readonly',
      rootMessageId: 'root-dispatch-readonly',
      title: 'refused readonly dispatch',
      chatType: 'group',
      workingDir: '/tmp/project',
      larkAppId: 'test-app',
      sandbox: 'readonly',
      requestedOverride: null,
      effectiveOverride: null,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })).toThrow('does not support readonly');
    expect(store.listSessionsStrict().filter(session => session.chatId === 'chat-dispatch-readonly')).toEqual([]);
  });

  it('fences an active row moving into a deleted target chat', () => {
    const source = store.createSession('chat-rehome-source', 'root-rehome', 'source');
    const guard = acquireChatDeletionGuardSync(dataDir, 'chat-rehome-target', () => true);
    expect(guard).toBeDefined();
    const moved = structuredClone(source);
    moved.chatId = 'chat-rehome-target';
    try {
      expect(() => store.updateSession(moved)).toThrow(ChatDeletionInProgressError);
      expect(store.getSessionFresh(source.sessionId)?.chatId).toBe('chat-rehome-source');
    } finally { guard!.abort(); }

    moved.chatId = 'chat-rehome-target';
    store.updateSession(moved);
    expect(store.getSessionFresh(source.sessionId)?.chatId).toBe('chat-rehome-target');
  });

  it('does not stall a nonblocking creator behind a peer fence', async () => {
    const parent = store.createSession('chat-nonblocking-parent', 'root-nonblocking-parent', 'parent');
    const holderSource = `
      import { withChatSessionCreationFenceSync } from './src/services/chat-deletion-guard.js';
      withChatSessionCreationFenceSync(${JSON.stringify(dataDir)}, 'chat-nonblocking-child', false, () => {
        console.log('PEER_FENCE_HELD');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
        console.log('PEER_FENCE_RELEASE');
      });
    `;
    const holder = spawnTsEvalWithRepoImports(holderSource, {
      env: { ...process.env, SESSION_DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
    });
    let output = '';
    holder.stdout?.on('data', chunk => { output += chunk; });
    holder.stderr?.on('data', chunk => { output += chunk; });
    const held = new Promise<void>((resolve, reject) => {
      holder.stdout?.on('data', () => { if (output.includes('PEER_FENCE_HELD')) resolve(); });
      holder.on('error', reject);
    });
    const exited = new Promise<number | null>(resolve => holder.on('close', resolve));
    let completed = false;
    try {
      await held;
      const startedAt = performance.now();
      let creationError: unknown;
      try {
        store.createSessionWithOwnedMutation({
          chatId: 'chat-nonblocking-child',
          rootMessageId: 'root-nonblocking-child',
          title: 'child',
          ownedSessionIds: [parent.sessionId],
          nonblocking: true,
        }, () => undefined);
      } catch (error) { creationError = error; }
      expect(creationError, creationError instanceof Error ? creationError.stack : String(creationError))
        .toBeInstanceOf(store.SessionStoreBusyError);
      expect(performance.now() - startedAt).toBeLessThan(1_000);
      completed = true;
    } finally {
      if (!completed && holder.exitCode === null && holder.signalCode === null) holder.kill();
      const holderExit = await exited;
      if (completed) expect(holderExit, output).toBe(0);
    }

    store.createSessionWithOwnedMutation({
      chatId: 'chat-nonblocking-child',
      rootMessageId: 'root-nonblocking-child',
      title: 'child',
      ownedSessionIds: [parent.sessionId],
      nonblocking: true,
    }, () => undefined);
    expect(store.findActiveSessionsByChatStrict('chat-nonblocking-child')).toHaveLength(1);
  });

  it('fresh-reads the current store across restart overlap', () => {
    const appId = 'shared-restart-app';
    const chatId = 'chat-restart-overlap';
    store.init(appId);
    expect(store.listSessionsStrict()).toEqual([]);
    const childSource = `
      import { init, createSession } from './src/services/session-store.js';
      init(${JSON.stringify(appId)});
      const session = createSession(${JSON.stringify(chatId)}, 'root-restart', 'peer');
      console.log('ROW_ID=' + session.sessionId);
    `;
    const created = spawnSyncTsEvalWithRepoImports(childSource, {
      encoding: 'utf-8', env: { ...process.env, SESSION_DATA_DIR: dataDir }, timeout: 10_000,
    });
    expect(created.status, created.stdout + created.stderr).toBe(0);
    const sessionId = created.stdout.match(/ROW_ID=([^\s]+)/)?.[1];
    expect(sessionId).toBeDefined();
    expect(store.findActiveSessionsByChatStrict(chatId)).toHaveLength(1);
    expect(store.getSessionFresh(sessionId!)?.status).toBe('active');
    expect(acquireChatDeletionGuardSync(dataDir, chatId, () =>
      store.findActiveSessionsByChatStrict(chatId).length === 0)).toBeUndefined();

    store.init(appId);
    const closeSource = `
      import { init, closeSession } from './src/services/session-store.js';
      init(${JSON.stringify(appId)});
      closeSession(${JSON.stringify(sessionId)});
    `;
    const closed = spawnSyncTsEvalWithRepoImports(closeSource, {
      encoding: 'utf-8', env: { ...process.env, SESSION_DATA_DIR: dataDir }, timeout: 10_000,
    });
    expect(closed.status, closed.stdout + closed.stderr).toBe(0);
    expect(store.findActiveSessionsByChatStrict(chatId)).toEqual([]);
    expect(store.getSessionFresh(sessionId!)?.status).toBe('closed');
    const guard = acquireChatDeletionGuardSync(dataDir, chatId, () =>
      store.findActiveSessionsByChatStrict(chatId).length === 0);
    expect(guard).toBeDefined();
    guard!.abort();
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

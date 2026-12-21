import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let dir: string;
vi.mock('../src/config.js', () => ({ config: { session: { get dataDir() { return dir; } } } }));
vi.mock('../src/utils/logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import * as store from '../src/services/session-store.js';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-agy-shared-store-'));
  store.init('agy-shared-app');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('session-store persistence for Antigravity sharedServer', () => {
  it('round-trips sharedServer through SQLite reload and prevents stale whole-row writes from erasing it', () => {
    const s = store.createSession('oc_chat', 'om_root_1', 'Initial topic', 'group', 'thread');
    s.larkAppId = 'agy-shared-app';
    // Ordinary unstarted command shell: no cliId yet, but stale launch fields.
    s.agentFrozen = true;
    s.wrapperCli = 'old-wrapper';
    store.updateSession(s);

    // Take a stale pre-/adopt snapshot before binding sharedServer
    const stalePreAdopt = structuredClone(s);
    const rollbackSnapshot = structuredClone(stalePreAdopt);

    // Bind sharedServer + conversationId (as /adopt does)
    s.cliId = 'antigravity';
    delete s.agentFrozen;
    delete s.wrapperCli;
    s.cliSessionId = 'de944915-f46a-444e-a8e1-70afdd4fb7c4';
    s.sharedServer = {
      transport: 'agy-connect',
      serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json', home: '/tmp/agy-home',
    };
    s.projectRouteRevision = 2;
    s.projectImportSource = 'adopt';
    s.projectImportPending = true;
    store.updateSession(s, {
      antigravitySharedBindingTransition: {
        expectedSharedServer: stalePreAdopt.sharedServer,
        expectedCliSessionId: stalePreAdopt.cliSessionId,
        expectedLastTurn: stalePreAdopt.lastTurn,
        expectedLastHumanMessageAt: stalePreAdopt.lastHumanMessageAt,
      },
    });

    // Stale async writer overwrites title with pre-/adopt snapshot
    stalePreAdopt.title = 'Late title update';
    store.updateSession(stalePreAdopt);

    // Reload from SQLite and verify sharedServer + cliSessionId survived intact
    store.init('agy-shared-app');
    const reloaded = store.getOwnedSession(s.sessionId);
    expect(reloaded?.sharedServer).toEqual({
      transport: 'agy-connect',
      serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json', home: '/tmp/agy-home',
    });
    expect(reloaded?.cliSessionId).toBe('de944915-f46a-444e-a8e1-70afdd4fb7c4');
    expect(reloaded?.title).toBe('Late title update');
    expect(reloaded?.cliId).toBe('antigravity');
    expect(reloaded?.agentFrozen).toBeUndefined();
    expect(reloaded?.wrapperCli).toBeUndefined();
    expect(reloaded?.projectRouteRevision).toBe(2);
    expect(reloaded?.projectImportSource).toBe('adopt');
    expect(reloaded?.projectImportPending).toBe(true);

    // The real project-import settlement writer can still clear pending, while
    // the stale write above could not erase it.
    const settled = structuredClone(reloaded!);
    settled.projectImportPending = false;
    store.updateSession(settled, { projectImportPendingWrite: true });
    store.init('agy-shared-app');
    expect(store.getOwnedSession(s.sessionId)?.projectImportPending).toBe(false);

    // An intentional failed-adopt rollback clears the complete transition,
    // including keys absent from the pre-adopt snapshot.
    store.updateSession(rollbackSnapshot, {
      antigravitySharedBindingTransition: {
        expectedSharedServer: s.sharedServer,
        expectedCliSessionId: s.cliSessionId,
        expectedLastTurn: s.lastTurn,
        expectedLastHumanMessageAt: s.lastHumanMessageAt,
      },
    });
    store.init('agy-shared-app');
    const rolledBack = store.getOwnedSession(s.sessionId);
    expect(rolledBack?.sharedServer).toBeUndefined();
    expect(rolledBack?.cliSessionId).toBeUndefined();
    expect(rolledBack?.projectImportSource).toBeUndefined();
    expect(rolledBack?.projectImportPending).toBeUndefined();
    expect(rolledBack?.projectRouteRevision).toBeUndefined();
    expect(rolledBack?.wrapperCli).toBe('old-wrapper');
    expect(rolledBack?.agentFrozen).toBe(true);
  });
  it('requires explicit binding writes and rejects a rollback whose expected identity is stale', () => {
    const original = store.createSession('oc_chat', 'om_root_cas', 'Initial topic', 'group', 'thread');
    original.larkAppId = 'agy-shared-app';
    original.cliId = 'antigravity';
    store.updateSession(original);

    const bound = structuredClone(original);
    bound.cliSessionId = 'de944915-f46a-444e-a8e1-70afdd4fb7c4';
    bound.sharedServer = {
      transport: 'agy-connect',
      serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json', home: '/tmp/agy-home',
    };
    expect(() => store.updateSession(bound)).toThrow(/explicit transition/);
    expect(store.getOwnedSession(original.sessionId)?.sharedServer).toBeUndefined();

    store.updateSession(bound, {
      antigravitySharedBindingTransition: {
        expectedSharedServer: undefined,
        expectedCliSessionId: undefined,
        expectedLastTurn: original.lastTurn,
        expectedLastHumanMessageAt: original.lastHumanMessageAt,
      },
    });
    const staleRollback = structuredClone(original);
    expect(() => store.updateSession(staleRollback, {
      antigravitySharedBindingTransition: {
        expectedSharedServer: { ...bound.sharedServer!, home: '/tmp/a-different-home' },
        expectedCliSessionId: bound.cliSessionId,
        expectedLastTurn: bound.lastTurn,
        expectedLastHumanMessageAt: bound.lastHumanMessageAt,
      },
    })).toThrow(/no longer matches/);
    expect(store.getOwnedSession(original.sessionId)?.sharedServer).toEqual(bound.sharedServer);
    expect(store.getOwnedSession(original.sessionId)?.cliSessionId).toBe(bound.cliSessionId);

    const staleClosed = structuredClone(original);
    staleClosed.status = 'closed';
    staleClosed.title = 'Stale close';
    store.updateSession(staleClosed);
    store.init('agy-shared-app');
    const closed = store.getOwnedSession(original.sessionId);
    expect(closed?.status).toBe('closed');
    expect(closed?.sharedServer).toEqual(bound.sharedServer);
    expect(closed?.cliSessionId).toBe(bound.cliSessionId);
  });
});

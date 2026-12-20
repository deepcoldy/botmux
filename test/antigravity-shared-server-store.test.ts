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
    s.cliId = 'antigravity';
    store.updateSession(s);

    // Take a stale pre-/adopt snapshot before binding sharedServer
    const stalePreAdopt = structuredClone(s);

    // Bind sharedServer + conversationId (as /adopt does)
    s.cliSessionId = 'de944915-f46a-444e-a8e1-70afdd4fb7c4';
    s.sharedServer = {
      transport: 'agy-connect',
      serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json',
    };
    store.updateSession(s);

    // Stale async writer overwrites title with pre-/adopt snapshot
    stalePreAdopt.title = 'Late title update';
    store.updateSession(stalePreAdopt);

    // Reload from SQLite and verify sharedServer + cliSessionId survived intact
    store.init('agy-shared-app');
    const reloaded = store.getOwnedSession(s.sessionId);
    expect(reloaded?.sharedServer).toEqual({
      transport: 'agy-connect',
      serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json',
    });
    expect(reloaded?.cliSessionId).toBe('de944915-f46a-444e-a8e1-70afdd4fb7c4');
    expect(reloaded?.title).toBe('Late title update');
  });
});

/**
 * A process that never called init(appId) — the workflow worker, which skips
 * store init because its session id is synthetic — must be able to read
 * without throwing. authorizeManagedSend calls getSessionFresh with no
 * try/catch on the sandbox relay path.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';

let tempDir = '';

vi.mock('../src/config.js', () => ({
  config: { session: { get dataDir() { return tempDir; } } },
}));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));
vi.mock('../src/services/frozen-card-store.js', () => ({ deleteFrozenCards: vi.fn() }));
vi.mock('../src/core/cost-calculator.js', () => ({ getSessionTokenUsage: vi.fn(() => null) }));

import {
  createSession,
  getSession,
  getSessionFresh,
  init,
  listSessions,
  listSessionsStrict,
  peekLoadedSessions,
} from '../src/services/session-store.js';

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = '';
});

/** Every file under `dir` with its size, to show whether a read wrote anything. */
function listing(dir: string, prefix = ''): string[] {
  return readdirSync(dir).sort().flatMap(name => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? listing(full, `${prefix}${name}/`) : [`${prefix}${name}:${statSync(full).size}`];
  });
}

describe('session store before init(appId)', () => {
  it('rejects an empty appId and still reads as an empty store', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'session-store-uninit-'));
    expect(() => init('')).toThrow(/non-empty appId/);
    expect(() => getSessionFresh('wf-synthetic')).not.toThrow();
    expect(getSessionFresh('wf-synthetic')).toBeUndefined();
    expect(getSession('wf-synthetic')).toBeUndefined();
    expect(listSessions()).toEqual([]);
    expect(listSessionsStrict()).toEqual([]);
  });
});

describe('peekLoadedSessions', () => {
  const APP = 'cli_peek';

  it('is undefined for a store this process selected but never loaded, and creates nothing to find out', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'session-store-peek-'));
    seedPersistedSessionRows(tempDir, APP, {
      'session-on-disk': { sessionId: 'session-on-disk', larkAppId: APP, chatId: 'oc_c', rootMessageId: 'om_r',
        scope: 'thread', status: 'active' },
    });
    init(APP);
    const before = listing(tempDir);
    expect(peekLoadedSessions()).toBeUndefined();
    // No store bootstrap, no load transaction, no sidecar files.
    expect(listing(tempDir)).toEqual(before);
  });

  it('returns the rows exactly as this process holds them once loaded', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'session-store-peek-'));
    init(APP);
    listSessionsStrict();
    const created = createSession('oc_c', 'om_r', 'title', 'group', 'thread');
    expect(peekLoadedSessions()?.map(session => session.sessionId)).toEqual([created.sessionId]);
    expect(peekLoadedSessions()).toEqual(listSessionsStrict());
  });

  it('is undefined again once init() reselects a store', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'session-store-peek-'));
    init(APP);
    listSessionsStrict();
    init(APP);
    expect(peekLoadedSessions()).toBeUndefined();
  });
});

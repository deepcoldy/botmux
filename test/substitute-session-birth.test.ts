import './helpers/require-fenced-data-dir.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP_ID = 'cli_substitute_birth';
let dataDir = '';
let previousDataDir: string | undefined;
let store: typeof import('../src/services/session-store.js');

describe('substitute session birth persistence', () => {
  beforeAll(async () => {
    previousDataDir = process.env.SESSION_DATA_DIR;
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-substitute-birth-'));
    process.env.SESSION_DATA_DIR = dataDir;
    store = await import('../src/services/session-store.js');
  });

  beforeEach(() => { store.init(APP_ID); });
  afterEach(() => { store.init(APP_ID); });

  afterAll(() => {
    store.init(APP_ID);
    if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
    else process.env.SESSION_DATA_DIR = previousDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('commits the complete frozen policy in the initial row before any second write', () => {
    const created = store.createSession('oc_chat', 'om_root', 'substitute task', 'group', 'thread', {
      source: 'ordinary-feishu',
      substituteTrigger: {
        readOnly: { external: false, trust: 'internal' },
        personalSubstitute: true,
        sessionLane: 'read-only',
        replyAsOwner: true,
      },
    });

    // Re-init closes the owner handle and drops the process cache, exposing
    // exactly what a daemon restart can recover without the later updateSession.
    store.init(APP_ID);
    expect(store.getSessionFresh(created.sessionId)).toMatchObject({
      substituteReadOnly: { schemaVersion: 1, external: false, trust: 'internal' },
      personalSubstituteSessionLane: 'read-only',
      substituteTranscriptDelivery: true,
      substituteOwnerSession: true,
    });
  });

  it('persists an unrestricted owner lane without inventing a read-only marker', () => {
    const created = store.createSession('oc_chat', 'om_owner_root', 'owner task', 'group', 'thread', {
      source: 'ordinary-feishu',
      substituteTrigger: {
        personalSubstitute: true,
        sessionLane: 'unrestricted',
        replyAsOwner: true,
      },
    });
    store.init(APP_ID);
    const restored = store.getSessionFresh(created.sessionId);
    expect(restored).toMatchObject({
      personalSubstituteSessionLane: 'unrestricted',
      substituteTranscriptDelivery: true,
      substituteOwnerSession: true,
    });
    expect(restored).not.toHaveProperty('substituteReadOnly');
  });
});

import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP_ID = 'cli_substitute_birth';
let dataDir: string;

vi.mock('../src/config.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return {
    ...actual,
    config: { ...actual.config, session: { get dataDir() { return dataDir; } } },
  };
});

import { createSession, getSessionFresh, init } from '../src/services/session-store.js';

describe('substitute session birth persistence', () => {
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-substitute-birth-'));
    init(APP_ID);
  });

  afterEach(() => {
    init(APP_ID);
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('commits the complete frozen policy in the initial row before any second write', () => {
    const created = createSession('oc_chat', 'om_root', 'substitute task', 'group', 'thread', {
      source: 'ordinary-feishu',
      substituteTrigger: {
        readOnly: { external: false, trust: 'internal' },
        replyAsOwner: true,
      },
    });

    // Re-init closes the owner handle and drops the process cache, exposing
    // exactly what a daemon restart can recover without the later updateSession.
    init(APP_ID);
    expect(getSessionFresh(created.sessionId)).toMatchObject({
      substituteReadOnly: { schemaVersion: 1, external: false, trust: 'internal' },
      substituteTranscriptDelivery: true,
      substituteOwnerSession: true,
    });
  });
});

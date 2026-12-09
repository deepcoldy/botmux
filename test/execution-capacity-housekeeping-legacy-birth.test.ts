import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});

import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { seedExistingExecutionCapacity } from '../src/services/execution-capacity.js';

const APP = 'capacity_housekeeping_legacy_birth';

describe('capacity housekeeping batch × legacy creator-birth freeze', () => {
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'capacity-hk-legacy-'));
    registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'claude-code',
      executionConcurrency: { enabled: true, totalPerBot: 4, defaultPerInitiator: 4 } });
    store.init(APP);
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('freezes birth-less legacy live sessions inside the housekeeping transaction without a nested BEGIN', () => {
    // A pre-rollout session row has no creatorBirth: old SQLite library, feature
    // enabled only after upgrade. This is the exact rollout path that made every
    // 1s drain tick fail with "cannot start a transaction within a transaction".
    const legacy = store.createSession('oc_legacy', 'om_legacy', 'legacy busy session', 'group');
    expect(legacy.creatorBirth).toBeUndefined();

    // Production chain: drainExecutionCapacityQueue -> runExecutionCapacityHousekeeping
    // -> seedLiveExecutionCapacity -> seedExistingExecutionCapacity -> freeze.
    expect(() => store.runExecutionCapacityHousekeeping(APP, () => {
      seedExistingExecutionCapacity(APP, [{ sessionId: legacy.sessionId, generation: 7, backgroundTasks: 2 }], 'regression-boot');
    })).not.toThrow();

    const state = store.readExecutionCapacityState(APP)!;
    const record = state.records[legacy.sessionId];
    expect(record, 'ledger record seeded for the legacy live session').toBeTruthy();
    expect(record.phase).toBe('executing');
    expect(record.token).toMatch(/^[a-f0-9-]{36}$/);
    expect(record.creatorBirth?.provenance.source).toBe('legacy');
    expect(record.workerGeneration).toBe(7);
    expect(record.backgroundTasks).toBe(2);

    // The grandfather birth is durable on the session row, not only in the ledger.
    const persisted = store.getOwnedSession(legacy.sessionId);
    expect(persisted?.creatorBirth?.provenance.source).toBe('legacy');

    // A second tick reuses the committed birth and keeps the same grant: the
    // batch path must stay transaction-safe and must not re-mint the record.
    const firstToken = record.token;
    expect(() => store.runExecutionCapacityHousekeeping(APP, () => {
      seedExistingExecutionCapacity(APP, [{ sessionId: legacy.sessionId, generation: 7, backgroundTasks: 2 }], 'regression-boot');
    })).not.toThrow();
    const again = store.readExecutionCapacityState(APP)!.records[legacy.sessionId];
    expect(again.token).toBe(firstToken);
    expect(again.creatorBirth?.nonce).toBe(record.creatorBirth?.nonce);
  });
});

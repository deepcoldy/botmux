import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { admitExecutionCapacity, seedExistingExecutionCapacity } from '../src/services/execution-capacity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
const APP = 'creator_birth_receiver';
const p = resolveExecutionConcurrencyPolicy({ enabled: true, defaultPerInitiator: 1, totalPerBot: 4 });
function create(index: number, kind: 'person' | 'app-bot' | 'connector/service' | 'unattributed' = 'person') {
  return store.createSession(`oc_${index}`, `om_${index}`, 'birth fixture', 'group', undefined, {
    freezeCreator: true, creatorFacts: kind === 'unattributed' ? undefined : {
      receiverBot: APP, kind, stableId: 'same-principal', source: kind === 'connector/service' ? 'service' : 'im', evidenceId: `native-message-${index}`,
    },
  } as any);
}
function admit(row: ReturnType<typeof create>) {
  return admitExecutionCapacity({ botId: APP, sessionId: row.sessionId, policy: p, bootId: 'fixture',
    request: { id: row.sessionId, kind: 'input', payload: { content: 'work' }, turnId: row.sessionId, state: 'prepared', admittedAt: Date.now() } });
}
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'creator-birth-')); registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex', executionConcurrency: { enabled: true, defaultPerInitiator: 1, totalPerBot: 4 } }); store.init(APP); });
afterEach(() => { vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true }); });
describe('receiver-sealed creator birth through native SQLite creation', () => {
  it('freezes immutable receiver, principal class/id and auditable source at birth, not owner or subsequent caller', () => {
    const row = create(0); const birth = (row as any).creatorBirth;
    expect(birth).toMatchObject({ receiverBot: APP, kind: 'person', stableId: 'same-principal', provenance: { source: 'im', evidenceId: 'native-message-0' }, nonce: expect.any(String), signature: expect.any(String) });
    const old = structuredClone(row); row.ownerOpenId = 'ou_owner'; row.lastCallerOpenId = 'ou_later'; (row as any).creatorBirth = { kind: 'app-bot' }; store.updateSession(row); store.updateSession(old);
    store.init(APP); expect((store.getOwnedSession(row.sessionId) as any).creatorBirth).toEqual(birth);
  });
  it('keeps four disjoint creator buckets while all four share one Bot total', () => {
    const kinds = ['person', 'app-bot', 'connector/service', 'unattributed'] as const;
    const rows = kinds.map((kind, index) => create(index, kind));
    expect(rows.map(admit).map(x => x.kind)).toEqual(['dispatch', 'dispatch', 'dispatch', 'dispatch']);
    const records = Object.values(store.readExecutionCapacityState(APP)!.records);
    expect(new Set(records.map(x => x.initiator)).size).toBe(4);
    expect(admit(create(5, 'person')).kind).toBe('waiting');
  });
  it('bad signature, receiver mismatch, expiry and nonce replay fall back to alerted unattributed without breaking the old caller', () => {
    const first = create(0); const proof = (first as any).creatorBirth;
    expect(proof).toBeDefined();
    const declarations = [{ ...proof, signature: 'invalid' }, { ...proof, receiverBot: 'foreign-app' }, { ...proof, expiresAt: 1 }, proof];
    for (const [index, creatorBirth] of declarations.entries()) {
      const row = store.createSession(`oc_bad_${index}`, `om_bad_${index}`, 'bad birth', 'group', undefined, { freezeCreator: true, creatorBirth } as any);
      expect((row as any).creatorBirth).toMatchObject({ kind: 'unattributed', receiverBot: APP, alarm: expect.any(String) });
    }
  });
  it('legacy in-flight birth migration preserves exact token, FIFO/input and never queues an already running worker', () => {
    const row = store.createSession('oc_legacy', 'om_legacy', 'legacy', 'group'); row.creatorOpenId = 'ou_legacy_metadata'; store.updateSession(row);
    const grant = admit(row); if (grant.kind !== 'dispatch') throw new Error('fixture');
    seedExistingExecutionCapacity(APP, [{ sessionId: row.sessionId, generation: 9 }], 'rollout');
    const record = store.readExecutionCapacityState(APP)!.records[row.sessionId];
    expect(record.token).toBe(grant.token); expect(record.inFlight[0].payload.content).toBe('work');
    expect(record.creatorBirth).toMatchObject({ kind: 'unattributed', receiverBot: APP });
    expect(record.phase).not.toBe('waiting_for_capacity');
  });
});

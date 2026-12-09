import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
let dataDir: string;
vi.mock('../src/config.js', async original => { const actual = await original<typeof import('../src/config.js')>(); return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } }; });
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import * as birth from '../src/services/creator-birth.js';
import { admitExecutionCapacity, markExecutionCapacityDispatch } from '../src/services/execution-capacity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { startIpcServer, setIpcAuthSecret, setLarkAppId, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { signCliAuth, cliAuthBind } from '../src/dashboard/auth.js';
const APP = 'capacity_entrypoint_closure';
let server: IpcServerHandle;
const secret = 'owned-fixture-auth';
async function query() {
  const path = '/api/execution-capacity'; const auth = signCliAuth(secret, cliAuthBind('GET', path, server.port));
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, { headers: { 'X-Botmux-Cli-Ts': auth.ts, 'X-Botmux-Cli-Nonce': auth.nonce, 'X-Botmux-Cli-Auth': auth.sig } });
  expect(response.status).toBe(200); return await response.json() as { subjects: Array<{ creator: birth.CreatorBirth; occupiedMs: number; token?: string; heldReason: string }> };
}
beforeEach(async () => { dataDir = mkdtempSync(join(tmpdir(), 'capacity-entrypoint-')); registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex', executionConcurrency: { enabled: true, totalPerBot: 1 } }); store.init(APP); setLarkAppId(APP); setIpcAuthSecret(secret); server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true }); });
afterEach(async () => { await server.close(); vi.restoreAllMocks(); vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true }); });
describe('receiver-authoritative creator and duration assertions', () => {
  it('rejects service-to-person malclassification in the real resolver before receiver sealing and never publishes a person quota', async () => {
    const sealing = vi.spyOn(birth, 'sealCreatorBirth');
    const row = store.createSession('oc_service', 'om_service', 'service birth', 'group', undefined, { freezeCreator: true, creatorFacts: { receiverBot: APP, stableId: 'ou_service_claim', kind: 'person', source: 'service', evidenceId: 'verified-host-service' } });
    expect(sealing).toHaveBeenCalled(); expect(sealing.mock.calls[0][0]).toMatchObject({ kind: 'unattributed', provenance: { source: 'unattributed' } });
    expect(row.creatorBirth).toMatchObject({ kind: 'unattributed', receiverBot: APP });
    const admission = admitExecutionCapacity({ botId: APP, sessionId: row.sessionId, policy: resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1 }), bootId: 'fixture', request: { id: 'service-work', kind: 'input', payload: { content: 'private work' }, turnId: 'service-work', state: 'prepared', admittedAt: Date.now() } });
    expect(admission.kind).toBe('dispatch'); expect((await query()).subjects[0].creator.kind).toBe('unattributed');
    store.init(APP); expect(store.getOwnedSession(row.sessionId)?.creatorBirth).toEqual(row.creatorBirth);
  });
  it('occupied elapsed time follows actual clock advancement within 1ms through authenticated receiver query and survives reopen', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(1_790_000_000_000);
    const row = store.createSession('oc_clock', 'om_clock', 'clock fixture', 'group');
    const admission = admitExecutionCapacity({ botId: APP, sessionId: row.sessionId, policy: resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1 }), bootId: 'fixture', request: { id: 'clock-work', kind: 'input', payload: { content: 'private clock input' }, turnId: 'clock-work', state: 'prepared', admittedAt: Date.now() } });
    if (admission.kind !== 'dispatch') throw new Error('fixture not admitted'); markExecutionCapacityDispatch(APP, row.sessionId, admission.token, 'clock-work', 7);
    vi.setSystemTime(Date.now() + 12_345); const first = (await query()).subjects[0]; expect(Math.abs(first.occupiedMs - 12_345)).toBeLessThanOrEqual(1);
    store.init(APP); vi.setSystemTime(Date.now() + 6_789); const second = (await query()).subjects[0]; expect(second.token).toBe(admission.token); expect(Math.abs(second.occupiedMs - 19_134)).toBeLessThanOrEqual(1); expect(second.occupiedMs - first.occupiedMs).toBe(6_789);
  });
});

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
import { admitExecutionCapacity, markExecutionCapacityDispatch, observeExecutionCapacityScreen } from '../src/services/execution-capacity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { startIpcServer, setIpcAuthSecret, setLarkAppId, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { signCliAuth, cliAuthBind } from '../src/dashboard/auth.js';
const APP = 'capacity_observability';
let server: IpcServerHandle;
const secret = 'owned-fixture-host-secret';
async function query(authenticated = true) {
  const path = '/api/execution-capacity';
  const auth = signCliAuth(secret, cliAuthBind('GET', path, server.port));
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, { headers: authenticated ? {
    'X-Botmux-Cli-Ts': auth.ts, 'X-Botmux-Cli-Nonce': auth.nonce, 'X-Botmux-Cli-Auth': auth.sig,
  } : {} });
  return { status: response.status, body: await response.json() as any };
}
beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'capacity-observation-'));
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex' });
  store.init(APP); setLarkAppId(APP); setIpcAuthSecret(secret);
  server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
});
afterEach(async () => { await server.close(); vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true }); });
describe('generic capacity occupied snapshot on existing authenticated admin IPC', () => {
  it('queries occupied duration, creator class and exact held reason without exposing input', async () => {
    const row = store.createSession('oc_fixture', 'om_fixture', 'fixture', 'group'); row.larkAppId = APP; store.updateSession(row);
    const admission = admitExecutionCapacity({ botId: APP, sessionId: row.sessionId, policy: resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1 }),
      request: { id: 'exact-input', kind: 'input', payload: { content: 'do not publish me' }, turnId: 'exact-input', state: 'prepared', admittedAt: Date.now() }, bootId: 'fixture' });
    if (admission.kind !== 'dispatch') throw new Error('fixture');
    markExecutionCapacityDispatch(APP, row.sessionId, admission.token, 'exact-input', 7);
    observeExecutionCapacityScreen(APP, row.sessionId, 7, 'working', 2);
    const result = await query(); expect(result.status).toBe(200);
    expect(result.body.subjects).toHaveLength(1);
    expect(result.body.subjects[0]).toMatchObject({ subject: { kind: 'session', receiverBot: APP, subjectId: row.sessionId }, token: admission.token,
      creator: { kind: 'unattributed' }, heldReason: 'native_ack_unknown', occupiedMs: expect.any(Number) });
    expect(result.body.subjects[0].occupiedMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(result.body)).not.toContain('do not publish me');
  });
  it('retains existing host authentication rejection, irrespective of capacity saturation', async () => {
    expect((await query(false)).status).toBe(401);
  });
});

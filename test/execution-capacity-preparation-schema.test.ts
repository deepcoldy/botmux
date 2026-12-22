import './helpers/require-fenced-data-dir.js';
import { readIndependentCapacityLedger } from './helpers/execution-capacity-sql-reader.js';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../src/services/sqlite-compat.js';
import { admitExecutionCapacity } from '../src/services/execution-capacity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { startIpcServer, setIpcAuthSecret, setLarkAppId, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { generateWorkflowDaemonBootInstanceId, generateWorkflowDaemonIpcNonce, workflowDaemonIpcHeaders, verifyWorkflowDaemonIpcResponse } from '../src/workflows/v3/daemon-ipc-auth.js';
import { prepareExecutionCapacityRequest, readExecutionCapacityPreparation } from '../src/workflows/v3/execution-capacity-preparation.js';
import { makeManualCliRunEnvelope, artifactRef, publishRunEnvelopeOnce } from '../src/workflows/v3/run-envelope.js';
import { serializeFrozenBotSnapshots } from '../src/workflows/v3/bot-resolve.js';
import { createBotmuxExecutionCapacityPort } from '../src/workflows/v3/botmux-execution-capacity.js';
import type { AttemptLeaseProvider, ExecutionCapacityPreparation } from '../src/workflows/v3/runtime-host-contract.js';
const APP = 'capacity_preparation_schema'; const SOURCE = 'capacity_preparation_source'; const SECRET = 'owned-schema-fixture';
let baseDir: string; let boot: string; let server: IpcServerHandle | undefined; let db: DatabaseSyncLike;
const acquire = vi.fn(() => ({ auditKind: 'attemptLease' as const, hostToken: { schema: 'original-external-provider' } }));
const provider: AttemptLeaseProvider = { acquire, lookup: () => ({ status: 'absent' }), closeBeforeExecution() {},
  drainExternallyOwned: () => ({ status: 'closed', finalizeAfterProof() {} }), cleanupSettled() {} };
function prepare(runId: string): ExecutionCapacityPreparation {
  const runDir = join(baseDir, runId); mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'dag.json'), JSON.stringify({ runId, nodes: [{ id: 'work', type: 'goal', goal: 'original' }] }));
  writeFileSync(join(runDir, 'bots.snapshot.json'), JSON.stringify(serializeFrozenBotSnapshots(new Map([['', { larkAppId: APP, cliId: 'claude-code', workingDir: dataDir }]]))));
  publishRunEnvelopeOnce(runDir, makeManualCliRunEnvelope({ runId, createdAt: new Date().toISOString(), authorizedAt: new Date().toISOString(),
    chatBinding: { larkAppId: SOURCE, chatId: 'oc_source' }, artifacts: { dag: artifactRef(runDir, 'dag.json'), botSnapshots: artifactRef(runDir, 'bots.snapshot.json') } }));
  return prepareExecutionCapacityRequest({ receiverBot: APP, runId, attemptId: 'work#001/attempts/001',
    attemptDir: join(runDir, 'work#001/attempts/001'), input: 'native input', snapshot: { attachment: '/fixture/original.png' } });
}
const binding = (p: ExecutionCapacityPreparation) => ({ runId: p.subject.runId!, attemptId: p.subject.attemptId!, attemptDir: p.subject.attemptDir! });
const rawLedger = () => ({ value: JSON.stringify(readIndependentCapacityLedger(db)) });
function ordinary() {
  const row = store.createSession('oc_schema', 'om_schema', 'schema control', 'group');
  const request = { id: 'head', kind: 'input' as const, turnId: 'head', payload: { content: 'head' }, state: 'prepared' as const, admittedAt: Date.now() };
  const result = admitExecutionCapacity({ botId: APP, sessionId: row.sessionId, policy: resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 2, defaultPerInitiator: 2 }), bootId: 'schema-boot', request });
  expect(result.kind).toBe('dispatch'); return row;
}
async function signed(operation: string, body: unknown) {
  const path = `/__capacity-ipc/v1/${operation}`; const bodyRaw = JSON.stringify(body); const nonce = generateWorkflowDaemonIpcNonce();
  const target = { larkAppId: APP, bootInstanceId: boot, ipcPort: server!.port };
  const response = await fetch(`http://127.0.0.1:${server!.port}${path}`, { method: 'POST', body: bodyRaw,
    headers: { 'content-type': 'application/json', ...workflowDaemonIpcHeaders({ secret: SECRET, method: 'POST', pathWithQuery: path, bodyRaw, nonce, target }) } });
  const raw = await response.text();
  expect(verifyWorkflowDaemonIpcResponse({ secret: SECRET, requestNonce: nonce, method: 'POST', pathWithQuery: path, status: response.status,
    body: raw, target, signature: response.headers.get('x-botmux-workflow-ipc-response-signature') })).toBe(true);
  return { status: response.status, body: JSON.parse(raw) };
}
beforeEach(() => {
  dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'capacity-preparation-schema-'))); baseDir = join(dataDir, 'runs'); boot = generateWorkflowDaemonBootInstanceId();
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'claude-code', executionConcurrency: { enabled: true, totalPerBot: 2, defaultPerInitiator: 2 } });
  store.init(APP); ordinary();
  db = openDatabaseSyncOrThrow(join(dataDir, 'session-stores', APP, 'sessions.db'), { readOnly: true });
  acquire.mockClear();
});
afterEach(async () => { if (server) await server.close(); server = undefined; db.close(); rmSync(dataDir, { recursive: true, force: true }); });

describe('preparation schema and atomic ledger invariants', () => {
  for (const [field, value] of [['input', 42], ['input', null], ['input', {}], ['snapshot', null], ['snapshot', []],
    ['submittedAt', -1], ['submittedAt', null], ['submittedAt', 'now'], ['creatorBirthRef', { receiverBot: APP, birthId: 'x', nonce: 42 }]] as const) {
    it(`rejects a disk-consistent preparation with invalid ${field}:${JSON.stringify(value)}`, async () => {
      const prepared = prepare('schema-read'); const invalid = { ...prepared, [field]: value } as unknown as ExecutionCapacityPreparation;
      writeFileSync(join(prepared.subject.attemptDir!, 'execution-capacity-request.json'), JSON.stringify(invalid));
      const before = rawLedger().value;
      expect(() => readExecutionCapacityPreparation(binding(prepared))).toThrow();
      const port = createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider });
      await expect(port.reserve(invalid)).rejects.toThrow();
      expect(rawLedger().value).toBe(before); expect(() => store.readExecutionCapacityState(APP)).not.toThrow(); expect(acquire).not.toHaveBeenCalled();
    });
  }
  for (const totalPerBot of [1, 2]) {
    it(`rejects authenticated identity/path/disk/digest-consistent input:42 without poisoning the cap-${totalPerBot} Bot ledger`, async () => {
      registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'claude-code', executionConcurrency: { enabled: true, totalPerBot, defaultPerInitiator: 2 } });
      setLarkAppId(APP); setIpcAuthSecret(SECRET);
      server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, executionCapacity: { bootInstanceId: boot, baseDir, leaseProvider: provider } } as Parameters<typeof startIpcServer>[0]);
      const prepared = prepare('ipc-invalid'); const invalid = { ...prepared, input: 42 };
      writeFileSync(join(prepared.subject.attemptDir!, 'execution-capacity-request.json'), JSON.stringify(invalid));
      const before = rawLedger().value; const beforeRows = db.prepare('SELECT session_id,row FROM sessions ORDER BY session_id').all();
      const response = await signed('reserve', { sourceBot: SOURCE, prepared: invalid });
      // A signed 409 can follow a poisoned commit: inspect native SQLite, not only HTTP rejection.
      expect(rawLedger().value).toBe(before);
      expect(response.status).toBe(409);
      expect(db.prepare('SELECT session_id,row FROM sessions ORDER BY session_id').all()).toEqual(beforeRows);
      expect(() => store.readExecutionCapacityState(APP)).not.toThrow(); expect(acquire).not.toHaveBeenCalled();
      const valid = prepare('ipc-valid'); const accepted = await signed('reserve', { sourceBot: SOURCE, prepared: valid });
      if (totalPerBot === 1) {
        expect(accepted.status).toBe(202);
        expect(store.readExecutionCapacityState(APP)!.records[valid.subject.subjectId].phase).toBe('waiting_for_capacity');
        await signed('cancel', { sourceBot: SOURCE, prepared: valid });
      } else {
        // Reserve acknowledges pending before its async local authorization has completed.
        await vi.waitFor(async () => {
          const ready = await signed('reserve', { sourceBot: SOURCE, prepared: valid });
          expect(ready.status).toBe(200);
          expect(ready.body.grant.requestId).toBe(valid.requestId);
        });
      }
    });
  }
  it('rolls back a malformed transaction result before either ledger or Session projection commits', () => {
    const row = Object.values(store.readExecutionCapacityState(APP)!.records)[0]; const before = rawLedger().value;
    const beforeRows = db.prepare('SELECT session_id,row FROM sessions ORDER BY session_id').all();
    expect(() => store.runExecutionCapacityHousekeeping(APP, () => store.mutateExecutionCapacity(APP, (state, fresh) => {
      state.records[row.sessionId].inFlight[0].payload.content = 42 as unknown as string;
      fresh.get(row.sessionId)!.executionCapacity!.reason = 'must-not-commit';
    }))).toThrow('invalid executing-session capacity input receipt');
    expect(rawLedger().value).toBe(before); expect(db.prepare('SELECT session_id,row FROM sessions ORDER BY session_id').all()).toEqual(beforeRows);
    expect(() => store.readExecutionCapacityState(APP)).not.toThrow();
    store.mutateExecutionCapacity(APP, state => { state.records[row.sessionId].inFlight[0].payload.content = 'valid transaction'; });
    expect(store.readExecutionCapacityState(APP)!.records[row.sessionId].inFlight[0].payload.content).toBe('valid transaction');
  });
});

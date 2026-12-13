import './helpers/require-fenced-data-dir.js';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
let dataDir: string;
vi.mock('../src/config.js', async original => { const actual = await original<typeof import('../src/config.js')>(); return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } }; });
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { admitExecutionCapacity, releaseExecutionCapacityAfterTeardown } from '../src/services/execution-capacity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { recordReceiverNativeBirthEvent, recordReceiverServiceBirthEvent, receiverBirthEventFacts, issueReceiverRunBirthAuthorization, receiverRunBirthEvidence, type ReceiverBirthEvent, type RunBirthScope } from '../src/services/run-birth-authorization.js';
import { createReceiverRunBirthAuthorizer, receiverNativeRunBirthIssuer } from '../src/workflows/v3/receiver-run-birth.js';
import { resolveLoopbackPeerProcesses } from '../src/core/current-actor-attestation.js';
import { createExecutionCapacityIpcHandler, postExecutionCapacityBirth } from '../src/workflows/v3/execution-capacity-ipc.js';
import { generateWorkflowDaemonBootInstanceId, generateWorkflowDaemonIpcNonce, workflowDaemonIpcHeaders } from '../src/workflows/v3/daemon-ipc-auth.js';
import { createBotmuxExecutionCapacityPort } from '../src/workflows/v3/botmux-execution-capacity.js';
import { prepareExecutionCapacityRequest } from '../src/workflows/v3/execution-capacity-preparation.js';
import { authorizedRunBirthContext, freezeOwnedRunBirthReference } from '../src/workflows/v3/botmux-run-birth.js';
import { makeManualCliRunEnvelope, artifactRef, publishRunEnvelopeOnce, loadAuthorizedV3Run } from '../src/workflows/v3/run-envelope.js';
import { serializeFrozenBotSnapshots } from '../src/workflows/v3/bot-resolve.js';
import { validateDag } from '../src/workflows/v3/dag.js';
import { writeGrillState, type RunChatBinding } from '../src/workflows/v3/grill-state.js';
import { authorizeAdHocRun } from '../src/workflows/v3/host.js';
import { instantiatePublishedSavedWorkflow } from '../src/workflows/v3/library-service.js';
import { createSavedWorkflow } from '../src/workflows/v3/library-store.js';
import { computeSavedWorkflowGateDigest, type SavedWorkflowRevisionDraft } from '../src/workflows/v3/library-schema.js';
import { defaultV3SavedWorkflowExecutionServices, executeV3SavedWorkflowCommand, v3SavedWorkflowMessageContext } from '../src/im/lark/v3-saved-workflow-handler.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import type { ExecutionCreatorBirthReference, AttemptLeaseProvider } from '../src/workflows/v3/runtime-host-contract.js';
import type { DaemonSession } from '../src/core/types.js';

const APP = 'correlated_birth_receiver';
const SECRET = 'owned-correlated-birth-fixture-not-live';
const bot = () => ({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'claude-code' as const, workingDir: dataDir });
const provider: AttemptLeaseProvider = { acquire() { throw new Error('birth probes never acquire/spawn'); }, lookup: () => ({ status: 'absent' }), closeBeforeExecution() {}, drainExternallyOwned: () => ({ status: 'pending' }), cleanupSettled() {} };
let servers: Server[];
beforeEach(() => {
  dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'receiver-birth-authority-'))); servers = [];
  store.init(APP); registerBot({ ...bot(), executionConcurrency: { enabled: true, totalPerBot: 20, defaultPerInitiator: 20 } });
});
afterEach(async () => {
  for (const server of servers) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  vi.useRealTimers(); vi.restoreAllMocks(); rmSync(dataDir, { recursive: true, force: true });
});
function binding(): RunChatBinding { return { larkAppId: APP, chatId: `oc_${randomUUID()}`, rootMessageId: `om_root_${randomUUID()}`, ownerOpenId: 'ou_delegated_human_not_sender' }; }
function nativeEvent(bind: RunChatBinding, senderType: 'user' | 'bot' | null = 'user', sender = 'ou_genuine_human'): ReceiverBirthEvent {
  return recordReceiverNativeBirthEvent({ receiverBot: APP, chatId: bind.chatId, eventId: `om_native_${randomUUID()}`,
    caller: { requestLarkAppId: APP, requestUserOpenId: sender, ...(senderType ? { senderType } : {}) } });
}
function scope(runId: string): RunBirthScope { return { source: { kind: 'manual_cli' }, dag: validateDag({ runId, nodes: [{ id: 'work', type: 'goal', goal: 'actual authorized work' }] }) }; }
function authorization(event: ReceiverBirthEvent, runId: string, bind: RunChatBinding, overrides: Partial<Parameters<typeof issueReceiverRunBirthAuthorization>[0]> = {}) {
  return issueReceiverRunBirthAuthorization({ event, runId, binding: bind, action: 'native-authorize', scope: scope(runId),
    sessionId: bind.sessionId ?? null, turnId: event.eventId, ...overrides });
}
function consume(event: ReceiverBirthEvent, runId: string, bind: RunChatBinding) {
  const handle = authorization(event, runId, bind);
  return store.consumeOwnedRunBirthAuthorization(handle, receiverRunBirthEvidence(handle)!.context);
}
function sqlRows(table: string): any[] {
  const db = openDatabaseSyncOrThrow(join(dataDir, 'session-stores', APP, 'sessions.db'), { readOnly: true });
  try { return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table) ? db.prepare(`SELECT * FROM ${table}`).all() : []; }
  finally { db.close(); }
}
function heldCount(stableId: string, kind = 'person') {
  return Object.values(store.readExecutionCapacityState(APP)?.records ?? {}).filter(row => row.token && row.initiator === JSON.stringify([APP, kind, stableId])).length;
}
function publishManual(runId: string, ref: ExecutionCreatorBirthReference, bind: RunChatBinding) {
  const dir = join(dataDir, 'runs', runId); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'dag.json'), JSON.stringify(scope(runId).dag));
  writeFileSync(join(dir, 'bots.snapshot.json'), JSON.stringify(serializeFrozenBotSnapshots(new Map([['', { larkAppId: APP, cliId: 'claude-code', workingDir: dataDir }]]))));
  publishRunEnvelopeOnce(dir, makeManualCliRunEnvelope({ runId, createdAt: new Date().toISOString(), authorizedAt: new Date().toISOString(), chatBinding: bind,
    creatorBirthRef: ref, artifacts: { dag: artifactRef(dir, 'dag.json'), botSnapshots: artifactRef(dir, 'bots.snapshot.json') } }));
  return loadAuthorizedV3Run(dir);
}
function prepared(runId: string, ref: ExecutionCreatorBirthReference, snapshotBinding?: RunChatBinding) {
  return prepareExecutionCapacityRequest({ receiverBot: APP, runId, attemptId: 'work#001/attempts/001', attemptDir: join(dataDir, 'runs', runId, 'work#001/attempts/001'),
    creatorBirthRef: ref, input: 'actual authorized work', snapshot: { chatBinding: snapshotBinding, creatorBirthRef: ref } });
}
async function allocate(runId: string, ref: ExecutionCreatorBirthReference, bind: RunChatBinding) {
  publishManual(runId, ref, bind);
  const request = prepared(runId, ref, bind);
  const grant = await createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider }).reserve(request);
  return { grant, row: store.readExecutionCapacityState(APP)!.records[grant.subjectId], request };
}

describe('receiver-only birth nonce and immutable full-context allocation', () => {
  it('fresh native human without any history or Session gets their own person bucket and total occupancy', async () => {
    const bind = binding(); const event = nativeEvent(bind); const born = consume(event, 'fresh-native-person', bind);
    expect(store.listSessions()).toHaveLength(0);
    const { row } = await allocate('fresh-native-person', born.reference, bind);
    expect(row.creatorBirth).toEqual(born.birth); expect(heldCount('ou_genuine_human')).toBe(1);
    expect(heldCount('ou_delegated_human_not_sender')).toBe(0);
    expect(Object.values(store.readExecutionCapacityState(APP)!.records).filter(r => r.token)).toHaveLength(1);
  });
  it('genuine native human ordinary and authorized v3 work share the same real SQLite total across reopen', async () => {
    const bind = binding(); const event = nativeEvent(bind, 'user', 'ou_mixed_native_human');
    registerBot({ ...bot(), executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 20 } });
    const ordinary = store.createSession(bind.chatId, bind.rootMessageId!, 'genuine native ordinary', 'group', 'chat', {
      source: 'ordinary-feishu', creatorFacts: receiverBirthEventFacts(event) });
    ordinary.larkAppId = APP; store.updateSession(ordinary);
    const policy = resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1, defaultPerInitiator: 20 });
    const held = admitExecutionCapacity({ botId: APP, sessionId: ordinary.sessionId, policy, bootId: 'mixed-native',
      request: { id: 'ordinary-native-input', kind: 'input', payload: { content: 'ordinary actual human work' }, turnId: event.eventId, state: 'prepared', admittedAt: Date.now() } });
    if (held.kind !== 'dispatch') throw new Error('genuine ordinary admission fixture failed');
    expect(store.readExecutionCapacityState(APP)!.records[ordinary.sessionId].creatorBirth).toMatchObject({ kind: 'person', stableId: 'ou_mixed_native_human' });
    const runBinding = { ...bind, sessionId: ordinary.sessionId }; const born = consume(event, 'mixed-genuine-v3', runBinding);
    publishManual('mixed-genuine-v3', born.reference, runBinding);
    const request = prepared('mixed-genuine-v3', born.reference, runBinding);
    const pending = createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider }).reserve(request); void pending.catch(() => {});
    await vi.waitFor(() => expect(store.readExecutionCapacityState(APP)!.records[request.subject.subjectId].phase).toBe('waiting_for_capacity'));
    expect(store.readExecutionCapacityState(APP)!.records[request.subject.subjectId].creatorBirth).toEqual(born.birth);
    expect(heldCount('ou_mixed_native_human')).toBe(1); store.init(APP);
    expect(store.readExecutionCapacityState(APP)!.records[request.subject.subjectId].pending[0].payload.content).toBe('actual authorized work');
    releaseExecutionCapacityAfterTeardown(APP, ordinary.sessionId, undefined, held.token);
    const admitted = await pending;
    expect(store.readExecutionCapacityState(APP)!.records[admitted.subjectId].creatorBirth).toEqual(born.birth);
    expect(store.readExecutionCapacityState(APP)!.records[ordinary.sessionId].token).toBeUndefined();
    expect(heldCount('ou_mixed_native_human')).toBe(1); expect(store.listSessions()).toHaveLength(1);
  });
  it.each(['app-bot', 'connector/service'] as const)('authenticated %s is never upgraded by a delegated human owner', async kind => {
    const bind = binding();
    const event = kind === 'app-bot' ? nativeEvent(bind, 'bot', 'ou_real_app_bot')
      : recordReceiverServiceBirthEvent({ receiverBot: APP, chatId: bind.chatId, eventId: `service:${randomUUID()}`, serviceId: 'connector:verified-upstream' });
    const born = consume(event, `class-${kind === 'app-bot' ? 'bot' : 'service'}`, bind);
    const { row } = await allocate(`class-${kind === 'app-bot' ? 'bot' : 'service'}`, born.reference, bind);
    expect(row.creatorBirth!.kind).toBe(kind); expect(heldCount('ou_delegated_human_not_sender')).toBe(0);
    expect(row.initiator).toBe(JSON.stringify([APP, kind, kind === 'app-bot' ? 'ou_real_app_bot' : 'connector:verified-upstream']));
    expect(Object.values(store.readExecutionCapacityState(APP)!.records).filter(r => r.token)).toHaveLength(1);
  });
  it('absence of positive native user classification is alerted unknown, not botSender=false human inference', async () => {
    const bind = binding(); const born = consume(nativeEvent(bind, null), 'ambiguous-native', bind);
    const { row } = await allocate('ambiguous-native', born.reference, bind);
    expect(row.creatorBirth).toMatchObject({ kind: 'unattributed', alarm: 'run_authorization_creator_unattributed' });
    expect(heldCount('ou_genuine_human')).toBe(0); expect(heldCount('__unattributed__', 'unattributed')).toBe(1);
  });
  it('same full-context retry and store reopen keep one consumed authorization nonce and identical birth', async () => {
    const bind = binding(); const event = nativeEvent(bind); const handle = authorization(event, 'exact-native-retry', bind);
    const evidence = receiverRunBirthEvidence(handle)!;
    const first = store.consumeOwnedRunBirthAuthorization(handle, evidence.context);
    store.init(APP);
    expect(store.consumeOwnedRunBirthAuthorization(handle, evidence.context)).toEqual(first);
    expect(authorization(event, 'exact-native-retry', bind)).toBe(handle);
    expect(sqlRows('execution_birth_authorizations')).toHaveLength(1); expect(sqlRows('execution_creator_births')).toHaveLength(1);
  });
  it('one genuine event supports distinct actions with different receiver nonces rather than burning a history id', () => {
    const bind = binding(); const event = nativeEvent(bind);
    const one = authorization(event, 'distinct-a', bind); const two = authorization(event, 'distinct-b', bind);
    expect(one.authorizationNonce).not.toBe(two.authorizationNonce);
    store.consumeOwnedRunBirthAuthorization(one, receiverRunBirthEvidence(one)!.context);
    store.consumeOwnedRunBirthAuthorization(two, receiverRunBirthEvidence(two)!.context);
    expect(sqlRows('execution_birth_authorizations')).toHaveLength(2);
  });
  it.each(['receiverBot', 'runId', 'sessionId', 'turnId', 'birthEventId', 'action', 'scopeDigest', 'generation', 'dispatchAttempt', 'dispatchDigest', 'binding'] as const)('one-use nonce refuses changed %s before any birth/consumption', field => {
    const bind = binding(); const handle = authorization(nativeEvent(bind), `tuple-${field}`, bind);
    const context = receiverRunBirthEvidence(handle)!.context;
    const value = ['generation', 'dispatchAttempt'].includes(field) ? 999 : field === 'binding' ? { ...context.binding!, chatId: 'oc_victim' } : 'foreign';
    expect(() => store.consumeOwnedRunBirthAuthorization(handle, { ...context, [field]: value })).toThrow(/authorization\/context/);
    expect(sqlRows('execution_creator_births')).toHaveLength(0); expect(sqlRows('execution_birth_authorizations')).toHaveLength(0);
    store.consumeOwnedRunBirthAuthorization(handle, context); expect(sqlRows('execution_birth_authorizations')).toHaveLength(1);
  });
  it('a wire-shaped copy of a receiver nonce has no closure authority', () => {
    const bind = binding(); const handle = authorization(nativeEvent(bind), 'forged-handle', bind); const context = receiverRunBirthEvidence(handle)!.context;
    expect(() => store.consumeOwnedRunBirthAuthorization(JSON.parse(JSON.stringify(handle)), context)).toThrow(/unverified/);
    expect(sqlRows('execution_creator_births')).toHaveLength(0);
  });
  it('expired unconsumed nonce is refused; consumed expiry never releases the exact execution token', async () => {
    const bind = binding(); const event = nativeEvent(bind);
    const expired = authorization(event, 'expired-unused', bind, { now: Date.now() - 120_000 });
    expect(() => store.consumeOwnedRunBirthAuthorization(expired, receiverRunBirthEvidence(expired)!.context)).toThrow(/expired/);
    const born = consume(event, 'expired-consumed', bind); const { grant } = await allocate('expired-consumed', born.reference, bind);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
    expect(store.readOwnedAuthorizedRunCreatorBirth(born.reference, authorizedRunBirthContext(loadAuthorizedV3Run(join(dataDir, 'runs', 'expired-consumed'))))).toEqual(born.birth);
    expect(store.readExecutionCapacityState(APP)!.records[grant.subjectId].token).toBe(grant.token);
  });
  it.each(['chatId', 'sessionId', 'rootMessageId', 'larkAppId'] as const)('same-run valid person reference cannot charge a different actual envelope %s', async field => {
    const bind = binding(); const runId = `wrong-envelope-${field}`; const born = consume(nativeEvent(bind), runId, bind);
    const other = { ...bind, [field]: 'foreign' };
    const loaded = publishManual(runId, born.reference, other);
    expect(loaded.envelope.creatorBirthRef).toEqual(born.reference); // valid same-run ref, not a wrong-reference-only test
    await expect(createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider }).reserve(prepared(runId, born.reference, bind))).rejects.toThrow(/authorization_required/);
    expect(heldCount('ou_genuine_human')).toBe(0); expect(store.readOwnedExecutionCreatorBirth(born.reference)).toEqual(born.birth);
  });
  it('actual envelope wins over a caller-prepared victim snapshot and scope/action substitution fails allocation', async () => {
    const bind = binding(); const born = consume(nativeEvent(bind), 'actual-envelope-not-snapshot', bind);
    publishManual('actual-envelope-not-snapshot', born.reference, bind);
    const grant = await createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider }).reserve(prepared('actual-envelope-not-snapshot', born.reference, { ...bind, chatId: 'oc_victim', ownerOpenId: 'ou_victim' }));
    expect(store.readExecutionCapacityState(APP)!.records[grant.subjectId].creatorOpenId).toBe('ou_genuine_human'); expect(heldCount('ou_victim')).toBe(0);
    const badBind = binding(); const handle = authorization(nativeEvent(badBind), 'wrong-source-action', badBind, { action: 'saved-workflow-run', scope: { ...scope('wrong-source-action'), source: { kind: 'saved_definition', workflowId: 'other', revisionId: 'other' } } });
    const bad = store.consumeOwnedRunBirthAuthorization(handle, receiverRunBirthEvidence(handle)!.context);
    publishManual('wrong-source-action', bad.reference, badBind);
    await expect(createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider }).reserve(prepared('wrong-source-action', bad.reference, badBind))).rejects.toThrow(/authorization_required/);
    expect(heldCount('ou_genuine_human')).toBe(1);
  });
  it('a new generation cannot consume the original run again; prior birth and nonce stay immutable', () => {
    const bind = binding(); const event = nativeEvent(bind); const first = authorization(event, 'nonce-reuse-new-generation', bind, { generation: 7 });
    const born = store.consumeOwnedRunBirthAuthorization(first, receiverRunBirthEvidence(first)!.context);
    const second = authorization(event, 'nonce-reuse-new-generation', bind, { generation: 8 });
    expect(second.authorizationNonce).not.toBe(first.authorizationNonce);
    expect(() => store.consumeOwnedRunBirthAuthorization(second, receiverRunBirthEvidence(second)!.context)).toThrow(/original authorization nonce/);
    expect(store.readOwnedExecutionCreatorBirth(born.reference)).toEqual(born.birth); expect(sqlRows('execution_birth_authorizations')).toHaveLength(1);
  });
  it('receiver closure cancellation is rechecked at atomic redemption, not nonce syntax alone', () => {
    const bind = binding(); const event = nativeEvent(bind); let live = true;
    const handle = authorization(event, 'cancelled-before-consume', bind, { stable: () => live }); const context = receiverRunBirthEvidence(handle)!.context;
    live = false; expect(() => store.consumeOwnedRunBirthAuthorization(handle, context)).toThrow(/unverified/);
    expect(sqlRows('execution_creator_births')).toHaveLength(0); expect(sqlRows('execution_birth_authorizations')).toHaveLength(0);
  });
  it('low-level freeze validates full binding and actual turn before returning any prior ref', () => {
    const bind = binding(); const event = nativeEvent(bind); const handle = authorization(event, 'freeze-context', bind);
    const born = store.consumeOwnedRunBirthAuthorization(handle, receiverRunBirthEvidence(handle)!.context);
    expect(() => freezeOwnedRunBirthReference('freeze-context', { ...bind, chatId: 'oc_victim' }, event.eventId, handle)).toThrow(/authorization unavailable/);
    expect(() => freezeOwnedRunBirthReference('freeze-context', bind, 'om_wrong_turn', handle)).toThrow(/authorization unavailable/);
    expect(freezeOwnedRunBirthReference('freeze-context', bind, event.eventId, handle)).toEqual(born.reference);
  });
  it.each(['scope', 'action'] as const)('actual loaded envelope independently rejects changed authorization %s at real reserve', async changed => {
    const bind = binding(); const runId = `independent-${changed}`; const event = nativeEvent(bind);
    const handle = authorization(event, runId, bind, changed === 'action' ? { action: 'saved-workflow-run' }
      : { scope: { ...scope(runId), source: { kind: 'saved_definition', workflowId: 'foreign', revisionId: 'foreign' } } });
    const born = store.consumeOwnedRunBirthAuthorization(handle, receiverRunBirthEvidence(handle)!.context);
    publishManual(runId, born.reference, bind);
    await expect(createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider }).reserve(prepared(runId, born.reference, bind))).rejects.toThrow(/authorization_required/);
    expect(heldCount('ou_genuine_human')).toBe(0);
  });
  it('only authenticated scheduler per-creator exemption applies and it never bypasses Bot total', async () => {
    registerBot({ ...bot(), executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 0, exemptScheduledPerCreator: true } });
    const bind = binding(); const event = recordReceiverServiceBirthEvent({ receiverBot: APP, chatId: bind.chatId, eventId: `schedule:${randomUUID()}`, serviceId: 'botmux:scheduler' });
    const born = consume(event, 'cron-total-first', bind); const { grant } = await allocate('cron-total-first', born.reference, bind);
    expect(store.readExecutionCapacityState(APP)!.records[grant.subjectId].scheduled).toBe(true);
    const otherBind = binding(); const other = consume(recordReceiverServiceBirthEvent({ receiverBot: APP, chatId: otherBind.chatId, eventId: `service:${randomUUID()}`, serviceId: 'connector:not-cron' }), 'not-cron', otherBind);
    publishManual('not-cron', other.reference, otherBind);
    await expect(createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider }).reserve(prepared('not-cron', other.reference, otherBind))).rejects.toThrow(/execution_disabled_by_limit/);
    const second = consume(event, 'cron-total-second', bind); publishManual('cron-total-second', second.reference, bind);
    const controller = new AbortController(); const request = prepared('cron-total-second', second.reference, bind);
    const waiting = createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider }).reserve(request, controller.signal); void waiting.catch(() => {});
    await vi.waitFor(() => expect(store.readExecutionCapacityState(APP)!.records[request.subject.subjectId].phase).toBe('waiting_for_capacity'));
    controller.abort(); await expect(waiting).rejects.toThrow(/cancelled/);
    expect(store.readExecutionCapacityState(APP)!.records[grant.subjectId].token).toBe(grant.token);
    expect(Object.values(store.readExecutionCapacityState(APP)!.records).filter(row => row.token)).toHaveLength(1);
  });
  it('old uncorrelated person prior cannot legitimize a new action and existing poisoned live token is not rewritten or released', async () => {
    const bind = binding(); const runId = 'old-poisoned-person';
    const old = store.freezeOwnedExecutionCreatorBirth(APP, `v3_run:${runId}`, { receiverBot: APP, kind: 'person', stableId: 'ou_victim', source: 'listener_history', evidenceId: 'om_unrelated_old' });
    const loaded = publishManual(runId, old.reference, bind); const request = prepared(runId, old.reference, bind);
    const prior = admitExecutionCapacity({ botId: APP, sessionId: request.subject.subjectId, subject: request.subject, creatorBirth: old.birth,
      request: { id: request.requestId, kind: 'v3_attempt', payload: { content: request.input }, turnId: request.requestId, state: 'prepared', admittedAt: Date.now() },
      policy: resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 20, defaultPerInitiator: 20 }), bootId: 'old-fixture' });
    if (prior.kind !== 'dispatch') throw new Error('old ledger fixture not admitted');
    const before = JSON.stringify(sqlRows('execution_creator_births'));
    expect(store.readOwnedAuthorizedRunCreatorBirth(old.reference, authorizedRunBirthContext(loaded))).toBeUndefined();
    expect(store.readOwnedExecutionCreatorBirth(old.reference)).toBeUndefined();
    expect(() => store.freezeOwnedExecutionCreatorBirth(APP, old.reference.birthId)).toThrow(/authorization_required/);
    await expect(createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider }).reserve(request)).rejects.toThrow(/existing quota retained/);
    store.init(APP); expect(JSON.stringify(sqlRows('execution_creator_births'))).toBe(before);
    expect(store.readExecutionCapacityState(APP)!.records[request.subject.subjectId].token).toBe(prior.token); expect(heldCount('ou_victim')).toBe(1);
  });
});

function procStat(pid: number, parent: number, start: string) { return `${pid} (external fixture) ${['S', String(parent), '1', '1', '0', '-1', ...Array(13).fill('0'), start].join(' ')}\n`; }
function managed(runId: string, kind: 'person' | 'app-bot' | 'connector/service' = 'person', captureEvent = true) {
  const session = store.createSession('oc_managed', `om_root_${runId}`, 'managed native fixture', 'group', 'chat');
  session.larkAppId = APP; session.chatType = 'group'; store.updateSession(session);
  const turnId = `om_managed_${randomUUID()}`;
  const bind: RunChatBinding = { larkAppId: APP, chatId: session.chatId, chatType: 'group', rootMessageId: session.rootMessageId, sessionId: session.sessionId, ownerOpenId: 'ou_action_actor' };
  if (captureEvent) {
    if (kind === 'connector/service') recordReceiverServiceBirthEvent({ receiverBot: APP, chatId: bind.chatId, eventId: turnId, serviceId: 'connector:managed-source' });
    else recordReceiverNativeBirthEvent({ receiverBot: APP, chatId: bind.chatId, eventId: turnId, caller: { requestLarkAppId: APP, requestUserOpenId: kind === 'person' ? 'ou_action_actor' : 'ou_actual_bot', senderType: kind === 'person' ? 'user' : 'bot' } });
  }
  const ds = { session, larkAppId: APP, chatId: bind.chatId, chatType: 'group', scope: 'chat', initConfig: { apiOnly: false },
    worker: { pid: 90, killed: false, connected: true }, workerGeneration: 7,
    localProcessAttestation: { cliPid: 100, cliProcStart: '1000', workerGeneration: 7 },
    managedTurnOrigin: { turnId, callerOpenId: 'ou_action_actor', capability: 'ca'.repeat(32), dispatchAttempt: 1, preexistingProcessIdentities: ['100:1000'] } } as unknown as DaemonSession;
  const procRoot = join(dataDir, `proc-${runId}`); mkdirSync(join(procRoot, 'net'), { recursive: true });
  for (const [pid, parent, start] of [[90, 1, '900'], [100, 1, '1000'], [101, 100, '2000']] as const) {
    mkdirSync(join(procRoot, String(pid), 'fd'), { recursive: true }); writeFileSync(join(procRoot, String(pid), 'stat'), procStat(pid, parent, start));
  }
  symlinkSync('socket:[4242]', join(procRoot, '101', 'fd', '7'));
  const dir = join(dataDir, 'runs', runId); mkdirSync(dir, { recursive: true });
  const dag = validateDag({ runId, nodes: [{ id: 'work', type: 'goal', goal: 'actual authorized work' }] });
  const spec = { schemaVersion: 1, runId, title: 'actual native action', requirement: 'actual authorized work', nodes: [{ sketchId: 'work', goal: 'actual authorized work', input_needs: [], expected_outputs: ['out.md'], acceptance: 'output exists', risk_gate: false, unknowns: [] }] };
  writeFileSync(join(dir, 'dag.json'), JSON.stringify(dag)); writeFileSync(join(dir, 'spec.json'), JSON.stringify(spec));
  writeGrillState(dir, { schemaVersion: 1, runId, goal: 'actual authorized work', status: 'dag_ready', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), specPath: join(dir, 'spec.md'), specJsonPath: join(dir, 'spec.json'), dagPath: join(dir, 'dag.json'), chatBinding: bind });
  return { ds, bind, turnId, procRoot, dir };
}
async function managedServer(subject: ReturnType<typeof managed>, afterPeer?: () => void) {
  const boot = generateWorkflowDaemonBootInstanceId();
  const authorizeBirth = createReceiverRunBirthAuthorizer({ receiverBot: APP, baseDir: join(dataDir, 'runs'), findSession: id => id === subject.ds.session.sessionId ? subject.ds : undefined,
    procRoot: subject.procRoot, resolvePeer: async input => { const peer = await resolveLoopbackPeerProcesses(input); afterPeer?.(); return peer; } });
  const handler = createExecutionCapacityIpcHandler({ receiverBot: APP, bootInstanceId: boot, baseDir: join(dataDir, 'runs'), secret: () => SECRET, leaseProvider: provider, authorizeBirth });
  const server = createServer(async (req, res) => {
    // The declared external kernel-I/O fixture: actual socket ports map to one fake descendant PID.
    const hex = (n: number) => n.toString(16).toUpperCase().padStart(4, '0');
    writeFileSync(join(subject.procRoot, 'net', 'tcp'), `sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n0: 0100007F:${hex(req.socket.remotePort!)} 0100007F:${hex(req.socket.localPort!)} 01 00000000:00000000 00:00000000 00000000 1000 0 4242\n`);
    writeFileSync(join(subject.procRoot, 'net', 'tcp6'), '');
    await handler(req, res);
  });
  servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const daemon = { larkAppId: APP, ipcPort: (server.address() as { port: number }).port, bootInstanceId: boot, executionCapacityIpcProtocol: 'v1' as const, pid: process.pid };
  const mint = () => postExecutionCapacityBirth({ daemon, runId: subject.dir.split('/').at(-1)!, binding: subject.bind, turnId: subject.turnId, action: { kind: 'approve-dag' }, secret: SECRET });
  const wire = async (operation: string, body: object) => {
    const path = `/__capacity-ipc/v1/${operation}`; const bodyRaw = JSON.stringify(body); const nonce = generateWorkflowDaemonIpcNonce();
    const response = await fetch(`http://127.0.0.1:${daemon.ipcPort}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...workflowDaemonIpcHeaders({ secret: SECRET, method: 'POST', pathWithQuery: path, bodyRaw, target: daemon, nonce }) }, body: bodyRaw });
    return { status: response.status, body: await response.json() as any };
  };
  return { mint, wire, daemon };
}
describe('real managed socket attestation plus receiver-native sender and action guards', () => {
  it.each(['person', 'app-bot', 'connector/service'] as const)('actual managed %s birth allocates through the real receiver and canonical ad-hoc publisher', async kind => {
    const subject = managed(`managed-${kind === 'connector/service' ? 'service' : kind}`, kind); const ipc = await managedServer(subject);
    const ref = await ipc.mint(); const born = store.readOwnedExecutionCreatorBirth(ref)!;
    expect(born.kind).toBe(kind);
    authorizeAdHocRun(subject.dir, [bot()], new Date(), { creatorBirthRef: ref });
    const loaded = loadAuthorizedV3Run(subject.dir);
    expect(store.readOwnedAuthorizedRunCreatorBirth(ref, authorizedRunBirthContext(loaded))).toEqual(born);
    const request = prepareExecutionCapacityRequest({ receiverBot: APP, runId: loaded.envelope.runId, attemptId: 'work#001/attempts/001', attemptDir: join(subject.dir, 'work#001/attempts/001'), creatorBirthRef: ref, input: 'actual authorized work', snapshot: { creatorBirthRef: ref, chatBinding: subject.bind } });
    let result = await ipc.wire('reserve', { sourceBot: APP, prepared: request });
    await vi.waitFor(async () => { if (result.status === 202) result = await ipc.wire('reserve', { sourceBot: APP, prepared: request }); expect(result.status).toBe(200); });
    const row = store.readExecutionCapacityState(APP)!.records[request.subject.subjectId];
    expect(row.creatorBirth).toEqual(born); expect(heldCount('ou_unrelated_victim')).toBe(0);
    expect(row.initiator).toBe(JSON.stringify([APP, kind, kind === 'person' ? 'ou_action_actor' : kind === 'app-bot' ? 'ou_actual_bot' : 'connector:managed-source']));
    expect(await ipc.mint()).toEqual(ref); // exact action retry cannot consume twice
    expect(sqlRows('execution_birth_authorizations')).toHaveLength(1);
  });
  it('attested execution plus unrelated human history still cannot establish an actual birth event', async () => {
    const subject = managed('managed-history-only', 'person', false);
    subject.ds.session.replyTargets = { [subject.turnId]: { senderOpenId: 'ou_unrelated_victim', participants: [{ openId: 'ou_unrelated_victim', isBot: false }], updatedAt: new Date().toISOString() } } as any;
    store.updateSession(subject.ds.session); const ipc = await managedServer(subject); const ref = await ipc.mint();
    expect(store.readOwnedExecutionCreatorBirth(ref)).toMatchObject({ kind: 'unattributed', alarm: 'run_authorization_creator_unattributed' });
    expect(sqlRows('execution_birth_authorizations')).toHaveLength(0);
  });
  it.each(['turn', 'generation', 'app', 'chat', 'disconnected', 'cancelled'] as const)('after-await %s rotation cannot mint a person or release capacity', async change => {
    const subject = managed(`await-${change}`); const ipc = await managedServer(subject, () => {
      if (change === 'turn') subject.ds.managedTurnOrigin!.turnId = 'om_rotated';
      if (change === 'generation') subject.ds.workerGeneration = 8;
      if (change === 'app') subject.ds.larkAppId = 'foreign';
      if (change === 'chat') subject.ds.chatId = 'oc_foreign';
      if (change === 'disconnected') subject.ds.worker = { ...subject.ds.worker!, connected: false } as DaemonSession['worker'];
      if (change === 'cancelled') subject.ds.session.status = 'closed';
    });
    try { const ref = await ipc.mint(); expect(store.readOwnedExecutionCreatorBirth(ref)!.kind).toBe('unattributed'); }
    catch (error) { expect(String(error)).toMatch(/reference unavailable/); }
    expect(sqlRows('execution_birth_authorizations')).toHaveLength(0); expect(heldCount('ou_action_actor')).toBe(0);
  });
  it('existing receiver action and caller guards still reject mismatched run owner and unknown actions', async () => {
    const subject = managed('managed-op-guards'); const ipc = await managedServer(subject);
    const bad = await ipc.wire('birth', { sourceBot: APP, runId: 'managed-op-guards', binding: { ...subject.bind, ownerOpenId: 'ou_victim' }, turnId: subject.turnId, action: { kind: 'approve-dag' } });
    expect(bad.status).toBe(409);
    expect((await ipc.wire('birth', { sourceBot: APP, runId: 'managed-op-guards', binding: subject.bind, turnId: subject.turnId, action: { kind: 'unknown-action' } })).status).toBe(409);
    expect(sqlRows('execution_creator_births')).toHaveLength(0);
  });
});

function revision(): SavedWorkflowRevisionDraft {
  const dagTemplate = { schemaVersion: 2 as const, nodes: [{ id: 'work', type: 'goal' as const, goal: 'report for ${params.city}', bot: APP, depends: [], inputs: [], humanGate: null }] };
  return { inputs: { city: { type: 'string', required: true } }, contextRefs: ['chatId'], specStatus: 'current', dagTemplate,
    specTemplate: { schemaVersion: 1, title: 'native saved workflow', requirement: 'report', nodes: [{ sketchId: 'work', goal: 'report', input_needs: [], expected_outputs: ['report.md'], acceptance: 'report exists', risk_gate: false, unknowns: [] }] },
    safety: { gateDigest: computeSavedWorkflowGateDigest(dagTemplate), sideEffects: [] } };
}
describe('real native no-Session Saved Workflow and unproved Dashboard actor boundary', () => {
  it('native command → service → materializer preserves the fresh authenticated human with explicit null Session', async () => {
    const bind = binding(); const event = nativeEvent(bind); const created = await createSavedWorkflow(dataDir, { displayName: 'native-human', owner: { larkAppId: APP, openId: 'ou_genuine_human' }, scope: { kind: 'chat', chatId: bind.chatId }, revision: revision(), publish: true });
    let materialized: Awaited<ReturnType<typeof instantiatePublishedSavedWorkflow>> | undefined; let starts = 0;
    const context = v3SavedWorkflowMessageContext({ initiatorOpenId: 'ou_genuine_human', larkAppId: APP, chatId: bind.chatId, chatType: 'group', runRootMessageId: bind.rootMessageId!, messageId: event.eventId, botSender: false });
    const result = await executeV3SavedWorkflowCommand({ command: { kind: 'run', ref: created.metadata.workflowId, rawParams: { city: 'Paris' } }, dataDir, baseDir: join(dataDir, 'runs'), context, authorizeCreatorBirth: receiverNativeRunBirthIssuer(event) }, {
      ...defaultV3SavedWorkflowExecutionServices, instantiate: async input => { materialized = await instantiatePublishedSavedWorkflow(input); return materialized; }, loadBots: () => [bot()], persistStartIntent() { starts++; }, driveDetached() {}, cancelAndDrive() {},
    });
    expect(result.effect).toBe('run_started'); expect(starts).toBe(1); expect(materialized).toBeDefined();
    const loaded = loadAuthorizedV3Run(materialized!.runDir); const ref = loaded.envelope.creatorBirthRef!;
    const born = store.readOwnedAuthorizedRunCreatorBirth(ref, authorizedRunBirthContext(loaded));
    expect(born).toMatchObject({ kind: 'person', stableId: 'ou_genuine_human', provenance: { evidenceId: event.eventId } });
    const evidence = JSON.parse(sqlRows('execution_birth_authorizations')[0].evidence);
    expect(evidence.context.sessionId).toBeNull(); expect(evidence.context.turnId).toBe(event.eventId); expect(store.listSessions()).toHaveLength(0);
    const request = prepareExecutionCapacityRequest({ receiverBot: APP, runId: materialized!.runId, attemptId: 'work#001/attempts/001', attemptDir: join(materialized!.runDir, 'work#001/attempts/001'), creatorBirthRef: ref, input: 'actual saved work', snapshot: { chatBinding: loaded.envelope.chatBinding, creatorBirthRef: ref } });
    const grant = await createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider }).reserve(request);
    expect(store.readExecutionCapacityState(APP)!.records[grant.subjectId].creatorBirth).toEqual(born); expect(heldCount('ou_genuine_human')).toBe(1);
  });
  it('public actor/humanTurn/owner values without a native issuer remain alerted unknown and share Bot total', async () => {
    const bind = binding(); const created = await createSavedWorkflow(dataDir, { displayName: 'dashboard-unproved', owner: { larkAppId: APP, openId: 'ou_victim' }, scope: { kind: 'chat', chatId: bind.chatId }, revision: revision(), publish: true });
    const run = await instantiatePublishedSavedWorkflow({ dataDir, ref: created.metadata.workflowId, baseDir: join(dataDir, 'runs'), bots: [bot()], rawParams: { city: { kind: 'string', value: 'Paris' } }, context: { actor: { larkAppId: APP, openId: 'ou_victim' }, chatId: bind.chatId, rootMessageId: bind.rootMessageId, humanTurn: true } });
    const loaded = loadAuthorizedV3Run(run.runDir); const ref = loaded.envelope.creatorBirthRef!;
    const request = prepareExecutionCapacityRequest({ receiverBot: APP, runId: run.runId, attemptId: 'work#001/attempts/001', attemptDir: join(run.runDir, 'work#001/attempts/001'), creatorBirthRef: ref, input: 'unproved dashboard work', snapshot: { chatBinding: loaded.envelope.chatBinding, creatorBirthRef: ref } });
    const grant = await createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider }).reserve(request);
    expect(store.readExecutionCapacityState(APP)!.records[grant.subjectId].creatorBirth).toMatchObject({ kind: 'unattributed', alarm: 'run_authorization_creator_unattributed' });
    expect(heldCount('ou_victim')).toBe(0); expect(heldCount('__unattributed__', 'unattributed')).toBe(1);
  });
});

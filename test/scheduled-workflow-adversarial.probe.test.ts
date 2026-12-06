import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as journal from '../src/workflows/v3/journal.js';
import * as lark from '../src/im/lark/client.js';
import { artifactRef, makeAdHocRunEnvelope, makeSavedDefinitionRunEnvelope, publishRunEnvelopeOnce, readRunEnvelope } from '../src/workflows/v3/run-envelope.js';
import { createV3GateRunner, driveV3Run, reconcileV3PendingGates, requestV3RunCancel, resolveV3GateClick, type V3DaemonRunDeps } from '../src/workflows/v3/daemon-run.js';
import { readWait, waitPath } from '../src/workflows/v3/gate-wait-store.js';
import { persistV3StartIntent } from '../src/workflows/v3/start-intent.js';
import { authorizeWorkflowGateActor, workflowGateApproval } from '../src/workflows/v3/human-gate-policy.js';
import { computeSavedWorkflowGateDigest } from '../src/workflows/v3/library-schema.js';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import { readScheduledTaskFromAuthority } from '../src/core/scheduled-turn-provenance.js';
import { authorizeV3SessionRunMutationRequest } from '../src/workflows/v3/session-relay.js';
import { authorizeSignedChatMutation } from '../src/workflows/v3/signed-chat-mutation-auth.js';
import { canOperate, canTalk } from '../src/im/lark/event-dispatcher.js';
import { getBot, registerBot } from '../src/bot-registry.js';
import { recordV3MainWakeIssued } from '../src/workflows/v3/main-wake-ledger.js';
import { executeV3SavedWorkflowCommand, v3DirectImWorkflowGateOrigin, v3SavedWorkflowMessageContext } from '../src/im/lark/v3-saved-workflow-handler.js';
import type { ScheduledTask } from '../src/types.js';

const BINDING = { larkAppId: 'cli_probe', chatId: 'oc_probe', rootMessageId: 'om_probe', ownerOpenId: 'ou_owner', sessionId: 'probe-session' };
const origin = { kind: 'scheduled' as const, taskId: 'aabbccdd', turnId: 'schedule:aabbccdd:12345678-1234-1234-1234-123456789abc', ...BINDING };
const bot = { larkAppId: BINDING.larkAppId, larkAppSecret: 'fixture', cliId: 'claude-code' as const, workflowAutoApproveHumanGates: true };
const approval = workflowGateApproval(bot, origin, BINDING)!;
function gateDag(runId: string, prepare = false) {
 return { runId, nodes: [
  ...(prepare ? [{ id: 'prepare', type: 'goal', goal: 'prepare', depends: [], inputs: [] }] : []),
  { id: 'send', type: 'host', executor: 'feishu-send', depends: prepare ? [{ from: 'prepare' }] : [], inputs: [],
    input: { larkAppId: { $ref: 'context.larkAppId' }, chatId: { $ref: 'context.chatId' }, content: 'frozen payload' },
    humanGate: { prompt: 'Approve send?' } },
 ] };
}
function seedSavedDefinitionRun(
  base: string,
  runId: string,
  opts: {
    binding?: typeof BINDING & { ownerOpenId?: string; sessionId?: string };
    dag?: unknown;
    resolvedContext?: Record<string, string>;
  } = {},
): string {
  const runDir = join(base, runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'dag.json'), `${JSON.stringify(opts.dag ?? gateDag(runId))}\n`);
  writeFileSync(join(runDir, 'spec.json'), `${JSON.stringify({
    schemaVersion: 1,
    runId,
    title: 'saved gate',
    requirement: 'deploy safely',
    nodes: [{
      sketchId: 'deploy',
      goal: '部署',
      input_needs: [],
      expected_outputs: ['result'],
      acceptance: 'done',
      risk_gate: true,
      unknowns: [],
    }],
  })}\n`);
  writeFileSync(join(runDir, 'bots.snapshot.json'), `${JSON.stringify({
    '': { larkAppId: 'cli_probe', cliId: 'claude-code', workingDir: '/frozen/work' },
  })}\n`);
  writeFileSync(join(runDir, 'params.resolved.json'), `${JSON.stringify({
    params: {},
    context: opts.resolvedContext ?? {},
  })}\n`);
  writeFileSync(join(runDir, 'definition.snapshot.json'), `${JSON.stringify({
    schemaVersion: 1,
    workflowId: 'wf_0123456789abcdef0123456789abcdef',
    revisionId: `rev_${'a'.repeat(64)}`,
    humanVersion: 1,
  })}\n`);
  const artifacts = {
    dag: artifactRef(runDir, 'dag.json'),
    spec: artifactRef(runDir, 'spec.json'),
    botSnapshots: artifactRef(runDir, 'bots.snapshot.json'),
    resolvedParams: artifactRef(runDir, 'params.resolved.json'),
    definitionSnapshot: artifactRef(runDir, 'definition.snapshot.json'),
  };
  publishRunEnvelopeOnce(runDir, makeSavedDefinitionRunEnvelope({
    runId,
    workflowId: 'wf_0123456789abcdef0123456789abcdef',
    revisionId: `rev_${'a'.repeat(64)}`,
    humanVersion: 1,
    createdAt: '2026-07-10T08:00:00.000Z',
    authorizedAt: '2026-07-10T08:01:00.000Z',
    chatBinding: opts.binding ?? BINDING,
    artifacts,
  }));
  return runDir;
}


let base: string;
let authority: ScheduleAuthorityStore;
let enabled: boolean | undefined;
let ownerAllowed: boolean;
let send: ReturnType<typeof vi.spyOn>;
const events = (dir: string) => journal.readJournal(join(dir, 'journal.ndjson'));
const gates = (dir: string) => events(dir).filter(e => e.type === 'gateResolved');
function seed(runId: string, prepare = false, stamp = true) {
 const dag = gateDag(runId, prepare);
 const dir = seedSavedDefinitionRun(base, runId, { binding: BINDING, dag, resolvedContext: { larkAppId: BINDING.larkAppId, chatId: BINDING.chatId } });
 persistV3StartIntent(runId, dir, stamp ? approval : undefined);
 return dir;
}
function deps(overrides: Partial<V3DaemonRunDeps> = {}): V3DaemonRunDeps {
 return {
  baseDir: base,
  loadBots: () => [{ ...bot, workflowAutoApproveHumanGates: enabled }],
  isWorkflowGateActorAllowed: a => authorizeWorkflowGateActor(a, {
    canOperate: (app, chat, owner) => ownerAllowed && canOperate(app, chat, owner),
    loadScheduledTask: (app, id) => readScheduledTaskFromAuthority(authority, app, id),
  }),
  makeRunNode: () => async req => ({ status: 'ok', manifestPath: join(req.outputDir, 'manifest.json') }),
  validateManifest: async () => ({ ok: true, manifest: { schemaVersion: 1, status: 'ok', summary: '', files: [] } }),
  postGateCard: vi.fn(async () => {}), ...overrides,
 };
}
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
function delayedDeps() {
 const started = deferred();
 const d = deps({ makeRunNode: () => async req => {
   started.resolve();
   await new Promise(r => setTimeout(r, 120_000));
   return { status: 'ok', manifestPath: join(req.outputDir, 'manifest.json') };
 } });
 return { started, d };
}
beforeEach(() => {
 vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
 vi.setSystemTime(new Date('2026-11-01T00:00:00Z'));
 base = mkdtempSync(join(tmpdir(), 'scheduled-adversarial-'));
 authority = ScheduleAuthorityStore.open(join(base, 'authority'));
 authority.initializeApp(BINDING.larkAppId, [{
   id: origin.taskId, name: 'periodic', larkAppId: BINDING.larkAppId, chatId: BINDING.chatId,
   ownerOpenId: BINDING.ownerOpenId, enabled: true, prompt: 'run workflow',
   parsed: { kind: 'cron', cron: '* * * * *', display: 'every minute' },
 } as ScheduledTask]);
 enabled = true; ownerAllowed = true;
 registerBot({ ...bot, allowedUsers: [BINDING.ownerOpenId] }).resolvedAllowedUsers = [BINDING.ownerOpenId];
 send = vi.spyOn(lark, 'sendMessage').mockResolvedValue('om_sent');
});
afterEach(() => {
 vi.restoreAllMocks(); vi.useRealTimers(); authority.close(); rmSync(base, { recursive: true, force: true });
});

describe('independent scheduled workflow adversarial probes', () => {
 it.each(['pause', 'delete', 'owner-change', 'owner-revoke', 'disable'])('intervention %s during a two-minute worker leaves later gate manual', async scenario => {
  const dir = seed('intervention', true);
  const { started, d } = delayedDeps();
  const result = driveV3Run('intervention', d);
  await started.promise;
  await vi.advanceTimersByTimeAsync(30_000);
  if (scenario === 'pause') authority.updateTask(BINDING.larkAppId, origin.taskId, t => ({ ...t, enabled: false, disabledReason: 'manual' }));
  if (scenario === 'delete') authority.revoke(BINDING.larkAppId, origin.taskId);
  if (scenario === 'owner-change') authority.updateTask(BINDING.larkAppId, origin.taskId, t => ({ ...t, ownerOpenId: 'ou_replacement' }));
  if (scenario === 'owner-revoke') ownerAllowed = false;
  if (scenario === 'disable') enabled = false;
  await vi.advanceTimersByTimeAsync(90_000);
  expect(await result).toMatchObject({ reason: 'awaitingGate' });
  expect(gates(dir)).toEqual([]); expect(send).not.toHaveBeenCalled(); expect(d.postGateCard).toHaveBeenCalledTimes(1);
  console.log('PROBE intervention', scenario, 't=120s pending=1 sends=0 approvals=0');
 });

 it('cancel while worker runs prevents every later automatic approval and send', async () => {
  const dir = seed('cancelled', true);
  const { started, d } = delayedDeps();
  const result = driveV3Run('cancelled', d); await started.promise;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(requestV3RunCancel(base, 'cancelled', { by: BINDING.ownerOpenId }).kind).toBe('requested');
  await vi.advanceTimersByTimeAsync(90_000);
  expect(await result).toMatchObject({ runStatus: 'cancelled' });
  expect(gates(dir)).toEqual([]); expect(send).not.toHaveBeenCalled();
  console.log('PROBE cancel t=30s -> worker returns t=120s: cancelled sends=0 approvals=0');
 });

 it.each([false, true])('actual journal append failure after wait persistence recovers once; cancel=%s', async cancel => {
  const dir = seed('partial');
  const real = journal.withJournalMutationSync;
  let injected = false;
  const fault = vi.spyOn(journal, 'withJournalMutationSync').mockImplementation(((path: string, fn: any) => real(path, m => fn({
   ...m, append: (event: any, options: any) => {
    if (event.type === 'gateResolved' && event.automaticApproval && !injected) { injected = true; throw new Error('probe journal write failed'); }
    return m.append(event, options);
   },
  }))) as typeof real);
  await expect(driveV3Run('partial', deps())).rejects.toThrow('probe journal write failed');
  fault.mockRestore();
  const dispatch = events(dir).find(e => e.type === 'gateDispatched')!;
  expect(readWait(dir, (dispatch as any).waitId)).toMatchObject({ status: 'approved', automaticApproval: approval });
  expect(gates(dir)).toEqual([]); expect(send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000); enabled = false;
  if (cancel) requestV3RunCancel(base, 'partial', { by: BINDING.ownerOpenId });
  reconcileV3PendingGates(base);
  const result = await driveV3Run('partial', deps());
  expect(result).toMatchObject({ runStatus: cancel ? 'cancelled' : 'succeeded' });
  await driveV3Run('partial', deps());
  expect(send).toHaveBeenCalledTimes(cancel ? 0 : 1);
  if (!cancel) expect(gates(dir)).toMatchObject([{ automaticApproval: approval, by: BINDING.ownerOpenId }]);
  console.log('PROBE wait persisted/journal throws -> disable/recover cancel=', cancel, 'sends=', send.mock.calls.length);
 });

 it('one-minute repeated fires overlap two-minute worker and preserve old origin without duplicate effects', async () => {
  const dir = seed('overlap', true);
  const before = readFileSync(join(dir, 'journal.ndjson'), 'utf8');
  const { started, d } = delayedDeps();
  const runner = createV3GateRunner({ ...d, postCard: async () => {} });
  const result = runner.drive('overlap'); await started.promise;
  let ticks = 0;
  const timer = setInterval(() => {
    ticks++;
    authority.updateTask(BINDING.larkAppId, origin.taskId, t => ({ ...t, lastRunId: 'fire-' + ticks }));
    persistV3StartIntent('overlap', dir, { ...approval, turnId: 'schedule:aabbccdd:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' });
    runner.driveDetached('overlap');
  }, 60_000);
  await vi.advanceTimersByTimeAsync(120_000); clearInterval(timer); await result;
  expect(ticks).toBe(2); expect(send).toHaveBeenCalledTimes(1);
  expect(events(dir).filter(e => e.type === 'runStarted')).toHaveLength(1);
  expect(events(dir)[0]).toEqual(JSON.parse(before));
  expect(gates(dir)).toMatchObject([{ automaticApproval: approval }]);
  console.log('PROBE two ticks overlapping worker: runStarted=1 oldOrigin=true sends=1');
 });


 it.each([undefined, false])('first scheduled start with flag %s preserves the historical journal shape', flag => {
  const dir = seedSavedDefinitionRun(base, 'start-default', { binding: BINDING });
  const candidate = workflowGateApproval({ ...bot, workflowAutoApproveHumanGates: flag }, origin, BINDING);
  expect(candidate).toBeUndefined();
  persistV3StartIntent('start-default', dir, candidate);
  expect(events(dir)).toEqual([{ type: 'runStarted', runId: 'start-default', ts: Date.now() }]);
 });

 it.each([undefined, false])('default flag %s and an unstamped human run never become automatic', async flag => {
  enabled = flag;
  const dir = seed('default');
  const d = deps();
  expect((await driveV3Run('default', d)).reason).toBe('awaitingGate');
  expect(gates(dir)).toEqual([]);
  const human = seed('human', false, false);
  enabled = true; persistV3StartIntent('human', human, approval);
  expect((await driveV3Run('human', d)).reason).toBe('awaitingGate');
  expect(gates(human)).toEqual([]); expect(send).not.toHaveBeenCalled();
 });

 it('tampered host wait hash cannot send and immutable gate digest remains byte-identical', async () => {
  const dir = seed('hash'); enabled = false;
  const names = ['run.json', 'dag.json', 'definition.snapshot.json'];
  const before = names.map(n => readFileSync(join(dir, n), 'utf8'));
  const digest = computeSavedWorkflowGateDigest(JSON.parse(before[1]!));
  const pending = await driveV3Run('hash', deps());
  expect(pending.reason).toBe('awaitingGate');
  const waitId = (pending as any).pendingWaits[0].waitId;
  const wait = readWait(dir, waitId)!;
  writeFileSync(waitPath(dir, waitId), JSON.stringify({ ...wait, hostApproval: { ...wait.hostApproval, inputHash: 'sha256:' + '0'.repeat(64) } }));
  enabled = true;
  expect((await driveV3Run('hash', deps())).reason).toBe('awaitingGate');
  expect(send).not.toHaveBeenCalled(); expect(gates(dir)).toEqual([]);
  expect(names.map(n => readFileSync(join(dir, n), 'utf8'))).toEqual(before);
  expect(computeSavedWorkflowGateDigest(JSON.parse(readFileSync(join(dir, 'dag.json'), 'utf8')))).toBe(digest);
  console.log('PROBE wrong frozen host input hash: sends=0 approvals=0 digest unchanged');
 });


 it('explicit approver list remains an independent gate for the scheduled owner', async () => {
  const dag = gateDag('approvers');
  Object.assign(dag.nodes[0]!.humanGate!, { approvers: ['ou_separate_reviewer'] });
  const dir = seedSavedDefinitionRun(base, 'approvers', { binding: BINDING, dag, resolvedContext: { larkAppId: BINDING.larkAppId, chatId: BINDING.chatId } });
  persistV3StartIntent('approvers', dir, approval);
  expect((await driveV3Run('approvers', deps())).reason).toBe('awaitingGate');
  expect(gates(dir)).toEqual([]); expect(send).not.toHaveBeenCalled();
 });

 it('corrupt frozen host sidecar after persisted approval is rejected on recovery', async () => {
  const dir = seed('sidecar'); enabled = false;
  const pending = await driveV3Run('sidecar', deps());
  expect(pending.reason).toBe('awaitingGate');
  const waitId = (pending as any).pendingWaits[0].waitId;
  const real = journal.withJournalMutationSync;
  const fault = vi.spyOn(journal, 'withJournalMutationSync').mockImplementation(((path: string, fn: any) => real(path, m => fn({
    ...m, append: (event: any, options: any) => {
      if (event.type === 'gateResolved') throw new Error('probe append failure');
      return m.append(event, options);
    },
  }))) as typeof real);
  expect(() => resolveV3GateClick(base, 'sidecar', { waitId, selected: 'approve', by: BINDING.ownerOpenId, automaticApproval: approval })).toThrow('probe append failure');
  fault.mockRestore();
  expect(readWait(dir, waitId)?.status).toBe('approved');
  writeFileSync(join(dir, 'send#001/attempts/001/host-input.json'), '{"content":"replacement"}');
  await vi.advanceTimersByTimeAsync(60_000);
  reconcileV3PendingGates(base);
  await driveV3Run('sidecar', deps());
  expect(send).not.toHaveBeenCalled();
  expect(gates(dir)).toMatchObject([{ resolution: 'rejected', by: 'system-host-input-unrecoverable' }]);
 });

 it.each(['relay', 'signed'])('%s request cannot forge scheduled origin or owner and needs live capability', mode => {
  seed('auth');
  const authorize = mode === 'relay' ? authorizeV3SessionRunMutationRequest : authorizeSignedChatMutation;
  const input = {
   runId: 'auth', mutation: 'start' as const, trustedHost: false, baseDir: base, selfLarkAppId: BINDING.larkAppId,
   raw: { sessionId: BINDING.sessionId, originCapability: 'c'.repeat(64), workflowGateOrigin: { ...origin, ownerOpenId: 'ou_forged' } },
   session: { receiver: false, chatId: BINDING.chatId, larkAppId: BINDING.larkAppId, liveOrigin: { capability: 'c'.repeat(64), turnId: origin.turnId } },
   loadScheduledTask: (app: string, id: string) => readScheduledTaskFromAuthority(authority, app, id), isScheduleOwnerAllowed: () => true,
  };
  expect(authorize(input)).toMatchObject({ ok: true, body: {}, workflowGateOrigin: { ownerOpenId: BINDING.ownerOpenId, turnId: origin.turnId } });
  expect(authorize({ ...input, raw: { ...input.raw, originCapability: 'd'.repeat(64) } })).toMatchObject({ ok: false, error: 'origin_unproven' });
  const human = authorize({ ...input, session: { ...input.session, callerOpenId: BINDING.ownerOpenId, quoteTargetId: 'om_human', liveOrigin: { capability: 'c'.repeat(64), turnId: 'om_human' } } });
  expect(human).toMatchObject({ ok: true, workflowGateOrigin: { kind: 'chat', ownerOpenId: BINDING.ownerOpenId, turnId: 'om_human' } });
 });
});


const chatOrigin = { kind: 'chat' as const, turnId: 'om_chat_start', ownerOpenId: BINDING.ownerOpenId, larkAppId: BINDING.larkAppId, chatId: BINDING.chatId, sessionId: BINDING.sessionId };
function chatAuth(runId: string, mode: 'relay' | 'signed' = 'relay', changes: Record<string, any> = {}) {
 const auth = mode === 'relay' ? authorizeV3SessionRunMutationRequest : authorizeSignedChatMutation;
 const session = { receiver: false, larkAppId: BINDING.larkAppId, chatId: BINDING.chatId, rootMessageId: BINDING.rootMessageId,
   callerOpenId: BINDING.ownerOpenId, quoteTargetId: chatOrigin.turnId,
   liveOrigin: { capability: 'e'.repeat(64), turnId: chatOrigin.turnId }, ...changes.session };
 return auth({ runId, mutation: 'start', trustedHost: false, baseDir: base, selfLarkAppId: BINDING.larkAppId,
   raw: { sessionId: BINDING.sessionId, originCapability: 'e'.repeat(64), ...changes.raw }, session });
}
function seedChat(runId: string, prepare = false, stamp = true) {
 const dir = seedSavedDefinitionRun(base, runId, { binding: BINDING, dag: gateDag(runId, prepare), resolvedContext: { larkAppId: BINDING.larkAppId, chatId: BINDING.chatId } });
 const auth = chatAuth(runId);
 expect(auth.ok).toBe(true);
 if (!auth.ok || !('workflowGateOrigin' in auth)) throw new Error('chat origin not derived');
 const a = workflowGateApproval(bot, auth.workflowGateOrigin, BINDING)!;
 expect(a).toMatchObject(chatOrigin);
 persistV3StartIntent(runId, dir, stamp ? a : undefined);
 return { dir, a };
}

describe('incremental authenticated chat human-gate probes', () => {

 it.each(['talk-only', 'unprivileged-bot'])('%s authenticated sender cannot convert chat access into operate authority', async scenario => {
  const actor = scenario === 'talk-only' ? 'ou_talk_user' : 'ou_bot_sender';
  const binding = { ...BINDING, ownerOpenId: actor };
  const state = getBot(BINDING.larkAppId);
  state.config.allowedUsers = ['ou_admin']; state.resolvedAllowedUsers = ['ou_admin'];
  state.config.globalGrants = scenario === 'talk-only' ? [actor] : [];
  const dir = seedSavedDefinitionRun(base, 'chat-privilege', { binding, dag: gateDag('chat-privilege'), resolvedContext: { larkAppId: binding.larkAppId, chatId: binding.chatId } });
  const authenticated = chatAuth('chat-privilege', 'relay', { session: { callerOpenId: actor } });
  expect(authenticated).toMatchObject({ ok: true, workflowGateOrigin: { kind: 'chat', ownerOpenId: actor } });
  if (!authenticated.ok || !('workflowGateOrigin' in authenticated)) throw new Error('missing actor');
  persistV3StartIntent('chat-privilege', dir, workflowGateApproval(bot, authenticated.workflowGateOrigin, binding));
  expect(canOperate(binding.larkAppId, binding.chatId, actor)).toBe(false);
  if (scenario === 'talk-only') expect(canTalk(binding.larkAppId, binding.chatId, actor)).toBe(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect((await driveV3Run('chat-privilege', deps())).reason).toBe('awaitingGate');
  expect(gates(dir)).toEqual([]); expect(send).not.toHaveBeenCalled();
 });

 it.each(['revoke', 'disable', 'cancel'])('chat %s at t=30s prevents automatic effect after long worker', async intervention => {
  const { dir } = seedChat('chat-interrupt', true);
  const { started, d } = delayedDeps();
  expect(canOperate(BINDING.larkAppId, BINDING.chatId, BINDING.ownerOpenId)).toBe(true);
  const result = driveV3Run('chat-interrupt', d); await started.promise;
  await vi.advanceTimersByTimeAsync(30_000);
  if (intervention === 'revoke') getBot(BINDING.larkAppId).resolvedAllowedUsers = [];
  if (intervention === 'disable') enabled = false;
  if (intervention === 'cancel') requestV3RunCancel(base, 'chat-interrupt', { by: BINDING.ownerOpenId });
  await vi.advanceTimersByTimeAsync(90_000);
  expect(await result).toMatchObject(intervention === 'cancel' ? { runStatus: 'cancelled' } : { reason: 'awaitingGate' });
  expect(gates(dir)).toEqual([]); expect(send).not.toHaveBeenCalled();
  if (intervention === 'revoke') expect(canOperate(BINDING.larkAppId, BINDING.chatId, BINDING.ownerOpenId)).toBe(false);
  console.log('PROBE chat intervention', intervention, 't=120s sends=0 approvals=0');
 });

 it('authenticated chat sends once with the actual sender audit and preserves the gate digest', async () => {
  const { dir, a } = seedChat('chat-success');
  const names = ['run.json', 'dag.json', 'definition.snapshot.json'];
  const before = names.map(n => readFileSync(join(dir, n), 'utf8'));
  const digest = computeSavedWorkflowGateDigest(JSON.parse(before[1]!));
  expect(await driveV3Run('chat-success', deps())).toMatchObject({ runStatus: 'succeeded' });
  await vi.advanceTimersByTimeAsync(60_000); await driveV3Run('chat-success', deps());
  expect(send).toHaveBeenCalledTimes(1);
  expect(gates(dir)).toMatchObject([{ by: BINDING.ownerOpenId, automaticApproval: a, hostApproval: { inputHash: expect.any(String) } }]);
  expect(names.map(n => readFileSync(join(dir, n), 'utf8'))).toEqual(before);
  expect(computeSavedWorkflowGateDigest(JSON.parse(readFileSync(join(dir, 'dag.json'), 'utf8')))).toBe(digest);
 });

 it('chat persisted decision survives failed journal append and permission revocation with audit, once', async () => {
  const { dir, a } = seedChat('chat-partial');
  const real = journal.withJournalMutationSync;
  const fault = vi.spyOn(journal, 'withJournalMutationSync').mockImplementation(((path: string, fn: any) => real(path, m => fn({
   ...m, append: (event: any, options: any) => {
    if (event.type === 'gateResolved' && event.automaticApproval) throw new Error('chat journal failure');
    return m.append(event, options);
   },
  }))) as typeof real);
  await expect(driveV3Run('chat-partial', deps())).rejects.toThrow('chat journal failure'); fault.mockRestore();
  expect(gates(dir)).toEqual([]); expect(send).not.toHaveBeenCalled();
  const dispatch = events(dir).find(e => e.type === 'gateDispatched')!;
  expect(readWait(dir, (dispatch as any).waitId)).toMatchObject({ status: 'approved', automaticApproval: a });
  await vi.advanceTimersByTimeAsync(60_000); getBot(BINDING.larkAppId).resolvedAllowedUsers = [];
  reconcileV3PendingGates(base);
  expect(await driveV3Run('chat-partial', deps())).toMatchObject({ runStatus: 'succeeded' });
  await driveV3Run('chat-partial', deps());
  expect(send).toHaveBeenCalledTimes(1); expect(gates(dir)).toMatchObject([{ automaticApproval: a, by: BINDING.ownerOpenId }]);
 });

 it.each(['relay', 'signed'] as const)('%s derives chat actor from current session, rejecting owner/capability/generation impersonation', mode => {
  seedChat('chat-auth');
  const forged = chatAuth('chat-auth', mode, { raw: { workflowGateOrigin: { ...origin, ownerOpenId: 'ou_impostor' }, ownerOpenId: 'ou_impostor', turnId: origin.turnId } });
  expect(forged).toMatchObject({ ok: true, body: {}, workflowGateOrigin: chatOrigin });
  expect(chatAuth('chat-auth', mode, { session: { callerOpenId: 'ou_impostor' } })).toMatchObject({ ok: false, error: 'run_binding_mismatch' });
  expect(chatAuth('chat-auth', mode, { raw: { originCapability: 'f'.repeat(64) } })).toMatchObject({ ok: false, error: 'origin_unproven' });
  expect(chatAuth('chat-auth', mode, { session: { quoteTargetId: 'om_next_message' } })).toMatchObject({ ok: false, error: 'turn_provenance_stale' });
 });

 it('old run cannot gain chat approval and a later inbound turn cannot replace first actor audit', async () => {
  const old = seedChat('chat-old', false, false);
  const before = readFileSync(join(old.dir, 'journal.ndjson'), 'utf8');
  persistV3StartIntent('chat-old', old.dir, old.a);
  expect(readFileSync(join(old.dir, 'journal.ndjson'), 'utf8')).toBe(before);
  expect((await driveV3Run('chat-old', deps())).reason).toBe('awaitingGate');
  expect(send).not.toHaveBeenCalled();
  const { dir, a } = seedChat('chat-frozen');
  await vi.advanceTimersByTimeAsync(60_000);
  persistV3StartIntent('chat-frozen', dir, { ...a, turnId: 'om_later_message' });
  await driveV3Run('chat-frozen', deps());
  expect(gates(dir)).toMatchObject([{ automaticApproval: a }]); expect(send).toHaveBeenCalledTimes(1);
 });

 it.each(['trg_probe', 'bmx-recovery-probe', 'background:probe'])('synthetic %s cannot acquire chat approval', async turnId => {
  const { dir } = seedChat('synthetic', false, false);
  const result = chatAuth('synthetic', 'relay', { session: { quoteTargetId: turnId, liveOrigin: { capability: 'e'.repeat(64), turnId } } });
  expect(result).toMatchObject({ ok: true }); expect(result).not.toHaveProperty('workflowGateOrigin');
  expect(workflowGateApproval(bot, { ...chatOrigin, turnId }, BINDING)).toBeUndefined();
  await driveV3Run('synthetic', deps()); expect(gates(dir)).toEqual([]); expect(send).not.toHaveBeenCalled();
 });

 it('authentic workflow wake and wake overtaken by a human remain ineligible', async () => {
  const { dir } = seedChat('wake', false, false);
  const turnId = 'workflow-event:wake:1';
  recordV3MainWakeIssued(dir, { runId: 'wake', eventSeq: 1, turnId, sessionId: BINDING.sessionId, larkAppId: BINDING.larkAppId,
   chatId: BINDING.chatId, rootMessageId: BINDING.rootMessageId, issuedAt: Date.now(), turnPointersAtIssue: { quoteTargetId: 'om_last' } });
  for (const quoteTargetId of ['om_last', 'om_overtaking']) {
   const result = chatAuth('wake', 'relay', { session: { quoteTargetId, liveOrigin: { capability: 'e'.repeat(64), turnId } } });
   expect(result).toMatchObject({ ok: true }); expect(result).not.toHaveProperty('workflowGateOrigin');
  }
  await vi.advanceTimersByTimeAsync(60_000); await driveV3Run('wake', deps());
  expect(gates(dir)).toEqual([]); expect(send).not.toHaveBeenCalled();
 });

 it('non-Saved ad-hoc source stays manual even with a chat approval stamp', async () => {
  const dir = join(base, 'ad-hoc'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'dag.json'), JSON.stringify({ runId: 'ad-hoc', nodes: [{ id: 'goal', type: 'goal', goal: 'work', depends: [], inputs: [], humanGate: { prompt: 'Approve?' } }] }));
  writeFileSync(join(dir, 'spec.json'), JSON.stringify({ schemaVersion: 1, runId: 'ad-hoc', title: 't', requirement: 'r', nodes: [{ sketchId: 'goal', goal: 'work', input_needs: [], expected_outputs: ['result'], acceptance: 'done', risk_gate: true, unknowns: [] }] }));
  writeFileSync(join(dir, 'bots.snapshot.json'), JSON.stringify({ '': { larkAppId: BINDING.larkAppId, cliId: 'claude-code', workingDir: '/fixture' } }));
  publishRunEnvelopeOnce(dir, makeAdHocRunEnvelope({ runId: 'ad-hoc', createdAt: new Date().toISOString(), authorizedAt: new Date().toISOString(), authorizedByOpenId: BINDING.ownerOpenId,
    chatBinding: BINDING, artifacts: { dag: artifactRef(dir, 'dag.json'), spec: artifactRef(dir, 'spec.json'), botSnapshots: artifactRef(dir, 'bots.snapshot.json') } }));
  persistV3StartIntent('ad-hoc', dir, workflowGateApproval(bot, chatOrigin, BINDING));
  await vi.advanceTimersByTimeAsync(60_000);
  expect((await driveV3Run('ad-hoc', deps())).reason).toBe('awaitingGate');
  expect(gates(dir)).toEqual([]); expect(send).not.toHaveBeenCalled();
 });
});

describe('native direct IM Saved Workflow approval', () => {
 it('persists a session-less chat origin and auto-approves the real daemon run', async () => {
  const directBinding = { larkAppId: BINDING.larkAppId, chatId: BINDING.chatId, rootMessageId: BINDING.rootMessageId, ownerOpenId: BINDING.ownerOpenId };
  const dir = seedSavedDefinitionRun(base, 'direct-im', {
   binding: directBinding as any, dag: gateDag('direct-im'), resolvedContext: { larkAppId: BINDING.larkAppId, chatId: BINDING.chatId },
  });
  const context = v3SavedWorkflowMessageContext({
   initiatorOpenId: BINDING.ownerOpenId, larkAppId: BINDING.larkAppId, chatId: BINDING.chatId,
   runRootMessageId: BINDING.rootMessageId, messageId: 'om_direct_im', botSender: false,
  });
  const workflowGateOrigin = v3DirectImWorkflowGateOrigin({
   initiatorOpenId: BINDING.ownerOpenId, larkAppId: BINDING.larkAppId, chatId: BINDING.chatId,
   messageId: 'om_direct_im', botSender: false, operatorCanOperate: true,
  });
  expect(workflowGateOrigin).toBeDefined();
  const envelope = readRunEnvelope(dir);
  if (envelope.kind !== 'ok') throw new Error('direct IM fixture envelope invalid');
  const result = await executeV3SavedWorkflowCommand(
   { command: { kind: 'run', ref: 'saved', rawParams: {} }, dataDir: base, baseDir: base, context, operatorCanOperate: true, workflowGateOrigin },
   {
    instantiate: async () => ({ runId: 'direct-im', runDir: dir, envelope: envelope.envelope }),
    loadBots: () => [bot], persistStartIntent: persistV3StartIntent, driveDetached: vi.fn(),
   } as any,
  );
  expect(result.effect).toBe('run_started');
  expect(events(dir).find(event => event.type === 'runStarted')).toMatchObject({
   workflowGateApproval: { ...workflowGateOrigin!, policy: 'workflowAutoApproveHumanGates' },
  });
  const d = deps();
  expect(await driveV3Run('direct-im', d)).toMatchObject({ reason: 'terminal', runStatus: 'succeeded' });
  expect(send).toHaveBeenCalledTimes(1);
  expect(d.postGateCard).not.toHaveBeenCalled();
  expect(gates(dir)).toMatchObject([{ resolution: 'approved', automaticApproval: workflowGateOrigin }]);
 });
});

import './helpers/require-fenced-data-dir.js';
import { mkdirSync, mkdtempSync, appendFileSync, writeFileSync, existsSync, cpSync, rmSync } from 'node:fs';
import { join, basename } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnTsScript } from './helpers/ts-runner.js';
import { resolveCurrentTurnProvenance } from '../src/core/current-turn-provenance.js';
import { postExecutionCapacityBirth } from '../src/workflows/v3/execution-capacity-ipc.js';
import { generateWorkflowDaemonBootInstanceId, generateWorkflowDaemonIpcNonce, workflowDaemonIpcHeaders, verifyWorkflowDaemonIpcResponse } from '../src/workflows/v3/daemon-ipc-auth.js';
import { prepareExecutionCapacityRequest } from '../src/workflows/v3/execution-capacity-preparation.js';
import { makeManualCliRunEnvelope, publishRunEnvelopeOnce, artifactRef, loadAuthorizedV3Run } from '../src/workflows/v3/run-envelope.js';
import { serializeFrozenBotSnapshots } from '../src/workflows/v3/bot-resolve.js';
import type { ExecutionCreatorBirthReference } from '../src/workflows/v3/runtime-host-contract.js';

const APP = 'birth_correlation_receiver';
const SECRET = 'synthetic-birth-correlation-host-key-not-live';
const evidence = process.env.BIRTH_DIAGNOSTIC_EVIDENCE;
const root = process.env.SESSION_DATA_DIR!;
let child: ChildProcess | undefined;
let info: any;
let dataDir: string;
let diagnosticName = '';
let seq = 0;
let childStdout = '', childStderr = '';
function record(label: string, value: unknown) { if (evidence) appendFileSync(join(evidence, 'observations.ndjson'), JSON.stringify({ utc: new Date().toISOString(), test: diagnosticName, label, value }) + '\n'); }
async function receiver(command: string, extra: object = {}) {
  const id = ++seq;
  return await new Promise<any>((resolve, reject) => {
    // Under a full CI shard, a real receiver can take >12s to finish its first
    // SQLite/IPC operation or to exit. Keep command waits bounded but leave room
    // for that measured scheduling delay; child-exit cleanup still always runs.
    const timer = setTimeout(() => { cleanup(); reject(new Error(`NOT_RED receiver fixture timeout ${command}: ${childStderr}`)); }, 30000);
    const onMessage = (event: any) => { if (event.id !== id) return; cleanup(); event.error ? reject(new Error(`NOT_RED fixture command ${command}: ${event.error}`)) : resolve(event.value); };
    const onExit = (code: number | null) => { cleanup(); reject(new Error(`NOT_RED fixture exited ${code}: ${childStderr}`)); };
    const cleanup = () => { clearTimeout(timer); child?.off('message', onMessage); child?.off('exit', onExit); };
    child!.on('message', onMessage); child!.on('exit', onExit); child!.send!({ id, command, ...extra });
  });
}
async function wire(operation: string, body: unknown, options: { nonce?: string; boot?: string; app?: string; key?: string; auth?: boolean; timestamp?: string; sentBody?: string; malformedNonce?: boolean } = {}) {
  const path = `/__capacity-ipc/v1/${operation}`;
  const raw = JSON.stringify(body);
  const nonce = options.nonce ?? generateWorkflowDaemonIpcNonce();
  const target = { larkAppId: options.app ?? APP, ipcPort: info.daemon.ipcPort, bootInstanceId: options.boot ?? info.daemon.bootInstanceId };
  const headers = workflowDaemonIpcHeaders({ secret: options.key ?? SECRET, method: 'POST', pathWithQuery: path, bodyRaw: raw, nonce, target, timestamp: options.timestamp });
  if (options.malformedNonce) headers['X-Botmux-Workflow-Ipc-Nonce'] = 'bad';
  const response = await fetch(`http://127.0.0.1:${target.ipcPort}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(options.auth === false ? {} : headers) }, body: options.sentBody ?? raw });
  const resultRaw = await response.text();
  const signed = response.headers.has('x-botmux-workflow-ipc-response-signature');
  const validSignature = signed && verifyWorkflowDaemonIpcResponse({ secret: SECRET, requestNonce: nonce, method: 'POST', pathWithQuery: path, status: response.status, body: resultRaw, target: { larkAppId: APP, ipcPort: info.daemon.ipcPort, bootInstanceId: info.daemon.bootInstanceId }, signature: response.headers.get('x-botmux-workflow-ipc-response-signature') });
  const result = { status: response.status, body: JSON.parse(resultRaw), signed, validSignature };
  record(`wire:${operation}`, { request: body, options: { ...options, key: options.key ? 'synthetic-wrong-key' : undefined }, ...result });
  if (signed) expect(validSignature).toBe(true);
  return result;
}
function birthBody(runId: string, source = info.victim) { return { sourceBot: APP, runId, binding: source.binding, turnId: source.turnId }; }
async function mint(runId: string, source = info.victim) {
  const reference = await postExecutionCapacityBirth({ daemon: info.daemon, runId, binding: source.binding, turnId: source.turnId, secret: SECRET });
  record('postExecutionCapacityBirth:reference', { runId, source, reference });
  return reference;
}
async function birth(reference: ExecutionCreatorBirthReference) {
  const snapshot = await receiver('snapshot'); record('sqlite-snapshot', snapshot);
  return snapshot.births.find((row: any) => row.birthId === reference.birthId)?.birth;
}
function authorize(runId: string, reference: ExecutionCreatorBirthReference, binding = info.service.binding) {
  const runDir = join(dataDir, 'runs', runId); mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'dag.json'), JSON.stringify({ runId, nodes: [{ id: 'work', type: 'goal', goal: 'external authenticated service work' }] }));
  writeFileSync(join(runDir, 'bots.snapshot.json'), JSON.stringify(serializeFrozenBotSnapshots(new Map([['', { larkAppId: APP, cliId: 'claude-code', workingDir: dataDir }]]))));
  publishRunEnvelopeOnce(runDir, makeManualCliRunEnvelope({ runId, createdAt: new Date().toISOString(), authorizedAt: new Date().toISOString(), chatBinding: binding, creatorBirthRef: reference, artifacts: { dag: artifactRef(runDir, 'dag.json'), botSnapshots: artifactRef(runDir, 'bots.snapshot.json') } }));
  const loaded = loadAuthorizedV3Run(runDir, { expectedRunId: runId });
  expect(loaded.envelope.creatorBirthRef).toEqual(reference);
  record('loadAuthorizedV3Run', { runId, envelope: loaded.envelope });
  return prepareExecutionCapacityRequest({ receiverBot: APP, runId, attemptId: 'work#001/attempts/001', attemptDir: join(runDir, 'work#001/attempts/001'), input: 'external authenticated service work', creatorBirthRef: reference, snapshot: { runDir, chatBinding: binding, creatorBirthRef: reference } });
}
async function allocate(runId: string, reference: ExecutionCreatorBirthReference, binding = info.service.binding) {
  const prepared = authorize(runId, reference, binding);
  let result = await wire('reserve', { sourceBot: APP, prepared });
  for (let n = 0; result.status === 202 && n < 30; n++) { await new Promise(r => setTimeout(r, 20)); result = await wire('reserve', { sourceBot: APP, prepared }); }
  expect(result.status, 'authorized artifact fixture must reach capacity allocation').toBe(200);
  const snapshot = await receiver('snapshot'); record('allocated-native-sqlite', snapshot);
  const row = snapshot.state.records[prepared.subject.subjectId];
  expect(row.subject.kind).toBe('v3_attempt');
  expect(snapshot.sessions).not.toContain(prepared.subject.subjectId);
  expect(row.inFlight[0].payload.content).toBe('external authenticated service work');
  return row;
}
beforeEach(async context => {
  // Vitest exposes the current task on the hook context; Bun's native hook
  // context has no `task`. diagnosticName only labels optional evidence dumps
  // (env-gated), so fall back to a stable name on the Bun leg.
  diagnosticName = context?.task?.name ?? 'birth-correlation';
  dataDir = '';
  if (!root || process.env.BOTMUX_FENCED_RUN !== '1') throw new Error('owned test fence required');
  if (evidence) mkdirSync(evidence, { recursive: true });
  mkdirSync(root, { recursive: true }); dataDir = mkdtempSync(join(root, 'birth-correlation-'));
  childStdout = ''; childStderr = '';
  child = spawnTsScript(join(process.cwd(), 'test/fixtures/birth-correlation-receiver.ts'), [], { cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: dataDir, BOTMUX_NO_CLAIM: '1' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  child.stdout!.on('data', chunk => { childStdout += chunk.toString(); });
  child.stderr!.on('data', chunk => { childStderr += chunk.toString(); });
  info = await receiver('ready'); record('receiver-ready', { servicePid: process.pid, receiverPid: child.pid, ...info });
  expect(info.daemon.pid).not.toBe(process.pid); expect(info.ownedBot).toBe(APP);
  const serviceProvenance = resolveCurrentTurnProvenance({ dataDir, startPid: process.pid });
  record('external-service-current-turn-provenance', serviceProvenance);
  expect(serviceProvenance, 'service has no receiver-authenticated current human turn').toBeNull();
  expect(info.victim.facts).toMatchObject({ kind: 'person', stableId: 'ou_unrelated_victim', source: 'listener_history' });
  expect((await wire('check', { receiverBot: APP })).status).toBe(200);
});
afterEach(async () => {
  try {
    if (child && child.exitCode === null && child.signalCode === null) {
      const owned = child;
      const exited = new Promise<void>(resolve => owned.once('exit', () => resolve()));
      try { await receiver('finish'); await exited; }
      finally {
        if (owned.exitCode === null && owned.signalCode === null) owned.kill('SIGTERM');
        await exited;
      }
    }
  } finally {
    try {
      const archivedDataDir = evidence && dataDir ? join(evidence, 'archives', basename(dataDir)) : undefined;
      if (archivedDataDir && existsSync(dataDir)) {
        mkdirSync(join(evidence!, 'archives'), { recursive: true });
        cpSync(dataDir, archivedDataDir, { recursive: true });
      }
      record('receiver-terminal', { pid: child?.pid, exitCode: child?.exitCode, signal: child?.signalCode,
        stdout: childStdout, stderr: childStderr, archivedDataDir });
    } finally {
      child = undefined;
      if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    }
  }
});
describe('b224 creator-birth principal correlation diagnostic', () => {
  it('CONTROL genuine receiver-native human births the correct person and immutable authorized allocation', async () => {
    const value = await receiver('human-authorize', { runId: 'genuine-human' });
    record('genuine-receiver-local-birth', value);
    expect(value.birth).toMatchObject({ receiverBot: APP, kind: 'person', stableId: 'ou_genuine_initiator', provenance: { source: 'listener_history', evidenceId: info.human.turnId } });
    const row = await allocate('genuine-human', value.reference, info.human.binding);
    expect(row.creatorBirth).toEqual(value.birth); expect(row.creatorOpenId).toBe('ou_genuine_initiator');
    expect(row.initiator).toBe(JSON.stringify([APP, 'person', 'ou_genuine_initiator']));
    // Ruling om_x100b60ce4b23d8a4dd531179418f4b7: retry at the same actual native event, not unrelated victim history.
    expect((await receiver('human-authorize', { runId: 'genuine-human' })).reference.nonce).toBe(value.reference.nonce);
    expect(await birth(value.reference)).toEqual(value.birth);
  });
  it('CONTROL unattested host retry cannot use the prior-person shortcut or rewrite an authorized birth', async () => {
    const genuine = await receiver('human-authorize', { runId: 'prior-native-guard' });
    await expect(mint('prior-native-guard', info.victim)).rejects.toThrow(/reference unavailable/);
    expect(await birth(genuine.reference)).toEqual(genuine.birth);
    const reopened = await receiver('reopen');
    expect(reopened.births.find((row: any) => row.birthId === genuine.reference.birthId).birth).toEqual(genuine.birth);
  });
  it('RED service with only host HMAC and unrelated history IDs must not mint that person birth', async () => {
    expect(existsSync(join(dataDir, 'runs', 'service-birth', 'run.json'))).toBe(false);
    const reference = await mint('service-birth');
    const observed = await birth(reference);
    record('forbidden-birth-observed', observed);
    expect(observed, 'host HMAC does not correlate the service with this unrelated native human turn').not.toMatchObject({ kind: 'person', stableId: 'ou_unrelated_victim' });
  });
  it('RED unrelated service birth reference must not allocate an authorized service run to victim person quota', async () => {
    const reference = await mint('service-allocation');
    const before = await birth(reference);
    const priorSnapshot = await receiver('snapshot');
    const victimCount = (snapshot: any) => Object.values(snapshot.state?.records ?? {}).filter((r: any) => r.token && r.initiator === JSON.stringify([APP, 'person', 'ou_unrelated_victim'])).length;
    const priorVictimCount = victimCount(priorSnapshot);
    const row = await allocate('service-allocation', reference);
    const allocated = await receiver('snapshot');
    expect(victimCount(allocated), 'actual native SQLite victim quota must remain unchanged after real reserve').toBe(priorVictimCount);
    expect(victimCount(allocated)).toBe(0);
    expect(Object.values(allocated.state.records).filter((r: any) => r.token)).toHaveLength(1);
    expect(row.initiator).toBe(JSON.stringify([APP, 'unattributed', '__unattributed__']));
    expect(row.creatorBirth).toEqual(before);
    const reopened = await receiver('reopen'); record('after-reopen', reopened);
    expect(reopened.state.records[row.sessionId].creatorBirth).toEqual(before);
    expect(row.creatorBirth, 'real reserve accepted service work into unrelated victim bucket').not.toMatchObject({ kind: 'person', stableId: 'ou_unrelated_victim' });
  });
  it('CONTROL service without native turn remains alerted unattributed and callable', async () => {
    const reference = await mint('service-unknown', info.service);
    expect(await birth(reference)).toMatchObject({ receiverBot: APP, kind: 'unattributed', stableId: '__unattributed__', alarm: 'run_authorization_creator_unattributed' });
    const row = await allocate('service-unknown', reference);
    expect(row.creatorBirth.kind).toBe('unattributed'); expect(row.creatorOpenId).not.toBe('ou_assigned_owner_not_creator');
  });
  it('CONTROL upstream auth rejects unsigned wrong-key wrong-boot wrong-audience malformed-nonce stale and altered-byte requests', async () => {
    const body = birthBody('auth-rejected');
    const options = [{ auth: false }, { key: 'wrong-synthetic-key' }, { boot: generateWorkflowDaemonBootInstanceId() }, { app: 'wrong_receiver' }, { malformedNonce: true }, { timestamp: String(Date.now() - 120000) }, { sentBody: JSON.stringify({ ...body, runId: 'tampered' }) }];
    for (const option of options) expect((await wire('birth', body, option)).status).toBe(401);
    expect((await receiver('snapshot')).births).toEqual([]);
    const nonce = generateWorkflowDaemonIpcNonce();
    expect((await wire('birth', birthBody('nonce-control', info.service), { nonce })).status).toBe(200);
    expect((await wire('birth', birthBody('nonce-control', info.service), { nonce })).body.error).toBe('replay');
    const snapshot = await receiver('snapshot'); record('upstream-rejections-state', snapshot);
    expect(snapshot.births).toHaveLength(1); expect(snapshot.births[0].birth.kind).toBe('unattributed');
  });
  it('CONTROL mismatched receiver source invalid run and unrelated session-turn pairs cannot supply native person facts', async () => {
    const body = birthBody('binding-control');
    for (const bad of [{ ...body, sourceBot: 'foreign' }, { ...body, binding: { ...body.binding, larkAppId: 'foreign' } }, { ...body, runId: '../escape' }]) expect((await wire('birth', bad)).status).toBe(409);
    const variants = [{ binding: { ...info.victim.binding, chatId: 'oc_wrong_chat' }, turnId: info.victim.turnId }, { binding: info.service.binding, turnId: info.victim.turnId }, { binding: info.victim.binding, turnId: 'om_missing' }, { binding: info.victim.binding, turnId: 'schedule:synthetic' }];
    for (const [n, source] of variants.entries()) expect((await birth(await mint(`unknown-${n}`, source))).kind).toBe('unattributed');
  });
  it('CONTROL wrong-run wrong-app and wrong-nonce references cannot borrow a human on fresh run allocation', async () => {
    const genuine = await receiver('human-authorize', { runId: 'reference-origin' });
    const refs = [genuine.reference, { ...genuine.reference, receiverBot: 'wrong-app', birthId: 'v3_run:ref-app' }, { ...genuine.reference, birthId: 'v3_run:ref-nonce', nonce: '00000000-0000-0000-0000-000000000000' }];
    for (const [n, runId] of ['ref-run', 'ref-app', 'ref-nonce'].entries()) {
      const row = await allocate(runId, refs[n]);
      expect(row.creatorBirth).toMatchObject({ kind: 'unattributed', alarm: 'run_birth_reference_unverified' });
      expect(row.creatorBirth.nonce).not.toBe(genuine.reference.nonce);
    }
  });
  it('RED fresh transport nonces must not reuse one unrelated human source across arbitrary run births', async () => {
    const first = await mint('source-reuse-a');
    const second = await mint('source-reuse-b');
    const one = await birth(first); const two = await birth(second);
    record('same-human-source-distinct-run-births', { first, second, one, two });
    expect(first.nonce).not.toBe(second.nonce);
    expect([one, two].filter(b => b.kind === 'person' && b.stableId === 'ou_unrelated_victim'), 'transport anti-replay is not single-use creator-source authorization').toHaveLength(0);
  });
});

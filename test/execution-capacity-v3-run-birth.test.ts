import './helpers/require-fenced-data-dir.js';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
let dataDir: string;
vi.mock('../src/config.js', async original => { const actual = await original<typeof import('../src/config.js')>(); return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } }; });
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { prepareExecutionCapacityRequest } from '../src/workflows/v3/execution-capacity-preparation.js';
import { createBotmuxExecutionCapacityPort } from '../src/workflows/v3/botmux-execution-capacity.js';
import { runWorkflow } from '../src/workflows/v3/shared-node-runtime.js';
import { validateDag } from '../src/workflows/v3/dag.js';
import { makeManualCliRunEnvelope, artifactRef, publishRunEnvelopeOnce, loadAuthorizedV3Run } from '../src/workflows/v3/run-envelope.js';
import { serializeFrozenBotSnapshots } from '../src/workflows/v3/bot-resolve.js';
import { readAndValidateManifest } from '../src/workflows/v3/manifest.js';
import { recordReceiverNativeBirthEvent, issueReceiverRunBirthAuthorization, receiverRunBirthEvidence } from '../src/services/run-birth-authorization.js';
import type { AttemptLeaseProvider } from '../src/workflows/v3/runtime-host-contract.js';
const APP = 'capacity_run_birth';
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'capacity-run-birth-')); store.init(APP); registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'claude-code', executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 1 } }); });
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });
function actor() {
  return store.createSession('oc_actor', 'om_actor', 'authenticated actor', 'group', undefined, { freezeCreator: true, creatorFacts: { receiverBot: APP, kind: 'person', stableId: 'ou_actual_creator', source: 'im', evidenceId: 'om_verified_birth' } });
}
describe('immutable v3 run creator reference through real authorization and runtime', () => {
  it('persists the creator reference in authorized run bytes independently of assigned owner', () => {
    const creator = actor(); const runId = 'run-birth-envelope';
    const runBirth = store.freezeOwnedExecutionCreatorBirth(APP, `v3_run:${runId}`, { receiverBot: APP, kind: 'person', stableId: creator.creatorBirth!.stableId, source: 'im', evidenceId: 'om_verified_birth' }); const ref = runBirth.reference;
    const runDir = join(dataDir, runId); mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'dag.json'), JSON.stringify({ runId, nodes: [{ id: 'work', type: 'goal', goal: 'original' }] }));
    writeFileSync(join(runDir, 'bots.snapshot.json'), JSON.stringify(serializeFrozenBotSnapshots(new Map([['', { larkAppId: APP, cliId: 'claude-code', workingDir: dataDir }]]))));
    const envelope = makeManualCliRunEnvelope({ runId, createdAt: new Date().toISOString(), authorizedAt: new Date().toISOString(), chatBinding: { larkAppId: APP, chatId: 'oc_run', ownerOpenId: 'ou_assigned_owner' }, creatorBirthRef: ref, artifacts: { dag: artifactRef(runDir, 'dag.json'), botSnapshots: artifactRef(runDir, 'bots.snapshot.json') } } as Parameters<typeof makeManualCliRunEnvelope>[0]);
    publishRunEnvelopeOnce(runDir, envelope);
    expect((loadAuthorizedV3Run(runDir).envelope as any).creatorBirthRef).toEqual(ref);
    const bytes = readFileSync(join(runDir, 'run.json')); publishRunEnvelopeOnce(runDir, envelope); expect(readFileSync(join(runDir, 'run.json'))).toEqual(bytes);
  });
  it('bills the authorized actual creator rather than owner, and restart references the same birth without reminting a nonce', async () => {
    const creator = actor();
    // Approved correlated BIRTH (om_x100b60ce4b23d8a4dd531179418f4b7): supply a real receiver-native event and immutable envelope,
    // rather than letting an uncorrelated prior-person row authorize allocation. All original assertions below are unchanged.
    const binding = { larkAppId: APP, chatId: 'oc_run', ownerOpenId: 'ou_assigned_owner' };
    const nativeEvent = recordReceiverNativeBirthEvent({ receiverBot: APP, chatId: binding.chatId, eventId: 'om_verified_birth',
      caller: { requestLarkAppId: APP, requestUserOpenId: creator.creatorBirth!.stableId, senderType: 'user' } });
    const nativeDag = validateDag({ runId: 'run-creator-runtime', nodes: [{ id: 'work', type: 'goal', goal: 'original work' }] });
    const authorization = issueReceiverRunBirthAuthorization({ event: nativeEvent, runId: nativeDag.runId, binding, action: 'native-authorize',
      scope: { source: { kind: 'manual_cli' }, dag: nativeDag }, sessionId: null, turnId: nativeEvent.eventId });
    const runBirth = store.consumeOwnedRunBirthAuthorization(authorization, receiverRunBirthEvidence(authorization)!.context); const ref = runBirth.reference;
    const authorizedDir = join(dataDir, nativeDag.runId); mkdirSync(authorizedDir, { recursive: true });
    writeFileSync(join(authorizedDir, 'dag.json'), JSON.stringify(nativeDag));
    writeFileSync(join(authorizedDir, 'bots.snapshot.json'), JSON.stringify(serializeFrozenBotSnapshots(new Map([['', { larkAppId: APP, cliId: 'claude-code', workingDir: dataDir }]]))));
    publishRunEnvelopeOnce(authorizedDir, makeManualCliRunEnvelope({ runId: nativeDag.runId, createdAt: new Date().toISOString(), authorizedAt: new Date().toISOString(), chatBinding: binding,
      creatorBirthRef: ref, artifacts: { dag: artifactRef(authorizedDir, 'dag.json'), botSnapshots: artifactRef(authorizedDir, 'bots.snapshot.json') } }));
    const acq = { auditKind: 'attemptLease' as const, hostToken: { exact: 'run-birth-provider' } }; let closed = false;
    const provider: AttemptLeaseProvider = { acquire: () => acq, lookup: () => ({ status: 'present', acquisition: acq }), closeBeforeExecution() { closed = true; }, drainExternallyOwned: () => closed ? { status: 'closed', finalizeAfterProof() {} } : { status: 'pending' }, cleanupSettled() {} };
    const capacity = createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider }); const workflow = validateDag({ runId: 'run-creator-runtime', nodes: [{ id: 'work', type: 'goal', goal: 'original work' }] });
    const execute = vi.fn(async (request: any) => {
      const grant = request.executionCapacityGrant; capacity.beforeDispatch(grant, 'spawn'); capacity.beforeDispatch(grant, 'input'); capacity.nativeAccepted(grant);
      const content = 'original output'; writeFileSync(join(request.outputDir, 'out.md'), content); writeFileSync(request.env.BOTMUX_GOAL_MANIFEST_PATH, JSON.stringify({ schemaVersion: 1, status: 'ok', summary: 'fixture', files: [{ name: 'out', path: 'out.md', kind: 'markdown', bytes: content.length, sha256: createHash('sha256').update(content).digest('hex'), mime: 'text/markdown' }] })); closed = true;
      return { status: 'ok' as const, manifestPath: request.env.BOTMUX_GOAL_MANIFEST_PATH };
    });
    const deps = { runNode: execute, resolveBotSnapshot: () => ({ larkAppId: APP, cliId: 'claude-code' as const, workingDir: dataDir }), attemptLeaseProvider: provider, executionCapacity: capacity, validateManifest: async (path: string, dir: string) => ({ ok: true, manifest: await readAndValidateManifest(path, dir) }) };
    const options = { baseDir: dataDir, creatorBirthRef: ref, chatBinding: { larkAppId: APP, chatId: 'oc_run', ownerOpenId: 'ou_assigned_owner' } };
    expect(await runWorkflow(workflow, deps, options)).toMatchObject({ reason: 'terminal', runStatus: 'succeeded' });
    const record = Object.values(store.readExecutionCapacityState(APP)!.records)[0]; expect(record.creatorBirth).toEqual(runBirth.birth); expect(record.creatorOpenId).toBe('ou_actual_creator');
    expect(record.history[0].snapshot!.creatorBirthRef).toEqual(ref);
    store.init(APP); await runWorkflow(workflow, deps, options); expect(execute).toHaveBeenCalledOnce(); expect(Object.values(store.readExecutionCapacityState(APP)!.records)[0].creatorBirth).toEqual(runBirth.birth);
  });
  it('a valid nonce from a different run cannot attribute the new run to that person', async () => {
    const creator = actor(); const foreign = store.freezeOwnedExecutionCreatorBirth(APP, 'v3_run:other-authorized-run', { receiverBot: APP, kind: 'person', stableId: creator.creatorBirth!.stableId, source: 'im', evidenceId: 'om_verified_birth' });
    const capacity = createBotmuxExecutionCapacityPort(APP); const prepared = prepareExecutionCapacityRequest({ receiverBot: APP, runId: 'new-authorized-run', attemptId: 'work#001/attempts/001', attemptDir: join(dataDir, 'new-authorized-run/work#001/attempts/001'), creatorBirthRef: foreign.reference, input: 'original input', snapshot: { creatorBirthRef: foreign.reference } });
    const grant = await capacity.reserve(prepared); const record = Object.values(store.readExecutionCapacityState(APP)!.records)[0];
    expect(record.creatorBirth!.kind).toBe('unattributed'); expect(record.creatorBirth!.nonce).not.toBe(foreign.reference.nonce); capacity.failUnexecuted(grant, 'fixture no lease acquired');
  });
});

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../../src/config.js';
import { registerBot } from '../../src/bot-registry.js';
import * as store from '../../src/services/session-store.js';
import { recordReceiverNativeBirthEvent } from '../../src/services/run-birth-authorization.js';
import { receiverNativeRunBirthIssuer } from '../../src/workflows/v3/receiver-run-birth.js';
import { instantiatePublishedSavedWorkflow } from '../../src/workflows/v3/library-service.js';
import { createSavedWorkflow } from '../../src/workflows/v3/library-store.js';
import { computeSavedWorkflowGateDigest } from '../../src/workflows/v3/library-schema.js';
import { loadAuthorizedV3Run } from '../../src/workflows/v3/run-envelope.js';
import { authorizedRunBirthContext } from '../../src/workflows/v3/botmux-run-birth.js';
import { prepareExecutionCapacityRequest } from '../../src/workflows/v3/execution-capacity-preparation.js';
import { createBotmuxExecutionCapacityPort } from '../../src/workflows/v3/botmux-execution-capacity.js';

const [phase, root] = process.argv.slice(2);
if (config.session.dataDir !== root) throw new Error('birth process escaped its declared data fence');
const APP = 'native_birth_restart';
const bot = { larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'claude-code' as const, workingDir: root,
  executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 3 } };
registerBot(bot); store.init(APP);
const definitionPath = join(root, 'definition-id.json');
let workflowId: string;
if (!existsSync(definitionPath)) {
  const dagTemplate = { schemaVersion: 2 as const, nodes: [{ id: 'work', type: 'goal' as const, goal: 'report for ${params.city}', bot: APP, depends: [], inputs: [], humanGate: null }] };
  const created = await createSavedWorkflow(root, { displayName: 'native restart', owner: { larkAppId: APP, openId: 'ou_current_person' }, scope: { kind: 'chat', chatId: 'oc_birth_restart' }, publish: true,
    revision: { inputs: { city: { type: 'string', required: true } }, contextRefs: ['chatId'], specStatus: 'current', dagTemplate,
      specTemplate: { schemaVersion: 1, title: 'native restart', requirement: 'report', nodes: [{ sketchId: 'work', goal: 'report', input_needs: [], expected_outputs: ['report.md'], acceptance: 'report exists', risk_gate: false, unknowns: [] }] },
      safety: { gateDigest: computeSavedWorkflowGateDigest(dagTemplate), sideEffects: [] } } });
  workflowId = created.metadata.workflowId; writeFileSync(definitionPath, JSON.stringify({ workflowId }));
} else workflowId = JSON.parse(readFileSync(definitionPath, 'utf8')).workflowId;
const event = recordReceiverNativeBirthEvent({ receiverBot: APP, chatId: 'oc_birth_restart', eventId: 'om_native_restart',
  caller: { requestLarkAppId: APP, requestUserOpenId: 'ou_current_person', senderType: 'user' } });
const issuer = receiverNativeRunBirthIssuer(event);
try {
  const run = await instantiatePublishedSavedWorkflow({ dataDir: root, ref: workflowId, baseDir: join(root, 'runs'), bots: [bot], runId: 'native-restart',
    rawParams: { city: { kind: 'string', value: 'Paris' } }, context: { actor: { larkAppId: APP, openId: 'ou_current_person' }, chatId: 'oc_birth_restart', chatType: 'group',
      rootMessageId: phase === 'deny-root' ? 'om_wrong_binding' : 'om_root_restart', humanTurn: true },
    authorizeCreatorBirth: async input => {
      // Delegate the production issuer exactly once, then pause at the real service boundary before materialization.
      const ref = issuer(input);
      if (phase === 'crash') {
        process.send?.({ phase: 'committed-before-materialization', runId: input.runId });
        await new Promise<void>(() => { setInterval(() => {}, 1000); });
      }
      return ref;
    } });
  const loaded = loadAuthorizedV3Run(run.runDir); const ref = loaded.envelope.creatorBirthRef!;
  const birth = store.readOwnedAuthorizedRunCreatorBirth(ref, authorizedRunBirthContext(loaded));
  const prepared = prepareExecutionCapacityRequest({ receiverBot: APP, runId: run.runId, attemptId: 'work#001/attempts/001', attemptDir: join(run.runDir, 'work#001/attempts/001'),
    input: 'native restart work', snapshot: { original: true }, creatorBirthRef: ref });
  const grant = await createBotmuxExecutionCapacityPort(APP, { leaseProvider: { acquire() { throw new Error('birth recovery cannot acquire a worker'); }, lookup: () => ({ status: 'absent' }),
    closeBeforeExecution() {}, drainExternallyOwned: () => ({ status: 'pending' }), cleanupSettled() {} } }).reserve(prepared);
  console.log(JSON.stringify({ ok: true, birth, ref, runId: run.runId, grant, record: store.readExecutionCapacityState(APP)!.records[grant.subjectId] }));
} catch (error) { console.log(JSON.stringify({ ok: false, error: String(error) })); process.exitCode = 2; }

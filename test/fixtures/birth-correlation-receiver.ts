// Private diagnostic receiver. Native sender verification is the external-I/O
// fixture boundary; registry writing, history classification, IPC and SQLite are real.
import '../helpers/require-fenced-data-dir.js';
import { join } from 'node:path';
import { registerBot } from '../../src/bot-registry.js';
import * as store from '../../src/services/session-store.js';
import { buildTurnParticipantsFrom, beginReplyTargetTurn } from '../../src/core/reply-target.js';
import { freezeOwnedRunBirthReference } from '../../src/workflows/v3/botmux-run-birth.js';
import { validateDag } from '../../src/workflows/v3/dag.js';
import { recordReceiverNativeBirthEvent, receiverBirthEventFacts, issueReceiverRunBirthAuthorization } from '../../src/services/run-birth-authorization.js';
import { startIpcServer, setIpcAuthSecret, setLarkAppId } from '../../src/core/dashboard-ipc-server.js';
import { generateWorkflowDaemonBootInstanceId } from '../../src/workflows/v3/daemon-ipc-auth.js';
import { openDatabaseSyncOrThrow } from '../../src/services/sqlite-compat.js';
import type { DaemonSession } from '../../src/core/types.js';
import type { RunChatBinding } from '../../src/workflows/v3/grill-state.js';

const APP = 'birth_correlation_receiver';
const SECRET = 'synthetic-birth-correlation-host-key-not-live';
const dataDir = process.env.SESSION_DATA_DIR!;
if (process.env.BOTMUX_FENCED_RUN !== '1' || process.env.BOTMUX_NO_CLAIM !== '1') throw new Error('private fixture fence missing');
registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'claude-code', executionConcurrency: { enabled: true, totalPerBot: 100, defaultPerInitiator: 100 } });
store.init(APP);
setLarkAppId(APP); setIpcAuthSecret(SECRET);
function receiveVerifiedHistory(label: string, sender: string, isBot: boolean) {
  const session = store.createSession(`oc_${label}`, `om_root_${label}`, 'receiver-native history fixture', 'group', 'chat');
  session.larkAppId = APP;
  session.ownerOpenId = 'ou_assigned_owner_not_creator';
  session.lastCallerOpenId = 'ou_last_caller_not_creator';
  const turnId = `om_verified_${label}`;
  const ds = { session, scope: 'chat', chatId: session.chatId } as DaemonSession;
  const window = buildTurnParticipantsFrom({ openId: sender, isBot }, [], 'ou_receiver_self', () => false, APP);
  beginReplyTargetTurn(ds, undefined, turnId, new Date().toISOString(), { senderOpenId: sender, participants: window.participants, participantsIncomplete: window.incomplete, sourceMessageId: turnId });
  store.updateSession(session);
  const binding: RunChatBinding = { larkAppId: APP, chatId: session.chatId, sessionId: session.sessionId, ownerOpenId: session.ownerOpenId };
  const birthEvent = recordReceiverNativeBirthEvent({ receiverBot: APP, chatId: session.chatId, eventId: turnId,
    source: 'listener_history', caller: { requestLarkAppId: APP, requestUserOpenId: sender, senderType: isBot ? 'bot' : 'user' } });
  return { binding, turnId, sender, birthEvent, persisted: store.getOwnedSession(session.sessionId)!.replyTargets![turnId], facts: receiverBirthEventFacts(birthEvent) };
}
const victim = receiveVerifiedHistory('victim', 'ou_unrelated_victim', false);
const human = receiveVerifiedHistory('genuine', 'ou_genuine_initiator', false);
const appbot = receiveVerifiedHistory('appbot', 'ou_native_appbot', true);
const service = store.createSession('oc_service', 'om_service', 'headless service with no human turn', 'group', 'chat');
service.larkAppId = APP; store.updateSession(service);
const boot = generateWorkflowDaemonBootInstanceId();
const provider = { acquire() { throw new Error('probe must never acquire/spawn'); }, lookup() { return { status: 'absent' as const }; }, closeBeforeExecution() {}, drainExternallyOwned() { return { status: 'pending' as const }; }, cleanupSettled() {} };
const server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, executionCapacity: { bootInstanceId: boot, baseDir: join(dataDir, 'runs'), leaseProvider: provider } });
function snapshot() {
  const db = openDatabaseSyncOrThrow(join(dataDir, 'session-stores', APP, 'sessions.db'), { readOnly: true });
  try {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='execution_creator_births'").get();
    const births = exists ? db.prepare('SELECT birth_id,birth FROM execution_creator_births ORDER BY birth_id').all().map((row: any) => ({ birthId: row.birth_id, birth: JSON.parse(row.birth) })) : [];
    return { births, state: store.readExecutionCapacityState(APP) ?? null, sessions: store.listSessions().map(s => s.sessionId), sqliteVersion: db.prepare('SELECT sqlite_version() AS version').get() };
  } finally { db.close(); }
}
process.on('message', async (event: any) => {
  try {
    let value: unknown;
    if (event.command === 'ready') value = { daemon: { larkAppId: APP, ipcPort: server.port, bootInstanceId: boot, executionCapacityIpcProtocol: 'v1', pid: process.pid }, victim, human, appbot, service: { binding: { larkAppId: APP, chatId: service.chatId, sessionId: service.sessionId } }, ownedBot: store.executionCapacityOwnedBotId(), native: process.version, dataDir, fences: { home: process.env.HOME, noClaim: process.env.BOTMUX_NO_CLAIM, fenced: process.env.BOTMUX_FENCED_RUN, userBusPresent: !!process.env.DBUS_SESSION_BUS_ADDRESS, tmuxTmp: process.env.TMUX_TMPDIR } };
    else if (event.command === 'snapshot') value = snapshot();
    else if (event.command === 'human-authorize') {
      // Receiver-local event control uses the genuine native sender's own turn,
      // never accepts a principal or facts from the service request body.
      const scope = { source: { kind: 'manual_cli' }, dag: validateDag({ runId: event.runId, nodes: [{ id: 'work', type: 'goal', goal: 'external authenticated service work' }] }) };
      const authorization = issueReceiverRunBirthAuthorization({ event: human.birthEvent, runId: event.runId, binding: human.binding,
        action: 'native-authorize', scope, sessionId: human.binding.sessionId!, turnId: human.turnId });
      const reference = freezeOwnedRunBirthReference(event.runId, human.binding, human.turnId, authorization)!;
      value = { reference, birth: store.readOwnedExecutionCreatorBirth(reference) };
    } else if (event.command === 'reopen') { store.init(APP); value = snapshot(); }
    else if (event.command === 'finish') {
      await server.close();
      // Owned fixture-only failure: real server close and process join still
      // happen, so the parent's finally cleanup can be tested deterministically.
      const result = process.env.BIRTH_FIXTURE_FAIL_FINISH === '1'
        ? { id: event.id, error: 'synthetic-birth-fixture-finish-failure' } : { id: event.id, value: true };
      process.send!(result, () => process.exit(0)); return;
    }
    else throw new Error(`unknown fixture command ${event.command}`);
    process.send!({ id: event.id, value });
  } catch (error) { process.send!({ id: event.id, error: String(error) }); }
});

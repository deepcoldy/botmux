import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  enableBinding, ensureNodeInStore, createTaskInStore, loadSecretaryState,
} from '../../src/secretary-v2/index.js';
import { executeSecretaryV2Action, type SecretaryTurnFacts, type SecretaryV2HostDeps } from '../../src/secretary-v2/host.js';

const APP = 'cli_process_recovery';
const OWNER_UNION = 'on_process_owner';
const OWNER_OPEN = 'ou_process_owner';
const DM = 'oc_process_dm';
const GROUP = 'oc_process_group';
const TURN = 'om_process_turn';
const REQUEST = 'crash_req';
const [, , mode, dataDir] = process.argv;
if (!dataDir || (mode !== 'crash' && mode !== 'retry')) throw new Error('usage: crash|retry <dataDir>');

const ctx = { dataDir, secretaryAppId: APP, ownerUnionId: OWNER_UNION };
const facts: SecretaryTurnFacts = {
  sessionId: 'sess-process', turnId: TURN, workerGeneration: 1, chatId: DM,
  caller: { senderType: 'user', unionId: OWNER_UNION, openId: OWNER_OPEN },
};

function depsWith(send: SecretaryV2HostDeps['send']): SecretaryV2HostDeps {
  return {
    dataDir, appId: APP,
    isBotInChat: async () => true,
    isUserInChat: async (_chatId, openId) => openId === OWNER_OPEN,
    topicRoot: async () => null,
    listTopicMessages: async () => ({ messages: [], verifiedThread: true }),
    listGroupMessages: async () => [],
    send,
    larkErrorCode: () => undefined,
    botAppIdForUnionId: () => undefined,
    botNameForAppId: () => 'Exec',
    selfOpenId: () => 'ou_self',
    chatBotOpenIds: async () => new Set(['ou_exec']),
    localBotOpenIdInChat: async () => ({ local: true, openId: 'ou_exec' }),
    sessionGroupOrigin: () => undefined,
    chatName: async () => 'Process group',
    canOperate: openId => openId === OWNER_OPEN,
    messageText: () => '',
  };
}

if (mode === 'crash') {
  enableBinding(dataDir, { secretaryAppId: APP, ownerUnionId: OWNER_UNION, ownerOpenId: OWNER_OPEN, dmChatId: DM });
  loadSecretaryState(ctx, { initIfMissing: { dmChatId: DM } });
  ensureNodeInStore(ctx, { kind: 'group', chatId: GROUP, name: 'Process group' });
  const task = createTaskInStore(ctx, {
    nodeId: GROUP, title: 'crash before wire', assignee: { appId: 'cli_exec', name: 'Exec' },
  }).task;
  let sending = false;
  const deps = depsWith(async input => {
    sending = true;
    await input.beforeWrite();
    throw new Error('unreachable: child exits during final membership verification');
  });
  deps.isUserInChat = async (_chatId, openId) => {
    if (sending) {
      writeFileSync(join(dataDir, 'crash-marker.json'), JSON.stringify({
        stage: 'final-beforeWrite-membership', requestKey: `${TURN}:${REQUEST}`, ref: task.ref,
      }));
      process.exit(42);
    }
    return openId === OWNER_OPEN;
  };
  await executeSecretaryV2Action({ deps, liveFacts: () => facts }, {
    action: 'nudge', ref: task.ref, text: 'ping', requestId: REQUEST,
  });
  process.exit(43);
} else {
  const before = loadSecretaryState(ctx);
  const task = before.nodes[GROUP]!.tasks[0]!;
  let sendCalls = 0;
  const deps = depsWith(async input => {
    sendCalls += 1;
    await input.beforeWrite();
    return 'om_recovered_once';
  });
  let first = '';
  try {
    await executeSecretaryV2Action({ deps, liveFacts: () => facts }, {
      action: 'nudge', ref: task.ref, text: 'ping', requestId: REQUEST,
    });
    first = 'ok';
  } catch (error) { first = String((error as { code?: string }).code ?? error); }
  const replay = await executeSecretaryV2Action({ deps, liveFacts: () => facts }, {
    action: 'nudge', ref: task.ref, text: 'ping', requestId: REQUEST,
  }).catch(error => ({ text: String((error as { code?: string }).code ?? error) }));
  const after = loadSecretaryState(ctx);
  console.log(`RETRY_RESULT=${JSON.stringify({
    first, replayText: replay.text, sendCalls,
    marker: JSON.parse(readFileSync(join(dataDir, 'crash-marker.json'), 'utf8')),
    pending: after.pendingNudges,
    outcome: after.nudgeOutcomes[`${TURN}:${REQUEST}`],
  })}`);
}

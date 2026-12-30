import type { BotConfig } from '../bot-registry.js';
import { ensureBotChatGrantMatrix } from '../cli/exact-chat-grant-client.js';
import { findOnlineDaemon } from '../utils/daemon-discovery.js';
import { loadDaemonIpcSecret } from './daemon-ipc-auth.js';
import type { DispatchLaunchOperationV1, DispatchLaunchPrepareRequestV1 } from './dispatch-launch-contract.js';
import { createDispatchLaunchOperationStore } from './dispatch-launch-operation-store.js';
import { createDispatchLaunchSourceCoordinator } from './dispatch-launch-source.js';
import { dispatchLaunchSourceSecret } from './dispatch-launch-source-secret.js';
import { registerDirectDispatch, settleDirectDispatchFailure } from './dispatch-direct-registration.js';
import { readRoleDispatchCompletionEnabled } from './role-resolver.js';

export async function orchestrateDirectDispatch(input: {
  dataDir: string;
  request: DispatchLaunchPrepareRequestV1;
  targetOpenId: string;
  sourceBot: BotConfig;
  parent: { chatId: string; scope: 'chat' | 'thread'; rootMessageId?: string };
  registerProject?(rootMessageId: string): Promise<void>;
  settleProject?(operation: DispatchLaunchOperationV1): Promise<void>;
  assertSourceTurn(): void;
}) {
  const { dataDir, assertSourceTurn } = input;
  let request = input.request;
  const sourceApp = input.sourceBot.larkAppId;
  const findDaemon = (appId: string) => findOnlineDaemon(appId, dataDir);
  const targetDaemon = findDaemon(request.targetLarkAppId);
  const sourceDaemon = findDaemon(sourceApp);
  assertSourceTurn();
  if (sourceDaemon?.dispatchDirectOrchestrationProtocol !== 'v1' || targetDaemon?.dispatchDirectOrchestrationProtocol !== 'v1'
    || !targetDaemon.bootInstanceId) {
    throw new Error('请升级来源和目标 Bot daemon 以使用三阶段直连派单');
  }
  if (request.targetLarkAppId === sourceApp) throw new Error('source and target daemon must differ');
  const secret = dispatchLaunchSourceSecret(dataDir, input.sourceBot, 'sign');
  if (!secret) throw new Error('direct dispatch requires the source app credential');
  const store = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: sourceApp });
  const coordinator = createDispatchLaunchSourceCoordinator({
    sourceLarkAppId: sourceApp, targetDaemon, sourceCredential: { larkAppId: sourceApp, secret }, store,
    now: () => new Date(),
  });
  const settleFailure = async (operation: DispatchLaunchOperationV1) => {
    if (await settleDirectDispatchFailure(dataDir, operation)) await input.settleProject?.(operation);
  };
  // On replay use the testimony frozen by this source daemon on the first attempt.
  // The live interactive caller may have cleared while the same managed turn continues.
  const existing = store.get(request.dispatchId);
  if (existing && request.requestedOverride !== null) {
    const { larkAppId, sessionId, turnId } = request.source;
    request = { ...request, source: { larkAppId, sessionId, turnId,
      ...(existing.callerUnionId ? { callerUnionId: existing.callerUnionId } : {}) } };
  }
  const op = coordinator.create(request);
  if (op.state === 'created' || op.state === 'preparing') {
    await ensureBotChatGrantMatrix(request.chatId, [sourceApp, request.targetLarkAppId],
      { findDaemon, secret: loadDaemonIpcSecret });
    assertSourceTurn();
  }
  const prepared = await coordinator.prepare(request);
  if (!prepared.ok) return { ...prepared, stage: 'prepare' };

  assertSourceTurn();
  const reserved = await coordinator.reserveRoot(request.dispatchId);
  if (!reserved.ok) return { ...reserved, stage: 'reserve-root' };
  if (reserved.operation.state === 'awaiting_proof') return reserved;
  if (['failed', 'cancelled', 'delivery_unknown'].includes(reserved.operation.state)) {
    await settleFailure(reserved.operation);
    return reserved;
  }
  await registerDirectDispatch({
    dataDir, operation: reserved.operation, targetOpenId: input.targetOpenId, parent: input.parent,
    sameTopicSendEnabled: readRoleDispatchCompletionEnabled(sourceApp, request.chatId), assertSourceTurn,
  });
  assertSourceTurn();
  if (input.registerProject && 'rootMessageId' in reserved.operation && reserved.operation.rootMessageId) {
    await input.registerProject(reserved.operation.rootMessageId);
    assertSourceTurn();
  }
  const started = await coordinator.start(request.dispatchId);
  const finalOperation = started.ok ? started.operation : store.get(request.dispatchId);
  if (finalOperation) await settleFailure(finalOperation);
  return started.ok ? started : { ...started, stage: 'start' };
}

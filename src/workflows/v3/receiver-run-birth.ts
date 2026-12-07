import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { DaemonSession } from '../../core/types.js';
import { resolveLoopbackPeerProcesses, attestCurrentExecutionLoopbackPeer, currentTurnPeerAttestationStable } from '../../core/current-actor-attestation.js';
import { receiverBirthEventForTurn, issueReceiverRunBirthAuthorization, receiverRunBirthEvidence, canonicalRunBirthBinding, runBirthDigest, type ReceiverBirthEvent, type ReceiverRunBirthAuthorization, type RunBirthScope } from '../../services/run-birth-authorization.js';
import { consumeOwnedRunBirthAuthorization } from '../../services/session-store.js';
import { loadDag } from './dag-loader.js';
import { readGrillState, type RunChatBinding } from './grill-state.js';
import { validateSpec } from './spec.js';
import type { RunBirthRequestAction } from './execution-capacity-ipc.js';
import type { LoadedSavedWorkflowRevision } from './library-schema.js';
import type { RawParamInput } from '../shared/params.js';

export async function savedWorkflowRunBirthScope(revision: LoadedSavedWorkflowRevision, runId: string, binding: RunChatBinding, rawParams: Record<string, RawParamInput> = {}): Promise<RunBirthScope> {
  const { savedWorkflowRunFlow, resolveSavedWorkflowRunParams, resolveContext } = await import('./library-materialize.js');
  return { source: { kind: 'saved_definition', workflowId: revision.payload.workflowId, revisionId: revision.revisionId },
    ...savedWorkflowRunFlow(revision, runId), resolvedParams: {
      params: resolveSavedWorkflowRunParams(revision, rawParams),
      context: resolveContext(revision.payload.contextRefs, { chatBinding: binding, initiatorOpenId: binding.ownerOpenId }),
    } };
}
/** Native invocation closure is carried separately from public actor/humanTurn context. */
export function receiverNativeRunBirthIssuer(event: ReceiverBirthEvent) {
  return (input: { runId: string; binding: RunChatBinding; scope: RunBirthScope }): import('./runtime-host-contract.js').ExecutionCreatorBirthReference => {
    const authorization = issueReceiverRunBirthAuthorization({ event, ...input, action: 'saved-workflow-run',
      sessionId: input.binding.sessionId ?? null, turnId: event.eventId });
    return consumeOwnedRunBirthAuthorization(authorization, receiverRunBirthEvidence(authorization)!.context).reference;
  };
}
/** Actual socket attestation proves execution, native event proves sender, existing guards prove action. */
export function createReceiverRunBirthAuthorizer(input: {
  receiverBot: string; baseDir: string; findSession: (id: string) => DaemonSession | undefined;
  /** External kernel I/O seam only; attestation/action/classification remain real. */
  procRoot?: string; resolvePeer?: typeof resolveLoopbackPeerProcesses;
}) {
  return async (req: IncomingMessage, request: { runId: string; binding: RunChatBinding; turnId?: string; action?: RunBirthRequestAction }): Promise<ReceiverRunBirthAuthorization | undefined> => {
    if (!request.binding.sessionId) return undefined;
    const ds = input.findSession(request.binding.sessionId);
    const before = ds && { app: ds.larkAppId, chat: ds.chatId, root: ds.session.rootMessageId };
    const claimedBinding = runBirthDigest(canonicalRunBirthBinding(request.binding));
    const peer = await (input.resolvePeer ?? resolveLoopbackPeerProcesses)({ remoteAddress: req.socket.remoteAddress,
      remotePort: req.socket.remotePort, localPort: req.socket.localPort, procRoot: input.procRoot });
    if (!peer.ok || !ds || !before || input.findSession(request.binding.sessionId) !== ds) return undefined;
    const attestInput = { sessionId: request.binding.sessionId, peer: peer.peer, findSession: input.findSession, procRoot: input.procRoot };
    const frozen = attestCurrentExecutionLoopbackPeer(attestInput);
    if (!frozen) return undefined;
    const bindingMatches = () => input.findSession(request.binding.sessionId!) === ds
      && ds.worker?.connected !== false && ds.larkAppId === input.receiverBot && ds.session.larkAppId === input.receiverBot
      && ds.session.sessionId === request.binding.sessionId && ds.session.chatId === ds.chatId
      && runBirthDigest(canonicalRunBirthBinding(request.binding)) === claimedBinding
      && ds.chatId === before.chat && ds.larkAppId === before.app
      && ds.session.rootMessageId === before.root && request.binding.chatId === ds.chatId
      && request.binding.larkAppId === ds.larkAppId && (!request.binding.rootMessageId || request.binding.rootMessageId === ds.session.rootMessageId)
      && (!request.binding.chatType || request.binding.chatType === ds.chatType)
      && request.turnId === frozen.turnId;
    const stable = () => bindingMatches() && currentTurnPeerAttestationStable(frozen, attestInput);
    if (!stable()) throw new Error('run birth current binding/turn/worker changed');
    if (!request.action) return undefined;
    const caller: RunChatBinding = { ...request.binding, ownerOpenId: frozen.callerOpenId };
    let scope: RunBirthScope;
    if (request.action.kind === 'approve-dag') {
      const { assertWorkflowHostCaller } = await import('./host.js');
      if (!stable()) throw new Error('run birth authorization changed after await');
      const runDir = join(input.baseDir, request.runId);
      assertWorkflowHostCaller(runDir, caller);
      const state = readGrillState(runDir);
      if (!state || state.runId !== request.runId || state.status !== 'dag_ready' || !state.dagPath) throw new Error('run birth approve-dag action unavailable');
      if (runBirthDigest(canonicalRunBirthBinding(state.chatBinding)) !== runBirthDigest(canonicalRunBirthBinding(request.binding))) throw new Error('run birth canonical grill binding mismatch');
      scope = { source: { kind: 'ad_hoc' }, dag: loadDag(state.dagPath), spec: validateSpec(JSON.parse(readFileSync(state.specJsonPath, 'utf8'))) };
    } else if (request.action.kind === 'saved-workflow-run') {
      const { loadCurrentSavedWorkflow } = await import('./library-store.js');
      if (!stable()) throw new Error('run birth authorization changed after await');
      const loaded = await loadCurrentSavedWorkflow(dirname(input.baseDir), request.action.workflowId, { revision: 'published', requireActive: true });
      if (!stable()) throw new Error('run birth authorization changed after await');
      if (loaded.metadata.owner.larkAppId !== input.receiverBot || loaded.revision.revisionId !== request.action.revisionId
        || (loaded.metadata.scope.kind === 'chat' && loaded.metadata.scope.chatId !== ds.chatId)
        || request.binding.ownerOpenId !== frozen.callerOpenId) throw new Error('run birth saved-definition action/scope mismatch');
      scope = await savedWorkflowRunBirthScope(loaded.revision, request.runId, request.binding, request.action.rawParams);
      if (!stable()) throw new Error('run birth authorization changed after await');
    } else throw new Error('run birth action unsupported');
    const event = receiverBirthEventForTurn(input.receiverBot, ds.chatId, frozen.turnId);
    if (!event) return undefined; // never query an unrelated history turn to create a person
    if (!stable()) throw new Error('run birth authorization changed before issue');
    return issueReceiverRunBirthAuthorization({ event, runId: request.runId, binding: request.binding, action: request.action.kind, scope,
      sessionId: ds.session.sessionId, turnId: frozen.turnId, generation: frozen.generation, dispatchAttempt: frozen.dispatchAttempt,
      dispatch: { workerPid: frozen.workerPid, workerProcStart: frozen.workerProcStart, cliPid: frozen.cliPid,
        cliProcStart: frozen.cliProcStart, enginePid: frozen.enginePid, engineProcStart: frozen.engineProcStart,
        capability: frozen.capability, processIdentities: frozen.processIdentities }, stable });
  };
}

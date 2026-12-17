import { internalTaskExecutionPrincipal, type InternalTaskAuthorityContext, type InternalTaskExecutor } from '../services/internal-task-authority.js';
import { attestCurrentExecutionLoopbackPeer, currentTurnPeerAttestationStable,
  type CurrentTurnPeerAttestationInput, type ProcessIdentity } from './current-actor-attestation.js';
import { resolveDaemonCurrentExecution } from './current-execution.js';
import { bytecloudBrokerEnabled } from './identity-policy.js';
import { credentialSourceOf, type TriggerUserAuthConfig } from '../services/trigger-user-auth.js';
import { normalizeActorEmail } from '../cli/current-actor.js';
import { registryEntryProvesHumanSender, registryTurnMayAuthenticateHuman } from './reply-target.js';
import { isOwnerActorTurnId, isWebhookCredentialTurn } from './workflow-event-turn.js';
import { currentLarkToolDelegation } from './lark-tool-delegation.js';
import { readCliAuthEpoch } from '../services/cli-auth-epoch.js';
import { personOf } from '../services/person-directory.js';
import { registryCustomPolicy } from './bytedcli-registry-migration.js';
import { activePlatformCredentialBindingKey, platformBindingUrlForTransport } from './platform-credential-source.js';
import { assertScheduledAuthorityCurrent, authorizeScheduledTurn, parseScheduledTurnId,
  trustedCallerForScheduledTask } from './scheduled-turn-provenance.js';
import type { ScheduleAuthorityRecord } from '../services/schedule-authority-store.js';
import type { BytedcliFrozenAuthority } from './bytedcli-executor.js';
import { isBytedcliWriteLike, applyBytedcliOperationDeclarations, BytedcliOperationPolicyError, type BytedcliOperation } from './bytedcli-operation-policy.js';
import type { BytedcliExecErrorCode } from '../cli/bytedcli-exec-protocol.js';
import type { DaemonSession } from './types.js';
import { scheduledTaskExecutionChatMatches } from './schedule-execution-target.js';
import {isAutoCompletedSchedule} from '../services/schedule-until-done.js';
import {isManualScheduledTurn} from './scheduled-turn-provenance.js';
import type { RequestOwnedIdentityQueryOptions } from '../im/lark/identity-cache.js';
import type { TrustedCaller } from '../types.js';
import { parseBytedcliOperationPolicy, resolveBytedcliOperationRule } from './bytedcli-operation-policy-config.js';
import type { BytedcliHostOperationPolicySnapshot } from './bytedcli-host-operation-policy.js';
import { bytedcliSafeFingerprint } from './bytedcli-broker-credentials.js';
import { validGitPushHost } from './git-push-operation.js';
import { messageListenerExecutionForTurn, resolveMessageListenerExecution } from '../services/message-listener-identity.js';
import type { BotConfig, MessageListenerConfig } from '../bot-registry.js';
import { withBytedcliRegistrySync } from './bytedcli-registry-context.js';
export interface BytedcliAuthorityDependencies {
  readonly daemonBootId: string; readonly dataDir: string;
  readonly findSession: CurrentTurnPeerAttestationInput['findSession'];
  /** Return the registry's stable normalized object; configuration writes replace it. */
  readonly policy: (ds: DaemonSession) => TriggerUserAuthConfig | undefined;
  /** Daemon registry lookup used to select the same hosted binding as the lease. */
  readonly botConfig?: (appId: string) => Pick<BotConfig, 'larkAppId' | 'larkTransport'>;
  readonly contains: (ds: DaemonSession) => boolean;
  readonly canTalk: (ds: DaemonSession, openId?: string, memberUnionId?: string) => boolean;
  readonly canOperate?: (ds: DaemonSession, openId: string, memberUnionId?: string) => boolean;
  readonly messageListener?: (ds: DaemonSession) => MessageListenerConfig | undefined;
  readonly messageListenerGroupRevision?: (ds: DaemonSession) => string | undefined;
  readonly identity: (app: string, openId: string,options?:RequestOwnedIdentityQueryOptions) => Promise<{openId:string;type:'user';email?:string} | undefined>;
  readonly unionIdentity: (app: string, unionId: string,options?:RequestOwnedIdentityQueryOptions) => Promise<{openId:string;email?:string} | undefined>;
  readonly schedule: (app: string, taskId: string) => ScheduleAuthorityRecord | undefined;
  readonly internalAuthority?: (executor: InternalTaskExecutor) => InternalTaskAuthorityContext | undefined;
  readonly internalSourcePolicy?: (appId: string) => TriggerUserAuthConfig | undefined;
  readonly procRoot?: string;
  readonly authEpoch?: typeof readCliAuthEpoch; readonly bindingKey?: typeof activePlatformCredentialBindingKey;
  readonly operationPolicy?: () => BytedcliHostOperationPolicySnapshot;
}
export interface BytedcliAuthorityRequestContext {
  readonly signal:AbortSignal;
  readonly operationPolicySnapshot?:BytedcliHostOperationPolicySnapshot;
  /** Host proof publishes its frozen generation before any provider wait. */
  readonly freezeGeneration?:(workerGeneration:number)=>boolean;
}
export type BytedcliAuthorityResult = {ok:true; authority:BytedcliFrozenAuthority} | {ok:false;errorCode:BytedcliExecErrorCode};
const fail = (errorCode:BytedcliExecErrorCode):BytedcliAuthorityResult => ({ok:false,errorCode});
function callerFor(ds:DaemonSession, identityTurn:string):TrustedCaller | undefined {
  const trusted = ds.managedTurnOrigin?.trustedCaller;
  // Explicit callerless publication cannot borrow an older human registry row.
  if (trusted !== undefined) return trusted ?? undefined;
  if (ds.activeInteractiveTurn?.turnId === identityTurn) return ds.activeInteractiveTurn.caller;
  const entry = ds.session.replyTargets?.[identityTurn];
  if (entry && registryTurnMayAuthenticateHuman(ds.session,identityTurn) && registryEntryProvesHumanSender(entry)) {
    return {senderType:'user', requestUserOpenId:entry.senderOpenId};
  }
  return undefined;
}
const stable = (value:unknown):string => JSON.stringify(value);
/** Snapshot before the first async contact/task lookup; recheck never captures
 * a request-owned signal, so an authorized replay has independent cancellation. */
export async function resolveBytedcliAuthority(deps:BytedcliAuthorityDependencies,
  sessionId:string, peer:ProcessIdentity, operation:BytedcliOperation,context?:BytedcliAuthorityRequestContext):Promise<BytedcliAuthorityResult> {
  return resolveConfiguredBytedcliAuthority(deps,sessionId,peer,operation,context);
}
async function resolveConfiguredBytedcliAuthority(deps:BytedcliAuthorityDependencies,
  sessionId:string, peer:ProcessIdentity, operation:BytedcliOperation,context:BytedcliAuthorityRequestContext|undefined):Promise<BytedcliAuthorityResult> {
  const input = {sessionId,peer,findSession:deps.findSession,procRoot:deps.procRoot};
  const proof = attestCurrentExecutionLoopbackPeer(input);
  const execution = resolveDaemonCurrentExecution(input);
  if (!proof || !execution) return fail('execution_unverified');
  if(context?.signal.aborted)return fail('cancelled');
  if(context?.freezeGeneration && !context.freezeGeneration(execution.workerGeneration))return fail('execution_stale');
  const ds = proof.ds, worker = ds.worker;
  const internalExecutor = { appId: ds.larkAppId, sessionId, turnId: execution.turnId, workerGeneration: execution.workerGeneration };
  const internal = deps.internalAuthority?.(internalExecutor);
  if (internal?.status === 'blocked') return fail('execution_unverified');
  const internalOrigin = internal && internalTaskExecutionPrincipal(internal, internalExecutor);
  if (internal?.status === 'verified' && !internalOrigin) return fail('execution_unverified');
  const internalCurrent = () => {
    if (!internalOrigin || !internal || internal.status !== 'verified') return true;
    const live = deps.internalAuthority?.(internalExecutor);
    return live?.status === 'verified' && live.authorityId === internal.authorityId
      && !!internalTaskExecutionPrincipal(live, internalExecutor);
  };
  const identityTurn = execution.identityTurnId ?? execution.turnId;
  // This broker uses machine or stored actor grants. Neither is the credential
  // that a managed webhook supplied for its own execution.
  if (isWebhookCredentialTurn(execution.turnId) || isWebhookCredentialTurn(identityTurn)) return fail('permission_denied');
  const policy = deps.policy(ds), policyKey = stable(policy);
  if (!bytecloudBrokerEnabled(policy)) return fail('broker_disabled');
  if (operation.execution === 'host-git' && !validGitPushHost(policy?.gitHost ?? '')) return fail('git_host_required');
  let globalSnapshot: BytedcliHostOperationPolicySnapshot;
  let operationPolicy: BytedcliFrozenAuthority['operationPolicy'];
  let executionIdentity: BytedcliFrozenAuthority['executionIdentity'];
  try {
    globalSnapshot = context?.operationPolicySnapshot??deps.operationPolicy?.()??{revision:'audited-default'};
    if (globalSnapshot.errorCode) return fail('operation_policy_invalid');
    const current=deps.operationPolicy?.();
    if(current&&(current.errorCode||current.revision!==globalSnapshot.revision))return fail('policy_changed');
    const selected=withBytedcliRegistrySync(globalSnapshot.registry,()=>{
    const globalPolicy = parseBytedcliOperationPolicy(globalSnapshot.policy);
    const botPolicy = registryCustomPolicy(globalSnapshot.registry,parseBytedcliOperationPolicy(policy?.bytedcliOperationPolicy),ds.larkAppId);
    operationPolicy = Object.freeze({ globalRevision: globalSnapshot.revision,
      ...(globalSnapshot.registry?{registry:globalSnapshot.registry,registryRevision:globalSnapshot.registryRevision}:{}),
      ...(globalPolicy ? { globalPolicy } : {}), ...(botPolicy ? { botPolicy } : {}) });
    operation = applyBytedcliOperationDeclarations(operation,[...globalPolicy?.customCommands??[],...botPolicy?.customCommands??[]]);
    if (operation.effect === 'read' || isBytedcliWriteLike(operation.effect)) {
      const selected = resolveBytedcliOperationRule(operation.id, globalPolicy, botPolicy, operation.argv);
      if (!selected.enabled) return fail('operation_disabled');
      executionIdentity = selected.identity;
    }
    });
    if(selected)return selected;
  } catch(error) { return fail(error instanceof BytedcliOperationPolicyError ? error.code : 'operation_policy_invalid'); }
  const fingerprint = bytedcliSafeFingerprint([policyKey, globalSnapshot.revision]);
  if (internalOrigin && (operation.effect === 'read' || isBytedcliWriteLike(operation.effect))) executionIdentity = 'actor';
  const needsActor = executionIdentity === 'actor' || operation.effect === 'auth';
  if (!deps.contains(ds)) return fail('broker_containment_unavailable');
  const currentListenerExecution = messageListenerExecutionForTurn(ds.session, identityTurn);
  const listenerExecution = currentListenerExecution ? structuredClone(currentListenerExecution) : undefined;
  const caller = callerFor(ds,identityTurn), callerKey = stable(caller);
  // A verified internal task carries its own signed principal and is selected
  // before the listener creator below; a stale listener marker must not block it.
  if (needsActor && !internalOrigin && caller?.observedByListener && !listenerExecution) return fail('actor_required');
  const listener = listenerExecution ? resolveMessageListenerExecution({ execution: listenerExecution,
    turnId: identityTurn, larkAppId: ds.larkAppId, listener: deps.messageListener?.(ds),
    groupRevision: deps.messageListenerGroupRevision?.(ds) }) : { kind: 'none' as const };
  if (needsActor && listenerExecution && (listener.kind !== 'verified' || operation.effect === 'auth')) return fail('actor_required');
  const listenerCreator = listener.kind === 'verified' ? listener.creator : undefined;
  const listenerGate = () => {
    if (!listenerExecution || !needsActor) return true;
    const currentExecution = messageListenerExecutionForTurn(ds.session, identityTurn);
    const current = resolveMessageListenerExecution({ execution: currentExecution,
      turnId: identityTurn, larkAppId: ds.larkAppId, listener: deps.messageListener?.(ds),
      groupRevision: deps.messageListenerGroupRevision?.(ds) });
    return stable(currentExecution) === stable(listenerExecution) && current.kind === 'verified'
      && stable(current.creator) === stable(listenerCreator)
      && (deps.canOperate ?? deps.canTalk)(ds, current.creator.openId, current.creator.unionId);
  };
  const delegated = listenerExecution ? undefined : currentLarkToolDelegation(deps.dataDir,sessionId,identityTurn), delegationKey = stable(delegated);
  const taskId = parseScheduledTurnId(identityTurn);
  // Business delegation/scheduled run scopes do not grant personal auth control.
  if (operation.effect === 'auth' && (internalOrigin || delegated || taskId || isOwnerActorTurnId(identityTurn) || caller?.senderType !== 'user')) return fail('actor_required');
  const record = taskId ? deps.schedule(ds.larkAppId,taskId) : undefined;
  const schedule = record ? structuredClone(record) : undefined;
  const scheduledCaller = schedule ? trustedCallerForScheduledTask(schedule.task,ds.larkAppId) : undefined;
  const scheduleGate = () => {
    if (!taskId) return true;
    if (!schedule) return false;
    const current = deps.schedule(ds.larkAppId,taskId);
    try { assertScheduledAuthorityCurrent(schedule,current,{turnId:identityTurn,allowCompleted:true}); }
    catch { return false; }
    if(operation.effect==='read' && !needsActor){
      if(!current || current.task.id!==taskId || (current.task.larkAppId && current.task.larkAppId!==ds.larkAppId))return false;
      if(!scheduledTaskExecutionChatMatches(current.task,ds.chatId,identityTurn,ds.session))return false;
      if(current.task.enabled===false && !((current.state==='completed'&&isAutoCompletedSchedule(current.task))
        ||(current.state==='paused'&&isManualScheduledTurn(current.task,identityTurn))))return false;
      return true;
    }
    const admission = authorizeScheduledTurn({turnId:identityTurn, sessionLarkAppId:ds.larkAppId,sessionChatId:ds.chatId,executionSession:ds.session,
      loadTask:()=>current?.task,isOwnerAllowed:(_app,id)=>deps.canTalk(ds,id),
      isScheduledTurnLive:()=>currentTurnPeerAttestationStable(proof,input)});
    return !('error' in admission);
  };
  const conversationGate = () => internalOrigin ? internalCurrent() : listenerExecution && needsActor ? listenerGate() : deps.canTalk(ds,delegated?.targetOpenId ?? scheduledCaller?.requestUserOpenId ?? caller?.requestUserOpenId,
    delegated?.unionId ?? scheduledCaller?.requestUserUnionId ?? caller?.requestUserUnionId);
  if (!scheduleGate() || !conversationGate()) return fail('permission_denied');
  if (delegated && (delegated.denialReason || !delegated.targetOpenId || !delegated.tools.includes('bytedcli'))) return fail('delegation_revoked');
  const internalSourcePolicy = internalOrigin ? deps.internalSourcePolicy?.(internalOrigin.appId) : undefined;
  const source = credentialSourceOf(internalOrigin ? internalSourcePolicy : policy,'bytecloud');
  const credentialOpenId = internalOrigin?.userOpenId ?? listenerCreator?.openId ?? delegated?.credentialOpenId ?? (taskId && schedule
    ? schedule.credentialOpenId || trustedCallerForScheduledTask(schedule.task,ds.larkAppId)?.requestUserOpenId
    : caller?.requestUserOpenId);
  const epochReader = deps.authEpoch ?? readCliAuthEpoch;
  const bindingReader = deps.bindingKey ?? activePlatformCredentialBindingKey;
  const selectedBindingKey = () => {
    // Production supplies the daemon registry; legacy isolated callers retain
    // their primary-only fence. Never accept a transport from the worker.
    if (!deps.botConfig) return bindingReader();
    const bot = deps.botConfig(ds.larkAppId);
    if (bot.larkAppId !== ds.larkAppId) throw new Error('bot registry identity mismatch');
    return bindingReader(platformBindingUrlForTransport(bot.larkTransport));
  };
  const epoch = needsActor && credentialOpenId ? epochReader(credentialOpenId) : undefined;
  const personKey = internalOrigin?.userUnionId ?? listenerCreator?.unionId ?? delegated?.unionId ?? scheduledCaller?.requestUserUnionId ?? caller?.requestUserUnionId ?? (credentialOpenId ? personOf(credentialOpenId)?.unionId : undefined);
  const personEpoch = needsActor && personKey ? epochReader(personKey) : undefined;
  let binding: string | undefined;
  try { binding = selectedBindingKey(); } catch { return fail('execution_unverified'); }
  const synchronousCheck = ():BytedcliExecErrorCode | undefined => {
    if (!internalCurrent()) return 'delegation_revoked';
    if (!listenerGate()) return 'delegation_revoked';
    if (internalOrigin && stable(deps.internalSourcePolicy?.(internalOrigin.appId)) !== stable(internalSourcePolicy)) return 'policy_changed';
    if (!currentTurnPeerAttestationStable(proof,input) || ds.worker !== worker
      || (ds.managedTurnOrigin?.identityTurnId ?? ds.managedTurnOrigin?.turnId) !== identityTurn
      || stable(callerFor(ds,identityTurn)) !== callerKey) return 'execution_stale';
    if (deps.policy(ds) !== policy || stable(deps.policy(ds)) !== policyKey
      || credentialSourceOf(deps.policy(ds),'bytecloud') !== source) return 'policy_changed';
    try {
      const current = deps.operationPolicy?.();
      if (current && (current.errorCode || current.revision !== globalSnapshot.revision)) return 'policy_changed';
    } catch { return 'policy_changed'; }
    if (!deps.contains(ds)) return 'broker_containment_unavailable';
    if (!conversationGate()) return 'permission_denied';
    if (!scheduleGate()) return 'delegation_revoked';
    const currentDelegation=listenerExecution ? undefined : currentLarkToolDelegation(deps.dataDir,sessionId,identityTurn);
    if (stable(currentDelegation) !== delegationKey || currentDelegation?.recheck !== delegated?.recheck
      || currentDelegation?.taskAuthorized !== delegated?.taskAuthorized) return 'delegation_revoked';
    if (needsActor && credentialOpenId && epochReader(credentialOpenId) !== epoch) return 'authorization_revoked';
    if (needsActor && personKey && epochReader(personKey) !== personEpoch) return 'authorization_revoked';
    if (needsActor) {
      try { if (selectedBindingKey() !== binding) return 'binding_changed'; }
      catch { return 'execution_unverified'; }
    }
  };
  const recheck = async ():Promise<BytedcliExecErrorCode | undefined> => {
    const error = synchronousCheck(); if (error) return error;
    if (delegated?.taskAuthorized && !await delegated.taskAuthorized()) return 'delegation_revoked';
    return synchronousCheck();
  };
  const initial = await recheck(); if (initial) return fail(initial);
  if(context?.signal.aborted)return fail('cancelled');
  let actor:BytedcliFrozenAuthority['actor'];
  if (needsActor) {
    if (!internalOrigin && !listenerCreator && (isOwnerActorTurnId(identityTurn) || (!delegated && (scheduledCaller ?? caller)?.senderType !== 'user')
      || (taskId && (!schedule?.runScopes.includes('bytedcli') || !trustedCallerForScheduledTask(schedule.task,ds.larkAppId))))) return fail('actor_required');
    const unionId = internalOrigin?.userUnionId ?? listenerCreator?.unionId ?? delegated?.unionId ?? scheduledCaller?.requestUserUnionId ?? caller?.requestUserUnionId;
    if (!credentialOpenId) return fail('actor_required');
    const identity = internalOrigin
      ? await deps.identity(internalOrigin.appId, internalOrigin.userOpenId, context ? { signal: context.signal } : undefined)
      : delegated && unionId
      ? await deps.unionIdentity(ds.larkAppId,unionId,context?{signal:context.signal}:undefined)
      : await deps.identity(ds.larkAppId,credentialOpenId,context?{signal:context.signal}:undefined);
    if(context?.signal.aborted)return fail('cancelled');
    const after = await recheck(); if (after) return fail(after);
    if (!identity || identity.openId !== (internalOrigin?.userOpenId ?? delegated?.targetOpenId ?? credentialOpenId)) return fail('actor_identity_unverified');
    let verifiedEmail:string;
    try { verifiedEmail=normalizeActorEmail(identity.email); } catch { return fail('actor_identity_unverified'); }
    actor=Object.freeze({verifiedEmail,credentialOpenId,source,...(unionId?{unionId}:{})});
  }
  return {ok:true,authority:Object.freeze({daemonBootId:deps.daemonBootId,botAppId:ds.larkAppId,sessionId,
    turnId:execution.turnId,identityTurnId:identityTurn,workerGeneration:execution.workerGeneration,
    // Authenticated sentinel: ordinary topics do not have dispatch attempts.
    dispatchAttempt:execution.dispatchAttempt ?? 0,policyFingerprint:fingerprint,
    ...(executionIdentity ? { executionIdentity } : {}),operationPolicy,...(actor?{actor}:{}),
    ...(actor && !listenerExecution && !internalOrigin && !delegated && !taskId && caller?.senderType === 'user'
      ? { personalAuthOpenId: actor.credentialOpenId } : {}),
    ...(operation.execution === 'host-git' ? { gitHost: policy!.gitHost!.toLowerCase() } : {}),recheck,current:synchronousCheck})};
}

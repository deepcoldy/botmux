import { createHash } from 'node:crypto';
import type { AskQuestion, AskResult } from '../core/ask-types.js';
import type { DaemonSession } from '../core/types.js';
import type { BotConfig } from '../bot-registry.js';
import { usesLarkToolBinding } from '../core/lark-tool-binding.js';
import type { ProtectedToolObjectsRequest } from './protected-tool-objects.js';

// Config expresses intent; only the live worker report establishes isolation.
function runtimeSnapshot(ds: DaemonSession, policy: Pick<BotConfig, 'apiOnly'> | undefined): string | undefined {
  const init = ds.initConfig, report = ds.reportedIdentityModel;
  if (!init || !report || report.conflict || report.sandboxEngaged !== true
    || !['single', 'proven'].includes(report.model) || typeof report.loopbackShared !== 'boolean'
    || report.workerGeneration !== ds.workerGeneration || !ds.worker?.pid || report.workerPid !== ds.worker.pid
    || !Number.isFinite(report.reportedAt) || report.cliExecution && report.cliExecution.mode !== 'managed'
    || !(init.sandbox === true || init.sandbox === 'oncall')
    || init.chatId !== ds.chatId || init.sessionId !== ds.session.sessionId || init.larkAppId !== ds.larkAppId
    || ds.session.backendType && ds.session.backendType !== init.backendType) return undefined;
  const workflow = !!(init.workflowNodeSession || ds.session.workflowNode || init.env?.BOTMUX_WORKFLOW === '1');
  const facts = { ...init, apiOnly: policy?.apiOnly === true || init.apiOnly, headless: ds.session.headless,
    adoptMode: !!(init.adoptMode || ds.session.adoptedFrom || ds.adoptedFrom),
    existingAppServerEndpoint: ds.session.existingAppServerEndpoint ?? init.existingAppServerEndpoint };
  if (!usesLarkToolBinding(facts, undefined, workflow)) return undefined;
  return JSON.stringify([report, facts.backendType, facts.apiOnly, facts.headless, facts.adoptMode,
    facts.existingAppServerEndpoint, facts.larkToolBinding, init.sandbox, workflow]);
}

export interface ProtectedToolCaller {
  appId: string; sessionId: string; openId: string; unionId: string; turnId: string;
}
export interface ProtectedToolConfirmationRequest {
  action: 'check' | 'confirm' | ProtectedToolObjectsRequest['action']; resourceIdentity?: 'user' | 'bot'; caller: ProtectedToolCaller; deadlineMs: number;
  operationId?: string; revision?: { version: number; generationId: string };
  command?: string; method?: string; url?: string; body?: string; intentHash?: string;
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const callerKeys = ['appId', 'sessionId', 'openId', 'unionId', 'turnId'] as const;

export function captureProtectedToolAuthority(input: {
  session: DaemonSession | undefined; expectedAppId: string | null;
  getSession: () => DaemonSession | undefined;
  getPolicy: () => Pick<BotConfig, 'protectedResults' | 'sandbox' | 'larkToolBinding' | 'apiOnly'> | undefined;
  responseAlive: () => boolean;
}): { caller: ProtectedToolCaller; isCurrent: () => boolean } | undefined {
  const ds = input.session, origin = ds?.managedTurnOrigin, actor = origin?.trustedCaller;
  const policy = input.getPolicy();
  const protectedPolicy = () => {
    const current = input.getPolicy();
    return current?.protectedResults === true && (current.sandbox === true || current.sandbox === 'oncall')
      && current.larkToolBinding !== false;
  };
  if (!ds || ds.larkAppId !== input.expectedAppId || !origin?.turnId || !origin.capability || origin.provenanceIncomplete
    || !Number.isSafeInteger(ds.workerGeneration) || ds.workerGeneration! < 0
    || origin.identityTurnId && origin.identityTurnId !== origin.turnId
    || actor?.senderType !== 'user' || actor.source || actor.taskId || actor.taskContinuation || !actor.requestUserOpenId || !actor.requestUserUnionId
    || actor.requestLarkAppId !== ds.larkAppId || origin.callerOpenId !== actor.requestUserOpenId
    || !ds.chatId || !['group', 'p2p'].includes(ds.chatType)
    || ds.session.scope !== 'chat' && ds.session.scope !== 'thread'
    || ds.session.scope === 'thread' && !ds.session.rootMessageId
    || ds.session.status !== 'active' || !ds.worker || ds.worker.killed || ds.worker.exitCode !== null
    || !ds.worker.connected || ds.session.vcMeetingReceiver || ds.initConfig?.protectedResults !== true
    || ds.initConfig.sandboxWithholdBotSecret !== true || !protectedPolicy()) return undefined;
  const runtime = runtimeSnapshot(ds, policy);
  if (!runtime) return undefined;
  const worker = ds.worker, generation = ds.workerGeneration, originSnapshot = JSON.stringify(origin);
  const policySnapshot = JSON.stringify(policy), initConfig = ds.initConfig;
  const destination = () => JSON.stringify([ds.chatId, ds.chatType, ds.session.scope, ds.session.rootMessageId]);
  const destinationSnapshot = destination();
  const caller = Object.freeze({ appId: ds.larkAppId, sessionId: ds.session.sessionId, openId: actor.requestUserOpenId,
    unionId: actor.requestUserUnionId, turnId: origin.turnId });
  return { caller, isCurrent: () => input.responseAlive() && input.getSession() === ds
    && ds.session.status === 'active' && ds.worker === worker && !worker.killed && worker.exitCode === null
    && worker.connected && ds.workerGeneration === generation && ds.managedTurnOrigin === origin
    && JSON.stringify(ds.managedTurnOrigin) === originSnapshot && JSON.stringify(input.getPolicy()) === policySnapshot
    && runtimeSnapshot(ds, input.getPolicy()) === runtime
    && protectedPolicy() && ds.initConfig === initConfig && initConfig.protectedResults === true
    && initConfig.sandboxWithholdBotSecret === true && destination() === destinationSnapshot };
}

/** Host-derived actor and an in-process Ask result are the only authorities.
 * Neither a tool/model's accepted flag nor an OAuth token grants this action. */
export async function confirmProtectedToolRequest(request: ProtectedToolConfirmationRequest, context: {
  caller: ProtectedToolCaller; isCurrent: () => boolean; now?: () => number;
  ask: (questions: AskQuestion[], answererOpenId: string, timeoutMs: number) => Promise<AskResult>;
}): Promise<{ ok: true; allowed: boolean; operationId?: string; intentHash?: string }> {
  request = structuredClone(request);
  const deny = (): never => { throw new Error('protected_tool_current_actor_unverified'); };
  const now = context.now ?? Date.now;
  const check = () => {
    if (!request || !['check', 'confirm'].includes(request.action) || !request.caller
      || callerKeys.some(key => typeof context.caller[key] !== 'string' || !context.caller[key]
        || request.caller[key] !== context.caller[key]) || !context.isCurrent()
      || !Number.isSafeInteger(request.deadlineMs) || request.deadlineMs <= now() || request.deadlineMs > now() + 300_000) deny();
  };
  check();
  if (request.action === 'check') return { ok: true, allowed: true };
  if (!/^resource-op-[a-f0-9-]{36}$/.test(request.operationId ?? '')
    || !request.revision || !Number.isSafeInteger(request.revision.version) || request.revision.version < 1
    || typeof request.revision.generationId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(request.revision.generationId)
    || typeof request.command !== 'string' || !/^[A-Za-z0-9_+/-]{1,200}$/.test(request.command)
    || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method ?? '')
    || typeof request.url !== 'string' || typeof request.body !== 'string'
    || Buffer.byteLength(request.url) + Buffer.byteLength(request.body) > 8_000
    || request.intentHash !== hash(JSON.stringify([request.command, request.method, request.url, hash(request.body)]))) {
    throw new Error('protected_tool_confirmation_invalid');
  }
  if (request.resourceIdentity !== undefined && !['user', 'bot'].includes(request.resourceIdentity)) throw new Error('protected_tool_confirmation_invalid');
  // Literal JSON preserves the complete approved action. Never truncate it or
  // let untrusted content escape its code block and impersonate a host prompt.
  const literal = JSON.stringify({ command: request.command, method: request.method, url: request.url,
    body: request.body, resultRevision: request.revision,
    identity: request.resourceIdentity ?? 'user' }, null, 2)
    .replace(/`/g, '\\u0060').replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  const prompt = '是否批准下面这一次受保护工具操作？仅确认列出的身份、结果版本和完整请求；不批准其它操作，也不清除或重放任何未决操作。后续执行仍须通过工具自身的权限、资源绑定和防重放检查。\n\n```json\n' + literal + '\n```';
  // Bound the escaped presentation, not just the raw request. The normal Ask
  // renderer may shorten oversized questions; an exact-intent choice must fit
  // in full instead of authorizing an invisible suffix.
  if (Buffer.byteLength(prompt, 'utf8') > 8_000) throw new Error('protected_tool_confirmation_invalid');
  const result = await context.ask([{
    prompt,
    multiSelect: false, allowCustom: false,
    options: [{ key: 'allow', label: '批准本次操作' }, { key: 'deny', label: '不批准' }],
  }], context.caller.openId, Math.max(1, request.deadlineMs - now()));
  check();
  const allowed = result.kind === 'answered' && result.by === context.caller.openId
    && result.answers.length === 1 && result.answers[0]?.length === 1 && result.answers[0][0] === 'allow'
    && !result.timedOut && !result.comment && !result.customAnswers?.some(Boolean)
    && !result.notes?.some(Boolean) && !result.inputs?.some(Boolean);
  return { ok: true, allowed, operationId: request.operationId, intentHash: request.intentHash };
}

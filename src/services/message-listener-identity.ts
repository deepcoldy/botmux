import { createHash } from 'node:crypto';
import type { MessageListenerConfig } from '../bot-registry.js';
import { normalizeMessageListenerReplyMode } from './message-listener-reply-policy.js';
import { readDashboardPlatformActor, singleUnionId } from '../core/dashboard-platform-actor.js';

export const MESSAGE_LISTENER_CREATOR_HEADER = 'x-botmux-listener-creator-union-id';

/** The Dashboard signs this header after proving the platform tunnel peer. */
export function messageListenerWriteHeaders(req: {
  socket?: { remoteAddress?: string | null; remotePort?: number | null }; headers: Record<string, unknown>;
}, platformBound: boolean): Record<string, string> {
  const actor = readDashboardPlatformActor(req, platformBound);
  return { 'content-type': 'application/json', ...(actor.unionId ? { [MESSAGE_LISTENER_CREATOR_HEADER]: actor.unionId } : {}) };
}

/** Receiver-app identity certified by the host when a listener is saved. */
export interface MessageListenerCreator {
  larkAppId: string;
  openId: string;
  unionId?: string;
}

/** A listener's authority belongs to its exact input, never the whole session. */
export interface MessageListenerExecution {
  turnId: string;
  /** Exact chat that admitted this input. Optional only for pre-chat-binding
   * persisted rows; automatic continuation must reject a missing value. */
  chatId?: string;
  revision: string;
  groupRevision?: string;
}

export function normalizeMessageListenerGroupRevisions(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw).filter(([chatId, revision]) => chatId.startsWith('oc_')
    && typeof revision === 'string' && revision.length > 0 && revision.length <= 200);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function retargetMessageListenerExecution(turnId: string, execution?: MessageListenerExecution): MessageListenerExecution {
  return { ...execution, turnId, revision: execution?.revision ?? '' };
}

type ListenerExecutionSession = {
  messageListenerExecution?: MessageListenerExecution;
  messageListenerExecutions?: Record<string, MessageListenerExecution>;
};

/** Keep the currently executing binding while another listener input is queued. */
export function rememberMessageListenerExecution(session: ListenerExecutionSession, execution: MessageListenerExecution): void {
  const previous = session.messageListenerExecution;
  session.messageListenerExecutions = { ...session.messageListenerExecutions,
    ...(previous ? { [previous.turnId]: { ...previous } } : {}), [execution.turnId]: { ...execution } };
  session.messageListenerExecution = { ...execution };
}

export function messageListenerExecutionForTurn(session: ListenerExecutionSession, turnId: string): MessageListenerExecution | undefined {
  return session.messageListenerExecutions?.[turnId]
    ?? (session.messageListenerExecution?.turnId === turnId ? session.messageListenerExecution : undefined);
}

export function normalizeMessageListenerCreator(raw: unknown): MessageListenerCreator | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.larkAppId !== 'string' || !/^cli_[A-Za-z0-9_-]+$/.test(value.larkAppId)
    || typeof value.openId !== 'string' || !/^ou_[A-Za-z0-9_-]+$/.test(value.openId)) return undefined;
  if (value.unionId !== undefined && singleUnionId(value.unionId) !== value.unionId) return undefined;
  return { larkAppId: value.larkAppId, openId: value.openId,
    ...(typeof value.unionId === 'string' ? { unionId: value.unionId } : {}) };
}

/** Token-only management has the same owner attribution as scheduled tasks.
 * A platform person that cannot be resolved never falls back to that owner. */
export async function resolveMessageListenerCreator(input: {
  trustedHost: boolean; header: unknown; larkAppId: string; chatId: string; ownerOpenId?: string;
  resolveOpenId: (appId: string, unionId: string) => Promise<string | undefined>;
  resolveUnionId: (appId: string, openId: string) => Promise<string | undefined>;
  canOperate: (appId: string, chatId: string, openId: string, unionId?: string) => boolean;
}): Promise<MessageListenerCreator | undefined> {
  if (!input.trustedHost) return undefined;
  const unionId = singleUnionId(input.header);
  if (input.header !== undefined && !unionId) return undefined;
  const openId = unionId ? await input.resolveOpenId(input.larkAppId, unionId) : input.ownerOpenId;
  if (!openId || !input.canOperate(input.larkAppId, input.chatId, openId, unionId)) return undefined;
  const resolvedUnionId = unionId ?? await input.resolveUnionId(input.larkAppId, openId);
  if (!input.canOperate(input.larkAppId, input.chatId, openId, resolvedUnionId)) return undefined;
  return normalizeMessageListenerCreator({ larkAppId: input.larkAppId, openId, unionId: resolvedUnionId });
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]));
  return value;
}

/** Include behavior as well as the save generation, so local config edits revoke old runs. */
export function messageListenerExecutionRevision(listener: MessageListenerConfig): string {
  return createHash('sha256').update(JSON.stringify(canonical({
    enabled: listener.enabled, prompt: listener.prompt, name: listener.name ?? '',
    autoCloseAfterCompletion: listener.autoCloseAfterCompletion === true,
    replyCardTitle: listener.replyCardTitle ?? '', workingDir: listener.workingDir ?? '',
    senderPolicy: listener.senderPolicy ?? {}, contentPolicy: listener.contentPolicy ?? {},
    messagePolicy: { scope: 'top_level', includeMsgTypes: listener.messagePolicy?.includeMsgTypes ?? [] },
    replyMode: normalizeMessageListenerReplyMode(listener.replyPolicy?.mode),
    preflight: listener.preflight ?? {}, precheck: listener.precheck ?? {},
    creator: listener.creator, executionRevision: listener.executionRevision,
  }))).digest('hex');
}

export function bindMessageListenerExecution(turnId: string, listener: MessageListenerConfig, groupRevision?: string, chatId?: string): MessageListenerExecution {
  return { turnId, revision: messageListenerExecutionRevision(listener),
    ...(chatId ? { chatId } : {}), ...(groupRevision ? { groupRevision } : {}) };
}

export function resolveMessageListenerExecution(input: {
  execution?: MessageListenerExecution; turnId: string; larkAppId: string; listener?: MessageListenerConfig;
  groupRevision?: string;
}): { kind: 'none' } | { kind: 'unavailable' } | { kind: 'verified'; creator: MessageListenerCreator } {
  if (!input.execution || input.execution.turnId !== input.turnId) return { kind: 'none' };
  const listener = input.listener;
  const creator = normalizeMessageListenerCreator(listener?.creator);
  if (!listener?.enabled || !creator || creator.larkAppId !== input.larkAppId
    || input.execution.groupRevision !== input.groupRevision
    || input.execution.revision !== messageListenerExecutionRevision(listener)) return { kind: 'unavailable' };
  return { kind: 'verified', creator };
}

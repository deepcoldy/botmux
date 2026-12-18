/** Dashboard schedules of one managed connection. Scheduled turns never join
 * a chat route, poll its cards, relay to peers, or impersonate a chat user. */
import { createHash, randomUUID } from 'node:crypto';
import { bridgePostText } from '../../../../services/bridge-fallback-gate.js';
import { WecomDeliveryUncertainError, type WecomInboundMessage } from '../../protocol/types.js';
import type { WecomBridge } from '../bridge.js';
import { nativeCanApprove, nativeScope } from '../native-core.js';
import { splitWecomText, WECOM_PROACTIVE_MESSAGE_MAX_BYTES } from '../text-chunks.js';
import { recentGroupInput } from './prune.js';
import type { WecomBridgePolicy } from './types.js';

export interface ScheduleGroup {
  chatId: string;
  name: string;
  revision: string;
}

export interface ScheduleExecution {
  chatId: string;
  revision: string;
  prompt: string;
  runId: string;
  stillCurrent(): boolean;
  signal?: AbortSignal;
}

function groupRevision(bridge: WecomBridge, scope: string, policy: WecomBridgePolicy): string | undefined {
  const open = bridge.state.native?.openGroups?.[scope];
  const group = bridge.state.scheduleGroups?.[scope];
  // Older open groups already have their own persisted grant generation.
  if (Number.isSafeInteger(open)) return group?.revision ?? `grant:${open}`;
  if (group && policy.allowedUsers.some(id => nativeCanApprove(policy, id)
    && recentGroupInput(group.users[`user:${id}`], Date.now()))) {
    return group.revision;
  }
  return undefined;
}

/** Runs inside the authenticated inbound lane. The first save of this message
 * commits the evidence with its deduplication key. /revoke drops both the
 * public group grant and this independent evidence for restricted groups. */
export function observeScheduleGroup(bridge: WecomBridge, message: WecomInboundMessage): void {
  if (message.chatType !== 'group' || message.syntheticWorker || message.replyContext.topic || !message.replyContext.requestId
    || !bridge.options.coreIdentity || !bridge.options.connectionId || message.userId === bridge.options.botId) return;
  const policy = bridge.policy();
  if (!nativeCanApprove(policy, message.userId)) return;
  const scope = nativeScope(message);
  const groups = bridge.state.scheduleGroups ??= {};
  const revision = groupRevision(bridge, scope, policy);
  if (!groups[scope] || !revision) groups[scope] = { revision: revision ?? randomUUID(), users: {} };
  groups[scope].users[`user:${message.userId}`] = Date.now();
}

/** The platform supplies a group id, not its display name. A group must also
 * pass the same recent inbound check used by proactive peer hand-overs. */
function target(bridge: WecomBridge, chatId: string, policy: WecomBridgePolicy): ScheduleGroup | undefined {
  if (!chatId || !bridge.options.coreIdentity || !bridge.options.connectionId
    || bridge.halted || bridge.poisoned || !recentGroupInput(bridge.state.native?.seenGroups?.[chatId], Date.now())) {
    return undefined;
  }
  const scope = nativeScope({ chatType: 'group', conversationId: chatId });
  const grant = groupRevision(bridge, scope, policy);
  if (!grant) return undefined;
  const revision = createHash('sha256').update(JSON.stringify([
    bridge.options.connectionId, bridge.options.botId, bridge.options.coreIdentity, scope, grant,
  ])).digest('hex');
  return { chatId, name: chatId, revision };
}

export function scheduleGroups(bridge: WecomBridge): ScheduleGroup[] {
  try {
    const policy = bridge.policy();
    const groups: ScheduleGroup[] = [];
    for (const chatId of Object.keys(bridge.state.native?.seenGroups ?? {})) {
      const group = target(bridge, chatId, policy);
      if (group) groups.push(group);
    }
    return groups;
  } catch {
    return []; // Policy or connection identity no longer readable.
  }
}

class ScheduleError extends Error {
  constructor(code: 'group_unavailable' | 'cancelled' | 'execution_failed' | 'delivery_uncertain' | 'send_failed') {
    super(`wecom_schedule_${code}`);
  }
}

function waitForPoll(signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    }
    const timer = setTimeout(finish, 2_000);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

/** The scheduler durably claims the run before calling this once. Keep this
 * off the chat lane: a /revoke or a stop must be able to win during polling.
 * Acknowledged parts are never replayed, even after an uncertain final ACK. */
export async function executeSchedule(bridge: WecomBridge, input: ScheduleExecution): Promise<void> {
  const { core, transport } = bridge.options;
  const deadline = Date.now() + 30 * 60_000;
  function requireCurrent(): WecomBridgePolicy {
    if (input.signal?.aborted || bridge.halted || !input.stillCurrent()) throw new ScheduleError('cancelled');
    if (Date.now() >= deadline) throw new ScheduleError('execution_failed');
    try {
      const policy = bridge.policy();
      const group = target(bridge, input.chatId, policy);
      if (group && group.revision === input.revision) return policy;
    } catch { /* Reject unreadable or replaced configuration. */ }
    throw new ScheduleError('group_unavailable');
  }

  let sessionId: string | undefined;
  let triggerId: string | undefined;
  let terminal = false;
  let sent = false;
  try {
    const policy = requireCurrent();
    const role = policy.role?.content.trim();
    const response = await core.trigger({
      source: { type: 'schedule', connectorId: `wecom:${bridge.options.botId}`, requestId: input.runId },
      target: { kind: 'turn' },
      instruction: [
        role ? `<role context="team">\n${role}\n</role>` : '',
        input.prompt,
        '这是企业微信定时任务。只输出给群成员阅读的最终答复，网关将自动投递。不要自行发送消息或调用 botmux send、botmux ask。',
      ].filter(Boolean).join('\n\n'),
      envelope: { format: 'text', sourceName: '企业微信定时任务', trusted: false },
      presentation: { thinking: 'hidden', topicMessage: null },
      options: { asyncReturnSessionId: true, idempotencyKey: `wecom-schedule:${input.runId}` },
    });
    if (!response.ok || response.idempotent || !response.target?.sessionId || !response.triggerId) {
      throw new ScheduleError('execution_failed');
    }
    sessionId = response.target.sessionId;
    triggerId = response.triggerId;
    for (;;) {
      requireCurrent();
      const result = await core.result(sessionId, triggerId);
      const current = requireCurrent();
      if (!result.ok || (result.triggerId && result.triggerId !== triggerId)
        || (result.target?.sessionId && result.target.sessionId !== sessionId)) throw new ScheduleError('execution_failed');
      if (result.state === 'running') {
        await waitForPoll(input.signal);
        continue;
      }
      terminal = true;
      if (result.state !== 'completed' || result.absorbedIntoTurnId) throw new ScheduleError('execution_failed');
      const content = bridgePostText(result.output?.content ?? '', false);
      if (!content) throw new ScheduleError('execution_failed');
      const text = bridge.sanitize(content, current);
      const redacted = current.hideLocalAddresses === true;
      const root = current.workingDirectory;
      // Leave space for splitWecomText's numbered prefix.
      for (const part of splitWecomText(text, WECOM_PROACTIVE_MESSAGE_MAX_BYTES - 32)) {
        const latest = requireCurrent();
        // A stricter privacy policy cannot be applied to already split text.
        if (latest.hideLocalAddresses && (!redacted || root !== latest.workingDirectory)) {
          throw new ScheduleError('cancelled');
        }
        try {
          await transport.send(input.chatId, part);
        } catch (error) {
          throw new ScheduleError(error instanceof WecomDeliveryUncertainError ? 'delivery_uncertain' : 'send_failed');
        }
        sent = true;
      }
      return;
    }
  } catch (error) {
    if (sent) throw new ScheduleError('delivery_uncertain');
    if (error instanceof ScheduleError) throw error;
    throw new ScheduleError('execution_failed');
  } finally {
    if (sessionId && triggerId) {
      // A failed cleanup must not downgrade an acknowledged delivery.
      if (!terminal) {
        try { await core.interrupt(sessionId, triggerId); } catch { /* close below */ }
      }
      try { await core.close?.(sessionId); } catch { /* best effort */ }
    }
  }
}

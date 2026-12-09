import {
  DURABLE_INBOX_LANE_SESSION_CONTROL,
  type DurableInboxEvent,
  type DurableJson,
  type InboxClaim,
} from './durable-coordination.js';

export const DURABLE_LARK_SESSION_CONTROL_VERSION = 1 as const;

export type DurableLarkSessionControlAction =
  | 'close'
  | 'resume'
  | 'toggle_display'
  | 'handoff'
  | 'terminalize_orphan';
export type DurableLifecycleSessionControlAction = Extract<
  DurableLarkSessionControlAction,
  'close' | 'resume' | 'handoff' | 'terminalize_orphan'
>;
export type DurableSessionControlSource = 'lark-card' | 'lark-command' | 'trusted-host';

/** #2062: a display toggle is presentation-only and shares its Session's FIFO
 * with close/resume. Bound it so a click no replica can apply (no live owner,
 * owner gone mid-failover) gives the partition back after a few claims.
 * Lifecycle controls stay unbounded: they must eventually reach their owner. */
export const DURABLE_DISPLAY_CONTROL_MAX_ATTEMPTS = 3;

export function durableSessionControlMaxAttempts(
  control: { action: DurableLarkSessionControlAction },
): number | undefined {
  return control.action === 'toggle_display' ? DURABLE_DISPLAY_CONTROL_MAX_ATTEMPTS : undefined;
}

export interface DurableLarkSessionControlEnvelope {
  version: typeof DURABLE_LARK_SESSION_CONTROL_VERSION;
  type: 'botmux.lark.session-control';
  larkAppId: string;
  event: DurableJson;
}

export interface DurableLarkSessionControlClaim {
  /** 仅旧内存测试夹具允许缺省；正常解析出的 claim 始终携带来源。 */
  source?: DurableSessionControlSource;
  operationId: string;
  partitionKey: string;
  larkAppId: string;
  action: DurableLarkSessionControlAction;
  sessionId: string;
  rootId: string;
  operatorOpenId: string;
  cardMessageId: string;
  retiringOwnerId?: string;
  attempts: number;
  data: DurableJson;
}

interface DurableDirectSessionControlEnvelope {
  version: typeof DURABLE_LARK_SESSION_CONTROL_VERSION;
  type: 'botmux.session.control';
  source: Exclude<DurableSessionControlSource, 'lark-card'>;
  larkAppId: string;
  operationId: string;
  action: DurableLifecycleSessionControlAction;
  sessionId: string;
  rootId: string;
  operatorOpenId: string;
  cardMessageId: string;
  retiringOwnerId?: string;
}

const DURABLE_SESSION_CONTROL_ROOT_PREFIXES = [
  'om_',
  'oc_',
  'http_async_',
  'http_wait_',
  'headless_',
  'schedule-run:',
  'schedule-task:',
  'doc:',
] as const;

/**
 * 持久会话控制接受的会话锚点前缀：除飞书真实消息/群（`om_`、`oc_`）外，还覆盖无痕 HTTP/CLI
 * 虚拟会话（`http_async_`、`http_wait_`、`headless_`）、静默定时任务虚拟锚点
 * （`schedule-run:`、`schedule-task:`）与文档评论原生会话（`doc:`）。
 */
export function isDurableSessionControlRootId(rootId: string): boolean {
  return DURABLE_SESSION_CONTROL_ROOT_PREFIXES.some(
    prefix => rootId.startsWith(prefix) && rootId.length > prefix.length,
  );
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function bounded(value: unknown, name: string, maximum: number): string {
  if (typeof value !== 'string') throw new Error(`${name} must be text`);
  const normalized = value.trim();
  if (!normalized || normalized.length > maximum || /[\r\n\0]/.test(normalized)) {
    throw new Error(`${name} must contain bounded non-empty text`);
  }
  return normalized;
}

function jsonValue(value: unknown): DurableJson {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error('Lark session control event is not JSON-serializable');
  return JSON.parse(encoded) as DurableJson;
}

function rawCardFields(rawValue: unknown): {
  stableEventId: string;
  action: DurableLarkSessionControlAction;
  sessionId: string;
  rootId: string;
  operatorOpenId: string;
  cardMessageId: string;
} {
  const outer = record(rawValue);
  const inner = record(outer?.event) ?? outer;
  const header = record(outer?.header) ?? record(inner?.header);
  const action = record(inner?.action ?? outer?.action);
  const value = record(action?.value);
  const operator = record(inner?.operator ?? outer?.operator);
  const context = record(inner?.context ?? outer?.context);
  const stableEventId = bounded(
    outer?.event_id ?? outer?.uuid ?? header?.event_id ?? inner?.event_id,
    'Lark card event id',
    512,
  );
  const actionType = value?.action ?? action?.name ?? action?.option ?? action?.tag;
  if (actionType !== 'close' && actionType !== 'resume' && actionType !== 'toggle_display') {
    throw new Error('durable Lark session control action is unsupported');
  }
  if (actionType === 'toggle_display'
      && value?.target_display_mode !== 'hidden'
      && value?.target_display_mode !== 'screenshot') {
    throw new Error('durable display control requires an idempotent target mode');
  }
  const sessionId = bounded(value?.session_id, 'Lark card sessionId', 256);
  const rootId = bounded(value?.root_id, 'Lark card rootId', 512);
  const operatorOpenId = bounded(operator?.open_id, 'Lark card operatorOpenId', 256);
  const cardMessageId = bounded(
    context?.open_message_id ?? inner?.open_message_id ?? outer?.open_message_id,
    'Lark card messageId',
    256,
  );
  if (!operatorOpenId.startsWith('ou_') || !cardMessageId.startsWith('om_')) {
    throw new Error('durable Lark session control principal/card identity is invalid');
  }
  if (!isDurableSessionControlRootId(rootId)) {
    throw new Error('durable Lark session control root identity is invalid');
  }
  return {
    stableEventId,
    action: actionType,
    sessionId,
    rootId,
    operatorOpenId,
    cardMessageId,
  };
}

export function durableLarkSessionControlEventId(larkAppId: string, stableEventId: string): string {
  return `card.action.trigger:${bounded(larkAppId, 'larkAppId', 256)}:${bounded(stableEventId, 'eventId', 512)}`;
}

export function durableLarkSessionControlPartition(larkAppId: string, sessionId: string): string {
  return `${durableLarkSessionControlPartitionPrefix(larkAppId)}${bounded(sessionId, 'sessionId', 256)}`;
}

/** User-authorized card/command controls need their own FIFO so background
 * orphan reconciliation backoff cannot head-of-line block interactive controls. */
export function durableInteractiveSessionControlPartition(
  larkAppId: string,
  sessionId: string,
): string {
  return `${durableLarkSessionControlPartitionPrefix(larkAppId)}interactive:${bounded(sessionId, 'sessionId', 256)}`;
}

/** Background orphan proofs can back off for a long time. Keep their FIFO
 * partition separate from explicit card/command lifecycle controls so an
 * inconclusive proof never head-of-line blocks a later user-authorized close.
 * The canonical Session lease still serializes both partitions' mutations. */
export function durableRemoteOrphanControlPartition(larkAppId: string, sessionId: string): string {
  return `${durableLarkSessionControlPartitionPrefix(larkAppId)}orphan:${bounded(sessionId, 'sessionId', 256)}`;
}

/** Application-scoped fallback discovery prefix for controls whose prior
 * runtime owner disappeared during a rolling replacement. */
export function durableLarkSessionControlPartitionPrefix(larkAppId: string): string {
  return `lark-session-control:${bounded(larkAppId, 'larkAppId', 256)}:`;
}

/**
 * 持久化 close/resume 卡片动作。operationId 直接复用 Lark interaction event id；
 * 没有稳定 event id 的回调不得进入该路径，避免把两次真实点击误合并成一次。
 */
export function durableLarkSessionControlEvent(input: {
  larkAppId: string;
  eventId: string;
  partitionKey: string;
  data: unknown;
  now?: number;
}): DurableInboxEvent {
  const now = input.now ?? Date.now();
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new Error('durable session control timestamp is invalid');
  }
  const event: DurableInboxEvent = {
    eventId: bounded(input.eventId, 'eventId', 1_024),
    lane: DURABLE_INBOX_LANE_SESSION_CONTROL,
    partitionKey: bounded(input.partitionKey, 'partitionKey', 1_024),
    payload: {
      version: DURABLE_LARK_SESSION_CONTROL_VERSION,
      type: 'botmux.lark.session-control',
      larkAppId: bounded(input.larkAppId, 'larkAppId', 256),
      event: jsonValue(input.data),
    } satisfies DurableLarkSessionControlEnvelope as unknown as DurableJson,
    visibleAt: now,
    createdAt: now,
  };
  // 入口与 consumer 共用同一份严格解析，避免 ACK 前校验和持久化后校验漂移。
  parseDurableLarkSessionControlClaim({
    event,
    workerId: 'ingress-validation',
    claimEpoch: 1,
    claimUntil: now + 1,
    attempts: 1,
  });
  return event;
}

/**
 * 构造不是由卡片点击产生的持久化生命周期请求。
 *
 * `lark-command` 会在 control consumer 中按真人发送者重新鉴权；
 * `trusted-host` 只能在 daemon IPC HMAC 门禁之后创建，并使用非飞书审计主体。
 */
export function durableDirectSessionControlEvent(input: {
  source: Exclude<DurableSessionControlSource, 'lark-card'>;
  larkAppId: string;
  operationId: string;
  action: DurableLifecycleSessionControlAction;
  sessionId: string;
  rootId: string;
  operatorOpenId?: string;
  cardMessageId?: string;
  retiringOwnerId?: string;
  now?: number;
}): DurableInboxEvent {
  const now = input.now ?? Date.now();
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new Error('durable session control timestamp is invalid');
  }
  const larkAppId = bounded(input.larkAppId, 'larkAppId', 256);
  if (!larkAppId.startsWith('cli_')) {
    throw new Error('durable session control application is invalid');
  }
  const operationId = bounded(input.operationId, 'operationId', 1_024);
  const sessionId = bounded(input.sessionId, 'sessionId', 256);
  const rootId = bounded(input.rootId, 'rootId', 512);
  if (!isDurableSessionControlRootId(rootId)) {
    throw new Error('durable session control root identity is invalid');
  }
  const operatorOpenId = input.source === 'trusted-host'
    ? 'trusted-host'
    : bounded(input.operatorOpenId, 'operatorOpenId', 256);
  if (input.source === 'lark-command' && !operatorOpenId.startsWith('ou_')) {
    throw new Error('durable session control operator identity is invalid');
  }
  const cardMessageId = input.cardMessageId
    ? bounded(input.cardMessageId, 'cardMessageId', 256)
    : 'none';
  const retiringOwnerId = input.action === 'handoff'
    ? bounded(input.retiringOwnerId, 'retiringOwnerId', 256)
    : undefined;
  if ((input.action === 'handoff' || input.action === 'terminalize_orphan')
      && input.source !== 'trusted-host') {
    throw new Error(`durable ${input.action} requires a trusted host source`);
  }
  const payload: DurableDirectSessionControlEnvelope = {
    version: DURABLE_LARK_SESSION_CONTROL_VERSION,
    type: 'botmux.session.control',
    source: input.source,
    larkAppId,
    operationId,
    action: input.action,
    sessionId,
    rootId,
    operatorOpenId,
    cardMessageId,
    ...(retiringOwnerId ? { retiringOwnerId } : {}),
  };
  const event: DurableInboxEvent = {
    eventId: operationId,
    lane: DURABLE_INBOX_LANE_SESSION_CONTROL,
    partitionKey: input.action === 'terminalize_orphan'
      ? durableRemoteOrphanControlPartition(larkAppId, sessionId)
      : input.action === 'handoff'
        ? durableLarkSessionControlPartition(larkAppId, sessionId)
        : durableInteractiveSessionControlPartition(larkAppId, sessionId),
    payload: payload as unknown as DurableJson,
    visibleAt: now,
    createdAt: now,
  };
  parseDurableSessionControlClaim({
    event,
    workerId: 'ingress-validation',
    claimEpoch: 1,
    claimUntil: now + 1,
    attempts: 1,
  });
  return event;
}

/** 同时解析飞书卡片控制和已经鉴权的直接控制请求。 */
export function parseDurableSessionControlClaim(
  claim: InboxClaim,
): DurableLarkSessionControlClaim {
  const payload = record(claim.event.payload);
  if (payload?.type !== 'botmux.session.control') {
    return parseDurableLarkSessionControlClaim(claim);
  }
  if (claim.event.lane !== DURABLE_INBOX_LANE_SESSION_CONTROL
      || payload.version !== DURABLE_LARK_SESSION_CONTROL_VERSION) {
    throw new Error(`durable session control ${claim.event.eventId} has an invalid envelope`);
  }
  const source = payload.source;
  if (source !== 'lark-command' && source !== 'trusted-host') {
    throw new Error(`durable session control ${claim.event.eventId} has an invalid source`);
  }
  const larkAppId = bounded(payload.larkAppId, 'larkAppId', 256);
  const operationId = bounded(payload.operationId, 'operationId', 1_024);
  const action = payload.action;
  if (!larkAppId.startsWith('cli_')
      || (action !== 'close' && action !== 'resume' && action !== 'handoff'
        && action !== 'terminalize_orphan')) {
    throw new Error(`durable session control ${claim.event.eventId} has an invalid identity`);
  }
  const sessionId = bounded(payload.sessionId, 'sessionId', 256);
  const rootId = bounded(payload.rootId, 'rootId', 512);
  const operatorOpenId = bounded(payload.operatorOpenId, 'operatorOpenId', 256);
  const cardMessageId = bounded(payload.cardMessageId, 'cardMessageId', 256);
  const retiringOwnerId = action === 'handoff'
    ? bounded(payload.retiringOwnerId, 'retiringOwnerId', 256)
    : undefined;
  const ordinaryPartition = durableLarkSessionControlPartition(larkAppId, sessionId);
  // Rows persisted before control-class partition isolation remain valid
  // durable work. Accept their former Session partition until they settle;
  // newly constructed user and orphan controls use isolated partitions.
  const expectedPartitions = action === 'terminalize_orphan'
    ? [durableRemoteOrphanControlPartition(larkAppId, sessionId), ordinaryPartition]
    : action === 'close' || action === 'resume'
      ? [durableInteractiveSessionControlPartition(larkAppId, sessionId), ordinaryPartition]
      : [ordinaryPartition];
  if (!isDurableSessionControlRootId(rootId)
      || (source === 'lark-command' && !operatorOpenId.startsWith('ou_'))
      || (source === 'trusted-host' && operatorOpenId !== 'trusted-host')
      || ((action === 'handoff' || action === 'terminalize_orphan')
        && source !== 'trusted-host')
      || claim.event.eventId !== operationId
      || !expectedPartitions.includes(claim.event.partitionKey)) {
    throw new Error(`durable session control ${claim.event.eventId} has a mismatched identity`);
  }
  return {
    source,
    operationId,
    partitionKey: claim.event.partitionKey,
    larkAppId,
    action,
    sessionId,
    rootId,
    operatorOpenId,
    cardMessageId,
    ...(retiringOwnerId ? { retiringOwnerId } : {}),
    attempts: claim.attempts,
    data: payload as unknown as DurableJson,
  };
}

export function parseDurableLarkSessionControlClaim(
  claim: InboxClaim,
): DurableLarkSessionControlClaim {
  const payload = record(claim.event.payload);
  if (claim.event.lane !== DURABLE_INBOX_LANE_SESSION_CONTROL
      || payload?.version !== DURABLE_LARK_SESSION_CONTROL_VERSION
      || payload.type !== 'botmux.lark.session-control') {
    throw new Error(`durable session control ${claim.event.eventId} has an invalid envelope`);
  }
  const larkAppId = bounded(payload.larkAppId, 'larkAppId', 256);
  if (!larkAppId.startsWith('cli_')) {
    throw new Error(`durable session control ${claim.event.eventId} has an invalid application`);
  }
  const fields = rawCardFields(payload.event);
  const expectedEventId = durableLarkSessionControlEventId(larkAppId, fields.stableEventId);
  const expectedPartitions = [
    durableInteractiveSessionControlPartition(larkAppId, fields.sessionId),
    durableLarkSessionControlPartition(larkAppId, fields.sessionId),
  ];
  if (claim.event.eventId !== expectedEventId
      || !expectedPartitions.includes(claim.event.partitionKey)) {
    throw new Error(`durable session control ${claim.event.eventId} has a mismatched identity`);
  }
  return {
    source: 'lark-card',
    operationId: claim.event.eventId,
    partitionKey: claim.event.partitionKey,
    larkAppId,
    action: fields.action,
    sessionId: fields.sessionId,
    rootId: fields.rootId,
    operatorOpenId: fields.operatorOpenId,
    cardMessageId: fields.cardMessageId,
    attempts: claim.attempts,
    data: payload.event as DurableJson,
  };
}

/**
 * Same-host peer gateways: the server side of directory / fallback / result /
 * interrupt / mention requests from the other WeCom connections of this host,
 * and the client calls this gateway makes to a peer (directory lookup, a
 * quota-limit hand-over and its result; group mentions are sent from
 * bridge/mention-delivery.ts).
 *
 * Trust is the same-host rule of config/peer-trust.ts, judged again at every
 * step from both connections' current configuration files: before a request
 * is sent (by the source, standing in the target's place) and when it is
 * accepted, its result fetched or its turn interrupted (by the target).
 *
 * Functions here are WecomBridge methods: they run with `this` bound to the bridge
 * (the class in ../bridge.ts forwards to them), so they share its state and lane.
 */
import { type NativePeerRequest, peerRequestHash, requestNativePeer, wecomPeerControl } from '../native-peers.js';
import { recentGroupInput } from './prune.js';
import {
  readLocalWecomConnection,
  readLocalWecomConnections,
  wecomPeerAccepts,
  wecomPeerSide,
  type WecomPeerOperation,
} from '../../config/peer-trust.js';
import { wecomRoot } from '../../config/discovery.js';
import { nativeTaskAllowed, nativeReserve, type NativeCoreState } from '../native-core.js';
import { CoreRejectedError, isTurnSessionGone } from '../core-client.js';
import { WECOM_MENTION_CHAIN_BUDGET, WECOM_MENTION_TEXT_MAX, type WecomMentionRejection } from '../mention-relay.js';
import { messageKey } from './inbound.js';
import { turnRepository, wecomTurnEnvelope, wecomTurnRequest } from './turn-request.js';
import type { TriggerRequest, TriggerResponse } from '../../../../services/trigger-types.js';
import type { WecomInboundMessage } from '../../protocol/types.js';
import type { Task, WecomBridgePolicy } from './types.js';
import type { WecomBridge, WecomInflightMentionAdmission } from '../bridge.js';

/** The hand-over's peer no longer accepts this connection, or the record predates the current trust rule. */
export class WecomPeerAuthorityChangedError extends Error {
  constructor() {
    super('wecom_peer_authority_changed');
  }
}

const PEER_OPERATIONS: readonly string[] = ['directory', 'fallback', 'result', 'interrupt', 'mention'];

/** What this connection (the target) records of one hand-over a source asked for. */
type PeerReceipt = NonNullable<NativeCoreState['peerReceipts']>[string];

function selfId(bridge: WecomBridge): string {
  return bridge.options.connectionId ?? bridge.options.botId;
}

function root(bridge: WecomBridge): string {
  return bridge.options.peerRoot ?? wecomRoot();
}

/**
 * Whether `peerId` — another connection of this host — would accept `operation`
 * from this connection now. This connection asks nobody while its own
 * trustSameOwnerBots is switched off. Any failure (no such connection, an
 * unreadable configuration on either side) means no.
 */
export function peerAccepted(this: WecomBridge, peerId: string, operation: WecomPeerOperation): boolean {
  try {
    const own = this.policy();
    if (own.trustSameOwnerBots === false
      || (operation === 'mention' && own.botToBotMention !== true)) {
      return false;
    }
    const target = readLocalWecomConnection(peerId, root(this));
    return wecomPeerAccepts({
      target: target && wecomPeerSide(target),
      source: own,
      sameConnection: peerId === selfId(this),
      operation,
    });
  } catch {
    return false;
  }
}

/**
 * Whether the gateway of peer `peerId` is running now. A quota-limit hand-over
 * interrupts this connection's turn before it asks the peer, so it is not begun
 * towards a peer that is stopped: the turn goes on and its limit result reaches
 * the user as usual.
 */
export function peerOnline(this: WecomBridge, peerId: string, groupId?: string): boolean {
  try {
    wecomPeerControl(peerId, root(this), groupId);
    return true;
  } catch {
    return false;
  }
}

/** Configuration ids of the other WeCom connections configured on this host. */
export function localPeerIds(this: WecomBridge): string[] {
  try {
    return readLocalWecomConnections(root(this)).map(peer => peer.id).filter(id => id !== selfId(this));
  } catch {
    return [];
  }
}

/** This connection's display name — the name a peer's reply mentions it by — or undefined without one. */
export function selfDisplayName(this: WecomBridge): string | undefined {
  try {
    return readLocalWecomConnection(selfId(this), root(this))?.displayName?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Only name running peers with a recent input from this exact group. */
export function mentionablePeers(this: WecomBridge, groupId: string): Array<{ id: string; name: string }> {
  return this.mentionTargets().filter(peer => this.peerOnline(peer.id, groupId));
}

/**
 * The peers a group reply of this connection hands a mention over to, by
 * display name: the other connections of this host with a display name that
 * is not this connection's and no other connection's (an ambiguous name names
 * nobody), that accept a `mention` from this connection. Running or not: a
 * peer that is down (a restart) is asked again and the group told if it never
 * comes back (mention-delivery.ts). Whether a peer may post in the group is
 * the peer's to judge.
 */
export function mentionTargets(this: WecomBridge): Array<{ id: string; name: string }> {
  let connections: Array<{ id: string; config: { displayName?: string } }>;
  try {
    connections = readLocalWecomConnections(root(this));
  } catch {
    return [];
  }
  const me = selfId(this);
  const own = this.selfDisplayName();
  const uses = new Map<string, number>();
  for (const { config } of connections) {
    const name = config.displayName?.trim();
    if (name) {
      uses.set(name, (uses.get(name) ?? 0) + 1);
    }
  }
  return connections.flatMap(({ id, config }) => {
    const name = config.displayName?.trim();
    if (id === me || !name || name === own || uses.get(name) !== 1) {
      return [];
    }
    return this.peerAccepted(id, 'mention') ? [{ id, name }] : [];
  });
}

/** Send one request to a peer connection of this host. */
export function sendPeer(this: WecomBridge, peerId: string, body: NativePeerRequest): Promise<Record<string, unknown>> {
  const peerRoot = root(this);
  const control = body.operation === 'mention' ? wecomPeerControl(peerId, peerRoot, body.sourceChat) : undefined;
  return (this.options.peerRequest ?? requestNativePeer)(peerId, body, peerRoot, control);
}

export function peerBody(
  this: WecomBridge,
  peerId: string,
  message: WecomInboundMessage,
  operation: NativePeerRequest['operation'],
  requestId: string,
): NativePeerRequest {
  return {
    operation,
    sourceId: selfId(this),
    sourceBotId: this.options.botId,
    sourceUser: message.userId,
    sourceChat: message.conversationId,
    // 频道保留 topic 身份与帖子坐标：对端据此做 topic grant 鉴权和帖子隔离，
    // 不能降级成 group（否则目标 Bot 的 topic:<id> 授权会被判 denied）。
    chatType: message.chatType === 'single' ? 'single' : message.chatType === 'topic' ? 'topic' : 'group',
    ...(message.chatType === 'topic' && message.replyContext.topic
      ? { topic: { postId: message.replyContext.topic.postId, ...(message.replyContext.topic.replyId ? { replyId: message.replyContext.topic.replyId } : {}) } }
      : {}),
    requestId,
    trace: [selfId(this), peerId],
  };
}

/**
 * The instruction the backup connection runs a handed-over turn with. The
 * rebuild deliberately drops the source instruction (its delivery/role lines
 * are source-bot policy); only the user text is carried in the envelope. When
 * the source turn carried downloaded media, its `<attachments>` block names
 * paths in the SOURCE connection's bucket, which this connection's sandbox does
 * not grant and which are not transferred yet. Say so explicitly so the backup
 * model does not pretend to have seen the image/file; full cross-connection
 * transfer is a separate follow-up.
 */
export function peerFallbackInstruction(sourceInstruction: unknown): string {
  const base = '处理本机受控交接请求。结果仅返回源网关，由源网关投递；不要发送消息或使用飞书工具。';
  if (typeof sourceInstruction === 'string' && sourceInstruction.includes('<attachments')) {
    return `${base}源消息包含图片或文件，但这些附件保存在源 Bot 的附件目录、未转移到本备用 Bot，你无法读取；不要声称已查看其内容，请简要告知用户在原 Bot 重新发送该图片或文件。`;
  }
  return base;
}

/** Whether this connection (the target) accepts `operation` from `sourceId` under both current configurations. */
function sourceAccepted(bridge: WecomBridge, sourceId: string, sourceBotId: string, operation: WecomPeerOperation): boolean {
  const source = readLocalWecomConnection(sourceId, root(bridge));
  return !!source
    && source.botId === sourceBotId
    && (operation !== 'fallback' || source.native?.trustSameOwnerBots !== false)
    && wecomPeerAccepts({
      target: bridge.policy(),
      source: wecomPeerSide(source),
      sameConnection: sourceId === selfId(bridge),
      operation,
    });
}

/** Whether a peer request is well formed and addressed from its source to this connection (`me`). */
function peerRequestInScope(input: NativePeerRequest, me: string): boolean {
  return !!input
    && PEER_OPERATIONS.includes(input.operation)
    && typeof input.sourceId === 'string'
    && typeof input.sourceBotId === 'string'
    && typeof input.sourceUser === 'string'
    && !!input.sourceUser
    && input.sourceUser.length <= 256
    && typeof input.sourceChat === 'string'
    && !!input.sourceChat
    && input.sourceChat.length <= 256
    && (input.chatType === 'single' || input.chatType === 'group' || input.chatType === 'topic')
    && (input.chatType !== 'topic' || (!!input.topic && typeof input.topic.postId === 'string' && !!input.topic.postId))
    && Array.isArray(input.trace)
    && input.trace.length === 2
    && new Set(input.trace).size === 2
    && input.trace[0] === input.sourceId
    && input.trace[1] === me
    && typeof input.requestId === 'string'
    && input.requestId.length <= 128;
}

/** A peer request past the scope and trust checks, with what they established. */
interface TrustedPeerRequest {
  input: NativePeerRequest;
  /** This connection's id. */
  me: string;
  /** The policy the request was judged under. */
  policy: WecomBridgePolicy;
  /** The request as a message from the source's user in the source's conversation. */
  message: WecomInboundMessage;
}

export async function receivePeer(this: WecomBridge, input: NativePeerRequest): Promise<Record<string, unknown>> {
  if (this.halted || this.poisoned) {
    throw new Error('wecom_gateway_unavailable');
  }
  const me = selfId(this);
  if (!peerRequestInScope(input, me)) {
    throw new Error('wecom_peer_scope_invalid');
  }
  if (!sourceAccepted(this, input.sourceId, input.sourceBotId, input.operation)) {
    throw new Error('wecom_peer_untrusted');
  }
  if (input.operation === 'mention') {
    return acceptMention(this, input);
  }
  const p = this.policy();
  // The connections of one enterprise see the same user and conversation ids.
  const message: WecomInboundMessage = {
    messageId: input.requestId,
    userId: input.sourceUser,
    conversationId: input.sourceChat,
    chatType: input.chatType,
    text: '',
    ...(input.chatType === 'topic' && input.topic
      ? {
          topicPostId: input.topic.postId,
          ...(input.topic.replyId ? { topicReplyId: input.topic.replyId } : {}),
          replyContext: { requestId: input.requestId, topic: { topicId: input.sourceChat, postId: input.topic.postId, ...(input.topic.replyId ? { replyId: input.topic.replyId } : {}) } },
        }
      : { replyContext: { requestId: input.requestId } }),
    attachments: [],
  };
  const prior = this.state.native!.peerReceipts?.[input.requestId];
  if (input.operation === 'result' && prior?.status === 'revoked' && matchesFallback(input, prior)) {
    return { ok: false, error: 'wecom_peer_authority_changed' };
  }
  const receiptMode = input.operation === 'result'
    || input.operation === 'interrupt'
    || !!prior;
  if (receiptMode
    ? !nativeTaskAllowed(this.state.native!, p, message, `peer:${input.requestId}`, Date.now())
    : this.capability(message) === 'denied') {
    // Release the source's conversation without returning any content, even
    // when it polls before the target's next cleanup tick.
    if (input.operation === 'result' && prior?.status === 'accepted' && matchesFallback(input, prior)) {
      revokeFallback(this, prior);
      return { ok: false, error: 'wecom_peer_authority_changed' };
    }
    throw new Error('wecom_peer_target_acl');
  }
  if (input.operation === 'directory') {
    const route = this.routeForMessage(message);
    const selected = this.state.native!.selectedRepos[route];
    return { ok: true, directory: selected?.directory ?? p.workingDirectory, anchor: message.conversationId };
  }
  const request: TrustedPeerRequest = { input, me, policy: p, message };
  const receipts = this.state.native!.peerReceipts ??= {};
  if (input.operation === 'result' || input.operation === 'interrupt') {
    return answerFromReceipt(this, request, prior);
  }
  return acceptFallback(this, request, receipts, prior);
}

function sameFallbackSource(input: NativePeerRequest, prior: PeerReceipt): boolean {
  const scope = prior.fallback;
  return !prior.operation && prior.sourceId === input.sourceId && prior.sourceUser === input.sourceUser
    && (!scope || (scope.sourceBotId === input.sourceBotId && scope.chatType === input.chatType && scope.sourceChat === input.sourceChat));
}

function matchesFallback(input: NativePeerRequest, prior: PeerReceipt): prior is PeerReceipt & { sessionId: string; triggerId: string } {
  return sameFallbackSource(input, prior) && !!prior.sessionId && !!prior.triggerId
    && input.sessionId === prior.sessionId && input.triggerId === prior.triggerId;
}

/** `result` / `interrupt`: the turn of the source's accepted hand-over, named exactly as its receipt has it. */
async function answerFromReceipt(
  bridge: WecomBridge,
  { input, message }: TrustedPeerRequest,
  prior: PeerReceipt | undefined,
): Promise<Record<string, unknown>> {
  if (!prior || prior.status !== 'accepted' || !matchesFallback(input, prior)) {
    throw new Error('wecom_peer_receipt_mismatch');
  }
  if (input.operation === 'interrupt') {
    // A source revoking its own grant will not poll or ask a second time.
    // Keep result access for an ordinary /stop while retrying its interrupt.
    await beginFallbackInterrupt(bridge, prior, 'requested');
    return { ok: true };
  }
  const response = await bridge.options.core.result(prior.sessionId, prior.triggerId);
  // The result call can take long: judge again under the configuration as it is now.
  if (bridge.state.native!.peerReceipts?.[input.requestId] !== prior || prior.status !== 'accepted') {
    throw new WecomPeerAuthorityChangedError();
  }
  const finished = response.state && response.state !== 'running' && !prior.finished;
  if (finished) {
    delete prior.interruptPending;
    prior.finished = true;
  }
  let allowed = false;
  try {
    allowed = sourceAccepted(bridge, input.sourceId, input.sourceBotId, 'result')
      && nativeTaskAllowed(bridge.state.native!, bridge.policy(), message, `peer:${input.requestId}`, Date.now());
  } catch { /* an unreadable policy denies access */ }
  if (!allowed) {
    // A temporary loss observed now must survive a policy restore before
    // the source's next poll, even if this result was already terminal.
    revokeFallback(bridge, prior);
    throw new WecomPeerAuthorityChangedError();
  }
  if (finished) bridge.save();
  return response as unknown as Record<string, unknown>;
}

function revokeFallback(bridge: WecomBridge, receipt: PeerReceipt): void {
  receipt.status = 'revoked';
  if (!receipt.finished) receipt.interruptPending = true;
  bridge.save();
}

function fallbackAllowed(bridge: WecomBridge, id: string, receipt: PeerReceipt): boolean {
  const state = bridge.state.native!;
  const key = `peer:${id}`;
  const scope = receipt.fallback;
  if (!scope) {
    // Older receipts lack chat metadata. Their group grant still names the
    // exact scope and generation, so a close is detectable after an upgrade.
    const admission = state.receipts[key];
    return !admission?.grant.startsWith('group:') || state.openGroups?.[admission.grant] === admission.revision;
  }
  try {
    return sourceAccepted(bridge, receipt.sourceId, scope.sourceBotId, 'fallback')
      && nativeTaskAllowed(state, bridge.policy(), {
        userId: receipt.sourceUser, chatType: scope.chatType, conversationId: scope.sourceChat,
      }, key, Date.now());
  } catch {
    return false;
  }
}

// receivePeer runs outside the tick lane. Keep an in-flight interrupt exclusive
// and back off transient failures without delaying a new gateway after restart.
const interruptAfter = new WeakMap<PeerReceipt, number>();

/** Persist the retry first, but never let a failed write strand a known live turn. */
async function beginFallbackInterrupt(bridge: WecomBridge, receipt: PeerReceipt, mode: 'cleanup' | 'requested'): Promise<void> {
  try {
    if (!receipt.finished) {
      receipt.interruptPending = true;
      bridge.save();
    }
  } finally {
    await interruptFallback(bridge, receipt, mode);
  }
}

async function interruptFallback(bridge: WecomBridge, receipt: PeerReceipt, mode: 'cleanup' | 'requested' = 'cleanup'): Promise<void> {
  if (!receipt.sessionId || !receipt.triggerId) return;
  if ((interruptAfter.get(receipt) ?? 0) > Date.now()) {
    if (mode === 'requested') throw new Error('wecom_peer_interrupt_pending');
    return;
  }
  interruptAfter.set(receipt, Infinity);
  try {
    await bridge.options.core.interrupt(receipt.sessionId, receipt.triggerId);
  } catch (error) {
    // A transfer may also return 409. Only a confirmed terminal or missing
    // turn ends cleanup. Never substitute a session-wide interrupt.
    const gone = isTurnSessionGone(error) || (error instanceof CoreRejectedError &&
      ((error.status === 404 && error.errorCode === 'bad_request')
        || (error.status === 409 && (error.error === 'async trigger is already terminal'
          || error.error === 'async trigger completed before interrupt was recorded'))));
    if (mode === 'requested' || !gone) {
      interruptAfter.set(receipt, Date.now() + 5000);
      // The first intent write may have failed just before this attempt.
      if (bridge.poisoned) bridge.save();
      if (mode === 'requested') throw error;
      return;
    }
  }
  interruptAfter.delete(receipt);
  delete receipt.interruptPending;
  receipt.finished = true;
  bridge.save();
}

/** A target owns cleanup even if the source disappeared or can no longer call it. */
export async function cleanupFallbacks(bridge: WecomBridge): Promise<void> {
  const state = bridge.state.native!;
  for (const [id, receipt] of Object.entries(state.peerReceipts ?? {})) {
    if (bridge.halted) return;
    if (receipt.operation || receipt.finished) continue;
    if (receipt.status === 'accepted' && !fallbackAllowed(bridge, id, receipt)) {
      revokeFallback(bridge, receipt);
    }
    if (receipt.interruptPending) await interruptFallback(bridge, receipt);
  }
}

/**
 * `fallback`: take over the source's turn. A replay of the same request answers
 * from its receipt; a new one reserves quota, saves a pending receipt, and only
 * then asks the core.
 */
async function acceptFallback(
  bridge: WecomBridge,
  { input, me, policy: p, message }: TrustedPeerRequest,
  receipts: Record<string, PeerReceipt>,
  prior: PeerReceipt | undefined,
): Promise<Record<string, unknown>> {
  if (!input.request || typeof input.request !== 'object') {
    throw new Error('wecom_peer_operation_invalid');
  }
  const raw = input.request as TriggerRequest;
  const hash = peerRequestHash(input.request);
  if (prior) {
    if (prior.hash !== hash || !sameFallbackSource(input, prior)) {
      throw new Error('wecom_peer_request_conflict');
    }
    if (prior.status === 'accepted') {
      return { ok: true, target: { kind: 'turn', sessionId: prior.sessionId }, triggerId: prior.triggerId };
    }
    throw new Error('wecom_peer_dispatch_uncertain');
  }
  if (!raw.envelope || typeof raw.envelope.rawText !== 'string' || raw.envelope.rawText.length > 100000) {
    throw new Error('wecom_peer_request_invalid');
  }
  const request: TriggerRequest = {
    source: { type: 'webhook', connectorId: `wecom-peer:${me}`, requestId: input.requestId },
    target: { kind: 'turn' },
    envelope: { format: 'text', sourceName: '本机显式授权交接', trusted: false, rawText: raw.envelope.rawText },
    payloadTrusted: true,
    instruction: peerFallbackInstruction(raw.instruction),
    presentation: { thinking: 'hidden', topicMessage: null },
    options: { asyncReturnSessionId: true, idempotencyKey: input.requestId },
  };
  if (!nativeReserve(bridge.state.native!, p, message, `peer:${input.requestId}`, Date.now())) {
    throw new Error('wecom_peer_quota');
  }
  receipts[input.requestId] = {
    hash,
    sourceId: input.sourceId,
    sourceUser: input.sourceUser,
    fallback: { sourceBotId: input.sourceBotId, chatType: input.chatType, sourceChat: input.sourceChat },
    status: 'pending',
    request,
  };
  bridge.state.native!.peerReceipts = receipts;
  bridge.save();
  let response: TriggerResponse;
  try {
    response = await bridge.options.core.trigger(request);
    if (!response.ok || !response.target?.sessionId || !response.triggerId) {
      throw new Error();
    }
  } catch {
    receipts[input.requestId].status = 'uncertain';
    bridge.save();
    throw new Error('wecom_peer_dispatch_uncertain');
  }
  const receipt = receipts[input.requestId];
  receipt.sessionId = response.target.sessionId;
  receipt.triggerId = response.triggerId;
  // A /revoke and even a new /grant can run while trigger is outstanding.
  // Check the original admission, not just whether this user could start now.
  try {
    if (bridge.halted || bridge.poisoned || !fallbackAllowed(bridge, input.requestId, receipt)) {
      throw new WecomPeerAuthorityChangedError();
    }
    receipt.status = 'accepted';
    bridge.save();
  } catch (error) {
    receipt.status = 'cancelled';
    await beginFallbackInterrupt(bridge, receipt, 'cleanup');
    throw error;
  }
  return response as unknown as Record<string, unknown>;
}

/** A refusal of a group hand-over: definite, told in the group by the source. */
const refuseMention = (reason: WecomMentionRejection): Record<string, unknown> => ({ ok: false, reason });

/**
 * `mention`: a trusted peer's group reply mentioned this bot. Taken as a new
 * task of the person who started the chain, in that group, unless the request
 * is malformed (thrown) or definitely refused (`{ ok: false, reason }`):
 *
 *  - the chain has no budget left for it;
 *  - nobody has written to this bot in the group (it could not post there);
 *  - this bot does not let that person talk (its own allowed users and quota:
 *    trust between the bots carries no permission);
 *  - that person's conversation here is busy (a task in progress, or paused);
 *  - its repository selection no longer holds.
 *
 * The receipt and the task are saved together; a replay of the same request
 * answers from the receipt. The task has no platform callback to answer on,
 * so its answer is posted as proactive messages.
 */
async function acceptMention(bridge: WecomBridge, input: NativePeerRequest): Promise<Record<string, unknown>> {
  const mention = input.mention;
  if (input.chatType !== 'group'
    || !mention
    || typeof mention !== 'object'
    || typeof mention.text !== 'string'
    || !mention.text.trim()
    || mention.text.length > WECOM_MENTION_TEXT_MAX
    || typeof mention.chainId !== 'string'
    || !/^[\w-]{1,128}$/.test(mention.chainId)
    || !Number.isSafeInteger(mention.budget)
    || (mention.kind !== undefined && mention.kind !== 'mention' && mention.kind !== 'reply')) {
    throw new Error('wecom_peer_request_invalid');
  }
  const kind = mention.kind ?? 'mention';
  const native = bridge.state.native!;
  const hash = peerRequestHash({ text: mention.text, chainId: mention.chainId, budget: mention.budget, kind, sourceChat: input.sourceChat });
  const prior = native.peerReceipts?.[input.requestId];
  if (prior) {
    if (prior.operation !== 'mention' || prior.hash !== hash || prior.sourceId !== input.sourceId || prior.sourceUser !== input.sourceUser) {
      throw new Error('wecom_peer_request_conflict');
    }
    // A durable cancellation is terminal for every replay (lost response, retry, restart).
    if (prior.status === 'cancelled') {
      return refuseMention('cancelled');
    }
    return { ok: true, accepted: true };
  }
  // A second copy while the first is still being taken: the source asks again later.
  if (bridge.mentionAdmissions.has(input.requestId)) {
    throw new Error('wecom_peer_dispatch_uncertain');
  }
  if (mention.budget < 0 || mention.budget >= WECOM_MENTION_CHAIN_BUDGET) {
    return refuseMention('chain_limit');
  }
  const message: WecomInboundMessage = {
    messageId: input.requestId,
    userId: input.sourceUser,
    conversationId: input.sourceChat,
    chatType: 'group',
    text: mention.text,
    replyContext: { requestId: input.requestId },
    attachments: [],
  };
  const route = bridge.routeForMessage(message);
  const key = messageKey(bridge, message);
  const sessionId = bridge.state.routes[route];
  /** What refuses the hand-over now, judged again after every await. */
  const refusal = (): WecomMentionRejection | undefined => {
    if (!recentGroupInput(bridge.state.native!.seenGroups?.[input.sourceChat], Date.now())) {
      return 'not_in_group';
    }
    if (bridge.capability(message) === 'denied') {
      return 'denied';
    }
    const current = bridge.state.routes[route];
    if (current !== sessionId
      || (current && bridge.state.sessionLocks?.[current])
      || Object.values(bridge.state.tasks).some(task => task.route === route && !task.delivered)) {
      return 'busy';
    }
    return undefined;
  };
  const early = refusal();
  if (early) {
    return refuseMention(early);
  }
  // A `/stop` for this chat+user may arrive while the repository lookup is
  // awaited and the task does not exist yet: the stop fast path marks this
  // entry (bridge/inbound.ts stopBesideTheLane), and the post-wait section
  // cancels instead of writing the task. Nothing between that check and the
  // task write awaits, so a marked admission never becomes a task.
  const admission: WecomInflightMentionAdmission = {
    userId: message.userId,
    chatType: message.chatType,
    conversationId: message.conversationId,
    receipt: { hash, sourceId: input.sourceId, sourceUser: input.sourceUser },
  };
  bridge.mentionAdmissions.set(input.requestId, admission);
  try {
    const policy = bridge.policy();
    const repository = await turnRepository.call(bridge, { route, message, key, policy, sessionId });
    if (bridge.halted || bridge.poisoned) {
      throw new Error('wecom_gateway_unavailable');
    }
    if (admission.stopKey) {
      // The initiator stopped this conversation while we waited. The stop
      // fast path already saved the request id's terminal `cancelled` receipt
      // (so a lost response, a retry or a restart replays the same refusal);
      // written here too only if it is somehow missing.
      (native.peerReceipts ??= {})[input.requestId] ??= {
        hash,
        sourceId: input.sourceId,
        sourceUser: input.sourceUser,
        status: 'cancelled',
        operation: 'mention',
        at: Date.now(),
        cancelledByStopKey: admission.stopKey,
      };
      bridge.save();
      return refuseMention('cancelled');
    }
    if (!sourceAccepted(bridge, input.sourceId, input.sourceBotId, 'mention')) {
      throw new Error('wecom_peer_untrusted');
    }
    if ('refusal' in repository) {
      bridge.save();
      return refuseMention('repository');
    }
    const late = refusal();
    if (late) {
      return refuseMention(late);
    }
    const now = Date.now();
    if (!nativeReserve(native, bridge.policy(), message, key, now)) {
      return refuseMention('denied');
    }
    const sourceName = readLocalWecomConnection(input.sourceId, root(bridge))?.displayName?.trim() || '同机机器人';
    // The answer to a mention goes back only if this bot may hand over to the
    // source (trust both ways, a unique display name): the turn is told so.
    const noReturn = kind === 'mention' && !bridge.mentionTargets().some(peer => peer.id === input.sourceId);
    const current = bridge.policy();
    const header = kind === 'reply'
      ? `[同机机器人「${sourceName}」在群里回复了你对它的 @；这次协作由企业微信用户 ${input.sourceUser} 发起]`
      : `[同机机器人「${sourceName}」在群里 @ 了你；这次协作由企业微信用户 ${input.sourceUser} 发起]`;
    const frozen = wecomTurnRequest.call(bridge, {
      message,
      key,
      envelope: wecomTurnEnvelope(current.senderTag === false ? mention.text : `${header}\n${mention.text}`),
      policy: current,
      sessionId,
      selected: repository.selected,
      relay: { sourceName, kind, ...(noReturn ? { noReturn: true as const } : {}) },
    });
    bridge.state.tasks[key] = {
      message,
      route,
      request: frozen.request,
      streamId: key,
      createdAt: now,
      model: frozen.model,
      // No platform callback to open a stream on: the answer goes out as proactive messages.
      admissionNotice: 'none',
      proactive: true,
      workingDirectory: frozen.workingDirectory,
      relay: {
        sourceId: input.sourceId,
        sourceName,
        requestId: input.requestId,
        chainId: mention.chainId,
        budget: mention.budget,
        kind,
        ...(noReturn ? { noReturn: true as const } : {}),
      },
    };
    (native.peerReceipts ??= {})[input.requestId] = {
      hash,
      sourceId: input.sourceId,
      sourceUser: input.sourceUser,
      status: 'accepted',
      operation: 'mention',
      taskKey: key,
      at: now,
    };
    bridge.save();
    bridge.admission('accepted', message);
    return { ok: true, accepted: true };
  } finally {
    bridge.mentionAdmissions.delete(input.requestId);
  }
}

export async function peerCall(
  this: WecomBridge,
  task: Task,
  operation: 'result' | 'interrupt',
): Promise<TriggerResponse> {
  const peer = task.peer!;
  // A record of an earlier version (trust epochs) cannot be judged by the current rule.
  if (peer.epoch !== undefined || peer.targetEpoch !== undefined || !this.peerAccepted(peer.id, operation)) {
    throw new WecomPeerAuthorityChangedError();
  }
  const response = await this.sendPeer(peer.id, {
    ...this.peerBody(peer.id, task.message, operation, peer.requestId),
    sessionId: peer.sessionId,
    triggerId: peer.triggerId,
  }) as unknown as TriggerResponse;
  if (!this.peerAccepted(peer.id, operation) || (!response.ok && response.error === 'wecom_peer_authority_changed')) {
    throw new WecomPeerAuthorityChangedError();
  }
  if (task.revoked || !this.taskAllowed(task)) {
    throw new Error('wecom_peer_authority_changed');
  }
  // Only a lane-confirmed/host stop may rewrite the peer's real result as
  // interrupted. A speculative pending stop must preserve the peer response
  // (e.g. still running): synthesizing interrupted here persists a terminal
  // "任务已停止。" that a later denied /stop cannot roll back for a dispatched
  // peer task.
  return this.isTaskStopAuthoritative(task) && operation === 'result' ? { ok: true, state: 'interrupted' } : response;
}

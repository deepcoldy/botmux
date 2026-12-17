/**
 * The source side of group mentions between same-host bots (mention-relay.ts):
 * which peers a settled group reply mentioned and the budget each carries on
 * (saved with the reply's result), then — once the answer is delivered — the
 * hand-over of each to its peer, and a line in the group for every peer that
 * did not take it.
 *
 * Functions here take the bridge as their first argument and run on its lane,
 * inside the tick.
 */
import {
  findWecomMentions,
  splitWecomMentionBudget,
  wecomMentionNotice,
  WECOM_MENTION_BUSY_RETRY_DELAYS_MS,
  WECOM_MENTION_CHAIN_BUDGET,
  WECOM_MENTION_DEADLINE_MS,
  WECOM_MENTION_PEER_REASONS,
  WECOM_MENTION_RETRY_DELAYS_MS,
  WECOM_MENTION_TEXT_MAX,
  type WecomMentionKind,
  type WecomMentionRejection,
} from '../mention-relay.js';
import { recordThenSend } from './outbox.js';
import type { WecomBridge } from '../bridge.js';
import type { Task, WecomMentionIntent } from './types.js';

/**
 * The peers a settled group reply goes to, recorded on the task (the caller
 * saves it with the result): first — for the answer to a peer's mention — that
 * peer, as a `reply`; then the peers the reply mentions. The task's budget —
 * the full one for a person's message, what a hand-over carried otherwise — is
 * split among them; the peers past it are refused (`chain_limit`) here and
 * told later. Nothing for a private conversation or a task already planned.
 * Whether the task may still hand over (stopped, revoked, access lost) is
 * judged right before each hand-over (relayMentions), which also covers a
 * stop after the result.
 */
export function planMentions(bridge: WecomBridge, task: Task): void {
  if (task.message.chatType !== 'group' || task.mentions) {
    return;
  }
  const peers = bridge.mentionTargets();
  const targets: Array<{ id: string; name: string; kind: WecomMentionKind; gone?: true }> = [];
  if (task.relay && (task.relay.kind ?? 'mention') === 'mention' && !task.relay.noReturn) {
    // The turn was told its answer goes back: if the source can no longer be
    // handed over to (trust or its name changed since), the group is told.
    const source = peers.find(peer => peer.id === task.relay!.sourceId);
    targets.push(source ? { ...source, kind: 'reply' } : { id: task.relay.sourceId, name: task.relay.sourceName, kind: 'reply', gone: true });
  }
  for (const name of findWecomMentions(task.result ?? '', peers.map(peer => peer.name), bridge.selfDisplayName())) {
    const peer = peers.find(candidate => candidate.name === name)!;
    if (!targets.some(target => target.id === peer.id)) {
      targets.push({ ...peer, kind: 'mention' });
    }
  }
  if (!targets.length) {
    return;
  }
  const budget = task.relay?.budget ?? WECOM_MENTION_CHAIN_BUDGET;
  const chainId = task.relay?.chainId ?? `chain_${task.streamId.slice(0, 24)}`;
  // A reply that can no longer go back takes no share of the budget.
  const shares = splitWecomMentionBudget(budget, targets.filter(target => !target.gone).length);
  let live = 0;
  task.mentions = targets.map((target, index): WecomMentionIntent => {
    const base = {
      peerId: target.id,
      name: target.name,
      requestId: `mention_${task.streamId.slice(0, 40)}_${index}`,
      chainId,
      attempts: 0,
      ...(target.kind === 'reply' ? { kind: 'reply' as const } : {}),
    };
    if (target.gone) {
      return { ...base, budget: 0, status: 'rejected', reason: 'unavailable' };
    }
    const share = live++;
    return share < shares.length
      ? { ...base, budget: shares[share], status: 'pending' }
      : { ...base, budget: 0, status: 'rejected', reason: 'chain_limit' };
  });
}

/** The final state of a hand-over that will not be taken. */
function settle(intent: WecomMentionIntent, status: 'rejected' | 'failed', reason: WecomMentionRejection): void {
  intent.status = status;
  intent.reason = reason;
  delete intent.nextAttemptAt;
  if (reason === 'cancelled') {
    intent.noticeSent = true;
  }
}

/**
 * Hand a delivered task's pending mentions over, each due one by its own fixed
 * request id: a peer's answer settles it (taken, or refused for a reason told
 * in the group); no answer is retried after the next wait, and gives up after
 * the last. A task that lost access, was stopped or revoked hands nothing over.
 * Then the group is told about the peers that did not take theirs.
 */
export async function relayMentions(bridge: WecomBridge, task: Task): Promise<void> {
  const mentions = task.mentions;
  if (!mentions?.length || !task.delivered) {
    return;
  }
  for (const intent of mentions) {
    if (bridge.halted) {
      return;
    }
    if (intent.status !== 'pending' || (intent.nextAttemptAt ?? 0) > Date.now()) {
      continue;
    }
    if (task.revoked || !bridge.taskAllowed(task)) {
      settle(intent, 'rejected', 'cancelled');
      bridge.save();
      continue;
    }
    if (bridge.isTaskStopAuthoritative(task)) {
      // Only a lane-confirmed/host stop may permanently cancel the intent.
      settle(intent, 'rejected', 'cancelled');
      bridge.save();
      continue;
    }
    if (bridge.isTaskStopPending(task)) {
      // Speculative stop awaiting lane decision: keep the intent pending so a
      // denied /stop still delivers the mention on a later tick.
      continue;
    }
    if (!bridge.peerAccepted(intent.peerId, 'mention')) {
      if (intent.uncertain) settle(intent, 'failed', 'uncertain');
      else settle(intent, 'rejected', 'unavailable');
      bridge.save();
      continue;
    }
    // Every attempt is counted (and saved) before its request, so one cut short
    // by a restart counts too: past the last, no request is sent again — and
    // that last one may have reached the peer.
    if (intent.attempts > WECOM_MENTION_RETRY_DELAYS_MS.length) {
      settle(intent, 'failed', 'uncertain');
      bridge.save();
      continue;
    }
    // A hand-over the source could not make in time (it was down) is given up.
    if (intent.deadline !== undefined && Date.now() > intent.deadline) {
      settle(intent, 'failed', intent.uncertain ? 'uncertain' : 'expired');
      bridge.save();
      continue;
    }
    intent.deadline ??= Date.now() + WECOM_MENTION_DEADLINE_MS;
    intent.attempts += 1;
    // If the process dies after acceptance, a later local group check cannot
    // disprove delivery. Clear this only on a definite answer or no send.
    const previouslyUncertain = intent.uncertain;
    intent.uncertain = true;
    bridge.save();
    let response: Record<string, unknown> | undefined;
    try {
      response = await bridge.sendPeer(intent.peerId, {
        ...bridge.peerBody(intent.peerId, task.message, 'mention', intent.requestId),
        mention: {
          // A saved result may predate a stricter address policy.
          text: bridge.sanitize(task.result ?? '').slice(0, WECOM_MENTION_TEXT_MAX),
          chainId: intent.chainId,
          budget: intent.budget,
          ...(intent.kind === 'reply' ? { kind: 'reply' as const } : {}),
        },
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'wecom_peer_not_in_group') {
        if (previouslyUncertain) settle(intent, 'failed', 'uncertain');
        else {
          delete intent.uncertain;
          settle(intent, 'rejected', 'not_in_group');
        }
        bridge.save();
        continue;
      }
      if (!previouslyUncertain && error instanceof Error && (error.message === 'wecom_peer_offline' || error.message === 'wecom_peer_not_found')) {
        delete intent.uncertain;
      }
    }
    if (response?.ok === true && response.accepted === true) {
      delete intent.uncertain;
      intent.status = 'accepted';
      delete intent.nextAttemptAt;
    } else if (response?.ok === false
      && response.reason === 'busy'
      && intent.kind === 'reply'
      && (intent.busyWaits ?? 0) < WECOM_MENTION_BUSY_RETRY_DELAYS_MS.length) {
      // A reply going back may meet the asking bot busy with another peer's
      // reply to the same mention: wait for it rather than drop this one.
      intent.nextAttemptAt = Date.now() + WECOM_MENTION_BUSY_RETRY_DELAYS_MS[intent.busyWaits ?? 0];
      intent.busyWaits = (intent.busyWaits ?? 0) + 1;
      // A definite answer: the unanswered attempts start over.
      intent.attempts = 0;
      delete intent.uncertain;
    } else if (response?.ok === false && WECOM_MENTION_PEER_REASONS.includes(response.reason as WecomMentionRejection)) {
      delete intent.uncertain;
      settle(intent, 'rejected', response.reason as WecomMentionRejection);
    } else if (intent.attempts > WECOM_MENTION_RETRY_DELAYS_MS.length) {
      settle(intent, 'failed', intent.uncertain ? 'uncertain' : 'unavailable');
    } else {
      intent.nextAttemptAt = Date.now() + WECOM_MENTION_RETRY_DELAYS_MS[intent.attempts - 1];
    }
    bridge.save();
  }
  await tellUntaken(bridge, task);
}

/**
 * One line in the group for the peers that did not take a hand-over, once
 * each: the ones past the chain's budget together, the others one by one.
 * Recorded before it is sent and never repeated (outbox.ts).
 */
async function tellUntaken(bridge: WecomBridge, task: Task): Promise<void> {
  const due = (task.mentions ?? []).filter(intent => (intent.status === 'rejected' || intent.status === 'failed')
    && !intent.noticeSent
    && intent.reason !== undefined);
  const groups = new Map<string, WecomMentionIntent[]>();
  for (const intent of due) {
    const key = intent.reason === 'chain_limit' ? 'chain_limit' : `${intent.reason}:${intent.requestId}`;
    groups.set(key, [...groups.get(key) ?? [], intent]);
  }
  for (const intents of groups.values()) {
    if (bridge.halted) {
      return;
    }
    if (task.revoked || !bridge.taskAllowed(task)) {
      // Nothing more is posted for a task that lost access: settle the lines it owed.
      for (const intent of due) {
        intent.noticeSent = true;
      }
      bridge.save();
      return;
    }
    const text = wecomMentionNotice(intents[0].reason!, intents.map(intent => intent.name));
    await recordThenSend(bridge, {
      record: () => {
        for (const intent of intents) {
          intent.noticeSent = true;
        }
      },
      send: () => text ? bridge.sendToTask(task, text) : Promise.resolve(),
      onFailure: 'ignore',
    });
  }
}

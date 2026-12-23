/**
 * Group mentions between same-host bots: the pure parts. The platform neither
 * renders a mention a bot writes nor delivers a bot's message to another bot,
 * so a group reply that mentions a trusted peer on this host is handed over to
 * it through the peer channel (bridge/peer.ts `mention`, bridge/mention-delivery.ts).
 * Design: docs/design/2026-12-03-wecom-bot-mention-relay.md.
 *
 * Here: which peers a reply mentions, how a chain's budget is split among the
 * peers one reply mentions, and the lines the gateway writes for them.
 */
import { wecomPromptLine } from './prompt-lines.js';

/**
 * Hand-overs one chain may make in all, counting every mentioned peer. A
 * message from a person starts a chain with the full budget; each hand-over
 * takes one and the rest is split among the branches, so a chain never makes
 * more than this many, however it branches.
 */
export const WECOM_MENTION_CHAIN_BUDGET = 5;

/** The longest reply a hand-over carries (characters); a longer one is cut by the source. */
export const WECOM_MENTION_TEXT_MAX = 100000;

/** Waits between the attempts of one hand-over whose peer did not answer (about a minute in all). */
export const WECOM_MENTION_RETRY_DELAYS_MS: readonly number[] = [2000, 4000, 8000, 16000, 32000];

/**
 * Waits before asking again when a reply going back to the bot that asked
 * (`reply`) finds that bot busy — another peer's reply to the same mention may
 * be running there (about eight minutes in all). A `mention` that finds its
 * peer busy is refused at once.
 */
export const WECOM_MENTION_BUSY_RETRY_DELAYS_MS: readonly number[] = [15000, 30000, 60000, 120000, 240000];

/**
 * How long a hand-over may take from its first request: past it — the source
 * was down in between — it is given up and the group told, rather than handed
 * over long after the reply. Room for every wait above (about nine minutes).
 */
export const WECOM_MENTION_DEADLINE_MS = 15 * 60_000;

/**
 * `mention`: a reply mentioned the peer. `reply`: the answer of a task a peer
 * handed over by mentioning this bot, going back to that peer. Only a
 * `mention`'s answer goes back on its own; the answer to a `reply` goes on
 * only to the peers it mentions, so two bots never bounce a reply between them.
 */
export type WecomMentionKind = 'mention' | 'reply';

/**
 * Why a peer did not take a hand-over; each but `cancelled` is told in the
 * group. `unavailable`: no attempt reached the peer. `uncertain`: an attempt
 * may have reached it, but no answer came back (the peer may have taken it).
 * `expired`: the hand-over ran past WECOM_MENTION_DEADLINE_MS.
 */
export type WecomMentionRejection =
  | 'chain_limit'
  | 'busy'
  | 'not_in_group'
  | 'denied'
  | 'repository'
  | 'unavailable'
  | 'uncertain'
  | 'expired'
  | 'cancelled';

/** The reasons a peer may answer with (the rest are decided by the source). `cancelled` is silent (the initiator stopped the admission). */
export const WECOM_MENTION_PEER_REASONS: readonly WecomMentionRejection[] = ['chain_limit', 'busy', 'not_in_group', 'denied', 'repository', 'cancelled'];

/** What may follow a mentioned name: nothing, a space, or punctuation. */
const AFTER_NAME = /^(?:$|[\s,，.。:：;；!！?？、)）\]】>」』])/;
const FENCE = /^\s*(`{3,}|~{3,})/;

/**
 * The names a reply mentions, in the order they first appear. Only a mention
 * at the start of a line counts (after leading spaces; several in a row count
 * as well: `@A @B 请看`), with the exact name followed by a space, punctuation
 * or the end of the line. Fenced code blocks are skipped, and a mention inside
 * inline code never starts a line. `selfName` is recognised (so a mention of
 * this bot does not hide the ones after it) but never returned.
 */
export function findWecomMentions(text: string, names: readonly string[], selfName?: string): string[] {
  const candidates = [...new Set([...names, ...(selfName ? [selfName] : [])].filter(Boolean))]
    // The longest first: a name never matches as the prefix of a longer one.
    .sort((a, b) => b.length - a.length);
  const found: string[] = [];
  let fence: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const marker = FENCE.exec(line)?.[1];
    if (marker) {
      if (!fence) {
        fence = marker;
      } else if (marker[0] === fence[0] && marker.length >= fence.length) {
        fence = undefined;
      }
      continue;
    }
    if (fence) {
      continue;
    }
    let rest = line.trimStart();
    while (rest.startsWith('@')) {
      const name = candidates.find(candidate => rest.startsWith(`@${candidate}`) && AFTER_NAME.test(rest.slice(candidate.length + 1)));
      if (!name) {
        break;
      }
      if (name !== selfName && !found.includes(name)) {
        found.push(name);
      }
      rest = rest.slice(name.length + 1).replace(/^[\s,，、]+/, '');
    }
  }
  return found;
}

/**
 * The budgets the first targets of one reply carry on: `budget` is what the
 * replying task has left, `targets` how many peers it mentioned. Each
 * hand-over takes one; the targets past the budget get none (the result is
 * shorter than `targets`). What remains is split as evenly as possible, the
 * earlier targets taking the extra ones.
 */
export function splitWecomMentionBudget(budget: number, targets: number): number[] {
  const handed = Math.max(0, Math.min(targets, budget));
  if (handed === 0) {
    return [];
  }
  const rest = budget - handed;
  return Array.from({ length: handed }, (_, index) => Math.floor(rest / handed) + (index < rest % handed ? 1 : 0));
}

/** Supersede older rosters in a long-lived group conversation, even when empty. */
export function wecomMentionPeersLine(names: readonly string[]): string {
  return names.length
    ? `本轮仅可向以下在本群收到过消息的同机机器人转交任务：${names.join('、')}。${wecomPromptLine('wecom.task.mention_peers')}`
    : '本轮没有可转交任务的同机机器人。不要沿用历史消息里的机器人名单。';
}

/**
 * The trusted line of a turn a peer handed over: it mentioned this bot, or
 * replied to this bot's mention. `returns`: the answer to a mention goes back
 * to the peer (this bot may hand over to it, judged when the mention was taken).
 */
export function wecomMentionRelayLine(sourceName: string, kind: WecomMentionKind = 'mention', returns = true): string {
  const head = kind === 'reply'
    ? `同机机器人「${sourceName}」回复了你之前在企业微信群里对它的 @。请在群里简短回应它（例如采纳了哪些意见、接下来怎么做），不要不回复；不需要它继续时不要再 @ 它。`
    : returns
      ? `你在企业微信群里被同机机器人「${sourceName}」@ 了；你的回复会发到群里，并自动交回给「${sourceName}」。`
      : `你在企业微信群里被同机机器人「${sourceName}」@ 了；你的回复会发到群里，不会交回给「${sourceName}」。`;
  return `${head}${wecomPromptLine('wecom.task.mention_relay')}`;
}

/**
 * The head of a handed-over task's answer in the group, in place of the
 * requester's. The answer to a `mention` goes back to the peer, and its head
 * says so with an @; the answer to a `reply` — or to a mention that cannot go
 * back (`returns` false) — does not, and its head has none.
 */
export function wecomMentionReplyPrefix(sourceName: string, kind: WecomMentionKind = 'mention', returns = true): string {
  return kind === 'reply' ? `回应「${sourceName}」：` : returns ? `回复 @${sourceName}：` : `回复「${sourceName}」：`;
}

/**
 * The line a group answer posted as a message of its own starts with: whose
 * request it answers — the requester's, or, for a task a peer handed over by
 * mentioning this bot, the reply to that peer. Both the gateway's answer and
 * the model's own final (`botmux send`) carry it.
 */
export function wecomGroupAnswerHead(task: {
  message: { userId: string };
  relay?: { sourceName: string; kind?: WecomMentionKind; noReturn?: boolean };
}): string {
  return task.relay
    ? wecomMentionReplyPrefix(task.relay.sourceName, task.relay.kind, !task.relay.noReturn)
    : `用户 ${task.message.userId.slice(0, 256)} 的任务结果：`;
}

/** What a bot posts in the group as it starts on a hand-over: the platform cannot stream into a message a bot sends on its own. */
export function wecomMentionAck(sourceName: string, kind: WecomMentionKind = 'mention'): string {
  return kind === 'reply' ? `收到「${sourceName}」的回复，正在处理…` : `收到「${sourceName}」的请求，正在处理…`;
}

/** What the source bot posts in the group for peers that did not take its hand-over; empty for none. */
export function wecomMentionNotice(reason: WecomMentionRejection, names: readonly string[]): string {
  const who = names.map(name => `「${name}」`).join('');
  switch (reason) {
    case 'chain_limit':
      return `这条协作链的转交次数已用完（每条链最多 ${WECOM_MENTION_CHAIN_BUDGET} 次），${who}这次没有接手；需要有人在群里发言后重新开始。`;
    case 'busy':
      return `${who}正在处理别的任务，这次没有接手。`;
    case 'not_in_group':
      return `${who}还没有在本群收到过消息，请先有人 @ 它一次。`;
    case 'denied':
      return `${who}没有为这位用户开通对话权限，这次没有接手。`;
    case 'repository':
      return `${who}需要先在本群用 /repo 选择仓库，这次没有接手。`;
    case 'unavailable':
      return `${who}当前不可用，这次没有接手。`;
    case 'uncertain':
      return `没能确认${who}是否接手了这次请求：转交没有收到回应。`;
    case 'expired':
      return `${who}没能在规定时间内接手，这次转交已取消。`;
    case 'cancelled':
      return '';
  }
}

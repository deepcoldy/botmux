/**
 * Same-name bot disambiguation for `botmux send` cross-ref reverse lookup.
 *
 * bots-info.json can hold multiple entries with the same `botName` when a
 * deployment runs two apps under the same display name. Cross-ref files key
 * on botName (`{ <name>: <sender-scoped open_id> }`), so the reverse path
 * — botName → larkAppId — is ambiguous: `Array.find` silently routes to
 * whichever entry sorts first, often the wrong one. Prefer the entry whose
 * `oncallChats` includes the outbound chat — that's the deployment intent.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_BOTS_JSON = join(homedir(), '.botmux', 'bots.json');

export function loadOncallChatsByApp(botsJsonPath?: string): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  const path = botsJsonPath
    ?? (process.env.BOTS_CONFIG ? resolve(process.env.BOTS_CONFIG) : DEFAULT_BOTS_JSON);
  try {
    if (!existsSync(path)) return map;
    const parsed = JSON.parse(readFileSync(path, 'utf-8'));
    if (!Array.isArray(parsed)) return map;
    for (const cfg of parsed) {
      if (!cfg?.larkAppId || !Array.isArray(cfg.oncallChats)) continue;
      const chats = new Set<string>();
      for (const c of cfg.oncallChats) {
        if (typeof c?.chatId === 'string') chats.add(c.chatId);
      }
      if (chats.size > 0) map.set(cfg.larkAppId, chats);
    }
  } catch { /* */ }
  return map;
}

export type BotMentionEntry = {
  larkAppId: string;
  botOpenId?: string | null;
  botName: string | null;
  cliId?: string | null;
};

export type OutgoingMention = {
  open_id: string;
  name?: string;
};

/** A bots-info.json row usable for @-name resolution; the file is merged by
 *  every bot daemon, so a reader must not trust its shape. */
export function isBotMentionEntry(entry: unknown): entry is BotMentionEntry {
  if (!entry || typeof entry !== 'object') return false;
  const { larkAppId, botName, cliId } = entry as Record<string, unknown>;
  return typeof larkAppId === 'string'
    && (botName === null || typeof botName === 'string')
    && (cliId === undefined || cliId === null || typeof cliId === 'string');
}

export function loadBotMentionIdentityMap(
  dataDir: string,
  appId: string,
): { botEntries: BotMentionEntry[]; crossRef: Record<string, string> } {
  let botEntries: BotMentionEntry[] = [];
  let crossRef: Record<string, string> = {};
  try {
    const botInfoPath = join(dataDir, 'bots-info.json');
    const parsedBotEntries = existsSync(botInfoPath)
      ? JSON.parse(readFileSync(botInfoPath, 'utf-8'))
      : [];
    botEntries = Array.isArray(parsedBotEntries) ? parsedBotEntries.filter(isBotMentionEntry) : [];
    const crossRefPath = join(dataDir, `bot-openids-${appId}.json`);
    const parsedCrossRef = existsSync(crossRefPath)
      ? JSON.parse(readFileSync(crossRefPath, 'utf-8'))
      : {};
    crossRef = parsedCrossRef && typeof parsedCrossRef === 'object' && !Array.isArray(parsedCrossRef)
      ? parsedCrossRef
      : {};
  } catch { /* best-effort identity map */ }
  return { botEntries, crossRef };
}

function knownBotNames(entries: BotMentionEntry[], selfAppId?: string): Set<string> {
  const names = new Set<string>();
  for (const entry of entries) {
    if (selfAppId && entry.larkAppId === selfAppId) continue;
    for (const name of [entry.botName, entry.cliId]) {
      if (name) names.add(name.toLowerCase());
    }
  }
  return names;
}

export function knownBotOpenIdsFromCrossRef(
  crossRef: Readonly<Record<string, string>>,
  entries: BotMentionEntry[] = [],
  selfAppId?: string,
): Set<string> {
  const out = new Set(Object.values(crossRef).filter(Boolean));
  for (const entry of entries) {
    if (selfAppId && entry.larkAppId === selfAppId) continue;
    if (entry.botOpenId) out.add(entry.botOpenId);
  }
  return out;
}

/**
 * App ids of the known bots among `mentions` (self excluded), resolved by
 * open_id only: `crossRef` maps a bot's name to the open_id THIS app sees it
 * as, and an entry's own `botOpenId` covers the rest. A name in a mention is
 * never trusted for this — it is just display text. The daemon still checks
 * each id against the bots configured on this machine before using it.
 */
export function mentionedBotAppIds(
  mentions: readonly OutgoingMention[],
  entries: readonly BotMentionEntry[],
  crossRef: Readonly<Record<string, string>>,
  selfAppId: string,
): string[] {
  // A name two bots share cannot say which one the open_id belongs to.
  const appIdByName = new Map<string, string | null>();
  for (const entry of entries) {
    if (!entry.botName) continue;
    const seen = appIdByName.get(entry.botName);
    appIdByName.set(entry.botName, seen === undefined || seen === entry.larkAppId ? entry.larkAppId : null);
  }
  const appIdByOpenId = new Map<string, string>();
  for (const [name, openId] of Object.entries(crossRef)) {
    const appId = appIdByName.get(name);
    if (openId && appId) appIdByOpenId.set(openId, appId);
  }
  for (const entry of entries) {
    if (entry.botOpenId && !appIdByOpenId.has(entry.botOpenId)) appIdByOpenId.set(entry.botOpenId, entry.larkAppId);
  }
  const out = new Set<string>();
  for (const mention of mentions) {
    const appId = appIdByOpenId.get(mention.open_id);
    if (appId && appId !== selfAppId) out.add(appId);
  }
  return [...out];
}

export function hasKnownBotMention(
  _text: string,
  mentions: OutgoingMention[],
  entries: BotMentionEntry[],
  crossRef: Record<string, string>,
  selfAppId?: string,
): boolean {
  const names = knownBotNames(entries, selfAppId);
  const openIds = knownBotOpenIdsFromCrossRef(crossRef, entries, selfAppId);

  for (const mention of mentions) {
    if (openIds.has(mention.open_id)) return true;
    if (mention.name && names.has(mention.name.toLowerCase())) return true;
  }

  return false;
}

export { stripCodeSpans, codeSpanRanges } from './markdown-code.js';

/**
 * Decide who a botmux-generated reply should @ in the footer.
 *
 * The footer's `发送给：@owner` is an implicit convenience for human readers —
 * it is NOT the message's explicit @ targets (those come from --mention /
 * --mention-back / prose @Name and are rendered separately). It must not wake a
 * bot: bot-to-bot routing should be explicit in the message body/--mention.
 *
 * When the reply has any explicit recipient, this default owner/caller ping is
 * redundant noise, so it is suppressed entirely (`sendTo: undefined`). The
 * chosen --mention / --mention-back recipients land in `mentions[]` and render
 * regardless of this function. Without an explicit recipient the default
 * addressing (owner / oncall last-caller) is unchanged.
 */
export function buildFooterAddressing(
  s: {
    ownerOpenId?: string;
    lastCallerOpenId?: string;
    lastCallerIsBot?: boolean;
    /**
     * Session-recorded identity of the quoted message's sender. The online
     * daemon detail projection carries `quoteTargetSenderIsBot` even when the
     * local bot roster / cross-ref has not learned that open_id yet; when that
     * sender is the same id as the footer caller, the recorded bot bit is
     * authoritative and must keep the implicit footer from waking a bot.
     */
    quoteTargetSenderOpenId?: string;
    quoteTargetSenderIsBot?: boolean;
  },
  opts: {
    isOncall: boolean;
    isSubstitute?: boolean;
    hasExplicitMention?: boolean;
    hasExplicitBotMention?: boolean;
    knownBotOpenIds?: Set<string>;
  },
): { sendTo: string | undefined; cc: string[] } {
  const owner = s.ownerOpenId;
  const botIds = opts.knownBotOpenIds ?? new Set<string>();
  const ownerHuman = owner && !botIds.has(owner) ? owner : undefined;

  // Any explicit recipient selection owns the entire addressing decision. Do
  // not silently append the turn's caller merely because this send is a reply.
  // The selected recipients render through mentions[] below; --mention-back
  // explicitly includes the caller there when that is actually intended.
  if (opts.hasExplicitMention || opts.hasExplicitBotMention) {
    return { sendTo: undefined, cc: [] };
  }

  if (!opts.isOncall && !opts.isSubstitute) return { sendTo: ownerHuman, cc: [] };

  const caller = s.lastCallerOpenId ?? owner;
  const quoteSenderMatchesCaller = !!caller && s.quoteTargetSenderOpenId === caller;
  const callerIsBot = !!caller && (
    s.lastCallerIsBot === true
    || botIds.has(caller)
    || (quoteSenderMatchesCaller && s.quoteTargetSenderIsBot === true)
  );

  // Oncall + last caller is a bot (but this reply itself has no explicit bot
  // target) → fall back to the human owner rather than pinging the bot caller.
  if (callerIsBot) {
    return { sendTo: ownerHuman, cc: [] };
  }

  return { sendTo: caller, cc: [] };
}

/**
 * Ordered, de-duplicated @ recipients for the footer `发送给：` line.
 *
 * All real mentions (the human addressee + explicit mention targets + cc) are
 * consolidated onto one footer line instead of dangling a trailing @ block at
 * the bottom of the card body. The human addressee (`sendTo`) goes first, then
 * explicit mention targets (which may include sibling bots for a handoff), then
 * cc. Ids already rendered inline inside the body prose (`inlinedIds`) are
 * skipped so the same person isn't @-ed twice.
 *
 * Placement only — these were already real Lark mentions wherever they sat, so
 * notification / cross-bot wake behaviour is unchanged.
 */
export function orderedFooterRecipients(opts: {
  sendTo?: string;
  mentionIds?: string[];
  cc?: string[];
  inlinedIds?: Iterable<string>;
}): string[] {
  const seen = new Set<string>(opts.inlinedIds ?? []);
  const out: string[] = [];
  const push = (id?: string) => {
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  };
  push(opts.sendTo);
  for (const id of opts.mentionIds ?? []) push(id);
  for (const id of opts.cc ?? []) push(id);
  return out;
}

/**
 * Drop the @s that would reach the dispatching bot of a `botmux dispatch`
 * topic. That bot already receives the result through
 * `botmux report --dispatch-root`; addressing it here instead starts a second,
 * context-free session inside the very same sub-topic (#1887 / #2001). The
 * daemon's own fallback cards answer to the same rule; this covers the reply
 * the model itself sends, where the id arrives as the turn's reply target
 * (`--mention-back`, or an explicit `--mention` copied from the brief).
 *
 * Resolution goes through {@link mentionedBotAppIds} one id at a time so this
 * shares its precedence (cross-ref name match before a bots-info `botOpenId`)
 * instead of re-deriving it. An ambiguous name resolves to no app at all, which
 * keeps the @ — the safer side.
 */
export function withoutDispatchDispatcherAddressing(opts: {
  dispatcherAppId: string;
  entries: readonly BotMentionEntry[];
  crossRef: Readonly<Record<string, string>>;
  selfAppId: string;
  mentionIds: readonly string[];
}): string[] {
  return opts.mentionIds.filter(openId => !mentionedBotAppIds(
    [{ open_id: openId }], opts.entries, opts.crossRef, opts.selfAppId,
  ).includes(opts.dispatcherAppId));
}

/**
 * 派单 Bot 在该话题里是否已有未关闭的 thread 会话
 *
 * 去掉对派单 Bot 的 @ 只为避免在子话题里另起一个没有上下文的会话。派单 Bot 已经在
 * 话题内有会话时（例如主责后来换到话题内接手），@ 只会叫醒这个现有会话，而签名绑定
 * 仍指向话题外的原会话，此时继续去掉 @ 会让话题内的会话收不到回复。
 */
export function dispatcherHasLiveSessionInTopic(opts: {
  dispatcherAppId: string;
  dispatchRoot: string;
  sessions: Iterable<{ larkAppId?: string; rootMessageId?: string; scope?: 'thread' | 'chat'; status?: string }>;
}): boolean {
  for (const session of opts.sessions) {
    if (session.larkAppId === opts.dispatcherAppId
      && session.rootMessageId === opts.dispatchRoot
      && (session.scope ?? 'thread') === 'thread'
      && session.status !== 'closed') return true;
  }
  return false;
}

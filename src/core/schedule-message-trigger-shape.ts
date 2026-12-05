/**
 * Shape-level helpers for message-triggered schedules: validation, reload
 * normalization, sender matching and the rate/queue decision.
 *
 * Kept free of runtime imports (like schedule-run-as.ts): the JSON projection
 * loader (services/schedule-store) depends on it, and so does the daemon-side
 * logic in schedule-message-trigger.ts.
 */
import type {
  ScheduledTask,
  ScheduleMessageTrigger,
  ScheduleMessageTriggerAttachment,
  ScheduleMessageTriggerState,
} from '../types.js';

export const DEFAULT_MESSAGE_TRIGGER_MAX_PER_HOUR = 6;
export const MAX_MESSAGE_TRIGGER_MAX_PER_HOUR = 60;
export const MAX_MESSAGE_TRIGGER_MAX_PER_DAY = 500;
export const MAX_MESSAGE_TRIGGER_SENDERS = 20;
export const MAX_MESSAGE_TRIGGER_KEYWORDS = 20;
export const MAX_MESSAGE_TRIGGER_KEYWORD_CHARS = 100;
/** Message text handed to a run is cut here; the run can still read the full
 *  message with `botmux quoted`. */
export const MAX_MESSAGE_TRIGGER_CONTENT_CHARS = 4000;
export const MAX_MESSAGE_TRIGGER_ATTACHMENTS = 20;
export const MESSAGE_TRIGGER_WINDOW_MS = 60 * 60 * 1000;
export const MESSAGE_TRIGGER_DAY_WINDOW_MS = 24 * MESSAGE_TRIGGER_WINDOW_MS;
/** Fire ledger capacity: the most fires any legal configuration can admit in
 *  the trailing 24 hours (hourly cap × 24, which also bounds maxPerDay). The
 *  ledger doubles as the 24-hour dedupe set, so it must never evict a fire
 *  that is still inside the window. */
export const MESSAGE_TRIGGER_FIRE_LEDGER_CAPACITY = Math.max(
  MAX_MESSAGE_TRIGGER_MAX_PER_HOUR * 24, MAX_MESSAGE_TRIGGER_MAX_PER_DAY);

const SENDER_ID = /^(ou|on|cli)_[A-Za-z0-9_-]{1,128}$/;
const CHAT_ID = /^oc_[A-Za-z0-9_-]{1,128}$/;
const MESSAGE_ID = /^om_[A-Za-z0-9_-]{1,128}$/;

/** Wire/CLI shape for setting a trigger; `chatId` defaults to the task chat. */
export interface MessageTriggerInput {
  chatId?: string;
  senderIds: string[];
  maxPerHour?: number;
  maxPerDay?: number;
  includeKeywords?: string[];
  excludeKeywords?: string[];
}

export type MessageTriggerInputError =
  | 'invalid_message_trigger_senders'
  | 'invalid_message_trigger_chat'
  | 'invalid_message_trigger_max_per_hour'
  | 'invalid_message_trigger_max_per_day'
  | 'invalid_message_trigger_keywords';

/** Parse a comma/space separated sender list from the CLI. */
export function parseMessageTriggerSenders(raw: string): string[] {
  return [...new Set(raw.split(/[\s,，]+/).map(part => part.trim()).filter(Boolean))];
}

/** Parse a comma separated keyword list from the CLI. Spaces stay inside a
 *  keyword (「日报 汇总」 is one phrase); only `,` / `，` separate. */
export function parseMessageTriggerKeywords(raw: string): string[] {
  return [...new Set(raw.split(/[,，]+/).map(part => part.trim()).filter(Boolean))];
}

function readKeywords(raw: unknown): string[] | undefined | false {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_MESSAGE_TRIGGER_KEYWORDS) return false;
  const out: string[] = [];
  for (const value of raw) {
    if (typeof value !== 'string') return false;
    const keyword = value.trim();
    if (!keyword || Array.from(keyword).length > MAX_MESSAGE_TRIGGER_KEYWORD_CHARS) return false;
    if (!out.includes(keyword)) out.push(keyword);
  }
  return out;
}

/** Shape validation shared by the CLI (before contacting the daemon) and the
 *  daemon route (the authoritative check). */
export function readMessageTriggerInput(
  raw: unknown,
): { ok: true; input: MessageTriggerInput } | { ok: false; error: MessageTriggerInputError } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'invalid_message_trigger_senders' };
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.senderIds) || r.senderIds.length === 0
    || r.senderIds.length > MAX_MESSAGE_TRIGGER_SENDERS
    || !r.senderIds.every(id => typeof id === 'string' && SENDER_ID.test(id))) {
    return { ok: false, error: 'invalid_message_trigger_senders' };
  }
  if (r.chatId !== undefined && (typeof r.chatId !== 'string' || !CHAT_ID.test(r.chatId))) {
    return { ok: false, error: 'invalid_message_trigger_chat' };
  }
  if (r.maxPerHour !== undefined && (typeof r.maxPerHour !== 'number' || !Number.isInteger(r.maxPerHour)
    || r.maxPerHour < 1 || r.maxPerHour > MAX_MESSAGE_TRIGGER_MAX_PER_HOUR)) {
    return { ok: false, error: 'invalid_message_trigger_max_per_hour' };
  }
  if (r.maxPerDay !== undefined && (typeof r.maxPerDay !== 'number' || !Number.isInteger(r.maxPerDay)
    || r.maxPerDay < 1 || r.maxPerDay > MAX_MESSAGE_TRIGGER_MAX_PER_DAY)) {
    return { ok: false, error: 'invalid_message_trigger_max_per_day' };
  }
  const includeKeywords = readKeywords(r.includeKeywords);
  const excludeKeywords = readKeywords(r.excludeKeywords);
  if (includeKeywords === false || excludeKeywords === false) {
    return { ok: false, error: 'invalid_message_trigger_keywords' };
  }
  return {
    ok: true,
    input: {
      senderIds: [...new Set(r.senderIds as string[])],
      ...(typeof r.chatId === 'string' ? { chatId: r.chatId } : {}),
      ...(typeof r.maxPerHour === 'number' ? { maxPerHour: r.maxPerHour } : {}),
      ...(typeof r.maxPerDay === 'number' ? { maxPerDay: r.maxPerDay } : {}),
      ...(includeKeywords ? { includeKeywords } : {}),
      ...(excludeKeywords ? { excludeKeywords } : {}),
    },
  };
}

/** Normalize a persisted trigger on reload; malformed rows are dropped (the
 *  task then simply has no trigger, which is the fail-closed direction). */
export function normalizeMessageTrigger(raw: unknown): ScheduleMessageTrigger | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.chatId !== 'string' || !CHAT_ID.test(r.chatId)) return undefined;
  const parsed = readMessageTriggerInput({
    senderIds: r.senderIds, maxPerHour: r.maxPerHour, maxPerDay: r.maxPerDay,
    includeKeywords: r.includeKeywords, excludeKeywords: r.excludeKeywords,
  });
  if (!parsed.ok) return undefined;
  return { chatId: r.chatId, ...parsed.input };
}

export function normalizeMessageTriggerState(raw: unknown): ScheduleMessageTriggerState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const fires = Array.isArray(r.fires)
    ? r.fires.filter((f): f is { at: string; messageId: string } => !!f && typeof f === 'object'
      && typeof (f as any).at === 'string' && !Number.isNaN(Date.parse((f as any).at))
      && typeof (f as any).messageId === 'string' && MESSAGE_ID.test((f as any).messageId))
      .map(f => ({ at: f.at, messageId: f.messageId }))
      .slice(-MESSAGE_TRIGGER_FIRE_LEDGER_CAPACITY)
    : [];
  const p = r.pending as Record<string, unknown> | undefined;
  const payload = p && typeof p === 'object' ? normalizeMessageTriggerPayload(p) : {};
  const pending = p && typeof p === 'object' && typeof p.messageId === 'string' && MESSAGE_ID.test(p.messageId)
    && typeof p.at === 'string' && !Number.isNaN(Date.parse(p.at))
    ? { messageId: p.messageId, at: p.at,
      ...(typeof p.senderId === 'string' && SENDER_ID.test(p.senderId) ? { senderId: p.senderId } : {}),
      ...(typeof p.chatId === 'string' && CHAT_ID.test(p.chatId) ? { chatId: p.chatId } : {}),
      ...payload }
    : undefined;
  if (fires.length === 0 && !pending) return undefined;
  return { ...(fires.length ? { fires } : {}), ...(pending ? { pending } : {}) };
}

export function messageTriggerMaxPerHour(trigger: ScheduleMessageTrigger): number {
  return trigger.maxPerHour ?? DEFAULT_MESSAGE_TRIGGER_MAX_PER_HOUR;
}

/** The triggering message as the run receives it: untrusted data. */
export interface MessageTriggerPayload {
  content?: string;
  attachments?: ScheduleMessageTriggerAttachment[];
}

const ATTACHMENT_TYPES = new Set(['image', 'file', 'video']);

/** Bound (and drop malformed parts of) a message payload before it is stored
 *  in a queued slot or handed to a run. */
export function normalizeMessageTriggerPayload(raw: { content?: unknown; attachments?: unknown }): MessageTriggerPayload {
  const content = typeof raw.content === 'string' && raw.content.trim()
    ? truncateChars(raw.content.trim(), MAX_MESSAGE_TRIGGER_CONTENT_CHARS)
    : undefined;
  const attachments = Array.isArray(raw.attachments)
    ? raw.attachments.filter((a): a is ScheduleMessageTriggerAttachment => !!a && typeof a === 'object'
      && ATTACHMENT_TYPES.has((a as any).type) && typeof (a as any).key === 'string' && !!(a as any).key
      && (a as any).key.length <= 256 && typeof (a as any).name === 'string')
      .slice(0, MAX_MESSAGE_TRIGGER_ATTACHMENTS)
      .map(a => ({ type: a.type, key: a.key, name: truncateChars(a.name, 200) }))
    : [];
  return { ...(content ? { content } : {}), ...(attachments.length ? { attachments } : {}) };
}

function truncateChars(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : value;
}

/**
 * Content filter: every listed include keyword is a candidate and ANY hit
 * passes (no include list = everything passes); ANY exclude hit refuses.
 * Case-insensitive substring match, the same rule as message listeners.
 */
export function messageTriggerContentMatches(trigger: ScheduleMessageTrigger, text: string | undefined): boolean {
  const haystack = (text ?? '').toLowerCase();
  if (trigger.excludeKeywords?.some(keyword => haystack.includes(keyword.toLowerCase()))) return false;
  if (trigger.includeKeywords?.length) {
    return trigger.includeKeywords.some(keyword => haystack.includes(keyword.toLowerCase()));
  }
  return true;
}

/** Platform-stamped identifiers of an inbound bot sender. */
export interface MessageTriggerSender {
  openId?: string;
  unionId?: string;
  appId?: string;
}

export function messageTriggerSenderMatches(trigger: ScheduleMessageTrigger, sender: MessageTriggerSender): string | undefined {
  for (const id of [sender.openId, sender.unionId, sender.appId]) {
    if (id && trigger.senderIds.includes(id)) return id;
  }
  return undefined;
}

export type MessageTriggerDecision =
  | { kind: 'fire'; state: ScheduleMessageTriggerState }
  | { kind: 'queue'; state: ScheduleMessageTriggerState }
  | { kind: 'duplicate' }
  | { kind: 'rate_limited'; window: 'hour' | 'day'; max: number }
  | { kind: 'queue_full' };

/**
 * Decide what one matching message does to a task, given whether a run is in
 * flight. Pure: the scheduler calls it inside the authority write so two
 * messages racing for the last slot cannot both win.
 *
 * already_running semantics: the message is queued (one slot) and fired once
 * the in-flight run's dispatch settles; a second message while the slot is
 * taken is refused with a visible notice, never dropped silently. A queued
 * message is counted against the hourly limit when it actually fires.
 */
export function decideMessageTrigger(input: {
  trigger: ScheduleMessageTrigger;
  state: ScheduleMessageTriggerState | undefined;
  messageId: string;
  senderId?: string;
  /** Group the message arrived in; stored with a queued message so the drain
   *  can prove it still matches the trigger. */
  chatId?: string;
  running: boolean;
  nowMs: number;
  /** Stored with a queued message so the drained run still receives it. */
  payload?: MessageTriggerPayload;
}): MessageTriggerDecision {
  // Fires are kept for the trailing day (the longest window) and double as
  // the dedupe set for that day.
  const fires = (input.state?.fires ?? [])
    .filter(f => input.nowMs - Date.parse(f.at) < MESSAGE_TRIGGER_DAY_WINDOW_MS);
  const pending = input.state?.pending;
  if (fires.some(f => f.messageId === input.messageId) || pending?.messageId === input.messageId) {
    return { kind: 'duplicate' };
  }
  const maxPerHour = messageTriggerMaxPerHour(input.trigger);
  const lastHour = fires.filter(f => input.nowMs - Date.parse(f.at) < MESSAGE_TRIGGER_WINDOW_MS).length;
  if (lastHour >= maxPerHour) return { kind: 'rate_limited', window: 'hour', max: maxPerHour };
  if (input.trigger.maxPerDay !== undefined && fires.length >= input.trigger.maxPerDay) {
    return { kind: 'rate_limited', window: 'day', max: input.trigger.maxPerDay };
  }
  const at = new Date(input.nowMs).toISOString();
  if (input.running) {
    if (pending) return { kind: 'queue_full' };
    return { kind: 'queue', state: { ...(fires.length ? { fires } : {}), pending: { messageId: input.messageId, at,
      ...(input.senderId ? { senderId: input.senderId } : {}),
      ...(input.chatId ? { chatId: input.chatId } : {}),
      ...(input.payload ? normalizeMessageTriggerPayload(input.payload) : {}) } } };
  }
  return {
    kind: 'fire',
    state: { fires: [...fires, { at, messageId: input.messageId }].slice(-MESSAGE_TRIGGER_FIRE_LEDGER_CAPACITY),
      ...(pending ? { pending } : {}) },
  };
}

/**
 * Task shapes a message trigger cannot be attached to. A message-fired run is
 * an extra run outside the timed plan, but run settlement (success, failure,
 * precondition skip, delivery failure, deferred finish, restart recovery)
 * accounts every run against the task's lifecycle: it consumes a one-shot,
 * counts a finite repeat and re-plans an until-done task. Rather than thread a
 * "this run does not count" bit through every one of those exits (and persist
 * it across restarts), such tasks cannot carry a trigger, and one that became
 * such a task later is refused at fire time.
 */
export type MessageTriggerLifecycleConflict = 'once' | 'finite_repeat' | 'until_done';

export function messageTriggerLifecycleConflict(
  task: Pick<ScheduledTask, 'parsed' | 'repeat' | 'untilDone'>,
): MessageTriggerLifecycleConflict | undefined {
  if (task.untilDone) return 'until_done';
  if (task.parsed?.kind === 'once') return 'once';
  const times = task.repeat?.times;
  if (typeof times === 'number' && times > 0) return 'finite_repeat';
  return undefined;
}

/**
 * Hidden per-turn completion protocol for `botmux dispatch --bot-app`.
 *
 * The kickoff a dispatch posts into the target topic used to carry the
 * "— 完成回报 —" footer inline, so the topic showed a machine-generated
 * instruction block that reads as if a human wrote it. For local `--bot-app`
 * targets the footer now travels beside the message instead:
 *
 *   source daemon  — registers a pending record, posts the brief only, then
 *                    binds the record to the exact message id it got back;
 *   target daemon  — on that exact inbound message, resolves the record and
 *                    adds the rendered protocol to the turn's hidden context.
 *
 * The record stores only structured parameters (dispatch root, delivery mode,
 * same-topic copy switch); the receiver re-renders the text with the same
 * builder the inline footer used, so the hidden lane can never carry arbitrary
 * instructions. Records are HMAC-signed with the fleet's dispatch-report
 * binding secret, the same trust domain as the report binding itself.
 *
 * Legacy `--bot <open_id>` dispatches (possibly to another machine) have no
 * shared store with the receiver and keep the visible footer.
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { updateDispatchRegistry, updateDispatchRegistrySync } from './dispatch-registry.js';
import { buildDispatchCompletionBrief, type DispatchResultDelivery } from './dispatch.js';
import { isProvablyUnsentWriteFailure } from './report-publication.js';

const DOMAIN = 'botmux.dispatch-turn-protocol.v1';
const identity = (prefix: string) => z.string().regex(new RegExp(`^${prefix}[A-Za-z0-9_-]{1,128}$`));

/** What the CLI asks the source daemon to attach to one kickoff. */
const dispatchTurnProtocolRequestObject = z.object({
  dispatchRoot: z.string().regex(/^(?:om_|oc_)[A-Za-z0-9_-]{1,128}$/),
  resultDelivery: z.enum(['relay', 'publish', 'publish-and-relay', 'reply']),
  sameTopicSendEnabled: z.boolean(),
  // --into can replace a kickoff from before retained protocol history.
  reportRequiresExact: z.literal(true).optional(),
}).strict();
export const dispatchTurnProtocolRequestSchema = dispatchTurnProtocolRequestObject.refine(value =>
  value.dispatchRoot.startsWith('om_'));
export type DispatchTurnProtocolRequest = z.infer<typeof dispatchTurnProtocolRequestSchema>;

const payloadSchema = dispatchTurnProtocolRequestObject.extend({
  domain: z.literal(DOMAIN),
  deliveryId: z.uuid(),
  issuedAt: z.number().int().nonnegative(),
  sourceAppId: identity('cli_'),
  chatId: identity('oc_'),
  rootId: z.string().regex(/^(?:om_|oc_)[A-Za-z0-9_-]{1,128}$/),
  targetAppIds: z.array(identity('cli_')).min(1).max(64),
  messageId: identity('om_').optional(),
  directDispatchId: z.string().regex(/^dl_[0-9a-f]{32}$/).optional(),
  reportEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
}).strict().refine(value => value.dispatchRoot.startsWith('om_') && value.rootId.startsWith('om_'));
export type DispatchTurnProtocolPayload = z.infer<typeof payloadSchema>;
interface SignedDispatchTurnProtocol { payload: DispatchTurnProtocolPayload; signature: string }

/** A pending record only lets the receiver wait briefly for its binding. */
const PENDING_TTL_MS = 30_000;
/** Bound records are kept long enough for restart/redelivery of the same message. */
const BOUND_TTL_MS = 7 * 24 * 60 * 60_000;

export const dispatchTurnProtocolStorePath = (dataDir: string): string =>
  join(dataDir, 'dispatch-turn-protocols.json');

function sign(secret: string, value: DispatchTurnProtocolPayload): SignedDispatchTurnProtocol {
  if (!secret) throw new Error('missing dispatch protocol signing key');
  const payload = payloadSchema.parse(value);
  return { payload, signature: createHmac('sha256', secret).update(JSON.stringify(payload)).digest('base64url') };
}

function verify(secret: string, raw: unknown): DispatchTurnProtocolPayload | undefined {
  try {
    if (!secret || !raw || typeof raw !== 'object') return;
    const signed = raw as SignedDispatchTurnProtocol;
    const expected = sign(secret, signed.payload);
    const a = Buffer.from(expected.signature, 'base64url');
    const b = Buffer.from(String(signed.signature), 'base64url');
    if (a.length === b.length && timingSafeEqual(a, b)) return expected.payload;
  } catch { /* malformed or forged records carry no protocol */ }
}

function readReportStore(dataDir: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(dispatchTurnProtocolStorePath(dataDir), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : undefined;
  }
}

function readStore(dataDir: string): Record<string, unknown> {
  return readReportStore(dataDir) ?? {};
}

function reportOrder(a: DispatchTurnProtocolPayload, b: DispatchTurnProtocolPayload): number {
  return (a.reportEpoch ?? 0) - (b.reportEpoch ?? 0) || a.issuedAt - b.issuedAt;
}

/**
 * Whether an unresolved pending record fences the current bound head.
 * New-format records carry a monotonic reportEpoch and order by epoch first.
 * Legacy pendings (written before reportEpoch existed) have no epoch: the
 * missing field must not sort as generation 0 against an epoch-bearing head,
 * so for those compare issuedAt directly — a later pending is a possible
 * replacement kickoff and stays fail-closed in both the read path and prune.
 */
function pendingFencesHead(
  pending: DispatchTurnProtocolPayload,
  head: DispatchTurnProtocolPayload | undefined,
): boolean {
  if (!head) return true;
  if (pending.reportEpoch === undefined) return pending.issuedAt >= head.issuedAt;
  return reportOrder(pending, head) >= 0;
}

function reportRecords(store: Record<string, unknown>, secret: string): DispatchTurnProtocolPayload[] {
  return Object.entries(store).flatMap(([key, raw]) => {
    const p = verify(secret, raw);
    return p && p.dispatchRoot === p.rootId && key === (p.messageId ?? `pending:${p.deliveryId}`) ? [p] : [];
  });
}

function prune(store: Record<string, unknown>, now: number, secret: string): void {
  // A redispatch can change the receiving bots. Keep one bound high-water mark
  // per root, plus unresolved successors; never revive a removed recipient.
  const heads = new Map<string, DispatchTurnProtocolPayload>();
  const records = reportRecords(store, secret);
  for (const p of records) {
    if (!p.messageId) continue;
    const head = heads.get(p.rootId);
    if (!head || reportOrder(p, head) > 0) heads.set(p.rootId, p);
  }
  const keep = new Set(records.filter(p => {
    const head = heads.get(p.rootId);
    // Bound heads keep only the high-water mark itself; unresolved successors
    // that fence the head (including cross-format legacy pendings) stay as
    // fences; older stale pendings age out with TTL.
    return p.messageId ? !!head && reportOrder(p, head) === 0
      : pendingFencesHead(p, head);
  }).map(p => p.messageId ?? `pending:${p.deliveryId}`));
  for (const [key, raw] of Object.entries(store)) {
    const issuedAt = (raw as { payload?: { issuedAt?: unknown } } | null)?.payload?.issuedAt;
    const ttl = key.startsWith('pending:') ? PENDING_TTL_MS * 4 : BOUND_TTL_MS;
    if (!keep.has(key) && (typeof issuedAt !== 'number' || now - issuedAt > ttl)) delete store[key];
  }
}

/** A report must name the current signed kickoff, not select a newer one by
 * receipt time. A pending replacement blocks new effects until it settles. */
export function readDispatchReportKickoff(input: {
  dataDir: string; secret: string; appId: string; chatId: string; rootId: string;
}): { kind: 'none' | 'unavailable' } | {
  kind: 'bound'; messageId: string; deliveryId: string; sourceAppId: string; requiresExact: boolean;
} {
  return dispatchReportKickoffInStore(readReportStore(input.dataDir), input);
}

function dispatchReportKickoffInStore(
  store: Record<string, unknown> | undefined, input: Parameters<typeof readDispatchReportKickoff>[0],
): ReturnType<typeof readDispatchReportKickoff> {
  if (!store) return { kind: 'unavailable' };
  const records: DispatchTurnProtocolPayload[] = [];
  for (const [key, raw] of Object.entries(store)) {
    if ((raw as Partial<SignedDispatchTurnProtocol> | null)?.payload?.rootId !== input.rootId) continue;
    const p = verify(input.secret, raw);
    if (!p || p.dispatchRoot !== p.rootId || key !== (p.messageId ?? `pending:${p.deliveryId}`)) {
      return { kind: 'unavailable' };
    }
    records.push(p);
  }
  const bound = records.filter(p => p.messageId).sort((a, b) => reportOrder(b, a));
  const [head, prior] = bound;
  // Any unresolved pending that fences the current head is a possible
  // replacement kickoff whose post never bound — including legacy records
  // without reportEpoch compared by issuedAt across mixed-format stores.
  if (records.some(p => !p.messageId && pendingFencesHead(p, head))
    || (head && prior && reportOrder(head, prior) === 0)) return { kind: 'unavailable' };
  if (!head) return { kind: 'none' };
  if (head.chatId !== input.chatId || !head.targetAppIds.includes(input.appId)) return { kind: 'unavailable' };
  return { kind: 'bound', messageId: head.messageId!, deliveryId: head.deliveryId, sourceAppId: head.sourceAppId,
    requiresExact: !!head.reportRequiresExact || (head.reportEpoch ?? 0) > 1 || !!prior };
}

/** Render the protocol exactly as the inline footer read, minus the brief. */
export function renderDispatchTurnProtocol(protocol: DispatchTurnProtocolRequest, kickoffId?: string): string {
  return buildDispatchCompletionBrief({
    brief: '',
    dispatchRootId: protocol.dispatchRoot,
    exactReportRootEnabled: true,
    sameTopicSendEnabled: protocol.sameTopicSendEnabled,
    resultDelivery: protocol.resultDelivery as DispatchResultDelivery,
    kickoffId,
  }).trim();
}

/** The label that identifies the completion convention a dispatch kickoff injects.
 *  Runners quote it verbatim when scoping their "no botmux report" rule, so the
 *  two prompts cannot drift apart (#6276). */
export const DISPATCH_TURN_PROTOCOL_MARKER = '派单完成约定';

/** The hidden-context block a receiving turn gets (trailing newline included). */
function dispatchTurnProtocolContext(protocol: DispatchTurnProtocolRequest, kickoffId: string): string {
  return `[${DISPATCH_TURN_PROTOCOL_MARKER}] 以下约定由 botmux 随本条派单注入，话题中不显示：\n`
    + renderDispatchTurnProtocol(protocol, kickoffId) + '\n';
}

/**
 * Pick what the source daemon posts for a delivery request.
 *
 * - The root is NOT a registered dispatch (`--into` a human-started topic, a
 *   …): post the brief only, with no completion protocol at
 *   all. A `--dispatch-root` instruction there names a root `botmux report`
 *   can never resolve, and the legacy positional form would make the worker
 *   post a top-level @ in the group. The topic's own conversation is the
 *   report channel.
 * - Registered root + complete hidden-protocol request: post the brief only
 *   and bind the protocol as hidden turn context.
 * - Anything else (older CLI, malformed/partial hidden request, legacy `--bot`
 *   into a registered dispatch): post `content` with the inline footer, so a
 *   bad request can never silently drop the protocol of a real dispatch.
 */
export function selectDispatchKickoffContent(body: {
  rootId?: unknown;
  content?: unknown;
  visibleContent?: unknown;
  completionProtocol?: unknown;
  targetAppIds?: unknown;
}, rootRegistered: boolean): { content: string; protocol?: DispatchTurnProtocolRequest } {
  const content = String(body.content ?? '');
  const visible = typeof body.visibleContent === 'string' && body.visibleContent.trim()
    ? body.visibleContent : undefined;
  if (!rootRegistered && visible) return { content: visible };
  if (body.completionProtocol === undefined || !visible) return { content };
  const parsed = dispatchTurnProtocolRequestSchema.safeParse(body.completionProtocol);
  if (!parsed.success
    || parsed.data.dispatchRoot !== body.rootId
    || !Array.isArray(body.targetAppIds) || body.targetAppIds.length === 0) {
    return { content };
  }
  return { content: visible, protocol: parsed.data };
}

/**
 * Post a kickoff whose completion protocol rides as hidden context. The
 * pending record is written before `send` because the receiver can observe the
 * Lark event before `send` resolves. An ambiguous post retains its fence: the
 * provider may have delivered a replacement even if we did not get its ID.
 */
export async function deliverWithDispatchTurnProtocol(input: {
  dataDir: string;
  secret: string;
  sourceAppId: string;
  chatId: string;
  rootId: string;
  targetAppIds: string[];
  protocol: DispatchTurnProtocolRequest;
  send: () => Promise<string>;
  now?: () => number;
}): Promise<string> {
  const now = input.now ?? Date.now;
  const path = dispatchTurnProtocolStorePath(input.dataDir);
  let pending!: SignedDispatchTurnProtocol;
  await updateDispatchRegistry(path, store => {
    prune(store, now(), input.secret);
    const targetAppIds = [...new Set(input.targetAppIds)];
    const previous = reportRecords(store, input.secret).filter(p => p.rootId === input.rootId);
    const reportEpoch = 1 + previous.reduce((n, p) => Math.max(n, p.reportEpoch ?? 1), 0);
    pending = sign(input.secret, {
      ...dispatchTurnProtocolRequestSchema.parse(input.protocol),
      domain: DOMAIN, deliveryId: randomUUID(), issuedAt: now(), reportEpoch,
      sourceAppId: input.sourceAppId, chatId: input.chatId, rootId: input.rootId, targetAppIds,
    });
    store[`pending:${pending.payload.deliveryId}`] = pending;
  });
  const key = `pending:${pending.payload.deliveryId}`;
  const drop = () => updateDispatchRegistry(path, store => { delete store[key]; });
  let messageId: string;
  try {
    messageId = await input.send();
  } catch (error) {
    // A definite provider rejection or a local pre-provider fence proves the
    // kickoff was never posted: drop the pending so the previous bound kickoff
    // stays usable. Commit-unknown failures keep the fence (the message may
    // already exist) and block attribution until the successor settles.
    if (isProvablyUnsentWriteFailure(error)) await drop().catch(() => {});
    throw error;
  }
  try {
    await updateDispatchRegistry(path, store => {
      const registered = verify(input.secret, store[key]);
      if (registered?.deliveryId !== pending.payload.deliveryId || registered.messageId) {
        throw new Error('dispatch protocol registration is missing');
      }
      if (store[messageId] !== undefined) throw new Error('duplicate dispatch protocol message identity');
      store[messageId] = sign(input.secret, { ...pending.payload, messageId });
      delete store[key];
    });
  } catch {
    // The message is already posted. Losing the hidden protocol must not turn
    // a delivered task into a reported transport failure (the sender would
    // retry and duplicate it). Leave the pending report fence in place; do not
    // revive a previous kickoff when this one may already be in the session.
  }
  return messageId;
}

interface DirectKickoffIdentity {
  dataDir: string;
  secret: string;
  appId: string;
  sourceAppId: string;
  chatId: string;
  rootId: string;
  dispatchId: string;
}

function directKickoffRecord(store: Record<string, unknown>, input: DirectKickoffIdentity): DispatchTurnProtocolPayload | undefined {
  const exact = verify(input.secret, store[input.rootId]);
  return exact && exact.directDispatchId === input.dispatchId
    && exact.messageId === input.rootId && exact.rootId === input.rootId && exact.dispatchRoot === input.rootId
    && exact.sourceAppId === input.sourceAppId && exact.chatId === input.chatId && exact.resultDelivery === 'relay'
    && exact.targetAppIds.length === 1 && exact.targetAppIds[0] === input.appId && exact.reportEpoch
    ? exact : undefined;
}

/** The target already sent R. Bind its authenticated receipt without another provider write. */
export async function registerDirectDispatchKickoff(input: DirectKickoffIdentity & {
  sameTopicSendEnabled: boolean;
  assertSourceTurn(): void;
}): Promise<void> {
  await updateDispatchRegistrySync(dispatchTurnProtocolStorePath(input.dataDir), store => {
    input.assertSourceTurn();
    if (directKickoffRecord(store, input)) return;
    if (Object.hasOwn(store, input.rootId)
      || dispatchReportKickoffInStore(store, input).kind !== 'none') {
      throw new Error('direct dispatch kickoff conflicts with existing protocol');
    }
    store[input.rootId] = sign(input.secret, {
      domain: DOMAIN, deliveryId: randomUUID(), issuedAt: Date.now(), reportEpoch: 1,
      directDispatchId: input.dispatchId, sourceAppId: input.sourceAppId, chatId: input.chatId,
      targetAppIds: [input.appId], dispatchRoot: input.rootId, rootId: input.rootId, messageId: input.rootId,
      resultDelivery: 'relay', sameTopicSendEnabled: input.sameTopicSendEnabled,
    });
  });
}

function directKickoffIsHead(head: ReturnType<typeof readDispatchReportKickoff>, record?: DispatchTurnProtocolPayload): boolean {
  return !!record && head.kind === 'bound' && head.messageId === record.messageId && head.deliveryId === record.deliveryId;
}

/** A superseding --into fences a new fork even though the original record still verifies. */
export function readDirectDispatchKickoff(input: DirectKickoffIdentity, requireCurrent: boolean): string | undefined {
  const store = readReportStore(input.dataDir);
  if (!store) return;
  const record = directKickoffRecord(store, input);
  if (!record || (requireCurrent && !directKickoffIsHead(dispatchReportKickoffInStore(store, input), record))) return;
  return dispatchTurnProtocolContext(record, input.rootId);
}

export function canSettleDirectDispatchKickoff(input: DirectKickoffIdentity): boolean {
  const store = readReportStore(input.dataDir);
  if (!store) return false;
  const head = dispatchReportKickoffInStore(store, input);
  // Expiry may intervene between the source's registry and protocol writes.
  // An existing malformed record or an unavailable successor is never that gap.
  if (head.kind === 'none') return !Object.hasOwn(store, input.rootId);
  return directKickoffIsHead(head, directKickoffRecord(store, input));
}

/**
 * The protocol bound to this exact inbound message, if any. Waits (bounded)
 * only while a fresh pending record addressed to this bot in this thread
 * exists, i.e. while the sender is between posting and binding.
 */
export async function resolveDispatchTurnProtocol(input: {
  dataDir: string;
  secret: string;
  appId: string;
  chatId: string;
  rootId?: string;
  messageId: string;
  waitMs?: number;
  now?: () => number;
}): Promise<DispatchTurnProtocolRequest | undefined> {
  const now = input.now ?? Date.now;
  const deadline = now() + (input.waitMs ?? 5000);
  const addressed = (p: DispatchTurnProtocolPayload): boolean => p.chatId === input.chatId
    && p.rootId === input.rootId && input.rootId !== input.messageId
    && p.targetAppIds.includes(input.appId);
  for (;;) {
    const store = readStore(input.dataDir);
    const exact = verify(input.secret, store[input.messageId]);
    if (exact && exact.messageId === input.messageId && addressed(exact)) {
      return { dispatchRoot: exact.dispatchRoot, resultDelivery: exact.resultDelivery, sameTopicSendEnabled: exact.sameTopicSendEnabled };
    }
    const waiting = Object.entries(store).some(([key, raw]) => {
      if (!key.startsWith('pending:')) return false;
      const p = verify(input.secret, raw);
      return !!p && !p.messageId && addressed(p) && now() - p.issuedAt < PENDING_TTL_MS;
    });
    if (!waiting || now() >= deadline) return;
    await delay(25);
  }
}

export function dispatchTurnProtocolRegistration(input: {
  dataDir: string; secret: string; appId: string; chatId: string; rootId: string; messageId: string; sourceAppId?: string;
}): 'absent' | 'pending' | 'bound' | 'invalid' {
  const records = readStore(input.dataDir);
  const addressed = (payload: DispatchTurnProtocolPayload) => payload.chatId === input.chatId
    && payload.rootId === input.rootId
    && payload.targetAppIds.includes(input.appId)
    && (!input.sourceAppId || payload.sourceAppId === input.sourceAppId);
  if (Object.hasOwn(records, input.messageId)) {
    const exact = verify(input.secret, records[input.messageId]);
    if (exact && !exact.targetAppIds.includes(input.appId)) return 'absent';
    return exact && exact.messageId === input.messageId && addressed(exact)
      && Date.now() - exact.issuedAt < BOUND_TTL_MS ? 'bound' : 'invalid';
  }
  const pending = Object.entries(records).filter(([key, raw]) => {
    const payload = key.startsWith('pending:') ? verify(input.secret, raw) : undefined;
    return payload && !payload.messageId && addressed(payload);
  });
  if (pending.some(([, raw]) => Date.now() - verify(input.secret, raw)!.issuedAt < PENDING_TTL_MS)) return 'pending';
  return 'absent';
}

/**
 * Hidden-context block for one inbound message, or '' when it is not a bound
 * dispatch kickoff. A zero-injection bot gets nothing (its daemon reports the
 * final answer automatically). Store/secret failures degrade to '' — the turn
 * itself must never fail because the protocol could not be read.
 */
export async function dispatchTurnProtocolContextForInbound(input: {
  dataDir: string;
  loadSecret: () => string;
  appId: string;
  chatId: string;
  rootId?: string;
  messageId?: string;
  zeroInjection: boolean;
  waitMs?: number;
}): Promise<string> {
  if (input.zeroInjection || !input.messageId) return '';
  try {
    const protocol = await resolveDispatchTurnProtocol({
      dataDir: input.dataDir, secret: input.loadSecret(), appId: input.appId, chatId: input.chatId,
      rootId: input.rootId, messageId: input.messageId, waitMs: input.waitMs,
    });
    return protocol ? dispatchTurnProtocolContext(protocol, input.messageId) : '';
  } catch {
    return '';
  }
}

/**
 * Whether a registered-dispatch kickoff addressed to `appId` was posted into
 * this topic (a signed, bound protocol record exists). Records are only bound
 * for roots that had a verified registry binding at send time, so this is
 * daemon-side proof that the topic is a dispatch topic even after its registry
 * entry is gone — independent of whether the reporting CLI named the root.
 */
export function hasBoundDispatchKickoff(input: {
  dataDir: string;
  secret: string;
  appId: string;
  chatId: string;
  rootId: string;
}): boolean {
  return Object.entries(readStore(input.dataDir)).some(([key, raw]) => {
    if (key.startsWith('pending:')) return false;
    const p = verify(input.secret, raw);
    return !!p && p.messageId === key && p.chatId === input.chatId
      && p.rootId === input.rootId && p.targetAppIds.includes(input.appId);
  });
}

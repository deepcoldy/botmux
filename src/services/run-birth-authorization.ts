import { createHash, randomUUID } from 'node:crypto';
import type { CreatorBirthFacts } from './creator-birth.js';
import type { TrustedCaller } from '../types.js';
import { creatorFactsFromTrustedCaller } from './creator-birth.js';
import type { RunChatBinding } from '../workflows/v3/grill-state.js';

/** Internal receiver handles. JSON, a brand, PID and the transport key are not authority. */
export interface ReceiverBirthEvent { readonly eventId: string }
export interface ReceiverRunBirthAuthorization { readonly authorizationNonce: string }
export interface RunBirthScope {
  source: { kind: string; workflowId?: string; revisionId?: string };
  dag?: unknown;
  spec?: unknown;
  resolvedParams?: unknown;
}
export interface RunBirthContext {
  receiverBot: string;
  runId: string;
  binding: ReturnType<typeof canonicalRunBirthBinding>;
  sessionId: string | null;
  turnId: string | null;
  birthEventId: string;
  action: string;
  scopeDigest: string;
  generation: number | null;
  dispatchAttempt: number | null;
  dispatchDigest: string | null;
}
interface EventEvidence { receiverBot: string; chatId: string; eventId: string; facts?: CreatorBirthFacts }
export interface RunBirthEvidence {
  context: RunBirthContext;
  facts?: CreatorBirthFacts;
  issuedAt: number;
  expiresAt: number;
  authorizationNonce: string;
}
const eventEvidence = new WeakMap<ReceiverBirthEvent, EventEvidence>();
const nativeEvents = new Map<string, ReceiverBirthEvent>();
const authorizations = new WeakMap<ReceiverRunBirthAuthorization, { evidence: RunBirthEvidence; stable: () => boolean }>();
const eventAuthorizations = new WeakMap<ReceiverBirthEvent, Map<string, ReceiverRunBirthAuthorization>>();
const eventKey = (app: string, chat: string, event: string) => JSON.stringify([app, chat, event]);
export function canonicalRunBirthBinding(binding?: RunChatBinding) {
  return binding ? { larkAppId: binding.larkAppId, chatId: binding.chatId,
    chatType: binding.chatType ?? null, rootMessageId: binding.rootMessageId ?? null,
    sessionId: binding.sessionId ?? null, ownerOpenId: binding.ownerOpenId ?? null } : null;
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]));
  return value;
}
export const runBirthDigest = (value: unknown): string => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
export const runBirthScopeDigest = (scope: RunBirthScope): string => runBirthDigest(scope);

function recordEvent(evidence: EventEvidence): ReceiverBirthEvent {
  const key = eventKey(evidence.receiverBot, evidence.chatId, evidence.eventId);
  const prior = nativeEvents.get(key);
  if (prior) {
    if (runBirthDigest(eventEvidence.get(prior)) !== runBirthDigest(evidence)) throw new Error('receiver birth event identity changed');
    return prior;
  }
  const event = Object.freeze({ eventId: evidence.eventId });
  eventEvidence.set(event, structuredClone(evidence)); nativeEvents.set(key, event);
  // Losing a receiver-local event fails attribution closed, never falls back to history.
  if (nativeEvents.size > 8192) nativeEvents.delete(nativeEvents.keys().next().value!);
  return event;
}
/** Call only at actual receiver-native authenticated event ingress, not history/preview replay. */
export function recordReceiverNativeBirthEvent(input: {
  receiverBot: string; chatId: string; eventId: string; caller?: TrustedCaller; source?: 'im' | 'listener_history';
}): ReceiverBirthEvent {
  const facts = creatorFactsFromTrustedCaller(input.receiverBot, input.caller, input.eventId, input.source);
  return recordEvent({ receiverBot: input.receiverBot, chatId: input.chatId, eventId: input.eventId, facts });
}
/** Receiver-owned scheduler/connector event; delegated human operation actors do not change its class. */
export function recordReceiverServiceBirthEvent(input: {
  receiverBot: string; chatId: string; eventId: string; serviceId: string;
}): ReceiverBirthEvent {
  return recordEvent({ ...input, facts: { receiverBot: input.receiverBot, kind: 'connector/service',
    stableId: input.serviceId, source: 'service', evidenceId: input.eventId } });
}
export function receiverBirthEventForTurn(receiverBot: string, chatId: string, actualTurnId: string): ReceiverBirthEvent | undefined {
  return nativeEvents.get(eventKey(receiverBot, chatId, actualTurnId));
}
export function receiverBirthEventFacts(event: ReceiverBirthEvent): CreatorBirthFacts | undefined {
  const evidence = eventEvidence.get(event);
  return evidence?.facts ? structuredClone(evidence.facts) : undefined;
}
/** The receiver verifies action/binding and stability before creating this closure-backed handle. */
export function issueReceiverRunBirthAuthorization(input: {
  event: ReceiverBirthEvent; runId: string; binding: RunChatBinding; action: string; scope: RunBirthScope;
  sessionId: string | null; turnId: string; generation?: number; dispatchAttempt?: number;
  dispatch?: unknown; stable?: () => boolean; now?: number;
}): ReceiverRunBirthAuthorization {
  const native = eventEvidence.get(input.event);
  if (!native || native.receiverBot !== input.binding.larkAppId || native.chatId !== input.binding.chatId
    || native.eventId !== input.turnId || (input.binding.sessionId ?? null) !== input.sessionId
    || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(input.runId)) throw new Error('run birth event/context mismatch');
  const stable = input.stable ?? (() => true);
  if (!stable()) throw new Error('run birth current authorization changed');
  const now = input.now ?? Date.now();
  const evidence: RunBirthEvidence = {
    context: { receiverBot: native.receiverBot, runId: input.runId, binding: canonicalRunBirthBinding(input.binding),
      sessionId: input.sessionId, turnId: input.turnId, birthEventId: native.eventId,
      action: input.action, scopeDigest: runBirthScopeDigest(input.scope), generation: input.generation ?? null,
      dispatchAttempt: input.dispatchAttempt ?? null, dispatchDigest: input.dispatch === undefined ? null : runBirthDigest(input.dispatch) },
    facts: native.facts, issuedAt: now, expiresAt: now + 60_000, authorizationNonce: randomUUID(),
  };
  const key = runBirthDigest(evidence.context);
  let issued = eventAuthorizations.get(input.event);
  if (!issued) { issued = new Map(); eventAuthorizations.set(input.event, issued); }
  const retry = issued.get(key);
  if (retry) return retry; // exact same action/context retries keep the original single-use nonce
  const handle = Object.freeze({ authorizationNonce: evidence.authorizationNonce });
  authorizations.set(handle, { evidence: structuredClone(evidence), stable });
  issued.set(key, handle);
  return handle;
}
/** Only the exact receiver-created object redeems; copied/deserialized handles have no evidence. */
export function receiverRunBirthEvidence(handle: ReceiverRunBirthAuthorization): RunBirthEvidence | undefined {
  const entry = authorizations.get(handle);
  return entry && entry.stable() ? structuredClone(entry.evidence) : undefined;
}

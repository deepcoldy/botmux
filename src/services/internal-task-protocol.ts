import { createHash } from 'node:crypto';

/** Reserved wire prefix: malformed/unsupported envelopes never become chat prompts. */
export const INTERNAL_TASK_PREFIX = 'BOTMUX_INTERNAL_TASK:';
export const INTERNAL_TASK_KINDS = [
  'OFFER', 'ACK', 'STARTED', 'HEARTBEAT', 'PROGRESS', 'RESULT', 'CANCEL', 'RECEIPT', 'PRESENCE', 'BLOCKED', 'RESUMED', 'USAGE', 'CONFIRMATION', 'STOPPED',
] as const;
export type InternalTaskEventKind = typeof INTERNAL_TASK_KINDS[number];
export const PRESENCE_TTL_MS = 3 * 60_000;
export const EXECUTION_IDLE_MS = 5 * 60_000;

/** Presence and heartbeat samples are frozen per UTC minute. A late retry
 * cannot mint a fresh lease. Reject clocks more than a minute ahead, and
 * never use a time later than the receiving host's own observation. */
export function internalSampleTime(sample: unknown, now: number, ttl: number): number | undefined {
  if (typeof sample !== 'number' || !Number.isSafeInteger(sample) || sample < 0
    || sample > now + 60_000 || now - sample >= ttl) return;
  return Math.min(sample, now);
}

export function heartbeatTime(event: InternalTaskEnvelope, now: number): number | undefined {
  const at = event.payload.observedAt;
  if (at !== (event.seq - 4) * 60_000) return;
  return internalSampleTime(at, now, EXECUTION_IDLE_MS);
}
export interface InternalTaskEnvelope {
  version: 1;
  eventId: string;
  kind: InternalTaskEventKind;
  taskId: string;
  parentTaskId: string;
  attempt: number;
  planRevision: number;
  seq: number;
  sourceAppId: string;
  targetAppId: string;
  executionChatId: string;
  executionRootId: string;
  payload: Record<string, unknown>;
}
export interface InternalTaskIngressIdentity {
  /** From authenticated provider event/mapping, NEVER from message text. */
  verifiedSourceAppId?: string;
  senderType: string;
  receiverAppId: string;
  chatId: string;
  /** Provider root_id, or message_id for the initial topic seed. */
  rootId: string;
  /** Configured stable identities; may include agents on other machines. */
  allowedAppIds: ReadonlySet<string>;
  fixedChatId: string;
}
export type InternalTaskAdmission =
  | { kind: 'ordinary' }
  | { kind: 'rejected'; reason: string }
  | { kind: 'accepted'; envelope: InternalTaskEnvelope; fingerprint: string };

const fields = new Set(['version', 'eventId', 'kind', 'taskId', 'parentTaskId', 'attempt',
  'planRevision', 'seq', 'sourceAppId', 'targetAppId', 'executionChatId', 'executionRootId', 'payload']);
const idFields = ['eventId', 'taskId', 'parentTaskId', 'sourceAppId', 'targetAppId',
  'executionChatId', 'executionRootId'] as const;
/** The registry/planner and wire boundary must agree before a plan is durable. */
export function isInternalTaskId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(value);
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (record(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

function internalTaskEnvelopeError(parsed: unknown): string | undefined {
  if (!record(parsed) || ![Object.prototype, null].includes(Object.getPrototypeOf(parsed))) return 'invalid_envelope';
  if (parsed.version !== 1) return 'unsupported_version';
  if (Object.keys(parsed).some(key => !fields.has(key))) return 'unknown_field';
  if (idFields.some(key => !isInternalTaskId(parsed[key]))) return 'invalid_identity_field';
  if (!INTERNAL_TASK_KINDS.includes(parsed.kind as InternalTaskEventKind)) return 'unsupported_kind';
  if (['attempt', 'planRevision', 'seq'].some(key => !Number.isSafeInteger(parsed[key]) || (parsed[key] as number) < 1)) return 'invalid_counter';
  if (!record(parsed.payload)) return 'invalid_payload';
  // Bound nesting before recursive canonicalization; an untrusted nested payload
  // must be rejected, never throw out of host ingestion.
  const pending: Array<{ value: unknown; depth: number }> = [{ value: parsed.payload, depth: 0 }];
  const seen = new WeakSet<object>();
  while (pending.length > 0) {
    const { value, depth } = pending.pop()!;
    if (depth > 32) return 'payload_too_deep';
    if (typeof value === 'number' && !Number.isFinite(value)) return 'invalid_payload_number';
    if (value === null || ['string', 'boolean', 'number'].includes(typeof value)) continue;
    if (!Array.isArray(value) && !record(value)) return 'invalid_payload_value';
    if (seen.has(value)) return 'invalid_payload_graph';
    seen.add(value);
    if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return 'invalid_payload_value';
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (Reflect.ownKeys(value).some(key => typeof key === 'symbol')
      || Object.values(descriptors).some(descriptor => !Object.hasOwn(descriptor, 'value'))) return 'invalid_payload_value';
    if (Array.isArray(value) && Object.keys(value).length !== value.length) return 'invalid_payload_value';
    for (const child of Object.values(value)) pending.push({ value: child, depth: depth + 1 });
  }
  return undefined;
}

/** Shared schema gate for transport AND persisted/runtime callers. */
export function isInternalTaskEnvelope(value: unknown): value is InternalTaskEnvelope {
  return internalTaskEnvelopeError(value) === undefined;
}

/** Caller supplies decoded text after removing provider mention markup only.
 * No signature/auth claim in the payload can grant admission. Caller must persist
 * accepted events before ACK; this function intentionally performs no I/O.
 */
export function admitInternalTaskMessage(text: string, host: InternalTaskIngressIdentity): InternalTaskAdmission {
  const body = text.trimStart();
  if (!body.startsWith(INTERNAL_TASK_PREFIX)) return { kind: 'ordinary' };
  const reject = (reason: string): InternalTaskAdmission => ({ kind: 'rejected', reason });
  if (Buffer.byteLength(body, 'utf8') > 256 * 1024) return reject('envelope_too_large');
  if (!['app', 'bot'].includes(host.senderType) || !host.verifiedSourceAppId) return reject('unverified_source');
  if (host.chatId !== host.fixedChatId) return reject('wrong_collaboration_chat');
  if (!host.allowedAppIds.has(host.verifiedSourceAppId) || !host.allowedAppIds.has(host.receiverAppId)) return reject('unregistered_agent');
  let parsed: unknown;
  try { parsed = JSON.parse(body.slice(INTERNAL_TASK_PREFIX.length)); }
  catch { return reject('malformed_json'); }
  const schemaError = internalTaskEnvelopeError(parsed);
  if (schemaError) return reject(schemaError);
  const validated = parsed as InternalTaskEnvelope;
  if (validated.sourceAppId !== host.verifiedSourceAppId) return reject('source_mismatch');
  if (validated.targetAppId !== host.receiverAppId) return reject('target_mismatch');
  if (validated.sourceAppId === validated.targetAppId) return reject('self_loop');
  if (validated.executionChatId !== host.chatId || validated.executionRootId !== host.rootId) return reject('execution_location_mismatch');
  const envelope = parsed as unknown as InternalTaskEnvelope;
  return { kind: 'accepted', envelope, fingerprint: internalTaskFingerprint(envelope) };
}

export function internalTaskFingerprint(envelope:InternalTaskEnvelope):string { return createHash('sha256').update(canonical(envelope)).digest('hex'); }

/** Receiver-scoped event key. Persist fingerprint atomically with state changes.
 * Altered content reusing an event ID is a conflict, not a second execution.
 */
export function internalTaskEventKey(envelope: InternalTaskEnvelope): string {
  return JSON.stringify([envelope.targetAppId, envelope.sourceAppId, envelope.eventId]);
}
export function classifyInternalTaskReplay(previousFingerprint: string | undefined, fingerprint: string): 'new' | 'duplicate' | 'conflict' {
  return previousFingerprint === undefined ? 'new' : previousFingerprint === fingerprint ? 'duplicate' : 'conflict';
}

/** Opt-in receive-only host transport. No worker execution is implied. */
export interface InternalTaskIngressConfig {
  enabled: boolean;
  fixedChatId: string;
  /** Outbound only. Upgrade all receivers in the fixed group before enabling. */
  presentation?: 'text' | 'card';
  peers: Array<{ appId: string; receiverOpenId?: string; unionId?: string }>;
}
export interface InternalTaskProviderInput {
  text: string;
  receiverAppId: string;
  messageId: string;
  chatId: string;
  rootId: string;
  sender: { type: string; appId?: string; openId?: string; unionId?: string };
}
export type InternalTaskIngressHandler = (input: InternalTaskProviderInput) => Promise<
  { kind: 'consumed' } | { kind: 'retry'; reason: string }>;

/** Stable App ID mapping is receiver-owned configuration, never name discovery.
 * Conflicting provider evidence fails closed, even if one identity matches. */
export function resolveInternalTaskSource(input: InternalTaskProviderInput, config: InternalTaskIngressConfig): string | undefined {
  if (!['app', 'bot'].includes(input.sender.type)) return undefined;
  const candidates = config.peers.filter(peer => peer.appId === input.sender.appId
    || (!!peer.receiverOpenId && peer.receiverOpenId === input.sender.openId)
    || (!!peer.unionId && peer.unionId === input.sender.unionId));
  if (candidates.length !== 1) return undefined;
  const peer = candidates[0];
  if (input.sender.appId && input.sender.appId !== peer.appId) return undefined;
  if (input.sender.openId && peer.receiverOpenId && input.sender.openId !== peer.receiverOpenId) return undefined;
  if (input.sender.unionId && peer.unionId && input.sender.unionId !== peer.unionId) return undefined;
  return peer.appId;
}

/** Invalid opt-in configuration disables this path rather than crashing startup. */
export function validInternalTaskIngressConfig(value: unknown): value is InternalTaskIngressConfig {
  if (!record(value) || value.enabled !== true || typeof value.fixedChatId !== 'string'
    || (value.presentation !== undefined && value.presentation !== 'text' && value.presentation !== 'card')
    || !/^oc_[A-Za-z0-9_-]+$/.test(value.fixedChatId) || !Array.isArray(value.peers) || value.peers.length === 0) return false;
  const apps = new Set<string>(), opens = new Set<string>(), unions = new Set<string>();
  for (const peer of value.peers) {
    if (!record(peer) || typeof peer.appId !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/.test(peer.appId)
      || apps.has(peer.appId)) return false;
    apps.add(peer.appId);
    for (const [field, seen] of [['receiverOpenId', opens], ['unionId', unions]] as const) {
      const identity = peer[field];
      if (identity === undefined) continue;
      if (typeof identity !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/.test(identity) || seen.has(identity)) return false;
      seen.add(identity);
    }
  }
  return true;
}

/** Decode the machine text wire without the ordinary chat mention/name rewriter.
 * Only provider-stamped addressing keys BEFORE the protocol prefix are removed.
 * The prefix and every subsequent character (including trailing whitespace) are
 * returned verbatim. Display names and unknown placeholders are not identities.
 */
export function extractInternalTaskProtocolText(message: unknown): string | undefined {
  if (!record(message) || message.message_type !== 'text' || typeof message.content !== 'string') return undefined;
  let content: unknown;
  try { content = JSON.parse(message.content); } catch { return undefined; }
  if (!record(content) || typeof content.text !== 'string') return undefined;
  const text = content.text;
  const keys: string[] = [];
  if (Array.isArray(message.mentions)) {
    for (const mention of message.mentions) {
      if (!record(mention) || typeof mention.key !== 'string' || !/^@[^\s]+$/.test(mention.key)
        || !record(mention.id)) continue;
      const identity = mention.id;
      if (['open_id', 'app_id', 'user_id', 'union_id'].some(field => typeof identity[field] === 'string' && identity[field].length > 0)) {
        keys.push(mention.key);
      }
    }
    keys.sort((a, b) => b.length - a.length);
  }
  let offset = 0;
  while (offset < text.length) {
    while (offset < text.length && /\s/u.test(text[offset])) offset++;
    if (text.startsWith(INTERNAL_TASK_PREFIX, offset)) return text.slice(offset);
    const key = keys.find(candidate => text.startsWith(candidate, offset)
      && (offset + candidate.length === text.length || /\s/u.test(text[offset + candidate.length])
        || text.startsWith(INTERNAL_TASK_PREFIX, offset + candidate.length)));
    if (!key) return undefined;
    offset += key.length;
  }
  return undefined;
}

/** A post is not a valid wire. Recognize reserved content only to quarantine it;
 * never flatten/rewrite a rich post into an apparently authenticated text wire. */
export function isUnsupportedInternalTaskWire(message: unknown): boolean {
  if (!record(message) || message.message_type !== 'post' || typeof message.content !== 'string') return false;
  let content: unknown;
  try { content = JSON.parse(message.content); } catch { return false; }
  const pending: unknown[] = [content];
  while (pending.length > 0) {
    const item = pending.pop();
    if (Array.isArray(item)) { for (const value of item) pending.push(value); }
    else if (record(item)) {
      if (['text', 'title'].some(key => typeof item[key] === 'string' && item[key].includes(INTERNAL_TASK_PREFIX))) return true;
      for (const value of Object.values(item)) if (Array.isArray(value) || record(value)) pending.push(value);
    }
  }
  return false;
}

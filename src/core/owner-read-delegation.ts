/**
 * Owner read delegation for collaborating Super-Agent workers.
 *
 * Owner -> Router -> Worker: the Router signs one exact worker turn's
 * requester (the Router Owner) and the Worker daemon verifies the signature,
 * the exact delivery binding and that the requester is its own Owner before
 * allowing read-only `lark-cli --as user` calls through the host-managed
 * Owner profile. No token is copied to the worker: the daemon proxies the
 * read-only API requests and returns only responses.
 *
 * Default off. Enabling requires an explicit global policy with an allowlist
 * of worker app ids and the existing authorized profile app id.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

export const OWNER_READ_DELEGATION_DOMAIN = 'botmux.superagent-owner-read.v1' as const;
export const OWNER_READ_DELEGATION_MAX_AGE_MS = 24 * 60 * 60_000;
export const OWNER_READ_DELEGATION_FUTURE_SKEW_MS = 5 * 60_000;

const appIdSchema = z.string().regex(/^cli_[A-Za-z0-9_-]{1,128}$/);
const chatIdSchema = z.string().regex(/^oc_[A-Za-z0-9_-]{1,128}$/);
const messageIdSchema = z.string().regex(/^om_[A-Za-z0-9_-]{1,128}$/);
const unionIdSchema = z.string().regex(/^on_[A-Za-z0-9_-]{1,128}$/);
const ticketIdSchema = z.string().regex(/^T-[1-9][0-9]*$/);
const nonEmpty = z.string().min(1).max(256);
const documentIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);

/** Document edit operations the Owner delegation may authorize. Keep this narrow:
 *  only the targeted existing-document update command, never create/delete/share. */
export const OWNER_DOCUMENT_EDIT_OPERATIONS = ['docs +update'] as const;
const ownerDocumentEditOperationSchema = z.enum(['docs +update']);
export const ownerDocumentEditGrantSchema = z.object({
  documentId: documentIdSchema,
  operations: z.array(ownerDocumentEditOperationSchema).min(1).max(OWNER_DOCUMENT_EDIT_OPERATIONS.length),
}).strict();
export type OwnerDocumentEditGrant = z.infer<typeof ownerDocumentEditGrantSchema>;

export const ownerReadDelegationPayloadSchema = z.object({
  domain: z.literal(OWNER_READ_DELEGATION_DOMAIN),
  routerAppId: appIdSchema,
  routerSessionId: nonEmpty.optional(),
  routerTurnId: nonEmpty,
  ticketId: ticketIdSchema,
  turnId: nonEmpty,
  workerAppId: appIdSchema,
  workerChatId: chatIdSchema,
  workerThreadRoot: messageIdSchema.optional(),
  requesterUnionId: unionIdSchema,
  issuedAt: z.number().int().nonnegative(),
  documentEdit: ownerDocumentEditGrantSchema.optional(),
}).strict();
export type OwnerReadDelegationPayload = z.infer<typeof ownerReadDelegationPayloadSchema>;
export interface SignedOwnerReadDelegation {
  payload: OwnerReadDelegationPayload;
  signature: string;
}

/** Global policy (`~/.botmux/config.json` → ownerReadDelegation). */
export interface OwnerReadDelegationGlobalConfig {
  enabled?: boolean;
  /** Explicit worker app allowlist. Any bot not listed never receives or uses the delegation. */
  allowedWorkerAppIds?: string[];
  /** Existing bot app whose Owner user grant is reused for read-only proxying. */
  managedProfileAppId?: string;
}

/** Parse the global policy on the forgiving read path: invalid entries are dropped,
 *  never widened, and the feature stays off unless explicitly enabled with both
 *  an allowlist and a managed profile app. */
export function normalizeOwnerReadDelegationConfig(raw: unknown): OwnerReadDelegationGlobalConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const out: OwnerReadDelegationGlobalConfig = {};
  if (rec.enabled === true) out.enabled = true;
  else if (rec.enabled === false) out.enabled = false;
  if (Array.isArray(rec.allowedWorkerAppIds)) {
    const ids = [...new Set(rec.allowedWorkerAppIds.filter((value): value is string => appIdSchema.safeParse(value).success))];
    if (ids.length > 0) out.allowedWorkerAppIds = ids;
  }
  if (appIdSchema.safeParse(rec.managedProfileAppId).success) {
    out.managedProfileAppId = rec.managedProfileAppId as string;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function ownerReadDelegationEnabledForWorker(
  config: OwnerReadDelegationGlobalConfig | undefined,
  workerAppId: string,
): config is Required<Pick<OwnerReadDelegationGlobalConfig, 'managedProfileAppId'>> & OwnerReadDelegationGlobalConfig {
  return config?.enabled === true
    && !!config.managedProfileAppId
    && (config.allowedWorkerAppIds ?? []).includes(workerAppId);
}

export function ownerDocumentEditEnabledForWorker(
  config: OwnerReadDelegationGlobalConfig | undefined,
  workerAppId: string,
): config is Required<Pick<OwnerReadDelegationGlobalConfig, 'managedProfileAppId'>> & OwnerReadDelegationGlobalConfig {
  return ownerReadDelegationEnabledForWorker(config, workerAppId);
}

export function signOwnerReadDelegation(secret: string, value: OwnerReadDelegationPayload): SignedOwnerReadDelegation {
  if (!secret) throw new Error('missing owner read delegation signing key');
  const payload = ownerReadDelegationPayloadSchema.parse(value);
  const signature = createHmac('sha256', secret).update(JSON.stringify(payload)).digest('base64url');
  return { payload, signature };
}

/** Same age/future-skew window for mint-time verification and IPC-time re-checks. */
export function ownerReadDelegationFreshAt(issuedAt: number, now = Date.now()): boolean {
  return Number.isFinite(issuedAt)
    && issuedAt <= now + OWNER_READ_DELEGATION_FUTURE_SKEW_MS
    && now - issuedAt <= OWNER_READ_DELEGATION_MAX_AGE_MS;
}

export function verifyOwnerReadDelegation(
  secret: string,
  raw: unknown,
  now = Date.now(),
): OwnerReadDelegationPayload | undefined {
  try {
    if (!secret || !raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const signed = raw as SignedOwnerReadDelegation;
    const expected = signOwnerReadDelegation(secret, signed.payload);
    const a = Buffer.from(expected.signature, 'base64url');
    const b = Buffer.from(signed.signature, 'base64url');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return;
    const payload = expected.payload;
    if (!ownerReadDelegationFreshAt(payload.issuedAt, now)) return;
    return payload;
  } catch { return undefined; }
}

export function ownerReadDelegationMatches(
  payload: OwnerReadDelegationPayload,
  expected: {
    ticketId: string;
    turnId: string;
    workerAppId: string;
    workerChatId: string;
    workerThreadRoot?: string;
  },
): boolean {
  return payload.ticketId === expected.ticketId
    && payload.turnId === expected.turnId
    && payload.workerAppId === expected.workerAppId
    && payload.workerChatId === expected.workerChatId
    && payload.workerThreadRoot === expected.workerThreadRoot;
}

export interface OwnerReadTurnIdentity {
  workerAppId: string;
  /** Owner's open_id in the worker application. */
  ownerOpenId: string;
  ownerUnionId: string;
  routerAppId: string;
  routerSessionId?: string;
  routerTurnId: string;
  ticketId: string;
  turnId: string;
  workerChatId: string;
  workerThreadRoot?: string;
  managedProfileAppId: string;
  issuedAt: number;
  source: 'delegated' | 'owner_turn';
  /** Exact document edit grant carried by a signed delegation, when present. */
  documentEdit?: OwnerDocumentEditGrant;
}

export interface MintOwnerReadDelegationInput {
  secret: string;
  config: OwnerReadDelegationGlobalConfig | undefined;
  routerAppId: string;
  routerSessionId?: string;
  routerTurnId: string;
  ticketId: string;
  turnId: string;
  workerAppId: string;
  workerChatId: string;
  workerThreadRoot?: string;
  requesterOpenId?: string;
  routerOwnerOpenId?: string;
  /** Explicit Owner document edit authorization for this turn. */
  documentEdit?: { documentId: string; operations?: readonly string[] };
  resolveUnionId: (appId: string, openId: string) => Promise<string | null>;
  now?: number;
}

/** Router side: mint only for the Router Owner's current turn and an allowlisted worker. */
export async function mintOwnerReadDelegation(
  input: MintOwnerReadDelegationInput,
): Promise<SignedOwnerReadDelegation | undefined> {
  if (!ownerReadDelegationEnabledForWorker(input.config, input.workerAppId)) return;
  if (!input.requesterOpenId || !input.routerOwnerOpenId || input.requesterOpenId !== input.routerOwnerOpenId) return;
  let unionId: string | null = null;
  try { unionId = await input.resolveUnionId(input.routerAppId, input.requesterOpenId); } catch { return; }
  if (!unionId || !unionIdSchema.safeParse(unionId).success) return;
  let documentEdit: OwnerDocumentEditGrant | undefined;
  if (input.documentEdit && ownerDocumentEditEnabledForWorker(input.config, input.workerAppId)) {
    try {
      documentEdit = ownerDocumentEditGrantSchema.parse({
        documentId: input.documentEdit.documentId,
        operations: input.documentEdit.operations ?? [...OWNER_DOCUMENT_EDIT_OPERATIONS],
      });
    } catch { return; }
  }
  try {
    return signOwnerReadDelegation(input.secret, {
      domain: OWNER_READ_DELEGATION_DOMAIN,
      routerAppId: input.routerAppId,
      ...(input.routerSessionId ? { routerSessionId: input.routerSessionId } : {}),
      routerTurnId: input.routerTurnId,
      ticketId: input.ticketId,
      turnId: input.turnId,
      workerAppId: input.workerAppId,
      workerChatId: input.workerChatId,
      ...(input.workerThreadRoot ? { workerThreadRoot: input.workerThreadRoot } : {}),
      requesterUnionId: unionId,
      issuedAt: input.now ?? Date.now(),
      ...(documentEdit ? { documentEdit } : {}),
    });
  } catch { return; }
}

export type WorkerDelegationRefusal =
  | 'policy_off'
  | 'worker_not_allowed'
  | 'invalid_delegation'
  | 'binding_mismatch'
  | 'owner_unresolved'
  | 'requester_not_owner';

export async function verifyWorkerOwnerReadDelegation(input: {
  secret: string;
  config: OwnerReadDelegationGlobalConfig | undefined;
  raw: unknown;
  workerAppId: string;
  ticketId: string;
  turnId: string;
  workerChatId: string;
  workerThreadRoot?: string;
  workerOwnerOpenId: string | undefined;
  workerOwnerUnionMatches: (unionId: string) => boolean | Promise<boolean>;
  now?: number;
}): Promise<{ ok: true; identity: OwnerReadTurnIdentity } | { ok: false; reason: WorkerDelegationRefusal }> {
  if (input.config?.enabled !== true) return { ok: false, reason: 'policy_off' };
  if (!ownerReadDelegationEnabledForWorker(input.config, input.workerAppId)) return { ok: false, reason: 'worker_not_allowed' };
  const payload = verifyOwnerReadDelegation(input.secret, input.raw, input.now);
  if (!payload) return { ok: false, reason: 'invalid_delegation' };
  if (!ownerReadDelegationMatches(payload, input)) return { ok: false, reason: 'binding_mismatch' };
  if (!input.workerOwnerOpenId) return { ok: false, reason: 'owner_unresolved' };
  let matches = false;
  try { matches = await input.workerOwnerUnionMatches(payload.requesterUnionId); } catch { matches = false; }
  if (!matches) return { ok: false, reason: 'requester_not_owner' };
  return {
    ok: true,
    identity: {
      workerAppId: input.workerAppId,
      ownerOpenId: input.workerOwnerOpenId,
      ownerUnionId: payload.requesterUnionId,
      routerAppId: payload.routerAppId,
      ...(payload.routerSessionId ? { routerSessionId: payload.routerSessionId } : {}),
      routerTurnId: payload.routerTurnId,
      ticketId: payload.ticketId,
      turnId: payload.turnId,
      workerChatId: payload.workerChatId,
      ...(payload.workerThreadRoot ? { workerThreadRoot: payload.workerThreadRoot } : {}),
      managedProfileAppId: input.config.managedProfileAppId!,
      issuedAt: payload.issuedAt,
      source: 'delegated',
      ...(payload.documentEdit ? { documentEdit: payload.documentEdit } : {}),
    },
  };
}

// Daemon-local references to verified per-turn Owner read delegations. Keyed by
// session + turn; never serialized, never read from CLI input or disk.
const delegations = new Map<string, Map<string, OwnerReadTurnIdentity>>();

function canonicalDataDir(dir: string): string {
  try { return realpathSync(dir); } catch { return resolve(dir); }
}

const sessionKey = (dataDir: string, sessionId: string) => JSON.stringify([canonicalDataDir(dataDir), sessionId]);

export function rememberOwnerReadTurnDelegation(
  dataDir: string, sessionId: string, turnId: string | undefined, identity?: OwnerReadTurnIdentity,
): void {
  if (!turnId) return;
  const key = sessionKey(dataDir, sessionId);
  if (!identity) { delegations.get(key)?.delete(turnId); return; }
  let turns = delegations.get(key);
  if (!turns) {
    if (delegations.size >= 512) delegations.delete(delegations.keys().next().value!);
    turns = new Map(); delegations.set(key, turns);
  }
  turns.set(turnId, { ...identity });
  if (turns.size > 64) turns.delete(turns.keys().next().value!);
}

export function getOwnerReadTurnDelegation(
  dataDir: string, sessionId: string, turnId: string,
): OwnerReadTurnIdentity | undefined {
  const identity = delegations.get(sessionKey(dataDir, sessionId))?.get(turnId);
  return identity ? { ...identity } : undefined;
}

export function clearOwnerReadTurnDelegations(dataDir: string, sessionId: string): void {
  delegations.delete(sessionKey(dataDir, sessionId));
}

export type OwnerReadTurnResolution =
  | { ok: true; identity: OwnerReadTurnIdentity; source: 'delegated' | 'owner_turn' }
  | { ok: false; reason: 'policy_off' | 'worker_not_allowed' | 'owner_unresolved' | 'provenance_incomplete'
      | 'other_speaker' | 'delegation_mismatch' | 'delegation_expired' | 'requester_not_owner' | 'no_requester' };

/** Resolve whether the current turn's `--as user` read may use the host-managed
 *  Owner grant. Both a signed Owner->Router->Worker delegation and a direct human
 *  Owner turn are accepted; anyone else (or any mismatched/stale delegation) is refused. */
export async function resolveOwnerReadTurn(input: {
  config: OwnerReadDelegationGlobalConfig | undefined;
  workerAppId: string;
  workerChatId: string;
  ownerOpenId: string | undefined;
  turnId: string;
  liveOrigin?: {
    trustedCaller?: { senderType?: string; requestUserOpenId?: string } | null;
    callerOpenId?: string;
    speakers?: readonly { openId: string }[];
    provenanceIncomplete?: boolean;
  };
  delegatedRecord?: OwnerReadTurnIdentity;
  hasDispatchDelegation?: boolean;
  /** Super-Agent Worker turns must present their verified signed delegation;
   *  synthetic session/ticket-owner provenance cannot authorize a direct Owner read. */
  requireSignedDelegation?: boolean;
  workerOwnerUnionMatches: (unionId: string) => boolean | Promise<boolean>;
  resolveOwnerUnionId: (openId: string) => Promise<string | null>;
}): Promise<OwnerReadTurnResolution> {
  if (input.config?.enabled !== true || !input.config.managedProfileAppId) return { ok: false, reason: 'policy_off' };
  if (!ownerReadDelegationEnabledForWorker(input.config, input.workerAppId)) return { ok: false, reason: 'worker_not_allowed' };
  if (!input.ownerOpenId) return { ok: false, reason: 'owner_unresolved' };
  if (!input.liveOrigin || input.liveOrigin.provenanceIncomplete) return { ok: false, reason: 'provenance_incomplete' };
  if ((input.liveOrigin.speakers ?? []).some(speaker => speaker.openId !== input.ownerOpenId)) {
    return { ok: false, reason: 'other_speaker' };
  }
  const trusted = input.liveOrigin.trustedCaller;
  if (trusted?.senderType === 'user' && trusted.requestUserOpenId && trusted.requestUserOpenId !== input.ownerOpenId) {
    return { ok: false, reason: 'requester_not_owner' };
  }
  const caller = input.liveOrigin.callerOpenId;
  if (input.hasDispatchDelegation) return { ok: false, reason: 'delegation_mismatch' };
  if (input.requireSignedDelegation && !input.delegatedRecord) return { ok: false, reason: 'delegation_mismatch' };
  if (input.delegatedRecord) {
    const record = input.delegatedRecord;
    if (record.workerAppId !== input.workerAppId || record.workerChatId !== input.workerChatId
      || record.ownerOpenId !== input.ownerOpenId || record.turnId !== input.turnId
      || record.managedProfileAppId !== input.config.managedProfileAppId) {
      return { ok: false, reason: 'delegation_mismatch' };
    }
    if (!ownerReadDelegationFreshAt(record.issuedAt)) return { ok: false, reason: 'delegation_expired' };
    let matches = false;
    try { matches = await input.workerOwnerUnionMatches(record.ownerUnionId); } catch { matches = false; }
    if (!matches) return { ok: false, reason: 'requester_not_owner' };
    return { ok: true, source: 'delegated', identity: record };
  }
  if (caller && caller !== input.ownerOpenId) return { ok: false, reason: 'requester_not_owner' };
  if (!caller || caller !== input.ownerOpenId) return { ok: false, reason: 'no_requester' };
  if (trusted?.senderType !== 'user') return { ok: false, reason: 'no_requester' };
  let unionId: string | null = null;
  try { unionId = await input.resolveOwnerUnionId(input.ownerOpenId); } catch { unionId = null; }
  if (!unionId) return { ok: false, reason: 'owner_unresolved' };
  let matches = false;
  try { matches = await input.workerOwnerUnionMatches(unionId); } catch { matches = false; }
  if (!matches) return { ok: false, reason: 'requester_not_owner' };
  return {
    ok: true,
    source: 'owner_turn',
    identity: {
      workerAppId: input.workerAppId,
      ownerOpenId: input.ownerOpenId,
      ownerUnionId: unionId,
      routerAppId: '',
      routerTurnId: input.turnId,
      ticketId: '',
      turnId: input.turnId,
      workerChatId: input.workerChatId,
      managedProfileAppId: input.config.managedProfileAppId,
      issuedAt: Date.now(),
      source: 'owner_turn',
    },
  };
}

/** Read-only HTTP surface for the Owner delegated read proxy.
 *  GET/HEAD are reads; POST is accepted only for known read-only search/fetch endpoints
 *  (Feishu search/fetch APIs use POST even though they do not mutate data). */
const READ_ONLY_POST_PATHS: readonly RegExp[] = [
  /^\/open-apis\/docs_ai\/v1\/documents\/[^/]+\/fetch$/,
  /^\/open-apis\/contact\/v3\/users\/search$/,
  /^\/open-apis\/search\/v1\/[^/]+(?:\/.*)?$/,
  /^\/open-apis\/im\/v1\/messages\/search$/,
  /^\/open-apis\/im\/v1\/messages\/read_status$/,
  /^\/open-apis\/im\/v2\/chats\/search$/,
  /^\/open-apis\/im\/v1\/messages\/reactions\/batch_query$/,
  /^\/open-apis\/im\/v1\/chats\/batch_query$/,
  /^\/open-apis\/bitable\/v1\/apps\/[^/]+\/tables\/[^/]+\/records\/search$/,
  /^\/open-apis\/wiki\/v2\/spaces\/[^/]+\/nodes\/search$/,
  /^\/open-apis\/suite\/docs-api\/search\/object$/,
];

export function isReadOnlyOwnerReadRequest(request: { method: string; path: string }): boolean {
  if (request.method === 'GET' || request.method === 'HEAD') return true;
  if (request.method !== 'POST') return false;
  let pathname: string;
  try { pathname = new URL(request.path, 'https://open.feishu.cn').pathname; } catch { return false; }
  return READ_ONLY_POST_PATHS.some(pattern => pattern.test(pathname));
}

export type OwnerDocumentEditRequestRefusal =
  | 'invalid_request'
  | 'unsupported_operation'
  | 'cross_document'
  | 'non_document_write'
  | 'write_request';

/** Decide whether one proxied HTTP request is inside a signed document edit grant.
 *  Reads stay limited to the granted document (plus identity lookup); writes must
 *  target exactly that document with a documented targeted `docs +update` command
 *  (whole-document `overwrite` is intentionally excluded). */
const OWNER_DOCUMENT_EDIT_COMMANDS = new Set([
  'str_replace', 'block_insert_after', 'block_copy_insert_after', 'block_replace',
  'block_move_after', 'block_delete', 'append',
]);

function allowedDocsAiDocumentEdit(request: { method: string; path: string; body?: string }): boolean {
  if (request.method !== 'PUT' || typeof request.body !== 'string') return false;
  try {
    const parsed = JSON.parse(Buffer.from(request.body, 'base64').toString('utf8')) as { command?: unknown };
    return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && typeof parsed.command === 'string' && OWNER_DOCUMENT_EDIT_COMMANDS.has(parsed.command);
  } catch { return false; }
}

export function ownerDocumentEditRequestDecision(
  request: { method: string; path: string; body?: string },
  grant: OwnerDocumentEditGrant,
): { ok: true } | { ok: false; reason: OwnerDocumentEditRequestRefusal } {
  if (!grant.operations.includes('docs +update')) return { ok: false, reason: 'unsupported_operation' };
  // Fail closed on raw paths that URL normalization would otherwise alter
  // (control characters such as a trailing NUL, backslashes, encoded slashes,
  // or absolute/protocol-relative URLs).
  if (typeof request.path !== 'string' || !request.path.startsWith('/') || request.path.startsWith('//')
    || /[\u0000-\u001f\u007f\\]/.test(request.path) || /%(?:2f|5c)/i.test(request.path)) {
    return { ok: false, reason: 'invalid_request' };
  }
  let pathname: string;
  try { pathname = new URL(request.path, 'https://open.feishu.cn').pathname; } catch { return { ok: false, reason: 'invalid_request' }; }
  const targetsGranted = (pathname === `/open-apis/docs_ai/v1/documents/${grant.documentId}`
    || pathname.startsWith(`/open-apis/docs_ai/v1/documents/${grant.documentId}/`)
    || pathname === `/open-apis/docx/v1/documents/${grant.documentId}`
    || pathname.startsWith(`/open-apis/docx/v1/documents/${grant.documentId}/`));
  const otherDoc = /^\/open-apis\/(?:docs_ai|docx)\/v1\/documents\/([^/]+)/.exec(pathname);
  if (request.method === 'GET' || request.method === 'HEAD') {
    if (pathname === '/open-apis/authen/v1/user_info' || targetsGranted) return { ok: true };
    return { ok: false, reason: otherDoc ? 'cross_document' : 'non_document_write' };
  }
  if (request.method === 'POST' && isReadOnlyOwnerReadRequest(request)) {
    if (targetsGranted) return { ok: true };
    return { ok: false, reason: otherDoc ? 'cross_document' : 'non_document_write' };
  }
  const docsAiMatch = /^\/open-apis\/docs_ai\/v1\/documents\/([^/]+)\/?$/.exec(pathname);
  if (docsAiMatch) {
    const docId = docsAiMatch[1];
    if (!documentIdSchema.safeParse(docId).success) return { ok: false, reason: 'non_document_write' };
    if (docId !== grant.documentId) return { ok: false, reason: 'cross_document' };
    return allowedDocsAiDocumentEdit(request) ? { ok: true } : { ok: false, reason: 'non_document_write' };
  }
  const prefix = '/open-apis/docx/v1/documents/';
  if (!pathname.startsWith(prefix)) {
    const isWrite = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method);
    return { ok: false, reason: isWrite ? 'non_document_write' : 'write_request' };
  }
  const rest = pathname.slice(prefix.length);
  const slash = rest.indexOf('/');
  const docId = slash < 0 ? rest : rest.slice(0, slash);
  if (!documentIdSchema.safeParse(docId).success) return { ok: false, reason: 'non_document_write' };
  if (docId !== grant.documentId) return { ok: false, reason: 'cross_document' };
  if (!['POST', 'PATCH', 'DELETE'].includes(request.method)) return { ok: false, reason: 'write_request' };
  const sub = slash < 0 ? '' : rest.slice(slash);
  if (!sub.startsWith('/blocks')) return { ok: false, reason: 'non_document_write' };
  const segments = sub.slice('/blocks'.length).split('/').filter(Boolean);
  if (segments.length === 0) return { ok: false, reason: 'non_document_write' };
  if (segments[0] === 'batch_update') return segments.length === 1 ? { ok: true } : { ok: false, reason: 'non_document_write' };
  if (!documentIdSchema.safeParse(segments[0]).success) return { ok: false, reason: 'non_document_write' };
  if (segments.length === 1) return { ok: true };
  if (segments.length === 2 && (segments[1] === 'children' || segments[1] === 'descendant')) return { ok: true };
  if (segments.length === 3 && segments[1] === 'children' && segments[2] === 'batch_delete') return { ok: true };
  return { ok: false, reason: 'non_document_write' };
}

export function ownerReadDelegationAuditLine(input: {
  route: string;
  appId: string;
  sessionId: string;
  turnId: string;
  owner?: string;
  source?: string;
  managedProfileAppId?: string;
  documentId?: string;
  result: string;
}): string {
  return `[owner-read:audit] route=${input.route} bot=${input.appId} session=${input.sessionId} turn=${input.turnId} `
    + `${input.owner ? `owner=${input.owner} ` : ''}${input.source ? `source=${input.source} ` : ''}`
    + `${input.managedProfileAppId ? `profile=${input.managedProfileAppId} ` : ''}`
    + `${input.documentId ? `document=${input.documentId} ` : ''}result=${input.result}`;
}

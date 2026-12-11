import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { canonicalJson } from '../utils/canonical-input-hash.js';

const identifier = z.string().regex(/^[A-Za-z0-9_.:-]{1,256}$/);
const positive = z.number().int().positive().safe();
const originSchema = z.object({
  appId: identifier, userOpenId: identifier, userUnionId: identifier.optional(),
  verifiedEmail: z.string().email().optional(), sessionId: identifier, turnId: identifier,
  chatId: identifier, rootMessageId: identifier.optional(),
}).strict();
const executorSchema = z.object({ appId: identifier, sessionId: identifier, turnId: identifier, workerGeneration: positive }).strict();
const common = {
  hostId: identifier, taskId: identifier, parentTaskId: identifier,
  attempt: positive, planRevision: positive, executor: executorSchema,
  issuedAt: z.number().int().nonnegative().safe(), expiresAt: positive,
};
const bindingSchema = z.discriminatedUnion('mode', [
  z.object({ ...common, mode: z.literal('original_local'), origin: originSchema }).strict(),
  z.object({ ...common, mode: z.literal('independent_remote') }).strict(),
]);
export type InternalTaskOrigin = z.infer<typeof originSchema>;
export type InternalTaskExecutor = z.infer<typeof executorSchema>;
export type InternalTaskAuthorityBinding = z.infer<typeof bindingSchema>;
export type InternalTaskLiveBinding = InternalTaskAuthorityBinding & { liveness: 'active' | 'waiting_auth' | 'cancelled' | 'completed' };
export const INTERNAL_TASK_AUTHORITY_SCHEMA = 'botmux.internal-task-authority.v1' as const;
const blockedReasons = ['not_issued', 'missing_binding', 'invalid_binding', 'invalid_signature', 'binding_unavailable', 'binding_conflict',
  'executor_mismatch', 'wrong_host', 'expired', 'inactive', 'authentication_required', 'origin_unverified', 'remote_original_identity_forbidden'] as const;
export type InternalTaskAuthorityDenial = typeof blockedReasons[number];
export type InternalTaskAuthorityContext =
  | { schema: typeof INTERNAL_TASK_AUTHORITY_SCHEMA; status: 'verified'; mode: 'original_local'; authorityId: string;
      taskId: string; parentTaskId: string; attempt: number; planRevision: number; executor: InternalTaskExecutor;
      origin: InternalTaskOrigin; liveness: 'active' | 'waiting_auth'; purpose: 'execute' | 'authentication'; expiresAt: number }
  | { schema: typeof INTERNAL_TASK_AUTHORITY_SCHEMA; status: 'independent_remote'; mode: 'independent_remote'; authorityId: string;
      taskId: string; parentTaskId: string; attempt: number; planRevision: number; executor: InternalTaskExecutor; expiresAt: number }
  | { schema: typeof INTERNAL_TASK_AUTHORITY_SCHEMA; status: 'blocked'; reason: InternalTaskAuthorityDenial };
const contextBase = { schema: z.literal(INTERNAL_TASK_AUTHORITY_SCHEMA), authorityId: z.string().uuid(), taskId: identifier,
  parentTaskId: identifier, attempt: positive, planRevision: positive, executor: executorSchema, expiresAt: positive };
const contextSchema = z.discriminatedUnion('status', [
  z.object({ ...contextBase, status: z.literal('verified'), mode: z.literal('original_local'), origin: originSchema,
    liveness: z.enum(['active', 'waiting_auth']), purpose: z.enum(['execute', 'authentication']) }).strict(),
  z.object({ ...contextBase, status: z.literal('independent_remote'), mode: z.literal('independent_remote') }).strict(),
  z.object({ schema: z.literal(INTERNAL_TASK_AUTHORITY_SCHEMA), status: z.literal('blocked'), reason: z.enum(blockedReasons) }).strict(),
]);
/** Shape validation is not attestation: only host-owned resolver output may enter
 * trusted CLI/MCP context. Never accept a model-provided copy as a capability. */
export function isInternalTaskAuthorityContext(value: unknown): value is InternalTaskAuthorityContext {
  const parsed = contextSchema.safeParse(value);
  return parsed.success && !(parsed.data.status === 'verified' && parsed.data.purpose === 'execute' && parsed.data.liveness !== 'active');
}
const deny = (reason: InternalTaskAuthorityDenial): InternalTaskAuthorityContext => ({ schema: INTERNAL_TASK_AUTHORITY_SCHEMA, status: 'blocked', reason });
const storedSchema = z.object({ domain: z.literal(INTERNAL_TASK_AUTHORITY_SCHEMA), authorityId: z.string().uuid(), binding: bindingSchema, revoked: z.boolean() }).strict();
type StoredAuthority = z.infer<typeof storedSchema>;

/** Same-host authority only. Reuses BotMux's existing host-private signing key
 * and durable atomic-file helpers; never stores or transports OAuth credentials.
 * These callbacks MUST read host-owned task/worker/origin registries, not caller
 * arguments, environment sender IDs, quoted messages, or deployment owners. */
export class InternalTaskAuthorityStore {
  private readonly directory: string;
  constructor(private readonly options: {
    dataDir: string; secret: string; hostId: string;
    resolveLiveBinding(authorityId: string): InternalTaskLiveBinding | undefined;
    verifyOrigin(origin: InternalTaskOrigin): boolean;
    now?: () => number;
  }) {
    if (!options.secret || !identifier.safeParse(options.hostId).success) throw new Error('internal_authority_host_unavailable');
    this.directory = join(options.dataDir, 'internal-task-authority-v1');
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
  }
  private path(id: string): string { return join(this.directory, createHash('sha256').update(id).digest('hex') + '.json'); }
  private sign(payload: StoredAuthority): string { return createHmac('sha256', this.options.secret).update(canonicalJson(payload)).digest('base64url'); }
  private write(payload: StoredAuthority): void {
    atomicWriteFileSync(this.path(payload.authorityId), JSON.stringify({ payload, signature: this.sign(payload) }), { mode: 0o600, durable: true, followTargetSymlink: false });
  }
  private read(id: string): StoredAuthority {
    const path = this.path(id);
    if (!existsSync(path)) throw new Error('missing_binding');
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { payload: unknown; signature: unknown };
    const payload = storedSchema.parse(raw.payload);
    if (payload.authorityId !== id || typeof raw.signature !== 'string') throw new Error('invalid_signature');
    const expected = Buffer.from(this.sign(payload)), actual = Buffer.from(raw.signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new Error('invalid_signature');
    return payload;
  }
  /** Host-only creation; caller cannot choose authorityId or overwrite a grant. */
  issue(raw: InternalTaskAuthorityBinding): string {
    const binding = bindingSchema.parse(raw), now = (this.options.now ?? Date.now)();
    if (binding.hostId !== this.options.hostId || binding.issuedAt > now || binding.expiresAt <= now || binding.expiresAt <= binding.issuedAt) throw new Error('invalid_internal_authority_lease');
    if (binding.mode === 'original_local' && !this.options.verifyOrigin(binding.origin)) throw new Error('internal_authority_origin_unverified');
    const authorityId = randomUUID();
    withFileLockSync(this.path(authorityId), () => this.write({ domain: INTERNAL_TASK_AUTHORITY_SCHEMA, authorityId, binding, revoked: false }));
    return authorityId;
  }
  revoke(authorityId: string): void {
    withFileLockSync(this.path(authorityId), () => { const payload = this.read(authorityId); this.write({ ...payload, revoked: true }); });
  }
  /** `internal:true` comes from the live host worker record. Missing authority is
   * a denial, never an invitation to run owner_delegation / machine fallback. */
  resolve(input: { internal: true; authorityId?: string; executor: InternalTaskExecutor; purpose?: 'execute' | 'authentication' }): InternalTaskAuthorityContext {
    if (input.internal !== true) return deny('invalid_binding');
    if (!input.authorityId) return deny('missing_binding');
    if (!z.string().uuid().safeParse(input.authorityId).success || !executorSchema.safeParse(input.executor).success) return deny('invalid_binding');
    let stored: StoredAuthority;
    try { stored = this.read(input.authorityId); } catch (error) {
      return deny(error instanceof Error && error.message === 'missing_binding' ? 'missing_binding' : 'invalid_signature');
    }
    const binding = stored.binding, now = (this.options.now ?? Date.now)(), purpose = input.purpose ?? 'execute';
    if (binding.hostId !== this.options.hostId) return deny('wrong_host');
    if (stored.revoked) return deny('inactive');
    if (binding.issuedAt > now || binding.expiresAt <= now) return deny('expired');
    if (canonicalJson(binding.executor) !== canonicalJson(input.executor)) return deny('executor_mismatch');
    let live: InternalTaskLiveBinding | undefined;
    try { live = this.options.resolveLiveBinding(input.authorityId); } catch { return deny('binding_unavailable'); }
    if (!live) return deny('binding_unavailable');
    const { liveness, ...liveBinding } = live;
    if (!bindingSchema.safeParse(liveBinding).success || canonicalJson(liveBinding) !== canonicalJson(binding)) return deny('binding_conflict');
    if (liveness !== 'active' && liveness !== 'waiting_auth') return deny('inactive');
    if (liveness === 'waiting_auth' && purpose !== 'authentication') return deny('authentication_required');
    const base = { schema: INTERNAL_TASK_AUTHORITY_SCHEMA, authorityId: stored.authorityId, taskId: binding.taskId,
      parentTaskId: binding.parentTaskId, attempt: binding.attempt, planRevision: binding.planRevision,
      executor: structuredClone(binding.executor), expiresAt: binding.expiresAt };
    if (binding.mode === 'independent_remote') return { ...base, status: 'independent_remote', mode: 'independent_remote' };
    try { if (!this.options.verifyOrigin(binding.origin)) return deny('origin_unverified'); } catch { return deny('origin_unverified'); }
    return { ...base, status: 'verified', mode: 'original_local', origin: structuredClone(binding.origin), liveness, purpose };
  }
}

/** Deliberate opt-in for principal-bound local execution. A remote or blocked
 * internal task cannot silently resolve to the ordinary turn's human/owner. */
export function internalTaskExecutionPrincipal(context: InternalTaskAuthorityContext, execution: { sessionId?: string; turnId?: string; appId?: string; workerGeneration?: number }, now = Date.now()): InternalTaskOrigin | undefined {
  if (!isInternalTaskAuthorityContext(context) || context.status !== 'verified' || context.purpose !== 'execute' || context.liveness !== 'active'
    || context.expiresAt <= now || context.executor.sessionId !== execution.sessionId || context.executor.turnId !== execution.turnId
    || execution.appId !== undefined && context.executor.appId !== execution.appId
    || execution.workerGeneration !== undefined && context.executor.workerGeneration !== execution.workerGeneration) return undefined;
  return structuredClone(context.origin);
}

/** The gateway runs in the trusted worker, which is an ancestor (not a child)
 * of the CLI roots. This narrow proof is ONLY for this authority read route;
 * ordinary current-execution and business-operation routes keep their own gates. */
export function attestInternalTaskWorkerExecution(input: {
  sessionId: string;
  peer: { pid: number; procStart: string };
  findSession(sessionId: string): {
    larkAppId: string; workerGeneration?: number;
    worker?: { pid?: number; connected?: boolean; killed?: boolean } | null;
    session: { sessionId: string; status: string };
    managedTurnOrigin?: { turnId?: string; capability?: string };
  } | undefined;
  readProcessStart(pid: number): string | undefined;
}): InternalTaskExecutor | undefined {
  const ds = input.findSession(input.sessionId), pid = ds?.worker?.pid;
  if (!ds || ds.session.sessionId !== input.sessionId || ds.session.status !== 'active'
    || !pid || input.peer.pid !== pid || ds.worker?.connected !== true || ds.worker.killed
    || !positive.safeParse(ds.workerGeneration).success || !ds.managedTurnOrigin?.capability
    || !identifier.safeParse(ds.managedTurnOrigin.turnId).success) return undefined;
  const start = input.readProcessStart(pid);
  if (!start || start !== input.peer.procStart) return undefined;
  return { appId: ds.larkAppId, sessionId: input.sessionId, turnId: ds.managedTurnOrigin.turnId!, workerGeneration: ds.workerGeneration! };
}

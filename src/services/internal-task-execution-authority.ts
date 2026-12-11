import { createHash } from 'node:crypto';
import { canonicalJson } from '../utils/canonical-input-hash.js';
import type { InternalTaskControl } from '../core/internal-task-control.js';
import type { InternalTaskRuntimeStore } from '../core/internal-task-runtime-store.js';
import type { InternalTaskSessionMarker } from './session-store.js';
import type { InternalTaskEnvelope } from './internal-task-protocol.js';
import { INTERNAL_TASK_AUTHORITY_SCHEMA, InternalTaskAuthorityStore, type InternalTaskAuthorityBinding,
  type InternalTaskAuthorityContext, type InternalTaskExecutor, type InternalTaskOrigin } from './internal-task-authority.js';

export interface InternalAuthoritySession {
  sessionId: string; larkAppId?: string; chatId: string; rootMessageId: string; internalTask?: InternalTaskSessionMarker;
}
type Source = { hostId: string; control: InternalTaskControl; runtime: InternalTaskRuntimeStore };
/** Production host composition. A session marker identifies work, never grants
 * identity. Re-derive authority from accepted inbox + original source ledger on
 * every access. Remote inbox records contain no original-user identity. */
export class InternalTaskExecutionAuthority {
  private readonly store: InternalTaskAuthorityStore;
  private readonly grants = new Map<string, { id: string; binding: InternalTaskAuthorityBinding }>();
  constructor(private readonly options: {
    dataDir: string; secret: string; hostId: string; appId: string;
    session(sessionId: string): InternalAuthoritySession | undefined;
    /** Undefined means positively non-local. A known local but unavailable app MUST throw. */
    source(appId: string): Source | undefined;
    offer(sessionId: string): InternalTaskEnvelope | undefined;
    cancelled(sessionId: string): boolean;
    now?: () => number;
  }) {
    this.store = new InternalTaskAuthorityStore({ ...options,
      verifyOrigin: origin => [...this.grants.values()].some(g => g.binding.mode === 'original_local'
        && canonicalJson(g.binding.origin) === canonicalJson(origin)) || this.verifyingOrigin === canonicalJson(origin),
      resolveLiveBinding: id => {
        const grant = [...this.grants.values()].find(g => g.id === id);
        if (!grant) return;
        const session = options.session(grant.binding.executor.sessionId);
        if (!session) return;
        const proof = this.proof(session, grant.binding.executor.turnId, true);
        if (proof.mode !== grant.binding.mode || (proof.mode === 'original_local' &&
          (grant.binding.mode !== 'original_local' || canonicalJson(proof.origin) !== canonicalJson(grant.binding.origin)))) return;
        return { ...grant.binding, liveness: 'active' };
      },
    });
  }
  private verifyingOrigin?: string;
  private proof(session: InternalAuthoritySession, turnId: string, requireBinding: boolean):
    { mode: 'original_local'; origin: InternalTaskOrigin; bindingId: string } | { mode: 'independent_remote'; bindingId: string } {
    const m = session.internalTask, offer = this.options.offer(session.sessionId);
    if (!m || !offer || this.options.cancelled(session.sessionId) || !turnId
      || offer.kind !== 'OFFER' || offer.targetAppId !== this.options.appId
      || session.larkAppId !== undefined && session.larkAppId !== this.options.appId
      || offer.executionChatId !== session.chatId || offer.executionRootId !== session.rootMessageId
      || ['sourceAppId','parentTaskId','taskId','planRevision','attempt','eventId'].some(k =>
        m[k as keyof InternalTaskSessionMarker] !== offer[k as keyof InternalTaskEnvelope])) throw new Error('internal_authority_inbox_mismatch');
    const bindingId = createHash('sha256').update(canonicalJson([this.options.hostId, this.options.appId,
      session.sessionId, turnId, offer.sourceAppId, offer.parentTaskId, offer.taskId, offer.planRevision, offer.attempt, offer.eventId])).digest('hex');
    if (requireBinding && m.authorityBindingId !== bindingId) throw new Error('internal_authority_session_binding_missing');
    const source = this.options.source(m.sourceAppId);
    if (!source) {
      if (m.authorityMode === 'original-user'||offer.payload.identityMode!=='independent_remote') throw new Error('internal_authority_source_disappeared');
      return { mode: 'independent_remote', bindingId };
    }
    if (source.hostId !== this.options.hostId) throw new Error('internal_authority_host_mismatch');
    const receiver=source.control.registry.list().find(a=>a.appId===this.options.appId);
    if(!receiver||!receiver.enabled||receiver.deployment!=='local'||!receiver.canReuseOriginalUser||offer.payload.identityMode!=='original_local')throw new Error('internal_authority_identity_mode_mismatch');
    const descriptor = source.control.task(m.parentTaskId, m.planRevision, m.taskId);
    const state = source.runtime.snapshot(m.parentTaskId), task = state?.tasks[m.taskId];
    const execution = source.runtime.executionFacts(m.parentTaskId).find(e => e.taskId === m.taskId && e.revision === m.planRevision && e.attempt === m.attempt);
    if (!descriptor || descriptor.contract.identityMode!=='original_local' || descriptor.origin.appId !== m.sourceAppId || !descriptor.origin.userOpenId
      || state?.phase === 'cancelled' || !task || !['offered','running'].includes(task.status)
      || task.executionRevision !== m.planRevision || task.attempt !== m.attempt || task.producerId !== this.options.appId
      || descriptor.contract.producerId !== this.options.appId || !execution || execution.producerId !== this.options.appId
      || execution.route?.chatId !== session.chatId || execution.route.rootId !== session.rootMessageId) throw new Error('internal_authority_source_inactive');
    const o = descriptor.origin;
    return { mode: 'original_local', bindingId, origin: { appId: o.appId, userOpenId: o.userOpenId,
      sessionId: o.sessionId, turnId: o.turnId, chatId: o.chatId,
      ...(o.userUnionId ? { userUnionId: o.userUnionId } : {}), ...(o.verifiedEmail ? { verifiedEmail: o.verifiedEmail } : {}), ...(o.replyMode === 'thread' ? { rootMessageId: o.rootId } : {}) } };
  }
  prepare(session: InternalAuthoritySession, turnId: string): { mode: 'independent' | 'original-user'; bindingId: string } {
    const proof = this.proof(session, turnId, false);
    return { mode: proof.mode === 'original_local' ? 'original-user' : 'independent', bindingId: proof.bindingId };
  }
  resolve(executor: InternalTaskExecutor): InternalTaskAuthorityContext | undefined {
    const session = this.options.session(executor.sessionId);
    if (!session || executor.appId !== this.options.appId) return { schema: INTERNAL_TASK_AUTHORITY_SCHEMA, status: 'blocked', reason: 'binding_unavailable' };
    try {
      // A missing/corrupt session marker must not erase a durable accepted inbox
      // classification and re-enable ordinary owner/default identity fallback.
      if (!Object.hasOwn(session, 'internalTask')) {
        if (this.options.offer(session.sessionId)) throw new Error('internal_authority_marker_missing');
        return undefined;
      }
      const proof = this.proof(session, executor.turnId, true), marker = session.internalTask!;
      if (marker.authorityMode !== (proof.mode === 'original_local' ? 'original-user' : 'independent')) throw new Error('mode_conflict');
      const key = canonicalJson(executor), now = (this.options.now ?? Date.now)();
      let grant = this.grants.get(key);
      if (!grant || grant.binding.expiresAt <= now) {
        const common = { hostId: this.options.hostId, executor, taskId: marker.taskId, parentTaskId: marker.parentTaskId,
          attempt: marker.attempt, planRevision: marker.planRevision, issuedAt: now, expiresAt: now + 5 * 60_000 };
        const binding: InternalTaskAuthorityBinding = proof.mode === 'original_local'
          ? { ...common, mode: proof.mode, origin: proof.origin } : { ...common, mode: proof.mode };
        this.verifyingOrigin = proof.mode === 'original_local' ? canonicalJson(proof.origin) : undefined;
        try { grant = { id: this.store.issue(binding), binding }; } finally { this.verifyingOrigin = undefined; }
        this.grants.set(key, grant);
      }
      return this.store.resolve({ internal: true, authorityId: grant.id, executor });
    } catch { return { schema: INTERNAL_TASK_AUTHORITY_SCHEMA, status: 'blocked', reason: 'binding_unavailable' }; }
  }
}

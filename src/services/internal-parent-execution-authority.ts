import { canonicalJson } from '../utils/canonical-input-hash.js';
import { parseInternalTaskCommand, type InternalTaskCaller, type InternalTaskControl } from '../core/internal-task-control.js';
import type { InternalTaskRuntimeStore } from '../core/internal-task-runtime-store.js';
import type { InternalParentWaitStore, InternalParentWaitRecord } from '../core/internal-parent-wait.js';
import { INTERNAL_TASK_AUTHORITY_SCHEMA, InternalTaskAuthorityStore, type InternalTaskExecutor,
  type InternalTaskAuthorityBinding, type InternalTaskAuthorityContext, type InternalTaskOrigin } from './internal-task-authority.js';

/** Native-wake identity is independently attested against the durable wait and
 * original control ledgers. runAs, trigger text and the turn prefix grant none. */
export class InternalParentExecutionAuthority {
  private readonly store: InternalTaskAuthorityStore;
  private readonly grants = new Map<string, { id: string; binding: InternalTaskAuthorityBinding }>();
  private issuingOrigin?: string;
  constructor(private readonly options: { dataDir: string; secret: string; hostId: string; appId: string;
    wait: InternalParentWaitStore; control: InternalTaskControl; runtime: InternalTaskRuntimeStore; now?: () => number;
    onCorruptRecord?: (path: string, error: unknown) => void }) {
    this.store = new InternalTaskAuthorityStore({ ...options,
      verifyOrigin: origin => this.issuingOrigin === canonicalJson(origin) || [...this.grants.values()].some(g =>
        g.binding.mode === 'original_local' && canonicalJson(g.binding.origin) === canonicalJson(origin)),
      resolveLiveBinding: id => {
        const grant = [...this.grants.values()].find(g => g.id === id);
        if (!grant || grant.binding.mode !== 'original_local') return;
        const proof = this.proof(grant.binding.executor);
        if (proof.parentTaskId !== grant.binding.parentTaskId || proof.planRevision !== grant.binding.planRevision
          || canonicalJson(proof.origin) !== canonicalJson(grant.binding.origin)) return;
        return { ...grant.binding, liveness: 'active' };
      },
    });
  }
  private proof(executor: InternalTaskExecutor): { parentTaskId: string; planRevision: number; origin: InternalTaskOrigin } {
    if (executor.appId !== this.options.appId) throw new Error('parent_wake_app_mismatch');
    const records = this.options.wait.listActive(this.options.onCorruptRecord ?? (() => {}), true);
    const matches = records.filter(r => r.turn.larkAppId === executor.appId
      && r.wake?.execution?.sessionId === executor.sessionId && r.wake?.stableTurnId === executor.turnId);
    if (matches.length !== 1) throw new Error('parent_wake_unverified');
    const record = matches[0], source = this.options.control.origin(record.parentTaskId);
    const state = this.options.runtime.snapshot(record.parentTaskId);
    if (record.phase !== 'resumed' || !record.wake?.acceptedAt || record.wake.execution?.workerGeneration !== executor.workerGeneration || !source || !state || state.phase === 'cancelled'
      || state.planRevision !== record.planRevision || source.appId !== executor.appId || !this.hasOriginLineage(record,source,records)
      || source.userOpenId !== record.origin.requesterOpenId || source.chatId !== record.origin.chatId
      || source.messageId !== record.origin.sourceMessageId
      || (source.replyMode === 'thread' ? source.rootId : undefined) !== record.origin.rootMessageId
      || record.origin.authContextRef !== `internal-parent:${record.parentTaskId}`) throw new Error('parent_wake_origin_conflict');
    return { parentTaskId: record.parentTaskId, planRevision: record.planRevision, origin: {
      appId: source.appId, userOpenId: source.userOpenId, sessionId: source.sessionId, turnId: source.turnId, chatId: source.chatId,
      ...(source.replyMode === 'thread' ? { rootMessageId: source.rootId } : {}),
      ...(source.userUnionId ? { userUnionId: source.userUnionId } : {}), ...(source.verifiedEmail ? { verifiedEmail: source.verifiedEmail } : {}),
    } };
  }
  /** A cold attach changes executor session, never original actor/session.
   * Follow only persisted exact native acceptances back to the original turn;
   * sharing a parent id or requester is not evidence of that continuation. */
  private hasOriginLineage(record:InternalParentWaitRecord,source:InternalTaskCaller,records:InternalParentWaitRecord[]):boolean {
    const visited=new Set<InternalParentWaitRecord>();let current=record;
    while(!visited.has(current)){
      visited.add(current);
      if(current.turn.larkAppId!==source.appId||current.parentTaskId!==record.parentTaskId
        ||canonicalJson(current.origin)!==canonicalJson(record.origin))return false;
      if(current.turn.sessionId===source.sessionId&&current.turn.turnId===source.turnId)return true;
      const predecessors=records.filter(r=>r.phase==='resumed'&&!!r.wake?.acceptedAt
        &&r.parentTaskId===record.parentTaskId&&r.planRevision<=current.planRevision
        &&r.wake.stableTurnId===current.turn.turnId&&r.wake.execution?.sessionId===current.turn.sessionId
        &&r.wake.execution.workerGeneration===current.execution.workerGeneration
        &&r.wake.execution.dispatchAttempt===current.turn.dispatchAttempt);
      if(predecessors.length!==1)return false;current=predecessors[0];
    }
    return false;
  }
  resolve(executor: InternalTaskExecutor): InternalTaskAuthorityContext | undefined {
    if (!executor.turnId.startsWith('trg_runas_internal_')) return undefined;
    try {
      const proof = this.proof(executor), now = (this.options.now ?? Date.now)(), key = canonicalJson(executor);
      let grant = this.grants.get(key);
      if (!grant || grant.binding.expiresAt <= now || grant.binding.planRevision !== proof.planRevision) {
        const binding: InternalTaskAuthorityBinding = { hostId: this.options.hostId, mode: 'original_local', origin: proof.origin,
          executor, parentTaskId: proof.parentTaskId, taskId: 'parent-resume', planRevision: proof.planRevision,
          attempt: 1, issuedAt: now, expiresAt: now + 5 * 60_000 };
        this.issuingOrigin = canonicalJson(proof.origin);
        try { grant = { id: this.store.issue(binding), binding }; } finally { this.issuingOrigin = undefined; }
        this.grants.set(key, grant);
      }
      return this.store.resolve({ internal: true, authorityId: grant.id, executor });
    } catch { return { schema: INTERNAL_TASK_AUTHORITY_SCHEMA, status: 'blocked', reason: 'origin_unverified' }; }
  }
}

/** Narrow control continuation: the original parent only, never a fresh caller
 * or another parent's commands. The daemon replaces this projection with its
 * exact frozen caller (including original message/reply mode) before execute. */
export function internalParentControlContinuation(authority: InternalTaskAuthorityContext | undefined, executor: InternalTaskExecutor, command: unknown):
  { caller: InternalTaskCaller; parentTaskId: string; planRevision: number } | undefined {
  if (!authority || authority.status !== 'verified' || authority.taskId !== 'parent-resume'
    || authority.purpose !== 'execute' || authority.liveness !== 'active' || authority.expiresAt <= Date.now()
    || canonicalJson(authority.executor) !== canonicalJson(executor)
    || authority.origin.appId !== executor.appId) return;
  let parsed: ReturnType<typeof parseInternalTaskCommand>;
  try { parsed = parseInternalTaskCommand(command); } catch { return; }
  if (parsed.action !== 'agents' && parsed.parentTaskId !== authority.parentTaskId) return;
  const o = authority.origin;
  return { parentTaskId: authority.parentTaskId, planRevision: authority.planRevision, caller: {
    appId: o.appId, sessionId: o.sessionId, turnId: o.turnId, userOpenId: o.userOpenId,
    ...(o.userUnionId ? { userUnionId: o.userUnionId } : {}), ...(o.verifiedEmail ? { verifiedEmail: o.verifiedEmail } : {}),
    chatId: o.chatId, rootId: o.rootMessageId ?? o.chatId, messageId: o.turnId,
    replyMode: o.rootMessageId ? 'thread' : 'plain',
  } };
}

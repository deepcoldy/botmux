import { join } from 'node:path';
import { getBot } from '../../bot-registry.js';
import { config } from '../../config.js';
import { readOncallDeploymentEnv } from '../../services/oncall-deployment-config.js';
import { OncallFormStore, type OncallNativeSubmissionAttempt } from '../../services/oncall-form-store.js';
import { ONCALL_GROUP_CREATE_TIMEOUT_MS, sameOncallGroupTarget } from '../../services/oncall-group-client.js';
import { nativeFormPolicyMatches } from '../../services/oncall-group-policy.js';
import {
  OncallGroupStore,
  oncallForwardingPending,
  oncallSourceEnabled,
  sourceGroupChatId,
  type OncallGroupSource,
} from '../../services/oncall-group-store.js';
import { readNativeOncallResultCandidates, readOncallGroupResult } from '../../services/oncall-platform.js';
import { withFileLock } from '../../utils/file-lock.js';
import { logger } from '../../utils/logger.js';
import {
  assertPrivateOncallCardAccess,
  classifiedCardPolicy,
  loadRouteTarget,
  oncallCardUnchangeable,
} from './oncall-context.js';
import { clearFormSubmissionState, writeOncallFormDraft } from './oncall-form-lifecycle.js';
import {
  forwardOncallConversation,
  prepareOncallGroupInvite,
  refreshOncallSessionCard,
  snapshotOncallConversation,
} from './oncall-handoff.js';

const ONCALL_HANDOFF_WINDOW_MS = 24 * 60 * 60_000;
const ONCALL_REPAIR_RETRY_MAX_MS = 30 * 60_000;
/** A late bot join gives no other signal in a no-forwarding handoff. */
const ONCALL_ACTIVE_REPAIR_RETRY_MAX_MS = 2 * 60_000;
const ONCALL_RECOVERY_TICK_MS = 5_000;
const NATIVE_ONCALL_FAST_WINDOW_MS = 2 * 60_000;

interface OncallRepairRetry { failures: number; nextAtMs: number; state: string }
/** Per app, per created group: the request state at the last failed repair and
 * when the same state may be retried. In memory, so a restart retries once. */
const oncallRepairRetries = new Map<string, Map<string, OncallRepairRetry>>();
const nativeSubmissionChecks = new Map<string, number>();

async function reconcileOncallCreation(source: OncallGroupSource, owns: () => boolean): Promise<void> {
  const store = new OncallGroupStore(config.session.dataDir);
  await withFileLock(join(config.session.dataDir, 'oncall-groups', `creation-${store.handoffKey(source)}`), async () => {
    const request = store.getRequest(source);
    if (!request?.creation || !request.attemptId || !['pending', 'unknown'].includes(request.status)) return;
    // Let the ordinary callback finish first. Only a stranded pending claim needs lookup.
    if (request.status === 'pending' && Date.now() - (request.submittedAtMs ?? 0) < ONCALL_GROUP_CREATE_TIMEOUT_MS + 5_000) return;
    const allowed = () => {
      const latestPolicy = getBot(source.appId).config.oncallGroup;
      return owns()
        && oncallSourceEnabled(latestPolicy, source)
        && sameOncallGroupTarget(loadRouteTarget(source.appId, latestPolicy, sourceGroupChatId(source)), request.creation!.target);
    };
    if (!allowed()) return;
    const secret = readOncallDeploymentEnv().ONCALL_SERVICE_SECRET?.trim() ?? '';
    const result = await readOncallGroupResult(request.creation, secret, request.attemptId);
    if (!result || !allowed()) return;
    const current = store.getRequest(source);
    if (current?.attemptId !== request.attemptId || !['pending', 'unknown'].includes(current.status)
      || JSON.stringify(current.creation) !== JSON.stringify(request.creation)) return;
    store.finish(source, { status: 'succeeded', ...result, formClosePending: !!request.creation.formId }, request.attemptId);
  }, { maxWaitMs: 1000 });
}

async function closeRecoveredOncallForm(source: OncallGroupSource, owns: () => boolean): Promise<void> {
  const store = new OncallGroupStore(config.session.dataDir);
  const request = store.getRequest(source);
  if (!request?.formClosePending || !request.creation?.formId || !request.operatorOpenId) return;
  // Interaction expiry must not discard cleanup owed by an already submitted request.
  await new OncallFormStore(config.session.dataDir).use(source.appId, request.creation.formId, request.operatorOpenId, async (draft, persist) => {
    const current = store.getRequest(source);
    if (!owns() || !current || current.attemptId !== request.attemptId
      || (current.status !== 'succeeded' && current.status !== 'failed' && current.status !== 'unknown') || !current.formClosePending) return;
    if (draft.source.chatId !== source.chatId || draft.source.sessionId !== source.sessionId
      || draft.source.questionId !== current.questionId || draft.source.messageId !== current.sourceMessageId) {
      throw new Error('恢复请求与分类表单不匹配');
    }
    if (current.status === 'failed' && !draft.closed) {
      if (draft.submittingAttemptId !== current.attemptId) {
        // The user moved to another selection while this attempt's close
        // marker was pending. Publish that selection without injecting the
        // stale attempt's error, then settle cleanup for this request.
        try {
          await writeOncallFormDraft(draft, persist, owns);
          if (owns()) store.finish(source, { status: 'failed', formClosePending: false }, current.attemptId);
        } catch (error) {
          const policy = getBot(draft.appId).config.oncallGroup;
          const groupChatId = sourceGroupChatId(draft.source);
          const targetMismatch = Boolean(draft.targetFingerprint
            && !sameOncallGroupTarget(loadRouteTarget(draft.appId, policy, groupChatId), draft.targetFingerprint));
          if (!oncallCardUnchangeable(error) && classifiedCardPolicy(policy, draft) && !targetMismatch) throw error;
          draft.closed = true;
          clearFormSubmissionState(draft, { keepSubmitError: true });
          persist();
          await writeOncallFormDraft(draft, persist, owns);
        }
        return;
      }
      draft.formVersion ??= draft.version;
      delete draft.submittingAttemptId;
      draft.submitError ??= '建群失败，请检查表单内容后重试或联系管理员';
      persist();
      try {
        await writeOncallFormDraft(draft, persist, owns);
        if (owns()) store.finish(source, { status: 'failed', formClosePending: false }, current.attemptId);
        return;
      } catch (error) {
        const policy = getBot(draft.appId).config.oncallGroup;
        const groupChatId = sourceGroupChatId(draft.source);
        const targetMismatch = Boolean(draft.targetFingerprint
          && !sameOncallGroupTarget(loadRouteTarget(draft.appId, policy, groupChatId), draft.targetFingerprint));
        if (!oncallCardUnchangeable(error) && classifiedCardPolicy(policy, draft) && !targetMismatch) throw error;
        // Card expired/withdrawn or policy changed: settle by closing the draft so the user can reopen from the reply card.
        draft.closed = true;
        clearFormSubmissionState(draft, { keepSubmitError: true });
        persist();
        await writeOncallFormDraft(draft, persist, owns);
        return;
      }
    }
    draft.closed = true;
    clearFormSubmissionState(draft, { keepSubmitError: current.status === 'failed' });
    persist();
    await writeOncallFormDraft(draft, persist, owns);
  }, { allowClosed: true, allowExpired: true });
}

function isRecentHostedSubmission(attempts: OncallNativeSubmissionAttempt[], now: number): boolean {
  const last = attempts.at(-1);
  return !!last && now - last.preparedAtMs < NATIVE_ONCALL_FAST_WINDOW_MS && attempts.every(item => item.hostedSourceLocation);
}

/** Recover platform submissions into the same durable handoff used by ordinary categories. */
export async function reconcileNativeOncallSubmissions(
  appId: string,
  owns: () => boolean = () => true,
  scan?: 'recent-hosted' | 'regular',
): Promise<void> {
  const forms = new OncallFormStore(config.session.dataDir);
  const groups = new OncallGroupStore(config.session.dataDir);
  const pending = forms.pendingNativeSubmissions(appId);
  const keys = new Set(pending.map(draft => JSON.stringify([config.session.dataDir, appId, draft.id])));
  for (const key of nativeSubmissionChecks.keys()) {
    const parts = JSON.parse(key);
    if (parts[0] === config.session.dataDir && parts[1] === appId && !keys.has(key)
      && nativeSubmissionChecks.get(key) !== Infinity) nativeSubmissionChecks.delete(key);
  }
  for (const candidate of pending) {
    if (!owns()) return;
    const candidatePolicy = getBot(appId).config.oncallGroup;
    const candidateGroupChatId = sourceGroupChatId(candidate.source);
    const candidateEligible = candidate.nativeSubmission?.attempts.filter(item => nativeFormPolicyMatches(candidatePolicy, item.policyFingerprint, candidateGroupChatId)) ?? [];
    if (scan && isRecentHostedSubmission(candidateEligible, Date.now()) !== (scan === 'recent-hosted')) continue;
    const key = JSON.stringify([config.session.dataDir, appId, candidate.id]);
    if (Date.now() < (nativeSubmissionChecks.get(key) ?? 0)) continue;
    let candidateTargetMatches = false;
    try {
      candidateTargetMatches = sameOncallGroupTarget(loadRouteTarget(appId, candidatePolicy, candidateGroupChatId), candidate.targetFingerprint);
    } catch {
      candidateTargetMatches = false;
    }
    if (!classifiedCardPolicy(candidatePolicy, candidate) || !candidateEligible.length || !candidateTargetMatches) {
      // Policy or route changed after the form was issued; pause quietly until restored or expired.
      nativeSubmissionChecks.set(key, Date.now() + 60_000);
      continue;
    }
    // An overlapping tick must not queue behind the lock and bypass backoff.
    nativeSubmissionChecks.set(key, Infinity);
    let retryAt: number | undefined;
    try {
      await forms.use(appId, candidate.id, candidate.ownerOpenId, async (draft, persist) => {
        const submission = draft.nativeSubmission;
        if (!submission?.attempts.length || submission.completed) return;
        const draftGroupChatId = sourceGroupChatId(draft.source);
        const target = loadRouteTarget(appId, getBot(appId).config.oncallGroup, draftGroupChatId);
        const assertCurrent = (attempt?: OncallNativeSubmissionAttempt) => {
          const policy = getBot(appId).config.oncallGroup;
          if (!owns() || !classifiedCardPolicy(policy, draft)
            || (attempt && !nativeFormPolicyMatches(policy, attempt.policyFingerprint, draftGroupChatId))
            || !sameOncallGroupTarget(loadRouteTarget(appId, policy, draftGroupChatId), draft.targetFingerprint)) {
            throw new Error('原生提单配置已变化，暂不关联或转交');
          }
        };
        assertCurrent();
        const policy = getBot(appId).config.oncallGroup;
        const eligibleAttempts = submission.attempts.filter(item => nativeFormPolicyMatches(policy, item.policyFingerprint, draftGroupChatId));
        if (!eligibleAttempts.length) throw new Error('原生提单配置已变化，暂不关联或转交');
        const request = groups.getRequest(draft.source);
        let completionAttempt = eligibleAttempts.at(-1)!;
        if (!request || request.status === 'failed') {
          // Cancellation atomically removes nativeSubmission. A closed candidate
          // was retired automatically and may still own an unresolved native ticket.
          const lookupStartedAt = Date.now();
          const lookupStarted = performance.now();
          if (isRecentHostedSubmission(eligibleAttempts, lookupStartedAt)) {
            retryAt = lookupStartedAt + ONCALL_RECOVERY_TICK_MS;
          }
          const secret = readOncallDeploymentEnv().ONCALL_SERVICE_SECRET?.trim() ?? '';
          const candidates = await readNativeOncallResultCandidates(target, secret, eligibleAttempts, fetch, {
            checkpoint: submission.scan,
            save: checkpoint => {
              assertCurrent(completionAttempt);
              submission.scan = checkpoint;
              persist();
            },
          });
          if (!candidates.length) return;
          const lookupMs = Math.round(performance.now() - lookupStarted);
          const valid = candidates.filter(({ attempt, result }) => result.handoffAtMs >= Math.floor(attempt.preparedAtMs / 1000) * 1000
            && result.handoffAtMs <= Date.now());
          if (!valid.length) throw new Error('提单时间与原生表单不匹配');
          // Candidates share the one verified platform order. Prefer the latest
          // published selection whose preparation window contains the handoff.
          const chosen = valid.sort((a, b) => b.attempt.preparedAtMs - a.attempt.preparedAtMs)[0]!;
          completionAttempt = chosen.attempt;
          assertCurrent(chosen.attempt);
          const snapshot = await snapshotOncallConversation(draft.source, {
            cutoffMs: chosen.result.handoffAtMs,
            forwardMode: chosen.attempt.forwardMode,
          });
          assertCurrent(chosen.attempt);
          const { flowId, openChatId } = chosen.result;
          await assertPrivateOncallCardAccess(draft.source, { open_id: draft.ownerOpenId });
          assertCurrent(chosen.attempt);
          if (!groups.adoptNativeGroup(draft.source, draft.ownerOpenId, { flowId, openChatId }, snapshot)) return;
          const attemptId = groups.getRequest(draft.source)?.attemptId;
          logger.info(`[oncall-group] Native group matched attempt=${attemptId} sinceHandoffMs=${Date.now() - chosen.result.handoffAtMs} lookupMs=${lookupMs} snapshotMs=${Math.round(performance.now() - lookupStarted) - lookupMs}`);
        } else if (request.status !== 'succeeded') return;
        // Adoption is atomic. If PATCH/withdraw fails, the next pass retires the
        // form from the existing request; it never creates or reclaims a ticket.
        draft.closed = true;
        delete submission.scan;
        persist();
        assertCurrent(completionAttempt);
        await writeOncallFormDraft(draft, persist, owns);
        assertCurrent(completionAttempt);
        submission.completed = true;
        persist();
      }, { allowClosed: true });
    } catch {
      retryAt = Date.now() + 60_000;
      logger.warn('[oncall-group] Native submission reconciliation will retry; no new ticket is created');
    } finally {
      nativeSubmissionChecks.set(key, retryAt ?? Date.now() + 15_000);
    }
  }
}

export async function retryPendingOncallHandoffs(appId: string, owns: () => boolean = () => true): Promise<void> {
  const store = new OncallGroupStore(config.session.dataDir);
  const pending = store.pendingHandoffs(appId);
  const retries = oncallRepairRetries.get(appId) ?? new Map<string, OncallRepairRetry>();
  oncallRepairRetries.set(appId, retries);
  const pendingKeys = new Set(pending.map(source => store.handoffKey(source)));
  for (const key of retries.keys()) if (!pendingKeys.has(key)) retries.delete(key);
  for (const source of pending) {
    if (!owns()) return;
    const key = store.handoffKey(source);
    let before = JSON.stringify(store.getRequest(source));
    const handoffOpen = Date.now() - (store.getRequest(source)?.submittedAtMs ?? 0) < ONCALL_HANDOFF_WINDOW_MS;
    // A lasting invitation failure (no share permission, bot left the group) or,
    // for old groups, a lasting card failure must not repeat every cycle. Any
    // change to the request (bot joined, receipt, a click repaired the invite)
    // retries at once. Forwarding inside the handoff window keeps its 5 s cycle.
    const retry = retries.get(key);
    let waiting = !!retry && retry.state === before && Date.now() < retry.nextAtMs;
    const request = store.getRequest(source);
    if (request?.status !== 'succeeded') {
      if (waiting) continue;
      // An overlapping tick must not start a second lookup while this one awaits I/O.
      retries.set(key, { failures: 0, state: before, nextAtMs: Infinity });
      let failed = false;
      if (request?.cardRefreshPending) {
        try {
          await refreshOncallSessionCard(source, { prepareInvite: false, beforeWrite: () => {
            if (!owns()) throw new Error('Oncall handoff recovery stopped');
          } });
        } catch {
          failed = true;
          logger.warn('[oncall-group] Pending result card will retry');
        }
      }
      if (request?.status !== 'failed') {
        try { await reconcileOncallCreation(source, owns); }
        catch { failed = true; logger.warn('[oncall-group] Create result reconciliation will retry; no new group is created'); }
      }
      if (store.getRequest(source)?.status !== 'succeeded') {
        const current = store.getRequest(source);
        if ((current?.status === 'failed' || current?.status === 'unknown') && current.formClosePending && owns()) {
          try { await closeRecoveredOncallForm(source, owns); }
          catch { failed = true; logger.warn('[oncall-group] Failed form cleanup will retry'); }
        }
        retries.set(key, { failures: 0, state: JSON.stringify(store.getRequest(source)), nextAtMs: Date.now() + (failed ? 60_000 : 15_000) });
        continue;
      }
      retries.delete(key);
      before = JSON.stringify(store.getRequest(source));
      waiting = false;
    }
    if (!owns()) return;
    if (waiting && !handoffOpen) continue;
    let inviteFailed = false;
    let refreshFailed = false;
    try {
      if (!waiting) await prepareOncallGroupInvite(source, () => {
        if (!owns()) throw new Error('Oncall handoff recovery stopped');
      }).catch(() => { inviteFailed = true; });
      if (!owns()) return;
      // Backfill old invite buttons without re-opening the expired handoff window,
      // and check membership only when conversation forwarding is still owed.
      const current = store.getRequest(source);
      if (handoffOpen && current && oncallForwardingPending(current)) {
        await forwardOncallConversation(source, () => owns() && oncallSourceEnabled(getBot(appId).config.oncallGroup, source));
      }
      if (JSON.stringify(store.getRequest(source)) !== before || store.getRequest(source)?.cardRefreshPending) {
        await refreshOncallSessionCard(source, { prepareInvite: false, beforeWrite: () => {
          if (!owns()) throw new Error('Oncall handoff recovery stopped');
        } }).catch(error => { refreshFailed = true; throw error; });
      }
      if (owns()) await closeRecoveredOncallForm(source, owns).catch(error => { refreshFailed = true; throw error; });
    } catch {
      logger.warn('[oncall-group] Handoff reconciliation will retry; no new group is created');
    }
    if (inviteFailed || (refreshFailed && !handoffOpen)) {
      const failures = (retry?.failures ?? 0) + 1;
      const maxWaitMs = handoffOpen && oncallSourceEnabled(getBot(appId).config.oncallGroup, source)
        ? ONCALL_ACTIVE_REPAIR_RETRY_MAX_MS : ONCALL_REPAIR_RETRY_MAX_MS;
      retries.set(key, {
        failures,
        state: JSON.stringify(store.getRequest(source)),
        nextAtMs: Date.now() + Math.min(maxWaitMs, 5_000 * 2 ** failures),
      });
    } else if (!waiting) retries.delete(key);
  }
}

/** Slow platform lookups must not hold up work for already confirmed groups. */
export function startOncallHandoffRecovery(appId: string): () => void {
  let stopped = false;
  const owns = () => !stopped;
  const schedule = (recover: typeof retryPendingOncallHandoffs, label: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (stopped) return;
      try {
        await recover(appId, owns);
      } catch {
        logger.warn(`[oncall-group] ${label} failed; retry remains scheduled`);
      } finally {
        if (!stopped) {
          timer = setTimeout(() => { void tick(); }, ONCALL_RECOVERY_TICK_MS);
          timer.unref?.();
        }
      }
    };
    void tick();
    return () => clearTimeout(timer);
  };
  const stopRecent = schedule((app, ownsScan) => reconcileNativeOncallSubmissions(app, ownsScan, 'recent-hosted'),
    'Recent native submission recovery');
  const stopNative = schedule((app, ownsScan) => reconcileNativeOncallSubmissions(app, ownsScan, 'regular'),
    'Native submission recovery');
  const stopHandoffs = schedule(retryPendingOncallHandoffs, 'Handoff recovery');
  return () => {
    stopped = true;
    stopRecent();
    stopNative();
    stopHandoffs();
  };
}

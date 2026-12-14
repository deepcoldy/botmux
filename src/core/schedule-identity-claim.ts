/**
 * Claim card for scheduled tasks that have no usable run-as identity.
 *
 * With trigger-user auth on, a scheduled turn runs as its creator (or, after a
 * claim, its claimant), re-checked against the bot's live access at every fire.
 * Tasks created before creators were recorded, by a bot turn or on the platform
 * have no such person; others have one who lost access. Their turns run with no
 * identity, so every identity-bound tool call is refused and an unattended task
 * stays stuck. Instead of a command nobody would know to type, the fire posts a
 * card into the task's chat (or bound topic) that says which task, why it needs
 * a claimant and what would run under the claimant's identity. Whoever clicks
 * "claim" — taken from the Lark-verified callback operator, never from the
 * button value or any model input — becomes the task's run-as identity in its
 * host authority record.
 *
 * Quiet by construction: one card per task (SQLite bookkeeping, survives
 * restarts). While unclaimed, later fires refresh that card in place; a
 * re-publication of the same turn (restore, identity-model replay) is not a
 * fire. A task that has an identity never gets a card.
 *
 * Every button requires the clicker to pass `canOperate` for the bot — the same
 * check a fire applies to the identity — and every accepted action is logged
 * with the task, the operator's union_id, the chat and the time.
 *
 * Everything with side effects is injected so the policy is testable without a
 * daemon; daemon.ts wires the real store, scheduler and Lark client.
 */
import { t, type Locale } from '../i18n/index.js';
import type { CardActionData } from '../im/lark/card-handler.js';
import {
  buildScheduleIdentityClaimCard,
  SCHEDULE_IDENTITY_CLAIM_ACTION,
  SCHEDULE_IDENTITY_RECLAIM_ACTION,
  SCHEDULE_IDENTITY_RERUN_ACTION,
  type ScheduleClaimCardTask,
} from '../im/lark/schedule-identity-claim-card.js';
import type {
  ScheduleAuthorityRecord,
  ScheduleClaimCardRecord,
  ScheduleIdentityGapReason,
} from '../services/schedule-authority-store.js';
import type { ScheduledTask, ScheduleRunAsClaim } from '../types.js';
import { parseScheduleRunAsClaim, scheduledTaskRunAs } from './schedule-run-as.js';
import {
  ScheduleTaskGenerationConflictError,
  scheduleTaskAuthorizationFingerprint,
  scheduleTaskAuthorizationRevision,
} from './schedule-task-generation.js';
import { isUntilDoneOpen } from '../services/schedule-until-done.js';
import type { ClaimTaskRunAsResult } from './scheduler.js';

/** Same shape the schedule mutation route accepts. */
const TASK_ID = /^[0-9a-z_]{1,50}$/;
const AUTHORIZATION_REV = /^[A-Za-z0-9_-]{43}$/;

export type HostedScheduleRegistrationOutcome = 'registered' | 'not_required' | 'failed';

export type ScheduledRunIdentity =
  | { ok: true; openId: string; unionId: string; source: 'claim' | 'creator' }
  | { ok: false; reason: ScheduleIdentityGapReason; lapsedOpenId?: string };

/**
 * The identity a scheduled run of `task` on bot `larkAppId` may act as, or why
 * there is none. The single decision behind both credential publication and
 * the claim card, so the two can never disagree about whether a task "has an
 * identity".
 */
export function resolveScheduledRunIdentity(
  task: ScheduledTask,
  larkAppId: string,
  canOperate: (openId: string, unionId: string) => boolean,
): ScheduledRunIdentity {
  const runAs = scheduledTaskRunAs(task, larkAppId);
  if (!runAs) return { ok: false, reason: 'no_creator' };
  // open_id is app-scoped: a creator recorded under another app, or by
  // union_id alone, gives this bot nobody to publish credentials for.
  if (runAs.larkAppId !== larkAppId || !runAs.openId) {
    return { ok: false, reason: runAs.source === 'claim' ? 'claimant_revoked' : 'no_creator' };
  }
  if (!canOperate(runAs.openId, runAs.unionId)) {
    return {
      ok: false,
      reason: runAs.source === 'claim' ? 'claimant_revoked' : 'creator_revoked',
      lapsedOpenId: runAs.openId,
    };
  }
  return { ok: true, openId: runAs.openId, unionId: runAs.unionId, source: runAs.source };
}

/**
 * Records the union_id of a creator the task names by open_id only, so the
 * task resolves an identity without a claim. Only a task whose
 * `creatorLarkAppId` is this bot qualifies: that field is set where the
 * open_id was proven to be the creator's own (direct and delegated creation).
 * A task without it, such as a dashboard token-login task attributed to the
 * bot owner, keeps the claim-card path. Returns the task a fire should
 * continue with: the row `record` stored, or `task` itself when nothing was
 * recorded.
 */
export async function backfillOwnerUnionId(input: {
  task: ScheduledTask;
  larkAppId: string;
  lookupUnionId(appId: string, openId: string): Promise<string | undefined>;
  record(taskId: string, appId: string, openId: string, unionId: string): ScheduledTask | undefined;
}): Promise<ScheduledTask> {
  const { task, larkAppId } = input;
  if (!task.ownerOpenId || task.ownerUnionId || parseScheduleRunAsClaim(task.runAsClaim)) return task;
  if (task.creatorLarkAppId !== larkAppId) return task;
  const unionId = await input.lookupUnionId(larkAppId, task.ownerOpenId);
  if (!unionId) return task;
  const stored = input.record(task.id, larkAppId, task.ownerOpenId, unionId);
  return stored?.ownerUnionId ? stored : task;
}

export type ClaimCardLocation =
  | { kind: 'thread'; rootMessageId: string }
  | { kind: 'chat'; chatId: string };

/**
 * Where the task's single card lives: inside the topic a task is bound to, so
 * the people who follow that topic see it; anywhere else (top level, a fresh
 * topic per run, follow-active, another chat of a multi-chat task) at the top
 * of the chat the fire ran in, which stays put across fires.
 */
export function claimCardLocation(input: {
  position: 'top-level' | 'topic' | 'new-topic' | 'task';
  task: Pick<ScheduledTask, 'chatId' | 'rootMessageId' | 'followActive'>;
  fireChatId: string;
}): ClaimCardLocation {
  const root = input.task.rootMessageId?.trim();
  if (input.position === 'topic' && root?.startsWith('om_')
    && input.task.followActive !== true && input.fireChatId === input.task.chatId) {
    return { kind: 'thread', rootMessageId: root };
  }
  return { kind: 'chat', chatId: input.fireChatId };
}

export interface ScheduleIdentityClaimDeps {
  getAuthority(appId: string, taskId: string): ScheduleAuthorityRecord | undefined;
  getCard(appId: string, taskId: string): ScheduleClaimCardRecord | undefined;
  putCard(record: Omit<ScheduleClaimCardRecord, 'createdAt' | 'updatedAt'>): void;
  claimRunAs(appId: string, taskId: string, claim: ScheduleRunAsClaim, expectedClaimedAt: string | null,
    expectedFingerprint: string): ClaimTaskRunAsResult;
  /** Same entry as `/schedule run`; false when the task is already running. */
  runTaskNow(appId: string, taskId: string, expectedFingerprint: string): boolean;
  /** Lets the task run as `unionId` on a platform-hosted Bot, proven by the
   *  clicker's own card interaction `sourceRef`. `not_required` means a direct
   *  Bot or an older platform; `registered` means the platform actually changed. */
  registerHostedSchedule(appId: string, task: ScheduledTask, unionId: string,
    sourceRef: string | undefined): Promise<HostedScheduleRegistrationOutcome>;
  canOperate(appId: string, chatId: string, openId: string, unionId: string): boolean;
  /** Lark-verified operator of a card callback (`resolveCardOperatorUnionId`). */
  resolveOperator(data: CardActionData, appId: string): Promise<{ openId?: string; unionId?: string }>;
  sendCard(appId: string, chatId: string, card: string): Promise<string>;
  replyCard(appId: string, rootMessageId: string, card: string): Promise<string>;
  updateCard(appId: string, messageId: string, card: string): Promise<void>;
  /** The message can no longer be written (past the edit window, withdrawn). */
  isCardGone(error: unknown): boolean;
  governedTools(appId: string): readonly string[];
  locale(appId: string): Locale;
  timeZone(): string;
  now(): Date;
  log: { info(message: string): void; warn(message: string): void };
}

export interface ScheduleIdentityGapInput {
  appId: string;
  task: ScheduledTask;
  /** The scheduled turn that found no identity. */
  turnId: string;
  fireChatId: string;
  location: ClaimCardLocation;
  gap: Extract<ScheduledRunIdentity, { ok: false }>;
}

function cardTask(task: ScheduledTask): ScheduleClaimCardTask {
  return {
    id: task.id,
    name: task.name,
    schedule: task.parsed?.display ?? task.schedule,
    prompt: task.prompt,
    authorizationRev: scheduleTaskAuthorizationRevision(task),
  };
}

function rawCard(card: Record<string, unknown>) {
  return { type: 'raw' as const, data: card };
}

export function createScheduleIdentityClaims(deps: ScheduleIdentityClaimDeps) {
  // One fire and one click for the same task must not interleave: both read
  // the card record and may write it, and a fire may be posting a new card.
  const chains = new Map<string, Promise<unknown>>();
  function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = chains.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(() => undefined, () => undefined);
    chains.set(key, tail);
    void tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
    return run;
  }

  function common(appId: string, task: ScheduledTask) {
    return {
      task: cardTask(task),
      tools: deps.governedTools(appId),
      timeZone: deps.timeZone(),
      locale: deps.locale(appId),
    };
  }

  function pendingCard(
    appId: string,
    task: ScheduledTask,
    gap: Extract<ScheduledRunIdentity, { ok: false }>,
    lastFiredAt: string,
  ): Record<string, unknown> {
    const claim = parseScheduleRunAsClaim(task.runAsClaim);
    return buildScheduleIdentityClaimCard({
      state: 'pending',
      ...common(appId, task),
      reason: gap.reason,
      ...(gap.lapsedOpenId ? { lapsedOpenId: gap.lapsedOpenId } : {}),
      ...(claim ? { currentClaimedAt: claim.claimedAt } : {}),
      lastFiredAt,
    });
  }

  function claimedCard(appId: string, task: ScheduledTask, claim: ScheduleRunAsClaim): Record<string, unknown> {
    return buildScheduleIdentityClaimCard({
      state: 'claimed',
      ...common(appId, task),
      claim: { openId: claim.openId, claimedAt: claim.claimedAt },
    });
  }

  function identityOf(appId: string, chatId: string, task: ScheduledTask): ScheduledRunIdentity {
    return resolveScheduledRunIdentity(task, appId,
      (openId, unionId) => deps.canOperate(appId, chatId, openId, unionId));
  }

  /** The last fire found the task's person unregistered on the hosting
   *  platform. Only a later fire or a registration from the card settles it. */
  function hostedUnregistered(appId: string, taskId: string): boolean {
    const record = deps.getCard(appId, taskId);
    return record?.status === 'pending' && record.reason === 'hosted_unregistered';
  }

  /** The card as it should look for the task's current state, and the card
   *  record status that goes with it. A task whose claimant or creator can act
   *  again is never rendered as asking for a claim. */
  function renderCurrent(appId: string, chatId: string, task: ScheduledTask, lastFiredAt?: string): {
    card: Record<string, unknown>;
    status: ScheduleClaimCardRecord['status'];
    reason?: ScheduleIdentityGapReason;
  } {
    let identity = identityOf(appId, chatId, task);
    if (identity.ok && hostedUnregistered(appId, task.id)) {
      identity = { ok: false, reason: 'hosted_unregistered', lapsedOpenId: identity.openId };
    }
    if (identity.ok) {
      const claim = parseScheduleRunAsClaim(task.runAsClaim);
      if (identity.source === 'claim' && claim) return { card: claimedCard(appId, task, claim), status: 'claimed' };
      return {
        card: buildScheduleIdentityClaimCard({ state: 'resolved', ...common(appId, task), creatorOpenId: identity.openId }),
        status: 'resolved',
      };
    }
    const fired = lastFiredAt ?? deps.getCard(appId, task.id)?.lastFiredAt ?? task.lastRunAt ?? deps.now().toISOString();
    return { card: pendingCard(appId, task, identity, fired), status: 'pending', reason: identity.reason };
  }

  /** Keep the task's card record in step with what the clicked card now shows,
   *  when the clicked card is that record's card. */
  function syncRecord(appId: string, taskId: string, messageId: string | undefined,
    status: ScheduleClaimCardRecord['status'], reason?: ScheduleIdentityGapReason): void {
    const record = deps.getCard(appId, taskId);
    if (!record || !messageId || record.messageId !== messageId || record.status === status) return;
    deps.putCard({ ...recordFields(record), status, ...(reason ? { reason } : {}) });
  }

  function toast(appId: string, type: 'success' | 'info' | 'error', key: string, vars?: Record<string, string>) {
    return { type, content: t(key, vars, deps.locale(appId)) };
  }

  function goneResponse(appId: string, taskId: string) {
    return {
      toast: toast(appId, 'info', 'scheduler.claim.toast_gone'),
      card: rawCard(buildScheduleIdentityClaimCard({ state: 'gone', taskId, locale: deps.locale(appId) })),
    };
  }

  function currentTaskSnapshot(appId: string, snapshot: ScheduledTask): ScheduledTask | undefined {
    const authority = deps.getAuthority(appId, snapshot.id);
    if (!authority || authority.state === 'revoked' || authority.kind === 'delegated') return undefined;
    const current = authority.task;
    if (scheduleTaskAuthorizationFingerprint(current) !== scheduleTaskAuthorizationFingerprint(snapshot)) return undefined;
    if ((parseScheduleRunAsClaim(current.runAsClaim)?.claimedAt ?? null)
      !== (parseScheduleRunAsClaim(snapshot.runAsClaim)?.claimedAt ?? null)) return undefined;
    return current;
  }

  function currentGapSnapshot(input: ScheduleIdentityGapInput): {
    task: ScheduledTask;
    gap: Extract<ScheduledRunIdentity, { ok: false }>;
  } | undefined {
    const task = currentTaskSnapshot(input.appId, input.task);
    if (!task) return undefined;
    const live = identityOf(input.appId, input.fireChatId, task);
    // hosted_unregistered is a platform observation, not a local access
    // failure. It remains valid only for the same still-usable local person.
    if (input.gap.reason === 'hosted_unregistered') {
      if (!live.ok || live.openId !== input.gap.lapsedOpenId) return undefined;
      return { task, gap: { ...input.gap, lapsedOpenId: live.openId } };
    }
    if (live.ok || live.reason !== input.gap.reason || live.lapsedOpenId !== input.gap.lapsedOpenId) return undefined;
    return { task, gap: live };
  }

  function currentRestoredSnapshot(input: {
    appId: string;
    task: ScheduledTask;
    identity: Extract<ScheduledRunIdentity, { ok: true }>;
  }): { task: ScheduledTask; identity: Extract<ScheduledRunIdentity, { ok: true }> } | undefined {
    const task = currentTaskSnapshot(input.appId, input.task);
    if (!task) return undefined;
    const identity = identityOf(input.appId, task.chatId, task);
    if (!identity.ok || identity.openId !== input.identity.openId
      || identity.unionId !== input.identity.unionId || identity.source !== input.identity.source) return undefined;
    return { task, identity };
  }

  /** A scheduled turn of `task` found no usable identity: post the task's card,
   *  or refresh the pending one. A refresh that fails for any reason other than
   *  the card being gone is left for the next fire (no duplicate card); a
   *  failed post rejects, and the caller logs it. Async on purpose: any
   *  failure, including a store read, must reach the caller as a rejection,
   *  never as a synchronous throw into the turn that is being prepared. */
  async function noteIdentityGap(input: ScheduleIdentityGapInput): Promise<void> {
    const { appId, task, turnId } = input;
    if (deps.governedTools(appId).length === 0) return;
    if (task.parsed?.kind === 'once' && !isUntilDoneOpen(task)) {
      deps.log.info(`[schedule-claim] no card for one-shot task=${task.id} reason=${input.gap.reason}`);
      return;
    }
    return serialized(`${appId}:${task.id}`, async () => {
      const record = deps.getCard(appId, task.id);
      if (record?.lastTurnId === turnId) return;
      const current = currentGapSnapshot(input);
      if (!current) return;
      const { task: currentTask, gap } = current;
      const firedAt = deps.now().toISOString();
      const card = JSON.stringify(pendingCard(appId, currentTask, gap, firedAt));
      // Only a still-pending card is refreshed in place. A card showing a claim
      // whose claimant has since lost access is history; that lapse is news
      // and gets a card of its own.
      if (record?.status === 'pending') {
        try {
          await deps.updateCard(appId, record.messageId, card);
          if (!currentGapSnapshot(input)) return;
          deps.putCard({
            appId, taskId: currentTask.id, messageId: record.messageId, chatId: record.chatId,
            status: 'pending', reason: gap.reason, lastTurnId: turnId, lastFiredAt: firedAt,
          });
          return;
        } catch (error) {
          if (!deps.isCardGone(error)) {
            deps.log.warn(`[schedule-claim] refresh failed task=${task.id} message=${record.messageId}: ${errorText(error)}`);
            return;
          }
        }
      }
      let messageId: string;
      let chatId = input.fireChatId;
      if (input.location.kind === 'thread') {
        try {
          messageId = await deps.replyCard(appId, input.location.rootMessageId, card);
        } catch (error) {
          if (!deps.isCardGone(error)) throw error;
          // The bound topic is gone; the chat is still the task's home.
          messageId = await deps.sendCard(appId, input.fireChatId, card);
        }
      } else {
        chatId = input.location.chatId;
        messageId = await deps.sendCard(appId, chatId, card);
      }
      if (!currentGapSnapshot(input)) return;
      deps.putCard({
        appId, taskId: currentTask.id, messageId, chatId,
        status: 'pending', reason: gap.reason, lastTurnId: turnId, lastFiredAt: firedAt,
      });
      deps.log.info(`[schedule-claim] card posted task=${currentTask.id} chat=${chatId} message=${messageId} reason=${gap.reason}`);
    });
  }

  /** A scheduled turn of `task` has a usable identity. If the task's card no
   *  longer says what is true — still asking for a claimant, or still naming a
   *  claimant although the task now runs as its creator (a Dashboard edit
   *  recorded a new creator and dropped the claim) — turn it into what is true:
   *  claimed, or resolved by the creator. Does nothing (one record read) for
   *  the usual task whose card, if any, is already current.
   *  Async for the same reason as noteIdentityGap: this runs on every fire
   *  that HAS an identity, and a broken card store must not fail that run. */
  async function noteIdentityRestored(input: {
    appId: string;
    task: ScheduledTask;
    turnId: string;
    identity: Extract<ScheduledRunIdentity, { ok: true }>;
  }): Promise<void> {
    const { appId, task, turnId, identity } = input;
    const stale = (record: ScheduleClaimCardRecord | undefined): record is ScheduleClaimCardRecord =>
      record?.status === 'pending' || (record?.status === 'claimed' && identity.source === 'creator');
    if (!stale(deps.getCard(appId, task.id))) return;
    return serialized(`${appId}:${task.id}`, async () => {
      const record = deps.getCard(appId, task.id);
      if (!stale(record)) return;
      const current = currentRestoredSnapshot(input);
      if (!current) return;
      const { task: currentTask, identity: currentIdentity } = current;
      const claim = parseScheduleRunAsClaim(currentTask.runAsClaim);
      const resolved = currentIdentity.source === 'claim' && claim
        ? { card: claimedCard(appId, currentTask, claim), status: 'claimed' as const }
        : {
          card: buildScheduleIdentityClaimCard({ state: 'resolved', ...common(appId, currentTask), creatorOpenId: currentIdentity.openId }),
          status: 'resolved' as const,
        };
      try {
        await deps.updateCard(appId, record.messageId, JSON.stringify(resolved.card));
      } catch (error) {
        if (!deps.isCardGone(error)) {
          deps.log.warn(`[schedule-claim] could not settle card task=${task.id} message=${record.messageId}: ${errorText(error)}`);
          return;
        }
      }
      if (!currentRestoredSnapshot(input)) return;
      deps.putCard({ ...recordFields(record), status: resolved.status, lastTurnId: turnId });
      deps.log.info(`[schedule-claim] card settled task=${currentTask.id} message=${record.messageId} status=${resolved.status}`);
    });
  }

  async function handleCardAction(data: CardActionData, appId: string, sourceRef?: string): Promise<any> {
    const value = data.action?.value ?? {};
    const action = value.action;
    const taskId = typeof value.task_id === 'string' && TASK_ID.test(value.task_id) ? value.task_id : undefined;
    if (!taskId || (action !== SCHEDULE_IDENTITY_CLAIM_ACTION
      && action !== SCHEDULE_IDENTITY_RECLAIM_ACTION && action !== SCHEDULE_IDENTITY_RERUN_ACTION)) {
      return { toast: toast(appId, 'error', 'scheduler.claim.toast_unsupported') };
    }
    const expectedClaimedAt = typeof value.claim_rev === 'string' && value.claim_rev ? value.claim_rev : null;
    const expectedAuthorizationRev = typeof value.auth_rev === 'string' && AUTHORIZATION_REV.test(value.auth_rev)
      ? value.auth_rev : undefined;
    // Identity comes only from the Lark-verified operator. action.value is
    // round-tripped card content and is never consulted for who clicked.
    const operator = await deps.resolveOperator(data, appId);
    if (!operator.openId || !operator.unionId) {
      return { toast: toast(appId, 'error', 'scheduler.claim.toast_identity_unverified') };
    }
    const { openId, unionId } = operator;
    return serialized(`${appId}:${taskId}`,
      () => applyCardAction(data, appId, action, taskId, expectedClaimedAt, expectedAuthorizationRev, openId, unionId, sourceRef))
      .catch(error => {
        deps.log.warn(`[schedule-claim] action=${action} task=${taskId} failed: ${errorText(error)}`);
        return { toast: toast(appId, 'error', 'scheduler.claim.toast_failed', { reason: errorText(error) }) };
      });
  }

  async function applyCardAction(
    data: CardActionData,
    appId: string,
    action: string,
    taskId: string,
    expectedClaimedAt: string | null,
    expectedAuthorizationRev: string | undefined,
    openId: string,
    unionId: string,
    sourceRef: string | undefined,
  ): Promise<any> {
    const authority = deps.getAuthority(appId, taskId);
    if (!authority || authority.state === 'revoked') return goneResponse(appId, taskId);
    if (authority.kind === 'delegated') return { toast: toast(appId, 'error', 'scheduler.claim.toast_unsupported') };
    const task = authority.task;
    const chatId = typeof data.context?.open_chat_id === 'string' ? data.context.open_chat_id : task.chatId;
    const audit = (outcome: string, extra = '') => deps.log.info(
      `[schedule-claim] action=${action} outcome=${outcome} task=${taskId} chat=${chatId} `
      + `operator_union=${unionId} operator_open=${openId}${extra} at=${deps.now().toISOString()}`,
    );
    if (!deps.canOperate(appId, chatId, openId, unionId)) {
      audit('denied');
      return { toast: toast(appId, 'error', 'scheduler.claim.toast_denied') };
    }
    const clickedMessageId = data.context?.open_message_id ?? data.open_message_id;
    const refreshed = (key: string, currentTask = task) => {
      const now = renderCurrent(appId, chatId, currentTask);
      syncRecord(appId, taskId, clickedMessageId, now.status, now.reason);
      return { toast: toast(appId, 'info', key), card: rawCard(now.card) };
    };
    /** A platform registration cannot be rolled back safely by an unconditional
     * revoke: a newer interaction may already have replaced it. If the local
     * generation changed while registration was in flight, reconcile the card
     * to the latest person instead. Their next fire still asks the platform for
     * that exact person and fails closed until this card registers them. */
    const refreshAfterRegistration = (key: string, outcome: HostedScheduleRegistrationOutcome) => {
      const latestAuthority = deps.getAuthority(appId, taskId);
      if (!latestAuthority || latestAuthority.state === 'revoked') return goneResponse(appId, taskId);
      const latest = latestAuthority.task;
      const latestIdentity = identityOf(appId, chatId, latest);
      if (outcome === 'registered' && latestIdentity.ok && latestIdentity.unionId !== unionId) {
        const gap = { ok: false as const, reason: 'hosted_unregistered' as const, lapsedOpenId: latestIdentity.openId };
        const record = deps.getCard(appId, taskId);
        const messageId = record?.messageId ?? clickedMessageId;
        const lastFiredAt = record?.lastFiredAt ?? latest.lastRunAt ?? deps.now().toISOString();
        if (messageId) {
          deps.putCard({
            ...(record ? recordFields(record) : { appId, taskId, messageId, chatId, lastFiredAt }),
            status: 'pending', reason: 'hosted_unregistered', lastFiredAt,
          });
        }
        return {
          toast: toast(appId, 'info', key),
          card: rawCard(pendingCard(appId, latest, gap, lastFiredAt)),
        };
      }
      return refreshed(key, latest);
    };
    const current = parseScheduleRunAsClaim(task.runAsClaim);
    const expectedFingerprint = scheduleTaskAuthorizationFingerprint(task);
    // Cards rendered before auth_rev existed have no way to prove their task
    // generation. Refresh them before any rerun or platform registration.
    if (!expectedAuthorizationRev || scheduleTaskAuthorizationRevision(task) !== expectedAuthorizationRev
      || (current?.claimedAt ?? null) !== expectedClaimedAt) {
      audit('stale');
      return refreshed('scheduler.claim.toast_stale');
    }
    const identity = identityOf(appId, chatId, task);
    const hostedGap = identity.ok && hostedUnregistered(appId, taskId);
    const registerFailed = () => {
      audit('register_failed');
      return { toast: toast(appId, 'error', 'scheduler.claim.toast_register_failed') };
    };

    if (action === SCHEDULE_IDENTITY_RERUN_ACTION) {
      if (!task.enabled) return { toast: toast(appId, 'error', 'scheduler.claim.toast_rerun_disabled') };
      // A run now would go out without anyone's identity and be refused.
      if (!identity.ok || hostedGap) {
        audit(identity.ok ? 'hosted_unregistered' : 'no_identity');
        const result = refreshed(identity.ok
          ? 'scheduler.claim.toast_rerun_hosted_unregistered'
          : 'scheduler.claim.toast_rerun_no_identity');
        return { ...result, toast: { ...result.toast, type: 'error' } };
      }
      let queued: boolean;
      try {
        queued = deps.runTaskNow(appId, taskId, expectedFingerprint);
      } catch (error) {
        if (!(error instanceof ScheduleTaskGenerationConflictError)) throw error;
        audit('stale');
        return refreshed('scheduler.claim.toast_stale', deps.getAuthority(appId, taskId)?.task ?? task);
      }
      audit(queued ? 'queued' : 'busy', ` run_as_union=${identity.unionId}`);
      return { toast: queued ? toast(appId, 'success', 'scheduler.claim.toast_rerun_ok') : toast(appId, 'info', 'scheduler.claim.toast_rerun_busy') };
    }

    // The person the task already runs as only needs the platform to record it.
    if (hostedGap && identity.ok && identity.openId === openId) {
      const outcome = await deps.registerHostedSchedule(appId, task, unionId, sourceRef);
      if (outcome === 'failed') return registerFailed();
      const latestAuthority = deps.getAuthority(appId, taskId);
      if (!latestAuthority || latestAuthority.state === 'revoked') return goneResponse(appId, taskId);
      const latest = latestAuthority.task;
      const latestIdentity = identityOf(appId, chatId, latest);
      const latestCurrent = parseScheduleRunAsClaim(latest.runAsClaim);
      const operatorAllowed = deps.canOperate(appId, chatId, openId, unionId);
      if (scheduleTaskAuthorizationRevision(latest) !== expectedAuthorizationRev
        || (latestCurrent?.claimedAt ?? null) !== expectedClaimedAt
        || !latestIdentity.ok || latestIdentity.openId !== openId || latestIdentity.unionId !== unionId
        || !operatorAllowed) {
        audit(operatorAllowed ? 'stale' : 'denied');
        const result = refreshAfterRegistration(operatorAllowed
          ? 'scheduler.claim.toast_stale' : 'scheduler.claim.toast_denied', outcome);
        return operatorAllowed ? result : { ...result, toast: { ...result.toast, type: 'error' } };
      }
      audit('registered');
      const record = deps.getCard(appId, taskId);
      if (record) deps.putCard({ ...recordFields(record), status: latestIdentity.source === 'claim' ? 'claimed' : 'resolved' });
      const result = refreshed('scheduler.claim.toast_claimed', latest);
      return { ...result, toast: { ...result.toast, type: 'success' } };
    }
    // "Claim" answers a card that said the task has nobody to run as. If the
    // creator or the claimant can act again, that card is out of date: handing
    // the task to the clicker would silently move a working identity. Taking
    // over is what "claim it for me instead" on a claimed card is for (and
    // that button only exists while there is a claim).
    if ((action === SCHEDULE_IDENTITY_CLAIM_ACTION || !current) && identity.ok && !hostedGap) {
      audit('not_needed');
      return refreshed('scheduler.claim.toast_not_needed');
    }
    const outcome = await deps.registerHostedSchedule(appId, task, unionId, sourceRef);
    if (outcome === 'failed') return registerFailed();
    const latestAuthority = deps.getAuthority(appId, taskId);
    if (!latestAuthority || latestAuthority.state === 'revoked') return goneResponse(appId, taskId);
    const latest = latestAuthority.task;
    const latestIdentity = identityOf(appId, chatId, latest);
    const latestCurrent = parseScheduleRunAsClaim(latest.runAsClaim);
    if (!deps.canOperate(appId, chatId, openId, unionId)) {
      audit('denied');
      const result = refreshAfterRegistration('scheduler.claim.toast_denied', outcome);
      return { ...result, toast: { ...result.toast, type: 'error' } };
    }
    const latestHostedGap = latestIdentity.ok && hostedUnregistered(appId, taskId);
    // Live access can change without changing any task field. Re-evaluate this
    // guard after the platform wait as well as before it.
    if ((action === SCHEDULE_IDENTITY_CLAIM_ACTION || !latestCurrent) && latestIdentity.ok && !latestHostedGap) {
      audit('stale');
      return refreshAfterRegistration('scheduler.claim.toast_stale', outcome);
    }
    const claim: ScheduleRunAsClaim = { openId, unionId, larkAppId: appId, claimedAt: deps.now().toISOString() };
    const result = deps.claimRunAs(appId, taskId, claim, expectedClaimedAt, expectedFingerprint);
    if (!result.ok) {
      if (result.error === 'not_found') return goneResponse(appId, taskId);
      audit(result.error);
      return refreshAfterRegistration(result.error === 'already_claimant'
        ? 'scheduler.claim.toast_already_claimant' : 'scheduler.claim.toast_stale', outcome);
    }
    audit('claimed', ` previous_union=${result.previous?.unionId ?? 'none'}`);
    const claimed = claimedCard(appId, result.task, claim);
    const record = deps.getCard(appId, taskId);
    const recordMessageId = record?.messageId ?? clickedMessageId;
    if (recordMessageId) {
      deps.putCard({
        appId, taskId, messageId: recordMessageId, chatId: record?.chatId ?? chatId,
        status: 'claimed', ...(record?.reason ? { reason: record.reason } : {}),
        ...(record?.lastTurnId ? { lastTurnId: record.lastTurnId } : {}),
        ...(record?.lastFiredAt ? { lastFiredAt: record.lastFiredAt } : {}),
      });
    }
    const otherCard = record && clickedMessageId && record.messageId !== clickedMessageId
      ? record.messageId : undefined;
    return {
      toast: toast(appId, 'success', current ? 'scheduler.claim.toast_reclaimed' : 'scheduler.claim.toast_claimed'),
      card: rawCard(claimed),
      // The clicked card updates from this response; the task's current card
      // (if a later fire posted a newer one) is patched after the ACK.
      ...(otherCard ? {
        afterAck: () => deps.updateCard(appId, otherCard, JSON.stringify(claimed)).catch(error =>
          deps.log.warn(`[schedule-claim] could not refresh card ${otherCard} for ${taskId}: ${errorText(error)}`)),
      } : {}),
    };
  }

  return { noteIdentityGap, noteIdentityRestored, handleCardAction };
}

function recordFields(record: ScheduleClaimCardRecord): Omit<ScheduleClaimCardRecord, 'createdAt' | 'updatedAt'> {
  const { createdAt: _created, updatedAt: _updated, ...fields } = record;
  return fields;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

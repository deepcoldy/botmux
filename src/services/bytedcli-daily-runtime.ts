import { dailyDigest, dailyDueDate, dailyLocalDate, dailyReportId, dailyReportRanges, dailyCommandCandidate, buildBytedcliDailyReport,
  type DailyPolicySnapshot, type BytedcliDailyReport, type BytedcliDailySettings } from '../core/bytedcli-daily-report.js';
import type { BytedcliInvocationView } from '../core/bytedcli-invocation-audit.js';
import type { BytedcliOperationPolicy } from '../core/bytedcli-operation-policy-config.js';
import { resolveBytedcliOperationRule } from '../core/bytedcli-operation-policy-config.js';
import { withBytedcliRegistrySync } from '../core/bytedcli-registry-context.js';
import { buildBytedcliDailyCard, buildBytedcliDailyOverviewCard, dailyItemApprovable, dailyReportNotificationCount, dailyReportPages, dailyReportPageItems, parseDailySelections } from '../im/lark/bytedcli-daily-card.js';
import { BytedcliDailyStore, type DailyApproval } from './bytedcli-daily-store.js';
import { dailyTargetPolicy } from './bytedcli-daily-policy.js';
import { latestReportCronSlot, reportCronWallTime, reportRangeContains, resolveReportRanges, type BytedcliReportRange } from '../core/bytedcli-report-period.js';
import type { BytedcliReportFilters } from '../core/bytedcli-report-filters.js';

export interface BytedcliDailyRuntimeDeps {
  botAppId: string;
  store: BytedcliDailyStore;
  now?: () => number;
  scan: () => readonly BytedcliInvocationView[];
  policy: () => DailyPolicySnapshot;
  apply: (target: BytedcliOperationPolicy, expected: string, guard: () => void) => Promise<void>;
  scenario: (row: BytedcliInvocationView) => { text: string; source?: string };
  resolveOwner: (unionId: string) => Promise<{ openId: string; unionId: string } | undefined>;
  ownerStatus: (unionId: string) => 'valid' | 'invalid' | 'unverified';
  send: (ownerOpenId: string, report: BytedcliDailyReport, page: number, uuid: string, guard: () => void) => Promise<string>;
}
export interface DailyCardSubmission {
  action: 'apply' | 'ignore' | 'detail' | 'summary' | 'page' | 'overview'; reportId: string; revision: string; nonce: string;
  page: number; messageId: string; operatorOpenId: string; formValue?: unknown; item?: string; offset?: number; targetPage?: number;
}
const errorCode = (error: unknown) => error instanceof Error && /^[a-z][a-z0-9_]{0,80}$/.test(error.message) ? error.message : 'daily_operation_failed';
export class BytedcliDailyRuntime {
  private inFlight = false;
  private lastScan = 0;
  private stopped = false;
  private readonly now: () => number;
  constructor(private readonly deps: BytedcliDailyRuntimeDeps) { this.now = deps.now ?? Date.now; }
  stop(): void { this.stopped = true; }
  private get bot(): string { return this.deps.botAppId; }
  private get store(): BytedcliDailyStore { return this.deps.store; }
  private async leased<T>(work: (guard: () => void) => Promise<T>): Promise<T> {
    if (this.stopped) throw new Error('daily_stopped');
    if (this.inFlight) throw new Error('daily_busy');
    const token = this.store.acquire(this.bot, this.now());
    if (!token) throw new Error('daily_busy');
    this.inFlight = true;
    const guard = () => { if (this.stopped || !this.store.owns(this.bot, token, this.now())) throw new Error('daily_lease_lost'); };
    const timer = setInterval(() => { try { this.store.renew(this.bot, token, this.now()); } catch { /* The next guard refuses a lost lease. */ } }, 10_000);
    timer.unref?.();
    try { return await work(guard); }
    finally { clearInterval(timer); this.store.release(this.bot, token); this.inFlight = false; }
  }
  private reportGuard(report: BytedcliDailyReport, guard: () => void, checkPolicy = true): void {
    guard();
    const current = this.store.settings(this.bot), saved = this.store.report(report.id);
    if (!current.settings.enabled || current.revision !== report.settingsRevision || current.settings.ownerUnionId !== report.ownerUnionId
      || !saved || saved.nonce !== report.nonce || saved.revision !== report.revision) throw new Error('daily_card_expired');
    if (this.now() - report.generatedAt > 7 * 86_400_000) throw new Error('daily_card_expired');
    this.checkOwner(report.ownerUnionId);
    if (checkPolicy && this.deps.policy().revision !== report.configRevision) throw new Error('config_changed');
  }
  private checkOwner(unionId: string): void {
    const status = this.deps.ownerStatus(unionId);
    if (status !== 'valid') throw new Error(status === 'invalid' ? 'daily_owner_not_admin' : 'daily_admin_unverified');
  }
  private revalidatedPolicy(report: BytedcliDailyReport, selected: readonly string[], snapshot: DailyPolicySnapshot,
    settings: BytedcliDailySettings): BytedcliOperationPolicy {
    const items = report.items.filter(item => selected.includes(item.id));
    if (!items.length || new Set(selected).size !== items.length) throw new Error('candidate_not_authorized');
    for (const item of items) {
      if (!dailyItemApprovable(item)) throw new Error('candidate_not_authorized');
      for (const invocation of item.invocations) {
        const candidate = dailyCommandCandidate({ schema: 'botmux.bytedcli-invocation.v1', phase: 'result', botAppId: this.bot,
          sessionId: invocation.sessionId, requestId: invocation.requestId, timestamp: invocation.at, command: invocation.command,
          executionIdentity: invocation.identity as never, executionMode: invocation.mode as never, operationId: item.operationId,
          effect: item.effect, success: invocation.result === 'unknown' ? null : invocation.result === 'success',
          ...(invocation.result === 'unknown' ? { outcome: 'unknown' } : {}) }, this.bot, snapshot, settings);
        if (!candidate.change || dailyDigest(candidate.change) !== dailyDigest(item.change) || candidate.effect !== item.effect
          || dailyDigest(candidate.path) !== dailyDigest(item.path)) throw new Error('candidate_not_authorized');
      }
    }
    return dailyTargetPolicy(snapshot, items);
  }
  private async finishApproval(approval: DailyApproval, guard: () => void): Promise<DailyApproval> {
    if (!approval.targetPolicy) throw new Error('invalid_daily_approval');
    const settle = (state: DailyApproval['state'], error?: string) => {
      const next = { ...approval, state, error }; this.store.saveApproval(next); return next;
    };
    const already = () => {
      const snapshot = this.deps.policy(), report = this.store.report(approval.reportId);
      if (dailyDigest(snapshot.botPolicy) !== dailyDigest(approval.targetPolicy) || !report) return false;
      const items = report.items.filter(item => approval.selected.includes(item.id));
      if (!snapshot.mixed || !items.length || items.length !== new Set(approval.selected).size) return false;
      return withBytedcliRegistrySync(snapshot.registry, () => items.every(item => !!item.operationId && item.invocations.length > 0
        && item.invocations.every(invocation => {
          try {
            const rule = resolveBytedcliOperationRule(item.operationId!, snapshot.globalPolicy, snapshot.botPolicy, invocation.command);
            return rule.enabled && rule.identity === 'machine';
          } catch { return false; }
        })));
    };
    // Readback precedes authorization for recovery: a completed write remains a completed write after pause/owner change.
    if (already()) return settle('applied');
    const settings = this.store.settings(this.bot);
    const snapshot = this.deps.policy();
    if (!settings.settings.enabled || settings.revision !== approval.settingsRevision || settings.settings.ownerUnionId !== approval.ownerUnionId
      || snapshot.revision !== approval.expectedRevision) return settle('conflicted', 'config_changed');
    // Pending intents can survive a software upgrade. Revalidate their consent
    // scope with today's parser before publishing any uncommitted target.
    const report = this.store.report(approval.reportId);
    if (!report || report.revision !== approval.reportRevision || report.botAppId !== this.bot
      || this.now() - approval.createdAt > 7 * 86_400_000) return settle('conflicted', 'daily_card_expired');
    try {
      if (dailyDigest(this.revalidatedPolicy(report, approval.selected, snapshot, settings.settings)) !== dailyDigest(approval.targetPolicy)) {
        return settle('conflicted', 'candidate_not_authorized');
      }
    } catch { return settle('conflicted', 'candidate_not_authorized'); }
    try {
      this.checkOwner(approval.ownerUnionId);
      await this.deps.apply(approval.targetPolicy, approval.expectedRevision, () => {
        guard(); this.checkOwner(approval.ownerUnionId); const latest = this.store.settings(this.bot);
        if (!latest.settings.enabled || latest.revision !== approval.settingsRevision || latest.settings.ownerUnionId !== approval.ownerUnionId) throw new Error('daily_card_expired');
      });
      guard();
      if (!already()) return settle('failed', 'daily_readback_failed');
      return settle('applied');
    } catch (error) {
      if (already()) return settle('applied');
      return settle(['config_changed', 'settings_changed', 'daily_card_expired'].includes(errorCode(error)) ? 'conflicted' : 'failed', errorCode(error));
    }
  }
  async tick(): Promise<void> {
    if (this.inFlight) return;
    await this.leased(async guard => {
      // Recovery settles existing write evidence even when the administrator
      // paused reporting or changed its owner/settings after the attempt.
      for (const report of this.store.unsettledReports(this.bot)) for (const delivery of this.store.deliveries(report)) if (delivery.state === 'sending') {
        guard(); this.store.delivery(report, { ...delivery, state: 'unknown', error: 'delivery_outcome_unknown' });
      }
      for (const approval of this.store.approvals(this.bot)) if (approval.state === 'applying') await this.finishApproval(approval, guard);
      const { settings, revision } = this.store.settings(this.bot);
      if (!settings.enabled) return;
      this.checkOwner(settings.ownerUnionId);
      const check = () => { guard(); if (this.store.settings(this.bot).revision !== revision) throw new Error('settings_changed'); this.checkOwner(settings.ownerUnionId); };
      let requested = this.store.requestedReport(this.bot);
      if (requested?.settingsRevision && requested.settingsRevision !== revision) { this.store.completeRequest(this.bot, requested.token); requested = undefined; }
      const now = this.now(), slot = latestReportCronSlot(settings.cron, settings.timezone, now), cursor = this.store.schedule(this.bot, revision);
      let scheduled = !requested && slot !== undefined && (cursor ? slot > cursor.at && reportCronWallTime(slot, settings.timezone) !== cursor.wall : !!dailyDueDate(now, settings))
        ? { at: slot, wall: reportCronWallTime(slot, settings.timezone) } : undefined;
      const ranges = requested?.ranges ?? (scheduled ? resolveReportRanges(settings.period, dailyLocalDate(scheduled.at, settings.timezone)) : undefined);
      const filters = requested ? requested.filters ?? settings.filters : settings.filters;
      let report = ranges && this.store.report(dailyReportId(this.bot, ranges, settings.timezone, filters));
      // A legacy single-day snapshot already represents today's planned run.
      if (!cursor && scheduled && !requested && report && report.scheduledAt === undefined && report.generatedAt >= scheduled.at
        && report.settingsRevision === revision && report.ownerUnionId === settings.ownerUnionId) {
        check(); this.store.adoptLegacySchedule(this.bot, revision, report.id, scheduled); scheduled = undefined;
      }
      if (requested || scheduled || this.now() - this.lastScan >= 15 * 60_000 && this.store.recentReports(this.bot, revision, this.now() - 7 * 86_400_000).length) {
        const rows = this.deps.scan(); guard();
        const dirty = this.store.ingest(this.bot, settings.timezone, rows);
        const snapshot = this.deps.policy();
        const rebuild = (periods: BytedcliReportRange[], previous?: BytedcliDailyReport, resend = false,
          completion: Parameters<BytedcliDailyStore['saveReport']>[2] = {}, plannedAt?: number, reportFilters?: BytedcliReportFilters) => {
          // Previously captured scene text remains tied to the same invocation when session titles change.
          const scenes = new Map(previous?.items.flatMap(item => item.invocations.map(v => [v.id, { text: v.scenario, source: v.source }] as const)) ?? []);
          const legacy = previous && !previous.ranges && periods.length === 1 && periods[0].start === periods[0].end;
          const source = periods.length === 1 && periods[0].start === periods[0].end ? this.store.rows(this.bot, periods[0].end) : this.store.rangeRows(this.bot, periods);
          const built = buildBytedcliDailyReport({ botAppId: this.bot, date: periods.at(-1)!.end, ...(!legacy ? { ranges: periods } : {}),
            ...(previous && !resend && previous.deliveryMode !== 'single-card' ? { deliveryMode: 'legacy-paged' as const } : {}),
            ...(plannedAt !== undefined ? { scheduledAt: plannedAt } : {}), settings, settingsRevision: revision, snapshot,
            ...(reportFilters !== undefined ? { filters: reportFilters } : {}),
            rows: source, now: this.now(), scenario: row => scenes.get(row.invocationId ?? '') ?? this.deps.scenario(row) });
          for (const item of built.items) if (this.store.dismissed(this.bot, item.id, this.now())) { item.change = undefined; item.blockedReason = 'ignored'; }
          check(); return this.store.saveReport(built, resend, { ...completion, guard: check });
        };
        if (ranges && (requested || scheduled || report && [...dirty].some(day => reportRangeContains(ranges, day)))) report = rebuild(ranges, report, !!requested || !!scheduled,
          { ...(scheduled ? { scheduled } : {}), ...(requested ? { request: requested.token } : {}) }, scheduled?.at ?? requested?.at ?? report?.scheduledAt, filters);
        for (const old of this.store.recentReports(this.bot, revision, this.now() - 7 * 86_400_000)) if (old.id !== report?.id && [...dirty].some(day => reportRangeContains(dailyReportRanges(old), day))
          && old.settingsRevision === revision && old.timezone === settings.timezone && this.now() - old.generatedAt <= 7 * 86_400_000)
          rebuild(dailyReportRanges(old), old, false, {}, old.scheduledAt, old.filters);
        check(); this.store.clearDirty(this.bot, dirty);
        this.lastScan = this.now();
      }
      // Pending historical corrections survive a failed send or process restart.
      const pending = this.store.recentReports(this.bot, revision, this.now() - 7 * 86_400_000).filter(old => old.id !== report?.id && old.settingsRevision === revision
        && this.now() - old.generatedAt <= 7 * 86_400_000);
      for (const current of [...(report ? [report] : []), ...pending]) await this.deliverReport(current, guard);
    });
  }
  private async deliverReport(report: BytedcliDailyReport, guard: () => void): Promise<void> {
    let deliveries = this.store.deliveries(report);
    if (report.deliveryMode !== 'single-card') {
      // An old attempted message remains its original approval anchor. Never
      // continue the remaining legacy pages or replay uncertain delivery.
      if (deliveries.some(delivery => delivery.state !== 'pending' || delivery.messageId)) {
        for (const delivery of deliveries) if (delivery.state === 'sending') {
          this.reportGuard(report, guard, false);
          this.store.delivery(report, { ...delivery, state: 'unknown', error: 'delivery_outcome_unknown' });
        }
        return;
      }
      this.reportGuard(report, guard);
      const check = () => {
        guard(); const current = this.store.settings(this.bot);
        if (!current.settings.enabled || current.revision !== report.settingsRevision || current.settings.ownerUnionId !== report.ownerUnionId) throw new Error('daily_card_expired');
        this.checkOwner(report.ownerUnionId);
        if (this.deps.policy().revision !== report.configRevision) throw new Error('config_changed');
      };
      report = this.store.adoptSingleCardReport(report, check);
      if (report.deliveryMode !== 'single-card') return;
      deliveries = this.store.deliveries(report);
    }
    // Settle an attempted write before checking permission for another one.
    // A changed command policy cannot make an unresolved send safe to replay.
    if (deliveries.some(delivery => delivery.state === 'sending')) {
      for (const delivery of deliveries) if (delivery.state === 'sending') {
        guard(); this.store.delivery(report, { ...delivery, state: 'unknown', error: 'delivery_outcome_unknown' });
      }
      deliveries = this.store.deliveries(report);
    }
    if (deliveries.length === dailyReportNotificationCount(report) && deliveries.every(d => d.state === 'sent' || d.state === 'unknown')) return;
    this.reportGuard(report, guard);
    const owner = await this.deps.resolveOwner(report.ownerUnionId);
    this.reportGuard(report, guard);
    if (!owner || owner.unionId !== report.ownerUnionId || !owner.openId.startsWith('ou_')) throw new Error('daily_owner_unverified');
    for (let page = 0; page < dailyReportNotificationCount(report); page++) {
        const prior = deliveries.find(d => d.page === page);
        if (prior?.state === 'sent' || prior?.state === 'unknown') continue;
        if (prior?.state === 'sending') { this.store.delivery(report, { page, state: 'unknown', error: 'delivery_outcome_unknown' }); continue; }
        this.reportGuard(report, guard);
        this.store.delivery(report, { page, state: 'sending' });
        try {
          const messageId = await this.deps.send(owner.openId, report, page, dailyDigest([report.id, report.nonce, page]), () => this.reportGuard(report!, guard));
          guard(); this.store.delivery(report, { page, state: 'sent', messageId });
        } catch (error) {
          this.store.delivery(report, { page, state: 'unknown', error: errorCode(error) });
          throw error;
        }
    }
  }
  async submit(input: DailyCardSubmission): Promise<{ approval?: DailyApproval; card: ReturnType<typeof buildBytedcliDailyCard> }> {
    return this.leased(async guard => {
      const report = this.store.report(input.reportId);
      if (!report || report.botAppId !== this.bot || report.nonce !== input.nonce || report.revision !== input.revision
        || !Number.isInteger(input.page) || input.page < 0 || input.page >= dailyReportPages(report)) throw new Error('daily_card_expired');
      this.reportGuard(report, guard, false);
      const delivery = this.store.deliveries(report).find(d => d.page === (report.deliveryMode === 'single-card' ? 0 : input.page));
      if (delivery?.state !== 'sent' || !input.messageId || delivery.messageId !== input.messageId) throw new Error('daily_card_expired');
      const owner = await this.deps.resolveOwner(report.ownerUnionId);
      this.reportGuard(report, guard, false);
      if (!owner || owner.unionId !== report.ownerUnionId || owner.openId !== input.operatorOpenId) throw new Error('daily_owner_required');
      const approvals = () => this.store.approvals(this.bot).filter(a => a.reportId === report.id);
      if (input.action === 'page' || input.action === 'overview') {
        if (report.deliveryMode !== 'single-card') throw new Error('daily_card_expired');
        if (input.action === 'overview') return { card: buildBytedcliDailyOverviewCard(report, approvals()) };
        if (!Number.isInteger(input.targetPage) || input.targetPage! < 0 || input.targetPage! >= dailyReportPages(report)) throw new Error('invalid_daily_candidate');
        return { card: buildBytedcliDailyCard(report, input.targetPage!, approvals()) };
      }
      if (input.action === 'detail' || input.action === 'summary') {
        if (input.action === 'detail' && (!dailyReportPageItems(report, input.page).some(i => i.id === input.item)
          || !Number.isInteger(input.offset ?? 0) || (input.offset ?? 0) < 0 || (input.offset ?? 0) >= report.items.find(i => i.id === input.item)!.count)) throw new Error('invalid_daily_candidate');
        return { card: buildBytedcliDailyCard(report, input.page, approvals(), input.action === 'detail' ? { item: input.item!, offset: input.offset ?? 0 } : undefined) };
      }
      const selected = parseDailySelections(input.formValue, dailyReportPageItems(report, input.page));
      const id = dailyDigest([report.id, report.nonce, input.action, selected]);
      const old = this.store.approval(id);
      if (old) return { approval: old, card: buildBytedcliDailyCard(report, input.page, approvals()) };
      const approval: DailyApproval = { id, reportId: report.id, reportRevision: report.revision, botAppId: this.bot,
        ownerUnionId: report.ownerUnionId, selected, action: input.action, state: input.action === 'ignore' ? 'ignored' : 'applying',
        expectedRevision: report.configRevision, settingsRevision: report.settingsRevision, createdAt: this.now() };
      if (input.action === 'ignore') {
        this.store.ignoreApproval(approval, this.now() + 7 * 86_400_000);
      } else {
        this.reportGuard(report, guard);
        const { settings } = this.store.settings(this.bot), snapshot = this.deps.policy();
        approval.targetPolicy = this.revalidatedPolicy(report, selected, snapshot, settings);
        this.store.saveApproval(approval);
        await this.finishApproval(approval, guard);
      }
      return { approval: this.store.approval(id), card: buildBytedcliDailyCard(report, input.page, approvals()) };
    });
  }
}

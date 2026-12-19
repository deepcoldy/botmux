import { constants, closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { ensureBytedcliPrivateDirectory } from '../core/bytedcli-broker-audit.js';
import { dailyDigest, dailyLocalDate, DEFAULT_BYTEDCLI_DAILY_SETTINGS, normalizeBytedcliDailySettings,
  type BytedcliDailyReport, type BytedcliDailySettings } from '../core/bytedcli-daily-report.js';
import type { BytedcliInvocationView } from '../core/bytedcli-invocation-audit.js';
import type { BytedcliOperationPolicy } from '../core/bytedcli-operation-policy-config.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from './sqlite-compat.js';
import { normalizeReportRanges, validReportDate, type BytedcliReportRange } from '../core/bytedcli-report-period.js';
import { normalizeBytedcliReportFilters, type BytedcliReportFilters } from '../core/bytedcli-report-filters.js';

export function bytedcliDailyStoreRoot(home = homedir()): string { return join(realpathSync(home), '.botmux', 'host-authority', 'bytedcli-daily'); }
export type DailyDeliveryState = 'pending' | 'sending' | 'sent' | 'unknown';
export interface DailyDelivery { page: number; state: DailyDeliveryState; messageId?: string; error?: string }
export interface DailyApproval {
  id: string; reportId: string; reportRevision: string; botAppId: string; ownerUnionId: string;
  selected: string[]; action: 'apply' | 'ignore'; state: 'applying' | 'applied' | 'ignored' | 'conflicted' | 'failed';
  expectedRevision: string; settingsRevision: string; targetPolicy?: BytedcliOperationPolicy; error?: string; createdAt: number;
}
export interface DailyReportRequest { token: string; ranges: BytedcliReportRange[]; settingsRevision?: string; at?: number; filters?: BytedcliReportFilters }
export interface DailyScheduledSlot { at: number; wall: string }
export class BytedcliDailyStore {
  private readonly db: DatabaseSyncLike;
  constructor(readonly root = bytedcliDailyStoreRoot()) {
    ensureBytedcliPrivateDirectory(root);
    const path = join(root, 'daily.sqlite');
    // SQLite opens after a no-follow, exclusive-create/ownership check in the private directory.
    const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    closeSync(fd);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600
      || process.getuid && stat.uid !== process.getuid()) throw new Error('unsafe_daily_store');
    this.db = openDatabaseSyncOrThrow(path);
    try {
      this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS settings(bot TEXT PRIMARY KEY, generation INTEGER NOT NULL, body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS invocations(bot TEXT NOT NULL,id TEXT NOT NULL,day TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(bot,id));
        CREATE INDEX IF NOT EXISTS invocations_day ON invocations(bot,day);
        CREATE TABLE IF NOT EXISTS dirty_days(bot TEXT NOT NULL,day TEXT NOT NULL,PRIMARY KEY(bot,day));
        CREATE TABLE IF NOT EXISTS reports(id TEXT PRIMARY KEY,bot TEXT NOT NULL,day TEXT NOT NULL,body TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS reports_bot ON reports(bot,day);
        CREATE TABLE IF NOT EXISTS deliveries(report TEXT NOT NULL,revision TEXT NOT NULL,page INTEGER NOT NULL,state TEXT NOT NULL,
          message TEXT,error TEXT,PRIMARY KEY(report,revision,page));
        CREATE TABLE IF NOT EXISTS approvals(id TEXT PRIMARY KEY,bot TEXT NOT NULL,body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS leases(bot TEXT PRIMARY KEY,token TEXT NOT NULL,until_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS requests(bot TEXT PRIMARY KEY,day TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS dismissals(bot TEXT NOT NULL,item TEXT NOT NULL,until_at INTEGER NOT NULL,PRIMARY KEY(bot,item));
        CREATE TABLE IF NOT EXISTS report_schedule(bot TEXT PRIMARY KEY,revision TEXT NOT NULL,at INTEGER NOT NULL,wall TEXT NOT NULL);`);
    } catch (error) { this.db.close(); throw error; }
  }
  close(): void { this.db.close(); }
  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = work(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  settings(bot: string): { settings: BytedcliDailySettings; revision: string } {
    const row = this.db.prepare('SELECT generation,body FROM settings WHERE bot=?').get(bot) as { generation: number; body: string } | undefined;
    const raw = row ? JSON.parse(row.body) : undefined;
    const settings = raw ? normalizeBytedcliDailySettings(raw) : normalizeBytedcliDailySettings(DEFAULT_BYTEDCLI_DAILY_SETTINGS);
    // Project new fields without expiring already-issued legacy cards merely
    // because this process upgraded. The next administrator save increments CAS.
    const material = raw && !Object.hasOwn(raw, 'cron') && !Object.hasOwn(raw, 'period')
      ? { enabled: settings.enabled, ownerUnionId: settings.ownerUnionId, time: raw.time, timezone: settings.timezone,
        allowWrite: settings.allowWrite, allowUnknown: settings.allowUnknown } : settings;
    return { settings, revision: dailyDigest([row?.generation ?? 0, material]) };
  }
  saveSettings(bot: string, raw: unknown, expected: string, guard?: () => void): ReturnType<BytedcliDailyStore['settings']> {
    const settings = normalizeBytedcliDailySettings(raw);
    return this.transaction(() => {
      guard?.();
      if (this.settings(bot).revision !== expected) throw new Error('settings_changed');
      this.db.prepare(`INSERT INTO settings(bot,generation,body) VALUES(?,1,?)
        ON CONFLICT(bot) DO UPDATE SET generation=generation+1,body=excluded.body`).run(bot, JSON.stringify(settings));
      // Keep activation and settings atomic so a restart before the first
      // occurrence retains its baseline and can recover a missed cron slot.
      const saved = this.settings(bot);
      if (settings.enabled) this.db.prepare('INSERT OR REPLACE INTO report_schedule(bot,revision,at,wall) VALUES(?,?,?,?)')
        .run(bot, saved.revision, Date.now() - 1, '');
      else this.db.prepare('DELETE FROM report_schedule WHERE bot=?').run(bot);
      guard?.(); return saved;
    });
  }
  ingest(bot: string, timezone: string, rows: readonly BytedcliInvocationView[]): Set<string> {
    return this.transaction(() => {
      const dirty = new Set<string>();
      const insert = this.db.prepare(`INSERT INTO invocations(bot,id,day,body) VALUES(?,?,?,?)
        ON CONFLICT(bot,id) DO UPDATE SET day=excluded.day,body=excluded.body`);
      for (const row of rows) if (row.botAppId === bot && Number.isFinite(Date.parse(row.startedAt ?? row.timestamp))) {
        const id = row.invocationId ?? dailyDigest([bot, row.sessionId, row.requestId]);
        const day = dailyLocalDate(row.startedAt ?? row.timestamp, timezone), body = JSON.stringify(row);
        const old = this.db.prepare('SELECT day,body FROM invocations WHERE bot=? AND id=?').get(bot, id) as { day: string; body: string } | undefined;
        if (old?.body !== body || old.day !== day) { dirty.add(day); if (old) dirty.add(old.day); insert.run(bot, id, day, body); }
      }
      for (const day of dirty) this.db.prepare('INSERT OR IGNORE INTO dirty_days(bot,day) VALUES(?,?)').run(bot, day);
      return new Set(this.db.prepare('SELECT day FROM dirty_days WHERE bot=?').all(bot).map(row => (row as { day: string }).day));
    });
  }
  rows(bot: string, day: string): BytedcliInvocationView[] {
    return this.db.prepare('SELECT body FROM invocations WHERE bot=? AND day=? ORDER BY id').all(bot, day)
      .map(row => JSON.parse((row as { body: string }).body));
  }
  rangeRows(bot: string, raw: readonly BytedcliReportRange[]): BytedcliInvocationView[] {
    const ranges = normalizeReportRanges(raw);
    return this.db.prepare(`SELECT body FROM invocations WHERE bot=? AND (${ranges.map(() => '(day>=? AND day<=?)').join(' OR ')}) ORDER BY id`)
      .all(bot, ...ranges.flatMap(range => [range.start, range.end])).map(row => JSON.parse((row as { body: string }).body));
  }
  clearDirty(bot: string, days: Iterable<string>): void {
    this.transaction(() => { for (const day of days) this.db.prepare('DELETE FROM dirty_days WHERE bot=? AND day=?').run(bot, day); });
  }
  report(id: string): BytedcliDailyReport | undefined {
    const row = this.db.prepare('SELECT body FROM reports WHERE id=?').get(id) as { body: string } | undefined;
    return row ? JSON.parse(row.body) : undefined;
  }
  reports(bot: string): BytedcliDailyReport[] {
    return this.db.prepare("SELECT body FROM reports WHERE bot=? ORDER BY json_extract(body,'$.generatedAt') DESC,day DESC LIMIT 30").all(bot)
      .map(row => JSON.parse((row as { body: string }).body));
  }
  recentReports(bot: string, revision: string, since: number): BytedcliDailyReport[] {
    return this.db.prepare("SELECT body FROM reports WHERE bot=? AND json_extract(body,'$.settingsRevision')=? AND json_extract(body,'$.generatedAt')>=? ORDER BY json_extract(body,'$.generatedAt') DESC")
      .all(bot, revision, since).map(row => JSON.parse((row as { body: string }).body));
  }
  unsettledReports(bot: string): BytedcliDailyReport[] {
    return this.db.prepare("SELECT DISTINCT reports.body FROM reports JOIN deliveries ON deliveries.report=reports.id WHERE reports.bot=? AND deliveries.state='sending'")
      .all(bot).map(row => JSON.parse((row as { body: string }).body) as BytedcliDailyReport)
      .filter(report => this.deliveries(report).some(delivery => delivery.state === 'sending'));
  }
  schedule(bot: string, revision: string): DailyScheduledSlot | undefined {
    return (this.db.prepare('SELECT at,wall FROM report_schedule WHERE bot=? AND revision=?').get(bot, revision) as DailyScheduledSlot | null | undefined) ?? undefined;
  }
  adoptLegacySchedule(bot: string, revision: string, reportId: string, scheduled: DailyScheduledSlot): void {
    this.transaction(() => {
      const report = this.report(reportId);
      if (this.settings(bot).revision !== revision || report?.settingsRevision !== revision) throw new Error('settings_changed');
      this.db.prepare('INSERT OR REPLACE INTO report_schedule(bot,revision,at,wall) VALUES(?,?,?,?)').run(bot, revision, scheduled.at, scheduled.wall);
    });
  }
  saveReport(raw: Omit<BytedcliDailyReport, 'nonce' | 'revision'>, resend = false,
    completion: { scheduled?: DailyScheduledSlot; request?: string; guard?: () => void } = {}): BytedcliDailyReport {
    return this.transaction(() => {
      completion.guard?.();
      if ((completion.scheduled || completion.request) && this.settings(raw.botAppId).revision !== raw.settingsRevision) throw new Error('settings_changed');
      const old = this.report(raw.id);
      const prior = completion.scheduled && this.schedule(raw.botAppId, raw.settingsRevision);
      if (prior && (prior.at >= completion.scheduled!.at || prior.wall === completion.scheduled!.wall)) {
        if (old) return old;
        throw new Error('schedule_changed');
      }
      const revision = dailyDigest({ ...raw, generatedAt: 0 });
      const report = !resend && old?.revision === revision ? old : { ...raw, revision, nonce: randomUUID() };
      if (report !== old) {
        this.db.prepare('INSERT OR REPLACE INTO reports(id,bot,day,body) VALUES(?,?,?,?)').run(report.id, report.botAppId, report.date, JSON.stringify(report));
        this.db.prepare('DELETE FROM deliveries WHERE report=?').run(report.id);
      }
      if (completion.scheduled) this.db.prepare('INSERT OR REPLACE INTO report_schedule(bot,revision,at,wall) VALUES(?,?,?,?)')
        .run(raw.botAppId, raw.settingsRevision, completion.scheduled.at, completion.scheduled.wall);
      if (completion.request) this.completeRequest(raw.botAppId, completion.request);
      completion.guard?.();
      return report;
    });
  }
  deliveries(report: BytedcliDailyReport): DailyDelivery[] {
    return this.db.prepare('SELECT page,state,message AS messageId,error FROM deliveries WHERE report=? AND revision=? ORDER BY page')
      .all(report.id, dailyDigest([report.revision, report.nonce])) as DailyDelivery[];
  }
  adoptSingleCardReport(report: BytedcliDailyReport, guard: () => void): BytedcliDailyReport {
    return this.transaction(() => {
      guard();
      const current = this.report(report.id);
      if (!current || current.botAppId !== report.botAppId || current.nonce !== report.nonce || current.revision !== report.revision) throw new Error('daily_card_expired');
      if (current.deliveryMode === 'single-card' || this.deliveries(current).some(delivery => delivery.state !== 'pending' || delivery.messageId)) return current;
      const { nonce: _nonce, revision: _revision, ...raw } = current;
      const nextRaw = { ...raw, deliveryMode: 'single-card' as const };
      const next = { ...nextRaw, revision: dailyDigest({ ...nextRaw, generatedAt: 0 }), nonce: randomUUID() };
      this.db.prepare('UPDATE reports SET body=? WHERE id=?').run(JSON.stringify(next), next.id);
      this.db.prepare('DELETE FROM deliveries WHERE report=?').run(next.id);
      guard(); return next;
    });
  }
  delivery(report: BytedcliDailyReport, delivery: DailyDelivery): void {
    this.transaction(() => {
      const current = this.report(report.id);
      if (!current || current.nonce !== report.nonce || current.revision !== report.revision) return;
      this.db.prepare('INSERT OR REPLACE INTO deliveries(report,revision,page,state,message,error) VALUES(?,?,?,?,?,?)')
        .run(report.id, dailyDigest([report.revision, report.nonce]), delivery.page, delivery.state, delivery.messageId ?? null, delivery.error ?? null);
    });
  }
  approval(id: string): DailyApproval | undefined {
    const row = this.db.prepare('SELECT body FROM approvals WHERE id=?').get(id) as { body: string } | undefined;
    return row ? JSON.parse(row.body) : undefined;
  }
  approvals(bot: string): DailyApproval[] {
    return this.db.prepare('SELECT body FROM approvals WHERE bot=?').all(bot).map(row => JSON.parse((row as { body: string }).body));
  }
  saveApproval(approval: DailyApproval): void {
    this.db.prepare('INSERT OR REPLACE INTO approvals(id,bot,body) VALUES(?,?,?)').run(approval.id, approval.botAppId, JSON.stringify(approval));
  }
  ignoreApproval(approval: DailyApproval, until: number): void {
    this.transaction(() => {
      for (const item of approval.selected) this.db.prepare('INSERT OR REPLACE INTO dismissals(bot,item,until_at) VALUES(?,?,?)')
        .run(approval.botAppId, item, until);
      this.saveApproval(approval);
    });
  }
  dismissed(bot: string, item: string, now: number): boolean {
    const row = this.db.prepare('SELECT until_at FROM dismissals WHERE bot=? AND item=?').get(bot, item) as { until_at: number } | undefined;
    return (row?.until_at ?? 0) > now;
  }
  request(bot: string, day: string): void { this.db.prepare('INSERT OR REPLACE INTO requests(bot,day) VALUES(?,?)').run(bot, day); }
  enqueueReport(bot: string, raw: readonly BytedcliReportRange[], settingsRevision: string, at: number, guard?: () => void, rawFilters?: BytedcliReportFilters): DailyReportRequest {
    const ranges = normalizeReportRanges(raw);
    const filters = rawFilters === undefined ? undefined : normalizeBytedcliReportFilters(rawFilters);
    return this.transaction(() => {
      guard?.(); if (this.settings(bot).revision !== settingsRevision) throw new Error('settings_changed');
      const token = JSON.stringify({ id: randomUUID(), ranges, settingsRevision, at, ...(filters !== undefined ? { filters } : {}) });
      this.request(bot, token); guard?.(); return { token, ranges, settingsRevision, at, ...(filters !== undefined ? { filters } : {}) };
    });
  }
  requestedReport(bot: string): DailyReportRequest | undefined {
    const token = this.requested(bot); if (!token) return undefined;
    if (validReportDate(token)) return { token, ranges: [{ start: token, end: token }] };
    try {
      const raw = JSON.parse(token);
      if (typeof raw.id !== 'string' || typeof raw.settingsRevision !== 'string' || !Number.isFinite(raw.at)) throw new Error();
      return { token, ranges: normalizeReportRanges(raw.ranges), settingsRevision: raw.settingsRevision, at: raw.at,
        ...(raw.filters !== undefined ? { filters: normalizeBytedcliReportFilters(raw.filters) } : {}) };
    } catch { throw new Error('invalid_report_request'); }
  }
  requested(bot: string): string | undefined {
    return (this.db.prepare('SELECT day FROM requests WHERE bot=?').get(bot) as { day: string } | undefined)?.day;
  }
  completeRequest(bot: string, day: string): void { this.db.prepare('DELETE FROM requests WHERE bot=? AND day=?').run(bot, day); }
  acquire(bot: string, now: number): string | undefined {
    const token = randomUUID();
    return this.transaction(() => {
      const row = this.db.prepare('SELECT until_at FROM leases WHERE bot=?').get(bot) as { until_at: number } | undefined;
      if ((row?.until_at ?? 0) > now) return undefined;
      this.db.prepare('INSERT OR REPLACE INTO leases(bot,token,until_at) VALUES(?,?,?)').run(bot, token, now + 30_000);
      return token;
    });
  }
  renew(bot: string, token: string, now: number): boolean {
    return Number(this.db.prepare('UPDATE leases SET until_at=? WHERE bot=? AND token=? AND until_at>?').run(now + 30_000, bot, token, now).changes) === 1;
  }
  owns(bot: string, token: string, now: number): boolean {
    return !!this.db.prepare('SELECT 1 FROM leases WHERE bot=? AND token=? AND until_at>?').get(bot, token, now);
  }
  release(bot: string, token: string): void { this.db.prepare('DELETE FROM leases WHERE bot=? AND token=?').run(bot, token); }
}

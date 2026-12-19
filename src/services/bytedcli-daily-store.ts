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

export function bytedcliDailyStoreRoot(home = homedir()): string { return join(realpathSync(home), '.botmux', 'host-authority', 'bytedcli-daily'); }
export type DailyDeliveryState = 'pending' | 'sending' | 'sent' | 'unknown';
export interface DailyDelivery { page: number; state: DailyDeliveryState; messageId?: string; error?: string }
export interface DailyApproval {
  id: string; reportId: string; reportRevision: string; botAppId: string; ownerUnionId: string;
  selected: string[]; action: 'apply' | 'ignore'; state: 'applying' | 'applied' | 'ignored' | 'conflicted' | 'failed';
  expectedRevision: string; settingsRevision: string; targetPolicy?: BytedcliOperationPolicy; error?: string; createdAt: number;
}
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
        CREATE TABLE IF NOT EXISTS dismissals(bot TEXT NOT NULL,item TEXT NOT NULL,until_at INTEGER NOT NULL,PRIMARY KEY(bot,item));`);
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
    const settings = row ? normalizeBytedcliDailySettings(JSON.parse(row.body)) : { ...DEFAULT_BYTEDCLI_DAILY_SETTINGS };
    return { settings, revision: dailyDigest([row?.generation ?? 0, settings]) };
  }
  saveSettings(bot: string, raw: unknown, expected: string): ReturnType<BytedcliDailyStore['settings']> {
    const settings = normalizeBytedcliDailySettings(raw);
    return this.transaction(() => {
      if (this.settings(bot).revision !== expected) throw new Error('settings_changed');
      this.db.prepare(`INSERT INTO settings(bot,generation,body) VALUES(?,1,?)
        ON CONFLICT(bot) DO UPDATE SET generation=generation+1,body=excluded.body`).run(bot, JSON.stringify(settings));
      return this.settings(bot);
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
  report(id: string): BytedcliDailyReport | undefined {
    const row = this.db.prepare('SELECT body FROM reports WHERE id=?').get(id) as { body: string } | undefined;
    return row ? JSON.parse(row.body) : undefined;
  }
  reports(bot: string): BytedcliDailyReport[] {
    return this.db.prepare('SELECT body FROM reports WHERE bot=? ORDER BY day DESC LIMIT 30').all(bot)
      .map(row => JSON.parse((row as { body: string }).body));
  }
  saveReport(raw: Omit<BytedcliDailyReport, 'nonce' | 'revision'>, resend = false): BytedcliDailyReport {
    return this.transaction(() => {
      const old = this.report(raw.id);
      const revision = dailyDigest({ ...raw, generatedAt: 0 });
      this.db.prepare('DELETE FROM dirty_days WHERE bot=? AND day=?').run(raw.botAppId, raw.date);
      if (!resend && old?.revision === revision) return old;
      const report = { ...raw, revision, nonce: randomUUID() };
      this.db.prepare('INSERT OR REPLACE INTO reports(id,bot,day,body) VALUES(?,?,?,?)').run(report.id, report.botAppId, report.date, JSON.stringify(report));
      this.db.prepare('DELETE FROM deliveries WHERE report=?').run(report.id);
      return report;
    });
  }
  deliveries(report: BytedcliDailyReport): DailyDelivery[] {
    return this.db.prepare('SELECT page,state,message AS messageId,error FROM deliveries WHERE report=? AND revision=? ORDER BY page')
      .all(report.id, dailyDigest([report.revision, report.nonce])) as DailyDelivery[];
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

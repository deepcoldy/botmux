import type { IncomingMessage, ServerResponse } from 'node:http';
import { loadBotConfigsCached } from '../bot-registry.js';
import { BytedcliDailyStore } from '../services/bytedcli-daily-store.js';
import { getBotOwner } from '../services/bot-owner-store.js';
import { dailyLocalDate } from '../core/bytedcli-daily-report.js';
import { readReportAdmins, type BytedcliReportAdminRoster } from '../services/bytedcli-report-admins.js';
import { resolveReportRanges, type BytedcliReportPeriod } from '../core/bytedcli-report-period.js';
import { normalizeBytedcliDailySettings } from '../core/bytedcli-daily-report.js';
import { dailyReportPages, dailyReportNotificationCount } from '../im/lark/bytedcli-daily-card.js';
import { normalizeBytedcliReportFilters } from '../core/bytedcli-report-filters.js';

export async function handleBytedcliDailyApi(req: IncomingMessage, res: ServerResponse, url: URL, options: {
  hostAdmin: boolean; csrfValid: boolean; dataDir: string;
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<unknown>;
  store?: BytedcliDailyStore; validateBot?: (bot: string) => void; now?: () => number;
  readAdmins?: (bot: string) => BytedcliReportAdminRoster;
}): Promise<void> {
  const answer = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)); };
  if (!options.hostAdmin) return answer(403, { error: 'bytedcli_daily_admin_required' });
  if (req.method !== 'GET' && !options.csrfValid) return answer(403, { error: 'csrf_required' });
  let store: BytedcliDailyStore | undefined;
  try {
    const bot = url.searchParams.get('bot') ?? '';
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(bot)) throw new Error('invalid_daily_bot');
    const validateBot = options.validateBot ?? ((id: string) => {
      if (!loadBotConfigsCached().some(config => config.larkAppId === id)) throw new Error('invalid_daily_bot');
    });
    validateBot(bot);
    const admins = () => (options.readAdmins ?? (id => readReportAdmins(options.dataDir, id)))(bot);
    const validateOwner = (settings: { enabled: boolean; ownerUnionId: string }) => {
      validateBot(bot);
      if (!settings.enabled) return;
      const roster = admins();
      if (!roster.admins.some(admin => admin.unionId === settings.ownerUnionId)) throw new Error(roster.complete ? 'invalid_report_owner' : 'report_admin_unverified');
    };
    store = options.store ?? new BytedcliDailyStore();
    if (req.method === 'GET') {
      const id = url.searchParams.get('report');
      if (id) {
        const report = store.report(id);
        if (!report || report.botAppId !== bot) return answer(404, { error: 'daily_report_not_found' });
        return answer(200, { report, deliveries: store.deliveries(report), approvals: store.approvals(bot).filter(a => a.reportId === id).map(({ targetPolicy: _target, ...a }) => a) });
      }
      const roster = admins(), owner = getBotOwner(options.dataDir, bot)?.unionId;
      return answer(200, { ...store.settings(bot), admins: roster.admins, adminsComplete: roster.complete,
        suggestedOwner: roster.admins.some(admin => admin.unionId === owner) ? owner : undefined,
        reports: store.reports(bot).map(({ items, ...report }) => ({ ...report, commands: items.length, pages: dailyReportPages({ ...report, items }),
          notifications: dailyReportNotificationCount({ ...report, items }),
          deliveries: store!.deliveries({ ...report, items }) })) });
    }
    const raw = await options.readBody(req, 16 * 1024);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid_daily_request');
    const body = raw as Record<string, unknown>;
    // Body reads can wait while an administrator removes the bound Bot.
    // Recheck immediately before the synchronous settings/request mutation.
    validateBot(bot);
    if (req.method === 'PUT' && url.pathname === '/api/bytedcli-daily') {
      if (typeof body.expectedRevision !== 'string') throw new Error('settings_changed');
      const normalized = normalizeBytedcliDailySettings(body.settings);
      resolveReportRanges(normalized.period, dailyLocalDate((options.now ?? Date.now)(), normalized.timezone));
      return answer(200, store.saveSettings(bot, normalized, body.expectedRevision, () => validateOwner(normalized)));
    }
    if (req.method === 'POST' && url.pathname === '/api/bytedcli-daily/generate') {
      const current = store.settings(bot);
      if (body.expectedRevision !== current.revision) throw new Error('settings_changed');
      if (!current.settings.enabled) throw new Error('daily_disabled');
      const now = (options.now ?? Date.now)();
      if (body.date !== undefined && (typeof body.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.date)
        || !Number.isFinite(Date.parse(body.date + 'T12:00:00Z')) || new Date(body.date + 'T12:00:00Z').toISOString().slice(0, 10) !== body.date)) throw new Error('invalid_daily_date');
      const period: BytedcliReportPeriod = body.date !== undefined ? { kind: 'custom', ranges: [{ start: body.date as string, end: body.date as string }] }
        : body.ranges !== undefined ? { kind: 'custom', ranges: body.ranges as never } : body.period as BytedcliReportPeriod ?? current.settings.period;
      const ranges = resolveReportRanges(period, dailyLocalDate(now, current.settings.timezone));
      const filters = body.filters === undefined ? current.settings.filters : normalizeBytedcliReportFilters(body.filters);
      store.enqueueReport(bot, ranges, current.revision, now, () => validateOwner(current.settings), filters);
      return answer(202, { ok: true, ranges, ...(filters !== undefined ? { filters } : {}), ...(body.date !== undefined ? { date: body.date } : {}) });
    }
    answer(405, { error: 'method_not_allowed' });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    answer(message === 'settings_changed' ? 409 : /^invalid_|daily_disabled/.test(message) ? 400 : 503,
      { error: /^[a-z][a-z0-9_]{0,80}$/.test(message) ? message : 'bytedcli_daily_unavailable' });
  } finally { if (!options.store) store?.close(); }
}

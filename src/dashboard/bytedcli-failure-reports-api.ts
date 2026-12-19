import type { IncomingMessage, ServerResponse } from 'node:http';
import { loadBotConfigsCached } from '../bot-registry.js';
import { createBytedcliFailureReports, type BytedcliFailureReports } from '../services/bytedcli-failure-reports.js';
import { useExistingBytedcliConfiguration } from '../core/bytedcli-registry-host-context.js';

export async function handleBytedcliFailureReportsApi(req: IncomingMessage, res: ServerResponse, url: URL, options: {
  hostAdmin: boolean; csrfValid: boolean; dataDir: string;
  readBody(req: IncomingMessage, maxBytes?: number): Promise<unknown>;
  validateBot?: (bot: string) => void;
  reports?: Pick<BytedcliFailureReports, 'query' | 'register'>;
}): Promise<void> {
  const answer = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  if (!options.hostAdmin) return answer(403, { error: 'bytedcli_report_admin_required' });
  if (!options.csrfValid) return answer(403, { error: 'csrf_required' });
  if (req.method !== 'POST') return answer(405, { error: 'method_not_allowed' });
  // Standalone/legacy callers must parse Bot policies against the same release
  // as the configured registry, including policies written by this endpoint.
  if (!options.reports) useExistingBytedcliConfiguration();
  try {
    const bot = url.searchParams.get('bot') ?? '';
    if (!/^cli_[A-Za-z0-9_-]{1,128}$/.test(bot)) throw new Error('invalid_report_bot');
    const validateBot = options.validateBot ?? (id => {
      if (!loadBotConfigsCached().some(config => config.larkAppId === id)) throw new Error('invalid_report_bot');
    });
    validateBot(bot);
    const raw = await options.readBody(req, 16 * 1024);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid_report_request');
    const body = raw as Record<string, unknown>;
    validateBot(bot);
    const reports = options.reports ?? createBytedcliFailureReports(bot, options.dataDir);
    if (url.pathname === '/api/bytedcli-failure-reports/query') return answer(200, reports.query(body));
    if (url.pathname === '/api/bytedcli-failure-reports/register') {
      if (Object.keys(body).some(key => !['query', 'expectedRevision', 'expectedReportRevision', 'selected'].includes(key))) throw new Error('invalid_report_request');
      return answer(200, { ok: true, ...await reports.register(body.query, body.expectedRevision, body.selected, body.expectedReportRevision) });
    }
    answer(404, { error: 'report_route_not_found' });
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    answer(code === 'config_changed' || code === 'report_changed' ? 409 : /^invalid_|candidate_not_authorized/.test(code) ? 400 : 503,
      { error: /^[a-z][a-z0-9_]{0,80}$/.test(code) ? code : 'bytedcli_report_unavailable' });
  }
}

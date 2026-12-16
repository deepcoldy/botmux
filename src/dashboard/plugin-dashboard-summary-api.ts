import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PluginDashboardPluginSummary } from '../core/plugins/dashboard-summary-contract.js';
import { isLegacyDashboardHostAdmin, type DashboardRequestIdentity } from './request-identity.js';
import { jsonRes } from './http.js';

export interface PluginDashboardSummaryApiDeps {
  load: () => Promise<PluginDashboardPluginSummary[]>;
}

/** Host-admin-only, read-only aggregate. Kept outside dashboard.ts so the real
 * route policy is directly testable without constructing the whole Dashboard. */
export async function handlePluginDashboardSummaryApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  identity: DashboardRequestIdentity | null,
  deps: PluginDashboardSummaryApiDeps,
): Promise<boolean> {
  if (url.pathname !== '/api/plugins/dashboard-summaries') return false;
  res.setHeader('Cache-Control', 'no-store');
  if (!isLegacyDashboardHostAdmin(identity)) {
    jsonRes(res, 403, { ok: false, error: 'plugin_host_admin_required' });
    return true;
  }
  if (req.method !== 'GET') {
    jsonRes(res, 405, { ok: false, error: 'method_not_allowed' });
    return true;
  }
  jsonRes(res, 200, { plugins: await deps.load() });
  return true;
}

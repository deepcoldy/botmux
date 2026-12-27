import { loopbackFetch } from '../loopback-fetch.js';
import { readPluginRegistry } from '../../services/plugin-registry-store.js';
import { readResponseBodyLimited } from './card-actions/gateway.js';
import {
  PLUGIN_DASHBOARD_SUMMARY_ENDPOINT,
  PLUGIN_DASHBOARD_SUMMARY_MAX_RESPONSE_BYTES,
  isPluginDashboardDisplayName,
  parsePluginDashboardSummary,
  type PluginDashboardPluginSummary,
} from './dashboard-summary-contract.js';
import { resolveRunningPluginServiceTarget, samePluginLoopbackTarget } from './webhooks/service-target.js';
import type { PluginLoopbackTargetResult } from './webhooks/service-target.js';
import type { InstalledPluginRecord } from './types.js';

export interface PluginDashboardSummaryLoaderDeps {
  records?: InstalledPluginRecord[];
  resolveTarget?: (pluginId: string) => PluginLoopbackTargetResult;
  forbiddenPorts?: () => ReadonlySet<number>;
  request?: typeof loopbackFetch;
  timeoutMs?: number;
}

/** Fetch each declared summary through the plugin's own verified process/port and
 * host-managed loopback token. No Dashboard cookie/token or native Core credential
 * is accepted or forwarded. A broken plugin downgrades only its own summary. */
export async function listPluginDashboardSummaries(
  deps: PluginDashboardSummaryLoaderDeps = {},
): Promise<PluginDashboardPluginSummary[]> {
  const records = deps.records ?? Object.values(readPluginRegistry().plugins);
  const resolveTarget = deps.resolveTarget ?? (pluginId => resolveRunningPluginServiceTarget(pluginId, {
    forbiddenPorts: deps.forbiddenPorts,
  }));
  const request = deps.request ?? loopbackFetch;
  const timeoutMs = deps.timeoutMs ?? 2_000;
  const pending: Promise<PluginDashboardPluginSummary>[] = [];

  for (const record of records) {
    for (const entry of record.contributions?.dashboard ?? []) {
      if (!entry.summary) continue;
      const base = {
        pluginId: record.id,
        entryId: entry.id,
        route: entry.route,
        ...(isPluginDashboardDisplayName(record.manifest.displayName) ? { displayName: record.manifest.displayName } : {}),
      };
      pending.push((async () => {
        try {
          const target = resolveTarget(record.id);
          if (!target.ok) return { ...base, status: 'unavailable' as const, items: [] };
          const response = await request(`http://127.0.0.1:${target.port}${PLUGIN_DASHBOARD_SUMMARY_ENDPOINT}`, {
            method: 'GET',
            signal: AbortSignal.timeout(timeoutMs),
            headers: {
              accept: 'application/json',
              authorization: `Bearer ${target.token}`,
              'x-botmux-plugin-id': record.id,
              'x-botmux-proxy-source': 'dashboard-summary',
            },
          });
          if (!response.ok || !response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
            await response.body?.cancel().catch(() => {});
            return { ...base, status: 'unavailable' as const, items: [] };
          }
          const text = await readResponseBodyLimited(response, PLUGIN_DASHBOARD_SUMMARY_MAX_RESPONSE_BYTES);
          const parsed = parsePluginDashboardSummary(JSON.parse(text));
          // A delayed response is not proof that the same process generation is
          // still serving. Re-verify after consuming the body, before trusting it.
          const current = resolveTarget(record.id);
          if (!current.ok || !samePluginLoopbackTarget(target, current)) {
            return { ...base, status: 'unavailable' as const, items: [] };
          }
          return { ...base, status: 'ok' as const, items: parsed.items };
        } catch {
          return { ...base, status: 'unavailable' as const, items: [] };
        }
      })());
    }
  }
  const summaries = await Promise.all(pending);
  return summaries.sort((a, b) => a.pluginId.localeCompare(b.pluginId) || a.entryId.localeCompare(b.entryId));
}

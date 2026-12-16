import { isValidPluginId } from '../../core/plugins/ids.js';
import {
  isPluginDashboardDisplayName,
  parsePluginDashboardSummary,
  type PluginDashboardPluginSummary,
} from '../../core/plugins/dashboard-summary-contract.js';

/** Validate the host aggregate again at the browser boundary. In particular, a
 * plugin cannot turn its summary into an arbitrary navigation target. */
export function parsePluginDashboardSummaryResponse(raw: unknown): PluginDashboardPluginSummary[] {
  const rows = (raw as { plugins?: unknown } | null | undefined)?.plugins;
  if (!Array.isArray(rows)) throw new Error('invalid_plugin_dashboard_summary_response');
  const seen = new Set<string>();
  const out: PluginDashboardPluginSummary[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const value = row as Record<string, unknown>;
    if (!isValidPluginId(value.pluginId)
      || typeof value.entryId !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.entryId)) continue;
    const key = `${value.pluginId}\0${value.entryId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const unavailable: PluginDashboardPluginSummary = {
      pluginId: value.pluginId,
      entryId: value.entryId,
      route: `#/plugins/${value.pluginId}`,
      status: 'unavailable',
      items: [],
    };
    try {
      if (value.status !== 'ok' && value.status !== 'unavailable') {
        throw new Error('invalid_plugin_dashboard_summary_status');
      }
      const parsed = parsePluginDashboardSummary({ schemaVersion: 1, items: value.items });
      out.push({
        ...unavailable,
        status: value.status,
        items: parsed.items,
        ...(isPluginDashboardDisplayName(value.displayName) ? { displayName: value.displayName } : {}),
      });
    } catch {
      // One malformed plugin summary must not hide healthy sibling plugins.
      out.push(unavailable);
    }
  }
  return out;
}

export class PluginDashboardSummaryHttpError extends Error {
  constructor(readonly status: number) {
    super(`plugin_dashboard_summary_http_${status}`);
    this.name = 'PluginDashboardSummaryHttpError';
  }
}

export function isPluginDashboardSummaryAuthError(error: unknown): boolean {
  return error instanceof PluginDashboardSummaryHttpError
    && (error.status === 401 || error.status === 403);
}

export interface PluginDashboardSummaryPoller {
  refresh(): Promise<void>;
  stop(): void;
}

/** Start exactly one unconditional polling loop. Empty results and transient
 * failures never disable future recovery; 401/403 clears private data at once. */
export function createPluginSummaryPoller(options: {
  load: () => Promise<PluginDashboardPluginSummary[]>;
  onRows: (rows: PluginDashboardPluginSummary[]) => void;
  onClear: () => void;
  intervalMs?: number;
  hidden?: () => boolean;
}): PluginDashboardSummaryPoller {
  let cancelled = false;
  let inFlight = false;
  const refresh = async (): Promise<void> => {
    if (cancelled || inFlight) return;
    inFlight = true;
    try {
      const rows = await options.load();
      if (!cancelled) options.onRows(rows);
    } catch (error) {
      if (!cancelled && isPluginDashboardSummaryAuthError(error)) options.onClear();
    } finally {
      inFlight = false;
    }
  };
  const timer = setInterval(() => {
    if (options.hidden?.() === true) return;
    void refresh();
  }, options.intervalMs ?? 5_000);
  void refresh();
  return {
    refresh,
    stop: () => {
      cancelled = true;
      clearInterval(timer);
    },
  };
}

export async function fetchPluginDashboardSummaries(
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<PluginDashboardPluginSummary[]> {
  const response = await fetchImpl('/api/plugins/dashboard-summaries', {
    method: 'GET',
    credentials: 'same-origin',
    redirect: 'error',
    headers: { accept: 'application/json' },
  });
  if (!response.ok) throw new PluginDashboardSummaryHttpError(response.status);
  return parsePluginDashboardSummaryResponse(await response.json());
}

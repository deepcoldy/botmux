/** Public, read-only Dashboard summary wire contract for an installed plugin.
 *
 * The host supplies pluginId/displayName/route from its own registry. A plugin
 * response supplies only bounded, validated items; it cannot inject a URL, HTML,
 * provider capability, Session, or host callback into the Dashboard.
 */

export const PLUGIN_DASHBOARD_SUMMARY_SCHEMA_VERSION = 1 as const;
export const PLUGIN_DASHBOARD_SUMMARY_ENDPOINT = '/botmux/dashboard-summary' as const;
export const PLUGIN_DASHBOARD_SUMMARY_MAX_ITEMS = 256;
export const PLUGIN_DASHBOARD_SUMMARY_MAX_RESPONSE_BYTES = 64 * 1024;

export const PLUGIN_DASHBOARD_SUMMARY_STATUSES = ['online', 'offline', 'degraded', 'unknown'] as const;
export type PluginDashboardSummaryStatus = typeof PLUGIN_DASHBOARD_SUMMARY_STATUSES[number];

export interface PluginDashboardSummaryItem {
  id: string;
  label: string;
  status: PluginDashboardSummaryStatus;
  detail?: string;
  count?: number;
}

export interface PluginDashboardSummary {
  schemaVersion: typeof PLUGIN_DASHBOARD_SUMMARY_SCHEMA_VERSION;
  items: PluginDashboardSummaryItem[];
}

export interface PluginDashboardPluginSummary {
  pluginId: string;
  entryId: string;
  route: string;
  displayName?: string;
  status: 'ok' | 'unavailable';
  items: PluginDashboardSummaryItem[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function boundedText(value: unknown, maxLength: number, allowEmpty = false): value is string {
  return typeof value === 'string'
    && Array.from(value).length <= maxLength
    && (allowEmpty || value.trim().length > 0)
    && !/[\u0000-\u001f\u007f]/.test(value);
}

export function isPluginDashboardDisplayName(value: unknown): value is string {
  return boundedText(value, 256);
}

function parseItem(raw: unknown): PluginDashboardSummaryItem {
  if (!isRecord(raw)) throw new Error('invalid_plugin_dashboard_summary_item');
  if (typeof raw.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(raw.id)) {
    throw new Error('invalid_plugin_dashboard_summary_item_id');
  }
  if (!boundedText(raw.label, 256)) throw new Error('invalid_plugin_dashboard_summary_item_label');
  if (!(PLUGIN_DASHBOARD_SUMMARY_STATUSES as readonly unknown[]).includes(raw.status)) {
    throw new Error('invalid_plugin_dashboard_summary_item_status');
  }
  if (raw.detail !== undefined && !boundedText(raw.detail, 1024, true)) {
    throw new Error('invalid_plugin_dashboard_summary_item_detail');
  }
  if (raw.count !== undefined && (
    typeof raw.count !== 'number' || !Number.isSafeInteger(raw.count) || raw.count < 0
  )) {
    throw new Error('invalid_plugin_dashboard_summary_item_count');
  }
  return {
    id: raw.id,
    label: raw.label,
    status: raw.status as PluginDashboardSummaryStatus,
    ...(raw.detail !== undefined ? { detail: raw.detail as string } : {}),
    ...(raw.count !== undefined ? { count: raw.count as number } : {}),
  };
}

/** Parse the bounded response of one plugin. Any malformed item invalidates the
 * whole response; the caller reports that plugin unavailable instead of showing
 * a partially trusted roster. */
export function parsePluginDashboardSummary(raw: unknown): PluginDashboardSummary {
  if (!isRecord(raw) || raw.schemaVersion !== PLUGIN_DASHBOARD_SUMMARY_SCHEMA_VERSION || !Array.isArray(raw.items)) {
    throw new Error('invalid_plugin_dashboard_summary');
  }
  if (raw.items.length > PLUGIN_DASHBOARD_SUMMARY_MAX_ITEMS) {
    throw new Error('plugin_dashboard_summary_too_many_items');
  }
  const items = raw.items.map(parseItem);
  const ids = new Set<string>();
  for (const item of items) {
    if (ids.has(item.id)) throw new Error('duplicate_plugin_dashboard_summary_item');
    ids.add(item.id);
  }
  return { schemaVersion: PLUGIN_DASHBOARD_SUMMARY_SCHEMA_VERSION, items };
}

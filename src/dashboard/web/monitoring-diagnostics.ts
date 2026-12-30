import type { LarkConnectionHealth } from '../../im/lark/transport/connection-health.js';
import {
  isActiveLarkMonthlyQuotaExhausted,
  sanitizeLarkQuotaOp,
  type LarkMonthlyQuotaHealth,
} from '../../im/lark/monthly-quota-health.js';
import { sessionRuntimeBucket } from '../../core/resource-monitor/runtime.js';
import type { DashboardLocale } from './i18n.js';

export type ResourceCurrent = {
  supported?: boolean;
  cpuReady?: boolean;
  reason?: string;
  sampledAt?: number;
  intervalMs?: number;
  host?: { cpuPct?: number; memUsedPct?: number; load1?: number };
  botmux?: { cpuPct?: number; rssBytes?: number };
  botmuxBreakdown?: {
    daemon: { cpuPct?: number; rssBytes?: number };
    worker: { cpuPct?: number; rssBytes?: number };
    cli: { cpuPct?: number; rssBytes?: number };
  };
  bots?: ResourceBot[];
  larkConnections?: LarkConnectionRow[];
  sessions?: ResourceSession[];
  runtime?: RuntimeSummary;
  rankings?: { tracked?: string[] };
};

export type LarkConnectionRow = {
  larkAppId: string;
  botName: string;
  larkConnection?: LarkConnectionHealth | null;
  larkMonthlyQuota?: LarkMonthlyQuotaHealth;
};

export type ResourceHistory = {
  supported?: boolean;
  host?: ResourceSeries;
  botmux?: ResourceSeries;
  bots?: Array<{ larkAppId: string; botName: string; series: ResourceSeries }>;
  sessions?: Array<{ sessionId: string; larkAppId: string; botName: string; title?: string; series: ResourceSeries }>;
};

export type ResourceSeries = {
  timestamps?: number[];
  cpuPct?: number[];
  rssBytes?: number[];
  memUsedPct?: number[];
  rssGrowth5mBytes?: number[];
};

export type ResourceBot = {
  larkAppId: string;
  botName: string;
  daemonStatus?: string;
  daemon?: { cpuPct?: number; rssBytes?: number };
  sessions?: { count?: number; cpuPct?: number; rssBytes?: number };
  runtime?: {
    daemonStatus?: string;
    sessions?: {
      total?: number;
      working?: number;
      starting?: number;
      waiting?: number;
    };
  };
  total?: { cpuPct?: number; rssBytes?: number };
};

export type RuntimeSummary = {
  sampleHealth?: { status?: string; sampledAt?: number; ageMs?: number; intervalMs?: number };
  daemons?: { total?: number; online?: number; offline?: number };
  sessions?: {
    total?: number;
    working?: number;
    starting?: number;
    idle?: number;
    waiting?: number;
    unknown?: number;
    unattributed?: number;
    longestRunning?: RuntimeSessionRef;
    longestWaiting?: RuntimeSessionRef;
  };
};

export type RuntimeSessionRef = {
  sessionId: string;
  larkAppId: string;
  botName: string;
  title?: string;
  status?: string;
  durationMs?: number;
};

export type ResourceSession = {
  sessionId: string;
  larkAppId: string;
  botName: string;
  title?: string;
  status?: string;
  tracked?: boolean;
  rankReasons?: string[];
  confidence?: string;
  agentAttention?: { kind: string; reason: string; at: number };
  current?: {
    cpuPct?: number;
    cpu1mPct?: number;
    cpu5mPct?: number;
    rssBytes?: number;
    rssGrowth5mBytes?: number;
  };
  pids?: { sampledPids?: number; workerPid?: number; cliPids?: number[] };
};

export type SortKey = 'cpu' | 'rss' | 'growth' | 'bot' | 'status';

export type MonitoringRefreshIntervalMs = 5_000 | 15_000 | 30_000 | 0;

export const MONITORING_REFRESH_INTERVALS: readonly MonitoringRefreshIntervalMs[] = [
  5_000,
  15_000,
  30_000,
  0,
] as const;

export const DEFAULT_MONITORING_REFRESH_INTERVAL_MS: MonitoringRefreshIntervalMs = 15_000;

export const MONITORING_REFRESH_STORAGE_KEY = 'botmux.dashboard.monitoring.refreshIntervalMs';

export const HIGH_CPU_THRESHOLD_PCT = 50;
export const HIGH_RSS_THRESHOLD_BYTES = 512 * 1024 * 1024;
export const HIGH_RSS_GROWTH_5M_THRESHOLD_BYTES = 64 * 1024 * 1024;

export interface MonitoringFilterOptions {
  query?: string;
  issuesOnly?: boolean;
}

export interface DiagnosticSummaryOptions {
  locale?: DashboardLocale;
  generatedAt?: number;
  topSessionLimit?: number;
}

const VALID_INTERVAL_SET = new Set<number>(MONITORING_REFRESH_INTERVALS);

export function parseMonitoringRefreshInterval(raw: unknown): MonitoringRefreshIntervalMs {
  if (typeof raw === 'number') {
    return VALID_INTERVAL_SET.has(raw) ? (raw as MonitoringRefreshIntervalMs) : DEFAULT_MONITORING_REFRESH_INTERVAL_MS;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || !/^\d+$/.test(trimmed)) return DEFAULT_MONITORING_REFRESH_INTERVAL_MS;
    const parsed = Number(trimmed);
    return VALID_INTERVAL_SET.has(parsed) ? (parsed as MonitoringRefreshIntervalMs) : DEFAULT_MONITORING_REFRESH_INTERVAL_MS;
  }
  return DEFAULT_MONITORING_REFRESH_INTERVAL_MS;
}

export function readMonitoringRefreshInterval(
  storage?: Pick<Storage, 'getItem'> | null,
): MonitoringRefreshIntervalMs {
  try {
    const target = storage !== undefined
      ? storage
      : (typeof window !== 'undefined' ? window.localStorage : null);
    if (!target || typeof target.getItem !== 'function') {
      return DEFAULT_MONITORING_REFRESH_INTERVAL_MS;
    }
    return parseMonitoringRefreshInterval(target.getItem(MONITORING_REFRESH_STORAGE_KEY));
  } catch {
    return DEFAULT_MONITORING_REFRESH_INTERVAL_MS;
  }
}

export function writeMonitoringRefreshInterval(
  intervalMs: MonitoringRefreshIntervalMs,
  storage?: Pick<Storage, 'setItem'> | null,
): boolean {
  const valid = parseMonitoringRefreshInterval(intervalMs);
  try {
    const target = storage !== undefined
      ? storage
      : (typeof window !== 'undefined' ? window.localStorage : null);
    if (!target || typeof target.setItem !== 'function') return false;
    target.setItem(MONITORING_REFRESH_STORAGE_KEY, String(valid));
    return true;
  } catch {
    return false;
  }
}

export function isLarkConnectionUnhealthy(row: LarkConnectionRow): boolean {
  // Explicit null = API-only bot that never opens a Lark WS (not an anomaly).
  // undefined = field absent/invalid from an older daemon: unknown health,
  // which must still be surfaced as attention rather than treated as healthy.
  if (row.larkConnection === null) return false;
  if (row.larkConnection === undefined) return true;
  if (row.larkConnection.state !== 'connected') return true;
  return isActiveLarkMonthlyQuotaExhausted(row.larkConnection, row.larkMonthlyQuota);
}

export function isBotAttentionNeeded(
  bot: ResourceBot,
  larkConnections?: readonly LarkConnectionRow[],
): boolean {
  const daemonStatus = bot.runtime?.daemonStatus ?? bot.daemonStatus ?? 'unknown';
  if (daemonStatus !== 'online') return true;
  if ((bot.runtime?.sessions?.waiting ?? 0) > 0) return true;
  if (Number(bot.total?.cpuPct ?? 0) >= HIGH_CPU_THRESHOLD_PCT) return true;
  if (Number(bot.total?.rssBytes ?? 0) >= HIGH_RSS_THRESHOLD_BYTES) return true;
  if (larkConnections?.some(row => row.larkAppId === bot.larkAppId && isLarkConnectionUnhealthy(row))) {
    return true;
  }
  return false;
}

// Reuse the daemon's runtime bucket classification so the dashboard filter
// matches the status counts shown in the summary (working/starting/waiting).
// `tracked`/`rankReasons` are Top-N resource selection bookkeeping, not
// anomaly or activity signals, so they intentionally do not count here.
export function isSessionAttentionNeeded(session: ResourceSession): boolean {
  const bucket = sessionRuntimeBucket(session);
  if (bucket === 'working' || bucket === 'starting' || bucket === 'waiting' || bucket === 'unknown') {
    return true;
  }
  if (Number(session.current?.cpu1mPct ?? session.current?.cpuPct ?? 0) >= HIGH_CPU_THRESHOLD_PCT) return true;
  if (Number(session.current?.rssBytes ?? 0) >= HIGH_RSS_THRESHOLD_BYTES) return true;
  if (Number(session.current?.rssGrowth5mBytes ?? 0) >= HIGH_RSS_GROWTH_5M_THRESHOLD_BYTES) return true;
  return false;
}

function normalizeQuery(query?: string): string {
  return (query ?? '').trim().toLowerCase();
}

export function filterMonitoringBots(
  bots: readonly ResourceBot[],
  opts: MonitoringFilterOptions & { larkConnections?: readonly LarkConnectionRow[] } = {},
): ResourceBot[] {
  const needle = normalizeQuery(opts.query);
  const issuesOnly = opts.issuesOnly === true;
  return bots.filter(bot => {
    if (issuesOnly && !isBotAttentionNeeded(bot, opts.larkConnections)) return false;
    if (!needle) return true;
    const daemonStatus = bot.runtime?.daemonStatus ?? bot.daemonStatus ?? '';
    return [bot.botName, bot.larkAppId, daemonStatus]
      .some(field => (field ?? '').toLowerCase().includes(needle));
  });
}

export function filterMonitoringSessions(
  sessions: readonly ResourceSession[],
  opts: MonitoringFilterOptions = {},
): ResourceSession[] {
  const needle = normalizeQuery(opts.query);
  const issuesOnly = opts.issuesOnly === true;
  return sessions.filter(session => {
    if (issuesOnly && !isSessionAttentionNeeded(session)) return false;
    if (!needle) return true;
    return [
      session.title,
      session.botName,
      session.larkAppId,
      session.sessionId,
      session.status,
      ...(session.rankReasons ?? []),
    ].some(field => (field ?? '').toLowerCase().includes(needle));
  });
}

export function filterLarkConnections(
  rows: readonly LarkConnectionRow[],
  opts: MonitoringFilterOptions = {},
): LarkConnectionRow[] {
  const needle = normalizeQuery(opts.query);
  const issuesOnly = opts.issuesOnly === true;
  return rows.filter(row => {
    if (issuesOnly && !isLarkConnectionUnhealthy(row)) return false;
    if (!needle) return true;
    const state = row.larkConnection?.state ?? (row.larkConnection === null ? 'disabled' : 'unknown');
    const quotaTerms = isActiveLarkMonthlyQuotaExhausted(row.larkConnection, row.larkMonthlyQuota)
      ? [String(row.larkMonthlyQuota.code), 'monthly-quota-exceeded', 'monthly quota', '月度额度']
      : [];
    return [row.botName, row.larkAppId, state, ...quotaTerms]
      .some(field => (field ?? '').toLowerCase().includes(needle));
  });
}

const REDACTED = '[REDACTED]';

// Any identifier containing a sensitive stem is matched whole, so camelCase
// and underscore glue both work (secretKey, secret_key, secretAccessKey,
// DB_PASSWORD, access_key, ...).
const SECRET_STEMS =
  'access[_-]?token|refresh[_-]?token|auth[_-]?token|api[_-]?key|access[_-]?key|app[_-]?secret|client[_-]?secret|private[_-]?key|credential|secret|password|passwd|cookie|set-cookie|authorization|token';
const SECRET_IDENTIFIER = `[A-Za-z0-9_.-]*(?:${SECRET_STEMS})[A-Za-z0-9_.-]*`;

// Quoted values tolerate backslash escapes ("a\"b", 'a\'b'); unquoted runs stop
// at common delimiters. Source is embedded into the composed key regex below.
const SECRET_VALUE = /(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;'"`]+)/.source;

export function sanitizeDiagnosticText(raw: string | undefined, maxLength = 80): string {
  if (!raw) return '-';
  let text = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!text) return '-';

  text = text
    // Bearer / Basic auth headers
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, `Bearer ${REDACTED}`)
    // PEM private-key blocks (newlines were collapsed to spaces above)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gi, `-----BEGIN PRIVATE KEY-----${REDACTED}-----END PRIVATE KEY-----`)
    // URLs carrying userinfo credentials (postgres://user:pass@host, ...)
    .replace(/\b([a-z][a-z0-9+.-]{1,32}:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1***:***@')
    // Bracket member access: obj["token"] = "..." / obj['token'] = '...'
    .replace(
      new RegExp(
        `\\[\\s*(["'])(${SECRET_IDENTIFIER})\\1\\s*\\]\\s*([:=])\\s*${SECRET_VALUE}`,
        'gi',
      ),
      (_match, quote: string, key: string, sep: string) =>
        `[${quote}${key}${quote}]${sep}${sep === ':' ? ' ' : ''}${REDACTED}`,
    )
    // Key-value secrets. No leading \b: keys may be glued to another word with
    // underscores (DB_PASSWORD=..., MY_SECRET=...) or quoted JSON keys
    // ({"token": "..."}). An optional quote may sit before/after the key.
    .replace(
      new RegExp(`(["']?)(${SECRET_IDENTIFIER})(["']?)\\s*([:=])\\s*${SECRET_VALUE}`, 'gi'),
      (_match, openQuote: string, key: string, closeQuote: string, sep: string) =>
        `${openQuote}${key}${closeQuote}${sep}${sep === ':' ? ' ' : ''}${REDACTED}`,
    )
    // CLI flags with a whitespace value (--token abc123, --api-key ...)
    .replace(
      new RegExp(`(^|[\\s"'])(--?${SECRET_IDENTIFIER})\\s+${SECRET_VALUE}`, 'gi'),
      (_match, lead: string, flag: string) => `${lead}${flag} ${REDACTED}`,
    )
    // Common token prefixes (OpenAI/Anthropic/GitHub classic+fine-grained/Slack/Feishu)
    .replace(/\b(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_|xox[baprs]-|t-[A-Za-z0-9])[A-Za-z0-9._-]{8,}\b/g, REDACTED)
    // Mask local user home paths (/Users/<user>/, /home/<user>/, C:\Users\<user>\, /root)
    .replace(/(\/(?:Users|home)\/)([^/\s]+)/g, '$1***')
    .replace(/\/root(?=\/|\s|$)/g, '/home/***')
    .replace(/([A-Za-z]:\\Users\\)([^\\\s]+)/g, '$1***');

  if (text.length > maxLength) {
    text = `${text.slice(0, Math.max(1, maxLength - 1))}…`;
  }
  return text;
}

export function maskIdentifier(raw: string | undefined): string {
  if (!raw) return '-';
  const cleaned = sanitizeDiagnosticText(raw, 120);
  if (cleaned === REDACTED || cleaned === '-') return cleaned;
  if (cleaned.length <= 10) return cleaned;
  return `${cleaned.slice(0, 6)}…${cleaned.slice(-4)}`;
}

function fmtBytes(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '-';
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GiB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(0)} MiB`;
  return `${Math.max(1, Math.round(n / 1024))} KiB`;
}

function fmtPct(value: unknown): string {
  const n = Number(value);
  return Number.isFinite(n) ? `${n.toFixed(1)}%` : '-';
}

function fmtCount(value: unknown): string {
  const n = Number(value);
  return Number.isFinite(n) ? String(n) : '-';
}

function fmtDuration(value: unknown): string {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0) return '-';
  if (ms === 0) return '0s';
  if (ms < 60_000) return `${Math.max(1, Math.floor(ms / 1000))}s`;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

function fmtIso(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '-';
  try {
    return new Date(n).toISOString();
  } catch {
    return '-';
  }
}

function maxFinite(values: number[] | undefined): number | undefined {
  const finite = (values ?? []).filter(Number.isFinite);
  if (!finite.length) return undefined;
  return Math.max(...finite);
}

function formatSessionRef(ref: RuntimeSessionRef | undefined): string {
  if (!ref) return '-';
  const bot = sanitizeDiagnosticText(ref.botName, 32);
  const title = ref.title ? sanitizeDiagnosticText(ref.title, 48) : maskIdentifier(ref.sessionId);
  return `${bot} · ${title} (${maskIdentifier(ref.sessionId)}, ${fmtDuration(ref.durationMs)})`;
}

export function buildMonitoringDiagnosticSummary(
  current: ResourceCurrent | null | undefined,
  history: ResourceHistory | null | undefined,
  opts: DiagnosticSummaryOptions = {},
): string {
  const locale: DashboardLocale = opts.locale === 'en' ? 'en' : 'zh';
  const isZh = locale === 'zh';
  const generatedAt = Number.isFinite(opts.generatedAt) ? Number(opts.generatedAt) : Date.now();
  const topSessionLimit = Math.max(1, Math.min(20, opts.topSessionLimit ?? 5));

  const lines: string[] = [];
  lines.push(isZh ? '## Botmux 监控诊断摘要' : '## Botmux Monitoring Diagnostics');
  lines.push(`- ${isZh ? '导出时间' : 'Generated'}: ${fmtIso(generatedAt)}`);

  if (!current) {
    lines.push(`- ${isZh ? '状态' : 'Status'}: ${isZh ? '暂无监控快照数据' : 'No monitoring snapshot available'}`);
    return lines.join('\n');
  }

  const supported = current.supported !== false;
  const cpuReady = current.cpuReady !== false;
  const sampleHealth = current.runtime?.sampleHealth;
  const sampledAt = current.sampledAt ?? sampleHealth?.sampledAt;
  const intervalMs = sampleHealth?.intervalMs ?? current.intervalMs;
  // Recompute age at export time: a paused page keeps the last snapshot, so
  // the server-provided ageMs/status would otherwise stay frozen as "fresh".
  const staleMs = Math.max(Number(intervalMs) > 0 ? Number(intervalMs) * 3 : 0, 30_000);
  const hasSampleTime = Number.isFinite(Number(sampledAt)) && Number(sampledAt) > 0;
  // Keep the raw (possibly negative under clock skew) age for display; only the
  // threshold comparison clamps at zero.
  const rawAgeMs = hasSampleTime ? generatedAt - Number(sampledAt) : undefined;
  const displayAgeMs = rawAgeMs ?? (Number.isFinite(Number(sampleHealth?.ageMs)) ? Number(sampleHealth!.ageMs) : undefined);
  // Threshold must also apply to the server-provided ageMs fallback when
  // sampledAt is absent; clamp negative clock-skew ages to zero for compare.
  const ageForThreshold = displayAgeMs == null ? undefined : Math.max(0, displayAgeMs);
  const serverStatus = sampleHealth?.status;
  let sampleStatus: string;
  if (!supported || serverStatus === 'unsupported') {
    sampleStatus = 'unsupported';
  } else if (serverStatus === 'stale') {
    // A stale verdict from the daemon is never downgraded by a client clock
    // skew (negative computed age). Export-time age can only upgrade fresh.
    sampleStatus = 'stale';
  } else if (ageForThreshold != null) {
    sampleStatus = ageForThreshold > staleMs ? 'stale' : (serverStatus ?? 'fresh');
  } else {
    sampleStatus = serverStatus ?? 'unknown';
  }

  lines.push(
    `- ${isZh ? '采样状态' : 'Sample'}: ${sampleStatus} (${isZh ? '数据年龄' : 'age'} ${fmtDuration(displayAgeMs)}, ${isZh ? '采样于' : 'sampled'} ${fmtIso(sampledAt)})`,
  );

  // 1. Host & Botmux resources
  lines.push('');
  lines.push(isZh ? '### 主机与 Botmux 资源' : '### Host & Botmux Resources');
  if (!supported) {
    const reason = current.reason ? sanitizeDiagnosticText(current.reason, 48) : 'unsupported';
    lines.push(
      isZh
        ? `- 资源采样不可用（原因：${reason}），以下仅包含运行健康与连接状态。`
        : `- Resource sampling unavailable (reason: ${reason}); runtime health and connection state only.`,
    );
  } else {
    const hostCpu = cpuReady ? fmtPct(current.host?.cpuPct) : (isZh ? '待基线(-)' : 'pending(-)');
    const hostLoad = Number.isFinite(Number(current.host?.load1)) ? Number(current.host?.load1).toFixed(2) : '-';
    lines.push(
      `- ${isZh ? '主机' : 'Host'}: CPU ${hostCpu} · ${isZh ? '内存' : 'Mem'} ${fmtPct(current.host?.memUsedPct)} · load1 ${hostLoad}`,
    );
    const botmuxCpu = cpuReady ? fmtPct(current.botmux?.cpuPct) : (isZh ? '待基线(-)' : 'pending(-)');
    lines.push(
      `- Botmux: ${isZh ? '总内存' : 'Total RSS'} ${fmtBytes(current.botmux?.rssBytes)} · CPU ${botmuxCpu}`,
    );
    if (current.botmuxBreakdown) {
      const b = current.botmuxBreakdown;
      const selfRss = (b.daemon.rssBytes ?? 0) + (b.worker.rssBytes ?? 0);
      lines.push(
        `- ${isZh ? '进程拆分' : 'Process split'}: ${isZh ? '本体' : 'self'} ${fmtBytes(selfRss)} (daemon ${fmtBytes(b.daemon.rssBytes)} / worker ${fmtBytes(b.worker.rssBytes)}) · ${isZh ? '外部 CLI' : 'external CLI'} ${fmtBytes(b.cli.rssBytes)}`,
      );
    }
    const historyPoints = history?.host?.timestamps?.length ?? history?.botmux?.timestamps?.length ?? 0;
    if (history && history.supported !== false && historyPoints > 0) {
      const peakHostCpu = maxFinite(history.host?.cpuPct);
      const peakBotmuxRss = maxFinite(history.botmux?.rssBytes);
      lines.push(
        `- ${isZh ? '历史窗口峰值' : 'History peaks'} (${historyPoints} pts): Host CPU ${fmtPct(peakHostCpu)} · Botmux RSS ${fmtBytes(peakBotmuxRss)}`,
      );
    }
  }

  // 2. Daemons & Bots
  const bots = current.bots ?? [];
  const daemonTotal = current.runtime?.daemons?.total ?? (bots.length ? bots.length : undefined);
  const daemonOnline = current.runtime?.daemons?.online
    ?? (bots.length ? bots.filter(b => (b.runtime?.daemonStatus ?? b.daemonStatus) === 'online').length : undefined);
  const daemonOffline = current.runtime?.daemons?.offline
    ?? (Number.isFinite(Number(daemonTotal)) && Number.isFinite(Number(daemonOnline))
      ? Math.max(0, Number(daemonTotal) - Number(daemonOnline))
      : undefined);

  lines.push('');
  lines.push(isZh ? '### Bot 与 Daemon 状态' : '### Bots & Daemons');
  lines.push(
    `- Daemons: ${isZh ? '在线' : 'online'} ${fmtCount(daemonOnline)}/${fmtCount(daemonTotal)} · ${isZh ? '离线' : 'offline'} ${fmtCount(daemonOffline)}`,
  );
  const abnormalBots = bots.filter(b => (b.runtime?.daemonStatus ?? b.daemonStatus ?? 'unknown') !== 'online');
  if (abnormalBots.length > 0) {
    lines.push(isZh ? '- 离线/异常 Bot:' : '- Offline / degraded bots:');
    for (const bot of abnormalBots.slice(0, 10)) {
      const status = bot.runtime?.daemonStatus ?? bot.daemonStatus ?? 'unknown';
      lines.push(
        `  - ${sanitizeDiagnosticText(bot.botName, 36)} (${maskIdentifier(bot.larkAppId)}): daemon=${status}, RSS=${fmtBytes(bot.total?.rssBytes)}`,
      );
    }
  }

  // 3. Lark Connections
  const connections = current.larkConnections ?? [];
  if (connections.length > 0) {
    const unhealthy = connections.filter(isLarkConnectionUnhealthy);
    const connected = connections.filter(r => r.larkConnection?.state === 'connected').length;
    lines.push('');
    lines.push(isZh ? '### 飞书长连接' : '### Lark Connections');
    lines.push(
      `- ${isZh ? '总计' : 'Total'} ${connections.length} · connected ${connected} · ${isZh ? '异常' : 'alerts'} ${unhealthy.length}`,
    );
    for (const row of unhealthy.slice(0, 10)) {
      const displayName = sanitizeDiagnosticText(row.botName || row.larkAppId, 36);
      const appId = maskIdentifier(row.larkAppId);
      const ws = row.larkConnection;
      if (!ws) {
        // Old daemon omitted the health field (undefined), distinct from an
        // explicit null API-only connection which is filtered out above.
        lines.push(`  - ${displayName} (${appId}): state=unknown (health absent), attempts=-`);
        continue;
      }
      const inboundAge = ws.lastInboundAt != null ? fmtDuration(Math.max(0, generatedAt - ws.lastInboundAt)) : '-';
      if (isActiveLarkMonthlyQuotaExhausted(ws, row.larkMonthlyQuota)) {
        const quota = row.larkMonthlyQuota;
        const safeOp = sanitizeLarkQuotaOp(quota.op);
        const opSuffix = safeOp ? `, op=${safeOp}` : '';
        const note = isZh ? '非短期限流' : 'not short-term rate limit';
        lines.push(
          `  - ${displayName} (${appId}): state=${ws.state}, outbound=monthly_quota_exceeded (code=${quota.code}, since=${fmtIso(quota.since)}${opSuffix}, ${note}), lastInboundAge=${inboundAge}`,
        );
        continue;
      }
      lines.push(
        `  - ${displayName} (${appId}): state=${ws.state}, attempts=${ws.attempts}, lastInboundAge=${inboundAge}`,
      );
    }
  }

  // 4. Sessions & Top resource consumers
  const runtimeSessions = current.runtime?.sessions;
  lines.push('');
  lines.push(isZh ? '### 会话压力与 Top 占用' : '### Sessions & Top Consumers');
  lines.push(
    `- ${isZh ? '状态分布' : 'Distribution'}: total=${fmtCount(runtimeSessions?.total ?? current.sessions?.length)} (working=${fmtCount(runtimeSessions?.working)}, starting=${fmtCount(runtimeSessions?.starting)}, waiting=${fmtCount(runtimeSessions?.waiting)}, idle=${fmtCount(runtimeSessions?.idle)}, unknown=${fmtCount(runtimeSessions?.unknown)}, unattributed=${fmtCount(runtimeSessions?.unattributed)})`,
  );
  if (runtimeSessions?.longestRunning) {
    lines.push(`- ${isZh ? '最长运行' : 'Longest running'}: ${formatSessionRef(runtimeSessions.longestRunning)}`);
  }
  if (runtimeSessions?.longestWaiting) {
    lines.push(`- ${isZh ? '最长等待' : 'Longest waiting'}: ${formatSessionRef(runtimeSessions.longestWaiting)}`);
  }

  const sessions = [...(current.sessions ?? [])].sort((a, b) => {
    const aCpu = Number(a.current?.cpu1mPct ?? a.current?.cpuPct ?? 0);
    const bCpu = Number(b.current?.cpu1mPct ?? b.current?.cpuPct ?? 0);
    if (bCpu !== aCpu) return bCpu - aCpu;
    const aRss = Number(a.current?.rssBytes ?? 0);
    const bRss = Number(b.current?.rssBytes ?? 0);
    if (bRss !== aRss) return bRss - aRss;
    return a.sessionId.localeCompare(b.sessionId);
  });

  if (sessions.length > 0) {
    lines.push(isZh ? `- Top ${Math.min(topSessionLimit, sessions.length)} 会话:` : `- Top ${Math.min(topSessionLimit, sessions.length)} sessions:`);
    for (const session of sessions.slice(0, topSessionLimit)) {
      const cpuStr = cpuReady ? fmtPct(session.current?.cpu1mPct ?? session.current?.cpuPct) : '-';
      const rssStr = fmtBytes(session.current?.rssBytes);
      const growthStr = fmtBytes(session.current?.rssGrowth5mBytes);
      const title = session.title ? sanitizeDiagnosticText(session.title, 48) : maskIdentifier(session.sessionId);
      const reasons = (session.rankReasons ?? []).length ? `, reasons=[${(session.rankReasons ?? []).join(',')}]` : '';
      lines.push(
        `  - ${sanitizeDiagnosticText(session.botName, 28)} · ${title} (${maskIdentifier(session.sessionId)}): status=${session.status ?? 'unknown'}, CPU=${cpuStr}, RSS=${rssStr}, +5m=${growthStr}${reasons}`,
      );
    }
  } else {
    lines.push(isZh ? '- 当前无活跃资源会话记录。' : '- No active session resource entries.');
  }

  return lines.join('\n');
}

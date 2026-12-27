import type { LarkConnectionHealth } from '../../im/lark/transport/connection-health.js';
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
  return row.larkConnection != null && row.larkConnection.state !== 'connected';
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

const ATTENTION_SESSION_STATUSES = new Set(['working', 'waiting', 'starting', 'unknown']);

export function isSessionAttentionNeeded(session: ResourceSession): boolean {
  const status = (session.status ?? '').toLowerCase();
  if (status && ATTENTION_SESSION_STATUSES.has(status)) return true;
  if (session.tracked) return true;
  if ((session.rankReasons?.length ?? 0) > 0) return true;
  const cpu = Number(session.current?.cpu1mPct ?? session.current?.cpuPct ?? 0);
  if (cpu >= HIGH_CPU_THRESHOLD_PCT) return true;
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
    return [row.botName, row.larkAppId, state]
      .some(field => (field ?? '').toLowerCase().includes(needle));
  });
}

const REDACTED = '[REDACTED]';

const SECRET_KEYS =
  'access[_-]?token|refresh[_-]?token|auth[_-]?token|api[_-]?key|app[_-]?secret|client[_-]?secret|secret|password|passwd|cookie|set-cookie|authorization|token';

// A quoted value may contain spaces; an unquoted run stops at common delimiters.
const SECRET_VALUE = '(?:"[^"]*"|\'[^\']*\'|[^\\s,;\'"`]+)';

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
    // Key-value secrets. No leading \b: keys may be glued to another word with
    // underscores (DB_PASSWORD=..., MY_SECRET=...) or quoted JSON keys
    // ({"token": "..."}). An optional quote may sit before/after the key.
    .replace(
      new RegExp(`(["']?)(?:(${SECRET_KEYS}))(["']?)\\s*([:=])\\s*${SECRET_VALUE}`, 'gi'),
      (_match, openQuote: string, key: string, closeQuote: string, sep: string) =>
        `${openQuote}${key}${closeQuote}${sep}${sep === ':' ? ' ' : ''}${REDACTED}`,
    )
    // CLI flags with a whitespace value (--token abc123, --api-key ...)
    .replace(
      new RegExp(`(^|[\\s"'])(--?(?:${SECRET_KEYS}))\\s+${SECRET_VALUE}`, 'gi'),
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
  const sampleStatus = sampleHealth?.status ?? 'unknown';
  const sampledAt = current.sampledAt ?? sampleHealth?.sampledAt;

  lines.push(
    `- ${isZh ? '采样状态' : 'Sample'}: ${sampleStatus} (${isZh ? '数据年龄' : 'age'} ${fmtDuration(sampleHealth?.ageMs)}, ${isZh ? '采样于' : 'sampled'} ${fmtIso(sampledAt)})`,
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
      const ws = row.larkConnection!;
      const inboundAge = ws.lastInboundAt != null ? fmtDuration(Math.max(0, generatedAt - ws.lastInboundAt)) : '-';
      lines.push(
        `  - ${sanitizeDiagnosticText(row.botName || row.larkAppId, 36)} (${maskIdentifier(row.larkAppId)}): state=${ws.state}, attempts=${ws.attempts}, lastInboundAge=${inboundAge}`,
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

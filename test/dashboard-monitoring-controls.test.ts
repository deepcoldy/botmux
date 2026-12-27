import React from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  buildMonitoringDiagnosticSummary,
  DEFAULT_MONITORING_REFRESH_INTERVAL_MS,
  filterLarkConnections,
  filterMonitoringBots,
  filterMonitoringSessions,
  HIGH_CPU_THRESHOLD_PCT,
  HIGH_RSS_GROWTH_5M_THRESHOLD_BYTES,
  HIGH_RSS_THRESHOLD_BYTES,
  isBotAttentionNeeded,
  isLarkConnectionUnhealthy,
  isSessionAttentionNeeded,
  maskIdentifier,
  MONITORING_REFRESH_INTERVALS,
  MONITORING_REFRESH_STORAGE_KEY,
  parseMonitoringRefreshInterval,
  readMonitoringRefreshInterval,
  sanitizeDiagnosticText,
  writeMonitoringRefreshInterval,
  type LarkConnectionRow,
  type ResourceBot,
  type ResourceCurrent,
  type ResourceHistory,
  type ResourceSession,
} from '../src/dashboard/web/monitoring-diagnostics.js';
import { MonitoringPage } from '../src/dashboard/web/monitoring-page.js';
import { createDashboardTranslator, ensureDashboardLocales } from '../src/dashboard/web/i18n.js';
import { zh } from '../src/dashboard/web/i18n-zh.js';
import { en } from '../src/dashboard/web/i18n-en.js';
import { ui } from '../src/dashboard/web/ui.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const NEW_MONITORING_KEYS = [
  'monitoring.controls.refreshInterval',
  'monitoring.controls.interval5s',
  'monitoring.controls.interval15s',
  'monitoring.controls.interval30s',
  'monitoring.controls.intervalPaused',
  'monitoring.controls.refreshNow',
  'monitoring.controls.refreshing',
  'monitoring.controls.lastUpdated',
  'monitoring.controls.pausedHint',
  'monitoring.controls.backgroundPaused',
  'monitoring.controls.copyDiagnostics',
  'monitoring.controls.copySuccess',
  'monitoring.controls.copyUnavailable',
  'monitoring.controls.copyPrompt',
  'monitoring.filter.botSearch',
  'monitoring.filter.sessionSearch',
  'monitoring.filter.issuesOnly',
  'monitoring.filter.activeOrIssues',
  'monitoring.filter.emptyBots',
  'monitoring.filter.emptySessions',
  'monitoring.filter.emptyConnections',
  'monitoring.filter.reset',
  'monitoring.filter.count',
] as const;

function textContent(node: ReactTestInstance): string {
  return node.children
    .map(child => {
      if (typeof child === 'string' || typeof child === 'number') return String(child);
      return textContent(child as ReactTestInstance);
    })
    .join('');
}

function render(element: React.ReactElement): TestRenderer.ReactTestRenderer {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(element);
  });
  return renderer;
}

function extractPlaceholders(template: string): string[] {
  return [...template.matchAll(/\{([^}]+)\}/g)].map(match => match[1]).sort();
}

function makeRichSnapshot(): { current: ResourceCurrent; history: ResourceHistory } {
  const current: ResourceCurrent = {
    supported: true,
    cpuReady: true,
    sampledAt: 1_760_000_000_000,
    host: { cpuPct: 42.5, memUsedPct: 68.3, load1: 2.34 },
    botmux: { cpuPct: 18.2, rssBytes: 900 * 1024 * 1024 },
    botmuxBreakdown: {
      daemon: { cpuPct: 1.2, rssBytes: 120 * 1024 * 1024 },
      worker: { cpuPct: 3.4, rssBytes: 180 * 1024 * 1024 },
      cli: { cpuPct: 13.6, rssBytes: 600 * 1024 * 1024 },
    },
    bots: [
      {
        larkAppId: 'cli_a1b2c3d4e5f6',
        botName: 'OpsAlpha',
        daemonStatus: 'online',
        runtime: { daemonStatus: 'online', sessions: { total: 2, working: 1, starting: 0, waiting: 0 } },
        total: { cpuPct: 12.1, rssBytes: 220 * 1024 * 1024 },
      },
      {
        larkAppId: 'cli_998877665544',
        botName: 'AlertBeta',
        daemonStatus: 'offline',
        runtime: { daemonStatus: 'offline', sessions: { total: 1, working: 0, starting: 0, waiting: 1 } },
        total: { cpuPct: 0.4, rssBytes: 64 * 1024 * 1024 },
      },
    ],
    larkConnections: [
      {
        larkAppId: 'cli_a1b2c3d4e5f6',
        botName: 'OpsAlpha',
        larkConnection: {
          state: 'connected',
          since: 1_759_999_000_000,
          attempts: 1,
          lastInboundAt: 1_759_999_990_000,
        },
      },
      {
        larkAppId: 'cli_998877665544',
        botName: 'AlertBeta',
        larkConnection: {
          state: 'reconnecting',
          since: 1_759_999_500_000,
          attempts: 4,
          lastInboundAt: 1_759_999_700_000,
        },
      },
    ],
    sessions: [
      {
        sessionId: 'sess_abcdef1234567890',
        larkAppId: 'cli_a1b2c3d4e5f6',
        botName: 'OpsAlpha',
        title: 'Build pipeline check Bearer secret_xyz123456',
        status: 'working',
        tracked: true,
        rankReasons: ['cpu', 'rss'],
        confidence: 'marker',
        current: {
          cpuPct: 35.4,
          cpu1mPct: 35.4,
          rssBytes: 420 * 1024 * 1024,
          rssGrowth5mBytes: 32 * 1024 * 1024,
        },
      },
      {
        sessionId: 'sess_idle9876543210',
        larkAppId: 'cli_a1b2c3d4e5f6',
        botName: 'OpsAlpha',
        title: 'Idle chat /Users/someone/private/repo',
        status: 'idle',
        tracked: false,
        rankReasons: [],
        confidence: 'descendant',
        current: {
          cpuPct: 0.5,
          cpu1mPct: 0.5,
          rssBytes: 64 * 1024 * 1024,
          rssGrowth5mBytes: 0,
        },
      },
    ],
    runtime: {
      sampleHealth: { status: 'fresh', sampledAt: 1_760_000_000_000, ageMs: 4_000 },
      daemons: { total: 2, online: 1, offline: 1 },
      sessions: {
        total: 2,
        working: 1,
        starting: 0,
        waiting: 1,
        idle: 1,
        unknown: 0,
        unattributed: 0,
        longestRunning: {
          sessionId: 'sess_abcdef1234567890',
          larkAppId: 'cli_a1b2c3d4e5f6',
          botName: 'OpsAlpha',
          title: 'Long run task',
          durationMs: 125_000,
        },
        longestWaiting: {
          sessionId: 'sess_wait000011112222',
          larkAppId: 'cli_998877665544',
          botName: 'AlertBeta',
          title: 'Waiting approval token=supersecret999',
          durationMs: 45_000,
        },
      },
    },
    rankings: { tracked: ['sess_abcdef1234567890'] },
  };

  const history: ResourceHistory = {
    supported: true,
    host: {
      timestamps: [1_759_996_400_000, 1_759_998_200_000, 1_760_000_000_000],
      cpuPct: [20.5, 58.9, 42.5],
      memUsedPct: [60.0, 65.0, 68.3],
    },
    botmux: {
      timestamps: [1_759_996_400_000, 1_759_998_200_000, 1_760_000_000_000],
      cpuPct: [10.0, 24.0, 18.2],
      rssBytes: [600 * 1024 * 1024, 1024 * 1024 * 1024, 900 * 1024 * 1024],
    },
    bots: [],
    sessions: [],
  };

  return { current, history };
}

beforeAll(async () => {
  await ensureDashboardLocales(['zh', 'en']);
});

describe('monitoring refresh interval persistence', () => {
  it('parses valid intervals and falls back to default for invalid inputs', () => {
    for (const valid of MONITORING_REFRESH_INTERVALS) {
      expect(parseMonitoringRefreshInterval(valid)).toBe(valid);
      expect(parseMonitoringRefreshInterval(String(valid))).toBe(valid);
    }
    expect(parseMonitoringRefreshInterval(' 30000 ')).toBe(30_000);
    expect(parseMonitoringRefreshInterval('')).toBe(DEFAULT_MONITORING_REFRESH_INTERVAL_MS);
    expect(parseMonitoringRefreshInterval(null)).toBe(DEFAULT_MONITORING_REFRESH_INTERVAL_MS);
    expect(parseMonitoringRefreshInterval(undefined)).toBe(DEFAULT_MONITORING_REFRESH_INTERVAL_MS);
    expect(parseMonitoringRefreshInterval(-5000)).toBe(DEFAULT_MONITORING_REFRESH_INTERVAL_MS);
    expect(parseMonitoringRefreshInterval(10_000)).toBe(DEFAULT_MONITORING_REFRESH_INTERVAL_MS);
    expect(parseMonitoringRefreshInterval('5s')).toBe(DEFAULT_MONITORING_REFRESH_INTERVAL_MS);
    expect(parseMonitoringRefreshInterval(Number.NaN)).toBe(DEFAULT_MONITORING_REFRESH_INTERVAL_MS);
  });

  it('reads and writes localStorage safely and degrades cleanly on storage errors', () => {
    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };

    expect(readMonitoringRefreshInterval(fakeStorage)).toBe(DEFAULT_MONITORING_REFRESH_INTERVAL_MS);
    expect(writeMonitoringRefreshInterval(5_000, fakeStorage)).toBe(true);
    expect(store.get(MONITORING_REFRESH_STORAGE_KEY)).toBe('5000');
    expect(readMonitoringRefreshInterval(fakeStorage)).toBe(5_000);

    expect(writeMonitoringRefreshInterval(0, fakeStorage)).toBe(true);
    expect(readMonitoringRefreshInterval(fakeStorage)).toBe(0);

    // Corrupted stored value falls back to default
    store.set(MONITORING_REFRESH_STORAGE_KEY, 'corrupt');
    expect(readMonitoringRefreshInterval(fakeStorage)).toBe(DEFAULT_MONITORING_REFRESH_INTERVAL_MS);

    // Throwing storage never crashes
    const brokenStorage = {
      getItem: () => {
        throw new Error('storage blocked');
      },
      setItem: () => {
        throw new Error('quota exceeded');
      },
    };
    expect(readMonitoringRefreshInterval(brokenStorage)).toBe(DEFAULT_MONITORING_REFRESH_INTERVAL_MS);
    expect(writeMonitoringRefreshInterval(30_000, brokenStorage)).toBe(false);
    expect(readMonitoringRefreshInterval(null)).toBe(DEFAULT_MONITORING_REFRESH_INTERVAL_MS);
    expect(writeMonitoringRefreshInterval(30_000, null)).toBe(false);
  });
});

describe('monitoring diagnostic summary & redaction', () => {
  it('redacts tokens, credentials, local user home paths, and masks long IDs', () => {
    expect(sanitizeDiagnosticText('Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig')).not.toContain('eyJhbGci');
    expect(sanitizeDiagnosticText('cookie=sid_1234567890; api_key:sk-proj-abcdef1234567890')).not.toContain('sid_1234567890');
    expect(sanitizeDiagnosticText('key ghp_1234567890abcdef123456')).not.toContain('ghp_1234567890');
    expect(sanitizeDiagnosticText('open /Users/alice/work/secret.txt')).toBe('open /Users/***/work/secret.txt');
    expect(sanitizeDiagnosticText('open /home/bob/config')).toBe('open /home/***/config');
    expect(sanitizeDiagnosticText('C:\\Users\\charlie\\app')).toBe('C:\\Users\\***\\app');

    expect(maskIdentifier('short-id')).toBe('short-id');
    expect(maskIdentifier('cli_a1b2c3d4e5f6')).toBe('cli_a1…e5f6');
    expect(maskIdentifier('sess_abcdef1234567890')).toBe('sess_a…7890');
  });

  it('redacts JSON/underscore/CLI/URL credentials and non-home root paths', () => {
    // Quoted JSON keys (the closing quote sits before the separator).
    expect(sanitizeDiagnosticText('{"token": "abcdef123456"}')).not.toContain('abcdef123456');
    expect(sanitizeDiagnosticText('{"api_key":"genericvalue123"}')).not.toContain('genericvalue123');
    // Underscore-glued env keys must not rely on a word boundary before the keyword.
    expect(sanitizeDiagnosticText('DB_PASSWORD=hunter2secret')).not.toContain('hunter2secret');
    expect(sanitizeDiagnosticText('MY_SECRET=topsecret')).not.toContain('topsecret');
    // CLI flag followed by a whitespace value.
    expect(sanitizeDiagnosticText('--token abc123def456')).not.toContain('abc123def456');
    expect(sanitizeDiagnosticText('--api-key sk-proj-abcdef1234567890')).not.toContain('abcdef1234567890');
    // Quoted values containing spaces.
    expect(sanitizeDiagnosticText('token="abc def ghi"')).not.toContain('abc def');
    // URL userinfo credentials.
    expect(sanitizeDiagnosticText('postgres://dbuser:dbpass123@db.example:5432/app')).not.toContain('dbpass123');
    // Fine-grained GitHub PAT prefix.
    expect(sanitizeDiagnosticText('github_pat_abcdefghijklmnopqrstuvwxyz123456')).not.toContain('abcdefghijklmnop');
    // Root home path on Linux deployments.
    const maskedRoot = sanitizeDiagnosticText('open /root/.botmux/bots.json');
    expect(maskedRoot).not.toContain('/root/');
    expect(maskedRoot).toContain('/home/***/.botmux');
    // PEM private key blocks.
    const pem = sanitizeDiagnosticText('-----BEGIN RSA PRIVATE KEY-----\nMIIabcdef1234567890\n-----END RSA PRIVATE KEY-----');
    expect(pem).not.toContain('MIIabcdef1234567890');
    // camelCase / snake_case compound secret keys (whole identifier matched).
    for (const raw of [
      'secretKey=abcdefghijklmnop',
      'secret_key=abcdefghijklmnop',
      'secretAccessKey=abcdefghijklmnop',
      'access_key=AKIA1234567890',
      '{"secretAccessKey":"abcdefghijklmnop"}',
      'credential=abcdefghijklmnop',
      'privateKey=abcdefghijklmnop',
      'obj["token"] = "abcdefghijklmnop"',
      "obj['token'] = 'abcdefghijklmnop'",
      String.raw`{"token":"abc\"defsecret"}`,
    ]) {
      expect(sanitizeDiagnosticText(raw), raw).not.toContain('abcdefghijklmnop');
    }
    expect(sanitizeDiagnosticText('access_key=AKIA1234567890')).not.toContain('AKIA1234567890');
    // The escaped-quote suffix itself must not survive even without the common prefix.
    expect(sanitizeDiagnosticText(String.raw`{"token":"abc\"defsecret"}`)).not.toContain('defsecret');
  });

  it('redacts compound secret keys inside session titles in the full summary', () => {
    const { current, history } = makeRichSnapshot();
    const cases: Array<[string, string]> = [
      ['secretKey=abcdefghijklmnop', 'abcdefghijklmnop'],
      ['secretAccessKey=AKIASECRET1234567890', 'AKIASECRET1234567890'],
      ['credential=abcdefghijklmnop', 'abcdefghijklmnop'],
      ['privateKey=abcdefghijklmnop', 'abcdefghijklmnop'],
      [String.raw`{"token":"abc\"defsecret"}`, 'defsecret'],
      ['obj["token"] = "abcdefghijklmnop"', 'abcdefghijklmnop'],
      ["obj['token'] = 'abcdefghijklmnop'", 'abcdefghijklmnop'],
    ];
    current.sessions = cases.map(([title], i) => ({
      sessionId: `sess_secret_${i}`,
      larkAppId: 'cli_a1b2c3d4e5f6',
      botName: 'OpsAlpha',
      title,
      status: 'working',
      current: { cpu1mPct: 1, rssBytes: 1024, rssGrowth5mBytes: 0 },
    }));
    // Short fixtures stay under the 48-char title truncation after redaction,
    // so a leaked value cannot be hidden by truncation.
    const summary = buildMonitoringDiagnosticSummary(current, history, {
      locale: 'en',
      generatedAt: 1_760_000_005_000,
      topSessionLimit: 20,
    });
    for (const [, secret] of cases) {
      expect(summary, `leaked ${secret}`).not.toContain(secret);
    }
    expect(summary).toContain('secretKey=[REDACTED]');
    expect(summary).toContain('credential=[REDACTED]');
    expect(summary).toContain('["token"]=[REDACTED]');
  });

  it('never downgrades a daemon stale verdict when the client clock is behind', () => {    const { current, history } = makeRichSnapshot();
    current.sampledAt = 1_760_000_000_000;
    current.runtime = {
      ...current.runtime,
      sampleHealth: { status: 'stale', sampledAt: 1_760_000_000_000, ageMs: 60_000, intervalMs: 10_000 },
    };
    const summary = buildMonitoringDiagnosticSummary(current, history, {
      locale: 'en',
      generatedAt: 1_759_999_000_000,
    });
    expect(summary).toContain('Sample: stale');
    expect(summary).not.toContain('Sample: fresh');
  });

  it('recomputes sample age at export time so a paused snapshot is reported stale', () => {
    const { current, history } = makeRichSnapshot();
    current.sampledAt = 1_000_000;
    current.runtime = {
      ...current.runtime,
      sampleHealth: { status: 'fresh', sampledAt: 1_000_000, ageMs: 4_000, intervalMs: 5_000 },
    };
    const summary = buildMonitoringDiagnosticSummary(current, history, {
      locale: 'en',
      generatedAt: 3_601_000,
    });
    expect(summary).toContain('Sample: stale');
    expect(summary).toContain('age 43m');
    expect(summary).not.toContain('fresh (age 4s)');
  });

  it('applies the stale threshold to server ageMs when sampledAt is absent', () => {
    const { current, history } = makeRichSnapshot();
    delete current.sampledAt;
    current.runtime = {
      ...current.runtime,
      sampleHealth: { status: 'fresh', ageMs: 60_000, intervalMs: 10_000 },
    };
    const summary = buildMonitoringDiagnosticSummary(current, history, {
      locale: 'en',
      generatedAt: 1_760_000_000_000,
    });
    expect(summary).toContain('Sample: stale');
    expect(summary).toContain('age 1m');
    expect(summary).not.toContain('Sample: fresh');
  });

  it('builds a redacted structured Markdown diagnostic report in Chinese and English', () => {
    const { current, history } = makeRichSnapshot();

    const zhSummary = buildMonitoringDiagnosticSummary(current, history, {
      locale: 'zh',
      generatedAt: 1_760_000_005_000,
    });
    expect(zhSummary).toContain('## Botmux 监控诊断摘要');
    expect(zhSummary).toContain('主机: CPU 42.5% · 内存 68.3% · load1 2.34');
    expect(zhSummary).toContain('本体 300 MiB (daemon 120 MiB / worker 180 MiB) · 外部 CLI 600 MiB');
    expect(zhSummary).toContain('历史窗口峰值 (3 pts): Host CPU 58.9% · Botmux RSS 1.0 GiB');
    expect(zhSummary).toContain('Daemons: 在线 1/2 · 离线 1');
    expect(zhSummary).toContain('AlertBeta (cli_99…5544): daemon=offline');
    expect(zhSummary).toContain('### 飞书长连接');
    expect(zhSummary).toContain('state=reconnecting, attempts=4');
    expect(zhSummary).toContain('最长运行: OpsAlpha · Long run task');
    expect(zhSummary).toContain('最长等待: AlertBeta');
    // Verify secrets & paths are redacted
    expect(zhSummary).not.toContain('secret_xyz123456');
    expect(zhSummary).not.toContain('supersecret999');
    expect(zhSummary).not.toContain('/Users/someone/');
    expect(zhSummary).toContain('/Users/***/private/repo');
    expect(zhSummary).not.toContain('sess_abcdef1234567890');
    expect(zhSummary).toContain('sess_a…7890');

    const enSummary = buildMonitoringDiagnosticSummary(current, history, {
      locale: 'en',
      generatedAt: 1_760_000_005_000,
    });
    expect(enSummary).toContain('## Botmux Monitoring Diagnostics');
    expect(enSummary).toContain('### Host & Botmux Resources');
    expect(enSummary).toContain('### Bots & Daemons');
    expect(enSummary).toContain('### Lark Connections');
    expect(enSummary).toContain('### Sessions & Top Consumers');
    expect(enSummary).toContain('Process split: self 300 MiB');
    expect(enSummary).toContain('Longest running:');
    expect(enSummary).toContain('Longest waiting:');
  });

  it('handles empty snapshot, unsupported sampling, and pending CPU baseline gracefully', () => {
    const emptyZh = buildMonitoringDiagnosticSummary(null, null, {
      locale: 'zh',
      generatedAt: 1_760_000_000_000,
    });
    expect(emptyZh).toContain('暂无监控快照数据');

    const emptyEn = buildMonitoringDiagnosticSummary(undefined, undefined, {
      locale: 'en',
      generatedAt: 1_760_000_000_000,
    });
    expect(emptyEn).toContain('No monitoring snapshot available');

    const unsupported = buildMonitoringDiagnosticSummary(
      {
        supported: false,
        reason: 'procfs_unavailable',
        runtime: {
          sampleHealth: { status: 'unsupported' },
          daemons: { total: 1, online: 1, offline: 0 },
          sessions: { total: 0, working: 0, starting: 0, waiting: 0, idle: 0, unknown: 0, unattributed: 0 },
        },
        bots: [],
        sessions: [],
      },
      { supported: false },
      { locale: 'en', generatedAt: 1_760_000_000_000 },
    );
    expect(unsupported).toContain('Resource sampling unavailable (reason: procfs_unavailable)');
    expect(unsupported).toContain('No active session resource entries.');

    const pendingCpu = buildMonitoringDiagnosticSummary(
      {
        supported: true,
        cpuReady: false,
        host: { cpuPct: 0, memUsedPct: 45, load1: 0.4 },
        botmux: { cpuPct: 0, rssBytes: 128 * 1024 * 1024 },
        bots: [],
        sessions: [],
      },
      null,
      { locale: 'en', generatedAt: 1_760_000_000_000 },
    );
    expect(pendingCpu).toContain('CPU pending(-)');
  });
});

describe('monitoring bot, session, and connection filters', () => {
  const larkConnections: LarkConnectionRow[] = [
    {
      larkAppId: 'app-healthy',
      botName: 'HealthyBot',
      larkConnection: { state: 'connected', since: 1000, attempts: 1, lastInboundAt: 2000 },
    },
    {
      larkAppId: 'app-ws-bad',
      botName: 'WsBadBot',
      larkConnection: { state: 'failed', since: 1000, attempts: 5, lastInboundAt: null },
    },
    {
      larkAppId: 'app-api-only',
      botName: 'ApiOnlyBot',
      larkConnection: null,
    },
  ];

  const bots: ResourceBot[] = [
    {
      larkAppId: 'app-healthy',
      botName: 'HealthyBot',
      daemonStatus: 'online',
      runtime: { daemonStatus: 'online', sessions: { total: 1, working: 0, starting: 0, waiting: 0 } },
      total: { cpuPct: 5, rssBytes: 100 * 1024 * 1024 },
    },
    {
      larkAppId: 'app-offline',
      botName: 'OfflineBot',
      daemonStatus: 'offline',
      total: { cpuPct: 0, rssBytes: 0 },
    },
    {
      larkAppId: 'app-ws-bad',
      botName: 'WsBadBot',
      daemonStatus: 'online',
      total: { cpuPct: 1, rssBytes: 80 * 1024 * 1024 },
    },
    {
      larkAppId: 'app-hot',
      botName: 'HotBot',
      daemonStatus: 'online',
      total: { cpuPct: HIGH_CPU_THRESHOLD_PCT, rssBytes: 100 * 1024 * 1024 },
    },
    {
      larkAppId: 'app-api-only',
      botName: 'ApiOnlyBot',
      daemonStatus: 'online',
      total: { cpuPct: 2, rssBytes: 90 * 1024 * 1024 },
    },
  ];

  const sessions: ResourceSession[] = [
    {
      sessionId: 'sess-idle-low',
      larkAppId: 'app-healthy',
      botName: 'HealthyBot',
      title: 'Quiet thread',
      status: 'idle',
      tracked: false,
      rankReasons: [],
      current: { cpu1mPct: 1, rssBytes: 50 * 1024 * 1024, rssGrowth5mBytes: 0 },
    },
    {
      sessionId: 'sess-working',
      larkAppId: 'app-healthy',
      botName: 'HealthyBot',
      title: 'Deploy Service',
      status: 'working',
      tracked: false,
      rankReasons: [],
      current: { cpu1mPct: 10, rssBytes: 120 * 1024 * 1024, rssGrowth5mBytes: 0 },
    },
    {
      sessionId: 'sess-high-rss',
      larkAppId: 'app-hot',
      botName: 'HotBot',
      title: 'Memory hog',
      status: 'idle',
      tracked: false,
      rankReasons: [],
      current: { cpu1mPct: 2, rssBytes: HIGH_RSS_THRESHOLD_BYTES, rssGrowth5mBytes: 0 },
    },
    {
      sessionId: 'sess-growth',
      larkAppId: 'app-hot',
      botName: 'HotBot',
      title: 'Growing cache',
      status: 'idle',
      tracked: false,
      rankReasons: [],
      current: { cpu1mPct: 2, rssBytes: 200 * 1024 * 1024, rssGrowth5mBytes: HIGH_RSS_GROWTH_5M_THRESHOLD_BYTES },
    },
  ];

  it('filters bots by case-insensitive keyword and issuesOnly without false-flagging API-only bots', () => {
    expect(isLarkConnectionUnhealthy(larkConnections[0])).toBe(false);
    expect(isLarkConnectionUnhealthy(larkConnections[1])).toBe(true);
    expect(isLarkConnectionUnhealthy(larkConnections[2])).toBe(false);

    expect(isBotAttentionNeeded(bots[0], larkConnections)).toBe(false);
    expect(isBotAttentionNeeded(bots[1], larkConnections)).toBe(true);
    expect(isBotAttentionNeeded(bots[2], larkConnections)).toBe(true);
    expect(isBotAttentionNeeded(bots[3], larkConnections)).toBe(true);
    expect(isBotAttentionNeeded(bots[4], larkConnections)).toBe(false);

    expect(filterMonitoringBots(bots, { query: '  WSBAD ' }).map(b => b.larkAppId)).toEqual(['app-ws-bad']);
    expect(filterMonitoringBots(bots, { query: 'app-hot' }).map(b => b.larkAppId)).toEqual(['app-hot']);
    expect(filterMonitoringBots(bots, { issuesOnly: true, larkConnections }).map(b => b.larkAppId)).toEqual([
      'app-offline',
      'app-ws-bad',
      'app-hot',
    ]);
    expect(filterMonitoringBots(bots, { query: 'nonexistent-xyz' })).toEqual([]);
  });

  it('filters sessions and lark connections accurately', () => {
    expect(isSessionAttentionNeeded(sessions[0])).toBe(false);
    expect(isSessionAttentionNeeded(sessions[1])).toBe(true);
    expect(isSessionAttentionNeeded(sessions[2])).toBe(true);
    expect(isSessionAttentionNeeded(sessions[3])).toBe(true);

    expect(filterMonitoringSessions(sessions, { query: 'DEPLOY' }).map(s => s.sessionId)).toEqual(['sess-working']);
    expect(filterMonitoringSessions(sessions, { issuesOnly: true }).map(s => s.sessionId)).toEqual([
      'sess-working',
      'sess-high-rss',
      'sess-growth',
    ]);
    expect(filterMonitoringSessions(sessions, { query: 'quiet', issuesOnly: true })).toEqual([]);

    expect(filterLarkConnections(larkConnections, { issuesOnly: true }).map(r => r.larkAppId)).toEqual(['app-ws-bad']);
    expect(filterLarkConnections(larkConnections, { query: 'disabled' }).map(r => r.larkAppId)).toEqual(['app-api-only']);
  });

  it('classifies session attention via runtime buckets, not Top-N bookkeeping', () => {
    const base = {
      sessionId: 's', larkAppId: 'a', botName: 'b',
      current: { cpu1mPct: 1, rssBytes: 0, rssGrowth5mBytes: 0 },
    } as const;
    // Top-N selection markers alone must not make an idle session look active.
    expect(isSessionAttentionNeeded({ ...base, status: 'idle', tracked: true, rankReasons: ['rss'] })).toBe(false);
    expect(isSessionAttentionNeeded({ ...base, status: 'dormant', tracked: false, rankReasons: [] })).toBe(false);
    // Active/queued/stalled/analyzing runtime statuses count as active pressure.
    for (const status of ['working', 'analyzing', 'active', 'stalled', 'starting', 'queued']) {
      expect(isSessionAttentionNeeded({ ...base, status }), status).toBe(true);
    }
    // Human waiting is driven by agentAttention or a waiting* status.
    expect(isSessionAttentionNeeded({ ...base, status: 'idle', agentAttention: { kind: 'approval', reason: 'r', at: 1 } })).toBe(true);
    expect(isSessionAttentionNeeded({ ...base, status: 'waiting_approval' })).toBe(true);
    // Unrecognized status is treated as unknown attention.
    expect(isSessionAttentionNeeded({ ...base, status: 'future-state' })).toBe(true);
  });

  it('treats an undefined health field from old daemons as unknown but explicit null as API-only', () => {
    const rows: LarkConnectionRow[] = [
      { larkAppId: 'app-old', botName: 'OldDaemon', larkConnection: undefined },
      { larkAppId: 'app-api-only', botName: 'ApiOnly', larkConnection: null },
      { larkAppId: 'app-ok', botName: 'Ok', larkConnection: { state: 'connected', since: 1, attempts: 1, lastInboundAt: 2 } },
    ];
    expect(isLarkConnectionUnhealthy(rows[0])).toBe(true);
    expect(isLarkConnectionUnhealthy(rows[1])).toBe(false);
    expect(filterLarkConnections(rows, { issuesOnly: true }).map(r => r.larkAppId)).toEqual(['app-old']);

    const summary = buildMonitoringDiagnosticSummary(
      { supported: true, larkConnections: rows, bots: [], sessions: [] },
      null,
      { locale: 'en', generatedAt: 1_760_000_000_000 },
    );
    expect(summary).toContain('Total 3 · connected 1 · alerts 1');
    expect(summary).toContain('OldDaemon');
    expect(summary).toContain('state=unknown (health absent)');
  });
});

describe('monitoring i18n parity', () => {
  it('defines every new monitoring control/filter key in both zh and en with matching placeholders', () => {
    const tZh = createDashboardTranslator('zh');
    const tEn = createDashboardTranslator('en');

    for (const key of NEW_MONITORING_KEYS) {
      expect(zh[key], `zh missing ${key}`).toBeDefined();
      expect(en[key], `en missing ${key}`).toBeDefined();
      expect(tZh(key), `tZh unresolved ${key}`).not.toBe(key);
      expect(tEn(key), `tEn unresolved ${key}`).not.toBe(key);
      expect(extractPlaceholders(zh[key])).toEqual(extractPlaceholders(en[key]));
    }
  });
});

describe('MonitoringPage controls & interactions', () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    vi.useRealTimers();
    if (originalWindow === undefined) {
      delete (globalThis as any).window;
    } else {
      (globalThis as any).window = originalWindow;
    }
    if (originalDocument === undefined) {
      delete (globalThis as any).document;
    } else {
      (globalThis as any).document = originalDocument;
    }
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      delete (globalThis as any).navigator;
    }
    if (originalFetch === undefined) {
      delete (globalThis as any).fetch;
    } else {
      (globalThis as any).fetch = originalFetch;
    }
    // Restore locale safely without touching DOM if absent
    (ui as any).locale = 'zh';
    (ui as any).translate = createDashboardTranslator('zh');
  });

  function installMinimalBrowserStubs(options?: {
    clipboardWrite?: (text: string) => Promise<void>;
    initialVisibility?: 'visible' | 'hidden';
  }) {
    const storageMap = new Map<string, string>();
    const visibilityListeners = new Set<() => void>();
    let visibilityState: 'visible' | 'hidden' = options?.initialVisibility ?? 'visible';

    const fakeWindow: any = {
      localStorage: {
        getItem: (key: string) => storageMap.get(key) ?? null,
        setItem: (key: string, value: string) => {
          storageMap.set(key, value);
        },
        removeItem: (key: string) => {
          storageMap.delete(key);
        },
      },
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    };

    const fakeDocument: any = {
      get visibilityState() {
        return visibilityState;
      },
      documentElement: { lang: 'zh-CN' },
      addEventListener: (event: string, listener: () => void) => {
        if (event === 'visibilitychange') visibilityListeners.add(listener);
      },
      removeEventListener: (event: string, listener: () => void) => {
        if (event === 'visibilitychange') visibilityListeners.delete(listener);
      },
    };

    (globalThis as any).window = fakeWindow;
    (globalThis as any).document = fakeDocument;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: options?.clipboardWrite
        ? { clipboard: { writeText: options.clipboardWrite } }
        : {},
    });

    return {
      storageMap,
      setVisibility(next: 'visible' | 'hidden') {
        visibilityState = next;
        for (const listener of [...visibilityListeners]) listener();
      },
    };
  }

  it('renders refresh controls, diagnostic copy button, and filters in both zh and en', () => {
    installMinimalBrowserStubs();
    const { current, history } = makeRichSnapshot();

    const zhRenderer = render(
      React.createElement(MonitoringPage, {
        initialCurrent: current,
        initialHistory: history,
        poll: false,
      }),
    );
    const zhText = textContent(zhRenderer.root);
    expect(zhText).toContain('监控看板');
    expect(zhText).toContain('复制诊断快照');
    expect(zhText).toContain('暂停');
    expect(zhText).toContain('仅看异常');
    expect(zhText).toContain('仅看异常/活跃');
    act(() => zhRenderer.unmount());

    (ui as any).locale = 'en';
    (ui as any).translate = createDashboardTranslator('en');

    const enRenderer = render(
      React.createElement(MonitoringPage, {
        initialCurrent: current,
        initialHistory: history,
        poll: false,
      }),
    );
    const enText = textContent(enRenderer.root);
    expect(enText).toContain('Monitoring Board');
    expect(enText).toContain('Copy diagnostics');
    expect(enText).toContain('Paused');
    expect(enText).toContain('Issues only');
    expect(enText).toContain('Issues / active');
    act(() => enRenderer.unmount());
  });

  it('filters bots and sessions interactively and resets empty filter states', () => {
    installMinimalBrowserStubs();
    const { current, history } = makeRichSnapshot();
    const renderer = render(
      React.createElement(MonitoringPage, {
        initialCurrent: current,
        initialHistory: history,
        poll: false,
      }),
    );
    const root = renderer.root;

    const searchInputs = root.findAllByProps({ className: 'resource-filter-search' });
    expect(searchInputs).toHaveLength(3);
    const [, botSearch, sessionSearch] = searchInputs;

    // Filter bots to a non-matching term -> empty state + reset button
    act(() => {
      botSearch.props.onChange({ target: { value: 'no-such-bot' } });
    });
    expect(textContent(root)).toContain('没有符合筛选条件的 Bot。');
    const resetBotBtn = root.findByProps({ className: 'resource-filter-reset' });
    act(() => {
      resetBotBtn.props.onClick();
    });
    expect(root.findAllByProps({ className: 'overview-list-item resource-list-item resource-bot-item' })).toHaveLength(2);

    // Toggle bot issues-only -> only AlertBeta (offline + reconnecting) remains
    const toggleButtons = root.findAll(
      node => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.includes('resource-filter-toggle'),
    );
    expect(toggleButtons).toHaveLength(3);
    act(() => {
      toggleButtons[1].props.onClick();
    });
    const visibleBots = root.findAllByProps({ className: 'overview-list-item resource-list-item resource-bot-item' });
    expect(visibleBots).toHaveLength(1);
    expect(textContent(visibleBots[0])).toContain('AlertBeta');

    // Toggle session issues/active -> idle session filtered out, working session stays
    act(() => {
      toggleButtons[2].props.onClick();
    });
    const visibleSessions = root.findAll(
      node => node.type === 'li' && typeof node.props.className === 'string' && node.props.className.includes('resource-session-item'),
    );
    expect(visibleSessions).toHaveLength(1);
    expect(textContent(visibleSessions[0])).toContain('Build pipeline check');

    // Search sessions to miss all -> reset button restores all sessions
    act(() => {
      sessionSearch.props.onChange({ target: { value: 'unmatched-session-xyz' } });
    });
    expect(textContent(root)).toContain('没有符合筛选条件的会话。');
    const resetSessionBtn = root.findByProps({ className: 'resource-filter-reset' });
    act(() => {
      resetSessionBtn.props.onClick();
    });
    const restoredSessions = root.findAll(
      node => node.type === 'li' && typeof node.props.className === 'string' && node.props.className.includes('resource-session-item'),
    );
    expect(restoredSessions).toHaveLength(2);
    act(() => renderer.unmount());
  });

  it('filters Lark connection rows by keyword and issues-only and resets', () => {
    installMinimalBrowserStubs();
    const { current, history } = makeRichSnapshot();
    const renderer = render(
      React.createElement(MonitoringPage, {
        initialCurrent: current,
        initialHistory: history,
        poll: false,
      }),
    );
    const root = renderer.root;

    const larkSearch = root.findAllByProps({ className: 'resource-filter-search' })[0];
    act(() => {
      larkSearch.props.onChange({ target: { value: 'alert' } });
    });
    expect(root.findAllByProps({ className: 'resource-ws-state' })).toHaveLength(1);
    expect(textContent(root)).toContain('AlertBeta');

    act(() => {
      larkSearch.props.onChange({ target: { value: '' } });
    });
    const toggleButtons = root.findAll(
      node => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.includes('resource-filter-toggle'),
    );
    act(() => {
      toggleButtons[0].props.onClick();
    });
    expect(root.findAllByProps({ className: 'resource-ws-state' })).toHaveLength(1);

    act(() => {
      larkSearch.props.onChange({ target: { value: 'no-such-connection' } });
    });
    expect(textContent(root)).toContain('没有符合筛选条件的飞书连接。');
    const resetBtn = root.findByProps({ className: 'resource-filter-reset' });
    act(() => {
      resetBtn.props.onClick();
    });
    expect(root.findAllByProps({ className: 'resource-ws-state' })).toHaveLength(2);
    act(() => renderer.unmount());
  });

  it('copies redacted diagnostics to clipboard and degrades cleanly when clipboard is unavailable', async () => {
    const copiedTexts: string[] = [];
    installMinimalBrowserStubs({
      clipboardWrite: async text => {
        copiedTexts.push(text);
      },
    });
    const { current, history } = makeRichSnapshot();

    const renderer = render(
      React.createElement(MonitoringPage, {
        initialCurrent: current,
        initialHistory: history,
        poll: false,
      }),
    );

    const copyBtn = renderer.root.findByProps({ className: 'resource-copy-btn' });
    await act(async () => {
      await copyBtn.props.onClick({ currentTarget: null });
    });
    expect(copiedTexts).toHaveLength(1);
    expect(copiedTexts[0]).toContain('## Botmux 监控诊断摘要');
    expect(copiedTexts[0]).not.toContain('secret_xyz123456');
    expect(textContent(renderer.root.findByProps({ className: 'resource-copy-btn is-copied' }))).toBe('已复制');
    act(() => renderer.unmount());

    // Unavailable clipboard fallback
    installMinimalBrowserStubs({});
    const fallbackRenderer = render(
      React.createElement(MonitoringPage, {
        initialCurrent: current,
        initialHistory: history,
        poll: false,
      }),
    );
    const fallbackCopyBtn = fallbackRenderer.root.findByProps({ className: 'resource-copy-btn' });
    await act(async () => {
      await fallbackCopyBtn.props.onClick({ currentTarget: null });
    });
    expect(textContent(fallbackRenderer.root.findByProps({ className: 'resource-copy-btn is-error' }))).toBe('剪贴板不可用');
    act(() => fallbackRenderer.unmount());
  });

  it('pauses polling in background tabs, refreshes on resume, and persists interval selection', async () => {
    vi.useFakeTimers();
    const env = installMinimalBrowserStubs();
    const { current, history } = makeRichSnapshot();

    let currentFetches = 0;
    (globalThis as any).fetch = vi.fn(async (url: string) => {
      if (url === '/api/resources/current') {
        currentFetches += 1;
        return { ok: true, status: 200, json: async () => current };
      }
      if (url.startsWith('/api/resources/history')) {
        return { ok: true, status: 200, json: async () => history };
      }
      if (url === '/api/replicas') {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      if (url === '/api/cognition/overview') {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    const renderer = render(React.createElement(MonitoringPage, { poll: true }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(currentFetches).toBe(1);

    // Switch interval to 5s -> persisted in localStorage
    const intervalGroup = renderer.root.findByProps({ className: 'segmented resource-interval-switch' });
    const intervalButtons = intervalGroup.findAllByType('button');
    act(() => {
      intervalButtons[0].props.onClick(); // 5s
    });
    expect(env.storageMap.get(MONITORING_REFRESH_STORAGE_KEY)).toBe('5000');

    // Advance 5s while visible -> polls once
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(currentFetches).toBe(2);

    // Move to background -> pauses polling completely
    act(() => {
      env.setVisibility('hidden');
    });
    expect(textContent(renderer.root)).toContain('后台已暂停');
    await act(async () => {
      vi.advanceTimersByTime(20_000);
      await Promise.resolve();
    });
    expect(currentFetches).toBe(2);

    // Return to foreground -> immediate catch-up refresh
    await act(async () => {
      env.setVisibility('visible');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(currentFetches).toBe(3);

    // Pause manually -> persists 0 and stops polling
    act(() => {
      intervalButtons[3].props.onClick(); // Paused (0)
    });
    expect(env.storageMap.get(MONITORING_REFRESH_STORAGE_KEY)).toBe('0');
    expect(textContent(renderer.root)).toContain('自动刷新已暂停');
    await act(async () => {
      vi.advanceTimersByTime(60_000);
      await Promise.resolve();
    });
    expect(currentFetches).toBe(3);

    // Manual refresh still works when paused
    const refreshBtn = renderer.root.findByProps({ className: 'ui-refresh-button' });
    await act(async () => {
      refreshBtn.props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(currentFetches).toBe(4);

    act(() => renderer.unmount());
  });

  it('prevents concurrent duplicate manual refreshes while an in-flight request is pending', async () => {
    installMinimalBrowserStubs();
    const { current, history } = makeRichSnapshot();

    let resolveCurrent!: (value: unknown) => void;
    let fetchCalls = 0;
    (globalThis as any).fetch = vi.fn((url: string) => {
      if (url === '/api/resources/current') {
        fetchCalls += 1;
        return new Promise(resolve => {
          resolveCurrent = resolve;
        });
      }
      if (url.startsWith('/api/resources/history')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => history });
      }
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
    });

    const renderer = render(
      React.createElement(MonitoringPage, {
        initialCurrent: current,
        initialHistory: history,
        poll: false,
      }),
    );

    const refreshBtn = renderer.root.findByProps({ className: 'ui-refresh-button' });
    act(() => {
      refreshBtn.props.onClick();
      refreshBtn.props.onClick();
    });
    expect(fetchCalls).toBe(1);
    expect(renderer.root.findByProps({ className: 'ui-refresh-button is-loading' }).props.disabled).toBe(true);

    await act(async () => {
      resolveCurrent({ ok: true, status: 200, json: async () => current });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(renderer.root.findByProps({ className: 'ui-refresh-button' }).props.disabled).toBe(false);
    act(() => renderer.unmount());
  });

  it('disables manual refresh while an automatic poll is in flight and recovers afterwards', async () => {
    installMinimalBrowserStubs();
    const { current, history } = makeRichSnapshot();

    let resolveCurrent!: (value: unknown) => void;
    let fetchCalls = 0;
    (globalThis as any).fetch = vi.fn((url: string) => {
      if (url === '/api/resources/current') {
        fetchCalls += 1;
        return new Promise(resolve => {
          resolveCurrent = resolve;
        });
      }
      if (url.startsWith('/api/resources/history')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => history });
      }
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
    });

    const renderer = render(
      React.createElement(MonitoringPage, {
        initialCurrent: current,
        initialHistory: history,
        poll: true,
      }),
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Mount poll is still pending: the button must show busy and be disabled,
    // and even a programmatic click cannot start a second load.
    const busyBtn = renderer.root.findByProps({ className: 'ui-refresh-button is-loading' });
    expect(busyBtn.props.disabled).toBe(true);
    act(() => {
      busyBtn.props.onClick();
    });
    expect(fetchCalls).toBe(1);

    await act(async () => {
      resolveCurrent({ ok: true, status: 200, json: async () => current });
      await Promise.resolve();
      await Promise.resolve();
    });
    const idleBtn = renderer.root.findByProps({ className: 'ui-refresh-button' });
    expect(idleBtn.props.disabled).toBe(false);

    await act(async () => {
      idleBtn.props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchCalls).toBe(2);
    act(() => renderer.unmount());
  });
});

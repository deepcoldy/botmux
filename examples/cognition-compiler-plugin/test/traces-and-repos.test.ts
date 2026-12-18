import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildUnifiedDiff, computeBloatMetrics, scanBusinessReposReadOnly } from '../src/business-repos.js';
import { canonicalJson, sha256Hex } from '../src/security.js';
import {
  deriveTraceTitle,
  exportTraceBundle,
  loadAllTraces,
  scanIncrementalTraces,
  verifyAndImportTraceBundle,
} from '../src/traces.js';
import type { ExportedTraceRecord } from '../src/types.js';

function createSampleTraceDir(root: string, date: string, sessionId: string, opts?: { mode?: 'oncall' | 'general'; skill?: string }) {
  const dir = join(root, date, sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({
    schemaVersion: 1,
    sessionId,
    mode: opts?.mode ?? 'oncall',
    larkAppId: 'cli_a1b2c3d4e5f6',
    cliId: 'codex',
    chatId: 'oc_998877665544',
    chatName: 'Secret Internal Chat',
    scope: 'thread',
    workingDir: '/Users/alice/private-service',
    transcriptPath: '/Users/alice/.codex/sessions/raw.jsonl',
    createdAt: `${date}T08:00:00.000Z`,
    updatedAt: `${date}T08:15:00.000Z`,
    closedAt: `${date}T08:15:00.000Z`,
    status: 'closed',
    turnCount: 4,
    loadedSkills: opts?.skill ? [{ name: opts.skill, path: `/skills/${opts.skill}/SKILL.md`, sha256: 'abc' }] : [],
  }));
  writeFileSync(join(dir, 'origin.json'), JSON.stringify({
    schemaVersion: 1,
    kind: 'origin.json',
    value: [{ kind: 'trigger', messageId: 'om_112233445566', text: 'payment-api timeout reported by ou_abcdef123456' }],
  }));
  writeFileSync(join(dir, 'summary.json'), JSON.stringify({
    schemaVersion: 1,
    kind: 'summary.json',
    value: {
      signal: 'payment-api latency spike > 2s',
      finding: 'redis-cache connection pool exhausted; key sk-live-1234567890abcdefghij leaked in sample',
    },
  }));
  writeFileSync(join(dir, 'events.jsonl'), [
    JSON.stringify({ type: 'tool_call', toolName: 'query_logs', status: 'ok' }),
    JSON.stringify({ type: 'tool_call', toolName: 'check_redis', status: 'error', error: 'ECONNRESET' }),
  ].join('\n') + '\n');
}

describe('traces redaction/import/export and read-only business repo scanning', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cog-tr-'));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('scans incrementally, exports redacted TraceBundleV1, rejects tampered sha256, and deduplicates imports', () => {
    const traceDir = join(tmp, 'traces');
    const hubDir = join(tmp, 'hub');
    createSampleTraceDir(traceDir, '2026-12-18', 'sess-001', { skill: 'payment-triage' });
    createSampleTraceDir(traceDir, '2026-12-19', 'sess-002', { mode: 'general' });

    const scan1 = scanIncrementalTraces({ traceDirs: [traceDir], traceHubDir: hubDir, cursor: {}, salt: 's1' });
    expect(scan1.newTraces.length).toBe(2);

    const scan2 = scanIncrementalTraces({ traceDirs: [traceDir], traceHubDir: hubDir, cursor: scan1.nextCursor, salt: 's1' });
    expect(scan2.newTraces.length).toBe(0);

    const bundle = exportTraceBundle({ traceDirs: [traceDir], traceHubDir: hubDir, contributor: 'team-alpha' });
    expect(bundle.schemaVersion).toBe(1);
    expect(bundle.format).toBe('botmux-trace-bundle');
    expect(bundle.redacted).toBe(true);
    expect(bundle.traceCount).toBe(2);
    expect(bundle.sha256).toMatch(/^[0-9a-f]{64}$/);

    const serialized = JSON.stringify(bundle);
    expect(serialized).not.toContain('cli_a1b2c3d4e5f6');
    expect(serialized).not.toContain('oc_998877665544');
    expect(serialized).not.toContain('ou_abcdef123456');
    expect(serialized).not.toContain('sk-live-');
    expect(serialized).not.toContain('/Users/alice');
    expect(serialized).not.toContain('Secret Internal Chat');
    expect(bundle.traces[0]!.chatRef).toMatch(/^c_[0-9a-f]{12}$/);
    expect(bundle.traces[0]!.meta.workingDir).toBe('<workspace>');
    expect(bundle.traces[0]!.meta.transcriptPath).toBe('<workspace>');

    // Tampering with trace content fails sha256 verification.
    const tampered = structuredClone(bundle);
    tampered.traces[0]!.status = 'hacked';
    expect(() => verifyAndImportTraceBundle({ bundle: tampered, hubDir, salt: 's2' })).toThrow(/sha256|checksum/i);

    // Path traversal traceId fails.
    const badIdBundle = structuredClone(bundle);
    badIdBundle.traces[0]!.traceId = '../escape';
    expect(() => verifyAndImportTraceBundle({ bundle: badIdBundle, hubDir, salt: 's2' })).toThrow();

    // Valid import writes records and deduplicates on second import.
    const targetHub = join(tmp, 'target-hub');
    const imp1 = verifyAndImportTraceBundle({ bundle, hubDir: targetHub, salt: 's2' });
    expect(imp1).toEqual({
      imported: 2,
      skipped: 0,
      total: 2,
      envelopeVerified: true,
      claimsUnauthenticated: true,
    });
    expect(existsSync(join(targetHub, 'records', 'sess-001.json'))).toBe(true);
    expect(existsSync(join(targetHub, 'index.jsonl'))).toBe(true);

    const imp2 = verifyAndImportTraceBundle({ bundle, hubDir: targetHub, salt: 's2' });
    expect(imp2).toEqual({
      imported: 0,
      skipped: 2,
      total: 2,
      envelopeVerified: true,
      claimsUnauthenticated: true,
    });

    // Hub traces load cleanly.
    const fromHub = loadAllTraces({ traceDirs: [], traceHubDir: targetHub, salt: 's2' });
    expect(fromHub.length).toBe(2);
  });

  it('scans business repos read-only, flags active/unused/stale/bloated, and generates unified diffs', () => {
    const repo = join(tmp, 'biz-repo');
    mkdirSync(join(repo, 'skills', 'payment-triage'), { recursive: true });
    mkdirSync(join(repo, 'skills', 'bloated-skill'), { recursive: true });
    mkdirSync(join(repo, 'skills', 'unused-skill'), { recursive: true });
    mkdirSync(join(repo, 'docs'), { recursive: true });

    const activePath = join(repo, 'skills', 'payment-triage', 'SKILL.md');
    writeFileSync(activePath, '---\nname: payment-triage\n---\n# Payment Triage\nCheck latency.\n');

    const bloatedPath = join(repo, 'skills', 'bloated-skill', 'SKILL.md');
    writeFileSync(bloatedPath, '# Bloated Skill\n' + 'line of text\n'.repeat(200));

    const unusedPath = join(repo, 'skills', 'unused-skill', 'SKILL.md');
    writeFileSync(unusedPath, '# Unused Skill\n');

    const stalePath = join(repo, 'docs', 'old-arch.md');
    writeFileSync(stalePath, '# Old Architecture\n');
    const oldDate = new Date('2025-01-01T00:00:00.000Z');
    utimesSync(stalePath, oldDate, oldDate);

    const traces: ExportedTraceRecord[] = [
      {
        traceId: 't1',
        sessionId: 's1',
        mode: 'oncall',
        scope: 'thread',
        status: 'closed',
        chatRef: 'c_000000000001',
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
        turnCount: 2,
        loadedSkills: ['payment-triage'],
        meta: {},
        events: [],
        metrics: { toolCallCount: 1, errorCount: 0 },
      },
      {
        traceId: 't2',
        sessionId: 's2',
        mode: 'general',
        scope: 'chat',
        status: 'closed',
        chatRef: 'c_000000000002',
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
        turnCount: 1,
        loadedSkills: [],
        meta: {},
        events: [],
        metrics: { toolCallCount: 0, errorCount: 0 },
      },
    ];

    const beforeContent = readFileSync(bloatedPath, 'utf8');
    const { snapshots } = scanBusinessReposReadOnly(
      [{ name: 'biz', root: repo, skillGlobs: ['**/SKILL.md'], knowledgeGlobs: ['docs/**/*.md'] }],
      traces,
      new Date('2026-12-19T00:00:00.000Z'),
    );

    expect(snapshots.length).toBe(1);
    const snap = snapshots[0]!;
    expect(snap.skillsCount).toBe(3);
    expect(snap.knowledgeCount).toBe(1);
    expect(snap.bloatItems).toBe(1);
    expect(snap.coverage).toBe(0.5);

    const byPath = new Map(snap.items.map((i) => [i.path, i]));
    expect(byPath.get('skills/payment-triage/SKILL.md')?.status).toBe('active');
    expect(byPath.get('skills/payment-triage/SKILL.md')?.traceHits).toBe(1);
    expect(byPath.get('skills/bloated-skill/SKILL.md')?.status).toBe('bloated');
    expect(byPath.get('skills/unused-skill/SKILL.md')?.status).toBe('unused');
    expect(byPath.get('docs/old-arch.md')?.status).toBe('stale');

    // Repo remains untouched.
    expect(readFileSync(bloatedPath, 'utf8')).toBe(beforeContent);

    const diff = buildUnifiedDiff('skills/foo/SKILL.md', 'a\nb', 'a\nc\nd');
    expect(diff).toContain('--- a/skills/foo/SKILL.md');
    expect(diff).toContain('+++ b/skills/foo/SKILL.md');
    expect(diff).toContain('-b');
    expect(diff).toContain('+c');

    expect(computeBloatMetrics(1000, 1100).bloatRisk).toBe('low');
    expect(computeBloatMetrics(1000, 1250).bloatRisk).toBe('medium');
    expect(computeBloatMetrics(1000, 4500).bloatRisk).toBe('high');
    expect(computeBloatMetrics(16953, 319)).toEqual({
      deltaBytes: -16634,
      deltaPct: -98.12,
      bloatRisk: 'low',
    });
  });

  it('returns hub total on import, preserves per-trace contributor and safe chatLabel, and derives titles across real Botmux shapes', () => {
    const hubDir = join(tmp, 'multi-hub');
    const makeBundle = (traces: ExportedTraceRecord[], bundleContributor: string) => ({
      schemaVersion: 1 as const,
      format: 'botmux-trace-bundle' as const,
      exportedAt: '2026-12-19T02:00:00.000Z',
      contributor: bundleContributor,
      redacted: true,
      traceCount: traces.length,
      sha256: sha256Hex(canonicalJson(traces)),
      traces,
    });

    const baseTrace = (id: string): ExportedTraceRecord => ({
      traceId: id,
      sessionId: id,
      mode: 'oncall',
      scope: 'thread',
      status: 'closed',
      chatRef: 'c_000000000001',
      createdAt: '2026-12-19T01:00:00.000Z',
      updatedAt: '2026-12-19T01:10:00.000Z',
      turnCount: 2,
      loadedSkills: [],
      meta: {},
      origin: null,
      summary: null,
      events: [],
      metrics: { toolCallCount: 1, errorCount: 0 },
    });

    const tAlice: ExportedTraceRecord = {
      ...baseTrace('tr-alice'),
      contributor: 'team-demo',
      meta: { contributor: 'alice' },
      chatLabel: '支付核心 Oncall 群',
      summary: { schemaVersion: 1, value: { signal: 'checkout-api 504 告警' } },
    };
    const tBob: ExportedTraceRecord = {
      ...baseTrace('tr-bob'),
      contributor: 'bob',
      chatLabel: '敏感群 oc_1234567890abcdef',
      origin: { schemaVersion: 1, value: [{ kind: 'trigger', text: 'order-api 超时触发消息' }] },
    };
    const tFallback: ExportedTraceRecord = {
      ...baseTrace('tr-carol'),
      chatLabel: '研发日常讨论',
      events: [{ role: 'user', text: '帮忙看下打包构建脚本' }],
    };

    const imp1 = verifyAndImportTraceBundle({
      bundle: makeBundle([tAlice, tBob], 'team-demo'),
      hubDir,
      salt: 'hub-salt',
    });
    expect(imp1).toEqual({
      imported: 2,
      skipped: 0,
      total: 2,
      envelopeVerified: false,
      claimsUnauthenticated: true,
    });

    // Second import with 1 new + 1 duplicate must return total = 3 (hub total, not bundle length 2).
    const imp2 = verifyAndImportTraceBundle({
      bundle: makeBundle([tBob, tFallback], 'team-demo'),
      hubDir,
      salt: 'hub-salt',
    });
    expect(imp2).toEqual({
      imported: 1,
      skipped: 1,
      total: 3,
      envelopeVerified: false,
      claimsUnauthenticated: true,
    });

    const loaded = loadAllTraces({ traceDirs: [], traceHubDir: hubDir, salt: 'hub-salt' });
    const byId = new Map(loaded.map((t) => [t.traceId, t]));
    expect(byId.get('tr-alice')?.contributor).toBe('alice');
    expect(byId.get('tr-bob')?.contributor).toBe('bob');
    expect(byId.get('tr-carol')?.contributor).toBe('team-demo');

    // Safe chatLabel is kept; unsafe chatLabel containing raw IM ID is dropped.
    expect(byId.get('tr-alice')?.chatLabel).toBe('支付核心 Oncall 群');
    expect(byId.get('tr-bob')?.chatLabel).toBeUndefined();
    expect(byId.get('tr-carol')?.chatLabel).toBe('研发日常讨论');

    // Title priority chain: summary.value.signal -> origin.value[0].text -> origin.signals[0].text -> chatLabel -> first user event -> Trace <id>.
    expect(deriveTraceTitle(tAlice)).toBe('checkout-api 504 告警');
    expect(deriveTraceTitle(tBob)).toBe('order-api 超时触发消息');
    expect(
      deriveTraceTitle({
        ...baseTrace('tr-sig'),
        origin: { signals: [{ text: 'from origin.signals' }] },
      }),
    ).toBe('from origin.signals');
    expect(deriveTraceTitle(tFallback)).toBe('研发日常讨论');
    expect(
      deriveTraceTitle({
        ...baseTrace('tr-ev'),
        events: [{ role: 'user', text: '首条用户提问内容' }],
      }),
    ).toBe('首条用户提问内容');
    expect(deriveTraceTitle(baseTrace('tr-empty'))).toBe('Trace tr-empty');
  });
});

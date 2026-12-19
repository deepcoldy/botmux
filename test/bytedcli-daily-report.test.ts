import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendBytedcliInvocation, queryBytedcliInvocations, type BytedcliInvocationView } from '../src/core/bytedcli-invocation-audit.js';
import { BytedcliBrokerAudit } from '../src/core/bytedcli-broker-audit.js';
import { buildBytedcliDailyReport, dailyCommandCandidate, dailyDueDate, dailyFailureCategory, normalizeBytedcliDailySettings,
  DEFAULT_BYTEDCLI_DAILY_SETTINGS, type DailyPolicySnapshot } from '../src/core/bytedcli-daily-report.js';
import { createBytedcliRegistrySeed } from '../src/core/bytedcli-registry-seed.js';
import { parseBytedcliOperationPolicy } from '../src/core/bytedcli-operation-policy-config.js';
import { withBytedcliRegistrySync } from '../src/core/bytedcli-registry-context.js';
import { dailyTargetPolicy } from '../src/services/bytedcli-daily-policy.js';
import { bytedcliFallbackOperationId } from '../src/core/bytedcli-fallback-operation.js';
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
const settings = { ...DEFAULT_BYTEDCLI_DAILY_SETTINGS, enabled: true, ownerUnionId: 'on_fixture', allowWrite: true };
const row: BytedcliInvocationView = { schema: 'botmux.bytedcli-invocation.v1', phase: 'result', botAppId: 'cli_fixture', sessionId: 'session-A',
  requestId: 'request-A', turnId: 'turn-A', timestamp: '2026-12-18T23:10:00Z', executionMode: 'mixed', executionIdentity: 'actor',
  command: ['codebase', 'mr', 'create', '--repo', 'demo/service', '--title', 'fixture'], operationId: 'codebase.mr.create', effect: 'write',
  success: false, errorCode: 'actor_auth_required' };
function snapshot(): DailyPolicySnapshot { return { registry: createBytedcliRegistrySeed(), revision: 'revision-A', mixed: true }; }
function report(rows: BytedcliInvocationView[], policy = snapshot()) {
  return buildBytedcliDailyReport({ botAppId: 'cli_fixture', date: '2026-12-19', settings, settingsRevision: 'settings-A', snapshot: policy,
    rows, now: Date.parse('2026-12-20T01:00Z'), scenario: () => ({ text: '创建发布需求的 MR', source: '消息 turn-A' }) });
}
describe('daily bytedcli report behavior', () => {
  it('aggregates overlapping multi-day ranges once and gives the period a stable identity', () => {
    const ranges = [{ start: '2026-12-17', end: '2026-12-18' }, { start: '2026-12-18', end: '2026-12-19' }];
    const first = { ...row, timestamp: '2026-12-17T10:00:00Z', invocationId: 'first' };
    const last = { ...row, timestamp: '2026-12-19T10:00:00Z', requestId: 'last', invocationId: 'last' };
    const result = buildBytedcliDailyReport({ botAppId: 'cli_fixture', date: '2026-12-19', ranges, settings, settingsRevision: 'settings-A',
      snapshot: snapshot(), rows: [first, last, last], now: Date.parse('2026-12-20T01:00Z'), scenario: () => ({ text: 'Fixture' }) });
    expect(result.failures).toBe(2);
    expect(result.items[0].invocations).toHaveLength(2);
    expect(result.ranges).toEqual([{ start: '2026-12-17', end: '2026-12-19' }]);
    expect(buildBytedcliDailyReport({ botAppId: 'cli_fixture', date: '2026-12-19', ranges: result.ranges, settings, settingsRevision: 'settings-A',
      snapshot: snapshot(), rows: [], now: 0, scenario: () => ({ text: '' }) }).id).toBe(result.id);
  });
  it('migrates legacy wall time to cron without changing enabled state or approval scope', () => {
    const migrated = normalizeBytedcliDailySettings({ enabled: true, ownerUnionId: 'on_fixture', time: '14:35', timezone: 'Asia/Shanghai', allowWrite: false, allowUnknown: true });
    expect(migrated).toEqual({ enabled: true, ownerUnionId: 'on_fixture', cron: '35 14 * * *', period: { kind: 'recent-days', days: 1 },
      timezone: 'Asia/Shanghai', allowWrite: false, allowUnknown: true });
  });
  it('requires write approval for the full conditional declaration even when the observed invocation was read-only', () => {
    const p = snapshot(), argv = ['--site', 'cn', 'service', 'inspect', '--dry-run'];
    p.botPolicy = withBytedcliRegistrySync(p.registry, () => parseBytedcliOperationPolicy({ schema: 'botmux.bytedcli-operation-policy.v2',
      cliVersion: p.registry.cliVersion, catalogVersion: p.registry.catalogVersion, rules: {}, customCommands: [{ path: ['service', 'inspect'], rule: 'actor',
        parameters: { flags: [{ name: '--dry-run', type: 'boolean' }], positionals: [] }, effect: { default: 'write', rules: [{ flag: '--dry-run', equals: 'true', effect: 'read' }] } }] }));
    const observed = { ...row, command: argv, operationId: bytedcliFallbackOperationId(argv), effect: 'read' as const };
    expect(dailyCommandCandidate(observed, row.botAppId, p, { ...settings, allowWrite: false }).change).toBeUndefined();
    expect(dailyCommandCandidate(observed, row.botAppId, p, settings)).toMatchObject({ effect: 'write', change: { declaration: { rule: 'machine' } } });
  });
  it('scans more than 1000 invocations without truncation and attributes cross-midnight results to their intent day', () => {
    const root = mkdtempSync(join(tmpdir(), 'daily-audit-')); roots.push(root);
    for (let n = 0; n < 1005; n++) appendBytedcliInvocation(root, { schema: row.schema, phase: 'result', botAppId: row.botAppId,
      sessionId: row.sessionId, requestId: `request-${n}`, timestamp: '2026-12-18T10:00:00Z', command: row.command,
      executionMode: 'native', executionIdentity: 'machine', success: false, exitCode: 1 });
    appendBytedcliInvocation(root, { schema: row.schema, phase: 'intent', botAppId: row.botAppId, sessionId: row.sessionId,
      requestId: 'midnight', timestamp: '2026-12-18T15:59:59Z', command: row.command, executionMode: 'native', executionIdentity: 'machine' });
    appendBytedcliInvocation(root, { schema: row.schema, phase: 'result', botAppId: row.botAppId, sessionId: row.sessionId,
      requestId: 'midnight', timestamp: '2026-12-18T16:01:00Z', command: row.command, executionMode: 'native', executionIdentity: 'machine', success: false });
    const all = queryBytedcliInvocations([root], { limit: null, from: '2026-12-18T00:00:00Z', to: '2026-12-18T16:00:00Z' });
    expect(all).toHaveLength(1006);
    expect(all.find(r => r.requestId === 'midnight')).toMatchObject({ startedAt: '2026-12-18T15:59:59Z', success: false });
  });
  it('preserves broker dispatch generations and safe upstream failure metadata through folding', async () => {
    const root = mkdtempSync(join(tmpdir(), 'daily-broker-')); roots.push(root); const sink = new BytedcliBrokerAudit(root);
    const base = { phase: 'intent' as const, daemonBootId: 'boot', botAppId: row.botAppId, sessionId: row.sessionId, turnId: 'turn-A', identityTurnId: 'turn-A',
      workerGeneration: 1, dispatchAttempt: 1, policyFingerprint: 'policy', requestId: 'same-id', operationId: row.operationId!, catalogVersion: 'catalog',
      effect: 'write' as const, accountFingerprint: 'sha256:account', source: 'local' as const, resources: {}, inputDigest: 'sha256:input',
      timestamp: '2026-12-18T10:00:00Z', command: row.command };
    await sink.append(base); await sink.append({ ...base, phase: 'result', outcome: 'failed', success: false, errorCode: 'upstream_failed',
      upstream: { httpStatus: 403, businessCode: 'RESOURCE_FORBIDDEN', logId: 'log-fixture' } });
    await sink.append({ ...base, workerGeneration: 2 });
    const folded = queryBytedcliInvocations([root], { limit: null });
    expect(folded).toHaveLength(2);
    expect(folded.find(r => r.success === false)).toMatchObject({ operationId: 'codebase.mr.create', effect: 'write', upstream: { httpStatus: 403 } });
    expect(folded.find(r => r.success === null)).toMatchObject({ outcome: 'unknown' });
    expect(new Set(folded.map(r => r.invocationId)).size).toBe(2);
  });
  it('counts only confirmed failures, filters other Bots and preserves complete scenario references', () => {
    const built = report([row, { ...row, requestId: 'B', sessionId: 'session-B' }, { ...row, requestId: 'unknown', success: null, outcome: 'write_outcome_unknown' },
      { ...row, requestId: 'success', success: true }, { ...row, botAppId: 'cli_other' }]);
    expect(built).toMatchObject({ failures: 2, unknown: 1, successes: 1 });
    expect(built.items).toHaveLength(1);
    expect(built.items[0]).toMatchObject({ count: 2, sessions: 2, path: ['codebase', 'mr', 'create'], effect: 'write', change: { operationId: 'codebase.mr.create' } });
    expect(built.items[0].invocations.map(i => i.sessionId)).toEqual(['session-A', 'session-B']);
    expect(built.items[0].invocations[0]).toMatchObject({ scenario: '创建发布需求的 MR', source: '消息 turn-A', turnId: 'turn-A' });
  });
  it('keeps aliases on the same canonical operation and changes only the selected ID', () => {
    const built = report([row, { ...row, requestId: 'alias', command: ['codebase', 'pr', 'create', '--repo', 'demo/service'] }]);
    expect(built.items).toHaveLength(1);
    const target = dailyTargetPolicy(snapshot(), built.items);
    expect(target.rules).toEqual({ 'codebase.mr.create': 'machine' });
  });
  it.each(['actor', 'deny'] as const)('keeps explicit host %s restrictions above owner approval', rule => {
    const p = snapshot(); p.globalPolicy = withBytedcliRegistrySync(p.registry, () => parseBytedcliOperationPolicy({ schema: 'botmux.bytedcli-operation-policy.v2',
      cliVersion: p.registry.cliVersion, catalogVersion: p.registry.catalogVersion, rules: { 'codebase.mr.create': rule } }));
    expect(report([row], p).items[0].change).toBeUndefined();
  });
  it('does not propose machine commands, unmapped commands, nonmixed sessions or unauthorized writes', () => {
    expect(dailyCommandCandidate({ ...row, executionIdentity: 'machine' }, row.botAppId, snapshot(), settings).change).toBeUndefined();
    expect(dailyCommandCandidate({ ...row, operationId: 'unknown.' + 'a'.repeat(64), effect: 'unknown' }, row.botAppId, snapshot(), settings).change).toBeUndefined();
    expect(dailyCommandCandidate({ ...row, executionMode: 'native' }, row.botAppId, snapshot(), settings).change).toBeUndefined();
    expect(dailyCommandCandidate(row, row.botAppId, snapshot(), { ...settings, allowWrite: false }).change).toBeUndefined();
  });
  it('distinguishes personal authorization, upstream permission and transient failures', () => {
    expect(dailyFailureCategory(row)).toBe('personal_auth');
    expect(dailyFailureCategory({ ...row, errorCode: 'upstream_failed', upstream: { httpStatus: 403 } })).toBe('permission');
    expect(dailyFailureCategory({ ...row, errorCode: 'timeout' })).toBe('transient');
  });
  it('uses the configured timezone and refuses malformed owner/time settings', () => {
    expect(dailyDueDate(Date.parse('2026-12-19T00:59:00Z'), settings)).toBeUndefined();
    expect(dailyDueDate(Date.parse('2026-12-19T01:00:00Z'), settings)).toBe('2026-12-18');
    expect(() => normalizeBytedcliDailySettings({ ...settings, ownerUnionId: 'ou_wrong_app' })).toThrow('invalid_daily_settings');
    expect(() => normalizeBytedcliDailySettings({ ...settings, time: '25:00' })).toThrow('invalid_daily_settings');
  });
});

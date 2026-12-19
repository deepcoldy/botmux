import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBytedcliDailyPolicy, dailyTargetPolicy } from '../src/services/bytedcli-daily-policy.js';
import { buildBytedcliDailyReport, DEFAULT_BYTEDCLI_DAILY_SETTINGS } from '../src/core/bytedcli-daily-report.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { resolveBytedcliOperationRule } from '../src/core/bytedcli-operation-policy-config.js';
import { withBytedcliRegistrySync } from '../src/core/bytedcli-registry-context.js';
const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'daily-policy-')); roots.push(root); vi.stubEnv('HOME', root);
  const home = join(root, '.botmux'); mkdirSync(home, { mode: 0o700 });
  const botsPath = join(home, 'bots.json'); vi.stubEnv('BOTS_CONFIG', botsPath);
  const bots = [{ larkAppId: 'cli_fixture', larkAppSecret: 'fixture-secret', cliId: 'codex',
    triggerUserAuth: { enabled: true, capabilities: ['bytecloud'], bytecloudExecution: 'read-machine-write-actor' } },
  { larkAppId: 'cli_other', larkAppSecret: 'other-secret', cliId: 'claude', customField: 'preserve' }];
  writeFileSync(botsPath, JSON.stringify(bots), { mode: 0o600 });
  const policy = createBytedcliDailyPolicy('cli_fixture', botsPath), snapshot = policy.read();
  const report = buildBytedcliDailyReport({ botAppId: 'cli_fixture', date: '2026-12-18', settings: { ...DEFAULT_BYTEDCLI_DAILY_SETTINGS,
    enabled: true, ownerUnionId: 'on_owner', allowWrite: true }, settingsRevision: 'settings', snapshot, now: Date.parse('2026-12-19T01:00Z'),
    rows: [{ schema: 'botmux.bytedcli-invocation.v1', phase: 'result', botAppId: 'cli_fixture', sessionId: 'session', requestId: 'request',
      timestamp: '2026-12-18T10:00Z', command: ['codebase', 'mr', 'create', '--repo', 'demo/service', '--title', 'release'],
      operationId: 'codebase.mr.create', effect: 'write', executionMode: 'mixed', executionIdentity: 'actor', success: false }],
    scenario: () => ({ text: '版本发布' }) });
  return { root, home, botsPath, bots, policy, snapshot, target: dailyTargetPolicy(snapshot, report.items) };
}
describe('owner approval uses the existing Bot policy writer', () => {
  it('makes only the selected Bot command use machine identity and preserves unrelated CLI/Bot settings', async () => {
    const f = fixture(); await f.policy.apply(f.target, f.snapshot.revision, () => {});
    const current = f.policy.read(), stored = JSON.parse(readFileSync(f.botsPath, 'utf8'));
    expect(current.botPolicy?.rules).toEqual({ 'codebase.mr.create': 'machine' }); expect(stored[1]).toEqual(f.bots[1]);
    expect(stored[0].triggerUserAuth.capabilities).toEqual(['bytecloud']);
    withBytedcliRegistrySync(current.registry, () => {
      const operation = parseBytedcliOperation(['codebase', 'pr', 'create', '--repo', 'demo/service', '--title', 'release', '--head', 'feature', '--base', 'master']);
      expect(resolveBytedcliOperationRule(operation.id, current.globalPolicy, current.botPolicy, operation.argv).identity).toBe('machine');
      expect(resolveBytedcliOperationRule('codebase.mr.close', current.globalPolicy, current.botPolicy).identity).toBe('actor');
    });
  });
  it('refuses a stale configuration without overwriting another administrator change', async () => {
    const f = fixture(); const changed = structuredClone(f.bots) as any[]; changed[1].customField = 'administrator-edit';
    writeFileSync(f.botsPath, JSON.stringify(changed));
    await expect(f.policy.apply(f.target, f.snapshot.revision, () => {})).rejects.toThrow('config_changed');
    expect(JSON.parse(readFileSync(f.botsPath, 'utf8'))).toEqual(changed);
  });
  it('checks the approval guard inside the existing before-commit boundary', async () => {
    const f = fixture(); let checks = 0;
    await expect(f.policy.apply(f.target, f.snapshot.revision, () => { if (++checks >= 2) throw new Error('daily_card_expired'); })).rejects.toThrow('daily_card_expired');
    expect(JSON.parse(readFileSync(f.botsPath, 'utf8'))).toEqual(f.bots);
  });
});

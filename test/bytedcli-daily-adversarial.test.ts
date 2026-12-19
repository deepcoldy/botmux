import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BytedcliDailyStore } from '../src/services/bytedcli-daily-store.js';
import { BytedcliDailyRuntime, type BytedcliDailyRuntimeDeps, type DailyCardSubmission } from '../src/services/bytedcli-daily-runtime.js';
import { createBytedcliDailyPolicy } from '../src/services/bytedcli-daily-policy.js';
import { createBytedcliRegistrySeed } from '../src/core/bytedcli-registry-seed.js';
import { DEFAULT_BYTEDCLI_DAILY_SETTINGS, type DailyPolicySnapshot } from '../src/core/bytedcli-daily-report.js';
import type { BytedcliInvocationView } from '../src/core/bytedcli-invocation-audit.js';
import { handleBytedcliDailyCardAction } from '../src/im/lark/bytedcli-daily-card-handler.js';

const roots: string[] = [], stores: BytedcliDailyStore[] = [];
afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  stores.splice(0).forEach(store => store.close());
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
function fixture() {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-19T01:00:00Z'));
  const root = mkdtempSync(join(tmpdir(), 'daily-adversarial-')); roots.push(root);
  const store = new BytedcliDailyStore(root); stores.push(store);
  const current = store.settings('cli_fixture');
  store.saveSettings('cli_fixture', { ...DEFAULT_BYTEDCLI_DAILY_SETTINGS, enabled: true, ownerUnionId: 'on_owner', allowWrite: true }, current.revision);
  let snapshot: DailyPolicySnapshot = { revision: 'config-A', registry: createBytedcliRegistrySeed(), mixed: true };
  const rows: BytedcliInvocationView[] = [{ schema: 'botmux.bytedcli-invocation.v1', phase: 'result', botAppId: 'cli_fixture',
    sessionId: 'session-A', requestId: 'request-A', invocationId: 'invocation-A', timestamp: '2026-12-18T10:00:00Z',
    startedAt: '2026-12-18T10:00:00Z', command: ['codebase', 'mr', 'create', '--repo', 'demo/service', '--title', 'fixture'],
    operationId: 'codebase.mr.create', effect: 'write', executionIdentity: 'actor', executionMode: 'mixed', success: false,
    errorCode: 'actor_auth_required' }];
  const apply = vi.fn<BytedcliDailyRuntimeDeps['apply']>(async (target, expected, guard) => {
    guard(); if (snapshot.revision !== expected) throw new Error('config_changed');
    snapshot = { ...snapshot, botPolicy: target, revision: 'config-applied' };
  });
  const send = vi.fn<BytedcliDailyRuntimeDeps['send']>(async (_owner, _report, page, _uuid, guard) => { guard(); return `om_${page}`; });
  const deps: BytedcliDailyRuntimeDeps = { botAppId: 'cli_fixture', store, scan: () => rows, policy: () => snapshot,
    apply, send, scenario: () => ({ text: '历史输入' }), ownerStatus: () => 'valid', resolveOwner: async unionId => ({ unionId, openId: 'ou_owner' }) };
  const runtime = new BytedcliDailyRuntime(deps);
  const input = (): DailyCardSubmission => {
    const report = store.reports('cli_fixture')[0];
    return { action: 'apply', reportId: report.id, revision: report.revision, nonce: report.nonce, page: 0,
      messageId: 'om_0', operatorOpenId: 'ou_owner', formValue: { [`c_${report.items[0].id}`]: true } };
  };
  return { root, store, rows, runtime, input, apply, send, deps, snapshot: () => snapshot,
    setSnapshot: (value: DailyPolicySnapshot) => { snapshot = value; },
    editSettings: (change: Partial<typeof DEFAULT_BYTEDCLI_DAILY_SETTINGS>) => {
      const current = store.settings('cli_fixture');
      return store.saveSettings('cli_fixture', { ...current.settings, ...change }, current.revision);
    } };
}

describe('daily approval durable adversarial sequences', () => {
  it.each(['pause', 'owner'] as const)('rejects %s during the owner lookup before approval is persisted', async change => {
    const f = fixture(); await f.runtime.tick(); const gate = deferred(), entered = deferred();
    f.deps.resolveOwner = async unionId => { entered.release(); await gate.promise; return { unionId, openId: 'ou_owner' }; };
    const submission = f.runtime.submit(f.input()); void submission.catch(() => {});
    await entered.promise; f.editSettings(change === 'pause' ? { enabled: false } : { ownerUnionId: 'on_replacement' });
    gate.release(); await expect(submission).rejects.toThrow('daily_card_expired'); expect(f.apply).not.toHaveBeenCalled(); expect(f.store.approvals('cli_fixture')).toHaveLength(0);
  });

  it.each(['pause', 'owner', 'config'] as const)('checks %s again after a slow writer and before commit', async change => {
    const f = fixture(), gate = deferred(), entered = deferred(); let committed = false;
    f.deps.apply = vi.fn(async (target, expected, guard) => {
      entered.release(); await gate.promise; guard();
      if (f.snapshot().revision !== expected) throw new Error('config_changed');
      f.setSnapshot({ ...f.snapshot(), botPolicy: target, revision: 'config-applied' }); committed = true;
    });
    await f.runtime.tick(); const submission = f.runtime.submit(f.input()); await entered.promise;
    await vi.advanceTimersByTimeAsync(65_000);
    if (change === 'config') f.setSnapshot({ ...f.snapshot(), revision: 'config-human' });
    else f.editSettings(change === 'pause' ? { enabled: false } : { ownerUnionId: 'on_replacement' });
    gate.release(); expect((await submission).approval?.state).toBe('conflicted'); expect(committed).toBe(false);
    expect(f.snapshot().botPolicy).toBeUndefined();
  });

  it('rejects forwarded cards and a mismatched union identity through the real callback handler', async () => {
    const f = fixture(); await f.runtime.tick(); const report = f.store.reports('cli_fixture')[0];
    const callback = (messageId: string) => handleBytedcliDailyCardAction({ operator: { open_id: 'ou_owner' },
      context: { open_message_id: messageId }, action: { value: { action: 'bytedcli_daily_apply', report: report.id,
        revision: report.revision, nonce: report.nonce, page: '0' }, form_value: { [`c_${report.items[0].id}`]: true } } }, f.runtime);
    expect((await callback('om_forwarded')).toast?.type).toBe('warning');
    f.deps.resolveOwner = async () => ({ openId: 'ou_owner', unionId: 'on_other' });
    expect((await callback('om_0')).toast?.type).toBe('warning');
    expect(f.apply).not.toHaveBeenCalled(); expect(f.store.approvals('cli_fixture')).toHaveLength(0);
  });

  it('requires actual readback when a writer resolves without a durable change', async () => {
    const f = fixture(); f.deps.apply = vi.fn(async (_target, _expected, guard) => { guard(); });
    await f.runtime.tick(); const result = await f.runtime.submit(f.input());
    expect(result.approval).toMatchObject({ state: 'failed', error: 'daily_readback_failed' });
    expect(f.snapshot().botPolicy).toBeUndefined();
  });

  it.each(['pause', 'owner', 'config'] as const)('does not replay an applying intent after an intervening human %s edit', async change => {
    const f = fixture(); await f.runtime.tick(); const input = f.input(), save = f.store.saveApproval.bind(f.store);
    let armed = true;
    vi.spyOn(f.store, 'saveApproval').mockImplementation(approval => { save(approval); if (armed && approval.state === 'applying') { armed = false; throw new Error('intent_ack_lost'); } });
    await expect(f.runtime.submit(input)).rejects.toThrow('intent_ack_lost');
    expect(f.store.approvals('cli_fixture')[0].state).toBe('applying'); expect(f.apply).not.toHaveBeenCalled();
    if (change === 'config') f.setSnapshot({ ...f.snapshot(), revision: 'config-human' });
    else f.editSettings(change === 'pause' ? { enabled: false } : { ownerUnionId: 'on_replacement' });
    await new BytedcliDailyRuntime(f.deps).tick();
    expect(f.store.approvals('cli_fixture')[0].state).toBe('conflicted'); expect(f.apply).not.toHaveBeenCalled();
    expect(f.snapshot().botPolicy).toBeUndefined();
  });

  it('does not overwrite a human policy after a successful write loses its settlement acknowledgement', async () => {
    const f = fixture(); await f.runtime.tick(); const save = f.store.saveApproval.bind(f.store); let armed = true;
    vi.spyOn(f.store, 'saveApproval').mockImplementation(approval => { if (armed && approval.state === 'applied') throw new Error('settlement_io_failure'); save(approval); });
    await expect(f.runtime.submit(f.input())).rejects.toThrow('settlement_io_failure');
    expect(f.store.approvals('cli_fixture')[0].state).toBe('applying'); expect(f.apply).toHaveBeenCalledTimes(1);
    const human = { ...f.snapshot().botPolicy!, rules: { 'codebase.mr.create': 'deny' as const } };
    f.setSnapshot({ ...f.snapshot(), revision: 'config-human', botPolicy: human }); armed = false;
    await new BytedcliDailyRuntime(f.deps).tick();
    expect(f.snapshot().botPolicy).toEqual(human); expect(f.apply).toHaveBeenCalledTimes(1);
    expect(f.store.approvals('cli_fixture')[0].state).toBe('conflicted');
  });

  it('recovers sending without replay after transport and outcome persistence both fail', async () => {
    const f = fixture(), delivery = f.store.delivery.bind(f.store); let armed = true;
    f.deps.send = vi.fn(async (_owner, _report, _page, _uuid, guard) => { guard(); throw new Error('send_outcome_unknown'); });
    vi.spyOn(f.store, 'delivery').mockImplementation((report, next) => { if (armed && next.state === 'unknown') throw new Error('delivery_db_failure'); delivery(report, next); });
    await expect(f.runtime.tick()).rejects.toThrow('delivery_db_failure');
    const report = f.store.reports('cli_fixture')[0]; expect(f.store.deliveries(report)[0].state).toBe('sending'); armed = false;
    await new BytedcliDailyRuntime(f.deps).tick(); expect(f.store.deliveries(report)[0].state).toBe('unknown');
    expect(f.deps.send).toHaveBeenCalledTimes(1);
  });

  it('renews a slow approval lease across periodic ticks and rejects competing callbacks', async () => {
    const f = fixture(), gate = deferred(), entered = deferred();
    f.deps.apply = vi.fn(async (target, expected, guard) => {
      entered.release(); await gate.promise; guard();
      if (f.snapshot().revision !== expected) throw new Error('config_changed');
      f.setSnapshot({ ...f.snapshot(), botPolicy: target, revision: 'config-applied' });
    });
    await f.runtime.tick(); const input = f.input(), submission = f.runtime.submit(input); await entered.promise;
    const peer = new BytedcliDailyStore(f.root); stores.push(peer);
    await vi.advanceTimersByTimeAsync(95_000);
    await f.runtime.tick();
    await expect(new BytedcliDailyRuntime({ ...f.deps, store: peer }).tick()).rejects.toThrow('daily_busy');
    await expect(f.runtime.submit(input)).rejects.toThrow('daily_busy');
    expect(f.deps.apply).toHaveBeenCalledTimes(1); expect(f.send).toHaveBeenCalledTimes(1);
    gate.release(); expect((await submission).approval?.state).toBe('applied');
    expect((await f.runtime.submit(input)).approval?.state).toBe('applied'); expect(f.deps.apply).toHaveBeenCalledTimes(1);
  });

  it('keeps a regenerated delivery intact when an expired lease holder returns late', async () => {
    const f = fixture(), gate = deferred(), entered = deferred();
    f.deps.send = vi.fn(async (_owner, _report, _page, _uuid, guard) => { entered.release(); await gate.promise; guard(); return 'om_old'; });
    vi.spyOn(f.store, 'renew').mockReturnValue(false);
    const first = f.runtime.tick(); void first.catch(() => {}); await entered.promise;
    const old = f.store.reports('cli_fixture')[0]; await vi.advanceTimersByTimeAsync(31_000);
    const peer = new BytedcliDailyStore(f.root); stores.push(peer); peer.request('cli_fixture', old.date);
    const send = vi.fn<BytedcliDailyRuntimeDeps['send']>(async (_owner, _report, _page, _uuid, guard) => { guard(); return 'om_new'; });
    await new BytedcliDailyRuntime({ ...f.deps, store: peer, send }).tick();
    const latest = peer.reports('cli_fixture')[0]; expect(latest.nonce).not.toBe(old.nonce);
    expect(peer.deliveries(latest)[0]).toMatchObject({ state: 'sent', messageId: 'om_new' });
    gate.release(); await expect(first).rejects.toThrow('daily_lease_lost');
    expect(peer.deliveries(latest)[0]).toMatchObject({ state: 'sent', messageId: 'om_new' });
  });

  it('automatically revises an earlier report when a cross-day late result arrives', async () => {
    const f = fixture(); f.rows[0] = { ...f.rows[0], phase: 'intent', success: null };
    await f.runtime.tick(); const original = f.store.reports('cli_fixture')[0]; expect(original.unknown).toBe(1);
    await vi.advanceTimersByTimeAsync(86_400_000);
    f.rows[0] = { ...f.rows[0], phase: 'result', success: false, timestamp: '2026-12-20T01:00:00Z' };
    await f.runtime.tick(); expect(f.store.rows('cli_fixture', original.date)[0].success).toBe(false);
    expect(f.store.report(original.id)).toMatchObject({ failures: 1, unknown: 0 });
  });

  it('recovers a historical correction after ingest commits but report persistence fails', async () => {
    const f = fixture(); f.rows[0] = { ...f.rows[0], phase: 'intent', success: null };
    await f.runtime.tick(); const original = f.store.reports('cli_fixture')[0];
    await vi.advanceTimersByTimeAsync(86_400_000);
    f.rows[0] = { ...f.rows[0], phase: 'result', success: false, timestamp: '2026-12-20T01:00:00Z' };
    const save = f.store.saveReport.bind(f.store); let armed = true;
    vi.spyOn(f.store, 'saveReport').mockImplementation((report, resend) => {
      if (armed) { armed = false; throw new Error('report_db_failure'); } return save(report, resend);
    });
    await expect(f.runtime.tick()).rejects.toThrow('report_db_failure');
    expect(f.store.rows('cli_fixture', original.date)[0].success).toBe(false);
    await new BytedcliDailyRuntime(f.deps).tick();
    expect(f.store.report(original.id)).toMatchObject({ failures: 1, unknown: 0 });
  });

  it('resumes a saved historical correction when delivery of the current report aborts the tick', async () => {
    const f = fixture(); f.rows[0] = { ...f.rows[0], phase: 'intent', success: null };
    await f.runtime.tick(); const original = f.store.reports('cli_fixture')[0];
    await vi.advanceTimersByTimeAsync(86_400_000);
    f.rows[0] = { ...f.rows[0], phase: 'result', success: false, timestamp: '2026-12-20T01:00:00Z' };
    f.deps.send = vi.fn(async (_owner, report, _page, _uuid, guard) => {
      guard(); if (report.date === '2026-12-19') throw new Error('current_send_unknown'); return 'om_corrected';
    });
    await expect(f.runtime.tick()).rejects.toThrow('current_send_unknown');
    const corrected = f.store.report(original.id)!; expect(corrected).toMatchObject({ failures: 1, unknown: 0 });
    expect(f.store.deliveries(corrected)).toHaveLength(0);
    await new BytedcliDailyRuntime(f.deps).tick();
    expect(f.store.deliveries(corrected)[0]).toMatchObject({ state: 'sent', messageId: 'om_corrected' });
  });

  it('leaves a visible ignored approval or no dismissal when the second durable write fails', async () => {
    const f = fixture(); await f.runtime.tick(); const report = f.store.reports('cli_fixture')[0];
    vi.spyOn(f.store, 'saveApproval').mockImplementation(() => { throw new Error('approval_db_failure'); });
    await expect(f.runtime.submit({ ...f.input(), action: 'ignore' })).rejects.toThrow('approval_db_failure');
    const approvals = f.store.approvals('cli_fixture');
    expect(!f.store.dismissed('cli_fixture', report.items[0].id, Date.now()) || approvals.some(a => a.state === 'ignored')).toBe(true);
  });

  it('uses the real host policy writer CAS and preserves another human edit', async () => {
    const f = fixture(), home = mkdtempSync(join(tmpdir(), 'daily-host-cas-')); roots.push(home);
    vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home);
    const path = join(home, 'bots.json');
    const bots = [{ larkAppId: 'cli_fixture', larkAppSecret: 'secret', allowedUsers: ['ou_owner'], triggerUserAuth: {
      enabled: true, capabilities: ['bytecloud'], bytecloudExecution: 'read-machine-write-actor' } }];
    writeFileSync(path, JSON.stringify(bots), { mode: 0o600 }); vi.stubEnv('BOTS_CONFIG', path);
    const policy = createBytedcliDailyPolicy('cli_fixture', path), snapshot = policy.read();
    const target = { schema: 'botmux.bytedcli-operation-policy.v2' as const, cliVersion: snapshot.registry.cliVersion,
      catalogVersion: snapshot.registry.catalogVersion, rules: { 'codebase.mr.create': 'machine' as const }, customCommands: [] };
    let reads = 0;
    await expect(policy.apply(target, snapshot.revision, () => {
      if (++reads === 2) { const latest = JSON.parse(readFileSync(path, 'utf8')); latest[0].allowedUsers.push('ou_human'); writeFileSync(path, JSON.stringify(latest)); }
    })).rejects.toThrow('config_changed');
    const latest = JSON.parse(readFileSync(path, 'utf8')); expect(latest[0].allowedUsers).toContain('ou_human');
    expect(latest[0].triggerUserAuth.bytedcliOperationPolicy).toBeUndefined(); expect(f.apply).not.toHaveBeenCalled();
    await policy.apply(target, policy.read().revision, () => {});
    expect(policy.read().botPolicy?.rules).toEqual({ 'codebase.mr.create': 'machine' });
    expect(JSON.parse(readFileSync(path, 'utf8'))[0].allowedUsers).toEqual(['ou_owner', 'ou_human']);
  });
});

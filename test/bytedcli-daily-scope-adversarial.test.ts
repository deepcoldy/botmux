import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BytedcliDailyStore } from '../src/services/bytedcli-daily-store.js';
import { BytedcliDailyRuntime, type BytedcliDailyRuntimeDeps, type DailyCardSubmission } from '../src/services/bytedcli-daily-runtime.js';
import { createBytedcliDailyPolicy, dailyTargetPolicy } from '../src/services/bytedcli-daily-policy.js';
import { DEFAULT_BYTEDCLI_DAILY_SETTINGS, dailyCommandCandidate, dailyDigest, type BytedcliDailySettings } from '../src/core/bytedcli-daily-report.js';
import { createBytedcliRegistrySeed } from '../src/core/bytedcli-registry-seed.js';
import { parseBytedcliOperationPolicy, resolveBytedcliOperationRule, type BytedcliOperationPolicy } from '../src/core/bytedcli-operation-policy-config.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { bytedcliFallbackOperationId } from '../src/core/bytedcli-fallback-operation.js';
import { withBytedcliRegistrySync } from '../src/core/bytedcli-registry-context.js';
import type { BytedcliCustomCommandRule } from '../src/core/bytedcli-command-declaration.js';
import type { BytedcliInvocationView } from '../src/core/bytedcli-invocation-audit.js';

// Mutation probes load an isolated bundle; normal runs use the production runtime.
const mutant = process.env.BOTMUX_SCOPE_MUTANT_RUNTIME ? await import(process.env.BOTMUX_SCOPE_MUTANT_RUNTIME) : undefined;
const Runtime: typeof BytedcliDailyRuntime = mutant?.BytedcliDailyRuntime ?? BytedcliDailyRuntime;
const candidate: typeof dailyCommandCandidate = mutant?.dailyCommandCandidate ?? dailyCommandCandidate;
const roots: string[] = [], stores: BytedcliDailyStore[] = [];
afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  stores.splice(0).forEach(store => store.close());
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});
const conditional: BytedcliCustomCommandRule = { path: ['service', 'inspect'], rule: 'actor',
  parameters: { flags: [{ name: '--dry-run', type: 'boolean' }], positionals: [] },
  effect: { default: 'write', rules: [{ flag: '--dry-run', equals: 'true', effect: 'read' }] } };
const observedRead = ['--site', 'cn', 'service', 'inspect', '--dry-run'];
const builtinRead = ['--site', 'cn', 'codebase', 'repo', 'get', '--repo', 'demo/service'];
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
function fixture(options: { declarations?: readonly BytedcliCustomCommandRule[]; rules?: BytedcliOperationPolicy['rules'];
  globalDeclarations?: readonly BytedcliCustomCommandRule[]; globalRules?: BytedcliOperationPolicy['rules'];
  settings?: Partial<BytedcliDailySettings>; command?: readonly string[]; operationId?: string; effect?: 'read' | 'write' | 'unknown' } = {}) {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-19T01:00:00Z'));
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'daily-scope-'))); roots.push(home);
  vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home);
  const configRoot = join(home, '.botmux'); mkdirSync(configRoot, { mode: 0o700 });
  const botsPath = join(configRoot, 'bots.json'); vi.stubEnv('BOTS_CONFIG', botsPath);
  const registry = createBytedcliRegistrySeed();
  const makePolicy = (declarations: readonly BytedcliCustomCommandRule[], rules: BytedcliOperationPolicy['rules'] = {}) =>
    withBytedcliRegistrySync(registry, () => parseBytedcliOperationPolicy({ schema: 'botmux.bytedcli-operation-policy.v2',
      cliVersion: registry.cliVersion, catalogVersion: registry.catalogVersion, customCommands: declarations, rules })!);
  const initial = makePolicy(options.declarations ?? [conditional], options.rules);
  writeFileSync(botsPath, JSON.stringify([{ larkAppId: 'cli_fixture', larkAppSecret: 'fixture-secret',
    triggerUserAuth: { enabled: true, capabilities: ['bytecloud'], bytecloudExecution: 'read-machine-write-actor', bytedcliOperationPolicy: initial } },
  { larkAppId: 'cli_other', larkAppSecret: 'other-fixture', cliId: 'claude', preserve: true }]), { mode: 0o600 });
  if (options.globalDeclarations || options.globalRules) {
    const policyRoot = join(configRoot, 'host-authority', 'bytedcli-broker', 'policy'); mkdirSync(policyRoot, { recursive: true, mode: 0o700 });
    writeFileSync(join(policyRoot, 'operation-policy.json'), JSON.stringify(makePolicy(options.globalDeclarations ?? [], options.globalRules)), { mode: 0o600 });
  }
  const policy = createBytedcliDailyPolicy('cli_fixture', botsPath);
  const root = join(home, 'daily'); const store = new BytedcliDailyStore(root); stores.push(store);
  const settings = store.settings('cli_fixture'); store.saveSettings('cli_fixture', { ...DEFAULT_BYTEDCLI_DAILY_SETTINGS,
    enabled: true, ownerUnionId: 'on_owner', ...options.settings }, settings.revision);
  const command = options.command ?? observedRead;
  const rows: BytedcliInvocationView[] = [{ schema: 'botmux.bytedcli-invocation.v1', phase: 'result', botAppId: 'cli_fixture',
    sessionId: 'session-scope', requestId: 'request-scope', invocationId: 'invocation-scope', timestamp: '2026-12-18T10:00:00Z',
    command, operationId: options.operationId ?? bytedcliFallbackOperationId(command), effect: options.effect ?? 'read',
    executionIdentity: 'none', executionMode: 'mixed', success: false, errorCode: 'actor_auth_required' }];
  const apply = vi.fn<BytedcliDailyRuntimeDeps['apply']>(policy.apply);
  const send = vi.fn<BytedcliDailyRuntimeDeps['send']>(async (_owner, _report, page, _uuid, guard) => { guard(); return `om_scope_${page}`; });
  const deps: BytedcliDailyRuntimeDeps = { botAppId: 'cli_fixture', store, scan: () => rows, policy: policy.read, apply, send,
    scenario: () => ({ text: '审查服务状态' }), ownerStatus: () => 'valid', resolveOwner: async unionId => ({ unionId, openId: 'ou_owner' }) };
  const runtime = new Runtime(deps);
  const input = (): DailyCardSubmission => {
    const report = store.reports('cli_fixture')[0];
    return { action: 'apply', reportId: report.id, revision: report.revision, nonce: report.nonce, page: 0,
      messageId: 'om_scope_0', operatorOpenId: 'ou_owner', formValue: { [`c_${report.items[0].id}`]: true } };
  };
  const effective = (argv: readonly string[]) => {
    const current = policy.read();
    return withBytedcliRegistrySync(current.registry, () => {
      const declarations = [...current.globalPolicy?.customCommands ?? [], ...current.botPolicy?.customCommands ?? []];
      const operation = parseBytedcliOperation(argv, undefined, declarations);
      return { operation, identity: resolveBytedcliOperationRule(operation.id, current.globalPolicy, current.botPolicy, operation.argv).identity };
    });
  };
  return { home, root, store, policy, runtime, deps, apply, send, rows, input, effective, botsPath, initial };
}
async function blocked(f: ReturnType<typeof fixture>) {
  await f.runtime.tick();
  expect(f.store.reports('cli_fixture')[0].items[0].change).toBeUndefined();
  await expect(f.runtime.submit(f.input())).rejects.toThrow(/candidate_not_authorized|invalid_daily_selection/);
  expect(f.apply).not.toHaveBeenCalled(); expect(f.policy.read().botPolicy).toEqual(f.initial);
  expect(f.store.approvals('cli_fixture')).toHaveLength(0);
}

describe('daily owner approval scopes and durable interference', () => {
  it('does not grant a conditional leaf write branch from a failed dry-run without write approval', async () => {
    const f = fixture(); expect(f.effective(observedRead)).toMatchObject({ operation: { effect: 'read' }, identity: 'actor' });
    await blocked(f);
  });
  it('changes the whole conditional leaf identity while retaining every parameter and effect after explicit write approval', async () => {
    const f = fixture({ settings: { allowWrite: true } }); await f.runtime.tick();
    expect((await f.runtime.submit(f.input())).approval?.state).toBe('applied');
    expect(f.policy.read().botPolicy?.customCommands).toEqual([{ ...conditional, rule: 'machine' }]);
    expect(f.effective(observedRead)).toMatchObject({ operation: { effect: 'read' }, identity: 'machine' });
    expect(f.effective(['service', 'inspect'])).toMatchObject({ operation: { effect: 'write' }, identity: 'machine' });
    expect(() => f.effective(['service', 'inspect', '--undeclared'])).toThrow();
    expect(JSON.parse(readFileSync(f.botsPath, 'utf8'))[1]).toMatchObject({ cliId: 'claude', preserve: true });
  });
  it.each(['read', 'write', 'unknown'] as const)('registers an explicitly authorized %s leaf while preserving its closed schema', async effect => {
    const leaf: BytedcliCustomCommandRule = { path: ['service', 'inspect'], rule: 'actor', effect,
      parameters: { flags: [{ name: '--count', type: 'integer', min: 1, max: 3, required: true }], positionals: [] } };
    const f = fixture({ declarations: [leaf], command: ['--site', 'cn', 'service', 'inspect', '--count', '2'],
      settings: { allowWrite: effect === 'write', allowUnknown: effect === 'unknown' } });
    await f.runtime.tick(); expect((await f.runtime.submit(f.input())).approval?.state).toBe('applied');
    expect(f.policy.read().botPolicy?.customCommands).toEqual([{ ...leaf, rule: 'machine' }]);
    expect(f.effective(['service', 'inspect', '--count', '2'])).toMatchObject({ operation: { effect }, identity: 'machine' });
    expect(() => f.effective(['service', 'inspect', '--count', '4'])).toThrow();
    expect(() => f.effective(['service', 'inspect'])).toThrow();
  });
  it('chooses the restrictive leaf while preserving the intersection of parent and leaf parameter constraints', async () => {
    const parent: BytedcliCustomCommandRule = { path: ['service'], rule: 'machine', effect: 'read', parameters: {
      flags: [{ name: '--environment', type: 'string', choices: ['dev', 'prod'], required: true }],
      positionals: [{ name: 'action', type: 'string', choices: ['inspect'], required: true }] } };
    const leaf: BytedcliCustomCommandRule = { path: ['service', 'inspect'], rule: 'actor', effect: 'read', parameters: {
      flags: [{ name: '--environment', type: 'string', choices: ['prod'], required: true }], positionals: [] } };
    const f = fixture({ declarations: [parent, leaf], command: ['--site', 'cn', 'service', 'inspect', '--environment', 'prod'] });
    await f.runtime.tick(); expect((await f.runtime.submit(f.input())).approval?.state).toBe('applied');
    expect(f.policy.read().botPolicy?.customCommands).toEqual([parent, { ...leaf, rule: 'machine' }]);
    expect(f.effective(['service', 'inspect', '--environment', 'prod']).identity).toBe('machine');
    expect(() => f.effective(['service', 'inspect', '--environment', 'dev'])).toThrow();
    expect(() => f.effective(['service', 'remove', '--environment', 'prod'])).toThrow();
  });
  it.each(['actor', 'deny'] as const)('does not remove an overlapping Bot %s ancestor while changing a leaf', async rule => {
    const f = fixture({ declarations: [{ path: ['service'], rule, effect: 'unknown' }, conditional],
      settings: { allowWrite: true, allowUnknown: true } }); await blocked(f);
  });
  it('requires unknown approval for a parameter override that has no declared effect even if the catalog and observed call say read', async () => {
    const f = fixture({ declarations: [{ path: ['codebase', 'repo', 'get'], rule: 'machine',
      parameters: { flags: [{ name: '--repo', type: 'string', required: true }], positionals: [] } }],
    rules: { 'codebase.repo.get': 'actor' }, command: builtinRead, operationId: 'codebase.repo.get', settings: { allowWrite: true } });
    // The host rejects this migration shape before delivery. The parsed policy
    // projection additionally checks the candidate boundary for legacy callers.
    await expect(f.runtime.tick()).rejects.toThrow('ambiguous_command_declaration');
    expect(f.send).not.toHaveBeenCalled(); expect(f.apply).not.toHaveBeenCalled();
    expect(candidate(f.rows[0], 'cli_fixture', { revision: 'legacy-projection', mixed: true,
      registry: createBytedcliRegistrySeed(), botPolicy: f.initial }, f.store.settings('cli_fixture').settings).change).toBeUndefined();
  });
  it('does not use an observed read as proof for a wholly custom schema without a declared effect', async () => {
    const f = fixture({ declarations: [{ path: conditional.path, rule: 'actor', parameters: conditional.parameters }],
      settings: { allowWrite: true } }); await blocked(f);
  });
  it('requires write approval when a known read directory leaf is upgraded to write by its declaration', async () => {
    const f = fixture({ declarations: [{ path: ['codebase', 'repo', 'get'], rule: 'machine', effect: 'write',
      parameters: { flags: [{ name: '--repo', type: 'string', required: true }], positionals: [] } }],
    rules: { 'codebase.repo.get': 'actor' }, command: builtinRead, operationId: 'codebase.repo.get' });
    await expect(f.runtime.tick()).rejects.toThrow('ambiguous_command_declaration');
    expect(f.send).not.toHaveBeenCalled(); expect(f.apply).not.toHaveBeenCalled();
    expect(candidate(f.rows[0], 'cli_fixture', { revision: 'legacy-projection', mixed: true,
      registry: createBytedcliRegistrySeed(), botPolicy: f.initial }, f.store.settings('cli_fixture').settings).change).toBeUndefined();
  });
  it.each([{ allowUnknown: true }, { allowWrite: true }])('requires both authorizations when a declared write floor intersects an unknown schema (%j)', async settings => {
    const parent: BytedcliCustomCommandRule = { path: ['service'], rule: 'machine', effect: 'unknown' };
    const f = fixture({ declarations: [parent, conditional], settings }); await blocked(f);
  });
  it('does not settle a no-op ancestor as an applied registration while the conditional leaf remains actor', async () => {
    const parent: BytedcliCustomCommandRule = { path: ['service'], rule: 'machine', effect: 'unknown' };
    const f = fixture({ declarations: [parent, conditional], settings: { allowWrite: true, allowUnknown: true } });
    await f.runtime.tick();
    expect(f.store.reports('cli_fixture')[0].items[0]).toMatchObject({ path: conditional.path,
      change: { declaration: { path: conditional.path } } });
    const result = await f.runtime.submit(f.input());
    expect(result.approval?.state).toBe('applied'); expect(f.effective(observedRead).identity).toBe('machine');
    expect(f.policy.read().botPolicy?.customCommands).toEqual([parent, { ...conditional, rule: 'machine' }]);
    expect(f.apply).toHaveBeenCalledTimes(1);
  });
  it.each([true, false])('does not upgrade a sibling write when registering an observed read through a shared ancestor (read leaf declared: %s)', async readLeafDeclared => {
    const parent: BytedcliCustomCommandRule = { path: ['service'], rule: 'actor', effect: 'read',
      parameters: { flags: [], positionals: [{ name: 'action', type: 'string', required: true, choices: ['inspect', 'remove'] }] } };
    const read: BytedcliCustomCommandRule = { path: ['service', 'inspect'], rule: 'machine', effect: 'read',
      parameters: { flags: [], positionals: [] } };
    const write: BytedcliCustomCommandRule = { path: ['service', 'remove'], rule: 'machine', effect: 'write',
      parameters: { flags: [], positionals: [] } };
    const f = fixture({ declarations: [parent, ...(readLeafDeclared ? [read] : []), write], command: ['--site', 'cn', 'service', 'inspect'] });
    expect(f.effective(['service', 'inspect'])).toMatchObject({ operation: { effect: 'read' }, identity: 'actor' });
    expect(f.effective(['service', 'remove'])).toMatchObject({ operation: { effect: 'write' }, identity: 'actor' });
    await f.runtime.tick();
    const result = await f.runtime.submit(f.input()).catch(() => undefined);
    expect(f.effective(['service', 'remove']).identity).toBe('actor');
    if (result?.approval?.state === 'applied') expect(f.effective(['service', 'inspect']).identity).toBe('machine');
  });
  it('retains catalog write floors when an approved legacy parent would cover native descendants', async () => {
    const parent: BytedcliCustomCommandRule = { path: ['codebase'], rule: 'actor', effect: 'unknown' };
    const f = fixture({ declarations: [parent], command: ['--site', 'cn', 'codebase', 'inspect'], settings: { allowUnknown: true } });
    await blocked(f);
    expect(f.effective(['codebase', 'mr', 'create', '--repo', 'demo/service', '--title', 'fixture', '--head', 'feature', '--base', 'master']).identity).toBe('actor');
  });
  it('requires unknown approval for an undeclared-effect descendant anywhere in the changed parent scope', async () => {
    const parent: BytedcliCustomCommandRule = { path: ['service'], rule: 'actor', effect: 'read',
      parameters: { flags: [], positionals: [{ name: 'action', type: 'string', required: true, choices: ['inspect', 'remove'] }] } };
    const child: BytedcliCustomCommandRule = { path: ['service', 'remove'], rule: 'machine' };
    const f = fixture({ declarations: [parent, child], command: ['--site', 'cn', 'service', 'inspect'], settings: { allowWrite: true } });
    await blocked(f);
  });
  it.each(['actor', 'deny'] as const)('retains a restricted %s descendant after registering the shared parent with all effects authorized', async rule => {
    const parent: BytedcliCustomCommandRule = { path: ['service'], rule: 'actor', effect: 'read',
      parameters: { flags: [], positionals: [{ name: 'action', type: 'string', required: true, choices: ['inspect', 'remove'] }] } };
    const child: BytedcliCustomCommandRule = { path: ['service', 'remove'], rule, effect: 'write', parameters: { flags: [], positionals: [] } };
    const f = fixture({ declarations: [parent, child], command: ['--site', 'cn', 'service', 'inspect'], settings: { allowWrite: true, allowUnknown: true } });
    await f.runtime.tick(); const result = await f.runtime.submit(f.input());
    expect(result.approval?.state).toBe('applied'); expect(f.effective(['service', 'inspect']).identity).toBe('machine');
    expect(f.policy.read().botPolicy?.customCommands?.find(d => d.path.join(' ') === 'service remove')?.rule).toBe(rule);
    const current = f.policy.read();
    withBytedcliRegistrySync(current.registry, () => expect(resolveBytedcliOperationRule(bytedcliFallbackOperationId(['--site', 'cn', 'service', 'remove']),
      current.globalPolicy, current.botPolicy, ['--site', 'cn', 'service', 'remove'])).toMatchObject(rule === 'deny' ? { enabled: false } : { enabled: true, identity: 'actor' }));
  });
  it.each(['actor', 'deny'] as const)('preserves the host %s descendant when a shared Bot parent is authorized', async rule => {
    const parent: BytedcliCustomCommandRule = { path: ['service'], rule: 'actor', effect: 'read',
      parameters: { flags: [], positionals: [{ name: 'action', type: 'string', required: true, choices: ['inspect', 'remove'] }] } };
    const child: BytedcliCustomCommandRule = { path: ['service', 'remove'], rule, effect: 'write', parameters: { flags: [], positionals: [] } };
    const f = fixture({ declarations: [parent], globalDeclarations: [child], command: ['--site', 'cn', 'service', 'inspect'],
      settings: { allowWrite: true, allowUnknown: true } });
    await f.runtime.tick(); expect((await f.runtime.submit(f.input())).approval?.state).toBe('applied');
    const current = f.policy.read(); expect(current.globalPolicy?.customCommands).toEqual([child]);
    withBytedcliRegistrySync(current.registry, () => expect(resolveBytedcliOperationRule(bytedcliFallbackOperationId(['--site', 'cn', 'service', 'remove']),
      current.globalPolicy, current.botPolicy, ['--site', 'cn', 'service', 'remove'])).toMatchObject(rule === 'deny' ? { enabled: false } : { enabled: true, identity: 'actor' }));
  });
  it.each(['actor', 'deny'] as const)('retains host %s restrictions despite both effect approvals', async rule => {
    const f = fixture({ globalDeclarations: [{ ...conditional, rule }], settings: { allowWrite: true, allowUnknown: true } }); await blocked(f);
  });
  it.each(['pause', 'owner'] as const)('rejects a pending write after a human changes %s inside the wait window', async kind => {
    const f = fixture({ settings: { allowWrite: true } }), entered = deferred(), gate = deferred();
    f.deps.apply = vi.fn(async (target, revision, guard) => { entered.release(); await gate.promise; await f.policy.apply(target, revision, guard); });
    await f.runtime.tick(); const submission = f.runtime.submit(f.input()); void submission.catch(() => {}); await entered.promise;
    await vi.advanceTimersByTimeAsync(95_000); await f.runtime.tick();
    const latest = f.store.settings('cli_fixture'); f.store.saveSettings('cli_fixture', { ...latest.settings,
      ...(kind === 'pause' ? { enabled: false } : { ownerUnionId: 'on_changed' }) }, latest.revision);
    gate.release(); expect((await submission).approval?.state).toBe('conflicted');
    expect(f.policy.read().botPolicy).toEqual(f.initial);
    expect(f.store.approvals('cli_fixture')).toHaveLength(1);
    await new Runtime(f.deps).tick(); expect(f.policy.read().botPolicy).toEqual(f.initial);
  });
  it('recovers a completed configuration write after settlement persistence fails and owner pauses before restart', async () => {
    const f = fixture({ settings: { allowWrite: true } }); await f.runtime.tick();
    const save = f.store.saveApproval.bind(f.store); let armed = true;
    vi.spyOn(f.store, 'saveApproval').mockImplementation(approval => { if (armed && approval.state === 'applied') throw new Error('scope_settlement_io'); save(approval); });
    await expect(f.runtime.submit(f.input())).rejects.toThrow('scope_settlement_io');
    expect(f.store.approvals('cli_fixture')[0].state).toBe('applying');
    expect(f.effective(['service', 'inspect']).identity).toBe('machine');
    const settings = f.store.settings('cli_fixture'); f.store.saveSettings('cli_fixture', { ...settings.settings, enabled: false }, settings.revision);
    armed = false; await new Runtime(f.deps).tick();
    expect(f.store.approvals('cli_fixture')[0].state).toBe('applied'); expect(f.apply).toHaveBeenCalledTimes(1);
  });
  it('revalidates an uncommitted legacy applying record against the full current authorization scope on restart', async () => {
    const parent: BytedcliCustomCommandRule = { path: ['service'], rule: 'actor', effect: 'read',
      parameters: { flags: [], positionals: [{ name: 'action', type: 'string', required: true, choices: ['inspect', 'remove'] }] } };
    const child: BytedcliCustomCommandRule = { path: ['service', 'remove'], rule: 'machine', effect: 'write', parameters: { flags: [], positionals: [] } };
    const f = fixture({ declarations: [parent, child], command: ['--site', 'cn', 'service', 'inspect'] });
    await f.runtime.tick(); const { nonce: _nonce, revision: _revision, ...body } = f.store.reports('cli_fixture')[0];
    // Durable shape produced by the previous observed-call-only scope: applying
    // reached SQLite, then the process stopped before the configuration write.
    const old = f.store.saveReport({ ...body, items: body.items.map(item => ({ ...item, path: parent.path, effect: 'read' as const,
      blockedReason: undefined, change: { declaration: { ...parent, rule: 'machine' as const } } })) });
    const selected = [old.items[0].id], id = dailyDigest([old.id, old.nonce, 'apply', selected]);
    f.store.saveApproval({ id, reportId: old.id, reportRevision: old.revision, botAppId: 'cli_fixture', ownerUnionId: 'on_owner',
      selected, action: 'apply', state: 'applying', expectedRevision: old.configRevision, settingsRevision: old.settingsRevision,
      targetPolicy: dailyTargetPolicy(f.policy.read(), old.items), createdAt: Date.now() });
    await new Runtime(f.deps).tick();
    expect(f.effective(['service', 'remove']).identity).toBe('actor');
    expect(f.store.approval(id)?.state).not.toBe('applied'); expect(f.apply).not.toHaveBeenCalled();
  });
  it('does not mistake a legacy no-op applying target for a completed leaf registration', async () => {
    const parent: BytedcliCustomCommandRule = { path: ['service'], rule: 'machine', effect: 'unknown' };
    const f = fixture({ declarations: [parent, conditional], settings: { allowWrite: true, allowUnknown: true } });
    await f.runtime.tick(); const { nonce: _nonce, revision: _revision, ...body } = f.store.reports('cli_fixture')[0];
    const old = f.store.saveReport({ ...body, items: body.items.map(item => ({ ...item, path: parent.path, effect: 'unknown' as const,
      blockedReason: undefined, change: { declaration: parent } })) });
    const selected = [old.items[0].id], id = dailyDigest([old.id, old.nonce, 'apply', selected]);
    f.store.saveApproval({ id, reportId: old.id, reportRevision: old.revision, botAppId: 'cli_fixture', ownerUnionId: 'on_owner',
      selected, action: 'apply', state: 'applying', expectedRevision: old.configRevision, settingsRevision: old.settingsRevision,
      targetPolicy: dailyTargetPolicy(f.policy.read(), old.items), createdAt: Date.now() });
    await new Runtime(f.deps).tick();
    if (f.store.approval(id)?.state === 'applied') expect(f.effective(observedRead).identity).toBe('machine');
    expect(f.apply).not.toHaveBeenCalled();
  });
  it('preserves a human command edit after a partial settlement and never restores its prior target', async () => {
    const f = fixture({ settings: { allowWrite: true } }); await f.runtime.tick();
    const save = f.store.saveApproval.bind(f.store); let armed = true;
    vi.spyOn(f.store, 'saveApproval').mockImplementation(approval => { if (armed && approval.state === 'applied') throw new Error('scope_settlement_io'); save(approval); });
    await expect(f.runtime.submit(f.input())).rejects.toThrow('scope_settlement_io');
    const bots = JSON.parse(readFileSync(f.botsPath, 'utf8')); bots[0].triggerUserAuth.bytedcliOperationPolicy.customCommands[0].rule = 'deny';
    writeFileSync(f.botsPath, JSON.stringify(bots), { mode: 0o600 }); armed = false;
    await new Runtime(f.deps).tick(); expect(f.store.approvals('cli_fixture')[0].state).toBe('conflicted');
    expect(f.policy.read().botPolicy?.customCommands?.[0].rule).toBe('deny'); expect(f.apply).toHaveBeenCalledTimes(1);
  });
  it('renews a long approval through periodic ticks and makes repeated callbacks reuse one durable result', async () => {
    const f = fixture({ settings: { allowWrite: true } }), entered = deferred(), gate = deferred();
    f.deps.apply = vi.fn(async (target, revision, guard) => { entered.release(); await gate.promise; await f.policy.apply(target, revision, guard); });
    await f.runtime.tick(); const input = f.input(), submission = f.runtime.submit(input); void submission.catch(() => {}); await entered.promise;
    const peer = new BytedcliDailyStore(f.root); stores.push(peer);
    await vi.advanceTimersByTimeAsync(95_000); await f.runtime.tick();
    await expect(new Runtime({ ...f.deps, store: peer }).submit(input)).rejects.toThrow('daily_busy');
    await expect(f.runtime.submit(input)).rejects.toThrow('daily_busy');
    gate.release(); expect((await submission).approval?.state).toBe('applied');
    expect((await new Runtime({ ...f.deps, store: peer }).submit(input)).approval?.state).toBe('applied');
    expect(f.deps.apply).toHaveBeenCalledTimes(1); expect(f.send).toHaveBeenCalledTimes(1); expect(peer.approvals('cli_fixture')).toHaveLength(1);
  });
});

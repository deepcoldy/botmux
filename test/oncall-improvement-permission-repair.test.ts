import { expect, it, vi } from 'vitest';
import type { BotConfig } from '../src/bot-registry.js';
import { repairOncallPermissions } from '../src/services/oncall-improvement/permission-repair.js';
import type { AuthorizationDiagnostics } from '../src/services/oncall-improvement/authorization-diagnostics.js';
import type { OncallSelfImprovementConfig } from '../src/services/oncall-improvement/policy.js';

const bot = { larkAppId: 'cli_fixture' } as BotConfig;
const settings: OncallSelfImprovementConfig = { enabled: true, time: '18:00', timezone: 'UTC', teamRole: true, skillPaths: [], analyzer: { kind: 'isolated-cli' } };
const identity = { userId: 'owner', tenantId: 'tenant', userName: 'Owner', tenantName: 'Fixture' };
const missingScope = 'im:message.group_msg';
const diagnostics: AuthorizationDiagnostics = {
  appPermissions: { status: 'missing', scopes: [{ scope: missingScope, status: 'missing', name: { zh: '群消息', en: 'Group messages' }, url: null }] },
  userPermissions: { status: 'granted', scopes: [] },
  redirect: { status: 'unknown', url: null, settingsUrl: null }, publication: { status: 'published' },
};
function fixture(commitStatuses: number[] = [2]) {
  let committed = false;
  let postCommitReads = 0;
  const visible = { isAll: 0, members: ['ou_owner'], departments: ['dept_public'], groups: ['oc_release'] };
  const blocked = { isAll: 0, members: ['ou_blocked'], departments: [], groups: [] };
  const postJsonIdempotent = vi.fn(async (path: string): Promise<unknown> => {
    if (path.includes('/app_version/list/')) return { code: 0, data: { versions: [
      { versionId: 'old', appVersion: '1.0.0', versionStatus: 2 },
      ...(committed ? [{ versionId: 'new', appVersion: '1.0.1', versionStatus: commitStatuses[Math.min(postCommitReads++, commitStatuses.length - 1)] }] : []),
    ] } };
    if (path.includes('/visible/online/')) return { data: { whiteList: visible, blackList: blocked } };
    if (path.includes('/scope/all/')) return { data: { userScopeList: [{ name: missingScope, id: 'target' }, { name: 'im:chat:read', id: 'unrelated' }], appScopeList: [{ name: missingScope, id: 'tenant-target' }] } };
    throw Error('Unexpected read');
  });
  const postJson = vi.fn(async (path: string, _body?: unknown): Promise<unknown> => {
    if (path.includes('/app_version/create/')) return { data: { versionId: 'new' } };
    if (path.includes('/publish/commit/')) committed = true;
    return { code: 0 };
  });
  const deps: NonNullable<Parameters<typeof repairOncallPermissions>[1]> = {
    diagnose: vi.fn(async () => diagnostics),
    inspect: vi.fn(async () => ({ ok: true, identity, sessionFile: 'fixture', source: 'botmux_cache' })),
    open: vi.fn(async () => ({ ok: true, identity, client: { apiOrigin: 'https://example.invalid', postJson, postJsonIdempotent, postForm: vi.fn() } })),
    lock: async (_id, work) => work(),
    reviewSettleDelaysMs: [0, 0],
  };
  return { deps, postJson, visible, blocked, postCommitReads: () => postCommitReads };
}

it('adds only the diagnosed tenant history permission, retains visibility, and confirms the published version', async () => {
  const f = fixture();
  expect(await repairOncallPermissions({ bot, settings, current: () => true }, f.deps)).toEqual({ ok: true, state: 'published' });
  expect(f.postJson.mock.calls.map(([path]) => path)).toEqual([
    '/developers/v1/scope/update/cli_fixture', '/developers/v1/app_version/create/cli_fixture', '/developers/v1/publish/commit/cli_fixture/new',
  ]);
  expect(f.postJson.mock.calls[0]?.[1]).toMatchObject({ operation: 'add', appScopeIDs: ['tenant-target'], userScopeIDs: [] });
  expect(f.postJson.mock.calls[1]?.[1]).toMatchObject({ visibleSuggest: f.visible, blackVisibleSuggest: f.blocked });
});

it('repairs tenant history and minimal expansion user scopes in their own buckets', async () => {
  const f = fixture();
  const expandedDiagnostics: AuthorizationDiagnostics = {
    ...diagnostics,
    userPermissions: { status: 'missing', scopes: [
      { scope: 'im:chat:read', status: 'missing', name: { zh: '群列表', en: 'Chat list' }, url: null },
    ] },
    redirect: { status: 'configured', url: 'http://127.0.0.1:9768/callback', settingsUrl: null },
  };
  f.deps.diagnose = vi.fn(async () => expandedDiagnostics);
  const expanded = { ...settings, expansion: { kind: 'all' as const } };
  expect(await repairOncallPermissions({ bot, settings: expanded, current: () => true }, f.deps)).toEqual({ ok: true, state: 'published' });
  expect(f.postJson.mock.calls[0]?.[1]).toMatchObject({
    operation: 'add', appScopeIDs: ['tenant-target'], userScopeIDs: ['unrelated'],
  });
  expect(JSON.stringify(f.postJson.mock.calls)).not.toContain('get_as_user');
});

it('keeps a pending approval distinct from success and writes nothing with an expired or declined session', async () => {
  const underApproval = fixture([1]);
  expect(await repairOncallPermissions({ bot, settings, current: () => true }, underApproval.deps)).toMatchObject({ ok: false, reason: 'pending_approval' });
  expect(underApproval.postCommitReads()).toBe(3);
  const f = fixture();
  f.deps.inspect = vi.fn(async () => ({ ok: false, reason: 'invalid_session', message: 'mock expired', sessionFile: 'fixture' }));
  expect(await repairOncallPermissions({ bot, settings, current: () => true }, f.deps)).toMatchObject({ ok: false, reason: 'session_required' });
  expect(f.postJson).not.toHaveBeenCalled();
  expect(f.deps.open).not.toHaveBeenCalled();
});

it('waits for an initially pending automatic publication to settle', async () => {
  const f = fixture([1, 1, 2]);
  expect(await repairOncallPermissions({ bot, settings, current: () => true }, f.deps)).toEqual({ ok: true, state: 'published' });
  expect(f.postCommitReads()).toBe(3);
  expect(f.postJson.mock.calls.filter(([path]) => path.includes('/publish/commit/'))).toHaveLength(1);
});

it('stops before another read if the configuration changes during publication', async () => {
  const f = fixture([1, 2]);
  await expect(repairOncallPermissions({ bot, settings, current: () => f.postCommitReads() === 0 }, f.deps))
    .rejects.toThrow('configuration_changed');
  expect(f.postCommitReads()).toBe(1);
});

it('refuses platform-only credential policy before opening the console and returns the brand-specific manual URL', async () => {
  const f = fixture();
  const platformBot: BotConfig = { ...bot, brand: 'lark',
    triggerUserAuth: { enabled: true, tools: ['lark-cli'], credentialSource: 'platform' } };
  expect(await repairOncallPermissions({ bot: platformBot, settings, current: () => true }, f.deps)).toEqual({
    ok: false, reason: 'platform_only', manualUrl: 'https://open.larksuite.com/app/cli_fixture/auth?token_type=tenant',
  });
  expect(f.deps.diagnose).not.toHaveBeenCalled();
  expect(f.deps.inspect).not.toHaveBeenCalled();
  expect(f.deps.open).not.toHaveBeenCalled();
  expect(f.postJson).not.toHaveBeenCalled();
});

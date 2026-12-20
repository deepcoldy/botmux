import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { BotConfig } from '../src/bot-registry.js';
import { createOncallImprovementRuntime } from '../src/services/oncall-improvement/runtime.js';
import type { OncallSelfImprovementConfig } from '../src/services/oncall-improvement/policy.js';

// Kimi R2 阻断 1 的回归：首次配置（无已保存 oncallSelfImprovement）下，草稿补权 / 授权的
// 变更围栏必须覆盖 defaultOncall 的启停与工作目录。用 mock 的 repair 模块复刻真实
// repairOncallPermissions 的围栏契约（每次写前调 current()，失效即抛 configuration_changed），
// 围栏本身在 runtime 的 draftAuthority/current 闭包里，是本测试要钉住的行为。
vi.mock('../src/services/oncall-improvement/permission-repair.js', () => ({
  repairOncallPermissions: vi.fn(),
}));

import { repairOncallPermissions } from '../src/services/oncall-improvement/permission-repair.js';

const repairMock = vi.mocked(repairOncallPermissions);

const appId = 'cli_fence';
const owner = 'ou_owner';
const now = 1_760_000_000_000;
const draft: OncallSelfImprovementConfig = {
  enabled: false, time: '18:00', timezone: 'UTC', teamRole: true, skillPaths: [],
  playbookSkillName: 'oncall-playbook', analyzer: { kind: 'isolated-cli' },
};

let dataDir = '';
let bot: BotConfig;
let runtime: ReturnType<typeof createOncallImprovementRuntime>;

function createRuntime(
  credential?: () => Promise<unknown>,
  exchangeCallback?: (url: string, opts?: { expectedAppId?: string }) => Promise<{ message: string; warning?: string } | null>,
) {
  dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-draft-fence-')));
  bot = {
    larkAppId: appId, larkAppSecret: 'fixture-secret', brand: 'feishu',
    defaultOncall: { enabled: true, workingDir: dataDir, since: now },
    // 关键：首次配置场景，没有已保存的自我改进配置
    oncallSelfImprovement: undefined,
  } as BotConfig;
  runtime = createOncallImprovementRuntime(appId, dataDir, {
    bot: () => bot, owner: () => owner, groups: () => ['oc_fixture'], sessions: () => [], now: () => now,
    credential: credential ?? (async () => ({ readiness: { state: 'user_authorization_required', source: 'local', checkedAt: now } })),
    ...(exchangeCallback ? { exchangeCallback } : {}),
    diagnostics: async () => ({
      appPermissions: { status: 'granted', scopes: [] },
      userPermissions: { status: 'granted', scopes: [] },
      redirect: { status: 'configured', url: 'http://127.0.0.1:9768/callback', settingsUrl: null },
      publication: { status: 'published' },
    }),
    collect: async () => ({ coverage: { chatsRead: 0, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false }, evidence: [] }),
    analyzer: () => ({ analyze: async () => '[]' }),
    notify: async () => 'om_fixture',
  });
  return { bot, runtime };
}

afterEach(() => {
  runtime?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  repairMock.mockReset();
  vi.clearAllMocks();
});

it('首次补权在 scope 写入后被中途关闭 Oncall 时中止并抛 configuration_changed', async () => {
  const { runtime: rt } = createRuntime();
  repairMock.mockImplementation(async ({ current }: { current: () => boolean }) => {
    // 复刻 Kimi 探针序列：scope/update 成功后 owner 在页面关闭 Oncall
    bot.defaultOncall!.enabled = false;
    if (!current()) throw new Error('configuration_changed');
    return { ok: true, state: 'published' };
  });
  await expect(rt.repairPermissions(draft)).rejects.toThrow('configuration_changed');
});

it('首次补权在工作目录被中途更换时中止', async () => {
  const { runtime: rt } = createRuntime();
  repairMock.mockImplementation(async ({ current }: { current: () => boolean }) => {
    bot.defaultOncall!.workingDir = join(dataDir, 'another-workdir');
    if (!current()) throw new Error('configuration_changed');
    return { ok: true, state: 'published' };
  });
  await expect(rt.repairPermissions(draft)).rejects.toThrow('configuration_changed');
});

it('首次授权的草稿检查期间关闭 Oncall 时不返回 OAuth URL', async () => {
  const { runtime: rt } = createRuntime(async () => {
    bot.defaultOncall!.enabled = false;
    return { readiness: { state: 'user_authorization_required', source: 'local', checkedAt: now } };
  });
  await expect(rt.authorizeDraft(draft)).rejects.toThrow('configuration_changed');
});

it('配置未变化时首次补权正常返回修复结果（正对照）', async () => {
  const { runtime: rt } = createRuntime();
  repairMock.mockImplementation(async ({ current }: { current: () => boolean }) => {
    expect(current()).toBe(true);
    return { ok: true, state: 'published' };
  });
  const result = await rt.repairPermissions(draft);
  expect(result).toMatchObject({ ok: true, state: 'published' });
});

it('completeAuthorization 校验回调 URL、透传 expectedAppId 并在兑换成功后复查草稿就绪态', async () => {
  const exchange = vi.fn(async () => ({ message: '✅ 授权成功' }));
  const { runtime: rt } = createRuntime(
    async () => ({ readiness: { state: 'ready', source: 'local', checkedAt: now } }),
    exchange,
  );
  await expect(rt.completeAuthorization('https://example.test/not-loopback', draft)).rejects.toThrow('invalid_callback_url');
  const callbackUrl = 'http://127.0.0.1:9768/callback?code=abc&state=123';
  const result = await rt.completeAuthorization(callbackUrl, draft);
  expect(exchange).toHaveBeenCalledWith(callbackUrl, { expectedAppId: appId });
  expect(result).toMatchObject({ ok: true, readiness: { state: 'ready', source: 'local' }, canAuthorize: false });
});

it.each(['localhost', '[::1]'])('completeAuthorization accepts the %s loopback callback offered by the Dashboard', async host => {
  const exchange = vi.fn(async () => ({ message: '✅ 授权成功' }));
  const { runtime: rt } = createRuntime(
    async () => ({ readiness: { state: 'ready', source: 'local', checkedAt: now } }),
    exchange,
  );
  const callbackUrl = `http://${host}:9768/callback?code=abc&state=123`;
  const result = await rt.completeAuthorization(callbackUrl, draft);
  expect(result.ok).toBe(true);
  expect(exchange).toHaveBeenCalledWith(callbackUrl, { expectedAppId: appId });
});

it('completeAuthorization 在本机回环刚抢先消费 state 时，若复查已就绪仍返回成功且不带过期报错', async () => {
  const { runtime: rt } = createRuntime(
    async () => ({ readiness: { state: 'ready', source: 'local', checkedAt: now } }),
    async () => ({ message: '❌ 授权失败：state 不匹配或已过期，请重新发起授权' }),
  );
  const result = await rt.completeAuthorization('http://127.0.0.1:9768/callback?code=abc&state=123', draft);
  expect(result.ok).toBe(true);
  expect(result.readiness.state).toBe('ready');
  expect(result.message).toBeUndefined();
});

it('completeAuthorization 在兑换期间关闭 Oncall 时中止并抛 configuration_changed', async () => {
  const { runtime: rt } = createRuntime(undefined, async () => {
    bot.defaultOncall!.enabled = false;
    return { message: '✅ 授权成功' };
  });
  await expect(rt.completeAuthorization('http://127.0.0.1:9768/callback?code=abc&state=123', draft))
    .rejects.toThrow('configuration_changed');
});

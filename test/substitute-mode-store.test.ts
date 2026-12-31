import { isCodexAppCliId } from '../src/adapters/cli/types.js';
import { promises as fsp, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient {
    opts: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) {
      this.opts = opts;
    }
  }
  return { Client: FakeClient };
});

import { loadDaemonFunction } from './helpers/daemon-function-harness.js';
import * as registry from '../src/bot-registry.js';
import { setDurableConfigCoordinator } from '../src/services/durable-config-mutation.js';
import type { DurableConfigCoordinator } from '../src/services/durable-config-coordinator.js';
import * as store from '../src/services/substitute-mode-store.js';
import { migratePersonalSubstitute } from '../src/services/personal-substitute-migration.js';
import { composeEffectiveSubstituteMode } from '../src/core/personal-substitute-runtime.js';
import { readGlobalConfig, writePersonalSubstituteConfig } from '../src/global-config.js';

async function freshModules() {
  registry.__testOnly_resetBotRegistry();
  return { registry, store };
}

describe('substitute-mode store', () => {
  let configPath: string;

  beforeEach(() => {
    registry.__testOnly_resetBotRegistry();
    const dir = mkdtempSync(join(tmpdir(), 'botmux-substitute-mode-'));
    configPath = join(dir, 'bots.json');
    vi.stubEnv('BOTS_CONFIG', configPath);
  });

  afterEach(() => {
    registry.__testOnly_resetBotRegistry();
    vi.unstubAllEnvs();
  });

  function writeConfig(entry: Record<string, unknown> = {}) {
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'app_default',
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      ...entry,
    }], null, 2), 'utf-8');
  }

  function readConfig(): any {
    return JSON.parse(readFileSync(configPath, 'utf-8'))[0];
  }

  it('persists substituteMode and syncs in-memory config', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.updateBotSubstituteMode('app_default', {
      enabled: true,
      disclosure: 'none',
      targets: [
        { userId: 'u_alice', name: 'Alice' },
        { openId: 'ou_bob', email: 'bob@example.com' },
      ],
    });

    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.substituteMode).toEqual({
        enabled: true,
        disclosure: 'none',
        targets: [
          { userId: 'u_alice', name: 'Alice' },
          { openId: 'ou_bob', email: 'bob@example.com' },
        ],
      });
    }
    expect(readConfig().substituteMode).toEqual(registry.getBot('app_default').config.substituteMode);
  });

  it('strips retired topic keys while preserving future fields in the locked raw block', async () => {
    writeConfig({
      substituteMode: {
        enabled: false, targets: [{ openId: 'ou_existing' }],
        topicGroups: { malformed: true }, topicActiveSessionTrigger: ['malformed'],
        futureNested: { keep: true },
      },
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const result = await store.updateBotSubstituteMode('app_default', {
      enabled: true, targets: [{ openId: 'ou_new' }],
    });
    expect(result.ok).toBe(true);
    const saved = readConfig().substituteMode;
    expect(saved).toMatchObject({ enabled: true, targets: [{ openId: 'ou_new' }] });
    expect(saved.futureNested).toEqual({ keep: true });
    expect(saved).not.toHaveProperty('topicGroups');
    expect(saved).not.toHaveProperty('topicActiveSessionTrigger');
  });

  it('persists owner delivery, read-only policy and signature across a reload', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    const result = await store.updateBotSubstituteMode('app_default', {
      enabled: true,
      targets: [{ openId: 'ou_owner' }],
      replyAsOwner: true,
      readOnlyTools: true,
      ownerSendSignature: '  — owner\r\n',
    });
    expect(result).toMatchObject({ ok: true, substituteMode: {
      replyAsOwner: true, readOnlyTools: true, ownerSendSignature: '— owner',
    } });
    expect(readConfig().substituteMode).toMatchObject({
      replyAsOwner: true, readOnlyTools: true, ownerSendSignature: '— owner',
    });
    registry.__testOnly_resetBotRegistry();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    expect(registry.getBot('app_default').config.substituteMode).toMatchObject({
      replyAsOwner: true, readOnlyTools: true, ownerSendSignature: '— owner',
    });
  });

  it('persists Codex App read-only mode and rejects ordinary Codex or an unsupported CLI', async () => {
    writeConfig({ cliId: 'codex-app' });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    const result = await store.updateBotSubstituteMode('app_default', {
      enabled: true, targets: [{ openId: 'ou_owner' }], readOnlyTools: true,
    });
    expect(result).toMatchObject({ ok: true });
    expect(readConfig().substituteMode).toMatchObject({ readOnlyTools: true });

    writeConfig({ cliId: 'codex' });
    registry.__testOnly_resetBotRegistry();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    const codexRejected = await store.updateBotSubstituteMode('app_default', {
      enabled: true, targets: [{ openId: 'ou_owner' }], readOnlyTools: true,
    });
    expect(codexRejected).toEqual({ ok: false, reason: 'read_only_cli_unsupported' });

    writeConfig({ cliId: 'opencode' });
    registry.__testOnly_resetBotRegistry();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    const rejected = await store.updateBotSubstituteMode('app_default', {
      enabled: true, targets: [{ openId: 'ou_owner' }], readOnlyTools: true,
    });
    expect(rejected).toEqual({ ok: false, reason: 'read_only_cli_unsupported' });
    expect(readConfig()).not.toHaveProperty('substituteMode');
  });

  it('saves, reloads, edits and clears keywords while preserving the substitute target', async () => {
    writeConfig();
    let { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    const config = { enabled: true, targets: [{ openId: 'ou_sub' }] };
    await store.updateBotSubstituteMode('app_default', { ...config, keywords: [' incident ', '', 'incident'] });
    expect(readConfig().substituteMode.keywords).toEqual(['incident']);

    ({ registry, store } = await freshModules());
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    expect(registry.getBot('app_default').config.substituteMode?.keywords).toEqual(['incident']);
    await store.updateBotSubstituteMode('app_default', { ...config, enabled: false, keywords: ['oncall'] });
    expect(registry.getBot('app_default').config.substituteMode).toMatchObject({ enabled: false, keywords: ['oncall'] });
    await store.updateBotSubstituteMode('app_default', { ...config, keywords: [] });
    expect(readConfig().substituteMode).not.toHaveProperty('keywords');
    expect(registry.getBot('app_default').config.substituteMode?.targets).toEqual(config.targets);
    expect(registry.getBot('app_default').config.substituteMode).not.toHaveProperty('keywords');
  });

  it('persists a disabled config with its targets and reloads it', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.updateBotSubstituteMode('app_default', {
      enabled: false,
      targets: [{ openId: 'ou_bob', name: 'Bob' }],
    });
    expect(r).toEqual({
      ok: true,
      substituteMode: { enabled: false, disclosure: 'prefix', targets: [{ openId: 'ou_bob', name: 'Bob' }] },
    });
    expect(readConfig().substituteMode.enabled).toBe(false);

    // Loader keeps the disabled config (so the dashboard toggle can flip on
    // without re-entering the list) instead of dropping it.
    const reloaded = await freshModules();
    reloaded.registry.loadBotConfigs().forEach(c => reloaded.registry.registerBot(c));
    expect(reloaded.registry.getBot('app_default').config.substituteMode).toEqual({
      enabled: false,
      disclosure: 'prefix',
      targets: [{ openId: 'ou_bob', name: 'Bob' }],
    });
  });

  it('turns substituteMode off by deleting the key', async () => {
    writeConfig({
      substituteMode: {
        enabled: true,
        targets: [{ userId: 'u_alice', name: 'Alice' }],
      },
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.updateBotSubstituteMode('app_default', { enabled: false, targets: [] });

    expect(r).toEqual({ ok: true, substituteMode: null });
    expect(readConfig().substituteMode).toBeUndefined();
    expect(registry.getBot('app_default').config.substituteMode).toBeUndefined();
  });

  it('persists and normalizes allowed chat whitelist', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.updateBotSubstituteMode('app_default', {
      enabled: true,
      disclosure: 'prefix',
      targets: [{ openId: 'ou_alice', name: 'Alice' }],
      chats: ['oc_a', ' oc_b ', '', 'oc_a'],
    });

    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.substituteMode).toMatchObject({
        enabled: true,
        disclosure: 'prefix',
        targets: [{ openId: 'ou_alice', name: 'Alice' }],
        chats: ['oc_a', 'oc_b'],
      });
    }
    expect(registry.getBot('app_default').config.substituteMode?.chats).toEqual(['oc_a', 'oc_b']);
    expect(readConfig().substituteMode.chats).toEqual(['oc_a', 'oc_b']);
  });

  it('persists and normalizes the excludedChats blocklist', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.updateBotSubstituteMode('app_default', {
      enabled: true,
      disclosure: 'prefix',
      targets: [{ openId: 'ou_alice', name: 'Alice' }],
      excludedChats: ['oc_x', ' oc_y ', '', 'oc_x'],
    });

    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.substituteMode).toMatchObject({
        enabled: true,
        targets: [{ openId: 'ou_alice', name: 'Alice' }],
        excludedChats: ['oc_x', 'oc_y'],
      });
    }
    expect(registry.getBot('app_default').config.substituteMode?.excludedChats).toEqual(['oc_x', 'oc_y']);
    expect(readConfig().substituteMode.excludedChats).toEqual(['oc_x', 'oc_y']);
  });

  it('rejects enabled mode without a matchable target', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    // name-only → not even stored → rejected.
    expect(await store.updateBotSubstituteMode('app_default', {
      enabled: true,
      targets: [{ name: 'No id' }],
    })).toEqual({ ok: false, reason: 'targets_required' });

    // email-only target set → rejected (targets_required), nothing persisted.
    // email is preserved only when it rides alongside a matchable id
    // (openId/userId/unionId); on its own it never matches at runtime, so it
    // must not be able to enable a silently-dead mode.
    expect(await store.updateBotSubstituteMode('app_default', {
      enabled: true,
      targets: [{ email: 'ghost@example.com', name: 'Email only' }],
    })).toEqual({ ok: false, reason: 'targets_required' });

    expect(readConfig().substituteMode).toBeUndefined();
  });

  it('ignores removed topic keys on load and strips them on the next save', async () => {
    const legacy = {
      enabled: true,
      targets: [{ openId: 'ou_bob', name: 'Bob' }],
      topicGroups: false,
      topicActiveSessionTrigger: false,
    };
    writeConfig({ substituteMode: legacy });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const loaded = registry.getBot('app_default').config.substituteMode;
    expect(loaded).toEqual({ enabled: true, disclosure: 'prefix', targets: legacy.targets });
    expect(loaded).not.toHaveProperty('topicGroups');
    expect(loaded).not.toHaveProperty('topicActiveSessionTrigger');

    const r = await store.updateBotSubstituteMode('app_default', readConfig().substituteMode);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.substituteMode).not.toHaveProperty('topicGroups');
      expect(r.substituteMode).not.toHaveProperty('topicActiveSessionTrigger');
    }
    expect(readConfig().substituteMode).toEqual({ enabled: true, disclosure: 'prefix', targets: legacy.targets });

    const reloaded = await freshModules();
    reloaded.registry.loadBotConfigs().forEach(c => reloaded.registry.registerBot(c));
    expect(reloaded.registry.getBot('app_default').config.substituteMode)
      .toEqual({ enabled: true, disclosure: 'prefix', targets: legacy.targets });
  });

  it('revokes public history on the current bot even if it re-registers during the write', async () => {
    writeConfig({ cliId: 'codex-app', codexAppPublicConversation: true });
    const reload = () => registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    reload();
    const rename = fsp.rename.bind(fsp);
    const spy = vi.spyOn(fsp, 'rename').mockImplementationOnce(async (from, to) => {
      reload();
      return rename(from, to);
    });
    try {
      const result = await store.updateBotSubstituteMode('app_default', { codexAppPublicConversation: false });
      expect(result.ok).toBe(true);
      expect(readConfig().codexAppPublicConversation).toBeUndefined();
      expect(registry.getBot('app_default').config.codexAppPublicConversation).not.toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps public history revoked if coordination fails after the file commit', async () => {
    writeConfig({ cliId: 'codex-app', codexAppPublicConversation: true });
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    setDurableConfigCoordinator({
      async run({ mutation, path }) {
        await mutation(path);
        throw new Error('post-commit failure');
      },
    } as DurableConfigCoordinator);
    try {
      await expect(store.updateBotSubstituteMode('app_default', { codexAppPublicConversation: false }))
        .rejects.toThrow('post-commit failure');
      expect(readConfig().codexAppPublicConversation).toBeUndefined();
      expect(registry.getBot('app_default').config.codexAppPublicConversation).not.toBe(true);
    } finally {
      setDurableConfigCoordinator(undefined);
    }
  });

  it.each([
    { cliId: 'claude-code' },
    { cliId: 'codex-app', brand: 'lark' },
    { cliId: 'codex-app', provider: 'wecom' },
    { cliId: 'codex-app', apiOnly: true },
  ])('cannot preauthorize public history on an unsupported bot %j', async unsupported => {
    const reload = () => registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    writeConfig({ ...unsupported, codexAppPublicConversation: true });
    reload();
    const save = () => store.updateBotSubstituteMode('app_default', { codexAppPublicConversation: true });
    expect((await save()).ok).toBe(true);
    expect(registry.getBot('app_default').config.codexAppPublicConversation).toBe(false);
    expect(readConfig().codexAppPublicConversation).toBeUndefined();

    writeConfig({ ...readConfig(), cliId: 'codex-app', brand: undefined, provider: undefined, apiOnly: undefined });
    reload();
    const read = loadDaemonFunction('readPublicConversation', {
      isCodexAppCliId,
      getBot: registry.getBot,
      normalizeBrand: () => 'feishu',
      groupContextReadPolicy: () => 'normal',
      getChatRoutingFacts: async () => ({ mode: 'group', external: false }),
      resolveEffectiveSubstituteMode: () => ({ personalSubstitute: { transport: 'platform' } }),
      publicConversation: async (_turn: unknown, allowed: () => Promise<boolean>) =>
        ({ body: await allowed() ? 'history' : '', images: [] }),
    });
    const history = async () => (await read(
      { sender: { sender_type: 'user' }, message: { chat_id: 'oc_chat', message_id: 'om_now' } },
      { larkAppId: 'app_default', chatType: 'group', chatId: 'oc_chat', messageId: 'om_now' },
      'codex-app',
    )).body;
    expect(await history()).toBe('');
    expect((await save()).ok).toBe(true);
    expect(await history()).toBe('history');
  });

  it.each(['disk', 'registry'])('blocks consent while the %s CLI is unsupported', async side => {
    writeConfig({ cliId: side === 'disk' ? 'codex-app' : 'claude-code' });
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    writeConfig({ cliId: side === 'disk' ? 'claude-code' : 'codex-app' });
    await store.updateBotSubstituteMode('app_default', { codexAppPublicConversation: true });
    expect(readConfig().codexAppPublicConversation).toBeUndefined();
    expect(registry.getBot('app_default').config.codexAppPublicConversation).not.toBe(true);
  });

  it('does not carry an unsupported request across a CLI switch while waiting to write', async () => {
    const reload = () => registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    writeConfig({ cliId: 'claude-code' });
    reload();
    setDurableConfigCoordinator({
      async run({ mutation, path }) {
        writeConfig({ cliId: 'codex-app' });
        reload();
        return mutation(path);
      },
    } as DurableConfigCoordinator);
    try {
      const result = await store.updateBotSubstituteMode('app_default', { codexAppPublicConversation: true });
      expect(result.ok).toBe(true);
      expect(readConfig().codexAppPublicConversation).toBeUndefined();
      expect(registry.getBot('app_default').config.codexAppPublicConversation).toBe(false);
    } finally {
      setDurableConfigCoordinator(undefined);
    }
  });

  it('persists explicit public history consent per bot and preserves it across older saves', async () => {
    writeConfig({ cliId: 'codex-app' });
    const load = async () => {
      const { registry } = await freshModules();
      registry.loadBotConfigs().forEach(c => registry.registerBot(c));
      return registry.getBot('app_default').config;
    };
    const current = await load();
    const save = (opts: object) => store.updateBotSubstituteMode('app_default', { enabled: false, targets: [], ...opts });
    expect(current.codexAppPublicConversation).not.toBe(true);
    expect((await save({ codexAppPublicConversation: 'true' })).ok).toBe(false);
    expect(readConfig().codexAppPublicConversation).toBeUndefined();
    expect((await save({ codexAppPublicConversation: true })).ok).toBe(true);
    expect(current.codexAppPublicConversation).toBe(true);
    await save({ substituteTopicSessions: true });
    expect(readConfig().codexAppPublicConversation).toBe(true);
    const reloaded = await load();
    expect(reloaded.codexAppPublicConversation).toBe(true);
    await save({ codexAppPublicConversation: false });
    expect(reloaded.codexAppPublicConversation).not.toBe(true);
    expect(readConfig().codexAppPublicConversation).toBeUndefined();
    expect(readConfig().substituteTopicSessions).toBe(true);
    expect((await load()).codexAppPublicConversation).not.toBe(true);
  });

  it('preserves substitute steer across older clients and clears it independently', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    const mode = { enabled: true, targets: [{ openId: 'ou_bob', name: 'Bob' }] };
    const save = (options: object) => store.updateBotSubstituteMode('app_default', { ...mode, ...options });
    expect(readConfig().codexAppMixedSubstituteSteer).toBeUndefined();
    await save({ codexAppSubstituteSteer: true, codexAppMixedSubstituteSteer: true });
    await save({ substituteTopicSessions: true, substituteIntentPlugin: 'intent-demo' });
    expect(readConfig().codexAppSubstituteSteer).toBe(true);
    expect(registry.getBot('app_default').config.codexAppSubstituteSteer).toBe(true);
    expect(readConfig().codexAppMixedSubstituteSteer).toBe(true);
    await save({ codexAppMixedSubstituteSteer: false });
    expect(readConfig().codexAppMixedSubstituteSteer).toBeUndefined();
    expect(readConfig().codexAppSubstituteSteer).toBe(true);
    await save({ codexAppSubstituteSteer: false });
    expect(readConfig().codexAppSubstituteSteer).toBeUndefined();
    expect(readConfig().substituteTopicSessions).toBe(true);
    expect(readConfig().substituteIntentPlugin).toBe('intent-demo');
  });

  it('persists the intent plugin selection and topic-session switch, and clears them to defaults', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.updateBotSubstituteMode('app_default', {
      enabled: true,
      targets: [{ openId: 'ou_bob', name: 'Bob' }],
      substituteIntentPlugin: 'intent-demo',
      substituteTopicSessions: true,
    });
    expect(r.ok).toBe(true);
    expect(readConfig().substituteIntentPlugin).toBe('intent-demo');
    expect(readConfig().substituteTopicSessions).toBe(true);
    expect(registry.getBot('app_default').config.substituteIntentPlugin).toBe('intent-demo');
    expect(registry.getBot('app_default').config.substituteTopicSessions).toBe(true);

    // 重载后从 bots.json 恢复（证明 Dashboard 载荷链路之外的持久化本身成立）。
    const reloaded = await freshModules();
    reloaded.registry.loadBotConfigs().forEach(c => reloaded.registry.registerBot(c));
    expect(reloaded.registry.getBot('app_default').config.substituteIntentPlugin).toBe('intent-demo');
    expect(reloaded.registry.getBot('app_default').config.substituteTopicSessions).toBe(true);

    // 保存为「不使用插件 / 关闭独立话题」→ 键从配置删除，内存回到缺省。
    const r2 = await reloaded.store.updateBotSubstituteMode('app_default', {
      enabled: true,
      targets: [{ openId: 'ou_bob', name: 'Bob' }],
      substituteIntentPlugin: '   ',
      substituteTopicSessions: false,
    });
    expect(r2.ok).toBe(true);
    expect(readConfig()).not.toHaveProperty('substituteIntentPlugin');
    expect(readConfig()).not.toHaveProperty('substituteTopicSessions');
    expect(reloaded.registry.getBot('app_default').config.substituteIntentPlugin).toBeUndefined();
    expect(reloaded.registry.getBot('app_default').config.substituteTopicSessions).toBeUndefined();
  });

  it('preserves omitted legacy fields from the latest locked block and still allows explicit store cleanup', async () => {
    writeConfig({
      substituteMode: {
        enabled: true, targets: [{ openId: 'ou_owner' }],
        replyAsOwner: true, readOnlyTools: true, ownerSendSignature: '— legacy',
      },
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const saved = await store.updateBotSubstituteMode('app_default', {
      enabled: true, targets: [{ openId: 'ou_owner' }], keywords: ['after'],
    });
    expect(saved).toMatchObject({ ok: true, substituteMode: {
      replyAsOwner: true, readOnlyTools: true, ownerSendSignature: '— legacy', keywords: ['after'],
    } });
    expect(readConfig().substituteMode).toMatchObject({
      replyAsOwner: true, readOnlyTools: true, ownerSendSignature: '— legacy',
    });

    const cleared = await store.updateBotSubstituteMode('app_default', {
      enabled: true, targets: [{ openId: 'ou_owner' }],
      replyAsOwner: false, readOnlyTools: false, ownerSendSignature: '',
    });
    expect(cleared.ok).toBe(true);
    for (const key of ['replyAsOwner', 'readOnlyTools', 'ownerSendSignature']) {
      expect(readConfig().substituteMode).not.toHaveProperty(key);
      expect(registry.getBot('app_default').config.substituteMode).not.toHaveProperty(key);
    }
  });

  it('does not resurrect owner delivery when an old editor saves after migration and global disable', async () => {
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', `${configPath}.global.json`);
    writeConfig({
      larkAppId: 'cli_default',
      substituteMode: {
        enabled: true, targets: [{ openId: 'ou_owner' }],
        replyAsOwner: true, readOnlyTools: true, ownerSendSignature: '— legacy',
      },
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const migrated = await migratePersonalSubstitute({ targetBotAppId: 'cli_default' });
    expect(migrated.failed).toEqual([]);
    expect(readConfig().substituteMode).not.toHaveProperty('replyAsOwner');

    // The new editor omits read-only legacy fields. The locked store must read
    // the post-migration state rather than any props captured before migration.
    const saved = await store.updateBotSubstituteMode('cli_default', {
      enabled: true, targets: [{ openId: 'ou_owner' }], keywords: ['after-migration'],
    });
    expect(saved.ok).toBe(true);
    expect(readConfig().substituteMode).toMatchObject({
      keywords: ['after-migration'], readOnlyTools: true, ownerSendSignature: '— legacy',
    });
    expect(readConfig().substituteMode).not.toHaveProperty('replyAsOwner');

    writePersonalSubstituteConfig({ ...migrated.config, enabled: false });
    const effective = composeEffectiveSubstituteMode(
      'cli_default', readConfig().substituteMode,
      readGlobalConfig({ fresh: true }).personalSubstitute,
      registry.getBot('cli_default').config,
    );
    expect(effective?.replyAsOwner).not.toBe(true);
    expect(effective?.keywords).toEqual(['after-migration']);
  });

  it('rejects a forged intent plugin id instead of persisting it', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.updateBotSubstituteMode('app_default', {
      enabled: true,
      targets: [{ openId: 'ou_bob', name: 'Bob' }],
      substituteIntentPlugin: '../../etc/passwd',
    });
    expect(r).toEqual({ ok: false, reason: 'invalid_substitute_intent_plugin' });
    expect(readConfig()).not.toHaveProperty('substituteIntentPlugin');
    expect(registry.getBot('app_default').config.substituteIntentPlugin).toBeUndefined();
  });
});

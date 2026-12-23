import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient {
    constructor(_opts: Record<string, unknown>) {}
  }
  return { Client: FakeClient };
});

import * as registry from '../src/bot-registry.js';
import * as store from '../src/services/chat-reply-mode-store.js';
import * as events from '../src/core/dashboard-events.js';

async function freshModules() {
  registry.__testOnly_resetBotRegistry();
  return { registry, store, events };
}

describe('chat reply mode store', () => {
  let dir: string;
  let configPath: string;

  beforeEach(() => {
    registry.__testOnly_resetBotRegistry();
    dir = mkdtempSync(join(tmpdir(), 'botmux-chat-reply-mode-'));
    configPath = join(dir, 'bots.json');
    vi.stubEnv('BOTS_CONFIG', configPath);
  });

  afterEach(() => {
    registry.__testOnly_resetBotRegistry();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  function writeConfig(entry: Record<string, unknown> = {}) {
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'app_reply_mode',
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      ...entry,
    }], null, 2));
  }

  function readEntry(): any {
    return JSON.parse(readFileSync(configPath, 'utf-8'))[0];
  }

  it('reports override, default, effective mode, and inheritance source', async () => {
    // Agent default: flat chat; group A explicitly forks a new topic. Every
    // other group inherits flat chat.
    writeConfig({ regularGroupReplyMode: 'chat', chatReplyModes: { oc_pinned: 'new-topic' } });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(config => registry.registerBot(config));

    expect(store.getChatReplyModeState('app_reply_mode', 'oc_pinned')).toEqual({
      override: 'new-topic',
      default: 'chat',
      effective: 'new-topic',
      inherited: false,
    });
    expect(store.getChatReplyModeState('app_reply_mode', 'oc_inherited')).toEqual({
      override: null,
      default: 'chat',
      effective: 'chat',
      inherited: true,
    });
  });

  it('persists an explicit override even when it equals the current bot default', async () => {
    writeConfig(); // default is chat-topic
    const { registry, store, events } = await freshModules();
    registry.loadBotConfigs().forEach(config => registry.registerBot(config));
    const published: unknown[] = [];
    const off = events.dashboardEventBus.subscribe(event => published.push(event));

    const result = await store.setChatReplyMode('app_reply_mode', 'oc_same_as_default', 'chat-topic');
    off();
    expect(result).toMatchObject({
      ok: true,
      mode: 'chat-topic',
      override: 'chat-topic',
      default: 'chat-topic',
      effective: 'chat-topic',
      inherited: false,
    });
    expect(readEntry().chatReplyModes).toEqual({ oc_same_as_default: 'chat-topic' });
    expect(published).toEqual([{
      type: 'groups.reply-policy.changed',
      body: { chatId: 'oc_same_as_default' },
    }]);

    const raw = JSON.parse(readFileSync(configPath, 'utf-8'));
    raw[0].regularGroupReplyMode = 'chat';
    writeFileSync(configPath, JSON.stringify(raw, null, 2));
    const reloaded = await freshModules();
    reloaded.registry.loadBotConfigs().forEach(config => reloaded.registry.registerBot(config));
    expect(reloaded.store.getChatReplyModeState('app_reply_mode', 'oc_same_as_default')).toEqual({
      override: 'chat-topic',
      default: 'chat',
      effective: 'chat-topic',
      inherited: false,
    });
  });

  it('clears only the requested override and restores inheritance idempotently', async () => {
    writeConfig({
      regularGroupReplyMode: 'chat',
      chatReplyModes: { oc_clear: 'new-topic', oc_keep: 'shared' },
    });
    const { registry, store, events } = await freshModules();
    registry.loadBotConfigs().forEach(config => registry.registerBot(config));
    const published: unknown[] = [];
    const off = events.dashboardEventBus.subscribe(event => published.push(event));

    const cleared = await store.clearChatReplyMode('app_reply_mode', 'oc_clear');
    expect(cleared).toEqual({
      ok: true,
      cleared: true,
      override: null,
      default: 'chat',
      effective: 'chat',
      inherited: true,
    });
    expect(readEntry().chatReplyModes).toEqual({ oc_keep: 'shared' });
    expect(registry.getBot('app_reply_mode').config.chatReplyModes).toEqual({ oc_keep: 'shared' });

    const repeated = await store.clearChatReplyMode('app_reply_mode', 'oc_clear');
    off();
    expect(repeated).toMatchObject({ ok: true, cleared: false, inherited: true });
    expect(readEntry().chatReplyModes).toEqual({ oc_keep: 'shared' });
    // 幂等空清除不写盘、不发事件（没有任何策略变化）。
    expect(published).toEqual([
      { type: 'groups.reply-policy.changed', body: { chatId: 'oc_clear' } },
    ]);
  });

  it('canonicalizes legacy aliases and drops invalid siblings before syncing memory', async () => {
    writeConfig({
      regularGroupReplyMode: 'chat',
      chatReplyModes: {
        oc_legacy: 'topic_alias',
        oc_invalid: 'surprise-mode',
      },
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(config => registry.registerBot(config));

    await expect(store.setChatReplyMode('app_reply_mode', 'oc_new', 'new-topic')).resolves.toMatchObject({
      ok: true,
      override: 'new-topic',
      effective: 'new-topic',
    });
    expect(readEntry().chatReplyModes).toEqual({
      oc_legacy: 'shared',
      oc_new: 'new-topic',
    });
    expect(registry.getBot('app_reply_mode').config.chatReplyModes).toEqual({
      oc_legacy: 'shared',
      oc_new: 'new-topic',
    });

    // Clearing a missing key is a no-op on disk, but the in-memory registry is
    // re-synced from the (normalized) disk snapshot, healing external edits.
    const raw = JSON.parse(readFileSync(configPath, 'utf-8'));
    raw[0].chatReplyModes = { oc_legacy: 'topic', oc_bad: false };
    writeFileSync(configPath, JSON.stringify(raw, null, 2));
    await expect(store.clearChatReplyMode('app_reply_mode', 'oc_missing')).resolves.toMatchObject({
      ok: true,
      cleared: false,
      override: null,
      effective: 'chat',
      inherited: true,
    });
    expect(readEntry().chatReplyModes).toEqual({ oc_legacy: 'topic', oc_bad: false });
    expect(registry.getBot('app_reply_mode').config.chatReplyModes).toEqual({ oc_legacy: 'shared' });
  });

  /**
   * withFileLock 在关闭锁句柄前就释放了锁：较早的写可能在较晚的写「落盘 + 同步内存」
   * 之后才恢复。这里在第一次落盘返回前插入延迟来稳定复现这个窗口。
   */
  async function withDelayedFirstPersist() {
    const mods = await freshModules();
    mods.registry.loadBotConfigs().forEach(config => mods.registry.registerBot(config));
    const configStore = await import('../src/services/config-store.js');
    const real = configStore.rmwBotEntry;
    let calls = 0;
    vi.spyOn(configStore, 'rmwBotEntry').mockImplementation(async (...args: Parameters<typeof real>) => {
      const n = calls++;
      const result = await real(...args);
      if (n === 0) await new Promise(resolve => setTimeout(resolve, 40));
      return result;
    });
    return mods;
  }

  it('concurrent overrides on two chats of one bot both survive in memory (not just on disk)', async () => {
    writeConfig({ regularGroupReplyMode: 'chat' });
    const { registry, store } = await withDelayedFirstPersist();

    const [a, b] = await Promise.all([
      store.setChatReplyMode('app_reply_mode', 'oc_a', 'new-topic'),
      store.setChatReplyMode('app_reply_mode', 'oc_b', 'shared'),
    ]);
    expect(a).toMatchObject({ ok: true, override: 'new-topic' });
    expect(b).toMatchObject({ ok: true, override: 'shared' });
    expect(readEntry().chatReplyModes).toEqual({ oc_a: 'new-topic', oc_b: 'shared' });
    expect(registry.getBot('app_reply_mode').config.chatReplyModes).toEqual({ oc_a: 'new-topic', oc_b: 'shared' });
    expect(store.resolveRegularGroupMode('app_reply_mode', 'oc_b')).toBe('shared');
  });

  it('concurrent clear + set on different chats keep memory consistent with disk', async () => {
    writeConfig({ regularGroupReplyMode: 'chat', chatReplyModes: { oc_old: 'new-topic' } });
    const { registry, store } = await withDelayedFirstPersist();

    await Promise.all([
      store.clearChatReplyMode('app_reply_mode', 'oc_old'),
      store.setChatReplyMode('app_reply_mode', 'oc_new', 'chat-topic'),
    ]);
    expect(readEntry().chatReplyModes).toEqual({ oc_new: 'chat-topic' });
    expect(registry.getBot('app_reply_mode').config.chatReplyModes).toEqual({ oc_new: 'chat-topic' });
  });

  it('concurrent writes to the same chat leave memory on the last persisted value', async () => {
    writeConfig({ regularGroupReplyMode: 'chat' });
    const { registry, store } = await withDelayedFirstPersist();

    await Promise.all([
      store.setChatReplyMode('app_reply_mode', 'oc_same', 'new-topic'),
      store.setChatReplyMode('app_reply_mode', 'oc_same', 'shared'),
    ]);
    expect(readEntry().chatReplyModes).toEqual({ oc_same: 'shared' });
    expect(registry.getBot('app_reply_mode').config.chatReplyModes).toEqual({ oc_same: 'shared' });
  });

  it('a failed write does not wedge the per-bot queue', async () => {
    writeConfig({ regularGroupReplyMode: 'chat' });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(config => registry.registerBot(config));
    const configStore = await import('../src/services/config-store.js');
    const real = configStore.rmwBotEntry;
    vi.spyOn(configStore, 'rmwBotEntry')
      .mockRejectedValueOnce(new Error('file-lock timeout'))
      .mockImplementation(real);

    const [first, second] = await Promise.allSettled([
      store.setChatReplyMode('app_reply_mode', 'oc_a', 'new-topic'),
      store.setChatReplyMode('app_reply_mode', 'oc_b', 'shared'),
    ]);
    expect(first.status).toBe('rejected');
    expect(second).toMatchObject({ status: 'fulfilled', value: { ok: true, override: 'shared' } });
    expect(registry.getBot('app_reply_mode').config.chatReplyModes).toEqual({ oc_b: 'shared' });
  });

  describe('resync from an externally edited bots.json publishes invalidation', () => {
    async function loaded(entry: Record<string, unknown>) {
      writeConfig(entry);
      const mods = await freshModules();
      mods.registry.loadBotConfigs().forEach(config => mods.registry.registerBot(config));
      const published: any[] = [];
      const off = mods.events.dashboardEventBus.subscribe(event => published.push(event));
      return { ...mods, published, off };
    }
    function editDisk(chatReplyModes: Record<string, unknown> | undefined) {
      const raw = JSON.parse(readFileSync(configPath, 'utf-8'));
      if (chatReplyModes) raw[0].chatReplyModes = chatReplyModes; else delete raw[0].chatReplyModes;
      writeFileSync(configPath, JSON.stringify(raw, null, 2));
    }

    it('clearing an already-inherited chat still publishes when the resync changes other chats', async () => {
      const { registry, store, published, off } = await loaded({ regularGroupReplyMode: 'chat', chatReplyModes: { oc_keep: 'new-topic' } });
      editDisk({ oc_keep: 'shared', oc_ext: 'chat-topic' });
      const res = await store.clearChatReplyMode('app_reply_mode', 'oc_inherited');
      off();
      expect(res).toMatchObject({ ok: true, cleared: false, inherited: true });
      expect(registry.getBot('app_reply_mode').config.chatReplyModes).toEqual({ oc_keep: 'shared', oc_ext: 'chat-topic' });
      // 整表失效（不只请求的群）：oc_keep / oc_ext 的生效策略都变了
      expect(published).toEqual([{ type: 'groups.reply-policy.changed', body: {} }]);
    });

    it('clearing a chat whose override only lingered in memory publishes for that chat', async () => {
      const { registry, store, published, off } = await loaded({ regularGroupReplyMode: 'chat' });
      registry.getBot('app_reply_mode').config.chatReplyModes = { oc_stale: 'new-topic' };
      const res = await store.clearChatReplyMode('app_reply_mode', 'oc_stale');
      off();
      expect(res).toMatchObject({ ok: true, cleared: false, effective: 'chat', inherited: true });
      expect(registry.getBot('app_reply_mode').config.chatReplyModes).toBeUndefined();
      expect(published).toEqual([{ type: 'groups.reply-policy.changed', body: { chatId: 'oc_stale' } }]);
    });

    it('an idempotent clear with memory already matching disk publishes nothing', async () => {
      const { store, published, off } = await loaded({ regularGroupReplyMode: 'chat', chatReplyModes: { oc_keep: 'new-topic' } });
      await store.clearChatReplyMode('app_reply_mode', 'oc_inherited');
      off();
      expect(published).toEqual([]);
    });

    it('set publishes a whole-table invalidation when the disk snapshot also changed other chats', async () => {
      const { registry, store, published, off } = await loaded({ regularGroupReplyMode: 'chat', chatReplyModes: { oc_keep: 'new-topic' } });
      editDisk(undefined);
      await store.setChatReplyMode('app_reply_mode', 'oc_new', 'shared');
      off();
      expect(registry.getBot('app_reply_mode').config.chatReplyModes).toEqual({ oc_new: 'shared' });
      expect(published).toEqual([{ type: 'groups.reply-policy.changed', body: {} }]);
    });
  });
});

// Another bot's un-@ answer in its own topic, read from its bots.json entry (the
// cross-daemon view used by the managed-subtopic handoff).
describe('peerAnswersTopicWithoutMention', () => {
  const CHAT = 'oc_peer_answers';
  it.each([
    { name: 'bot default always (unset)', cfg: {}, want: false },
    { name: 'bot default topic', cfg: { regularGroupMentionMode: 'topic' }, want: true },
    { name: 'bot default ambient', cfg: { regularGroupMentionMode: 'ambient' }, want: true },
    { name: 'bot default never', cfg: { regularGroupMentionMode: 'never' }, want: true },
    { name: 'per-chat topic over always default', cfg: { chatMentionModes: { [CHAT]: 'topic' } }, want: true },
    { name: 'per-chat always over topic default', cfg: { chatMentionModes: { [CHAT]: 'always' }, regularGroupMentionMode: 'topic' }, want: false },
    { name: 'other chat override does not apply', cfg: { chatMentionModes: { oc_other: 'never' } }, want: false },
    // The signed default may lift 'always' to 'ambient', but it is verified and
    // cached only in the owning bot's own daemon — unreadable from another one.
    { name: 'signed default over always', cfg: { signedChatDefaults: true }, want: 'unknown' },
    { name: 'signed default over topic (answers either way)', cfg: { signedChatDefaults: true, regularGroupMentionMode: 'topic' }, want: true },
    { name: 'per-chat always pins over signed default', cfg: { signedChatDefaults: true, chatMentionModes: { [CHAT]: 'always' } }, want: false },
    { name: 'config missing', cfg: undefined, want: 'unknown' },
  ] as const)('$name → $want', async ({ cfg, want }) => {
    const { peerAnswersTopicWithoutMention } = await import('../src/services/chat-reply-mode-store.js');
    expect(peerAnswersTopicWithoutMention(cfg as Parameters<typeof peerAnswersTopicWithoutMention>[0], CHAT)).toBe(want);
  });
});

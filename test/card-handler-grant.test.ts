/**
 * card-handler 群内授权动作：owner 强闸门 + nonce + 撤回卡/通知/兜底 patch。
 * Run: pnpm vitest run test/card-handler-grant.test.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

const replyMock = vi.fn(async () => 'om_notify');
const deleteMock = vi.fn(async () => true);  // deleteMessage now returns boolean (success)
// 默认：卡片处于话题里（有 thread_id）→ 线程化回复。单测可 mockResolvedValueOnce 改写。
const getMessageDetailMock = vi.fn(async () => ({ items: [{ thread_id: 'omt_thread' }] }));
// 默认所有 open_id 判为「非真人」（bot）→ 全部登记花名册；需要模拟真人用 mockImplementation。
const isHumanMock = vi.fn(async () => false);
const findChatUserMemberMock = vi.fn(async (): Promise<{ openId: string; name?: string } | null> => null);
// 转投私聊的申请卡处置后，回告原会话申请人走 sendMessage（fire-and-forget）。
const sendMock = vi.fn(async () => 'om_sent');
vi.mock('../src/im/lark/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/im/lark/client.js')>();
  return {
    ...actual,
    replyMessage: (...a: any[]) => replyMock(...a),
    deleteMessage: (...a: any[]) => deleteMock(...a),
    getMessageDetail: (...a: any[]) => getMessageDetailMock(...a),
    isHumanOpenId: (...a: any[]) => isHumanMock(...a),
    findChatUserMember: (...a: any[]) => findChatUserMemberMock(...a),
    sendMessage: (...a: any[]) => sendMock(...a),
  };
});

// 拦截 observed 登记（grant 成功后的自动 introduce），断言被授权目标被记进花名册。
const recordObservedMock = vi.fn();
const listObservedMock = vi.fn((): any[] => []);
vi.mock('../src/services/observed-bots-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/observed-bots-store.js')>();
  return {
    ...actual,
    recordObservedBots: (...a: any[]) => recordObservedMock(...a),
    listObservedBots: (...a: any[]) => listObservedMock(...a),
  };
});

let configPath: string;
const deps = { activeSessions: new Map(), sessionReply: vi.fn(async () => 'mid'), lastRepoScan: new Map() } as any;

// 授权成功后，通知卡 / 撤回原卡现在走 fire-and-forget 后台：handleCardAction 先同步返回
// 「已授权」终态卡（in-place patch），避免 callback 等太久或 deleteMessage 竞态 → 飞书 300000。
// 一次宏任务（setTimeout 0）会等整条后台微任务链排空，再断言后台副作用（reply/delete）。
const flushBackground = () => new Promise(resolve => setTimeout(resolve, 0));

// 每次 fresh() 都是一份全新的模块图（≈ 新起一个 daemon 进程）。grant-pending 现在落盘，
// 默认把上一个用例留下的文件一并清掉；keepPersisted 用来模拟「daemon 重启」。
async function fresh(opts: { keepPersisted?: boolean } = {}) {
  vi.resetModules();
  const registry = await import('../src/bot-registry.js');
  const pending = await import('../src/im/lark/grant-pending.js');
  const handler = await import('../src/im/lark/card-handler.js');
  if (!opts.keepPersisted) pending._resetForTest();
  registry.loadBotConfigs().forEach(c => registry.registerBot(c));
  return { registry, pending, handler };
}

function action(a: string, extra: Record<string, any> = {}, openMsgId?: string) {
  const data: any = { operator: { open_id: extra.operator ?? 'ou_owner' }, action: { value: { action: a, target_open_id: 'ou_g', chat_id: 'oc_1', nonce: extra.nonce } } };
  if (openMsgId) data.context = { open_message_id: openMsgId };
  return data;
}

beforeEach(() => {
  replyMock.mockClear(); deleteMock.mockClear(); deleteMock.mockImplementation(async () => true);
  getMessageDetailMock.mockClear(); getMessageDetailMock.mockImplementation(async () => ({ items: [{ thread_id: 'omt_thread' }] }));
  recordObservedMock.mockClear();
  listObservedMock.mockReset().mockReturnValue([]);
  isHumanMock.mockClear(); isHumanMock.mockImplementation(async () => false);
  findChatUserMemberMock.mockReset().mockResolvedValue(null);
  sendMock.mockClear();
  const dir = mkdtempSync(join(tmpdir(), 'botmux-cardgrant-'));
  configPath = join(dir, 'bots.json');
  writeFileSync(configPath, JSON.stringify([{ larkAppId: 'h1', larkAppSecret: 's', cliId: 'claude-code', allowedUsers: ['ou_owner'] }], null, 2));
  process.env.BOTS_CONFIG = configPath;
});
afterEach(() => { delete process.env.BOTS_CONFIG; vi.restoreAllMocks(); });

describe('card-handler grant actions', () => {
  it('non-owner click → owner_only toast, no grant', async () => {
    const { registry, pending, handler } = await fresh();
    const nonce = pending.openPending('h1', 'oc_1', 'ou_g');
    const res = await handler.handleCardAction(action('grant_chat', { operator: 'ou_x', nonce }), deps, 'h1');
    expect(res?.toast?.type).toBe('error');
    expect(registry.getBot('h1').config.chatGrants).toBeUndefined();
  });

  it('card delivered before a daemon restart still grants afterwards and replays the original message', async () => {
    const before = await fresh();
    const messageData = { message: { message_id: 'om_trigger', chat_id: 'oc_1', chat_type: 'group', content: '{"text":"@bot hi"}' }, sender: { sender_id: { open_id: 'ou_g' } } };
    const nonce = before.pending.openPending('h1', 'oc_1', 'ou_g', 3, messageData, 60 * 60 * 1000);
    before.pending.markPendingDelivered('h1', 'oc_1', ['ou_g'], nonce);

    const after = await fresh({ keepPersisted: true });
    const replayGrantedMessage = vi.fn();
    const res = await after.handler.handleCardAction(
      action('grant_chat', { nonce }, 'om_card'),
      { ...deps, replayGrantedMessage },
      'h1',
    );
    expect(res?.toast).toBeUndefined();
    expect(JSON.stringify(res)).toContain('ou_g');
    const cfg = after.registry.getBot('h1').config;
    expect(cfg.chatGrants).toEqual({ oc_1: ['ou_g'] });
    expect(cfg.quotaState?.['chat:oc_1:ou_g']).toEqual({ limit: 3, used: 0 });
    expect(replayGrantedMessage).toHaveBeenCalledWith(messageData, 'h1');
    // 已处置的卡在下一次重启后也不会复活
    const later = await fresh({ keepPersisted: true });
    expect(later.pending.checkNonce('h1', 'oc_1', 'ou_g', nonce)).toBe(false);
  });

  it('deny on a card delivered before a daemon restart works afterwards', async () => {
    const before = await fresh();
    const nonce = before.pending.openPending('h1', 'oc_1', 'ou_g');
    before.pending.markPendingDelivered('h1', 'oc_1', ['ou_g'], nonce);

    const after = await fresh({ keepPersisted: true });
    const res = await after.handler.handleCardAction(action('grant_deny', { nonce }, 'om_card'), deps, 'h1');
    expect(res?.toast).toBeUndefined();
    expect(res?.body?.elements).toBeTruthy();
    expect(after.registry.getBot('h1').config.chatGrants).toBeUndefined();
    const later = await fresh({ keepPersisted: true });
    expect(later.pending.throttleReason('h1', 'oc_1', 'ou_g')).toBe('denied');
  });

  it('grant/deny are refused (card stays actionable) when the handled state cannot be saved', async () => {
    const { registry, pending, handler } = await fresh();
    const nonce = pending.openPending('h1', 'oc_1', 'ou_g');
    pending.markPendingDelivered('h1', 'oc_1', ['ou_g'], nonce);
    // 目标路径被非空目录占住：既写不进也删不掉 → 核销无法落盘
    const path = pending._filePathForTest('h1');
    rmSync(path, { force: true });
    mkdirSync(path);
    writeFileSync(join(path, 'occupied'), '');
    try {
      const unsaved = '授权状态保存失败，本次操作未生效，请稍后重试';
      const deny = await handler.handleCardAction(action('grant_deny', { nonce }, 'om_card'), deps, 'h1');
      expect(deny?.toast).toEqual({ type: 'error', content: unsaved });
      const grant = await handler.handleCardAction(action('grant_chat', { nonce }, 'om_card'), deps, 'h1');
      expect(grant?.toast).toEqual({ type: 'error', content: unsaved });
      expect(registry.getBot('h1').config.chatGrants).toBeUndefined();
      expect(pending.checkNonce('h1', 'oc_1', 'ou_g', nonce)).toBe(true);
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('stale nonce → expired toast, no grant', async () => {
    const { registry, handler } = await fresh();
    const res = await handler.handleCardAction(action('grant_chat', { nonce: 'stale' }), deps, 'h1');
    expect(res?.toast?.type).toBe('error');
    expect(registry.getBot('h1').config.chatGrants).toBeUndefined();
  });

  it('persists duration and free-form quota submitted with the grant button', async () => {
    const { registry, pending, handler } = await fresh();
    const nonce = pending.openPending('h1', 'oc_1', 'ou_g');
    const submitted: any = action('grant_chat', { nonce });
    submitted.action.form_value = {
      grant_duration: String(8 * 60 * 60 * 1000),
      grant_quota: '17',
    };
    const before = Date.now();
    await handler.handleCardAction(submitted, deps, 'h1');
    const cfg = registry.getBot('h1').config;
    expect(cfg.quotaState?.['chat:oc_1:ou_g']).toEqual({ limit: 17, used: 0 });
    const expiresAt = cfg.grantExpiryState?.['chat:oc_1:ou_g']?.expiresAt;
    expect(expiresAt).toBeGreaterThanOrEqual(before + 8 * 60 * 60 * 1000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 8 * 60 * 60 * 1000);
  });

  it('rejects invalid free-form quota without granting access', async () => {
    const { registry, pending, handler } = await fresh();
    const nonce = pending.openPending('h1', 'oc_1', 'ou_g');
    const submitted: any = action('grant_chat', { nonce });
    submitted.action.form_value = {
      grant_duration: String(60 * 60 * 1000),
      grant_quota: 'abc',
    };
    const res = await handler.handleCardAction(submitted, deps, 'h1');
    expect(res?.toast?.type).toBe('error');
    expect(res?.toast?.content).toBe('消息额度请输入 1–1000 的整数，留空表示不限');
    expect(registry.getBot('h1').config.chatGrants).toBeUndefined();
  });

  it('rejects a quota above 1000 with an actionable error', async () => {
    const { registry, pending, handler } = await fresh();
    const nonce = pending.openPending('h1', 'oc_1', 'ou_g');
    const submitted: any = action('grant_chat', { nonce });
    submitted.action.form_value = {
      grant_duration: String(60 * 60 * 1000),
      grant_quota: '10000',
    };
    const res = await handler.handleCardAction(submitted, deps, 'h1');
    expect(res?.toast).toEqual({
      type: 'error',
      content: '消息额度请输入 1–1000 的整数，留空表示不限',
    });
    expect(registry.getBot('h1').config.chatGrants).toBeUndefined();
  });

  it('owner grant_chat WITH card id → 就地 patch 原卡为终态(正文 @ 被授权人)，不发通知卡、不撤回', async () => {
    const { registry, pending, handler } = await fresh();
    const nonce = pending.openPending('h1', 'oc_1', 'ou_g');
    const res = await handler.handleCardAction(action('grant_chat', { nonce }, 'om_card'), deps, 'h1');
    // 就地 patch 的终态卡正文直接 @ 被授权人（一张卡既是结果态又 ping 到 ta）
    expect(res?.body?.elements).toBeTruthy();
    expect(JSON.stringify(res)).toContain('ou_g');
    await flushBackground();
    // 不再单独发通知卡、不再撤回原卡（申晗 2026-07-31：直接在原卡更新即可）
    expect(replyMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
    expect(registry.getBot('h1').config.chatGrants).toEqual({ oc_1: ['ou_g'] });
    expect(pending.checkNonce('h1', 'oc_1', 'ou_g', nonce)).toBe(false);
  });

  it('owner grant_chat WITHOUT card id → 同样就地 patch(@ 被授权人)，不撤回', async () => {
    const { registry, pending, handler } = await fresh();
    const nonce = pending.openPending('h1', 'oc_1', 'ou_g');
    const res = await handler.handleCardAction(action('grant_chat', { nonce }), deps, 'h1');
    expect(res?.body?.elements).toBeTruthy();     // raw card body (dispatcher wraps as patch)
    expect(JSON.stringify(res)).toContain('ou_g');
    expect(deleteMock).not.toHaveBeenCalled();
    expect(registry.getBot('h1').config.chatGrants).toEqual({ oc_1: ['ou_g'] });
  });

  it('deny → in-place result patch + cooldown, never touches grant-store', async () => {
    const { registry, pending, handler } = await fresh();
    const nonce = pending.openPending('h1', 'oc_1', 'ou_g');
    const res = await handler.handleCardAction(action('grant_deny', { nonce }, 'om_card'), deps, 'h1');
    expect(res?.body?.elements).toBeTruthy();
    expect(deleteMock).not.toHaveBeenCalled();
    expect(pending.isThrottled('h1', 'oc_1', 'ou_g')).toBe(true);
    expect(registry.getBot('h1').config.chatGrants).toBeUndefined();
    await flushBackground();
    // 群内卡（无 delivery）申请人自己看得到终态卡，不另发回告
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('owner grant_global → writes globalGrants (not chatGrants/allowedUsers), 就地 patch 终态卡(@ 被授权人)，不发通知不撤回', async () => {
    const { registry, pending, handler } = await fresh();
    const nonce = pending.openPending('h1', 'oc_1', 'ou_g');
    const res = await handler.handleCardAction(action('grant_global', { nonce }, 'om_card'), deps, 'h1');
    expect(res?.body?.elements).toBeTruthy();
    expect(JSON.stringify(res)).toContain('ou_g');   // 终态卡正文 @ 被授权人
    await flushBackground();
    expect(replyMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
    const cfg = registry.getBot('h1').config;
    expect(cfg.globalGrants).toEqual(['ou_g']);
    expect(cfg.chatGrants).toBeUndefined();
    expect(cfg.allowedUsers).toEqual(['ou_owner']);   // owner-only; never widened
  });

  it('non-owner grant_global → owner_only toast, no grant', async () => {
    const { registry, pending, handler } = await fresh();
    const nonce = pending.openPending('h1', 'oc_1', 'ou_g');
    const res = await handler.handleCardAction(action('grant_global', { operator: 'ou_x', nonce }), deps, 'h1');
    expect(res?.toast?.type).toBe('error');
    expect(registry.getBot('h1').config.globalGrants).toBeUndefined();
  });

  // ─── 多目标（一次 /grant @a @b @c → 一张卡，点一次范围对全部生效）─────────────
  function multiAction(a: string, ids: string[], nonce: string, openMsgId?: string) {
    const data: any = { operator: { open_id: 'ou_owner' }, action: { value: { action: a, target_open_ids: ids, chat_id: 'oc_1', nonce } } };
    if (openMsgId) data.context = { open_message_id: openMsgId };
    return data;
  }

  it('multi grant_chat: 一次授权全部目标 + 就地 patch 终态卡(@ 全部三人) + 清 pending', async () => {
    const { registry, pending, handler } = await fresh();
    const nonce = pending.openPendingMulti('h1', 'oc_1', ['ou_a', 'ou_b', 'ou_c']);
    const res = await handler.handleCardAction(multiAction('grant_chat', ['ou_a', 'ou_b', 'ou_c'], nonce, 'om_card'), deps, 'h1');
    expect(res?.body?.elements).toBeTruthy();
    await flushBackground();
    // 就地 patch 的终态卡 @ 了全部三人（不再单独发通知卡、不撤回）
    const patched = JSON.stringify(res);
    expect(patched).toContain('ou_a'); expect(patched).toContain('ou_b'); expect(patched).toContain('ou_c');
    expect(replyMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
    expect(registry.getBot('h1').config.chatGrants).toEqual({ oc_1: ['ou_a', 'ou_b', 'ou_c'] });
    expect(pending.checkNonce('h1', 'oc_1', 'ou_a', nonce)).toBe(false);
    expect(pending.checkNonce('h1', 'oc_1', 'ou_c', nonce)).toBe(false);
  });

  it('multi: 任一目标 nonce 不匹配 → 整卡失效 toast，零落库', async () => {
    const { registry, pending, handler } = await fresh();
    const nonce = pending.openPendingMulti('h1', 'oc_1', ['ou_a', 'ou_b']);  // ou_c 未开 pending
    const res = await handler.handleCardAction(multiAction('grant_chat', ['ou_a', 'ou_b', 'ou_c'], nonce, 'om_card'), deps, 'h1');
    expect(res?.toast?.type).toBe('error');
    expect(registry.getBot('h1').config.chatGrants).toBeUndefined();
  });

  it('multi grant_deny → 全部目标进冷却，零落库，不登记花名册', async () => {
    const { registry, pending, handler } = await fresh();
    const nonce = pending.openPendingMulti('h1', 'oc_1', ['ou_a', 'ou_b']);
    const res = await handler.handleCardAction(multiAction('grant_deny', ['ou_a', 'ou_b'], nonce, 'om_card'), deps, 'h1');
    expect(res?.body?.elements).toBeTruthy();
    expect(pending.isThrottled('h1', 'oc_1', 'ou_a')).toBe(true);
    expect(pending.isThrottled('h1', 'oc_1', 'ou_b')).toBe(true);
    expect(registry.getBot('h1').config.chatGrants).toBeUndefined();
    expect(recordObservedMock).not.toHaveBeenCalled();  // 拒绝不登记
  });

  it('grant 成功 → 自动把被授权 bot 登记进 observed 花名册（携 target_names）', async () => {
    const { pending, handler } = await fresh();
    const nonce = pending.openPendingMulti('h1', 'oc_1', ['ou_a', 'ou_bot2']);
    const data: any = {
      operator: { open_id: 'ou_owner' }, context: { open_message_id: 'om_card' },
      action: { value: { action: 'grant_chat', target_open_ids: ['ou_a', 'ou_bot2'], target_names: ['张三', 'Codex'], target_identities: ['bot', 'bot'], chat_id: 'oc_1', nonce } },
    };
    await handler.handleCardAction(data, deps, 'h1');
    expect(recordObservedMock).toHaveBeenCalledTimes(1);
    const [, appId, chatId, entries, source] = recordObservedMock.mock.calls.at(-1)!;
    expect(appId).toBe('h1'); expect(chatId).toBe('oc_1'); expect(source).toBe('introduce');
    expect(entries).toEqual([{ openId: 'ou_a', name: '张三' }, { openId: 'ou_bot2', name: 'Codex' }]);
  });

  // 实测 bug：手动 /grant 一个 bot 后，若 <at> 对方 bot 会唤醒其 daemon 误拉空会话。
  // 混合规则：能拿到 bot 名字就用纯文本名字（无 <at>，不唤醒对方），对真人仍 @。
  // 现在 @ 渲染在**就地 patch 的终态卡正文**里（不再单独发通知卡）。
  it('终态卡 @：有名字的 bot grantee 用纯文本名字（无 <at>），不唤醒对方 bot', async () => {
    const { pending, handler } = await fresh();
    // 默认 isHumanMock=false → ou_bot2 判为 bot。
    const nonce = pending.openPendingMulti('h1', 'oc_1', ['ou_bot2']);
    const data: any = {
      operator: { open_id: 'ou_owner' }, context: { open_message_id: 'om_card' },
      action: { value: { action: 'grant_chat', target_open_ids: ['ou_bot2'], target_names: ['Codex'], target_identities: ['bot'], chat_id: 'oc_1', nonce } },
    };
    const res = await handler.handleCardAction(data, deps, 'h1');
    const patched = JSON.stringify(res);
    expect(patched).not.toContain('<at id=ou_bot2');   // 有名字的 bot 不被 <at>
    expect(patched).toContain('Codex');                 // 纯文本名字保留可读信息
  });

  // 确知 bot 即使缺名字也只能显示纯文本缩略身份，绝不能退回 <at> 唤醒对方。
  it('终态卡：拿不到名字的 confirmed bot 也不 @，且不登记空名花名册', async () => {
    const { pending, handler } = await fresh();
    const nonce = pending.openPendingMulti('h1', 'oc_1', ['ou_bot2']);
    const data: any = {
      operator: { open_id: 'ou_owner' }, context: { open_message_id: 'om_card' },
      action: { value: { action: 'grant_chat', target_open_ids: ['ou_bot2'], target_names: [], target_identities: ['bot'], chat_id: 'oc_1', nonce } },
    };
    const res = await handler.handleCardAction(data, deps, 'h1');
    expect(JSON.stringify(res)).not.toContain('<at id=ou_bot2');
    expect(JSON.stringify(res)).toContain('ou_bot2…bot2');
    expect(recordObservedMock).not.toHaveBeenCalled();
  });

  it('终态卡 @：真人 grantee 仍 @ 点名（真人被 @ 不会自动开会话）', async () => {
    const { pending, handler } = await fresh();
    isHumanMock.mockImplementation(async (_app: string, openId: string) => openId === 'ou_human');
    const nonce = pending.openPendingMulti('h1', 'oc_1', ['ou_human', 'ou_bot2']);
    const data: any = {
      operator: { open_id: 'ou_owner' }, context: { open_message_id: 'om_card' },
      action: { value: { action: 'grant_chat', target_open_ids: ['ou_human', 'ou_bot2'], target_names: ['真人', 'Codex'], target_identities: ['unknown', 'bot'], chat_id: 'oc_1', nonce } },
    };
    const res = await handler.handleCardAction(data, deps, 'h1');
    const patched = JSON.stringify(res);
    expect(patched).toContain('<at id=ou_human></at>');  // 真人 → @
    expect(patched).not.toContain('<at id=ou_bot2');      // bot → 纯文本
    expect(patched).toContain('Codex');
  });

  it('grant 成功 → 查通讯录确认是真人的目标不登记花名册（避免污染 bot 列表）', async () => {
    const { registry, pending, handler } = await fresh();
    isHumanMock.mockImplementation(async (_app: string, openId: string) => openId === 'ou_human');
    const nonce = pending.openPendingMulti('h1', 'oc_1', ['ou_human', 'ou_bot2']);
    const data: any = {
      operator: { open_id: 'ou_owner' }, context: { open_message_id: 'om_card' },
      action: { value: { action: 'grant_chat', target_open_ids: ['ou_human', 'ou_bot2'], target_names: ['真人', 'Codex'], target_identities: ['unknown', 'bot'], chat_id: 'oc_1', nonce } },
    };
    await handler.handleCardAction(data, deps, 'h1');
    // 授权本身两个都落库（真人也能获对话权），只是花名册只收 bot
    expect(registry.getBot('h1').config.chatGrants).toEqual({ oc_1: ['ou_human', 'ou_bot2'] });
    expect(recordObservedMock).toHaveBeenCalledTimes(1);
    const [, , , entries] = recordObservedMock.mock.calls.at(-1)!;
    expect(entries).toEqual([{ openId: 'ou_bot2', name: 'Codex' }]);  // 真人 ou_human 被剔除
  });

  it('旧卡 + contact 41050：群成员命中仍判真人，终态原生 @ 且不污染 observed-bots', async () => {
    const { pending, handler } = await fresh();
    const openId = 'ou_b6fbb69abcdefc599';
    const masked = `${openId.slice(0, 10)}…${openId.slice(-4)}`;
    isHumanMock.mockResolvedValue(false); // 仅自己可见：通讯录查询失败，不能据此判 bot
    findChatUserMemberMock.mockResolvedValue({ openId, name: '群成员甲' });
    const nonce = pending.openPending('h1', 'oc_1', openId);
    const data: any = {
      operator: { open_id: 'ou_owner' }, context: { open_message_id: 'om_card' },
      // 无 target_identities、target_names 只有历史 masked 值，模拟升级前已发出的卡。
      action: { value: { action: 'grant_chat', target_open_ids: [openId], target_names: [masked], chat_id: 'oc_1', nonce } },
    };
    const res = await handler.handleCardAction(data, deps, 'h1');
    expect(JSON.stringify(res)).toContain(`<at id=${openId}></at>`);
    expect(JSON.stringify(res)).not.toContain(masked);
    expect(findChatUserMemberMock).toHaveBeenCalledWith('h1', 'oc_1', openId);
    expect(recordObservedMock).not.toHaveBeenCalled();
  });

  it('新卡携带 sender_type=user 的 human 事实：即使回调所有查询不可用也 @ 真人且不登记', async () => {
    const { pending, handler } = await fresh();
    const nonce = pending.openPending('h1', 'oc_1', 'ou_human');
    const data: any = {
      operator: { open_id: 'ou_owner' }, context: { open_message_id: 'om_card' },
      action: { value: { action: 'grant_chat', target_open_ids: ['ou_human'], target_names: [''], target_identities: ['human'], chat_id: 'oc_1', nonce } },
    };
    const res = await handler.handleCardAction(data, deps, 'h1');
    expect(JSON.stringify(res)).toContain('<at id=ou_human></at>');
    expect(isHumanMock).not.toHaveBeenCalled();
    expect(findChatUserMemberMock).not.toHaveBeenCalled();
    expect(recordObservedMock).not.toHaveBeenCalled();
  });

  it('旧卡全部查询失败时保持 unknown：原生 @ 兜底但绝不把 masked 名字登记成 bot', async () => {
    const { pending, handler } = await fresh();
    const openId = 'ou_legacy_unknown';
    const masked = `${openId.slice(0, 10)}…${openId.slice(-4)}`;
    const nonce = pending.openPending('h1', 'oc_1', openId);
    const data: any = {
      operator: { open_id: 'ou_owner' }, context: { open_message_id: 'om_card' },
      action: { value: { action: 'grant_chat', target_open_ids: [openId], target_names: [masked], chat_id: 'oc_1', nonce } },
    };
    const res = await handler.handleCardAction(data, deps, 'h1');
    expect(JSON.stringify(res)).toContain(`<at id=${openId}></at>`);
    expect(recordObservedMock).not.toHaveBeenCalled();
  });

  it('旧卡通过 observed-bots 补认外部 bot：纯文本、不 @，并保留真实 bot 名登记', async () => {
    const { pending, handler } = await fresh();
    listObservedMock.mockReturnValue([{ openId: 'ou_external', name: 'ExternalBot' }]);
    const nonce = pending.openPending('h1', 'oc_1', 'ou_external');
    const data: any = {
      operator: { open_id: 'ou_owner' }, context: { open_message_id: 'om_card' },
      action: { value: { action: 'grant_chat', target_open_ids: ['ou_external'], target_names: ['ExternalBot'], chat_id: 'oc_1', nonce } },
    };
    const res = await handler.handleCardAction(data, deps, 'h1');
    expect(JSON.stringify(res)).not.toContain('<at id=ou_external');
    expect(JSON.stringify(res)).toContain('ExternalBot');
    expect(recordObservedMock).toHaveBeenCalledWith(expect.any(String), 'h1', 'oc_1', [{ openId: 'ou_external', name: 'ExternalBot' }], 'introduce');
  });

  it('co-owner in allowedUsers (not first owner) can also grant access', async () => {
    const { registry, pending, handler } = await fresh();
    const bot = registry.getBot('h1');
    bot.resolvedAllowedUsers = ['ou_owner', 'ou_coowner'];
    const nonce = pending.openPending('h1', 'oc_1', 'ou_g');
    const res = await handler.handleCardAction(action('grant_chat', { operator: 'ou_coowner', nonce }), deps, 'h1');
    expect(res?.toast?.type).toBeUndefined();
    expect(registry.getBot('h1').config.chatGrants).toEqual({ oc_1: ['ou_g'] });
  });
});

describe('card-handler grant actions — request card forwarded to the approver DM', () => {
  function dmAction(a: string, nonce: string, delivery: 'dm_p2p' | 'dm_group', extra: Record<string, any> = {}) {
    return {
      operator: { open_id: 'ou_owner' },
      context: { open_message_id: 'om_dm_card' },
      action: { value: { action: a, target_open_ids: ['ou_g'], target_names: ['张三'], chat_id: 'oc_origin', nonce, mode: 'request', delivery, ...extra } },
    } as any;
  }

  it('dm_p2p grant → grants the origin p2p chat, owner card names DM scope, requester gets a notice in the origin chat', async () => {
    const { registry, pending, handler } = await fresh();
    isHumanMock.mockImplementation(async () => true);
    const nonce = pending.openPending('h1', 'oc_origin', 'ou_g', 3);
    const res = await handler.handleCardAction(dmAction('grant_chat', nonce, 'dm_p2p'), deps, 'h1');
    expect(registry.getBot('h1').config.chatGrants).toEqual({ oc_origin: ['ou_g'] });
    const resultText = JSON.stringify(res);
    expect(resultText).toContain('私聊');
    expect(resultText).not.toContain('在本群');
    await flushBackground();
    expect(sendMock).toHaveBeenCalledTimes(1);
    const [appId, chatId, content, msgType] = sendMock.mock.calls[0] as any[];
    expect([appId, chatId, msgType]).toEqual(['h1', 'oc_origin', 'interactive']);
    expect(content).toContain('管理员已同意');
    expect(content).not.toContain('<at');
    // 在 owner 私聊里点的卡，不往那个私聊 reply 额外消息
    expect(replyMock).not.toHaveBeenCalled();
  });

  it('dm_group grant → owner card shows the origin chat name, requester is @-ed in the origin group', async () => {
    const { pending, handler } = await fresh();
    isHumanMock.mockImplementation(async () => true);
    const nonce = pending.openPending('h1', 'oc_origin', 'ou_g', 3);
    const res = await handler.handleCardAction(dmAction('grant_chat', nonce, 'dm_group', { chat_name: '值班群' }), deps, 'h1');
    expect(JSON.stringify(res)).toContain('值班群');
    await flushBackground();
    expect(sendMock).toHaveBeenCalledTimes(1);
    const [, chatId, content] = sendMock.mock.calls[0] as any[];
    expect(chatId).toBe('oc_origin');
    expect(content).toContain('<at id=ou_g></at>');
  });

  it('dm_group old card + 41050：原群回告卡同样通过成员列表确认真人并原生 @', async () => {
    const { pending, handler } = await fresh();
    const openId = 'ou_g';
    const masked = `${openId.slice(0, 10)}…${openId.slice(-4)}`;
    isHumanMock.mockResolvedValue(false);
    findChatUserMemberMock.mockResolvedValue({ openId, name: '群成员乙' });
    const nonce = pending.openPending('h1', 'oc_origin', openId, 3);
    await handler.handleCardAction(dmAction('grant_chat', nonce, 'dm_group', { target_names: [masked] }), deps, 'h1');
    await flushBackground();
    expect(sendMock).toHaveBeenCalledTimes(1);
    const [, chatId, content] = sendMock.mock.calls[0] as any[];
    expect(chatId).toBe('oc_origin');
    expect(content).toContain('<at id=ou_g></at>');
    expect(content).not.toContain(masked);
    expect(recordObservedMock).not.toHaveBeenCalled();
  });

  it('dm_p2p deny → cooldown + neutral "not approved" notice in the origin chat, no grant', async () => {
    const { registry, pending, handler } = await fresh();
    const nonce = pending.openPending('h1', 'oc_origin', 'ou_g');
    const res = await handler.handleCardAction(dmAction('grant_deny', nonce, 'dm_p2p'), deps, 'h1');
    expect(res?.body?.elements).toBeTruthy();
    expect(pending.isThrottled('h1', 'oc_origin', 'ou_g')).toBe(true);
    expect(registry.getBot('h1').config.chatGrants).toBeUndefined();
    await flushBackground();
    expect(sendMock).toHaveBeenCalledTimes(1);
    const [, chatId, content] = sendMock.mock.calls[0] as any[];
    expect(chatId).toBe('oc_origin');
    expect(content).toContain('未通过');
    expect(content).not.toContain('<at');
  });

  it('dm_group deny → bot requester is named in plain text, not @-ed', async () => {
    const { pending, handler } = await fresh();
    isHumanMock.mockImplementation(async () => false);
    const nonce = pending.openPending('h1', 'oc_origin', 'ou_g');
    await handler.handleCardAction(dmAction('grant_deny', nonce, 'dm_group', { target_identities: ['bot'] }), deps, 'h1');
    await flushBackground();
    const [, , content] = sendMock.mock.calls[0] as any[];
    expect(content).toContain('张三');
    expect(content).not.toContain('<at id=ou_g');
  });

  it('forged delivery value is ignored (only dm_p2p / dm_group are honored)', async () => {
    const { pending, handler } = await fresh();
    const nonce = pending.openPending('h1', 'oc_origin', 'ou_g');
    await handler.handleCardAction(dmAction('grant_chat', nonce, 'bogus' as any), deps, 'h1');
    await flushBackground();
    expect(sendMock).not.toHaveBeenCalled();
  });
});

/**
 * 申请卡待批期间暂存的机器人消息：管理员批准后，原消息在前、暂存消息按到达顺序跟在后逐条交给
 * replayGrantedMessage（它按调用顺序串行处理）；拒绝路径不重放。
 */
describe('card-handler grant replay — messages held while the card was pending', () => {
  const ev = (id: string, sender = 'ou_g') => ({
    message: { message_id: id, chat_id: 'oc_1', chat_type: 'group', content: `{"text":"task ${id}"}` },
    sender: { sender_id: { open_id: sender }, sender_type: 'bot' },
  });
  const replayedIds = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.map(c => (c[0] as any).message.message_id);

  it('approval replays the trigger, then the held messages in arrival order', async () => {
    const { pending, handler } = await fresh();
    const nonce = pending.openPending('h1', 'oc_1', 'ou_g', 3, ev('om_1'), 60 * 60 * 1000);
    pending.markPendingDelivered('h1', 'oc_1', ['ou_g'], nonce);
    expect(pending.holdPendingMessage('h1', 'oc_1', 'ou_g', ev('om_2'))).toBe('held');
    expect(pending.holdPendingMessage('h1', 'oc_1', 'ou_g', ev('om_3'))).toBe('held');

    const replayGrantedMessage = vi.fn();
    const res = await handler.handleCardAction(action('grant_chat', { nonce }, 'om_card'), { ...deps, replayGrantedMessage }, 'h1');
    expect(res?.toast).toBeUndefined();
    expect(replayedIds(replayGrantedMessage)).toEqual(['om_1', 'om_2', 'om_3']);
    expect(replayGrantedMessage.mock.calls.every(c => c[1] === 'h1')).toBe(true);
  });

  it('multi-target card: every target\'s held messages are replayed, not just the first target\'s', async () => {
    const { pending, handler } = await fresh();
    const nonce = pending.openPendingMulti('h1', 'oc_1', ['ou_g', 'ou_h'], 3, undefined, 60 * 60 * 1000);
    pending.markPendingDelivered('h1', 'oc_1', ['ou_g', 'ou_h'], nonce);
    pending.holdPendingMessage('h1', 'oc_1', 'ou_g', ev('om_g', 'ou_g'));
    pending.holdPendingMessage('h1', 'oc_1', 'ou_h', ev('om_h', 'ou_h'));

    const replayGrantedMessage = vi.fn();
    const res = await handler.handleCardAction(
      { operator: { open_id: 'ou_owner' }, action: { value: { action: 'grant_chat', target_open_ids: ['ou_g', 'ou_h'], chat_id: 'oc_1', nonce } } },
      { ...deps, replayGrantedMessage },
      'h1',
    );
    expect(res?.toast).toBeUndefined();
    expect(replayedIds(replayGrantedMessage)).toEqual(['om_g', 'om_h']);
  });

  it('the admin answers with /grant instead of clicking: approving the /grant card replays the first card\'s messages in order', async () => {
    const { registry, pending, handler } = await fresh();
    const bot = registry.getBot('h1');
    bot.botOpenId = 'ou_bot';
    bot.resolvedAllowedUsers = ['ou_owner'];
    const { tryHandleGrantCommand } = await import('../src/im/lark/grant-command.js');
    const first = pending.openPending('h1', 'oc_1', 'ou_g', 3, ev('om_1'), 60 * 60 * 1000);
    pending.markPendingDelivered('h1', 'oc_1', ['ou_g'], first);
    pending.holdPendingMessage('h1', 'oc_1', 'ou_g', ev('om_2'));
    pending.holdPendingMessage('h1', 'oc_1', 'ou_g', ev('om_3'));

    expect(await tryHandleGrantCommand('h1', {
      message_id: 'om_grant_cmd', chat_id: 'oc_1', chat_type: 'group',
      content: JSON.stringify({ text: '@_user_1 /grant @_user_2 10' }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Claude' },
        { key: '@_user_2', id: { open_id: 'ou_g' }, name: 'BotA' },
      ],
    }, 'ou_owner')).toBe(true);
    const card = String((replyMock.mock.calls.at(-1) as any[])[2]);
    const nonce = card.match(/nonce[^0-9a-z]{1,12}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/)?.[1];
    expect(nonce).toBeTruthy();
    expect(nonce).not.toBe(first);

    const replayGrantedMessage = vi.fn();
    const res = await handler.handleCardAction(action('grant_chat', { nonce }, 'om_grant_card'), { ...deps, replayGrantedMessage }, 'h1');
    expect(res?.toast).toBeUndefined();
    expect(replayedIds(replayGrantedMessage)).toEqual(['om_1', 'om_2', 'om_3']);
  });

  it('replays as soon as the grant is stored, before the post-grant contact lookup returns', async () => {
    const { pending, handler } = await fresh();
    const nonce = pending.openPending('h1', 'oc_1', 'ou_g', 3, ev('om_1'), 60 * 60 * 1000);
    pending.markPendingDelivered('h1', 'oc_1', ['ou_g'], nonce);
    pending.holdPendingMessage('h1', 'oc_1', 'ou_g', ev('om_2'));
    let finishLookup!: () => void;
    isHumanMock.mockImplementationOnce(() => new Promise<boolean>(resolve => { finishLookup = () => resolve(false); }));

    const replayGrantedMessage = vi.fn();
    const result = handler.handleCardAction(action('grant_chat', { nonce }, 'om_card'), { ...deps, replayGrantedMessage }, 'h1');
    try {
      await vi.waitFor(() => expect(isHumanMock).toHaveBeenCalled());
      expect(replayedIds(replayGrantedMessage)).toEqual(['om_1', 'om_2']);
    } finally {
      finishLookup?.();
    }
    expect((await result)?.toast).toBeUndefined();
  });

  it('denial replays nothing, and a late approval click on the denied card cannot replay the held messages', async () => {
    const { pending, handler } = await fresh();
    const nonce = pending.openPending('h1', 'oc_1', 'ou_g', 3, ev('om_1'), 60 * 60 * 1000);
    pending.markPendingDelivered('h1', 'oc_1', ['ou_g'], nonce);
    pending.holdPendingMessage('h1', 'oc_1', 'ou_g', ev('om_2'));

    const replayGrantedMessage = vi.fn();
    await handler.handleCardAction(action('grant_deny', { nonce }, 'om_card'), { ...deps, replayGrantedMessage }, 'h1');
    const late = await handler.handleCardAction(action('grant_chat', { nonce }, 'om_card'), { ...deps, replayGrantedMessage }, 'h1');
    expect(late?.toast?.type).toBe('error');
    expect(replayGrantedMessage).not.toHaveBeenCalled();
  });
});

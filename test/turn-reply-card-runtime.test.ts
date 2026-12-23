import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonSession } from '../src/core/types.js';
import { config } from '../src/config.js';
import { getBot } from '../src/bot-registry.js';
import { replyCardModeFor, updateTurnReplyCard, settleTurnReplyCards, supersedeTurnReplyCard, sweepInterruptedReplyCards, queueTurnReplyTools, flushTurnReplyTools } from '../src/core/turn-reply-card.js';
import { MessageWithdrawnError, updateMessage, uploadFile, replyMessage, sendMessage } from '../src/im/lark/client.js';
import { observePublishedGroupMessage } from '../src/services/group-context-runtime.js';
import { TurnReplyCardStore, replyCardIsTerminal } from '../src/services/turn-reply-card.js';
import { getSession } from '../src/services/session-store.js';
import { LocalAddressOutboundError, prepareLocalAddressContent } from '../src/im/lark/local-address-policy.js';
import { localAddressContextForBot } from '../src/im/lark/local-address-context.js';
import { writeRoleReplyPrivately } from '../src/core/role-resolver.js';
import type { CotEntry } from '../src/types.js';
import { buildTurnReplyCard, replyCardPresentation } from '../src/im/lark/turn-reply-card.js';
import { buildCanonicalFinalReplyCard } from '../src/im/lark/md-card.js';
import { replyFooterPresentation } from '../src/services/reply-card-render.js';
import { OncallGroupStore } from '../src/services/oncall-group-store.js';
import { bindGroupContextDelivery, writePreparedGroupContext } from '../src/services/group-context-delivery-store.js';
import { groupContextEpoch } from '../src/services/group-context-prompt.js';
import { readGroupContextAuthorOrigin } from '../src/services/group-context-publication.js';
import { piBridgeSpec } from '../src/adapters/cli/pi.js';
import { traexBridgeSpec } from '../src/adapters/cli/traex.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { PI_TURN_BOUNDARY_CUSTOM_TYPE } from '../src/adapters/cli/pi-turn-boundary-extension.js';
import { KimiActivityObserver } from '../src/services/kimi-cot.js';
import { makeKimiSession, toolTurn } from './helpers/kimi-wire-fixture.js';
import { claudeTwoTurnTasks } from './helpers/claude-two-turn-tasks.js';
import { applyNativeReasoningObservation } from '../src/core/native-reasoning-observation.js';

vi.mock('../src/config.js', () => ({ config: {
  session: { dataDir: '' }, web: { externalHost: 'localhost' }, dashboard: { externalHost: 'localhost', port: 7891 },
} }));
vi.mock('../src/core/cost-calculator.js', () => ({ getSessionUsageSnapshot: vi.fn(() => ({ context: null, tokens: null })) }));
vi.mock('../src/im/lark/card-handler.js', () => ({ resolveCardOperatorUnionId: vi.fn() }));
vi.mock('../src/bot-registry.js', () => ({ normalizeCostDisplay: () => 'off', resolveCostDisplay: () => 'off', DEFAULT_COST_DISPLAY: 'off', getBot: vi.fn(), getBotBrand: () => 'feishu', normalizeUsageDisplay: () => 'off' }));
vi.mock('../src/im/lark/client.js', () => ({
  updateMessage: vi.fn(async () => {}), uploadFile: vi.fn(), replyMessage: vi.fn(), sendMessage: vi.fn(),
  MessageWithdrawnError: class extends Error {},
}));
// Keys stay literal except the effort-source labels, whose effort argument is the
// observed value under test.
vi.mock('../src/i18n/index.js', () => ({ localeForBot: () => 'zh',
  t: (key: string, params?: Record<string, string | number>) => key === 'card.usage.effort_selected' ? `${params?.effort}（已选）`
    : key === 'card.usage.effort_last_execution' ? `${params?.effort}（最近执行）` : key }));
vi.mock('../src/services/group-context-runtime.js', () => ({ observePublishedGroupMessage: vi.fn() }));
vi.mock('../src/services/session-store.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/session-store.js')>();
  return { ...actual, getSession: vi.fn(actual.getSession) };
});

function session(overrides: Partial<DaemonSession> = {}): DaemonSession {
  return {
    larkAppId: 'app_mode', chatId: 'oc_mode', scope: 'thread', currentTurnId: 'om_mode',
    session: { sessionId: 'sid_mode', chatId: 'oc_mode', rootMessageId: 'om_root', status: 'active', cliId: 'claude-code', backendType: 'tmux', workerGeneration: 1 },
    ...overrides,
  } as DaemonSession;
}

import { setHideLocalAddressesResolver } from '../src/im/lark/local-address-switch.js';

// The local-address cases in this file are for bots that turned on
// BotConfig.hideLocalAddresses (default off; the off path is covered in
// test/local-address-egress.test.ts). The registry is mocked here, so the
// switch is answered directly.
setHideLocalAddressesResolver(() => true);

describe('reply-card runtime eligibility and recovery', () => {
  let dir: string;
  let bot: ReturnType<typeof getBot>;
  beforeEach(() => {
    vi.stubEnv('BOTMUX_SANDBOX', undefined);
    dir = mkdtempSync(join(tmpdir(), 'botmux-reply-runtime-'));
    config.session.dataDir = dir;
    // Publication observation is only wired in history mode; these cases
    // assert that wiring, so establish an explicit history setting.
    writeFileSync(join(dir, 'group-context-settings.json'), JSON.stringify({
      schemaVersion: 1,
      configs: { oc_mode: { enabled: true, mode: 'history', maxContextChars: 24000, retentionDays: 30, maxMessages: 10000 } },
    }));
    bot = { config: { larkAppId: 'app_mode', cliId: 'claude-code', replyCardMode: 'unified' } } as ReturnType<typeof getBot>;
    vi.mocked(getBot).mockReturnValue(bot);
    vi.mocked(updateMessage).mockReset();
    vi.mocked(observePublishedGroupMessage).mockClear();
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

  it.each(['sandbox', 'private'] as const)('keeps the %s delivery fence when freezing a historical card', async fence => {
    const ds = session();
    Object.assign(ds.session, { larkAppId: ds.larkAppId, chatType: 'group', scope: 'thread' });
    const send = vi.fn(async () => 'om_fence');
    const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode', dispatchAttempt: 4 };
    await updateTurnReplyCard(ds, key.turnId, { kind: 'start' }, send, { dispatchAttempt: 4 });
    await updateTurnReplyCard(ds, key.turnId, { kind: 'next_step', nextStep: { text: 'draft', payload: 'p', sig: 's', editable: true } }, send, { dispatchAttempt: 4 });
    const store = new TurnReplyCardStore(dir);
    vi.mocked(updateMessage).mockClear();
    if (fence === 'sandbox') ds.session.sandbox = true;
    else writeRoleReplyPrivately(ds.larkAppId, ds.chatId, true);
    await updateTurnReplyCard(ds, key.turnId, { kind: 'next_step_sent', messageId: 'om_fence', payload: 'p', sig: 's', prompt: 'confirmed' }, send, { dispatchAttempt: 4 });
    expect(store.read(key)?.nextStep).toMatchObject({ text: 'draft' });
    expect(store.read(key)?.nextStep?.sent).toBeUndefined();
    expect(updateMessage).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    if (fence === 'private') writeRoleReplyPrivately(ds.larkAppId, ds.chatId, false);
  });

  it.each(['sandbox', 'readIsolation', 'private'] as const)('rechecks %s enabled while a freeze is awaiting preparation', async fence => {
    const ds = session();
    Object.assign(ds.session, { larkAppId: ds.larkAppId, chatType: 'group', scope: 'thread' });
    const send = vi.fn(async () => 'om_wait_fence');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'next_step', nextStep: { text: 'draft', payload: 'p', sig: 's', editable: true } }, send);
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const prepare = TurnReplyCardStore.prototype.prepare;
    const spy = vi.spyOn(TurnReplyCardStore.prototype, 'prepare').mockImplementation(async function(...args) {
      const result = await prepare.apply(this, args);
      entered.resolve();
      await proceed.promise;
      return result;
    });
    vi.mocked(updateMessage).mockClear();
    try {
      const running = updateTurnReplyCard(ds, 'om_mode', { kind: 'next_step_sent', messageId: 'om_wait_fence', payload: 'p', sig: 's', prompt: 'confirmed' }, send);
      const rejected = expect(running).rejects.toThrow('no longer owns delivery');
      await entered.promise;
      if (fence === 'private') writeRoleReplyPrivately(ds.larkAppId, ds.chatId, true);
      else Object.assign(bot.config, { [fence]: true });
      proceed.resolve();
      await rejected;
      expect(updateMessage).not.toHaveBeenCalled();
      expect(new TurnReplyCardStore(dir).read({ larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' })?.nextStep?.sent).toBeUndefined();
    } finally {
      proceed.resolve(); spy.mockRestore();
      if (fence === 'private') writeRoleReplyPrivately(ds.larkAppId, ds.chatId, false);
    }
  });

  it('sanitizes rendered cards, patches and generated overflow while preserving raw transcript facts', async () => {
    const ds = session({ workingDir: '/custom/project' });
    const send = vi.fn(async (_body: string) => 'om_sanitized');
    vi.mocked(uploadFile).mockReset().mockResolvedValue('file_overflow');
    vi.mocked(replyMessage).mockReset().mockResolvedValue('om_overflow');
    const raw = '[协作技能](/home/alice/.agents/skills/a/SKILL.md)\n/custom/project/src/main.ts:12\n' + '完整结果\n'.repeat(2_000);
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'final', text: raw, source: 'bridge',
      card: JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: raw }] } }) }, send);
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'terminal', phase: 'completed' }, send);
    const cards = [...send.mock.calls.map(call => call[0]), ...vi.mocked(updateMessage).mock.calls.map(call => call[2])];
    expect(cards.length).toBeGreaterThan(1);
    for (const body of cards) {
      expect(body).not.toContain('/home/alice/');
      expect(body).not.toContain('/custom/project/');
    }
    expect(uploadFile).toHaveBeenCalledOnce();
    const overflow = readFileSync(vi.mocked(uploadFile).mock.calls[0][1], 'utf8');
    expect(overflow).not.toContain('/home/alice/');
    expect(overflow).not.toContain('/custom/project/');
    expect(overflow).toContain('src/main.ts:12');
    const record = new TurnReplyCardStore(dir).read({ larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' });
    expect(record?.finalText).toBe(raw);
  });

  it('binds the bot modelDisplayNames map into unified reply-card runtime segments', async () => {
    bot.config.modelDisplayNames = { 'gpt-5.6-sol': 'Readable Model' };
    const ds = session({ activeModel: 'gpt-5.6-sol' });
    const send = vi.fn(async (_body: string) => 'om_mapped');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'final', text: 'done', source: 'bridge' }, send);
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'terminal', phase: 'completed' }, send);
    const cards = [...send.mock.calls.map(call => call[0]), ...vi.mocked(updateMessage).mock.calls.map(call => call[2])];
    const normalized = cards.map(body => body.replace(/ /g, ' '));
    expect(normalized.some(body => body.includes('**Readable Model**'))).toBe(true);
    // The raw runtime ID must not survive inside the runtime identity segment.
    expect(normalized.some(body => body.includes('**gpt-5.6-sol**'))).toBe(false);
  });

  it.each(['bridge', 'explicit'] as const)('removes local addresses from a %s reply that fits in the card', async source => {
    const ds = session({ workingDir: '/custom/project' });
    const send = vi.fn(async (_body: string) => 'om_inline');
    const raw = '见 [协作技能](/home/alice/.agents/skills/a/SKILL.md)，改动在 /custom/project/src/main.ts:12';
    const card = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: raw }] } });
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'final', text: raw, source, card }, send);
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'terminal', phase: 'completed' }, send);
    const cards = [...send.mock.calls.map(call => call[0]), ...vi.mocked(updateMessage).mock.calls.map(call => call[2])];
    expect(cards.some(body => body.includes('协作技能') && body.includes('src/main.ts:12'))).toBe(true);
    for (const body of cards) {
      expect(body).not.toContain('/home/alice/');
      expect(body).not.toContain('/custom/project/');
    }
  });

  it.each(['bridge', 'explicit'] as const)('sends a %s reply with its host paths for a bot that has not turned on hideLocalAddresses', async source => {
    const restore = setHideLocalAddressesResolver(() => false);
    try {
      const ds = session({ workingDir: '/custom/project' });
      const send = vi.fn(async (_body: string) => 'om_inline');
      const raw = '见 [协作技能](/home/alice/.agents/skills/a/SKILL.md)，改动在 /custom/project/src/main.ts:12';
      const card = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: raw }] } });
      await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
      await updateTurnReplyCard(ds, 'om_mode', { kind: 'final', text: raw, source, card }, send);
      await updateTurnReplyCard(ds, 'om_mode', { kind: 'terminal', phase: 'completed' }, send);
      const cards = [...send.mock.calls.map(call => call[0]), ...vi.mocked(updateMessage).mock.calls.map(call => call[2])];
      expect(cards.some(body => body.includes('[协作技能](/home/alice/.agents/skills/a/SKILL.md)')
        && body.includes('/custom/project/src/main.ts:12'))).toBe(true);
      for (const body of cards) expect(body).not.toContain('内部文件');
    } finally {
      restore();
    }
  });

  // A model card accepted while the bot had hideLocalAddresses off keeps its
  // link fields when the card is rendered again after the switch is turned on;
  // prose follows the switch from then on. Otherwise the turn never settles.
  describe('hideLocalAddresses turned on while a turn is in flight', () => {
    const localButton = 'http://127.0.0.1:3000/report';
    const prose = '报告见 /custom/project/out/report.html';
    const explicitCard = JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'markdown', content: prose },
      { tag: 'button', text: { tag: 'plain_text', content: '打开报告' }, behaviors: [{ type: 'open_url', default_url: localButton }] },
    ] } });
    let on = false;
    let restore: () => void = () => {};
    beforeEach(() => { on = false; restore = setHideLocalAddressesResolver(() => on); });
    afterEach(() => restore());
    const keyOf = (ds: DaemonSession) => ({ larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' });

    it('settles the terminal update, keeping the accepted button and rewriting prose', async () => {
      const ds = session({ workingDir: '/custom/project' });
      const send = vi.fn(async (_body: string) => 'om_card');
      await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
      await updateTurnReplyCard(ds, 'om_mode', { kind: 'final', text: prose, source: 'explicit', card: explicitCard }, send);
      on = true;
      await updateTurnReplyCard(ds, 'om_mode', { kind: 'terminal', phase: 'completed' }, send);
      const record = new TurnReplyCardStore(dir).read(keyOf(ds))!;
      expect(record).toMatchObject({ phase: 'completed', finalDelivered: true });
      expect(record.publishPending).toBeFalsy();
      const last = vi.mocked(updateMessage).mock.calls.at(-1)![2] as string;
      expect(last).toContain(localButton);
      expect(last).not.toContain('/custom/project/out');
    });

    it('lets a restart re-render the interrupted card', async () => {
      const ds = session({ workingDir: '/custom/project' });
      const send = vi.fn(async (_body: string) => 'om_card');
      await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
      await updateTurnReplyCard(ds, 'om_mode', { kind: 'final', text: prose, source: 'explicit', card: explicitCard }, send);
      on = true;
      const store = new TurnReplyCardStore(dir);
      const record = store.read(keyOf(ds))!;
      record.createdAtMs = record.updatedAtMs = 1;
      writeFileSync(join(store.directory, `${store.id(keyOf(ds))}.json`), JSON.stringify(record));
      vi.mocked(updateMessage).mockClear();
      await sweepInterruptedReplyCards(ds.larkAppId);
      expect(updateMessage).toHaveBeenCalledOnce();
      expect(vi.mocked(updateMessage).mock.calls[0]![2]).toContain(localButton);
      expect(store.read(keyOf(ds))?.publishPending).toBeFalsy();
    });

    it('retries an unacknowledged first send after the switch is turned on during the backoff', async () => {
      const ds = session({ workingDir: '/custom/project' });
      const uuids: string[] = [];
      let first = true;
      const send = vi.fn(async (_body: string, _type: string, uuid?: string) => {
        uuids.push(uuid!);
        if (first) {
          first = false;
          on = true; // turned on while the result of the first POST is unknown
          throw new Error('socket hang up');
        }
        return 'om_card';
      });
      await updateTurnReplyCard(ds, 'om_mode', { kind: 'final', text: prose, source: 'explicit', card: explicitCard }, send as any);
      expect(send).toHaveBeenCalledTimes(2);
      expect(new Set(uuids).size).toBe(1);
      expect(new TurnReplyCardStore(dir).read(keyOf(ds))).toMatchObject({ messageId: 'om_card', finalDelivered: true });
    });
  });

  it('strips the name on a chat-scope create actually delivered to another chat', async () => {
    const NAME = '跨群会话名';
    const ds = session({ scope: 'chat' });
    ds.session.scope = 'chat';
    ds.session.title = NAME;
    ds.session.titleSource = 'user';
    bot.config.replyFooterSession = true;
    const named = buildCanonicalFinalReplyCard({ brand: '', markdown: 'answer',
      presentation: replyFooterPresentation({ replyFooterSession: true }, ds.session.sessionId, NAME) });
    const send = vi.fn(async () => 'om_foreign_chat_card');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'final', text: 'answer', card: named, source: 'explicit' }, send, {
      deliveredTarget: { mode: 'thread', rootMessageId: 'om_foreign_root', chatId: 'oc_foreign' },
    });
    expect(JSON.stringify(send.mock.calls[0][0])).not.toContain(NAME);
    expect(JSON.stringify(send.mock.calls[0][0])).toContain('sid: sid_mode');
    const record = new TurnReplyCardStore(dir).read({ larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' });
    expect(record?.deliveredTarget).toEqual({ mode: 'thread', rootMessageId: 'om_foreign_root', chatId: 'oc_foreign' });
  });

  it('strips the name from a chat-scope legacy PATCH without delivery evidence', async () => {
    const NAME = '旧记录会话名';
    const ds = session({ scope: 'chat' });
    ds.session.scope = 'chat';
    ds.session.title = NAME;
    ds.session.titleSource = 'user';
    bot.config.replyFooterSession = true;
    const store = new TurnReplyCardStore(dir);
    const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' };
    await store.prepare(key, { mode: 'unified', chatId: ds.chatId, rootId: ds.chatId });
    const record = store.read(key)!;
    record.messageId = 'om_legacy_unknown_card';
    writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(record));
    const named = buildCanonicalFinalReplyCard({ brand: '', markdown: 'answer',
      presentation: replyFooterPresentation({ replyFooterSession: true }, ds.session.sessionId, NAME) });
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'final', text: 'answer', card: named, source: 'explicit' }, async () => 'om_unexpected_create');
    const patches = vi.mocked(updateMessage).mock.calls.filter(call => call[1] === 'om_legacy_unknown_card');
    expect(patches.length).toBeGreaterThan(0);
    expect(JSON.stringify(patches)).not.toContain(NAME);
    expect(JSON.stringify(patches)).toContain('sid: sid_mode');
  });

  it('does not invent an Oncall source delivery target for an existing legacy record', async () => {
    const NAME = '旧记录会话名';
    const ds = session();
    ds.session.title = NAME;
    ds.session.titleSource = 'user';
    bot.config.replyFooterSession = true;
    bot.config.oncallGroup = { enabled: true, chatIds: ['oc_mode'] };
    const store = new TurnReplyCardStore(dir);
    const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' };
    await store.prepare(key, { mode: 'unified', chatId: ds.chatId, rootId: ds.session.rootMessageId });
    const record = store.read(key)!;
    record.messageId = 'om_legacy_without_dt';
    writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(record));
    const named = buildCanonicalFinalReplyCard({ brand: '', markdown: 'answer',
      presentation: replyFooterPresentation({ replyFooterSession: true }, ds.session.sessionId, NAME) });
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'final', text: 'answer', card: named, source: 'bridge' }, async () => 'om_unexpected_create');
    const patches = vi.mocked(updateMessage).mock.calls.filter(call => call[1] === 'om_legacy_without_dt');
    expect(patches.length).toBeGreaterThan(0);
    expect(JSON.stringify(patches)).not.toContain(NAME);
    expect(JSON.stringify(patches)).toContain('sid: sid_mode');
    // The card correctly fails closed, but its source must not be upgraded from
    // unknown to this invocation's plain/thread home intent.
    expect(new OncallGroupStore(dir).findSource(ds.larkAppId, 'om_legacy_without_dt')?.deliveredTarget).toBeUndefined();
  });

  it('strips the session name when restart recovery PATCHes a cross-topic record', async () => {
    const NAME = '跨话题会话名';
    const ds = session();
    ds.session.title = NAME;
    ds.session.titleSource = 'user';
    bot.config.replyFooterSession = true;
    const store = new TurnReplyCardStore(dir);
    const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' };
    await store.prepare(key, { mode: 'unified', chatId: ds.chatId, rootId: ds.session.rootMessageId });
    const named = buildCanonicalFinalReplyCard({ brand: '', markdown: 'answer',
      presentation: replyFooterPresentation({ replyFooterSession: true }, ds.session.sessionId, NAME) });
    const record = store.read(key)!;
    Object.assign(record, {
      phase: 'ambiguous', createdAtMs: 1, updatedAtMs: 1,
      messageId: 'om_foreign_card', deliveredTarget: { mode: 'quote', rootMessageId: 'om_other_topic_msg' },
      finalCard: named, finalText: 'answer', finalSource: 'explicit', finalDelivered: true,
      lastCard: named, publishPending: true,
    });
    writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(record));
    vi.mocked(getSession).mockReturnValue(ds.session);
    vi.mocked(updateMessage).mockClear();
    await sweepInterruptedReplyCards(ds.larkAppId);
    expect(updateMessage).toHaveBeenCalled();
    const patches = vi.mocked(updateMessage).mock.calls.filter(call => call[1] === 'om_foreign_card');
    expect(patches.length).toBeGreaterThan(0);
    expect(JSON.stringify(patches)).not.toContain(NAME);
    expect(JSON.stringify(patches)).toContain('sid: sid_mode');
  });

  it.each(['disconnect', 'restart'] as const)('removes local addresses when a %s re-renders the reply card', async how => {
    const ds = session({ workingDir: '/custom/project' });
    const send = vi.fn(async (_body: string) => 'om_reply');
    const raw = '读了 [协作技能](/home/alice/.agents/skills/a/SKILL.md)，改动在 /custom/project/src/main.ts:12';
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'progress', text: raw }, send);
    vi.mocked(updateMessage).mockClear();
    if (how === 'disconnect') {
      await settleTurnReplyCards(ds);
    } else {
      const store = new TurnReplyCardStore(dir);
      const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' };
      const record = store.read(key)!;
      record.createdAtMs = record.updatedAtMs = 1;
      writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(record));
      vi.mocked(getSession).mockReturnValueOnce({ ...ds.session, workingDir: '/custom/project' } as ReturnType<typeof getSession>);
      await sweepInterruptedReplyCards(ds.larkAppId);
      expect(getSession).toHaveBeenLastCalledWith(ds.session.sessionId);
    }
    expect(updateMessage).toHaveBeenCalledOnce();
    const body = vi.mocked(updateMessage).mock.calls[0][2];
    expect(body).toContain('协作技能');
    expect(body).not.toContain('/home/alice/');
    expect(body).not.toContain('/custom/project/');
    expect(body).toContain('src/main.ts:12');
  });

  it('settles an interrupted reply card when the session store is unavailable at startup', async () => {
    const ds = session({ workingDir: '/custom/project' });
    const send = vi.fn(async (_body: string) => 'om_reply');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'progress', text: '读了 /home/alice/.agents/skills/a/SKILL.md' }, send);
    const store = new TurnReplyCardStore(dir);
    const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' };
    const record = store.read(key)!;
    record.createdAtMs = record.updatedAtMs = 1;
    writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(record));
    vi.mocked(updateMessage).mockClear();
    vi.mocked(getSession).mockImplementationOnce(() => { throw new Error('session store unavailable'); });
    await sweepInterruptedReplyCards(ds.larkAppId);
    expect(updateMessage).toHaveBeenCalledOnce();
    expect(vi.mocked(updateMessage).mock.calls[0][2]).not.toContain('/home/alice/');
    expect(replyCardIsTerminal(store.read(key)!)).toBe(true);
  });

  it('removes local addresses from an overflow attachment that startup recovery sends', async () => {
    const store = new TurnReplyCardStore(dir);
    const key = { larkAppId: 'app_mode', sessionId: 'sid_mode', turnId: 'om_mode' };
    await store.prepare(key, { mode: 'unified', chatId: 'oc_mode', rootId: 'om_root' });
    const io = {
      render: (record: Parameters<typeof buildTurnReplyCard>[0]) => buildTurnReplyCard(record, { canStop: true }),
      beforeEffect: vi.fn(), isWithdrawn: () => false,
      send: vi.fn(async () => 'om_reply'), patch: vi.fn(async () => {}),
      sendOverflow: vi.fn(async () => { throw new Error('upload unavailable'); }),
    };
    await store.update(key, { kind: 'start' }, io);
    await store.update(key, { kind: 'progress', text: '读了 /home/alice/.agents/skills/a/SKILL.md\n' + 'Long process '.repeat(600) }, io);
    await expect(store.update(key, { kind: 'terminal', phase: 'completed' }, io)).rejects.toThrow('upload unavailable');
    const record = store.read(key)!;
    record.createdAtMs = record.updatedAtMs = 1;
    writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(record));
    vi.mocked(uploadFile).mockReset().mockResolvedValue('file_recovered');
    vi.mocked(replyMessage).mockReset().mockResolvedValue('om_file_recovered');
    await sweepInterruptedReplyCards(key.larkAppId);
    expect(uploadFile).toHaveBeenCalledOnce();
    const overflow = readFileSync(vi.mocked(uploadFile).mock.calls[0][1], 'utf8');
    expect(overflow).toContain('Long process');
    expect(overflow).not.toContain('/home/alice/');
  });

  it.each(['oc_mode', 'om_root'])('recovers a failed overflow with stable delivery identity for root %s', async rootId => {
    const store = new TurnReplyCardStore(dir);
    const key = { larkAppId: 'app_mode', sessionId: 'sid_mode', turnId: 'om_mode' };
    await store.prepare(key, { mode: 'unified', chatId: 'oc_mode', rootId });
    const io = {
      render: (record: Parameters<typeof buildTurnReplyCard>[0]) => buildTurnReplyCard(record, { canStop: true }),
      beforeEffect: vi.fn(), isWithdrawn: () => false,
      send: vi.fn(async () => 'om_reply'), patch: vi.fn(async () => {}),
      sendOverflow: vi.fn(async () => { throw new Error('upload unavailable'); }),
    };
    await store.update(key, { kind: 'start' }, io);
    await store.update(key, { kind: 'progress', text: 'Long process '.repeat(600) }, io);
    await expect(store.update(key, { kind: 'terminal', phase: 'completed' }, io)).rejects.toThrow('upload unavailable');
    const record = store.read(key)!;
    record.createdAtMs = record.updatedAtMs = 1;
    writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(record));
    vi.mocked(uploadFile).mockReset().mockResolvedValue('file_recovered');
    vi.mocked(replyMessage).mockReset();
    vi.mocked(sendMessage).mockReset();
    const files = new Set<string>();
    let first = true;
    const deliver = async (uuid: string) => {
      files.add(uuid);
      if (first) {
        first = false;
        throw new Error('attachment ACK lost');
      }
      return 'om_file_recovered';
    };
    vi.mocked(replyMessage).mockImplementation(async (_app, _root, _content, _type, _thread, uuid) => deliver(uuid!));
    vi.mocked(sendMessage).mockImplementation(async (_app, _chat, _content, _type, uuid) => deliver(uuid!));
    vi.mocked(updateMessage).mockRejectedValueOnce(new Error('PATCH unavailable'));
    const restartSweep = async () => {
      // Each retry models another daemon start, after the failed attempt.
      const persisted = store.read(key)!;
      persisted.updatedAtMs = 1;
      writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(persisted));
      await sweepInterruptedReplyCards(key.larkAppId);
    };
    await restartSweep();
    expect(store.read(key)?.publishPending).toBe(true);
    await restartSweep();
    expect(store.read(key)).toMatchObject({ phase: 'completed', overflowMessageId: 'om_file_recovered', pendingPatch: { final: false } });
    await restartSweep();
    expect(store.read(key)?.publishPending).toBeUndefined();
    expect(store.read(key)?.pendingPatch).toBeUndefined();
    expect(uploadFile).toHaveBeenCalledTimes(2);
    expect(files.size).toBe(1);
    expect(rootId === 'oc_mode' ? sendMessage : replyMessage).toHaveBeenCalledTimes(2);
    expect(rootId === 'oc_mode' ? replyMessage : sendMessage).not.toHaveBeenCalled();
    expect(io.send).toHaveBeenCalledTimes(1);
  });

  it.each(['completed', 'failed', 'cancelled', 'ambiguous', 'superseded'] as const)(
    'startup retries an unacknowledged %s PATCH and preserves its terminal facts', async phase => {
      const ds = session();
      const store = new TurnReplyCardStore(dir);
      const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' };
      await store.prepare(key, { mode: 'unified', chatId: ds.chatId, rootId: ds.session.rootMessageId });
      const io = {
        render: (record: Parameters<typeof buildTurnReplyCard>[0]) => buildTurnReplyCard(record, { canStop: true }),
        beforeEffect: vi.fn(), isWithdrawn: () => false,
        send: vi.fn(async () => 'om_reply'), patch: vi.fn(async () => {}),
      };
      await store.update(key, { kind: 'start' }, io);
      io.patch.mockRejectedValueOnce(new Error('PATCH unavailable'));
      await expect(store.update(key, { kind: 'terminal', phase, durationMs: 1234 }, io)).rejects.toThrow();
      const record = store.read(key)!;
      record.createdAtMs = record.updatedAtMs = 1;
      writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(record));

      bot.config.apiOnly = true;
      await sweepInterruptedReplyCards(ds.larkAppId);
      expect(updateMessage).not.toHaveBeenCalled();
      expect(store.read(key)?.pendingPatch).toEqual(record.pendingPatch);
      bot.config.apiOnly = false;
      await sweepInterruptedReplyCards('other_app');
      expect(updateMessage).not.toHaveBeenCalled();
      vi.mocked(updateMessage).mockRejectedValueOnce(new Error('provider unavailable'));
      await sweepInterruptedReplyCards(ds.larkAppId);
      expect(store.read(key)?.pendingPatch).toEqual(record.pendingPatch);
      await sweepInterruptedReplyCards(ds.larkAppId);
      expect(updateMessage).toHaveBeenLastCalledWith(ds.larkAppId, 'om_reply', record.pendingPatch!.content,
        { returnAcknowledgement: true });
      expect(store.read(key)).toMatchObject({ phase, durationMs: 1234, lastCard: record.pendingPatch!.content });
      expect(store.read(key)?.pendingPatch).toBeUndefined();
      expect(io.send).toHaveBeenCalledTimes(1);
      const calls = vi.mocked(updateMessage).mock.calls.length;
      await sweepInterruptedReplyCards(ds.larkAppId);
      expect(updateMessage).toHaveBeenCalledTimes(calls);
    },
  );

  describe('host links across processes and restarts', () => {
    const card = (link: string) => JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'done' },
      { tag: 'button', text: { tag: 'plain_text', content: 'open' }, behaviors: [{ type: 'open_url', default_url: link }] }] } });
    const storeIo = () => ({
      render: (record: Parameters<typeof buildTurnReplyCard>[0]) => buildTurnReplyCard(record, { canStop: true }),
      beforeEffect: vi.fn(), isWithdrawn: () => false,
      send: vi.fn(async () => 'om_reply'), patch: vi.fn(async () => {}),
    });
    // The mocked client stands in for Feishu's write boundary, which judges every body.
    beforeEach(() => {
      vi.stubEnv('HOME', dir);
      vi.mocked(updateMessage).mockImplementation(async (appId: string, _id: string, body: string) => {
        prepareLocalAddressContent(body, 'interactive', localAddressContextForBot(appId));
      });
    });
    afterEach(() => { (config.dashboard as any).port = 7891; vi.unstubAllEnvs(); });

    it('startup replays an unacknowledged PATCH whose Dashboard link was vetted before the Dashboard moved', async () => {
      const ds = session();
      const store = new TurnReplyCardStore(dir);
      const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' };
      await store.prepare(key, { mode: 'unified', chatId: ds.chatId, rootId: ds.session.rootMessageId });
      const link = 'http://localhost:7891/';
      const io = storeIo();
      await store.update(key, { kind: 'start' }, io);
      await store.update(key, { kind: 'final', text: 'done', card: card(link), source: 'explicit' }, io);
      io.patch.mockRejectedValueOnce(new Error('PATCH unavailable'));
      await expect(store.update(key, { kind: 'terminal', phase: 'completed', durationMs: 1 }, io)).rejects.toThrow();
      const record = store.read(key)!;
      expect(record.pendingPatch?.content).toContain(link);
      record.createdAtMs = record.updatedAtMs = 1;
      writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(record));
      (config.dashboard as any).port = 7892;
      expect(() => prepareLocalAddressContent(record.pendingPatch!.content, 'interactive', localAddressContextForBot(ds.larkAppId)))
        .toThrow(LocalAddressOutboundError);

      await sweepInterruptedReplyCards(ds.larkAppId);
      expect(updateMessage).toHaveBeenLastCalledWith(ds.larkAppId, 'om_reply', record.pendingPatch!.content,
        { returnAcknowledgement: true });
      expect(store.read(key)?.pendingPatch).toBeUndefined();
    });

    it('re-renders an explicit final card that a separate `botmux send` process stored with a host link', async () => {
      const ds = session();
      const send = vi.fn(async () => 'om_reply');
      await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
      const link = 'http://localhost:7891/workflow/app_main/run-1';
      const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' };
      await new TurnReplyCardStore(dir).update(key, { kind: 'final', text: 'done', card: card(link), source: 'explicit' }, storeIo());
      vi.mocked(updateMessage).mockClear();

      await updateTurnReplyCard(ds, 'om_mode', { kind: 'terminal', phase: 'completed' }, send);
      expect(updateMessage).toHaveBeenCalledOnce();
      expect(vi.mocked(updateMessage).mock.calls[0][2]).toContain(link);
    });
  });

  describe.each(['traex', 'pi'] as const)('%s transcript to reply card', cliId => {
    function harness() {
      const ds = session();
      ds.session.cliId = cliId;
      const now = Date.now();
      const path = join(dir, '2026-11-03_deadbeef-1234-4678-9abc-def012345679.jsonl');
      writeFileSync(path, '');
      const spec = cliId === 'pi' ? piBridgeSpec : traexBridgeSpec;
      const queue = new CodexBridgeQueue(() => now);
      let sent = 0;
      const send = vi.fn(async () => `om_reply_${++sent}`);
      const pending: Promise<unknown>[] = [];
      const activity = new Map<string, CotEntry[]>();
      queue.setCotObserver((entries, turn) => {
        const cumulative = [...(activity.get(turn.turnId) ?? []), ...entries];
        activity.set(turn.turnId, cumulative);
        queueTurnReplyTools(ds, { turnId: turn.turnId, entries: cumulative }, send, () => true);
      });
      queue.setCotSupersededObserver(turn => {
        pending.push(supersedeTurnReplyCard(ds, turn, send, () => true));
      });
      const stamp = { timestamp: new Date(now).toISOString() };
      let offset = 0;
      function append(...records: object[]) {
        appendFileSync(path, records.map(record => JSON.stringify({ ...stamp, ...record })).join('\n') + '\n');
      }
      function user(text: string) {
        return cliId === 'pi'
          ? { type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } }
          : { type: 'history_mutation', payload: { operation: 'append', turn_id: 'native_turn', items: [],
            display_completions: [{ thread_id: 'deadbeef-1234-4678-9abc-def012345679', turn_id: 'native_turn',
              item: { type: 'UserMessage', id: `input-${text}`, content: [{ type: 'text', text }] } }] } };
      }
      function terminal(text: string, status: 'completed' | 'failed' | 'ambiguous' = 'completed') {
        if (cliId === 'pi') {
          const stopReason = { completed: 'stop', failed: 'error', ambiguous: 'aborted' }[status];
          return { type: 'message', message: { role: 'assistant', stopReason,
            content: [{ type: 'text', text }], ...(status === 'failed' ? { errorMessage: text } : {}) } };
        }
        return { type: 'event_msg', payload: { type: status === 'ambiguous' ? 'turn_aborted' : 'task_complete',
          turn_id: 'native_turn', last_agent_message: text,
          ...(status === 'failed' ? { error: { message: text } } : {}) } };
      }
      async function poll() {
        const drained = spec.drain(path, offset, { adoptMode: false, state: undefined });
        offset = drained.newOffset;
        queue.ingest(drained.events);
        await Promise.all(pending.splice(0));
        for (const turnId of activity.keys()) await flushTurnReplyTools(ds, turnId);
        return queue.drainEmittable();
      }
      return { ds, now, path, queue, send, append, user, terminal, poll,
        store: new TurnReplyCardStore(dir),
        key: { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: ds.currentTurnId! } };
    }

    it.each(['thread', 'chat'] as const)('publishes tools and explicit final once in %s scope', async scope => {
      const h = harness();
      h.ds.scope = scope;
      h.ds.session.scope = scope;
      h.queue.mark(h.key.turnId, 'inspect files', h.now);
      await updateTurnReplyCard(h.ds, h.key.turnId, { kind: 'start' }, h.send);
      h.append(h.user('inspect files'));
      if (cliId === 'pi') {
        h.append({ type: 'message', message: { role: 'assistant', stopReason: 'toolUse', content: [
          { type: 'thinking', thinking: 'Inspect the repository' },
          { type: 'toolCall', id: 'read', name: 'read', arguments: { path: 'README.md' } },
        ] } }, { type: 'message', message: { role: 'toolResult', toolCallId: 'read',
          content: [{ type: 'text', text: 'Project documentation' }] } });
      } else {
        h.append({ type: 'history_mutation', payload: { operation: 'append', turn_id: 'native_turn', items: [
          { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Inspect the repository' }] },
          { type: 'function_call', call_id: 'read', name: 'read', arguments: '{"path":"README.md"}' },
          { type: 'function_call_output', call_id: 'read', output: 'Project documentation' },
        ] } });
      }
      expect(await h.poll()).toEqual([]);
      expect(h.store.read(h.key)).toMatchObject({ phase: 'working',
        tools: [{ id: 'read', completed: true, result: 'Project documentation' }] });
      const card = (text: string) => JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: text }] } });
      await updateTurnReplyCard(h.ds, h.key.turnId, { kind: 'final', text: 'Explicit answer',
        card: card('Explicit answer'), source: 'explicit' }, h.send);
      h.append(h.terminal('Transcript fallback'));
      const [turn] = await h.poll();
      expect(turn).toMatchObject({ turnId: h.key.turnId, finalText: 'Transcript fallback' });
      expect(turn.terminalStatus ?? 'completed').toBe('completed');
      await updateTurnReplyCard(h.ds, turn.turnId, { kind: 'final', text: turn.finalText!,
        card: card(turn.finalText!), source: 'bridge' }, h.send);
      await updateTurnReplyCard(h.ds, turn.turnId, { kind: 'terminal', phase: 'completed' }, h.send);
      expect(h.store.read(h.key)).toMatchObject({ phase: 'completed', finalText: 'Explicit answer', finalSource: 'explicit' });
      expect(h.send).toHaveBeenCalledTimes(1);
      expect(vi.mocked(updateMessage).mock.calls.every(call => call[1] === 'om_reply_1')).toBe(true);
      expect(await h.poll()).toEqual([]);
    });

    it.each(['failed', 'ambiguous'] as const)('settles native %s without creating another card', async status => {
      const h = harness();
      h.queue.mark(h.key.turnId, 'inspect files', h.now);
      await updateTurnReplyCard(h.ds, h.key.turnId, { kind: 'start' }, h.send);
      h.append(h.user('inspect files'), h.terminal('provider unavailable', status));
      if (cliId === 'pi' && status === 'failed') {
        expect(await h.poll()).toEqual([]);
        expect(h.store.read(h.key)?.phase).toBe('working');
        h.append({ type: 'custom', customType: PI_TURN_BOUNDARY_CUSTOM_TYPE, data: { lastStopReason: 'error' } });
      }
      const [turn] = await h.poll();
      expect(turn).toMatchObject({ turnId: h.key.turnId, terminalStatus: status });
      await updateTurnReplyCard(h.ds, turn.turnId, { kind: 'terminal', phase: turn.terminalStatus! }, h.send);
      expect(h.store.read(h.key)).toMatchObject({ phase: status, messageId: 'om_reply_1' });
      expect(h.send).toHaveBeenCalledTimes(1);
    });

    if (cliId === 'pi') it('keeps a retriable provider error working until the successful retry finishes', async () => {
      const h = harness();
      h.queue.mark(h.key.turnId, 'inspect files', h.now);
      await updateTurnReplyCard(h.ds, h.key.turnId, { kind: 'start' }, h.send);
      h.append(h.user('inspect files'), h.terminal('temporary error', 'failed'));
      expect(await h.poll()).toEqual([]);
      expect(h.store.read(h.key)?.phase).toBe('working');
      h.append({ type: 'message', message: { role: 'assistant', stopReason: 'toolUse',
        content: [{ type: 'text', text: 'Retrying the request' }] } });
      expect(await h.poll()).toEqual([]);
      expect(h.store.read(h.key)?.phase).toBe('working');
      h.append(h.terminal('Recovered answer'));
      const [turn] = await h.poll();
      expect(turn).toMatchObject({ turnId: h.key.turnId, finalText: 'Recovered answer' });
      expect(turn.terminalStatus ?? 'completed').toBe('completed');
      await updateTurnReplyCard(h.ds, turn.turnId, { kind: 'final', source: 'bridge', text: turn.finalText!,
        card: '{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"Recovered answer"}]}}' }, h.send);
      await updateTurnReplyCard(h.ds, turn.turnId, { kind: 'terminal', phase: 'completed' }, h.send);
      expect(h.store.read(h.key)).toMatchObject({ phase: 'completed', finalText: 'Recovered answer' });
      expect(h.send).toHaveBeenCalledTimes(1);
    });

    it('retires a steered turn before the successor receives its final', async () => {
      const h = harness();
      h.queue.mark(h.key.turnId, 'first input', h.now);
      await updateTurnReplyCard(h.ds, h.key.turnId, { kind: 'start' }, h.send);
      h.append(h.user('first input'));
      expect(await h.poll()).toEqual([]);
      h.queue.mark('om_successor', 'second input', h.now);
      await updateTurnReplyCard(h.ds, 'om_successor', { kind: 'start' }, h.send);
      h.append(h.user('second input'), h.terminal('Successor answer'));
      const [turn] = await h.poll();
      expect(turn).toMatchObject({ turnId: 'om_successor', finalText: 'Successor answer' });
      expect(h.store.read(h.key)).toMatchObject({ phase: 'superseded', messageId: 'om_reply_1' });
      await updateTurnReplyCard(h.ds, turn.turnId, { kind: 'final', source: 'bridge', text: turn.finalText!,
        card: '{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"Successor answer"}]}}' }, h.send);
      expect(h.store.read({ ...h.key, turnId: 'om_successor' })).toMatchObject({
        finalText: 'Successor answer', messageId: 'om_reply_2',
      });
      expect(h.store.read(h.key)?.finalText).toBeUndefined();
      expect(h.send).toHaveBeenCalledTimes(2);
    });
  });

  it.each(['absent', 'unsupported', 'replaced', 'supported'])('uses only live remote stop capability (%s)', async state => {
    const ds = session({ worker: { killed: false } as DaemonSession['worker'] });
    ds.session.cliId = 'remote-runner';
    ds.session.backendType = 'remote-runner';
    if (state !== 'absent') ds.activeTurnControls = {
      worker: state === 'replaced' ? {} : ds.worker, steer: false, interrupt: state !== 'unsupported',
    };
    const send = vi.fn(async (_body: string) => 'om_remote');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
    expect(send.mock.calls[0][0].includes('"stop_turn"')).toBe(state === 'supported');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'terminal', phase: 'completed' }, send);
    expect(new TurnReplyCardStore(dir).read({
      larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode',
    })?.phase).toBe('completed');
  });

  it.each((['traex', 'pi', 'doubao', 'remote-runner'] as const).flatMap(cliId => [
    'legacy', 'api-only', 'adopt', 'headless', 'remote', 'document', 'vc', 'scheduled', 'non-lark',
  ].map(entry => ({ cliId, entry }))))('keeps $cliId $entry on the established path', ({ cliId, entry }) => {
    const ds = session();
    ds.session.cliId = cliId;
    if (entry === 'legacy') bot.config.replyCardMode = 'legacy';
    if (entry === 'api-only') bot.config.apiOnly = true;
    if (entry === 'adopt') ds.session.adoptedFrom = {} as NonNullable<typeof ds.session.adoptedFrom>;
    if (entry === 'headless') ds.session.headless = { id: 'headless-test', createdAt: new Date().toISOString(), source: 'cli' };
    if (entry === 'remote') ds.session.backendType = 'riff';
    if (entry === 'document') { ds.scope = 'chat'; ds.chatId = 'doc:document'; }
    if (entry === 'vc') ds.session.vcMeetingReceiver = {
      listenerAppId: ds.larkAppId, meetingId: 'meeting-test', memberId: 'member-test', memberEpoch: 1,
    };
    if (entry === 'scheduled') ds.currentTurnId = 'schedule:test';
    if (entry === 'non-lark') ds.chatId = 'discord:channel';
    expect(replyCardModeFor(ds)).toBe('legacy');
    expect(existsSync(new TurnReplyCardStore(dir).directory)).toBe(false);
  });

  it.each((['grok', 'traex', 'pi', 'doubao', 'remote-runner'] as const).flatMap(cliId =>
    (['completed', 'failed', 'cancelled', 'ambiguous', 'superseded'] as const).map(phase => ({ cliId, phase })),
  ))('settles $cliId as $phase and isolates later turns', async ({ cliId, phase }) => {
    const ds = session();
    ds.session.cliId = cliId;
    let sends = 0;
    const send = vi.fn(async () => `om_reply_${++sends}`);
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
    queueTurnReplyTools(ds, { turnId: 'om_mode', entries: [
      { kind: 'text', text: 'Inspecting the project.' },
      { kind: 'tool_call', id: 'read', name: 'Read', args: '{}', subject: 'README.md' },
      { kind: 'tool_result', id: 'read', result: 'Project documentation' },
    ] }, send, () => true);
    await flushTurnReplyTools(ds, 'om_mode');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'terminal', phase }, send);
    const store = new TurnReplyCardStore(dir);
    const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' };
    expect(store.read(key)).toMatchObject({ phase, messageId: 'om_reply_1' });
    expect(store.read(key)?.tools).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(vi.mocked(updateMessage).mock.calls.every(call => call[1] === 'om_reply_1')).toBe(true);
    await updateTurnReplyCard(ds, 'om_next', { kind: 'start' }, send);
    const nextBefore = store.read({ ...key, turnId: 'om_next' });
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'tools', tools: [], activity: [] }, send);
    expect(store.read(key)?.phase).toBe(phase);
    expect(store.read({ ...key, turnId: 'om_next' })).toEqual(nextBefore);
    expect(nextBefore).toMatchObject({ phase: 'working', messageId: 'om_reply_2' });
  });

  it.each([['grok', 'opencode', 'unified'], ['opencode', 'grok', 'legacy'],
    ['traex', 'opencode', 'unified'], ['opencode', 'traex', 'legacy'],
    ['pi', 'opencode', 'unified'], ['opencode', 'pi', 'legacy'],
    ['doubao', 'opencode', 'unified'], ['opencode', 'doubao', 'legacy']] as const)(
    'uses frozen %s rather than stale %s for reply-card admission', (frozen, stale, expected) => {
      const ds = session();
      ds.session.cliId = stale;
      ds.session.cliLaunchSnapshot = {
        version: 1, state: 'resolved', entryId: 'fixture', cliId: frozen, cliRuntime: null,
        cliPathOverride: null, wrapperCli: null, model: null, reasoningEffort: null, launchShell: null, startupCommands: [],
      };
      expect(replyCardModeFor(ds)).toBe(expected);
    },
  );

  it.each(['grok', 'traex', 'pi', 'doubao'] as const)('preserves a superseded %s card across disconnect and startup recovery', async cliId => {
    const ds = session();
    ds.session.cliId = cliId;
    const send = vi.fn(async () => 'om_reply');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'terminal', phase: 'superseded' }, send);
    const store = new TurnReplyCardStore(dir);
    const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' };
    const record = store.read(key)!;
    // Simulate a persisted card from before this daemon started.
    record.createdAtMs = record.updatedAtMs = 1;
    writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(record));
    vi.mocked(updateMessage).mockClear();
    await settleTurnReplyCards(ds);
    await sweepInterruptedReplyCards(ds.larkAppId);
    expect(store.read(key)).toEqual(record);
    expect(updateMessage).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('retires only a visible persisted final-only card on supersede (visible=%s)', async visible => {
    const ds = session();
    ds.session.cliId = 'grok';
    new TurnReplyCardStore(dir).prepareSync({ larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' }, {
      mode: 'final-only', chatId: ds.chatId, rootId: ds.session.rootMessageId,
    });
    const send = vi.fn(async () => 'om_reply');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send, { forceVisible: visible });
    await supersedeTurnReplyCard(ds, { turnId: 'om_mode' }, send, () => true);
    expect(send).toHaveBeenCalledTimes(visible ? 1 : 0);
    if (visible) expect(vi.mocked(updateMessage).mock.calls.at(-1)?.[2]).toContain('已由后续消息接续');
    else expect(updateMessage).not.toHaveBeenCalled();
  });

  it.each(['unified', 'final-only'] as const)('silently retires an unshown %s turn before delayed activity starts', async mode => {
    const ds = session();
    ds.session.cliId = 'grok';
    ds.replyCardRunningTurnId = 'om_mode';
    const store = new TurnReplyCardStore(dir);
    const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' };
    store.prepareSync(key, { mode, chatId: ds.chatId, rootId: ds.session.rootMessageId });
    const send = vi.fn(async () => 'om_reply');
    queueTurnReplyTools(ds, { turnId: 'om_mode', entries: [] }, send, () => true);
    await supersedeTurnReplyCard(ds, { turnId: 'om_mode' }, send, () => true);
    await flushTurnReplyTools(ds, 'om_mode');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'refresh' }, send);
    expect(store.read(key)?.phase).toBe('superseded');
    expect(ds.replyCardRunningTurnId).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it.each([
    { preferences: {}, visible: true },
    { preferences: { replyFooterEffortSource: false }, visible: true },
    { preferences: { replyFooterModel: false }, visible: false },
    { preferences: { replyFooterEnabled: false }, visible: false },
  ])('applies model visibility $visible to unified cards with usage off', async ({ preferences, visible }) => {
    Object.assign(bot.config, preferences);
    const ds = session();
    ds.session.cliId = 'codex';
    ds.session.model = 'gpt-5.6-sol';
    ds.session.cliSessionId = 'native-runtime';
    ds.workerGeneration = 1;
    ds.worker = {} as NonNullable<DaemonSession['worker']>;
    expect(applyNativeReasoningObservation(ds, {
      cliId: 'codex', nativeSessionId: 'native-runtime', reasoningEffort: 'high',
      source: 'native-settings', observedAtMs: Date.now(),
    }, { worker: ds.worker, workerGeneration: 1, cliId: 'codex' })).toBe(true);
    const send = vi.fn(async (_content: string) => 'om_reply');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
    const card = JSON.parse(send.mock.calls[0]![0]);
    const line = card.body.elements.find((e: any) => e.element_id === 'botmux_turn_usage');
    if (!visible) {
      expect(line).toBeUndefined();
      return;
    }
    expect(line?.content).toContain('gpt-5.6-sol');
    expect(line?.content).toMatch(/\bhigh\b/);
    // The native selection must be labelled, even when token usage is off.
    expect(line?.content.includes('已选')).toBe(preferences.replyFooterEffortSource !== false);
  });

  it.each([false, true])('private replies bypass dynamic cards with an existing reservation=%s', async reserved => {
    const ds = session();
    Object.assign(ds.session, { larkAppId: ds.larkAppId, chatType: 'group', scope: 'thread' });
    if (reserved) expect(replyCardModeFor(ds)).toBe('unified');
    writeRoleReplyPrivately(ds.larkAppId, ds.chatId, true);
    ds.cotForced = true;
    const send = vi.fn(async () => 'om_reply');
    expect(replyCardModeFor(ds)).toBe('legacy');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'final', text: 'answer', card: '{}', source: 'bridge' }, send);
    expect(send).not.toHaveBeenCalled();
    expect(updateMessage).not.toHaveBeenCalled();
    writeRoleReplyPrivately(ds.larkAppId, ds.chatId, false);
    expect(replyCardModeFor(ds, 'om_next')).toBe('unified');
  });
  it('observes the actual final card only after the patch succeeds with its platform timestamp', async () => {
    const ds = session();
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, async () => 'om_reply');
    let acknowledge!: (value: any) => void;
    vi.mocked(updateMessage).mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
    const final = updateTurnReplyCard(ds, 'om_mode', { kind: 'final', text: 'Final answer',
      card: '{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"Final answer"}]}}', source: 'explicit' }, async () => 'unused');
    await vi.waitFor(() => expect(updateMessage).toHaveBeenCalledTimes(1));
    expect(observePublishedGroupMessage).not.toHaveBeenCalled();
    acknowledge({ update_time: '1791280000456' });
    await final;
    expect(observePublishedGroupMessage).toHaveBeenCalledWith('app_mode', expect.objectContaining({
      message_id: 'om_reply', chat_id: 'oc_mode', root_id: 'om_root', msg_type: 'interactive',
      update_time: '1791280000456', body: { content: vi.mocked(updateMessage).mock.calls[0]![2] },
    }));
  });

  describe('content audit on the final PATCH', () => {
    const email = 'alice.liu@example.com';
    const audit = () => ({ isAxiosError: true, name: 'AxiosError', message: 'Request failed with status code 400',
      response: { status: 400, data: { code: 230028, msg: 'contain sensitive data: EMAIL_ADDRESS' } } });
    const final = { kind: 'final' as const, text: `作者 <${email}>`, source: 'explicit' as const,
      card: JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: `作者 <${email}>` }] } }) };

    it('patches a masked copy once and settles the final as delivered', async () => {
      const ds = session();
      await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, async () => 'om_reply');
      vi.mocked(updateMessage).mockClear();
      vi.mocked(updateMessage).mockImplementation(async (_app, _id, card) => {
        if (String(card).includes(email)) throw audit();
        return {} as any;
      });
      await updateTurnReplyCard(ds, 'om_mode', final, async () => 'unused');
      const bodies = vi.mocked(updateMessage).mock.calls.map(call => String(call[2]));
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toContain(email);
      expect(bodies[1]).not.toContain(email);
      expect(bodies[1]).toContain('example.com');
      expect(bodies[1]).toContain('worker.final_output_content_audit_redacted_note');
      const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' };
      expect(new TurnReplyCardStore(dir).read(key)?.finalDelivered).toBe(true);
    });

    it('does not retry an audit rejection that survives masking', async () => {
      const ds = session();
      await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, async () => 'om_reply');
      vi.mocked(updateMessage).mockClear();
      vi.mocked(updateMessage).mockRejectedValue(audit());
      await expect(updateTurnReplyCard(ds, 'om_mode', final, async () => 'unused')).rejects.toMatchObject({
        response: { data: { code: 230028 } },
      });
      // original + one masked copy; the identical-payload retry loop is skipped.
      expect(updateMessage).toHaveBeenCalledTimes(2);
    });

    it('does not retry a local jump-target rejection', async () => {
      const ds = session();
      await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, async () => 'om_reply');
      vi.mocked(updateMessage).mockClear();
      vi.mocked(updateMessage).mockRejectedValue(new LocalAddressOutboundError());
      await expect(updateTurnReplyCard(ds, 'om_mode', final, async () => 'unused')).rejects.toMatchObject({
        code: 'LOCAL_ADDRESS_OUTBOUND_REJECTED',
      });
      expect(updateMessage).toHaveBeenCalledTimes(1);
    });
  });

  it('does not observe a final card when its patch is withdrawn', async () => {
    const ds = session();
    ds.session.cliSessionId = 'native_mode';
    const binding = { appId: ds.larkAppId, chatId: ds.chatId, turnId: 'om_mode', sessionId: ds.session.sessionId, workerGeneration: 1,
      epoch: groupContextEpoch(ds.session.sessionId, ds.session.cliSessionId, ds.session.cliId, 'om_mode') };
    writePreparedGroupContext({ ...binding, createdAt: Date.now(), body: '', includedSeqs: [], throughSeq: 0, incomplete: false }, dir);
    bindGroupContextDelivery(binding, dir);
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, async () => 'om_reply');
    vi.mocked(updateMessage).mockRejectedValueOnce(new MessageWithdrawnError('om_reply'));
    const final = { kind: 'final' as const, text: 'Failed answer',
      card: '{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"Failed answer"}]}}', source: 'explicit' as const };
    const resend = vi.fn(async () => 'forbidden_recreation');
    await expect(updateTurnReplyCard(ds, 'om_mode', final, resend)).rejects.toThrow();
    await expect(updateTurnReplyCard(ds, 'om_mode', final, resend)).rejects.toThrow();
    expect(resend).not.toHaveBeenCalled();
    expect(observePublishedGroupMessage).not.toHaveBeenCalled();
  });

  it('attributes only the authored final patch to its exact native conversation', async () => {
    const ds = session();
    ds.session.cliSessionId = 'native_mode';
    const binding = { appId: ds.larkAppId, chatId: ds.chatId, turnId: 'om_mode', sessionId: ds.session.sessionId, workerGeneration: 1,
      epoch: groupContextEpoch(ds.session.sessionId, ds.session.cliSessionId, ds.session.cliId, 'om_mode') };
    writePreparedGroupContext({ ...binding, createdAt: Date.now(), body: '', includedSeqs: [], throughSeq: 0, incomplete: false }, dir);
    bindGroupContextDelivery(binding, dir);
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, async () => 'om_reply');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'final', text: 'Native answer',
      card: '{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"Native answer"}]}}', source: 'bridge' }, async () => 'unused');
    expect(vi.mocked(observePublishedGroupMessage).mock.calls.at(-1)?.[2]).toEqual(binding);
    vi.mocked(observePublishedGroupMessage).mockClear();
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'terminal', phase: 'completed' }, async () => 'unused');
    expect(vi.mocked(observePublishedGroupMessage).mock.calls.at(-1)?.[2]).toBeUndefined();
  });

  it.each([false, true])('records a first final CREATE only after acknowledgement (retry=%s)', async retry => {
    const ds = session();
    ds.session.cliSessionId = 'native_mode';
    const binding = { appId: ds.larkAppId, chatId: ds.chatId, turnId: 'om_mode', sessionId: ds.session.sessionId, workerGeneration: 1,
      epoch: groupContextEpoch(ds.session.sessionId, ds.session.cliSessionId, ds.session.cliId, 'om_mode') };
    writePreparedGroupContext({ ...binding, createdAt: Date.now(), body: '', includedSeqs: [], throughSeq: 0, incomplete: false }, dir);
    bindGroupContextDelivery(binding, dir);
    let acknowledge!: (value: string) => void;
    const send = vi.fn(async () => new Promise<string>(resolve => { acknowledge = resolve; }));
    if (retry) send.mockRejectedValueOnce(new Error('transient create failure'));
    const delivered = updateTurnReplyCard(ds, 'om_mode', { kind: 'final', text: 'First final answer',
      card: '{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"First final answer"}]}}', source: 'bridge' }, send);
    await vi.waitFor(() => expect(acknowledge).toBeTypeOf('function'), { timeout: 3000 });
    expect(observePublishedGroupMessage).not.toHaveBeenCalled();
    acknowledge('om_first_final');
    await delivered;
    expect(updateMessage).not.toHaveBeenCalled();
    expect(observePublishedGroupMessage).toHaveBeenCalledExactlyOnceWith('app_mode', expect.objectContaining({
      message_id: 'om_first_final', chat_id: 'oc_mode', msg_type: 'interactive',
      body: { content: send.mock.calls.at(-1)?.[0] },
    }), binding);
  });

  it('keeps provisional authorship only in the bound worker generation', () => {
    const input = { appId: 'app_mode', chatId: 'oc_mode', turnId: 'om_mode', sessionId: 'sid_mode',
      nativeSessionId: 'native_mode', cliId: 'claude-code', workerGeneration: 1 };
    const binding = { appId: input.appId, chatId: input.chatId, turnId: input.turnId, sessionId: input.sessionId,
      epoch: groupContextEpoch(input.sessionId, undefined, input.cliId, input.turnId), workerGeneration: 0 };
    writePreparedGroupContext({ ...binding, createdAt: Date.now(), body: '', includedSeqs: [], throughSeq: 0, incomplete: false }, dir);
    bindGroupContextDelivery(binding, dir);
    expect(readGroupContextAuthorOrigin(input, dir)).toEqual(binding);
    expect(readGroupContextAuthorOrigin({ ...input, workerGeneration: 2 }, dir)).toBeUndefined();
    expect(readGroupContextAuthorOrigin({ ...input, workerGeneration: undefined }, dir)).toBeUndefined();
    expect(readGroupContextAuthorOrigin({ ...input, sessionId: 'another_session' }, dir)).toBeUndefined();
  });

  it('does not attribute a known native session to a different or unknown worker generation', () => {
    const input = { appId: 'app_mode', chatId: 'oc_mode', turnId: 'om_mode', sessionId: 'sid_mode',
      nativeSessionId: 'native_mode', cliId: 'claude-code', workerGeneration: 1 };
    const binding = { appId: input.appId, chatId: input.chatId, turnId: input.turnId, sessionId: input.sessionId,
      epoch: groupContextEpoch(input.sessionId, input.nativeSessionId, input.cliId, input.turnId), workerGeneration: 1 };
    writePreparedGroupContext({ ...binding, createdAt: Date.now(), body: '', includedSeqs: [], throughSeq: 0, incomplete: false }, dir);
    bindGroupContextDelivery(binding, dir);
    expect(readGroupContextAuthorOrigin(input, dir)).toEqual(binding);
    expect(readGroupContextAuthorOrigin({ ...input, workerGeneration: 2 }, dir)).toBeUndefined();
    expect(readGroupContextAuthorOrigin({ ...input, workerGeneration: undefined }, dir)).toBeUndefined();
  });

  it.each([false, true, undefined])('applies tool result preference %s to rendering and persisted flushes', async enabled => {
    bot.config.thinkingCardToolResult = enabled;
    expect(replyCardPresentation(bot.config, 'oc_mode').showToolResults).toBe(enabled !== false);
    const ds = session();
    const send = vi.fn(async () => 'om_reply');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
    queueTurnReplyTools(ds, { turnId: 'om_mode', entries: [
      { kind: 'tool_call', id: 'read', name: 'Read', args: '{}', subject: 'README.md' },
      { kind: 'tool_result', id: 'read', result: 'RESULT_BODY_MARKER' },
    ] }, send, () => true);
    await flushTurnReplyTools(ds, 'om_mode');
    const stored = new TurnReplyCardStore(dir).read({ larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' });
    expect(stored?.tools).toHaveLength(1);
    expect(stored?.tools[0]?.result).toBe(enabled === false ? undefined : 'RESULT_BODY_MARKER');
    const patched = vi.mocked(updateMessage).mock.calls.at(-1)![2];
    expect(patched.includes('RESULT_BODY_MARKER')).toBe(enabled !== false);
    expect(patched).toContain('README.md');
  });

  it.each(['claude-code', 'codex', 'grok', 'traex', 'pi', 'kimi', 'doubao', 'remote-runner'] as const)('keeps sandboxed %s turns entirely on the default path', async cliId => {
    const ds = session();
    ds.session.cliId = cliId;
    ds.session.sandbox = true;
    const send = vi.fn(async () => 'om_reply');
    expect(replyCardModeFor(ds)).toBe('legacy');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'terminal', phase: 'completed' }, send);
    expect(send).not.toHaveBeenCalled();
    expect(updateMessage).not.toHaveBeenCalled();
    expect(existsSync(new TurnReplyCardStore(dir).directory)).toBe(false);
  });

  it.each(['new-bot', 'worker-sandbox', 'legacy-isolation', 'worker-isolation', 'global', 'global-oncall', 'global-scratch'] as const)(
    'rejects %s isolation even with a persisted unified reservation', source => {
      const ds = session();
      new TurnReplyCardStore(dir).prepareSync({ larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' }, {
        mode: 'unified', chatId: ds.chatId, rootId: ds.session.rootMessageId,
      });
      if (source === 'new-bot') bot.config.sandbox = true;
      if (source === 'legacy-isolation') bot.config.readIsolation = true;
      if (source === 'worker-sandbox') ds.initConfig = { sandbox: true } as DaemonSession['initConfig'];
      if (source === 'worker-isolation') ds.initConfig = { readIsolation: true } as DaemonSession['initConfig'];
      if (source === 'global') vi.stubEnv('BOTMUX_SANDBOX', '1');
      if (source === 'global-oncall') vi.stubEnv('BOTMUX_SANDBOX', 'oncall');
      if (source === 'global-scratch') vi.stubEnv('BOTMUX_SANDBOX', 'scratch');
      expect(replyCardModeFor(ds)).toBe('legacy');
    },
  );

  it('does not let a cached unified mode override the frozen sandbox state on worker replacement', () => {
    const ds = session();
    expect(replyCardModeFor(ds)).toBe('unified');
    ds.session.sandbox = true;
    expect(replyCardModeFor(ds)).toBe('legacy');
  });

  it('follows frozen session and worker isolation instead of retroactively applying bot toggles', () => {
    const plain = session();
    plain.session.sandbox = false;
    plain.initConfig = { sandbox: false, readIsolation: false } as DaemonSession['initConfig'];
    bot.config.sandbox = true;
    bot.config.readIsolation = true;
    expect(replyCardModeFor(plain)).toBe('unified');
    bot.config.sandbox = false;
    bot.config.readIsolation = false;
    const isolated = session();
    isolated.session.sandbox = true;
    expect(replyCardModeFor(isolated)).toBe('legacy');
    const legacyIsolated = session();
    legacyIsolated.initConfig = { readIsolation: true } as DaemonSession['initConfig'];
    expect(replyCardModeFor(legacyIsolated)).toBe('legacy');
  });

  it.each(['claude-code', 'traex', 'pi', 'kimi', 'doubao'] as const)('freezes the old %s turn while mode changes apply to the next turn', cliId => {
    const ds = session();
    ds.session.cliId = cliId;
    expect(replyCardModeFor(ds)).toBe('unified');
    bot.config.disableStreamingCard = true;
    expect(replyCardModeFor(ds)).toBe('unified');
    expect(replyCardModeFor(ds, 'om_next')).toBe('unified');
    bot.config.replyCardMode = 'legacy';
    expect(replyCardModeFor(session())).toBe('unified'); // a restarted daemon reads the reservation
    expect(replyCardModeFor(ds, 'om_legacy')).toBe('legacy');
  });

  it.each(['bot', 'chat'] as const)('%s status-card off does not mute dynamic reply updates', async scope => {
    if (scope === 'bot') bot.config.disableStreamingCard = true;
    else bot.config.noCardChats = ['oc_mode'];
    const ds = session();
    const send = vi.fn(async () => 'om_reply');
    expect(replyCardModeFor(ds)).toBe('unified');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
    expect(send).toHaveBeenCalledTimes(1);
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'final', text: 'answer', card: '{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"answer"}]}}', source: 'bridge' }, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(vi.mocked(updateMessage).mock.calls.at(-1)?.[1]).toBe('om_reply');
    expect(vi.mocked(updateMessage).mock.calls.at(-1)?.[2]).toContain('answer');
  });

  it.each(['opencode', 'codex-app', 'hermes'])('leaves %s on its established delivery path', cli => {
    const ds = session();
    ds.session.cliId = cli as typeof ds.session.cliId;
    expect(replyCardModeFor(ds)).toBe('legacy');
  });

  it.each(['v3_run_turn', 'schedule:daily:1', 'doc-comment:1'])('does not claim non-ordinary turn %s', turnId => {
    expect(replyCardModeFor(session(), turnId)).toBe('legacy');
  });

  it('keeps API-only, non-Lark, adopted, remote and substitute sessions compatible', () => {
    bot.config.apiOnly = true;
    expect(replyCardModeFor(session())).toBe('legacy');
    bot.config.apiOnly = false;
    expect(replyCardModeFor(session({ chatId: 'discord:channel' }))).toBe('legacy');
    expect(replyCardModeFor(session({ adoptedFrom: {} as DaemonSession['adoptedFrom'] }))).toBe('legacy');
    const remote = session(); remote.session.backendType = 'riff';
    expect(replyCardModeFor(remote)).toBe('legacy');
    const substitute = session({ scope: 'chat', currentReplyTarget: { turnId: 'om_mode', rootMessageId: 'om_root', updatedAt: '', substitute: true } });
    expect(replyCardModeFor(substitute)).toBe('legacy');
  });

  it('shows only this turn\'s Claude steps on the live card and again after a restart recovery', async () => {
    const sessionId = '01234567-89ab-4def-8123-456789abcdef';
    vi.stubEnv('HOME', dir);
    const projects = join(dir, '.claude', 'projects', '-repo');
    mkdirSync(projects, { recursive: true });
    Object.assign(bot.config, { taskProgressInCard: true });
    const write = (at: number, ...statuses: string[]) => appendFileSync(join(projects, `${sessionId}.jsonl`),
      JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { content: [{
        type: 'tool_use', id: 't', name: 'TodoWrite',
        input: { todos: statuses.map((status, i) => ({ content: `step${i}`, status })) },
      }] } }) + '\n');
    const ds = session({ workingDir: '/repo' });
    Object.assign(ds.session, { sessionId, workingDir: '/repo' });
    write(Date.now() - 60_000, 'completed', 'completed', 'completed', 'completed');
    const send = vi.fn(async (_body: string) => 'om_progress');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
    expect(send.mock.calls[0][0]).not.toContain('step0');
    write(Date.now() + 1, 'completed', 'completed', 'completed', 'completed', 'completed', 'in_progress', 'pending');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'refresh' }, send);
    expect(vi.mocked(updateMessage).mock.calls.at(-1)?.[2]).toContain('1/3');
    vi.mocked(getSession).mockReturnValue(ds.session);
    try {
      await settleTurnReplyCards(ds);
      const recovered = vi.mocked(updateMessage).mock.calls.at(-1)?.[2] as string;
      expect(recovered).toContain('执行状态待确认');
      expect(recovered).toContain('1/3');
      expect(recovered).not.toContain('step0');
    } finally { vi.mocked(getSession).mockReset(); }
  });

  it('does not count the five steps and two subagents the previous question finished', async () => {
    const sessionId = '01234567-89ab-4def-8123-456789abcdef';
    vi.stubEnv('HOME', dir);
    Object.assign(bot.config, { taskProgressInCard: true });
    const ds = session({ workingDir: '/repo', currentTurnId: 'om_second' });
    Object.assign(ds.session, { sessionId, workingDir: '/repo' });
    const tasks = claudeTwoTurnTasks(dir, sessionId, '/repo', Date.now());
    tasks.finishFirst(1, 2, 3, 4, 5);
    const send = vi.fn(async (_body: string) => 'om_second_card');
    await updateTurnReplyCard(ds, 'om_second', { kind: 'start' }, send);
    const at = Date.now() + 1;
    for (let id = 6; id <= 10; id++) tasks.create(at, id, `second-${id}`);
    for (const id of [6, 7, 8]) tasks.update(at, id, 'completed');
    await updateTurnReplyCard(ds, 'om_second', { kind: 'refresh' }, send);
    const card = new TurnReplyCardStore(dir).read({ larkAppId: ds.larkAppId, sessionId, turnId: 'om_second' })!.lastCard!;
    expect(card).toContain('进行中 · 3/5');
    expect(card).not.toMatch(/first|子任务|已完成前/);
  });

  it('starts the second question of a topic at its own steps, keeping leftovers and dropping deleted ones', async () => {
    const sessionId = '01234567-89ab-4def-8123-456789abcdef';
    vi.stubEnv('HOME', dir);
    Object.assign(bot.config, { taskProgressInCard: true });
    const ds = session({ workingDir: '/repo', currentTurnId: 'om_second' });
    Object.assign(ds.session, { sessionId, workingDir: '/repo' });
    const start = Date.now();
    const tasks = claudeTwoTurnTasks(dir, sessionId, '/repo', start);
    tasks.finishFirst(1, 2, 3, 4);
    const send = vi.fn(async (_body: string) => 'om_second_card');
    await updateTurnReplyCard(ds, 'om_second', { kind: 'start' }, send);
    const at = Date.now() + 1;
    for (let id = 6; id <= 10; id++) tasks.create(at, id, `second-${id}`);
    const plan = async () => {
      await updateTurnReplyCard(ds, 'om_second', { kind: 'refresh' }, send);
      const card = new TurnReplyCardStore(dir).read({ larkAppId: ds.larkAppId, sessionId, turnId: 'om_second' })!.lastCard!;
      return JSON.parse(card).body.elements.find((e: any) => e.element_id === 'botmux_turn_plan')?.content as string;
    };
    // Step 5 was left over from the first question, so it is still this turn's business.
    tasks.update(at, 6, 'completed');
    let shown = await plan();
    expect(shown).toContain('进行中 · 1/6');
    expect(shown).toContain('first-5');
    expect(shown).not.toMatch(/first-[1-4]|first agent|已完成前/);
    // Finishing it now counts; deleting a step takes it off the list.
    tasks.update(at, 5, 'completed');
    tasks.update(at, 10, 'deleted');
    shown = await plan();
    expect(shown).toContain('进行中 · 2/5');
    expect(shown).not.toContain('second-10');
    // A subagent of this turn is listed, the two finished before it are not.
    tasks.subagent(at, 'agent-3', 'second agent', false);
    shown = await plan();
    expect(shown).toContain('second agent');
    expect(shown).not.toContain('first agent');
  });

  it('freezes a visible card on disconnect and accepts the recovered native terminal', async () => {
    const ds = session();
    const send = vi.fn(async () => 'om_existing');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
    await settleTurnReplyCards(ds);
    expect(send).toHaveBeenCalledTimes(1);
    expect(vi.mocked(updateMessage).mock.calls.at(-1)?.[2]).toContain('执行状态待确认');
    expect(observePublishedGroupMessage).toHaveBeenCalledWith('app_mode', expect.objectContaining({
      message_id: 'om_existing', chat_id: 'oc_mode', body: { content: vi.mocked(updateMessage).mock.calls.at(-1)![2] },
    }));
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'terminal', phase: 'completed', durationMs: 2500 }, send);
    expect(vi.mocked(updateMessage).mock.calls.at(-1)?.[2]).toContain('已完成');
    expect(new TurnReplyCardStore(dir).read({ larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' })?.durationMs).toBe(2500);
  });

  it.each(['claude-code', 'codex', 'grok', 'traex', 'pi', 'kimi'] as const)('keeps %s live narration when queued snapshots end in tool calls', async cliId => {
    const ds = session();
    ds.session.cliId = cliId;
    const send = vi.fn(async (_body: string) => 'om_reply');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
    const entries: CotEntry[] = [
      { kind: 'text', text: 'NARRATION_A' },
      { kind: 'tool_call', id: 'pwd', name: 'Bash', args: '{}', subject: 'pwd' },
      { kind: 'tool_result', id: 'pwd', result: '/tmp' },
    ];
    queueTurnReplyTools(ds, { turnId: 'om_mode', entries: entries.slice(0, 1) }, send, () => true);
    queueTurnReplyTools(ds, { turnId: 'om_mode', entries }, send, () => true);
    await flushTurnReplyTools(ds, 'om_mode');
    const liveText = () => JSON.parse(vi.mocked(updateMessage).mock.calls.at(-1)![2]).body.elements
      .filter((element: any) => element.tag === 'markdown').map((element: any) => element.content).join('\n');
    expect(liveText()).toContain('💭 NARRATION_A');
    expect(liveText()).toContain('**Bash** ✓ · pwd');

    entries.push({ kind: 'tool_call', id: 'files', name: 'Read', args: '{}', subject: 'README.md' });
    queueTurnReplyTools(ds, { turnId: 'om_mode', entries }, send, () => true);
    await flushTurnReplyTools(ds, 'om_mode');
    expect(liveText()).toContain('💭 NARRATION_A');

    entries.push({ kind: 'text', text: 'NARRATION_B' },
      { kind: 'tool_call', id: 'time', name: 'Bash', args: '{}', subject: 'date' });
    queueTurnReplyTools(ds, { turnId: 'om_mode', entries }, send, () => true);
    await flushTurnReplyTools(ds, 'om_mode');
    expect(liveText()).toContain('💭 NARRATION_B');
    expect(liveText()).not.toContain('NARRATION_A');
    expect(send).toHaveBeenCalledTimes(1);
    expect(vi.mocked(updateMessage).mock.calls.every(call => call[1] === 'om_reply')).toBe(true);
  });

  it('turns a Kimi wire log into one dynamic card with activity and a single explicit final', async () => {
    const ds = session();
    ds.session.cliId = 'kimi';
    expect(replyCardModeFor(ds)).toBe('unified');
    const home = mkdtempSync(join(tmpdir(), 'botmux-kimi-card-'));
    try {
      const marker = `<session_id>${ds.session.sessionId}</session_id>`;
      const kimi = makeKimiSession(home, { id: 'session_k', workDir: home, lastPrompt: `${marker}\nold`, records: toolTurn(0, `${marker}\nold`) });
      const observer = new KimiActivityObserver({
        botmuxSessionId: ds.session.sessionId, workingDir: home, env: { KIMI_CODE_HOME: home },
        resume: true, onEntries: () => {}, pollIntervalMs: 60_000,
      });
      observer.start();
      const send = vi.fn(async (_body: string) => 'om_reply');
      await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
      kimi.append(toolTurn(1, `${marker}\ninspect`));
      const entries = observer.drain();
      observer.stop();
      queueTurnReplyTools(ds, { turnId: 'om_mode', entries }, send, () => true);
      await flushTurnReplyTools(ds, 'om_mode');
      const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' };
      expect(new TurnReplyCardStore(dir).read(key)).toMatchObject({ phase: 'working',
        tools: [{ id: 'tool_a', name: 'Bash', subject: 'ls -la src', completed: true }] });
      const live = vi.mocked(updateMessage).mock.calls.at(-1)![2];
      expect(live).toContain('Need to look at the repo first.');
      expect(live).toContain('**Bash** ✓ · ls -la src');
      // The closing answer arrives once, through `botmux send` (explicit).
      const card = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'FINAL_ANSWER' }] } });
      await updateTurnReplyCard(ds, 'om_mode', { kind: 'final', text: 'FINAL_ANSWER', card, source: 'explicit' }, send);
      await updateTurnReplyCard(ds, 'om_mode', { kind: 'terminal', phase: 'completed', durationMs: 1200 }, send);
      const done = vi.mocked(updateMessage).mock.calls.at(-1)![2];
      expect(done.match(/FINAL_ANSWER/g)).toHaveLength(1);
      expect(done).not.toContain('There are two files');
      expect(new TurnReplyCardStore(dir).read(key)).toMatchObject({ phase: 'completed', finalText: 'FINAL_ANSWER' });
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('uses the replacement worker sender and ownership when coalescing tool updates', async () => {
    const ds = session();
    const oldSend = vi.fn(async (_body: string) => 'old_card');
    const newSend = vi.fn(async (_body: string) => 'new_card');
    queueTurnReplyTools(ds, { turnId: 'om_mode', entries: [
      { kind: 'tool_call', id: 'old', name: 'Read', args: '{}', subject: 'old.md' },
    ] }, oldSend, () => false);
    queueTurnReplyTools(ds, { turnId: 'om_mode', entries: [
      { kind: 'tool_call', id: 'new', name: 'Read', args: '{}', subject: 'new.md' },
    ] }, newSend, () => true);
    await expect(flushTurnReplyTools(ds, 'om_mode')).resolves.toBeUndefined();
    expect(oldSend).not.toHaveBeenCalled();
    expect(newSend).toHaveBeenCalledTimes(1);
    expect(newSend.mock.calls[0]?.[0]).toContain('new.md');
  });

  it('flushes the new snapshot even when an earlier in-flight update loses ownership', async () => {
    const ds = session();
    const send = vi.fn(async (_body: string) => 'om_card');
    let oldOwns = true;
    queueTurnReplyTools(ds, { turnId: 'om_mode', entries: [
      { kind: 'tool_call', id: 'old', name: 'Read', args: '{}', subject: 'old.md' },
    ] }, send, () => oldOwns);
    const first = flushTurnReplyTools(ds, 'om_mode').catch(error => error);
    oldOwns = false;
    queueTurnReplyTools(ds, { turnId: 'om_mode', entries: [
      { kind: 'tool_call', id: 'new', name: 'Read', args: '{}', subject: 'latest.md' },
    ] }, send, () => true);
    const next = flushTurnReplyTools(ds, 'om_mode').catch(error => error);
    expect(await first).toBeInstanceOf(Error);
    const result = await next;
    // Drain a remaining timer as well when this regression is run against the old code.
    await flushTurnReplyTools(ds, 'om_mode');
    expect(result).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toContain('latest.md');
  });

  it('preserves quiet delivery for an already accepted final-only turn on disconnect', async () => {
    const ds = session();
    new TurnReplyCardStore(dir).prepareSync({ larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_mode' }, {
      mode: 'final-only', chatId: ds.chatId, rootId: ds.session.rootMessageId,
    });
    const send = vi.fn(async () => 'unused');
    await updateTurnReplyCard(ds, 'om_mode', { kind: 'start' }, send);
    await settleTurnReplyCards(ds);
    expect(send).not.toHaveBeenCalled();
    expect(updateMessage).not.toHaveBeenCalled();
  });
});

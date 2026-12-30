/**
 * Regression suite: preserve mentions of the reading bot (and other participants)
 * across Feishu read-only history / quoted / topic / dashboard paths, including
 * inline mentions, standalone mentions, missing display names filled from local
 * app-scoped bot metadata, interactive cards, rich posts, link/code protection,
 * privacy boundaries, and live-waking negative controls.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { parseHistoryReadOptions, readHistoryMessages } from '../src/cli/history-read.js';
import { renderQuotedMessage, type ExpandMergeForwardFn } from '../src/cli/quoted-render.js';
import {
  extractPostAtParticipants,
  messageMentionsBot,
  parseApiMessage,
  parseEventMessage,
  resolveEventCard,
  resolveMentions,
  resolveMergedCardContent,
  stripBotMentions,
  stripCommandLaneMentions,
  stripLeadingMentions,
} from '../src/im/lark/message-parser.js';
import { classifySlash } from '../src/core/command-router.js';
import { renderQuoteTranscript } from '../src/services/quote-transcript.js';
import { groupChatMessagesIntoTopics } from '../src/services/quote-topic-picker.js';
import {
  buildStructuredHistoryMessage,
  handleSessionHistoryGet,
  parsePostParts,
  parseInlineTextParts,
  type SessionHistoryRouteDeps,
  type SessionHistorySessionRecord,
} from '../src/dashboard/session-history-structured.js';

const APP_ID = 'cli_scout_app';
const BOT_OPEN_ID = 'ou_scout_self';
const OTHER_APP_ID = 'cli_other_app';
const OTHER_BOT_OPEN_ID = 'ou_other_bot_scope';
const CHAT_ID = 'oc_release_room';

const originalDataDir = config.session.dataDir;
const tempDirs: string[] = [];

function useTempDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-history-mention-'));
  tempDirs.push(dir);
  config.session.dataDir = dir;
  return dir;
}

function registerLocalBot(opts: {
  appId: string;
  openId?: string;
  botName?: string;
  displayName?: string;
}) {
  const state = registerBot({
    larkAppId: opts.appId,
    larkAppSecret: 'test-secret',
    cliId: 'claude-code',
    ...(opts.displayName ? { displayName: opts.displayName } : {}),
  });
  if (opts.openId) state.botOpenId = opts.openId;
  if (opts.botName) state.botName = opts.botName;
  return state;
}

function restMessage(
  id: string,
  msgType: string,
  content: unknown,
  extra: Record<string, unknown> = {},
) {
  return {
    message_id: id,
    msg_type: msgType,
    create_time: '1700000000000',
    root_id: 'om_root',
    sender: { id: 'ou_alice', sender_type: 'user', sender_name: 'Alice' },
    body: { content: typeof content === 'string' ? content : JSON.stringify(content) },
    ...extra,
  };
}

function makeMockRes() {
  let statusCode = 0;
  let body = Buffer.alloc(0);
  const res = {
    writeHead(status: number) {
      statusCode = status;
      return res;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      }
      return res;
    },
  } as unknown as ServerResponse;
  return {
    res,
    get status() { return statusCode; },
    json() { return JSON.parse(body.toString('utf8')); },
  };
}

afterEach(() => {
  __testOnly_resetBotRegistry();
  config.session.dataDir = originalDataDir;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Feishu history read-back preserves mentions of the reading bot', () => {
  it('keeps inline and standalone self-mentions in botmux history (full, index, and query), filling missing names from local bot identity', async () => {
    registerLocalBot({ appId: APP_ID, openId: BOT_OPEN_ID, botName: 'Scout' });
    const raw = [
      restMessage('om_ask', 'text', { text: '发布前请先问 @_user_1 确认一下' }, {
        create_time: '1700000001000',
        mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id', name: 'Release Scout' }],
      }),
      restMessage('om_ping_nameless', 'text', { text: '@_user_1' }, {
        create_time: '1700000002000',
        mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id' }],
      }),
      restMessage('om_inline_nameless', 'text', { text: '让 @_user_1 和 @_user_2 一起核对' }, {
        create_time: '1700000003000',
        mentions: [
          { key: '@_user_1', id: APP_ID, id_type: 'app_id', name: '' },
          { key: '@_user_2', id: 'ou_bob', id_type: 'open_id', name: 'Bob' },
        ],
      }),
    ];
    const deps = {
      expandMergeForward: vi.fn<ExpandMergeForwardFn>(async () => ({ extraResources: [] })),
      resolveMergedCard: vi.fn(async () => null),
    };

    const full = await readHistoryMessages(APP_ID, raw, parseHistoryReadOptions([]), false, deps);
    expect(full.messages.map(m => m.content)).toEqual([
      '发布前请先问 @Release Scout 确认一下',
      '@Scout',
      '让 @Scout 和 @Bob 一起核对',
    ]);

    const indexed = await readHistoryMessages(APP_ID, raw, parseHistoryReadOptions(['--view', 'index']), false, deps);
    expect(indexed.messages.map(m => (m as any).preview)).toEqual([
      '发布前请先问 @Release Scout 确认一下',
      '@Scout',
      '让 @Scout 和 @Bob 一起核对',
    ]);

    const queried = await readHistoryMessages(APP_ID, raw, parseHistoryReadOptions(['--query', 'Release Scout']), false, deps);
    expect(queried.messages.map(m => m.messageId)).toEqual(['om_ask']);
  });

  it('fills missing self-mention display names from local bots-info.json when in-memory bot registry has no botName (CLI subprocess path)', async () => {
    const dir = useTempDataDir();
    writeFileSync(join(dir, 'bots-info.json'), JSON.stringify([
      { larkAppId: APP_ID, botOpenId: BOT_OPEN_ID, botName: 'Release Helper', cliId: 'claude-code' },
    ]));
    const raw = [
      restMessage('om_cli_ping', 'text', { text: '@_user_1' }, {
        mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id' }],
      }),
    ];
    const deps = {
      expandMergeForward: vi.fn<ExpandMergeForwardFn>(async () => ({ extraResources: [] })),
      resolveMergedCard: vi.fn(async () => null),
    };

    const result = await readHistoryMessages(APP_ID, raw, parseHistoryReadOptions([]), false, deps);
    expect(result.messages[0]?.content).toBe('@Release Helper');
  });

  it('preserves mentions in botmux quoted for text, post, and merged interactive cards without leaking raw IDs or <at> tags', async () => {
    registerLocalBot({ appId: APP_ID, openId: BOT_OPEN_ID, botName: 'Scout' });
    const noExpand = vi.fn<ExpandMergeForwardFn>(async () => ({ extraResources: [] }));

    const textOut = await renderQuotedMessage(
      APP_ID,
      restMessage('om_q_text', 'text', { text: '请先找 @_user_1 复核' }, {
        mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id' }],
      }),
      noExpand,
    );
    expect(textOut.content).toBe('请先找 @Scout 复核');

    const postOut = await renderQuotedMessage(
      APP_ID,
      restMessage('om_q_post', 'post', {
        zh_cn: {
          title: '发布检查',
          content: [[
            { tag: 'text', text: '请 ' },
            { tag: 'at', user_id: '@_user_1', user_name: '' },
            { tag: 'text', text: ' 确认' },
          ]],
        },
      }, {
        mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id' }],
      }),
      noExpand,
    );
    expect(postOut.content).toBe('发布检查\n请 @Scout 确认');

    const formatA = {
      title: '发布卡',
      elements: [[{ tag: 'text', text: '请 @_user_1 确认发布' }]],
    };
    const formatB = {
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: '发布卡' } },
      body: {
        elements: [{ tag: 'markdown', content: '请 <at id=ou_sender_scoped_scout></at> 确认发布' }],
      },
    };
    const readDetail = vi.fn(async (_appId: string, _mid: string, opts?: { userCardContent?: boolean }) => ({
      items: [{
        message_id: 'om_q_card',
        msg_type: 'interactive',
        mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id' }],
        body: { content: JSON.stringify(opts?.userCardContent === false ? formatA : formatB) },
      }],
    }));
    const cardOut = await renderQuotedMessage(
      APP_ID,
      restMessage('om_q_card', 'interactive', formatA, {
        mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id' }],
      }),
      noExpand,
      (appId, messageId, numberer) =>
        resolveMergedCardContent(appId, messageId, numberer, undefined, readDetail as any),
    );
    expect(cardOut.content).toBe('[卡片: 发布卡]\n请 @Scout 确认发布');
    expect(cardOut.content).not.toContain('<at');
    expect(cardOut.content).not.toContain('ou_sender_scoped_scout');
  });

  it('preserves inline and standalone self-mentions in /quote topic picker titles and transcripts', () => {
    registerLocalBot({ appId: APP_ID, openId: BOT_OPEN_ID, botName: 'Scout' });
    const raw = [
      restMessage('om_topic_root', 'text', { text: '@_user_1 发布前检查清单' }, {
        thread_id: 'omt_release',
        root_id: undefined,
        create_time: '1700000001000',
        mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id', name: 'Release Scout' }],
      }),
      restMessage('om_topic_ping', 'text', { text: '@_user_1' }, {
        thread_id: 'omt_release',
        root_id: 'om_topic_root',
        create_time: '1700000002000',
        mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id' }],
      }),
      restMessage('om_topic_inline', 'text', { text: '已经交给 @_user_1 跟进' }, {
        thread_id: 'omt_release',
        root_id: 'om_topic_root',
        create_time: '1700000003000',
        mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id' }],
      }),
    ];

    const topics = groupChatMessagesIntoTopics(raw, [], APP_ID);
    expect(topics[0]?.title).toBe('@Release Scout 发布前检查清单');

    const transcript = renderQuoteTranscript(raw, topics[0]!.title, undefined, false, APP_ID);
    expect(transcript.rendered).toBe(3);
    expect(transcript.text).toContain('Alice: @Release Scout 发布前检查清单');
    expect(transcript.text).toContain('Alice: @Scout');
    expect(transcript.text).toContain('Alice: 已经交给 @Scout 跟进');
  });

  it('fills nameless self-mention in Dashboard structured history content, parts, and mentions without extra API calls', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess_1',
      chatId: CHAT_ID,
      rootMessageId: 'om_root',
      scope: 'thread',
      larkAppId: APP_ID,
    };
    const getUserProfile = vi.fn(async () => null);
    const listChatBotMembers = vi.fn(async () => []);
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: () => session,
      resolveAppId: () => APP_ID,
      isTransportEnabled: () => true,
      readBotInfosRaw: () => [],
      getSelfIdentity: () => ({ botOpenId: BOT_OPEN_ID, botName: 'Scout' }),
      errorText: err => String(err),
      listSessionMessagesPage: vi.fn(async () => ({
        messages: [
          restMessage('om_dash_ping', 'text', { text: '@_user_1' }, {
            mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id' }],
          }),
          restMessage('om_dash_ask', 'text', { text: '请 @_user_1 先看下变更' }, {
            mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id' }],
          }),
        ],
        hasMore: false,
      })) as any,
      getUserProfile: getUserProfile as any,
      listChatBotMembers: listChatBotMembers as any,
      redactMessage: raw => raw,
    };

    const res = makeMockRes();
    await handleSessionHistoryGet(
      { url: '/api/sessions/sess_1/history', method: 'GET', headers: {} } as IncomingMessage,
      res.res,
      'sess_1',
      deps,
    );

    expect(res.status).toBe(200);
    const body = res.json();
    expect(body.messages[0]).toMatchObject({
      content: '@Scout',
      parts: [{ type: 'mention', key: '@_user_1', name: 'Scout', id: BOT_OPEN_ID }],
      mentions: [expect.objectContaining({ key: '@_user_1', name: 'Scout', openId: BOT_OPEN_ID })],
    });
    expect(body.messages[1].content).toBe('请 @Scout 先看下变更');
    expect(body.messages[1].parts).toEqual([
      { type: 'text', text: '请 ' },
      { type: 'mention', key: '@_user_1', name: 'Scout', id: BOT_OPEN_ID },
      { type: 'text', text: ' 先看下变更' },
    ]);
    // Must not issue a user profile lookup for the bot mention target.
    expect(getUserProfile).not.toHaveBeenCalledWith(APP_ID, BOT_OPEN_ID);
  });

  it('protects HTTP(S) URLs, inline code spans, and fenced code blocks while resolving visible mentions', () => {
    registerLocalBot({ appId: APP_ID, openId: BOT_OPEN_ID, botName: 'Scout' });
    const rawText = [
      '```json',
      '{"text": "@_user_1", "tag": "<at id=ou_scout_self></at>"}',
      '```',
      '示例 `@_user_1` 和 `<at id=ou_scout_self></at>` 不要改，文档见 https://example.com/docs/@_user_1?ref=1 ，请 @_user_1 确认。',
    ].join('\n');

    const parsed = parseApiMessage(
      restMessage('om_code_url', 'text', { text: rawText }, {
        mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id' }],
      }),
      undefined,
      { resolveMentions: true, larkAppId: APP_ID },
    );

    expect(parsed.content).toBe([
      '```json',
      '{"text": "@_user_1", "tag": "<at id=ou_scout_self></at>"}',
      '```',
      '示例 `@_user_1` 和 `<at id=ou_scout_self></at>` 不要改，文档见 https://example.com/docs/@_user_1?ref=1 ，请 @Scout 确认。',
    ].join('\n'));

    // Rich post: flattened @_user_1 in normal text resolves while style:['code'] stays literal.
    const postParsed = parseApiMessage(
      restMessage('om_post_code_style', 'post', {
        zh_cn: {
          title: '',
          content: [[
            { tag: 'text', text: '占位符 ' },
            { tag: 'text', text: '@_user_1', style: ['code'] },
            { tag: 'text', text: ' 保持原样，请 @_user_1 查看 https://example.com/@_user_1' },
          ]],
        },
      }, {
        mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id' }],
      }),
      undefined,
      { resolveMentions: true, larkAppId: APP_ID },
    );
    expect(postParsed.content).toBe('占位符 @_user_1 保持原样，请 @Scout 查看 https://example.com/@_user_1');
  });

  it('enforces privacy and app-scoped open_id boundaries: never leaks raw IDs or cross-app bot names', () => {
    // Another bot has a different app scope, and the reading bot itself has NO displayName/botName.
    registerLocalBot({ appId: OTHER_APP_ID, openId: OTHER_BOT_OPEN_ID, botName: 'OtherBot' });
    registerLocalBot({ appId: APP_ID, openId: BOT_OPEN_ID });

    const crossAppMsg = parseApiMessage(
      restMessage('om_cross_scope', 'text', { text: '问 @_user_1 和 @_user_2' }, {
        mentions: [
          { key: '@_user_1', id: OTHER_BOT_OPEN_ID, id_type: 'open_id' },
          { key: '@_user_2', id: BOT_OPEN_ID, id_type: 'open_id' },
        ],
      }),
      undefined,
      { resolveMentions: true, larkAppId: APP_ID },
    );
    expect(crossAppMsg.content).toBe('问 和');
    expect(crossAppMsg.content).not.toContain('OtherBot');
    expect(crossAppMsg.content).not.toContain(APP_ID);
    expect(crossAppMsg.content).not.toContain(BOT_OPEN_ID);
    expect(crossAppMsg.content).not.toContain(OTHER_BOT_OPEN_ID);
    expect(crossAppMsg.content).not.toContain('@_user_');

    // Nameless unknown user in a cross-app card must not steal the next person's name.
    const cardWithNameless = {
      schema: '2.0',
      body: {
        elements: [{
          tag: 'markdown',
          content: '<at id=ou_sender_unknown></at> 和 <at id=ou_sender_alice>Alice</at>',
        }],
      },
    };
    const parsedCard = parseApiMessage(
      restMessage('om_no_steal', 'interactive', cardWithNameless, {
        mentions: [
          { key: '@_user_1', id: 'ou_unknown_user', id_type: 'open_id' },
          { key: '@_user_2', id: 'ou_alice', id_type: 'open_id', name: 'Alice' },
        ],
      }),
      undefined,
      { resolveMentions: true, larkAppId: APP_ID },
    );
    expect(parsedCard.content).toBe('和 @Alice');
    expect(parsedCard.content).not.toContain('@Alice 和 @Alice');
  });

  it('negative control: preserves live waking, @-gating, and command-lane stripping semantics unchanged', () => {
    registerLocalBot({ appId: APP_ID, openId: BOT_OPEN_ID, botName: 'Scout' });
    const liveEvent = {
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: {
        message_id: 'om_live_cmd',
        chat_id: CHAT_ID,
        chat_type: 'group',
        message_type: 'text',
        create_time: '1700000005000',
        content: JSON.stringify({ text: '@_user_1 /status 请保留 `@_user_1`' }),
        mentions: [{ key: '@_user_1', name: 'Scout', id: { open_id: BOT_OPEN_ID } }],
      },
    };

    expect(messageMentionsBot(liveEvent.message, APP_ID, BOT_OPEN_ID)).toBe(true);
    const { parsed } = parseEventMessage(liveEvent);
    expect(parsed.content).toBe('@Scout /status 请保留 `@_user_1`');
    expect(stripLeadingMentions(parsed.content, parsed.mentions)).toBe('/status 请保留 `@_user_1`');
    expect(stripCommandLaneMentions(parsed.content, parsed.mentions, { botOpenId: BOT_OPEN_ID, larkAppId: APP_ID }))
      .toBe('/status 请保留 `@_user_1`');
    expect(stripBotMentions('请帮我处理 @Scout', parsed.mentions, { botOpenId: BOT_OPEN_ID, larkAppId: APP_ID }))
      .toBe('请帮我处理');

    // Post inline at-participant extraction remains unchanged.
    const postParticipants = extractPostAtParticipants({
      content: JSON.stringify({
        zh_cn: { content: [[{ tag: 'at', user_id: BOT_OPEN_ID, user_name: 'Scout' }]] },
      }),
    });
    expect(postParticipants).toEqual([
      expect.objectContaining({ openId: BOT_OPEN_ID, name: 'Scout' }),
    ]);
  });

  it('enables mention resolution by default for API messages with mentions and honors explicit opt-out', () => {
    registerLocalBot({ appId: APP_ID, openId: BOT_OPEN_ID, botName: 'Scout' });
    const named = restMessage('om_default_named', 'text', { text: '问 @_user_1' }, {
      mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id', name: 'Scout' }],
    });
    // No options at all: the presence of a mentions array turns resolution on.
    expect(parseApiMessage(named).content).toBe('问 @Scout');

    const nameless = restMessage('om_default_nameless', 'text', { text: '@_user_1' }, {
      mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id' }],
    });
    expect(parseApiMessage(nameless).content).toBe('@Scout');

    // Explicit opt-out keeps the pre-PR stripping behavior; caller-supplied
    // name context must not resolve entries while resolution is disabled.
    const disabled = parseApiMessage(nameless, undefined, {
      resolveMentions: false,
      larkAppId: APP_ID,
      mentionNames: new Map([[BOT_OPEN_ID, 'Scout']]),
    });
    expect(disabled.content).toBe('');

    const mapOnlyTag = parseApiMessage(
      restMessage('om_disabled_tag', 'text', { text: '<at id="ou_map_only"></at>' }),
      undefined,
      { resolveMentions: false, mentionNames: new Map([['ou_map_only', 'MapOnly']]) },
    );
    expect(mapOnlyTag.content).not.toContain('@MapOnly');
    expect(mapOnlyTag.content).toContain('<at');
  });

  it('keeps Dashboard code-styled post text literal instead of emitting mention parts', () => {
    const postPayload = {
      zh_cn: {
        content: [[
          { tag: 'text', text: '@_user_1', style: ['code'] },
          { tag: 'text', text: ' @_user_1' },
        ]],
      },
    };
    const mentions = [{ key: '@_user_1', name: 'Scout', id: BOT_OPEN_ID, openId: BOT_OPEN_ID }];
    const parts = parsePostParts(JSON.stringify(postPayload), mentions as any);
    const paragraph = parts.find(p => p.type === 'paragraph') as { children: any[] };
    expect(paragraph.children).toEqual([
      { type: 'text', text: '@_user_1', style: ['code'] },
      { type: 'text', text: ' ' },
      { type: 'mention', key: '@_user_1', name: 'Scout', id: BOT_OPEN_ID },
    ]);
  });

  it('does not backfill local names on the live event path (flat text and post at nodes)', () => {
    registerLocalBot({ appId: APP_ID, openId: BOT_OPEN_ID, botName: 'Scout' });

    // Flat custom-key mention with a blank platform name: the registry name must
    // not rewrite the event payload, otherwise the command lane gains a leading
    // @Scout that strips to a slash command.
    const flatEvent = {
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: {
        message_id: 'om_live_flat', chat_id: CHAT_ID, chat_type: 'group', message_type: 'text',
        create_time: '1700000000000',
        content: JSON.stringify({ text: '@Botmux开发者(Claude) /status' }),
        mentions: [{ key: '@Botmux开发者(Claude)', id: { open_id: BOT_OPEN_ID }, name: '' }],
      },
    };
    const flat = parseEventMessage(flatEvent as any);
    expect(flat.parsed.content).toBe('@Botmux开发者(Claude) /status');
    expect(flat.parsed.content).not.toContain('@Scout');
    const flatLane = stripCommandLaneMentions(
      flat.parsed.content,
      flat.parsed.mentions as any,
      { botOpenId: BOT_OPEN_ID, larkAppId: APP_ID },
    );
    expect(flatLane).not.toMatch(/^\/status/);

    // Post `at` node without user_name stays `@unknown` on the event path.
    const postEvent = {
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: {
        message_id: 'om_live_post', chat_id: CHAT_ID, chat_type: 'group', message_type: 'post',
        create_time: '1700000000000',
        content: JSON.stringify({ zh_cn: { content: [[
          { tag: 'at', user_id: BOT_OPEN_ID },
          { tag: 'text', text: ' /status' },
        ]] } }),
        mentions: [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: '' }],
      },
    };
    const post = parseEventMessage(postEvent as any);
    expect(post.parsed.content).toBe('@unknown /status');
    expect(post.parsed.content).not.toContain('Scout');
    const postLane = stripCommandLaneMentions(
      post.parsed.content,
      post.parsed.mentions as any,
      { botOpenId: BOT_OPEN_ID, larkAppId: APP_ID },
    );
    expect(postLane).not.toMatch(/^\/status/);
  });

  it('fails closed on app-scoped open_id without larkAppId when multiple bots are registered', () => {
    registerLocalBot({ appId: OTHER_APP_ID, openId: OTHER_BOT_OPEN_ID, botName: 'OtherBot' });
    registerLocalBot({ appId: APP_ID, openId: BOT_OPEN_ID, botName: 'Scout' });

    const crossApp = parseApiMessage(
      restMessage('om_cross_no_app', 'text', { text: '问 @_user_1' }, {
        mentions: [{ key: '@_user_1', id: OTHER_BOT_OPEN_ID, id_type: 'open_id' }],
      }),
    );
    expect(crossApp.content).toBe('问');
    expect(crossApp.content).not.toContain('OtherBot');

    // A single-bot registry is unambiguous even without app context.
    __testOnly_resetBotRegistry();
    registerLocalBot({ appId: APP_ID, openId: BOT_OPEN_ID, botName: 'Scout' });
    const single = parseApiMessage(
      restMessage('om_single_no_app', 'text', { text: '@_user_1' }, {
        mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id' }],
      }),
    );
    expect(single.content).toBe('@Scout');
  });

  it('strips unresolved placeholders from history post text nodes and aligns Dashboard parts', () => {
    registerLocalBot({ appId: APP_ID, openId: BOT_OPEN_ID, botName: 'Scout' });
    const parsed = parseApiMessage(
      restMessage('om_post_unknown', 'post', {
        zh_cn: { content: [[{ tag: 'text', text: '请 @_user_1 确认' }]] },
      }, {
        mentions: [{ key: '@_user_1', id: 'ou_unknown_guest', id_type: 'open_id' }],
      }),
      undefined,
      { resolveMentions: true, larkAppId: APP_ID },
    );
    expect(parsed.content).toBe('请 确认');
    expect(parsed.content).not.toContain('@_user_');

    // Dashboard structured parts must not retain the raw placeholder either.
    const parts = parseInlineTextParts('请 @_user_1 确认', []);
    expect(JSON.stringify(parts)).not.toContain('@_user_1');
    expect(parts.every(p => p.type === 'text')).toBe(true);
    expect(parts.map(p => (p as any).text).join('')).toBe('请 确认');
  });

  it('Dashboard parts match content for custom mention keys and @_all', () => {
    const mentions = [
      { key: '@Botmux开发者(Claude)', name: 'Scout', id: BOT_OPEN_ID, openId: BOT_OPEN_ID },
      { key: '@_all', name: '所有人', id: 'all' },
    ];
    const parts = parseInlineTextParts('请 @Botmux开发者(Claude) 确认 @_all', mentions as any);
    const names = parts
      .filter(p => p.type === 'mention')
      .map(p => (p as any).name);
    expect(names).toEqual(['Scout', '所有人']);
    expect(parts.filter(p => p.type === 'text').map(p => (p as any).text).join(''))
      .not.toContain('@Botmux开发者(Claude)');
    // The same custom key inside inline code stays literal (protected span).
    const codeParts = parseInlineTextParts('`@Botmux开发者(Claude)`', mentions as any);
    expect(codeParts.some(p => p.type === 'text' && (p as any).text.includes('@Botmux开发者(Claude)'))).toBe(true);
  });

  it('forwards enableLocalFill:false through parseApiMessage with and without larkAppId', () => {
    registerLocalBot({ appId: APP_ID, openId: BOT_OPEN_ID, botName: 'Scout' });
    const msg = restMessage('om_no_fill', 'text', { text: '@_user_1 /status' }, {
      mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id' }],
    });
    const withoutApp = parseApiMessage(msg, undefined, { resolveMentions: true, enableLocalFill: false });
    expect(withoutApp.content).toBe('/status');
    const withApp = parseApiMessage(msg, undefined, {
      resolveMentions: true,
      enableLocalFill: false,
      larkAppId: APP_ID,
    });
    expect(withApp.content).toBe('/status');
    // Default history behavior still fills from the local registry.
    const filled = parseApiMessage(msg, undefined, { resolveMentions: true });
    expect(filled.content).toBe('@Scout /status');
  });

  it('does not let the live card resolver borrow names from REST-detail mentions', async () => {
    const cardContent = JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: '请 @_user_1 确认' }] },
    });
    const readDetail = vi.fn(async () => ({
      items: [{
        message_id: 'om_live_card',
        msg_type: 'interactive',
        mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id', name: 'Release Scout' }],
        body: { content: cardContent },
      }],
    }));
    const data: any = {
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: {
        message_id: 'om_live_card', chat_id: CHAT_ID, message_type: 'interactive',
        create_time: '1700000000000', content: cardContent,
      },
    };
    await resolveEventCard(data, APP_ID, readDetail as any);
    const stored = JSON.parse(String(data.message.content));
    // The resolved text key is what parseEventMessage consumes; the raw card
    // JSON intentionally retains its original markdown for resource extraction.
    expect(stored.__botmux_card_text__).toBe('请 确认');
    expect(stored.__botmux_card_mention_names__).toEqual([]);
    expect(String(stored.__botmux_card_text__)).not.toContain('@Scout');
  });

  it('aligns Dashboard content and parts across custom keys, prefix overlaps, @_all literal vs mention, nameless entries, code, and URLs', async () => {
    registerLocalBot({ appId: APP_ID, openId: BOT_OPEN_ID, botName: 'Scout' });

    const renderPartsText = (parts: any[]): string => parts.map(p => {
      if (p.type === 'text') return p.text;
      if (p.type === 'link') return p.text || p.href;
      if (p.type === 'mention') return `@${p.name}`;
      if (p.type === 'paragraph') return renderPartsText(p.children ?? []);
      if (p.type === 'br') return '\n';
      return `[${p.type}]`;
    }).join('');

    // 1) Plain literal @_all without an @_all mention must stay plain text in BOTH content and parts.
    const literalAllMsg = restMessage('om_dash_literal_all', 'text', { text: '请 @_all 确认' });
    const literalAll = buildStructuredHistoryMessage(literalAllMsg, { larkAppId: APP_ID });
    expect(literalAll.content).toBe('请 @_all 确认');
    expect(renderPartsText(literalAll.parts!)).toBe('请 @_all 确认');
    expect(literalAll.parts).toEqual([{ type: 'text', text: '请 @_all 确认' }]);

    // 2) Real @_all broadcast mention (even without name) resolves consistently with isAll:true.
    const realAllMsg = restMessage('om_dash_real_all', 'text', { text: '请 @_all 确认' }, {
      mentions: [{ key: '@_all', id: 'all', id_type: 'open_id' }],
    });
    const realAll = buildStructuredHistoryMessage(realAllMsg, { larkAppId: APP_ID });
    expect(realAll.content).toBe('请 @所有人 确认');
    expect(realAll.parts).toEqual([
      { type: 'text', text: '请 ' },
      { type: 'mention', key: '@_all', name: '所有人', id: 'all', isAll: true },
      { type: 'text', text: ' 确认' },
    ]);

    // 3) Custom key with parentheses/Unicode filled locally + regex metacharacters + prefix overlap.
    const customMsg = restMessage(
      'om_dash_custom_combo',
      'text',
      { text: '请 @Botmux开发者(Claude)、@ext.+[v1]*? 看 @extXX[v1] 与 @Bot(Claude) @Bot 以及 @_user_、@_user_10！@_user_1000' },
      {
        mentions: [
          { key: '@Botmux开发者(Claude)', id: BOT_OPEN_ID, id_type: 'open_id', name: '' },
          { key: '@ext.+[v1]*?', id: 'ou_alice', id_type: 'open_id', name: 'Alice' },
          { key: '@Bot', id: 'ou_short', id_type: 'open_id', name: 'ShortBot' },
          { key: '@Bot(Claude)', id: 'ou_long', id_type: 'open_id', name: 'LongBot' },
          { key: '@_user_', id: 'ou_ext', id_type: 'open_id', name: '扩展' },
          { key: '@_user_10', id: 'ou_aming', id_type: 'open_id', name: '阿明' },
        ],
      },
    );
    const customStructured = buildStructuredHistoryMessage(customMsg, { larkAppId: APP_ID });
    expect(customStructured.content).toBe('请 @Scout、@Alice 看 @extXX[v1] 与 @LongBot @ShortBot 以及 @扩展、@阿明！');
    expect(renderPartsText(customStructured.parts!)).toBe(customStructured.content);

    // 4) Non-@ keys and nameless custom keys must never corrupt plain text or emit empty "@" mentions.
    expect(parseInlineTextParts('check status now', [{ key: 'status', name: 'Ignored' } as any]))
      .toEqual([{ type: 'text', text: 'check status now' }]);
    expect(parseInlineTextParts('请 @Ghost(Bot) 确认', [{ key: '@Ghost(Bot)', name: '' } as any]))
      .toEqual([{ type: 'text', text: '请 @Ghost(Bot) 确认' }]);

    // 5) Leading, middle, trailing, and standalone nameless @_user_1 align exactly with content.
    for (const [rawText, expected] of [
      ['@_user_1 审核', '审核'],
      ['请 @_user_1 审核', '请 审核'],
      ['审核 @_user_1', '审核'],
      ['@_user_1', ''],
    ] as const) {
      const s = buildStructuredHistoryMessage(
        restMessage(`om_dash_edge_${rawText.length}`, 'text', { text: rawText }, {
          mentions: [{ key: '@_user_1', id: 'ou_unknown_guest', id_type: 'open_id' }],
        }),
        { larkAppId: APP_ID },
      );
      expect(s.content).toBe(expected);
      expect(renderPartsText(s.parts!)).toBe(expected);
    }

    // 6) Code spans, post style:['code'], and URLs stay literal for custom keys, @_all, and @_user_1.
    const protectedMsg = restMessage(
      'om_dash_custom_protected',
      'text',
      {
        text: '请 `@Botmux开发者(Claude)`、https://example.com/@Botmux开发者(Claude)?k=@_all&u=@_user_1 与 @Botmux开发者(Claude) @_all @_user_1 确认',
      },
      {
        mentions: [
          { key: '@Botmux开发者(Claude)', id: BOT_OPEN_ID, id_type: 'open_id', name: '' },
          { key: '@_all', id: 'all', id_type: 'open_id' },
          { key: '@_user_1', id: 'ou_unknown_guest', id_type: 'open_id' },
        ],
      },
    );
    const protectedStructured = buildStructuredHistoryMessage(protectedMsg, { larkAppId: APP_ID });
    expect(protectedStructured.content).toBe(
      '请 `@Botmux开发者(Claude)`、https://example.com/@Botmux开发者(Claude)?k=@_all&u=@_user_1 与 @Scout @所有人 确认',
    );
    expect(renderPartsText(protectedStructured.parts!)).toBe(protectedStructured.content);

    const postCodeCustom = restMessage(
      'om_dash_post_custom_code',
      'post',
      {
        zh_cn: {
          content: [[
            { tag: 'text', text: '@Botmux开发者(Claude)', style: ['code'] },
            { tag: 'text', text: ' 请 @Botmux开发者(Claude) 确认' },
          ]],
        },
      },
      { mentions: [{ key: '@Botmux开发者(Claude)', id: BOT_OPEN_ID, id_type: 'open_id', name: '' }] },
    );
    const postStructured = buildStructuredHistoryMessage(postCodeCustom, { larkAppId: APP_ID });
    expect(postStructured.content).toBe('@Botmux开发者(Claude) 请 @Scout 确认');
    expect(renderPartsText(postStructured.parts!)).toBe(postStructured.content);
  });

  it('blocks new local backfill (including mentionNames on <at>) when enableLocalFill:false while preserving explicit names, legacy <at>, live post routing, and resolveMentions:false', async () => {
    registerLocalBot({ appId: APP_ID, openId: BOT_OPEN_ID, botName: 'Scout' });

    const explicitNamed = restMessage('om_explicit_named_keep', 'text', { text: '@_user_1 /status' }, {
      mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id', name: 'ExplicitScout' }],
    });
    expect(parseApiMessage(explicitNamed, undefined, {
      resolveMentions: true,
      larkAppId: APP_ID,
      enableLocalFill: false,
    }).content).toBe('@ExplicitScout /status');

    // Explicit mentionNames backfill on <at id=...> is blocked when enableLocalFill:false,
    // while legacy single-bot <at id=ou_scout_self> lookup remains unchanged.
    const mapOnlyAt = restMessage('om_map_only_at', 'text', { text: '<at id=ou_map_only></at> /status' }, { mentions: [] });
    expect(parseApiMessage(mapOnlyAt, undefined, {
      resolveMentions: true,
      mentionNames: new Map([['ou_map_only', 'MapOnly']]),
      enableLocalFill: false,
    }).content).toBe('/status');
    const legacyAt = restMessage('om_legacy_at', 'text', { text: '<at id=ou_scout_self></at> /status' }, { mentions: [] });
    expect(parseApiMessage(legacyAt, undefined, {
      resolveMentions: true,
      enableLocalFill: false,
    }).content).toBe('@Scout /status');

    // Post messages honor enableLocalFill:false while normal history read-back still resolves.
    const postNameless = restMessage('om_post_no_fill', 'post', {
      zh_cn: { content: [[{ tag: 'at', user_id: BOT_OPEN_ID }, { tag: 'text', text: ' @_user_1 /status' }]] },
    }, {
      mentions: [{ key: '@_user_1', id: BOT_OPEN_ID, id_type: 'open_id', name: 'Scout' }],
    });
    expect(parseApiMessage(postNameless, undefined, {
      resolveMentions: true,
      larkAppId: APP_ID,
      enableLocalFill: false,
    }).content).toBe('@unknown @_user_1 /status');
    const historyOut = await readHistoryMessages(
      APP_ID,
      [postNameless],
      parseHistoryReadOptions([]),
      false,
      {
        resolveMergedCard: vi.fn(async () => null),
        expandMergeForward: vi.fn<ExpandMergeForwardFn>(async () => ({ extraResources: [] })),
      },
    );
    expect(historyOut.messages.map(m => m.content)).toEqual(['@Scout @Scout /status']);

    // resolveMentions:false still overrides enableLocalFill:true.
    expect(parseApiMessage(explicitNamed, undefined, {
      resolveMentions: false,
      larkAppId: APP_ID,
      mentionNames: new Map([[BOT_OPEN_ID, 'Scout']]),
      enableLocalFill: true,
    }).content).toBe('/status');

    // Live flattened post command routing stays forward/no_slash, and multi-bot app isolation holds.
    const liveFlatPost = parseEventMessage({
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: {
        message_id: 'om_live_flat_post',
        chat_id: CHAT_ID,
        chat_type: 'group',
        message_type: 'post',
        create_time: '1700000012000',
        content: JSON.stringify({ zh_cn: { content: [[{ tag: 'text', text: '@_user_1 /status' }]] } }),
        mentions: [{ key: '@_user_1', name: 'Scout', id: { open_id: BOT_OPEN_ID } }],
      },
    } as any).parsed;
    const lane = stripCommandLaneMentions(liveFlatPost.content, liveFlatPost.mentions, {
      botOpenId: BOT_OPEN_ID,
      larkAppId: APP_ID,
    });
    expect(lane).toBe('@_user_1 /status');
    expect(classifySlash({
      text: lane,
      context: 'thread',
      phase: 'ready',
      passthrough: new Set(),
      coldStartPassthrough: new Set(),
      senderIsBot: false,
      acceptSlashFromBots: false,
    })).toEqual({ kind: 'forward', reason: 'no_slash' });

    registerLocalBot({ appId: OTHER_APP_ID, openId: OTHER_BOT_OPEN_ID, botName: 'OtherBot' });
    const otherAt = restMessage('om_other_at', 'text', { text: '<at id=ou_other_bot_scope></at> /status' }, { mentions: [] });
    expect(parseApiMessage(otherAt, undefined, {
      resolveMentions: true,
      larkAppId: APP_ID,
      enableLocalFill: false,
    }).content).toBe('/status');
  });

  it('matches declared numeric-prefix custom keys (@_user_1a, @_user_1ab, regex punctuation) without breaking short @_user_, numeric overlap, code/URL, @_all, opt-out, or live routing', async () => {
    registerLocalBot({ appId: APP_ID, openId: BOT_OPEN_ID, botName: 'Scout' });

    const renderPartsText = (parts: any[]): string => parts.map(p => {
      if (p.type === 'text') return p.text;
      if (p.type === 'link') return p.text || p.href;
      if (p.type === 'mention') return `@${p.name}`;
      if (p.type === 'paragraph') return renderPartsText(p.children ?? []);
      if (p.type === 'br') return '\n';
      return `[${p.type}]`;
    }).join('');

    // 1) Declared numeric-prefix + suffix custom keys (including nested lengths and regex punctuation)
    // alongside short prefix @_user_, overlapping numeric keys @_user_1 / @_user_10 / @_user_100,
    // unresolved @_user_1000, real @_all, inline code, and URL literals.
    const comboMentions = [
      { key: '@_user_1a', id: BOT_OPEN_ID, id_type: 'open_id', name: '' },
      { key: '@_user_1ab', id: 'ou_ab', id_type: 'open_id', name: 'ScoutAB' },
      { key: '@_user_10a', id: 'ou_ten_a', id_type: 'open_id', name: 'TenA' },
      { key: '@_user_1(x)+[1].*', id: 'ou_meta', id_type: 'open_id', name: 'MetaBot' },
      { key: '@_user_', id: 'ou_ext', id_type: 'open_id', name: '扩展' },
      { key: '@_user_1', id: 'ou_one', id_type: 'open_id', name: '一号' },
      { key: '@_user_10', id: 'ou_ten', id_type: 'open_id', name: '十号' },
      { key: '@_user_100', id: 'ou_hundred', id_type: 'open_id', name: '百号' },
      { key: '@_all', id: 'all', id_type: 'open_id' },
    ];
    const comboText = [
      '请 @_user_1a、@_user_1ab、@_user_10a、@_user_1(x)+[1].*、@_user_、@_user_1、@_user_10、@_user_100、@_user_1000 与 @_all',
      '核对 `@_user_1a` 和 https://example.com/@_user_1a?k=@_all',
    ].join(' ');
    const expectedCombo = [
      '请 @Scout、@ScoutAB、@TenA、@MetaBot、@扩展、@一号、@十号、@百号、 与 @所有人',
      '核对 `@_user_1a` 和 https://example.com/@_user_1a?k=@_all',
    ].join(' ');

    const textMsg = restMessage('om_num_prefix_text', 'text', { text: comboText }, { mentions: comboMentions });
    const postMsg = restMessage('om_num_prefix_post', 'post', {
      zh_cn: {
        content: [[
          { tag: 'text', text: comboText + ' ' },
          { tag: 'text', text: '@_user_1a', style: ['code'] },
        ]],
      },
    }, { mentions: comboMentions });

    // Normal history CLI read-back path:
    const historyRes = await readHistoryMessages(
      APP_ID,
      [textMsg, postMsg],
      parseHistoryReadOptions([]),
      false,
      {
        resolveMergedCard: vi.fn(async () => null),
        expandMergeForward: vi.fn<ExpandMergeForwardFn>(async () => ({ extraResources: [] })),
      },
    );
    expect(historyRes.messages[0]?.content).toBe(expectedCombo);
    expect(historyRes.messages[1]?.content).toBe(`${expectedCombo} @_user_1a`);

    // Dashboard structured content & parts alignment (both text and post):
    const dashText = buildStructuredHistoryMessage(textMsg, { larkAppId: APP_ID });
    expect(dashText.content).toBe(expectedCombo);
    expect(renderPartsText(dashText.parts ?? [])).toBe(expectedCombo);
    expect(dashText.parts?.some(p => p.type === 'mention' && p.key === '@_user_1a' && p.name === 'Scout')).toBe(true);
    expect(dashText.parts?.some(p => p.type === 'mention' && p.key === '@_user_1ab' && p.name === 'ScoutAB')).toBe(true);
    expect(dashText.parts?.some(p => p.type === 'mention' && p.key === '@_all' && p.isAll === true)).toBe(true);
    expect(dashText.parts?.some(p => p.type === 'link' && p.href === 'https://example.com/@_user_1a?k=@_all')).toBe(true);

    const dashPost = buildStructuredHistoryMessage(postMsg, { larkAppId: APP_ID });
    expect(dashPost.content).toBe(`${expectedCombo} @_user_1a`);
    expect(renderPartsText(dashPost.parts ?? [])).toBe(dashPost.content);

    // 2) Negative controls: no-metadata @_user_1a and literal @_all do not invent mentions.
    const noMetaMsg = restMessage('om_num_prefix_nometa', 'text', { text: '请 @_user_1a 和 @_all 确认' }, { mentions: [] });
    const noMetaDash = buildStructuredHistoryMessage(noMetaMsg, { larkAppId: APP_ID });
    expect(noMetaDash.content).toBe('请 a 和 @_all 确认');
    expect(renderPartsText(noMetaDash.parts ?? [])).toBe('请 a 和 @_all 确认');

    // 3) Declared nameless @_user_1a alongside named @_user_1 must strip whole without
    // truncating to @Alicea or orphan "a", aligned across text, post, and Dashboard parts.
    const namelessOverlapMentions = [
      { key: '@_user_1', id: 'ou_alice', id_type: 'open_id', name: 'Alice' },
      { key: '@_user_1a', id: 'ou_unknown_guest', id_type: 'open_id', name: '' },
    ];
    const namelessOverlapText = restMessage(
      'om_num_prefix_nameless_text',
      'text',
      { text: '请 @_user_1 和 @_user_1a 确认' },
      { mentions: namelessOverlapMentions },
    );
    const namelessOverlapPost = restMessage(
      'om_num_prefix_nameless_post',
      'post',
      { zh_cn: { content: [[{ tag: 'text', text: '请 @_user_1 和 @_user_1a 确认' }]] } },
      { mentions: namelessOverlapMentions },
    );
    expect(parseApiMessage(namelessOverlapText, undefined, { resolveMentions: true, larkAppId: APP_ID }).content)
      .toBe('请 @Alice 和 确认');
    expect(parseApiMessage(namelessOverlapPost, undefined, { resolveMentions: true, larkAppId: APP_ID }).content)
      .toBe('请 @Alice 和 确认');
    const namelessDashText = buildStructuredHistoryMessage(namelessOverlapText, { larkAppId: APP_ID });
    expect(namelessDashText.content).toBe('请 @Alice 和 确认');
    expect(renderPartsText(namelessDashText.parts ?? [])).toBe('请 @Alice 和 确认');
    const namelessDashPost = buildStructuredHistoryMessage(namelessOverlapPost, { larkAppId: APP_ID });
    expect(namelessDashPost.content).toBe('请 @Alice 和 确认');
    expect(renderPartsText(namelessDashPost.parts ?? [])).toBe('请 @Alice 和 确认');

    // 4) enableLocalFill:false blocks local backfill for nameless @_user_1a (strips whole cleanly),
    // and live post routing stays unchanged.
    const namelessCustom = restMessage('om_num_prefix_nofill', 'text', { text: '@_user_1a /status' }, {
      mentions: [{ key: '@_user_1a', id: BOT_OPEN_ID, id_type: 'open_id', name: '' }],
    });
    expect(parseApiMessage(namelessCustom, undefined, {
      resolveMentions: true,
      larkAppId: APP_ID,
      enableLocalFill: false,
    }).content).toBe('/status');

    const livePost = parseEventMessage({
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: {
        message_id: 'om_live_num_prefix_post',
        chat_id: CHAT_ID,
        chat_type: 'group',
        message_type: 'post',
        create_time: '1700000013000',
        content: JSON.stringify({ zh_cn: { content: [[{ tag: 'text', text: '@_user_1a /status' }]] } }),
        mentions: [{ key: '@_user_1a', name: 'Scout', id: { open_id: BOT_OPEN_ID } }],
      },
    } as any).parsed;
    const liveLane = stripCommandLaneMentions(livePost.content, livePost.mentions, {
      botOpenId: BOT_OPEN_ID,
      larkAppId: APP_ID,
    });
    expect(liveLane).toBe('@_user_1a /status');
    expect(classifySlash({
      text: liveLane,
      context: 'thread',
      phase: 'ready',
      passthrough: new Set(),
      coldStartPassthrough: new Set(),
      senderIsBot: false,
      acceptSlashFromBots: false,
    })).toEqual({ kind: 'forward', reason: 'no_slash' });
  });

  it('consumes a nameless placeholder slot before positional <at> fallback', () => {
    const mentions = [
      { key: '@_user_1', id: 'ou_unknown', id_type: 'open_id' },
      { key: '@_user_2', id: BOT_OPEN_ID, id_type: 'open_id', name: 'Alice' },
    ];
    // Single tag: the nameless @_user_1 slot is consumed by the literal key,
    // so the only remaining named slot (Alice) binds to the tag.
    expect(resolveMentions('@_user_1 <at id="ou_cross_a"></at>', mentions as any))
      .toBe('@Alice');
    // Two tags: Alice binds to the FIRST tag in document order; the extra tag
    // stays unresolved instead of Alice being shifted onto the second tag.
    expect(resolveMentions(
      '@_user_1 <at id="ou_cross_a"></at> 和 <at id="ou_cross_b"></at>',
      mentions as any,
    )).toBe('@Alice 和');
  });

  it('never skips a leading nameless slot or guesses without a preceding literal anchor when unresolved <at> tags outnumber remaining slots', () => {
    registerLocalBot({ appId: APP_ID, openId: BOT_OPEN_ID, botName: 'Scout' });
    registerLocalBot({ appId: OTHER_APP_ID, openId: OTHER_BOT_OPEN_ID, botName: 'OtherBot' });

    const makeCard = (markdown: string) => ({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: markdown }] },
    });
    const parseCardHistory = (markdown: string, mentions: any[], enableLocalFill?: boolean) =>
      parseApiMessage(
        restMessage('om_pos_guard', 'interactive', makeCard(markdown), { mentions }),
        undefined,
        {
          resolveMentions: true,
          larkAppId: APP_ID,
          ...(enableLocalFill === false ? { enableLocalFill: false as const } : {}),
        },
      ).content;

    const leadingNamelessAndAlice = [
      { key: '@_user_1', id: 'ou_unknown', id_type: 'open_id', name: '' },
      { key: '@_user_2', id: 'ou_alice', id_type: 'open_id', name: 'Alice' },
    ];

    // 1) Three unresolved tags + [nameless, Alice] (no consumed literal placeholder):
    // must NOT skip the leading nameless slot and misattribute Alice to the first tag.
    const threeTags = '<at id=ou_cross_a></at> 和 <at id=ou_cross_b></at> 和 <at id=ou_cross_c></at>';
    expect(resolveMentions(threeTags, leadingNamelessAndAlice as any)).toBe('和 和');
    expect(parseCardHistory(threeTags, leadingNamelessAndAlice)).toBe('和 和');
    expect(parseCardHistory(threeTags, leadingNamelessAndAlice, false)).toBe('和 和');

    // 2) Consumed literal @_user_1 + three unresolved tags + [nameless_1, nameless_2, Alice_3]:
    // remainingSlots is [nameless_2, Alice_3]; must NOT skip nameless_2 to bind Alice_3 to tag 1.
    const phThreeTags = '@_user_1 <at id=ou_cross_a></at> 和 <at id=ou_cross_b></at> 和 <at id=ou_cross_c></at>';
    expect(parseCardHistory(phThreeTags, [
      { key: '@_user_1', id: 'ou_u1', id_type: 'open_id', name: '' },
      { key: '@_user_2', id: 'ou_u2', id_type: 'open_id', name: '' },
      { key: '@_user_3', id: 'ou_alice', id_type: 'open_id', name: 'Alice' },
    ])).toBe('和 和');

    // 3) Consumed literal @_user_1 + three unresolved tags + [nameless_1, Alice_2, nameless_3]:
    // two remaining slots vs three tags remain divergent → fail closed.
    expect(parseCardHistory(phThreeTags, [
      { key: '@_user_1', id: 'ou_u1', id_type: 'open_id', name: '' },
      { key: '@_user_2', id: 'ou_alice', id_type: 'open_id', name: 'Alice' },
      { key: '@_user_3', id: 'ou_u3', id_type: 'open_id', name: '' },
    ])).toBe('和 和');

    // 4) No usable positioning evidence: 2 unresolved tags + 1 named mention (no literal anchor).
    expect(parseCardHistory(
      '<at id=ou_cross_a></at> 和 <at id=ou_cross_b></at>',
      [{ key: '@_user_1', id: 'ou_alice', id_type: 'open_id', name: 'Alice' }],
    )).toBe('和');

    // 5) Non-preceding, mid-stream, out-of-order, or code/URL-masked placeholders are NOT anchors.
    expect(parseCardHistory(
      '<at id=ou_cross_a></at> 和 <at id=ou_cross_b></at> @_user_1',
      leadingNamelessAndAlice,
    )).toBe('和');
    expect(parseCardHistory(
      '<at id=ou_cross_a></at> 和 @_user_1 和 <at id=ou_cross_b></at>',
      leadingNamelessAndAlice,
    )).toBe('和 和');
    expect(parseCardHistory(
      '@_user_1 <at id=ou_cross_a></at> 和 <at id=ou_cross_b></at>',
      [
        { key: '@_user_2', id: 'ou_alice', id_type: 'open_id', name: 'Alice' },
        { key: '@_user_1', id: 'ou_unknown', id_type: 'open_id', name: '' },
      ],
    )).toBe('和');
    expect(parseCardHistory(
      '`@_user_1` https://example.com/@_user_1 <at id=ou_cross_a></at> 和 <at id=ou_cross_b></at>',
      [{ key: '@_user_1', id: 'ou_alice', id_type: 'open_id', name: 'Alice' }],
    )).toBe('`@_user_1` https://example.com/@_user_1 和');
    expect(parseCardHistory(
      '```text\n@_user_1 <at id=ou_cross_a></at>\n```\n<at id=ou_cross_b></at> 和 <at id=ou_cross_c></at>',
      [{ key: '@_user_1', id: 'ou_alice', id_type: 'open_id', name: 'Alice' }],
    )).toBe('```text\n@_user_1 <at id=ou_cross_a></at>\n```\n 和');
    expect(parseCardHistory(
      '<at id=ou_cross_a>Bob @_user_1</at> 和 <at id=ou_cross_b></at> 和 <at id=ou_cross_c></at>',
      leadingNamelessAndAlice,
    )).toBe('@Bob 和 和');

    // 6) Positive & equal-count & explicit-match controls remain intact.
    expect(parseCardHistory(
      '@_user_1 <at id=ou_cross_a></at>、<at id=ou_cross_b></at>',
      leadingNamelessAndAlice,
    )).toBe('@Alice、');
    expect(parseCardHistory(
      '@_user_1 <at id=ou_cross_a></at> 和 <at id=ou_cross_b></at>',
      [
        { key: '@_user_1', id: 'ou_u1', id_type: 'open_id', name: '' },
        { key: '@_user_2', id: 'ou_alice', id_type: 'open_id', name: 'Alice' },
        { key: '@_user_3', id: 'ou_bob', id_type: 'open_id', name: 'Bob' },
      ],
    )).toBe('@Alice 和 @Bob');
    expect(parseCardHistory(
      '@_user_1 <at id=ou_cross_a></at> 和 <at id=ou_cross_b></at>',
      [
        { key: '@_user_1', id: 'ou_u1', id_type: 'open_id', name: '' },
        { key: '@_user_2', id: 'ou_alice', id_type: 'open_id', name: 'Alice' },
        { key: '@_user_3', id: 'ou_u3', id_type: 'open_id', name: '' },
      ],
    )).toBe('@Alice 和');
    expect(parseCardHistory(
      '<at id=ou_cross_a></at> 和 <at id=ou_cross_b></at>',
      leadingNamelessAndAlice,
    )).toBe('和 @Alice');
    expect(parseCardHistory('<at id=ou_cross_a></at>', leadingNamelessAndAlice)).toBe('');
    expect(parseCardHistory(
      '<at id=ou_unmatched></at> 说 <at id=ou_alice></at> 好',
      [
        { key: '@_user_1', id: 'ou_alice', id_type: 'open_id', name: 'Alice' },
        { key: '@_user_2', id: 'ou_carol', id_type: 'open_id', name: 'Carol' },
      ],
    )).toBe('说 @Alice 好');
    expect(parseCardHistory(
      '<at id=ou_cross_a></at> 和 <at id=ou_cross_b>Alice</at>',
      leadingNamelessAndAlice,
    )).toBe('和 @Alice');

    // 7) App-scoped identity isolation & live event boundary stay intact.
    const crossBotCard = parseCardHistory(
      `<at id=${OTHER_BOT_OPEN_ID}></at> 和 <at id=ou_cross_b></at> 和 <at id=ou_cross_c></at>`,
      [
        { key: '@_user_1', id: OTHER_BOT_OPEN_ID, id_type: 'open_id', name: '' },
        { key: '@_user_2', id: 'ou_alice', id_type: 'open_id', name: 'Alice' },
      ],
    );
    expect(crossBotCard).toBe('和 和');
    expect(crossBotCard).not.toContain('OtherBot');

    const liveCard = parseEventMessage({
      sender: { sender_id: { open_id: 'ou_sender' }, sender_type: 'bot' },
      message: {
        message_id: 'om_live_pos_guard',
        chat_id: CHAT_ID,
        chat_type: 'group',
        message_type: 'interactive',
        create_time: '1700000014000',
        content: JSON.stringify(makeCard(threeTags)),
        mentions: [
          { key: '@_user_1', name: '', id: { open_id: 'ou_unknown' } },
          { key: '@_user_2', name: 'Alice', id: { open_id: 'ou_alice' } },
        ],
      },
    } as any).parsed;
    expect(liveCard.content).toBe('和 和');
  });

  it('does not render a duplicate-key named mention twice via positional fallback', () => {
    const dupKey = '@Botmux开发者(Claude)';
    const mentions = [
      { key: dupKey, id: 'ou_unknown', id_type: 'open_id' },
      { key: dupKey, id: BOT_OPEN_ID, id_type: 'open_id', name: 'Alice' },
    ];
    // The source key renders the named entry; consuming the first (nameless)
    // slot must not leave the named entry for tag fallback and duplicate @Alice.
    expect(resolveMentions(`${dupKey} <at id="ou_cross_x"></at>`, mentions as any))
      .toBe('@Alice');
  });
});

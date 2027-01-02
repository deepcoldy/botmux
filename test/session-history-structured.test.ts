import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decideDashboardAuth, decideWorkbenchH5Auth } from '../src/dashboard/auth.js';
import { ResourceTooLargeError } from '../src/im/lark/resource-range-download.js';
import { InvalidSessionHistoryCursorError, type LarkMessageReactionItem } from '../src/im/lark/client.js';
import { resolveMergedCardContent as resolveMergedCardContentWithDetail } from '../src/im/lark/message-parser.js';
import {
  SessionHistoryCardCache,
  deleteCardSnapshot,
  getCardSnapshotEntry,
  recordCardSnapshot,
} from '../src/dashboard/session-history-card-cache.js';
import { DaemonSessionHistoryCache, getDaemonSessionHistoryCache } from '../src/dashboard/session-history-cache.js';
import { config } from '../src/config.js';
import { ProtectedResultStore, PROTECTED_RESULT_PLACEHOLDER, type ProtectedResultContext } from '../src/services/protected-result-store.js';
import {
  MAX_MEDIA_PROXY_BYTES,
  SessionHistoryAccessRegistry,
  aggregateMessageReactions,
  buildMediaResponseHeaders,
  buildStructuredHistoryMessage,
  detectMediaMime,
  enrichStructuredMessages,
  extractHistoryMentions,
  fetchReactionsBatch,
  handleSessionHistoryCardsGet,
  handleSessionHistoryGet,
  handleSessionHistoryMediaGet,
  handleSessionHistoryMergeForwardGet,
  handleSessionHistoryReactionsGet,
  normalizeCardData,
  parseInlineTextParts,
  parsePostParts,
  resetSessionHistoryMediaCache,
  trimTrailingUrlPunctuation,
  verifySessionMessageAccess,
  type SessionHistoryRouteDeps,
  type SessionHistorySessionRecord,
} from '../src/dashboard/session-history-structured.js';

function completeReactionPage(items: LarkMessageReactionItem[] = []) {
  return { items, reactionsComplete: true };
}

function makeMockRes() {
  let statusCode = 0;
  let headers: Record<string, string> = {};
  let body: Buffer = Buffer.alloc(0);
  const res = {
    writeHead(status: number, hdrs?: Record<string, string | number | string[]>) {
      statusCode = status;
      headers = {};
      for (const [k, v] of Object.entries(hdrs ?? {})) {
        headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
      }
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
    get headers() { return headers; },
    get body() { return body; },
    json() { return JSON.parse(body.toString('utf8')); },
  };
}

function makeMockReq(url: string): IncomingMessage {
  return { url, method: 'GET', headers: {} } as unknown as IncomingMessage;
}

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

afterEach(() => {
  resetSessionHistoryMediaCache();
  vi.useRealTimers();
});

describe('session history structured AST & mention parsing', () => {
  it('resolves @_user_N mentions, links, and line breaks in text messages', () => {
    const rawMsg = {
      message_id: 'om_text_1',
      msg_type: 'text',
      create_time: '1732950000000',
      parent_id: 'om_parent_0',
      root_id: 'om_root_0',
      thread_id: 'omt_thread_1',
      updated: true,
      update_time: '1732950005000',
      sender: { id: 'ou_alice', sender_type: 'user', sender_name: 'Alice' },
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot_1' }, name: 'CodeBot' },
      ],
      body: {
        content: JSON.stringify({
          text: '@_user_1 请看 https://example.com/pr/42。\n顺便检查 <at user_id="all"></at>',
        }),
      },
    };

    const msg = buildStructuredHistoryMessage(rawMsg);
    expect(msg.messageId).toBe('om_text_1');
    expect(msg.content).toContain('@CodeBot');
    expect(msg.content).not.toContain('@_user_1');
    expect(msg.parentId).toBe('om_parent_0');
    expect(msg.rootId).toBe('om_root_0');
    expect(msg.threadId).toBe('omt_thread_1');
    expect(msg.updated).toBe(true);
    expect(msg.updateTime).toBe(1732950005000);
    expect(msg.mentions).toEqual([
      expect.objectContaining({ key: '@_user_1', name: 'CodeBot', id: 'ou_bot_1', openId: 'ou_bot_1' }),
    ]);

    expect(msg.parts).toEqual([
      { type: 'mention', key: '@_user_1', name: 'CodeBot', id: 'ou_bot_1' },
      { type: 'text', text: ' 请看 ' },
      { type: 'link', text: 'https://example.com/pr/42', href: 'https://example.com/pr/42' },
      { type: 'text', text: '。' },
      { type: 'br' },
      { type: 'text', text: '顺便检查 ' },
      { type: 'mention', name: '所有人', id: 'all', isAll: true },
    ]);
  });

  it('trims trailing URL punctuation linearly while keeping balanced parentheses', () => {
    // Balanced parentheses are part of the URL and must survive.
    expect(trimTrailingUrlPunctuation('https://en.wikipedia.org/wiki/Foo_(bar)'))
      .toBe('https://en.wikipedia.org/wiki/Foo_(bar)');
    // Prose wrapping leaves an unmatched closing paren that must be stripped.
    expect(trimTrailingUrlPunctuation('https://a.com/path)')).toBe('https://a.com/path');
    // Only the unmatched trailing close is removed; the balanced one stays.
    expect(trimTrailingUrlPunctuation('https://a.com/x(y))')).toBe('https://a.com/x(y)');
    expect(trimTrailingUrlPunctuation('https://a.com/).')).toBe('https://a.com/');
    expect(trimTrailingUrlPunctuation('https://a.com/p,')).toBe('https://a.com/p');
    expect(trimTrailingUrlPunctuation('https://a.com/clean')).toBe('https://a.com/clean');

    // A long run of unmatched closing parens must be fully removed without
    // quadratic re-scanning (regression guard for the O(n²) tail-trim loop);
    // assert the behavior, not wall-clock time, so CI load cannot flake it.
    // The stripped parens sit outside the URL and survive as prose text, which
    // is the same boundary the old per-character loop produced.
    const longUrl = 'https://a/' + ')'.repeat(100_000);
    const longParts = parseInlineTextParts(longUrl, [], undefined, true);
    expect(longParts.filter(p => p.type === 'link')).toEqual([
      { type: 'link', text: 'https://a/', href: 'https://a/' },
    ]);
    expect(longParts.filter(p => p.type === 'text')).toEqual([
      { type: 'text', text: ')'.repeat(100_000) },
    ]);
  });

  it('shows the original table from the Feishu GET post instead of its flattened compatibility text', () => {
    const markdown = '| Package | Result |\n|---|---|\n| worker | passed |';
    const legacy = [[{ tag: 'text', text: 'Package Result' }], [{ tag: 'text', text: 'worker passed' }]];
    const message = buildStructuredHistoryMessage({
      message_id: 'om_report', msg_type: 'post', create_time: '1000', sender: { id: 'ou_author', sender_type: 'user' },
      body: { content: JSON.stringify({ title: 'Report', content: legacy, content_v2: [[{ tag: 'md', text: markdown }]] }) },
    });
    expect(message.parts).toEqual([{ type: 'title', text: 'Report' }, { type: 'markdown', text: markdown }]);
    expect(message.content).toContain('worker passed');
  });

  it.each([
    { tag: 'text', text: 'marked text', style: ['bold', 'code'] },
    { tag: 'at', user_id: 'ou_owner', user_name: 'Owner' },
    { tag: 'img', image_key: 'img_history' },
    { tag: 'a', text: 'Report', href: 'https://example.com/report' },
    { tag: 'file', file_key: 'file_history', file_name: 'build.log' },
    { tag: 'media', file_key: 'video_history', duration: 3100 },
  ])('keeps legacy $tag parts when the Markdown folds them into its source', node => {
    const content = [[{ tag: 'text', text: 'See ' }, node]];
    const raw = { title: '', content };
    expect(parsePostParts(JSON.stringify({ ...raw, content_v2: [[{ tag: 'md', text: 'Different projection' }]] })))
      .toEqual(parsePostParts(JSON.stringify(raw)));
  });

  it('preserves mention placeholders enriched from the GET message metadata', () => {
    const content = [[{ tag: 'text', text: 'See @_user_1' }]];
    const mentions = [{ key: '@_user_1', id: 'ou_owner', name: 'Owner' }];
    expect(parsePostParts(JSON.stringify({ content, content_v2: [[{ tag: 'md', text: 'See <at user_id="ou_owner"></at>' }]] }), mentions))
      .toEqual(parsePostParts(JSON.stringify({ content }), mentions));
  });

  it.each([
    { rich: null },
    { rich: [] },
    { rich: [[]] },
    { rich: [[{ tag: 'md', text: '  ' }]] },
    { rich: [[{ tag: 'unknown' }]] },
    { rich: [[{ tag: 'md', text: 'only half' }], null] },
  ])('keeps legacy text if the Markdown projection is incomplete (%j)', ({ rich }) => {
    const content = [[{ tag: 'text', text: 'All the text' }]];
    expect(parsePostParts(JSON.stringify({ content, content_v2: rich })))
      .toEqual([{ type: 'paragraph', children: [{ type: 'text', text: 'All the text' }] }]);
  });

  it('parses Feishu post rich text with styles, links, mentions, code blocks, media, and hr', () => {
    const postPayload = {
      zh_cn: {
        title: '发布检查报告',
        content: [
          [
            { tag: 'at', user_id: 'ou_bob', user_name: 'Bob' },
            { tag: 'text', text: ' 核心结果: ', style: ['bold'] },
            { tag: 'text', text: 'cache-key.json', style: ['code', 'italic'] },
            { tag: 'a', text: 'CI 日志', href: 'https://ci.example.com/1' },
            { tag: 'emotion', emoji_type: 'THUMBSUP' },
          ],
          [
            { tag: 'code_block', language: 'ts', text: 'const x = 1;\n' },
          ],
          [
            { tag: 'img', image_key: 'img_v3_post_1', width: 640, height: 360 },
            { tag: 'file', file_key: 'file_v3_1', file_name: 'trace.log', file_size: 2048 },
            { tag: 'media', file_key: 'file_v3_vid', image_key: 'img_v3_cover', file_name: 'demo.mp4', duration: 12000 },
          ],
          [{ tag: 'hr' }],
          [{ tag: 'md', text: '**Markdown** 表格行' }],
        ],
      },
    };
    const rawMsg = {
      message_id: 'om_post_1',
      msg_type: 'post',
      create_time: '1732950010000',
      sender: { id: 'ou_alice', sender_type: 'user' },
      body: { content: JSON.stringify(postPayload) },
    };

    const mentions = extractHistoryMentions(rawMsg);
    expect(mentions).toEqual([expect.objectContaining({ name: 'Bob', id: 'ou_bob' })]);

    const parts = parsePostParts(rawMsg.body.content, mentions);
    expect(parts[0]).toEqual({ type: 'title', text: '发布检查报告' });
    expect(parts[1]).toEqual({
      type: 'paragraph',
      children: [
        { type: 'mention', name: 'Bob', id: 'ou_bob' },
        { type: 'text', text: ' 核心结果: ', style: ['bold'] },
        { type: 'text', text: 'cache-key.json', style: ['code', 'italic'] },
        { type: 'link', text: 'CI 日志', href: 'https://ci.example.com/1' },
        { type: 'emotion', emojiType: 'THUMBSUP' },
      ],
    });
    expect(parts[2]).toEqual({ type: 'code_block', language: 'ts', code: 'const x = 1;' });
    expect(parts[3]).toEqual({
      type: 'paragraph',
      children: [
        { type: 'image', imageKey: 'img_v3_post_1', width: 640, height: 360 },
        { type: 'file', fileKey: 'file_v3_1', fileName: 'trace.log', fileSize: 2048 },
        { type: 'video', fileKey: 'file_v3_vid', imageKey: 'img_v3_cover', fileName: 'demo.mp4', durationMs: 12000 },
      ],
    });
    expect(parts[4]).toEqual({ type: 'hr' });
    expect(parts[5]).toEqual({ type: 'markdown', text: '**Markdown** 表格行' });
  });

  it('normalizes standalone media, merge_forward, recalled messages, and Schema 1.0/2.0 cards', () => {
    const recalled = buildStructuredHistoryMessage({
      message_id: 'om_del_1',
      msg_type: 'text',
      deleted: true,
      sender: { id: 'ou_a', sender_type: 'user' },
      body: { content: '{"text":"This message was recalled"}' },
    });
    expect(recalled.deleted).toBe(true);
    expect(recalled.parts).toEqual([{ type: 'system', text: '此消息已撤回' }]);

    const audio = buildStructuredHistoryMessage({
      message_id: 'om_aud_1',
      msg_type: 'audio',
      sender: { id: 'ou_a', sender_type: 'user' },
      body: { content: JSON.stringify({ file_key: 'file_v3_aud', duration: 4500 }) },
    });
    expect(audio.parts).toEqual([{ type: 'audio', fileKey: 'file_v3_aud', durationMs: 4500 }]);

    const sticker = buildStructuredHistoryMessage({
      message_id: 'om_stk_1',
      msg_type: 'sticker',
      sender: { id: 'ou_a', sender_type: 'user' },
      body: { content: JSON.stringify({ file_key: 'img_v3_sticker' }) },
    });
    expect(sticker.parts).toEqual([{ type: 'sticker', fileKey: 'img_v3_sticker' }]);

    const mf = buildStructuredHistoryMessage({
      message_id: 'om_mf_1',
      msg_type: 'merge_forward',
      sender: { id: 'ou_a', sender_type: 'user' },
      body: { content: '{"text":"Merged and Forwarded Message"}' },
    });
    expect(mf.parts).toEqual([{ type: 'merge_forward', messageId: 'om_mf_1', title: '合并转发消息' }]);

    const v1Card = buildStructuredHistoryMessage({
      message_id: 'om_card_v1',
      msg_type: 'interactive',
      sender: { id: 'cli_bot', sender_type: 'app' },
      body: {
        content: JSON.stringify({
          header: { title: { tag: 'plain_text', content: 'Deploy Status' }, template: 'blue' },
          elements: [{ tag: 'markdown', content: 'All checks **passed**.' }],
        }),
      },
    });
    expect(v1Card.card?.schema).toBe('1.0');
    expect(v1Card.card?.header).toEqual({ title: 'Deploy Status', template: 'blue' });
    expect(v1Card.card?.elements).toHaveLength(1);

    // Schema 2.0 cache hit overrides degraded upgrade-fallback payload from Feishu list API
    const v2CardObj = {
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: '思考完成' }, template: 'green' },
      body: {
        elements: [
          { tag: 'markdown', content: '正文结论' },
          {
            tag: 'collapsible_panel',
            expanded: false,
            header: { title: { tag: 'plain_text', content: '执行过程' } },
            elements: [{ tag: 'markdown', content: '工具输出' }],
          },
        ],
      },
    };
    const v2Msg = buildStructuredHistoryMessage(
      {
        message_id: 'om_card_v2',
        msg_type: 'interactive',
        sender: { id: 'cli_bot', sender_type: 'app' },
        body: { content: JSON.stringify({ elements: [[{ tag: 'text', text: '请升级至最新版本客户端，以查看内容' }]] }) },
      },
      {
        cardSnapshot: {
          messageId: 'om_card_v2',
          card: v2CardObj,
          bytes: 300,
          updatedAt: 1732950100000,
        },
      },
    );
    expect(v2Msg.card?.schema).toBe('2.0');
    expect(v2Msg.card?.source).toBe('cache');
    expect(v2Msg.card?.header?.template).toBe('green');
    expect(v2Msg.card?.elements).toHaveLength(2);
    expect(normalizeCardData({ type: 'template' }, 'live')).toBeNull();
    expect(parseInlineTextParts('plain', [])).toEqual([{ type: 'text', text: 'plain' }]);
  });
});

describe('session history card snapshot LRU cache', () => {
  it('enforces maxEntries LRU eviction and deep-clones stored cards', () => {
    let now = 10_000;
    const cache = new SessionHistoryCardCache({ maxEntries: 2, maxTotalBytes: 64 * 1024, now: () => now });
    const card = (label: string) => JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: label }] } });

    expect(cache.record('om_1', card('one'))).toBe(true);
    expect(cache.record('om_2', card('two'))).toBe(true);
    // Touch om_1 so om_2 becomes LRU
    const read1 = cache.get('om_1');
    expect((read1 as any).body.elements[0].content).toBe('one');
    // Mutating returned object must not corrupt cache
    (read1 as any).body.elements[0].content = 'mutated';
    expect((cache.get('om_1') as any).body.elements[0].content).toBe('one');

    expect(cache.record('om_3', card('three'))).toBe(true);
    expect(cache.size).toBe(2);
    expect(cache.get('om_2')).toBeUndefined();
    expect(cache.get('om_1')).toBeDefined();
    expect(cache.get('om_3')).toBeDefined();

    // TTL expiration
    now += 25 * 60 * 60 * 1000;
    expect(cache.get('om_1')).toBeUndefined();
  });

  it('enforces maxTotalBytes and maxEntryBytes limits strictly', () => {
    const cache = new SessionHistoryCardCache({ maxEntries: 50, maxTotalBytes: 2048, maxEntryBytes: 1024 });
    const makeSized = (len: number) => JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'a'.repeat(len) }] } });

    expect(cache.record('om_a', makeSized(700))).toBe(true);
    expect(cache.record('om_b', makeSized(700))).toBe(true);
    expect(cache.byteSize).toBeLessThanOrEqual(2048);

    // Adding a third 700-byte entry evicts om_a to stay within 2048 total bytes
    expect(cache.record('om_c', makeSized(700))).toBe(true);
    expect(cache.get('om_a')).toBeUndefined();
    expect(cache.byteSize).toBeLessThanOrEqual(2048);

    // Entry exceeding maxEntryBytes is rejected and removes any stale entry for that messageId
    expect(cache.record('om_b', makeSized(1200))).toBe(false);
    expect(cache.get('om_b')).toBeUndefined();
  });

  it('tracks CardKit streaming & element-level mutations through cardId binding', () => {
    const cache = new SessionHistoryCardCache();
    cache.record('om_stream_1', JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', element_id: 'body_md', content: 'initial' },
          { tag: 'markdown', element_id: 'footer', content: 'working' },
        ],
      },
    }));
    cache.bindCardId('card_kit_1', 'om_stream_1');

    expect(cache.updateElementContent('card_kit_1', 'body_md', 'streamed answer')).toBe(true);
    expect(cache.patchElement('card_kit_1', 'footer', { content: 'done', text_size: 'notation' })).toBe(true);
    expect(cache.insertElements('card_kit_1', { type: 'insert_before', targetElementId: 'footer' }, [
      { tag: 'hr', element_id: 'sep_1' },
    ])).toBe(true);
    expect(cache.replaceElement('card_kit_1', 'sep_1', { tag: 'markdown', content: '---' })).toBe(true);
    expect(cache.deleteElement('card_kit_1', 'footer')).toBe(true);

    const snap = cache.get('om_stream_1') as any;
    expect(snap.body.elements).toEqual([
      { tag: 'markdown', element_id: 'body_md', content: 'streamed answer' },
      { tag: 'markdown', element_id: 'sep_1', content: '---' },
    ]);

    // Missed element mutation invalidates the cache entry instead of serving a diverged snapshot
    expect(cache.patchElement('card_kit_1', 'nonexistent_id', { content: 'x' })).toBe(false);
    expect(cache.get('om_stream_1')).toBeUndefined();
  });
});

describe('media proxy MIME sniffing, anti-XSS headers, and anti-IDOR checks', () => {
  it('serves verified raster images inline with nosniff and CSP sandbox', () => {
    expect(detectMediaMime(VALID_PNG, 'chart.png')).toBe('image/png');
    const headers = buildMediaResponseHeaders(VALID_PNG, { fileName: 'chart.png' });
    expect(headers['Content-Type']).toBe('image/png');
    expect(headers['Content-Disposition']).toBe('inline');
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['Content-Security-Policy']).toContain('sandbox');
    expect(headers['Cache-Control']).toContain('private');

    const forced = buildMediaResponseHeaders(VALID_PNG, { fileName: 'chart.png', forceDownload: true });
    expect(forced['Content-Disposition']).toMatch(/^attachment;/);
  });

  it('forces Content-Disposition: attachment for SVG, HTML, JS, and disguised payloads', () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
    const svgHeaders = buildMediaResponseHeaders(svg, { fileName: 'evil.svg' });
    expect(svgHeaders['Content-Type']).toBe('image/svg+xml');
    expect(svgHeaders['Content-Disposition']).toMatch(/^attachment;/);
    expect(svgHeaders['X-Content-Type-Options']).toBe('nosniff');

    // SVG renamed to .png MUST still be sniffed as SVG and forced attachment!
    const disguisedSvg = buildMediaResponseHeaders(svg, { fileName: 'innocent.png' });
    expect(disguisedSvg['Content-Type']).toBe('image/svg+xml');
    expect(disguisedSvg['Content-Disposition']).toMatch(/^attachment;/);

    const html = Buffer.from('<!DOCTYPE html><html><body><script>alert(1)</script></body></html>', 'utf8');
    const htmlHeaders = buildMediaResponseHeaders(html, { fileName: 'report.html' });
    expect(htmlHeaders['Content-Type']).toContain('text/html');
    expect(htmlHeaders['Content-Disposition']).toMatch(/^attachment;/);

    // Arbitrary JS text renamed to .png must NEVER be promoted to inline image/png
    const spoofedJs = Buffer.from('alert(document.cookie);', 'utf8');
    const spoofedHeaders = buildMediaResponseHeaders(spoofedJs, { fileName: 'fake.png' });
    expect(spoofedHeaders['Content-Type']).toBe('application/octet-stream');
    expect(spoofedHeaders['Content-Disposition']).toMatch(/^attachment;/);
  });

  it('blocks cross-chat, cross-thread, and mismatched-resource media requests', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-1',
      chatId: 'oc_chat_a',
      rootMessageId: 'om_root_a',
      scope: 'thread',
      larkAppId: 'cli_a',
    };
    const registry = new SessionHistoryAccessRegistry();

    // Cross-chat message -> 403
    const crossChat = await verifySessionMessageAccess(session, 'cli_a', 'om_other_chat', 'img_secret', {
      accessRegistry: registry,
      getMessageDetail: vi.fn(async () => ({
        items: [{ message_id: 'om_other_chat', chat_id: 'oc_chat_b', msg_type: 'image', body: { content: '{"image_key":"img_secret"}' } }],
      })),
    });
    expect(crossChat).toEqual({ ok: false, status: 403, error: 'message_not_in_session' });

    // Chat-scoped session: thread membership checks are skipped, so the chatId guard
    // is the ONLY boundary. The foreign message really carries the requested key,
    // proving the chat match (not the resource matcher) blocks the IDOR.
    const chatScopeSession: SessionHistorySessionRecord = {
      sessionId: 'sess-chat-scope',
      chatId: 'oc_chat_a',
      scope: 'chat',
      larkAppId: 'cli_a',
    };
    const crossChatInChatScope = await verifySessionMessageAccess(
      chatScopeSession,
      'cli_a',
      'om_foreign_chat',
      'img_foreign_key',
      {
        accessRegistry: new SessionHistoryAccessRegistry(),
        getMessageDetail: vi.fn(async () => ({
          items: [{
            message_id: 'om_foreign_chat',
            chat_id: 'oc_chat_b',
            msg_type: 'image',
            body: { content: '{"image_key":"img_foreign_key"}' },
          }],
        })),
      },
    );
    expect(crossChatInChatScope).toEqual({ ok: false, status: 403, error: 'message_not_in_session' });

    // Same chat, DIFFERENT thread -> 403
    const crossThread = await verifySessionMessageAccess(session, 'cli_a', 'om_other_topic', 'img_topic_b', {
      accessRegistry: registry,
      getMessageDetail: vi.fn(async () => ({
        items: [{
          message_id: 'om_other_topic',
          chat_id: 'oc_chat_a',
          root_id: 'om_root_other',
          thread_id: 'omt_other',
          msg_type: 'image',
          body: { content: '{"image_key":"img_topic_b"}' },
        }],
      })),
      getMessageThreadId: vi.fn(async () => 'omt_a'),
    });
    expect(crossThread).toEqual({ ok: false, status: 403, error: 'message_not_in_session' });

    // Valid thread message, but wrong resourceKey -> 403
    const wrongResource = await verifySessionMessageAccess(session, 'cli_a', 'om_in_thread', 'img_not_here', {
      accessRegistry: registry,
      getMessageDetail: vi.fn(async () => ({
        items: [{
          message_id: 'om_in_thread',
          chat_id: 'oc_chat_a',
          root_id: 'om_root_a',
          msg_type: 'image',
          body: { content: '{"image_key":"img_real_one"}' },
        }],
      })),
    });
    expect(wrongResource).toEqual({ ok: false, status: 403, error: 'resource_not_in_message' });

    // Invalid messageId / traversal resourceKey -> 400
    expect(await verifySessionMessageAccess(session, 'cli_a', '../etc/passwd', 'img_1', { accessRegistry: registry }))
      .toEqual({ ok: false, status: 400, error: 'invalid_message_id' });
    expect(await verifySessionMessageAccess(session, 'cli_a', 'om_valid', '../secret', { accessRegistry: registry }))
      .toEqual({ ok: false, status: 400, error: 'invalid_resource_key' });

    // Substring in JSON field name ("text" in {"text":"hello"}) must NOT bypass exact resource check
    const substringBypass = await verifySessionMessageAccess(session, 'cli_a', 'om_text_in_thread', 'text', {
      accessRegistry: registry,
      getMessageDetail: vi.fn(async () => ({
        items: [{
          message_id: 'om_text_in_thread',
          chat_id: 'oc_chat_a',
          root_id: 'om_root_a',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: 'hello world' }) },
        }],
      })),
    });
    expect(substringBypass).toEqual({ ok: false, status: 403, error: 'resource_not_in_message' });

    // Thread-scoped session missing rootMessageId must fail closed (403), never widen to chat scope
    const brokenThreadSession: SessionHistorySessionRecord = {
      sessionId: 'sess-no-root',
      chatId: 'oc_chat_a',
      scope: 'thread',
      larkAppId: 'cli_a',
    };
    const missingRoot = await verifySessionMessageAccess(brokenThreadSession, 'cli_a', 'om_any_in_chat', undefined, {
      accessRegistry: registry,
      getMessageDetail: vi.fn(async () => ({
        items: [{ message_id: 'om_any_in_chat', chat_id: 'oc_chat_a', msg_type: 'text', body: { content: '{"text":"hi"}' } }],
      })),
    });
    expect(missingRoot).toEqual({ ok: false, status: 403, error: 'message_not_in_session' });
  });

  it('authorizes real images in restored Markdown tables without collecting code examples', async () => {
    const realKey = 'img_v3_table_real_image';
    const missingKey = 'img_v3_table_not_present';
    const inlineCodeKey = 'img_v3_inline_code_example';
    const fencedCodeKey = 'img_v3_fenced_code_example';
    const escapedKey = 'img_v3_escaped_example';
    const markdown = [
      '| Image |',
      '| --- |',
      `| ![real](${realKey}) |`,
      '',
      `\`![inline](${inlineCodeKey})\``,
      '',
      '```md',
      `![fenced](${fencedCodeKey})`,
      '```',
      '',
      `\\![escaped](${escapedKey})`,
    ].join('\n');
    const item = {
      message_id: 'om_md_table_image',
      chat_id: 'oc_chat_md_table',
      msg_type: 'post',
      create_time: '1000',
      sender: { id: 'ou_author', sender_type: 'user' },
      body: {
        content: JSON.stringify({
          title: '',
          content: [[{ tag: 'text', text: 'Diagram' }]],
          content_v2: [[{ tag: 'md', text: markdown }]],
        }),
      },
    };
    expect(buildStructuredHistoryMessage(item).parts).toEqual([{ type: 'markdown', text: markdown }]);

    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-md-table',
      chatId: 'oc_chat_md_table',
      scope: 'chat',
      larkAppId: 'cli_md_table',
    };
    const deps = {
      accessRegistry: new SessionHistoryAccessRegistry(),
      getMessageDetail: vi.fn(async () => ({ items: [item] })),
      getCardSnapshot: () => undefined,
    };
    const verify = (resourceKey: string) => verifySessionMessageAccess(
      session, 'cli_md_table', 'om_md_table_image', resourceKey, deps,
    );

    expect(await verify(realKey)).toMatchObject({ ok: true });
    for (const key of [missingKey, inlineCodeKey, fencedCodeKey, escapedKey]) {
      expect(await verify(key)).toEqual({ ok: false, status: 403, error: 'resource_not_in_message' });
    }
  });

  it('rejects non-allowlisted media type query and serves verified download with nosniff', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-media',
      chatId: 'oc_chat_1',
      rootMessageId: 'om_root_1',
      scope: 'chat',
      larkAppId: 'cli_1',
    };
    const downloadSpy = vi.fn(async (_appId, _mid, _key, _type, savePath) => {
      writeFileSync(savePath, VALID_PNG);
    });
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: id => (id === 'sess-media' ? session : undefined),
      resolveAppId: s => s.larkAppId,
      isTransportEnabled: () => true,
      readBotInfosRaw: () => [],
      getSelfIdentity: () => undefined,
      errorText: e => String(e),
      getMessageDetail: vi.fn(async () => ({
        items: [{ message_id: 'om_img_1', chat_id: 'oc_chat_1', msg_type: 'image', body: { content: '{"image_key":"img_v3_ok"}' } }],
      })),
      downloadMessageResource: downloadSpy as any,
    };

    // Disallowed type -> 400 and never downloads
    const badRes = makeMockRes();
    await handleSessionHistoryMediaGet(makeMockReq('/api/sessions/sess-media/media/om_img_1/img_v3_ok?type=svg'), badRes.res, 'sess-media', 'om_img_1', 'img_v3_ok', deps);
    expect(badRes.status).toBe(400);
    expect(badRes.json()).toEqual({ ok: false, error: 'invalid_resource_type' });
    expect(downloadSpy).not.toHaveBeenCalled();

    // Valid image -> 200 inline with nosniff + allowUserTokenFallback:false
    const okRes = makeMockRes();
    await handleSessionHistoryMediaGet(makeMockReq('/api/sessions/sess-media/media/om_img_1/img_v3_ok?type=image'), okRes.res, 'sess-media', 'om_img_1', 'img_v3_ok', deps);
    expect(okRes.status).toBe(200);
    expect(okRes.headers['content-type']).toBe('image/png');
    expect(okRes.headers['content-disposition']).toBe('inline');
    expect(okRes.headers['x-content-type-options']).toBe('nosniff');
    expect(okRes.body.equals(VALID_PNG)).toBe(true);
    expect(downloadSpy).toHaveBeenCalledWith(
      'cli_1', 'om_img_1', 'img_v3_ok', 'image', expect.any(String), undefined,
      expect.objectContaining({ allowUserTokenFallback: false }),
    );
    // A streaming downloader may abort before publishing the payload. The route
    // must preserve its 413 contract and remove the whole private work directory.
    resetSessionHistoryMediaCache();
    let oversizedWorkDir = '';
    const oversizedDownload = vi.fn(async (_appId, _mid, _key, _type, savePath, _sender, options) => {
      oversizedWorkDir = options.withinRoot;
      writeFileSync(savePath, Buffer.alloc(32));
      throw new ResourceTooLargeError(MAX_MEDIA_PROXY_BYTES, MAX_MEDIA_PROXY_BYTES + 1);
    });
    const oversizedRes = makeMockRes();
    await handleSessionHistoryMediaGet(
      makeMockReq('/api/sessions/sess-media/media/om_img_1/img_v3_ok?type=image'),
      oversizedRes.res,
      'sess-media',
      'om_img_1',
      'img_v3_ok',
      { ...deps, downloadMessageResource: oversizedDownload as any },
    );
    expect(oversizedRes.status).toBe(413);
    expect(oversizedRes.json()).toEqual({ ok: false, error: 'media_too_large', maxBytes: MAX_MEDIA_PROXY_BYTES });
    expect(oversizedDownload).toHaveBeenCalledWith(
      'cli_1', 'om_img_1', 'img_v3_ok', 'image', expect.any(String), undefined,
      expect.objectContaining({ allowUserTokenFallback: false, maxBytes: MAX_MEDIA_PROXY_BYTES }),
    );
    expect(oversizedWorkDir).not.toBe('');
    expect(existsSync(oversizedWorkDir)).toBe(false);
  });
});

describe('session history routes: compatibility, pagination, reactions, merge-forward & auth', () => {
  it('reads a private schedule execution locally without querying Feishu or its cache', async () => {
    const session = { sessionId: 'schedule-local', chatId: 'schedule-private:abcdef12:run', larkAppId: 'cli_test', scope: 'chat' as const };
    const local = { ok: true, source: 'local', scope: 'chat', messages: [{ messageId: 'local-output', content: 'Sync completed' }], hasMore: false };
    const readLocalHistory = vi.fn(() => local);
    const list = vi.fn(async () => { throw new Error('virtual anchor reached Feishu'); });
    const cache = { read: vi.fn(async () => { throw new Error('virtual anchor reached Feishu cache'); }) };
    const res = makeMockRes();
    await handleSessionHistoryGet(makeMockReq('/api/sessions/schedule-local/history?cache=prefer'), res.res, session.sessionId, {
      findSessionRecord: () => session, resolveAppId: () => 'cli_test', isTransportEnabled: () => true,
      readBotInfosRaw: () => [], getSelfIdentity: () => undefined, errorText: String,
      readLocalHistory, listSessionMessagesPage: list, historyCache: cache,
    } as unknown as SessionHistoryRouteDeps);
    expect(res.status).toBe(200);
    expect(res.json()).toEqual(local);
    expect(readLocalHistory).toHaveBeenCalledWith(session, expect.any(URLSearchParams));
    expect(list).not.toHaveBeenCalled(); expect(cache.read).not.toHaveBeenCalled();
  });
  it('rejects an invalid bound page token as a client error without reading history', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-invalid-cursor',
      chatId: 'oc_invalid_cursor',
      rootMessageId: 'om_root_invalid',
      scope: 'thread',
      larkAppId: 'cli_invalid',
    };
    const listSpy = vi.fn(async () => { throw new InvalidSessionHistoryCursorError(); });
    const res = makeMockRes();
    await handleSessionHistoryGet(
      makeMockReq('/api/sessions/sess-invalid-cursor/history?pageToken=forged'),
      res.res,
      session.sessionId,
      {
        findSessionRecord: () => session,
        resolveAppId: s => s.larkAppId,
        isTransportEnabled: () => true,
        readBotInfosRaw: () => [],
        getSelfIdentity: () => undefined,
        errorText: e => String(e),
        listSessionMessagesPage: listSpy as any,
      },
    );
    expect(res.status).toBe(400);
    expect(res.json()).toEqual({ ok: false, error: 'invalid_page_token' });
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  it('bounds concurrent sender enrichment and falls back to known local identities', async () => {
    vi.useFakeTimers();
    const rawMessages = [
      {
        message_id: 'om_fast_profile', msg_type: 'text', create_time: '1000',
        sender: { id: 'ou_fast', sender_type: 'user', sender_name: 'Fast Server Name' },
        body: { content: JSON.stringify({ text: 'fast' }) },
      },
      {
        message_id: 'om_slow_profile', msg_type: 'text', create_time: '1001',
        sender: { id: 'ou_slow', sender_type: 'user', sender_name: 'Slow Server Name' },
        body: { content: JSON.stringify({ text: 'slow' }) },
      },
      {
        message_id: 'om_observed_bot', msg_type: 'text', create_time: '1002',
        sender: { id: 'ou_observed', sender_type: 'app', sender_name: 'Observed Server Name' },
        body: { content: JSON.stringify({ text: 'bot' }) },
      },
    ];
    const messages = rawMessages.map(raw => buildStructuredHistoryMessage(raw));
    const getUserProfile = vi.fn(async (_appId: string, userId: string) => {
      if (userId === 'ou_slow') return new Promise<never>(() => {});
      return { name: 'Fast Local Profile', avatarUrl: 'https://img/fast' };
    });
    const listChatBotMembers = vi.fn(() => new Promise<never>(() => {}));
    const listObservedBots = vi.fn(() => [{
      openId: 'ou_observed', name: 'Observed Local Bot', source: 'introduce' as const,
      firstSeenAt: 1, lastSeenAt: 2,
    }]);

    let settled = false;
    const pending = enrichStructuredMessages(messages, {
      appId: 'cli_history', chatId: 'oc_history',
      botInfosRaw: [],
      getUserProfile: getUserProfile as any,
      listChatBotMembers: listChatBotMembers as any,
      listObservedBots,
    });
    void pending.then(() => { settled = true; });
    await Promise.resolve();

    expect(getUserProfile).toHaveBeenCalledTimes(2);
    expect(listChatBotMembers).toHaveBeenCalledWith('cli_history', 'oc_history', { cache: true });
    await vi.advanceTimersByTimeAsync(2_500);
    expect(settled).toBe(true);

    const enriched = await pending;
    expect(enriched[0]).toMatchObject({
      senderName: 'Fast Local Profile', senderAvatar: 'https://img/fast', avatarUrl: 'https://img/fast',
    });
    expect(enriched[1]?.senderName).toBe('Slow Server Name');
    expect(enriched[2]?.senderName).toBe('Observed Local Bot');
    expect(listObservedBots).toHaveBeenCalledTimes(1);
  });

  it('preserves backwards-compatible response fields, apiOnly hint, pagination cursor, and reaction degradation', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-h1',
      chatId: 'oc_h1',
      rootMessageId: 'om_root_h1',
      scope: 'thread',
      ownerOpenId: 'ou_owner',
      larkAppId: 'cli_h1',
    };
    const listSpy = vi.fn(async () => ({
      messages: [
        {
          message_id: 'om_h1_1',
          msg_type: 'text',
          create_time: '1732950000000',
          root_id: 'om_root_h1',
          sender: { id: 'ou_owner', sender_type: 'user', sender_name: 'Owner' },
          body: { content: JSON.stringify({ text: 'hello world' }) },
        },
        {
          message_id: 'om_h1_2',
          msg_type: 'interactive',
          create_time: '1732950060000',
          root_id: 'om_root_h1',
          sender: { id: 'cli_h1', sender_type: 'app', sender_name: 'HelperBot' },
          body: { content: JSON.stringify({ elements: [[{ tag: 'text', text: '请升级至最新版本客户端' }]] }) },
        },
      ],
      hasMore: true,
      pageToken: 'tok_page_2',
      threadId: 'omt_h1',
    }));

    recordCardSnapshot('om_h1_2', JSON.stringify({
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: '分析结果' }, template: 'blue' },
      body: { elements: [{ tag: 'markdown', content: '已完成' }] },
    }));

    let inFlight = 0;
    let peakInFlight = 0;
    const reactionSpy = vi.fn(async (_appId: string, mid: string) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise(r => setTimeout(r, 5));
      inFlight -= 1;
      if (mid === 'om_h1_2') throw new Error('scope_missing');
      return completeReactionPage([
        { emojiType: 'THUMBSUP', operatorId: 'ou_owner', operatorType: 'user' },
        { emojiType: 'THUMBSUP', operatorId: 'ou_peer', operatorType: 'user' },
      ]);
    });

    const registry = new SessionHistoryAccessRegistry();
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: id => (id === 'sess-h1' ? session : undefined),
      resolveAppId: s => s.larkAppId,
      isTransportEnabled: () => true,
      readBotInfosRaw: () => [{ larkAppId: 'cli_h1', botName: 'HelperBot', botAvatarUrl: 'https://img/bot' }],
      getSelfIdentity: () => ({ botName: 'HelperBot', botAvatarUrl: 'https://img/bot' }),
      errorText: e => String(e),
      listSessionMessagesPage: listSpy as any,
      listMessageReactions: reactionSpy as any,
      getUserProfile: vi.fn(async () => ({ name: 'Alex', avatarUrl: 'https://img/alex' })) as any,
      listChatBotMembers: vi.fn(async () => []) as any,
      accessRegistry: registry,
    };

    try {
      const r = makeMockRes();
      await handleSessionHistoryGet(
        makeMockReq('/api/sessions/sess-h1/history?limit=50&pageToken=tok_page_1&includeReactions=1'),
        r.res,
        'sess-h1',
        deps,
      );
      expect(r.status).toBe(200);
      const data = r.json();
      expect(data.ok).toBe(true);
      expect(data.scope).toBe('thread');
      expect(data.ownerOpenId).toBe('ou_owner');
      expect(data.hasMore).toBe(true);
      expect(data.pageToken).toBe('tok_page_2');
      expect(listSpy).toHaveBeenCalledWith('cli_h1', expect.objectContaining({ limit: 50, pageToken: 'tok_page_1' }));

      // Backwards-compatible fields + structured extensions
      expect(data.messages[0]).toMatchObject({
        messageId: 'om_h1_1',
        senderId: 'ou_owner',
        senderType: 'user',
        senderName: 'Alex',
        senderAvatar: 'https://img/alex',
        avatarUrl: 'https://img/alex',
        msgType: 'text',
        content: 'hello world',
        createTime: 1732950000000,
      });
      expect(data.messages[0].reactions).toEqual([
        { emojiType: 'THUMBSUP', count: 2, operators: [{ id: 'ou_owner', type: 'user' }, { id: 'ou_peer', type: 'user' }] },
      ]);
      expect(data.messages[0].reactionsComplete).toBe(true);
      expect(data.messages[1].reactionsComplete).toBe(false);
      // Second message got cached Schema 2.0 card AND degraded failed reaction cleanly to []
      expect(data.messages[1].card?.schema).toBe('2.0');
      expect(data.messages[1].card?.header?.title).toBe('分析结果');
      expect(data.messages[1].reactions).toEqual([]);
      expect(peakInFlight).toBeLessThanOrEqual(6);

      // Separate on-demand /reactions route only serves messages verified for this session
      const rxRes = makeMockRes();
      await handleSessionHistoryReactionsGet(
        makeMockReq('/api/sessions/sess-h1/history/reactions?messageIds=om_h1_1,om_foreign_999'),
        rxRes.res,
        'sess-h1',
        deps,
      );
      expect(rxRes.status).toBe(200);
      expect(Object.keys(rxRes.json().reactionsByMessageId)).toEqual(['om_h1_1']);
    } finally {
      deleteCardSnapshot('om_h1_2');
    }

    // apiOnly / no transport keeps exact legacy response
    const apiOnlyRes = makeMockRes();
    await handleSessionHistoryGet(makeMockReq('/api/sessions/sess-h1/history'), apiOnlyRes.res, 'sess-h1', {
      ...deps,
      isTransportEnabled: () => false,
    });
    expect(apiOnlyRes.status).toBe(200);
    expect(apiOnlyRes.json()).toEqual({ ok: true, messages: [], hint: 'no_feishu_transport' });
  });

  it('never fetches or returns reaction operators for protected messages on a fresh page', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-protect-rx',
      chatId: 'oc_prx',
      rootMessageId: 'om_root_prx',
      scope: 'thread',
      larkAppId: 'cli_prx',
    };
    const listSpy = vi.fn(async () => ({
      messages: [
        {
          message_id: 'om_protected_rx',
          msg_type: 'text',
          create_time: '1732950000000',
          root_id: 'om_root_prx',
          sender: { id: 'cli_prx', sender_type: 'app', sender_name: 'Bot' },
          body: { content: JSON.stringify({ text: '[受保护的查询结果：仅可查询脱敏投递状态]' }) },
          __protectedRedacted: true,
        },
        {
          message_id: 'om_open_rx',
          msg_type: 'text',
          create_time: '1732950010000',
          root_id: 'om_root_prx',
          sender: { id: 'ou_u', sender_type: 'user' },
          body: { content: JSON.stringify({ text: 'open' }) },
        },
      ],
      hasMore: false,
    }));
    const reactionSpy = vi.fn(async (_appId: string, mid: string) => completeReactionPage([
      { emojiType: 'THUMBSUP', operatorId: `OPERATOR_SECRET_${mid}`, operatorType: 'user' },
    ]));
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: id => (id === 'sess-protect-rx' ? session : undefined),
      resolveAppId: s => s.larkAppId,
      isTransportEnabled: () => true,
      readBotInfosRaw: () => [],
      getSelfIdentity: () => undefined,
      errorText: e => String(e),
      listSessionMessagesPage: listSpy as any,
      listMessageReactions: reactionSpy as any,
      getUserProfile: vi.fn(async () => null) as any,
      listChatBotMembers: vi.fn(async () => []) as any,
    };
    const r = makeMockRes();
    await handleSessionHistoryGet(
      makeMockReq('/api/sessions/sess-protect-rx/history?includeReactions=1'),
      r.res,
      'sess-protect-rx',
      deps,
    );
    expect(r.status).toBe(200);
    const data = r.json();
    const protectedRow = data.messages.find((m: any) => m.messageId === 'om_protected_rx');
    const openRow = data.messages.find((m: any) => m.messageId === 'om_open_rx');
    // The reactions API must not even be called for the protected id.
    expect(reactionSpy).not.toHaveBeenCalledWith('cli_prx', 'om_protected_rx', expect.anything());
    expect(reactionSpy).toHaveBeenCalledWith('cli_prx', 'om_open_rx', expect.anything());
    // No operator secret reaches the fresh response.
    expect(JSON.stringify(data)).not.toContain('OPERATOR_SECRET_om_protected_rx');
    expect(protectedRow.reactions).toEqual([]);
    expect(openRow.reactions).toBeTruthy();
  });

  it('withholds reaction operators for fence-only rows on a fresh page while the fence is active', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-fence-rx',
      chatId: 'oc_frx',
      rootMessageId: 'om_root_frx',
      scope: 'thread',
      larkAppId: 'cli_frx',
    };
    const listSpy = vi.fn(async () => ({
      messages: [
        {
          message_id: 'om_fence_rx',
          msg_type: 'text',
          create_time: '1732950000000',
          root_id: 'om_root_frx',
          sender: { id: 'ou_u', sender_type: 'user' },
          body: { content: JSON.stringify({ text: '[受保护的查询结果：仅可查询脱敏投递状态]' }) },
          __protectionFence: true,
        },
        {
          message_id: 'om_open_frx',
          msg_type: 'text',
          create_time: '1732950010000',
          root_id: 'om_root_frx',
          sender: { id: 'ou_u', sender_type: 'user' },
          body: { content: JSON.stringify({ text: 'open' }) },
        },
      ],
      hasMore: false,
    }));
    const reactionSpy = vi.fn(async (_appId: string, mid: string) => completeReactionPage([
      { emojiType: 'THUMBSUP', operatorId: `OPERATOR_SECRET_${mid}`, operatorType: 'user' },
    ]));
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: id => (id === 'sess-fence-rx' ? session : undefined),
      resolveAppId: s => s.larkAppId,
      isTransportEnabled: () => true,
      readBotInfosRaw: () => [],
      getSelfIdentity: () => undefined,
      errorText: e => String(e),
      listSessionMessagesPage: listSpy as any,
      listMessageReactions: reactionSpy as any,
      getUserProfile: vi.fn(async () => null) as any,
      listChatBotMembers: vi.fn(async () => []) as any,
    };
    const r = makeMockRes();
    await handleSessionHistoryGet(
      makeMockReq('/api/sessions/sess-fence-rx/history?includeReactions=1'),
      r.res,
      'sess-fence-rx',
      deps,
    );
    expect(r.status).toBe(200);
    const data = r.json();
    expect(reactionSpy).not.toHaveBeenCalledWith('cli_frx', 'om_fence_rx', expect.anything());
    expect(reactionSpy).toHaveBeenCalledWith('cli_frx', 'om_open_frx', expect.anything());
    expect(JSON.stringify(data)).not.toContain('OPERATOR_SECRET_om_fence_rx');
    const fenceRow = data.messages.find((m: any) => m.messageId === 'om_fence_rx');
    expect(fenceRow.reactions).toEqual([]);
    expect(fenceRow.protectionFence).toBe(true);
  });

  it('redacts first-paint resolved cards before writing a snapshot or response', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-first-redact', chatId: 'oc_fr', scope: 'thread',
      rootMessageId: 'om_root_fr', larkAppId: 'cli_fr',
    };
    const rawSimplified = JSON.stringify({ elements: [[{ tag: 'text', text: '请升级至最新版本客户端' }]] });
    const listSpy = vi.fn(async () => ({
      messages: [{
        message_id: 'om_first_secret',
        msg_type: 'interactive',
        create_time: '1732950000000',
        root_id: 'om_root_fr',
        sender: { id: 'cli_fr', sender_type: 'app' },
        body: { content: rawSimplified },
      }],
      hasMore: false,
    }));
    const resolveSpy = vi.fn(async () => ({
      text: 'resolved secret card',
      structuredContent: JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'FIRST_PAINT_SECRET' }] } }),
    }));
    const redactCardMessage = vi.fn((raw: { message_id: string; body: { content: string } }) => {
      if (raw.message_id === 'om_first_secret') return { msg_type: 'text', body: { content: 'masked-first-paint' } };
      return raw;
    });
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: id => (id === 'sess-first-redact' ? session : undefined),
      resolveAppId: s => s.larkAppId,
      isTransportEnabled: () => true,
      readBotInfosRaw: () => [],
      getSelfIdentity: () => undefined,
      errorText: e => String(e),
      listSessionMessagesPage: listSpy as any,
      resolveMergedCardContent: resolveSpy as any,
      redactCardMessage,
      getUserProfile: vi.fn(async () => null) as any,
      listChatBotMembers: vi.fn(async () => []) as any,
      historyCache: { read: vi.fn(async () => undefined), storeRemote: vi.fn(async () => true) } as any,
    };
    try {
      const r = makeMockRes();
      await handleSessionHistoryGet(
        makeMockReq('/api/sessions/sess-first-redact/history?cache=prefer'),
        r.res, 'sess-first-redact', deps,
      );
      expect(r.status).toBe(200);
      // The resolver ran and the redactor was applied to its full card.
      expect(resolveSpy).toHaveBeenCalled();
      expect(redactCardMessage).toHaveBeenCalled();
      expect(JSON.stringify(r.json())).not.toContain('FIRST_PAINT_SECRET');
      // No resolved-card snapshot may be positively cached for the withheld card.
      expect(getCardSnapshotEntry('om_first_secret')).toBeUndefined();
      const row = r.json().messages.find((m: any) => m.messageId === 'om_first_secret');
      expect(JSON.stringify(row)).not.toContain('FIRST_PAINT_SECRET');
    } finally {
      deleteCardSnapshot('om_first_secret');
    }
  });

  it('re-masks the fresh response when a fence begins during the slow first-paint resolve', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-late-fence', chatId: 'oc_late', scope: 'thread',
      rootMessageId: 'om_root_late', larkAppId: 'cli_late',
    };
    const listSpy = vi.fn(async () => ({
      messages: [
        {
          message_id: 'om_late_text', msg_type: 'text', create_time: '1732950000000',
          root_id: 'om_root_late', sender: { id: 'ou_u', sender_type: 'user' },
          body: { content: JSON.stringify({ text: 'LATE_PRE_FENCE_BODY' }) },
        },
        {
          message_id: 'om_late_card', msg_type: 'interactive', create_time: '1732950010000',
          root_id: 'om_root_late', sender: { id: 'cli_late', sender_type: 'app' },
          body: { content: JSON.stringify({ elements: [[{ tag: 'text', text: '请升级至最新版本客户端' }]] }) },
        },
      ],
      hasMore: false,
    }));
    // Gate the resolver so the fence can begin while the request is in flight.
    let releaseResolve: () => void = () => undefined;
    const resolveGate = new Promise<void>(resolve => { releaseResolve = resolve; });
    const resolveSpy = vi.fn(async () => {
      await resolveGate;
      return { text: 'card', structuredContent: JSON.stringify({ schema: '2.0', body: { elements: [] } }) };
    });
    const reactionSpy = vi.fn(async () => completeReactionPage([{ emojiType: 'OK', operatorId: 'LATE_OPERATOR_SECRET' }]));
    let fenceActive = false;
    const chatFenceActive = vi.fn(async () => fenceActive);
    // Synchronous authoritative redactor mirroring the real store: masks every
    // row with a fence marker while the fence is active.
    const redactMessage = vi.fn((raw: any) => {
      if (!fenceActive) return raw;
      return {
        message_id: raw?.message_id,
        chat_id: raw?.chat_id,
        msg_type: 'text',
        body: { content: JSON.stringify({ text: PROTECTED_RESULT_PLACEHOLDER }) },
        __protectionFence: true,
      };
    });
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: id => (id === 'sess-late-fence' ? session : undefined),
      resolveAppId: s => s.larkAppId,
      isTransportEnabled: () => true,
      readBotInfosRaw: () => [],
      getSelfIdentity: () => undefined,
      errorText: e => String(e),
      listSessionMessagesPage: listSpy as any,
      resolveMergedCardContent: resolveSpy as any,
      listMessageReactions: reactionSpy as any,
      chatFenceActive,
      redactMessage: redactMessage as any,
      getUserProfile: vi.fn(async () => null) as any,
      listChatBotMembers: vi.fn(async () => []) as any,
      historyCache: { read: vi.fn(async () => undefined), storeRemote: vi.fn(async () => true) } as any,
    };
    const r = makeMockRes();
    const request = handleSessionHistoryGet(
      makeMockReq('/api/sessions/sess-late-fence/history?includeReactions=1&cache=prefer'),
      r.res, 'sess-late-fence', deps,
    );
    await vi.waitFor(() => expect(resolveSpy).toHaveBeenCalled(), { timeout: 5_000 });
    // Fence starts while the resolver is blocked.
    fenceActive = true;
    releaseResolve();
    await request;

    expect(r.status).toBe(200);
    // Reactions must not be fetched once the fence is observed active.
    expect(reactionSpy).not.toHaveBeenCalledWith('cli_late', 'om_late_text', expect.anything());
    const data = r.json();
    expect(JSON.stringify(data)).not.toContain('LATE_PRE_FENCE_BODY');
    expect(JSON.stringify(data)).not.toContain('LATE_OPERATOR_SECRET');
    const textRow = data.messages.find((m: any) => m.messageId === 'om_late_text');
    expect(textRow.content).toBe(PROTECTED_RESULT_PLACEHOLDER);
    expect(textRow.reactions).toEqual([]);
  });

  it('drops a pre-fence preload projection when the fence starts after the response', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-preload-fence-race', chatId: 'oc_preload_fence_race', scope: 'chat', larkAppId: 'cli_preload_fence',
    };
    const raw = {
      message_id: 'om_preload_fence_race', chat_id: session.chatId, msg_type: 'text', create_time: '1000',
      sender: { id: 'ou_sender', sender_type: 'user', sender_name: 'Sender' },
      body: { content: JSON.stringify({ text: 'PRE_FENCE_PRELOAD_SECRET' }) },
    };
    let fenceActive = false;
    let cached: Record<string, unknown> | undefined;
    let releaseFenceCheck = () => {};
    const fenceCheckGate = new Promise<void>(resolve => { releaseFenceCheck = resolve; });
    let markFenceCheckStarted = () => {};
    const fenceCheckStarted = new Promise<void>(resolve => { markFenceCheckStarted = resolve; });
    const chatFenceActive = vi.fn(async () => {
      markFenceCheckStarted();
      await fenceCheckGate;
      return fenceActive;
    });
    const storeRemote = vi.fn(async (_session: unknown, _appId: string, body: Record<string, unknown>) => {
      cached = body;
      return true;
    });
    const listSessionMessagesPage = vi.fn(async () => ({ messages: [raw], hasMore: false }));
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: () => session,
      resolveAppId: () => session.larkAppId,
      isTransportEnabled: () => true,
      readBotInfosRaw: () => [], getSelfIdentity: () => undefined, errorText: String,
      listSessionMessagesPage: listSessionMessagesPage as any,
      getUserProfile: vi.fn(async () => null) as any,
      listChatBotMembers: vi.fn(async () => []) as any,
      redactMessage: ((message: any) => {
        if (!fenceActive) return message;
        return {
          message_id: message.message_id, chat_id: message.chat_id, msg_type: 'text',
          body: { content: JSON.stringify({ text: PROTECTED_RESULT_PLACEHOLDER }) },
          __protectionFence: true,
        };
      }) as any,
      chatFenceActive,
      historyCache: { read: vi.fn(async () => cached), storeRemote } as any,
    };

    const first = makeMockRes();
    // A raw page cached before the fence must also be ineligible when the next
    // cache-preferred read arrives; merely skipping the later write is not enough.
    cached = {
      ok: true, scope: 'chat', cacheHit: true, hasMore: false,
      messages: [{
        messageId: raw.message_id, senderId: 'ou_sender', senderType: 'user', msgType: 'text',
        content: 'PRE_FENCE_PRELOAD_SECRET', createTime: 1000,
        parts: [{ type: 'text', text: 'PRE_FENCE_PRELOAD_SECRET' }],
      }],
    };
    await handleSessionHistoryGet(
      makeMockReq('/api/sessions/sess-preload-fence-race/history?preload=1'),
      first.res, session.sessionId, deps,
    );
    expect(first.json().messages[0].content).toBe('PRE_FENCE_PRELOAD_SECRET');
    await fenceCheckStarted;

    // The first response is already sent. A fence beginning in this later cache
    // window must make the whole raw projection ineligible for reuse.
    fenceActive = true;
    releaseFenceCheck();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(storeRemote).not.toHaveBeenCalled();

    const second = makeMockRes();
    await handleSessionHistoryGet(
      makeMockReq('/api/sessions/sess-preload-fence-race/history?cache=prefer&preload=1'),
      second.res, session.sessionId, deps,
    );
    expect(JSON.stringify(second.json())).not.toContain('PRE_FENCE_PRELOAD_SECRET');
    expect(second.json().messages[0]).toMatchObject({
      content: PROTECTED_RESULT_PLACEHOLDER, protectionFence: true,
    });
    expect(listSessionMessagesPage).toHaveBeenCalledTimes(2);
    expect(storeRemote).not.toHaveBeenCalled();

    const localOnly = makeMockRes();
    await handleSessionHistoryGet(
      makeMockReq('/api/sessions/sess-preload-fence-race/history?cache=only&preload=1'),
      localOnly.res, session.sessionId, deps,
    );
    expect(localOnly.json()).toMatchObject({ ok: true, cacheMiss: true, messages: [] });
    expect(JSON.stringify(localOnly.json())).not.toContain('PRE_FENCE_PRELOAD_SECRET');
    expect(listSessionMessagesPage).toHaveBeenCalledTimes(2);
    expect(storeRemote).not.toHaveBeenCalled();
  });

  it('revalidates memory cache hits after a real protection delivery completes between reads', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-history-delivered-cache-'));
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const protection = new ProtectedResultStore(config.session.dataDir);
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-real-delivered-cache', chatId: 'oc_real_delivered_cache', scope: 'chat', larkAppId: 'cli_real_delivered',
    };
    const secret = 'REAL_DELIVERED_PRE_FENCE_RAW';
    const raw = {
      message_id: 'om_real_delivered_secret', chat_id: session.chatId, msg_type: 'text', create_time: '1000',
      sender: { id: 'ou_sender', sender_type: 'user', sender_name: 'Sender' },
      body: { content: JSON.stringify({ text: secret }) },
    };
    const context: ProtectedResultContext = {
      appId: 'cli_real_delivered', pluginId: 'test-plugin', sessionId: session.sessionId,
      turnId: 'om_real_delivered_turn', ownerUnionId: 'on_owner', chatId: session.chatId,
    };
    const listPage = vi.fn(async () => ({ messages: [raw], hasMore: false }));
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: () => session,
      resolveAppId: () => session.larkAppId,
      isTransportEnabled: () => true,
      readBotInfosRaw: () => [], getSelfIdentity: () => undefined, errorText: String,
      listSessionMessagesPage: listPage as any,
      getUserProfile: vi.fn(async () => null) as any,
      listChatBotMembers: vi.fn(async () => []) as any,
      redactMessage: (message, chatId) => protection.redactMessage(message, chatId),
      chatFenceActive: chatId => protection.hasActiveChatFence(chatId),
      historyCache: cache,
    };
    const get = async (query: string) => {
      const out = makeMockRes();
      await handleSessionHistoryGet(
        makeMockReq(`/api/sessions/${session.sessionId}/history?${query}`), out.res, session.sessionId, deps,
      );
      return out;
    };
    try {
      const warm = await get('preload=1');
      expect(warm.json().messages[0].content).toBe(secret);
      await vi.waitFor(async () => {
        expect(JSON.stringify(await cache.read(session, session.larkAppId!))).toContain(secret);
      });

      protection.begin(context, 'receipt_real_delivered', 'd'.repeat(64));
      protection.update(context, 'receipt_real_delivered', {
        message: { messageId: raw.message_id, kind: 'primary' },
      });
      const pendingPrefer = await get('cache=prefer&preload=1');
      expect(pendingPrefer.json().messages[0].content).toBe(PROTECTED_RESULT_PLACEHOLDER);
      expect(JSON.stringify(pendingPrefer.json())).not.toContain(secret);
      const pendingOnly = await get('cache=only&preload=1');
      expect(pendingOnly.json()).toMatchObject({ cacheMiss: true, messages: [] });
      expect(JSON.stringify(pendingOnly.json())).not.toContain(secret);

      // No write race is needed: the whole delivery completes between reads.
      // A current-fence-only boolean now reads false, but the durable message
      // record must still prevent the pre-fence memory page from being served.
      protection.update(context, 'receipt_real_delivered', { status: 'delivered' });
      const deliveredPrefer = await get('cache=prefer&preload=1');
      expect(deliveredPrefer.json().messages[0]).toMatchObject({
        content: PROTECTED_RESULT_PLACEHOLDER, protectedRedacted: true,
      });
      expect(JSON.stringify(deliveredPrefer.json())).not.toContain(secret);
      const deliveredOnly = await get('cache=only&preload=1');
      expect(deliveredOnly.json()).toMatchObject({ cacheMiss: true, messages: [] });
      expect(JSON.stringify(deliveredOnly.json())).not.toContain(secret);
      expect(listPage).toHaveBeenCalledTimes(3);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rechecks the durable ledger inside storeRemote after its last awaited read', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-history-store-fence-'));
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const protection = new ProtectedResultStore(config.session.dataDir);
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-real-store-fence', chatId: 'oc_real_store_fence', scope: 'chat', larkAppId: 'cli_real_store',
    };
    const secret = 'REAL_STORE_WINDOW_PRE_FENCE_RAW';
    const raw = {
      message_id: 'om_real_store_window_secret', chat_id: session.chatId, msg_type: 'text', create_time: '1000',
      sender: { id: 'ou_sender', sender_type: 'user', sender_name: 'Sender' },
      body: { content: JSON.stringify({ text: secret }) },
    };
    const context: ProtectedResultContext = {
      appId: 'cli_real_store', pluginId: 'test-plugin', sessionId: session.sessionId,
      turnId: 'om_real_store_turn', ownerUnionId: 'on_owner', chatId: session.chatId,
    };
    const originalRead = cache.read.bind(cache);
    const originalStoreRemote = cache.storeRemote.bind(cache);
    let readCalls = 0;
    let releaseSecondRead = () => {};
    const secondReadGate = new Promise<void>(resolve => { releaseSecondRead = resolve; });
    let markSecondReadStarted = () => {};
    const secondReadStarted = new Promise<void>(resolve => { markSecondReadStarted = resolve; });
    cache.read = (async (...args: Parameters<typeof cache.read>) => {
      readCalls += 1;
      if (readCalls === 2) {
        markSecondReadStarted();
        await secondReadGate;
      }
      return originalRead(...args);
    }) as typeof cache.read;
    let firstStoreResult: boolean | undefined;
    let storeCalls = 0;
    let markFirstStoreDone = () => {};
    const firstStoreDone = new Promise<void>(resolve => { markFirstStoreDone = resolve; });
    cache.storeRemote = (async (...args: Parameters<typeof cache.storeRemote>) => {
      const result = await originalStoreRemote(...args);
      storeCalls += 1;
      if (storeCalls === 1) {
        firstStoreResult = result;
        markFirstStoreDone();
      }
      return result;
    }) as typeof cache.storeRemote;
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: () => session,
      resolveAppId: () => session.larkAppId,
      isTransportEnabled: () => true,
      readBotInfosRaw: () => [], getSelfIdentity: () => undefined, errorText: String,
      listSessionMessagesPage: vi.fn(async () => ({ messages: [raw], hasMore: false })) as any,
      getUserProfile: vi.fn(async () => null) as any,
      listChatBotMembers: vi.fn(async () => []) as any,
      redactMessage: (message, chatId) => protection.redactMessage(message, chatId),
      chatFenceActive: chatId => protection.hasActiveChatFence(chatId),
      historyCache: cache,
    };
    const get = async (query: string) => {
      const out = makeMockRes();
      await handleSessionHistoryGet(
        makeMockReq(`/api/sessions/${session.sessionId}/history?${query}`), out.res, session.sessionId, deps,
      );
      return out;
    };
    try {
      const warm = await get('preload=1');
      expect(warm.json().messages[0].content).toBe(secret);
      await secondReadStarted;

      // The response and its fence preflight have completed. Open the durable
      // fence while the serialized store is paused at its final awaited read.
      protection.begin(context, 'receipt_real_store_window', 'e'.repeat(64));
      protection.update(context, 'receipt_real_store_window', {
        message: { messageId: raw.message_id, kind: 'primary' },
      });
      releaseSecondRead();
      await firstStoreDone;
      expect(firstStoreResult).toBe(false);

      const pendingPrefer = await get('cache=prefer&preload=1');
      expect(pendingPrefer.json().messages[0].content).toBe(PROTECTED_RESULT_PLACEHOLDER);
      expect(JSON.stringify(pendingPrefer.json())).not.toContain(secret);
      const pendingOnly = await get('cache=only&preload=1');
      expect(pendingOnly.json()).toMatchObject({ cacheMiss: true, messages: [] });
      expect(JSON.stringify(pendingOnly.json())).not.toContain(secret);

      protection.update(context, 'receipt_real_store_window', { status: 'delivered' });
      const deliveredPrefer = await get('cache=prefer&preload=1');
      expect(deliveredPrefer.json().messages[0].content).toBe(PROTECTED_RESULT_PLACEHOLDER);
      expect(JSON.stringify(deliveredPrefer.json())).not.toContain(secret);
      const deliveredOnly = await get('cache=only&preload=1');
      expect(deliveredOnly.json()).toMatchObject({ cacheMiss: true, messages: [] });
      expect(JSON.stringify(deliveredOnly.json())).not.toContain(secret);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('covers the resolver A-side text with the redactor when B-side is an upgrade fallback', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-a-side', chatId: 'oc_aside', scope: 'thread',
      rootMessageId: 'om_root_aside', larkAppId: 'cli_aside',
    };
    const upgradeFallback = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: '请升级至最新版本客户端' }] } });
    const listSpy = vi.fn(async () => ({
      messages: [{
        message_id: 'om_a_side', msg_type: 'interactive', create_time: '1732950000000',
        root_id: 'om_root_aside', sender: { id: 'cli_aside', sender_type: 'app' },
        body: { content: upgradeFallback },
      }],
      hasMore: false,
    }));
    // Real A/B merged shape: A-side carries the secret text, B-side is fallback.
    const resolveSpy = vi.fn(async () => ({
      text: 'A_SIDE_FIRST_PAINT_SECRET',
      structuredContent: upgradeFallback,
    }));
    const redactCardMessage = vi.fn((raw: { msg_type?: string; body?: { content?: string } }) => {
      const content = raw?.body?.content ?? '';
      if (content.includes('A_SIDE_FIRST_PAINT_SECRET')) {
        return { msg_type: 'text', body: { content: 'masked-a-side' } };
      }
      return raw;
    });
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: id => (id === 'sess-a-side' ? session : undefined),
      resolveAppId: s => s.larkAppId,
      isTransportEnabled: () => true,
      readBotInfosRaw: () => [],
      getSelfIdentity: () => undefined,
      errorText: e => String(e),
      listSessionMessagesPage: listSpy as any,
      resolveMergedCardContent: resolveSpy as any,
      redactCardMessage,
      getUserProfile: vi.fn(async () => null) as any,
      listChatBotMembers: vi.fn(async () => []) as any,
      historyCache: { read: vi.fn(async () => undefined), storeRemote: vi.fn(async () => true) } as any,
    };
    try {
      const r = makeMockRes();
      await handleSessionHistoryGet(
        makeMockReq('/api/sessions/sess-a-side/history?cache=prefer'),
        r.res, 'sess-a-side', deps,
      );
      expect(r.status).toBe(200);
      // The boundary must be consulted for the A-side text probe.
      expect(redactCardMessage).toHaveBeenCalled();
      expect(JSON.stringify(r.json())).not.toContain('A_SIDE_FIRST_PAINT_SECRET');
      expect(getCardSnapshotEntry('om_a_side')).toBeUndefined();
    } finally {
      deleteCardSnapshot('om_a_side');
    }
  });

  it('re-masks when protection becomes durable (delivered) during the slow resolve', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-durable-late', chatId: 'oc_dl', scope: 'thread',
      rootMessageId: 'om_root_dl', larkAppId: 'cli_dl',
    };
    const listSpy = vi.fn(async () => ({
      messages: [
        {
          message_id: 'om_durable_late', msg_type: 'text', create_time: '1732950000000',
          root_id: 'om_root_dl', sender: { id: 'ou_u', sender_type: 'user' },
          body: { content: JSON.stringify({ text: 'DURABLE_LATE_SECRET' }) },
        },
        {
          message_id: 'om_durable_card', msg_type: 'interactive', create_time: '1732950010000',
          root_id: 'om_root_dl', sender: { id: 'cli_dl', sender_type: 'app' },
          body: { content: JSON.stringify({ elements: [[{ tag: 'text', text: '请升级至最新版本客户端' }]] }) },
        },
      ],
      hasMore: false,
    }));
    let releaseResolve: () => void = () => undefined;
    const gate = new Promise<void>(resolve => { releaseResolve = resolve; });
    const resolveSpy = vi.fn(async () => { await gate; return { text: 'c', structuredContent: JSON.stringify({ schema: '2.0', body: { elements: [] } }) }; });
    const reactionSpy = vi.fn(async () => completeReactionPage([{ emojiType: 'OK', operatorId: 'DURABLE_LATE_OPERATOR_om_durable_late' }]));
    let durable = false;
    const redactMessage = vi.fn((raw: any) => {
      if (!durable) return raw;
      return {
        message_id: raw?.message_id, chat_id: raw?.chat_id, msg_type: 'text',
        body: { content: JSON.stringify({ text: PROTECTED_RESULT_PLACEHOLDER }) },
      }; // durable: no __protectionFence marker
    });
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: id => (id === 'sess-durable-late' ? session : undefined),
      resolveAppId: s => s.larkAppId, isTransportEnabled: () => true,
      readBotInfosRaw: () => [], getSelfIdentity: () => undefined, errorText: e => String(e),
      listSessionMessagesPage: listSpy as any, resolveMergedCardContent: resolveSpy as any,
      listMessageReactions: reactionSpy as any, redactMessage: redactMessage as any,
      getUserProfile: vi.fn(async () => null) as any, listChatBotMembers: vi.fn(async () => []) as any,
      historyCache: { read: vi.fn(async () => undefined), storeRemote: vi.fn(async () => true) } as any,
    };
    const r = makeMockRes();
    const request = handleSessionHistoryGet(
      makeMockReq('/api/sessions/sess-durable-late/history?includeReactions=1&cache=prefer'),
      r.res, 'sess-durable-late', deps,
    );
    await vi.waitFor(() => expect(resolveSpy).toHaveBeenCalled(), { timeout: 5_000 });
    durable = true; // begin -> register -> delivered while resolver blocked
    releaseResolve();
    await request;
    expect(r.status).toBe(200);
    expect(reactionSpy).not.toHaveBeenCalledWith('cli_dl', 'om_durable_late', expect.anything());
    const data = r.json();
    expect(JSON.stringify(data)).not.toContain('DURABLE_LATE_SECRET');
    expect(JSON.stringify(data)).not.toContain('DURABLE_LATE_OPERATOR_om_durable_late');
    const row = data.messages.find((m: any) => m.messageId === 'om_durable_late');
    expect(row.content).toBe(PROTECTED_RESULT_PLACEHOLDER);
    expect(row.protectedRedacted).toBe(true);
    expect(row.reactions).toEqual([]);
  });

  it('uses the canonical projection at send time, stripping mentions and reference ids', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-canonical', chatId: 'oc_canon', scope: 'thread',
      rootMessageId: 'om_root_canon', larkAppId: 'cli_canon',
    };
    const rawWithRefs = {
      message_id: 'om_canon', msg_type: 'text', create_time: '1732950000000',
      root_id: 'om_root', parent_id: 'om_parent_sensitive', thread_id: 'omt_sensitive',
      sender: { id: 'ou_u', sender_type: 'user' },
      mentions: [{ key: '@_user_1', name: 'Protected Mention Name', id: 'ou_protected_mention', open_id: 'ou_protected_mention' }],
      body: { content: JSON.stringify({ text: 'CANON_RAW_SECRET' }) },
    };
    const listSpy = vi.fn(async () => ({ messages: [rawWithRefs], hasMore: false }));
    const redactMessage = vi.fn((raw: any) => ({
      ...raw,
      msg_type: 'text',
      // The store redactor retains routing ids; the canonical constructor must drop them.
      body: { content: JSON.stringify({ text: PROTECTED_RESULT_PLACEHOLDER }) },
    }));
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: id => (id === 'sess-canonical' ? session : undefined),
      resolveAppId: s => s.larkAppId, isTransportEnabled: () => true,
      readBotInfosRaw: () => [], getSelfIdentity: () => undefined, errorText: e => String(e),
      listSessionMessagesPage: listSpy as any, redactMessage: redactMessage as any,
      getUserProfile: vi.fn(async () => null) as any, listChatBotMembers: vi.fn(async () => []) as any,
      historyCache: { read: vi.fn(async () => undefined), storeRemote: vi.fn(async () => true) } as any,
    };
    const r = makeMockRes();
    await handleSessionHistoryGet(
      makeMockReq('/api/sessions/sess-canonical/history?cache=prefer'),
      r.res, 'sess-canonical', deps,
    );
    const row = r.json().messages.find((m: any) => m.messageId === 'om_canon');
    expect(row.content).toBe(PROTECTED_RESULT_PLACEHOLDER);
    expect(row.mentions).toBeUndefined();
    expect(row.parentId).toBeUndefined();
    expect(row.rootId).toBeUndefined();
    expect(row.threadId).toBeUndefined();
    expect(JSON.stringify(row)).not.toContain('ou_protected_mention');
    expect(JSON.stringify(row)).not.toContain('om_parent_sensitive');
    expect(JSON.stringify(row)).not.toContain('omt_sensitive');
    expect(JSON.stringify(row)).not.toContain('CANON_RAW_SECRET');
  });

  it('leaves reactions undefined (not []) when includeReactions is absent so the browser hydrates', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-no-rx', chatId: 'oc_norx', scope: 'thread',
      rootMessageId: 'om_root_norx', larkAppId: 'cli_norx',
    };
    const listSpy = vi.fn(async () => ({
      messages: [{
        message_id: 'om_norx', msg_type: 'text', create_time: '1732950000000',
        root_id: 'om_root_norx', sender: { id: 'ou_u', sender_type: 'user' },
        body: { content: JSON.stringify({ text: 'plain' }) },
      }],
      hasMore: false,
    }));
    const reactionSpy = vi.fn(async () => completeReactionPage());
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: id => (id === 'sess-no-rx' ? session : undefined),
      resolveAppId: s => s.larkAppId, isTransportEnabled: () => true,
      readBotInfosRaw: () => [], getSelfIdentity: () => undefined, errorText: e => String(e),
      listSessionMessagesPage: listSpy as any, listMessageReactions: reactionSpy as any,
      getUserProfile: vi.fn(async () => null) as any, listChatBotMembers: vi.fn(async () => []) as any,
      historyCache: { read: vi.fn(async () => undefined), storeRemote: vi.fn(async () => true) } as any,
    };
    const r = makeMockRes();
    // No includeReactions query param.
    await handleSessionHistoryGet(
      makeMockReq('/api/sessions/sess-no-rx/history?cache=prefer'),
      r.res, 'sess-no-rx', deps,
    );
    expect(reactionSpy).not.toHaveBeenCalled();
    const row = r.json().messages.find((m: any) => m.messageId === 'om_norx');
    expect(row).toBeTruthy();
    expect(Object.prototype.hasOwnProperty.call(row, 'reactions')).toBe(false);
    expect(row.reactions).toBeUndefined();

    // Positive control: explicit includeReactions=1 attaches an (empty) array.
    const r2 = makeMockRes();
    await handleSessionHistoryGet(
      makeMockReq('/api/sessions/sess-no-rx/history?includeReactions=1&cache=prefer'),
      r2.res, 'sess-no-rx', deps,
    );
    expect(r2.json().messages[0].reactions).toEqual([]);
  });

  it('filters protected ids via the default global cache when deps omit historyCache (production shape)', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-prod-rx-default',
      chatId: 'oc_prod_rx',
      rootMessageId: 'om_root_prod',
      scope: 'thread',
      larkAppId: 'cli_prod_rx',
    };
    const cache = getDaemonSessionHistoryCache();
    await cache.storeRemote(session, 'cli_prod_rx', {
      messages: [
        {
          messageId: 'om_protected_default',
          msgType: 'text',
          content: '[受保护的查询结果：仅可查询脱敏投递状态]',
          createTime: 100,
          protectedRedacted: true,
        },
        { messageId: 'om_open_default', msgType: 'text', content: 'open', createTime: 101 },
      ],
    });
    const registry = new SessionHistoryAccessRegistry();
    registry.recordMessages(session.sessionId, session.chatId, [
      'om_protected_default', 'om_open_default',
    ]);
    const reactionSpy = vi.fn(async (_appId: string, mid: string) => completeReactionPage([
      { emojiType: 'THUMBSUP', operatorId: `OPERATOR_${mid}`, operatorType: 'user' },
    ]));
    // Deliberately NO historyCache dep: mirrors production sessionHistoryRouteDeps.
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: id => (id === session.sessionId ? session : undefined),
      resolveAppId: s => s.larkAppId,
      isTransportEnabled: () => true,
      readBotInfosRaw: () => [],
      getSelfIdentity: () => undefined,
      errorText: e => String(e),
      listMessageReactions: reactionSpy as any,
      accessRegistry: registry,
    };
    const r = makeMockRes();
    await handleSessionHistoryReactionsGet(
      makeMockReq('/api/sessions/sess-prod-rx-default/history/reactions?messageIds=om_protected_default,om_open_default'),
      r.res,
      session.sessionId,
      deps,
    );
    expect(r.status).toBe(200);
    // The protected id is never fetched; the open control id is (proves the
    // default cache resolved and the response is not blanket fail-closed).
    expect(reactionSpy).not.toHaveBeenCalledWith('cli_prod_rx', 'om_protected_default', expect.anything());
    expect(reactionSpy).toHaveBeenCalledWith('cli_prod_rx', 'om_open_default', expect.anything());
    const body = r.json();
    expect(body.reactionsByMessageId['om_protected_default']).toBeUndefined();
    expect(body.reactionsByMessageId['om_open_default']).toBeTruthy();
    expect(JSON.stringify(body)).not.toContain('OPERATOR_SECRET_DEFAULT');
    expect(JSON.stringify(body)).not.toContain('OPERATOR_om_protected_default');
  });

  it('authoritatively blocks reactions when the cache misses but ProtectedResultStore has a delivered record', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-sec3-store',
      chatId: 'oc_sec3',
      rootMessageId: 'om_root_sec3',
      scope: 'thread',
      larkAppId: 'cli_sec3',
    };
    // Register a delivered protected message in the SAME durable data dir the
    // handler's default checker reads. The history cache is intentionally cold.
    const protection = new ProtectedResultStore(config.session.dataDir);
    const ctx: ProtectedResultContext = {
      appId: 'cli_sec3', pluginId: 'test-plugin', sessionId: 'sess-sec3-store',
      turnId: 'om_sec3_turn', ownerUnionId: 'on_owner', chatId: 'oc_sec3',
    };
    protection.begin(ctx, 'receipt_sec3', 'c'.repeat(64));
    protection.update(ctx, 'receipt_sec3', { message: { messageId: 'om_sec3_protected', kind: 'primary' } });
    protection.update(ctx, 'receipt_sec3', { status: 'delivered' });

    const registry = new SessionHistoryAccessRegistry();
    registry.recordMessages(session.sessionId, session.chatId, ['om_sec3_protected']);
    const reactionSpy = vi.fn(async () => completeReactionPage([
      { emojiType: 'THUMBSUP', operatorId: 'OPERATOR_SECRET_STORE', operatorType: 'user' },
    ]));
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: id => (id === session.sessionId ? session : undefined),
      resolveAppId: s => s.larkAppId,
      isTransportEnabled: () => true,
      readBotInfosRaw: () => [],
      getSelfIdentity: () => undefined,
      errorText: e => String(e),
      listMessageReactions: reactionSpy as any,
      accessRegistry: registry,
      // No historyCache dep -> handler uses the global cache (cold for this id)
      // and then the durable ProtectedResultStore checker.
    };
    const r = makeMockRes();
    await handleSessionHistoryReactionsGet(
      makeMockReq('/api/sessions/sess-sec3-store/history/reactions?messageIds=om_sec3_protected'),
      r.res,
      session.sessionId,
      deps,
    );
    expect(reactionSpy).not.toHaveBeenCalled();
    expect(r.json().reactionsByMessageId).toEqual({});
    expect(JSON.stringify(r.json())).not.toContain('OPERATOR_SECRET_STORE');
  });

  it('respects reaction batch concurrency limit and aggregates duplicates cleanly', async () => {
    expect(aggregateMessageReactions([
      { emojiType: 'OK', operatorId: 'ou_1', operatorType: 'user' },
      { emojiType: 'OK', operatorId: 'ou_1', operatorType: 'user' },
      { emojiType: 'DONE', operatorId: 'ou_2', operatorType: 'user' },
    ])).toEqual([
      { emojiType: 'OK', count: 2, operators: [{ id: 'ou_1', type: 'user' }] },
      { emojiType: 'DONE', count: 1, operators: [{ id: 'ou_2', type: 'user' }] },
    ]);

    let active = 0;
    let peak = 0;
    const ids = Array.from({ length: 12 }, (_, i) => `om_batch_${i}`);
    const map = await fetchReactionsBatch(
      ids,
      async id => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise(r => setTimeout(r, 8));
        active -= 1;
        if (id.endsWith('3')) throw new Error('boom');
        return completeReactionPage([{ emojiType: 'HEART', operatorId: 'ou_x', operatorType: 'user' }]);
      },
      { concurrency: 3, totalBudgetMs: 5_000 },
    );
    expect(peak).toBeLessThanOrEqual(3);
    expect(map.get('om_batch_0')?.reactions[0]?.emojiType).toBe('HEART');
    expect(map.get('om_batch_3')).toEqual({ reactions: [], reactionsComplete: false });
  });

  it('expands merge_forward messages after verifying session ownership and authorizes nested child media', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-mf',
      chatId: 'oc_mf',
      scope: 'chat',
      larkAppId: 'cli_mf',
    };
    const registry = new SessionHistoryAccessRegistry();
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: id => (id === 'sess-mf' ? session : undefined),
      resolveAppId: s => s.larkAppId,
      isTransportEnabled: () => true,
      readBotInfosRaw: () => [],
      getSelfIdentity: () => undefined,
      errorText: e => String(e),
      getMessageDetail: vi.fn(async () => ({
        items: [{ message_id: 'om_mf_outer', chat_id: 'oc_mf', msg_type: 'merge_forward', body: { content: '{}' } }],
      })),
      fetchMergeForwardItems: vi.fn(async () => [
        { message_id: 'om_mf_outer', msg_type: 'merge_forward', body: { content: '{}' } },
        {
          message_id: 'om_mf_child_1',
          upper_message_id: 'om_mf_outer',
          msg_type: 'image',
          create_time: '1732950010000',
          sender: { id: 'ou_orig', sender_type: 'user', sender_name: 'Origin User' },
          body: { content: JSON.stringify({ image_key: 'img_v3_nested_1' }) },
        },
      ]),
      getUserProfile: vi.fn(async () => null) as any,
      listChatBotMembers: vi.fn(async () => []) as any,
      accessRegistry: registry,
    };

    const res = makeMockRes();
    await handleSessionHistoryMergeForwardGet(
      makeMockReq('/api/sessions/sess-mf/history/om_mf_outer/merge-forward'),
      res.res,
      'sess-mf',
      'om_mf_outer',
      deps,
    );
    expect(res.status).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]).toMatchObject({
      messageId: 'om_mf_child_1',
      senderName: 'Origin User',
      parts: [{ type: 'image', imageKey: 'img_v3_nested_1' }],
    });

    // Nested child image uses outer forward `om_mf_outer` as primary download ID
    // (avoiding 230002 on foreign chats) and falls back to leaf `om_mf_child_1`.
    const access = await verifySessionMessageAccess(session, 'cli_mf', 'om_mf_child_1', 'img_v3_nested_1', {
      accessRegistry: registry,
    });
    expect(access).toEqual({
      ok: true,
      primaryMessageId: 'om_mf_outer',
      fallbackMessageIds: ['om_mf_child_1'],
    });

    const dlSpy = vi.fn(async (_appId, _mid, _key, _type, savePath) => {
      writeFileSync(savePath, VALID_PNG);
    });
    const mediaRes = makeMockRes();
    await handleSessionHistoryMediaGet(
      makeMockReq('/api/sessions/sess-mf/media/om_mf_child_1/img_v3_nested_1?type=image'),
      mediaRes.res,
      'sess-mf',
      'om_mf_child_1',
      'img_v3_nested_1',
      { ...deps, downloadMessageResource: dlSpy as any },
    );
    expect(mediaRes.status).toBe(200);
    expect(dlSpy).toHaveBeenCalledWith(
      'cli_mf',
      'om_mf_outer',
      'img_v3_nested_1',
      'image',
      expect.any(String),
      undefined,
      expect.objectContaining({ fallbackMessageIds: ['om_mf_child_1'], allowUserTokenFallback: false }),
    );
  });

  it('invalidates stale cached card snapshots when live Format A update_time is newer and bounds card resolution concurrency', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-stale',
      chatId: 'oc_stale',
      rootMessageId: 'om_root_stale',
      scope: 'thread',
      larkAppId: 'cli_stale',
    };
    recordCardSnapshot('om_stale_card', JSON.stringify({
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: 'Old Pending Card' }, template: 'orange' },
      body: { elements: [{ tag: 'markdown', content: 'Waiting...' }] },
    }));

    let inFlight = 0;
    let peakInFlight = 0;
    const resolveRequestOptions: any[] = [];
    const resolveSpy = vi.fn(async (_appId: string, mid: string, _numberer?: unknown, options?: any) => {
      resolveRequestOptions.push(options);
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise(r => setTimeout(r, 5));
      inFlight -= 1;
      return {
        text: `Updated ${mid}`,
        structuredContent: JSON.stringify({
          schema: '2.0',
          header: { title: { tag: 'plain_text', content: `Updated ${mid}` }, template: 'green' },
          body: { elements: [{ tag: 'markdown', content: 'Approved' }] },
        }),
      };
    });

    const futureUpdateTime = String(Date.now() + 60_000);
    const messages = [
      {
        message_id: 'om_stale_card',
        msg_type: 'interactive',
        create_time: '1732950000000',
        update_time: futureUpdateTime,
        root_id: 'om_root_stale',
        sender: { id: 'cli_stale', sender_type: 'app' },
        // Format A simplified shape returned by Feishu list API
        body: { content: JSON.stringify({ title: 'Updated', elements: [[{ tag: 'text', text: 'Approved' }]] }) },
      },
      ...Array.from({ length: 10 }, (_, i) => ({
        message_id: `om_cold_${i}`,
        msg_type: 'interactive',
        create_time: String(1732950001000 + i),
        root_id: 'om_root_stale',
        sender: { id: 'cli_stale', sender_type: 'app' },
        body: { content: JSON.stringify({ elements: [[{ tag: 'text', text: '请升级至最新版本客户端' }]] }) },
      })),
    ];

    const res = makeMockRes();
    try {
      await handleSessionHistoryGet(
        makeMockReq('/api/sessions/sess-stale/history?limit=50&cardResolve=all'),
        res.res,
        'sess-stale',
        {
          findSessionRecord: id => (id === 'sess-stale' ? session : undefined),
          resolveAppId: s => s.larkAppId,
          isTransportEnabled: () => true,
          readBotInfosRaw: () => [],
          getSelfIdentity: () => undefined,
          errorText: e => String(e),
          listSessionMessagesPage: vi.fn(async () => ({ messages, hasMore: false })) as any,
          resolveMergedCardContent: resolveSpy as any,
          getUserProfile: vi.fn(async () => null) as any,
          listChatBotMembers: vi.fn(async () => []) as any,
          accessRegistry: new SessionHistoryAccessRegistry(),
        },
      );
      expect(res.status).toBe(200);
      const body = res.json();
      expect(body.messages[0].card?.header?.title).toBe('Updated om_stale_card');
      expect(body.messages[0].card?.source).toBe('merged');
      expect(peakInFlight).toBeLessThanOrEqual(5);
      expect(resolveRequestOptions.length).toBeGreaterThan(0);
      for (const options of resolveRequestOptions) {
        expect(options.timeoutMs).toBeGreaterThan(0);
        expect(options.timeoutMs).toBeLessThanOrEqual(5_000);
        expect(options.signal).toBeInstanceOf(AbortSignal);
        expect(options.signal.aborted).toBe(false);
      }
    } finally {
      deleteCardSnapshot('om_stale_card');
    }
  });

  it('bounds first-paint cold-card work to the newest four within 800ms and skips it for preloads', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-first-budget', chatId: 'oc_first_budget', rootMessageId: 'om_root_first_budget',
      scope: 'thread', larkAppId: 'cli_first_budget',
    };
    const messages = Array.from({ length: 10 }, (_, index) => ({
      message_id: `om_first_cold_${index}`, msg_type: 'interactive', create_time: String(1732950000000 + index),
      root_id: session.rootMessageId, sender: { id: session.larkAppId, sender_type: 'app' },
      body: { content: JSON.stringify({ elements: [[{ tag: 'text', text: '请升级至最新版本客户端' }]] }) },
    }));
    const resolvedIds: string[] = [];
    const budgets: number[] = [];
    const resolveSpy = vi.fn(async (_appId: string, mid: string, _numberer?: unknown, options?: any) => {
      resolvedIds.push(mid);
      budgets.push(options.timeoutMs);
      return {
        text: mid,
        structuredContent: JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: mid }] } }),
      };
    });
    const historyCache = { read: vi.fn(async () => undefined), storeRemote: vi.fn(async () => true) };
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: () => session,
      resolveAppId: () => session.larkAppId,
      isTransportEnabled: () => true,
      readBotInfosRaw: () => [], getSelfIdentity: () => undefined, errorText: String,
      listSessionMessagesPage: vi.fn(async () => ({ messages, hasMore: false })) as any,
      resolveMergedCardContent: resolveSpy as any,
      getUserProfile: vi.fn(async () => null) as any,
      listChatBotMembers: vi.fn(async () => []) as any,
      accessRegistry: new SessionHistoryAccessRegistry(),
      historyCache: historyCache as any,
    };
    try {
      const first = makeMockRes();
      await handleSessionHistoryGet(
        makeMockReq('/api/sessions/sess-first-budget/history?limit=25&cache=prefer'),
        first.res, session.sessionId, deps,
      );
      expect(first.status).toBe(200);
      expect(resolvedIds).toEqual(['om_first_cold_6', 'om_first_cold_7', 'om_first_cold_8', 'om_first_cold_9']);
      expect(budgets.every(budget => budget > 0 && budget <= 800)).toBe(true);
      expect(first.json().deferredCardCount).toBe(6);
      expect(historyCache.storeRemote).toHaveBeenCalledTimes(1);

      resolvedIds.length = 0;
      for (let index = 0; index < 10; index += 1) deleteCardSnapshot(`om_first_cold_${index}`);
      const preload = makeMockRes();
      await handleSessionHistoryGet(
        makeMockReq('/api/sessions/sess-first-budget/history?limit=25&cache=prefer&preload=1'),
        preload.res, session.sessionId, deps,
      );
      expect(preload.status).toBe(200);
      expect(resolvedIds).toEqual([]);
      expect(preload.json().deferredCardCount).toBe(10);
      expect(historyCache.storeRemote).toHaveBeenCalledTimes(2);
    } finally {
      for (let index = 0; index < 10; index += 1) deleteCardSnapshot(`om_first_cold_${index}`);
    }
  });

  it('serves resolved cards by id only for registry-authorized messages', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-cards', chatId: 'oc_cards', scope: 'thread',
      rootMessageId: 'om_root_cards', larkAppId: 'cli_cards',
    };
    const registry = new SessionHistoryAccessRegistry();
    registry.recordMessages(session.sessionId, session.chatId, ['om_card_ok']);
    const resolveSpy = vi.fn(async () => ({
      text: 'resolved',
      structuredContent: JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'ok' }] } }),
    }));
    const res = makeMockRes();
    await handleSessionHistoryCardsGet(
      makeMockReq('/api/sessions/sess-cards/history/cards?messageIds=om_card_ok,om_card_denied'),
      res.res, session.sessionId,
      {
        findSessionRecord: () => session,
        resolveAppId: () => session.larkAppId,
        isTransportEnabled: () => true,
        resolveMergedCardContent: resolveSpy as any,
        getMessageDetail: vi.fn(async (_appId: string, mid: string) => ({
          items: [{ message_id: mid, chat_id: 'oc_other_chat' }],
        })),
        accessRegistry: registry,
      } as any,
    );
    expect(res.status).toBe(200);
    const map = res.json().cardsByMessageId;
    expect(map.om_card_ok?.card?.schema).toBe('2.0');
    expect(map.om_card_denied).toBeUndefined();
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(getCardSnapshotEntry('om_card_ok')).toBeDefined();
    deleteCardSnapshot('om_card_ok');
  });

  it('marks private schedule card history local before app or transport resolution', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-cards-private', chatId: 'schedule-private:local', scope: 'chat',
    };
    const deps = {
      findSessionRecord: () => session,
      resolveAppId: () => { throw new Error('must not resolve an app for a private schedule session'); },
      isTransportEnabled: () => { throw new Error('must not check transport for a private schedule session'); },
    } as any;
    const res = makeMockRes();
    await handleSessionHistoryCardsGet(
      makeMockReq(`/api/sessions/${session.sessionId}/history/cards?messageIds=om_1`),
      res.res, session.sessionId, deps,
    );
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true, source: 'local', cardsByMessageId: {} });
  });

  it('restores an edited cross-bot Card 2.0 with an image through both live representations', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-cards-edited', chatId: 'oc_cards_edited', scope: 'chat', larkAppId: 'cli_observer',
    };
    const id = 'om_cross_bot_edited';
    const registry = new SessionHistoryAccessRegistry();
    registry.recordMessages(session.sessionId, session.chatId, [id]);
    const simplified = JSON.stringify({
      title: '', elements: [[{ tag: 'text', text: '[图片]请升级至最新版本客户端，以查看内容' }]],
    });
    const edited = JSON.stringify({
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: 'Edited answer' }, template: 'green' },
      body: { elements: [
        { tag: 'markdown', content: 'Final edited text' },
        { tag: 'img', img_key: 'img_v3_edited_image', alt: { tag: 'plain_text', content: 'Edited diagram' } },
      ] },
    });
    const readDetail = vi.fn(async (_appId: string, mid: string, options?: { userCardContent?: boolean }) => ({
      items: [{
        message_id: mid,
        chat_id: session.chatId,
        update_time: '2000',
        sender: { id: 'ou_other_bot', sender_type: 'app' },
        body: { content: options?.userCardContent === false ? simplified : edited },
      }],
    }));
    const deps = {
      findSessionRecord: () => session,
      resolveAppId: () => session.larkAppId,
      isTransportEnabled: () => true,
      resolveMergedCardContent: (appId: string, mid: string, numberer?: unknown, options?: unknown) =>
        resolveMergedCardContentWithDetail(appId, mid, numberer as any, options as any, readDetail as any),
      accessRegistry: registry,
    } as any;
    try {
      const res = makeMockRes();
      await handleSessionHistoryCardsGet(
        makeMockReq(`/api/sessions/${session.sessionId}/history/cards?messageIds=${id}`),
        res.res, session.sessionId, deps,
      );
      expect(res.status).toBe(200);
      expect(readDetail.mock.calls.map(call => call[2]?.userCardContent)).toEqual([false, true]);
      const restored = res.json().cardsByMessageId[id];
      expect(restored.card).toMatchObject({
        schema: '2.0', source: 'merged', header: { title: 'Edited answer', template: 'green' },
      });
      expect(JSON.stringify(restored.card.elements)).toContain('img_v3_edited_image');
      expect(restored.content).toContain('Final edited text');
      expect(JSON.stringify(restored)).not.toContain('请升级至最新版本客户端');
      expect(JSON.stringify(getCardSnapshotEntry(id)?.card)).toContain('Final edited text');
    } finally {
      deleteCardSnapshot(id);
    }
  });

  it('omits a protected card from background hydration and fails closed when the redactor throws', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-cards-protect', chatId: 'oc_cards_p', scope: 'thread',
      rootMessageId: 'om_root_cards_p', larkAppId: 'cli_cards_p',
    };
    const registry = new SessionHistoryAccessRegistry();
    registry.recordMessages(session.sessionId, session.chatId, ['om_card_secret', 'om_card_allowed', 'om_card_throw']);
    const secretJson = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'SECRET_CARD_5623' }] } });
    const allowedJson = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'ALLOWED_CARD_OK' }] } });
    const resolveSpy = vi.fn(async (_appId: string, mid: string) => ({
      text: 'resolved', structuredContent: mid === 'om_card_allowed' ? allowedJson : secretJson,
    }));
    const redactCardMessage = vi.fn((raw: { message_id: string }) => {
      if (raw.message_id === 'om_card_secret') return { msg_type: 'text', body: { content: 'masked' } };
      if (raw.message_id === 'om_card_throw') throw new Error('index down');
      return raw; // allowed: unchanged interactive raw
    });
    const deps = {
      findSessionRecord: () => session,
      resolveAppId: () => session.larkAppId,
      isTransportEnabled: () => true,
      resolveMergedCardContent: resolveSpy as any,
      accessRegistry: registry,
      redactCardMessage,
    } as any;

    const res = makeMockRes();
    await handleSessionHistoryCardsGet(
      makeMockReq('/api/sessions/sess-cards-protect/history/cards?messageIds=om_card_secret,om_card_allowed,om_card_throw'),
      res.res, session.sessionId, deps,
    );
    expect(res.status).toBe(200);
    const map = res.json().cardsByMessageId as Record<string, unknown>;
    expect(map.om_card_secret).toBeUndefined();
    expect(map.om_card_throw).toBeUndefined();
    // Positive control: an allowed card still hydrates.
    expect((map.om_card_allowed as { card?: { schema?: string } })?.card?.schema).toBe('2.0');
    expect(JSON.stringify(map)).not.toContain('SECRET_CARD_5623');
    expect(getCardSnapshotEntry('om_card_secret')).toBeUndefined();
    expect(getCardSnapshotEntry('om_card_throw')).toBeUndefined();
    deleteCardSnapshot('om_card_allowed');
  });

  it('does not return or positively cache an upgrade-fallback card via the cards endpoint', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-cards-fb', chatId: 'oc_cards_fb', scope: 'chat', larkAppId: 'cli_cards_fb',
    };
    const registry = new SessionHistoryAccessRegistry();
    registry.recordMessages(session.sessionId, session.chatId, ['om_card_fb']);
    const fallbackJson = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: '请升级至最新版本客户端' }] } });
    const resolveSpy = vi.fn(async () => ({ text: '请升级至最新版本客户端', structuredContent: fallbackJson }));
    const res = makeMockRes();
    await handleSessionHistoryCardsGet(
      makeMockReq('/api/sessions/sess-cards-fb/history/cards?messageIds=om_card_fb'),
      res.res, session.sessionId,
      {
        findSessionRecord: () => session,
        resolveAppId: () => session.larkAppId,
        isTransportEnabled: () => true,
        resolveMergedCardContent: resolveSpy as any,
        accessRegistry: registry,
      } as any,
    );
    expect(res.status).toBe(200);
    expect(res.json().cardsByMessageId).toEqual({});
    expect(getCardSnapshotEntry('om_card_fb')).toBeUndefined();
  });

  it('does not pin a list-resolved upgrade fallback into the snapshot cache (R2-2)', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-fb-cache', chatId: 'oc_fb_cache', scope: 'chat', larkAppId: 'cli_fb_cache',
    };
    const raw = {
      message_id: 'om_fb_cache', msg_type: 'interactive', create_time: '1732950000000',
      chat_id: session.chatId, sender: { id: session.larkAppId, sender_type: 'app' },
      body: { content: JSON.stringify({ elements: [[{ tag: 'text', text: '请升级至最新版本客户端' }]] }) },
    };
    const fallbackJson = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: '请升级至最新版本客户端' }] } });
    const resolveSpy = vi.fn(async () => ({
      text: '请升级至最新版本客户端',
      structuredContent: fallbackJson,
    }));
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: () => session,
      resolveAppId: () => session.larkAppId,
      isTransportEnabled: () => true,
      readBotInfosRaw: () => [], getSelfIdentity: () => undefined, errorText: String,
      listSessionMessagesPage: vi.fn(async () => ({ messages: [raw], hasMore: false })) as any,
      resolveMergedCardContent: resolveSpy as any,
      getUserProfile: vi.fn(async () => null) as any,
      listChatBotMembers: vi.fn(async () => []) as any,
      accessRegistry: new SessionHistoryAccessRegistry(),
    };
    try {
      const first = makeMockRes();
      await handleSessionHistoryGet(makeMockReq('/api/sessions/sess-fb-cache/history?limit=25'), first.res, session.sessionId, deps);
      expect(first.status).toBe(200);
      expect(getCardSnapshotEntry('om_fb_cache')).toBeUndefined();

      const second = makeMockRes();
      await handleSessionHistoryGet(makeMockReq('/api/sessions/sess-fb-cache/history?limit=25'), second.res, session.sessionId, deps);
      expect(second.status).toBe(200);
      // A degraded fallback must not suppress re-resolution on the next read.
      expect(resolveSpy).toHaveBeenCalledTimes(2);
    } finally {
      deleteCardSnapshot('om_fb_cache');
    }
  });

  it('keeps a degraded resolver result deferred instead of treating non-null as resolved', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-degraded-deferred', chatId: 'oc_degraded_deferred', scope: 'chat', larkAppId: 'cli_degraded_deferred',
    };
    const id = 'om_degraded_deferred';
    const raw = {
      message_id: id, msg_type: 'interactive', create_time: '1000', chat_id: session.chatId,
      sender: { id: session.larkAppId!, sender_type: 'app' },
      body: { content: JSON.stringify({ elements: [[{ tag: 'text', text: 'useful simplified A' }]] }) },
    };
    const fallback = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: '请升级至最新版本客户端，以查看内容' }] } });
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: () => session, resolveAppId: () => session.larkAppId, isTransportEnabled: () => true,
      readBotInfosRaw: () => [], getSelfIdentity: () => undefined, errorText: String,
      listSessionMessagesPage: vi.fn(async () => ({ messages: [raw], hasMore: false })) as any,
      resolveMergedCardContent: vi.fn(async () => ({ text: 'useful A text', structuredContent: fallback })) as any,
      getUserProfile: vi.fn(async () => null) as any, listChatBotMembers: vi.fn(async () => []) as any,
      accessRegistry: new SessionHistoryAccessRegistry(), historyCache: { read: vi.fn(), storeRemote: vi.fn(async () => true) } as any,
    };
    try {
      const res = makeMockRes();
      await handleSessionHistoryGet(makeMockReq('/api/sessions/sess-degraded-deferred/history?limit=25'), res.res, session.sessionId, deps);
      const body = res.json();
      expect(body.messages[0].content).toBe('useful A text');
      expect(body.messages[0].card.source).toBe('live');
      expect(body.deferredCardIds).toEqual([id]);
      expect(body.deferredCardCount).toBe(1);
      expect(getCardSnapshotEntry(id)).toBeUndefined();
    } finally { deleteCardSnapshot(id); }
  });

  it('omits a CAS-losing card from the /cards response instead of returning the old resolution', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-cards-cas-response', chatId: 'oc_cards_cas_response', scope: 'chat', larkAppId: 'cli_cards_cas_response',
    };
    const id = 'om_cards_cas_response';
    const registry = new SessionHistoryAccessRegistry();
    registry.recordMessages(session.sessionId, session.chatId, [id]);
    let release!: () => void;
    let started!: () => void;
    const began = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const oldCard = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'old-resolution' }] } });
    const actionCard = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'new-action' }] } });
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: () => session, resolveAppId: () => session.larkAppId, isTransportEnabled: () => true,
      resolveMergedCardContent: vi.fn(async () => { started(); await gate; return { text: 'old', structuredContent: oldCard }; }) as any,
      accessRegistry: registry,
    };
    try {
      const res = makeMockRes();
      const pending = handleSessionHistoryCardsGet(
        makeMockReq('/api/sessions/sess-cards-cas-response/history/cards?messageIds=' + id), res.res, session.sessionId, deps,
      );
      await began;
      recordCardSnapshot(id, actionCard, { larkAppId: session.larkAppId!, chatId: session.chatId });
      release();
      await pending;
      expect(res.json().cardsByMessageId).toEqual({});
      expect(JSON.stringify(getCardSnapshotEntry(id)?.card)).toContain('new-action');
    } finally { release(); deleteCardSnapshot(id); }
  });

  it('keeps a CAS-losing list resolution deferred and uses the winning snapshot on the next read', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-list-cas-response', chatId: 'oc_list_cas_response', scope: 'chat', larkAppId: 'cli_list_cas_response',
    };
    const id = 'om_list_cas_response';
    const raw = {
      message_id: id, msg_type: 'interactive', create_time: '1000', chat_id: session.chatId,
      sender: { id: session.larkAppId!, sender_type: 'app' },
      body: { content: JSON.stringify({ elements: [[{ tag: 'text', text: 'raw-partial' }]] }) },
    };
    let release!: () => void;
    let started!: () => void;
    const began = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const oldCard = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'old-list-resolution' }] } });
    const actionCard = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'winning-action' }] } });
    const resolver = vi.fn(async () => { started(); await gate; return { text: 'old', structuredContent: oldCard }; });
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: () => session, resolveAppId: () => session.larkAppId, isTransportEnabled: () => true,
      readBotInfosRaw: () => [], getSelfIdentity: () => undefined, errorText: String,
      listSessionMessagesPage: vi.fn(async () => ({ messages: [raw], hasMore: false })) as any,
      resolveMergedCardContent: resolver as any,
      getUserProfile: vi.fn(async () => null) as any, listChatBotMembers: vi.fn(async () => []) as any,
      accessRegistry: new SessionHistoryAccessRegistry(), historyCache: { read: vi.fn(), storeRemote: vi.fn(async () => true) } as any,
    };
    try {
      const first = makeMockRes();
      const pending = handleSessionHistoryGet(makeMockReq('/api/sessions/sess-list-cas-response/history?limit=25'), first.res, session.sessionId, deps);
      await began;
      recordCardSnapshot(id, actionCard, { larkAppId: session.larkAppId!, chatId: session.chatId });
      release();
      await pending;
      expect(JSON.stringify(first.json().messages[0])).not.toContain('old-list-resolution');
      expect(first.json().deferredCardIds).toEqual([id]);

      const second = makeMockRes();
      await handleSessionHistoryGet(makeMockReq('/api/sessions/sess-list-cas-response/history?limit=25'), second.res, session.sessionId, deps);
      expect(JSON.stringify(second.json().messages[0].card)).toContain('winning-action');
      expect(resolver).toHaveBeenCalledTimes(1);
    } finally { release(); deleteCardSnapshot(id); }
  });

  it('keeps a real card that only quotes the upgrade notice (R3-3 structural distinction)', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-rich', chatId: 'oc_rich', scope: 'chat', larkAppId: 'cli_rich',
    };
    const registry = new SessionHistoryAccessRegistry();
    registry.recordMessages(session.sessionId, session.chatId, ['om_rich']);
    const richCard = JSON.stringify({
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: '发布单 #123' } },
      body: {
        elements: [
          { tag: 'markdown', content: '发布步骤：1. 构建 2. 灰度 3. 全量' },
          { tag: 'markdown', content: '若客户端过旧会显示「请升级至最新版本客户端」，但本卡含真实步骤。' },
          { tag: 'button', text: { tag: 'plain_text', content: '确认发布' } },
        ],
      },
    });
    const resolveSpy = vi.fn(async () => ({ text: '发布单', structuredContent: richCard }));
    const res = makeMockRes();
    await handleSessionHistoryCardsGet(
      makeMockReq('/api/sessions/sess-rich/history/cards?messageIds=om_rich'),
      res.res, session.sessionId,
      {
        findSessionRecord: () => session,
        resolveAppId: () => session.larkAppId,
        isTransportEnabled: () => true,
        resolveMergedCardContent: resolveSpy as any,
        accessRegistry: registry,
      } as any,
    );
    expect(res.status).toBe(200);
    expect(res.json().cardsByMessageId.om_rich?.card?.schema).toBe('2.0');
    expect(getCardSnapshotEntry('om_rich')).toBeDefined();
    deleteCardSnapshot('om_rich');
  });

  it('re-verifies registry-miss ids against the session binding before resolving (R3-4)', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-remiss', chatId: 'oc_main', scope: 'chat', larkAppId: 'cli_rm',
    };
    const registry = new SessionHistoryAccessRegistry(); // intentionally empty
    const getMessageDetail = vi.fn(async (_appId: string, mid: string) => ({
      items: [{ message_id: mid, chat_id: mid === 'om_ok' ? 'oc_main' : 'oc_other' }],
    }));
    const goodCard = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'real' }] } });
    const resolveSpy = vi.fn(async () => ({ text: 'real', structuredContent: goodCard }));
    const res = makeMockRes();
    await handleSessionHistoryCardsGet(
      makeMockReq('/api/sessions/sess-remiss/history/cards?messageIds=om_ok,om_bad'),
      res.res, session.sessionId,
      {
        findSessionRecord: () => session,
        resolveAppId: () => session.larkAppId,
        isTransportEnabled: () => true,
        resolveMergedCardContent: resolveSpy as any,
        getMessageDetail: getMessageDetail as any,
        accessRegistry: registry,
      } as any,
    );
    expect(res.status).toBe(200);
    const map = res.json().cardsByMessageId;
    expect(map.om_ok?.card).toBeDefined();
    expect(map.om_bad).toBeUndefined();
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    // The live verification registered the good id for later fast-path use.
    expect(registry.hasMessage(session.sessionId, session.chatId, 'om_ok')).toBe(true);
    expect(getMessageDetail).toHaveBeenCalledTimes(2);
    deleteCardSnapshot('om_ok');
  });

  it('returns a local-only miss without calling Feishu or caching an empty conversation', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-cache-only-miss', chatId: 'oc_cache_only_miss', rootMessageId: 'om_root_cache_only_miss',
      scope: 'thread', ownerOpenId: 'ou_owner', larkAppId: 'cli_cache_only_miss',
    };
    const listPage = vi.fn();
    const getUserProfile = vi.fn();
    const listChatBotMembers = vi.fn();
    const store = vi.fn();
    const res = makeMockRes();
    await handleSessionHistoryGet(
      makeMockReq('/api/sessions/sess-cache-only-miss/history?limit=25&cache=only&preload=1'),
      res.res, session.sessionId,
      {
        findSessionRecord: () => session,
        resolveAppId: () => session.larkAppId,
        isTransportEnabled: () => true,
        readBotInfosRaw: () => [], getSelfIdentity: () => undefined, errorText: String,
        listSessionMessagesPage: listPage as any,
        getUserProfile: getUserProfile as any,
        listChatBotMembers: listChatBotMembers as any,
        historyCache: { read: vi.fn(async () => undefined), store } as any,
      },
    );
    expect(res.status).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, cacheMiss: true, messages: [], hasMore: false });
    expect(listPage).not.toHaveBeenCalled();
    expect(getUserProfile).not.toHaveBeenCalled();
    expect(listChatBotMembers).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
  });

  it.each(['refresh=1&preload=1', 'preload=1'])('writes a live preload projection back to the daemon cache: %s', async query => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-preload-write', chatId: 'oc_preload_write', scope: 'chat', larkAppId: 'cli_preload_write',
    };
    const read = vi.fn(async () => ({
      ok: true, scope: 'chat', cacheHit: true, hasMore: false,
      messages: [{ messageId: 'om_cached', msgType: 'text', content: 'cached', parts: [{ type: 'text', text: 'cached' }] }],
    }));
    const storeRemote = vi.fn(async () => true);
    const listSessionMessagesPage = vi.fn(async () => ({
      messages: [{
        message_id: 'om_live_preload', msg_type: 'text', create_time: '1000', chat_id: session.chatId,
        sender: { id: 'ou_sender', sender_type: 'user', sender_name: 'Sender' },
        body: { content: JSON.stringify({ text: 'live preload' }) },
      }],
      hasMore: false,
    }));
    const res = makeMockRes();

    await handleSessionHistoryGet(
      makeMockReq(`/api/sessions/${session.sessionId}/history?limit=25&${query}`),
      res.res, session.sessionId,
      {
        findSessionRecord: () => session,
        resolveAppId: () => session.larkAppId,
        isTransportEnabled: () => true,
        readBotInfosRaw: () => [], getSelfIdentity: () => undefined, errorText: String,
        listSessionMessagesPage: listSessionMessagesPage as any,
        getUserProfile: vi.fn(async () => null) as any,
        listChatBotMembers: vi.fn(async () => []) as any,
        accessRegistry: new SessionHistoryAccessRegistry(),
        historyCache: { read, storeRemote } as any,
      },
    );

    expect(res.status).toBe(200);
    expect(res.json().messages[0].content).toBe('live preload');
    expect(res.json().cacheHit).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(listSessionMessagesPage).toHaveBeenCalledTimes(1);
    expect(storeRemote).toHaveBeenCalledTimes(1);
    expect(storeRemote.mock.calls[0]?.[2]).toMatchObject({
      messages: [expect.objectContaining({ messageId: 'om_live_preload', content: 'live preload' })],
    });
  });

  it('serves a bound cache-preferred preload without Feishu reads and keeps reaction authorization', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-cache-hit', chatId: 'oc_cache_hit', rootMessageId: 'om_root_cache_hit',
      scope: 'thread', ownerOpenId: 'ou_owner', larkAppId: 'cli_cache_hit',
    };
    const registry = new SessionHistoryAccessRegistry();
    const listPage = vi.fn();
    const reactionSpy = vi.fn(async () => completeReactionPage());
    const deps: SessionHistoryRouteDeps = {
      findSessionRecord: () => session,
      resolveAppId: () => session.larkAppId,
      isTransportEnabled: () => true,
      readBotInfosRaw: () => [], getSelfIdentity: () => undefined, errorText: String,
      listSessionMessagesPage: listPage as any,
      listMessageReactions: reactionSpy as any,
      accessRegistry: registry,
      historyCache: {
        read: vi.fn(async () => ({
          ok: true, scope: 'thread', ownerOpenId: 'ou_owner', cacheHit: true, hasMore: false,
          messages: [{ messageId: 'om_cached', msgType: 'text', content: 'cached body', parts: [{ type: 'text', text: 'cached body' }] }],
        })),
        store: vi.fn(),
      } as any,
    };
    const cached = makeMockRes();
    await handleSessionHistoryGet(
      makeMockReq('/api/sessions/sess-cache-hit/history?limit=25&cache=prefer&preload=1'),
      cached.res, session.sessionId, deps,
    );
    expect(cached.status).toBe(200);
    expect(cached.json().messages[0].content).toBe('cached body');
    expect(listPage).not.toHaveBeenCalled();

    const reactions = makeMockRes();
    await handleSessionHistoryReactionsGet(
      makeMockReq('/api/sessions/sess-cache-hit/history/reactions?messageIds=om_cached'),
      reactions.res, session.sessionId, deps,
    );
    expect(reactionSpy).toHaveBeenCalledWith(session.larkAppId, 'om_cached', expect.anything());
  });

  it('falls back to live Feishu when a cached nested part is malformed', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-malformed-cache', chatId: 'oc_malformed_cache', scope: 'chat', larkAppId: 'cli_malformed_cache',
    };
    const listPage = vi.fn(async () => ({
      messages: [{
        message_id: 'om_live_after_bad_cache', msg_type: 'text', create_time: '1000', chat_id: session.chatId,
        sender: { id: 'ou_sender', sender_type: 'user' }, body: { content: '{"text":"live fallback"}' },
      }],
      hasMore: false,
    }));
    const store = vi.fn();
    const res = makeMockRes();
    await handleSessionHistoryGet(
      makeMockReq('/api/sessions/sess-malformed-cache/history?limit=25&cache=prefer'),
      res.res, session.sessionId,
      {
        findSessionRecord: () => session,
        resolveAppId: () => session.larkAppId,
        isTransportEnabled: () => true,
        readBotInfosRaw: () => [], getSelfIdentity: () => undefined, errorText: String,
        listSessionMessagesPage: listPage as any,
        getUserProfile: vi.fn(async () => null) as any,
        listChatBotMembers: vi.fn(async () => []) as any,
        accessRegistry: new SessionHistoryAccessRegistry(),
        historyCache: {
          read: vi.fn(async () => ({
            ok: true, scope: 'chat', cacheHit: true, hasMore: false,
            messages: [{ messageId: 'om_bad_part', msgType: 'text', content: 'bad', parts: [null] }],
          })),
          storeRemote: store,
        } as any,
      },
    );
    expect(res.status).toBe(200);
    expect(res.json().messages[0].content).toBe('live fallback');
    expect(listPage).toHaveBeenCalledTimes(1);
    expect(store).toHaveBeenCalledTimes(1);
  });

  it('keeps the live response successful when cache projection fails', async () => {
    const session: SessionHistorySessionRecord = {
      sessionId: 'sess-cache-error', chatId: 'oc_cache_error', scope: 'chat', larkAppId: 'cli_cache_error',
    };
    const res = makeMockRes();
    await handleSessionHistoryGet(
      makeMockReq('/api/sessions/sess-cache-error/history?limit=25&cache=prefer'),
      res.res, session.sessionId,
      {
        findSessionRecord: () => session,
        resolveAppId: () => session.larkAppId,
        isTransportEnabled: () => true,
        readBotInfosRaw: () => [], getSelfIdentity: () => undefined, errorText: String,
        listSessionMessagesPage: vi.fn(async () => ({ messages: [], hasMore: false })) as any,
        getUserProfile: vi.fn(async () => null) as any,
        listChatBotMembers: vi.fn(async () => []) as any,
        accessRegistry: new SessionHistoryAccessRegistry(),
        historyCache: { read: vi.fn(async () => undefined), storeRemote: vi.fn(async () => { throw new Error('disk_full'); }) } as any,
      },
    );
    expect(res.status).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, messages: [] });
  });

  it('keeps history, reactions, cards, merge-forward, and media routes behind Dashboard auth (fail-closed)', () => {
    const routes = [
      '/api/sessions/s1/history',
      '/api/sessions/s1/history/reactions',
      '/api/sessions/s1/history/cards',
      '/api/sessions/s1/history/om_1/merge-forward',
      '/api/sessions/s1/media/om_1/img_v3_1',
    ];
    for (const pathname of routes) {
      expect(decideDashboardAuth({
        method: 'GET',
        pathname,
        hasTokenParam: false,
        presentedToken: undefined,
        activeToken: 'secret-token',
        publicReadOnly: true,
      })).toEqual({ kind: 'deny401' });

      expect(decideWorkbenchH5Auth({ method: 'GET', pathname })).toEqual({ kind: 'deny401' });

      expect(decideDashboardAuth({
        method: 'GET',
        pathname,
        hasTokenParam: false,
        presentedToken: 'secret-token',
        activeToken: 'secret-token',
        publicReadOnly: false,
      })).toEqual({ kind: 'allow' });
    }
  });
});

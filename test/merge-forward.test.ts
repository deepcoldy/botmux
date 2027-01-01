/**
 * Unit tests for merge_forward expansion (src/im/lark/merge-forward.ts).
 *
 * Run:  pnpm vitest run test/merge-forward.test.ts
 *
 * Mocks `getMessageDetail` to feed a synthetic Lark tree (the API returns ALL
 * descendants in a flat `items` array, each with `upper_message_id` pointing
 * at its parent). The expander walks that flat list into a nested tree, so
 * these tests verify both the indexing logic and the integration with
 * renderForwardedXml.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const getMessageDetailMock = vi.fn();

vi.mock('../src/im/lark/client.js', () => ({
  getMessageDetail: (...args: any[]) => getMessageDetailMock(...args),
}));

import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { expandMergeForward, fetchMergeForwardItems } from '../src/im/lark/merge-forward.js';
import { createImgNumberer } from '../src/im/lark/message-parser.js';
import type { LarkMessage } from '../src/types.js';

function fakeParsed(messageId = 'om_root'): LarkMessage {
  return {
    messageId,
    rootId: '',
    senderId: 'ou_outer',
    senderType: 'user',
    msgType: 'merge_forward',
    content: '[合并转发消息]',
    createTime: '0',
  };
}

describe('expandMergeForward: flat tree', () => {
  beforeEach(() => getMessageDetailMock.mockReset());

  it('renders two leaves with deduped participants', async () => {
    getMessageDetailMock.mockResolvedValueOnce({
      items: [
        { message_id: 'om_a', upper_message_id: 'om_root', msg_type: 'text',
          sender: { id: 'ou_alice', sender_type: 'user' },
          body: { content: JSON.stringify({ text: 'hi' }) } },
        { message_id: 'om_b', upper_message_id: 'om_root', msg_type: 'text',
          sender: { id: 'ou_alice', sender_type: 'user' },
          body: { content: JSON.stringify({ text: 'again' }) } },
      ],
    });

    const parsed = fakeParsed();
    const { extraResources } = await expandMergeForward('app_test', 'om_root', parsed);

    expect(parsed.msgType).toBe('merge_forward_expanded');
    expect(parsed.content).toContain('<forwarded_messages>');
    expect(parsed.content).toContain('<p id="A" open_id="ou_alice" type="user" />');
    expect(parsed.content).toContain('<msg from="A">hi</msg>');
    expect(parsed.content).toContain('<msg from="A">again</msg>');
    expect(extraResources).toEqual([]);
  });

  it('carries server-provided sender_name into participant name attrs', async () => {
    getMessageDetailMock.mockResolvedValueOnce({
      items: [
        { message_id: 'om_a', upper_message_id: 'om_root', msg_type: 'text',
          sender: { id: 'ou_alice', sender_type: 'user', sender_name: '爱丽丝' },
          body: { content: JSON.stringify({ text: 'hi' }) } },
        { message_id: 'om_b', upper_message_id: 'om_root', msg_type: 'text',
          sender: { id: 'ou_bot', sender_type: 'app', sender_name: 'CoCo' },
          body: { content: JSON.stringify({ text: 'beep' }) } },
      ],
    });

    const parsed = fakeParsed();
    await expandMergeForward('app_test', 'om_root', parsed);

    expect(parsed.content).toContain('<p id="A" open_id="ou_alice" type="user" name="爱丽丝" />');
    expect(parsed.content).toContain('<p id="B" open_id="ou_bot" type="app" name="CoCo" />');
  });

  it('preserves inline and standalone mentions (including nameless bot mentions filled from the same forward tree)', async () => {
    getMessageDetailMock.mockResolvedValueOnce({
      items: [
        { message_id: 'om_bot_msg', upper_message_id: 'om_root', msg_type: 'text',
          sender: { id: 'ou_scout', sender_type: 'app', sender_name: 'Scout' },
          body: { content: JSON.stringify({ text: '已就绪' }) } },
        { message_id: 'om_ask', upper_message_id: 'om_root', msg_type: 'text',
          sender: { id: 'ou_alice', sender_type: 'user', sender_name: 'Alice' },
          mentions: [{ key: '@_user_1', id: 'ou_scout', id_type: 'open_id', name: 'Release Scout' }],
          body: { content: JSON.stringify({ text: '发布前先问 @_user_1 确认' }) } },
        { message_id: 'om_ping', upper_message_id: 'om_root', msg_type: 'text',
          sender: { id: 'ou_alice', sender_type: 'user', sender_name: 'Alice' },
          mentions: [{ key: '@_user_1', id: 'ou_scout', id_type: 'open_id' }],
          body: { content: JSON.stringify({ text: '@_user_1' }) } },
      ],
    });

    const parsed = fakeParsed();
    await expandMergeForward('app_test', 'om_root', parsed);

    expect(parsed.content).toContain('<msg from="B">发布前先问 @Release Scout 确认</msg>');
    expect(parsed.content).toContain('<msg from="B">@Scout</msg>');
  });
});

describe('expandMergeForward: nested merge_forward', () => {
  beforeEach(() => getMessageDetailMock.mockReset());

  it('walks the upper_message_id chain into nested <msg type="merged_forward">', async () => {
    getMessageDetailMock.mockResolvedValueOnce({
      items: [
        // Outer level: alice text + a nested merge_forward wrapper
        { message_id: 'om_a', upper_message_id: 'om_root', msg_type: 'text',
          sender: { id: 'ou_alice', sender_type: 'user' },
          body: { content: JSON.stringify({ text: 'outer text' }) } },
        { message_id: 'om_inner', upper_message_id: 'om_root', msg_type: 'merge_forward',
          sender: { id: 'ou_bob', sender_type: 'user' },
          body: { content: '{}' } },
        // Inner level: child of the nested wrapper
        { message_id: 'om_c', upper_message_id: 'om_inner', msg_type: 'text',
          sender: { id: 'ou_carol', sender_type: 'user' },
          body: { content: JSON.stringify({ text: 'inner text' }) } },
      ],
    });

    const parsed = fakeParsed();
    await expandMergeForward('app_test', 'om_root', parsed);

    expect(parsed.content).toContain('<msg from="A">outer text</msg>');
    expect(parsed.content).toContain('<msg from="B" type="merged_forward">');
    expect(parsed.content).toContain('<msg from="C">inner text</msg>');
    // Participants alphabetized in first-seen order — alice (A), bob (B), carol (C)
    expect(parsed.content).toMatch(/<p id="A" open_id="ou_alice"/);
    expect(parsed.content).toMatch(/<p id="B" open_id="ou_bob"/);
    expect(parsed.content).toMatch(/<p id="C" open_id="ou_carol"/);
  });
});

describe('expandMergeForward: resources', () => {
  beforeEach(() => getMessageDetailMock.mockReset());

  it.each([false, true])('preserves attachment numbering and typed keys (preexisting=%s)', async preexisting => {
    const numberer = createImgNumberer();
    if (preexisting) numberer.assign('image:shared');
    getMessageDetailMock.mockResolvedValueOnce({
      items: [
        ...['om_first', 'om_second'].map(message_id => ({ message_id, upper_message_id: 'om_root',
          msg_type: 'image', body: { content: JSON.stringify({ image_key: 'shared' }) } })),
        { message_id: 'om_file', upper_message_id: 'om_root', msg_type: 'file',
          body: { content: JSON.stringify({ file_key: 'shared', file_name: 'report.pdf' }) } },
        { message_id: 'om_next', upper_message_id: 'om_root', msg_type: 'image',
          body: { content: JSON.stringify({ image_key: 'next' }) } },
      ],
    });

    const parsed = fakeParsed();
    const { extraResources } = await expandMergeForward('app_test', 'om_root', parsed, numberer);

    expect(extraResources).toEqual([
      ...(preexisting ? [] : [{ type: 'image', key: 'shared', name: 'shared.jpg',
        fallbackMessageIds: ['om_first', 'om_second'] }]),
      { type: 'file', key: 'shared', name: 'report.pdf', fallbackMessageIds: ['om_file'] },
      { type: 'image', key: 'next', name: 'next.jpg', fallbackMessageIds: ['om_next'] },
    ]);
    expect(parsed.content.match(/\[图片 1\]/g)).toHaveLength(2);
    expect(parsed.content.match(/\[图片 2\]/g)).toHaveLength(1);
    expect(parsed.content).toContain('[文件 1: report.pdf]');
  });

  it('collects image/file resources from sub-messages', async () => {
    getMessageDetailMock.mockResolvedValueOnce({
      items: [
        { message_id: 'om_img', upper_message_id: 'om_root', msg_type: 'image',
          sender: { id: 'ou_alice', sender_type: 'user' },
          body: { content: JSON.stringify({ image_key: 'img_xyz' }) } },
        { message_id: 'om_file', upper_message_id: 'om_root', msg_type: 'file',
          sender: { id: 'ou_alice', sender_type: 'user' },
          body: { content: JSON.stringify({ file_key: 'file_abc', file_name: 'report.pdf' }) } },
      ],
    });

    const parsed = fakeParsed();
    const { extraResources } = await expandMergeForward('app_test', 'om_root', parsed);

    expect(extraResources).toEqual([
      { type: 'image', key: 'img_xyz', name: 'img_xyz.jpg', fallbackMessageIds: ['om_img'] },
      { type: 'file', key: 'file_abc', name: 'report.pdf', fallbackMessageIds: ['om_file'] },
    ]);
    // Image and file counters are independent (matches formatAttachmentsHint's
    // per-type numbering — `<image n="1">` + `<file n="1">`).
    expect(parsed.content).toContain('[图片 1]');
    expect(parsed.content).toContain('[文件 1: report.pdf]');
  });
});

describe('expandMergeForward: interactive cards via parent userCardContent', () => {
  beforeEach(() => getMessageDetailMock.mockReset());

  // We try userCardContent:true on the parent first. When it works (some
  // merge_forward shapes), interactive children already carry real v2 bodies
  // and no per-sub refetch is needed. A second read of the SAME parent with
  // userCardContent:false supplies the card_link that only Format A carries.
  it('passes userCardContent:true on the parent call and surfaces real card bodies', async () => {
    getMessageDetailMock.mockResolvedValueOnce({
      items: [
        { message_id: 'om_card', upper_message_id: 'om_root', msg_type: 'interactive',
          sender: { id: 'ou_alice', sender_type: 'user' },
          body: { content: JSON.stringify({
            // Real v2 body — what userCardContent:true now returns.
            schema: '2.0',
            body: { elements: [{ tag: 'div', text: { content: '真实卡片内容' } }] },
          }) } },
      ],
    });
    getMessageDetailMock.mockResolvedValueOnce({ items: [] }); // Format A read: no card_link

    const parsed = fakeParsed();
    await expandMergeForward('app_test', 'om_root', parsed);

    expect(parsed.content).toContain('真实卡片内容');
    expect(parsed.content).not.toContain('请升级至最新版本客户端');

    expect(getMessageDetailMock).toHaveBeenCalledTimes(2);
    expect(getMessageDetailMock).toHaveBeenNthCalledWith(1, 'app_test', 'om_root', { userCardContent: true });
    expect(getMessageDetailMock).toHaveBeenNthCalledWith(2, 'app_test', 'om_root', { userCardContent: false });
  });

  // Historical compatibility: when the parent userCardContent:true fails (older
  // deployments returned 500 / Lark code 2200), we fall back to
  // userCardContent:false, which returns rich reply cards as a bare "请升级…"
  // placeholder. We then PER-SUB refetch each degraded card with
  // userCardContent:true on its own message_id to recover the real v2 body.
  it('recovers a degraded sub-card via per-sub refetch (same-tenant)', async () => {
    getMessageDetailMock.mockRejectedValueOnce(new Error('Request failed with status code 500')); // parent true → 500
    getMessageDetailMock.mockResolvedValueOnce({ // parent false → simplified fallback shell
      items: [
        { message_id: 'om_card', upper_message_id: 'om_root', msg_type: 'interactive',
          sender: { id: 'ou_alice', sender_type: 'user' },
          body: { content: JSON.stringify({
            title: null,
            elements: [[{ tag: 'text', text: '请升级至最新版本客户端，以查看内容' }]],
          }) } },
      ],
    });
    getMessageDetailMock.mockResolvedValueOnce({ // per-sub om_card true → real body
      items: [
        { message_id: 'om_card', msg_type: 'interactive',
          body: { content: JSON.stringify({
            schema: '2.0',
            body: { elements: [{ tag: 'div', text: { content: '真实卡片内容' } }] },
          }) } },
      ],
    });

    const parsed = fakeParsed();
    await expandMergeForward('app_test', 'om_root', parsed);

    expect(parsed.content).toContain('真实卡片内容');
    expect(parsed.content).not.toContain('请升级至最新版本客户端');

    expect(getMessageDetailMock).toHaveBeenCalledTimes(3);
    expect(getMessageDetailMock).toHaveBeenNthCalledWith(1, 'app_test', 'om_root', { userCardContent: true });
    expect(getMessageDetailMock).toHaveBeenNthCalledWith(2, 'app_test', 'om_root', { userCardContent: false });
    expect(getMessageDetailMock).toHaveBeenNthCalledWith(3, 'app_test', 'om_card', { userCardContent: true });
  });

  // Cross-tenant sub-cards 232010 on the single-message endpoint even when the
  // parent merge_forward is readable — the per-sub refetch is caught and we keep
  // the simplified shape rather than dropping the card.
  it('keeps the simplified shape when the per-sub refetch fails (cross-tenant 232010)', async () => {
    getMessageDetailMock.mockRejectedValueOnce(new Error('Request failed with status code 500')); // parent true → 500
    getMessageDetailMock.mockResolvedValueOnce({ // parent false → fallback shell
      items: [
        { message_id: 'om_card', upper_message_id: 'om_root', msg_type: 'interactive',
          sender: { id: 'ou_alice', sender_type: 'user' },
          body: { content: JSON.stringify({
            title: null,
            elements: [[{ tag: 'text', text: '请升级至最新版本客户端，以查看内容' }]],
          }) } },
      ],
    });
    getMessageDetailMock.mockRejectedValueOnce(new Error('lark 232010 different tenants')); // per-sub refetch → 232010

    const parsed = fakeParsed();
    await expandMergeForward('app_test', 'om_root', parsed);

    expect(parsed.msgType).toBe('merge_forward_expanded');
    expect(parsed.content).toContain('请升级至最新版本客户端');

    expect(getMessageDetailMock).toHaveBeenCalledTimes(3);
    expect(getMessageDetailMock).toHaveBeenNthCalledWith(3, 'app_test', 'om_card', { userCardContent: true });
  });
});

describe('expandMergeForward: card_link from the second parent representation', () => {
  beforeEach(() => getMessageDetailMock.mockReset());

  function formatAArticleCard(messageId: string, url: string) {
    return {
      message_id: messageId, upper_message_id: 'om_root', msg_type: 'interactive',
      sender: { id: 'ou_alice', sender_type: 'user' },
      body: { content: JSON.stringify({
        title: '示例文章标题',
        card_link: { url, android_url: '', ios_url: '', pc_url: '' },
        elements: [],
      }) },
    };
  }

  function formatBArticleCard(messageId: string, bodyText: string, imageKey?: string) {
    return {
      message_id: messageId, upper_message_id: 'om_root', msg_type: 'interactive',
      sender: { id: 'ou_alice', sender_type: 'user' },
      body: { content: JSON.stringify({
        config: {},
        elements: [{
          tag: 'div', text: { tag: 'lark_md', content: bodyText },
          ...(imageKey ? { extra: { tag: 'img', img_key: imageKey, alt: { tag: 'plain_text', content: bodyText } } } : {}),
        }],
        header: { title: { tag: 'plain_text', content: '示例文章标题' } },
      }) },
    };
  }

  it('merges a matching child card_link into the cloned Format B body (nested forward)', async () => {
    const url = 'https://example.invalid/article/1?app=synthetic&tt_from=synthetic';
    const nestedCard = formatBArticleCard('om_card', '文章导语', 'img_synthetic');
    nestedCard.upper_message_id = 'om_nested';
    getMessageDetailMock.mockResolvedValueOnce({ // parent true → nested B tree
      items: [
        { message_id: 'om_nested', upper_message_id: 'om_root', msg_type: 'merge_forward',
          sender: { id: 'ou_bob', sender_type: 'user' }, body: { content: '{}' } },
        nestedCard,
      ],
    });
    const formatA = formatAArticleCard('om_card', url);
    formatA.upper_message_id = 'om_nested';
    getMessageDetailMock.mockResolvedValueOnce({ items: [formatA] }); // parent false → card_link

    const parsed = fakeParsed();
    const { extraResources } = await expandMergeForward('app_test', 'om_root', parsed);

    expect(parsed.content).toContain(`[卡片链接: ${url}]`);
    expect(parsed.content).toContain('文章导语');
    expect(parsed.content).toContain('[图片 1: 文章导语]');
    expect(extraResources.map(r => r.key)).toContain('img_synthetic');
    expect(getMessageDetailMock).toHaveBeenCalledTimes(2);
    expect(getMessageDetailMock.mock.calls.map(c => c[2]?.userCardContent)).toEqual([true, false]);
  });

  it.each([
    ['an empty object', {}],
    ['all-empty endpoint fields', { url: '', pc_url: '', android_url: '', ios_url: '' }],
    ['a malformed non-object value', 'not-a-link'],
  ])('reads the Format A parent when Format B only has %s', async (_label, placeholder) => {
    const url = 'https://example.invalid/article/empty-b?app=synthetic';
    const b = formatBArticleCard('om_card', '文章导语', 'img_synthetic');
    const bCard = JSON.parse(b.body.content);
    bCard.card_link = placeholder;
    b.body.content = JSON.stringify(bCard);
    getMessageDetailMock.mockResolvedValueOnce({ items: [b] });
    getMessageDetailMock.mockResolvedValueOnce({ items: [formatAArticleCard('om_card', url)] });

    const parsed = fakeParsed();
    const { extraResources } = await expandMergeForward('app_test', 'om_root', parsed);

    expect(parsed.content).toContain(`[卡片链接: ${url}]`);
    expect(parsed.content).toContain('文章导语');
    expect(parsed.content).toContain('[图片 1: 文章导语]');
    expect(extraResources.map(r => r.key)).toContain('img_synthetic');
    expect(getMessageDetailMock).toHaveBeenCalledTimes(2);
    expect(getMessageDetailMock.mock.calls.map(c => c[2]?.userCardContent)).toEqual([true, false]);
  });

  it('keeps a valid Format B card_link instead of overwriting it with the A link', async () => {
    const bUrl = 'https://example.invalid/article/b-card';
    const b = formatBArticleCard('om_card', '文章导语');
    const bCard = JSON.parse(b.body.content);
    bCard.card_link = { url: bUrl, pc_url: '', android_url: '', ios_url: '' };
    b.body.content = JSON.stringify(bCard);
    getMessageDetailMock.mockResolvedValueOnce({ items: [b] });

    const parsed = fakeParsed();
    await expandMergeForward('app_test', 'om_root', parsed);

    expect(parsed.content).toContain(`[卡片链接: ${bUrl}]`);
    expect(parsed.content).not.toContain('example.invalid/article/a-card');
    // B already carries a usable card_link, so the A representation is not read.
    expect(getMessageDetailMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the Format B body when the Format A parent read fails', async () => {
    getMessageDetailMock.mockResolvedValueOnce({
      items: [formatBArticleCard('om_card', '文章导语')],
    });
    getMessageDetailMock.mockRejectedValueOnce(new Error('lark 230002 not in chat'));

    const parsed = fakeParsed();
    await expandMergeForward('app_test', 'om_root', parsed);

    expect(parsed.content).toContain('文章导语');
    expect(parsed.content).not.toContain('[卡片链接:');
  });

  it('does not add a parent read for a text-only forward', async () => {
    getMessageDetailMock.mockResolvedValueOnce({
      items: [
        { message_id: 'om_a', upper_message_id: 'om_root', msg_type: 'text',
          sender: { id: 'ou_alice', sender_type: 'user' },
          body: { content: JSON.stringify({ text: 'hi' }) } },
      ],
    });

    const parsed = fakeParsed();
    await expandMergeForward('app_test', 'om_root', parsed);

    expect(parsed.content).toContain('<msg from="A">hi</msg>');
    expect(getMessageDetailMock).toHaveBeenCalledTimes(1);
  });

  it('preserves an existing card_link when per-sub recovery replaces the body', async () => {
    const url = 'https://example.invalid/article/2?id=3';
    getMessageDetailMock.mockRejectedValueOnce(new Error('Request failed with status code 500')); // parent true
    getMessageDetailMock.mockResolvedValueOnce({ // parent false → A shell WITH card_link
      items: [{
        message_id: 'om_card', upper_message_id: 'om_root', msg_type: 'interactive',
        sender: { id: 'ou_alice', sender_type: 'user' },
        body: { content: JSON.stringify({
          title: '示例文章标题',
          card_link: { url, android_url: '', ios_url: '', pc_url: '' },
          elements: [[{ tag: 'text', text: '请升级至最新版本客户端，以查看内容' }]],
        }) },
      }],
    });
    getMessageDetailMock.mockResolvedValueOnce({ // per-sub recovery → real B body, no card_link
      items: [{ message_id: 'om_card', msg_type: 'interactive',
        body: { content: JSON.stringify({
          schema: '2.0', body: { elements: [{ tag: 'div', text: { content: '真实卡片内容' } }] },
        }) } }],
    });

    const parsed = fakeParsed();
    await expandMergeForward('app_test', 'om_root', parsed);

    expect(parsed.content).toContain('真实卡片内容');
    expect(parsed.content).toContain(`[卡片链接: ${url}]`);
    // No extra Format A read: the false fallback already was Format A.
    expect(getMessageDetailMock).toHaveBeenCalledTimes(3);
  });

  it('does not mutate an initialDetail supplied by the caller', async () => {
    const url = 'https://example.invalid/article/3?id=4';
    const initialDetail = { items: [
      { message_id: 'om_root', upper_message_id: '', msg_type: 'merge_forward', body: { content: '{}' } },
      formatBArticleCard('om_card', '文章导语'),
    ] };
    const before = JSON.parse(JSON.stringify(initialDetail));
    getMessageDetailMock.mockResolvedValueOnce({ items: [formatAArticleCard('om_card', url)] });

    const parsed = fakeParsed();
    await expandMergeForward('app_test', 'om_root', parsed, undefined, initialDetail);

    expect(parsed.content).toContain(`[卡片链接: ${url}]`);
    expect(parsed.content).toContain('文章导语');
    expect(initialDetail).toEqual(before);
    expect(getMessageDetailMock).toHaveBeenCalledTimes(1);
    expect(getMessageDetailMock).toHaveBeenCalledWith('app_test', 'om_root', { userCardContent: false });
  });

  it('adopts a Format A initialDetail via provenance without a duplicate parent read', async () => {
    // Mirrors the `botmux quoted` true→false fallback: the caller already holds
    // the Format A parent, whose degraded sub-card has no card_link. The
    // expander must trust the 'A' provenance (no second root false read) and
    // still recover the degraded leaf via its own message_id fetch.
    const initialDetail = { items: [
      { message_id: 'om_root', upper_message_id: '', msg_type: 'merge_forward', body: { content: '{}' } },
      { message_id: 'om_card', upper_message_id: 'om_root', msg_type: 'interactive',
        sender: { id: 'ou_alice', sender_type: 'user' },
        body: { content: JSON.stringify({
          title: '示例文章标题',
          elements: [[{ tag: 'text', text: '请升级至最新版本客户端，以查看内容' }]],
        }) } },
    ] };
    getMessageDetailMock.mockResolvedValueOnce({ // per-sub leaf recovery → real B body
      items: [{ message_id: 'om_card', msg_type: 'interactive',
        body: { content: JSON.stringify({
          schema: '2.0', body: { elements: [{ tag: 'div', text: { content: 'recovered card body' } }] },
        }) } }],
    });

    const parsed = fakeParsed('om_root');
    await expandMergeForward('app_test', 'om_root', parsed, undefined, initialDetail, 'A');

    expect(parsed.content).toContain('recovered card body');
    expect(parsed.content).not.toContain('请升级至最新版本客户端');
    // Only the leaf recovery call: no primary parent fetch and no card_link
    // complement read of the same Format A representation.
    expect(getMessageDetailMock).toHaveBeenCalledTimes(1);
    expect(getMessageDetailMock).toHaveBeenCalledWith('app_test', 'om_card', { userCardContent: true });
  });

  it('preserves href-map links, interactive_container open_url, overflow links, and Format A card_link together inside a merge_forward', async () => {
    const articleUrl = 'https://example.invalid/article/forwarded?id=7';
    const bCard = {
      message_id: 'om_card', upper_message_id: 'om_root', msg_type: 'interactive',
      sender: { id: 'ou_alice', sender_type: 'user' },
      body: { content: JSON.stringify({
        schema: '2.0',
        card_link: { url: 'javascript:alert(1)', pc_url: '' },
        header: { title: { tag: 'plain_text', content: '合并卡片' } },
        body: {
          elements: [
            {
              tag: 'markdown',
              content: '详见[发布单]($rel)',
              href: { rel: { url: 'https://example.invalid/release/7' } },
            },
            {
              tag: 'interactive_container',
              behaviors: [{ type: 'open_url', default_url: 'https://example.invalid/item/7' }],
              elements: [{ tag: 'markdown', content: '关联条目' }],
            },
            {
              tag: 'overflow',
              options: [{ text: { tag: 'plain_text', content: '更多资料' }, url: 'https://example.invalid/more/7', value: 'cb_secret' }],
            },
          ],
        },
      }) },
    };
    getMessageDetailMock.mockResolvedValueOnce({ items: [bCard] });
    getMessageDetailMock.mockResolvedValueOnce({ items: [formatAArticleCard('om_card', articleUrl)] });

    const parsed = fakeParsed();
    await expandMergeForward('app_test', 'om_root', parsed);

    expect(parsed.content).toContain(`[卡片链接: ${articleUrl}]`);
    expect(parsed.content).toContain('[发布单](https://example.invalid/release/7)');
    expect(parsed.content).toContain('关联条目\n    [链接: https://example.invalid/item/7]');
    expect(parsed.content).toContain('更多资料(https://example.invalid/more/7)');
    expect(parsed.content).not.toContain('javascript:');
    expect(parsed.content).not.toContain('cb_secret');
  });
});

describe('expandMergeForward: mention metadata', () => {
  beforeEach(() => getMessageDetailMock.mockReset());

  it('accepts refetched mentions when the outer item carries an empty array', async () => {
    const fallbackCard = JSON.stringify({
      elements: [{ tag: 'div', text: { content: '请升级至最新版本客户端，以查看内容' } }],
    });
    const realCard = JSON.stringify({
      elements: [{ tag: 'markdown', content: '请 @_user_1 确认' }],
    });
    const parent = {
      items: [{
        message_id: 'om_card', upper_message_id: 'om_root', msg_type: 'interactive',
        sender: { id: 'ou_alice', sender_type: 'user', sender_name: 'Alice' },
        mentions: [],
        body: { content: fallbackCard },
      }],
    };
    const cardDetail = {
      items: [{
        message_id: 'om_card', msg_type: 'interactive',
        mentions: [{ key: '@_user_1', id: 'ou_scout', id_type: 'open_id', name: 'Release Scout' }],
        body: { content: realCard },
      }],
    };
    getMessageDetailMock.mockImplementation(async (_app: string, messageId: string) =>
      messageId === 'om_card' ? cardDetail : parent);

    const items = await fetchMergeForwardItems('app_test', 'om_root');
    expect(items[0]?.mentions).toHaveLength(1);
    expect(items[0]?.mentions[0]?.name).toBe('Release Scout');
  });

  it('fills blank names on non-empty outer mentions by key/id instead of duplicating', async () => {
    const fallbackCard = JSON.stringify({
      elements: [{ tag: 'div', text: { content: '请升级至最新版本客户端，以查看内容' } }],
    });
    const realCard = JSON.stringify({
      elements: [{ tag: 'markdown', content: '请 @_user_1 确认' }],
    });
    const parent = {
      items: [{
        message_id: 'om_card', upper_message_id: 'om_root', msg_type: 'interactive',
        sender: { id: 'ou_alice', sender_type: 'user', sender_name: 'Alice' },
        mentions: [{ key: '@_user_1', id: 'ou_scout', id_type: 'open_id', name: '' }],
        body: { content: fallbackCard },
      }],
    };
    const cardDetail = {
      items: [{
        message_id: 'om_card', msg_type: 'interactive',
        mentions: [
          { key: '@_user_1', id: 'ou_scout', id_type: 'open_id', name: 'Release Scout' },
          { key: '@_user_2', id: 'ou_bob', id_type: 'open_id', name: 'Bob' },
        ],
        body: { content: realCard },
      }],
    };
    getMessageDetailMock.mockImplementation(async (_app: string, messageId: string) =>
      messageId === 'om_card' ? cardDetail : parent);

    const items = await fetchMergeForwardItems('app_test', 'om_root');
    const mentions = items[0]?.mentions ?? [];
    expect(mentions).toHaveLength(2);
    expect(mentions[0]).toMatchObject({ key: '@_user_1', name: 'Release Scout' });
    expect(mentions[1]).toMatchObject({ key: '@_user_2', name: 'Bob' });
  });

  it('never misattributes refetched names across conflicting typed IDs or overwrites valid outer names, and stays app-scoped', async () => {
    try {
      const botA = registerBot({ larkAppId: 'cli_mf_app_a', larkAppSecret: 'sec', cliId: 'claude-code' });
      botA.botOpenId = 'ou_mf_bot_a';
      botA.botName = 'BotA';
      const botB = registerBot({ larkAppId: 'cli_mf_app_b', larkAppSecret: 'sec', cliId: 'claude-code' });
      botB.botOpenId = 'ou_mf_bot_b';
      botB.botName = 'BotB';

      const fallbackCard = JSON.stringify({
        elements: [{ tag: 'div', text: { content: '请升级至最新版本客户端，以查看内容' } }],
      });
      const realCard = JSON.stringify({
        schema: '2.0',
        body: {
          elements: [{
            tag: 'markdown',
            content: '<at id=ou_unknown_a></at> <at id=ou_target_card></at> <at id=ou_outer_keep></at> <at id=ou_mf_bot_b></at> 请审核',
          }],
        },
      });
      const parent = {
        items: [{
          message_id: 'om_card_safe_merge', upper_message_id: 'om_root', msg_type: 'interactive',
          sender: { id: 'ou_alice', sender_type: 'user', sender_name: 'Alice' },
          mentions: [
            // Same key @_user_1 but DIFFERENT open_id from refetched Bob → must NOT steal Bob.
            { key: '@_user_1', id: 'ou_unknown_a', id_type: 'open_id', name: '' },
            // Exact typed open_id match with refetched Target (different key) → fills Target.
            { key: '@_user_2', id: 'ou_target_card', id_type: 'open_id', name: '' },
            // Existing valid outer name → never overwritten by refetched label.
            { key: '@_user_3', id: 'ou_outer_keep', id_type: 'open_id', name: 'OuterValid' },
            // Another app's open_id without name → must NOT borrow BotB.
            { key: '@_user_4', id: 'ou_mf_bot_b', id_type: 'open_id', name: '' },
          ],
          body: { content: fallbackCard },
        }],
      };
      const cardDetail = {
        items: [{
          message_id: 'om_card_safe_merge', msg_type: 'interactive',
          mentions: [
            { key: '@_user_1', id: 'ou_different_bob', id_type: 'open_id', name: 'Bob' },
            { key: '@_user_9', id: 'ou_target_card', id_type: 'open_id', name: 'Target' },
            { key: '@_user_3', id: 'ou_outer_keep', id_type: 'open_id', name: 'RefetchedOther' },
            { key: '@_user_4', id: 'ou_mf_bot_b', id_type: 'open_id', name: '' },
          ],
          body: { content: realCard },
        }],
      };
      getMessageDetailMock.mockImplementation(async (_app: string, messageId: string) =>
        messageId === 'om_card_safe_merge' ? cardDetail : parent);

      const parsed = fakeParsed();
      await expandMergeForward('cli_mf_app_a', 'om_root', parsed);

      expect(parsed.content).toContain('@Target @OuterValid 请审核');
      expect(parsed.content).not.toContain('@Bob');
      expect(parsed.content).not.toContain('RefetchedOther');
      expect(parsed.content).not.toContain('BotB');
    } finally {
      __testOnly_resetBotRegistry();
    }
  });

  it('refuses ambiguous refetched names for a keyless-ID outer mention and respects id_type boundaries', async () => {
    const fallbackCard = JSON.stringify({
      elements: [{ tag: 'div', text: { content: '请升级至最新版本客户端，以查看内容' } }],
    });
    const realCard = JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: '请 @_user_1 和 @_user_2 确认' }] },
    });
    const parent = {
      items: [{
        message_id: 'om_card_ambig', upper_message_id: 'om_root', msg_type: 'interactive',
        sender: { id: 'ou_alice', sender_type: 'user', sender_name: 'Alice' },
        mentions: [
          { key: '@_user_1' },
          { key: '@_user_2', id: '12345', id_type: 'user_id', name: '' },
        ],
        body: { content: fallbackCard },
      }],
    };
    const cardDetail = {
      items: [{
        message_id: 'om_card_ambig', msg_type: 'interactive',
        mentions: [
          { key: '@_user_1', id: 'ou_a', id_type: 'open_id', name: 'Alice' },
          { key: '@_user_1', id: 'ou_b', id_type: 'open_id', name: 'Bob' },
          // Same numeric string but different id_type (open_id vs user_id) → must NOT match.
          { key: '@_user_2', id: '12345', id_type: 'open_id', name: 'WrongType' },
        ],
        body: { content: realCard },
      }],
    };
    getMessageDetailMock.mockImplementation(async (_app: string, messageId: string) =>
      messageId === 'om_card_ambig' ? cardDetail : parent);

    const items = await fetchMergeForwardItems('app_test', 'om_root');
    expect(items[0]?.mentions?.[0]?.name).toBeUndefined();
    expect(items[0]?.mentions?.[1]?.name).toBe('');
  });

  it('preserves a second distinct mention key for the same typed user ID while keeping outer order, keyless dedup, and ambiguous unseen key fail-closed', async () => {
    const fallbackCard = JSON.stringify({
      elements: [{ tag: 'div', text: { content: '请升级至最新版本客户端，以查看内容' } }],
    });
    const realCard = JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: '请 @_user_1、@_user_2、@_user_3、@_user_4、@_user_5、@_user_6 和 @_user_7 确认' }] },
    });
    const parent = {
      items: [{
        message_id: 'om_card_same_id_multi_key',
        upper_message_id: 'om_root',
        msg_type: 'interactive',
        sender: { id: 'ou_alice', sender_type: 'user', sender_name: 'Alice' },
        mentions: [
          { key: '@_user_1', id: 'ou_same', id_type: 'open_id', name: '' },
          { key: '@_user_3', id: 'ou_bob', id_type: 'open_id', name: 'OuterBob' },
          // Same key with mismatched id_type must never adopt the refetched name.
          { key: '@_user_5', id: 'u_diff_type', id_type: 'user_id', name: '' },
          // Key-only outer entry must fail closed when refetched has conflicting IDs for that key.
          { key: '@_user_6', name: '' },
        ],
        body: { content: fallbackCard },
      }],
    };
    const cardDetail = {
      items: [{
        message_id: 'om_card_same_id_multi_key',
        msg_type: 'interactive',
        mentions: [
          { key: '@_user_1', id: 'ou_same', id_type: 'open_id', name: 'Scout' },
          { key: '@_user_2', id: 'ou_same', id_type: 'open_id', name: 'Scout' },
          // Keyless duplicate for the same typed ID must stay deduplicated.
          { id: 'ou_same', id_type: 'open_id', name: 'Scout' },
          { key: '@_user_3', id: 'ou_bob', id_type: 'open_id', name: 'RefetchedBob' },
          // Ambiguous unseen key @_user_4 with conflicting users must fail closed.
          { key: '@_user_4', id: 'ou_conflict_1', id_type: 'open_id', name: 'Carol' },
          { key: '@_user_4', id: 'ou_conflict_2', id_type: 'open_id', name: 'Dave' },
          // Same key @_user_5 with different id_type (open_id vs outer user_id).
          { key: '@_user_5', id: 'u_diff_type', id_type: 'open_id', name: 'WrongTypeScout' },
          // Key-only outer @_user_6 meets conflicting refetched IDs (one nameless).
          { key: '@_user_6', id: 'ou_k1', id_type: 'open_id', name: 'Erin' },
          { key: '@_user_6', id: 'ou_k2', id_type: 'open_id', name: '' },
          // Unseen key @_user_7 with disjoint typed IDs (open_id vs user_id) must fail closed.
          { key: '@_user_7', id: 'ou_disjoint', id_type: 'open_id', name: 'Frank' },
          { key: '@_user_7', id: 'u_disjoint', id_type: 'user_id', name: 'Frank' },
        ],
        body: { content: realCard },
      }],
    };
    getMessageDetailMock.mockImplementation(async (_app: string, messageId: string) =>
      messageId === 'om_card_same_id_multi_key' ? cardDetail : parent);

    const items = await fetchMergeForwardItems('app_test', 'om_root');
    const merged = items[0]?.mentions ?? [];
    // Outer order preserved at indices 0..3; second key @_user_2 appended; keyless dup & ambiguous keys skipped.
    expect(merged).toHaveLength(5);
    expect(merged[0]).toMatchObject({ key: '@_user_1', id: 'ou_same', name: 'Scout' });
    expect(merged[1]).toMatchObject({ key: '@_user_3', id: 'ou_bob', name: 'OuterBob' });
    expect(merged[2]).toMatchObject({ key: '@_user_5', id: 'u_diff_type', id_type: 'user_id', name: '' });
    expect(merged[3]).toMatchObject({ key: '@_user_6', name: '' });
    expect(merged[4]).toMatchObject({ key: '@_user_2', id: 'ou_same', name: 'Scout' });

    const parsed = fakeParsed();
    await expandMergeForward('app_test', 'om_root', parsed);
    expect(parsed.content).toContain('请 @Scout、@Scout、@OuterBob、、、 和 确认');
    expect(parsed.content).not.toContain('RefetchedBob');
    expect(parsed.content).not.toContain('Carol');
    expect(parsed.content).not.toContain('Dave');
    expect(parsed.content).not.toContain('WrongTypeScout');
    expect(parsed.content).not.toContain('Erin');
    expect(parsed.content).not.toContain('Frank');
  });

  it('filters ambiguous and duplicate refetched entries even when outer mentions are empty', async () => {
    const fallbackCard = JSON.stringify({
      elements: [{ tag: 'div', text: { content: '请升级至最新版本客户端，以查看内容' } }],
    });
    const realCard = JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: '请审核' }] },
    });
    const parent = {
      items: [{
        message_id: 'om_card_empty_base', upper_message_id: 'om_root', msg_type: 'interactive',
        sender: { id: 'ou_alice', sender_type: 'user', sender_name: 'Alice' },
        mentions: [],
        body: { content: fallbackCard },
      }],
    };
    const cardDetail = {
      items: [{
        message_id: 'om_card_empty_base', msg_type: 'interactive',
        mentions: [
          { key: '@_user_1', id: 'ou_a', id_type: 'open_id', name: 'Alice' },
          { key: '@_user_1', id: 'ou_b', id_type: 'open_id', name: 'Bob' },
          { id: 'ou_a', id_type: 'open_id', name: 'Alice' },
          { id: 'ou_a', id_type: 'open_id', name: 'Alice' },
        ],
        body: { content: realCard },
      }],
    };
    getMessageDetailMock.mockImplementation(async (_app: string, messageId: string) =>
      messageId === 'om_card_empty_base' ? cardDetail : parent);

    const items = await fetchMergeForwardItems('app_test', 'om_root');
    const mentions = items[0]?.mentions ?? [];
    // Conflicting same-key Alice/Bob group is dropped fail-closed; the two
    // keyless identical IDs dedupe to one entry.
    expect(mentions).toHaveLength(1);
    expect(mentions[0]).toMatchObject({ id: 'ou_a', name: 'Alice' });
    expect(mentions.some((m: any) => m.key === '@_user_1')).toBe(false);
  });

  it('preserves table column alignment, zero values, option labels, and escaped mentions in forwarded cards without leaking persons IDs', async () => {
    const tableCard = {
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: '值班表' } },
      body: {
        elements: [{
          tag: 'table',
          columns: [
            { name: 'svc', display_name: 'Service', data_type: 'text' },
            { name: 'owner', display_name: 'Owner', data_type: 'lark_md' },
            { name: 'people', display_name: 'People', data_type: 'persons' },
            { name: 'alerts', display_name: 'Alerts', data_type: 'number' },
            { name: 'state', display_name: 'State', data_type: 'options' },
          ],
          rows: [
            {
              state: [{ text: 'Active', color: 'green' }, { text: 'P0 | Crit', color: 'red' }],
              alerts: 0,
              people: ['ou_hidden_fwd_person'],
              owner: '<at id=ou_sender_maya></at>',
              svc: 'gateway',
              extra: 'hidden_fwd_extra',
            },
            {
              alerts: 2,
              state: 'Pending',
            },
          ],
        }],
      },
    };
    getMessageDetailMock.mockResolvedValueOnce({
      items: [{
        message_id: 'om_fwd_table',
        upper_message_id: 'om_root',
        msg_type: 'interactive',
        sender: { id: 'ou_alice', sender_type: 'user', sender_name: 'Alice' },
        mentions: [{ key: '@_user_1', id: 'ou_reader_maya', id_type: 'open_id', name: 'Maya | Ops' }],
        body: { content: JSON.stringify(tableCard) },
      }],
    });
    getMessageDetailMock.mockResolvedValueOnce({ items: [] });

    const parsed = fakeParsed();
    await expandMergeForward('app_test', 'om_root', parsed);

    expect(parsed.content).toContain('| Service | Owner | Alerts | State |');
    expect(parsed.content).toContain('| gateway | @Maya \\| Ops | 0 | Active, P0 \\| Crit |');
    expect(parsed.content).toContain('|  |  | 2 | Pending |');
    expect(parsed.content).not.toContain('ou_hidden_fwd_person');
    expect(parsed.content).not.toContain('hidden_fwd_extra');
  });
});

describe('expandMergeForward: failure paths', () => {
  beforeEach(() => getMessageDetailMock.mockReset());

  it('leaves parsed.content untouched when API throws on both userCardContent values', async () => {
    // Both the true-first attempt and the false-fallback throw → expandMergeForward
    // catches and bails without touching parsed.
    getMessageDetailMock.mockRejectedValueOnce(new Error('lark 230002 not in chat'));
    getMessageDetailMock.mockRejectedValueOnce(new Error('lark 230002 not in chat'));

    const parsed = fakeParsed();
    const { extraResources } = await expandMergeForward('app_test', 'om_root', parsed);

    expect(parsed.msgType).toBe('merge_forward'); // unchanged
    expect(parsed.content).toBe('[合并转发消息]');  // unchanged
    expect(extraResources).toEqual([]);
  });

  it('leaves parsed.content untouched when items array is empty', async () => {
    getMessageDetailMock.mockResolvedValueOnce({ items: [] });

    const parsed = fakeParsed();
    await expandMergeForward('app_test', 'om_root', parsed);

    expect(parsed.msgType).toBe('merge_forward');
    expect(parsed.content).toBe('[合并转发消息]');
  });
});

import { describe, expect, it } from 'vitest';
import {
  nativeRoutingText,
  parseNativeInboundMentions,
} from '../src/core/personal-substitute-native-mentions.js';

const OWNER = { openId: 'ou_owner', userId: 'owner-user', unionId: 'on_owner' };

describe('parseNativeInboundMentions', () => {
  it('parses the REST string-id form by id_type', () => {
    expect(parseNativeInboundMentions([
      { id: OWNER.openId, id_type: 'open_id', key: '@_user_1', name: 'Owner' },
      { id: OWNER.userId, id_type: 'user_id', key: '@_user_2', name: 'Owner U' },
      { id: OWNER.unionId, id_type: 'union_id', key: '@_user_3', name: 'Owner N' },
    ], undefined, 'text')).toEqual([
      { openId: OWNER.openId, key: '@_user_1', name: 'Owner' },
      { userId: OWNER.userId, key: '@_user_2', name: 'Owner U' },
      { unionId: OWNER.unionId, key: '@_user_3', name: 'Owner N' },
    ]);
  });

  it('parses the WebSocket nested-object form', () => {
    expect(parseNativeInboundMentions([
      { id: { open_id: OWNER.openId, user_id: OWNER.userId, union_id: OWNER.unionId }, key: '@_user_1', name: 'Owner' },
    ], undefined, 'text')).toEqual([
      { openId: OWNER.openId, userId: OWNER.userId, unionId: OWNER.unionId, key: '@_user_1', name: 'Owner' },
    ]);
  });

  it('never promotes app_id or unknown/missing id_type values to a human identity', () => {
    const mentions = parseNativeInboundMentions([
      { id: 'cli_bot', id_type: 'app_id', key: '@_user_1', name: 'Bot' },
      { id: 'ou_unknown', id_type: 'tenant_key', key: '@_user_2', name: 'Unknown' },
      { id: 'ou_owner', key: '@_user_3', name: 'NoType' },
      { id: 'ou_owner', id_type: 'open_id', key: '@_user_4', name: 'Owner' },
    ], undefined, 'text');
    expect(mentions[0]).toEqual({ key: '@_user_1', name: 'Bot' });
    expect(mentions[0]!.openId).toBeUndefined();
    expect(mentions[1]).toEqual({ key: '@_user_2', name: 'Unknown' });
    expect(mentions[1]!.openId).toBeUndefined();
    expect(mentions[2]).toEqual({ key: '@_user_3', name: 'NoType' });
    expect(mentions[2]!.openId).toBeUndefined();
    expect(mentions[3]!.openId).toBe(OWNER.openId);
  });

  it('withholds identity when nested and flat same-namespace ids contradict', () => {
    const mentions = parseNativeInboundMentions([
      {
        id: { open_id: 'ou_nested', user_id: 'u_nested' },
        open_id: 'ou_flat',
        key: '@_user_1',
        name: 'Contradiction',
      },
    ], undefined, 'text');
    expect(mentions).toEqual([{ key: '@_user_1', name: 'Contradiction' }]);
  });

  it('preserves a conflicting secondary namespace for target-aware admission', () => {
    const mentions = parseNativeInboundMentions([
      {
        id: { open_id: OWNER.openId },
        user_id: 'u_other',
        key: '@_user_1',
        name: 'Owner',
      },
    ], undefined, 'text');
    expect(mentions).toEqual([
      { openId: OWNER.openId, userId: 'u_other', key: '@_user_1', name: 'Owner' },
    ]);
  });

  it.each([
    ['snake then camel', { open_id: 'ou_snake', openId: 'ou_camel' }],
    ['camel then snake', { openId: 'ou_camel', open_id: 'ou_snake' }],
    ['user aliases', { user_id: 'u_snake', userId: 'u_camel' }],
    ['union aliases', { union_id: 'on_snake', unionId: 'on_camel' }],
  ])('rejects conflicting snake/camel aliases (%s)', (_label, fields) => {
    const mentions = parseNativeInboundMentions([
      { id: { open_id: OWNER.openId }, key: '@_user_1', name: 'Owner', ...fields },
    ], undefined, 'text');
    expect(mentions).toEqual([{ key: '@_user_1', name: 'Owner' }]);
  });

  it('rejects conflicting id_type and idType aliases in both orders', () => {
    for (const fields of [
      { id_type: 'open_id', idType: 'app_id' },
      { idType: 'app_id', id_type: 'open_id' },
    ]) {
      const mentions = parseNativeInboundMentions([
        { id: OWNER.openId, key: '@_user_1', name: 'Owner', ...fields },
      ], undefined, 'text');
      expect(mentions).toEqual([{ key: '@_user_1', name: 'Owner' }]);
    }
  });

  it('preserves every app_id alias as denied inline identity', () => {
    const content = JSON.stringify({
      content: [[{ tag: 'at', user_id: OWNER.openId, user_name: 'Owner' }]],
    });
    const rawVariants = [
      { app_id: 'cli_app', appId: OWNER.openId },
      { id: { app_id: 'cli_app', appId: OWNER.openId } },
    ];
    for (const raw of rawVariants) {
      const mentions = parseNativeInboundMentions([
        { key: '@_user_1', name: 'Owner', ...raw },
      ], content, 'post');
      expect(mentions).toEqual([{ key: '@_user_1', name: 'Owner' }]);
    }
  });

  it('extracts inline at nodes from posts when top-level mentions are empty', () => {
    const content = JSON.stringify({
      zh_cn: { content: [[
        { tag: 'at', user_id: OWNER.openId, user_name: 'Owner' },
        { tag: 'text', text: ' hello' },
      ]] },
    });
    expect(parseNativeInboundMentions([], content, 'post')).toEqual([
      { openId: OWNER.openId, name: 'Owner' },
    ]);
  });

  it('does not mine inline at nodes from non-post message content', () => {
    const content = JSON.stringify({
      text: '/bot hi',
      content: [[{ tag: 'at', user_id: OWNER.openId, user_name: 'Owner' }]],
    });
    expect(parseNativeInboundMentions([], content, 'text')).toEqual([]);
  });

  it('links a REST post at node placeholder key to the top-level mention identity', () => {
    const content = JSON.stringify({
      zh_cn: { content: [[
        { tag: 'at', user_id: '@_user_1' },
        { tag: 'text', text: ' hi' },
      ]] },
    });
    const mentions = parseNativeInboundMentions([
      { id: OWNER.openId, id_type: 'open_id', key: '@_user_1', name: 'Owner' },
    ], content, 'post');
    expect(mentions).toEqual([
      { openId: OWNER.openId, key: '@_user_1', name: 'Owner' },
    ]);
  });

  it('merges an inline display name into a keyed top-level identity', () => {
    const content = JSON.stringify({
      content: [[{ tag: 'at', user_id: '@_user_1', user_name: 'Owner' }]],
    });
    const mentions = parseNativeInboundMentions([
      { id: OWNER.openId, id_type: 'open_id', key: '@_user_1' },
    ], content, 'post');
    expect(mentions).toEqual([
      { openId: OWNER.openId, key: '@_user_1', name: 'Owner' },
    ]);
  });

  it('deduplicates inline at nodes already represented by top-level mentions', () => {
    const content = JSON.stringify({
      content: [[{ tag: 'at', user_id: OWNER.openId, user_name: 'Owner' }]],
    });
    const mentions = parseNativeInboundMentions([
      { id: OWNER.openId, id_type: 'open_id', key: '@_user_1', name: 'Owner' },
    ], content, 'post');
    expect(mentions).toHaveLength(1);
  });

  it('does not let an inline node re-promote a contradictory top-level identity', () => {
    const content = JSON.stringify({
      content: [[{ tag: 'at', user_id: 'ou_nested', user_name: 'Contradiction' }]],
    });
    const mentions = parseNativeInboundMentions([
      {
        id: { open_id: 'ou_nested' },
        open_id: 'ou_flat',
        key: '@_user_1',
        name: 'Contradiction',
      },
    ], content, 'post');
    expect(mentions).toEqual([{ key: '@_user_1', name: 'Contradiction' }]);
  });

  it('does not let an app_id entry regain human identity through an inline node', () => {
    const content = JSON.stringify({
      content: [[{ tag: 'at', user_id: OWNER.openId, user_name: 'Owner' }]],
    });
    const mentions = parseNativeInboundMentions([
      {
        id: { open_id: OWNER.openId },
        id_type: 'app_id',
        key: '@_user_1',
        name: 'Bot',
      },
    ], content, 'post');
    expect(mentions).toEqual([{ key: '@_user_1', name: 'Bot' }]);
  });

  it('denies a flat app_id string whose value is an open_id and blocks inline re-promotion', () => {
    const content = JSON.stringify({
      content: [[{ tag: 'at', user_id: OWNER.openId, user_name: 'Owner' }]],
    });
    const mentions = parseNativeInboundMentions([
      { id: OWNER.openId, id_type: 'app_id', key: '@_user_1', name: 'Bot' },
    ], content, 'post');
    expect(mentions).toEqual([{ key: '@_user_1', name: 'Bot' }]);
  });

  it.each([
    ['nested', { id: { open_id: OWNER.openId, app_id: 'cli_app' } }],
    ['flat', { id: { open_id: OWNER.openId }, app_id: 'cli_app' }],
  ])('denies human identity when %s app_id coexists with an open_id', (_label, raw) => {
    const mentions = parseNativeInboundMentions([
      { ...raw, key: '@_user_1', name: 'Owner' },
    ], undefined, 'text');
    expect(mentions).toEqual([{ key: '@_user_1', name: 'Owner' }]);
  });

  it('ignores inherited prototype id_type names instead of treating them as namespaces', () => {
    const raw = Object.assign(Object.create({ id_type: 'constructor' }), {
      id: OWNER.openId,
      key: '@_user_1',
      name: 'Owner',
    });
    expect(parseNativeInboundMentions([raw], undefined, 'text')).toEqual([
      { key: '@_user_1', name: 'Owner' },
    ]);
  });

  it('treats constructor and toString id_type values as unknown namespaces', () => {
    for (const idType of ['constructor', 'toString', '__proto__']) {
      const mentions = parseNativeInboundMentions([
        { id: OWNER.openId, id_type: idType, key: '@_user_1', name: 'Owner' },
      ], undefined, 'text');
      expect(mentions).toEqual([{ key: '@_user_1', name: 'Owner' }]);
    }
  });

  it('denies an ou_ value declared as user_id and blocks inline open_id re-promotion', () => {
    const content = JSON.stringify({
      content: [[{ tag: 'at', user_id: OWNER.openId, user_name: 'Owner' }]],
    });
    const mentions = parseNativeInboundMentions([
      { id: OWNER.openId, id_type: 'user_id', key: '@_user_1', name: 'Owner' },
    ], content, 'post');
    expect(mentions).toEqual([{ key: '@_user_1', name: 'Owner' }]);
  });

  it('denies explicit unknown or mismatched id_type on nested id objects', () => {
    const cases = [
      { id: { open_id: OWNER.openId }, id_type: 'tenant_key' },
      { id: { open_id: OWNER.openId }, id_type: 'user_id' },
    ];
    for (const raw of cases) {
      const mentions = parseNativeInboundMentions([
        { ...raw, key: '@_user_1', name: 'Owner' },
      ], undefined, 'text');
      expect(mentions).toEqual([{ key: '@_user_1', name: 'Owner' }]);
    }
  });

  it('merges duplicate placeholder keys so a later conflicting identity is not bypassed', () => {
    const mentions = parseNativeInboundMentions([
      { id: OWNER.openId, id_type: 'open_id', key: '@_user_1', name: 'Owner' },
      { id: OWNER.openId, id_type: 'open_id', user_id: 'u_other', key: '@_user_1', name: 'Owner' },
    ], undefined, 'text');
    expect(mentions).toHaveLength(1);
    expect(mentions[0]).toEqual({
      openId: OWNER.openId,
      userId: 'u_other',
      key: '@_user_1',
      name: 'Owner',
    });
  });

  it('removes an identity contradicted by an app_id entry under another key', () => {
    const mentions = parseNativeInboundMentions([
      { id: OWNER.openId, id_type: 'open_id', key: '@_user_1', name: 'Owner' },
      { id: OWNER.openId, id_type: 'app_id', key: '@_user_2', name: 'App' },
    ], undefined, 'text');
    expect(mentions).toHaveLength(2);
    expect(mentions[0]!.openId).toBeUndefined();
    expect(mentions[0]).toMatchObject({ key: '@_user_1', name: 'Owner' });
    expect(mentions[1]!.openId).toBeUndefined();
  });

  it('omits an app-only denied entry with no key or name instead of projecting an empty object', () => {
    expect(parseNativeInboundMentions([
      { id: 'cli_app', id_type: 'app_id' },
    ], undefined, 'text')).toEqual([]);
  });

  it.each([
    ['app_id', { id: OWNER.openId, id_type: 'app_id' }],
    ['unknown type', { id: OWNER.openId, id_type: 'tenant_key' }],
    ['name-only app', { id: OWNER.openId, id_type: 'app_id', name: 'Bot' }],
  ])('blocks inline recovery from a keyless denied %s entry', (_label, raw) => {
    const content = JSON.stringify({
      content: [[{ tag: 'at', user_id: OWNER.openId, user_name: 'Owner' }]],
    });
    const mentions = parseNativeInboundMentions([raw], content, 'post');
    expect(mentions.every(mention => !mention.openId)).toBe(true);
  });

  it('treats JSON null content as no mentions instead of throwing', () => {
    expect(parseNativeInboundMentions([], 'null', 'post')).toEqual([]);
  });
});

describe('nativeRoutingText', () => {
  it('renders post at nodes as @name while keeping text-node order', () => {
    const content = JSON.stringify({
      zh_cn: { content: [[
        { tag: 'at', user_id: OWNER.openId, user_name: 'Owner' },
        { tag: 'text', text: ' /bot hi' },
      ]] },
    });
    const mentions = parseNativeInboundMentions([], content, 'post');
    const text = nativeRoutingText('post', content, { content, mentions: [] }, mentions);
    expect(text).toBe('@Owner /bot hi');
  });

  it('renders a post at node without user_name via the mention openId index', () => {
    const content = JSON.stringify({
      zh_cn: { content: [[
        { tag: 'at', user_id: OWNER.openId },
        { tag: 'text', text: ' /bot hi' },
      ]] },
    });
    const mentions = parseNativeInboundMentions([
      { id: OWNER.openId, id_type: 'open_id', key: '@_user_1', name: 'Owner' },
    ], content, 'post');
    const text = nativeRoutingText('post', content, { content }, mentions);
    expect(text).toBe('@Owner /bot hi');
  });

  it('keeps placeholder-key rendering for text messages', () => {
    const content = JSON.stringify({ text: '@_user_1 /bot hi' });
    const rawMentions = [{
      id: OWNER.openId, id_type: 'open_id', key: '@_user_1', name: 'Owner',
    }];
    const mentions = parseNativeInboundMentions(rawMentions, content, 'text');
    const text = nativeRoutingText('text', content, {
      content, mentions: rawMentions, message_type: 'text',
    }, mentions);
    expect(text).toBe('@Owner /bot hi');
  });

  it('returns empty post routing text for JSON null content', () => {
    const text = nativeRoutingText('post', 'null', { content: 'null', mentions: [] }, []);
    expect(text).toBe('');
  });

  it('extracts post body.title, tag="a" link text, tag="md", and tag="code_block" without breaking leading @mention routing (A3.5)', () => {
    const content = JSON.stringify({
      zh_cn: {
        title: '故障排查单',
        content: [
          [
            { tag: 'at', user_id: OWNER.openId, user_name: 'Owner' },
            { tag: 'text', text: ' ask 请看 ' },
            { tag: 'a', text: '监控链接', href: 'https://example.invalid/dash' },
          ],
          [
            { tag: 'md', text: '**根因分析** 与详情' },
            { tag: 'code_block', language: 'JSON', text: ' {"err":"ECONNRESET"}' },
          ],
        ],
      },
    });
    const mentions = parseNativeInboundMentions([], content, 'post');
    const text = nativeRoutingText('post', content, { content, mentions: [] }, mentions);
    // Body opens with @Owner so leading @mention stays at offset 0 while title & code_block are preserved.
    expect(text).toBe('@Owner ask 请看 监控链接\n**根因分析** 与详情 {"err":"ECONNRESET"}\n故障排查单');

    // Non-mention body keeps title first (e.g. prefix placed in title).
    const prefixInTitle = JSON.stringify({
      zh_cn: {
        title: 'ask 排查告警',
        content: [[{ tag: 'a', text: '详情页', href: 'https://example.invalid/d' }]],
      },
    });
    expect(nativeRoutingText('post', prefixInTitle, { content: prefixInTitle, mentions: [] }, []))
      .toBe('ask 排查告警\n详情页');

    // Title-only post with empty content array must still preserve title.
    const titleOnly = JSON.stringify({ zh_cn: { title: 'ask 仅标题提问', content: [] } });
    expect(nativeRoutingText('post', titleOnly, { content: titleOnly, mentions: [] }, [])).toBe('ask 仅标题提问');
  });

  it('drops whitespace-only leading paragraphs in titled posts so @Owner stays at offset 0 (P2-4)', () => {
    const content = JSON.stringify({
      zh_cn: {
        title: '线上工单',
        content: [
          [{ tag: 'text', text: '   \t  ' }],
          [
            { tag: 'at', user_id: OWNER.openId, user_name: 'Owner' },
            { tag: 'text', text: ' ask 看下日志' },
          ],
          [{ tag: 'text', text: '   ' }],
        ],
      },
    });
    const mentions = parseNativeInboundMentions([], content, 'post');
    const text = nativeRoutingText('post', content, { content, mentions: [] }, mentions);
    expect(text).toBe('@Owner ask 看下日志\n线上工单');
  });
});

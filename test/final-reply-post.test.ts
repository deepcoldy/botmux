import { describe, it, expect } from 'vitest';
import {
  buildFinalReplyPostPayload,
  finalReplyPostRequestBytes,
  FINAL_REPLY_POST_MAX_REQUEST_BYTES,
} from '../src/im/lark/final-reply-post.js';
import { normalizeFinalReplyFormat, finalReplyPostEnabled, parseBotConfigsFromText } from '../src/bot-registry.js';

function rows(content: string): any[][] {
  return JSON.parse(content).zh_cn.content;
}

describe('final reply post payload', () => {
  it('keeps Markdown rich text and repairs bold punctuation next to Chinese punctuation', () => {
    const markdown = [
      '**空数据边界：**当前没有数据，详见 [文档](https://example.com/docs) 和 `inline()`。',
      '',
      '| 列 | 值 |',
      '| --- | --- |',
      '| A | **重点：**B |',
    ].join('\n');

    const built = buildFinalReplyPostPayload({ markdown, chatType: 'p2p' });
    expect(built).toBeDefined();
    expect(built!.mentionsIncluded).toEqual([]);
    const parsed = rows(built!.content);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toHaveLength(1);
    expect(parsed[0][0].tag).toBe('md');
    expect(parsed[0][0].text).toContain('**空数据边界**：当前没有数据');
    expect(parsed[0][0].text).toContain('[文档](https://example.com/docs)');
    expect(parsed[0][0].text).toContain('`inline()`');
    expect(parsed[0][0].text).toContain('| A | **重点**：B |');
  });

  it('emits only host-trusted mentions in groups and neutralizes model-authored at tags', () => {
    const built = buildFinalReplyPostPayload({
      markdown: '请 <at user_id="all">所有人</at> 查看',
      chatType: 'group',
      trustedMentionOpenIds: ['ou_requester_123456', 'ou_requester_123456', 'all'],
    });
    expect(built).toBeDefined();
    expect(built!.mentionsIncluded).toEqual(['ou_requester_123456']);
    const parsed = rows(built!.content);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual([{ tag: 'at', user_id: 'ou_requester_123456' }]);
    expect(parsed[1][0].tag).toBe('md');
    expect(parsed[1][0].text).not.toMatch(/<at(?:\s|>)/i);
    expect(parsed[1][0].text).toContain('所有人');
  });

  it('omits all mentions in p2p chats even when trusted ids are supplied', () => {
    const built = buildFinalReplyPostPayload({
      markdown: 'hello',
      chatType: 'p2p',
      trustedMentionOpenIds: ['ou_requester_123456'],
    });
    expect(built!.mentionsIncluded).toEqual([]);
    expect(rows(built!.content)).toHaveLength(1);
  });

  it('prepends restored notice and measures create/reply request envelopes', () => {
    const built = buildFinalReplyPostPayload({
      markdown: '正文',
      chatType: 'p2p',
      restoredNotice: '[已恢复]',
    })!;
    expect(rows(built.content)[0][0].text).toBe('[已恢复]\n\n正文');
    expect(finalReplyPostRequestBytes(built.content, 'oc_chat', 'bp_123')).toBeGreaterThan(0);
    expect(finalReplyPostRequestBytes(built.content, 'oc_chat', 'bp_123')).toBeLessThan(FINAL_REPLY_POST_MAX_REQUEST_BYTES);
  });

  it('adds blank lines around adjacent tables and leaves code fences alone', () => {
    const built = buildFinalReplyPostPayload({
      markdown: [
        '前文',
        '| A | B |',
        '| --- | --- |',
        '| 1 | 2 |',
        '后文',
        '',
        '```text',
        '| not | a table |',
        '```',
      ].join('\n'),
      chatType: 'p2p',
    })!;
    const text = rows(built.content)[0]![0]!.text as string;
    expect(text).toContain('前文\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n后文');
    expect(text).toContain('```text\n| not | a table |\n```');
  });

  it('returns undefined for empty markdown', () => {
    expect(buildFinalReplyPostPayload({ markdown: '   ' })).toBeUndefined();
  });
});

describe('finalReplyFormat bot configuration', () => {
  it('defaults to card and accepts only the explicit post value', () => {
    expect(normalizeFinalReplyFormat(undefined)).toBeUndefined();
    expect(normalizeFinalReplyFormat('card')).toBe('card');
    expect(normalizeFinalReplyFormat('post')).toBe('post');
    expect(normalizeFinalReplyFormat('rich-text')).toBeUndefined();
    expect(finalReplyPostEnabled({})).toBe(false);
    expect(finalReplyPostEnabled({ finalReplyFormat: 'card' })).toBe(false);
    expect(finalReplyPostEnabled({ finalReplyFormat: 'post' })).toBe(true);
    expect(finalReplyPostEnabled({ finalReplyAsPost: true })).toBe(false);
  });

  it('parses the canonical bots.json field into the live config', () => {
    const [config] = parseBotConfigsFromText(JSON.stringify([{
      larkAppId: 'cli_final_reply', larkAppSecret: 'synthetic-secret', cliId: 'claude-code',
      finalReplyFormat: 'post',
    }]));
    expect(config.finalReplyFormat).toBe('post');
    expect(finalReplyPostEnabled(config)).toBe(true);
  });
});

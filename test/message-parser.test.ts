/**
 * Unit tests for message-parser: extractTextContent & extractResources.
 *
 * Covers interactive card parsing (Format A: Lark API simplified format,
 * Format B: original card JSON) and image resource extraction from cards.
 *
 * Run:  pnpm vitest run test/message-parser.test.ts
 */
import { describe, it, expect } from 'vitest';
import { parseApiMessage, extractCardContent, extractResources, parseEventMessage, stripLeadingMentions, stripBotMentions, stripCommandLaneMentions, createImgNumberer, cardContentHasUpgradeFallback, isPureCardUpgradeFallback, mergeCardText, mentionOpenId, messageMentionsBot, isFooterOnlyBotCardMention, steerDirectiveMentionNames, extractPostAtParticipants, extractAudioMeta, AUDIO_PLACEHOLDER, CARD_EMBEDDED_PLACEHOLDER, isPlaceholderOnlyText, extractAuthoredMessageText, rawPlaceholderText, resolveMentions, resolveEventCard, unwrapParagraphWrappedText, unwrapParagraphWrappedTextContent, normalizeInboundTextEvent, extractShareChatId, formatShareChatPlaceholder } from '../src/im/lark/message-parser.js';
import { parseBotSteerDirective } from '../src/core/bot-steer-directive.js';
import { replyFooterPresentation } from '../src/services/reply-card-render.js';
import { buildMarkdownCard, buildReplyCardFooter, buildCanonicalFinalReplyCard, REPLY_CARD_FOOTER_MARKER } from '../src/im/lark/md-card.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import { stampBotmuxCallbackMarkers, hasBotmuxCallbackMarker, BOTMUX_CALLBACK_MARKER_KEY } from '../src/im/lark/callback-button-marker.js';
import { markGroupContextCardPurpose } from '../src/im/lark/group-context-card.js';
import { QODER_REASONING_EFFORTS } from '../src/services/qoder-model-catalog.js';

// ─── Helpers ──────────────────────────────────────────────────────────────

function makeMsg(msgType: string, content: object | string) {
  return {
    message_id: 'om_test',
    msg_type: msgType,
    create_time: '1000',
    sender: { id: 'ou_sender', sender_type: 'user' },
    body: { content: typeof content === 'string' ? content : JSON.stringify(content) },
  };
}

describe('parseEventMessage sender identity', () => {
  it('preserves the Feishu-stamped bot appId alongside unionId', () => {
    const { parsed } = parseEventMessage({
      sender: { sender_type: 'app', sender_id: { open_id: 'ou_ext', app_id: 'cli_ext', union_id: 'on_ext' } },
      message: { message_id: 'om_ext', chat_id: 'oc_team', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: 'hello' }), create_time: '1000' },
    });
    expect(parsed).toMatchObject({ senderId: 'ou_ext', senderAppId: 'cli_ext', senderUnionId: 'on_ext', senderType: 'app' });
  });
});

describe('structured mention keys in Feishu message text', () => {
  const member = (key: string, name: string) => ({ key, name, id: { open_id: 'ou_' + key.slice(1) } });

  function projections(text: string, mentions: ReturnType<typeof member>[]) {
    const content = JSON.stringify({ text });
    const { parsed } = parseEventMessage({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_sender' } },
      message: { message_id: 'om_mentions', chat_id: 'oc_team', chat_type: 'group', message_type: 'text', content, create_time: '1000', mentions },
    });
    const history = parseApiMessage({ ...makeMsg('text', content), mentions }, undefined, { resolveMentions: true });
    expect(parsed.mentions?.map(row => row.openId)).toEqual(mentions.map(row => row.id.open_id));
    return [parsed.content, history.content];
  }

  it('renders the full numbered key in live messages and REST history, in either metadata order', () => {
    const mentions = [member('@_user_1', '小何'), member('@_user_10', '王明'), member('@_user_1000', '李·安')];
    const input = '请「@_user_10」对接@_user_1、@_user_1000。再问@_user_10！';
    const expected = '请「@王明」对接@小何、@李·安。再问@王明！';
    for (const rows of [mentions, [...mentions].reverse()]) {
      expect(projections(input, rows)).toEqual([expected, expected]);
    }
  });

  it('never assigns a missing longer key to a known shorter one, including mixed inline at tags', () => {
    const members = [member('@_user_1', '林一'), member('@_user_2', '周二')];
    const expected = '确认：，交给 @林一';
    expect(projections('确认：@_user_10，交给 <at id=ou_other_view></at>', members)).toEqual([expected, expected]);
  });

  it('reserves complete numbered tokens even alongside a custom prefix and Unicode punctuation', () => {
    const members = [member('@_user_', '扩展'), member('@_user_10', '阿明'), member('@_user_10', '重复')];
    const expected = '扩展 @扩展，@阿明！';
    expect(projections('扩展 @_user_，@_user_10！@_user_1000', members)).toEqual([expected, expected]);
  });

  it('keeps a name containing literal at markup or a placeholder intact while rendering source tags', () => {
    const members = [member('@_user_1', '小林<at id=all/>'), member('@_user_2', '陆</at>@_user_1')];
    const expected = '@小林<at id=all/>，@陆</at>@_user_1，@所有人';
    expect(projections('@_user_1，<at id=ou__user_2></at>，<at id=all/>', members)).toEqual([expected, expected]);
  });

  it('prefers an exact inline tag identity even when its label contains an unknown key', () => {
    const members = [member('@_user_1', '王明')];
    const expected = 'row    value @王明';
    expect(projections('row    value <at id="ou__user_1">@_user_999</at>', members)).toEqual([expected, expected]);
  });

  it('removes an unknown key without flattening unrelated code indentation or a display name', () => {
    const members = [member('@_user_1', 'Jan  Peter')];
    const expected = '给 @Jan  Peter 看\n    sample()';
    expect(projections('给 @_user_1 @_user_10 看\n    sample()', members)).toEqual([expected, expected]);
  });

  it('renders names as literal text without reinterpreting named members as new keys', () => {
    const members = [member('@_user_1', "D$&/$'"), member('@_user_2', '@_user_1'), member('@ext.+', '何$&')];
    const input = '问 @_user_2，与@_user_1、@ext.+ 确认';
    const expected = "问 @@_user_1，与@D$&/$'、@何$& 确认";
    expect(projections(input, members)).toEqual([expected, expected]);
  });
});

// ─── API message metadata ─────────────────────────────────────────────────

describe('parseApiMessage metadata', () => {
  it('preserves root_id when present', () => {
    const result = parseApiMessage({
      ...makeMsg('text', { text: 'reply' }),
      root_id: 'om_root',
      thread_id: 'omt_thread',
    });
    expect(result.rootId).toBe('om_root');
  });

  it('falls back to thread_id for rootId when root_id is absent', () => {
    const result = parseApiMessage({
      ...makeMsg('text', { text: 'topic root' }),
      thread_id: 'omt_thread',
    });
    expect(result.rootId).toBe('omt_thread');
  });

  it('surfaces server-provided sender_name (with_sender_name=true reads)', () => {
    const msg = makeMsg('text', { text: 'hi' });
    msg.sender = { id: 'ou_bot', sender_type: 'app', sender_name: 'Premium(Claude)' } as any;
    const result = parseApiMessage(msg);
    expect(result.senderName).toBe('Premium(Claude)');
    expect(result.senderType).toBe('app');
  });

  it('omits senderName when the server supplies none or blank', () => {
    expect(parseApiMessage(makeMsg('text', { text: 'hi' })).senderName).toBeUndefined();
    const blank = makeMsg('text', { text: 'hi' });
    blank.sender = { id: 'ou_x', sender_type: 'user', sender_name: '  ' } as any;
    expect(parseApiMessage(blank).senderName).toBeUndefined();
  });
});

// ─── Interactive card: Format A (Lark API simplified) ─────────────────────

describe('Interactive card parsing: Format A (API simplified)', () => {
  it('preserves the visible XPI choice token through card re-serialisation', () => {
    const card = {
      elements: [[
        { tag: 'text', text: '请处理这项任务' },
        { tag: 'text', text: '\n[botmux-as:v1:suggestion]' },
      ]],
    };
    expect(parseApiMessage(makeMsg('interactive', card)).content)
      .toContain('[botmux-as:v1:suggestion]');
  });

  it('should extract title and text elements', () => {
    const card = {
      title: '🎁 Bits UT Defect Challenge | Leaderboard Update!',
      elements: [[
        { tag: 'img', image_key: 'img_v3_xxx' },
        { tag: 'text', text: 'Upgrade to the latest app version to view the content' },
        { tag: 'text', text: '' },
      ]],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toBe(
      '[卡片: 🎁 Bits UT Defect Challenge | Leaderboard Update!]\n[图片]Upgrade to the latest app version to view the content',
    );
  });

  it('should handle multiple paragraphs', () => {
    const card = {
      title: 'Test Card',
      elements: [
        [{ tag: 'text', text: 'First paragraph' }],
        [{ tag: 'text', text: 'Second paragraph' }],
      ],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toBe('[卡片: Test Card]\nFirst paragraph\nSecond paragraph');
  });

  it('should handle links and @mentions', () => {
    const card = {
      title: 'Links',
      elements: [[
        { tag: 'text', text: 'See ' },
        { tag: 'a', text: 'docs', href: 'https://example.com' },
        { tag: 'text', text: ' or ask ' },
        { tag: 'at', user_name: 'Alice' },
      ]],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    // href is kept so links aren't lost — Format A separates text from href.
    expect(result.content).toBe('[卡片: Links]\nSee docs(https://example.com) or ask @Alice');
  });

  it('should extract button labels', () => {
    const card = {
      title: '🖥️ Session — 等待输入',
      elements: [[
        { tag: 'button', text: '📖 显示输出', type: 'default' },
        { tag: 'button', text: '🖥️ 打开终端', type: 'primary' },
        { tag: 'button', text: '❌ 关闭会话', type: 'danger' },
      ]],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('[卡片: 🖥️ Session — 等待输入]');
    expect(result.content).toContain('[📖 显示输出]');
    expect(result.content).toContain('[🖥️ 打开终端]');
    expect(result.content).toContain('[❌ 关闭会话]');
  });

  it('should handle mixed text and button elements in same paragraph', () => {
    const card = {
      title: 'Mixed',
      elements: [[
        { tag: 'text', text: 'Choose:' },
        { tag: 'button', text: 'Option A', type: 'primary' },
        { tag: 'button', text: 'Option B', type: 'default' },
      ]],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('Choose:');
    expect(result.content).toContain('[Option A] [Option B]');
  });

  it('should handle card with title only (no elements)', () => {
    const card = { title: 'Empty Card' };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toBe('[卡片: Empty Card]');
  });

  it('should handle card with no title — image-only elements speak for themselves', () => {
    // 没有 title 时不再 push 多余的 `[卡片]` 占位行；image 占位本身已足以说明
    // 来源，并且对接收 bot 的 prompt 而言少一行噪声。
    const card = { elements: [[{ tag: 'img', image_key: 'img_xxx' }]] };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toBe('[图片]');
  });

  it('should fall back to "[卡片]" when title is absent AND no elements yield any content', () => {
    const card = { elements: [] };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toBe('[卡片]');
  });
});

// ─── Interactive card: Format B (original card JSON) ──────────────────────

describe('Interactive card parsing: Format B (original card JSON)', () => {
  it('unwraps user_dsl before parsing API interactive messages', () => {
    const card = {
      user_dsl: JSON.stringify({
        header: { title: { tag: 'plain_text', content: '引用卡片' } },
        body: {
          elements: [
            { tag: 'markdown', content: '卡片正文' },
            { tag: 'img', img_key: 'img_card' },
          ],
        },
      }),
    };
    const numberer = createImgNumberer();
    const resources = extractResources('interactive', JSON.stringify(card), numberer);
    const result = parseApiMessage(makeMsg('interactive', card), numberer);
    expect(result.content).toContain('[卡片: 引用卡片]');
    expect(result.content).toContain('卡片正文');
    expect(result.content).toContain('[图片 1]');
    expect(resources).toEqual([{ type: 'image', key: 'img_card', name: 'img_card.jpg' }]);
  });

  it('should extract header title and div text', () => {
    const card = {
      config: { wide_screen_mode: true },
      header: { title: { tag: 'plain_text', content: '📁 项目仓库管理' }, template: 'blue' },
      elements: [
        { tag: 'div', text: { tag: 'lark_md', content: '当前活跃项目：**/root/my-project**' } },
        { tag: 'hr' },
        { tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: '▶️ 开始' } }] },
        { tag: 'note', elements: [{ tag: 'lark_md', content: '也可以回复 /repo 切换' }] },
      ],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('[卡片: 📁 项目仓库管理]');
    expect(result.content).toContain('当前活跃项目：**/root/my-project**');
    expect(result.content).toContain('也可以回复 /repo 切换');
  });

  it('should extract markdown content (streaming card)', () => {
    const card = {
      header: { title: { tag: 'plain_text', content: '🖥️ My Project — 工作中' } },
      elements: [
        { tag: 'markdown', content: '```\n$ npm test\nAll 42 tests passed\n```' },
        { tag: 'hr' },
      ],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('[卡片: 🖥️ My Project — 工作中]');
    expect(result.content).toContain('All 42 tests passed');
  });

  it('surfaces buttons inside an action block (recurses el.actions)', () => {
    // action blocks hold children in `actions`, not `elements`. Regression:
    // these used to be dropped, which silently lost real card content like the
    // 确认/创建群组/驾驶舱 controls on Argos alarm cards.
    const card = {
      header: { title: { tag: 'plain_text', content: '🖥️ Claude 会话已启动' } },
      elements: [
        { tag: 'action', actions: [
          { tag: 'button', text: { tag: 'plain_text', content: '🖥️ 打开终端' } },
          { tag: 'button', text: { tag: 'plain_text', content: '❌ 关闭会话' } },
        ]},
      ],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('[卡片: 🖥️ Claude 会话已启动]');
    expect(result.content).toContain('[🖥️ 打开终端]');
    expect(result.content).toContain('[❌ 关闭会话]');
  });

  it('extracts div.fields[] cells and input/select placeholders', () => {
    const card = {
      header: { title: { tag: 'plain_text', content: '报警' } },
      elements: [
        { tag: 'div', fields: [
          { text: { tag: 'lark_md', content: '规则: error_level' } },
          { text: { tag: 'lark_md', content: '报警时间: 17:45' } },
        ]},
        { tag: 'action', actions: [
          { tag: 'input', placeholder: { tag: 'plain_text', content: '输入报警备注' } },
          { tag: 'select_static', placeholder: { tag: 'plain_text', content: '报警是否有帮助？' },
            options: [
              { text: { tag: 'plain_text', content: '正确有效报警' } },
              { text: { tag: 'plain_text', content: '规则不合理' } },
            ]},
        ]},
      ],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('规则: error_level');
    expect(result.content).toContain('报警时间: 17:45');
    expect(result.content).toContain('[输入框: 输入报警备注]');
    expect(result.content).toContain('[下拉: 报警是否有帮助？ | 选项: 正确有效报警 / 规则不合理]');
  });

  it('should recurse into column_set / column elements', () => {
    const card = {
      header: { title: { tag: 'plain_text', content: 'Columns' } },
      elements: [{
        tag: 'column_set',
        columns: [
          { elements: [{ tag: 'div', text: { tag: 'lark_md', content: 'Col 1' } }] },
          { elements: [{ tag: 'div', text: { tag: 'lark_md', content: 'Col 2' } }] },
        ],
      }],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('Col 1');
    expect(result.content).toContain('Col 2');
  });
});

// ─── botmux footer chrome filtering ───────────────────────────────────────

describe('Interactive card parsing: botmux footer is stripped from prompt', () => {
  it('drops the Format B grey footer element but keeps body', () => {
    const card = {
      body: { elements: [
        { tag: 'markdown', content: '正文内容' },
        { tag: 'hr' },
        { tag: 'markdown', text_size: 'notation_small_v2',
          content: "<font color='grey'>[botmux](https://github.com/deepcoldy/botmux) · 发送给：<at id=ou_owner></at></font>" },
      ] },
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('正文内容');
    expect(result.content).not.toContain('botmux');
    expect(result.content).not.toContain('发送给');
  });

  it('drops the Format A (API simplified) footer line', () => {
    const card = {
      elements: [
        [{ tag: 'text', text: '正文内容' }],
        [
          { tag: 'a', text: 'botmux', href: 'https://github.com/deepcoldy/botmux' },
          { tag: 'text', text: ' · 发送给：' },
          { tag: 'at', user_name: 'Owner' },
        ],
      ],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('正文内容');
    expect(result.content).not.toContain('botmux');
  });

  it('preserves an ambiguous legacy default-brand-only line', () => {
    const formatA = {
      elements: [[
        { tag: 'a', text: 'botmux', href: 'https://github.com/deepcoldy/botmux' },
      ]],
    };
    const formatB = {
      body: { elements: [{
        tag: 'markdown',
        text_size: 'notation_small_v2',
        content: "<font color='grey'>[botmux](https://github.com/deepcoldy/botmux)</font>",
      }] },
    };

    expect(parseApiMessage(makeMsg('interactive', formatA)).content)
      .toContain('botmux(https://github.com/deepcoldy/botmux)');
    expect(parseApiMessage(makeMsg('interactive', formatB)).content)
      .toContain('[botmux](https://github.com/deepcoldy/botmux)');
  });

  it('only applies marker-less legacy footer compatibility at the card tail', () => {
    const formatA = {
      elements: [
        [
          { tag: 'a', text: 'botmux', href: 'https://github.com/deepcoldy/botmux' },
          { tag: 'text', text: ' · 发送给：' },
          { tag: 'at', user_name: 'Owner' },
        ],
        [{ tag: 'text', text: '后续正文' }],
      ],
    };
    const formatB = {
      body: { elements: [
        {
          tag: 'markdown',
          text_size: 'notation_small_v2',
          content: "<font color='grey'>[botmux](https://github.com/deepcoldy/botmux) · 发送给：<at id=ou_owner></at></font>",
        },
        { tag: 'markdown', content: '后续正文' },
      ] },
    };

    expect(parseApiMessage(makeMsg('interactive', formatA)).content).toContain('botmux');
    expect(parseApiMessage(makeMsg('interactive', formatB)).content).toContain('[botmux]');
  });

  it('drops a Format A usage-only footer when the bot brand is disabled', () => {
    const card = {
      elements: [
        [{ tag: 'text', text: '正文内容' }],
        [
          { tag: 'text', text: '上下文 159.9K/258.4K (62%)' },
          { tag: 'text', text: ' · Token ↑3.7M ↓23.3K ' },
          {
            tag: 'a',
            text: '·',
            href: 'https://github.com/deepcoldy/bot%6Dux#reply-card-footer-v1',
          },
          { tag: 'text', text: ' 发送给：' },
          { tag: 'at', user_name: 'Owner' },
        ],
      ],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('正文内容');
    expect(result.content).not.toContain('上下文 159.9K');
    expect(result.content).not.toContain('Token ↑3.7M');
    expect(result.content).not.toContain('发送给');
  });

  it('drops a Format A token-only footer when context is missing', () => {
    const card = {
      elements: [
        [{ tag: 'text', text: '正文内容' }],
        [
          { tag: 'text', text: 'Token ↑3.7M ↓23.3K ' },
          {
            tag: 'a',
            text: '·',
            href: 'https://github.com/deepcoldy/bot%6Dux#reply-card-footer-v1',
          },
          { tag: 'text', text: ' 发送给：' },
          { tag: 'at', user_name: 'Owner' },
        ],
      ],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('正文内容');
    expect(result.content).not.toContain('Token ↑3.7M');
    expect(result.content).not.toContain('发送给');
  });

  it('drops a Format A context-only footer when cumulative tokens are missing', () => {
    const card = {
      elements: [
        [{ tag: 'text', text: '正文内容' }],
        [
          { tag: 'text', text: '上下文 159.9K/258.4K (62%) ' },
          {
            tag: 'a',
            text: '·',
            href: 'https://github.com/deepcoldy/bot%6Dux#reply-card-footer-v1',
          },
          { tag: 'text', text: ' 发送给：' },
          { tag: 'at', user_name: 'Owner' },
        ],
      ],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('正文内容');
    expect(result.content).not.toContain('上下文 159.9K');
    expect(result.content).not.toContain('发送给');
  });

  it('drops a Format A custom-brand footer through its stable hidden marker', () => {
    const card = {
      elements: [
        [{ tag: 'text', text: '正文内容' }],
        [
          { tag: 'text', text: 'Acme · 发送给：' },
          { tag: 'at', user_name: 'Owner' },
          {
            tag: 'a',
            text: '\u200B',
            href: 'https://github.com/deepcoldy/bot%6Dux#reply-card-footer',
          },
        ],
      ],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('正文内容');
    expect(result.content).not.toContain('Acme');
    expect(result.content).not.toContain('发送给');
  });

  it('accepts a semantically equivalent decoded marker URL from Lark', () => {
    const card = {
      elements: [
        [{ tag: 'text', text: '正文内容' }],
        [
          { tag: 'text', text: 'Acme ' },
          {
            tag: 'a',
            text: '·',
            href: 'https://github.com/deepcoldy/botmux#reply-card-footer-v1',
          },
        ],
      ],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('正文内容');
    expect(result.content).not.toContain('Acme');
  });

  it('preserves marker-prefix URLs and exact marker URLs with ordinary link text', () => {
    const formatA = {
      elements: [
        [{
          tag: 'a',
          text: '·',
          href: 'https://github.com/deepcoldy/bot%6Dux#reply-card-footer-v1-guide',
        }],
        [{
          tag: 'a',
          text: '协议文档',
          href: 'https://github.com/deepcoldy/bot%6Dux#reply-card-footer-v1',
        }],
      ],
    };
    const formatB = {
      body: { elements: [
        {
          tag: 'markdown',
          content: "<font color='grey'>"
            + '[·](https://github.com/deepcoldy/bot%6Dux#reply-card-footer-v1-guide)'
            + '</font>',
        },
        {
          tag: 'markdown',
          content: '[协议文档](https://github.com/deepcoldy/bot%6Dux#reply-card-footer-v1)',
        },
      ] },
    };

    const textA = parseApiMessage(makeMsg('interactive', formatA)).content;
    expect(textA).toContain('reply-card-footer-v1-guide');
    expect(textA).toContain('协议文档');
    const textB = parseApiMessage(makeMsg('interactive', formatB)).content;
    expect(textB).toContain('reply-card-footer-v1-guide');
    expect(textB).toContain('协议文档');
  });

  it('drops an English custom-brand footer through its visible separator marker', () => {
    const card = {
      elements: [
        [{ tag: 'text', text: 'body' }],
        [
          { tag: 'text', text: 'Acme ' },
          {
            tag: 'a',
            text: '·',
            href: 'https://github.com/deepcoldy/bot%6Dux#reply-card-footer-v1',
          },
          {
            tag: 'text',
            text: ' Context 50.3K/258.4K (19%) · Tokens ↑1M ↓2K · Sent to: ',
          },
          { tag: 'at', user_name: 'Owner' },
        ],
      ],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('body');
    expect(result.content).not.toContain('Acme');
    expect(result.content).not.toContain('Context 50.3K');
    expect(result.content).not.toContain('Tokens ↑1M');
    expect(result.content).not.toContain('Sent to');
  });

  it('keeps a marker-less English usage-and-recipient paragraph as user data', () => {
    const card = {
      elements: [
        [{ tag: 'text', text: 'body' }],
        [
          {
            tag: 'text',
            text: 'Context 50.3K/258.4K (19%) · Tokens ↑1M ↓2K · Sent to: ',
          },
          { tag: 'at', user_name: 'Owner' },
        ],
      ],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('body');
    expect(result.content).toContain('Context 50.3K/258.4K (19%)');
    expect(result.content).toContain('Tokens ↑1M ↓2K');
    expect(result.content).toContain('Sent to: @Owner');
  });

  it('keeps a marker-less custom-brand footer-shaped paragraph as user data', () => {
    const card = {
      elements: [
        [{ tag: 'text', text: 'body' }],
        [
          {
            tag: 'text',
            text: 'Acme · Context 50.3K/258.4K (19%) · Tokens ↑1M ↓2K · Sent to: ',
          },
          { tag: 'at', user_name: 'Owner' },
        ],
      ],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('Acme · Context 50.3K/258.4K (19%)');
    expect(result.content).toContain('Tokens ↑1M ↓2K');
    expect(result.content).toContain('Sent to: @Owner');
  });

  it('keeps ordinary prose that mentions context and tokens', () => {
    const card = {
      elements: [[
        { tag: 'text', text: '上下文和 Token 是两个不同指标，请分别分析。' },
      ]],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('上下文和 Token 是两个不同指标');
  });

  it('keeps a usage-shaped body paragraph when it is not the final paragraph', () => {
    const card = {
      elements: [
        [{ tag: 'text', text: '上下文 12.3K/100K (12%) · Token ↑67.9K ↓123' }],
        [{ tag: 'text', text: '这是正文中的观测值，不是页脚。' }],
      ],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('上下文 12.3K/100K (12%)');
    expect(result.content).toContain('这是正文中的观测值');
  });

  it('keeps a pure usage-shaped final body paragraph when no recipient chrome proves it is a footer', () => {
    const card = {
      elements: [
        [{ tag: 'text', text: '本轮统计如下：' }],
        [{ tag: 'text', text: '上下文 12.3K/100K (12%) · Token ↑67.9K ↓123' }],
      ],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('本轮统计如下');
    expect(result.content).toContain('上下文 12.3K/100K (12%)');
  });

  it('keeps a single usage-shaped body paragraph instead of reducing the card to a placeholder', () => {
    const card = {
      elements: [[
        { tag: 'text', text: '上下文 12.3K/100K (12%) · Token ↑67.9K ↓123' },
      ]],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('上下文 12.3K/100K (12%)');
    expect(result.content).not.toBe('[卡片]');
  });

  it('keeps a sentence that merely contains the compact usage shape', () => {
    const card = {
      elements: [[
        { tag: 'text', text: '请记录：上下文 12.3K/100K (12%) · Token ↑67.9K ↓123，稍后对比。' },
      ]],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('请记录：上下文');
    expect(result.content).toContain('稍后对比');
  });

  it('drops the live split-font signed footer appended after a command', () => {
    const card = {
      elements: [[
        { tag: 'text', text: '/repo /data00/home/chenjihong.daryl/botmux/.worktree/peer-bot-repo-permission\n' },
        { tag: 'a', text: 'botmux', href: 'https://github.com/deepcoldy/botmux' },
        { tag: 'text', text: "<font color='grey'> </font>" },
        { tag: 'a', text: '·', href: 'https://github.com/deepcoldy/bot%6Dux#reply-card-footer-v1' },
        { tag: 'text', text: "<font color='grey'> 发送给：</font>" },
        { tag: 'at', user_name: 'jihong traex' },
      ]],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toBe('/repo /data00/home/chenjihong.daryl/botmux/.worktree/peer-bot-repo-permission');
  });

  it('keeps ordinary links that mention botmux and the marker URL without footer structure', () => {
    const card = {
      elements: [[
        { tag: 'text', text: '正文提到 ' },
        { tag: 'a', text: 'botmux', href: 'https://github.com/deepcoldy/botmux' },
        { tag: 'text', text: ' 以及 ' },
        { tag: 'a', text: 'footer spec', href: 'https://github.com/deepcoldy/bot%6Dux#reply-card-footer-v1' },
        { tag: 'text', text: '，但这不是签名页脚。' },
      ]],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('botmux(https://github.com/deepcoldy/botmux)');
    expect(result.content).toContain('footer spec(https://github.com/deepcoldy/bot%6Dux#reply-card-footer-v1)');
    expect(result.content).toContain('不是签名页脚');
  });

  it('keeps a usage-shaped final line when it belongs to the same body paragraph', () => {
    const card = {
      elements: [[
        {
          tag: 'text',
          text: '正文中的指标如下：\n上下文 12.3K/100K (12%) · Token ↑67.9K ↓123',
        },
      ]],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('正文中的指标如下');
    expect(result.content).toContain('上下文 12.3K/100K (12%)');
  });

  it('round-trips a real buildMarkdownCard output without footer leakage', () => {
    const raw = buildMarkdownCard('帮我看下这个 bug', 'ou_owner');
    const result = parseApiMessage(makeMsg('interactive', JSON.parse(raw)));
    expect(result.content).toContain('帮我看下这个 bug');
    expect(result.content).not.toContain('botmux');
    expect(result.content).not.toContain('发送给');
  });

  it('keeps a grey body line containing one U+2063 separator', () => {
    const bodyLine = "<font color='grey'>注：U+2063 写作 a\u2063b</font>";
    const raw = buildMarkdownCard(
      ['结论如下', '', bodyLine, '', '请据此推进'].join('\n'),
      'ou_owner',
    );
    const textB = extractCardContent(raw);
    const result = mergeCardText(textB, textB);

    expect(result).toContain('结论如下');
    expect(result).toContain(bodyLine);
    expect(result).toContain('请据此推进');
    expect(result).not.toContain('发送给');
  });

  it('keeps a non-grey body line containing the full footer marker', () => {
    const bodyLine = `正文包含不可见序列 a${REPLY_CARD_FOOTER_MARKER}b`;
    const card = {
      body: { elements: [{ tag: 'markdown', content: bodyLine }] },
    };

    expect(parseApiMessage(makeMsg('interactive', card)).content).toContain(bodyLine);
  });

  it('round-trips standalone reply headings without losing section text', () => {
    const raw = buildMarkdownCard(
      '# 执行结果\n\n核心链路已验证。\n\n## 下一步\n\n请在飞书确认排版。',
      'ou_owner',
    );
    const result = parseApiMessage(makeMsg('interactive', JSON.parse(raw)));

    expect(result.content).toContain('执行结果');
    expect(result.content).toContain('核心链路已验证。');
    expect(result.content).toContain('下一步');
    expect(result.content).toContain('请在飞书确认排版。');
    expect(result.content).not.toContain('botmux');
    expect(result.content).not.toContain('发送给');
  });

  it('round-trips native reply tables as readable pipe Markdown', () => {
    const raw = buildMarkdownCard([
      '## 验证结果',
      '',
      '| 项目 | 结果 |',
      '| --- | --- |',
      '| build | pass |',
      '| test | 280 passed |',
    ].join('\n'), 'ou_owner');
    const result = parseApiMessage(makeMsg('interactive', JSON.parse(raw)));

    expect(result.content).toContain('| 项目 | 结果 |');
    expect(result.content).toContain('| --- | --- |');
    expect(result.content).toContain('| build | pass |');
    expect(result.content).toContain('| test | 280 passed |');
    expect(result.content).not.toContain('botmux');
    expect(result.content).not.toContain('发送给');
  });

  it('escapes pipes and folds newlines when flattening third-party table cells', () => {
    const card = {
      schema: '2.0',
      body: { elements: [{
        tag: 'table',
        columns: [
          { name: 'name', display_name: { tag: 'plain_text', content: '名称' } },
          { name: 'detail', display_name: '详情' },
        ],
        rows: [{ name: 'A | B', detail: 'line 1\nline 2' }],
      }] },
    };
    const result = parseApiMessage(makeMsg('interactive', card));

    expect(result.content).toContain('| 名称 | 详情 |');
    expect(result.content).toContain('| A \\| B | line 1<br>line 2 |');
  });

  it('round-trips CardKit-normalized table cells returned by the live message API', () => {
    const normalizedCell = (content: string) => ({
      tag: 'markdown',
      property: {
        elements: [{
          tag: 'plain_text',
          property: { content, textAlign: 'left' },
        }],
        markdownElements: [],
        originTag: 'lark_md',
      },
    });
    const card = {
      schema: '2.0',
      body: { elements: [{
        tag: 'table',
        columns: [
          { name: 'c0', display_name: normalizedCell('检查项') },
          { name: 'c1', display_name: '预期结果' },
        ],
        rows: [{
          c0: normalizedCell('标题层级'),
          c1: normalizedCell('H1/H2 明显大于正文'),
        }],
      }] },
    };
    const result = parseApiMessage(makeMsg('interactive', card));

    expect(result.content).toContain('| 检查项 | 预期结果 |');
    expect(result.content).toContain('| 标题层级 | H1/H2 明显大于正文 |');
  });

  it('round-trips a live-normalized layout header, tag, body, and native table together', () => {
    const normalizedMarkdown = (...contents: string[]) => ({
      tag: 'markdown',
      property: {
        elements: contents.map((content, index) => ({
          tag: index === 0 ? 'plain_text' : 'code_span',
          property: { content, textAlign: 'left' },
        })),
        markdownElements: [],
        originTag: 'lark_md',
      },
    });
    // Fixture mirrors `botmux quoted --raw` after CardKit normalisation; it is
    // intentionally not the JSON emitted by the reply-card builder.
    const card = {
      schema: '2.0',
      config: { enable_forward_interaction: false, streaming_mode: false, width_mode: 'fill' },
      header: {
        template: 'orange',
        text_tag_list: [{
          color: 'red',
          tag: 'text_tag',
          text: { content: '需要你', tag: 'plain_text' },
        }],
        title: { content: '需要确认 · 回复卡样式是否收口', tag: 'plain_text' },
      },
      body: { direction: 'vertical', elements: [
        { tag: 'markdown', content: '请确认下面三项。' },
        {
          tag: 'table',
          columns: [
            { name: 'c0', display_name: normalizedMarkdown('检查项') },
            { name: 'c1', display_name: normalizedMarkdown('实现配置') },
          ],
          rows: [{
            c0: normalizedMarkdown('卡片宽度'),
            c1: normalizedMarkdown('Card 2.0 ', 'width_mode: fill'),
          }, {
            c0: normalizedMarkdown('标题层级'),
            c1: normalizedMarkdown('H1/H2 ', 'heading-2'),
          }],
        },
      ] },
    };
    const result = parseApiMessage(makeMsg('interactive', card));

    expect(result.content).toContain('[卡片: 需要确认 · 回复卡样式是否收口]');
    expect(result.content).toContain('[标签: 需要你]');
    expect(result.content).toContain('请确认下面三项。');
    expect(result.content).toContain('| 检查项 | 实现配置 |');
    expect(result.content).toContain('| 卡片宽度 | Card 2.0 width_mode: fill |');
    expect(result.content).toContain('| 标题层级 | H1/H2 heading-2 |');
  });

  it('rebuilds ATX headings from element ids after Lark strips text_size', () => {
    // Fixture mirrors the live read-back shape: text_size is gone entirely and
    // the content survives only inside the normalized rendered tree, so the
    // element id is the single carrier of heading hierarchy.
    const normalizedHeading = (elementId: string, content: string) => ({
      tag: 'markdown',
      element_id: elementId,
      property: {
        elements: [{ tag: 'plain_text', property: { content, textAlign: 'left' } }],
        markdownElements: [],
        originTag: 'lark_md',
      },
    });
    const card = {
      schema: '2.0',
      body: { direction: 'vertical', elements: [
        normalizedHeading('botmux_md_h1_1', '执行结果'),
        { tag: 'markdown', content: '核心链路已验证。' },
        normalizedHeading('botmux_md_h2_2', '验证命令'),
        { tag: 'markdown', content: 'bun run build' },
      ] },
    };
    const result = parseApiMessage(makeMsg('interactive', card));

    expect(result.content).toContain('# 执行结果\n核心链路已验证。');
    expect(result.content).toContain('## 验证命令\nbun run build');
    // The bare glued form the pre-fix reader produced must be gone.
    expect(result.content).not.toContain('执行结果\n核心链路已验证。\n验证命令');
  });

  it('keeps builder → parser heading round-trip promotable on re-send', () => {
    const raw = buildMarkdownCard('# 执行结果\n\n核心链路已验证。\n\n## 验证命令\n\n收尾');
    const result = parseApiMessage(makeMsg('interactive', JSON.parse(raw)));
    expect(result.content).toContain('# 执行结果');
    expect(result.content).toContain('## 验证命令');
  });

  it('leaves foreign heading-like element ids untouched', () => {
    const card = {
      schema: '2.0',
      body: { elements: [
        { tag: 'markdown', element_id: 'botmux_md_h3_1', content: '不是我们的层级' },
        { tag: 'markdown', element_id: 'vendor_md_h1_1', content: '第三方组件' },
      ] },
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('不是我们的层级');
    expect(result.content).toContain('第三方组件');
    expect(result.content).not.toContain('# ');
  });

  it('round-trips a footer whose custom brand contains an unmatched bracket', () => {
    const raw = buildMarkdownCard('正文内容', 'ou_owner', 'Acme [beta');
    const result = parseApiMessage(makeMsg('interactive', JSON.parse(raw)));
    expect(result.content).toContain('正文内容');
    expect(result.content).not.toContain('Acme [beta');
    expect(result.content).not.toContain('发送给');
  });

  it('keeps body text that merely mentions botmux without the repo link', () => {
    // The filter anchors on the canonical repo URL, so genuine prose about
    // botmux survives — only the footer chrome is removed.
    const card = {
      body: { elements: [
        { tag: 'markdown', content: 'botmux 这个项目挺好用的' },
      ] },
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('botmux 这个项目挺好用的');
  });

  it('keeps a real canonical Botmux repository link in Format A body text', () => {
    const card = {
      elements: [[
        { tag: 'text', text: '项目地址：' },
        {
          tag: 'a',
          text: 'botmux',
          href: 'https://github.com/deepcoldy/botmux',
        },
        { tag: 'text', text: '，请查看 README。' },
      ]],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain(
      '项目地址：botmux(https://github.com/deepcoldy/botmux)，请查看 README。',
    );
  });

  it('keeps a real canonical Botmux repository link in Format B body text', () => {
    const card = {
      body: { elements: [{
        tag: 'markdown',
        content: '项目地址：[botmux](https://github.com/deepcoldy/botmux)，请查看 README。',
      }] },
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain(
      '项目地址：[botmux](https://github.com/deepcoldy/botmux)，请查看 README。',
    );
  });
});

describe('Interactive card routing: footer-only bot mentions', () => {
  const receiverMention = { key: '@_user_1', name: 'Receiver', id: { open_id: 'ou_receiver_scoped' } };
  const footerOnlyFormatA = {
    elements: [
      [{ tag: 'text', text: 'Task complete' }],
      [
        { tag: 'text', text: `botmux ·${REPLY_CARD_FOOTER_MARKER} Sent to: ` },
        { tag: 'at', user_id: 'ou_sender_scoped', user_name: 'Caller' },
      ],
    ],
  };
  const footerOnlyFormatB = {
    schema: '2.0',
    body: { elements: [
      { tag: 'markdown', content: 'Task complete' },
      { tag: 'hr' },
      buildReplyCardFooter({ brand: 'botmux', recipientOpenIds: ['ou_sender_scoped'], locale: 'en' })!.element,
    ] },
  };
  const message = (card: unknown) => ({
    message_type: 'interactive', content: JSON.stringify(card), mentions: [receiverMention],
  });

  it.each([
    ['Format A simplified API', footerOnlyFormatA],
    ['Format B schema 2.0', footerOnlyFormatB],
  ])('recognizes a signed footer-only mention without comparing cross-app open_ids (%s)', (_name, card) => {
    expect(isFooterOnlyBotCardMention(message(card))).toBe(true);
  });

  it('recognizes a footer-only mention when the signature spans adjacent text nodes', () => {
    const card = {
      elements: [
        [{ tag: 'text', text: 'Task complete' }],
        [
          { tag: 'text', text: 'botmux ·' },
          ...[...REPLY_CARD_FOOTER_MARKER].map(text => ({ tag: 'text', text })),
          { tag: 'text', text: ' Sent to: ' },
          { tag: 'at', user_id: 'ou_sender_scoped', user_name: 'Caller' },
        ],
      ],
    };
    expect(isFooterOnlyBotCardMention(message(card))).toBe(true);
  });

  it.each([
    ['Format A simplified API', {
      ...footerOnlyFormatA,
      elements: [[
        { tag: 'at', user_id: 'ou_sender_scoped', user_name: 'Receiver' },
        { tag: 'text', text: ' please review' },
      ], ...footerOnlyFormatA.elements],
    }],
    ['Format B schema 2.0', {
      ...footerOnlyFormatB,
      body: { elements: [
        { tag: 'markdown', content: '<at id="ou_sender_scoped"></at> please review' },
        ...footerOnlyFormatB.body.elements.slice(1),
      ] },
    }],
  ])('fails open when the body also has an explicit mention (%s)', (_name, card) => {
    expect(isFooterOnlyBotCardMention(message(card))).toBe(false);
  });

  it('recognizes a body placeholder only when it corresponds to an event mention', () => {
    const withBodyPlaceholder = {
      ...footerOnlyFormatB,
      body: { elements: [
        { tag: 'markdown', content: '@_user_1 please review' },
        ...footerOnlyFormatB.body.elements.slice(1),
      ] },
    };
    expect(isFooterOnlyBotCardMention(message(withBodyPlaceholder))).toBe(false);
    expect(isFooterOnlyBotCardMention({
      ...message(withBodyPlaceholder),
      content: JSON.stringify({ ...withBodyPlaceholder, body: { elements: [
        { tag: 'markdown', content: '@_user_9 is not a delivered mention' },
        ...footerOnlyFormatB.body.elements.slice(1),
      ] } }),
    })).toBe(true);
  });

  it('keeps legacy footer-shaped mentions in the middle of a card fail-open', () => {
    const legacyLine = "<font color='grey'>[botmux](https://github.com/deepcoldy/botmux) · Sent to: <at id=ou_sender_scoped></at></font>";
    const formatA = {
      elements: [
        [
          { tag: 'a', text: 'botmux', href: 'https://github.com/deepcoldy/botmux' },
          { tag: 'text', text: ' · Sent to: ' },
          { tag: 'at', user_id: 'ou_sender_scoped', user_name: 'Caller' },
        ],
        [{ tag: 'text', text: 'Real content follows' }],
      ],
    };
    const formatB = {
      body: { elements: [
        { tag: 'markdown', content: legacyLine },
        { tag: 'markdown', content: 'Real content follows' },
      ] },
    };
    expect(isFooterOnlyBotCardMention(message(formatA))).toBe(false);
    expect(isFooterOnlyBotCardMention(message(formatB))).toBe(false);
  });

  it('fails open for unsigned, malformed, and non-interactive content', () => {
    const unsigned = {
      body: { elements: [{ tag: 'markdown', content: '<at id="ou_sender_scoped"></at> ordinary card' }] },
    };
    expect(isFooterOnlyBotCardMention(message(unsigned))).toBe(false);
    expect(isFooterOnlyBotCardMention({ ...message({}), content: '{broken' })).toBe(false);
    expect(isFooterOnlyBotCardMention({ ...message(footerOnlyFormatB), message_type: 'text' })).toBe(false);
  });

  it('treats a body <at user_id=...> tag as an explicit mention (review R1 #4)', () => {
    const card = {
      schema: '2.0',
      body: { elements: [
        { tag: 'markdown', content: '<at user_id="ou_receiver_scoped"></at> 请接手' },
        { tag: 'hr' },
        buildReplyCardFooter({ brand: 'botmux', recipientOpenIds: ['ou_sender_scoped'], locale: 'en' })!.element,
      ] },
    };
    expect(isFooterOnlyBotCardMention(message(card))).toBe(false);
    // The same user_id lexical form inside the signed footer is still footer-only.
    const footerUserid = {
      schema: '2.0',
      body: { elements: [
        { tag: 'markdown', content: 'Task complete' },
        { tag: 'markdown', element_id: 'botmux_reply_footer', text_size: 'notation',
          content: "<font color='grey'>botmux ·⁣⁣⁣⁣ Sent to: <at user_id=\"ou_sender_scoped\"></at></font>" },
      ] },
    };
    expect(isFooterOnlyBotCardMention(message(footerUserid))).toBe(true);
  });

  it('matches arbitrary delivered mention keys verbatim in the body (review R1 #4)', () => {
    const customKeyMessage = (bodyContent: string, key: string) => ({
      message_type: 'interactive',
      content: JSON.stringify({
        schema: '2.0',
        body: { elements: [
          { tag: 'markdown', content: bodyContent },
          { tag: 'hr' },
          buildReplyCardFooter({ brand: 'botmux', recipientOpenIds: ['ou_sender_scoped'], locale: 'en' })!.element,
        ] },
      }),
      mentions: [{ key, name: 'Reviewer', id: { open_id: 'ou_receiver_scoped' } }],
    });
    // Custom structured keys may contain regex punctuation and must match literally.
    expect(isFooterOnlyBotCardMention(customKeyMessage('@reviewer.+ please review', '@reviewer.+'))).toBe(false);
    // Numeric key token boundaries stay exact: @_user_1 must not match inside @_user_10.
    const prefixKey = customKeyMessage('@_user_10 done', '@_user_1');
    expect(isFooterOnlyBotCardMention(prefixKey)).toBe(true);
  });

  it.each(['zh', 'en'] as const)('recognizes unbranded session footers in both formats without swallowing body mentions (%s)', locale => {
    const card = JSON.parse(buildCanonicalFinalReplyCard({
      markdown: 'Done', recipientOpenId: 'ou_sender_scoped', brand: '', locale,
      presentation: replyFooterPresentation({ replyFooterSession: true }, 'a1b2c3d4-5678'),
    }));
    const footer = card.body.elements.find((el: any) => el.element_id === 'botmux_reply_footer');
    expect(footer.content).toContain('sid: a1b2c3d4');
    const [before, after] = footer.content.replace(/^<font[^>]*>|<\/font>$/g, '').split('<at id=ou_sender_scoped></at>');
    const at = { tag: 'at', user_id: 'ou_sender_scoped', user_name: 'Caller' };
    const simplified = [{ tag: 'text', text: before }, at, { tag: 'text', text: after }];
    const body = { tag: 'text', text: 'Done' };
    expect(isFooterOnlyBotCardMention(message(card))).toBe(true);
    expect(isFooterOnlyBotCardMention(message({ elements: [[body], simplified] }))).toBe(true);
    card.body.elements[0].content = '<at id=ou_sender_scoped></at> review';
    expect(isFooterOnlyBotCardMention(message(card))).toBe(false);
    expect(isFooterOnlyBotCardMention(message({ elements: [[at, body], simplified] }))).toBe(false);
    expect(isFooterOnlyBotCardMention(message({ elements: [[body], [...simplified, { tag: 'text', text: REPLY_CARD_FOOTER_MARKER }]] }))).toBe(false);
    expect(isFooterOnlyBotCardMention(message({ elements: [[{ tag: 'text', text: 'sid: a1b2c3d4 ' }, at]] }))).toBe(false);
  });

  it('recognizes the recipient-only signed footer when the marker trails the @ (brand empty, review R2 #4)', () => {
    // brandLabel='' yields a recipient-only footer: `Sent to: <at …>` followed
    // by the invisible marker (marker AFTER the recipient mention).
    const emptyBrandCard = buildCanonicalFinalReplyCard({
      markdown: '任务已完成', recipientOpenId: 'ou_footer_bot', brand: '', locale: 'zh',
    });
    const parsed = JSON.parse(emptyBrandCard);
    const footer = parsed.body.elements.find((el: any) => el.element_id === 'botmux_reply_footer');
    expect(footer?.content).toContain(`<at id=ou_footer_bot></at>`);
    expect(footer?.content.indexOf(REPLY_CARD_FOOTER_MARKER)).toBeGreaterThan(footer?.content.indexOf('ou_footer_bot'));
    // buildCanonicalFinalReplyCard returns a JSON string; the event's content
    // carries that string directly (the `message()` helper stringifies objects).
    const eventMessage = (cardJson: string) => ({
      message_type: 'interactive' as const, content: cardJson, mentions: [receiverMention],
    });
    expect(isFooterOnlyBotCardMention(eventMessage(emptyBrandCard))).toBe(true);
    // The default-brand (marker before recipients) shape stays recognized too.
    const defaultBrandCard = buildCanonicalFinalReplyCard({
      markdown: '任务已完成', recipientOpenId: 'ou_footer_bot', brand: 'botmux', locale: 'zh',
    });
    expect(isFooterOnlyBotCardMention(eventMessage(defaultBrandCard))).toBe(true);
  });

  it('recognizes Format A trailing-marker recipient footers without hiding body at nodes (review R3 #5)', () => {
    const trailingFooter = [
      { tag: 'text', text: 'Sent to: ' },
      { tag: 'at', user_id: 'ou_sender_scoped', user_name: 'Caller' },
      { tag: 'text', text: REPLY_CARD_FOOTER_MARKER },
    ];
    const footerOnly = { elements: [
      [{ tag: 'text', text: 'Task complete' }],
      trailingFooter,
    ] };
    expect(isFooterOnlyBotCardMention(message(footerOnly))).toBe(true);

    const withBodyAt = { elements: [
      [
        { tag: 'at', user_id: 'ou_sender_scoped', user_name: 'Receiver' },
        { tag: 'text', text: ' please review' },
      ],
      trailingFooter,
    ] };
    expect(isFooterOnlyBotCardMention(message(withBodyAt))).toBe(false);

    const proseWithMarker = { elements: [[
      { tag: 'text', text: 'Please review ' },
      { tag: 'at', user_id: 'ou_sender_scoped', user_name: 'Receiver' },
      { tag: 'text', text: ` ${REPLY_CARD_FOOTER_MARKER}` },
    ]] };
    expect(isFooterOnlyBotCardMention(message(proseWithMarker))).toBe(false);
  });

  it('fails open on multiple Format A markers regardless of their position around at (review R3 #5)', () => {
    const at = { tag: 'at', user_id: 'ou_sender_scoped', user_name: 'Caller' };
    const paragraphs = [
      [
        { tag: 'text', text: `Sent to: ${REPLY_CARD_FOOTER_MARKER}` },
        at,
        { tag: 'text', text: REPLY_CARD_FOOTER_MARKER },
      ],
      [
        { tag: 'text', text: REPLY_CARD_FOOTER_MARKER },
        { tag: 'text', text: 'Sent to: ' },
        at,
        { tag: 'text', text: REPLY_CARD_FOOTER_MARKER },
      ],
    ];
    for (const paragraph of paragraphs) {
      expect(isFooterOnlyBotCardMention(message({
        elements: [[{ tag: 'text', text: 'Task complete' }], paragraph],
      }))).toBe(false);
    }
  });
});

// ─── Structural footer strip (brand-agnostic, for per-bot custom brands) ──

describe('Interactive card parsing: footer stripped structurally (custom brand)', () => {
  it('drops a current footer carrying the non-link text marker', () => {
    const footer = buildReplyCardFooter({
      brand: 'Acme',
      recipientOpenIds: ['ou_owner'],
    })!;
    expect(footer.content).not.toContain('github.com/deepcoldy/bot%6Dux');

    const card = {
      schema: '2.0',
      body: { elements: [
        { tag: 'markdown', content: '正文内容' },
        { tag: 'hr' },
        footer.element,
      ] },
    };
    expect(parseApiMessage(makeMsg('interactive', card)).content).toBe('正文内容');
  });

  it('drops the current text marker after Lark simplifies the card to Format A', () => {
    const card = {
      elements: [
        [{ tag: 'text', text: '正文内容' }],
        [
          { tag: 'text', text: `Acme ·${REPLY_CARD_FOOTER_MARKER} 上下文 12.3K · 发送给：` },
          { tag: 'at', user_name: 'Owner' },
        ],
      ],
    };
    expect(parseApiMessage(makeMsg('interactive', card)).content).toBe('正文内容');
  });

  it('strips a no-footer message purpose carrier split across trailing inline nodes', () => {
    const marked = markGroupContextCardPurpose({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: '第一段正文\n\n末段正文' }] },
    }, 'message');
    const content = marked.body.elements[0].content as string;
    const marker = '\u2063'.repeat(13);
    expect(content.endsWith(marker)).toBe(true);
    const [first, lastWithMarker] = content.split('\n\n');
    const last = lastWithMarker.slice(0, -marker.length);
    const card = {
      elements: [
        [{ tag: 'text', text: first }],
        [
          { tag: 'text', text: last },
          // Lark may split one Markdown text run at inline-node boundaries. No
          // individual node contains the four-character footer signature, but
          // the joined paragraph still ends in the reserved purpose carrier.
          ...[...marker].map(text => ({ tag: 'text', text })),
        ],
      ],
    };

    expect(parseApiMessage(makeMsg('interactive', card)).content).toBe('第一段正文\n末段正文');
  });

  it.each([
    ['7+6 (13-char message carrier)', [7, 6]],
    ['4+9 (13-char message carrier)', [4, 9]],
    ['9+4 (13-char message carrier)', [9, 4]],
    ['8+9 (17-char media carrier)', [8, 9]],
    ['6+4+4 (14-char turn-message carrier)', [6, 4, 4]],
  ])('preserves final paragraph body when a Format A purpose carrier is split into >=4-char chunks: %s (#5724)', (_label, chunks) => {
    const card = {
      elements: [
        [{ tag: 'text', text: '第一段正文' }],
        [
          { tag: 'text', text: `末段正文${'\u2063'.repeat(chunks[0]!)}` },
          ...chunks.slice(1).map(n => ({ tag: 'text', text: '\u2063'.repeat(n) })),
        ],
      ],
    };

    expect(extractCardContent(JSON.stringify(card))).toBe('第一段正文\n末段正文');
    expect(parseApiMessage(makeMsg('interactive', card)).content).toBe('第一段正文\n末段正文');
  });

  const carrierFallbackCard = (lastParagraph: string) => ({
    elements: [
      [{ tag: 'text', text: '第一段正文' }],
      // Only the 12-char purpose carrier signs the paragraph; the ordinary
      // four-character footer marker is absent, so the single-text footer
      // allowlist is the only thing deciding footer vs body.
      [{ tag: 'text', text: `${lastParagraph}${'\u2063'.repeat(12)}` }],
    ],
  });

  it.each([
    ['hourglass seconds', '⏳ 6s'],
    ['hourglass sub-second', '⏳ <1s'],
    ['hourglass combined units', '⏳ 1h2m3s'],
    ['hourglass hours+seconds', '⏳ 1h5s'],
    ['hourglass minutes+seconds', '⏳ 1m30s'],
    ['hourglass with execution timer', '⏳ 6s · ⏱ 1m'],
    ['hourglass timer with sid', '⏳ 6s · ⏱ 1m · sid: 1a2b3c4d'],
    ['execution timer', '⏱ 1m'],
    ['execution timer combined', '⏱ 8m36s'],
    ['sid 7 hanzi units', '⏱ 6s · sid: 请保留这一整段'],
    ['sid 8 hanzi units', '⏱ 6s · sid: 请保留这一整段正'],
    ['sid 8 ascii units', '⏱ 6s · sid: 12345678'],
    ['standalone sid 7 hanzi units', 'sid: 请保留这一整段'],
    ['standalone sid 8 hanzi units', 'sid: 请保留这一整段正'],
    ['sid emoji boundary 8 utf16 units', '⏱ 6s · sid: 😀abcdef'],
    ['legacy localized wait', '等待 6s'],
  ])('strips a valid compact telemetry footer in the carrier fallback: %s', (_label, footerText) => {
    const card = carrierFallbackCard(footerText);
    expect(extractCardContent(JSON.stringify(card))).toBe('第一段正文');
    expect(parseApiMessage(makeMsg('interactive', card)).content).toBe('第一段正文');
  });

  it.each([
    ['hourglass status word', '⏳ Queued'],
    ['bold hourglass status', '⏳ **Queued**'],
    ['localized status prose', '⏳ 等待执行'],
    ['english status sentence', '⏳ Waiting for a response'],
    ['ordinary hourglass prose', '⏳ please keep this prose'],
    ['duration-like prefix plus prose', '⏳ 6s please keep this prose'],
    ['stopwatch status word', '⏱ Queued'],
    ['stopwatch ordinary prose', '⏱ please keep this prose'],
    // sid 形状但超过生产端 8 UTF-16 单元上限，是正文而非合法短 ID（复审 R4）。
    ['overlong unicode sid prose', '⏱ 6s · sid: 请保留这一整段正文'],
    ['overlong ascii sid', '⏱ 6s · sid: 123456789'],
    ['emoji pushes sid over 8 units', '⏱ 6s · sid: 😀abcdefg'],
    ['sid-only overlong unicode with punctuation', 'sid: 请保留这一整段正文（9 个汉字）'],
    ['standalone overlong unicode sid', 'sid: 请保留这一整段正文'],
    ['delimited text the name sanitizer would rewrite', '\u2063\u2063please *keep* this\u2063\u2063 · ⏱ 6s'],
    ['trailing delimited text the name sanitizer would rewrite', '⏱ 6s · \u2063\u2063please *keep* this\u2063\u2063 · <at id=ou_x></at>'],
    ['trailing open-delimited text the name sanitizer would rewrite', '⏱ 6s · \u2063\u2063please *keep* this'],
    ['duration the footer never writes', '⏱ 90s'],
    ['timing plus prose segment', '⏱ 6s · please keep this prose'],
    ['timing plus prose around a mention', '⏱ 6s · ask <at id=ou_x></at> to confirm'],
    ['timing plus bare name', '⏱ 6s · @someone'],
    ['timings in reverse order', '⏱ 6s · ⏳ 6s'],
    ['sid label with prose', 'sid: abc please keep this prose'],
    ['sid longer than a short ID', '⏱ 6s · sid: abcdefghi'],
    ['sid with Markdown', '⏱ 6s · sid: a[b](c'],
    ['overlong sid before usage-like prose', 'sid: 请保留这一整段正文 · 上下文 待补充'],
    ['sid before prose led by the usage label', 'sid: abc · Context is missing from the report'],
    ['sid before localized prose led by the usage label', 'sid: 会话 · 上下文 3 个问题待修'],
    ['sid before prose led by an arrow', 'sid: 会话 · ↑3 个问题待修'],
    ['sid before a usage value running into prose', 'sid: abc · Context 100/1K is too small'],
    ['usage followed by localized prose', 'sid: a1b2c3d4 · 上下文 150K/200K (75%) · 建议先压缩再继续'],
    ['usage followed by prose', 'sid: a1b2c3d4 · Context 100K · please restart this session'],
    ['usage followed by bold prose', 'sid: a1b2c3d4 · 上下文 100/1K · **重要** 请看'],
    ['usage followed by a bold word', 'sid: a1b2c3d4 · 上下文 100/1K · **重要**'],
    ['usage followed by bold prose after a no-break space', 'sid: a1b2c3d4 · 上下文 100/1K · **重要**\u00a0请看'],
    ['usage followed by bold prose in parentheses', 'sid: a1b2c3d4 · 上下文 100/1K · **重要** (请看)'],
    ['usage and timing followed by prose', 'sid: a1b2c3d4 · 上下文 100/1K · ⏱ 6s · 请看'],
    ['usage segments out of order', 'sid: a1b2c3d4 · 上下文 100/1K · 7d 5% · 5h 18%'],
    ['usage followed by a percentage the footer never writes', 'sid: a1b2c3d4 · 上下文 100/1K · 5h 180%'],
    ['sid and timing on separate lines', 'sid: abc\n· ⏱ 6s'],
    ['sid and mention on separate lines', 'sid: abc\n· <at id=ou_x></at>'],
    ['timing and sid on separate lines', '⏱ 6s ·\nsid: abc'],
    ['sid label and value on separate lines', 'sid:\nabc'],
    ['timing symbol and value on separate lines', '⏱\n6s'],
    ['separator without spaces', 'sid: abc·⏱ 6s'],
    ['timing plus a labelled bare name', '⏱ 6s · 发送给：@Owner'],
    ['sid and usage on separate lines', 'sid: abc\n· 上下文 100/1K'],
    ['sid plus prose segment', 'sid: a1b2c3d4 · please keep this prose · ⏱ 6s'],
    ['name without delimiters', '接口改造 · ⏱ 6s'],
    ['delimited text inside prose', '看 \u2063\u2063接口改造\u2063\u2063 · ⏱ 6s'],
    ['delimited name followed by prose', '\u2063\u2063接口改造\u2063\u2063 please keep this prose'],
    ['body line above a delimited name', '\u2063\u2063接口改造\u2063\u2063 · ⏱ 6s\nplease keep this prose'],
  ])('keeps a symbol-led body paragraph in the carrier fallback: %s', (_label, bodyText) => {
    const card = carrierFallbackCard(bodyText);
    expect(extractCardContent(JSON.stringify(card))).toBe(`第一段正文\n${bodyText}`);
    expect(parseApiMessage(makeMsg('interactive', card)).content).toContain(bodyText);
  });

  // 用真实 card builder 产出完整页脚，再模拟「目的载体是唯一签名证据」的 Format A
  // 单文本平铺，防止手写尾段枚举与生产组合漂移（复审 R2）。
  it.each([
    ['execution timer + recipient', { executionDurationMs: 60_000 }],
    ['wait + execution timer + recipient', { waitingDurationMs: 6_000, executionDurationMs: 60_000 }],
    ['timer + dot/colon sid + recipient', { executionDurationMs: 6_000, shortSessionId: 'abc.def-' }],
    ['timer + unicode sid + recipient', { executionDurationMs: 6_000, shortSessionId: '接口改造-res' }],
    ['timer + emoji sid + recipient', { executionDurationMs: 6_000, shortSessionId: '😀abcdef' }],
    // 会话名内部允许含 "·" / " · "（#5844 用例 接口改造·v2），定界符扫描必须整体消费。
    ['timer + middot session name + recipient', { executionDurationMs: 6_000, shortSessionId: 'a1b2c3d4', sessionName: '接口改造·v2' }],
    ['timer + spaced-middot session name + recipient', { executionDurationMs: 6_000, shortSessionId: 'a1b2c3d4', sessionName: '名称 · 带空格' }],
  ])('builder-generated carrier fallback strips the full compact tail: %s', (_label, timing) => {
    const raw = buildCanonicalFinalReplyCard({
      markdown: '正文内容',
      brand: '',
      recipientOpenId: 'ou_test',
      executionDurationMs: timing.executionDurationMs,
      waitingDurationMs: timing.waitingDurationMs,
      presentation: {
        footerPreferences: { replyFooterCompact: true, replyFooterSession: true },
        shortSessionId: timing.shortSessionId,
        sessionName: timing.sessionName,
      },
    }) as string;
    const marked = JSON.parse(markGroupContextCardPurpose(raw, 'message') as string);
    const footer = marked.body.elements.find((el: any) => el.element_id === 'botmux_reply_footer');
    // 只移除一次独立的四段签名标记，完整保留尾部目的载体，再平铺成单文本段。
    const flattened = footer.content
      .replace(REPLY_CARD_FOOTER_MARKER, '')
      .replace(/<\/?font[^>]*>/g, '');
    const formatA = {
      elements: [
        [{ tag: 'text', text: '正文内容' }],
        [{ tag: 'text', text: flattened }],
      ],
    };
    expect(extractCardContent(JSON.stringify(formatA))).toBe('正文内容');
  });

  it.each([
    ['plain count', { usedTokens: 100 }],
    ['count and window', { usedTokens: 100, windowTokens: 1000 }],
    ['decimal count with percentage', { usedTokens: 67_500, windowTokens: 1_000_000, percentUsed: 7 }],
    ['quota, credits and cost', { usedTokens: 100 }, { quota: { fiveHourPercent: 18, sevenDayPercent: 100 }, credits: 2, cost: { amount: 1234.5, currency: 'usd' as const } }],
    ['tiny cost', { usedTokens: 100 }, { cost: { amount: 0.001, currency: 'cny' as const } }],
    ['backend variant', { usedTokens: 100 }, { modelBackendVariant: 'max' as const }],
    ['selected effort', { usedTokens: 100 }, { reasoningEffortSource: 'selected' as const }],
    ['last-run effort on a display name', { usedTokens: 100 }, { reasoningEffort: 'xhigh', reasoningEffortSource: 'last-execution' as const,
      modelDisplayName: 'Demo Model 4', modelDisplayNameModel: 'demo-model' }],
    // strongRuntimeLabel 会把 [1m] 转义后的右括号移到加粗闭框之外（**name\[1m**\] med），兜底识别仍要认得出。
    ['bracket suffix model', { usedTokens: 100, windowTokens: 1_000_000 }, { model: 'claude-fable-5-1[1m]', reasoningEffort: 'xhigh' }],
  ])('strips a compact footer whose usage follows the leading short ID: %s', (_label, context, extra = {}) => {
    for (const locale of ['zh', 'en'] as const) for (const recipientOpenId of [undefined, 'ou_test']) {
      const card = markGroupContextCardPurpose(buildCanonicalFinalReplyCard({
        markdown: '正文内容', brand: '', locale, recipientOpenId, executionDurationMs: 6000,
        usage: { context, tokens: null, model: 'demo-model', reasoningEffort: 'medium', ...extra },
        presentation: replyFooterPresentation({ replyFooterCompact: true, replyFooterSession: true }, 'a1b2c3d4'),
      }), 'message');
      const line = JSON.parse(card).body.elements.at(-1).content.replace(/<\/?font[^>]*>/g, '').replace(REPLY_CARD_FOOTER_MARKER, '');
      expect(line).toMatch(/^sid: a1b2c3d4 · (?:上下文|Context) /);
      expect(extractCardContent(JSON.stringify({ elements: [[{ tag: 'text', text: '正文内容' }], [{ tag: 'text', text: line }]] }))).toBe('正文内容');
    }
  });

  // Qoder 全档位都要认：auto/ultracode 不在通用档位里，且 ultracode 不能被 ultra 前缀抢先匹配。
  it.each(QODER_REASONING_EFFORTS)('strips a Qoder compact footer effort %s in the unsigned fallback', effort => {
    const card = markGroupContextCardPurpose(buildCanonicalFinalReplyCard({
      markdown: '正文内容', brand: '', locale: 'zh', recipientOpenId: 'ou_test', executionDurationMs: 6000,
      usage: { context: { usedTokens: 100 }, tokens: null, model: 'qoder-model', reasoningEffort: effort as any },
      presentation: replyFooterPresentation({ replyFooterCompact: true, replyFooterSession: true }, 'a1b2c3d4'),
    }), 'message');
    const line = JSON.parse(card).body.elements.find((el: any) => el.element_id === 'botmux_reply_footer').content
      .replace(/<\/?font[^>]*>/g, '').replace(REPLY_CARD_FOOTER_MARKER, '');
    expect(extractCardContent(JSON.stringify({ elements: [[{ tag: 'text', text: '正文内容' }], [{ tag: 'text', text: line }]] }))).toBe('正文内容');
  });

  it.each([
    'sid: a1b2c3d4 · 上下文 100 · **m** auto please review this',
    'sid: a1b2c3d4 · 上下文 100 · **m** ultracode is fast',
  ])('keeps a bold prose segment that only looks like a new effort: %s', line => {
    const card = { elements: [
      [{ tag: 'text', text: '第一段正文' }],
      [{ tag: 'text', text: `${line}${'⁣'.repeat(12)}` }],
    ] };
    expect(extractCardContent(JSON.stringify(card))).toBe(`第一段正文\n${line}`);
  });

  it.each(['\u2063\u2063接口改造\u2063\u2063\n', 'sid: abc\n', '⏱ 6s\n'])('keeps text that puts a structured mention on its own line: %j', text => {
    const card = { elements: [[{ tag: 'text', text: '第一段正文' }],
      [{ tag: 'text', text }, { tag: 'at', user_id: 'ou_x', user_name: 'Owner' }, { tag: 'text', text: '\u2063'.repeat(13) }]] };
    expect(extractCardContent(JSON.stringify(card))).toContain('@Owner');
  });

  it('keeps a compact footer whose usage carries a custom extension segment', () => {
    const card = markGroupContextCardPurpose(buildCanonicalFinalReplyCard({
      markdown: '正文内容', brand: '', locale: 'zh',
      usage: { context: { usedTokens: 100 }, tokens: null, extensionSegments: ['自定义一段'] },
      presentation: replyFooterPresentation({ replyFooterCompact: true, replyFooterSession: true }, 'a1b2c3d4'),
    }), 'message');
    const signed = JSON.parse(card).body.elements.at(-1).content.replace(/<\/?font[^>]*>/g, '');
    const read = (line: string) => extractCardContent(JSON.stringify({ elements: [[{ tag: 'text', text: '正文内容' }], [{ tag: 'text', text: line }]] }));
    expect(read(signed)).toBe('正文内容');
    expect(read(signed.replace(REPLY_CARD_FOOTER_MARKER, ''))).toBe('正文内容\nsid: a1b2c3d4 · 上下文 100 · 自定义一段');
  });

  describe('carrier fallback for footers produced by the real card builder', () => {
    type FooterCase = { sessionId?: string; name?: string; compact?: boolean; usage?: boolean; to?: boolean; waiting?: number; execution?: number };
    const NAME = '接口 改造 · v2';
    /** Footer text after stamping, flattened to one line as Format A does. */
    const footerLine = (c: FooterCase): string => {
      const card = buildCanonicalFinalReplyCard({
        markdown: '正文内容', brand: '', locale: 'zh', recipientOpenId: c.to === false ? undefined : 'ou_test',
        ...(c.usage ? { usage: { context: null, tokens: null, model: 'demo-model', reasoningEffort: 'medium' } } : {}),
        presentation: {
          ...replyFooterPresentation({ replyFooterCompact: c.compact !== false, replyFooterSession: !!c.sessionId }, c.sessionId, c.name),
          timing: { executionDurationMs: c.execution, waitingDurationMs: c.waiting },
        },
      });
      const footer = JSON.parse(markGroupContextCardPurpose(card, 'message')).body.elements
        .find((el: any) => el.element_id === 'botmux_reply_footer');
      return footer.content.replace(/<\/?font[^>]*>/g, '');
    };
    const flatten = (line: string) => ({ elements: [[{ tag: 'text', text: '正文内容' }], [{ tag: 'text', text: line }]] });
    /** Mentions as structured nodes, the other shape Format A uses. */
    const flattenWithAtNodes = (line: string) => ({ elements: [[{ tag: 'text', text: '正文内容' }],
      line.split(/(<at id=ou_test><\/at>)/).filter(Boolean).map(part => part.startsWith('<at')
        ? { tag: 'at', user_id: 'ou_test', user_name: 'Owner' } : { tag: 'text', text: part })] });

    it.each<[string, FooterCase]>([
      ['execution + recipient', { execution: 60_000 }],
      ['waiting + execution + recipient', { waiting: 6000, execution: 60_000 }],
      ['waiting only + recipient', { waiting: 6000 }],
      ...['a1b2c3d4', 'abc.def-', 'abc:def-', '接口改造-res', '😀abcdef'].flatMap((sessionId): Array<[string, FooterCase]> => [
        [`short ID ${sessionId}`, { sessionId, execution: 6000, to: false }],
        [`short ID ${sessionId} + recipient`, { sessionId, waiting: 6000, execution: 6000 }],
      ]),
      ['short ID only', { sessionId: 'abc.def-', to: false }],
      ['session name + timing', { sessionId: 'a1b2c3d4', name: NAME, execution: 6000, to: false }],
      ['session name + timing + recipient', { sessionId: 'a1b2c3d4', name: NAME, waiting: 6000, execution: 6000 }],
      ['session name + model + timing + recipient', { sessionId: 'a1b2c3d4', name: NAME, usage: true, waiting: 6000, execution: 6000 }],
      ['session name only', { sessionId: 'a1b2c3d4', name: NAME, to: false }],
    ])('strips %s', (_label, c) => {
      const signed = footerLine(c);
      const unsigned = signed.replace(REPLY_CARD_FOOTER_MARKER, '');
      expect(unsigned).not.toMatch(/(?<!\u2063)\u2063{4}(?!\u2063)/);
      for (const line of [signed, unsigned]) {
        for (const card of [flatten(line), flattenWithAtNodes(line)]) {
          expect(extractCardContent(JSON.stringify(card))).toBe('正文内容');
        }
      }
      if (c.to !== false) {
        expect(isFooterOnlyBotCardMention({ msg_type: 'interactive', content: JSON.stringify(flatten(unsigned)) })).toBe(true);
        expect(isFooterOnlyBotCardMention({ msg_type: 'interactive', content: JSON.stringify(flattenWithAtNodes(unsigned)) })).toBe(true);
      }
    });

    it.each(['⏱ 1m · 发送给：<at id=ou_test></at>', '⏳ 6s · sid: abc.def- · Sent to: <at id=ou_test></at>', '⏳ 6s · ⏱ 1m · Sent to: <at id=ou_test></at> <at id=ou_other></at>',
      `⏱ 6s · \u2063\u2063${NAME}\u2063\u2063 · <at id=ou_test></at>`,
      // 早先的卡片名字在末尾时，右定界符和用途标记连在一起被剥掉，只剩左定界符。
      `⏱ 6s · \u2063\u2063${NAME}`])('strips labelled recipients and the earlier segment order: %s', line => {
      expect(extractCardContent(JSON.stringify(carrierFallbackCard(line)))).toBe('第一段正文');
    });
  });

  it('still strips a genuine signed footer even when followed by a split trailing purpose carrier (#5724)', () => {
    const card = {
      elements: [
        [{ tag: 'text', text: '正文内容' }],
        [
          { tag: 'text', text: `Acme ·${REPLY_CARD_FOOTER_MARKER} 发送给：` },
          { tag: 'at', user_name: 'Owner' },
          { tag: 'text', text: '\u2063'.repeat(7) },
          { tag: 'text', text: '\u2063'.repeat(6) },
        ],
      ],
    };

    expect(parseApiMessage(makeMsg('interactive', card)).content).toBe('正文内容');
    expect(isFooterOnlyBotCardMention({
      message_type: 'interactive',
      content: JSON.stringify(card),
      mentions: [{ key: '@_user_1' }],
    })).toBe(true);
  });

  it.each([
    ['unsplit (13)', [13]],
    ['7+6', [7, 6]],
    ['4+9', [4, 9]],
    ['6+4+3', [6, 4, 3]],
  ])('keeps stripping real default-brand footer whose purpose carrier is split (%s) (#5724)', (_label, chunks) => {
    const marked = JSON.parse(markGroupContextCardPurpose(
      buildCanonicalFinalReplyCard({ markdown: '正文内容' }),
      'message',
    ));
    const footerEl = marked.body.elements.find((el: any) => el.element_id === 'botmux_reply_footer');
    const rawFooter = (footerEl.content as string).replace(/<\/?font[^>]*>/g, '');
    const prefix = rawFooter.replace(/\u2063+$/, '');
    const carrierLen = rawFooter.length - prefix.length;
    expect(carrierLen).toBe(13);

    // Both B→A simplified Markdown text shape and structured Format A link node shape.
    const simplifiedCard = {
      elements: [
        [{ tag: 'text', text: '正文内容' }],
        [
          { tag: 'text', text: `${prefix}${'\u2063'.repeat(chunks[0]!)}` },
          ...chunks.slice(1).map(n => ({ tag: 'text', text: '\u2063'.repeat(n) })),
        ],
      ],
    };
    expect(extractCardContent(JSON.stringify(simplifiedCard))).toBe('正文内容');
    expect(parseApiMessage(makeMsg('interactive', simplifiedCard)).content).toBe('正文内容');

    const linkCard = {
      elements: [
        [{ tag: 'text', text: '正文内容' }],
        [
          { tag: 'a', text: 'botmux', href: 'https://github.com/deepcoldy/botmux' },
          ...chunks.map(n => ({ tag: 'text', text: '\u2063'.repeat(n) })),
        ],
      ],
    };
    expect(extractCardContent(JSON.stringify(linkCard))).toBe('正文内容');
    expect(parseApiMessage(makeMsg('interactive', linkCard)).content).toBe('正文内容');
  });

  it.each([
    ['unsplit (13)', [13]],
    ['7+6', [7, 6]],
    ['4+3+3+3', [4, 3, 3, 3]],
  ])('keeps stripping brand-empty recipient-only footer whose purpose carrier is split (%s) (#5724)', (_label, chunks) => {
    const marked = JSON.parse(markGroupContextCardPurpose(
      buildCanonicalFinalReplyCard({ markdown: '正文内容', brand: '', recipientOpenId: 'ou_owner', locale: 'zh' }),
      'message',
    ));
    const footerEl = marked.body.elements.find((el: any) => el.element_id === 'botmux_reply_footer');
    const rawFooter = (footerEl.content as string).replace(/<\/?font[^>]*>/g, '');
    const prefix = rawFooter.replace(/\u2063+$/, '');
    expect(rawFooter.length - prefix.length).toBe(13);

    // B→A simplified text shape (`发送给：<at id=ou_owner></at>` + split carrier)
    const simplifiedCard = {
      elements: [
        [{ tag: 'text', text: '正文内容' }],
        [
          { tag: 'text', text: `${prefix}${'\u2063'.repeat(chunks[0]!)}` },
          ...chunks.slice(1).map(n => ({ tag: 'text', text: '\u2063'.repeat(n) })),
        ],
      ],
    };
    expect(extractCardContent(JSON.stringify(simplifiedCard))).toBe('正文内容');

    // Structured Format A `at` node shape (`发送给：` + `{tag:'at'}` + split carrier)
    const structuredCard = {
      elements: [
        [{ tag: 'text', text: '正文内容' }],
        [
          { tag: 'text', text: '发送给：' },
          { tag: 'at', user_id: 'ou_owner', user_name: 'Owner' },
          ...chunks.map(n => ({ tag: 'text', text: '\u2063'.repeat(n) })),
        ],
      ],
    };
    expect(extractCardContent(JSON.stringify(structuredCard))).toBe('正文内容');
    expect(parseApiMessage(makeMsg('interactive', structuredCard)).content).toBe('正文内容');
    expect(isFooterOnlyBotCardMention({
      message_type: 'interactive',
      content: JSON.stringify(structuredCard),
      mentions: [{ key: '@_user_1' }],
    })).toBe(true);
  });

  it.each(['Acme', '自定义品牌'])('strips a custom-brand purpose footer without exposing the brand: %s', brand => {
    const marked = JSON.parse(markGroupContextCardPurpose(
      buildCanonicalFinalReplyCard({ markdown: '正文内容', brand, locale: 'zh' }), 'message',
    ));
    const footer = marked.body.elements.find((el: any) => el.element_id === 'botmux_reply_footer');
    const plain = (footer.content as string).replace(/<\/?font[^>]*>/g, '');
    const prefix = plain.replace(/\u2063+$/, '');
    for (const chunks of [[13], [7, 6], [4, 9], [6, 4, 3], Array(13).fill(1)]) {
      const card = { elements: [
        [{ tag: 'text', text: '正文内容' }],
        [
          { tag: 'text', text: prefix + '\u2063'.repeat(chunks[0]) },
          ...chunks.slice(1).map(length => ({ tag: 'text', text: '\u2063'.repeat(length) })),
        ],
      ] };
      expect(extractCardContent(JSON.stringify(card))).toBe('正文内容');
      expect(parseApiMessage(makeMsg('interactive', card)).content).toBe('正文内容');
    }
  });

  it('preserves ordinary body ending with a separator dot when a purpose carrier is split (#5724)', () => {
    // A bare trailing `·` is not a footer signature: body prose and list items
    // can end with it. The legacy separator heuristic must not drop the whole
    // paragraph just because a carrier is present.
    for (const prefix of ['末段正文 ·', '列表项 ·', 'Acme ·']) {
      for (const chunks of [[13], [7, 6], [4, 9], [1, 12], [12, 1], Array(13).fill(1)]) {
        for (const attachFirst of [false, true]) {
          const first = attachFirst ? chunks[0] : 0;
          const rest = attachFirst ? chunks.slice(1) : chunks;
          const card = { elements: [
            [{ tag: 'text', text: '第一段正文' }],
            [
              { tag: 'text', text: `${prefix}${'\u2063'.repeat(first)}` },
              ...rest.map(length => ({ tag: 'text', text: '\u2063'.repeat(length) })),
            ],
          ] };
          expect(extractCardContent(JSON.stringify(card))).toBe(`第一段正文\n${prefix}`);
          expect(parseApiMessage(makeMsg('interactive', card)).content).toBe(`第一段正文\n${prefix}`);
        }
      }
    }
  });

  it('still strips a legacy custom-brand recipient footer with a split middle carrier', () => {
    // The safe separator case keeps the recipient label + mention markup, which
    // distinguishes a real footer from body prose ending in `·`. Carrier pieces
    // stay contiguous across node boundaries, with the recipient suffix last.
    for (const chunks of [[13], [7, 6], [1, 12], [12, 1], Array(13).fill(1)]) {
      for (const attachFirst of [false, true]) {
        const first = attachFirst ? chunks[0] : 0;
        const rest = attachFirst ? chunks.slice(1) : chunks;
        const card = { elements: [
          [{ tag: 'text', text: '正文内容' }],
          [
            { tag: 'text', text: `Acme ·${'\u2063'.repeat(first)}` },
            ...rest.map(length => ({ tag: 'text', text: '\u2063'.repeat(length) })),
            { tag: 'text', text: ' 发送给：<at id=ou_owner></at>' },
          ],
        ] };
        expect(extractCardContent(JSON.stringify(card))).toBe('正文内容');
      }
    }
  });

  it('strips legacy default-brand recipient footers with a split middle purpose carrier', () => {
    const original = buildReplyCardFooter({ recipientOpenIds: ['ou_owner'], locale: 'zh' })!.content
      .replace(/<\/?font[^>]*>/g, '');
    const legacy = original.replace(REPLY_CARD_FOOTER_MARKER, '\u2063'.repeat(13));
    expect(legacy).toBe('[botmux](https://github.com/deepcoldy/botmux) ·\u2063\u2063\u2063\u2063\u2063\u2063\u2063\u2063\u2063\u2063\u2063\u2063\u2063 发送给：<at id=ou_owner></at>');
    const partitions = [[13], [7, 6], [4, 9], [1, 12], [12, 1], [2, 11], [11, 2], Array(13).fill(1)];
    for (const chunks of partitions) {
      for (const attachFirst of [false, true]) {
        const first = attachFirst ? chunks[0] : 0;
        const rest = attachFirst ? chunks.slice(1) : chunks;
        const card = { elements: [
          [{ tag: 'text', text: '正文内容' }],
          [
            { tag: 'a', text: 'botmux', href: 'https://github.com/deepcoldy/botmux' },
            { tag: 'text', text: ` ·${'\u2063'.repeat(first)}` },
            ...rest.map(length => ({ tag: 'text', text: '\u2063'.repeat(length) })),
            { tag: 'text', text: ' 发送给：' },
            { tag: 'at', user_id: 'ou_owner', user_name: 'Owner' },
          ],
        ] };
        expect(extractCardContent(JSON.stringify(card))).toBe('正文内容');
        expect(isFooterOnlyBotCardMention({
          message_type: 'interactive', content: JSON.stringify(card), mentions: [{ key: '@_user_1' }],
        })).toBe(true);
      }
    }
  });

  it.each([
    ['default brand', {}],
    ['empty brand', { brand: '' }],
    ['custom brand', { brand: 'Acme' }],
  ])('keeps footer-only mention routing for a real stamped %s recipient footer, unsplit and split carrier', (_label, brandOpts) => {
    // Derive the footer markdown from the REAL producer, then convert it to
    // structured Format A nodes the way B→A flattening does (link/at become
    // nodes; the purpose carrier is split into the requested chunks). The
    // unsplit [13] carrier is a single node and previously inflated markerCount
    // past the multi-marker fail-open threshold.
    const stamped = JSON.parse(markGroupContextCardPurpose(
      buildCanonicalFinalReplyCard({ markdown: '正文内容', recipientOpenId: 'ou_owner', locale: 'zh', ...brandOpts }),
      'message',
    ));
    const footer = stamped.body.elements.find((el: any) => el.element_id === 'botmux_reply_footer');
    const markdown = String(footer.content).replace(/<\/?font[^>]*>/g, '');
    const tokenRe = /(\[([^\]]+)\]\(([^)]+)\))|(<at\b[^>]*>(?:<\/at>)?)|(\u2063{12,17})/g;
    const tokenize = (chunks: number[]): any[] => {
      tokenRe.lastIndex = 0;
      const nodes: any[] = [];
      let last = 0;
      let m: RegExpExecArray | null;
      while ((m = tokenRe.exec(markdown))) {
        if (m.index > last) nodes.push({ tag: 'text', text: markdown.slice(last, m.index) });
        if (m[1]) nodes.push({ tag: 'a', text: m[2], href: m[3] });
        else if (m[4]) nodes.push({ tag: 'at', user_id: 'ou_owner', user_name: 'Owner' });
        else if (m[5]) for (const n of chunks) nodes.push({ tag: 'text', text: '\u2063'.repeat(n) });
        last = tokenRe.lastIndex;
      }
      if (last < markdown.length) nodes.push({ tag: 'text', text: markdown.slice(last) });
      return nodes;
    };
    for (const chunks of [[13], [7, 6], [4, 9], [1, 12], Array(13).fill(1)]) {
      const card = { elements: [[{ tag: 'text', text: '正文内容' }], tokenize(chunks)] };
      const json = JSON.stringify(card);
      expect(extractCardContent(json)).toBe('正文内容');
      expect(isFooterOnlyBotCardMention({
        message_type: 'interactive', content: json, mentions: [{ key: '@_user_1' }],
      })).toBe(true);
    }
  });

  it('preserves final paragraph body when an unsplit single-node purpose carrier lands on a no-footer multi-paragraph card (#5724)', () => {
    const card = {
      elements: [
        [{ tag: 'text', text: '第一段正文' }],
        [{ tag: 'text', text: `末段正文${'\u2063'.repeat(13)}` }],
      ],
    };
    expect(extractCardContent(JSON.stringify(card))).toBe('第一段正文\n末段正文');
    expect(parseApiMessage(makeMsg('interactive', card)).content).toBe('第一段正文\n末段正文');
  });

  it('keeps multi-marker fail-open when a paragraph contains two genuine 4-char signatures (#5724)', () => {
    const card = {
      elements: [
        [
          { tag: 'text', text: `段首${REPLY_CARD_FOOTER_MARKER}中段` },
          { tag: 'text', text: `${REPLY_CARD_FOOTER_MARKER}尾部` },
          { tag: 'at', user_id: 'ou_bot_scoped', user_name: 'Bot' },
        ],
      ],
    };
    expect(isFooterOnlyBotCardMention({
      message_type: 'interactive',
      content: JSON.stringify(card),
      mentions: [{ key: '@_user_1' }],
    })).toBe(false);
  });

  it('keeps stripping a signed Format A footer after guarding trailing purpose carriers', () => {
    const card = {
      elements: [
        [{ tag: 'text', text: '第一段正文' }],
        [{ tag: 'text', text: '末段正文' }],
        [
          { tag: 'text', text: `Acme ·${REPLY_CARD_FOOTER_MARKER} 发送给：` },
          { tag: 'at', user_name: 'Owner' },
        ],
      ],
    };

    expect(parseApiMessage(makeMsg('interactive', card)).content).toBe('第一段正文\n末段正文');
  });

  it('strips a signed footer whose four-character marker is split across text nodes', () => {
    const card = {
      elements: [
        [{ tag: 'text', text: '正文' }],
        [
          { tag: 'text', text: 'Acme ·' },
          ...[...REPLY_CARD_FOOTER_MARKER].map(text => ({ tag: 'text', text })),
          { tag: 'text', text: ' 发送给：' },
          { tag: 'at', user_name: 'Owner' },
        ],
      ],
    };

    expect(parseApiMessage(makeMsg('interactive', card)).content).toBe('正文');
  });

  it('keeps Format A body text containing only one U+2063 separator', () => {
    const card = {
      elements: [[
        { tag: 'text', text: '正文 a\u2063b' },
        { tag: 'text', text: ' 后续正文' },
      ]],
    };

    expect(parseApiMessage(makeMsg('interactive', card)).content).toBe(
      '正文 a\u2063b 后续正文',
    );
  });

  it('drops a brand-disabled recipient-only footer without requiring a visible separator', () => {
    const footer = buildReplyCardFooter({
      brand: '',
      recipientOpenIds: ['ou_owner'],
    })!;
    expect(footer.content).not.toContain('·');

    const card = {
      body: { elements: [
        { tag: 'markdown', content: '正文内容' },
        { tag: 'hr' },
        footer.element,
      ] },
    };
    expect(parseApiMessage(makeMsg('interactive', card)).content).toBe('正文内容');
  });

  it.each([
    { name: 'without text_size', textSize: undefined },
    { name: 'with Card 2.0 notation', textSize: 'notation' },
    { name: 'with legacy notation_small_v2', textSize: 'notation_small_v2' },
  ])('drops a schema 2.0 footer $name when it carries the exact split-font marker', ({ textSize }) => {
    const card = {
      schema: '2.0',
      body: { elements: [
        { tag: 'markdown', content: '/repo /data00/home/chenjihong.daryl/botmux/.worktree/peer-bot-repo-permission' },
        { tag: 'hr' },
        {
          element_id: 'botmux_reply_footer',
          tag: 'markdown',
          ...(textSize === undefined ? {} : { text_size: textSize }),
          content: '[botmux](https://github.com/deepcoldy/botmux)'
            + "<font color='grey'> </font>"
            + '[·](https://github.com/deepcoldy/bot%6Dux#reply-card-footer-v1)'
            + "<font color='grey'> 发送给：</font><at id=ou_owner></at>",
        },
      ] },
    };

    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toBe('/repo /data00/home/chenjihong.daryl/botmux/.worktree/peer-bot-repo-permission');
  });

  it.each([
    {
      name: 'wrong marker text',
      footer: {
        element_id: 'botmux_reply_footer',
        tag: 'markdown',
        text_size: 'notation',
        content: '[footer spec](https://github.com/deepcoldy/bot%6Dux#reply-card-footer-v1)',
      },
      expected: 'footer spec',
    },
    {
      name: 'wrong marker URL',
      footer: {
        element_id: 'botmux_reply_footer',
        tag: 'markdown',
        content: '[·](https://github.com/deepcoldy/bot%6Dux#reply-card-footer-v1-guide)',
      },
      expected: 'reply-card-footer-v1-guide',
    },
    {
      name: 'unexpected text_size',
      footer: {
        element_id: 'botmux_reply_footer',
        tag: 'markdown',
        text_size: 'normal_v2',
        content: '[·](https://github.com/deepcoldy/bot%6Dux#reply-card-footer-v1)',
      },
      expected: 'reply-card-footer-v1',
    },
  ])('keeps a schema 2.0 element-id collision with $name', ({ footer, expected }) => {
    const card = {
      schema: '2.0',
      body: { elements: [
        { tag: 'markdown', content: '正文内容' },
        footer,
      ] },
    };

    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('正文内容');
    expect(result.content).toContain(expected);
  });

  it('drops a footer carrying the complete Botmux structural signature', () => {
    const footer = buildReplyCardFooter({
      brand: 'Acme',
      recipientOpenIds: ['ou_owner'],
    })!;
    const card = {
      body: { elements: [
        { tag: 'markdown', content: '正文内容' },
        { tag: 'hr' },
        footer.element,
      ] },
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('正文内容');
    expect(result.content).not.toContain('Acme');
    expect(result.content).not.toContain('发送给');
  });

  it('keeps third-party body content that only collides with the public element id', () => {
    const card = {
      body: { elements: [{
        tag: 'markdown',
        element_id: 'botmux_reply_footer',
        content: '这是第三方卡片正文',
      }] },
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('这是第三方卡片正文');
  });

  it('drops a custom-brand grey footer carrying the stable separator marker', () => {
    const card = {
      body: { elements: [
        { tag: 'markdown', content: '正文内容' },
        { tag: 'hr' },
        { tag: 'markdown', text_size: 'notation_small_v2',
          content: "<font color='grey'>[Acme](https://acme.test) "
            + '[·](https://github.com/deepcoldy/bot%6Dux#reply-card-footer-v1) '
            + '发送给：<at id=ou_owner></at></font>' },
      ] },
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('正文内容');
    expect(result.content).not.toContain('Acme');
    expect(result.content).not.toContain('发送给');
  });

  it('keeps a third-party grey notation element without a Botmux id or marker', () => {
    const card = {
      body: { elements: [
        { tag: 'markdown', content: '正文内容' },
        { tag: 'hr' },
        {
          tag: 'markdown',
          text_size: 'notation_small_v2',
          content: "<font color='grey'>报警来源：第三方监控系统</font>",
        },
      ] },
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('正文内容');
    expect(result.content).toContain('报警来源：第三方监控系统');
  });

  it('drops the canonical footer nested beside a voice button', () => {
    const footer = buildReplyCardFooter({
      brand: 'Acme',
      recipientOpenIds: ['ou_owner'],
      locale: 'en',
    })!;
    const card = {
      body: { elements: [
        { tag: 'markdown', content: 'body' },
        { tag: 'hr' },
        {
          tag: 'column_set',
          columns: [
            { tag: 'column', elements: [footer.element] },
            {
              tag: 'column',
              elements: [{
                tag: 'button',
                text: { tag: 'plain_text', content: 'Voice summary' },
              }],
            },
          ],
        },
      ] },
    };

    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('body');
    expect(result.content).toContain('[Voice summary]');
    expect(result.content).not.toContain('Acme');
    expect(result.content).not.toContain('Sent to');
  });

  it('keeps a small-text element that is NOT a grey footer (foreign card content survives)', () => {
    // notation_small_v2 alone is not enough — the botmux footer is always grey.
    // A foreign card's small note without grey font must not be dropped.
    const card = {
      body: { elements: [
        { tag: 'markdown', text_size: 'notation_small_v2', content: '报警时间 17:45' },
      ] },
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('报警时间 17:45');
  });
});

// ─── botmux internal callback buttons are stripped from flattened text ────

describe('botmux internal callback buttons (🔊 语音总结 …) dropped from prompt', () => {
  // botmux reply/session cards carry callback buttons whose only affordance is
  // a callback into the sender bot's daemon. Flattening them as `[🔊 语音总结]`
  // leaks unusable chrome into peer bots' prompts (history / cross-bot relay /
  // quote) — the receiving bot can never click them. They are identified
  // structurally by `value.action` from botmux's internal vocabulary + no
  // jump URL; third-party and valueless buttons stay.
  it('Format B: drops the production voice-summary button (column_set + behaviors callback), keeps the reply body', () => {
    // Exact shape the cli.ts reply path builds: the button lives inside a
    // column_set's auto-width column and carries its action under
    // behaviors:[{type:'callback', value}] — NOT top-level value.
    const card = {
      body: { elements: [
        { tag: 'markdown', content: '这是机器人的回复内容' },
        { tag: 'hr' },
        { tag: 'column_set', flex_mode: 'none', columns: [
          { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center',
            elements: [{ tag: 'markdown', text_size: 'notation', content: ' ' }] },
          { tag: 'column', width: 'auto', vertical_align: 'center', elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: '🔊 语音总结' },
            type: 'default',
            behaviors: [{
              type: 'callback',
              value: { action: 'voice_summary', session_id: 's1', root_id: 'om_1', lark_app_id: 'cli_a1', chat_id: 'oc_1' },
            }],
          }] },
        ] },
      ] },
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('这是机器人的回复内容');
    expect(result.content).not.toContain('语音总结');
  });

  it('Format B: drops session-card controls (关闭会话/重启), keeps third-party callbacks', () => {
    const card = {
      body: { elements: [
        { tag: 'action', actions: [
          { tag: 'button', text: { tag: 'plain_text', content: '❌ 关闭会话' },
            value: { action: 'close', session_id: 's1' } },
          { tag: 'button', text: { tag: 'plain_text', content: '🔄 重启' },
            value: { action: 'restart', session_id: 's1' } },
          // Third-party card button with its own callback vocabulary — kept.
          { tag: 'button', text: { tag: 'plain_text', content: '确认' },
            value: { action: 'ack_alarm', rule_id: 'r1' } },
          // Button with no value at all — always kept.
          { tag: 'button', text: { tag: 'plain_text', content: '🖥️ 打开终端' } },
        ] },
      ] },
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).not.toContain('关闭会话');
    expect(result.content).not.toContain('重启');
    expect(result.content).toContain('[确认]');
    expect(result.content).toContain('[🖥️ 打开终端]');
  });

  it('drops the CLI runtime upgrade owner button on unstamped legacy cards', () => {
    const card = {
      body: { elements: [
        { tag: 'markdown', content: 'Codex 0.177.1 可用' },
        { tag: 'action', actions: [
          { tag: 'button', text: { tag: 'plain_text', content: '一键更新' },
            value: { action: 'cli_runtime_upgrade_run', nonce: 'abc' } },
          { tag: 'button', text: { tag: 'plain_text', content: '外部按钮' },
            value: { action: 'third_party_action' } },
        ] },
      ] },
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('Codex 0.177.1 可用');
    expect(result.content).not.toContain('一键更新');
    expect(result.content).toContain('[外部按钮]');
  });

  it('Format B: real buildReplyCardFooter + real voice button — neither chrome leaks', () => {
    // End-to-end sanity with the REAL builders: footer signature strip (master)
    // and callback-button strip (this change) must jointly leave only the body.
    const footer = buildReplyCardFooter({ recipientOpenIds: ['ou_55cda5a6c00f49eef42043a7746499b4'] })!;
    const card = {
      body: { elements: [
        { tag: 'markdown', content: '修复已完成，详见上面。' },
        { tag: 'hr' },
        { tag: 'column_set', flex_mode: 'none', columns: [
          { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center',
            elements: [footer.element] },
          { tag: 'column', width: 'auto', vertical_align: 'center', elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: '🔊 语音总结' },
            type: 'default',
            behaviors: [{
              type: 'callback',
              value: { action: 'voice_summary', session_id: 's1', root_id: 'om_1', lark_app_id: 'cli_a1', chat_id: 'oc_1' },
            }],
          }] },
        ] },
      ] },
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('修复已完成，详见上面。');
    expect(result.content).not.toContain('语音总结');
    expect(result.content).not.toContain('发送给');
    expect(result.content).not.toContain('botmux');
  });

  it('Format B: a jump-URL button is kept even under a botmux action name', () => {
    // A real link always wins over the cleanup heuristic — the open_url
    // behavior means the reader can actually follow it.
    const card = {
      body: { elements: [
        { tag: 'button', text: { tag: 'plain_text', content: '分析报告' },
          value: { action: 'voice_summary', session_id: 's1' },
          behaviors: [{ type: 'open_url', default_url: 'https://example.com/report' }] },
      ] },
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('[分析报告](https://example.com/report)');
  });

  it('Format A: drops the voice-summary button while keeping bare buttons', () => {
    // Format A is the API simplified list view; nodes keep `value` when the
    // card supplies it, so the same structural filter applies.
    const card = {
      title: '回复',
      elements: [[
        { tag: 'text', text: '回复正文' },
        { tag: 'button', text: '🔊 语音总结',
          value: { action: 'voice_summary', session_id: 's1' } },
        { tag: 'button', text: 'Option A', type: 'primary' },
      ]],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toContain('回复正文');
    expect(result.content).not.toContain('语音总结');
    expect(result.content).toContain('[Option A]');
  });

  it('marker path: a stamped button is dropped even with an UNKNOWN action (future-proof)', () => {
    // The egress stamp (`__bm_cb`) is the long-term contract: a future botmux
    // button with an action the legacy wordlist has never heard of must still
    // be stripped, WITHOUT anyone updating the wordlist.
    const card = {
      body: { elements: [
        { tag: 'button', text: { tag: 'plain_text', content: '🆕 未来按钮' },
          value: { action: 'some_future_action', __bm_cb: 1 } },
      ] },
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).not.toContain('未来按钮');
  });

  it('real streaming card with the key grid open: the keys toggle, key grid and 更多操作 panel do not leak unstamped', () => {
    const card = buildStreamingCard(
      'sid-1', 'om-1', 'https://term.example/t', 'title', 'screen text', 'working',
      'claude-code', 'screenshot', 'nonce-1', undefined, false, false, 'zh', undefined,
      undefined, true, undefined, undefined, undefined, undefined, undefined,
      [], false, undefined, true,
      undefined, true, undefined, false,
    );
    expect(card).toContain('"toggle_keys_panel"');
    expect(card).toContain('"term_action"');
    expect(card).toContain('"collapsible_panel"');
    expect(card).toContain('"pin_more_actions"');
    expect(card).toContain('为所有人固定展开');
    const result = parseApiMessage(makeMsg('interactive', card));
    // 流式状态卡的终端按钮使用精简文案 card.btn.terminal（🖥️ 终端），链接仍保留。
    expect(result.content).toContain('[🖥️ 终端](https://term.example/t)');
    expect(result.content).not.toContain('终端按键');
    for (const key of ['×', '^C', '⇥', '␣', '↵', '←', '↑', '↓', '→', '▲', '▼']) {
      expect(result.content).not.toContain(`[${key}]`);
    }
    expect(card).toContain('隐藏输出');
    expect(result.content).not.toContain('隐藏输出');
    expect(result.content).not.toContain('导出文字');
    // The pin control is a botmux callback: unstamped legacy cards must not
    // flatten its label into the prompt another bot reads.
    expect(result.content).not.toContain('为所有人固定展开');
  });

  it('roundtrip: every callback button in a real egress-stamped card vanishes, jump URL stays', () => {
    // Full pipeline: stampBotmuxCallbackMarkers (what client.ts applies on
    // send/reply/ephemeral/update) → parseApiMessage (what the peer bot sees).
    // A custom-brand bot with a session card and a voice-reply card must leak
    // zero callback chrome while its genuine jump button survives.
    const sessionCard = JSON.stringify({
      body: { elements: [
        { tag: 'markdown', content: '会话正文' },
        { tag: 'action', actions: [
          { tag: 'button', text: { tag: 'plain_text', content: '❌ 关闭会话' },
            type: 'danger', value: { action: 'close', session_id: 's1' } },
          { tag: 'button', text: { tag: 'plain_text', content: '🆕 某未来功能' },
            value: { action: 'totally_new_action', session_id: 's1' } },
          { tag: 'button', text: { tag: 'plain_text', content: '📄 打开报告' },
            behaviors: [{ type: 'open_url', default_url: 'https://example.com/report' }] },
        ] },
      ] },
    });
    const stamped = stampBotmuxCallbackMarkers(sessionCard);
    const result = parseApiMessage(makeMsg('interactive', stamped));
    expect(result.content).toContain('会话正文');
    expect(result.content).not.toContain('关闭会话');
    expect(result.content).not.toContain('某未来功能');   // unknown action — marker wins
    expect(result.content).toContain('[📄 打开报告](https://example.com/report)');
    // sanity: the stamp actually fired (not passing by accident)
    expect(stamped).toContain('__bm_cb');
  });
});

// ─── stampBotmuxCallbackMarkers: egress stamp unit behavior ───────────────

describe('stampBotmuxCallbackMarkers (egress choke-point stamp)', () => {
  it('stamps legacy top-level value and v2 behaviors callback, skips jump buttons', () => {
    const card = JSON.stringify({
      body: { elements: [
        { tag: 'button', text: { tag: 'plain_text', content: 'A' }, value: { action: 'close', session_id: 's' } },
        { tag: 'button', text: { tag: 'plain_text', content: 'B' },
          behaviors: [{ type: 'callback', value: { action: 'voice_summary' } }] },
        { tag: 'button', text: { tag: 'plain_text', content: 'C' }, value: { action: 'cfg' },
          behaviors: [{ type: 'open_url', default_url: 'https://example.com' }] },
      ] },
    });
    const out = JSON.parse(stampBotmuxCallbackMarkers(card));
    const [a, b, c] = out.body.elements;
    expect(a.value[BOTMUX_CALLBACK_MARKER_KEY]).toBe(1);
    expect(b.behaviors[0].value[BOTMUX_CALLBACK_MARKER_KEY]).toBe(1);
    // jump button untouched: its value must stay marker-free
    expect(c.value[BOTMUX_CALLBACK_MARKER_KEY]).toBeUndefined();
    expect(hasBotmuxCallbackMarker(a)).toBe(true);
    expect(hasBotmuxCallbackMarker(b)).toBe(true);
    expect(hasBotmuxCallbackMarker(c)).toBe(false);
  });

  it('reaches buttons nested in column_set / i18n sections', () => {
    const card = JSON.stringify({
      body: { elements: [{ tag: 'column_set', columns: [
        { tag: 'column', elements: [{ tag: 'button', text: { tag: 'plain_text', content: 'X' },
          behaviors: [{ type: 'callback', value: { action: 'voice_summary' } }] }] },
      ] }] },
      i18n_elements: { zh_cn: [{ tag: 'button', text: { tag: 'plain_text', content: 'Y' }, value: { action: 'close' } }] },
    });
    const out = JSON.parse(stampBotmuxCallbackMarkers(card));
    const nested = out.body.elements[0].columns[0].elements[0];
    expect(nested.behaviors[0].value[BOTMUX_CALLBACK_MARKER_KEY]).toBe(1);
    expect(out.i18n_elements.zh_cn[0].value[BOTMUX_CALLBACK_MARKER_KEY]).toBe(1);
  });

  it('is idempotent and tolerates non-JSON input unchanged', () => {
    const card = JSON.stringify({ body: { elements: [{ tag: 'button', text: { tag: 'plain_text', content: 'A' }, value: { action: 'close' } }] } });
    const once = stampBotmuxCallbackMarkers(card);
    expect(stampBotmuxCallbackMarkers(once)).toBe(once);
    expect(stampBotmuxCallbackMarkers('not-json{')).toBe('not-json{');
  });
});

// ─── mergeCardText: A+B union ─────────────────────────────────────────────

describe('mergeCardText', () => {
  it('fills a B field value B left blank from A (e.g. 值班人 names)', () => {
    const textB = '[卡片: 报警]\n规则: error_level报警\n值班人:';
    const textA = '规则: error_level报警值班人: 赵方涛田大露';
    const merged = mergeCardText(textA, textB);
    expect(merged).toContain('值班人: 赵方涛田大露');
    // 规则 already in B → not duplicated
    expect(merged.match(/error_level报警/g)?.length).toBe(1);
  });

  it('does NOT fill a label whose value B already renders on adjacent lines', () => {
    const textB = '[卡片: 报警]\n[ 检测结果 ]:\n条件组 1';
    const textA = '[ 检测结果 ]:条件组 1';
    const merged = mergeCardText(textA, textB);
    expect(merged.match(/条件组 1/g)?.length).toBe(1);
  });

  it('marks client-only sub-cards (A holes) with an honest placeholder', () => {
    const textB = '[卡片: 报警]\nArgos分析';
    const textA = '日志指标\n请升级至最新版本客户端，以查看内容\nArgos分析';
    const merged = mergeCardText(textA, textB);
    expect(merged).toContain(CARD_EMBEDDED_PLACEHOLDER);
    expect(merged).not.toContain('请升级至最新版本客户端');
  });

  it('falls back to the non-empty side when the other is empty/fallback', () => {
    expect(mergeCardText('', '[卡片: x]\n正文')).toBe('[卡片: x]\n正文');
    expect(mergeCardText('[卡片: y]\n正文', '请升级至最新版本客户端，以查看内容')).toContain('正文');
  });

  it('preserves header metadata present only in A without duplicating B metadata', () => {
    const textA = '[卡片: 需要确认]\n[标签: 需要你]\n正文';
    expect(mergeCardText(textA, '[卡片: 需要确认]\n正文')).toBe(
      '[卡片: 需要确认]\n[标签: 需要你]\n正文',
    );
    expect(mergeCardText(textA, '[卡片: 需要确认]\n[标签: 需要你]\n正文'))
      .toBe('[卡片: 需要确认]\n[标签: 需要你]\n正文');
  });

  it('unions distinct header tags by value instead of dropping a second tag by kind', () => {
    const textA = '[卡片: 进度]\n[标签: 进行中]\n[标签: 需要你]\n正文';
    const textB = '[卡片: 进度]\n[标签: 进行中]\n正文';
    expect(mergeCardText(textA, textB)).toBe(
      '[卡片: 进度]\n[标签: 需要你]\n[标签: 进行中]\n正文',
    );
  });

  it('preserves a card_link only A renders, as exact field metadata', () => {
    const link = 'https://example.invalid/a?id=1&tt_from=synthetic';
    const textA = `[卡片: 示例文章标题]\n[卡片链接: ${link}]`;
    const textB = '[卡片: 示例文章标题]\n文章导语';
    expect(mergeCardText(textA, textB)).toBe(
      `[卡片: 示例文章标题]\n[卡片链接: ${link}]\n文章导语`,
    );
  });

  it('dedupes an identical card_link and never unions arbitrary A links', () => {
    const link = 'https://example.invalid/a?id=1';
    const textB = `[卡片: 示例文章标题]\n[卡片链接: ${link}]\n文章导语`;
    const textA = `[卡片: 示例文章标题]\n[卡片链接: ${link}]\n详情(https://example.invalid/other)`;
    const merged = mergeCardText(textA, textB);
    expect(merged.match(/\[卡片链接:/g)).toHaveLength(1);
    expect(merged).not.toContain('example.invalid/other');
  });
});

// ─── card_link: shared card renderer ───────────────────────────────────────

describe('card_link rendering', () => {
  it('renders the exact top-level card_link URL with its query intact', () => {
    const card = {
      title: '示例文章标题',
      card_link: {
        url: 'https://example.invalid/article/1?app=synthetic&tt_from=synthetic',
        android_url: '', ios_url: '', pc_url: '',
      },
      elements: [],
    };
    expect(extractCardContent(JSON.stringify(card))).toBe(
      '[卡片: 示例文章标题]\n[卡片链接: https://example.invalid/article/1?app=synthetic&tt_from=synthetic]',
    );
  });

  it.each([
    ['pc_url', 'https://pc.example.invalid/a?x=1'],
    ['android_url', 'https://android.example.invalid/a?x=2'],
    ['ios_url', 'https://ios.example.invalid/a?x=3'],
  ] as const)('falls back to the first non-empty %s when url is empty', (field, url) => {
    const card_link = { url: '', pc_url: '', android_url: '', ios_url: '', [field]: url };
    const card = { title: '示例文章标题', card_link, elements: [] };
    expect(extractCardContent(JSON.stringify(card))).toContain(`[卡片链接: ${url}]`);
  });

  it('prefers url over a non-empty pc_url', () => {
    const card = {
      card_link: { url: 'https://example.invalid/url', pc_url: 'https://example.invalid/pc', android_url: '', ios_url: '' },
      elements: [],
    };
    const out = extractCardContent(JSON.stringify(card));
    expect(out).toContain('[卡片链接: https://example.invalid/url]');
    expect(out).not.toContain('example.invalid/pc');
  });

  it('does not treat arbitrary card URLs as card_link metadata', () => {
    const card = { elements: [[{ tag: 'a', text: '详情', href: 'https://example.invalid/body-link' }]] };
    const out = extractCardContent(JSON.stringify(card));
    expect(out).toContain('详情(https://example.invalid/body-link)');
    expect(out).not.toContain('[卡片链接:');
  });

  it('skips blank, malformed, and unsafe card_link slots to keep a compliant platform fallback', () => {
    const card = {
      title: '示例文章标题',
      card_link: {
        url: 'javascript:alert(1)',
        pc_url: '   ',
        android_url: 'not-a-valid-url',
        ios_url: '  https://ios.example.invalid/article?id=9  ',
      },
      elements: [],
    };
    expect(extractCardContent(JSON.stringify(card))).toBe(
      '[卡片: 示例文章标题]\n[卡片链接: https://ios.example.invalid/article?id=9]',
    );

    const unsafeOnly = {
      title: '示例文章标题',
      card_link: { url: 'javascript:alert(1)', pc_url: 'data:text/html,hi', android_url: 'file:///etc/passwd', ios_url: 'https://user:pass@example.invalid/x' },
      elements: [[{ tag: 'text', text: '保留正文' }]],
    };
    const out = extractCardContent(JSON.stringify(unsafeOnly));
    expect(out).toBe('[卡片: 示例文章标题]\n保留正文');
    expect(out).not.toContain('[卡片链接:');
  });
});

// ─── Inbound card link targets (linked text, href map, buttons, containers, overflow, CardKit, i18n) ─

describe('Inbound card link targets across formats', () => {
  it('resolves markdown/div/field/note href-map variable links while keeping code spans literal and ignoring unreferenced keys', () => {
    const card = {
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: '发布通知' } },
      body: {
        elements: [
          {
            tag: 'markdown',
            content: '请查看[发布说明]($release)、[[P0] 迁移指南]($guide)和[再次查看]($release)，保留 `[示例]($release)` 与\n```md\n[代码块]($release)\n```',
            href: {
              release: { url: 'https://example.com/release/v2.4?tab=notes', pc_url: '' },
              guide: { url: '   ', pc_url: 'https://docs.example.com/migrate/2.4' },
              unused_hidden: { url: 'https://internal.example.com/hidden-secret' },
            },
          },
          {
            tag: 'div',
            text: {
              tag: 'lark_md',
              content: '重复地址：[ https://example.com/same ]($same)，空标签：[ ]($same)，非法目标：[危险链接]($bad)，未声明：[保留原样]($undeclared)',
              href: {
                same: { url: 'https://example.com/same' },
                bad: { url: 'javascript:alert(1)', pc_url: '' },
              },
            },
            fields: [
              {
                text: {
                  tag: 'lark_md',
                  content: '字段：[追踪详情]($trace)',
                  href: { trace: { url: '', android_url: 'https://trace.example.com/t/1' } },
                },
              },
            ],
          },
          {
            tag: 'div',
            text: { tag: 'plain_text', content: '纯文本保持字面：[不变]($release)' },
            href: { release: { url: 'https://example.com/should-not-expand' } },
          },
          {
            tag: 'note',
            elements: [
              {
                tag: 'lark_md',
                content: '备注：[变更记录]($changelog)',
                href: { changelog: { url: 'https://example.com/changelog' } },
              },
            ],
          },
        ],
      },
    };

    const out = extractCardContent(JSON.stringify(card));
    expect(out).toContain('[发布说明](https://example.com/release/v2.4?tab=notes)');
    expect(out).toContain('[[P0] 迁移指南](https://docs.example.com/migrate/2.4)');
    expect(out).toContain('[再次查看](https://example.com/release/v2.4?tab=notes)');
    expect(out).toContain('`[示例]($release)`');
    expect(out).toContain('```md\n[代码块]($release)\n```');
    expect(out).not.toContain('hidden-secret');
    expect(out).toContain('重复地址：https://example.com/same');
    expect(out).not.toContain('(https://example.com/same)');
    expect(out).toContain('空标签：https://example.com/same');
    expect(out).toContain('非法目标：危险链接');
    expect(out).not.toContain('javascript:');
    expect(out).not.toContain('$bad');
    expect(out).toContain('未声明：[保留原样]($undeclared)');
    expect(out).toContain('字段：[追踪详情](https://trace.example.com/t/1)');
    expect(out).toContain('纯文本保持字面：[不变]($release)');
    expect(out).not.toContain('should-not-expand');
    expect(out).toContain('备注：[变更记录](https://example.com/changelog)');
  });

  it('drops only structurally proven feedback controls and keeps third-party id collisions', () => {
    const cell = (element_id: string, text: string) => ({
      tag: 'interactive_container', element_id, behaviors: [], elements: [{ tag: 'div', text: { tag: 'plain_text', content: text } }],
    });
    const feedback = (control: unknown) => ({
      tag: 'column_set', element_id: 'botmux_feedback', columns: [{ tag: 'column', elements: [control] }],
    });
    const out = extractCardContent(JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'markdown', content: '正文' },
      feedback(cell('botmux_act_fb_0', '好')),
      feedback({ tag: 'button', text: { tag: 'plain_text', content: '好' }, behaviors: [] }),
      cell('botmux_act_notice', 'Payment approved'),
      { tag: 'markdown', element_id: 'botmux_feedback', content: '第三方同名正文' },
      cell('botmux_feedback', '第三方容器正文'),
      feedback({ tag: 'markdown', content: '同名混合正文' }),
      cell('their_cell', '保留'),
    ] } }));
    expect(out).toBe('正文\nPayment approved\n第三方同名正文\n第三方容器正文\n同名混合正文\n保留');
  });

  it('extracts interactive_container open_url targets without duplicating embedded URLs or leaking callback payloads', () => {
    const card = {
      schema: '2.0',
      body: {
        elements: [
          {
            tag: 'interactive_container',
            behaviors: [{ type: 'open_url', default_url: '', pc_url: 'https://example.com/pr/101' }],
            elements: [{ tag: 'markdown', content: 'PR #101 修复登录' }],
          },
          {
            tag: 'interactive_container',
            behaviors: [{ type: 'open_url', default_url: 'https://example.com/pr/101' }],
            elements: [{ tag: 'markdown', content: 'PR #101 复审入口' }],
          },
          {
            tag: 'interactive_container',
            behaviors: [{ type: 'open_url', default_url: 'https://example.com/already' }],
            elements: [{ tag: 'markdown', content: '查看 https://example.com/already' }],
          },
          {
            tag: 'interactive_container',
            behaviors: [{ type: 'open_url', default_url: 'https://example.com/pr' }],
            elements: [{ tag: 'markdown', content: '子链接 https://example.com/pr/999' }],
          },
          {
            tag: 'interactive_container',
            behaviors: [{ type: 'callback', value: { action: 'pick', secret_url: 'https://secret.example/cb' } }],
            elements: [{ tag: 'markdown', content: '纯回调容器' }],
          },
          {
            tag: 'interactive_container',
            behaviors: [{ type: 'open_url', default_url: 'javascript:alert(1)' }],
            elements: [
              { tag: 'img', img_key: 'img_in_container', alt: { tag: 'plain_text', content: '截图' } },
            ],
          },
        ],
      },
    };

    const numberer = createImgNumberer();
    const resources = extractResources('interactive', JSON.stringify(card), numberer);
    const out = extractCardContent(JSON.stringify(card), numberer);

    expect(out).toContain('PR #101 修复登录\n[链接: https://example.com/pr/101]');
    expect(out).toContain('PR #101 复审入口\n[链接: https://example.com/pr/101]');
    expect(out.match(/https:\/\/example\.com\/pr\/101/g)).toHaveLength(2);
    expect(out.match(/https:\/\/example\.com\/already/g)).toHaveLength(1);
    expect(out).toContain('子链接 https://example.com/pr/999\n[链接: https://example.com/pr]');
    expect(out).toContain('纯回调容器');
    expect(out).not.toContain('secret.example');
    expect(out).not.toContain('javascript:');
    expect(out).toContain('[图片 1: 截图]');
    expect(resources).toEqual([{ type: 'image', key: 'img_in_container', name: 'img_in_container.jpg' }]);
  });

  it('preserves overflow option link targets in Format A and Format B without leaking callback values or select options', () => {
    const formatB = {
      schema: '2.0',
      body: {
        elements: [
          {
            tag: 'overflow',
            options: [
              { text: { tag: 'plain_text', content: '查看工单' }, value: 'https://secret.example/cb', url: 'https://example.com/ticket/9' },
              { text: { tag: 'plain_text', content: '多端文档' }, value: 'cb2', multi_url: { url: ' ', pc_url: 'https://docs.example.com/spec' } },
              { text: { tag: 'plain_text', content: 'https://example.com/same' }, url: 'https://example.com/same' },
              { text: { tag: 'plain_text', content: '畸形项' }, url: 'javascript:alert(1)' },
              { text: { tag: 'plain_text', content: '普通回调项' }, value: 'https://callback-only.example/hidden' },
            ],
          },
          {
            tag: 'select_static',
            placeholder: { tag: 'plain_text', content: '状态' },
            options: [
              { text: { tag: 'plain_text', content: '已解决' }, value: 'resolved', url: 'https://ignored-select.example/x' },
            ],
          },
        ],
      },
    };
    const outB = extractCardContent(JSON.stringify(formatB));
    expect(outB).toContain('查看工单(https://example.com/ticket/9)');
    expect(outB).toContain('多端文档(https://docs.example.com/spec)');
    expect(outB).toContain('https://example.com/same');
    expect(outB).not.toContain('https://example.com/same(https://example.com/same)');
    expect(outB).toContain('畸形项');
    expect(outB).toContain('普通回调项');
    expect(outB).not.toContain('secret.example');
    expect(outB).not.toContain('callback-only.example');
    expect(outB).not.toContain('ignored-select.example');
    expect(outB).not.toContain('javascript:');

    const formatA = {
      elements: [[
        {
          tag: 'overflow',
          options: [
            { text: '打开工单', value: 'https://secret-a.example/cb', url: 'https://example.com/ticket/a' },
            { text: '多端', multi_url: { url: '', ios_url: 'https://m.example.com/a' } },
          ],
        },
      ]],
    };
    const outA = extractCardContent(JSON.stringify(formatA));
    expect(outA).toContain('打开工单(https://example.com/ticket/a)');
    expect(outA).toContain('多端(https://m.example.com/a)');
    expect(outA).not.toContain('secret-a.example');
  });

  it('extracts CardKit-normalized property.elements link/a nodes in markdown blocks and tables', () => {
    const card = {
      schema: '2.0',
      body: {
        elements: [
          {
            tag: 'markdown',
            property: {
              elements: [
                { tag: 'plain_text', property: { content: '请查看 ' } },
                { tag: 'a', property: { content: '监控报告', href: 'https://example.com/report/1' } },
                { tag: 'plain_text', property: { content: ' 与 ' } },
                { tag: 'link', property: { content: 'PR 925', url: { url: '', pc_url: 'https://example.com/pr/925' } } },
                {
                  tag: 'list',
                  property: {
                    items: [
                      { elements: [{ tag: 'link', property: { content: '子项文档', url: { url: 'https://example.com/sub' } } }] },
                      { elements: [{ tag: 'a', property: { content: '畸形链接', href: 'javascript:alert(1)' } }] },
                    ],
                  },
                },
              ],
              markdownElements: [{ tag: 'plain_text', property: { content: 'duplicate metadata' } }],
            },
          },
          {
            tag: 'table',
            columns: [{ name: 'detail', display_name: '详情' }],
            rows: [{
              detail: {
                tag: 'markdown',
                property: {
                  elements: [
                    { tag: 'a', property: { content: '表格报告', href: 'https://example.com/table-report' } },
                  ],
                },
              },
            }],
          },
        ],
      },
    };

    const out = extractCardContent(JSON.stringify(card));
    expect(out).toContain('请查看 监控报告(https://example.com/report/1) 与 PR 925(https://example.com/pr/925)');
    expect(out).toContain('子项文档(https://example.com/sub)');
    expect(out).toContain('畸形链接');
    expect(out).not.toContain('javascript:');
    expect(out).not.toContain('duplicate metadata');
    expect(out).toContain('| 表格报告(https://example.com/table-report) |');
  });

  it('extracts i18n_elements cards, localized button labels, icon-only link buttons, and dedupes URL labels without leaking hidden fields', () => {
    const card = {
      header: { title: { tag: 'plain_text', i18n: { zh_cn: '国际化卡片', en_us: 'Localized Card' } } },
      card_link: { url: 'https://example.com/whole-card' },
      i18n_elements: {
        zh_cn: [
          { tag: 'div', text: { tag: 'lark_md', content: '正文保留' } },
          { tag: 'img', img_key: 'img_i18n', alt: { tag: 'plain_text', content: '配图' } },
          {
            tag: 'action',
            actions: [
              {
                tag: 'button',
                text: { tag: 'plain_text', i18n: { zh_cn: '查看详情', en_us: 'Details' } },
                behaviors: [{ type: 'open_url', default_url: 'javascript:alert(1)', pc_url: 'https://example.com/details' }],
              },
              {
                tag: 'button',
                text: { tag: 'plain_text', content: ' https://example.com/same-btn ' },
                url: 'https://example.com/same-btn',
              },
              {
                tag: 'button',
                icon: { tag: 'standard_icon', token: 'share_outlined' },
                behaviors: [{ type: 'open_url', default_url: 'https://example.com/icon-only' }],
              },
              {
                tag: 'button',
                text: { tag: 'plain_text', content: '不合规按钮' },
                url: 'data:text/html,<script>x</script>',
                value: { action: 'custom_cb', hidden_url: 'https://secret.example/callback' },
              },
            ],
          },
        ],
      },
    };

    const numberer = createImgNumberer();
    const resources = extractResources('interactive', JSON.stringify(card), numberer);
    const out = extractCardContent(JSON.stringify(card), numberer);

    expect(out).toContain('[卡片: 国际化卡片]');
    expect(out).toContain('[卡片链接: https://example.com/whole-card]');
    expect(out).toContain('正文保留');
    expect(out).toContain('[图片 1: 配图]');
    expect(resources).toEqual([{ type: 'image', key: 'img_i18n', name: 'img_i18n.jpg' }]);
    expect(out).toContain('[查看详情](https://example.com/details)');
    expect(out).toContain('[https://example.com/same-btn]');
    expect(out).not.toContain('[https://example.com/same-btn](https://example.com/same-btn)');
    expect(out).toContain('[https://example.com/icon-only]');
    expect(out).toContain('[不合规按钮]');
    expect(out).not.toContain('data:text/html');
    expect(out).not.toContain('secret.example');
    expect(out).not.toContain('javascript:');
  });

  it('normalizes Format A links for whitespace-padded duplicates, malformed hrefs, and preserves URLs during mention resolution', async () => {
    const mentions = [{ key: '@_user_1', name: 'Alice', id: { open_id: 'ou_alice' } }];
    const formatA = {
      title: '提醒',
      card_link: { url: 'https://example.com/card/@_user_1?view=full' },
      elements: [[
        { tag: 'text', text: '请 @_user_1 查看 ' },
        { tag: 'a', text: ' https://example.com/dup ', href: 'https://example.com/dup' },
        { tag: 'text', text: '、' },
        { tag: 'a', text: '个人页', href: 'https://example.com/u/@_user_1/profile' },
        { tag: 'text', text: '、' },
        { tag: 'a', text: '空白链接', href: '   ' },
        { tag: 'text', text: '、' },
        { tag: 'a', text: '危险链接', href: 'javascript:alert(1)' },
        { tag: 'button', text: '打开 @_user_1 工单', url: 'https://example.com/tickets/@_user_1' },
      ]],
    };

    const { parsed } = parseEventMessage({
      sender: { sender_id: { open_id: 'ou_sender' }, sender_type: 'user' },
      message: {
        message_id: 'om_link_mention',
        message_type: 'interactive',
        content: JSON.stringify(formatA),
        chat_id: 'oc_chat',
        chat_type: 'group',
        create_time: '1000',
        mentions,
      },
    } as any);

    expect(parsed.content).toContain('[卡片链接: https://example.com/card/@_user_1?view=full]');
    expect(parsed.content).toContain('请 @Alice 查看');
    expect(parsed.content).toContain('https://example.com/dup');
    expect(parsed.content).not.toContain('https://example.com/dup(https://example.com/dup)');
    expect(parsed.content).toContain('个人页(https://example.com/u/@_user_1/profile)');
    expect(parsed.content).toContain('空白链接、危险链接');
    expect(parsed.content).not.toContain('javascript:');
    expect(parsed.content).toContain('[打开 @Alice 工单](https://example.com/tickets/@_user_1)');

    // Also verify the resolved-event sentinel path (resolveEventCard → parseEventMessage).
    const eventData = {
      sender: { sender_id: { open_id: 'ou_sender' }, sender_type: 'user' },
      message: {
        message_id: 'om_resolved_link_mention',
        message_type: 'interactive',
        content: JSON.stringify({ elements: [] }),
        chat_id: 'oc_chat',
        chat_type: 'group',
        create_time: '1000',
        mentions,
      },
    };
    const readDetail = async (_app: string, _id: string, opts: { userCardContent: boolean }) => ({
      items: [{
        body: {
          content: JSON.stringify(opts.userCardContent
            ? {
              schema: '2.0',
              body: {
                elements: [
                  {
                    tag: 'markdown',
                    content: '请 @_user_1 复核[变更单]($pr)',
                    href: { pr: { url: 'https://example.com/pr/@_user_1' } },
                  },
                ],
              },
            }
            : { title: '变更通知', card_link: { url: 'https://example.com/card/@_user_1' }, elements: [] }),
        },
      }],
    });
    await resolveEventCard(eventData as any, 'app_test', readDetail as any);
    const resolvedParsed = parseEventMessage(eventData as any).parsed;
    expect(resolvedParsed.content).toContain('[卡片链接: https://example.com/card/@_user_1]');
    expect(resolvedParsed.content).toContain('请 @Alice 复核[变更单](https://example.com/pr/@_user_1)');
  });

  it('ignores non-translation i18n metadata and falls back from an empty locale body', () => {
    const metadataOnly = {
      i18n_header: { metadata: { title: { tag: 'plain_text', content: 'metadata title' } } },
      i18n_elements: {
        metadata: [
          { tag: 'markdown', content: 'metadata body' },
          { tag: 'img', img_key: 'img_metadata' },
        ],
      },
    };
    const metadataRaw = JSON.stringify(metadataOnly);
    expect(extractCardContent(metadataRaw)).toBe('[卡片]');
    expect(extractResources('interactive', metadataRaw)).toEqual([]);

    const emptyChinese = {
      i18n_elements: {
        zh_cn: [],
        en_us: [{ tag: 'markdown', content: 'English body' }],
      },
    };
    expect(extractCardContent(JSON.stringify(emptyChinese))).toBe('English body');

    for (const nonLocaleKey of ['url', 'id', 'app', 'foo']) {
      const unknownKeyCard = {
        i18n_elements: {
          [nonLocaleKey]: [
            { tag: 'markdown', content: `BODY:${nonLocaleKey}` },
            { tag: 'img', img_key: `img_${nonLocaleKey}` },
          ],
        },
      };
      const raw = JSON.stringify(unknownKeyCard);
      expect(extractCardContent(raw)).toBe('[卡片]');
      expect(extractResources('interactive', raw)).toEqual([]);
    }
  });

  it('falls back from non-empty but unreadable locale bodies and resources', () => {
    const card = {
      i18n_elements: {
        zh_cn: [
          { tag: 'markdown', content: '' },
          { tag: 'markdown', content: '   ' },
          { tag: 'markdown', content: '\u200b' },
          { tag: 'markdown', content: '\uFE0F' },
          { tag: 'markdown', content: '\u034F' },
          { tag: 'custom', secret: 'hidden node' },
        ],
        en_us: [
          { tag: 'markdown', content: 'English fallback' },
          { tag: 'img', img_key: 'img_en' },
        ],
      },
    };
    const raw = JSON.stringify(card);
    const numberer = createImgNumberer();
    const resources = extractResources('interactive', raw, numberer);
    const out = extractCardContent(raw, numberer);
    expect(resources).toEqual([{ type: 'image', key: 'img_en', name: 'img_en.jpg' }]);
    expect(out).toBe('English fallback\n[图片 1]');
    expect(out).not.toContain('hidden node');
  });

  it('keeps href variables inside tilde fences literal', () => {
    const card = {
      schema: '2.0',
      body: {
        elements: [{
          tag: 'markdown',
          content: '~~~\n[代码]($release)\n~~~\n正文',
          href: { release: { url: 'https://example.com/release' } },
        }],
      },
    };
    const out = extractCardContent(JSON.stringify(card));
    expect(out).toContain('[代码]($release)');
    expect(out).toContain('正文');
    expect(out).not.toContain('https://example.com/release');
  });

  it('does not resolve mention keys introduced by an already-rendered display name', async () => {
    const mentions = [
      { key: '@_user_1', name: '@_user_2', id: { open_id: 'ou1' } },
      { key: '@_user_2', name: 'Alice', id: { open_id: 'ou2' } },
    ];
    const eventData = {
      sender: { sender_id: { open_id: 'ou_sender' }, sender_type: 'user' },
      message: {
        message_id: 'om_nested_mention_name',
        message_type: 'interactive',
        content: JSON.stringify({ elements: [] }),
        chat_id: 'oc_chat',
        chat_type: 'group',
        create_time: '1000',
        mentions,
      },
    };
    const readDetail = async (_app: string, _id: string, opts: { userCardContent: boolean }) => ({
      items: [{
        body: {
          content: JSON.stringify(opts.userCardContent
            ? { schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'hi @_user_1' }] } }
            : { elements: [] }),
        },
      }],
    });
    await resolveEventCard(eventData as any, 'app_test', readDetail as any);
    const parsed = parseEventMessage(eventData as any).parsed;
    expect(parsed.content).toContain('hi @@_user_2');
    expect(parsed.content).not.toContain('Alice');
  });
});

describe('resolved card text sentinel', () => {
  it('extractCardContent returns the merged text verbatim through parseApiMessage', () => {
    const text = '[卡片: 报警]\n值班人: 赵方涛田大露\n' + CARD_EMBEDDED_PLACEHOLDER;
    const msg = makeMsg('interactive', {});
    msg.body.content = JSON.stringify({ __botmux_card_text__: text });
    expect(parseApiMessage(msg).content).toBe(text);
  });

  it('still exposes image resources alongside the sentinel text', () => {
    // Sentinel carries B structure so extractResources keeps finding images.
    const wrapped = JSON.stringify({
      __botmux_card_text__: '[卡片: x]\n正文',
      elements: [{ tag: 'img', image_key: 'img_abc' }],
    });
    const resources = extractResources('interactive', wrapped);
    expect(resources.map(r => r.key)).toContain('img_abc');
  });
});

// ─── Template card ────────────────────────────────────────────────────────

describe('Interactive card parsing: template card', () => {
  it('should return fallback for template-based cards', () => {
    const card = { type: 'template', data: { template_id: 'AAqk1234', template_variable: { name: 'test' } } };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toBe('[卡片 (模板)]');
  });
});

// ─── Edge cases ───────────────────────────────────────────────────────────

describe('Interactive card parsing: edge cases', () => {
  it('should return [卡片] for invalid JSON', () => {
    const msg = makeMsg('interactive', 'not json at all');
    msg.body.content = 'not json at all';
    const result = parseApiMessage(msg);
    expect(result.content).toBe('[卡片]');
  });

  it('should return [卡片] for empty content', () => {
    const msg = makeMsg('interactive', '');
    msg.body.content = '';
    const result = parseApiMessage(msg);
    expect(result.content).toBe('[卡片]');
  });

  it('should return [卡片] for empty object', () => {
    const result = parseApiMessage(makeMsg('interactive', {}));
    expect(result.content).toBe('[卡片]');
  });

  it('should skip empty text nodes in API format', () => {
    const card = {
      title: 'T',
      elements: [[{ tag: 'text', text: '' }, { tag: 'text', text: '' }]],
    };
    const result = parseApiMessage(makeMsg('interactive', card));
    expect(result.content).toBe('[卡片: T]');
  });
});

// ─── isCardUpgradeFallback: REST re-resolution gate for `botmux history` ──

describe('cardContentHasUpgradeFallback (broad re-resolution trigger)', () => {
  it('matches the bare upgrade notice', () => {
    expect(cardContentHasUpgradeFallback('请升级至最新版本客户端，以查看内容')).toBe(true);
  });

  it('matches an embedded fallback buried mid-body (complex card)', () => {
    // Argos-style card: renders fine at the top, but nested sub-cards fall back.
    const c = '[卡片: 报警]\n规则: error_level\n请升级至最新版本客户端，以查看内容\nArgos智能分析';
    expect(cardContentHasUpgradeFallback(c)).toBe(true);
  });

  it('does NOT match normal card content', () => {
    expect(cardContentHasUpgradeFallback('[卡片: 标题]\n正文内容')).toBe(false);
  });
});

describe('isPureCardUpgradeFallback (replace gate)', () => {
  it('matches the bare upgrade notice', () => {
    expect(isPureCardUpgradeFallback('请升级至最新版本客户端，以查看内容')).toBe(true);
  });

  it('matches the notice prefixed by a leading image placeholder', () => {
    // This is exactly what im.message.list returns for a whole-card fallback.
    expect(isPureCardUpgradeFallback('[图片]请升级至最新版本客户端，以查看内容')).toBe(true);
  });

  it('matches the notice prefixed by a numbered file placeholder', () => {
    expect(isPureCardUpgradeFallback('[文件 1: a.pdf]请升级至最新版本客户端')).toBe(true);
  });

  it('does NOT match a card whose body merely quotes the phrase mid-text', () => {
    // Regression: a message discussing the fallback string itself must not be
    // mistaken for the fallback, or the REST-resolved real body gets discarded.
    const real = '✅ 实锤了。message.list 返回 `请升级至最新版本客户端，以查看内容` 这个 fallback';
    expect(isPureCardUpgradeFallback(real)).toBe(false);
  });

  it('does NOT match an embedded fallback when real content leads', () => {
    const c = '[卡片: 报警]\n规则: error_level\n请升级至最新版本客户端';
    expect(isPureCardUpgradeFallback(c)).toBe(false);
  });
});

// ─── extractResources for interactive cards ───────────────────────────────

describe('Post message parsing', () => {
  function parsePostEvent(post: object) {
    return parseEventMessage({
      sender: { sender_id: { open_id: 'ou_user' }, sender_type: 'user' },
      message: {
        message_id: 'om_post_links',
        message_type: 'post',
        content: JSON.stringify(post),
        chat_id: 'oc_chat',
        chat_type: 'group',
        create_time: '1000',
      },
    }).parsed.content;
  }

  it.each(['unwrapped', 'zh_cn', 'en_us'])('preserves titled MR links in %s posts for API and event messages', (shape) => {
    // The client can show a resolved MR title even when text === href in the
    // API. A titled link instead stores its URL only in href.
    const firstUrl = 'https://example.com/team/service/merge_requests/123';
    const secondUrl = 'https://example.com/team/client/merge_requests/456?to_version=2';
    const body = {
      title: 'Batch review',
      content: [
        [{ tag: 'at', user_name: 'Reviewer' }, { tag: 'text', text: ' Review these two MRs.' }],
        [{ tag: 'a', text: 'fix(api): use configured endpoint · !123', href: firstUrl }],
        [{ tag: 'a', text: 'fix(client): apply effective thresholds · !456', href: secondUrl }],
      ],
    };
    const post = shape === 'unwrapped' ? body : { [shape]: body };
    const expected = `Batch review\n@Reviewer Review these two MRs.\nfix(api): use configured endpoint · !123(${firstUrl})\nfix(client): apply effective thresholds · !456(${secondUrl})`;

    expect(parseApiMessage(makeMsg('post', post)).content).toBe(expected);
    expect(parsePostEvent(post)).toBe(expected);
  });

  it('parses the real GET legacy projection of signed rich-post body, at and quote text', () => {
    // Lark GET keeps original Markdown in content_v2 and supplies the compatible
    // text/at projection in content. The sender below deliberately exercises the
    // same visible shapes emitted by platform owner-send; no raw-Markdown
    // reparsing is needed for its text body, at nodes and simple quote lines.
    const post = {
      zh_cn: {
        content: [
          [{ tag: 'at', user_id: '@_user_1', user_name: 'Target' }, { tag: 'text', text: ' first\nsecond' }],
          [{ tag: 'text', text: '> signed\n> 第二行' }],
        ],
        content_v2: [
          [{ tag: 'md', text: '<at user_id="on_target">Target</at> first\nsecond\n\n> signed\n> 第二行' }],
        ],
      },
    };
    const expected = '@Target first\nsecond\n> signed\n> 第二行';
    const raw = JSON.stringify(post);
    expect(parseApiMessage(makeMsg('post', post)).content).toBe(expected);
    expect(parsePostEvent(post)).toBe(expected);
    expect(extractAuthoredMessageText('post', raw)).toBe(expected);
  });

  function parseMentionShape(msgType: string, payload: unknown, mentions?: unknown[]) {
    const message = {
      message_id: 'om_steer_shape', message_type: msgType, content: JSON.stringify(payload),
      chat_id: 'oc_chat', chat_type: 'group', create_time: '1000',
      ...(mentions ? { mentions } : {}),
    };
    const parsed = parseEventMessage({
      sender: { sender_id: { open_id: 'ou_peer' }, sender_type: 'app' }, message,
    } as any).parsed;
    return { parsed, names: steerDirectiveMentionNames(parsed) };
  }

  it('records only mention names actually rendered into the selected message content', () => {
    const post = parseMentionShape('post', {
      zh_cn: { content: [[
        { tag: 'at', user_id: 'ou_a', user_name: 'Claude Code' },
        { tag: 'at', user_id: 'ou_b', user_name: 'Code Review Bot' },
        { tag: 'at', user_id: 'ou_a', user_name: 'Claude Code' },
      ]] },
    }, [{ key: '@_user_1', name: 'Not rendered in this post', id: { open_id: 'ou_unselected' } }]);
    expect(post.names).toEqual(['Claude Code', 'Code Review Bot']);

    // Text placeholders are resolved by the real renderer and recorded there.
    const text = parseMentionShape('text', { text: '@_user_1 hi' },
      [{ key: '@_user_1', name: 'Owner', id: { open_id: 'ou_owner' } }]);
    expect(text.parsed.content).toBe('@Owner hi');
    expect(text.names).toEqual(['Owner']);
    expect(steerDirectiveMentionNames(undefined)).toEqual([]);
    expect(steerDirectiveMentionNames({ renderedMentionNames: [' ', 'Claude Code', 'Claude Code'] }))
      .toEqual(['Claude Code']);
  });

  it('uses the selected post view and resolves paired and self-closing at tags', () => {
    const selectedText = '@Claude Code @steer discuss the syntax';
    const mixedPayload = {
      zh_cn: { title: '', content: [[{ tag: 'text', text: selectedText }]] },
      ja_jp: { title: '', content: [[
        { tag: 'at', user_id: 'ou_x', user_name: 'Claude Code' },
        { tag: 'text', text: ' unrelated translation' },
      ]] },
    };
    for (const mentions of [undefined, [{ key: '@_user_1', name: 'Claude Code', id: { open_id: 'ou_x' } }]]) {
      const mixed = parseMentionShape('post', mixedPayload, mentions);
      expect(mixed.parsed.content).toBe(selectedText);
      expect(mixed.names).toEqual([]);
      expect(parseBotSteerDirective(mixed.parsed.content, mixed.names).requested).toBe(false);
    }

    const jaOnly = parseMentionShape('post', { ja_jp: { title: '', content: [[
      { tag: 'at', user_name: 'Claude Code' }, { tag: 'text', text: ' @steer fix it' },
    ]] } });
    expect(jaOnly.names).toEqual(['Claude Code']);
    expect(parseBotSteerDirective(jaOnly.parsed.content, jaOnly.names).requested).toBe(true);

    for (const tag of ['<at name="Claude Code"></at>', '<at name="Claude Code" />']) {
      const shape = parseMentionShape('text', { text: `${tag} @steer fix it` });
      expect(shape.parsed.content).toBe('@Claude Code @steer fix it');
      expect(shape.names).toEqual(['Claude Code']);
      expect(parseBotSteerDirective(shape.parsed.content, shape.names)).toEqual({
        requested: true, content: '@Claude Code fix it',
      });
    }
  });

  it('records selected post/card names and preserves A-only names through merged-card resolution', async () => {
    const atNode = { tag: 'at', user_id: 'ou_target', user_name: 'Claude Code' };
    const steerNode = { tag: 'text', text: ' @steer fix it' };
    for (const [msgType, payload] of [
      ['post', { ja_jp: { title: '', content: [[atNode, steerNode]] } }],
      ['post', { ko_kr: { title: '', content: [[atNode, steerNode]] } }],
      ['interactive', { title: '', elements: [[atNode, steerNode]] }],
      ['interactive', { schema: '2.0', body: { elements: [[atNode, steerNode]] } }],
      ['interactive', { schema: '2.0', body: { elements: [
        { tag: 'column_set', columns: [{ elements: [{ tag: 'markdown', content: '<at name="Claude Code"></at> @steer fix it' }] }] },
      ] } }],
    ] as const) {
      const shape = parseMentionShape(msgType, payload);
      expect(shape.names).toContain('Claude Code');
      expect(parseBotSteerDirective(shape.parsed.content, shape.names).requested).toBe(true);
    }

    // Real A/B resolution with the transport mocked: B is unavailable, so the
    // A-only at-node survives in the merged text. Its name must survive beside
    // __botmux_card_text__ and be consumed by parseEventMessage.
    const data = {
      sender: { sender_id: { open_id: 'ou_peer' }, sender_type: 'app' },
      message: { message_id: 'om_merged_steer', message_type: 'interactive',
        content: JSON.stringify({ elements: [] }), chat_id: 'oc_chat', chat_type: 'group', create_time: '1000' },
    };
    const readDetail = async (_app: string, _id: string, opts: { userCardContent: boolean }) => (
      opts.userCardContent ? null : { items: [{ body: { content: JSON.stringify({ elements: [[atNode, steerNode]] }) } }] }
    );
    await resolveEventCard(data as any, 'app_test', readDetail as any);
    const merged = parseEventMessage(data as any).parsed;
    expect(merged.content).toBe('@Claude Code @steer fix it');
    expect(steerDirectiveMentionNames(merged)).toEqual(['Claude Code']);
    expect(parseBotSteerDirective(merged.content, steerDirectiveMentionNames(merged)).requested).toBe(true);

    // If B's literal text wins the merge, an at-node discarded with A must not
    // authenticate that text as a steer directive.
    const divergentData = {
      sender: { sender_id: { open_id: 'ou_peer' }, sender_type: 'app' },
      message: { message_id: 'om_merged_divergent', message_type: 'interactive',
        content: JSON.stringify({ elements: [] }), chat_id: 'oc_chat', chat_type: 'group', create_time: '1000' },
    };
    const readDivergent = async (_app: string, _id: string, opts: { userCardContent: boolean }) => ({
      items: [{ body: { content: JSON.stringify(opts.userCardContent
        ? { elements: [{ tag: 'markdown', content: '@Claude Code @steer keep this literal' }] }
        : { elements: [[atNode]] }) } }],
    });
    await resolveEventCard(divergentData as any, 'app_test', readDivergent as any);
    const divergent = parseEventMessage(divergentData as any).parsed;
    expect(divergent.content).toBe('@Claude Code @steer keep this literal');
    expect(steerDirectiveMentionNames(divergent)).toEqual([]);
    expect(parseBotSteerDirective(divergent.content, steerDirectiveMentionNames(divergent)).requested).toBe(false);
  });

  it.each([
    { name: 'URL label', node: { text: 'https://example.com/mr/123', href: 'https://example.com/mr/123' }, expected: 'https://example.com/mr/123' },
    { name: 'missing label', node: { href: 'https://example.com/mr/123' }, expected: 'https://example.com/mr/123' },
    { name: 'empty label', node: { text: '', href: 'https://example.com/mr/123' }, expected: 'https://example.com/mr/123' },
    { name: 'null label', node: { text: null, href: 'https://example.com/mr/123' }, expected: 'https://example.com/mr/123' },
    { name: 'missing URL', node: { text: 'MR title' }, expected: 'MR title' },
    { name: 'empty URL', node: { text: 'MR title', href: '' }, expected: 'MR title' },
    { name: 'empty anchor', node: {}, expected: '' },
  ])('renders $name without losing or duplicating content', ({ node, expected }) => {
    const post = { content: [[{ tag: 'text', text: 'Before ' }, { tag: 'a', ...node }, { tag: 'text', text: ' after' }]] };
    expect(parseApiMessage(makeMsg('post', post)).content).toBe(`Before ${expected} after`);
    expect(parsePostEvent(post)).toBe(`Before ${expected} after`);
  });

  it('retains link destinations in authored text while excluding attachment metadata', () => {
    const post = {
      content: [[
        { tag: 'a', text: 'MR title', href: 'https://example.com/mr/123' },
        { tag: 'file', file_key: 'file_spec', file_name: 'spec.md' },
      ]],
    };
    expect(extractAuthoredMessageText('post', JSON.stringify(post))).toBe('MR title(https://example.com/mr/123)');
  });

  it('distinguishes posts with the same link label but different destinations', () => {
    const canonical = (href: string) => rawPlaceholderText('post', JSON.stringify({
      content: [[{ tag: 'a', text: 'MR title', href }]],
    }));
    expect(canonical('https://example.com/mr/123')).toContain('https://example.com/mr/123');
    expect(canonical('https://example.com/mr/123')).not.toBe(canonical('https://example.com/mr/456'));
  });

  it('renders post code block with fence boundaries for API and event messages', () => {
    const post = {
      zh_cn: {
        content: [[
          { tag: 'text', text: '前文' },
          { tag: 'code_block', language: 'JSON', text: 'print hello\n' },
          { tag: 'text', text: '后文' },
        ]],
      },
    };
    const expected = '前文\n```JSON\nprint hello\n```\n后文';

    expect(parseApiMessage(makeMsg('post', post)).content).toBe(expected);

    const event = {
      sender: { sender_id: { open_id: 'ou_user' }, sender_type: 'user' },
      message: {
        message_id: 'om_post_code',
        message_type: 'post',
        content: JSON.stringify(post),
        chat_id: 'oc_chat',
        chat_type: 'group',
        create_time: '1000',
      },
    };
    expect(parseEventMessage(event).parsed.content).toBe(expected);
  });

  it('keeps blank lines inside a post code block while collapsing them in prose', () => {
    const post = {
      content: [[
        { tag: 'text', text: '前文\n\n\n\n' },
        { tag: 'code_block', language: 'PLAIN_TEXT', text: 'alpha\n\n\n\nomega\n' },
        { tag: 'text', text: '\n\n\n后文' },
      ]],
    };
    const expected = '前文\n\n```PLAIN_TEXT\nalpha\n\n\n\nomega\n```\n\n后文';

    expect(parseApiMessage(makeMsg('post', post)).content).toBe(expected);
    expect(extractAuthoredMessageText('post', JSON.stringify(post))).toBe(expected);
  });

  it('collapses exactly three newlines in prose on both sides of a code block', () => {
    const post = {
      content: [[
        { tag: 'text', text: 'a\n\n\nb' },
        { tag: 'code_block', language: '', text: 'c' },
        { tag: 'text', text: 'd\n\n\ne' },
      ]],
    };
    const expected = 'a\n\nb\n```\nc\n```\nd\n\ne';

    expect(parseApiMessage(makeMsg('post', post)).content).toBe(expected);
    expect(extractAuthoredMessageText('post', JSON.stringify(post))).toBe(expected);
  });

  it('uses a longer fence when post code contains triple backticks', () => {
    const post = {
      content: [[
        { tag: 'code_block', language: 'md', text: 'before\n```\ninside\n```\nafter\n' },
      ]],
    };

    expect(parseApiMessage(makeMsg('post', post)).content).toBe('````md\nbefore\n```\ninside\n```\nafter\n````');
  });

  it('does not render unsupported post nodes as noisy text', () => {
    const post = {
      zh_cn: {
        content: [
          [
            { tag: 'text', text: '普通' },
            { tag: 'unknown_text', text: '未知文本' },
            { tag: 'unknown_object', value: { nested: true } },
          ],
          [
            { tag: 'a', text: '文档', href: 'https://example.com' },
            { tag: 'at', user_name: 'Alice' },
          ],
        ],
      },
    };

    expect(parseApiMessage(makeMsg('post', post)).content).toBe('普通\n文档(https://example.com)@Alice');
  });

  it('renders img tag in post body as [图片] placeholder when no numberer', () => {
    // Regression: previously dropped to empty string, hiding attached images
    // from `botmux thread messages` and misleading downstream readers.
    const post = {
      zh_cn: {
        title: '',
        content: [
          [{ tag: 'text', text: 'see attached:' }],
          [{ tag: 'img', image_key: 'img_v3_xxx', width: 100, height: 100 }],
        ],
      },
    };
    const result = parseApiMessage(makeMsg('post', post));
    expect(result.content).toBe('see attached:\n[图片]');
  });

  it('renders file tag in post body as [文件: name] placeholder', () => {
    const post = {
      zh_cn: {
        content: [
          [{ tag: 'text', text: 'doc:' }],
          [{ tag: 'file', file_key: 'file_xxx', file_name: 'spec.pdf' }],
        ],
      },
    };
    const result = parseApiMessage(makeMsg('post', post));
    expect(result.content).toBe('doc:\n[文件: spec.pdf]');
  });
});

// ─── Audio (voice) messages: placeholder + metadata extraction ────────────

describe('Audio message parsing', () => {
  it('renders audio content as [语音] placeholder via parseApiMessage', () => {
    const result = parseApiMessage(makeMsg('audio', { file_key: 'file_voice', duration: 2000 }));
    expect(result.msgType).toBe('audio');
    expect(result.content).toBe(AUDIO_PLACEHOLDER);
    expect(result.content).toBe('[语音]');
  });

  it('renders audio content as [语音] placeholder via parseEventMessage', () => {
    const event = {
      sender: { sender_id: { open_id: 'ou_user' }, sender_type: 'user' },
      message: {
        message_id: 'om_audio',
        message_type: 'audio',
        content: JSON.stringify({ file_key: 'file_voice', duration: 2000 }),
        chat_id: 'oc_chat',
        chat_type: 'group',
        create_time: '1000',
      },
    };
    const { parsed, resources } = parseEventMessage(event);
    expect(parsed.msgType).toBe('audio');
    expect(parsed.messageId).toBe('om_audio');
    expect(parsed.content).toBe('[语音]');
    // audio 不进 extractResources 的图片/文件清单
    expect(resources).toEqual([]);
  });

  it('never leaks raw file_key JSON into parsed content', () => {
    const raw = JSON.stringify({ file_key: 'file_secret', duration: 5000 });
    expect(parseApiMessage(makeMsg('audio', raw)).content).not.toContain('file_secret');
  });
});

describe('extractAudioMeta', () => {
  it('extracts file_key and durationMs from valid audio content', () => {
    expect(extractAudioMeta(JSON.stringify({ file_key: 'file_voice', duration: 2000 })))
      .toEqual({ fileKey: 'file_voice', durationMs: 2000 });
  });

  it('returns durationMs undefined when duration is absent', () => {
    expect(extractAudioMeta(JSON.stringify({ file_key: 'file_voice' })))
      .toEqual({ fileKey: 'file_voice', durationMs: undefined });
  });

  it('ignores non-number duration', () => {
    expect(extractAudioMeta(JSON.stringify({ file_key: 'file_voice', duration: '2s' })))
      .toEqual({ fileKey: 'file_voice', durationMs: undefined });
  });

  it('returns null for invalid JSON', () => {
    expect(extractAudioMeta('not json')).toBeNull();
  });

  it('returns null when file_key is missing', () => {
    expect(extractAudioMeta(JSON.stringify({ duration: 2000 }))).toBeNull();
  });

  it('returns null when file_key is empty or not a string', () => {
    expect(extractAudioMeta(JSON.stringify({ file_key: '' }))).toBeNull();
    expect(extractAudioMeta(JSON.stringify({ file_key: 123 }))).toBeNull();
  });
});

describe('extractResources: interactive cards', () => {
  it('should extract image_key from API format elements', () => {
    const card = {
      title: 'Card with images',
      elements: [
        [{ tag: 'img', image_key: 'img_v3_aaa' }, { tag: 'text', text: 'desc' }],
        [{ tag: 'img', image_key: 'img_v3_bbb' }],
      ],
    };
    const resources = extractResources('interactive', JSON.stringify(card));
    expect(resources).toHaveLength(2);
    expect(resources[0]).toEqual({ type: 'image', key: 'img_v3_aaa', name: 'img_v3_aaa.jpg' });
    expect(resources[1]).toEqual({ type: 'image', key: 'img_v3_bbb', name: 'img_v3_bbb.jpg' });
  });

  it('should return empty for card without images', () => {
    const card = { title: 'No images', elements: [[{ tag: 'text', text: 'hello' }]] };
    const resources = extractResources('interactive', JSON.stringify(card));
    expect(resources).toHaveLength(0);
  });

  it('should return empty for template cards', () => {
    const card = { type: 'template', data: { template_id: 'xxx' } };
    const resources = extractResources('interactive', JSON.stringify(card));
    expect(resources).toHaveLength(0);
  });
});

// ─── stripLeadingMentions ──────────────────────────────────────────────────

describe('stripLeadingMentions', () => {
  it('strips a single leading mention with multi-word name', () => {
    const out = stripLeadingMentions('@Botmux Oncall /oncall bind ~/iserver/botmux', [
      { name: 'Botmux Oncall' },
    ]);
    expect(out).toBe('/oncall bind ~/iserver/botmux');
  });

  it('strips multiple leading mentions in sequence', () => {
    const out = stripLeadingMentions('@Alice @Bob /restart', [
      { name: 'Alice' },
      { name: 'Bob' },
    ]);
    expect(out).toBe('/restart');
  });

  it('leaves content untouched when there is no leading mention', () => {
    const out = stripLeadingMentions('hello @Bot how are you', [{ name: 'Bot' }]);
    expect(out).toBe('hello @Bot how are you');
  });

  it('falls back to single-word @<word> regex when no mentions list given', () => {
    const out = stripLeadingMentions('@bot /status', undefined);
    expect(out).toBe('/status');
  });

  it('preserves trailing content unchanged when stripping', () => {
    const out = stripLeadingMentions('@Botmux 介绍下当前项目', [{ name: 'Botmux' }]);
    expect(out).toBe('介绍下当前项目');
  });

  it('strips prefix-overlapping names by length-desc so "@Claude分身" wins over "@Claude"', () => {
    // Regression: chain @Claude @Claude分身 @CoCo /close — naive iteration
    // matches "@Claude" first, slices 7 chars, leaves "分身 @CoCo /close"
    // which never rematches and silently breaks /close detection.
    const out = stripLeadingMentions('@Claude @Claude分身 @CoCo /close', [
      { name: 'Claude' },
      { name: 'Claude分身' },
      { name: 'CoCo' },
    ]);
    expect(out).toBe('/close');
  });
});

// ─── Shared numberer: cmdQuoted invariant ─────────────────────────────────
// cmdQuoted renders a single quoted message by chaining extractResources →
// parseApiMessage. Both calls must share one numberer so the `[图片 N]`
// placeholders inside the rendered `content` align 1:1 with the indices of
// the returned `resources` array. If they used independent numberers
// (the bug Codex caught), a multi-image post would emit `[图片 1] [图片 2]`
// inside content but resources[0]/resources[1] would still be the same two
// keys — alignment LOOKS right by accident at N=2 but breaks the moment we
// add a 2nd numbering source (e.g. nested merge_forward).

describe('cmdQuoted shared-numberer invariant', () => {
  it('post with two images: [图片 1]/[图片 2] in content map to resources[0]/[1] keys when one numberer is shared', () => {
    const postContent = JSON.stringify({
      zh_cn: {
        title: '截图',
        content: [
          [{ tag: 'text', text: '第一张：' }, { tag: 'img', image_key: 'img_aaa' }],
          [{ tag: 'text', text: '第二张：' }, { tag: 'img', image_key: 'img_bbb' }],
        ],
      },
    });
    const msg = {
      message_id: 'om_post',
      msg_type: 'post',
      create_time: '1000',
      sender: { id: 'ou_u', sender_type: 'user' },
      body: { content: postContent },
    };

    // Match the cmdQuoted call order exactly: extractResources first, then
    // parseApiMessage. Same numberer instance threaded through both.
    const numberer = createImgNumberer();
    const resources = extractResources(msg.msg_type, msg.body.content, numberer);
    const parsed = parseApiMessage(msg, numberer);

    expect(resources).toEqual([
      { type: 'image', key: 'img_aaa', name: 'img_aaa.jpg' },
      { type: 'image', key: 'img_bbb', name: 'img_bbb.jpg' },
    ]);
    expect(parsed.content).toContain('[图片 1]');
    expect(parsed.content).toContain('[图片 2]');
    expect(parsed.content.indexOf('[图片 1]')).toBeLessThan(parsed.content.indexOf('[图片 2]'));
  });

  it('post with one image + one file: image and file counters are independent ([图片 1] + [文件 1])', () => {
    // Regression: extractResources used to share a global counter so this
    // would emit `[图片 1]` + `[文件 2]`, but formatAttachmentsHint emits
    // <image n="1"> + <file n="1"> — the bot saw [文件 2] in prompt but only
    // <file n="1"> in attachments and read the wrong file. Per-type counters
    // align placeholders with the attachment footer.
    const postContent = JSON.stringify({
      zh_cn: {
        title: '混合',
        content: [
          [{ tag: 'text', text: '图：' }, { tag: 'img', image_key: 'img_aaa' }],
          [{ tag: 'text', text: '文件：' }, { tag: 'file', file_key: 'file_bbb', file_name: 'spec.pdf' }],
        ],
      },
    });
    const msg = {
      message_id: 'om_mixed',
      msg_type: 'post',
      create_time: '1000',
      sender: { id: 'ou_u', sender_type: 'user' },
      body: { content: postContent },
    };
    const numberer = createImgNumberer();
    const resources = extractResources(msg.msg_type, msg.body.content, numberer);
    const parsed = parseApiMessage(msg, numberer);
    expect(resources).toEqual([
      { type: 'image', key: 'img_aaa', name: 'img_aaa.jpg' },
      { type: 'file', key: 'file_bbb', name: 'spec.pdf' },
    ]);
    expect(parsed.content).toContain('[图片 1]');
    expect(parsed.content).toContain('[文件 1: spec.pdf]');
  });

  it('image message: [图片 1] in content matches the single resource', () => {
    const imgContent = JSON.stringify({ image_key: 'img_zzz' });
    const msg = {
      message_id: 'om_img',
      msg_type: 'image',
      create_time: '1000',
      sender: { id: 'ou_u', sender_type: 'user' },
      body: { content: imgContent },
    };
    const numberer = createImgNumberer();
    const resources = extractResources(msg.msg_type, msg.body.content, numberer);
    const parsed = parseApiMessage(msg, numberer);
    expect(resources).toEqual([{ type: 'image', key: 'img_zzz', name: 'img_zzz.jpg' }]);
    expect(parsed.content).toBe('[图片 1]');
  });

  it('post with a top-level files array extracts the upload for download', () => {
    // Real Feishu shape observed when a user attaches an MD file to a rich-text
    // message: the body only carries the @ mention, while the upload descriptor
    // is a sibling of `content`/`content_v2`. It must still reach the shared
    // resource downloader; otherwise agents see the @ but no attachment path.
    const postContent = JSON.stringify({
      title: '',
      content: [[{ tag: 'at', user_id: '@_user_1', user_name: 'agent' }]],
      content_v2: [[{ tag: 'at', user_id: '@_user_1', user_name: 'agent' }]],
      files: [{
        file_key: 'file_v3_top_level',
        file_name: 'brief.md',
        is_folder: false,
      }],
    });
    const msg = {
      message_id: 'om_post_top_level_file',
      msg_type: 'post',
      create_time: '1000',
      sender: { id: 'ou_u', sender_type: 'user' },
      body: { content: postContent },
    };

    const numberer = createImgNumberer();
    const resources = extractResources(msg.msg_type, msg.body.content, numberer);
    const parsed = parseApiMessage(msg, numberer);

    expect(resources).toEqual([{
      type: 'file',
      key: 'file_v3_top_level',
      name: 'brief.md',
    }]);
    expect(parsed.content).toBe('@agent');
  });
});

// ─── parseEventMessage: parentId surfacing for quote-reply ────────────────

describe('parseEventMessage: parentId surfacing', () => {
  function makeEvent(extras: Partial<{ parent_id: string; root_id: string }>) {
    return {
      sender: { sender_id: { open_id: 'ou_user' }, sender_type: 'user' },
      message: {
        message_id: 'om_msg',
        message_type: 'text',
        content: JSON.stringify({ text: 'hello' }),
        chat_id: 'oc_chat',
        chat_type: 'group',
        create_time: '1000',
        ...extras,
      },
    };
  }

  it('surfaces parent_id on the parsed message when the user used quote-reply', () => {
    const { parsed } = parseEventMessage(makeEvent({ parent_id: 'om_quoted', root_id: 'om_quoted' }));
    expect(parsed.parentId).toBe('om_quoted');
  });

  it('leaves parentId undefined when the event has no parent_id', () => {
    const { parsed } = parseEventMessage(makeEvent({}));
    expect(parsed.parentId).toBeUndefined();
  });

  it('treats empty-string parent_id as absent', () => {
    const { parsed } = parseEventMessage(makeEvent({ parent_id: '' }));
    expect(parsed.parentId).toBeUndefined();
  });
});

describe('parseEventMessage: shared resource numbering', () => {
  const makeImageEvent = (messageId: string, imageKey: string) => ({
    sender: { sender_id: { open_id: 'ou_user' }, sender_type: 'user' },
    message: {
      message_id: messageId,
      message_type: 'image',
      content: JSON.stringify({ image_key: imageKey }),
      chat_id: 'oc_chat',
      chat_type: 'group',
      create_time: '1000',
    },
  });

  it('continues numbering and deduplicates resources across paired events', () => {
    const numberer = createImgNumberer();
    const first = parseEventMessage(makeImageEvent('om_first', 'img_a'), numberer);
    const second = parseEventMessage(makeImageEvent('om_second', 'img_b'), numberer);
    const duplicate = parseEventMessage(makeImageEvent('om_third', 'img_a'), numberer);

    expect(first.parsed.content).toBe('[图片 1]');
    expect(second.parsed.content).toBe('[图片 2]');
    expect(duplicate.parsed.content).toBe('[图片 1]');
    expect(duplicate.resources).toEqual([]);
  });
});

// ─── mentionOpenId: tolerate both Lark mention.id shapes ──────────────────
//
// WS event (im.message.receive_v1) → id is an OBJECT { open_id, ... }.
// REST API (im.message.get / list) → id is a bare STRING "ou_xxx" + id_type.
// The helper must read open_id from either so a Lark shape convergence can't
// silently break @-detection.

describe('mentionOpenId', () => {
  it('reads open_id from the WS event object form', () => {
    expect(mentionOpenId({ id: { open_id: 'ou_abc', union_id: 'on_x', user_id: '' } })).toBe('ou_abc');
  });

  it('reads the bare string form when id_type is open_id', () => {
    expect(mentionOpenId({ id: 'ou_abc', id_type: 'open_id' })).toBe('ou_abc');
  });

  it('reads the bare string form when id_type is absent (mentions are open_id-keyed)', () => {
    expect(mentionOpenId({ id: 'ou_abc' })).toBe('ou_abc');
  });

  it('returns undefined for a string id whose id_type is not open_id', () => {
    // union_id/user_id strings (possible without open_id scope) must not be
    // returned as an open_id and mis-compared against a botOpenId.
    expect(mentionOpenId({ id: 'on_abc', id_type: 'union_id' })).toBeUndefined();
    expect(mentionOpenId({ id: 'b199821f', id_type: 'user_id' })).toBeUndefined();
  });

  it('returns undefined for empty / missing ids', () => {
    expect(mentionOpenId({ id: { open_id: '' } })).toBeUndefined();
    expect(mentionOpenId({ id: '' })).toBeUndefined();
    expect(mentionOpenId({ id: null })).toBeUndefined();
    expect(mentionOpenId({})).toBeUndefined();
    expect(mentionOpenId(undefined)).toBeUndefined();
    expect(mentionOpenId(null)).toBeUndefined();
  });
});

describe('parseEventMessage: mention identity formats', () => {
  function makeMentionEvent(mention: any) {
    return {
      sender: { sender_id: { open_id: 'ou_user' }, sender_type: 'user' },
      message: {
        message_id: 'om_msg',
        message_type: 'text',
        content: JSON.stringify({ text: '@BotA hello' }),
        chat_id: 'oc_chat',
        chat_type: 'group',
        create_time: '1000',
        mentions: [mention],
      },
    };
  }

  it('surfaces openId from the WS event object form', () => {
    const { parsed } = parseEventMessage(makeMentionEvent({
      key: '@_bot',
      name: 'BotA',
      id: { open_id: 'ou_bot_a_open_id' },
    }));
    expect(parsed.mentions?.[0]).toMatchObject({
      key: '@_bot',
      name: 'BotA',
      openId: 'ou_bot_a_open_id',
    });
  });

  it('keeps string open_id mention ids as openId', () => {
    const { parsed } = parseEventMessage(makeMentionEvent({
      key: '@_bot',
      name: 'BotA',
      id: 'ou_bot_a_open_id',
    }));
    expect(parsed.mentions?.[0]).toMatchObject({
      key: '@_bot',
      name: 'BotA',
      openId: 'ou_bot_a_open_id',
    });
  });

  it('does not expose app_id mention ids as openId', () => {
    const { parsed } = parseEventMessage(makeMentionEvent({
      key: '@_bot',
      name: 'BotA',
      id: 'app-bot-a',
      id_type: 'app_id',
    }));
    expect(parsed.mentions?.[0]).toMatchObject({
      key: '@_bot',
      name: 'BotA',
      idType: 'app_id',
    });
    expect(parsed.mentions?.[0].openId).toBeUndefined();
  });
});

// ─── messageMentionsBot: single-source @-gate across realtime/poll/preview ──
// Regression guard: this replaced three ad-hoc @-detections. It MUST recognize
// every mention shape the old realtime code did (5 app_id forms + open_id, WS
// object + REST bare-string) and scan inline `at` tags in BOTH content (realtime
// event) and body.content (REST message-list). Table-driven so a dropped shape
// announces itself.
describe('messageMentionsBot', () => {
  const BOT_OPEN = 'ou_this_bot';
  const BOT_APP = 'cli_this_bot';

  it('uses only the rendered translation for inline mentions in events and REST messages', () => {
    const content = JSON.stringify({
      ja_jp: { content: [[{ tag: 'at', user_id: BOT_OPEN, user_name: 'Bot' }]] },
      zh_cn: { content: [[{ tag: 'at', user_id: 'ou_other', user_name: 'Other' }]] },
    });
    expect(extractPostAtParticipants({ content }).map(m => m.openId)).toEqual([BOT_OPEN]);
    for (const message of [{ content }, { body: { content } }]) {
      expect(messageMentionsBot(message, undefined, BOT_OPEN)).toBe(true);
      expect(messageMentionsBot(message, undefined, 'ou_other')).toBe(false);
    }
  });

  const matchCases: Array<[string, any]> = [
    ['WS object open_id', { mentions: [{ id: { open_id: BOT_OPEN } }] }],
    ['REST bare-string open_id + id_type', { mentions: [{ id: BOT_OPEN, id_type: 'open_id' }] }],
    ['REST bare-string open_id (no id_type)', { mentions: [{ id: BOT_OPEN }] }],
    ['app_id: top-level snake_case', { mentions: [{ app_id: BOT_APP }] }],
    ['app_id: top-level camelCase', { mentions: [{ appId: BOT_APP }] }],
    ['app_id: id string + id_type', { mentions: [{ id: BOT_APP, id_type: 'app_id' }] }],
    ['app_id: id string + camelCase idType', { mentions: [{ id: BOT_APP, idType: 'app_id' }] }],
    ['app_id: id object', { mentions: [{ id: { app_id: BOT_APP } }] }],
    ['inline at in realtime content', { content: JSON.stringify({ zh_cn: { content: [[{ tag: 'at', user_id: BOT_OPEN }]] } }) }],
    ['inline at in REST body.content', { body: { content: JSON.stringify({ zh_cn: { content: [[{ tag: 'at', user_id: BOT_OPEN }]] } }) } }],
  ];
  for (const [label, message] of matchCases) {
    it(`matches: ${label}`, () => {
      expect(messageMentionsBot(message, BOT_APP, BOT_OPEN)).toBe(true);
    });
  }

  const noMatchCases: Array<[string, any]> = [
    ['a different user open_id', { mentions: [{ id: { open_id: 'ou_someone_else' } }] }],
    ['a different bot app_id', { mentions: [{ app_id: 'cli_other_bot' }] }],
    ['no mentions and no inline at', { content: JSON.stringify({ text: 'hello' }) }],
    ['inline at for another user', { body: { content: JSON.stringify({ zh_cn: { content: [[{ tag: 'at', user_id: 'ou_someone_else' }]] } }) } }],
    ['empty message', {}],
  ];
  for (const [label, message] of noMatchCases) {
    it(`does not match: ${label}`, () => {
      expect(messageMentionsBot(message, BOT_APP, BOT_OPEN)).toBe(false);
    });
  }

  it('returns false when neither botOpenId nor larkAppId is known', () => {
    expect(messageMentionsBot({ mentions: [{ id: { open_id: BOT_OPEN } }] }, undefined, undefined)).toBe(false);
  });

  it('matches an app_id mention even when botOpenId is not yet resolved', () => {
    expect(messageMentionsBot({ mentions: [{ app_id: BOT_APP }] }, BOT_APP, undefined)).toBe(true);
  });
});

describe('extractPostAtParticipants (post inline @ → routing-only participants)', () => {
  const post = (nodes: any[]) => ({ content: JSON.stringify({ zh_cn: { title: '', content: [nodes] } }) });

  it('classifies ou_ → openId, cli_ → appId, carries user_name', () => {
    const out = extractPostAtParticipants(post([
      { tag: 'text', text: 'hi ' },
      { tag: 'at', user_id: 'ou_human', user_name: '张三' },
      { tag: 'at', user_id: 'cli_bot', user_name: 'OtherBot' },
    ]));
    expect(out).toEqual([
      { key: '@_post_at_1', name: '张三', openId: 'ou_human', idType: 'open_id' },
      { key: '@_post_at_2', name: 'OtherBot', appId: 'cli_bot', idType: 'app_id' },
    ]);
  });

  it('an `all` inline at is surfaced WITHOUT an executable id (→ core marks incomplete)', () => {
    const out = extractPostAtParticipants(post([{ tag: 'at', user_id: 'all', user_name: '所有人' }]));
    expect(out).toHaveLength(1);
    expect(out[0].openId).toBeUndefined();
    expect(out[0].appId).toBeUndefined();
  });

  it('non-post shapes / parse errors → empty', () => {
    expect(extractPostAtParticipants({ content: '{"text":"plain"}' })).toEqual([]);
    expect(extractPostAtParticipants({ content: 'null' })).toEqual([]);
    expect(extractPostAtParticipants({ content: 'not json' })).toEqual([]);
    expect(extractPostAtParticipants(undefined)).toEqual([]);
  });
});

// ─── stripBotMentions（话题指令头的前置步骤：按身份剥、不限位置）─────────────

describe('stripBotMentions', () => {
  const SELF = { botOpenId: 'ou_self_bot', larkAppId: 'cli_self_app' };
  const selfMention = { name: 'Claude', openId: 'ou_self_bot' };
  const otherBot = { name: 'Codex', openId: 'ou_other_bot' };
  const human = { name: '张三', openId: 'ou_human' };

  it('剥掉句中与句尾的本 bot @', () => {
    expect(stripBotMentions('标题 /t 干活 @Claude', [selfMention], SELF)).toBe('标题 /t 干活');
    expect(stripBotMentions('标题 @Claude /t 干活', [selfMention], SELF)).toBe('标题 /t 干活');
    expect(stripBotMentions('@Claude 标题 /t 干活 @Claude', [selfMention], SELF)).toBe('标题 /t 干活');
  });

  it('保留其他成员 / 其它 bot 的 @ —— 那是正文内容', () => {
    expect(stripBotMentions('/t 让 @Codex 也看看 @Claude', [selfMention, otherBot], SELF))
      .toBe('/t 让 @Codex 也看看');
    expect(stripBotMentions('/t @张三 你怎么看 @Claude', [selfMention, human], SELF))
      .toBe('/t @张三 你怎么看');
  });

  it('按 app_id 形式的 @ 也能认出自己', () => {
    const appMention = { name: 'Claude', id: { app_id: 'cli_self_app' }, id_type: 'app_id' };
    expect(stripBotMentions('/t 干活 @Claude', [appMention], SELF)).toBe('/t 干活');
  });

  it('长名字优先，避免短名把长名吃掉半截', () => {
    const long = { name: 'Claude分身', openId: 'ou_self_bot' };
    const short = { name: 'Claude', openId: 'ou_self_bot' };
    expect(stripBotMentions('@Claude @Claude分身 /t 干活', [short, long], SELF)).toBe('/t 干活');
  });

  it('认不出本 bot（无 mentions / 全是别人）→ 原样返回', () => {
    expect(stripBotMentions('/t 干活 @Claude', undefined, SELF)).toBe('/t 干活 @Claude');
    expect(stripBotMentions('/t 干活 @Codex', [otherBot], SELF)).toBe('/t 干活 @Codex');
  });

  it('保留正文换行，只压同一行内的空白', () => {
    expect(stripBotMentions('标题\n/t @Claude 第一行\n  第二行', [selfMention], SELF))
      .toBe('标题\n/t 第一行\n  第二行');
  });

  // 复审 P2（#5808）：本 bot 短名是他人长名前缀时，正则不能吃掉他人名字的前半截。
  it('不把他人更长名字的前缀当成本 bot 名字剥掉（Bot vs BotHelper）', () => {
    const bot = { name: 'Bot', openId: 'ou_bot' };
    const botHelper = { name: 'BotHelper', openId: 'ou_other_bot' };
    // 他人长名在前、本 bot 短名在后
    expect(stripBotMentions('/rename @BotHelper @Bot', [botHelper, bot], { botOpenId: 'ou_bot' }))
      .toBe('/rename @BotHelper');
    // 本 bot 在前、他人长名在后
    expect(stripBotMentions('@Bot @BotHelper 看一下', [bot, botHelper], { botOpenId: 'ou_bot' }))
      .toBe('@BotHelper 看一下');
    // 带正文参数的真实形态
    expect(stripBotMentions('/rename prefix @BotHelper @Bot', [botHelper, bot], { botOpenId: 'ou_bot' }))
      .toBe('/rename prefix @BotHelper');
  });

  it('同名同时指向本 bot 与他人时保守保留，不猜归属', () => {
    const selfSame = { name: 'Bot', openId: 'ou_bot' };
    const otherSame = { name: 'Bot', openId: 'ou_other_bot' };
    expect(stripBotMentions('/x @Bot', [selfSame, otherSame], { botOpenId: 'ou_bot' }))
      .toBe('/x @Bot');
  });

  it('@本 bot 后直接黏 CJK 正文仍剥掉（不得用字符边界误伤）', () => {
    expect(stripBotMentions('@Claude你好 /stop', [selfMention], SELF)).toBe('你好 /stop');
  });

  it('匹配表格转义后的本 bot 名字，并保留他人身份与换行形式', () => {
    const self = { name: 'Bot|Ops', openId: 'ou_bot' };
    const other = { name: 'Bot|Ops', openId: 'ou_other_bot' };
    const table = (cell: string) => [
      '| C |',
      '| --- |',
      `| ${cell} |`,
    ].join('\n');
    const input = table('@Bot\\|Ops /status');

    expect(stripBotMentions(input, [self], { botOpenId: 'ou_bot' }))
      .toBe(table('/status'));
    expect(stripBotMentions(input, [self, other], { botOpenId: 'ou_bot' }))
      .toBe(input);
    expect(stripBotMentions(input, [other], { botOpenId: 'ou_bot' }))
      .toBe(input);

    for (const [name, renderedName] of [
      ['Bot\\Ops', '@Bot\\\\Ops'],
      ['Bot\nOps', '@Bot<br>Ops'],
    ] as const) {
      expect(stripBotMentions(table(`${renderedName} /status`), [{ name, openId: 'ou_bot' }], { botOpenId: 'ou_bot' }))
        .toBe(table('/status'));
    }
  });
});

// ─── stripCommandLaneMentions（两条 daemon 命令入口共用的命令车道归一化）─────
// 回归 #5808：命令尾部的本 bot @ 曾只被 stripLeadingMentions 放过，变成多余的
// 命令参数（如 /login bytedcli eu-ttp @bot 被当成多了一个 token）。
describe('stripCommandLaneMentions', () => {
  const SELF = { botOpenId: 'ou_self_bot', larkAppId: 'cli_self_app' };
  const selfMention = { name: '测试机器人', openId: 'ou_self_bot', appId: 'cli_self_app' };
  const otherBot = { name: '其他机器人', openId: 'ou_other_bot' };
  const human = { name: '张三', openId: 'ou_human' };

  it('剥掉命令尾部的本 bot @（#5808 原始场景）', () => {
    expect(stripCommandLaneMentions('/login bytedcli eu-ttp @测试机器人', [selfMention], SELF))
      .toBe('/login bytedcli eu-ttp');
  });

  it('开头的本 bot @ 与尾部的本 bot @ 都剥掉', () => {
    expect(stripCommandLaneMentions('@测试机器人 /login bytedcli eu-ttp', [selfMention], SELF))
      .toBe('/login bytedcli eu-ttp');
    expect(stripCommandLaneMentions('@测试机器人 /login bytedcli @测试机器人', [selfMention], SELF))
      .toBe('/login bytedcli');
  });

  it('句中的本 bot @ 剥掉且不粘连两侧文字', () => {
    expect(stripCommandLaneMentions('/login bytedcli @测试机器人 eu-ttp', [selfMention], SELF))
      .toBe('/login bytedcli eu-ttp');
  });

  it('保留其他成员 / 其它 bot 的 @ —— 它们可能是命令参数', () => {
    expect(stripCommandLaneMentions('/grant @张三 @测试机器人', [human, selfMention], SELF))
      .toBe('/grant @张三');
    expect(stripCommandLaneMentions('/x 让 @其他机器人 处理 @测试机器人', [otherBot, selfMention], SELF))
      .toBe('/x 让 @其他机器人 处理');
  });

  it('开头连续的任意身份 @ 仍按位置剥掉（兼容 @bot /cmd）', () => {
    expect(stripCommandLaneMentions('@其他机器人 @测试机器人 /stop', [otherBot, selfMention], SELF))
      .toBe('/stop');
  });

  it('mentions 缺失时只做前导兜底，不臆造尾部身份', () => {
    expect(stripCommandLaneMentions('/login bytedcli eu-ttp @测试机器人', undefined, SELF))
      .toBe('/login bytedcli eu-ttp @测试机器人');
    expect(stripCommandLaneMentions('@测试机器人 /login', undefined, SELF))
      .toBe('/login');
  });

  it('mentions 里没有匹配本 bot 的身份时，尾部 @ 原样保留', () => {
    expect(stripCommandLaneMentions('/login x @其他机器人', [otherBot], SELF))
      .toBe('/login x @其他机器人');
  });

  it('对同一文本重复归一化结果不变（与话题头二次剥离幂等）', () => {
    const once = stripCommandLaneMentions('/login bytedcli @测试机器人', [selfMention], SELF);
    expect(stripCommandLaneMentions(once, [selfMention], SELF)).toBe(once);
  });

  // 复审 P2：本 bot 短名是他人长名前缀时，命令名本身不得被改写。
  it('Bot/BotHelper 前缀碰撞时命令名与他人提及都完整保留', () => {
    const selfBot = { name: 'Bot', openId: 'ou_bot' };
    const botHelper = { name: 'BotHelper', openId: 'ou_other_bot' };
    const self = { botOpenId: 'ou_bot', larkAppId: 'cli_self_app' };
    expect(stripCommandLaneMentions('/rename @BotHelper @Bot', [botHelper, selfBot], self))
      .toBe('/rename @BotHelper');
    expect(stripCommandLaneMentions('/rename prefix @BotHelper @Bot', [botHelper, selfBot], self))
      .toBe('/rename prefix @BotHelper');
    // 首 token 命令名绝不能被粘成 /renameHelper
    const lane = stripCommandLaneMentions('/rename @BotHelper @Bot', [botHelper, selfBot], self);
    expect(lane.split(/\s+/, 1)[0]).toBe('/rename');
  });
});


/**
 * isPlaceholderOnlyText —— 「这段文本除了『发了个附件』之外没有任何信息」。
 *
 * 调用方是会话群 AI 命名的种子闸：命中就不改名。判错的代价不对称——漏判（该剥
 * 没剥）会让群被焊死在一个空洞错名上且不可逆，错判（不该剥却剥了）只是晚几秒
 * 改名，所以带真实文字的占位符一律保留。
 */
describe('isPlaceholderOnlyText', () => {
  it('裸占位符（含带编号的）判为零信息', () => {
    for (const s of [
      '[图片]', '[图片 1]', '[图片 12]',
      '[文件]', '[文件 1]',
      '[语音]', AUDIO_PLACEHOLDER,
      '[卡片]', '[卡片 (模板)]',
      '[合并转发消息]',
      CARD_EMBEDDED_PLACEHOLDER,
    ]) {
      expect(isPlaceholderOnlyText(s), s).toBe(true);
    }
  });

  it('多个占位符拼在一起仍是零信息（相册 / 多附件）', () => {
    expect(isPlaceholderOnlyText('[图片 1][图片 2]')).toBe(true);
    expect(isPlaceholderOnlyText('[图片 1]\n[文件 2]\n[语音]')).toBe(true);
  });

  it('带真实文字的占位符**不是**零信息——文件名/alt/卡片标题就是标题来源', () => {
    for (const s of [
      '[文件 1: 季度汇报.pdf]',
      '[文件: 季度汇报.pdf]',
      '[图片 2: 报警前30分钟今(红)昨(蓝)同比]',
      '[卡片: 发布单 #123]',
      '[标签: P0]',
      '[输入框: 收件人]',
      '[确认发布]',
    ]) {
      expect(isPlaceholderOnlyText(s), s).toBe(false);
    }
  });

  it('占位符 + 正文 → 有信息（图文混排不能被误杀）', () => {
    expect(isPlaceholderOnlyText('看这张图 [图片 1]')).toBe(false);
    expect(isPlaceholderOnlyText('[图片 1] 帮我看下报错')).toBe(false);
  });

  it('空串不算零信息占位符（「没内容」与「只有占位符」是两回事，各自有调用方）', () => {
    expect(isPlaceholderOnlyText('')).toBe(false);
    expect(isPlaceholderOnlyText('   \n ')).toBe(false);
  });

  it('普通文本不受影响', () => {
    expect(isPlaceholderOnlyText('帮我排查数据库连接池')).toBe(false);
    expect(isPlaceholderOnlyText('图片里的报错是什么意思')).toBe(false);
  });
});


describe('video resources and shared numbering', () => {
  function parseWithResources(type: string, content: object) {
    const msg = makeMsg(type, content);
    const numberer = createImgNumberer();
    const resources = extractResources(type, msg.body.content, numberer);
    return { resources, text: parseApiMessage(msg, numberer).content };
  }

  it('downloads a top-level media body instead of its poster', () => {
    const result = parseWithResources('media', { file_key: 'body_a', image_key: 'poster', duration: 4000 });
    expect(result.resources).toEqual([{ type: 'video', key: 'body_a', name: 'body_a.mp4' }]);
    expect(result.text).toBe('[视频 1]');
  });

  it.each(['media', 'post'])('keeps poster-only %s media as an image', (type) => {
    const node = { tag: 'media', image_key: 'poster' };
    const content = type === 'post' ? { content: [[node]] } : node;
    const result = parseWithResources(type, content);
    expect(result.resources).toEqual([{ type: 'image', key: 'poster', name: 'poster.jpg' }]);
    expect(result.text).toBe('[图片 1]');
  });

  it('numbers distinct video bodies sharing a poster, deduplicates repeated bodies, and preserves image/file counters', () => {
    const result = parseWithResources('post', { zh_cn: { title: '', content: [[
      { tag: 'media', file_key: 'body_a', image_key: 'poster' },
      { tag: 'media', file_key: 'body_b', image_key: 'poster' },
      { tag: 'media', file_key: 'body_a', image_key: 'another_poster' },
      { tag: 'img', image_key: 'poster' },
      { tag: 'file', file_key: 'pdf', file_name: 'spec.pdf' },
      { tag: 'file', file_key: 'body_a', file_name: 'again.MP4' },
    ]] } });
    expect(result.resources).toEqual([
      { type: 'video', key: 'body_a', name: 'body_a.mp4' },
      { type: 'video', key: 'body_b', name: 'body_b.mp4' },
      { type: 'image', key: 'poster', name: 'poster.jpg' },
      { type: 'file', key: 'pdf', name: 'spec.pdf' },
    ]);
    expect(result.text).toBe('[视频 1][视频 2][视频 1][图片 1][文件 1: spec.pdf][视频 1: again.MP4]');
  });

  it.each(['clip.MOV', '记录.mp4', 'recording.webm'])('classifies file upload %s as video with the matching placeholder', (file_name) => {
    const result = parseWithResources('file', { file_key: 'movie', file_name });
    expect(result.resources).toEqual([{ type: 'video', key: 'movie', name: file_name }]);
    expect(result.text).toBe(`[视频 1: ${file_name}]`);
  });

  it('leaves ordinary files and images unchanged', () => {
    const file = parseWithResources('file', { file_key: 'doc', file_name: 'notes.mp4.txt' });
    expect(file.resources).toEqual([{ type: 'file', key: 'doc', name: 'notes.mp4.txt' }]);
    expect(file.text).toBe('[文件 1: notes.mp4.txt]');
    const image = parseWithResources('image', { image_key: 'img' });
    expect(image.resources).toEqual([{ type: 'image', key: 'img', name: 'img.jpg' }]);
    expect(image.text).toBe('[图片 1]');
  });

  it('deduplicates a video file represented in both post nodes and sibling uploads', () => {
    const result = parseWithResources('post', {
      content: [[{ tag: 'file', file_key: 'movie', file_name: 'clip.mp4' }]],
      files: [{ file_key: 'movie', file_name: 'clip.mp4' }],
    });
    expect(result.resources).toEqual([{ type: 'video', key: 'movie', name: 'clip.mp4' }]);
    expect(result.text).toBe('[视频 1: clip.mp4]');
  });

  it('uses the video body identity for live events as well as history', () => {
    const { parsed, resources } = parseEventMessage({
      sender: { sender_id: { open_id: 'ou_user' }, sender_type: 'user' },
      message: { message_id: 'om_video', message_type: 'media',
        content: JSON.stringify({ file_key: 'movie', image_key: 'poster' }),
        chat_id: 'oc_chat', chat_type: 'group', create_time: '1000' },
    });
    expect(resources).toEqual([{ type: 'video', key: 'movie', name: 'movie.mp4' }]);
    expect(parsed.content).toBe('[视频 1]');
  });
});


describe('video placeholder and ambiguous file extensions', () => {
  it('does not use a video-only placeholder as an authored topic title', () => {
    expect(isPlaceholderOnlyText('[视频]')).toBe(true);
    expect(isPlaceholderOnlyText('[视频 1][图片 1]')).toBe(true);
    expect(isPlaceholderOnlyText('分析视频 [视频 1]')).toBe(false);
  });
  it('keeps TypeScript source uploads as files rather than guessing an MPEG stream', () => {
    expect(extractResources('file', JSON.stringify({ file_key: 'source', file_name: 'main.ts' })))
      .toEqual([{ type: 'file', key: 'source', name: 'main.ts' }]);
  });
});

describe('resolveMentions & card <at id=...> tags', () => {
  it('resolves <at id=ou_xxx></at> to @Name with exact openId match', () => {
    const text = '<at id=ou_pure></at> 请看一下这个 PR';
    const mentions = [{ key: '@_user_1', name: 'Pure(pi)', openId: 'ou_pure' }];
    expect(resolveMentions(text, mentions)).toBe('@Pure(pi) 请看一下这个 PR');
  });

  it('resolves <at id=ou_xxx></at> to @Name via positional mention in cross-app card scenarios', () => {
    // In cross-app card forwarding, the sender wrote <at id=ou_from_sender>,
    // but receiver gets mentions with its own app-scoped openId.
    const text = '<at id=ou_sender_view_pure></at> PR #1818 请复审';
    const mentions = [{ key: '@_user_1', name: 'Pure(pi)', openId: 'ou_receiver_view_pure' }];
    expect(resolveMentions(text, mentions)).toBe('@Pure(pi) PR #1818 请复审');
  });

  it('resolves <at id=all></at> to @所有人', () => {
    expect(resolveMentions('<at id=all></at> 所有人注意')).toBe('@所有人 所有人注意');
    expect(resolveMentions('<at id="all"></at> 所有人注意')).toBe('@所有人 所有人注意');
    expect(resolveMentions('<at id=all/> 所有人注意')).toBe('@所有人 所有人注意');
    expect(resolveMentions('<at user_id="all"></at> 所有人注意')).toBe('@所有人 所有人注意');
  });

  it('resolves <at id=ou_xxx>Pure(pi)</at> with inner text when no mentions list given', () => {
    const text = '<at id=ou_pure>Pure(pi)</at> 复审通过';
    expect(resolveMentions(text)).toBe('@Pure(pi) 复审通过');
  });

  it('resolves multiple <at ...> tags maintaining order and pairing', () => {
    const text = '<at id=ou_1></at> 请协助 <at id=ou_2></at> 排查';
    const mentions = [
      { key: '@_user_1', name: 'Alice', openId: 'ou_diff_1' },
      { key: '@_user_2', name: 'Bob', openId: 'ou_diff_2' },
    ];
    expect(resolveMentions(text, mentions)).toBe('@Alice 请协助 @Bob 排查');
  });

  it('resolves interactive card messages with <at id=ou_xxx></at> via parseEventMessage', () => {
    const card = {
      schema: '2.0',
      body: {
        elements: [
          {
            tag: 'markdown',
            content: '<at id=ou_740c4ee7a9d0118343775f61356f93b2></at> PR #1818 复审提出的意见（P1、P3、测试覆盖）已全部完成整改并已推送到分支，请复审：',
          },
        ],
      },
    };
    const eventData = {
      sender: { sender_id: { open_id: 'ou_sender' }, sender_type: 'bot' },
      message: {
        message_id: 'om_card_msg',
        message_type: 'interactive',
        content: JSON.stringify(card),
        chat_id: 'oc_test',
        chat_type: 'group',
        create_time: '1791792234000',
        mentions: [
          {
            key: '@_user_1',
            name: 'Pure(pi)',
            id: { open_id: 'ou_receiver_scoped_pure' },
          },
        ],
      },
    };
    const { parsed } = parseEventMessage(eventData);
    expect(parsed.content).toBe('@Pure(pi) PR #1818 复审提出的意见（P1、P3、测试覆盖）已全部完成整改并已推送到分支，请复审：');
    expect(parsed.content).not.toContain('<at id=');
  });

  it('strips unresolvable <at id=ou_xxx></at> tags when mentions list is empty', () => {
    const text = '<at id=ou_unknown></at> 没有任何名字信息';
    expect(resolveMentions(text, [])).toBe('没有任何名字信息');
  });

  it('does not misattribute unmatched tags that appear before exact-matching tags (P2-1)', () => {
    const text = '<at id=ou_unmatched></at> 说 <at id=ou_A></at> 好';
    const mentions = [
      { key: '@_user_1', name: 'Alice', openId: 'ou_A' },
      { key: '@_user_2', name: 'Carol', openId: 'ou_C' },
    ];
    const result = resolveMentions(text, mentions);
    expect(result).toBe('说 @Alice 好');
    expect(result).not.toContain('Carol');
  });

  it('closes positional fallback after a named mention_key binding regardless of tag order', () => {
    const mentions = [
      { key: '@_user_1', name: 'Alice', openId: 'ou_A' },
      { key: '@_user_2', name: 'Carol', openId: 'ou_C' },
    ];
    expect(resolveMentions('<at id=ou_A mention_key=@_user_1></at> 说 <at id=ou_unknown></at> 好', mentions))
      .toBe('@Alice 说 好');
    expect(resolveMentions('<at id=ou_unknown></at> 说 <at id=ou_A mention_key=@_user_1></at> 好', mentions))
      .toBe('说 @Alice 好');
  });

  it('keeps positional fallback for unkeyed tags in cross-app keyed/unkeyed cards', () => {
    const mentions = [
      { key: '@_user_1', name: 'Alice', openId: 'ou_receiver_A' },
      { key: '@_user_2', name: 'Bob', openId: 'ou_receiver_B' },
    ];
    expect(resolveMentions(
      '<at id=ou_sender_A mention_key=@_user_1></at> 和 <at id=ou_sender_B></at>',
      mentions,
    )).toBe('@Alice 和 @Bob');
    expect(resolveMentions(
      '<at id=ou_sender_A></at> 和 <at id=ou_sender_B mention_key=@_user_2></at>',
      mentions,
    )).toBe('@Alice 和 @Bob');
  });

  it('strips bare <at id=ou_xxx></at> tags in interactive events when mentions key is missing (undefined) (P2-2)', () => {
    const card = {
      schema: '2.0',
      body: {
        elements: [
          {
            tag: 'markdown',
            content: '<at id=ou_740c4ee7a9d0118343775f61356f93b2></at> PR #1818 请复审',
          },
        ],
      },
    };
    // Event where mentions key is completely absent (undefined)
    const eventData = {
      sender: { sender_id: { open_id: 'ou_sender' }, sender_type: 'bot' },
      message: {
        message_id: 'om_card_msg_no_mentions',
        message_type: 'interactive',
        content: JSON.stringify(card),
        chat_id: 'oc_test',
        chat_type: 'group',
        create_time: '1791792234000',
      },
    };
    const { parsed } = parseEventMessage(eventData as any);
    expect(parsed.content).toBe('PR #1818 请复审');
    expect(parsed.content).not.toContain('<at id=');
  });

  it('preserves literal <at id=...> tags when extractCardContent is called without mentions (local validation)', () => {
    const card = {
      schema: '2.0',
      body: {
        elements: [
          {
            tag: 'markdown',
            content: '<at id=ou_target></at> 测试本地出站卡片',
          },
        ],
      },
    };
    const rendered = extractCardContent(JSON.stringify(card));
    expect(rendered).toContain('<at id=ou_target></at>');
  });

  it('resolves multiple occurrences of the same mention tag id', () => {
    const text = '<at id=ou_pure></at> 收到，感谢 <at id=ou_pure></at>';
    const mentions = [{ key: '@_user_1', name: 'Pure(pi)', openId: 'ou_pure' }];
    expect(resolveMentions(text, mentions)).toBe('@Pure(pi) 收到，感谢 @Pure(pi)');
  });

  it('preserves code block indentation when stripping unresolvable tags (P3-2)', () => {
    const text = '```python\n    def foo():\n        return 42\n```\n<at id=ou_unknown></at>';
    const result = resolveMentions(text, []);
    expect(result).toBe('```python\n    def foo():\n        return 42\n```');
  });
});

describe('paragraph-wrapped text unwrapping (<p>…</p>)', () => {
  it('unwraps single and multi-paragraph <p>…</p> text in parseEventMessage, parseApiMessage, and rawPlaceholderText', () => {
    const singleRaw = JSON.stringify({ text: '<p>继续推进下</p>' });
    const multiRaw = JSON.stringify({ text: '<p>第一段</p><p>第二段</p>' });
    const spacedMultiRaw = JSON.stringify({ text: '<p>a</p>\n<p>b</p>' });

    expect(unwrapParagraphWrappedText('<p>继续推进下</p>')).toBe('继续推进下');
    expect(unwrapParagraphWrappedText('<p>a</p><p>b</p>')).toBe('a\nb');
    expect(unwrapParagraphWrappedTextContent(singleRaw)).toBe(JSON.stringify({ text: '继续推进下' }));
    expect(unwrapParagraphWrappedTextContent(multiRaw)).toBe(JSON.stringify({ text: '第一段\n第二段' }));
    expect(unwrapParagraphWrappedTextContent(spacedMultiRaw)).toBe(JSON.stringify({ text: 'a\nb' }));

    const { parsed: singleEvent } = parseEventMessage({
      sender: { sender_id: { open_id: 'ou_u' }, sender_type: 'user' },
      message: {
        message_id: 'om_p1',
        message_type: 'text',
        content: singleRaw,
        chat_id: 'oc_c',
        chat_type: 'group',
        create_time: '1000',
      },
    } as any);
    expect(singleEvent.content).toBe('继续推进下');
    expect(parseApiMessage(makeMsg('text', { text: '<p>a</p><p>b</p>' })).content).toBe('a\nb');
    expect(rawPlaceholderText('text', singleRaw)).toBe('继续推进下');
    expect(extractAuthoredMessageText('text', multiRaw)).toBe('第一段\n第二段');
  });

  it('unwraps <p>/status</p> and <p>@_user_1 /status</p> so slash commands stay recognizable', () => {
    const rawCmd = JSON.stringify({ text: '<p>/status</p>' });
    expect(unwrapParagraphWrappedTextContent(rawCmd)).toBe(JSON.stringify({ text: '/status' }));

    const rawMentionCmd = JSON.stringify({ text: '<p>@_user_1 /status</p>' });
    const { parsed } = parseEventMessage({
      sender: { sender_id: { open_id: 'ou_u' }, sender_type: 'user' },
      message: {
        message_id: 'om_pcmd',
        message_type: 'text',
        content: rawMentionCmd,
        chat_id: 'oc_c',
        chat_type: 'group',
        create_time: '1000',
        mentions: [{ key: '@_user_1', name: 'BotA', id: { open_id: 'ou_bot' } }],
      },
    } as any);
    expect(parsed.content).toBe('@BotA /status');
    expect(stripLeadingMentions(parsed.content, parsed.mentions)).toBe('/status');
  });

  it('preserves literal <p> text in technical discussions without false positives', () => {
    const cases = [
      '标签是 <p> 不是 <div>',
      '前置文字 <p>中间</p>',
      '<p>开头</p> 后置文字',
      '<p>a</p> and <p>b</p>',
      '<p>未闭合标签',
    ];
    for (const sample of cases) {
      expect(unwrapParagraphWrappedText(sample)).toBe(sample);
      const raw = JSON.stringify({ text: sample });
      expect(unwrapParagraphWrappedTextContent(raw)).toBe(raw);
      expect(parseApiMessage(makeMsg('text', { text: sample })).content).toBe(sample);
    }
  });

  it('normalizeInboundTextEvent returns the original reference when unchanged and unwraps only text messages', () => {
    const plain = {
      message: { message_type: 'text', content: JSON.stringify({ text: '普通消息' }) },
    };
    expect(normalizeInboundTextEvent(plain)).toBe(plain);

    const wrapped = {
      message: { message_type: 'text', content: JSON.stringify({ text: '<p>继续推进下</p>' }) },
    };
    const normalized = normalizeInboundTextEvent(wrapped);
    expect(normalized).not.toBe(wrapped);
    expect(normalized.message.content).toBe(JSON.stringify({ text: '继续推进下' }));

    const nonText = {
      message: { message_type: 'share_chat', content: JSON.stringify({ chat_id: 'oc_123', text: '<p>x</p>' }) },
    };
    expect(normalizeInboundTextEvent(nonText)).toBe(nonText);
  });
});

describe('share_chat message parsing', () => {
  it('formats share_chat with chat_id fallback when chat name is unavailable', () => {
    const chatId = 'oc_7fe75f3febb0561368395d896a1c6816';
    const raw = JSON.stringify({ chat_id: chatId });
    expect(extractShareChatId(raw)).toBe(chatId);
    expect(formatShareChatPlaceholder(chatId)).toBe(`[分享群名片 (chat_id: ${chatId})]`);

    const { parsed } = parseEventMessage({
      sender: { sender_id: { open_id: 'ou_u' }, sender_type: 'user' },
      message: {
        message_id: 'om_share_chat_1',
        message_type: 'share_chat',
        content: raw,
        chat_id: 'oc_current',
        chat_type: 'group',
        create_time: '1000',
      },
    } as any);
    expect(parsed.content).toBe(`[分享群名片 (chat_id: ${chatId})]`);
    expect(parseApiMessage(makeMsg('share_chat', { chat_id: chatId })).content).toBe(
      `[分享群名片 (chat_id: ${chatId})]`,
    );
  });

  it('formats share_chat with group name and preserves chat_id when name is present', () => {
    const chatId = 'oc_7fe75f3febb0561368395d896a1c6816';
    expect(formatShareChatPlaceholder(chatId, '架构讨论群')).toBe(`[分享群名片: 架构讨论群 (${chatId})]`);
    expect(parseApiMessage(makeMsg('share_chat', { chat_id: chatId, chat_name: '架构讨论群' })).content).toBe(
      `[分享群名片: 架构讨论群 (${chatId})]`,
    );
    expect(parseApiMessage(makeMsg('share_chat', { chat_id: chatId, chat_name: '', name: '研发群' })).content).toBe(
      `[分享群名片: 研发群 (${chatId})]`,
    );
    expect(parseApiMessage(makeMsg('share_chat', 'not-json')).content).toBe('[分享群名片]');
  });

  it('classifies unnamed share_chat as placeholder-only while treating named share_chat as meaningful title input', () => {
    expect(isPlaceholderOnlyText('[分享群名片]')).toBe(true);
    expect(isPlaceholderOnlyText('[分享群名片 (chat_id: oc_123)]')).toBe(true);
    expect(isPlaceholderOnlyText('[分享群名片: 架构讨论群 (oc_123)]')).toBe(false);
  });
});

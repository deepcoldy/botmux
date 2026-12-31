/**
 * Regression suite: preserve table cell values and column alignment when
 * reading back Feishu interactive cards across live events, history, quoted
 * messages, and merge-forward trees.
 */
import { describe, expect, it, vi } from 'vitest';
import { parseHistoryReadOptions, readHistoryMessages } from '../src/cli/history-read.js';
import { renderQuotedMessage, type ExpandMergeForwardFn } from '../src/cli/quoted-render.js';
import { extractInteractiveCardReplyText } from '../src/im/lark/card-reply-text.js';
import {
  createImgNumberer,
  extractCardContent,
  extractResources,
  parseApiMessage,
  parseEventMessage,
  resolveEventCard,
  resolveMentions,
  resolveMergedCardContent,
  stripBotMentions,
  stripCommandLaneMentions,
  stripLeadingMentions,
} from '../src/im/lark/message-parser.js';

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

describe('Feishu interactive card table cell & column alignment', () => {
  it('follows declared column order, preserves empty slots, zero/boolean values, multi-option labels, and escapes pipes/newlines without leaking undeclared fields', () => {
    const card = {
      schema: '2.0',
      body: {
        elements: [{
          tag: 'table',
          columns: [
            { name: 'model', display_name: 'Model | Name', data_type: 'text' },
            { name: 'score', display_name: 'Score', data_type: 'number' },
            { name: 'status', display_name: 'Status\nTags', data_type: 'options' },
            { name: 'enabled', display_name: 0, data_type: 'text' },
          ],
          rows: [
            {
              status: [
                { text: 'Retry', color: 'red', value: 'cb_retry_internal' },
                { text: 'P0 | Critical', color: 'orange', value: 'cb_p0_internal' },
              ],
              score: 0,
              model: 'Alpha',
              enabled: false,
              extra: 'hidden_undeclared_value',
            },
            {
              // Missing middle column (`score`) and last column (`enabled`)
              model: 'Beta | 99',
              status: 'Pending',
            },
            {
              // Missing first column (`model`)
              score: 42,
              status: [{ text: { tag: 'plain_text', content: 'Done\nNow' }, color: 'green' }],
              enabled: { tag: 'plain_text', content: 0 },
            },
            {
              // Multi-line + backslash + option with numeric 0 + option without text
              model: 'Gamma\\Path\r\nLine 2',
              score: 0,
              status: [{ text: 0, color: 'blue' }, { color: 'red', value: 'cb_only_secret' }],
            },
            {
              // Only undeclared fields -> must not emit an empty phantom row or leak fields
              extra: 'only_undeclared_row',
            },
          ],
        }],
      },
    };

    const text = extractCardContent(JSON.stringify(card));
    expect(text).toBe([
      '| Model \\| Name | Score | Status<br>Tags | 0 |',
      '| --- | --- | --- | --- |',
      '| Alpha | 0 | Retry, P0 \\| Critical | false |',
      '| Beta \\| 99 |  | Pending |  |',
      '|  | 42 | Done<br>Now | 0 |',
      '| Gamma\\\\Path<br>Line 2 | 0 | 0 |  |',
    ].join('\n'));
    expect(text).not.toContain('hidden_undeclared_value');
    expect(text).not.toContain('only_undeclared_row');
    expect(text).not.toContain('cb_retry_internal');
    expect(text).not.toContain('cb_p0_internal');
    expect(text).not.toContain('cb_only_secret');
  });

  it('omits persons columns to avoid leaking internal IDs while keeping remaining columns aligned (object and array rows)', () => {
    const objectCard = {
      schema: '2.0',
      body: {
        elements: [{
          tag: 'table',
          columns: [
            { name: 'task', display_name: 'Task', data_type: 'text' },
            { name: 'owner', display_name: 'Owner', data_type: 'persons' },
            { name: 'score', display_name: 'Score', data_type: 'number' },
          ],
          rows: [
            { task: 'Deploy', owner: ['ou_internal_1', 'ou_internal_2'], score: 0 },
            { owner: ['ou_only_person'] },
          ],
        }],
      },
    };

    const objectOut = extractCardContent(JSON.stringify(objectCard));
    expect(objectOut).toBe([
      '| Task | Score |',
      '| --- | --- |',
      '| Deploy | 0 |',
    ].join('\n'));
    expect(objectOut).not.toContain('ou_internal_1');
    expect(objectOut).not.toContain('ou_only_person');

    const arrayRowCard = {
      schema: '2.0',
      body: {
        elements: [{
          tag: 'table',
          columns: [
            { name: 'task', display_name: 'Task', data_type: 'text' },
            { name: 'owner', display_name: 'Owner', data_type: 'persons' },
            { name: 'score', display_name: 'Score', data_type: 'number' },
          ],
          rows: [['Deploy', ['ou_internal_arr'], 0]],
        }],
      },
    };
    expect(extractCardContent(JSON.stringify(arrayRowCard))).toBe([
      '| Task | Score |',
      '| --- | --- |',
      '| Deploy | 0 |',
    ].join('\n'));

    const personsOnlyCard = {
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', content: 'Summary only' },
          {
            tag: 'table',
            columns: [{ name: 'owner', display_name: 'Owner', data_type: 'persons' }],
            rows: [{ owner: ['ou_internal_only'] }],
          },
        ],
      },
    };
    expect(extractCardContent(JSON.stringify(personsOnlyCard))).toBe('Summary only');
  });

  it('deduplicates repeated column names, ignores malformed/unnamed/prototype columns, caps at 50 columns, and resists opaque option objects', () => {
    const card = {
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', content: 'Before table' },
          { tag: 'img', img_key: 'img_survives' },
          {
            tag: 'table',
            columns: [
              null,
              { name: 'model', display_name: 'Model', data_type: 'text' },
              { name: 'model', display_name: 'Model Duplicate', data_type: 'text' },
              { display_name: 'Unnamed', data_type: 'text' },
              { name: 'toString', display_name: 'Proto', data_type: 'text' },
              { name: 'tags', display_name: 'Tags', data_type: 'options' },
            ],
            rows: [{
              model: 'Alpha',
              c0: 'LEAKED_C0',
              c3: 'LEAKED_C3',
              tags: { tag: 'div', content: 'opaque_not_option', value: 'cb_opaque' },
            }],
          },
        ],
      },
    };

    const raw = JSON.stringify(card);
    const numberer = createImgNumberer();
    const resources = extractResources('interactive', raw, numberer);
    const out = extractCardContent(raw, numberer);

    expect(resources).toEqual([{ type: 'image', key: 'img_survives', name: 'img_survives.jpg' }]);
    expect(out).toBe([
      'Before table',
      '[图片 1]',
      '| Model | Proto | Tags |',
      '| --- | --- | --- |',
      '| Alpha |  |  |',
    ].join('\n'));
    expect(out).not.toContain('Model Duplicate');
    expect(out).not.toContain('LEAKED_C0');
    expect(out).not.toContain('LEAKED_C3');
    expect(out).not.toContain('opaque_not_option');
    expect(out).not.toContain('cb_opaque');

    const wideColumns = Array.from({ length: 65 }, (_, i) => ({
      name: `col_${i}`,
      display_name: `H${i}`,
      data_type: 'text',
    }));
    const wideRow = Object.fromEntries(wideColumns.map((col, i) => [col.name, `V${i}`]));
    const wideOut = extractCardContent(JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'table', columns: wideColumns, rows: [wideRow] }] },
    }));
    const headerCells = wideOut.split('\n')[0]!.slice(2, -2).split(' | ');
    expect(headerCells).toHaveLength(50);
    expect(headerCells[0]).toBe('H0');
    expect(headerCells[49]).toBe('H49');
    expect(wideOut).not.toContain('V50');
  });

  it('does not read inherited prototype properties for declared column keys', () => {
    const inheritedKey = 'botmuxInheritedLeak';
    Object.defineProperty(Object.prototype, inheritedKey, {
      value: 'PROTOTYPE_LEAK',
      configurable: true,
      enumerable: false,
      writable: true,
    });
    try {
      const out = extractCardContent(JSON.stringify({
        schema: '2.0',
        body: {
          elements: [{
            tag: 'table',
            columns: [
              { name: inheritedKey, display_name: 'Leak', data_type: 'text' },
              { name: 'ok', display_name: 'OK', data_type: 'text' },
            ],
            rows: [{ ok: 'kept' }],
          }],
        },
      }));
      expect(out).toBe([
        '| Leak | OK |',
        '| --- | --- |',
        '|  | kept |',
      ].join('\n'));
      expect(out).not.toContain('PROTOTYPE_LEAK');
    } finally {
      delete (Object.prototype as Record<string, unknown>)[inheritedKey];
    }
  });

  it('isolates unclosed code spans per markdown cell and keeps later cell mentions resolvable', () => {
    const out = extractCardContent(JSON.stringify({
      schema: '2.0',
      body: {
        elements: [{
          tag: 'table',
          columns: [
            { name: 'a', display_name: 'A', data_type: 'lark_md' },
            { name: 'b', display_name: 'B', data_type: 'lark_md' },
          ],
          rows: [{
            a: '`unclosed @_user_1',
            b: '@_user_2 `x`',
          }],
        }],
      },
    }), undefined, [
      { key: '@_user_1', id: { open_id: 'ou_1' }, name: 'One' },
      { key: '@_user_2', id: { open_id: 'ou_2' }, name: 'Two|X' },
    ] as any);

    expect(out).toBe([
      '| A | B |',
      '| --- | --- |',
      '| `unclosed @One | @Two\\|X `x` |',
    ].join('\n'));
  });

  it('keeps a bare key already owned by an explicit mention_key tag literal in prose', () => {
    const out = extractCardContent(JSON.stringify({
      schema: '2.0',
      body: {
        elements: [{
          tag: 'markdown',
          content: '<at id=ou_1 mention_key=@_user_1></at> and @_user_1',
        }],
      },
    }), undefined, [
      { key: '@_user_1', id: { open_id: 'ou_1' }, name: 'Scout' },
    ] as any);

    expect(out).toBe('@Scout and @_user_1');
  });

  it('escapes mention display names with pipes/newlines/backslashes inside table cells while keeping outside prose unescaped and avoiding double-escaping', () => {
    // Cross-app card: sender-scoped IDs pair positionally (Pass 2) + duplicate ID
    // propagation across prose/table boundary + inline fallback text.
    const tag = '<at id=ou_sender_maya></at>';
    const crossAppCard = {
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', content: `外层 ${tag}` },
          {
            tag: 'table',
            columns: [
              { name: 'owner', display_name: 'Owner', data_type: 'lark_md' },
              { name: 'backup', display_name: 'Backup', data_type: 'markdown' },
              { name: 'inline', display_name: 'Inline', data_type: 'lark_md' },
              { name: 'score', display_name: 'Score', data_type: 'number' },
            ],
            rows: [{
              owner: tag,
              backup: '<at id=ou_sender_rui></at>',
              inline: '<at id=ou_inline>Lin | QA</at>',
              score: 92,
            }],
          },
          { tag: 'markdown', content: `尾部 ${tag}` },
        ],
      },
    };

    const crossAppParsed = parseApiMessage(restMessage('om_mention_table_cross', 'interactive', crossAppCard, {
      mentions: [
        { key: '@_user_1', id: 'ou_reader_maya', id_type: 'open_id', name: 'Maya | Ops' },
        { key: '@_user_2', id: 'ou_reader_maya', id_type: 'open_id', name: 'Maya | Ops' },
        { key: '@_user_3', id: 'ou_reader_rui', id_type: 'open_id', name: 'Rui\\Lead\nSRE' },
        { key: '@_user_4', id: 'ou_reader_maya', id_type: 'open_id', name: 'Maya | Ops' },
      ],
    }));

    expect(crossAppParsed.content).toBe([
      '外层 @Maya | Ops',
      '| Owner | Backup | Inline | Score |',
      '| --- | --- | --- | --- |',
      '| @Maya \\| Ops | @Rui\\\\Lead<br>SRE | @Lin \\| QA | 92 |',
      '尾部 @Maya | Ops',
    ].join('\n'));

    // Same-app card: exact ID match (Pass 1), @_user_N key match in lark_md cell,
    // and local history mentionNames backfill — all escaped inside table only.
    const sameAppCard = {
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', content: '摘要：<at id=ou_exact></at>' },
          {
            tag: 'table',
            columns: [
              { name: 'exact', display_name: 'Exact', data_type: 'lark_md' },
              { name: 'placeholder', display_name: 'Placeholder', data_type: 'lark_md' },
              { name: 'local', display_name: 'Local', data_type: 'markdown' },
            ],
            rows: [{
              exact: '<at id=ou_exact></at>',
              placeholder: '@_user_2',
              local: '<at id=ou_local_bot></at>',
            }],
          },
        ],
      },
    };
    const sameAppParsed = parseApiMessage(restMessage('om_mention_table_same', 'interactive', sameAppCard, {
      mentions: [
        { key: '@_user_1', id: 'ou_exact', id_type: 'open_id', name: 'Alice | Core' },
        { key: '@_user_2', id: 'ou_keyed', id_type: 'open_id', name: 'Bob | Infra\nOnCall' },
      ],
    }), undefined, {
      resolveMentions: true,
      mentionNames: new Map([['ou_local_bot', 'Bot | Helper']]),
    });

    expect(sameAppParsed.content).toBe([
      '摘要：@Alice | Core',
      '| Exact | Placeholder | Local |',
      '| --- | --- | --- |',
      '| @Alice \\| Core | @Bob \\| Infra<br>OnCall | @Bot \\| Helper |',
    ].join('\n'));
  });

  it('resolves <at mention_key=...> without rewriting or stripping literal mention keys in text table cells, and isolates unclosed backticks per cell', () => {
    const innerCard = {
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', content: '<at id=ou_sender mention_key=@_user_1></at> Compare' },
          {
            tag: 'table',
            columns: [
              { name: 'sample', display_name: 'Sample', data_type: 'text' },
              { name: 'owner', display_name: 'Owner', data_type: 'lark_md' },
            ],
            rows: [{
              sample: '@_user_1 `unclosed',
              owner: '见 https://example.com/@_user_1 和 `@_user_1` 找 <at id=ou_sender mention_key=@_user_2></at>',
            }],
          },
          { tag: 'markdown', content: '尾段 `closing`' },
        ],
      },
    };
    const wrapped = { user_dsl: JSON.stringify(innerCard) };
    const mentions = [
      { key: '@_user_1', id: 'ou_scout', id_type: 'open_id', name: 'Scout' },
      { key: '@_user_2', id: 'ou_maya', id_type: 'open_id', name: 'Maya | Ops' },
    ];

    const apiParsed = parseApiMessage(restMessage('om_mkey', 'interactive', wrapped, { mentions }));
    expect(apiParsed.content).toBe([
      '@Scout Compare',
      '| Sample | Owner |',
      '| --- | --- |',
      '| @_user_1 `unclosed | 见 https://example.com/@_user_1 和 `@_user_1` 找 @Maya \\| Ops |',
      '尾段 `closing`',
    ].join('\n'));

    const stripped = stripBotMentions(apiParsed.content, mentions, { botOpenId: 'ou_scout' });
    expect(stripped).toBe([
      'Compare',
      '| Sample | Owner |',
      '| --- | --- |',
      '| @_user_1 `unclosed | 见 https://example.com/@_user_1 和 `@_user_1` 找 @Maya \\| Ops |',
      '尾段 `closing`',
    ].join('\n'));

    // Direct parseEventMessage on a user_dsl-wrapped card also unwraps and preserves cells,
    // and empty mentions[] still preserves literal @_user_1 and <at> text in plain-text cells.
    const directEvent = parseEventMessage({
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: {
        message_id: 'om_mkey_direct',
        message_type: 'interactive',
        content: JSON.stringify(wrapped),
        chat_id: 'oc_chat',
        chat_type: 'group',
        create_time: '1700000000000',
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_scout' }, name: 'Scout' }, { key: '@_user_2', id: { open_id: 'ou_maya' }, name: 'Maya | Ops' }],
      },
    }).parsed;
    expect(directEvent.content).toBe(apiParsed.content);

    const literalPlainTable = parseApiMessage(restMessage('om_literal_plain', 'interactive', {
      schema: '2.0',
      body: {
        elements: [{
          tag: 'table',
          columns: [
            { name: 'key', display_name: 'Placeholder', data_type: 'text' },
            { name: 'markup', display_name: 'Markup', data_type: 'text' },
          ],
          rows: [{ key: '@_user_1', markup: '<at id=ou_example></at>' }],
        }],
      },
    }, { mentions: [] }));
    expect(literalPlainTable.content).toBe([
      '| Placeholder | Markup |',
      '| --- | --- |',
      '| @_user_1 | <at id=ou_example></at> |',
    ].join('\n'));

    // A nameless mention_key slot consumes its own slot and must not steal the next mention.
    const namelessKeyed = parseApiMessage(restMessage('om_nameless_mkey', 'interactive', {
      schema: '2.0',
      body: {
        elements: [{
          tag: 'table',
          columns: [
            { name: 'first', display_name: 'First', data_type: 'lark_md' },
            { name: 'second', display_name: 'Second', data_type: 'lark_md' },
          ],
          rows: [{
            first: '<at id=ou_unknown mention_key=@_user_1></at>',
            second: '<at id=ou_sender_bob></at>',
          }],
        }],
      },
    }, {
      mentions: [
        { key: '@_user_1', id: 'ou_nameless', id_type: 'open_id', name: '' },
        { key: '@_user_2', id: 'ou_reader_bob', id_type: 'open_id', name: 'Bob | Ops' },
      ],
    }));
    expect(namelessKeyed.content).toBe([
      '| First | Second |',
      '| --- | --- |',
      '|  | @Bob \\| Ops |',
    ].join('\n'));
  });

  it('handles nested tables (column_set, collapsible_panel, i18n_elements) and CardKit-normalized cells with links, lists, and zero values', () => {
    const card = {
      i18n_header: { zh_cn: { title: { tag: 'plain_text', content: '嵌套回读卡' } } },
      i18n_elements: {
        zh_cn: [
          {
            tag: 'column_set',
            columns: [
              null,
              {
                tag: 'column',
                elements: [{
                  tag: 'collapsible_panel',
                  elements: [{
                    tag: 'table',
                    columns: [
                      { name: 'item', display_name: { tag: 'plain_text', content: '项目' }, data_type: 'lark_md' },
                      { name: 'count', display_name: '计数', data_type: 'number' },
                      { name: 'tags', display_name: '状态', data_type: 'options' },
                    ],
                    rows: [{
                      item: {
                        tag: 'markdown',
                        property: {
                          elements: [
                            { tag: 'a', property: { content: '报告 | v1', href: 'https://example.com/report/1' } },
                            {
                              tag: 'list',
                              property: {
                                items: [
                                  { elements: [{ tag: 'plain_text', property: { content: '步骤 1' } }] },
                                  { elements: [{ tag: 'plain_text', property: { content: '步骤 2' } }] },
                                ],
                              },
                            },
                          ],
                          markdownElements: [{ tag: 'plain_text', property: { content: 'DUPLICATE_META' } }],
                        },
                      },
                      count: { tag: 'plain_text', property: { content: 0 } },
                      tags: [
                        { text: { i18n: { zh_cn: '已验证', en_us: 'Verified' } }, color: 'green' },
                        { text: 'P1', color: 'blue' },
                      ],
                    }],
                  }],
                }],
              },
            ],
          },
        ],
      },
    };

    const out = extractCardContent(JSON.stringify(card));
    expect(out).toBe([
      '[卡片: 嵌套回读卡]',
      '| 项目 | 计数 | 状态 |',
      '| --- | --- | --- |',
      '| 报告 \\| v1(https://example.com/report/1)<br>步骤 1<br>步骤 2 | 0 | 已验证, P1 |',
    ].join('\n'));
    expect(out).not.toContain('DUPLICATE_META');

    // Table inside interactive_container: keeps table mention escaping and
    // avoids duplicating an open_url already present in the table cell.
    const containerCard = {
      schema: '2.0',
      body: {
        elements: [{
          tag: 'interactive_container',
          behaviors: [{ type: 'open_url', default_url: 'https://example.com/report/1' }],
          elements: [{
            tag: 'table',
            columns: [
              { name: 'link', display_name: 'Link', data_type: 'lark_md' },
              { name: 'who', display_name: 'Who', data_type: 'lark_md' },
            ],
            rows: [{
              link: { tag: 'a', property: { content: '详情', href: 'https://example.com/report/1' } },
              who: { tag: 'at', user_id: 'ou_1', user_name: 'Alice | Ops' },
            }],
          }],
        }],
      },
    };
    const containerOut = extractCardContent(JSON.stringify(containerCard));
    expect(containerOut).toBe([
      '| Link | Who |',
      '| --- | --- |',
      '| 详情(https://example.com/report/1) | @Alice \\| Ops |',
    ].join('\n'));
  });

  it('preserves table cells and column alignment across botmux history (full/query), botmux quoted, and live resolveEventCard', async () => {
    const formatA = {
      title: '发布校验单',
      card_link: { url: 'https://example.invalid/release/42' },
      elements: [[{ tag: 'text', text: '请升级至最新版本客户端，以查看内容' }]],
    };
    const formatB = {
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: '发布校验单' } },
      body: {
        elements: [{
          tag: 'table',
          columns: [
            { name: 'svc', display_name: 'Service', data_type: 'text' },
            { name: 'owner', display_name: 'Owner', data_type: 'lark_md' },
            { name: 'people', display_name: 'People', data_type: 'persons' },
            { name: 'errors', display_name: 'Errors', data_type: 'number' },
            { name: 'flags', display_name: 'Flags', data_type: 'options' },
          ],
          rows: [
            {
              flags: [{ text: 'Canary', color: 'blue' }, { text: 'Auto | Rollback', color: 'red' }],
              errors: 0,
              people: ['ou_hidden_person_id'],
              owner: '<at id=ou_sender_maya></at>',
              svc: 'api-gw',
              secret: 'undeclared_secret',
            },
            {
              errors: 3,
              flags: [{ text: 'Blocked', color: 'red' }],
            },
          ],
        }],
      },
    };
    const mentions = [
      { key: '@_user_1', id: 'ou_reader_maya', id_type: 'open_id', name: 'Maya | SRE' },
    ];
    const readDetail = vi.fn(async (_appId: string, _mid: string, opts?: { userCardContent?: boolean }) => ({
      items: [{
        message_id: 'om_table_card',
        msg_type: 'interactive',
        mentions,
        body: { content: JSON.stringify(opts?.userCardContent === false ? formatA : formatB) },
      }],
    }));
    const resolveMerged = (appId: string, messageId: string, numberer?: ReturnType<typeof createImgNumberer>) =>
      resolveMergedCardContent(appId, messageId, numberer, undefined, readDetail as any);

    const expectedTable = [
      '| Service | Owner | Errors | Flags |',
      '| --- | --- | --- | --- |',
      '| api-gw | @Maya \\| SRE | 0 | Canary, Auto \\| Rollback |',
      '|  |  | 3 | Blocked |',
    ].join('\n');

    // 1. botmux history (--view full & --query)
    const noExpand = vi.fn<ExpandMergeForwardFn>(async () => ({ extraResources: [] }));
    const historyFull = await readHistoryMessages(
      'cli_app',
      [restMessage('om_table_card', 'interactive', formatA, { mentions })],
      parseHistoryReadOptions([]),
      false,
      { expandMergeForward: noExpand, resolveMergedCard: resolveMerged },
    );
    expect(historyFull.messages[0]?.content).toContain('[卡片: 发布校验单]');
    expect(historyFull.messages[0]?.content).toContain('[卡片链接: https://example.invalid/release/42]');
    expect(historyFull.messages[0]?.content).toContain(expectedTable);
    expect(historyFull.messages[0]?.content).not.toContain('ou_hidden_person_id');
    expect(historyFull.messages[0]?.content).not.toContain('undeclared_secret');

    const historyQuery = await readHistoryMessages(
      'cli_app',
      [restMessage('om_table_card', 'interactive', formatA, { mentions })],
      parseHistoryReadOptions(['--query', 'Canary, Auto \\| Rollback']),
      false,
      { expandMergeForward: noExpand, resolveMergedCard: resolveMerged },
    );
    expect(historyQuery.messages).toHaveLength(1);

    // 2. botmux quoted
    const quoted = await renderQuotedMessage(
      'cli_app',
      restMessage('om_table_card', 'interactive', formatA, { mentions }),
      noExpand,
      resolveMerged,
    );
    expect(quoted.content).toContain(expectedTable);
    expect(quoted.content).toContain('[卡片链接: https://example.invalid/release/42]');
    expect(quoted.content).not.toContain('ou_hidden_person_id');

    // 3. live resolveEventCard + parseEventMessage
    const liveEvent = {
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: {
        message_id: 'om_table_card',
        message_type: 'interactive',
        content: JSON.stringify(formatA),
        chat_id: 'oc_chat',
        chat_type: 'group',
        create_time: '1700000000000',
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_reader_maya' }, name: 'Maya | SRE' }],
      },
    };
    await resolveEventCard(liveEvent as any, 'cli_app', readDetail as any);
    const liveParsed = parseEventMessage(liveEvent as any).parsed;
    expect(liveParsed.content).toContain(expectedTable);
    expect(liveParsed.renderedMentionNames).toEqual(['Maya | SRE']);
  });

  it('keeps extractInteractiveCardReplyText (#3953) consistent for multi-option, zero, and persons-free tables', () => {
    const replyText = extractInteractiveCardReplyText({
      schema: '2.0',
      body: {
        elements: [{
          tag: 'table',
          columns: [
            { name: 'sku', display_name: 'SKU', data_type: 'text' },
            { name: 'count', display_name: '数量', data_type: 'number' },
            { name: 'tags', display_name: '标签', data_type: 'options' },
            { name: 'owner', display_name: '负责人', data_type: 'persons' },
          ],
          rows: [{
            tags: [{ text: '直降', color: 'red' }, { text: '满减', color: 'blue' }],
            count: 0,
            sku: 'A-1',
            owner: ['ou_internal_owner'],
          }],
        }],
      },
    });
    expect(replyText).toBe([
      '| SKU | 数量 | 标签 |',
      '| --- | --- | --- |',
      '| A-1 | 0 | 直降, 满减 |',
    ].join('\n'));
  });

  it('closes positional fallback on same-app nameless mention_key & key-vs-id conflicts while preserving cross-app mixed keyed/unkeyed tables', () => {
    const sameAppNameless = [
      { key: '@_user_1', id: 'ou_A', id_type: 'open_id', name: '' },
      { key: '@_user_2', id: 'ou_C', id_type: 'open_id', name: 'Carol | SRE' },
    ];
    // Same-app exact ID on a nameless mention_key closes Pass 2 in both tag orders.
    expect(resolveMentions(
      '<at id=ou_A mention_key=@_user_1></at> 说 <at id=ou_unknown></at> 好',
      sameAppNameless,
    )).toBe('说 好');
    expect(resolveMentions(
      '<at id=ou_unknown></at> 说 <at id=ou_A mention_key=@_user_1></at> 好',
      sameAppNameless,
    )).toBe('说 好');

    // Key-vs-identity conflict with nameless key must not fall through to bind Carol.
    expect(resolveMentions(
      '<at id=ou_C mention_key=@_user_1></at> 说 <at id=ou_unknown></at> 好',
      sameAppNameless,
    )).toBe('说 好');
    expect(resolveMentions(
      '<at id=ou_unknown></at> 说 <at id=ou_C mention_key=@_user_1></at> 好',
      sameAppNameless,
    )).toBe('说 好');

    // Named key-vs-identity conflict keeps key priority and still closes Pass 2.
    const sameAppNamed = [
      { key: '@_user_1', id: 'ou_A', id_type: 'open_id', name: 'Alice' },
      { key: '@_user_2', id: 'ou_C', id_type: 'open_id', name: 'Carol' },
    ];
    expect(resolveMentions(
      '<at id=ou_C mention_key=@_user_1></at> 说 <at id=ou_unknown></at> 好',
      sameAppNamed,
    )).toBe('@Alice 说 好');
    expect(resolveMentions(
      '<at id=ou_unknown></at> 说 <at id=ou_C mention_key=@_user_1></at> 好',
      sameAppNamed,
    )).toBe('说 @Alice 好');
    // Unknown mention_key falls back to exact ID and closes Pass 2.
    expect(resolveMentions(
      '<at id=ou_A mention_key=@_user_99></at> 说 <at id=ou_unknown></at> 好',
      sameAppNamed,
    )).toBe('@Alice 说 好');
    // Broadcast <at id=all> never claims a structured mention_key away from prose.
    expect(resolveMentions(
      '<at id=all mention_key=@_user_1></at> 和 @_user_1',
      sameAppNamed,
    )).toBe('@所有人 和 @Alice');

    // Cross-app mixed keyed + unkeyed card tables preserve both orders and cell escaping.
    const crossMentions = [
      { key: '@_user_1', id: 'ou_recv_A', id_type: 'open_id', name: 'Alice | Ops' },
      { key: '@_user_2', id: 'ou_recv_B', id_type: 'open_id', name: 'Bob | SRE' },
    ];
    const makeCrossTable = (first: string, second: string) => parseApiMessage(restMessage('om_cross_mix', 'interactive', {
      schema: '2.0',
      body: {
        elements: [{
          tag: 'table',
          columns: [
            { name: 'first', display_name: 'First', data_type: 'lark_md' },
            { name: 'second', display_name: 'Second', data_type: 'lark_md' },
          ],
          rows: [{ first, second }],
        }],
      },
    }, { mentions: crossMentions })).content;

    expect(makeCrossTable(
      '<at id=ou_sender_A mention_key=@_user_1></at>',
      '<at id=ou_sender_B></at>',
    )).toBe([
      '| First | Second |',
      '| --- | --- |',
      '| @Alice \\| Ops | @Bob \\| SRE |',
    ].join('\n'));
    expect(makeCrossTable(
      '<at id=ou_sender_A></at>',
      '<at id=ou_sender_B mention_key=@_user_2></at>',
    )).toBe([
      '| First | Second |',
      '| --- | --- |',
      '| @Alice \\| Ops | @Bob \\| SRE |',
    ].join('\n'));
  });

  it('scopes escaped table self-mention stripping to table body cells, preserving alignment, headers, prose, code, URLs, and identity isolation', () => {
    const selfPipe = { name: 'Bot|Ops', openId: 'ou_bot' };
    const selfSpacedPipe = { name: 'Bot | Ops', openId: 'ou_bot' };
    const selfSlash = { name: 'Bot\\Ops', openId: 'ou_bot' };
    const selfNl = { name: 'Bot\nOps', openId: 'ou_bot' };
    const otherSame = { name: 'Bot|Ops', openId: 'ou_other' };
    const otherLonger = { name: 'Bot|OpsHelper', openId: 'ou_other' };
    const otherEscapedPipe = { name: 'Bot\\|Ops', openId: 'ou_other' };
    const otherBr = { name: 'Bot<br>Ops', openId: 'ou_other' };
    const SELF = { botOpenId: 'ou_bot' };

    // 1. Real parseEventMessage -> stripCommandLaneMentions on card with prose + table,
    //    preserving empty-cell alignment `|  | 92 |`, table headers, and adjacent table headers.
    const parsedCard = parseEventMessage({
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: {
        message_id: 'om_strip_table_lane',
        message_type: 'interactive',
        content: JSON.stringify({
          schema: '2.0',
          body: {
            elements: [
              { tag: 'markdown', content: '<at id=ou_bot></at> /status' },
              {
                tag: 'table',
                columns: [
                  { name: 'owner', display_name: '@Bot|Ops', data_type: 'lark_md' },
                  { name: 'score', display_name: 'Score', data_type: 'number' },
                ],
                rows: [
                  { owner: '<at id=ou_bot></at>', score: 92 },
                  { owner: '看 `@Bot|Ops` 与 https://example.com/@Bot|Ops/docs <at id=ou_bot></at>', score: 88 },
                ],
              },
              {
                tag: 'table',
                columns: [
                  { name: 'title', display_name: '@Bot|Ops', data_type: 'lark_md' },
                  { name: 'cmd', display_name: 'Cmd', data_type: 'lark_md' },
                ],
                rows: [{ title: 't2', cmd: '<at id=ou_bot></at> /check' }],
              },
            ],
          },
        }),
        chat_id: 'oc_chat',
        chat_type: 'group',
        create_time: '1700000000000',
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: ' Bot|Ops ' }],
      },
    }).parsed;

    expect(stripLeadingMentions(parsedCard.content, parsedCard.mentions).startsWith('/status')).toBe(true);
    expect(stripCommandLaneMentions(parsedCard.content, parsedCard.mentions, SELF)).toBe([
      '/status',
      '| @Bot\\|Ops | Score |',
      '| --- | --- |',
      '|  | 92 |',
      '| 看 `@Bot\\|Ops` 与 https://example.com/@Bot\\|Ops/docs | 88 |',
      '| @Bot\\|Ops | Cmd |',
      '| --- | --- |',
      '| t2 | /check |',
    ].join('\n'));

    // 2. Spaced-pipe bot name must never match across a column delimiter.
    const twoCols = [
      '| Col1 | Col2 |',
      '| --- | --- |',
      '| @Bot | Ops |',
    ].join('\n');
    expect(stripBotMentions(twoCols, [selfSpacedPipe], SELF)).toBe(twoCols);

    // 3. Prose literal escaped forms, non-table pipe prose, inline code, URLs, and fenced code stay untouched.
    expect(stripBotMentions('文档示例 @Bot\\|Ops 请看 @Bot|Ops', [selfPipe], SELF))
      .toBe('文档示例 @Bot\\|Ops 请看');
    expect(stripBotMentions('路径示例 @Bot\\\\Ops 请看 @Bot\\Ops', [selfSlash], SELF))
      .toBe('路径示例 @Bot\\\\Ops 请看');
    expect(stripBotMentions('HTML示例 @Bot<br>Ops 请看 @Bot\nOps', [selfNl], SELF))
      .toBe('HTML示例 @Bot<br>Ops 请看');
    expect(stripBotMentions('选项 A | @Bot\\|Ops | 选项 B @Bot|Ops', [selfPipe], SELF))
      .toBe('选项 A | @Bot\\|Ops | 选项 B');
    expect(stripBotMentions('看 `@Bot\\|Ops` 和 https://example.com/@Bot\\|Ops/docs @Bot|Ops', [selfPipe], SELF))
      .toBe('看 `@Bot\\|Ops` 和 https://example.com/@Bot\\|Ops/docs');
    expect(stripBotMentions('```markdown\n| Owner | Score |\n| --- | --- |\n| @Bot\\|Ops /status | 92 |\n```\n请查 @Bot|Ops', [selfPipe], SELF))
      .toBe('```markdown\n| Owner | Score |\n| --- | --- |\n| @Bot\\|Ops /status | 92 |\n```\n请查');

    // 4. Identity isolation: same-name, longer-name, other-only, and table vs prose form collisions.
    const tableRow = (cell: string) => `| Owner | Score |\n| --- | --- |\n| ${cell} | 92 |`;
    expect(stripBotMentions(tableRow('@Bot\\|Ops /status'), [selfPipe, otherSame], SELF))
      .toBe(tableRow('@Bot\\|Ops /status'));
    expect(stripBotMentions(tableRow('@Bot\\|OpsHelper @Bot\\|Ops /status'), [selfPipe, otherLonger], SELF))
      .toBe(tableRow('@Bot\\|OpsHelper /status'));
    expect(stripBotMentions(tableRow('@Bot\\|Ops /status'), [otherSame], SELF))
      .toBe(tableRow('@Bot\\|Ops /status'));
    // `Bot\nOps` and `Bot<br>Ops` collide in table cells (fail-closed) but stay distinct in prose.
    expect(stripBotMentions(tableRow('@Bot<br>Ops /status'), [selfNl, otherBr], SELF))
      .toBe(tableRow('@Bot<br>Ops /status'));
    expect(stripBotMentions('找 @Bot<br>Ops 和 @Bot\nOps', [selfNl, otherBr], SELF))
      .toBe('找 @Bot<br>Ops 和');
    // `Bot|Ops` (`Bot\|Ops`) and `Bot\|Ops` (`Bot\\\|Ops`) stay distinct in BOTH table cells and prose.
    expect(stripBotMentions(tableRow('@Bot\\\\\\|Ops @Bot\\|Ops /status'), [selfPipe, otherEscapedPipe], SELF))
      .toBe(tableRow('@Bot\\\\\\|Ops /status'));
    expect(stripBotMentions('找 @Bot\\|Ops 和 @Bot|Ops', [selfPipe, otherEscapedPipe], SELF))
      .toBe('找 @Bot\\|Ops 和');
  });
});

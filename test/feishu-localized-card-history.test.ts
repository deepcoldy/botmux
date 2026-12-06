import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it } from 'vitest';
import { buildStructuredHistoryMessage } from '../src/dashboard/session-history-structured.js';
import { FeishuHistoryView } from '../src/dashboard/web/session-history/FeishuHistoryView.js';
import { REPLY_CARD_FOOTER_MARKER } from '../src/im/lark/reply-card-footer-signature.js';
import { ui } from '../src/dashboard/web/ui.js';

const card = {
  header: { title: { tag: 'plain_text', content: 'Generic title', i18n: {
    en_us: 'Release review', zh_cn: '发布复核', ja_jp: 'リリース確認',
  } } },
  i18n_elements: {
    en_us: [{ tag: 'markdown', content: 'Verify the **canary** before Friday.' }],
    zh_cn: [{ tag: 'markdown', content: '周五前核对**灰度结果**。' }],
    ja_jp: [{ tag: 'markdown', content: '金曜までに結果を確認。' }],
    metadata: [{ tag: 'markdown', content: 'internal metadata' }],
  },
};
const originalLocale = ui.locale;
afterEach(() => { ui.locale = originalLocale; });

function fromHistory(data: Record<string, unknown>, source: 'cache' | 'live', locale: 'zh' | 'en') {
  const messageId = 'om_localized';
  const live = source === 'live' ? data : { elements: [[{ tag: 'text', text: '[卡片]' }]] };
  const message = buildStructuredHistoryMessage({
    msg_type: 'interactive', message_id: messageId, body: { content: JSON.stringify(live) },
  }, source === 'cache' ? { cardSnapshot: { messageId, card: data, bytes: 512, updatedAt: 1732950100000 } } : {});
  ui.locale = locale;
  return renderToStaticMarkup(createElement(FeishuHistoryView, { sessionId: 'demo', messages: [message] }));
}

it.each(['cache', 'live'] as const)('restores visible text and matching titles from a %s multilingual message card', source => {
  const zh = fromHistory(card, source, 'zh');
  expect(zh).toContain('发布复核');
  expect(zh).toContain('<strong>灰度结果</strong>');
  expect(zh).not.toMatch(/Release review|internal metadata|Generic title/);
  const en = fromHistory(card, source, 'en');
  expect(en).toContain('Release review');
  expect(en).toContain('Verify the <strong>canary</strong>');
  expect(en).not.toMatch(/发布复核|internal metadata|Generic title/);
});

it('uses the title of the available readable body when a translation is empty or absent', () => {
  const partial = {...card, i18n_elements:{ zh_cn:[], ja_jp:card.i18n_elements.ja_jp, en_us:card.i18n_elements.en_us }};
  expect(fromHistory(partial,'cache','zh')).toContain('Release review');
  expect(fromHistory({...card,i18n_elements:{ ja_jp:card.i18n_elements.ja_jp }},'live','en'))
    .toContain('リリース確認');
});

it('keeps ordinary simplified and 2.0 bodies, and never shows arbitrary metadata as a translation', () => {
  const ordinary = { elements: [[{tag:'text',text:'ordinary message'}]] };
  expect(fromHistory(ordinary,'live','zh')).toContain('ordinary message');
  const v2 = {schema:'2.0', ...card, body:{elements:[{tag:'markdown',content:'current 2.0 body'}]}};
  expect(fromHistory(v2,'cache','zh')).toContain('current 2.0 body');
  expect(fromHistory(v2,'cache','zh')).not.toContain('周五前');
  const unknown = { i18n_elements: { metadata: card.i18n_elements.metadata, en_us:[{ tag:'custom', secret:'hidden data' }] } };
  expect(fromHistory(unknown,'live','en')).not.toMatch(/internal metadata|hidden data/);
});

it('preserves text source semantics and visible button labels without enabling the original action', () => {
  const value = { elements: [], i18n_elements: { en_us: [
    {tag:'div',text:{tag:'plain_text',content:'Review **literal** and [example](https://example.org).'}},
    {tag:'action',actions:[{tag:'button',text:{tag:'plain_text',content:'Inspect'},
      value:{action:'hidden-callback-data'},url:'https://private.example/handler'}]},
  ]}};
  const html = fromHistory(value,'cache','en');
  expect(html).toContain('Review **literal** and [example](https://example.org).');
  expect(html).toContain('Inspect');
  expect(html).not.toMatch(/<strong>literal|href="https:\/\/example.org|hidden-callback-data|private.example|fh-card-title/);
});

it('falls back when the selected language only contains invisible nodes or internal markers', () => {
  const value = {...card, i18n_elements:{en_us:card.i18n_elements.en_us,zh_cn:[
    {tag:'custom', secret:'not a translation'},
    {tag:'markdown',content:REPLY_CARD_FOOTER_MARKER},
  ]}};
  const html = fromHistory(value,'cache','zh');
  expect(html).toContain('Release review');
  expect(html).not.toMatch(/not a translation|发布复核/);
});

it('prefers a newer live card and does not revive a recalled card from its saved translations', () => {
  const messageId = 'om_cached';
  const snapshot = { messageId, card, bytes: 512, updatedAt: 1732950100000 };
  const raw = { msg_type: 'interactive', message_id: messageId, update_time: '1732950500000',
    body: { content: JSON.stringify({ elements: [[{ tag:'text',text:'Newer ordinary card' }]] }) } };
  const display = (data: typeof raw & {deleted?: boolean}) => renderToStaticMarkup(createElement(FeishuHistoryView, {
    sessionId: 'demo', messages:[buildStructuredHistoryMessage(data,{cardSnapshot:snapshot})],
  }));
  expect(display(raw)).toContain('Newer ordinary card');
  expect(display(raw)).not.toMatch(/发布复核|Release review/);
  expect(display({...raw,update_time:String(snapshot.updatedAt),deleted:true})).not.toMatch(/发布复核|Release review|Newer ordinary card/);
});

it('keeps four-space leading indentation so a Markdown code block renders as <pre><code>', () => {
  // A leading four-space indent marks an indented code block; trimming the
  // whole body stripped it and rendered the code lines as a plain paragraph.
  const codeCard = {
    i18n_elements: {
      en_us: [{ tag: 'markdown', content: '    const a = 1;\n    const b = 2;\n' }],
    },
  };
  const html = fromHistory(codeCard, 'cache', 'en');
  expect(html).toContain('<pre><code>');
  expect(html).toContain('const a = 1;');
  expect(html).toContain('const b = 2;');
  expect(html).not.toMatch(/<p>const a = 1;/);
});

it('treats a zero-width-only translation as unreadable and falls back to the readable locale', () => {
  // A U+200B-only body passed the blocks.length gate but the Markdown
  // renderer strips U+200B, leaving an empty div and no locale fallback.
  const invisibleOnly = {
    i18n_elements: {
      zh_cn: [{ tag: 'markdown', content: '\u200b' }],
      en_us: [{ tag: 'markdown', content: 'Release ready' }],
    },
  };
  const zhHtml = fromHistory(invisibleOnly, 'cache', 'zh');
  expect(zhHtml).toContain('Release ready');
  expect(zhHtml).not.toContain('fh-card-md fh-markdown"></div>');
  const enHtml = fromHistory(invisibleOnly, 'cache', 'en');
  expect(enHtml).toContain('Release ready');
  expect(enHtml).not.toContain('fh-card-md fh-markdown"></div>');
});

it.each([
  ['U+2066 bidi isolate', '\u2066'],
  ['U+2067 bidi isolate', '\u2067'],
  ['U+2068 bidi isolate', '\u2068'],
  ['U+2069 bidi isolate', '\u2069'],
  ['U+202E bidi override', '\u202e'],
  ['U+00AD soft hyphen', '\u00ad'],
  ['U+FE0F variation selector', '\ufe0f'],
])('falls back when the zh translation is only %s', (_label, invisible) => {
  // Other default-ignorable code points are visually blank on their own but
  // were not covered by the explicit zero-width range set.
  const card = {
    i18n_elements: {
      zh_cn: [{ tag: 'markdown', content: invisible }],
      en_us: [{ tag: 'markdown', content: 'Release ready' }],
    },
  };
  const html = fromHistory(card, 'cache', 'zh');
  expect(html).toContain('Release ready');
  expect(html).not.toContain('fh-card-md fh-markdown"></div>');
});

import { describe, expect, it } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import {
  boundedPublicCommentary,
  CodexAppCotCollector,
  normalizeCodexAppCotMarker,
  prepareCodexAppCotMarker,
  prepareCodexCommentaryMarker,
} from '../src/services/codex-app-cot.js';
import {
  CODEX_APP_CONTROL_COT_PAYLOAD_MAX_BYTES,
  CodexAppControlLineDecoder,
  encodeCodexAppSignedControlMarker,
} from '../src/utils/codex-app-control.js';

describe('CodexAppCotCollector', () => {
  it('publishes public reasoning summaries but ignores raw reasoning deltas', () => {
    const collector = new CodexAppCotCollector();
    expect(collector.observe('item/reasoning/textDelta', { itemId: 'r1', delta: 'hidden chain' })).toEqual([]);
    expect(collector.observe('item/reasoning/summaryTextDelta', { itemId: 'r1', delta: '检查工程结构' })).toEqual([]);
    expect(collector.observe('item/completed', { item: { id: 'r1', type: 'reasoning' } })).toEqual([
      { kind: 'thinking', text: '检查工程结构' },
    ]);
  });

  it('streams complete public-summary sentences and emits only the remainder on completion', () => {
    const collector = new CodexAppCotCollector();
    expect(collector.observe('item/reasoning/summaryTextDelta', { itemId: 'r1', delta: '先检查工程' })).toEqual([]);
    expect(collector.observe('item/reasoning/summaryTextDelta', { itemId: 'r1', delta: '结构。接下来读取入口' })).toEqual([
      { kind: 'thinking', text: '先检查工程结构。' },
    ]);
    expect(collector.observe('item/completed', {
      item: { id: 'r1', type: 'reasoning', summary: ['先检查工程结构。接下来读取入口文件'] },
    })).toEqual([{ kind: 'thinking', text: '接下来读取入口文件' }]);
  });

  it('streams commentary only after its public phase is known', () => {
    const collector = new CodexAppCotCollector();
    collector.observe('item/started', { item: { id: 'm1', type: 'agentMessage', phase: 'commentary', text: '' } });
    expect(collector.observe('item/agentMessage/delta', { itemId: 'm1', delta: '正在读取。后续' })).toEqual([
      { kind: 'text', text: '正在读取。' },
    ]);
    expect(collector.observe('item/completed', {
      item: { id: 'm1', type: 'agentMessage', phase: 'commentary', text: '正在读取。后续处理' },
    })).toEqual([{ kind: 'text', text: '后续处理' }]);
  });

  it.each(['3.79.0', '0.25', '127.0.0.1'])('keeps %s intact when a commentary delta ends at a dot', value => {
    const collector = new CodexAppCotCollector();
    const item = { type: 'agentMessage', phase: 'commentary', id: 'm' };
    collector.observe('item/started', { item });
    const text = `当前值是 ${value}，继续检查。`;
    const entries = text.split(/(?<=\.)/).flatMap(delta =>
      collector.observe('item/agentMessage/delta', { itemId: item.id, delta }));
    expect(entries).toEqual([{ kind: 'text', text }]);
    expect(collector.observe('item/completed', { item: { ...item, text } })).toEqual([]);
  });

  it.each(['3.79.0', 'v3.79.0', 'V3.79.0', '-0.25', '+0.25', '120V', 'C+', 'C++', 'rev3.79.0'])(
    'keeps %s intact across unspaced progress chunks', value => {
      for (let length = 1; length < 200; length++) {
        const prefix = '长'.repeat(length);
        for (let offset = value.length; offset > 0; offset--) {
          const collector = new CodexAppCotCollector();
          const send = (delta: string) => collector.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta });
          const text = prefix + value + '，继续。结束';
          const entries = [
            ...send(prefix + value.slice(0, offset)),
            ...send(value.slice(offset) + '，继续。'),
            ...collector.observe('item/completed', { item: { type: 'reasoning', id: 'r', summary: [text] } }),
          ];
          const parts = entries.map(entry => entry.kind === 'thinking' ? entry.text : '');
          expect(parts.join('')).toBe(text);
          expect(parts.filter(part => part.includes(value))).toHaveLength(1);
        }
      }
    },
  );

  it('keeps a numeric suffix intact even after an unbroken ASCII identifier', () => {
    for (let length = 1; length < 200; length++) {
      const collector = new CodexAppCotCollector();
      const send = (delta: string) => collector.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta });
      const entries = [...send('x'.repeat(length) + 'v'), ...send('3.79.0'), ...send('，继续。')];
      expect(entries.some(entry => entry.kind === 'thinking' && entry.text.includes('v3.79.0'))).toBe(true);
    }
  });

  it('keeps a token like MR !36014 intact when streaming commentary and reasoning', () => {
    const commentary = new CodexAppCotCollector();
    commentary.observe('item/started', { item: { id: 'm1', type: 'agentMessage', phase: 'commentary' } });
    const send = (delta: string) => commentary.observe('item/agentMessage/delta', { itemId: 'm1', delta });
    const first = '我会关闭 Android MR !36014 中已评估的评论，再拉取最新的 `unstable/develop`，合入当前功能分支。';
    const second = '先确认工作区状态，避免碰到现有的本地改动。';
    expect(send('我会关闭 Android MR !')).toEqual([]);
    expect(send('36014 中已评估的评论，再拉取最新的 `unstable/develop`，合入当前功能分支。')).toEqual([
      { kind: 'text', text: first },
    ]);
    expect(send('先确认工作区状态，避免碰到现有的本地改动。')).toEqual([
      { kind: 'text', text: second },
    ]);
    expect(commentary.observe('item/completed', {
      item: { id: 'm1', type: 'agentMessage', phase: 'commentary', text: first + second },
    })).toEqual([]);

    const reasoning = new CodexAppCotCollector();
    const sendReasoning = (delta: string) => reasoning.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta });
    expect(sendReasoning('我会关闭 Android MR !')).toEqual([]);
    expect(sendReasoning('36014 中已评估的评论。')).toEqual([
      { kind: 'thinking', text: '我会关闭 Android MR !36014 中已评估的评论。' },
    ]);
    expect(reasoning.observe('item/completed', {
      item: { type: 'reasoning', id: 'r', summary: ['我会关闭 Android MR !36014 中已评估的评论。'] },
    })).toEqual([]);
  });

  it.each([
    ['MR!36014', '我会关闭 Android MR!36014 中已评估的评论。'],
    ['a != b', '确认 a != b 后再继续。'],
    ['https://example.com/search?q=1', '打开 https://example.com/search?q=1 看一下当前状态。'],
    ['!important', '样式里需要 !important 才能生效。'],
  ])('does not split at ASCII punctuation inside %s across delta boundaries', (token, text) => {
    const punctuation = token.includes('!') ? '!' : '?';
    const at = text.indexOf(punctuation);
    for (const splitAt of [at + 1, at + 2]) {
      const collector = new CodexAppCotCollector();
      const send = (delta: string) => collector.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta });
      const entries = [...send(text.slice(0, splitAt)), ...send(text.slice(splitAt))];
      expect(entries).toEqual([{ kind: 'thinking', text }]);
    }
  });

  it('still splits at sentence-ending ASCII punctuation followed by whitespace or CJK text', () => {
    const english = new CodexAppCotCollector();
    const sendEnglish = (delta: string) => english.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta });
    expect(sendEnglish('Done!')).toEqual([]);
    expect(sendEnglish(' Next')).toEqual([{ kind: 'thinking', text: 'Done!' }]);

    const cjk = new CodexAppCotCollector();
    const sendCjk = (delta: string) => cjk.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta });
    expect(sendCjk('完成!下一步')).toEqual([{ kind: 'thinking', text: '完成!' }]);
  });

  it.each(['reasoning', 'commentary'] as const)('drains a deferred %s sentence once and isolates the next stream', mode => {
    const collector = new CodexAppCotCollector();
    const id = 'item';
    if (mode === 'commentary') {
      collector.observe('item/started', { item: { id, type: 'agentMessage', phase: 'commentary' } });
    }
    const send = (delta: string) => collector.observe(
      mode === 'reasoning' ? 'item/reasoning/summaryTextDelta' : 'item/agentMessage/delta',
      { itemId: id, delta },
    );
    const kind = mode === 'reasoning' ? 'thinking' : 'text';

    expect(send('Working!')).toEqual([]);
    expect(collector.drain()).toEqual([{ kind, text: 'Working!' }]);
    expect(collector.drain()).toEqual([]);

    if (mode === 'commentary') {
      collector.observe('item/started', { item: { id, type: 'agentMessage', phase: 'commentary' } });
    }
    expect(send('Next?')).toEqual([]);
    expect(collector.drain()).toEqual([{ kind, text: 'Next?' }]);
  });

  it('streams complete sentences and flushes a final numeric period exactly once', () => {
    const collector = new CodexAppCotCollector();
    const send = (delta: string) => collector.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta });
    expect(send('Ready.')).toEqual([{ kind: 'thinking', text: 'Ready.' }]);
    expect(send(' Step 1.')).toEqual([]);
    expect(send(' ')).toEqual([{ kind: 'thinking', text: 'Step 1.' }]);
    expect(send('Step 2.')).toEqual([]);
    expect(collector.observe('item/completed', {
      item: { type: 'reasoning', id: 'r', summary: ['Ready. Step 1. Step 2.'] },
    })).toEqual([{ kind: 'thinking', text: 'Step 2.' }]);
  });

  it.each([
    ['reasoning', 'item/reasoning/summaryTextDelta', false],
    ['commentary', 'item/agentMessage/delta', true],
  ] as const)(
    'keeps the completion-only suffix after a whitespace-only separator delta (%s, #5565)',
    (_label, method, commentary) => {
      const collector = new CodexAppCotCollector();
      const id = 'r';
      if (commentary) {
        collector.observe('item/started', { item: { id, type: 'agentMessage', phase: 'commentary' } });
      }
      const entries = [
        ...collector.observe(method, { itemId: id, delta: 'Step 1.' }),
        ...collector.observe(method, { itemId: id, delta: ' ' }),
        ...collector.observe(method, { itemId: id, delta: 'Step 2.' }),
      ];
      entries.push(...collector.observe('item/completed', commentary
        ? { item: { type: 'agentMessage', phase: 'commentary', id, text: 'Step 1. Step 2. Step 3.' } }
        : { item: { type: 'reasoning', id, summary: ['Step 1. Step 2. Step 3.'] } }));
      const emitted = entries
        .map(entry => (entry.kind === 'thinking' || entry.kind === 'text' ? entry.text : ''))
        .join('');
      expect(emitted.replace(/\s+/g, '')).toBe('Step1.Step2.Step3.');
    },
  );

  it.each([
    ['reasoning', 'item/reasoning/summaryTextDelta', false],
    ['commentary', 'item/agentMessage/delta', true],
  ] as const)(
    'keeps the completion-only suffix when stream and authoritative share leading whitespace (%s)',
    (_label, method, commentary) => {
      const collector = new CodexAppCotCollector();
      const id = 'r';
      if (commentary) {
        collector.observe('item/started', { item: { id, type: 'agentMessage', phase: 'commentary' } });
      }
      const entries = [...collector.observe(method, { itemId: id, delta: ' Step 1. Step 2.' })];
      entries.push(...collector.observe('item/completed', commentary
        ? { item: { type: 'agentMessage', phase: 'commentary', id, text: ' Step 1. Step 2. Step 3.' } }
        : { item: { type: 'reasoning', id, summary: [' Step 1. Step 2. Step 3.'] } }));
      const emitted = entries
        .map(entry => (entry.kind === 'thinking' || entry.kind === 'text' ? entry.text : ''))
        .join('');
      expect(emitted.replace(/\s+/g, '')).toBe('Step1.Step2.Step3.');
    },
  );

  it('treats an over-long whitespace-only completion as blank before capping', () => {
    const longSpaces = ' '.repeat(2_001);
    const ideographicSpaces = '　'.repeat(1_000); // U+3000, trimmed by String.prototype.trim

    // A capped whitespace-only summary block must not become a visible ellipsis
    // and must not shadow the valid `item.text` fallback.
    expect(new CodexAppCotCollector().observe('item/completed', {
      item: { id: 'r', type: 'reasoning', summary: [longSpaces], text: 'Authoritative summary.' },
    })).toEqual([{ kind: 'thinking', text: 'Authoritative summary.' }]);
    expect(new CodexAppCotCollector().observe('item/completed', {
      item: { id: 'r', type: 'reasoning', summary: [{ type: 'summary_text', text: longSpaces }], text: 'Fallback.' },
    })).toEqual([{ kind: 'thinking', text: 'Fallback.' }]);
    expect(new CodexAppCotCollector().observe('item/completed', {
      item: { id: 'r', type: 'reasoning', summary: [longSpaces] },
    })).toEqual([]);
    expect(new CodexAppCotCollector().observe('item/completed', {
      item: { id: 'r', type: 'reasoning', text: longSpaces },
    })).toEqual([]);
    expect(new CodexAppCotCollector().observe('item/completed', {
      item: { id: 'r', type: 'reasoning', text: ideographicSpaces },
    })).toEqual([]);

    const commentary = new CodexAppCotCollector();
    commentary.observe('item/started', { item: { id: 'm', type: 'agentMessage', phase: 'commentary' } });
    expect(commentary.observe('item/completed', {
      item: { id: 'm', type: 'agentMessage', phase: 'commentary', text: longSpaces },
    })).toEqual([]);
  });

  it('preserves real tail content after an over-long leading whitespace prefix (#5740)', () => {
    const longSpaces = ' '.repeat(3_000);
    const longIdeographicSpaces = '　'.repeat(1_000); // 3,000 UTF-8 bytes > THINKING_MAX_BYTES

    // Direct completion: reasoning summary string, object, multi-block, item.text, and multibyte whitespace
    expect(new CodexAppCotCollector().observe('item/completed', {
      item: { id: 'r1', type: 'reasoning', summary: [`${longSpaces}Tail.`] },
    })).toEqual([{ kind: 'thinking', text: 'Tail.' }]);
    expect(new CodexAppCotCollector().observe('item/completed', {
      item: { id: 'r2', type: 'reasoning', summary: [{ type: 'summary_text', text: `${longSpaces}Tail.` }] },
    })).toEqual([{ kind: 'thinking', text: 'Tail.' }]);
    expect(new CodexAppCotCollector().observe('item/completed', {
      item: { id: 'r3', type: 'reasoning', summary: ['First.', `${longSpaces}Second.`] },
    })).toEqual([{ kind: 'thinking', text: 'First.\n\nSecond.' }]);
    expect(new CodexAppCotCollector().observe('item/completed', {
      item: { id: 'r4', type: 'reasoning', text: `${longIdeographicSpaces}中文尾段。` },
    })).toEqual([{ kind: 'thinking', text: '中文尾段。' }]);

    // Direct completion: commentary & async notice
    const commentary = new CodexAppCotCollector();
    commentary.observe('item/started', { item: { id: 'm1', type: 'agentMessage', phase: 'commentary' } });
    expect(commentary.observe('item/completed', {
      item: { id: 'm1', type: 'agentMessage', phase: 'commentary', text: `${longSpaces}Tail.` },
    })).toEqual([{ kind: 'text', text: 'Tail.' }]);
    expect(new CodexAppCotCollector().observe('item/completed', {
      item: { id: 'n1', type: 'agentMessage', delivery: 'async', phase: 'final_answer', text: `${longSpaces}Notice.` },
    })).toEqual([{ kind: 'text', text: 'Notice.' }]);

    // Streaming delta + item/completed coordinate alignment for both reasoning and commentary
    for (const [method, commentaryMode] of [
      ['item/reasoning/summaryTextDelta', false],
      ['item/agentMessage/delta', true],
    ] as const) {
      const makeCollector = (id: string) => {
        const c = new CodexAppCotCollector();
        if (commentaryMode) {
          c.observe('item/started', { item: { id, type: 'agentMessage', phase: 'commentary' } });
        }
        return c;
      };
      const complete = (c: CodexAppCotCollector, id: string, text?: string) => c.observe(
        'item/completed',
        commentaryMode
          ? { item: { id, type: 'agentMessage', phase: 'commentary', ...(text !== undefined ? { text } : {}) } }
          : { item: { id, type: 'reasoning', ...(text !== undefined ? { summary: [text] } : {}) } },
      );
      const joinText = (entries: ReturnType<CodexAppCotCollector['observe']>) =>
        entries.map(e => (e.kind === 'thinking' || e.kind === 'text' ? e.text : '')).join(' ');

      // 1) Split pure-whitespace deltas before real text + completion-only tail
      const c1 = makeCollector('s1');
      const e1 = [
        ...c1.observe(method, { itemId: 's1', delta: ' '.repeat(1_500) }),
        ...c1.observe(method, { itemId: 's1', delta: ' '.repeat(1_500) }),
        ...c1.observe(method, { itemId: 's1', delta: 'Step 1.' }),
        ...complete(c1, 's1', `${longSpaces}Step 1. Step 2.`),
      ];
      expect(joinText(e1)).toBe('Step 1. Step 2.');

      // 2) Single over-cap leading-whitespace delta + completion-only tail
      const c2 = makeCollector('s2');
      const e2 = [
        ...c2.observe(method, { itemId: 's2', delta: `${longSpaces}Step 1.` }),
        ...complete(c2, 's2', `${longSpaces}Step 1. Step 2.`),
      ];
      expect(joinText(e2)).toBe('Step 1. Step 2.');

      // 3) Stream sends only leading whitespace; real text arrives only in item/completed
      const c3 = makeCollector('s3');
      const e3 = [
        ...c3.observe(method, { itemId: 's3', delta: longSpaces }),
        ...complete(c3, 's3', `${longSpaces}Tail.`),
      ];
      expect(joinText(e3)).toBe('Tail.');

      // 4) Stream-only completion with no authoritative text
      const c4 = makeCollector('s4');
      const e4 = [
        ...c4.observe(method, { itemId: 's4', delta: `${longSpaces}Stream only` }),
        ...complete(c4, 's4'),
      ];
      expect(joinText(e4)).toBe('Stream only');

      // 5) Real content itself exceeds THINKING_MAX_CHARS after leading spaces: still capped cleanly
      const longBody = 'a'.repeat(2_500);
      const c5 = makeCollector('s5');
      const e5 = [
        ...c5.observe(method, { itemId: 's5', delta: `${longSpaces}${longBody}` }),
        ...complete(c5, 's5', `${longSpaces}${longBody}`),
      ];
      const joined5 = e5.map(e => (e.kind === 'thinking' || e.kind === 'text' ? e.text : '')).join('');
      expect(joined5.length).toBe(2_000);
      expect(joined5.endsWith('…')).toBe(true);
      expect(joined5.startsWith('aaaa')).toBe(true);
    }
  });

  it.each([false, true])('keeps a completion-only tail across multi-block whitespace coordinates (indexed=%s)', indexed => {
    // Real Codex 0.177 shape: summary blocks carry `summaryIndex`, deltas are
    // forwarded raw, and `summaryPartAdded` marks a new block. The stream trims
    // each block's leading run when indexed; legacy deltas without indices keep
    // later padding as internal separators. Both must retain completion-only text.
    const collect = (
      first: { delta: string; block: string },
      second: { delta: string; block: string },
    ) => {
      const collector = new CodexAppCotCollector();
      const id = 'r';
      const entries = [
        ...collector.observe('item/reasoning/summaryTextDelta', { itemId: id, ...(indexed ? { summaryIndex: 0 } : {}), delta: first.delta }),
        ...collector.observe('item/reasoning/summaryPartAdded', { itemId: id, ...(indexed ? { summaryIndex: 1 } : {}) }),
        ...collector.observe('item/reasoning/summaryTextDelta', { itemId: id, ...(indexed ? { summaryIndex: 1 } : {}), delta: second.delta }),
        ...collector.observe('item/completed', {
          item: { id, type: 'reasoning', summary: [first.block, second.block] },
        }),
      ];
      return entries
        .map(entry => (entry.kind === 'thinking' || entry.kind === 'text' ? entry.text : ''))
        .join(' ');
    };

    // Review repro: the later block has two ordinary leading spaces and the
    // tail exists only in item/completed.
    expect(collect(
      { delta: 'First.', block: 'First.' },
      { delta: '\n\n  Second.', block: '  Second. Completion-only tail.' },
    )).toBe('First. Second. Completion-only tail.');

    // The first block also carries leading whitespace: the stream removes only
    // the global run, so alignment must not re-trim every block.
    expect(collect(
      { delta: '  First.', block: '  First.' },
      { delta: '\n\n  Second.', block: '  Second. Completion-only tail.' },
    )).toBe('First. Second. Completion-only tail.');

    // Tab indentation on the later block.
    expect(collect(
      { delta: 'First.', block: 'First.' },
      { delta: '\n\n\tSecond.', block: '\tSecond. Completion-only tail.' },
    )).toBe('First. Second. Completion-only tail.');
  });

  it.each(['single delta', 'split padding', 'ideographic padding', 'index only', 'part only'])(
    'preserves streamed later summary blocks after over-long leading whitespace (%s, #5763)', mode => {
      const collector = new CodexAppCotCollector();
      const padding = mode === 'ideographic padding' ? '　'.repeat(1_000) : ' '.repeat(3_000);
      const deltas = mode === 'split padding' || mode === 'ideographic padding'
        ? ['\n\n', padding.slice(0, padding.length / 2), padding.slice(padding.length / 2), 'Second.']
        : [`\n\n${padding}Second.`];
      const entries = [
        ...collector.observe('item/reasoning/summaryTextDelta', { itemId: 'r', summaryIndex: 0, delta: 'First.' }),
        ...(mode === 'index only' ? [] : collector.observe('item/reasoning/summaryPartAdded', { itemId: 'r', summaryIndex: 1 })),
        ...deltas.flatMap(delta => collector.observe('item/reasoning/summaryTextDelta', {
          itemId: 'r', ...(mode === 'part only' ? {} : { summaryIndex: 1 }), delta,
        })),
        ...collector.observe('item/completed', {
          item: { id: 'r', type: 'reasoning', summary: ['First.', `${padding}Second. Completion-only tail.`] },
        }),
      ];
      const text = entries.map(entry => entry.kind === 'thinking' ? entry.text : '').join(' ');
      expect(text).toBe('First. Second. Completion-only tail.');
    },
  );

  it('keeps indexed blocks stream-only and preserves spaces inside a block', () => {
    const collector = new CodexAppCotCollector();
    const send = (summaryIndex: number, delta: string) => collector.observe(
      'item/reasoning/summaryTextDelta', { itemId: 'r', summaryIndex, delta },
    );
    const entries = [
      ...send(0, 'First.'),
      ...send(1, ' '.repeat(3_000)),
      ...send(1, 'Two'),
      // Repeated notification for the same part must not restart trimming.
      ...collector.observe('item/reasoning/summaryPartAdded', { itemId: 'r', summaryIndex: 1 }),
      ...send(1, ' words.'),
      ...send(2, '　'.repeat(1_000)),
      ...send(3, 'Third.'),
      ...collector.observe('item/completed', { item: { id: 'r', type: 'reasoning' } }),
    ];
    expect(entries.filter(entry => entry.kind === 'thinking').map(entry => entry.text))
      .toEqual(['First.', 'Two words.', 'Third.']);
  });

  it.each(['a'.repeat(2_500), '思'.repeat(1_000)])('keeps the same shared cap after removing block padding (%#)', body => {
    const collect = (padding: string) => {
      const collector = new CodexAppCotCollector();
      return [
        ...collector.observe('item/reasoning/summaryTextDelta', { itemId: 'r', summaryIndex: 0, delta: 'First.' }),
        ...collector.observe('item/reasoning/summaryTextDelta', { itemId: 'r', summaryIndex: 1, delta: padding + body }),
        ...collector.observe('item/completed', { item: { id: 'r', type: 'reasoning', summary: ['First.', padding + body] } }),
      ];
    };
    const entries = collect(' '.repeat(3_000));
    expect(entries).toEqual(collect(''));
    for (const entry of entries) expect(normalizeCodexAppCotMarker({ turnId: 'om_1', entries: [entry] }))
      .toEqual({ turnId: 'om_1', entries: [entry] });
  });

  it('clears indexed block state on completion and reset', () => {
    const collector = new CodexAppCotCollector();
    const send = (itemId: string, delta: string) => collector.observe(
      'item/reasoning/summaryTextDelta', { itemId, summaryIndex: 1, delta },
    );
    expect(send('r', 'Old.')).toEqual([{ kind: 'thinking', text: 'Old.' }]);
    expect(send('other', 'Other.')).toEqual([{ kind: 'thinking', text: 'Other.' }]);
    expect(collector.observe('item/completed', { item: { id: 'r', type: 'reasoning' } })).toEqual([]);
    expect(send('r', `${' '.repeat(3_000)}New.`)).toEqual([{ kind: 'thinking', text: 'New.' }]);
    collector.reset();
    expect(send('r', `${' '.repeat(3_000)}Reset.`)).toEqual([{ kind: 'thinking', text: 'Reset.' }]);
    expect(send('other', `${' '.repeat(3_000)}Independent.`)).toEqual([{ kind: 'thinking', text: 'Independent.' }]);
  });

  it('prefers the cap-safe candidate when a completion-only later block has long leading whitespace', () => {
    // The second block never arrives as a stream delta, so `state.full` stays
    // clean and only the first block was emitted. The raw global-trim candidate
    // still contains the later block's long leading run (the global trim only
    // removes the start of the whole join), which caps into "…"; the
    // per-block-trimmed candidate is cap-safe and already shares the prefix, so
    // it must win and preserve the completion-only tail.
    const collector = new CodexAppCotCollector();
    const id = 'r';
    const entries = [
      ...collector.observe('item/reasoning/summaryTextDelta', { itemId: id, summaryIndex: 0, delta: 'First.' }),
      ...collector.observe('item/completed', {
        item: { id, type: 'reasoning', summary: ['First.', `${' '.repeat(3_000)}Second. Completion-only tail.`] },
      }),
    ];
    const text = entries
      .map(entry => (entry.kind === 'thinking' || entry.kind === 'text' ? entry.text : ''))
      .join(' ');
    expect(text).toBe('First. Second. Completion-only tail.');
    expect(text).not.toContain('…');
  });

  it('recovers the real tail on legacy unindexed streams when a later block has over-long leading whitespace (#5813)', () => {
    // Exact #5813 repro: unindexed deltas with 3000 leading spaces in block 2.
    const collector = new CodexAppCotCollector();
    const entries = [
      ...collector.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta: 'First.' }),
      ...collector.observe('item/reasoning/summaryTextDelta', {
        itemId: 'r',
        delta: `\n\n${' '.repeat(3_000)}Second.`,
      }),
      ...collector.observe('item/completed', {
        item: { id: 'r', type: 'reasoning', summary: ['First.', `${' '.repeat(3_000)}Second.`] },
      }),
    ];
    expect(entries.filter(entry => entry.kind === 'thinking').map(entry => entry.text))
      .toEqual(['First.', 'Second.']);

    // Multi-delta whitespace flooding after hitting cap must not prematurely emit "…"
    // and must still recover a single-character real tail.
    const flooded = new CodexAppCotCollector();
    const floodedEntries = [
      ...flooded.observe('item/reasoning/summaryTextDelta', { itemId: 'r2', delta: 'First.' }),
      ...flooded.observe('item/reasoning/summaryTextDelta', { itemId: 'r2', delta: `\n\n${' '.repeat(3_000)}` }),
      ...Array.from({ length: 20 }, () =>
        flooded.observe('item/reasoning/summaryTextDelta', { itemId: 'r2', delta: ' '.repeat(100) }),
      ).flat(),
      ...flooded.observe('item/reasoning/summaryTextDelta', { itemId: 'r2', delta: 'X' }),
      ...flooded.observe('item/completed', {
        item: { id: 'r2', type: 'reasoning', summary: ['First.', `${' '.repeat(3_000)}X`] },
      }),
    ];
    expect(floodedEntries.filter(entry => entry.kind === 'thinking').map(entry => entry.text))
      .toEqual(['First.', 'X']);

    // Unindexed stream with no explicit newline separator and non-sentence block 1.
    const noNewline = new CodexAppCotCollector();
    const noNewlineEntries = [
      ...noNewline.observe('item/reasoning/summaryTextDelta', { itemId: 'r3', delta: 'First' }),
      ...noNewline.observe('item/reasoning/summaryTextDelta', {
        itemId: 'r3',
        delta: `${' '.repeat(3_000)}Second.`,
      }),
      ...noNewline.observe('item/completed', {
        item: { id: 'r3', type: 'reasoning', summary: ['First', `${' '.repeat(3_000)}Second.`] },
      }),
    ];
    expect(noNewlineEntries.filter(entry => entry.kind === 'thinking').map(entry => entry.text))
      .toEqual(['First', 'Second.']);

    // Unindexed CJK multi-block with over-long padding stays inside byte cap and keeps CJK tail.
    const cjkBody = '思'.repeat(1_000);
    const cjkCollector = new CodexAppCotCollector();
    const cjkEntries = [
      ...cjkCollector.observe('item/reasoning/summaryTextDelta', { itemId: 'r4', delta: '第一段。' }),
      ...cjkCollector.observe('item/reasoning/summaryTextDelta', {
        itemId: 'r4',
        delta: `\n\n${'　'.repeat(1_500)}${cjkBody}`,
      }),
      ...cjkCollector.observe('item/completed', {
        item: { id: 'r4', type: 'reasoning', summary: ['第一段。', `${'　'.repeat(1_500)}${cjkBody}`] },
      }),
    ];
    const cjkTexts = cjkEntries.filter(entry => entry.kind === 'thinking').map(entry => entry.text);
    expect(cjkTexts[0]).toBe('第一段。');
    expect(cjkTexts[1]).toContain('思思思');
    for (const entry of cjkEntries) {
      expect(normalizeCodexAppCotMarker({ turnId: 'om_1', entries: [entry] }))
        .toEqual({ turnId: 'om_1', entries: [entry] });
    }

    // Divergent authoritative completion must not duplicate or overwrite unrelated streamed text.
    const divergent = new CodexAppCotCollector();
    const divergentEntries = [
      ...divergent.observe('item/reasoning/summaryTextDelta', { itemId: 'r5', delta: 'Original.' }),
      ...divergent.observe('item/reasoning/summaryTextDelta', { itemId: 'r5', delta: `\n\n${' '.repeat(3_000)}` }),
      ...divergent.observe('item/completed', {
        item: { id: 'r5', type: 'reasoning', summary: ['Completely rewritten summary.'] },
      }),
    ];
    expect(divergentEntries.filter(entry => entry.kind === 'thinking').map(entry => entry.text))
      .not.toContain('Completely rewritten summary.');
  });

  it('does not let the cap marker coordinate break tail recovery on chunked newline padding', () => {
    // Review follow-up to #5813: when a newline-rich over-long run is delivered
    // in chunks, boundary advancement can move `emitted` onto the synthetic cap
    // "…" coordinate. Mapping that consumed prefix onto the normalized candidate
    // must ignore the marker (it is never emitted text), otherwise the offset
    // alignment rejects the whole tail and the real last block is lost.
    const pad = `${' '.repeat(1_900)}${'\n'.repeat(100)}`;
    const stream = `First.${pad}Second.`;
    const collector = new CodexAppCotCollector();
    const entries = [];
    for (let index = 0; index < stream.length; index += 100) {
      entries.push(...collector.observe('item/reasoning/summaryTextDelta', {
        itemId: 'r',
        delta: stream.slice(index, index + 100),
      }));
    }
    entries.push(...collector.observe('item/completed', {
      item: { id: 'r', type: 'reasoning', summary: ['First.', `${pad}Second.`] },
    }));
    expect(entries.filter(entry => entry.kind === 'thinking').map(entry => entry.text))
      .toEqual(['First.', 'Second.']);
  });

  it('keeps a real streamed ellipsis when recovering a completion-only tail', () => {
    // Review P2: "…" is ambiguous — it can be a synthetic cap marker OR genuine
    // model text the stream already emitted. Only a confirmed cap marker may be
    // dropped from the offset mapping; a real ellipsis must stay so completion
    // emits just the new tail and never duplicates the ellipsis ("……Tail.").
    const body = '思'.repeat(117);
    const collector = new CodexAppCotCollector();
    const entries = [
      ...collector.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta: 'First.' }),
      ...collector.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta: `\n\n  ${body}` }),
      ...collector.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta: '…' }),
      ...collector.observe('item/completed', {
        item: { id: 'r', type: 'reasoning', summary: ['First.', `  ${body}…Tail.`] },
      }),
    ];
    const texts = entries.filter(entry => entry.kind === 'thinking').map(entry => entry.text);
    expect(texts).toEqual(['First.', `${body}…`, 'Tail.']);
    expect(texts.join('')).not.toContain('……');
    expect(texts.join('').split('…').length - 1).toBe(1);
  });

  it('keeps provenance of a real ellipsis at the exact char-cap boundary when re-capping', () => {
    // Review P2 follow-up: a genuine "…" can sit exactly at the 2000-char limit
    // with `full === emitted === 2000` and no cap flag. Appending one more char
    // makes the cap rebuild a verbatim-identical buffer (the dropped boundary
    // char and the marker are both "…"), so the prior "real ellipsis" provenance
    // must be preserved. Otherwise completion strips it and re-emits "…X.".
    const first = `${'A'.repeat(77)}.`;
    const body = '@'.repeat(1_917);
    const suffix = `  ${body}…`;
    const collector = new CodexAppCotCollector();
    const all: string[] = [];
    const send = (delta: string) => {
      all.push(...collector.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta })
        .filter(entry => entry.kind === 'thinking').map(entry => entry.text));
    };
    send(first);
    send('\n\n');
    for (let i = 0; i < suffix.length; i += 120) send(suffix.slice(i, i + 120));
    send('X');
    const completion = collector.observe('item/completed', {
      item: { id: 'r', type: 'reasoning', summary: [first, `  ${body}…X.`] },
    });
    all.push(...completion.filter(entry => entry.kind === 'thinking').map(entry => entry.text));

    expect(completion.filter(entry => entry.kind === 'thinking').map(entry => entry.text))
      .toEqual(['X.']);
    const joined = all.join('');
    expect(joined).not.toContain('……');
    expect(joined.split('…').length - 1).toBe(1);
  });

  it('keeps cap coordinates aligned under fine-grained multibyte whitespace chunking (#5834)', () => {
    // Exact #5834 repro: U+3000 (3 bytes/char) hits THINKING_MAX_BYTES with 1-byte
    // slack (2199/2200), then char-by-char ASCII deltas previously embedded "…",
    // cleared `capped`, emitted "….", and dropped "Second.".
    const pad = '　'.repeat(900);
    const stream = `First.${pad}Second.`;
    for (const chunkSize of [1, 2, 3, 7, 13, 60, 120]) {
      const collector = new CodexAppCotCollector();
      const entries = [];
      for (let i = 0; i < stream.length; i += chunkSize) {
        entries.push(...collector.observe('item/reasoning/summaryTextDelta', {
          itemId: 'r',
          delta: stream.slice(i, i + chunkSize),
        }));
      }
      entries.push(...collector.observe('item/completed', {
        item: { id: 'r', type: 'reasoning', summary: ['First.', `${pad}Second.`] },
      }));
      expect(entries.filter(e => e.kind === 'thinking').map(e => e.text))
        .toEqual(['First.', 'Second.']);
    }

    // Byte-cap shrinking `full` below `emitted` across whitespace ("\n\n\n\n" at
    // byte 2200, then "Second.") must still align and recover the real tail.
    const wsShrink = new CodexAppCotCollector();
    const wsPad = `${'　'.repeat(730)}\n\n\n\n`;
    const wsEntries = [
      ...wsShrink.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta: 'First.' }),
      ...wsShrink.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta: wsPad }),
      ...wsShrink.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta: 'S' }),
      ...wsShrink.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta: 'econd.' }),
      ...wsShrink.observe('item/completed', {
        item: { id: 'r', type: 'reasoning', summary: ['First.', `${wsPad}Second.`] },
      }),
    ];
    expect(wsEntries.filter(e => e.kind === 'thinking').map(e => e.text))
      .toEqual(['First.', 'Second.']);

    // Byte-cap shrinking over already-emitted prose ("abc." ends at exact 2200 bytes)
    // must snapshot the emitted prefix so completion emits only "X" without re-emitting "bc.".
    const proseShrink = new CodexAppCotCollector();
    const prosePad = '　'.repeat(730);
    const proseEntries = [
      ...proseShrink.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta: 'First.' }),
      ...proseShrink.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta: `${prosePad}abc.` }),
      ...proseShrink.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta: 'X' }),
      ...proseShrink.observe('item/completed', {
        item: { id: 'r', type: 'reasoning', summary: ['First.', `${prosePad}abc.X`] },
      }),
    ];
    expect(proseEntries.filter(e => e.kind === 'thinking').map(e => e.text))
      .toEqual(['First.', 'abc.', 'X']);

    // Exact 120-char chunk boundary landing on a synthetic cap "…" must never
    // stream a bare "…" mid-turn before authoritative completion arrives.
    const exactBoundary = new CodexAppCotCollector();
    const head = `${'A'.repeat(37)}.`; // 38 bytes; + 600*3 = 1838; + 119*3 + 3 = 2198 (pending len = 120)
    const boundaryStream = `${head}${pad}Second.`;
    const boundaryEntries = [];
    for (let i = 0; i < boundaryStream.length; i += 120) {
      boundaryEntries.push(...exactBoundary.observe('item/reasoning/summaryTextDelta', {
        itemId: 'r',
        delta: boundaryStream.slice(i, i + 120),
      }));
    }
    expect(boundaryEntries.filter(e => e.kind === 'thinking').map(e => e.text))
      .toEqual([head]);
    boundaryEntries.push(...exactBoundary.observe('item/completed', {
      item: { id: 'r', type: 'reasoning', summary: [head, `${pad}Second.`] },
    }));
    expect(boundaryEntries.filter(e => e.kind === 'thinking').map(e => e.text))
      .toEqual([head, 'Second.']);

    // Pure-whitespace over-cap trailing block must not emit a stray synthetic "…".
    const trailingWsOnly = new CodexAppCotCollector();
    const wsOnlyEntries = [
      ...trailingWsOnly.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta: 'First.' }),
      ...trailingWsOnly.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta: pad }),
      ...trailingWsOnly.observe('item/completed', {
        item: { id: 'r', type: 'reasoning', summary: ['First.', pad] },
      }),
    ];
    expect(wsOnlyEntries.filter(e => e.kind === 'thinking').map(e => e.text))
      .toEqual(['First.']);

    // Real ellipsis at the exact UTF-8 byte-cap boundary (2200 bytes) keeps real
    // provenance on re-cap so completion emits only "X." without duplicating "…".
    const byteEllipsis = new CodexAppCotCollector();
    const byteFirst = `${'A'.repeat(119)}.`; // 120 bytes
    const byteSuffix = `  ${'a'.repeat(39)}${'思'.repeat(678)}…`; // 720 chars (6*120), 2078 bytes; total = 2200
    const byteEllipsisAll: string[] = [];
    const sendByte = (delta: string) => {
      byteEllipsisAll.push(...byteEllipsis.observe('item/reasoning/summaryTextDelta', {
        itemId: 'r',
        delta,
      }).filter(e => e.kind === 'thinking').map(e => e.text));
    };
    sendByte(byteFirst);
    sendByte('\n\n');
    for (let i = 0; i < byteSuffix.length; i += 120) {
      sendByte(byteSuffix.slice(i, i + 120));
    }
    sendByte('X');
    const byteEllipsisComplete = byteEllipsis.observe('item/completed', {
      item: { id: 'r', type: 'reasoning', summary: [byteFirst, `${byteSuffix}X.`] },
    }).filter(e => e.kind === 'thinking').map(e => e.text);
    expect(byteEllipsisComplete).toEqual(['X.']);
    const byteJoined = [...byteEllipsisAll, ...byteEllipsisComplete].join('');
    expect(byteJoined).not.toContain('……');
    expect(byteJoined.split('…').length - 1).toBe(1);
  });

  it('does not stream a cap-edge digit-dot early when the cap delta ends in whitespace', () => {
    // Geometry: "First." (6 bytes) + 729 U+3000 (2187 bytes) + "7." (2 bytes)
    // = 2195 content bytes; the byte cap reserves 3 bytes for "…", so the cut
    // lands right after "7." while the same delta still carries 100 trailing
    // U+3000 past the cut. The cap cut is not a real token boundary, so the
    // digit-dot guard must stay conservative and keep the pre-fix streaming
    // timing; completion still recovers the edge and the real tail once.
    const pad = '　'.repeat(729);
    const trailing = '　'.repeat(100);
    const collector = new CodexAppCotCollector();
    const streamed: string[] = [];
    streamed.push(...collector.observe('item/reasoning/summaryTextDelta', {
      itemId: 'r', delta: 'First.',
    }).filter(e => e.kind === 'thinking').map(e => e.text));
    streamed.push(...collector.observe('item/reasoning/summaryTextDelta', {
      itemId: 'r', delta: `${pad}7.${trailing}`,
    }).filter(e => e.kind === 'thinking').map(e => e.text));
    expect(streamed).toEqual(['First.']);

    const completed = collector.observe('item/completed', {
      item: { id: 'r', type: 'reasoning', summary: ['First.', `${pad}7.${trailing}Tail.`] },
    }).filter(e => e.kind === 'thinking').map(e => e.text);
    const joined = [...streamed, ...completed].join('|');
    expect(joined).toContain('7.');
    expect(joined).toContain('Tail.');
    expect(joined.split('Tail.').length - 1).toBe(1);
    expect(joined).not.toContain('……');
    expect(joined).not.toMatch(/…[.。!？?]/);
  });

  it('does not re-emit an already streamed suffix after a cap-shrink fast path remap (#5834 review)', () => {
    // Geometry is exactly 2200 UTF-8 bytes: 5 ASCII + 730 思 (2190) + the real
    // model ellipsis and "b." (5). Streaming it consumes through "b."; the next
    // "X" pushes the merge over the byte cap, shrinks the buffer, captures an
    // emitted snapshot and clamps `emitted` to the shortened length. Completion
    // then takes the `normalized.startsWith(full)` fast path because the cap's
    // synthetic "…" coincides with the real "…" at the boundary; the stale
    // clamped offset must not slice the already-delivered "b." again.
    const text = 'A'.repeat(5) + '思'.repeat(730) + '…b.';
    expect(Buffer.byteLength(text, 'utf8')).toBe(2200);
    const variants: string[][] = [
      [text, 'X'],
      ['A'.repeat(5) + '思'.repeat(730) + '…', 'b.', 'X'],
      [...text, 'X'],
    ];
    for (const chunks of variants) {
      const collector = new CodexAppCotCollector();
      const streamed: string[] = [];
      for (const delta of chunks) {
        streamed.push(...collector.observe('item/reasoning/summaryTextDelta', {
          itemId: 'r', delta,
        }).filter(e => e.kind === 'thinking').map(e => e.text));
      }
      // Positive control: the suffix really was delivered before completion.
      expect(streamed.join('')).toContain('b.');
      const completed = collector.observe('item/completed', {
        item: { id: 'r', type: 'reasoning', summary: [text] },
      }).filter(e => e.kind === 'thinking').map(e => e.text);
      expect(completed).not.toContain('b.');
      const joined = [...streamed, ...completed].join('');
      expect(joined.split('b.').length - 1).toBe(1);
    }
  });

  it('fails closed when the emitted snapshot diverges from the authoritative tail', () => {
    // Same 2200-byte cap geometry as the duplicate regression, but the
    // authoritative completed text rewrites the cut suffix ("b." -> "c."). The
    // captured snapshot no longer aligns to the authoritative text, so the
    // final remap must not speculate and slice the stale clamped offset (which
    // would wrongly emit the rewritten "c.").
    const streamTail = 'A'.repeat(5) + '思'.repeat(730) + '…b.';
    const authoritativeTail = 'A'.repeat(5) + '思'.repeat(730) + '…c.';
    expect(Buffer.byteLength(streamTail, 'utf8')).toBe(2200);
    for (const chunks of [[streamTail, 'X'], [...streamTail, 'X']]) {
      const collector = new CodexAppCotCollector();
      const streamed: string[] = [];
      for (const delta of chunks) {
        streamed.push(...collector.observe('item/reasoning/summaryTextDelta', {
          itemId: 'r', delta,
        }).filter(e => e.kind === 'thinking').map(e => e.text));
      }
      expect(streamed.join('')).toContain('b.');
      const completed = collector.observe('item/completed', {
        item: { id: 'r', type: 'reasoning', summary: [authoritativeTail] },
      }).filter(e => e.kind === 'thinking').map(e => e.text);
      expect(completed).toEqual([]);
      const joined = [...streamed, ...completed].join('');
      expect(joined).toContain('b.');
      expect(joined).not.toContain('c.');
    }
  });

  it('never drops an authoritative tail when a streamed prefix contains whitespace separators', () => {
    const stripWs = (value: string) => value.replace(/\s+/g, '');
    const texts = [
      'Step 1. Step 2. Step 3.',
      ' Step 1. Step 2. Step 3.',
      '  Leading sentence one. Leading two! Three?  ',
      'Hello world foo bar baz qux.',
      'First sentence. Second sentence! Third? Fourth.',
      'line one\nline two\nline three\nline four',
      'value 3.79.0 then 127.0.0.1 end here.',
      '中文 空格 分隔 的 句子。还有第二句！第三句。',
    ];
    for (const [method, commentary] of [
      ['item/reasoning/summaryTextDelta', false],
      ['item/agentMessage/delta', true],
    ] as const) {
      for (const text of texts) {
        for (let cut = 1; cut < text.length; cut++) {
          const prefix = text.slice(0, cut);
          const chunkings: string[][] = [[prefix], [...prefix]];
          for (let split = 1; split < prefix.length; split++) {
            chunkings.push([prefix.slice(0, split), prefix.slice(split)]);
          }
          for (let index = 0; index < prefix.length; index++) {
            if (/\s/.test(prefix[index])) {
              chunkings.push([prefix.slice(0, index), prefix[index], prefix.slice(index + 1)]);
            }
          }
          for (const chunks of chunkings) {
            const collector = new CodexAppCotCollector();
            const id = 'r';
            if (commentary) {
              collector.observe('item/started', { item: { id, type: 'agentMessage', phase: 'commentary' } });
            }
            const entries = chunks.flatMap(delta => collector.observe(method, { itemId: id, delta }));
            entries.push(...collector.observe('item/completed', commentary
              ? { item: { type: 'agentMessage', phase: 'commentary', id, text } }
              : { item: { type: 'reasoning', id, summary: [text] } }));
            const emitted = entries
              .map(entry => (entry.kind === 'thinking' || entry.kind === 'text' ? entry.text : ''))
              .join('');
            expect(stripWs(emitted)).toBe(stripWs(text));
          }
        }
      }
    }
  });

  it('maps commentary and tool lifecycle notifications in display order', () => {
    const collector = new CodexAppCotCollector();
    expect(collector.observe('item/completed', {
      item: { id: 'm1', type: 'agentMessage', phase: 'commentary', text: '我先读取入口文件。' },
    })).toEqual([{ kind: 'text', text: '我先读取入口文件。' }]);
    expect(collector.observe('item/started', {
      item: { id: 'c1', type: 'commandExecution', command: 'rg --files' },
    })).toEqual([{ kind: 'tool_call', id: 'c1', name: 'shell', args: '{"command":"rg --files"}' }]);
    expect(collector.observe('item/completed', {
      item: { id: 'c1', type: 'commandExecution', status: 'completed', exitCode: 0, durationMs: 1_240, aggregatedOutput: 'README.md\nsrc/index.ts' },
    })).toEqual([{ kind: 'tool_result', id: 'c1', result: '✓ 1.2s\nREADME.md\nsrc/index.ts' }]);
  });

  it('renders file changes as a write operation with a concise path subject', () => {
    const collector = new CodexAppCotCollector();
    expect(collector.observe('item/started', {
      item: { id: 'p1', type: 'fileChange', changes: [{ path: 'src/main.ts', diff: 'large diff' }] },
    })).toEqual([{ kind: 'tool_call', id: 'p1', name: 'apply_patch', args: '{"path":"src/main.ts"}' }]);
    expect(collector.observe('item/completed', {
      item: { id: 'p1', type: 'fileChange', status: 'failed' },
    })).toEqual([{ kind: 'tool_result', id: 'p1', result: '✗' }]);
  });

  it('bounds the complete tool result after adding its status prefix', () => {
    const collector = new CodexAppCotCollector();
    const [entry] = collector.observe('item/completed', {
      item: {
        id: 'c1',
        type: 'commandExecution',
        status: 'completed',
        exitCode: 0,
        durationMs: 1_240,
        aggregatedOutput: 'x'.repeat(1_200),
      },
    });

    expect(entry).toMatchObject({ kind: 'tool_result', id: 'c1' });
    if (entry.kind !== 'tool_result') throw new Error('expected tool_result');
    expect(Buffer.byteLength(entry.result, 'utf8')).toBe(1_200);
    expect(entry.result).toMatch(/\u2026$/);
    expect(normalizeCodexAppCotMarker({ turnId: 'om_1', entries: [entry] })).toEqual({
      turnId: 'om_1',
      entries: [entry],
    });
  });

  it('keeps long CJK thinking inside the signed control-line byte limit', () => {
    const collector = new CodexAppCotCollector();
    const entries = collector.observe('item/completed', {
      item: { id: 'r1', type: 'reasoning', summary: ['思'.repeat(2_000)] },
    });
    const payload = { turnId: 'om_1', entries };
    expect(normalizeCodexAppCotMarker(payload)).toEqual(payload);

    const { privateKey } = generateKeyPairSync('ed25519');
    const line = encodeCodexAppSignedControlMarker(
      privateKey,
      '00000000-0000-4000-8000-000000000000',
      'g'.repeat(43),
      'c'.repeat(43),
      1,
      'thinking',
      payload,
    );
    const decoded = new CodexAppControlLineDecoder().push(Buffer.from(`${line}\n`));
    expect(decoded).toEqual({ lines: [line], droppedMalformed: false });
  });

  it.each([
    ['quotes', '"'.repeat(2_000)],
    ['backslashes', '\\'.repeat(2_000)],
    ['mixed escaped text', `${'思"\\'.repeat(600)}${'x'.repeat(200)}`],
  ])('fits long %s using the serialized JSON payload budget', (_label, text) => {
    const collector = new CodexAppCotCollector();
    const entries = collector.observe('item/completed', {
      item: { id: 'r1', type: 'reasoning', summary: [text] },
    });
    const marker = prepareCodexAppCotMarker(`om_${'x'.repeat(32)}`, entries);
    expect(marker).toBeDefined();
    expect(Buffer.byteLength(JSON.stringify(marker), 'utf8'))
      .toBeLessThanOrEqual(CODEX_APP_CONTROL_COT_PAYLOAD_MAX_BYTES);
    expect(normalizeCodexAppCotMarker(marker)).toEqual(marker);

    const { privateKey } = generateKeyPairSync('ed25519');
    const line = encodeCodexAppSignedControlMarker(
      privateKey,
      '00000000-0000-4000-8000-000000000000',
      'g'.repeat(43),
      'c'.repeat(43),
      1,
      'thinking',
      marker!,
    );
    expect(new CodexAppControlLineDecoder().push(Buffer.from(`${line}\n`)))
      .toEqual({ lines: [line], droppedMalformed: false });
  });

  it('bounds UTF-8 MCP tool names and arguments before validation', () => {
    const collector = new CodexAppCotCollector();
    const entries = collector.observe('item/started', {
      item: {
        id: 'm1',
        type: 'mcpToolCall',
        server: '服'.repeat(100),
        tool: '工具'.repeat(100),
        arguments: { query: '查'.repeat(600) },
      },
    });
    expect(normalizeCodexAppCotMarker({ turnId: 'om_1', entries })).toEqual({ turnId: 'om_1', entries });
    expect(Buffer.byteLength(entries[0]?.kind === 'tool_call' ? entries[0].name : '', 'utf8')).toBeLessThanOrEqual(120);
  });

  it('does not turn the final answer into a thinking node', () => {
    const collector = new CodexAppCotCollector();
    expect(collector.observe('item/completed', {
      item: { id: 'm2', type: 'agentMessage', phase: 'final_answer', text: '最终回答' },
    })).toEqual([]);
  });

  it('keeps async questions out of the thinking timeline regardless of phase', () => {
    const collector = new CodexAppCotCollector();
    const question: Record<string, unknown> = {
      id: 'q1',
      type: 'agentMessage',
      delivery: 'async',
      phase: 'commentary',
      text: 'Which environment?\nPPE (Recommended) / Production',
      questions: [{ title: 'Which environment?', options: ['PPE (Recommended)', 'Production'] }],
    };
    expect(collector.observe('item/started', { item: question })).toEqual([]);
    expect(collector.observe('item/agentMessage/delta', { itemId: 'q1', delta: 'Which environment?\n' })).toEqual([]);
    expect(collector.observe('item/agentMessage/delta', { itemId: 'q1', delta: 'PPE (Recommended) / Production' })).toEqual([]);
    expect(collector.observe('item/completed', { item: question })).toEqual([]);
  });

  it.each([
    ['missing questions', 'absent'],
    ['null questions', 'null'],
  ] as const)('publishes a plain async notice as text when questions is %s', (_label, shape) => {
    const collector = new CodexAppCotCollector();
    const notice: Record<string, unknown> = {
      id: 'n1',
      type: 'agentMessage',
      delivery: 'async',
      phase: 'final_answer',
      text: 'Complete sign-in in your private terminal.',
    };
    if (shape === 'null') notice.questions = null;
    expect(collector.observe('item/started', { item: notice })).toEqual([]);
    expect(collector.observe('item/agentMessage/delta', { itemId: 'n1', delta: notice.text })).toEqual([]);
    expect(collector.observe('item/completed', { item: notice })).toEqual([
      { kind: 'text', text: notice.text },
    ]);
  });

  it('does not append a duplicate synthetic ellipsis when a real ellipsis lands on the UTF-8 byte cap boundary (#5912)', () => {
    const collector = new CodexAppCotCollector();
    // 7 ASCII bytes + 729 full-width spaces (2187 bytes) + real "…" (3 bytes) = 2197 bytes,
    // leaving exactly 3 bytes reserved for a synthetic ellipsis before the trailing overflow.
    const text = `AAAAAA.${'　'.repeat(729)}…MKTAIL.`;
    const out: string[] = [];
    for (const ch of text) {
      out.push(
        ...collector
          .observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta: ch })
          .map((e) => e.text),
      );
    }
    out.push(
      ...collector
        .observe('item/completed', { item: { id: 'r', type: 'reasoning', summary: [text] } })
        .map((e) => e.text),
    );
    expect(out).toEqual(['AAAAAA.', '…']);
    expect(out.join('')).not.toContain('……');
  });

  it('preserves real ellipsis provenance at the byte cap boundary during normalized tail recovery (#5912)', () => {
    const collector = new CodexAppCotCollector();
    // 7 ASCII bytes + 729 full-width spaces (2187 bytes) + real "…" (3 bytes) = 2197 bytes.
    // The real "…" is followed by trailing overflow that triggers byte capping,
    // while authoritative summary trims the internal separator block so real tail recovers.
    const streamed = `AAAAAA.${'　'.repeat(729)}…MKTAIL.`;
    const out: string[] = [];
    for (const ch of streamed) {
      out.push(
        ...collector
          .observe('item/reasoning/summaryTextDelta', { itemId: 'r-prov', delta: ch })
          .map((e) => e.text),
      );
    }
    out.push(
      ...collector
        .observe('item/completed', {
          item: {
            id: 'r-prov',
            type: 'reasoning',
            summary: ['AAAAAA.', '…MKTAIL.'],
          },
        })
        .map((e) => e.text),
    );
    expect(out).toEqual(['AAAAAA.', '…MKTAIL.']);
    expect(out.join('')).not.toContain('……');
  });

  it('keeps both real ellipses of a Chinese "……" run at the byte boundary (#5912)', () => {
    // 7 ASCII bytes + 728 full-width spaces (2184 bytes) + two real "…" (6 bytes)
    // = 2197 bytes, exactly 3 bytes under THINKING_MAX_BYTES (the synthetic marker
    // reservation). The trailing overflow triggers byte capping. The two "…" are a
    // genuine Chinese ellipsis run, so provenance must stay "real": labeling the
    // boundary as synthetic makes completion alignment drop one real "…".
    const prefix = `AAAAAAA${'　'.repeat(728)}`;
    const ellipsisRun = '……';
    const streamed = `${prefix}${ellipsisRun}MKTAIL.`;
    const collector = new CodexAppCotCollector();
    const out: string[] = [];
    for (const ch of streamed) {
      out.push(
        ...collector
          .observe('item/reasoning/summaryTextDelta', { itemId: 'r-run', delta: ch })
          .map((e) => e.text),
      );
    }
    out.push(
      ...collector
        .observe('item/completed', {
          item: {
            id: 'r-run',
            type: 'reasoning',
            summary: [prefix, `${ellipsisRun}MKTAIL.`],
          },
        })
        .map((e) => e.text),
    );
    expect(out).toEqual(['AAAAAAA', '……']);
    expect(out.join('').split('…').length - 1).toBe(2);
  });

  it('does not duplicate a real ellipsis at the authoritative char-cap boundary (#5912)', () => {
    // maxChars (2000) is below maxBytes (2200), so the char-cap helper's dedup is
    // observable after the byte cap: 1998 ASCII + a real "…" lands exactly on the
    // slice(0, 1999) prefix. A second synthetic "…" must not be appended.
    const text = `${'A'.repeat(1998)}…${'B'.repeat(10)}`;
    const collector = new CodexAppCotCollector();
    const out = collector.observe('item/completed', {
      item: { id: 'r-char', type: 'reasoning', summary: [text] },
    });
    const joined = out.map((entry) => entry.text).join('');
    expect(joined.endsWith('…')).toBe(true);
    expect(joined.split('…').length - 1).toBe(1);
    expect(joined).not.toContain('……');
  });
});

describe('normalizeCodexAppCotMarker', () => {
  it('accepts bounded thinking and text markers and rejects extra fields', () => {
    expect(normalizeCodexAppCotMarker({
      turnId: 'om_1',
      entries: [
        { kind: 'thinking', text: '正在检查' },
        { kind: 'text', text: '我先读取配置文件。' },
      ],
    })).toEqual({
      turnId: 'om_1',
      entries: [
        { kind: 'thinking', text: '正在检查' },
        { kind: 'text', text: '我先读取配置文件。' },
      ],
    });
    expect(normalizeCodexAppCotMarker({
      turnId: 'om_1',
      entries: [{ kind: 'thinking', text: '正在检查', injected: true }],
    })).toBeUndefined();
    expect(normalizeCodexAppCotMarker({
      turnId: 'om_1',
      entries: [{ kind: 'text', text: '旁白', injected: true }],
    })).toBeUndefined();
  });

  it('fits oversized commentary text entries into the signed control-line byte limit', () => {
    const collector = new CodexAppCotCollector();
    const entries = collector.observe('item/completed', {
      item: { id: 'm1', type: 'agentMessage', phase: 'commentary', text: '旁白"\\'.repeat(800) },
    });
    const marker = prepareCodexAppCotMarker(`om_${'x'.repeat(32)}`, entries);
    expect(marker).toBeDefined();
    expect(marker!.entries[0].kind).toBe('text');
    expect(Buffer.byteLength(JSON.stringify(marker), 'utf8'))
      .toBeLessThanOrEqual(CODEX_APP_CONTROL_COT_PAYLOAD_MAX_BYTES);
    expect(normalizeCodexAppCotMarker(marker)).toEqual(marker);
  });
});

it('promotes only complete public commentary, independent of streamed fragments', () => {
  const item = { type: 'agentMessage', phase: 'commentary', text: 'one. two.\nBOTMUX_NOTHING_TO_SEND' };
  const marker = (patch = {}) => prepareCodexCommentaryMarker('om_turn', 'item/completed', { ...item, ...patch });
  expect(normalizeCodexAppCotMarker(marker())).toEqual({ turnId: 'om_turn', entries: [{ kind: 'text', text: 'one. two.' }] });
  expect(prepareCodexCommentaryMarker('om_turn', 'item/started', item)).toBeUndefined();
  for (const patch of [{ type: 'reasoning' }, { type: 'commandExecution' }, { phase: 'final_answer' },
    { phase: undefined }, { delivery: 'async' }, { questions: [] }, { text: '  ' }, { text: 'BOTMUX_NO_REPLY' }]) {
    expect(marker(patch)).toBeUndefined();
  }
  const long = marker({ text: '进展'.repeat(2000) });
  expect(long).toBeDefined();
  expect(Buffer.byteLength(JSON.stringify(long))).toBeLessThanOrEqual(CODEX_APP_CONTROL_COT_PAYLOAD_MAX_BYTES);
});

describe('boundedPublicCommentary memory-citation filtering', () => {
  const oaiCitation = [
    '<oai-mem-citation>',
    '<citation_entries>MEMORY.md:10</citation_entries>',
    '<rollout_ids>019c1234</rollout_ids>',
    '</oai-mem-citation>',
  ].join('\n');
  const traeCitation = [
    '<trae-mem-citation>',
    '<citation_entries>MEMORY.md:10</citation_entries>',
    '<rollout_ids>019c1234</rollout_ids>',
    '</trae-mem-citation>',
  ].join('\n');

  it('strips a complete trailing citation of either family and keeps the prose', () => {
    expect(boundedPublicCommentary(`进展如下。\n\n${oaiCitation}`)).toBe('进展如下。');
    expect(boundedPublicCommentary(`进展如下。\n\n${traeCitation}`)).toBe('进展如下。');
  });

  it('omits commentary when a residual citation tag survives stripping', () => {
    // Inline / malformed envelopes are preserved by the conservative suffix
    // stripper and must still fail closed out of the public CoT card.
    expect(boundedPublicCommentary(`见记忆引用 ${oaiCitation} 末尾`)).toBeUndefined();
    expect(boundedPublicCommentary(`见记忆引用 ${traeCitation} 末尾`)).toBeUndefined();
    expect(boundedPublicCommentary('<trae-mem-citation><citation_entries>x</citation_entries>'))
      .toBeUndefined();
    expect(boundedPublicCommentary('<oai-mem-citation>'))
      .toBeUndefined();
  });

  it('keeps ordinary commentary without citation tags', () => {
    expect(boundedPublicCommentary('正在核对配置差异。')).toBe('正在核对配置差异。');
    expect(boundedPublicCommentary('正在核对 trae-mem-citation 与 oai-mem-citation 兼容逻辑。'))
      .toBe('正在核对 trae-mem-citation 与 oai-mem-citation 兼容逻辑。');
  });

  it('fails closed on orphan closing citation tags in any position or casing (#5562)', () => {
    expect(boundedPublicCommentary('Visible answer.\n\n</trae-mem-citation>')).toBeUndefined();
    expect(boundedPublicCommentary('Visible answer.\n\n</oai-mem-citation>')).toBeUndefined();
    expect(boundedPublicCommentary('</trae-mem-citation>')).toBeUndefined();
    expect(boundedPublicCommentary('</oai-mem-citation>')).toBeUndefined();
    expect(boundedPublicCommentary('进展 </trae-mem-citation> 继续核对')).toBeUndefined();
    expect(boundedPublicCommentary('进展 </oai-mem-citation > 继续核对')).toBeUndefined();
    expect(boundedPublicCommentary('Visible answer.\n\n</TRAE-MEM-CITATION>')).toBeUndefined();
    expect(boundedPublicCommentary('进展如下。\n\n</trae-mem-citation>\n\nBOTMUX_NOTHING_TO_SEND')).toBeUndefined();
  });

  it('strips stacked trailing complete envelopes and citation-before-sentinel while keeping mid-body fail-closed (#5562)', () => {
    expect(boundedPublicCommentary(`进展如下。\n\n${traeCitation}\n${traeCitation}`)).toBe('进展如下。');
    expect(boundedPublicCommentary(`进展如下。\n\n${oaiCitation}\n\n${traeCitation}`)).toBe('进展如下。');
    expect(boundedPublicCommentary(`进展如下。\n\n${oaiCitation}${traeCitation}`)).toBe('进展如下。');
    expect(boundedPublicCommentary(`进展如下。\n\n${traeCitation}\n\nBOTMUX_NOTHING_TO_SEND`)).toBe('进展如下。');
    expect(prepareCodexCommentaryMarker('om_turn', 'item/completed', {
      type: 'agentMessage',
      phase: 'commentary',
      text: `${traeCitation}\n\nBOTMUX_NOTHING_TO_SEND`,
    })).toBeUndefined();

    // Mid-body envelope before visible prose is preserved by the conservative
    // stripper and must still fail closed out of the public CoT card.
    expect(boundedPublicCommentary(`${traeCitation}\n\n后续核对进展。`)).toBeUndefined();
    expect(boundedPublicCommentary(`进展。\n\n<oai-mem-citation>\n<citation_entries>x</citation_entries>\n<rollout_ids>1</rollout_ids>\n</trae-mem-citation>`))
      .toBeUndefined();
  });
});

describe('字符 cap 边界', () => {
  it('commentary 第 399 个码点已是 … 时不叠加合成省略号', () => {
    const out = boundedPublicCommentary('A'.repeat(398) + '…' + 'B'.repeat(10));
    expect(out?.endsWith('A…')).toBe(true);
    expect(out?.endsWith('……')).toBe(false);
  });

  it('完成态思考文本的字符 cap 不切开代理对', () => {
    const text = 'A'.repeat(1998) + '😀' + '…' + 'Z'.repeat(5);
    const collector = new CodexAppCotCollector();
    const out = collector.observe('item/completed', {
      item: { id: 'r', type: 'reasoning', summary: [text] },
    });
    const joined = out.map(e => e.text).join('');
    expect(joined).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });

  it('流式 delta 的字符 cap 落在代理对中间时不发出孤立高代理项', () => {
    // 1998 个 A 后接 😀（占两个 UTF-16 码元），切点 1999 恰好落在高代理项上；
    // 把 emoji 所在的第二个 delta 单独送入，截断发生在流式累积路径。
    const text = 'A'.repeat(1998) + '😀' + 'Z'.repeat(40);
    const collector = new CodexAppCotCollector();
    const streamEntries = [
      ...collector.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta: text.slice(0, 1998) }),
      ...collector.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta: text.slice(1998) }),
    ];
    const completed = collector.observe('item/completed', {
      item: { id: 'r', type: 'reasoning', summary: [text] },
    });
    const loneHigh = /[\ud800-\udbff](?![\udc00-\udfff])/;
    // 正对照：正则确实能识别孤立高代理项，避免负断言空转。
    expect('A\ud83d').toMatch(loneHigh);
    for (const entry of streamEntries) {
      expect(entry.text).not.toMatch(loneHigh);
    }
    const joined = [...streamEntries, ...completed].map(entry => entry.text).join('');
    expect(joined).not.toMatch(loneHigh);
  });
});

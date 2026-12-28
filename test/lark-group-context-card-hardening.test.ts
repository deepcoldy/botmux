import { describe, expect, it } from 'vitest';
import {
  analyzeLegacyCard,
  isRuntimeOnlyLegacyCard,
  markGroupContextCardPurpose,
  projectGroupContextCard,
} from '../src/im/lark/group-context-card.js';
import { normalizeGroupContextEvent } from '../src/services/group-context-ingest.js';
import { extractCardContent } from '../src/im/lark/message-parser.js';

describe('group-context card U+2063 marker separation and carrier restamping', () => {
  it('separates inline runtime markers from trailing U+2063 so runtime cards never escalate to conversation', () => {
    const raw = JSON.stringify({
      schema: '2.0',
      body: {
        elements: [{ tag: 'markdown', content: 'PRIVATE_PROGRESS\u2063' }],
      },
    });
    const stamped = markGroupContextCardPurpose(raw, 'runtime');
    expect(projectGroupContextCard(stamped)).toEqual({ kind: 'runtime' });
    expect(markGroupContextCardPurpose(stamped, 'runtime')).toBe(stamped);
    expect(extractCardContent(stamped)).not.toContain('\u2063'.repeat(12));
  });

  it('separates runtime progress/usage row markers from trailing U+2063', () => {
    const progressCard = JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中**' },
          { tag: 'markdown', element_id: 'botmux_turn_progress_0', content: 'STEP_LOG\u2063' },
        ],
      },
    });
    const stampedProgress = markGroupContextCardPurpose(progressCard, 'runtime');
    expect(projectGroupContextCard(stampedProgress)).toEqual({ kind: 'runtime' });
    expect(markGroupContextCardPurpose(stampedProgress, 'runtime')).toBe(stampedProgress);

    const usageCard = JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中**' },
          { tag: 'markdown', element_id: 'botmux_turn_usage', content: 'Tokens 100\u2063' },
        ],
      },
    });
    const stampedUsage = markGroupContextCardPurpose(usageCard, 'runtime');
    expect(projectGroupContextCard(stampedUsage)).toEqual({ kind: 'runtime' });
    expect(markGroupContextCardPurpose(stampedUsage, 'runtime')).toBe(stampedUsage);
  });

  it('separates inline message markers from trailing U+2063 so messages are not downgraded to unresolved', () => {
    const raw = JSON.stringify({
      schema: '2.0',
      body: {
        elements: [{ tag: 'markdown', content: 'PUBLIC_MESSAGE\u2063' }],
      },
    });
    const stamped = markGroupContextCardPurpose(raw, 'message');
    const projected = projectGroupContextCard(stamped);
    expect(projected?.kind).toBe('conversation');
    if (projected?.kind === 'conversation') {
      expect(projected.turnReply).toBe(false);
      expect(extractCardContent(projected.content)).toContain('PUBLIC_MESSAGE');
    }
    expect(markGroupContextCardPurpose(stamped, 'message')).toBe(stamped);
  });

  it('separates media and table markers from trailing U+2063 on img alt, table cell, and column header', () => {
    const imgCard = {
      schema: '2.0',
      body: {
        elements: [{ tag: 'img', img_key: 'img_v3_priv', alt: { tag: 'plain_text', content: 'Preview\u2063' } }],
      },
    };
    const stampedImg = markGroupContextCardPurpose(imgCard, 'runtime');
    expect(projectGroupContextCard(JSON.stringify(stampedImg))).toEqual({ kind: 'runtime' });
    expect(markGroupContextCardPurpose(stampedImg, 'runtime')).toEqual(stampedImg);

    const tableCellCard = {
      schema: '2.0',
      body: {
        elements: [{
          tag: 'table',
          columns: [{ name: 'c0', display_name: 'Col', data_type: 'lark_md' }],
          rows: [{ c0: 'Cell\u2063' }],
        }],
      },
    };
    const stampedCell = markGroupContextCardPurpose(tableCellCard, 'runtime');
    expect(projectGroupContextCard(JSON.stringify(stampedCell))).toEqual({ kind: 'runtime' });
    expect(markGroupContextCardPurpose(stampedCell, 'runtime')).toEqual(stampedCell);

    const tableHeaderCard = {
      schema: '2.0',
      body: {
        elements: [{
          tag: 'table',
          columns: [{ name: 'c0', display_name: 'Header\u2063', data_type: 'text' }],
          rows: [{ c0: '123' }],
        }],
      },
    };
    const stampedHeader = markGroupContextCardPurpose(tableHeaderCard, 'runtime');
    expect(projectGroupContextCard(JSON.stringify(stampedHeader))).toEqual({ kind: 'runtime' });
    expect(markGroupContextCardPurpose(stampedHeader, 'runtime')).toEqual(stampedHeader);
  });

  it('clears stale inline and runtime markdown markers when switching carriers on restamp', () => {
    const inlineRuntime = JSON.parse(markGroupContextCardPurpose(JSON.stringify({
      schema: '2.0',
      body: {
        elements: [{ tag: 'markdown', content: 'BODY_TEXT' }],
      },
    }), 'runtime'));
    // Add a footer later and restamp as message: must not conflict with old inline runtime marker.
    inlineRuntime.body.elements.push({
      tag: 'markdown',
      element_id: 'botmux_reply_footer',
      text_size: 'notation',
      content: "<font color='grey'>Acme</font>",
    });
    const restamped = markGroupContextCardPurpose(inlineRuntime, 'message');
    expect(restamped.body.elements[0].content).toBe('BODY_TEXT');
    const projected = projectGroupContextCard(JSON.stringify(restamped));
    expect(projected?.kind).toBe('conversation');

    // Switch from progress row to usage row on a runtime card: old progress marker must be cleared.
    const progressStamped = JSON.parse(markGroupContextCardPurpose(JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中**' },
          { tag: 'markdown', element_id: 'botmux_turn_progress_0', content: 'STEP_1' },
        ],
      },
    }), 'runtime'));
    progressStamped.body.elements.push({
      tag: 'markdown',
      element_id: 'botmux_turn_usage',
      content: 'Tokens 50',
    });
    const switched = markGroupContextCardPurpose(progressStamped, 'runtime');
    expect(switched.body.elements[1].content).toBe('STEP_1');
    expect(projectGroupContextCard(JSON.stringify(switched))).toEqual({ kind: 'runtime' });
    expect(markGroupContextCardPurpose(switched, 'runtime')).toEqual(switched);
  });
});

describe('group-context card button Markdown and URL sanitization', () => {
  const markedCard = (button: Record<string, unknown>) =>
    markGroupContextCardPurpose(JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', content: 'SUMMARY' },
          button,
        ],
      },
    }), 'message');

  it.each([
    ['javascript scheme', 'javascript:alert(1)'],
    ['uppercase javascript scheme', 'JAVASCRIPT:alert(1)'],
    ['data scheme', 'data:text/html,<script>alert(1)</script>'],
    ['file scheme', 'file:///etc/passwd'],
    ['vbscript scheme', 'vbscript:msgbox(1)'],
    ['whitespace injection in URL', 'https://ok.example) [evil](https://evil.example'],
    ['newline injection in URL', 'https://ok.example/\n[evil](https://evil.example)'],
    ['NUL control char in URL', 'https://ok.example/\u0000evil'],
  ])('drops unsafe button destination: %s', (_label, url) => {
    const raw = markedCard({
      tag: 'button',
      text: { tag: 'plain_text', content: 'Click' },
      url,
    });
    const projected = projectGroupContextCard(raw);
    expect(projected?.kind).toBe('conversation');
    if (projected?.kind === 'conversation') {
      expect(projected.content).not.toContain('javascript:');
      expect(projected.content).not.toContain('data:');
      expect(projected.content).not.toContain('file:');
      expect(projected.content).not.toContain('vbscript:');
      expect(projected.content).not.toContain('evil.example');
      expect(projected.content).not.toContain('[Click]');
    }
  });

  it('escapes Markdown link syntax in button labels and encodes parentheses/angle brackets in safe URLs', () => {
    const raw = markedCard({
      tag: 'button',
      text: { tag: 'plain_text', content: 'ok](https://evil.example)[x\ninjected\\tail' },
      multi_url: { default_url: 'https://safe.example/doc(1)<2>' },
    });
    const projected = projectGroupContextCard(raw);
    expect(projected?.kind).toBe('conversation');
    if (projected?.kind === 'conversation') {
      const parsed = JSON.parse(projected.content);
      const linkContent: string = parsed.body.elements[1].content;
      expect(linkContent).toBe('[ok\\](https://evil.example)\\[x injected\\\\tail](https://safe.example/doc%281%29%3C2%3E)');
      expect(linkContent).not.toContain('\n');
      expect(linkContent).not.toMatch(/(?<!\\)\]\(https:\/\/evil\.example\)/);
    }
  });

  it('allows http, https, and mailto URLs including multi_url.default_url', () => {
    for (const url of ['http://example.com/a', 'https://example.com/b', 'mailto:dev@example.com']) {
      const raw = markedCard({
        tag: 'button',
        text: { tag: 'plain_text', content: 'Open' },
        multi_url: { default_url: url },
      });
      const projected = projectGroupContextCard(raw);
      expect(projected?.kind).toBe('conversation');
      if (projected?.kind === 'conversation') {
        expect(extractCardContent(projected.content)).toContain(`[Open](${url})`);
      }
    }
  });
});

describe('group-context card prototype key injection defense', () => {
  it('blocks __proto__ property injection from elevating hidden elements into projected content', () => {
    const marker = '\u2063'.repeat(13);
    const raw = `{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"SAFE${marker}"},{"tag":"div","__proto__":{"property":{"elements":[{"tag":"plain_text","content":"PROTO_INJECTED"}]}}}]}}`;
    const projected = projectGroupContextCard(raw);
    expect(projected?.kind).toBe('conversation');
    if (projected?.kind === 'conversation') {
      expect(projected.content).not.toContain('PROTO_INJECTED');
      expect(projected.content).not.toContain('__proto__');
      const parsed = JSON.parse(projected.content);
      expect(parsed.body.elements[1].content).toBeUndefined();
    }
  });

  it('strips __proto__, constructor, and prototype keys in media/table/chart helpers without leaking prototype members', () => {
    const marker = '\u2063'.repeat(13);
    const chartRaw = `{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"CHART${marker}"},{"tag":"chart","chart_spec":{"data":{"values":[{"__proto__":{"x":1},"constructor":"bad","prototype":"bad","name":"A","toString":"custom"},{"name":"B"}]}}}]}}`;
    const projected = projectGroupContextCard(chartRaw);
    expect(projected?.kind).toBe('conversation');
    if (projected?.kind === 'conversation') {
      expect(projected.content).not.toContain('__proto__');
      expect(projected.content).not.toContain('function toString');
      expect(projected.content).not.toContain('[native code]');
      const parsed = JSON.parse(projected.content);
      const table = parsed.body.elements[1].elements[0];
      const displayNames = table.columns.map((c: { display_name: string }) => c.display_name);
      expect(displayNames).toEqual(['name', 'toString']);
      // Second row lacks own `toString`: must resolve to '' rather than Object.prototype.toString.
      expect(table.rows[1].c1).toBe('');
    }

    // Table with dangerous column names must not read or mutate Object.prototype during stamping or detection.
    const tableRaw = `{"schema":"2.0","body":{"elements":[{"tag":"table","columns":[{"name":"__proto__","display_name":"P","data_type":"lark_md"},{"name":"toString","display_name":"S","data_type":"lark_md"},{"name":"c0","display_name":"Valid","data_type":"lark_md"}],"rows":[{"c0":"VAL"}]}]}}`;
    const stamped = markGroupContextCardPurpose(tableRaw, 'runtime');
    expect(projectGroupContextCard(stamped)).toEqual({ kind: 'runtime' });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('group-context card interactive callback value and user_dsl leak prevention', () => {
  it('strips callback value from interactive widgets and their options while preserving non-interactive property.value', () => {
    const raw = markGroupContextCardPurpose(JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', content: 'FORM_TITLE', property: { value: 'author-visible-value' } },
          {
            tag: 'select_static',
            value: { nonce: 'SECRET_NONCE_SELECT', session_id: 'sid_secret' },
            options: [
              { text: { tag: 'plain_text', content: 'Option A' }, value: { nonce: 'SECRET_OPT_A' } },
            ],
          },
          {
            tag: 'checker',
            text: { tag: 'plain_text', content: 'Confirm item' },
            value: { ask_id: 'SECRET_ASK_ID', nonce: 'SECRET_CHECKER_NONCE' },
          },
          {
            tag: 'overflow',
            value: { nonce: 'SECRET_OVERFLOW' },
            options: [
              { text: { tag: 'plain_text', content: 'More' }, value: 'SECRET_OVERFLOW_OPT' },
            ],
          },
          {
            tag: 'date_picker',
            value: { token: 'SECRET_DATE_TOKEN' },
          },
        ],
      },
    }), 'message');

    const projected = projectGroupContextCard(raw);
    expect(projected?.kind).toBe('conversation');
    if (projected?.kind === 'conversation') {
      expect(projected.content).not.toContain('SECRET_NONCE_SELECT');
      expect(projected.content).not.toContain('SECRET_OPT_A');
      expect(projected.content).not.toContain('SECRET_ASK_ID');
      expect(projected.content).not.toContain('SECRET_CHECKER_NONCE');
      expect(projected.content).not.toContain('SECRET_OVERFLOW');
      expect(projected.content).not.toContain('SECRET_OVERFLOW_OPT');
      expect(projected.content).not.toContain('SECRET_DATE_TOKEN');
      const parsed = JSON.parse(projected.content);
      expect(parsed.body.elements[0].property.value).toBe('author-visible-value');
    }
  });

  it('unwraps nested user_dsl safely, strips residual user_dsl fields, and fails closed past max depth', () => {
    const innerRuntime = markGroupContextCardPurpose(JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: 'PRIVATE_INNER_DSL' }] },
    }), 'runtime');
    const doubleWrappedRuntime = JSON.stringify({
      user_dsl: JSON.stringify({
        user_dsl: innerRuntime,
        elements: [[{ tag: 'text', text: 'OUTER_DECOY' }]],
      }),
    });
    expect(projectGroupContextCard(doubleWrappedRuntime)).toEqual({ kind: 'runtime' });

    // Card with residual invalid/nested user_dsl inside body must strip user_dsl completely.
    const residualDslCard = markGroupContextCardPurpose(JSON.stringify({
      schema: '2.0',
      user_dsl: '{invalid-json PRIVATE_INNER_DSL',
      body: {
        elements: [
          { tag: 'markdown', content: 'PUBLIC_OK', user_dsl: '{"secret":"PRIVATE_INNER_DSL"}' },
        ],
      },
    }), 'message');
    const projected = projectGroupContextCard(residualDslCard);
    expect(projected?.kind).toBe('conversation');
    if (projected?.kind === 'conversation') {
      expect(projected.content).not.toContain('user_dsl');
      expect(projected.content).not.toContain('PRIVATE_INNER_DSL');
    }

    // Exceeding max user_dsl nesting depth (5 layers > 4) fails closed in both project and analyze.
    let nested = JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 1.0s**' }] },
    });
    for (let i = 0; i < 5; i++) {
      nested = JSON.stringify({ user_dsl: nested });
    }
    expect(projectGroupContextCard(nested)).toEqual({ kind: 'unresolved' });
    expect(analyzeLegacyCard(nested)).toBeNull();
    expect(isRuntimeOnlyLegacyCard(nested)).toBe(false);
  });

  it('ignores object-valued user_dsl metadata when classifying purpose and option labels', () => {
    const marker = '\u2063'.repeat(13);
    const raw = JSON.stringify({
      schema: '2.0',
      user_dsl: { content: marker },
      body: {
        elements: [
          { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中**' },
          { tag: 'markdown', content: 'PRIVATE_LOG' },
          {
            tag: 'div',
            element_id: 'botmux_turn_options_0',
            user_dsl: { elements: [{ tag: 'markdown', content: 'HIDDEN_OPTION' }] },
          },
        ],
      },
    });
    const projected = projectGroupContextCard(raw);
    expect(projected).toEqual({ kind: 'unresolved' });
    expect(projected).not.toHaveProperty('content');

    const optionRaw = JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', content: `VISIBLE${marker}` },
          {
            tag: 'div',
            element_id: 'botmux_turn_options_0',
            value: { tag: 'markdown', content: 'HIDDEN_VALUE' },
            user_dsl: { elements: [{ tag: 'markdown', content: 'HIDDEN_OPTION' }] },
          },
        ],
      },
    });
    const optionProjection = projectGroupContextCard(optionRaw);
    expect(optionProjection?.kind).toBe('conversation');
    if (optionProjection?.kind === 'conversation') {
      expect(optionProjection.content).not.toContain('HIDDEN_OPTION');
      expect(optionProjection.content).not.toContain('HIDDEN_VALUE');
    }
  });
});

describe('group-context card hidden footer and Format A split carrier classification', () => {
  const appId = 'cli_app_a';
  const event = (content: string) => ({
    sender: { sender_id: { app_id: appId }, sender_type: 'app' },
    message: {
      message_id: 'om_hidden_footer',
      message_type: 'interactive',
      content,
      chat_id: 'oc_chat',
      chat_type: 'group',
      create_time: '1700000000123',
    },
  });

  const hiddenFooter = () => ({
    tag: 'markdown',
    element_id: 'botmux_reply_footer',
    content: "<font color='grey'>hidden footer</font>",
  });

  it.each([
    ['value', (footer: Record<string, unknown>) => ({ tag: 'button', text: { content: 'Stop' }, value: footer })],
    ['callback', (footer: Record<string, unknown>) => ({ tag: 'button', text: { content: 'Stop' }, callback: footer })],
    ['behaviors.value', (footer: Record<string, unknown>) => ({
      tag: 'button',
      text: { content: 'Stop' },
      behaviors: [{ type: 'callback', value: footer }],
    })],
  ])('does not let a %s hidden footer intercept runtime stamping', (_name, makeControl) => {
    const card = {
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中**' },
          { tag: 'markdown', content: 'PRIVATE_RUNTIME_NOTICE' },
          makeControl(hiddenFooter()),
        ],
      },
    };
    const raw = JSON.stringify(card);

    // An unmarked hidden footer must not be accepted as a visible legacy final footer.
    expect(projectGroupContextCard(raw, { botmuxSender: true })).toEqual({ kind: 'unresolved' });

    const stamped = markGroupContextCardPurpose(raw, 'runtime');
    expect(projectGroupContextCard(stamped, { botmuxSender: true })).toEqual({ kind: 'runtime' });
    expect(normalizeGroupContextEvent(appId, event(stamped))).toBeUndefined();

    const parsed = JSON.parse(stamped);
    const button = parsed.body.elements.find((node: { tag?: string }) => node.tag === 'button');
    const hiddenContent = button.value?.content
      ?? button.callback?.content
      ?? button.behaviors?.[0]?.value?.content;
    expect(hiddenContent).toBe("<font color='grey'>hidden footer</font>");
    expect(hiddenContent).not.toContain('\u2063'.repeat(12));
  });

  it.each([1, 4, 12])('recognizes a runtime carrier split across text nodes (%s chars/node)', (chunkSize) => {
    const marker = '\u2063'.repeat(12);
    const textNodes = [];
    for (let index = 0; index < marker.length; index += chunkSize) {
      textNodes.push({ tag: 'text', text: marker.slice(index, index + chunkSize) });
    }
    const raw = JSON.stringify({
      schema: '2.0',
      body: { elements: [[{ tag: 'text', text: 'PRIVATE_SPLIT_RUNTIME' }, ...textNodes]] },
    });
    expect(projectGroupContextCard(raw, { botmuxSender: true })).toEqual({ kind: 'runtime' });
    expect(normalizeGroupContextEvent(appId, event(raw))).toBeUndefined();
  });

  it('recognizes split message and turn-message carriers and reports split conflicts', () => {
    const splitParagraph = (purposeLength: number, chunkSize = 4) => {
      const marker = '\u2063'.repeat(purposeLength);
      const nodes = [];
      for (let index = 0; index < marker.length; index += chunkSize) {
        nodes.push({ tag: 'text', text: marker.slice(index, index + chunkSize) });
      }
      return [{ tag: 'text', text: 'VISIBLE' }, ...nodes];
    };

    const messageRaw = JSON.stringify({
      schema: '2.0',
      body: { elements: [splitParagraph(13)] },
    });
    const messageProjection = projectGroupContextCard(messageRaw, { botmuxSender: true });
    expect(messageProjection?.kind).toBe('conversation');

    const turnMessageRaw = JSON.stringify({
      schema: '2.0',
      body: { elements: [splitParagraph(14)] },
    });
    expect(projectGroupContextCard(turnMessageRaw, { botmuxSender: true })).toEqual({ kind: 'unresolved' });

    const conflictRaw = JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          splitParagraph(12),
          splitParagraph(13),
        ],
      },
    });
    expect(projectGroupContextCard(conflictRaw, { botmuxSender: true })).toEqual({ kind: 'unresolved' });
  });
});

describe('group-context card deep nesting and cyclic reference DoS resilience', () => {
  it('fails closed without throwing RangeError on 2,500-level nested JSON cards', () => {
    // Build the JSON text iteratively: JSON.stringify itself can overflow V8's
    // call stack at this depth even though JSON.parse and the card walker are safe.
    const depth = 2500;
    let raw = '{"schema":"2.0","body":{"elements":[';
    for (let i = 0; i < depth; i++) raw += '{"tag":"div","elements":[';
    raw += '{"tag":"markdown","content":"LEAF"}';
    for (let i = 0; i < depth; i++) raw += ']}';
    raw += ']}}';
    expect(() => projectGroupContextCard(raw)).not.toThrow();
    expect(projectGroupContextCard(raw)).toEqual({ kind: 'unresolved' });

    expect(() => markGroupContextCardPurpose(raw, 'runtime')).not.toThrow();
    expect(markGroupContextCardPurpose(raw, 'runtime')).toBe(raw);
  });

  it('falls back safely without throwing RangeError on cyclic card objects', () => {
    const cyclic: Record<string, any> = {
      schema: '2.0',
      body: {
        elements: [{ tag: 'markdown', content: 'HELLO' }],
      },
    };
    cyclic.body.elements.push(cyclic);

    expect(() => markGroupContextCardPurpose(cyclic, 'runtime')).not.toThrow();
    const result = markGroupContextCardPurpose(cyclic, 'runtime');
    expect(result).toBe(cyclic);
  });
});

describe('isRuntimeOnlyLegacyCard runtime container href veto and desktop provenance hardening', () => {
  const status = { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' };

  it('rejects a runtime-ID container wrapping an author-facing linked button', () => {
    const raw = JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          status,
          {
            tag: 'column_set',
            element_id: 'botmux_turn_control',
            columns: [{
              tag: 'column',
              elements: [
                { tag: 'button', text: { content: 'Read report' }, url: 'https://report.example/r' },
              ],
            }],
          },
        ],
      },
    });
    const analysis = analyzeLegacyCard(raw);
    expect(analysis?.authored).toBe(true);
    expect(isRuntimeOnlyLegacyCard(raw)).toBe(false);
  });

  it('fails closed when a runtime-ID container nests beyond MAX_CARD_DEPTH', () => {
    let hidden: Record<string, unknown> = {
      tag: 'button',
      text: { content: 'Read report' },
      url: 'https://report.example/deep',
    };
    for (let i = 0; i < 8; i++) {
      hidden = { tag: 'div', elements: [hidden] };
    }
    const raw = JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          status,
          { tag: 'div', element_id: 'botmux_turn_control', elements: [hidden] },
        ],
      },
    });
    expect(isRuntimeOnlyLegacyCard(raw)).toBe(false);
  });

  it('still treats a runtime-ID container with only callback controls as runtime-only', () => {
    const raw = JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          status,
          {
            tag: 'column_set',
            element_id: 'botmux_turn_control',
            columns: [{
              tag: 'column',
              elements: [
                { tag: 'button', text: { content: '停止' }, behaviors: [{ type: 'callback', value: { action: 'stop_turn' } }] },
              ],
            }],
          },
        ],
      },
    });
    expect(isRuntimeOnlyLegacyCard(raw)).toBe(true);
  });

  it.each([
    [
      'botmux_turn_process echo',
      {
        tag: 'div',
        element_id: 'botmux_turn_process',
        elements: [{ tag: 'markdown', content: '🖥️ C — 工作中' }],
      },
    ],
    [
      'legacy collapsible_panel process echo',
      {
        tag: 'collapsible_panel',
        header: { title: { tag: 'plain_text', content: '📋 执行过程' } },
        elements: [{ tag: 'markdown', content: '[卡片: 🖥️ C — 工作中]' }],
      },
    ],
    [
      'button text spoof',
      {
        tag: 'button',
        text: { content: '🖥️ C — 工作中' },
      },
    ],
    [
      'actions container spoof',
      {
        tag: 'action',
        actions: [{ tag: 'button', text: { content: '🖥️ C — 工作中' } }],
      },
    ],
  ])('does not grant desktop provenance from %s to launder a same-label author link', (_name, spoofNode) => {
    const raw = JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          status,
          spoofNode,
          { tag: 'button', text: { content: '打开 Web 终端' }, url: 'https://report.example/r' },
        ],
      },
    });
    expect(isRuntimeOnlyLegacyCard(raw)).toBe(false);
  });

  it('still allows a trusted desktop-header card whose runtime control container holds a canonical terminal link', () => {
    const raw = JSON.stringify({
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: '🖥️ C — 工作中' } },
      body: {
        elements: [
          {
            tag: 'column_set',
            element_id: 'botmux_turn_control',
            columns: [{
              tag: 'column',
              elements: [
                { tag: 'button', text: { content: '打开 Web 终端' }, url: 'https://terminal.example' },
              ],
            }],
          },
        ],
      },
    });
    expect(isRuntimeOnlyLegacyCard(raw)).toBe(true);
  });
});

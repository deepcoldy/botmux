import { createElement } from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clampPagination,
  formatSignalTime,
  MAX_TRACE_MARKDOWN_CHARS,
  mergePromptSaveResponse,
  normalizePageSize,
  normalizePromptSnapshot,
  normalizeTraceDetail,
  normalizeTraceList,
  normalizeTraceRow,
  renderSafeTraceHtml,
  resolveAdjacentTrace,
  sanitizeTraceHtml,
  selectKeyedReadState,
  splitPlainTextFences,
  TRACE_READ_TIMEOUT_MS,
  TraceSettings,
  TraceViewer,
  type PromptSnapshot,
} from '../src/dashboard/web/oncall-traces.js';
import { ConfirmModalRoot } from '../src/dashboard/web/confirm-modal.js';
import { DropdownField } from '../src/dashboard/web/field-controls.js';
import { __testOnly_resetGroupsSnapshotCache } from '../src/dashboard/web/groups-api.js';
import { ui, t } from '../src/dashboard/web/ui.js';
import { ensureDashboardLocale } from '../src/dashboard/web/i18n.js';
import type { BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';
import type { TraceRow } from '../src/services/oncall-trace-view.js';

function makeBot(larkAppId = 'cli_trace_a', overrides: Partial<NonNullable<BotDefaultsRow['defaultOncall']>> = {}): BotDefaultsRow {
  return {
    larkAppId,
    cliId: 'codex',
    botName: `Bot ${larkAppId}`,
    defaultOncall: {
      enabled: true,
      workingDir: '/work',
      traceDir: '/work/traces',
      ...overrides,
    },
  } as unknown as BotDefaultsRow;
}

function makeRow(index: number, overrides: Partial<TraceRow> = {}): TraceRow {
  return {
    sessionId: `sess-${index}`,
    chatId: `oc_group_${index}`,
    chatType: 'group',
    chatName: `Group ${index}`,
    traceMode: 'oncall',
    status: 'closed',
    topic: `Incident ${index}`,
    createdAt: '2025-05-01T12:00:00.000Z',
    restricted: false,
    turnCount: 2,
    bytes: 512,
    ...overrides,
  };
}

let mounted: ReactTestRenderer | undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

afterEach(async () => {
  if (mounted) {
    await act(async () => { mounted?.unmount(); });
    mounted = undefined;
  }
  __testOnly_resetGroupsSnapshotCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('formatSignalTime', () => {
  it('formats 10-digit seconds, 13-digit milliseconds, trimmed strings, and ISO timestamps safely', () => {
    const secFormatted = formatSignalTime('1700000000');
    const msFormatted = formatSignalTime('1700000000000');
    const paddedSecFormatted = formatSignalTime('  1700000000  ');
    const numericSecFormatted = formatSignalTime(1700000000);
    const isoFormatted = formatSignalTime('2023-11-14T22:13:20.000Z');

    expect(secFormatted).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(secFormatted.startsWith('1970')).toBe(false);
    expect(msFormatted).toBe(secFormatted);
    expect(paddedSecFormatted).toBe(secFormatted);
    expect(numericSecFormatted).toBe(secFormatted);
    expect(isoFormatted).toBe(secFormatted);
  });

  it('returns fallback dash without throwing for malformed, NaN, or out-of-range inputs', () => {
    for (const bad of [
      undefined,
      null,
      '',
      '   ',
      'not-a-timestamp',
      'NaN',
      'Infinity',
      '-Infinity',
      '99999999999999999999',
      '-99999999999999999999',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1e20,
      -1e20,
      {},
      [],
    ]) {
      expect(() => formatSignalTime(bad)).not.toThrow();
      expect(formatSignalTime(bad)).toBe('—');
    }
  });
});

describe('splitPlainTextFences', () => {
  it('extracts PLAIN_TEXT and text fenced blocks across LF and CRLF line endings', () => {
    const lf = splitPlainTextFences('before\n```text\nhello\nworld\n```\nafter');
    expect(lf).toEqual([
      { kind: 'text', text: 'before\n' },
      { kind: 'fence', text: 'hello\nworld' },
      { kind: 'text', text: '\nafter' },
    ]);

    const crlf = splitPlainTextFences('lead\r\n```PLAIN_TEXT\r\nbody\r\n```   \r\ntail');
    expect(crlf).toEqual([
      { kind: 'text', text: 'lead\r\n' },
      { kind: 'fence', text: 'body' },
      { kind: 'text', text: '\ntail' },
    ]);
  });

  it('runs in linear time on thousands of unclosed fences without catastrophic backtracking', () => {
    const hostile = '```text\n'.repeat(5_000) + 'trailing unclosed body';
    const start = performance.now();
    const segments = splitPlainTextFences(hostile);
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(200);
    expect(segments).toHaveLength(1);
    expect(segments[0]!.kind).toBe('text');
  });

  it('truncates oversized signal text to the configured maximum length', () => {
    const oversized = 'a'.repeat(500);
    const segments = splitPlainTextFences(oversized, 100);
    expect(segments).toHaveLength(1);
    expect(segments[0]!.text.length).toBe(101);
    expect(segments[0]!.text.endsWith('…')).toBe(true);
  });
});

describe('sanitizeTraceHtml and renderSafeTraceHtml', () => {
  it('strips dangerous tags, event handlers, and unsafe URL schemes at the HTML sink', () => {
    const raw = [
      '<p onclick="alert(1)" style="color:red">safe text</p>',
      '<script>alert("xss")</script>',
      '<iframe src="https://evil.example/frame">frame body</iframe>',
      '<img src="https://evil.example/pixel.png" onerror="alert(2)">',
      '<svg onload="alert(3)"><script>alert(4)</script></svg>',
      '<a href="javascript:alert(5)">js link</a>',
      '<a href="&#106;&#97;vascript:alert(6)">entity js</a>',
      '<a href="java&#x09;script:alert(7)">tab js</a>',
      '<a href="data:text/html,<script>alert(8)</script>">data link</a>',
      '<a href="vbscript:msgbox(1)">vbs link</a>',
      '<a href="https://example.com/ok?a=1&amp;b=2" onmouseover="evil()">good https</a>',
      '<a href="mailto:oncall@example.com">good mail</a>',
    ].join('');

    const sanitized = sanitizeTraceHtml(raw);
    expect(sanitized).toContain('<p>safe text</p>');
    expect(sanitized).toContain('<a href="https://example.com/ok?a=1&amp;b=2" target="_blank" rel="noopener noreferrer nofollow">good https</a>');
    expect(sanitized).toContain('<a href="mailto:oncall@example.com" target="_blank" rel="noopener noreferrer nofollow">good mail</a>');

    for (const forbidden of [
      '<script',
      'alert("xss")',
      '<iframe',
      'frame body',
      '<img',
      '<svg',
      'onclick',
      'onerror',
      'onload',
      'onmouseover',
      'style=',
      'javascript:',
      'data:text/html',
      'vbscript:',
    ]) {
      expect(sanitized.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });

  it('safely renders markdown, blocks XSS/images, handles non-strings, and truncates oversized inputs', () => {
    expect(renderSafeTraceHtml(null)).toBe('');
    expect(renderSafeTraceHtml(undefined)).toBe('');
    expect(renderSafeTraceHtml(12345)).toBe('');

    const rendered = renderSafeTraceHtml(
      '- Status: healthy\n\n[safe](https://example.com) [bad](javascript:alert(1)) ![img](https://example.com/a.png)\n\n<script>alert(1)</script>',
    );
    expect(rendered).toContain('<strong>Status</strong>');
    expect(rendered).toContain('href="https://example.com"');
    expect(rendered).not.toContain('<script');
    expect(rendered).not.toContain('<img');
    expect(rendered).not.toMatch(/href\s*=\s*["']?\s*javascript:/i);
    expect(rendered).not.toMatch(/<[a-z][^>]*\bon[a-z]+\s*=/i);

    const huge = 'word '.repeat(20_000);
    expect(huge.length).toBeGreaterThan(MAX_TRACE_MARKDOWN_CHARS);
    const start = performance.now();
    const truncated = renderSafeTraceHtml(huge);
    expect(performance.now() - start).toBeLessThan(500);
    expect(truncated).toContain('…');
    expect(truncated.length).toBeLessThan(huge.length);
  });

  it('preserves safe Markdown display attributes: link title, table alignment, ol start', () => {
    const titled = sanitizeTraceHtml('<a href="https://example.com" title="tooltip">x</a>');
    expect(titled).toContain('href="https://example.com"');
    expect(titled).toContain('title="tooltip"');

    const table = sanitizeTraceHtml(
      '<table><tbody><tr><th style="text-align:left">a</th><td style="text-align:right">b</td></tr></tbody></table>',
    );
    expect(table).toContain('style="text-align:left"');
    expect(table).toContain('style="text-align:right"');

    const ordered = sanitizeTraceHtml('<ol start="1000000"><li>x</li></ol>');
    expect(ordered).toContain('start="1000000"');

    // Attributes stay escaped and narrow: title cannot smuggle handlers, and
    // arbitrary style values on other tags are still dropped.
    const maliciousTitle = sanitizeTraceHtml(
      '<a href="https://example.com" title="&quot; onmouseover=alert(1)">x</a>',
    );
    // The encoded quote stays an entity inside the title value; no handler
    // attribute can be injected (exact output pins attribute names/order).
    expect(maliciousTitle).toBe(
      '<a href="https://example.com" target="_blank" rel="noopener noreferrer nofollow" '
      + 'title="&quot; onmouseover=alert(1)">x</a>',
    );
    expect(sanitizeTraceHtml('<p style="color:red">x</p>')).not.toContain('style=');

    // End-to-end through the Markdown renderer.
    expect(renderSafeTraceHtml('[label](https://example.com "tooltip")')).toContain('title="tooltip"');
    expect(renderSafeTraceHtml('1000000. item')).toContain('start="1000000"');
  });
});

describe('response normalization and prompt merge', () => {
  it('rejects malformed trace list responses and caps oversized lists with partial=true', () => {
    expect(normalizeTraceList(null)).toBeNull();
    expect(normalizeTraceList({})).toBeNull();
    expect(normalizeTraceList({ rows: null })).toBeNull();
    expect(normalizeTraceList({ rows: 'invalid' })).toBeNull();

    const rawRows = [
      makeRow(1),
      null,
      { sessionId: '', chatId: 'oc_bad' },
      makeRow(2),
      makeRow(3),
      makeRow(4),
    ];
    const capped = normalizeTraceList({ rows: rawRows, bytes: -5 }, 2);
    expect(capped).not.toBeNull();
    expect(capped!.rows).toHaveLength(2);
    expect(capped!.rows.map(r => r.sessionId)).toEqual(['sess-1', 'sess-2']);
    expect(capped!.partial).toBe(true);
    expect(capped!.bytes).toBe(0);
  });

  it('normalizes trace details and fills missing array fields with safe defaults', () => {
    expect(normalizeTraceDetail(null)).toBeNull();
    expect(normalizeTraceDetail({})).toBeNull();
    expect(normalizeTraceDetail({ row: { sessionId: '' } })).toBeNull();

    const normalized = normalizeTraceDetail({
      row: makeRow(1),
      repos: null,
      skills: 'not-an-array',
      userSkills: undefined,
      origin: [{ kind: 'unknown_kind', messageId: 'om_1', time: 'bad-time', text: 'hello' }],
    });
    expect(normalized).not.toBeNull();
    expect(normalized!.repos).toEqual([]);
    expect(normalized!.skills).toEqual([]);
    expect(normalized!.userSkills).toEqual([]);
    expect(normalized!.path).toBe('');
    expect(normalized!.origin).toHaveLength(1);
  });

  it('keeps truthy malformed restricted flags protected (fail-closed)', () => {
    for (const flag of [true, 1, 'true', 'yes']) {
      const row = normalizeTraceRow({ sessionId: 's', chatId: 'c', restricted: flag, topic: 'SECRET' });
      expect(row?.restricted).toBe(true);
    }
    for (const flag of [false, 0, '', null, undefined]) {
      const row = normalizeTraceRow({ sessionId: 's', chatId: 'c', restricted: flag });
      expect(row?.restricted).toBe(false);
    }
  });

  it('flags dropped invalid rows and rejects an all-invalid list as a failed read', () => {
    expect(normalizeTraceList({ rows: [{ sessionId: '', chatId: 'oc_bad' }] })).toBeNull();
    const mixed = normalizeTraceList({
      rows: [
        { sessionId: 'ok', chatId: 'c1' },
        { sessionId: '', chatId: 'oc_bad' },
      ],
    });
    expect(mixed?.rows).toHaveLength(1);
    expect(mixed?.rows[0]!.sessionId).toBe('ok');
    expect(mixed?.partial).toBe(true);
    // An empty but valid archive is still a valid empty list, not an error.
    expect(normalizeTraceList({ rows: [] })).toEqual({
      rows: [], partial: false, bytes: 0, sizePartial: false,
    });
  });

  it('validates prompt snapshots and safely merges partial prompt save responses', () => {
    const prev: PromptSnapshot = {
      prompts: { initial: 'init-1', followUp: 'fu-1', guidance: 'guide-1' },
      defaults: { initial: 'def-init', followUp: 'def-fu', guidance: 'def-guide' },
      revision: 'rev-1',
      command: 'botmux trace report',
    };

    expect(normalizePromptSnapshot({})).toBeNull();
    expect(normalizePromptSnapshot({ ...prev, prompts: { initial: 'only-one' } })).toBeNull();
    expect(normalizePromptSnapshot(prev)).toEqual(prev);

    // Server omits defaults and command on PUT: must retain previous defaults/command instead of crashing.
    const merged = mergePromptSaveResponse(prev, {
      ok: true,
      revision: 'rev-2',
      prompts: { initial: 'init-2', followUp: 'fu-2', guidance: 'guide-2' },
    });
    expect(merged).toEqual({
      prompts: { initial: 'init-2', followUp: 'fu-2', guidance: 'guide-2' },
      defaults: prev.defaults,
      revision: 'rev-2',
      command: prev.command,
    });

    // Incomplete prompts or non-string fields must be rejected.
    expect(mergePromptSaveResponse(prev, { ok: true, revision: 'rev-3', prompts: { initial: 'x' } })).toBeNull();
    expect(mergePromptSaveResponse(prev, {
      ok: true,
      revision: 'rev-3',
      prompts: { initial: 'x', followUp: 123, guidance: 'z' },
    })).toBeNull();
    expect(mergePromptSaveResponse(prev, { ok: false, revision: 'rev-3', prompts: prev.prompts })).toBeNull();
  });
});

describe('pagination clamping, adjacent navigation, and keyed read isolation', () => {
  it('clamps out-of-range page numbers and normalizes invalid page sizes', () => {
    expect(normalizePageSize(10)).toBe(10);
    expect(normalizePageSize('50')).toBe(50);
    expect(normalizePageSize(0)).toBe(20);
    expect(normalizePageSize(Number.NaN)).toBe(20);
    expect(normalizePageSize(999)).toBe(20);

    expect(clampPagination(45, 0, 20)).toEqual({
      pageSize: 20, totalPages: 3, safePage: 1, startIndex: 0, endIndex: 20,
    });
    expect(clampPagination(45, -10, 20).safePage).toBe(1);
    expect(clampPagination(45, 999, 20)).toEqual({
      pageSize: 20, totalPages: 3, safePage: 3, startIndex: 40, endIndex: 45,
    });
    expect(clampPagination(45, Number.NaN, 0)).toEqual({
      pageSize: 20, totalPages: 3, safePage: 1, startIndex: 0, endIndex: 20,
    });
    expect(clampPagination(0, 5, 10)).toEqual({
      pageSize: 10, totalPages: 1, safePage: 1, startIndex: 0, endIndex: 0,
    });
  });

  it('returns undefined when adjacent trace navigation goes out of bounds or hits a restricted row', () => {
    const rows = [makeRow(1), makeRow(2, { restricted: true }), makeRow(3)];
    expect(resolveAdjacentTrace(rows, 0, -1)).toBeUndefined();
    expect(resolveAdjacentTrace(rows, 2, 1)).toBeUndefined();
    expect(resolveAdjacentTrace(rows, -1, 1)).toBeUndefined();
    expect(resolveAdjacentTrace(rows, 0, 1)).toBeUndefined();
    expect(resolveAdjacentTrace(rows, 0, 2)?.sessionId).toBe('sess-3');
  });

  it('synchronously hides data belonging to a different request key', () => {
    const cached = { key: '/api/bots/bot_a/traces|/dir', data: { rows: [makeRow(1)] }, error: '' as const };
    expect(selectKeyedReadState(cached, '/api/bots/bot_a/traces|/dir').data).toEqual(cached.data);
    expect(selectKeyedReadState(cached, '/api/bots/bot_b/traces|/dir')).toEqual({ data: undefined, error: '' });
    expect(selectKeyedReadState(cached, '')).toEqual({ data: undefined, error: '' });
  });
});

describe('TraceViewer hardening behaviors', () => {
  it('renders hostile detail timestamps, unknown signal kinds, unclosed fences, and XSS notes without crashing', async () => {
    const row = makeRow(1, { chatName: 'Checkout', topic: 'Latency spike' });
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('?session=')) {
        return Response.json({
          row,
          path: '/work/traces/sess-1',
          summary: {
            signal: 'Observed timeout <script>alert(1)</script>',
            finding: '[evil](javascript:alert(2)) and [ok](https://example.com/fix)',
            notes: '![pixel](https://evil.example/track.png)\n<img src=x onerror=alert(3)>',
          },
          origin: [
            { kind: 'trigger', messageId: 'om_dup', time: '2025-05-01T12:00:00.000Z', text: '```text\n'.repeat(2_000) },
            { kind: 'constructor', messageId: 'om_dup', time: 'not-a-date', text: 'broken time' },
            { kind: 'future_kind', messageId: 'om_huge', time: '99999999999999999999', text: 'huge time' },
            { kind: 'root', messageId: 'om_pad', time: ' 1700000000 ', text: 'padded sec' },
          ],
          // Deliberately omit repos/skills/userSkills to verify defensive normalization.
        });
      }
      return Response.json({ rows: [row], bytes: 100 });
    });
    vi.stubGlobal('fetch', fetcher);

    await act(async () => {
      mounted = TestRenderer.create(createElement(TraceViewer, {
        bot: makeBot(),
        active: true,
        expand: false,
        children: () => null,
      }));
    });
    const root = mounted!.root;
    await act(async () => { root.findByProps({ className: 'oc-session' }).props.onClick(); });

    const dialog = root.findByType('dialog');
    const sources = dialog.findAllByProps({ className: 'oc-source' });
    expect(sources).toHaveLength(4);
    const times = dialog.findAllByType('time').map(node => node.children.join(''));
    expect(times).toContain('—');
    expect(times.some(v => v.startsWith('1970'))).toBe(false);

    const htmlChunks = dialog.findAllByProps({ className: 'oc-trace-text' })
      .map(node => String(node.props.dangerouslySetInnerHTML.__html))
      .join('\n');
    expect(htmlChunks).toContain('https://example.com/fix');
    expect(htmlChunks).not.toContain('<script');
    expect(htmlChunks).not.toContain('<img');
    expect(htmlChunks).not.toMatch(/href\s*=\s*["']?\s*javascript:/i);
    expect(htmlChunks).not.toMatch(/<[a-z][^>]*\bon[a-z]+\s*=/i);
  });

  it('recovers from malformed list/detail payloads and request timeouts via explicit retry buttons', async () => {
    vi.useFakeTimers();
    let listAttempt = 0;
    let detailAttempt = 0;
    const row = makeRow(1, { topic: 'Recovered trace' });
    const fetcher = vi.fn((url: string) => {
      if (url.includes('?session=')) {
        detailAttempt += 1;
        if (detailAttempt === 1) return Promise.resolve(Response.json({ broken: true }));
        return Promise.resolve(Response.json({ row, path: '/work/traces/s1', repos: [], skills: [], userSkills: [] }));
      }
      listAttempt += 1;
      if (listAttempt === 1) {
        // Hung request that ignores AbortSignal: timeout must still recover.
        return new Promise<Response>(() => {});
      }
      if (listAttempt === 2) {
        return Promise.resolve(Response.json({ rows: null }));
      }
      return Promise.resolve(Response.json({ rows: [row], bytes: 128 }));
    });
    vi.stubGlobal('fetch', fetcher);

    await act(async () => {
      mounted = TestRenderer.create(createElement(TraceViewer, {
        bot: makeBot(),
        active: true,
        expand: false,
        children: () => null,
      }));
    });
    const root = mounted!.root;
    expect(root.findByProps({ role: 'status' }).children).toEqual([t('ocTrace.loading')]);

    // Advance past read timeout: must leave loading state and show retry button.
    await act(async () => { await vi.advanceTimersByTimeAsync(TRACE_READ_TIMEOUT_MS + 50); });
    expect(root.findByProps({ role: 'alert' }).children).toEqual([t('ocTrace.unavailable')]);

    // Retry #1 returns malformed `{ rows: null }`: must stay recoverable without throwing.
    await act(async () => { root.findByProps({ 'data-action': 'retry-traces' }).props.onClick(); });
    expect(root.findByProps({ role: 'alert' }).children).toEqual([t('ocTrace.unavailable')]);

    // Retry #2 succeeds and loads row.
    await act(async () => { root.findByProps({ 'data-action': 'retry-traces' }).props.onClick(); });
    expect(root.findAllByProps({ className: 'oc-session' })).toHaveLength(1);

    // Open detail: attempt 1 returns malformed payload -> error + retry button -> attempt 2 recovers.
    await act(async () => { root.findByProps({ className: 'oc-session' }).props.onClick(); });
    const dialog = root.findByType('dialog');
    expect(dialog.findByProps({ role: 'alert' }).children).toEqual([t('ocTrace.unavailable')]);
    await act(async () => { dialog.findByProps({ 'data-action': 'retry-trace-detail' }).props.onClick(); });
    expect(dialog.findAllByProps({ role: 'alert' })).toHaveLength(0);
    expect(dialog.findAllByProps({ className: 'oc-facts' })).toHaveLength(1);
  });

  it('preserves loaded rows on same-key refresh failure and isolates data/filters/groups across bot switches', async () => {
    const botA = makeBot('cli_bot_a');
    const botB = makeBot('cli_bot_b');
    const nowIso = new Date().toISOString();
    const rowA = makeRow(1, { chatId: 'oc_chat_a', chatName: 'oc_chat_a', topic: 'Alpha incident', createdAt: nowIso });
    const rowB = makeRow(2, { chatId: 'oc_chat_b', chatName: 'Beta group', topic: 'Beta incident', createdAt: nowIso });

    let failBotARefresh = false;
    let releaseBotB!: (res: Response) => void;
    const botBPromise = new Promise<Response>(resolve => { releaseBotB = resolve; });

    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('/api/groups')) {
        return Response.json({ chats: [{ chatId: 'oc_chat_a', name: 'Resolved Alpha' }] });
      }
      if (url.includes('cli_bot_b')) return botBPromise;
      if (failBotARefresh) return Response.json({ error: 'boom' }, { status: 500 });
      return Response.json({ rows: [rowA], bytes: 64 });
    });
    vi.stubGlobal('fetch', fetcher);

    await act(async () => {
      mounted = TestRenderer.create(createElement(TraceViewer, {
        bot: botA,
        active: true,
        expand: false,
        children: () => null,
      }));
    });
    const root = mounted!.root;
    expect(root.findAllByProps({ className: 'oc-session' })).toHaveLength(1);
    expect(root.findByProps({ className: 'oc-session' }).findByType('strong').children).toEqual(['Alpha incident']);

    // Apply group + range filters on Bot A.
    const choose = (dataInput: string, value: string) => act(async () => {
      root.findAllByType(DropdownField).find(f => f.props.dataInput === dataInput)!.props.onChange(value);
    });
    await choose('traceGroup', 'oc_chat_a');
    await choose('traceTime', '7');

    // Same-key refresh fails: already loaded row must remain visible alongside alert + retry.
    failBotARefresh = true;
    const headerRefresh = root.findAllByType('button').find(b => b.props.className === 'btn-sm' && b.children.includes(t('oncallBoard.refresh')))!;
    await act(async () => { headerRefresh.props.onClick(); });
    expect(root.findByProps({ role: 'alert' }).children).toEqual([t('ocTrace.unavailable')]);
    expect(root.findAllByProps({ className: 'oc-session' })).toHaveLength(1);

    // Switch to Bot B while Bot B fetch is still pending: Bot A rows must disappear immediately (no cross-bot flash).
    await act(async () => {
      mounted!.update(createElement(TraceViewer, {
        bot: botB,
        active: true,
        expand: false,
        children: () => null,
      }));
    });
    expect(root.findAllByProps({ className: 'oc-session' })).toHaveLength(0);
    expect(JSON.stringify(mounted!.toJSON())).not.toContain('Alpha incident');

    // Resolve Bot B: old Bot A group/range filters must have been reset so Bot B row renders immediately.
    await act(async () => {
      releaseBotB(Response.json({ rows: [rowB], bytes: 64 }));
      await botBPromise;
    });
    expect(root.findAllByProps({ className: 'oc-session' })).toHaveLength(1);
    expect(root.findByProps({ className: 'oc-session' }).findByType('strong').children).toEqual(['Beta incident']);
    expect(root.findByProps({ 'data-input': 'traceGroup' }).props.value).toBe('');
    expect(root.findByProps({ 'data-input': 'traceTime' }).props.value).toBe('0');
  });

  it('cancels pending requestAnimationFrame handles on rapid open/close and unmount and guards out-of-bounds navigation', async () => {
    const rows = [makeRow(1, { topic: 'First' }), makeRow(2, { topic: 'Second' })];
    const scheduled = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const cancelSpy = vi.fn((id: number) => { scheduled.delete(id); });
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextId++;
      scheduled.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', cancelSpy);
    vi.stubGlobal('ResizeObserver', class {
      constructor(private cb: (entries: { contentRect: { width: number } }[]) => void) {}
      observe() { this.cb([{ contentRect: { width: 900 } }]); }
      disconnect() {}
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const session = new URL(url, 'http://localhost').searchParams.get('session');
      if (session) return Response.json({ row: rows.find(r => r.sessionId === session), path: '/work', repos: [], skills: [], userSkills: [] });
      return Response.json({ rows, bytes: 100 });
    }));

    const focusSpy = vi.fn();
    const cardMock = {
      getBoundingClientRect: () => ({ top: 200 }),
      querySelector: () => ({ focus: focusSpy }),
      querySelectorAll: () => [{ focus: focusSpy, scrollIntoView: vi.fn() }],
    };

    await act(async () => {
      mounted = TestRenderer.create(createElement(TraceViewer, {
        bot: makeBot(),
        active: true,
        expand: false,
        children: () => null,
      }), {
        createNodeMock: el => el.type === 'section' && el.props.className === 'oc-card oc-traces' ? cardMock : null,
      });
    });
    const root = mounted!.root;
    await act(async () => { root.findAllByProps({ className: 'oc-session' })[0]!.props.onClick(); });
    // Calling prev at index 0 must be a safe no-op without throwing.
    expect(() => root.findByProps({ 'aria-label': t('ocTrace.prev') }).props.onClick()).not.toThrow();
    // Moving to next cancels previous RAF and schedules a new one.
    await act(async () => { root.findByProps({ 'aria-label': t('ocTrace.next') }).props.onClick(); });
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(root.findByType('article').props['aria-label']).toBe('Second');
    // Unmounting cancels the remaining RAF so focus is never invoked after unmount.
    await act(async () => { mounted!.unmount(); });
    mounted = undefined;
    expect(cancelSpy).toHaveBeenCalledTimes(2);
    expect(scheduled.size).toBe(0);
    expect(focusSpy).not.toHaveBeenCalled();
  });

  it('recomputes the relative-time cutoff after the clock advances during pagination', async () => {
    const now = Date.parse('2026-12-28T12:00:00.000Z');
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const rows = Array.from({ length: 20 }, (_, i) => makeRow(i + 1, {
      chatId: `oc_g${i + 1}`,
      chatName: `Group ${i + 1}`,
      createdAt: new Date(now - (i + 1) * 3_600_000).toISOString(),
    }));
    // Oldest row sits exactly on the 24h boundary and lands on page 2.
    rows.push(makeRow(99, {
      topic: 'BOUNDARY_EXPIRED',
      createdAt: new Date(now - 86_400_000).toISOString(),
    }));
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (
      String(url).includes('/api/groups')
        ? Response.json({ chats: [] })
        : Response.json({ rows, bytes: 1 })
    )));

    await act(async () => {
      mounted = TestRenderer.create(createElement(TraceViewer, {
        bot: makeBot(), active: true, expand: false, children: () => null,
      }));
    });
    const root = mounted!.root;
    await act(async () => {
      root.findAllByType(DropdownField).find(f => f.props.dataInput === 'traceTime')!.props.onChange('1');
    });
    const nextButton = () => root.findByProps({ 'data-action': 'trace-page-next' });
    expect(nextButton().props.disabled).toBe(false);

    // One hour passes while the page stays mounted; navigating must re-filter.
    nowSpy.mockImplementation(() => now + 3_600_000);
    await act(async () => { nextButton().props.onClick(); });

    const strongTexts = () => root.findAllByProps({ className: 'oc-session' })
      .map(button => button.findByType('strong').children.join(''));
    expect(strongTexts().some(text => text.includes('BOUNDARY_EXPIRED'))).toBe(false);
    expect(nextButton().props.disabled).toBe(true);
    nowSpy.mockRestore();
  });

  it('updates derived private-chat labels when the locale switches', async () => {
    vi.stubGlobal('window', { localStorage: { setItem() {}, getItem() { return null; } } });
    vi.stubGlobal('document', { documentElement: { lang: '' } });
    await ensureDashboardLocale('zh');
    await ensureDashboardLocale('en');
    ui.setLocale('zh');
    const privateRow = makeRow(1, {
      chatId: 'oc_private_1234', chatType: 'p2p', chatName: undefined, topic: undefined,
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (
      String(url).includes('/api/groups')
        ? Response.json({ chats: [] })
        : Response.json({ rows: [privateRow], bytes: 1 })
    )));

    await act(async () => {
      mounted = TestRenderer.create(createElement(TraceViewer, {
        bot: makeBot(), active: true, expand: false, children: () => null,
      }));
    });
    const textOf = (node: any): string => {
      if (node == null) return '';
      if (typeof node === 'string' || typeof node === 'number') return String(node);
      return (node.children ?? []).map(textOf).join('');
    };
    const sessionText = () => textOf(mounted!.root.findAllByProps({ className: 'oc-session' })[0]);
    expect(sessionText()).toContain('私聊');

    await act(async () => { ui.setLocale('en'); });
    expect(sessionText()).toContain('Direct message');
    ui.setLocale('zh');
  });
});

describe('TraceSettings and TracePromptEditor async save race protection', () => {
  it('blocks re-entrant save while expiry confirmation is open and discards stale PUT responses on bot switch', async () => {
    vi.stubGlobal('window', { requestAnimationFrame: () => 1 });
    const botA = makeBot('cli_save_a', { traceDir: '/traces/a', traceRetentionDays: 0 });
    const botB = makeBot('cli_save_b', { traceDir: '/traces/b', traceRetentionDays: 0 });
    const saved = vi.fn();

    let releasePut!: (res: Response) => void;
    const putPromise = new Promise<Response>(resolve => { releasePut = resolve; });
    const fetcher = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return putPromise;
      return Promise.resolve(Response.json({ rows: [], bytes: 0 }));
    });
    vi.stubGlobal('fetch', fetcher);

    const render = (bot: BotDefaultsRow) => createElement('div', null,
      createElement(ConfirmModalRoot),
      createElement(TraceSettings, { bot, saved }),
    );
    await act(async () => { mounted = TestRenderer.create(render(botA)); });
    const root = mounted!.root;

    // Select 30-day retention so confirm modal is required before PUT.
    await act(async () => {
      root.findAllByType(DropdownField).find(f => f.props.dataInput === 'traceDays')!.props.onChange('30');
    });
    const saveBtn = () => root.findByProps({ 'data-action': 'save-traces' });

    // Trigger save twice while confirm modal is still open: only one confirm dialog should be active.
    let firstSave!: Promise<void>;
    await act(async () => {
      firstSave = saveBtn().props.onClick();
    });
    expect(saveBtn().props.disabled).toBe(true);
    await act(async () => { void saveBtn().props.onClick(); });
    expect(root.findAllByProps({ className: 'confirm-modal-card' })).toHaveLength(1);

    // Accept confirm modal -> PUT is now in-flight.
    await act(async () => {
      root.findByProps({ className: 'btn-danger' }).props.onClick();
    });
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);

    // Switch to Bot B before Bot A's PUT settles.
    await act(async () => { mounted!.update(render(botB)); });

    // Now settle Bot A's stale PUT response: must be discarded and NEVER call saved().
    await act(async () => {
      releasePut(Response.json({ ok: true, defaultOncall: { enabled: true, traceDir: '/traces/a', traceRetentionDays: 30 } }));
      await putPromise;
      await firstSave;
    });
    expect(saved).not.toHaveBeenCalled();
  });

  it('merges partial prompt save responses safely and discards stale prompt saves after bot switch', async () => {
    const botA = makeBot('cli_prompt_a', { enabled: true, traceDir: '/traces/a' });
    const botB = makeBot('cli_prompt_b', { enabled: true, traceDir: '/traces/b' });
    const snapshot: PromptSnapshot = {
      prompts: { initial: 'init-a', followUp: 'fu-a', guidance: 'guide-a' },
      defaults: { initial: 'def-init', followUp: 'def-fu', guidance: 'def-guide' },
      revision: 'rev-1',
      command: 'botmux trace report',
    };

    let putCount = 0;
    let releaseSecondPut!: (res: Response) => void;
    const secondPutPromise = new Promise<Response>(resolve => { releaseSecondPut = resolve; });

    const fetcher = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        putCount += 1;
        if (putCount === 1) {
          // Omit defaults & command to verify mergePromptSaveResponse prevents crashes.
          return Promise.resolve(Response.json({
            ok: true,
            revision: 'rev-2',
            prompts: { initial: 'init-a-updated', followUp: 'fu-a', guidance: 'guide-a' },
          }));
        }
        return secondPutPromise;
      }
      if (url.includes('?prompts=1')) return Promise.resolve(Response.json(snapshot));
      return Promise.resolve(Response.json({ rows: [], bytes: 0 }));
    });
    vi.stubGlobal('fetch', fetcher);

    await act(async () => {
      mounted = TestRenderer.create(createElement(TraceSettings, { bot: botA, saved: vi.fn() }));
    });
    const root = mounted!.root;

    // Open prompt disclosure.
    await act(async () => {
      root.findByProps({ className: 'oc-prompts' }).props.onToggle({ currentTarget: { open: true } });
    });
    const textarea = () => root.findByProps({ 'data-input': 'tracePrompt' });
    expect(textarea().props.value).toBe('init-a');

    // Edit & save #1 (response omits defaults & command): must not crash and Reset must still work.
    await act(async () => { textarea().props.onChange({ target: { value: 'init-a-updated' } }); });
    await act(async () => { root.findByProps({ 'data-action': 'save-trace-prompts' }).props.onClick(); });
    expect(root.findByProps({ role: 'status' }).children).toEqual([t('ocTrace.prompts.saved')]);
    await act(async () => { root.findByProps({ 'data-action': 'reset-trace-prompt' }).props.onClick(); });
    expect(textarea().props.value).toBe('def-init');

    // Start save #2 and switch bot before it settles: disclosure resets and stale response is ignored.
    await act(async () => { void root.findByProps({ 'data-action': 'save-trace-prompts' }).props.onClick(); });
    await act(async () => {
      mounted!.update(createElement(TraceSettings, { bot: botB, saved: vi.fn() }));
    });
    expect(root.findAllByProps({ 'data-input': 'tracePrompt' })).toHaveLength(0);

    await act(async () => {
      releaseSecondPut(Response.json({
        ok: true,
        revision: 'rev-3',
        prompts: { initial: 'def-init', followUp: 'fu-a', guidance: 'guide-a' },
      }));
      await secondPutPromise;
    });
    expect(root.findAllByProps({ 'data-input': 'tracePrompt' })).toHaveLength(0);
  });

  it('re-entrant save clicks before busy state flushes produce one PUT without expiry confirm', async () => {
    const botA = makeBot('cli_save_double', { traceDir: '/traces/a', traceRetentionDays: 0 });
    const saved = vi.fn();
    const fetcher = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return new Promise<Response>(() => {});
      return Promise.resolve(Response.json({ rows: [], bytes: 0 }));
    });
    vi.stubGlobal('fetch', fetcher);

    await act(async () => {
      mounted = TestRenderer.create(createElement(TraceSettings, { bot: botA, saved }));
    });
    const root = mounted!.root;
    await act(async () => {
      root.findByProps({ 'data-input': 'oncallTraceDir' }).props.onChange({ target: { value: '/traces/b' } });
    });

    // Two synchronous invocations before React flushes the disabled/busy state.
    await act(async () => {
      const button = root.findByProps({ 'data-action': 'save-traces' });
      void button.props.onClick();
      void button.props.onClick();
      await Promise.resolve();
    });
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
  });

  it('re-entrant prompt saves before busy state flushes produce one PUT', async () => {
    const botA = makeBot('cli_prompt_double', { enabled: true, traceDir: '/traces/a' });
    const snapshot: PromptSnapshot = {
      prompts: { initial: 'init-a', followUp: 'fu-a', guidance: 'guide-a' },
      defaults: { initial: 'def-init', followUp: 'def-fu', guidance: 'def-guide' },
      revision: 'rev-1',
      command: 'botmux trace report',
    };
    let putCount = 0;
    const fetcher = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        putCount += 1;
        return new Promise<Response>(() => {});
      }
      if (url.includes('?prompts=1')) return Promise.resolve(Response.json(snapshot));
      return Promise.resolve(Response.json({ rows: [], bytes: 0 }));
    });
    vi.stubGlobal('fetch', fetcher);

    await act(async () => {
      mounted = TestRenderer.create(createElement(TraceSettings, { bot: botA, saved: vi.fn() }));
    });
    const root = mounted!.root;
    await act(async () => {
      root.findByProps({ className: 'oc-prompts' }).props.onToggle({ currentTarget: { open: true } });
    });
    await act(async () => {
      root.findByProps({ 'data-input': 'tracePrompt' }).props.onChange({ target: { value: 'init-a-updated' } });
    });

    await act(async () => {
      const button = root.findByProps({ 'data-action': 'save-trace-prompts' });
      void button.props.onClick();
      void button.props.onClick();
      await Promise.resolve();
    });
    expect(putCount).toBe(1);
  });
});

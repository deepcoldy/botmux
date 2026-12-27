/**
 * Behavior tests for whiteboard rotated log reading, redacted full-text search,
 * manual refresh, search clear, empty-state guidance, and source-session links.
 */
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let tempDir: string;
let wbEnabled = true;

vi.mock('../src/config.js', () => ({
  config: { session: { get dataDir() { return tempDir; } } },
}));
vi.mock('../src/global-config.js', () => ({
  readGlobalConfig: () => ({ whiteboard: { enabled: wbEnabled } }),
}));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

import {
  appendLog,
  createWhiteboard,
  listWhiteboards,
  readWhiteboardLogs,
  whiteboardLogPath,
  whiteboardPath,
  writeWhiteboard,
} from '../src/services/whiteboard-store.js';
import { ui } from '../src/dashboard/web/ui.js';
import {
  WhiteboardsPage,
  filterWhiteboards,
  type WhiteboardRow,
} from '../src/dashboard/web/whiteboards-page.js';
import {
  buildWhiteboardSessionHref,
  findWhiteboardBodySnippet,
  getWhiteboardLocalCopy,
  splitHighlightSegments,
} from '../src/dashboard/web/whiteboards-helpers.js';

function textOf(node: TestRenderer.ReactTestRendererJSON | TestRenderer.ReactTestRendererJSON[] | null): string {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'string') return node;
  return (node.children ?? []).map(child => (typeof child === 'string' ? child : textOf(child))).join('');
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('whiteboard-store readWhiteboardLogs & full-text search', () => {
  const prevMaxBytes = process.env.BOTMUX_WHITEBOARD_LOG_MAX_BYTES;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'botmux-wb-logs-'));
    wbEnabled = true;
    delete process.env.BOTMUX_WHITEBOARD_LOG_MAX_BYTES;
  });

  afterEach(() => {
    if (prevMaxBytes === undefined) delete process.env.BOTMUX_WHITEBOARD_LOG_MAX_BYTES;
    else process.env.BOTMUX_WHITEBOARD_LOG_MAX_BYTES = prevMaxBytes;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('returns empty array for missing board or empty log and validates board id', () => {
    expect(readWhiteboardLogs('nonexistent_board')).toEqual([]);
    const meta = createWhiteboard({ id: 'empty_log_board', title: 'Empty Log' });
    expect(readWhiteboardLogs(meta.id)).toEqual([]);
    expect(() => readWhiteboardLogs('../escape')).toThrow('invalid_whiteboard_id');
    expect(() => readWhiteboardLogs('bad/id', 0)).toThrow('invalid_whiteboard_id');
  });

  it('reads rotated log archives newest-first and respects limit boundaries', () => {
    process.env.BOTMUX_WHITEBOARD_LOG_MAX_BYTES = '180';
    const meta = createWhiteboard({ id: 'rotated_board', title: 'Rotated' });
    for (let i = 1; i <= 8; i++) {
      appendLog(meta.id, { kind: 'write', actor: `agent-${i}`, content: `entry-${i}-${'z'.repeat(80)}` });
    }

    const latestFour = readWhiteboardLogs(meta.id, 4);
    expect(latestFour).toHaveLength(4);
    expect(latestFour.map(e => e.actor)).toEqual(['agent-8', 'agent-7', 'agent-6', 'agent-5']);
    expect(latestFour[0]?.kind).toBe('write');
    expect(latestFour[0]?.content).toContain('entry-8-');
    expect(Date.parse(latestFour[0]!.at)).not.toBeNaN();

    // Limit boundary checks
    expect(readWhiteboardLogs(meta.id, 0)).toEqual([]);
    expect(readWhiteboardLogs(meta.id, -5)).toEqual([]);
    expect(readWhiteboardLogs(meta.id, 2.9).map(e => e.actor)).toEqual(['agent-8', 'agent-7']);
    expect(readWhiteboardLogs(meta.id, Number.NaN).length).toBeGreaterThanOrEqual(4);

    // Readable even when whiteboard feature flag is off
    wbEnabled = false;
    expect(readWhiteboardLogs(meta.id, 2).map(e => e.actor)).toEqual(['agent-8', 'agent-7']);
  });

  it('skips corrupted tail lines, malformed mid-file entries, and invalid JSON shapes without losing budget', () => {
    const meta = createWhiteboard({ id: 'corrupt_log_board', title: 'Corrupt Log' });
    const dir = whiteboardPath(meta.id).dir;

    writeFileSync(
      join(dir, 'log.2.jsonl'),
      [
        JSON.stringify({ kind: 'write', actor: 'oldest-a', content: 'a', at: '2026-10-01T01:00:00.000Z' }),
        '{not-valid-json',
        JSON.stringify({ kind: 'write', actor: 'oldest-b', content: 'b', at: '2026-10-01T02:00:00.000Z' }),
      ].join('\n') + '\n',
      'utf-8',
    );
    writeFileSync(
      join(dir, 'log.1.jsonl'),
      [
        'null',
        '123',
        '[]',
        JSON.stringify({ at: '2026-10-01T03:00:00.000Z' }), // missing kind
        JSON.stringify({ kind: 'handoff', actor: 'mid-c', to: 'bot-2', content: 'c', at: '2026-10-01T04:00:00.000Z' }),
      ].join('\r\n') + '\r\n',
      'utf-8',
    );
    writeFileSync(
      whiteboardLogPath(meta.id),
      [
        JSON.stringify({ kind: 'write', actor: 'newest-d', content: 'd', at: '2026-10-01T05:00:00.000Z' }),
        '   ',
        '{"kind":"write","actor":"truncated-tail', // simulated crash mid-write
      ].join('\n'),
      'utf-8',
    );

    const top3 = readWhiteboardLogs(meta.id, 3);
    expect(top3.map(e => e.actor)).toEqual(['newest-d', 'mid-c', 'oldest-b']);
    expect(top3[1]?.to).toBe('bot-2');

    const all = readWhiteboardLogs(meta.id, 20);
    expect(all.map(e => e.actor)).toEqual(['newest-d', 'mid-c', 'oldest-b', 'oldest-a']);
  });

  it('caps limit at upper bound for large or infinite requests', () => {
    const meta = createWhiteboard({ id: 'cap_log_board', title: 'Cap Log' });
    const lines: string[] = [];
    for (let i = 1; i <= 540; i++) {
      lines.push(JSON.stringify({ kind: 'write', actor: `a-${i}`, at: '2026-10-01T00:00:00.000Z' }));
    }
    appendFileSync(whiteboardLogPath(meta.id), lines.join('\n') + '\n', 'utf-8');

    const capped = readWhiteboardLogs(meta.id, Number.POSITIVE_INFINITY);
    expect(capped).toHaveLength(500);
    expect(capped[0]?.actor).toBe('a-540');
    expect(capped[499]?.actor).toBe('a-41');
  });

  it('indexes content beyond 500 chars for full-text search while redacting secrets from list summaries', () => {
    const meta = createWhiteboard({
      id: 'long_secret_board',
      title: 'Release Plan',
      sessionId: 'sess_origin_42',
    });
    const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyMTIzIn0.signaturePayloadXYZ123';
    const body = [
      '# Release Plan',
      `Header token Bearer super-bearer-secret-999 and ghp_SecretTokenValue1234567890`,
      `API_KEY=plain_secret_key_value and https://admin:dbPassSecret99@db.internal/prod`,
      `JWT: ${fakeJwt}`,
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ\n-----END PRIVATE KEY-----',
      'Filler section: ' + 'alpha '.repeat(120),
      '## Deep Milestone Beyond 500 Chars',
      'Canary rollout target: phoenix-cluster-east-99',
      'sk-proj-OpenAiSecretValue9876543210',
    ].join('\n');
    writeWhiteboard(meta.id, body);

    const all = listWhiteboards();
    expect(all).toHaveLength(1);
    const summary = all[0]!;
    expect(summary.createdFromSessionId).toBe('sess_origin_42');
    expect(summary.preview.length).toBeLessThanOrEqual(500);
    expect(summary.preview).not.toContain('phoenix-cluster-east-99');
    expect(summary.searchText).toContain('phoenix-cluster-east-99');

    // Secrets must never leak in preview or searchText
    for (const secret of [
      'super-bearer-secret-999',
      'ghp_SecretTokenValue1234567890',
      'plain_secret_key_value',
      'dbPassSecret99',
      'signaturePayloadXYZ123',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ',
      'sk-proj-OpenAiSecretValue9876543210',
    ]) {
      expect(summary.preview).not.toContain(secret);
      expect(summary.searchText).not.toContain(secret);
    }

    // Backend query matches past-500-char body text and does not match redacted secret
    expect(listWhiteboards({ query: 'phoenix-cluster-east-99' }).map(b => b.id)).toEqual(['long_secret_board']);
    expect(listWhiteboards({ query: 'ghp_SecretTokenValue1234567890' })).toEqual([]);
  });
});

describe('whiteboards-helpers & full-text filter behavior', () => {
  const rows: WhiteboardRow[] = [
    {
      id: 'wb-long',
      title: 'Architecture Spec',
      scope: 'project',
      chatId: 'oc_arch',
      workingDir: '/repos/arch',
      createdFromSessionId: 'sess_arch_01',
      updatedAt: '2026-10-01T12:00:00.000Z',
      path: '/tmp/wb-long/board.md',
      preview: 'Intro '.repeat(80).slice(0, 500),
      searchText: `${'Intro '.repeat(100)} Tail keyword: nebula-sharding-v3`,
      logCount: 3,
    },
    {
      id: 'wb-opened',
      title: 'Operations Notes',
      scope: 'chat',
      chatId: 'oc_ops',
      workingDir: '/repos/ops',
      updatedAt: '2026-10-01T11:00:00.000Z',
      path: '/tmp/wb-opened/board.md',
      preview: 'Short summary only',
      logCount: 1,
    },
  ];
  const groupNames = new Map([['oc_arch', 'Arch Group'], ['oc_ops', 'Ops Group']]);

  it('matches beyond-500-char body text via searchText or loadedContents cache', () => {
    expect(
      filterWhiteboards(rows, groupNames, { query: 'nebula-sharding-v3' }, 'Local').map(r => r.id),
    ).toEqual(['wb-long']);

    // Without loadedContents, wb-opened does not match detail-only tail text
    expect(
      filterWhiteboards(rows, groupNames, { query: 'postmortem-anchor-77' }, 'Local'),
    ).toEqual([]);

    // Once detail is opened and cached, full-text search matches it
    const loaded = new Map([['wb-opened', `${'x'.repeat(650)}\nDetail tail: postmortem-anchor-77`]]);
    expect(
      filterWhiteboards(rows, groupNames, { query: 'postmortem-anchor-77' }, 'Local', loaded).map(r => r.id),
    ).toEqual(['wb-opened']);
  });

  it('extracts highlighted body snippets, builds safe session hrefs, and keeps en copy ASCII-clean', () => {
    const snippet = findWhiteboardBodySnippet(`${'lead '.repeat(30)}Critical Nebula-Sharding check${' tail'.repeat(30)}`, 'nebula-sharding', 48);
    expect(snippet).toBeTruthy();
    expect(snippet!.toLowerCase()).toContain('nebula-sharding');

    const segments = splitHighlightSegments('See Nebula-Sharding now', 'nebula-sharding');
    expect(segments).toEqual([
      { text: 'See ', match: false },
      { text: 'Nebula-Sharding', match: true },
      { text: ' now', match: false },
    ]);

    expect(buildWhiteboardSessionHref('sess/with space?1')).toBe('#/sessions?session=sess%2Fwith%20space%3F1');
    expect(buildWhiteboardSessionHref('   ')).toBeNull();

    const enCopy = getWhiteboardLocalCopy('en');
    const zhCopy = getWhiteboardLocalCopy('zh');
    expect(enCopy.refresh).toBe('Refresh');
    expect(zhCopy.refresh).toBe('刷新');
    expect(enCopy.refreshFailed('timeout')).not.toMatch(/[\u4e00-\u9fff]/);
    expect(enCopy.listCount(1)).toBe('1 whiteboard');
    expect(enCopy.listCount(4)).toBe('4 whiteboards');
  });
});

describe('WhiteboardsPage manual refresh, full-text search, clear button & session link', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  const storeMap = new Map<string, string>();
  const writeText = vi.fn(async () => {});

  beforeEach(() => {
    storeMap.clear();
    writeText.mockClear();
    class FakeElement {}
    class FakeHTMLElement extends FakeElement {}
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('Element', FakeElement);
    vi.stubGlobal('HTMLElement', FakeHTMLElement);
    vi.stubGlobal('document', { documentElement: { lang: 'zh-CN', dataset: {} } });
    vi.stubGlobal('location', { hash: '#/whiteboards/wb-1' });
    vi.stubGlobal('window', {
      Element: FakeElement,
      HTMLElement: FakeHTMLElement,
      history: { replaceState: vi.fn() },
      localStorage: {
        getItem: (k: string) => storeMap.get(k) ?? null,
        setItem: (k: string, v: string) => { storeMap.set(k, v); },
      },
      setTimeout: vi.fn(() => 1),
      clearTimeout: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('navigator', { clipboard: { writeText }, userAgent: 'botmux-test', platform: 'MacIntel', maxTouchPoints: 0 });
    ui.setLocale('en');
  });

  afterEach(async () => {
    if (renderer) await act(async () => { renderer?.unmount(); });
    renderer = undefined;
    ui.setLocale('zh');
    vi.unstubAllGlobals();
  });

  it('reloads list and active detail on manual refresh, handles refresh errors without wiping state, and clears error on retry', async () => {
    let listCalls = 0;
    let detailCalls = 0;
    let releaseRefresh!: () => void;

    const initialRows: WhiteboardRow[] = [
      {
        id: 'wb-1',
        title: 'Migration Board',
        scope: 'project',
        chatId: 'oc_mig',
        workingDir: '/repos/mig',
        createdFromSessionId: 'sess_mig_101',
        updatedAt: '2026-10-01T10:00:00.000Z',
        path: '/tmp/wb-1/board.md',
        preview: 'Intro text',
        searchText: `${'Intro '.repeat(100)} deep-body-token-alpha`,
        logCount: 2,
      },
    ];
    const refreshedRows: WhiteboardRow[] = [
      ...initialRows,
      {
        id: 'wb-2',
        title: 'Freshly Created Board',
        scope: 'local',
        updatedAt: '2026-10-01T12:00:00.000Z',
        path: '/tmp/wb-2/board.md',
        preview: 'Brand new board',
        searchText: 'Brand new board',
        logCount: 1,
      },
    ];

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/whiteboards') {
        listCalls++;
        if (listCalls === 1) {
          return { ok: true, status: 200, json: async () => ({ enabled: true, whiteboards: initialRows }) };
        }
        if (listCalls === 2) {
          await new Promise<void>(resolve => { releaseRefresh = resolve; });
          return { ok: true, status: 200, json: async () => ({ enabled: true, whiteboards: refreshedRows }) };
        }
        if (listCalls === 3) {
          return { ok: false, status: 503, json: async () => ({ error: 'daemon_restarting' }) };
        }
        return { ok: true, status: 200, json: async () => ({ enabled: true, whiteboards: refreshedRows }) };
      }
      if (url === '/api/groups') {
        return { ok: true, status: 200, json: async () => ({ chats: [{ chatId: 'oc_mig', name: 'Migration Room' }] }) };
      }
      if (url === '/api/whiteboards/wb-1') {
        detailCalls++;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'wb-1',
            content: detailCalls === 1 ? '# Initial v1' : '# Refreshed v2\n\nupdated-after-refresh',
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not_found' }) };
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(WhiteboardsPage));
    });
    await flushMicrotasks();

    // Source session quick link renders with exact href
    const sessionLink = renderer!.root.findByProps({ 'data-wb-session-link': true });
    expect(sessionLink.props.href).toBe('#/sessions?session=sess_mig_101');
    expect(textOf(renderer!.toJSON())).toContain('1 whiteboard');
    expect(textOf(renderer!.toJSON())).not.toMatch(/[\u4e00-\u9fff]/);

    // Click Refresh: enters loading state while request is in flight
    const refreshBtn = renderer!.root.findByProps({ 'data-wb-refresh': true });
    act(() => { refreshBtn.props.onClick(); });
    const busyBtn = renderer!.root.findByProps({ 'data-wb-refresh': true });
    expect(busyBtn.props.disabled).toBe(true);
    expect(busyBtn.props['aria-busy']).toBe(true);
    expect(busyBtn.props.children).toBe('Refreshing…');

    // Complete refresh: both list and open detail update
    await act(async () => { releaseRefresh(); });
    await flushMicrotasks();
    expect(listCalls).toBe(2);
    expect(detailCalls).toBe(2);
    expect(renderer!.root.findAll(n => n.type === 'a' && Boolean(n.props['data-whiteboard-id']))).toHaveLength(2);
    expect(textOf(renderer!.toJSON())).toContain('2 whiteboards');
    const previewHtml = String(renderer!.root.findByProps({ 'data-wb-markdown-preview': true }).props.dangerouslySetInnerHTML.__html);
    expect(previewHtml).toContain('updated-after-refresh');

    // Refresh error preserves current rows and displays inline alert
    await act(async () => { renderer!.root.findByProps({ 'data-wb-refresh': true }).props.onClick(); });
    await flushMicrotasks();
    const errAlert = renderer!.root.findByProps({ 'data-wb-refresh-error': true });
    expect(textOf(errAlert as any)).toContain('daemon_restarting');
    expect(renderer!.root.findAll(n => n.type === 'a' && Boolean(n.props['data-whiteboard-id']))).toHaveLength(2);

    // Subsequent successful refresh clears the inline alert
    await act(async () => { renderer!.root.findByProps({ 'data-wb-refresh': true }).props.onClick(); });
    await flushMicrotasks();
    expect(renderer!.root.findAll(n => Boolean(n.props?.['data-wb-refresh-error']))).toHaveLength(0);
  });

  it('searches beyond 500-char preview, renders highlighted snippet, supports one-click search clear & empty-state filter reset', async () => {
    const rows: WhiteboardRow[] = [
      {
        id: 'wb-1',
        title: 'Long Architecture Doc',
        scope: 'project',
        chatId: 'oc_arch',
        updatedAt: '2026-10-01T12:00:00.000Z',
        path: '/tmp/wb-1/board.md',
        preview: 'Leading summary only',
        searchText: `${'Leading summary '.repeat(45)} Deep section: quantum-failover-protocol`,
        logCount: 5,
      },
      {
        id: 'wb-2',
        title: 'Second Board',
        scope: 'local',
        updatedAt: '2026-10-01T11:00:00.000Z',
        path: '/tmp/wb-2/board.md',
        preview: 'Short local note',
        searchText: 'Short local note',
        logCount: 1,
      },
    ];

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/whiteboards') {
        return { ok: true, status: 200, json: async () => ({ enabled: true, whiteboards: rows }) };
      }
      if (url === '/api/groups') {
        return { ok: true, status: 200, json: async () => ({ chats: [] }) };
      }
      if (url === '/api/whiteboards/wb-1') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'wb-1',
            content: `${'x'.repeat(600)}\nLive detail-only marker: starlight-checkpoint`,
            createdFromSessionId: 'sess_detail_99',
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not_found' }) };
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(WhiteboardsPage));
    });
    await flushMicrotasks();

    // Detail response createdFromSessionId also renders session link
    expect(renderer!.root.findByProps({ 'data-wb-session-link': true }).props.href).toBe('#/sessions?session=sess_detail_99');

    // Search hits text beyond 500-char preview via searchText
    const searchInput = renderer!.root.findByProps({ 'data-wb-search': true });
    await act(async () => {
      searchInput.props.onChange({ currentTarget: { value: 'quantum-failover-protocol' } });
    });
    expect(renderer!.root.findAll(n => n.type === 'a' && Boolean(n.props['data-whiteboard-id'])).map(n => n.props['data-whiteboard-id'])).toEqual(['wb-1']);
    expect(textOf(renderer!.root.findByProps({ 'data-wb-result-count': true }) as any)).toContain('1 of 2');
    const snippetNode = renderer!.root.findByProps({ 'data-wb-match-snippet': true });
    expect(snippetNode.findByType('mark').props.children).toBe('quantum-failover-protocol');

    // One-click search clear restores full list
    const clearBtn = renderer!.root.findByProps({ 'data-wb-search-clear': true });
    await act(async () => { clearBtn.props.onClick(); });
    expect(renderer!.root.findByProps({ 'data-wb-search': true }).props.value).toBe('');
    expect(renderer!.root.findAll(n => Boolean(n.props?.['data-wb-search-clear']))).toHaveLength(0);
    expect(renderer!.root.findAll(n => n.type === 'a' && Boolean(n.props['data-whiteboard-id']))).toHaveLength(2);

    // Search also hits live opened detail content even if absent from list searchText
    await act(async () => {
      renderer!.root.findByProps({ 'data-wb-search': true }).props.onChange({ currentTarget: { value: 'starlight-checkpoint' } });
    });
    expect(renderer!.root.findAll(n => n.type === 'a' && Boolean(n.props['data-whiteboard-id'])).map(n => n.props['data-whiteboard-id'])).toEqual(['wb-1']);

    // Unmatched search shows empty-state guidance + working clear-filters button
    await act(async () => {
      renderer!.root.findByProps({ 'data-wb-search': true }).props.onChange({ currentTarget: { value: 'no-such-whiteboard-xyz' } });
    });
    expect(renderer!.root.findAll(n => n.type === 'a' && Boolean(n.props['data-whiteboard-id']))).toHaveLength(0);
    const emptyBox = renderer!.root.findByProps({ 'data-wb-empty-filtered': true });
    expect(emptyBox).toBeTruthy();
    const emptyResetBtn = renderer!.root.findByProps({ 'data-wb-empty-reset': true });
    await act(async () => { emptyResetBtn.props.onClick(); });
    expect(renderer!.root.findAll(n => n.type === 'a' && Boolean(n.props['data-whiteboard-id']))).toHaveLength(2);
  });
});

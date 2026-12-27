import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  docWatchDiagnosticCopy,
  isAttentionDocWatch,
  resolveDocWatchDiagnosticText,
  sortDocWatchesForDisplay,
} from '../src/dashboard/web/doc-watches-helpers.js';
import { DocWatchesPage } from '../src/dashboard/web/doc-watches-page.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { outcomeMeta, type DocWatchRow } from '../src/dashboard/web/doc-watches.js';
import { ui } from '../src/dashboard/web/ui.js';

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

function makeWatch(overrides: Partial<DocWatchRow> & { fileToken: string }): DocWatchRow {
  return {
    fileType: 'docx',
    docTitle: overrides.fileToken,
    commentTriggerMode: 'mention-only',
    managedBy: 'watch-comment',
    createdAt: 1_700_000_000_000,
    larkAppId: 'cli_review',
    ...overrides,
  };
}

describe('doc-watches-helpers pure policies', () => {
  it('identifies error, warn, and non-empty lastError watches as needing attention', () => {
    expect(isAttentionDocWatch({ lastOutcome: 'poll-failed' })).toBe(true);
    expect(isAttentionDocWatch({ lastOutcome: 'poll-circuit-open' })).toBe(true);
    expect(isAttentionDocWatch({ lastOutcome: 'no-comment' })).toBe(true);
    expect(isAttentionDocWatch({ lastOutcome: 'audit-rejected' })).toBe(true);
    expect(isAttentionDocWatch({ lastOutcome: 'trigger-missing' })).toBe(true);
    expect(isAttentionDocWatch({ lastOutcome: 'empty-text' })).toBe(true);
    expect(isAttentionDocWatch({ lastOutcome: undefined, lastError: 'permission_denied (1069303)' })).toBe(true);
    expect(isAttentionDocWatch({ lastOutcome: 'dispatched', lastError: 'transient warning' })).toBe(true);

    expect(isAttentionDocWatch({ lastOutcome: 'dispatched', lastError: '   ' })).toBe(false);
    expect(isAttentionDocWatch({ lastOutcome: 'not-mentioned' })).toBe(false);
    expect(isAttentionDocWatch({ lastOutcome: 'self-authored' })).toBe(false);
    expect(isAttentionDocWatch({ lastOutcome: undefined })).toBe(false);
  });

  it('pins attention watches first (error before warn before normal) and sorts stably by recency within each group', () => {
    const input: DocWatchRow[] = [
      makeWatch({ fileToken: 'normal_newer', lastOutcome: 'dispatched', lastActivityAt: 9_000 }),
      makeWatch({ fileToken: 'warn_older', lastOutcome: 'trigger-missing', lastActivityAt: 2_000 }),
      makeWatch({ fileToken: 'err_older', lastOutcome: 'poll-failed', lastActivityAt: 3_000 }),
      makeWatch({ fileToken: 'normal_tie_a', lastOutcome: 'not-mentioned', createdAt: 1_000 }),
      makeWatch({ fileToken: 'normal_tie_b', lastOutcome: undefined, createdAt: 1_000 }),
      makeWatch({ fileToken: 'warn_newer', lastOutcome: 'empty-text', lastDispatchAt: 5_000 }),
      makeWatch({ fileToken: 'err_only_text', lastOutcome: undefined, lastError: 'HTTP 403', lastActivityAt: 4_000 }),
      makeWatch({ fileToken: 'err_tie_a', lastOutcome: 'no-comment', lastActivityAt: 6_000 }),
      makeWatch({ fileToken: 'err_tie_b', lastOutcome: 'poll-circuit-open', lastActivityAt: 6_000 }),
    ];
    const snapshot = input.map(row => row.fileToken);

    const sorted = sortDocWatchesForDisplay(input);

    expect(sorted.map(row => row.fileToken)).toEqual([
      'err_tie_a',
      'err_tie_b',
      'err_only_text',
      'err_older',
      'warn_newer',
      'warn_older',
      'normal_newer',
      'normal_tie_a',
      'normal_tie_b',
    ]);
    // Must not mutate caller array
    expect(input.map(row => row.fileToken)).toEqual(snapshot);
  });

  it('returns full multiline lastError, falls back to metaHint when attention row has no lastError, and returns null for normal rows', () => {
    const multiline = 'Feishu API error (code=1069303)\nscope: docx:document:readonly\nrequest_id: req_abc123';
    expect(resolveDocWatchDiagnosticText({ lastOutcome: 'poll-failed', lastError: `  ${multiline}  ` }, 'fallback hint')).toBe(multiline);

    // Empty / whitespace lastError on attention state falls back to metaHint
    expect(resolveDocWatchDiagnosticText({ lastOutcome: 'trigger-missing', lastError: '' }, 'Pagination incomplete')).toBe('Pagination incomplete');
    expect(resolveDocWatchDiagnosticText({ lastOutcome: 'poll-circuit-open', lastError: '   ' }, 'Circuit open hint')).toBe('Circuit open hint');

    // Without explicit metaHint, falls back to outcomeMeta(lastOutcome).hint
    const expectedCircuitHint = outcomeMeta('poll-circuit-open').hint;
    expect(resolveDocWatchDiagnosticText({ lastOutcome: 'poll-circuit-open' })).toBe(expectedCircuitHint);

    // Normal states without lastError stay silent
    expect(resolveDocWatchDiagnosticText({ lastOutcome: 'dispatched' }, 'Dispatched hint')).toBeNull();
    expect(resolveDocWatchDiagnosticText({ lastOutcome: 'not-mentioned' }, 'Not mentioned hint')).toBeNull();
    expect(resolveDocWatchDiagnosticText({ lastOutcome: undefined }, 'None hint')).toBeNull();
  });

  it('provides localized diagnostic copy without leaking Chinese characters in English mode', () => {
    const enCopy = docWatchDiagnosticCopy('en');
    const zhCopy = docWatchDiagnosticCopy('zh');
    expect(enCopy.copyError).toBe('Copy error');
    expect(enCopy.copied).toBe('Copied');
    expect(Object.values(enCopy).join(' ')).not.toMatch(/[\u4e00-\u9fff]/);
    expect(zhCopy.copyError).toBe('复制错误');
    expect(zhCopy.copied).toBe('已复制');
  });
});

describe('DocWatchesPage error visibility, sorting, and copy interactions', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  const storeMap = new Map<string, string>();
  const writeText = vi.fn(async () => {});
  let scheduledTimers: Array<{ id: number; fn: () => void; ms: number }> = [];
  let clearedTimers: number[] = [];

  beforeEach(() => {
    storeMap.clear();
    writeText.mockClear();
    writeText.mockImplementation(async () => {});
    scheduledTimers = [];
    clearedTimers = [];
    let nextTimerId = 1;

    class FakeElement {}
    class FakeHTMLElement extends FakeElement {}
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('Element', FakeElement);
    vi.stubGlobal('HTMLElement', FakeHTMLElement);
    vi.stubGlobal('document', { documentElement: { lang: 'zh-CN', dataset: {} } });
    vi.stubGlobal('window', {
      Element: FakeElement,
      HTMLElement: FakeHTMLElement,
      localStorage: {
        getItem: (k: string) => storeMap.get(k) ?? null,
        setItem: (k: string, v: string) => { storeMap.set(k, v); },
      },
      setTimeout: vi.fn((fn: () => void, ms: number) => {
        const id = nextTimerId++;
        scheduledTimers.push({ id, fn, ms });
        return id;
      }),
      clearTimeout: vi.fn((id: number) => {
        clearedTimers.push(id);
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('navigator', {
      clipboard: { writeText },
      userAgent: 'botmux-test',
      platform: 'MacIntel',
      maxTouchPoints: 0,
    });
    ui.setLocale('zh');
  });

  afterEach(async () => {
    if (renderer) await act(async () => { renderer?.unmount(); });
    renderer = undefined;
    ui.setLocale('zh');
    vi.unstubAllGlobals();
  });

  it('pins attention watches at top, shows full multiline errors and meta.hint fallback, and copies diagnostics with temporary feedback', async () => {
    const multilineError = 'poll failed: code=1069303\nmissing permission on docx\nrequest_id=req_xyz789';
    const zhTr = createDashboardTranslator('zh');
    const triggerMissingHint = outcomeMeta('trigger-missing', zhTr).hint;

    const apiWatches: DocWatchRow[] = [
      makeWatch({
        fileToken: 'doc_healthy_recent',
        docTitle: 'Healthy Doc',
        lastOutcome: 'dispatched',
        lastActivityAt: 1_700_000_900_000,
      }),
      makeWatch({
        fileToken: 'doc_warn_no_error',
        docTitle: 'Incomplete Thread Doc',
        lastOutcome: 'trigger-missing',
        lastActivityAt: 1_700_000_500_000,
      }),
      makeWatch({
        fileToken: 'doc_err_multiline',
        docTitle: 'Broken Poll Doc',
        lastOutcome: 'poll-failed',
        lastError: multilineError,
        lastActivityAt: 1_700_000_400_000,
      }),
      makeWatch({
        fileToken: 'doc_error_text_only',
        docTitle: 'Error Without Outcome',
        lastOutcome: undefined,
        lastError: 'HTTP 502 bad_gateway',
        lastActivityAt: 1_700_000_600_000,
      }),
    ];

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/bots') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, bots: [{ larkAppId: 'cli_review', botName: 'Review Bot' }] }),
        };
      }
      if (url === '/api/doc-watches/cli_review') {
        return { ok: true, status: 200, json: async () => ({ ok: true, watches: apiWatches }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not_found' }) };
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(DocWatchesPage));
    });
    await flushMicrotasks();

    // 1. Default display order: error rows (recency desc) -> warn rows -> healthy rows
    const cards = renderer!.root.findAll(n => n.type === 'div' && Boolean(n.props['data-doc-watch']));
    expect(cards.map(card => card.props['data-doc-watch'])).toEqual([
      'doc_error_text_only',
      'doc_err_multiline',
      'doc_warn_no_error',
      'doc_healthy_recent',
    ]);

    // 2. Multiline error card displays full text with multi-line safe wrap styles (no single-line truncation)
    const errCard = cards[1]!;
    const errTextNode = errCard.findByProps({ 'data-dw-diagnostic-text': true });
    expect(errTextNode.props.children).toBe(multilineError);
    expect(errTextNode.props.style).toMatchObject({
      whiteSpace: 'pre-wrap',
      overflow: 'visible',
      textOverflow: 'clip',
      overflowWrap: 'anywhere',
    });

    // 3. Warn card without lastError falls back to outcomeMeta.hint instead of leaving blank
    const warnCard = cards[2]!;
    const warnTextNode = warnCard.findByProps({ 'data-dw-diagnostic-text': true });
    expect(warnTextNode.props.children).toBe(triggerMissingHint);

    // 4. Healthy card renders no diagnostic block
    const healthyCard = cards[3]!;
    expect(healthyCard.findAllByProps({ 'data-dw-diagnostic': true })).toHaveLength(0);

    // 5. Clicking "复制错误" copies full multiline text and shows temporary "已复制" feedback
    const copyBtn = errCard.findByProps({ 'data-dw-copy-error': true });
    expect(copyBtn.props.children).toBe('复制错误');

    await act(async () => {
      copyBtn.props.onClick({ currentTarget: null });
    });
    await flushMicrotasks();

    expect(writeText).toHaveBeenCalledWith(multilineError);
    expect(errCard.findByProps({ 'data-dw-copy-error': true }).props.children).toBe('已复制');
    expect(scheduledTimers.length).toBeGreaterThanOrEqual(1);

    // Firing the timeout resets button text back to "复制错误"
    const feedbackTimer = scheduledTimers[scheduledTimers.length - 1]!;
    await act(async () => {
      feedbackTimer.fn();
    });
    expect(errCard.findByProps({ 'data-dw-copy-error': true }).props.children).toBe('复制错误');

    // 6. Switching to English updates copy button label with zero Chinese leakage
    await act(async () => {
      ui.setLocale('en');
    });
    expect(errCard.findByProps({ 'data-dw-copy-error': true }).props.children).toBe('Copy error');
    expect(textOf(renderer!.toJSON())).not.toMatch(/[\u4e00-\u9fff]/);

    // 7. "Only attention" filter includes error-text-only watch as well
    const attentionBtn = renderer!.root.findByProps({ 'data-dw-attention-toggle': true });
    await act(async () => { attentionBtn.props.onClick(); });
    const filteredCards = renderer!.root.findAll(n => n.type === 'div' && Boolean(n.props['data-doc-watch']));
    expect(filteredCards.map(c => c.props['data-doc-watch'])).toEqual([
      'doc_error_text_only',
      'doc_err_multiline',
      'doc_warn_no_error',
    ]);
  });

  it('does not show copied state when clipboard copy fails', async () => {
    const promptSpy = vi.fn();
    (globalThis.window as unknown as { prompt?: typeof promptSpy }).prompt = promptSpy;
    writeText.mockRejectedValue(new Error('denied'));

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/bots') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, bots: [{ larkAppId: 'cli_review', botName: 'Review Bot' }] }),
        };
      }
      if (url === '/api/doc-watches/cli_review') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            watches: [makeWatch({ fileToken: 'doc_fail_copy', lastOutcome: 'poll-failed', lastError: 'ERR_403' })],
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not_found' }) };
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(DocWatchesPage));
    });
    await flushMicrotasks();

    const copyBtn = renderer!.root.findByProps({ 'data-dw-copy-error': true });
    await act(async () => {
      copyBtn.props.onClick({ currentTarget: null });
    });
    await flushMicrotasks();

    expect(renderer!.root.findByProps({ 'data-dw-copy-error': true }).props.children).toBe('复制错误');
    expect(promptSpy).toHaveBeenCalledWith('复制异常诊断', 'ERR_403');
    expect(scheduledTimers.filter(timer => timer.ms === 1800)).toHaveLength(0);
  });
});

import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import {
  formatContextPercentUsed,
  formatCredits,
  formatSessionRowUsage,
} from '../src/dashboard/web/sessions.js';
import {
  SessionDetailsDrawer,
  SessionsTableBase,
} from '../src/dashboard/web/sessions-page.js';

function renderTable(rows: Array<Record<string, unknown>>): string {
  return renderToStaticMarkup(createElement(SessionsTableBase, {
    rows,
    limit: 50,
    onShowMore: () => {},
    selected: new Set<string>(),
    hidden: false,
    sortKey: 'lastMessageAt',
    sortDir: 'desc',
    selectAllChecked: false,
    selectAllIndeterminate: false,
    selectAllDisabled: false,
    hiddenColumns: new Set<string>(),
    onToggleColumn: () => {},
    onResetColumns: () => {},
    onOpen: () => {},
    onSelect: () => {},
    onSelectAll: () => {},
    onSort: () => {},
  }));
}

function renderDrawer(row: Record<string, unknown>): string {
  const noop = () => {};
  const noopAsync = async () => false;
  return renderToStaticMarkup(createElement(SessionDetailsDrawer, {
    row,
    onClose: noop,
    locateSession: noopAsync,
    openHistory: noop,
    resumeSession: noopAsync,
    restartSession: noopAsync,
    closeSession: noopAsync,
    setSessionLocked: noopAsync,
    startSession: noopAsync,
    onTakeover: noop,
    onOpenTerminal: noop,
  }));
}

function extractTokenCells(html: string): string[] {
  return [...html.matchAll(/<td class="token-cell[^"]*"[^>]*>([^<]*)<\/td>/g)].map(m => m[1] ?? '');
}

const BASE_ROW = {
  sessionId: 'sess-usage-1',
  status: 'idle',
  cliId: 'qodercli',
  botName: 'Bot A',
  title: 'Hosted session',
  chatId: 'oc_1',
  rootMessageId: 'om_1',
  spawnedAt: 1000,
  lastMessageAt: 2000,
  workingDir: '/repo',
};

describe('formatSessionRowUsage pure helpers', () => {
  it('formats Qoder hosted ratio-only context and credits (null or zero tokens)', () => {
    const contextUsage = {
      usedTokens: 0,
      windowTokens: null,
      percentUsed: 12,
      compactions: null,
      measuredAt: 1_700_000_000_000,
      source: 'qoder-jsonl',
    };

    for (const tokenUsage of [null, undefined, { in: 0, out: 0 }]) {
      expect(formatSessionRowUsage({ tokenUsage, contextUsage, credits: 2.81 })).toEqual({
        tokenInText: 'ctx 12%',
        tokenOutText: '2.81 credits',
        contextPercentText: 'ctx 12%',
        creditsText: '2.81 credits',
        summaryText: 'ctx 12% · 2.81 credits',
        isRatioOrCreditsOnly: true,
      });
    }
  });

  it('formats Qoder non-billable hosted row with ctx percent and omits credits', () => {
    expect(formatSessionRowUsage({
      tokenUsage: null,
      contextUsage: {
        usedTokens: 0,
        windowTokens: null,
        percentUsed: 12,
        compactions: null,
        measuredAt: 1_700_000_000_000,
        source: 'qoder-jsonl',
      },
      credits: undefined,
    })).toEqual({
      tokenInText: 'ctx 12%',
      tokenOutText: '-',
      contextPercentText: 'ctx 12%',
      creditsText: null,
      summaryText: 'ctx 12%',
      isRatioOrCreditsOnly: true,
    });
  });

  it('formats boundary percentUsed (0%, fractional, 100%) and credits rounding consistently with md-card', () => {
    expect(formatContextPercentUsed(0)).toBe('ctx 0%');
    expect(formatContextPercentUsed(11.4)).toBe('ctx 11%');
    expect(formatContextPercentUsed(11.6)).toBe('ctx 12%');
    expect(formatContextPercentUsed(100)).toBe('ctx 100%');

    expect(formatCredits(0.004)).toBeNull();
    expect(formatCredits(0.005)).toBe('0.01 credits');
    expect(formatCredits(0.4852)).toBe('0.49 credits');
    expect(formatCredits(1.5)).toBe('1.50 credits');
    expect(formatCredits(2.81)).toBe('2.81 credits');
  });

  it('preserves token-based Claude/Codex/AtomCode/BYOK Qoder rows unchanged', () => {
    expect(formatSessionRowUsage({
      tokenUsage: { in: 1234, out: 567 },
      contextUsage: {
        usedTokens: 61_000,
        windowTokens: 258_400,
        compactions: 1,
        measuredAt: 1_700_000_000_000,
        source: 'codex-rollout',
      },
    })).toEqual({
      tokenInText: '1,234',
      tokenOutText: '567',
      contextPercentText: null,
      creditsText: null,
      summaryText: '1,234 / 567',
      isRatioOrCreditsOnly: false,
    });
  });

  it('handles hybrid rows with both positive tokens and credits', () => {
    expect(formatSessionRowUsage({
      tokenUsage: { in: 1234, out: 567 },
      credits: 2.81,
    })).toEqual({
      tokenInText: '1,234',
      tokenOutText: '567 · 2.81 credits',
      contextPercentText: null,
      creditsText: '2.81 credits',
      summaryText: '1,234 / 567 · 2.81 credits',
      isRatioOrCreditsOnly: false,
    });
  });

  it('preserves empty placeholder when no tokens, percentUsed, or credits exist', () => {
    expect(formatSessionRowUsage({})).toEqual({
      tokenInText: '-',
      tokenOutText: '-',
      contextPercentText: null,
      creditsText: null,
      summaryText: null,
      isRatioOrCreditsOnly: false,
    });
    expect(formatSessionRowUsage({ tokenUsage: { in: 0, out: 0 } })).toEqual({
      tokenInText: '0',
      tokenOutText: '0',
      contextPercentText: null,
      creditsText: null,
      summaryText: '0 / 0',
      isRatioOrCreditsOnly: false,
    });
  });

  it('safely ignores invalid, negative, NaN, infinite, or >100 percentUsed and non-positive/NaN credits', () => {
    for (const badPercent of [undefined, null, -1, -0.01, 100.1, 150, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '12']) {
      expect(formatContextPercentUsed(badPercent)).toBeNull();
    }
    for (const badCredits of [undefined, null, 0, -0.5, 0.004, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '2.81']) {
      expect(formatCredits(badCredits)).toBeNull();
    }
    expect(formatSessionRowUsage({
      tokenUsage: null,
      contextUsage: {
        usedTokens: 0,
        windowTokens: null,
        percentUsed: 120,
        compactions: null,
        measuredAt: 1,
        source: 'qoder-jsonl',
      },
      credits: Number.NaN,
    })).toEqual({
      tokenInText: '-',
      tokenOutText: '-',
      contextPercentText: null,
      creditsText: null,
      summaryText: null,
      isRatioOrCreditsOnly: false,
    });
  });
});

describe('SessionsTableBase & SessionDetailsDrawer usage rendering', () => {
  it('renders ctx 12% and 2.81 credits for Qoder hosted session rows in table and drawer', () => {
    const qoderHostedRow = {
      ...BASE_ROW,
      tokenUsage: null,
      contextUsage: {
        usedTokens: 0,
        windowTokens: null,
        percentUsed: 12,
        compactions: null,
        measuredAt: 1_700_000_000_000,
        source: 'qoder-jsonl',
      },
      credits: 2.81,
    };

    const tableHtml = renderTable([qoderHostedRow]);
    expect(extractTokenCells(tableHtml)).toEqual(['ctx 12%', '2.81 credits']);
    expect(tableHtml).toContain('title="ctx 12% · 2.81 credits"');
    expect(tableHtml).toContain('data-label="上下文"');
    expect(tableHtml).toContain('data-label="Credits"');

    // Zero-token payload with ratio+credits must also render ctx/credits, not 0 / 0.
    const zeroTokenTableHtml = renderTable([{ ...qoderHostedRow, tokenUsage: { in: 0, out: 0 } }]);
    expect(extractTokenCells(zeroTokenTableHtml)).toEqual(['ctx 12%', '2.81 credits']);

    const drawerHtml = renderDrawer(qoderHostedRow);
    expect(drawerHtml).toContain('class="drawer-usage"');
    expect(drawerHtml).toContain('ctx 12% · 2.81 credits');
  });

  it('renders ctx 12% without credits for Qoder non-billable hosted rows', () => {
    const nonBillableRow = {
      ...BASE_ROW,
      tokenUsage: null,
      contextUsage: {
        usedTokens: 0,
        windowTokens: null,
        percentUsed: 12,
        compactions: null,
        measuredAt: 1_700_000_000_000,
        source: 'qoder-jsonl',
      },
    };

    const tableHtml = renderTable([nonBillableRow]);
    expect(extractTokenCells(tableHtml)).toEqual(['ctx 12%', '-']);
    expect(tableHtml).not.toContain('credits');

    const drawerHtml = renderDrawer(nonBillableRow);
    expect(drawerHtml).toContain('ctx 12%');
    expect(drawerHtml).not.toContain('credits');
  });

  it('keeps exact existing token display for token-based rows', () => {
    const tokenRow = {
      ...BASE_ROW,
      cliId: 'claude-code',
      tokenUsage: { in: 1234, out: 567 },
    };

    const tableHtml = renderTable([tokenRow]);
    expect(extractTokenCells(tableHtml)).toEqual(['1,234', '567']);
    expect(tableHtml).toContain('data-label="Token In"');
    expect(tableHtml).toContain('data-label="Token Out"');
    expect(tableHtml).not.toContain('ctx ');
    expect(tableHtml).not.toContain('credits');
  });

  it('keeps existing empty placeholder when no usage is present and ignores invalid values', () => {
    const emptyHtml = renderTable([{ ...BASE_ROW, tokenUsage: null }]);
    expect(extractTokenCells(emptyHtml)).toEqual(['-', '-']);
    expect(renderDrawer({ ...BASE_ROW, tokenUsage: null })).not.toContain('drawer-usage');

    const invalidHtml = renderTable([{
      ...BASE_ROW,
      tokenUsage: null,
      contextUsage: {
        usedTokens: 0,
        windowTokens: null,
        percentUsed: -5,
        compactions: null,
        measuredAt: 1,
        source: 'qoder-jsonl',
      },
      credits: 0,
    }]);
    expect(extractTokenCells(invalidHtml)).toEqual(['-', '-']);
    expect(invalidHtml).not.toContain('ctx ');
    expect(invalidHtml).not.toContain('credits');
  });

  it('defines zh and en i18n labels for context, credits, and usage', () => {
    const zh = createDashboardTranslator('zh');
    const en = createDashboardTranslator('en');
    expect(zh('sessions.context')).toBe('上下文');
    expect(en('sessions.context')).toBe('Context');
    expect(zh('sessions.credits')).toBe('Credits');
    expect(en('sessions.credits')).toBe('Credits');
    expect(zh('sessions.usage')).toBe('用量');
    expect(en('sessions.usage')).toBe('Usage');
  });
});

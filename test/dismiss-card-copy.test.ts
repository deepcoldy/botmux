import { describe, expect, it } from 'vitest';
import { t, type Locale } from '../src/i18n/index.js';
import {
  buildDismissConfirmCard,
  buildDismissReceiptCard,
  type DismissCardRow,
} from '../src/im/lark/dismiss-card.js';
import type { WorktreeCleanupOffer } from '../src/core/worktree-cleanup-run.js';

const CHAT = 'oc_group';
const OWNER = 'ou_owner';
const STATE = 'b'.repeat(64);
const LOCALES = ['zh', 'en'] as const;

const readyOffer: WorktreeCleanupOffer = {
  dir: '/wt/a',
  status: 'ready',
  jobId: '0123456789abcdef',
  safety: {
    dirty: false,
    dirtyCount: 0,
    dirtyFiles: [],
    uncommittedCount: 0,
    uncommittedFiles: [],
    ignoredCount: 0,
    ignoredFiles: [],
    ahead: 0,
    unpushedCommits: [],
    fingerprint: 'fp',
  },
};

const busyOffer: WorktreeCleanupOffer = { dir: '/wt/busy', status: 'busy', activeCount: 2 };
const uncheckedOffer: WorktreeCleanupOffer = { dir: '/wt/unchecked', status: 'unchecked', error: 'git exploded' };

function firstMarkdown(card: any): string {
  return card.body.elements.find((element: any) => element.tag === 'markdown').content;
}

function expectNoLegacyRetentionClaim(text: string, loc: Locale): void {
  const legacyClaim = loc === 'zh' ? '代码和 worktree' : 'code and worktrees';
  expect(text.toLowerCase()).not.toContain(legacyClaim.toLowerCase());
}

describe('/dismiss confirmation copy', () => {
  const rows: DismissCardRow[] = [
    { bot: 'Bot A', task: 'Task A' },
    { bot: 'Bot B', task: 'Task B' },
  ];

  for (const loc of LOCALES) {
    for (const sessionRows of [[], rows]) {
      it(`${loc}: distinguishes ${sessionRows.length} active sessions without presuming a worktree exists`, () => {
        const card = JSON.parse(buildDismissConfirmCard({
          chatId: CHAT,
          invokerOpenId: OWNER,
          confirmationState: STATE,
          keepChatConfirmationState: 'c'.repeat(64),
          rows: sessionRows,
          loc,
        }));
        const expectedSteps = sessionRows.length > 0
          ? t('cmd.dismiss.card_steps', { count: String(sessionRows.length) }, loc)
          : t('cmd.dismiss.card_steps_no_session', undefined, loc);
        expect(firstMarkdown(card)).toBe(expectedSteps);
        expect(card.body.elements.some((element: any) => element.tag === 'table')).toBe(sessionRows.length > 0);
        expect(JSON.stringify(card)).toContain(t('cmd.dismiss.card_keep', undefined, loc));
        expectNoLegacyRetentionClaim(JSON.stringify(card), loc);
      });
    }
  }
});

describe('/dismiss receipt copy', () => {
  const scenarios = [
    { offerCount: 0, closedSessionCount: 0, bodyKey: 'cmd.dismiss.receipt_body' },
    { offerCount: 0, closedSessionCount: 2, bodyKey: 'cmd.dismiss.receipt_body_sessions' },
    { offerCount: 1, closedSessionCount: 0, bodyKey: 'cmd.dismiss.receipt_body' },
    { offerCount: 1, closedSessionCount: 2, bodyKey: 'cmd.dismiss.receipt_body_sessions' },
  ] as const;

  for (const loc of LOCALES) {
    for (const scenario of scenarios) {
      it(`${loc}: ${scenario.closedSessionCount} closed sessions and ${scenario.offerCount} worktree offers`, () => {
        const offers = scenario.offerCount === 0 ? [] : [readyOffer];
        const card = JSON.parse(buildDismissReceiptCard({
          invokerOpenId: OWNER,
          closedSessionCount: scenario.closedSessionCount,
          offers,
          loc,
        }));
        const base = t(
          scenario.bodyKey,
          scenario.closedSessionCount > 0 ? { count: String(scenario.closedSessionCount) } : undefined,
          loc,
        );
        const expected = scenario.offerCount > 0
          ? `${base} ${t('cmd.dismiss.receipt_worktrees_kept', undefined, loc)}`
          : base;
        expect(firstMarkdown(card)).toBe(expected);
        expectNoLegacyRetentionClaim(firstMarkdown(card), loc);
      });
    }
  }
});

describe('/dismiss receipt action hint is gated on ready offers', () => {
  const nonReadyScenarios = [
    {
      label: 'busy-only',
      offers: [busyOffer],
      statusKey: 'cmd.dismiss.receipt_busy',
      params: { path: busyOffer.dir, count: String(busyOffer.activeCount) },
    },
    {
      label: 'unchecked-only',
      offers: [uncheckedOffer],
      statusKey: 'cmd.dismiss.receipt_unchecked',
      params: { path: uncheckedOffer.dir, error: uncheckedOffer.error },
    },
  ] as const;

  for (const loc of LOCALES) {
    for (const scenario of nonReadyScenarios) {
      it(`${loc}: ${scenario.label} lists the status reason but never promises a one-click cleanup`, () => {
        const card = JSON.parse(buildDismissReceiptCard({
          invokerOpenId: OWNER,
          closedSessionCount: 2,
          offers: [...scenario.offers],
          loc,
        }));
        // The body markdown is exactly the session-count sentence: no cleanup hint.
        expect(firstMarkdown(card)).toBe(t('cmd.dismiss.receipt_body_sessions', { count: '2' }, loc));
        expect(firstMarkdown(card)).not.toContain(t('cmd.dismiss.receipt_worktrees_kept', undefined, loc));
        // No cleanup button is rendered when no offer is ready.
        expect(card.body.elements.some((element: any) => element.tag === 'button')).toBe(false);
        // Positive control: the worktree list still renders the per-item reason
        // explaining why this worktree cannot be cleaned up right now.
        const list = card.body.elements.find((element: any) =>
          element.tag === 'markdown'
          && typeof element.content === 'string'
          && element.content.includes(t('cmd.dismiss.receipt_worktrees', undefined, loc)));
        expect(list).toBeTruthy();
        expect(list.content).toContain(t(scenario.statusKey, scenario.params, loc));
      });
    }
  }

  it('zh/en: a mixed card keeps the hint because at least one offer is ready', () => {
    for (const loc of LOCALES) {
      const card = JSON.parse(buildDismissReceiptCard({
        invokerOpenId: OWNER,
        closedSessionCount: 1,
        offers: [busyOffer, readyOffer],
        loc,
      }));
      expect(firstMarkdown(card)).toContain(t('cmd.dismiss.receipt_worktrees_kept', undefined, loc));
      expect(card.body.elements.some((element: any) => element.tag === 'button')).toBe(true);
    }
  });
});

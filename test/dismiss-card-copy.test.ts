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

/**
 * `/dismiss` 的确认卡、点击后的「已提交」卡，以及解散后的私聊回执卡。
 *
 * 确认按钮把 `confirmation_state` 原样带回，card-handler 再以
 * `/dismiss --confirm=<state>` 重入 handleCommand —— 校验、关会话、解散群只有一条路径。
 * 回执卡的清理按钮同理只带清理任务 id，删除走 `/cleanup-wt` 同一个 runWorktreeCleanupJob。
 */
import { t, type Locale } from '../../i18n/index.js';
import type { WorktreeSafetyStatus } from '../../services/git-worktree.js';
import type { WorktreeCleanupOffer, WorktreeCleanupRun } from '../../core/worktree-cleanup-run.js';
import { TABLE_AUTO_ROW_STYLE } from './table-style.js';

export const DISMISS_CONFIRM_ACTION = 'dismiss_confirm';

const card = (title: string, template: string, elements: unknown[]): Record<string, unknown> => ({
  schema: '2.0',
  config: { update_multi: true, wide_screen_mode: true },
  header: { title: { tag: 'plain_text', content: title }, template },
  body: { direction: 'vertical', elements },
});

/** 卡片表格一行：哪个 Bot、哪个会话（已由调用方渲染成纯文本）。 */
export interface DismissCardRow {
  bot: string;
  task: string;
}

/** 普通群没有会话群登记可移除，标题和步骤用 `group_*` 文案。 */
const dismissKey = (key: string, ordinaryGroup?: boolean) => `cmd.dismiss.${ordinaryGroup ? 'group_' : ''}${key}`;

export function buildDismissConfirmCard(args: {
  chatId: string;
  invokerOpenId: string;
  confirmationState: string;
  keepChatConfirmationState: string;
  rows: DismissCardRow[];
  ordinaryGroup?: boolean;
  loc: Locale;
}): string {
  const { loc, rows, ordinaryGroup } = args;
  const elements: unknown[] = [
    {
      tag: 'markdown',
      content: rows.length > 0
        ? t(dismissKey('card_steps', ordinaryGroup), { count: String(rows.length) }, loc)
        : t(dismissKey('card_steps_no_session', ordinaryGroup), undefined, loc),
    },
  ];
  if (rows.length > 0) {
    elements.push({
      tag: 'table',
      page_size: 10,
      ...TABLE_AUTO_ROW_STYLE,
      columns: [
        { name: 'bot', display_name: t('cmd.dismiss.col_bot', undefined, loc), data_type: 'text', width: '140px' },
        { name: 'task', display_name: t('cmd.dismiss.col_session', undefined, loc), data_type: 'text', width: 'auto' },
      ],
      rows,
    });
  }
  elements.push(
    { tag: 'hr' },
    { tag: 'markdown', content: t('cmd.dismiss.card_keep', undefined, loc) },
    { tag: 'markdown', content: `<font color='grey'>${t('cmd.dismiss.card_note', undefined, loc)}</font>` },
    { tag: 'markdown', content: t('cmd.dismiss.keep_chat_note', undefined, loc) },
    {
      tag: 'button',
      text: { tag: 'plain_text', content: t('cmd.dismiss.confirm_button', undefined, loc) },
      type: 'danger',
      behaviors: [{
        type: 'callback',
        value: {
          action: DISMISS_CONFIRM_ACTION,
          chat_id: args.chatId,
          invoker_open_id: args.invokerOpenId,
          confirmation_state: args.confirmationState,
          ...(ordinaryGroup ? { ordinary_group: true } : {}),
        },
      }],
    },
    {
      tag: 'button',
      text: { tag: 'plain_text', content: t('cmd.dismiss.keep_chat_button', undefined, loc) },
      type: 'default',
      behaviors: [{
        type: 'callback',
        value: {
          action: DISMISS_CONFIRM_ACTION,
          chat_id: args.chatId,
          invoker_open_id: args.invokerOpenId,
          confirmation_state: args.keepChatConfirmationState,
          keep_chat: true,
          ...(ordinaryGroup ? { ordinary_group: true } : {}),
        },
      }],
    },
  );
  return JSON.stringify(card(`⚠️ ${t(dismissKey('card_title', ordinaryGroup), undefined, loc)}`, 'red', elements));
}

/** 点击确认后原地替换：去掉按钮，防止重复点击，并说明结果会从哪里来。 */
export function buildDismissSubmittedCard(loc: Locale, ordinaryGroup = false, chatRetained = false): Record<string, unknown> {
  return card(
    `⏳ ${t(chatRetained ? 'cmd.dismiss.keep_receipt_title' : dismissKey('card_title', ordinaryGroup), undefined, loc)}`,
    'grey',
    [{ tag: 'markdown', content: t(chatRetained ? 'cmd.dismiss.keep_chat_submitted' : 'cmd.dismiss.submitted', undefined, loc) }],
  );
}

// ─── 解散后的私聊回执：可一键清理这些会话用过的 worktree ──────────────────────

export const DISMISS_CLEANUP_WT_ACTION = 'dismiss_cleanup_wt';

function safetyLine(safety: WorktreeSafetyStatus, loc: Locale): string {
  return [
    safety.uncommittedCount > 0
      ? t('cmd.close.worktree_check_uncommitted_warn', { n: String(safety.uncommittedCount) }, loc)
      : t('cmd.close.worktree_check_uncommitted_ok', undefined, loc),
    safety.ignoredCount > 0
      ? t('cmd.close.worktree_check_ignored_warn', { n: String(safety.ignoredCount) }, loc)
      : t('cmd.close.worktree_check_ignored_ok', undefined, loc),
    safety.ahead > 0
      ? t('cmd.close.worktree_check_ahead_warn', { n: String(safety.ahead) }, loc)
      : t('cmd.close.worktree_check_ahead_ok', undefined, loc),
  ].join('　');
}

/** 私聊回执（被解散的群收不到）：列出 worktree 与安全检查，按钮只带清理任务 id。 */
export function buildDismissReceiptCard(args: {
  offers: readonly WorktreeCleanupOffer[];
  closedSessionCount: number;
  invokerOpenId: string;
  ordinaryGroup?: boolean;
  /** Close-only mode keeps the Feishu chat and its message history. */
  chatRetained?: boolean;
  loc: Locale;
}): string {
  const { loc, offers, closedSessionCount } = args;
  const ready = offers.filter((o): o is Extract<WorktreeCleanupOffer, { status: 'ready' }> => o.status === 'ready');
  const body = args.chatRetained
    ? closedSessionCount > 0
      ? t('cmd.dismiss.keep_receipt_body_sessions', { count: String(closedSessionCount) }, loc)
      : t('cmd.dismiss.keep_receipt_body', undefined, loc)
    : closedSessionCount > 0
      ? t('cmd.dismiss.receipt_body_sessions', { count: String(closedSessionCount) }, loc)
      : t('cmd.dismiss.receipt_body', undefined, loc);
  // The one-click cleanup button is rendered only for `ready` offers below.
  // The action hint must make that promise only when at least one offer is
  // cleanable; busy/unchecked offers are still listed with their own reasons.
  const content = ready.length > 0
    ? `${body} ${t('cmd.dismiss.receipt_worktrees_kept', undefined, loc)}`
    : body;
  const elements: unknown[] = [{ tag: 'markdown', content }];
  if (offers.length > 0) {
    const lines = offers.map(o => o.status === 'ready'
      ? `\`${o.dir}\`\n${safetyLine(o.safety, loc)}`
      : o.status === 'busy'
        ? t('cmd.dismiss.receipt_busy', { path: o.dir, count: String(o.activeCount) }, loc)
        : t('cmd.dismiss.receipt_unchecked', { path: o.dir, error: o.error }, loc));
    elements.push(
      { tag: 'hr' },
      { tag: 'markdown', content: `**🗂️ ${t('cmd.dismiss.receipt_worktrees', undefined, loc)}**\n${lines.join('\n\n')}` },
    );
  }
  if (ready.length > 0) {
    const risky = ready.some(o => o.safety.dirty || o.safety.ahead > 0);
    elements.push(
      { tag: 'markdown', content: `<font color='grey'>${t('cmd.dismiss.receipt_effect', undefined, loc)}</font>` },
      {
        tag: 'button',
        text: { tag: 'plain_text', content: t('cmd.dismiss.cleanup_button', { count: String(ready.length) }, loc) },
        type: risky ? 'danger' : 'primary',
        behaviors: [{
          type: 'callback',
          value: {
            action: DISMISS_CLEANUP_WT_ACTION,
            job_ids: ready.map(o => o.jobId).join(','),
            invoker_open_id: args.invokerOpenId,
          },
        }],
      },
    );
  }
  const title = args.chatRetained
    ? t('cmd.dismiss.keep_receipt_title', undefined, loc)
    : t(dismissKey('receipt_title', args.ordinaryGroup), undefined, loc);
  return JSON.stringify(card(`✅ ${title}`, 'green', elements));
}

/** 点击清理后原地替换：去掉按钮，防止重复点击。 */
export function buildWorktreeCleanupRunningCard(loc: Locale): Record<string, unknown> {
  return card(`⏳ ${t('cmd.dismiss.cleanup_title', undefined, loc)}`, 'grey',
    [{ tag: 'markdown', content: t('cmd.dismiss.cleanup_running', undefined, loc) }]);
}

export function buildWorktreeCleanupResultCard(
  results: ReadonlyArray<{ id: string; run: WorktreeCleanupRun }>,
  loc: Locale,
  scrubError: (run: Extract<WorktreeCleanupRun, { error: string }>) => string = run => run.error,
): string {
  const lines = results.map(({ id, run }) => {
    switch (run.status) {
      case 'removed': return t('cmd.dismiss.cleanup_removed', { path: run.dir }, loc);
      case 'not_found': return t('cmd.dismiss.cleanup_gone', undefined, loc);
      case 'unreadable': return t('cmd.dismiss.cleanup_unreadable', { error: scrubError(run) }, loc);
      case 'identity_changed': return t('cmd.dismiss.cleanup_identity_changed', { path: run.dir }, loc);
      case 'busy': return t('cmd.dismiss.cleanup_busy', { path: run.dir, count: String(run.activeCount) }, loc);
      case 'changed': return t('cmd.dismiss.cleanup_changed', { path: run.dir }, loc);
      case 'failed': return t('cmd.dismiss.cleanup_failed', { path: run.dir, error: scrubError(run), id }, loc);
    }
  });
  const allRemoved = results.every(r => r.run.status === 'removed');
  return JSON.stringify(card(`🧹 ${t('cmd.dismiss.cleanup_title', undefined, loc)}`, allRemoved ? 'green' : 'orange',
    [{ tag: 'markdown', content: lines.join('\n') }]));
}

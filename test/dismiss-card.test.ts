/** `/dismiss` confirmation card: rendering, and the click that re-enters the typed confirm path. */
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});
const handleCommand = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../src/core/command-handler.js', () => ({ handleCommand }));
const h = vi.hoisted(() => ({
  run: vi.fn(),
  update: vi.fn(async () => {}),
  canOperate: vi.fn(() => true),
}));
vi.mock('../src/core/worktree-cleanup-run.js', async orig => ({
  ...await orig<typeof import('../src/core/worktree-cleanup-run.js')>(), runWorktreeCleanupJob: h.run,
}));
vi.mock('../src/im/lark/client.js', async importOriginal => ({ ...await importOriginal<object>(), updateMessage: h.update }));
vi.mock('../src/im/lark/event-dispatcher.js', async importOriginal => ({ ...await importOriginal<object>(), canOperate: h.canOperate }));

import { handleCardAction } from '../src/im/lark/card-handler.js';
import {
  buildDismissConfirmCard,
  buildDismissReceiptCard,
  buildWorktreeCleanupResultCard,
  DISMISS_CLEANUP_WT_ACTION,
  DISMISS_CONFIRM_ACTION,
} from '../src/im/lark/dismiss-card.js';
import type { WorktreeSafetyStatus } from '../src/services/git-worktree.js';
import { setHideLocalAddressesResolver } from '../src/im/lark/local-address-switch.js';
import { t } from '../src/i18n/index.js';

const APP = 'cli_dismiss';
const CHAT = 'oc_group';
const OWNER = 'ou_owner';
const STATE = 'b'.repeat(64);
const deps = { activeSessions: new Map(), sessionReply: vi.fn(async () => 'om_reply'), lastRepoScan: new Map() } as any;

function click(value: Record<string, unknown>, operator = OWNER) {
  return handleCardAction({
    operator: { open_id: operator },
    action: { value: { action: DISMISS_CONFIRM_ACTION, chat_id: CHAT, invoker_open_id: OWNER, confirmation_state: STATE, ...value } },
    context: { open_message_id: 'om_card', open_chat_id: CHAT },
  }, deps, APP);
}

beforeEach(() => { vi.clearAllMocks(); h.canOperate.mockReturnValue(true); });

const safety = (over: Partial<WorktreeSafetyStatus> = {}): WorktreeSafetyStatus => ({
  dirty: false, dirtyCount: 0, dirtyFiles: [], uncommittedCount: 0, uncommittedFiles: [],
  ignoredCount: 0, ignoredFiles: [], ahead: 0, unpushedCommits: [], fingerprint: 'fp', ...over,
});
const JOB_A = '0123456789abcdef';
const JOB_B = 'fedcba9876543210';

describe('buildDismissConfirmCard', () => {
  it('lists every session and carries two independently bound confirmations', () => {
    const card = JSON.parse(buildDismissConfirmCard({
      chatId: CHAT, invokerOpenId: OWNER, confirmationState: STATE, keepChatConfirmationState: 'c'.repeat(64), loc: 'zh',
      rows: [{ bot: 'Claude ·当前', task: '修 bug' }, { bot: 'Codex', task: '写测试' }],
    }));
    expect(card.header.template).toBe('red');
    const table = card.body.elements.find((e: any) => e.tag === 'table');
    expect(table.rows).toEqual([{ bot: 'Claude ·当前', task: '修 bug' }, { bot: 'Codex', task: '写测试' }]);
    const buttons = card.body.elements.filter((e: any) => e.tag === 'button');
    expect(buttons).toHaveLength(2);
    const button = buttons[0];
    expect(button.type).toBe('danger');
    expect(button.behaviors[0].value).toEqual({
      action: DISMISS_CONFIRM_ACTION, chat_id: CHAT, invoker_open_id: OWNER, confirmation_state: STATE,
    });
    const keepButton = buttons[1];
    expect(keepButton.type).toBe('default');
    expect(keepButton.behaviors[0].value).toEqual({
      action: DISMISS_CONFIRM_ACTION, chat_id: CHAT, invoker_open_id: OWNER,
      confirmation_state: 'c'.repeat(64), keep_chat: true,
    });
  });

  it('omits the table when no session is running', () => {
    const card = JSON.parse(buildDismissConfirmCard({ chatId: CHAT, invokerOpenId: OWNER, confirmationState: STATE, keepChatConfirmationState: 'c'.repeat(64), rows: [], loc: 'zh' }));
    expect(card.body.elements.some((e: any) => e.tag === 'table')).toBe(false);
    expect(card.body.elements.filter((e: any) => e.tag === 'button')).toHaveLength(2);
  });

  it('marks both callback actions as ordinary-group operations only for that group kind', () => {
    const build = (ordinaryGroup?: boolean) => JSON.parse(buildDismissConfirmCard({
      chatId: CHAT, invokerOpenId: OWNER, confirmationState: STATE, keepChatConfirmationState: 'c'.repeat(64), loc: 'zh', ordinaryGroup,
      rows: [{ bot: 'Claude', task: '修 bug' }],
    }));
    for (const card of [build(true), build()]) {
      expect(card.body.elements.some((e: any) => e.tag === 'table')).toBe(true);
      expect(card.body.elements.filter((e: any) => e.tag === 'button')).toHaveLength(2);
    }
    const ordinaryButtons = build(true).body.elements.filter((e: any) => e.tag === 'button');
    for (const button of ordinaryButtons) expect(button.behaviors[0].value.ordinary_group).toBe(true);
    const sessionButtons = build().body.elements.filter((e: any) => e.tag === 'button');
    for (const button of sessionButtons) expect(button.behaviors[0].value).not.toHaveProperty('ordinary_group');
  });
});

describe('dismiss_confirm card action', () => {
  it('swaps the card before running the typed confirm path after the ACK', async () => {
    const res: any = await click({});
    expect(handleCommand).not.toHaveBeenCalled();
    expect(res.card.type).toBe('raw');
    expect(JSON.stringify(res.card.data)).not.toContain(DISMISS_CONFIRM_ACTION);
    await res.afterAck();
    expect(handleCommand).toHaveBeenCalledWith('/dismiss', CHAT, expect.objectContaining({
      messageId: 'om_card', rootId: CHAT, chatId: CHAT, senderId: OWNER, senderType: 'user',
      content: `/dismiss --confirm=${STATE}`,
    }), expect.objectContaining({ activeSessions: deps.activeSessions, sessionReply: deps.sessionReply }), APP);
  });

  it('re-enters the same command path with the isolated keep-chat confirmation', async () => {
    const res: any = await click({ keep_chat: true, confirmation_state: 'c'.repeat(64) });
    expect(res.card.data.header.template).toBe('grey');
    expect(JSON.stringify(res.card.data)).not.toContain(DISMISS_CONFIRM_ACTION);
    expect(handleCommand).not.toHaveBeenCalled();
    await res.afterAck();
    expect(handleCommand).toHaveBeenCalledWith('/dismiss', CHAT, expect.objectContaining({
      senderId: OWNER, senderType: 'user', content: `/dismiss --keep-chat --confirm=${'c'.repeat(64)}`,
    }), expect.objectContaining({ activeSessions: deps.activeSessions, sessionReply: deps.sessionReply }), APP);
  });

  it.each([{}, { ordinary_group: true }, { keep_chat: true }])('swaps every confirmation variant to an inert pending card: %o', async value => {
    const res: any = await click(value);
    expect(res.card.data.header.template).toBe('grey');
    expect(res.card.data.body.elements.some((element: any) => element.tag === 'button')).toBe(false);
    expect(JSON.stringify(res.card.data)).not.toContain(DISMISS_CONFIRM_ACTION);
  });

  it('rejects anyone but the invoker without touching the card', async () => {
    const res: any = await click({}, 'ou_stranger');
    expect(res.toast.type).toBe('error');
    expect(res.card).toBeUndefined();
    expect(res.afterAck).toBeUndefined();
  });

  it.each([{ confirmation_state: 'nope' }, { chat_id: '' }])('rejects a malformed button value: %o', async value => {
    const res: any = await click(value);
    expect(res.toast.type).toBe('warning');
    expect(res.afterAck).toBeUndefined();
  });
});

describe('buildDismissReceiptCard', () => {
  it('lists each worktree with its safety checks and offers only the ready ones', () => {
    const card = JSON.parse(buildDismissReceiptCard({
      invokerOpenId: OWNER, loc: 'zh', closedSessionCount: 0,
      offers: [
        { dir: '/wt/a', status: 'ready', jobId: JOB_A, safety: safety({ dirty: true, uncommittedCount: 3 }) },
        { dir: '/wt/b', status: 'busy', activeCount: 1 },
        { dir: '/wt/c', status: 'unchecked', error: 'git status failed' },
      ],
    }));
    const text = JSON.stringify(card);
    expect(card.header.template).toBe('green');
    expect(text).toContain('/wt/a');
    expect(text).toContain('/wt/b');
    expect(text).toContain('/wt/c');
    expect(text).toContain('git status failed');
    const button = card.body.elements.find((e: any) => e.tag === 'button');
    expect(button.type).toBe('danger');
    expect(button.behaviors[0].value).toEqual({ action: DISMISS_CLEANUP_WT_ACTION, job_ids: JOB_A, invoker_open_id: OWNER });
  });
  it.each(['zh', 'en'] as const)('selects the retained-receipt variant without changing its cleanup action (%s)', loc => {
    const build = (chatRetained: boolean) => JSON.parse(buildDismissReceiptCard({
      invokerOpenId: OWNER, loc, closedSessionCount: 1, chatRetained,
      offers: [{ dir: '/wt/a', status: 'ready', jobId: JOB_A, safety: safety() }],
    }));
    const retained = build(true);
    const disbanded = build(false);
    expect(retained.header.template).toBe('green');
    expect(retained.header.title.content).not.toBe(disbanded.header.title.content);
    expect(retained.body.elements[0].content).not.toBe(disbanded.body.elements[0].content);
    const button = retained.body.elements.find((e: any) => e.tag === 'button');
    expect(button.behaviors[0].value).toEqual({ action: DISMISS_CLEANUP_WT_ACTION, job_ids: JOB_A, invoker_open_id: OWNER });
  });
  it('uses a non-danger button when every offered worktree is clean', () => {
    const card = JSON.parse(buildDismissReceiptCard({
      invokerOpenId: OWNER, loc: 'zh', closedSessionCount: 0,
      offers: [
        { dir: '/wt/a', status: 'ready', jobId: JOB_A, safety: safety() },
        { dir: '/wt/b', status: 'ready', jobId: JOB_B, safety: safety() },
      ],
    }));
    const button = card.body.elements.find((e: any) => e.tag === 'button');
    expect(button.type).toBe('primary');
    expect(button.behaviors[0].value.job_ids).toBe(`${JOB_A},${JOB_B}`);
  });
  it('has no button when nothing can be cleaned up', () => {
    for (const offers of [[], [{ dir: '/wt/b', status: 'busy' as const, activeCount: 1 }]]) {
      const card = JSON.parse(buildDismissReceiptCard({ invokerOpenId: OWNER, loc: 'zh', closedSessionCount: 0, offers }));
      expect(card.body.elements.some((e: any) => e.tag === 'button')).toBe(false);
    }
  });
});

describe('dismiss_cleanup_wt card action', () => {
  function cleanup(value: Record<string, unknown>, operator = OWNER) {
    return handleCardAction({
      operator: { open_id: operator },
      action: { value: { action: DISMISS_CLEANUP_WT_ACTION, job_ids: `${JOB_A},${JOB_B}`, invoker_open_id: OWNER, ...value } },
      context: { open_message_id: 'om_receipt' },
    }, deps, APP);
  }
  it('swaps the card, then runs every job and patches in the per-worktree result', async () => {
    h.run.mockImplementation(async (_app: string, id: string) => id === JOB_A
      ? { status: 'removed', dir: '/wt/a' }
      : { status: 'changed', dir: '/wt/b' });
    const res: any = await cleanup({});
    expect(h.run).not.toHaveBeenCalled();
    expect(JSON.stringify(res.card.data)).not.toContain(DISMISS_CLEANUP_WT_ACTION);
    await res.afterAck();
    expect(h.run.mock.calls).toEqual([[APP, JOB_A], [APP, JOB_B]]);
    const [app, messageId, body] = h.update.mock.calls[0] as unknown as [string, string, string];
    expect([app, messageId]).toEqual([APP, 'om_receipt']);
    expect(body).toContain('/wt/a');
    expect(body).toContain('/wt/b');
    expect(JSON.parse(body).header.template).toBe('orange');
  });
  it.each(['removed', 'busy', 'changed', 'identity_changed', 'failed', 'unreadable'] as const)(
    'redacts %s paths when updating a cleanup result with no recorded chat type', async status => {
      onTestFinished(setHideLocalAddressesResolver(() => true));
      const dir = status === 'unreadable' ? '/srv/cleanup/worktree-cleanup-jobs.json' : '/srv/work/Project PrivateSuffix';
      const run = status === 'unreadable'
        ? { status, error: `EACCES at '${dir}'` }
        : { status, dir, activeCount: 2, error: `EBUSY at ${dir}` };
      h.run.mockResolvedValue(run);
      const res = await cleanup({ job_ids: JOB_A });
      await res.afterAck();

      const [app, messageId, body] = h.update.mock.calls[0] as unknown as [string, string, string];
      expect([app, messageId]).toEqual([APP, 'om_receipt']);
      expect(body).not.toContain(dir);
      expect(body).not.toContain('PrivateSuffix');
      expect(body).toContain(t('card.local_address.internal_file', undefined, 'zh'));
    },
  );
  it.each([false, true])('formats cleanup result card diagnostic paths with path privacy %s', async enabled => {
    onTestFinished(setHideLocalAddressesResolver(() => enabled));
    const dir = '/srv/work/Project WorkSuffix';
    const store = '/srv/store/Private StoreSuffix/worktree-cleanup-jobs.json.lock';
    const main = '/srv/main/Main MainSuffix';
    const structured = '/srv/extra/Extra ErrorSuffix';
    h.run.mockResolvedValueOnce({ status: 'unreadable', error: `EACCES at ${store}`, errorPaths: [store] });
    h.run.mockResolvedValueOnce({ status: 'failed', dir, error: `EBUSY at ${main} and ${structured}`, errorPaths: [main, structured] });
    const response = await cleanup({});
    await response.afterAck();
    const [, , body] = h.update.mock.calls[0] as unknown as [string, string, string];
    for (const path of [dir, store, main, structured]) {
      if (enabled) {
        expect(body).not.toContain(path);
        expect(body).not.toContain(path.split(' ')[1]);
      } else expect(body).toContain(path);
    }
    expect(body).toContain('EACCES');
    expect(body).toContain('EBUSY');
    expect(body).toContain(JOB_B);
  });

  it('rejects anyone but the invoker, and an invoker who lost operator rights', async () => {
    expect(((await cleanup({}, 'ou_stranger')) as any).toast.type).toBe('error');
    h.canOperate.mockReturnValue(false);
    expect(((await cleanup({})) as any).toast.type).toBe('error');
    expect(h.run).not.toHaveBeenCalled();
  });
  it.each([{ job_ids: '' }, { job_ids: '../../etc' }, { job_ids: Array(21).fill(JOB_A).join(',') }])(
    'rejects a malformed job list: %o', async value => {
      const res: any = await cleanup(value);
      expect(res.toast.type).toBe('warning');
      expect(res.afterAck).toBeUndefined();
    });
});

describe('buildWorktreeCleanupResultCard', () => {
  it('points a failed removal at /cleanup-wt with its job id', () => {
    const body = buildWorktreeCleanupResultCard([{ id: JOB_A, run: { status: 'failed', dir: '/wt/a', error: 'EBUSY' } }], 'zh');
    expect(body).toContain('EBUSY');
    expect(body).toContain(`/cleanup-wt ${JOB_A}`);
  });
  it('is green only when every worktree was removed', () => {
    const body = buildWorktreeCleanupResultCard([{ id: JOB_A, run: { status: 'removed', dir: '/wt/a' } }], 'zh');
    expect(JSON.parse(body).header.template).toBe('green');
  });
});

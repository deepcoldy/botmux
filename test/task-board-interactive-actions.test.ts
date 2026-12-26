import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DecisionBoardService, type DecisionBoardServiceDeps } from '../src/core/decision-board/service.js';
import { handleDecisionCardAction, setDecisionCardService } from '../src/core/decision-board/card-action.js';
import type { StewardConfig } from '../src/core/decision-board/model.js';
import { draftAskKey } from '../src/core/decision-board/ask-key.js';
import { boardDraftContentFingerprint } from '../src/core/decision-board/fingerprint.js';
import {
  TASK_BOARD_ACTION_INTERACT,
  TASK_BOARD_CHOICE_FIELD,
  TASK_BOARD_CLOSE_REASON_FIELD,
  TASK_BOARD_QUERY_FIELD,
  TASK_BOARD_TEXT_FIELD,
} from '../src/core/decision-board/interactive-card.js';

const APP = 'cli_interactive';
let dir: string;
let service: DecisionBoardService;
let steward: StewardConfig;
let sent: Array<{ id: string; card: any }>;
let patches: Array<{ id: string; card: any }>;
let deliver: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'task-board-interactive-'));
  steward = { enabled: true, chatId: 'oc_owner', taskBoardCard: true, decisionCards: false };
  sent = [];
  patches = [];
  deliver = vi.fn(async () => ({ sessionId: 'steward-session' }));
  const deps: DecisionBoardServiceDeps = {
    dataDir: dir, larkAppId: () => APP, steward: () => steward, locale: () => 'zh', brand: () => 'feishu',
    dashboardOrigin: () => 'https://dash.example', ownerOpenId: () => 'ou_owner', ownerName: async () => 'Owner',
    timeZone: () => 'UTC', batchAttachmentsDir: () => dir, banner: () => '', deliver, log: () => {},
    cards: {
      sendCard: async (_chatId, json) => {
        const id = `om_${sent.length + 1}`;
        sent.push({ id, card: JSON.parse(json) });
        return id;
      },
      updateCard: async (id, json) => { patches.push({ id, card: JSON.parse(json) }); }, isCardGone: () => false,
    },
  };
  service = new DecisionBoardService(deps);
});
afterEach(() => { setDecisionCardService(undefined); service.close(); vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

function add(title: string, patch: Record<string, unknown> = {}) {
  return service.store().addItem(APP, { title, ...patch }, 's').item;
}
function nodes(value: any): any[] {
  if (!value || typeof value !== 'object') return [];
  return [value, ...Object.values(value).flatMap(nodes)];
}
function values(card: any, kind: string): any[] {
  return nodes(card).flatMap(node => (node.behaviors ?? []).map((behavior: any) => behavior.value))
    .filter(value => value?.kind === kind);
}
function currentCard(): any { return service.taskBoardCard!.render(undefined, 'om_1').card; }
function click(value: any, formValue: Record<string, unknown> = {}, operatorOpenId = 'ou_owner', messageId = 'om_1') {
  return service.cardClick({ operatorOpenId, operatorUnionId: 'union_owner', messageId, value, formValue });
}
function openDetail(seq: number, messageId = 'om_1') {
  let card = service.taskBoardCard!.render(undefined, messageId).card;
  if (values(card, 'back').length) card = click(values(card, 'back')[0], {}, 'ou_owner', messageId).card;
  if (values(card, 'search_clear').length) card = click(values(card, 'search_clear')[0], {}, 'ou_owner', messageId).card;
  const all = values(card, 'view').find(value => value.view === 'all');
  if (all) card = click(all, {}, 'ou_owner', messageId).card;
  for (let page = 1; page <= 100; page++) {
    const action = values(card, 'detail').find(value => value.seq === seq);
    if (action) return click(action, {}, 'ou_owner', messageId);
    const next = values(card, 'page').find(value => value.page > page);
    expect(next, `detail action for #${seq}`).toBeTruthy();
    card = click(next, {}, 'ou_owner', messageId).card;
  }
  throw new Error(`detail action for #${seq} not found`);
}

function makePeer(): DecisionBoardService {
  return new DecisionBoardService({
    dataDir: dir, larkAppId: () => APP, steward: () => steward, locale: () => 'zh', brand: () => 'feishu',
    dashboardOrigin: () => 'https://dash.example', ownerOpenId: () => 'ou_owner', ownerName: async () => 'Owner',
    timeZone: () => 'UTC', batchAttachmentsDir: () => dir, banner: () => '', deliver: vi.fn(async () => ({ sessionId: 'peer' })), log: () => {},
    cards: { sendCard: async () => 'om_peer_unused', updateCard: async () => {}, isCardGone: () => false },
  });
}

describe('interactive task board actions', () => {
  it('rejects non-owner navigation and writes without changing the rendered state', async () => {
    const item = add('Private decision', { state: 'decide', options: [{ key: 'A', label: 'Go' }] });
    await service.taskBoardCard!.refresh();
    const before = currentCard();
    const detail = values(before, 'detail')[0];
    expect(click(detail, {}, 'ou_other').toast).toMatchObject({ type: 'error' });
    expect(service.store().getItem(APP, item.seq)?.ownerSeenAt).toBeUndefined();
    const ownerDetail = openDetail(item.seq).card;
    const submit = values(ownerDetail, 'submit_item')[0];
    const denied = click(submit, { [TASK_BOARD_TEXT_FIELD]: 'must not submit' }, 'ou_other');
    expect(denied.toast).toMatchObject({ type: 'error' });
    expect(service.store().listBatches(APP)).toEqual([]);
    expect(service.store().getDraft(APP, item.seq, 'owner')).toBeUndefined();
    expect(currentCard()).toEqual(ownerDetail);
  });

  it('keeps view/page/query/sort across refresh, marks details seen, and falls back for a missing selection', async () => {
    for (let index = 1; index <= 8; index++) add(index === 1 ? 'Special review' : `Task ${index}`, { stage: index === 1 ? 'release' : 'work' });
    await service.taskBoardCard!.refresh();
    const detail = openDetail(1);
    expect(JSON.stringify(detail.card)).toContain('Special review');
    expect(service.store().getItem(APP, 1)?.ownerSeenAt).toBeGreaterThan(0);
    const back = click(values(detail.card, 'back')[0]);
    expect(values(back.card, 'detail')).toHaveLength(2); // detail was opened from page 2; Back preserves it

    const searched = click(values(back.card, 'search_toggle')[0]);
    const applied = click(values(searched.card, 'search')[0], { [TASK_BOARD_QUERY_FIELD]: 'release' });
    expect(values(applied.card, 'detail').map(value => value.seq)).toEqual([1]);
    expect(JSON.stringify(applied.card)).toContain('清除筛选');
    const cleared = click(values(applied.card, 'search_clear')[0]);
    const sorted = click(values(cleared.card, 'sort').find(value => value.sort === 'createdDesc'));
    const second = click(values(sorted.card, 'page')[0]);
    expect(JSON.stringify(second.card)).toContain('第 2 / 2 页');
    await service.taskBoardCard!.refresh();
    const afterRefresh = currentCard();
    expect(JSON.stringify(afterRefresh)).toContain('第 2 / 2 页');
    expect(JSON.stringify(afterRefresh)).toContain('按创建时间');

    // A stale in-memory selection can survive until the next refresh; rendering must recover without a blank detail.
    expect(service.taskBoardCard!.applyNavigation('om_1', { kind: 'detail', seq: 999 }, {})).toBe(true);
    const recovered = currentCard();
    expect(values(recovered, 'back')).toHaveLength(0);
    expect(values(recovered, 'detail').length).toBeGreaterThan(0);
  });

  it('keeps the Dashboard deep link on detail cards through production link deps', async () => {
    add('Dashboard link');
    await service.taskBoardCard!.refresh();
    const detail = openDetail(1).card;
    const openUrlBehaviors = nodes(detail)
      .filter((node: any) => node.tag === 'button')
      .flatMap((node: any) => (node.behaviors ?? []).filter((behavior: any) => behavior.type === 'open_url'));
    const dashboard = openUrlBehaviors.find((behavior: any) => behavior.default_url?.includes('/board/cli_interactive/1'));
    expect(dashboard).toMatchObject({ default_url: 'https://dash.example/board/cli_interactive/1' });
    expect(JSON.stringify(detail)).toContain('在 Dashboard 打开');
  });

  it('resets a reposted bottom card to the list while refresh retains detail', async () => {
    add('One');
    await service.taskBoardCard!.refresh();
    await openDetail(1);
    await service.taskBoardCard!.refresh();
    expect(values(currentCard(), 'back')).toHaveLength(1);
    const rec = service.store().getCard(APP, 0)!;
    await service.taskBoardCard!.bottom({ lastTurnAt: rec.createdAt + 1 });
    expect(sent).toHaveLength(2);
    expect(values(sent[1]!.card, 'back')).toHaveLength(0);
    expect(values(sent[1]!.card, 'detail')).toHaveLength(1);
    const oldView = values(sent[0]!.card, 'detail')[0];
    const seenAt = service.store().getItem(APP, 1)?.ownerSeenAt;
    const oldResult = click(oldView, {}, 'ou_owner', 'om_1');
    expect(oldResult.toast?.content).toContain('最新卡片');
    expect(service.store().getItem(APP, 1)?.ownerSeenAt).toBe(seenAt);
  });

  it('expires and evicts per-message views instead of retaining them forever', async () => {
    for (let index = 1; index <= 8; index++) add(`Task ${index}`);
    await service.taskBoardCard!.refresh();
    let clock = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    expect(service.taskBoardCard!.applyNavigation('om_ttl', { kind: 'page', page: 2 }, {})).toBe(true);
    expect(JSON.stringify(service.taskBoardCard!.render(undefined, 'om_ttl').card)).toContain('第 2 / 2 页');
    clock += 6 * 60 * 60_000 + 1;
    expect(JSON.stringify(service.taskBoardCard!.render(undefined, 'om_ttl').card)).toContain('第 1 / 2 页');

    clock = Date.parse('2026-12-27T12:00:00Z');
    for (let index = 0; index < 70; index++) {
      expect(service.taskBoardCard!.applyNavigation(`om_lru_${index}`, { kind: 'page', page: 2 }, {})).toBe(true);
    }
    // The oldest entry was evicted; a newly recreated view starts at page 1 rather than inheriting stale state.
    expect(JSON.stringify(service.taskBoardCard!.render(undefined, 'om_lru_0').card)).toContain('第 1 / 2 页');
    expect(JSON.stringify(service.taskBoardCard!.render(undefined, 'om_lru_69').card)).toContain('第 2 / 2 页');
  });

  it('batch-submits Dashboard drafts after ACK without exposing their content on the shared card', async () => {
    const decide = add('Choose release', { state: 'decide', options: [{ key: 'A', label: 'Go' }, { key: 'B', label: 'Wait' }] });
    const active = add('Supplement progress');
    const secrets = ['PRIVATE_DECISION_DRAFT', 'PRIVATE_PROGRESS_DRAFT'];
    service.putDraft(decide.seq, 'owner', { choice: 'A', text: secrets[0], fileIds: [], baseRev: decide.rev, askKey: draftAskKey(decide) });
    service.putDraft(active.seq, 'owner', { text: secrets[1], fileIds: [], baseRev: active.rev, askKey: draftAskKey(active) });
    await service.taskBoardCard!.refresh();

    const board = currentCard();
    expect(values(board, 'save_draft')).toHaveLength(0);
    expect(values(board, 'clear_draft')).toHaveLength(0);
    for (const secret of secrets) expect(JSON.stringify(board)).not.toContain(secret);
    const submit = values(board, 'submit_drafts')[0];
    expect(submit).toMatchObject({ nonce: expect.any(String), drafts: expect.any(String) });
    const submitted = click(submit);
    expect(deliver).not.toHaveBeenCalled();
    expect(service.store().listBatches(APP)).toHaveLength(1);
    expect(service.store().listBatches(APP)[0]).toMatchObject({ delivery: 'pending' });
    expect(service.store().batchDecisions(APP, 1).map(decision => decision.seq).sort()).toEqual([decide.seq, active.seq].sort());
    expect(service.store().listDrafts(APP, 'owner')).toEqual([]);
    for (const secret of secrets) expect(JSON.stringify(submitted.card)).not.toContain(secret);
    await submitted.deliver!();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(service.store().getBatch(APP, 1)?.delivery).toBe('delivered');

    // Retry the original callback after drafts were consumed: same nonce returns the original batch.
    const duplicate = click(submit);
    expect(duplicate.toast?.type).toBe('success');
    expect(service.store().listBatches(APP)).toHaveLength(1);
    await duplicate.deliver!();
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('keeps current and archived Dashboard drafts private and safely rejects legacy card editing', async () => {
    const item = add('Private draft', { state: 'decide', question: 'Old?', options: [{ key: 'A', label: 'Go' }] });
    const secret = 'CURRENT PRIVATE DRAFT';
    service.putDraft(item.seq, 'owner', { choice: 'A', text: secret, fileIds: [], baseRev: item.rev, askKey: draftAskKey(item) });
    await service.taskBoardCard!.refresh();
    const detail = openDetail(item.seq).card;
    expect(JSON.stringify(detail)).not.toContain(secret);
    expect(values(detail, 'save_draft')).toHaveLength(0);
    expect(values(detail, 'clear_draft')).toHaveLength(0);
    expect(values(detail, 'choose')).toHaveLength(0);
    expect(nodes(detail).find(node => node.tag === 'select_static')).not.toHaveProperty('initial_option');

    const before = service.store().getDraft(APP, item.seq, 'owner');
    const submit = values(detail, 'submit_item')[0];
    for (const kind of ['save_draft', 'choose']) {
      const legacySecret = `LEGACY_${kind}_PRIVATE`;
      const rejected = click({ ...submit, kind, choice: 'A', draftAsk: draftAskKey(item) }, { [TASK_BOARD_TEXT_FIELD]: legacySecret });
      expect(rejected.toast?.type).toBe('error');
      expect(JSON.stringify(rejected.card)).not.toContain(legacySecret);
      expect(service.store().getDraft(APP, item.seq, 'owner')).toEqual(before);
    }

    service.store().updateItem(APP, item.seq, { question: 'New?' }, 'steward');
    expect(JSON.stringify(service.store().events(APP, item.seq))).toContain(secret); // archived fixture exists
    const withArchivedDraft = currentCard();
    expect(JSON.stringify(withArchivedDraft)).not.toContain(secret);
    expect(JSON.stringify(withArchivedDraft)).toContain('New?');
  });

  it('supports immediate submit for more than six options and text-only active items with optimistic checks', async () => {
    const item = add('Many options', {
      state: 'decide', options: Array.from({ length: 7 }, (_, index) => ({ key: `A${index}`, label: `Option ${index}` })),
    });
    await service.taskBoardCard!.refresh();
    const detail = openDetail(item.seq).card;
    const submit = values(detail, 'submit_item')[0];
    const submitted = click(submit, { [TASK_BOARD_CHOICE_FIELD]: 'A6', [TASK_BOARD_TEXT_FIELD]: 'last option' });
    expect(submitted.toast?.type).toBe('success');
    expect(nodes(submitted.card).find(node => node.name === TASK_BOARD_TEXT_FIELD)).not.toHaveProperty('default_value');
    expect(nodes(submitted.card).find(node => node.tag === 'select_static')).not.toHaveProperty('initial_option');
    expect(values(submitted.card, 'submit_item')[0].nonce).not.toBe(submit.nonce);
    expect(deliver).not.toHaveBeenCalled();
    const decision = service.store().batchDecisions(APP, 1)[0]!;
    expect(decision).toMatchObject({ seq: item.seq, choice: 'A6', text: 'last option' });
    await submitted.deliver!();
    expect(deliver).toHaveBeenCalledTimes(1);
    click(submit, { [TASK_BOARD_CHOICE_FIELD]: 'A6', [TASK_BOARD_TEXT_FIELD]: 'last option' });
    expect(service.store().listBatches(APP)).toHaveLength(1);

    const active = add('Active instruction');
    const activeDetail = openDetail(active.seq).card;
    const activeSubmit = values(activeDetail, 'submit_item')[0];
    const stale = click({ ...activeSubmit, rev: active.rev - 1 }, { [TASK_BOARD_TEXT_FIELD]: 'stale' });
    expect(stale.toast?.type).toBe('error');
    expect(service.store().listBatches(APP)).toHaveLength(1);
    const accepted = click(activeSubmit, { [TASK_BOARD_TEXT_FIELD]: 'continue' });
    expect(accepted.toast?.type).toBe('success');
    expect(service.store().batchDecisions(APP, 2)[0]).toMatchObject({ seq: active.seq, text: 'continue' });
  });

  it('rejects stale submit ask/rev and unknown choices without consuming a Dashboard draft', async () => {
    const item = add('Changing question', { state: 'decide', question: 'Old?', options: [{ key: 'A', label: 'Go' }] });
    service.putDraft(item.seq, 'owner', { choice: 'A', text: 'original', fileIds: [], baseRev: item.rev, askKey: draftAskKey(item) });
    await service.taskBoardCard!.refresh();
    const first = openDetail(item.seq).card;
    const submit = values(first, 'submit_item')[0];
    const before = service.store().getDraft(APP, item.seq, 'owner')!;
    const badChoice = click(submit, { [TASK_BOARD_CHOICE_FIELD]: 'NO', [TASK_BOARD_TEXT_FIELD]: 'bad' });
    expect(badChoice.toast?.type).toBe('error');
    expect(service.store().getDraft(APP, item.seq, 'owner')).toEqual(before);
    expect(service.store().listBatches(APP)).toEqual([]);

    service.store().updateItem(APP, item.seq, { stage: 'new stage' });
    const staleRev = click(submit, { [TASK_BOARD_TEXT_FIELD]: 'wrong revision' });
    expect(staleRev.toast?.type).toBe('error');
    expect(service.store().getDraft(APP, item.seq, 'owner')).toEqual(before);

    service.store().updateItem(APP, item.seq, { question: 'New?' });
    const current = service.store().getItem(APP, item.seq)!;
    // Keep rev current so this specifically exercises the old askKey guard, not the revision guard.
    const stale = click({ ...submit, rev: current.rev }, { [TASK_BOARD_TEXT_FIELD]: 'stale decision' });
    expect(stale.toast?.type).toBe('error');
    expect(service.store().listBatches(APP)).toEqual([]);
    expect(JSON.stringify(service.store().detail(APP, item.seq)?.events)).toContain('original');
  });

  it('redelivers the visible failed batch only after ACK', async () => {
    const item = add('Draft');
    service.putDraft(item.seq, 'owner', { text: 'note', fileIds: [], baseRev: item.rev, askKey: draftAskKey(item) });
    await service.taskBoardCard!.refresh();
    const submitted = click(values(currentCard(), 'submit_drafts')[0]);
    deliver.mockRejectedValueOnce(new Error('offline'));
    await submitted.deliver!();
    expect(service.store().getBatch(APP, 1)?.delivery).toBe('failed');
    const retry = values(currentCard(), 'redeliver')[0];
    expect(retry.batchId).toBe(1);
    const retried = click(retry);
    expect(deliver).toHaveBeenCalledTimes(1);
    await retried.deliver!();
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(service.store().getBatch(APP, 1)?.delivery).toBe('delivered');
  });

  it('closes with a reason and cascades to children, with native-confirmed callbacks and no delivery', async () => {
    const parent = add('Parent');
    const child = add('Child', { parentSeq: parent.seq });
    await service.taskBoardCard!.refresh();
    const detail = openDetail(parent.seq).card;
    const opened = click(values(detail, 'close_toggle')[0]);
    const close = values(opened.card, 'close').find(value => value.closeChildren === true);
    expect(close).toBeTruthy();
    expect(click(close, { [TASK_BOARD_CLOSE_REASON_FIELD]: 'deny' }, 'ou_other').toast?.type).toBe('error');
    expect(service.store().getItem(APP, parent.seq)?.state).toBe('active');
    const lateChild = add('Added after confirmation', { parentSeq: parent.seq });
    const stale = click(close, { [TASK_BOARD_CLOSE_REASON_FIELD]: 'stale tree' });
    expect(stale.toast?.type).toBe('error');
    for (const item of [parent, child, lateChild]) expect(service.store().getItem(APP, item.seq)?.state).toBe('active');

    const currentClose = values(stale.card, 'close').find(value => value.closeChildren === true);
    expect(currentClose.closeTree).toMatch(/^[a-f0-9]{64}$/);
    expect(currentClose.closeTree).not.toBe(close.closeTree);
    const closed = click(currentClose, { [TASK_BOARD_CLOSE_REASON_FIELD]: 'No longer needed' });
    expect(closed.toast?.type).toBe('success');
    expect(service.store().getItem(APP, parent.seq)?.state).toBe('closed');
    expect(service.store().getItem(APP, child.seq)?.state).toBe('closed');
    expect(service.store().getItem(APP, lateChild.seq)?.state).toBe('closed');
    expect(JSON.stringify(service.store().detail(APP, parent.seq)?.events)).toContain('No longer needed');
    expect(deliver).not.toHaveBeenCalled();
    const duplicateClose = click(close, { [TASK_BOARD_CLOSE_REASON_FIELD]: 'duplicate' });
    expect(duplicateClose.toast?.type).toBe('error');
  });

  it('preserves Dashboard image attachments when batch-submitting from the card', async () => {
    const item = add('Image draft');
    const image = service.store().addFile(APP, { bytes: Buffer.from('fake-png'), mime: 'image/png', name: 'pixel.png', by: 'owner' });
    service.store().putDraft(APP, item.seq, 'owner', { text: 'original', fileIds: [image.id], baseRev: item.rev });
    await service.taskBoardCard!.refresh();
    const card = currentCard();
    expect(JSON.stringify(card)).not.toContain('original');
    const submitted = click(values(card, 'submit_drafts')[0]);
    expect(service.store().batchDecisions(APP, 1)[0]?.fileIds).toEqual([image.id]);
    await submitted.deliver!();
    expect(deliver.mock.calls[0]?.[0]?.attachments).toHaveLength(1);
  });

  it('hides draft-only archived attachments until a visible decision publishes them', async () => {
    const item = add('Private attachment', { state: 'decide', question: 'Old?', options: [{ key: 'A', label: 'Go' }] });
    const image = service.store().addFile(APP, {
      bytes: Buffer.from('private-image'), mime: 'image/png', name: 'UNSUBMITTED PRIVATE PLAN.png', by: 'owner',
    });
    service.putDraft(item.seq, 'owner', { text: 'PRIVATE ARCHIVED TEXT', fileIds: [image.id], baseRev: item.rev, askKey: draftAskKey(item) });
    service.store().updateItem(APP, item.seq, { question: 'New?' }, 'steward');
    await service.taskBoardCard!.refresh();
    const archived = openDetail(item.seq).card;
    expect(JSON.stringify(archived)).not.toContain('PRIVATE ARCHIVED TEXT');
    expect(JSON.stringify(archived)).not.toContain(image.name);
    expect(JSON.stringify(archived)).not.toContain(image.id);

    const current = service.store().getItem(APP, item.seq)!;
    service.putDraft(item.seq, 'owner', { text: 'visible submission', fileIds: [image.id], baseRev: current.rev, askKey: draftAskKey(current) });
    const submitted = click(values(currentCard(), 'submit_drafts')[0]);
    expect(service.store().batchDecisions(APP, 1)[0]?.fileIds).toEqual([image.id]);
    expect(JSON.stringify(submitted.card)).toContain(image.name);
    expect(JSON.stringify(submitted.card)).toContain(image.id);
  });

  it('restores validated UI context on another live replica and carries a subsequent write back', async () => {
    const item = add('Replica decision', { state: 'decide', options: [{ key: 'A', label: 'Go' }, { key: 'B', label: 'Wait' }] });
    await service.taskBoardCard!.refresh();
    const initial = currentCard();
    const detail = values(initial, 'detail').find(value => value.seq === item.seq);
    const peer = makePeer();
    try {
      const selected = peer.cardClick({ operatorOpenId: 'ou_owner', messageId: 'om_1', value: detail, formValue: {} });
      expect(selected.toast?.type).not.toBe('error');
      expect(values(selected.card, 'back')).toHaveLength(1);
      expect(nodes(selected.card).find(node => node.tag === 'select_static')?.options).toHaveLength(2);

      // The next callback can return to the first process: its newer revision replaces the older local list state.
      const submitted = click(values(selected.card, 'submit_item')[0], {
        [TASK_BOARD_CHOICE_FIELD]: 'B', [TASK_BOARD_TEXT_FIELD]: 'submitted after switching replica',
      });
      expect(submitted.toast?.type).toBe('success');
      expect(service.store().batchDecisions(APP, 1)[0]).toMatchObject({ seq: item.seq, choice: 'B', text: 'submitted after switching replica' });
      expect(nodes(submitted.card).find(node => node.name === TASK_BOARD_TEXT_FIELD)).not.toHaveProperty('default_value');
    } finally { peer.close(); }
  });

  it('rejects same-revision divergent replicas instead of interpreting one item with another item UI', async () => {
    const first = add('Replica item 1', { state: 'decide', options: [{ key: 'A', label: 'Go 1' }] });
    const second = add('Replica item 2', { state: 'decide', options: [{ key: 'A', label: 'Go 2' }] });
    await service.taskBoardCard!.refresh();
    const initial = currentCard();
    const peer = makePeer();
    try {
      // Both processes start from the same revision-0 list and independently create revision-1 detail snapshots.
      peer.taskBoardCard!.render(undefined, 'om_1');
      const a = click(values(initial, 'detail').find(value => value.seq === first.seq));
      const b = peer.cardClick({ operatorOpenId: 'ou_owner', messageId: 'om_1',
        value: values(initial, 'detail').find(value => value.seq === second.seq) });
      expect(values(a.card, 'back')).toHaveLength(1);
      expect(values(b.card, 'back')).toHaveLength(1);

      const navigation = values(b.card, 'close_toggle')[0];
      const conflict = click(navigation);
      expect(conflict.toast?.type).toBe('warning');
      expect(conflict.card).toBeUndefined();
      const submit = values(b.card, 'submit_item')[0];
      expect(click(submit, { [TASK_BOARD_TEXT_FIELD]: 'wrong item' }).toast?.type).toBe('warning');
      expect(service.store().listBatches(APP)).toEqual([]);
      expect(JSON.stringify(currentCard())).toContain('Replica item 1');

      // Refresh is the explicit convergence point: adopt the snapshot of the physical card being viewed.
      const recovered = click(values(b.card, 'refresh')[0]);
      expect(recovered.toast?.type).toBe('info');
      expect(JSON.stringify(recovered.card)).toContain('Replica item 2');
    } finally { peer.close(); }
  });

  it.each(['card', 'steward'] as const)('retired cards reject done and submit after %s is disabled', async mode => {
    const item = add('Disabled decision', { state: 'decide', options: [{ key: 'A', label: 'Go' }] });
    await service.taskBoardCard!.refresh();
    const detail = openDetail(item.seq).card;
    const submit = values(detail, 'submit_item')[0];
    const done = values(detail, 'task_done')[0];
    if (mode === 'card') steward.taskBoardCard = false;
    else steward.enabled = false;
    await service.taskBoardCard!.refresh();
    const doneResult = click(done);
    const submitResult = click(submit, { [TASK_BOARD_TEXT_FIELD]: 'must not submit' });
    expect(doneResult.toast?.type).toBe('warning');
    expect(submitResult.toast?.type).toBe('warning');
    expect(submitResult.deliver).toBeUndefined();
    expect(service.store().getItem(APP, item.seq)?.state).toBe('decide');
    expect(service.store().listBatches(APP)).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
  });

  it('keeps a failed callback PATCH pending and forces refresh despite the optimistic hash', async () => {
    add('Patch retry');
    await service.taskBoardCard!.refresh();
    setDecisionCardService(service);
    const action = values(currentCard(), 'detail')[0];
    const out = await handleDecisionCardAction({ operator: { open_id: 'ou_owner' }, action: { value: action },
      context: { open_message_id: 'om_1' } } as any, APP);
    expect(out.afterCardPatch).toBeTypeOf('function');
    expect(service.store().getCard(APP, 0)?.renderToken).toBeTruthy();
    await out.afterCardPatch(false); // event-dispatcher reports the real deferred PATCH failure
    expect(patches.map(patch => patch.id)).toEqual(['om_1']);
    expect(values(patches[0]!.card, 'back')).toHaveLength(1);
    expect(service.store().getCard(APP, 0)?.renderToken).toBeUndefined();
    await service.taskBoardCard!.refresh();
    expect(patches).toHaveLength(1);
  });

  it('rejects same-millisecond content changes using hashes checked again inside the submit transaction', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const item = add('Same millisecond');
    const askKey = draftAskKey(item);
    service.putDraft(item.seq, 'owner', { text: 'CONFIRMED', fileIds: [], baseRev: item.rev, askKey });
    const confirmed = service.store().getDraft(APP, item.seq, 'owner')!;
    const confirmedHash = boardDraftContentFingerprint(confirmed);
    await service.taskBoardCard!.refresh();
    const submit = values(currentCard(), 'submit_drafts')[0];
    service.putDraft(item.seq, 'owner', { text: 'CHANGED_AFTER_CONFIRM', fileIds: [], baseRev: item.rev, askKey });
    expect(service.store().getDraft(APP, item.seq, 'owner')?.updatedAt).toBe(confirmed.updatedAt);
    expect(click(submit).toast?.type).toBe('error');
    expect(service.store().listBatches(APP)).toEqual([]);
    expect(() => service.store().submit(APP, { author: 'owner', nonce: 'direct-content-check',
      items: [{ seq: item.seq, draftUpdatedAt: confirmed.updatedAt, contentHash: confirmedHash }] })).toThrow(/内容/);
    expect(service.store().listBatches(APP)).toEqual([]);
  });

  it('retires an exact duplicate nonce even after the item revision changes', async () => {
    const item = add('Edited after submit', { state: 'decide', options: [{ key: 'A', label: 'Go' }] });
    await service.taskBoardCard!.refresh();
    const detail = openDetail(item.seq).card;
    const submit = values(detail, 'submit_item')[0];
    click(submit, { [TASK_BOARD_TEXT_FIELD]: 'first' });
    service.store().updateItem(APP, item.seq, { stage: 'edited later' }, 'steward');
    const peer = makePeer();
    try {
      const duplicate = peer.cardClick({ operatorOpenId: 'ou_owner', messageId: 'om_1', value: submit,
        formValue: { [TASK_BOARD_TEXT_FIELD]: 'first' } });
      expect(duplicate.toast?.type).toBe('success');
      const next = values(duplicate.card, 'submit_item')[0];
      expect(next.rev).toBe(item.rev + 1);
      expect(next.nonce).not.toBe(submit.nonce);
      const second = peer.cardClick({ operatorOpenId: 'ou_owner', messageId: 'om_1', value: next,
        formValue: { [TASK_BOARD_TEXT_FIELD]: 'second after edit' } });
      expect(second.toast?.type).toBe('success');
      expect(service.store().listBatches(APP)).toHaveLength(2);
    } finally { peer.close(); }
  });

  it('refreshes the action nonce when a persisted submission key is reused for different content', async () => {
    const item = add('Changed duplicate content');
    await service.taskBoardCard!.refresh();
    const detail = openDetail(item.seq).card;
    const submit = values(detail, 'submit_item')[0];
    click(submit, { [TASK_BOARD_TEXT_FIELD]: 'first' });
    const peer = makePeer();
    try {
      const rejected = peer.cardClick({ operatorOpenId: 'ou_owner', messageId: 'om_1', value: submit,
        formValue: { [TASK_BOARD_TEXT_FIELD]: 'different under old key' } });
      expect(rejected.toast?.type).toBe('error');
      expect(service.store().listBatches(APP)).toHaveLength(1);
      const next = values(rejected.card, 'submit_item')[0];
      expect(next.nonce).not.toBe(submit.nonce);
      const second = peer.cardClick({ operatorOpenId: 'ou_owner', messageId: 'om_1', value: next,
        formValue: { [TASK_BOARD_TEXT_FIELD]: 'second with fresh key' } });
      expect(second.toast?.type).toBe('success');
      expect(service.store().listBatches(APP)).toHaveLength(2);
    } finally { peer.close(); }
  });

  it('retires a duplicate item nonce on a fresh replica while the first delivery is still in flight', async () => {
    const item = add('Long delivery', { state: 'decide', options: [{ key: 'A', label: 'Go' }, { key: 'B', label: 'Wait' }] });
    await service.taskBoardCard!.refresh();
    const detail = openDetail(item.seq).card;
    const submit = values(detail, 'submit_item')[0];
    let release!: (value: { sessionId: string }) => void;
    deliver.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const submitted = click(submit, { [TASK_BOARD_TEXT_FIELD]: 'first' });
    const inFlight = submitted.deliver!();
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    const peer = makePeer();
    try {
      const duplicate = peer.cardClick({ operatorOpenId: 'ou_owner', messageId: 'om_1', value: submit,
        formValue: { [TASK_BOARD_TEXT_FIELD]: 'first' } });
      expect(duplicate.toast?.type).toBe('success');
      expect(service.store().listBatches(APP)).toHaveLength(1);
      await duplicate.deliver!();
      expect(service.store().getBatch(APP, 1)).toMatchObject({ delivery: 'dispatched', attempts: 1 });
      const next = values(duplicate.card, 'submit_item')[0];
      expect(next.nonce).not.toBe(submit.nonce);
      expect(nodes(duplicate.card).find(node => node.name === TASK_BOARD_TEXT_FIELD)).not.toHaveProperty('default_value');

      const second = peer.cardClick({ operatorOpenId: 'ou_owner', messageId: 'om_1', value: next,
        formValue: { [TASK_BOARD_TEXT_FIELD]: 'SECOND_INSTRUCTION_WHILE_FIRST_IN_FLIGHT' } });
      expect(second.toast?.type).toBe('success');
      expect(service.store().listBatches(APP)).toHaveLength(2);
      expect(service.store().batchDecisions(APP, 2)[0]?.text).toBe('SECOND_INSTRUCTION_WHILE_FIRST_IN_FLIGHT');
    } finally {
      release({ sessionId: 'steward-session' });
      await inFlight;
      peer.close();
    }
  });

  it('retires a duplicate batch nonce without aliasing a later Dashboard draft', async () => {
    const item = add('Batch retry');
    service.putDraft(item.seq, 'owner', { text: 'FIRST_DRAFT', fileIds: [], baseRev: item.rev, askKey: draftAskKey(item) });
    await service.taskBoardCard!.refresh();
    const submit = values(currentCard(), 'submit_drafts')[0];
    let release!: (value: { sessionId: string }) => void;
    deliver.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const submitted = click(submit);
    const inFlight = submitted.deliver!();
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    const peer = makePeer();
    try {
      const current = service.store().getItem(APP, item.seq)!;
      service.putDraft(item.seq, 'owner', { text: 'NEW_DASHBOARD_DRAFT', fileIds: [], baseRev: current.rev, askKey: draftAskKey(current) });
      const duplicate = peer.cardClick({ operatorOpenId: 'ou_owner', messageId: 'om_1', value: submit, formValue: {} });
      expect(duplicate.toast?.type).toBe('success');
      expect(JSON.stringify(duplicate.card)).not.toContain('NEW_DASHBOARD_DRAFT');
      await duplicate.deliver!();
      expect(service.store().getBatch(APP, 1)).toMatchObject({ delivery: 'dispatched', attempts: 1 });
      const next = values(duplicate.card, 'submit_drafts')[0];
      expect(next.nonce).not.toBe(submit.nonce);

      const second = peer.cardClick({ operatorOpenId: 'ou_owner', messageId: 'om_1', value: next, formValue: {} });
      expect(second.toast?.type).toBe('success');
      expect(service.store().listBatches(APP)).toHaveLength(2);
      expect(service.store().batchDecisions(APP, 2)[0]?.text).toBe('NEW_DASHBOARD_DRAFT');
      expect(service.store().listDrafts(APP, 'owner')).toEqual([]);
    } finally {
      release({ sessionId: 'steward-session' });
      await inFlight;
      peer.close();
    }
  });

  it('drops a legacy detail form after its Dashboard draft was batch-submitted', async () => {
    const item = add('Legacy detail batch', { state: 'decide', options: [{ key: 'A', label: 'Go' }] });
    const secret = 'SEND_ONLY_ONCE';
    service.putDraft(item.seq, 'owner', { choice: 'A', text: secret, fileIds: [], baseRev: item.rev, askKey: draftAskKey(item) });
    await service.taskBoardCard!.refresh();
    const detail = openDetail(item.seq).card;
    const submit = values(detail, 'submit_drafts')[0];
    const tuple = JSON.parse(Buffer.from(submit.ui, 'base64url').toString('utf8'));
    const legacyUi = Buffer.from(JSON.stringify([
      ...tuple.slice(0, 7), 'A', secret, tuple[7], tuple[8],
    ])).toString('base64url');
    const submitted = click({ ...submit, ui: legacyUi });
    expect(submitted.toast?.type).toBe('success');
    expect(service.store().listDrafts(APP, 'owner')).toEqual([]);
    expect(JSON.stringify(submitted.card)).not.toContain(secret);
    expect(nodes(submitted.card).find(node => node.name === TASK_BOARD_TEXT_FIELD)).not.toHaveProperty('default_value');
    expect(nodes(submitted.card).find(node => node.tag === 'select_static')).not.toHaveProperty('initial_option');

    const emptySubmit = values(submitted.card, 'submit_item')[0];
    const rejected = click(emptySubmit);
    expect(rejected.toast?.type).toBe('error');
    expect(service.store().listBatches(APP)).toHaveLength(1);
  });

  it('uses the full unfinished subtree for list Done confirmation and cascade behavior', async () => {
    const root = add('root');
    const child = add('child', { parentSeq: root.seq });
    const grand = add('grand', { parentSeq: child.seq });
    await service.taskBoardCard!.refresh();
    const firstCard = currentCard();
    const firstDone = values(firstCard, 'task_done').find(value => value.seq === root.seq);
    expect(firstDone.cascade).toBe(true);
    const firstButton = nodes(firstCard).find(node => node.tag === 'button'
      && node.behaviors?.some((behavior: any) => behavior.value === firstDone));
    expect(firstButton?.confirm?.text?.content).toContain('2');
    click(firstDone);
    for (const item of [root, child, grand]) expect(service.store().getItem(APP, item.seq)?.state).toBe('done');

    const secondRoot = add('second root');
    const endedChild = add('ended child', { parentSeq: secondRoot.seq, state: 'done' });
    const openGrand = add('open grand', { parentSeq: endedChild.seq });
    const secondCard = currentCard();
    const secondDone = values(secondCard, 'task_done').find(value => value.seq === secondRoot.seq);
    expect(secondDone.cascade).toBe(true);
    const secondButton = nodes(secondCard).find(node => node.tag === 'button'
      && node.behaviors?.some((behavior: any) => behavior.value === secondDone));
    expect(secondButton?.confirm?.text?.content).toContain('1');
    click(secondDone);
    expect(service.store().getItem(APP, secondRoot.seq)?.state).toBe('done');
    expect(service.store().getItem(APP, openGrand.seq)?.state).toBe('done');
  });

  it('invalidates cascade Close when an ended descendant reopens after confirmation', async () => {
    const parent = add('Parent');
    const child = add('Child', { parentSeq: parent.seq });
    const doneChild = add('Done child', { parentSeq: parent.seq, state: 'done' });
    await service.taskBoardCard!.refresh();
    const detail = openDetail(parent.seq).card;
    const opened = click(values(detail, 'close_toggle')[0]).card;
    const close = values(opened, 'close').find(value => value.closeChildren === true);
    service.store().updateItem(APP, doneChild.seq, { state: 'active' }, 'steward');

    const stale = click(close);
    expect(stale.toast?.type).toBe('error');
    for (const item of [parent, child, doneChild]) expect(service.store().getItem(APP, item.seq)?.state).toBe('active');
    const currentClose = values(stale.card, 'close').find(value => value.closeChildren === true);
    expect(currentClose.closeTree).not.toBe(close.closeTree);
    const closed = click(currentClose);
    expect(closed.toast?.type).toBe('success');
    for (const item of [parent, child, doneChild]) expect(service.store().getItem(APP, item.seq)?.state).toBe('closed');
  });

  it('keeps accept completion on the legacy task_done protocol without creating a batch', async () => {
    const item = add('Accept release', { state: 'accept' });
    await service.taskBoardCard!.refresh();
    const detail = openDetail(item.seq).card;
    const done = values(detail, 'task_done')[0];
    expect(done).toMatchObject({ action: 'board_card_task_done', kind: 'task_done', seq: item.seq });
    const result = click(done);
    expect(service.store().getItem(APP, item.seq)?.state).toBe('done');
    expect(service.store().listBatches(APP)).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
    expect(JSON.stringify(result.card)).toContain('已完成');
  });
});

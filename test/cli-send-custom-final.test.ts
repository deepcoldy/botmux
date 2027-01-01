import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import { SkillFeedbackStore } from '../src/services/skill-feedback-store.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import { handleSkillFeedbackCardAction } from '../src/im/lark/skill-feedback-card.js';
import { buildTurnTerminalFooterPatch } from '../src/im/lark/card-builder.js';
import { customFinalCardError } from '../src/im/lark/final-card-sections.js';
import { buildDiffCard, parseUnifiedDiff } from '../src/im/lark/md-card.js';
import { extractCardContent } from '../src/im/lark/message-parser.js';
import { createCompletionProposalStore, normalizeCompletionProposalInput } from '../src/core/completion-proposal.js';

const fixture = fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url));
const key = { larkAppId: 'cli_test', sessionId: 'sid_custom_final', turnId: 'om_turn' };
const presentation = { showProcess: true, showToolResults: true, canStop: true };
const customCard = {
  schema: '2.0', config: { width_mode: 'fill', update_multi: true },
  header: { template: 'blue', title: { tag: 'plain_text', content: 'Review summary' } },
  body: { direction: 'vertical', padding: '16px', elements: [
    { tag: 'column_set', columns: [{ tag: 'column', width: 'weighted', weight: 1, elements: [
      { tag: 'markdown', content: '**Review complete**: two suggestions.' },
    ] }] },
    { tag: 'collapsible_panel', expanded: true,
      header: { title: { tag: 'plain_text', content: 'Suggestions' } },
      elements: [{ tag: 'markdown', content: 'Add boundary tests.' }] },
    { tag: 'button', text: { tag: 'plain_text', content: 'Details' },
      behaviors: [{ type: 'open_url', default_url: 'https://example.com/design' }] },
  ] },
};
function captured(stdout: unknown): any[] {
  return String(stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
    .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)));
}
function setup(cliId = 'codex', feedback = true, scope = 'thread', chatType = 'group', requesterMismatch = false,
  row: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'botmux-custom-final-'));
  const dataDir = join(root, 'data');
  mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
  writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
    sessionId: key.sessionId, turnId: key.turnId,
  }));
  writeFileSync(join(root, 'bots.json'), JSON.stringify([{
    larkAppId: key.larkAppId, larkAppSecret: 'test-secret', cliId, replyCardMode: 'unified',
    brandLabel: 'Example assistant', feedback: { enabled: feedback, audience: 'requester' },
  }]));
  seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
    sessionId: key.sessionId, status: 'active', cliId, cliSessionId: 'native_custom',
    larkAppId: key.larkAppId, chatId: 'oc_test', rootMessageId: 'om_root', scope, chatType,
    workingDir: root,
    ...(requesterMismatch ? {
      backendType: 'tmux', ownerOpenId: 'ou_owner', lastCallerOpenId: 'ou_latest_c',
      quoteTargetId: 'om_latest_c', quoteTargetSenderOpenId: 'ou_latest_c', replyTargets: {},
      turnReplyContexts: { [key.turnId]: {
        requesterOpenId: 'ou_requester_a', requesterIsBot: false,
        quoteTargetId: 'om_quoted_b', replyTargetSenderOpenId: 'ou_quoted_b', replyTargetSenderIsBot: false,
      } },
    } : {
      ownerOpenId: 'ou_requester', lastCallerOpenId: 'ou_requester',
      replyTargets: { [key.turnId]: { updatedAt: new Date().toISOString(), senderOpenId: 'ou_requester',
        participants: [{ openId: 'ou_requester', isBot: false }] } },
      turnReplyContexts: { [key.turnId]: { replyTargetSenderOpenId: 'ou_requester', replyTargetSenderIsBot: false } },
    }),
    ...row,
  } });
  const run = (card: unknown = customCard, kind = 'final', args: string[] = [],
    options: { cardFile?: boolean; hostRelay?: boolean; bareDefault?: boolean; standard?: boolean } = {}) => {
    const cardPath = join(root, 'custom-input.json');
    if (options.cardFile) writeFileSync(cardPath, JSON.stringify(card));
    const input = options.standard ? [] : options.cardFile ? ['--card-file', cardPath] : ['--card-json', JSON.stringify(card)];
    return spawnSyncTsScript(fixture,
    ['send', ...input, '--response-kind', kind, ...(options.bareDefault || args.includes('--no-mention') ? [] : ['--mention-back']), ...args], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
        BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId,
        BOTMUX_HOST_RELAY_AUTHORIZED: options.hostRelay ? '1' : '' },
      encoding: 'utf8', timeout: 30_000,
    });
  };
  return { root, dataDir, run };
}

describe('custom schema-2 final uses the canonical reply lifecycle', () => {
  it.each([
    { cliId: 'codex', feedback: true, reserved: false, scope: 'thread', chatType: 'group' },
    { cliId: 'claude-code', feedback: false, reserved: false, scope: 'chat', chatType: 'group' },
    { cliId: 'codex', feedback: true, reserved: true, scope: 'thread', chatType: 'group' },
    { cliId: 'claude-code', feedback: false, reserved: true, scope: 'chat', chatType: 'group' },
    { cliId: 'codex', feedback: true, reserved: true, scope: 'chat', chatType: 'p2p' },
  ])('$cliId feedback=$feedback reserved=$reserved $scope/$chatType', async ({ cliId, feedback, reserved, scope, chatType }) => {
    const { root, dataDir, run } = setup(cliId, feedback, scope, chatType);
    let feedbackStore: SkillFeedbackStore | undefined;
    try {
      const replyStore = new TurnReplyCardStore(dataDir);
      const send = vi.fn(async () => 'om_original_card');
      const patch = vi.fn(async () => {});
      const io = { send, patch, beforeEffect: () => {}, isWithdrawn: () => false,
        render: (record: Parameters<typeof buildTurnReplyCard>[0]) => buildTurnReplyCard(record, presentation) };
      if (reserved) {
        await replyStore.prepare(key, { mode: 'unified', chatId: 'oc_test', rootId: 'om_root' });
        await replyStore.update(key, { kind: 'start' }, io);
      }
      const first = run();
      expect(first.status, String(first.stderr)).toBe(0);
      const requests = captured(first.stdout);
      expect(requests).toHaveLength(1);
      expect(requests[0].method).toBe(reserved ? 'PATCH' : 'POST');
      const card = JSON.parse(requests[0].body.content);
      expect(card.header).toEqual(customCard.header);
      expect(card.config).toMatchObject(customCard.config);
      expect(card.body.padding).toBe('16px');
      for (const element of customCard.body.elements) expect(card.body.elements).toContainEqual(element);
      expect(requests[0].body.content.match(/"element_id":"botmux_reply_footer"/g)).toHaveLength(1);
      expect(requests[0].body.content).toContain('Example assistant');
      expect((requests[0].body.content.match(/<at id=ou_requester>/g) ?? []).length).toBe(1);
      expect(buildTurnTerminalFooterPatch(requests[0].body.content, 'completed', 'zh')?.content).toContain('本轮已结束');
      const id = reserved ? 'om_original_card' : 'om_separate_message';
      feedbackStore = await SkillFeedbackStore.open(dataDir);
      const delivery = feedbackStore.findDeliveryByPlatformMessage('lark', key.larkAppId, id)!;
      expect(delivery).toMatchObject({ cardMode: feedback ? 'feedback' : 'card', status: 'delivered' });
      expect(!!delivery.policy).toBe(feedback);
      expect(!!delivery.baseCard).toBe(feedback);
      // Answers are not written to the feedback template. Its policy/control
      // still enables a callback to reconstruct from the delivered custom card.
      expect(JSON.stringify(delivery.baseCard ?? {})).not.toContain('two suggestions');
      if (reserved) {
        expect(replyStore.read(key)).toMatchObject({ messageId: id, finalDelivered: true });
        await replyStore.update(key, { kind: 'terminal', phase: 'completed', durationMs: 1200 }, io);
        expect(send).toHaveBeenCalledTimes(1); // terminal only patches the same card
        expect(replyStore.read(key)?.lastCard).not.toContain('本轮没有提供最终答复');
        expect(JSON.parse(replyStore.read(key)!.lastCard!).header).toEqual(customCard.header);
      }
      const finalCard = reserved ? JSON.parse(replyStore.read(key)!.lastCard!) : card;
      expect(JSON.stringify(finalCard).includes('feedback_submit')).toBe(feedback);
      feedbackStore.recordTurnTerminal({ botAppId: key.larkAppId, sessionId: key.sessionId, turnId: key.turnId,
        status: 'completed', completedAt: new Date().toISOString(), durationMs: 1200 });
      expect(feedbackStore.listTurnCompletionEvents()).toHaveLength(1);
      if (feedback) {
        const callback = await handleSkillFeedbackCardAction({ context: { open_message_id: id },
          operator: { open_id: 'ou_requester', union_id: 'on_requester' }, action: { value: { action: 'feedback_submit', result: 'conclusive_usable' } },
        } as any, key.larkAppId, { store: feedbackStore, loadBaseCard: async () => finalCard });
        expect(callback.card?.data.header).toEqual(customCard.header);
        expect(JSON.stringify(callback.card?.data)).toContain('two suggestions');
      }
      const again = run();
      expect(again.status, String(again.stderr)).toBe(0);
      expect(captured(again.stdout)).toHaveLength(0);
      expect(String(again.stdout)).toContain('"replayed":true');
      if (cliId === 'codex' && scope === 'thread') {
        const changed = run({ ...customCard, header: { ...customCard.header, template: 'red' } });
        expect(changed.status).not.toBe(0);
        expect(captured(changed.stdout)).toHaveLength(0);
        const progress = run(customCard, 'progress');
        expect(progress.status).not.toBe(0);
        expect(captured(progress.stdout)).toHaveLength(0);
      }
      const markers = readFileSync(join(dataDir, 'turn-sends', `${key.sessionId}.jsonl`), 'utf8').trim().split('\n').map(s => JSON.parse(s));
      expect(markers[0]).toMatchObject({ terminalCarrier: 'standard_reply_card' });
      expect(markers[0].previewText).toContain('two suggestions');
    } finally { feedbackStore?.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it.each([
    { name: 'reserved footer', card: { ...customCard, body: { elements: [{ tag: 'markdown', element_id: 'botmux_reply_footer', content: 'fake' }] } }, args: [] },
    { name: 'callback', card: { ...customCard, body: { elements: [{ tag: 'button', text: { tag: 'plain_text', content: 'fake' }, behaviors: [{ type: 'callback', value: { action: 'feedback_submit' } }] }] } }, args: [] },
  ])('rejects $name without a send', ({ card, args }) => {
    const { root, run } = setup();
    try {
      const result = run(card, 'final', args);
      expect(result.status).not.toBe(0);
      expect(captured(result.stdout)).toHaveLength(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([
    { cliId: 'codex', scope: 'thread', hostRelay: false },
    { cliId: 'codex', scope: 'thread', hostRelay: true },
    { cliId: 'claude-code', scope: 'chat', hostRelay: false },
    { cliId: 'claude-code', scope: 'chat', hostRelay: true },
  ])('rejects caller host IDs with $cliId/$scope hostRelay=$hostRelay', ({ cliId, scope, hostRelay }) => {
    const options = { cardFile: true, hostRelay };
    // Full botmux_* prefix variants are exhaustively checked in customFinalCardError unit test below;
    // exercise one representative reserved ID plus a valid generated diff card per CLI/scope/relay path.
    {
      const { root, run } = setup(cliId, true, scope);
      try {
        const result = run({ ...customCard, body: { elements: [
          { tag: 'markdown', text_size: 'heading-2', element_id: 'botmux_md_h1_1', content: 'Caller heading' },
        ] } }, 'final', [], options);
        expect(result.status, String(result.stderr)).toBe(2);
        expect(String(result.stderr)).toContain('不能占用 botmux_');
        expect(captured(result.stdout)).toHaveLength(0);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
    // A real generated diff card verifies that the same file/host context can
    // send successfully; rejection above must come from the reserved-ID gate.
    const { root, run } = setup(cliId, true, scope);
    try {
      const card = buildDiffCard(parseUnifiedDiff('--- a/spec.md\n+++ b/spec.md\n@@ -1 +1 @@\n-old\n+new\n'), {
        summary: '# Summary\n\n## Details\n\nDocument changed.',
      }).card;
      const result = run(card, 'final', [], options);
      expect(result.status, String(result.stderr)).toBe(0);
      const requests = captured(result.stdout);
      expect(requests).toHaveLength(1);
      const sent = JSON.parse(requests[0].body.content);
      expect(sent.body.elements).toContainEqual({ tag: 'markdown', text_size: 'heading-2', content: 'Summary' });
      expect(requests[0].body.content).not.toContain('botmux_md_h');
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);

  it('rejects a valid completion proposal at the custom-card mutual exclusion gate', () => {
    const { root, run } = setup();
    try {
      const proposal = { title: 'Next step', body: 'Add more boundary tests.',
        acceptLabel: 'Continue', dismissLabel: 'Not now' };
      const path = join(root, 'proposal.json');
      writeFileSync(path, JSON.stringify(proposal));
      // An absent or invalid file would fail independently of the mutual
      // exclusion gate and let removal of customCardRequested go undetected.
      expect(normalizeCompletionProposalInput(JSON.parse(readFileSync(path, 'utf8')))).toEqual(proposal);
      const result = run(customCard, 'final', ['--completion-proposal-file', path]);
      expect(result.status, String(result.stderr)).toBe(2);
      expect(String(result.stderr)).toContain('Completion Proposal 仅支持当前会话内的标准 final 卡');
      expect(captured(result.stdout)).toHaveLength(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('retains ordinary custom progress without host final chrome', () => {
    const { root, run } = setup();
    try {
      const result = run(customCard, 'progress');
      expect(result.status, String(result.stderr)).toBe(0);
      const requests = captured(result.stdout);
      expect(requests).toHaveLength(1);
      expect(requests[0].body.content).not.toContain('Example assistant');
      expect(requests[0].body.content).not.toContain('feedback_submit');
      expect(JSON.parse(requests[0].body.content).header).toEqual(customCard.header);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('supports --no-mention without dropping final chrome', () => {
    const { root, run } = setup();
    try {
      const result = run(customCard, 'final', ['--no-mention']);
      expect(result.status, String(result.stderr)).toBe(0);
      const requests = captured(result.stdout);
      expect(requests).toHaveLength(1);
      expect(requests[0].body.content).not.toContain('<at');
      expect(requests[0].body.content).toContain('Example assistant');
      expect(requests[0].body.content).toContain('feedback_submit');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([
    { name: 'body markdown', extracted: true, card: { ...customCard, body: { elements: [
      { tag: 'markdown', content: 'For <at id=ou_other></at>' },
    ] } } },
    { name: 'collapsible panel title', extracted: false, card: { ...customCard, body: { elements: [
      { tag: 'collapsible_panel', expanded: true,
        header: { title: { tag: 'markdown', content: 'For <at id=ou_other></at>' } },
        elements: [{ tag: 'markdown', content: 'Add boundary tests.' }] },
    ] } } },
    { name: 'card subtitle', extracted: false, card: { ...customCard, header: { ...customCard.header,
      subtitle: { tag: 'plain_text', content: 'For <at id=ou_other></at>' },
    } } },
  ])('does not swallow native notifications in $name by patching a running card', async ({ card, extracted }) => {
    const { root, dataDir, run } = setup();
    try {
      // Header-only mentions are absent from extracted text: they specifically
      // exercise the whole-card payload gate, not the pre-existing text gate.
      expect(extractCardContent(JSON.stringify(card)).includes('<at')).toBe(extracted);
      const store = new TurnReplyCardStore(dataDir);
      const io = { send: async () => 'om_original_card', patch: async () => {}, beforeEffect: () => {}, isWithdrawn: () => false,
        render: (record: Parameters<typeof buildTurnReplyCard>[0]) => buildTurnReplyCard(record, presentation) };
      await store.prepare(key, { mode: 'unified', chatId: 'oc_test', rootId: 'om_root' });
      await store.update(key, { kind: 'start' }, io);
      const result = run(card);
      expect(result.status, String(result.stderr)).toBe(0);
      const requests = captured(result.stdout);
      expect(requests).toHaveLength(1);
      expect(requests[0].method).toBe('POST');
      expect(requests[0].body.content).toContain('<at id=ou_other>');
      expect(store.read(key)?.messageId).toBe('om_original_card');
      expect(store.read(key)?.finalDelivered).not.toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([
    { input: 'false', updateMulti: false, reserved: false },
    { input: 'omitted', updateMulti: undefined, reserved: false },
    { input: 'false', updateMulti: false, reserved: true },
    { input: 'omitted', updateMulti: undefined, reserved: true },
  ])('forces update_multi when input is $input and reserved=$reserved', async ({ updateMulti, reserved }) => {
    const { root, dataDir, run } = setup();
    try {
      const store = new TurnReplyCardStore(dataDir);
      const io = { send: async () => 'om_original_card', patch: async () => {}, beforeEffect: () => {}, isWithdrawn: () => false,
        render: (record: Parameters<typeof buildTurnReplyCard>[0]) => buildTurnReplyCard(record, presentation) };
      if (reserved) {
        await store.prepare(key, { mode: 'unified', chatId: 'oc_test', rootId: 'om_root' });
        await store.update(key, { kind: 'start' }, io);
      }
      const result = run({ ...customCard, config: {
        width_mode: 'fill', ...(updateMulti === undefined ? {} : { update_multi: updateMulti }),
      } });
      expect(result.status, String(result.stderr)).toBe(0);
      const requests = captured(result.stdout);
      expect(requests).toHaveLength(1);
      expect(requests[0].method).toBe(reserved ? 'PATCH' : 'POST');
      const deliveredCard = JSON.parse(requests[0].body.content);
      expect(deliveredCard.config).toMatchObject({ width_mode: 'fill', update_multi: true });
      if (reserved) {
        expect(store.read(key)).toMatchObject({ messageId: 'om_original_card', finalDelivered: true });
        // Unified cards reveal feedback only when the turn reaches terminal.
        await store.update(key, { kind: 'terminal', phase: 'completed', durationMs: 1200 }, io);
        expect(JSON.parse(store.read(key)!.lastCard!).config.update_multi).toBe(true);
      }
      expect(reserved ? store.read(key)!.lastCard! : requests[0].body.content).toContain('feedback_submit');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([
    { name: 'schema 1', card: { elements: [{ tag: 'markdown', content: 'legacy' }] }, args: [],
      error: '自定义 final 卡片必须是 schema 2.0 且包含 body.elements' },
    { name: 'top-level', card: customCard, args: ['--top-level'],
      error: '自定义 final 卡片仅支持当前会话内回复' },
    { name: 'cross-chat', card: customCard, args: ['--chat-id', 'oc_elsewhere'],
      error: '自定义 final 卡片仅支持当前会话内回复' },
    { name: 'into another topic', card: customCard, args: ['--into', 'om_elsewhere'],
      error: '自定义 final 卡片仅支持当前会话内回复' },
  ])('rejects $name at the custom-final boundary when feedback is disabled', ({ card, args, error }) => {
    const { root, run } = setup('codex', false);
    try {
      // With feedback disabled no feedback-specific guard can mask a missing
      // custom-final destination check. Assert its diagnostic as well as no IO.
      const result = run(card, 'final', args);
      expect(result.status, String(result.stderr)).toBe(2);
      expect(String(result.stderr)).toContain(error);
      expect(captured(result.stdout)).toHaveLength(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('rejects all reserved botmux_* host IDs (top-level and nested) while accepting caller layout IDs', () => {
    expect(customFinalCardError(customCard)).toBeUndefined();
    for (const elementId of [
      'botmux_md_h1_1', 'botmux_md_h2_2', 'botmux_feedback', 'botmux_reply_footer',
      'botmux_completion_proposal', 'botmux_md_h9_1', 'botmux_md_h3_1', 'botmux_md_h1_', 'botmux_md_h1_1x',
    ]) {
      expect(customFinalCardError({ ...customCard, body: { elements: [
        { tag: 'markdown', text_size: 'heading-2', element_id: elementId, content: 'Caller heading' },
      ] } }), elementId).toContain('不能占用 botmux_');
    }
    expect(customFinalCardError({ ...customCard, body: { elements: [
      { tag: 'column_set', columns: [{ tag: 'column', elements: [{ tag: 'markdown', element_id: 'botmux_feedback' }] }] },
    ] } })).toContain('botmux_');
  });

  it('binds default-final feedback to the exact requester instead of the quoted author', async () => {
    const { root, dataDir, run } = setup('codex', true, 'chat', 'group', true);
    let feedbackStore: SkillFeedbackStore | undefined;
    try {
      const result = run(customCard, 'final', [], { bareDefault: true });
      expect(result.status, String(result.stderr)).toBe(0);
      const requests = captured(result.stdout);
      expect(requests).toHaveLength(1);
      const cardJson = requests[0].body.content as string;
      expect(cardJson).toContain('<at id=ou_requester_a>');
      expect(cardJson).not.toContain('<at id=ou_quoted_b>');
      feedbackStore = await SkillFeedbackStore.open(dataDir);
      const delivery = feedbackStore.findDeliveryByPlatformMessage('lark', key.larkAppId, 'om_separate_message');
      expect(delivery?.requesterSubjectId).toBe('ou_requester_a');
      const callbackFor = (openId: string, unionId: string) => handleSkillFeedbackCardAction({
        context: { open_message_id: 'om_separate_message' }, operator: { open_id: openId, union_id: unionId },
        action: { value: { action: 'feedback_submit', result: 'conclusive_usable' } },
      } as any, key.larkAppId, { store: feedbackStore!, loadBaseCard: async () => JSON.parse(cardJson) });
      expect((await callbackFor('ou_quoted_b', 'on_quoted_b')).toast)
        .toMatchObject({ type: 'error' });
      expect((await callbackFor('ou_requester_a', 'on_requester_a')).card).toBeDefined();
    } finally {
      feedbackStore?.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);

  it('keeps completion-proposal authority on the exact requester after reply-target pruning', () => {
    const { root, dataDir, run } = setup('codex', false, 'chat', 'group', true);
    try {
      const proposalPath = join(root, 'proposal.json');
      writeFileSync(proposalPath, JSON.stringify({
        title: 'Next step', body: 'Add boundary tests.', acceptLabel: 'Continue', dismissLabel: 'Not now',
      }));
      const result = run(undefined, 'final', ['answer', '--completion-proposal-file', proposalPath],
        { bareDefault: true, standard: true });
      expect(result.status, String(result.stderr)).toBe(0);
      const requests = captured(result.stdout);
      expect(requests).toHaveLength(1);
      expect(requests[0].body.content).toContain('<at id=ou_requester_a>');
      const receipt = String(result.stdout).split('\n').flatMap(line => {
        try { return [JSON.parse(line) as { success?: boolean; proposalId?: string }]; }
        catch { return []; }
      }).find(value => value.success === true && value.proposalId);
      expect(receipt?.proposalId).toMatch(/^cp_/);
      const proposalStore = createCompletionProposalStore(dataDir);
      const proposal = proposalStore.get(receipt!.proposalId!);
      expect(proposal).toMatchObject({ requesterOpenId: 'ou_requester_a', status: 'open', cardMessageId: 'om_separate_message' });
      const decide = (operatorOpenId: string) => proposalStore.decide({
        proposalId: proposal!.proposalId, nonce: proposal!.nonce, larkAppId: key.larkAppId,
        cardMessageId: 'om_separate_message', operatorOpenId, decision: 'accept',
      });
      expect(decide('ou_quoted_b').outcome).toBe('unauthorized');
      expect(decide('ou_requester_a').outcome).toBe('accepted');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);
});

describe('final answers sent outside the turn\'s own conversation while feedback is on', () => {
  /** One plain final answer: what reached Lark and what the feedback store kept of it. */
  async function answer(args: string[], opts: { feedback?: boolean; scope?: string; row?: Record<string, unknown> } = {}) {
    const { root, dataDir, run } = setup('codex', opts.feedback ?? true, opts.scope ?? 'thread', 'group', false, opts.row);
    let store: SkillFeedbackStore | undefined;
    try {
      const result = run(undefined, 'final', ['the answer', '--no-mention', ...args], { standard: true, bareDefault: true });
      expect(result.status, String(result.stderr)).toBe(0);
      expect(String(result.stderr)).not.toContain('indexing failed');
      const requests = captured(result.stdout);
      expect(requests).toHaveLength(1);
      expect(requests[0].body.content).toContain('the answer');
      store = await SkillFeedbackStore.open(dataDir);
      const delivery = store.findDeliveryByPlatformMessage('lark', key.larkAppId, 'om_separate_message')!;
      expect(delivery).toMatchObject({ status: 'delivered', turnId: key.turnId });
      // The end of the turn still finds the row, with or without the buttons.
      store.recordTurnTerminal({ botAppId: key.larkAppId, sessionId: key.sessionId, turnId: key.turnId,
        status: 'completed', completedAt: new Date().toISOString(), durationMs: 1200 });
      expect(store.listTurnCompletionEvents()).toHaveLength(1);
      const buttons = requests[0].body.content.includes('feedback_submit');
      const click = await handleSkillFeedbackCardAction({ context: { open_message_id: 'om_separate_message' },
        operator: { open_id: 'ou_requester', union_id: 'on_requester' }, action: { value: { action: 'feedback_submit', result: 'conclusive_usable' } },
      } as any, key.larkAppId, { store, loadBaseCard: async () => JSON.parse(requests[0].body.content) });
      return { request: requests[0], delivery, buttons, clickable: !!click.card };
    } finally { store?.close(); rmSync(root, { recursive: true, force: true }); }
  }
  const inTopic = (rootMessageId: string) => ({ turnReplyContexts: { [key.turnId]: {
    replyTargetSenderOpenId: 'ou_requester', replyTargetSenderIsBot: false, target: { mode: 'thread', rootMessageId } } } });

  it.each([
    { name: '--into another topic', args: ['--into', 'om_elsewhere'] },
    { name: '--top-level', args: ['--top-level'] },
    { name: '--chat-id another chat', args: ['--chat-id', 'oc_other'] },
    { name: '--into another topic of a shared group session', args: ['--into', 'om_elsewhere'], scope: 'chat', row: inTopic('om_topic') },
    { name: '--into a topic a shared group session has no record of', args: ['--into', 'om_elsewhere'], scope: 'chat' },
    { name: '--into another topic when nobody is known to have asked', args: ['--into', 'om_elsewhere'],
      row: { ownerOpenId: undefined, lastCallerOpenId: undefined, replyTargets: {}, turnReplyContexts: {} } },
  ])('$name: goes out without the buttons, as with feedback off', async ({ args, scope, row }) => {
    const on = await answer(args, { scope, row });
    expect(on).toMatchObject({ buttons: false, clickable: false, delivery: { cardMode: 'card' } });
    expect(on.delivery.policy).toBeUndefined();
    expect(on.delivery.baseCard).toBeUndefined();
    const off = await answer(args, { scope, row, feedback: false });
    expect(on.request).toEqual(off.request);
  }, 90_000);

  it.each([
    { name: 'its own topic', root: 'om_root' },
    { name: 'the topic of this turn in a shared group session', root: 'om_topic', scope: 'chat', row: inTopic('om_topic') },
  ])('--into $name: keeps the buttons, and they work', async ({ root, scope, row }) => {
    const into = await answer(['--into', root], { scope, row });
    expect(into).toMatchObject({ buttons: true, clickable: true, delivery: { cardMode: 'feedback' } });
    expect(into.delivery.policy).toBeDefined();
    expect(into.delivery.baseCard).toBeDefined();
    expect(JSON.stringify(into.request)).toContain(root);
  }, 60_000);
});

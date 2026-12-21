import { mkdirSync, mkdtempSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordBridgeReplyMarker } from '../src/services/bridge-reply-marker.js';
import * as transcript from '../src/services/codex-transcript.js';
import * as sqlite from '../src/services/sqlite-compat.js';
import { readImDeliveryRecoveryOrigin, readImDeliveryRecoveryEvidence, type ImDeliveryRecoveryEvidenceQuery } from '../src/services/im-delivery-recovery-evidence.js';
import { recordSessionTurnInput, recordSessionTurnReplies, stageSessionTurnInbound, type SessionTurnInbound } from '../src/services/session-turns.js';

const cliSessionId = '00000000-0000-4000-8000-000000000001';
const original = '<botmux_routing>original fixture</botmux_routing>';
const nativeId = 'native-first';
let home: string;
let rollout: string;
let query: ImDeliveryRecoveryEvidenceQuery;
const asJsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const record = (type: string, payload: unknown) => ({ type, payload });

function stage(overrides: Partial<SessionTurnInbound> = {}) {
  const inbound: SessionTurnInbound = { via: 'lark', messageId: query.turnId, text: '请查原因',
    sender: { type: 'user', openId: 'ou_author' }, mentions: [{ openId: 'ou_bot' }],
    placement: { kind: 'thread', rootMessageId: 'om_root' }, ...overrides };
  stageSessionTurnInbound(query.dataDir, query.sessionId, inbound.messageId, inbound);
}

function commit(ids?: string[]) {
  recordSessionTurnInput({ ...query, cliId: 'codex', cliSessionId, input: original, sourceTurnIds: ids });
}

function event(type: string, id: string, extras: Record<string, unknown> = {}) {
  return record('event_msg', { type, thread_id: cliSessionId, turn_id: id, root_turn_id: id, ...extras });
}

function transcriptTurn(id: string, input: string) {
  const command = (itemId: string, exitCode: number, thread = cliSessionId) =>
    event('item_completed', id, { thread_id: thread, item: { type: 'CommandExecution', id: itemId, exit_code: exitCode,
      status: exitCode ? 'failed' : 'completed', command: ['PRIVATE-COMMAND'], aggregated_output: 'PRIVATE-OUTPUT' } });
  return [event('task_started', id), record('response_item', { type: 'message', role: 'user',
    content: [{ type: 'input_text', text: input }] }),
    command('a', 0), command('a', 0), command('b', 1), command('foreign', 0, 'other-thread'),
    record('response_item', { type: 'reasoning', content: 'PRIVATE-REASONING' }),
    event('task_complete', id)];
}

function reply(messageId: string, text: string, route?: 'own' | 'other' | 'wrongAttempt', at = 300) {
  recordSessionTurnReplies(query.dataDir, query.sessionId, query.turnId,
    [{ messageId, text, at, responseKind: 'progress' }]);
  if (route) recordBridgeReplyMarker({ dataDir: query.dataDir, sessionId: query.sessionId,
    turnId: query.turnId, targetSessionId: query.sessionId, messageId, responseKind: 'progress',
    targetChatId: query.chatId, targetRootMessageId: route === 'other' ? 'om_elsewhere' : 'om_root',
    dispatchAttempt: route === 'wrongAttempt' ? 2 : undefined, deliveryKind: 'current_session_send', sentAtMs: at, content: text });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'im-recovery-evidence-'));
  query = { dataDir: home, sessionId: 'bot-session', turnId: 'om_first', sourceMessageId: 'om_first',
    chatId: 'oc_chat', chatType: 'group', botOpenId: 'ou_bot', expectedSenderOpenId: 'ou_author', codexHome: home };
  const dir = join(home, 'sessions', '2001', '01', '02');
  mkdirSync(dir, { recursive: true });
  rollout = join(dir, 'rollout-2001-01-02T03-04-05-' + cliSessionId + '.jsonl');
  writeFileSync(rollout, asJsonl([record('session_meta', { id: cliSessionId })]));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('recovery evidence from original IM and native receipts', () => {
  it('checks the committed IM origin synchronously and reuses it without touching another turn or opening SQLite twice', async () => {
    stage(); commit();
    appendFileSync(rollout, asJsonl(transcriptTurn(nativeId, original)));
    const openDb = vi.spyOn(sqlite, 'openDatabaseSyncOrThrow');
    const findRollout = vi.spyOn(transcript, 'findCodexRolloutBySessionId');
    try {
      const origin = readImDeliveryRecoveryOrigin(query)!;
      expect(origin).toEqual({ sourceMessageId: query.turnId, senderOpenId: 'ou_author',
        placement: { kind: 'thread', rootMessageId: 'om_root' } });
      expect(findRollout).not.toHaveBeenCalled();
      expect(openDb).toHaveBeenCalledTimes(1);
      for (const changed of [
        { sessionId: 'another-session' }, { chatId: 'oc_different' }, { chatType: 'p2p' },
        { expectedSenderOpenId: 'ou_different' }, { dispatchAttempt: 2 }, { codexHome: join(home, 'other') },
      ]) expect(await readImDeliveryRecoveryEvidence({ ...query, ...changed }, origin)).toBeUndefined();
      expect(await readImDeliveryRecoveryEvidence(query, { ...origin })).toBeUndefined();
      expect(findRollout).not.toHaveBeenCalled();
      const result = await readImDeliveryRecoveryEvidence({ ...query }, origin);
      expect(result?.summaryInput.approvedFacts).toHaveLength(0);
      expect(findRollout).toHaveBeenCalledTimes(1);
      expect(openDb).toHaveBeenCalledTimes(1);
    } finally { openDb.mockRestore(); findRollout.mockRestore(); }
  });

  it('limits command receipts to the single matching root turn and public progress to the original audience', async () => {
    stage(); commit();
    reply('om_good', '已看过配置', 'own');
    reply('om_else', 'OTHER-AUDIENCE', 'other');
    reply('om_miss', 'NO-DESTINATION-PROOF');
    reply('om_attempt', 'STALE-ATTEMPT', 'wrongAttempt');
    appendFileSync(rollout, asJsonl([...transcriptTurn('earlier', 'unrelated'), ...transcriptTurn(nativeId, original),
      ...transcriptTurn('later', '继续')]));
    const actual = await readImDeliveryRecoveryEvidence(query);
    expect(actual).toEqual({ sourceMessageId: query.turnId, senderOpenId: 'ou_author',
      placement: { kind: 'thread', rootMessageId: 'om_root' }, summaryInput: { sourceTurnId: query.turnId, userTask: '请查原因',
        approvedFacts: [{ kind: 'public_progress', sourceTurnId: query.turnId, text: '已看过配置' }] } });
    appendFileSync(rollout, asJsonl(transcriptTurn('ambiguous', original)));
    expect((await readImDeliveryRecoveryEvidence(query))?.summaryInput.approvedFacts).toHaveLength(1);
    recordSessionTurnReplies(query.dataDir, query.sessionId, query.turnId,
      [{ messageId: 'om_final', text: '已回复', at: 400, responseKind: 'final' }]);
    const delivered = readImDeliveryRecoveryOrigin(query);
    expect(delivered?.sourceMessageId).toBe(query.turnId);
    expect(await readImDeliveryRecoveryEvidence(query, delivered)).toBeUndefined();
    expect(await readImDeliveryRecoveryEvidence(query)).toBeUndefined();
  });
  it('requires committed direct human input, exact source and recipient, and never inherits a mention from text', async () => {
    stage({ mentions: [], text: '@机器人 继续' });
    expect(await readImDeliveryRecoveryEvidence(query)).toBeUndefined();
    commit();
    expect(await readImDeliveryRecoveryEvidence(query)).toBeUndefined();
    expect(await readImDeliveryRecoveryEvidence({ ...query, chatType: 'p2p' })).toMatchObject({ sourceMessageId: query.turnId });
    expect(await readImDeliveryRecoveryEvidence({ ...query, chatType: 'p2p', expectedSenderOpenId: 'ou_other' })).toBeUndefined();
    expect(await readImDeliveryRecoveryEvidence({ ...query, chatType: 'p2p', sourceMessageId: 'om_other' })).toBeUndefined();
    stage({ messageId: 'om_second' }); commit([query.turnId, 'om_second']);
    expect(await readImDeliveryRecoveryEvidence({ ...query, chatType: 'p2p' })).toBeUndefined();
  });
  it('omits command facts if the input, root terminal or session header cannot be proven', async () => {
    stage(); commit();
    for (const rows of [
      [record('session_meta', { id: cliSessionId }), ...transcriptTurn(nativeId, original).slice(0, -1)],
      [record('session_meta', { id: cliSessionId }), ...transcriptTurn(nativeId, 'different')],
      [record('session_meta', { id: 'foreign' }), ...transcriptTurn(nativeId, original)],
    ]) {
      writeFileSync(rollout, asJsonl(rows));
      expect((await readImDeliveryRecoveryEvidence(query))?.summaryInput.approvedFacts).toEqual([]);
    }
  });
  it('reports only an attempted query for shell sequences, and a positive observation only for exact standalone Git probes', async () => {
    stage(); commit();
    const rows = transcriptTurn(nativeId, original);
    rows.pop();
    const native = (id: string, command: string[], exit_code: number) =>
      event('item_completed', nativeId, { item: { type: 'CommandExecution', id,
        status: exit_code ? 'failed' : 'completed', exit_code, command, aggregated_output: 'FORGED BUSINESS CONCLUSION' } });
    const probe = 'git -C "$HOME/code/internal-repository" ls-tree origin/main skills/internal-skill';
    rows.push(native('branch', ['/bin/bash', '-lc', probe + '; echo unrelated'], 0),
      native('worktree', ['/bin/bash', '-lc', 'git -C "$HOME/code/foo" status --short; false'], 1),
      native('injected', ['/bin/bash', '-lc', 'echo ' + probe], 0),
      native('suffix', ['/bin/bash', '-lc', probe + '$(whatever)'], 0),
      native('direct', ['/usr/bin/git', '-C', '/internal/private', 'cat-file', '-e', 'origin/main:skills/hidden/SKILL.md'], 0),
      native('failed', ['/usr/bin/git', 'ls-files', '--error-unmatch', '--', 'skills/hidden/SKILL.md'], 1),
      event('task_complete', nativeId));
    appendFileSync(rollout, asJsonl(rows));
    const facts = (await readImDeliveryRecoveryEvidence(query))!.summaryInput.approvedFacts;
    const findings = facts.map(f => f.kind === 'verified_result' && f.receipt.finding);
    expect(findings).toHaveLength(4);
    expect(findings.some(x => x && x.includes('尝试核对本地 Git 缓存'))).toBe(true);
    expect(findings.some(x => x && x.includes('工作区的改动状态'))).toBe(true);
    expect(findings.some(x => x && x.includes('对象存在性检查成功'))).toBe(true);
    expect(findings.some(x => x && x.includes('尝试核对该 Skill 的说明文件'))).toBe(true);
    expect(JSON.stringify(facts)).not.toMatch(/FORGED|hidden|internal-repository|internal-skill|whatever|索引检查成功/);
  });
  it('does not promote shell quoting or a compound command exit code into a Git check result', async () => {
    stage(); commit();
    const rows = transcriptTurn(nativeId, original);
    rows.pop();
    for (const [i, script] of [
      'echo git -C "$HOME/code/repo" status --short',
      'git -C "$HOME/code/$(injected)" status --short',
      'git -C "$HOME/code/repo" ls-tree origin/main skills/hidden$(fake)',
      'git -C "$HOME/code/repo" cat-file -e origin/main:skills/hidden/SKILL.md; true',
    ].entries()) rows.push(event('item_completed', nativeId, { item: { type: 'CommandExecution',
      id: 'case-' + i, command: ['/bin/bash', '-lc', script], exit_code: 0, status: 'completed' } }));
    rows.push(event('task_complete', nativeId)); appendFileSync(rollout, asJsonl(rows));
    const facts = (await readImDeliveryRecoveryEvidence(query))!.summaryInput.approvedFacts;
    expect(facts).toHaveLength(0);
    expect(JSON.stringify(facts)).not.toContain('Skill');
  });
  it('pins only the matched native root turn model and omits ambiguous, invalid, or unrelated model metadata', async () => {
    stage(); commit();
    const meta = record('session_meta', { id: cliSessionId });
    const context = (id: string, model: unknown) => record('turn_context', { turn_id: id, root_turn_id: id, model });
    const userInput = record('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: original }] });
    const run = async (contexts: unknown[]) => {
      writeFileSync(rollout, asJsonl([meta, event('task_started', 'other'), context('other', 'another-model'),
        event('task_complete', 'other'), event('task_started', nativeId), ...contexts, userInput,
        event('task_complete', nativeId), event('task_started', 'later'), context('later', 'changed-model'),
        event('task_complete', 'later')]));
      return readImDeliveryRecoveryEvidence(query);
    };
    const result = await run([context(nativeId, 'test-model'), context(nativeId, 'test-model')]);
    expect(result?.model).toBe('test-model');
    expect(result?.summaryInput.approvedFacts).toEqual([]);
    for (const rows of [
      [], [context('wrong', 'other-model')], [context(nativeId, 'a'), context(nativeId, 'b')],
      [context(nativeId, 'unsafe/model')], [context(nativeId, 'a'), context(nativeId, ' bad')],
      [record('turn_context', { turn_id: nativeId, root_turn_id: 'wrong', model: 'other-model' })],
      [record('turn_context', { turn_id: nativeId, thread_id: 'wrong', model: 'other-model' })],
    ]) expect((await run(rows))?.model).toBeUndefined();
  });
  it.each(['bot', 'app'] as const)('rejects a committed %s sender before native evidence is read', async type => {
    stage({ sender: { type, openId: 'ou_author' } }); commit();
    appendFileSync(rollout, asJsonl(transcriptTurn(nativeId, original)));
    expect(readImDeliveryRecoveryOrigin(query)).toBeUndefined();
    expect(await readImDeliveryRecoveryEvidence(query)).toBeUndefined();
  });

  it('recovers only a unique phase-less assistant at its completed matching root boundary', async () => {
    stage(); commit();
    const message = (id: string, text: string, owner = nativeId, changes: Record<string, unknown> = {}) =>
      record('response_item', { id, type: 'message', role: 'assistant', status: 'completed',
        internal_chat_message_metadata_passthrough: { turn_id: owner },
        content: [{ type: 'output_text', text, annotations: [] }], ...changes });
    const final = '配置差异已确认，两个版本采用不同的默认值。';
    const oaiCitation = [
      '<oai-mem-citation>',
      '<citation_entries>MEMORY.md:10-12|note=[routing context]</citation_entries>',
      '<rollout_ids>019c1111</rollout_ids>',
      '</oai-mem-citation>',
    ].join('\n');
    const traeCitation = [
      '<trae-mem-citation>',
      '<citation_entries>MEMORY.md:10-12|note=[routing context]</citation_entries>',
      '<rollout_ids>019c1234</rollout_ids>',
      '</trae-mem-citation>',
    ].join('\n');
    const before = message('preamble', '先检查配置差异。');
    const answer = message('answer', final);
    const answerWithTraeCitation = message('answer-trae', `${final}\n\n${traeCitation}`);
    const answerWithStackedCitations = message('answer-stacked', `${final}\n\n${oaiCitation}\n\n${traeCitation}`);
    const answerWithAdjacentCitations = message('answer-adjacent', `${final}\n\n${traeCitation}${traeCitation}`);
    const inlineTraeAnswer = message('unsafe-trae', `结论见 ${traeCitation} 附件说明`);
    const orphanCloseTraeAnswer = message('unsafe-orphan-trae', `${final}\n\n</trae-mem-citation>`);
    const orphanCloseOaiAnswer = message('unsafe-orphan-oai', `${final}\n\n</oai-mem-citation>`);
    const citationBeforeSentinel = message('silent-trae-sentinel', `${traeCitation}\n\nBOTMUX_NOTHING_TO_SEND`);
    const sentinelBeforeCitation = message('sentinel-then-trae', `${final}\n\nBOTMUX_NOTHING_TO_SEND\n\n${traeCitation}`);
    const tool = record('response_item', { type: 'function_call', name: 'exec_command', call_id: 'call-1', arguments: '{}' });
    const cases: Array<{ rows: unknown[]; terminal?: unknown; expected?: string }> = [
      { rows: [tool, answer], expected: final },
      { rows: [before, tool, answer] },
      { rows: [before, answer] },
      { rows: [answer, answer], expected: final },
      // A complete trailing <trae-mem-citation> is stripped by bridgePostText
      // before the unsafe-pattern gate, so the plain answer is still recovered.
      { rows: [answerWithTraeCitation], expected: final },
      // Stacked trailing envelopes (newline-separated or adjacent) are all
      // stripped cleanly so a valid answer is still recovered.
      { rows: [answerWithStackedCitations], expected: final },
      { rows: [answerWithAdjacentCitations], expected: final },
      { rows: [answer, event('item_completed', nativeId, { item: { type: 'AgentMessage', id: 'answer',
        content: [{ type: 'Text', text: final }] } })], expected: final },
      { rows: [answer, event('item_completed', nativeId, { item: { type: 'AgentMessage', id: 'answer' } })], expected: final },
      { rows: [answer, event('item_completed', nativeId, { item: { type: 'AgentMessage', id: 'another' } })] },
      { rows: [answer, event('item_completed', nativeId, { item: { type: 'AgentMessage', id: 'answer', content: 'different' } })] },
      { rows: [answer, event('item_completed', nativeId, { item: { type: 'AgentMessage', id: 'answer', delivery: 'async' } })] },
      { rows: [before, tool] },
      { rows: [before, message('comment', '仍在检查。', nativeId, { phase: 'commentary' })] },
      { rows: [before, message('unsafe', 'Authorization: Bearer private')] },
      // A single residual inline trae envelope survives stripping and must be
      // rejected by unsafeFinalPatterns exactly like the oai family (isolated:
      // one unique assistant message, so rejection is attributable to the tag).
      { rows: [inlineTraeAnswer] },
      // Orphan closing tags of either family and citation-before-sentinel
      // silence must fail closed and never be recovered as user-visible answers.
      { rows: [orphanCloseTraeAnswer] },
      { rows: [orphanCloseOaiAnswer] },
      { rows: [citationBeforeSentinel] },
      { rows: [sentinelBeforeCitation] },
      { rows: [message('explicit', final, nativeId, { phase: 'final_answer' }), message('unsafe', 'Authorization: Bearer private')] },
      { rows: [message('foreign', final, 'another-turn')] },
      { rows: [answer], terminal: event('turn_aborted', nativeId) },
      { rows: [answer], terminal: event('task_complete', 'another-turn') },
      { rows: [answer], terminal: event('task_complete', nativeId, { last_agent_message: 'native publisher owns this' }) },
    ];
    for (const scenario of cases) {
      writeFileSync(rollout, asJsonl([record('session_meta', { id: cliSessionId }),
        ...transcriptTurn(nativeId, original).slice(0, -1), ...scenario.rows,
        scenario.terminal ?? event('task_complete', nativeId, { last_agent_message: null })]));
      const facts = (await readImDeliveryRecoveryEvidence(query))?.summaryInput.approvedFacts ?? [];
      const complete = facts.filter(f => f.kind === 'verified_result' && f.receipt.scope === 'requested_result');
      expect(complete).toEqual(scenario.expected ? [{ sourceTurnId: query.turnId, kind: 'verified_result',
        receipt: { scope: 'requested_result', finding: scenario.expected } }] : []);
    }
  });

  it('returns only the exact original assistant final when the completed root lost its text', async () => {
    stage(); commit(); reply('om_progress', '已展开排查', 'own');
    const final = (id: string, text: string, phase = 'final_answer', owner = nativeId) => record('response_item', {
      id, type: 'message', role: 'assistant', status: 'completed', phase,
      internal_chat_message_metadata_passthrough: { turn_id: owner }, content: [{ type: 'output_text', text, annotations: [] }] });
    const text = '测试记录显示两个版本的配置不同。';
    const rows = transcriptTurn(nativeId, original).slice(0, -1);
    writeFileSync(rollout, asJsonl([record('session_meta', { id: cliSessionId }), event('task_started', 'prior'),
      final('previous', '旧答复', 'final_answer', 'prior'), event('task_complete', 'prior'),
      ...rows, final('comment', '未发送的进度', 'commentary'), final('original-final', text),
      final('original-final', text), event('task_complete', nativeId, { last_agent_message: null }),
      event('task_started', 'later'), final('other', '其他答复', 'final_answer', 'later'), event('task_complete', 'later')]));
    const actual = await readImDeliveryRecoveryEvidence(query);
    expect(actual?.summaryInput.approvedFacts).toEqual([{ sourceTurnId: query.turnId, kind: 'verified_result',
      receipt: { scope: 'requested_result', finding: text } }]);
  });
  it('rejects conflicting, unowned, reserved, sensitive, truncated or independently published native answers', async () => {
    stage(); commit();
    const draft = (text: string, changes: Record<string, unknown> = {}) => record('response_item', {
      id: 'answer', type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed',
      internal_chat_message_metadata_passthrough: { turn_id: nativeId }, content: [{ type: 'output_text', text }], ...changes });
    const scenarios: Array<{ items: unknown[]; last?: string }> = [
      { items: [draft('generic')] }, { items: [draft('BOTMUX_NOTHING_TO_SEND')] }, { items: [draft(' ')] },
      { items: [draft('Authorization: Bearer testcredential')] }, { items: [draft('token=private-fixture')] },
      { items: [draft('内容 [output truncated]')] }, { items: [draft('a'.repeat(1501))] },
      { items: [draft('正在调查', { phase: 'commentary' })] },
      { items: [draft('not complete', { status: 'incomplete' })] },
      { items: [draft('拟发一'), draft('拟发二', { id: 'second' })] },
      { items: [draft('foreign', { internal_chat_message_metadata_passthrough: { turn_id: 'foreign' } })] },
      { items: [draft('原生桥接负责发送')], last: 'already owned by native final-output flow' },
    ];
    for (const scenario of scenarios) {
      writeFileSync(rollout, asJsonl([record('session_meta', { id: cliSessionId }),
        ...transcriptTurn(nativeId, original).slice(0, -1), ...scenario.items,
        event('task_complete', nativeId, { last_agent_message: scenario.last })]));
      const facts = (await readImDeliveryRecoveryEvidence(query))!.summaryInput.approvedFacts;
      expect(facts.every(f => f.kind !== 'verified_result' || f.receipt.scope === 'partial_result')).toBe(true);
    }
  });
});

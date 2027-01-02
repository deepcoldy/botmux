import { expect, it, vi } from 'vitest';
import type { Session } from '../src/types.js';
import { IMPROVEMENT_ANALYZER_INPUT_LIMIT, REVIEW_ENVELOPE_BYTES, improvementEvidenceJson } from '../src/services/oncall-improvement/input-budget.js';
import { collectImprovementEvidence, improvementChatCandidates, type ReadLark, IMPROVEMENT_CHAT_EXPANSION_PAGE_LIMIT } from '../src/services/oncall-improvement/collector.js';

it('keeps bound groups first and lists all candidates in active order, excluding DM, duplicates, and opted-out groups', async () => {
  const groups = ['oc_bound'];
  const items = [
    { chat_id: 'oc_dm', chat_type: 'p2p' }, { chat_id: 'oc_skip' }, { chat_id: 'oc_bound' },
    ...Array.from({ length: 30 }, (_, index) => ({ chat_id: `oc_active_${index}` })),
  ];
  const read = vi.fn(async (_resource: string, params: URLSearchParams) => {
    expect(params.get('sort_type')).toBe('ByActiveTimeDesc');
    return { code: 0, data: { items, has_more: false } };
  });
  const truncated = vi.fn();
  const result = [];
  for await (const candidate of improvementChatCandidates(groups, { kind: 'all', excludeChatIds: ['oc_skip'] }, read,
    new AbortController().signal, () => {}, truncated)) result.push(candidate);
  expect(result[0]).toEqual(['oc_bound', 'oncall']);
  expect(result.slice(1).map(([id]) => id)).toEqual(Array.from({ length: 30 }, (_, index) => `oc_active_${index}`));
  expect(truncated).not.toHaveBeenCalled();
});

it('continues paging beyond 24 groups and deduplicates chats across pages', async () => {
  const groups = Array.from({ length: 21 }, (_, index) => `oc_bound_${index}`);
  const read = vi.fn(async (_resource: string, params: URLSearchParams) => {
    const cursor = params.get('page_token');
    expect(params.get('sort_type')).toBe('ByActiveTimeDesc');
    if (cursor === null) return { code: 0, data: { has_more: true, page_token: 'second', items: [
      { chat_id: 'oc_bound_0' }, { chat_id: 'oc_skip' }, { chat_id: 'oc_dm', chat_type: 'p2p' }, { chat_id: 'oc_first' },
    ] } };
    if (cursor === 'second') return { code: 0, data: { has_more: true, page_token: 'third', items: [
      { chat_id: 'oc_first' }, { chat_id: 'oc_second' }, { chat_id: 'oc_third' },
    ] } };
    return { code: 0, data: { has_more: false, items: [{ chat_id: 'oc_fourth' }] } };
  });
  const onFailure = vi.fn();
  const truncated = vi.fn();
  const result = [];
  for await (const candidate of improvementChatCandidates(groups, { kind: 'all', excludeChatIds: ['oc_skip'] },
    read, new AbortController().signal, onFailure, truncated)) result.push(candidate);
  expect(read).toHaveBeenCalledTimes(3);
  expect(onFailure).not.toHaveBeenCalled();
  expect(truncated).not.toHaveBeenCalled();
  expect(result.slice(groups.length).map(([id]) => id)).toEqual(['oc_first', 'oc_second', 'oc_third', 'oc_fourth']);
});

it('filters a rules expansion across pages and yields matches in listing order', async () => {
  const read = vi.fn(async (_resource: string, params: URLSearchParams) => {
    expect(params.get('sort_type')).toBeNull();
    if (params.get('page_token') === null) {
      return { code: 0, data: { has_more: true, page_token: 'p2', items: [
        { chat_id: 'oc_alert_1', name: 'alert group' }, { chat_id: 'oc_plain_1', name: 'daily chat' },
      ] } };
    }
    return { code: 0, data: { has_more: false, items: [{ chat_id: 'oc_alert_2', name: 'another alert' }] } };
  });
  const result: Array<[string, string, string?]> = [];
  for await (const candidate of improvementChatCandidates([],
    { includeRules: [{ field: 'name', op: 'contains', pattern: 'alert' }] },
    read, new AbortController().signal, vi.fn(), vi.fn())) result.push(candidate);
  expect(read).toHaveBeenCalledTimes(2);
  expect(result).toEqual([['oc_alert_1', 'expansion', 'alert group'], ['oc_alert_2', 'expansion', 'another alert']]);
});

it('keeps rules expansion bounded at the collector page limit and fails expansion closed', async () => {
  let cursor = 0;
  const read = vi.fn(async () => ({
    code: 0,
    data: { items: [{ chat_id: `oc_rule_${cursor}` }], has_more: true, page_token: `c${++cursor}` },
  }));
  const onFailure = vi.fn();
  const truncated = vi.fn();
  const result: Array<[string, string, string?]> = [];
  for await (const candidate of improvementChatCandidates([],
    { includeRules: [{ field: 'name', op: 'contains', pattern: 'never-matches-xyz' }] },
    read, new AbortController().signal, onFailure, truncated)) result.push(candidate);
  expect(read).toHaveBeenCalledTimes(IMPROVEMENT_CHAT_EXPANSION_PAGE_LIMIT);
  expect(onFailure).toHaveBeenCalledTimes(1);
  expect(truncated).not.toHaveBeenCalled();
  expect(result).toEqual([]);
});

it('keeps broad expansion bounded at 100 pages and marks partial listings', async () => {
  let cursor = 0;
  const read = vi.fn(async () => ({
    code: 0,
    data: { items: [{ chat_id: `oc_dissolved_${cursor}`, chat_status: 'dissolved' }], has_more: true, page_token: `b${++cursor}` },
  }));
  const onFailure = vi.fn();
  const result: Array<[string, string, string?]> = [];
  const truncated = vi.fn();
  for await (const candidate of improvementChatCandidates([], { kind: 'all' },
    read, new AbortController().signal, onFailure, truncated)) result.push(candidate);
  expect(read).toHaveBeenCalledTimes(IMPROVEMENT_CHAT_EXPANSION_PAGE_LIMIT);
  expect(onFailure).not.toHaveBeenCalled();
  expect(truncated).toHaveBeenCalledOnce();
  expect(result).toEqual([]);
});

const from = 1_700_000_000_000;
const input = {
  appId: 'cli_fixture', botOpenId: 'ou_current_bot', owner: 'ou_owner', from, to: from + 1000,
  groups: [] as string[], sessions: [], signal: new AbortController().signal,
  protection: { redactMessage: (raw: unknown) => raw, sessionHasProtection: () => false },
};
const all = { kind: 'all' } as const;
const page = (items: unknown[], next?: string) => ({ code: 0, data: { items, has_more: !!next, page_token: next } });
function message(chatId: string, id: string, text: string, extra: Record<string, unknown> = {}) {
  return { chat_id: chatId, message_id: id, create_time: String(from + 50), msg_type: 'text',
    body: { content: JSON.stringify({ text }) }, ...extra };
}

it('sends all active expansion groups to the model and only reads full evidence from its valid selections and every Oncall group', async () => {
  const candidates = Array.from({ length: 32 }, (_, index) => `oc_group_${index}`);
  const groups = Array.from({ length: 26 }, (_, index) => `oc_oncall_${index}`);
  const chosen = candidates.at(-1)!;
  const reads = new Map<string, number>();
  const read: ReadLark = async (resource, params) => {
    if (resource === 'chats') return page([...candidates, 'oc_empty'].map(chat_id => ({ chat_id, name: `Name of ${chat_id}` })));
    const chat = params.get('container_id')!;
    const count = (reads.get(chat) ?? 0) + 1;
    reads.set(chat, count);
    if (chat === 'oc_empty') return page([message(chat, 'om_older', 'too old', { create_time: String(from - 1) })]);
    if (chat === chosen && count === 1) return page([
      message(chat, 'om_reply', 'A correction with Bearer SYNTHETIC_SECRET_1234', {
        parent_id: 'om_bot', mentions: [{ id: input.botOpenId, id_type: 'open_id' }],
      }),
      message(chat, 'om_bot', 'First reply', { sender: { id: input.appId, sender_type: 'app' } }),
      message(chat, 'om_other', 'Different bot', { mentions: [{ id: 'ou_other_bot', id_type: 'open_id' }] }),
    ]);
    return page([message(chat, `om_main_${chat}`, `${chat} read ${count}`)]);
  };
  const select = vi.fn(async (payload: string) => {
    const directory = JSON.parse(payload).chats;
    expect(directory.map((entry: { chatId: string }) => entry.chatId).sort()).toEqual([...candidates].sort());
    expect(directory.find((entry: { chatId: string }) => entry.chatId === chosen)).toMatchObject({
      name: `Name of ${chosen}`, messageCount: 3, botMentions: 1, repliesToBot: 1,
      snippets: ['A correction with [redacted]', 'First reply', 'Different bot'],
    });
    expect(payload).not.toContain('SYNTHETIC_SECRET_1234');
    return [chosen, chosen, 'oc_not_in_directory', 'oc_empty', groups[0], null, 42];
  });
  const { evidence, coverage } = await collectImprovementEvidence({ ...input, groups, expansion: all, read, selectExpansionChats: select });
  expect(select).toHaveBeenCalledOnce();
  expect(evidence.filter(entry => entry.source === 'oncall').map(entry => entry.chatId)).toEqual(groups);
  expect(evidence.filter(entry => entry.source === 'expansion').map(entry => entry.text)).toEqual([`${chosen} read 2`]);
  expect(reads.get(candidates[0]!)).toBe(1);
  expect(reads.has('oc_not_in_directory')).toBe(false);
  expect(coverage.expansionDirectory).toEqual({ active: 32, shown: 32, selected: 1 });
});

it('skips an unjoined expansion group without a legacy user grant and keeps bound evidence', async () => {
  const botRead = vi.fn<ReadLark>(async (_resource, params) => params.get('container_id') === 'oc_outside'
    ? { code: 230002 } : page([message(params.get('container_id')!, 'om_bound', 'Bound feedback')]));
  const readChats: ReadLark = async () => page([{ chat_id: 'oc_outside', name: 'Outside' }]);
  const { evidence, coverage } = await collectImprovementEvidence({ ...input, groups: ['oc_bound'], expansion: all,
    read: botRead, readChats, selectExpansionChats: async () => ['oc_outside'] });
  expect(evidence.map(entry => entry.text)).toEqual(['Bound feedback']);
  expect(coverage.chatsSkipped).toContainEqual({ chatId: 'oc_outside', name: 'Outside', reason: 'bot_not_in_chat' });
});

it('uses an existing legacy grant only as a persistent per-chat fallback for an unjoined expansion group', async () => {
  const botRead = vi.fn<ReadLark>(async () => ({ code: 230002 }));
  const readChats: ReadLark = async () => page([{ chat_id: 'oc_legacy', name: 'Legacy' }]);
  const readFallback = vi.fn<ReadLark>(async (_resource, params) =>
    page([message('oc_legacy', `om_${readFallback.mock.calls.length}`, 'Legacy fallback', {
      thread_id: readFallback.mock.calls.length === 1 ? 'omt_legacy' : undefined,
    })]));
  const { evidence, coverage } = await collectImprovementEvidence({ ...input, groups: [], expansion: all,
    read: botRead, readChats, readFallback, selectExpansionChats: async () => ['oc_legacy'] });
  expect(evidence.map(entry => entry.text)).toEqual(['Legacy fallback']);
  expect(botRead).toHaveBeenCalledTimes(1);
  expect(readFallback.mock.calls.map(([resource, params]) => [resource, params.get('container_id_type')])).toEqual([
    ['messages', 'chat'], ['messages', 'thread'], ['messages', 'chat'],
  ]);
  expect(coverage.chatsSkipped).toEqual([]);
});

it('never uses the legacy expansion fallback for a bound Oncall group', async () => {
  const botRead: ReadLark = async () => ({ code: 230002 });
  const readChats: ReadLark = async () => page([]);
  const readFallback = vi.fn<ReadLark>(async () => page([message('oc_bound', 'om_user', 'Should not be read')]));
  const { evidence, coverage } = await collectImprovementEvidence({ ...input, groups: ['oc_bound'], expansion: all,
    read: botRead, readChats, readFallback, selectExpansionChats: async () => [] });
  expect(evidence).toEqual([]);
  expect(readFallback).not.toHaveBeenCalled();
  expect(coverage.chatsSkipped).toEqual([{ chatId: 'oc_bound', reason: 'bot_not_in_chat' }]);
});

it('packs an oversized directory by Bot participation and rejects groups outside the model-visible prefix', async () => {
  const chats = Array.from({ length: 420 }, (_, index) => `oc_big_${index}`);
  const engaged = chats.at(-1)!;
  const read: ReadLark = async (resource, params) => {
    if (resource === 'chats') {
      const start = Number(params.get('page_token') ?? '0');
      return page(chats.slice(start, start + 100).map(chat_id => ({ chat_id, name: '问题复盘'.repeat(40) })),
        start + 100 < chats.length ? String(start + 100) : undefined);
    }
    const chat = params.get('container_id')!;
    return page(Array.from({ length: 3 }, (_, index) => message(chat, `om_${index}`, `${index}${'评'.repeat(199)}`,
      chat === engaged ? { mentions: [{ id: input.botOpenId, id_type: 'open_id' }] } : {})));
  };
  let count = 0;
  const { evidence, coverage } = await collectImprovementEvidence({ ...input, expansion: all, read, selectExpansionChats: async payload => {
    expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(IMPROVEMENT_ANALYZER_INPUT_LIMIT);
    const shown = JSON.parse(payload).chats.map((entry: { chatId: string }) => entry.chatId);
    count = shown.length;
    expect(count).toBeLessThan(chats.length);
    expect(shown[0]).toBe(engaged);
    const omitted = chats.findLast(chat => !shown.includes(chat));
    expect(omitted).toBeDefined();
    return [omitted, engaged];
  } });
  expect(evidence.map(entry => entry.chatId)).toEqual([engaged, engaged, engaged]);
  expect(coverage.expansionDirectory).toEqual({ active: chats.length, shown: count, selected: 1 });
  expect(coverage.truncated).toBe(true);
});

it('uses the serialized analyzer input budget for evidence instead of a byte or record cap below it', async () => {
  const read: ReadLark = async (_resource, params) => {
    const start = Number(params.get('page_token') ?? '0');
    return page(Array.from({ length: 50 }, (_, index) =>
      message('oc_bound', `om_${start + index}`, 'e'.repeat(1024))), start < 150 ? String(start + 50) : undefined);
  };
  const { evidence, coverage } = await collectImprovementEvidence({ ...input, groups: ['oc_bound'], read });
  expect(evidence.length).toBeGreaterThan(100);
  const serialized = `{"targets":[],"evidence":[${evidence.map(improvementEvidenceJson).join(',')}]}`;
  expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(IMPROVEMENT_ANALYZER_INPUT_LIMIT);
  expect(Buffer.byteLength(serialized)).toBeGreaterThan(150_000);
  expect(coverage.truncated).toBe(true);
});

it('extracts text from interactive card messages in group scans', async () => {
  const card = {
    header: { template: 'blue', title: { tag: 'plain_text', content: 'Oncall conclusion' } },
    elements: [
      { tag: 'markdown', content: 'Root cause: config mismatch' },
      { tag: 'div', text: { tag: 'plain_text', content: 'Fix: align the target type' } },
      { tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: 'Open' }, url: 'https://example.test' }] },
    ],
  };
  const read: ReadLark = async () => page([
    { ...message('oc_bound', 'om_card', ''), msg_type: 'interactive', body: { content: JSON.stringify(card) } },
  ]);
  const { evidence } = await collectImprovementEvidence({ ...input, groups: ['oc_bound'], read });
  expect(evidence).toHaveLength(1);
  expect(evidence[0]!.text).toContain('Oncall conclusion');
  expect(evidence[0]!.text).toContain('Root cause: config mismatch');
  expect(evidence[0]!.text).toContain('Fix: align the target type');
  expect(evidence[0]!.text).not.toContain('Open');
});

it('extracts conclusion text from template card variables without UI controls', async () => {
  const card = {
    type: 'template',
    data: {
      template_id: 'demo',
      template_variable: {
        conclusion: 'Root cause: config mismatch',
        actions: [{ tag: 'button', text: { tag: 'plain_text', content: 'Open' } }],
      },
    },
  };
  const read: ReadLark = async () => page([
    { ...message('oc_bound', 'om_template_card', ''), msg_type: 'interactive', body: { content: JSON.stringify(card) } },
  ]);
  const { evidence } = await collectImprovementEvidence({ ...input, groups: ['oc_bound'], read });
  expect(evidence).toHaveLength(1);
  expect(evidence[0]!.text).toContain('Root cause: config mismatch');
  expect(evidence[0]!.text).not.toContain('Open');
});

it('does not resurrect suppressed task-progress cards through the fallback card text walker', async () => {
  const card = {
    elements: [
      { tag: 'markdown', element_id: 'botmux_turn_plan', content: 'Working on the request' },
    ],
  };
  const read: ReadLark = async () => page([
    { ...message('oc_bound', 'om_progress_card', ''), msg_type: 'interactive', body: { content: JSON.stringify(card) } },
  ]);
  const { evidence } = await collectImprovementEvidence({ ...input, groups: ['oc_bound'], read });
  expect(evidence).toEqual([]);
});

it('recomputes promoted evidence bytes before moving it into the anchor budget', async () => {
  const sessions = [{ sessionId: 'sess-1', larkAppId: input.appId, chatType: 'p2p', ownerOpenId: input.owner }] as Session[];
  const budget = IMPROVEMENT_ANALYZER_INPUT_LIMIT - REVIEW_ENVELOPE_BYTES + 1;
  const id = '0'.repeat(24);
  const sessionItemBytes = Buffer.byteLength(improvementEvidenceJson({
    id, source: 'session', at: from + 100, sessionId: 'sess-1', messageId: 'om_promoted', text: 's'.repeat(1200),
  })) + 1;
  const expansionItemBytes = Buffer.byteLength(improvementEvidenceJson({
    id, source: 'expansion', at: from + 100, chatId: 'oc_expand', messageId: 'om_promoted', text: 's'.repeat(1200),
  })) + 1;
  expect(expansionItemBytes).toBeGreaterThan(sessionItemBytes);
  const oldTotal = sessionItemBytes * 4;
  const targetAnchor = budget - oldTotal;
  const boundOverhead = Buffer.byteLength(improvementEvidenceJson({
    id, source: 'oncall', at: from + 50, chatId: 'oc_bound', messageId: 'om_fill_0000', text: '',
  })) + 1;
  const fullBytes = boundOverhead + 1200;
  let fullItems = Math.floor(targetAnchor / fullBytes);
  let remaining = targetAnchor - fullItems * fullBytes;
  if (remaining - boundOverhead <= 0) {
    fullItems -= 1;
    remaining += fullBytes;
  }
  const texts = [
    ...Array.from({ length: fullItems }, () => 'e'.repeat(1200)),
    'e'.repeat(remaining - boundOverhead),
  ];
  // Each bound group contributes one anchor message, so the anchor pool is
  // exactly full before the expansion group's first page is scanned.
  const boundGroups = texts.map((_, index) => `oc_bound_${index}`);
  const read: ReadLark = async (resource, params) => {
    if (resource === 'chats') return page([{ chat_id: 'oc_expand' }]);
    const chatId = params.get('container_id')!;
    if (chatId === 'oc_expand') return page([message(chatId, 'om_promoted', 'group copy')]);
    const index = Number(chatId.slice('oc_bound_'.length));
    const text = texts[index];
    return page(text ? [message(chatId, `om_fill_${String(index).padStart(4, '0')}`, text)] : []);
  };
  const { evidence, coverage } = await collectImprovementEvidence({
    ...input, groups: boundGroups, sessions, read, expansion: all,
    selectExpansionChats: async () => ['oc_expand'],
    conversation: () => ({ status: 'ok', sessionId: 'sess-1', cliId: 'traex', offset: 0, limit: 200, total: 0, hasMore: false, messages: [] }),
    sessionReplies: () => [{ messageId: 'om_promoted', responseKind: 'final' as const, at: from + 100, text: 's'.repeat(4800) }],
  });
  const serialized = `{"targets":[],"evidence":[${evidence.map(improvementEvidenceJson).join(',')}]}`;
  expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(IMPROVEMENT_ANALYZER_INPUT_LIMIT);
  expect(coverage.chatsSkipped).toContainEqual({ chatId: 'oc_expand', reason: 'evidence_budget' });
  expect(evidence.filter(entry => entry.messageId === 'om_promoted').every(entry => entry.source === 'session')).toBe(true);
});

it('chunks long final session replies within bounds so full conclusions reach the analyzer', async () => {
  const longReply = Array.from({ length: 20 }, (_, index) =>
    `Line ${index + 1}: ` + 'conclusion detail '.repeat(12)).join('\n');
  expect(longReply.length).toBeGreaterThan(3_600);
  const sessions = [{ sessionId: 'sess-1', larkAppId: input.appId, chatType: 'p2p', ownerOpenId: input.owner }] as Session[];
  const { evidence, coverage } = await collectImprovementEvidence({
    ...input, sessions, read: async () => page([]),
    conversation: session => ({
      status: 'ok', sessionId: session.sessionId, cliId: 'traex', offset: 0, limit: 200, total: 1, hasMore: false,
      messages: [{ id: 'turn-0', role: 'user', turnAtMs: from + 50, turnIndex: 0, text: 'question' }],
    }),
    sessionReplies: () => Array.from({ length: 12 }, (_, index) => ({
      messageId: `om_reply_${index}`, responseKind: 'final' as const,
      at: from + 100 + index, text: `Reply ${index}\n${longReply}`,
    })).concat([{ messageId: 'om_progress', responseKind: 'progress', at: from + 200, text: 'progress noise' }]),
  });
  const replyEntries = evidence.filter(entry => entry.messageId?.startsWith('om_reply'));
  const texts = replyEntries.map(entry => entry.text);
  const joined = texts.join('\n');
  // Latest 10 final replies are kept with both head and tail conclusions.
  expect(joined).toContain('Reply 11');
  expect(joined).toContain('Line 1:');
  expect(joined).toContain('Line 20:');
  expect(joined).not.toContain('Reply 0');
  expect(joined).not.toContain('Reply 1\n');
  expect(joined).not.toContain('progress noise');
  expect(new Set(replyEntries.map(entry => entry.messageId)).size).toBe(10);
  expect(texts.every(text => text.length < longReply.length)).toBe(true);
  const serialized = `{"targets":[],"evidence":[${evidence.map(improvementEvidenceJson).join(',')}]}`;
  expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(IMPROVEMENT_ANALYZER_INPUT_LIMIT);
  expect(coverage.sessionsRead).toBe(1);
  expect(coverage.truncated).toBe(true);
});

it('marks coverage truncated when eligible final replies exceed the bounded window', async () => {
  const sessions = [{ sessionId: 'sess-1', larkAppId: input.appId, chatType: 'p2p', ownerOpenId: input.owner }] as Session[];
  const conversation = () => ({
    status: 'ok' as const, sessionId: 'sess-1', cliId: 'traex', offset: 0, limit: 200, total: 0, hasMore: false, messages: [],
  });
  const fromArray = await collectImprovementEvidence({
    ...input, sessions, read: async () => page([]), conversation,
    sessionReplies: () => Array.from({ length: 11 }, (_, index) => ({
      messageId: `om_final_${index}`, responseKind: 'final' as const, at: from + 100 + index, text: `Conclusion ${index}`,
    })),
  });
  expect(fromArray.evidence.filter(entry => entry.messageId?.startsWith('om_final_')).map(entry => entry.text))
    .toEqual(Array.from({ length: 10 }, (_, index) => `Conclusion ${index + 1}`));
  expect(fromArray.coverage.truncated).toBe(true);

  const fromMeta = await collectImprovementEvidence({
    ...input, sessions, read: async () => page([]), conversation,
    sessionReplies: () => ({ replies: [{ messageId: 'om_meta', responseKind: 'final' as const, at: from + 100, text: 'Conclusion' }], truncated: true }),
  });
  expect(fromMeta.evidence.map(entry => entry.text)).toEqual(['Conclusion']);
  expect(fromMeta.coverage.truncated).toBe(true);
});

it('chunks long replies on code-point boundaries without splitting surrogate pairs', async () => {
  const sessions = [{ sessionId: 'sess-1', larkAppId: input.appId, chatType: 'p2p', ownerOpenId: input.owner }] as Session[];
  const reply = `${'a'.repeat(1199)}😀${'b'.repeat(1300)}`;
  const { evidence } = await collectImprovementEvidence({
    ...input, sessions, read: async () => page([]),
    conversation: () => ({
      status: 'ok', sessionId: 'sess-1', cliId: 'traex', offset: 0, limit: 200, total: 0, hasMore: false, messages: [],
    }),
    sessionReplies: () => [{ messageId: 'om_emoji', responseKind: 'final' as const, at: from + 100, text: reply }],
  });
  const chunks = evidence.filter(entry => entry.messageId === 'om_emoji').map(entry => entry.text);
  expect(chunks.length).toBeGreaterThan(1);
  const wellFormed = (text: string) => {
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(index + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
        index += 1;
      } else if (code >= 0xdc00 && code <= 0xdfff) return false;
    }
    return true;
  };
  expect(chunks.every(wellFormed)).toBe(true);
  expect(chunks.some(chunk => chunk.includes('😀'))).toBe(true);
});

it('reads turn-store final replies even when the transcript projection is unavailable or outside the window', async () => {
  const sessions = [{ sessionId: 'sess-1', larkAppId: input.appId, chatType: 'p2p', ownerOpenId: input.owner }] as Session[];
  const unavailable = await collectImprovementEvidence({
    ...input, sessions, read: async () => page([]),
    conversation: session => ({
      status: 'unavailable', sessionId: session.sessionId, cliId: 'traex', offset: 0, limit: 200, total: 0, hasMore: false, messages: [],
    }),
    sessionReplies: () => [{ messageId: 'om_final', responseKind: 'final' as const, at: from + 100, text: 'Conclusion after boundary' }],
  });
  expect(unavailable.evidence.map(entry => entry.text)).toEqual(['Conclusion after boundary']);
  expect(unavailable.coverage.sessionsRead).toBe(1);
  expect(unavailable.coverage.sessionsSkipped).toBe(0);

  const beforeWindow = await collectImprovementEvidence({
    ...input, sessions, read: async () => page([]),
    conversation: session => ({
      status: 'ok', sessionId: session.sessionId, cliId: 'traex', offset: 0, limit: 200, total: 1, hasMore: false,
      messages: [{ id: 'turn-0', role: 'user', turnAtMs: from - 100, turnIndex: 0, text: 'older context' }],
    }),
    sessionReplies: () => [{ messageId: 'om_final', responseKind: 'final' as const, at: from + 100, text: 'Conclusion after boundary' }],
  });
  expect(beforeWindow.evidence.map(entry => entry.text)).toEqual(['Conclusion after boundary', 'older context']);
  expect(beforeWindow.coverage.sessionsRead).toBe(1);
});

it('does not duplicate a group interactive final card and its persisted session reply', async () => {
  const card = { elements: [{ tag: 'markdown', content: 'Root cause: config mismatch' }] };
  const read: ReadLark = async () => page([
    { ...message('oc_bound', 'om_final', ''), msg_type: 'interactive', body: { content: JSON.stringify(card) } },
  ]);
  const sessions = [{
    sessionId: 'sess-1', larkAppId: input.appId, chatType: 'group', chatId: 'oc_bound',
    rootMessageId: 'om_root', ownerOpenId: input.owner, createdAt: new Date(from).toISOString(),
  }] as Session[];
  const { evidence } = await collectImprovementEvidence({
    ...input, groups: ['oc_bound'], sessions, read,
    conversation: session => ({
      status: 'ok', sessionId: session.sessionId, cliId: 'traex', offset: 0, limit: 200, total: 1, hasMore: false,
      messages: [{ id: 'turn-0', role: 'user', turnAtMs: from + 50, turnIndex: 0, text: 'question' }],
    }),
    sessionReplies: () => [{ messageId: 'om_final', responseKind: 'final' as const, at: from + 60, text: 'Root cause: config mismatch' }],
  });
  expect(evidence.filter(entry => entry.messageId === 'om_final')).toHaveLength(1);
});

it('marks coverage truncated when a long conclusion exceeds the bounded chunk count', async () => {
  const sessions = [{ sessionId: 'sess-1', larkAppId: input.appId, chatType: 'p2p', ownerOpenId: input.owner }] as Session[];
  const longConclusion = `HEAD_MARKER ${'x'.repeat(6_000)} TAIL_CONCLUSION`;
  const { evidence, coverage } = await collectImprovementEvidence({
    ...input, sessions, read: async () => page([]),
    conversation: session => ({
      status: 'ok', sessionId: session.sessionId, cliId: 'traex', offset: 0, limit: 200, total: 1, hasMore: false,
      messages: [{ id: 'turn-0', role: 'user', turnAtMs: from + 50, turnIndex: 0, text: 'question' }],
    }),
    sessionReplies: () => [{ messageId: 'om_long', responseKind: 'final' as const, at: from + 100, text: longConclusion }],
  });
  const chunks = evidence.filter(entry => entry.messageId === 'om_long');
  expect(chunks).toHaveLength(4);
  expect(chunks[0]!.text).toContain('HEAD_MARKER');
  expect(chunks.at(-1)!.text).toContain('TAIL_CONCLUSION');
  expect(coverage.truncated).toBe(true);
});

it('keeps the bound groups when the optional expansion selector cannot produce a result', async () => {
  const read: ReadLark = async (resource, params) => resource === 'chats'
    ? page([{ chat_id: 'oc_candidate' }])
    : page([message(params.get('container_id')!, 'om_item', 'Example')]);
  const { evidence, coverage } = await collectImprovementEvidence({ ...input, groups: ['oc_bound'], expansion: all, read,
    selectExpansionChats: async () => undefined });
  expect(evidence.map(entry => entry.chatId)).toEqual(['oc_bound']);
  expect(coverage.chatsSkipped).toEqual([
    { chatId: '', reason: 'expansion_selection_unavailable' },
    { chatId: 'oc_candidate', reason: 'selection_unavailable' },
  ]);
});


it('finds activity in replies under an older topic before deciding whether to select a group', async () => {
  const candidate = 'oc_old_thread';
  const sessions = [{
    sessionId: 'session-old', larkAppId: input.appId, chatId: candidate, chatType: 'group',
    rootMessageId: 'om_old_root', createdAt: new Date(from - 86_400_000).toISOString(),
  }] as Session[];
  const read: ReadLark = async (resource, params) => {
    if (resource === 'chats') return page([{ chat_id: candidate }]);
    if (resource === 'message') return page([message(candidate, 'om_old_root', 'Old root', { thread_id: 'omt_old', sender: { id: input.appId } })]);
    if (params.get('container_id') === 'omt_old') return page([message(candidate, 'om_fresh_reply', 'Current feedback', { parent_id: 'om_old_root' })]);
    return page([]);
  };
  const { evidence, coverage } = await collectImprovementEvidence({ ...input, sessions, expansion: all, read,
    conversation: () => ({ status: 'unsupported' }) as never,
    selectExpansionChats: async payload => {
      expect(JSON.parse(payload).chats).toEqual([expect.objectContaining({ chatId: candidate, messageCount: 1, repliesToBot: 1, snippets: ['Current feedback'] })]);
      return [candidate];
    } });
  expect(evidence.map(entry => entry.text)).toEqual(['Current feedback']);
  expect(coverage.expansionDirectory).toEqual({ active: 1, shown: 1, selected: 1 });
});


it('retains evidence from each bound and selected chat even when private sessions fill the byte budget', async () => {
  const sessions = Array.from({ length: 3 }, (_, i) => ({
    sessionId: `private-${i}`, larkAppId: input.appId, chatType: 'p2p', ownerOpenId: input.owner,
  })) as Session[];
  let selectedReads = 0;
  const read: ReadLark = async (resource, params) => {
    if (resource === 'chats') return page([{ chat_id: 'oc_selected' }]);
    const chatId = params.get('container_id')!;
    if (chatId === 'oc_selected') selectedReads++;
    return page([message(chatId, `om_feedback_${chatId}`, 'Group feedback'.padEnd(1200, 'g'))]);
  };
  const { evidence, coverage } = await collectImprovementEvidence({
    ...input, groups: ['oc_bound'], sessions, read, expansion: all, selectExpansionChats: async () => ['oc_selected'],
    conversation: session => ({
      status: 'ok', sessionId: session.sessionId, cliId: 'codex', offset: 0, limit: 100, total: 100, hasMore: false,
      messages: Array.from({ length: 100 }, (_, i) => ({
        id: `turn-${i}`, role: 'user', turnAtMs: from + 50, turnIndex: i, text: 'p'.repeat(1_200),
      })),
    }),
  });
  expect(evidence.filter(entry => entry.chatId).map(entry => entry.chatId)).toEqual(['oc_bound', 'oc_selected']);
  expect(selectedReads).toBe(2);
  expect(coverage.truncated).toBe(true);
});

it('keeps session final conclusions ahead of group history noise in the evidence budget', async () => {
  const sessions = [{ sessionId: 'sess-priority', larkAppId: input.appId, chatType: 'p2p', ownerOpenId: input.owner }] as Session[];
  const read: ReadLark = async (_resource, params) => {
    if (params.get('container_id') !== 'oc_bound') return page([]);
    const start = Number(params.get('page_token') ?? '0');
    return page(Array.from({ length: 50 }, (_, i) => message('oc_bound', `om_noise_${start * 50 + i}`, 'n'.repeat(1200))),
      start < 4 ? String(start + 1) : undefined);
  };
  const { evidence, coverage } = await collectImprovementEvidence({
    ...input, groups: ['oc_bound'], sessions, read,
    conversation: session => ({
      status: 'ok', sessionId: session.sessionId, cliId: 'traex', offset: 0, limit: 200, total: 0, hasMore: false, messages: [],
    }),
    sessionReplies: () => [{ messageId: 'om_final', responseKind: 'final' as const, at: from + 100,
      text: `SESSION_FINAL_MARKER ${'c'.repeat(4_000)}` }],
  });
  expect(evidence.some(entry => entry.text.includes('SESSION_FINAL_MARKER'))).toBe(true);
  expect(coverage.truncated).toBe(true);
});

it('keeps session final replies even when the transcript projection alone exhausts the evidence budget', async () => {
  const sessions = [{ sessionId: 'sess-transcript', larkAppId: input.appId, chatType: 'p2p', ownerOpenId: input.owner }] as Session[];
  const { evidence, coverage } = await collectImprovementEvidence({
    ...input, sessions, read: async () => page([]),
    conversation: session => ({
      status: 'ok', sessionId: session.sessionId, cliId: 'claude-code', offset: 0, limit: 200, total: 200, hasMore: false,
      messages: Array.from({ length: 200 }, (_, i) => ({
        id: `turn-${i}`, role: 'agent', turnAtMs: from + 50, turnIndex: i, text: 't'.repeat(1_200),
      })),
    }),
    sessionReplies: () => [{ messageId: 'om_final', responseKind: 'final' as const, at: from + 900,
      text: `FINAL_REPLY_MARKER ${'v'.repeat(1_180)}` }],
  });
  expect(evidence.some(entry => entry.text.includes('FINAL_REPLY_MARKER'))).toBe(true);
  expect(evidence.some(entry => entry.text.startsWith('tttt'))).toBe(true);
  expect(coverage.truncated).toBe(true);
});

it('promotes a session final reply to the group anchor slot when the group message shares its message id', async () => {
  const card = { elements: [{ tag: 'markdown', content: 'Root cause: config mismatch' }] };
  const read: ReadLark = async () => page([
    { ...message('oc_bound', 'om_final', ''), msg_type: 'interactive', body: { content: JSON.stringify(card) } },
  ]);
  const sessions = [{
    sessionId: 'sess-anchor', larkAppId: input.appId, chatType: 'group', chatId: 'oc_bound',
    rootMessageId: 'om_root', ownerOpenId: input.owner, createdAt: new Date(from).toISOString(),
  }] as Session[];
  const { evidence } = await collectImprovementEvidence({
    ...input, groups: ['oc_bound'], sessions, read,
    conversation: () => ({
      status: 'ok', sessionId: 'sess-anchor', cliId: 'traex', offset: 0, limit: 200, total: 0, hasMore: false, messages: [],
    }),
    sessionReplies: () => [{ messageId: 'om_final', responseKind: 'final' as const, at: from + 60, text: 'Root cause: config mismatch' }],
  });
  const copies = evidence.filter(entry => entry.messageId === 'om_final');
  expect(copies).toHaveLength(1);
  expect(copies[0]!.chatId).toBe('oc_bound');
  expect(copies[0]!.source).toBe('oncall');
});


it('excludes local transcripts of unselected groups as well as their full chat history', async () => {
  const sessions = ['oc_bound', 'oc_selected', 'oc_unselected'].map(chatId => ({
    sessionId: chatId, larkAppId: input.appId, chatId, chatType: 'group', scope: 'chat',
  })) as Session[];
  const conversation = vi.fn((session: Session) => ({
    status: 'ok' as const, sessionId: session.sessionId, cliId: 'codex' as const, offset: 0, limit: 100, total: 1, hasMore: false,
    messages: [{ id: 'turn', role: 'user' as const, turnAtMs: from + 50, turnIndex: 0, text: session.chatId }],
  }));
  const read: ReadLark = async (resource, params) => resource === 'chats'
    ? page([{ chat_id: 'oc_selected' }, { chat_id: 'oc_unselected' }])
    : page([message(params.get('container_id')!, 'om_item', 'Group feedback')]);
  await collectImprovementEvidence({ ...input, groups: ['oc_bound'], sessions, expansion: all, read, conversation,
    selectExpansionChats: async () => ['oc_selected'] });
  expect(conversation.mock.calls.map(([session]) => session.chatId)).toEqual(['oc_bound', 'oc_selected']);
});

it('caps unique model-selected expansion groups and marks the omitted suffix', async () => {
  const candidates = Array.from({ length: 30 }, (_, index) => `oc_group_${index}`);
  const ranked = [...candidates].reverse();
  const reads = new Map<string, number>();
  const read: ReadLark = async (resource, params) => {
    if (resource === 'chats') return page(candidates.map(chat_id => ({ chat_id })));
    const chatId = params.get('container_id')!;
    reads.set(chatId, (reads.get(chatId) ?? 0) + 1);
    return page([message(chatId, `om_${chatId}`, `Feedback from ${chatId}`)]);
  };
  const { evidence, coverage } = await collectImprovementEvidence({ ...input, expansion: all, read,
    selectExpansionChats: async () => [...ranked, ...ranked.slice(0, 5)] });
  expect(coverage.expansionDirectory).toEqual({ active: 30, shown: 30, selected: 24, picked: 30 });
  expect(coverage.chatsRead).toBe(24);
  expect([...reads.values()].filter(count => count === 2)).toHaveLength(24);
  expect(evidence.filter(entry => entry.source === 'expansion').map(entry => entry.chatId)).toEqual(ranked.slice(0, 24));
  expect(coverage.chatsSkipped).toEqual(ranked.slice(24).map(chatId => ({ chatId, reason: 'expansion_selection_limit' })));
  expect(coverage.truncated).toBe(true);
});

it('uses only three reads per group while constructing an endlessly paged directory', async () => {
  let reads = 0;
  const read: ReadLark = async (resource) => {
    if (resource === 'chats') return page([{ chat_id: 'oc_candidate' }]);
    const current = reads++;
    return page(Array.from({ length: 50 }, (_, index) => message('oc_candidate', `om_${current * 50 + index}`, 'Directory sample')), String(current));
  };
  const { coverage } = await collectImprovementEvidence({ ...input, expansion: all, read,
    selectExpansionChats: async () => [] });
  expect(reads).toBe(3);
  expect(coverage.expansionDirectory).toEqual({ active: 1, shown: 1, selected: 0 });
  expect(coverage.truncated).toBe(true);
});

it('shares a bounded history-read budget and preserves bound-group anchors under a large directory', async () => {
  const bound = Array.from({ length: 26 }, (_, index) => `oc_bound_${index}`);
  const candidates = Array.from({ length: 600 }, (_, index) => `oc_group_${index}`);
  let historyReads = 0;
  const boundReads = new Map<string, number>();
  const read: ReadLark = async (resource, params) => {
    if (resource === 'chats') return page(candidates.map(chat_id => ({ chat_id })));
    historyReads++;
    const chatId = params.get('container_id')!;
    const current = (boundReads.get(chatId) ?? 0) + 1;
    boundReads.set(chatId, current);
    if (chatId === bound[0]) {
      return page(Array.from({ length: 50 }, (_, index) => message(chatId, `om_${current}_${index}`, 'Multi-page bound evidence')), String(current));
    }
    return page([message(chatId, `om_${chatId}`, `Feedback from ${chatId}`)]);
  };
  const { evidence, coverage } = await collectImprovementEvidence({ ...input, groups: bound, expansion: all, read,
    selectExpansionChats: async () => [] });
  expect(historyReads).toBe(512);
  expect(coverage.chatsSkipped).toContainEqual({ chatId: candidates.at(-1), reason: 'directory_read_budget' });
  expect(coverage.chatsSkipped).toContainEqual({ chatId: bound[0], reason: 'history_read_budget' });
  expect(coverage.chatsRead).toBe(bound.length);
  expect(boundReads.get(bound[0]!)).toBeGreaterThan(1);
  expect(bound.every(chatId => (boundReads.get(chatId) ?? 0) > 0)).toBe(true);
  expect(new Set(evidence.filter(entry => entry.source === 'oncall').map(entry => entry.chatId)).size).toBe(bound.length);
  expect(coverage.truncated).toBe(true);
});

it('fits 26 bound and 24 selected anchors before spending any detail reads', async () => {
  const bound = Array.from({ length: 26 }, (_, index) => `oc_bound_${index}`);
  const candidates = Array.from({ length: 600 }, (_, index) => `oc_group_${index}`);
  const read: ReadLark = async (resource, params) => {
    if (resource === 'chats') return page(candidates.map(chat_id => ({ chat_id })));
    const chatId = params.get('container_id')!;
    return page([message(chatId, `om_${chatId}`, 'Anchor evidence')]);
  };
  const { evidence, coverage } = await collectImprovementEvidence({ ...input, groups: bound, expansion: all, read,
    selectExpansionChats: async payload => JSON.parse(payload).chats.slice(0, 24).map((chat: { chatId: string }) => chat.chatId) });
  expect(coverage.chatsRead).toBe(50);
  expect(coverage.expansionDirectory?.selected).toBe(24);
  expect(new Set(evidence.filter(entry => entry.source === 'oncall').map(entry => entry.chatId)).size).toBe(26);
  expect(new Set(evidence.filter(entry => entry.source === 'expansion').map(entry => entry.chatId)).size).toBe(24);
});

it('reserves actual evidence reads for selected groups when no bound group exists', async () => {
  const candidates = Array.from({ length: 600 }, (_, index) => `oc_group_${index}`);
  const reads = new Map<string, number>();
  const read: ReadLark = async (resource, params) => {
    if (resource === 'chats') return page(candidates.map(chat_id => ({ chat_id })));
    const chatId = params.get('container_id')!;
    reads.set(chatId, (reads.get(chatId) ?? 0) + 1);
    return page([message(chatId, `om_${chatId}`, `Selected evidence ${chatId}`)]);
  };
  const { evidence, coverage } = await collectImprovementEvidence({ ...input, expansion: all, read,
    selectExpansionChats: async payload => JSON.parse(payload).chats.slice(0, 24).map((chat: { chatId: string }) => chat.chatId) });
  expect(coverage.expansionDirectory?.selected).toBe(24);
  expect(evidence.filter(entry => entry.source === 'expansion')).toHaveLength(24);
  expect([...reads.values()].filter(count => count >= 2)).toHaveLength(24);
  expect(coverage.chatsRead).toBe(24);
  expect(coverage.truncated).toBe(true);
});

it('does not report a coverage gap when the last message exactly fills the evidence budget', async () => {
  const source = 'oncall';
  const overhead = Buffer.byteLength(improvementEvidenceJson({ id: '0'.repeat(24), text: '', at: from, source })) + 1;
  const budget = IMPROVEMENT_ANALYZER_INPUT_LIMIT - REVIEW_ENVELOPE_BYTES + 1;
  const fullItems = Math.floor(budget / (overhead + 1_200));
  const remaining = budget - fullItems * (overhead + 1_200);
  const texts = [...Array.from({ length: fullItems }, () => 'e'.repeat(1_200)), 'r'.repeat(remaining - overhead)];
  const chatId = 'oc_exact';
  const read: ReadLark = async (_resource, params) => {
    const start = Number(params.get('page_token') ?? '0');
    return page(texts.slice(start, start + 50).map((value, index) => message(chatId, `om_${start + index}`, value)),
      start + 50 < texts.length ? String(start + 50) : undefined);
  };
  const { evidence, coverage } = await collectImprovementEvidence({ ...input, groups: [chatId], read });
  expect(evidence).toHaveLength(texts.length);
  expect(coverage).toMatchObject({ chatsRead: 1, chatsSkipped: [], truncated: false });
});

it('does not double-count a long final reply that is also present as transcript narration', async () => {
  const longReply = Array.from({ length: 20 }, (_, index) =>
    `Line ${index + 1}: ` + 'conclusion detail '.repeat(12)).join('\n');
  const sessions = [{ sessionId: 'sess-1', larkAppId: input.appId, chatType: 'p2p', ownerOpenId: input.owner }] as Session[];
  const { evidence } = await collectImprovementEvidence({
    ...input, sessions, read: async () => page([]),
    conversation: () => ({
      status: 'ok', sessionId: 'sess-1', cliId: 'traex', offset: 0, limit: 200, total: 3, hasMore: false,
      messages: [
        { id: 'turn-0-prompt', role: 'user', turnAtMs: from + 50, turnIndex: 0, text: 'question' },
        { id: 'turn-0-say', role: 'agent', turnAtMs: from + 100, turnIndex: 0, text: longReply },
        { id: 'turn-1-say', role: 'agent', turnAtMs: from + 200, turnIndex: 1, text: 'Distinct earlier narration' },
      ],
    }),
    sessionReplies: () => [{ messageId: 'om_long_final', responseKind: 'final' as const, at: from + 100, text: longReply }],
  });
  const replyChunks = evidence.filter(entry => entry.messageId === 'om_long_final');
  expect(replyChunks).toHaveLength(4);
  expect(replyChunks.every(entry => entry.turnIndex === 0)).toBe(true);
  expect(evidence.filter(entry => entry.text.includes('conclusion detail'))).toHaveLength(4);
  expect(evidence.map(entry => entry.text)).toContain('question');
  expect(evidence.map(entry => entry.text)).toContain('Distinct earlier narration');
});

it('dedupes truncated transcript narration against its full persisted final reply', async () => {
  const longReply = Array.from({ length: 20 }, (_, index) =>
    `Line ${index + 1}: ` + 'conclusion detail '.repeat(12)).join('\n');
  const narration = `${longReply.slice(0, 1_499)}…`;
  const sessions = [{ sessionId: 'sess-1', larkAppId: input.appId, chatType: 'p2p', ownerOpenId: input.owner }] as Session[];
  const { evidence } = await collectImprovementEvidence({
    ...input, sessions, read: async () => page([]),
    conversation: () => ({
      status: 'ok', sessionId: 'sess-1', cliId: 'traex', offset: 0, limit: 200, total: 1, hasMore: false,
      messages: [{ id: 'turn-2-say', role: 'agent', turnAtMs: from + 100, turnIndex: 2, text: narration, truncated: true }],
    }),
    sessionReplies: () => [{ messageId: 'om_full_final', responseKind: 'final' as const, at: from + 100, text: longReply }],
  });
  expect(evidence).toHaveLength(4);
  expect(evidence.every(entry => entry.messageId === 'om_full_final' && entry.turnIndex === 2)).toBe(true);
});

it('does not treat a natural ellipsis narration as a truncated copy of the final reply', async () => {
  const sessions = [{ sessionId: 'sess-1', larkAppId: input.appId, chatType: 'p2p', ownerOpenId: input.owner }] as Session[];
  const { evidence } = await collectImprovementEvidence({
    ...input, sessions, read: async () => page([]),
    conversation: () => ({
      status: 'ok', sessionId: 'sess-1', cliId: 'traex', offset: 0, limit: 200, total: 1, hasMore: false,
      messages: [{ id: 'turn-0-say', role: 'agent', turnAtMs: from + 100, turnIndex: 0, text: 'Root cause: …' }],
    }),
    sessionReplies: () => [{ messageId: 'om_final', responseKind: 'final' as const, at: from + 100, text: 'Root cause: config mismatch' }],
  });
  expect(evidence.map(entry => entry.text)).toEqual(expect.arrayContaining(['Root cause: …', 'Root cause: config mismatch']));
  expect(evidence.find(entry => entry.messageId === 'om_final')?.turnIndex).toBeUndefined();
});

it('pairs repeated identical final replies with distinct transcript turns', async () => {
  const sessions = [{ sessionId: 'sess-1', larkAppId: input.appId, chatType: 'p2p', ownerOpenId: input.owner }] as Session[];
  const { evidence } = await collectImprovementEvidence({
    ...input, sessions, read: async () => page([]),
    conversation: () => ({
      status: 'ok', sessionId: 'sess-1', cliId: 'traex', offset: 0, limit: 200, total: 2, hasMore: false,
      messages: [
        { id: 'turn-0-say', role: 'agent', turnAtMs: from + 100, turnIndex: 0, text: 'Done' },
        { id: 'turn-1-say', role: 'agent', turnAtMs: from + 200, turnIndex: 1, text: 'Done' },
      ],
    }),
    sessionReplies: () => [
      { messageId: 'om_reply_0', responseKind: 'final' as const, at: from + 100, text: 'Done' },
      { messageId: 'om_reply_1', responseKind: 'final' as const, at: from + 200, text: 'Done' },
    ],
  });
  const replies = evidence.filter(entry => entry.messageId?.startsWith('om_reply_'));
  expect(replies.map(entry => entry.turnIndex)).toEqual([0, 1]);
  expect(evidence).toHaveLength(2);
});

it('leaves a final reply unattributed when turn activity timestamps are ambiguous', async () => {
  const sessions = [{ sessionId: 'sess-1', larkAppId: input.appId, chatType: 'p2p', ownerOpenId: input.owner }] as Session[];
  const { evidence } = await collectImprovementEvidence({
    ...input, sessions, read: async () => page([]),
    conversation: () => ({
      status: 'ok', sessionId: 'sess-1', cliId: 'traex', offset: 0, limit: 200, total: 2, hasMore: false,
      messages: [
        { id: 'turn-0-say', role: 'agent', turnAtMs: from + 100, turnIndex: 0, text: 'Done' },
        { id: 'turn-1-say', role: 'agent', turnAtMs: from + 100, turnIndex: 1, text: 'Done' },
      ],
    }),
    sessionReplies: () => [{ messageId: 'om_reply', responseKind: 'final' as const, at: from + 100, text: 'Done' }],
  });
  expect(evidence.find(entry => entry.messageId === 'om_reply')?.turnIndex).toBeUndefined();
});

it('pairs latest-10 identical final replies with the newest transcript turns', async () => {
  const sessions = [{ sessionId: 'sess-1', larkAppId: input.appId, chatType: 'p2p', ownerOpenId: input.owner }] as Session[];
  const { evidence } = await collectImprovementEvidence({
    ...input, sessions, read: async () => page([]),
    conversation: () => ({
      status: 'ok', sessionId: 'sess-1', cliId: 'traex', offset: 0, limit: 200, total: 11, hasMore: false,
      messages: Array.from({ length: 11 }, (_, turn) => ({
        id: `turn-${turn}-say`, role: 'agent', turnAtMs: from + 100 + turn, turnIndex: turn, text: 'Done',
      })),
    }),
    sessionReplies: () => Array.from({ length: 11 }, (_, index) => ({
      messageId: `om_reply_${index}`, responseKind: 'final' as const, at: from + 100 + index, text: 'Done',
    })),
  });
  const replies = evidence.filter(entry => entry.messageId?.startsWith('om_reply_'));
  expect(replies.map(entry => [entry.messageId, entry.turnIndex])).toEqual(
    Array.from({ length: 10 }, (_, index) => [`om_reply_${index + 1}`, index + 1]),
  );
  expect(evidence.filter(entry => !entry.messageId).map(entry => entry.turnIndex)).toEqual([0]);
});

it('records truncated coverage and a session gap when persisted reply reading fails', async () => {
  const sessions = [{ sessionId: 'sess-1', larkAppId: input.appId, chatType: 'p2p', ownerOpenId: input.owner }] as Session[];
  const { evidence, coverage } = await collectImprovementEvidence({
    ...input, sessions, read: async () => page([]),
    conversation: () => ({
      status: 'ok', sessionId: 'sess-1', cliId: 'traex', offset: 0, limit: 200, total: 0, hasMore: false, messages: [],
    }),
    sessionReplies: () => { throw new Error('SQLITE_BUSY'); },
  });
  expect(evidence).toEqual([]);
  expect(coverage).toMatchObject({ sessionsRead: 0, sessionsSkipped: 1, truncated: true });
});

it('records truncated coverage and a session gap when persisted reply scanning is capped empty', async () => {
  const sessions = [{ sessionId: 'sess-1', larkAppId: input.appId, chatType: 'p2p', ownerOpenId: input.owner }] as Session[];
  const { evidence, coverage } = await collectImprovementEvidence({
    ...input, sessions, read: async () => page([]),
    conversation: () => ({
      status: 'ok', sessionId: 'sess-1', cliId: 'traex', offset: 0, limit: 200, total: 0, hasMore: false, messages: [],
    }),
    sessionReplies: () => ({ replies: [], truncated: true }),
  });
  expect(evidence).toEqual([]);
  expect(coverage).toMatchObject({ sessionsRead: 0, sessionsSkipped: 1, truncated: true });
});

it('keeps readable transcript evidence but marks truncated when persisted reply reading fails', async () => {
  const sessions = [{ sessionId: 'sess-1', larkAppId: input.appId, chatType: 'p2p', ownerOpenId: input.owner }] as Session[];
  const { evidence, coverage } = await collectImprovementEvidence({
    ...input, sessions, read: async () => page([]),
    conversation: () => ({
      status: 'ok', sessionId: 'sess-1', cliId: 'traex', offset: 0, limit: 200, total: 1, hasMore: false,
      messages: [{ id: 'turn-0-prompt', role: 'user', turnAtMs: from + 50, turnIndex: 0, text: 'question' }],
    }),
    sessionReplies: () => { throw new Error('SQLITE_BUSY'); },
  });
  expect(evidence.map(entry => entry.text)).toContain('question');
  expect(coverage).toMatchObject({ sessionsRead: 1, truncated: true });
});

it('keeps a non-om persisted final reply addressable by session without inventing a turn number', async () => {
  const sessions = [{ sessionId: 'sess-1', larkAppId: input.appId, chatType: 'p2p', ownerOpenId: input.owner }] as Session[];
  const { evidence } = await collectImprovementEvidence({
    ...input, sessions, read: async () => page([]),
    conversation: () => ({
      status: 'ok', sessionId: 'sess-1', cliId: 'traex', offset: 0, limit: 200, total: 0, hasMore: false, messages: [],
    }),
    sessionReplies: () => [{ messageId: 'doc:custom', responseKind: 'final' as const, at: from + 100, text: 'Conclusion' }],
  });
  expect(evidence).toHaveLength(1);
  expect(evidence[0]).toMatchObject({ source: 'session', sessionId: 'sess-1', text: 'Conclusion' });
  expect(evidence[0]!.messageId).toBeUndefined();
  expect(evidence[0]!.turnIndex).toBeUndefined();
});

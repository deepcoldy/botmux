import { expect, it, vi } from 'vitest';
import { improvementChatCandidates, IMPROVEMENT_CHAT_EXPANSION_PAGE_LIMIT } from '../src/services/oncall-improvement/collector.js';

it('keeps bound groups first and fills the 24 group budget in active order, excluding DM, duplicates, and opted-out groups', async () => {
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
  expect(result.slice(1).map(([id]) => id)).toEqual(Array.from({ length: 23 }, (_, index) => `oc_active_${index}`));
  expect(truncated).toHaveBeenCalledOnce();
});

it('stops paging as soon as eligible groups fill the remaining budget', async () => {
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
    throw new Error('Unused page');
  });
  const onFailure = vi.fn();
  const truncated = vi.fn();
  const result = [];
  for await (const candidate of improvementChatCandidates(groups, { kind: 'all', excludeChatIds: ['oc_skip'] },
    read, new AbortController().signal, onFailure, truncated)) result.push(candidate);
  expect(read).toHaveBeenCalledTimes(2);
  expect(onFailure).not.toHaveBeenCalled();
  expect(truncated).toHaveBeenCalledOnce();
  expect(result.slice(groups.length)).toEqual(['oc_first', 'oc_second', 'oc_third'].map(id => [id, 'expansion']));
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
  const result: Array<[string, string]> = [];
  for await (const candidate of improvementChatCandidates([],
    { includeRules: [{ field: 'name', op: 'contains', pattern: 'alert' }] },
    read, new AbortController().signal, vi.fn(), vi.fn())) result.push(candidate as [string, string]);
  expect(read).toHaveBeenCalledTimes(2);
  expect(result).toEqual([['oc_alert_1', 'expansion'], ['oc_alert_2', 'expansion']]);
});

it('keeps rules expansion bounded at the collector page limit and fails expansion closed', async () => {
  let cursor = 0;
  const read = vi.fn(async () => ({
    code: 0,
    data: { items: [{ chat_id: `oc_rule_${cursor}` }], has_more: true, page_token: `c${++cursor}` },
  }));
  const onFailure = vi.fn();
  const truncated = vi.fn();
  const result: Array<[string, string]> = [];
  for await (const candidate of improvementChatCandidates([],
    { includeRules: [{ field: 'name', op: 'contains', pattern: 'never-matches-xyz' }] },
    read, new AbortController().signal, onFailure, truncated)) result.push(candidate as [string, string]);
  expect(read).toHaveBeenCalledTimes(IMPROVEMENT_CHAT_EXPANSION_PAGE_LIMIT);
  expect(onFailure).toHaveBeenCalledTimes(1);
  expect(truncated).not.toHaveBeenCalled();
  expect(result).toEqual([]);
});

it('keeps broad expansion bounded when no page fills the candidate budget', async () => {
  let cursor = 0;
  const read = vi.fn(async () => ({
    code: 0,
    data: { items: [{ chat_id: `oc_dissolved_${cursor}`, chat_status: 'dissolved' }], has_more: true, page_token: `b${++cursor}` },
  }));
  const onFailure = vi.fn();
  const result: Array<[string, string]> = [];
  for await (const candidate of improvementChatCandidates([], { kind: 'all' },
    read, new AbortController().signal, onFailure, vi.fn())) result.push(candidate as [string, string]);
  expect(read).toHaveBeenCalledTimes(IMPROVEMENT_CHAT_EXPANSION_PAGE_LIMIT);
  expect(onFailure).toHaveBeenCalledTimes(1);
  expect(result).toEqual([]);
});

import { describe, expect, it } from 'vitest';
import {
  buildDispatchTaskTree, safeRequirementUrl, taskTreeDisplayTitle, recordDispatchLastReport, renderDispatchTaskTreeCard, renderDispatchTaskTreeText,
  TASK_TREE_CARD_MAX_ACTIVE_NODES, TASK_TREE_CARD_STALE_MS,
} from '../src/core/dispatch-task-tree.js';
import {
  buildDispatchTaskTreeJsonView, filterDispatchTaskTree, isDispatchTaskTree, summarizeDispatchTaskTree,
} from '../src/core/dispatch-task-tree-json.js';
import { turnReplyCardRequestBytes } from '../src/im/lark/turn-reply-card-size.js';
import { deriveSessionTaskStatus } from '../src/core/session-task-status.js';
import type { DispatchRegistry } from '../src/core/dispatch-registry.js';

const ORCH = 'orch-session';
const LOCAL = new Set(['cli_local']);

function entry(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    orchSessionId: ORCH, targetChatId: 'oc_chat', targetAppIds: ['cli_local'],
    title: '子任务', status: 'accepted', createdAt: '2026-11-03T01:00:00.000Z', ...extra,
  };
}

function tree(registry: DispatchRegistry, sessions: Array<Record<string, unknown>> = [], now?: number) {
  return buildDispatchTaskTree({
    registry, orchSessionId: ORCH, title: '主任务', sessions: sessions as never, localAppIds: LOCAL,
    deriveStatus: deriveSessionTaskStatus,
    ...(now !== undefined ? { now } : {}),
  });
}

describe('buildDispatchTaskTree', () => {
  it('lists only this session\'s dispatches, oldest first', () => {
    const t = tree({
      om_b: entry({ title: 'B', createdAt: '2026-11-03T02:00:00.000Z' }),
      om_a: entry({ title: 'A', createdAt: '2026-11-03T01:00:00.000Z' }),
      om_other: entry({ orchSessionId: 'someone-else' }),
    });
    expect(t.nodes.map(n => n.title)).toEqual(['A', 'B']);
  });

  it('maps report status, receipt and child session to a node state', () => {
    const t = tree({
      om_done: entry({ lastReport: { status: 'completed', at: 'x' } }),
      om_blocked: entry({ lastReport: { status: 'blocked', at: 'x' } }),
      om_failed: entry({ status: 'failed', errorCode: 'TRANSPORT_FAILED' }),
      om_live: entry({ status: 'dispatched' }),
      om_closed: entry({ status: 'dispatched' }),
      om_sent: entry({ status: 'dispatched' }),
    }, [
      { sessionId: 'c1', larkAppId: 'cli_local', rootMessageId: 'om_live', status: 'active' },
      { sessionId: 'c2', larkAppId: 'cli_local', rootMessageId: 'om_closed', status: 'closed' },
    ]);
    const state = Object.fromEntries(t.nodes.map(n => [n.dispatchRoot, n.state]));
    expect(state).toEqual({
      om_done: 'done', om_blocked: 'waiting', om_failed: 'failed',
      om_live: 'running', om_closed: 'closed', om_sent: 'dispatched',
    });
  });

  it('derives active child running/waiting states from SessionTaskFacts without changing report priority', () => {
    const at = Date.parse('2026-11-03T01:00:00.000Z');
    const child = (rootMessageId: string, facts: Record<string, unknown>) => ({
      sessionId: `child-${rootMessageId}`, larkAppId: 'cli_local', rootMessageId, status: 'active', taskFacts: facts,
    });
    const t = tree({
      om_working: entry({ status: 'dispatched' }),
      om_attention: entry({ status: 'dispatched' }),
      om_prompt: entry({ status: 'dispatched' }),
      om_delivered: entry({ status: 'dispatched' }),
      om_unfinished: entry({ status: 'dispatched' }),
      om_reported: entry({ status: 'dispatched', lastReport: { status: 'in_progress', at: '2026-11-03T01:01:00.000Z' } }),
    }, [
      child('om_working', { status: 'working', busySinceAt: at }),
      child('om_attention', { status: 'working', busySinceAt: at, agentAttention: { source: 'agent', reason: '请确认', at: at + 1 } }),
      child('om_prompt', { status: 'working', tuiPromptActive: true }),
      child('om_delivered', { status: 'idle', lastMessageAt: at - 1, lastTurn: { turnId: 'turn-1', outcome: 'delivered', at } }),
      child('om_unfinished', { status: 'idle', openTodos: { remaining: 2 } }),
      child('om_reported', { status: 'idle', tuiPromptActive: true }),
    ], at + 60_000);
    expect(Object.fromEntries(t.nodes.map(n => [n.dispatchRoot, n.state]))).toEqual({
      om_working: 'running', om_attention: 'waiting', om_prompt: 'waiting',
      om_delivered: 'waiting', om_unfinished: 'running', om_reported: 'running',
    });
  });

  it('does not turn an expired dormant interruption back into running', () => {
    const at = Date.parse('2026-11-03T01:00:00.000Z');
    const registry = { om_dormant: entry({ status: 'dispatched' }) };
    const sessions = [{
      sessionId: 'child-dormant', larkAppId: 'cli_local', rootMessageId: 'om_dormant', status: 'active',
      taskFacts: {
        status: 'dormant', lastMessageAt: at - 1,
        lastTurn: { turnId: 'turn-1', outcome: 'interrupted', at, errorCode: 'api_error' },
      },
    }];
    expect(tree(registry, sessions, at + 60 * 60_000).nodes[0]!.state).toBe('waiting');
    expect(tree(registry, sessions, at + TASK_TREE_CARD_STALE_MS + 1).nodes[0]!.state).toBe('dispatched');
  });

  it('a child that reports after its acceptance timed out shows its reported state', () => {
    const t = tree({ om_late: entry({ status: 'timed_out', lastReport: { status: 'in_progress', line: '开始了', at: 'x' } }) });
    expect(t.nodes[0]).toMatchObject({ state: 'running', lastLine: '开始了' });
    expect(tree({ om_late: entry({ status: 'timed_out' }) }).nodes[0]!.state).toBe('failed');
  });

  it('a re-dispatch into the topic supersedes the earlier completed report', () => {
    const reported = entry({ attemptAt: '2026-11-03T01:00:00.000Z', lastReport: { status: 'completed', line: '做完了', at: '2026-11-03T02:00:00.000Z' } });
    expect(tree({ om_a: reported }).nodes[0]).toMatchObject({ state: 'done', lastLine: '做完了' });
    const redispatched = { ...reported, status: 'accepted', attemptAt: '2026-11-03T03:00:00.000Z' };
    expect(tree({ om_a: redispatched }, [
      { sessionId: 'c', larkAppId: 'cli_local', rootMessageId: 'om_a', status: 'active' },
    ]).nodes[0]).toMatchObject({ state: 'running', lastLine: '已接单' });
  });

  it('a status-less report after a re-dispatch does not revive the earlier status', () => {
    const registry: DispatchRegistry = { om_a: entry({
      attemptAt: '2026-11-03T03:00:00.000Z',
      lastReport: { status: 'completed', line: '做完了', at: '2026-11-03T02:00:00.000Z' },
    }) };
    recordDispatchLastReport(registry, 'om_a', { content: '新任务进展', at: '2026-11-03T04:00:00.000Z' });
    expect(tree(registry, [
      { sessionId: 'c', larkAppId: 'cli_local', rootMessageId: 'om_a', status: 'active' },
    ]).nodes[0]).toMatchObject({ state: 'running', lastLine: '新任务进展' });
  });

  it('a report sent while the dispatcher was still waiting for acceptance counts', () => {
    // attemptAt is taken before the kickoff; the receipt lands after the report.
    const t = tree({ om_a: entry({
      status: 'timed_out', attemptAt: '2026-11-03T01:00:00.000Z', updatedAt: '2026-11-03T01:00:15.000Z',
      lastReport: { status: 'completed', line: '好了', at: '2026-11-03T01:00:05.000Z' },
    }) });
    expect(t.nodes[0]).toMatchObject({ state: 'done', lastLine: '好了' });
  });

  it('a child closed after reporting progress shows as closed; a finished one stays done', () => {
    const closed = [{ sessionId: 'c', larkAppId: 'cli_local', rootMessageId: 'om_a', status: 'closed' }];
    expect(tree({ om_a: entry({ lastReport: { status: 'in_progress', at: 'x' } }) }, closed).nodes[0]!.state).toBe('closed');
    expect(tree({ om_a: entry({ lastReport: { status: 'completed', at: 'x' } }) }, closed).nodes[0]!.state).toBe('done');
  });

  it('ignores a session of another bot in the same topic', () => {
    const t = tree({ om_x: entry({ status: 'dispatched' }) }, [
      { sessionId: 'c', larkAppId: 'cli_other', rootMessageId: 'om_x', status: 'active' },
    ]);
    expect(t.nodes[0]!.state).toBe('dispatched');
  });

  it('marks a child on bots this machine does not host and keeps its receipt state', () => {
    const t = tree({ om_r: entry({ targetAppIds: ['cli_remote'], status: 'accepted' }) }, [
      { sessionId: 'c', larkAppId: 'cli_remote', rootMessageId: 'om_r', status: 'closed' },
    ]);
    expect(t.nodes[0]).toMatchObject({ otherMachine: true, state: 'running', lastLine: '已接单' });
  });

  it('labels review dispatches', () => {
    expect(tree({ om_r: entry({ kind: 'review' }) }).nodes[0]!.kind).toBe('review');
  });
});

describe('recordDispatchLastReport', () => {
  it('records the first line and returns the orchestrator; a status-less report keeps the status', () => {
    const registry: DispatchRegistry = { om_a: entry({}) };
    expect(recordDispatchLastReport(registry, 'om_a', { status: 'blocked', content: '\n  等你确认方案 \n细节', at: 't1' })).toBe(ORCH);
    recordDispatchLastReport(registry, 'om_a', { content: '补充一句', at: 't2' });
    expect((registry.om_a as Record<string, unknown>).lastReport).toEqual({ status: 'blocked', line: '补充一句', at: 't2' });
  });

  it('ignores unknown roots and invalid statuses', () => {
    const registry: DispatchRegistry = { om_a: entry({}) };
    expect(recordDispatchLastReport(registry, 'om_missing', { content: 'x', at: 't' })).toBeUndefined();
    recordDispatchLastReport(registry, 'om_a', { status: 'bogus', content: 'x', at: 't' });
    expect((registry.om_a as Record<string, unknown>).lastReport).toEqual({ line: 'x', at: 't' });
  });

  it('cuts a long line to phone width', () => {
    const registry: DispatchRegistry = { om_a: entry({}) };
    recordDispatchLastReport(registry, 'om_a', { content: '长'.repeat(200), at: 't' });
    const line = ((registry.om_a as Record<string, unknown>).lastReport as { line: string }).line;
    expect(line.length).toBeLessThan(200);
    expect(line.endsWith('…')).toBe(true);
  });
});

describe('renderDispatchTaskTreeCard', () => {
  const t = buildDispatchTaskTree({
    registry: {
      om_a: entry({ title: 'fix *bold* [x](y)', lastReport: { status: 'failed', line: '<at id=all></at>', at: '2026-11-03T03:04:00.000Z' } }),
    },
    orchSessionId: ORCH, title: '主任务', requirement: { id: 'REQ-1', url: 'https://example.com/req/1' },
    sessions: [], localAppIds: LOCAL, threadIds: { om_a: 'omt_1' },
  });
  const card = renderDispatchTaskTreeCard(t, { now: new Date('2026-11-03T03:05:00.000Z') });
  const text = JSON.stringify(card);

  it('is a display-only schema 2.0 card that can be patched in place', () => {
    expect(card).toMatchObject({ schema: '2.0', config: { update_multi: true }, header: { template: 'red' } });
    const tags = new Set((card.body as { elements: Array<{ tag: string }> }).elements.map(e => e.tag));
    expect([...tags].every(tag => tag === 'markdown' || tag === 'hr')).toBe(true);
  });

  it('escapes user text so a title or report cannot inject markup or mentions', () => {
    expect(text).not.toMatch(/<at\b/);
    expect(text).not.toMatch(/<\/at>/);
    expect(text).not.toContain('[x](y)');
  });

  it('links the requirement and the child topic', () => {
    expect(text).toContain('https://example.com/req/1');
    expect(text).toContain('omt_1');
  });

  it('a requirement url cannot close its link and add markup', () => {
    const evil = 'https://x.com/a) <at id=all></at> [phish](https://evil.example)';
    const rendered = JSON.stringify(renderDispatchTaskTreeCard({ ...t, requirement: { id: 'R', url: evil } }));
    expect(rendered).not.toMatch(/<at\b/);
    expect(rendered).not.toContain('](https://evil.example)');
    expect(safeRequirementUrl('http://x.com')).toBeUndefined();
    expect(safeRequirementUrl('javascript:alert(1)')).toBeUndefined();
    expect(safeRequirementUrl('https://x.com/req/1')).toBe('https://x.com/req/1');
  });

  it('text rendering lists every node', () => {
    expect(renderDispatchTaskTreeText(t)).toContain('om_a');
  });

  it('cuts long or multi-line titles to one short line for display', () => {
    const long = '长'.repeat(500);
    const wide = buildDispatchTaskTree({
      registry: { om_a: entry({ title: `第一行\n${long}` }) },
      orchSessionId: ORCH, title: long, sessions: [], localAppIds: LOCAL,
    });
    const rendered = JSON.stringify(renderDispatchTaskTreeCard(wide));
    expect(rendered).not.toContain('长'.repeat(40));
    expect(rendered).not.toContain('\\n长');
    expect(renderDispatchTaskTreeText(wide)).not.toContain('长'.repeat(40));
    expect(wide.nodes[0]!.title).toContain(long);
    expect(taskTreeDisplayTitle('a\n b')).toBe('a b');
    expect(taskTreeDisplayTitle('😀'.repeat(41))).toBe(`${'😀'.repeat(39)}…`);
    expect(taskTreeDisplayTitle('短标题')).toBe('短标题');
    expect(taskTreeDisplayTitle('  x  ')).toBe('x');
    expect(taskTreeDisplayTitle('👨‍👩‍👧'.repeat(41))).toBe(`${'👨‍👩‍👧'.repeat(39)}…`);
    const escaped = buildDispatchTaskTree({
      registry: { om_a: entry({ title: `${'a'.repeat(38)}&bc` }), om_b: entry({ title: ' \n ' }) },
      orchSessionId: ORCH, title: 't', sessions: [], localAppIds: LOCAL,
    });
    const card = JSON.stringify(renderDispatchTaskTreeCard(escaped));
    expect(card).toContain(`${'a'.repeat(38)}&amp;…`);
    expect(card).not.toContain('****');
    expect(renderDispatchTaskTreeText(escaped)).toContain('子任务');
  });

  it('keeps a title of exactly the max length uncut', () => {
    expect(taskTreeDisplayTitle('a'.repeat(40))).toBe('a'.repeat(40));
  });

  it('joins every whitespace run, not only the first', () => {
    expect(taskTreeDisplayTitle('a\nb\nc')).toBe('a b c');
  });

  it('falls back to 编排任务 when the orchestration title is empty or blank', () => {
    for (const title of ['', ' \n ']) {
      const blank = buildDispatchTaskTree({
        registry: { om_a: entry({}) }, orchSessionId: ORCH, title, sessions: [], localAppIds: LOCAL,
      });
      const header = renderDispatchTaskTreeCard(blank).header as { title: { content: string } };
      expect(header.title.content).toBe('编排任务');
      expect(renderDispatchTaskTreeText(blank).split('\n')[0]).toMatch(/^编排任务（/);
    }
  });

  it('shows a non-empty orchestration title verbatim in the card header and text heading', () => {
    const named = buildDispatchTaskTree({
      registry: { om_a: entry({}) }, orchSessionId: ORCH, title: '主任务标题', sessions: [], localAppIds: LOCAL,
    });
    const header = renderDispatchTaskTreeCard(named).header as { title: { content: string } };
    expect(header.title.content).toBe('主任务标题');
    expect(renderDispatchTaskTreeText(named).split('\n')[0]).toMatch(/^主任务标题（/);
  });

  it('marks only non-terminal nodes whose update is older than the stale threshold', () => {
    const updatedAt = '2026-11-03T01:00:00.000Z';
    const at = Date.parse(updatedAt);
    const t = tree({
      om_old: entry({ title: '活跃旧任务', status: 'dispatched', updatedAt }),
      om_done: entry({ title: '完成旧任务', lastReport: { status: 'completed', at: updatedAt } }),
    });
    const elements = (renderDispatchTaskTreeCard(t, { now: new Date(at + TASK_TREE_CARD_STALE_MS + 1) }).body as {
      elements: Array<{ content?: string; element_id?: string }>;
    }).elements.filter(e => e.element_id);
    expect(elements.find(e => e.content?.includes('活跃旧任务'))?.content).toContain('久未更新');
    expect(elements.find(e => e.content?.includes('完成旧任务'))?.content).not.toContain('久未更新');
    const atBoundary = JSON.stringify(renderDispatchTaskTreeCard(t, { now: new Date(at + TASK_TREE_CARD_STALE_MS) }));
    expect(atBoundary).not.toContain('久未更新');
  });

  it('keeps all 20 active nodes first, shows only the latest five terminal nodes and stays below the card limit', () => {
    const base = Date.parse('2026-11-03T01:00:00.000Z');
    const registry = Object.fromEntries(Array.from({ length: 50 }, (_, i) => {
      const active = i < 10 || i >= 40;
      const at = new Date(base + i * 60_000).toISOString();
      const status = active ? (['failed', 'blocked', 'in_progress', 'pending'] as const)[i % 4] : 'completed';
      return [`om_${i}`, entry({
        title: `节点 ${i} ${'长'.repeat(500)}`, createdAt: at,
        lastReport: { status, line: '进'.repeat(500), at },
      })];
    }));
    const large = tree(registry);
    const card = renderDispatchTaskTreeCard(large, { now: new Date(base + 50 * 60_000) });
    const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
    const nodeElements = elements.filter(e => typeof e.element_id === 'string');
    const order = nodeElements.map(e => Number(String(e.content).match(/^\*\*节点 (\d+)/)?.[1]));
    expect(order).toEqual([
      ...Array.from({ length: 10 }, (_, i) => i),
      ...Array.from({ length: 10 }, (_, i) => i + 40),
      35, 36, 37, 38, 39,
    ]);
    expect(large.nodes).toHaveLength(50);
    expect(renderDispatchTaskTreeText(large)).not.toContain('已折叠');
    for (let i = 0; i < 50; i += 1) expect(renderDispatchTaskTreeText(large)).toContain(`节点 ${i} `);
    const folded = elements.filter(e => String(e.content).includes('`botmux dispatch tree`'));
    expect(folded).toHaveLength(1);
    expect(String(folded[0]!.content)).toContain('25');
    expect(Buffer.byteLength(JSON.stringify(card), 'utf8')).toBeLessThan(30_000);
  });

  it('applies the emergency active-node cap and card-size guard to an oversized all-active tree', () => {
    const registry = Object.fromEntries(Array.from({ length: TASK_TREE_CARD_MAX_ACTIVE_NODES + 30 }, (_, i) => {
      const at = new Date(Date.parse('2026-11-03T01:00:00.000Z') + i * 60_000).toISOString();
      return [`om_${i}`, entry({
        title: `活跃 ${i} ${'长'.repeat(500)}`,
        lastReport: { status: 'in_progress', line: '忙'.repeat(500), at },
      })];
    }));
    const large = tree(registry);
    const card = renderDispatchTaskTreeCard(large, { now: new Date('2026-11-03T02:00:00.000Z') });
    const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
    expect(elements.filter(e => typeof e.element_id === 'string')).toHaveLength(TASK_TREE_CARD_MAX_ACTIVE_NODES);
    expect(elements.filter(e => String(e.content).includes('`botmux dispatch tree`'))).toHaveLength(1);
    expect(large.nodes).toHaveLength(TASK_TREE_CARD_MAX_ACTIVE_NODES + 30);
    expect(Buffer.byteLength(JSON.stringify(card), 'utf8')).toBeLessThan(30_000);
  });

  it('enforces the serialized byte limit for wide graphemes, combining marks and a huge requirement URL', () => {
    const registry = Object.fromEntries(Array.from({ length: 50 }, (_, i) => {
      const at = new Date(Date.parse('2026-11-03T01:00:00.000Z') + i * 60_000).toISOString();
      const title = i === 19
        ? `组合 a${'́'.repeat(1_000_000)}`
        : '👨‍👩‍👧‍👦'.repeat(40);
      return [`om_${i}`, entry({
        title, threadId: `omt_${i}`,
        lastReport: { status: 'in_progress', line: 'x'.repeat(80), at },
      })];
    }));
    const wide = tree(registry);
    const now = new Date('2026-11-03T02:00:00.000Z');
    const card = renderDispatchTaskTreeCard(wide, { now });
    expect(Buffer.byteLength(JSON.stringify(card), 'utf8')).toBeLessThanOrEqual(30_000);
    expect(JSON.stringify(card)).toContain('已折叠');

    const hugeRequirement = {
      ...wide,
      requirement: { id: 'huge', url: `https://example.com/${'x'.repeat(40_000)}` },
    };
    const fallback = renderDispatchTaskTreeCard(hugeRequirement, { now });
    expect(Buffer.byteLength(JSON.stringify(fallback), 'utf8')).toBeLessThanOrEqual(30_000);
    expect(JSON.stringify(fallback)).toContain('`botmux dispatch tree`');
  });

  it('sizes the 30KB guard against the real Feishu request body for quote/combining-dense cards', () => {
    // The guard must measure the delivery wire, not the inner card object: the
    // card is embedded as the `content` string, so quotes/backslashes are
    // escaped a second time. A quote+combining cluster eats the 1024-byte
    // title cap while keeping many quotes; 25 such nodes with 80-quote lines
    // render an inner card near 29.7KB (an inner-only guard passes) but a wire
    // body around 34KB that Feishu rejects.
    const denseCluster = `"${'́'.repeat(24)}`; // one grapheme cluster, ~49 bytes
    const denseTitle = denseCluster.repeat(40);
    const nowMs = Date.parse('2026-11-03T02:00:00.000Z');
    const registry = Object.fromEntries(Array.from({ length: 25 }, (_, i) => {
      const at = new Date(Date.parse('2026-11-03T01:59:00.000Z') + i * 1000).toISOString();
      return [`om_${i}`, entry({
        title: denseTitle, threadId: `omt_${i}`, createdAt: at,
        lastReport: { status: 'in_progress', line: '"'.repeat(80), at },
      })];
    }));
    const dense = tree(registry, [], nowMs);
    const card = renderDispatchTaskTreeCard(dense, { now: new Date(nowMs) });
    const cardJson = JSON.stringify(card);
    // PATCH wire shape: { content: cardJson } with the double escaping.
    expect(Buffer.byteLength(JSON.stringify({ content: cardJson }), 'utf8')).toBeLessThanOrEqual(30_000);
    // Canonical repo ruler for the POST reply envelope (msg_type/content/uuid/receive).
    expect(turnReplyCardRequestBytes(cardJson, `oc_${'a'.repeat(40)}`)).toBeLessThanOrEqual(30_000);
    // The pathological tree is folded and the wire guard popped visible nodes.
    const nodeElements = (card.body as { elements: Array<Record<string, unknown>> }).elements
      .filter(e => typeof e.element_id === 'string');
    expect(nodeElements.length).toBeLessThan(20);
    expect(JSON.stringify(card)).toContain('已折叠');
  });
});

describe('dispatch task-tree JSON view', () => {
  it('summarizes every state, including zero counts', () => {
    const t = tree({
      om_done: entry({ lastReport: { status: 'completed', at: 'x' } }),
      om_blocked: entry({ lastReport: { status: 'blocked', at: 'x' } }),
      om_failed: entry({ status: 'failed', errorCode: 'X' }),
      om_live: entry({ status: 'dispatched' }),
      om_closed: entry({ status: 'dispatched' }),
      om_sent: entry({ status: 'dispatched' }),
    }, [
      { sessionId: 'c1', larkAppId: 'cli_local', rootMessageId: 'om_live', status: 'active' },
      { sessionId: 'c2', larkAppId: 'cli_local', rootMessageId: 'om_closed', status: 'closed' },
    ]);
    expect(summarizeDispatchTaskTree(t.nodes)).toEqual({
      total: 6, running: 1, waiting: 1, done: 1, failed: 1, dispatched: 1, closed: 1,
    });
  });

  it('represents an empty tree as a zero summary with no nodes', () => {
    const empty = tree({});
    expect(buildDispatchTaskTreeJsonView(empty)).toEqual({
      sessionId: ORCH,
      title: '主任务',
      summary: { total: 0, running: 0, waiting: 0, done: 0, failed: 0, dispatched: 0, closed: 0 },
      nodes: [],
    });
    expect(isDispatchTaskTree(empty)).toBe(true);
    expect(isDispatchTaskTree({ ...empty, nodes: [{}] })).toBe(false);
    expect(isDispatchTaskTree(null)).toBe(false);
    expect(isDispatchTaskTree({ orchSessionId: ORCH, title: 'x', nodes: 'nope' })).toBe(false);
  });

  it('filters to one dispatch root and recomputes the summary, keeping the requirement', () => {
    const t = buildDispatchTaskTree({
      registry: {
        om_a: entry({ title: 'A', createdAt: '2026-11-03T01:00:00.000Z' }),
        om_b: entry({ title: 'B', createdAt: '2026-11-03T02:00:00.000Z' }),
      },
      orchSessionId: ORCH, title: '主任务', requirement: { id: 'REQ-1', url: 'https://example.com/1' },
      sessions: [], localAppIds: LOCAL,
    });
    const onlyB = filterDispatchTaskTree(t, 'om_b');
    expect(onlyB.nodes.map(n => n.dispatchRoot)).toEqual(['om_b']);
    expect(onlyB.requirement).toEqual({ id: 'REQ-1', url: 'https://example.com/1' });
    expect(buildDispatchTaskTreeJsonView(onlyB)).toMatchObject({
      sessionId: ORCH,
      requirement: { id: 'REQ-1', url: 'https://example.com/1' },
      summary: { total: 1, running: 1, waiting: 0, done: 0, failed: 0, dispatched: 0, closed: 0 },
      nodes: [{ dispatchRoot: 'om_b', title: 'B', state: 'running' }],
    });
    expect(filterDispatchTaskTree(t, 'om_missing').nodes).toEqual([]);
  });

  it('never echoes registry-only fields into the JSON view', () => {
    const t = tree({
      om_a: entry({
        title: 'A', brief: 'TOP-SECRET-BRIEF', targetAppIds: ['cli_secret_app'],
        errorCode: 'SECRET_CODE', projectAttachment: { state: 'active', sourceSessionId: 'secret-session' },
        lastReport: { status: 'in_progress', line: '进展', at: '2026-11-03T03:00:00.000Z' },
      }),
    });
    const view = buildDispatchTaskTreeJsonView(t);
    const rendered = JSON.stringify(view);
    for (const secret of ['TOP-SECRET-BRIEF', 'cli_secret_app', 'SECRET_CODE', 'secret-session']) {
      expect(rendered).not.toContain(secret);
    }
    expect(Object.keys(view).sort()).toEqual(['nodes', 'sessionId', 'summary', 'title']);
    expect(Object.keys(view.nodes[0]!).sort()).toEqual([
      'dispatchRoot', 'kind', 'lastLine', 'otherMachine', 'state', 'targetChatId', 'title', 'updatedAt',
    ]);
  });
});

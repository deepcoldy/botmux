import { afterEach, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as registry from '../src/bot-registry.js';
import type { DaemonSession } from '../src/core/types.js';
import { getDaemonStreamingCardUsageSnapshot, notePublicCommentary } from '../src/core/worker-pool.js';
import { beginReplyTargetTurn } from '../src/core/reply-target.js';
import { sessionExecutionActivity } from '../src/core/session-execution-activity.js';
import { replyCardPresentation } from '../src/im/lark/turn-reply-card.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import { claudeTwoTurnTasks } from './helpers/claude-two-turn-tasks.js';

afterEach(() => vi.restoreAllMocks());

function fixture() {
  const config = { cliId: 'codex-app', taskProgressInCard: true, cotEnabled: true, noCotChats: [] as string[] };
  vi.spyOn(registry, 'getBot').mockImplementation(() => ({ config }) as any);
  const execution = { workerGeneration: 1, startedAtMs: 1, completed: false };
  const ds = {
    chatId: 'oc_chat', larkAppId: 'app_test', currentTurnId: 'om_turn', workerGeneration: 1,
    session: { cliId: 'codex-app', sessionId: 'test', rootMessageId: 'om_root', status: 'active' },
    turnDispatchAttemptHighWater: { turnId: 'om_turn', dispatchAttempt: 2 },
    replyExecutionStarts: new Map([[JSON.stringify(['om_turn', 2]), execution]]),
  } as unknown as DaemonSession;
  const snapshot = () => getDaemonStreamingCardUsageSnapshot(ds, 'codex-app');
  const add = (text: string) => notePublicCommentary(ds, 'om_turn', 2, text);
  return { ds, config, execution, snapshot, add };
}

it.each(['codex-app', 'codex'] as const)('omits plans and notes without a display turn for %s', cli => {
  const { ds, add } = fixture();
  expect(add('previous turn')).toBe(true);
  ds.currentTurnId = undefined;
  ds.turnDispatchAttemptHighWater = undefined;
  Object.assign(ds.session, { rootMessageId: undefined });
  const snapshot = getDaemonStreamingCardUsageSnapshot(ds, cli);
  expect(snapshot.commentary).toBeUndefined();
  expect(snapshot.taskProgress?.todos).toBeFalsy();
});

it.each(['codex-app', 'codex', 'traex'] as const)('never summarizes a %s plan written while this attempt was still queued', cli => {
  const home = mkdtempSync(join(tmpdir(), 'codex-summary-'));
  const key = cli === 'traex' ? 'TRAE_HOME' : 'CODEX_HOME';
  const prior = process.env[key];
  process.env[key] = home;
  try {
    const { ds, execution } = fixture();
    const id = ds.session.cliSessionId = cli === 'traex' ? '00000000-0000-7000-8000-000000000016' : 'test-plan-' + cli;
    const dir = join(home, cli === 'traex' ? 'cli' : '', 'sessions', '2026', '10', '02');
    mkdirSync(dir, { recursive: true });
    const write = (at: number, label: string) => appendFileSync(join(dir, `rollout-2026-10-02T12-00-00-${id}.jsonl`),
      JSON.stringify({ timestamp: new Date(at).toISOString(), type: 'response_item', payload: {
        type: 'function_call', name: 'update_plan', arguments: { plan: [1, 2, 3].map(n => ({
          step: label + n, status: 'pending',
        })) },
      } }) + '\n');
    ds.turnReceivedAtMs = new Map([['om_turn', 1000]]);
    execution.startedAtMs = 3000;
    write(2000, 'old');
    expect(getDaemonStreamingCardUsageSnapshot(ds, cli).taskProgress?.todos).toBeFalsy();
    write(4000, 'fresh');
    expect(getDaemonStreamingCardUsageSnapshot(ds, cli).taskProgress?.todos?.items[0].text).toBe('fresh1');
  } finally {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
    rmSync(home, { recursive: true, force: true });
  }
});

it('keeps the latest public note visible and older notes folded on the same live card', () => {
  const { add, snapshot } = fixture();
  const card = (status: 'working' | 'idle') => JSON.parse(buildStreamingCard(
    'test', 'om_root', '', 'Test', '', status, 'codex-app', 'hidden', 'nonce',
    undefined, false, false, 'zh', undefined, undefined, false, snapshot(),
  )).elements;
  expect(add('first')).toBe(true);
  expect(add('first')).toBe(false);
  expect(JSON.stringify(card('working'))).toContain('first');
  const note = '<at id=all></at> ![image](img_bad)';
  expect(add(note)).toBe(true);
  const elements = card('working');
  expect(elements).toContainEqual({ tag: 'div', text: { tag: 'plain_text', content: expect.stringContaining('<at id=all></at>') } });
  expect(JSON.stringify(elements)).not.toContain('img_bad');
  const early = elements.find((e: any) => JSON.stringify(e).includes('first'));
  expect(early).toMatchObject({ tag: 'collapsible_panel', expanded: false });
  expect(JSON.stringify(card('idle'))).not.toContain('<at id=all>');
  for (let i = 0; i < 50; i++) add('step-' + i);
  expect(snapshot().commentary).not.toContain('first');
  expect(snapshot().commentary?.at(-1)).toBe('step-49');
});

it.each(['claude-code', 'seed', 'relay', 'genius'] as const)('shows %s public progress and structured activity on the live card', cli => {
  const { ds, config, execution } = fixture();
  config.cliId = ds.session.cliId = cli;
  expect(notePublicCommentary(ds, 'om_turn', 2, '已复现问题。')).toBe(true);
  expect(notePublicCommentary(ds, 'om_turn', 2, '正在查阅代码。')).toBe(true);
  Object.assign(execution, { toolActivity: 'test' });
  const usage = getDaemonStreamingCardUsageSnapshot(ds, cli);
  expect(usage.commentary).toEqual(['已复现问题。', '正在查阅代码。']);
  expect(usage.toolActivity).toBe('test');
  const elements = JSON.parse(buildStreamingCard('test', 'om_root', '', 'Test', '', 'working', cli, 'hidden', 'nonce',
    undefined, false, false, 'zh', undefined, undefined, false, usage)).elements as any[];
  const visible = JSON.stringify(elements.filter((e: any) => e.expanded !== false));
  expect(visible).toContain('最新进展');
  expect(visible).toContain('正在查阅代码');
  expect(visible).toContain('运行测试');
  expect(visible).not.toContain('任务总结');
  const history = elements.find((e: any) => e.tag === 'collapsible_panel' && e.header?.title?.content === '此前进展');
  expect(JSON.stringify(history)).toContain('已复现问题');
});

it('shows the opening reply in an existing thread without attributing it to the root or a successor', () => {
  const { ds, add, snapshot } = fixture();
  Object.assign(ds, {
    scope: 'thread', currentTurnId: undefined, openingDisplayTurnId: 'om_turn',
    worker: { killed: false }, lastScreenStatus: 'working',
    captureIdentity: { workerGeneration: 1, revision: 1, turnId: 'om_turn', dispatchAttempt: 2 },
  });
  beginReplyTargetTurn(ds, ds.session.rootMessageId, 'om_turn');
  expect(add('checking')).toBe(true);
  expect(snapshot().commentary).toEqual(['checking']);
  expect(sessionExecutionActivity(ds, 5001)?.elapsedSeconds).toBe(5);
  expect(notePublicCommentary(ds, 'om_root', 2, 'wrong root')).toBe(false);
  ds.currentTurnId = 'om_next';
  expect(add('late')).toBe(false);
  expect(snapshot().commentary).toBeUndefined();
  expect(sessionExecutionActivity(ds, 6001)?.startedAtMs).toBeUndefined();
});

it('accepts the fresh root before beginNewTurn and fences a successor', () => {
  const { ds, add, snapshot } = fixture();
  ds.session.rootMessageId = 'om_turn';
  ds.currentTurnId = undefined;
  expect(add('fresh')).toBe(true);
  expect(snapshot().commentary).toEqual(['fresh']);
  ds.currentTurnId = 'om_next';
  expect(snapshot().commentary).toBeUndefined();
});

it('rejects commentary whose authenticated execution source belongs to another turn or attempt', () => {
  const { ds, add, snapshot } = fixture();
  // The fixture's high-water says attempt 2 for om_turn; a managed origin that
  // positively names a different turn is authoritative and must fence writes.
  ds.managedTurnOrigin = { capability: 'test', turnId: 'om_other', dispatchAttempt: 9 };
  expect(add('from-other-origin')).toBe(false);
  expect(snapshot().commentary).toBeUndefined();
  ds.managedTurnOrigin = { capability: 'test', turnId: 'om_turn', dispatchAttempt: 1 };
  expect(add('stale-origin-attempt')).toBe(false);
  expect(snapshot().commentary).toBeUndefined();
  // A matching source is accepted.
  ds.managedTurnOrigin = { capability: 'test', turnId: 'om_turn', dispatchAttempt: 2 };
  expect(add('matched-origin')).toBe(true);
  expect(snapshot().commentary).toEqual(['matched-origin']);
});

it('ignores the unified tool preference in legacy mode but honors the progress switch', () => {
  const { config, execution, snapshot } = fixture();
  const prefs = Object.assign(config, { replyCardMode: 'legacy', replyCardShowTools: false });
  Object.assign(execution, { toolActivity: 'ci' });
  expect(snapshot().toolActivity).toBe('ci');
  config.taskProgressInCard = false;
  expect(snapshot().toolActivity).toBeUndefined();
  prefs.replyCardMode = 'unified';
  prefs.taskProgressInCard = true;
  expect(replyCardPresentation(prefs, 'oc_chat').showTools).toBe(false);
});

it('isolates chat, worker, turn, attempt and terminal, and rechecks visibility at repaint', () => {
  const { ds, config, execution, snapshot, add } = fixture();
  expect(notePublicCommentary(ds, 'om_other', 2, 'other')).toBe(false);
  expect(notePublicCommentary(ds, 'om_turn', 1, 'old')).toBe(false);
  expect(add('public')).toBe(true);
  expect(snapshot().commentary).toEqual(['public']);
  expect(getDaemonStreamingCardUsageSnapshot(ds, 'codex').commentary).toBeUndefined();
  config.taskProgressInCard = false;
  expect(snapshot().commentary).toBeUndefined();
  config.taskProgressInCard = true;
  config.noCotChats.push(ds.chatId);
  expect(add('hidden')).toBe(false);
  expect(snapshot().commentary).toBeUndefined();
  config.noCotChats = [];
  ds.chatId = 'oc_elsewhere';
  expect(snapshot().commentary).toBeUndefined();
  ds.chatId = 'oc_chat';
  ds.workerGeneration = 2;
  expect(snapshot().commentary).toBeUndefined();
  ds.workerGeneration = 1;
  ds.currentTurnId = 'om_next';
  expect(snapshot().commentary).toBeUndefined();
  ds.currentTurnId = 'om_turn';
  ds.turnDispatchAttemptHighWater!.dispatchAttempt = 3;
  expect(add('old')).toBe(false);
  ds.turnDispatchAttemptHighWater!.dispatchAttempt = 2;
  execution.completed = true;
  expect(add('late')).toBe(false);
  expect(snapshot().commentary).toBeUndefined();
});

it('scopes the live Claude checklist to the displayed turn once its native start is known', () => {
  const home = mkdtempSync(join(tmpdir(), 'claude-turn-progress-'));
  const prior = process.env.HOME;
  process.env.HOME = home;
  try {
    const { ds, config, execution } = fixture();
    config.cliId = ds.session.cliId = 'claude-code';
    ds.session.sessionId = '01234567-89ab-4def-8123-456789abcdef';
    ds.session.workingDir = '/repo';
    const dir = join(home, '.claude', 'projects', '-repo');
    mkdirSync(dir, { recursive: true });
    const write = (at: number, ...statuses: string[]) => appendFileSync(join(dir, `${ds.session.sessionId}.jsonl`),
      JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { content: [{
        type: 'tool_use', id: 't', name: 'TodoWrite',
        input: { todos: statuses.map((status, i) => ({ content: `step${i}`, status })) },
      }] } }) + '\n');
    write(2000, 'completed', 'completed', 'pending', 'pending', 'pending');
    write(4000, 'completed', 'completed', 'completed', 'pending', 'pending');
    const todos = () => getDaemonStreamingCardUsageSnapshot(ds, 'claude-code').taskProgress?.todos;
    execution.startedAtMs = 3000;
    ds.turnReceivedAtMs = new Map([['om_turn', 1000]]);
    expect(todos()).toMatchObject({ done: 1, total: 3 });
    ds.replyExecutionStarts!.clear();
    ds.turnReceivedAtMs = new Map([['om_turn', 2500]]);
    expect(todos()).toMatchObject({ done: 1, total: 3 });
    // No boundary at all (for example after a daemon restart): session-wide view.
    ds.turnReceivedAtMs = undefined;
    expect(todos()).toMatchObject({ done: 3, total: 5 });
  } finally {
    if (prior === undefined) delete process.env.HOME;
    else process.env.HOME = prior;
    rmSync(home, { recursive: true, force: true });
  }
});

it('starts the second question of a topic at its own steps on the streaming card', () => {
  const home = mkdtempSync(join(tmpdir(), 'claude-second-question-'));
  const prior = process.env.HOME;
  process.env.HOME = home;
  try {
    const { ds, config, execution } = fixture();
    config.cliId = ds.session.cliId = 'claude-code';
    ds.session.sessionId = '01234567-89ab-4def-8123-456789abcdef';
    ds.session.workingDir = '/repo';
    const start = execution.startedAtMs = Date.parse('2026-12-22T10:00:00Z');
    const tasks = claudeTwoTurnTasks(home, ds.session.sessionId, '/repo', start);
    tasks.finishFirst(1, 2, 3, 4, 5);
    for (let id = 6; id <= 10; id++) tasks.create(start + 1_000, id, `second-${id}`);
    for (const id of [6, 7, 8]) tasks.update(start + 2_000, id, 'completed');
    const planElements = () => {
      const usage = getDaemonStreamingCardUsageSnapshot(ds, 'claude-code');
      return JSON.parse(buildStreamingCard('s', 'om_root', '', 'title', '', 'working', 'claude-code', 'hidden',
        undefined, undefined, undefined, undefined, 'zh', undefined, undefined, false, usage)).elements as any[];
    };
    const text = () => JSON.stringify(planElements().find((e: any) => e.element_id === 'botmux_stream_plan'));
    expect(text()).toContain('进行中 · 3/5');
    expect(text()).not.toMatch(/first|子任务|已完成前/);
    // Three more steps make the list long enough for the summarized plan; the count is this turn's too.
    for (let id = 11; id <= 13; id++) tasks.create(start + 3_000, id, `second-${id}`);
    tasks.update(start + 3_000, 9, 'completed');
    expect(text()).toContain('本轮计划 · 已完成 4/8');
    expect(text()).toContain('✓ second-8');
    expect(text()).toContain('✓ second-9');
    expect(text()).not.toContain('second-11');
    const details = JSON.stringify(planElements().find((e: any) => e.element_id === 'botmux_stream_plan_details'));
    expect(details).toContain('second-11');
    expect(details).toContain('second-13');
    expect(details).not.toMatch(/first-/);
  } finally {
    if (prior === undefined) delete process.env.HOME;
    else process.env.HOME = prior;
    rmSync(home, { recursive: true, force: true });
  }
});

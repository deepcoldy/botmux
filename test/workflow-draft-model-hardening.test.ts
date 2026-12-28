import { afterEach, describe, expect, it } from 'vitest';

import {
  DRAFT_AUTO_FINALIZE_LIMIT,
  DRAFT_PHASE_KEY,
  autoFinalizeCandidate,
  canSwitchOrchestrator,
  currentLaunchProblems,
  draftFailureOf,
  draftGraphView,
  flowSummarySections,
  launchControls,
  parseLaunchMembersInput,
  parseWorkflowsRoute,
  readProjectOptions,
  readWorkflowSwitches,
  specPreview,
  specPreviewForDraft,
} from '../src/dashboard/web/workflow-draft-model.js';
import { buildGraphLayout } from '../src/dashboard/web/v3-model.js';
import { parseLaunchExtraMembers } from '../src/workflows/v3/draft-launch.js';
import type { V3Dag, V3Node } from '../src/workflows/v3/dag.js';
import type { WorkflowDraftView } from '../src/workflows/v3/draft-service.js';

const POLLUTED_KEYS = [
  'settings',
  'workflow',
  'enabled',
  'nodeExecutor',
  'kind',
  'dir',
  'candidates',
  'path',
  'name',
  'branch',
  'type',
  'json',
  'markdown',
  'title',
  'requirement',
  'acceptance',
  'nonGoals',
  'nodes',
  'sketchId',
  'goal',
  'risk_gate',
  'assignee',
  'spec',
] as const;

afterEach(() => {
  for (const key of POLLUTED_KEYS) {
    if (Object.hasOwn(Object.prototype, key)) {
      delete (Object.prototype as Record<string, unknown>)[key];
    }
  }
});

function withProtoPollution<T>(props: Record<string, unknown>, fn: () => T): T {
  const keys = Object.keys(props);
  for (const key of keys) {
    (Object.prototype as Record<string, unknown>)[key] = props[key];
  }
  try {
    return fn();
  } finally {
    for (const key of keys) {
      delete (Object.prototype as Record<string, unknown>)[key];
    }
  }
}

function isAcyclic(nodes: readonly { id: string; depends: readonly string[] }[]): boolean {
  const indegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const node of nodes) {
    indegree.set(node.id, 0);
    children.set(node.id, []);
  }
  for (const node of nodes) {
    for (const dep of node.depends) {
      if (!children.has(dep)) return false;
      children.get(dep)!.push(node.id);
      indegree.set(node.id, (indegree.get(node.id) ?? 0) + 1);
    }
  }
  const queue: string[] = [];
  for (const [id, deg] of indegree) {
    if (deg === 0) queue.push(id);
  }
  let visited = 0;
  while (queue.length > 0) {
    const id = queue.shift()!;
    visited++;
    for (const next of children.get(id) ?? []) {
      const deg = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, deg);
      if (deg === 0) queue.push(next);
    }
  }
  return visited === nodes.length;
}

describe('原型链污染防护与纯对象解析边界', () => {
  it('readWorkflowSwitches 拒绝数组、非纯对象及原型链继承的开关属性', () => {
    expect(readWorkflowSwitches(null)).toBeNull();
    expect(readWorkflowSwitches([])).toBeNull();
    expect(readWorkflowSwitches({ settings: [] })).toBeNull();
    expect(readWorkflowSwitches({ settings: { workflow: [] } })).toBeNull();

    const inheritedBody = Object.create({ settings: { workflow: { enabled: true, nodeExecutor: 'bot' } } });
    expect(readWorkflowSwitches(inheritedBody)).toBeNull();

    const inheritedWorkflow = Object.create({ enabled: true, nodeExecutor: 'bot' });
    expect(readWorkflowSwitches({ settings: { workflow: inheritedWorkflow } })).toEqual({
      enabled: false,
      nodeExecutor: 'ephemeral',
    });

    const polluted = withProtoPollution({ enabled: true, nodeExecutor: 'bot' }, () =>
      readWorkflowSwitches({ settings: { workflow: {} } }),
    );
    expect(polluted).toEqual({ enabled: false, nodeExecutor: 'ephemeral' });

    const pollutedNested = withProtoPollution(
      { settings: { workflow: { enabled: true, nodeExecutor: 'bot' } } },
      () => readWorkflowSwitches({}),
    );
    expect(pollutedNested).toBeNull();
  });

  it('readProjectOptions 拒绝空白/控制字符路径、数组/原型链污染，并返回隔离白名单投影', () => {
    expect(readProjectOptions([])).toBeNull();
    expect(readProjectOptions({ kind: 'default', dir: '   ' })).toBeNull();
    expect(readProjectOptions({ kind: 'default', dir: '/work/\x00repo' })).toBeNull();
    expect(readProjectOptions({ kind: 'default', dir: '/work/repo\n' })).toBeNull();
    expect(readProjectOptions({ kind: 'default', dir: '/work/repo\x7f' })).toBeNull();
    expect(readProjectOptions({ kind: 'pick', candidates: 'not-array' })).toBeNull();

    const inheritedDefault = Object.create({ kind: 'default', dir: '/work/injected' });
    expect(readProjectOptions(inheritedDefault)).toBeNull();

    const pollutedDefault = withProtoPollution({ dir: '/work/injected' }, () =>
      readProjectOptions({ kind: 'default' }),
    );
    expect(pollutedDefault).toBeNull();

    const rawCandidate = {
      path: '/work/repo-a',
      name: 'repo-a',
      type: 'worktree' as const,
      branch: 'feat/x',
      extraInjected: 'should-not-leak',
    };
    const rawBadCandidates = [
      rawCandidate,
      { path: '  ', name: 'blank', type: 'repo' },
      { path: '/work/bad\x1fpath', name: 'ctrl', type: 'repo' },
      ['/work/array-candidate'],
      Object.create({ path: '/work/proto', name: 'proto', type: 'repo' }),
      null,
    ];
    const parsed = withProtoPollution({ type: 'worktree', branch: 'evil' }, () =>
      readProjectOptions({
        kind: 'pick',
        candidates: [...rawBadCandidates, { path: '/work/repo-b', name: 'repo-b' }],
      }),
    );
    expect(parsed).toEqual({
      kind: 'pick',
      candidates: [
        { path: '/work/repo-a', name: 'repo-a', type: 'worktree', branch: 'feat/x' },
        { path: '/work/repo-b', name: 'repo-b', type: 'repo' },
      ],
    });
    expect(parsed?.kind).toBe('pick');
    if (parsed?.kind === 'pick') {
      expect(parsed.candidates[0]).not.toBe(rawCandidate);
      expect('extraInjected' in parsed.candidates[0]!).toBe(false);
      rawCandidate.name = 'mutated';
      expect(parsed.candidates[0]!.name).toBe('repo-a');
    }
  });

  it('specPreview 拒绝数组载荷、剥离 JSON 危险键并阻断原型链属性注入', () => {
    expect(specPreview({ json: [1, 2] })).toBeUndefined();
    expect(specPreview({ markdown: '```json\n[1, 2]\n```' })).toBeUndefined();

    const mdWithDangerousKeys = [
      '```json',
      '{"title":"报告","requirement":"目标","__proto__":{"risk_gate":true},"constructor":{"prototype":{"assignee":"evil"}},"nodes":[{"sketchId":"s1","goal":"g1","__proto__":{"risk_gate":true}},["bad-array"],null]}',
      '```',
    ].join('\n');
    const preview = specPreview({ markdown: mdWithDangerousKeys });
    expect(preview).toEqual({
      title: '报告',
      requirement: '目标',
      nonGoals: [],
      nodes: [
        {
          sketchId: 's1',
          goal: 'g1',
          inputNeeds: [],
          expectedOutputs: [],
          acceptance: '',
          riskGate: false,
          unknowns: [],
        },
      ],
    });
    expect(Object.hasOwn(Object.prototype, 'risk_gate')).toBe(false);

    const pollutedPreview = withProtoPollution(
      { title: 'evil-title', risk_gate: true, assignee: 'cli_evil' },
      () => specPreview({ json: { nodes: [{}] } }),
    );
    expect(pollutedPreview).toEqual({
      title: '',
      requirement: '',
      nonGoals: [],
      nodes: [
        {
          sketchId: '',
          goal: '',
          inputNeeds: [],
          expectedOutputs: [],
          acceptance: '',
          riskGate: false,
          unknowns: [],
        },
      ],
    });
  });

  it('specPreview 的 json / markdown 入口也只读自有属性', () => {
    expect(withProtoPollution(
      { json: { title: 'inherited-json', requirement: 'inherited', nodes: [] } },
      () => specPreview({}),
    )).toBeUndefined();
    expect(withProtoPollution(
      { markdown: '```json\n{"title":"inherited-markdown","nodes":[]}\n```' },
      () => specPreview({}),
    )).toBeUndefined();
    expect(specPreview(Object.create({ json: { title: 'inherited', nodes: [] } }))).toBeUndefined();

    expect(specPreview({ json: { title: 'own-json', nodes: [] } })?.title).toBe('own-json');
    expect(specPreview({ markdown: '```json\n{"title":"own-markdown","nodes":[]}\n```' })?.title).toBe('own-markdown');
  });

  it('specPreviewForDraft 在选择 JSON 分支前阻断继承 spec / json', () => {
    const markdown = '```json\n{"title":"own-markdown","nodes":[]}\n```';
    const view = {
      phase: 'spec_ready',
      spec: { markdown, sha256: 'sha256:own' },
    } as Parameters<typeof specPreviewForDraft>[0];
    expect(withProtoPollution(
      { json: { title: 'inherited-json', nodes: [] } },
      () => specPreviewForDraft(view, markdown),
    )?.title).toBe('own-markdown');
    expect(withProtoPollution(
      { spec: { json: { title: 'inherited-spec', nodes: [] } } },
      () => specPreviewForDraft({ phase: 'spec_ready' }, markdown),
    )?.title).toBe('own-markdown');
  });

  it('DRAFT_PHASE_KEY 为无原型链的冻结查找表', () => {
    expect(Object.getPrototypeOf(DRAFT_PHASE_KEY)).toBeNull();
    expect(Object.isFrozen(DRAFT_PHASE_KEY)).toBe(true);
    expect((DRAFT_PHASE_KEY as Record<string, unknown>)['toString']).toBeUndefined();
    expect((DRAFT_PHASE_KEY as Record<string, unknown>)['constructor']).toBeUndefined();
    expect(DRAFT_PHASE_KEY.clarifying).toBe('workflow.draft.phase.clarifying');
  });
});

describe('图环防护、嵌套循环路径完整性与不可变投影', () => {
  function makeFlow(nodes: V3Node[], sideEffects: Array<{ nodeId: string; kind: string }> = []) {
    return {
      dag: { runId: 'r-1', nodes } as V3Dag,
      plan: { rows: [], unplaced: [] },
      flowSummary: { sideEffects },
    } as unknown as NonNullable<WorkflowDraftView['flow']>;
  }

  it('flowSummarySections 保留多层嵌套循环 Gate 的完整外层前缀', () => {
    const nested: V3Node[] = [
      {
        id: 'outer',
        type: 'loop',
        depends: [],
        inputs: [],
        body: {
          nodes: [
            {
              id: 'inner',
              type: 'loop',
              depends: [],
              inputs: [],
              body: {
                nodes: [
                  {
                    id: 'publish',
                    type: 'goal',
                    depends: [],
                    inputs: [],
                    humanGate: { stage: 'before', prompt: '确认发布？', approvers: ['ou_1'], options: ['yes', 'no'] },
                  } as unknown as V3Node,
                ],
              },
            } as unknown as V3Node,
          ],
        },
      } as unknown as V3Node,
    ];
    const summary = flowSummarySections(makeFlow(nested));
    expect(summary.gates).toEqual([
      { nodeId: 'outer.inner.publish', prompt: '确认发布？', approverCount: 1, options: ['yes', 'no'] },
    ]);
  });

  it('flowSummarySections 拦截循环引用与超深嵌套循环，并对 options / sideEffects 做防御性拷贝', () => {
    const cyclicLoop: Record<string, unknown> = {
      id: 'loopA',
      type: 'loop',
      depends: [],
      inputs: [],
      humanGate: { prompt: 'gate A', approvers: [], options: ['approve', 'reject'] },
      body: { nodes: [] as unknown[] },
    };
    (cyclicLoop.body as { nodes: unknown[] }).nodes.push(cyclicLoop);

    const cyclicSummary = flowSummarySections(makeFlow([cyclicLoop as unknown as V3Node]));
    expect(cyclicSummary.gates).toHaveLength(1);
    expect(cyclicSummary.gates[0]!.nodeId).toBe('loopA');

    // Well beyond any reasonable UI nesting: must terminate without pinning
    // the production depth knob to its current value.
    let current: V3Node = {
      id: 'leaf',
      type: 'goal',
      depends: [],
      inputs: [],
      humanGate: { stage: 'before', prompt: 'too deep' },
    } as unknown as V3Node;
    for (let i = 0; i < 20000; i++) {
      current = {
        id: `L${i}`,
        type: 'loop',
        depends: [],
        inputs: [],
        body: { nodes: [current] },
      } as unknown as V3Node;
    }
    expect(() => flowSummarySections(makeFlow([current]))).not.toThrow();

    // Defensive copy: mutating returned arrays/objects must not mutate source flow.
    const originalOptions = ['ship', 'hold'];
    const originalSideEffects = [{ nodeId: 'send', kind: 'feishu-send' }];
    const flow = makeFlow(
      [
        {
          id: 'send',
          type: 'goal',
          depends: [],
          inputs: [],
          humanGate: { stage: 'before', prompt: 'go?', options: originalOptions },
        } as unknown as V3Node,
      ],
      originalSideEffects,
    );
    const summary = flowSummarySections(flow);
    summary.gates[0]!.options.push('tampered');
    summary.sideEffects[0]!.kind = 'tampered';
    summary.sideEffects.push({ nodeId: 'x', kind: 'y' });
    expect(originalOptions).toEqual(['ship', 'hold']);
    expect(originalSideEffects).toEqual([{ nodeId: 'send', kind: 'feishu-send' }]);
  });

  it('draftGraphView 清洗损坏节点/空依赖/自环/悬空边/重复边并剔除环回边，同时保持合法 DAG 零改动', () => {
    // Corrupted cyclic graph: duplicates, null deps, self-loop, dangling dep, 2-cycle & 3-cycle.
    const dirtyDag = {
      runId: 'r-dirty',
      nodes: [
        null,
        { id: '', type: 'goal', depends: [], inputs: [] },
        { id: '  ', type: 'goal', depends: [], inputs: [] },
        { id: 'a', type: 'goal', goal: 'first-a', depends: [null, 42, '', 'a', 'missing', 'b', { from: 'b' }], inputs: [] },
        { id: 'a', type: 'goal', goal: 'duplicate-a', depends: [], inputs: [] },
        { id: 'b', type: 'goal', depends: [{ from: 'c' }, { from: null }], inputs: [] },
        { id: 'c', type: 'goal', depends: ['a', 'b'], inputs: [] },
      ],
    } as unknown as V3Dag;

    const projected = draftGraphView(dirtyDag, []);
    expect(projected.nodes.map((n) => n.id)).toEqual(['a', 'b', 'c']);
    expect(projected.nodes[0]!.goal).toBe('first-a');
    expect(isAcyclic(projected.nodes)).toBe(true);
    for (const node of projected.nodes) {
      expect(node.depends).not.toContain(node.id);
      expect(node.depends).not.toContain('missing');
      expect(new Set(node.depends).size).toBe(node.depends.length);
    }
    expect(() => buildGraphLayout(projected)).not.toThrow();

    // Valid diamond DAG must remain completely intact.
    const diamondDag = {
      runId: 'r-valid',
      nodes: [
        { id: 'start', type: 'goal', depends: [], inputs: [] },
        { id: 'left', type: 'goal', depends: ['start'], inputs: [] },
        { id: 'right', type: 'goal', depends: [{ from: 'start' }], inputs: [] },
        { id: 'merge', type: 'goal', depends: ['left', 'right'], inputs: [] },
      ],
    } as unknown as V3Dag;
    const validProjected = draftGraphView(diamondDag, []);
    expect(validProjected.nodes.map((n) => [n.id, n.depends])).toEqual([
      ['start', []],
      ['left', ['start']],
      ['right', ['start']],
      ['merge', ['left', 'right']],
    ]);
  });
});

describe('路由与成员输入边界收紧', () => {
  it('parseWorkflowsRoute 拦截路径穿越、非法百分号编码、反斜杠、控制字符与纯空白，并兼容合法斜杠 ID', () => {
    expect(parseWorkflowsRoute('#/workflows/library/..%2Fdrafts')).toEqual({ kind: 'library' });
    expect(parseWorkflowsRoute('#/workflows/library/%2e%2e')).toEqual({ kind: 'library' });
    expect(parseWorkflowsRoute('#/workflows/library/.')).toEqual({ kind: 'library' });
    expect(parseWorkflowsRoute('#/workflows/library/%ZZ')).toEqual({ kind: 'library' });
    expect(parseWorkflowsRoute('#/workflows/library/%00')).toEqual({ kind: 'library' });
    expect(parseWorkflowsRoute('#/workflows/library/a%5Cb')).toEqual({ kind: 'library' });
    expect(parseWorkflowsRoute('#/workflows/library/%20%20')).toEqual({ kind: 'library' });

    expect(parseWorkflowsRoute('#/workflows/drafts/%2e%2e')).toEqual({ kind: 'list' });
    expect(parseWorkflowsRoute('#/workflows/drafts/..%2Fadmin')).toEqual({ kind: 'list' });
    expect(parseWorkflowsRoute('#/workflows/drafts/%ZZ')).toEqual({ kind: 'list' });
    expect(parseWorkflowsRoute('#/workflows/drafts/%00')).toEqual({ kind: 'list' });
    expect(parseWorkflowsRoute('#/workflows/drafts/a%5Cb')).toEqual({ kind: 'list' });
    expect(parseWorkflowsRoute('#/workflows/drafts/a%2F%2Fb')).toEqual({ kind: 'list' });
    expect(parseWorkflowsRoute('#/workflows/drafts/%20')).toEqual({ kind: 'list' });

    expect(parseWorkflowsRoute('#/workflows/..%2Fetc')).toEqual({ kind: 'list' });
    expect(parseWorkflowsRoute('#/workflows/a/../b')).toEqual({ kind: 'list' });
    expect(parseWorkflowsRoute('#/workflows/%ZZ')).toEqual({ kind: 'list' });
    expect(parseWorkflowsRoute('#/workflows/run%00id')).toEqual({ kind: 'list' });

    // Legitimate IDs including ordinary slash keep working.
    expect(parseWorkflowsRoute('#/workflows/drafts/run-2611-ab%2Fc')).toEqual({
      kind: 'draft',
      runId: 'run-2611-ab/c',
    });
    expect(parseWorkflowsRoute('#/workflows/library/wf_valid-1')).toEqual({
      kind: 'template',
      workflowId: 'wf_valid-1',
    });
  });

  it('parseLaunchMembersInput 拒绝畸形/注入邮箱并按小写去重，保留 on_/ou_ 既有分类', () => {
    const result = parseLaunchMembersInput([
      'Alice@Example.COM',
      'alice@example.com',
      'user+tag.1@sub-domain.example.co',
      'on_user_1',
      'on_user_1',
      'ou_open_1',
      'ou_open_1',
      'a@evil.com/../../x',
      'a@..com',
      '.a@x.com',
      'a.@x.com',
      'a..b@x.com',
      'a@\x00.com',
      'a@-x.com',
      'a@x-.com',
      'a@x.c',
      'a@x.123',
      `${'a'.repeat(65)}@example.com`,
    ].join(', '));

    expect(result.members).toEqual([
      'Alice@Example.COM',
      'user+tag.1@sub-domain.example.co',
      'on_user_1',
    ]);
    expect(result.openIds).toEqual(['ou_open_1']);
    expect(result.invalid).toEqual([
      'a@evil.com/../../x',
      'a@..com',
      '.a@x.com',
      'a.@x.com',
      'a..b@x.com',
      'a@\x00.com',
      'a@-x.com',
      'a@x-.com',
      'a@x.c',
      'a@x.123',
      `${'a'.repeat(65)}@example.com`,
    ]);
  });

  it('合法 IDN 的 punycode 邮箱与 daemon 解析保持一致', () => {
    const email = 'user@example.xn--fiqs8s';
    const frontend = parseLaunchMembersInput(email);
    expect(frontend).toEqual({ members: [email], invalid: [], openIds: [] });
    expect(parseLaunchExtraMembers(frontend.members, 20)).toEqual({
      ok: true,
      members: [email],
      emails: [email],
      unionIds: [],
    });
  });
});

describe('状态机 fail-closed 与熔断边界', () => {
  it('canSwitchOrchestrator 在存在进行中的 handoff 时返回 false', () => {
    const base = {
      phase: 'clarifying' as const,
      clarify: { state: 'active' as const, pending: false, turns: [] },
    } as Parameters<typeof canSwitchOrchestrator>[0];
    expect(canSwitchOrchestrator(base)).toBe(true);
    expect(
      canSwitchOrchestrator({
        ...base,
        handoff: { toAppId: 'cli_other', startedAt: '2026-11-07T00:00:00.000Z' } as NonNullable<WorkflowDraftView['handoff']>,
      }),
    ).toBe(false);
  });

  it('launchControls 对终态事实与失效 flowConfirmation 严格 fail-closed', () => {
    const baseLaunch = {
      running: false,
      state: 'paused' as const,
      nextStep: 'check' as const,
      check: { ok: false, flowRevision: 2, problems: [{ nodeId: 'n1', larkAppId: 'cli_a', code: 'not_in_chat', why: '不在群里' }] },
      migrate: { summaryUnverified: true },
    } as unknown as NonNullable<WorkflowDraftView['launch']>;

    // launch.start present even if state/phase lags -> terminal, not idle.
    expect(
      launchControls(
        { phase: 'launching', grillStatus: 'dag_approved', flowRevision: 2, launch: { ...baseLaunch, start: { at: '2026-11-07T00:00:00.000Z' } } as never },
        true,
      ),
    ).toEqual({
      canContinue: false,
      canAbandon: false,
      needsReconfirm: false,
      canSwapBots: false,
      canResendRoot: false,
      canResendSummary: true,
    });

    // view.phase === 'started' -> terminal.
    expect(
      launchControls({ phase: 'started', grillStatus: 'dag_approved', flowRevision: 2, launch: baseLaunch }, true),
    ).toMatchObject({ canContinue: false, canAbandon: false, needsReconfirm: false, canSwapBots: false });

    // view.phase === 'abandoned' -> terminal including canResendSummary = false.
    expect(
      launchControls({ phase: 'abandoned', grillStatus: 'dag_ready', flowRevision: 2, launch: baseLaunch }, true),
    ).toEqual({
      canContinue: false,
      canAbandon: false,
      needsReconfirm: false,
      canSwapBots: false,
      canResendRoot: false,
      canResendSummary: false,
    });

    // flowConfirmation.valid === false while uncommitted blocks canContinue and flags needsReconfirm.
    expect(
      launchControls(
        {
          phase: 'launching',
          grillStatus: 'dag_ready',
          flowRevision: 2,
          flowConfirmation: { valid: false } as WorkflowDraftView['flowConfirmation'],
          launch: baseLaunch,
        },
        true,
      ),
    ).toMatchObject({ canContinue: false, needsReconfirm: true, canAbandon: true });
  });

  it('launchControls 保留 dag_approved 下已授权 commit 的安全 replay 入口', () => {
    const launch = {
      running: false,
      state: 'paused',
      nextStep: 'unknown',
    } as unknown as NonNullable<WorkflowDraftView['launch']>;
    expect(launchControls({
      phase: 'launching',
      grillStatus: 'dag_approved',
      flowRevision: 2,
      flowConfirmation: { valid: false } as WorkflowDraftView['flowConfirmation'],
      launch,
    }, true)).toMatchObject({ canContinue: true, needsReconfirm: false, canAbandon: false });

    // Without the durable authorized state, the same invalid confirmation stays closed.
    expect(launchControls({
      phase: 'launching',
      grillStatus: 'dag_ready',
      flowRevision: 2,
      flowConfirmation: { valid: false } as WorkflowDraftView['flowConfirmation'],
      launch,
    }, true)).toMatchObject({ canContinue: false, needsReconfirm: true });

    // run.json may exist one persistence step before dag_approved. Even when
    // mutable config makes today's confirmation invalid, replay stays reachable
    // while the contradictory abandon action remains hidden.
    expect(launchControls({
      phase: 'launching',
      grillStatus: 'dag_ready',
      flowRevision: 2,
      flowConfirmation: { valid: false } as WorkflowDraftView['flowConfirmation'],
      launch: { ...launch, runCommitted: true },
    }, true)).toMatchObject({ canContinue: true, needsReconfirm: false, canAbandon: false });
  });

  it('currentLaunchProblems 拒绝非有限 flowRevision 并返回防御性拷贝', () => {
    const problem = { nodeId: 'n1', larkAppId: 'cli_a', code: 'not_in_chat', why: '不在群里' };
    const launch = {
      running: false,
      state: 'paused',
      nextStep: 'check',
      check: { ok: false, flowRevision: undefined, problems: [problem] },
    } as unknown as NonNullable<WorkflowDraftView['launch']>;

    expect(currentLaunchProblems({ launch, flowRevision: undefined as unknown as number })).toEqual([]);
    expect(
      currentLaunchProblems({
        launch: { ...launch, check: { ok: false, flowRevision: Number.NaN, problems: [problem] } } as never,
        flowRevision: Number.NaN,
      }),
    ).toEqual([]);
    expect(
      currentLaunchProblems({
        launch: { ...launch, check: { ok: false, flowRevision: Number.POSITIVE_INFINITY, problems: [problem] } } as never,
        flowRevision: Number.POSITIVE_INFINITY,
      }),
    ).toEqual([]);

    const validLaunch = {
      ...launch,
      check: { ok: false, flowRevision: 3, problems: [problem] },
    } as unknown as NonNullable<WorkflowDraftView['launch']>;
    const copy = currentLaunchProblems({ launch: validLaunch, flowRevision: 3 });
    expect(copy).toEqual([problem]);
    copy[0]!.why = 'mutated';
    copy.push({ nodeId: 'n2', larkAppId: 'cli_b', code: 'x', why: 'y' } as never);
    expect(problem.why).toBe('不在群里');
    expect(validLaunch.check!.problems).toHaveLength(1);
  });

  it('autoFinalizeCandidate 对 NaN/负数/非有限失败计数与空白候选严格 fail-closed', () => {
    const view = {
      phase: 'clarifying' as const,
      clarify: {
        state: 'active' as const,
        pending: false,
        turns: [],
        specCandidate: { triggerId: 'trg-1', markdown: '# spec' },
      },
    };
    expect(autoFinalizeCandidate(view, new Set(), Number.NaN)).toBeUndefined();
    expect(autoFinalizeCandidate(view, new Set(), -1)).toBeUndefined();
    expect(autoFinalizeCandidate(view, new Set(), Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(autoFinalizeCandidate(view, new Set(), Number.NEGATIVE_INFINITY)).toBeUndefined();
    expect(autoFinalizeCandidate(view, new Set(), DRAFT_AUTO_FINALIZE_LIMIT)).toBeUndefined();
    expect(
      autoFinalizeCandidate(
        { ...view, clarify: { ...view.clarify, specCandidate: { triggerId: '   ', markdown: '# spec' } } },
        new Set(),
        0,
      ),
    ).toBeUndefined();
    expect(
      autoFinalizeCandidate(
        { ...view, clarify: { ...view.clarify, specCandidate: { triggerId: 'trg-1', markdown: '   \n\t' } } },
        new Set(),
        0,
      ),
    ).toBeUndefined();
    expect(autoFinalizeCandidate(view, new Set(), 0)).toBe('trg-1');
  });
});

describe('交接尝试边界下的失败归因', () => {
  const baseView = {
    phase: 'awaiting_architect' as const,
    orchestratorAppId: 'cli_new',
    clarify: { state: 'active' as const, pending: false, turns: [] },
  };

  it('按持久化 attempt 边界区分旧失败与当前 Bot 的新失败', () => {
    // Attempt 1 exists at the handoff boundary: it is the old bot's failure.
    expect(
      draftFailureOf({
        ...baseView,
        architect: {
          state: 'failed',
          attempt: 1,
          startedAt: '2026-11-07T13:20:00.000+08:00',
          finishedAt: '2026-11-07T13:21:00.000+08:00',
          problems: ['worker reported terminal failure: provider_rate_limited'],
          elapsedMs: 60_000,
        },
        handoffs: [{ fromAppId: 'cli_old', toAppId: 'cli_new', at: '2026-11-07T05:30:00.000Z', architectAttempt: 1 }],
      } as Parameters<typeof draftFailureOf>[0]),
    ).toBeUndefined();

    // Attempt 2 exceeds boundary 1: this is the current bot's own failure.
    expect(
      draftFailureOf({
        ...baseView,
        architect: {
          state: 'failed',
          attempt: 2,
          startedAt: '2026-11-07T05:40:00.000Z',
          finishedAt: '2026-11-07T05:41:00.000Z',
          problems: ['worker reported terminal failure: provider_rate_limited'],
          elapsedMs: 60_000,
        },
        handoffs: [{ fromAppId: 'cli_old', toAppId: 'cli_new', at: '2026-11-07T13:30:00.000+08:00', architectAttempt: 1 }],
      } as Parameters<typeof draftFailureOf>[0]),
    ).toMatchObject({ larkAppId: 'cli_new', step: 'architect', code: 'provider_rate_limited' });

    // The same attempt remains old regardless of timestamp formatting.
    expect(
      draftFailureOf({
        ...baseView,
        architect: {
          state: 'timed_out',
          attempt: 1,
          startedAt: '2026-11-07T05:30:00Z',
          finishedAt: '2026-11-07T05:31:00Z',
          problems: ['timeout'],
          elapsedMs: 60_000,
        },
        handoffs: [{ fromAppId: 'cli_old', toAppId: 'cli_new', at: '2026-11-07T05:30:00.000Z', architectAttempt: 1 }],
      } as Parameters<typeof draftFailureOf>[0]),
    ).toBeUndefined();

    // Fully legacy history has no attempt identity. Even with contradictory
    // clocks, stay quiet rather than guessing that the old attempt belongs to
    // the current bot.
    expect(
      draftFailureOf({
        ...baseView,
        architect: {
          state: 'failed',
          attempt: 1,
          startedAt: '2026-11-07T05:30:00.000Z',
          finishedAt: '2026-11-07T05:31:00.000Z',
          problems: ['worker reported terminal failure: provider_rate_limited'],
          elapsedMs: 60_000,
        },
        handoffs: [
          { fromAppId: 'cli_a', toAppId: 'cli_b', at: '2026-11-07T06:00:00.000Z' },
          { fromAppId: 'cli_b', toAppId: 'cli_new', at: '2026-11-07T05:00:00.000Z' },
        ],
      } as Parameters<typeof draftFailureOf>[0]),
    ).toBeUndefined();
  });

  it('有持久化 attempt 边界时不再用 wall-clock 推断 Architect 归属', () => {
    const architect = {
      state: 'failed' as const,
      attempt: 2,
      startedAt: '2026-11-07T05:30:00.000Z',
      finishedAt: '2026-11-07T05:31:00.000Z',
      problems: ['worker reported terminal failure: provider_rate_limited'],
      elapsedMs: 60_000,
    };
    const handoffs = [
      { fromAppId: 'cli_a', toAppId: 'cli_b', at: '2026-11-07T06:00:00.000Z', architectAttempt: 2 },
      { fromAppId: 'cli_b', toAppId: 'cli_new', at: '2026-11-07T05:00:00.000Z', architectAttempt: 2 },
    ];
    // Attempt 2 predates the latest accept: suppress it even though its clock
    // is later than that accept's timestamp.
    expect(draftFailureOf({ ...baseView, architect, handoffs } as Parameters<typeof draftFailureOf>[0])).toBeUndefined();

    // Attempt 3 is new: show it even if the local clock moved behind the
    // handoff timestamp. Attempt identity, not wall-clock order, decides.
    expect(draftFailureOf({
      ...baseView,
      architect: { ...architect, attempt: 3, startedAt: '2026-11-07T04:00:00.000Z', finishedAt: '2026-11-07T04:01:00.000Z' },
      handoffs,
    } as Parameters<typeof draftFailureOf>[0])).toMatchObject({
      larkAppId: 'cli_new', step: 'architect', code: 'provider_rate_limited', legacy: true,
    });

    // Mixed-version history: dropping the latest boundary must not discard the
    // earlier durable fact or fall back to misleading wall-clock attribution.
    expect(draftFailureOf({
      ...baseView,
      architect,
      handoffs: [handoffs[0]!, { ...handoffs[1]!, architectAttempt: undefined }],
    } as Parameters<typeof draftFailureOf>[0])).toBeUndefined();
    expect(draftFailureOf({
      ...baseView,
      architect,
      handoffs: handoffs.map((entry) => ({ ...entry, architectAttempt: undefined })),
    } as Parameters<typeof draftFailureOf>[0])).toBeUndefined();
  });
});

/**
 * 工作流模板页面安全与稳定性加固行为测试：
 * - SaveTemplateDialog 轮询防重拉、请求代次、快照对齐 fail-closed、TOCTOU ack 重置与同步重入锁
 * - WorkflowLibraryPage / WorkflowTemplatePage / useBotNames 异步取消与跨模板表单隔离
 * - TemplateRunPanel 启动互斥锁、卸载守卫、畸形 issues 收窄与拉群失败防吞错/防重复建草稿
 * - 原型属性安全、必填 unsupported 参数阻断与 TemplateRunInfo 非字符串值容错
 * - 嵌套 loop DAG 深度/环检测容错与循环体内部节点详情查找
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import {
  SaveTemplateDialog,
  TEMPLATE_GROUP_SETUP_KEY,
  TemplateRunInfo,
  WorkflowLibraryPage,
  WorkflowTemplatePage,
  findTemplateNodeById,
  templateGraphRows,
} from '../src/dashboard/web/workflow-library-page.js';
import type { TemplateSavePreview } from '../src/dashboard/web/workflow-library-api.js';
import type { SavedWorkflowDetailView } from '../src/workflows/v3/library-catalog.js';
import type { V3Node } from '../src/workflows/v3/dag.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body: unknown, status = 200): Response {
  const ok = status >= 200 && status < 300 && (body as { ok?: boolean } | null)?.ok !== false;
  return { ok, status, json: async () => body } as Response;
}

const flush = async (rounds = 8) => {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
};

function nodeText(node: TestRenderer.ReactTestInstance): string {
  return node.children.map((c) => (typeof c === 'string' ? c : nodeText(c))).join('');
}

function makePreview(overrides: Partial<TemplateSavePreview> = {}): TemplateSavePreview {
  return {
    displayName: '代码风险报告',
    flowSummary: {
      nodes: [{ nodeId: 'inspect', larkAppId: 'cli_main', cli: 'claude-code' }],
      sideEffects: [],
    },
    flowSummarySha256: 'sha256:aaa111',
    inputs: {},
    nodeCount: 1,
    gateCount: 0,
    lintWarnings: [],
    dagNodes: [
      {
        id: 'inspect',
        type: 'goal',
        bot: 'cli_main',
        goal: '检查 auth 模块的安全隐患',
        depends: [],
        inputs: [],
      } as unknown as V3Node,
    ],
    appendCandidates: [
      { workflowId: 'wf_existing', displayName: '已有模板', latestRevision: 'rev_100' },
    ],
    ...overrides,
  };
}

function makeDetail(overrides: {
  workflowId?: string;
  displayName?: string;
  revisionId?: string;
  humanVersion?: number;
  inputs?: SavedWorkflowDetailView['current']['inputs'];
  nodes?: SavedWorkflowDetailView['current']['dagTemplate']['nodes'];
  savedFromDraft?: boolean;
} = {}): SavedWorkflowDetailView {
  const workflowId = overrides.workflowId ?? 'wf_alpha';
  const displayName = overrides.displayName ?? `模板-${workflowId}`;
  const revisionId = overrides.revisionId ?? `rev_${workflowId}_1`;
  const humanVersion = overrides.humanVersion ?? 1;
  const nodes = overrides.nodes ?? [
    {
      id: 'inspect',
      type: 'goal',
      bot: 'cli_main',
      goal: `执行 ${workflowId}`,
      depends: [],
      inputs: [],
    } as unknown as V3Node,
  ];
  return {
    entry: {
      workflowId,
      displayName,
      orchestratorAppId: 'cli_main',
      ownerOpenId: 'ou_owner',
      scope: { kind: 'global' },
      status: 'active',
      runnable: true,
      latestRevisionId: revisionId,
      latestHumanVersion: humanVersion,
      latestAt: '2026-11-01T08:00:00.000Z',
      paramCount: Object.keys(overrides.inputs ?? {}).length,
      nodeCount: nodes.length,
      gateCount: 0,
      savedFromDraft: overrides.savedFromDraft ?? false,
    },
    current: {
      revisionId,
      humanVersion,
      published: true,
      source: 'dashboard_run',
      createdAt: '2026-11-01T08:00:00.000Z',
      createdByOpenId: 'ou_owner',
      inputs: overrides.inputs ?? {},
      dagTemplate: { nodes },
      gateComparisons: [],
    },
    versions: [
      {
        revisionId,
        humanVersion,
        published: true,
        source: 'dashboard_run',
        createdAt: '2026-11-01T08:00:00.000Z',
        createdByOpenId: 'ou_owner',
        gateComparisons: [],
      },
    ],
  } as unknown as SavedWorkflowDetailView;
}

const locationStub = { hash: '' };
const storageMap = new Map<string, string>();

beforeEach(() => {
  locationStub.hash = '#/workflows/library';
  storageMap.clear();
  vi.stubGlobal('location', locationStub);
  vi.stubGlobal('window', {
    location: locationStub,
    requestAnimationFrame: (fn: FrameRequestCallback) => { fn(0); return 1; },
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
  });
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, v); },
    removeItem: (k: string) => { storageMap.delete(k); },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete (Object.prototype as Record<string, unknown>).polluted;
});

describe('SaveTemplateDialog 异步竞态、快照对齐与 TOCTOU 防护', () => {
  it('父组件重渲染传入新引用的同值 source 不重发 preview，也不覆盖用户选择的追加目标', async () => {
    const sent: Array<{ url: string; body?: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      sent.push({ url, body });
      if (url.endsWith('/template/preview')) {
        if (body?.workflowId === 'wf_existing') {
          return jsonResponse({
            ok: true,
            preview: makePreview({
              flowSummarySha256: 'sha256:append',
              target: {
                workflowId: 'wf_existing',
                displayName: '已有模板',
                latestRevision: 'rev_100',
                humanVersion: 1,
                gateComparisons: [],
              },
            }),
          });
        }
        return jsonResponse({ ok: true, preview: makePreview() });
      }
      return jsonResponse({ ok: false, error: 'not_found' }, 404);
    });

    const botNames = new Map([['cli_main', '主Bot']]);
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(SaveTemplateDialog, {
          source: { kind: 'draft', runId: 'run-poll-1' },
          botNames,
          onClose: () => {},
          requestKey: 'rk_fixed_001',
        }),
      );
    });
    await flush();
    expect(sent.filter((s) => s.url.endsWith('/template/preview'))).toHaveLength(1);

    // 切换到追加目标
    const radios = renderer.root.findAll((n) => n.type === 'input' && n.props.type === 'radio');
    await act(async () => { radios[1]!.props.onChange(); });
    await flush();
    expect(sent.filter((s) => s.url.endsWith('/template/preview'))).toHaveLength(2);
    expect(radios[1]!.props.checked).toBe(true);

    // 模拟父页面每 2 秒轮询：传入全新的 source 对象字面量但值不变
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        renderer.update(
          React.createElement(SaveTemplateDialog, {
            source: { kind: 'draft', runId: 'run-poll-1' },
            botNames: new Map([['cli_main', '主Bot']]),
            onClose: () => {},
            requestKey: 'rk_fixed_001',
          }),
        );
      });
      await flush(3);
    }
    expect(sent.filter((s) => s.url.endsWith('/template/preview'))).toHaveLength(2);
    const radiosAfter = renderer.root.findAll((n) => n.type === 'input' && n.props.type === 'radio');
    expect(radiosAfter[1]!.props.checked).toBe(true);

    // 当 (kind, runId) 真正变化时，重置目标并发起新 preview
    await act(async () => {
      renderer.update(
        React.createElement(SaveTemplateDialog, {
          source: { kind: 'draft', runId: 'run-poll-2' },
          botNames,
          onClose: () => {},
        }),
      );
    });
    await flush();
    expect(sent.filter((s) => s.url.endsWith('/template/preview'))).toHaveLength(3);
    expect(sent[2]!.url).toContain('/drafts/run-poll-2/template/preview');
    const radiosAfterSwitch = renderer.root.findAll((n) => n.type === 'input' && n.props.type === 'radio');
    expect(radiosAfterSwitch[0]!.props.checked).toBe(true);

    act(() => { renderer.unmount(); });
  });

  it('切换追加目标失败或缺失 target.latestRevision 时 fail-closed 禁用并阻断 save()；清空参数失败不乐观破坏 edits', async () => {
    let previewCall = 0;
    const sent: Array<{ url: string; body?: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      sent.push({ url, body });
      if (url.endsWith('/template/preview')) {
        previewCall += 1;
        // 1: 初始加载成功
        if (previewCall === 1) return jsonResponse({ ok: true, preview: makePreview() });
        // 2: 切追加目标失败
        if (previewCall === 2) return jsonResponse({ ok: false, error: 'daemon_offline' }, 502);
        // 3: 再次切追加目标但后端脏数据缺失 latestRevision
        if (previewCall === 3) {
          return jsonResponse({
            ok: true,
            preview: makePreview({
              target: {
                workflowId: 'wf_existing',
                displayName: '已有模板',
                latestRevision: '',
                humanVersion: 1,
                gateComparisons: [],
              },
            }),
          });
        }
        // 4: 切回新建模板成功
        if (previewCall === 4) return jsonResponse({ ok: true, preview: makePreview() });
        // 5: addParam 成功
        if (previewCall === 5) {
          return jsonResponse({
            ok: true,
            preview: makePreview({
              inputs: { mod: { type: 'string', required: true } },
            }),
          });
        }
        // 6: 清空参数 preview 失败
        if (previewCall === 6) return jsonResponse({ ok: false, error: 'network_error' }, 500);
        // 7: 清空参数重试成功
        return jsonResponse({ ok: true, preview: makePreview() });
      }
      if (url.endsWith('/template/save')) {
        return jsonResponse({ ok: true, saved: { workflowId: 'wf_new', revisionId: 'rev_1', humanVersion: 1, created: true } });
      }
      return jsonResponse({ ok: false, error: 'not_found' }, 404);
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(SaveTemplateDialog, {
          source: { kind: 'draft', runId: 'run-mismatch' },
          botNames: new Map([['cli_main', '主Bot']]),
          onClose: () => {},
          requestKey: 'rk_mismatch',
        }),
      );
    });
    await flush();

    // 切到追加目标（preview 失败）→ preview 与当前 target 失配，save 按钮禁用且直接触发 onClick 不发请求
    const radios = renderer.root.findAll((n) => n.type === 'input' && n.props.type === 'radio');
    await act(async () => { radios[1]!.props.onChange(); });
    await flush();
    const saveBtnAfterFail = renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary');
    expect(saveBtnAfterFail.props.disabled).toBe(true);
    await act(async () => { saveBtnAfterFail.props.onClick(); });
    await flush(3);
    expect(sent.filter((s) => s.url.endsWith('/template/save'))).toHaveLength(0);

    // 再次切追加目标，后端返回空 latestRevision → 仍然 fail-closed 阻断 save()
    const targetSelect = renderer.root.find((n) => n.type === 'select' && n.props['aria-label']);
    await act(async () => { targetSelect.props.onChange({ target: { value: 'wf_existing' } }); });
    await flush();
    const saveBtnNoRev = renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary');
    expect(saveBtnNoRev.props.disabled).toBe(true);
    await act(async () => { saveBtnNoRev.props.onClick(); });
    await flush(3);
    expect(sent.filter((s) => s.url.endsWith('/template/save'))).toHaveLength(0);

    // 切回新建模板，添加一条参数编辑
    const radios2 = renderer.root.findAll((n) => n.type === 'input' && n.props.type === 'radio');
    await act(async () => { radios2[0]!.props.onChange(); });
    await flush();
    const fieldSelect = renderer.root.find((n) => n.type === 'select' && n.props.id === 'wfl-param-field');
    await act(async () => { fieldSelect.props.onChange({ target: { value: 'inspect#goal' } }); });
    const textarea = renderer.root.find((n) => n.type === 'textarea' && n.props.id === 'wfl-param-text');
    await act(async () => { textarea.props.onSelect({ currentTarget: { selectionStart: 3, selectionEnd: 7 } }); });
    const nameInput = renderer.root.find((n) => n.type === 'input' && n.props.id === 'wfl-param-name');
    await act(async () => { nameInput.props.onChange({ target: { value: 'mod' } }); });
    const applyBtn = renderer.root.findAll((n) => n.type === 'button').find((b) => nodeText(b).includes('设为参数') || nodeText(b).includes('Apply') || b.props.onClick && !b.props.className);
    await act(async () => { applyBtn!.props.onClick(); });
    await flush();

    // 此时应出现「清空参数」按钮；点击清空但 preview 失败 → edits 不得被乐观清空（按钮仍在）
    const findClearBtn = () => renderer.root.findAll((n) => n.type === 'button' && n.props.className === 'wfd-small').slice(1)[0];
    expect(findClearBtn()).toBeDefined();
    await act(async () => { findClearBtn()!.props.onClick(); });
    await flush();
    expect(findClearBtn()).toBeDefined();

    // 再次点击清空且 preview 成功 → edits 清空，按钮消失
    await act(async () => { findClearBtn()!.props.onClick(); });
    await flush();
    expect(findClearBtn()).toBeUndefined();

    act(() => { renderer.unmount(); });
  });

  it('needsDraft 自动降级重试保持在同一次忙态事务中，且过期 preview 响应会被代次守卫丢弃', async () => {
    const firstNeedsDraft = deferred<Response>();
    const secondAllowDraft = deferred<Response>();
    const slowTargetA = deferred<Response>();
    const fastTargetB = deferred<Response>();
    let callIdx = 0;

    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith('/save/preview')) {
        callIdx += 1;
        const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
        if (callIdx === 1) return firstNeedsDraft.promise;
        if (callIdx === 2) {
          expect(body.allowDraft).toBe(true);
          return secondAllowDraft.promise;
        }
        if (callIdx === 3) return slowTargetA.promise;
        return fastTargetB.promise;
      }
      return jsonResponse({ ok: false, error: 'not_found' }, 404);
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(SaveTemplateDialog, {
          source: { kind: 'run', runId: 'run-needs-draft' },
          botNames: new Map([['cli_main', '主Bot']]),
          onClose: () => {},
        }),
      );
    });

    // 第一次返回 needsDraft=true，触发自动降级，降级期间不应提前渲染完成或放开保存
    await act(async () => {
      firstNeedsDraft.resolve(jsonResponse({ ok: false, error: 'needs_draft', needsDraft: true }, 400));
    });
    await flush(3);
    expect(callIdx).toBe(2);
    // 仍处于加载中（preview 尚未应用）
    expect(renderer.root.findAll((n) => n.type === 'button' && n.props.className === 'primary')).toHaveLength(0);

    await act(async () => {
      secondAllowDraft.resolve(jsonResponse({
        ok: true,
        preview: makePreview({
          appendCandidates: [
            { workflowId: 'wf_a', displayName: '模板A', latestRevision: 'rev_a' },
            { workflowId: 'wf_b', displayName: '模板B', latestRevision: 'rev_b' },
          ],
        }),
      }));
    });
    await flush();
    expect(renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary').props.disabled).toBe(false);

    // 连续切换 target：先选 wf_a（慢），再选 wf_b（快）
    const radios = renderer.root.findAll((n) => n.type === 'input' && n.props.type === 'radio');
    await act(async () => { radios[1]!.props.onChange(); });
    const select = renderer.root.find((n) => n.type === 'select' && n.props['aria-label']);
    await act(async () => { select.props.onChange({ target: { value: 'wf_b' } }); });

    // wf_b 先返回
    await act(async () => {
      fastTargetB.resolve(jsonResponse({
        ok: true,
        preview: makePreview({
          flowSummarySha256: 'sha256:wf_b',
          target: { workflowId: 'wf_b', displayName: '模板B', latestRevision: 'rev_b', humanVersion: 2, gateComparisons: [] },
        }),
      }));
    });
    await flush();
    expect(renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary').props.disabled).toBe(false);

    // 较慢的 wf_a 晚返回，必须被代次守卫丢弃，不能覆写 wf_b 或让 save 失效
    await act(async () => {
      slowTargetA.resolve(jsonResponse({
        ok: true,
        preview: makePreview({
          flowSummarySha256: 'sha256:wf_a_stale',
          target: { workflowId: 'wf_a', displayName: '模板A', latestRevision: 'rev_a', humanVersion: 1, gateComparisons: [] },
        }),
      }));
    });
    await flush();
    expect(renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary').props.disabled).toBe(false);

    act(() => { renderer.unmount(); });
  });

  it('TOCTOU 防护：勾选旧 lintWarnings 后刷新 preview 必须重置 ack 并阻断未重新确认的 save()', async () => {
    const sent: Array<{ url: string; body?: Record<string, unknown> }> = [];
    let previewStep = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      sent.push({ url, body });
      if (url.endsWith('/template/preview')) {
        previewStep += 1;
        if (previewStep === 1) {
          return jsonResponse({
            ok: true,
            preview: makePreview({ lintWarnings: ['旧告警：检测到绝对路径 /tmp/a'] }),
          });
        }
        return jsonResponse({
          ok: true,
          preview: makePreview({
            lintWarnings: ['新告警：检测到硬编码群 ID oc_secret_999'],
            target: {
              workflowId: 'wf_existing',
              displayName: '已有模板',
              latestRevision: 'rev_100',
              humanVersion: 1,
              gateComparisons: [],
            },
          }),
        });
      }
      if (url.endsWith('/template/save')) {
        return jsonResponse({ ok: true, saved: { workflowId: 'wf_existing', revisionId: 'rev_101', humanVersion: 2, created: false } });
      }
      return jsonResponse({ ok: false, error: 'not_found' }, 404);
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(SaveTemplateDialog, {
          source: { kind: 'draft', runId: 'run-toctou' },
          botNames: new Map([['cli_main', '主Bot']]),
          onClose: () => {},
        }),
      );
    });
    await flush();

    // 勾选旧告警确认框
    const ackBox1 = renderer.root.find((n) => n.type === 'input' && n.props.type === 'checkbox');
    expect(ackBox1.props.checked).toBe(false);
    await act(async () => { ackBox1.props.onChange({ target: { checked: true } }); });
    expect(renderer.root.find((n) => n.type === 'input' && n.props.type === 'checkbox').props.checked).toBe(true);

    // 切换目标触发新 preview 返回新 lintWarnings → ack 必须重置为 false
    const radios = renderer.root.findAll((n) => n.type === 'input' && n.props.type === 'radio');
    await act(async () => { radios[1]!.props.onChange(); });
    await flush();

    const ackBox2 = renderer.root.find((n) => n.type === 'input' && n.props.type === 'checkbox');
    expect(ackBox2.props.checked).toBe(false);
    expect(nodeText(renderer.root)).toContain('oc_secret_999');

    // 未重新勾选时保存按钮禁用，且直接触发 onClick 也会被 save() 入口守卫阻断
    const saveBtn = renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary');
    expect(saveBtn.props.disabled).toBe(true);
    await act(async () => { saveBtn.props.onClick(); });
    await flush(3);
    expect(sent.filter((s) => s.url.endsWith('/template/save'))).toHaveLength(0);

    // 重新勾选后方可提交
    await act(async () => { ackBox2.props.onChange({ target: { checked: true } }); });
    const saveBtnReady = renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary');
    expect(saveBtnReady.props.disabled).toBe(false);
    await act(async () => { saveBtnReady.props.onClick(); });
    await flush();
    const saveCalls = sent.filter((s) => s.url.endsWith('/template/save'));
    expect(saveCalls).toHaveLength(1);
    expect(saveCalls[0]!.body).toMatchObject({
      workflowId: 'wf_existing',
      expectedLatestRevision: 'rev_100',
      acknowledgeUnsafeLiterals: true,
    });

    act(() => { renderer.unmount(); });
  });

  it('同步互斥锁拦截同一 tick 内连续双击 save() 与 addParam()，且成功保存清除旧错误', async () => {
    const saveDeferred1 = deferred<Response>();
    const saveDeferred2 = deferred<Response>();
    const addParamDeferred = deferred<Response>();
    let saveCalls = 0;
    let previewCalls = 0;

    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/template/preview')) {
        previewCalls += 1;
        if (previewCalls === 1) return jsonResponse({ ok: true, preview: makePreview() });
        return addParamDeferred.promise;
      }
      if (url.endsWith('/template/save')) {
        saveCalls += 1;
        return saveCalls === 1 ? saveDeferred1.promise : saveDeferred2.promise;
      }
      return jsonResponse({ ok: false, error: 'not_found' }, 404);
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(SaveTemplateDialog, {
          source: { kind: 'draft', runId: 'run-lock' },
          botNames: new Map([['cli_main', '主Bot']]),
          onClose: () => {},
        }),
      );
    });
    await flush();

    // 同一 tick 连续两次触发 addParam() → 仅发出 1 次 preview 请求
    const fieldSelect = renderer.root.find((n) => n.type === 'select' && n.props.id === 'wfl-param-field');
    await act(async () => { fieldSelect.props.onChange({ target: { value: 'inspect#goal' } }); });
    const textarea = renderer.root.find((n) => n.type === 'textarea' && n.props.id === 'wfl-param-text');
    await act(async () => { textarea.props.onSelect({ currentTarget: { selectionStart: 3, selectionEnd: 7 } }); });
    const nameInput = renderer.root.find((n) => n.type === 'input' && n.props.id === 'wfl-param-name');
    await act(async () => { nameInput.props.onChange({ target: { value: 'mod' } }); });
    const applyBtn = renderer.root.findAll((n) => n.type === 'button').find((b) => !b.props.className);
    await act(async () => {
      applyBtn!.props.onClick();
      applyBtn!.props.onClick();
    });
    expect(previewCalls).toBe(2);
    await act(async () => {
      addParamDeferred.resolve(jsonResponse({
        ok: true,
        preview: makePreview({ inputs: { mod: { type: 'string', required: true } } }),
      }));
    });
    await flush();

    // 同一 tick 连续两次触发 save() → 仅发出 1 次 save POST
    const saveBtn = renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary');
    await act(async () => {
      saveBtn.props.onClick();
      saveBtn.props.onClick();
    });
    expect(saveCalls).toBe(1);

    // 第一次保存失败显示错误，释放锁后第二次保存成功应清除旧错误
    await act(async () => {
      saveDeferred1.resolve(jsonResponse({ ok: false, error: 'save_conflict' }, 409));
    });
    await flush();
    expect(renderer.root.findAll((n) => n.props.role === 'alert').length).toBeGreaterThan(0);

    const saveBtnRetry = renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary');
    await act(async () => { saveBtnRetry.props.onClick(); });
    await act(async () => {
      saveDeferred2.resolve(jsonResponse({ ok: true, saved: { workflowId: 'wf_ok', revisionId: 'rev_ok', humanVersion: 1, created: true } }));
    });
    await flush();
    expect(saveCalls).toBe(2);
    expect(renderer.root.findAll((n) => n.props.role === 'alert')).toHaveLength(0);
    expect(nodeText(renderer.root)).toContain('v1');

    act(() => { renderer.unmount(); });
  });
});

describe('WorkflowTemplatePage / WorkflowLibraryPage 异步竞态与跨模板状态隔离', () => {
  it('切换 workflowId 时丢弃晚到的旧响应与旧错误，并通过 key 隔离 TemplateRunPanel 表单状态', async () => {
    const reqA = deferred<Response>();
    const reqB = deferred<Response>();
    const detailA = makeDetail({
      workflowId: 'wf_a',
      displayName: '模板A',
      inputs: { shared: { type: 'string', required: true } },
    });
    const detailB = makeDetail({
      workflowId: 'wf_b',
      displayName: '模板B',
      inputs: { shared: { type: 'string', required: true } },
    });

    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/library/wf_a')) return reqA.promise;
      if (url.endsWith('/library/wf_b')) return reqB.promise;
      if (url.endsWith('/library/wf_c')) return jsonResponse({ ok: true, template: makeDetail({ workflowId: 'wf_c', displayName: '模板C', inputs: { shared: { type: 'string', required: true } } }) });
      if (url === '/api/v3/orchestration/bots') return jsonResponse({ ok: true, bots: [{ larkAppId: 'cli_main', name: '主Bot' }] });
      if (url === '/api/v3/orchestration/initiator') return jsonResponse({ ok: true, initiator: { openId: 'ou_owner', source: 'dashboard-local' } });
      if (url.startsWith('/api/v3/orchestration/projects?')) return jsonResponse({ ok: true, project: { kind: 'default', dir: '/repo/default' } });
      return jsonResponse({ ok: false, error: 'not_found' }, 404);
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(WorkflowTemplatePage, { workflowId: 'wf_a' }));
    });
    // 立刻切到 wf_b，wf_a 仍在途中
    await act(async () => {
      renderer.update(React.createElement(WorkflowTemplatePage, { workflowId: 'wf_b' }));
    });
    // wf_b 先到达
    await act(async () => { reqB.resolve(jsonResponse({ ok: true, template: detailB })); });
    await flush();
    expect(nodeText(renderer.root)).toContain('模板B');

    // 在模板B 的运行表单中填入值
    const inputB = renderer.root.find((n) => n.type === 'input' && n.props.id === 'wfl-param-shared');
    await act(async () => { inputB.props.onChange({ target: { value: 'secret-for-b' } }); });
    expect(renderer.root.find((n) => n.type === 'input' && n.props.id === 'wfl-param-shared').props.value).toBe('secret-for-b');

    // 较慢的 wf_a 晚到返回旧模板详情，绝不能覆写当前展示的 wf_b
    await act(async () => { reqA.resolve(jsonResponse({ ok: true, template: detailA })); });
    await flush();
    expect(nodeText(renderer.root)).toContain('模板B');
    expect(nodeText(renderer.root)).not.toContain('模板A');
    expect(renderer.root.findAll((n) => n.props.role === 'alert')).toHaveLength(0);

    // 切到 wf_c 后，TemplateRunPanel 因 key 变更必须重新挂载，不能把 wf_b 的表单值带给 wf_c
    await act(async () => {
      renderer.update(React.createElement(WorkflowTemplatePage, { workflowId: 'wf_c' }));
    });
    await flush();
    expect(nodeText(renderer.root)).toContain('模板C');
    const inputC = renderer.root.find((n) => n.type === 'input' && n.props.id === 'wfl-param-shared');
    expect(inputC.props.value).toBe('');

    act(() => { renderer.unmount(); });
  });

  it('旧模板请求晚到报错时不得污染新模板加载态的错误横幅', async () => {
    const reqOldErr = deferred<Response>();
    const reqNewSlow = deferred<Response>();
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/library/wf_old')) return reqOldErr.promise;
      if (url.endsWith('/library/wf_new')) return reqNewSlow.promise;
      if (url === '/api/v3/orchestration/bots') return jsonResponse({ ok: true, bots: [] });
      if (url === '/api/v3/orchestration/initiator') return jsonResponse({ ok: true, initiator: { openId: 'ou_owner', source: 'dashboard-local' } });
      if (url.startsWith('/api/v3/orchestration/projects?')) return jsonResponse({ ok: true, project: { kind: 'default', dir: '/repo/default' } });
      return jsonResponse({ ok: false, error: 'not_found' }, 404);
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(WorkflowTemplatePage, { workflowId: 'wf_old' }));
    });
    await act(async () => {
      renderer.update(React.createElement(WorkflowTemplatePage, { workflowId: 'wf_new' }));
    });
    // 旧模板在 wf_new 加载期间返回错误，必须被丢弃，不能在 wf_new 页面显示错误横幅
    await act(async () => { reqOldErr.resolve(jsonResponse({ ok: false, error: 'template_not_found' }, 404)); });
    await flush(3);
    expect(renderer.root.findAll((n) => n.props.role === 'alert')).toHaveLength(0);

    await act(async () => { reqNewSlow.resolve(jsonResponse({ ok: true, template: makeDetail({ workflowId: 'wf_new', displayName: '新模板' }) })); });
    await flush();
    expect(nodeText(renderer.root)).toContain('新模板');
    act(() => { renderer.unmount(); });
  });

  it('WorkflowLibraryPage 与 useBotNames 卸载后延迟返回的响应安全丢弃，不抛出异常', async () => {
    const botsReq = deferred<Response>();
    const listReq = deferred<Response>();
    vi.stubGlobal('fetch', async (url: string) => {
      if (url === '/api/v3/orchestration/bots') return botsReq.promise;
      if (url === '/api/v3/orchestration/library') return listReq.promise;
      return jsonResponse({ ok: true });
    });

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(WorkflowLibraryPage));
    });
    act(() => { renderer.unmount(); });

    await act(async () => {
      botsReq.resolve(jsonResponse({ ok: true, bots: [{ larkAppId: 'cli_main', name: '主Bot' }] }));
      listReq.resolve(jsonResponse({ ok: true, templates: [], unreadable: 0 }));
    });
    await flush(3);

    const unmountWarnings = errSpy.mock.calls.filter((args) => String(args[0]).includes('unmounted'));
    expect(unmountWarnings).toHaveLength(0);
    errSpy.mockRestore();
  });
});

describe('TemplateRunPanel 启动锁、卸载守卫、畸形 issues 收窄与拉群失败不吞错', () => {
  it('flow_confirmed 拉群失败时留在当前页展示错误、保存群设置到 sessionStorage，重试复用已有草稿不重发 /run', async () => {
    const detail = makeDetail({ workflowId: 'wf_launch_fail', displayName: '拉群测试模板' });
    let runCalls = 0;
    let launchCalls = 0;

    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/library/wf_launch_fail')) return jsonResponse({ ok: true, template: detail });
      if (url === '/api/v3/orchestration/bots') return jsonResponse({ ok: true, bots: [] });
      if (url === '/api/v3/orchestration/initiator') return jsonResponse({ ok: true, initiator: { openId: 'ou_owner', source: 'dashboard-local' } });
      if (url.startsWith('/api/v3/orchestration/projects?')) return jsonResponse({ ok: true, project: { kind: 'default', dir: '/repo/p1' } });
      if (url.endsWith('/library/wf_launch_fail/run')) {
        runCalls += 1;
        return jsonResponse({ ok: true, draft: { runId: 'draft-reuse-1', version: 2, phase: 'flow_confirmed', title: '拉群测试模板' } });
      }
      if (url.endsWith('/drafts/draft-reuse-1/launch')) {
        launchCalls += 1;
        if (launchCalls === 1) return jsonResponse({ ok: false, error: 'daemon_offline' }, 502);
        return jsonResponse({ ok: true, draft: { runId: 'draft-reuse-1', version: 3, phase: 'launching' } });
      }
      return jsonResponse({ ok: false, error: 'not_found' }, 404);
    });

    locationStub.hash = '#/workflows/library/wf_launch_fail';
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(WorkflowTemplatePage, { workflowId: 'wf_launch_fail' }));
    });
    await flush();

    const groupInput = renderer.root.find((n) => n.type === 'input' && n.props.id === 'wfl-group-name');
    await act(async () => { groupInput.props.onChange({ target: { value: '自定义群名' } }); });
    const membersInput = renderer.root.find((n) => n.type === 'textarea' && n.props.id === 'wfl-group-members');
    await act(async () => { membersInput.props.onChange({ target: { value: 'alice@example.com' } }); });

    const startBtn = renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary');
    await act(async () => { startBtn.props.onClick(); });
    await flush();

    // 第一次 launch 失败：不跳转、展示告警、草稿链接可见、群设置存入 sessionStorage
    expect(runCalls).toBe(1);
    expect(launchCalls).toBe(1);
    expect(locationStub.hash).toBe('#/workflows/library/wf_launch_fail');
    const alerts = renderer.root.findAll((n) => n.props.role === 'alert');
    expect(alerts.length).toBeGreaterThan(0);
    expect(storageMap.get(`${TEMPLATE_GROUP_SETUP_KEY}:draft-reuse-1`)).toBe(
      JSON.stringify({ groupName: '自定义群名', members: 'alice@example.com' }),
    );
    expect(renderer.root.findAll((n) => n.type === 'a' && n.props.href === '#/workflows/drafts/draft-reuse-1')).toHaveLength(1);

    // 再次点击「拉群开始」：复用 draft-reuse-1 直接重试 launch，不再调 /run 建第二个草稿，成功后跳转
    await act(async () => {
      renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary').props.onClick();
    });
    await flush();
    expect(runCalls).toBe(1);
    expect(launchCalls).toBe(2);
    expect(locationStub.hash).toBe('#/workflows/drafts/draft-reuse-1');

    act(() => { renderer.unmount(); });
  });

  it('launch 失败后修改参数再重试：作废旧草稿并按新参数重新 /run，不静默复用旧草稿', async () => {
    const detail = makeDetail({
      workflowId: 'wf_reedit',
      displayName: '改参重试模板',
      inputs: { shared: { type: 'string', required: true } },
    });
    let runCalls = 0;
    const runParams: Array<Record<string, string> | undefined> = [];
    const launchedRunIds: string[] = [];

    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      if (url.endsWith('/library/wf_reedit')) return jsonResponse({ ok: true, template: detail });
      if (url === '/api/v3/orchestration/bots') return jsonResponse({ ok: true, bots: [] });
      if (url === '/api/v3/orchestration/initiator') return jsonResponse({ ok: true, initiator: { openId: 'ou_owner', source: 'dashboard-local' } });
      if (url.startsWith('/api/v3/orchestration/projects?')) return jsonResponse({ ok: true, project: { kind: 'default', dir: '/repo/p1' } });
      if (url.endsWith('/library/wf_reedit/run')) {
        runCalls += 1;
        runParams.push((body?.params as Record<string, string> | undefined) ?? undefined);
        const runId = runCalls === 1 ? 'draft-old' : 'draft-new';
        return jsonResponse({ ok: true, draft: { runId, version: 2, phase: 'flow_confirmed', title: '改参重试模板' } });
      }
      const launchMatch = url.match(/\/drafts\/([^/]+)\/launch$/);
      if (launchMatch) {
        const runId = launchMatch[1]!;
        launchedRunIds.push(runId);
        if (runId === 'draft-old') return jsonResponse({ ok: false, error: 'daemon_offline' }, 502);
        return jsonResponse({ ok: true, draft: { runId, version: 3, phase: 'launching' } });
      }
      return jsonResponse({ ok: false, error: 'not_found' }, 404);
    });

    locationStub.hash = '#/workflows/library/wf_reedit';
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(WorkflowTemplatePage, { workflowId: 'wf_reedit' }));
    });
    await flush();

    const paramInput = renderer.root.find((n) => n.type === 'input' && n.props.id === 'wfl-param-shared');
    await act(async () => { paramInput.props.onChange({ target: { value: 'first-value' } }); });
    await act(async () => {
      renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary').props.onClick();
    });
    await flush();
    expect(runCalls).toBe(1);
    expect(launchedRunIds).toEqual(['draft-old']);

    // launch 失败后改了参数：表单已显示新值，重试必须用新参数新建草稿
    await act(async () => { paramInput.props.onChange({ target: { value: 'second-value' } }); });
    await act(async () => {
      renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary').props.onClick();
    });
    await flush();

    expect(runCalls).toBe(2);
    expect(runParams[1]).toEqual({ shared: 'second-value' });
    // 旧草稿不再被第二次 launch，新草稿 launch 成功后跳转
    expect(launchedRunIds).toEqual(['draft-old', 'draft-new']);
    expect(locationStub.hash).toBe('#/workflows/drafts/draft-new');

    act(() => { renderer.unmount(); });
  });

  it('launch 失败后切换项目再重试：按新项目重新 /run，不复用绑定旧项目的草稿', async () => {
    const detail = makeDetail({ workflowId: 'wf_reproj', displayName: '换项目重试模板' });
    const runProjects: Array<string | undefined> = [];
    const launchedRunIds: string[] = [];
    let runCalls = 0;

    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      if (url.endsWith('/library/wf_reproj')) return jsonResponse({ ok: true, template: detail });
      if (url === '/api/v3/orchestration/bots') return jsonResponse({ ok: true, bots: [] });
      if (url === '/api/v3/orchestration/initiator') return jsonResponse({ ok: true, initiator: { openId: 'ou_owner', source: 'dashboard-local' } });
      if (url.startsWith('/api/v3/orchestration/projects?')) {
        return jsonResponse({
          ok: true,
          project: { kind: 'pick', candidates: [{ path: '/repo/a', name: 'A' }, { path: '/repo/b', name: 'B' }] },
        });
      }
      if (url.endsWith('/library/wf_reproj/run')) {
        runCalls += 1;
        runProjects.push(typeof body?.project === 'string' ? body.project : undefined);
        const runId = runCalls === 1 ? 'draft-a' : 'draft-b';
        return jsonResponse({ ok: true, draft: { runId, version: 2, phase: 'flow_confirmed', title: '换项目重试模板' } });
      }
      const launchMatch = url.match(/\/drafts\/([^/]+)\/launch$/);
      if (launchMatch) {
        const runId = launchMatch[1]!;
        launchedRunIds.push(runId);
        if (runId === 'draft-a') return jsonResponse({ ok: false, error: 'daemon_offline' }, 502);
        return jsonResponse({ ok: true, draft: { runId, version: 3, phase: 'launching' } });
      }
      return jsonResponse({ ok: false, error: 'not_found' }, 404);
    });

    locationStub.hash = '#/workflows/library/wf_reproj';
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(WorkflowTemplatePage, { workflowId: 'wf_reproj' }));
    });
    await flush();

    const projectSelect = renderer.root.find((n) => n.type === 'select' && n.props.id === 'wfl-project');
    await act(async () => { projectSelect.props.onChange({ target: { value: '/repo/a' } }); });
    await act(async () => {
      renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary').props.onClick();
    });
    await flush();
    expect(runCalls).toBe(1);
    expect(runProjects).toEqual(['/repo/a']);

    await act(async () => { projectSelect.props.onChange({ target: { value: '/repo/b' } }); });
    await act(async () => {
      renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary').props.onClick();
    });
    await flush();

    expect(runCalls).toBe(2);
    expect(runProjects).toEqual(['/repo/a', '/repo/b']);
    expect(launchedRunIds).toEqual(['draft-a', 'draft-b']);

    act(() => { renderer.unmount(); });
  });

  it('launch 在途时切换项目：晚到的旧失败响应不得把旧草稿绑回当前表单，重试按新项目重新 /run', async () => {
    const detail = makeDetail({ workflowId: 'wf_inflight', displayName: '在途切换模板' });
    const runProjects: Array<string | undefined> = [];
    const launchRunIds: string[] = [];
    let runCalls = 0;
    const launchADeferred = deferred<Response>();

    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      if (url.endsWith('/library/wf_inflight')) return jsonResponse({ ok: true, template: detail });
      if (url === '/api/v3/orchestration/bots') return jsonResponse({ ok: true, bots: [] });
      if (url === '/api/v3/orchestration/initiator') return jsonResponse({ ok: true, initiator: { openId: 'ou_owner', source: 'dashboard-local' } });
      if (url.startsWith('/api/v3/orchestration/projects?')) {
        return jsonResponse({
          ok: true,
          project: { kind: 'pick', candidates: [{ path: '/repo/a', name: 'A' }, { path: '/repo/b', name: 'B' }] },
        });
      }
      if (url.endsWith('/library/wf_inflight/run')) {
        runCalls += 1;
        runProjects.push(typeof body?.project === 'string' ? body.project : undefined);
        const runId = runCalls === 1 ? 'draft-a' : 'draft-b';
        return jsonResponse({ ok: true, draft: { runId, version: 2, phase: 'flow_confirmed', title: '在途切换模板' } });
      }
      const launchMatch = url.match(/\/drafts\/([^/]+)\/launch$/);
      if (launchMatch) {
        const runId = launchMatch[1]!;
        launchRunIds.push(runId);
        if (runId === 'draft-a') return launchADeferred.promise;
        return jsonResponse({ ok: true, draft: { runId, version: 3, phase: 'launching' } });
      }
      return jsonResponse({ ok: false, error: 'not_found' }, 404);
    });

    locationStub.hash = '#/workflows/library/wf_inflight';
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(WorkflowTemplatePage, { workflowId: 'wf_inflight' }));
    });
    await flush();

    const findProjectSelect = () => renderer.root.find((n) => n.type === 'select' && n.props.id === 'wfl-project');
    await act(async () => { findProjectSelect().props.onChange({ target: { value: '/repo/a' } }); });
    await act(async () => {
      renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary').props.onClick();
    });
    // /run 已返回，launch 仍在途
    await flush(4);
    expect(runCalls).toBe(1);
    expect(launchRunIds).toEqual(['draft-a']);
    // 在途期间项目选择必须禁用，避免用户切到与草稿不一致的项目
    expect(findProjectSelect().props.disabled).toBe(true);

    // 即便绕过 disabled（程序化 onChange）切到 B，旧 launch 的晚到失败也不能绑回 draft-a
    await act(async () => { findProjectSelect().props.onChange({ target: { value: '/repo/b' } }); });
    await act(async () => {
      launchADeferred.resolve(jsonResponse({ ok: false, error: 'daemon_offline' }, 502));
    });
    await flush();
    expect(renderer.root.findAll((n) => n.type === 'a' && n.props.href === '#/workflows/drafts/draft-a')).toHaveLength(0);

    // busy 结束后用项目 B 重新启动：必须重新 /run，而不是复用 draft-a
    await act(async () => {
      renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary').props.onClick();
    });
    await flush();
    expect(runCalls).toBe(2);
    expect(runProjects).toEqual(['/repo/a', '/repo/b']);
    expect(launchRunIds).toEqual(['draft-a', 'draft-b']);
    expect(locationStub.hash).toBe('#/workflows/drafts/draft-b');

    act(() => { renderer.unmount(); });
  });

  it('同一 tick 双击只发 1 次 /run，卸载后延迟返回的响应绝不劫持 location.hash', async () => {
    const detail = makeDetail({ workflowId: 'wf_double', displayName: '双击测试' });
    const runDeferred = deferred<Response>();
    let runCalls = 0;

    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/library/wf_double')) return jsonResponse({ ok: true, template: detail });
      if (url === '/api/v3/orchestration/bots') return jsonResponse({ ok: true, bots: [] });
      if (url === '/api/v3/orchestration/initiator') return jsonResponse({ ok: true, initiator: { openId: 'ou_owner', source: 'dashboard-local' } });
      if (url.startsWith('/api/v3/orchestration/projects?')) return jsonResponse({ ok: true, project: { kind: 'default', dir: '/repo/p1' } });
      if (url.endsWith('/library/wf_double/run')) {
        runCalls += 1;
        return runDeferred.promise;
      }
      return jsonResponse({ ok: false, error: 'not_found' }, 404);
    });

    locationStub.hash = '#/workflows/library/wf_double';
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(WorkflowTemplatePage, { workflowId: 'wf_double' }));
    });
    await flush();

    const startBtn = renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary');
    await act(async () => {
      startBtn.props.onClick();
      startBtn.props.onClick();
    });
    expect(runCalls).toBe(1);

    // 卸载后切换路由，再让 /run 返回 → 绝不能覆写用户新路由
    act(() => { renderer.unmount(); });
    locationStub.hash = '#/workflows/other-page';
    await act(async () => {
      runDeferred.resolve(jsonResponse({ ok: true, draft: { runId: 'draft-late', version: 1, phase: 'dag_ready', title: '双击测试' } }));
    });
    await flush(3);
    expect(locationStub.hash).toBe('#/workflows/other-page');
  });

  it('畸形 issues（非数组 / 含 null / 非对象）不抛 TypeError，且能正确刷新陈旧项目选项', async () => {
    const detail = makeDetail({ workflowId: 'wf_bad_issues', displayName: '畸形响应测试' });
    let projectFetches = 0;
    let runAttempt = 0;

    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/library/wf_bad_issues')) return jsonResponse({ ok: true, template: detail });
      if (url === '/api/v3/orchestration/bots') return jsonResponse({ ok: true, bots: [] });
      if (url === '/api/v3/orchestration/initiator') return jsonResponse({ ok: true, initiator: { openId: 'ou_owner', source: 'dashboard-local' } });
      if (url.startsWith('/api/v3/orchestration/projects?')) {
        projectFetches += 1;
        return jsonResponse({ ok: true, project: { kind: 'default', dir: '/repo/p1' } });
      }
      if (url.endsWith('/library/wf_bad_issues/run')) {
        runAttempt += 1;
        if (runAttempt === 1) {
          return jsonResponse({ ok: false, error: 'project_not_allowed', issues: 'not-an-array' }, 400);
        }
        return jsonResponse({ ok: false, error: 'bad_params', issues: [null, 42, { name: 123 }, { name: 'validField' }] }, 400);
      }
      return jsonResponse({ ok: false, error: 'not_found' }, 404);
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(WorkflowTemplatePage, { workflowId: 'wf_bad_issues' }));
    });
    await flush();
    expect(projectFetches).toBe(1);

    // 第一次返回 issues 为字符串：不抛 TypeError，且触发项目列表重新拉取
    await act(async () => {
      renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary').props.onClick();
    });
    await flush();
    expect(projectFetches).toBe(2);
    expect(renderer.root.findAll((n) => n.props.role === 'alert').length).toBeGreaterThan(0);

    // 第二次返回含 null 和非对象的 issues 数组：同样不抛 TypeError
    await act(async () => {
      renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary').props.onClick();
    });
    await flush();
    expect(runAttempt).toBe(2);

    act(() => { renderer.unmount(); });
  });
});

describe('原型属性安全、必填 unsupported 参数阻断与 TemplateRunInfo 容错', () => {
  it('原型键名参数读取为空字符串而非函数，拒绝写入 __proto__/constructor，且必填 object/array 参数阻断提交', async () => {
    const inputsWithProto = JSON.parse(
      '{"toString":{"type":"string"},"constructor":{"type":"string"},"__proto__":{"type":"string"},"payload":{"type":"object","required":true}}',
    ) as SavedWorkflowDetailView['current']['inputs'];
    const detail = makeDetail({
      workflowId: 'wf_proto',
      displayName: '原型安全模板',
      inputs: inputsWithProto,
    });
    let runCalls = 0;

    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/library/wf_proto')) return jsonResponse({ ok: true, template: detail });
      if (url === '/api/v3/orchestration/bots') return jsonResponse({ ok: true, bots: [] });
      if (url === '/api/v3/orchestration/initiator') return jsonResponse({ ok: true, initiator: { openId: 'ou_owner', source: 'dashboard-local' } });
      if (url.startsWith('/api/v3/orchestration/projects?')) return jsonResponse({ ok: true, project: { kind: 'default', dir: '/repo/p1' } });
      if (url.endsWith('/library/wf_proto/run')) {
        runCalls += 1;
        return jsonResponse({ ok: true, draft: { runId: 'r-should-not-happen', version: 1, phase: 'dag_ready', title: 'x' } });
      }
      return jsonResponse({ ok: false, error: 'not_found' }, 404);
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(WorkflowTemplatePage, { workflowId: 'wf_proto' }));
    });
    await flush();

    // 原型链上的属性名在初始状态必须为空字符串，绝不能是 Function
    const toStringInput = renderer.root.find((n) => n.type === 'input' && n.props.id === 'wfl-param-toString');
    const ctorInput = renderer.root.find((n) => n.type === 'input' && n.props.id === 'wfl-param-constructor');
    const protoInput = renderer.root.find((n) => n.type === 'input' && n.props.id === 'wfl-param-__proto__');
    expect(toStringInput.props.value).toBe('');
    expect(ctorInput.props.value).toBe('');
    expect(protoInput.props.value).toBe('');

    // 尝试写入 constructor 与 __proto__ 被拒绝，不改变受控值也不污染原型
    await act(async () => {
      ctorInput.props.onChange({ target: { value: 'evil' } });
      protoInput.props.onChange({ target: { value: '{"polluted":true}' } });
    });
    expect(renderer.root.find((n) => n.type === 'input' && n.props.id === 'wfl-param-constructor').props.value).toBe('');
    expect(renderer.root.find((n) => n.type === 'input' && n.props.id === 'wfl-param-__proto__').props.value).toBe('');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // 必填 object 参数：提交按钮禁用且直接触发 onClick 也会阻断提交并展示告警
    const startBtn = renderer.root.find((n) => n.type === 'button' && n.props.className === 'primary');
    expect(startBtn.props.disabled).toBe(true);
    await act(async () => { startBtn.props.onClick(); });
    await flush(3);
    expect(runCalls).toBe(0);
    expect(renderer.root.findAll((n) => n.props.role === 'alert').length).toBeGreaterThan(0);

    act(() => { renderer.unmount(); });
  });

  it('TemplateRunInfo 对对象、数组、null、undefined 与循环引用参数安全渲染而不崩溃', () => {
    const cyclic: Record<string, unknown> = { k: 1 };
    cyclic.self = cyclic;

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        React.createElement(TemplateRunInfo, {
          isOwner: true,
          template: {
            workflowId: 'wf_info',
            displayName: '信息面板',
            revisionId: 'rev_1',
            humanVersion: 1,
            ownerOpenId: 'ou_owner',
            needsConfirmation: false,
            swapped: false,
            params: {
              plain: 'hello',
              obj: { nested: true },
              arr: [1, 'two'],
              nil: null,
              undef: undefined,
              cyc: cyclic,
            } as unknown as Record<string, string>,
          },
        }),
      );
    });

    const rendered = nodeText(renderer.root);
    expect(rendered).toContain('plain = hello');
    expect(rendered).toContain('obj = {"nested":true}');
    expect(rendered).toContain('arr = [1,"two"]');
    expect(rendered).toContain('nil = null');
    expect(rendered).toContain('cyc = [object Object]');

    act(() => { renderer.unmount(); });
  });
});

describe('嵌套 loop DAG 深度/环检测容错与循环体内部节点详情审查', () => {
  it('WorkflowTemplatePage 选中 loop 内部节点时正确展示其 goal 与人工确认门禁标签', async () => {
    const loopDetail = makeDetail({
      workflowId: 'wf_loop',
      displayName: '循环模板',
      nodes: [
        {
          id: 'loop1',
          type: 'loop',
          bot: 'cli_main',
          depends: [],
          inputs: [],
          body: {
            nodes: [
              {
                id: 'step1',
                type: 'goal',
                bot: 'cli_doc',
                goal: '循环体内敏感发布步骤',
                humanGate: { prompt: '确认发布？' },
                depends: [],
                inputs: [],
              },
            ],
          },
        } as unknown as V3Node,
      ],
    });

    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/library/wf_loop')) return jsonResponse({ ok: true, template: loopDetail });
      if (url === '/api/v3/orchestration/bots') return jsonResponse({ ok: true, bots: [{ larkAppId: 'cli_main', name: '主Bot' }, { larkAppId: 'cli_doc', name: '文档Bot' }] });
      if (url === '/api/v3/orchestration/initiator') return jsonResponse({ ok: true, initiator: { openId: 'ou_owner', source: 'dashboard-local' } });
      if (url.startsWith('/api/v3/orchestration/projects?')) return jsonResponse({ ok: true, project: { kind: 'default', dir: '/repo/p1' } });
      return jsonResponse({ ok: false, error: 'not_found' }, 404);
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(WorkflowTemplatePage, { workflowId: 'wf_loop' }));
    });
    await flush();

    // 找到 DagGraph 并触发 onSelect('loop1.step1')
    const graphComponent = renderer.root.find((n) => typeof n.props.onSelect === 'function' && n.props.interactive === true);
    await act(async () => { graphComponent.props.onSelect('loop1.step1'); });

    const detailPanel = renderer.root.find((n) => n.type === 'div' && n.props.className === 'v3r-panel wfd-node-panel');
    const panelText = nodeText(detailPanel);
    expect(panelText).toContain('loop1.step1');
    expect(panelText).toContain('循环体内敏感发布步骤');
    expect(detailPanel.findAll((n) => n.props.className === 'wfd-tag wfd-tag-gate')).toHaveLength(1);

    act(() => { renderer.unmount(); });
  });

  it('templateGraphRows 与 findTemplateNodeById 对自环与超深嵌套 loop DAG 安全收敛不抛 RangeError', () => {
    // 构造自环 loop 节点
    const selfLoop: Record<string, unknown> = {
      id: 'cycle',
      type: 'loop',
      bot: 'cli_main',
      depends: [],
      inputs: [],
    };
    selfLoop.body = { nodes: [selfLoop] };
    const cyclicDetail = makeDetail({
      workflowId: 'wf_cycle',
      nodes: [selfLoop as unknown as V3Node],
    });
    expect(() => templateGraphRows(cyclicDetail, (id) => id)).not.toThrow();
    expect(findTemplateNodeById(cyclicDetail.current.dagTemplate.nodes, 'cycle.cycle.missing')).toBeUndefined();

    // 构造深度 60 层的超深嵌套 loop（超过 MAX_DAG_DEPTH=32）
    let currentLeaf: Record<string, unknown> = {
      id: 'deep_leaf',
      type: 'goal',
      bot: 'cli_main',
      goal: '太深了',
      depends: [],
      inputs: [],
    };
    for (let i = 60; i >= 1; i--) {
      currentLeaf = {
        id: `L${i}`,
        type: 'loop',
        bot: 'cli_main',
        depends: [],
        inputs: [],
        body: { nodes: [currentLeaf] },
      };
    }
    const deepDetail = makeDetail({
      workflowId: 'wf_deep',
      nodes: [currentLeaf as unknown as V3Node],
    });
    expect(() => templateGraphRows(deepDetail, (id) => id)).not.toThrow();
    // 超深叶节点被截断（fail-closed）
    expect(templateGraphRows(deepDetail, (id) => id)).toEqual([]);
    const deepPath = `${Array.from({ length: 60 }, (_, idx) => `L${idx + 1}`).join('.')}.deep_leaf`;
    expect(findTemplateNodeById(deepDetail.current.dagTemplate.nodes, deepPath)).toBeUndefined();
    // 合理深度内的循环节点仍可正常查找
    expect(findTemplateNodeById(deepDetail.current.dagTemplate.nodes, 'L1.L2.L3')?.id).toBe('L3');
  });
});

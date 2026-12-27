import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  VcConsumerProfilesSection,
  buildTemplateProfileId,
  parseCatalogBody,
  removeProfileFromCatalog,
  renameProfileIdInCatalog,
  sanitizeFeishuLoginQr,
  validateCatalogDraft,
} from '../src/dashboard/web/vc-consumer-profiles-section.js';
import { DropdownMenu } from '../src/dashboard/web/dashboard-components.js';
import { VC_MEETING_CONSUMER_PROFILE_TEMPLATE_CATALOG } from '../src/services/vc-meeting-consumer-profile-templates.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

type Json = Record<string, unknown>;

interface Deferred {
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

function defer(): Deferred {
  let resolve!: (value: unknown) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonRes(status: number, body: Json) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function profileDto(id: string, over: Json = {}): Json {
  return { id, responseMode: 'silent', permissionPreset: 'observe_only', ...over };
}

function agentOption(appId: string, over: Json = {}): Json {
  return {
    appId,
    label: appId,
    online: true,
    workingDirReady: true,
    reliableTurnTerminal: true,
    managedSideEffectEligible: true,
    sandboxIsolated: true,
    vcEnabled: true,
    vcEligible: true,
    textOutputPolicy: null,
    voiceOutputPolicy: null,
    realtimeVoiceEnabled: false,
    catalogDefaultConsumerId: null,
    effectiveTextOutputPolicy: 'allow',
    effectiveVoiceOutputPolicy: 'deny',
    ...over,
  };
}

function catalogBody(over: Json = {}): Json {
  return {
    ok: true,
    revision: 'rev-1',
    catalogState: 'profiles',
    defaultMode: 'listenOnly',
    defaultConsumerIds: [],
    profiles: [profileDto('minutes', { label: '会议纪要' })],
    agentOptions: [
      agentOption('app_alpha', { label: 'Bot Alpha' }),
      agentOption('app_beta', { label: 'Bot Beta' }),
    ],
    templateCatalog: VC_MEETING_CONSUMER_PROFILE_TEMPLATE_CATALOG,
    ...over,
  };
}

function stubFetch(opts: {
  onGet?: (nth: number, init?: RequestInit) => unknown;
  onPut?: (body: Json, init?: RequestInit) => unknown;
  onPost?: (body: Json, init?: RequestInit) => unknown;
} = {}): ReturnType<typeof vi.fn> {
  let gets = 0;
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Json : {};
    if (method === 'PUT') {
      return (opts.onPut ?? (() => jsonRes(200, catalogBody({ revision: 'rev-2' }))))(body, init);
    }
    if (method === 'POST') {
      return (opts.onPost ?? (() => jsonRes(200, { ok: true })))(body, init);
    }
    gets += 1;
    return (opts.onGet ?? (() => jsonRes(200, catalogBody())))(gets, init);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function mount(over: Json = {}): Promise<TestRenderer.ReactTestRenderer> {
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(
      React.createElement(VcConsumerProfilesSection, { canWrite: true, ...over } as never),
    );
  });
  return renderer;
}

const flush = () => act(async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
});

function textOf(node: TestRenderer.ReactTestInstance): string {
  const parts: string[] = [];
  const walk = (child: unknown): void => {
    if (typeof child === 'string') parts.push(child);
    else if (child && typeof child === 'object' && 'children' in (child as never)) {
      for (const grand of (child as TestRenderer.ReactTestInstance).children) walk(grand);
    }
  };
  for (const child of node.children) walk(child);
  return parts.join('');
}

function buttonByClass(
  r: TestRenderer.ReactTestRenderer,
  cls: string,
): TestRenderer.ReactTestInstance | undefined {
  return r.root.findAllByType('button')
    .find(button => String(button.props.className ?? '').split(' ').includes(cls));
}

function saveButton(r: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance | undefined {
  return buttonByClass(r, 'vc-profiles-save');
}

function addButton(r: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance | undefined {
  return buttonByClass(r, 'vc-profile-add');
}

function profileCards(r: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance[] {
  return r.root.findAllByProps({ className: 'vc-profile-summary-card' });
}

function textInputs(r: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance[] {
  return r.root.findAllByType('input').filter(input => input.props.type === 'text');
}

function idInput(r: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance {
  return textInputs(r)[0]!;
}

function labelInput(r: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance {
  return textInputs(r)[1]!;
}

async function openProfile(r: TestRenderer.ReactTestRenderer, index: number): Promise<void> {
  await act(async () => { profileCards(r)[index]!.props.onClick(); });
}

async function closeProfile(r: TestRenderer.ReactTestRenderer): Promise<void> {
  await act(async () => { buttonByClass(r, 'vc-profile-dialog-done')!.props.onClick(); });
}

function setInput(input: TestRenderer.ReactTestInstance, value: string): Promise<void> {
  return act(async () => { input.props.onChange({ target: { value }, currentTarget: { value } }); });
}

function botRows(r: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance[] {
  return r.root.findAllByProps({ className: 'vc-bot-policy-row' });
}

function botRow(r: TestRenderer.ReactTestRenderer, label: string): TestRenderer.ReactTestInstance {
  const row = botRows(r).find(node => textOf(node).includes(label));
  if (!row) throw new Error(`bot row not found: ${label}`);
  return row;
}

function rowSelect(
  row: TestRenderer.ReactTestInstance,
  which: 'defaultProfile' | 'text' | 'voice',
): TestRenderer.ReactTestInstance {
  const selects = row.findAllByType('select');
  return selects[which === 'defaultProfile' ? 0 : which === 'text' ? 1 : 2]!;
}

function preflightButton(row: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance {
  return row.findAllByType('button')
    .find(button => String(button.props.className ?? '').split(' ').includes('vc-bot-policy-preflight-btn'))!;
}

function callsByMethod(
  fetchMock: ReturnType<typeof vi.fn>,
  method: string,
): Array<[string, RequestInit | undefined]> {
  return fetchMock.mock.calls.filter((call) => {
    const init = call[1] as RequestInit | undefined;
    return (init?.method ?? 'GET') === method;
  }) as Array<[string, RequestInit | undefined]>;
}

function putCalls(fetchMock: ReturnType<typeof vi.fn>): Json[] {
  return callsByMethod(fetchMock, 'PUT').map(call => JSON.parse(String(call[1]!.body)) as Json);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('VcConsumerProfilesSection · 异步并发锁与跨请求代际隔离', () => {
  it('blocks same-tick duplicate save() calls so only one PUT is issued', async () => {
    const put = defer();
    const fetchMock = stubFetch({ onPut: () => put.promise });
    const r = await mount();

    await openProfile(r, 0);
    await setInput(labelInput(r), 'edited-label');

    const btn = saveButton(r)!;
    await act(async () => {
      btn.props.onClick();
      btn.props.onClick();
    });

    expect(callsByMethod(fetchMock, 'PUT')).toHaveLength(1);

    put.resolve(jsonRes(200, catalogBody({
      revision: 'rev-2',
      profiles: [profileDto('minutes', { label: 'edited-label' })],
    })));
    await flush();
    expect(saveButton(r)!.props.disabled).toBe(true);
  });

  it('blocks same-tick concurrent runPreflight() across different bots with a synchronous lock', async () => {
    const post = defer();
    const posted: Json[] = [];
    const fetchMock = stubFetch({
      onPost: (body) => {
        posted.push(body);
        return post.promise;
      },
    });
    const r = await mount();

    const alphaBtn = preflightButton(botRow(r, 'Bot Alpha'));
    const betaBtn = preflightButton(botRow(r, 'Bot Beta'));
    await act(async () => {
      alphaBtn.props.onClick();
      betaBtn.props.onClick();
    });

    expect(callsByMethod(fetchMock, 'POST')).toHaveLength(1);
    expect(posted).toEqual([{ appId: 'app_alpha' }]);

    post.resolve(jsonRes(200, { ok: true }));
    await flush();

    // 完成后释放锁，可以继续触发下一个 bot
    await act(async () => {
      preflightButton(botRow(r, 'Bot Beta')).props.onClick();
    });
    await flush();
    expect(callsByMethod(fetchMock, 'POST')).toHaveLength(2);
    expect(posted[1]).toEqual({ appId: 'app_beta' });
  });

  it('prevents load() from racing an in-flight PUT and prevents save() during an in-flight GET', async () => {
    const putPending = defer();
    const getPending = defer();
    let getCount = 0;
    const fetchMock = stubFetch({
      onGet: () => {
        getCount += 1;
        if (getCount === 1) return jsonRes(200, catalogBody());
        if (getCount === 2) return jsonRes(503, { ok: false, error: 'temp_err' });
        return getPending.promise;
      },
      onPut: () => putPending.promise,
    });
    const r = await mount();

    // 先构造一个带 loadError 的场景（通过 409 后刷新失败），拿到重试按钮
    fetchMock.mockImplementationOnce(async () => jsonRes(409, { ok: false, error: 'config_conflict' }));
    await openProfile(r, 0);
    await setInput(labelInput(r), 'draft-a');
    await act(async () => { saveButton(r)!.props.onClick(); });
    await flush();

    const conflictReload = r.root.findAllByProps({ className: 'hint-warn' })[0]!.findByType('button');
    await act(async () => { conflictReload.props.onClick(); });
    await flush();
    expect(getCount).toBe(2);

    // 现在既有 loadError 重试按钮又有原 catalog；重新触发一次刷新并保持 pending
    const retryClick = buttonByClass(r, 'vc-profiles-retry')!.props.onClick;
    const savedClick = saveButton(r)!.props.onClick;
    await act(async () => { retryClick(); });
    expect(getCount).toBe(3);

    // GET 在途时直接调 save 闭包：应被 loadingRef 同步拦截，不发 PUT
    await act(async () => { savedClick(); });
    expect(callsByMethod(fetchMock, 'PUT')).toHaveLength(1);

    // GET 完成后编辑并触发 PUT，PUT 在途时调 retry 闭包：应被 savingRef 同步拦截，不发 GET
    getPending.resolve(jsonRes(200, catalogBody({ revision: 'rev-2' })));
    await flush();
    await openProfile(r, 0);
    await setInput(labelInput(r), 'draft-b');
    await act(async () => {
      saveButton(r)!.props.onClick();
      retryClick();
    });
    expect(callsByMethod(fetchMock, 'PUT')).toHaveLength(2);
    expect(getCount).toBe(3);

    putPending.resolve(jsonRes(200, catalogBody({
      revision: 'rev-3',
      profiles: [profileDto('minutes', { label: 'draft-b' })],
    })));
    await flush();
  });

  it('discards a slow superseded GET that resolves after a newer GET and PUT commit', async () => {
    const reloads: Deferred[] = [];
    const signals: AbortSignal[] = [];
    const fetchMock = stubFetch({
      onGet: (nth, init) => {
        if (init?.signal) signals.push(init.signal);
        if (nth === 1) return jsonRes(200, catalogBody());
        const d = defer();
        reloads.push(d);
        return d.promise;
      },
      onPut: (body) => {
        if (body.expectedRevision === 'rev-1') {
          return jsonRes(409, { ok: false, error: 'config_conflict' });
        }
        return jsonRes(200, catalogBody({
          revision: 'rev-saved',
          profiles: [profileDto('saved-role', { label: '已保存新版本' })],
        }));
      },
    });
    const r = await mount();

    await openProfile(r, 0);
    await setInput(labelInput(r), 'dirty');
    await act(async () => { saveButton(r)!.props.onClick(); });
    await flush();

    // 连点两次刷新：第一次 GET 应被第二次 abort
    const reload = r.root.findAllByProps({ className: 'hint-warn' })[0]!.findByType('button');
    await act(async () => {
      reload.props.onClick();
      reload.props.onClick();
    });
    expect(reloads).toHaveLength(2);
    expect(signals[1]?.aborted).toBe(true);

    // 第二次 GET 先返回，随后编辑并保存为 rev-saved
    reloads[1]!.resolve(jsonRes(200, catalogBody({
      revision: 'rev-2',
      profiles: [profileDto('fresh', { label: '刷新版本' })],
    })));
    await flush();
    await openProfile(r, 0);
    await setInput(labelInput(r), '保存版本');
    await act(async () => { saveButton(r)!.props.onClick(); });
    await flush();
    expect(textOf(r.root)).toContain('已保存新版本');

    // 迟到的旧 GET 响应到达：必须被统一 epoch 丢弃，不能覆写已保存快照
    reloads[0]!.resolve(jsonRes(200, catalogBody({
      revision: 'rev-ancient',
      profiles: [profileDto('ancient', { label: '陈旧快照' })],
    })));
    await flush();
    expect(textOf(r.root)).toContain('已保存新版本');
    expect(textOf(r.root)).not.toContain('陈旧快照');
    expect(putCalls(fetchMock).at(-1)?.expectedRevision).toBe('rev-2');
  });

  it('enforces canWrite=false inside handlers even when invoked directly', async () => {
    const fetchMock = stubFetch();
    const r = await mount({ canWrite: true });

    await openProfile(r, 0);
    await setInput(labelInput(r), 'edited');
    const capturedSave = saveButton(r)!.props.onClick;
    const capturedPreflight = preflightButton(botRow(r, 'Bot Alpha')).props.onClick;

    await act(async () => {
      r.update(React.createElement(VcConsumerProfilesSection, { canWrite: false }));
    });
    await act(async () => {
      capturedSave();
      capturedPreflight();
    });
    await flush();

    expect(callsByMethod(fetchMock, 'PUT')).toHaveLength(0);
    expect(callsByMethod(fetchMock, 'POST')).toHaveLength(0);
  });

  it('aborts in-flight requests on unmount and ignores late responses cleanly', async () => {
    const getDeferred = defer();
    let capturedSignal: AbortSignal | undefined;
    stubFetch({
      onGet: (_nth, init) => {
        capturedSignal = init?.signal ?? undefined;
        return getDeferred.promise;
      },
    });
    const r = await mount();
    expect(capturedSignal?.aborted).toBe(false);

    await act(async () => { r.unmount(); });
    expect(capturedSignal?.aborted).toBe(true);

    getDeferred.resolve(jsonRes(200, catalogBody()));
    await flush();
  });
});

describe('VcConsumerProfilesSection · 脏表单离页保护与重载失败恢复', () => {
  it('registers beforeunload while dirty and cleans it up after save or unmount', async () => {
    const target = new EventTarget();
    vi.stubGlobal('window', target);
    stubFetch();

    const r = await mount();

    // 未修改时不拦截离页
    const cleanEvent = new Event('beforeunload', { cancelable: true });
    target.dispatchEvent(cleanEvent);
    expect(cleanEvent.defaultPrevented).toBe(false);

    // 编辑后变为 dirty，拦截离页
    await openProfile(r, 0);
    await setInput(labelInput(r), '未保存修改');
    const dirtyEvent = new Event('beforeunload', { cancelable: true });
    target.dispatchEvent(dirtyEvent);
    expect(dirtyEvent.defaultPrevented).toBe(true);

    // 保存成功后释放离页拦截
    await act(async () => { saveButton(r)!.props.onClick(); });
    await flush();
    const afterSaveEvent = new Event('beforeunload', { cancelable: true });
    target.dispatchEvent(afterSaveEvent);
    expect(afterSaveEvent.defaultPrevented).toBe(false);

    // 再次编辑后卸载组件，监听应被清理
    await openProfile(r, 0);
    await setInput(labelInput(r), '卸载前草稿');
    await act(async () => { r.unmount(); });
    const afterUnmountEvent = new Event('beforeunload', { cancelable: true });
    target.dispatchEvent(afterUnmountEvent);
    expect(afterUnmountEvent.defaultPrevented).toBe(false);
  });

  it('keeps in-memory catalog and dirty edits when reload fails after 409 and recovers via retry', async () => {
    let getCount = 0;
    const fetchMock = stubFetch({
      onGet: () => {
        getCount += 1;
        if (getCount === 1) return jsonRes(200, catalogBody());
        if (getCount === 2) return Promise.reject(new Error('network_blip'));
        return jsonRes(200, catalogBody({
          revision: 'rev-recovered',
          profiles: [profileDto('minutes', { label: '服务端最新纪要' })],
        }));
      },
      onPut: () => jsonRes(409, { ok: false, error: 'config_conflict' }),
    });
    const r = await mount();

    await openProfile(r, 0);
    await setInput(labelInput(r), '本地珍贵草稿');
    await act(async () => { saveButton(r)!.props.onClick(); });
    await flush();

    // 触发冲突刷新，模拟瞬时断网
    const conflictReload = r.root.findAllByProps({ className: 'hint-warn' })[0]!.findByType('button');
    await act(async () => { conflictReload.props.onClick(); });
    await flush();

    // 原 catalog 与草稿必须保留，且出现可点击的重试按钮
    expect(textOf(r.root)).toContain('network_blip');
    expect(textOf(r.root)).toContain('本地珍贵草稿');
    expect(textOf(r.root)).toContain('有未保存的修改');
    const retryBtn = buttonByClass(r, 'vc-profiles-retry');
    expect(retryBtn).toBeTruthy();
    expect(retryBtn!.props.disabled).toBe(false);

    // 点重试后恢复拉取成功
    await act(async () => { retryBtn!.props.onClick(); });
    await flush();
    expect(callsByMethod(fetchMock, 'GET')).toHaveLength(3);
    expect(textOf(r.root)).toContain('服务端最新纪要');
    expect(buttonByClass(r, 'vc-profiles-retry')).toBeUndefined();
  });

  it('provides a working retry button when initial load fails', async () => {
    let getCount = 0;
    stubFetch({
      onGet: () => {
        getCount += 1;
        if (getCount === 1) return jsonRes(503, { ok: false, error: 'initial_down' });
        return jsonRes(200, catalogBody());
      },
    });
    const r = await mount();
    expect(saveButton(r)).toBeUndefined();
    expect(textOf(r.root)).toContain('initial_down');

    const retryBtn = buttonByClass(r, 'vc-profiles-retry')!;
    expect(retryBtn).toBeTruthy();
    await act(async () => { retryBtn.props.onClick(); });
    await flush();

    expect(saveButton(r)).toBeTruthy();
    expect(textOf(r.root)).toContain('会议纪要');
  });
});

describe('VcConsumerProfilesSection · 关联引用完整性与错误全量可见', () => {
  it('clears bot catalogDefaultConsumerId when its referenced profile is deleted and submits the cleanup patch', async () => {
    const fetchMock = stubFetch({
      onGet: () => jsonRes(200, catalogBody({
        profiles: [
          profileDto('minutes', { label: '会议纪要' }),
          profileDto('host', { label: '会议主持' }),
        ],
        agentOptions: [
          agentOption('app_alpha', { label: 'Bot Alpha', catalogDefaultConsumerId: 'minutes' }),
          agentOption('app_beta', { label: 'Bot Beta', catalogDefaultConsumerId: 'host' }),
        ],
      })),
    });
    const r = await mount();

    expect(rowSelect(botRow(r, 'Bot Alpha'), 'defaultProfile').props.value).toBe('minutes');
    await openProfile(r, 0);
    await act(async () => { buttonByClass(r, 'vc-profile-remove')!.props.onClick(); });

    // 删除 minutes 后 Bot Alpha 的默认角色被同步清零，Bot Beta 保持不变
    expect(rowSelect(botRow(r, 'Bot Alpha'), 'defaultProfile').props.value).toBe('');
    expect(rowSelect(botRow(r, 'Bot Beta'), 'defaultProfile').props.value).toBe('host');

    await act(async () => { saveButton(r)!.props.onClick(); });
    await flush();

    const put = putCalls(fetchMock)[0]!;
    expect(put.botOutputPolicies).toEqual([{
      appId: 'app_alpha',
      vcEnabled: true,
      inviterManagementEnabled: false,
      textOutputPolicy: null,
      voiceOutputPolicy: null,
      realtimeVoiceEnabled: false,
      catalogDefaultConsumerId: null,
    }]);
  });

  it('migrates bot catalogDefaultConsumerId on sole-owner rename and prevents hijacking existing default role via temporary collision', async () => {
    const fetchMock = stubFetch({
      onGet: () => jsonRes(200, catalogBody({
        defaultMode: 'agents',
        defaultConsumerIds: ['minutes'],
        profiles: [profileDto('minutes', { label: '会议纪要' })],
        agentOptions: [
          agentOption('app_alpha', { label: 'Bot Alpha', catalogDefaultConsumerId: 'minutes' }),
          agentOption('app_beta', { label: 'Bot Beta', catalogDefaultConsumerId: null }),
        ],
      })),
    });
    const r = await mount();

    // 1. 新建角色 B 短暂输入与既有默认角色相同的 id "minutes"，随后改为 "minutes-copy"：
    //    绝不能劫持全局 defaultConsumerIds 或 Bot Alpha 的默认角色指针！
    await act(async () => { addButton(r)!.props.onClick(); });
    await setInput(idInput(r), 'minutes');
    await setInput(idInput(r), 'minutes-copy');

    expect(rowSelect(botRow(r, 'Bot Alpha'), 'defaultProfile').props.value).toBe('minutes');

    // 2. 让 Bot Beta 选中唯一归属的新角色 "minutes-copy"，再改名为 "minutes-v2"：应同步迁移
    await act(async () => {
      rowSelect(botRow(r, 'Bot Beta'), 'defaultProfile').props.onChange({ target: { value: 'minutes-copy' } });
    });
    expect(rowSelect(botRow(r, 'Bot Beta'), 'defaultProfile').props.value).toBe('minutes-copy');
    await setInput(idInput(r), 'minutes-v2');
    expect(rowSelect(botRow(r, 'Bot Beta'), 'defaultProfile').props.value).toBe('minutes-v2');

    await act(async () => { saveButton(r)!.props.onClick(); });
    await flush();

    const put = putCalls(fetchMock)[0]!;
    expect(put.defaultMode).toBe('agents');
    expect(put.defaultConsumerIds).toEqual(['minutes']);
    expect(put.botOutputPolicies).toEqual([{
      appId: 'app_beta',
      vcEnabled: true,
      inviterManagementEnabled: false,
      textOutputPolicy: null,
      voiceOutputPolicy: null,
      realtimeVoiceEnabled: false,
      catalogDefaultConsumerId: 'minutes-v2',
    }]);
  });

  it('omits blank-id draft profiles from per-bot default select and explicitly displays missing server values', async () => {
    stubFetch({
      onGet: () => jsonRes(200, catalogBody({
        profiles: [profileDto('minutes', { label: '会议纪要' })],
        agentOptions: [
          agentOption('app_alpha', { label: 'Bot Alpha', catalogDefaultConsumerId: 'deleted-role' }),
        ],
      })),
    });
    const r = await mount();

    // 新建一条空 id 预设：不应在 <select> 里生成第二个 value="" 选项
    await act(async () => { addButton(r)!.props.onClick(); });
    await closeProfile(r);

    const select = rowSelect(botRow(r, 'Bot Alpha'), 'defaultProfile');
    const options = select.findAllByType('option');
    const emptyOptions = options.filter(opt => opt.props.value === '');
    expect(emptyOptions).toHaveLength(1);
    // 缺失的服务端引用被显式回显，不静默伪装成「跟随全局默认」
    expect(select.props.value).toBe('deleted-role');
    expect(options.some(opt => opt.props.value === 'deleted-role' && textOf(opt).includes('deleted-role'))).toBe(true);
  });

  it('blocks duplicate profile IDs and agents+empty defaultConsumerIds in local preflight before PUT', async () => {
    const fetchMock = stubFetch();
    const r = await mount();

    // 1. 新增与既有同 id 的角色，关闭弹窗后点保存：本地拦截、不发 PUT、主区与卡片均有错误提示，且可一键定位打开弹窗
    await act(async () => { addButton(r)!.props.onClick(); });
    await setInput(idInput(r), 'minutes');
    await closeProfile(r);
    await act(async () => { saveButton(r)!.props.onClick(); });

    expect(callsByMethod(fetchMock, 'PUT')).toHaveLength(0);
    const summary = r.root.findByProps({ className: 'vc-profile-error-summary' });
    expect(textOf(summary)).toContain('minutes');
    expect(textOf(summary)).toContain('重复');

    // 点定位按钮直接打开对应角色编辑弹窗
    const locateBtn = buttonByClass(r, 'vc-profile-error-locate')!;
    expect(locateBtn).toBeTruthy();
    await act(async () => { locateBtn.props.onClick(); });
    expect(idInput(r).props.value).toBe('minutes');

    // 2. 修正 id 后，切默认行为为 agents 但不设默认角色：本地预检拦截并提示 defaultConsumerIds
    await setInput(idInput(r), 'unique-role');
    await closeProfile(r);
    const defaultModeMenu = r.root.findAllByType(DropdownMenu)
      .find(menu => menu.props.value === 'listenOnly')!;
    await act(async () => { defaultModeMenu.props.onChange('agents'); });
    await act(async () => { saveButton(r)!.props.onClick(); });

    expect(callsByMethod(fetchMock, 'PUT')).toHaveLength(0);
    expect(r.root.findAllByProps({ className: 'vc-profile-err' })
      .some(node => textOf(node).includes('默认角色'))).toBe(true);
  });

  it('surfaces hidden closed-dialog profile errors, 422 botOutputPolicies[0] errors, and 503 partial write recovery', async () => {
    let putCount = 0;
    const fetchMock = stubFetch({
      onPut: () => {
        putCount += 1;
        if (putCount === 1) {
          return jsonRes(422, {
            ok: false,
            error: 'validation_failed',
            fieldErrors: [
              { path: 'botOutputPolicies[0].catalogDefaultConsumerId', message: '必须是本目录中存在的角色 id 或留空' },
            ],
          });
        }
        return jsonRes(503, {
          ok: false,
          error: 'bot_policy_write_failed',
          fieldErrors: [
            { path: 'botOutputPolicies[app_alpha]', message: 'bots_json_locked' },
          ],
        });
      },
    });
    const r = await mount();

    // 1. 新增空白 id 角色、关闭弹窗后保存：主区立刻可见错误（不再静默无反馈）
    await act(async () => { addButton(r)!.props.onClick(); });
    await closeProfile(r);
    await act(async () => { saveButton(r)!.props.onClick(); });
    expect(callsByMethod(fetchMock, 'PUT')).toHaveLength(0);
    expect(textOf(r.root.findByProps({ className: 'vc-profile-error-summary' }))).toContain('需以字母或数字开头');

    // 删掉空白角色，改动 Bot Alpha 触发服务端 422 botOutputPolicies[0]
    await openProfile(r, 1);
    await act(async () => { buttonByClass(r, 'vc-profile-remove')!.props.onClick(); });
    await act(async () => {
      rowSelect(botRow(r, 'Bot Alpha'), 'defaultProfile').props.onChange({ target: { value: 'minutes' } });
    });
    await act(async () => { saveButton(r)!.props.onClick(); });
    await flush();

    // 错误既出现在 Bot Alpha 行内，也出现在主区错误总览中
    expect(textOf(botRow(r, 'Bot Alpha'))).toContain('必须是本目录中存在的角色 id 或留空');
    expect(textOf(r.root.findByProps({ className: 'vc-profile-error-summary' }))).toContain('Bot Alpha');

    // 2. 再次保存触发 503 bot_policy_write_failed：展示部分落盘告警与刷新恢复按钮 + 具体失败原因
    await act(async () => { saveButton(r)!.props.onClick(); });
    await flush();
    const partialWarn = r.root.findByProps({ className: 'hint-warn vc-profiles-partial-warn' });
    expect(textOf(partialWarn)).toContain('共享预设目录可能已保存');
    expect(textOf(botRow(r, 'Bot Alpha'))).toContain('bots_json_locked');
    const partialReload = buttonByClass(r, 'vc-profiles-partial-reload')!;
    expect(partialReload).toBeTruthy();

    await act(async () => { partialReload.props.onClick(); });
    await flush();
    expect(callsByMethod(fetchMock, 'GET')).toHaveLength(2);
    expect(r.root.findAllByProps({ className: 'hint-warn vc-profiles-partial-warn' })).toHaveLength(0);
  });
});

describe('VcConsumerProfilesSection · QR URL 与输入/响应安全边界', () => {
  it.each([
    ['javascript scheme', 'javascript:alert(1)'],
    ['vbscript scheme', 'vbscript:msgbox(1)'],
    ['svg data uri', 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+'],
    ['html data uri', 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=='],
    ['non-base64 image data uri', 'data:image/png,raw-not-base64'],
    ['empty base64 payload', 'data:image/png;base64,   '],
    ['plain http feishu url', 'http://open.feishu.cn/qr.png'],
    ['arbitrary https tracker', 'https://evil.example/qr.png'],
    ['lookalike suffix domain', 'https://evilfeishu.cn/qr.png'],
    ['embedded credentials', 'https://user:pass@open.feishu.cn/qr.png'],
    ['non-standard port', 'https://open.feishu.cn:8443/qr.png'],
    ['protocol-relative url', '//evil.example/a.png'],
    ['backslash relative url', '/\\evil.example/a.png'],
    ['control characters', '/api/vc-meeting/qr\n.png'],
    ['oversized base64 payload', `data:image/png;base64,${'A'.repeat(2 * 1024 * 1024 + 16)}`],
  ])('rejects unsafe feishuLoginQr (%s) with fail-close null in runPreflight', async (_label, malicious) => {
    expect(sanitizeFeishuLoginQr(malicious)).toBeNull();

    stubFetch({
      onPost: () => jsonRes(200, {
        ok: false,
        error: 'feishu_login_required',
        feishuLoginQr: malicious,
      }),
    });
    const qr = vi.fn();
    const r = await mount({ onFeishuLoginQr: qr });

    await act(async () => { preflightButton(botRow(r, 'Bot Alpha')).props.onClick(); });
    await flush();

    expect(qr).toHaveBeenCalledTimes(1);
    expect(qr).toHaveBeenCalledWith(null);
  });

  it.each([
    ['png data uri', 'data:image/png;base64,iVBORw0KGgo='],
    ['jpeg data uri', 'data:image/jpeg;base64,/9j/4AAQSkZJRg=='],
    ['webp data uri', 'data:image/webp;base64,UklGRh4AAABXRUJQ'],
    ['same-origin relative path', '/api/vc-meeting/feishu-login-qr.png'],
    ['https feishu official domain', 'https://open.feishu.cn/qr/login.png'],
    ['https larksuite official domain', 'https://open.larksuite.com/qr/login.png'],
  ])('allows safe feishuLoginQr (%s) through runPreflight', async (_label, safeUrl) => {
    expect(sanitizeFeishuLoginQr(safeUrl)).toBe(safeUrl);

    stubFetch({
      onPost: () => jsonRes(200, {
        ok: false,
        error: 'feishu_login_required',
        feishuLoginQr: safeUrl,
      }),
    });
    const qr = vi.fn();
    const r = await mount({ onFeishuLoginQr: qr });

    await act(async () => { preflightButton(botRow(r, 'Bot Alpha')).props.onClick(); });
    await flush();

    expect(qr).toHaveBeenCalledWith(safeUrl);
  });

  it('rejects malformed catalog responses missing revision and sanitizes dirty arrays without crashing', async () => {
    // 1. 缺失 revision 的响应在组件中按加载失败处理，不产出 revision: undefined 坏状态
    stubFetch({
      onGet: () => jsonRes(200, { ok: true, profiles: [], agentOptions: [] }),
    });
    const r = await mount();
    expect(saveButton(r)).toBeUndefined();
    expect(textOf(r.root)).toContain('missing revision');

    // 2. 纯函数测试脏数组过滤与合法字段兜底
    expect(parseCatalogBody({ ok: true, revision: '   ' }).ok).toBe(false);
    const parsed = parseCatalogBody({
      ok: true,
      revision: 'rev-clean',
      defaultMode: 'agents',
      defaultConsumerIds: ['minutes', 123, '', null],
      profiles: [
        null,
        'bad-entry',
        { id: 42 },
        { id: 'minutes', responseMode: 'unknown', permissionPreset: 'bogus', activityTypes: ['chat_received', 99] },
      ],
      agentOptions: [
        null,
        { label: 'no-app-id' },
        agentOption('app_alpha', { label: 'Bot Alpha' }),
      ],
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.catalog.revision).toBe('rev-clean');
      expect(parsed.catalog.defaultConsumerIds).toEqual(['minutes']);
      expect(parsed.catalog.profiles).toHaveLength(1);
      expect(parsed.catalog.profiles[0]).toMatchObject({
        id: 'minutes',
        responseMode: 'silent',
        listenerPlacement: 'auto',
        permissionPreset: 'observe_only',
        activityTypes: ['chat_received'],
      });
      expect(parsed.catalog.botPolicies).toHaveLength(1);
    }
  });

  it('keeps generated template profile IDs within 64 characters and valid even at high suffix numbers', () => {
    const PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
    const longBase = 'a'.repeat(64);
    const used = new Set<string>([longBase]);
    for (let suffix = 2; suffix <= 1005; suffix += 1) {
      const tail = `-${suffix}`;
      used.add(`${longBase.slice(0, 64 - tail.length)}${tail}`);
    }
    const generated = buildTemplateProfileId(longBase, used);
    expect(generated.length).toBeLessThanOrEqual(64);
    expect(PROFILE_ID_RE.test(generated)).toBe(true);
    expect(used.has(generated)).toBe(false);
    expect(generated.endsWith('-1006')).toBe(true);

    // 纯函数引用一致性辅助校验：removeProfileFromCatalog / renameProfileIdInCatalog / validateCatalogDraft
    const parsed = parseCatalogBody(catalogBody({
      defaultMode: 'agents',
      defaultConsumerIds: ['minutes'],
      agentOptions: [agentOption('app_alpha', { catalogDefaultConsumerId: 'minutes' })],
    }));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const uiKey = parsed.catalog.profiles[0]!.uiKey;
      const renamed = renameProfileIdInCatalog(parsed.catalog, uiKey, 'minutes-2');
      expect(renamed.defaultConsumerIds).toEqual(['minutes-2']);
      expect(renamed.botPolicies[0]!.catalogDefaultConsumerId).toBe('minutes-2');

      const removed = removeProfileFromCatalog(renamed, uiKey);
      expect(removed.defaultMode).toBe('listenOnly');
      expect(removed.defaultConsumerIds).toEqual([]);
      expect(removed.botPolicies[0]!.catalogDefaultConsumerId).toBeNull();

      // 手动构造脏 bot 引用了不存在的角色，validateCatalogDraft 应精确报错
      const danglingState = {
        ...parsed.catalog,
        botPolicies: parsed.catalog.botPolicies.map(row => ({
          ...row,
          catalogDefaultConsumerId: 'ghost-role',
        })),
      };
      const errs = validateCatalogDraft(danglingState, {
        idInvalid: 'invalid',
        duplicateId: id => `dup:${id}`,
        instructionsTooLong: 'too-long',
        defaultConsumerRequired: 'req',
        defaultConsumerMissing: id => `missing-default:${id}`,
        botDefaultConsumerMissing: id => `missing-bot:${id}`,
      });
      expect(errs['botOutputPolicies[app_alpha].catalogDefaultConsumerId']).toBe('missing-bot:ghost-role');
    }
  });
});

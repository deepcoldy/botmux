import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '../src/i18n/index.js';
import { deferred } from './helpers/feedback-deferred.js';

const getBotMock = vi.fn();
const detectModelCatalogMock = vi.fn();
const staticModelChoicesMock = vi.fn();
const readTraexModelLoadsMock = vi.fn();
const freshClaudeStrictModelsMock = vi.fn();
const canOperateMock = vi.fn();
const deliverEphemeralOrReplyMock = vi.fn();
const isSessionTransferringMock = vi.fn();
const sessionUsesClaudeCodeMock = vi.fn();
const supportsClaudeSessionSettingsMock = vi.fn();
const sessionReasoningControlMock = vi.fn();
const topicReasoningControlMock = vi.fn();

let sharedProbeCanRun = true;

vi.mock('../src/bot-registry.js', () => ({
  getBot: (...args: any[]) => getBotMock(...args),
}));

vi.mock('../src/services/model-catalog.js', () => ({
  detectModelCatalog: (...args: any[]) => detectModelCatalogMock(...args),
  staticModelChoices: (...args: any[]) => staticModelChoicesMock(...args),
  mergeModelChoices: (staticChoices: readonly string[], live: readonly string[] | null) => ({
    models: [...new Set(live && live.length > 0 ? live : staticChoices)],
    source: live && live.length > 0 ? 'live' : 'static',
  }),
}));

vi.mock('../src/dashboard/model-catalog-request.js', () => ({
  modelCatalogProbeContext: (key: string, botConfig?: any) => ({
    cliId: key,
    runtimeExecutable: botConfig?.cliRuntime?.executable ?? botConfig?.cliPathOverride,
    runtimeContext: `ctx:${key}:${botConfig?.cliConfigDir ?? 'default'}`,
    probeEnv: { ...(botConfig?.env ?? {}) },
    probeSettingsEnv: {},
    configDir: botConfig?.cliConfigDir,
    fingerprint: JSON.stringify({
      env: botConfig?.env ?? {},
      dir: botConfig?.cliConfigDir ?? '',
    }),
    canProbe: sharedProbeCanRun,
  }),
}));

vi.mock('../src/services/traex-model-load.js', () => ({
  readTraexModelLoads: (...args: any[]) => readTraexModelLoadsMock(...args),
}));

vi.mock('../src/services/claude-replace-policy.js', () => ({
  freshClaudeStrictModels: (...args: any[]) => freshClaudeStrictModelsMock(...args),
}));

vi.mock('../src/im/lark/event-dispatcher.js', () => ({
  canOperate: (...args: any[]) => canOperateMock(...args),
}));

vi.mock('../src/core/worker-pool.js', () => ({
  deliverEphemeralOrReply: (...args: any[]) => deliverEphemeralOrReplyMock(...args),
  isSessionTransferring: (...args: any[]) => isSessionTransferringMock(...args),
  sessionReasoningControl: (...args: any[]) => sessionReasoningControlMock(...args),
  sessionUsesClaudeCode: (...args: any[]) => sessionUsesClaudeCodeMock(...args),
  supportsClaudeSessionSettings: (...args: any[]) => supportsClaudeSessionSettingsMock(...args),
  topicReasoningControl: (...args: any[]) => topicReasoningControlMock(...args),
}));

import {
  authorizeSessionPinModel,
  defaultModelChoices,
  defaultModelPickerData,
  defaultPickerGeneration,
  deliverSessionModelPicker,
  sessionModelChoices,
  sessionModelPickerData,
  showDefaultModelPicker,
  showSessionModelPicker,
} from '../src/im/lark/session-model-picker.js';

const APP_ID = 'app_hardening_test';
const ROOT_ID = 'om_root_test';
const CHAT_ID = 'oc_chat_test';
const OPERATOR_ID = 'ou_operator_test';

let botConfig: any;
let allowedUsers: string[];

function makeSession(overrides: {
  worker?: any;
  workerGeneration?: number;
  cliReadyGeneration?: number;
  activeModel?: string;
  scope?: 'chat' | 'topic';
  chatType?: 'group' | 'p2p';
  session?: Record<string, any>;
} = {}): any {
  const hasWorkerKey = Object.prototype.hasOwnProperty.call(overrides, 'worker');
  return {
    larkAppId: APP_ID,
    chatId: CHAT_ID,
    scope: overrides.scope ?? 'topic',
    chatType: overrides.chatType ?? 'group',
    worker: hasWorkerKey ? overrides.worker : { killed: false },
    workerGeneration: overrides.workerGeneration ?? 1,
    cliReadyGeneration: overrides.cliReadyGeneration ?? 1,
    activeModel: overrides.activeModel ?? 'observed-model',
    session: {
      sessionId: 'sess_hardening_1',
      larkAppId: APP_ID,
      cliId: botConfig.cliId,
      backendType: 'tmux',
      agentFrozen: true,
      model: 'observed-model',
      suspendedColdResume: false,
      principalLane: false,
      ...(overrides.session ?? {}),
    },
  };
}

beforeEach(() => {
  sharedProbeCanRun = true;
  allowedUsers = [OPERATOR_ID];
  botConfig = {
    larkAppId: APP_ID,
    cliId: 'claude-code',
    backendType: 'tmux',
    model: 'configured-model',
    customModels: undefined,
    customModelsOnly: false,
    cliConfigDir: undefined,
    codexProfile: undefined,
    wrapperCli: undefined,
    cliLaunchMode: undefined,
    dshRuntime: undefined,
    env: undefined,
  };
  getBotMock.mockReset().mockImplementation(() => ({
    config: botConfig,
    resolvedAllowedUsers: allowedUsers,
  }));
  detectModelCatalogMock.mockReset().mockResolvedValue({
    models: ['live-model'],
    claudePickerReplace: false,
  });
  staticModelChoicesMock.mockReset().mockImplementation((key: string) => [`static-${key}`]);
  readTraexModelLoadsMock.mockReset().mockResolvedValue(null);
  freshClaudeStrictModelsMock.mockReset().mockReturnValue(null);
  canOperateMock.mockReset().mockReturnValue(true);
  deliverEphemeralOrReplyMock.mockReset().mockResolvedValue(undefined);
  isSessionTransferringMock.mockReset().mockReturnValue(false);
  sessionUsesClaudeCodeMock.mockReset().mockImplementation((ds: any) => (ds.session?.cliId ?? botConfig.cliId) === 'claude-code');
  supportsClaudeSessionSettingsMock.mockReset().mockReturnValue(true);
  sessionReasoningControlMock.mockReset().mockReturnValue(undefined);
  topicReasoningControlMock.mockReset().mockReturnValue(undefined);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('1. CLI 切换失锁与 Claude replaceBuiltIn 严格目录防降级泄露', () => {
  it('探测在途切换 Bot CLI（claude-code -> codex）后 isCurrent/canApply 必须为 false，且 deliver 拒绝发跨 CLI 脏卡', async () => {
    const gate = deferred<{ models: string[]; claudePickerReplace: boolean }>();
    detectModelCatalogMock.mockReturnValueOnce(gate.promise);

    // 未冻结且无 session.cliId 的会话继承 Bot 的 CLI 形态，探针在途切换 Bot CLI 会触发 key 变化。
    const ds = makeSession({
      session: { cliId: undefined, agentFrozen: false },
    });

    const pending = sessionModelPickerData(ds, { includeLoad: false });
    botConfig.cliId = 'codex';
    gate.resolve({ models: ['claude-live'], claudePickerReplace: false });

    const data = await pending;
    expect(data.isCurrent()).toBe(false);
    expect(data.canApply()).toBe(false);
    // 即使随后再切回原 CLI，该次已发生跨 CLI 切换的 data 仍不得重新变有效。
    botConfig.cliId = 'claude-code';
    expect(data.isCurrent()).toBe(false);
    expect(data.canApply()).toBe(false);

    const reply = vi.fn(async () => 'om_changed');
    await deliverSessionModelPicker(ds, ROOT_ID, OPERATOR_ID, 'session_model_pick', 'zh', data, reply);
    expect(deliverEphemeralOrReplyMock).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledWith(ROOT_ID, t('card.models.changed', undefined, 'zh'));
  });

  it('同 CLI 连续两次 queryKey 漂移耗尽且启用 Claude replaceBuiltIn 时，保持 replaceBuiltIn=true 且不回灌静态/配置/观测/pin 模型', async () => {
    botConfig.cliId = 'claude-code';
    botConfig.model = 'configured-opus';
    botConfig.customModels = ['custom-non-strict'];
    freshClaudeStrictModelsMock.mockReturnValue(['strict-only-a', 'strict-only-b', 'strict-only-a']);

    let rev = 0;
    detectModelCatalogMock.mockImplementation(async () => {
      rev += 1;
      botConfig.env = { GATEWAY_REV: String(rev) };
      return { models: [`stale-live-${rev}`], claudePickerReplace: false };
    });

    const ds = makeSession({
      activeModel: 'observed-sonnet',
      session: {
        cliId: 'claude-code',
        model: 'observed-sonnet',
        modelPin: { model: 'pinned-haiku', setAt: '2026-12-01T00:00:00Z' },
      },
    });

    const data = await sessionModelPickerData(ds, { includeLoad: false });
    expect(data.replaceBuiltIn).toBe(true);
    expect(data.models).toEqual(['strict-only-a', 'strict-only-b']);
    expect(data.models).not.toContain('static-claude-code');
    expect(data.models).not.toContain('configured-opus');
    expect(data.models).not.toContain('observed-sonnet');
    expect(data.models).not.toContain('pinned-haiku');
    expect(data.models).not.toContain('custom-non-strict');
    expect(data.isCurrent()).toBe(true);
    expect(data.canApply()).toBe(false);
  });

  it('正对照：同 CLI 漂移耗尽但无 replaceBuiltIn 严格名单时，保持既有静态回退与 isCurrent=true / canApply=false', async () => {
    botConfig.cliId = 'claude-code';
    botConfig.model = 'configured-opus';
    freshClaudeStrictModelsMock.mockReturnValue(null);

    let rev = 0;
    detectModelCatalogMock.mockImplementation(async () => {
      rev += 1;
      botConfig.env = { GATEWAY_REV: String(rev) };
      return { models: [`stale-live-${rev}`], claudePickerReplace: false };
    });

    const ds = makeSession({
      activeModel: 'observed-sonnet',
      session: { cliId: 'claude-code', model: 'observed-sonnet' },
    });

    const data = await sessionModelPickerData(ds, { includeLoad: false });
    expect(data.replaceBuiltIn).toBe(false);
    expect(data.models).toEqual(['configured-opus', 'observed-sonnet', 'static-claude-code']);
    expect(data.isCurrent()).toBe(true);
    expect(data.canApply()).toBe(false);
  });

  it('live 探针抛错且启用 Claude replaceBuiltIn 时，不泄漏内置静态或旧模型', async () => {
    botConfig.cliId = 'claude-code';
    botConfig.model = 'configured-opus';
    freshClaudeStrictModelsMock.mockReturnValue(['strict-after-error']);
    detectModelCatalogMock.mockRejectedValueOnce(new Error('probe boom'));

    const ds = makeSession({
      activeModel: 'observed-sonnet',
      session: { cliId: 'claude-code', model: 'observed-sonnet' },
    });

    const data = await sessionModelPickerData(ds, { includeLoad: false });
    expect(data.replaceBuiltIn).toBe(true);
    expect(data.models).toEqual(['strict-after-error']);
    expect(data.models).not.toContain('static-claude-code');
    expect(data.models).not.toContain('configured-opus');
  });
});

describe('2. 会话选择器异步边界 TOCTOU 鉴权与状态重检', () => {
  it('冷恢复会话（worker=undefined, suspendedColdResume=true）在探测挂起期间冷恢复失效时拒绝发卡', async () => {
    const gate = deferred<{ models: string[]; claudePickerReplace: boolean }>();
    detectModelCatalogMock.mockReturnValueOnce(gate.promise);

    const ds = makeSession({
      worker: undefined,
      session: { cliId: 'claude-code', suspendedColdResume: true },
    });
    const reply = vi.fn(async () => 'om_reply');

    const pending = showSessionModelPicker(ds, ROOT_ID, OPERATOR_ID, undefined, reply, 'zh');
    ds.session.suspendedColdResume = false;
    gate.resolve({ models: ['live-model'], claudePickerReplace: false });
    await pending;

    expect(deliverEphemeralOrReplyMock).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledWith(ROOT_ID, t('card.models.changed', undefined, 'zh'));
  });

  it.each([
    'principalLane',
    'supportsClaudeSessionSettings',
    'cliReadyGeneration',
    'dshRuntime',
  ] as const)('探测挂起期间 %s 漂移为不满足准入条件时拒绝发卡', async (driftKind) => {
    const gate = deferred<{ models: string[]; claudePickerReplace: boolean }>();
    detectModelCatalogMock.mockReturnValueOnce(gate.promise);

    if (driftKind === 'dshRuntime') {
      botConfig.cliId = 'dsh';
      botConfig.dshRuntime = 'tui';
    }
    const ds = makeSession({
      session: { cliId: botConfig.cliId },
    });
    const reply = vi.fn(async () => 'om_reply');

    const pending = showSessionModelPicker(ds, ROOT_ID, OPERATOR_ID, undefined, reply, 'zh');
    if (driftKind === 'principalLane') ds.session.principalLane = true;
    else if (driftKind === 'supportsClaudeSessionSettings') supportsClaudeSessionSettingsMock.mockReturnValue(false);
    else if (driftKind === 'cliReadyGeneration') ds.cliReadyGeneration = 2;
    else if (driftKind === 'dshRuntime') botConfig.dshRuntime = 'official';

    gate.resolve({ models: ['live-model'], claudePickerReplace: false });
    await pending;

    expect(deliverEphemeralOrReplyMock).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledWith(ROOT_ID, t('card.models.changed', undefined, 'zh'));
  });

  it('私密卡片发送失败触发群公开 fallback 前操作者权限被撤销时，拒绝公开卡片并回复变更提示', async () => {
    const ds = makeSession({
      scope: 'chat',
      chatType: 'group',
      session: { cliId: 'claude-code' },
    });
    const ephemeralEntered = deferred<void>();
    const ephemeralGate = deferred<void>();
    deliverEphemeralOrReplyMock.mockImplementationOnce(async (_ds, _op, _card, _type, fallback) => {
      ephemeralEntered.resolve();
      await ephemeralGate.promise;
      await fallback();
    });

    const reply = vi.fn(async () => 'om_fallback');
    const pending = showSessionModelPicker(ds, ROOT_ID, OPERATOR_ID, 'on_union', reply, 'zh');
    // 确定性等待进入 deliverEphemeralOrReply 后吊销操作者权限。
    await ephemeralEntered.promise;
    expect(deliverEphemeralOrReplyMock).toHaveBeenCalledTimes(1);
    canOperateMock.mockReturnValue(false);
    ephemeralGate.resolve();
    await pending;

    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledWith(ROOT_ID, t('card.models.changed', undefined, 'zh'));
    expect(reply.mock.calls[0]?.[2]).toBeUndefined();
  });

  it('deliverSessionModelPicker 在 canDeliver 前置或回退期返回 false 时拒绝发卡，正对照返回 true 时正常回退发卡', async () => {
    const ds = makeSession({ scope: 'chat', chatType: 'group' });
    const data = await sessionModelPickerData(ds, { includeLoad: false });

    const replyBlockedBefore = vi.fn(async () => 'om_1');
    await deliverSessionModelPicker(ds, ROOT_ID, OPERATOR_ID, 'session_model_pick', 'zh', data, replyBlockedBefore, () => false);
    expect(deliverEphemeralOrReplyMock).not.toHaveBeenCalled();
    expect(replyBlockedBefore).toHaveBeenCalledWith(ROOT_ID, t('card.models.changed', undefined, 'zh'));

    let allowed = true;
    deliverEphemeralOrReplyMock.mockImplementationOnce(async (_ds, _op, _card, _type, fallback) => {
      allowed = false;
      await fallback();
    });
    const replyBlockedFallback = vi.fn(async () => 'om_2');
    await deliverSessionModelPicker(ds, ROOT_ID, OPERATOR_ID, 'session_model_pick', 'zh', data, replyBlockedFallback, () => allowed);
    expect(replyBlockedFallback).toHaveBeenCalledWith(ROOT_ID, t('card.models.changed', undefined, 'zh'));

    deliverEphemeralOrReplyMock.mockImplementationOnce(async (_ds, _op, _card, _type, fallback) => {
      await fallback();
    });
    const replyAllowedFallback = vi.fn(async () => 'om_3');
    await deliverSessionModelPicker(ds, ROOT_ID, OPERATOR_ID, 'session_model_pick', 'zh', data, replyAllowedFallback, () => true);
    expect(replyAllowedFallback).toHaveBeenCalledTimes(1);
    expect(replyAllowedFallback.mock.calls[0]?.[2]).toBe('interactive');
  });
});

describe('3. 默认选择器代际快照一致性、签名完整性与 ABA 防污染', () => {
  it('defaultPickerGeneration 严格基于入参 cfg 快照计算，不受并发修改全局 Bot 配置撕裂', () => {
    const snapshotCfg = { ...botConfig, cliId: 'claude-code', cliConfigDir: '/profiles/a' };
    const genBefore = defaultPickerGeneration(APP_ID, snapshotCfg);

    // 并发篡改全局 Bot 的 CLI 与包装器。
    botConfig.cliId = 'codex';
    botConfig.wrapperCli = 'ttadk codex';
    botConfig.cliConfigDir = '/profiles/b';

    const genAfter = defaultPickerGeneration(APP_ID, snapshotCfg);
    expect(genAfter).toBe(genBefore);
    expect(defaultPickerGeneration(APP_ID, botConfig)).not.toBe(genBefore);
  });

  it('defaultPickerGeneration 将 codexProfile 与外层 canProbe 纳入代际签名', () => {
    const codexBase = { ...botConfig, cliId: 'codex', codexProfile: undefined };
    const genDefault = defaultPickerGeneration(APP_ID, codexBase);
    const genProfileA = defaultPickerGeneration(APP_ID, { ...codexBase, codexProfile: 'work-a' });
    const genProfileB = defaultPickerGeneration(APP_ID, { ...codexBase, codexProfile: 'work-b' });

    expect(genProfileA).not.toBe(genDefault);
    expect(genProfileB).not.toBe(genDefault);
    expect(genProfileA).not.toBe(genProfileB);

    // 共享 probe 开关变化也必须反映在代际签名中。
    sharedProbeCanRun = false;
    const genProbeDisabled = defaultPickerGeneration(APP_ID, codexBase);
    expect(genProbeDisabled).not.toBe(genDefault);
  });

  it('defaultModelPickerData 在探针期间遭遇 A -> B -> A 并发切换时，不将 B 的静态目录混入 A 的代际产物', async () => {
    botConfig = {
      larkAppId: APP_ID,
      cliId: 'traex',
      backendType: 'tmux',
      cliConfigDir: undefined,
      env: { TRAE_HOME: '/profiles/a' },
      model: 'model-a',
      customModels: ['custom-a'],
      customModelsOnly: false,
    };

    const catalogueGate = deferred<{ models: string[]; claudePickerReplace: boolean }>();
    const loadGate = deferred<Map<string, number> | null>();
    detectModelCatalogMock.mockReturnValueOnce(catalogueGate.promise);
    readTraexModelLoadsMock.mockReturnValueOnce(loadGate.promise);

    const pending = defaultModelPickerData(APP_ID);
    expect(detectModelCatalogMock).toHaveBeenCalledTimes(1);
    expect(readTraexModelLoadsMock).toHaveBeenCalledTimes(1);

    // 步骤 1：在目录探针返回前把全局配置切到 B，再让目录探针返回。
    // 旧实现中 resolvedPickerCatalogue 会在此处重读全局配置 B 并静默产出 B 的静态/自定义目录。
    botConfig = {
      larkAppId: APP_ID,
      cliId: 'codex',
      backendType: 'tmux',
      cliConfigDir: '/profiles/b',
      model: 'model-b',
      customModels: ['custom-b'],
      customModelsOnly: false,
    };
    catalogueGate.resolve({ models: ['live-a'], claudePickerReplace: false });
    await Promise.resolve();
    await Promise.resolve();

    // 步骤 2：在负载查询结束前切回 A（完成 A -> B -> A），再放行负载查询。
    botConfig = {
      larkAppId: APP_ID,
      cliId: 'traex',
      backendType: 'tmux',
      cliConfigDir: undefined,
      env: { TRAE_HOME: '/profiles/a' },
      model: 'model-a',
      customModels: ['custom-a'],
      customModelsOnly: false,
    };
    loadGate.resolve(new Map([['live-a', 15]]));

    const result = await pending;
    expect(result).not.toBeNull();
    expect(result!.cliConfigDir).toBe('');
    expect(result!.models).toEqual(['custom-a', 'model-a', 'live-a']);
    expect(result!.load.loads?.get('live-a')).toBe(15);
    expect(result!.models).not.toContain('model-b');
    expect(result!.models).not.toContain('custom-b');
    expect(result!.models).not.toContain('static-codex');
  });

  it('showDefaultModelPicker 在最终校验使用已快照的 current.config 且管理员列表清空时拒绝发卡', async () => {
    const gate = deferred<{ models: string[]; claudePickerReplace: boolean }>();
    detectModelCatalogMock.mockReturnValueOnce(gate.promise);

    const reply = vi.fn(async () => 'om_default');
    const pending = showDefaultModelPicker(APP_ID, ROOT_ID, OPERATOR_ID, reply, 'zh');
    allowedUsers = [];
    gate.resolve({ models: ['live-model'], claudePickerReplace: false });
    await pending;

    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledWith(ROOT_ID, t('cmd.config.not_admin', undefined, 'zh'));
  });
});

describe('4. customModelsOnly 过滤去重与 authorizeSessionPinModel 严格白名单边界', () => {
  it('customModelsOnly 下 defaultModelPickerData / defaultModelChoices / sessionModelChoices 统一去重、trim 并剔除非法项', async () => {
    botConfig.cliId = 'claude-code';
    botConfig.customModelsOnly = true;
    botConfig.customModels = [
      '  valid-a  ',
      'valid-a',
      'bad\nmodel',
      'bad\u0000model',
      'has space',
      '../traversal',
      'x'.repeat(135),
      'valid-b',
      'valid-b',
      'valid-variant#high',
    ];

    const defaultData = await defaultModelPickerData(APP_ID);
    expect(defaultData).not.toBeNull();
    expect(defaultData!.models).toEqual(['valid-a', 'valid-b', 'valid-variant#high']);

    const defaultList = await defaultModelChoices(APP_ID);
    expect(defaultList).toEqual(['valid-a', 'valid-b', 'valid-variant#high']);

    const ds = makeSession({ session: { cliId: 'claude-code' } });
    const sessionList = await sessionModelChoices(ds);
    // 会话选择器不接受带 #variant 的默认启动参数格式。
    expect(sessionList).toEqual(['valid-a', 'valid-b']);
    expect(detectModelCatalogMock).not.toHaveBeenCalled();
  });

  it.each(['claude-code', 'codex', 'relay', 'cursor'] as const)(
    'customModelsOnly 下 %s 统一拒绝空串、空白、控制字符、前后空格及名单外模型，仅放行白名单精确项',
    (cliId) => {
      botConfig.cliId = cliId;
      botConfig.customModelsOnly = true;
      botConfig.customModels = ['  team-model  ', 'team-model', 'bad\nentry'];
      const ds = makeSession({ session: { cliId } });

      expect(authorizeSessionPinModel(ds, 'team-model')).toBeNull();
      expect(authorizeSessionPinModel(ds, '')).toEqual({ reason: 'model_not_in_custom_picker' });
      expect(authorizeSessionPinModel(ds, '   ')).toEqual({ reason: 'model_not_in_custom_picker' });
      expect(authorizeSessionPinModel(ds, ' team-model ')).toEqual({ reason: 'model_not_in_custom_picker' });
      expect(authorizeSessionPinModel(ds, 'team-model\n')).toEqual({ reason: 'model_not_in_custom_picker' });
      expect(authorizeSessionPinModel(ds, 'unlisted-opus')).toEqual({ reason: 'model_not_in_custom_picker' });
    },
  );

  it.each(['claude-code', 'codex'] as const)(
    '已确认开启 customModelsOnly 后若读取 customModels 抛错，%s 必须 fail-closed 而非静默放行',
    (cliId) => {
      botConfig.cliId = cliId;
      botConfig.customModelsOnly = true;
      Object.defineProperty(botConfig, 'customModels', {
        configurable: true,
        enumerable: true,
        get() {
          throw new Error('corrupted customModels getter');
        },
      });
      const ds = makeSession({ session: { cliId } });

      expect(authorizeSessionPinModel(ds, 'any-model')).toEqual({ reason: 'model_not_in_custom_picker' });
    },
  );

  it('未开启 customModelsOnly 但命中 Claude replaceBuiltIn 严格名单时拒绝空串与名单外模型；getBot 抛错仍保留兼容 fail-open', () => {
    botConfig.cliId = 'claude-code';
    botConfig.customModelsOnly = false;
    freshClaudeStrictModelsMock.mockReturnValue(['strict-model']);
    const ds = makeSession({ session: { cliId: 'claude-code' } });

    expect(authorizeSessionPinModel(ds, 'strict-model')).toBeNull();
    expect(authorizeSessionPinModel(ds, '')).toEqual({ reason: 'config_selection_changed' });
    expect(authorizeSessionPinModel(ds, 'opus')).toEqual({ reason: 'config_selection_changed' });

    getBotMock.mockImplementationOnce(() => {
      throw new Error('bot not registered');
    });
    expect(authorizeSessionPinModel(ds, 'opus')).toBeNull();
  });
});

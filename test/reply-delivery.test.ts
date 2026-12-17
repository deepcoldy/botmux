/**
 * `src/core/reply-delivery.ts` 纯函数层：solo 会话判定、transcript 支持白名单、
 * 运行时生效值（配置 transcript 但 CLI 不支持 → fail-closed 回落 send）。
 *
 * Run: vitest run --project unit test/reply-delivery.test.ts
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

// registry 只 mock 本模块用到的读取口；其它导出不需要。resolveReplyDelivery 缺省
// undefined = bots.json 未显式配置，由 effectiveReplyDelivery 按 CLI 补缺省。
// getBot 缺省返回无 sandbox 的配置（等价 off：cursor 的 transcript 能力不受限）。
vi.mock('../src/bot-registry.js', () => ({
  resolveReplyDelivery: vi.fn((): 'send' | 'transcript' | undefined => undefined),
  getOwnerOpenId: vi.fn(() => undefined),
  getBot: vi.fn(() => ({ config: { sandbox: undefined } })),
}));

import { getBot, getOwnerOpenId, resolveReplyDelivery } from '../src/bot-registry.js';
import { logger } from '../src/utils/logger.js';
import {
  computeSoloSession,
  computeSoloSessionForBot,
  defaultReplyDeliveryFor,
  effectiveReplyDelivery,
  resolveLegacyReplyDeliveryForSession,
  supportsTranscriptReplyDelivery,
  type SoloSessionInput,
} from '../src/core/reply-delivery.js';

const OWNER = 'ou_owner';

/** 基线：普通群 + 1 人 1 bot + owner 发言 → solo；每个用例只改一处。 */
const SOLO_GROUP: SoloSessionInput = {
  chatType: 'group',
  chatMode: 'group',
  stats: { userCount: 1, botCount: 1 },
  senderType: 'user',
  senderOpenId: OWNER,
  ownerOpenId: OWNER,
};

describe('computeSoloSession', () => {
  const cases: Array<{ name: string; input: Partial<SoloSessionInput>; expected: boolean }> = [
    { name: 'p2p 私聊恒为 solo（不看其它字段）', input: { chatType: 'p2p', chatMode: undefined, stats: undefined, senderType: undefined, senderOpenId: undefined, ownerOpenId: undefined }, expected: true },
    { name: '普通群 + 1/1 + owner 发言 → solo', input: {}, expected: true },
    { name: '话题群 → 非 solo', input: { chatMode: 'topic' }, expected: false },
    { name: 'chatMode 未知 → 非 solo', input: { chatMode: undefined }, expected: false },
    { name: 'stats 未知 → 非 solo', input: { stats: undefined }, expected: false },
    { name: 'userCount 2 → 非 solo', input: { stats: { userCount: 2, botCount: 1 } }, expected: false },
    { name: 'botCount 2 → 非 solo', input: { stats: { userCount: 1, botCount: 2 } }, expected: false },
    { name: 'API 失败的 {999,999} 哨兵 → 非 solo', input: { stats: { userCount: 999, botCount: 999 } }, expected: false },
    { name: 'bot 发言 → 非 solo', input: { senderType: 'bot' }, expected: false },
    { name: '非 owner 发言 → 非 solo', input: { senderOpenId: 'ou_other' }, expected: false },
    { name: '无 owner → 非 solo', input: { ownerOpenId: undefined }, expected: false },
    { name: '无发言者 open_id → 非 solo', input: { senderOpenId: undefined }, expected: false },
    { name: 'chatType 未知 → 非 solo', input: { chatType: undefined }, expected: false },
  ];
  for (const c of cases) {
    it(c.name, () => {
      expect(computeSoloSession({ ...SOLO_GROUP, ...c.input })).toBe(c.expected);
    });
  }
});

describe('computeSoloSessionForBot', () => {
  beforeEach(() => {
    vi.mocked(getOwnerOpenId).mockReset();
    vi.mocked(getOwnerOpenId).mockReturnValue(undefined);
  });

  it('owner 从 registry 取：匹配 → solo', () => {
    vi.mocked(getOwnerOpenId).mockReturnValue(OWNER);
    const { ownerOpenId: _omit, ...input } = SOLO_GROUP;
    expect(computeSoloSessionForBot('app_a', input)).toBe(true);
    expect(getOwnerOpenId).toHaveBeenCalledWith('app_a');
  });

  it('registry 无 owner → 非 solo', () => {
    const { ownerOpenId: _omit, ...input } = SOLO_GROUP;
    expect(computeSoloSessionForBot('app_a', input)).toBe(false);
  });

  it('registry 抛错 → fail-closed 非 solo', () => {
    vi.mocked(getOwnerOpenId).mockImplementation(() => { throw new Error('not registered'); });
    const { ownerOpenId: _omit, ...input } = SOLO_GROUP;
    expect(computeSoloSessionForBot('app_a', input)).toBe(false);
  });
});

describe('supportsTranscriptReplyDelivery', () => {
  const cases: Array<[string | undefined, boolean]> = [
    ['claude-code', true],
    ['codex', true],
    ['traex', true],
    ['coco', true],
    ['hermes', true],
    ['mtr', true],
    ['pi', true],
    ['oh-my-pi', true],
    ['ebsd', true],
    ['grok', true],
    // cursor 的转写兜底自 #932 起在普通 spawn 下也始终开启；codex-app 天然转写模式。
    ['cursor', true],
    ['atomcode', true],
    ['codex-app', false],
    ['opencode', true],
    [undefined, false],
    ['', false],
  ];
  for (const [cliId, expected] of cases) {
    it(`${cliId ?? '(undefined)'} → ${expected}`, () => {
      expect(supportsTranscriptReplyDelivery(cliId)).toBe(expected);
    });
  }
});

describe('defaultReplyDeliveryFor', () => {
  const cases: Array<[string | undefined, 'send' | 'transcript']> = [
    // 除 doubao 外一律缺省 send：自动转发最终回复（transcript）按需显式开启，不随 CLI 自动翻转。
    ['claude-code', 'send'],
    ['codex', 'send'],
    ['traex', 'send'],
    ['coco', 'send'],
    ['hermes', 'send'],
    ['mtr', 'send'],
    ['pi', 'send'],
    ['oh-my-pi', 'send'],
    ['ebsd', 'send'],
    ['grok', 'send'],
    ['cursor', 'send'],
    ['atomcode', 'send'],
    // 唯一例外：doubao 的工具命令跑在共享常驻 service 进程里，`botmux send` 无法
    // 可靠归属到当前会话，缺省改走 transcript（#2828）。
    ['doubao', 'transcript'],
    // 没有转写采集通道的同样 send：codex-app 自带自动转发、antigravity 只在零注入
    // 下采集、claude 家族变体用各自的 cliId。
    ['codex-app', 'send'],
    ['antigravity', 'send'],
    ['opencode', 'send'],
    ['relay', 'send'],
    ['seed', 'send'],
    ['riff', 'send'],
    [undefined, 'send'],
    ['', 'send'],
  ];
  for (const [cliId, expected] of cases) {
    it(`${cliId ?? '(undefined)'} → ${expected}`, () => {
      expect(defaultReplyDeliveryFor(cliId)).toBe(expected);
    });
  }
});

describe('effectiveReplyDelivery', () => {
  let savedSandboxEnv: string | undefined;
  beforeEach(() => {
    savedSandboxEnv = process.env.BOTMUX_SANDBOX;
    delete process.env.BOTMUX_SANDBOX;
    vi.mocked(resolveReplyDelivery).mockReset();
    vi.mocked(resolveReplyDelivery).mockReturnValue(undefined);
    vi.mocked(getBot).mockReset();
    vi.mocked(getBot).mockReturnValue({ config: { sandbox: undefined } } as any);
  });
  afterEach(() => {
    if (savedSandboxEnv === undefined) delete process.env.BOTMUX_SANDBOX;
    else process.env.BOTMUX_SANDBOX = savedSandboxEnv;
  });
  /** 沙箱/隔离字段从 bot config 读（投递方式走 resolveReplyDelivery 注入缝）。 */
  function mockBotConfig(config: Record<string, unknown>) {
    vi.mocked(getBot).mockReturnValue({ config } as any);
  }

  it('未配置 + 支持的 CLI（claude-code / atomcode / codex / cursor / traex / pi / grok / hermes 等）→ send（默认关闭，需显式开启）', () => {
    for (const cliId of ['claude-code', 'atomcode', 'codex', 'traex', 'coco', 'hermes', 'mtr', 'pi', 'oh-my-pi', 'ebsd', 'grok', 'cursor']) {
      expect(effectiveReplyDelivery('app_a', cliId)).toBe('send');
    }
    expect(resolveReplyDelivery).toHaveBeenCalledWith('app_a');
  });

  it('显式开启 transcript + 支持的 CLI → transcript（不受默认关闭影响）', () => {
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    for (const cliId of ['claude-code', 'atomcode', 'codex', 'traex', 'coco', 'hermes', 'mtr', 'pi', 'oh-my-pi', 'ebsd', 'grok', 'cursor', 'doubao']) {
      expect(effectiveReplyDelivery('app_a', cliId)).toBe('transcript');
    }
  });

  it('atomcode 在 oncall / scratch 沙箱与零注入下均支持自动转发最终回复', () => {
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    mockBotConfig({ sandbox: 'oncall' });
    expect(effectiveReplyDelivery('app_a', 'atomcode')).toBe('transcript');
    mockBotConfig({ sandbox: 'scratch' });
    expect(effectiveReplyDelivery('app_a', 'atomcode')).toBe('transcript');
    vi.mocked(resolveReplyDelivery).mockReturnValue(undefined);
    mockBotConfig({ sandbox: 'scratch', promptInjection: 'none' });
    expect(effectiveReplyDelivery('app_a', 'atomcode')).toBe('transcript');
  });

  it('未配置时默认 → send（antigravity / opencode / relay / codex-app）', () => {
    for (const cliId of ['antigravity', 'opencode', 'relay', 'codex-app']) {
      expect(effectiveReplyDelivery('app_a', cliId)).toBe('send');
    }
  });

  it('显式 send 保持 send：包括缺省 transcript 的 doubao 也能显式退回', () => {
    vi.mocked(resolveReplyDelivery).mockReturnValue('send');
    for (const cliId of ['claude-code', 'codex', 'traex', 'coco', 'hermes', 'mtr', 'pi', 'oh-my-pi', 'ebsd', 'grok', 'cursor', 'doubao']) {
      expect(effectiveReplyDelivery('app_a', cliId)).toBe('send');
    }
  });

  it('缺省值（doubao）在 scratch 下回落 send 不告警；显式 transcript 回落才告警，且只告一次', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      mockBotConfig({ sandbox: 'scratch' });
      expect(effectiveReplyDelivery('app_warn_default', 'doubao')).toBe('send');
      expect(warn).not.toHaveBeenCalled();
      vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
      expect(effectiveReplyDelivery('app_warn_explicit', 'cursor')).toBe('send');
      expect(effectiveReplyDelivery('app_warn_explicit', 'cursor')).toBe('send');
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('未配置 + doubao → transcript（共享 service 进程下 botmux send 归属不可靠）', () => {
    expect(effectiveReplyDelivery('app_a', 'doubao')).toBe('transcript');
  });

  it('显式 send + doubao → send（保留退回旧行为的出口）', () => {
    vi.mocked(resolveReplyDelivery).mockReturnValue('send');
    expect(effectiveReplyDelivery('app_a', 'doubao')).toBe('send');
  });

  it('显式 send + claude-code → send（退回旧行为）', () => {
    vi.mocked(resolveReplyDelivery).mockReturnValue('send');
    expect(effectiveReplyDelivery('app_a', 'claude-code')).toBe('send');
  });

  it('显式 transcript + claude-code → transcript', () => {
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    expect(effectiveReplyDelivery('app_a', 'claude-code')).toBe('transcript');
  });

  it('显式 transcript + codex → transcript', () => {
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    expect(effectiveReplyDelivery('app_a', 'codex')).toBe('transcript');
  });

  it('显式 transcript + cursor → transcript（#932 起普通 spawn 也有转写采集）', () => {
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    expect(effectiveReplyDelivery('app_a', 'cursor')).toBe('transcript');
  });

  it('显式 transcript + cursor + scratch 沙箱 → 回落 send（host 读不到 merged mirror，不能静默）', () => {
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    mockBotConfig({ sandbox: 'scratch' });
    expect(effectiveReplyDelivery('app_a', 'cursor')).toBe('send');
  });

  it('显式 transcript + cursor + oncall 沙箱 → transcript（oncall bind 宿主目录可读）', () => {
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    mockBotConfig({ sandbox: 'oncall' });
    expect(effectiveReplyDelivery('app_a', 'cursor')).toBe('transcript');
  });

  it('机器级 BOTMUX_SANDBOX=scratch（cfg 不写 sandbox）+ cursor + transcript → 回落 send：env 开关不进 cfg 也必须判到', () => {
    process.env.BOTMUX_SANDBOX = 'scratch';
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    expect(effectiveReplyDelivery('app_a', 'cursor')).toBe('send');
  });

  it('BOTMUX_SANDBOX=scratch 不收窄非 cursor CLI：codex + transcript 仍 transcript（merged mirror 是 cursor 专属边）', () => {
    process.env.BOTMUX_SANDBOX = 'scratch';
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    expect(effectiveReplyDelivery('app_a', 'codex')).toBe('transcript');
  });

  it('BOTMUX_SANDBOX=1（oncall）+ cursor + transcript → transcript（oncall bind 宿主目录，桥可读）', () => {
    process.env.BOTMUX_SANDBOX = '1';
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    expect(effectiveReplyDelivery('app_a', 'cursor')).toBe('transcript');
  });

  it('BOTMUX_SANDBOX=0 不强制、也不关掉 bot 自己的 scratch：按 cfg 解析为 scratch → cursor 回落 send（与 spawnCli 同一解析器）', () => {
    process.env.BOTMUX_SANDBOX = '0';
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    mockBotConfig({ sandbox: 'scratch' });
    expect(effectiveReplyDelivery('app_a', 'cursor')).toBe('send');
  });

  it('readIsolation=true（legacy，无 env 无 cfg sandbox）→ 解析为 oncall，cursor transcript 不受影响', () => {
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    mockBotConfig({ readIsolation: true });
    expect(effectiveReplyDelivery('app_a', 'cursor')).toBe('transcript');
  });

  it('supportsTranscriptReplyDeliveryForBot: scratch 下只有宿主视图可读的 claude-code/atomcode/codex/traex 保留 transcript', async () => {
    const { supportsTranscriptReplyDeliveryForBot } = await import('../src/core/reply-delivery.js');
    // worker 把 CODEX_HOME / TRAE_HOME 指向 merged 的宿主视图，claude 桥收到重映射后的数据目录，
    // atomcode 通过 runner PTY OSC 通道直接上报终态，三类在 scratch 下均可靠采集。
    for (const cliId of ['claude-code', 'atomcode', 'codex', 'traex']) {
      expect(supportsTranscriptReplyDeliveryForBot(cliId, { sandbox: 'scratch' })).toBe(true);
      expect(supportsTranscriptReplyDeliveryForBot(cliId, { sandbox: 'oncall' })).toBe(true);
      expect(supportsTranscriptReplyDeliveryForBot(cliId)).toBe(true);
    }
    // 其余转写 CLI 按真实 HOME 找文件，读不到 overlay 里的写入：scratch 下回落 send。
    // 除 hermes 外，这些适配器也声明了 oncall 的宿主状态目录 bind。
    for (const cliId of ['grok', 'pi', 'oh-my-pi', 'ebsd', 'coco', 'mtr', 'cursor', 'doubao', 'opencode', 'opencode2']) {
      expect(supportsTranscriptReplyDeliveryForBot(cliId, { sandbox: 'scratch' })).toBe(false);
      expect(supportsTranscriptReplyDeliveryForBot(cliId, { sandbox: 'oncall' })).toBe(true);
      expect(supportsTranscriptReplyDeliveryForBot(cliId)).toBe(true);
    }
    // hermes 没有 authPaths：无沙盒仍可 transcript，oncall/scratch 都必须 fail-closed 回落 send。
    expect(supportsTranscriptReplyDeliveryForBot('hermes', { sandbox: 'oncall' })).toBe(false);
    expect(supportsTranscriptReplyDeliveryForBot('hermes', { sandbox: true })).toBe(false);
    expect(supportsTranscriptReplyDeliveryForBot('hermes', { sandbox: 'scratch' })).toBe(false);
    expect(supportsTranscriptReplyDeliveryForBot('hermes')).toBe(true);
  });

  it.each(['opencode', 'opencode2'])('%s：oncall 仅在 XDG 数据根仍是默认宿主挂载时允许 transcript', async cliId => {
    const { supportsTranscriptReplyDeliveryForBot, openCodeTranscriptEnvironment } = await import('../src/core/reply-delivery.js');
    const homeDir = '/home/u';
    expect(supportsTranscriptReplyDeliveryForBot(cliId, { sandbox: 'oncall' })).toBe(true);
    expect(supportsTranscriptReplyDeliveryForBot(cliId, {
      sandbox: 'oncall', homeDir, xdgDataHome: '/home/u/.local/share/',
    })).toBe(true);
    expect(supportsTranscriptReplyDeliveryForBot(cliId, {
      sandbox: 'oncall', homeDir, xdgDataHome: '/custom/data',
    })).toBe(false);
    // 非 oncall 不受此挂载限制；root XDG 也不能因去掉尾斜杠而被误认为未设置。
    expect(supportsTranscriptReplyDeliveryForBot(cliId, { sandbox: 'off', xdgDataHome: '/custom/data' })).toBe(true);
    expect(supportsTranscriptReplyDeliveryForBot(cliId, { sandbox: 'oncall', homeDir, xdgDataHome: '/' })).toBe(false);

    expect(openCodeTranscriptEnvironment(
      { HOME: homeDir, XDG_DATA_HOME: '/custom/data' },
      { env: { XDG_DATA_HOME: '/bot/data' } },
    )).toEqual({ homeDir, xdgDataHome: '/bot/data' });
    expect(openCodeTranscriptEnvironment(
      { HOME: homeDir, XDG_DATA_HOME: '/custom/data' },
      { envUnset: ['XDG_DATA_HOME'] },
    )).toEqual({ homeDir, xdgDataHome: undefined });

    const configuredHomePair = openCodeTranscriptEnvironment(
      { HOME: '/host/home' },
      { env: { HOME: '/configured/home', XDG_DATA_HOME: '/configured/home/.local/share' } },
    );
    expect(configuredHomePair).toEqual({
      homeDir: '/host/home', xdgDataHome: '/configured/home/.local/share',
    });
    expect(supportsTranscriptReplyDeliveryForBot(cliId, { sandbox: 'oncall', ...configuredHomePair })).toBe(false);

    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    mockBotConfig({ sandbox: 'oncall', env: { XDG_DATA_HOME: '/custom/data' } });
    expect(effectiveReplyDelivery('app_a', cliId)).toBe('send');
    mockBotConfig({ sandbox: 'oncall', env: { XDG_DATA_HOME: `${process.env.HOME}/.local/share` } });
    expect(effectiveReplyDelivery('app_a', cliId)).toBe('transcript');
    // 存活会话必须读 init 冻结环境，而不是后续编辑的 live bot env。
    mockBotConfig({ sandbox: 'off', env: { XDG_DATA_HOME: `${process.env.HOME}/.local/share` } });
    expect(effectiveReplyDelivery('app_a', cliId, undefined, {
      sessionSandbox: 'oncall', sessionEnv: { env: { XDG_DATA_HOME: '/custom/data' } },
    })).toBe('send');
  });

  it('显式 transcript + hermes + oncall → 运行时回落 send，避免宿主采不到 state.db', () => {
    mockBotConfig({ sandbox: 'oncall' });
    expect(effectiveReplyDelivery('app_a', 'hermes')).toBe('send');
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    expect(effectiveReplyDelivery('app_a', 'hermes')).toBe('send');
    mockBotConfig({ sandbox: undefined });
    expect(effectiveReplyDelivery('app_a', 'hermes')).toBe('transcript');
  });

  it('零注入 + hermes + oncall：不能绕过运行时能力回落，且零注入能力本身 fail-closed', async () => {
    mockBotConfig({ sandbox: 'oncall', promptInjection: 'none' });
    expect(effectiveReplyDelivery('app_zero', 'hermes')).toBe('send');
    const { supportsZeroPromptInjection, zeroPromptInjectionUnsupportedReason } = await import('../src/core/zero-prompt-support.js');
    expect(supportsZeroPromptInjection('hermes', { sandbox: 'oncall' })).toBe(false);
    expect(zeroPromptInjectionUnsupportedReason('hermes', { sandbox: 'oncall' })).toBe('oncall_unsupported_for_cli');
    expect(supportsZeroPromptInjection('hermes')).toBe(true);
    // opencode2 仅支持托管非零注入会话，零注入下必须 fail-closed 回落 send，不能静默丢回复。
    mockBotConfig({ promptInjection: 'none' });
    expect(zeroPromptInjectionUnsupportedReason('opencode2')).toBe('cli_unsupported');
    expect(effectiveReplyDelivery('app_zero_oc2', 'opencode2')).toBe('send');
    // 存活会话显式冻结 promptInjection=none 时，live config 不再负责拒绝；
    // 必须靠 effectiveReplyDelivery 的 zeroPrompt 分支按 sessionSandbox 回落。
    mockBotConfig({});
    expect(effectiveReplyDelivery('app_zero_frozen', 'hermes', 'none', { sessionSandbox: 'oncall' })).toBe('send');
    // Antigravity 只在零注入下采集，不走普通 replyDelivery 白名单；oncall/无沙盒都不能误降为 send。
    mockBotConfig({ sandbox: 'oncall', promptInjection: 'none' });
    expect(effectiveReplyDelivery('app_zero_agy', 'antigravity')).toBe('transcript');
    expect(zeroPromptInjectionUnsupportedReason('antigravity', { sandbox: 'oncall' })).toBeNull();
    expect(effectiveReplyDelivery('app_zero_agy_frozen', 'antigravity', 'none', { sessionSandbox: 'oncall' })).toBe('transcript');
    mockBotConfig({ promptInjection: 'none' });
    expect(effectiveReplyDelivery('app_zero_agy', 'antigravity')).toBe('transcript');
  });

  it('冻结 off + 机器级 BOTMUX_SANDBOX=oncall：按真实 oncall 形态回落 hermes send', () => {
    process.env.BOTMUX_SANDBOX = 'oncall';
    mockBotConfig({});
    expect(effectiveReplyDelivery('app_env', 'hermes', undefined, { sessionSandbox: false })).toBe('send');
    expect(effectiveReplyDelivery('app_env', 'hermes', undefined, { sessionSandbox: 'off' })).toBe('send');
  });

  it('oncall 白名单与真实适配器的宿主状态挂载保持一致（新 CLI 缺省 fail-closed）', async () => {
    const { createCliAdapterSync } = await import('../src/adapters/cli/registry.js');
    const { STRUCTURED_BRIDGE_ALWAYS_CLI_IDS } = await import('../src/services/structured-bridge-clis.js');
    const { ONCALL_HOST_VIEW_TRANSCRIPT_CLI_IDS } = await import('../src/core/zero-prompt-support.js');
    const allTranscriptClis = ['claude-code', 'atomcode', ...STRUCTURED_BRIDGE_ALWAYS_CLI_IDS] as const;
    for (const cliId of allTranscriptClis) {
      const adapter = createCliAdapterSync(cliId);
      const hasHostStateMount = cliId === 'claude-code' || (adapter.authPaths?.length ?? 0) > 0;
      expect(ONCALL_HOST_VIEW_TRANSCRIPT_CLI_IDS.has(cliId), `${cliId} 的宿主状态挂载与白名单不一致`).toBe(hasHostStateMount);
    }
    expect(allTranscriptClis).toContain('hermes');
  });

  it('缺省值 + grok/pi + scratch → 回落 send；显式 transcript 同样回落（运行时兜底，不静默）', () => {
    mockBotConfig({ sandbox: 'scratch' });
    for (const cliId of ['grok', 'pi', 'oh-my-pi', 'coco']) {
      expect(effectiveReplyDelivery('app_a', cliId)).toBe('send');
    }
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    expect(effectiveReplyDelivery('app_scratch_pi', 'pi')).toBe('send');
    // 同一 scratch 下 codex 的转写可读，照常 transcript。
    expect(effectiveReplyDelivery('app_scratch_codex', 'codex')).toBe('transcript');
  });

  it('supportsTranscriptReplyDeliveryForBot: cursor/doubao scratch=false / oncall=true', async () => {
    const { supportsTranscriptReplyDeliveryForBot } = await import('../src/core/reply-delivery.js');
    expect(supportsTranscriptReplyDeliveryForBot('cursor', { sandbox: 'scratch' })).toBe(false);
    expect(supportsTranscriptReplyDeliveryForBot('cursor', { sandbox: 'oncall' })).toBe(true);
    expect(supportsTranscriptReplyDeliveryForBot('cursor')).toBe(true);
    // doubao 的 agent_mode 会话树在 scratch merged overlay 里同样没有 host 侧映射
    expect(supportsTranscriptReplyDeliveryForBot('doubao', { sandbox: 'scratch' })).toBe(false);
    expect(supportsTranscriptReplyDeliveryForBot('doubao', { sandbox: 'oncall' })).toBe(true);
    expect(supportsTranscriptReplyDeliveryForBot('doubao', { sandbox: true })).toBe(true);
    expect(supportsTranscriptReplyDeliveryForBot('doubao')).toBe(true);
    expect(supportsTranscriptReplyDeliveryForBot('codex', { sandbox: 'scratch' })).toBe(true);
    expect(supportsTranscriptReplyDeliveryForBot('antigravity', { sandbox: 'scratch' })).toBe(false);
  });

  it('缺省 transcript + doubao + scratch 沙箱 → 回落 send（#2828：缺省翻转不能在 scratch 下变整轮静默）', () => {
    mockBotConfig({ sandbox: 'scratch' });
    expect(effectiveReplyDelivery('app_a', 'doubao')).toBe('send');
  });

  it('缺省 transcript + doubao + oncall → transcript（authPaths 目录级 bind，宿主桥可读）', () => {
    mockBotConfig({ sandbox: 'oncall' });
    expect(effectiveReplyDelivery('app_a', 'doubao')).toBe('transcript');
  });

  it('显式 transcript + doubao + scratch → 同样回落 send', () => {
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    mockBotConfig({ sandbox: 'scratch' });
    expect(effectiveReplyDelivery('app_a', 'doubao')).toBe('send');
  });

  it('机器级 BOTMUX_SANDBOX=scratch（cfg 不写 sandbox）+ doubao 缺省 → 回落 send', () => {
    process.env.BOTMUX_SANDBOX = 'scratch';
    expect(effectiveReplyDelivery('app_a', 'doubao')).toBe('send');
  });

  it('显式 transcript + antigravity → 仍回落 send（只有零注入转写）', () => {
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    expect(effectiveReplyDelivery('app_a', 'antigravity')).toBe('send');
  });

  it('无 larkAppId → send（即使是 claude-code），且不查 registry', () => {
    expect(effectiveReplyDelivery(undefined, 'claude-code')).toBe('send');
    expect(resolveReplyDelivery).not.toHaveBeenCalled();
  });

  it('registry 抛错 → fail-closed send（claude-code 也不补缺省）', () => {
    vi.mocked(resolveReplyDelivery).mockImplementation(() => { throw new Error('boom'); });
    expect(effectiveReplyDelivery('app_a', 'claude-code')).toBe('send');
  });

  it('BOTMUX_SANDBOX 非法值 → fail-closed send（envSandboxMode throw 被同一 try 捕获，不静脱发 transcript）', () => {
    process.env.BOTMUX_SANDBOX = 'bwrap';
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    expect(effectiveReplyDelivery('app_a', 'cursor')).toBe('send');
  });

  it('sessionSandbox=scratch（存活会话冻结值）压过 live config：live 已关 sandbox+开 transcript，续轮仍按 send 判', () => {
    // pi 复审第三边：会话以 scratch 起、运维随后关 sandbox 再开 transcript。
    // live cfg 无 sandbox（解析为 off），但该会话 worker 仍在 COW overlay 里
    // 采集关闭——续轮信封必须保持 send（带 reminder），不能改口不 send 后静默。
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    mockBotConfig({});
    expect(effectiveReplyDelivery('app_a', 'cursor', undefined, { sessionSandbox: 'scratch' })).toBe('send');
  });

  it('sessionSandbox=scratch 时连 BOTMUX_SANDBOX=0 都不翻案：冻结值优先于进程 env（续轮口径以 spawn 时为准）', () => {
    process.env.BOTMUX_SANDBOX = '0';
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    expect(effectiveReplyDelivery('app_a', 'cursor', undefined, { sessionSandbox: 'scratch' })).toBe('send');
  });

  it('回归（pi 复审第四枪）：sessionSandbox=false + BOTMUX_SANDBOX=scratch → 仍 send。freeze 不读 env 会冻成 false，但 worker 实跑 scratch 采集关闭，冻结值不得绕过 env 并集', () => {
    process.env.BOTMUX_SANDBOX = 'scratch';
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    expect(effectiveReplyDelivery('app_a', 'cursor', undefined, { sessionSandbox: false })).toBe('send');
    expect(effectiveReplyDelivery('app_a', 'cursor', undefined, { sessionSandbox: 'off' })).toBe('send');
    // 同场景不收窄非 cursor CLI：codex 桥不读 merged mirror。
    expect(effectiveReplyDelivery('app_a', 'codex', undefined, { sessionSandbox: false })).toBe('transcript');
  });

  it('冻结×env 并集其余组合：(false,未设)→放行；(false,oncall)→放行；(scratch,oncall)→降级；(false,非法env)→fail-closed send', () => {
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    expect(effectiveReplyDelivery('app_a', 'cursor', undefined, { sessionSandbox: false })).toBe('transcript');
    process.env.BOTMUX_SANDBOX = '1';
    expect(effectiveReplyDelivery('app_a', 'cursor', undefined, { sessionSandbox: false })).toBe('transcript');
    expect(effectiveReplyDelivery('app_a', 'cursor', undefined, { sessionSandbox: 'scratch' })).toBe('send');
    process.env.BOTMUX_SANDBOX = 'bwrap';
    expect(effectiveReplyDelivery('app_a', 'cursor', undefined, { sessionSandbox: false })).toBe('send');
  });

  it('sessionSandbox=false/off（会话非沙箱起）+ transcript → transcript；sessionSandbox 不收窄非 cursor CLI', () => {
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    mockBotConfig({ sandbox: 'scratch' }); // live 现已 scratch 也不影响冻结为 off 的老会话
    expect(effectiveReplyDelivery('app_a', 'cursor', undefined, { sessionSandbox: false })).toBe('transcript');
    expect(effectiveReplyDelivery('app_a', 'cursor', undefined, { sessionSandbox: 'off' })).toBe('transcript');
    expect(effectiveReplyDelivery('app_a', 'codex', undefined, { sessionSandbox: 'scratch' })).toBe('transcript');
  });
});

describe('resolveLegacyReplyDeliveryForSession', () => {
  beforeEach(() => {
    delete process.env.BOTMUX_SANDBOX;
    vi.mocked(resolveReplyDelivery).mockReset();
    vi.mocked(getBot).mockReset();
    vi.mocked(getBot).mockReturnValue({ config: { sandbox: undefined } } as any);
  });

  it('首次推断写盘一次；之后配置从 transcript 改为 send 也不再 live 重算', () => {
    const session: { replyDeliveryLegacy?: { cliId: string; mode: 'send' | 'transcript' } } = {};
    const persist = vi.fn();
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    expect(resolveLegacyReplyDeliveryForSession(session, 'app_a', 'claude-code', undefined, persist)).toBe('transcript');
    expect(session.replyDeliveryLegacy).toEqual({ cliId: 'claude-code', mode: 'transcript' });
    expect(persist).toHaveBeenCalledTimes(1);

    // 模拟下一次 daemon fork：旧 pane 仍无环境快照，但 live 配置已经编辑。
    vi.mocked(resolveReplyDelivery).mockClear();
    vi.mocked(resolveReplyDelivery).mockReturnValue('send');
    expect(resolveLegacyReplyDeliveryForSession(session, 'app_a', 'claude-code', undefined, persist)).toBe('transcript');
    expect(resolveReplyDelivery).not.toHaveBeenCalled();
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('CLI 切换作废旧冻结值并按新 CLI 重写；同 CLI 的 /restart 不重算', () => {
    const session: { replyDeliveryLegacy?: { cliId: string; mode: 'send' | 'transcript' } } = {};
    const persist = vi.fn();
    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    resolveLegacyReplyDeliveryForSession(session, 'app_a', 'claude-code', undefined, persist);

    vi.mocked(resolveReplyDelivery).mockReturnValue('send');
    expect(resolveLegacyReplyDeliveryForSession(session, 'app_a', 'codex', undefined, persist)).toBe('send');
    expect(session.replyDeliveryLegacy).toEqual({ cliId: 'codex', mode: 'send' });
    expect(persist).toHaveBeenCalledTimes(2);

    vi.mocked(resolveReplyDelivery).mockReturnValue('transcript');
    expect(resolveLegacyReplyDeliveryForSession(session, 'app_a', 'codex', undefined, persist)).toBe('send');
    expect(persist).toHaveBeenCalledTimes(2);
  });

  it('写盘失败回滚内存冻结值；下一次 fork 不会把未落盘值当成已持久化', () => {
    const session: { replyDeliveryLegacy?: { cliId: string; mode: 'send' | 'transcript' } } = {
      replyDeliveryLegacy: { cliId: 'claude-code', mode: 'transcript' },
    };
    const previous = session.replyDeliveryLegacy;
    vi.mocked(resolveReplyDelivery).mockReturnValue('send');
    expect(() => resolveLegacyReplyDeliveryForSession(
      session, 'app_a', 'codex', undefined, () => { throw new Error('SQLITE_BUSY'); },
    )).toThrow('SQLITE_BUSY');
    expect(session.replyDeliveryLegacy).toBe(previous);

    const persist = vi.fn();
    expect(resolveLegacyReplyDeliveryForSession(session, 'app_a', 'codex', undefined, persist)).toBe('send');
    expect(persist).toHaveBeenCalledTimes(1);
  });
});

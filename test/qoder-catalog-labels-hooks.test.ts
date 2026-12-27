import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { createQodercliAdapter } from '../src/adapters/cli/qodercli.js';
import { createDispatchModelProbe } from '../src/cli/dispatch-model-probe.js';
import { resolveDispatchLaunchSpec } from '../src/core/dispatch-launch-spec.js';
import { isConversationTranscriptKind } from '../src/core/quota-fallback-chain-switch.js';
import { catalogModelLabels } from '../src/dashboard/web/bot-defaults.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import { buildDefaultModelPickerCard, buildSessionModelPickerCard, disambiguateCardModelLabels, sanitizeCardModelLabel, truncateUtf8Bytes, fitModelPickerCardToBudget, MAX_CARD_MODEL_LABEL_CHARS, MAX_CARD_MODEL_LABEL_BYTES } from '../src/im/lark/session-model-picker.js';
import { turnReplyCardRequestBytes, TURN_REPLY_CARD_MAX_BYTES } from '../src/im/lark/turn-reply-card-size.js';
import { getConfigCardData } from '../src/services/bot-config-store.js';
import { buildModelChoicesResponse, createModelCatalog } from '../src/services/model-catalog.js';
import { QODER_MODEL_CHOICES, QODER_STATIC_FALLBACK_MARKER } from '../src/services/qoder-model-catalog.js';
import {
  ONE_SHOT_ARGV,
  generateOneShotTitle,
  oneShotTitleAllowed,
  supportsOneShotTitle,
} from '../src/services/session-group-title.js';
import { resolveNodeExecutable } from './helpers/ts-runner.js';

const tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  __testOnly_resetBotRegistry();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete savedEnv[key];
  }
  invalidateGlobalConfigCache();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Qoder model catalog offline fallback cache non-poisoning', () => {
  it('marks offline --list-models fallback, skips the 10-minute cache, and recovers when live output returns', async () => {
    const dir = makeTempDir('botmux-qoder-cache-');
    const cfgDir = join(dir, 'qoder-cfg');
    mkdirSync(cfgDir, { recursive: true });
    const stateFile = join(dir, 'state');
    const countFile = join(dir, 'count');
    writeFileSync(stateFile, 'offline');
    writeFileSync(countFile, '');

    const fakeBin = join(dir, 'qodercli-fake');
    writeFileSync(
      fakeBin,
      `#!/bin/sh
echo "1" >> "${countFile}"
if [ "$(cat "${stateFile}")" = "offline" ]; then
  echo "Not logged in. Run qodercli login." >&2
  exit 1
fi
printf "MODEL\\nUltimate\\nSonus\\nGLM-5.4\\nbyok/live-model\\n"
`,
      { mode: 0o755 },
    );

    const adapter = createQodercliAdapter(fakeBin);

    // 1) Direct adapter capabilities and slugs both carry non-enumerable static-fallback marker when offline.
    const offlineCaps = await adapter.detectModelCapabilities!({ env: { QODER_CONFIG_DIR: cfgDir } });
    expect(offlineCaps).not.toBeNull();
    expect((offlineCaps as unknown as Record<string, unknown>)[QODER_STATIC_FALLBACK_MARKER]).toBe(true);
    expect(Object.keys(offlineCaps!)).not.toContain(QODER_STATIC_FALLBACK_MARKER);

    const offlineSlugs = await adapter.detectModels!({ env: { QODER_CONFIG_DIR: cfgDir } });
    expect(offlineSlugs).not.toBeNull();
    expect((offlineSlugs as unknown as Record<string, unknown>)[QODER_STATIC_FALLBACK_MARKER]).toBe(true);

    // Reset counter before testing model-catalog caching behavior.
    writeFileSync(countFile, '');
    const catalog = createModelCatalog();
    let nowMs = 1_000;
    const opts = {
      now: () => nowMs,
      adapterFactory: () => adapter,
      probeEnv: { QODER_CONFIG_DIR: cfgDir },
      runtimeExecutable: fakeBin,
    };

    // 2) Offline call returns static fallback with staticFallback=true and does NOT write to TTL cache.
    const first = await catalog.detectModelCatalog('qodercli', opts);
    expect(first?.staticFallback).toBe(true);
    expect(first?.models).toEqual([...QODER_MODEL_CHOICES]);
    expect(readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean)).toHaveLength(1);

    // 3) Second call 1s later (well within 10min TTL) MUST re-probe instead of serving poisoned fallback.
    nowMs += 1_000;
    writeFileSync(stateFile, 'online');
    const second = await catalog.detectModelCatalog('qodercli', opts);
    expect(second?.staticFallback).toBeUndefined();
    expect(second?.models).toEqual(['ultimate', 'smodel', 'gmodel_latest', 'byok/live-model']);
    expect(readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean)).toHaveLength(2);

    // 4) Third call 1s later hits the 10-minute TTL cache (no extra CLI exec).
    nowMs += 1_000;
    const third = await catalog.detectModelCatalog('qodercli', opts);
    expect(third?.models).toEqual(['ultimate', 'smodel', 'gmodel_latest', 'byok/live-model']);
    expect(readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean)).toHaveLength(2);
  });

  it('reports source=static in buildModelChoicesResponse when Qoder --list-models is offline, and source=live with displayName when online', async () => {
    const dir = makeTempDir('botmux-qoder-resp-');
    const cfgDir = join(dir, 'qoder-cfg');
    mkdirSync(cfgDir, { recursive: true });
    const stateFile = join(dir, 'state');
    writeFileSync(stateFile, 'offline');
    const fakeBin = join(dir, 'qodercli-resp');
    writeFileSync(
      fakeBin,
      `#!/bin/sh
if [ "$(cat "${stateFile}")" = "offline" ]; then
  exit 1
fi
printf "MODEL\\nSonus\\nGLM-5.4\\n"
`,
      { mode: 0o755 },
    );

    const adapter = createQodercliAdapter(fakeBin);
    const runtimeContext = `qoder-resp-${Date.now()}-${Math.random()}`;
    const offlineResp = await buildModelChoicesResponse('qodercli', {
      adapterFactory: () => adapter,
      probeEnv: { QODER_CONFIG_DIR: cfgDir },
      runtimeExecutable: fakeBin,
      runtimeContext,
    });
    expect(offlineResp.source).toBe('static');
    expect(offlineResp.modelCapabilities?.find(c => c.slug === 'smodel')?.displayName).toBe('Sonus');

    // Recover online with the SAME runtimeContext: offline response must not have poisoned singletonCache!
    writeFileSync(stateFile, 'online');
    const onlineResp = await buildModelChoicesResponse('qodercli', {
      adapterFactory: () => adapter,
      probeEnv: { QODER_CONFIG_DIR: cfgDir },
      runtimeExecutable: fakeBin,
      runtimeContext,
    });
    expect(onlineResp.source).toBe('live');
    expect(onlineResp.models).toEqual(['smodel', 'gmodel_latest']);
    expect(onlineResp.modelCapabilities).toEqual([
      { slug: 'smodel', displayName: 'Sonus', serviceTiers: [] },
      { slug: 'gmodel_latest', displayName: 'GLM-5.4', serviceTiers: [] },
    ]);
  });

  it('rejects Qoder static fallback in resolveDispatchLaunchSpec and createDispatchModelProbe', async () => {
    const dir = makeTempDir('botmux-qoder-dispatch-');
    const cfgDir = join(dir, 'qoder-cfg');
    mkdirSync(cfgDir, { recursive: true });
    const fakeBin = join(dir, 'qodercli-offline');
    writeFileSync(fakeBin, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const adapter = createQodercliAdapter(fakeBin);

    // Direct resolveDispatchLaunchSpec rejects QODER_STATIC_FALLBACK_MARKER array.
    const directRes = await resolveDispatchLaunchSpec({
      requested: { model: 'smodel' },
      target: { cliId: 'qodercli' },
      detectModels: () => adapter.detectModels!({ env: { QODER_CONFIG_DIR: cfgDir } }),
    });
    expect(directRes.ok).toBe(false);

    // Dispatch probe also fails closed via cached model catalog.
    const probe = createDispatchModelProbe({
      target: { larkAppId: 'cli_qoder_dispatch_offline', cliId: 'qodercli', env: { QODER_CONFIG_DIR: cfgDir } } as any,
      callerEnv: { PATH: process.env.PATH },
      adapter,
      catalog: createModelCatalog(),
    });
    await expect(probe()).resolves.toEqual({ status: 'static_fallback' });
  });
});

describe('Friendly Qoder model display labels across pickers and Dashboard', () => {
  it('renders human-readable Qoder model names in session /models picker while keeping exact modelId values', () => {
    registerBot({
      larkAppId: 'cli_qoder_picker',
      larkAppSecret: 'secret',
      cliId: 'qodercli',
      allowedUsers: ['ou_owner'],
    } as any);

    const ds = {
      larkAppId: 'cli_qoder_picker',
      chatId: 'oc_qoder',
      activeModel: 'smodel',
      session: {
        sessionId: 'sess-qoder-picker',
        chatId: 'oc_qoder',
        cliId: 'qodercli',
        model: 'smodel',
      },
    } as any;

    const card = JSON.parse(buildSessionModelPickerCard(
      ds,
      'om_root',
      ['smodel', 'cmodel', 'jmodel', 'gmodel_latest', 'qmodel_latest', 'dmodel', 'mmodel', 'byok/o3'],
      'smodel',
      'en',
      'session_model_pick',
      undefined,
      undefined,
      { 'byok/o3': 'OpenAI o3' },
    ));

    const selectAction = card.elements
      .flatMap((el: any) => el.actions ?? [])
      .find((action: any) => action.tag === 'select_static');
    expect(selectAction).toBeDefined();
    expect(selectAction.initial_option).toBe('smodel');
    expect(selectAction.placeholder.content).toBe('Sonus');

    const optionPairs = selectAction.options.map((opt: any) => [opt.value, opt.text.content]);
    expect(optionPairs).toEqual([
      ['smodel', 'Sonus (current)'],
      ['cmodel', 'Cantus'],
      ['jmodel', 'Step-5'],
      ['gmodel_latest', 'GLM-5.4'],
      ['qmodel_latest', 'Qwen4-Max'],
      ['dmodel', 'DeepSeek-V4-Pro'],
      ['mmodel', 'MiniMax-M3.1-Flash'],
      ['byok/o3', 'OpenAI o3'],
    ]);
  });

  it('renders friendly Qoder model names in default model picker card while keeping exact modelId values', () => {
    const card = JSON.parse(buildDefaultModelPickerCard(
      'cli_qoder_default',
      ['smodel', 'cmodel', 'gmodel_latest', 'mmodel'],
      'gmodel_latest',
      'en',
      'qodercli',
      { cliId: 'qodercli' },
    ));

    const selectAction = card.elements
      .flatMap((el: any) => el.actions ?? [])
      .find((action: any) => action.tag === 'select_static');
    expect(selectAction).toBeDefined();
    expect(selectAction.initial_option).toBe('gmodel_latest');
    expect(selectAction.placeholder.content).toBe('GLM-5.4');
    expect(selectAction.options.slice(1).map((opt: any) => [opt.value, opt.text.content])).toEqual([
      ['smodel', 'Sonus'],
      ['cmodel', 'Cantus'],
      ['gmodel_latest', 'GLM-5.4'],
      ['mmodel', 'MiniMax-M3.1-Flash'],
    ]);
  });

  it('populates modelChoiceLabels for qodercli bots in /botconfig card data and Dashboard catalogModelLabels', () => {
    registerBot({
      larkAppId: 'cli_qoder_config_card',
      larkAppSecret: 'secret',
      cliId: 'qodercli',
      model: 'smodel',
      allowedUsers: ['ou_owner'],
    } as any);

    const cardData = getConfigCardData('cli_qoder_config_card', ['smodel', 'cmodel', 'jmodel', 'gmodel_latest']);
    expect(cardData?.model).toBe('smodel');
    expect(cardData?.modelChoices).toEqual(['smodel', 'cmodel', 'jmodel', 'gmodel_latest']);
    expect(cardData?.modelChoiceLabels).toEqual({
      smodel: 'Sonus',
      cmodel: 'Cantus',
      jmodel: 'Step-5',
      gmodel_latest: 'GLM-5.4',
    });

    const dashLabels = catalogModelLabels(
      ['smodel', 'cmodel', 'jmodel', 'gmodel_latest', 'qmodel_latest', 'dmodel', 'mmodel'],
      undefined,
      'qodercli',
    );
    expect(dashLabels).toEqual({
      smodel: 'Sonus',
      cmodel: 'Cantus',
      jmodel: 'Step-5',
      gmodel_latest: 'GLM-5.4',
      qmodel_latest: 'Qwen4-Max',
      dmodel: 'DeepSeek-V4-Pro',
      mmodel: 'MiniMax-M3.1-Flash',
    });
  });
});

describe('Quota-fallback cross-CLI transcript handoff allowlist', () => {
  it('allows qoder-jsonl native transcripts while excluding atomcode index metadata', () => {
    expect(isConversationTranscriptKind('qoder-jsonl')).toBe(true);
    expect(isConversationTranscriptKind('atomcode')).toBe(false);
    expect(isConversationTranscriptKind('minimax')).toBe(false);
    expect(isConversationTranscriptKind('claude')).toBe(true);
  });
});

describe('Qoder and AtomCode auto session/group title one-shot hooks', () => {
  it.each([
    {
      cliId: 'qodercli' as const,
      expectedPrefix: ['--permission-mode', 'dont_ask', '--tools', '', '--no-session-persistence', '-p', '--'],
    },
    {
      cliId: 'atomcode' as const,
      expectedPrefix: ['--ephemeral', '--no-tools', '--no-telemetry', '--dev', '-p'],
    },
  ])('executes generateOneShotTitle for $cliId with verified non-interactive argv ordering', async ({ cliId, expectedPrefix }) => {
    if (process.platform === 'win32') return;
    const home = makeTempDir(`botmux-title-${cliId}-`);
    const configFile = join(home, 'global.json');
    const argvLog = join(home, 'argv.json');
    writeFileSync(configFile, '{}');
    setEnv('HOME', home);
    setEnv('USERPROFILE', home);
    setEnv('SESSION_DATA_DIR', join(home, '.botmux', 'data'));
    setEnv('BOTMUX_GLOBAL_CONFIG_FILE', configFile);
    setEnv('BOTMUX_SANDBOX', '0');
    invalidateGlobalConfigCache();

    const node = resolveNodeExecutable();
    if (!node) throw new Error('real Node executable is required for one-shot title fixture');
    const fakeCli = join(home, `fake-${cliId}.mjs`);
    writeFileSync(
      fakeCli,
      `#!${node}
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)));
console.log('Refactor Auth Flow');
`,
      { mode: 0o700 },
    );

    expect(supportsOneShotTitle(cliId)).toBe(true);
    expect(ONE_SHOT_ARGV[cliId]?.slice(1)).toEqual(expectedPrefix);
    expect(oneShotTitleAllowed({ cliId, sandbox: 'off' })).toBe(true);

    const appId = `cli_title_${cliId}`;
    registerBot({
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId,
      cliPathOverride: fakeCli,
      sandbox: 'off',
      allowedUsers: ['ou_owner'],
    } as any);

    const title = await generateOneShotTitle({
      larkAppId: appId,
      chatId: `oc_title_${cliId}`,
      userText: 'Please refactor the OAuth login callback',
      maxLen: 20,
      logTag: `test-${cliId}`,
    });

    expect(title).toBe('Refactor Auth Flow');
    const observedArgv = JSON.parse(readFileSync(argvLog, 'utf8')) as string[];
    expect(observedArgv.slice(0, expectedPrefix.length)).toEqual(expectedPrefix);
    expect(observedArgv).toHaveLength(expectedPrefix.length + 1);
    expect(observedArgv.at(-1)).toContain('Please refactor the OAuth login callback');
  });
});

describe('飞书模型卡标签 R2 硬化：重名消歧与超长/控制字符边界', () => {
  function registerQoderPickerBot(appId: string): void {
    registerBot({
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'qodercli',
      allowedUsers: ['ou_owner'],
    } as any);
  }

  function qoderDs(appId: string, model = 'byok/openai'): any {
    return {
      larkAppId: appId,
      chatId: 'oc_qoder_labels',
      activeModel: model,
      session: { sessionId: `sess-${appId}`, chatId: 'oc_qoder_labels', cliId: 'qodercli', model },
    };
  }

  function firstSelect(cardJson: string): any {
    const card = JSON.parse(cardJson);
    return card.elements.flatMap((el: any) => el.actions ?? []).find((action: any) => action.tag === 'select_static');
  }

  it('不同 modelId 的相同 displayName 在会话卡与默认卡追加 slug 消歧，提交 value 不变', () => {
    registerQoderPickerBot('cli_qoder_dup_session');
    const extra = { 'byok/openai': 'GPT-5', 'byok/azure': 'GPT-5' };
    const sessionSelect = firstSelect(buildSessionModelPickerCard(
      qoderDs('cli_qoder_dup_session'), 'om_root',
      ['byok/openai', 'byok/azure', 'smodel'], 'byok/openai', 'en', 'session_model_pick',
      undefined, undefined, extra,
    ));
    expect(sessionSelect.initial_option).toBe('byok/openai');
    expect(sessionSelect.placeholder.content).toBe('GPT-5 (byok/openai)');
    const sessionPairs = sessionSelect.options.map((o: any) => [o.value, o.text.content]);
    // 当前选中项额外带「(current)」标记；消歧后缀必须在该标记之前。
    expect(sessionPairs[0]).toEqual(['byok/openai', 'GPT-5 (byok/openai) (current)']);
    expect(sessionPairs[1]).toEqual(['byok/azure', 'GPT-5 (byok/azure)']);
    expect(sessionPairs[2]).toEqual(['smodel', 'Sonus']);

    const defaultSelect = firstSelect(buildDefaultModelPickerCard(
      'cli_qoder_dup_default',
      ['byok/openai', 'byok/azure'], 'byok/azure', 'en', 'qodercli',
      { cliId: 'qodercli' }, undefined, false, undefined, false, extra,
    ));
    expect(defaultSelect.initial_option).toBe('byok/azure');
    expect(defaultSelect.placeholder.content).toBe('GPT-5 (byok/azure)');
    // 第一个选项是「CLI 默认」哨兵，其后才是模型选项。
    expect(defaultSelect.options.slice(1).map((o: any) => [o.value, o.text.content])).toEqual([
      ['byok/openai', 'GPT-5 (byok/openai)'],
      ['byok/azure', 'GPT-5 (byok/azure)'],
    ]);
  });

  it('超长 displayName 不进入卡片，卡片与请求体均低于飞书 30KB 预算；控制字符被清理', () => {
    registerQoderPickerBot('cli_qoder_long_label');
    const huge = '长'.repeat(20_000); // 20k 码点 / 60KB UTF-8 的病态名称
    const cardJson = buildSessionModelPickerCard(
      qoderDs('cli_qoder_long_label', 'byok/long'), 'om_root',
      ['byok/long', 'smodel'], 'byok/long', 'en', 'session_model_pick',
      undefined, undefined, { 'byok/long': huge, smodel: 'Sonus' },
    );
    expect(Buffer.byteLength(cardJson, 'utf8')).toBeLessThan(TURN_REPLY_CARD_MAX_BYTES);
    expect(turnReplyCardRequestBytes(cardJson, 'oc_qoder_labels')).toBeLessThan(TURN_REPLY_CARD_MAX_BYTES);
    expect(cardJson).not.toContain('长'.repeat(100));
    const select = firstSelect(cardJson);
    expect(select.options.find((o: any) => o.value === 'byok/long').text.content).toBe('byok/long (current)');
    expect(select.options.find((o: any) => o.value === 'smodel').text.content).toBe('Sonus');

    const controlSelect = firstSelect(buildSessionModelPickerCard(
      qoderDs('cli_qoder_control'), 'om_root',
      ['byok/ctrl'], 'byok/ctrl', 'en', 'session_model_pick',
      undefined, undefined, { 'byok/ctrl': 'Evil\u001b[31mName\u0000' },
    ));
    const ctrlText = controlSelect.options.find((o: any) => o.value === 'byok/ctrl').text.content;
    expect(ctrlText).not.toContain('\u001b');
    expect(ctrlText).not.toContain('\u0000');
    expect(ctrlText).toBe('Evil[31mName (current)');
  });

  it('sanitizeCardModelLabel / truncateUtf8Bytes / disambiguateCardModelLabels 的边界', () => {
    expect(sanitizeCardModelLabel('  Sonus  ')).toBe('Sonus');
    expect(sanitizeCardModelLabel('a\u0000b\u001bc')).toBe('abc');
    expect(sanitizeCardModelLabel('   ')).toBeNull();
    expect(sanitizeCardModelLabel(null)).toBeNull();
    expect(sanitizeCardModelLabel('x'.repeat(MAX_CARD_MODEL_LABEL_CHARS + 1))).toBeNull();
    expect(sanitizeCardModelLabel('x'.repeat(MAX_CARD_MODEL_LABEL_CHARS))).toHaveLength(MAX_CARD_MODEL_LABEL_CHARS);
    // 码点不超 64 但 UTF-8 字节超 192（多字节放大）同样拒绝。
    expect(sanitizeCardModelLabel('😀'.repeat(48))).toBe('😀'.repeat(48)); // 192 bytes / 48 码点
    expect(sanitizeCardModelLabel('😀'.repeat(49))).toBeNull(); // 196 bytes
    expect(MAX_CARD_MODEL_LABEL_BYTES).toBe(192);
    expect(truncateUtf8Bytes('abcdefgh', 6)).toBe('abc…'); // 截断到 3 ASCII + 省略号(3B) = 6B
    expect(Buffer.byteLength(truncateUtf8Bytes('abcdef', 4), 'utf8')).toBeLessThanOrEqual(4);
    expect(Buffer.byteLength(truncateUtf8Bytes('😀😀😀', 8), 'utf8')).toBeLessThanOrEqual(8);
    expect(truncateUtf8Bytes('短', 10)).toBe('短');
    expect(disambiguateCardModelLabels(['a', 'b'], { a: 'GPT-5', b: 'GPT-5' })).toEqual({
      a: 'GPT-5 (a)', b: 'GPT-5 (b)',
    });
    expect(disambiguateCardModelLabels(['a', 'b'], { a: 'Sonus', b: 'GLM' })).toEqual({ a: 'Sonus', b: 'GLM' });
    expect(disambiguateCardModelLabels(['a'], undefined)).toBeUndefined();
  });
});

describe('飞书模型卡 R3 组合边界：最大选项数 × 多字节重名 × 最长 modelId', () => {
  // Kimi R3 review 6228851934 的真实探针夹具：50 个输入模型 → 默认卡 49 个模型
  // 选项 + 1 个哨兵；modelId 取 pattern 允许的 128 / 161 字符；重名标签取 64 个
  // emoji（64 码点、256 UTF-8 字节，恰好绕过旧的 64 码点上限）。
  const emojiName = '😀'.repeat(64);
  const slug128 = (i: number): string => `m${String(i).padStart(2, '0')}${'x'.repeat(125)}`; // 1+2+125=128
  const slug161 = (i: number): string => `m${String(i).padStart(2, '0')}${'x'.repeat(125)}#${'v'.repeat(32)}`; // 128+1+32=161
  const probeChatId = 'oc_0123456789abcdef0123456789abcdef';

  function buildWorstDefaultCard(mkSlug: (i: number) => string, withLabels: boolean): string {
    const models = Array.from({ length: 50 }, (_, i) => mkSlug(i));
    const labels: Record<string, string> = {};
    if (withLabels) for (const m of models) labels[m] = emojiName;
    return buildDefaultModelPickerCard(
      'cli_qoder_r3', models, models[0], 'en', 'qodercli',
      { cliId: 'qodercli' }, undefined, false, undefined, false,
      withLabels ? labels : undefined,
    );
  }

  it.each([
    ['128 字符 modelId', slug128],
    ['161 字符 variant modelId', slug161],
  ])('$s + 64-emoji 重名标签：请求体必须低于 30KB 且全部 option value 保留', (_name, mk) => {
    const cardJson = buildWorstDefaultCard(mk, true);
    const wire = turnReplyCardRequestBytes(cardJson, probeChatId);
    expect(wire).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    const select = firstSelectLike(cardJson);
    const values = select.options.map((o: any) => o.value).filter((v: string) => v !== '__unset__');
    // 49 个模型选项（limit 49，选中项保留）；value 是完整长 slug，不被截断。
    expect(values).toHaveLength(49);
    expect(values[0]).toBe(mk(0));
    expect(values.every((v: string) => v.length >= 128)).toBe(true);
    // 病态多字节标签被字节预算拒绝后回退 slug：卡片里不得出现 64-emoji 标签。
    expect(cardJson).not.toContain(emojiName);
  });

  it('无 extra labels 的最长 slug 组合同样在预算内（安全降级空间）', () => {
    const cardJson = buildWorstDefaultCard(slug161, false);
    expect(turnReplyCardRequestBytes(cardJson, probeChatId)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
  });

  it('fitModelPickerCardToBudget 对合成超大卡片逐轮截断文案并保留全部 value', () => {
    const card = {
      config: { wide_screen_mode: true },
      elements: [{
        tag: 'action',
        actions: [{
          tag: 'select_static',
          placeholder: { tag: 'plain_text', content: 'P'.repeat(5000) },
          options: Array.from({ length: 50 }, (_, i) => ({
            text: { tag: 'plain_text', content: `标签${'长'.repeat(1000)}-${i}` },
            value: slug161(i),
          })),
        }],
      }],
    };
    const fitted = fitModelPickerCardToBudget(card);
    const wire = turnReplyCardRequestBytes(fitted, probeChatId);
    expect(wire).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    const parsed = JSON.parse(fitted);
    const select = parsed.elements[0].actions[0];
    expect(select.options).toHaveLength(50);
    expect(select.options[0].value).toBe(slug161(0));
    expect(select.options.every((o: any) => Buffer.byteLength(o.text.content, 'utf8') <= 223)).toBe(true);
    expect(select.placeholder.content).toContain('…');
  });

  it('通过 builder 的极端合法组合（192B 重名标签 + 161 字符 slug 后缀）触发整卡预算收敛且 value 不丢', () => {
    // 64 个 CJK 字符 = 64 码点 / 192 UTF-8 字节，恰好通过单标签两道上限；
    // 49 个默认卡选项全部重名，消歧再追加 161 字符 slug —— 原始请求体仍超 30KB，
    // 只能由 builder 末端的 fitModelPickerCardToBudget 收敛。
    const cjkName = '长'.repeat(64);
    const models = Array.from({ length: 50 }, (_, i) => slug161(i));
    const labels: Record<string, string> = {};
    for (const m of models) labels[m] = cjkName;
    const cardJson = buildDefaultModelPickerCard(
      'cli_qoder_r3_fit', models, models[0], 'en', 'qodercli',
      { cliId: 'qodercli' }, undefined, false, undefined, false, labels,
    );
    expect(turnReplyCardRequestBytes(cardJson, probeChatId)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    const select = firstSelectLike(cardJson);
    const modelOptions = select.options.filter((o: any) => o.value !== '__unset__');
    expect(modelOptions).toHaveLength(49);
    expect(modelOptions[0].value).toBe(slug161(0)); // value 原样保留
    // R4 起预算降级对模型下拉回退完整 modelId（而非截断 name (slug)），文案唯一。
    expect(modelOptions[0].text.content).toBe(slug161(0));
    const fitTexts = modelOptions.map((o: any) => o.text.content);
    expect(new Set(fitTexts).size).toBe(modelOptions.length);
  });
});

function firstSelectLike(cardJson: string): any {
  const card = JSON.parse(cardJson);
  return card.elements.flatMap((el: any) => el.actions ?? []).find((action: any) => action.tag === 'select_static');
}

describe('飞书模型卡 R4：预算降级不得重新引入重名歧义', () => {
  const probeChatId = 'oc_0123456789abcdef0123456789abcdef';
  // Kimi R4 review 6229165219 探针夹具：161 字符 modelId 共享前 159 字符、
  // 仅末两位不同（差异落在 DEFAULT_MODEL_VALUE_PATTERN 的 #variant 尾部）。
  const slugR4 = (i: number): string => `m${'x'.repeat(127)}#${'v'.repeat(30)}${String(i).padStart(2, '0')}`;
  const cjkName = '长'.repeat(64); // 64 码点 / 192 UTF-8 字节，恰好通过单标签两道上限

  it('长公共前缀 + 末尾差异的重名标签触发预算降级时，显示文案必须与 value 一样唯一', () => {
    const models = Array.from({ length: 50 }, (_, i) => slugR4(i));
    const labels: Record<string, string> = {};
    for (const m of models) labels[m] = cjkName;
    const cardJson = buildDefaultModelPickerCard(
      'cli_qoder_r4', models, models[0], 'en', 'qodercli',
      { cliId: 'qodercli' }, undefined, false, undefined, false, labels,
    );
    // 整卡预算仍须达标。
    expect(turnReplyCardRequestBytes(cardJson, probeChatId)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    const select = firstSelectLike(cardJson);
    expect(select.value.action).toBe('models_default_pick');
    const modelOptions = select.options.filter((o: any) => o.value !== '__unset__');
    expect(modelOptions).toHaveLength(49);
    // 全部完整 value 保留（含末尾两位差异）。
    expect(modelOptions.map((o: any) => o.value)).toEqual(models.slice(0, 49).map((_, i) => slugR4(i)));
    // 关键不变量：降级后的显示文案两两不同（旧的整串截断会把末尾差异抹成同一个省略号）。
    const texts = modelOptions.map((o: any) => o.text.content);
    expect(new Set(texts).size).toBe(modelOptions.length);
    // 预算降级策略：模型选项文案回退为完整 modelId（唯一且有界），不再截断 name (slug)。
    expect(texts).toEqual(modelOptions.map((o: any) => o.value));
    // 占位符同步回退到当前选中的完整 slug。
    expect(select.placeholder.content).toBe(models[0]);
  });
});

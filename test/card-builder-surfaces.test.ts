import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  buildQuotePickerCard,
  buildCodexAppThreadSelectCard,
  buildAntigravitySharedConvSelectCard,
  buildRepoSelectCard,
  buildStreamingCard,
  buildTurnTerminalFooterPatch,
  buildTurnTerminalReceiptCard,
  quotePickerFilter,
  type ActivityCardLabel,
  type QuotePickerEntry,
} from '../src/im/lark/card-builder.js';
import { cardVisibleText } from './helpers/card-visible-text.js';
import { globalConfigPath, invalidateGlobalConfigCache } from '../src/global-config.js';
import { streamCardExecutionLabel } from '../src/core/stream-card-activity.js';
import { projectExecutionActivity, type ExecutionActivityInput } from '../src/core/execution-activity.js';
import { traexCapacityQueueVisible } from '../src/adapters/cli/traex.js';
import { t } from '../src/i18n/index.js';

describe('missing-directory card visible path', () => {
  it.each(['/tmp/plain/repo', '/tmp/gone_dir/[repo]*', 'C:\\gone_dir\\repo'])('%s survives wire escaping', (path) => {
    const card = buildRepoSelectCard([], undefined, 'om_missing', 'zh', false, {
      missingPath: path, opening: true,
    });
    expect(cardVisibleText(card)).toContain(path);
  });
});

describe('startup failure card diagnosis', () => {
  function build(reason?: string) {
    return JSON.parse(buildStreamingCard('session', 'om_root', '', 'Task', '', 'interrupted', 'pi',
      'hidden', 'nonce', undefined, false, false, 'en', undefined, undefined, false, undefined,
      undefined, undefined, undefined, undefined, [], false, undefined, false, undefined, true, reason));
  }
  function controls(node: any): unknown[] {
    if (!node || typeof node !== 'object') return [];
    if (node.tag === 'button') return [node];
    return Object.values(node).flatMap(controls);
  }

  it('renders a daemon-owned reason even when output is hidden, without changing callback semantics', () => {
    const reason = 'Startup failure (exit code 1); pending inputs stopped.';
    const before = build();
    const after = build(reason);
    expect(JSON.stringify(after)).toContain(reason);
    expect(controls(after)).toEqual(controls(before));
    expect(after.header).toEqual(before.header);
  });
});

describe('buildStreamingCard: per-group substitute toggle', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-card-substitute-'));
    vi.stubEnv('HOME', home);
    mkdirSync(dirname(globalConfigPath()), { recursive: true });
    invalidateGlobalConfigCache();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    rmSync(home, { recursive: true, force: true });
  });

  function build(opts: {
    enabled?: boolean;
    control?: { enabled: boolean } | undefined;
    hidden?: string[];
  } = {}): any {
    const json = buildStreamingCard(
      'sess-sub',
      'om_root_sub',
      'https://example.com/term',
      'Substitute Task',
      '',
      'working' as any,
      'claude-code' as any,
      'hidden' as any,
      undefined,
      undefined,
      false,
      false,
      'zh' as any,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      (opts.hidden ?? []) as any,
      false,
      opts.control,
    );
    return JSON.parse(json);
  }

  function cardButtons(node: any): any[] {
    if (!node || typeof node !== 'object') return [];
    if (Array.isArray(node)) return node.flatMap(cardButtons);
    return [
      ...(node.tag === 'button' ? [node] : []),
      ...Object.values(node).flatMap(cardButtons),
    ];
  }

  function substituteButton(card: any): any {
    return cardButtons(card).find((button: any) => button.value?.action === 'toggle_substitute');
  }

  it('does not render without a resolved control (fail-closed)', () => {
    expect(substituteButton(build({ control: undefined }))).toBeFalsy();
  });

  it('renders the close action when the group is currently enabled', () => {
    const btn = substituteButton(build({ control: { enabled: true } }));
    expect(btn).toBeTruthy();
    expect(btn.text.content).toContain('关闭替身模式');
    expect(btn.value.action).toBe('toggle_substitute');
    expect(btn.value.desired).toBe('off');
    expect(btn.value.root_id).toBe('om_root_sub');
    expect(btn.value.session_id).toBe('sess-sub');
  });

  it('renders the open action when the group is currently disabled', () => {
    const btn = substituteButton(build({ control: { enabled: false } }));
    expect(btn).toBeTruthy();
    expect(btn.text.content).toContain('开启替身模式');
    expect(btn.value.desired).toBe('on');
  });

  it('honors hiddenStreamingCardButtons=substitute', () => {
    expect(substituteButton(build({ control: { enabled: true }, hidden: ['substitute'] }))).toBeFalsy();
  });

  it('keeps display and session controls reachable', () => {
    const card = build({ control: { enabled: true } });
    const actions = cardButtons(card).map((button: any) => button.value?.action ?? 'url');
    expect(actions).toContain('toggle_display');
    expect(actions).toContain('toggle_substitute');
    expect(actions).toContain('close');
  });
});

describe('buildTurnTerminalReceiptCard', () => {
  it.each([
    ['completed', '✓ 本轮已结束 · 等待输入'],
    ['silent', '✓ 本轮已结束（AI 判断无需回复） · 等待输入'],
  ] as const)('renders a compact %s card', (kind, expected) => {
    const card = JSON.parse(buildTurnTerminalReceiptCard(kind, 'zh'));
    expect(card).toMatchObject({
      schema: '2.0',
      config: { width_mode: 'default' },
      body: {
        padding: '8px 12px 8px 12px',
        elements: [{
          tag: 'markdown',
          text_size: 'notation_small_v2',
          content: `<font color='grey'>${expected}</font>`,
        }],
      },
    });
    expect(card.header).toBeUndefined();
  });
});

describe('buildTurnTerminalFooterPatch', () => {
  const footerCard = (content: string) => JSON.stringify({ schema: '2.0', body: { elements: [
    { tag: 'markdown', content: 'answer' },
    { tag: 'markdown', element_id: 'botmux_reply_footer', content },
  ] } });

  it('does not claim the session awaits input when a newer turn already runs', () => {
    expect(buildTurnTerminalFooterPatch(footerCard('brand'), 'completed', 'zh', { superseded: true })).toEqual({
      content: "brand · <font color='grey'>✓ 本轮已结束</font>", alreadyApplied: false,
    });
    expect(buildTurnTerminalFooterPatch(footerCard('brand'), 'silent', 'en', { superseded: true })?.content)
      .toBe("brand · <font color='grey'>✓ Turn ended (AI determined no reply was needed)</font>");
  });

  it.each([
    ['completed', { superseded: true }],
    ['silent', {}],
    ['silent', { superseded: true }],
  ] as const)('treats a footer that already carries any receipt as applied (%s %o)', (kind, opts) => {
    const written = buildTurnTerminalFooterPatch(footerCard('brand'), 'completed', 'zh')!.content;
    expect(buildTurnTerminalFooterPatch(footerCard(written), kind, 'zh', opts)).toEqual({ content: written, alreadyApplied: true });
    const superseded = buildTurnTerminalFooterPatch(footerCard('brand'), 'completed', 'en', { superseded: true })!.content;
    expect(buildTurnTerminalFooterPatch(footerCard(superseded), kind, 'en', opts)).toEqual({ content: superseded, alreadyApplied: true });
  });

  it('returns only footer content even when the provider readback has normalized the body', () => {
    const body = '- item**Next heading**\n- another item';
    const card = { schema: '2.0', body: { elements: [
      { tag: 'markdown', content: body },
      { tag: 'column_set', columns: [{ tag: 'column', elements: [{
        tag: 'markdown', element_id: 'botmux_reply_footer', content: 'brand · 发送给：<at id=ou_user></at>',
      }] }] },
      { tag: 'button', value: { action: 'feedback' } },
    ] } };
    const input = JSON.stringify(card);
    const patch = buildTurnTerminalFooterPatch(input, 'completed', 'zh');
    expect(patch).toEqual({
      content: "brand · 发送给：<at id=ou_user></at> · <font color='grey'>✓ 本轮已结束 · 等待输入</font>",
      alreadyApplied: false,
    });
    expect(JSON.stringify(card)).toBe(input);
    expect(JSON.stringify(patch)).not.toContain(body);
    expect(buildTurnTerminalFooterPatch(JSON.stringify({ schema: '2.0', body: { elements: [{
      tag: 'markdown', element_id: 'botmux_reply_footer', content: patch!.content,
    }] } }), 'completed', 'zh')).toEqual({ content: patch!.content, alreadyApplied: true });
  });

  it.each(['not json', '{}', JSON.stringify({ schema: '2.0', body: { elements: [] } }),
    JSON.stringify({ schema: '2.0', body: { elements: [{ element_id: 'botmux_reply_footer', content: '' }] } }),
  ])('declines a missing or invalid footer: %s', input => {
    expect(buildTurnTerminalFooterPatch(input, 'completed', 'zh')).toBeUndefined();
  });
});

describe('streaming execution activity', () => {
  const execution = { startedAtMs: 1000, workerGeneration: 2, lastProgressAtMs: 2000 };
  const turn = { cliId: 'traex', status: 'working', workerGeneration: 2, execution, nowMs: 5000, content: '' };

  function cardLabel(input: Omit<ExecutionActivityInput, 'capacityQueued'> & { cliId: string; content: string }, modelQueueNotify = true) {
    return streamCardExecutionLabel(input.cliId, projectExecutionActivity({
      ...input, capacityQueued: traexCapacityQueueVisible(input.content),
    }), modelQueueNotify);
  }

  it('requires explicit opt-in to render queue status while preserving execution facts', () => {
    const observed = projectExecutionActivity({ ...turn, capacityQueued: true });
    expect(observed).toMatchObject({ phase: 'model_queue' });
    expect(streamCardExecutionLabel('traex', observed)).toMatchObject({ activity: 'working', elapsedSeconds: 4 });
    expect(streamCardExecutionLabel('traex', observed, false)).toMatchObject({ activity: 'working' });
    expect(streamCardExecutionLabel('traex', observed, true)).toMatchObject({ activity: 'model_queue' });
    expect(observed).toMatchObject({ phase: 'model_queue' });
  });

  it('advances elapsed and last progress age without inventing a failure', () => {
    expect(cardLabel(turn)).toEqual({ activity: 'working', elapsedSeconds: 4, progressAgeSeconds: 3 });
    expect(cardLabel({ ...turn, nowMs: 65_000 })).toEqual({ activity: 'working', elapsedSeconds: 64, progressAgeSeconds: 63 });
  });

  it.each(['antigravity', 'claude-code', 'codex', 'opencode'])('shows verified local work and progress age for %s', cliId => {
    const local = { ...turn, cliId };
    expect(cardLabel({ ...local, execution: undefined })).toBeUndefined();
    expect(cardLabel({ ...local, execution: { ...execution, lastProgressAtMs: undefined } }))
      .toEqual({ activity: 'working', elapsedSeconds: 4, workerAlive: true });
    expect(cardLabel({ ...local, execution: { ...execution, stage: 'tool_started' } }))
      .toEqual({ activity: 'tool', elapsedSeconds: 4, progressAgeSeconds: 3, workerAlive: true });
  });

  it('distinguishes a running tool, its completion, and native model capacity queue', () => {
    expect(cardLabel({ ...turn, execution: { ...execution, stage: 'tool_started' } })?.activity).toBe('tool');
    expect(cardLabel({ ...turn, execution: { ...execution, stage: 'tool_returned' } })?.activity).toBe('working');
    const queue = '◆ Queued for capacity (3s • esc to interrupt)';
    expect(cardLabel({ ...turn, content: queue })?.activity).toBe('model_queue');
    expect(cardLabel({ ...turn, content: '◆ Queued for next turn (3s • esc to interrupt)' })?.activity).toBe('working');
    expect(cardLabel({ ...turn, content: `${queue}\n✧ Thinking… (4s • esc to interrupt)` })?.activity).toBe('working');
  });

  it('prefers a real tool-start event over a capacity banner still on screen', () => {
    const queue = '◆ Queued for capacity (3s • esc to interrupt)';
    expect(cardLabel({ ...turn, content: queue, execution: { ...execution, stage: 'tool_started' } })?.activity).toBe('tool');
  });

  it('omits stale generations, unknown start times, settled turns, and remote CLIs', () => {
    for (const input of [
      { ...turn, workerGeneration: 3 }, { ...turn, execution: undefined },
      { ...turn, nowMs: 500 }, { ...turn, status: 'idle' },
      { ...turn, status: 'limited' }, { ...turn, cliId: 'remote-runner' },
      { ...turn, cliId: 'riff', execution: { ...execution, stage: 'tool_started' as const } },
    ]) expect(cardLabel(input)).toBeUndefined();
  });

  it.each([NaN, Infinity, -1])('omits an invalid execution start: %s', startedAtMs => {
    expect(cardLabel({ ...turn, execution: { ...execution, startedAtMs } })).toBeUndefined();
  });

  it.each([NaN, Infinity, 5001, undefined])('omits an invalid, future or absent progress time without hiding valid activity: %s', lastProgressAtMs => {
    expect(cardLabel({ ...turn, execution: { ...execution, lastProgressAtMs } }))
      .toEqual({ activity: 'working', elapsedSeconds: 4 });
  });

  it('keeps the Codex App quiet screen neutral until a fault is confirmed', () => {
    const card = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'stalled', 'codex-app'));
    expect(card.header.template).toBe('blue');
  });

  it.each(['codex-app', 'codex', 'claude-code'] as const)('shows the quiet hint on the original %s card at 90 seconds since progress', cli => {
    const render = (age: number) => buildStreamingCard('s', 'om_root', '', 'task', '', 'working', cli, 'hidden',
      undefined, undefined, false, false, 'zh', undefined, undefined, false, undefined, undefined, undefined,
      { activity: 'tool', elapsedSeconds: 180, progressAgeSeconds: age });
    const hint = t('worker.codex_app.stage_tool_hint', undefined, 'zh');
    expect(render(89)).not.toContain(hint);
    expect(render(90)).toContain(hint);
    expect(render(0)).not.toContain(hint);
  });

  it.each(['codex-app', 'codex', 'claude-code'] as const)('uses a compact elapsed time and only reports observed %s progress', cli => {
    const line = (age?: number, locale: 'zh' | 'en' = 'zh', elapsedSeconds = 222) => {
      const card = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', cli, 'hidden',
        undefined, undefined, false, false, locale, undefined, undefined, false, undefined, undefined, undefined,
        { activity: 'working', elapsedSeconds, progressAgeSeconds: age, workerAlive: true }));
      return card.elements.find((element: any) => element.element_id === 'botmux_stream_activity').content;
    };
    expect(line(0)).toBe("<font color='grey'>已运行 3 分 42 秒 · 刚刚有进展</font>");
    expect(line(0, 'en')).toContain('Running for 3m 42s · Progress just now');
    expect(line(12, 'en', 3600)).toContain('Running for 1h · Last progress 12s ago');
    expect(line(89)).toContain('1 分 29 秒前有进展');
    expect(line(90)).toContain('1 分 30 秒前有进展 · 暂无新输出');
    expect(line()).toContain('已运行 3 分 42 秒 · 工作进程在线');
    expect(line()).not.toContain('刚刚有进展');
  });

  it.each(['zh', 'en'] as const)('shows one delivery summary and collapses earlier entries (%s)', locale => {
    const deliveries = (['acceptedInTurn', 'failed', 'queued', 'cancelled', 'fallback'] as const)
      .map((state, i) => ({ state, ordinal: i + 1, receivedAtMs: 1000, preview: i === 4 ? '<at id=all>hi</at>' : 'private' }));
    const render = (status: 'working' | 'idle', cli: 'codex' | 'traex' | 'codex-app' | 'pi') =>
      JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', status, cli, 'hidden',
        undefined, undefined, false, false, locale, undefined, undefined, false,
        undefined, undefined, undefined, { activity: 'working', elapsedSeconds: 1, deliveries }));
    for (const cli of ['codex', 'traex', 'codex-app'] as const) {
      const elements = render('working', cli).elements;
      const lines = elements.filter((e: any) => e.element_id === 'botmux_delivery');
      expect(lines).toHaveLength(1);
      expect(lines[0].content).toContain(t('card.delivery.fallback', undefined, locale));
      expect(lines[0].content).not.toContain('<at');
      expect(lines[0].content).not.toContain('private');
      const details = elements.find((e: any) => e.element_id === 'botmux_delivery_history');
      expect(details).toMatchObject({ tag: 'collapsible_panel', expanded: false });
      expect(details.elements).toHaveLength(4);
      expect(details.elements[0].content).toContain(t('card.delivery.cancelled', undefined, locale));
      expect(JSON.stringify(details)).not.toContain(t('card.delivery.fallback', undefined, locale));
      expect(JSON.stringify(elements)).not.toContain(t('card.status.queued_messages', { count: 0 }, locale));
      expect(JSON.stringify(render('idle', cli))).not.toContain('botmux_delivery');
    }
    expect(JSON.stringify(render('working', 'pi'))).not.toContain('botmux_delivery');
  });

  it.each(['zh', 'en'] as const)('shows the selected follow-up mode on the live Codex App card (%s)', locale => {
    const modeButton = (mode: 'queue' | 'steer', groupLocked = false, cli: 'codex-app' | 'codex' = 'codex-app', nonce?: string) => {
      const card = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', cli, 'hidden',
        nonce, undefined, false, false, locale, undefined, undefined, false,
        { context: null, tokens: null, codexAppFollowUpMode: { mode, revision: 7, groupLocked } }));
      return card.elements
        .filter((element: any) => element.tag === 'collapsible_panel')
        .flatMap((element: any) => element.elements)
        .flatMap((row: any) => row.columns ?? [])
        .flatMap((column: any) => column.elements)
        .find((element: any) => element.value?.action === 'set_codex_app_follow_up_mode');
    };
    expect(modeButton('steer', false, 'codex-app', 'nonce')).toMatchObject({
      text: { content: t('card.follow_up.switch_from_steer', undefined, locale) },
      value: { desired: 'queue', revision: 7, card_nonce: 'nonce', session_id: 's' },
    });
    expect(modeButton('queue', false, 'codex-app', 'nonce')).toMatchObject({ value: { desired: 'steer' } });
    expect(modeButton('queue', true, 'codex-app', 'nonce')).toMatchObject({
      text: { content: t('card.follow_up.group_locked', undefined, locale) }, disabled: true,
    });
    expect(modeButton('steer', false, 'codex', 'nonce')).toBeUndefined();
    expect(modeButton('steer')).toBeUndefined();
  });

  it('renders delivery rows alongside a background task label', () => {
    const card = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', 'codex-app', 'hidden',
      undefined, undefined, false, false, 'zh', undefined, undefined, false, undefined, undefined, undefined,
      { backgroundTasks: 1, deliveries: [{ ordinal: 1, receivedAtMs: 1000, state: 'pending' }] }));
    expect(card.elements.find((element: any) => element.element_id === 'botmux_delivery')?.content)
      .toContain(t('card.delivery.pending', undefined, 'zh'));
  });

  it.each(['zh', 'en'] as const)('renders phase and running time with output collapsed (%s)', locale => {
    function card(activity: ActivityCardLabel, status: 'working' | 'idle' = 'working') {
      return JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', status, 'traex', 'hidden',
        undefined, undefined, false, false, locale, undefined, undefined, false,
        undefined, undefined, undefined, activity));
    }
    const activity = { activity: 'tool', elapsedSeconds: 64, progressAgeSeconds: 12 } as const;
    const running = card(activity);
    expect(running.header.title.content).toContain(t('card.status.tool_running', undefined, locale));
    const line = running.elements.find((element: any) => element.element_id === 'botmux_stream_activity');
    expect(line.content).toContain(locale === 'en' ? '1m 4s' : '1 分 4 秒');
    expect(line.content).toContain(locale === 'en' ? 'Last progress 12s ago' : '12 秒前有进展');
    const drained = card({ ...activity, queuedMessages: 0 });
    expect(drained.elements.find((e: any) => e.element_id === 'botmux_stream_activity').content).toBe(line.content);
    const withQueue = card({ ...activity, queuedMessages: 2 });
    expect(withQueue.elements.find((e: any) => e.element_id === 'botmux_stream_activity').content)
      .toContain(locale === 'zh' ? '排队 2 条' : '2 queued');
    const waiting = card({ ...activity, activity: 'model_queue' });
    expect(waiting.header.title.content).toContain(t('card.status.model_queue', undefined, locale));
    expect(card({ ...activity, activity: 'working' }).header.title.content).toContain(t('card.status.working', undefined, locale));
    expect(card(activity, 'idle').elements.some((element: any) => element.element_id === 'botmux_stream_activity')).toBe(false);
  });
});

describe('shared-session selector source identity', () => {
  it('pins the Codex App thread selector to its source session', () => {
    const card = JSON.parse(buildCodexAppThreadSelectCard([], 'om_root', 'en', undefined, 'sess-codex-lane'));
    expect(card.elements[1].actions[0].value).toMatchObject({
      key: 'codex_app_thread_select', root_id: 'om_root', source_session_id: 'sess-codex-lane',
    });
  });

  it('pins the Antigravity shared conversation selector to its source session', () => {
    const card = JSON.parse(buildAntigravitySharedConvSelectCard([], 'om_root', 'en', 'sess-agy-lane'));
    expect(card.elements[1].actions[0].value).toMatchObject({
      key: 'antigravity_shared_conv_select', root_id: 'om_root', source_session_id: 'sess-agy-lane',
    });
  });
});

describe('buildQuotePickerCard & quotePickerFilter', () => {
  const entries: QuotePickerEntry[] = [
    { containerId: 'omt_a', containerKind: 'thread', title: '接口格式讨论', starterName: 'UserA', lastMessageAt: Date.now() - 60_000 },
    { containerId: 'omt_b', containerKind: 'thread', title: 'fork 权限', starterName: 'UserB', lastMessageAt: Date.now() - 600_000 },
    { containerId: 'om_c', containerKind: 'root', title: '普通群回复链' },
  ];

  function parse(json: string): any { return JSON.parse(json); }

  function allValues(node: any, out: any[] = []): any[] {
    if (Array.isArray(node)) { node.forEach(n => allValues(n, out)); return out; }
    if (node && typeof node === 'object') {
      for (const b of node.behaviors ?? []) if (b?.value) out.push(b.value);
      Object.values(node).forEach(v => allValues(v, out));
    }
    return out;
  }

  it('renders one selectable row per 话题 with its select action', () => {
    const card = parse(buildQuotePickerCard(entries, 'oc_1', 'om_root', 'ou_me'));
    const selects = allValues(card).filter(v => v.action === 'quote_select');
    expect(selects.map(v => v.container_id)).toEqual(['omt_a', 'omt_b', 'om_c']);
    expect(selects.map(v => v.container_kind)).toEqual(['thread', 'thread', 'root']);
  });

  it('pins every action to the invoker so a passer-by cannot repoint the card', () => {
    const card = parse(buildQuotePickerCard(entries, 'oc_1', 'om_root', 'ou_me'));
    const values = allValues(card);
    expect(values.length).toBeGreaterThan(0);
    expect(values.every(v => v.invoker_open_id === 'ou_me')).toBe(true);
  });

  it('shows no confirm button until a 话题 is selected', () => {
    const card = parse(buildQuotePickerCard(entries, 'oc_1', 'om_root', 'ou_me'));
    expect(allValues(card).some(v => v.action === 'quote_confirm')).toBe(false);
    expect(JSON.stringify(card)).toContain('点击上方任意话题');
  });

  it('adds a confirm carrying the selection once one is picked', () => {
    const card = parse(buildQuotePickerCard(
      entries, 'oc_1', 'om_root', 'ou_me', 'zh', { selectedContainerId: 'omt_b' },
    ));
    const confirm = allValues(card).find(v => v.action === 'quote_confirm');
    expect(confirm).toMatchObject({ container_id: 'omt_b', container_kind: 'thread', title: 'fork 权限' });
  });

  it('carries the follow-up token through select and confirm for one-round mode', () => {
    const card = parse(buildQuotePickerCard(
      entries, 'oc_1', 'om_root', 'ou_me', 'zh', { selectedContainerId: 'omt_a' }, 'qtok1',
    ));
    expect(allValues(card).every(v => v.follow_up === 'qtok1')).toBe(true);
    expect(JSON.stringify(card)).toContain('读取并执行我的指令');
  });

  it('pins every callback to the exact source session when one is supplied', () => {
    const card = parse(buildQuotePickerCard(
      entries, 'oc_1', 'om_root', 'ou_me', 'zh', { selectedContainerId: 'omt_a' }, '', 'public', '', 'sess-lane',
    ));
    const values = allValues(card);
    expect(values.length).toBeGreaterThan(0);
    expect(values.every(v => v.session_id === 'sess-lane')).toBe(true);
  });

  it('carries the exclusion list through re-render actions', () => {
    const card = parse(buildQuotePickerCard(
      entries, 'oc_1', 'om_root', 'ou_me', 'zh', { selectedContainerId: 'omt_a' }, '', 'public', 'om_root,omt_here',
    ));
    expect(allValues(card).every(v => v.exclude_ids === 'om_root,omt_here')).toBe(true);
  });

  it('offers a clear-search button on no match that keeps the card state', () => {
    const card = parse(buildQuotePickerCard(
      entries, 'oc_1', 'om_root', 'ou_me', 'zh', { searchQuery: 'ja' }, 'qtok1', 'public', 'om_root',
    ));
    const clear = allValues(card).filter(v => v.action === 'quote_search');
    expect(clear).toHaveLength(2);
    expect(clear.every(v => v.follow_up === 'qtok1' && v.exclude_ids === 'om_root' && v.selected === '')).toBe(true);
    expect(JSON.stringify(card)).toContain('清除搜索');
  });

  it('escapes the echoed search query in the no-match message', () => {
    const card = parse(buildQuotePickerCard(
      entries, 'oc_1', 'om_root', 'ou_me', 'zh', { searchQuery: '![x](http://evil/b)' },
    ));
    const md = card.body.elements.filter((e: any) => e.tag === 'markdown').map((e: any) => e.content).join('\n');
    expect(md).toContain('\\[x\\]');
    expect(md).not.toContain('![x](');
  });

  it('renders an empty-state instead of a bare card when no 话题 exist', () => {
    const card = buildQuotePickerCard([], 'oc_1', 'om_root', 'ou_me');
    expect(card).toContain('没有找到其他话题');
    expect(allValues(parse(card)).some(v => v.action === 'quote_select')).toBe(false);
    const parsed = parse(card);
    expect(parsed.body.elements.filter((e: any) => e.tag === 'button')).toHaveLength(0);
    expect(allValues(parsed).filter(v => v.action === 'quote_search')).toHaveLength(1);
  });

  it('paginates and disables the edge buttons', () => {
    const many: QuotePickerEntry[] = Array.from({ length: 12 }, (_, i) => ({
      containerId: `omt_${i}`, containerKind: 'thread', title: `话题${i}`, lastMessageAt: 1000 - i,
    }));
    const first = parse(buildQuotePickerCard(many, 'oc_1', 'om_root', 'ou_me', 'zh', { page: 0 }));
    const pageActions = allValues(first).filter(v => v.action === 'quote_page');
    expect(pageActions.length).toBe(2);
    expect(JSON.stringify(first)).toContain('第 1 / 3 页');
    expect(allValues(first).filter(v => v.action === 'quote_select')).toHaveLength(5);
  });

  it('clamps an out-of-range page rather than rendering an empty list', () => {
    const card = buildQuotePickerCard(entries, 'oc_1', 'om_root', 'ou_me', 'zh', { page: 99 });
    expect(allValues(parse(card)).filter(v => v.action === 'quote_select').length).toBeGreaterThan(0);
  });

  it('matches on title and starter name, case-insensitively', () => {
    expect(quotePickerFilter(entries, '接口').map(e => e.containerId)).toEqual(['omt_a']);
    expect(quotePickerFilter(entries, 'UserB').map(e => e.containerId)).toEqual(['omt_b']);
    expect(quotePickerFilter(entries, 'FORK').map(e => e.containerId)).toEqual(['omt_b']);
  });

  it('returns everything for an empty or whitespace query', () => {
    expect(quotePickerFilter(entries, '')).toHaveLength(3);
    expect(quotePickerFilter(entries, '   ')).toHaveLength(3);
    expect(quotePickerFilter(entries, undefined)).toHaveLength(3);
  });
});

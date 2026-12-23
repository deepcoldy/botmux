import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import { resolveStreamingCardFoldedLayout, type StreamingCardButtonId } from '../src/im/lark/streaming-card-buttons.js';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'botmux-folded-layout-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('BOTMUX_COORDINATION_MODE', undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function build(options: {
  folded?: boolean;
  cli?: 'codex-app' | 'antigravity' | 'onlyloops' | 'codex' | 'claude-code' | 'traex' | 'mojo';
  mode?: 'hidden' | 'screenshot';
  status?: 'working' | 'idle' | 'limited';
  adopt?: boolean;
  hidden?: StreamingCardButtonId[];
  terminal?: string;
  keysOpen?: boolean;
  usage?: any;
} = {}) {
  return JSON.parse(buildStreamingCard(
    'session', 'root', options.terminal ?? 'https://terminal.example.test/s/session',
    'Task', '', options.status ?? 'working', options.cli ?? 'codex',
    options.mode ?? 'hidden', 'nonce', undefined, options.adopt, true, 'zh',
    undefined, undefined, false, options.usage, undefined, undefined, undefined,
    undefined, options.hidden ?? [], false, undefined, options.keysOpen ?? false,
    undefined, options.folded,
  ));
}

function buttons(node: any): any[] {
  if (!node || typeof node !== 'object') return [];
  if (node.tag === 'button') return [node];
  return Object.values(node).flatMap(value =>
    Array.isArray(value) ? value.flatMap(buttons) : buttons(value));
}

function actions(card: any): string[] {
  return buttons(card).map(button => button.value?.action ?? 'terminal');
}

function walk(node: any): any[] {
  if (!node || typeof node !== 'object') return [];
  return [node, ...Object.values(node).flatMap(value =>
    Array.isArray(value) ? value.flatMap(walk) : walk(value))];
}

function moreActionsPanel(card: any): any {
  return card.elements.find((element: any) => element.tag === 'collapsible_panel');
}

function reasoningSelect(node: any): any {
  return walk(node).find(child => child.tag === 'select_static' && child.value?.action === 'set_reasoning_effort');
}

function topLevelReasoningSelects(card: any): any[] {
  return card.elements.flatMap((element: any) => [element, ...(element.actions ?? [])])
    .filter((element: any) => element.tag === 'select_static' && element.value?.action === 'set_reasoning_effort');
}

function reasoningUsage(overrides: Record<string, unknown> = {}): any {
  return {
    context: null,
    tokens: null,
    reasoningEffort: 'high',
    reasoningControl: { choices: ['low', 'high', 'xhigh'], selected: 'high', pending: false, ...overrides },
  };
}

function payloads(card: any): string[] {
  return buttons(card)
    .filter(button => button.value?.action !== 'toggle_keys_panel' && button.value?.action !== 'term_action')
    .map(button => JSON.stringify(button.value ?? button.multi_url))
    .sort();
}

describe('streaming-card folded layout', () => {
  it.each([{ value: undefined }, { value: true }, { value: 'false' }, { value: null }])(
    'keeps existing configs folded unless explicitly false: $value', ({ value }) => {
      expect(resolveStreamingCardFoldedLayout({ streamingCardFoldedLayout: value })).toBe(true);
    },
  );

  it('resolves explicit false to classic layout', () => {
    expect(resolveStreamingCardFoldedLayout({ streamingCardFoldedLayout: false })).toBe(false);
  });

  it.each(['hidden', 'screenshot'] as const)('leaves default card JSON unchanged in %s mode', mode => {
    expect(build({ mode })).toEqual(build({ mode, folded: true }));
    expect(build({ mode }).elements.some((element: any) => element.tag === 'collapsible_panel')).toBe(true);
  });

  it.each(['codex-app', 'codex', 'traex', 'claude-code'] as const)(
    'pins the compact %s terminal button first in the primary row, outside More Actions', cli => {
      const card = build({ cli });
      const primary = card.elements.find((element: any) => element.tag === 'action' && element.layout === 'flow');
      const panel = moreActionsPanel(card);
      const terminalButtons = buttons(card).filter(button => button.multi_url);
      expect(terminalButtons).toHaveLength(1);
      // First position of the primary action row, before execution details /
      // retry / compact / stop / restart / close.
      expect(primary.actions[0]).toBe(terminalButtons[0]);
      expect(primary.actions[0].text.content).toBe('🖥️ 终端');
      expect(primary.actions[0].type).toBe('primary');
      // It must not also live in (or be duplicated into) the collapsed panel.
      expect(panel).toBeDefined();
      expect(buttons(panel)).not.toContain(terminalButtons[0]);
      expect(buttons(panel).some(button => button.multi_url)).toBe(false);
      expect(panel.expanded).toBe(false);
      expect(terminalButtons[0].multi_url).toEqual(
        buttons(build({ cli, folded: false })).find(button => button.multi_url).multi_url,
      );
    },
  );

  it('renders the English compact terminal label on the primary row', () => {
    const card = JSON.parse(buildStreamingCard(
      'session', 'root', 'https://terminal.example.test/s/session', 'Task', '', 'working', 'codex',
      'hidden', 'nonce', undefined, false, true, 'en',
    ));
    const primary = card.elements.find((element: any) => element.tag === 'action' && element.layout === 'flow');
    expect(primary.actions[0].text.content).toBe('🖥️ Terminal');
  });

  it.each([true, false])('keeps terminal visibility guards in folded=%s layout', folded => {
    expect(buttons(build({ folded, hidden: ['terminal'] })).some(button => button.multi_url)).toBe(false);
    expect(buttons(build({ folded, terminal: '' })).some(button => button.multi_url)).toBe(false);
  });

  it('keeps Codex App execution details directly accessible beside the primary controls', () => {
    const card = build({ cli: 'codex-app', usage: { executionDetails: { token: 'opaque', count: 3 } } });
    const primary = card.elements.find((element: any) => element.tag === 'action' && element.layout === 'flow');
    expect(primary.actions.some((button: any) => button.value?.action === 'open_execution_details')).toBe(true);
    expect(buttons(moreActionsPanel(card)).some(button => button.value?.action === 'open_execution_details')).toBe(false);
  });

  it('keeps the direct action row in classic layout with the terminal pinned first', () => {
    const card = build({ folded: false });
    expect(card.elements.some((element: any) => element.tag === 'collapsible_panel')).toBe(false);
    expect(actions(card)).toEqual([
      'terminal', 'toggle_display', 'get_write_link', 'compact_session', 'stop_turn', 'restart', 'close',
    ]);
    expect(card.elements.find((element: any) => element.tag === 'action').layout).toBeUndefined();
    const terminal = buttons(card).find(button => button.multi_url);
    expect(terminal.type).toBe('primary');
    expect(terminal.text.content).toBe('🖥️ 终端');
  });

  it.each(['codex', 'claude-code', 'traex', 'mojo'] as const)(
    'keeps the same callback/URL payloads and visibility guards for %s', cli => {
      for (const status of ['working', 'idle', 'limited'] as const) {
        for (const adopt of [false, true]) {
          const options = { cli, status, adopt, hidden: ['stop'] as StreamingCardButtonId[] };
          expect(payloads(build({ ...options, folded: false })))
            .toEqual(payloads(build({ ...options, folded: true })));
          expect(actions(build({ ...options, folded: false }))).not.toContain('stop_turn');
          expect(actions(build({ ...options, folded: false })))
            .toContain(adopt ? 'disconnect' : 'close');
        }
      }
    },
  );

  it.each(['hidden', 'screenshot'] as const)('does not resurrect disabled controls in classic %s mode', mode => {
    const card = build({ folded: false, mode, hidden: ['output', 'terminal', 'writeLink', 'compact', 'stop', 'close', 'substitute'] });
    expect(buttons(card).filter(button => button.value?.action !== 'term_action').map(button => button.value?.action)).toEqual(['restart']);
  });

  it('restores both original terminal-key rows independently of saved folded-panel state', () => {
    const card = build({ folded: false, mode: 'screenshot' });
    expect(card).toEqual(build({ folded: false, mode: 'screenshot', keysOpen: true }));
    const rows = card.elements.filter((element: any) =>
      element.tag === 'action' && element.actions?.some((button: any) => button.value?.action === 'term_action'));
    expect(rows.map((row: any) => row.actions.length)).toEqual([5, 6]);
    expect(rows[0].actions.map((button: any) => button.text.content)).toEqual(['Esc', '^C', 'Tab', '␣ Space', '↵ Enter']);
    expect(rows.flatMap((row: any) => row.actions.map((button: any) => button.value.key)))
      .toEqual(['esc', 'ctrlc', 'tab', 'space', 'enter', 'left', 'up', 'down', 'right', 'half_page_up', 'half_page_down']);
    expect(actions(card)).not.toContain('toggle_keys_panel');
  });

  it('does not expose terminal keys for hidden output or remote CLIs in classic mode', () => {
    expect(actions(build({ folded: false }))).not.toContain('term_action');
    expect(actions(build({ folded: false, mode: 'screenshot', cli: 'mojo', terminal: '' }))).not.toContain('term_action');
  });

  it('preserves primary-mode display intent and classic layout across rebuilds', () => {
    vi.stubEnv('BOTMUX_COORDINATION_MODE', 'primary');
    const card = build({ folded: false });
    expect(buttons(card).find(button => button.value?.action === 'toggle_display').value)
      .toMatchObject({ target_display_mode: 'screenshot', card_nonce: 'nonce', session_id: 'session' });
    expect(actions(build({ folded: false, mode: 'screenshot' })).filter(action => action === 'term_action')).toHaveLength(11);
    expect(build({ folded: false })).toEqual(card);
  });

  it('does not depend on a usage snapshot or a terminal link to honor classic layout', () => {
    const card = build({ folded: false, terminal: '' });
    expect(actions(card)).toContain('toggle_display');
    expect(actions(card)).not.toContain('terminal');
    expect(actions(card)).not.toContain('get_write_link');
    expect(card.elements.some((element: any) => element.tag === 'collapsible_panel')).toBe(false);
  });

  it('offers OnlyLoops model selection and shows the pending session effort instead of the previous turn', () => {
    const usage = reasoningUsage({ choices: ['low', 'medium', 'high'], selected: 'medium', pending: true, nextTurn: true, onlyloops: { modelPicker: true, currentModel: 'group/astra', models: ['group/astra', 'group/neon'] } });
    const panel = moreActionsPanel(build({ cli: 'onlyloops', usage }));
    const select = reasoningSelect(panel);
    expect(select.initial_option).toBe('medium');
    expect(select.options.map((o: any) => o.value)).toEqual(['low', 'medium', 'high']);
    expect(select.value).toMatchObject({ expected_effort: 'medium', cli_id: 'onlyloops', card_nonce: 'nonce' });
    const picker = panel.elements.find((e: any) => e.value?.action === 'session_model_pick');
    expect(picker).toMatchObject({ tag: 'select_static', initial_option: 'group/astra', value: { expected_model: 'group/astra', card_nonce: 'nonce' } });
    expect(picker.options.map((o: any) => o.value)).toEqual(['group/astra', 'group/neon']);
    expect(walk(build({ cli: 'onlyloops', usage, adopt: true })).some(e => e.value?.action === 'session_model_pick')).toBe(false);
  });

  it.each([true, false])('shows OnlyLoops default or the observed effort with no session override (folded=%s)', folded => {
    const usage = reasoningUsage({ selected: undefined, onlyloops: { modelPicker: true, currentModel: 'm', models: ['m', 'n'] } });
    const render = () => build({ cli: 'onlyloops', folded, usage });
    expect(reasoningSelect(render()).initial_option).toBe('high');
    usage.reasoningEffort = undefined;
    const card = render();
    expect(reasoningSelect(card).placeholder.content).toContain('默认');
    expect(reasoningSelect(card).initial_option).toBeUndefined();
    expect(walk(card).filter(e => e.value?.action === 'session_model_pick')).toHaveLength(1);
  });

  it.each(['codex-app', 'antigravity'] as const)('omits the separate %s effort row in both layouts', cli => {
    for (const folded of [true, false]) {
      const usage = reasoningUsage({ selected: 'low', inline: { cli, model: 'm' } });
      usage.model = 'provider/m';
      usage.modelDisplayName = 'Alias';
      usage.modelDisplayNameModel = usage.model;
      const card = build({ cli, folded, usage });
      expect(card.elements.some((e: any) => e.content?.includes('Alias'))).toBe(false);
      expect(walk(card).filter(e => e.value?.action === 'set_reasoning_effort')).toHaveLength(0);
      expect(reasoningSelect(build({ cli, folded, usage, adopt: true }))).toBeUndefined();
    }
  });

  it('nests the reasoning selector and its scope note inside More Actions using native panel elements', () => {
    const card = build({ usage: reasoningUsage() });
    const panel = moreActionsPanel(card);
    const select = reasoningSelect(panel);

    expect(panel).toBeDefined();
    expect(select).toMatchObject({
      tag: 'select_static',
      initial_option: 'high',
      value: {
        action: 'set_reasoning_effort', root_id: 'root', session_id: 'session', cli_id: 'codex',
        stream_card_version: '1', card_nonce: 'nonce', expected_effort: 'high',
      },
    });
    expect(topLevelReasoningSelects(card)).toEqual([]);
    expect(panel.elements.slice(-2).map((element: any) => element.tag)).toEqual(['select_static', 'markdown']);
    expect(panel.elements.at(-2)).toMatchObject({ width: 'fill', margin: '6px 0px 0px 0px' });
    expect(panel.elements.at(-1).content).toContain('仅当前会话');
    // The send path performs no legacy-to-2.0 conversion: keep legacy-only
    // action/note containers out of the native collapsible panel.
    expect(panel.elements.some((element: any) => element.tag === 'action' || element.tag === 'note')).toBe(false);
  });

  it('renders More Actions when the reasoning selector is the only panel control', () => {
    const card = build({
      terminal: '',
      hidden: ['output', 'writeLink', 'compact', 'stop', 'close', 'substitute'],
      usage: reasoningUsage(),
    });
    const panel = moreActionsPanel(card);

    expect(buttons(card).map(button => button.value?.action)).toEqual(['restart']);
    expect(panel).toBeDefined();
    expect(panel.elements.map((element: any) => element.tag)).toEqual(['select_static', 'markdown']);
    expect(reasoningSelect(panel).value).toMatchObject({ action: 'set_reasoning_effort', expected_effort: 'high' });
    expect(topLevelReasoningSelects(card)).toEqual([]);
  });

  it('keeps a disabled selector and its startup-override explanation together in More Actions', () => {
    const card = build({
      cli: 'claude-code',
      usage: reasoningUsage({
        selected: 'xhigh',
        claude: { model: 'gateway/opus:1', disabledBy: 'startup' },
      }),
    });
    const panel = moreActionsPanel(card);
    const select = reasoningSelect(panel);

    expect(select).toMatchObject({
      initial_option: 'xhigh', disabled: true,
      value: { action: 'set_reasoning_effort', expected_effort: 'xhigh', expected_model: 'gateway/opus:1' },
    });
    expect(panel.elements.at(-1)).toMatchObject({ tag: 'markdown' });
    expect(panel.elements.at(-1).content).toContain('启动命令包含 /effort，可能覆盖卡片设置。请先调整启动命令。');
    expect(JSON.stringify(card.elements.filter((element: any) => element !== panel))).not.toContain('启动命令包含 /effort');
  });

  it('keeps the reasoning selector and scope note exposed in classic layout', () => {
    const card = build({ folded: false, usage: reasoningUsage() });
    const actionIndex = card.elements.findIndex((element: any) => element.tag === 'action'
      && element.actions?.some((action: any) => action.value?.action === 'set_reasoning_effort'));
    const select = reasoningSelect(card);

    expect(moreActionsPanel(card)).toBeUndefined();
    expect(actionIndex).toBeGreaterThanOrEqual(0);
    expect(card.elements[actionIndex]).toEqual({ tag: 'action', actions: [select] });
    expect(card.elements[actionIndex + 1]).toEqual({
      tag: 'note',
      elements: [{ tag: 'plain_text', content: '仅当前会话 · 运行中可切换，下一轮生效；挂起时保存到下次冷启动' }],
    });
    expect(select.width).toBeUndefined();
    expect(select.margin).toBeUndefined();
  });
});

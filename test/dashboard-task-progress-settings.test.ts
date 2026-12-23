import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CardBehaviorSection, patchCardPrefsFromBody } from '../src/dashboard/web/bot-defaults-page.js';
import type { BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';
import { parseSettings, SettingsBody } from '../src/dashboard/web/settings-page.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('../src/dashboard/web/toast.js', () => ({ toast: vi.fn() }));

let renderer: TestRenderer.ReactTestRenderer | null = null;
afterEach(() => {
  if (renderer) {
    act(() => renderer!.unmount());
    renderer = null;
  }
});

describe('task progress controls in Global Settings (settings-cards)', () => {
  it('defaults to OFF and minSteps=3, and saves both toggle and threshold dropdown', () => {
    const settings = parseSettings({});
    expect(settings.taskProgressInCard).toBe(false);
    expect(settings.taskProgressMinSteps).toBe(3);

    const onSave = vi.fn(async (_key: string, _payload: unknown, _optimistic: (value: typeof settings) => typeof settings) => {});
    act(() => {
      renderer = TestRenderer.create(React.createElement(SettingsBody, {
        settings,
        canWrite: true,
        savingKey: null,
        bound: false,
        message: null,
        autostartBlock: null,
        updateBlock: null,
        feishuLoginQr: null,
        onCloseFeishuLoginQr: vi.fn(),
        onFeishuLoginQr: vi.fn(),
        onSave,
      }));
    });

    const toggle = renderer!.root.findByProps({ 'data-action': 'toggle-task-progress-in-card' });
    expect(toggle.props.checked).toBe(false);
    act(() => toggle.props.onChange({ currentTarget: { checked: true } }));
    expect(onSave).toHaveBeenCalledWith('taskProgressInCard', { taskProgressInCard: true }, expect.any(Function));

    const menu = renderer!.root.find(node => node.props?.id === 'settings-menu-taskProgressMinSteps' && typeof node.props?.onChange === 'function');
    expect(menu.props.value).toBe('3');
    act(() => menu.props.onChange('5'));
    expect(onSave).toHaveBeenCalledWith('taskProgressMinSteps', { taskProgressMinSteps: 5 }, expect.any(Function));
  });
});

describe('task progress tri-state controls in Bot Defaults (CardBehaviorSection)', () => {
  it('defaults to inherit, saves explicit on / off / inherit and step threshold, and rolls back failed saves', async () => {
    let fail = false;
    const putCardPref = vi.fn(async () => ({ ok: !fail, status: fail ? 503 : 200, body: {} }));
    const bot: BotDefaultsRow = {
      larkAppId: 'cli_tp_ui',
      taskProgressInCard: null,
      taskProgressInCardDefault: true,
      taskProgressMinSteps: null,
      taskProgressMinStepsDefault: 3,
    };

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, { bot, putCardPref }));
    });

    const modeMenu = () => renderer!.root.find(node => node.props?.id === 'bd-menu-taskProgressInCard' && typeof node.props?.onChange === 'function');
    const stepsMenu = () => renderer!.root.find(node => node.props?.id === 'bd-menu-taskProgressMinSteps' && typeof node.props?.onChange === 'function');

    expect(modeMenu().props.value).toBe('inherit');
    expect(stepsMenu().props.value).toBe('inherit');

    // Explicit OFF override while global default is ON
    await act(async () => modeMenu().props.onChange('off'));
    expect(putCardPref).toHaveBeenLastCalledWith({ taskProgressInCard: false });
    expect(modeMenu().props.value).toBe('off');

    // Step threshold override
    await act(async () => stepsMenu().props.onChange('5'));
    expect(putCardPref).toHaveBeenLastCalledWith({ taskProgressMinSteps: 5 });
    expect(stepsMenu().props.value).toBe('5');

    // Failed save rolls back
    fail = true;
    await act(async () => modeMenu().props.onChange('on'));
    expect(putCardPref).toHaveBeenLastCalledWith({ taskProgressInCard: true });
    expect(modeMenu().props.value).toBe('off');

    // Reset back to inherit
    fail = false;
    await act(async () => modeMenu().props.onChange('inherit'));
    expect(putCardPref).toHaveBeenLastCalledWith({ taskProgressInCard: null });
    expect(modeMenu().props.value).toBe('inherit');

    await act(async () => stepsMenu().props.onChange('inherit'));
    expect(putCardPref).toHaveBeenLastCalledWith({ taskProgressMinSteps: null });
    expect(stepsMenu().props.value).toBe('inherit');

    expect(patchCardPrefsFromBody(bot, { taskProgressInCard: false, taskProgressMinSteps: 6 })).toMatchObject({
      taskProgressInCard: false,
      taskProgressMinSteps: 6,
    });
  });
});

import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { CardBehaviorSection, patchCardPrefsFromBody } from '../src/dashboard/web/bot-defaults-page.js';
import type { BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('../src/dashboard/web/toast.js', () => ({ toast: vi.fn() }));

it('renders the quiet resume notice switch from bot config, saves it, and maps the response', async () => {
  const putCardPref = vi.fn(async () => ({ ok: true, status: 200, body: { suppressResumeSuccessNotice: true } }));
  const bot: BotDefaultsRow = { larkAppId: 'cli_quiet_resume_ui', suppressResumeSuccessNotice: false };
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(CardBehaviorSection, { bot, putCardPref }));
  });
  const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-quiet-resume-notice' });
  try {
    expect(toggle().props.checked).toBe(false);

    await act(async () => toggle().props.onChange({ currentTarget: { checked: true } }));
    expect(putCardPref).toHaveBeenLastCalledWith({ suppressResumeSuccessNotice: true });
    expect(toggle().props.checked).toBe(true);

    await act(async () => renderer.update(React.createElement(CardBehaviorSection, {
      bot: { ...bot, suppressResumeSuccessNotice: true },
      putCardPref,
    })));
    expect(toggle().props.checked).toBe(true);

    await act(async () => toggle().props.onChange({ currentTarget: { checked: false } }));
    expect(putCardPref).toHaveBeenLastCalledWith({ suppressResumeSuccessNotice: false });

    expect(
      patchCardPrefsFromBody({ ...bot, suppressResumeSuccessNotice: false }, { suppressResumeSuccessNotice: true })
        .suppressResumeSuccessNotice,
    ).toBe(true);
  } finally {
    await act(async () => renderer.unmount());
  }
});

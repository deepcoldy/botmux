import React, { useState } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TriggerUserAuthSection } from '../src/dashboard/web/bot-defaults-page.js';
import type { BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let renderer: TestRenderer.ReactTestRenderer | undefined;
const ACTION = 'toggle-lark-bot-document-delivery';
const mixed = { enabled: true, tools: ['lark-cli', 'bytedcli'], capabilities: ['bytecloud'], bytecloudExecution: 'read-machine-write-actor' };

async function load(extra: Record<string, unknown> = {}, failSave = false) {
  const writes: Array<{ url: string; body: any }> = [];
  let current: any;
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      writes.push({ url: input, body: JSON.parse(String(init.body)) });
      return Response.json({ ok: !failSave, error: failSave ? 'offline' : undefined }, { status: failSave ? 503 : 200 });
    }
    return Response.json({ ok: true });
  });
  function Harness() {
    const [bot, setBot] = useState({ larkAppId: 'delivery/app', cliId: 'codex', triggerUserAuth: mixed, ...extra } as BotDefaultsRow);
    current = bot;
    return React.createElement(TriggerUserAuthSection, {
      bot, patchBot: (_appId, patch) => setBot(previous => ({ ...previous, ...patch })),
    });
  }
  await act(async () => { renderer = TestRenderer.create(React.createElement(Harness)); });
  return { root: renderer!.root, writes, bot: () => current };
}
const checkbox = () => renderer!.root.findByProps({ 'data-action': ACTION });
async function toggle(checked: boolean) {
  await act(async () => { await checkbox().props.onChange({ currentTarget: { checked }, target: { checked } }); });
}
afterEach(async () => {
  await act(async () => { renderer?.unmount(); renderer = undefined; });
  vi.unstubAllGlobals();
});

describe('Bot document delivery control', () => {
  it('starts off and saves the opt-in through the Bot-specific route', async () => {
    const h = await load();
    expect(checkbox().props.checked).toBe(false);
    expect(checkbox().props.disabled).toBe(false);
    await toggle(true);
    expect(h.writes).toEqual([{ url: '/api/bots/delivery%2Fapp/lark-bot-document-delivery', body: { enabled: true } }]);
    expect(checkbox().props.checked).toBe(true);
  });

  it.each([
    null,
    { ...mixed, enabled: false },
    { ...mixed, bytecloudExecution: 'trigger-user' },
  ])('hides the control outside mixed mode %j', async triggerUserAuth => {
    const h = await load({ triggerUserAuth, larkBotDocumentDelivery: true });
    expect(h.root.findAllByProps({ 'data-action': ACTION })).toHaveLength(0);
    expect(h.bot().larkBotDocumentDelivery).toBe(true);
    expect(h.writes).toEqual([]);
  });

  it.each([
    { triggerUserAuth: { ...mixed, capabilities: ['bytecloud', 'lark-user'] } },
    { triggerUserAuth: { ...mixed, capabilities: ['bytecloud'], legacyCapabilities: true, tools: ['bytedcli'] } },
    { larkToolBinding: false },
  ])('disables an ineligible mixed-mode control without clearing the saved choice %j', async extra => {
    const h = await load({ ...extra, larkBotDocumentDelivery: true });
    expect(checkbox().props.checked).toBe(true);
    expect(checkbox().props.disabled).toBe(true);
    await toggle(false);
    expect(h.writes).toEqual([]);
    expect(h.bot().larkBotDocumentDelivery).toBe(true);
  });

  it('keeps a saved choice through identity mode and capability changes', async () => {
    const h = await load({ larkBotDocumentDelivery: true });
    for (const mode of ['actor', 'machine', 'mixed']) {
      await act(async () => { h.root.findByProps({ 'data-action': `cli-identity-mode-${mode}` }).props.onClick(); });
      expect(h.bot().larkBotDocumentDelivery).toBe(true);
    }
    expect(checkbox().props.checked).toBe(true);
    const lark = () => h.root.findByProps({ 'data-action': 'trigger-user-auth-capability-lark-user' });
    await act(async () => { lark().props.onChange({ currentTarget: { checked: true } }); });
    expect(checkbox().props.disabled).toBe(true);
    await act(async () => { lark().props.onChange({ currentTarget: { checked: false } }); });
    expect(checkbox().props.disabled).toBe(false);
    expect(h.bot().larkBotDocumentDelivery).toBe(true);
    expect(h.writes.every(write => !write.url.endsWith('/lark-bot-document-delivery'))).toBe(true);
  });

  it('rolls back an optimistic opt-in when saving fails', async () => {
    const h = await load({}, true);
    await toggle(true);
    expect(h.bot().larkBotDocumentDelivery).toBe(false);
    expect(checkbox().props.checked).toBe(false);
  });
});

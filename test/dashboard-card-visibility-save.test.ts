import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fsp, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BotDefaultsPage } from '../src/dashboard/web/bot-defaults-page.js';
import { DropdownMenu } from '../src/dashboard/web/dashboard-components.js';
import { loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { getBotCardPrefs, updateBotCardPrefs } from '../src/services/card-prefs-store.js';
import { createDurableConfigCoordinator } from '../src/services/durable-config-coordinator.js';
import { setDurableConfigCoordinator } from '../src/services/durable-config-mutation.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { buildClosedSessionCard } from '../src/core/closed-session-card.js';
import type { Session } from '../src/types.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('../src/dashboard/web/toast.js', () => ({ toast: vi.fn() }));

const appId = 'cli_visibility_save';
const otherId = 'cli_visibility_other';
const fields = ['disableStreamingCard', 'hideClosedCardWorkingDir', 'hideClosedCardResumeCommand'] as const;
type Field = typeof fields[number];
const actions: Record<Field, string> = {
  disableStreamingCard: 'toggle-disable-streaming',
  hideClosedCardWorkingDir: 'toggle-hide-closed-card-working-dir',
  hideClosedCardResumeCommand: 'toggle-hide-closed-card-resume-command',
};
const previousConfig = process.env.BOTS_CONFIG;
const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setDurableConfigCoordinator(undefined);
  if (previousConfig === undefined) delete process.env.BOTS_CONFIG;
  else process.env.BOTS_CONFIG = previousConfig;
  dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }));
});

function fixture(initial: Partial<Record<Field, boolean>> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dashboard-visibility-save-'));
  dirs.push(dir);
  const path = join(dir, 'bots.json');
  process.env.BOTS_CONFIG = path;
  writeFileSync(path, JSON.stringify([
    { larkAppId: appId, larkAppSecret: 'fixture', cliId: 'codex', ...initial },
    { larkAppId: otherId, larkAppSecret: 'fixture', cliId: 'codex' },
  ]));
  loadBotConfigs().forEach(registerBot);
  return { dir, path, read: () => JSON.parse(readFileSync(path, 'utf8'))[0] };
}

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

function row(id: string) {
  return { larkAppId: id, cliId: 'codex', ...getBotCardPrefs(id) };
}

async function openPage() {
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => { renderer = TestRenderer.create(React.createElement(BotDefaultsPage)); });
  await act(async () => renderer.root.findByProps({ id: 'bd-tab-cards' }).props.onClick());
  return renderer;
}

function toggle(renderer: TestRenderer.ReactTestRenderer, field: Field) {
  return renderer.root.findByProps({ 'data-action': actions[field] });
}

function checked(field: Field, value: boolean) {
  return field === 'disableStreamingCard' ? !value : value;
}

describe('Dashboard card visibility save ordering', () => {
  it.each(fields)('%s keeps its in-flight save locked across Bot navigation', async field => {
    fixture();
    const entered = barrier();
    const held = barrier();
    const done = barrier();
    const savedAgain = barrier();
    const writes: boolean[] = [];
    let reads = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/bots') { reads++; return Response.json({ bots: [row(appId), row(otherId)] }); }
      if (url === `/api/bots/${appId}/card-prefs` && init?.method === 'PUT') {
        const patch = JSON.parse(String(init.body));
        writes.push(patch[field]);
        const result = await updateBotCardPrefs(appId, patch);
        if (writes.length === 1) { entered.release(); await held.promise; }
        if (writes.length === 1) done.release();
        else savedAgain.release();
        return Response.json({ ok: true, ...(result as any).prefs });
      }
      return Response.json({}, { status: 404 });
    });
    const renderer = await openPage();
    try {
      await act(async () => {
        toggle(renderer, field).props.onChange({ currentTarget: { checked: checked(field, true) } });
        await entered.promise;
      });
      for (const id of [otherId, appId]) {
        // 机器人选择已从常驻侧栏改为标题栏可搜索下拉，经 selector 的 onChange 切换。
        await act(async () => renderer.root.findAllByType(DropdownMenu).find(node => node.props.id === 'bd-bot-selector')!.props.onChange(`lark:${id}`));
      }
      expect(toggle(renderer, field).props.disabled).toBe(true);
      expect(writes).toEqual([true]);
      await act(async () => { held.release(); await done.promise; });
      expect(toggle(renderer, field).props.disabled).toBe(false);
      expect(toggle(renderer, field).props.checked).toBe(checked(field, true));
      await act(async () => {
        toggle(renderer, field).props.onChange({ currentTarget: { checked: checked(field, false) } });
        await savedAgain.promise;
      });
      expect(writes).toEqual([true, false]);
      expect(toggle(renderer, field).props.checked).toBe(checked(field, false));
      expect(getBotCardPrefs(appId)[field]).toBe(false);
      expect(reads).toBe(1);
    } finally { held.release(); await act(async () => renderer.unmount()); }
  });

  it.each(fields)('%s reconciles a successful commit after refresh read the old configuration', async field => {
    const f = fixture();
    const entered = barrier();
    const held = barrier();
    const done = barrier();
    let reads = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/bots') { reads++; return Response.json({ bots: [row(appId)] }); }
      if (url === `/api/bots/${appId}/card-prefs` && init?.method === 'PUT') {
        entered.release(); await held.promise;
        const result = await updateBotCardPrefs(appId, JSON.parse(String(init.body)));
        done.release();
        return Response.json({ ok: true, ...(result as any).prefs });
      }
      return Response.json({}, { status: 404 });
    });
    const renderer = await openPage();
    try {
      await act(async () => {
        toggle(renderer, field).props.onChange({ currentTarget: { checked: checked(field, true) } });
        await entered.promise;
      });
      await act(async () => renderer.root.findByProps({ id: 'bd-refresh', type: 'button' }).props.onClick());
      expect(f.read()[field]).not.toBe(true);
      await act(async () => { held.release(); await done.promise; });
      expect(f.read()[field]).toBe(true);
      expect(getBotCardPrefs(appId)[field]).toBe(true);
      expect(toggle(renderer, field).props.checked).toBe(checked(field, true));
      expect(toggle(renderer, field).props.disabled).toBe(false);
      expect(reads).toBe(3);
    } finally { held.release(); await act(async () => renderer.unmount()); }
  });

  const failureCases = fields.slice(1).flatMap(field => [true, false].map(initial => ({ field, initial })));
  it.each(failureCases)('$field reads the committed value after bookkeeping fails, from initial=$initial', async ({ field, initial }) => {
    const f = fixture({ [field]: initial });
    const now = Date.now();
    const storage = new SqliteDurableCoordinationStore(join(f.dir, 'coordination.db'), { now: () => now });
    setDurableConfigCoordinator(createDurableConfigCoordinator({ store: storage, ownerId: 'visibility-save-fixture', now: () => now }));
    const write = storage.writeAuxiliaryState.bind(storage);
    vi.spyOn(storage, 'writeAuxiliaryState').mockImplementation(async request => {
      if ((request.value as any).phase === 'committed') throw new Error('fixture committed bookkeeping failure');
      return write(request);
    });
    let reads = 0;
    const done = barrier();
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/bots') { reads++; return Response.json({ bots: [row(appId)] }); }
      if (url === `/api/bots/${appId}/card-prefs` && init?.method === 'PUT') {
        try { await updateBotCardPrefs(appId, JSON.parse(String(init.body))); }
        catch (error: any) { done.release(); return Response.json({ error: error.message }, { status: 500 }); }
        throw new Error('expected the committed bookkeeping failure');
      }
      return Response.json({}, { status: 404 });
    });
    const renderer = await openPage();
    try {
      await act(async () => {
        toggle(renderer, field).props.onChange({ currentTarget: { checked: !initial } });
        await done.promise;
      });
      expect(f.read()[field] === true).toBe(!initial);
      expect(getBotCardPrefs(appId)[field]).toBe(!initial);
      expect(toggle(renderer, field).props.checked).toBe(!initial);
      expect(toggle(renderer, field).props.disabled).toBe(false);
      const session = { sessionId: 'visibility', cliSessionId: 'native-visibility-id', larkAppId: appId,
        rootMessageId: 'om_visibility', title: 'Task', cliId: 'codex', workingDir: '/private/visibility', status: 'closed' } as Session;
      const card = buildClosedSessionCard(session, 'en');
      expect(card.includes(field === 'hideClosedCardWorkingDir' ? '/private/visibility' : 'native-visibility-id')).toBe(initial);
      expect(reads).toBe(2);
    } finally {
      await act(async () => renderer.unmount());
      setDurableConfigCoordinator(undefined);
      storage.close();
    }
  });

  it.each(fields)('%s stays locked when readback is unavailable, then recovers on refresh', async field => {
    fixture();
    const done = barrier();
    let reads = 0;
    let readbackUnavailable = true;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/bots') {
        if (++reads > 1 && readbackUnavailable) return Response.json({}, { status: 503 });
        return Response.json({ bots: [row(appId)] });
      }
      if (url === `/api/bots/${appId}/card-prefs` && init?.method === 'PUT') {
        await updateBotCardPrefs(appId, JSON.parse(String(init.body)));
        done.release();
        throw new Error('fixture lost response after commit');
      }
      return Response.json({}, { status: 404 });
    });
    const renderer = await openPage();
    try {
      await act(async () => {
        toggle(renderer, field).props.onChange({ currentTarget: { checked: checked(field, true) } });
        await done.promise;
      });
      expect(getBotCardPrefs(appId)[field]).toBe(true);
      for (const visibleField of fields) expect(toggle(renderer, visibleField).props.disabled).toBe(true);
      expect(renderer.root.findByProps({ 'data-card-pref-status': '' }).props.children).toBeTruthy();
      readbackUnavailable = false;
      await act(async () => renderer.root.findByProps({ id: 'bd-refresh', type: 'button' }).props.onClick());
      expect(toggle(renderer, field).props.checked).toBe(checked(field, true));
      expect(toggle(renderer, field).props.disabled).not.toBe(true);
      expect(reads).toBe(3);
    } finally { await act(async () => renderer.unmount()); }
  });

  it.each(fields)('%s ignores a stale reconciliation read overtaken by a newer refresh', async field => {
    fixture();
    const entered = barrier();
    const held = barrier();
    let reads = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/bots') {
        const snapshot = row(appId);
        if (++reads === 2) { entered.release(); await held.promise; }
        return Response.json({ bots: [snapshot] });
      }
      if (url === `/api/bots/${appId}/card-prefs` && init?.method === 'PUT') {
        await updateBotCardPrefs(appId, JSON.parse(String(init.body)));
        return Response.json({ error: 'fixture lost response' }, { status: 503 });
      }
      return Response.json({}, { status: 404 });
    });
    const renderer = await openPage();
    try {
      await act(async () => {
        toggle(renderer, field).props.onChange({ currentTarget: { checked: checked(field, true) } });
        await entered.promise;
      });
      await updateBotCardPrefs(appId, { [field]: false });
      await act(async () => renderer.root.findByProps({ id: 'bd-refresh', type: 'button' }).props.onClick());
      await act(async () => held.release());
      expect(getBotCardPrefs(appId)[field]).toBe(false);
      expect(toggle(renderer, field).props.checked).toBe(checked(field, false));
      expect(toggle(renderer, field).props.disabled).toBe(true);
      expect(reads).toBe(4);
      await act(async () => renderer.root.findByProps({ id: 'bd-refresh', type: 'button' }).props.onClick());
      expect(toggle(renderer, field).props.disabled).toBe(false);
    } finally { held.release(); await act(async () => renderer.unmount()); }
  });

  const earlyFailures = fields.slice(1).flatMap(field => (['502', 'network'] as const).map(outcome => ({ field, outcome })));
  it.each(earlyFailures)('$field keeps an unfinished write unconfirmed after an early $outcome response', async ({ field, outcome }) => {
    const f = fixture({ [field]: true });
    const entered = barrier();
    const held = barrier();
    const response = barrier();
    const rename = fsp.rename;
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === f.path) { entered.release(); await held.promise; }
      return rename(from, to);
    });
    let saving: ReturnType<typeof updateBotCardPrefs> | undefined;
    let writes = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/bots') return Response.json({ bots: [row(appId)] });
      if (url === `/api/bots/${appId}/card-prefs` && init?.method === 'PUT') {
        writes++;
        saving = updateBotCardPrefs(appId, JSON.parse(String(init.body)));
        await entered.promise;
        response.release();
        if (outcome === 'network') throw new Error('fixture early network failure');
        return Response.json({}, { status: 502 });
      }
      return Response.json({}, { status: 404 });
    });
    const renderer = await openPage();
    try {
      await act(async () => {
        toggle(renderer, field).props.onChange({ currentTarget: { checked: false } });
        await response.promise;
      });
      expect(getBotCardPrefs(appId).cardVisibilityWritePending).toBe(true);
      expect(toggle(renderer, field).props.disabled).toBe(true);
      await act(async () => renderer.root.findByProps({ id: 'bd-refresh', type: 'button' }).props.onClick());
      expect(toggle(renderer, field).props.disabled).toBe(true);
      await act(async () => { held.release(); await saving; });
      expect(getBotCardPrefs(appId)[field]).toBe(false);
      expect(getBotCardPrefs(appId).cardVisibilityWritePending).toBe(false);
      expect(toggle(renderer, field).props.disabled).toBe(true);
      await act(async () => renderer.root.findByProps({ id: 'bd-refresh', type: 'button' }).props.onClick());
      expect(toggle(renderer, field).props.checked).toBe(false);
      expect(toggle(renderer, field).props.disabled).toBe(false);
      expect(writes).toBe(1);
    } finally {
      held.release(); await saving;
      await act(async () => renderer.unmount());
    }
  });

  it.each(fields)('%s does not leave an external pending snapshot locking the controls', async field => {
    const f = fixture();
    const entered = barrier();
    const held = barrier();
    const ownWriteDone = barrier();
    const rename = fsp.rename;
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === f.path) { entered.release(); await held.promise; }
      return rename(from, to);
    });
    const externalSave = updateBotCardPrefs(appId, { [field]: true });
    await entered.promise;
    let reads = 0;
    let writes = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/bots') { reads++; return Response.json({ bots: [row(appId)] }); }
      if (url === `/api/bots/${appId}/card-prefs` && init?.method === 'PUT') {
        writes++;
        const result = await updateBotCardPrefs(appId, JSON.parse(String(init.body)));
        ownWriteDone.release();
        return Response.json({ ok: true, ...(result as any).prefs });
      }
      return Response.json({}, { status: 404 });
    });
    const renderer = await openPage();
    try {
      expect(renderer.root.findAllByProps({ 'data-card-visibility-external-pending': true })).toHaveLength(1);
      expect(toggle(renderer, field).props.disabled).not.toBe(true);
      await act(async () => { held.release(); await externalSave; });
      expect(getBotCardPrefs(appId).cardVisibilityWritePending).toBe(false);
      expect(toggle(renderer, field).props.disabled).not.toBe(true);
      await act(async () => {
        toggle(renderer, field).props.onChange({ currentTarget: { checked: checked(field, true) } });
        await ownWriteDone.promise;
      });
      expect(toggle(renderer, field).props.checked).toBe(checked(field, true));
      expect(renderer.root.findAllByProps({ 'data-card-visibility-external-pending': true })).toHaveLength(0);
      expect(reads).toBe(1);
      expect(writes).toBe(1);
    } finally {
      held.release(); await externalSave;
      await act(async () => renderer.unmount());
    }
  });

  it.each(['before-navigation', 'after-navigation', 'during-readback'] as const)('keeps its legacy unconfirmed result across page navigation when failure arrives %s', async timing => {
    const f = fixture({ hideClosedCardWorkingDir: true });
    const entered = barrier();
    const held = barrier();
    const allowResponse = barrier();
    const response = barrier();
    const readbackEntered = barrier();
    const allowReadback = barrier();
    const rename = fsp.rename;
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === f.path) { entered.release(); await held.promise; }
      return rename(from, to);
    });
    let saving: ReturnType<typeof updateBotCardPrefs> | undefined;
    let legacy = true;
    let writes = 0;
    let reads = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/bots') {
        const bot = row(appId);
        if (legacy) delete bot.cardVisibilityWritePending;
        if (++reads === 2 && timing === 'during-readback') { readbackEntered.release(); await allowReadback.promise; }
        return Response.json({ bots: [bot] });
      }
      if (url === `/api/bots/${appId}/card-prefs` && init?.method === 'PUT') {
        writes++;
        saving = updateBotCardPrefs(appId, JSON.parse(String(init.body)));
        await entered.promise;
        await allowResponse.promise;
        response.release();
        return Response.json({}, { status: 502 });
      }
      return Response.json({}, { status: 404 });
    });
    let renderer = await openPage();
    try {
      await act(async () => {
        toggle(renderer, 'hideClosedCardWorkingDir').props.onChange({ currentTarget: { checked: false } });
        await entered.promise;
      });
      if (timing === 'before-navigation') await act(async () => { allowResponse.release(); await response.promise; });
      if (timing === 'during-readback') await act(async () => { allowResponse.release(); await readbackEntered.promise; });
      await act(async () => renderer.unmount());
      renderer = await openPage();
      if (timing === 'after-navigation') await act(async () => { allowResponse.release(); await response.promise; });
      expect(toggle(renderer, 'hideClosedCardWorkingDir').props.disabled).toBe(true);
      expect(renderer.root.findByProps({ 'data-card-pref-status': '' }).props.children).toBeTruthy();
      await act(async () => allowReadback.release());
      await act(async () => { held.release(); await saving; });
      expect(getBotCardPrefs(appId).hideClosedCardWorkingDir).toBe(false);
      expect(toggle(renderer, 'hideClosedCardWorkingDir').props.disabled).toBe(true);
      legacy = false;
      await act(async () => renderer.root.findByProps({ id: 'bd-refresh', type: 'button' }).props.onClick());
      expect(toggle(renderer, 'hideClosedCardWorkingDir').props.disabled).not.toBe(true);
      expect(toggle(renderer, 'hideClosedCardWorkingDir').props.checked).toBe(false);
      expect(writes).toBe(1);
    } finally {
      held.release(); allowResponse.release(); allowReadback.release(); await saving;
      legacy = false;
      await act(async () => renderer.root.findByProps({ id: 'bd-refresh', type: 'button' }).props.onClick());
      await act(async () => renderer.unmount());
    }
  });

  it.each(fields)('%s ignores an old page error after a newer confirmed save', async field => {
    fixture();
    const committed = barrier();
    const held = barrier();
    const savedAgain = barrier();
    let writes = 0;
    let reads = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/bots') { reads++; return Response.json({ bots: [row(appId)] }); }
      if (url === `/api/bots/${appId}/card-prefs` && init?.method === 'PUT') {
        const index = ++writes;
        const result = await updateBotCardPrefs(appId, JSON.parse(String(init.body)));
        if (index === 1) {
          committed.release(); await held.promise;
          return Response.json({ error: 'fixture late error' }, { status: 500 });
        }
        savedAgain.release();
        return Response.json({ ok: true, ...(result as any).prefs });
      }
      return Response.json({}, { status: 404 });
    });
    let renderer = await openPage();
    try {
      await act(async () => {
        toggle(renderer, field).props.onChange({ currentTarget: { checked: checked(field, true) } });
        await committed.promise;
      });
      await act(async () => renderer.unmount());
      renderer = await openPage();
      await act(async () => {
        toggle(renderer, field).props.onChange({ currentTarget: { checked: checked(field, false) } });
        await savedAgain.promise;
      });
      const savedStatus = renderer.root.findByProps({ 'data-card-pref-status': '' }).props.children;
      await act(async () => held.release());
      expect(getBotCardPrefs(appId)[field]).toBe(false);
      expect(toggle(renderer, field).props.checked).toBe(checked(field, false));
      expect(toggle(renderer, field).props.disabled).toBe(false);
      expect(renderer.root.findByProps({ 'data-card-pref-status': '' }).props.children).toBe(savedStatus);
      expect(writes).toBe(2);
      expect(reads).toBe(2);
    } finally {
      held.release();
      await act(async () => renderer.root.findByProps({ id: 'bd-refresh', type: 'button' }).props.onClick());
      await act(async () => renderer.unmount());
    }
  });

  it.each([400, 403, 409])('keeps a definitive HTTP %s rejection usable after a refresh', async httpStatus => {
    fixture();
    const entered = barrier();
    const held = barrier();
    let reads = 0;
    let writes = 0;
    const reason = `fixture_rejected_${httpStatus}`;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/bots') { reads++; return Response.json({ bots: [row(appId)] }); }
      if (url === `/api/bots/${appId}/card-prefs` && init?.method === 'PUT') {
        writes++;
        entered.release(); await held.promise;
        return Response.json({ error: reason }, { status: httpStatus });
      }
      return Response.json({}, { status: 404 });
    });
    const renderer = await openPage();
    try {
      await act(async () => {
        toggle(renderer, 'hideClosedCardWorkingDir').props.onChange({ currentTarget: { checked: true } });
        await entered.promise;
      });
      await act(async () => renderer.root.findByProps({ id: 'bd-refresh', type: 'button' }).props.onClick());
      await act(async () => held.release());
      expect(getBotCardPrefs(appId).hideClosedCardWorkingDir).toBe(false);
      expect(toggle(renderer, 'hideClosedCardWorkingDir').props.checked).toBe(false);
      expect(toggle(renderer, 'hideClosedCardWorkingDir').props.disabled).toBe(false);
      expect(renderer.root.findByProps({ 'data-card-pref-status': '' }).props.children).toContain(reason);
      expect(writes).toBe(1);
      expect(reads).toBe(2);
    } finally {
      held.release();
      await act(async () => renderer.root.findByProps({ id: 'bd-refresh', type: 'button' }).props.onClick());
      await act(async () => renderer.unmount());
    }
  });

  it('a newer verified save clears an old error arriving during its readback', async () => {
    fixture();
    const committed = barrier();
    const oldResponse = barrier();
    const readEntered = barrier();
    const allowRead = barrier();
    let writes = 0;
    let reads = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/bots') {
        const snapshot = row(appId);
        if (++reads === 3) { readEntered.release(); await allowRead.promise; }
        return Response.json({ bots: [snapshot] });
      }
      if (url === `/api/bots/${appId}/card-prefs` && init?.method === 'PUT') {
        const index = ++writes;
        await updateBotCardPrefs(appId, JSON.parse(String(init.body)));
        if (index === 1) { committed.release(); await oldResponse.promise; }
        return Response.json({ error: 'fixture lost response' }, { status: 500 });
      }
      return Response.json({}, { status: 404 });
    });
    let renderer = await openPage();
    try {
      await act(async () => {
        toggle(renderer, 'hideClosedCardWorkingDir').props.onChange({ currentTarget: { checked: true } });
        await committed.promise;
      });
      await act(async () => renderer.unmount());
      renderer = await openPage();
      await act(async () => {
        toggle(renderer, 'hideClosedCardWorkingDir').props.onChange({ currentTarget: { checked: false } });
        await readEntered.promise;
      });
      await act(async () => oldResponse.release());
      await act(async () => allowRead.release());
      expect(getBotCardPrefs(appId).hideClosedCardWorkingDir).toBe(false);
      expect(toggle(renderer, 'hideClosedCardWorkingDir').props.checked).toBe(false);
      expect(toggle(renderer, 'hideClosedCardWorkingDir').props.disabled).toBe(false);
      expect(writes).toBe(2);
      expect(reads).toBe(3);
    } finally {
      oldResponse.release(); allowRead.release();
      await act(async () => renderer.root.findByProps({ id: 'bd-refresh', type: 'button' }).props.onClick());
      await act(async () => renderer.unmount());
    }
  });
});

import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { promises as fsp, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { __testOnly_resetBotRegistry, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { getBotCardPrefs, updateBotCardPrefs } from '../src/services/card-prefs-store.js';
import { BotDefaultsCard, BotDefaultsPage } from '../src/dashboard/web/bot-defaults-page.js';
import { DropdownMenu } from '../src/dashboard/web/dashboard-components.js';
import { ReactionEmojiField } from '../src/dashboard/web/reaction-emoji-field.js';
import { store } from '../src/dashboard/web/store.js';
import { createDurableConfigCoordinator } from '../src/services/durable-config-coordinator.js';
import { setDurableConfigCoordinator } from '../src/services/durable-config-mutation.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('../src/dashboard/web/toast.js', () => ({ toast: vi.fn() }));

describe('reaction emoji configuration interleavings', () => {
  const APP = 'cli_reaction_interleaving';
  let dir: string;
  let path: string;
  let previous: string | undefined;
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  let clockMs: number;
  const reload = () => loadBotConfigs().forEach(registerBot);
  const disk = () => JSON.parse(readFileSync(path, 'utf8'))[0];
  const bot = () => ({ larkAppId: APP, cliId: 'codex', ...getBotCardPrefs(APP) });

  function delay() {
    let release!: () => void;
    const promise = new Promise<void>(resolve => { release = resolve; });
    return { promise, release };
  }

  async function mountDefaultsPage(draft?: string) {
    await act(async () => { renderer = TestRenderer.create(React.createElement(BotDefaultsPage)); });
    await act(async () => renderer!.root.findByProps({ id: 'bd-tab-cards' }).props.onClick());
    const input = (field: string) => renderer!.root.findByProps({ 'data-input': field });
    const field = (key: string) => renderer!.root.findAllByType(ReactionEmojiField).find(node => node.props.field === key)!;
    if (draft !== undefined) await act(async () => input('doneReactionEmoji').props.onChange({ currentTarget: { value: draft } }));
    return {
      input,
      save: () => renderer!.root.findByProps({ 'data-action': 'save-doneReactionEmoji' }).props.onClick(),
      refresh: () => renderer!.root.findByProps({ id: 'bd-refresh', type: 'button' }).props.onClick(),
      select: (appId: string) => renderer!.root.findAllByType(DropdownMenu).find(node => node.props.id === 'bd-bot-selector')!.props.onChange(`lark:${appId}`),
      row: () => renderer!.root.findByType(BotDefaultsCard).props.bot,
      done: () => input('doneReactionEmoji'),
      markerGroup: () => renderer!.root.findByProps({ 'data-card-off-options': true }),
      status: () => renderer!.root.findByProps({ 'data-reaction-emoji-status': '' }).children.join(''),
      saveDone: (value: string): Promise<boolean> => field('doneReactionEmoji').props.onSave(value),
      saveReceived: (value: string): Promise<boolean> => field('receivedReactionEmoji').props.onSave(value),
    };
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'reaction-interleaving-'));
    path = join(dir, 'bots.json');
    previous = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = path;
    writeFileSync(path, JSON.stringify([{ larkAppId: APP, larkAppSecret: 'fixture', cliId: 'codex', disableStreamingCard: true,
      receivedReactionEmoji: 'Get', doneReactionEmoji: 'DONE' }]));
    __testOnly_resetBotRegistry();
    reload();
    // Bun also fakes timers for toFake:['Date']; keep file-lock retry timers real.
    // The controlled clock still drives coordinator leases and the intervening operations.
    clockMs = Date.parse('2026-12-05T00:00:00Z');
    vi.spyOn(Date, 'now').mockImplementation(() => clockMs);
  });
  afterEach(async () => {
    if (renderer) await act(async () => renderer!.unmount());
    renderer = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setDurableConfigCoordinator(undefined);
    __testOnly_resetBotRegistry();
    if (previous === undefined) delete process.env.BOTS_CONFIG;
    else process.env.BOTS_CONFIG = previous;
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(['receivedReactionEmoji', 'doneReactionEmoji'] as const)('preserves an external %s update after a failed received save', async field => {
    const response = delay();
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === '/api/bots') return Response.json({ bots: [bot()] });
      if (url !== `/api/bots/${APP}/card-prefs` || init?.method !== 'PUT') return Response.json({}, { status: 404 });
      await response.promise;
      return Response.json({ error: 'fixture timeout' }, { status: 503 });
    });
    const page = await mountDefaultsPage();
    let saving!: Promise<boolean>;
    await act(async () => { saving = page.saveReceived('OK'); });
    expect(page.input('receivedReactionEmoji').props.value).toBe('OK');
    clockMs = Date.parse('2026-12-05T00:00:20Z');
    await updateBotCardPrefs(APP, { [field]: 'THANKS' });
    await act(async () => page.refresh());
    expect(page.input(field).props.value).toBe('THANKS');
    clockMs = Date.parse('2026-12-05T00:00:40Z');
    await act(async () => { response.release(); await saving; });
    expect(disk()[field]).toBe('THANKS');
    expect(getBotCardPrefs(APP)[field]).toBe('THANKS');
    expect(page.input(field).props.value).toBe('THANKS');
    if (field === 'doneReactionEmoji') expect(page.input('receivedReactionEmoji').props.value).toBe('Get');
  });

  it('keeps both old codes after pre-rename failure and recovers on retry/reload', async () => {
    const before = readFileSync(path, 'utf8');
    vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('fixture pre-rename failure'));
    await expect(updateBotCardPrefs(APP, { receivedReactionEmoji: null, doneReactionEmoji: null })).rejects.toThrow();
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(getBotCardPrefs(APP)).toMatchObject({ receivedReactionEmoji: 'Get', doneReactionEmoji: 'DONE' });
    clockMs = Date.parse('2026-12-05T00:01:00Z');
    reload();
    await updateBotCardPrefs(APP, { receivedReactionEmoji: null, doneReactionEmoji: null });
    expect(disk()).not.toHaveProperty('receivedReactionEmoji');
    expect(disk()).not.toHaveProperty('doneReactionEmoji');
  });

  it('keeps a newer server field after a failed pair reset', async () => {
    const response = delay();
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === '/api/bots') return Response.json({ bots: [bot()] });
      if (url !== `/api/bots/${APP}/card-prefs` || init?.method !== 'PUT') return Response.json({}, { status: 404 });
      await response.promise;
      return Response.json({}, { status: 503 });
    });
    const page = await mountDefaultsPage();
    await act(async () => renderer!.root.findByProps({ 'data-action': 'reset-reaction-emojis' }).props.onClick());
    clockMs = Date.parse('2026-12-05T00:00:20Z');
    await updateBotCardPrefs(APP, { doneReactionEmoji: 'THANKS' });
    await act(async () => page.refresh());
    clockMs = Date.parse('2026-12-05T00:00:40Z');
    await act(async () => response.release());
    expect(page.input('receivedReactionEmoji').props.value).toBe('Get');
    expect(page.done().props.value).toBe('THANKS');
  });

  it('serializes a second field write behind delayed atomic rename without losing either update', async () => {
    let release!: () => void;
    let entered!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const realRename = fsp.rename;
    let delayed = false;
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (!delayed && String(to) === path) { delayed = true; entered(); await blocked; }
      return realRename(from, to);
    });
    const first = updateBotCardPrefs(APP, { receivedReactionEmoji: 'OK' });
    await reached;
    clockMs = Date.parse('2026-12-05T00:00:02Z');
    const second = updateBotCardPrefs(APP, { doneReactionEmoji: 'THANKS' });
    expect(disk()).toMatchObject({ receivedReactionEmoji: 'Get', doneReactionEmoji: 'DONE' });
    release();
    expect((await Promise.all([first, second])).every(result => result.ok)).toBe(true);
    expect(disk()).toMatchObject({ receivedReactionEmoji: 'OK', doneReactionEmoji: 'THANKS' });
    expect(getBotCardPrefs(APP)).toMatchObject({ receivedReactionEmoji: 'OK', doneReactionEmoji: 'THANKS' });
  });

  it('publishes to the current registry after a reload while an atomic write is waiting', async () => {
    let release!: () => void;
    let entered!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const realRename = fsp.rename;
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === path) { entered(); await blocked; }
      return realRename(from, to);
    });
    const saving = updateBotCardPrefs(APP, { doneReactionEmoji: 'THANKS' });
    await reached;
    clockMs = Date.parse('2026-12-05T00:00:20Z');
    reload();
    expect(getBotCardPrefs(APP).doneReactionEmoji).toBe('DONE');
    release();
    expect(await saving).toMatchObject({ ok: true });
    expect(disk().doneReactionEmoji).toBe('THANKS');
    expect(getBotCardPrefs(APP).doneReactionEmoji).toBe('THANKS');
  });

  it('shows the committed value after a failed save response and a later unrelated save recovers coordination', async () => {
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => Date.now() });
    const coordinator = createDurableConfigCoordinator({ store, ownerId: 'reaction-fixture', now: () => Date.now() });
    setDurableConfigCoordinator(coordinator);
    const realWrite = store.writeAuxiliaryState.bind(store);
    let failOnce = true;
    vi.spyOn(store, 'writeAuxiliaryState').mockImplementation(async request => {
      if (failOnce && (request.value as any).phase === 'committed') {
        failOnce = false;
        throw new Error('fixture post-write CAS failure');
      }
      return realWrite(request);
    });
    try {
      const requests: string[] = [];
      let writeError: unknown;
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit): Promise<Response> => {
        const method = init?.method ?? 'GET';
        if (url === `/api/bots/${APP}/card-prefs` && method === 'PUT') {
          requests.push('PUT');
          try {
            return Response.json(await updateBotCardPrefs(APP, JSON.parse(String(init?.body))));
          } catch (error) {
            writeError = error;
            return Response.json({ error: String(error) }, { status: 500 });
          }
        }
        if (url === '/api/bots' && method === 'GET') {
          if (init?.cache === 'no-store') requests.push('readback');
          else requests.push('roster');
          return Response.json({ bots: [bot()] });
        }
        return Response.json({}, { status: 404 });
      });
      const profile = await mountDefaultsPage();
      expect(profile.done().props.value).toBe('DONE');
      await act(async () => {
        expect(await profile.saveDone('THANKS')).toBe(true);
      });
      expect(writeError).toEqual(new Error('fixture post-write CAS failure'));
      expect(requests).toEqual(['roster', 'PUT', 'readback']);
      expect(profile.done().props.value).toBe('THANKS');
      expect(profile.row().doneReactionEmoji).toBe('THANKS');
      expect(profile.status()).toMatch(/^✓/);
      expect(disk().doneReactionEmoji).toBe('THANKS');
      expect(getBotCardPrefs(APP).doneReactionEmoji).toBe('THANKS');
      clockMs = Date.parse('2026-12-05T00:01:00Z');
      const retry = await updateBotCardPrefs(APP, { silentTurnReactions: true });
      expect(retry).toMatchObject({ ok: true, prefs: { doneReactionEmoji: 'THANKS' } });
      expect(getBotCardPrefs(APP).doneReactionEmoji).toBe('THANKS');
      expect((await coordinator.inspect({ scope: 'bots', path })).status).toBe('in_sync');
      reload();
      expect(getBotCardPrefs(APP).doneReactionEmoji).toBe('THANKS');
    } finally { await store.close(); }
  });

  it.each(['OK', 'DONE'])('ignores a delayed readback after a newer snapshot shows %s', async newer => {
    let releaseReadback!: () => void;
    let readbackStarted!: () => void;
    const started = new Promise<void>(resolve => { readbackStarted = resolve; });
    const release = new Promise<void>(resolve => { releaseReadback = resolve; });
    let readbacks = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === `/api/bots/${APP}/card-prefs` && init?.method === 'PUT') {
        await updateBotCardPrefs(APP, JSON.parse(String(init.body)));
        return Response.json({ error: 'fixture interrupted save response' }, { status: 502 });
      }
      if (url === '/api/bots') {
        const older = bot();
        if (init?.cache === 'no-store' && ++readbacks === 1) {
          readbackStarted();
          await release;
        }
        return Response.json({ bots: [older] });
      }
      return Response.json({}, { status: 404 });
    });
    const profile = await mountDefaultsPage();
    let saving!: Promise<boolean>;
    await act(async () => {
      saving = profile.saveDone('THANKS');
      await started;
    });
    expect(getBotCardPrefs(APP).doneReactionEmoji).toBe('THANKS');
    await updateBotCardPrefs(APP, { doneReactionEmoji: newer });
    await act(async () => profile.refresh());
    await act(async () => {
      releaseReadback();
      expect(await saving).toBe(false);
    });
    expect(profile.row().doneReactionEmoji).toBe(newer);
    expect(profile.done().props.value).toBe(newer);
    expect(profile.status()).toMatch(/^✗/);
    expect(disk().doneReactionEmoji).toBe(newer);
    expect(readbacks).toBe(2);
  });

  it.each([
    { doneReactionEmoji: 'OK', disableStreamingCard: false },
    { doneReactionEmoji: 'DONE', disableStreamingCard: true },
  ])('ignores a late success after refreshing to %o', async newer => {
    let releaseSave!: () => void;
    let capturedSave!: () => void;
    const captured = new Promise<void>(resolve => { capturedSave = resolve; });
    const release = new Promise<void>(resolve => { releaseSave = resolve; });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === '/api/bots') return Response.json({ bots: [bot()] });
      if (url !== `/api/bots/${APP}/card-prefs` || init?.method !== 'PUT') return Response.json({}, { status: 404 });
      const result = await updateBotCardPrefs(APP, JSON.parse(String(init.body)));
      if (!result.ok) throw new Error(result.reason);
      capturedSave();
      await release;
      return Response.json({ ok: true, ...result.prefs });
    });

    const profile = await mountDefaultsPage();
    let saving!: Promise<boolean>;
    await act(async () => {
      saving = profile.saveDone('THANKS');
      await captured;
    });
    expect(profile.done().props.value).toBe('THANKS');
    await updateBotCardPrefs(APP, newer);
    await act(async () => profile.refresh());
    await act(async () => { releaseSave(); await saving; });

    expect(profile.row()).toMatchObject(newer);
    expect(profile.done().props.value).toBe(newer.doneReactionEmoji);
    expect(profile.markerGroup().props.hidden).toBe(!newer.disableStreamingCard);
    expect(getBotCardPrefs(APP)).toMatchObject(newer);
  });

  it('applies only the submitted emoji from a successful card-prefs response', async () => {
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === '/api/bots') return Response.json({ bots: [bot()] });
      if (url !== `/api/bots/${APP}/card-prefs` || init?.method !== 'PUT') return Response.json({}, { status: 404 });
      const result = await updateBotCardPrefs(APP, JSON.parse(String(init.body)));
      if (!result.ok) throw new Error(result.reason);
      return Response.json({ ok: true, ...result.prefs });
    });
    const profile = await mountDefaultsPage();
    await updateBotCardPrefs(APP, { receivedReactionEmoji: 'OK', silentTurnReactions: true });

    await act(async () => { expect(await profile.saveDone('THANKS')).toBe(true); });
    expect(profile.row()).toMatchObject({ receivedReactionEmoji: 'Get', doneReactionEmoji: 'THANKS', silentTurnReactions: false });
    expect(profile.done().props.value).toBe('THANKS');
    expect(getBotCardPrefs(APP)).toMatchObject({ receivedReactionEmoji: 'OK', doneReactionEmoji: 'THANKS', silentTurnReactions: true });
    await act(async () => profile.refresh());
    expect(profile.row()).toMatchObject({ receivedReactionEmoji: 'OK', doneReactionEmoji: 'THANKS', silentTurnReactions: true });
  });

  it.each(['manual', 'automatic'])('keeps other bots and card preferences usable during a pending save and %s refresh', async trigger => {
    const allowWrite = delay();
    const writeCommitted = delay();
    const otherApp = 'cli_reaction_other';
    let otherEmoji = 'OK';
    const reads: Array<string | null> = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === '/api/bots') {
        const row = bot();
        reads.push(row.doneReactionEmoji);
        return Response.json({ bots: [row, { ...row, larkAppId: otherApp, doneReactionEmoji: otherEmoji }] });
      }
      if (url === `/api/bots/${otherApp}/card-prefs` && init?.method === 'PUT') {
        otherEmoji = JSON.parse(String(init.body)).doneReactionEmoji;
        return Response.json({ ok: true, doneReactionEmoji: otherEmoji });
      }
      if (url !== `/api/bots/${APP}/card-prefs` || init?.method !== 'PUT') return Response.json({}, { status: 404 });
      await allowWrite.promise;
      const result = await updateBotCardPrefs(APP, JSON.parse(String(init.body)));
      if (!result.ok) throw new Error(result.reason);
      writeCommitted.release();
      return Response.json({ ok: true, ...result.prefs });
    });

    const page = await mountDefaultsPage('THANKS');
    await act(async () => page.save());
    await act(async () => {
      if (trigger === 'manual') page.refresh();
      else store.applySse('bots.changed', { digest: 'reaction-fixture' });
    });
    expect(reads).toEqual(['DONE', 'DONE']);
    expect(page.done().props.disabled).toBe(true);
    expect(renderer!.root.findByProps({ 'data-action': 'toggle-disable-streaming' }).props.disabled).toBe(false);
    await act(async () => page.select(otherApp));
    expect(page.row().larkAppId).toBe(otherApp);
    expect(page.done().props.value).toBe('OK');
    expect(page.done().props.disabled).toBe(false);
    await act(async () => { expect(await page.saveDone('HEART')).toBe(true); });
    expect(page.done().props.value).toBe('HEART');
    expect(getBotCardPrefs(APP).doneReactionEmoji).toBe('DONE');
    await act(async () => { allowWrite.release(); await writeCommitted.promise; });
    expect(reads).toEqual(['DONE', 'DONE', 'THANKS']);
    expect(page.done().props.value).toBe('HEART');
    await act(async () => page.select(APP));
    expect(page.input('doneReactionEmoji').props.value).toBe('THANKS');
    expect(page.done().props.disabled).toBe(false);
  });

  it.each([
    ['save first', false],
    ['refresh first', false],
    ['a second writer supersedes the save', true],
  ] as const)('reconciles an already dispatched roster read with a later save, %s', async (order, externalWrite) => {
    const allowWrite = delay();
    const writeCommitted = delay();
    const allowPutResponse = delay();
    const allowRosterResponse = delay();
    const reads: Array<string | null> = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === '/api/bots') {
        const row = bot();
        reads.push(row.doneReactionEmoji);
        if (reads.length === 2) await allowRosterResponse.promise;
        return Response.json({ bots: [row] });
      }
      if (url !== `/api/bots/${APP}/card-prefs` || init?.method !== 'PUT') return Response.json({}, { status: 404 });
      await allowWrite.promise;
      const result = await updateBotCardPrefs(APP, JSON.parse(String(init.body)));
      if (!result.ok) throw new Error(result.reason);
      writeCommitted.release();
      await allowPutResponse.promise;
      return Response.json({ ok: true, ...result.prefs });
    });

    const page = await mountDefaultsPage('THANKS');
    // Both handlers run before React commits the loading screen that unmounts
    // the card, as when a roster event arrives just before a click is handled.
    await act(async () => { page.refresh(); page.save(); });
    expect(reads).toEqual(['DONE', 'DONE']);
    if (order === 'refresh first') {
      await act(async () => allowRosterResponse.release());
      expect(reads).toEqual(['DONE', 'DONE']);
    }
    await act(async () => { allowWrite.release(); await writeCommitted.promise; });
    if (externalWrite) {
      await updateBotCardPrefs(APP, { receivedReactionEmoji: 'HEART', doneReactionEmoji: 'OK', silentTurnReactions: true });
    }
    await act(async () => allowPutResponse.release());
    if (order !== 'refresh first') await act(async () => allowRosterResponse.release());

    const expected = externalWrite ? 'OK' : 'THANKS';
    expect(reads).toEqual(['DONE', 'DONE', expected]);
    expect(page.input('doneReactionEmoji').props.value).toBe(expected);
    expect(page.input('receivedReactionEmoji').props.value).toBe(externalWrite ? 'HEART' : 'Get');
    expect(renderer!.root.findByType(BotDefaultsCard).props.bot.silentTurnReactions).toBe(false);
    expect(getBotCardPrefs(APP).doneReactionEmoji).toBe(expected);
  });

  it.each([
    { returnBeforeResponse: true, failedResponse: false },
    { returnBeforeResponse: false, failedResponse: false },
    { returnBeforeResponse: false, failedResponse: true },
  ])('keeps the save owned by its bot across a switch (%o)', async ({ returnBeforeResponse, failedResponse }) => {
    const otherApp = 'cli_reaction_other';
    const committed = delay();
    const allowPutResponse = delay();
    const reads: string[] = [];
    let writes = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === '/api/bots') {
        reads.push(init?.cache === 'no-store' ? 'readback' : 'roster');
        return Response.json({ bots: [bot(), { ...bot(), larkAppId: otherApp, doneReactionEmoji: 'OK' }] });
      }
      if (url !== `/api/bots/${APP}/card-prefs` || init?.method !== 'PUT') return Response.json({}, { status: 404 });
      writes++;
      const result = await updateBotCardPrefs(APP, JSON.parse(String(init.body)));
      if (!result.ok) throw new Error(result.reason);
      committed.release();
      await allowPutResponse.promise;
      if (failedResponse) return Response.json({ error: 'fixture interrupted save response' }, { status: 502 });
      return Response.json({ ok: true, ...result.prefs });
    });

    const page = await mountDefaultsPage('THANKS');
    await act(async () => { page.save(); await committed.promise; });
    await act(async () => page.select(otherApp));
    expect(page.done().props.value).toBe('OK');
    expect(page.done().props.disabled).toBe(false);
    if (returnBeforeResponse) {
      await act(async () => page.select(APP));
      expect(page.done().props.disabled).toBe(true);
      await act(async () => { expect(await page.saveDone('HEART')).toBe(false); });
    }
    await act(async () => allowPutResponse.release());
    if (!returnBeforeResponse) {
      expect(page.done().props.value).toBe('OK');
      await act(async () => page.select(APP));
    }

    expect(writes).toBe(1);
    expect(reads).toEqual(failedResponse ? ['roster', 'readback'] : ['roster']);
    expect(page.done().props.value).toBe('THANKS');
    expect(page.done().props.disabled).toBe(false);
    expect(page.status()).toMatch(/^✓/);
    expect(getBotCardPrefs(APP).doneReactionEmoji).toBe('THANKS');
  });
});

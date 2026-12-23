import { promises as fsp, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, getBot, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { getBotCardPrefs, updateBotCardPrefs } from '../src/services/card-prefs-store.js';
import { botDefaultsPayload, sparseOverridesFromRawBotConfig } from '../src/dashboard/bot-payload.js';
import { setLarkAppId, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';

describe('Dashboard reaction emoji persistence', () => {
  const APP = 'cli_reaction_settings';
  let dir: string;
  let path: string;
  let previousConfig: string | undefined;
  let handle: IpcServerHandle | undefined;
  const read = () => JSON.parse(readFileSync(path, 'utf8'));
  const reload = () => loadBotConfigs().forEach(registerBot);
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'reaction-settings-'));
    path = join(dir, 'bots.json');
    previousConfig = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = path;
    writeFileSync(path, JSON.stringify([
      { larkAppId: APP, larkAppSecret: 'fixture', cliId: 'codex', disableStreamingCard: true },
      { larkAppId: 'cli_reaction_other', larkAppSecret: 'fixture', cliId: 'claude-code', doneReactionEmoji: 'OK' },
    ]));
    __testOnly_resetBotRegistry();
    reload();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await handle?.close();
    handle = undefined;
    setLarkAppId('');
    __testOnly_resetBotRegistry();
    if (previousConfig === undefined) delete process.env.BOTS_CONFIG;
    else process.env.BOTS_CONFIG = previousConfig;
    rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips both codes through live config, reload and offline payload, and restores defaults atomically', async () => {
    expect(getBotCardPrefs(APP)).toMatchObject({ receivedReactionEmoji: null, doneReactionEmoji: null });
    expect(await updateBotCardPrefs(APP, { receivedReactionEmoji: ' Get ', doneReactionEmoji: 'THUMBSUP' }))
      .toMatchObject({ ok: true, prefs: { receivedReactionEmoji: 'Get', doneReactionEmoji: 'THUMBSUP' } });
    expect(getBot(APP).config).toMatchObject({ receivedReactionEmoji: 'Get', doneReactionEmoji: 'THUMBSUP' });
    reload();
    expect(botDefaultsPayload({ larkAppId: APP }, getBotCardPrefs(APP)))
      .toMatchObject({ receivedReactionEmoji: 'Get', doneReactionEmoji: 'THUMBSUP' });
    expect(botDefaultsPayload({ larkAppId: APP }, sparseOverridesFromRawBotConfig(read()[0])))
      .toMatchObject({ receivedReactionEmoji: 'Get', doneReactionEmoji: 'THUMBSUP' });
    await updateBotCardPrefs(APP, { receivedReactionEmoji: null, doneReactionEmoji: null });
    expect(read()[0]).not.toHaveProperty('receivedReactionEmoji');
    expect(read()[0]).not.toHaveProperty('doneReactionEmoji');
    expect(getBot(APP).config.receivedReactionEmoji).toBeUndefined();
    expect(getBot(APP).config.doneReactionEmoji).toBeUndefined();
    reload();
    expect(getBotCardPrefs(APP)).toMatchObject({ receivedReactionEmoji: null, doneReactionEmoji: null });
    expect(getBotCardPrefs('cli_reaction_other').doneReactionEmoji).toBe('OK');
  });

  it('retains unknown and legacy codes when saving another setting and permits the same marker in both phases', async () => {
    const bots = read();
    bots[0].receivedReactionEmoji = 'Legacy.Code';
    bots[0].doneReactionEmoji = 'FutureReaction';
    writeFileSync(path, JSON.stringify(bots));
    reload();
    expect(await updateBotCardPrefs(APP, { silentTurnReactions: true }))
      .toMatchObject({ ok: true, prefs: { receivedReactionEmoji: 'Legacy.Code', doneReactionEmoji: 'FutureReaction' } });
    expect(read()[0]).toMatchObject({ receivedReactionEmoji: 'Legacy.Code', doneReactionEmoji: 'FutureReaction' });
    await updateBotCardPrefs(APP, { receivedReactionEmoji: 'FutureReaction', doneReactionEmoji: 'FutureReaction' });
    await updateBotCardPrefs(APP, { silentTurnReactions: false, disableStreamingCard: false });
    expect(getBotCardPrefs(APP)).toMatchObject({ receivedReactionEmoji: 'FutureReaction', doneReactionEmoji: 'FutureReaction' });
  });

  it('rejects an invalid pair without committing its valid half or changing memory', async () => {
    const before = readFileSync(path, 'utf8');
    expect(await updateBotCardPrefs(APP, { receivedReactionEmoji: 'Get', doneReactionEmoji: '👍' }))
      .toEqual({ ok: false, reason: 'invalid_doneReactionEmoji' });
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(getBotCardPrefs(APP)).toMatchObject({ receivedReactionEmoji: null, doneReactionEmoji: null });
  });

  it('keeps the old pair after a failed atomic rename and allows a subsequent retry', async () => {
    await updateBotCardPrefs(APP, { receivedReactionEmoji: 'Get', doneReactionEmoji: 'OK' });
    const before = readFileSync(path, 'utf8');
    const failRename = vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('fixture rename failed'));
    await expect(updateBotCardPrefs(APP, { receivedReactionEmoji: null, doneReactionEmoji: null })).rejects.toThrow('fixture rename failed');
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(getBotCardPrefs(APP)).toMatchObject({ receivedReactionEmoji: 'Get', doneReactionEmoji: 'OK' });
    failRename.mockRestore();
    reload();
    await updateBotCardPrefs(APP, { receivedReactionEmoji: null, doneReactionEmoji: null });
    expect(getBotCardPrefs(APP)).toMatchObject({ receivedReactionEmoji: null, doneReactionEmoji: null });
  });

  it('publishes the committed emoji before a post-rename retention release failure', async () => {
    const managedRoot = join(dir, 'managed');
    const workingDir = join(managedRoot, 'a'.repeat(40));
    mkdirSync(workingDir, { recursive: true });
    const bots = read();
    bots[0].defaultWorkingDir = workingDir;
    writeFileSync(path, JSON.stringify(bots));
    const statePath = join(dir, 'retention.json');
    writeFileSync(join(dir, '.managed-directories.json'), JSON.stringify({
      schemaVersion: 1,
      statePath,
      roots: [{ path: managedRoot, hashLength: 40 }],
    }), { mode: 0o600 });
    reload();
    setLarkAppId(APP);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

    const stateBackup = join(dir, 'retention-backup.json');
    const realRename = fsp.rename;
    let renamed = false;
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(to) !== path) return realRename(from, to);
      const reservation = JSON.parse(readFileSync(statePath, 'utf8'));
      expect(Object.keys(reservation.pending)).toHaveLength(1);
      renameSync(statePath, stateBackup);
      mkdirSync(statePath);
      await realRename(from, to);
      renamed = true;
    });

    await expect(updateBotCardPrefs(APP, { doneReactionEmoji: 'THANKS' }))
      .rejects.toThrow('invalid_retention_state');
    expect(renamed).toBe(true);
    expect(read()[0].doneReactionEmoji).toBe('THANKS');
    // No registry reload: both the direct store and the live IPC projection must
    // observe the generation that rename already committed.
    expect(getBotCardPrefs(APP).doneReactionEmoji).toBe('THANKS');
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/bot-default-oncall`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ doneReactionEmoji: 'THANKS' });
  });

  it('preserves both fields when independent writers update them concurrently', async () => {
    const results = await Promise.all([
      updateBotCardPrefs(APP, { receivedReactionEmoji: 'Get' }),
      updateBotCardPrefs(APP, { doneReactionEmoji: 'THUMBSUP' }),
    ]);
    expect(results.every(result => result.ok)).toBe(true);
    expect(read()[0]).toMatchObject({ receivedReactionEmoji: 'Get', doneReactionEmoji: 'THUMBSUP' });
    expect(getBotCardPrefs(APP)).toMatchObject({ receivedReactionEmoji: 'Get', doneReactionEmoji: 'THUMBSUP' });
  });

  it('validates the HTTP payload, returns saved choices and leaves omitted fields alone', async () => {
    setLarkAppId(APP);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const put = (body: unknown) => fetch(`http://127.0.0.1:${handle!.port}/api/bot-card-prefs`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    for (const invalid of ['', ' ', '👍', 'Get Done', 'Get\nDone', 'a'.repeat(129), false, 123, [], {}]) {
      const before = readFileSync(path, 'utf8');
      const res = await put({ receivedReactionEmoji: 'Get', doneReactionEmoji: invalid });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false, error: 'invalid_doneReactionEmoji' });
      expect(readFileSync(path, 'utf8')).toBe(before);
    }
    let res = await put({ receivedReactionEmoji: ' Get ', doneReactionEmoji: 'VendorEmoji_42' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, receivedReactionEmoji: 'Get', doneReactionEmoji: 'VendorEmoji_42' });
    res = await put({ silentTurnReactions: true });
    expect(await res.json()).toMatchObject({ receivedReactionEmoji: 'Get', doneReactionEmoji: 'VendorEmoji_42' });
    res = await put({ receivedReactionEmoji: null, doneReactionEmoji: null });
    expect(await res.json()).toMatchObject({ receivedReactionEmoji: null, doneReactionEmoji: null });
    reload();
    expect(read()[0]).not.toHaveProperty('receivedReactionEmoji');
    expect(read()[0]).not.toHaveProperty('doneReactionEmoji');
  });
});

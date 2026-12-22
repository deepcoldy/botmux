/**
 * Unit tests for the per-bot session-backend override store: set / clear
 * round-trips through bots.json + the in-memory registry (no daemon restart),
 * plus the editable-backend validation used by the dashboard IPC route.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as registry from '../src/bot-registry.js';
import * as store from '../src/services/backend-type-store.js';

describe('backend-type store', () => {
  let dir: string;
  let configPath: string;

  beforeEach(() => {
    registry.__testOnly_resetBotRegistry();
    dir = mkdtempSync(join(tmpdir(), 'botmux-backendtype-'));
    configPath = join(dir, 'bots.json');
    vi.stubEnv('BOTS_CONFIG', configPath);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(dir, 'global-config.json'));
  });

  afterEach(() => {
    registry.__testOnly_resetBotRegistry();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function writeConfig(entry: Record<string, unknown> = {}) {
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'app_default', larkAppSecret: 'secret', cliId: 'claude-code', allowedUsers: ['ou_owner'], ...entry,
    }], null, 2), 'utf-8');
  }
  function readConfig(): any { return JSON.parse(readFileSync(configPath, 'utf-8'))[0]; }
  function loaded(entry: Record<string, unknown> = {}) {
    registry.__testOnly_resetBotRegistry();
    writeConfig(entry);
    registry.loadBotConfigs().forEach((c: any) => registry.registerBot(c));
  }

  it('isEditableBackendType accepts every editable backend and rejects junk', () => {
    for (const v of ['tmux', 'herdr', 'zellij', 'zmx', 'hc']) expect(store.isEditableBackendType(v)).toBe(true);
    for (const v of ['auto', '', 'foo', 'HC', null, 3, undefined]) expect(store.isEditableBackendType(v)).toBe(false);
    expect(store.EDITABLE_BACKEND_TYPES).toContain('herdr');
    expect(store.EDITABLE_BACKEND_TYPES).toContain('zmx');
    expect(store.EDITABLE_BACKEND_TYPES).toContain('hc');
  });

  it('sets and persists an hc override for one bot', async () => {
    loaded();
    const r = await store.updateBotBackendType('app_default', 'hc');
    expect(r).toMatchObject({ ok: true, backendType: 'hc' });
    expect(readConfig().backendType).toBe('hc');
    expect(registry.getBot('app_default').config.backendType).toBe('hc');
  });

  it('clears the in-memory pty migration marker after an explicit backend edit', async () => {
    // P2: a bot loaded from a legacy `pty` row carries backendTypeMigratedFrom;
    // an explicit set must drop that origin immediately (no restart), otherwise
    // the next session is still redirected by the stale marker.
    loaded({ backendType: 'pty' });
    const bot = registry.getBot('app_default').config as any;
    expect(bot.backendType).toBe('hc');
    expect(bot.backendTypeMigratedFrom).toBe('pty');
    const r = await store.updateBotBackendType('app_default', 'hc');
    expect(r.ok).toBe(true);
    expect((registry.getBot('app_default').config as any).backendTypeMigratedFrom).toBeUndefined();
    // Clearing the override likewise removes the bot's own migration origin.
    const r2 = await store.updateBotBackendType('app_default', null);
    expect(r2.ok).toBe(true);
    expect((registry.getBot('app_default').config as any).backendTypeMigratedFrom).toBeUndefined();
  });

  it('sets a per-bot backend override, round-tripping to disk and registry', async () => {
    loaded();
    const r = await store.updateBotBackendType('app_default', 'herdr');
    expect(r).toMatchObject({ ok: true, backendType: 'herdr' });
    expect(readConfig().backendType).toBe('herdr');
    expect(registry.getBot('app_default').config.backendType).toBe('herdr');
    expect(store.getBotBackendType('app_default')).toBe('herdr');
  });

  it('clears the override (null) — removes the key so the daemon default applies', async () => {
    loaded({ backendType: 'herdr' });
    const r = await store.updateBotBackendType('app_default', null);
    expect(r).toMatchObject({ ok: true, backendType: null });
    expect('backendType' in readConfig()).toBe(false);
    expect(registry.getBot('app_default').config.backendType).toBeUndefined();
  });

  it('rejects an unregistered bot without touching disk', async () => {
    loaded();
    const r = await store.updateBotBackendType('app_missing', 'tmux');
    expect(r).toMatchObject({ ok: false, reason: 'bot_not_registered' });
    expect('backendType' in readConfig()).toBe(false);
  });

  it('uses global ACP when validating a zmx transition, while allowing a Bot unset override', async () => {
    writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify({
      sessionEnv: { set: { DOUBAO_BOTMUX_TRANSPORT: 'acp' } },
    }));
    loaded({ cliId: 'doubao', promptInjection: 'none' });
    expect(await store.updateBotBackendType('app_default', 'zmx'))
      .toEqual({ ok: false, reason: 'zero_prompt_zmx_unsupported' });
    expect(readConfig().backendType).toBeUndefined();
    expect(registry.getBot('app_default').config.backendType).toBeUndefined();

    loaded({ cliId: 'doubao', promptInjection: 'none', envUnset: ['DOUBAO_BOTMUX_TRANSPORT'] });
    expect(await store.updateBotBackendType('app_default', 'zmx')).toMatchObject({ ok: true, backendType: 'zmx' });
    expect(readConfig().backendType).toBe('zmx');
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseGroupContextSlashCommand,
  runGroupContextSlashCommand,
} from '../src/core/group-context-command.js';
import { getGroupContextSettings, groupContextReadPolicy, groupContextSharingStatus, setGroupContextSettings } from '../src/services/group-context-settings-store.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(overrides: Record<string, unknown> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'botmux-group-context-command-'));
  roots.push(dataDir);
  const getChatMode = vi.fn<() => Promise<'group' | 'topic' | 'p2p' | 'unknown'>>(async () => 'group');
  return {
    dataDir,
    getChatMode,
    input: {
      content: '/context-sharing status',
      larkAppId: 'cli_owner_bot',
      chatId: 'oc_team_a',
      senderId: 'ou_owner',
      senderIsBot: false,
      resolvedAllowedUsers: ['ou_owner'],
      ...overrides,
    },
  };
}

describe('/context-sharing command', () => {
  it('rejects a delayed grant if strict took effect during chat lookup', async () => {
    const state = fixture({ content: '/context-sharing on' });
    const lookup = Promise.withResolvers<'group'>();
    const pending = runGroupContextSlashCommand(state.input, { ...state, getChatMode: () => lookup.promise });
    await runGroupContextSlashCommand({ ...state.input, content: '/context-sharing strict' }, state);
    lookup.resolve('group');
    expect(await pending).toEqual({ kind: 'error', error: 'settings_changed' });
    expect(groupContextReadPolicy(state.input.larkAppId, state.input.chatId, state.dataDir)).toBe('strict');
  });

  it('rechecks status access after chat lookup', async () => {
    const state = fixture();
    const result = await runGroupContextSlashCommand(state.input, { ...state, currentAllowedUsers: () => [] });
    expect(result).toEqual({ kind: 'error', error: 'not_admin' });
  });

  it('rechecks the live administrator list before enabling sharing', async () => {
    const state = fixture({ content: '/context-sharing on' });
    let allowed = state.input.resolvedAllowedUsers;
    const result = await runGroupContextSlashCommand(state.input, {
      dataDir: state.dataDir,
      getChatMode: async () => { allowed = []; return 'group'; },
      currentAllowedUsers: () => allowed,
    });
    expect(result).toEqual({ kind: 'error', error: 'not_admin' });
    expect(groupContextReadPolicy(state.input.larkAppId, state.input.chatId, state.dataDir)).toBe('normal');
  });

  it('accepts the group actions and rejects extra arguments', () => {
    expect(parseGroupContextSlashCommand('/context-sharing on')).toEqual({ ok: true, action: 'on' });
    expect(parseGroupContextSlashCommand('/context-sharing OFF')).toEqual({ ok: true, action: 'off' });
    expect(parseGroupContextSlashCommand('/context-sharing status')).toEqual({ ok: true, action: 'status' });
    expect(parseGroupContextSlashCommand('/context-sharing')).toEqual({ ok: false, error: 'usage' });
    expect(parseGroupContextSlashCommand('/context-sharing enable')).toEqual({ ok: false, error: 'usage' });
    expect(parseGroupContextSlashCommand('/context-sharing on now')).toEqual({
      ok: false,
      error: 'unexpected_arguments',
      detail: 'now',
    });
  });

  it('persists on/off and reports status without an active worker', async () => {
    const f = fixture();

    expect(await runGroupContextSlashCommand(
      { ...f.input, content: '/context-sharing status' },
      { dataDir: f.dataDir, getChatMode: f.getChatMode },
    )).toMatchObject({
      kind: 'status',
      settings: { enabled: false },
    });

    expect(await runGroupContextSlashCommand(
      { ...f.input, content: '/context-sharing on' },
      { dataDir: f.dataDir, getChatMode: f.getChatMode },
    )).toMatchObject({
      kind: 'updated', enabled: true, changed: true,
    });
    expect(getGroupContextSettings('cli_owner_bot', 'oc_team_a', f.dataDir).enabled).toBe(true);

    expect(await runGroupContextSlashCommand(
      { ...f.input, content: '/context-sharing off' },
      { dataDir: f.dataDir, getChatMode: f.getChatMode },
    )).toMatchObject({ kind: 'updated', enabled: false, changed: true });
    expect(getGroupContextSettings('cli_owner_bot', 'oc_team_a', f.dataDir).enabled).toBe(false);
    // off 仍是合法的一等状态（存储/IPC 结构不变），只是卡片渲染层将其隐藏。
    expect(groupContextSharingStatus('cli_owner_bot', 'oc_team_a', f.dataDir)).toBe('off');
  });

  it('only changes the bot that received the command, in that group', async () => {
    const f = fixture();
    await runGroupContextSlashCommand(
      { ...f.input, content: '/context-sharing on' },
      { dataDir: f.dataDir, getChatMode: f.getChatMode },
    );

    expect(getGroupContextSettings('cli_owner_bot', 'oc_team_a', f.dataDir).enabled).toBe(true);
    expect(getGroupContextSettings('cli_peer_bot', 'oc_team_a', f.dataDir).enabled).toBe(false);
    expect(getGroupContextSettings('cli_owner_bot', 'oc_team_b', f.dataDir).enabled).toBe(false);
  });

  it('uses a strict resolvedAllowedUsers gate and never lets a bot mutate settings', async () => {
    for (const [overrides, expectedError] of [
      [{ resolvedAllowedUsers: [] }, 'no_owner'],
      [{ senderId: 'ou_talk_grant' }, 'not_admin'],
      [{ senderId: 'ou_owner', senderIsBot: true }, 'not_admin'],
    ]) {
      const f = fixture(overrides as Record<string, unknown>);
      const result = await runGroupContextSlashCommand(
        { ...f.input, content: '/context-sharing on' },
        { dataDir: f.dataDir, getChatMode: f.getChatMode },
      );
      expect(result).toMatchObject({
        kind: 'error',
        error: expectedError,
      });
      expect(getGroupContextSettings('cli_owner_bot', 'oc_team_a', f.dataDir).enabled).toBe(false);
    }
  });

  it('rejects DMs, virtual chat IDs, and an unverifiable chat without writing settings', async () => {
    const virtual = fixture({ chatId: 'api:virtual-session' });
    expect(await runGroupContextSlashCommand(
      { ...virtual.input, content: '/context-sharing on' },
      { dataDir: virtual.dataDir, getChatMode: virtual.getChatMode },
    )).toEqual({ kind: 'error', error: 'invalid_chat' });
    expect(virtual.getChatMode).not.toHaveBeenCalled();

    for (const mode of ['p2p', 'unknown'] as const) {
      const f = fixture();
      f.getChatMode.mockResolvedValue(mode);
      const result = await runGroupContextSlashCommand(
        { ...f.input, content: '/context-sharing on' },
        { dataDir: f.dataDir, getChatMode: f.getChatMode },
      );
      expect(result).toEqual({
        kind: 'error',
        error: mode === 'unknown' ? 'chat_lookup_failed' : 'group_required',
      });
      expect(getGroupContextSettings('cli_owner_bot', 'oc_team_a', f.dataDir).enabled).toBe(false);
    }
  });

  it('allows both regular and topic group chats', async () => {
    const f = fixture();
    f.getChatMode.mockResolvedValue('topic');
    expect(await runGroupContextSlashCommand(
      { ...f.input, content: '/context-sharing on' },
      { dataDir: f.dataDir, getChatMode: f.getChatMode },
    )).toMatchObject({ kind: 'updated', enabled: true });
  });

  it('uses on-demand for new and already enabled history groups without another opt-in', async () => {
    const fresh = fixture();
    await runGroupContextSlashCommand(
      { ...fresh.input, content: '/context-sharing on' },
      { dataDir: fresh.dataDir, getChatMode: fresh.getChatMode },
    );
    expect(getGroupContextSettings('cli_owner_bot', 'oc_team_a', fresh.dataDir)).toMatchObject({ enabled: true, mode: 'progress' });
    expect(groupContextReadPolicy('cli_owner_bot', 'oc_team_a', fresh.dataDir)).toBe('on-demand');

    // Simulate a released-version record: enabled, no mode field.
    const legacy = fixture({ chatId: 'oc_legacy' });
    writeFileSync(join(legacy.dataDir, 'group-context-settings.json'), JSON.stringify({
      schemaVersion: 1,
      configs: { oc_legacy: { enabled: true, maxContextChars: 24000, retentionDays: 30, maxMessages: 10000 } },
    }));
    expect(groupContextReadPolicy('cli_owner_bot', 'oc_legacy', legacy.dataDir)).toBe('on-demand');
    const result = await runGroupContextSlashCommand(
      { ...legacy.input, chatId: 'oc_legacy', content: '/context-sharing on' },
      { dataDir: legacy.dataDir, getChatMode: legacy.getChatMode },
    );
    expect(result).toMatchObject({ kind: 'updated', enabled: true, changed: false });
    expect(getGroupContextSettings('cli_owner_bot', 'oc_legacy', legacy.dataDir)).toMatchObject({ mode: 'progress' });
  });

  it('keeps existing progress groups restricted until an administrator runs on', async () => {
    const room = fixture();
    const run = (action: string, senderIsBot = false) => runGroupContextSlashCommand(
      { ...room.input, content: `/context-sharing ${action}`, senderIsBot }, room);
    const policy = () => groupContextReadPolicy(room.input.larkAppId, room.input.chatId, room.dataDir);
    await setGroupContextSettings(room.input.larkAppId, room.input.chatId, { enabled: true, mode: 'progress' }, room.dataDir);
    expect(await run('on', true)).toMatchObject({ kind: 'error', error: 'not_admin' });
    expect(policy()).toBe('strict');
    expect(await run('on-demand', true)).toMatchObject({ kind: 'error', error: 'not_admin' });
    expect(policy()).toBe('strict');
    expect(await run('on')).toMatchObject({ kind: 'updated', changed: true });
    expect(policy()).toBe('on-demand');
    expect(await run('on-demand')).toMatchObject({ changed: false });
    expect(await run('status')).toMatchObject({ settings: { enabled: true, allowHistoryLookup: true } });
    await run('strict');
    expect(policy()).toBe('strict');
  });

  it('rejects malformed lookup grants instead of treating truthy strings as permission', async () => {
    const room = fixture();
    const invalid = { enabled: true, mode: 'progress', allowHistoryLookup: 'false', maxContextChars: 24000, retentionDays: 30, maxMessages: 10000 };
    writeFileSync(join(room.dataDir, 'group-context-settings.json'), JSON.stringify({ schemaVersion: 1, configs: { oc_team_a: invalid } }));
    expect(groupContextReadPolicy('cli_owner_bot', 'oc_team_a', room.dataDir)).toBe('strict');
  });
});

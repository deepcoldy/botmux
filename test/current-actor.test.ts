import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  CURRENT_ACTOR_SCHEMA,
  CurrentActorError,
  normalizeActorEmail,
  parseCurrentActorArgs,
  resolveBotmuxAncestorContext,
  resolveCurrentActor,
} from '../src/cli/current-actor.js';

function writeProcEnv(
  root: string,
  pid: number,
  parent: number,
  env: Record<string, string>,
  options: { comm?: string; exe?: string } = {},
): void {
  const dir = join(root, String(pid));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'stat'), `${pid} (${options.comm ?? 'proc'}) S ${parent} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 100\n`);
  writeFileSync(join(dir, 'environ'), Object.entries(env).map(([key, value]) => `${key}=${value}`).join('\0'));
  if (options.exe) symlinkSync(options.exe, join(dir, 'exe'));
}

describe('current actor client contract', () => {
  it.skipIf(process.platform !== 'linux')('gets route hints from a consistent BotMux ancestor', () => {
    const root = mkdtempSync(join(tmpdir(), 'actor-env-'));
    const env = {
      BOTMUX: '1', BOTMUX_SESSION_ID: 's1', BOTMUX_LARK_APP_ID: 'cli_app',
      BOTMUX_DAEMON_IPC_PORT: '7951',
    };
    writeProcEnv(root, 20, 10, env);
    writeProcEnv(root, 10, 1, env);
    expect(resolveBotmuxAncestorContext(20, root)).toEqual({
      sessionId: 's1', larkAppId: 'cli_app', ipcPort: 7951,
    });
  });

  function writeRegistry(entries: Array<[string, string, number]>): string {
    const dataDir = mkdtempSync(join(tmpdir(), 'actor-data-'));
    mkdirSync(join(dataDir, 'dashboard-daemons'));
    for (const [file, larkAppId, ipcPort] of entries) {
      writeFileSync(join(dataDir, 'dashboard-daemons', file), JSON.stringify({
        larkAppId, ipcPort, pid: 1, lastHeartbeat: Date.now(),
      }));
    }
    return dataDir;
  }

  function writeSessionAncestors(dataDir: string): string {
    const root = mkdtempSync(join(tmpdir(), 'actor-env-'));
    const env = {
      BOTMUX: '1', BOTMUX_SESSION_ID: 's1', BOTMUX_LARK_APP_ID: 'cli_app',
      BOTMUX_DAEMON_IPC_PORT: '7956', SESSION_DATA_DIR: dataDir,
    };
    writeProcEnv(root, 20, 10, env);
    writeProcEnv(root, 10, 1, env);
    return root;
  }

  it.skipIf(process.platform !== 'linux')('routes to the port the bot daemon is online on after a fleet restart moved it', () => {
    const dataDir = writeRegistry([['other.json', 'cli_other', 7956], ['app.json', 'cli_app', 7959]]);
    const root = writeSessionAncestors(dataDir);
    try {
      expect(resolveBotmuxAncestorContext(20, root)).toEqual({
        sessionId: 's1', larkAppId: 'cli_app', ipcPort: 7959, fallbackIpcPort: 7956,
      });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('keeps the ancestor env port when the online descriptor carries an invalid port', () => {
    const dataDir = writeRegistry([['app.json', 'cli_app', 70_000]]);
    const root = writeSessionAncestors(dataDir);
    try {
      expect(resolveBotmuxAncestorContext(20, root)).toEqual({
        sessionId: 's1', larkAppId: 'cli_app', ipcPort: 7956,
      });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('reads the daemon registry named by the ancestor env, never the caller env', () => {
    const ancestorData = writeRegistry([['app.json', 'cli_app', 7959]]);
    const callerData = writeRegistry([['app.json', 'cli_app', 36_225]]);
    const root = writeSessionAncestors(ancestorData);
    vi.stubEnv('SESSION_DATA_DIR', callerData);
    vi.stubEnv('HOME', callerData);
    try {
      expect(resolveBotmuxAncestorContext(20, root)).toEqual({
        sessionId: 's1', larkAppId: 'cli_app', ipcPort: 7959, fallbackIpcPort: 7956,
      });
      rmSync(join(ancestorData, 'dashboard-daemons', 'app.json'));
      expect(resolveBotmuxAncestorContext(20, root)).toEqual({
        sessionId: 's1', larkAppId: 'cli_app', ipcPort: 7956,
      });
    } finally {
      vi.unstubAllEnvs();
      rmSync(ancestorData, { recursive: true, force: true });
      rmSync(callerData, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('rejects conflicting routing for the same BotMux session', () => {
    const root = mkdtempSync(join(tmpdir(), 'actor-env-'));
    writeProcEnv(root, 20, 10, {
      BOTMUX: '1', BOTMUX_SESSION_ID: 's1', BOTMUX_LARK_APP_ID: 'cli_app', BOTMUX_DAEMON_IPC_PORT: '7951',
    });
    writeProcEnv(root, 10, 1, {
      BOTMUX: '1', BOTMUX_SESSION_ID: 's1', BOTMUX_LARK_APP_ID: 'cli_other', BOTMUX_DAEMON_IPC_PORT: '7951',
    });
    expect(() => resolveBotmuxAncestorContext(20, root)).toThrow(CurrentActorError);
  });

  it.skipIf(process.platform !== 'linux')('rejects conflicting ancestor data dirs for the same BotMux session', () => {
    const root = mkdtempSync(join(tmpdir(), 'actor-env-'));
    const env = {
      BOTMUX: '1', BOTMUX_SESSION_ID: 's1', BOTMUX_LARK_APP_ID: 'cli_app',
      BOTMUX_DAEMON_IPC_PORT: '7951',
    };
    writeProcEnv(root, 20, 10, { ...env, SESSION_DATA_DIR: '/tmp/actor-data-a' });
    writeProcEnv(root, 10, 1, { ...env, SESSION_DATA_DIR: '/tmp/actor-data-b' });
    expect(() => resolveBotmuxAncestorContext(20, root)).toThrow(CurrentActorError);
    rmSync(root, { recursive: true, force: true });
  });

  it.skipIf(process.platform !== 'linux')('skips a narrow tool shell and ignores an outer daemon session', () => {
    const root = mkdtempSync(join(tmpdir(), 'actor-env-'));
    writeProcEnv(root, 30, 20, {
      BOTMUX: '1', BOTMUX_SESSION_ID: 's-current',
    });
    writeProcEnv(root, 20, 10, {
      BOTMUX: '1', BOTMUX_SESSION_ID: 's-current', BOTMUX_LARK_APP_ID: 'cli_current',
      BOTMUX_DAEMON_IPC_PORT: '7951',
    });
    writeProcEnv(root, 10, 1, {
      BOTMUX: '1', BOTMUX_SESSION_ID: 's-daemon-parent', BOTMUX_LARK_APP_ID: 'cli_current',
      BOTMUX_DAEMON_IPC_PORT: '7951',
    });
    expect(resolveBotmuxAncestorContext(30, root)).toEqual({
      sessionId: 's-current', larkAppId: 'cli_current', ipcPort: 7951,
    });
  });

  it.skipIf(process.platform !== 'linux')('stops before a shared tmux server with stale BotMux routing', () => {
    const root = mkdtempSync(join(tmpdir(), 'actor-env-'));
    const current = {
      BOTMUX: '1', BOTMUX_SESSION_ID: 's-current', BOTMUX_LARK_APP_ID: 'cli_current',
      BOTMUX_DAEMON_IPC_PORT: '7951',
    };
    const stale = {
      BOTMUX: '1', BOTMUX_SESSION_ID: 's-stale', BOTMUX_LARK_APP_ID: 'cli_stale',
      BOTMUX_DAEMON_IPC_PORT: '7952',
    };
    writeProcEnv(root, 30, 20, current);
    writeProcEnv(root, 20, 10, current);
    writeProcEnv(root, 10, 5, stale, { comm: 'tmux: server', exe: '/usr/bin/tmux' });
    writeProcEnv(root, 5, 1, stale);

    expect(resolveBotmuxAncestorContext(30, root)).toEqual({
      sessionId: 's-current', larkAppId: 'cli_current', ipcPort: 7951,
    });
  });

  it.skipIf(process.platform !== 'linux')('does not trust a process merely named like a tmux server', () => {
    const root = mkdtempSync(join(tmpdir(), 'actor-env-'));
    writeProcEnv(root, 20, 10, {
      BOTMUX: '1', BOTMUX_SESSION_ID: 's1', BOTMUX_LARK_APP_ID: 'cli_app', BOTMUX_DAEMON_IPC_PORT: '7951',
    });
    writeProcEnv(root, 10, 1, {
      BOTMUX: '1', BOTMUX_SESSION_ID: 's1', BOTMUX_LARK_APP_ID: 'cli_other', BOTMUX_DAEMON_IPC_PORT: '7951',
    }, { comm: 'tmux: server', exe: '/tmp/not-tmux' });

    expect(() => resolveBotmuxAncestorContext(20, root)).toThrow(CurrentActorError);
  });

  it.skipIf(process.platform !== 'linux')('fails closed when no ancestor carries complete BotMux routing', () => {
    const root = mkdtempSync(join(tmpdir(), 'actor-env-'));
    writeProcEnv(root, 20, 10, { PATH: '/usr/bin' });
    writeProcEnv(root, 10, 1, { PATH: '/usr/bin' });
    expect(() => resolveBotmuxAncestorContext(20, root)).toThrow(CurrentActorError);
    // A narrow tool shell alone is not a routing authority.
    writeProcEnv(root, 20, 10, { BOTMUX: '1', BOTMUX_SESSION_ID: 's1' });
    expect(() => resolveBotmuxAncestorContext(20, root)).toThrow(CurrentActorError);
  });

  it.skipIf(process.platform !== 'linux')('fails closed when a mid-chain ancestor env is unreadable', () => {
    const root = mkdtempSync(join(tmpdir(), 'actor-env-'));
    writeProcEnv(root, 20, 10, {
      BOTMUX: '1', BOTMUX_SESSION_ID: 's1', BOTMUX_LARK_APP_ID: 'cli_app', BOTMUX_DAEMON_IPC_PORT: '7951',
    });
    writeProcEnv(root, 10, 1, {
      BOTMUX: '1', BOTMUX_SESSION_ID: 's1', BOTMUX_LARK_APP_ID: 'cli_app', BOTMUX_DAEMON_IPC_PORT: '7951',
    });
    rmSync(join(root, '10', 'environ'), { force: true });
    expect(() => resolveBotmuxAncestorContext(20, root)).toThrow(CurrentActorError);
  });

  it('accepts only the machine-readable current command', () => {
    expect(parseCurrentActorArgs(['current', '--json'])).toEqual({ ok: true });
    expect(parseCurrentActorArgs(['current'])).toEqual({
      ok: false,
      error: '用法: botmux actor current --json',
    });
  });

  it('accepts only an exact verified daemon response', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      schema: CURRENT_ACTOR_SCHEMA,
      status: 'verified',
      actor: { email: 'current.user@example.com' },
      chatId: 'oc_chat',
      turnId: 'om_turn',
    }), { status: 200 }));
    await expect(resolveCurrentActor({
      ipcPort: 7951,
      sessionId: 'sess-1',
      fetchImpl: fetchImpl as typeof fetch,
    })).resolves.toMatchObject({
      status: 'verified',
      actor: { email: 'current.user@example.com' },
      chatId: 'oc_chat',
      turnId: 'om_turn',
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:7951/api/current-actor',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ sessionId: 'sess-1' }) }),
    );
  });

  it('asks the daemon to prove an exact scheduled turn when requested', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      schema: CURRENT_ACTOR_SCHEMA,
      status: 'verified',
      actor: { email: 'current.user@example.com' },
      chatId: 'oc_chat',
      turnId: 'om_turn',
    }), { status: 200 }));
    const scheduledTurnId = 'schedule:abcdef12:12345678-1234-1234-1234-123456789abc';

    await resolveCurrentActor({
      ipcPort: 7951,
      sessionId: 'sess-1',
      expectedScheduledTurnId: scheduledTurnId,
      fetchImpl: fetchImpl as typeof fetch,
    });

    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:7951/api/current-actor',
      expect.objectContaining({
        body: JSON.stringify({
          sessionId: 'sess-1', expectedScheduledTurnId: scheduledTurnId,
        }),
      }),
    );
  });

  it.each([
    [{ schema: 'botmux.current-actor.v1', status: 'verified', actor: { email: 'x@example.com' }, chatId: 'oc_chat', turnId: 'om_turn' }],
    [{ schema: CURRENT_ACTOR_SCHEMA, status: 'verified', actor: { email: 'X@example.com' }, chatId: 'oc_chat', turnId: 'om_turn' }],
    [{ schema: CURRENT_ACTOR_SCHEMA, status: 'verified', actor: { email: 'not-an-email' }, chatId: 'oc_chat', turnId: 'om_turn' }],
    [{ schema: CURRENT_ACTOR_SCHEMA, status: 'verified', actor: { email: 'x@example.com', username: 'x' }, chatId: 'oc_chat', turnId: 'om_turn' }],
    // A daemon that predates the locators must fail closed rather than hand
    // back a verified actor with nothing to bind it to a conversation or turn.
    [{ schema: CURRENT_ACTOR_SCHEMA, status: 'verified', actor: { email: 'x@example.com' } }],
    [{ schema: CURRENT_ACTOR_SCHEMA, status: 'verified', actor: { email: 'x@example.com' }, chatId: '', turnId: 'om_turn' }],
    [{ schema: CURRENT_ACTOR_SCHEMA, status: 'verified', actor: { email: 'x@example.com' }, chatId: 'oc_chat', turnId: '' }],
    [{ schema: CURRENT_ACTOR_SCHEMA, status: 'verified', actor: { email: 'x@example.com' }, chatId: 'oc_chat' }],
    [{ schema: CURRENT_ACTOR_SCHEMA, status: 'verified', actor: { email: 'x@example.com' }, chatId: 1, turnId: 'om_turn' }],
  ])('rejects an invalid daemon document: %j', async (payload) => {
    await expect(resolveCurrentActor({
      ipcPort: 7951,
      sessionId: 'sess-1',
      fetchImpl: vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 })) as typeof fetch,
    })).rejects.toThrow(CurrentActorError);
  });

  it('retries the ancestor env port once when the descriptor port cannot verify the actor', async () => {
    const verified = {
      schema: CURRENT_ACTOR_SCHEMA,
      status: 'verified',
      actor: { email: 'healthy@example.com' },
      chatId: 'oc_chat',
      turnId: 'om_turn',
    };
    const fetchImpl = vi.fn(async (url: string) => (url.includes(':7959/')
      ? new Response('{}', { status: 403 })
      : new Response(JSON.stringify(verified), { status: 200 })));

    await expect(resolveCurrentActor({
      ipcPort: 7959,
      fallbackIpcPort: 7956,
      sessionId: 'sess-1',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })).resolves.toEqual(verified);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      'http://127.0.0.1:7959/api/current-actor',
      'http://127.0.0.1:7956/api/current-actor',
    ]);
  });

  it('keeps a verified descriptor-port answer without consulting the fallback', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      schema: CURRENT_ACTOR_SCHEMA,
      status: 'verified',
      actor: { email: 'current.user@example.com' },
      chatId: 'oc_chat',
      turnId: 'om_turn',
    }), { status: 200 }));

    await resolveCurrentActor({
      ipcPort: 7959,
      fallbackIpcPort: 7956,
      sessionId: 'sess-1',
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('fails closed when both the descriptor port and the fallback refuse', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 403 }));
    await expect(resolveCurrentActor({
      ipcPort: 7959,
      fallbackIpcPort: 7956,
      sessionId: 'sess-1',
      fetchImpl: fetchImpl as typeof fetch,
    })).rejects.toThrow(CurrentActorError);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('fails closed when the daemon refuses the request', async () => {
    await expect(resolveCurrentActor({
      ipcPort: 7951,
      sessionId: 'sess-1',
      fetchImpl: vi.fn(async () => new Response('{}', { status: 403 })) as typeof fetch,
    })).rejects.toThrow(CurrentActorError);
  });

  it.each([undefined, '', 'not-an-email', '@example.com', 'a@b@c'])(
    'normalizer rejects an invalid email: %s',
    (email) => expect(() => normalizeActorEmail(email)).toThrow(CurrentActorError),
  );

  it('normalizes an actor email without enforcing a tenant domain', () => {
    expect(normalizeActorEmail(' Current.User@Example.COM ')).toBe('current.user@example.com');
  });
});

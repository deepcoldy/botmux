import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmwBotEntry } from '../src/services/config-store.js';
import {
  cancelAwaySummaryFocusForBot,
  registerAwaySummaryFocusRevocationHandler,
} from '../src/services/away-summary-focus-revocation.js';
import { getBot, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { turnRecapIo } from '../src/core/turn-recap-io.js';
import { noteRecapCard, noteRecapTurnStarted } from '../src/core/turn-recap-state.js';
import type { DaemonSession } from '../src/core/types.js';

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'away-revocation-'));
  path = join(dir, 'bots.json');
  writeFileSync(path, JSON.stringify([{
    larkAppId: 'app_one', larkAppSecret: 'secret', allowedUsers: ['ou_owner'], replyCardRecap: true,
  }]), { mode: 0o600 });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('replyCardRecap revocation on committed config writes', () => {
  it('notifies once for each committed on-to-off transition, not for other writes', async () => {
    const seen: string[] = [];
    const dispose = registerAwaySummaryFocusRevocationHandler(appId => { seen.push(appId); });
    try {
      // Default ON semantics: off is persisted as an explicit false (not a key
      // deletion, which now means "back to default on").
      await rmwBotEntry('app_one', entry => {
        entry.replyCardRecap = false;
        return { write: true, result: null };
      }, { path });
      // Repeating off, and changing an unrelated field, are not new revocations.
      await rmwBotEntry('app_one', entry => {
        entry.replyCardRecap = false;
        entry.allowedUsers = ['ou_owner', 'ou_other'];
        return { write: true, result: null };
      }, { path });
      expect(seen).toEqual(['app_one']);

      await rmwBotEntry('app_one', entry => {
        entry.replyCardRecap = true;
        return { write: true, result: null };
      }, { path });
      expect(seen).toEqual(['app_one']);
      await rmwBotEntry('app_one', entry => {
        entry.replyCardRecap = false;
        return { write: true, result: null };
      }, { path });
      expect(seen).toEqual(['app_one', 'app_one']);
      expect(readFileSync(path, 'utf8')).toMatch(/"replyCardRecap": false/);
    } finally {
      dispose();
    }
  });

  it('treats an absent key as on and notifies when the first explicit false is written', async () => {
    // Fresh configs carry no key; the new default is ON, so turning the switch
    // off must still revoke an in-flight focus request.
    writeFileSync(path, JSON.stringify([{
      larkAppId: 'app_one', larkAppSecret: 'secret', allowedUsers: ['ou_owner'],
    }]), { mode: 0o600 });
    const seen: string[] = [];
    const dispose = registerAwaySummaryFocusRevocationHandler(appId => { seen.push(appId); });
    try {
      await rmwBotEntry('app_one', entry => {
        entry.replyCardRecap = false;
        return { write: true, result: null };
      }, { path });
      expect(seen).toEqual(['app_one']);
    } finally {
      dispose();
    }
  });

  it('publishes the live false before broadcasting so a settlement in the commit window sees off', async () => {
    // Absent key = default on; registering the real bot lets the revocation
    // publish reach the in-memory config the runtime gate reads.
    writeFileSync(path, JSON.stringify([{
      larkAppId: 'app_one', larkAppSecret: 'secret', allowedUsers: ['ou_owner'],
    }]), { mode: 0o600 });
    const previousBotsConfig = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = path;
    loadBotConfigs().forEach(registerBot);
    const observed: Array<{ published: unknown; gate: boolean }> = [];
    const dispose = registerAwaySummaryFocusRevocationHandler(appId => {
      // This runs inside the rename callback, before rmwBotEntry resolves and
      // before any caller-side memory sync.
      observed.push({
        published: getBot(appId).config.replyCardRecap,
        gate: turnRecapIo.enabled({ larkAppId: appId } as DaemonSession),
      });
    });
    try {
      await rmwBotEntry('app_one', entry => {
        entry.replyCardRecap = false;
        return { write: true, result: null };
      }, { path });
      expect(observed).toEqual([{ published: false, gate: false }]);
      expect(getBot('app_one').config.replyCardRecap).toBe(false);
      expect(turnRecapIo.enabled({ larkAppId: 'app_one' } as DaemonSession)).toBe(false);
    } finally {
      dispose();
      if (previousBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = previousBotsConfig;
    }
  });

  it('does not revoke an isolated default-off bot when false is first written', async () => {
    writeFileSync(path, JSON.stringify([{
      larkAppId: 'app_one', larkAppSecret: 'secret', cliId: 'claude-code', sandbox: 'oncall', allowedUsers: ['ou_owner'],
    }]), { mode: 0o600 });
    const seen: string[] = [];
    const dispose = registerAwaySummaryFocusRevocationHandler(appId => { seen.push(appId); });
    try {
      await rmwBotEntry('app_one', entry => {
        entry.replyCardRecap = false;
        return { write: true, result: null };
      }, { path });
      expect(seen).toEqual([]);
    } finally {
      dispose();
    }
  });

  it.each([
    ['explicit sandbox', { cliId: 'claude-code', sandbox: 'oncall' }],
    ['legacy credential source', { credentialsSourceDir: '/accounts/b' }],
  ])('revokes an isolated explicit opt-in when its key is cleared (%s)', async (_name, isolation) => {
    writeFileSync(path, JSON.stringify([{
      larkAppId: 'app_one', larkAppSecret: 'secret', allowedUsers: ['ou_owner'], replyCardRecap: true, ...isolation,
    }]), { mode: 0o600 });
    const previousBotsConfig = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = path;
    loadBotConfigs().forEach(registerBot);
    const observed: Array<{ published: unknown; gate: boolean }> = [];
    const dispose = registerAwaySummaryFocusRevocationHandler(appId => {
      observed.push({
        published: getBot(appId).config.replyCardRecap,
        gate: turnRecapIo.enabled({ larkAppId: appId } as DaemonSession),
      });
    });
    try {
      await rmwBotEntry('app_one', entry => {
        delete entry.replyCardRecap;
        return { write: true, result: null };
      }, { path });
      expect(observed).toEqual([{ published: undefined, gate: false }]);
      expect(turnRecapIo.enabled({ larkAppId: 'app_one' } as DaemonSession)).toBe(false);
      expect(JSON.parse(readFileSync(path, 'utf8'))[0]).not.toHaveProperty('replyCardRecap');
    } finally {
      dispose();
      if (previousBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = previousBotsConfig;
    }
  });

  it.each([
    ['ordinary stays ON', {}, 'absent', 0],
    ['frozen isolated clears key', { sandbox: 'oncall' }, 'absent', 1],
    ['frozen isolated normalizes null', { sandbox: 'oncall' }, null, 1],
    ['frozen isolated normalizes non-boolean', { sandbox: 'oncall' }, 'invalid', 1],
  ])('cancels only actual ON→OFF sessions: %s', async (_name, launch, stored, expectedCancels) => {
    writeFileSync(path, JSON.stringify([{
      larkAppId: 'app_one', larkAppSecret: 'secret', cliId: 'claude-code', allowedUsers: ['ou_owner'], replyCardRecap: true,
    }]), { mode: 0o600 });
    const previousBotsConfig = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = path;
    loadBotConfigs().forEach(registerBot);
    const ipc: any[] = [];
    const ds = {
      larkAppId: 'app_one', initConfig: { cliId: 'claude-code', ...launch }, session: { sessionId: 'sess_frozen_opt_in_clear' },
      worker: { connected: true, killed: false, send: (msg: any) => ipc.push(msg) },
    } as any;
    expect(turnRecapIo.enabled(ds)).toBe(true);
    const gatesDuringCommit: boolean[] = [];
    const dispose = registerAwaySummaryFocusRevocationHandler(appId => {
      gatesDuringCommit.push(turnRecapIo.enabled(ds));
      // Legacy one-argument handlers inherit the active notification transition.
      cancelAwaySummaryFocusForBot([ds], appId);
    });
    try {
      await rmwBotEntry('app_one', entry => {
        if (stored === 'absent') delete entry.replyCardRecap;
        else entry.replyCardRecap = stored;
        return { write: true, result: null };
      }, { path });
      expect(ipc.filter(msg => msg.type === 'away_summary_focus_cancel')).toHaveLength(expectedCancels);
      expect(gatesDuringCommit).toEqual([expectedCancels === 0]);
      expect(turnRecapIo.enabled(ds)).toBe(expectedCancels === 0);
    } finally {
      dispose();
      if (previousBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = previousBotsConfig;
    }
  });

  it.each(['post-rename failure', 'registry replacement'])('publishes committed OFF→ON despite %s', async mode => {
    writeFileSync(path, JSON.stringify([{
      larkAppId: 'app_one', larkAppSecret: 'secret', cliId: 'claude-code', allowedUsers: ['ou_owner'], replyCardRecap: false,
    }]), { mode: 0o600 });
    const previousBotsConfig = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = path;
    loadBotConfigs().forEach(registerBot);
    const oldConfig = getBot('app_one').config;
    let replacedByReload = false;
    const seen: string[] = [];
    const dispose = registerAwaySummaryFocusRevocationHandler(appId => { seen.push(appId); });
    try {
      const write = rmwBotEntry('app_one', entry => {
        entry.replyCardRecap = true;
        return { write: true, result: null };
      }, {
        path,
        beforeCommit: () => {
          if (mode !== 'registry replacement') return;
          loadBotConfigs().forEach(registerBot);
          replacedByReload = getBot('app_one').config !== oldConfig;
        },
        onCommitted: () => { if (mode === 'post-rename failure') throw new Error('probe ON post-rename failure'); },
      });
      if (mode === 'post-rename failure') await expect(write).rejects.toThrow('probe ON post-rename failure');
      else await write;
      expect(JSON.parse(readFileSync(path, 'utf8'))[0].replyCardRecap).toBe(true);
      expect(getBot('app_one').config.replyCardRecap).toBe(true);
      expect(turnRecapIo.enabled({ larkAppId: 'app_one' } as DaemonSession)).toBe(true);
      expect(seen).toEqual([]);
      if (mode === 'registry replacement') expect(replacedByReload).toBe(true);
    } finally {
      dispose();
      if (previousBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = previousBotsConfig;
    }
  });

  it.each([false, true])('publishes isolation-only OFF before settlement (post-rename failure=%s)', async postRenameFailure => {
    writeFileSync(path, JSON.stringify([{
      larkAppId: 'app_one', larkAppSecret: 'secret', cliId: 'claude-code', allowedUsers: ['ou_owner'],
    }]), { mode: 0o600 });
    const previousBotsConfig = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = path;
    loadBotConfigs().forEach(registerBot);
    const turnId = 'turn_isolation_commit';
    const ipc: any[] = [];
    const ds = {
      larkAppId: 'app_one', initConfig: { cliId: 'claude-code' }, session: { sessionId: 'sess_isolation_commit' },
      currentTurnId: turnId, worker: { connected: true, killed: false, send: (msg: any) => ipc.push(msg) },
    } as any;
    noteRecapTurnStarted(ds, turnId);
    const gatesDuringCommit: boolean[] = [];
    const dispose = registerAwaySummaryFocusRevocationHandler((appId, transition) => {
      gatesDuringCommit.push(turnRecapIo.enabled(ds));
      cancelAwaySummaryFocusForBot([ds], appId, transition);
      queueMicrotask(() => noteRecapCard(ds, turnId, { kind: 'legacy', messageId: 'card_isolation_commit' }, turnRecapIo));
    });
    try {
      const write = rmwBotEntry('app_one', entry => {
        entry.sandbox = 'oncall';
        return { write: true, result: null };
      }, {
        path,
        onCommitted: () => { if (postRenameFailure) throw new Error('probe post-rename failure'); },
      });
      if (postRenameFailure) await expect(write).rejects.toThrow('probe post-rename failure');
      else await write;
      await Promise.resolve();
      expect(gatesDuringCommit).toEqual([false]);
      expect(ipc.map(msg => msg.type)).toEqual(['away_summary_focus_cancel']);
      expect(turnRecapIo.enabled(ds)).toBe(false);
      // Live config gets the parser's canonical wire form (oncall → true); the
      // raw file keeps the authored 'oncall' string.
      expect(getBot('app_one').config.sandbox).toBe(true);
      expect(JSON.parse(readFileSync(path, 'utf8'))[0].sandbox).toBe('oncall');
    } finally {
      dispose();
      if (previousBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = previousBotsConfig;
    }
  });

  it('canonicalizes a raw sandbox "off" to false when publishing the commit to memory', async () => {
    writeFileSync(path, JSON.stringify([{
      larkAppId: 'app_one', larkAppSecret: 'secret', cliId: 'claude-code', allowedUsers: ['ou_owner'],
    }]), { mode: 0o600 });
    const previousBotsConfig = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = path;
    loadBotConfigs().forEach(registerBot);
    try {
      await rmwBotEntry('app_one', entry => {
        entry.sandbox = 'off';
        return { write: true, result: null };
      }, { path });
      // Parser wire form is false, never the truthy raw string 'off'.
      expect(getBot('app_one').config.sandbox).toBe(false);
      expect(JSON.parse(readFileSync(path, 'utf8'))[0].sandbox).toBe('off');
    } finally {
      if (previousBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = previousBotsConfig;
    }
  });
});

describe('worker revocation broadcast', () => {
  function ds(appId: string, opts: { connected?: boolean; killed?: boolean } = {}) {
    const worker = {
      connected: opts.connected ?? true,
      killed: opts.killed ?? false,
      send: vi.fn(),
    };
    return {
      larkAppId: appId,
      session: { sessionId: `sess-${appId}` },
      worker,
    } as unknown as DaemonSession;
  }

  it('cancels only live workers belonging to the revoked bot', () => {
    const target = ds('app_one');
    const otherBot = ds('app_two');
    const killed = ds('app_one', { killed: true });
    const disconnected = ds('app_one', { connected: false });
    const sent = cancelAwaySummaryFocusForBot([target, otherBot, killed, disconnected], 'app_one');
    expect(sent).toBe(1);
    expect(target.worker!.send).toHaveBeenCalledWith({ type: 'away_summary_focus_cancel' });
    for (const other of [otherBot, killed, disconnected]) expect(other.worker!.send).not.toHaveBeenCalled();
  });
});

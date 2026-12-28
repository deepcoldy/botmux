import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabaseSyncNow } from '../src/services/sqlite-compat.js';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import type { BackendType } from '../src/adapters/backend/types.js';

// A session launched on a Claude config profile (Session.cliConfigDir) wrote its
// transcript under that profile; usage / insight readers must look there, and
// only for the bot that owns the session.
const sessions = new Map<string, {
  larkAppId: string;
  sandbox?: string;
  cliConfigDir?: string;
  adoptedFrom?: unknown;
  cliLaunchSnapshot?: unknown;
  projectImportSource?: string;
  backendType?: BackendType;
}>();
vi.mock('../src/services/session-store.js', () => ({
  getSession: (id: string) => sessions.get(id),
}));

import { config } from '../src/config.js';
import {
  __resetTranscriptResolverCacheForTest,
  resolveSessionTranscriptPath,
  resolveSessionTranscriptPaths,
} from '../src/services/transcript-resolver.js';

it('excludes a falsely named continuation with a foreign native session header', () => {
  const root = mkdtempSync(join(tmpdir(), 'botmux-rollout-identity-'));
  const sid = '11111111-1111-1111-1111-111111111111';
  try {
    vi.stubEnv('CODEX_HOME', root);
    const day = join(root, 'sessions', '2026', '01', '01');
    mkdirSync(day, { recursive: true });
    const write = (hour: string, id: string) => {
      const path = join(day, `rollout-2026-01-01T${hour}-00-00-${sid}.jsonl`);
      writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n');
      return path;
    };
    const first = write('10', sid);
    write('11', '22222222-2222-2222-2222-222222222222');
    const last = write('12', sid);
    expect(resolveSessionTranscriptPaths({ cliId: 'codex', sessionId: 'recovery', cliSessionId: sid }))
      .toEqual([first, last]);
  } finally {
    vi.unstubAllEnvs();
    __resetTranscriptResolverCacheForTest();
    rmSync(root, { recursive: true, force: true });
  }
});

it('bounds continuation candidates at the indexed active generation for Codex and TraeX', () => {
  const sid = '11111111-1111-4111-8111-111111111111';
  for (const cliId of ['codex', 'traex'] as const) {
    const root = mkdtempSync(join(tmpdir(), `botmux-active-generation-${cliId}-`));
    try {
      const home = cliId === 'codex' ? root : join(root, 'cli');
      vi.stubEnv(cliId === 'codex' ? 'CODEX_HOME' : 'TRAE_HOME', cliId === 'codex' ? home : root);
      const day = join(home, 'sessions', '2026', '01', '01');
      mkdirSync(day, { recursive: true });
      const write = (hour: string, generation?: string) => {
        const path = join(day, `rollout-2026-01-01T${hour}-00-00-${sid}${generation ? `_${generation}` : ''}.jsonl`);
        writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: { id: sid } }) + '\n');
        return path;
      };
      const predecessor = write('09');
      const active = write('10', '22222222-2222-4222-8222-222222222222');
      write('11', '33333333-3333-4333-8333-333333333333'); // later, inactive generation
      const db = openDatabaseSyncNow(join(home, 'state_5.sqlite'));
      expect(db).not.toBeNull();
      db!.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)');
      db!.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)').run(sid, active);
      db!.close();

      expect(resolveSessionTranscriptPaths({ cliId, sessionId: `recovery-${cliId}`, cliSessionId: sid }))
        .toEqual([predecessor, active]);
    } finally {
      vi.unstubAllEnvs();
      __resetTranscriptResolverCacheForTest();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

describe('resolveSessionTranscriptPath — Claude config profile', () => {
  let base: string;
  let cwd: string;
  let profile: string;

  beforeEach(() => {
    __resetTranscriptResolverCacheForTest();
    base = mkdtempSync(join(tmpdir(), 'botmux-profile-'));
    cwd = join(base, 'work');
    profile = join(base, 'claude-api');
    mkdirSync(cwd, { recursive: true });
  });

  afterEach(() => {
    sessions.clear();
    rmSync(base, { recursive: true, force: true });
  });

  function writeProfileTranscript(sid: string): string {
    const dir = join(profile, 'projects', realpathSync(cwd).replace(/[^A-Za-z0-9-]/g, '-'));
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${sid}.jsonl`);
    writeFileSync(path, '{}');
    return path;
  }

  it('reads the transcript from the session-frozen profile dir', () => {
    const expected = writeProfileTranscript('p-1');
    sessions.set('p-1', { larkAppId: 'cli_owner', cliConfigDir: profile });
    expect(resolveSessionTranscriptPath({ cliId: 'claude-code', sessionId: 'p-1', cwd, larkAppId: 'cli_owner' }))
      .toEqual({ path: expected, kind: 'claude' });
  });

  it('ignores a profile an older build froze onto an adopted session', () => {
    writeProfileTranscript('p-3');
    sessions.set('p-3', { larkAppId: 'cli_owner', cliConfigDir: profile, adoptedFrom: { source: 'tmux', tmuxTarget: 'x', cwd } });
    expect(resolveSessionTranscriptPath({ cliId: 'claude-code', sessionId: 'p-3', cwd, larkAppId: 'cli_owner' }))
      .toBeNull();
  });

  it('ignores the profile when the query is for another bot', () => {
    writeProfileTranscript('p-2');
    sessions.set('p-2', { larkAppId: 'cli_owner', cliConfigDir: profile });
    expect(resolveSessionTranscriptPath({ cliId: 'claude-code', sessionId: 'p-2', cwd, larkAppId: 'cli_other' }))
      .toBeNull();
  });
});

describe('resolveSessionTranscriptPath — scratch view', () => {
  let base: string;
  let savedDataDir: string;

  beforeEach(() => {
    __resetTranscriptResolverCacheForTest();
    // Keep the temp root short: viewCwd nests base twice and encodes the full
    // path into a single directory component (Linux NAME_MAX = 255 bytes).
    const shortRoot = process.platform !== 'win32' && tmpdir().length > 32 ? '/tmp' : tmpdir();
    base = realpathSync(mkdtempSync(join(shortRoot, 'bmx-st-')));
    savedDataDir = config.session.dataDir;
    config.session.dataDir = join(base, 'd');
  });

  afterEach(() => {
    sessions.clear();
    config.session.dataDir = savedDataDir;
    rmSync(base, { recursive: true, force: true });
  });

  it('names the merged view root as the tree to re-check', () => {
    const sid = 'scratch-1';
    const profile = join(base, 'claude-profile');
    const cwd = join(base, 'work');
    mkdirSync(profile, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const merged = join(base, 'd', 'sandboxes', sid, 'merged');
    mkdirSync(join(base, 'd', 'sandboxes', sid), { recursive: true });
    writeFileSync(join(base, 'd', 'sandboxes', sid, 'scratch.json'), JSON.stringify({ mappings: [{ from: '/', to: merged }] }));
    const viewCwd = join(merged, cwd);
    mkdirSync(viewCwd, { recursive: true });
    const key = realpathSync(viewCwd).replace(/[^A-Za-z0-9-]/g, '-');
    const transcript = join(merged, profile, 'projects', key, `${sid}.jsonl`);
    mkdirSync(join(merged, profile, 'projects', key), { recursive: true });
    writeFileSync(transcript, '{}');
    sessions.set(sid, { larkAppId: 'cli_owner', sandbox: 'scratch', cliConfigDir: profile });

    expect(resolveSessionTranscriptPath({ cliId: 'claude-code', sessionId: sid, cwd, larkAppId: 'cli_owner' }))
      .toEqual({ path: transcript, kind: 'claude', writableTreeRoot: merged });
  });
});


it('finds a Pi transcript in the profile directory saved by its worker', () => {
  const root = mkdtempSync(join(tmpdir(), 'botmux-pi-saved-profile-'));
  const previous = config.session.dataDir;
  try {
    config.session.dataDir = root;
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const cliSessionId = '22222222-2222-4222-8222-222222222222';
    const profile = join(root, 'pi-profile');
    mkdirSync(join(root, 'sessions'), { recursive: true });
    mkdirSync(profile);
    writeFileSync(join(root, 'sessions', sessionId + '.pi-transcript-dir'), JSON.stringify(profile));
    const path = join(profile, `2026-12-03T01-00-00-000Z_${cliSessionId}.jsonl`);
    writeFileSync(path, JSON.stringify({ type: 'session', id: cliSessionId, cwd: root }) + '\n');

    expect(resolveSessionTranscriptPath({ cliId: 'pi', sessionId, cliSessionId, cwd: root }))
      .toEqual({ kind: 'pi', path });
  } finally {
    config.session.dataDir = previous;
    __resetTranscriptResolverCacheForTest();
    rmSync(root, { recursive: true, force: true });
  }
});

describe('Codex frozen home transcript lookup', () => {
  it('reads only the owning session home, without cross-home fallback', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-codex-home-'));
    const sid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    try {
      const profile = join(root, 'actual');
      vi.stubEnv('CODEX_HOME', join(root, 'default'));
      const day = join(profile, 'sessions', '2026', '12', '07');
      mkdirSync(day, { recursive: true });
      const path = join(day, `rollout-2026-12-07T21-00-00-${sid}.jsonl`);
      writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: { id: sid } }) + '\n');
      sessions.set('custom', { larkAppId: 'cli_owner', cliConfigDir: profile });
      const q = { cliId: 'codex' as const, sessionId: 'custom', cliSessionId: sid, larkAppId: 'cli_owner' };
      expect(resolveSessionTranscriptPath(q)).toEqual({ path, kind: 'codex' });
      expect(resolveSessionTranscriptPath({ ...q, larkAppId: 'cli_other' })).toBeNull();
      sessions.set('custom', { larkAppId: 'cli_owner', cliConfigDir: join(root, 'missing') });
      vi.stubEnv('CODEX_HOME', profile);
      expect(resolveSessionTranscriptPath(q)).toBeNull();
    } finally {
      sessions.clear(); vi.unstubAllEnvs(); __resetTranscriptResolverCacheForTest();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('TraeX per-bot TRAE_HOME transcript lookup', () => {
  let root: string;
  let daemonHome: string;
  let botHome: string;
  let cwd: string;

  function writeTraexRollout(traeRoot: string, nativeSid: string, filenamePrefix = 'rollout-2026-12-28T10-00-00-'): string {
    const day = join(traeRoot, 'cli', 'sessions', '2026', '12', '28');
    mkdirSync(day, { recursive: true });
    const path = join(day, `${filenamePrefix}${nativeSid}.jsonl`);
    writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: { id: nativeSid } }) + '\n');
    return path;
  }

  function writeTraexThreadIndex(traeRoot: string, nativeSid: string, rolloutPath: string, preview: string): void {
    const cliDir = join(traeRoot, 'cli');
    mkdirSync(cliDir, { recursive: true });
    const db = openDatabaseSyncNow(join(cliDir, 'state_5.sqlite'));
    expect(db).not.toBeNull();
    db!.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, preview TEXT, created_at INTEGER)');
    db!.prepare('INSERT INTO threads (id, rollout_path, preview, created_at) VALUES (?, ?, ?, ?)')
      .run(nativeSid, rolloutPath, preview, Date.now());
    db!.close();
  }

  beforeEach(() => {
    __resetTranscriptResolverCacheForTest();
    __testOnly_resetBotRegistry();
    sessions.clear();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-traex-bot-home-')));
    daemonHome = join(root, 'daemon-trae');
    botHome = join(root, 'bot-trae');
    cwd = join(root, 'work');
    mkdirSync(daemonHome, { recursive: true });
    mkdirSync(botHome, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    vi.stubEnv('TRAE_HOME', daemonHome);
  });

  afterEach(() => {
    sessions.clear();
    vi.unstubAllEnvs();
    __testOnly_resetBotRegistry();
    __resetTranscriptResolverCacheForTest();
    rmSync(root, { recursive: true, force: true });
  });

  it('falls back to bot env.TRAE_HOME for both rollout and state_5.sqlite lookup when traeHome is omitted', () => {
    const larkAppId = 'cli_traex_isolated';
    const botmuxSid = 'bmx-traex-1';
    const nativeSid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    registerBot({
      larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
      env: { TRAE_HOME: botHome },
    });
    registerBot({
      larkAppId: 'cli_traex_other', larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
    });
    sessions.set(botmuxSid, { larkAppId });

    const expected = writeTraexRollout(botHome, nativeSid);
    writeTraexThreadIndex(botHome, nativeSid, expected, `BOTMUX_SESSION_ID=${botmuxSid}`);

    expect(resolveSessionTranscriptPath({
      cliId: 'traex', sessionId: botmuxSid, cliSessionId: nativeSid, larkAppId, cwd,
    })).toEqual({ path: expected, kind: 'traex', writableTreeRoot: root });

    expect(resolveSessionTranscriptPath({
      cliId: 'traex', sessionId: botmuxSid, larkAppId, cwd,
    })).toEqual({ path: expected, kind: 'traex', writableTreeRoot: root });

    // Another bot without this isolated TRAE_HOME must not read cli_traex_isolated's rollout.
    expect(resolveSessionTranscriptPath({
      cliId: 'traex', sessionId: botmuxSid, cliSessionId: nativeSid, larkAppId: 'cli_traex_other', cwd,
    })).toBeNull();
  });

  it('prefers an explicit q.traeHome over bot env.TRAE_HOME', () => {
    const larkAppId = 'cli_traex_explicit';
    const explicitHome = join(root, 'explicit-trae');
    const nativeSid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    registerBot({
      larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
      env: { TRAE_HOME: botHome },
    });
    writeTraexRollout(botHome, nativeSid, 'rollout-2026-12-28T09-00-00-');
    const explicitPath = writeTraexRollout(explicitHome, nativeSid, 'rollout-2026-12-28T11-00-00-');

    expect(resolveSessionTranscriptPath({
      cliId: 'traex', sessionId: 'bmx-explicit', cliSessionId: nativeSid, larkAppId, cwd, traeHome: explicitHome,
    })).toEqual({ path: explicitPath, kind: 'traex', writableTreeRoot: root });
  });

  it('keeps adopted and /cli-overridden sessions off bot env.TRAE_HOME', () => {
    const larkAppId = 'cli_traex_adopted';
    const adoptedNative = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const switchedNative = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    registerBot({
      larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
      env: { TRAE_HOME: botHome },
    });
    const daemonAdopted = writeTraexRollout(daemonHome, adoptedNative);
    writeTraexRollout(botHome, adoptedNative);
    sessions.set('bmx-adopted', { larkAppId, adoptedFrom: { source: 'tmux', tmuxTarget: '0:0', cwd } });

    expect(resolveSessionTranscriptPath({
      cliId: 'traex', sessionId: 'bmx-adopted', cliSessionId: adoptedNative, larkAppId, cwd,
    })).toEqual({ path: daemonAdopted, kind: 'traex', writableTreeRoot: root });

    const daemonSwitched = writeTraexRollout(daemonHome, switchedNative);
    writeTraexRollout(botHome, switchedNative);
    sessions.set('bmx-switched', { larkAppId, cliLaunchSnapshot: { cliId: 'traex', state: 'resolved' } });

    expect(resolveSessionTranscriptPath({
      cliId: 'traex', sessionId: 'bmx-switched', cliSessionId: switchedNative, larkAppId, cwd,
    })).toEqual({ path: daemonSwitched, kind: 'traex', writableTreeRoot: root });
  });

  it('honors bot envUnset for TRAE_HOME by resolving against child HOME/.trae', () => {
    const larkAppId = 'cli_traex_unset';
    const childHome = join(root, 'child-home');
    const nativeSid = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    vi.stubEnv('HOME', childHome);
    registerBot({
      larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
      envUnset: ['TRAE_HOME'],
    });
    sessions.set('bmx-unset', { larkAppId });
    writeTraexRollout(daemonHome, nativeSid);
    const expected = writeTraexRollout(join(childHome, '.trae'), nativeSid);

    expect(resolveSessionTranscriptPath({
      cliId: 'traex', sessionId: 'bmx-unset', cliSessionId: nativeSid, larkAppId, cwd,
    })).toEqual({ path: expected, kind: 'traex', writableTreeRoot: childHome });
  });

  it('refuses daemon-host TraeX lookup for an authoritative remote-runner session', () => {
    const larkAppId = 'cli_traex_remote_runner';
    const nativeSid = '56565656-5656-4565-8565-565656565656';
    registerBot({
      larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
      env: { TRAE_HOME: botHome },
    });
    sessions.set('bmx-remote', { larkAppId, backendType: 'remote-runner' });
    writeTraexRollout(botHome, nativeSid);
    const q = { cliId: 'traex' as const, sessionId: 'bmx-remote', cliSessionId: nativeSid, larkAppId, cwd };

    expect(resolveSessionTranscriptPath(q)).toBeNull();
    sessions.set('bmx-remote', { larkAppId, backendType: 'tmux' });
    expect(resolveSessionTranscriptPath({ ...q, backendType: 'remote-runner' })).toBeNull();

    const remoteDefaultApp = 'cli_traex_remote_default';
    registerBot({
      larkAppId: remoteDefaultApp, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
      backendType: 'remote-runner', env: { TRAE_HOME: botHome },
    });
    expect(resolveSessionTranscriptPath({
      ...q, sessionId: 'bmx-remote-default', larkAppId: remoteDefaultApp,
    })).toBeNull();
  });

  it('prefers an explicitly supplied live launch home over later bot config drift', () => {
    const larkAppId = 'cli_traex_frozen_home';
    const nativeSid = '78787878-7878-4787-8787-787878787878';
    registerBot({
      larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
      env: { TRAE_HOME: botHome },
    });
    sessions.set('bmx-frozen', { larkAppId });
    const expected = writeTraexRollout(daemonHome, nativeSid);
    const currentConfigPath = writeTraexRollout(botHome, nativeSid);
    const q = { cliId: 'traex' as const, sessionId: 'bmx-frozen', cliSessionId: nativeSid, larkAppId, cwd, traeHome: daemonHome };

    expect(resolveSessionTranscriptPath(q)).toEqual({ path: expected, kind: 'traex', writableTreeRoot: root });
    expect(resolveSessionTranscriptPath({ ...q, traeHome: botHome, fresh: true }))
      .toEqual({ path: currentConfigPath, kind: 'traex', writableTreeRoot: root });
  });

  it('rejects an ancestor symlink below a relative derived TRAE_HOME', () => {
    const larkAppId = 'cli_traex_relative_symlink';
    const nativeSid = '90909090-9090-4909-8909-909090909090';
    const outsideHome = join(root, 'outside-home');
    writeTraexRollout(outsideHome, nativeSid);
    mkdirSync(join(cwd, '.trae'), { recursive: true });
    symlinkSync(join(outsideHome, 'cli'), join(cwd, '.trae', 'cli'), 'dir');
    registerBot({
      larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
      env: { TRAE_HOME: '.trae' },
    });
    sessions.set('bmx-relative-symlink', { larkAppId });

    expect(resolveSessionTranscriptPath({
      cliId: 'traex', sessionId: 'bmx-relative-symlink', cliSessionId: nativeSid, larkAppId, cwd,
    })).toBeNull();
    expect(resolveSessionTranscriptPath({
      cliId: 'traex', sessionId: 'bmx-relative-symlink', cliSessionId: nativeSid, larkAppId, cwd,
      traeHome: '.trae', fresh: true,
    })).toBeNull();
  });

  it('keeps a trusted symlinked cwd usable while checking below its real directory', () => {
    const larkAppId = 'cli_traex_symlinked_cwd';
    const nativeSid = '12131415-1617-4818-8919-202122232425';
    const actualCwd = join(root, 'actual-work');
    const aliasCwd = join(root, 'alias-work');
    mkdirSync(actualCwd, { recursive: true });
    symlinkSync(actualCwd, aliasCwd, 'dir');
    const expected = writeTraexRollout(join(actualCwd, '.trae'), nativeSid);
    registerBot({
      larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
      env: { TRAE_HOME: '.trae' },
    });
    sessions.set('bmx-symlinked-cwd', { larkAppId });

    expect(resolveSessionTranscriptPath({
      cliId: 'traex', sessionId: 'bmx-symlinked-cwd', cliSessionId: nativeSid, larkAppId, cwd: aliasCwd,
    })).toEqual({ path: expected, kind: 'traex', writableTreeRoot: actualCwd });
  });

  it('guards bot-owned TRAE_HOME under <botmuxHome>/bots against symlink escapes', () => {
    const larkAppId = 'cli_traex_sandbox_home';
    const botmuxHome = join(root, 'botmux-home');
    const dataDir = join(botmuxHome, 'data');
    const botsDir = join(botmuxHome, 'bots');
    const perBotTrae = join(botsDir, larkAppId, 'trae-home');
    mkdirSync(dataDir, { recursive: true });
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    registerBot({
      larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
      env: { TRAE_HOME: perBotTrae },
    });
    sessions.set('bmx-guarded', { larkAppId });
    sessions.set('bmx-symlink', { larkAppId });

    const regularSid = '12121212-1212-4121-8121-121212121212';
    const regularPath = writeTraexRollout(perBotTrae, regularSid);
    expect(resolveSessionTranscriptPath({
      cliId: 'traex', sessionId: 'bmx-guarded', cliSessionId: regularSid, larkAppId, cwd,
    })).toEqual({ path: regularPath, kind: 'traex', writableTreeRoot: botsDir });

    const linkSid = '34343434-3434-4343-8343-343434343434';
    const outsideTarget = join(root, 'secret.jsonl');
    writeFileSync(outsideTarget, JSON.stringify({ type: 'session_meta', payload: { id: linkSid } }) + '\n');
    const linkDir = join(perBotTrae, 'cli', 'sessions', '2026', '12', '28');
    mkdirSync(linkDir, { recursive: true });
    const linkPath = join(linkDir, `rollout-2026-12-28T10-00-00-${linkSid}.jsonl`);
    symlinkSync(outsideTarget, linkPath);
    writeTraexThreadIndex(perBotTrae, linkSid, linkPath, 'symlinked');

    expect(resolveSessionTranscriptPath({
      cliId: 'traex', sessionId: 'bmx-symlink', cliSessionId: linkSid, larkAppId, cwd,
    })).toBeNull();
  });
});

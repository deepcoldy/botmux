import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabaseSyncNow } from '../src/services/sqlite-compat.js';

// A session launched on a Claude config profile (Session.cliConfigDir) wrote its
// transcript under that profile; usage / insight readers must look there, and
// only for the bot that owns the session.
const sessions = new Map<string, { larkAppId: string; sandbox?: string; cliConfigDir?: string; adoptedFrom?: unknown }>();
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

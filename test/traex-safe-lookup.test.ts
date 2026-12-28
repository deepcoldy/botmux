import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';
import { openDatabaseSyncNow } from '../src/services/sqlite-compat.js';
import { findTraexRolloutBySessionId } from '../src/services/traex-transcript.js';

describe('TraeX agent-writable lookup safety', () => {
  it.skipIf(process.platform === 'win32')('reads an indexed rollout while the safe database has a live WAL', () => {
    const root = mkdtempSync(join(tmpdir(), 'traex-wal-safe-lookup-'));
    const home = join(root, 'trae-home');
    const cliDir = join(home, 'cli');
    const dbPath = join(cliDir, 'state_5.sqlite');
    mkdirSync(cliDir, { recursive: true });
    const db = openDatabaseSyncNow(dbPath);
    expect(db).not.toBeNull();
    try {
      const nativeSid = 'efefefef-efef-4fef-8fef-efefefefefef';
      const day = join(cliDir, 'sessions', '2026', '12', '28');
      mkdirSync(day, { recursive: true });
      const rollout = join(day, `rollout-2026-12-28T10-00-00-${nativeSid}.jsonl`);
      writeFileSync(rollout, '{}\n');
      db!.exec('PRAGMA journal_mode=WAL');
      db!.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)');
      db!.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)').run(nativeSid, rollout);

      expect(findTraexRolloutBySessionId(nativeSid, home, { noFollowRoot: root })).toBe(rollout);
    } finally {
      db?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('returns from a FIFO state DB without blocking the resolver process', () => {
    const root = mkdtempSync(join(tmpdir(), 'traex-fifo-resolver-'));
    try {
      const appId = 'cli_traex_fifo_probe';
      const botmuxHome = join(root, 'botmux-home');
      const dataDir = join(botmuxHome, 'data');
      const traeHome = join(botmuxHome, 'bots', appId, 'trae-home');
      const daemonHome = join(root, 'daemon-home');
      const cwd = join(root, 'work');
      mkdirSync(join(traeHome, 'cli'), { recursive: true });
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(daemonHome, { recursive: true });
      mkdirSync(cwd, { recursive: true });
      const dbPath = join(traeHome, 'cli', 'state_5.sqlite');
      expect(spawnSync('mkfifo', [dbPath], { encoding: 'utf8' }).status).toBe(0);

      const fixture = {
        appId, dataDir, traeHome, daemonHome, cwd,
        nativeSid: 'abababab-abab-4bab-8bab-abababababab',
      };
      const child = spawnSyncTsEvalWithRepoImports(`
        import { registerBot } from './src/bot-registry.js';
        import { resolveSessionTranscriptPath } from './src/services/transcript-resolver.js';
        const f = JSON.parse(process.env.TRAE_FIFO_FIXTURE);
        process.env.TRAE_HOME = f.daemonHome;
        process.env.SESSION_DATA_DIR = f.dataDir;
        registerBot({ larkAppId: f.appId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [], env: { TRAE_HOME: f.traeHome } });
        for (const explicit of [false, true]) {
          console.log('FIFO_BEFORE_RESOLVER_' + explicit);
          const result = resolveSessionTranscriptPath({ cliId: 'traex', sessionId: 'fifo-probe', cliSessionId: f.nativeSid, larkAppId: f.appId, cwd: f.cwd, fresh: true, ...(explicit ? { traeHome: f.traeHome } : {}) });
          console.log('FIFO_AFTER_RESOLVER_' + explicit + '=' + (result === null));
        }
      `, {
        cwd: process.cwd(),
        env: { ...process.env, TRAE_FIFO_FIXTURE: JSON.stringify(fixture) },
        encoding: 'utf8',
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
      });
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(0);
      expect(child.stdout).toContain('FIFO_BEFORE_RESOLVER_false');
      expect(child.stdout).toContain('FIFO_AFTER_RESOLVER_false=true');
      expect(child.stdout).toContain('FIFO_BEFORE_RESOLVER_true');
      expect(child.stdout).toContain('FIFO_AFTER_RESOLVER_true=true');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});

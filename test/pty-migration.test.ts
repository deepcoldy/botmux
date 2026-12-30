import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync, promises as fsPromises } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  migrateLegacyPtyConfigAtStartup,
  migrateLegacyPtyConfigOnDisk,
} from '../src/services/pty-migration.js';
import * as registry from '../src/bot-registry.js';
import * as backendStore from '../src/services/backend-type-store.js';
import { normalizeBackendType, resetLegacyBackendWarningForTests } from '../src/core/backend-type.js';
import { withFileLock } from '../src/utils/file-lock.js';
import { logger } from '../src/utils/logger.js';
import { spawnSyncTsScript } from './helpers/ts-runner.js';

const CLI_PATH = join(__dirname, '..', 'src', 'cli.ts');

let dir: string;
let botsPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pty-mig-'));
  botsPath = join(dir, 'bots.json');
  resetLegacyBackendWarningForTests();
  logger.setSilent(false);
});

afterEach(() => {
  vi.unstubAllEnvs();
  registry.__testOnly_resetBotRegistry();
  resetLegacyBackendWarningForTests();
  logger.setSilent(false);
  rmSync(dir, { recursive: true, force: true });
});

const write = (entries: unknown[]) => writeFileSync(botsPath, JSON.stringify(entries, null, 2));
const read = () => JSON.parse(readFileSync(botsPath, 'utf-8'));

describe('migrateLegacyPtyConfigOnDisk', () => {
  it('migrates legacy pty (case/space tolerant) to hc, preserves origin marker, and backs up once', async () => {
    write([
      { larkAppId: 'cli_legacy', larkAppSecret: 's1', backendType: 'pty', cliId: 'linbo', customField: 123 },
      { larkAppId: 'cli_spaced', larkAppSecret: 's2', backendType: ' PTY ', cliId: 'claude-code' },
      { larkAppId: 'cli_tmux', larkAppSecret: 's3', backendType: 'tmux', cliId: 'codex' },
    ]);

    const { migrated } = await migrateLegacyPtyConfigOnDisk(botsPath);
    expect(migrated).toEqual(['cli_legacy', 'cli_spaced']);

    const entries = read();
    expect(entries[0]).toMatchObject({
      larkAppId: 'cli_legacy',
      backendType: 'hc',
      backendTypeMigratedFrom: 'pty',
      customField: 123,
    });
    expect(entries[1]).toMatchObject({
      larkAppId: 'cli_spaced',
      backendType: 'hc',
      backendTypeMigratedFrom: 'pty',
    });
    expect(entries[2].backendType).toBe('tmux');
    expect(entries[2].backendTypeMigratedFrom).toBeUndefined();

    // Original content preserved in backup with private permissions (on POSIX).
    const bak = `${botsPath}.bak-pty-v1`;
    expect(existsSync(bak)).toBe(true);
    expect(JSON.parse(readFileSync(bak, 'utf-8'))[0].backendType).toBe('pty');
    if (process.platform !== 'win32') {
      expect(statSync(bak).mode & 0o777).toBe(0o600);
    }

    // Registry parser keeps backendType=hc AND backendTypeMigratedFrom='pty'
    // so OSC-CLI bots retain their tmux redirect until explicitly edited.
    const parsed = registry.parseBotConfigsFromText(readFileSync(botsPath, 'utf-8'));
    expect(parsed[0].backendType).toBe('hc');
    expect(parsed[0].backendTypeMigratedFrom).toBe('pty');
    expect(parsed[2].backendType).toBe('tmux');
    expect(parsed[2].backendTypeMigratedFrom).toBeUndefined();
  });

  it('is idempotent: second run migrates nothing and leaves file untouched', async () => {
    write([{ larkAppId: 'cli_a', larkAppSecret: 's', backendType: 'pty' }]);
    await migrateLegacyPtyConfigOnDisk(botsPath);
    const afterFirst = readFileSync(botsPath, 'utf-8');
    const second = await migrateLegacyPtyConfigOnDisk(botsPath);
    expect(second).toEqual({ migrated: [] });
    expect(readFileSync(botsPath, 'utf-8')).toBe(afterFirst);
  });

  it('does not touch bots.json or create a backup when no legacy pty entries exist', async () => {
    write([
      { larkAppId: 'cli_a', larkAppSecret: 's', backendType: 'hc' },
      { larkAppId: 'cli_b', larkAppSecret: 's' },
    ]);
    const res = await migrateLegacyPtyConfigOnDisk(botsPath);
    expect(res).toEqual({ migrated: [] });
    expect(existsSync(`${botsPath}.bak-pty-v1`)).toBe(false);
  });

  it('rebuilds a corrupt/truncated canonical backup as a valid 0600 copy without keeping a secret-bearing quarantine', async () => {
    write([{ larkAppId: 'cli_a', larkAppSecret: 's', backendType: 'pty' }]);
    const bak = `${botsPath}.bak-pty-v1`;
    // A half-written backup from an interrupted copy / ENOSPC.
    writeFileSync(bak, '[{"larkAppId":"cli_a","backendType":"pty","PARTIAL');
    chmodSync(bak, 0o644);

    const res = await migrateLegacyPtyConfigOnDisk(botsPath);
    expect(res.migrated).toEqual(['cli_a']);

    // The canonical backup is now a usable, private rollback copy.
    const restored = JSON.parse(readFileSync(bak, 'utf-8'));
    expect(Array.isArray(restored)).toBe(true);
    expect(restored[0].backendType).toBe('pty');
    expect(statSync(bak).mode & 0o777).toBe(0o600);
    const names = readdirSync(dir);
    // No broad-permission corrupt quarantine and no temp leftovers.
    expect(names.some((n) => n.includes('.corrupt-'))).toBe(false);
    expect(names.filter((n) => n.includes('.tmp-'))).toEqual([]);
  });

  it('sweeps a world-readable stale .tmp backup fragment left by a crashed run', async () => {
    write([{ larkAppId: 'cli_a', larkAppSecret: 's', backendType: 'pty' }]);
    const bak = `${botsPath}.bak-pty-v1`;
    const stale = `${bak}.tmp-deadbeef`;
    writeFileSync(stale, '[{"larkAppSecret":"LEAK"}]', { mode: 0o644 });
    chmodSync(stale, 0o644);

    await migrateLegacyPtyConfigOnDisk(botsPath);
    expect(existsSync(stale)).toBe(false);
    expect(readdirSync(dir).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });

  it('tightens a valid but world-readable existing backup to 0600', async () => {
    write([{ larkAppId: 'cli_a', larkAppSecret: 's', backendType: 'pty' }]);
    const bak = `${botsPath}.bak-pty-v1`;
    writeFileSync(bak, JSON.stringify([{ larkAppId: 'cli_a', backendType: 'pty' }]));
    chmodSync(bak, 0o644);

    await migrateLegacyPtyConfigOnDisk(botsPath);
    expect(statSync(bak).mode & 0o777).toBe(0o600);
  });

  it('fails closed (does not rewrite bots.json) when the existing backup cannot be chmoded to 0600', async () => {
    write([{ larkAppId: 'cli_a', larkAppSecret: 's', backendType: 'pty' }]);
    const bak = `${botsPath}.bak-pty-v1`;
    writeFileSync(bak, JSON.stringify([{ larkAppId: 'cli_a', backendType: 'pty' }]));
    chmodSync(bak, 0o644);
    // `promises` from node:fs is the same singleton object the migration calls.
    const chmodSpy = vi.spyOn(fsPromises, 'chmod').mockRejectedValueOnce(
      Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }),
    );
    try {
      const res = await migrateLegacyPtyConfigOnDisk(botsPath);
      // The chmod failure aborts before the atomic config write.
      expect(res.migrated).toEqual([]);
      expect(JSON.parse(readFileSync(botsPath, 'utf-8'))[0].backendType).toBe('pty');
    } finally {
      chmodSpy.mockRestore();
    }
  });

  it('never publishes a non-0600 backup when the source config is group/world readable', async () => {
    write([{ larkAppId: 'cli_a', larkAppSecret: 's', backendType: 'pty' }]);
    chmodSync(botsPath, 0o644);
    await migrateLegacyPtyConfigOnDisk(botsPath);
    expect(statSync(`${botsPath}.bak-pty-v1`).mode & 0o777).toBe(0o600);
  });

  it('creates the temp backup at 0600 before the first chmod entry (pins the copyFile→chmod regression)', async () => {
    write([{ larkAppId: 'cli_a', larkAppSecret: 's', backendType: 'pty' }]);
    chmodSync(botsPath, 0o644); // broad source: copyFile-then-chmod would expose a broad temp
    const realChmod = fsPromises.chmod.bind(fsPromises);
    const chmodSpy = vi.spyOn(fsPromises, 'chmod').mockImplementation(async (path: any, mode: any) => {
      if (typeof path === 'string' && path.includes('.tmp-')) {
        // At the first chmod entry the temp must already be 0600 from creation.
        expect(statSync(path).mode & 0o777).toBe(0o600);
      }
      return realChmod(path, mode);
    });
    try {
      const res = await migrateLegacyPtyConfigOnDisk(botsPath);
      expect(res.migrated).toEqual(['cli_a']);
    } finally {
      chmodSpy.mockRestore();
    }
  });

  it('fails closed when readdir enumeration is denied, leaves the stale temp, and recovers on retry', async () => {
    write([{ larkAppId: 'cli_a', larkAppSecret: 's', backendType: 'pty' }]);
    const bak = `${botsPath}.bak-pty-v1`;
    const stale = `${bak}.tmp-deadbeef`;
    writeFileSync(stale, '[{"larkAppSecret":"LEAK"}]', { mode: 0o644 });
    chmodSync(stale, 0o644);

    const realReaddir = fsPromises.readdir.bind(fsPromises);
    let deny = true;
    const readdirSpy = vi.spyOn(fsPromises, 'readdir').mockImplementation(async (path: any, ...args: any[]) => {
      if (deny && typeof path === 'string' && path === dir) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return realReaddir(path, ...args) as any;
    });
    try {
      const first = await migrateLegacyPtyConfigOnDisk(botsPath);
      expect(first.migrated).toEqual([]); // fail closed: no config rewrite
      expect(JSON.parse(readFileSync(botsPath, 'utf-8'))[0].backendType).toBe('pty');
      expect(existsSync(stale)).toBe(true); // not deleted while enumeration failed
      deny = false;
      const retry = await migrateLegacyPtyConfigOnDisk(botsPath);
      expect(retry.migrated).toEqual(['cli_a']);
      expect(existsSync(stale)).toBe(false); // recovered run sweeps the fragment
      expect(statSync(bak).mode & 0o777).toBe(0o600);
    } finally {
      readdirSpy.mockRestore();
    }
  });

  it('secures the canonical backup before readdir enumeration fails (combined 0644 canonical + stale tmp)', async () => {
    write([{ larkAppId: 'cli_a', larkAppSecret: 's', backendType: 'pty' }]);
    const bak = `${botsPath}.bak-pty-v1`;
    writeFileSync(bak, JSON.stringify([{ larkAppId: 'original-first', secret: 'original-secret' }]));
    chmodSync(bak, 0o644);
    const stale = `${bak}.tmp-deadbeef`;
    writeFileSync(stale, '[{"larkAppSecret":"LEAK"}]', { mode: 0o644 });
    chmodSync(stale, 0o644);

    const realReaddir = fsPromises.readdir.bind(fsPromises);
    const readdirSpy = vi.spyOn(fsPromises, 'readdir').mockImplementation(async (path: any, ...args: any[]) => {
      if (typeof path === 'string' && path === dir) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      return realReaddir(path, ...args) as any;
    });
    try {
      const res = await migrateLegacyPtyConfigOnDisk(botsPath);
      expect(res.migrated).toEqual([]); // enumeration failure aborts the migration
      // The known canonical copy was tightened BEFORE the failing enumeration.
      expect(statSync(bak).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(bak, 'utf-8'))[0].larkAppId).toBe('original-first');
      // The undiscoverable stale fragment is not deleted and stays as-is.
      expect(existsSync(stale)).toBe(true);
      expect(statSync(stale).mode & 0o777).toBe(0o644);
    } finally {
      readdirSpy.mockRestore();
    }
  });

  it('still sweeps stale tmp when canonical chmod fails (two-phase error aggregation)', async () => {
    write([{ larkAppId: 'cli_a', larkAppSecret: 's', backendType: 'pty' }]);
    const bak = `${botsPath}.bak-pty-v1`;
    writeFileSync(bak, JSON.stringify([{ larkAppId: 'original-first', secret: 'original-secret' }]));
    chmodSync(bak, 0o644);
    const stale = `${bak}.tmp-deadbeef`;
    writeFileSync(stale, '[{"larkAppSecret":"LEAK"}]', { mode: 0o644 });
    chmodSync(stale, 0o644);

    const realChmod = fsPromises.chmod.bind(fsPromises);
    const chmodSpy = vi.spyOn(fsPromises, 'chmod').mockImplementation(async (path: any, mode: any) => {
      if (path === bak) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      return realChmod(path, mode);
    });
    try {
      const first = await migrateLegacyPtyConfigOnDisk(botsPath);
      expect(first.migrated).toEqual([]); // canonical hardening failure aborts
      expect(JSON.parse(readFileSync(botsPath, 'utf-8'))[0].backendType).toBe('pty');
      // The independent sweep phase still ran and removed the broad stale fragment.
      expect(existsSync(stale)).toBe(false);
    } finally {
      chmodSpy.mockRestore();
    }

    // Recovery: chmod works again → canonical tightened, valid backup kept, migration proceeds.
    const retry = await migrateLegacyPtyConfigOnDisk(botsPath);
    expect(retry.migrated).toEqual(['cli_a']);
    expect(statSync(bak).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(bak, 'utf-8'))[0].larkAppId).toBe('original-first');
  });

  it('preserves a valid first-version backup when reading it fails with EACCES (never overwrites)', async () => {
    write([{ larkAppId: 'cli_a', larkAppSecret: 's', backendType: 'pty' }]);
    const bak = `${botsPath}.bak-pty-v1`;
    writeFileSync(bak, JSON.stringify([{ larkAppId: 'original-first', secret: 'original-secret' }]));
    const realReadFile = fsPromises.readFile.bind(fsPromises);
    const readSpy = vi.spyOn(fsPromises, 'readFile').mockImplementation(async (path: any, ...args: any[]) => {
      if (path === bak) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return realReadFile(path, ...args) as any;
    });
    try {
      const res = await migrateLegacyPtyConfigOnDisk(botsPath);
      expect(res.migrated).toEqual([]); // read error aborts before replacement
      const kept = JSON.parse(readFileSync(bak, 'utf-8'));
      expect(kept[0].larkAppId).toBe('original-first');
      expect(kept[0].secret).toBe('original-secret');
      // Source config untouched too.
      expect(JSON.parse(readFileSync(botsPath, 'utf-8'))[0].backendType).toBe('pty');
    } finally {
      readSpy.mockRestore();
    }
  });

  it('tightens a corrupt 0644 backup before replacement, so ENOSPC on temp write leaves it 0600', async () => {
    write([{ larkAppId: 'cli_a', larkAppSecret: 's', backendType: 'pty' }]);
    const bak = `${botsPath}.bak-pty-v1`;
    writeFileSync(bak, '[{"larkAppId":"truncated"');
    chmodSync(bak, 0o644);
    const realWriteFile = fsPromises.writeFile.bind(fsPromises);
    const writeSpy = vi.spyOn(fsPromises, 'writeFile').mockImplementation(async (path: any, ...args: any[]) => {
      if (typeof path === 'string' && path.includes('.tmp-')) {
        throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
      }
      return realWriteFile(path, ...args) as any;
    });
    try {
      const res = await migrateLegacyPtyConfigOnDisk(botsPath);
      expect(res.migrated).toEqual([]);
      expect(JSON.parse(readFileSync(botsPath, 'utf-8'))[0].backendType).toBe('pty');
      // The pre-replacement strict chmod already locked the old corrupt copy.
      expect(statSync(bak).mode & 0o777).toBe(0o600);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('fails closed when stat of the backup is denied (does not treat it as absent)', async () => {
    write([{ larkAppId: 'cli_a', larkAppSecret: 's', backendType: 'pty' }]);
    const bak = `${botsPath}.bak-pty-v1`;
    writeFileSync(bak, JSON.stringify([{ larkAppId: 'original-first' }]));
    const realStat = fsPromises.stat.bind(fsPromises);
    const statSpy = vi.spyOn(fsPromises, 'stat').mockImplementation(async (path: any, ...args: any[]) => {
      if (path === bak) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return realStat(path, ...args) as any;
    });
    try {
      const res = await migrateLegacyPtyConfigOnDisk(botsPath);
      expect(res.migrated).toEqual([]);
      expect(readFileSync(bak, 'utf-8')).toContain('original-first');
    } finally {
      statSpy.mockRestore();
    }
  });

  it('never throws on malformed or non-array json', async () => {
    writeFileSync(botsPath, '{bad json');
    expect(await migrateLegacyPtyConfigOnDisk(botsPath)).toEqual({ migrated: [] });
    writeFileSync(botsPath, JSON.stringify({ not: 'an array' }));
    expect(await migrateLegacyPtyConfigOnDisk(botsPath)).toEqual({ migrated: [] });
  });

  it('writes the backup only once (first migration wins)', async () => {
    write([{ larkAppId: 'cli_a', larkAppSecret: 's', backendType: 'pty' }]);
    await migrateLegacyPtyConfigOnDisk(botsPath);
    const bakContent = readFileSync(`${botsPath}.bak-pty-v1`, 'utf-8');

    const entries = read();
    entries.push({ larkAppId: 'cli_late', larkAppSecret: 's', backendType: 'pty' });
    write(entries);
    const res = await migrateLegacyPtyConfigOnDisk(botsPath);
    expect(res.migrated).toEqual(['cli_late']);
    expect(readFileSync(`${botsPath}.bak-pty-v1`, 'utf-8')).toBe(bakContent);
  });

  it('clears persisted backendTypeMigratedFrom when an operator explicitly updates backendType', async () => {
    write([{ larkAppId: 'cli_a', larkAppSecret: 's', backendType: 'pty', cliId: 'claude-code', allowedUsers: ['ou_owner'] }]);
    await migrateLegacyPtyConfigOnDisk(botsPath);
    vi.stubEnv('BOTS_CONFIG', botsPath);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(dir, 'global-config.json'));
    registry.__testOnly_resetBotRegistry();
    registry.loadBotConfigs().forEach((c: any) => registry.registerBot(c));

    expect(registry.getBot('cli_a').config.backendTypeMigratedFrom).toBe('pty');
    const updated = await backendStore.updateBotBackendType('cli_a', 'hc');
    expect(updated).toMatchObject({ ok: true, backendType: 'hc' });
    expect(read()[0].backendTypeMigratedFrom).toBeUndefined();
    expect(registry.getBot('cli_a').config.backendTypeMigratedFrom).toBeUndefined();
  });

  it('retries in the background when bots.json lock is busy at startup', async () => {
    write([{ larkAppId: 'cli_a', larkAppSecret: 's', backendType: 'pty' }]);
    vi.stubEnv('BOTS_CONFIG', botsPath);
    const scheduled: Array<{ fn: () => void; ms: number }> = [];

    await withFileLock(botsPath, async () => {
      await migrateLegacyPtyConfigAtStartup({
        retryDelaysMs: [100],
        schedule: (fn, ms) => { scheduled.push({ fn, ms }); },
        lockOpts: { maxWaitMs: 20 },
      });
    });

    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].ms).toBe(100);
    expect(read()[0].backendType).toBe('pty');

    // The timer callback starts the retry without awaiting its file I/O.
    scheduled[0].fn();
    await vi.waitFor(() => {
      expect(read()[0]).toMatchObject({ backendType: 'hc', backendTypeMigratedFrom: 'pty' });
      expect(existsSync(`${botsPath}.lock`)).toBe(false);
    }, { timeout: 3_000, interval: 20 });
    // No post-retry schedule count here: the retry is fire-and-forget and the
    // wait above only covers disk state + lock unlink, not the attempt's
    // final settle (handle close). The single startup schedule is asserted
    // above, and a successful attempt short-circuits before scheduling again.
  });
});

describe('legacy pty CLI warning hygiene & .env import normalization', () => {
  it('suppresses legacy pty warning when logger is silent (quiet CLI mode) and emits once when non-silent', () => {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);

    try {
      logger.setSilent(true);
      expect(normalizeBackendType('pty')).toBe('hc');
      expect(writes).toEqual([]);

      // Switching back to non-silent (daemon mode) still emits the once-per-process notice.
      logger.setSilent(false);
      expect(normalizeBackendType('pty')).toBe('hc');
      expect(writes.some(line => line.includes('backendType/BACKEND_TYPE=pty'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not pollute stderr on quiet CLI commands even with BACKEND_TYPE=pty and legacy bots.json', () => {
    const home = mkdtempSync(join(tmpdir(), 'pty-cli-quiet-'));
    const cfgDir = join(home, '.botmux');
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      join(cfgDir, 'bots.json'),
      JSON.stringify([{ larkAppId: 'cli_legacy', larkAppSecret: 'secret', backendType: 'pty', cliId: 'claude-code' }]),
    );
    try {
      const res = spawnSyncTsScript(CLI_PATH, ['bots', 'list', '--json'], {
        cwd: join(__dirname, '..'),
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          BACKEND_TYPE: 'pty',
          BOTS_CONFIG: join(cfgDir, 'bots.json'),
          SESSION_DATA_DIR: join(cfgDir, 'data'),
          DEBUG: '',
        },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(String(res.stderr ?? '')).not.toContain('backendType/BACKEND_TYPE=pty');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);

  it('normalizes BACKEND_TYPE=pty to hc when importing legacy .env into bots.json', () => {
    const home = mkdtempSync(join(tmpdir(), 'pty-dotenv-import-'));
    const cfgDir = join(home, '.botmux');
    const stubBin = join(home, 'stub-bin');
    mkdirSync(cfgDir, { recursive: true });
    mkdirSync(stubBin, { recursive: true });
    const fakeClaude = join(stubBin, 'claude');
    writeFileSync(fakeClaude, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(
      join(cfgDir, '.env'),
      [
        'LARK_APP_ID=cli_from_env',
        'LARK_APP_SECRET=sec_from_env',
        'BACKEND_TYPE=pty',
        'CLI_ID=claude-code',
      ].join('\n') + '\n',
    );
    try {
      const res = spawnSyncTsScript(
        CLI_PATH,
        ['setup', 'add', '--local', '--name', 'second-bot', '--cli-path', fakeClaude, '--json'],
        {
          cwd: join(__dirname, '..'),
          env: {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            PATH: `${stubBin}:${process.env.PATH ?? ''}`,
            SESSION_DATA_DIR: join(cfgDir, 'data'),
            DEBUG: '',
          },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      expect(res.status, `stderr=${String(res.stderr)} stdout=${String(res.stdout)}`).toBe(0);
      const written = JSON.parse(readFileSync(join(cfgDir, 'bots.json'), 'utf-8'));
      const imported = written.find((b: any) => b.larkAppId === 'cli_from_env');
      expect(imported).toBeDefined();
      expect(imported.backendType).toBe('hc');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
});

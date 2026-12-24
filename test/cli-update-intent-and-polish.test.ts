import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseLogsLinesArg } from '../src/cli/arg-utils.js';
import {
  commitRestartIntentAttemptTo,
  consumeRestartIntentTo,
  writeRestartAttemptIntentTo,
  writeRestartIntentTo,
} from '../src/services/restart-intent-store.js';
import { sendRestartReportIfPending } from '../src/core/restart-report.js';
import { spawnSyncTsScript } from './helpers/ts-runner.js';

const PROJECT_ROOT = join(__dirname, '..');
const CLI_PATH = join(PROJECT_ROOT, 'src', 'cli.ts');

describe('parseLogsLinesArg', () => {
  it('returns default when --lines is omitted', () => {
    expect(parseLogsLinesArg([])).toEqual({ ok: true, lines: '50' });
    expect(parseLogsLinesArg(['--no-follow'])).toEqual({ ok: true, lines: '50' });
  });

  it('accepts --lines <N> and --lines=<N> positive integers', () => {
    expect(parseLogsLinesArg(['--lines', '100'])).toEqual({ ok: true, lines: '100' });
    expect(parseLogsLinesArg(['--lines=100'])).toEqual({ ok: true, lines: '100' });
    expect(parseLogsLinesArg(['--lines=050', '--no-follow'])).toEqual({ ok: true, lines: '50' });
  });

  it('rejects missing values, flags following --lines, duplicates, and non-positive integers', () => {
    for (const bad of [
      ['--lines'],
      ['--lines', '--no-follow'],
      ['--lines='],
      ['--lines', '0'],
      ['--lines=0'],
      ['--lines', '-5'],
      ['--lines=-5'],
      ['--lines', 'abc'],
      ['--lines=1.5'],
      ['--lines', '10', '--lines', '20'],
      ['--lines=10', '--lines=20'],
    ]) {
      const res = parseLogsLinesArg(bad);
      expect(res.ok, `expected rejection for ${JSON.stringify(bad)}`).toBe(false);
    }
  });
});

describe('CLI logs --lines validation & help layout', () => {
  function runCli(args: string[], home: string) {
    const res = spawnSyncTsScript(CLI_PATH, args, {
      cwd: PROJECT_ROOT,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        SESSION_DATA_DIR: join(home, '.botmux', 'data'),
        BOTS_CONFIG: join(home, '.botmux', 'bots.json'),
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return {
      status: res.status,
      stdout: String(res.stdout ?? ''),
      stderr: String(res.stderr ?? ''),
    };
  }

  it('rejects `botmux logs --lines --no-follow` instead of passing --no-follow to tail', () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-logs-bad-'));
    try {
      const res = runCli(['logs', '--lines', '--no-follow'], home);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('--lines');
      expect(res.stderr).not.toContain('tail:');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);

  it('supports `botmux logs --lines=2 --no-follow` against real log files', () => {
    if (process.platform === 'win32') return;
    const home = mkdtempSync(join(tmpdir(), 'botmux-logs-eq-'));
    const logDir = join(home, '.botmux', 'logs');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(home, '.botmux', 'bots.json'), JSON.stringify([{ larkAppId: 'cli_a', larkAppSecret: 's' }]));
    writeFileSync(join(logDir, 'daemon-0-out.log'), 'line-1\nline-2\nline-3\nline-4\n');
    try {
      const res = runCli(['logs', '--lines=2', '--no-follow'], home);
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain('line-3');
      expect(res.stdout).toContain('line-4');
      expect(res.stdout).not.toContain('line-1');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);

  it('keeps `lang` options directly under `lang [zh|en]` before `session-tmp` and documents `--restart`', () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-help-layout-'));
    try {
      const help = runCli(['--help'], home);
      expect(help.status).toBe(0);
      const langIdx = help.stdout.indexOf('lang [zh|en]');
      const botOptIdx = help.stdout.indexOf('--bot N         仅改 bots.json 中第 N 个 bot 的 lang');
      const unsetOptIdx = help.stdout.indexOf('--unset         清除（global 或 --bot N 配合）');
      const sessionTmpIdx = help.stdout.indexOf('session-tmp status');
      expect(langIdx).toBeGreaterThan(-1);
      expect(botOptIdx).toBeGreaterThan(langIdx);
      expect(unsetOptIdx).toBeGreaterThan(botOptIdx);
      expect(sessionTmpIdx).toBeGreaterThan(unsetOptIdx);
      expect(help.stdout).toContain('--restart');

      const updHelp = runCli(['update', 'help'], home);
      expect(updHelp.status).toBe(0);
      expect(updHelp.stdout).toContain('--restart');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('CLI update restart-intent handoff & source contracts', () => {
  it('preserves staged update intent through cmdRestart prepare/commit to sendRestartReportIfPending', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-update-intent-'));
    const prevDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = dir;
    try {
      const t0 = Date.parse('2026-07-01T10:00:00.000Z');
      // 1) `botmux update` stages an `update` restart intent.
      writeRestartIntentTo(dir, {
        kind: 'update',
        oldVersion: '3.27.0',
        newVersion: '3.28.0',
        at: new Date(t0).toISOString(),
      });
      // 2) `botmux restart` consumes the staged intent and prepares/commits the restart attempt.
      const staged = consumeRestartIntentTo(dir, t0 + 1_000);
      expect(staged).toMatchObject({ kind: 'update', oldVersion: '3.27.0', newVersion: '3.28.0' });
      writeRestartAttemptIntentTo(
        dir,
        staged ?? { kind: 'manual', at: new Date(t0 + 1_000).toISOString() },
        t0 + 1_000,
        'attempt-update-1',
      );
      expect(commitRestartIntentAttemptTo(dir, 'attempt-update-1')).toBe(true);

      // 3) Next daemon startup claims the committed update intent and sends the update card.
      const sent: string[] = [];
      await sendRestartReportIfPending({
        primaryLarkAppId: 'cli_primary',
        ownerOpenId: 'ou_owner',
        dashboardUrl: 'http://127.0.0.1:7891/?t=x',
        sendCard: async (_openId, card) => { sent.push(card); },
        now: t0 + 5_000,
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain('3.27.0');
      expect(sent[0]).toContain('3.28.0');
      expect(sent[0]).toContain('已更新并重启');
    } finally {
      if (prevDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('guards cli.ts source contracts: single legacy pm2 warning in cmdStatus, lock + restart intent in all 3 upgrade paths', () => {
    const cliSrc = readFileSync(CLI_PATH, 'utf-8');

    // cmdStatus calls warnIfLegacyBotmuxAlive() exactly once.
    const statusStart = cliSrc.indexOf('async function cmdStatus(): Promise<void> {');
    const statusEnd = cliSrc.indexOf('async function printTmuxStatusAdvice(): Promise<void> {', statusStart);
    expect(statusStart).toBeGreaterThan(-1);
    expect(statusEnd).toBeGreaterThan(statusStart);
    const statusBody = cliSrc.slice(statusStart, statusEnd);
    const statusWarnCalls = statusBody.match(/warnIfLegacyBotmuxAlive\(\)/g) ?? [];
    expect(statusWarnCalls).toHaveLength(1);

    // cmdUpgrade + cmdUpgradeLocalDev hold globalInstallUpdateLockTarget() and stage update intent in all 3 paths.
    const upgradeStart = cliSrc.indexOf('async function cmdUpgrade(args: string[] = []): Promise<void> {');
    const upgradeEnd = cliSrc.indexOf('async function callDashboardEndpoint(', upgradeStart);
    expect(upgradeStart).toBeGreaterThan(-1);
    expect(upgradeEnd).toBeGreaterThan(upgradeStart);
    const upgradeBody = cliSrc.slice(upgradeStart, upgradeEnd);
    expect((upgradeBody.match(/globalInstallUpdateLockTarget\(\)/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect((upgradeBody.match(/stageUpdateRestartIntent\(/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });
});

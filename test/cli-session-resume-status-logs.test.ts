import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCdArgs } from '../src/core/working-dir.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { spawnTsScript } from './helpers/ts-runner.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(TEST_DIR, '..', 'src', 'cli.ts');
const APP_ID = 'cli_pr4_session_test';

const tempDirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createHermeticHome(): { home: string; configDir: string; dataDir: string; logDir: string; env: NodeJS.ProcessEnv } {
  const home = mkdtempSync(join(tmpdir(), 'botmux-pr4-cli-'));
  tempDirs.push(home);
  const configDir = join(home, '.botmux');
  const dataDir = join(configDir, 'data');
  const logDir = join(configDir, 'logs');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });

  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      !key.startsWith('BOTMUX_') && !['BOTMUX', 'BOTS_CONFIG', 'SESSION_DATA_DIR', 'LARK_APP_ID', 'LARK_APP_SECRET'].includes(key),
    ),
  );
  const env: NodeJS.ProcessEnv = {
    ...inherited,
    HOME: home,
    USERPROFILE: home,
    SESSION_DATA_DIR: dataDir,
    BOTS_CONFIG: join(configDir, 'bots.json'),
  };
  return { home, configDir, dataDir, logDir, env };
}

function runCli(env: NodeJS.ProcessEnv, args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawnTsScript(CLI_PATH, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr!.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', status => resolve({ status, stdout, stderr }));
  });
}

describe('parseCdArgs', () => {
  it('defaults to autoCreate=false and preserves spaces', () => {
    expect(parseCdArgs('/tmp/my workspace/project')).toEqual({
      targetPath: '/tmp/my workspace/project',
      autoCreate: false,
    });
  });

  it('parses leading and trailing --create / -p flags', () => {
    expect(parseCdArgs('--create /tmp/a b')).toEqual({ targetPath: '/tmp/a b', autoCreate: true });
    expect(parseCdArgs('-p /tmp/a b')).toEqual({ targetPath: '/tmp/a b', autoCreate: true });
    expect(parseCdArgs('/tmp/a b --create')).toEqual({ targetPath: '/tmp/a b', autoCreate: true });
    expect(parseCdArgs('/tmp/a b -p')).toEqual({ targetPath: '/tmp/a b', autoCreate: true });
  });

  it('returns empty targetPath when only a flag is provided', () => {
    expect(parseCdArgs('--create')).toEqual({ targetPath: '', autoCreate: true });
    expect(parseCdArgs('-p')).toEqual({ targetPath: '', autoCreate: true });
    expect(parseCdArgs('   ')).toEqual({ targetPath: '', autoCreate: false });
  });
});

describe('botmux list --closed / --all, dormant labels & missing workingDir', () => {
  it('supports --closed, --all, dormant labels, and missing-dir across --plain and --json', async () => {
    const { home, dataDir, env } = createHermeticHome();
    const existingDir = join(home, 'existing-repo');
    const missingDir = join(home, 'gone-repo');
    mkdirSync(existingDir, { recursive: true });

    const activeOnlineId = 'aaaa1111-0000-0000-0000-000000000001';
    const activeDormantId = 'bbbb2222-0000-0000-0000-000000000002';
    const closedSessionId = 'cccc3333-0000-0000-0000-000000000003';

    seedPersistedSessionRows(dataDir, APP_ID, {
      [activeOnlineId]: {
        sessionId: activeOnlineId,
        larkAppId: APP_ID,
        chatId: 'oc_pr4',
        rootMessageId: 'om_1',
        title: 'online-work',
        status: 'active',
        createdAt: '2026-12-20T01:00:00.000Z',
        workingDir: existingDir,
        cliId: 'claude-code',
        backendType: 'tmux',
        pid: process.pid,
      },
      [activeDormantId]: {
        sessionId: activeDormantId,
        larkAppId: APP_ID,
        chatId: 'oc_pr4',
        rootMessageId: 'om_2',
        title: 'suspended-work',
        status: 'active',
        suspendedColdResume: true,
        createdAt: '2026-12-20T02:00:00.000Z',
        workingDir: missingDir,
        cliId: 'claude-code',
        backendType: 'tmux',
      },
      [closedSessionId]: {
        sessionId: closedSessionId,
        larkAppId: APP_ID,
        chatId: 'oc_pr4',
        rootMessageId: 'om_3',
        title: 'closed-work',
        status: 'closed',
        createdAt: '2026-12-20T00:30:00.000Z',
        closedAt: '2026-12-20T03:00:00.000Z',
        workingDir: missingDir,
        cliId: 'codex',
        backendType: 'tmux',
      },
    });

    // Default active list (--plain)
    const activePlain = await runCli(env, ['list', '--plain']);
    expect(activePlain.status, activePlain.stderr).toBe(0);
    expect(activePlain.stdout).toContain('online-work');
    expect(activePlain.stdout).toContain('suspended-work');
    expect(activePlain.stdout).not.toContain('closed-work');
    expect(activePlain.stdout).toContain('dormant');
    expect(activePlain.stdout).toContain('(dormant)');
    expect(activePlain.stdout).toContain('[missing-dir]');
    expect(activePlain.stdout).toContain('含 1 个休眠');

    // Closed-only list (--closed --plain)
    const closedPlain = await runCli(env, ['list', '--closed', '--plain']);
    expect(closedPlain.status, closedPlain.stderr).toBe(0);
    expect(closedPlain.stdout).toContain('closed-work');
    expect(closedPlain.stdout).toContain('cccc3333');
    expect(closedPlain.stdout).toContain('closed');
    expect(closedPlain.stdout).toContain('[missing-dir]');
    expect(closedPlain.stdout).toContain('botmux resume');
    expect(closedPlain.stdout).not.toContain('online-work');
    expect(closedPlain.stdout).not.toContain('suspended-work');

    // Combined list (--all --plain)
    const allPlain = await runCli(env, ['list', '--all', '--plain']);
    expect(allPlain.status, allPlain.stderr).toBe(0);
    expect(allPlain.stdout).toContain('online-work');
    expect(allPlain.stdout).toContain('suspended-work');
    expect(allPlain.stdout).toContain('closed-work');
    expect(allPlain.stdout).toContain('2 个活跃，含 1 个休眠，1 个已关闭');

    // JSON outputs: default, --closed, --all
    const activeJson = await runCli(env, ['list', '--json']);
    expect(activeJson.status, activeJson.stderr).toBe(0);
    const activeParsed = JSON.parse(activeJson.stdout);
    expect(activeParsed.sessions).toHaveLength(2);
    const onlineRow = activeParsed.sessions.find((s: any) => s.sessionId === activeOnlineId);
    const dormantRow = activeParsed.sessions.find((s: any) => s.sessionId === activeDormantId);
    expect(onlineRow.displayStatus).toBe('online');
    expect(onlineRow.dormant).toBeUndefined();
    expect(onlineRow.missingDir).toBeUndefined();
    expect(dormantRow.displayStatus).toBe('dormant');
    expect(dormantRow.dormant).toBe(true);
    expect(dormantRow.missingDir).toBe(true);

    const closedJson = await runCli(env, ['list', '--closed', '--json']);
    expect(closedJson.status, closedJson.stderr).toBe(0);
    const closedParsed = JSON.parse(closedJson.stdout);
    expect(closedParsed.sessions).toHaveLength(1);
    expect(closedParsed.sessions[0].sessionId).toBe(closedSessionId);
    expect(closedParsed.sessions[0].displayStatus).toBe('closed');
    expect(closedParsed.sessions[0].missingDir).toBe(true);

    const allJson = await runCli(env, ['list', '--all', '--json']);
    expect(allJson.status, allJson.stderr).toBe(0);
    const allParsed = JSON.parse(allJson.stdout);
    expect(allParsed.sessions).toHaveLength(3);
  }, 60_000);

  it('prints an empty closed-session notice when no closed sessions exist', async () => {
    const { dataDir, env } = createHermeticHome();
    seedPersistedSessionRows(dataDir, APP_ID, {});
    const res = await runCli(env, ['list', '--closed', '--plain']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('没有已关闭会话');
  }, 30_000);
});

describe('botmux resume — helpful guidance for active/suspended sessions', () => {
  it('explains auto-wake when target matches a suspended active session (even with zero closed sessions)', async () => {
    const { home, dataDir, env } = createHermeticHome();
    const suspendedId = 'dddd4444-0000-0000-0000-000000000004';
    seedPersistedSessionRows(dataDir, APP_ID, {
      [suspendedId]: {
        sessionId: suspendedId,
        larkAppId: APP_ID,
        chatId: 'oc_pr4',
        rootMessageId: 'om_4',
        title: 'suspended-topic',
        status: 'active',
        suspendedColdResume: true,
        createdAt: '2026-12-20T02:00:00.000Z',
        workingDir: home,
        cliId: 'claude-code',
        backendType: 'tmux',
      },
    });

    const res = await runCli(env, ['resume', 'dddd4444']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('休眠/挂起');
    expect(res.stderr).toContain('自动');
    expect(res.stderr).not.toContain('未找到匹配');
    expect(res.stderr).not.toContain('没有已关闭的会话可恢复');
  }, 30_000);

  it('explains that an online active session needs no resume', async () => {
    const { home, dataDir, env } = createHermeticHome();
    const onlineId = 'eeee5555-0000-0000-0000-000000000005';
    seedPersistedSessionRows(dataDir, APP_ID, {
      [onlineId]: {
        sessionId: onlineId,
        larkAppId: APP_ID,
        chatId: 'oc_pr4',
        rootMessageId: 'om_5',
        title: 'live-topic',
        status: 'active',
        createdAt: '2026-12-20T02:00:00.000Z',
        workingDir: home,
        cliId: 'claude-code',
        backendType: 'tmux',
        pid: process.pid,
      },
    });

    const res = await runCli(env, ['resume', 'eeee5555']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('活跃状态');
    expect(res.stderr).toContain('无需运行 botmux resume');
    expect(res.stderr).not.toContain('未找到匹配');
  }, 30_000);

  it('resumes a closed session discovered via list --closed through daemon IPC', async () => {
    const { home, configDir, dataDir, env } = createHermeticHome();
    const closedId = 'ffff6666-0000-0000-0000-000000000006';
    seedPersistedSessionRows(dataDir, APP_ID, {
      [closedId]: {
        sessionId: closedId,
        larkAppId: APP_ID,
        chatId: 'oc_pr4',
        rootMessageId: 'om_6',
        title: 'closed-topic',
        status: 'closed',
        createdAt: '2026-12-20T01:00:00.000Z',
        closedAt: '2026-12-20T02:00:00.000Z',
        workingDir: home,
        cliId: 'claude-code',
        backendType: 'tmux',
      },
    });

    const server = createServer((req, res) => {
      if (req.method === 'POST' && req.url === `/api/sessions/${closedId}/resume`) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          ok: true,
          workingDir: home,
          resumeMessage: '✅ 已恢复 closed-topic',
        }));
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

    const secretPath = join(configDir, '.dashboard-secret');
    writeFileSync(secretPath, 'pr4-resume-secret');
    chmodSync(secretPath, 0o600);
    const registry = join(dataDir, 'dashboard-daemons');
    mkdirSync(registry, { recursive: true });
    writeFileSync(join(registry, `${APP_ID}.json`), JSON.stringify({
      larkAppId: APP_ID,
      ipcPort: (server.address() as { port: number }).port,
      pid: process.pid,
      lastHeartbeat: Date.now(),
    }));

    const res = await runCli(env, ['resume', 'ffff6666']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('ffff6666');
    expect(res.stdout).toContain('已恢复 closed-topic');
  }, 30_000);
});

describe('botmux status --json', () => {
  it('outputs structured stopped JSON when no fleet-state exists', async () => {
    const { env } = createHermeticHome();
    const res = await runCli(env, ['status', '--json']);
    expect(res.status, res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.running).toBe(false);
    expect(typeof parsed.cliVersion).toBe('string');
    expect(parsed.supervisor).toEqual({
      pid: null,
      alive: false,
      verification: 'stale',
      startedAt: null,
    });
    expect(parsed.dashboard).toMatchObject({
      name: 'botmux-dashboard',
      running: false,
      status: 'stopped',
      pid: null,
      alive: false,
      port: null,
    });
    expect(parsed.daemons).toEqual([]);
    expect(parsed.members).toEqual([]);
  }, 30_000);

  it('outputs structured daemon, dashboard, version, and PID fields when fleet-state is populated', async () => {
    const { configDir, dataDir, env } = createHermeticHome();
    writeFileSync(join(configDir, '.dashboard-port'), '7891\n');
    writeFileSync(join(configDir, 'fleet-state.json'), JSON.stringify({
      supervisorPid: process.pid,
      supervisorStartedAt: '2026-12-20T00:00:00.000Z',
      procs: [
        {
          name: 'botmux-main',
          appId: APP_ID,
          pid: process.pid,
          status: 'online',
          restarts: 1,
          lastExitCode: 0,
          startedAt: '2026-12-20T00:00:01.000Z',
        },
        {
          name: 'botmux-dashboard',
          appId: '',
          pid: process.pid,
          status: 'online',
          restarts: 0,
          lastExitCode: null,
          startedAt: '2026-12-20T00:00:02.000Z',
        },
      ],
    }));

    const registry = join(dataDir, 'dashboard-daemons');
    mkdirSync(registry, { recursive: true });
    writeFileSync(join(registry, `${APP_ID}.json`), JSON.stringify({
      larkAppId: APP_ID,
      ipcPort: 19999,
      pid: process.pid,
      botmuxVersion: '3.99.0-test',
      lastHeartbeat: Date.now(),
      larkConnection: {
        state: 'connected',
        since: Date.UTC(2026, 11, 20, 0, 0, 5),
        attempts: 1,
        lastInboundAt: null,
      },
    }));

    const res = await runCli(env, ['status', '--json']);
    expect(res.status, res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.running).toBe(true);
    expect(parsed.dashboard).toMatchObject({
      name: 'botmux-dashboard',
      running: true,
      status: 'online',
      pid: process.pid,
      alive: true,
      port: 7891,
    });
    expect(parsed.daemons).toHaveLength(1);
    expect(parsed.daemons[0]).toMatchObject({
      name: 'botmux-main',
      kind: 'daemon',
      appId: APP_ID,
      pid: process.pid,
      status: 'online',
      alive: true,
      restarts: 1,
      version: '3.99.0-test',
      ipcPort: 19999,
    });
    expect(parsed.daemons[0].larkWs).toContain('connected');
    expect(parsed.members).toHaveLength(2);
  }, 30_000);

  it('outputs structured error JSON when fleet-state.json is unreadable/corrupt', async () => {
    const { configDir, env } = createHermeticHome();
    writeFileSync(join(configDir, 'fleet-state.json'), '{not-valid-json');
    const res = await runCli(env, ['status', '--json']);
    expect(res.status).toBe(1);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.ok).toBe(false);
    expect(parsed.reason).toBe('unreadable_fleet_state');
  }, 30_000);

  it('prints the legacy pm2 migration warning only once in non-JSON status and surfaces legacyPm2Alive in --json', async () => {
    const { configDir, env } = createHermeticHome();
    mkdirSync(join(configDir, 'pm2'), { recursive: true });
    writeFileSync(join(configDir, 'pm2', 'pm2.pid'), String(process.pid));
    writeFileSync(join(configDir, 'fleet-state.json'), JSON.stringify({
      supervisorPid: process.pid,
      supervisorStartedAt: '2026-12-20T00:00:00.000Z',
      procs: [
        {
          name: 'botmux-main',
          appId: APP_ID,
          pid: process.pid,
          status: 'online',
          restarts: 0,
          lastExitCode: null,
          startedAt: '2026-12-20T00:00:01.000Z',
        },
      ],
    }));

    const textRes = await runCli(env, ['status']);
    expect(textRes.status, textRes.stderr).toBe(0);
    const warningMatches = textRes.stderr.match(/检测到旧版 pm2 守护进程仍在运行/g) ?? [];
    expect(warningMatches).toHaveLength(1);
    expect(textRes.stdout).not.toContain('检测到旧版 pm2 守护进程仍在运行');

    const jsonRes = await runCli(env, ['status', '--json']);
    expect(jsonRes.status, jsonRes.stderr).toBe(0);
    expect(jsonRes.stderr).not.toContain('检测到旧版 pm2 守护进程仍在运行');
    const parsed = JSON.parse(jsonRes.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.legacyPm2Alive).toBe(true);
  }, 30_000);
});

describe('botmux logs --dashboard / --supervisor / --maintenance', () => {
  it('tails dashboard, supervisor, and maintenance logs directly without needing bots.json', async () => {
    const { logDir, env } = createHermeticHome();
    writeFileSync(join(logDir, 'dashboard-out.log'), 'dash-out-line\n');
    writeFileSync(join(logDir, 'dashboard-err.log'), 'dash-err-line\n');
    writeFileSync(join(logDir, 'supervisor-out.log'), 'sup-out-line\n');
    writeFileSync(join(logDir, 'maintenance-restart.log'), 'maint-restart-line\n');

    const dash = await runCli(env, ['logs', '--dashboard', '--no-follow']);
    expect(dash.status, dash.stderr).toBe(0);
    expect(dash.stdout).toContain('dash-out-line');
    expect(dash.stdout).toContain('dash-err-line');
    expect(dash.stdout).not.toContain('sup-out-line');

    const sup = await runCli(env, ['logs', '--supervisor', '--no-follow']);
    expect(sup.status, sup.stderr).toBe(0);
    expect(sup.stdout).toContain('sup-out-line');
    expect(sup.stdout).not.toContain('dash-out-line');

    const maint = await runCli(env, ['logs', '--maintenance', '--no-follow', '--lines=5']);
    expect(maint.status, maint.stderr).toBe(0);
    expect(maint.stdout).toContain('maint-restart-line');

    const combined = await runCli(env, ['logs', '--dashboard', '--maintenance', '--no-follow']);
    expect(combined.status, combined.stderr).toBe(0);
    expect(combined.stdout).toContain('dash-out-line');
    expect(combined.stdout).toContain('maint-restart-line');
  }, 60_000);

  it('rejects combining --bot with --dashboard / --supervisor / --maintenance', async () => {
    const { env } = createHermeticHome();
    const res = await runCli(env, ['logs', '--dashboard', '--bot', '0', '--no-follow']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('--bot');
  }, 30_000);

  it('reports target-specific missing log hint when requested log does not exist yet', async () => {
    const { env } = createHermeticHome();
    const res = await runCli(env, ['logs', '--maintenance', '--no-follow']);
    expect(res.status).toBe(0);
    expect(res.stderr).toContain('maintenance-restart.log');
  }, 30_000);

  it('rejects missing, non-integer, non-positive, or duplicate --lines values instead of passing them to tail', async () => {
    const { logDir, env } = createHermeticHome();
    writeFileSync(join(logDir, 'maintenance-restart.log'), 'line-1\nline-2\nline-3\n');

    const invalidCases: string[][] = [
      ['logs', '--maintenance', '--lines', '--no-follow'],
      ['logs', '--maintenance', '--no-follow', '--lines'],
      ['logs', '--maintenance', '--no-follow', '--lines='],
      ['logs', '--maintenance', '--no-follow', '--lines', '0'],
      ['logs', '--maintenance', '--no-follow', '--lines=0'],
      ['logs', '--maintenance', '--no-follow', '--lines', '-5'],
      ['logs', '--maintenance', '--no-follow', '--lines=abc'],
      ['logs', '--maintenance', '--no-follow', '--lines', '1.5'],
      ['logs', '--maintenance', '--no-follow', '--lines', '5', '--lines=10'],
    ];

    for (const argv of invalidCases) {
      const res = await runCli(env, argv);
      expect(res.status, `argv=${argv.join(' ')} stdout=${res.stdout}`).toBe(1);
      expect(res.stderr, `argv=${argv.join(' ')}`).toContain('--lines');
      expect(res.stdout, `argv=${argv.join(' ')}`).toBe('');
    }
  }, 60_000);

  it('accepts valid positive integer --lines N and tails the requested line count', async () => {
    const { logDir, env } = createHermeticHome();
    writeFileSync(join(logDir, 'maintenance-restart.log'), 'line-1\nline-2\nline-3\n');

    const res = await runCli(env, ['logs', '--maintenance', '--no-follow', '--lines', '1']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe('line-3');
  }, 30_000);
});

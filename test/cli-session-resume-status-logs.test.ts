import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildFleetStatusJsonPayload,
  classifyFleetStatusMemberKind,
  computeSessionDisplayStatus,
  formatActiveResumeMatchGuidance,
  formatAllListFooter,
  formatClosedEnterFlash,
  formatClosedListFooter,
  formatClosedSelectedFooter,
  formatClosedSessionTargetLabel,
  formatSessionUptime,
  isDormantActiveSession,
  isSessionWorkingDirMissing,
  observeProcessLiveness,
  readDashboardPortFile,
} from '../src/cli/session-list-view.js';
import { observeDeferredTopicBinding, writeDeferredTopicBinding } from '../src/core/deferred-topic-binding.js';
import { fleetProcessIdentityRuntime } from '../src/core/fleet-process-identity.js';
import { evaluateClosedSessionResumeEligibility } from '../src/core/session-resume-eligibility.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { spawnTsScript, tsEvalArgs } from './helpers/ts-runner.js';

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

describe('session-list-view & resume-eligibility pure helpers', () => {
  it('never marks remote backends (riff / mojo / remote-runner) as missing-dir', () => {
    const neverExists = () => false;
    expect(isSessionWorkingDirMissing({ workingDir: '/remote/ws', backendType: 'riff' }, { exists: neverExists })).toBe(false);
    expect(isSessionWorkingDirMissing({ workingDir: '/remote/ws', backendType: 'mojo' }, { exists: neverExists })).toBe(false);
    expect(isSessionWorkingDirMissing({ workingDir: '/remote/ws', backendType: 'remote-runner' }, { exists: neverExists })).toBe(false);
    expect(isSessionWorkingDirMissing({ workingDir: '/remote/ws', cliId: 'riff' }, { exists: neverExists })).toBe(false);
    expect(isSessionWorkingDirMissing({ workingDir: '/remote/ws', cliId: 'mojo' }, { exists: neverExists })).toBe(false);
    expect(isSessionWorkingDirMissing({ workingDir: '/remote/ws', remoteBackendState: { provider: 'cloud' } }, { exists: neverExists })).toBe(false);
    // Local backend with missing path IS flagged, unless host filesystem is hidden in sandbox
    expect(isSessionWorkingDirMissing({ workingDir: '/local/missing', backendType: 'tmux' }, { exists: neverExists })).toBe(true);
    expect(isSessionWorkingDirMissing({ workingDir: '/local/missing', backendType: 'tmux' }, { exists: neverExists, hostFilesystemHidden: true })).toBe(false);
  });

  it('handles EPERM-alive probes and PID-hidden sandboxes without reporting live workers as stopped/dormant', () => {
    // EPERM (probe returns true via shared pidExistsEpermAlive)
    expect(observeProcessLiveness(4242, { isAlive: () => true })).toBe('alive');
    expect(computeSessionDisplayStatus({
      sessionId: 's1',
      status: 'active',
      createdAt: '2026-12-20T00:00:00.000Z',
      pid: 4242,
    }, { isAlive: () => true })).toBe('online');
    expect(computeSessionDisplayStatus({
      sessionId: 's2',
      status: 'active',
      createdAt: '2026-12-20T00:00:00.000Z',
      adoptedFrom: { originalCliPid: 4242 },
    }, { isAlive: () => true })).toBe('adopt');

    // PID-hidden sandbox: EVERY recorded host PID stays `unknown`, including a
    // numeric collision with the CLI's own namespace PID (e.g. PID 2).
    const sandboxOpts = { hostProcessesHidden: true, isAlive: () => true };
    expect(observeProcessLiveness(9999, sandboxOpts)).toBe('unknown');
    expect(observeProcessLiveness(process.pid, sandboxOpts)).toBe('unknown');
    expect(observeProcessLiveness(2, sandboxOpts)).toBe('unknown');
    expect(computeSessionDisplayStatus({
      sessionId: 's-pid-collide',
      status: 'active',
      createdAt: '2026-12-20T00:00:00.000Z',
      pid: process.pid,
      cliId: 'claude-code',
    }, sandboxOpts)).toBe('unknown');

    const activeWithPid = {
      sessionId: 's3',
      status: 'active' as const,
      createdAt: '2026-12-20T00:00:00.000Z',
      pid: 9999,
      cliId: 'claude-code',
    };
    expect(computeSessionDisplayStatus(activeWithPid, sandboxOpts)).toBe('unknown');

    const staleSuspendedWithPid = {
      ...activeWithPid,
      suspendedColdResume: true,
    };
    expect(computeSessionDisplayStatus(staleSuspendedWithPid, sandboxOpts)).toBe('unknown');
    expect(isDormantActiveSession(staleSuspendedWithPid, sandboxOpts)).toBe(false);

    const adoptWithPid = {
      sessionId: 's4',
      status: 'active' as const,
      createdAt: '2026-12-20T00:00:00.000Z',
      adoptedFrom: { originalCliPid: 9999 },
    };
    expect(computeSessionDisplayStatus(adoptWithPid, sandboxOpts)).toBe('unknown');

    // Truly cap-suspended session (no pid at all) is still known to be dormant
    const trueDormantNoPid = {
      sessionId: 's5',
      status: 'active' as const,
      createdAt: '2026-12-20T00:00:00.000Z',
      suspendedColdResume: true,
    };
    expect(computeSessionDisplayStatus(trueDormantNoPid, sandboxOpts)).toBe('dormant');
    expect(isDormantActiveSession(trueDormantNoPid, sandboxOpts)).toBe(true);
  });

  it('freezes closed session uptime at closedAt - createdAt and renders "-" when closedAt is missing or invalid', () => {
    const createdAt = '2026-12-20T00:30:00.000Z';
    const closedAt = '2026-12-20T03:00:00.000Z';
    const closedSession = { status: 'closed' as const, createdAt, closedAt };

    const t1 = Date.parse('2026-12-20T05:00:00.000Z');
    const t2 = Date.parse('2026-12-25T05:00:00.000Z');
    expect(formatSessionUptime(closedSession, t1)).toBe('2h30m');
    expect(formatSessionUptime(closedSession, t2)).toBe('2h30m');

    expect(formatSessionUptime({ status: 'closed', createdAt }, t2)).toBe('-');
    expect(formatSessionUptime({ status: 'closed', createdAt, closedAt: '2026-12-19T00:00:00.000Z' }, t2)).toBe('-');
    expect(formatSessionUptime({ status: 'active', createdAt }, Date.parse('2026-12-20T01:05:00.000Z'))).toBe('35m');
  });

  it('validates .dashboard-port safely without throwing on directories or out-of-range values', () => {
    const { configDir } = createHermeticHome();
    const dirPortPath = join(configDir, 'port-as-dir');
    mkdirSync(dirPortPath);
    expect(readDashboardPortFile(dirPortPath)).toBeNull();
    expect(readDashboardPortFile(join(configDir, 'missing-port'))).toBeNull();

    const pFile = join(configDir, '.dashboard-port');
    for (const bad of ['', '   ', '0', '-1', '65536', '70000', '8080abc', '1e3', '3.14']) {
      writeFileSync(pFile, bad);
      expect(readDashboardPortFile(pFile), `raw=${JSON.stringify(bad)}`).toBeNull();
    }
    for (const [raw, expected] of [['1', 1], ['7891\n', 7891], ['65535', 65535]] as const) {
      writeFileSync(pFile, raw);
      expect(readDashboardPortFile(pFile)).toBe(expected);
    }
  });

  it('classifies closed session resume eligibility identically to daemon rules and formats non-resumable UI hints', () => {
    const noBinding = { hasDeferredTopicBinding: () => false };
    const hasBinding = { hasDeferredTopicBinding: () => true };

    const resumable = evaluateClosedSessionResumeEligibility({
      sessionId: 'ok-1',
      status: 'closed',
      title: 'normal-closed',
    }, noBinding);
    expect(resumable).toEqual({ resumable: true });
    expect(formatClosedSessionTargetLabel({ backendType: 'tmux' }, resumable)).toBe('tmux (closed)');
    expect(formatClosedSelectedFooter('ok-11111111', resumable)).toContain('botmux resume ok-11111');
    expect(formatClosedEnterFlash('ok-11111111', resumable).text).toContain('botmux resume ok-11111');

    const cases = [
      {
        label: 'adopt',
        row: { sessionId: 'ad-1', status: 'closed' as const, title: 'Adopt: tmux', adoptedFrom: { source: 'tmux' } },
        expectedError: 'adopt_unsupported',
        expectedFragment: 'adopt',
      },
      {
        label: 'workspace-retired',
        row: { sessionId: 'wr-1', status: 'closed' as const, workspaceRetirement: { retiredAt: '2026-12-20T00:00:00Z' } },
        expectedError: 'workspace_retired',
        expectedFragment: '工作区已回收',
      },
      {
        label: 'deferred-unmaterialized',
        row: { sessionId: 'df-1', status: 'closed' as const, deferredScheduleRun: { scheduleId: 'sched-1' } },
        expectedError: 'deferred_unmaterialized',
        expectedFragment: '静默定时',
      },
      {
        label: 'legacy-tmates',
        row: { sessionId: 'tm-1', status: 'closed' as const, remoteBackendState: { provider: 'tmates' } },
        expectedError: 'legacy_tmates_retirement',
        expectedFragment: 'TMates',
      },
    ] as const;

    for (const c of cases) {
      const res = evaluateClosedSessionResumeEligibility(c.row, noBinding);
      expect(res, c.label).toEqual({ resumable: false, error: c.expectedError });
      expect(formatClosedSessionTargetLabel({ backendType: 'tmux' }, res)).toContain('不可恢复');
      expect(formatClosedSelectedFooter(c.row.sessionId, res)).toContain('不可恢复');
      expect(formatClosedSelectedFooter(c.row.sessionId, res)).not.toContain('botmux resume');
      const flash = formatClosedEnterFlash(c.row.sessionId, res);
      expect(flash.style).toBe('warn');
      expect(flash.text).toContain(c.expectedFragment);
      expect(flash.text).not.toContain('botmux resume');
    }

    // Materialized deferred schedule run IS resumable
    expect(evaluateClosedSessionResumeEligibility({
      sessionId: 'df-mat',
      status: 'closed',
      deferredScheduleRun: { scheduleId: 'sched-1' },
    }, hasBinding)).toEqual({ resumable: true });

    // Unobservable deferred binding stays tri-state `null` instead of claiming permanent non-resumable
    const unknownBinding = evaluateClosedSessionResumeEligibility({
      sessionId: 'df-unk',
      status: 'closed',
      deferredScheduleRun: { scheduleId: 'sched-1' },
    }, { hasDeferredTopicBinding: () => 'unknown' });
    expect(unknownBinding).toEqual({ resumable: null, reason: 'deferred_binding_unobservable' });
    expect(formatClosedSessionTargetLabel({ backendType: 'tmux' }, unknownBinding)).toBe('tmux (closed, 待确认)');
    expect(formatClosedSelectedFooter('df-unk11111', unknownBinding)).toContain('无法确认');
    expect(formatClosedSelectedFooter('df-unk11111', unknownBinding)).not.toContain('不可恢复');
    expect(formatClosedEnterFlash('df-unk11111', unknownBinding).style).toBe('dim');
    expect(formatClosedListFooter(1, 0, 1)).toContain('待确认');
    expect(formatClosedListFooter(1, 0, 1)).not.toContain('均不可恢复');
    expect(formatAllListFooter(2, 1, 0, 1, 0, 1)).toContain('1 个待确认');

    // Footer never recommends `botmux resume` when 0 closed sessions are resumable
    expect(formatClosedListFooter(2, 0)).toContain('均不可恢复');
    expect(formatClosedListFooter(2, 0)).not.toContain('botmux resume');
    expect(formatClosedListFooter(3, 1)).toContain('其中 1 个可用 botmux resume <id> 恢复，2 个不可恢复');
    expect(formatClosedListFooter(2, 2)).toContain('可用 botmux resume <id> 恢复');
  });

  it('gives headless-specific guidance without referring to nonexistent Feishu topics', () => {
    const headlessRow = {
      sessionId: 'hl111111-0000-0000-0000-000000000001',
      chatId: 'headless_automation',
      headless: true,
      title: 'headless-job',
      status: 'active' as const,
      createdAt: '2026-12-20T00:00:00.000Z',
      pid: 4242,
      cliId: 'claude-code',
    };
    const single = formatActiveResumeMatchGuidance('hl111111', [headlessRow], { isAlive: () => true }).join('\n');
    expect(single).toContain('headless');
    expect(single).toContain('没有飞书话题');
    expect(single).not.toContain('原飞书话题发消息');

    const dormantSingle = formatActiveResumeMatchGuidance(
      'hl111111',
      [{ ...headlessRow, pid: undefined, suspendedColdResume: true }],
      { isAlive: () => false },
    ).join('\n');
    expect(dormantSingle).toContain('headless');
    expect(dormantSingle).not.toContain('原飞书话题发消息');

    const multi = formatActiveResumeMatchGuidance('hl111111', [
      headlessRow,
      { ...headlessRow, sessionId: 'hl111111-0000-0000-0000-000000000002', title: 'headless-job-2' },
    ], { isAlive: () => true }).join('\n');
    expect(multi).toContain('无飞书话题');
    expect(multi).not.toContain('在原话题继续对话');
  });

  it('keeps tri-state status --json for pending dashboard and unverifiable supervisor, and excludes external plugins from daemons', () => {
    expect(classifyFleetStatusMemberKind({
      name: 'botmux-plugin-demo',
      appId: '',
      external: true,
    }, 'botmux-dashboard')).toBe('plugin');
    expect(classifyFleetStatusMemberKind({
      name: 'botmux-plugin-hash',
      appId: '',
      configHash: 'sha256:abc',
    }, 'botmux-dashboard')).toBe('plugin');
    expect(classifyFleetStatusMemberKind({
      name: 'wecom-abcdef012345',
      appId: '',
      external: true,
      configHash: 'sha256:wc',
    }, 'botmux-dashboard')).toBe('wecom');
    expect(classifyFleetStatusMemberKind({
      name: 'botmux-main',
      appId: APP_ID,
      entry: 'daemon',
    }, 'botmux-dashboard')).toBe('daemon');

    // Supervisor exact alive, dashboard row not yet written -> dashboard pending / running null / comingUp null
    const pendingDash = buildFleetStatusJsonPayload({
      status: {
        supervisorPid: 12345,
        supervisorAlive: true,
        supervisorVerification: 'exact',
        supervisorStartedAt: '2026-12-20T00:00:00.000Z',
        rows: [],
      },
      dashboardProcessName: 'botmux-dashboard',
      cliVersion: '3.99.0',
      dashboardPort: null,
      members: [],
      legacyPm2Alive: false,
      inSandbox: false,
    });
    expect(pendingDash.running).toBe(true);
    expect(pendingDash.supervisor.alive).toBe(true);
    expect(pendingDash.dashboard.status).toBe('pending');
    expect(pendingDash.dashboard.running).toBeNull();
    expect(pendingDash.dashboard.comingUp).toBeNull();
    expect(pendingDash.dashboard.alive).toBeNull();

    // Supervisor unverifiable and no alive rows -> top-level running null, supervisor.alive null, dashboard unknown/null
    const unverifiable = buildFleetStatusJsonPayload({
      status: {
        supervisorPid: 12345,
        supervisorAlive: false,
        supervisorVerification: 'unverifiable',
        supervisorStartedAt: '2026-12-20T00:00:00.000Z',
        rows: [],
      },
      dashboardProcessName: 'botmux-dashboard',
      cliVersion: '3.99.0',
      dashboardPort: null,
      members: [],
      legacyPm2Alive: false,
      inSandbox: false,
    });
    expect(unverifiable.running).toBeNull();
    expect(unverifiable.supervisor.alive).toBeNull();
    expect(unverifiable.supervisor.verification).toBe('unverifiable');
    expect(unverifiable.dashboard.status).toBe('unknown');
    expect(unverifiable.dashboard.running).toBeNull();
    expect(unverifiable.dashboard.comingUp).toBeNull();
  });

  it('distinguishes missing vs unobservable deferred bindings under sandbox masking or EACCES', () => {
    const { dataDir } = createHermeticHome();
    const sid = 'df-obs-1';
    expect(observeDeferredTopicBinding(dataDir, sid)).toEqual({ status: 'missing' });
    expect(observeDeferredTopicBinding(dataDir, sid, { hostFilesystemHidden: true }).status).toBe('unobservable');

    writeDeferredTopicBinding(dataDir, {
      sessionId: sid,
      turnId: 'turn-1',
      chatId: 'oc_1',
      larkAppId: APP_ID,
      routingAnchor: 'anchor-1',
      rootMessageId: 'om_root_1',
      createdAt: '2026-12-20T00:00:00.000Z',
    });
    expect(observeDeferredTopicBinding(dataDir, sid).status).toBe('present');
    // Even in sandbox mode, if the file IS readable it reports present
    expect(observeDeferredTopicBinding(dataDir, sid, { hostFilesystemHidden: true }).status).toBe('present');

    // Unreadable deferred-topics directory (EACCES) reports unobservable rather than missing
    if (process.getuid?.() !== 0) {
      const bindingDir = join(dataDir, 'deferred-topics');
      chmodSync(bindingDir, 0o000);
      try {
        expect(observeDeferredTopicBinding(dataDir, sid).status).toBe('unobservable');
      } finally {
        chmodSync(bindingDir, 0o700);
      }

      // Unreadable parent directory for workingDir (EACCES) must not be flagged as missing-dir
      const sealedParent = join(dataDir, 'sealed-ws-parent');
      const childDir = join(sealedParent, 'repo');
      mkdirSync(childDir, { recursive: true });
      chmodSync(sealedParent, 0o000);
      try {
        expect(isSessionWorkingDirMissing({ workingDir: childDir, backendType: 'tmux' })).toBe(false);
      } finally {
        chmodSync(sealedParent, 0o700);
      }
    }
  });

  it('gives distinct non-wake guidance for stopped adopt sessions and per-row guidance on multi-prefix matches', () => {
    const deadProbe = { isAlive: () => false };
    const stoppedAdopt = {
      sessionId: 'adopt1111-0000-0000-0000-000000000001',
      title: 'Adopt: tmux work:0.0',
      status: 'active' as const,
      createdAt: '2026-12-20T01:00:00.000Z',
      adoptedFrom: { originalCliPid: 999999 },
    };
    const dormantManaged = {
      sessionId: 'adopt1112-0000-0000-0000-000000000002',
      title: 'managed-dormant',
      status: 'active' as const,
      suspendedColdResume: true,
      createdAt: '2026-12-20T02:00:00.000Z',
      cliId: 'claude-code',
    };

    const singleLines = formatActiveResumeMatchGuidance('adopt1111', [stoppedAdopt], deadProbe).join('\n');
    expect(singleLines).toContain('接管的外部会话');
    expect(singleLines).toContain('无法通过 botmux resume 或飞书消息自动唤醒');
    expect(singleLines).toContain('原客户端');
    expect(singleLines).not.toContain('可直接在原飞书话题发消息继续对话');

    const multiLines = formatActiveResumeMatchGuidance('adopt111', [stoppedAdopt, dormantManaged], deadProbe);
    expect(multiLines[0]).not.toContain('下一条飞书消息会自动唤醒');
    expect(multiLines[1]).toContain('[stopped]');
    expect(multiLines[1]).toContain('无法自动唤醒');
    expect(multiLines[2]).toContain('[dormant]');
    expect(multiLines[2]).toContain('下条飞书消息自动唤醒');
  });
});

describe('botmux list --closed / --all, dormant labels, remote workingDir & closed uptime', () => {
  it('supports --closed, --all, dormant labels, frozen closed uptime, and ignores missing-dir on remote backends', async () => {
    const { home, dataDir, env } = createHermeticHome();
    const existingDir = join(home, 'existing-repo');
    const missingDir = join(home, 'gone-repo');
    mkdirSync(existingDir, { recursive: true });

    const activeOnlineId = 'aaaa1111-0000-0000-0000-000000000001';
    const activeDormantId = 'bbbb2222-0000-0000-0000-000000000002';
    const activeRiffId = 'rrrr7777-0000-0000-0000-000000000007';
    const activeMojoId = 'mmmm8888-0000-0000-0000-000000000008';
    const closedSessionId = 'cccc3333-0000-0000-0000-000000000003';
    const closedNoClosedAtId = 'cccc4444-0000-0000-0000-000000000004';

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
      [activeRiffId]: {
        sessionId: activeRiffId,
        larkAppId: APP_ID,
        chatId: 'oc_pr4',
        rootMessageId: 'om_7',
        title: 'remote-riff-work',
        status: 'active',
        createdAt: '2026-12-20T02:10:00.000Z',
        workingDir: '/remote-only/riff-workspace',
        cliId: 'riff',
        backendType: 'riff',
        pid: process.pid,
      },
      [activeMojoId]: {
        sessionId: activeMojoId,
        larkAppId: APP_ID,
        chatId: 'oc_pr4',
        rootMessageId: 'om_8',
        title: 'remote-mojo-work',
        status: 'active',
        createdAt: '2026-12-20T02:20:00.000Z',
        workingDir: '/remote-only/mojo-workspace',
        cliId: 'mojo',
        backendType: 'mojo',
        pid: process.pid,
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
      [closedNoClosedAtId]: {
        sessionId: closedNoClosedAtId,
        larkAppId: APP_ID,
        chatId: 'oc_pr4',
        rootMessageId: 'om_3b',
        title: 'closed-no-ts',
        status: 'closed',
        createdAt: '2026-12-20T00:30:00.000Z',
        workingDir: existingDir,
        cliId: 'codex',
        backendType: 'tmux',
      },
    });

    // Default active list (--plain)
    const activePlain = await runCli(env, ['list', '--plain']);
    expect(activePlain.status, activePlain.stderr).toBe(0);
    expect(activePlain.stdout).toContain('online-work');
    expect(activePlain.stdout).toContain('suspended-work');
    expect(activePlain.stdout).toContain('remote-riff-work');
    expect(activePlain.stdout).toContain('remote-mojo-work');
    expect(activePlain.stdout).not.toContain('closed-work');
    expect(activePlain.stdout).toContain('dormant');
    expect(activePlain.stdout).toContain('(dormant)');
    expect(activePlain.stdout).toContain('[missing-dir]');
    expect(activePlain.stdout).toContain('含 1 个休眠');

    // Remote rows must NOT be marked [missing-dir]
    const riffPlainLine = activePlain.stdout.split('\n').find(l => l.includes('rrrr7777')) ?? '';
    const mojoPlainLine = activePlain.stdout.split('\n').find(l => l.includes('mmmm8888')) ?? '';
    expect(riffPlainLine).not.toContain('[missing-dir]');
    expect(mojoPlainLine).not.toContain('[missing-dir]');

    // Closed-only list (--closed --plain) — frozen uptime 2h30m & '-' for missing closedAt
    const closedPlain = await runCli(env, ['list', '--closed', '--plain']);
    expect(closedPlain.status, closedPlain.stderr).toBe(0);
    const closedWithTsLine = closedPlain.stdout.split('\n').find(l => l.includes('cccc3333')) ?? '';
    const closedWithoutTsLine = closedPlain.stdout.split('\n').find(l => l.includes('cccc4444')) ?? '';
    expect(closedWithTsLine).toContain('2h30m');
    expect(closedWithoutTsLine).toMatch(/│\s+-\s+│\s+closed/);
    expect(closedPlain.stdout).toContain('botmux resume');
    expect(closedPlain.stdout).not.toContain('online-work');

    // Combined list (--all --plain)
    const allPlain = await runCli(env, ['list', '--all', '--plain']);
    expect(allPlain.status, allPlain.stderr).toBe(0);
    expect(allPlain.stdout).toContain('online-work');
    expect(allPlain.stdout).toContain('closed-work');
    expect(allPlain.stdout).toContain('4 个活跃，含 1 个休眠，2 个已关闭');

    // JSON outputs: default, --closed, --all
    const activeJson = await runCli(env, ['list', '--json']);
    expect(activeJson.status, activeJson.stderr).toBe(0);
    const activeParsed = JSON.parse(activeJson.stdout);
    expect(activeParsed.sessions).toHaveLength(4);
    const onlineRow = activeParsed.sessions.find((s: any) => s.sessionId === activeOnlineId);
    const dormantRow = activeParsed.sessions.find((s: any) => s.sessionId === activeDormantId);
    const riffRow = activeParsed.sessions.find((s: any) => s.sessionId === activeRiffId);
    const mojoRow = activeParsed.sessions.find((s: any) => s.sessionId === activeMojoId);
    expect(onlineRow.displayStatus).toBe('online');
    expect(onlineRow.dormant).toBeUndefined();
    expect(onlineRow.missingDir).toBeUndefined();
    expect(dormantRow.displayStatus).toBe('dormant');
    expect(dormantRow.dormant).toBe(true);
    expect(dormantRow.missingDir).toBe(true);
    expect(riffRow.missingDir).toBeUndefined();
    expect(mojoRow.missingDir).toBeUndefined();

    const closedJson = await runCli(env, ['list', '--closed', '--json']);
    expect(closedJson.status, closedJson.stderr).toBe(0);
    const closedParsed = JSON.parse(closedJson.stdout);
    expect(closedParsed.sessions).toHaveLength(2);
    expect(closedParsed.sessions[0].displayStatus).toBe('closed');
    expect(closedParsed.sessions[0].resumable).toBe(true);
    expect(closedParsed.sessions[0].nonResumableReason).toBeUndefined();

    const allJson = await runCli(env, ['list', '--all', '--json']);
    expect(allJson.status, allJson.stderr).toBe(0);
    const allParsed = JSON.parse(allJson.stdout);
    expect(allParsed.sessions).toHaveLength(6);
  }, 60_000);

  it('omits botmux resume recommendation and surfaces non-resumable reasons when closed sessions cannot be resumed', async () => {
    const { home, dataDir, env } = createHermeticHome();
    const adoptClosedId = '1111aaaa-0000-0000-0000-000000000001';
    const retiredClosedId = '2222bbbb-0000-0000-0000-000000000002';
    const deferredClosedId = '3333cccc-0000-0000-0000-000000000003';
    const tmatesClosedId = '4444dddd-0000-0000-0000-000000000004';

    seedPersistedSessionRows(dataDir, APP_ID, {
      [adoptClosedId]: {
        sessionId: adoptClosedId,
        larkAppId: APP_ID,
        chatId: 'oc_pr4',
        rootMessageId: 'om_a1',
        title: 'Adopt: tmux dev:0.0',
        status: 'closed',
        createdAt: '2026-12-20T01:00:00.000Z',
        closedAt: '2026-12-20T01:10:00.000Z',
        workingDir: home,
        adoptedFrom: { source: 'tmux', tmuxTarget: 'dev:0.0', cwd: home },
      },
      [retiredClosedId]: {
        sessionId: retiredClosedId,
        larkAppId: APP_ID,
        chatId: 'oc_pr4',
        rootMessageId: 'om_a2',
        title: 'retired-ws',
        status: 'closed',
        createdAt: '2026-12-20T01:00:00.000Z',
        closedAt: '2026-12-20T01:20:00.000Z',
        workingDir: home,
        backendType: 'tmux',
        workspaceRetirement: { retiredAt: '2026-12-20T01:20:00.000Z', reason: 'cleanup' },
      },
      [deferredClosedId]: {
        sessionId: deferredClosedId,
        larkAppId: APP_ID,
        chatId: 'oc_pr4',
        rootMessageId: 'om_a3',
        title: 'silent-schedule',
        status: 'closed',
        createdAt: '2026-12-20T01:00:00.000Z',
        closedAt: '2026-12-20T01:30:00.000Z',
        workingDir: home,
        deferredScheduleRun: { scheduleId: 'sched-1', runAt: '2026-12-20T01:00:00.000Z' },
      },
      [tmatesClosedId]: {
        sessionId: tmatesClosedId,
        larkAppId: APP_ID,
        chatId: 'oc_pr4',
        rootMessageId: 'om_a4',
        title: 'legacy-tmates',
        status: 'closed',
        createdAt: '2026-12-20T01:00:00.000Z',
        closedAt: '2026-12-20T01:40:00.000Z',
        workingDir: home,
        remoteBackendState: { provider: 'tmates' },
      },
    });

    const plain = await runCli(env, ['list', '--closed', '--plain']);
    expect(plain.status, plain.stderr).toBe(0);
    expect(plain.stdout).toContain('均不可恢复');
    expect(plain.stdout).not.toContain('botmux resume');
    expect(plain.stdout).toContain('不可恢复');

    const jsonRes = await runCli(env, ['list', '--closed', '--json']);
    expect(jsonRes.status, jsonRes.stderr).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout);
    const byId = new Map<string, any>(parsed.sessions.map((s: any) => [s.sessionId, s]));
    expect(byId.get(adoptClosedId)).toMatchObject({ resumable: false, nonResumableReason: 'adopt_unsupported' });
    expect(byId.get(retiredClosedId)).toMatchObject({ resumable: false, nonResumableReason: 'workspace_retired' });
    expect(byId.get(deferredClosedId)).toMatchObject({ resumable: false, nonResumableReason: 'deferred_unmaterialized' });
    expect(byId.get(tmatesClosedId)).toMatchObject({ resumable: false, nonResumableReason: 'legacy_tmates_retirement' });
  }, 60_000);

  it('prints an empty closed-session notice when no closed sessions exist', async () => {
    const { dataDir, env } = createHermeticHome();
    seedPersistedSessionRows(dataDir, APP_ID, {});
    const res = await runCli(env, ['list', '--closed', '--plain']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('没有已关闭会话');
  }, 30_000);
});

describe('botmux resume — helpful guidance for active/suspended/adopted sessions', () => {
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

  it('warns accurately instead of promising auto-wake for a stopped adopt session and mixed prefix matches', async () => {
    const { home, dataDir, env } = createHermeticHome();
    const stoppedAdoptId = 'ad990001-0000-0000-0000-000000000001';
    const dormantManagedId = 'ad990002-0000-0000-0000-000000000002';
    seedPersistedSessionRows(dataDir, APP_ID, {
      [stoppedAdoptId]: {
        sessionId: stoppedAdoptId,
        larkAppId: APP_ID,
        chatId: 'oc_pr4',
        rootMessageId: 'om_ad1',
        title: 'Adopt: tmux main:0.0',
        status: 'active',
        createdAt: '2026-12-20T02:00:00.000Z',
        workingDir: home,
        adoptedFrom: { source: 'tmux', tmuxTarget: 'main:0.0', originalCliPid: 99999999, cwd: home },
      },
      [dormantManagedId]: {
        sessionId: dormantManagedId,
        larkAppId: APP_ID,
        chatId: 'oc_pr4',
        rootMessageId: 'om_ad2',
        title: 'managed-dormant-sibling',
        status: 'active',
        suspendedColdResume: true,
        createdAt: '2026-12-20T02:05:00.000Z',
        workingDir: home,
        cliId: 'claude-code',
        backendType: 'tmux',
      },
    });

    const single = await runCli(env, ['resume', 'ad990001']);
    expect(single.status).toBe(1);
    expect(single.stderr).toContain('接管的外部会话');
    expect(single.stderr).toContain('无法通过 botmux resume 或飞书消息自动唤醒');
    expect(single.stderr).not.toContain('可直接在原飞书话题发消息继续对话');

    const multi = await runCli(env, ['resume', 'ad99000']);
    expect(multi.status).toBe(1);
    const lines = multi.stderr.trim().split('\n');
    expect(lines[0]).not.toContain('下一条飞书消息会自动唤醒');
    const adoptLine = lines.find(l => l.includes('ad990001')) ?? '';
    const dormantLine = lines.find(l => l.includes('ad990002')) ?? '';
    expect(adoptLine).toContain('无法自动唤醒');
    expect(dormantLine).toContain('下条飞书消息自动唤醒');
  }, 45_000);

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

  it('enforces assistant owner isolation in botmux resume (active leakage, closed IPC, and fail-closed unknown self)', async () => {
    const { home, configDir, dataDir, env } = createHermeticHome();
    const ownerASelfId = 'aaaa1111-0000-0000-0000-000000000001';
    const ownerAClosedId = 'aaaa2222-0000-0000-0000-000000000002';
    const ownerBActiveId = 'bbbb1111-0000-0000-0000-000000000001';
    const ownerBClosedId = 'bbbb2222-0000-0000-0000-000000000002';

    seedPersistedSessionRows(dataDir, APP_ID, {
      [ownerASelfId]: {
        sessionId: ownerASelfId,
        larkAppId: APP_ID,
        chatId: 'oc_a',
        rootMessageId: 'om_a1',
        title: 'owner-A-self',
        status: 'active',
        assistantOwnerOpenId: 'ou_owner_A',
        createdAt: '2026-12-20T01:00:00.000Z',
        workingDir: home,
        cliId: 'claude-code',
        backendType: 'tmux',
        pid: process.pid,
      },
      [ownerAClosedId]: {
        sessionId: ownerAClosedId,
        larkAppId: APP_ID,
        chatId: 'oc_a',
        rootMessageId: 'om_a2',
        title: 'owner-A-closed',
        status: 'closed',
        assistantOwnerOpenId: 'ou_owner_A',
        createdAt: '2026-12-20T01:00:00.000Z',
        closedAt: '2026-12-20T02:00:00.000Z',
        workingDir: home,
        cliId: 'claude-code',
        backendType: 'tmux',
      },
      [ownerBActiveId]: {
        sessionId: ownerBActiveId,
        larkAppId: APP_ID,
        chatId: 'oc_b',
        rootMessageId: 'om_b1',
        title: 'SECRET-owner-B-active-title',
        status: 'active',
        assistantOwnerOpenId: 'ou_owner_B',
        createdAt: '2026-12-20T01:00:00.000Z',
        workingDir: home,
        cliId: 'claude-code',
        backendType: 'tmux',
        pid: process.pid,
      },
      [ownerBClosedId]: {
        sessionId: ownerBClosedId,
        larkAppId: APP_ID,
        chatId: 'oc_b',
        rootMessageId: 'om_b2',
        title: 'SECRET-owner-B-closed-title',
        status: 'closed',
        assistantOwnerOpenId: 'ou_owner_B',
        createdAt: '2026-12-20T01:00:00.000Z',
        closedAt: '2026-12-20T02:00:00.000Z',
        workingDir: home,
        cliId: 'claude-code',
        backendType: 'tmux',
      },
    });

    const resumedIds: string[] = [];
    const server = createServer((req, res) => {
      const m = req.url?.match(/^\/api\/sessions\/([^/]+)\/resume$/);
      if (req.method === 'POST' && m) {
        resumedIds.push(decodeURIComponent(m[1]!));
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          ok: true,
          workingDir: home,
          resumeMessage: '✅ 已恢复',
        }));
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

    const secretPath = join(configDir, '.dashboard-secret');
    writeFileSync(secretPath, 'pr4-owner-secret');
    chmodSync(secretPath, 0o600);
    const registry = join(dataDir, 'dashboard-daemons');
    mkdirSync(registry, { recursive: true });
    writeFileSync(join(registry, `${APP_ID}.json`), JSON.stringify({
      larkAppId: APP_ID,
      ipcPort: (server.address() as { port: number }).port,
      pid: process.pid,
      lastHeartbeat: Date.now(),
    }));

    const ownerAEnv = { ...env, BOTMUX_SESSION_ID: ownerASelfId };

    // 1. Owner A cannot probe Owner B's active session (no ID/title/status leak)
    const crossActive = await runCli(ownerAEnv, ['resume', 'bbbb1111']);
    expect(crossActive.status).toBe(1);
    expect(crossActive.stderr).not.toContain('SECRET-owner-B-active-title');
    expect(crossActive.stderr).not.toContain('bbbb1111-000');

    // 2. Owner A cannot resume Owner B's closed session (no IPC triggered)
    const crossClosed = await runCli(ownerAEnv, ['resume', 'bbbb2222']);
    expect(crossClosed.status).toBe(1);
    expect(crossClosed.stderr).not.toContain('SECRET-owner-B-closed-title');
    expect(resumedIds).toEqual([]);

    // 3. Unknown self session fails closed against owner-scoped targets
    const unknownSelfEnv = { ...env, BOTMUX_SESSION_ID: 'unknown-self-session-id' };
    const failClosedActive = await runCli(unknownSelfEnv, ['resume', 'bbbb1111']);
    expect(failClosedActive.status).toBe(1);
    expect(failClosedActive.stderr).not.toContain('SECRET-owner-B-active-title');
    const failClosedClosed = await runCli(unknownSelfEnv, ['resume', 'bbbb2222']);
    expect(failClosedClosed.status).toBe(1);
    expect(resumedIds).toEqual([]);

    // 3b. list must apply the same fail-closed owner boundary (closed + all, JSON)
    const unknownListClosed = await runCli(unknownSelfEnv, ['list', '--closed', '--json']);
    expect(unknownListClosed.status, unknownListClosed.stderr).toBe(0);
    expect(unknownListClosed.stdout).not.toContain('SECRET-owner-B-closed-title');
    expect(unknownListClosed.stdout).not.toContain('owner-B-repo');
    const unknownListAll = await runCli(unknownSelfEnv, ['list', '--all', '--json']);
    expect(unknownListAll.status, unknownListAll.stderr).toBe(0);
    expect(unknownListAll.stdout).not.toContain('SECRET-owner-B-closed-title');
    expect(unknownListAll.stdout).not.toContain('SECRET-owner-B-active-title');

    // Known owner A list sees its own closed row but never B's
    const ownerAListClosed = await runCli(ownerAEnv, ['list', '--closed', '--json']);
    expect(ownerAListClosed.status, ownerAListClosed.stderr).toBe(0);
    const ownerAClosedList = JSON.parse(ownerAListClosed.stdout).sessions as any[];
    expect(ownerAClosedList.map(s => s.sessionId)).toEqual([ownerAClosedId]);
    expect(ownerAListClosed.stdout).not.toContain('SECRET-owner-B-closed-title');

    // 4. Owner A CAN still resume their own closed session
    const ownClosed = await runCli(ownerAEnv, ['resume', 'aaaa2222']);
    expect(ownClosed.status, ownClosed.stderr).toBe(0);
    expect(resumedIds).toEqual([ownerAClosedId]);
  }, 60_000);

  it('gives headless-specific active guidance in CLI without mentioning Feishu topics', async () => {
    const { home, dataDir, env } = createHermeticHome();
    const headlessId = 'hh112233-0000-0000-0000-000000000001';
    seedPersistedSessionRows(dataDir, APP_ID, {
      [headlessId]: {
        sessionId: headlessId,
        larkAppId: APP_ID,
        chatId: 'headless_automation',
        rootMessageId: 'om_h1',
        title: 'nightly-headless',
        status: 'active',
        headless: true,
        createdAt: '2026-12-20T02:00:00.000Z',
        workingDir: home,
        cliId: 'claude-code',
        backendType: 'tmux',
        pid: process.pid,
      },
    });

    const res = await runCli(env, ['resume', 'hh112233']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('headless');
    expect(res.stderr).toContain('没有飞书话题');
    expect(res.stderr).not.toContain('原飞书话题发消息');
  }, 30_000);

  it('keeps sandboxed macOS-style list --json free of false missingDir and false deferred_unmaterialized', async () => {
    const { dataDir, env } = createHermeticHome();
    const closedDeferredId = 'df990001-0000-0000-0000-000000000001';
    seedPersistedSessionRows(dataDir, APP_ID, {
      [closedDeferredId]: {
        sessionId: closedDeferredId,
        larkAppId: APP_ID,
        chatId: 'oc_pr4',
        rootMessageId: 'om_df99',
        title: 'sandbox-deferred',
        status: 'closed',
        deferredScheduleRun: { scheduleId: 'sched-99' },
        createdAt: '2026-12-20T01:00:00.000Z',
        closedAt: '2026-12-20T02:00:00.000Z',
        workingDir: '/nonexistent-seatbelt-denied-dir-pr4',
        cliId: 'claude-code',
        backendType: 'tmux',
      },
    });

    // Simulate macOS Seatbelt sandbox: BOTMUX_SEND_RELAY sets inSandbox=true while hostProcessesHidden remains false
    const sandboxEnv = { ...env, BOTMUX_SEND_RELAY: 'http://127.0.0.1:1/relay' };
    const jsonRes = await runCli(sandboxEnv, ['list', '--closed', '--json']);
    expect(jsonRes.status, jsonRes.stderr).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout);
    const row = parsed.sessions.find((s: any) => s.sessionId === closedDeferredId);
    expect(row).toBeDefined();
    expect(row.missingDir).toBeUndefined();
    expect(row.resumable).toBeNull();
    expect(row.nonResumableReason).toBeUndefined();
    expect(row.resumabilityUnknownReason).toBe('deferred_binding_unobservable');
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
    const { command, args } = tsEvalArgs('setInterval(() => {}, 10000)');
    const children = [
      spawn(command, [...args, '__supervisor'], { stdio: 'ignore' }),
      spawn(command, [...args, '__daemon'], { stdio: 'ignore' }),
      spawn(command, [...args, '__dashboard'], { stdio: 'ignore' }),
    ];
    const [supervisor, daemon, dashboard] = children;
    try {
      await new Promise(resolve => setTimeout(resolve, 150));
      for (const child of children) {
        expect(fleetProcessIdentityRuntime.readIdentity(child.pid!)).toBeTruthy();
      }
      const identity = (pid: number) => ({
        processStart: fleetProcessIdentityRuntime.readIdentity(pid),
        pidNamespace: fleetProcessIdentityRuntime.readPidNamespace(pid),
      });
      writeFileSync(join(configDir, '.dashboard-port'), '7891\n');
      writeFileSync(join(configDir, 'fleet-state.json'), JSON.stringify({
        supervisorPid: supervisor.pid,
        supervisorStartedAt: '2026-12-20T00:00:00.000Z',
        supervisorProcessStart: fleetProcessIdentityRuntime.readIdentity(supervisor.pid!),
        supervisorPidNamespace: fleetProcessIdentityRuntime.readPidNamespace(supervisor.pid!),
        supervisorCommand: fleetProcessIdentityRuntime.readCommandLine(supervisor.pid!),
        procs: [
          {
            name: 'botmux-main',
            appId: APP_ID,
            entry: 'daemon',
            pid: daemon.pid,
            status: 'online',
            restarts: 1,
            lastExitCode: 0,
            startedAt: '2026-12-20T00:00:01.000Z',
            ...identity(daemon.pid!),
          },
          {
            name: 'botmux-dashboard',
            appId: '',
            entry: 'dashboard',
            pid: dashboard.pid,
            status: 'online',
            restarts: 0,
            lastExitCode: null,
            startedAt: '2026-12-20T00:00:02.000Z',
            ...identity(dashboard.pid!),
          },
        ],
      }));

      const registry = join(dataDir, 'dashboard-daemons');
      mkdirSync(registry, { recursive: true });
      writeFileSync(join(registry, `${APP_ID}.json`), JSON.stringify({
        larkAppId: APP_ID,
        ipcPort: 19999,
        pid: daemon.pid,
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
        pid: dashboard.pid,
        alive: true,
        port: 7891,
      });
      expect(parsed.daemons).toHaveLength(1);
      expect(parsed.daemons[0]).toMatchObject({
        name: 'botmux-main',
        kind: 'daemon',
        appId: APP_ID,
        pid: daemon.pid,
        status: 'online',
        alive: true,
        restarts: 1,
        version: '3.99.0-test',
        ipcPort: 19999,
      });
      expect(parsed.daemons[0].larkWs).toContain('connected');
      expect(parsed.members).toHaveLength(2);
    } finally {
      for (const child of children) child.kill('SIGKILL');
    }
  }, 30_000);

  it('returns port: null without crashing when .dashboard-port is a directory or out of TCP port range', async () => {
    const dirCase = createHermeticHome();
    mkdirSync(join(dirCase.configDir, '.dashboard-port'));
    const dirRes = await runCli(dirCase.env, ['status', '--json']);
    expect(dirRes.status, dirRes.stderr).toBe(0);
    expect(JSON.parse(dirRes.stdout).dashboard.port).toBeNull();

    for (const invalidPort of ['0', '70000']) {
      const badCase = createHermeticHome();
      writeFileSync(join(badCase.configDir, '.dashboard-port'), invalidPort);
      const res = await runCli(badCase.env, ['status', '--json']);
      expect(res.status, res.stderr).toBe(0);
      expect(JSON.parse(res.stdout).dashboard.port, `port=${invalidPort}`).toBeNull();
    }
  }, 45_000);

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

  it('excludes external plugin services from daemons and reports pending dashboard while supervisor is alive without dashboard row', async () => {
    const { configDir, env } = createHermeticHome();
    // Spawn a real dummy supervisor process whose argv includes `__supervisor` so identity verification returns `exact`
    const { command: supCommand, args: supArgs } = tsEvalArgs('setInterval(() => {}, 10000)');
    const fakeSup = spawn(supCommand, [...supArgs, '__supervisor'], {
      stdio: 'ignore',
    });
    try {
      await new Promise(resolve => setTimeout(resolve, 150));
      writeFileSync(join(configDir, 'fleet-state.json'), JSON.stringify({
        supervisorPid: fakeSup.pid,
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
          {
            name: 'botmux-plugin-demo',
            appId: '',
            pid: process.pid,
            status: 'online',
            restarts: 0,
            lastExitCode: null,
            startedAt: '2026-12-20T00:00:02.000Z',
            external: true,
            configHash: 'sha256:plugin-demo',
          },
        ],
      }));

      const res = await runCli(env, ['status', '--json']);
      expect(res.status, res.stderr).toBe(0);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.ok).toBe(true);
      expect(parsed.running).toBe(true);
      expect(parsed.supervisor).toMatchObject({
        pid: fakeSup.pid,
        alive: true,
        verification: 'exact',
      });
      // Dashboard row not written yet while supervisor is alive -> tri-state pending/null, NOT stopped
      expect(parsed.dashboard).toMatchObject({
        name: 'botmux-dashboard',
        status: 'pending',
        running: null,
        comingUp: null,
        alive: null,
      });
      // Plugin service is classified as `plugin` and excluded from `daemons`
      expect(parsed.daemons.map((d: any) => d.name)).toEqual(['botmux-main']);
      const pluginMember = parsed.members.find((m: any) => m.name === 'botmux-plugin-demo');
      expect(pluginMember).toMatchObject({
        name: 'botmux-plugin-demo',
        kind: 'plugin',
      });
    } finally {
      fakeSup.kill('SIGKILL');
    }
  }, 30_000);
  it('attests member generation instead of trusting recycled PID liveness', async () => {
    const { configDir, env } = createHermeticHome();
    const { command, args } = tsEvalArgs('setInterval(() => {}, 10000)');
    const dashboard = spawn(command, [...args, '__dashboard'], { stdio: 'ignore' });
    try {
      await new Promise(resolve => setTimeout(resolve, 150));
      const pid = dashboard.pid!;
      const processStart = fleetProcessIdentityRuntime.readIdentity(pid);
      const pidNamespace = fleetProcessIdentityRuntime.readPidNamespace(pid);
      expect(processStart).toBeTruthy();
      const writeAndRead = async (identity: { processStart?: string; pidNamespace?: string } = {}) => {
        writeFileSync(join(configDir, 'fleet-state.json'), JSON.stringify({
          supervisorPid: 0,
          supervisorStartedAt: '',
          procs: [{
            // Deliberately no `entry`: real/legacy rows rely on the dashboard
            // process-name fallback rather than an explicit entry stamp.
            name: 'botmux-dashboard',
            appId: '',
            pid,
            status: 'online',
            restarts: 0,
            lastExitCode: null,
            startedAt: '2026-12-20T00:00:00.000Z',
            ...identity,
          }],
        }));
        const res = await runCli(env, ['status', '--json']);
        expect(res.status, res.stderr).toBe(0);
        return JSON.parse(res.stdout);
      };

      // The PID is alive and has the right argv marker, but its recorded birth
      // identity belongs to a different generation: this is PID reuse, not live.
      const recycled = await writeAndRead({ processStart: 'recorded-old-generation', pidNamespace });
      expect(recycled.supervisor.verification).toBe('stale');
      expect(recycled.running).toBe(false);
      expect(recycled.dashboard).toMatchObject({
        running: false,
        comingUp: false,
        status: 'dead?',
        alive: false,
      });

      // The exact same live process becomes provable only with its real birth
      // identity (and namespace where the platform provides one).
      const live = await writeAndRead({ processStart, pidNamespace });
      expect(live.running).toBe(true);
      expect(live.dashboard).toMatchObject({
        running: true,
        comingUp: true,
        status: 'online',
        alive: true,
      });

      // A legacy command-only match is still not enough to assert either live
      // or dead: the JSON surface must preserve an explicit unknown tri-state.
      const legacy = await writeAndRead();
      expect(legacy.running).toBeNull();
      expect(legacy.dashboard).toMatchObject({
        running: null,
        comingUp: null,
        status: 'unknown',
        alive: null,
      });
    } finally {
      dashboard.kill('SIGKILL');
    }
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

  it('preserves the original "daemon 可能尚未启动" hint on default logs while using target-specific hints for explicit flags', async () => {
    const { env } = createHermeticHome();
    const def = await runCli(env, ['logs', '--no-follow']);
    expect(def.status).toBe(0);
    expect(def.stderr).toContain('daemon 可能尚未启动');

    const maint = await runCli(env, ['logs', '--maintenance', '--no-follow']);
    expect(maint.status).toBe(0);
    expect(maint.stderr).toContain('maintenance-restart.log');
    expect(maint.stderr).toContain('相关进程可能尚未启动');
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

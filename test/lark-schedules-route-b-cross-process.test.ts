import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  createDaemonInternalApi,
  type DaemonInternalApiDeps,
} from '../src/dashboard/daemon-internal-api.js';
import {
  mutateOwnedSchedule,
  type OwnerScheduleExecutionPosition,
} from '../src/dashboard/schedule-owner-mutation.js';
import { spawnTsScript } from './helpers/ts-runner.js';

const CHILD = fileURLToPath(new URL('./helpers/schedules-card-write-child.ts', import.meta.url));
const SECRET = 'pr6636-cross-process-test-secret';

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), ms);
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

function close(server: Server): Promise<void> {
  return new Promise(resolve => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

interface ChildResult {
  appId: string;
  targetPosition: string;
  hasCard: boolean;
  toastType?: string;
  toastContent?: string;
}

function runChild(dashboardUrl: string, appId: string, target: string) {
  const child = spawnTsScript(CHILD, [dashboardUrl, appId, target, SECRET], {
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', chunk => { stdout += String(chunk); });
  child.stderr?.on('data', chunk => { stderr += String(chunk); });
  const result = new Promise<ChildResult>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => {
      if (code !== 0) {
        reject(new Error(`child ${appId} exited ${code}: ${stderr}`));
        return;
      }
      try { resolve(JSON.parse(stdout.trim()) as ChildResult); }
      catch (error) { reject(new Error(`invalid child output ${stdout}: ${String(error)}`)); }
    });
  });
  // A child can fail before the main assertion starts awaiting it. Mark the
  // rejection as observed without changing the result consumed by assertions.
  void result.catch(() => {});
  return { child, result };
}

describe('schedules card writes across daemon processes', () => {
  it('shares the owner-side write lock between two independent callback processes', async () => {
    let task = {
      id: 'sch_cross_process',
      name: 'shared schedule',
      prompt: 'check status',
      parsed: { kind: 'cron', display: '0 9 * * *', expr: '0 9 * * *' },
      enabled: true,
      deliver: 'origin',
      larkAppId: 'cli_owner_c',
      chatId: 'oc_shared',
      scope: 'chat',
      executionPosition: 'top-level',
      nextRunAt: '2026-06-09T13:00:00.000Z',
      lastStatus: 'ok',
    };
    let ownerPosts = 0;
    let releaseOwnerPost!: () => void;
    let markOwnerPostStarted!: () => void;
    const ownerPostGate = new Promise<void>(resolve => { releaseOwnerPost = resolve; });
    const ownerPostStarted = new Promise<void>(resolve => { markOwnerPostStarted = resolve; });

    const deps: DaemonInternalApiDeps = {
      secret: SECRET,
      getSessions: () => [],
      getSchedules: () => [task],
      resolveDashboardSettings: () => ({
        publicReadOnly: false,
        openTerminalInFeishu: false,
        vcMeetingAgent: { enabled: true },
        maintenance: {},
        localDevInstall: false,
      }),
      buildGroupsMatrix: async () => ({ chats: [], bots: [] }),
      settingsApplierDeps: {} as DaemonInternalApiDeps['settingsApplierDeps'],
      groupsActionDeps: {} as DaemonInternalApiDeps['groupsActionDeps'],
      proxyToDaemon: async (_owner, path, init) => {
        if (init.method !== 'POST') throw new Error(`unexpected ${init.method} ${path}`);
        const requested = JSON.parse(String(init.body ?? '{}')).executionPosition as OwnerScheduleExecutionPosition;
        const result = await mutateOwnedSchedule(task.id, 'delivery', requested, {
          getTask: () => task,
          effectiveAppId: () => 'cli_owner_c',
          setEnabled: () => { throw new Error('unexpected pause/resume'); },
          updateDelivery: async (_id, target) => {
            ownerPosts += 1;
            markOwnerPostStarted();
            await ownerPostGate;
            task = { ...task, executionPosition: target };
            return { ok: true, task };
          },
          toggleDelivery: () => { throw new Error('unexpected legacy toggle'); },
        });
        return Response.json(result.body, { status: result.status });
      },
      ownerOf: () => undefined,
      sessionExists: () => false,
      scheduleOwnerOf: id => id === task.id ? 'cli_owner_c' : undefined,
      scheduleExists: id => id === task.id,
    };
    const api = createDaemonInternalApi(deps);
    const server = createServer((req, res) => {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      void api.handle(req, res, new URL(req.url ?? '/', origin)).then(handled => {
        if (!handled) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'not_found' }));
        }
      }).catch(error => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
      });
    });

    const children: Array<ReturnType<typeof runChild>> = [];
    try {
      const port = await listen(server);
      const dashboardUrl = `http://127.0.0.1:${port}`;
      children.push(
        runChild(dashboardUrl, 'cli_caller_a', 'new-topic'),
        runChild(dashboardUrl, 'cli_caller_b', 'task'),
      );
      const results = children.map(child => child.result);

      await withTimeout(ownerPostStarted, 10_000, 'first owner POST');
      // The first owner mutation is held inside the owner-side lock. The other
      // process must finish with a busy response before we release that write.
      await withTimeout(Promise.race(results), 10_000, 'concurrent busy response');
      releaseOwnerPost();
      const settled = await withTimeout(Promise.all(results), 10_000, 'both callback processes');

      expect(ownerPosts).toBe(1);
      expect(settled.filter(result => result.hasCard)).toHaveLength(1);
      const busy = settled.find(result => !result.hasCard);
      expect(busy?.toastType).toBe('error');
      expect(busy?.toastContent).toContain('schedule_write_busy');
    } finally {
      releaseOwnerPost();
      await Promise.allSettled(children.map(child => child.result));
      for (const child of children) child.child.kill();
      if (server.listening) await close(server);
    }
  }, 30_000);
});

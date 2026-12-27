import { afterEach, describe, expect, it, vi } from 'vitest';
import { DashboardUpdateOperations } from '../src/dashboard/update-operations.js';
import { fetchBotmuxUpdate, updateAndRestartBotmux } from '../src/dashboard/web/update-action.js';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSyncBunTsEvalWithRepoImports } from './helpers/ts-runner.js';

afterEach(() => vi.useRealTimers());

const json = (status: number, body: unknown): Response => Response.json(body, { status });

describe('Dashboard update recovery across interruptions', () => {
  it('rejects manual restart during install and pins its original target across configuration changes', () => {
    const root = mkdtempSync(join(tmpdir(), 'update-recovery-http-'));
    const home = join(root, 'home');
    const config = join(home, '.botmux');
    const data = join(config, 'data');
    mkdirSync(data, { recursive: true });
    writeFileSync(join(config, 'bots.json'), '[]');
    writeFileSync(join(config, '.data-dir'), data, { mode: 0o600 });
    try {
      const child = spawnSyncBunTsEvalWithRepoImports(`
        import { mock } from 'bun:test';
        import { readFileSync, writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { homedir } from 'node:os';
        import { loopbackFetch } from './src/core/loopback-fetch.js';
        import { loadOrCreatePersistedToken } from './src/dashboard/auth.js';
        import { hasActiveRestartLease } from './src/services/restart-intent-store.js';
        const config = join(homedir(), '.botmux');
        const originalTarget = join(config, 'candidate-a');
        let configuredTarget = originalTarget;
        let now = 0;
        const timers = [];
        const wait = ms => new Promise(resolve => timers.push({ at: now + ms, resolve }));
        const advance = async ms => {
          now += ms;
          for (const timer of timers.splice(0)) {
            if (timer.at <= now) timer.resolve(); else timers.push(timer);
          }
          await Promise.resolve();
        };
        const info = { ...await import('./src/utils/install-info.js') };
        mock.module('./src/utils/install-info.js', () => ({ ...info, isLocalDevInstall: () => false }));
        const operations = { ...await import('./src/dashboard/update-operations.js') };
        mock.module('./src/dashboard/update-operations.js', () => ({ ...operations,
          DashboardUpdateOperations: class extends operations.DashboardUpdateOperations {
            constructor(options) { super({ ...options, now: () => now }); }
          },
        }));
        const installedTargets = [];
        const binary = { ...await import('./src/core/binary-self-update.js') };
        mock.module('./src/core/binary-self-update.js', () => ({ ...binary,
          currentUpdateStrategy: () => ({ kind: 'self-replace', target: configuredTarget }),
          applyStandaloneUpdate: async (version, request) => {
            installedTargets.push(request.target);
            await wait(180000);
            writeFileSync(request.target, '#!/bin/sh\\nprintf "' + version + '\\n"\\n', { mode: 0o700 });
            return { skipped: false, source: 'github-release' };
          },
        }));
        const check = { ...await import('./src/core/update-check.js') };
        mock.module('./src/core/update-check.js', () => ({ ...check,
          fetchReleaseLatestVersion: async () => ({ version: '3.94.0', source: 'public' }),
        }));
        const maintenance = { ...await import('./src/core/maintenance.js') };
        const launched = [];
        mock.module('./src/core/maintenance.js', () => ({ ...maintenance,
          spawnDetachedRestart: (...args) => { launched.push(args); return { pid: 12345 }; },
        }));
        const token = loadOrCreatePersistedToken(join(config, '.dashboard-token'));
        await import('./src/index-dashboard.js');
        let port;
        while (!port) {
          try { port = Number(readFileSync(join(config, '.dashboard-port'), 'utf8')); }
          catch { await new Promise(resolve => setTimeout(resolve, 10)); }
        }
        async function request(path, method = 'GET', body) {
          const response = await loopbackFetch('http://127.0.0.1:' + port + path, {
            method, headers: { cookie: 'botmux_dashboard_token=' + token,
              ...(body ? { 'content-type': 'application/json' } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(5000),
          });
          return { status: response.status, body: await response.json() };
        }
        const id = '77af2138-1c57-4a47-92f4-102793a6fbe1';
        const path = '/api/update/run?async=1&operationId=' + id;
        const ack = await request(path, 'POST');
        while (!installedTargets.length) await new Promise(resolve => setTimeout(resolve, 1));
        await advance(60000);
        configuredTarget = join(config, 'candidate-b');
        const earlyRestart = await request('/api/update/restart', 'POST');
        const syncBusy = await request('/api/update/run', 'POST');
        const duplicate = await request(path, 'POST');
        const busy = await request('/api/update/run?async=1&operationId=44af2138-1c57-4a47-92f4-102793a6fbe1', 'POST');
        const running = await request('/api/update/operations/' + id);
        await advance(120000);
        let completed;
        for (let n = 0; n < 100; n++) {
          completed = await request('/api/update/operations/' + id);
          if (completed.body.state !== 'running') break;
          await new Promise(resolve => setTimeout(resolve, 1));
        }
        writeFileSync(originalTarget, '#!/bin/sh\\nprintf "3.92.0\\n"\\n', { mode: 0o700 });
        const poisonedRestart = await request('/api/update/restart', 'POST');
        const leaseAfterRejection = hasActiveRestartLease();
        writeFileSync(originalTarget, '#!/bin/sh\\nprintf "3.94.0\\n"\\n', { mode: 0o700 });
        const restarted = await request('/api/update/restart', 'POST', { update: { oldVersion: '3.91.0', newVersion: '3.94.0' } });
        await new Promise(resolve => setTimeout(resolve, 10));
        const repeatRestart = await request('/api/update/restart', 'POST');
        const retained = await request('/api/update/operations/' + id);
        console.log('PROBE_HTTP=' + JSON.stringify({ now, ack, earlyRestart, syncBusy, duplicate, busy, running,
          completed, poisonedRestart, leaseAfterRejection, restarted, repeatRestart, installedTargets,
          launchedTargets: launched.map(args => args[3]), retained, launches: launched.length }));
        process.exit(0);
      `, { cwd: process.cwd(), encoding: 'utf8', timeout: 25000, killSignal: 'SIGKILL', env: {
        ...process.env, HOME: home, USERPROFILE: home, SESSION_DATA_DIR: data,
        BOTS_CONFIG: join(config, 'bots.json'), BOTMUX_DASHBOARD_PORT: '0',
        BOTMUX_DASHBOARD_HOST: '127.0.0.1', BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
      } });
      expect(child.status, String(child.stderr)).toBe(0);
      const line = String(child.stdout).split('\n').find(value => value.startsWith('PROBE_HTTP='));
      expect(line, String(child.stdout)).toBeDefined();
      const result = JSON.parse(line!.slice('PROBE_HTTP='.length));
      expect(result).toMatchObject({
        now: 180000, ack: { status: 202 }, earlyRestart: { status: 409 }, syncBusy: { status: 409 },
        duplicate: { status: 202 }, busy: { status: 409 }, running: { body: { state: 'running' } },
        completed: { body: { state: 'completed', result: { status: 200, body: { newVersion: '3.94.0' } } } },
        poisonedRestart: { status: 409, body: { error: 'binary_restart_target_changed' } },
        leaseAfterRejection: false, restarted: { status: 202 }, repeatRestart: { status: 202, body: { alreadyScheduled: true } },
        retained: { body: { state: 'completed', result: { status: 200 } } }, launches: 1,
      });
      expect(result.installedTargets).toEqual([join(config, 'candidate-a')]);
      expect(result.launchedTargets).toEqual([join(config, 'candidate-a')]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('restart rejects after a reserved update when its body arrives slowly', () => {
    const root = mkdtempSync(join(tmpdir(), 'update-restart-race-'));
    const home = join(root, 'home');
    const config = join(home, '.botmux');
    const data = join(config, 'data');
    mkdirSync(data, { recursive: true });
    writeFileSync(join(config, 'bots.json'), '[]');
    writeFileSync(join(config, '.data-dir'), data, { mode: 0o600 });
    try {
      const child = spawnSyncBunTsEvalWithRepoImports(`
        import { mock } from 'bun:test';
        import { readFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { homedir } from 'node:os';
        import http from 'node:http';
        import { loopbackFetch } from './src/core/loopback-fetch.js';
        import { loadOrCreatePersistedToken } from './src/dashboard/auth.js';
        const config = join(homedir(), '.botmux');
        let releaseVersion;
        const versionGate = new Promise(resolve => { releaseVersion = resolve; });
        const info = { ...await import('./src/utils/install-info.js') };
        mock.module('./src/utils/install-info.js', () => ({ ...info, isLocalDevInstall: () => false }));
        const binary = { ...await import('./src/core/binary-self-update.js') };
        const installedTargets = [];
        mock.module('./src/core/binary-self-update.js', () => ({ ...binary,
          currentUpdateStrategy: () => ({ kind: 'self-replace', target: join(config, 'candidate') }),
          applyStandaloneUpdate: async (version, request) => {
            installedTargets.push(request.target);
            return { skipped: false, source: 'github-release' };
          },
        }));
        const updateCheck = { ...await import('./src/core/update-check.js') };
        mock.module('./src/core/update-check.js', () => ({ ...updateCheck,
          fetchReleaseLatestVersion: async () => { await versionGate; return { version: '3.94.0', source: 'public' }; },
        }));
        const maintenance = { ...await import('./src/core/maintenance.js') };
        const launched = [];
        mock.module('./src/core/maintenance.js', () => ({ ...maintenance,
          spawnDetachedRestart: (...args) => { launched.push(args); return { pid: 12345 }; },
        }));
        const token = loadOrCreatePersistedToken(join(config, '.dashboard-token'));
        await import('./src/index-dashboard.js');
        let port;
        while (!port) {
          try { port = Number(readFileSync(join(config, '.dashboard-port'), 'utf8')); }
          catch { await new Promise(resolve => setTimeout(resolve, 10)); }
        }
        const cookie = 'botmux_dashboard_token=' + token;
        const requestJson = async (path, method = 'GET', body) => {
          const response = await loopbackFetch('http://127.0.0.1:' + port + path, {
            method, headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(5000),
          });
          return { status: response.status, body: await response.json().catch(() => ({})) };
        };
        const restartPayload = JSON.stringify({ update: { oldVersion: '3.91.0', newVersion: '3.94.0' } });
        let restartStatus = 0;
        const restartDone = new Promise(resolve => {
          const req = http.request({ host: '127.0.0.1', port, path: '/api/update/restart', method: 'POST',
            headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(restartPayload), cookie } }, res => {
            restartStatus = res.statusCode;
            res.resume();
            res.on('end', resolve);
          });
          req.on('error', resolve);
          req.write(restartPayload.slice(0, 12));
          globalThis.__slowRestart = req;
        });
        await new Promise(resolve => setTimeout(resolve, 500));
        const id = '77af2138-1c57-4a47-92f4-102793a6fbe1';
        const ack = await requestJson('/api/update/run?async=1&operationId=' + id, 'POST');
        await new Promise(resolve => setTimeout(resolve, 150));
        globalThis.__slowRestart.write(restartPayload.slice(12));
        globalThis.__slowRestart.end();
        await restartDone;
        releaseVersion();
        let op;
        for (let n = 0; n < 100; n++) {
          op = await requestJson('/api/update/operations/' + id);
          if (op.body.state === 'completed') break;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        console.log('PROBE_RESTART_RACE=' + JSON.stringify({ ack, restartStatus, launches: launched.length, installedTargets, op }));
        process.exit(0);
      `, { cwd: process.cwd(), encoding: 'utf8', timeout: 25000, killSignal: 'SIGKILL', env: {
        ...process.env, HOME: home, USERPROFILE: home, SESSION_DATA_DIR: data,
        BOTS_CONFIG: join(config, 'bots.json'), BOTMUX_DASHBOARD_PORT: '0',
        BOTMUX_DASHBOARD_HOST: '127.0.0.1', BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
      } });
      expect(child.status, String(child.stderr)).toBe(0);
      const line = String(child.stdout).split('\n').find(value => value.startsWith('PROBE_RESTART_RACE='));
      expect(line, String(child.stdout)).toBeDefined();
      const result = JSON.parse(line!.slice('PROBE_RESTART_RACE='.length));
      expect(result).toMatchObject({
        ack: { status: 202 }, restartStatus: 409, launches: 0,
        installedTargets: [join(config, 'candidate')],
        op: { body: { state: 'completed', result: { status: 200 } } },
      });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('rollback rechecks a reserved update after its version lookup', () => {
    const root = mkdtempSync(join(tmpdir(), 'update-rollback-race-'));
    const home = join(root, 'home');
    const config = join(home, '.botmux');
    const data = join(config, 'data');
    mkdirSync(data, { recursive: true });
    writeFileSync(join(config, 'bots.json'), '[]');
    writeFileSync(join(config, '.data-dir'), data, { mode: 0o600 });
    try {
      const child = spawnSyncBunTsEvalWithRepoImports(`
        import { mock } from 'bun:test';
        import { readFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { homedir } from 'node:os';
        import { loopbackFetch } from './src/core/loopback-fetch.js';
        import { loadOrCreatePersistedToken } from './src/dashboard/auth.js';
        const config = join(homedir(), '.botmux');
        let releaseRollback;
        const rollbackGate = new Promise(resolve => { releaseRollback = resolve; });
        let releaseVersion;
        const versionGate = new Promise(resolve => { releaseVersion = resolve; });
        const info = { ...await import('./src/utils/install-info.js') };
        mock.module('./src/utils/install-info.js', () => ({ ...info, isLocalDevInstall: () => false }));
        const binary = { ...await import('./src/core/binary-self-update.js') };
        const installedTargets = [];
        mock.module('./src/core/binary-self-update.js', () => ({ ...binary,
          currentUpdateStrategy: () => ({ kind: 'self-replace', target: join(config, 'candidate') }),
          applyStandaloneUpdate: async (version, request) => { installedTargets.push(request.target); return { skipped: false }; },
          replaceStandaloneBinary: async (version, target) => { installedTargets.push(target); },
        }));
        const updateCheck = { ...await import('./src/core/update-check.js') };
        mock.module('./src/core/update-check.js', () => ({ ...updateCheck,
          compareVersions: () => -1,
          fetchReleaseLatestVersion: async () => { await versionGate; return { version: '3.94.0', source: 'public' }; },
          fetchRollbackVersions: async () => {
            await rollbackGate;
            return { ok: true, versions: [{ version: '3.90.0' }] };
          },
        }));
        const maintenance = { ...await import('./src/core/maintenance.js') };
        const launched = [];
        mock.module('./src/core/maintenance.js', () => ({ ...maintenance,
          spawnDetachedRestart: (...args) => { launched.push(args); return { pid: 12345 }; },
        }));
        const token = loadOrCreatePersistedToken(join(config, '.dashboard-token'));
        await import('./src/index-dashboard.js');
        let port;
        while (!port) {
          try { port = Number(readFileSync(join(config, '.dashboard-port'), 'utf8')); }
          catch { await new Promise(resolve => setTimeout(resolve, 10)); }
        }
        const cookie = 'botmux_dashboard_token=' + token;
        const requestJson = async (path, method = 'GET', body) => {
          const response = await loopbackFetch('http://127.0.0.1:' + port + path, {
            method, headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(5000),
          });
          return { status: response.status, body: await response.json().catch(() => ({})) };
        };
        const rollbackPromise = requestJson('/api/update/rollback', 'POST', { version: '3.90.0' });
        await new Promise(resolve => setTimeout(resolve, 500));
        const id = '77af2138-1c57-4a47-92f4-102793a6fbe1';
        const ack = await requestJson('/api/update/run?async=1&operationId=' + id, 'POST');
        await new Promise(resolve => setTimeout(resolve, 100));
        releaseRollback();
        const rollback = await rollbackPromise;
        releaseVersion();
        let op;
        for (let n = 0; n < 100; n++) {
          op = await requestJson('/api/update/operations/' + id);
          if (op.body.state === 'completed') break;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        console.log('PROBE_ROLLBACK_RACE=' + JSON.stringify({ ack, rollback, launches: launched.length, installedTargets, op }));
        process.exit(0);
      `, { cwd: process.cwd(), encoding: 'utf8', timeout: 25000, killSignal: 'SIGKILL', env: {
        ...process.env, HOME: home, USERPROFILE: home, SESSION_DATA_DIR: data,
        BOTS_CONFIG: join(config, 'bots.json'), BOTMUX_DASHBOARD_PORT: '0',
        BOTMUX_DASHBOARD_HOST: '127.0.0.1', BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
      } });
      expect(child.status, String(child.stderr)).toBe(0);
      const line = String(child.stdout).split('\n').find(value => value.startsWith('PROBE_ROLLBACK_RACE='));
      expect(line, String(child.stdout)).toBeDefined();
      const result = JSON.parse(line!.slice('PROBE_ROLLBACK_RACE='.length));
      expect(result).toMatchObject({
        ack: { status: 202 }, rollback: { status: 409 }, launches: 0,
        installedTargets: [join(config, 'candidate')],
        op: { body: { state: 'completed', result: { status: 200 } } },
      });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('survives duplicate requests and polling through a three-minute installer', async () => {
    vi.useFakeTimers();
    const operations = new DashboardUpdateOperations();
    let installs = 0;
    let starts = 0;
    let reads = 0;
    let restarts = 0;
    let id = '';
    const execute = async () => {
      installs++;
      await new Promise(resolve => setTimeout(resolve, 180_000));
      return { status: 200, body: { ok: true, oldVersion: '3.91.0', newVersion: '3.94.0', changed: true } };
    };
    const fetchImpl = async (path: string): Promise<Response> => {
      if (path.startsWith('/api/update/run')) {
        starts++;
        id = new URL(path, 'http://probe').searchParams.get('operationId')!;
        const result = operations.start(id, '', execute);
        return json(result.status, result.body);
      }
      if (path.startsWith('/api/update/operations/')) {
        reads++;
        const result = operations.get(id);
        return json(result.status, result.body);
      }
      if (path === '/api/update/restart') { restarts++; return json(202, { ok: true }); }
      throw new Error(path);
    };
    const result = updateAndRestartBotmux(fetchImpl);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(operations.start(id, '', execute).status).toBe(202);
    expect(operations.start('other', '', execute).status).toBe(409);
    expect(installs).toBe(1);
    expect(restarts).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await result).toMatchObject({ newVersion: '3.94.0', restarted: true });
    expect({ installs, starts, restarts }).toEqual({ installs: 1, starts: 1, restarts: 1 });
    expect(reads).toBeGreaterThan(60);
    expect(operations.start(id, 'changed-config', execute).status).toBe(409);
  });

  it('keeps process-restart result loss unknown even when the detached installer finishes', async () => {
    vi.useFakeTimers();
    let operations = new DashboardUpdateOperations();
    let installs = 0;
    let installed = false;
    let starts = 0;
    let restarts = 0;
    let id = '';
    const fetchImpl = async (path: string): Promise<Response> => {
      if (path.startsWith('/api/update/run')) {
        starts++;
        id = new URL(path, 'http://probe').searchParams.get('operationId')!;
        const result = operations.start(id, '', async () => {
          installs++;
          await new Promise(resolve => setTimeout(resolve, 180_000));
          installed = true;
          return { status: 200, body: { ok: true, oldVersion: '3.91.0', newVersion: '3.94.0', changed: true } };
        });
        return json(result.status, result.body);
      }
      if (path.startsWith('/api/update/operations/')) {
        const result = operations.get(id);
        return json(result.status, result.body);
      }
      restarts++;
      return json(202, { ok: true });
    };
    const result = updateAndRestartBotmux(fetchImpl).catch(error => ({ code: error.code }));
    await vi.advanceTimersByTimeAsync(30_000);
    operations = new DashboardUpdateOperations();
    await vi.advanceTimersByTimeAsync(570_000);
    expect(await result).toEqual({ code: 'update_result_unknown' });
    expect({ installed, installs, starts, restarts }).toEqual({ installed: true, installs: 1, starts: 1, restarts: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves installed success after a restart HTTP rejection', async () => {
    vi.useFakeTimers();
    const operations = new DashboardUpdateOperations();
    let id = '';
    const fetchImpl = async (path: string): Promise<Response> => {
      if (path.startsWith('/api/update/run')) {
        id = new URL(path, 'http://probe').searchParams.get('operationId')!;
        const result = operations.start(id, '', async () => ({ status: 200, body: {
          ok: true, oldVersion: '3.91.0', newVersion: '3.94.0', changed: true,
        } }));
        return json(result.status, result.body);
      }
      if (path.startsWith('/api/update/operations/')) {
        const result = operations.get(id);
        return json(result.status, result.body);
      }
      return json(409, { ok: false, error: 'binary_restart_target_changed' });
    };
    const result = updateAndRestartBotmux(fetchImpl);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toMatchObject({ newVersion: '3.94.0', restarted: false, restartError: 'binary_restart_target_changed' });
  });

  it('preserves installed success when the restart acknowledgement is lost', async () => {
    vi.useFakeTimers();
    const operations = new DashboardUpdateOperations();
    let id = '';
    let installs = 0;
    let starts = 0;
    let restarts = 0;
    const fetchImpl = async (path: string): Promise<Response> => {
      if (path.startsWith('/api/update/run')) {
        starts++;
        id = new URL(path, 'http://probe').searchParams.get('operationId')!;
        const result = operations.start(id, '', async () => {
          installs++;
          return { status: 200, body: { ok: true, oldVersion: '3.91.0', newVersion: '3.94.0', changed: true } };
        });
        return json(result.status, result.body);
      }
      if (path.startsWith('/api/update/operations/')) {
        const result = operations.get(id);
        return json(result.status, result.body);
      }
      restarts++;
      throw new TypeError('Failed to fetch');
    };
    const outcome = updateAndRestartBotmux(fetchImpl).then(value => ({ value }), error => ({ error: error.message }));
    await vi.advanceTimersByTimeAsync(1000);
    const result = await outcome;
    expect(result).toMatchObject({ value: { newVersion: '3.94.0', restarted: false, restartError: 'Failed to fetch' } });
  });

  it.each(['ack', 'poll'])('recovers a stalled %s response body within the per-request budget', async stage => {
    vi.useFakeTimers();
    let id = '';
    let reads = 0;
    let starts = 0;
    const hanging = (): Response => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"ok":true,')); },
    }), { status: stage === 'ack' ? 202 : 200, headers: { 'content-type': 'application/json' } });
    const fetchImpl = async (path: string): Promise<Response> => {
      if (path.startsWith('/api/update/run')) {
        starts++;
        id = new URL(path, 'http://probe').searchParams.get('operationId')!;
        return stage === 'ack' ? hanging() : json(202, { ok: true, operationId: id });
      }
      reads++;
      if (stage === 'poll' && reads === 1) return hanging();
      return json(200, { ok: true, operationId: id, state: 'completed', result: {
        status: 200, body: { ok: true, oldVersion: '3.91.0', newVersion: '3.94.0', changed: true },
      } });
    };
    let settled = false;
    const pending = fetchBotmuxUpdate(fetchImpl).then(async response => ({ value: await response.json() }), error => ({ code: error.code }))
      .then(result => { settled = true; return result; });
    await vi.advanceTimersByTimeAsync(16_000);
    const snapshot = { starts, reads, settled, timers: vi.getTimerCount() };
    await vi.advanceTimersByTimeAsync(584_000);
    const result = await pending;
    expect(snapshot.settled).toBe(true);
    expect(result).toMatchObject({ value: { newVersion: '3.94.0' } });
  });
});

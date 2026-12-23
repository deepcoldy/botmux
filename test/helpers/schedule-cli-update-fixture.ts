import { createServer, type Server } from 'node:http';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { isBunRuntime, spawnTsScript } from './ts-runner.js';
import { useWorkerTestModulesCleanup, workerTestModules, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS } from './worker-test-modules.js';
import { seedPersistedSessionRows } from './session-store-disk.js';
import { readRequestBodyJson } from './read-request-body.js';
import { managedOriginCapabilityPath, replaceManagedOriginCapabilityFile } from '../../src/core/managed-origin-capability.js';
import { MANAGED_ORIGIN_PROOF_DOMAIN, writeManagedOriginAttestationProof, type ManagedOriginAttestation } from '../../src/core/managed-origin-attestation.js';
import { SCHEDULE_DELEGATED_ADD_ROUTE, SCHEDULE_MANAGED_MUTATE_ROUTE } from '../../src/core/dispatch-user-delegation.js';


export const app = 'cli_schedule';
export const sid = 'schedule-session';
const channel = '77'.repeat(32);
const capability = 'ab'.repeat(32);
const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));


// Batch concurrent tests into pairs behind an afterAll hook barrier so bare
// `bun test` (default --max-concurrency=20) never starts later batches'
// per-test timeouts while earlier batches are running — zero semaphore queueing.
type BatchedEachFn<T> = T extends readonly unknown[] ? (...args: T) => unknown : (arg: T) => unknown;
interface BatchedIt {
  (name: string, fn: () => unknown, timeout?: number): void;
  each<const T>(rows: readonly T[]): (name: string, fn: BatchedEachFn<T>, timeout?: number) => void;
  skipIf(condition: boolean): {
    (name: string, fn: () => unknown, timeout?: number): void;
    each<const T>(rows: readonly T[]): (name: string, fn: BatchedEachFn<T>, timeout?: number) => void;
  };
}
export function describeBatched(title: string, batchSize: number, body: (test: BatchedIt) => void): void {
  const queue: Array<() => void> = [];
  const makeEach = (skip: boolean) => <const T>(rows: readonly T[]) =>
    (name: string, fn: BatchedEachFn<T>, timeout?: number) => {
      for (const row of rows) {
        queue.push(() => {
          const target = skip ? it.skipIf(true) : it;
          target.concurrent.each([row] as readonly T[])(name, fn as (...args: any[]) => unknown, timeout);
        });
      }
    };
  const batchedIt: BatchedIt = Object.assign(
    (name: string, fn: () => unknown, timeout?: number) => {
      queue.push(() => { it.concurrent(name, fn as () => Promise<void> | void, timeout); });
    },
    {
      each: makeEach(false),
      skipIf: (condition: boolean) => Object.assign(
        (name: string, fn: () => unknown, timeout?: number) => {
          queue.push(() => { it.skipIf(condition).concurrent(name, fn as () => Promise<void> | void, timeout); });
        },
        { each: makeEach(condition) },
      ),
    },
  );
  body(batchedIt);
  describe(title, () => {
    for (let i = 0; i < queue.length; i += batchSize) {
      const slice = queue.slice(i, i + batchSize);
      describe(`batch ${Math.floor(i / batchSize) + 1}`, () => {
        afterAll(() => {});
        for (const register of slice) register();
      });
    }
  });
}

export function setupScheduleCliUpdateTests() {
  // Precompile src/ once under Node (Vitest) to avoid ~75 cold tsx transforms;
  // Bun executes src/cli.ts natively without compilation overhead.
  let compiledModules: ReturnType<typeof workerTestModules> | undefined;
  useWorkerTestModulesCleanup();
  beforeAll(() => {
    if (!isBunRuntime()) compiledModules = workerTestModules();
  }, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS);

  const liveRoots = new Set<string>();
  const liveServers = new Set<Server>();
  const liveChildren = new Set<ChildProcess>();

  afterAll(async () => {
    for (const child of liveChildren) {
      try { child.kill('SIGKILL'); } catch { /* exited */ }
    }
    liveChildren.clear();
    for (const server of liveServers) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    liveServers.clear();
    for (const root of liveRoots) rmSync(root, { recursive: true, force: true });
    liveRoots.clear();
  });

  function createFixture() {
    const root = mkdtempSync(join(tmpdir(), 'schedule-cli-update-'));
    liveRoots.add(root);
    const ownedServers: Server[] = [];
    const ownedChildren = new Set<ChildProcess>();
    const dataDir = join(root, '.botmux', 'data');
    const storeDir = join(root, '.botmux', 'bots', app);
    mkdirSync(storeDir, { recursive: true });
    const path = join(storeDir, 'schedules.json');
    const task = { id: 'aabbccdd', name: 'daily', schedule: '0 12 * * *',
      parsed: { kind: 'cron', expr: '0 12 * * *', display: 'daily' }, prompt: 'old prompt',
      workingDir: root, chatId: 'oc_chat', larkAppId: app, scope: 'chat', executionPosition: 'new-topic', deliver: 'origin',
      enabled: false, disabledReason: 'manual', createdAt: '2026-01-01T00:00:00.000Z',
      nextRunAt: '2030-01-01T04:00:00.000Z', lastRunAt: '2026-01-01T04:00:00.000Z',
      lastStatus: 'ok', lastRunId: 'previous-run', ownerOpenId: 'ou_owner', ownerUnionId: 'on_owner' };
    writeFileSync(path, JSON.stringify({ [task.id]: task }));
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir,
      BOTMUX_LARK_APP_ID: app, NO_COLOR: '1' };
    const run = (args: string[]) => {
      const child = compiledModules
        ? compiledModules.spawn(compiledModules.path('cli.ts'), ['schedule', ...args], {
            cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'],
          })
        : spawnTsScript(cli, ['schedule', ...args], {
            cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'],
          });
      ownedChildren.add(child);
      liveChildren.add(child);
      let output = '';
      child.stdout!.on('data', data => { output += data; });
      child.stderr!.on('data', data => { output += data; });
      return new Promise<{ code: number | null; output: string }>((resolve, reject) => {
        const cleanup = () => { ownedChildren.delete(child); liveChildren.delete(child); };
        child.on('error', err => { cleanup(); reject(err); });
        child.on('close', code => { cleanup(); resolve({ code, output }); });
      });
    };
    const registerServer = (server: Server) => { ownedServers.push(server); liveServers.add(server); };
    const dispose = async () => {
      for (const child of ownedChildren) {
        try { child.kill('SIGKILL'); } catch { /* exited */ }
        liveChildren.delete(child);
      }
      ownedChildren.clear();
      for (const server of ownedServers.splice(0)) {
        liveServers.delete(server);
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
      liveRoots.delete(root);
      rmSync(root, { recursive: true, force: true });
    };
    return { root, dataDir, path, task, env, run, registerServer, dispose,
      read: () => JSON.parse(readFileSync(path, 'utf8')),
      /** Answer `update` like a daemon from before frequency edits: ignore the
       *  `schedule` field and reply without a task receipt. */
      preFrequencyDaemon: false };
  }

  type Fixture = ReturnType<typeof createFixture>;

  async function withFixture(body: (f: Fixture) => Promise<void>): Promise<void> {
    const f = createFixture();
    try { await body(f); }
    finally { await f.dispose(); }
  }

  async function managed(
    f: Fixture,
    customize?: (proof: ManagedOriginAttestation, index: number) => void,
    managedTurnId = 'om_live',
    observedRequests?: Array<Record<string, unknown>>,
    refuseWith?: string,
    legacyReceipt = false,
  ) {
    seedPersistedSessionRows(f.dataDir, app, { [sid]: {
      sessionId: sid, status: 'active', larkAppId: app, chatId: 'oc_chat', rootMessageId: 'om_root',
      scope: 'thread', chatType: 'group', workingDir: f.root, cliId: 'codex',
      quoteTargetId: managedTurnId, lastCallerOpenId: 'ou_owner',
    } });
    let calls = 0;
    const server = createServer(async (req, res) => {
      const request = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
      if (!request) { res.statusCode = 400; return res.end(JSON.stringify({ ok: false, error: 'bad_json' })); }
      observedRequests?.push(request);
      const proof: ManagedOriginAttestation = { sessionId: sid, turnId: managedTurnId, callerOpenId: 'ou_owner',
        larkAppId: app, requiresCodexAppLedger: false, scheduleCreator: { ok: true, ownerUnionId: 'on_owner' },
        scheduleOperator: { ok: true } };
      calls++;
      customize?.(proof, calls);
      if (refuseWith && (req.url === SCHEDULE_DELEGATED_ADD_ROUTE || req.url === SCHEDULE_MANAGED_MUTATE_ROUTE)) {
        res.statusCode = 403;
        return res.end(JSON.stringify({ ok: false, error: refuseWith }));
      }
      if (req.url === SCHEDULE_DELEGATED_ADD_ROUTE) {
        if (proof.turnId !== managedTurnId) {
          res.statusCode = 409;
          return res.end(JSON.stringify({ ok: false, error: 'provenance changed before write' }));
        }
        if (proof.larkAppId !== app) {
          res.statusCode = 403;
          return res.end(JSON.stringify({ ok: false, error: 'schedule creator bot does not match the session' }));
        }
        if (proof.scheduleCreator?.ok !== true) {
          res.statusCode = 401;
          return res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        }
        const created = { ...request.task, parsed: { kind: 'cron', expr: request.task.schedule, display: 'daily' },
          ownerOpenId: 'ou_owner', ownerUnionId: 'on_owner', enabled: true,
          createdAt: '2026-09-28T00:00:00.000Z' };
        const rows = f.read(); rows[created.id] = created; writeFileSync(f.path, JSON.stringify(rows));
        res.statusCode = 201;
        return res.end(JSON.stringify({ ok: true, task: created }));
      }
      if (req.url === SCHEDULE_MANAGED_MUTATE_ROUTE) {
        if (proof.turnId !== managedTurnId) {
          res.statusCode = 409;
          return res.end(JSON.stringify({ ok: false, error: 'provenance changed before write' }));
        }
        if (proof.larkAppId !== app) {
          res.statusCode = 403;
          return res.end(JSON.stringify({ ok: false, error: 'schedule creator bot does not match the session' }));
        }
        if (proof.scheduleOperator?.ok !== true) {
          res.statusCode = 403;
          return res.end(JSON.stringify({ ok: false, error: 'current turn caller is not an allowed bot operator' }));
        }
        const taskId = request.id === 'self'
          ? /^schedule:([0-9a-z_]{1,50}):/.exec(managedTurnId)?.[1]
          : request.id;
        const rows = f.read();
        const current = taskId ? rows[taskId] : undefined;
        if (!current) {
          res.statusCode = 404;
          return res.end(JSON.stringify({ ok: false, error: 'schedule_not_found' }));
        }
        if (request.action === 'remove') delete rows[taskId!];
        else if (request.action === 'pause') rows[taskId!] = { ...current, enabled: false, disabledReason: 'manual', manualRunRequested: undefined };
        else if (request.action === 'resume') rows[taskId!] = { ...current, enabled: true, disabledReason: undefined, manualRunRequested: undefined };
        else if (request.action === 'run') {
          if (!current.enabled) {
            res.statusCode = 409;
            return res.end(JSON.stringify({ ok: false, error: 'schedule_task_disabled' }));
          }
          rows[taskId!] = { ...current, manualRunRequested: true };
        } else {
          // update: prompt and/or work-calendar fields, mirroring daemon normalization;
          // like the daemon, only an expression that differs is re-parsed
          const patch: Record<string, unknown> = {};
          if (typeof request.prompt === 'string') patch.prompt = request.prompt;
          if (request.calendar !== undefined) {
            patch.calendar = request.calendar === null ? undefined : request.calendar;
            if (request.calendar === null) patch.calendarDayType = undefined;
          }
          if (request.calendarDayType !== undefined) {
            patch.calendarDayType = current.calendar ? request.calendarDayType : undefined;
          }
          if (typeof request.schedule === 'string' && !f.preFrequencyDaemon && request.schedule !== current.schedule) {
            patch.schedule = request.schedule;
            patch.parsed = { kind: 'interval', minutes: 240, display: '每 4 小时' };
            patch.nextRunAt = '2030-01-01T08:00:00.000Z';
          }
          // Mirror the daemon's boolean normalization: off removes the key.
          if (typeof request.silent === 'boolean') patch.silent = request.silent ? true : undefined;
          rows[taskId!] = { ...current, ...patch };
        }
        writeFileSync(f.path, JSON.stringify(rows));
        const updated = rows[taskId!];
        return res.end(JSON.stringify(request.action === 'update' && !f.preFrequencyDaemon
          ? { ok: true, task: { schedule: updated.schedule, display: updated.parsed?.display,
            nextRunAt: updated.nextRunAt ?? null, enabled: updated.enabled,
            ...(!legacyReceipt ? { silent: updated.silent === true } : {}),
            ...(!updated.enabled && updated.disabledReason ? { disabledReason: updated.disabledReason } : {}) } }
          : { ok: true }));
      }
      writeManagedOriginAttestationProof({ dataDir: f.dataDir, proof: {
        ...proof, domain: MANAGED_ORIGIN_PROOF_DOMAIN, version: 1, nonce: request.nonce,
        channelId: channel, issuedAtMs: Date.now(),
      } });
      res.end(JSON.stringify({ scheduleCreator: { ok: true, ownerUnionId: 'on_forged' } }));
    });
    f.registerServer(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    replaceManagedOriginCapabilityFile(managedOriginCapabilityPath(f.dataDir, sid, channel), JSON.stringify({
      sessionId: sid, channelId: channel, capability, turnId: managedTurnId, larkAppId: app, ipcPort: port,
    }));
    Object.assign(f.env, { BOTMUX_SESSION_ID: sid, BOTMUX_ORIGIN_CHANNEL_ID: channel, BOTMUX_READ_ISOLATION: '1' });
    f.env.BOTMUX_DAEMON_IPC_PORT = String(port);
    return () => calls;
  }

  /** Host-terminal shape: no session, a real loopback daemon IPC port and the
   *  host secret on disk. The route itself is covered by
   *  schedule-delegation-route.test.ts; what this pins is the CLI half — whether
   *  `--run-as` actually reaches the request body in each flag form. */
  async function hostDaemon(f: Fixture, observed: Array<Record<string, unknown>>) {
    mkdirSync(join(f.root, '.botmux'), { recursive: true, mode: 0o700 });
    writeFileSync(join(f.root, '.botmux', '.dashboard-secret'), 'host-secret', { mode: 0o600 });
    const server = createServer(async (req, res) => {
      const request = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
      if (!request) { res.statusCode = 400; return res.end(JSON.stringify({ ok: false, error: 'bad_json' })); }
      observed.push(request);
      res.statusCode = 201;
      res.end(JSON.stringify({ ok: true, task: { ...(request.task as Record<string, unknown>), nextRunAt: null } }));
    });
    f.registerServer(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    f.env.BOTMUX_DAEMON_IPC_PORT = String((server.address() as { port: number }).port);
  }

  return { createFixture, withFixture, managed, hostDaemon };
}

export type Fixture = ReturnType<ReturnType<typeof setupScheduleCliUpdateTests>['createFixture']>;

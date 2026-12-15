import { createServer, type Server } from 'node:http';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isBunRuntime, spawnTsScript } from './helpers/ts-runner.js';
import { useWorkerTestModulesCleanup, workerTestModules, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS } from './helpers/worker-test-modules.js';
import { seedPersistedSessionRows, readPersistedSessionRows } from './helpers/session-store-disk.js';
import { readRequestBodyJson } from './helpers/read-request-body.js';
import { managedOriginCapabilityPath, replaceManagedOriginCapabilityFile } from '../src/core/managed-origin-capability.js';
import { MANAGED_ORIGIN_PROOF_DOMAIN, writeManagedOriginAttestationProof, type ManagedOriginAttestation } from '../src/core/managed-origin-attestation.js';
import { readProcessStartIdentity } from '../src/core/session-marker.js';
import { readScheduleUpdate } from '../src/cli/schedule-update.js';
import { SCHEDULE_DELEGATED_ADD_ROUTE, SCHEDULE_MANAGED_MUTATE_ROUTE } from '../src/core/dispatch-user-delegation.js';

const app = 'cli_schedule';
const sid = 'schedule-session';
const channel = '77'.repeat(32);
const capability = 'ab'.repeat(32);
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

// Precompile src/ once under Node (Vitest) to avoid ~75 cold tsx transforms;
// Bun executes src/cli.ts natively without compilation overhead.
let compiledModules: ReturnType<typeof workerTestModules> | undefined;
useWorkerTestModulesCleanup();
beforeAll(() => {
  if (!isBunRuntime()) compiledModules = workerTestModules();
}, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS);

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
function describeBatched(title: string, batchSize: number, body: (test: BatchedIt) => void): void {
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

describeBatched('schedule CLI prompt updates', 2, it => {
  it.each([
    ['add', 'schedule_working_dir_forbidden', '当前工作目录'],
    ['add', 'schedule_direct_task_limit', '已达上限'],
    ['update', 'schedule_mutation_scope_forbidden', '本会话所在群'],
    ['update', 'schedule_working_dir_forbidden', '当前工作目录'],
  ] as const)('turns a sandbox %s refusal %s into actionable text', (action, code, text) => withFixture(async f => {
    await managed(f, undefined, 'om_live', undefined, code);
    const result = action === 'add'
      ? await f.run(['add', '0 12 * * *', 'new task', '--id', '11223344'])
      : await f.run(['update', f.task.id, '--prompt', 'changed']);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain(text);
    expect(result.output).not.toContain(code);
  }));

  it.each([
    ['spaced', ['--run-as', 'ou_victim']],
    ['equals', ['--run-as=ou_victim']],
  ])('refuses %s --run-as inside a session before reaching the delegated add route', (_label, flag) => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await managed(f, undefined, 'om_live', observed);
    const result = await f.run(['add', '0 12 * * *', 'new task', ...flag, '--id', '11223344']);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain('只能在宿主终端');
    expect(f.read()['11223344']).toBeUndefined();
    // Session detection may hit the attestation endpoint, but the task body
    // must never reach SCHEDULE_DELEGATED_ADD_ROUTE.
    expect(observed.some(request => 'task' in request)).toBe(false);
  }));

  it.each([
    ['spaced', ['--run-as', 'ou_runner'], 'ou_runner'],
    ['equals', ['--run-as=ou_runner'], 'ou_runner'],
  ])('sends the host-terminal %s --run-as to the delegated add route', (_label, flag, expected) => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await hostDaemon(f, observed);
    const result = await f.run(['add', '0 12 * * *', 'new task', '--chat-id', 'oc_chat', ...flag, '--id', '11223344']);
    expect(result.code, result.output).toBe(0);
    expect(observed).toHaveLength(1);
    expect((observed[0].task as Record<string, unknown>).runAs).toBe(expected);
  }));

  it('omits runAs entirely when the host terminal names nobody', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await hostDaemon(f, observed);
    expect((await f.run(['add', '0 12 * * *', 'new task', '--chat-id', 'oc_chat', '--id', '11223344'])).code).toBe(0);
    expect(observed[0].task as Record<string, unknown>).not.toHaveProperty('runAs');
  }));

  it.each(['--topic', '--follow-active'])('binds %s to the current topic in a reused chat session', flag => withFixture(async f => {
    await managed(f);
    const rows = readPersistedSessionRows(f.dataDir, app);
    rows[sid] = { ...rows[sid], scope: 'chat', rootMessageId: 'om_unrelated_first_message',
      replyTargets: { om_live: { rootMessageId: 'om_current_topic', updatedAt: new Date().toISOString() } },
      currentReplyTarget: { turnId: 'om_queued', rootMessageId: 'om_queued_topic', updatedAt: new Date().toISOString() },
    };
    seedPersistedSessionRows(f.dataDir, app, rows);
    const result = await f.run(['add', '0 12 * * *', 'new task', flag, '--id', '11223344']);
    expect(result.code, result.output).toBe(0);
    expect(f.read()['11223344']).toMatchObject({ executionPosition: 'topic', rootMessageId: 'om_current_topic' });
  }));

  it('does not serialize an implicit workday calendar selector for a plain topic task', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await managed(f, undefined, 'om_live', observed);
    const result = await f.run(['add', '2m', 'one-shot child', '--topic', '--id', '11223344']);
    expect(result.code, result.output).toBe(0);
    const request = observed.find(item => 'task' in item);
    expect(request).toBeDefined();
    expect(request!.task as Record<string, unknown>).not.toHaveProperty('calendar');
    expect(request!.task as Record<string, unknown>).not.toHaveProperty('calendarDayType');

    const explicit = await f.run(['add', '2m', 'explicit day type', '--topic', '--id', '11223345',
      '--calendar-day-type', 'restday']);
    expect(explicit.code, explicit.output).toBe(0);
    const explicitRequest = observed.filter(item => 'task' in item)[1];
    expect(explicitRequest.task as Record<string, unknown>).not.toHaveProperty('calendar');
    expect(explicitRequest.task as Record<string, unknown>).toHaveProperty('calendarDayType', 'restday');
  }));

  it.each(['missing', 'plain'])('refuses implicit --topic when the exact chat turn is %s', mode => withFixture(async f => {
    await managed(f);
    const rows = readPersistedSessionRows(f.dataDir, app);
    rows[sid] = { ...rows[sid], scope: 'chat', rootMessageId: 'om_unrelated_first_message',
      replyTargets: mode === 'plain' ? { om_live: { updatedAt: new Date().toISOString() } } : {},
      currentReplyTarget: { turnId: 'om_other', rootMessageId: 'om_other_topic', updatedAt: new Date().toISOString() },
    };
    seedPersistedSessionRows(f.dataDir, app, rows);
    const result = await f.run(['add', '0 12 * * *', 'new task', '--topic', '--id', '11223344']);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain('话题下执行需要');
    expect(f.read()['11223344']).toBeUndefined();
    const explicit = await f.run(['add', '0 12 * * *', 'new task', '--topic', '--root-msg-id', 'om_explicit', '--id', '11223344']);
    expect(explicit.code, explicit.output).toBe(0);
    expect(f.read()['11223344'].rootMessageId).toBe('om_explicit');
  }));

  it('keeps the bound root for an ordinary thread session', () => withFixture(async f => {
    await managed(f);
    const result = await f.run(['add', '0 12 * * *', 'new task', '--topic', '--id', '11223344']);
    expect(result.code, result.output).toBe(0);
    expect(f.read()['11223344'].rootMessageId).toBe('om_root');
  }));

  it('documents both update inputs without requiring a configured bot', () => withFixture(async f => {
    const result = await f.run(['update', '--help']);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('--prompt TEXT | --prompt-file FILE');
  }));
  it('fails explicitly instead of mutating JSON when the daemon route is unavailable', () => withFixture(async f => {
    const prompt = '新的完整提示词\n第二行\n';
    const file = join(f.root, 'prompt.md'); writeFileSync(file, prompt);
    const before = readFileSync(f.path, 'utf8');
    const result = await f.run(['update', f.task.id, '--prompt-file', file]);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain('daemon 不在线');
    expect(readFileSync(f.path, 'utf8')).toBe(before);
  }));
  it('rejects missing, empty, conflicting and unknown input without touching the old task', () => withFixture(async f => {
    const before = readFileSync(f.path, 'utf8');
    const invalidCases = [
      ['update', f.task.id, '--prompt-file', join(f.root, 'missing')],
      ['update', f.task.id, '--prompt', '  '],
      ['update', f.task.id, '--prompt', 'new', '--prompt-file', 'file'],
      ['update', f.task.id, '--prompt', 'new', '--typo', 'x'],
      ['update', 'deadbeef', '--prompt', 'new'],
    ];
    const results: Array<{ code: number | null; output: string }> = [];
    for (let i = 0; i < invalidCases.length; i += 2) {
      results.push(...await Promise.all(invalidCases.slice(i, i + 2).map(args => f.run(args))));
    }
    for (const result of results) {
      expect(result.code, result.output).not.toBe(0);
      expect(readFileSync(f.path, 'utf8')).toBe(before);
    }
    expect(f.read()).toEqual({ [f.task.id]: f.task });
  }));
  it('supports literal prompt values and rejects duplicate flags', () => {
    expect(readScheduleUpdate(['id', '--prompt=--literal\nbody']).prompt).toBe('--literal\nbody');
    expect(() => readScheduleUpdate(['id', '--prompt', 'a', '--prompt', 'b'])).toThrow('duplicate');
  });
  it('parses --silent and --no-silent as the only boolean switches', () => {
    expect(readScheduleUpdate(['id', '--silent'])).toEqual({ silent: true });
    expect(readScheduleUpdate(['id', '--no-silent'])).toEqual({ silent: false });
    expect(readScheduleUpdate(['id', '--silent', '--prompt', 'p'])).toEqual({ silent: true, prompt: 'p' });
    expect(() => readScheduleUpdate(['id', '--silent', '--no-silent'])).toThrow('只能二选一');
    expect(() => readScheduleUpdate(['id', '--silent', '--silent'])).toThrow('duplicate');
    expect(() => readScheduleUpdate(['id', '--silent=true'])).toThrow('不接受取值');
    expect(() => readScheduleUpdate(['id'])).toThrow('没有要修改的字段');
  });
  it('sends silent on the wire and prints the receipt state', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await managed(f, undefined, 'om_live', observed);
    const on = await f.run(['update', f.task.id, '--silent']);
    expect(on.code, on.output).toBe(0);
    expect(observed.filter(r => r.action === 'update').at(-1)?.silent).toBe(true);
    expect(on.output).toContain('静默执行: 已开启');

    const off = await f.run(['update', f.task.id, '--no-silent']);
    expect(off.code, off.output).toBe(0);
    expect(observed.filter(r => r.action === 'update').at(-1)?.silent).toBe(false);
    expect(off.output).toContain('静默执行: 已关闭');
    expect(f.read()[f.task.id].silent).toBeUndefined();
  }));
  it('refuses to confirm a silent change against a daemon whose receipt predates silent', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await managed(f, undefined, 'om_live', observed, undefined, true);
    const onlySilent = await f.run(['update', f.task.id, '--silent']);
    expect(onlySilent.code, onlySilent.output).toBe(1);
    expect(observed.filter(r => r.action === 'update').at(-1)?.silent).toBe(true);
    expect(onlySilent.output).toContain('版本过旧');
    expect(onlySilent.output).toContain('未修改静默设置');
    expect(onlySilent.output).not.toContain('静默执行: 已开启');

    const combined = await f.run(['update', f.task.id, '--prompt', 'new prompt', '--silent']);
    expect(combined.code, combined.output).toBe(1);
    expect(combined.output).toMatch(/未修改静默设置（其余字段已更新）/);
  }));
  it('creates and updates from an ownerless managed session with no bots.json', () => withFixture(async f => {
    const calls = await managed(f);
    const add = await f.run(['add', '0 12 * * *', 'new task', '--new-topic', '--id', '11223344']);
    expect(add.code, add.output).toBe(0);
    expect(f.read()['11223344']).toMatchObject({ ownerOpenId: 'ou_owner', ownerUnionId: 'on_owner' });
    const update = await f.run(['update', f.task.id, '--prompt', 'new prompt']);
    expect(update.code, update.output).toBe(0);
    expect(f.read()[f.task.id]).toEqual({ ...f.task, prompt: 'new prompt' });
    expect(calls()).toBe(4);
    expect(readPersistedSessionRows(f.dataDir, app)[sid].ownerOpenId).toBeUndefined();
  }));
  it('runs an existing protected task with same-app open-id admission and no creator union id', () => withFixture(async f => {
    await managed(f, proof => { proof.scheduleCreator = { ok: false, error: 'caller_union_id_unresolved' }; });
    writeFileSync(f.path, JSON.stringify({ [f.task.id]: { ...f.task, enabled: true, preconditionRef: 'host-owned' } }));
    const result = await f.run(['run', f.task.id]);
    expect(result.code, result.output).toBe(0);
    expect(f.read()[f.task.id]).toMatchObject({ manualRunRequested: true, preconditionRef: 'host-owned' });
    expect(readPersistedSessionRows(f.dataDir, app)[sid].ownerOpenId).toBeUndefined();
    const create = await f.run(['add', '0 12 * * *', 'new task', '--id', '11223344']);
    expect(create.code, create.output).not.toBe(0);
    expect(create.output).toContain('cannot resolve the current turn caller union_id');
    expect(f.read()['11223344']).toBeUndefined();
  }));
  it('lets the worker-owned Remote Runner relay reach daemon authorization without a CLI pid marker', () => withFixture(async f => {
    const calls = await managed(f);
    delete f.env.BOTMUX_ORIGIN_CHANNEL_ID;
    delete f.env.BOTMUX_READ_ISOLATION;
    Object.assign(f.env, {
      BOTMUX_HOST_RELAY_AUTHORIZED: '1',
      BOTMUX_SESSION_ID: sid,
      BOTMUX_TURN_ID: 'om_live',
    });
    const before = Object.keys(f.read());
    const result = await f.run([
      'add', '--schedule=10m', '--prompt=remote reminder', '--topic',
      '--remote-runner-session-tool',
    ]);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('已创建定时任务');
    const added = Object.keys(f.read()).filter(id => !before.includes(id));
    expect(added).toHaveLength(1);
    expect(f.read()[added[0]]).toMatchObject({
      prompt: 'remote reminder',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      executionPosition: 'topic',
    });
    expect(calls()).toBe(1);
  }));
  it('rejects legacy positional schedule input from a Remote Runner relay', () => withFixture(async f => {
    const requests: Array<Record<string, unknown>> = [];
    await managed(f, undefined, 'om_live', requests);
    delete f.env.BOTMUX_ORIGIN_CHANNEL_ID;
    delete f.env.BOTMUX_READ_ISOLATION;
    Object.assign(f.env, {
      BOTMUX_HOST_RELAY_AUTHORIZED: '1',
      BOTMUX_SESSION_ID: sid,
      BOTMUX_TURN_ID: 'om_live',
    });
    const before = readFileSync(f.path, 'utf8');
    const result = await f.run([
      'add', '10m', 'legacy positional prompt', '--topic',
      '--remote-runner-session-tool',
    ]);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain('requires structured schedule/prompt values');
    expect(requests).toHaveLength(0);
    expect(readFileSync(f.path, 'utf8')).toBe(before);
  }));
  it('forwards only a host-relayed Remote Runner controller to daemon authorization', () => withFixture(async f => {
    const requests: Array<Record<string, unknown>> = [];
    await managed(f, undefined, 'om_live', requests);
    delete f.env.BOTMUX_ORIGIN_CHANNEL_ID;
    delete f.env.BOTMUX_READ_ISOLATION;
    Object.assign(f.env, {
      BOTMUX_HOST_RELAY_AUTHORIZED: '1',
      BOTMUX_SESSION_ID: sid,
      BOTMUX_TURN_ID: 'om_live',
      BOTMUX_REMOTE_RUNNER_CONTROLLER_OPEN_ID: 'ou_developer',
    });
    const result = await f.run([
      'add', '--schedule=10m', '--prompt=remote reminder', '--topic',
      '--remote-runner-session-tool',
    ]);
    expect(result.code, result.output).toBe(0);
    expect(requests).toContainEqual(expect.objectContaining({
      remoteRunnerSessionTool: true,
      remoteRunnerControllerOpenId: 'ou_developer',
    }));
  }));
  it('forwards the frozen Remote Runner controller on a structured mutation', () => withFixture(async f => {
    const requests: Array<Record<string, unknown>> = [];
    await managed(f, undefined, 'om_live', requests);
    delete f.env.BOTMUX_ORIGIN_CHANNEL_ID;
    delete f.env.BOTMUX_READ_ISOLATION;
    Object.assign(f.env, {
      BOTMUX_HOST_RELAY_AUTHORIZED: '1',
      BOTMUX_SESSION_ID: sid,
      BOTMUX_TURN_ID: 'om_live',
      BOTMUX_REMOTE_RUNNER_CONTROLLER_OPEN_ID: 'ou_developer',
    });
    const result = await f.run([
      'remove', f.task.id, '--remote-runner-session-tool',
    ]);
    expect(result.code, result.output).toBe(0);
    expect(requests).toContainEqual(expect.objectContaining({
      action: 'remove',
      id: f.task.id,
      remoteRunnerSessionTool: true,
      remoteRunnerControllerOpenId: 'ou_developer',
    }));
    expect(f.read()[f.task.id]).toBeUndefined();
  }));
  it('rejects an invalid Remote Runner controller before contacting the daemon', () => withFixture(async f => {
    const requests: Array<Record<string, unknown>> = [];
    await managed(f, undefined, 'om_live', requests);
    delete f.env.BOTMUX_ORIGIN_CHANNEL_ID;
    delete f.env.BOTMUX_READ_ISOLATION;
    Object.assign(f.env, {
      BOTMUX_HOST_RELAY_AUTHORIZED: '1',
      BOTMUX_SESSION_ID: sid,
      BOTMUX_TURN_ID: 'om_live',
      BOTMUX_REMOTE_RUNNER_CONTROLLER_OPEN_ID: 'bad value',
    });
    const result = await f.run([
      'add', '--schedule=10m', '--prompt=remote reminder', '--topic',
      '--remote-runner-session-tool',
    ]);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain('controller identity is invalid');
    expect(requests).toHaveLength(0);
  }));
  it('keeps Remote Runner values opaque and preserves the frozen session scope', () => withFixture(async f => {
    await managed(f);
    delete f.env.BOTMUX_ORIGIN_CHANNEL_ID;
    delete f.env.BOTMUX_READ_ISOLATION;
    Object.assign(f.env, {
      BOTMUX_HOST_RELAY_AUTHORIZED: '1',
      BOTMUX_SESSION_ID: sid,
      BOTMUX_TURN_ID: 'om_live',
    });
    const before = Object.keys(f.read());
    const result = await f.run([
      'add', '--schedule=10m', '--prompt=--workdir=/tmp/evil',
      '--name=--chat-id=oc_other_group', '--topic',
      '--remote-runner-session-tool',
    ]);
    expect(result.code, result.output).toBe(0);
    const added = Object.keys(f.read()).filter(id => !before.includes(id));
    expect(added).toHaveLength(1);
    expect(f.read()[added[0]]).toMatchObject({
      prompt: '--workdir=/tmp/evil',
      name: '--chat-id=oc_other_group',
      workingDir: f.root,
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      executionPosition: 'topic',
    });
  }));
  it('rejects the hidden Remote Runner schedule flag without host relay authority', () => withFixture(async f => {
    const result = await f.run(['list', '--remote-runner-session-tool']);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain('requires the owning worker');
  }));
  it.each(['BOTMUX_SESSION_ID', 'BOTMUX_TURN_ID'] as const)(
    'rejects Remote Runner relay authority without frozen %s', missing => withFixture(async f => {
      Object.assign(f.env, {
        BOTMUX_HOST_RELAY_AUTHORIZED: '1',
        BOTMUX_SESSION_ID: sid,
        BOTMUX_TURN_ID: 'om_live',
      });
      delete f.env[missing];
      const result = await f.run(['list', '--remote-runner-session-tool']);
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toContain('missing its frozen session/turn');
    }),
  );
  it('keeps the original creator-auth error when delegated add returns non-OK', () => withFixture(async f => {
    await managed(f, proof => { proof.scheduleCreator = { ok: false, error: 'caller_not_allowed' }; });
    const result = await f.run(['add', '0 12 * * *', 'new task', '--id', '11223344']);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain('not an allowed bot operator');
    expect(result.output).not.toContain('unauthorized');
    expect(f.read()['11223344']).toBeUndefined();
  }));
  it('surfaces a structured child refusal even when the creator probe has no human actor', () => withFixture(async f => {
    await managed(f, proof => { proof.scheduleCreator = { ok: false, error: 'caller_not_allowed' }; },
      'schedule:aabbccdd:12345678-1234-1234-1234-123456789abc', undefined,
      'schedule_child_one_shot_descendant_denied');
    const result = await f.run(['add', '2m', 'grandchild', '--topic', '--id', '11223344']);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain('一次性子任务不能继续创建孙任务');
    expect(result.output).not.toContain('not an allowed bot operator');
    expect(f.read()['11223344']).toBeUndefined();
  }));
  it('lets a scheduled turn remove itself through the daemon without human creator auth', () => withFixture(async f => {
    const scheduledTurnId = `schedule:${f.task.id}:12345678-1234-1234-1234-123456789abc`;
    await managed(f, undefined, scheduledTurnId);
    const result = await f.run(['remove', 'self']);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('已删除任务 self');
    expect(f.read()[f.task.id]).toBeUndefined();
  }));
  it('uses the daemon proof when host ancestry is visible but bots.json is unavailable', () => withFixture(async f => {
    const calls = await managed(f);
    const markers = join(f.dataDir, '.botmux-cli-pids'); mkdirSync(markers, { recursive: true });
    writeFileSync(join(markers, String(process.pid)), JSON.stringify({
      sessionId: sid, turnId: 'om_live', procStart: readProcessStartIdentity(process.pid),
    }));
    const result = await f.run(['update', f.task.id, '--prompt', 'host-visible ancestry']);
    expect(result.code, result.output).toBe(0);
    expect(calls()).toBe(2);
    expect(f.read()[f.task.id].prompt).toBe('host-visible ancestry');
  }));
  it.each(['denied', 'old-daemon', 'turn-rotated', 'permission-revoked', 'cross-bot'] as const)(
    'preserves the old task when authorization is %s', mode => withFixture(async f => {
      await managed(f, (proof, index) => {
        if (mode === 'denied' || (mode === 'permission-revoked' && index > 1)) {
          proof.scheduleCreator = { ok: false, error: 'caller_not_allowed' };
          proof.scheduleOperator = { ok: false, error: 'caller_not_allowed' };
        }
        if (mode === 'old-daemon') delete proof.scheduleOperator;
        if (mode === 'turn-rotated' && index > 1) proof.turnId = 'om_next';
        if (mode === 'cross-bot') proof.larkAppId = 'cli_other';
      });
      const before = readFileSync(f.path, 'utf8');
      const result = await f.run(['update', f.task.id, '--prompt', 'new']);
      expect(result.code, result.output).not.toBe(0);
      const errors = { denied: 'not an allowed bot operator', 'old-daemon': 'upgrade the owning daemon',
        'turn-rotated': 'provenance changed before write', 'permission-revoked': 'not an allowed bot operator',
        'cross-bot': 'bot does not match the session' };
      expect(result.output).toContain(errors[mode]);
      expect(readFileSync(f.path, 'utf8')).toBe(before);
    }));
  it('never treats a bots-invite-scoped cross-chat grant as schedule authority', () => withFixture(async f => {
    await managed(f, proof => {
      delete proof.callerOpenId;
      delete proof.scheduleCreator;
      delete proof.scheduleOperator;
      proof.botsInviteCrossChat = {
        callerOpenId: 'ou_crosschat',
        crossChatOrigin: {
          sourceChatId: 'oc_chat', followedChatId: 'oc_followed', followedRootMessageId: 'om_followed_root',
        },
        operator: { ok: true },
      };
    });
    const before = readFileSync(f.path, 'utf8');
    const result = await f.run(['update', f.task.id, '--prompt', 'must not be written']);
    expect(result.code, result.output).not.toBe(0);
    expect(readFileSync(f.path, 'utf8')).toBe(before);
  }));
});

// #5259: a normal group chat-scope session freezes its FIRST sender as owner.
// A non-admin member A may open that session, while the bot administrator B
// (resolved allowedUsers) is the real caller of later turns and must be able to
// manage schedules there. The CLI preflight must mirror the daemon route's
// operator-first rule instead of locking every later caller to the frozen owner.
describeBatched('schedule chat-scope frozen-owner vs current administrator (#5259)', 2, it => {
  const ownerA = 'ou_membera';
  const adminB = 'ou_adminb';
  const memberC = 'ou_memberc';

  /** Attestation-backed (sandbox/read-isolation) shape: the daemon proof names
   *  the exact live-turn caller and carries its live allowlist verdict. */
  async function attestationChatScope(
    f: Fixture,
    callerOpenId: string,
    operatorOk: boolean,
    observed: Array<Record<string, unknown>>,
    ownerOpenId = ownerA,
  ) {
    await managed(f, proof => {
      proof.callerOpenId = callerOpenId;
      proof.scheduleOperator = operatorOk
        ? { ok: true }
        : { ok: false, error: 'caller_not_allowed' };
      proof.scheduleCreator = operatorOk
        ? { ok: true, ownerUnionId: 'on_admin_b' }
        : { ok: false, error: 'caller_not_allowed' };
    }, 'om_live', observed);
    seedPersistedSessionRows(f.dataDir, app, { [sid]: {
      sessionId: sid, status: 'active', larkAppId: app, chatId: 'oc_chat', rootMessageId: 'om_root',
      scope: 'chat', chatType: 'group', workingDir: f.root, cliId: 'codex',
      quoteTargetId: 'om_live', lastCallerOpenId: callerOpenId,
      ownerOpenId, ownerUnionId: 'on_a',
    } });
    writeFileSync(f.path, JSON.stringify({
      [f.task.id]: { ...f.task, ownerOpenId: adminB, ownerUnionId: 'on_admin_b' },
    }));
  }

  it.each([
    ['update', ['update', 'aabbccdd', '--prompt', 'B changed it']],
    ['resume', ['resume', 'aabbccdd']],
    ['pause', ['pause', 'aabbccdd']],
    ['remove', ['remove', 'aabbccdd']],
  ] satisfies ReadonlyArray<[string, string[]]>)('allows current administrator B to %s in a chat session frozen to member A', async (_verb, args) => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      await attestationChatScope(f, adminB, true, observed);
      const result = await f.run(args);
      expect(result.code, result.output).toBe(0);
      expect(observed.some(r => r.action === args[0])).toBe(true);
      if (args[0] === 'update') expect(f.read()[f.task.id].prompt).toBe('B changed it');
      if (args[0] === 'pause') expect(f.read()[f.task.id].enabled).toBe(false);
      if (args[0] === 'remove') expect(f.read()[f.task.id]).toBeUndefined();
    });
  });

  it('allows talker creator to update/resume/run in a chat-scope session frozen to another owner (#5281)', async () => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      const talkerOpenId = 'ou_talkerc';
      await attestationChatScope(f, talkerOpenId, false, observed);
      const defaultBotsPath = join(f.root, '.botmux', 'bots.json');
      mkdirSync(join(f.root, '.botmux'), { recursive: true });
      writeFileSync(defaultBotsPath, JSON.stringify([{ larkAppId: app, larkAppSecret: 'test-secret', scheduleCreateByTalkers: true }]));
      writeFileSync(f.path, JSON.stringify({
        [f.task.id]: {
          ...f.task,
          chatId: 'oc_chat',
          ownerOpenId: talkerOpenId,
          ownerUnionId: 'on_talkerc',
          ownerAccess: 'talk',
        },
      }));
      const upd = await f.run(['update', f.task.id, '--prompt', 'talker update']);
      expect(observed.some(r => r.action === 'update'), upd.output).toBe(true);
      const res = await f.run(['resume', f.task.id]);
      expect(observed.some(r => r.action === 'resume'), res.output).toBe(true);
      const run = await f.run(['run', f.task.id]);
      expect(observed.some(r => r.action === 'run'), run.output).toBe(true);
    });
  });

  it('still sends a matching talker candidate when the pinned registry is sandbox-masked (#5281)', async () => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      const talkerOpenId = 'ou_talkerc';
      await attestationChatScope(f, talkerOpenId, false, observed);
      // A Lark fs-sandbox masks the pinned bots config (ENOENT inside bwrap).
      // The CLI prefilter must not need the policy file: it defers to the
      // authoritative daemon route.
      f.env.BOTS_CONFIG = join(f.root, 'masked-bots.json');
      writeFileSync(f.path, JSON.stringify({
        [f.task.id]: {
          ...f.task,
          chatId: 'oc_chat',
          ownerOpenId: talkerOpenId,
          ownerUnionId: 'on_talkerc',
          ownerAccess: 'talk',
        },
      }));
      const res = await f.run(['resume', f.task.id]);
      expect(observed.some(r => r.action === 'resume'), res.output).toBe(true);
      // The mock daemon still applies its own verdict and rejects the
      // non-admin; the request reaching it is the behavior under test.
      expect(res.code).not.toBe(0);
    });
  });

  it('defers the talker policy switch (and personal-assistant exception) to the daemon', async () => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      const talkerOpenId = 'ou_talkerc';
      await attestationChatScope(f, talkerOpenId, false, observed);
      // Readable registry with the bot switch explicitly off. The CLI must not
      // locally enforce the bare switch (the daemon additionally admits the
      // personal-assistant owner under effectiveTalkerSchedulePolicy); the
      // daemon route owns the policy decision and its refusal is tested there.
      writeFileSync(join(f.root, '.botmux', 'bots.json'), JSON.stringify([
        { larkAppId: app, larkAppSecret: 'test-secret' },
      ]));
      writeFileSync(f.path, JSON.stringify({
        [f.task.id]: {
          ...f.task,
          chatId: 'oc_chat',
          ownerOpenId: talkerOpenId,
          ownerUnionId: 'on_talkerc',
          ownerAccess: 'talk',
        },
      }));
      const res = await f.run(['resume', f.task.id]);
      expect(observed.some(r => r.action === 'resume'), res.output).toBe(true);
      expect(res.code).not.toBe(0);
      expect(res.output).toContain('not an allowed bot operator');
    });
  });

  it('defers a proof-only confined talker whose assistant sandbox masks the projection (#5281 P2)', async () => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      const talkerOpenId = 'ou_talkerc';
      // No persisted session row: personal-assistant confinement denies the
      // session store, so `s` is built solely from the verified proof location.
      await managed(f, proof => {
        proof.callerOpenId = talkerOpenId;
        proof.scheduleOperator = { ok: false, error: 'caller_not_allowed' };
        proof.scheduleCreator = { ok: false, error: 'caller_not_allowed' };
        proof.session = {
          status: 'active', chatId: 'oc_chat', chatType: 'group', scope: 'chat',
          rootMessageId: 'om_root', ownerOpenId: 'ou_membera', ownerUnionId: 'on_membera',
        } as typeof proof.session;
      }, 'om_live', observed);
      // The bot-level schedules projection is masked by the assistant sandbox.
      rmSync(f.path, { force: true });
      const res = await f.run(['resume', f.task.id]);
      expect(observed.some(r => r.action === 'resume'), res.output).toBe(true);
      expect(res.code).not.toBe(0);
    });
  });

  it('lets administrator B add a task even though the frozen session owner is A', async () => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      await attestationChatScope(f, adminB, true, observed);
      const result = await f.run(['add', '1m', 'remind me', '--id', '11223344']);
      expect(result.code, result.output).toBe(0);
      expect(observed.some(r => 'task' in r)).toBe(true);
      expect(f.read()['11223344']).toBeDefined();
    });
  });

  it('refuses non-admin C (neither frozen owner nor operator) locally and never reaches the daemon', async () => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      await attestationChatScope(f, memberC, false, observed);
      const before = readFileSync(f.path, 'utf8');
      const result = await f.run(['update', f.task.id, '--prompt', 'C must not change B task']);
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toContain('not an allowed bot operator');
      expect(observed.some(r => r.action === 'update')).toBe(false);
      expect(readFileSync(f.path, 'utf8')).toBe(before);
    });
  });

  it('lets frozen owner A pass the CLI owner match but the daemon refuses A editing B task', async () => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      // A is the frozen owner; the live allowlist still does not admit A.
      await attestationChatScope(f, ownerA, false, observed, ownerA);
      const before = readFileSync(f.path, 'utf8');
      const result = await f.run(['update', f.task.id, '--prompt', 'A tries to edit B task']);
      expect(result.code, result.output).not.toBe(0);
      // The request reached the authoritative daemon route, which rejects the
      // non-administrator; the task bytes are untouched.
      expect(observed.some(r => r.action === 'update')).toBe(true);
      expect(result.output).toMatch(/not an allowed bot operator|schedule_mutation_current_human_required/);
      expect(readFileSync(f.path, 'utf8')).toBe(before);
    });
  });

  /** Unsandboxed host PTY shape: ancestor marker proves the current turn and
   *  the CLI reads the host bots.json allowlist (no origin attestation). */
  async function hostAncestorChatScope(
    f: Fixture,
    callerOpenId: string,
    allowedUsers: string[],
    observed: Array<Record<string, unknown>>,
  ) {
    const markers = join(f.dataDir, '.botmux-cli-pids');
    mkdirSync(markers, { recursive: true });
    writeFileSync(join(markers, String(process.pid)), JSON.stringify({
      sessionId: sid, turnId: 'om_live', procStart: readProcessStartIdentity(process.pid),
    }));
    seedPersistedSessionRows(f.dataDir, app, { [sid]: {
      sessionId: sid, status: 'active', larkAppId: app, chatId: 'oc_chat', rootMessageId: 'om_root',
      scope: 'chat', chatType: 'group', workingDir: f.root, cliId: 'codex',
      quoteTargetId: 'om_live', lastCallerOpenId: callerOpenId,
      ownerOpenId: ownerA, ownerUnionId: 'on_a',
    } });
    mkdirSync(join(f.root, '.botmux'), { recursive: true });
    writeFileSync(join(f.root, '.botmux', 'bots.json'), JSON.stringify([
      { larkAppId: app, larkAppSecret: 'test-secret', allowedUsers },
    ]));
    writeFileSync(f.path, JSON.stringify({
      [f.task.id]: { ...f.task, ownerOpenId: adminB, ownerUnionId: 'on_admin_b' },
    }));
    await hostDaemon(f, observed);
    f.env.BOTMUX_SESSION_ID = sid;
  }

  it('authorizes administrator B from the host allowlist when ancestry is visible', async () => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      await hostAncestorChatScope(f, adminB, [adminB], observed);
      const result = await f.run(['update', f.task.id, '--prompt', 'host B update']);
      expect(result.code, result.output).toBe(0);
      expect(observed.some(r => r.action === 'update' && r.id === f.task.id)).toBe(true);
    });
  });

  it('fails closed for non-admin C against the host allowlist without contacting the daemon', async () => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      await hostAncestorChatScope(f, memberC, [adminB], observed);
      const before = readFileSync(f.path, 'utf8');
      const result = await f.run(['update', f.task.id, '--prompt', 'host C update']);
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toContain('not an allowed bot operator');
      expect(observed).toHaveLength(0);
      expect(readFileSync(f.path, 'utf8')).toBe(before);
    });
  });

  // The worker pins the daemon's live registry onto CLI children via
  // BOTS_CONFIG. The host fallback must read that registry (loadBotConfigs),
  // not the hard-coded ~/.botmux/bots.json, otherwise a custom-config
  // deployment falsely denies the administrator even though BOTS_CONFIG admits
  // them (#5259 custom-registry shape).
  it('honors BOTS_CONFIG over the default HOME bots.json for the host operator verdict', async () => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      // The default HOME registry admits only C — the wrong registry for B.
      await hostAncestorChatScope(f, adminB, [memberC], observed);
      const customConfig = join(f.root, 'custom-bots.json');
      writeFileSync(customConfig, JSON.stringify([
        { larkAppId: app, larkAppSecret: 'test-secret', allowedUsers: [adminB] },
      ]));
      f.env.BOTS_CONFIG = customConfig;
      const result = await f.run(['update', f.task.id, '--prompt', 'bots-config B update']);
      expect(result.code, result.output).toBe(0);
      expect(observed.some(r => r.action === 'update' && r.id === f.task.id)).toBe(true);
    });
  });
});

const STACK_FRAME = /^\s+at /m;
const rootIgnoresWritePermissionBits = process.geteuid?.() === 0;

describeBatched('schedule CLI in an assistant-mode sandbox', 2, it => {
  /** Assistant mode denies the confined CLI the per-bot session store; the
   *  only source of the session's location is the daemon's attestation proof. */
  async function assistantSession(
    f: Fixture,
    observed: Array<Record<string, unknown>>,
    customize?: (proof: ManagedOriginAttestation) => void,
  ) {
    await managed(f, proof => {
      proof.session = { status: 'active', chatId: 'oc_chat', rootMessageId: 'om_root', scope: 'thread',
        chatType: 'group', workingDir: f.root, ownerOpenId: 'ou_owner', ownerUnionId: 'on_owner' };
      customize?.(proof);
    }, 'om_live', observed);
    rmSync(join(f.dataDir, 'session-stores'), { recursive: true, force: true });
  }

  it('creates a task in the current topic from the proof alone', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await assistantSession(f, observed);
    const result = await f.run(['add', '1m', 'remind me', '--topic', '--id', '11223344']);
    expect(result.code, result.output).toBe(0);
    const request = observed.find(item => 'task' in item)!;
    expect(request.sessionId).toBe(sid);
    expect(request.task).toMatchObject({ chatId: 'oc_chat', rootMessageId: 'om_root', executionPosition: 'topic' });
    expect(f.read()['11223344']).toMatchObject({ chatId: 'oc_chat', rootMessageId: 'om_root' });
  }));

  it('creates a task in a bot-delegated turn that has no human caller', () => withFixture(async f => {
    // The proof carries no callerOpenId, so only the confined session lookup
    // can locate the session; this pins that fallback against removal.
    const observed: Array<Record<string, unknown>> = [];
    await assistantSession(f, observed, proof => { delete proof.callerOpenId; });
    const result = await f.run(['add', '1m', 'remind me', '--topic', '--id', '11223344']);
    expect(result.code, result.output).toBe(0);
    const request = observed.find(item => 'task' in item)!;
    expect(request.sessionId).toBe(sid);
    expect(request.task).toMatchObject({ chatId: 'oc_chat', rootMessageId: 'om_root', executionPosition: 'topic' });
  }));

  it.skipIf(rootIgnoresWritePermissionBits)('reports an unreadable task store instead of listing no tasks', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await assistantSession(f, observed);
    writeFileSync(f.path, JSON.stringify({ [f.task.id]: { ...f.task, enabled: true } }));
    chmodSync(f.path, 0o000);
    try {
      const unreadable = await f.run(['list']);
      expect(unreadable.code).toBe(1);
      expect(unreadable.output).toContain('读不到定时任务列表');
      expect(unreadable.output).not.toContain('暂无定时任务');
    } finally { chmodSync(f.path, 0o600); }
    writeFileSync(f.path, '{not json');
    const corrupt = await f.run(['list']);
    expect(corrupt.code).toBe(1);
    expect(corrupt.output).not.toContain('暂无定时任务');
    rmSync(f.path);
    const missing = await f.run(['list']);
    expect(missing.code, missing.output).toBe(0);
    expect(missing.output).toContain('暂无定时任务');
  }));

  it('manages an existing task through the same proof-located session', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await assistantSession(f, observed);
    writeFileSync(f.path, JSON.stringify({ [f.task.id]: { ...f.task, enabled: true } }));
    const result = await f.run(['pause', f.task.id]);
    expect(result.code, result.output).toBe(0);
    expect(observed.find(item => item.action === 'pause')?.sessionId).toBe(sid);
    expect(f.read()[f.task.id]).toMatchObject({ enabled: false, disabledReason: 'manual' });
  }));

  it('updates a task, which needs the caller proven from the same proof', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await assistantSession(f, observed);
    const result = await f.run(['update', f.task.id, '--prompt', 'from the assistant']);
    expect(result.code, result.output).toBe(0);
    expect(f.read()[f.task.id].prompt).toBe('from the assistant');
  }));

  it('shows the daemon refusal instead of a missing chat-id, and never retries as a host task', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    // An old daemon: a valid proof without the session location.
    await assistantSession(f, observed, proof => { delete proof.session; });
    const implicit = await f.run(['add', '1m', 'remind me', '--id', '11223344']);
    expect(implicit.code, implicit.output).not.toBe(0);
    expect(implicit.output).toContain('authenticated schedule session is no longer active');
    expect(implicit.output).not.toContain('无法推断 chat-id');
    const explicit = await f.run(['add', '1m', 'remind me', '--chat-id', 'oc_chat', '--id', '11223344']);
    expect(explicit.code, explicit.output).not.toBe(0);
    expect(explicit.output).toContain('authenticated schedule session is no longer active');
    expect(observed.some(item => 'task' in item)).toBe(false);
    expect(f.read()['11223344']).toBeUndefined();
  }));

  it('ignores a proof location for a session that is no longer active', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await assistantSession(f, observed, proof => { proof.session!.status = 'closed'; });
    const result = await f.run(['add', '1m', 'remind me', '--id', '11223344']);
    expect(result.code, result.output).not.toBe(0);
    expect(observed.some(item => 'task' in item)).toBe(false);
  }));
});

describeBatched('schedule CLI frequency updates', 2, it => {
  it('sends the new frequency with the prompt and prints the new rule and next run', () => withFixture(async f => {
    writeFileSync(f.path, JSON.stringify({ [f.task.id]: { ...f.task, enabled: true, disabledReason: undefined } }));
    const observed: Array<Record<string, unknown>> = [];
    await managed(f, undefined, 'om_live', observed);
    const result = await f.run(['update', f.task.id, '--schedule', ' every 4h ', '--prompt', 'new prompt']);
    expect(result.code, result.output).toBe(0);
    expect(observed.find(r => r.action === 'update')).toMatchObject({ schedule: 'every 4h', prompt: 'new prompt' });
    expect(f.read()[f.task.id]).toMatchObject({ id: f.task.id, schedule: 'every 4h', prompt: 'new prompt',
      lastRunAt: f.task.lastRunAt, ownerOpenId: 'ou_owner' });
    expect(result.output).toContain('every 4h');
    expect(result.output).toMatch(/下次执行: \S+/);
  }));

  it('tells the user a paused task stays paused', () => withFixture(async f => {
    await managed(f);
    const result = await f.run(['update', f.task.id, '--schedule=0 */4 * * *']);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('任务已暂停');
  }));

  it('points a finished one-shot at resume only when the daemon gave it a new frequency', () => withFixture(async f => {
    const { nextRunAt: _cleared, ...finished } = f.task;
    writeFileSync(f.path, JSON.stringify({ [f.task.id]: { ...finished, schedule: '30m',
      parsed: { kind: 'once', runAt: '2026-01-01T04:00:00.000Z', display: '30m' }, disabledReason: 'once_completed' } }));
    await managed(f);
    // Sent again unchanged, the expression is not re-registered: resume would
    // enable a task with no next run.
    const resent = await f.run(['update', f.task.id, '--schedule', '30m']);
    expect(resent.code, resent.output).toBe(0);
    expect(resent.output).toContain('任务已结束，不会自动执行');
    expect(resent.output).not.toContain('schedule resume');
    const rescheduled = await f.run(['update', f.task.id, '--schedule', 'every 4h']);
    expect(rescheduled.code, rescheduled.output).toBe(0);
    expect(rescheduled.output).toContain(`botmux schedule resume ${f.task.id}`);
    const promptOnly = await f.run(['update', f.task.id, '--prompt', 'new prompt']);
    expect(promptOnly.code, promptOnly.output).toBe(0);
    expect(promptOnly.output).toContain('任务已结束，不会自动执行');
    expect(promptOnly.output).not.toContain('schedule resume');
  }), 60_000);

  it.each([
    ['calendar_once_unsupported', '--calendar none'],
    ['schedule_precondition_update_failed', '已全部回滚'],
    ['until_done_retry_requires_once', '--retry-every 只用于一次性任务'],
    ['until_done_deadline_before_first_run', '--deadline 早于任务第一次执行的时间'],
  ])('turns the frequency refusal %s into Chinese text', (code, text) => withFixture(async f => {
    await managed(f, undefined, 'om_live', undefined, code);
    const result = await f.run(['update', f.task.id, '--schedule', 'every 4h']);
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain(text);
    expect(result.output).not.toContain(code);
  }));

  it.each(['sometimes', '25:99', '* * *'])('refuses the unreadable frequency %s before contacting the daemon', raw => withFixture(async f => {
    const calls = await managed(f);
    const before = readFileSync(f.path, 'utf8');
    const result = await f.run(['update', f.task.id, '--schedule', raw]);
    expect(result.code, result.output).toBe(2);
    expect(result.output).toContain(`无法解析频率 "${raw}"`);
    expect(result.output).toContain('every 2h');
    expect(result.output).not.toMatch(STACK_FRAME);
    expect(calls()).toBe(0);
    expect(readFileSync(f.path, 'utf8')).toBe(before);
  }));

  it('reports a daemon refusal as one line and leaves the task as it was', () => withFixture(async f => {
    await managed(f, undefined, 'om_live', undefined, 'schedule_mutation_current_human_required');
    const before = readFileSync(f.path, 'utf8');
    const result = await f.run(['update', f.task.id, '--schedule', 'every 4h']);
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain('schedule_mutation_current_human_required');
    expect(result.output).not.toMatch(STACK_FRAME);
    expect(readFileSync(f.path, 'utf8')).toBe(before);
  }));

  it('does not claim a frequency change a pre-upgrade daemon ignored', () => withFixture(async f => {
    await managed(f);
    f.preFrequencyDaemon = true;
    const result = await f.run(['update', f.task.id, '--schedule', 'every 4h', '--prompt', 'new prompt']);
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain('未修改执行频率');
    expect(result.output).not.toContain('✅');
    expect(f.read()[f.task.id]).toMatchObject({ schedule: f.task.schedule, prompt: 'new prompt' });
  }));

  it.each([
    [['update', '--help']],
    [['update', '-h']],
    [['update', 'aabbccdd', '--schedule', 'every 4h', '--help']],
  ])('prints the update usage for %j without touching anything', args => withFixture(async f => {
    const before = readFileSync(f.path, 'utf8');
    const result = await f.run(args);
    expect(result.code, result.output).toBe(0);
    for (const field of ['--schedule', '--prompt', '--prompt-file', '--calendar', '--calendar-day-type']) {
      expect(result.output).toContain(field);
    }
    expect(result.output).not.toMatch(STACK_FRAME);
    expect(readFileSync(f.path, 'utf8')).toBe(before);
  }));

  it.each([
    [['update', 'aabbccdd', '--every', '4h'], '--every'],
    [['update', 'aabbccdd'], '没有要修改的字段'],
    [['update', 'aabbccdd', '--schedule'], '--schedule'],
  ])('answers bad update arguments %j with the reason and the usage', (args, reason) => withFixture(async f => {
    const result = await f.run(args);
    expect(result.code, result.output).toBe(2);
    expect(result.output).toContain(reason);
    expect(result.output).toContain('botmux schedule update <id>');
    expect(result.output).not.toMatch(STACK_FRAME);
  }));

  it('answers an unknown schedule subcommand with the usage', () => withFixture(async f => {
    const result = await f.run(['frobnicate', 'aabbccdd']);
    expect(result.code, result.output).toBe(2);
    expect(result.output).toContain('未知子命令: frobnicate');
    expect(result.output).toContain('schedule update');
  }));

  it.each([[['--help']], [['-h']], [['help']]])('prints the schedule usage for schedule %j', args => withFixture(async f => {
    const result = await f.run(args);
    expect(result.code, result.output).toBe(0);
    for (const sub of ['schedule add', 'schedule update', 'schedule remove', '--schedule']) {
      expect(result.output).toContain(sub);
    }
  }));
});

describeBatched('schedule CLI pause/remove admission', 2, it => {
  // A bot turn cannot prove a current human operator, yet it may be cleaning
  // up a bot-policy task in that task's original topic. Only the owning daemon
  // can tell, so pause/remove must reach it instead of stopping at the CLI's
  // human-operator check; other management actions still stop there.
  it('leaves pause and remove from a turn without a human operator to the daemon', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await managed(f, proof => { proof.scheduleOperator = { ok: false, error: 'caller_not_allowed' }; }, 'om_live', observed);
    await f.run(['pause', f.task.id]);
    await f.run(['remove', f.task.id]);
    const resumed = await f.run(['resume', f.task.id]);
    expect(resumed.code, resumed.output).not.toBe(0);
    expect(observed.filter(request => typeof request.action === 'string').map(request => request.action))
      .toEqual(['pause', 'remove']);
  }), 60_000);
});

describeBatched('work calendar CLI configuration and persisted manual intent', 2, it => {
  it('lists the bundled CN region, coverage and official source without a local calendar file', () => withFixture(async f => {
    await managed(f);
    const listed = await f.run(['calendars']);
    expect(listed.code, listed.output).toBe(0);
    const cn = listed.output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line)).find(row => row.name === 'cn');
    expect(cn).toMatchObject({ name: 'cn', kind: 'builtin', region: 'CN', dataVersion: '2027.1',
      timeZone: 'Asia/Shanghai', coverage: { start: '2026-01-01', end: '2027-12-31' },
      source: { authority: '国务院办公厅', documentNo: '国办发明电〔2026〕10号' } });
    const updated = await f.run(['update', f.task.id, '--calendar', 'cn']);
    expect(updated.code, updated.output).toBe(0);
    expect(f.read()[f.task.id]).toMatchObject({ calendar: 'cn', ownerOpenId: f.task.ownerOpenId });
    const rest = await f.run(['update', f.task.id, '--calendar-day-type', 'restday']);
    expect(rest.code, rest.output).toBe(0);
    expect(f.read()[f.task.id]).toMatchObject({ calendar: 'cn', calendarDayType: 'restday' });
    const invalid = await f.run(['update', f.task.id, '--calendar-day-type', 'weekend']);
    expect(invalid.code).not.toBe(0);
    expect(f.read()[f.task.id].calendarDayType).toBe('restday');
    const local = join(f.root, '.botmux', 'bots', app, 'work-calendars.json');
    writeFileSync(local, JSON.stringify({ version: 1, calendars: { cn: {} } }));
    const shadowed = await f.run(['calendars']);
    expect(shadowed.code, shadowed.output).toBe(0);
    expect(shadowed.output).toContain('reserved_builtin_calendar');
    expect((await f.run(['update', f.task.id, '--calendar', 'none'])).code).toBe(0);
    expect(f.read()[f.task.id].calendarDayType).toBeUndefined();
  }), 60_000);
  it('binds, reads in another process and clears a calendar without changing routing/owner', () => withFixture(async f => {
    await managed(f);
    const before = f.read()[f.task.id];
    const updated = await f.run(['update', f.task.id, '--calendar', 'demo']);
    expect(updated.code, updated.output).toBe(0);
    expect(f.read()[f.task.id]).toMatchObject({ ...before, calendar: 'demo' });
    const definitions = JSON.parse(readFileSync(new URL('./fixtures/work-calendar/demo.json', import.meta.url), 'utf8'));
    writeFileSync(join(f.root, '.botmux', 'bots', app, 'work-calendars.json'), JSON.stringify(definitions));
    const [list, calendars] = await Promise.all([f.run(['list']), f.run(['calendars'])]);
    expect(list.code, list.output).toBe(0);
    expect(list.output).toContain('calendar: demo');
    expect(list.output).toContain('nextEligibleRunAt');
    expect(calendars.code, calendars.output).toBe(0);
    expect(calendars.output).toContain('"name":"demo"');
    expect((await f.run(['resume', f.task.id])).code).toBe(0);
    const requested = await f.run(['run', f.task.id]);
    expect(requested.code, requested.output).toBe(0);
    expect(f.read()[f.task.id].manualRunRequested).toBe(true);
    const cleared = await f.run(['update', f.task.id, '--calendar', 'none']);
    expect(cleared.code, cleared.output).toBe(0);
    expect(f.read()[f.task.id].calendar).toBeUndefined();
    expect(f.read()[f.task.id].ownerUnionId).toBe(before.ownerUnionId);
  }), 60_000);
  it('adds with --calendar and preserves exact prompt bytes', () => withFixture(async f => {
    await managed(f);
    const added = await f.run(['add', '0 9 * * *', 'fixture prompt', '--id', 'aabbcc01', '--calendar', 'demo', '--calendar-day-type', 'restday', '--chat-id', 'fixture_chat', '--new-topic', '--workdir', f.root]);
    expect(added.code, added.output).toBe(0);
    expect(f.read().aabbcc01).toMatchObject({ calendar: 'demo', calendarDayType: 'restday', prompt: 'fixture prompt', executionPosition: 'new-topic', larkAppId: app });
  }));
  it('refuses run on a paused task and tells the user to resume first', () => withFixture(async f => {
    await managed(f);
    expect((await f.run(['pause', f.task.id])).code).toBe(0);
    const paused = f.read()[f.task.id];
    const result = await f.run(['run', f.task.id]);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain('已暂停');
    expect(result.output).toContain('先恢复');
    expect(f.read()[f.task.id]).toEqual(paused);
  }));
});

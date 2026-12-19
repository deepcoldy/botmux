import './helpers/require-fenced-data-dir.js';
import { createHash } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 120_000 });
let dataDir: string;
vi.mock('../src/config.js', async original => { const actual = await original<typeof import('../src/config.js')>(); return { ...actual, config: { ...actual.config, session: { ...actual.config.session, get dataDir() { return dataDir; } } } }; });
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import { createBotmuxExecutionCapacityPort, routeExecutionCapacityPorts } from '../src/workflows/v3/botmux-execution-capacity.js';
import { createRemoteExecutionCapacityPort } from '../src/workflows/v3/execution-capacity-ipc.js';
import { prepareExecutionCapacityRequest } from '../src/workflows/v3/execution-capacity-preparation.js';
import { makeManualCliRunEnvelope, artifactRef, publishRunEnvelopeOnce } from '../src/workflows/v3/run-envelope.js';
import { serializeFrozenBotSnapshots } from '../src/workflows/v3/bot-resolve.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../src/services/sqlite-compat.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import { nativeExternalLeaseProvider, nativeReceiverFetch } from './helpers/execution-capacity-v3-native-receiver.js';
import type { ExecutionCapacityGrant, ExecutionCapacityPort } from '../src/workflows/v3/runtime-host-contract.js';
const A = 'rollback_rollback_A', B = 'rollback_rollback_B';
let child: ChildProcess | undefined, childExit: Promise<number | null> | undefined;
let db: DatabaseSyncLike | undefined, oldConfig: string | undefined;
const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const dutyPath = (g: ExecutionCapacityGrant, dir: string) => join(dir, `execution-capacity-rollback-${hash(g.token)}.json`);
const senderDutyPath = (g: ExecutionCapacityGrant, dir: string) => join(dir, `execution-capacity-sender-rollback-${hash(g.token)}.json`);
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
function row(g: ExecutionCapacityGrant) {
  return JSON.parse((db!.prepare('SELECT value FROM executing_session_capacity WHERE id=1').get() as { value: string }).value).records[g.subjectId];
}
function fault(g: ExecutionCapacityGrant) {
  // Real SQLite commits fail only when this exact held token leaves the ledger.
  db!.exec(`CREATE TRIGGER rollback_release_fault BEFORE UPDATE ON executing_session_capacity
    WHEN instr(OLD.value, '${g.token}') > 0 AND instr(NEW.value, '${g.token}') = 0
    BEGIN SELECT RAISE(ABORT, 'ROLLBACK_EXACT_RELEASE_FAULT'); END`);
}
async function fixture(remote = false, wrap?: (native: typeof fetch) => typeof fetch) {
  const app = remote ? B : A;
  registerBot({ larkAppId: A, larkAppSecret: '', apiOnly: true, cliId: 'codex', executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 10 } });
  registerBot({ larkAppId: B, larkAppSecret: '', apiOnly: true, cliId: 'codex', executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 10 } });
  const runId = 'rollback-rollback'; const runDir = join(dataDir, runId); mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'dag.json'), JSON.stringify({ runId, nodes: [{ id: 'work', type: 'goal', bot: 'target', goal: 'original rollback input', depends: [], inputs: [] }] }));
  writeFileSync(join(runDir, 'bots.snapshot.json'), JSON.stringify(serializeFrozenBotSnapshots(new Map([['target', { larkAppId: app, cliId: 'codex', workingDir: dataDir }]]))));
  const binding = { larkAppId: A, chatId: 'oc_rollback_rollback' };
  publishRunEnvelopeOnce(runDir, makeManualCliRunEnvelope({ runId, createdAt: new Date().toISOString(), authorizedAt: new Date().toISOString(), chatBinding: binding, artifacts: { dag: artifactRef(runDir, 'dag.json'), botSnapshots: artifactRef(runDir, 'bots.snapshot.json') } }));
  const p = prepareExecutionCapacityRequest({ receiverBot: app, runId, attemptId: 'work#001/attempts/001', attemptDir: join(runDir, 'work#001/attempts/001'), input: 'original rollback input', snapshot: { runDir, chatBinding: binding, attachmentRef: '/fixture/rollback.png' } });
  const external = nativeExternalLeaseProvider();
  let port: ExecutionCapacityPort;
  if (remote) {
    const receiverData = join(dataDir, 'receiver'); mkdirSync(receiverData);
    const evidence = join(process.env.V3_CAPACITY_EVIDENCE ?? dataDir, `rollback-receiver-${process.pid}-${Date.now()}`);
    child = spawnTsScript(join(process.cwd(), 'test/helpers/execution-capacity-v3-native-receiver.ts'), ['--receiver-server', B, dataDir, evidence], { cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: receiverData }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let stderr = ''; child.stderr!.on('data', b => stderr += String(b)); child.stdout!.resume();
    childExit = new Promise(resolve => child!.once('close', code => resolve(code)));
    const info: any = await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error(`receiver setup: ${stderr}`)), 60_000); child!.on('message', m => { if ((m as any)?.kind === 'ready') { clearTimeout(timer); resolve(m); } }); child!.once('error', reject); });
    const native = nativeReceiverFetch(child);
    port = createRemoteExecutionCapacityPort({ daemon: { larkAppId: B, ipcPort: info.port, bootInstanceId: info.bootInstanceId, executionCapacityIpcProtocol: 'v1' }, secret: 'native-capacity-synthetic-ipc-secret', fetchImpl: wrap ? wrap(native) : native });
    db = openDatabaseSyncOrThrow(join(info.sqliteDir, 'sessions.db'));
  } else {
    store.init(A); port = createBotmuxExecutionCapacityPort(A, { leaseProvider: external });
    db = openDatabaseSyncOrThrow(join(store.sessionStoreSqliteDir(A), 'sessions.db'));
  }
  const g = await port.reserve(p); await port.createIntent(g);
  return { port, p, g, external };
}
beforeEach(() => { dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'rollback-rollback-'))); oldConfig = process.env.BOTMUX_GLOBAL_CONFIG_FILE; const global = join(dataDir, 'global.json'); writeFileSync(global, '{}'); process.env.BOTMUX_GLOBAL_CONFIG_FILE = global; invalidateGlobalConfigCache(); child = undefined; childExit = undefined; db = undefined; });
afterEach(async () => { db?.close(); if (child?.connected) child.send({ kind: 'stop' }); if (childExit) { const code = await Promise.race([childExit, sleep(5000).then(() => 'timeout')]); if (code === 'timeout') { child?.kill('SIGKILL'); await childExit; throw new Error('owned receiver cleanup timeout'); } expect(code).toBe(0); } if (oldConfig === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE; else process.env.BOTMUX_GLOBAL_CONFIG_FILE = oldConfig; invalidateGlobalConfigCache(); rmSync(dataDir, { recursive: true, force: true }); });
describe('exact unexecuted rollback through real local and signed native receivers', () => {
  for (const status of ['present', 'unknown'] as const) it(`NOABSENCE-remote-${status}: receiver conserves actual external ownership`, async () => {
    const f = await fixture(true), binding = { runId: 'rollback-rollback', attemptId: f.p.subject.attemptId!, attemptDir: f.p.subject.attemptDir! };
    const file = join(binding.attemptDir, 'native-capacity-external-lease.json');
    if (status === 'present') f.external.acquire(binding); else writeFileSync(file, '{broken-external-receipt');
    const before = JSON.stringify(row(f.g)), lease = readFileSync(file, 'utf8');
    expect(await f.port.failUnexecuted(f.g, 'actual external uncertainty')).toMatchObject({ status: 'retained', grant: f.g });
    expect(JSON.stringify(row(f.g))).toBe(before); expect(readFileSync(file, 'utf8')).toBe(lease);
    expect(JSON.parse(readFileSync(dutyPath(f.g, binding.attemptDir), 'utf8')).status).toBe('pending');
  });
  it('SQL-EXACT: stale no-start primitive cannot release the same-subject successor', async () => {
    const f = await fixture(false);
    await f.port.failUnexecuted(f.g, 'first release');
    const newer = await f.port.reserve(f.p);
    const before = JSON.stringify(row(newer));
    const { transitionExecutionCapacitySubject } = await import('../src/services/execution-capacity.js');
    expect(() => transitionExecutionCapacitySubject(f.g, 'fail', 'stale exact receipt')).toThrow(/reservation changed/);
    expect(JSON.stringify(row(newer))).toBe(before);
    expect(await f.port.failUnexecuted(newer, 'actual successor')).toMatchObject({ status: 'released', grant: newer });
  });
  it('PUBLISH-BEFORE-IPC: exact pending duty is readable before the first real remote fail send', async () => {
    let observed: any;
    const f = await fixture(true, native => (async (url, init) => {
      if (String(url).endsWith('/fail')) {
        const sent = JSON.parse(String(init?.body));
        const [, , , , dir] = JSON.parse(sent.grant.subjectId);
        const path = senderDutyPath(sent.grant, dir);
        observed = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
      }
      return native(url, init);
    }) as typeof fetch);
    await f.port.failUnexecuted(f.g, 'before-wire');
    expect(observed).toMatchObject({ grant: f.g, status: 'pending' });
    expect(row(f.g).token).toBeUndefined();
  });
  for (const mode of ['local', 'remote', 'routed'] as const) {
    it(`ACK-409-${mode}: native release fault rejects await and leaves durable exact retry responsibility`, async () => {
      const f = await fixture(mode !== 'local'); const port = mode === 'routed' ? routeExecutionCapacityPorts(new Map([[B, f.port]])) : f.port;
      const inputHash = hash(readFileSync(join(f.p.subject.attemptDir!, 'execution-capacity-request.json'))); fault(f.g);
      let error: unknown; try { await port.failUnexecuted(f.g, 'rollback-fault'); } catch (e) { error = e; }
      // Give the old void implementation its actual receiver response; not an ACK substitute.
      await sleep(80);
      expect(String(error), 'actual fault must reach the awaited caller').toMatch(/ROLLBACK_EXACT_RELEASE_FAULT/);
      expect(row(f.g)).toMatchObject({ token: f.g.token, ownerEpoch: f.g.ownerEpoch });
      expect(existsSync(dutyPath(f.g, f.p.subject.attemptDir!)), 'pending rollback must be durably published').toBe(true);
      const duty = JSON.parse(readFileSync(dutyPath(f.g, f.p.subject.attemptDir!), 'utf8'));
      expect(duty).toMatchObject({ grant: f.g, status: 'pending', preparationDigest: inputHash });
      db!.exec('DROP TRIGGER rollback_release_fault');
      const result = await port.failUnexecuted(f.g, 'rollback-retry');
      expect(result).toMatchObject({ status: 'released', grant: f.g });
      expect(row(f.g).token).toBeUndefined(); expect(row(f.g).history.filter((i: any) => i.id === f.g.requestId && i.outcome === 'not_started')).toHaveLength(1);
      expect(hash(readFileSync(join(f.p.subject.attemptDir!, 'execution-capacity-request.json')))).toBe(inputHash);
    });
    it(`ACK-control-${mode}: exact absent release and duplicate ACK do not release a same-subject successor`, async () => {
      const f = await fixture(mode !== 'local'); const port = mode === 'routed' ? routeExecutionCapacityPorts(new Map([[B, f.port]])) : f.port;
      expect(await port.failUnexecuted(f.g, 'rollback-control')).toMatchObject({ status: 'released', grant: f.g });
      expect(await port.failUnexecuted(f.g, 'rollback-repeat')).toMatchObject({ status: 'already_released', grant: f.g });
      expect(row(f.g).token).toBeUndefined(); expect(row(f.g).history).toHaveLength(1);
      if (mode === 'local') {
        const newer = await port.reserve(f.p); expect(newer.token).not.toBe(f.g.token);
        expect(await port.failUnexecuted(f.g, 'rollback-late')).toMatchObject({ status: 'already_released', grant: f.g });
        expect(row(newer).token).toBe(newer.token);
        expect(() => port.failUnexecuted({ ...newer, ownerEpoch: f.g.ownerEpoch }, 'wrong-epoch')).toThrow(/changed|mismatch/);
      }
    });
  }
  it('ACK-LOST: receiver commits exact release, transport loses only original ACK, fresh adapter retries without second release', async () => {
    let drop = true, committed = false;
    const f = await fixture(true, native => (async (url, init) => {
      const response = await native(url, init);
      if (String(url).endsWith('/fail') && response.status === 200 && drop) { drop = false; committed = true; throw new Error('ROLLBACK_LOST_REAL_ACK'); }
      return response;
    }) as typeof fetch);
    await expect(Promise.resolve().then(() => f.port.failUnexecuted(f.g, 'rollback-lost'))).rejects.toThrow(/ROLLBACK_LOST_REAL_ACK/);
    expect(committed).toBe(true); expect(row(f.g).token).toBeUndefined();
    const senderPath = senderDutyPath(f.g, f.p.subject.attemptDir!);
    expect(existsSync(senderPath), 'sender needs its own durable responsibility before fail IPC').toBe(true);
    expect(JSON.parse(readFileSync(senderPath, 'utf8')), 'a receiver file is not an authenticated sender ACK').toMatchObject({ status: 'pending', grant: f.g });
    expect(JSON.parse(readFileSync(dutyPath(f.g, f.p.subject.attemptDir!), 'utf8')).status).toBe('released');
    // A new adapter has no origins map; it must hydrate the real preparation.
    const fresh = createRemoteExecutionCapacityPort({ daemon: { larkAppId: B, ipcPort: 12345, bootInstanceId: createHash('sha256').update('native-capacity-owned-receiver-boot').digest('base64url'), executionCapacityIpcProtocol: 'v1' }, secret: 'native-capacity-synthetic-ipc-secret', fetchImpl: nativeReceiverFetch(child!) });
    expect(await fresh.failUnexecuted(f.g, 'rollback-lost-retry')).toMatchObject({ status: 'already_released', grant: f.g });
    expect(JSON.parse(readFileSync(senderPath, 'utf8'))).toMatchObject({ status: 'released', grant: f.g });
    expect(row(f.g).history).toHaveLength(1);
  });
  it('SENDER-RECOVERY-ACK: lost authenticated recovery response retains sender duty until an exact retry ACK', async () => {
    let failDrop = true, recoveryDrop = true;
    const f = await fixture(true, native => (async (url, init) => {
      const response = await native(url, init);
      if (response.status === 200 && String(url).endsWith('/fail') && failDrop) { failDrop = false; throw new Error('ROLLBACK_SENDER_FAIL_ACK_LOST'); }
      if (response.status === 200 && String(url).endsWith('/rollback') && recoveryDrop) { recoveryDrop = false; throw new Error('ROLLBACK_SENDER_RECOVERY_ACK_LOST'); }
      return response;
    }) as typeof fetch);
    await expect(Promise.resolve().then(() => f.port.failUnexecuted(f.g, 'sender-recovery'))).rejects.toThrow(/ROLLBACK_SENDER_FAIL_ACK_LOST/);
    const path = senderDutyPath(f.g, f.p.subject.attemptDir!);
    expect(existsSync(path), 'sender duty must exist before the lost response').toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ status: 'pending', grant: f.g });
    await expect(Promise.resolve().then(() => f.port.recoverUnexecuted!(f.p))).rejects.toThrow(/ROLLBACK_SENDER_RECOVERY_ACK_LOST/);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ status: 'pending', grant: f.g });
    expect(JSON.parse(readFileSync(dutyPath(f.g, f.p.subject.attemptDir!), 'utf8')).status).toBe('released');
    expect(await f.port.recoverUnexecuted!(f.p)).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ status: 'released', grant: f.g });
    expect(row(f.g).history).toHaveLength(1);
  });
  it('SENDER-AUTH-ACK: a real receiver result with a corrupted signature cannot settle sender duty', async () => {
    let corrupt = true;
    const f = await fixture(true, native => (async (url, init) => {
      const response = await native(url, init);
      if (String(url).endsWith('/fail') && response.status === 200 && corrupt) {
        corrupt = false;
        const headers = new Headers(response.headers); headers.set('x-botmux-workflow-ipc-response-signature', 'invalid-owned-fixture-signature');
        return new Response(await response.text(), { status: response.status, headers });
      }
      return response;
    }) as typeof fetch);
    await expect(Promise.resolve().then(() => f.port.failUnexecuted(f.g, 'bad-signature'))).rejects.toThrow(/authentication/);
    const path = senderDutyPath(f.g, f.p.subject.attemptDir!);
    expect(existsSync(path), 'sender duty must survive rejected authentication').toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ status: 'pending', grant: f.g });
    expect(row(f.g).token).toBeUndefined();
    expect(await f.port.failUnexecuted(f.g, 'authenticated-retry')).toMatchObject({ status: 'already_released', grant: f.g });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ status: 'released', grant: f.g });
  });
  for (const status of ['present', 'unknown', 'throw'] as const) it(`NOABSENCE-${status}: local no-start request cannot close present or uncertain external ownership`, async () => {
    const f = await fixture(); const binding = { runId: f.p.subject.runId!, attemptId: f.p.subject.attemptId!, attemptDir: f.p.subject.attemptDir! };
    if (status === 'present') f.external.acquire(binding);
    const real = f.external.lookup!;
    const guarded = createBotmuxExecutionCapacityPort(A, { leaseProvider: { ...f.external, lookup: b => status === 'throw' ? (() => { throw new Error('ROLLBACK_LOOKUP_UNKNOWN'); })() : status === 'unknown' ? { status: 'unknown' } : real(b) } });
    const before = JSON.stringify(row(f.g));
    const result = await guarded.failUnexecuted(f.g, 'rollback-noabsence');
    expect(result).toMatchObject({ status: 'retained', grant: f.g });
    expect(JSON.stringify(row(f.g))).toBe(before);
  });
});

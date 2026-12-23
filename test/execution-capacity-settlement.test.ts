import './helpers/require-fenced-data-dir.js';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it, expect } from 'vitest';
import { spawnTsScript } from './helpers/ts-runner.js';

const OUT = process.env.CAPACITY_SETTLEMENT_EVIDENCE ?? mkdtempSync(join(tmpdir(), 'capacity-settlement-evidence-'));
function fixture(name: string) { const dataDir = mkdtempSync(join(tmpdir(), `settlement-${name}-`)); const out = join(OUT, name); mkdirSync(out, { recursive: true }); return { dataDir, out, trace: join(dataDir, 'native.ndjson') }; }
async function stage(f: ReturnType<typeof fixture>, name: string, extra: object = {}) {
  const output = join(f.out, `${name}.json`), spec = join(f.out, `${name}-spec.json`);
  writeFileSync(spec, JSON.stringify({ stage: name, trace: f.trace, output, ...extra }));
  const child = spawnTsScript(join(process.cwd(), 'test/execution-capacity-settlement-stage.ts'), [spec], { cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: f.dataDir }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout?.on('data', data => { stdout += data.toString(); }); child.stderr?.on('data', data => { stderr += data.toString(); });
  const result = await new Promise<{ pid?: number; code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) => resolve({ pid: child.pid, code, signal })); });
  writeFileSync(join(f.out, `${name}-process.json`), JSON.stringify({ ...result, stdout, stderr, spawnargs: child.spawnargs }, null, 2));
  expect(result.code, stderr).toBe(0); expect(result.signal).toBeNull();
  const value = JSON.parse(readFileSync(output, 'utf8'));
  expect(value.safetyExpired).not.toBe(true);
  for (const worker of value.children ?? value.faulted?.children ?? []) { expect(worker.exitCode).toBe(0); expect(worker.signalCode).toBeNull(); }
  return value;
}
function oldRow(value: any) { return Object.values(value.state.records).find((row: any) => row.subject?.runId === 'settlement-original') as any; }
function pending(value: any) {
  const row = oldRow(value);
  expect(value.intent, 'retry responsibility must be fsynced, not only an in-memory timer or wider rescan').toMatchObject({ version: 1, status: 'pending', binding: value.binding ?? { runId: 'settlement-original', attemptId: 'work#001/attempts/001' }, grant: { receiverBot: 'durable_settlement', subjectId: row.sessionId, requestId: row.inFlight[0]?.id ?? row.history[0]?.id, ownerEpoch: row.ownerEpoch }, leaseIdentity: row.leaseIdentity });
  expect(typeof value.originalGrant?.token).toBe('string');
  expect(value.originalGrant).toMatchObject({
    receiverBot: 'durable_settlement', subjectId: row.sessionId, ownerEpoch: row.ownerEpoch,
  });
  expect(value.intent.grant).toEqual(value.originalGrant);
  expect(value.intent.terminalProof).toMatch(/^[a-f0-9]{64}$/);
}
function recovered(value: any) {
  expect(value.originalCalls).toBe(0); expect(value.held).toBe(0);
  expect(value.intent).toMatchObject({ status: 'finalized' });
  expect(oldRow(value).history).toHaveLength(1); expect(oldRow(value).terminalProof).toBe(value.intent.terminalProof);
  expect(value.native.filter((event: any) => event.type === 'native_input' && event.attemptDir.includes('/settlement-original/'))).toHaveLength(1);
}

// chmod-based denial is real for the non-root CI runner, but root bypasses it
// with CAP_DAC_OVERRIDE. Do not turn that host capability into a product red.
const itWithPermissionFault = process.platform === 'win32' || process.getuid?.() === 0 ? it.skip : it;

describe('durable settlement responsibility across process owner exit', () => {
  for (const verdict of ['success', 'failed', 'blocked', 'cancelled']) it(`persists exact pending responsibility before failed SQLite release; durable ${verdict}`, async () => {
    const f = fixture(`verdict-${verdict}`); const seed = await stage(f, 'seed-sql', { verdict });
    expect(seed.outcome.runStatus).toBe(verdict === 'success' ? 'succeeded' : verdict);
    expect(oldRow(seed.faulted).token).toBeTruthy(); expect(seed.faulted.fence.status).toBe('dead'); pending(seed.faulted);
    const recover = await stage(f, 'recover'); recovered(recover);
    expect(recover.intent.grant).toEqual(seed.faulted.intent.grant); expect(recover.intent.terminalProof).toBe(seed.faulted.intent.terminalProof);
  }, 25000);

  for (const policy of ['off', 'zero'] as const) it(`previously charged closed attempt settles with current policy ${policy} without original replay`, async () => {
    const f = fixture(`policy-${policy}`); const seed = await stage(f, 'seed-sql'); pending(seed.faulted);
    recovered(await stage(f, 'recover', { policy }));
  }, 25000);

  it('a second release failure at a fresh owner keeps the same durable tuple for the next owner', async () => {
    const f = fixture('second-owner'); const seed = await stage(f, 'seed-sql'); pending(seed.faulted);
    const retry = await stage(f, 'recover-fault'); expect(retry.held).toBe(1); pending(retry.faulted);
    expect(retry.intent).toEqual(seed.intent); expect(retry.originalCalls).toBe(0);
    const recover = await stage(f, 'recover'); recovered(recover); expect(recover.intent.grant).toEqual(seed.intent.grant);
  }, 30000);

  for (const prefix of ['pending', 'release', 'finalize'] as const) it(`normal process exit after ${prefix} prefix restores release/finalization responsibility`, async () => {
    const f = fixture(`prefix-${prefix}`); const seed = await stage(f, 'seed-prefix', { prefix });
    expect(seed.prefix).toBe(prefix); pending(seed);
    expect(seed.journal.some((event: any) => event.type === 'nodeSucceeded')).toBe(true);
    if (prefix === 'pending') expect(oldRow(seed).token).toBeTruthy(); else expect(oldRow(seed).token).toBeUndefined();
    if (prefix === 'release') expect(seed.fence.status).toBe('dead');
    const recover = await stage(f, 'recover'); recovered(recover); expect(recover.intent.grant).toEqual(seed.intent.grant);
  }, 25000);

  it('rejects a corrupted pending-intent token against the independently observed original grant after SQL release', async () => {
    const f = fixture('exact-grant-assertion'); const seed = await stage(f, 'seed-prefix', { prefix: 'release' });
    pending(seed); expect(oldRow(seed).token).toBeUndefined(); expect(typeof seed.originalGrant.token).toBe('string');
    const corrupt = structuredClone(seed); corrupt.intent.grant.token = 'not-the-original-grant';
    expect(() => pending(corrupt)).toThrow();
  }, 25000);

  itWithPermissionFault('real persistent-intent write failure holds capacity and leaves cleanup for a fresh owner', async () => {
    const f = fixture('write-failure'); const seed = await stage(f, 'seed-write-fault');
    expect(seed.faulted.intent).toBeNull(); expect(oldRow(seed.faulted).token).toBeTruthy(); expect(oldRow(seed.faulted).history).toHaveLength(0);
    expect(seed.faulted.fence.status).toBe('dead'); recovered(await stage(f, 'recover'));
  }, 25000);

  it('unknown exact physical fence retains the durable pending intent and never replays original input', async () => {
    const f = fixture('unknown'); const seed = await stage(f, 'seed-sql'); pending(seed.faulted);
    const unknown = await stage(f, 'recover-unknown'); expect(unknown.settled).toBe(false); expect(unknown.held).toBe(1); expect(unknown.originalCalls).toBe(0);
    expect(unknown.observed.intent).toEqual(seed.intent); expect(unknown.observed.fence.status).toBe('unknown');
    recovered(await stage(f, 'recover'));
  }, 25000);

  it('cancelled old generation and duplicate late callbacks cannot release the executing successor', async () => {
    const f = fixture('late-cancel'); await stage(f, 'seed-sql', { verdict: 'cancelled' });
    const recover = await stage(f, 'recover', { late: true }); recovered(recover);
    expect(recover.late.successorToken).toBeTruthy(); expect(recover.late.tokenAfterLate).toBe(recover.late.successorToken);
    expect(recover.late.heldAfterLate).toBe(1); expect(recover.late.originalHistory).toBe(1); expect(recover.late.waitingAfterLate).toBe(1);
    expect(Object.values(recover.late.queuedBefore.state.records).filter((row: any) => row.phase === 'waiting_for_capacity')).toHaveLength(2);
    expect(recover.late.queuedBefore.native.filter((event: any) => event.type === 'native_input')).toHaveLength(1);
    expect(recover.native.filter((event: any) => event.type === 'native_input')).toHaveLength(3);
  }, 25000);

  for (const corrupt of ['token', 'owner', 'digest', 'binding'] as const) it(`mismatched persisted ${corrupt} keeps the exact held receipt without replay or finalization`, async () => {
    const f = fixture(`mismatch-${corrupt}`); await stage(f, 'seed-sql');
    const refused = await stage(f, 'recover-corrupt', { corrupt });
    expect(refused.held).toBe(1); expect(refused.tokenAfter).toBe(refused.oldToken); expect(refused.originalCalls).toBe(0);
    expect(refused.observed.intent.status).toBe('pending'); expect(oldRow(refused.observed).history).toHaveLength(0);
    recovered(await stage(f, 'recover'));
  }, 25000);
});

import './helpers/require-fenced-data-dir.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fenceHomeRootedEnv } from './helpers/fence-home-env.js';
import { isInsideDir } from './helpers/require-fenced-data-dir.js';
import { spawnSyncTsScript } from './helpers/ts-runner.js';

type NativeResult = {
  selection: string;
  pid: number;
  execPath: string;
  runtimeVersion: string;
  result: {
    rounds?: number;
    window?: number;
    measurements: Record<string, number>;
    checks: Record<string, boolean>;
    audit?: { unknownExact: boolean; unsettledExact: boolean; queryableUnknownExact: boolean };
    sql: { independentSqlReadExact: boolean; engine: string };
    historyIds?: string[];
    expectedNewestIds?: string[];
    resolvedPriorUUIDs?: string[];
    expectedNewestUUIDs?: string[];
    noticeAudit?: Record<string, unknown>;
  };
};

/** The importer receives a fresh HOME, data directory and environment. Nothing
 * in this suite substitutes a capacity counter, SQL store or completion API.
 * Optional evidence writes are explicit test-author artifacts, outside product
 * data and only when the native runner supplies M1_RETENTION_EVIDENCE_DIR.
 */
function exercise(selection: string): NativeResult['result'] {
  expect(process.env.BOTMUX_FENCED_RUN).toBe('1');
  expect(process.env.BOTMUX_NO_CLAIM).toBe('1');
  const fenceRoot = process.env.__TEST_DATA_DIR_FENCE;
  expect(fenceRoot).toBeDefined();
  const owned = mkdtempSync(join(fenceRoot!, `m1-retention-${selection}-`));
  const home = join(owned, 'home'), data = join(owned, 'data'), tmp = join(owned, 'tmp');
  for (const directory of [home, data, tmp]) mkdirSync(directory);
  const env = { ...process.env, HOME: home, USERPROFILE: home, SESSION_DATA_DIR: data,
    BOTMUX_MOJO_WORKSPACE_ROOT: join(owned, 'mojo'), TMPDIR: tmp };
  fenceHomeRootedEnv(home, env);
  expect(isInsideDir(home, fenceRoot)).toBe(true);
  expect(isInsideDir(data, fenceRoot)).toBe(true);
  const script = join(process.cwd(), 'test/helpers/execution-capacity-retention-child.ts');
  let stdout = '', stderr = '';
  try {
    const native = spawnSyncTsScript(script, [selection], { cwd: process.cwd(), env,
      stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 90_000, maxBuffer: 32 * 1024 * 1024 });
    stdout = String(native.stdout ?? ''); stderr = String(native.stderr ?? '');
    const rows = stdout.split('\n').filter(line => line.startsWith('M1_RETENTION_RESULT '));
    const evidence = process.env.M1_RETENTION_EVIDENCE_DIR;
    if (evidence) {
      mkdirSync(evidence, { recursive: true });
      writeFileSync(join(evidence, `${selection}-process.json`), JSON.stringify({
        selection, cwd: process.cwd(), script, childArgs: [selection], parentExecPath: process.execPath,
        pid: native.pid, status: native.status, signal: native.signal, error: native.error?.message,
        stdout, stderr, fencedHome: home, fencedData: data, temporaryRoot: owned,
      }, null, 2) + '\n');
      if (rows.length === 1) writeFileSync(join(evidence, `${selection}-result.json`), rows[0]!.slice('M1_RETENTION_RESULT '.length) + '\n');
    }
    // A constructor/import/SQL setup error is NOT an eligible bounded-retention
    // RED. Native receipts retain these fixture outcomes separately.
    expect(native.error, stderr).toBeUndefined();
    expect(native.signal, stderr).toBeNull();
    expect(native.status, stderr || stdout).toBe(0);
    expect(rows.length, stderr || stdout).toBe(1);
    const nativeResult = JSON.parse(rows[0]!.slice('M1_RETENTION_RESULT '.length)) as NativeResult;
    expect(nativeResult.selection).toBe(selection);
    expect(nativeResult.pid).not.toBe(process.pid);
    expect(nativeResult.result.sql.independentSqlReadExact).toBe(true);
    expect(Object.keys(nativeResult.result.checks).length).toBeGreaterThan(0);
    for (const [check, passed] of Object.entries(nativeResult.result.checks)) expect(passed, check).toBe(true);
    if (nativeResult.result.audit) {
      expect(nativeResult.result.audit.unknownExact).toBe(true);
      expect(nativeResult.result.audit.unsettledExact).toBe(true);
      expect(nativeResult.result.audit.queryableUnknownExact).toBe(true);
    }
    return nativeResult.result;
  } finally {
    rmSync(owned, { recursive: true, force: true });
  }
}

const historyCases = [
  ['M1-H-REJECT', 'reject', 'permission-rejected waiting input'],
  ['M1-H-FOLLOWUP-REJECT', 'followup-reject', 'revoked held-token follow-up input'],
  ['M1-H-CANCEL', 'cancel', 'cancelled waiting input'],
  ['M1-H-STARTFAIL', 'startfail', 'resolved pre-IPC failed-start input'],
  ['M1-H-TEARDOWN', 'teardown', 'authoritative teardown input'],
  ['M1-H-V3-COMPLETE', 'v3-complete', 'v3 subject terminal completion'],
  ['M1-H-V3-FAIL', 'v3-fail', 'resolved unexecuted v3 subject failure'],
] as const;

describe('m1 terminal history and prior-notice bounded retention', () => {
  for (const [id, selection, meaning] of historyCases) {
    it(`${id} bounds 300 rounds of ${meaning} to newest 128 resolved receipts`, () => {
      const result = exercise(selection);
      expect(result.rounds).toBe(300);
      expect(result.measurements.inputUniqueCount).toBe(300);
      expect(result.historyIds?.slice(-128)).toEqual(result.expectedNewestIds);
      // All real-SQL, uniqueness, exact UNKNOWN/unsettled preservation and
      // duplicate/capacity controls above must pass before this behavioral RED.
      expect(result.measurements.historyCount, `${selection}: resolved terminal-history retention after 300 real API rounds`).toBeLessThanOrEqual(128);
    }, 100_000);
  }
  for (const [id, selection, kind] of [
    ['M1-N-SENT', 'notices-sent', 'sent'],
    ['M1-N-SUPPRESSED', 'notices-suppressed', 'suppressed'],
  ] as const) {
    it(`${id} bounds 300 resolved ${kind} prior queue notices to newest 128 UUIDs`, () => {
      const result = exercise(selection);
      expect(result.rounds).toBe(300);
      expect(result.measurements.noticeUniqueCount).toBe(300);
      expect(result.resolvedPriorUUIDs?.slice(-128)).toEqual(result.expectedNewestUUIDs);
      expect(result.measurements.pendingAfter).toBe(1);
      expect(result.measurements.resolvedPriorCount, `${kind}: resolved prior-notice retention after 300 distinct original UUIDs`).toBeLessThanOrEqual(128);
    }, 100_000);
  }

  for (const [id, selection, meaning] of [
    ['M1-C-ORDINARY', 'ordinary', 'ordinary terminal completion'],
    ['M1-C-SCREEN', 'screen', 'qualified main-settled screen completion'],
    ['M1-C-EMPTY', 'empty', 'empty-opening idle completion'],
  ] as const) {
    it(`${id} existing ${meaning} already retains exact newest 128 of 300`, () => {
      const result = exercise(selection);
      expect(result.rounds).toBe(300);
      expect(result.measurements.historyCount).toBe(128);
      expect(result.measurements.heldAfter).toBe(2);
    }, 100_000);
  }
  it('M1-C-SAME-RECORD-UNKNOWN pruning 300 ordinary completions preserves exact attempted UNKNOWN and submitted unsettled identities/bookkeeping', () => {
    const result = exercise('mixed-ordinary');
    expect(result.measurements.historyCount).toBe(128);
    expect(result.measurements.inFlightAfter).toBe(2);
    expect(result.measurements.heldAfter).toBe(1);
  }, 100_000);
  it('M1-C-RESPONSIBILITIES 300 cancellations cannot alter original token UNKNOWN/prepared/submitted/pending/background or query snapshots', () => {
    const result = exercise('guard-only');
    expect(result.rounds).toBe(300);
    expect(result.measurements.heldAfter).toBe(2);
    // This is a responsibility control, NOT a passing cancellation retention gate.
  }, 100_000);
  it('M1-C-OLD-UNKNOWN-NOTICE original UNKNOWN beyond 128 resolved notices survives and its exact late UUID ACK cannot alter the newer UNKNOWN notice', () => {
    const result = exercise('old-unknown-notice');
    expect(result.measurements.noticeUniqueCount).toBe(300);
    expect(result.noticeAudit?.outsideResolvedWindow).toBe(true);
    expect(result.noticeAudit?.oldAckChangesOnlyExactOldUuid).toBe(true);
    expect(result.noticeAudit?.duplicateOldAckNoMutation).toBe(true);
  }, 100_000);
  it('M1-C-OLD-PENDING-NOTICE original pending notice beyond 128 resolved notices retains its entire original identity', () => {
    const result = exercise('old-pending-notice');
    expect(result.measurements.noticeUniqueCount).toBe(300);
    expect(result.noticeAudit?.outsideResolvedWindow).toBe(true);
  }, 100_000);
  it('M1-C-IDEMPOTENCY exact not-started retry transfers the original input once and duplicate/stale callbacks cannot change counts or successor token', () => {
    const result = exercise('idempotency');
    expect(result.measurements.historyCount).toBe(1);
    expect(result.measurements.heldAfter).toBe(2);
    expect(result.checks.originalRetryIdentityPreserved).toBe(true);
  }, 100_000);
  it('M1-C-INPUT-CAPACITY existing real default 128 input bound and configured one-waiter bound stay load-bearing with held pending work untouched', () => {
    const result = exercise('input-capacity');
    expect(result.measurements.retainedResponsibilityBeforeQualifiedTeardown).toBe(128);
    expect(result.measurements.heldAfter).toBe(2);
  }, 100_000);
  for (const [id, selection, meaning] of [
    ['M1-C-V3-UNKNOWN', 'v3-unknown', 'unknown external lease/main-terminal held receipt'],
    ['M1-C-V3-FINALIZE-PENDING', 'v3-finalize-pending', 'SQL-released but durable finalization-pending receipt'],
  ] as const) {
    it(`${id} 300 unrelated terminal rounds retain the exact ${meaning}, then a fresh real port completes it once without fabricated Session`, () => {
      const result = exercise(selection);
      expect(result.measurements.unrelatedUniqueChurnInputs).toBe(300);
      expect(result.measurements.providerFinalized).toBe(1);
      expect(result.measurements.callerFinalized).toBe(1);
      expect(result.measurements.heldAfter).toBe(2);
      expect(result.checks.exactDurableFinalizeResponsibility).toBe(true);
    }, 100_000);
  }
});

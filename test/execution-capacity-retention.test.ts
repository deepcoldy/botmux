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
 * data and only when the native runner supplies RETENTION_EVIDENCE_DIR.
 */
function exercise(selection: string): NativeResult['result'] {
  expect(process.env.BOTMUX_FENCED_RUN).toBe('1');
  expect(process.env.BOTMUX_NO_CLAIM).toBe('1');
  const fenceRoot = process.env.__TEST_DATA_DIR_FENCE;
  expect(fenceRoot).toBeDefined();
  const owned = mkdtempSync(join(fenceRoot!, `retention-${selection}-`));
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
    const rows = stdout.split('\n').filter(line => line.startsWith('RETENTION_RESULT '));
    const evidence = process.env.RETENTION_EVIDENCE_DIR;
    if (evidence) {
      mkdirSync(evidence, { recursive: true });
      writeFileSync(join(evidence, `${selection}-process.json`), JSON.stringify({
        selection, cwd: process.cwd(), script, childArgs: [selection], parentExecPath: process.execPath,
        pid: native.pid, status: native.status, signal: native.signal, error: native.error?.message,
        stdout, stderr, fencedHome: home, fencedData: data, temporaryRoot: owned,
      }, null, 2) + '\n');
      if (rows.length === 1) writeFileSync(join(evidence, `${selection}-result.json`), rows[0]!.slice('RETENTION_RESULT '.length) + '\n');
    }
    // A constructor/import/SQL setup error is a fixture failure, not a bounded-retention
    // result. Native receipts retain these fixture outcomes separately.
    expect(native.error, stderr).toBeUndefined();
    expect(native.signal, stderr).toBeNull();
    expect(native.status, stderr || stdout).toBe(0);
    expect(rows.length, stderr || stdout).toBe(1);
    const nativeResult = JSON.parse(rows[0]!.slice('RETENTION_RESULT '.length)) as NativeResult;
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
  ['HISTORY-REJECT', 'reject', 'permission-rejected waiting input'],
  ['HISTORY-FOLLOWUP-REJECT', 'followup-reject', 'revoked held-token follow-up input'],
  ['HISTORY-CANCEL', 'cancel', 'cancelled waiting input'],
  ['HISTORY-STARTFAIL', 'startfail', 'resolved pre-IPC failed-start input'],
  ['HISTORY-TEARDOWN', 'teardown', 'authoritative teardown input'],
  ['HISTORY-V3-COMPLETE', 'v3-complete', 'v3 subject terminal completion'],
  ['HISTORY-V3-FAIL', 'v3-fail', 'resolved unexecuted v3 subject failure'],
] as const;

describe('retention terminal history and prior-notice bounded retention', () => {
  for (const [id, selection, meaning] of historyCases) {
    it(`${id} bounds 300 rounds of ${meaning} to newest 128 resolved receipts`, () => {
      const result = exercise(selection);
      expect(result.rounds).toBe(300);
      expect(result.measurements.inputUniqueCount).toBe(300);
      expect(result.historyIds?.slice(-128)).toEqual(result.expectedNewestIds);
      // All real-SQL, uniqueness, exact UNKNOWN/unsettled preservation and
      // duplicate/capacity controls above must pass before the retention assertion.
      expect(result.measurements.historyCount, `${selection}: resolved terminal-history retention after 300 real API rounds`).toBeLessThanOrEqual(128);
    }, 100_000);
  }
  for (const [id, selection, kind] of [
    ['NOTICE-SENT', 'notices-sent', 'sent'],
    ['NOTICE-SUPPRESSED', 'notices-suppressed', 'suppressed'],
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
    ['RETENTION-ORDINARY', 'ordinary', 'ordinary terminal completion'],
    ['RETENTION-SCREEN', 'screen', 'qualified main-settled screen completion'],
    ['RETENTION-EMPTY', 'empty', 'empty-opening idle completion'],
  ] as const) {
    it(`${id} existing ${meaning} already retains exact newest 128 of 300`, () => {
      const result = exercise(selection);
      expect(result.rounds).toBe(300);
      expect(result.measurements.historyCount).toBe(128);
      expect(result.measurements.heldAfter).toBe(2);
    }, 100_000);
  }
  it('RETENTION-SAME-RECORD-UNKNOWN pruning 300 ordinary completions preserves exact attempted UNKNOWN and submitted unsettled identities/bookkeeping', () => {
    const result = exercise('mixed-ordinary');
    expect(result.measurements.historyCount).toBe(128);
    expect(result.measurements.inFlightAfter).toBe(2);
    expect(result.measurements.heldAfter).toBe(1);
  }, 100_000);
  it('RETENTION-RESPONSIBILITIES 300 cancellations cannot alter original token UNKNOWN/prepared/submitted/pending/background or query snapshots', () => {
    const result = exercise('guard-only');
    expect(result.rounds).toBe(300);
    expect(result.measurements.heldAfter).toBe(2);
    // This control verifies that unrelated responsibilities remain unchanged.
  }, 100_000);
  it('RETENTION-OLD-UNKNOWN-NOTICE original UNKNOWN beyond 128 resolved notices survives and its exact late UUID ACK cannot alter the newer UNKNOWN notice', () => {
    const result = exercise('old-unknown-notice');
    expect(result.measurements.noticeUniqueCount).toBe(300);
    expect(result.noticeAudit?.outsideResolvedWindow).toBe(true);
    expect(result.noticeAudit?.oldAckChangesOnlyExactOldUuid).toBe(true);
    expect(result.noticeAudit?.duplicateOldAckNoMutation).toBe(true);
  }, 100_000);
  it('RETENTION-OLD-PENDING-NOTICE cancellation moves an unclaimed notice into the resolved window', () => {
    const result = exercise('old-pending-notice');
    expect(result.measurements.noticeUniqueCount).toBe(300);
    expect(result.measurements.priorTotalCount).toBe(128);
    expect(result.resolvedPriorUUIDs).toEqual(result.expectedNewestUUIDs);
  }, 100_000);
  it('RETENTION-IDEMPOTENCY exact not-started retry transfers the original input once and duplicate/stale callbacks cannot change counts or successor token', () => {
    const result = exercise('idempotency');
    expect(result.measurements.historyCount).toBe(1);
    expect(result.measurements.heldAfter).toBe(2);
    expect(result.checks.originalRetryIdentityPreserved).toBe(true);
  }, 100_000);
  it('RETENTION-INPUT-CAPACITY existing real default 128 input bound and configured one-waiter bound stay load-bearing with held pending work untouched', () => {
    const result = exercise('input-capacity');
    expect(result.measurements.retainedResponsibilityBeforeQualifiedTeardown).toBe(128);
    expect(result.measurements.heldAfter).toBe(2);
  }, 100_000);
  for (const [id, selection, meaning] of [
    ['RETENTION-V3-UNKNOWN', 'v3-unknown', 'unknown external lease/main-terminal held receipt'],
    ['RETENTION-V3-FINALIZE-PENDING', 'v3-finalize-pending', 'SQL-released but durable finalization-pending receipt'],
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

import { expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSyncTsScript } from '../helpers/ts-runner.js';
import {
  boardDirFor, loadSecretaryState, stateFilePath, writeJsonAtomic,
} from '../../src/secretary-v2/index.js';

it('a real process exit before crossing can recover after a grace wait and sends exactly once', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'secv2-process-recovery-'));
  const script = fileURLToPath(new URL('../fixtures/secretary-v2-nudge-crash.ts', import.meta.url));
  const env = { PATH: process.env.PATH, HOME: dataDir, SESSION_DATA_DIR: dataDir };
  try {
    const crashed = spawnSyncTsScript(script, ['crash', dataDir], {
      env, encoding: 'utf8', timeout: 30_000,
    });
    expect(crashed.status, `${crashed.stdout}${crashed.stderr}`).toBe(42);
    expect(JSON.parse(readFileSync(join(dataDir, 'crash-marker.json'), 'utf8'))).toMatchObject({
      stage: 'final-beforeWrite-membership', requestKey: 'om_process_turn:crash_req',
    });

    const ctx = { dataDir, secretaryAppId: 'cli_process_recovery', ownerUnionId: 'on_process_owner' };
    const pendingState = loadSecretaryState(ctx);
    const pending = pendingState.pendingNudges[0]!;
    expect(pending).toMatchObject({ requestKey: 'om_process_turn:crash_req', state: 'sent_unknown' });
    expect(pending.claimId).toBeTruthy();
    expect(pending.claimedAt).toBeTruthy();
    expect(pending.crossedAt).toBeUndefined();

    // Simulate the recovery grace window without sleeping or changing the host wall clock.
    pending.claimedAt = '2000-01-01T00:00:00+08:00';
    writeJsonAtomic(stateFilePath(boardDirFor(dataDir, ctx.secretaryAppId, ctx.ownerUnionId)), pendingState);

    const retry = spawnSyncTsScript(script, ['retry', dataDir], {
      env, encoding: 'utf8', timeout: 30_000,
    });
    expect(retry.status, `${retry.stdout}${retry.stderr}`).toBe(0);
    const line = String(retry.stdout).split('\n').find(row => row.startsWith('RETRY_RESULT='));
    expect(line, String(retry.stdout)).toBeTruthy();
    const result = JSON.parse(line!.slice('RETRY_RESULT='.length));
    expect(result).toMatchObject({ first: 'ok', sendCalls: 1, pending: [], outcome: {
      outcome: 'confirmed', feishuMessageId: 'om_recovered_once', requestKey: 'om_process_turn:crash_req',
    } });
    expect(result.replayText).toContain('重复请求');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 90_000);

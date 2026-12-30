/**
 * Unit tests for async-trigger-store: recordPending, recordCompleted, lookup —
 * the durable backing that lets trigger-result survive a daemon
 * restart (design A).
 *
 * Uses a real temp directory with vi.mock to redirect config.session.dataDir,
 * mirroring frozen-card-store.test.ts.
 *
 * Run:  pnpm vitest run test/async-trigger-store.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { NATIVE_GATEWAY_MERGED_TURNS_ENV } from '../src/core/runtime-mode.js';
import { logger } from '../src/utils/logger.js';

let tempDir: string;

vi.mock('../src/config.js', () => ({
  config: {
    session: {
      get dataDir() { return tempDir; },
    },
  },
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const writeFault = vi.hoisted(() => ({ on: false }));
vi.mock('../src/utils/atomic-write.js', async original => {
  const actual = await original<typeof import('../src/utils/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteFileSync: (...args: Parameters<typeof actual.atomicWriteFileSync>) => {
      if (writeFault.on) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      return actual.atomicWriteFileSync(...args);
    },
  };
});

import {
  recordPending,
  recordCompleted,
  recordCompletedStrict,
  bindGatewayAbsorptionsStrict,
  lookupGatewayAbsorption,
  repairPendingCompletion,
  recordFailedStrict,
  recordTerminalFailureStrict,
  supersedePendingTriggerByCompletedSuccessorStrict,
  recordInterruptedStrict,
  lookup,
  lookupStrict,
  recordSteerParked,
  followSteerParkedChain,
  setAsyncTriggerSettlementObserver,
} from '../src/services/async-trigger-store.js';

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'async-trigger-store-test-'));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('recordPending + lookup', () => {
  it('returns undefined for an unknown session', () => {
    expect(lookup('nope')).toBeUndefined();
  });

  it('records a pending trigger and resolves it by sessionId (latest)', () => {
    recordPending('sess1', 'trg_a', 1000, 'cli_test');
    const got = lookup('sess1');
    expect(got?.triggerId).toBe('trg_a');
    expect(got?.result.status).toBe('pending');
    expect(got?.result.createdAt).toBe(1000);
  });

  it('resolves by explicit triggerId even when not the latest', () => {
    recordPending('sess1', 'trg_a', 1000, 'cli_test');
    recordPending('sess1', 'trg_b', 2000, 'cli_test');
    // latest is trg_b
    expect(lookup('sess1')?.triggerId).toBe('trg_b');
    // explicit still finds trg_a
    const a = lookup('sess1', 'trg_a');
    expect(a?.triggerId).toBe('trg_a');
    expect(a?.result.status).toBe('pending');
  });

  it('returns undefined for an unknown triggerId on a known session', () => {
    recordPending('sess1', 'trg_a', 1000, 'cli_test');
    expect(lookup('sess1', 'trg_missing')).toBeUndefined();
  });

  it('never downgrades completed, failed, or interrupted triggers back to pending', () => {
    recordPending('sess_term', 'trg_completed', 1000, 'cli_test');
    recordCompletedStrict('sess_term', 'trg_completed', 'final answer', 2000, 'cli_test');
    recordPending('sess_term', 'trg_failed_unknown', 1100, 'cli_test');
    recordFailedStrict('sess_term', 'trg_failed_unknown', 2100, 'cli_test', 'dispatch_unknown');
    recordPending('sess_term', 'trg_failed_worker', 1200, 'cli_test');
    recordTerminalFailureStrict('sess_term', 'trg_failed_worker', 2200, 'cli_test', 'provider_500');
    recordPending('sess_term', 'trg_interrupted', 1300, 'cli_test');
    recordInterruptedStrict('sess_term', 'trg_interrupted', 2300, 'cli_test');
    recordPending('sess_term', 'trg_latest', 1400, 'cli_test');

    for (const id of ['trg_completed', 'trg_failed_unknown', 'trg_failed_worker', 'trg_interrupted']) {
      const before = lookupStrict('sess_term', id)?.result;
      recordPending('sess_term', id, 9999, 'cli_test');
      expect(lookupStrict('sess_term', id)?.result).toEqual(before);
    }
    // Re-entrant recordPending on settled triggers must not move latestTriggerId backwards.
    expect(lookupStrict('sess_term')?.triggerId).toBe('trg_latest');
  });

  it('preserves steerParkedBy, existing pending createdAt, and latestTriggerId on re-entry', () => {
    recordPending('sess_reentry', 'trg_parked', 1000, 'cli_test');
    recordPending('sess_reentry', 'trg_plain', 1500, 'cli_test');
    recordSteerParked('sess_reentry', 'trg_parked', 'trg_plain', 1600, 'cli_test');

    recordPending('sess_reentry', 'trg_parked', 9000, 'cli_test');
    recordPending('sess_reentry', 'trg_plain', 9500, 'cli_test');

    expect(lookupStrict('sess_reentry', 'trg_parked')?.result).toEqual({
      status: 'pending',
      createdAt: 1000,
      steerParkedBy: 'trg_plain',
    });
    expect(lookupStrict('sess_reentry', 'trg_plain')?.result).toEqual({
      status: 'pending',
      createdAt: 1500,
    });
    expect(lookupStrict('sess_reentry')?.triggerId).toBe('trg_plain');
  });

  it('preserves absorbedTurnIds on a pending host and absorbedIntoTurnId on an absorbed member', () => {
    vi.stubEnv('BOTMUX_CORE_ONLY', '1');
    vi.stubEnv('BOTMUX_NATIVE_GATEWAY_CORE', '1');
    vi.stubEnv(NATIVE_GATEWAY_MERGED_TURNS_ENV, '1');
    try {
      recordPending('sess_abs', 'trg_member', 1000, 'cli_test');
      recordPending('sess_abs', 'trg_host', 1100, 'cli_test');
      bindGatewayAbsorptionsStrict('sess_abs', 'cli_test', 'trg_host', ['trg_member']);

      // Re-entrant recordPending on a pending host must keep its bound absorption membership.
      recordPending('sess_abs', 'trg_host', 8000, 'cli_test');
      expect(lookupStrict('sess_abs', 'trg_host')?.result).toEqual({
        status: 'pending',
        createdAt: 1100,
        absorbedTurnIds: ['trg_member'],
      });

      recordCompletedStrict('sess_abs', 'trg_host', 'merged host answer', 2000, 'cli_test');
      const settledHost = lookupStrict('sess_abs', 'trg_host')?.result;
      const settledMember = lookupStrict('sess_abs', 'trg_member')?.result;
      expect(settledMember?.absorbedIntoTurnId).toBe('trg_host');

      recordPending('sess_abs', 'trg_host', 9000, 'cli_test');
      recordPending('sess_abs', 'trg_member', 9100, 'cli_test');
      expect(lookupStrict('sess_abs', 'trg_host')?.result).toEqual(settledHost);
      expect(lookupStrict('sess_abs', 'trg_member')?.result).toEqual(settledMember);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses cross-owner writes and leaves corrupt files untouched (best-effort fail-closed)', () => {
    recordPending('sess_owner', 'trg_a', 1000, 'cli_botA');
    recordPending('sess_owner', 'trg_b', 2000, 'cli_botB');
    recordPending('sess_owner', 'trg_c', 3000, '');
    expect(lookupStrict('sess_owner', 'trg_a')?.ownerLarkAppId).toBe('cli_botA');
    expect(lookupStrict('sess_owner', 'trg_b')).toBeUndefined();
    expect(lookupStrict('sess_owner', 'trg_c')).toBeUndefined();

    const dir = join(tempDir, 'async-triggers');
    mkdirSync(dir, { recursive: true });
    const corruptPath = join(dir, 'sess_corrupt.json');
    writeFileSync(corruptPath, '{{corrupt', 'utf-8');
    expect(() => recordPending('sess_corrupt', 'trg_x', 1000, 'cli_botA')).not.toThrow();
    expect(readFileSync(corruptPath, 'utf-8')).toBe('{{corrupt');
  });

  it('aligns recordCompleted and recordSteerParked with best-effort owner/corrupt fail-closed semantics (#5550)', () => {
    recordPending('sess_sym', 'trg_a', 1000, 'cli_botA');
    const filePath = join(tempDir, 'async-triggers', 'sess_sym.json');
    const before = readFileSync(filePath, 'utf-8');

    // Cross-owner and empty-owner calls must leave another bot's file byte-untouched.
    recordCompleted('sess_sym', 'trg_a', 'hijacked', 2000, 'cli_botB');
    recordCompleted('sess_sym', 'trg_a', 'hijacked-empty', 2100, '');
    recordSteerParked('sess_sym', 'trg_a', 'trg_evil', 2200, 'cli_botB');
    recordSteerParked('sess_sym', 'trg_a', 'trg_evil2', 2300, '');
    expect(readFileSync(filePath, 'utf-8')).toBe(before);

    // Same-owner calls still succeed normally.
    recordSteerParked('sess_sym', 'trg_a', 'trg_b', 2400, 'cli_botA');
    expect(lookupStrict('sess_sym', 'trg_a')?.result.steerParkedBy).toBe('trg_b');
    recordCompleted('sess_sym', 'trg_a', 'owner final', 2500, 'cli_botA');
    expect(lookupStrict('sess_sym', 'trg_a')?.result).toMatchObject({
      status: 'completed',
      content: 'owner final',
    });

    // Corrupt files are never clobbered or thrown over by best-effort writers.
    const dir = join(tempDir, 'async-triggers');
    mkdirSync(dir, { recursive: true });
    const corruptPath = join(dir, 'sess_corrupt_sym.json');
    writeFileSync(corruptPath, '{{corrupt', 'utf-8');
    expect(() => recordCompleted('sess_corrupt_sym', 'trg_x', 'ok', 1000, 'cli_botA')).not.toThrow();
    expect(() => recordSteerParked('sess_corrupt_sym', 'trg_x', 'trg_y', 1000, 'cli_botA')).not.toThrow();
    expect(readFileSync(corruptPath, 'utf-8')).toBe('{{corrupt');
  });

  it('backfills ownerLarkAppId on ownerless legacy files when re-recording an existing trigger (#5550)', () => {
    const dir = join(tempDir, 'async-triggers');
    mkdirSync(dir, { recursive: true });
    const legacyPath = join(dir, 'sess_legacy_ownerless.json');
    writeFileSync(legacyPath, JSON.stringify({
      latestTriggerId: 'trg_latest',
      results: {
        trg_existing: { status: 'completed', createdAt: 1000, completedAt: 1500, content: 'legacy answer' },
        trg_latest: { status: 'pending', createdAt: 2000 },
      },
    }, null, 2), 'utf-8');

    recordPending('sess_legacy_ownerless', 'trg_existing', 9999, 'cli_botA');

    const got = lookupStrict('sess_legacy_ownerless', 'trg_existing');
    expect(got?.ownerLarkAppId).toBe('cli_botA');
    expect(got?.result).toEqual({
      status: 'completed',
      createdAt: 1000,
      completedAt: 1500,
      content: 'legacy answer',
    });
    expect(lookupStrict('sess_legacy_ownerless')?.triggerId).toBe('trg_latest');
  });

  it('serializes under the per-session file lock against a concurrent cross-process writer', async () => {
    recordPending('sess_lock', 'trg_done', 1000, 'cli_test');
    const filePath = join(tempDir, 'async-triggers', 'sess_lock.json');
    const lockPath = `${filePath}.lock`;
    const childScript = [
      'const fs = require("node:fs");',
      'const [filePath, lockPath] = process.argv.slice(1);',
      'const fd = fs.openSync(lockPath, "wx");',
      'fs.writeSync(fd, String(process.pid));',
      'fs.closeSync(fd);',
      'const data = JSON.parse(fs.readFileSync(filePath, "utf8"));',
      'process.stdout.write("LOCKED\\n");',
      'setTimeout(() => {',
      '  data.results.trg_done = { status: "completed", createdAt: 1000, completedAt: 5000, content: "settled under lock" };',
      '  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));',
      '  fs.unlinkSync(lockPath);',
      '}, 150);',
    ].join('\n');

    const child = spawn(process.execPath, ['-e', childScript, filePath, lockPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const childExited = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve(code));
    });
    await new Promise<void>((resolve, reject) => {
      let out = '';
      child.once('error', reject);
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
        if (out.includes('LOCKED\n')) resolve();
      });
    });

    recordPending('sess_lock', 'trg_done', 9999, 'cli_test');
    recordPending('sess_lock', 'trg_sibling', 2000, 'cli_test');
    expect(await childExited).toBe(0);

    expect(lookupStrict('sess_lock', 'trg_done')?.result).toEqual({
      status: 'completed',
      createdAt: 1000,
      completedAt: 5000,
      content: 'settled under lock',
    });
    expect(lookupStrict('sess_lock', 'trg_sibling')?.result).toEqual({
      status: 'pending',
      createdAt: 2000,
    });
  });
});

describe('managed gateway shared native completions', () => {
  beforeEach(() => {
    vi.stubEnv('BOTMUX_CORE_ONLY', '1');
    vi.stubEnv('BOTMUX_NATIVE_GATEWAY_CORE', '1');
    vi.stubEnv(NATIVE_GATEWAY_MERGED_TURNS_ENV, '1');
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('leaves requests independent without opt-in, including an earlier incomplete group on disk', () => {
    for (const id of ['trg_member', 'trg_host', 'trg_other']) recordPending('s', id, 1, 'app');
    bindGatewayAbsorptionsStrict('s', 'app', 'trg_host', ['trg_member']);
    expect(lookupStrict('s', 'trg_host')?.result.absorbedTurnIds).toEqual(['trg_member']);
    vi.stubEnv(NATIVE_GATEWAY_MERGED_TURNS_ENV, undefined);
    repairPendingCompletion('s', 'trg_host', 'app', 1, 'host answer');
    const host = lookupStrict('s', 'trg_host')?.result;
    expect(host?.content).toBe('host answer');
    bindGatewayAbsorptionsStrict('s', 'app', 'trg_host', ['trg_other']);
    expect(lookupStrict('s', 'trg_host')?.result).toEqual(host);
    for (const id of ['trg_member', 'trg_other']) {
      expect(lookupStrict('s', id)?.result).toEqual({ status: 'pending', createdAt: 1 });
    }
  });

  it('validates extension fields only when the core opted in', () => {
    recordCompletedStrict('s', 'trg_host', 'answer', 2, 'app');
    const path = join(tempDir, 'async-triggers', 's.json');
    const snapshot = JSON.parse(readFileSync(path, 'utf8'));
    snapshot.results.trg_host.absorbedTurnIds = 'invalid';
    writeFileSync(path, JSON.stringify(snapshot));
    expect(() => lookupStrict('s', 'trg_host')).toThrow();
    vi.stubEnv(NATIVE_GATEWAY_MERGED_TURNS_ENV, undefined);
    expect(lookupStrict('s', 'trg_host')?.result.content).toBe('answer');
  });

  it('does not follow old links or reject independent output on a core without opt-in', () => {
    recordPending('s', 'trg_member', 1, 'app');
    recordCompletedStrict('s', 'trg_host', 'host answer', 2, 'app');
    bindGatewayAbsorptionsStrict('s', 'app', 'trg_host', ['trg_member']);
    expect(lookupGatewayAbsorption('s', 'app', 'trg_member')?.output.content).toBe('host answer');
    vi.stubEnv(NATIVE_GATEWAY_MERGED_TURNS_ENV, '0');
    expect(lookupGatewayAbsorption('s', 'app', 'trg_member')).toBeUndefined();
    expect(recordCompletedStrict('s', 'trg_member', 'own answer', 3, 'app')).toBe('completed');
    expect(lookupStrict('s', 'trg_member')?.result.content).toBe('own answer');
  });

  it('recovers a deferred host after restart, preserving cancellation, unrelated triggers and an independent answer', () => {
    const ids = ['trg_member', 'trg_cancel', 'trg_own', 'trg_unrelated', 'trg_host', 'trg_next'];
    ids.forEach((id, i) => recordPending('s', id, i, 'app'));
    bindGatewayAbsorptionsStrict('s', 'app', 'trg_host', [...ids.slice(0, 3), 'trg_missing']);
    expect(lookupStrict('s', 'trg_member')?.result.status).toBe('pending');
    recordInterruptedStrict('s', 'trg_cancel', 10, 'app');
    recordCompletedStrict('s', 'trg_own', 'independent', 11, 'app');
    repairPendingCompletion('s', 'trg_host', 'app', 4, 'one answer');
    // An outdated terminal or an independent retry cannot widen a committed group.
    bindGatewayAbsorptionsStrict('s', 'app', 'trg_host', ['trg_unrelated']);
    recordCompletedStrict('s', 'trg_member', 'late', 12, 'app');
    recordCompletedStrict('s', 'trg_host', 'late', 13, 'app');
    expect(lookupGatewayAbsorption('s', 'app', 'trg_member')).toEqual({
      absorbedIntoTurnId: 'trg_host', output: { content: 'one answer' },
    });
    expect(lookupStrict('s', 'trg_cancel')?.result.status).toBe('interrupted');
    expect(lookupStrict('s', 'trg_own')?.result.content).toBe('independent');
    expect(lookupStrict('s', 'trg_missing')).toBeUndefined();
    expect(lookupStrict('s', 'trg_unrelated')?.result.status).toBe('pending');
    expect(lookupStrict('s')?.result.status).toBe('pending');
    for (const id of ids.slice(1)) expect(lookupGatewayAbsorption('s', 'app', id)).toBeUndefined();
  });

  it.each(['interrupted', 'failed'] as const)('closes pending members when a bound host is %s before final output', status => {
    recordPending('s', 'trg_member', 5000, 'app');
    recordPending('s', 'trg_host', 4000, 'app'); // the wall clock moved backwards
    bindGatewayAbsorptionsStrict('s', 'app', 'trg_host', ['trg_member', 'trg_in_memory'],
      new Map([['trg_in_memory', { status: 'pending', createdAt: 4500 }]]));
    if (status === 'interrupted') recordInterruptedStrict('s', 'trg_host', 6000, 'app');
    else recordTerminalFailureStrict('s', 'trg_host', 6000, 'app', 'execution_failed');
    recordCompletedStrict('s', 'trg_host', 'late', 7000, 'app');
    for (const id of ['trg_member', 'trg_in_memory']) {
      expect(lookupStrict('s', id)?.result.status).toBe(status);
      expect(lookupGatewayAbsorption('s', 'app', id)).toBeUndefined();
    }
  });

  it('refuses cross-owner settlement or reads and a forged one-way link to another answer', () => {
    recordPending('s', 'trg_member', 1, 'app');
    recordCompletedStrict('s', 'trg_host', 'authentic', 2, 'app');
    recordCompletedStrict('s', 'trg_foreign', 'private', 2, 'app');
    bindGatewayAbsorptionsStrict('s', 'other', 'trg_host', ['trg_member']);
    expect(lookupStrict('s', 'trg_member')?.result.status).toBe('pending');
    bindGatewayAbsorptionsStrict('s', 'app', 'trg_host', ['trg_member']);
    expect(lookupGatewayAbsorption('s', 'other', 'trg_member')).toBeUndefined();
    expect(lookupGatewayAbsorption('s', 'app', 'trg_member')?.output.content).toBe('authentic');
    const filePath = join(tempDir, 'async-triggers', 's.json');
    const file = JSON.parse(readFileSync(filePath, 'utf8'));
    file.results.trg_member.absorbedIntoTurnId = 'trg_foreign';
    writeFileSync(filePath, JSON.stringify(file));
    expect(lookupGatewayAbsorption('s', 'app', 'trg_member')).toBeUndefined();
  });

  // 变异复验：把 canRecoverCompletion 放宽成任意 failed 会把明确失败的成员
  // 改写成宿主的合并成功；只有 dispatch_unknown（结果未知）允许被宿主答复覆盖。
  it('keeps a definitively failed member terminal when its host later completes', () => {
    recordPending('s', 'trg_host', 1, 'app');
    recordPending('s', 'trg_member', 2, 'app');
    bindGatewayAbsorptionsStrict('s', 'app', 'trg_host', ['trg_member']);
    recordTerminalFailureStrict('s', 'trg_member', 5, 'app', 'worker_failed');
    const failedReason = lookupStrict('s', 'trg_member')?.result.reason;
    expect(failedReason).toBeTruthy();
    expect(failedReason).not.toBe('dispatch_unknown');
    recordCompletedStrict('s', 'trg_host', 'the answer', 9, 'app');
    const member = lookupStrict('s', 'trg_member')?.result;
    expect(member?.status).toBe('failed');
    expect(member?.reason).toBe(failedReason);
    expect(member?.absorbedIntoTurnId).toBeUndefined();
  });
});

describe('recordCompleted', () => {
  it('marks a previously-pending trigger completed with content', () => {
    recordPending('sess1', 'trg_a', 1000, 'cli_test');
    recordCompleted('sess1', 'trg_a', 'BOTMUX_RUN_OK', 5000, 'cli_test');
    const got = lookup('sess1', 'trg_a');
    expect(got?.result.status).toBe('completed');
    expect(got?.result.content).toBe('BOTMUX_RUN_OK');
    expect(got?.result.completedAt).toBe(5000);
    // createdAt preserved from the pending record
    expect(got?.result.createdAt).toBe(1000);
  });

  it('records completed even with no prior pending entry', () => {
    recordCompleted('sess1', 'trg_a', 'late', 5000, 'cli_test');
    const got = lookup('sess1', 'trg_a');
    expect(got?.result.status).toBe('completed');
    expect(got?.result.content).toBe('late');
    expect(got?.result.createdAt).toBe(5000);
  });

  it('persists content across a fresh load (simulated restart)', () => {
    recordPending('sess1', 'trg_a', 1000, 'cli_test');
    recordCompleted('sess1', 'trg_a', 'survives restart', 5000, 'cli_test');
    // A brand-new lookup reads from disk (no in-memory state in this module).
    const got = lookup('sess1');
    expect(got?.result.status).toBe('completed');
    expect(got?.result.content).toBe('survives restart');
  });

  it('does not infer that an older pending trigger is superseded by time order', () => {
    recordPending('sess1', 'trg_old', 1000, 'cli_test');
    recordPending('sess1', 'trg_new', 2000, 'cli_test');
    recordCompleted('sess1', 'trg_new', 'done', 3000, 'cli_test');

    expect(lookup('sess1', 'trg_old')?.result.status).toBe('pending');
    expect(lookup('sess1', 'trg_new')?.result).toMatchObject({
      status: 'completed',
      content: 'done',
    });
  });
});

describe('supersedePendingTriggerByCompletedSuccessorStrict', () => {
  it('preserves an interrupted predecessor and rejects an interrupted successor as completion proof', () => {
    recordPending('sess1', 'interrupted', 1000, 'cli_test');
    recordInterruptedStrict('sess1', 'interrupted', 1500, 'cli_test');
    recordPending('sess1', 'pending', 1000, 'cli_test');
    recordCompleted('sess1', 'completed', 'done', 2000, 'cli_test');
    const filePath = join(tempDir, 'async-triggers', 'sess1.json');
    const before = readFileSync(filePath, 'utf8');

    expect(supersedePendingTriggerByCompletedSuccessorStrict(
      'sess1', 'interrupted', 'completed', 3000, 'cli_test',
    )).toBe('predecessor_not_pending');
    expect(supersedePendingTriggerByCompletedSuccessorStrict(
      'sess1', 'pending', 'interrupted', 3000, 'cli_test',
    )).toBe('successor_not_completed');
    expect(readFileSync(filePath, 'utf8')).toBe(before);
  });

  it('preserves parked steer members and their restart chain while ordinary pending triggers supersede', () => {
    recordPending('sess1', 'parked', 1000, 'cli_test');
    recordPending('sess1', 'ordinary', 1100, 'cli_test');
    recordSteerParked('sess1', 'parked', 'successor', 1200, 'cli_test');
    recordCompleted('sess1', 'successor', 'merged answer', 2000, 'cli_test');
    const filePath = join(tempDir, 'async-triggers', 'sess1.json');
    const before = readFileSync(filePath, 'utf8');

    expect(supersedePendingTriggerByCompletedSuccessorStrict(
      'sess1', 'parked', 'successor', 3000, 'cli_test',
    )).toBe('predecessor_steer_parked');
    expect(readFileSync(filePath, 'utf8')).toBe(before);
    expect(lookup('sess1', 'parked')?.result).toMatchObject({
      status: 'pending', steerParkedBy: 'successor', createdAt: 1000,
    });
    expect(followSteerParkedChain('sess1', 'parked')?.result).toMatchObject({
      status: 'completed', content: 'merged answer', completedAt: 2000,
    });
    expect(supersedePendingTriggerByCompletedSuccessorStrict(
      'sess1', 'ordinary', 'successor', 3000, 'cli_test',
    )).toBe('superseded');
    expect(supersedePendingTriggerByCompletedSuccessorStrict(
      'sess1', 'ordinary', 'successor', 4000, 'cli_test',
    )).toBe('already_superseded');
  });

  it('terminalizes only an explicitly named pending predecessor', () => {
    recordPending('sess1', 'trg_old', 1000, 'cli_test');
    recordPending('sess1', 'trg_unrelated', 1500, 'cli_test');
    recordPending('sess1', 'trg_new', 2000, 'cli_test');
    recordCompleted('sess1', 'trg_new', 'done', 3000, 'cli_test');

    expect(supersedePendingTriggerByCompletedSuccessorStrict(
      'sess1', 'trg_old', 'trg_new', 4000, 'cli_test',
    )).toBe('superseded');
    expect(lookup('sess1', 'trg_old')?.result).toMatchObject({
      status: 'failed',
      reason: 'turn_terminal',
      terminalErrorCode: 'superseded_by_completed_successor:trg_new',
    });
    expect(lookup('sess1', 'trg_unrelated')?.result.status).toBe('pending');
  });

  it('requires the exact successor to be completed', () => {
    recordPending('sess1', 'trg_old', 1000, 'cli_test');
    recordPending('sess1', 'trg_new', 2000, 'cli_test');
    expect(supersedePendingTriggerByCompletedSuccessorStrict(
      'sess1', 'trg_old', 'trg_new', 3000, 'cli_test',
    )).toBe('successor_not_completed');
    expect(lookup('sess1', 'trg_old')?.result.status).toBe('pending');
  });

  it('rejects a corrupted completed successor without completion evidence', () => {
    recordPending('sess1', 'trg_old', 1000, 'cli_test');
    writeFileSync(join(tempDir, 'async-triggers', 'sess1.json'), JSON.stringify({
      ownerLarkAppId: 'cli_test',
      results: { trg_old: { status: 'pending', createdAt: 1000 }, trg_new: { status: 'completed', createdAt: 2000 } },
    }));
    expect(supersedePendingTriggerByCompletedSuccessorStrict('sess1', 'trg_old', 'trg_new', 3000, 'cli_test'))
      .toBe('successor_not_completed');
    expect(lookup('sess1', 'trg_old')?.result.status).toBe('pending');
  });

  it('is idempotent for the same explicit successor', () => {
    recordPending('sess1', 'trg_old', 1000, 'cli_test');
    recordCompleted('sess1', 'trg_new', 'done', 2000, 'cli_test');
    expect(supersedePendingTriggerByCompletedSuccessorStrict(
      'sess1', 'trg_old', 'trg_new', 3000, 'cli_test',
    )).toBe('superseded');
    expect(supersedePendingTriggerByCompletedSuccessorStrict(
      'sess1', 'trg_old', 'trg_new', 4000, 'cli_test',
    )).toBe('already_superseded');
  });

  it('upgrades an ambiguous dispatch failure when the exact successor proves completion', () => {
    recordPending('sess1', 'trg_old', 1000, 'cli_test');
    recordFailedStrict('sess1', 'trg_old', 1500, 'cli_test');
    recordCompleted('sess1', 'trg_new', 'done', 2000, 'cli_test');

    expect(supersedePendingTriggerByCompletedSuccessorStrict(
      'sess1', 'trg_old', 'trg_new', 3000, 'cli_test',
    )).toBe('superseded');
    expect(lookup('sess1', 'trg_old')?.result).toMatchObject({
      status: 'failed',
      reason: 'turn_terminal',
      terminalErrorCode: 'superseded_by_completed_successor:trg_new',
    });
  });
});

describe('owner stamping (cross-bot isolation)', () => {
  it('recordPending stamps ownerLarkAppId and lookup returns it', () => {
    recordPending('sess1', 'trg_a', 1000, 'cli_botA');
    expect(lookup('sess1')?.ownerLarkAppId).toBe('cli_botA');
  });

  it('recordCompleted stamps ownerLarkAppId', () => {
    recordCompleted('sess1', 'trg_a', 'x', 5000, 'cli_botA');
    expect(lookup('sess1')?.ownerLarkAppId).toBe('cli_botA');
  });

  it('persists per-turn usage and returns it on lookup (survives reload)', () => {
    const usage = { inputTokens: 60, outputTokens: 30, cacheReadTokens: 40, cacheCreateTokens: 0 };
    recordCompleted('sess1', 'trg_a', 'done', 5000, 'cli_botA', usage);
    expect(lookup('sess1')?.result.usage).toEqual(usage);
  });

  it('omits usage when none is recorded', () => {
    recordCompleted('sess1', 'trg_a', 'done', 5000, 'cli_botA');
    expect(lookup('sess1')?.result.usage).toBeUndefined();
  });

  it('owner persists across pending → completed', () => {
    recordPending('sess1', 'trg_a', 1000, 'cli_botA');
    recordCompleted('sess1', 'trg_a', 'x', 5000, ''); // no owner on completion (legacy-unstamped)
    expect(lookup('sess1')?.ownerLarkAppId).toBe('cli_botA'); // preserved from pending
  });

  it('lookup returns undefined ownerLarkAppId when never stamped (legacy file)', () => {
    recordPending('sess1', 'trg_a', 1000, ''); // no owner (legacy-unstamped)
    expect(lookup('sess1')?.ownerLarkAppId).toBeUndefined();
  });
});

describe('robustness', () => {
  it('atomic write leaves no .tmp behind', () => {
    recordPending('sess1', 'trg_a', 1000, 'cli_test');
    expect(existsSync(join(tempDir, 'async-triggers', 'sess1.json.tmp'))).toBe(false);
  });

  it('returns undefined on a corrupt file rather than throwing', () => {
    const dir = join(tempDir, 'async-triggers');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'bad.json'), '{{not json', 'utf-8');
    expect(lookup('bad')).toBeUndefined();
  });

  it('isolates different sessions', () => {
    recordCompleted('sess1', 'trg_a', 'one', 1, 'cli_test');
    recordCompleted('sess2', 'trg_b', 'two', 2, 'cli_test');
    expect(lookup('sess1')?.result.content).toBe('one');
    expect(lookup('sess2')?.result.content).toBe('two');
  });

  it('handles session ids with :: separators', () => {
    const sid = 'om_root::cli_app';
    recordCompleted(sid, 'trg_x', 'ok', 9, 'cli_test');
    expect(lookup(sid)?.result.content).toBe('ok');
  });
});

describe('recordFailedStrict (authoritative dispatch_unknown terminal)', () => {
  it('writes a durable failed(dispatch_unknown) that lookup surfaces', () => {
    recordFailedStrict('sessF', 'trg_f', 7000, 'cli_test', 'dispatch_unknown');
    const r = lookup('sessF', 'trg_f')?.result;
    expect(r?.status).toBe('failed');
    expect(r?.errorCode).toBe('no_output');
    expect(r?.reason).toBe('dispatch_unknown');
  });

  it('COMPLETED WINS: does not overwrite an existing completed result', () => {
    recordCompleted('sessC', 'trg_c', 'the answer', 5000, 'cli_test');
    recordFailedStrict('sessC', 'trg_c', 6000, 'cli_test'); // must be a no-op
    expect(lookup('sessC', 'trg_c')?.result.status).toBe('completed');
    expect(lookup('sessC', 'trg_c')?.result.content).toBe('the answer');
  });

  it('LATE COMPLETED WINS: a completed arriving after failed overwrites it', () => {
    recordFailedStrict('sessL', 'trg_l', 6000, 'cli_test');
    expect(lookup('sessL', 'trg_l')?.result.status).toBe('failed');
    recordCompleted('sessL', 'trg_l', 'done late', 7000, 'cli_test');
    expect(lookup('sessL', 'trg_l')?.result.status).toBe('completed');
  });

  it('STRICT READ: throws on a corrupt existing file (never overwrites it as empty)', () => {
    mkdirSync(join(tempDir, 'async-triggers'), { recursive: true });
    writeFileSync(join(tempDir, 'async-triggers', 'sessCorrupt.json'), '{ not json', 'utf-8');
    expect(() => recordFailedStrict('sessCorrupt', 'trg_x', 8000, 'cli_test')).toThrow();
    // The corrupt file is left intact for a human — not silently replaced.
    expect(existsSync(join(tempDir, 'async-triggers', 'sessCorrupt.json'))).toBe(true);
  });

  it('OWNER PROOF: refuses to overwrite a file owned by a different bot', () => {
    recordCompleted('sessO', 'trg_o', 'x', 5000, 'cli_ownerA');
    expect(() => recordFailedStrict('sessO', 'trg_o', 6000, 'cli_ownerB')).toThrow(/owner mismatch/);
    // ownerA's data intact.
    expect(lookup('sessO', 'trg_o')?.result.status).toBe('completed');
  });

  it('requires ownerLarkAppId', () => {
    expect(() => recordFailedStrict('sessN', 'trg_n', 1, '')).toThrow(/ownerLarkAppId/);
  });
});

describe('recordTerminalFailureStrict (explicit worker terminal)', () => {
  it('preserves an explicit failure when a late completion arrives after a reload', () => {
    recordPending('failed-turn', 'turn1', 1000, 'cli_test');
    recordTerminalFailureStrict('failed-turn', 'turn1', 2000, 'cli_test', 'codex_quota_exceeded');
    const before = lookupStrict('failed-turn', 'turn1');
    recordCompleted('failed-turn', 'turn1', 'late diagnostic', 3000, 'cli_test');
    expect(lookupStrict('failed-turn', 'turn1')).toEqual(before);
  });

  it('persists the structured terminal code and preserves createdAt', () => {
    recordPending('sessT', 'trg_t', 1000, 'cli_test');
    recordTerminalFailureStrict('sessT', 'trg_t', 7000, 'cli_test', 'provider_unexpected_eof');

    expect(lookup('sessT', 'trg_t')?.result).toEqual({
      status: 'failed',
      createdAt: 1000,
      failedAt: 7000,
      errorCode: 'trigger_failed',
      reason: 'turn_terminal',
      terminalErrorCode: 'provider_unexpected_eof',
    });
  });

  it('keeps a completed result stronger than a late failure terminal', () => {
    recordCompleted('sessTC', 'trg_tc', 'done', 5000, 'cli_test');
    expect(recordTerminalFailureStrict(
      'sessTC', 'trg_tc', 7000, 'cli_test', 'provider_server_error',
    )).toBe('already_completed');
    expect(lookup('sessTC', 'trg_tc')?.result.status).toBe('completed');
  });
});

describe('recordInterruptedStrict', () => {
  it('persists an exact interrupt and preserves the original creation instant', () => {
    recordPending('sessI', 'trg_i', 1000, 'cli_test');
    expect(recordInterruptedStrict('sessI', 'trg_i', 7000, 'cli_test')).toBe('written_failed');
    expect(lookup('sessI', 'trg_i')?.result).toMatchObject({
      status: 'interrupted', createdAt: 1000, interruptedAt: 7000,
    });
  });

  it('does not overwrite an interrupt with a late final or worker terminal', () => {
    recordPending('sessIL', 'trg_i', 1000, 'cli_test');
    recordInterruptedStrict('sessIL', 'trg_i', 7000, 'cli_test');
    recordCompleted('sessIL', 'trg_i', 'late answer', 8000, 'cli_test');
    recordTerminalFailureStrict('sessIL', 'trg_i', 9000, 'cli_test', 'provider_error');
    expect(lookup('sessIL', 'trg_i')?.result.status).toBe('interrupted');
  });
});

describe('recordSteerParked (HTTP steer group restart insurance)', () => {
  it('parks a pending member behind its successor and survives a fresh lookup', () => {
    recordPending('sessS', 'trg_root', 1000, 'cli_test');
    recordPending('sessS', 'trg_head', 2000, 'cli_test');
    recordSteerParked('sessS', 'trg_root', 'trg_head', 1500, 'cli_test');
    const parked = lookup('sessS', 'trg_root');
    expect(parked?.result.status).toBe('pending');
    expect(parked?.result.steerParkedBy).toBe('trg_head');
    // createdAt is preserved, not reset to the park time.
    expect(parked?.result.createdAt).toBe(1000);
  });

  it('never overwrites a terminal member with a park marker (terminal wins)', () => {
    recordPending('sessS2', 'trg_done', 1000, 'cli_test');
    recordCompleted('sessS2', 'trg_done', 'answer', 2000, 'cli_test');
    recordSteerParked('sessS2', 'trg_done', 'trg_next', 2500, 'cli_test');
    const got = lookup('sessS2', 'trg_done');
    expect(got?.result.status).toBe('completed');
    expect(got?.result.content).toBe('answer');
    expect(got?.result.steerParkedBy).toBeUndefined();
  });

  it('chains N parked members: resolving the real final completes every member by recordCompleted', () => {
    recordPending('sessS3', 'trg_1', 1000, 'cli_test');
    recordPending('sessS3', 'trg_2', 2000, 'cli_test');
    recordPending('sessS3', 'trg_3', 3000, 'cli_test');
    recordSteerParked('sessS3', 'trg_1', 'trg_2', 1100, 'cli_test');
    recordSteerParked('sessS3', 'trg_2', 'trg_3', 2100, 'cli_test');
    // Real merged final lands on the last member.
    recordCompleted('sessS3', 'trg_3', 'merged answer', 4000, 'cli_test');
    // The exported chain walk finds the first TERMINAL successor; poll-time
    // resolution then mirrors that outcome onto each parked member.
    for (const member of ['trg_1', 'trg_2']) {
      const terminal = followSteerParkedChain('sessS3', member);
      if (terminal?.result.status === 'completed') {
        recordCompleted('sessS3', member, terminal.result.content ?? '', terminal.result.completedAt ?? 0, 'cli_test');
      }
    }
    expect(lookup('sessS3', 'trg_1')?.result.content).toBe('merged answer');
    expect(lookup('sessS3', 'trg_2')?.result.content).toBe('merged answer');
    expect(lookup('sessS3', 'trg_3')?.result.content).toBe('merged answer');
  });

  it('followSteerParkedChain has no hop-count cap: a long (>8) chain still reaches the terminal', () => {
    const COUNT = 12;
    recordPending('sessLong', 'trg0', 1000, 'cli_test');
    for (let i = 0; i < COUNT; i++) {
      recordPending('sessLong', `trg${i + 1}`, 1000 + i, 'cli_test');
      recordSteerParked('sessLong', `trg${i}`, `trg${i + 1}`, 1000 + i, 'cli_test');
    }
    recordCompleted('sessLong', `trg${COUNT}`, 'far merged answer', 9000, 'cli_test');
    const hit = followSteerParkedChain('sessLong', 'trg0');
    expect(hit?.triggerId).toBe(`trg${COUNT}`);
    expect(hit?.result.status).toBe('completed');
    expect(hit?.result.content).toBe('far merged answer');
  });

  it('followSteerParkedChain returns undefined on a corrupt on-disk cycle (never loops)', () => {
    recordPending('sessCyc', 'a', 1000, 'cli_test');
    recordPending('sessCyc', 'b', 1000, 'cli_test');
    recordSteerParked('sessCyc', 'a', 'b', 1100, 'cli_test');
    recordSteerParked('sessCyc', 'b', 'a', 1200, 'cli_test');
    expect(followSteerParkedChain('sessCyc', 'a')).toBeUndefined();
  });

  it('followSteerParkedChain returns undefined when a hop is missing or the chain ends pending', () => {
    recordPending('sessMiss', 'p1', 1000, 'cli_test');
    recordSteerParked('sessMiss', 'p1', 'gone', 1100, 'cli_test');
    expect(followSteerParkedChain('sessMiss', 'p1')).toBeUndefined();

    recordPending('sessEnd', 'e1', 1000, 'cli_test');
    recordPending('sessEnd', 'e2', 1000, 'cli_test');
    recordSteerParked('sessEnd', 'e1', 'e2', 1100, 'cli_test'); // e2 has no pointer, no terminal
    expect(followSteerParkedChain('sessEnd', 'e1')).toBeUndefined();
  });

  it('followSteerParkedChain returns a failed terminal successor (not just completed)', () => {
    recordPending('sessF', 'f1', 1000, 'cli_test');
    recordPending('sessF', 'f2', 1000, 'cli_test');
    recordSteerParked('sessF', 'f1', 'f2', 1100, 'cli_test');
    recordTerminalFailureStrict('sessF', 'f2', 2000, 'cli_test', 'provider_500');
    const hit = followSteerParkedChain('sessF', 'f1');
    expect(hit?.triggerId).toBe('f2');
    expect(hit?.result.status).toBe('failed');
    expect(hit?.result.terminalErrorCode).toBe('provider_500');
  });

  it('strict loader accepts the parked shape and rejects a marker on a non-pending record', () => {
    recordPending('sessS4', 'trg_p', 1000, 'cli_test');
    recordSteerParked('sessS4', 'trg_p', 'trg_q', 1200, 'cli_test');
    expect(lookupStrict('sessS4', 'trg_p')?.result.steerParkedBy).toBe('trg_q');
    // Hand-write a corrupt marker: steerParkedBy on a completed record is invalid.
    const dir = join(tempDir, 'async-triggers');
    const fp = join(dir, 'sessS4.json');
    const file = JSON.parse(readFileSync(fp, 'utf-8'));
    file.results.trg_bad = { status: 'completed', createdAt: 1, completedAt: 2, steerParkedBy: 'trg_q' };
    writeFileSync(fp, JSON.stringify(file));
    expect(() => lookupStrict('sessS4', 'trg_bad')).toThrow();
  });
});

describe('strict final result capture', () => {
  it('retains a pending result when the atomic completion write fails', () => {
    const sid = 's'.repeat(240);
    mkdirSync(join(tempDir, 'async-triggers'), { recursive: true });
    writeFileSync(join(tempDir, 'async-triggers', `${sid}.json`), JSON.stringify({ ownerLarkAppId: 'cli_owner', results: { turn: { status: 'pending', createdAt: 1 } } }));
    expect(() => recordCompletedStrict(sid, 'turn', 'answer', 2, 'cli_owner')).toThrow();
    expect(lookupStrict(sid, 'turn')?.result.status).toBe('pending');
  });
  it('does not promote an interrupted turn or overwrite another bot owner', () => {
    recordPending('strict-session', 'turn', 1, 'cli_owner');
    recordInterruptedStrict('strict-session', 'turn', 2, 'cli_owner');
    expect(recordCompletedStrict('strict-session', 'turn', 'late', 3, 'cli_owner')).toBe('terminal');
    expect(lookupStrict('strict-session', 'turn')?.result.status).toBe('interrupted');
    expect(() => recordCompletedStrict('strict-session', 'turn', 'cross bot', 4, 'cli_other')).toThrow('owner_mismatch');
    expect(lookupStrict('strict-session', 'turn')?.ownerLarkAppId).toBe('cli_owner');
  });
});

describe('recordCompleted persistence guards', () => {
  afterEach(() => {
    writeFault.on = false;
    setAsyncTriggerSettlementObserver(undefined);
  });

  it('does not notify settlement when the best-effort write fails', () => {
    recordPending('sess_fault', 'trg_a', 1000, 'cli_test');
    const observer = vi.fn();
    setAsyncTriggerSettlementObserver(observer);
    writeFault.on = true;
    recordCompleted('sess_fault', 'trg_a', 'final', 2000, 'cli_test');
    writeFault.on = false;
    expect(observer).not.toHaveBeenCalled();
    expect(lookupStrict('sess_fault', 'trg_a')?.result.status).toBe('pending');
  });

  function seedBadEntry(sessionId: string): { filePath: string; raw: string } {
    mkdirSync(join(tempDir, 'async-triggers'), { recursive: true });
    const filePath = join(tempDir, 'async-triggers', `${sessionId}.json`);
    const raw = JSON.stringify({
      ownerLarkAppId: 'cli_test',
      results: { trg_bad: { status: 'pending', createdAt: 'not-a-number' } },
    });
    writeFileSync(filePath, raw, 'utf-8');
    return { filePath, raw };
  }

  it('best-effort writers leave a malformed entry untouched, silent and logged', () => {
    const observer = vi.fn();
    setAsyncTriggerSettlementObserver(observer);
    for (const [sid, write] of [
      ['sess_bad_completed', () => recordCompleted('sess_bad_completed', 'trg_bad', 'final', 2000, 'cli_test')],
      ['sess_bad_parked', () => recordSteerParked('sess_bad_parked', 'trg_bad', 'succ', 2000, 'cli_test')],
    ] as const) {
      const { filePath, raw } = seedBadEntry(sid);
      vi.mocked(logger.debug).mockClear();
      write();
      expect(readFileSync(filePath, 'utf-8')).toBe(raw);
      expect(vi.mocked(logger.debug).mock.calls.some(c => String(c[0]).includes('corrupt'))).toBe(true);
    }
    expect(observer).not.toHaveBeenCalled();
  });

  it('strict writers throw on a malformed entry and keep the file intact', () => {
    const writers: Array<[string, () => unknown]> = [
      ['completed', () => recordCompletedStrict('sess_bad_s0', 'trg_bad', 'final', 2000, 'cli_test')],
      ['failed', () => recordFailedStrict('sess_bad_s1', 'trg_bad', 2000, 'cli_test')],
      ['terminal', () => recordTerminalFailureStrict('sess_bad_s2', 'trg_bad', 2000, 'cli_test', 'E_X')],
      ['interrupted', () => recordInterruptedStrict('sess_bad_s3', 'trg_bad', 2000, 'cli_test')],
    ];
    writers.forEach(([, write], idx) => {
      const { filePath, raw } = seedBadEntry(`sess_bad_s${idx}`);
      expect(write).toThrow(/corrupt/);
      expect(readFileSync(filePath, 'utf-8')).toBe(raw);
    });
  });

  it('supersede writer rejects a malformed predecessor and keeps the file intact', () => {
    mkdirSync(join(tempDir, 'async-triggers'), { recursive: true });
    const filePath = join(tempDir, 'async-triggers', 'sess_bad_sup.json');
    const raw = JSON.stringify({
      ownerLarkAppId: 'cli_test',
      results: {
        trg_bad: { status: 'pending', createdAt: 'not-a-number' },
        trg_ok: { status: 'completed', createdAt: 1000, completedAt: 1100, content: 'x' },
      },
    });
    writeFileSync(filePath, raw, 'utf-8');
    expect(() => supersedePendingTriggerByCompletedSuccessorStrict(
      'sess_bad_sup', 'trg_bad', 'trg_ok', 2000, 'cli_test',
    )).toThrow(/corrupt/);
    expect(readFileSync(filePath, 'utf-8')).toBe(raw);
  });
});

describe('non-finite persisted timestamps', () => {
  function seedRaw(sessionId: string, resultsLiteral: string): { filePath: string; raw: string } {
    mkdirSync(join(tempDir, 'async-triggers'), { recursive: true });
    const filePath = join(tempDir, 'async-triggers', `${sessionId}.json`);
    const raw = `{"ownerLarkAppId":"cli_test","results":${resultsLiteral}}`;
    writeFileSync(filePath, raw, 'utf-8');
    return { filePath, raw };
  }

  it('rejects JSON overflow timestamps (Infinity/-Infinity) on every timestamp field', () => {
    for (const literal of ['1e400', '-1e400']) {
      for (const [label, entry] of [
        ['pending-createdAt', `{"status":"pending","createdAt":${literal}}`],
        ['completed-createdAt', `{"status":"completed","createdAt":${literal},"completedAt":1100,"content":"x"}`],
        ['completed-completedAt', `{"status":"completed","createdAt":1000,"completedAt":${literal},"content":"x"}`],
        ['failed-createdAt', `{"status":"failed","createdAt":${literal},"failedAt":1100,"errorCode":"no_output","reason":"dispatch_unknown"}`],
        ['failed-failedAt', `{"status":"failed","createdAt":1000,"failedAt":${literal},"errorCode":"no_output","reason":"dispatch_unknown"}`],
        ['interrupted-createdAt', `{"status":"interrupted","createdAt":${literal},"interruptedAt":1100}`],
        ['interrupted-interruptedAt', `{"status":"interrupted","createdAt":1000,"interruptedAt":${literal}}`],
      ] as const) {
        const sid = `sess_nonfinite_${literal.replace(/[^0-9]/g, '')}_${label}`;
        seedRaw(sid, `{"trg_bad":${entry}}`);
        expect(() => lookupStrict(sid, 'trg_bad'), `${literal} ${label}`).toThrow(/corrupt/);
      }
    }
  });

  it('rejects a pending entry whose createdAt overflowed to Infinity in both writers and preserves the file', () => {
    for (const literal of ['1e400', '-1e400']) {
      const sid = `sess_overflow_${literal.replace(/[^0-9]/g, '')}`;
      const { filePath, raw } = seedRaw(sid, `{"trg_bad":{"status":"pending","createdAt":${literal}},`
        + '"trg_ok":{"status":"completed","createdAt":1000,"completedAt":1100,"content":"x"}}');
      vi.mocked(logger.debug).mockClear();

      expect(() => recordCompletedStrict(sid, 'trg_bad', 'final', 2000, 'cli_test')).toThrow(/corrupt/);
      expect(() => recordFailedStrict(sid, 'trg_bad', 2000, 'cli_test')).toThrow(/corrupt/);
      expect(() => recordInterruptedStrict(sid, 'trg_bad', 2000, 'cli_test')).toThrow(/corrupt/);
      expect(() => supersedePendingTriggerByCompletedSuccessorStrict(
        sid, 'trg_bad', 'trg_ok', 2000, 'cli_test',
      )).toThrow(/corrupt/);
      expect(readFileSync(filePath, 'utf-8')).toBe(raw);

      recordCompleted(sid, 'trg_bad', 'final', 2000, 'cli_test');
      expect(readFileSync(filePath, 'utf-8')).toBe(raw);
      expect(vi.mocked(logger.debug).mock.calls.some(c => String(c[0]).includes('corrupt'))).toBe(true);
    }
  });

  it('validates optional timestamps without rejecting finite fields from another status', () => {
    const sid = 'sess_optional_times';
    for (const field of ['completedAt', 'interruptedAt', 'failedAt']) {
      for (const literal of ['1e400', '-1e400', 'null', '"123"']) {
        const { filePath, raw } = seedRaw(sid, `{"trg_bad":{"status":"pending","createdAt":10,"${field}":${literal}}}`);
        expect(() => lookupStrict(sid, 'trg_bad')).toThrow(/corrupt/);
        expect(() => recordCompletedStrict(sid, 'trg_bad', 'answer', 20, 'cli_test')).toThrow(/corrupt/);
        expect(readFileSync(filePath, 'utf-8')).toBe(raw);
      }
    }
    seedRaw(sid, '{"trg_old":{"status":"pending","createdAt":10,"completedAt":11,"failedAt":12,"interruptedAt":13}}');
    expect(lookupStrict(sid, 'trg_old')?.result.status).toBe('pending');
  });

  it('refuses lossy sibling rewrites before settlement and recovers once the file is repaired', () => {
    const sid = 'sess_sibling_times';
    const { filePath, raw } = seedRaw(sid, '{"trg_bad":{"status":"pending","createdAt":1e400},'
      + '"trg_live":{"status":"pending","createdAt":10},'
      + '"trg_done":{"status":"completed","createdAt":10,"completedAt":20,"content":"ok"}}');
    const settled = vi.fn();
    setAsyncTriggerSettlementObserver(settled);
    try {
      expect(lookupStrict(sid, 'trg_done')?.result.content).toBe('ok');
      expect(() => recordCompletedStrict(sid, 'trg_live', 'answer', 30, 'cli_test')).toThrow(/corrupt/);
      expect(() => recordFailedStrict(sid, 'trg_live', 30, 'cli_test')).toThrow(/corrupt/);
      expect(() => recordInterruptedStrict(sid, 'trg_live', 30, 'cli_test')).toThrow(/corrupt/);
      expect(() => supersedePendingTriggerByCompletedSuccessorStrict(
        sid, 'trg_live', 'trg_done', 30, 'cli_test',
      )).toThrow(/corrupt/);
      recordPending(sid, 'trg_new', 30, 'cli_test');
      recordCompleted(sid, 'trg_live', 'answer', 30, 'cli_test');
      expect(readFileSync(filePath, 'utf-8')).toBe(raw);
      expect(settled).not.toHaveBeenCalled();

      writeFileSync(filePath, raw.replace('1e400', '10'));
      expect(recordCompletedStrict(sid, 'trg_live', 'answer', 30, 'cli_test')).toBe('completed');
      expect(settled).toHaveBeenCalledOnce();
      expect(lookupStrict(sid, 'trg_done')?.result.content).toBe('ok');
    } finally {
      setAsyncTriggerSettlementObserver(undefined);
    }
  });

  it('does not stamp an owner onto an invalid pending entry', () => {
    const sid = 'sess_owner_times';
    const { filePath } = seedRaw(sid, '{}');
    for (const value of ['-1e400', 'null']) {
      const raw = '{"results":{"trg_bad":{"status":"pending","createdAt":10,"completedAt":' + value + '}}}';
      writeFileSync(filePath, raw);
      recordPending(sid, 'trg_bad', 20, 'cli_test');
      expect(readFileSync(filePath, 'utf-8')).toBe(raw);
    }
  });

  it('does not block a sibling write for an unrelated malformed but JSON-safe record', () => {
    const sid = 'sess_roundtrip';
    seedRaw(sid, '{"trg_bad":{"status":"pending","createdAt":null},"trg_ok":{"status":"pending","createdAt":10}}');
    expect(recordCompletedStrict(sid, 'trg_ok', 'answer', 20, 'cli_test')).toBe('completed');
    expect(() => lookupStrict(sid, 'trg_bad')).toThrow(/corrupt/);
    expect(lookupStrict(sid, 'trg_ok')?.result.content).toBe('answer');
  });

  it('still accepts normal finite timestamps', () => {
    const sid = 'sess_finite_ok';
    seedRaw(sid, '{"trg_ok":{"status":"completed","createdAt":1000,"completedAt":1100,"content":"x"},'
      + '"trg_fail":{"status":"failed","createdAt":1000,"failedAt":1200,"errorCode":"no_output","reason":"dispatch_unknown"},'
      + '"trg_int":{"status":"interrupted","createdAt":1000,"interruptedAt":1300}}');
    expect(lookupStrict(sid, 'trg_ok')?.result.completedAt).toBe(1100);
    expect(lookupStrict(sid, 'trg_fail')?.result.failedAt).toBe(1200);
    expect(lookupStrict(sid, 'trg_int')?.result.interruptedAt).toBe(1300);
  });
});

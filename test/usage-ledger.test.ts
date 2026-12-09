/**
 * Usage ledger tests — per-turn token usage deltas appended to daily JSONL.
 *
 * The ledger is the durable contract consumed by external trackers (kaboo):
 * each record is a self-describing JSON line with positive token deltas and
 * cumulative snapshots for self-validation.
 *
 * Run:  pnpm vitest run test/usage-ledger.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/utils/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('../src/core/cost-calculator.js', () => ({
  getSessionTokenUsage: vi.fn(() => null),
  getSessionUsageRecovery: vi.fn(() => null),
}));

import { getSessionUsageRecovery, getSessionTokenUsage } from '../src/core/cost-calculator.js';
import {
  recordSessionUsage,
  anchorSessionUsage,
  recordUsageForDaemonSession,
  anchorUsageForDaemonSession,
  reconcileUsageForDaemonSession,
  recordSessionOwnership,
  recordOwnershipForDaemonSession,
  __resetUsageLedgerMemoryForTest,
  type UsageLedgerRecord,
} from '../src/services/usage-ledger.js';
import type { SessionTokenUsage } from '../src/core/cost-calculator.js';

function cumulative(input: number, output: number, cacheRead = 0, cacheCreate = 0, model = 'claude-opus-4-7'): SessionTokenUsage {
  return {
    in: input + cacheRead + cacheCreate,
    out: output,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheCreateTokens: cacheCreate,
    model,
    turns: 1,
  };
}

function baseArgs(overrides: Record<string, unknown> = {}) {
  return {
    larkAppId: 'cli_app',
    sessionId: 'sess-1',
    cliId: 'claude-code',
    cliSessionId: 'cli-sess-1',
    chatId: 'oc_chat',
    title: '修复支付回调',
    workingDir: '/repo',
    callerOpenId: 'ou_caller',
    now: new Date('2026-06-10T12:00:00Z'),
    ...overrides,
  };
}

function ledgerLines(dir: string, date = '2026-06-10'): UsageLedgerRecord[] {
  const content = readFileSync(join(dir, `usage-${date}.jsonl`), 'utf8');
  return content.trim().split('\n').map((l) => JSON.parse(l));
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'));
  __resetUsageLedgerMemoryForTest();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('recordSessionUsage', () => {
  it('compares mixed legacy and uncached ledger checkpoints after normalization', () => {
    const rows = [
      { totalInputTokens: 150, totalCacheReadTokens: 100 },
      { totalInputTokens: 60, totalCacheReadTokens: 100, inputTokenSemantics: 'uncached' },
    ].map(r => ({ sessionId: 'sess-1', cliId: 'codex', epoch: 0,
      ts: '2026-06-10T10:00:00Z', totalOutputTokens: 0, totalCacheCreateTokens: 0, ...r }));
    writeFileSync(join(dir, 'usage-2026-06-10.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const rec = recordSessionUsage({ ...baseArgs({ cliId: 'codex' }), ledgerDir: dir,
      usage: cumulative(70, 0, 100) });
    expect(rec?.inputTokens).toBe(10);
  });

  it('keeps the baseline persistence clock separate from the usage date', () => {
    const occurredAt = new Date('2026-05-01T12:00:00Z');
    const rec = recordSessionUsage({ ...baseArgs(), ledgerDir: dir,
      occurredAt, usage: cumulative(100, 0) });
    expect(rec?.ts).toBe(occurredAt.toISOString());
    const state = JSON.parse(readFileSync(join(dir, 'state-cli_app.json'), 'utf8'));
    expect(state.sessions['sess-1'].recordedAt).toBe('2026-06-10T12:00:00.000Z');
    expect(ledgerLines(dir, '2026-05-01')).toHaveLength(1);
  });

  it('writes the first record with the full cumulative usage as delta', () => {
    const rec = recordSessionUsage({
      ...baseArgs(),
      ledgerDir: dir,
      usage: cumulative(100, 10, 5, 2),
    });

    expect(rec).toMatchObject({
      v: 2,
      inputTokenSemantics: 'uncached',
      larkAppId: 'cli_app',
      sessionId: 'sess-1',
      cliId: 'claude-code',
      cliSessionId: 'cli-sess-1',
      chatId: 'oc_chat',
      title: '修复支付回调',
      workingDir: '/repo',
      callerOpenId: 'ou_caller',
      model: 'claude-opus-4-7',
      ts: '2026-06-10T12:00:00.000Z',
      inputTokens: 100,
      outputTokens: 10,
      cacheReadTokens: 5,
      cacheCreateTokens: 2,
      totalInputTokens: 100,
      totalOutputTokens: 10,
      totalCacheReadTokens: 5,
      totalCacheCreateTokens: 2,
    });
    expect(rec!.recordId).toMatch(/^[0-9a-f]{32}$/);

    const lines = ledgerLines(dir);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual(rec);
  });

  it('emits only the positive delta on subsequent records', () => {
    recordSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(100, 10) });
    const rec = recordSessionUsage({
      ...baseArgs({ now: new Date('2026-06-10T12:05:00Z'), callerOpenId: 'ou_other' }),
      ledgerDir: dir,
      usage: cumulative(250, 30),
    });

    expect(rec).toMatchObject({
      inputTokens: 150,
      outputTokens: 20,
      totalInputTokens: 250,
      totalOutputTokens: 30,
      callerOpenId: 'ou_other',
    });
    expect(ledgerLines(dir)).toHaveLength(2);
  });

  it('returns null and appends nothing when usage is unchanged', () => {
    recordSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(100, 10) });
    const rec = recordSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(100, 10) });

    expect(rec).toBeNull();
    expect(ledgerLines(dir)).toHaveLength(1);
  });

  it('resets the baseline with a zero-delta marker when cumulative usage shrinks', () => {
    recordSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(100, 10) });
    // /clear or transcript rotation: cumulative drops — no negative record.
    const shrunk = recordSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(40, 5) });
    expect(shrunk).toBeNull();

    // Growth from the new baseline is measured against 40/5, not 100/10.
    const rec = recordSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(90, 15) });
    expect(rec).toMatchObject({ inputTokens: 50, outputTokens: 10 });
    const rows = ledgerLines(dir);
    expect(rows.filter(row => row.kind !== 'reset')).toHaveLength(2);
    expect(rows.find(row => row.kind === 'reset')).toMatchObject({
      inputTokens: 0, outputTokens: 0, totalInputTokens: 40, totalOutputTokens: 5, epoch: 1,
    });
  });

  it('keeps the reset epoch in memory when state persistence fails once', () => {
    const args = baseArgs({ larkAppId: undefined });
    recordSessionUsage({ ...args, ledgerDir: dir, usage: cumulative(100, 10) });
    const statePath = join(dir, 'state-default.json');
    const savedState = join(dir, 'state-default.backup.json');
    renameSync(statePath, savedState);
    mkdirSync(statePath); // atomic rename over a directory fails with EISDIR/ENOTEMPTY.
    expect(recordSessionUsage({ ...args, ledgerDir: dir, usage: cumulative(20, 5) })).toBeNull();
    rmdirSync(statePath);
    renameSync(savedState, statePath);

    const recovered = recordSessionUsage({ ...args, ledgerDir: dir, usage: cumulative(40, 15) });
    expect(recovered).toMatchObject({ inputTokens: 20, outputTokens: 10, epoch: 1 });
    expect(ledgerLines(dir).filter(row => row.kind !== 'reset').map(row => row.inputTokens)).toEqual([100, 20]);
  });

  it('rebuilds the reset baseline from its ledger marker after a failed save and restart', () => {
    const args = baseArgs({ larkAppId: undefined });
    recordSessionUsage({ ...args, ledgerDir: dir, usage: cumulative(100, 10) });
    const statePath = join(dir, 'state-default.json');
    const savedState = join(dir, 'state-default.backup.json');
    renameSync(statePath, savedState);
    mkdirSync(statePath);
    expect(recordSessionUsage({ ...args, ledgerDir: dir, usage: cumulative(20, 5) })).toBeNull();
    rmdirSync(statePath);
    renameSync(savedState, statePath);
    __resetUsageLedgerMemoryForTest(); // restart before any successful state advance

    expect(recordSessionUsage({ ...args, ledgerDir: dir, usage: cumulative(40, 15) }))
      .toMatchObject({ inputTokens: 20, outputTokens: 10, epoch: 1 });
    expect(recordSessionUsage({ ...args, ledgerDir: dir, usage: cumulative(60, 25) }))
      .toMatchObject({ inputTokens: 20, outputTokens: 10, epoch: 1 });
    const rows = ledgerLines(dir);
    expect(rows.filter(row => row.kind !== 'reset').map(row => row.inputTokens)).toEqual([100, 20, 20]);
    expect(rows.filter(row => row.kind === 'reset')).toHaveLength(1);
    expect(rows.find(row => row.kind === 'reset')).toMatchObject({
      inputTokens: 0, totalInputTokens: 20, totalOutputTokens: 5, epoch: 1,
    });
    expect(new Set(rows.map(row => row.recordId)).size).toBe(rows.length);
  });

  it('tracks sessions independently', () => {
    recordSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(100, 10) });
    const rec = recordSessionUsage({
      ...baseArgs({ sessionId: 'sess-2', cliSessionId: 'cli-sess-2' }),
      ledgerDir: dir,
      usage: cumulative(7, 3),
    });

    expect(rec).toMatchObject({ sessionId: 'sess-2', inputTokens: 7, outputTokens: 3 });
  });

  it('rotates ledger files by UTC date', () => {
    recordSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(100, 10) });
    recordSessionUsage({
      ...baseArgs({ now: new Date('2026-06-11T01:00:00Z') }),
      ledgerDir: dir,
      usage: cumulative(250, 30),
    });

    expect(ledgerLines(dir, '2026-06-10')).toHaveLength(1);
    expect(ledgerLines(dir, '2026-06-11')).toHaveLength(1);
    expect(readdirSync(dir).filter((f) => f.startsWith('usage-')).sort()).toEqual([
      'usage-2026-06-10.jsonl',
      'usage-2026-06-11.jsonl',
    ]);
  });

  it('assigns a unique recordId per record', () => {
    const a = recordSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(100, 10) });
    const b = recordSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(200, 20) });
    expect(a!.recordId).not.toBe(b!.recordId);
  });

  it('recovers the baseline from the ledger when state never advanced (crash replay)', () => {
    // Crash window: ledger line appended but state never advanced, then the
    // daemon restarted (in-memory latest lost too). The ledger itself is the
    // source of truth: its newest record's cumulative totals re-seed the
    // baseline, so neither a same-snapshot replay nor a grown snapshot can
    // double count the already-recorded interval.
    recordSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(100, 10) });

    const statePath = readdirSync(dir).find((f) => f.startsWith('state'));
    writeFileSync(join(dir, statePath!), JSON.stringify({ v: 1, sessions: {} }));
    __resetUsageLedgerMemoryForTest(); // simulate process restart

    // Same snapshot replay → nothing new to record.
    expect(recordSessionUsage({
      ...baseArgs({ now: new Date('2026-06-10T12:01:00Z') }),
      ledgerDir: dir,
      usage: cumulative(100, 10),
    })).toBeNull();

    // Grown snapshot → only the残余 delta beyond the ledger's latest totals.
    const b = recordSessionUsage({
      ...baseArgs({ now: new Date('2026-06-10T12:02:00Z') }),
      ledgerDir: dir,
      usage: cumulative(150, 15),
    });
    expect(b).toMatchObject({ inputTokens: 50, outputTokens: 5 });
    expect(ledgerLines(dir)).toHaveLength(2);
  });

  it('recovers a stale (not just missing) baseline from the ledger', () => {
    // Crash after appending 100→150 with the state save lost: state still says
    // 100 while the ledger's newest record says 150. The newer one must win.
    recordSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(100, 10) });
    const statePath = join(dir, readdirSync(dir).find((f) => f.startsWith('state'))!);
    const stateAt100 = readFileSync(statePath, 'utf8');
    recordSessionUsage({ ...baseArgs({ now: new Date('2026-06-10T12:01:00Z') }), ledgerDir: dir, usage: cumulative(150, 15) });
    writeFileSync(statePath, stateAt100); // roll the state back to 100/10
    __resetUsageLedgerMemoryForTest();

    const rec = recordSessionUsage({
      ...baseArgs({ now: new Date('2026-06-10T12:02:00Z') }),
      ledgerDir: dir,
      usage: cumulative(180, 18),
    });
    expect(rec).toMatchObject({ inputTokens: 30, outputTokens: 3 });
  });

  it('does not reuse recordIds across reset epochs for identical transitions', () => {
    // 0→(100,10), then shrink-reset, then 0→(100,10) again: same totals pair
    // but a REAL second delta — the reset epoch must keep the ids distinct.
    const a = recordSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(100, 10) });
    recordSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(0, 0) }); // shrink → re-anchor
    const b = recordSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(100, 10) });

    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(b!.recordId).not.toBe(a!.recordId);
  });

  it('keeps per-bot baselines in separate state files', () => {
    recordSessionUsage({ ...baseArgs({ larkAppId: 'cli_a' }), ledgerDir: dir, usage: cumulative(100, 10) });
    recordSessionUsage({
      ...baseArgs({ larkAppId: 'cli_b', sessionId: 'sess-other' }),
      ledgerDir: dir,
      usage: cumulative(7, 3),
    });

    const stateFiles = readdirSync(dir).filter((f) => f.startsWith('state')).sort();
    expect(stateFiles.some((f) => f.includes('cli_a'))).toBe(true);
    expect(stateFiles.some((f) => f.includes('cli_b'))).toBe(true);

    // cli_b's write must not clobber cli_a's baseline: the next cli_a record
    // is still a delta, not a fresh full-cumulative dump.
    const rec = recordSessionUsage({ ...baseArgs({ larkAppId: 'cli_a' }), ledgerDir: dir, usage: cumulative(150, 12) });
    expect(rec).toMatchObject({ inputTokens: 50, outputTokens: 2 });
  });

  it('migrates a legacy Codex includes_cache state baseline without treating the first v2 snapshot as shrink', () => {
    writeFileSync(join(dir, 'state-cli_app.json'), JSON.stringify({
      v: 1,
      sessions: {
        'sess-1': {
          inputTokens: 150,
          outputTokens: 30,
          cacheReadTokens: 60,
          cacheCreateTokens: 0,
          recordedAt: '2026-06-10T11:00:00.000Z',
          epoch: 0,
        },
      },
    }));

    expect(recordSessionUsage({
      ...baseArgs({ cliId: 'codex' }),
      ledgerDir: dir,
      usage: cumulative(90, 30, 60),
    })).toBeNull();

    const rec = recordSessionUsage({
      ...baseArgs({ cliId: 'codex', now: new Date('2026-06-10T12:05:00Z') }),
      ledgerDir: dir,
      usage: cumulative(120, 40, 80),
    });
    expect(rec).toMatchObject({
      v: 2,
      inputTokenSemantics: 'uncached',
      epoch: 0,
      inputTokens: 30,
      outputTokens: 10,
      cacheReadTokens: 20,
    });
  });

  it('migrates a legacy TraeX includes_cache ledger baseline before crash recovery diffing', () => {
    writeFileSync(join(dir, 'usage-2026-06-10.jsonl'), JSON.stringify({
      v: 1,
      recordId: 'legacy-traex-record',
      ts: '2026-06-10T11:00:00.000Z',
      epoch: 0,
      sessionId: 'sess-1',
      cliId: 'traex',
      totalInputTokens: 150,
      totalOutputTokens: 30,
      totalCacheReadTokens: 60,
      totalCacheCreateTokens: 0,
    }) + '\n');

    const rec = recordSessionUsage({
      ...baseArgs({ cliId: 'traex' }),
      ledgerDir: dir,
      usage: cumulative(120, 40, 80),
    });
    expect(rec).toMatchObject({
      epoch: 0,
      inputTokens: 30,
      outputTokens: 10,
      cacheReadTokens: 20,
    });
  });

  it('migrates a legacy Aiden includes_cache state baseline without treating the first v2 snapshot as shrink', () => {
    writeFileSync(join(dir, 'state-cli_app.json'), JSON.stringify({
      v: 1,
      sessions: {
        'sess-1': {
          inputTokens: 150,
          outputTokens: 30,
          cacheReadTokens: 60,
          cacheCreateTokens: 0,
          recordedAt: '2026-06-10T11:00:00.000Z',
          epoch: 0,
        },
      },
    }));

    expect(recordSessionUsage({
      ...baseArgs({ cliId: 'aiden' }),
      ledgerDir: dir,
      usage: cumulative(90, 30, 60),
    })).toBeNull();

    const rec = recordSessionUsage({
      ...baseArgs({ cliId: 'aiden', now: new Date('2026-06-10T12:05:00Z') }),
      ledgerDir: dir,
      usage: cumulative(120, 40, 80),
    });
    expect(rec).toMatchObject({
      v: 2,
      inputTokenSemantics: 'uncached',
      epoch: 0,
      inputTokens: 30,
      outputTokens: 10,
      cacheReadTokens: 20,
    });
  });

  it('migrates a legacy Aiden includes_cache ledger baseline before crash recovery diffing', () => {
    writeFileSync(join(dir, 'usage-2026-06-10.jsonl'), JSON.stringify({
      v: 1,
      recordId: 'legacy-aiden-record',
      ts: '2026-06-10T11:00:00.000Z',
      epoch: 0,
      sessionId: 'sess-1',
      cliId: 'aiden',
      totalInputTokens: 150,
      totalOutputTokens: 30,
      totalCacheReadTokens: 60,
      totalCacheCreateTokens: 0,
    }) + '\n');

    const rec = recordSessionUsage({
      ...baseArgs({ cliId: 'aiden' }),
      ledgerDir: dir,
      usage: cumulative(120, 40, 80),
    });
    expect(rec).toMatchObject({
      epoch: 0,
      inputTokens: 30,
      outputTokens: 10,
      cacheReadTokens: 20,
    });
  });

  it('does not subtract cache twice from explicitly uncached Codex or Aiden baselines', () => {
    for (const cliId of ['codex', 'aiden']) {
      const sessionId = `sess-${cliId}`;
      writeFileSync(join(dir, 'state-cli_app.json'), JSON.stringify({
        v: 2,
        sessions: {
          [sessionId]: {
            inputTokens: 90,
            outputTokens: 30,
            cacheReadTokens: 60,
            cacheCreateTokens: 0,
            inputTokenSemantics: 'uncached',
            recordedAt: '2026-06-10T11:00:00.000Z',
            epoch: 0,
          },
        },
      }));

      const rec = recordSessionUsage({
        ...baseArgs({ cliId, sessionId }),
        ledgerDir: dir,
        usage: cumulative(120, 40, 80),
      });
      expect(rec).toMatchObject({ inputTokens: 30, outputTokens: 10, cacheReadTokens: 20 });
    }
  });

  it.each(['state', 'ledger'])('does not apply legacy cache subtraction to an unknown explicit semantics in %s', (source) => {
    const baseline = {
      inputTokens: 90,
      outputTokens: 30,
      cacheReadTokens: 60,
      cacheCreateTokens: 0,
      inputTokenSemantics: 'future_contract',
      recordedAt: '2026-06-10T11:00:00.000Z',
      epoch: 0,
    };
    if (source === 'state') {
      writeFileSync(join(dir, 'state-cli_app.json'), JSON.stringify({
        v: 2,
        sessions: { 'sess-1': baseline },
      }));
    } else {
      writeFileSync(join(dir, 'usage-2026-06-10.jsonl'), JSON.stringify({
        v: 2,
        recordId: 'unknown-semantics-record',
        ts: baseline.recordedAt,
        sessionId: 'sess-1',
        cliId: 'codex',
        totalInputTokens: baseline.inputTokens,
        totalOutputTokens: baseline.outputTokens,
        totalCacheReadTokens: baseline.cacheReadTokens,
        totalCacheCreateTokens: baseline.cacheCreateTokens,
        inputTokenSemantics: baseline.inputTokenSemantics,
        epoch: baseline.epoch,
      }) + '\n');
    }

    const rec = recordSessionUsage({
      ...baseArgs({ cliId: 'codex' }),
      ledgerDir: dir,
      usage: cumulative(120, 40, 80),
    });
    expect(rec).toMatchObject({
      inputTokens: 30,
      outputTokens: 10,
      cacheReadTokens: 20,
    });
  });

  it('normalizes an explicit includes_cache baseline even without a Codex CLI hint', () => {
    writeFileSync(join(dir, 'state-cli_app.json'), JSON.stringify({
      v: 2,
      sessions: {
        'sess-1': {
          inputTokens: 50,
          outputTokens: 10,
          cacheReadTokens: 45,
          cacheCreateTokens: 20,
          inputTokenSemantics: 'includes_cache',
          recordedAt: '2026-06-10T11:00:00.000Z',
          epoch: 0,
        },
      },
    }));

    const rec = recordSessionUsage({
      ...baseArgs({ cliId: 'claude-code' }),
      ledgerDir: dir,
      usage: cumulative(10, 20, 50, 5),
    });
    expect(rec).toMatchObject({
      inputTokens: 10,
      outputTokens: 10,
      cacheReadTokens: 5,
      cacheCreateTokens: 0,
    });
  });

  it('keeps legacy Claude baselines unchanged because their input was already uncached', () => {
    writeFileSync(join(dir, 'state-cli_app.json'), JSON.stringify({
      v: 1,
      sessions: {
        'sess-1': {
          inputTokens: 100,
          outputTokens: 10,
          cacheReadTokens: 20,
          cacheCreateTokens: 5,
          recordedAt: '2026-06-10T11:00:00.000Z',
          epoch: 0,
        },
      },
    }));

    const rec = recordSessionUsage({
      ...baseArgs({ cliId: 'claude-code' }),
      ledgerDir: dir,
      usage: cumulative(130, 20, 30, 7),
    });
    expect(rec).toMatchObject({ inputTokens: 30, outputTokens: 10, cacheReadTokens: 10, cacheCreateTokens: 2 });
  });

  it('recovers from a v2 uncached ledger record without replaying the same transition', () => {
    const legacyState = JSON.stringify({
      v: 1,
      sessions: {
        'sess-1': {
          inputTokens: 150,
          outputTokens: 30,
          cacheReadTokens: 60,
          cacheCreateTokens: 0,
          recordedAt: '2026-06-10T11:00:00.000Z',
          epoch: 0,
        },
      },
    });
    const stateFile = join(dir, 'state-cli_app.json');
    writeFileSync(stateFile, legacyState);

    const usage = cumulative(120, 40, 80);
    const first = recordSessionUsage({ ...baseArgs({ cliId: 'codex' }), ledgerDir: dir, usage });
    expect(first).not.toBeNull();

    // Simulate append success followed by a lost state advance and process crash.
    writeFileSync(stateFile, legacyState);
    __resetUsageLedgerMemoryForTest();
    expect(recordSessionUsage({
      ...baseArgs({ cliId: 'codex', now: new Date('2026-06-10T12:05:00Z') }),
      ledgerDir: dir,
      usage,
    })).toBeNull();
    expect(ledgerLines(dir)).toHaveLength(1);
    expect(ledgerLines(dir)[0].recordId).toBe(first!.recordId);
  });
});

describe('anchorSessionUsage', () => {
  it('sets the baseline without writing a record', () => {
    anchorSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(100, 10) });

    expect(readdirSync(dir).filter((f) => f.startsWith('usage-'))).toHaveLength(0);

    // Growth is measured from the anchored baseline, not from zero.
    const rec = recordSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(250, 30) });
    expect(rec).toMatchObject({ inputTokens: 150, outputTokens: 20 });
  });

  it('overwrites an existing baseline (resume re-anchor)', () => {
    recordSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(100, 10) });
    // Transcript grew outside botmux (e.g. direct tmux use while daemon was
    // down) — re-anchoring on spawn keeps that growth out of the ledger.
    anchorSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(180, 25) });

    const rec = recordSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(200, 30) });
    expect(rec).toMatchObject({ inputTokens: 20, outputTokens: 5 });
    expect(ledgerLines(dir)).toHaveLength(2);
  });
});

describe('daemon-session wrappers', () => {
  const ds = {
    larkAppId: 'cli_app',
    workingDir: '/live-repo',
    session: {
      sessionId: 'sess-1',
      cliId: 'claude-code',
      cliSessionId: 'cli-sess-1',
      chatId: 'oc_chat',
      title: '修复支付回调',
      workingDir: '/stored-repo',
      lastCallerOpenId: 'ou_last',
      creatorOpenId: 'ou_creator',
    },
  } as any;

  beforeEach(() => {
    vi.mocked(getSessionTokenUsage).mockReset();
    vi.mocked(getSessionTokenUsage).mockReturnValue(null);
  });

  it('snapshots the transcript and appends the delta record', () => {
    vi.mocked(getSessionTokenUsage).mockReturnValue(cumulative(100, 10));

    const rec = recordUsageForDaemonSession(ds, { ledgerDir: dir, now: new Date('2026-06-10T12:00:00Z') });

    expect(getSessionTokenUsage).toHaveBeenCalledWith({
      cliId: 'claude-code',
      sessionId: 'sess-1',
      cliSessionId: 'cli-sess-1',
      cwd: '/live-repo',
      larkAppId: 'cli_app',
      fresh: true,
    }, true);
    expect(rec).toMatchObject({
      sessionId: 'sess-1',
      larkAppId: 'cli_app',
      cliId: 'claude-code',
      chatId: 'oc_chat',
      title: '修复支付回调',
      workingDir: '/live-repo',
      callerOpenId: 'ou_last',
      inputTokens: 100,
      outputTokens: 10,
    });
  });

  it('does nothing when the transcript has no usage', () => {
    vi.mocked(getSessionTokenUsage).mockReturnValue(null);

    expect(recordUsageForDaemonSession(ds, { ledgerDir: dir })).toBeNull();
    expect(readdirSync(dir).filter((f) => f.startsWith('usage-'))).toHaveLength(0);
  });

  it('anchorUsageForDaemonSession anchors without recording', () => {
    vi.mocked(getSessionTokenUsage).mockReturnValue(cumulative(500, 50));
    anchorUsageForDaemonSession(ds, { ledgerDir: dir });
    expect(readdirSync(dir).filter((f) => f.startsWith('usage-'))).toHaveLength(0);

    vi.mocked(getSessionTokenUsage).mockReturnValue(cumulative(620, 80));
    const rec = recordUsageForDaemonSession(ds, { ledgerDir: dir });
    expect(rec).toMatchObject({ inputTokens: 120, outputTokens: 30 });
  });
});

describe('reconcileUsageForDaemonSession (daemon restart)', () => {
  const ds = {
    larkAppId: 'cli_app',
    workingDir: '/live-repo',
    session: {
      sessionId: 'sess-r',
      cliId: 'claude-code',
      cliSessionId: 'cli-sess-r',
      chatId: 'oc_chat',
      title: '重启恢复',
      lastCallerOpenId: 'ou_last',
    },
  } as any;

  beforeEach(() => {
    vi.mocked(getSessionTokenUsage).mockReset();
    vi.mocked(getSessionTokenUsage).mockReturnValue(null);
  });

  // Expand daily ledger files into chronological rows regardless of readdir
  // order: usage-YYYY-MM-DD.jsonl lexical order is UTC-date order. Node lists
  // a directory sorted by name, but Bun returns the filesystem's own entry
  // order, so the sort cannot be skipped. Every chronological assertion goes
  // through this helper so the sort contract is exercised by the
  // reversed-input regression test below.
  const readLedgerRows = (ledgerDir: string, files: string[]) =>
    [...files].sort().flatMap((f) =>
      readFileSync(join(ledgerDir, f), 'utf8').trim().split('\n').map((line) => JSON.parse(line)));

  it('records the catch-up delta when a baseline exists (turn finished while daemon was down)', () => {
    vi.mocked(getSessionTokenUsage).mockReturnValue(cumulative(100, 10));
    recordUsageForDaemonSession(ds, { ledgerDir: dir });

    // The in-flight turn completed inside tmux during the crash window.
    vi.mocked(getSessionTokenUsage).mockReturnValue(cumulative(200, 20));
    const rec = reconcileUsageForDaemonSession(ds, { ledgerDir: dir });

    expect(rec).toMatchObject({ inputTokens: 100, outputTokens: 10 });
  });

  it('keeps recovered events on their original dates and models and does not replay twice', () => {
    const codex = { ...ds, session: { ...ds.session, cliId: 'codex' } };
    const first = cumulative(100, 10, 0, 0, 'model-a');
    const second = cumulative(150, 15, 0, 0, 'model-a');
    const third = cumulative(200, 20, 0, 0, 'model-b');
    vi.mocked(getSessionTokenUsage).mockReturnValue(first);
    recordUsageForDaemonSession(codex, { ledgerDir: dir, now: new Date('2026-01-01T10:00:00Z') });
    vi.mocked(getSessionTokenUsage).mockReturnValue(third);
    vi.mocked(getSessionUsageRecovery).mockReturnValueOnce([
      { at: new Date('2026-01-01T23:00:00Z'), usage: second },
      { at: new Date('2026-01-02T01:00:00Z'), usage: third },
    ]);
    reconcileUsageForDaemonSession(codex, { ledgerDir: dir, now: new Date('2026-01-03T00:00:00Z') });
    const rows = readLedgerRows(dir, readdirSync(dir).filter((f) => f.startsWith('usage-')));
    expect(rows.map(r => [r.ts, r.model, r.inputTokens])).toEqual([
      ['2026-01-01T10:00:00.000Z', 'model-a', 100],
      ['2026-01-01T23:00:00.000Z', 'model-a', 50],
      ['2026-01-02T01:00:00.000Z', 'model-b', 50],
    ]);
    expect(reconcileUsageForDaemonSession(codex, { ledgerDir: dir })).toBeNull();
  });

  it('orders cross-date recovered rows even when ledger files are read in reverse', () => {
    const codex = { ...ds, session: { ...ds.session, cliId: 'codex' } };
    const first = cumulative(100, 10, 0, 0, 'model-a');
    const second = cumulative(150, 15, 0, 0, 'model-a');
    const third = cumulative(200, 20, 0, 0, 'model-b');
    vi.mocked(getSessionTokenUsage).mockReturnValue(first);
    recordUsageForDaemonSession(codex, { ledgerDir: dir, now: new Date('2026-01-01T10:00:00Z') });
    vi.mocked(getSessionTokenUsage).mockReturnValue(third);
    vi.mocked(getSessionUsageRecovery).mockReturnValueOnce([
      { at: new Date('2026-01-01T23:00:00Z'), usage: second },
      { at: new Date('2026-01-02T01:00:00Z'), usage: third },
    ]);
    reconcileUsageForDaemonSession(codex, { ledgerDir: dir, now: new Date('2026-01-03T00:00:00Z') });

    const files = readdirSync(dir).filter((f) => f.startsWith('usage-'));
    expect(files.length).toBe(2);
    // Deterministically build the worst-case readdir order the CI flake hit
    // (newest UTC date first), independent of what readdirSync returned:
    // sort by name first, then reverse. The helper's own sort must restore
    // chronological order on every filesystem; removing it makes this
    // assertion fail on any filesystem, not just ones whose readdir is
    // reversed already.
    const newestFirst = [...files].sort().reverse();
    const rows = readLedgerRows(dir, newestFirst);
    expect(rows.map((r) => [r.ts, r.model, r.inputTokens])).toEqual([
      ['2026-01-01T10:00:00.000Z', 'model-a', 100],
      ['2026-01-01T23:00:00.000Z', 'model-a', 50],
      ['2026-01-02T01:00:00.000Z', 'model-b', 50],
    ]);
  });

  it('anchors without recording when the session is new to the ledger', () => {
    vi.mocked(getSessionTokenUsage).mockReturnValue(cumulative(500, 50));
    expect(reconcileUsageForDaemonSession(ds, { ledgerDir: dir })).toBeNull();
    expect(readdirSync(dir).filter((f) => f.startsWith('usage-'))).toHaveLength(0);

    // Growth after the anchor is measured from it, not from zero.
    vi.mocked(getSessionTokenUsage).mockReturnValue(cumulative(600, 70));
    expect(recordUsageForDaemonSession(ds, { ledgerDir: dir })).toMatchObject({
      inputTokens: 100,
      outputTokens: 20,
    });
  });
});

describe('ownership records', () => {
  it('writes a zero-delta ownership marker with a deterministic recordId', () => {
    const rec = recordSessionOwnership({
      ...baseArgs(),
      ledgerDir: dir,
    });

    expect(rec).toMatchObject({
      v: 2,
      inputTokenSemantics: 'uncached',
      kind: 'ownership',
      sessionId: 'sess-1',
      cliSessionId: 'cli-sess-1',
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
    });
    expect(ledgerLines(dir)).toHaveLength(1);

    // Same process: repeated markers are suppressed entirely.
    expect(recordSessionOwnership({ ...baseArgs(), ledgerDir: dir })).toBeNull();
    expect(ledgerLines(dir)).toHaveLength(1);

    // Across a restart the line may repeat, but with the SAME recordId so the
    // consumer's DedupKey collapses it.
    __resetUsageLedgerMemoryForTest();
    const again = recordSessionOwnership({ ...baseArgs({ now: new Date('2026-06-10T13:00:00Z') }), ledgerDir: dir });
    expect(again!.recordId).toBe(rec!.recordId);
  });

  it('skips when cliSessionId is unknown', () => {
    expect(recordSessionOwnership({ ...baseArgs({ cliSessionId: undefined }), ledgerDir: dir })).toBeNull();
    expect(readdirSync(dir).filter((f) => f.startsWith('usage-'))).toHaveLength(0);
  });

  it('ownership markers never act as recovery baselines', () => {
    // usage record 100/10, then an ownership marker (totals 0) lands AFTER it.
    recordSessionUsage({ ...baseArgs(), ledgerDir: dir, usage: cumulative(100, 10) });
    recordSessionOwnership({ ...baseArgs({ now: new Date('2026-06-10T12:30:00Z') }), ledgerDir: dir });

    // State and memory lost: recovery must use the USAGE record (100/10) as
    // baseline, not the newer zero-total ownership marker — otherwise the
    // next snapshot would re-bill the whole 150.
    const statePath = readdirSync(dir).find((f) => f.startsWith('state'));
    writeFileSync(join(dir, statePath!), JSON.stringify({ v: 1, sessions: {} }));
    __resetUsageLedgerMemoryForTest();

    const rec = recordSessionUsage({
      ...baseArgs({ now: new Date('2026-06-10T13:00:00Z') }),
      ledgerDir: dir,
      usage: cumulative(150, 15),
    });
    expect(rec).toMatchObject({ inputTokens: 50, outputTokens: 5 });
  });

  it('recordOwnershipForDaemonSession does not require a readable transcript', () => {
    vi.mocked(getSessionTokenUsage).mockReturnValue(null);
    const ds = {
      larkAppId: 'cli_app',
      workingDir: '/live-repo',
      session: {
        sessionId: 'sess-own',
        cliId: 'claude-code',
        cliSessionId: 'cli-sess-own',
        chatId: 'oc_chat',
        title: '新会话',
        lastCallerOpenId: 'ou_last',
      },
    } as any;

    const rec = recordOwnershipForDaemonSession(ds, { ledgerDir: dir });
    expect(rec).toMatchObject({ kind: 'ownership', cliSessionId: 'cli-sess-own' });
  });

  it('recordOwnershipForDaemonSession defaults coco cliSessionId to the botmux sessionId', () => {
    vi.mocked(getSessionTokenUsage).mockReturnValue(null);
    // botmux spawns coco with `--session-id <botmux sessionId>` and never sets
    // a separate cliSessionId — without the default no coco ownership marker
    // was ever written (recordSessionOwnership bails on empty cliSessionId),
    // so consumers could not exclude the on-disk coco session before its
    // first usage delta landed.
    const ds = {
      larkAppId: 'cli_app',
      workingDir: '/live-repo',
      session: {
        sessionId: 'aee4d7b5-966f-4c04-87fa-9d08aca80a92',
        cliId: 'coco',
        chatId: 'oc_chat',
        title: 'coco 会话',
      },
    } as any;

    const rec = recordOwnershipForDaemonSession(ds, { ledgerDir: dir });
    expect(rec).toMatchObject({
      kind: 'ownership',
      cliId: 'coco',
      sessionId: 'aee4d7b5-966f-4c04-87fa-9d08aca80a92',
      cliSessionId: 'aee4d7b5-966f-4c04-87fa-9d08aca80a92',
    });
  });

  describe('qodercli cross-path nativeCheckpoint monotonic guard', () => {
    const qoderUsage = (
      inputTokens: number,
      outputTokens: number,
      nativeCheckpoint: string,
      cacheReadTokens = 0,
    ) => ({
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreateTokens: 0,
      in: inputTokens + cacheReadTokens,
      out: outputTokens,
      model: 'claude-sonnet-4',
      turns: 1,
      nativeCheckpoint,
    });

    it('retains persisted cross-path high-water when a stale duplicate JSONL has lower totals', () => {
      const base = baseArgs({
        sessionId: 'qoder-cross-path-hwm',
        cliId: 'qodercli',
        cliSessionId: 'qoder-native-1',
      });
      anchorSessionUsage({
        ...base,
        ledgerDir: dir,
        usage: qoderUsage(100, 10, 'qoder-ckpt-host'),
        now: new Date('2026-06-10T10:00:00Z'),
      });

      // Advance on BOT_HOME copy
      expect(recordSessionUsage({
        ...base,
        ledgerDir: dir,
        usage: qoderUsage(300, 30, 'qoder-ckpt-bothome', 50),
        now: new Date('2026-06-10T10:01:00Z'),
      })).toMatchObject({ inputTokens: 200, outputTokens: 20, cacheReadTokens: 50 });

      // Simulate daemon restart so baseline is loaded from disk
      __resetUsageLedgerMemoryForTest();

      // Stale host copy has lower cumulative totals (input, output, or cache) -> ignored, no reset
      expect(recordSessionUsage({
        ...base,
        ledgerDir: dir,
        usage: qoderUsage(100, 10, 'qoder-ckpt-host', 0),
        now: new Date('2026-06-10T10:02:00Z'),
      })).toBeNull();
      expect(recordSessionUsage({
        ...base,
        ledgerDir: dir,
        usage: qoderUsage(300, 20, 'qoder-ckpt-host', 50),
        now: new Date('2026-06-10T10:02:30Z'),
      })).toBeNull();

      // Switching back to higher BOT_HOME copy must NOT double-bill
      expect(recordSessionUsage({
        ...base,
        ledgerDir: dir,
        usage: qoderUsage(300, 30, 'qoder-ckpt-bothome', 50),
        now: new Date('2026-06-10T10:03:00Z'),
      })).toBeNull();

      // Real further growth bills only the genuine delta
      expect(recordSessionUsage({
        ...base,
        ledgerDir: dir,
        usage: qoderUsage(450, 50, 'qoder-ckpt-bothome', 80),
        now: new Date('2026-06-10T10:04:00Z'),
      })).toMatchObject({ inputTokens: 150, outputTokens: 20, cacheReadTokens: 30 });

      const rows = ledgerLines(dir);
      expect(rows.filter(row => row.kind === 'reset')).toHaveLength(0);
      expect(rows.filter(row => row.kind !== 'reset').map(row => row.inputTokens)).toEqual([200, 150]);
    });

    it('preserves ordinary reset semantics on same-checkpoint truncation/rotation', () => {
      const base = baseArgs({
        sessionId: 'qoder-same-ckpt-reset',
        cliId: 'qodercli',
        cliSessionId: 'qoder-native-same',
      });
      recordSessionUsage({
        ...base,
        ledgerDir: dir,
        usage: qoderUsage(300, 30, 'qoder-ckpt-a'),
        now: new Date('2026-06-10T10:00:00Z'),
      });

      // Same path truncated -> writes reset marker and bumps epoch
      expect(recordSessionUsage({
        ...base,
        ledgerDir: dir,
        usage: qoderUsage(50, 5, 'qoder-ckpt-a'),
        now: new Date('2026-06-10T10:01:00Z'),
      })).toBeNull();

      // Growth from post-truncation baseline is billed normally
      expect(recordSessionUsage({
        ...base,
        ledgerDir: dir,
        usage: qoderUsage(120, 15, 'qoder-ckpt-a'),
        now: new Date('2026-06-10T10:02:00Z'),
      })).toMatchObject({ inputTokens: 70, outputTokens: 10, epoch: 1 });

      const rows = ledgerLines(dir);
      expect(rows.filter(row => row.kind === 'reset')).toHaveLength(1);
    });

    it('preserves ordinary reset semantics when cliSessionId changes (native /new)', () => {
      const oldBase = baseArgs({
        sessionId: 'qoder-new-gen',
        cliId: 'qodercli',
        cliSessionId: 'qoder-old-sid',
      });
      const newBase = baseArgs({
        sessionId: 'qoder-new-gen',
        cliId: 'qodercli',
        cliSessionId: 'qoder-new-sid',
      });

      anchorSessionUsage({
        ...oldBase,
        ledgerDir: dir,
        usage: qoderUsage(1000, 100, 'qoder-ckpt-old'),
        now: new Date('2026-06-10T10:00:00Z'),
      });

      // New native session starts at 10 -> re-anchors with reset record
      expect(recordSessionUsage({
        ...newBase,
        ledgerDir: dir,
        usage: qoderUsage(10, 2, 'qoder-ckpt-new'),
        now: new Date('2026-06-10T10:01:00Z'),
      })).toBeNull();

      // Subsequent turns bill against the new session baseline, not old 1000
      expect(recordSessionUsage({
        ...newBase,
        ledgerDir: dir,
        usage: qoderUsage(40, 8, 'qoder-ckpt-new'),
        now: new Date('2026-06-10T10:02:00Z'),
      })).toMatchObject({ inputTokens: 30, outputTokens: 6 });

      expect(ledgerLines(dir).filter(row => row.kind === 'reset')).toHaveLength(1);
    });

    it('advances the persisted checkpoint on an equal-total path switch so a later truncation of the current copy still resets', () => {
      const base = baseArgs({
        sessionId: 'qoder-equal-switch-truncate',
        cliId: 'qodercli',
        cliSessionId: 'qoder-native-eq',
      });
      // Baseline anchored on copy A at 100 (the worker-spawn re-anchor shape).
      anchorSessionUsage({
        ...base,
        ledgerDir: dir,
        usage: qoderUsage(100, 10, 'qoder-ckpt-A'),
        now: new Date('2026-06-10T11:00:00Z'),
      });

      // Equal-total switch to a different path B (a duplicate copy the resolver
      // now selects by mtime): zero delta must still advance the identity.
      expect(recordSessionUsage({
        ...base,
        ledgerDir: dir,
        usage: qoderUsage(100, 10, 'qoder-ckpt-B'),
        now: new Date('2026-06-10T11:01:00Z'),
      })).toBeNull();

      // The CURRENT copy B truncates 100 -> 50 at the same checkpoint B:
      // ordinary same-checkpoint reset, not a stale cross-path duplicate.
      expect(recordSessionUsage({
        ...base,
        ledgerDir: dir,
        usage: qoderUsage(50, 5, 'qoder-ckpt-B'),
        now: new Date('2026-06-10T11:02:00Z'),
      })).toBeNull();

      // Growth after the reset bills the full post-truncation delta 50 -> 150.
      expect(recordSessionUsage({
        ...base,
        ledgerDir: dir,
        usage: qoderUsage(150, 15, 'qoder-ckpt-B'),
        now: new Date('2026-06-10T11:03:00Z'),
      })).toMatchObject({ inputTokens: 100, outputTokens: 10 });

      const rows = ledgerLines(dir);
      expect(rows.filter(row => row.kind === 'reset')).toHaveLength(1);
      expect(rows.filter(row => row.kind !== 'reset' && row.kind !== 'checkpoint' && row.kind !== 'ownership')
        .map(row => row.inputTokens)).toEqual([100]);
    });

    it('keeps the advanced checkpoint when a state save fails and the stale state file is restored', () => {
      const base = baseArgs({
        sessionId: 'qoder-eisdir-state-tie',
        cliId: 'qodercli',
        cliSessionId: 'qoder-eisdir-sid',
      });
      const t1 = new Date('2026-06-10T11:00:00Z');
      const t2 = new Date('2026-06-10T11:01:00Z');
      const t3 = new Date('2026-06-10T11:02:00Z');
      const t4 = new Date('2026-06-10T11:03:00Z');
      const statePath = join(dir, 'state-cli_app.json');
      const backupPath = join(dir, 'state-cli_app.backup.json');
      const billableInputs = (rows: UsageLedgerRecord[]) =>
        rows.filter(row => row.kind !== 'reset' && row.kind !== 'checkpoint' && row.kind !== 'ownership')
          .map(row => row.inputTokens);

      // Step 1: positive record at A=100/cpA -> billable ledger line + healthy state cpA.
      expect(recordSessionUsage({
        ...base, ledgerDir: dir, usage: qoderUsage(100, 10, 'qoder-ckpt-A'), now: t1,
      })).toMatchObject({ inputTokens: 100, outputTokens: 10 });

      // Inject atomic state-write failure for the identity switch: move the
      // state file aside and put a directory at its path (rename over a dir
      // fails EISDIR). The durable checkpoint control line is still appended.
      renameSync(statePath, backupPath);
      mkdirSync(statePath);
      expect(recordSessionUsage({
        ...base, ledgerDir: dir, usage: qoderUsage(100, 10, 'qoder-ckpt-B'), now: t2,
      })).toBeNull();
      expect(ledgerLines(dir).some(r => r.kind === 'checkpoint' && r.nativeCheckpoint === 'qoder-ckpt-B')).toBe(true);

      // Restore the OLD state file (cpA) while process memory keeps cpB: the
      // next baseline resolution must prefer the newer identity, not the stale
      // state copy on the equal-epoch/equal-sum tie.
      rmdirSync(statePath);
      renameSync(backupPath, statePath);

      // Current copy B truncates 100 -> 50 at the same checkpoint B -> reset.
      expect(recordSessionUsage({
        ...base, ledgerDir: dir, usage: qoderUsage(50, 5, 'qoder-ckpt-B'), now: t3,
      })).toBeNull();

      // Regrowth 50 -> 150 bills the full post-reset delta.
      expect(recordSessionUsage({
        ...base, ledgerDir: dir, usage: qoderUsage(150, 15, 'qoder-ckpt-B'), now: t4,
      })).toMatchObject({ inputTokens: 100, outputTokens: 10 });

      const rows = ledgerLines(dir);
      expect(rows.filter(row => row.kind === 'checkpoint')).toHaveLength(1);
      expect(rows.filter(row => row.kind === 'reset')).toHaveLength(1);
      expect(billableInputs(rows)).toEqual([100, 100]);
    });

    it('replays the durable checkpoint control line after state loss and memory reset', () => {
      const base = baseArgs({
        sessionId: 'qoder-ledger-only-checkpoint',
        cliId: 'qodercli',
        cliSessionId: 'qoder-ledger-sid',
      });
      const t1 = new Date('2026-06-10T11:00:00Z');
      const t2 = new Date('2026-06-10T11:01:00Z');
      const t3 = new Date('2026-06-10T11:02:00Z');
      const t4 = new Date('2026-06-10T11:03:00Z');
      const statePath = join(dir, 'state-cli_app.json');
      const billableInputs = (rows: UsageLedgerRecord[]) =>
        rows.filter(row => row.kind !== 'reset' && row.kind !== 'checkpoint' && row.kind !== 'ownership')
          .map(row => row.inputTokens);

      recordSessionUsage({
        ...base, ledgerDir: dir, usage: qoderUsage(100, 10, 'qoder-ckpt-A'), now: t1,
      });
      // Equal switch to B with healthy persistence: checkpoint control line + state cpB.
      expect(recordSessionUsage({
        ...base, ledgerDir: dir, usage: qoderUsage(100, 10, 'qoder-ckpt-B'), now: t2,
      })).toBeNull();

      // State advance lost + process restart: baseline reconstructs from ledger only.
      rmSync(statePath, { force: true });
      __resetUsageLedgerMemoryForTest();

      // Ledger replay must land on cpB (later identity wins the equal tie), so
      // the same-checkpoint truncation writes a reset instead of being swallowed.
      expect(recordSessionUsage({
        ...base, ledgerDir: dir, usage: qoderUsage(50, 5, 'qoder-ckpt-B'), now: t3,
      })).toBeNull();
      expect(recordSessionUsage({
        ...base, ledgerDir: dir, usage: qoderUsage(150, 15, 'qoder-ckpt-B'), now: t4,
      })).toMatchObject({ inputTokens: 100, outputTokens: 10 });

      const rows = ledgerLines(dir);
      expect(rows.filter(row => row.kind === 'checkpoint')).toHaveLength(1);
      expect(rows.filter(row => row.kind === 'reset')).toHaveLength(1);
      expect(billableInputs(rows)).toEqual([100, 100]);
    });

    it('restores per-model attribution from the checkpoint control line after ledger-only restart', () => {
      const base = baseArgs({
        sessionId: 'qoder-r5-model-attrib',
        cliId: 'qodercli',
        cliSessionId: 'qoder-r5-model-sid',
      });
      const t1 = new Date('2026-06-10T11:00:00Z');
      const t2 = new Date('2026-06-10T11:01:00Z');
      const t3 = new Date('2026-06-10T11:02:00Z');
      const withModels = (input: number, output: number, cp: string) => ({
        ...qoderUsage(input, output, cp),
        models: [{
          model: 'claude-sonnet-4', inputTokens: input, outputTokens: output,
          cacheReadTokens: 0, cacheCreateTokens: 0,
        }],
      });
      const statePath = join(dir, 'state-cli_app.json');

      expect(recordSessionUsage({
        ...base, ledgerDir: dir, usage: withModels(100, 10, 'cp-A'), now: t1,
      })).toMatchObject({ inputTokens: 100, outputTokens: 10, model: 'claude-sonnet-4' });

      // Equal identity switch to B; the checkpoint control line must carry modelTotals.
      expect(recordSessionUsage({
        ...base, ledgerDir: dir, usage: withModels(100, 10, 'cp-B'), now: t2,
      })).toBeNull();
      const cpLine = ledgerLines(dir).find(r => r.kind === 'checkpoint');
      expect(cpLine?.modelTotals).toEqual([{
        model: 'claude-sonnet-4', inputTokens: 100, outputTokens: 10,
        cacheReadTokens: 0, cacheCreateTokens: 0,
      }]);

      // State loss + restart: replay from the ledger only, then grow B directly.
      rmSync(statePath, { force: true });
      __resetUsageLedgerMemoryForTest();
      const grown = recordSessionUsage({
        ...base, ledgerDir: dir, usage: withModels(150, 15, 'cp-B'), now: t3,
      });
      expect(grown).toMatchObject({ inputTokens: 50, outputTokens: 5, model: 'claude-sonnet-4' });
      expect(grown?.models).toEqual([{
        model: 'claude-sonnet-4', inputTokens: 50, outputTokens: 5,
        cacheReadTokens: 0, cacheCreateTokens: 0,
      }]);
    });

    it('orders a newer-day checkpoint with models over an older-day billable baseline during replay', () => {
      const base = baseArgs({
        sessionId: 'qoder-r5-crossday',
        cliId: 'qodercli',
        cliSessionId: 'qoder-r5-crossday-sid',
      });
      const d1 = new Date('2026-06-09T10:00:00Z');
      const d2t1 = new Date('2026-06-10T11:01:00Z');
      const d2t2 = new Date('2026-06-10T11:02:00Z');
      const d2t3 = new Date('2026-06-10T11:03:00Z');
      const withModels = (input: number, output: number, cp: string) => ({
        ...qoderUsage(input, output, cp),
        models: [{
          model: 'claude-sonnet-4', inputTokens: input, outputTokens: output,
          cacheReadTokens: 0, cacheCreateTokens: 0,
        }],
      });
      const statePath = join(dir, 'state-cli_app.json');
      const billableInputs = (rows: UsageLedgerRecord[]) =>
        rows.filter(row => row.kind !== 'reset' && row.kind !== 'checkpoint' && row.kind !== 'ownership')
          .map(row => row.inputTokens);

      // Day 1: positive A=100/cpA with models -> usage-2026-06-09.jsonl + state.
      recordSessionUsage({ ...base, ledgerDir: dir, usage: withModels(100, 10, 'cp-A'), now: d1 });
      // Day 2: equal checkpoint B=100/cpB in a new date file.
      expect(recordSessionUsage({
        ...base, ledgerDir: dir, usage: withModels(100, 10, 'cp-B'), now: d2t1,
      })).toBeNull();

      rmSync(statePath, { force: true });
      __resetUsageLedgerMemoryForTest();

      // Cross-day replay must land on day-2 cpB (epoch order), so truncation resets.
      expect(recordSessionUsage({
        ...base, ledgerDir: dir, usage: withModels(50, 5, 'cp-B'), now: d2t2,
      })).toBeNull();
      expect(recordSessionUsage({
        ...base, ledgerDir: dir, usage: withModels(150, 15, 'cp-B'), now: d2t3,
      })).toMatchObject({ inputTokens: 100, outputTokens: 10 });

      const day2 = ledgerLines(dir, '2026-06-10');
      expect(day2.filter(r => r.kind === 'reset')).toHaveLength(1);
      const allRows = [...ledgerLines(dir, '2026-06-09'), ...day2];
      expect(billableInputs(allRows)).toEqual([100, 100]);
    });

    it('gives each cyclic identity advance a distinct epoch and recordId even at identical timestamps', () => {
      const base = baseArgs({
        sessionId: 'qoder-r5-cycle-id',
        cliId: 'qodercli',
        cliSessionId: 'qoder-r5-cycle-sid',
      });
      const same = new Date('2026-06-10T12:00:00Z');

      recordSessionUsage({ ...base, ledgerDir: dir, usage: qoderUsage(100, 10, 'cp-A'), now: same });
      for (const cp of ['cp-B', 'cp-A', 'cp-C']) {
        expect(recordSessionUsage({
          ...base, ledgerDir: dir, usage: qoderUsage(100, 10, cp), now: same,
        })).toBeNull();
      }

      const cps = ledgerLines(dir).filter(r => r.kind === 'checkpoint');
      expect(cps).toHaveLength(3);
      expect(new Set(cps.map(r => r.recordId)).size).toBe(3);
      expect(cps.map(r => r.epoch)).toEqual([1, 2, 3]);

      // Equal timestamps do not weaken ordering: the current cp-C truncates and regrows.
      expect(recordSessionUsage({
        ...base, ledgerDir: dir, usage: qoderUsage(50, 5, 'cp-C'), now: same,
      })).toBeNull();
      expect(recordSessionUsage({
        ...base, ledgerDir: dir, usage: qoderUsage(150, 15, 'cp-C'), now: same,
      })).toMatchObject({ inputTokens: 100, outputTokens: 10 });
      expect(ledgerLines(dir).filter(r => r.kind === 'reset')).toHaveLength(1);
    });

    it('bumps epoch for a cliSessionId-only identity advance and keeps same-checkpoint truncation reset', () => {
      const base = baseArgs({
        sessionId: 'qoder-r5-sid',
        cliId: 'qodercli',
        cliSessionId: 'sid-old',
      });
      const t1 = new Date('2026-06-10T13:00:00Z');
      const t2 = new Date('2026-06-10T13:01:00Z');
      const t3 = new Date('2026-06-10T13:02:00Z');
      const t4 = new Date('2026-06-10T13:03:00Z');

      // Shared path checkpoint across a native generation (atomcode-style index).
      recordSessionUsage({ ...base, ledgerDir: dir, usage: qoderUsage(100, 10, 'cp-shared'), now: t1 });
      const newBase = { ...base, cliSessionId: 'sid-new' };
      expect(recordSessionUsage({
        ...newBase, ledgerDir: dir, usage: qoderUsage(100, 10, 'cp-shared'), now: t2,
      })).toBeNull();
      const cpLine = ledgerLines(dir).filter(r => r.kind === 'checkpoint').at(-1);
      expect(cpLine).toMatchObject({ cliSessionId: 'sid-new', epoch: 1 });

      // Same checkpoint under the new sid: guard sid equality holds and cp is equal -> reset.
      expect(recordSessionUsage({
        ...newBase, ledgerDir: dir, usage: qoderUsage(50, 5, 'cp-shared'), now: t3,
      })).toBeNull();
      expect(recordSessionUsage({
        ...newBase, ledgerDir: dir, usage: qoderUsage(150, 15, 'cp-shared'), now: t4,
      })).toMatchObject({ inputTokens: 100 });
      expect(ledgerLines(dir).filter(r => r.kind === 'reset')).toHaveLength(1);
    });
  });
});

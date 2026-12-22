/**
 * High-scale regression for the production worker backend. The old inline
 * scanner deterministically exceeds this budget when four congested callbacks
 * are queued per check phase; moving the same full-host scan off that loop must
 * preserve sole-holder resolution without enlarging the production budget.
 */
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PEER_SCAN_BUDGET_MS, resolveLoopbackPeerProcesses } from '../src/core/loopback-peer-process.js';
import { GRANT_ROUTE_CLIENT_TIMEOUT_MS } from '../src/platform/credential-grant-budget.js';
import { logger } from '../src/utils/logger.js';

const PIDS = 1_500;
const FDS_PER_PID = 34;
const TCP_ROWS = 20_000;
const SERVER_PORT = 7_951;
const CLIENT_PORT = 50_101;
const INODE = 9_100_101;
const HOLDER_PID = 2_700;
const hex = (n: number) => n.toString(16).toUpperCase().padStart(4, '0');
let procRoot: string;

beforeAll(() => {
  procRoot = mkdtempSync(join(tmpdir(), 'peer-scan-loaded-'));
  mkdirSync(join(procRoot, 'net'));
  for (let pid = 2_000; pid < 2_000 + PIDS; pid++) {
    const dir = join(procRoot, String(pid));
    mkdirSync(join(dir, 'fd'), { recursive: true });
    writeFileSync(join(dir, 'stat'), `${pid} (proc ${pid}) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 0 0 0 0 ${pid * 10}\n`);
    for (let fd = 0; fd < FDS_PER_PID; fd++) {
      symlinkSync(fd % 3 === 0 ? `socket:[${pid * 100 + fd}]` : `/dev/pts/${fd}`, join(dir, 'fd', String(fd)));
    }
  }
  symlinkSync(`socket:[${INODE}]`, join(procRoot, String(HOLDER_PID), 'fd', '100'));
  const unrelated = `0: 0100007F:${hex(40_000)} 0100007F:${hex(40_001)} 01 00000000:00000000 00:00000000 00000000 1000 0 8000000`;
  const target = `0: 0100007F:${hex(CLIENT_PORT)} 0100007F:${hex(SERVER_PORT)} 01 00000000:00000000 00:00000000 00000000 1000 0 ${INODE}`;
  writeFileSync(join(procRoot, 'net', 'tcp'), ['header', ...Array(TCP_ROWS).fill(unrelated), target].join('\n'));
  writeFileSync(join(procRoot, 'net', 'tcp6'), '');
});
afterAll(() => rmSync(procRoot, { recursive: true, force: true }));

describe('loaded high-scale socket owner scan', () => {
  it('keeps the bounded scan deadline inside the identity route client deadline', () => {
    expect(PEER_SCAN_BUDGET_MS).toBeLessThan(GRANT_ROUTE_CLIENT_TIMEOUT_MS);
  });

  it('resolves the sole host-wide holder without charging callback queueing to its work budget', async () => {
    let stop = false;
    let callbacks = 0;
    const congested = (): void => {
      if (stop) return;
      callbacks += 1;
      const until = Date.now() + 100;
      while (Date.now() < until) { /* deterministic daemon callback backlog */ }
      setImmediate(congested);
    };
    for (let i = 0; i < 4; i++) setImmediate(congested);
    try {
      const details: string[] = [];
      const result = await resolveLoopbackPeerProcesses({
        remoteAddress: '127.0.0.1', remotePort: CLIENT_PORT, localPort: SERVER_PORT, procRoot,
        scanTuning: { budgetMs: 2_000 },
        onRefusal: detail => details.push(detail),
      });
      expect(details).toEqual([]);
      expect(result).toEqual({ ok: true, peer: { pid: HOLDER_PID, procStart: String(HOLDER_PID * 10) } });
      expect(callbacks).toBeGreaterThanOrEqual(4);
    } finally {
      stop = true;
    }
  });

  it('reports exact partial progress and numeric-only timeout diagnostics', async () => {
    const warning = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      // The worker cannot finish 51k fds in 20ms. Holding the parent for 100ms
      // also exercises delivery of its budget_exceeded result through the SAB
      // done flag rather than the parent's own zero-progress watchdog.
      const pending = resolveLoopbackPeerProcesses({
        remoteAddress: '127.0.0.1', remotePort: CLIENT_PORT, localPort: SERVER_PORT, procRoot,
        scanTuning: { budgetMs: 20 },
      });
      const until = Date.now() + 100;
      while (Date.now() < until) { /* hold result and timer delivery */ }
      expect(await pending).toEqual({ ok: false, reason: 'peer_unresolved' });
      const call = warning.mock.calls.find(([message]) => message.includes('socket owner scan exceeded 20ms'));
      expect(call).toBeDefined();
      const diagnostics = call?.[1] as Record<string, unknown>;
      expect(diagnostics).toMatchObject({
        backend: 'worker', yieldWaitMs: 0, yields: 0,
        totalPids: PIDS, fdAccessDenied: 0, tcpRowsParsed: 1, queuedJobs: 1,
      });
      expect(diagnostics.scannedPids).toBeGreaterThan(0);
      expect(diagnostics.scannedFds).toBeGreaterThan(0);
      expect(diagnostics.maxPidFds).toBeGreaterThan(0);
      expect(diagnostics.elapsedMs).toBeGreaterThanOrEqual(20);
      // workMs excludes event-loop yield waits, so it can be below the 20ms
      // elapsed budget under scheduler contention; elapsedMs covers the timeout.
      expect(diagnostics.workMs).toBeGreaterThan(0);
      for (const [key, value] of Object.entries(diagnostics)) {
        if (key !== 'backend') expect(Number.isFinite(value), key).toBe(true);
      }
      expect(JSON.stringify(call)).not.toContain(procRoot);
      expect(JSON.stringify(call)).not.toContain('socket:[');
    } finally {
      warning.mockRestore();
    }
  });
});

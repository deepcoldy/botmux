/**
 * Reproducible synthetic-procfs benchmark for the Linux loopback owner scan.
 * Always run behind the repository fence:
 *
 *   bun scripts/fenced-run.ts -- node --import tsx scripts/bench-loopback-peer-scan.ts
 *   bun scripts/fenced-run.ts -- bun scripts/bench-loopback-peer-scan.ts
 *   PEER_BENCH_FDS=14 PEER_BENCH_TCP_ROWS=20000 ... # 21k FDs for 1,500 pids
 *   PEER_BENCH_BACKEND=inline ...                  # fallback/control measurement
 *
 * Output is numeric JSON plus fixed runtime/outcome labels, never proc paths or
 * socket identifiers. Each invocation uses and removes a fresh synthetic root.
 */
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  PEER_SCAN_BUDGET_MS,
  resolveLoopbackPeerProcesses,
  type PeerScanTuning,
} from '../src/core/loopback-peer-process.js';

function positiveIntegerEnv(name: string, fallback: number, allowZero = false): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || (allowZero ? value < 0 : value <= 0)) {
    throw new Error(`${name} must be ${allowZero ? 'a non-negative' : 'a positive'} integer`);
  }
  return value;
}
function selectedBackend(): PeerScanTuning['backend'] | undefined {
  const value = process.env.PEER_BENCH_BACKEND;
  if (!value) return undefined;
  if (value === 'worker' || value === 'inline') return value;
  throw new Error('PEER_BENCH_BACKEND must be worker or inline');
}

const PIDS = positiveIntegerEnv('PEER_BENCH_PIDS', 1_500);
const FDS_PER_PID = positiveIntegerEnv('PEER_BENCH_FDS', 34);
const TCP_ROWS = positiveIntegerEnv('PEER_BENCH_TCP_ROWS', 20_000, true);
const BACKEND = selectedBackend();
const SERVER_PORT = 7_951;
const CLIENT_PORT = 50_001;
const INODE = 9_000_001;
const HOLDER_PID = 2_000 + Math.floor(PIDS / 2);
const hex = (n: number) => n.toString(16).toUpperCase().padStart(4, '0');
const procStat = (pid: number) => `${pid} (proc ${pid}) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 0 0 0 0 ${pid * 10}\n`;
const root = mkdtempSync(join(tmpdir(), 'loopback-scan-bench-'));
mkdirSync(join(root, 'net'));
for (let pid = 2_000; pid < 2_000 + PIDS; pid++) {
  const dir = join(root, String(pid));
  mkdirSync(join(dir, 'fd'), { recursive: true });
  writeFileSync(join(dir, 'stat'), procStat(pid));
  for (let fd = 0; fd < FDS_PER_PID; fd++) {
    symlinkSync(fd % 3 === 0 ? `socket:[${pid * 100 + fd}]` : `/dev/pts/${fd}`, join(dir, 'fd', String(fd)));
  }
}
symlinkSync(`socket:[${INODE}]`, join(root, String(HOLDER_PID), 'fd', String(FDS_PER_PID)));
const unrelated = `0: 0100007F:${hex(40_000)} 0100007F:${hex(40_001)} 01 00000000:00000000 00:00000000 00000000 1000 0 8000000`;
const target = `0: 0100007F:${hex(CLIENT_PORT)} 0100007F:${hex(SERVER_PORT)} 01 00000000:00000000 00:00000000 00000000 1000 0 ${INODE}`;
writeFileSync(join(root, 'net', 'tcp'), ['header', ...Array(TCP_ROWS).fill(unrelated), target].join('\n'));
writeFileSync(join(root, 'net', 'tcp6'), '');

async function once(loadMs: number) {
  let stop = false;
  const burn = (): void => {
    if (stop) return;
    const until = performance.now() + loadMs;
    while (performance.now() < until) { /* model one queued synchronous daemon callback */ }
    setImmediate(burn);
  };
  if (loadMs > 0) for (let i = 0; i < 4; i++) setImmediate(burn);
  try {
    const started = performance.now();
    let detail = '';
    const result = await resolveLoopbackPeerProcesses({
      remoteAddress: '127.0.0.1', remotePort: CLIENT_PORT, localPort: SERVER_PORT, procRoot: root,
      onRefusal: value => { detail = value; },
      scanTuning: BACKEND ? { backend: BACKEND } : {},
    });
    return { elapsedMs: performance.now() - started, ok: result.ok, detail };
  } finally {
    stop = true;
  }
}
function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
}

async function main(): Promise<void> {
  try {
    const runtime = process.versions.bun ? `bun-${process.versions.bun}` : `node-${process.version}`;
    const warmup = await once(0); // warm the runtime before the measured samples
    for (const loadMs of [0, 50]) {
      const runs = [];
      for (let i = 0; i < (loadMs === 0 ? 7 : 3); i++) runs.push(await once(loadMs));
      const times = runs.map(run => run.elapsedMs);
      console.log(JSON.stringify({
        runtime,
        backend: BACKEND ?? 'worker',
        budgetMs: PEER_SCAN_BUDGET_MS,
        warmupMs: Math.round(warmup.elapsedMs),
        warmupOutcome: warmup.ok ? 'ok' : warmup.detail,
        pids: PIDS,
        fds: PIDS * FDS_PER_PID + 1,
        tcpRows: TCP_ROWS + 1,
        loadMs,
        loadCallbacks: loadMs === 0 ? 0 : 4,
        outcomes: runs.map(run => run.ok ? 'ok' : run.detail),
        p50Ms: Math.round(percentile(times, 0.50)),
        p99Ms: Math.round(percentile(times, 0.99)),
        minMs: Math.round(Math.min(...times)),
        maxMs: Math.round(Math.max(...times)),
      }));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });

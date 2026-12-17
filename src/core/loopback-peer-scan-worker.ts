/**
 * Linux host-wide socket-holder scan running on a worker thread.
 *
 * The entry function is deliberately self-contained: the parent evaluates its
 * serialized source with `new Worker(source, { eval: true })`. Unlike a worker
 * filename, that works for Node+tsx, Bun source, and a Bun single-file binary
 * (where module filenames live only inside the virtual `/$bunfs/`). A closure
 * over imports or module-level constants would disappear during serialization.
 * Builtins come from `process.getBuiltinModule`: a lexical `require()` is
 * rewritten into a bundler helper by Bun --minify, which would be another free
 * variable and fail inside the standalone worker.
 */

export type LinuxPeerScanOutcome = 'completed' | 'budget_exceeded' | 'scan_failed';

export interface LinuxPeerScanHolderSnapshot {
  pid: number;
  /** Raw stat captured with the fd sighting; parsed by the parent afterwards. */
  procStat?: string;
}

export interface LinuxPeerScanMetrics {
  totalPids: number;
  scannedPids: number;
  scannedFds: number;
  fdAccessDenied: number;
  maxPidFds: number;
  maxPidMs: number;
}

export interface LinuxPeerScanWorkerResult {
  outcome: LinuxPeerScanOutcome;
  holdersByNeedle: Record<string, LinuxPeerScanHolderSnapshot[]>;
  metrics: LinuxPeerScanMetrics;
  workMs: number;
}

export type LinuxPeerScanWorkerMessage =
  | { type: 'progress' }
  | { type: 'result'; result: LinuxPeerScanWorkerResult };

/** Shared slots let a delayed parent distinguish a queued result from a stuck scan. */
export const LINUX_PEER_SCAN_SHARED_STATE = 0;
export const LINUX_PEER_SCAN_SHARED_TOTAL_PIDS = 1;
export const LINUX_PEER_SCAN_SHARED_SCANNED_PIDS = 2;
export const LINUX_PEER_SCAN_SHARED_SCANNED_FDS = 3;
export const LINUX_PEER_SCAN_SHARED_FD_ACCESS_DENIED = 4;
export const LINUX_PEER_SCAN_SHARED_MAX_PID_FDS = 5;
export const LINUX_PEER_SCAN_SHARED_MAX_PID_MICROS = 6;
export const LINUX_PEER_SCAN_SHARED_WORK_MICROS = 7;
export const LINUX_PEER_SCAN_SHARED_SLOTS = 8;

export function linuxPeerScanWorker(): void {
  const { parentPort, workerData } = process.getBuiltinModule('node:worker_threads');
  const { readdirSync, readFileSync, readlinkSync } = process.getBuiltinModule('node:fs');
  const { join } = process.getBuiltinModule('node:path');
  const { performance } = process.getBuiltinModule('node:perf_hooks');
  const input = workerData as {
    procRoot: string;
    needles: string[];
    budgetMs: number;
    reportProgress: boolean;
    shared: SharedArrayBuffer;
  };
  const shared = new Int32Array(input.shared);
  const started = performance.now();
  const needles = new Set(input.needles);
  const holdersByNeedle: Record<string, LinuxPeerScanHolderSnapshot[]> = Object.create(null) as Record<string, LinuxPeerScanHolderSnapshot[]>;
  for (const needle of needles) holdersByNeedle[needle] = [];
  let totalPids = 0;
  let scannedPids = 0;
  let scannedFds = 0;
  let fdAccessDenied = 0;
  let maxPidFds = 0;
  let maxPidMs = 0;
  let currentPidStarted = started;
  let currentPidActive = false;
  let currentPidDenied = false;

  const publish = (): void => {
    Atomics.store(shared, 2, scannedPids);
    Atomics.store(shared, 3, scannedFds);
    Atomics.store(shared, 4, fdAccessDenied);
    Atomics.store(shared, 5, maxPidFds);
    Atomics.store(shared, 6, Math.round(maxPidMs * 1_000));
    Atomics.store(shared, 7, Math.round((performance.now() - started) * 1_000));
  };
  const finishPid = (): void => {
    if (!currentPidActive) return;
    currentPidActive = false;
    maxPidMs = Math.max(maxPidMs, performance.now() - currentPidStarted);
    publish();
  };
  const finish = (outcome: LinuxPeerScanOutcome): void => {
    const result: LinuxPeerScanWorkerResult = {
      outcome,
      holdersByNeedle: outcome === 'completed' ? holdersByNeedle : Object.create(null) as Record<string, LinuxPeerScanHolderSnapshot[]>,
      metrics: { totalPids, scannedPids, scannedFds, fdAccessDenied, maxPidFds, maxPidMs },
      workMs: performance.now() - started,
    };
    publish();
    // Publish completion BEFORE the result message. If the parent's event loop
    // is congested, its watchdog can see this flag and must not convert an
    // already-completed, in-budget scan into a timeout while the message waits.
    Atomics.store(shared, 0, outcome === 'completed' ? 1 : 2);
    parentPort?.postMessage({ type: 'result', result });
  };

  try {
    let entries: string[];
    try {
      entries = readdirSync(input.procRoot);
    } catch {
      finish('scan_failed');
      return;
    }
    totalPids = 0;
    for (const entry of entries) if (/^\d+$/.test(entry)) totalPids += 1;
    Atomics.store(shared, 1, totalPids);

    let sinceCheck = 0;
    const withinBudget = (force = false): boolean => {
      if (!force && ++sinceCheck < 64) return true;
      sinceCheck = 0;
      publish();
      return performance.now() - started <= input.budgetMs;
    };
    if (input.budgetMs <= 0) {
      finish('budget_exceeded');
      return;
    }

    for (const entry of entries) {
      if (!withinBudget(true)) {
        finishPid();
        finish('budget_exceeded');
        return;
      }
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      scannedPids += 1;
      Atomics.store(shared, 2, scannedPids);
      currentPidStarted = performance.now();
      currentPidActive = true;
      currentPidDenied = false;
      let fds: string[];
      try {
        fds = readdirSync(join(input.procRoot, entry, 'fd'));
      } catch (error) {
        const code = (error as { code?: string } | undefined)?.code;
        if (code === 'EACCES' || code === 'EPERM') {
          fdAccessDenied += 1;
          currentPidDenied = true;
        }
        finishPid();
        if (input.reportProgress) parentPort?.postMessage({ type: 'progress' });
        continue;
      }
      maxPidFds = Math.max(maxPidFds, fds.length);
      Atomics.store(shared, 5, maxPidFds);
      let matched: Set<string> | undefined;
      for (const fd of fds) {
        if (!withinBudget()) {
          finishPid();
          finish('budget_exceeded');
          return;
        }
        scannedFds += 1;
        Atomics.store(shared, 3, scannedFds);
        let link = '';
        try {
          link = readlinkSync(join(input.procRoot, entry, 'fd', fd));
        } catch (error) {
          const code = (error as { code?: string } | undefined)?.code;
          if ((code === 'EACCES' || code === 'EPERM') && !currentPidDenied) {
            fdAccessDenied += 1;
            currentPidDenied = true;
            Atomics.store(shared, 4, fdAccessDenied);
          }
          continue; // raced away or denied; neither can prove unique ownership
        }
        if (!needles.has(link) || matched?.has(link)) continue;
        (matched ??= new Set()).add(link);
        // Distinct needles each need bytes captured at their own fd sighting;
        // sharing one read across needles could mix identities across pid reuse.
        let procStat: string | undefined;
        try { procStat = readFileSync(join(input.procRoot, entry, 'stat'), 'utf8'); } catch { procStat = undefined; }
        holdersByNeedle[link].push({ pid, procStat });
      }
      finishPid();
      if (input.reportProgress) parentPort?.postMessage({ type: 'progress' });
    }
    // A short final slice can cross the deadline without hitting another check.
    if (performance.now() - started > input.budgetMs) {
      finish('budget_exceeded');
      return;
    }
    finish('completed');
  } catch {
    // Never serialize exception text: filesystem errors can contain proc paths.
    finish('scan_failed');
  }
}

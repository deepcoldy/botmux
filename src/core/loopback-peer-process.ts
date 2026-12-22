import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';

import {
  darwinReadProcessStartIdentity,
  darwinRunPeerSocketScanPass,
  type DarwinPeerScanBatchTarget,
  type DarwinPeerScanOutcome,
} from '../utils/darwin-libproc.js';
import { procStatStartTimeDigits } from '../utils/proc-stat.js';
import { isLoopbackPeer } from '../utils/loopback-peers.js';
import { logger } from '../utils/logger.js';
import {
  LINUX_PEER_SCAN_SHARED_FD_ACCESS_DENIED,
  LINUX_PEER_SCAN_SHARED_MAX_PID_FDS,
  LINUX_PEER_SCAN_SHARED_MAX_PID_MICROS,
  LINUX_PEER_SCAN_SHARED_SCANNED_FDS,
  LINUX_PEER_SCAN_SHARED_SCANNED_PIDS,
  LINUX_PEER_SCAN_SHARED_SLOTS,
  LINUX_PEER_SCAN_SHARED_STATE,
  LINUX_PEER_SCAN_SHARED_TOTAL_PIDS,
  LINUX_PEER_SCAN_SHARED_WORK_MICROS,
  linuxPeerScanWorker,
  type LinuxPeerScanMetrics,
  type LinuxPeerScanOutcome,
  type LinuxPeerScanWorkerMessage,
  type LinuxPeerScanWorkerResult,
} from './loopback-peer-scan-worker.js';

const TCP_ESTABLISHED_STATE = '01';

export interface ProcessIdentity {
  pid: number;
  procStart: string;
}

export type LoopbackPeerResolution =
  | { ok: true; peer: ProcessIdentity }
  | { ok: false; reason: 'platform_unsupported' | 'not_loopback' | 'socket_unavailable' | 'peer_unresolved' };

export function usesDarwinLibproc(procRoot: string): boolean {
  return procRoot === '/proc' && process.platform === 'darwin';
}

export function supportsKernelProcessInspection(procRoot: string): boolean {
  return procRoot !== '/proc' || process.platform === 'linux' || process.platform === 'darwin';
}

export function readProcStart(pid: number, procRoot: string): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  if (usesDarwinLibproc(procRoot)) {
    return darwinReadProcessStartIdentity(pid);
  }
  try {
    return procStatStartTimeDigits(readFileSync(join(procRoot, String(pid), 'stat'), 'utf8'));
  } catch {
    return undefined;
  }
}

function peerSocketInodes(
  procRoot: string,
  clientPort: number,
  serverPort: number,
): { inodes: Set<string>; elapsedMs: number; rowsParsed: number } | undefined {
  const started = performance.now();
  const out = new Set<string>();
  let tableRead = false;
  let rowsParsed = 0;
  const clientPortHex = `:${clientPort.toString(16).toUpperCase().padStart(4, '0')}`;
  const serverPortHex = `:${serverPort.toString(16).toUpperCase().padStart(4, '0')}`;
  for (const relative of ['net/tcp', 'net/tcp6']) {
    let text: string;
    try {
      text = readFileSync(join(procRoot, relative), 'utf8');
      tableRead = true;
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      // Almost every row on a busy host is unrelated. Reject it before trim /
      // split allocates an array for every column; this is a prefilter only,
      // so the parsed port/state checks below remain authoritative.
      if (!line.includes(clientPortHex) || !line.includes(serverPortHex)) continue;
      rowsParsed += 1;
      const fields = line.trim().split(/\s+/);
      if (fields.length < 10 || fields[3] !== TCP_ESTABLISHED_STATE) continue;
      const localPort = Number.parseInt(fields[1]?.split(':').at(-1) ?? '', 16);
      const remotePort = Number.parseInt(fields[2]?.split(':').at(-1) ?? '', 16);
      if (localPort !== clientPort || remotePort !== serverPort) continue;
      if (/^\d+$/.test(fields[9])) out.add(fields[9]);
    }
  }
  return tableRead ? { inodes: out, elapsedMs: performance.now() - started, rowsParsed } : undefined;
}

/**
 * Socket-holder scan over the whole host, worker-isolated and shared.
 *
 * Mapping a socket inode to its process means reading every process's fd
 * table: on a busy multi-user host that is ~2k processes and ~100k fds, a few
 * hundred milliseconds of synchronous syscalls (much more on slower hosts).
 * Done in one go it froze the daemon's event loop for that long on every
 * execution-identity request, so health checks, card updates and outbound
 * requests (the platform credential grant among them) all stalled behind it.
 *
 * The scan still has to cover the whole host: the peer must be the ONLY holder
 * of the socket (an fd passed to or inherited by another process makes the
 * caller ambiguous), and a registered background job may sit outside every
 * session's process tree. Linux runs that same full-host walk on a worker
 * thread, so daemon event-loop congestion is not charged as scan work; the
 * constructor-failure fallback yields every {@link PEER_SCAN_SLICE_MS}. Both
 * paths
 *  - serve every request queued when a pass starts from that one pass
 *    (a later request waits for the next pass, which re-reads every table);
 *  - fail closed past {@link PEER_SCAN_BUDGET_MS}.
 */
export const PEER_SCAN_SLICE_MS = 4;
/** Bounded work allowance for multi-million-fd hosts; still well inside the
 * identity route's 40s client deadline. Expiry always refuses the request. */
export const PEER_SCAN_BUDGET_MS = 15_000;

interface PeerScanJob {
  needle: string;
  tcpTableMs: number;
  tcpRowsParsed: number;
  /** Start time read at the moment the fd was seen (undefined: unreadable). */
  holders: Array<{ pid: number; procStart: string | undefined }>;
  resolve: (result: PeerScanBatchResult) => void;
}

interface PeerScanBatchResult {
  outcome: LinuxPeerScanOutcome;
  holders: PeerScanJob['holders'];
  /** 扫描 `/proc/<pid>/fd` 时因 EACCES/EPERM 无法读取的进程数（典型如 setuid-root bwrap）。 */
  fdAccessDenied: number;
}

interface PeerScanQueue { jobs: PeerScanJob[]; running: boolean }
const peerScanQueues = new Map<string, PeerScanQueue>();

/** @internal test seam: backend/slice/budget overrides (production uses the defaults). */
export interface PeerScanTuning {
  sliceMs?: number;
  budgetMs?: number;
  onYield?: (progress?: { scannedPids: number }) => void;
  /** Deterministic procfs race/failure injection for tests. */
  beforePass?: () => void;
  /** Delay a real worker result until after its watchdog in race tests. */
  resultDelayMs?: number;
  /** Exercise the constructor-failure fallback without weakening production. */
  backend?: 'worker' | 'inline';
}

const yieldToEventLoop = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

interface PeerScanPassResult {
  outcome: LinuxPeerScanOutcome;
  holdersByNeedle: LinuxPeerScanWorkerResult['holdersByNeedle'];
  metrics: LinuxPeerScanMetrics;
  backend: 'worker' | 'inline';
  elapsedMs: number;
  workMs: number;
  yieldWaitMs: number;
  yields: number;
}

const emptyScanMetrics = (): LinuxPeerScanMetrics => ({
  totalPids: 0, scannedPids: 0, scannedFds: 0, fdAccessDenied: 0, maxPidFds: 0, maxPidMs: 0,
});

function readSharedScanMetrics(shared: Int32Array): LinuxPeerScanMetrics {
  return {
    totalPids: Atomics.load(shared, LINUX_PEER_SCAN_SHARED_TOTAL_PIDS),
    scannedPids: Atomics.load(shared, LINUX_PEER_SCAN_SHARED_SCANNED_PIDS),
    scannedFds: Atomics.load(shared, LINUX_PEER_SCAN_SHARED_SCANNED_FDS),
    fdAccessDenied: Atomics.load(shared, LINUX_PEER_SCAN_SHARED_FD_ACCESS_DENIED),
    maxPidFds: Atomics.load(shared, LINUX_PEER_SCAN_SHARED_MAX_PID_FDS),
    maxPidMs: Atomics.load(shared, LINUX_PEER_SCAN_SHARED_MAX_PID_MICROS) / 1_000,
  };
}

async function runPeerScanPassInline(
  procRoot: string,
  jobs: PeerScanJob[],
  tuning: PeerScanTuning,
): Promise<PeerScanPassResult> {
  const sliceMs = tuning.sliceMs ?? PEER_SCAN_SLICE_MS;
  const budgetMs = tuning.budgetMs ?? PEER_SCAN_BUDGET_MS;
  const started = performance.now();
  let workStarted: number | undefined = started;
  let workMs = 0;
  let yieldWaitMs = 0;
  let yields = 0;
  const metrics = emptyScanMetrics();
  const needles = new Set(jobs.map(job => job.needle));
  const holdersByNeedle: LinuxPeerScanWorkerResult['holdersByNeedle'] = Object.create(null) as LinuxPeerScanWorkerResult['holdersByNeedle'];
  for (const needle of needles) holdersByNeedle[needle] = [];
  const finish = (outcome: LinuxPeerScanOutcome): PeerScanPassResult => {
    const now = performance.now();
    if (workStarted !== undefined) {
      workMs += now - workStarted;
      workStarted = undefined;
    }
    return {
      outcome,
      holdersByNeedle: outcome === 'completed' ? holdersByNeedle : Object.create(null) as LinuxPeerScanWorkerResult['holdersByNeedle'],
      metrics, backend: 'inline', elapsedMs: now - started, workMs, yieldWaitMs, yields,
    };
  };

  let entries: string[];
  try { entries = readdirSync(procRoot).filter(entry => /^\d+$/.test(entry)); } catch { return finish('scan_failed'); }
  metrics.totalPids = entries.length;
  if (budgetMs <= 0) return finish('budget_exceeded');
  let sliceStart = performance.now();
  let sinceCheck = 0;
  let currentPidStarted = started;
  let currentPidActive = false;
  let currentPidDenied = false;
  const finishPid = (): void => {
    if (!currentPidActive) return;
    currentPidActive = false;
    metrics.maxPidMs = Math.max(metrics.maxPidMs, performance.now() - currentPidStarted);
  };
  /** Yield once the current slice is used up; false when the budget is gone.
   *  Checked per fd as well as per process: one process can hold tens of
   *  thousands of fds (seen: 73k), a few hundred ms on its own. */
  const keepGoing = async (): Promise<boolean> => {
    if (++sinceCheck < 64 && sliceMs > 0) return true;
    sinceCheck = 0;
    if (performance.now() - sliceStart < sliceMs) return true;
    workMs += performance.now() - (workStarted ?? performance.now());
    tuning.onYield?.({ scannedPids: metrics.scannedPids });
    yields += 1;
    const waitStarted = performance.now();
    await yieldToEventLoop();
    const resumed = performance.now();
    yieldWaitMs += resumed - waitStarted;
    workStarted = resumed;
    if (resumed - started > budgetMs) return false;
    sliceStart = resumed;
    return true;
  };
  for (const entry of entries) {
    if (!await keepGoing()) { finishPid(); return finish('budget_exceeded'); }
    const pid = Number(entry);
    metrics.scannedPids += 1;
    currentPidStarted = performance.now();
    currentPidActive = true;
    currentPidDenied = false;
    const fdDir = join(procRoot, entry, 'fd');
    let fds: string[];
    try {
      fds = readdirSync(fdDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EACCES' || code === 'EPERM') metrics.fdAccessDenied += 1;
      finishPid();
      continue;
    }
    metrics.maxPidFds = Math.max(metrics.maxPidFds, fds.length);
    let matched: Set<string> | undefined;
    for (const fd of fds) {
      if (!await keepGoing()) { finishPid(); return finish('budget_exceeded'); }
      metrics.scannedFds += 1;
      let link = '';
      try {
        link = readlinkSync(`${fdDir}/${fd}`);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if ((code === 'EACCES' || code === 'EPERM') && !currentPidDenied) {
          metrics.fdAccessDenied += 1;
          currentPidDenied = true;
        }
        continue; /* raced away or denied */
      }
      if (!needles.has(link) || matched?.has(link)) continue;
      (matched ??= new Set()).add(link);
      // Capture the identity bytes with the fd sighting. Parsing them later is
      // pure CPU; re-reading stat at pass end would admit a recycled pid.
      let procStat: string | undefined;
      try { procStat = readFileSync(join(procRoot, entry, 'stat'), 'utf8'); } catch { procStat = undefined; }
      holdersByNeedle[link].push({ pid, procStat });
    }
    finishPid();
  }
  return finish('completed');
}

async function runPeerScanPassWorker(
  procRoot: string,
  jobs: PeerScanJob[],
  tuning: PeerScanTuning,
): Promise<PeerScanPassResult> {
  const started = performance.now();
  const budgetMs = tuning.budgetMs ?? PEER_SCAN_BUDGET_MS;
  let worker: Worker;
  let shared: Int32Array;
  try {
    shared = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * LINUX_PEER_SCAN_SHARED_SLOTS));
    // tsx's keepNames transform annotates nested closures with `__name`; the
    // serialized worker intentionally has no module closure, so supply its
    // no-op runtime shim explicitly. Plain tsc/Bun output never needs it.
    worker = new Worker(`const __name = (fn) => fn;\n(${linuxPeerScanWorker.toString()})()`, {
      eval: true,
      workerData: {
        procRoot,
        needles: [...new Set(jobs.map(job => job.needle))],
        budgetMs,
        reportProgress: tuning.onYield !== undefined,
        shared: shared.buffer,
      },
    });
  } catch {
    // No scan has started, so a fresh full-host inline pass is safe. Runtime
    // errors after construction instead fail closed below.
    return runPeerScanPassInline(procRoot, jobs, tuning);
  }

  return new Promise<PeerScanPassResult>(resolve => {
    let settled = false;
    let watchdog: NodeJS.Timeout | undefined;
    let resultTimer: NodeJS.Timeout | undefined;
    let pendingResult: LinuxPeerScanWorkerResult | undefined;
    const finish = (
      outcome: LinuxPeerScanOutcome,
      result?: LinuxPeerScanWorkerResult,
    ): void => {
      if (settled) return;
      settled = true;
      if (watchdog) clearTimeout(watchdog);
      if (resultTimer) clearTimeout(resultTimer);
      void worker.terminate();
      const now = performance.now();
      const metrics = result?.metrics ?? readSharedScanMetrics(shared);
      resolve({
        outcome,
        holdersByNeedle: outcome === 'completed' && result
          ? result.holdersByNeedle : Object.create(null) as LinuxPeerScanWorkerResult['holdersByNeedle'],
        metrics,
        backend: 'worker',
        elapsedMs: now - started,
        workMs: result?.workMs ?? Atomics.load(shared, LINUX_PEER_SCAN_SHARED_WORK_MICROS) / 1_000,
        yieldWaitMs: 0,
        yields: 0,
      });
    };
    worker.on('message', (message: LinuxPeerScanWorkerMessage) => {
      if (settled) return;
      if (message.type === 'progress') {
        try { tuning.onYield?.({ scannedPids: Atomics.load(shared, LINUX_PEER_SCAN_SHARED_SCANNED_PIDS) }); } catch { finish('scan_failed'); }
        return;
      }
      if (tuning.resultDelayMs !== undefined) {
        pendingResult = message.result;
        resultTimer = setTimeout(() => finish(pendingResult!.outcome, pendingResult), tuning.resultDelayMs);
        return;
      }
      finish(message.result.outcome, message.result);
    });
    // Error text never reaches logs: filesystem exceptions may embed paths.
    worker.once('error', () => finish('scan_failed'));
    worker.once('exit', () => { if (!pendingResult) finish('scan_failed'); });
    if (Number.isFinite(budgetMs)) {
      watchdog = setTimeout(() => {
        // A worker finishes its own monotonic budget check independently of the
        // daemon loop. If its result is only waiting in a congested message
        // queue, let that message arrive instead of manufacturing a timeout.
        if (Atomics.load(shared, LINUX_PEER_SCAN_SHARED_STATE) !== 0) return;
        finish('budget_exceeded');
      }, Math.max(0, budgetMs));
      watchdog.unref();
    }
  });
}

async function runPeerScanPass(
  procRoot: string,
  jobs: PeerScanJob[],
  tuning: PeerScanTuning,
): Promise<PeerScanPassResult> {
  tuning.beforePass?.();
  return tuning.backend === 'inline'
    ? runPeerScanPassInline(procRoot, jobs, tuning)
    : runPeerScanPassWorker(procRoot, jobs, tuning);
}

function scanSocketHolders(
  procRoot: string,
  inode: string,
  tcpTableMs: number,
  tcpRowsParsed: number,
  tuning: PeerScanTuning,
): Promise<PeerScanBatchResult> {
  let queue = peerScanQueues.get(procRoot);
  if (!queue) { queue = { jobs: [], running: false }; peerScanQueues.set(procRoot, queue); }
  const q = queue;
  const done = new Promise<PeerScanBatchResult>(resolve => {
    q.jobs.push({ needle: `socket:[${inode}]`, tcpTableMs, tcpRowsParsed, holders: [], resolve });
  });
  if (!q.running) {
    q.running = true;
    void (async () => {
      try {
        // A pass runs with the tuning of whichever request started it; requests
        // coalesced into that pass share it. Production callers never pass
        // scanTuning, so it only differs via the internal test seam.
        while (q.jobs.length > 0) {
          const jobs = q.jobs.splice(0);
          let passResult: PeerScanPassResult;
          try {
            passResult = await runPeerScanPass(procRoot, jobs, tuning);
          } catch {
            passResult = {
              outcome: 'scan_failed', holdersByNeedle: Object.create(null) as LinuxPeerScanWorkerResult['holdersByNeedle'],
              metrics: emptyScanMetrics(), backend: tuning.backend ?? 'worker',
              elapsedMs: 0, workMs: 0, yieldWaitMs: 0, yields: 0,
            };
          }
          // One log line per batch, with numeric-only diagnostics: no proc
          // paths, command lines, tokens, socket inodes, or session text.
          if (passResult.outcome !== 'completed') {
            const budget = tuning.budgetMs ?? PEER_SCAN_BUDGET_MS;
            const rounded = (value: number): number => Math.round(value);
            logger.warn(passResult.outcome === 'budget_exceeded'
              ? `[current-actor] socket owner scan exceeded ${budget}ms; refusing ${jobs.length} request(s)`
              : `[current-actor] socket owner scan failed while reading procfs; refusing ${jobs.length} request(s)`, {
              backend: passResult.backend,
              elapsedMs: rounded(passResult.elapsedMs),
              workMs: rounded(passResult.workMs),
              yieldWaitMs: rounded(passResult.yieldWaitMs),
              yields: passResult.yields,
              dispatchMs: rounded(Math.max(0, passResult.elapsedMs - passResult.workMs - passResult.yieldWaitMs)),
              totalPids: passResult.metrics.totalPids,
              scannedPids: passResult.metrics.scannedPids,
              scannedFds: passResult.metrics.scannedFds,
              fdAccessDenied: passResult.metrics.fdAccessDenied,
              maxPidFds: passResult.metrics.maxPidFds,
              maxPidMs: rounded(passResult.metrics.maxPidMs),
              tcpTableMs: rounded(jobs.reduce((sum, job) => sum + job.tcpTableMs, 0)),
              tcpRowsParsed: jobs.reduce((sum, job) => sum + job.tcpRowsParsed, 0),
              queuedJobs: jobs.length,
            });
          }
          for (const job of jobs) {
            const snapshots = passResult.outcome === 'completed'
              ? passResult.holdersByNeedle[job.needle] ?? [] : [];
            job.holders = snapshots.map(holder => ({
              pid: holder.pid,
              procStart: Number.isSafeInteger(holder.pid) && holder.pid > 1 && holder.procStat !== undefined
                ? procStatStartTimeDigits(holder.procStat) : undefined,
            }));
            job.resolve({
              outcome: passResult.outcome,
              holders: passResult.outcome === 'completed' ? job.holders : [],
              fdAccessDenied: passResult.metrics.fdAccessDenied,
            });
          }
        }
      } finally {
        q.running = false;
        if (q.jobs.length === 0) peerScanQueues.delete(procRoot);
      }
    })();
  }
  return done;
}

interface DarwinQueuedPeerScanOutcome {
  resolution: LoopbackPeerResolution;
  detail?: string;
}

interface DarwinQueuedPeerScanJob {
  target: DarwinPeerScanBatchTarget;
  resolve: (result: DarwinQueuedPeerScanOutcome) => void;
}

const darwinPeerScanQueue: { jobs: DarwinQueuedPeerScanJob[]; running: boolean } = {
  jobs: [],
  running: false,
};

async function scanDarwinSocketPeer(
  clientPort: number,
  serverPort: number,
  tuning: PeerScanTuning,
  onRefusal?: (detail: string) => void,
): Promise<LoopbackPeerResolution> {
  const done = new Promise<DarwinQueuedPeerScanOutcome>((resolve) => {
    darwinPeerScanQueue.jobs.push({
      target: {
        clientPort,
        serverPort,
        pcbs: new Set<bigint>(),
        holdersByPid: new Map(),
      },
      resolve,
    });
  });
  if (!darwinPeerScanQueue.running) {
    darwinPeerScanQueue.running = true;
    void (async () => {
      try {
        while (darwinPeerScanQueue.jobs.length > 0) {
          const jobs = darwinPeerScanQueue.jobs.splice(0);
          let outcome: DarwinPeerScanOutcome = 'scan_failed';
          try {
            outcome = await darwinRunPeerSocketScanPass(
              jobs.map(job => job.target),
              {
                sliceMs: tuning.sliceMs ?? PEER_SCAN_SLICE_MS,
                budgetMs: tuning.budgetMs ?? PEER_SCAN_BUDGET_MS,
                onYield: tuning.onYield,
                yieldToEventLoop,
              },
            );
          } catch {
            outcome = 'scan_failed';
          }
          if (outcome !== 'completed') {
            const budget = tuning.budgetMs ?? PEER_SCAN_BUDGET_MS;
            logger.warn(outcome === 'budget_exceeded'
              ? `[current-actor] socket owner scan exceeded ${budget}ms; refusing ${jobs.length} request(s)`
              : `[current-actor] socket owner scan failed while reading darwin libproc; refusing ${jobs.length} request(s)`);
          }
          for (const job of jobs) {
            if (outcome !== 'completed') {
              job.resolve({
                resolution: { ok: false, reason: 'peer_unresolved' },
                detail: outcome === 'budget_exceeded' ? 'scan_budget_exceeded' : 'darwin_libproc_scan_failed',
              });
              continue;
            }
            if (job.target.pcbs.size !== 1) {
              job.resolve({
                resolution: { ok: false, reason: 'peer_unresolved' },
                detail: job.target.pcbs.size === 0
                  ? 'socket_pcb_not_found'
                  : `ambiguous_socket_pcbs(${job.target.pcbs.size})`,
              });
              continue;
            }
            const holders = [...job.target.holdersByPid.values()];
            const [holder] = holders;
            // Fail closed on multiple holders, unreadable birth identity,
            // duplicate fds, or any kernel-shared fileglob (`fg_count > 1`,
            // `PROC_FP_SHARED`), since XNU hides exact `fg_count` and cross-UID
            // holders return `EPERM`.
            if (holders.length !== 1 || !holder?.procStart || holder.shared || holder.fdCount !== 1) {
              job.resolve({
                resolution: { ok: false, reason: 'peer_unresolved' },
                detail: holders.length === 0 ? 'no_socket_holder'
                  : holders.length > 1 ? `multiple_socket_holders(${holders.length})`
                  : !holder?.procStart ? `holder_proc_start_unreadable(pid=${holder.pid})`
                  : holder.shared ? `shared_socket_fileglob(pid=${holder.pid})`
                  : `duplicate_socket_fds(pid=${holder.pid},count=${holder.fdCount})`,
              });
              continue;
            }
            job.resolve({ resolution: { ok: true, peer: { pid: holder.pid, procStart: holder.procStart } } });
          }
        }
      } finally {
        darwinPeerScanQueue.running = false;
      }
    })();
  }
  const settled = await done;
  if (!settled.resolution.ok) onRefusal?.(settled.detail ?? settled.resolution.reason);
  return settled.resolution;
}

/** Resolve the process that owns the client half of one live loopback TCP request. */
export async function resolveLoopbackPeerProcesses(input: {
  remoteAddress?: string;
  remotePort?: number;
  localPort?: number;
  procRoot?: string;
  /** 仅用于服务端诊断日志，报告解析失败的具体原因，不改变返回值契约。 */
  onRefusal?: (detail: string) => void;
  /** @internal test seam */
  scanTuning?: PeerScanTuning;
}): Promise<LoopbackPeerResolution> {
  const procRoot = input.procRoot ?? '/proc';
  const refuse = (
    reason: Extract<LoopbackPeerResolution, { ok: false }>['reason'],
    detail?: string,
  ): LoopbackPeerResolution => {
    input.onRefusal?.(detail ?? reason);
    return { ok: false, reason };
  };
  // First ring: the peer address must be local (default loopback set, plus
  // BOTMUX_LOOPBACK_PEERS for hosts whose kernel reports a same-machine peer
  // as a LAN IP). This is NOT the trust boundary by itself: a remote peer can
  // never produce a client-side row in THIS host's /proc/net/tcp or libproc
  // socket table, so the socket → fd → process lineage resolution below still
  // pins the peer to a local process. Relaxing the address ring only stops a
  // local peer with a non-standard reported address from failing before that.
  if (!isLoopbackPeer(input.remoteAddress)) return refuse('not_loopback');
  if (!supportsKernelProcessInspection(procRoot)) {
    return refuse('platform_unsupported');
  }
  if (!Number.isSafeInteger(input.remotePort) || !input.remotePort
    || !Number.isSafeInteger(input.localPort) || !input.localPort) {
    return refuse('socket_unavailable');
  }
  if (usesDarwinLibproc(procRoot)) {
    return scanDarwinSocketPeer(input.remotePort, input.localPort, input.scanTuning ?? {}, input.onRefusal);
  }
  const tcp = peerSocketInodes(procRoot, input.remotePort, input.localPort);
  if (!tcp) return refuse('peer_unresolved', 'proc_net_tcp_unreadable');
  const { inodes } = tcp;
  if (inodes.size !== 1) {
    return refuse(
      'peer_unresolved',
      inodes.size === 0 ? 'socket_inode_not_found' : `ambiguous_socket_inodes(${inodes.size})`,
    );
  }
  const inode = [...inodes][0];
  const scan = await scanSocketHolders(procRoot, inode, tcp.elapsedMs, tcp.rowsParsed, input.scanTuning ?? {});
  if (scan.outcome !== 'completed') {
    return refuse(
      'peer_unresolved',
      scan.outcome === 'budget_exceeded' ? 'scan_budget_exceeded' : 'proc_scan_failed',
    );
  }
  // Exactly one holder, whose start time can be read: anything else is ambiguous.
  const [holder] = scan.holders;
  if (scan.holders.length === 0) {
    return refuse(
      'peer_unresolved',
      scan.fdAccessDenied > 0
        ? `no_socket_holder(fd_eacces=${scan.fdAccessDenied})`
        : 'no_socket_holder',
    );
  }
  if (scan.holders.length !== 1) {
    return refuse('peer_unresolved', `multiple_socket_holders(${scan.holders.length})`);
  }
  if (!holder?.procStart) {
    return refuse('peer_unresolved', `holder_proc_start_unreadable(pid=${holder.pid})`);
  }
  return { ok: true, peer: { pid: holder.pid, procStart: holder.procStart } };
}

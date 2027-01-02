/**
 * Top processes for the overload card, and ending one of them.
 *
 * Runs on a host that is already in trouble, so every step is bounded and
 * best-effort: a slow or failed step costs the card some detail, never the alert.
 *
 * One hazard shapes the reads. `/proc/<pid>/cmdline` needs the target's mmap
 * lock, which a process stuck in reclaim can hold for minutes; a synchronous read
 * would freeze the daemon with it. Only `stat` (lock-free) is read for the whole
 * table; the rest is read off the event loop, for the few candidates, with a timeout.
 * A timeout does not free the libuv thread behind the read, so the number of reads
 * in flight is capped too: the pool has 4 threads, and the daemon's own file and DNS
 * work needs some of them.
 */
import { readlinkSync } from 'node:fs';
import { readFile, readlink, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '../config.js';
import { readSessionRowFromDisk } from '../services/session-store.js';
import { listOnlineDaemons } from '../utils/daemon-discovery.js';
import { logger } from '../utils/logger.js';
import { pidNotProvablyGone } from '../utils/process-alive.js';
import { isLinuxZombie, readProcessStartIdentity } from '../utils/process-identity.js';
import { readFleetStateSnapshot } from './fleet-state-store.js';
import { redactSecrets } from './guest-guard/secret-redaction.js';
import {
  MAX_CARD_PROCESSES,
  type HostReading,
  type OverloadCardProcess,
  type OverloadReason,
  type OverloadRefreshCapture,
} from './host-overload-alert.js';
import { createHostCpuSampler, readOverloadHostReading } from './overload-host-reading.js';
import { processDisplayName, processLockReason, type ProcessFacts, type ProtectionContext } from './overload-process-guard.js';
import { botmuxHome } from './plugins/paths.js';
import { readPluginSupervisorState } from './plugins/supervisor-store.js';
import { attributeProcessSessions } from './resource-monitor/attribution.js';
import { readCliPidMarkersAsync } from './resource-monitor/cli-markers.js';
import { readDarwinCommandLine, readDarwinProcessStartToken, readDarwinProcessTable } from './resource-monitor/darwin.js';
import { sampleProcfsAsync } from './resource-monitor/procfs.js';

/** One process, in the same shape on Linux and macOS. */
export interface HostProcess {
  pid: number;
  ppid: number;
  startToken: string;
  comm: string;
  state: string;
  rssBytes: number;
  /** Percent of one core; undefined when only one sample was taken. */
  cpuPct?: number;
  kernelThread?: boolean;
  /** Known up front on macOS, read per candidate on Linux. */
  uid?: number;
  executable?: string;
}

/** Everything that touches the host, so the decisions around it are testable. */
export interface OverloadProcessDeps {
  platform: NodeJS.Platform;
  /** `windowMs` 0 ⇒ one sweep, no CPU%. */
  readTable(windowMs: number): Promise<HostProcess[]>;
  readFacts(proc: HostProcess): Promise<ProcessFacts>;
  /** Throws when a botmux registry exists but cannot be read. */
  protection(table: readonly HostProcess[]): ProtectionContext;
  /** Display label per pid, only where ownership is certain. Stops once aborted. */
  owners(pids: readonly number[], table: readonly HostProcess[], signal: AbortSignal): Promise<Map<number, string>>;
  readStartToken(pid: number): string | undefined;
  /** Async alternative for platforms whose birth token otherwise needs sync ps. */
  readStartTokenAsync?(pid: number): Promise<string | undefined>;
  /** Exited, or a zombie that only waits to be reaped. */
  isGone(pid: number): boolean;
  signal(pid: number, signal: NodeJS.Signals): void;
  sleep(ms: number): Promise<void>;
  now(): number;
}

const CPU_WINDOW_MS = 700;
const CAPTURE_TIMEOUT_MS = 4_000;
const OWNER_TIMEOUT_MS = 1_500;
const FACT_TIMEOUT_MS = 500;
const TABLE_TIMEOUT_MS = 3_000;
const EXIT_GRACE_MS = 3_000;
const EXIT_POLL_MS = 200;
/** Same wording as the guard's own fail-closed label. */
export const UNVERIFIED = '无法核实身份';

const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

async function withTimeout<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Wrap a read that can hang for minutes: each call gives up after `timeoutMs`, and
 * at most `max` reads are ever outstanding, hung ones included.
 */
export function createBoundedRead<T, I = number>(read: (input: I) => Promise<T>, max: number, timeoutMs: number): (input: I) => Promise<T | undefined> {
  let inFlight = 0;
  return async (input) => {
    const attempt = async (): Promise<T | undefined> => {
      for (let waited = 0; inFlight >= max; waited += 25) {
        if (waited >= timeoutMs) return undefined;
        await sleep(25);
      }
      inFlight++;
      try { return await read(input); } catch { return undefined; } finally { inFlight--; }
    };
    return withTimeout<T | undefined>(attempt(), timeoutMs, undefined);
  };
}

// ─── Host access ────────────────────────────────────────────────────────────

/** `USER_HZ`, fixed at 100 on every Linux architecture Node and Bun support. */
const CLK_TCK = 100;

async function readLinuxTable(windowMs: number): Promise<HostProcess[]> {
  const sweep = async () => {
    const sample = await sampleProcfsAsync(Date.now(), { pssRoots: [], processDetail: true });
    if (!sample.supported) throw new Error('procfs unavailable');
    return sample;
  };
  const before = windowMs > 0 ? await sweep() : undefined;
  if (before) await sleep(windowMs);
  const after = await sweep();
  const previous = new Map(before?.processes.map(p => [p.pid, p]));
  const sweepStart = before?.processes[0]?.detail?.readAtMs;
  return after.processes.map(p => {
    const prev = previous.get(p.pid);
    // A pid that is new, or changed hands, earned all its ticks inside the window.
    const base = prev && prev.startTicks === p.startTicks ? prev : undefined;
    // Each process has its own window: a busy event loop stretches the two sweeps
    // by different amounts, which a host-wide window would turn into phantom CPU.
    const from = base?.detail?.readAtMs ?? sweepStart;
    const elapsedMs = from === undefined || !p.detail ? 0 : p.detail.readAtMs - from;
    return {
      pid: p.pid,
      ppid: p.ppid,
      startToken: String(p.startTicks ?? ''),
      comm: p.detail?.comm ?? '',
      state: p.detail?.state ?? '',
      kernelThread: p.detail?.kernelThread,
      rssBytes: p.rssBytes,
      ...(elapsedMs > 0 ? { cpuPct: (Math.max(0, p.cpuTicks - (base?.cpuTicks ?? 0)) / CLK_TCK / (elapsedMs / 1000)) * 100 } : {}),
    };
  });
}

async function readDarwinTable(): Promise<HostProcess[]> {
  const rows = await readDarwinProcessTable(TABLE_TIMEOUT_MS);
  return rows.map(({ lstart, executable, ...row }) => ({
    ...row,
    startToken: lstart,
    comm: executable.split('/').pop() ?? '',
    executable,
  }));
}

interface LinuxFactRequest {
  pid: number;
  kind: 'argv' | 'executable' | 'uid';
}

/** One shared budget for every procfs fact read: two stuck operations still leave
 * two libuv workers for the daemon. A timed-out read keeps its slot until the
 * underlying Promise settles, so repeated refreshes cannot accumulate behind it. */
const readLinuxFact = createBoundedRead(async ({ pid, kind }: LinuxFactRequest): Promise<string[] | string | number> => {
  if (kind === 'argv') return (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0').filter(Boolean);
  if (kind === 'executable') return readlink(`/proc/${pid}/exe`);
  return stat(`/proc/${pid}`).then(s => s.uid);
}, 2, FACT_TIMEOUT_MS);

async function readLinuxFacts(proc: HostProcess): Promise<ProcessFacts> {
  const [argvValue, executableValue, uidValue] = await Promise.all([
    readLinuxFact({ pid: proc.pid, kind: 'argv' }),
    readLinuxFact({ pid: proc.pid, kind: 'executable' }),
    readLinuxFact({ pid: proc.pid, kind: 'uid' }),
  ]);
  const argv = Array.isArray(argvValue) ? argvValue : undefined;
  const executable = typeof executableValue === 'string' ? executableValue : undefined;
  const uid = typeof uidValue === 'number' ? uidValue : undefined;
  return { pid: proc.pid, comm: proc.comm, kernelThread: proc.kernelThread, argv, executable, uid };
}

async function readDarwinFacts(proc: HostProcess): Promise<ProcessFacts> {
  const commandLine = await readDarwinCommandLine(proc.pid, FACT_TIMEOUT_MS);
  // ps flattens argv. Splitting on spaces is only ever matched against fixed
  // markers and the tool allowlist, never displayed.
  return { pid: proc.pid, comm: proc.comm, executable: proc.executable, uid: proc.uid, argv: commandLine?.split(/\s+/) };
}

/** `roots` and every process below them. */
function withDescendants(roots: Iterable<number>, table: readonly HostProcess[]): Set<number> {
  const children = new Map<number, number[]>();
  for (const p of table) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p.pid]);
  const out = new Set<number>();
  const stack = [...roots].filter(pid => pid > 1);
  while (stack.length) {
    const pid = stack.pop()!;
    if (out.has(pid)) continue;
    out.add(pid);
    stack.push(...(children.get(pid) ?? []));
  }
  return out;
}

export function ancestorPids(pid: number, table: readonly HostProcess[]): Set<number> {
  const parent = new Map(table.map(p => [p.pid, p.ppid]));
  const out = new Set<number>();
  for (let at = parent.get(pid); at !== undefined && at > 0 && !out.has(at); at = parent.get(at)) out.add(at);
  return out;
}

/**
 * Throws when /proc belongs to another PID namespace. Every pid read from it would
 * then name a different process for kill(2), and no check on the /proc side could
 * tell.
 */
export function assertProcShowsOwnPids(selfLink: string, pid = process.pid): void {
  if (selfLink !== String(pid)) throw new Error('/proc belongs to another PID namespace');
}

function readProtection(table: readonly HostProcess[]): ProtectionContext {
  if (process.platform === 'linux') assertProcShowsOwnPids(readlinkSync('/proc/self'));
  const fleet = readFleetStateSnapshot(join(botmuxHome(), 'fleet-state.json'));
  if (fleet.kind === 'unreadable') throw new Error('fleet state unreadable');
  const plugins = readPluginSupervisorState();
  const daemons = listOnlineDaemons(undefined, { includeUnresponsive: true });
  const live = (pids: Array<number | undefined>) => pids.filter((pid): pid is number => pid !== undefined && pid > 1);
  return {
    selfPid: process.pid,
    selfUid: process.getuid?.(),
    ancestors: ancestorPids(process.pid, table),
    fleetPids: new Set(live([
      fleet.state?.supervisorPid, ...(fleet.state?.procs ?? []).map(p => p.pid), ...daemons.map(d => d.pid),
    ])),
    pluginPids: withDescendants(live([plugins?.supervisorPid, ...(plugins?.procs ?? []).map(p => p.pid)]), table),
  };
}

const firstChars = (text: string, n: number) => [...text.replace(/\s+/g, ' ').trim()].slice(0, n).join('');

async function readOwners(pids: readonly number[], table: readonly HostProcess[], signal: AbortSignal): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  const daemons = listOnlineDaemons(undefined, { includeUnresponsive: true });
  const botName = (d: (typeof daemons)[number]) => firstChars(d.botName || '未命名 Bot', 20);
  for (const d of daemons) if (d.pid && pids.includes(d.pid)) out.set(d.pid, botName(d));

  // A marker without a birth stamp may belong to a recycled pid.
  const markers = new Map([...await readCliPidMarkersAsync(config.session.dataDir)].filter(([, m]) => m.procStart));
  const sessionOf = attributeProcessSessions({
    processes: table.map(p => ({ pid: p.pid, ppid: p.ppid, rssBytes: 0, cpuTicks: 0, startTicks: p.startToken })),
    sessions: [...new Set([...markers.values()].map(m => m.sessionId))].map(sessionId => ({ sessionId, larkAppId: '' })),
    cliMarkers: markers,
  });
  const labels = new Map<string, string>();
  for (const pid of pids) {
    const sessionId = sessionOf.get(pid);
    if (!sessionId) continue;
    // The marker does not say which bot owns the session; ask each bot's store,
    // yielding in between because every read opens a database.
    for (const d of labels.has(sessionId) ? [] : daemons) {
      if (signal.aborted) return out;
      const row = readSessionRowFromDisk(sessionId, d.larkAppId);
      await new Promise<void>(resolve => { setImmediate(resolve); });
      if (!row) continue;
      // Titles are often the user's first message, so they get the same scrub as replies.
      const title = firstChars(redactSecrets(row.title ?? ''), 20);
      labels.set(sessionId, title ? `${botName(d)} · ${title}` : botName(d));
      break;
    }
    const label = labels.get(sessionId);
    if (label) out.set(pid, label);
  }
  return out;
}

const collapse = (value: string | undefined) => value?.trim().replace(/\s+/g, ' ') || undefined;

function liveStartToken(deps: OverloadProcessDeps, pid: number): Promise<string | undefined> {
  return deps.readStartTokenAsync?.(pid) ?? Promise.resolve(deps.readStartToken(pid));
}

export const hostProcessDeps: OverloadProcessDeps = {
  platform: process.platform,
  readTable: windowMs => {
    if (process.platform === 'linux') return readLinuxTable(windowMs);
    if (process.platform === 'darwin') return readDarwinTable();
    return Promise.reject(new Error(`unsupported platform: ${process.platform}`));
  },
  readFacts: proc => (process.platform === 'darwin' ? readDarwinFacts(proc) : readLinuxFacts(proc)),
  protection: readProtection,
  owners: readOwners,
  readStartToken: pid => collapse(readProcessStartIdentity(pid)),
  ...(process.platform === 'darwin'
    ? { readStartTokenAsync: (pid: number) => readDarwinProcessStartToken(pid, FACT_TIMEOUT_MS) }
    : {}),
  isGone: pid => !pidNotProvablyGone(pid) || isLinuxZombie(pid),
  signal: (pid, signal) => { process.kill(pid, signal); },
  sleep,
  now: Date.now,
};

// ─── Top processes ──────────────────────────────────────────────────────────

/**
 * Pick the processes that explain the alert. Load and CPU triggers rank by CPU,
 * counting a D-state task as 60% of a core: it burns no CPU but holds a slot in
 * the load average. Memory and swap triggers rank by resident size. When both
 * kinds fired the two rankings alternate, so neither culprit is crowded out.
 */
export function rankOverloadProcesses(
  table: readonly HostProcess[],
  reasons: readonly OverloadReason[],
  limit = MAX_CARD_PROCESSES,
): HostProcess[] {
  const live = table.filter(p => p.pid > 1 && !p.kernelThread && !/^[ZXx]/.test(p.state) && p.startToken !== '');
  const busy = (p: HostProcess) => (p.cpuPct ?? 0) + (p.state === 'D' ? 60 : p.state === 'R' ? 10 : 0);
  const byLoad = live.filter(p => busy(p) >= 1)
    .sort((a, b) => busy(b) - busy(a) || b.rssBytes - a.rssBytes || a.pid - b.pid);
  const byMemory = live.filter(p => p.rssBytes > 0)
    .sort((a, b) => b.rssBytes - a.rssBytes || busy(b) - busy(a) || a.pid - b.pid);

  const memory = reasons.includes('memory') || reasons.includes('swap');
  const load = reasons.includes('load') || reasons.includes('cpu') || !memory;
  const rankings = [...(load ? [byLoad] : []), ...(memory ? [byMemory] : [])];
  const picked = new Set<HostProcess>();
  for (let i = 0; i < live.length && picked.size < limit; i++) {
    for (const ranking of rankings) if (ranking[i] && picked.size < limit) picked.add(ranking[i]);
  }
  return [...picked];
}

async function captureTopProcesses(reasons: readonly OverloadReason[], deps: OverloadProcessDeps): Promise<OverloadCardProcess[]> {
  const table = await deps.readTable(CPU_WINDOW_MS);
  const top = rankOverloadProcesses(table, reasons);
  let context: ProtectionContext | undefined;
  try { context = deps.protection(table); } catch (err) {
    logger.warn(`[overload] process protection list unreadable, no kill buttons: ${err instanceof Error ? err.message : String(err)}`);
  }
  const ownerLookup = new AbortController();
  const [facts, owners] = await Promise.all([
    Promise.all(top.map(p => deps.readFacts(p))),
    withTimeout(
      deps.owners(top.map(p => p.pid), table, ownerLookup.signal).catch(() => new Map<number, string>()),
      OWNER_TIMEOUT_MS,
      new Map<number, string>(),
    ).finally(() => ownerLookup.abort()),
  ]);
  const startTokens = await Promise.all(top.map(p => liveStartToken(deps, p.pid)));
  return top.flatMap((p, i) => {
    // The facts were read after the table: make sure they describe the same process.
    if (startTokens[i] !== p.startToken) return [];
    const lock = context ? processLockReason(facts[i], context, deps.platform) : UNVERIFIED;
    const owner = owners.get(p.pid);
    return [{
      pid: p.pid,
      startToken: p.startToken,
      name: processDisplayName(facts[i]),
      ...(p.cpuPct === undefined ? {} : { cpuPct: p.cpuPct }),
      memMB: p.rssBytes / 1024 ** 2,
      ...(p.state ? { state: p.state } : {}),
      ...(owner ? { owner } : {}),
      ...(lock ? { lock } : {}),
    }];
  });
}

/** Best-effort and never rejects: null when the sample failed or took too long,
 *  which the card must not present as "no heavy processes". */
export async function sampleOverloadProcesses(
  reasons: readonly OverloadReason[],
  deps: OverloadProcessDeps = hostProcessDeps,
): Promise<OverloadCardProcess[] | null> {
  const work = captureTopProcesses(reasons, deps).catch(err => {
    logger.warn(`[overload] top-process sample failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  });
  return withTimeout<OverloadCardProcess[] | null>(work, CAPTURE_TIMEOUT_MS, null);
}

let overloadCaptureOrder = 0;

/** A fresh reading and process list for rebuilding a card that is already out.
 *  Sequence is assigned at capture START; wall time is display-only. */
export async function captureOverloadRefresh(
  reasons: readonly OverloadReason[],
  deps: OverloadProcessDeps = hostProcessDeps,
  readReading?: () => HostReading,
): Promise<OverloadRefreshCapture> {
  const order = ++overloadCaptureOrder;
  const at = Date.now();
  const hostCpu = createHostCpuSampler();
  hostCpu();
  const topProcs = await sampleOverloadProcesses(reasons, deps);
  let reading: HostReading | undefined;
  try {
    reading = readReading?.() ?? { ...readOverloadHostReading({ includeMemoryPsi: true }), cpuPct: hostCpu() };
  } catch (err) {
    logger.warn(`[overload] refresh reading failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { reading, topProcs, at, order };
}

// ─── Ending a process ───────────────────────────────────────────────────────

export type EndProcessResult =
  | { status: 'ended' | 'already_exited' | 'reused' }
  | { status: 'still_running'; state?: string }
  | { status: 'changed'; name: string }
  | { status: 'refused'; lock: string }
  | { status: 'failed'; error: string };

/**
 * SIGTERM one exact process and report what happened to it. Never escalates to
 * SIGKILL: a process that ignores the request is reported, and the owner decides.
 *
 * Everything the card claimed is checked again on live data, and the birth
 * identity once more after those reads. Node has no pidfd, so the window between
 * that last check and the signal cannot be closed, only kept to one statement.
 * `name` is what the owner confirmed: exec keeps the pid and the start token, so
 * only the name shows that a shell has since become another program.
 */
export async function endOverloadProcess(
  target: { pid: number; startToken: string; name?: string },
  deps: OverloadProcessDeps = hostProcessDeps,
): Promise<EndProcessResult> {
  const { pid, startToken } = target;
  if (!Number.isSafeInteger(pid) || pid <= 1 || !startToken) return { status: 'refused', lock: UNVERIFIED };
  /** undefined ⇒ still the process on the card. */
  const identityProblem = async (): Promise<EndProcessResult | undefined> => {
    if (deps.isGone(pid)) return { status: 'already_exited' };
    let live: string | undefined;
    try { live = await liveStartToken(deps, pid); } catch { return { status: 'refused', lock: UNVERIFIED }; }
    if (live === startToken) return undefined;
    return live ? { status: 'reused' } : { status: 'refused', lock: UNVERIFIED };
  };

  const before = await identityProblem();
  if (before) return before;
  let lock: string | undefined;
  let name: string | undefined;
  try {
    const table = await withTimeout(deps.readTable(0), TABLE_TIMEOUT_MS, undefined);
    const proc = table?.find(p => p.pid === pid);
    if (!table || !proc) return await identityProblem() ?? { status: 'refused', lock: UNVERIFIED };
    const facts = await deps.readFacts(proc);
    lock = processLockReason(facts, deps.protection(table), deps.platform);
    name = processDisplayName(facts);
  } catch {
    lock = UNVERIFIED;
  }
  if (lock) return { status: 'refused', lock };

  if (target.name !== undefined && name !== undefined && name !== target.name) return { status: 'changed', name };
  const after = await identityProblem();
  if (after) return after;
  try {
    deps.signal(pid, 'SIGTERM');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') return { status: 'already_exited' };
    return { status: 'failed', error: code === 'EPERM' ? '没有权限结束该进程' : (code ?? '发送信号失败') };
  }

  const deadline = deps.now() + EXIT_GRACE_MS;
  while (deps.now() < deadline) {
    await deps.sleep(EXIT_POLL_MS);
    // Liveness only: avoid another birth-token probe per poll. A pid reused this
    // quickly is caught by the table below.
    if (deps.isGone(pid)) return { status: 'ended' };
  }
  const table = await withTimeout(deps.readTable(0).catch(() => undefined), TABLE_TIMEOUT_MS, undefined);
  const last = table?.find(p => p.pid === pid);
  // macOS zombies are only visible here; they have exited all the same.
  if (table && (!last || last.startToken !== startToken || last.state.startsWith('Z'))) return { status: 'ended' };
  return { status: 'still_running', ...(last?.state ? { state: last.state } : {}) };
}

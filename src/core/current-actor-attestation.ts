import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { CURRENT_ACTOR_SCHEMA, normalizeActorEmail, type CurrentActorDocument } from '../cli/current-actor.js';
import { resolveVerifiedUserIdentity } from '../im/lark/identity-cache.js';
import {
  collectProcfsSessionLineageStartTimes,
  collectSessionLineagePids,
} from './preview-port-owner.js';
import type { DaemonSession } from './types.js';
import { larkToolIdentityEnabled } from './lark-tool-binding.js';
import { isWebhookCredentialTurn } from './workflow-event-turn.js';
import type { CliExecutionMode } from './cli-execution-mode.js';
import { parseScheduledTurnId } from './scheduled-turn-provenance.js';
import {
  darwinReadLiveProcessBsdInfo,
  darwinReadProcessArgsAndEnv,
  darwinReadProcessPath,
  darwinReadProcessStartIdentity,
  darwinRunPeerSocketScanPass,
  type DarwinPeerScanBatchTarget,
  type DarwinPeerScanOutcome,
} from '../utils/darwin-libproc.js';
import {
  PROC_STAT_STARTTIME_INDEX,
  procStatFieldsAfterComm,
  procStatStartTimeDigits,
} from '../utils/proc-stat.js';
import { isLoopbackPeer } from '../utils/loopback-peers.js';
import { logger } from '../utils/logger.js';

const TCP_ESTABLISHED_STATE = '01';

export interface ProcessIdentity {
  pid: number;
  procStart: string;
}

export type LoopbackPeerResolution =
  | { ok: true; peer: ProcessIdentity }
  | { ok: false; reason: 'platform_unsupported' | 'not_loopback' | 'socket_unavailable' | 'peer_unresolved' };

function usesDarwinLibproc(procRoot: string): boolean {
  return procRoot === '/proc' && process.platform === 'darwin';
}

function supportsKernelProcessInspection(procRoot: string): boolean {
  return procRoot !== '/proc' || process.platform === 'linux' || process.platform === 'darwin';
}

function readProcStart(pid: number, procRoot: string): string | undefined {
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

const SNAPSHOT_MAX_ATTEMPTS = 5;

export function snapshotProcessIdentities(
  cliPid: number,
  procRoot = '/proc',
): string[] | undefined {
  if (!supportsKernelProcessInspection(procRoot)) return undefined;
  if (!Number.isSafeInteger(cliPid) || cliPid <= 1) return undefined;
  // Enumeration and birth reads are one all-or-nothing operation. Immediate
  // rescans absorb genuine in-session races (e.g. a Darwin descendant exiting
  // between parent enumeration and birth read, or chained reparenting) without
  // accepting a partial tree.
  const darwinMode = usesDarwinLibproc(procRoot);
  for (let attempt = 0; attempt < SNAPSHOT_MAX_ATTEMPTS; attempt++) {
    if (!darwinMode) {
      // On procfs, ppid and starttime come from the same `/proc/<pid>/stat` read,
      // eliminating the second-read race on short-lived descendants.
      const startTimes = collectProcfsSessionLineageStartTimes(procRoot, [cliPid], { strict: true });
      if (!startTimes || startTimes.size === 0 || !startTimes.has(cliPid)) continue;
      return [...startTimes.entries()].map(([pid, raw]) => `${pid}:${raw}`).sort();
    }
    const lineage = collectSessionLineagePids(procRoot, [cliPid], { strict: true });
    if (!lineage || lineage.size === 0) continue;
    const identities: string[] = [];
    let complete = true;
    for (const pid of lineage) {
      const raw = readProcStart(pid, procRoot);
      if (!raw) { complete = false; break; }
      identities.push(`${pid}:${raw}`);
    }
    if (complete && identities.length > 0) return identities.sort();
  }
  return undefined;
}

/** Only admit processes proven to belong to an ordinary turn. Taking every
 * live PID here would reclassify an earlier webhook's work as machine Git. */
export function snapshotPreDispatchGitProcesses(
  ds: DaemonSession, previous: ReadonlySet<string>, procRoot = '/proc',
): ReadonlySet<string> {
  const origin = ds.managedTurnOrigin;
  const attestation = ds.localProcessAttestation;
  if (!origin?.turnId || !origin.capability || !origin.preexistingProcessIdentities?.length
    || isWebhookCredentialTurn(origin.turnId) || isWebhookCredentialTurn(origin.identityTurnId ?? origin.turnId)
    || (procRoot === '/proc' && process.platform !== 'linux') || ds.session.status !== 'active'
    || !ds.worker || ds.worker.killed || ds.worker.connected === false || !attestation
    || attestation.workerGeneration !== ds.workerGeneration) return previous;
  const roots = [
    [attestation.cliPid, attestation.cliProcStart],
    [attestation.enginePid, attestation.engineProcStart],
  ] as const;
  const trustedRootPids = new Set<number>();
  for (const [pid, start] of roots) {
    if (pid === undefined && start === undefined) continue;
    if (pid === undefined || !start || readProcStart(pid, procRoot) !== start) return previous;
    trustedRootPids.add(pid);
  }
  if (!trustedRootPids.size) return previous;
  const live = collectProcfsSessionLineageStartTimes(procRoot, [...trustedRootPids], { strict: true });
  if (!live || !roots.every(([pid, start]) => pid === undefined || live.get(pid) === start)) return previous;
  const preexistingProcessIdentities = new Set(origin.preexistingProcessIdentities);
  const codexCli = (ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId) === 'codex';
  const ordinary = new Set<string>();
  for (const [pid, procStart] of live) {
    if (trustedRootPids.has(pid)) continue;
    const identity = `${pid}:${procStart}`;
    if (previous.has(identity) || (peerBelongsToCurrentTurn({
      peer: { pid, procStart }, trustedRootPids, procRoot, preexistingProcessIdentities, codexCli,
    }) && readProcStart(pid, procRoot) === procStart)) ordinary.add(identity);
  }
  return ordinary;
}

function peerSocketInodes(procRoot: string, clientPort: number, serverPort: number): Set<string> | undefined {
  const out = new Set<string>();
  let tableRead = false;
  for (const relative of ['net/tcp', 'net/tcp6']) {
    let text: string;
    try {
      text = readFileSync(join(procRoot, relative), 'utf8');
      tableRead = true;
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 10 || fields[3] !== TCP_ESTABLISHED_STATE) continue;
      const localPort = Number.parseInt(fields[1]?.split(':').at(-1) ?? '', 16);
      const remotePort = Number.parseInt(fields[2]?.split(':').at(-1) ?? '', 16);
      if (localPort !== clientPort || remotePort !== serverPort) continue;
      if (/^\d+$/.test(fields[9])) out.add(fields[9]);
    }
  }
  return tableRead ? out : undefined;
}

/**
 * Socket-holder scan over the whole host, time-sliced and shared.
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
 * session's process tree. So instead of narrowing it, the scan
 *  - yields to the event loop every {@link PEER_SCAN_SLICE_MS} of work;
 *  - serves every request queued when a pass starts from that one pass
 *    (a later request waits for the next pass, which re-reads every table);
 *  - fails closed past {@link PEER_SCAN_BUDGET_MS}.
 */
export const PEER_SCAN_SLICE_MS = 4;
export const PEER_SCAN_BUDGET_MS = 5_000;

interface PeerScanJob {
  needle: string;
  /** Start time read at the moment the fd was seen (undefined: unreadable). */
  holders: Array<{ pid: number; procStart: string | undefined }>;
  resolve: (holders: PeerScanJob['holders'] | undefined) => void;
}

interface PeerScanQueue { jobs: PeerScanJob[]; running: boolean }
const peerScanQueues = new Map<string, PeerScanQueue>();

/** @internal test seam: slice/budget overrides (production uses the defaults). */
export interface PeerScanTuning { sliceMs?: number; budgetMs?: number; onYield?: () => void }

const yieldToEventLoop = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

type PeerScanOutcome = 'completed' | 'budget_exceeded' | 'scan_failed';

async function runPeerScanPass(procRoot: string, jobs: PeerScanJob[], tuning: PeerScanTuning): Promise<PeerScanOutcome> {
  const sliceMs = tuning.sliceMs ?? PEER_SCAN_SLICE_MS;
  const budgetMs = tuning.budgetMs ?? PEER_SCAN_BUDGET_MS;
  let entries: string[];
  try { entries = readdirSync(procRoot); } catch { return 'scan_failed'; }
  const byNeedle = new Map<string, PeerScanJob[]>();
  for (const job of jobs) {
    const list = byNeedle.get(job.needle);
    if (list) list.push(job); else byNeedle.set(job.needle, [job]);
  }
  const started = Date.now();
  let sliceStart = started;
  let sinceCheck = 0;
  /** Yield once the current slice is used up; false when the budget is gone.
   *  Checked per fd as well as per process: one process can hold tens of
   *  thousands of fds (seen: 73k), a few hundred ms on its own. */
  const keepGoing = async (): Promise<boolean> => {
    if (++sinceCheck < 64 && sliceMs > 0) return true;
    sinceCheck = 0;
    if (Date.now() - sliceStart < sliceMs) return true;
    tuning.onYield?.();
    await yieldToEventLoop();
    if (Date.now() - started > budgetMs) return false;
    sliceStart = Date.now();
    return true;
  };
  for (const entry of entries) {
    if (!await keepGoing()) return 'budget_exceeded';
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    // One listing per process is a single syscall batch (~50ms for the 73k-fd
    // outlier above); Bun's Dir.readSync buffers the whole listing too, so a
    // streamed read would not split it further.
    let fds: string[];
    try { fds = readdirSync(join(procRoot, entry, 'fd')); } catch { continue; }
    let matched: Set<string> | undefined;
    for (const fd of fds) {
      if (!await keepGoing()) return 'budget_exceeded';
      let link: string;
      try { link = readlinkSync(join(procRoot, entry, 'fd', fd)); } catch { continue; /* raced away */ }
      if (!byNeedle.has(link) || matched?.has(link)) continue;
      (matched ??= new Set()).add(link);
      // Pin the identity now: the scan spans many event-loop turns, and a pid
      // read only at the end could already belong to a different process.
      const procStart = readProcStart(pid, procRoot);
      for (const job of byNeedle.get(link)!) job.holders.push({ pid, procStart });
    }
  }
  return 'completed';
}

function scanSocketHolders(procRoot: string, inode: string, tuning: PeerScanTuning): Promise<PeerScanJob['holders'] | undefined> {
  let queue = peerScanQueues.get(procRoot);
  if (!queue) { queue = { jobs: [], running: false }; peerScanQueues.set(procRoot, queue); }
  const q = queue;
  const done = new Promise<PeerScanJob['holders'] | undefined>(resolve => {
    q.jobs.push({ needle: `socket:[${inode}]`, holders: [], resolve });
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
          let outcome: PeerScanOutcome = 'scan_failed';
          try { outcome = await runPeerScanPass(procRoot, jobs, tuning); } catch { outcome = 'scan_failed'; }
          // One log line per batch, with a distinct reason: a procfs read error
          // is not a timeout, and N coalesced jobs must not log N identical lines.
          if (outcome !== 'completed') {
            const budget = tuning.budgetMs ?? PEER_SCAN_BUDGET_MS;
            logger.warn(outcome === 'budget_exceeded'
              ? `[current-actor] socket owner scan exceeded ${budget}ms; refusing ${jobs.length} request(s)`
              : `[current-actor] socket owner scan failed while reading procfs; refusing ${jobs.length} request(s)`);
          }
          for (const job of jobs) job.resolve(outcome === 'completed' ? job.holders : undefined);
        }
      } finally {
        q.running = false;
        if (q.jobs.length === 0) peerScanQueues.delete(procRoot);
      }
    })();
  }
  return done;
}

interface DarwinQueuedPeerScanJob {
  target: DarwinPeerScanBatchTarget;
  resolve: (result: LoopbackPeerResolution) => void;
}

const darwinPeerScanQueue: { jobs: DarwinQueuedPeerScanJob[]; running: boolean } = {
  jobs: [],
  running: false,
};

function scanDarwinSocketPeer(
  clientPort: number,
  serverPort: number,
  tuning: PeerScanTuning,
): Promise<LoopbackPeerResolution> {
  const done = new Promise<LoopbackPeerResolution>((resolve) => {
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
            if (outcome !== 'completed' || job.target.pcbs.size !== 1) {
              job.resolve({ ok: false, reason: 'peer_unresolved' });
              continue;
            }
            const holders = [...job.target.holdersByPid.values()];
            const [holder] = holders;
            // Fail closed on multiple holders, unreadable birth identity,
            // duplicate fds, or any kernel-shared fileglob (`fg_count > 1`,
            // `PROC_FP_SHARED`), since XNU hides exact `fg_count` and cross-UID
            // holders return `EPERM`.
            if (holders.length !== 1 || !holder?.procStart || holder.shared || holder.fdCount !== 1) {
              job.resolve({ ok: false, reason: 'peer_unresolved' });
              continue;
            }
            job.resolve({ ok: true, peer: { pid: holder.pid, procStart: holder.procStart } });
          }
        }
      } finally {
        darwinPeerScanQueue.running = false;
      }
    })();
  }
  return done;
}

/** Resolve the process that owns the client half of one live loopback TCP request. */
export async function resolveLoopbackPeerProcesses(input: {
  remoteAddress?: string;
  remotePort?: number;
  localPort?: number;
  procRoot?: string;
  /** @internal test seam */
  scanTuning?: PeerScanTuning;
}): Promise<LoopbackPeerResolution> {
  const procRoot = input.procRoot ?? '/proc';
  // First ring: the peer address must be local (default loopback set, plus
  // BOTMUX_LOOPBACK_PEERS for hosts whose kernel reports a same-machine peer
  // as a LAN IP). This is NOT the trust boundary by itself: a remote peer can
  // never produce a client-side row in THIS host's /proc/net/tcp or libproc
  // socket table, so the socket → fd → process lineage resolution below still
  // pins the peer to a local process. Relaxing the address ring only stops a
  // local peer with a non-standard reported address from failing before that.
  if (!isLoopbackPeer(input.remoteAddress)) return { ok: false, reason: 'not_loopback' };
  if (!supportsKernelProcessInspection(procRoot)) {
    return { ok: false, reason: 'platform_unsupported' };
  }
  if (!Number.isSafeInteger(input.remotePort) || !input.remotePort
    || !Number.isSafeInteger(input.localPort) || !input.localPort) {
    return { ok: false, reason: 'socket_unavailable' };
  }
  if (usesDarwinLibproc(procRoot)) {
    return scanDarwinSocketPeer(input.remotePort, input.localPort, input.scanTuning ?? {});
  }
  const inodes = peerSocketInodes(procRoot, input.remotePort, input.localPort);
  if (!inodes || inodes.size !== 1) return { ok: false, reason: 'peer_unresolved' };
  const inode = [...inodes][0];
  const holders = await scanSocketHolders(procRoot, inode, input.scanTuning ?? {});
  if (!holders) return { ok: false, reason: 'peer_unresolved' };
  // Exactly one holder, whose start time can be read: anything else is ambiguous.
  const [holder] = holders;
  if (holders.length !== 1 || !holder?.procStart) return { ok: false, reason: 'peer_unresolved' };
  return { ok: true, peer: { pid: holder.pid, procStart: holder.procStart } };
}

function readProcessExePath(pid: number, procRoot: string): string | undefined {
  if (usesDarwinLibproc(procRoot)) {
    return darwinReadProcessPath(pid);
  }
  try {
    return readlinkSync(join(procRoot, String(pid), 'exe'));
  } catch {
    return undefined;
  }
}

function readProcessArgv(pid: number, procRoot: string, strictTrailingNull: boolean): string[] | undefined {
  if (usesDarwinLibproc(procRoot)) {
    return darwinReadProcessArgsAndEnv(pid)?.argv;
  }
  try {
    const cmdline = readFileSync(join(procRoot, String(pid), 'cmdline'), 'utf8');
    if (strictTrailingNull) {
      return cmdline.endsWith('\0') ? cmdline.slice(0, -1).split('\0') : [];
    }
    return cmdline.split('\0');
  } catch {
    return undefined;
  }
}

/** Codex keeps its native tool dispatcher alive across turns. It is part of
 * the attested engine, not an old user command. Never recognize it from argv
 * alone: require a direct attested Codex parent and the release sibling exe. */
function isNativeCodexToolHost(
  pid: number, parent: number, procRoot: string, trustedRootPids: ReadonlySet<number>, codexCli: boolean,
): boolean {
  if (!trustedRootPids.has(parent) && !(codexCli && isNativeCodexProcess(parent, procRoot, trustedRootPids))) return false;
  const parentExe = readProcessExePath(parent, procRoot);
  const hostExe = readProcessExePath(pid, procRoot);
  const argv = readProcessArgv(pid, procRoot, true);
  if (!parentExe || !hostExe || !argv) return false;
  return basename(parentExe) === 'codex'
    && hostExe === join(dirname(parentExe), 'codex-code-mode-host')
    && argv.length === 1 && argv[0].length > 0;
}

/** In a Codex session whose CLI root is a launcher above the native Codex
 * binary, the binary is a pre-existing child of the trusted root and a new tool
 * descends from it. Only a Codex session's root can have that child: under any
 * other CLI a direct child named `codex` is an old tool. A root that is itself
 * the native binary never vouches for a nested codex. The App-mode
 * `codex app-server` engine is excluded: it must be attested by signed state
 * before its tools count. */
function isNativeCodexProcess(
  pid: number, procRoot: string, trustedRootPids: ReadonlySet<number>,
): boolean {
  let parent: number | undefined;
  if (usesDarwinLibproc(procRoot)) {
    parent = darwinReadLiveProcessBsdInfo(pid)?.ppid;
  } else {
    try {
      const fields = procStatFieldsAfterComm(readFileSync(join(procRoot, String(pid), 'stat'), 'utf8'));
      parent = fields ? Number(fields[1]) : undefined;
    } catch {
      return false;
    }
  }
  if (parent === undefined || !trustedRootPids.has(parent)) return false;
  const argv = readProcessArgv(pid, procRoot, false);
  const parentExe = readProcessExePath(parent, procRoot);
  const selfExe = readProcessExePath(pid, procRoot);
  return !!argv && argv.length > 0
    && argv[1] !== 'app-server'
    && !!parentExe && basename(parentExe) !== 'codex'
    && !!selfExe && basename(selfExe) === 'codex';
}

function peerBelongsToCurrentTurn(input: {
  peer: ProcessIdentity;
  trustedRootPids: ReadonlySet<number>;
  procRoot: string;
  preexistingProcessIdentities: ReadonlySet<string>;
  /** When present, prove an older non-native ancestor instead of the live turn. */
  preDispatchGitProcesses?: ReadonlySet<string>;
  /** The session runs the Codex CLI. */
  codexCli: boolean;
  onRefusal?: (reason: string) => void;
}): boolean {
  const stop = (reason: string) => { input.onRefusal?.(`lineage walk stopped: ${reason}`); return false; };
  if (!supportsKernelProcessInspection(input.procRoot)) return stop('platform unsupported');
  const darwinMode = usesDarwinLibproc(input.procRoot);
  let pid = input.peer.pid;
  let hasPriorGitAncestor = false;
  for (let depth = 0; depth < 32 && pid > 1; depth++) {
    if (input.trustedRootPids.has(pid)) return input.preDispatchGitProcesses ? hasPriorGitAncestor : true;
    let parent: number;
    let started: string | undefined;
    let comm: () => string;
    if (darwinMode) {
      const bsd = darwinReadLiveProcessBsdInfo(pid);
      if (!bsd) return stop(`pid ${pid} is unreadable`);
      comm = () => JSON.stringify(bsd.comm);
      parent = bsd.ppid;
      started = darwinReadProcessStartIdentity(pid);
      if (!Number.isSafeInteger(parent) || parent < 0 || !started) {
        return stop(`pid ${pid} comm ${comm()} has an invalid parent or start time`);
      }
    } else {
      try {
        const stat = readFileSync(join(input.procRoot, String(pid), 'stat'), 'utf8');
        comm = () => JSON.stringify(stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')));
        const fields = procStatFieldsAfterComm(stat);
        if (!fields) return stop(`pid ${pid} has an unparseable stat`);
        parent = Number(fields[1]);
        started = fields[PROC_STAT_STARTTIME_INDEX];
        if (!Number.isSafeInteger(parent) || !/^\d+$/.test(started ?? '')) {
          return stop(`pid ${pid} comm ${comm()} has an invalid parent or start time`);
        }
      } catch {
        return stop(`pid ${pid} is unreadable`);
      }
    }
    const processIdentity = `${pid}:${started}`;
    const existedBeforeDispatch = input.preDispatchGitProcesses?.has(processIdentity);
    if (input.preexistingProcessIdentities.has(processIdentity) || existedBeforeDispatch) {
      const nativeHost = isNativeCodexToolHost(pid, parent, input.procRoot, input.trustedRootPids, input.codexCli)
        || (input.codexCli && isNativeCodexProcess(pid, input.procRoot, input.trustedRootPids));
      if (input.preDispatchGitProcesses) {
        // A persistent CLI dispatcher belongs to every turn. Only an older
        // task below it can establish that this Git call predates dispatch.
        if (!nativeHost && existedBeforeDispatch) hasPriorGitAncestor = true;
      } else {
        if (pid === input.peer.pid) return stop(`pid ${pid} comm ${comm()} is the peer itself and was pre-existing`);
        if (!nativeHost) {
          return stop(`pid ${pid} comm ${comm()} was pre-existing and is not ${input.codexCli ? 'a native Codex process under a trusted root' : 'the native Codex tool host (the session does not run the Codex CLI)'}`);
        }
      }
      if (readProcStart(pid, input.procRoot) !== started) return stop(`pid ${pid} comm ${comm()} changed start time`);
    }
    pid = parent;
  }
  return stop(`no trusted root reached, ended at pid ${pid}`);
}

export type CurrentActorDaemonResult =
  | { ok: true; document: CurrentActorDocument }
  | { ok: false; error: 'current_actor_unverified' };

export interface CurrentTurnPeerAttestation {
  ds: DaemonSession;
  turnId: string;
  generation: number;
  dispatchAttempt?: number;
  callerOpenId: string;
  capability: string;
  cliPid?: number;
  cliProcStart?: string;
  enginePid?: number;
  engineProcStart?: string;
  workerPid: number;
  workerProcStart: string;
  expectedScheduledTurnId?: string;
  processIdentities: string[];
}

export type CurrentExecutionPeerAttestation = Omit<CurrentTurnPeerAttestation, 'callerOpenId'> & {
  callerOpenId?: string;
};

export interface CurrentTurnPeerAttestationInput {
  sessionId: string;
  peer: ProcessIdentity;
  findSession: (sessionId: string) => DaemonSession | undefined;
  procRoot?: string;
  expectedScheduledTurnId?: string;
  /** Receives the check that refused the proof; for operator logs only. */
  onRefusal?: (reason: string) => void;
  /** Current-actor only: let the daemon's live ownerless-child tool actor
   * satisfy the human caller requirement without promoting workflow authority. */
  allowScheduledToolActor?: boolean;
  /** 仅 Actor 查询提供当前模式解析；只有 native 才可读取控制人，工具凭据证明保持独立。 */
  scheduledControlActorMode?: (ds: DaemonSession) => CliExecutionMode;
}

/**
 * Prove that one resolved loopback peer belongs to the exact live turn of a
 * session, reading the caller/turn tuple straight from in-memory daemon state.
 * Shared by `/api/current-actor` and the agent authorization routes so the
 * host-session lineage proof (no rotating capability, no channel env) has a
 * single source of truth.
 */
export function attestCurrentExecutionLoopbackPeer(
  input: CurrentTurnPeerAttestationInput,
): CurrentExecutionPeerAttestation | null {
  return attestExecutionPeer(input);
}

/** A separate proof used only to retain ordinary Git for pre-existing tasks. */
export function attestPreDispatchGitPeer(
  input: CurrentTurnPeerAttestationInput,
  preDispatchGitProcesses: ReadonlySet<string>,
): boolean {
  return attestExecutionPeer(input, preDispatchGitProcesses) !== null;
}

function attestExecutionPeer(
  input: CurrentTurnPeerAttestationInput,
  preDispatchGitProcesses?: ReadonlySet<string>,
): CurrentExecutionPeerAttestation | null {
  const procRoot = input.procRoot ?? '/proc';
  const ds = input.findSession(input.sessionId);
  const turnId = ds?.managedTurnOrigin?.turnId;
  const generation = ds?.workerGeneration;
  const dispatchAttempt = ds?.managedTurnOrigin?.dispatchAttempt;
  const attestation = ds?.localProcessAttestation;
  const cliPid = attestation?.cliPid;
  const cliProcStart = attestation?.cliProcStart;
  const enginePid = attestation?.enginePid;
  const engineProcStart = attestation?.engineProcStart;
  const processIdentities = ds?.managedTurnOrigin?.preexistingProcessIdentities;
  const workerPid = ds?.worker?.pid;
  const workerProcStart = workerPid ? readProcStart(workerPid, procRoot) : undefined;
  const callerOpenId = ds?.managedTurnOrigin?.callerOpenId;
  const capability = ds?.managedTurnOrigin?.capability;
  const scheduledCaller = input.expectedScheduledTurnId
    ? ds?.scheduledTurnCallers?.get(input.expectedScheduledTurnId)
    : undefined;
  const scheduledToolActor = input.allowScheduledToolActor && turnId
    ? ds?.scheduledToolActors?.get(turnId)
    : undefined;
  const expectedScheduledToolActor = input.allowScheduledToolActor && input.expectedScheduledTurnId
    ? ds?.scheduledToolActors?.get(input.expectedScheduledTurnId)
    : undefined;
  const scheduledControlActorMode = (() => {
    try { return ds ? input.scheduledControlActorMode?.(ds) : undefined; }
    catch { return undefined; }
  })();
  const scheduledControlActor = scheduledControlActorMode === 'native' && turnId
    ? ds?.scheduledControlActors?.get(turnId) : undefined;
  const expectedScheduledControlActor = scheduledControlActorMode === 'native' && input.expectedScheduledTurnId
    ? ds?.scheduledControlActors?.get(input.expectedScheduledTurnId) : undefined;
  const attestedCallerOpenId = callerOpenId ?? scheduledToolActor?.openId ?? scheduledControlActor?.openId;
  const expectedScheduledCallerOpenId = scheduledCaller?.requestUserOpenId
    ?? expectedScheduledToolActor?.openId ?? expectedScheduledControlActor?.openId;
  const refuse = (reason: string): null => { input.onRefusal?.(reason); return null; };
  if (!ds) return refuse('no session');
  if (preDispatchGitProcesses && (ds.session.sessionId !== input.sessionId || ds.worker?.connected === false)) {
    return refuse('session or worker changed');
  }
  if (ds.session.status !== 'active') return refuse('session not active');
  if (!larkToolIdentityEnabled({ chatId: ds.chatId, apiOnly: ds.initConfig?.apiOnly, headless: ds.session.headless })) return refuse('lark tool identity disabled');
  if (!turnId || generation === undefined) return refuse('no live turn');
  if (!workerPid || !workerProcStart || ds.worker?.killed === true) return refuse('worker not live');
  if (attestation?.workerGeneration !== generation) {
    return refuse(`attestation generation mismatch (attested ${attestation?.workerGeneration}, live ${generation})`);
  }
  if (((cliPid === undefined) !== (cliProcStart === undefined))
    || ((enginePid === undefined) !== (engineProcStart === undefined))
    || (cliPid === undefined && enginePid === undefined)) {
    return refuse('no complete cli or engine attestation');
  }
  if (!processIdentities || processIdentities.length === 0) return refuse('no turn snapshot');
  if (!capability) return refuse('no capability');
  if (dispatchAttempt !== undefined && (!Number.isSafeInteger(dispatchAttempt) || dispatchAttempt <= 0)) {
    return refuse('invalid dispatch attempt');
  }
  if (cliPid !== undefined && readProcStart(cliPid, procRoot) !== cliProcStart) {
    return refuse(`cli pid ${cliPid} start mismatch`);
  }
  if (enginePid !== undefined && readProcStart(enginePid, procRoot) !== engineProcStart) {
    return refuse(`engine pid ${enginePid} start mismatch`);
  }
  if (input.expectedScheduledTurnId
    && (!parseScheduledTurnId(input.expectedScheduledTurnId)
      || turnId !== input.expectedScheduledTurnId
      || !expectedScheduledCallerOpenId
      || expectedScheduledCallerOpenId !== attestedCallerOpenId)) {
    return refuse('scheduled caller mismatch');
  }
  const preexistingProcessIdentities = new Set(processIdentities);
  // The worker reports both roots over its private IPC channel. Binding each
  // PID to its proc start time prevents PID reuse, while the descendant walk
  // keeps a tool process inside this exact live turn instead of trusting uid.
  // RPC tools can start before the viewer CLI exists, so the engine is an
  // independent root rather than a fallback identity claim.
  const trustedRootPids = new Set([
    ...(cliPid !== undefined ? [cliPid] : []),
    ...(enginePid !== undefined ? [enginePid] : []),
  ]);
  const roots = `trusted roots ${[...trustedRootPids].join(',')}`;
  if (!peerBelongsToCurrentTurn({
    peer: input.peer, trustedRootPids, procRoot,
    preexistingProcessIdentities, preDispatchGitProcesses,
    codexCli: (ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId) === 'codex',
    onRefusal: reason => input.onRefusal?.(`${reason}; ${roots}`),
  })) {
    return null;
  }
  if (readProcStart(input.peer.pid, procRoot) !== input.peer.procStart) {
    return refuse(`peer pid ${input.peer.pid} start mismatch; ${roots}`);
  }
  return {
    ds, turnId, generation, callerOpenId: attestedCallerOpenId, capability,
    ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
    workerPid, workerProcStart, cliPid, cliProcStart, enginePid, engineProcStart,
    ...(input.expectedScheduledTurnId
      ? { expectedScheduledTurnId: input.expectedScheduledTurnId }
      : {}),
    processIdentities: [...processIdentities],
  };
}

/** Human identity remains a separate requirement for actor callers. An
 * ownerless schedule child may satisfy it only through its exact-turn,
 * daemon-owned tool-actor entry; that entry is not workflow authority.
 * Machine-triggered executions can otherwise prove lineage without a human. */
export function attestCurrentTurnLoopbackPeer(
  input: CurrentTurnPeerAttestationInput,
): CurrentTurnPeerAttestation | null {
  const proof = attestCurrentExecutionLoopbackPeer(input);
  if (!proof || typeof proof.callerOpenId !== 'string' || !proof.callerOpenId.startsWith('ou_')) return null;
  return { ...proof, callerOpenId: proof.callerOpenId };
}

/** Re-run the peer attestation and confirm the live turn is byte-for-byte the
 *  one an earlier attestation froze, so an await in between cannot smuggle in a
 *  rotated turn, replaced worker, or changed sender. */
export function currentTurnPeerAttestationStable(
  frozen: CurrentExecutionPeerAttestation,
  input: CurrentTurnPeerAttestationInput,
): boolean {
  const again = attestCurrentExecutionLoopbackPeer(input);
  return !!again
    && again.ds === frozen.ds && again.turnId === frozen.turnId
    && again.generation === frozen.generation && again.callerOpenId === frozen.callerOpenId
    && again.dispatchAttempt === frozen.dispatchAttempt
    && again.capability === frozen.capability && again.cliPid === frozen.cliPid
    && again.cliProcStart === frozen.cliProcStart && again.workerPid === frozen.workerPid
    && again.workerProcStart === frozen.workerProcStart
    && again.enginePid === frozen.enginePid
    && again.engineProcStart === frozen.engineProcStart
    && again.expectedScheduledTurnId === frozen.expectedScheduledTurnId
    && JSON.stringify(again.processIdentities) === JSON.stringify(frozen.processIdentities);
}

/** Daemon-owned authorization and identity lookup for the current live turn. */
export async function resolveDaemonCurrentActor(input: {
  sessionId: string;
  peer: ProcessIdentity;
  findSession: (sessionId: string) => DaemonSession | undefined;
  resolveIdentity?: typeof resolveVerifiedUserIdentity;
  procRoot?: string;
  expectedScheduledTurnId?: string;
  scheduledControlActorMode?: CurrentTurnPeerAttestationInput['scheduledControlActorMode'];
}): Promise<CurrentActorDaemonResult> {
  const procRoot = input.procRoot ?? '/proc';
  const attestInput = {
    sessionId: input.sessionId, peer: input.peer,
    findSession: input.findSession, procRoot,
    allowScheduledToolActor: true,
    ...(input.scheduledControlActorMode
      ? { scheduledControlActorMode: input.scheduledControlActorMode }
      : {}),
    ...(input.expectedScheduledTurnId
      ? { expectedScheduledTurnId: input.expectedScheduledTurnId }
      : {}),
  };
  const frozen = attestCurrentTurnLoopbackPeer(attestInput);
  if (!frozen) return { ok: false, error: 'current_actor_unverified' };

  const identity = await (input.resolveIdentity ?? resolveVerifiedUserIdentity)(frozen.ds.larkAppId, frozen.callerOpenId);
  if (!identity || identity.type !== 'user' || identity.openId !== frozen.callerOpenId) {
    return { ok: false, error: 'current_actor_unverified' };
  }
  let email: string;
  try { email = normalizeActorEmail(identity.email); }
  catch { return { ok: false, error: 'current_actor_unverified' }; }

  if (!currentTurnPeerAttestationStable(frozen, attestInput)) {
    return { ok: false, error: 'current_actor_unverified' };
  }

  return {
    ok: true,
    document: {
      schema: CURRENT_ACTOR_SCHEMA,
      status: 'verified',
      actor: { email },
      // Both values are already in scope here and are the daemon's own state,
      // not anything the caller supplied: `ds.chatId` was read a few lines
      // above by the transport check, and `frozen.turnId` is the turn the
      // attestation just re-verified as byte-identical. Publishing them lets a
      // consumer record WHICH conversation and WHICH turn a human act came
      // from — without them, "this actor is verified" is true of every turn and
      // a consumer has no attested way to bind one act to one effect.
      chatId: frozen.ds.chatId,
      turnId: frozen.turnId,
    },
  };
}

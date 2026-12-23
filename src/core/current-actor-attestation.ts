import { readFileSync, readlinkSync } from 'node:fs';
import { OWNER_GUARD } from '../services/constrained-invocation/native-process.js';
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
import { resolveConfiguredBotOwnerActor } from './bot-actor-owner-actor.js';
import type { TriggerUserAuthConfig } from '../services/trigger-user-auth.js';
import {
  darwinReadLiveProcessBsdInfo,
  darwinReadProcessArgsAndEnv,
  darwinReadProcessPath,
  darwinReadProcessStartIdentity,
} from '../utils/darwin-libproc.js';
import {
  PROC_STAT_STARTTIME_INDEX,
  procStatFieldsAfterComm,
} from '../utils/proc-stat.js';
import {
  PEER_SCAN_BUDGET_MS,
  PEER_SCAN_SLICE_MS,
  readProcStart,
  resolveLoopbackPeerProcesses as resolveLoopbackPeerProcessesImpl,
  supportsKernelProcessInspection,
  usesDarwinLibproc,
  type LoopbackPeerResolution,
  type PeerScanTuning,
  type ProcessIdentity,
} from './loopback-peer-process.js';

export {
  PEER_SCAN_BUDGET_MS,
  PEER_SCAN_SLICE_MS,
  type LoopbackPeerResolution,
  type PeerScanTuning,
  type ProcessIdentity,
};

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
  const cli = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId;
  const ordinary = new Set<string>();
  for (const [pid, procStart] of live) {
    if (trustedRootPids.has(pid)) continue;
    const identity = `${pid}:${procStart}`;
    if (previous.has(identity) || (peerBelongsToCurrentTurn({
      peer: { pid, procStart }, trustedRootPids, procRoot, preexistingProcessIdentities, codexCli: cli === 'codex',
      onlyLoopsRunner: cli === 'onlyloops' ? attestation.cliPid : undefined,
    }) && readProcStart(pid, procRoot) === procStart)) ordinary.add(identity);
  }
  return ordinary;
}

/** Resolve the process that owns the client half of one live loopback TCP request. */
export async function resolveLoopbackPeerProcesses(
  input: Parameters<typeof resolveLoopbackPeerProcessesImpl>[0],
): Promise<LoopbackPeerResolution> {
  return resolveLoopbackPeerProcessesImpl(input);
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
  const parent = processParent(pid, procRoot);
  if (parent === undefined || !trustedRootPids.has(parent)) return false;
  const argv = readProcessArgv(pid, procRoot, false);
  const parentExe = readProcessExePath(parent, procRoot);
  const selfExe = readProcessExePath(pid, procRoot);
  return !!argv && argv.length > 0
    && argv[1] !== 'app-server'
    && !!parentExe && basename(parentExe) !== 'codex'
    && !!selfExe && basename(selfExe) === 'codex';
}

function processParent(pid: number, procRoot: string): number | undefined {
  let parent: number | undefined;
  if (usesDarwinLibproc(procRoot)) {
    parent = darwinReadLiveProcessBsdInfo(pid)?.ppid;
  } else {
    try {
      const fields = procStatFieldsAfterComm(readFileSync(join(procRoot, String(pid), 'stat'), 'utf8'));
      parent = fields ? Number(fields[1]) : undefined;
    } catch {
      return undefined;
    }
  }
  return parent;
}

/** Only the runner's own guarded ACP child persists across prompts. Match both
 * edges against the attested launch, including the exact Node executable and
 * native argv. A background shell or MCP server below ACP is never a host. */
function onlyLoopsGuardIdentity(
  pid: number, guard: number, runner: number, root: string, prior: ReadonlySet<string>,
): string | undefined {
  const start = readProcStart(guard, root);
  if (!start || !prior.has(`${guard}:${start}`) || processParent(guard, root) !== runner) return;
  const launch = readProcessArgv(runner, root, true);
  const shell = readProcessArgv(guard, root, true);
  const native = readProcessArgv(pid, root, true);
  if (!launch || !shell || !native || !launch[3] || !launch[5] || !launch[7]
    || launch[2] !== '--onlyloops-bin' || launch[4] !== '--sessions-dir' || launch[6] !== '--node-bin'
    || readProcessExePath(pid, root) !== launch[7]
    || shell[0] !== '/bin/sh' || shell[1] !== '-c' || shell[2] !== OWNER_GUARD || shell[3] !== 'botmux-model-only'
    || shell[4] !== launch[3] || shell[5] !== 'acp' || shell[6] !== '--sessions-dir' || shell[7] !== launch[5]
    || native.length !== shell.length - 3 || !shell.slice(4).every((arg, i) => native[i + 1] === arg)) return;
  return `${guard}:${start}`;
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
  onlyLoopsRunner?: number;
  onRefusal?: (reason: string) => void;
}): boolean {
  const stop = (reason: string) => { input.onRefusal?.(`lineage walk stopped: ${reason}`); return false; };
  if (!supportsKernelProcessInspection(input.procRoot)) return stop('platform unsupported');
  const darwinMode = usesDarwinLibproc(input.procRoot);
  let pid = input.peer.pid;
  let matchedGuard: string | undefined;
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
      const isGuard = matchedGuard === processIdentity && parent === input.onlyLoopsRunner;
      matchedGuard = !isGuard && input.onlyLoopsRunner && pid !== input.peer.pid
        ? onlyLoopsGuardIdentity(pid, parent, input.onlyLoopsRunner, input.procRoot, input.preexistingProcessIdentities)
        : undefined;
      const nativeHost = isGuard || !!matchedGuard || isNativeCodexToolHost(pid, parent, input.procRoot, input.trustedRootPids, input.codexCli)
        || (input.codexCli && isNativeCodexProcess(pid, input.procRoot, input.trustedRootPids));
      if (input.preDispatchGitProcesses) {
        // A persistent CLI dispatcher belongs to every turn. Only an older
        // task below it can establish that this Git call predates dispatch.
        if (!nativeHost && existedBeforeDispatch) hasPriorGitAncestor = true;
      } else {
        // Only traverse the verified native dispatch machinery as an
        // ancestor of a new tool. Neither can itself claim this turn, nor can
        // old tool descendants.
        if (pid === input.peer.pid) return stop(`pid ${pid} comm ${comm()} is the peer itself and was pre-existing`);
        if (!nativeHost) {
          return stop(`pid ${pid} comm ${comm()} was pre-existing and is not ${input.codexCli ? 'a native Codex process under a trusted root' : input.onlyLoopsRunner ? 'the verified OnlyLoops ACP host' : 'the native Codex tool host (the session does not run the Codex CLI)'}`);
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
  botActorOwnerEmail?: string;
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
  /** Current-actor only: opt-in policy reader allowing a bot turn whose caller
   * matched canonical `botActorOwnerBindings` to act as its verified human owner. */
  botActorOwnerPolicy?: (ds: DaemonSession) => Pick<TriggerUserAuthConfig, 'enabled' | 'allowBotActorOwner'> | null | undefined;
  /** Optional live blocked open_ids for the target bot; blocks owner promotion. */
  blockedOpenIds?: (ds: DaemonSession) => readonly string[] | undefined;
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
  const botActorOwner = (() => {
    if (!ds || !input.botActorOwnerPolicy) return undefined;
    try {
      return resolveConfiguredBotOwnerActor({
        policy: input.botActorOwnerPolicy(ds),
        trustedCaller: ds.managedTurnOrigin?.trustedCaller,
        callerOpenId,
        speakers: ds.managedTurnOrigin?.speakers,
        provenanceIncomplete: ds.managedTurnOrigin?.provenanceIncomplete,
        blockedOpenIds: input.blockedOpenIds?.(ds),
      });
    } catch { return undefined; }
  })();
  const attestedCallerOpenId = botActorOwner?.openId ?? callerOpenId ?? scheduledToolActor?.openId ?? scheduledControlActor?.openId;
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
    onlyLoopsRunner: (ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId) === 'onlyloops' ? cliPid : undefined,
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
    ...(botActorOwner ? { botActorOwnerEmail: botActorOwner.email } : {}),
    processIdentities: [...processIdentities],
  };
}

/**
 * Prove only that the socket peer still belongs to this session's attested
 * process tree. Unlike a live-turn proof this needs no turn snapshot or
 * capability, so a tool from a replaced/ended turn can use the session-principal
 * fallback. It never makes an unresolved peer or an unrelated process eligible.
 */
export function attestSessionProcessLoopbackPeer(
  input: Pick<CurrentTurnPeerAttestationInput, 'sessionId' | 'peer' | 'findSession' | 'procRoot' | 'onRefusal'>,
): DaemonSession | null {
  const procRoot = input.procRoot ?? '/proc';
  const ds = input.findSession(input.sessionId);
  const generation = ds?.workerGeneration;
  const attestation = ds?.localProcessAttestation;
  const cliPid = attestation?.cliPid;
  const cliProcStart = attestation?.cliProcStart;
  const enginePid = attestation?.enginePid;
  const engineProcStart = attestation?.engineProcStart;
  const workerPid = ds?.worker?.pid;
  const workerProcStart = workerPid ? readProcStart(workerPid, procRoot) : undefined;
  const refuse = (reason: string): null => { input.onRefusal?.(reason); return null; };
  if (!ds || ds.session.sessionId !== input.sessionId) return refuse('no exact session');
  if (ds.session.status !== 'active') return refuse('session not active');
  if (!larkToolIdentityEnabled({ chatId: ds.chatId, apiOnly: ds.initConfig?.apiOnly, headless: ds.session.headless })) {
    return refuse('lark tool identity disabled');
  }
  if (generation === undefined) return refuse('no worker generation');
  if (!workerPid || !workerProcStart || ds.worker?.killed === true || ds.worker?.connected === false) {
    return refuse('worker not live');
  }
  if (attestation?.workerGeneration !== generation) {
    return refuse(`attestation generation mismatch (attested ${attestation?.workerGeneration}, live ${generation})`);
  }
  if (((cliPid === undefined) !== (cliProcStart === undefined))
    || ((enginePid === undefined) !== (engineProcStart === undefined))
    || (cliPid === undefined && enginePid === undefined)) {
    return refuse('no complete cli or engine attestation');
  }
  if (cliPid !== undefined && readProcStart(cliPid, procRoot) !== cliProcStart) {
    return refuse(`cli pid ${cliPid} start mismatch`);
  }
  if (enginePid !== undefined && readProcStart(enginePid, procRoot) !== engineProcStart) {
    return refuse(`engine pid ${enginePid} start mismatch`);
  }
  const trustedRootPids = new Set([
    ...(cliPid !== undefined ? [cliPid] : []),
    ...(enginePid !== undefined ? [enginePid] : []),
  ]);
  const roots = `trusted roots ${[...trustedRootPids].join(',')}`;
  // No pre-existing-turn snapshot is consulted here: reaching the exact daemon-
  // attested root is sufficient for session membership, never for turn identity.
  if (!peerBelongsToCurrentTurn({
    peer: input.peer, trustedRootPids, procRoot, preexistingProcessIdentities: new Set(), codexCli: false,
    onRefusal: reason => input.onRefusal?.(`${reason}; ${roots}`),
  })) return null;
  if (readProcStart(input.peer.pid, procRoot) !== input.peer.procStart) {
    return refuse(`peer pid ${input.peer.pid} start mismatch; ${roots}`);
  }
  return ds;
}

/** A separate proof used only to retain ordinary Git for pre-existing tasks. */
export function attestPreDispatchGitPeer(
  input: CurrentTurnPeerAttestationInput,
  preDispatchGitProcesses: ReadonlySet<string>,
): boolean {
  return attestCurrentExecutionLoopbackPeer(input, preDispatchGitProcesses) !== null;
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

export interface ExecutionRuntimeIdentity {
  cliPid?: number;
  cliProcStart?: string;
  enginePid?: number;
  engineProcStart?: string;
}

function sameExecutionRuntimeIdentity(left: ExecutionRuntimeIdentity, right: ExecutionRuntimeIdentity): boolean {
  return left.cliPid === right.cliPid && left.cliProcStart === right.cliProcStart
    && left.enginePid === right.enginePid && left.engineProcStart === right.engineProcStart;
}

/** Daemon-reported runtime roots for callers that authenticated with an origin
 * tuple instead of a host socket peer. Incomplete roots grant no runtime-proof
 * fallback: the caller must retain its exact capability fence instead. */
export function captureExecutionRuntimeIdentity(ds: DaemonSession): ExecutionRuntimeIdentity | undefined {
  const attestation = ds.localProcessAttestation;
  if (!attestation || attestation.workerGeneration !== ds.workerGeneration) return undefined;
  const cli = attestation.cliPid !== undefined && !!attestation.cliProcStart;
  const engine = attestation.enginePid !== undefined && !!attestation.engineProcStart;
  // A half-reported root is contradictory evidence, not an engine-only root.
  // Never silently discard it and downgrade to the other, complete root.
  if ((attestation.cliPid !== undefined || attestation.cliProcStart !== undefined) && !cli) return undefined;
  if ((attestation.enginePid !== undefined || attestation.engineProcStart !== undefined) && !engine) return undefined;
  if (!cli && !engine) return undefined;
  return {
    ...(cli ? { cliPid: attestation.cliPid, cliProcStart: attestation.cliProcStart } : {}),
    ...(engine ? { enginePid: attestation.enginePid, engineProcStart: attestation.engineProcStart } : {}),
  };
}

export function executionRuntimeIdentityMatches(
  ds: DaemonSession, frozen: ExecutionRuntimeIdentity,
): boolean {
  const live = captureExecutionRuntimeIdentity(ds);
  if (!live || !sameExecutionRuntimeIdentity(frozen, live)) return false;
  // The daemon's cached fields describe an episode, not current liveness. A
  // tuple-authenticated caller has no host peer to re-walk, so re-read every
  // frozen runtime root and fail closed on exit, PID reuse or unreadable proc.
  return (frozen.cliPid === undefined || readProcStart(frozen.cliPid, '/proc') === frozen.cliProcStart)
    && (frozen.enginePid === undefined || readProcStart(frozen.enginePid, '/proc') === frozen.engineProcStart);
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
    && again.botActorOwnerEmail === frozen.botActorOwnerEmail
    && JSON.stringify(again.processIdentities) === JSON.stringify(frozen.processIdentities);
}

/** Same-execution origin republication rotates only the capability. Keep every
 * process/runtime field from the ordinary stability fence, including the peer's
 * current tree membership, while allowing that one token to differ. */
export function currentExecutionPeerAttestationStableAfterOriginRotation(
  frozen: CurrentExecutionPeerAttestation,
  input: CurrentTurnPeerAttestationInput,
  attest: typeof attestCurrentExecutionLoopbackPeer = attestCurrentExecutionLoopbackPeer,
): boolean {
  const again = attest(input);
  return !!again
    && again.ds === frozen.ds && again.turnId === frozen.turnId
    && again.generation === frozen.generation && again.callerOpenId === frozen.callerOpenId
    && again.dispatchAttempt === frozen.dispatchAttempt
    && sameExecutionRuntimeIdentity(frozen, again)
    && again.workerPid === frozen.workerPid
    && again.workerProcStart === frozen.workerProcStart
    && again.expectedScheduledTurnId === frozen.expectedScheduledTurnId
    && again.botActorOwnerEmail === frozen.botActorOwnerEmail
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
  botActorOwnerPolicy?: CurrentTurnPeerAttestationInput['botActorOwnerPolicy'];
  blockedOpenIds?: CurrentTurnPeerAttestationInput['blockedOpenIds'];
}): Promise<CurrentActorDaemonResult> {
  const procRoot = input.procRoot ?? '/proc';
  const attestInput = {
    sessionId: input.sessionId, peer: input.peer,
    findSession: input.findSession, procRoot,
    allowScheduledToolActor: true,
    ...(input.scheduledControlActorMode
      ? { scheduledControlActorMode: input.scheduledControlActorMode }
      : {}),
    ...(input.botActorOwnerPolicy
      ? { botActorOwnerPolicy: input.botActorOwnerPolicy }
      : {}),
    ...(input.blockedOpenIds
      ? { blockedOpenIds: input.blockedOpenIds }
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
  if (frozen.botActorOwnerEmail && email !== frozen.botActorOwnerEmail) {
    return { ok: false, error: 'current_actor_unverified' };
  }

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

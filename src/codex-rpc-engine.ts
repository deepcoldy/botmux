// Hybrid Codex input engine.
//
// Runs one `codex app-server --listen ws://127.0.0.1:<port>` per session (the
// shared engine) and speaks JSON-RPC to it. The session's tmux pane runs the
// real `codex --remote ws://... resume <threadId>` TUI, so rendering / web
// terminal / idle detection are unchanged. User input is delivered via
// `turn/start` (an acked RPC) instead of a tmux paste — bypassing the terminal
// entirely, which is where codex drops bracketed pastes during its startup /
// settings-churn terminal re-init (see codex-0144 investigation).
//
// Coordination (verified — raw-WS repro + real `codex --remote` TUI): the
// app-server BROADCASTS a thread's turn/item events to EVERY connection that has
// the thread open (engine `thread/start`/`resume` + TUI `resume`), and the real
// TUI renders events for a turn another connection issued. So the engine owns the
// thread (`thread/start`, then the first turn — an empty thread has no rollout so
// the TUI can't resume it, hence the first turn persists the rollout BEFORE the
// TUI attaches), the TUI `resume`s it, and every engine turn thereafter renders
// live in the TUI via that broadcast. On a botmux resume (daemon restart /
// re-fork), the engine `thread/resume`s the persisted thread id AND the pane is
// respawned as a fresh `--remote resume` against the CURRENT app-server (a new
// port each incarnation) — reattaching the prior pane would leave it pointed at
// the now-dead prior app-server (that lifecycle bug, not any non-broadcast, is
// what froze the Web terminal). See codex-rpc-lifecycle + worker engageCodexRpc.
import { spawn, execFileSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createServer } from 'node:net';
import { get as httpGet } from 'node:http';
import { existsSync, readFileSync, writeFileSync, rmSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { readLinuxBootIdentity, readProcessStartIdentity } from './utils/process-identity.js';
import { WebSocket, type RawData } from 'ws';
import { MIN_POLL_REQUEST_BUDGET_MS } from './core/codex-poll-budget.js';
import {
  CODEX_OUTPUT_LIMIT_ERROR_CODE,
  CODEX_CAPACITY_ERROR_CODE,
  CODEX_CONNECTION_ERROR_CODE,
  CODEX_UPSTREAM_ERROR_CODE,
  codexTaskFailureCode,
  codexModelUnavailableErrorCode,
  codexStructuredInternalServerErrorCode,
  isCodexCapacityError,
  isExactCodexOutputLimitError,
} from './services/codex-transcript.js';
import type { CodexServiceTier } from './services/codex-service-tier.js';
import { validateCodexServiceTier, type CodexServiceTierCheck } from './services/codex-service-tier-catalog.js';
import { pidIsSignalable } from './utils/process-alive.js';
import { PROCESS_TABLE_MAX_BUFFER } from './utils/exec-limits.js';
import type { CodexModelPinApply, CodexModelPinApplied } from './services/codex-model-selection.js';
import {
  buildCodexAppTurnStartParams,
  isCleanInputCapabilityError,
  parseCodexVersion,
  type CodexVersion,
} from './adapters/cli/codex-app-turn.js';
import { CODEX_APP_CONTEXT_CHUNK_BYTES } from './utils/codex-app-context.js';
import type { CodexAppTurnInput } from './types.js';

type Json = Record<string, any>;
type LogFn = (msg: string) => void;

function rawWsDataToUtf8(data: RawData | ArrayBufferView | string): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  return String(data);
}

function rpcTurnErrorCode(error: unknown, fallback = 'rpc_turn_failed'): string {
  const modelUnavailable = codexModelUnavailableErrorCode(error);
  if (modelUnavailable) return modelUnavailable;
  if (isCodexCapacityError(error)) return CODEX_CAPACITY_ERROR_CODE;
  if (isExactCodexOutputLimitError(error)) return CODEX_OUTPUT_LIMIT_ERROR_CODE;
  // Promote gateway-5xx / dropped-connection errors to the shared stable
  // taxonomy even when the native RPC record carries a generic code (e.g.
  // code=stream_error) that would otherwise shadow the transient message.
  // A structured codex_error_info=internal_server_error may likewise omit the
  // HTTP status. Only these transient signals are promoted; every other error
  // keeps the historical code/message fallback below (auth, rate limit, …).
  const classified = codexTaskFailureCode(error);
  if (classified === CODEX_UPSTREAM_ERROR_CODE || classified === CODEX_CONNECTION_ERROR_CODE) {
    return classified;
  }
  const structuredUpstream = codexStructuredInternalServerErrorCode(error, classified);
  if (structuredUpstream) return structuredUpstream;
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    const code = String(record.code ?? '').trim();
    if (code) return code;
    const message = String(record.message ?? '').trim();
    if (message) return message;
  }
  const text = typeof error === 'string' ? error.trim() : '';
  return text || fallback;
}

async function findFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error('no free port'))));
    });
  });
}

const isAlive = pidIsSignalable;

interface GroupMemberIdentity {
  pid: number;
  group: number;
  startTime: string;
}

function readGroupMember(pid: number): GroupMemberIdentity | undefined {
  if (process.platform !== 'linux') {
    const startTime = readProcessStartIdentity(pid);
    if (!startTime) return undefined;
    if (process.platform === 'win32') return { pid, group: pid, startTime };
    try {
      const [group, state] = execFileSync('ps', ['-o', 'pgid=,stat=', '-p', String(pid)], {
        encoding: 'utf8', timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'],
        env: { PATH: '/usr/bin:/bin', LANG: 'C' },
      }).trim().split(/\s+/);
      if (state?.startsWith('Z') || !/^\d+$/.test(group ?? '')) return undefined;
      return { pid, group: Number(group), startTime };
    } catch { return undefined; }
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    if (fields[0] === 'Z' || fields[0] === 'X') return undefined;
    const group = Number(fields[2]);
    const startTime = fields[19];
    if (!Number.isSafeInteger(group) || !/^\d+$/.test(startTime ?? '')) return undefined;
    return { pid, group, startTime };
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw error;
  }
}

function groupMembers(group: number): GroupMemberIdentity[] {
  let pids: number[];
  if (process.platform === 'linux') {
    pids = readdirSync('/proc').filter(entry => /^\d+$/.test(entry)).map(Number);
  } else if (process.platform === 'win32') {
    pids = [group];
  } else {
    pids = execFileSync('ps', ['-axo', 'pid=,pgid='], {
      encoding: 'utf8', timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: PROCESS_TABLE_MAX_BUFFER, env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    }).trim().split('\n').map(line => line.trim().split(/\s+/).map(Number))
      .filter(([pid, pgid]) => Number.isSafeInteger(pid) && pid > 1 && pgid === group)
      .map(([pid]) => pid);
  }
  return pids.map(readGroupMember)
    .filter((member): member is GroupMemberIdentity => member?.group === group);
}

interface GroupIdentity {
  bootId: string;
  members: GroupMemberIdentity[];
}

function bootId(): string | undefined {
  return process.platform === 'linux' ? readLinuxBootIdentity() : process.platform;
}

function groupIdentityMatches(group: number, identity?: GroupIdentity): boolean {
  if (!identity || !identity.bootId || identity.bootId !== bootId() || !Array.isArray(identity.members)) return false;
  return identity.members.some(member => {
    if (!Number.isSafeInteger(member?.pid) || member.pid <= 1 || member.group !== group
      || typeof member.startTime !== 'string') return false;
    const live = readGroupMember(member.pid);
    return live?.group === group && live.startTime === member.startTime;
  });
}

function isProcessGroupAlive(pid: number): boolean {
  if (process.platform !== 'win32') return groupMembers(pid).length > 0;
  if (process.platform === 'win32') return isAlive(pid);
  return false;
}

/** Kill the whole process group (node wrapper + its native app-server child).
 *  The app-server is spawned `detached`, so its pid is the group leader. */
function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    if (process.platform === 'win32') process.kill(pid, signal);
    else process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

export interface CodexRpcEngineOpts {
  /** Absolute path to the codex-family CLI binary (codex / traex / …). */
  cliBin: string;
  /** Working directory / agent root for the session. */
  cwd: string;
  /** Child env (must carry CODEX_HOME + proxy vars + BOTMUX_SESSION_ID). */
  env: NodeJS.ProcessEnv;
  /** botmux session id — used to name the app-server orphan-cleanup marker so a
   *  new incarnation of this session can reap a prior app-server (P0 teardown). */
  sessionId?: string;
  log?: LogFn;
  /** Optional model, backend variant, and reasoning effort forwarded to fresh thread config (P1). */
  model?: string;
  modelBackendVariant?: 'standard' | 'max';
  reasoningEffort?: string;
  serviceTier?: CodexServiceTier;
  /** Feature gates owned by the app-server process (the viewer TUI does not
   *  execute model tools in RPC mode). */
  appServerFeatures?: string[];
  /** Generic process-scoped app-server config overrides. */
  appServerConfig?: string[];
  /** Caller must apply CLI version and restricted-bot policy first. */
  bypassHookTrust?: boolean;
  /** Bridge a native request_user_input server request to the host UI. */
  onRequestUserInput?: (params: unknown, signal: AbortSignal, identity?: CodexRpcTurnIdentity) => Promise<unknown>;
  /** Override the per-request JSON-RPC timeout (default REQUEST_TIMEOUT_MS).
   *  Mainly for tests that assert the wedged-app-server recovery path. */
  requestTimeoutMs?: number;
  /** Synchronous observation boundary after every asynchronous preparation and
   *  immediately before the real spawn. Used to capture the install identity of
   *  the executable this exact process will run; not a shared-cache gate. */
  beforeSpawn?: () => void;
  /** Called once if the app-server dies unexpectedly (not via stop()). The
   *  worker uses it to kill the now-orphaned `codex --remote` pane so the normal
   *  exit→daemon-refork→resume path re-engages RPC on a fresh app-server (P1). */
  onDead?: () => void;
  /** Authoritative native turn terminal. `turn/start` returns a native Codex
   *  turn id which this engine binds to the exact Botmux delivery attempt before
   *  resolving the ack. The worker uses that identity to release only the
   *  matching rpcActive bridge entry. */
  onTurnTerminal?: (terminal: CodexRpcTurnTerminal) => void;
  /** The native thread's history was compacted (`thread/compacted`, or a
   *  `contextCompaction` item, from auto-compaction or `/compact`). Content an
   *  earlier turn delivered may no longer be in the model's context. */
  onContextCompacted?: (threadId: string | undefined) => void;
}

export interface CodexRpcEngineDependencies {
  /** Process boundary kept injectable so launch argv/env can be verified without
   * relying on platform-specific process introspection such as Linux /proc. */
  spawnProcess(command: string, args: string[], options: SpawnOptions): ChildProcess;
  validateServiceTier?(input: {
    cliBin: string;
    env: NodeJS.ProcessEnv;
    model?: string;
    serviceTier?: CodexServiceTier;
  }): Promise<CodexServiceTierCheck>;
  /** Lazily probed only when a structured sidecar is present. */
  readCliVersion?(): string;
  /** Test seam: replace group signalling to simulate a verified group that
   *  survives its bounded SIGKILL cleanup (an ordinary process cannot). */
  killProcessGroup?(pid: number, signal: NodeJS.Signals): void;
  /** Test seam: fault injected into the proc-table scan inside group-identity
   *  capture, to prove a bookkeeping failure cannot change a determined turn
   *  delivery result. */
  groupIdentityScanError?: Error;
  /** Test seam: override process-group liveness probing (e.g. to simulate a
   *  proc-table failure during child-exit marker cleanup). */
  isProcessGroupAlive?(pid: number): boolean;
}

const DEFAULT_DEPENDENCIES: CodexRpcEngineDependencies = {
  spawnProcess: (command, args, options) => spawn(command, args, options),
  validateServiceTier: validateCodexServiceTier,
};

export interface CodexRpcTurnIdentity {
  turnId: string;
  dispatchAttempt?: number;
}

export type CodexRpcTurnTerminalStatus =
  | 'completed'
  | 'failed'
  | 'aborted'
  | 'engine-dead'
  | 'stopped';

export interface CodexRpcTurnTerminal {
  identity: CodexRpcTurnIdentity;
  nativeTurnId: string;
  status: CodexRpcTurnTerminalStatus;
  errorCode?: string;
}

export class CodexRpcDeliveryError extends Error {
  constructor(
    message: string,
    readonly code: 'rpc_turn_start_active' | 'rpc_turn_start_not_sent' | 'rpc_turn_start_ambiguous'
      | 'rpc_turn_steer_not_sent' | 'rpc_turn_steer_ambiguous',
    readonly deliveryDisposition: 'not_sent' | 'ambiguous',
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'CodexRpcDeliveryError';
  }
}

/** Preserve the wire error code: generic failures after dispatch remain
 * ambiguous; only explicit protocol/precondition rejections prove no input. */
class CodexRpcResponseError extends Error {
  constructor(readonly code: number | undefined, message: string, readonly data?: unknown) {
    super(message);
    this.name = 'CodexRpcResponseError';
  }
}

function definiteSteerRejection(error: unknown): boolean {
  if (!(error instanceof CodexRpcResponseError)) return false;
  if ([-32700, -32600, -32601, -32602].includes(error.code ?? 0)) return true;
  let data = '';
  try { data = JSON.stringify(error.data ?? ''); } catch { /* untrusted payload */ }
  const detail = `${error.message} ${data}`.toLowerCase();
  return detail.includes('no active turn to steer')
    || detail.includes('activeturnnotsteerable')
    || detail.includes('active turn not steerable')
    || detail.includes('expectedturnid')
    || detail.includes('expected turn id')
    || detail.includes('cannot steer a review turn')
    || detail.includes('cannot steer a compact turn')
    || detail.includes('input must not be empty');
}

/** Server→client requests are auto-answered so codex never blocks on a human;
 *  botmux already runs codex with approvals bypassed. Mirrors codex-app-runner. */
function autoApproval(method: string): unknown {
  if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' };
  if (method === 'item/tool/requestUserInput') return { answers: {} };
  if (method === 'mcpServer/elicitation/request') return { action: 'cancel', content: null, _meta: null };
  if (method === 'item/tool/call') return { contentItems: [], success: false };
  if (method === 'execCommandApproval' || method === 'applyPatchApproval') return { decision: 'approved_for_session' };
  // commandExecution / fileChange requestApproval + anything else: accept.
  return { decision: 'acceptForSession' };
}

const MARKER_DIR = join(homedir(), '.botmux', 'data', 'codex-rpc-app-servers');

/** Per JSON-RPC request timeout. Without it, a connected-but-wedged app-server
 *  (never answers turn/start / initialize / thread/*) would leave the caller
 *  awaiting forever — flushPending would stick in isFlushing and silently drop
 *  every later message (P1-5). A rejected request unblocks the caller, which
 *  fails-closed (engage) or surfaces a resync (sendTurn). Generous because the
 *  FIRST turn on a cold app-server pays MCP/model-list startup latency. */
const REQUEST_TIMEOUT_MS = 60_000;

const APP_SERVER_STOP_GRACE_MS = 2_000;
const APP_SERVER_STOP_KILL_SETTLE_MS = 250;

export class CodexRpcEngine {
  private groupIdentity?: GroupIdentity;
  private child?: ChildProcess;
  private ws?: WebSocket;
  private nextId = 1;
  private pending = new Map<number, {
    resolve: (v: any) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    method: string;
    turnIdentity?: CodexRpcTurnIdentity;
    expectedSteerTurnId?: string;
    resumeTimeout: () => void;
  }>();
  private readonly turnOwners = new Map<string, CodexRpcTurnIdentity>();
  private readonly turnOwnerGroups = new Map<string, CodexRpcTurnIdentity[]>();
  private steerInFlight?: {
    nativeTurnId: string;
    terminal?: { status: CodexRpcTurnTerminalStatus; errorCode?: string };
  };
  private steeringUnsupported = false;
  private cleanInputUnsupported = false;
  private codexVersionProbed = false;
  private codexVersion: CodexVersion | undefined;
  private terminalCallbacksPending = 0;
  private readonly steeringClosedNativeTurns = new Set<string>();
  private readonly nativeTurnByOwner = new Map<string, string>();
  private readonly terminalNativeTurns = new Set<string>();
  private readonly deferredUnownedTerminals = new Map<string, {
    status: CodexRpcTurnTerminalStatus;
    errorCode?: string;
  }>();
  private port = 0;
  private threadId?: string;
  private closed = false;
  private deadNotified = false;
  private startupCancel?: (err: Error) => void;
  private stopKillTimer?: ReturnType<typeof setTimeout>;
  private lastStderr = '';
  private readonly log: LogFn;

  constructor(
    private readonly opts: CodexRpcEngineOpts,
    private readonly dependencies: CodexRpcEngineDependencies = DEFAULT_DEPENDENCIES,
  ) {
    this.log = opts.log ?? (() => {});
  }

  get wsUrl(): string { return `ws://127.0.0.1:${this.port}`; }
  get activeThreadId(): string | undefined { return this.threadId; }
  get activeNativeTurnId(): string | undefined { return this.turnOwners.keys().next().value; }
  get canSteer(): boolean { return this.canSteerTurn(this.activeNativeTurnId); }
  /** Internal delegation park: send only to the exact live native turn. RPC
   * acceptance alone is NOT stop proof; the worker waits for native terminal. */
  async interruptExactNativeTurn(threadId: string, nativeTurnId: string): Promise<'sent' | 'refused' | 'unknown'> {
    if (this.closed || this.deadNotified || threadId !== this.threadId || !this.turnOwners.has(nativeTurnId)
      || this.terminalNativeTurns.has(nativeTurnId)) return 'refused';
    this.steeringClosedNativeTurns.add(nativeTurnId);
    try {
      await this.request('turn/interrupt', { threadId, turnId: nativeTurnId }, { timeoutMs: 10_000, fatalOnTimeout: false });
      return 'sent';
    } catch { return 'unknown'; }
  }

  get appServerPid(): number | undefined { return this.child?.pid; }

  canSteerTurn(expectedTurnId: string | undefined = this.activeNativeTurnId): boolean {
    return !!expectedTurnId && !this.closed && !this.deadNotified && !this.steeringUnsupported
      && !this.steerInFlight && this.terminalCallbacksPending === 0
      && this.turnOwners.size === 1 && this.turnOwners.has(expectedTurnId)
      && !this.terminalNativeTurns.has(expectedTurnId)
      && !this.steeringClosedNativeTurns.has(expectedTurnId)
      && ![...this.pending.values()].some(p => p.method === 'turn/start' || p.method === 'turn/steer');
  }

  private ownerKey(identity: CodexRpcTurnIdentity): string {
    return `${identity.turnId}\0${identity.dispatchAttempt ?? ''}`;
  }

  private takeNativeTurnId(identity: CodexRpcTurnIdentity): string | undefined {
    const ownerKey = this.ownerKey(identity);
    const nativeTurnId = this.nativeTurnByOwner.get(ownerKey);
    this.nativeTurnByOwner.delete(ownerKey);
    return nativeTurnId;
  }

  private bindNativeTurn(nativeTurnId: string, identity: CodexRpcTurnIdentity): void {
    if (!nativeTurnId) throw new Error('turn/start returned no native turn id');
    const existingOwner = this.turnOwners.get(nativeTurnId);
    if (existingOwner && this.ownerKey(existingOwner) !== this.ownerKey(identity)) {
      throw new Error(`native turn ${nativeTurnId} was rebound to a different Botmux attempt`);
    }
    const ownerKey = this.ownerKey(identity);
    const existingNative = this.nativeTurnByOwner.get(ownerKey);
    if (existingNative && existingNative !== nativeTurnId) {
      throw new Error(`Botmux attempt ${identity.turnId} was rebound to a different native turn`);
    }
    // A terminal notification may precede the turn/start response. In that
    // ordering the terminal has already retired this native id; the response
    // still needs to hand the id to the awaiting sender, but must not resurrect
    // it as active (which would leak ownership until engine teardown).
    if (!this.terminalNativeTurns.has(nativeTurnId)) {
      this.turnOwners.set(nativeTurnId, { ...identity });
      this.turnOwnerGroups.set(nativeTurnId, [{ ...identity }]);
    }
    this.nativeTurnByOwner.set(ownerKey, nativeTurnId);
    const deferred = this.deferredUnownedTerminals.get(nativeTurnId);
    if (deferred) {
      this.deferredUnownedTerminals.delete(nativeTurnId);
      this.emitTurnTerminal(nativeTurnId, deferred.status, deferred.errorCode);
    }
  }

  private bindNativeSteer(nativeTurnId: unknown, expectedTurnId: string, identity: CodexRpcTurnIdentity): void {
    if (this.closed || this.deadNotified || nativeTurnId !== expectedTurnId
      || this.steerInFlight?.nativeTurnId !== expectedTurnId
      || !this.turnOwners.has(expectedTurnId)) {
      throw new Error('turn/steer response did not confirm the expected active native turn');
    }
    const owners = this.turnOwnerGroups.get(expectedTurnId) ?? [this.turnOwners.get(expectedTurnId)!];
    this.turnOwnerGroups.set(expectedTurnId, [...owners, { ...identity }]);
    this.turnOwners.set(expectedTurnId, { ...identity });
    this.nativeTurnByOwner.set(this.ownerKey(identity), expectedTurnId);
  }

  private emitTurnTerminal(
    nativeTurnId: string,
    status: CodexRpcTurnTerminalStatus,
    errorCode?: string,
  ): void {
    if (!nativeTurnId || this.terminalNativeTurns.has(nativeTurnId)) return;
    // A successful steer can race with completion. Do not settle its root
    // before the matching response determines whether the correction joined.
    if (!this.closed && !this.deadNotified && this.steerInFlight?.nativeTurnId === nativeTurnId) {
      this.steerInFlight.terminal ??= { status, ...(errorCode ? { errorCode } : {}) };
      return;
    }
    const identity = this.turnOwners.get(nativeTurnId);
    if (!identity) {
      // An attached TUI can broadcast turns not submitted by this engine. Never
      // guess their Botmux owner from "one pending request". Buffer the terminal
      // by native id so a later successful turn/start response can bind and
      // replay it exactly; a response error/timeout leaves it unowned.
      if (!this.deferredUnownedTerminals.has(nativeTurnId)) {
        this.deferredUnownedTerminals.set(nativeTurnId, {
          status,
          ...(errorCode ? { errorCode } : {}),
        });
      }
      if (this.deferredUnownedTerminals.size > 1024) {
        const oldest = this.deferredUnownedTerminals.keys().next().value as string | undefined;
        if (oldest) this.deferredUnownedTerminals.delete(oldest);
      }
      this.log(`[codex-rpc] buffered terminal for unowned native turn ${nativeTurnId}`);
      return;
    }
    this.terminalNativeTurns.add(nativeTurnId);
    if (this.terminalNativeTurns.size > 1024) {
      const oldest = this.terminalNativeTurns.values().next().value as string | undefined;
      if (oldest) this.terminalNativeTurns.delete(oldest);
    }
    this.turnOwners.delete(nativeTurnId);
    const identities = this.turnOwnerGroups.get(nativeTurnId) ?? [identity];
    this.turnOwnerGroups.delete(nativeTurnId);
    this.steeringClosedNativeTurns.delete(nativeTurnId);
    // Refresh the recorded group membership at every turn boundary: tool
    // children spawned during a turn are only provable as this app-server's
    // descendants while the leader is alive. After a leader crash they are the
    // exact members a successor needs to finish bounded cleanup (R4).
    this.captureGroupIdentity();
    // Keep owner→native through the request continuation. A fast app-server can
    // send turn/completed in the same socket read as the turn/start response;
    // deleting here would make the awaiting sender falsely conclude that the
    // accepted response carried no native id.
    // Retire the complete native group before callbacks: a root callback can
    // synchronously redrive the worker but must never steer this settled turn.
    this.terminalCallbacksPending += 1;
    try {
      for (const owner of identities) {
        try {
          this.opts.onTurnTerminal?.({
            identity: { ...owner }, nativeTurnId, status,
            ...(errorCode ? { errorCode } : {}),
          });
        } catch { /* worker callback is best-effort; engine transport must continue */ }
      }
    } finally {
      this.terminalCallbacksPending -= 1;
    }
  }

  private emitAllTurnTerminals(
    status: Extract<CodexRpcTurnTerminalStatus, 'engine-dead' | 'stopped'>,
    errorCode: string,
  ): void {
    for (const nativeTurnId of [...this.turnOwners.keys()]) {
      // Teardown does not erase a native terminal that was already proven
      // while a steer response was outstanding. The unacknowledged input is
      // still excluded; accepted owners retain their actual outcome.
      const buffered = this.steerInFlight?.nativeTurnId === nativeTurnId
        ? this.steerInFlight.terminal : undefined;
      this.emitTurnTerminal(nativeTurnId, buffered?.status ?? status, buffered ? buffered.errorCode : errorCode);
    }
  }

  /** Spawn the app-server, connect, and complete the initialize handshake. */
  async start(): Promise<void> {
    await this.reapStaleAppServer();
    if (this.closed) throw new Error('codex app-server start cancelled');
    const tierCheck = await (this.dependencies.validateServiceTier ?? validateCodexServiceTier)({
      cliBin: this.opts.cliBin,
      env: this.opts.env,
      model: this.opts.model,
      serviceTier: this.opts.serviceTier,
    });
    if (this.closed) throw new Error('codex app-server start cancelled');
    if (!tierCheck.ok) throw new Error(`Codex service tier rejected: ${tierCheck.error}`);
    this.port = await findFreePort();
    if (this.closed) throw new Error('codex app-server start cancelled');
    const featureArgs = (this.opts.appServerFeatures ?? []).flatMap(feature => ['--enable', feature]);
    const configArgs = [...(this.opts.appServerConfig ?? [])]
      .flatMap(value => ['-c', value]);
    const globalArgs = this.opts.bypassHookTrust ? ['--dangerously-bypass-hook-trust'] : [];
    this.opts.beforeSpawn?.();
    if (this.closed) throw new Error('codex app-server start cancelled');
    this.child = this.dependencies.spawnProcess(this.opts.cliBin, [...globalArgs, 'app-server', ...featureArgs, ...configArgs, '--listen', `ws://127.0.0.1:${this.port}`], {
      cwd: this.opts.cwd,
      env: this.opts.env,
      stdio: ['ignore', 'ignore', 'pipe'],
      // Own process group so stop()/reap can kill the node wrapper AND its
      // native app-server child in one shot (killGroup → kill(-pid)).
      detached: true,
    });
    try {
      this.child.unref(); // don't let the app-server keep the worker's loop alive
      this.child.stderr?.on('data', (c: Buffer) => {
        this.lastStderr = (this.lastStderr + c.toString('utf8')).slice(-4000);
      });
      this.child.once('error', err => this.failAll(new Error(`codex app-server spawn failed: ${err.message}`)));
      this.child.once('exit', (code, signal) => {
        try {
          if (!this.child?.pid || !this.checkProcessGroupAlive(this.child.pid)) {
            this.clearStopKillTimer();
          }
        } catch { /* keep bounded SIGKILL timer if group liveness cannot be verified */ }
        this.removeMarkerIfOwned(); // child confirmed dead → drop OUR marker only (ABA-safe)
        if (!this.closed) this.failAll(new Error(`codex app-server exited (code=${code}, signal=${signal})${this.lastStderr ? `\n${this.lastStderr}` : ''}`));
      });
      this.writeMarker();
      await this.waitReady(15_000);
      if (this.closed) throw new Error('engine closed during startup');
      await this.connect(8_000);
      if (this.closed) throw new Error('engine closed during startup');
      await this.request('initialize', {
        clientInfo: { name: 'botmux', version: '0.0.0', title: 'botmux' },
        capabilities: { experimentalApi: true },
      });
      if (this.closed) throw new Error('engine closed during startup');
      this.notify('initialized');
      this.captureGroupIdentity();
    } catch (err) {
      this.stop();
      throw err;
    }
  }

  /** Create a fresh session thread. Its id (== codex rollout session id) is what
   *  the TUI resumes and what botmux persists for future resume. */
  async startThread(): Promise<string> {
    const r = await this.request('thread/start', this.threadParams());
    this.threadId = String(r?.thread?.id ?? '');
    if (!this.threadId) throw new Error('thread/start returned no thread id');
    return this.threadId;
  }

  /** Resume the persisted thread after a botmux reconnect (P0 resume-survival),
   *  so RPC mode stays engaged across daemon restarts instead of reverting to
   *  the paste path. */
  private appliedPin?: CodexModelPinApplied;

  get appliedModelPin(): CodexModelPinApplied | undefined { return this.appliedPin; }

  async resumeThread(threadId: string, applyPin?: CodexModelPinApply): Promise<string> {
    // forResume=true: a cold resume must NOT re-send ANY model-related override.
    // The codex/TraeX app-server sees any single override (model OR
    // model_reasoning_effort) as "caller is pinning config" and early-returns out
    // of `merge_persisted_resume_metadata`, dropping the rest of the persisted
    // {model, model_provider, reasoning_effort} triple back to the CURRENT
    // process default. Re-sending only effort (per-turn override, new in PR #639)
    // — or even the stable configured model (pre-existing on the shared engine) —
    // therefore silently drifts model/provider whenever the app-server default
    // changed between restarts. Verified on codex-cli 0.145.0 + traecli 0.200.19.
    // The safe path is to send nothing model-related and let the app-server
    // restore the full persisted triple. serviceTier is a thread-level tier and
    // remains the only non-model resume override. Fresh thread/start stamps it too.
    const params: Json = { ...this.threadParams(true), threadId, excludeTurns: true };
    delete params.serviceName; // resume keeps the original thread's identity
    const r = await this.request('thread/resume', params);
    this.threadId = String(r?.thread?.id ?? threadId);
    this.appliedPin = undefined;
    if (applyPin) {
      if (this.threadId !== threadId) throw new Error('Codex model pin resume changed the native thread');
      // Restore the persisted model/provider/effort triple FIRST. Unlike a
      // resume config override, a settings update changes only the requested
      // fields and cannot reset the original provider to the process default.
      await this.request('thread/settings/update', {
        threadId,
        model: applyPin.model,
        ...(applyPin.reasoningEffort ? { effort: applyPin.reasoningEffort } : {}),
      });
      this.appliedPin = { ...applyPin, nativeSessionId: threadId };
    }
    return this.threadId;
  }

  private threadParams(forResume = false): Json {
    const config: Json = {
      // Forward the full env (incl. BOTMUX_SESSION_ID / BOTMUX_LARK_APP_ID) to
      // shell subprocesses so `botmux send` from within codex finds its bot.
      shell_environment_policy: { inherit: 'all', ignore_default_excludes: true },
    };
    // Only stamp model/effort on a FRESH thread/start. On resume the app-server
    // owns restoration of the persisted triple (see resumeThread) — sending
    // either here would trip the app-server's model-resume-override short-circuit.
    if (!forResume) {
      if (this.opts.model) config.model = this.opts.model;
      if (this.opts.modelBackendVariant) config.model_backend_variant = this.opts.modelBackendVariant;
      if (this.opts.reasoningEffort) config.model_reasoning_effort = this.opts.reasoningEffort;
    }
    return {
      cwd: this.opts.cwd,
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      serviceName: 'botmux',
      ephemeral: false,
      persistExtendedHistory: true,
      config,
      ...(this.opts.serviceTier ? { serviceTier: this.opts.serviceTier } : {}),
    };
  }

  private readStructuredInputVersion(): CodexVersion | undefined {
    if (this.codexVersionProbed) return this.codexVersion;
    this.codexVersionProbed = true;
    try {
      const output = this.dependencies.readCliVersion?.() ?? execFileSync(this.opts.cliBin, ['--version'], {
        encoding: 'utf8', timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'], env: this.opts.env,
      });
      this.codexVersion = parseCodexVersion(output);
    } catch { this.codexVersion = undefined; }
    return this.codexVersion;
  }

  private buildTurnStart(
    legacyContent: string,
    identity: CodexRpcTurnIdentity,
    codexAppInput?: CodexAppTurnInput,
    forceLegacy = false,
  ): { params: Json; structured: boolean; content: string } {
    const oversized = Object.values(codexAppInput?.additionalContext ?? {})
      .some(entry => Buffer.byteLength(entry.value, 'utf8') > CODEX_APP_CONTEXT_CHUNK_BYTES);
    const built = buildCodexAppTurnStartParams({
      threadId: this.threadId!,
      cwd: this.opts.cwd,
      legacyContent,
      codexAppInput,
      codexVersion: codexAppInput && !forceLegacy && !oversized && !this.cleanInputUnsupported
        ? this.readStructuredInputVersion() : undefined,
      structuredDisabled: forceLegacy || oversized || this.cleanInputUnsupported,
    });
    // Preserve the engine's established identity semantics even when the
    // structured builder omitted its optional client id on an older release.
    built.params.clientUserMessageId = identity.turnId;
    for (const path of built.skippedImages) this.log(`[codex-rpc] skipped unreadable local image: ${path}`);
    return {
      params: built.params as Json,
      structured: built.structured,
      content: typeof built.params.input[0]?.text === 'string' ? built.params.input[0].text : legacyContent,
    };
  }

  /** Inject one user message as a turn. Resolves when the app-server acks the
   *  turn start (fast); the turn itself streams to the attached TUI.
   *  `clientUserMessageId` (a stable botmux turn id) is forwarded so codex can
   *  CORRELATE the message — NOT relied on for dedupe (the 0.144.1 schema carries
   *  it but promises no idempotency). Correctness comes from the caller never
   *  auto-resending an accepted turn (P1-1).
   *  opts.fatalOnTimeout=false makes a timeout reject only THIS request instead of
   *  tearing the engine down — used for the fresh first turn, whose ambiguity is
   *  then resolved against rollout persistence (see sendFirstTurn). */
  async sendTurn(
    content: string,
    identity: CodexRpcTurnIdentity,
    opts?: {
      timeoutMs?: number;
      fatalOnTimeout?: boolean;
      codexAppInput?: CodexAppTurnInput;
      /** Runs synchronously once the frame is on the socket, before any reply
       *  can be processed. A `not_sent` rejection guarantees it never ran. */
      onDispatch?: () => void;
    },
  ): Promise<{ nativeTurnId: string; content?: string }> {
    if (!this.threadId) {
      throw new CodexRpcDeliveryError(
        'sendTurn before startThread/resumeThread', 'rpc_turn_start_not_sent', 'not_sent',
      );
    }
    const { onDispatch, codexAppInput, ...requestOpts } = opts ?? {};
    let built = this.buildTurnStart(content, identity, codexAppInput);
    let dispatched = false;
    let capabilityRejected = false;
    let retryDispatched = false;
    try {
      try {
        await this.request('turn/start', built.params, requestOpts, () => {
          dispatched = true;
          onDispatch?.();
        }, identity);
      } catch (err) {
        if (!built.structured || !(err instanceof CodexRpcResponseError) || !isCleanInputCapabilityError(err)) throw err;
        // An explicit protocol rejection before a turn id was bound is the only
        // safe retry. Transport errors/timeouts remain ambiguous and never replay.
        capabilityRejected = true;
        this.cleanInputUnsupported = true;
        this.log('[codex-rpc] additionalContext unsupported; retrying this turn with the legacy inline prompt');
        built = this.buildTurnStart(content, identity, opts?.codexAppInput, true);
        await this.request('turn/start', built.params, requestOpts, () => { retryDispatched = true; }, identity);
      }
    } catch (err) {
      const notSent = capabilityRejected ? !retryDispatched : !dispatched;
      throw new CodexRpcDeliveryError(
        err instanceof Error ? err.message : String(err),
        notSent ? 'rpc_turn_start_not_sent' : 'rpc_turn_start_ambiguous',
        notSent ? 'not_sent' : 'ambiguous',
        err,
      );
    }
    const nativeTurnId = this.takeNativeTurnId(identity);
    if (!nativeTurnId) {
      throw new CodexRpcDeliveryError(
        'turn/start ack did not bind a native turn id', 'rpc_turn_start_ambiguous', 'ambiguous',
      );
    }
    this.captureGroupIdentity();
    return { nativeTurnId, ...(codexAppInput ? { content: built.content } : {}) };
  }

  /** Append one authorized correction to an exact active native turn. A
   * dispatched unknown result is never converted into a replacement start. */
  async steerTurn(
    content: string,
    identity: CodexRpcTurnIdentity,
    expectedTurnId: string,
    opts?: { timeoutMs?: number; fatalOnTimeout?: boolean; codexAppInput?: CodexAppTurnInput; onDispatch?: () => void },
  ): Promise<{ nativeTurnId: string; content?: string }> {
    if (!this.threadId || !this.canSteerTurn(expectedTurnId)) {
      throw new CodexRpcDeliveryError(
        'native turn is not available for steering', 'rpc_turn_steer_not_sent', 'not_sent',
      );
    }
    const owners = this.turnOwnerGroups.get(expectedTurnId) ?? [this.turnOwners.get(expectedTurnId)!];
    if (owners.some(owner => this.ownerKey(owner) === this.ownerKey(identity))) {
      throw new CodexRpcDeliveryError(
        'Botmux input is already accepted in this native turn', 'rpc_turn_steer_not_sent', 'not_sent',
      );
    }
    const flight: NonNullable<CodexRpcEngine['steerInFlight']> = { nativeTurnId: expectedTurnId };
    this.steerInFlight = flight;
    const { onDispatch, codexAppInput, ...requestOpts } = opts ?? {};
    let built = this.buildTurnStart(content, identity, codexAppInput);
    let dispatched = false;
    let capabilityRejected = false;
    let retryDispatched = false;
    try {
      try {
        await this.request('turn/steer', {
          threadId: built.params.threadId,
          input: built.params.input,
          expectedTurnId,
          ...(built.params.additionalContext ? { additionalContext: built.params.additionalContext } : {}),
          ...(built.structured && built.params.clientUserMessageId ? { clientUserMessageId: built.params.clientUserMessageId } : {}),
        }, requestOpts, () => { dispatched = true; onDispatch?.(); }, identity, expectedTurnId);
      } catch (err) {
        if (!built.structured || !(err instanceof CodexRpcResponseError) || !isCleanInputCapabilityError(err)) throw err;
        capabilityRejected = true;
        this.cleanInputUnsupported = true;
        this.log('[codex-rpc] additionalContext unsupported during steer; retrying with the legacy inline prompt');
        built = this.buildTurnStart(content, identity, opts?.codexAppInput, true);
        await this.request('turn/steer', {
          threadId: built.params.threadId,
          input: built.params.input,
          expectedTurnId,
          ...(built.structured && built.params.clientUserMessageId ? { clientUserMessageId: built.params.clientUserMessageId } : {}),
        }, requestOpts, () => { retryDispatched = true; }, identity, expectedTurnId);
      }
      if (this.takeNativeTurnId(identity) !== expectedTurnId) {
        throw new Error('turn/steer response did not confirm the expected active native turn');
      }
      this.captureGroupIdentity();
      return { nativeTurnId: expectedTurnId, ...(codexAppInput ? { content: built.content } : {}) };
    } catch (error) {
      const definite = (capabilityRejected ? !retryDispatched : !dispatched) || definiteSteerRejection(error);
      if (error instanceof CodexRpcResponseError && error.code === -32601) this.steeringUnsupported = true;
      // A rejected precondition closes steering for this native turn. Retain
      // the worker's FIFO input until its terminal instead of retrying busy.
      if (definite) this.steeringClosedNativeTurns.add(expectedTurnId);
      else this.failAll(error instanceof Error ? error : new Error(String(error)));
      throw new CodexRpcDeliveryError(
        error instanceof Error ? error.message : String(error),
        definite ? 'rpc_turn_steer_not_sent' : 'rpc_turn_steer_ambiguous',
        definite ? 'not_sent' : 'ambiguous', error,
      );
    } finally {
      if (this.steerInFlight === flight) this.steerInFlight = undefined;
      if (flight.terminal) {
        this.emitTurnTerminal(expectedTurnId, flight.terminal.status, flight.terminal.errorCode);
      }
    }
  }

  /** 首条用户消息落盘后设置线程名；失败不得拖垮仍在执行的模型 turn。 */
  async setThreadName(name: string): Promise<void> {
    if (!this.threadId) throw new Error('setThreadName before startThread/resumeThread');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await this.request('thread/name/set', {
        threadId: this.threadId,
        name,
      }, { timeoutMs: 7000, fatalOnTimeout: false });
      if ((await this.readThreadMetadata(7000)).name === name) return;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    throw new Error('Codex thread name did not persist after 3 attempts');
  }

  /** 等待 Codex 的首条消息预览落盘；超时后由调用方继续设置标题。 */
  async waitForThreadPreview(timeoutMs = 10_000): Promise<string | undefined> {
    if (!this.threadId) throw new Error('waitForThreadPreview before startThread/resumeThread');
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const remaining = deadline - Date.now();
      // A near-expired budget must not issue a doomed tiny-timeout thread/read:
      // readThreadMetadata rejects (not returns) on request timeout, and that
      // rejection would escape this poll instead of degrading to "not found".
      // Below the floor the deadline is effectively reached — return undefined.
      if (remaining < MIN_POLL_REQUEST_BUDGET_MS) return undefined;
      const { preview } = await this.readThreadMetadata(Math.min(remaining, 2000));
      if (preview) return preview;
      await new Promise(resolve => setTimeout(resolve, Math.min(250, Math.max(1, deadline - Date.now()))));
    }
  }

  /** 等待 resume 后首次 append 的元数据补丁落库；超时后由调用方继续做最终覆盖。 */
  async waitForThreadUpdatedAfter(baseline: number, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      // Same near-expiry guard as waitForThreadPreview: don't issue a tiny-timeout
      // request that would reject and escape; treat sub-floor remaining as done.
      if (remaining < MIN_POLL_REQUEST_BUDGET_MS) return;
      const { updatedAt } = await this.readThreadMetadata(Math.min(remaining, 2000));
      if (updatedAt !== undefined && updatedAt > baseline) return;
      await new Promise(resolve => setTimeout(resolve, Math.min(250, Math.max(1, deadline - Date.now()))));
    }
  }

  async readThreadMetadata(timeoutMs = 7000): Promise<{ name?: string; preview?: string; updatedAt?: number }> {
    if (!this.threadId) throw new Error('readThreadMetadata before startThread/resumeThread');
    const result = await this.request('thread/read', {
      threadId: this.threadId,
      includeTurns: false,
    }, { timeoutMs, fatalOnTimeout: false });
    const name = typeof result?.thread?.name === 'string' ? result.thread.name.trim() : '';
    const preview = typeof result?.thread?.preview === 'string' ? result.thread.preview.trim() : '';
    const updatedAt = typeof result?.thread?.updatedAt === 'number' ? result.thread.updatedAt : undefined;
    return {
      ...(name ? { name } : {}),
      ...(preview ? { preview } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    };
  }

  /** Deliver the FRESH first turn and resolve its outcome as one of THREE states,
   *  prioritising exactly-once over never-lost (P1-1). An empty thread can't be
   *  resumed by the TUI, so the first turn must persist the rollout before the
   *  pane spawns — but a lost/late ack must NOT be blindly re-pasted (that would
   *  double-execute, the failure users care about most):
   *    - 'accepted'  — ack received, OR (ack lost) the rollout already contains
   *                    THIS turn's user message → engaged, never resend.
   *    - 'not-sent'  — the turn/start FRAME was never dispatched (ws not open /
   *                    send threw) → the turn cannot have run → safe paste once.
   *    - 'ambiguous' — the frame WAS dispatched but no ack AND no positive rollout
   *                    evidence (timeout / transport / server / unknown error) →
   *                    it may have executed → NEVER auto-paste; the caller notifies
   *                    the user and lets the viewer resume (recovers if it landed).
   *  Only "frame not dispatched" is treated as safe; every dispatched-then-failed
   *  case is ambiguous, and a timeout is non-fatal so the engine survives to serve
   *  the accepted/ambiguous cases. `rolloutProbe` is the ground-truth positive
   *  check (matches this turn's user_message in the persisted rollout). */
  async sendFirstTurn(
    content: string,
    identity: CodexRpcTurnIdentity,
    rolloutProbe: (threadId: string, content: string) => Promise<boolean>,
    opts?: { codexAppInput?: CodexAppTurnInput },
  ): Promise<{ outcome: 'accepted' | 'not-sent' | 'ambiguous'; nativeTurnId?: string; content?: string }> {
    const threadId = this.threadId;
    if (!threadId) throw new Error('sendFirstTurn before startThread');
    let dispatched = false;
    let capabilityRejected = false;
    let retryDispatched = false;
    let built = this.buildTurnStart(content, identity, opts?.codexAppInput);
    try {
      try {
        await this.request(
          'turn/start',
          built.params,
          { timeoutMs: this.opts.requestTimeoutMs ?? 15_000, fatalOnTimeout: false },
          () => { dispatched = true; },
          identity,
        );
      } catch (err) {
        if (!built.structured || !(err instanceof CodexRpcResponseError) || !isCleanInputCapabilityError(err)) throw err;
        capabilityRejected = true;
        this.cleanInputUnsupported = true;
        this.log('[codex-rpc] additionalContext unsupported on the first turn; retrying with the legacy inline prompt');
        built = this.buildTurnStart(content, identity, opts?.codexAppInput, true);
        await this.request(
          'turn/start', built.params,
          { timeoutMs: this.opts.requestTimeoutMs ?? 15_000, fatalOnTimeout: false },
          () => { retryDispatched = true; }, identity,
        );
      }
      // Mirror sendTurn(): a tool child spawned before this ack is only provable
      // as this group's while the leader is alive. Snapshot now so a leader crash
      // before the turn/completed event still leaves the successor a verified
      // member — the completion callback never fires after a crash. capture is
      // best-effort, so a scan fault cannot downgrade this already-acked result.
      this.captureGroupIdentity();
      return { outcome: 'accepted', nativeTurnId: this.takeNativeTurnId(identity), ...(opts ? { content: built.content } : {}) };
    } catch (err) {
      if (!dispatched || (capabilityRejected && !retryDispatched)) {
        // The explicit capability rejection proves the structured frame did not
        // start a turn. If the inline retry never crossed the socket, this is a
        // fresh not-sent outcome, NOT ambiguity inherited from the rejected frame.
        this.log(`[codex-rpc] first turn/start not dispatched (${(err as Error).message}); safe to paste`);
        return { outcome: 'not-sent', ...(opts ? { content: built.content } : {}) };
      }
      // Dispatched but no ack — the ONLY safe resolution is positive rollout
      // evidence; absence is NOT proof it didn't run (it may persist >window or be
      // queued server-side), so no-evidence stays ambiguous.
      this.log(`[codex-rpc] first turn ack lost after dispatch (${(err as Error).message}); checking rollout for positive evidence`);
      let landed = false;
      try {
        landed = await rolloutProbe(threadId, built.content);
      } catch (probeErr) {
        // The frame crossed the socket boundary, so a failed evidence probe is
        // still ambiguous. Never bubble this into engageCodexRpc's paste
        // fallback: doing so could execute an already-landed first turn twice.
        this.log(`[codex-rpc] first-turn rollout probe failed (${(probeErr as Error).message}); keeping delivery ambiguous`);
      }
      if (landed) {
        // The frame was dispatched and persisted despite the lost ack; its tool
        // children are still this leader's, so refresh membership on acceptance.
        // capture is best-effort: rollout already proved the turn landed, so a
        // scan fault cannot escape here into a duplicate paste fallback.
        this.captureGroupIdentity();
        return { outcome: 'accepted', nativeTurnId: undefined, ...(opts ? { content: built.content } : {}) };
      }
      return { outcome: 'ambiguous', ...(opts ? { content: built.content } : {}) };
    }
  }

  stop(options: { scheduleKill?: boolean } = {}): void {
    if (this.closed) return;
    this.closed = true;
    this.emitAllTurnTerminals('stopped', 'rpc_engine_stopped');
    this.deferredUnownedTerminals.clear();
    this.cancelStartup(new Error('engine stopped'));
    this.teardownSocket();
    const pid = this.child?.pid;
    let signalError: unknown;
    if (pid) {
      // Bounded SIGTERM → SIGKILL: don't leave a stubborn child as an untracked
      // orphan. The marker is removed by the child 'exit' handler (confirmed
      // dead), NOT here — if the child ignores SIGTERM and this worker then dies,
      // the surviving marker lets the next incarnation reap it (P1-2).
      try {
        this.captureGroupIdentity();
        this.signalProcessGroup(pid, 'SIGTERM', this.wsUrl, this.groupIdentity);
      } catch (error) { signalError = error; }
      if (!signalError && options.scheduleKill !== false) {
        const identity = this.groupIdentity;
        this.clearStopKillTimer();
        const t = setTimeout(() => {
          this.stopKillTimer = undefined;
          try { this.signalProcessGroup(pid, 'SIGKILL', this.wsUrl, identity); }
          catch (error) { this.log(`[codex-rpc] refusing group cleanup: ${String(error)}`); }
        }, APP_SERVER_STOP_GRACE_MS);
        t.unref?.();
        this.stopKillTimer = t;
      }
    } else {
      this.removeMarkerIfOwned();
    }
    this.failAll(new Error('engine stopped'));
    // Unverifiable identity is a reason to leave the marker for the next
    // incarnation, not to abort the caller: a throw here cascaded into
    // process.exit(1) and made the session permanently unable to start RPC.
    if (signalError) this.log(`[codex-rpc] refusing group cleanup: ${String(signalError)}`);
  }

  /** Keep the worker alive until all verified members of its detached group exit. */
  async stopAndWait(timeoutMs = APP_SERVER_STOP_GRACE_MS + APP_SERVER_STOP_KILL_SETTLE_MS): Promise<boolean> {
    this.stop({ scheduleKill: false });
    this.clearStopKillTimer();
    const pid = this.child?.pid;
    if (!pid) return false;
    try {
      const grace = Math.min(timeoutMs, APP_SERVER_STOP_GRACE_MS);
      if (!await this.waitForGroupExit(pid, grace)) {
        try {
          this.signalProcessGroup(pid, 'SIGKILL', this.wsUrl, this.groupIdentity);
        } catch (error) {
          this.log(`[codex-rpc] refusing group cleanup: ${String(error)}`);
          return false;
        }
        if (!await this.waitForGroupExit(pid, Math.max(1, timeoutMs - grace))) {
          throw new Error(`codex app-server process group ${pid} still alive after bounded cleanup`);
        }
      }
      this.removeMarkerIfOwned();
      return true;
    } finally {
      this.clearStopKillTimer();
    }
  }

  private checkProcessGroupAlive(pid: number): boolean {
    return (this.dependencies.isProcessGroupAlive ?? isProcessGroupAlive)(pid);
  }

  private clearStopKillTimer(): void {
    if (this.stopKillTimer) {
      clearTimeout(this.stopKillTimer);
      this.stopKillTimer = undefined;
    }
  }

  private cancelStartup(err: Error): void {
    const cancel = this.startupCancel;
    this.startupCancel = undefined;
    cancel?.(err);
  }

  private teardownSocket(): void {
    const ws = this.ws;
    this.ws = undefined;
    if (!ws) return;
    try { ws.removeAllListeners?.(); } catch { /* */ }
    try { ws.on?.('error', () => {}); } catch { /* */ }
    try {
      if (typeof ws.terminate === 'function') ws.terminate();
      else ws.close?.();
    } catch { /* already gone */ }
  }

  private waitForGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
    if (!this.checkProcessGroupAlive(pid)) return Promise.resolve(true);
    return new Promise(resolve => {
      const finish = (exited: boolean): void => {
        clearInterval(poll);
        clearTimeout(timer);
        resolve(exited);
      };
      const poll = setInterval(() => {
        try { if (!this.checkProcessGroupAlive(pid)) finish(true); }
        catch { finish(false); } // missing evidence must go through the signal identity gate
      }, 25);
      const timer = setTimeout(() => finish(false), timeoutMs);
    });
  }

  /** Capture the current process-group identity. Best-effort bookkeeping: the
   *  proc-table scan and marker rewrite can fail, but such a fault must NEVER
   *  break a live turn/startup/teardown flow — on failure we retain the prior
   *  identity, and a later reap without fresh evidence simply fails closed. This
   *  also protects the terminal-handler and sendTurn captures that fire on the
   *  same clean-ack path as a first turn, not just the first-turn call sites. */
  private captureGroupIdentity(): void {
    const pid = this.child?.pid;
    if (!pid || !this.processIsOurAppServer(pid, this.wsUrl)) return;
    const currentBoot = bootId();
    if (!currentBoot) return;
    try {
      // Test seam: raised where the real groupMembers() proc-table scan would.
      if (this.dependencies.groupIdentityScanError) throw this.dependencies.groupIdentityScanError;
      this.groupIdentity = { bootId: currentBoot, members: groupMembers(pid) };
    } catch (error) {
      this.log(`[codex-rpc] group identity scan failed; retaining prior identity: ${String(error)}`);
      return;
    }
    const mp = this.markerPath();
    if (!mp) return;
    try {
      const [markedPid, markedUrl] = readFileSync(mp, 'utf8').split('\n');
      if (markedPid === String(pid) && markedUrl === this.wsUrl) {
        writeFileSync(mp, `${pid}\n${this.wsUrl}\n${JSON.stringify(this.groupIdentity)}`, { mode: 0o600 });
      }
    } catch { /* cleanup still uses the in-memory identities */ }
  }

  private signalProcessGroup(pid: number, signal: NodeJS.Signals, url?: string, identity?: GroupIdentity): void {
    if (!this.checkProcessGroupAlive(pid)) return;
    // A still-live original member proves PGID continuity even after the leader
    // exits. PID + start time + boot ID must all match; PGID alone proves nothing.
    if (!groupIdentityMatches(pid, identity) && !this.processIsOurAppServer(pid, url)) {
      throw new Error(`exact app-server identity could not be verified for process group ${pid}`);
    }
    (this.dependencies.killProcessGroup ?? killGroup)(pid, signal);
  }

  // ---- app-server orphan marker (P0 teardown) ------------------------------

  private markerPath(): string | undefined {
    if (!this.opts.sessionId) return undefined;
    return join(MARKER_DIR, `${this.opts.sessionId}.pid`);
  }

  /** Verify a pid is actually OUR app-server before signalling it — the marker
   *  can outlive a SIGKILLed worker and its pid may be REUSED by an unrelated
   *  process (daemon runs as root → mis-kill would be severe). Match the process
   *  argv against `app-server` AND, when recorded, the exact `--listen <url>` a
   *  reused pid could not carry (P1-2). */
  private processIsOurAppServer(pid: number, markedUrl?: string): boolean {
    let args: string[];
    try { args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'); }
    catch {
      try {
        args = execFileSync('ps', ['-o', 'args=', '-p', String(pid)], {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: PROCESS_TABLE_MAX_BUFFER,
        }).trim().split(/\s+/);
      }
      catch { return false; }
    }
    if (!args.includes('app-server')) return false;
    const listen = args.indexOf('--listen');
    if (markedUrl && (listen < 0 || args[listen + 1] !== markedUrl)) return false;
    return true;
  }

  /** Kill an app-server left behind by a prior incarnation of this session
   *  (e.g. the worker was SIGKILLed so its exit hooks never ran). Identity-checked
   *  so a reused pid is never mis-killed. */
  private async reapStaleAppServer(): Promise<void> {
    const mp = this.markerPath();
    if (!mp || !existsSync(mp)) return;
    // Flips true only AFTER the group's identity is proven. Every error past that
    // point (a signal that fails with EPERM/…, a reap check that throws, or a
    // group that survives its bounded cleanup) must fail closed: keep the marker
    // and reject start(), rather than silently spawning a second app-server on top
    // of an orphan that may still be operating the workspace.
    let verified = false;
    try {
      const [pidStr, markedUrl, rawIdentity] = readFileSync(mp, 'utf8').trim().split('\n');
      const pid = /^\d+$/.test(pidStr) ? Number(pidStr) : NaN;
      if (!Number.isSafeInteger(pid) || pid <= 1 || !this.checkProcessGroupAlive(pid)) {
        rmSync(mp, { force: true });
        return;
      }
      let identity: GroupIdentity | undefined;
      try { identity = rawIdentity ? JSON.parse(rawIdentity) : undefined; } catch { /* legacy marker */ }
      // Missing/legacy/corrupted identity is not evidence authorizing a signal.
      // A surviving group we cannot prove is either an orphan from the prior
      // incarnation or a recycled pid: deleting the marker is the safe outcome
      // (baseline behavior) — aborting start() would turn fail-closed into a
      // session that can never engage RPC again.
      if (!groupIdentityMatches(pid, identity) && !this.processIsOurAppServer(pid, markedUrl)) {
        rmSync(mp, { force: true });
        return;
      }
      verified = true;
      this.signalProcessGroup(pid, 'SIGKILL', markedUrl, identity);
      if (!await this.waitForGroupExit(pid, APP_SERVER_STOP_KILL_SETTLE_MS)) {
        throw new Error(`stale codex app-server process group ${pid} still alive after bounded cleanup`);
      }
      rmSync(mp, { force: true });
    } catch (error) {
      // A verified group's signal/reap failure is fatal: the marker is retained so
      // a later incarnation can retry, and start() rejects instead of overwriting
      // the only record of a live orphan. Only unverified/marker-read failures are
      // swallowed (they are not evidence authorizing a signal).
      if (verified) throw error;
    }
  }

  private writeMarker(): void {
    const mp = this.markerPath();
    if (!mp || !this.child?.pid) return;
    // pid + the exact --listen url so a reused pid fails the identity check.
    try { mkdirSync(MARKER_DIR, { recursive: true }); writeFileSync(mp, `${this.child.pid}\n${this.wsUrl}`, { mode: 0o600 }); }
    catch { /* best effort */ }
  }

  /** Remove the marker ONLY if it still names THIS engine's app-server (pid +
   *  wsUrl). Prevents an ABA race: a same-session engine B may have already
   *  reaped + rewritten the marker with its own pid/url by the time this (old)
   *  engine's child exits late — an unconditional delete would orphan B's live
   *  app-server (no marker → next incarnation can't reap it). P1-2. */
  private removeMarkerIfOwned(): void {
    const mp = this.markerPath();
    if (!mp) return;
    try {
      if (this.child?.pid && this.checkProcessGroupAlive(this.child.pid)) return;
      const [pidStr, url] = readFileSync(mp, 'utf8').trim().split('\n');
      if (parseInt(pidStr, 10) === this.child?.pid && url === this.wsUrl) rmSync(mp, { force: true });
    } catch { /* unreadable proc table or marker → fail-closed, leave marker for next reap */ }
  }

  // ---- internals -----------------------------------------------------------

  private waitReady(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      let currentReq: ReturnType<typeof httpGet> | undefined;

      const startupStoppedError = (): Error | undefined => {
        if (this.closed) return new Error('engine closed during startup');
        if (this.deadNotified) {
          return new Error(`app-server exited during startup${this.lastStderr ? `\n${this.lastStderr}` : ''}`);
        }
        return undefined;
      };

      const done = (err?: Error, options: { destroyInFlight?: boolean } = {}): void => {
        if (settled) return;
        settled = true;
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = undefined; }
        const req = currentReq;
        currentReq = undefined;
        if (req) {
          if (options.destroyInFlight !== false) {
            req.removeAllListeners();
            req.on('error', () => {});
            try { req.destroy(); } catch { /* */ }
          } else {
            req.removeAllListeners('error');
            req.removeAllListeners('timeout');
            req.on('error', () => {});
            req.once('timeout', () => { try { req.destroy(); } catch { /* */ } });
            req.socket?.unref?.();
            req.once('socket', sock => { sock?.unref?.(); });
          }
        }
        if (this.startupCancel === cancel) this.startupCancel = undefined;
        if (err) reject(err);
        else resolve();
      };

      const cancel = (err: Error): void => {
        done(startupStoppedError() ?? err, { destroyInFlight: !this.closed });
      };
      this.startupCancel = cancel;

      const scheduleRetry = (): void => {
        if (settled) return;
        const stopped = startupStoppedError();
        if (stopped) return done(stopped, { destroyInFlight: !this.closed });
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return done(new Error(`app-server not ready in ${timeoutMs}ms${this.lastStderr ? `\n${this.lastStderr}` : ''}`));
        }
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          attempt();
        }, Math.min(250, remaining));
        retryTimer.unref?.();
      };

      const attempt = (): void => {
        if (settled) return;
        const stopped = startupStoppedError();
        if (stopped) return done(stopped, { destroyInFlight: !this.closed });
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return done(new Error(`app-server not ready in ${timeoutMs}ms${this.lastStderr ? `\n${this.lastStderr}` : ''}`));
        }
        let attemptSettled = false;
        const reqTimeoutMs = Math.min(1500, Math.max(1, remaining));
        const req = httpGet({ host: '127.0.0.1', port: this.port, path: '/readyz', timeout: reqTimeoutMs }, res => {
          if (attemptSettled || settled) {
            res.resume();
            res.destroy();
            return;
          }
          res.resume();
          attemptSettled = true;
          if (currentReq === req) currentReq = undefined;
          // Only an explicit 200 proves readiness; a 404 here can be an
          // unrelated server that reused the port after findFreePort() closed,
          // and accepting it would surface as a WS upgrade 404 race.
          if (res.statusCode === 200) {
            const stoppedNow = startupStoppedError();
            if (stoppedNow) return done(stoppedNow, { destroyInFlight: !this.closed });
            if (Date.now() > deadline) {
              return done(new Error(`app-server not ready in ${timeoutMs}ms${this.lastStderr ? `\n${this.lastStderr}` : ''}`));
            }
            return done();
          }
          scheduleRetry();
        });
        currentReq = req;
        req.once('error', () => {
          if (attemptSettled || settled) return;
          attemptSettled = true;
          if (currentReq === req) currentReq = undefined;
          scheduleRetry();
        });
        req.once('timeout', () => {
          if (attemptSettled || settled) return;
          attemptSettled = true;
          if (currentReq === req) currentReq = undefined;
          req.removeAllListeners('error');
          req.on('error', () => {});
          try { req.destroy(); } catch { /* */ }
          scheduleRetry();
        });
      };

      attempt();
    });
  }

  private connect(timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.closed || this.deadNotified) {
        return reject(new Error(this.closed ? 'engine closed during startup' : 'app-server exited during startup'));
      }
      let settled = false;
      const ws = new WebSocket(this.wsUrl);
      const terminateConnecting = (): void => {
        try { ws.removeAllListeners(); } catch { /* */ }
        try { ws.on('error', () => {}); } catch { /* */ }
        try { ws.terminate(); } catch { /* */ }
      };
      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.startupCancel === cancel) this.startupCancel = undefined;
        if (err) {
          terminateConnecting();
          reject(err);
        } else {
          resolve();
        }
      };
      const cancel = (err: Error): void => {
        finish(this.closed ? new Error('engine closed during startup') : err);
      };
      this.startupCancel = cancel;

      const timer = setTimeout(() => {
        finish(new Error('ws connect timeout'));
      }, timeoutMs);
      timer.unref?.();

      ws.on('open', () => {
        if (settled) {
          terminateConnecting();
          return;
        }
        if (this.closed || this.deadNotified) {
          finish(new Error(this.closed ? 'engine closed during startup' : 'app-server exited during startup'));
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (this.startupCancel === cancel) this.startupCancel = undefined;
        this.ws = ws;
        ws.removeAllListeners('error');
        ws.removeAllListeners('close');
        ws.on('message', (data: RawData) => this.onMessage(rawWsDataToUtf8(data)));
        ws.on('error', (err: Error) => {
          if (this.ws === ws) this.failAll(err);
        });
        ws.on('close', () => {
          if (this.ws === ws && !this.closed) this.failAll(new Error('ws closed'));
        });
        resolve();
      });
      ws.once('error', (err: Error) => {
        if (!settled) finish(err);
      });
      ws.once('close', () => {
        if (!settled) finish(new Error('ws closed during connect'));
      });
    });
  }

  private request(
    method: string,
    params: unknown,
    opts?: { timeoutMs?: number; fatalOnTimeout?: boolean },
    onDispatch?: () => void,
    turnIdentity?: CodexRpcTurnIdentity,
    expectedSteerTurnId?: string,
  ): Promise<any> {
    if (this.closed) return Promise.reject(new Error('codex app-server engine is closed'));
    if (this.deadNotified) return Promise.reject(new Error('codex app-server engine is dead'));
    if ((turnIdentity || method === 'turn/steer')
      && (this.terminalCallbacksPending > 0
        || [...this.pending.values()].some(p => p.method === 'turn/start' || p.method === 'turn/steer'))) {
      return Promise.reject(new Error('concurrent turn/start or turn/steer requests are not allowed'));
    }
    const timeoutMs = opts?.timeoutMs ?? this.opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    const fatalOnTimeout = opts?.fatalOnTimeout !== false; // default fatal
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const onTimeout = () => {
        if (!this.pending.has(id)) return;
        const err = new Error(`codex app-server request '${method}' timed out after ${timeoutMs}ms`);
        if (fatalOnTimeout) {
          // A connected-but-wedged app-server is FATAL for live turns: rejecting
          // just this request would leave the engine + pane alive and every later
          // turn/start would time out again. Route through failAll so ALL inflight
          // requests reject AND onDead fires — the worker then replaces the pane
          // and re-engages on a fresh app-server (P1-5).
          this.failAll(err);
        } else {
          // Non-fatal (the fresh first turn): reject only THIS request and keep
          // the engine alive, so its ambiguity can be resolved against rollout
          // persistence and the viewer can still resume if the turn landed
          // (P1-1). Pre-response native notifications are deliberately not
          // correlated here because an attached TUI can start unrelated turns.
          this.pending.delete(id); reject(err);
        }
      };
      const startTimer = () => {
        const timer = setTimeout(onTimeout, timeoutMs);
        timer.unref?.();
        return timer;
      };
      const timer = startTimer();
      this.pending.set(id, {
        resolve,
        reject,
        timer,
        method,
        resumeTimeout: () => {
          const pending = this.pending.get(id);
          if (!pending) return;
          clearTimeout(pending.timer);
          pending.timer = startTimer();
        },
        ...(turnIdentity ? { turnIdentity: { ...turnIdentity } } : {}),
        ...(expectedSteerTurnId ? { expectedSteerTurnId } : {}),
      });
      // onDispatch fires ONLY after send() succeeds (ws was OPEN + no throw) — the
      // frame is then on the socket, so any later failure is "dispatched" and must
      // be treated as ambiguous, never not-sent (Codex P1-1 boundary).
      try { this.send({ jsonrpc: '2.0', id, method, params }); onDispatch?.(); }
      catch (e) { this.pending.delete(id); clearTimeout(timer); reject(e as Error); }
    });
  }

  private notify(method: string, params?: unknown): void {
    this.send(params !== undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method });
  }

  private respond(id: number | string, result: unknown): void {
    try { this.send({ jsonrpc: '2.0', id, result }); } catch { /* connection gone */ }
  }

  /** Fail a native user-input request by INTERRUPTING its turn instead of
   *  replying. Verified on real traex 0.200.19: replying with either empty
   *  answers or a JSON-RPC error is normalized to `{answers:{}}` and the turn
   *  still completes (the ask is silently skipped). `turn/interrupt` is the only
   *  path that actually stops the turn (status → 'interrupted'); the pending
   *  server request is cancelled along with it, so we do NOT also respond. */
  private interruptTurnFor(id: number | string, params: unknown, reason: string): void {
    const p = (params && typeof params === 'object') ? params as Record<string, unknown> : {};
    const threadId = typeof p.threadId === 'string' ? p.threadId : undefined;
    const turnId = typeof p.turnId === 'string' ? p.turnId : undefined;
    if (!threadId || !turnId) {
      // No turn coordinates to interrupt: fall back to a JSON-RPC error so at
      // least the request does not hang the app-server waiting on a reply.
      this.log(`[codex-rpc] requestUserInput failure without threadId/turnId; replying error (${reason})`);
      this.respondError(id, reason);
      return;
    }
    this.request('turn/interrupt', { threadId, turnId }, { timeoutMs: 10_000, fatalOnTimeout: false })
      .then(() => this.log('[codex-rpc] turn interrupted after requestUserInput failure'))
      .catch(err => {
        // If the interrupt itself errors or times out, the turn is still wedged
        // and we have no other lever. Declare the engine dead so the worker
        // replaces the pane (onDead → restartCliProcess) rather than leaking a
        // permanently stuck turn — the whole point of this failure path.
        this.failAll(new Error(`turn/interrupt failed: ${err instanceof Error ? err.message : String(err)}`));
      });
  }

  /** Reply to a server→client request with a JSON-RPC error. Used only as a
   *  last resort when a failed requestUserInput has no turn to interrupt. */
  private respondError(id: number | string, message: string): void {
    try { this.send({ jsonrpc: '2.0', id, error: { code: -32000, message } }); } catch { /* connection gone */ }
  }

  private serverRequestNativeTurnId(params: unknown): string | undefined {
    if (!params || typeof params !== 'object') return undefined;
    const p = params as Record<string, any>;
    const value = p.turnId ?? p.turn?.id;
    return typeof value === 'string' && value ? value : undefined;
  }

  private userInputRequests = new Map<number | string, { turnId?: string; controller: AbortController }>();

  private resumeTurnStartTimeoutsIfIdle(): void {
    if (this.closed || this.deadNotified || this.userInputRequests.size > 0) return;
    for (const pending of this.pending.values()) {
      if (pending.method === 'turn/start') pending.resumeTimeout();
    }
  }

  private cancelUserInputRequests(turnId?: string): void {
    let removed = false;
    for (const [id, pending] of this.userInputRequests) {
      if (turnId !== undefined && pending.turnId !== turnId) continue;
      this.userInputRequests.delete(id);
      removed = true;
      try { pending.controller.abort(); } catch { /* best effort */ }
    }
    if (removed) this.resumeTurnStartTimeoutsIfIdle();
  }

  private handleOrdinaryServerRequest(msg: Json): void {
    if (this.closed || this.deadNotified) return;
    if (msg.method === 'item/tool/requestUserInput' && this.opts.onRequestUserInput) {
      const requestParams = msg.params;
      if (this.userInputRequests.has(msg.id)) return;
      const p = requestParams && typeof requestParams === 'object' ? requestParams as Json : {};
      if (p.threadId && this.threadId && p.threadId !== this.threadId) {
        this.respondError(msg.id, 'requestUserInput belongs to a different thread');
        return;
      }
      const nativeTurnId = this.serverRequestNativeTurnId(requestParams);
      const identity = nativeTurnId ? this.turnOwners.get(nativeTurnId) : undefined;
      // Some app-server versions hold turn/start's response until the human
      // answers. Its ordinary transport deadline must not expire while a live
      // native question is waiting on the separately bounded Ask deadline.
      for (const pending of this.pending.values()) {
        if (pending.method === 'turn/start') clearTimeout(pending.timer);
      }
      const controller = new AbortController();
      this.userInputRequests.set(msg.id, { turnId: this.serverRequestNativeTurnId(requestParams), controller });
      void Promise.resolve().then(() => this.opts.onRequestUserInput!(requestParams, controller.signal, identity)).then(
        result => { if (!controller.signal.aborted && !this.closed && !this.deadNotified) this.respond(msg.id, result); },
        err => {
          if (controller.signal.aborted || this.closed || this.deadNotified) return;
          const message = err instanceof Error ? err.message : String(err);
          this.log(`[codex-rpc] requestUserInput bridge failed: ${message}; interrupting turn`);
          this.interruptTurnFor(msg.id, requestParams, message);
        },
      ).finally(() => {
        if (this.userInputRequests.get(msg.id)?.controller === controller) {
          this.userInputRequests.delete(msg.id);
          this.resumeTurnStartTimeoutsIfIdle();
        }
      }).catch(err => { if (!controller.signal.aborted) this.failAll(err instanceof Error ? err : new Error(String(err))); });
      return;
    }
    this.respond(msg.id, autoApproval(String(msg.method ?? '')));
  }

  private send(msg: Json): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('app-server ws not open');
    this.ws.send(JSON.stringify(msg));
  }

  private onMessage(line: string): void {
    if (this.closed || this.deadNotified) return;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { return; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const msg = parsed as Json;
    // Response to one of our requests.
    if (typeof msg.id === 'number' && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error !== undefined && msg.error !== null) {
        p.reject(new CodexRpcResponseError(
          typeof msg.error === 'object' && typeof msg.error.code === 'number' ? msg.error.code : undefined,
          typeof msg.error === 'object' ? JSON.stringify(msg.error) : String(msg.error),
          typeof msg.error === 'object' ? msg.error.data : undefined,
        ));
      } else {
        try {
          if (p.turnIdentity) {
            if (p.expectedSteerTurnId) {
              this.bindNativeSteer(msg.result?.turnId, p.expectedSteerTurnId, p.turnIdentity);
            } else {
              const nativeTurnId = String(msg.result?.turn?.id ?? '');
              this.bindNativeTurn(nativeTurnId, p.turnIdentity);
            }
          }
          p.resolve(msg.result);
        } catch (err) {
          p.reject(err as Error);
          this.failAll(err as Error);
        }
      }
      return;
    }
    if ((typeof msg.id === 'number' || typeof msg.id === 'string') && typeof msg.method === 'string') {
      this.handleOrdinaryServerRequest(msg);
      return;
    }
    if (typeof msg.method === 'string') {
      const params = msg.params ?? {};
      const nativeTurnId = String(params.turn?.id ?? params.turnId ?? '');
      if (msg.method === 'turn/started' && nativeTurnId && !this.turnOwners.has(nativeTurnId)) {
        // Pre-response start notifications are not necessarily ours: the
        // attached TUI can start an unrelated local turn on the same thread.
        // Only the turn/start response (or transcript evidence for the special
        // fresh-first path) may establish Botmux ownership.
        this.log(`[codex-rpc] observed unowned turn/started ${nativeTurnId}; awaiting exact response binding`);
        return;
      }
      if (msg.method === 'turn/completed' && nativeTurnId) {
        this.cancelUserInputRequests(nativeTurnId);
        const turn = params.turn ?? {};
        const rawStatus = String(turn.status ?? '').toLowerCase();
        const errorCode = turn.error ? rpcTurnErrorCode(turn.error) : '';
        const failed = !!turn.error || ['failed', 'error'].includes(rawStatus);
        const aborted = ['aborted', 'cancelled', 'canceled', 'interrupted'].includes(rawStatus);
        this.emitTurnTerminal(
          nativeTurnId,
          aborted ? 'aborted' : failed ? 'failed' : 'completed',
          errorCode || undefined,
        );
        return;
      }
      if (['turn/aborted', 'turn/cancelled', 'turn/canceled'].includes(msg.method) && nativeTurnId) {
        this.cancelUserInputRequests(nativeTurnId);
        this.emitTurnTerminal(nativeTurnId, 'aborted', msg.method.replace('turn/', 'rpc_turn_'));
        return;
      }
      if (msg.method === 'thread/compacted'
        || ((msg.method === 'item/started' || msg.method === 'item/completed')
          && params.item?.type === 'contextCompaction')) {
        this.opts.onContextCompacted?.(typeof params.threadId === 'string' ? params.threadId : this.threadId);
        return;
      }
      if (['turn/failed', 'turn/error'].includes(msg.method) && nativeTurnId) {
        this.cancelUserInputRequests(nativeTurnId);
        this.emitTurnTerminal(
          nativeTurnId,
          'failed',
          rpcTurnErrorCode(params.error),
        );
        return;
      }
    }
    // Other notifications (item/mcp events) are rendered by the attached TUI.
  }

  private failAll(err: Error): void {
    const shouldNotifyDead = !this.closed && !this.deadNotified;
    if (shouldNotifyDead) {
      this.deadNotified = true;
    }
    this.cancelStartup(err);
    this.teardownSocket();
    this.cancelUserInputRequests();
    if (this.pending.size) this.log(`[codex-rpc] ${err.message}`);
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
    if (shouldNotifyDead) {
      this.emitAllTurnTerminals('engine-dead', 'rpc_engine_dead');
      try { this.opts.onDead?.(); } catch { /* best effort */ }
    }
  }
}

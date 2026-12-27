#!/usr/bin/env node
/** Long-lived Botmux framed stdin bridge around Qoder CLI's native ACP sessions. */
import { lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { RunnerControlWriter } from './adapters/cli/runner-control-channel.js';
import { MinimaxTurnBudget, parseMinimaxTurnTimeout } from './services/minimax-turn-budget.js';
import { writeMinimaxFinal } from './services/minimax-final-control.js';
import {
  QoderAcpRpcError,
  QoderAcpSession,
  normalizeQoderAcpMcpServers,
  parseQoderIdleTimeout,
  type QoderAcpAvailableCommand,
  type QoderAcpMcpServer,
  type QoderAcpModeId,
  type QoderAcpRuntime,
  type QoderAcpSessionInfo,
  type QoderAcpUsageUpdate,
  type QoderImagePromptBlock,
  type QoderMcpServersInput,
  type QoderPromptBlock,
} from './services/qoder-acp.js';
import {
  boundQoderAvailableCommands,
  compactQoderSessionInfo,
  compactQoderUsageUpdate,
  sanitizeQoderRuntimeMode,
} from './services/qoder-live-notifications.js';
import {
  findQoderBuiltinModel,
  isQoderReasoningEffort,
  normalizeEffortList,
  resolveQoderModelId,
  validateQoderReasoningEffort,
  type QoderAcpModelInfo,
} from './services/qoder-models.js';
import type { QoderConfigResult, QoderModeResult } from './types.js';
import { QoderCotCollector, batchQoderCotEntries } from './services/qoder-cot.js';
import { bindQoderTurnBudget, createQoderUserInputHandler } from './services/qoder-user-input.js';
import {
  QODER_VISION_MAX_IMAGE_BYTES,
  QODER_VISION_MAX_IMAGES,
  QODER_VISION_MAX_TOTAL_BYTES,
  loadQoderLocalImages,
  parseQoderLocalImagePaths,
} from './services/qoder-vision.js';
import { isIgnorableStreamError } from './utils/stdio-epipe-guard.js';

const FRAME_PREFIX = '::botmux-qodercli:';
const MAX_INPUT_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_MCP_SERVERS_JSON_BYTES = 64 * 1024;
const SHUTDOWN_HARD_TIMEOUT_MS = 8_000;
const ALLOWED_IMAGE_MIME_TYPES = new Set<string>([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_IMAGE_URI_CHARS = 2048;
const VALID_PERMISSION_MODES = new Set<string>(['default', 'acceptEdits', 'auto', 'dontAsk', 'yolo']);

const output = new RunnerControlWriter();
const values = new Map<string, string>();
const pluginDirs: string[] = [];
const addDirs: string[] = [];
const seenAddDirs = new Set<string>();
let yoloFlag = false;
let forkSessionFlag = false;
let effortOptionalFlag = false;

// CLI dispatch keeps the hidden token in argv when re-execing a standalone binary.
const argOffset = process.argv[2] === '__qoder-runner' ? 3 : 2;
for (let i = argOffset; i < process.argv.length; ) {
  const key = process.argv[i];
  if (key === '--yolo') {
    yoloFlag = true;
    i += 1;
    continue;
  }
  if (key === '--fork-session') {
    forkSessionFlag = true;
    i += 1;
    continue;
  }
  if (key === '--effort-optional') {
    effortOptionalFlag = true;
    i += 1;
    continue;
  }
  const value = process.argv[i + 1];
  if (value === undefined) {
    output.error('Invalid qoder runner arguments\n');
    process.exit(2);
  }
  if (key === '--plugin-dir') {
    if (value.trim()) pluginDirs.push(resolve(value));
    i += 2;
    continue;
  }
  if (key === '--add-dir') {
    const trimmed = value.trim();
    if (!trimmed || /[\x00-\x1f\x7f]/.test(value) || trimmed.startsWith('-')) {
      output.error('qoder runner: invalid --add-dir\n');
      process.exit(2);
    }
    const resolvedDir = resolve(trimmed);
    if (!seenAddDirs.has(resolvedDir)) {
      seenAddDirs.add(resolvedDir);
      addDirs.push(resolvedDir);
    }
    i += 2;
    continue;
  }
  if (![
    '--qoder-bin',
    '--config-dir',
    '--cwd',
    '--native-session-id',
    '--model',
    '--effort',
    '--permission-mode',
    '--append-system-prompt',
    '--turn-timeout-ms',
    '--idle-timeout-ms',
    '--mcp-servers-json',
  ].includes(key)) {
    output.error('Invalid qoder runner arguments\n');
    process.exit(2);
  }
  values.set(key, value);
  i += 2;
}

const executable = values.get('--qoder-bin');
const rawPermissionMode = values.get('--permission-mode') ?? (yoloFlag ? 'yolo' : 'yolo');
const permissionMode = (yoloFlag && !values.has('--permission-mode') ? 'yolo' : rawPermissionMode) as QoderAcpModeId;

let timeoutMs: number | undefined;
let idleTimeoutMs: number;
try {
  timeoutMs = parseMinimaxTurnTimeout(values.get('--turn-timeout-ms'));
} catch {
  output.error('qoder runner: invalid --turn-timeout-ms (expected an integer from 1 to 2147483647)\n');
  process.exit(2);
}
try {
  idleTimeoutMs = parseQoderIdleTimeout(values.get('--idle-timeout-ms'));
} catch {
  output.error('qoder runner: invalid --idle-timeout-ms (expected an integer from 0 to 2147483647)\n');
  process.exit(2);
}
if (!executable || !VALID_PERMISSION_MODES.has(permissionMode)) {
  output.error('qoder runner: missing --qoder-bin or invalid --permission-mode\n');
  process.exit(2);
}
if (forkSessionFlag && !values.get('--native-session-id')?.trim()) {
  output.error('qoder runner: --fork-session requires --native-session-id\n');
  process.exit(2);
}

const rawMcpServersJson = values.get('--mcp-servers-json') ?? process.env.BOTMUX_QODER_MCP_SERVERS_JSON;
// Scrub immediately so no helper or child process in this runner can inherit dynamic MCP secrets.
delete process.env.BOTMUX_QODER_MCP_SERVERS_JSON;
let mcpServers: QoderAcpMcpServer[] | undefined;
if (rawMcpServersJson !== undefined && rawMcpServersJson.trim() !== '') {
  if (Buffer.byteLength(rawMcpServersJson, 'utf8') > MAX_MCP_SERVERS_JSON_BYTES) {
    output.error('qoder runner: --mcp-servers-json exceeds limit\n');
    process.exit(2);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawMcpServersJson);
  } catch {
    // Do not echo SyntaxError.message: V8/Bun include raw JSON snippets that may contain headers/tokens.
    output.error('qoder runner: invalid --mcp-servers-json (invalid JSON)\n');
    process.exit(2);
  }
  if (!parsed || typeof parsed !== 'object') {
    output.error('qoder runner: invalid --mcp-servers-json (expected JSON object or array)\n');
    process.exit(2);
  }
  try {
    mcpServers = normalizeQoderAcpMcpServers(parsed as QoderMcpServersInput);
  } catch (err) {
    output.error(`qoder runner: invalid --mcp-servers-json (${err instanceof Error ? err.message : String(err)})\n`);
    process.exit(2);
  }
}

const cwd = resolve(values.get('--cwd') ?? process.cwd());
const rawConfigDir = values.get('--config-dir')?.trim();
const configDir = rawConfigDir ? resolve(rawConfigDir) : undefined;
const appendSystemPrompt = values.get('--append-system-prompt');

const nativeEnv: NodeJS.ProcessEnv = {
  ...process.env,
  ...(configDir ? { QODER_CONFIG_DIR: configDir } : {}),
};
// Keep dynamic MCP server configs (which may hold headers/tokens) out of the child's ambient env.
delete nativeEnv.BOTMUX_QODER_MCP_SERVERS_JSON;

const extraCliArgs: string[] = [];
if (configDir) extraCliArgs.push('--config-dir', configDir);
if (appendSystemPrompt !== undefined && appendSystemPrompt.length > 0) {
  if (appendSystemPrompt.startsWith('-')) {
    extraCliArgs.push(`--append-system-prompt=${appendSystemPrompt}`);
  } else {
    extraCliArgs.push('--append-system-prompt', appendSystemPrompt);
  }
}
for (const dir of pluginDirs) extraCliArgs.push('--plugin-dir', dir);
for (const dir of addDirs) extraCliArgs.push('--add-dir', dir);

/** Emit an OSC 7501 Program Status Protocol report via RunnerControlWriter. */
function emitProgramStatus(state: 'idle' | 'working'): void {
  output.programStatus(state, 'qodercli');
}

let nativeSessionId = values.get('--native-session-id')?.trim() || undefined;
let observedModeId: string | undefined;
let hasPublishedReasoningEffort = false;
let lastPublishedReasoningEffort: string | null | undefined;
let lastPublishedRuntimeKey: string | undefined;
let lastPublishedAvailableCommandsKey: string | undefined;
let lastPublishedUsageKey: string | undefined;
let lastPublishedSessionInfoKey: string | undefined;

function publishRuntime(runtime: QoderAcpRuntime, modeOverride?: string): void {
  if (closing || !nativeSessionId) return;
  const mode = sanitizeQoderRuntimeMode(modeOverride ?? observedModeId ?? session.getState().currentModeId);
  if (runtime.model === undefined && runtime.reasoningEffort === undefined && mode === undefined) return;
  const payload = {
    threadId: nativeSessionId,
    ...runtime,
    ...(mode !== undefined ? { mode } : {}),
  };
  const key = JSON.stringify(payload);
  if (key === lastPublishedRuntimeKey) return;
  lastPublishedRuntimeKey = key;
  output.marker('runtime', payload);
}

function publishAvailableCommands(commands: readonly QoderAcpAvailableCommand[]): void {
  if (closing || !nativeSessionId) return;
  const bounded = boundQoderAvailableCommands(commands);
  if (bounded === undefined) return;
  const payload = {
    threadId: nativeSessionId,
    commands: bounded,
  };
  const key = JSON.stringify(payload);
  if (key === lastPublishedAvailableCommandsKey) return;
  lastPublishedAvailableCommandsKey = key;
  output.marker('available_commands', payload);
}

function publishReasoningEffort(reasoningEffort: string | null): void {
  if (closing || !nativeSessionId) return;
  if (hasPublishedReasoningEffort && lastPublishedReasoningEffort === reasoningEffort) return;
  hasPublishedReasoningEffort = true;
  lastPublishedReasoningEffort = reasoningEffort;
  output.marker('reasoning_observed', { nativeSessionId, reasoningEffort });
}

function publishUsageUpdate(usage: QoderAcpUsageUpdate): void {
  if (closing || !nativeSessionId) return;
  const compact = compactQoderUsageUpdate(usage);
  if (!compact) return;
  const payload = {
    threadId: nativeSessionId,
    ...compact,
  };
  const key = JSON.stringify(payload);
  if (key === lastPublishedUsageKey) return;
  lastPublishedUsageKey = key;
  output.marker('usage_update', payload);
}

function publishSessionInfo(info: QoderAcpSessionInfo): void {
  if (closing || !nativeSessionId) return;
  const compact = compactQoderSessionInfo(info);
  if (!compact) return;
  const payload = {
    threadId: nativeSessionId,
    ...compact,
  };
  const key = JSON.stringify(payload);
  if (key === lastPublishedSessionInfoKey) return;
  lastPublishedSessionInfoKey = key;
  output.marker('session_info', payload);
}

const initialModel = values.get('--model') ? resolveQoderModelId(values.get('--model')!) || undefined : undefined;
const rawInitialEffort = values.get('--effort')?.trim();
const initialBuiltin = initialModel ? findQoderBuiltinModel(initialModel) : undefined;
const initialEffort = rawInitialEffort && !(effortOptionalFlag
  && initialBuiltin?.verifiedReasoningEfforts !== undefined
  && !validateQoderReasoningEffort(rawInitialEffort, initialBuiltin.verifiedReasoningEfforts).ok)
  ? rawInitialEffort.toLowerCase()
  : undefined;

const session = new QoderAcpSession({
  executable,
  cwd,
  env: nativeEnv,
  extraCliArgs,
  ...(mcpServers?.length ? { mcpServers } : {}),
  additionalDirectories: addDirs.length > 0 ? addDirs : undefined,
  nativeSessionId,
  // #4356 的 fork 会话标志与 #4358 的启动模型别名解析/effort 校验同时保留。
  forkSession: forkSessionFlag,
  model: initialModel,
  effort: initialEffort,
  effortOptional: effortOptionalFlag,
  modeId: permissionMode,
  idleTimeoutMs,
  onSession(sessionId) {
    // Publish immediately so a mid-turn runner crash still preserves this session for resume.
    if (nativeSessionId === sessionId) return;
    nativeSessionId = sessionId;
    observedModeId = undefined;
    hasPublishedReasoningEffort = false;
    lastPublishedReasoningEffort = undefined;
    lastPublishedRuntimeKey = undefined;
    lastPublishedAvailableCommandsKey = undefined;
    lastPublishedUsageKey = undefined;
    lastPublishedSessionInfoKey = undefined;
    if (!closing) output.marker('thread', { threadId: sessionId });
  },
  onStateChange(state) {
    const prevMode = observedModeId;
    observedModeId = sanitizeQoderRuntimeMode(state.currentModeId);
    if (observedModeId !== prevMode && observedModeId !== undefined) {
      const runtimeFromState: QoderAcpRuntime = {
        ...(state.currentModelId && state.currentModelId.length <= 256 ? { model: state.currentModelId } : {}),
        ...(state.currentReasoningEffort && isQoderReasoningEffort(state.currentReasoningEffort)
          ? { reasoningEffort: state.currentReasoningEffort }
          : {}),
      };
      publishRuntime(runtimeFromState, observedModeId);
    }
    // Publish explicit `null` when a session reports configOptions without any
    // reasoning_effort control (e.g., models that do not support reasoning effort).
    if (
      !closing
      && nativeSessionId
      && state.configOptions.length > 0
      && state.currentReasoningEffort === undefined
      && !state.configOptions.some(opt => opt.id === 'reasoning_effort' || opt.category === 'thought_level')
    ) {
      publishReasoningEffort(null);
    }
  },
  onRuntime(runtime) {
    publishRuntime(runtime);
  },
  onReasoningEffort(reasoningEffort) {
    publishReasoningEffort(reasoningEffort);
  },
  onAvailableCommands(commands) {
    publishAvailableCommands(commands);
  },
  onSessionInfo(info) {
    publishSessionInfo(info);
  },
  onUsageUpdate(usage) {
    publishUsageUpdate(usage);
  },
  onWarning(warning) {
    // qoder-vision diagnostics carry their own tag; keep them on that channel
    // instead of prefixing the generic mcp-gateway label (which misleads triage).
    const visionMatch = /^\[qoder-vision\]\s*([\s\S]*)$/.exec(warning);
    if (visionMatch) {
      output.error(`[qoder-vision] WARN ${visionMatch[1]}\n`);
      return;
    }
    // Non-fatal gateway reconcile diagnostic (the turn still runs; the
    // gateway entry may be absent, e.g. a refused symlink path).
    output.error(`[mcp-gateway] WARN ${warning}\n`);
  },
});

const MAX_PIPELINED_TURNS = 16;

interface QueuedTurn {
  readonly kind: 'prompt' | 'message' | 'compact';
  content: string;
  images?: QoderImagePromptBlock[];
  localImages?: string[];
  turnId?: string;
  dispatchAttempt?: number;
}

interface SettledOutcome {
  content: string;
  errorCode?: string;
  startedAtMs: number;
  completedAtMs: number;
  latestUsage?: QoderAcpUsageUpdate;
  sessionInfo?: QoderAcpSessionInfo;
  displayMessage?: string;
  trailingCot?: ReturnType<QoderCotCollector['flush']>;
}

interface TurnSlot {
  readonly turn: QueuedTurn;
  readonly controller: AbortController;
  /** True when this slot was dispatched behind an already-active head. A late
   *  rejection/collateral cancel can then find it promoted to head, but it is
   *  still safe to requeue exactly once. */
  readonly wasPipelined: boolean;
  /** True once `session.runTurn()` has actually been invoked for this slot.
   *  A slot still awaiting pre-turn image capability open() has not reached
   *  the ACP wire yet and must be aborted directly even if `session.cancel()`
   *  signalled a sibling turn. */
  dispatchedToSession: boolean;
  activated: boolean;
  /** Any ACP update or interaction is execution evidence: a later error must
   *  fail closed rather than replay potentially side-effecting work. */
  executionEvidence: boolean;
  /** Safe recovery keeps the slot at its original FIFO position. An awaiting
   *  placeholder has no live execution; a retrying slot is its one sequential
   *  replacement and still blocks later finals until it settles. */
  recoveryState?: 'awaiting_retry' | 'retrying';
  startedAtMs: number;
  interrupted: boolean;
  cot?: QoderCotCollector;
  cotGen?: number;
  budget?: MinimaxTurnBudget;
  budgetInteractionHandler?: (waiting: boolean) => void;
  /** Buffered display/CoT emits produced after activation while the preceding head
   *  slot is still flushing its final microtask, preserving strict wire ordering. */
  pendingOutputs: Array<() => void>;
  settled?: SettledOutcome;
}

interface DeferredQoderConfig {
  model?: string;
  effort?: string;
  effortOptional?: boolean;
  /** Only the newest intent owns the patch; older requests settle as superseded. */
  requestId: string;
  /** Set when a newer request wins while this patch is already applying. */
  superseded?: boolean;
  /** Set by qoder_control_cancel; after an in-flight RPC, compensate before error. */
  cancelled?: boolean;
}

interface DeferredQoderMode {
  mode: QoderAcpModeId;
  /** Only the newest mode intent owns this independent slot; older mode requests settle as superseded. */
  requestId: string;
  /** Set when a newer mode request wins while this mode patch is already applying. */
  superseded?: boolean;
  /** Set by qoder_control_cancel; after an in-flight RPC, compensate before error. */
  cancelled?: boolean;
}

const inFlight: TurnSlot[] = [];
const queue: QueuedTurn[] = [];
const cancelledLocalQueue: QueuedTurn[] = [];
let emittedWorking = false;
let preTurnDrainPending = false;
let postTurnDrainPending = false;
let pendingControlCommands = 0;
let cancellingAll = false;
let pipelineDisabledForConnection = false;
let startupForkPending = forkSessionFlag;
let startupForkAbort: AbortController | undefined;
const shutdownController = new AbortController();
let closing = false;
let shutdownExiting = false;
let shutdownForceRequested = false;
let shutdownHardTimer: ReturnType<typeof setTimeout> | undefined;
let configUpdateTail: Promise<void> = Promise.resolve();
let deferredConfig: DeferredQoderConfig | undefined;
let applyingConfig: DeferredQoderConfig | undefined;
let deferredMode: DeferredQoderMode | undefined;
let applyingMode: DeferredQoderMode | undefined;
const controlCancels = new Map<string, AbortController>();
const controlSnapshots = new Map<string, {
  kind: 'config' | 'mode';
  previousModelId?: string;
  previousEffort?: string;
  previousModeId?: string;
}>();
let buffer = '';
let bufferBytes = 0;
let discardingOversized = false;
const prompt = () => output.line('›');
let displayLineStart = true;

function isRunnerBusy(): boolean {
  return inFlight.length > 0 || preTurnDrainPending || postTurnDrainPending;
}

// Prefix every displayed line and strip control bytes so model text can neither clear readyPattern nor forge OSC frames.
function displayText(text: string): void {
  for (const piece of text.replace(/\r/g, '').split(/(\n)/)) {
    if (!piece) continue;
    if (displayLineStart) output.display('│ ');
    output.display(piece.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ch => (ch === '\x1b' ? '␛' : '')));
    displayLineStart = piece === '\n';
  }
}

function finishDisplay(): void {
  if (!displayLineStart) output.line();
  displayLineStart = true;
}

function restoreStdinRawMode(): void {
  try {
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
      process.stdin.setRawMode(false);
    }
  } catch {
    // Ignore EIO/EBADF when the controlling TTY has already detached.
  }
}

function finalizeShutdown(force = false): void {
  if (force) {
    if (shutdownForceRequested) return;
    shutdownForceRequested = true;
    shutdownExiting = true;
    if (shutdownHardTimer) {
      clearTimeout(shutdownHardTimer);
      shutdownHardTimer = undefined;
    }
    void session.close(false).catch(() => {}).finally(() => {
      restoreStdinRawMode();
      process.exit(0);
    });
    return;
  }
  // Idempotent across overlapping SIGTERM/SIGHUP/stdin-EOF events.
  if (shutdownExiting) return;
  shutdownExiting = true;
  shutdownHardTimer = setTimeout(() => {
    shutdownHardTimer = undefined;
    finalizeShutdown(true);
  }, SHUTDOWN_HARD_TIMEOUT_MS);
  shutdownHardTimer.unref?.();
  void session.close(true).catch(() => {}).finally(() => {
    if (shutdownHardTimer) {
      clearTimeout(shutdownHardTimer);
      shutdownHardTimer = undefined;
    }
    restoreStdinRawMode();
    process.exit(0);
  });
}

function emitOrBuffer(slot: TurnSlot, fn: () => void): void {
  if (inFlight[0] === slot) {
    fn();
  } else {
    slot.pendingOutputs.push(fn);
  }
}

function flushPendingSlotOutputs(slot: TurnSlot): void {
  if (slot.pendingOutputs.length === 0) return;
  const callbacks = slot.pendingOutputs.splice(0, slot.pendingOutputs.length);
  for (const fn of callbacks) {
    fn();
  }
}

function isPipelineBusyFallbackError(error: unknown): boolean {
  if (error instanceof QoderAcpRpcError) {
    // Protocol-level request/method/parameter rejection happens before prompt
    // execution. Generic server errors (-32000/-32001) carry no such guarantee:
    // only an explicit busy/unsupported message may authorize a retry.
    if (error.code === -32600 || error.code === -32601 || error.code === -32602) return true;
    return /busy|already.*running|in progress|concurrent|unsupported|not supported/i.test(error.message);
  }
  return error instanceof Error && error.message === 'qoder_acp_busy';
}

/** A slot with neither activation nor any execution evidence has no known model
 *  side effects, so confirmed collateral cancellation is safe to resend. */
function slotNeverExecuted(slot: TurnSlot, controller: AbortController): boolean {
  return !slot.activated && !slot.executionEvidence && !slot.interrupted && !controller.signal.aborted;
}

/** Session-wide cancel driven by a sibling's abort surfaces as a generic abort
 *  error (the runner slot's own controller was not aborted). */
function isCollateralAbortError(error: unknown): boolean {
  if (error instanceof Error) {
    if (error.message === 'qoder_acp_aborted' || error.message === 'qoder_acp_cancelled') return true;
    return /session cancel|cancelled|aborted/i.test(error.message);
  }
  return false;
}

/** Keep a safe-to-retry slot at its original position in the FIFO chain. Later
 *  native slots may finish execution, but their outputs/finals stay buffered
 *  behind this placeholder until its single sequential retry has settled. */
function deferSlotForOrderedRetry(slot: TurnSlot): void {
  if (!inFlight.includes(slot)) return;
  slot.recoveryState = 'awaiting_retry';
  void pump();
}

function canPipelineNextTurn(): boolean {
  if (closing || startupForkPending || cancellingAll) return false;
  if (preTurnDrainPending || postTurnDrainPending) return false;
  if (pendingControlCommands > 0) return false;
  if (deferredConfig || deferredMode || applyingConfig || applyingMode) return false;
  if (idleTimeoutMs === 0) return false;
  if (pipelineDisabledForConnection) return false;
  if (!session.supportsPromptQueueing()) return false;
  if (inFlight.length === 0 || inFlight.length >= MAX_PIPELINED_TURNS) return false;
  if (queue.length === 0) return false;
  const nextTurn = queue[0]!;
  if (nextTurn.kind === 'compact') return false;
  if (inFlight.some(slot => slot.recoveryState || slot.turn.kind === 'compact' || slot.interrupted || slot.controller.signal.aborted)) {
    return false;
  }
  return true;
}

function emitCancelledLocalTurn(turn: QueuedTurn): void {
  if (closing) return;
  const now = Date.now();
  const message = 'Qoder CLI 本轮执行已中断。';
  finishDisplay();
  displayText(message);
  finishDisplay();
  writeMinimaxFinal(output, {
    content: message,
    errorCode: 'cancelled',
    ...(turn.turnId ? { turnId: turn.turnId } : {}),
    ...(turn.dispatchAttempt !== undefined ? { dispatchAttempt: turn.dispatchAttempt } : {}),
    startedAtMs: now,
    completedAtMs: now,
  });
}

function flushCancelledLocalQueue(): void {
  while (cancelledLocalQueue.length > 0) {
    const turn = cancelledLocalQueue.shift()!;
    emitCancelledLocalTurn(turn);
  }
}

function finishBatchIdle(): void {
  if (closing) return;
  finishDisplay();
  prompt();
  emitProgramStatus('idle');
  emittedWorking = false;
}

/** Cooperatively cancel all in-flight turns via ACP `session/cancel` so the warm
 *  subprocess survives for subsequent turns, and snapshot any already-queued
 *  local turns to settle as `cancelled` in strict FIFO order after the in-flight
 *  batch drains (never cancelling brand-new turns that arrive after this stop). */
function cancelActiveTurns(): void {
  if (closing) return;
  const hasQueuedLocal = !startupForkPending && queue.length > 0;
  if (inFlight.length === 0 && !hasQueuedLocal) return;

  if (hasQueuedLocal) {
    cancelledLocalQueue.push(...queue.splice(0, queue.length));
  }

  if (inFlight.length === 0) {
    // Only pre-turn / post-turn drain is active with queued turns (or idle queue):
    // if no drain is running, settle immediately; otherwise the drain will flush
    // cancelledLocalQueue right before launching or returning to idle.
    if (!preTurnDrainPending && !postTurnDrainPending) {
      flushCancelledLocalQueue();
      cancellingAll = false;
      finishBatchIdle();
    } else {
      cancellingAll = true;
    }
    return;
  }

  cancellingAll = true;
  for (const slot of inFlight) {
    if (slot.settled !== undefined) continue;
    slot.interrupted = true;
    // Fence CoT immediately so late session/update chunks arriving during
    // cooperative session/cancel cannot emit into the aborted turn.
    if (slot.cot && slot.cotGen !== undefined) slot.cot.abort(slot.cotGen);
    // Dispose turn budget immediately so unwinding an Ask wait during cancel
    // cannot resume the timer and misclassify user cancel as turn_budget_exhausted.
    slot.budget?.dispose();
    slot.pendingOutputs.length = 0;
    if (slot.recoveryState === 'awaiting_retry') {
      // The original execution is already confirmed rejected/cancelled and no
      // retry is live. Settle the placeholder itself; never leave /stop waiting
      // for a replacement that will now never be launched.
      const now = Date.now();
      const message = 'Qoder CLI 本轮执行已中断。';
      slot.recoveryState = undefined;
      slot.settled = {
        content: message,
        errorCode: 'cancelled',
        startedAtMs: slot.startedAtMs,
        completedAtMs: now,
        displayMessage: message,
      };
    }
  }
  const signalled = session.cancel();
  for (const slot of inFlight) {
    if (slot.settled !== undefined || slot.controller.signal.aborted) continue;
    // Even when `session.cancel()` signalled an already-dispatched turn, any
    // slot that has not yet reached `session.runTurn()` (e.g. awaiting pre-turn
    // `session.open()` for localImages) must still be aborted directly so it
    // never proceeds to dispatch a real `session/prompt` after cancellation.
    if (!signalled || !slot.dispatchedToSession) {
      slot.controller.abort('cancelled');
    }
  }
  // An awaiting placeholder has no promise left whose finally could drive the
  // drain, so /stop must flush any newly settled FIFO prefix explicitly.
  flushSettledInFlightHead();
}

function buildTurnPromptBlocks(turn: QueuedTurn): { content?: string; prompt?: QoderPromptBlock[] } {
  if (!turn.images || turn.images.length === 0) {
    return { content: turn.content };
  }
  const blocks: QoderPromptBlock[] = [
    { type: 'text', text: turn.content },
    ...turn.images,
  ];
  return { prompt: blocks };
}

function flushSettledInFlightHead(): void {
  while (inFlight.length > 0 && inFlight[0]!.settled !== undefined) {
    const slot = inFlight[0]!;
    const settled = slot.settled!;
    if (!closing) {
      if (settled.errorCode !== 'cancelled' && settled.errorCode !== 'turn_budget_exhausted') {
        flushPendingSlotOutputs(slot);
      } else {
        slot.pendingOutputs.length = 0;
      }
      if (settled.latestUsage) publishUsageUpdate(settled.latestUsage);
      if (settled.sessionInfo) publishSessionInfo(settled.sessionInfo);
      if (settled.trailingCot && settled.trailingCot.length > 0) {
        const cotEnvelope = {
          ...(slot.turn.turnId ? { turnId: slot.turn.turnId } : {}),
          ...(slot.turn.dispatchAttempt !== undefined ? { dispatchAttempt: slot.turn.dispatchAttempt } : {}),
        };
        try {
          for (const batch of batchQoderCotEntries(settled.trailingCot, cotEnvelope)) {
            output.marker('cot', {
              entries: batch,
              ...cotEnvelope,
            });
          }
        } catch { /* ignore */ }
      }
      if (settled.displayMessage) {
        finishDisplay();
        displayText(settled.displayMessage);
        finishDisplay();
      } else {
        finishDisplay();
      }
      writeMinimaxFinal(output, {
        content: settled.content,
        ...(settled.errorCode ? { errorCode: settled.errorCode } : {}),
        ...(slot.turn.turnId ? { turnId: slot.turn.turnId } : {}),
        ...(slot.turn.dispatchAttempt !== undefined ? { dispatchAttempt: slot.turn.dispatchAttempt } : {}),
        startedAtMs: settled.startedAtMs,
        completedAtMs: settled.completedAtMs,
      });
    }
    inFlight.shift();
    // Flush any buffered head outputs of the newly promoted slot strictly AFTER
    // the previous slot's final marker.
    if (!closing && inFlight.length > 0 && inFlight[0]!.settled === undefined) {
      flushPendingSlotOutputs(inFlight[0]!);
    }
  }

  if (inFlight.length === 0) {
    void onInFlightDrained();
  } else if (!closing && (queue.length > 0 || inFlight.some(slot => slot.recoveryState === 'awaiting_retry'))) {
    void pump();
  }
}

async function onInFlightDrained(): Promise<void> {
  if (postTurnDrainPending || inFlight.length > 0) return;
  postTurnDrainPending = true;
  try {
    if (!closing) {
      if (cancelledLocalQueue.length > 0) {
        flushCancelledLocalQueue();
      }
      cancellingAll = false;

      if (!session.isConnected()) {
        pipelineDisabledForConnection = false;
      }

      if (pendingControlCommands > 0) {
        await configUpdateTail.catch(() => {});
      }
      while ((deferredConfig || deferredMode) && !closing) {
        if (deferredConfig && !closing) {
          await applyDeferredConfigIfNeeded();
        }
        if (deferredMode && !closing) {
          await applyDeferredModeIfNeeded();
        }
      }
    }
  } finally {
    postTurnDrainPending = false;
  }

  if (closing) {
    if (!isRunnerBusy() && !startupForkPending) finalizeShutdown();
    return;
  }

  if (cancelledLocalQueue.length > 0) {
    flushCancelledLocalQueue();
    cancellingAll = false;
  }

  finishDisplay();
  if (queue.length > 0) {
    void pump();
    return;
  }
  finishBatchIdle();
}

function launchSlot(turn: QueuedTurn, recovery?: { placeholder: TurnSlot }): void {
  const replaceIndex = recovery ? inFlight.indexOf(recovery.placeholder) : -1;
  if (recovery && replaceIndex !== 0) return;
  const controller = new AbortController();
  // A recovery retry is sequential execution behind no live native head, even
  // though its placeholder remains in the output-order chain.
  const wasPipelined = recovery ? false : inFlight.length > 0;
  const slot: TurnSlot = {
    turn,
    controller,
    wasPipelined,
    dispatchedToSession: false,
    activated: false,
    executionEvidence: false,
    ...(recovery ? { recoveryState: 'retrying' as const } : {}),
    startedAtMs: Date.now(),
    interrupted: false,
    pendingOutputs: [],
  };
  if (recovery) inFlight[replaceIndex] = slot;
  else inFlight.push(slot);

  const cotEnvelope = {
    ...(turn.turnId ? { turnId: turn.turnId } : {}),
    ...(turn.dispatchAttempt !== undefined ? { dispatchAttempt: turn.dispatchAttempt } : {}),
  };

  const emitCotForSlot = (entries: ReturnType<QoderCotCollector['observe']>) => {
    if (closing || slot.interrupted || controller.signal.aborted || entries.length === 0) return;
    emitOrBuffer(slot, () => {
      if (closing || slot.interrupted || controller.signal.aborted) return;
      for (const batch of batchQoderCotEntries(entries, cotEnvelope)) {
        output.marker('cot', {
          entries: batch,
          ...cotEnvelope,
        });
      }
    });
  };

  const userInputHandler = createQoderUserInputHandler({
    sessionId: nativeEnv.BOTMUX_SESSION_ID ?? '',
    larkAppId: nativeEnv.BOTMUX_LARK_APP_ID ?? '',
    chatId: nativeEnv.BOTMUX_CHAT_ID ?? '',
    rootMessageId: nativeEnv.BOTMUX_ROOT_MESSAGE_ID,
    originTurnId: turn.turnId,
    originDispatchAttempt: turn.dispatchAttempt,
    env: nativeEnv,
  });

  const armSlotBudget = () => {
    if (slot.budget) return;
    const budget = new MinimaxTurnBudget(timeoutMs, () => {
      if (slot.cot && slot.cotGen !== undefined) slot.cot.abort(slot.cotGen);
      controller.abort('turn_budget_exhausted');
    });
    slot.budget = budget;
    slot.budgetInteractionHandler = bindQoderTurnBudget(budget, controller.signal);
  };
  // Preserve the old head-turn contract: cold open/resume belongs to the total
  // turn budget. Only a genuinely pipelined successor waits for activation.
  if (!wasPipelined) armSlotBudget();

  // Resolve local image paths directly at the runner boundary right before
  // session.runTurn so multi-MB base64 payloads never traverse tmux send-keys
  // or linger in the pending queue. Invalid/unsafe images degrade safely with
  // stderr diagnostics while the text turn still runs. Native image blocks are
  // only emitted when initialize advertised promptCapabilities.image; older
  // qodercli stays on the text + local-path fallback (the pre-vision behavior).
  // The ACP connection is opened lazily by the first runTurn, so await its
  // open here to read the negotiated capability before deciding to load bytes.
  void (async () => {
    if (turn.localImages && turn.localImages.length > 0) {
      // Resolve the negotiated image capability without perturbing launch
      // ordering. On a warm connection the capability is already known from
      // initialize: reading it directly keeps this IIFE synchronous up to
      // runTurn, so a same-batch pipelined successor cannot overtake or hit
      // qoder_acp_busy from a redundant open(). On a cold connection we open
      // once to learn the cap; a failed open is NOT a verdict (leave the
      // capability unknown and load anyway — the send-time connection gate
      // filters on whichever reconnect actually sends the prompt).
      let imageCapable: boolean | undefined;
      if (session.isConnected()) {
        imageCapable = session.supportsImagePrompt();
      } else if (!closing && !slot.interrupted && !controller.signal.aborted) {
        try {
          await session.open(controller.signal);
          if (session.isConnected()) imageCapable = session.supportsImagePrompt();
        } catch {
          imageCapable = undefined;
        }
      }
      if (!controller.signal.aborted && !slot.interrupted && !closing) {
        if (imageCapable === false) {
          output.error('[qoder-vision] WARN skipping local images: qodercli did not advertise promptCapabilities.image; using text path\n');
        } else {
          const warnVision = (warning: string) => {
            output.error(`[qoder-vision] WARN ${warning}\n`);
          };
          const contained = filterContainedLocalImages(turn.localImages, warnVision);
          const remainingSlots = Math.max(0, QODER_VISION_MAX_IMAGES - (turn.images?.length ?? 0));
          const existingBytes = (turn.images ?? []).reduce((sum, img) => sum + decodedBase64ByteLength(img.data), 0);
          const remainingBytes = Math.max(0, QODER_VISION_MAX_TOTAL_BYTES - existingBytes);
          if (contained.length > 0 && remainingSlots > 0 && remainingBytes > 0) {
            const loaded = loadQoderLocalImages(contained, {
              maxImages: remainingSlots,
              maxTotalBytes: remainingBytes,
              onWarning: warnVision,
            });
            if (loaded.length > 0) {
              turn.images = [...(turn.images ?? []), ...loaded];
            }
          }
        }
      }
      turn.localImages = undefined;
    }

    if (closing || slot.interrupted || controller.signal.aborted) {
      if (slot.cot && slot.cotGen !== undefined) slot.cot.abort(slot.cotGen);
      slot.budget?.dispose();
      slot.budget = undefined;
      slot.budgetInteractionHandler = undefined;
      slot.pendingOutputs.length = 0;
      if (slot.settled === undefined) {
        if (closing) {
          slot.settled = {
            content: '',
            startedAtMs: slot.startedAtMs,
            completedAtMs: Date.now(),
          };
        } else {
          const errorCode = slot.interrupted
            ? 'cancelled'
            : controller.signal.reason === 'turn_budget_exhausted'
              ? 'turn_budget_exhausted'
              : 'cancelled';
          const message = errorCode === 'turn_budget_exhausted'
            ? `Qoder CLI 单轮总预算已耗尽（${timeoutMs}ms）。模型输出和工具进度不会重置此预算；可在机器人设置中调大或清空单轮总预算后重新拉起会话。`
            : 'Qoder CLI 本轮执行已中断。';
          slot.settled = {
            content: message,
            errorCode,
            startedAtMs: slot.startedAtMs,
            completedAtMs: Date.now(),
            displayMessage: message,
          };
        }
      }
      if (inFlight.includes(slot)) {
        flushSettledInFlightHead();
      }
      return;
    }

    slot.dispatchedToSession = true;
    return session.runTurn({
      ...buildTurnPromptBlocks(turn),
    onActivated() {
      if (closing || slot.interrupted || controller.signal.aborted) return;
      slot.activated = true;
      if (wasPipelined) slot.startedAtMs = Date.now();
      const slotCot = new QoderCotCollector();
      const cotGen = slotCot.beginTurn();
      slot.cot = slotCot;
      slot.cotGen = cotGen;
      armSlotBudget();
      if (!emittedWorking) {
        emitProgramStatus('working');
        emittedWorking = true;
      }
      emitOrBuffer(slot, () => {
        if (!closing && !slot.interrupted && !controller.signal.aborted) {
          output.line('[Qoder CLI] running…');
        }
      });
      // Once the head turn has opened the connection and written its prompt,
      // check whether queued turns can now be pipelined behind it.
      if (queue.length > 0) {
        queueMicrotask(() => { void pump(); });
      }
    },
    onInteractionPending(waiting) {
      if (waiting) slot.executionEvidence = true;
      if (slot.interrupted || closing) {
        slot.budget?.dispose();
      } else {
        slot.budgetInteractionHandler?.(waiting);
      }
    },
    onUserInput: userInputHandler,
    onUpdate(update) {
      slot.executionEvidence = true;
      if (closing || slot.interrupted || controller.signal.aborted) return;
      if (update.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string') {
        const text = update.content.text;
        emitOrBuffer(slot, () => {
          if (!closing && !slot.interrupted && !controller.signal.aborted) {
            displayText(text);
          }
        });
      } else if (update.sessionUpdate === 'tool_call') {
        const title = String(update.title ?? 'tool');
        emitOrBuffer(slot, () => {
          if (!closing && !slot.interrupted && !controller.signal.aborted) {
            finishDisplay();
            displayText(`[tool] ${title}`);
            finishDisplay();
          }
        });
      }
      // CoT is strictly cosmetic: never let a display error tear down the ACP wire.
      if (slot.cot && slot.cotGen !== undefined) {
        try { emitCotForSlot(slot.cot.observe(update, slot.cotGen)); } catch { /* ignore */ }
      }
    },
  }, controller.signal).then((result) => {
    if (closing) {
      slot.settled = {
        content: '',
        startedAtMs: slot.startedAtMs,
        completedAtMs: Date.now(),
      };
      return;
    }
    if (result.stopReason === 'cancelled' || slot.interrupted) {
      // Collateral cancel: a sibling head's budget abort (or other session-wide
      // cancel) makes Qoder cancel every queued prompt. A never-activated slot
      // was never executed, so requeue it for a clean sequential retry instead
      // of emitting a spurious cancelled terminal. User /stop is excluded by
      // cancellingAll/interrupted; the aborting head itself is excluded by its
      // own controller.signal (budget reason).
      if (
        result.stopReason === 'cancelled'
        && !closing
        && !cancellingAll
        && slot.wasPipelined
        && session.isConnected()
        && slotNeverExecuted(slot, controller)
      ) {
        if (slot.cot && slot.cotGen !== undefined) slot.cot.abort(slot.cotGen);
        slot.pendingOutputs.length = 0;
        deferSlotForOrderedRetry(slot);
        return;
      }
      if (slot.cot && slot.cotGen !== undefined) slot.cot.abort(slot.cotGen);
      slot.pendingOutputs.length = 0;
      const message = result.content || 'Qoder CLI 本轮执行已中断。';
      slot.settled = {
        content: message,
        errorCode: 'cancelled',
        startedAtMs: slot.startedAtMs,
        completedAtMs: Date.now(),
        latestUsage: result.latestUsage,
        sessionInfo: result.sessionInfo,
        displayMessage: !result.content ? message : undefined,
      };
    } else {
      let trailingCot: ReturnType<QoderCotCollector['flush']> | undefined;
      if (slot.cot && slot.cotGen !== undefined) {
        try { trailingCot = slot.cot.flush(slot.cotGen); } catch { /* ignore */ }
      }
      slot.settled = {
        content: result.content,
        startedAtMs: slot.startedAtMs,
        completedAtMs: Date.now(),
        latestUsage: result.latestUsage,
        sessionInfo: result.sessionInfo,
        trailingCot,
      };
    }
  }, (error) => {
    // Dynamic fallback: only an explicit busy/unsupported rejection AND zero
    // execution evidence prove that resending is side-effect safe. Activation
    // alone is not evidence (a late rejection can arrive after promotion), but
    // any update/interaction fails closed instead of replaying tool/model work.
    if (
      isPipelineBusyFallbackError(error)
      && slot.wasPipelined
      && !slot.executionEvidence
      && !slot.interrupted
      && !controller.signal.aborted
      && !closing
      && !cancellingAll
      && session.isConnected()
    ) {
      if (slot.cot && slot.cotGen !== undefined) slot.cot.abort(slot.cotGen);
      slot.pendingOutputs.length = 0;
      pipelineDisabledForConnection = true;
      deferSlotForOrderedRetry(slot);
      return;
    }

    // Collateral abort from a sibling's session-wide cancel while the
    // connection stays healthy: same safe requeue as the cancelled-result path.
    if (
      !closing
      && !cancellingAll
      && slot.wasPipelined
      && session.isConnected()
      && slotNeverExecuted(slot, controller)
      && isCollateralAbortError(error)
    ) {
      if (slot.cot && slot.cotGen !== undefined) slot.cot.abort(slot.cotGen);
      slot.pendingOutputs.length = 0;
      deferSlotForOrderedRetry(slot);
      return;
    }

    maybeEmitStartupEffortRejection(error);
    if (closing) {
      slot.settled = {
        content: '',
        startedAtMs: slot.startedAtMs,
        completedAtMs: Date.now(),
      };
      return;
    }

    const errorCode = slot.interrupted
      ? 'cancelled'
      : controller.signal.reason === 'turn_budget_exhausted'
        ? 'turn_budget_exhausted'
        : controller.signal.aborted
          ? 'cancelled'
          : 'execution_failed';

    let trailingCot: ReturnType<QoderCotCollector['flush']> | undefined;
    // Never flush trailing CoT on an aborted/cancelled/budget-exhausted turn whose
    // terminal may already be settled; flush trailing progress only on execution_failed.
    if (errorCode === 'execution_failed') {
      if (slot.cot && slot.cotGen !== undefined) {
        try { trailingCot = slot.cot.flush(slot.cotGen); } catch { /* ignore */ }
      }
    } else {
      if (slot.cot && slot.cotGen !== undefined) slot.cot.abort(slot.cotGen);
      slot.pendingOutputs.length = 0;
    }

    const message = errorCode === 'turn_budget_exhausted'
      ? `Qoder CLI 单轮总预算已耗尽（${timeoutMs}ms）。模型输出和工具进度不会重置此预算；可在机器人设置中调大或清空单轮总预算后重新拉起会话。`
      : errorCode === 'cancelled'
        ? 'Qoder CLI 本轮执行已中断。'
        : `Qoder CLI 执行失败：${(error instanceof Error ? error.message : String(error)).slice(0, 16_384)}`;

    slot.settled = {
      content: message,
      errorCode,
      startedAtMs: slot.startedAtMs,
      completedAtMs: Date.now(),
      displayMessage: message,
      trailingCot,
    };
  }).finally(() => {
    if (slot.cot && slot.cotGen !== undefined) slot.cot.abort(slot.cotGen);
    slot.budget?.dispose();
    slot.budget = undefined;
    slot.budgetInteractionHandler = undefined;
    // Only flush if the original slot wasn't already replaced by its retry.
    if (inFlight.includes(slot)) {
      flushSettledInFlightHead();
    }
  });
  })();
}

/** Dispatch queued turns onto the persistent ACP session: pipeline behind an
 *  active head when `promptQueueing` is supported and no barrier is active;
 *  otherwise hold turns locally and drain sequentially. */
async function pump(): Promise<void> {
  if (closing || startupForkPending) return;
  if (preTurnDrainPending || postTurnDrainPending) return;

  if (inFlight.some(slot => slot.recoveryState === 'awaiting_retry')) {
    // A retry may start only after every still-live original execution has
    // settled. Settled successors remain in place as output-order barriers.
    if (inFlight.some(slot => slot.recoveryState !== 'awaiting_retry' && slot.settled === undefined)) return;
    const head = inFlight[0];
    if (head?.recoveryState === 'awaiting_retry') {
      launchSlot(head.turn, { placeholder: head });
    }
    return;
  }

  if (inFlight.length > 0) {
    while (canPipelineNextTurn()) {
      const nextTurn = queue.shift()!;
      launchSlot(nextTurn);
    }
    return;
  }

  if (queue.length === 0) return;

  preTurnDrainPending = true;
  try {
    // Wait for any idle-time config/effort/mode RPC to finish before starting a turn.
    await configUpdateTail.catch(() => {});
    if (deferredConfig && !closing) {
      await applyDeferredConfigIfNeeded();
    }
    if (deferredMode && !closing) {
      await applyDeferredModeIfNeeded();
    }
  } finally {
    preTurnDrainPending = false;
  }

  if (closing) {
    if (!isRunnerBusy() && !startupForkPending) finalizeShutdown();
    return;
  }

  if (cancelledLocalQueue.length > 0) {
    flushCancelledLocalQueue();
    cancellingAll = false;
    if (queue.length === 0) {
      finishBatchIdle();
      return;
    }
  }

  if (queue.length === 0) return;

  if (!session.isConnected()) {
    pipelineDisabledForConnection = false;
  }

  const headTurn = queue.shift()!;
  launchSlot(headTurn);

  while (canPipelineNextTurn()) {
    const nextTurn = queue.shift()!;
    launchSlot(nextTurn);
  }
}

/** Upper bound for a frame turn identity, mirrored from the worker-side Qoder
 *  marker validator (`QODER_COT_LIMITS.turnIdChars`). */
const FRAME_TURN_ID_MAX_CHARS = 256;
const FRAME_TURN_ID_KEYS = ['turnId', 'replyTurnId'] as const;
const FRAME_DISPATCH_ATTEMPT_KEYS = ['dispatchAttempt', 'replyDispatchAttempt'] as const;

/** Validate EVERY present identity key (primary and reply aliases) fail-closed.
 *  A frame carrying a valid primary plus a malformed reply alias is still a
 *  protocol violation; selecting only the primary would leave the alias
 *  unchecked. Coercing an invalid identity to undefined would strip it from the
 *  emitted markers, and the worker attributes identity-less markers to the
 *  active turn fail-open (a malformed frame could settle the current legitimate
 *  turn). */
function validateFrameTurnIds(value: Record<string, unknown>): void {
  for (const key of FRAME_TURN_ID_KEYS) {
    if (!Object.hasOwn(value, key)) continue;
    const raw = value[key];
    if (typeof raw !== 'string' || raw.trim().length === 0 || raw.length > FRAME_TURN_ID_MAX_CHARS) {
      throw new Error(`invalid frame ${key}`);
    }
  }
}

function validateFrameDispatchAttempts(value: Record<string, unknown>): void {
  for (const key of FRAME_DISPATCH_ATTEMPT_KEYS) {
    if (!Object.hasOwn(value, key)) continue;
    const raw = value[key];
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
      throw new Error(`invalid frame ${key}`);
    }
  }
}

/** Select the turn identity in primary-first precedence after validation. */
function parseFrameTurnId(value: Record<string, unknown>): string | undefined {
  for (const key of FRAME_TURN_ID_KEYS) {
    if (Object.hasOwn(value, key) && typeof value[key] === 'string') return value[key];
  }
  return undefined;
}

function parseFrameDispatchAttempt(value: Record<string, unknown>): number | undefined {
  for (const key of FRAME_DISPATCH_ATTEMPT_KEYS) {
    if (Object.hasOwn(value, key) && typeof value[key] === 'number') return value[key];
  }
  return undefined;
}

function safeLocalImageLabel(filePath: string): string {
  const name = basename(filePath).replace(/[\x00-\x1f\x7f]/g, '');
  return name.slice(0, 128) || '<image>';
}

function isPathStrictlyWithinRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  if (!rel || rel === '.' || rel === '..') return false;
  if (rel.startsWith(`..${sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) return false;
  if (isAbsolute(rel)) return false;
  return true;
}

function resolveAllowedLocalImageRoots(): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const addRoot = (raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return;
    try {
      const canonical = realpathSync(resolve(trimmed));
      if (!seen.has(canonical)) {
        seen.add(canonical);
        roots.push(canonical);
      }
    } catch {
      // Non-existent or inaccessible root cannot contain readable images; fail closed.
    }
  };

  const explicitRaw = process.env.BOTMUX_QODER_ALLOWED_IMAGE_ROOTS;
  if (explicitRaw !== undefined && explicitRaw.trim() !== '') {
    for (const part of explicitRaw.split(delimiter)) {
      addRoot(part);
    }
    return roots;
  }

  addRoot(cwd);
  for (const dir of addDirs) addRoot(dir);
  // botmux injects SESSION_DATA_DIR into the worker/pane; downloaded Lark
  // attachments live under `<SESSION_DATA_DIR>/attachments` and
  // `<SESSION_DATA_DIR>/host-attachments`. BOTMUX_SESSION_DIR is an explicit
  // operator override for a custom session root.
  const sessionDir = process.env.BOTMUX_SESSION_DIR?.trim()
    || process.env.SESSION_DATA_DIR?.trim();
  if (sessionDir) addRoot(sessionDir);

  const rawSandbox = process.env.BOTMUX_SANDBOX?.trim().toLowerCase();
  const readIsolated = process.env.BOTMUX_READ_ISOLATION === '1'
    || (rawSandbox !== undefined && rawSandbox !== '' && rawSandbox !== 'off' && rawSandbox !== '0' && rawSandbox !== 'false');
  if (!(readIsolated && sessionDir)) {
    addRoot(tmpdir());
  }
  return roots;
}

function filterContainedLocalImages(
  paths: readonly string[],
  onWarning?: (message: string) => void,
): string[] {
  if (paths.length === 0) return [];
  const allowedRoots = resolveAllowedLocalImageRoots();
  const accepted: string[] = [];
  const seen = new Set<string>();

  for (const rawPath of paths) {
    const filePath = rawPath.trim();
    const label = safeLocalImageLabel(filePath);
    if (
      !filePath
      || /[\x00-\x1f\x7f]/.test(filePath)
      || !isAbsolute(filePath)
      || filePath.endsWith('/')
      || filePath.endsWith('\\')
    ) {
      onWarning?.(`skipping ${label}: invalid local image path`);
      continue;
    }
    const leaf = basename(filePath);
    if (!leaf || leaf === '.' || leaf === '..') {
      onWarning?.(`skipping ${label}: invalid local image leaf`);
      continue;
    }

    let leafStat;
    try {
      leafStat = lstatSync(filePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      onWarning?.(`skipping ${label}: cannot inspect (${code ?? (err instanceof Error ? err.message : String(err))})`);
      continue;
    }
    if (leafStat.isSymbolicLink()) {
      onWarning?.(`skipping ${label}: symlink refused`);
      continue;
    }

    let parentReal: string;
    try {
      parentReal = realpathSync(dirname(filePath));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      onWarning?.(`skipping ${label}: cannot resolve parent directory (${code ?? (err instanceof Error ? err.message : String(err))})`);
      continue;
    }

    const canonicalTarget = join(parentReal, leaf);
    if (!allowedRoots.some(root => isPathStrictlyWithinRoot(root, canonicalTarget))) {
      onWarning?.(`skipping ${label}: path outside allowed image roots`);
      continue;
    }

    if (seen.has(canonicalTarget)) continue;
    seen.add(canonicalTarget);
    accepted.push(canonicalTarget);
  }
  return accepted;
}

function isPrivateOrReservedIpv4(a: number, b: number, c: number, d: number): boolean {
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  void d;
  return false;
}

function parseIpv4Octets(host: string): [number, number, number, number] | undefined {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return undefined;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])] as const;
  if (octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
  return [octets[0], octets[1], octets[2], octets[3]];
}

function expandIpv6Words(raw: string): number[] | undefined {
  let addr = raw.toLowerCase();
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx);
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const octets = parseIpv4Octets(addr.slice(lastColon + 1));
    if (!octets) return undefined;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const parts = halves.length === 1 ? left : [...left, ...Array<string>(missing).fill('0'), ...right];
  const words: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return undefined;
    words.push(parseInt(part, 16));
  }
  return words.length === 8 ? words : undefined;
}

function isPrivateOrReservedIpv6(host: string): boolean {
  const words = expandIpv6Words(host);
  if (!words) return true;
  if (words.every(w => w === 0)) return true;
  if (words.slice(0, 7).every(w => w === 0) && words[7] === 1) return true;
  const isIpv4Mapped = words.slice(0, 5).every(w => w === 0) && words[5] === 0xffff;
  const isIpv4Compat = words.slice(0, 6).every(w => w === 0);
  const isNat64 = words[0] === 0x0064 && words[1] === 0xff9b && words.slice(2, 6).every(w => w === 0);
  if (isIpv4Mapped || isIpv4Compat || isNat64) {
    const a = (words[6]! >> 8) & 0xff;
    const b = words[6]! & 0xff;
    const c = (words[7]! >> 8) & 0xff;
    const d = words[7]! & 0xff;
    if (isPrivateOrReservedIpv4(a, b, c, d)) return true;
  }
  if ((words[0]! & 0xfe00) === 0xfc00) return true;
  if ((words[0]! & 0xffc0) === 0xfe80) return true;
  if ((words[0]! & 0xffc0) === 0xfec0) return true;
  if ((words[0]! & 0xff00) === 0xff00) return true;
  if (words[0] === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0) return true;
  if (words[0] === 0x2001 && words[1] === 0x0db8) return true;
  return false;
}

function isSafeImageUri(rawUri: string): boolean {
  if (!rawUri || rawUri.length > MAX_IMAGE_URI_CHARS || /[\x00-\x1f\x7f]/.test(rawUri)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (parsed.username || parsed.password) return false;

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return false;

  if (host.startsWith('[') && host.endsWith(']')) {
    return !isPrivateOrReservedIpv6(host.slice(1, -1));
  }
  if (host.includes(':')) {
    return !isPrivateOrReservedIpv6(host);
  }

  const ipv4 = parseIpv4Octets(host);
  if (ipv4) {
    return !isPrivateOrReservedIpv4(ipv4[0], ipv4[1], ipv4[2], ipv4[3]);
  }

  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host.endsWith('.home.arpa')
    || host === 'metadata'
    || host === 'instance-data'
    || !host.includes('.')
  ) {
    return false;
  }
  return true;
}

function decodedBase64ByteLength(b64: string): number {
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return (b64.length / 4) * 3 - padding;
}

function parseImages(raw: unknown): QoderImagePromptBlock[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error('invalid images');
  if (raw.length > QODER_VISION_MAX_IMAGES) throw new Error('too many images');
  const maxBase64Chars = Math.ceil(QODER_VISION_MAX_IMAGE_BYTES / 3) * 4;
  const images: QoderImagePromptBlock[] = [];
  let totalDecodedBytes = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('invalid image entry');
    }
    const entry = item as Record<string, unknown>;
    if (typeof entry.mimeType !== 'string' || /[\x00-\x1f\x7f]/.test(entry.mimeType)) {
      throw new Error('invalid image mimeType');
    }
    const mimeType = entry.mimeType.trim().toLowerCase();
    if (!ALLOWED_IMAGE_MIME_TYPES.has(mimeType)) {
      throw new Error('unsupported image mimeType');
    }
    if (typeof entry.data !== 'string') {
      throw new Error('invalid image data');
    }
    const data = entry.data;
    if (
      data.length === 0
      || data.length > maxBase64Chars
      || data.length % 4 !== 0
      || /[\x00-\x1f\x7f]/.test(data)
      || !STRICT_BASE64_RE.test(data)
    ) {
      throw new Error('invalid image base64 data');
    }
    const decodedBytes = decodedBase64ByteLength(data);
    if (decodedBytes <= 0 || decodedBytes > QODER_VISION_MAX_IMAGE_BYTES) {
      throw new Error('image data size out of bounds');
    }
    totalDecodedBytes += decodedBytes;
    if (totalDecodedBytes > QODER_VISION_MAX_TOTAL_BYTES) {
      throw new Error('total image data size exceeds limit');
    }

    let safeUri: string | undefined;
    if (entry.uri !== undefined) {
      if (typeof entry.uri !== 'string' || /[\x00-\x1f\x7f]/.test(entry.uri)) {
        throw new Error('invalid image uri');
      }
      const trimmedUri = entry.uri.trim();
      if (trimmedUri.length > 0) {
        if (!isSafeImageUri(trimmedUri)) {
          throw new Error('unsafe image uri');
        }
        safeUri = trimmedUri;
      }
    }

    images.push({
      type: 'image',
      mimeType,
      data,
      ...(safeUri ? { uri: safeUri } : {}),
    });
  }
  return images.length > 0 ? images : undefined;
}

function isRpcInvalidError(error: unknown): boolean {
  if (!(error instanceof QoderAcpRpcError)) return false;
  return error.code === -32602
    || error.code === -32600
    || /invalid|unsupported|unknown|not found|does not support|model|effort|mode/i.test(error.message);
}

function maybeEmitStartupEffortRejection(error: unknown): void {
  // Only an explicit effort-setting RPC can be an effort rejection. Ordinary
  // prompt -32602 failures (or model failures) are not a startup config verdict.
  if (error instanceof QoderAcpRpcError && error.code === -32602
    && error.method === 'session/set_config_option' && initialEffort) {
    output.marker('effort_rejected', {
      ...(initialModel ? { model: initialModel } : {}),
      effort: initialEffort,
      reason: error.message,
    });
  }
}

function publicQoderEffortChoices(values: readonly string[]): string[] {
  return normalizeEffortList(values).filter(isQoderReasoningEffort);
}

/** Public Qoder `/effort` accepts `QODER_REASONING_EFFORTS` (`auto|none|low|medium|high|xhigh|max|ultracode`),
 *  narrowed dynamically to the active model's ACP `supported` list when available. */
function validateQoderCommandEffort(
  effort: string,
  supported?: readonly string[],
): ReturnType<typeof validateQoderReasoningEffort> {
  const allowed = supported !== undefined ? publicQoderEffortChoices(supported) : undefined;
  return validateQoderReasoningEffort(effort, allowed);
}

function publishObservedModeRuntime(state = session.getState(), fallbackMode?: string): void {
  const mode = sanitizeQoderRuntimeMode(state.currentModeId ?? fallbackMode ?? observedModeId);
  if (mode !== undefined) observedModeId = mode;
  const runtimeFromState: QoderAcpRuntime = {
    ...(state.currentModelId && state.currentModelId.length <= 256 ? { model: state.currentModelId } : {}),
    ...(state.currentReasoningEffort && isQoderReasoningEffort(state.currentReasoningEffort)
      ? { reasoningEffort: state.currentReasoningEffort }
      : {}),
  };
  publishRuntime(runtimeFromState, mode);
}

async function rollbackQoderRuntime(input: {
  previousModelId?: string;
  previousEffort?: string;
  previousModeId?: string;
  restoreModelEffort?: boolean;
  restoreMode?: boolean;
}): Promise<'succeeded' | 'failed'> {
  const signal = shutdownController.signal;
  if (closing || signal.aborted) return 'failed';
  let failed = false;
  const restoreModelEffort = input.restoreModelEffort !== false;
  const restoreMode = input.restoreMode === true;
  if (!session.isConnected()) {
    try {
      // An abort closes the transport. Clear/reset desired overrides before resume,
      // otherwise reconnect itself replays the cancelled setting before rollback.
      if (restoreModelEffort) {
        session.clearDesiredConfig(restoreMode ? { mode: true } : undefined);
      }
      if (restoreMode) {
        session.setDesiredMode(input.previousModeId);
      }
      await session.open(signal);
    } catch { return 'failed'; }
    if (closing || signal.aborted) return 'failed';
  }
  if (restoreModelEffort) {
    // Compare observed state rather than trusting only a successful RPC return:
    // set_model may have committed and emitted config_option_update before an
    // error/disconnect made its local result unknown.
    if (session.getState().currentModelId !== input.previousModelId) {
      if (!input.previousModelId) failed = true;
      else {
        try { await session.setModel(input.previousModelId, signal); } catch { failed = true; }
        if (closing || signal.aborted) return 'failed';
      }
    }
    if (session.getState().currentReasoningEffort !== input.previousEffort) {
      if (!input.previousEffort) failed = true;
      else {
        try { await session.setConfigOption('reasoning_effort', input.previousEffort, signal); } catch { failed = true; }
        if (closing || signal.aborted) return 'failed';
      }
    }
    emitObservedEffortFromState(session.getState());
  }
  if (restoreMode) {
    if (session.getState().currentModeId !== input.previousModeId) {
      if (!input.previousModeId) {
        session.setDesiredMode(undefined);
        failed = true;
      } else {
        try { await session.setMode(input.previousModeId, signal); } catch { failed = true; }
        if (closing || signal.aborted) return 'failed';
      }
    } else {
      session.setDesiredMode(input.previousModeId);
    }
    publishObservedModeRuntime(session.getState());
  }
  return failed ? 'failed' : 'succeeded';
}

function observedQoderConfigFields(): {
  observedModel?: string;
  observedReasoningEffort: string | null;
} {
  const state = session.getState();
  return {
    ...(state.currentModelId ? { observedModel: state.currentModelId } : {}),
    observedReasoningEffort: emitObservedEffortFromState(state),
  };
}

function observedQoderModeFields(): {
  observedMode?: string;
} {
  const mode = sanitizeQoderRuntimeMode(session.getState().currentModeId ?? observedModeId);
  return mode ? { observedMode: mode } : {};
}

function emitDeferredFinal(requestIds: readonly string[], result: Omit<QoderConfigResult, 'status'> & { status: 'applied' | 'invalid' | 'unavailable' | 'error' | 'superseded' }): void {
  for (const requestId of requestIds) {
    emitQoderResult('config_result', { requestId, ...result, deferredFinal: true as const });
  }
}

function emitDeferredModeFinal(requestIds: readonly string[], result: Omit<QoderModeResult, 'status'> & { status: 'applied' | 'invalid' | 'unavailable' | 'error' | 'superseded' }): void {
  for (const requestId of requestIds) {
    emitQoderResult('mode_result', { requestId, ...result, deferredFinal: true as const });
  }
}

function controlFor(requestId: string): AbortController {
  let controller = controlCancels.get(requestId);
  if (!controller) {
    controller = new AbortController();
    controlCancels.set(requestId, controller);
  }
  return controller;
}

function captureControlSnapshot(requestId: string, previousModelId?: string, previousEffort?: string): void {
  // Queueing and opening are not mutations. Capture only once the real native
  // state is observable, immediately before this request's first change RPC.
  controlSnapshots.set(requestId, { kind: 'config', previousModelId, previousEffort });
  if (controlSnapshots.size > 64) {
    const oldest = controlSnapshots.keys().next().value;
    if (oldest !== undefined) controlSnapshots.delete(oldest);
  }
}

function captureModeControlSnapshot(requestId: string, previousModeId?: string): void {
  controlSnapshots.set(requestId, { kind: 'mode', previousModeId });
  if (controlSnapshots.size > 64) {
    const oldest = controlSnapshots.keys().next().value;
    if (oldest !== undefined) controlSnapshots.delete(oldest);
  }
}

function emitQoderResult(kind: 'effort_result' | 'config_result' | 'mode_result', payload: Record<string, unknown>): void {
  if (closing) return;
  output.marker(kind, payload);
  if (payload.deferredFinal === true || payload.status !== 'future_only') {
    controlCancels.delete(String(payload.requestId));
    if (payload.status !== 'applied') controlSnapshots.delete(String(payload.requestId));
  }
}

function cancelQoderControl(requestId: string): void {
  if (closing) return;
  const controller = controlCancels.get(requestId);
  controller?.abort('qoder_control_cancel');
  if (deferredConfig?.requestId === requestId) {
    const patch = deferredConfig;
    deferredConfig = undefined;
    patch.cancelled = true;
    emitDeferredConfigResult(patch, {
      status: 'error', reason: 'Qoder control cancelled.', ...observedQoderConfigFields(),
    });
    return;
  }
  if (applyingConfig?.requestId === requestId) {
    applyingConfig.cancelled = true;
    return;
  }
  if (deferredMode?.requestId === requestId) {
    const patch = deferredMode;
    deferredMode = undefined;
    patch.cancelled = true;
    emitDeferredModeResult(patch, {
      status: 'error', reason: 'Qoder control cancelled.', ...observedQoderModeFields(),
    });
    return;
  }
  if (applyingMode?.requestId === requestId) {
    applyingMode.cancelled = true;
    return;
  }
  const snapshot = controlSnapshots.get(requestId);
  if (snapshot) {
    controlSnapshots.delete(requestId);
    configUpdateTail = configUpdateTail.catch(() => {}).then(async () => {
      if (closing) return;
      if (snapshot.kind === 'mode') {
        const rollback = await rollbackQoderRuntime({
          previousModeId: snapshot.previousModeId,
          restoreModelEffort: false,
          restoreMode: true,
        });
        emitQoderResult('mode_result', {
          requestId, status: 'error', reason: 'Qoder control cancelled.', deferredFinal: true as const, rollback,
          ...observedQoderModeFields(),
        });
        return;
      }
      const rollback = await rollbackQoderRuntime({
        previousModelId: snapshot.previousModelId,
        previousEffort: snapshot.previousEffort,
      });
      emitQoderResult('config_result', {
        requestId, status: 'error', deferredFinal: true as const, rollback,
        ...observedQoderConfigFields(),
      });
    });
  }
}

function queueDeferredConfig(requestId: string, patch: Omit<DeferredQoderConfig, 'requestId'>): void {
  if (applyingConfig) {
    applyingConfig.superseded = true;
    controlFor(applyingConfig.requestId).abort('superseded');
    emitDeferredFinal([applyingConfig.requestId], {
      status: 'superseded',
      reason: `Superseded by Qoder config request ${requestId}.`,
    });
    applyingConfig = undefined;
  }
  if (deferredConfig) {
    controlFor(deferredConfig.requestId).abort('superseded');
    emitDeferredFinal([deferredConfig.requestId], {
      status: 'superseded',
      reason: `Superseded by Qoder config request ${requestId}.`,
    });
  }
  deferredConfig = { ...patch, requestId };
}

function emitDeferredConfigResult(patch: DeferredQoderConfig, result: Parameters<typeof emitDeferredFinal>[1]): void {
  if (patch.superseded) return;
  if (applyingConfig === patch) applyingConfig = undefined;
  emitDeferredFinal([patch.requestId], result);
}

function queueDeferredMode(requestId: string, mode: QoderAcpModeId): void {
  if (applyingMode) {
    applyingMode.superseded = true;
    controlFor(applyingMode.requestId).abort('superseded');
    emitDeferredModeFinal([applyingMode.requestId], {
      status: 'superseded',
      reason: `Superseded by Qoder mode request ${requestId}.`,
    });
    applyingMode = undefined;
  }
  if (deferredMode) {
    controlFor(deferredMode.requestId).abort('superseded');
    emitDeferredModeFinal([deferredMode.requestId], {
      status: 'superseded',
      reason: `Superseded by Qoder mode request ${requestId}.`,
    });
  }
  deferredMode = { mode, requestId };
}

function emitDeferredModeResult(patch: DeferredQoderMode, result: Parameters<typeof emitDeferredModeFinal>[1]): void {
  if (patch.superseded) return;
  if (applyingMode === patch) applyingMode = undefined;
  emitDeferredModeFinal([patch.requestId], result);
}

function toAcpModelInfos(): QoderAcpModelInfo[] {
  return session.getState().availableModels.map(m => ({
    modelId: m.modelId,
    name: m.name ?? m.modelId,
    ...(m.description ? { description: m.description } : {}),
  }));
}

function emitObservedEffortFromState(state = session.getState()): string | null {
  const current = state.currentReasoningEffort;
  const observed = current && isQoderReasoningEffort(current) ? current : null;
  publishReasoningEffort(observed);
  return observed;
}

function resolveSupportedEffortsForCurrentState(): readonly string[] | undefined {
  const state = session.getState();
  const desired = session.getDesiredConfig();
  if (deferredConfig?.model) {
    if (session.isConnected() && state.configOptions.length > 0 && deferredConfig.model === state.currentModelId) {
      return state.availableReasoningEfforts.map(opt => opt.value);
    }
    const builtin = findQoderBuiltinModel(deferredConfig.model);
    return builtin?.verifiedReasoningEfforts;
  }
  if (session.isConnected()) {
    if (state.configOptions.length > 0) {
      return state.availableReasoningEfforts.map(opt => opt.value);
    }
    const builtin = state.currentModelId ? findQoderBuiltinModel(state.currentModelId) : undefined;
    return builtin?.verifiedReasoningEfforts;
  }
  if (state.configOptions.length > 0 && (!desired.model || desired.model === state.currentModelId)) {
    return state.availableReasoningEfforts.map(opt => opt.value);
  }
  const targetModel = desired.model ?? state.currentModelId;
  const builtin = targetModel ? findQoderBuiltinModel(targetModel) : undefined;
  return builtin?.verifiedReasoningEfforts;
}

async function applyDeferredConfigIfNeeded(): Promise<void> {
  while (deferredConfig && !closing) {
    const patch = deferredConfig;
    deferredConfig = undefined;
    applyingConfig = patch;
    const controller = controlFor(patch.requestId);
    let previousModelId: string | undefined;
    let previousEffort: string | undefined;
    try {
      // Cold requests still do not spawn ACP at command time. The first turn
      // opens the previous configuration, then applies and validates this patch
      // through the same acknowledged RPC path as a warm switch.
      if (!session.isConnected()) await session.open(controller.signal);
      if (closing) return;
      const stateBefore = session.getState();
      previousModelId = stateBefore.currentModelId;
      previousEffort = stateBefore.currentReasoningEffort;
      captureControlSnapshot(patch.requestId, previousModelId, previousEffort);
      if (patch.cancelled || controller.signal.aborted) {
        if (closing) return;
        const rollback = await rollbackQoderRuntime({ previousModelId, previousEffort });
        emitDeferredConfigResult(patch, {
          status: 'error', reason: 'Qoder control cancelled.', rollback,
          ...observedQoderConfigFields(),
        });
        continue;
      }
      let currentState = stateBefore;
      if (patch.model && patch.model !== stateBefore.currentModelId) {
        currentState = await session.setModel(patch.model, controller.signal);
        if (closing) return;
      }
      if (patch.effort) {
        const builtin = (patch.model ?? currentState.currentModelId)
          ? findQoderBuiltinModel(patch.model ?? currentState.currentModelId!)
          : undefined;
        const liveSupported = currentState.configOptions.length > 0
          ? currentState.availableReasoningEfforts.map(opt => opt.value)
          : builtin?.verifiedReasoningEfforts;
        const check = validateQoderCommandEffort(patch.effort, liveSupported);
        if (!check.ok) {
          if (!patch.effortOptional) {
            if (closing) return;
            const rollback = await rollbackQoderRuntime({ previousModelId, previousEffort });
            emitDeferredConfigResult(patch, {
              status: 'invalid', choices: check.supported, reason: check.reason, rollback,
              ...observedQoderConfigFields(),
            });
            continue;
          }
        } else {
          try {
            currentState = await session.setConfigOption('reasoning_effort', check.normalized, controller.signal);
            if (closing) return;
          } catch (error) {
            if (closing) return;
            if (!patch.effortOptional || !isRpcInvalidError(error)) {
              const rollback = await rollbackQoderRuntime({ previousModelId, previousEffort });
              emitDeferredConfigResult(patch, {
                status: isRpcInvalidError(error) ? 'invalid' : 'error',
                choices: publicQoderEffortChoices(currentState.availableReasoningEfforts.map(opt => opt.value)),
                reason: error instanceof Error ? error.message : String(error), rollback,
                ...observedQoderConfigFields(),
              });
              continue;
            }
          }
        }
      }
      if (closing) return;
      const observed = observedQoderConfigFields();
      emitDeferredConfigResult(patch, {
        status: 'applied',
        model: session.getState().currentModelId ?? patch.model,
        reasoningEffort: observed.observedReasoningEffort,
        choices: session.getState().availableReasoningEfforts.map(opt => opt.value),
        ...observed,
      });
    } catch (error) {
      if (closing) return;
      const rollback = await rollbackQoderRuntime({ previousModelId, previousEffort });
      emitDeferredConfigResult(patch, {
        status: isRpcInvalidError(error) ? 'invalid' : 'error',
        reason: error instanceof Error ? error.message : String(error), rollback,
        ...observedQoderConfigFields(),
      });
    } finally {
      if (applyingConfig === patch) applyingConfig = undefined;
    }
  }
}

async function applyDeferredModeIfNeeded(): Promise<void> {
  while (deferredMode && !closing) {
    const patch = deferredMode;
    deferredMode = undefined;
    applyingMode = patch;
    const controller = controlFor(patch.requestId);
    let previousModeId: string | undefined;
    try {
      if (!session.isConnected()) await session.open(controller.signal);
      if (closing) return;
      const stateBefore = session.getState();
      previousModeId = stateBefore.currentModeId ?? observedModeId;
      captureModeControlSnapshot(patch.requestId, previousModeId);
      if (patch.cancelled || controller.signal.aborted) {
        if (closing) return;
        const rollback = await rollbackQoderRuntime({
          previousModeId,
          restoreModelEffort: false,
          restoreMode: true,
        });
        emitDeferredModeResult(patch, {
          status: 'error', reason: 'Qoder control cancelled.', rollback,
          ...observedQoderModeFields(),
        });
        continue;
      }
      let nextState = stateBefore;
      if (patch.mode !== stateBefore.currentModeId) {
        nextState = await session.setMode(patch.mode, controller.signal);
        if (closing) return;
      } else {
        session.setDesiredMode(patch.mode);
      }
      if (patch.cancelled || controller.signal.aborted) {
        if (closing) return;
        const rollback = await rollbackQoderRuntime({
          previousModeId,
          restoreModelEffort: false,
          restoreMode: true,
        });
        emitDeferredModeResult(patch, {
          status: 'error', reason: 'Qoder control cancelled.', rollback,
          ...observedQoderModeFields(),
        });
        continue;
      }
      publishObservedModeRuntime(nextState, patch.mode);
      const observed = observedQoderModeFields();
      const effectiveMode = (observed.observedMode && VALID_PERMISSION_MODES.has(observed.observedMode)
        ? observed.observedMode
        : patch.mode) as QoderAcpModeId;
      emitDeferredModeResult(patch, {
        status: 'applied',
        mode: effectiveMode,
        ...observed,
      });
    } catch (error) {
      if (closing) return;
      const cancelled = patch.cancelled || controller.signal.aborted;
      const rollback = await rollbackQoderRuntime({
        previousModeId,
        restoreModelEffort: false,
        restoreMode: true,
      });
      emitDeferredModeResult(patch, {
        status: !cancelled && isRpcInvalidError(error) ? 'invalid' : 'error',
        ...(!cancelled && isRpcInvalidError(error) ? { choices: [...VALID_PERMISSION_MODES] } : {}),
        reason: cancelled ? 'Qoder control cancelled.' : (error instanceof Error ? error.message : String(error)),
        rollback,
        ...observedQoderModeFields(),
      });
    } finally {
      if (applyingMode === patch) applyingMode = undefined;
    }
  }
}

async function handleModeCommand(requestId: string, rawMode: string, awaitApplyWhenCold = false): Promise<void> {
  if (closing) {
    emitQoderResult('mode_result', { requestId, status: 'unavailable' });
    return;
  }
  const controller = controlFor(requestId);
  if (controller.signal.aborted) {
    emitQoderResult('mode_result', {
      requestId, status: 'error', reason: 'Qoder control cancelled.', ...observedQoderModeFields(),
    });
    return;
  }
  const trimmedMode = rawMode.trim();
  if (!trimmedMode || !VALID_PERMISSION_MODES.has(trimmedMode)) {
    emitQoderResult('mode_result', {
      requestId,
      status: 'invalid',
      choices: [...VALID_PERMISSION_MODES],
      reason: `Unsupported Qoder permission mode: ${rawMode}`,
    });
    return;
  }
  const targetMode = trimmedMode as QoderAcpModeId;
  if (!session.isConnected() && awaitApplyWhenCold && !isRunnerBusy() && !startupForkPending) {
    const previousModeId = session.getState().currentModeId ?? observedModeId ?? session.getDesiredConfig().modeId;
    try {
      await session.open(controller.signal);
      if (closing) return;
    } catch (error) {
      if (closing) return;
      const cancelled = controller.signal.aborted;
      const rollback = await rollbackQoderRuntime({
        previousModeId,
        restoreModelEffort: false,
        restoreMode: true,
      });
      emitQoderResult('mode_result', {
        requestId,
        status: !cancelled && isRpcInvalidError(error) ? 'invalid' : 'error',
        ...(!cancelled && isRpcInvalidError(error) ? { choices: [...VALID_PERMISSION_MODES] } : {}),
        reason: cancelled ? 'Qoder control cancelled.' : (error instanceof Error ? error.message : String(error)),
        rollback,
        ...observedQoderModeFields(),
      });
      return;
    }
  }
  if (!session.isConnected() || isRunnerBusy() || startupForkPending) {
    queueDeferredMode(requestId, targetMode);
    emitQoderResult('mode_result', {
      requestId,
      status: 'future_only',
      mode: targetMode,
    });
    return;
  }
  if (deferredMode) {
    const stale = deferredMode;
    deferredMode = undefined;
    controlFor(stale.requestId).abort('superseded');
    emitDeferredModeFinal([stale.requestId], {
      status: 'superseded',
      reason: `Superseded by Qoder mode request ${requestId}.`,
    });
  }
  const stateBefore = session.getState();
  const previousModeId = stateBefore.currentModeId ?? observedModeId;
  captureModeControlSnapshot(requestId, previousModeId);
  try {
    let nextState = stateBefore;
    if (targetMode !== stateBefore.currentModeId) {
      nextState = await session.setMode(targetMode, controller.signal);
      if (closing) return;
    } else {
      session.setDesiredMode(targetMode);
    }
    if (controller.signal.aborted) {
      if (closing) return;
      const rollback = await rollbackQoderRuntime({
        previousModeId,
        restoreModelEffort: false,
        restoreMode: true,
      });
      emitQoderResult('mode_result', {
        requestId,
        status: 'error',
        reason: 'Qoder control cancelled.',
        rollback,
        ...observedQoderModeFields(),
      });
      return;
    }
    publishObservedModeRuntime(nextState, targetMode);
    const observed = observedQoderModeFields();
    const effectiveMode = (observed.observedMode && VALID_PERMISSION_MODES.has(observed.observedMode)
      ? observed.observedMode
      : targetMode) as QoderAcpModeId;
    emitQoderResult('mode_result', {
      requestId,
      status: 'applied',
      mode: effectiveMode,
      ...observed,
    });
  } catch (error) {
    if (closing) return;
    const cancelled = controller.signal.aborted;
    const rollback = await rollbackQoderRuntime({
      previousModeId,
      restoreModelEffort: false,
      restoreMode: true,
    });
    emitQoderResult('mode_result', {
      requestId,
      status: !cancelled && isRpcInvalidError(error) ? 'invalid' : 'error',
      ...(!cancelled && isRpcInvalidError(error) ? { choices: [...VALID_PERMISSION_MODES] } : {}),
      reason: cancelled ? 'Qoder control cancelled.' : (error instanceof Error ? error.message : String(error)),
      rollback,
      ...observedQoderModeFields(),
    });
  }
}

async function handleEffortCommand(requestId: string, rawEffort: string, awaitApplyWhenCold = false): Promise<void> {
  if (closing) {
    emitQoderResult('effort_result', { requestId, status: 'unavailable' });
    return;
  }
  const controller = controlFor(requestId);
  if (controller.signal.aborted) {
    emitQoderResult('effort_result', {
      requestId, status: 'error', reason: 'Qoder control cancelled.', ...observedQoderConfigFields(),
    });
    return;
  }
  const supported = resolveSupportedEffortsForCurrentState();
  const check = validateQoderCommandEffort(rawEffort, supported);
  if (!check.ok) {
    emitQoderResult('effort_result', { requestId, status: 'invalid', choices: check.supported });
    return;
  }
  const stateBefore = session.getState();
  let previousModelId = stateBefore.currentModelId;
  let previousEffort = stateBefore.currentReasoningEffort;
  if (!session.isConnected() && awaitApplyWhenCold && !isRunnerBusy() && !startupForkPending) {
    try {
      // An attached task is the only turn that could drain a cold deferred
      // patch. Open it here so confirmation precedes daemon-side submission.
      await session.open(controller.signal);
      if (closing) return;
    } catch (error) {
      if (closing) return;
      const rollback = await rollbackQoderRuntime({ previousModelId, previousEffort });
      emitQoderResult('effort_result', {
        requestId,
        status: isRpcInvalidError(error) ? 'invalid' : 'error',
        choices: publicQoderEffortChoices(session.getState().availableReasoningEfforts.map(opt => opt.value)),
        rollback,
        ...observedQoderConfigFields(),
      });
      return;
    }
  }
  const openedState = session.getState();
  previousModelId = openedState.currentModelId;
  previousEffort = openedState.currentReasoningEffort;
  captureControlSnapshot(requestId, previousModelId, previousEffort);
  if (awaitApplyWhenCold && deferredConfig && !isRunnerBusy() && !startupForkPending) {
    // A cold deferred intent from a previous command must never execute before
    // this attached task. Register the newest intent first, then settle it now
    // instead of taking the immediate effort-only branch.
    emitQoderResult('effort_result', { requestId, status: 'future_only' });
    queueDeferredConfig(requestId, {
      ...(deferredConfig.model !== undefined ? { model: deferredConfig.model } : {}),
      effort: check.normalized,
      effortOptional: false,
    });
    await applyDeferredConfigIfNeeded();
    return;
  }
  if (!session.isConnected() || isRunnerBusy() || startupForkPending) {
    queueDeferredConfig(requestId, {
      ...(applyingConfig?.model !== undefined || deferredConfig?.model !== undefined
        ? { model: applyingConfig?.model ?? deferredConfig!.model }
        : {}),
      effort: check.normalized,
      effortOptional: false,
    });
    emitQoderResult('effort_result', { requestId, status: 'future_only' });
    return;
  }
  try {
    const nextState = await session.setConfigOption('reasoning_effort', check.normalized, controller.signal);
    if (closing) return;
    emitObservedEffortFromState(nextState);
    emitQoderResult('effort_result', { requestId, status: 'applied' });
  } catch (error) {
    if (closing) return;
    const rollback = await rollbackQoderRuntime({ previousModelId, previousEffort });
    emitQoderResult('effort_result', {
      requestId,
      status: isRpcInvalidError(error) ? 'invalid' : 'error',
      choices: publicQoderEffortChoices(session.getState().availableReasoningEfforts.map(opt => opt.value)),
      rollback,
      ...observedQoderConfigFields(),
    });
  }
}

async function handleConfigCommand(
  requestId: string,
  rawModel?: string,
  rawEffort?: string,
  effortOptional = false,
): Promise<void> {
  if (closing) {
    emitQoderResult('config_result', { requestId, status: 'unavailable' });
    return;
  }
  const controller = controlFor(requestId);
  if (controller.signal.aborted) {
    emitQoderResult('config_result', {
      requestId, status: 'error', reason: 'Qoder control cancelled.', ...observedQoderConfigFields(),
    });
    return;
  }
  const hasModel = rawModel !== undefined;
  const hasEffort = rawEffort !== undefined;
  if (!hasModel && !hasEffort) {
    emitQoderResult('config_result', { requestId, status: 'invalid', reason: 'Missing model or effort.' });
    return;
  }

  // Effort-only config command shares the same validation & ACP path.
  if (!hasModel && hasEffort) {
    const supported = resolveSupportedEffortsForCurrentState();
    const check = validateQoderCommandEffort(rawEffort, supported);
    if (!check.ok) {
      emitQoderResult('config_result', {
        requestId,
        status: 'invalid',
        choices: check.supported,
        reason: check.reason,
      });
      return;
    }
    if (!session.isConnected() || isRunnerBusy() || startupForkPending) {
      queueDeferredConfig(requestId, {
        ...(applyingConfig?.model !== undefined || deferredConfig?.model !== undefined
          ? { model: applyingConfig?.model ?? deferredConfig!.model }
          : {}),
        effort: check.normalized,
        effortOptional,
      });
      emitQoderResult('config_result', {
        requestId,
        status: 'future_only',
        reasoningEffort: isQoderReasoningEffort(check.normalized) ? check.normalized : null,
      });
      return;
    }
    const stateBefore = session.getState();
    const previousModelId = stateBefore.currentModelId;
    const previousEffort = stateBefore.currentReasoningEffort;
    captureControlSnapshot(requestId, previousModelId, previousEffort);
    try {
      const nextState = await session.setConfigOption('reasoning_effort', check.normalized, controller.signal);
      if (closing) return;
      const observedEffort = emitObservedEffortFromState(nextState);
      emitQoderResult('config_result', {
        requestId,
        status: 'applied',
        ...(nextState.currentModelId ? { model: nextState.currentModelId } : {}),
        reasoningEffort: observedEffort,
        choices: nextState.availableReasoningEfforts.map(opt => opt.value),
      });
    } catch (error) {
      if (closing) return;
      const rollback = await rollbackQoderRuntime({ previousModelId, previousEffort });
      emitQoderResult('config_result', {
        requestId,
        status: isRpcInvalidError(error) ? 'invalid' : 'error',
        choices: publicQoderEffortChoices(session.getState().availableReasoningEfforts.map(opt => opt.value)),
        reason: error instanceof Error ? error.message : String(error),
        rollback,
        ...observedQoderConfigFields(),
      });
    }
    return;
  }

  const trimmedModel = rawModel!.trim();
  if (!trimmedModel) {
    emitQoderResult('config_result', { requestId, status: 'invalid', reason: 'Model must be non-empty.' });
    return;
  }

  const resolvedModelId = resolveQoderModelId(trimmedModel, toAcpModelInfos());
  if (!resolvedModelId) {
    emitQoderResult('config_result', { requestId, status: 'invalid', reason: 'Model must be non-empty.' });
    return;
  }

  const builtin = findQoderBuiltinModel(resolvedModelId);
  let effectiveHasEffort = hasEffort;
  if (effectiveHasEffort && builtin?.verifiedReasoningEfforts !== undefined) {
    const preCheck = validateQoderCommandEffort(rawEffort!, builtin.verifiedReasoningEfforts);
    if (!preCheck.ok) {
      if (effortOptional) {
        effectiveHasEffort = false;
      } else {
        emitQoderResult('config_result', {
          requestId,
          status: 'invalid',
          choices: preCheck.supported,
          reason: preCheck.reason,
        });
        return;
      }
    }
  }

  if (!session.isConnected() || isRunnerBusy() || startupForkPending) {
    let normalizedEffort: string | undefined;
    if (effectiveHasEffort) {
      const check = validateQoderCommandEffort(rawEffort!, builtin?.verifiedReasoningEfforts);
      if (!check.ok) {
        if (!effortOptional) {
          emitQoderResult('config_result', {
            requestId,
            status: 'invalid',
            choices: check.supported,
            reason: check.reason,
          });
          return;
        }
      } else {
        normalizedEffort = check.normalized;
      }
    }
    // Keep the pending patch in the runner, not in QoderAcpSession's automatic
    // open options: open() must first establish the previous runtime so this
    // explicit patch can be validated and, when necessary, compensated.
    queueDeferredConfig(requestId, {
      model: resolvedModelId,
      ...(normalizedEffort !== undefined ? { effort: normalizedEffort, effortOptional } : {}),
    });
    emitQoderResult('config_result', {
      requestId,
      status: 'future_only',
      model: resolvedModelId,
      reasoningEffort: normalizedEffort !== undefined
        ? (isQoderReasoningEffort(normalizedEffort) ? normalizedEffort : null)
        : null,
    });
    return;
  }

  const stateBefore = session.getState();
  const previousModelId = stateBefore.currentModelId;
  const previousEffort = stateBefore.currentReasoningEffort;
  captureControlSnapshot(requestId, previousModelId, previousEffort);

  try {
    let afterModelState = stateBefore;
    if (resolvedModelId !== previousModelId) {
      afterModelState = await session.setModel(resolvedModelId, controller.signal);
      if (closing) return;
    }
    if (effectiveHasEffort) {
      const liveSupported = afterModelState.configOptions.length > 0
        ? afterModelState.availableReasoningEfforts.map(opt => opt.value)
        : builtin?.verifiedReasoningEfforts;
      const effortCheck = validateQoderCommandEffort(rawEffort!, liveSupported);
      if (!effortCheck.ok) {
        if (!effortOptional) {
          if (closing) return;
          const rollback = await rollbackQoderRuntime({ previousModelId, previousEffort });
          emitQoderResult('config_result', {
            requestId,
            status: 'invalid',
            choices: effortCheck.supported,
            reason: effortCheck.reason,
            rollback,
            ...observedQoderConfigFields(),
          });
          return;
        }
      } else {
        try {
          const afterEffortState = await session.setConfigOption('reasoning_effort', effortCheck.normalized, controller.signal);
          if (closing) return;
          const observedEffort = emitObservedEffortFromState(afterEffortState);
          emitQoderResult('config_result', {
            requestId,
            status: 'applied',
            model: afterEffortState.currentModelId ?? resolvedModelId,
            reasoningEffort: observedEffort,
            choices: afterEffortState.availableReasoningEfforts.map(opt => opt.value),
          });
          return;
        } catch (effortError) {
          if (closing) return;
          if (!effortOptional || !isRpcInvalidError(effortError)) {
            const rollback = await rollbackQoderRuntime({ previousModelId, previousEffort });
            emitQoderResult('config_result', {
              requestId,
              status: isRpcInvalidError(effortError) ? 'invalid' : 'error',
              choices: publicQoderEffortChoices(afterModelState.availableReasoningEfforts.map(opt => opt.value)),
              reason: effortError instanceof Error ? effortError.message : String(effortError),
              rollback,
              ...observedQoderConfigFields(),
            });
            return;
          }
        }
      }
    }

    if (closing) return;
    const observedEffort = emitObservedEffortFromState(afterModelState);
    emitQoderResult('config_result', {
      requestId,
      status: 'applied',
      model: afterModelState.currentModelId ?? resolvedModelId,
      reasoningEffort: observedEffort,
      choices: afterModelState.availableReasoningEfforts.map(opt => opt.value),
    });
  } catch (error) {
    if (closing) return;
    const rollback = await rollbackQoderRuntime({ previousModelId, previousEffort });
    emitQoderResult('config_result', {
      requestId,
      status: isRpcInvalidError(error) ? 'invalid' : 'error',
      reason: error instanceof Error ? error.message : String(error),
      rollback,
      ...observedQoderConfigFields(),
    });
  }
}

/** Settle a prompt frame rejected before admission so its caller does not wait
 *  for a final that can no longer be produced. Frames without a validated
 *  turnId keep the historical log-only behavior. */
function rejectPromptFrame(
  turnId: string | undefined,
  dispatchAttempt: number | undefined,
  reason: string,
): void {
  output.line('[Qoder CLI] invalid input frame');
  output.error(`[qoder-vision] WARN rejected prompt frame: ${reason}\n`);
  if (!turnId) return;
  const now = Date.now();
  writeMinimaxFinal(output, {
    content: '图片或输入参数未通过校验，本轮未发送给 Qoder CLI。',
    errorCode: 'execution_failed',
    startedAtMs: now,
    completedAtMs: now,
    turnId,
    ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
  });
}

function receiveLine(line: string): void {
  if (!line.trim() || closing) return;
  if (!line.startsWith(FRAME_PREFIX)) {
    output.line('[Qoder CLI] ignoring non-frame input');
    return;
  }
  try {
    const encoded = line.slice(FRAME_PREFIX.length);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0) {
      throw new Error('invalid encoding');
    }
    const value: unknown = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid frame');
    const frame = value as Record<string, unknown>;
    validateFrameTurnIds(frame);
    validateFrameDispatchAttempts(frame);
    const turnId = parseFrameTurnId(frame);
    const dispatchAttempt = parseFrameDispatchAttempt(frame);

    if (frame.type === 'interrupt') {
      cancelActiveTurns();
      return;
    }
    if (frame.type === 'cancel_config') {
      if (typeof frame.requestId !== 'string' || !frame.requestId || frame.requestId.length > 128) {
        throw new Error('invalid cancel_config frame');
      }
      cancelQoderControl(frame.requestId);
      return;
    }
    if (frame.type === 'effort') {
      if (typeof frame.requestId !== 'string' || !frame.requestId || frame.requestId.length > 128) {
        throw new Error('invalid effort frame');
      }
      if (typeof frame.effort !== 'string'
        || (frame.awaitApply !== undefined && typeof frame.awaitApply !== 'boolean')) {
        emitQoderResult('effort_result', { requestId: frame.requestId, status: 'invalid' });
        return;
      }
      const requestId = frame.requestId;
      const effort = frame.effort;
      const awaitApply = frame.awaitApply === true;
      controlFor(requestId);
      pendingControlCommands++;
      configUpdateTail = configUpdateTail
        .catch(() => {})
        .then(() => handleEffortCommand(requestId, effort, awaitApply))
        .finally(() => {
          pendingControlCommands--;
          if (!closing && pendingControlCommands === 0 && queue.length > 0) void pump();
        });
      return;
    }
    if (frame.type === 'config') {
      if (typeof frame.requestId !== 'string' || !frame.requestId || frame.requestId.length > 128) {
        throw new Error('invalid config frame');
      }
      if ((frame.model !== undefined && typeof frame.model !== 'string')
        || (frame.effort !== undefined && typeof frame.effort !== 'string')
        || (frame.effortOptional !== undefined && typeof frame.effortOptional !== 'boolean')) {
        emitQoderResult('config_result', { requestId: frame.requestId, status: 'invalid' });
        return;
      }
      const requestId = frame.requestId;
      const model = frame.model as string | undefined;
      const effort = frame.effort as string | undefined;
      const effortOptional = frame.effortOptional === true;
      controlFor(requestId);
      pendingControlCommands++;
      configUpdateTail = configUpdateTail
        .catch(() => {})
        .then(() => handleConfigCommand(requestId, model, effort, effortOptional))
        .finally(() => {
          pendingControlCommands--;
          if (!closing && pendingControlCommands === 0 && queue.length > 0) void pump();
        });
      return;
    }
    if (frame.type === 'mode') {
      if (typeof frame.requestId !== 'string' || !frame.requestId || frame.requestId.length > 128) {
        throw new Error('invalid mode frame');
      }
      if (typeof frame.mode !== 'string'
        || (frame.awaitApply !== undefined && typeof frame.awaitApply !== 'boolean')) {
        emitQoderResult('mode_result', {
          requestId: frame.requestId,
          status: 'invalid',
          choices: [...VALID_PERMISSION_MODES],
        });
        return;
      }
      const requestId = frame.requestId;
      const mode = frame.mode;
      const awaitApply = frame.awaitApply === true;
      controlFor(requestId);
      pendingControlCommands++;
      configUpdateTail = configUpdateTail
        .catch(() => {})
        .then(() => handleModeCommand(requestId, mode, awaitApply))
        .finally(() => {
          pendingControlCommands--;
          if (!closing && pendingControlCommands === 0 && queue.length > 0) void pump();
        });
      return;
    }
    if (frame.type === 'compact') {
      queue.push({
        kind: 'compact',
        content: '/compact',
        ...(turnId ? { turnId } : {}),
        ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
      });
      void pump();
      return;
    }
    if (frame.type === 'prompt') {
      if (typeof frame.text !== 'string') {
        rejectPromptFrame(turnId, dispatchAttempt, 'invalid prompt text');
        return;
      }
      let images: QoderImagePromptBlock[] | undefined;
      try {
        images = parseImages(frame.images);
      } catch (error) {
        rejectPromptFrame(
          turnId,
          dispatchAttempt,
          error instanceof Error ? error.message : 'invalid images',
        );
        return;
      }
      const localImages = parseQoderLocalImagePaths(frame.localImages, warning => {
        output.error(`[qoder-vision] WARN ${warning}\n`);
      });
      queue.push({
        kind: 'prompt',
        content: frame.text,
        ...(images ? { images } : {}),
        ...(localImages ? { localImages } : {}),
        ...(turnId ? { turnId } : {}),
        ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
      });
      void pump();
      return;
    }
    if (frame.type === 'message') {
      if (typeof frame.content !== 'string') throw new Error('invalid message frame');
      const localImages = parseQoderLocalImagePaths(frame.localImages, warning => {
        output.error(`[qoder-vision] WARN ${warning}\n`);
      });
      queue.push({
        kind: 'message',
        content: frame.content,
        ...(localImages ? { localImages } : {}),
        ...(turnId ? { turnId } : {}),
        ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
      });
      void pump();
      return;
    }
    throw new Error('invalid frame type');
  } catch {
    output.line('[Qoder CLI] invalid input frame');
  }
}

/** Initiate runner shutdown: drop queued turns, abort all in-flight turns, and
 *  gracefully close the ACP session once in-flight turns unwind. */
function close(): void {
  closing = true;
  if (!shutdownController.signal.aborted) {
    shutdownController.abort('closing');
  }
  queue.length = 0;
  cancelledLocalQueue.length = 0;
  deferredConfig = undefined;
  deferredMode = undefined;
  for (const controller of controlCancels.values()) controller.abort('closing');
  // Awaiting placeholders own no live promise or retry. Discard them during
  // shutdown so they cannot keep isRunnerBusy true forever; real executions
  // below still unwind through their normal finally path.
  for (let i = inFlight.length - 1; i >= 0; i--) {
    if (inFlight[i]!.recoveryState === 'awaiting_retry') inFlight.splice(i, 1);
  }
  for (const slot of inFlight) {
    if (slot.cot && slot.cotGen !== undefined) slot.cot.abort(slot.cotGen);
    slot.budget?.dispose();
    slot.pendingOutputs.length = 0;
    slot.controller.abort('closing');
  }
  startupForkAbort?.abort('closing');
  flushSettledInFlightHead();
  if (!isRunnerBusy() && !startupForkPending) finalizeShutdown(false);
}

// Swallow broken-pipe / closed-PTY I/O errors (EPIPE/EIO) across all stdio
// streams and enter graceful shutdown so a lost PTY never crashes on stdin EIO
// and leaks an orphaned qodercli subprocess.
for (const stream of [process.stdin, process.stdout, process.stderr]) {
  stream.on('error', (err: NodeJS.ErrnoException) => {
    if (isIgnorableStreamError(err) || err.code === 'EIO') {
      close();
      return;
    }
    throw err;
  });
}

function onTerminationSignal(): void {
  if (closing) {
    finalizeShutdown(true);
    return;
  }
  close();
}

process.on('exit', restoreStdinRawMode);
process.on('SIGTERM', onTerminationSignal);
process.on('SIGHUP', onTerminationSignal);
// SIGINT while busy cancels active/queued turns (keeping the runner alive for
// follow-up messages); SIGINT while idle exits cleanly.
process.on('SIGINT', () => {
  if (inFlight.length > 0 || (!startupForkPending && queue.length > 0)) cancelActiveTurns();
  else close();
});
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (data: string) => {
  const controlPattern = /[\x03\r\n\x7f\b]/g;
  let cursor = 0;

  const appendSegment = (segment: string) => {
    if (!segment || discardingOversized) return;
    const segBytes = Buffer.byteLength(segment, 'utf8');
    if (bufferBytes + segBytes > MAX_INPUT_FRAME_BYTES) {
      buffer = '';
      bufferBytes = 0;
      discardingOversized = true;
      output.line('[Qoder CLI] input frame exceeds limit');
      output.error('Qoder CLI input frame exceeds limit\n');
      return;
    }
    buffer += segment;
    bufferBytes += segBytes;
  };

  for (;;) {
    controlPattern.lastIndex = cursor;
    const match = controlPattern.exec(data);
    if (!match) {
      appendSegment(data.slice(cursor));
      break;
    }
    if (match.index > cursor) {
      appendSegment(data.slice(cursor, match.index));
    }
    const ch = match[0];
    cursor = match.index + 1;
    if (ch === '\x03') {
      cancelActiveTurns();
      buffer = '';
      bufferBytes = 0;
      discardingOversized = false;
    } else if (ch === '\r' || ch === '\n') {
      if (discardingOversized) {
        discardingOversized = false;
        buffer = '';
        bufferBytes = 0;
      } else {
        const line = buffer;
        buffer = '';
        bufferBytes = 0;
        receiveLine(line);
      }
    } else if (ch === '\x7f' || ch === '\b') {
      if (!discardingOversized && buffer.length > 0) {
        buffer = buffer.slice(0, -1);
        bufferBytes = Buffer.byteLength(buffer, 'utf8');
      }
    }
  }
});
process.stdin.on('end', close);
process.stdin.resume();

if (forkSessionFlag) {
  const sourceSessionId = nativeSessionId!;
  const forkTimeoutMs = timeoutMs !== undefined ? Math.min(timeoutMs, 30_000) : 30_000;
  const controller = new AbortController();
  startupForkAbort = controller;
  const forkTimer = setTimeout(() => controller.abort('fork_timeout'), forkTimeoutMs);
  forkTimer.unref?.();
  void session.open(controller.signal).then(() => {
    clearTimeout(forkTimer);
    startupForkAbort = undefined;
    startupForkPending = false;
    if (closing) {
      finalizeShutdown();
      return;
    }
    if (!session.sessionId || session.sessionId === sourceSessionId) {
      output.error('qoder runner: session fork did not return a new session ID\n');
      closing = true;
      shutdownExiting = true;
      queue.length = 0;
      void session.close(false).finally(() => {
        restoreStdinRawMode();
        process.exit(1);
      });
      return;
    }
    output.line('Qoder CLI runner ready (qodercli ACP).');
    prompt();
    emitProgramStatus('idle');
    if (queue.length > 0) void pump();
  }, (error) => {
    clearTimeout(forkTimer);
    startupForkAbort = undefined;
    startupForkPending = false;
    if (closing) {
      finalizeShutdown();
      return;
    }
    maybeEmitStartupEffortRejection(error);
    const detail = controller.signal.reason === 'fork_timeout'
      ? `timed out after ${forkTimeoutMs}ms`
      : (error instanceof Error ? error.message : String(error)).slice(0, 4096);
    output.error(`qoder runner: session fork failed: ${detail}\n`);
    closing = true;
    shutdownExiting = true;
    queue.length = 0;
    void session.close(false).finally(() => {
      restoreStdinRawMode();
      process.exit(1);
    });
  });
} else {
  if (nativeSessionId) output.marker('thread', { threadId: nativeSessionId });
  output.line('Qoder CLI runner ready (qodercli ACP).');
  prompt();
  emitProgramStatus('idle');
}

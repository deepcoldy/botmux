#!/usr/bin/env node
/** Long-lived Botmux framed stdin bridge around Qoder CLI's native ACP sessions. */
import { resolve } from 'node:path';
import { RunnerControlWriter } from './adapters/cli/runner-control-channel.js';
import { MinimaxTurnBudget, parseMinimaxTurnTimeout } from './services/minimax-turn-budget.js';
import { writeMinimaxFinal } from './services/minimax-final-control.js';
import {
  QoderAcpSession,
  normalizeQoderAcpMcpServers,
  parseQoderIdleTimeout,
  type QoderAcpMcpServer,
  type QoderAcpModeId,
  type QoderImagePromptBlock,
  type QoderMcpServersInput,
  type QoderPromptBlock,
} from './services/qoder-acp.js';
import { QoderCotCollector, batchQoderCotEntries } from './services/qoder-cot.js';
import { bindQoderTurnBudget, createQoderUserInputHandler } from './services/qoder-user-input.js';
import { isIgnorableStreamError } from './utils/stdio-epipe-guard.js';

const FRAME_PREFIX = '::botmux-qodercli:';
const MAX_INPUT_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_MCP_SERVERS_JSON_BYTES = 64 * 1024;
const VALID_PERMISSION_MODES = new Set<string>(['default', 'acceptEdits', 'auto', 'dontAsk', 'yolo']);

const output = new RunnerControlWriter();
const values = new Map<string, string>();
const pluginDirs: string[] = [];
const addDirs: string[] = [];
let yoloFlag = false;
let forkSessionFlag = false;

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
    if (value.trim()) addDirs.push(resolve(value));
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

function publishReasoningEffort(reasoningEffort: string | null): void {
  if (closing || !nativeSessionId) return;
  if (hasPublishedReasoningEffort && lastPublishedReasoningEffort === reasoningEffort) return;
  hasPublishedReasoningEffort = true;
  lastPublishedReasoningEffort = reasoningEffort;
  output.marker('reasoning_observed', { nativeSessionId, reasoningEffort });
}

const session = new QoderAcpSession({
  executable,
  cwd,
  env: nativeEnv,
  extraCliArgs,
  ...(mcpServers?.length ? { mcpServers } : {}),
  additionalDirectories: addDirs.length > 0 ? addDirs : undefined,
  nativeSessionId,
  forkSession: forkSessionFlag,
  model: values.get('--model'),
  effort: values.get('--effort'),
  modeId: permissionMode,
  idleTimeoutMs,
  onSession(sessionId) {
    // Publish immediately so a mid-turn runner crash still preserves this session for resume.
    if (nativeSessionId === sessionId) return;
    nativeSessionId = sessionId;
    hasPublishedReasoningEffort = false;
    lastPublishedReasoningEffort = undefined;
    if (!closing) output.marker('thread', { threadId: sessionId });
  },
  onStateChange(state) {
    observedModeId = state.currentModeId;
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
    if (closing || !nativeSessionId) return;
    const mode = observedModeId ?? session.getState().currentModeId;
    output.marker('runtime', {
      threadId: nativeSessionId,
      ...runtime,
      ...(mode ? { mode } : {}),
    });
  },
  onReasoningEffort(reasoningEffort) {
    publishReasoningEffort(reasoningEffort);
  },
  onWarning(warning) {
    // Non-fatal gateway reconcile diagnostic (the turn still runs; the
    // gateway entry may be absent, e.g. a refused symlink path).
    output.error(`[mcp-gateway] WARN ${warning}\n`);
  },
});

interface QueuedTurn {
  content: string;
  images?: QoderImagePromptBlock[];
  turnId?: string;
  dispatchAttempt?: number;
}

let active: AbortController | undefined;
let activeBudget: MinimaxTurnBudget | undefined;
let activeInterrupted = false;
const cot = new QoderCotCollector();
let activeCotGen: number | undefined;
let startupForkPending = forkSessionFlag;
let startupForkAbort: AbortController | undefined;
let closing = false;
let shutdownExiting = false;
let processing = false;
let buffer = '';
let bufferBytes = 0;
let discardingOversized = false;
const queue: QueuedTurn[] = [];
const prompt = () => output.line('›');
let displayLineStart = true;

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

function finalizeShutdown(): void {
  // Idempotent across overlapping SIGTERM/SIGHUP/stdin-EOF events.
  if (shutdownExiting) return;
  shutdownExiting = true;
  void session.close(true).finally(() => process.exit(0));
}

/** Cooperatively cancel the active turn via ACP `session/cancel` so the warm
 *  subprocess survives for subsequent turns; fall back to aborting the turn
 *  controller if cancellation arrives while the connection is still opening. */
function cancelActiveTurn(): void {
  if (!active || active.signal.aborted) return;
  activeInterrupted = true;
  // Fence CoT immediately so late session/update chunks arriving during
  // cooperative session/cancel cannot emit into the aborted turn.
  if (activeCotGen !== undefined) cot.abort(activeCotGen);
  // Dispose turn budget immediately so unwinding an Ask wait during cancel
  // cannot resume the timer and misclassify user cancel as turn_budget_exhausted.
  activeBudget?.dispose();
  const signalled = session.cancel();
  if (!signalled) {
    active.abort('cancelled');
  }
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

/** Process queued framed turns sequentially on the persistent ACP session. */
async function drain(): Promise<void> {
  if (processing || closing || startupForkPending) return;
  processing = true;
  let emittedWorking = false;
  try {
    while (queue.length && !closing) {
      const turn = queue.shift()!;
      const startedAtMs = Date.now();
      const controller = new AbortController();
      active = controller;
      activeInterrupted = false;
      const cotGen = cot.beginTurn();
      activeCotGen = cotGen;
      const cotEnvelope = {
        ...(turn.turnId ? { turnId: turn.turnId } : {}),
        ...(turn.dispatchAttempt !== undefined ? { dispatchAttempt: turn.dispatchAttempt } : {}),
      };
      const emitCot = (entries: ReturnType<QoderCotCollector['observe']>) => {
        if (closing || activeInterrupted || controller.signal.aborted || entries.length === 0) return;
        for (const batch of batchQoderCotEntries(entries, cotEnvelope)) {
          output.marker('cot', {
            entries: batch,
            ...cotEnvelope,
          });
        }
      };
      const budget = new MinimaxTurnBudget(timeoutMs, () => {
        cot.abort(cotGen);
        controller.abort('turn_budget_exhausted');
      });
      activeBudget = budget;
      if (!emittedWorking) {
        emitProgramStatus('working');
        emittedWorking = true;
      }
      output.line('[Qoder CLI] running…');
      try {
        const userInputHandler = createQoderUserInputHandler({
          sessionId: nativeEnv.BOTMUX_SESSION_ID ?? '',
          larkAppId: nativeEnv.BOTMUX_LARK_APP_ID ?? '',
          chatId: nativeEnv.BOTMUX_CHAT_ID ?? '',
          rootMessageId: nativeEnv.BOTMUX_ROOT_MESSAGE_ID,
          originTurnId: turn.turnId,
          env: nativeEnv,
        });
        const budgetInteractionHandler = bindQoderTurnBudget(budget, controller.signal);
        const result = await session.runTurn({
          ...buildTurnPromptBlocks(turn),
          onInteractionPending: waiting => {
            if (activeInterrupted || closing) budget.dispose();
            else budgetInteractionHandler(waiting);
          },
          onUserInput: userInputHandler,
          onUpdate(update) {
            if (closing) return;
            if (update.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string') {
              displayText(update.content.text);
            } else if (update.sessionUpdate === 'tool_call') {
              finishDisplay();
              displayText(`[tool] ${update.title ?? 'tool'}`);
              finishDisplay();
            }
            // CoT is strictly cosmetic: never let a display error tear down the ACP wire.
            try { emitCot(cot.observe(update, cotGen)); } catch { /* ignore */ }
          },
        }, controller.signal);
        if (!closing) {
          if (result.stopReason === 'cancelled' || activeInterrupted) {
            // Fence CoT on ACP-reported cancel so no trailing entries leak after cancel.
            cot.abort(cotGen);
            const message = result.content || 'Qoder CLI 本轮执行已中断。';
            if (!result.content) {
              finishDisplay();
              displayText(message);
              finishDisplay();
            }
            writeMinimaxFinal(output, {
              content: message,
              errorCode: 'cancelled',
              ...(turn.turnId ? { turnId: turn.turnId } : {}),
              ...(turn.dispatchAttempt !== undefined ? { dispatchAttempt: turn.dispatchAttempt } : {}),
              startedAtMs,
              completedAtMs: Date.now(),
            });
          } else {
            // Flush trailing reasoning and close open tool nodes before final settles
            // the reply card without leaking final assistant text into CoT.
            try { emitCot(cot.flush(cotGen)); } catch { /* ignore */ }
            writeMinimaxFinal(output, {
              content: result.content,
              ...(turn.turnId ? { turnId: turn.turnId } : {}),
              ...(turn.dispatchAttempt !== undefined ? { dispatchAttempt: turn.dispatchAttempt } : {}),
              startedAtMs,
              completedAtMs: Date.now(),
            });
          }
        }
      } catch (error) {
        if (!closing) {
          const errorCode = activeInterrupted
            ? 'cancelled'
            : controller.signal.reason === 'turn_budget_exhausted'
              ? 'turn_budget_exhausted'
              : controller.signal.aborted
                ? 'cancelled'
                : 'execution_failed';
          // Never flush trailing CoT on an aborted/cancelled/budget-exhausted turn whose
          // terminal may already be settled; flush trailing progress only on execution_failed.
          if (errorCode === 'execution_failed') {
            try { emitCot(cot.flush(cotGen)); } catch { /* ignore */ }
          } else {
            cot.abort(cotGen);
          }
          const message = errorCode === 'turn_budget_exhausted'
            ? `Qoder CLI 单轮总预算已耗尽（${timeoutMs}ms）。模型输出和工具进度不会重置此预算；可在机器人设置中调大或清空单轮总预算后重新拉起会话。`
            : errorCode === 'cancelled'
              ? 'Qoder CLI 本轮执行已中断。'
              : `Qoder CLI 执行失败：${(error instanceof Error ? error.message : String(error)).slice(0, 16_384)}`;
          finishDisplay();
          displayText(message);
          finishDisplay();
          writeMinimaxFinal(output, {
            content: message,
            errorCode,
            ...(turn.turnId ? { turnId: turn.turnId } : {}),
            ...(turn.dispatchAttempt !== undefined ? { dispatchAttempt: turn.dispatchAttempt } : {}),
            startedAtMs,
            completedAtMs: Date.now(),
          });
        }
      } finally {
        cot.abort(cotGen);
        activeCotGen = undefined;
        budget.dispose();
        activeBudget = undefined;
        active = undefined;
        activeInterrupted = false;
      }
      if (!closing) {
        finishDisplay();
        // Avoid emitting a premature `idle` / prompt marker when another turn is already queued.
        if (queue.length === 0) {
          prompt();
          emitProgramStatus('idle');
          emittedWorking = false;
        }
      }
    }
  } finally {
    processing = false;
    if (closing) {
      finalizeShutdown();
    } else if (emittedWorking) {
      // Guaranteed fallback: never leave worker.ts wedged in `working` even if an unexpected error escapes.
      try {
        finishDisplay();
        prompt();
        emitProgramStatus('idle');
      } catch { /* stream error handler will close */ }
      emittedWorking = false;
    }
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

function parseImages(raw: unknown): QoderImagePromptBlock[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error('invalid images');
  const images: QoderImagePromptBlock[] = [];
  for (const item of raw) {
    if (
      !item
      || typeof item !== 'object'
      || Array.isArray(item)
      || typeof (item as Record<string, unknown>).mimeType !== 'string'
      || !(item as Record<string, string>).mimeType.trim()
      || typeof (item as Record<string, unknown>).data !== 'string'
    ) {
      throw new Error('invalid image entry');
    }
    const entry = item as Record<string, unknown>;
    images.push({
      type: 'image',
      mimeType: (entry.mimeType as string).trim(),
      data: entry.data as string,
      ...(typeof entry.uri === 'string' && entry.uri.trim() ? { uri: entry.uri.trim() } : {}),
    });
  }
  return images.length > 0 ? images : undefined;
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
      cancelActiveTurn();
      return;
    }
    if (frame.type === 'compact') {
      queue.push({
        content: '/compact',
        ...(turnId ? { turnId } : {}),
        ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
      });
      void drain();
      return;
    }
    if (frame.type === 'prompt') {
      if (typeof frame.text !== 'string') throw new Error('invalid prompt frame');
      const images = parseImages(frame.images);
      queue.push({
        content: frame.text,
        ...(images ? { images } : {}),
        ...(turnId ? { turnId } : {}),
        ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
      });
      void drain();
      return;
    }
    if (frame.type === 'message') {
      if (typeof frame.content !== 'string') throw new Error('invalid message frame');
      queue.push({
        content: frame.content,
        ...(turnId ? { turnId } : {}),
        ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
      });
      void drain();
      return;
    }
    throw new Error('invalid frame type');
  } catch {
    output.line('[Qoder CLI] invalid input frame');
  }
}

/** Initiate runner shutdown: drop queued turns, abort any active turn, and
 *  gracefully close the ACP session once drain() unwinds. */
function close(): void {
  closing = true;
  queue.length = 0;
  if (activeCotGen !== undefined) cot.abort(activeCotGen);
  startupForkAbort?.abort('closing');
  active?.abort('closing');
  if (!processing && !startupForkPending) finalizeShutdown();
}

// Swallow broken-pipe / closed-PTY writes (EPIPE/EIO) and enter graceful shutdown.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (err: NodeJS.ErrnoException) => {
    if (isIgnorableStreamError(err) || err.code === 'EIO') {
      close();
      return;
    }
    throw err;
  });
}

process.on('SIGTERM', close);
process.on('SIGHUP', close);
// SIGINT while busy cancels only the active turn (keeping the runner alive for
// follow-up messages); SIGINT while idle exits cleanly.
process.on('SIGINT', () => {
  if (active) cancelActiveTurn();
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
      cancelActiveTurn();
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
      void session.close(false).finally(() => process.exit(1));
      return;
    }
    output.line('Qoder CLI runner ready (qodercli ACP).');
    prompt();
    emitProgramStatus('idle');
    if (queue.length > 0) void drain();
  }, (error) => {
    clearTimeout(forkTimer);
    startupForkAbort = undefined;
    startupForkPending = false;
    if (closing) {
      finalizeShutdown();
      return;
    }
    const detail = controller.signal.reason === 'fork_timeout'
      ? `timed out after ${forkTimeoutMs}ms`
      : (error instanceof Error ? error.message : String(error)).slice(0, 4096);
    output.error(`qoder runner: session fork failed: ${detail}\n`);
    closing = true;
    shutdownExiting = true;
    queue.length = 0;
    void session.close(false).finally(() => process.exit(1));
  });
} else {
  if (nativeSessionId) output.marker('thread', { threadId: nativeSessionId });
  output.line('Qoder CLI runner ready (qodercli ACP).');
  prompt();
  emitProgramStatus('idle');
}

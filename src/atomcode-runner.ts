#!/usr/bin/env node
/** Long-lived Botmux framed stdin bridge around AtomCode's native ACP sessions. */
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { RunnerControlWriter } from './adapters/cli/runner-control-channel.js';
import { MinimaxTurnBudget, parseMinimaxTurnTimeout } from './services/minimax-turn-budget.js';
import { writeMinimaxFinal } from './services/minimax-final-control.js';
import {
  AtomcodeAcpSession,
  normalizeAtomcodeAcpMcpServers,
  parseAtomcodeIdleTimeout,
  type AtomcodeAcpMcpServer,
  type AtomcodeMcpServersInput,
  type AtomcodeAcpSessionInfo,
  type AtomcodeAcpUsageUpdate,
} from './services/atomcode-acp.js';
import {
  compactAtomcodeSessionInfo,
  compactAtomcodeUsageUpdate,
} from './services/atomcode-live-notifications.js';
import { AtomcodeCotCollector, batchAtomcodeCotEntries } from './services/atomcode-cot.js';
import { bridgeAtomcodeForm, bridgeAtomcodePermission } from './services/atomcode-user-input.js';
import { isIgnorableStreamError } from './utils/stdio-epipe-guard.js';

const FRAME_PREFIX = '::botmux-atomcode:';
// Must stay in sync with RUNNER_INPUT_MAX_LINE_BYTES in
// src/adapters/cli/runner-input.ts (the worker rejects over-cap frames before
// writing them). This is the receiving backstop for writers that bypass it.
const MAX_INPUT_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_MCP_SERVERS_JSON_BYTES = 64 * 1024;
const ATOMCODE_MCP_SERVERS_ENV = 'BOTMUX_ATOMCODE_MCP_SERVERS_JSON';
const FRAME_TURN_ID_MAX_CHARS = 256;
const FRAME_TURN_ID_KEYS = ['turnId', 'replyTurnId'] as const;
const FRAME_DISPATCH_ATTEMPT_KEYS = ['dispatchAttempt', 'replyDispatchAttempt'] as const;
const output = new RunnerControlWriter();
const values = new Map<string, string>();
const addDirs: string[] = [];
const seenAddDirs = new Set<string>();
// CLI dispatch keeps the hidden token in argv when re-execing a standalone binary.
const argOffset = process.argv[2] === '__atomcode-runner' ? 3 : 2;
for (let i = argOffset; i < process.argv.length; i += 2) {
  const key = process.argv[i];
  const value = process.argv[i + 1];
  if (value === undefined) {
    output.error('Invalid atomcode runner arguments\n');
    process.exit(2);
  }
  if (key === '--add-dir') {
    const trimmed = value.trim();
    if (!trimmed || /[\x00-\x1f\x7f]/.test(value) || trimmed.startsWith('-') || !isAbsolute(trimmed)) {
      output.error('atomcode runner: invalid --add-dir\n');
      process.exit(2);
    }
    try {
      lstatSync(trimmed);
      const st = statSync(trimmed);
      if (!st.isDirectory()) {
        output.error('atomcode runner: invalid --add-dir (not a directory)\n');
        process.exit(2);
      }
    } catch {
      output.error('atomcode runner: invalid --add-dir (directory does not exist)\n');
      process.exit(2);
    }
    let resolvedDir: string;
    try {
      resolvedDir = realpathSync(trimmed);
    } catch {
      resolvedDir = resolve(trimmed);
    }
    if (!seenAddDirs.has(resolvedDir)) {
      seenAddDirs.add(resolvedDir);
      addDirs.push(resolvedDir);
    }
    continue;
  }
  if (![
    '--atomcode-bin',
    '--data-dir',
    '--cwd',
    '--native-session-id',
    '--model',
    '--effort',
    '--permission',
    '--turn-timeout-ms',
    '--idle-timeout-ms',
    '--mcp-servers-json',
  ].includes(key)) {
    output.error('Invalid atomcode runner arguments\n');
    process.exit(2);
  }
  values.set(key, value);
}

const executable = values.get('--atomcode-bin');
const permission = values.get('--permission') ?? 'full';
let timeoutMs: number | undefined;
let idleTimeoutMs: number;
try {
  timeoutMs = parseMinimaxTurnTimeout(values.get('--turn-timeout-ms'));
} catch {
  output.error('atomcode runner: invalid --turn-timeout-ms (expected an integer from 1 to 2147483647)\n');
  process.exit(2);
}
try {
  idleTimeoutMs = parseAtomcodeIdleTimeout(values.get('--idle-timeout-ms'));
} catch {
  output.error('atomcode runner: invalid --idle-timeout-ms (expected an integer from 0 to 2147483647)\n');
  process.exit(2);
}
if (!executable || !['full', 'smart'].includes(permission)) {
  output.error('atomcode runner: missing --atomcode-bin or invalid --permission\n');
  process.exit(2);
}

const rawMcpServersJson = values.get('--mcp-servers-json') ?? process.env[ATOMCODE_MCP_SERVERS_ENV];
// Scrub immediately so no helper or child process in this runner can inherit dynamic MCP secrets.
delete process.env[ATOMCODE_MCP_SERVERS_ENV];
let mcpServers: AtomcodeAcpMcpServer[] | undefined;
if (rawMcpServersJson !== undefined && rawMcpServersJson.trim() !== '') {
  if (Buffer.byteLength(rawMcpServersJson, 'utf8') > MAX_MCP_SERVERS_JSON_BYTES) {
    output.error('atomcode runner: --mcp-servers-json exceeds limit\n');
    process.exit(2);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawMcpServersJson);
  } catch {
    // Do not echo SyntaxError.message: V8/Bun include raw JSON snippets that may contain headers/tokens.
    output.error('atomcode runner: invalid --mcp-servers-json (invalid JSON)\n');
    process.exit(2);
  }
  if (!parsed || typeof parsed !== 'object') {
    output.error('atomcode runner: invalid --mcp-servers-json (expected JSON object or array)\n');
    process.exit(2);
  }
  try {
    mcpServers = normalizeAtomcodeAcpMcpServers(parsed as AtomcodeMcpServersInput);
  } catch (err) {
    output.error(`atomcode runner: invalid --mcp-servers-json (${err instanceof Error ? err.message : String(err)})\n`);
    process.exit(2);
  }
}

const cwd = resolve(values.get('--cwd') ?? process.cwd());
const nativeEnv: NodeJS.ProcessEnv = {
  ...process.env,
  ...(values.has('--data-dir') ? { ATOMCODE_HOME: values.get('--data-dir') } : {}),
};
// Keep dynamic MCP server configs (which may hold headers/tokens) out of the child's ambient env.
delete nativeEnv[ATOMCODE_MCP_SERVERS_ENV];
delete nativeEnv.BOTMUX_MCP_GATEWAY_HTTP_TOKEN;
delete nativeEnv.BOTMUX_MCP_GATEWAY_TOKEN;

// Reuse one session-scoped ACP process across consecutive turns and release its
// native .lease lock automatically after idleTimeoutMs of inactivity.
let nativeSessionId = values.get('--native-session-id');
let lastPublishedUsageKey: string | undefined;
let lastPublishedSessionInfoKey: string | undefined;

function publishUsageUpdate(usage: AtomcodeAcpUsageUpdate): void {
  if (closing || !nativeSessionId) return;
  const compact = compactAtomcodeUsageUpdate(usage);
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

function publishSessionInfo(info: AtomcodeAcpSessionInfo): void {
  if (closing || !nativeSessionId) return;
  const compact = compactAtomcodeSessionInfo(info);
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

const session = new AtomcodeAcpSession({
  executable,
  cwd,
  env: nativeEnv,
  ...(addDirs.length > 0 ? { additionalDirectories: addDirs } : {}),
  ...(mcpServers?.length ? { mcpServers } : {}),
  nativeSessionId,
  model: values.get('--model'),
  effort: values.get('--effort'),
  permission: permission as 'full' | 'smart',
  idleTimeoutMs,
  onSession(sessionId) {
    // Publish immediately so a mid-turn runner crash still preserves this session for resume.
    if (nativeSessionId === sessionId) return;
    nativeSessionId = sessionId;
    lastPublishedUsageKey = undefined;
    lastPublishedSessionInfoKey = undefined;
    if (!closing) output.marker('thread', { threadId: sessionId });
  },
  onRuntime(runtime) {
    if (closing || !nativeSessionId) return;
    output.marker('runtime', { threadId: nativeSessionId, ...runtime });
  },
  onReasoningEffort(reasoningEffort) {
    if (closing || !nativeSessionId) return;
    output.marker('reasoning_observed', { nativeSessionId, reasoningEffort });
  },
  onSessionInfo(info) {
    publishSessionInfo(info);
  },
  onUsageUpdate(usage) {
    publishUsageUpdate(usage);
  },
  onWarning(warning) {
    if (closing) return;
    finishDisplay();
    displayText(`[mcp-gateway] WARN ${warning.slice(0, 2048)}`);
    finishDisplay();
  },
});

let active: AbortController | undefined;
let closing = false;
let shutdownExiting = false;
let processing = false;
let inFlightConfigUpdates = 0;
let buffer = '';
let bufferBytes = 0;
let discardingOversized = false;
const queue: Array<{ content: string; turnId?: string; dispatchAttempt?: number }> = [];
const prompt = () => output.line('›');
let displayLineStart = true;

// Prefix every displayed line and strip control bytes so model text can neither clear readyPattern nor forge OSC frames.
function displayText(text: string): void {
  for (const piece of text.replace(/\r/g, '').replace(/[\u2028\u2029]/g, '\n').split(/(\n)/)) {
    if (!piece) continue;
    if (displayLineStart) output.display('│ ');
    output.display(piece.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ch => ch === '\x1b' ? '␛' : ''));
    displayLineStart = piece === '\n';
  }
}

function finishDisplay(): void {
  if (!displayLineStart) output.line();
  displayLineStart = true;
}

function finalizeShutdown(): void {
  // Idempotent across overlapping SIGTERM/SIGHUP/stdin-EOF events; release any idle .lease before exit.
  if (shutdownExiting) return;
  shutdownExiting = true;
  void session.close(true).finally(() => process.exit(0));
}

/** Process queued framed turns sequentially on the persistent ACP session.
 *  Back-to-back queued turns reuse the warm process without triggering idle
 *  release; each turn gets an isolated MinimaxTurnBudget paused during human input. */
async function drain(): Promise<void> {
  if (processing || closing) return;
  processing = true;
  let emittedWorking = false;
  try {
    while (queue.length && !closing) {
      const turn = queue.shift()!;
      const startedAtMs = Date.now();
      const controller = new AbortController();
      active = controller;
      const budget = new MinimaxTurnBudget(timeoutMs, () => controller.abort('turn_budget_exhausted'));
      const cot = new AtomcodeCotCollector();
      const emitCot = (entries: ReturnType<AtomcodeCotCollector['observe']>) => {
        if (closing || controller.signal.aborted || entries.length === 0) return;
        for (const batch of batchAtomcodeCotEntries(entries)) {
          output.marker('cot', {
            entries: batch,
            ...(turn.turnId ? { turnId: turn.turnId } : {}),
            ...(turn.dispatchAttempt !== undefined ? { dispatchAttempt: turn.dispatchAttempt } : {}),
          });
        }
      };
      output.programStatus('working', 'atomcode');
      emittedWorking = true;
      output.line('[AtomCode] running…');
      try {
        const result = await session.runTurn({
          content: turn.content,
          onInteractionPending: waiting => {
            if (controller.signal.aborted || closing) budget.dispose();
            else budget.waitingForHuman(waiting);
          },
          onUserInput(method, params, signal) {
            const context = {
              sessionId: nativeEnv.BOTMUX_SESSION_ID ?? '',
              larkAppId: nativeEnv.BOTMUX_LARK_APP_ID ?? '',
              chatId: nativeEnv.BOTMUX_CHAT_ID ?? '',
              rootMessageId: nativeEnv.BOTMUX_ROOT_MESSAGE_ID,
              originTurnId: turn.turnId,
              originDispatchAttempt: turn.dispatchAttempt,
              env: nativeEnv,
            };
            return method === 'elicitation/create'
              ? bridgeAtomcodeForm(context, params, signal)
              : bridgeAtomcodePermission(context, params, signal);
          },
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
            try { emitCot(cot.observe(update)); } catch { /* ignore */ }
          },
        }, controller.signal);
        if (!closing) {
          if (result.latestUsage) publishUsageUpdate(result.latestUsage);
          if (result.sessionInfo) publishSessionInfo(result.sessionInfo);
          if (result.stopReason === 'cancelled') {
            // Ask-card timeout/cancel (or an interaction cancel result) settled the
            // turn cooperatively without a local Ctrl-C abort. Settle the reply card
            // as cancelled and keep the warm ACP process reusable (mirrors qoder-runner).
            try { emitCot(cot.flush()); } catch { /* ignore */ }
            const cancelledMessage = result.content || 'AtomCode 本轮执行已中断。';
            if (!result.content) {
              finishDisplay();
              displayText(cancelledMessage);
              finishDisplay();
            }
            writeMinimaxFinal(output, {
              content: cancelledMessage,
              errorCode: 'cancelled',
              ...(turn.turnId ? { turnId: turn.turnId } : {}),
              ...(turn.dispatchAttempt !== undefined ? { dispatchAttempt: turn.dispatchAttempt } : {}),
              startedAtMs,
              completedAtMs: Date.now(),
            });
          } else {
            // Flush any trailing reasoning and open tools before final settles the reply card.
            try { emitCot(cot.flush()); } catch { /* ignore */ }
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
          // Never emit trailing CoT on an aborted/preempted turn whose terminal may already be settled.
          if (!controller.signal.aborted) {
            try { emitCot(cot.flush()); } catch { /* ignore */ }
          }
          const errorCode = controller.signal.reason === 'turn_budget_exhausted'
            ? 'turn_budget_exhausted'
            : controller.signal.aborted
              ? 'cancelled'
              : 'execution_failed';
          const message = errorCode === 'turn_budget_exhausted'
            ? `AtomCode 单轮总预算已耗尽（${timeoutMs}ms）。模型输出和工具进度不会重置此预算；可在机器人设置中调大或清空单轮总预算后重新拉起会话。`
            : controller.signal.aborted
              ? 'AtomCode 本轮执行已中断。'
              : `AtomCode 执行失败：${(error instanceof Error ? error.message : String(error)).slice(0, 16_384)}`;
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
        budget.dispose();
        active = undefined;
      }
      if (!closing) {
        finishDisplay();
        // Avoid emitting a premature `›` prompt or `idle` status when another turn is already queued.
        if (queue.length === 0) {
          prompt();
          output.programStatus('idle', 'atomcode');
          emittedWorking = false;
        }
      }
    }
  } finally {
    processing = false;
    if (closing && inFlightConfigUpdates === 0) {
      finalizeShutdown();
    } else if (!closing && emittedWorking) {
      // Guaranteed fallback: never leave worker.ts wedged in `working` even if an unexpected error escapes.
      try {
        finishDisplay();
        prompt();
        output.programStatus('idle', 'atomcode');
      } catch { /* stream error handler will close */ }
      emittedWorking = false;
    }
  }
}

/** Validate EVERY present identity key (primary and reply aliases) fail-closed. */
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

function emitControlMarkerIfWritable(kind: 'effort_result' | 'config_result', payload: Record<string, unknown>): void {
  if (process.stdout.destroyed || process.stdout.writableEnded) return;
  output.marker(kind, payload);
}

function receiveLine(line: string): void {
  if (!line.trim()) return;
  if (!line.startsWith(FRAME_PREFIX)) {
    if (!closing) output.line('[AtomCode] ignoring non-frame input');
    return;
  }
  try {
    const value = JSON.parse(Buffer.from(line.slice(FRAME_PREFIX.length), 'base64').toString('utf8'));
    if (value?.type === 'effort' && typeof value.requestId === 'string' && typeof value.effort === 'string') {
      const requestId = value.requestId;
      if (closing) {
        emitControlMarkerIfWritable('effort_result', { requestId, status: 'unavailable' });
        return;
      }
      inFlightConfigUpdates += 1;
      void session.updateRuntimeConfig({ effort: value.effort }).then(
        result => {
          emitControlMarkerIfWritable('effort_result', closing
            ? { requestId, status: 'unavailable' }
            : { requestId, ...result });
        },
        () => {
          emitControlMarkerIfWritable('effort_result', { requestId, status: closing ? 'unavailable' : 'error' });
        },
      ).finally(() => {
        inFlightConfigUpdates -= 1;
        if (closing && !processing && inFlightConfigUpdates === 0) finalizeShutdown();
      });
      return;
    }
    if (value?.type === 'config' && typeof value.requestId === 'string') {
      const requestId = value.requestId;
      const model = typeof value.model === 'string' && value.model.trim() ? value.model.trim() : undefined;
      const effort = typeof value.effort === 'string' && value.effort.trim() ? value.effort.trim() : undefined;
      if (!model && !effort) {
        if (!closing) emitControlMarkerIfWritable('config_result', { requestId, status: 'invalid' });
        return;
      }
      if (closing) {
        emitControlMarkerIfWritable('config_result', { requestId, status: 'unavailable' });
        return;
      }
      inFlightConfigUpdates += 1;
      void session.updateRuntimeConfig({
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      }).then(
        result => {
          emitControlMarkerIfWritable('config_result', closing
            ? { requestId, status: 'unavailable' }
            : { requestId, ...result });
        },
        () => {
          emitControlMarkerIfWritable('config_result', { requestId, status: closing ? 'unavailable' : 'error' });
        },
      ).finally(() => {
        inFlightConfigUpdates -= 1;
        if (closing && !processing && inFlightConfigUpdates === 0) finalizeShutdown();
      });
      return;
    }
    if (closing) return;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid frame');
    const frame = value as Record<string, unknown>;
    if (frame.type !== 'message' || typeof frame.content !== 'string') throw new Error('invalid frame');
    validateFrameTurnIds(frame);
    validateFrameDispatchAttempts(frame);
    const turnId = parseFrameTurnId(frame);
    const dispatchAttempt = parseFrameDispatchAttempt(frame);
    queue.push({
      content: frame.content,
      ...(turnId ? { turnId } : {}),
      ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
    });
    void drain();
  } catch {
    if (!closing) output.line('[AtomCode] invalid input frame');
  }
}

/** Initiate runner shutdown: drop queued turns, abort any active turn, and
 *  gracefully close the idle ACP connection once drain() and in-flight config RPCs unwind. */
function close(): void {
  closing = true;
  queue.length = 0;
  active?.abort();
  if (!processing && inFlightConfigUpdates === 0) finalizeShutdown();
}

// Swallow broken-pipe / closed-PTY writes (EPIPE/EIO) and enter graceful shutdown
// so a mid-stream PTY teardown never crashes the runner before session.close() releases .lease.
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
// follow-up messages); SIGINT while idle exits cleanly after releasing .lease.
process.on('SIGINT', () => {
  if (active) active.abort();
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
      if (!closing) {
        output.line('[AtomCode] input frame exceeds limit');
        output.error('AtomCode input frame exceeds limit\n');
        // The discarded line may carry the turn identity in its tail (the
        // prompt content precedes replyTurnId in the JSON), so it can no
        // longer be parsed reliably. Emit an identity-less failure final:
        // the worker's MinimaxFinalReceiver attributes a turnId-less final
        // to the current dispatch, so the committed turn is settled instead
        // of hanging with no terminal.
        output.marker('final', {
          errorCode: 'input_frame_exceeds_limit',
          content: `AtomCode 输入帧超过 ${MAX_INPUT_FRAME_BYTES / (1024 * 1024)} MiB 上限，该回合未被接收，请缩短输入后重试。`,
        });
      }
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
      active?.abort();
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

if (nativeSessionId) output.marker('thread', { threadId: nativeSessionId });
output.line('AtomCode runner ready (atomcode ACP).');
prompt();
output.programStatus('idle', 'atomcode');

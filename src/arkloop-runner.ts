#!/usr/bin/env node
/**
 * ArkLoop CLI runner — drives a persistent `arkloop acp` JSON-RPC v1 stdio
 * server with native session continuity (`session/resume`), per-model
 * reasoning effort (`session/set_config_option`), local image attachments,
 * cooperative `session/cancel` on Ctrl-C, and structured BotMux OSC markers.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { Buffer } from 'node:buffer';
import { RunnerControlWriter } from './adapters/cli/runner-control-channel.js';
import { RUNNER_INPUT_MAX_LINE_BYTES, normalizeRunnerLocalImages } from './adapters/cli/runner-input.js';
import {
  ArkLoopTurnAccumulator,
  buildArkLoopAcpArgs,
  extractAcpConfigOptionValues,
  isInsideOuterBotmuxSandbox,
  mapEffortToArkLoopAcp,
  mimeTypeForImagePath,
  pickAllowPermissionOptionId,
  pickRejectPermissionOptionId,
  resolveArkLoopRunnerTimeoutMs,
  type ArkLoopAcpContentBlock,
} from './arkloop-protocol.js';
import { createRunnerTerminal, parseRunnerFlags } from './runner-common.js';
import { writeMinimaxFinal } from './services/minimax-final-control.js';
import { errorMessage } from './utils/error-message.js';

interface Args {
  sessionId: string;
  arkloopBin?: string;
  cwd?: string;
  resumeSessionId?: string;
  model?: string;
  reasoningEffort?: string;
  turnTimeoutMs?: number;
  botName?: string;
  botOpenId?: string;
  locale?: string;
  noTransport?: boolean;
  disableCliBypass?: boolean;
}

interface QueuedTurn {
  content: string;
  localImages?: string[];
  replyTurnId?: string;
  replyDispatchAttempt?: number;
}

interface PendingRpc {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

const MARKER_PREFIX = '::botmux-arkloop:';
const output = new RunnerControlWriter();
const { emitMarker, writeLine, prompt } = createRunnerTerminal(output);

function parseArgs(argv: string[]): Args {
  const out: Args = { sessionId: '' };
  parseRunnerFlags(argv, out, {
    '--session-id': 'sessionId',
    '--arkloop-bin': 'arkloopBin',
    '--cwd': 'cwd',
    '--resume-session-id': 'resumeSessionId',
    '--model': 'model',
    '--reasoning-effort': 'reasoningEffort',
    '--turn-timeout-ms': (target, value) => {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed > 0) target.turnTimeoutMs = Math.floor(parsed);
    },
    '--bot-name': 'botName',
    '--bot-open-id': 'botOpenId',
    '--locale': 'locale',
  });
  out.noTransport = argv.includes('--no-transport');
  out.disableCliBypass = argv.includes('--disable-cli-bypass');
  if (!out.sessionId) throw new Error('--session-id is required');
  return out;
}

function splitEnvArgs(value: string | undefined): string[] {
  return (value || '').split(/\s+/).map(s => s.trim()).filter(Boolean);
}

function localPathEnv(): string {
  const existing = process.env.PATH || '';
  const localBin = join(homedir(), '.local', 'bin');
  return existing.split(':').includes(localBin) ? existing : `${localBin}:${existing}`;
}

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '');
}

function buildPromptBlocks(content: string, localImages?: string[]): ArkLoopAcpContentBlock[] {
  const blocks: ArkLoopAcpContentBlock[] = [{ type: 'text', text: content }];
  for (const imgPath of localImages ?? []) {
    if (!existsSync(imgPath)) continue;
    try {
      const data = readFileSync(imgPath).toString('base64');
      blocks.push({
        type: 'image',
        data,
        mimeType: mimeTypeForImagePath(imgPath),
      });
    } catch {
      // Ignore unreadable attachment and continue with remaining prompt blocks.
    }
  }
  return blocks;
}

class ArkLoopAcpClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private stdoutBuf = '';
  private stdoutDecoder = new StringDecoder('utf8');
  private stderrTail = '';
  private stderrDecoder = new StringDecoder('utf8');
  private acpSessionId?: string;
  private offeredEfforts: string[] = [];
  private activeAccumulator: ArkLoopTurnAccumulator | null = null;
  private activeCancel: (() => void) | null = null;
  private readonly arkloopBin?: string;
  private readonly cwd: string;
  private readonly model?: string;
  private readonly reasoningEffort?: string;
  private readonly disableCliBypass: boolean;
  private readonly timeoutMs: number;

  constructor(args: Args) {
    this.arkloopBin = args.arkloopBin;
    this.cwd = args.cwd || process.cwd();
    this.acpSessionId = args.resumeSessionId?.trim() || undefined;
    this.model = args.model?.trim() || undefined;
    this.reasoningEffort = args.reasoningEffort?.trim() || undefined;
    this.disableCliBypass = args.disableCliBypass === true;
    this.timeoutMs = resolveArkLoopRunnerTimeoutMs(args.turnTimeoutMs ?? process.env.ARKLOOP_RUNNER_TIMEOUT_MS);
  }

  announceExistingSession(): void {
    if (this.acpSessionId) {
      emitMarker('thread', { threadId: this.acpSessionId });
    }
  }

  cancelActive(): void {
    this.activeCancel?.();
  }

  dispose(): void {
    const proc = this.child;
    this.child = null;
    this.rejectAllPending(new Error('ArkLoop runner shutting down'));
    if (proc && !proc.killed) {
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private writeJson(payload: Record<string, unknown>): void {
    if (!this.child || !this.child.stdin.writable) {
      throw new Error('arkloop acp stdin is not writable');
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.writeJson({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    try {
      this.writeJson({ jsonrpc: '2.0', method, params });
    } catch {
      // ignore write errors on notification
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    // Response to our outbound request
    if (typeof msg.id === 'number' && msg.method === undefined) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error && typeof msg.error === 'object') {
        const errRec = msg.error as Record<string, unknown>;
        pending.reject(new Error(typeof errRec.message === 'string' ? errRec.message : JSON.stringify(msg.error)));
      } else {
        pending.resolve((msg.result && typeof msg.result === 'object' ? msg.result : {}) as Record<string, unknown>);
      }
      return;
    }

    // Inbound server request (permission prompt)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      if (msg.method === 'session/request_permission') {
        const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;
        try {
          if (this.disableCliBypass) {
            writeLine('[arkloop] permission denied (disableCliBypass=true)');
            const rejectId = pickRejectPermissionOptionId(params.options);
            const outcome = rejectId
              ? { outcome: 'selected', optionId: rejectId }
              : { outcome: 'cancelled' };
            this.writeJson({
              jsonrpc: '2.0',
              id: msg.id,
              result: { outcome },
            });
          } else {
            const optionId = pickAllowPermissionOptionId(params.options);
            this.writeJson({
              jsonrpc: '2.0',
              id: msg.id,
              result: { outcome: { outcome: 'selected', optionId } },
            });
          }
        } catch {
          // ignore
        }
      } else {
        try {
          this.writeJson({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: `Unsupported request: ${msg.method}` },
          });
        } catch {
          // ignore
        }
      }
      return;
    }

    // Inbound notification
    if (msg.method === 'session/update' && msg.params && typeof msg.params === 'object') {
      const params = msg.params as Record<string, unknown>;
      if (params.update && typeof params.update === 'object') {
        this.activeAccumulator?.pushUpdate(params.update as Record<string, unknown>);
      }
    }
  }

  private async ensureSession(): Promise<string> {
    if (this.child && !this.child.killed && this.child.exitCode === null && this.acpSessionId) {
      return this.acpSessionId;
    }

    const bin = this.arkloopBin || process.env.ARKLOOP_BIN || 'arkloop';
    // When BotMux already wraps the runner inside an outer file sandbox
    // (detected via BOTMUX_SEND_RELAY or BOTMUX_SANDBOX mode), disable nested
    // inner OS sandbox in arkloop acp unless disableCliBypass is set.
    const disableNestedSandbox = isInsideOuterBotmuxSandbox(process.env);
    const cliArgs = buildArkLoopAcpArgs({
      model: this.model,
      ma: process.env.ARKLOOP_MA === '1',
      disableNestedSandbox,
      disableCliBypass: this.disableCliBypass,
      extraArgs: splitEnvArgs(process.env.ARKLOOP_EXTRA_ARGS),
    });

    this.stderrTail = '';
    this.stdoutBuf = '';
    this.stdoutDecoder = new StringDecoder('utf8');
    this.stderrDecoder = new StringDecoder('utf8');

    const child = spawn(bin, cliArgs, {
      cwd: this.cwd,
      env: { ...process.env, PATH: localPathEnv() },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    child.stdout.on('data', chunk => {
      this.stdoutBuf += this.stdoutDecoder.write(chunk as Buffer);
      let nl: number;
      while ((nl = this.stdoutBuf.indexOf('\n')) >= 0) {
        const line = this.stdoutBuf.slice(0, nl);
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
        this.handleLine(line);
      }
    });

    child.stderr.on('data', chunk => {
      this.stderrTail += this.stderrDecoder.write(chunk as Buffer);
      if (this.stderrTail.length > 8_000) {
        this.stderrTail = this.stderrTail.slice(-8_000);
      }
    });

    child.on('error', err => {
      this.child = null;
      this.rejectAllPending(
        new Error(`Failed to start arkloop (${bin}): ${errorMessage(err)}. Ensure @byted/arkloop is installed or set ARKLOOP_BIN.`),
      );
    });

    child.on('close', (code, signal) => {
      this.stdoutBuf += this.stdoutDecoder.end();
      this.stderrTail += this.stderrDecoder.end();
      if (this.stdoutBuf.trim()) {
        this.handleLine(this.stdoutBuf);
        this.stdoutBuf = '';
      }
      if (this.child === child) {
        this.child = null;
      }
      const detail = stripAnsi(this.stderrTail).trim().slice(-1000);
      const suffix = detail ? `: ${detail}` : '';
      this.rejectAllPending(
        new Error(`arkloop acp exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'})${suffix}`),
      );
    });

    await this.request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'botmux', version: '1.0.0' },
    });

    let sessionResult: Record<string, unknown>;
    if (this.acpSessionId) {
      try {
        sessionResult = await this.request('session/resume', {
          sessionId: this.acpSessionId,
          cwd: this.cwd,
          mcpServers: [],
        });
      } catch {
        // Stale ACP session id — gracefully start a fresh session.
        sessionResult = await this.request('session/new', {
          cwd: this.cwd,
          mcpServers: [],
        });
      }
    } else {
      sessionResult = await this.request('session/new', {
        cwd: this.cwd,
        mcpServers: [],
      });
    }

    const sessionId = typeof sessionResult.sessionId === 'string' && sessionResult.sessionId
      ? sessionResult.sessionId
      : this.acpSessionId;
    if (!sessionId) {
      throw new Error('arkloop acp did not return a sessionId');
    }

    const prevSessionId = this.acpSessionId;
    this.acpSessionId = sessionId;
    if (sessionId !== prevSessionId) {
      emitMarker('thread', { threadId: sessionId });
    }

    const modelOpt = extractAcpConfigOptionValues(sessionResult.configOptions, 'model');
    const effortOpt = extractAcpConfigOptionValues(sessionResult.configOptions, 'reasoning_effort');
    this.offeredEfforts = effortOpt.values;

    let activeModel = modelOpt.currentValue;
    if (this.model && this.model.toLowerCase() !== 'auto' && this.model !== activeModel) {
      try {
        const updated = await this.request('session/set_config_option', {
          sessionId,
          configId: 'model',
          value: this.model,
        });
        activeModel = this.model;
        const nextEffortOpt = extractAcpConfigOptionValues(updated.configOptions, 'reasoning_effort');
        if (nextEffortOpt.values.length > 0) {
          this.offeredEfforts = nextEffortOpt.values;
        }
      } catch {
        // Keep server default if model option isn't offered.
      }
    }

    if (activeModel) {
      emitMarker('runtime', { threadId: sessionId, model: activeModel });
    }

    const acpEffort = mapEffortToArkLoopAcp(this.reasoningEffort, this.offeredEfforts);
    if (acpEffort) {
      await this.request('session/set_config_option', {
        sessionId,
        configId: 'reasoning_effort',
        value: acpEffort,
      }).catch(() => {});
    }

    return sessionId;
  }

  async runTurn(turn: QueuedTurn): Promise<{
    finalText: string;
    turnId: string;
    errorCode?: string;
  }> {
    const startedAt = Date.now();
    const turnId = `arkloop-${startedAt}`;
    const sessionId = await this.ensureSession();

    let cancelRequested = false;
    let timedOut = false;
    let forceKillTimer: NodeJS.Timeout | undefined;

    const accumulator = new ArkLoopTurnAccumulator({
      onModel: model => {
        emitMarker('runtime', { threadId: sessionId, model });
      },
      onToolStart: tool => {
        writeLine(`· ${tool}`);
      },
      onToolEnd: (tool, isError) => {
        if (isError) writeLine(`· ${tool} failed`);
      },
    });
    this.activeAccumulator = accumulator;

    const cancel = (): void => {
      if (cancelRequested) return;
      cancelRequested = true;
      this.notify('session/cancel', { sessionId });
      forceKillTimer = setTimeout(() => {
        if (this.activeAccumulator === accumulator && this.child && !this.child.killed) {
          this.child.kill('SIGTERM');
        }
      }, 5_000);
      forceKillTimer.unref();
    };
    this.activeCancel = cancel;

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      this.notify('session/cancel', { sessionId });
      if (this.child && !this.child.killed) {
        this.child.kill('SIGTERM');
      }
    }, this.timeoutMs);
    timeoutTimer.unref();

    try {
      const promptBlocks = buildPromptBlocks(turn.content, turn.localImages);
      const res = await this.request(
        'session/prompt',
        { sessionId, prompt: promptBlocks },
        this.timeoutMs + 10_000,
      );
      const summary = accumulator.finish();
      const stopReason = typeof res.stopReason === 'string' ? res.stopReason : '';

      if (timedOut && !cancelRequested) {
        return {
          finalText: summary.finalText
            ? `arkloop turn timed out after ${this.timeoutMs}ms: ${summary.finalText.slice(0, 1000)}`
            : `arkloop turn timed out after ${this.timeoutMs}ms`,
          turnId,
          errorCode: 'execution_failed',
        };
      }
      if (cancelRequested || stopReason === 'cancelled') {
        return {
          finalText: summary.finalText || 'ArkLoop turn cancelled.',
          turnId,
          errorCode: 'cancelled',
        };
      }
      return {
        finalText: summary.finalText,
        turnId,
      };
    } catch (err) {
      const summary = accumulator.finish();
      if (cancelRequested) {
        return {
          finalText: summary.finalText || 'ArkLoop turn cancelled.',
          turnId,
          errorCode: 'cancelled',
        };
      }
      const detail = (errorMessage(err) || stripAnsi(this.stderrTail).trim()).slice(0, 1200);
      return {
        finalText: timedOut
          ? `arkloop turn timed out after ${this.timeoutMs}ms${detail ? `: ${detail}` : ''}`
          : detail || 'arkloop turn failed',
        turnId,
        errorCode: 'execution_failed',
      };
    } finally {
      clearTimeout(timeoutTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (this.activeAccumulator === accumulator) this.activeAccumulator = null;
      if (this.activeCancel === cancel) this.activeCancel = null;
    }
  }
}

let args: Args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (err) {
  output.error(`ArkLoop runner: ${errorMessage(err)}\n`);
  process.exit(2);
}

const client = new ArkLoopAcpClient(args);
const queue: QueuedTurn[] = [];
let inputBuffer = '';
let processing = false;

async function executeTurn(turn: QueuedTurn): Promise<void> {
  const startedAtMs = Date.now();
  output.programStatus('working', 'arkloop');
  writeLine();
  writeLine('[user]');
  writeLine(turn.content);
  writeLine();
  writeLine('[arkloop] thinking...');

  try {
    const result = await client.runTurn(turn);
    const completedAtMs = Date.now();
    if (result.finalText) {
      writeLine();
      writeLine(result.finalText);
    }
    writeMinimaxFinal(output, {
      nativeTurnId: result.turnId,
      content: result.finalText,
      startedAtMs,
      completedAtMs,
      ...(turn.replyTurnId ? { turnId: turn.replyTurnId } : {}),
      ...(turn.replyDispatchAttempt !== undefined ? { dispatchAttempt: turn.replyDispatchAttempt } : {}),
      ...(result.errorCode ? { errorCode: result.errorCode } : {}),
    });
    output.programStatus(result.errorCode && result.errorCode !== 'cancelled' ? 'error' : 'idle', 'arkloop');
  } catch (err) {
    const completedAtMs = Date.now();
    const message = `ArkLoop runner error: ${errorMessage(err)}`;
    writeLine(message);
    writeMinimaxFinal(output, {
      content: message,
      startedAtMs,
      completedAtMs,
      errorCode: 'execution_failed',
      ...(turn.replyTurnId ? { turnId: turn.replyTurnId } : {}),
      ...(turn.replyDispatchAttempt !== undefined ? { dispatchAttempt: turn.replyDispatchAttempt } : {}),
    });
    output.programStatus('error', 'arkloop');
  }
}

async function drainQueue(): Promise<void> {
  if (processing) return;
  processing = true;
  try {
    while (queue.length > 0) {
      const next = queue.shift()!;
      await executeTurn(next);
      prompt();
    }
  } finally {
    processing = false;
  }
}

function enqueueLine(line: string): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  if (Buffer.byteLength(trimmed, 'utf8') > RUNNER_INPUT_MAX_LINE_BYTES) {
    writeLine('[arkloop] dropped oversized framed input');
    return;
  }
  if (trimmed.startsWith(MARKER_PREFIX)) {
    const encoded = trimmed.slice(MARKER_PREFIX.length);
    try {
      const decoded = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as Record<string, unknown>;
      if (decoded?.type === 'message' && typeof decoded.content === 'string') {
        const localImages = Array.isArray(decoded.localImages)
          ? normalizeRunnerLocalImages(decoded.localImages.filter((v): v is string => typeof v === 'string'))
          : undefined;
        const replyTurnId = typeof decoded.replyTurnId === 'string' && decoded.replyTurnId.trim()
          ? decoded.replyTurnId.trim()
          : undefined;
        const replyDispatchAttempt = typeof decoded.replyDispatchAttempt === 'number'
          && Number.isInteger(decoded.replyDispatchAttempt)
          && decoded.replyDispatchAttempt >= 0
          ? decoded.replyDispatchAttempt
          : undefined;
        queue.push({ content: decoded.content, localImages, replyTurnId, replyDispatchAttempt });
        void drainQueue();
      }
    } catch (err) {
      writeLine(`[arkloop] bad botmux input: ${errorMessage(err)}`);
    }
    return;
  }
  queue.push({ content: line });
  void drainQueue();
}

function handleInput(data: Buffer): void {
  const text = data.toString('utf8');
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code === 3) {
      client.cancelActive();
      inputBuffer = '';
    } else if (ch === '\r' || ch === '\n') {
      const line = inputBuffer;
      inputBuffer = '';
      enqueueLine(line);
    } else if (code === 127 || code === 8) {
      inputBuffer = inputBuffer.slice(0, -1);
    } else {
      if (inputBuffer.length <= RUNNER_INPUT_MAX_LINE_BYTES) {
        inputBuffer += ch;
      }
    }
  }
}

function main(): void {
  client.announceExistingSession();
  writeLine('ArkLoop CLI runner ready.');
  output.programStatus('idle', 'arkloop');
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('data', handleInput);
  process.on('SIGTERM', () => {
    client.dispose();
    process.exit(0);
  });
  process.on('SIGINT', () => {
    client.cancelActive();
  });
  prompt();
}

main();

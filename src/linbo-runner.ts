#!/usr/bin/env node
/**
 * Linbo CLI runner — drives local `linbo -p - --json` turns with native
 * session continuity (`--resume`), model/thinking overrides, and image/file
 * attachments (`-a`), emitting structured BotMux OSC control markers.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Buffer } from 'node:buffer';
import { RunnerControlWriter } from './adapters/cli/runner-control-channel.js';
import { RUNNER_INPUT_MAX_LINE_BYTES, normalizeRunnerLocalImages } from './adapters/cli/runner-input.js';
import {
  LinboStreamAccumulator,
  buildLinboTurnArgs,
  resolveLinboRunnerTimeoutMs,
} from './linbo-protocol.js';
import { createRunnerTerminal, parseRunnerFlags } from './runner-common.js';
import { errorMessage } from './utils/error-message.js';

interface Args {
  sessionId: string;
  linboBin?: string;
  cwd?: string;
  resumeSessionId?: string;
  model?: string;
  reasoningEffort?: string;
  turnTimeoutMs?: number;
  botName?: string;
  botOpenId?: string;
  locale?: string;
  noTransport?: boolean;
}

interface QueuedTurn {
  content: string;
  localImages?: string[];
  replyTurnId?: string;
  replyDispatchAttempt?: number;
}

const MARKER_PREFIX = '::botmux-linbo:';
const output = new RunnerControlWriter();
const { emitMarker, writeLine, prompt } = createRunnerTerminal(output);

function parseArgs(argv: string[]): Args {
  const out: Args = { sessionId: '' };
  parseRunnerFlags(argv, out, {
    '--session-id': 'sessionId',
    '--linbo-bin': 'linboBin',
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

class LinboRunnerClient {
  private nativeChatId?: string;
  private activeChild: ChildProcess | null = null;
  private readonly linboBin?: string;
  private readonly cwd: string;
  private readonly model?: string;
  private readonly reasoningEffort?: string;
  private readonly timeoutMs: number;

  constructor(args: Args) {
    this.linboBin = args.linboBin;
    this.cwd = args.cwd || process.cwd();
    this.nativeChatId = args.resumeSessionId?.trim() || undefined;
    this.model = args.model?.trim() || undefined;
    this.reasoningEffort = args.reasoningEffort?.trim() || undefined;
    this.timeoutMs = resolveLinboRunnerTimeoutMs(args.turnTimeoutMs ?? process.env.LINBO_RUNNER_TIMEOUT_MS);
  }

  announceExistingSession(): void {
    if (this.nativeChatId) {
      emitMarker('thread', { threadId: this.nativeChatId });
    }
  }

  cancelActive(): void {
    if (this.activeChild && !this.activeChild.killed) {
      this.activeChild.kill('SIGINT');
    }
  }

  runTurn(turn: QueuedTurn): Promise<{
    finalText: string;
    turnId: string;
    errorCode?: string;
  }> {
    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const bin = this.linboBin || process.env.LINBO_BIN || 'linbo';
      const attachments = (turn.localImages ?? []).filter(p => existsSync(p));
      const cliArgs = buildLinboTurnArgs({
        model: this.model,
        thinking: this.reasoningEffort,
        resumeChatId: this.nativeChatId,
        attachments,
        extraArgs: splitEnvArgs(process.env.LINBO_EXTRA_ARGS),
      });

      const child = spawn(bin, cliArgs, {
        cwd: this.cwd,
        env: { ...process.env, PATH: localPathEnv() },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.activeChild = child;

      let closed = false;
      let timedOut = false;
      let stdoutBuf = '';
      let stderr = '';
      // A multibyte character can be split across two pipe chunks; per-chunk
      // toString('utf8') would replace the halves with U+FFFD and corrupt
      // non-ASCII replies. Stream the decode like mira-runner/dsh-runner.
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');

      const accumulator = new LinboStreamAccumulator({
        onChatId: chatId => {
          if (chatId !== this.nativeChatId) {
            this.nativeChatId = chatId;
            emitMarker('thread', { threadId: chatId });
          }
        },
        onToolStart: tool => {
          writeLine(`· ${tool}`);
        },
        onToolEnd: (tool, isError) => {
          if (isError) writeLine(`· ${tool} failed`);
        },
      });

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        setTimeout(() => {
          if (!closed) child.kill('SIGKILL');
        }, 5_000).unref();
      }, this.timeoutMs);
      timer.unref();

      child.stdout.on('data', chunk => {
        stdoutBuf += stdoutDecoder.write(chunk as Buffer);
        let nl: number;
        while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, nl);
          stdoutBuf = stdoutBuf.slice(nl + 1);
          accumulator.pushLine(line);
        }
      });

      child.stderr.on('data', chunk => {
        stderr += stderrDecoder.write(chunk as Buffer);
      });

      child.on('error', err => {
        clearTimeout(timer);
        if (this.activeChild === child) this.activeChild = null;
        reject(new Error(`Failed to start linbo (${bin}): ${errorMessage(err)}. Ensure Linbo CLI is installed or set LINBO_BIN.`));
      });

      child.on('close', (code, signal) => {
        closed = true;
        clearTimeout(timer);
        if (this.activeChild === child) this.activeChild = null;
        stdoutBuf += stdoutDecoder.end();
        stderr += stderrDecoder.end();
        if (stdoutBuf.trim()) {
          accumulator.pushLine(stdoutBuf);
          stdoutBuf = '';
        }

        const summary = accumulator.finish();
        const cleanStderr = stripAnsi(stderr).trim();
        const turnId = summary.turnId || `linbo-${startedAt}`;

        if (summary.state === 'cancelled' || code === 130) {
          resolve({
            finalText: summary.finalText || 'Linbo turn cancelled.',
            turnId,
            errorCode: 'cancelled',
          });
          return;
        }

        if (code === 0 && summary.state === 'completed') {
          resolve({
            finalText: summary.finalText || cleanStderr,
            turnId,
          });
          return;
        }

        const detail = (summary.errorDetail || cleanStderr || summary.finalText || `signal ${signal ?? 'unknown'}`).slice(0, 1200);
        const suffix = timedOut ? ` after ${this.timeoutMs}ms` : '';
        const prefix = `linbo exited with code ${code ?? 'null'}${suffix}`;
        resolve({
          finalText: detail ? `${prefix}: ${detail}` : prefix,
          turnId,
          errorCode: summary.errorCode || 'execution_failed',
        });
      });

      child.stdin.on('error', () => {
        // Ignore EPIPE when child exits before consuming stdin.
      });
      child.stdin.end(turn.content, 'utf8');
    });
  }
}

let args: Args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (err) {
  output.error(`Linbo runner: ${errorMessage(err)}\n`);
  process.exit(2);
}

const client = new LinboRunnerClient(args);
const queue: QueuedTurn[] = [];
let inputBuffer = '';
let processing = false;

async function executeTurn(turn: QueuedTurn): Promise<void> {
  const startedAtMs = Date.now();
  output.programStatus('working', 'linbo');
  writeLine();
  writeLine('[user]');
  writeLine(turn.content);
  writeLine();
  writeLine('[linbo] thinking...');

  try {
    const result = await client.runTurn(turn);
    const completedAtMs = Date.now();
    if (result.finalText) {
      writeLine();
      writeLine(result.finalText);
    }
    emitMarker('final', {
      nativeTurnId: result.turnId,
      content: result.finalText,
      startedAtMs,
      completedAtMs,
      ...(turn.replyTurnId ? { turnId: turn.replyTurnId } : {}),
      ...(turn.replyDispatchAttempt !== undefined ? { dispatchAttempt: turn.replyDispatchAttempt } : {}),
      ...(result.errorCode ? { errorCode: result.errorCode } : {}),
    });
    output.programStatus(result.errorCode && result.errorCode !== 'cancelled' ? 'error' : 'idle', 'linbo');
  } catch (err) {
    const completedAtMs = Date.now();
    const message = `Linbo runner error: ${errorMessage(err)}`;
    writeLine(message);
    emitMarker('final', {
      content: message,
      startedAtMs,
      completedAtMs,
      errorCode: 'execution_failed',
      ...(turn.replyTurnId ? { turnId: turn.replyTurnId } : {}),
      ...(turn.replyDispatchAttempt !== undefined ? { dispatchAttempt: turn.replyDispatchAttempt } : {}),
    });
    output.programStatus('error', 'linbo');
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
    writeLine('[linbo] dropped oversized framed input');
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
      writeLine(`[linbo] bad botmux input: ${errorMessage(err)}`);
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
      process.exit(130);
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
  writeLine('Linbo CLI runner ready.');
  output.programStatus('idle', 'linbo');
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('data', handleInput);
  prompt();
}

process.on('SIGTERM', () => {
  client.cancelActive();
  process.exit(0);
});

main();

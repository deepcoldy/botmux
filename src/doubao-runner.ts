#!/usr/bin/env node
/** Framed terminal bridge to Doubao ACP, without typing prompts into its TUI. */
import { resolve } from 'node:path';
import { RunnerControlWriter } from './adapters/cli/runner-control-channel.js';
import { DoubaoAcpTurnStopError, runDoubaoAcp } from './services/doubao-acp.js';
import { batchDoubaoCotEntries, DoubaoCotCollector } from './services/doubao-cot.js';
import { writeMinimaxFinal } from './services/minimax-final-control.js';

const output = new RunnerControlWriter();
const values = new Map<string, string>();
const additionalDirectories: string[] = [];
const offset = process.argv[2] === '__doubao-runner' ? 3 : 2;
for (let i = offset; i < process.argv.length; i += 2) {
  const key = process.argv[i];
  const value = process.argv[i + 1];
  if (!['--doubao-bin', '--cwd', '--native-session-id', '--model', '--effort', '--permission-mode', '--additional-dir'].includes(key) || !value) {
    output.error('Invalid Doubao runner arguments\n'); process.exit(2);
  }
  if (key === '--additional-dir') additionalDirectories.push(resolve(value));
  else values.set(key, value);
}
const executable = values.get('--doubao-bin');
const permissionMode = values.get('--permission-mode');
if (!executable || permissionMode !== 'bypass_permissions') {
  output.error('Doubao runner requires --doubao-bin and --permission-mode bypass_permissions\n'); process.exit(2);
}
const cwd = resolve(values.get('--cwd') ?? process.cwd());
let nativeSessionId = values.get('--native-session-id');
if (nativeSessionId && !/^\d{10,24}$/.test(nativeSessionId)) {
  output.error('Doubao runner requires an exact numeric native session id\n'); process.exit(2);
}
interface QueuedTurn { content: string; turnId: string; dispatchAttempt?: number }
let active: AbortController | undefined;
let processing = false;
let closing = false;
let buffer = '';
const queue: QueuedTurn[] = [];
let displayLineStart = true;

/** Prefix every displayed line so native content cannot imitate the ready prompt. */
function displayChunk(text: string): void {
  for (const piece of text.replace(/\r\n?/g, '\n').split(/(\n|\u2028|\u2029)/)) {
    if (!piece) continue;
    if (piece === '\n' || piece === '\u2028' || piece === '\u2029') {
      output.display('\n'); displayLineStart = true; continue;
    }
    if (displayLineStart) output.display('│ ');
    output.display(piece.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ''));
    displayLineStart = false;
  }
}
function finishDisplay(): void {
  if (!displayLineStart) output.line();
  displayLineStart = true;
}

/** Process each immutable input once, retaining only ACP's exact session identity. */
async function drain(): Promise<void> {
  if (processing || closing) return;
  processing = true;
  try {
    while (queue.length && !closing) {
      const turn = queue.shift()!;
      const startedAtMs = Date.now();
      const controller = new AbortController();
      active = controller;
      const cot = new DoubaoCotCollector();
      const emitCot = (entries: ReturnType<DoubaoCotCollector['observe']>): void => {
        if (closing || entries.length === 0) return;
        for (const batch of batchDoubaoCotEntries(entries)) {
          output.marker('cot', {
            entries: batch,
            turnId: turn.turnId,
            ...(turn.dispatchAttempt !== undefined ? { dispatchAttempt: turn.dispatchAttempt } : {}),
          });
        }
      };
      output.programStatus('working', 'doubao');
      output.line('[Doubao ACP] running…');
      try {
        const content = await runDoubaoAcp({
          executable: executable!, cwd, env: process.env, content: turn.content,
          nativeSessionId, model: values.get('--model'), effort: values.get('--effort'),
          permissionMode: 'bypass_permissions', additionalDirectories,
          onSession(id) {
            if (id !== nativeSessionId) {
              nativeSessionId = id;
              output.marker('thread', { threadId: id });
            }
          },
          onText: displayChunk,
          onThought(text) { displayChunk(`[thought] ${text}`); },
          onTool(title) { finishDisplay(); displayChunk(`[tool] ${title}`); finishDisplay(); },
          onPermission(summary) { finishDisplay(); displayChunk(`[permission] ${summary}`); finishDisplay(); },
          onUpdate(update) {
            // CoT is cosmetic: a display/collector failure cannot tear down ACP.
            try { emitCot(cot.observe(update)); } catch { /* Ignore observer errors. */ }
          },
        }, controller.signal);
        try { emitCot(cot.flush()); } catch { /* Ignore observer errors. */ }
        finishDisplay();
        if (!closing) writeMinimaxFinal(output, {
          content, turnId: turn.turnId,
          ...(turn.dispatchAttempt !== undefined ? { dispatchAttempt: turn.dispatchAttempt } : {}),
          startedAtMs, completedAtMs: Date.now(),
        });
      } catch (error) {
        try { emitCot(cot.flush()); } catch { /* Ignore observer errors. */ }
        if (!closing) {
          const nativeCancelled = error instanceof DoubaoAcpTurnStopError && error.stopReason === 'cancelled';
          const errorCode = controller.signal.aborted || nativeCancelled ? 'cancelled' : 'execution_failed';
          const content = errorCode === 'cancelled' ? 'Doubao 本轮执行已中断。'
            : error instanceof DoubaoAcpTurnStopError
              ? `Doubao ACP 本轮停止：${error.stopReason}`
              : `Doubao ACP 执行失败：${(error instanceof Error ? error.message : String(error)).slice(0, 16_384)}`;
          finishDisplay(); displayChunk(content); finishDisplay();
          writeMinimaxFinal(output, {
            content, errorCode, turnId: turn.turnId,
            ...(turn.dispatchAttempt !== undefined ? { dispatchAttempt: turn.dispatchAttempt } : {}),
            startedAtMs, completedAtMs: Date.now(),
          });
        }
      } finally { active = undefined; }
      if (!closing) {
        output.line('›');
        if (queue.length === 0) output.programStatus('idle', 'doubao');
      }
    }
  } finally {
    processing = false;
    if (closing) process.exit(0);
    else if (queue.length) void drain();
  }
}

/** Reject partial, malformed and uncorrelated frames instead of executing terminal text. */
function receive(line: string): void {
  if (!line.trim() || closing) return;
  const prefix = '::botmux-doubao:';
  if (!line.startsWith(prefix)) { output.line('[Doubao ACP] ignoring non-frame input'); return; }
  try {
    const encoded = line.slice(prefix.length);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('invalid encoding');
    const frame: unknown = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    if (!frame || typeof frame !== 'object' || !('type' in frame) || frame.type !== 'message'
      || !('content' in frame) || typeof frame.content !== 'string'
      || !('replyTurnId' in frame) || typeof frame.replyTurnId !== 'string' || !frame.replyTurnId
      || ('replyDispatchAttempt' in frame && (typeof frame.replyDispatchAttempt !== 'number'
        || !Number.isSafeInteger(frame.replyDispatchAttempt) || frame.replyDispatchAttempt < 0))
      || queue.length >= 16) throw new Error('invalid frame');
    queue.push({
      content: frame.content,
      turnId: frame.replyTurnId,
      ...('replyDispatchAttempt' in frame && typeof frame.replyDispatchAttempt === 'number'
        ? { dispatchAttempt: frame.replyDispatchAttempt } : {}),
    });
    void drain();
  } catch { output.line('[Doubao ACP] invalid input frame'); }
}

/** Shutdown drops queued turns and never manufactures a successful final. */
function close(): void {
  closing = true; queue.length = 0; active?.abort();
  if (!processing) process.exit(0);
}
process.on('SIGTERM', close);
process.on('SIGHUP', close);
process.on('SIGINT', () => { if (active) active.abort(); else close(); });
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  for (const ch of chunk) {
    if (ch === '\x03') { active?.abort(); buffer = ''; }
    else if (ch === '\r' || ch === '\n') { const line = buffer; buffer = ''; receive(line); }
    else {
      buffer += ch;
      if (buffer.length > 4 * 1024 * 1024) { output.error('Doubao input frame exceeds limit\n'); close(); break; }
    }
  }
});
process.stdin.on('end', close);
process.stdin.resume();
if (nativeSessionId) output.marker('thread', { threadId: nativeSessionId });
output.line('Doubao ACP runner ready.');
output.line('›');
output.programStatus('idle', 'doubao');

/** ACP transport for one Doubao turn, retaining the exact native session across turns. */
import { StringDecoder } from 'node:string_decoder';
import { spawnOwnedModelProcess } from './constrained-invocation/native-process.js';
import { applySessionOwnerEnv } from '../utils/child-env.js';
import { MINIMAX_FINAL_MAX_BYTES } from './minimax-final-control.js';

type JsonObject = Record<string, unknown>;
const DOUBAO_SESSION_ID = /^\d{10,24}$/;
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
// Must stay within the runner final channel's assembled-content cap
// (writeMinimaxFinal / MinimaxFinalReceiver), otherwise an answer in the gap
// would pass aggregation only to fail opaquely at final emission.
const MAX_CONTENT_BYTES = MINIMAX_FINAL_MAX_BYTES;

export interface DoubaoAcpOptions {
  executable: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  content: string;
  nativeSessionId?: string;
  model?: string;
  effort?: string;
  permissionMode: 'bypass_permissions';
  additionalDirectories?: readonly string[];
  onSession: (id: string) => void;
  onText?: (text: string) => void;
  onThought?: (text: string) => void;
  onTool?: (title: string) => void;
  onPermission?: (summary: string) => void;
  onUpdate?: (update: JsonObject) => void;
}

export class DoubaoAcpTurnStopError extends Error {
  constructor(readonly stopReason: string) {
    super(`Doubao ACP turn stopped: ${stopReason}`);
    this.name = 'DoubaoAcpTurnStopError';
  }
}

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function textBlock(update: JsonObject): string {
  if (!object(update.content) || update.content.type !== 'text' || typeof update.content.text !== 'string') {
    throw new Error('Doubao ACP invalid text content');
  }
  return update.content.text;
}

/** In headless bypass mode, approve only an explicitly advertised allow option.
 * Prefer the narrowest grant; never infer approval from a localized label. */
export function selectDoubaoPermissionOption(options: unknown): { optionId: string; kind: string } | undefined {
  if (!Array.isArray(options)) return undefined;
  const candidates = options.filter(object).flatMap(option =>
    typeof option.optionId === 'string' && option.optionId && typeof option.kind === 'string'
      ? [{ optionId: option.optionId, kind: option.kind }] : []);
  return candidates.find(option => option.kind === 'allow_once')
    ?? candidates.find(option => option.kind === 'allow_always');
}

/** Send a complete prompt over NDJSON; stop and reap only this owned process on
 * failure or cancellation. The runner calls this again for the next turn. */
export async function runDoubaoAcp(opts: DoubaoAcpOptions, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  if (opts.nativeSessionId && !DOUBAO_SESSION_ID.test(opts.nativeSessionId)) {
    throw new Error('Doubao ACP native session identity invalid');
  }
  const env = { ...opts.env, DOUBAO_CLI_NO_UPDATE_CHECK: '1' };
  // Owner identity is daemon-authenticated and must win over every configurable
  // environment overlay; ownerless sessions remove both variables.
  applySessionOwnerEnv(env, opts.env.BOTMUX_OWNER_OPEN_ID);
  const child = spawnOwnedModelProcess(opts.executable, [
    'acp', 'serve',
    '--permission-mode', opts.permissionMode,
    '-C', opts.cwd,
    ...(opts.model ? ['--model', opts.model] : []),
    ...(opts.effort ? ['--effort', opts.effort] : []),
  ], { cwd: opts.cwd, env });
  const decoder = new StringDecoder('utf8');
  const pending = new Map<number, {
    resolve: (value: JsonObject) => void;
    reject: (error: Error) => void;
    timer?: ReturnType<typeof setTimeout>;
  }>();
  const openPermissions = new Set<string | number>();
  let sequence = 0;
  let buffer = '';
  let sessionId: string | undefined;
  let prompting = false;
  let closing = false;
  let failure: Error | undefined;
  let cancelTimer: ReturnType<typeof setTimeout> | undefined;
  let content = '';
  let contentBytes = 0;
  let contentMessageId: string | undefined;
  let toolSinceText = false;
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));

  const fail = (error: Error): void => {
    failure ??= error;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(failure);
    }
    pending.clear();
  };
  const write = (message: JsonObject): void => {
    if (failure || closing || signal.aborted) throw failure ?? new Error('Doubao ACP cancelled');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };
  const rpc = (method: string, params: JsonObject, timed = true): Promise<JsonObject> => {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = timed ? setTimeout(() => fail(new Error(`Doubao ACP ${method} timed out`)), 30_000) : undefined;
      pending.set(id, { resolve, reject, timer });
      try { write({ id, method, params }); }
      catch (error) { fail(error instanceof Error ? error : new Error('Doubao ACP write failed')); }
    });
  };
  const permissionOutcome = (id: string | number, outcome: JsonObject): void => {
    write({ id, result: { outcome } });
    openPermissions.delete(id);
  };
  const receive = (message: unknown): void => {
    if (!object(message) || message.jsonrpc !== '2.0') throw new Error('Doubao ACP invalid protocol');
    if (typeof message.method === 'string') {
      if (message.id !== undefined) {
        const id = message.id;
        if ((typeof id !== 'string' && typeof id !== 'number') || message.method !== 'session/request_permission') {
          write({ id: id as string | number, error: { code: -32601, message: 'Client method unsupported' } });
          throw new Error(`Doubao ACP requested unsupported client method: ${message.method}`);
        }
        if (!sessionId || !object(message.params) || message.params.sessionId !== sessionId) {
          permissionOutcome(id, { outcome: 'cancelled' });
          throw new Error('Doubao ACP permission session mismatch');
        }
        openPermissions.add(id);
        const selected = selectDoubaoPermissionOption(message.params.options);
        permissionOutcome(id, selected
          ? { outcome: 'selected', optionId: selected.optionId }
          : { outcome: 'cancelled' });
        opts.onPermission?.(selected ? selected.kind : 'cancelled');
        return;
      }
      if (message.method !== 'session/update') return;
      if (!sessionId) return; // session/load can replay arbitrary history before its response continuation runs.
      const params = message.params;
      if (!object(params) || params.sessionId !== sessionId || !object(params.update)) {
        throw new Error('Doubao ACP session mismatch');
      }
      const update = params.update;
      if (!prompting) return; // Ignore load replay; only this prompt is authoritative output.
      if (update.sessionUpdate === 'agent_message_chunk') {
        const text = textBlock(update);
        const messageId = typeof update.messageId === 'string' && update.messageId ? update.messageId : undefined;
        if (toolSinceText || (content && messageId && contentMessageId && messageId !== contentMessageId)) {
          content = '';
          contentBytes = 0;
        }
        toolSinceText = false;
        if (messageId) contentMessageId = messageId;
        content += text;
        contentBytes += Buffer.byteLength(text, 'utf8');
        if (contentBytes > MAX_CONTENT_BYTES) throw new Error('Doubao ACP response exceeds limit');
        opts.onText?.(text);
      } else if (update.sessionUpdate === 'agent_thought_chunk') {
        const text = textBlock(update);
        if (text) opts.onThought?.(text);
      } else if (update.sessionUpdate === 'tool_call') {
        // Only the initial tool_call marks a text boundary (interim narration
        // before the tool is replaced by the answer after it). A late
        // tool_call_update must NOT re-arm the boundary: Doubao can flush a
        // pending tool_update (e.g. failed) after the final message has already
        // started streaming, and clearing then would truncate the answer.
        toolSinceText = true;
        const title = typeof update.title === 'string' && update.title ? update.title : 'tool';
        const status = typeof update.status === 'string' && update.status ? ` (${update.status})` : '';
        opts.onTool?.(`${title}${status}`);
      } else if (update.sessionUpdate === 'tool_call_update') {
        const title = typeof update.title === 'string' && update.title ? update.title : 'tool';
        const status = typeof update.status === 'string' && update.status ? ` (${update.status})` : '';
        opts.onTool?.(`${title}${status}`);
      }
      // The collector is cosmetic. It receives thought/tool/plan updates, while
      // assistant text remains pending until a tool proves it was interim narration.
      opts.onUpdate?.(update);
      return;
    }
    if (typeof message.id !== 'number') throw new Error('Doubao ACP invalid response id');
    const request = pending.get(message.id);
    if (!request) throw new Error('Doubao ACP unknown response id');
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (object(message.error)) request.reject(new Error(`Doubao ACP request failed (${String(message.error.code)})`));
    else if (object(message.result)) request.resolve(message.result);
    else request.reject(new Error('Doubao ACP invalid response'));
  };
  child.stdout.on('data', (chunk: Buffer) => {
    if (closing || failure) return;
    buffer += decoder.write(chunk);
    if (Buffer.byteLength(buffer, 'utf8') > MAX_FRAME_BYTES) { fail(new Error('Doubao ACP frame exceeds limit')); return; }
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0 && !failure) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (!line.trim()) continue;
      try { receive(JSON.parse(line)); }
      catch (error) { fail(error instanceof Error ? error : new Error('Doubao ACP invalid JSON')); }
    }
  });
  child.stderr.resume();
  child.stdin.on('error', () => fail(new Error('Doubao ACP input closed')));
  child.once('error', () => fail(new Error('Doubao ACP spawn failed')));
  child.once('close', () => { if (!closing) fail(new Error('Doubao ACP process exited')); });
  const abort = (): void => {
    if (!closing) {
      for (const id of openPermissions) {
        try { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } })}\n`); } catch { /* Reap below. */ }
      }
      openPermissions.clear();
      if (sessionId && prompting) {
        try {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })}\n`);
          // Give the peer one bounded chance to acknowledge stopReason=cancelled.
          // Killing in the same tick can lose the notification before its stdin
          // reader runs, making /stop indistinguishable from a process failure.
          cancelTimer = setTimeout(() => fail(new Error('Doubao ACP cancelled')), 250);
          cancelTimer.unref();
          return;
        } catch { /* Reap below. */ }
      }
    }
    fail(new Error('Doubao ACP cancelled'));
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    const initialized = await rpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      // Doubao 2.41.1 rejects an absent/empty product name with -32602.
      clientInfo: { name: 'botmux', version: '1' },
    });
    if (initialized.protocolVersion !== 1) throw new Error('Doubao ACP protocol version unsupported');
    if (opts.nativeSessionId && (!object(initialized.agentCapabilities) || initialized.agentCapabilities.loadSession !== true)) {
      throw new Error('Doubao ACP exact session restore unsupported');
    }
    const method = opts.nativeSessionId ? 'session/load' : 'session/new';
    const control = await rpc(method, {
      cwd: opts.cwd,
      // Doubao currently has no Botmux MCP gateway contract. ACP 2.41.1 accepts
      // stdio servers only; do not invent a mapping or enable HTTP/SSE implicitly.
      mcpServers: [],
      ...(opts.additionalDirectories?.length ? { additionalDirectories: [...opts.additionalDirectories] } : {}),
      // Deliberately no systemPrompt: 2.41.1 override/append semantics are not
      // verified. Replacing Doubao's built-in prompt would change tool behavior.
      ...(opts.nativeSessionId ? { sessionId: opts.nativeSessionId } : {}),
    });
    sessionId = opts.nativeSessionId ?? (typeof control.sessionId === 'string' ? control.sessionId : undefined);
    if (!sessionId || !DOUBAO_SESSION_ID.test(sessionId)
      || (control.sessionId !== undefined && control.sessionId !== sessionId)) {
      throw new Error('Doubao ACP native session identity invalid');
    }
    opts.onSession(sessionId);
    prompting = true;
    const result = await rpc('session/prompt', {
      sessionId,
      // promptCapabilities.image is false in 2.41.1: send text blocks only.
      prompt: [{ type: 'text', text: opts.content }],
    }, false);
    signal.throwIfAborted();
    if (result.stopReason !== 'end_turn') {
      throw new DoubaoAcpTurnStopError(typeof result.stopReason === 'string' ? result.stopReason : String(result.stopReason));
    }
    return content;
  } finally {
    closing = true;
    if (cancelTimer) clearTimeout(cancelTimer);
    signal.removeEventListener('abort', abort);
    fail(new Error('Doubao ACP closed'));
    try { child.stdin.end(); } catch { /* Already closed. */ }
    const kill = (kind: NodeJS.Signals): void => {
      if (child.pid) { try { process.kill(-child.pid, kind); } catch { /* Already exited. */ } }
    };
    kill('SIGTERM');
    const timer = setTimeout(() => kill('SIGKILL'), 1_000);
    try { await closed; } finally {
      kill('SIGKILL');
      clearTimeout(timer);
    }
  }
}

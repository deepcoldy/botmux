import { MINIMAX_FINAL_MAX_BYTES } from './minimax-final-control.js';
import { join } from 'node:path';
import { spawnOwnedModelProcess } from './constrained-invocation/native-process.js';
import { applySessionOwnerEnv } from '../utils/child-env.js';
import { readMinimaxUsage } from './minimax-usage.js';
import { minimaxDataDir } from './minimax-paths.js';
import type { McodeExecOptions, McodeExecResult } from './mcode-exec.js';
import { minimaxQuestionnaireCursor, pendingMinimaxQuestionnaires, readMinimaxContinuation } from './minimax-acp-continuation.js';
import { setTimeout as delay } from 'node:timers/promises';

type Json = Record<string, any>;
export type MinimaxUserInputMethod = 'elicitation/create' | 'session/request_permission';

export interface MinimaxAcpOptions extends Omit<McodeExecOptions, 'onEvent'> {
  onSession?: (sessionId: string) => void;
  onUpdate?: (update: Json) => void;
  onUserInput: (method: MinimaxUserInputMethod, params: Json, signal: AbortSignal) => Promise<unknown>;
  onInteractionPending?: (waiting: boolean) => void;
  /** Optional low-level observer invoked for each raw chunk written to the ACP
   *  subprocess's `stdin.write()`. Intended for diagnostics/tests asserting exact
   *  write boundaries; zero overhead when omitted. */
  onStdinWrite?: (chunk: string) => void;
}

const object = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

function selectModelOption(control: Json, requested: string, preferThinking = false): string {
  const hash = requested.indexOf('#');
  const model = hash < 0 ? requested : requested.slice(0, hash);
  const variant = hash < 0 ? undefined : requested.slice(hash + 1);
  const slash = model.indexOf('/');
  if (variant === '' || slash < 1 || slash === model.length - 1) throw new Error('mcode_acp_model_invalid');

  const option = Array.isArray(control.configOptions) ? control.configOptions.find(o => o?.id === 'model') : undefined;
  const legacyPrefix = `m:${encodeURIComponent(model.slice(0, slash))}:${encodeURIComponent(model.slice(slash + 1))}:`;
  const candidates: Json[] = Array.isArray(option?.options) ? option.options.filter((o: Json) => typeof o?.value === 'string'
    && (o.value === model || o.value.startsWith(`${model}#`) || o.value.startsWith(legacyPrefix))) : [];
  const matchesVariant = (candidate: Json, wanted: string) => {
    const value = candidate.value;
    if (value === `${model}#${wanted}` || value === `${legacyPrefix}v:${encodeURIComponent(wanted)}`) return true;
    // New ACP omits the suffix when there is only one variant, but advertises it in metadata.
    const nativeVariant = candidate._meta?.['minimax-code/model']?.variant;
    return (value === model && nativeVariant === wanted)
      || (wanted === 'none-thinking' && (value === `${legacyPrefix}v:` || (value === model && nativeVariant === '')));
  };
  const currentCandidate = candidates.find(candidate => candidate.value === option.currentValue);
  const thinkingCandidate = candidates.find(candidate => matchesVariant(candidate, 'thinking'));
  const selected = variant !== undefined
    ? candidates.find(candidate => matchesVariant(candidate, variant))
    : preferThinking
      ? thinkingCandidate ?? currentCandidate ?? candidates[0]
      : currentCandidate ?? thinkingCandidate ?? candidates[0];
  if (!selected) throw new Error('mcode_acp_model_unavailable');
  return selected.value;
}

// Bound retained data, not the cumulative history/tools drained over a long
// turn. The caller's deadline and owned-process cancellation still bound work.
const MAX_FRAME_BYTES = 8_000_000;
/** A frame can span reads, including the bytes of a single UTF-8 character. */
export function createMinimaxFrameReader(onLine: (line: string) => void | boolean) {
  let frameBytes = 0;
  let fragments: Buffer[] = [];
  return (chunk: Buffer): void => {
    for (let start = 0; start < chunk.length;) {
      const end = chunk.indexOf(0x0a, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      frameBytes += part.length;
      if (frameBytes > MAX_FRAME_BYTES) throw new Error('mcode_acp_frame_limit');
      if (part.length) fragments.push(part);
      if (end < 0) return;
      const line = Buffer.concat(fragments, frameBytes).toString('utf8');
      fragments = []; frameBytes = 0; start = end + 1;
      if (line.trim() && onLine(line) === false) return;
    }
  };
}

/** Coalesce all pending interaction-cancel responses and `session/cancel`
 *  into a single `stdin.write` call so mcode cannot act on an unparked
 *  interaction before `session/cancel` reaches the pipe. */
export function writeMinimaxCoalescedCancel(
  stdin: { destroyed: boolean; writableEnded: boolean; write: (chunk: string) => unknown },
  sessionId: string | undefined,
  incoming: Map<number | string, MinimaxUserInputMethod>,
  onStdinWrite?: (chunk: string) => void,
): boolean {
  const frames: string[] = [];
  for (const [reqId, reqMethod] of incoming) {
    const cancelResult = reqMethod === 'session/request_permission'
      ? { outcome: { outcome: 'cancelled' } }
      : { action: 'cancel' };
    frames.push(`${JSON.stringify({ jsonrpc: '2.0', id: reqId, result: cancelResult })}\n`);
  }
  incoming.clear();
  if (sessionId) {
    // `session/cancel` is a JSON-RPC notification (MUST have no `id`).
    frames.push(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })}\n`);
  }
  if (!frames.length || stdin.destroyed || stdin.writableEnded) return false;
  const payload = frames.join('');
  stdin.write(payload);
  if (onStdinWrite) {
    try { onStdinWrite(payload); } catch { /* non-fatal diagnostic */ }
  }
  return true;
}

/** Wire client for mcode's ACP v1 NDJSON surface, with no new SDK dependency.
 * One owned process per Botmux turn; exact native session/resume preserves the
 * existing runner's queue and restart semantics. Model-only invocations keep
 * their separate exec surface. No fallback from a failed human question. */
export async function runMinimaxAcp(opts: MinimaxAcpOptions, signal: AbortSignal): Promise<McodeExecResult> {
  signal.throwIfAborted();
  const env = { ...opts.env };
  applySessionOwnerEnv(env, opts.env.BOTMUX_OWNER_OPEN_ID);
  const child = spawnOwnedModelProcess(opts.executable, ['acp'], { cwd: opts.cwd, env });
  const lifetime = new AbortController();
  const inputSignal = AbortSignal.any([signal, lifetime.signal]);
  let sessionId: string | undefined;
  let sessionPublished = false;
  const publishSession = () => {
    if (!sessionId || sessionPublished) return;
    sessionPublished = true;
    opts.onSession?.(sessionId);
  };
  let prompting = false;
  let nativeRuntime = false;
  let success = false;
  let closing = false;
  let failure: Error | undefined;
  let nextId = 1;
  let content = '';
  let contentBytes = 0;
  let messageId: string | undefined;
  let nextMessage = false;
  let hardKill: ReturnType<typeof setTimeout> | undefined;
  const pending = new Map<number, { method: string; resolve: (value: Json) => void; reject: (error: Error) => void; timer?: ReturnType<typeof setTimeout> }>();
  const incoming = new Map<number | string, MinimaxUserInputMethod>();
  let interactionPending = false;
  let cancelSent = false;
  const nativeQuestions = new Set<string>();
  let questionnaireCursor: number | undefined;
  const dbPath = join(minimaxDataDir(env), 'v2', 'sqlite', 'runtime-state.sqlite');
  const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
  const kill = (sig: NodeJS.Signals) => {
    if (!child.pid) return;
    try { process.kill(-child.pid, sig); } catch { child.kill(sig); }
  };
  const rejectPending = (error: Error) => {
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(error); }
    pending.clear();
  };
  const fail = (error: Error) => {
    if (closing) return;
    failure ??= error;
    lifetime.abort(error);
    rejectPending(failure);
    kill('SIGTERM');
    hardKill ??= setTimeout(() => kill('SIGKILL'), 1000);
  };
  const clearInteractionPending = () => {
    if (!interactionPending) return;
    interactionPending = false;
    try { opts.onInteractionPending?.(false); } catch { /* non-fatal during teardown */ }
  };
  const writeStdin = (chunk: string) => {
    child.stdin.write(chunk);
    if (opts.onStdinWrite) {
      try { opts.onStdinWrite(chunk); } catch { /* non-fatal diagnostic */ }
    }
  };
  const writeCoalescedCancel = () => {
    if (cancelSent || !sessionId || !prompting || failure || closing) return;
    cancelSent = true;
    try {
      writeMinimaxCoalescedCancel(child.stdin, sessionId, incoming, opts.onStdinWrite);
    } catch { /* process group below */ }
    clearInteractionPending();
  };
  const write = (message: Json) => {
    if (failure || closing || inputSignal.aborted) throw failure ?? new Error('mcode_acp_closed');
    if (child.stdin.destroyed || child.stdin.writableEnded) throw new Error('mcode_acp_transport_closed');
    writeStdin(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };
  const request = (method: string, params: Json, timed = true): Promise<Json> => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = timed ? setTimeout(() => fail(new Error(`mcode ACP ${method} 超时`)), 30_000) : undefined;
    pending.set(id, { method, resolve, reject, timer });
    try { write({ id, method, params }); } catch (error) { fail(error instanceof Error ? error : new Error('mcode_acp_write_failed')); }
  });
  const handle = (message: unknown) => {
    if (!object(message) || message.jsonrpc !== '2.0') throw new Error('mcode_acp_protocol_invalid');
    if (typeof message.method === 'string') {
      if (Object.hasOwn(message, 'id')) {
        if ((typeof message.id !== 'string' && typeof message.id !== 'number') || incoming.has(message.id)) throw new Error('mcode_acp_request_invalid');
        const id = message.id;
        const params = message.params;
        if (!prompting || !sessionId || !object(params) || params.sessionId !== sessionId) throw new Error('mcode_acp_question_session_mismatch');
        if (!['elicitation/create', 'session/request_permission'].includes(message.method)) {
          write({ id, error: { code: -32601, message: 'Client method not supported' } });
          return;
        }
        if (incoming.size >= 8) throw new Error('mcode_acp_too_many_questions');
        const method = message.method as MinimaxUserInputMethod;
        publishSession();
        incoming.set(id, method);
        if (method === 'elicitation/create') {
          if (nativeRuntime && questionnaireCursor === undefined) throw new Error('mcode ACP 本轮问卷启动边界不可读');
          const questions = pendingMinimaxQuestionnaires(dbPath, sessionId, questionnaireCursor, nativeRuntime);
          if (nativeRuntime && !questions.length) throw new Error('mcode ACP 缺少本轮原生问卷记录');
          for (const requestId of questions) nativeQuestions.add(requestId);
          if (nativeQuestions.size > 32) throw new Error('mcode_acp_too_many_native_questions');
        }
        if (incoming.size === 1 && !interactionPending) {
          interactionPending = true;
          opts.onInteractionPending?.(true);
        }
        void Promise.resolve().then(() => opts.onUserInput(method, params, inputSignal)).then(result => {
          if (inputSignal.aborted || failure || closing || !prompting || !incoming.has(id)) return;
          write({ id, result });
        }, error => {
          if (inputSignal.aborted || failure || closing || cancelSent) return;
          // A failed/missing human answer must stop the turn. mcode may fall
          // back to a permission picker after an RPC error; never answer empty.
          fail(error instanceof Error ? error : new Error('mcode_acp_user_input_failed'));
        }).finally(() => {
          if (incoming.delete(id) && !incoming.size && interactionPending) {
            interactionPending = false;
            opts.onInteractionPending?.(false);
          }
        }).catch(error => {
          if (!inputSignal.aborted && !failure && !closing && !cancelSent) {
            fail(error instanceof Error ? error : new Error('mcode_acp_user_input_failed'));
          }
        });
        return;
      }
      if (message.method !== 'session/update') return;
      const params = message.params;
      if (!object(params) || params.sessionId !== sessionId || !object(params.update)) {
        // session/load may replay history before its response. Ignore only
        // pre-prompt projections; an active foreign session is never accepted.
        if (!prompting) return;
        throw new Error('mcode_acp_update_session_mismatch');
      }
      if (!prompting) return;
      const update = params.update;
      if (update.sessionUpdate === 'agent_message_chunk') {
        if (update.content?.type !== 'text' || typeof update.content.text !== 'string') throw new Error('mcode_acp_message_invalid');
        const id = typeof update.messageId === 'string' ? update.messageId : undefined;
        if ((id && id !== messageId) || (!id && nextMessage)) { content = ''; contentBytes = 0; }
        messageId = id; nextMessage = false;
        contentBytes += Buffer.byteLength(update.content.text);
        if (contentBytes > MINIMAX_FINAL_MAX_BYTES) throw new Error('mcode_acp_content_limit');
        content += update.content.text;
      } else if (update.sessionUpdate === 'tool_call') nextMessage = true;
      if (['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk', 'tool_call'].includes(update.sessionUpdate)) publishSession();
      // Thoughts/raw tool inputs are never copied into the public reply.
      opts.onUpdate?.(update);
      return;
    }
    if (typeof message.id !== 'number' || !pending.has(message.id)) throw new Error('mcode_acp_response_unknown');
    const p = pending.get(message.id)!;
    pending.delete(message.id); clearTimeout(p.timer);
    if (object(message.error)) {
      const { code, data, message: detail } = message.error;
      const cause = typeof detail === 'string' ? detail : 'request failed';
      // An older runner may have saved a provisional ID. Don't replay a turn
      // in a blank session: an absent ID can also mean the account changed.
      const missingSession = (p.method === 'session/resume' || p.method === 'session/load')
        && code === -32002 && data?.uri === sessionId;
      p.reject(new Error(`mcode ACP: ${cause}${missingSession
        ? '\n当前 mcode 找不到这条原生会话。请确认账号和数据目录；若无需旧上下文，关闭当前 BotMux 会话后新建会话再发送。' : ''}`));
    } else if (object(message.result)) p.resolve(message.result);
    else p.reject(new Error('mcode_acp_result_invalid'));
  };
  const readFrames = createMinimaxFrameReader(line => {
    handle(JSON.parse(line));
    // An update callback may synchronously abort the turn.
    return !failure && !closing;
  });
  child.stdout.on('data', (chunk: Buffer) => {
    if (failure || closing) return;
    try { readFrames(chunk); } catch (error) { fail(error instanceof Error ? error : new Error('mcode_acp_protocol_invalid')); }
  });
  // Diagnostics are not protocol frames or public replies. Drain without
  // retaining them, so verbose tools cannot exhaust the answer budget.
  child.stderr.resume();
  child.stdin.on('error', () => fail(new Error('mcode_acp_transport_closed')));
  child.on('error', () => fail(new Error('mcode_acp_spawn_failed')));
  child.once('close', () => { if (!closing) fail(new Error('mcode_acp_process_exited')); });
  const abort = () => {
    writeCoalescedCancel();
    fail(new Error('mcode_acp_aborted'));
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (signal.aborted) abort();
    const init = await request('initialize', { protocolVersion: 1,
      clientInfo: { name: 'botmux', version: '1' }, clientCapabilities: { elicitation: { form: {} } } });
    if (init.protocolVersion !== 1) throw new Error('mcode_acp_version_unsupported');
    nativeRuntime = init.agentInfo?.name === 'minimax-code';
    let control: Json;
    if (opts.nativeSessionId) {
      sessionId = opts.nativeSessionId;
      if (!init.agentCapabilities?.loadSession) throw new Error('mcode_acp_resume_unsupported');
      const method = object(init.agentCapabilities?.sessionCapabilities?.resume) ? 'session/resume' : 'session/load';
      control = await request(method, { sessionId, cwd: opts.cwd, mcpServers: [] });
      if (control.sessionId !== undefined && control.sessionId !== sessionId) throw new Error('mcode_acp_resume_mismatch');
      publishSession();
    } else {
      control = await request('session/new', { cwd: opts.cwd, mcpServers: [] });
      if (typeof control.sessionId !== 'string' || !control.sessionId) throw new Error('mcode_acp_session_invalid');
      sessionId = control.sessionId;
    }
    const configure = async (configId: string, value: string) => {
      const option = Array.isArray(control.configOptions) ? control.configOptions.find((o: Json) => o.id === configId) : undefined;
      if (!option || !Array.isArray(option.options) || !option.options.some((o: Json) => o.value === value)) throw new Error(`mcode ACP 不支持配置 ${configId}=${value}`);
      if (option.currentValue !== value) control = await request('session/set_config_option', { sessionId, configId, value });
    };
    await configure('permissionMode', opts.permission === 'full' ? 'bypassPermissions' : 'auto');
    if (opts.model) await configure('model', selectModelOption(control, opts.model, Boolean(opts.effort)));
    if (opts.effort) await configure('thinkingEffort', opts.effort);
    const before = readMinimaxUsage(dbPath, sessionId!, true)?.tokens;
    questionnaireCursor = minimaxQuestionnaireCursor(dbPath, sessionId!);
    prompting = true;
    const result = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: opts.content }] }, false);
    if (incoming.size || failure || inputSignal.aborted) throw failure ?? new Error('mcode_acp_question_incomplete');
    if (result.stopReason !== 'end_turn') throw new Error(`mcode ACP 执行未完成：${result.stopReason ?? 'unknown'}`);
    publishSession();
    if (nativeQuestions.size) {
      for (;;) {
        inputSignal.throwIfAborted();
        const continuation = readMinimaxContinuation(dbPath, sessionId!, nativeQuestions, questionnaireCursor);
        if (continuation.state === 'completed' && !incoming.size) {
          if (Buffer.byteLength(continuation.content) > MINIMAX_FINAL_MAX_BYTES) throw new Error('mcode_acp_content_limit');
          if (content !== continuation.content) opts.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: continuation.content } });
          content = continuation.content;
          break;
        }
        await delay(100, undefined, { signal: inputSignal });
      }
    }
    prompting = false;
    const after = readMinimaxUsage(dbPath, sessionId!, true)?.tokens;
    const delta = after && (before || !opts.nativeSessionId) ? { inputTokens: after.inputTokens - (before?.inputTokens ?? 0),
      outputTokens: after.outputTokens - (before?.outputTokens ?? 0),
      cacheReadTokens: (after.cacheReadTokens ?? 0) - (before?.cacheReadTokens ?? 0),
      cacheCreateTokens: (after.cacheCreateTokens ?? 0) - (before?.cacheCreateTokens ?? 0) } : undefined;
    const usage = delta && Object.values(delta).every(n => Number.isSafeInteger(n) && n >= 0) ? delta : undefined;
    success = true;
    return { sessionId: sessionId!, content, ...(usage ? { usage } : {}) };
  } finally {
    signal.removeEventListener('abort', abort);
    closing = true;
    incoming.clear();
    clearInteractionPending();
    lifetime.abort();
    rejectPending(new Error('mcode_acp_closed'));
    // Closing this transport detaches ACP, not the persisted native session.
    // The owned process group also reaps tools and its owner-death guard.
    if (success) child.stdin.end();
    kill('SIGTERM');
    hardKill ??= setTimeout(() => kill('SIGKILL'), 1000);
    await exited;
    clearTimeout(hardKill);
    // session/new only reserves an ID. A prompt that died before emitting
    // updates is resumable only if mcode already wrote the session to SQLite.
    if (prompting && !sessionPublished && sessionId && opts.onSession && readMinimaxUsage(dbPath, sessionId, true)) publishSession();
  }
}

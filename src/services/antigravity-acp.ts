/** ACP transport for one Antigravity turn, retaining the exact native session across turns. */
import { StringDecoder } from 'node:string_decoder';
import { homedir } from 'node:os';
import { spawnOwnedModelProcess } from './constrained-invocation/native-process.js';
import { applySessionOwnerEnv } from '../utils/child-env.js';
import { isNativeReasoningEffort } from './native-reasoning-observation.js';
import type { CodexReasoningEffort } from './codex-reasoning-effort.js';
import { createAntigravityAcpAdapter } from '../adapters/cli/antigravity-acp.js';
import { ensureAntigravityGatewayForAcpTurn } from '../core/plugins/mcp/gateway-installer.js';
import { withAntigravityAcpState } from './antigravity-acp-state.js';
import { ensureAntigravityMcpConfigSafe } from './antigravity-mcp-config.js';

type JsonObject = Record<string, unknown>;

/**
 * Bounded fallback grace after `session/cancel` for peers that never answer with
 * a cancelled-prompt result. The normal path waits for that ACK (a deterministic
 * proof the frame was read); this cap only covers ACK-less peers. A local NDJSON
 * frame is consumed within a few event-loop turns, and the cap stays well below
 * the 1s SIGKILL escalation so cancellation latency is bounded.
 */
const CANCEL_ACK_GRACE_MS = 150;

/** Live control handle for injecting mid-turn guidance into an active Antigravity ACP turn. */
export interface AntigravityAcpController {
  /**
   * Inject a follow-up prompt into the running `agy acp` turn via concurrent `session/prompt`.
   * Returns `true` only when the peer yields the running prompt (or runs the steered prompt) cleanly;
   * returns `false` on rejection, cancellation, or after the turn closes its steer gate.
   */
  steer(content: string): Promise<boolean>;
}

/** Runtime and immutable input passed to the native ACP process. */
export interface AntigravityAcpOptions {
  executable: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  content: string;
  nativeSessionId?: string;
  model?: string;
  effort?: string;
  logFile?: string;
  onController?: (controller: AntigravityAcpController) => void;
  onSession: (id: string) => void;
  onRuntime?: (runtime: { model?: string; reasoningEffort?: string }) => void;
  onText?: (text: string) => void;
  onTool?: (title: string) => void;
  /** Fired once per turn when native ACP output proves the prompt is actively executing. */
  onConsumed?: () => void;
  onWarning?: (warning: string) => void;
  /** Server-reported currentValue or a successful, validated settings ACK. */
  onReasoningEffort?: (effort: CodexReasoningEffort | null) => void;
}

/** Accept only JSON objects at the protocol boundary. */
function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function antigravityAcpReasoningEffort(value: JsonObject): CodexReasoningEffort | null | undefined {
  const options = Array.isArray(value.configOptions) ? value.configOptions.filter(object) : [];
  const current = options.find(option => option.category === 'thought_level' || option.id === 'thought_level');
  if (!current || !Object.hasOwn(current, 'currentValue')) return;
  return isNativeReasoningEffort(current.currentValue) ? current.currentValue : null;
}

/** Send a complete prompt over NDJSON; stop and reap only this owned process on failure or cancellation. */
export async function runAntigravityAcp(opts: AntigravityAcpOptions, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const topicId = opts.env.BOTMUX_SESSION_ID;
  if (topicId) {
    return withAntigravityAcpState({ sessionId: topicId, nativeSessionId: opts.nativeSessionId, home: opts.env.HOME, signal },
      (name, beforeStart, session) => runAntigravityAcpProcess({ ...opts, nativeSessionId: session.nativeSessionId,
        onSession: id => { session.onSession(id); opts.onSession(id); },
      }, signal, name, beforeStart));
  }
  return runAntigravityAcpProcess(opts, signal);
}

async function runAntigravityAcpProcess(opts: AntigravityAcpOptions, signal: AbortSignal, stateName?: string, beforeStart?: (pid: number) => void): Promise<string> {
  signal.throwIfAborted();
  const reportReasoningEffort = (level: CodexReasoningEffort | null) => {
    try { opts.onReasoningEffort?.(level); } catch { /* a display observer cannot stop the business turn */ }
  };
  const env = { ...opts.env };
  applySessionOwnerEnv(env, opts.env.BOTMUX_OWNER_OPEN_ID);
  ensureAntigravityMcpConfigSafe(env.HOME?.trim() ? env.HOME : homedir());
  const gatewayReport = ensureAntigravityGatewayForAcpTurn(
    createAntigravityAcpAdapter(opts.executable),
    env.HOME,
    env,
  );
  if (gatewayReport?.warning) opts.onWarning?.(gatewayReport.warning);
  const child = spawnOwnedModelProcess(opts.executable, [
    'acp', '--stdio', '--dangerously-skip-permissions',
    ...(stateName ? ['--app-data-dir', stateName] : []),
    ...(opts.logFile ? ['--log-file', opts.logFile] : []),
  ], { cwd: opts.cwd, env, beforeStart });
  const decoder = new StringDecoder('utf8');
  const pending = new Map<number, {
    resolve: (value: JsonObject) => void;
    reject: (error: Error) => void;
    timer?: ReturnType<typeof setTimeout>;
  }>();
  let sequence = 0;
  let buffer = '';
  let sessionId: string | undefined;
  let prompting = false;
  let closing = false;
  let failure: Error | undefined;
  let content = '';
  let contentBytes = 0;
  let toolSinceText = false;
  let consumedNotified = false;
  let activePromptId: number | undefined;
  let activePromptPromise: Promise<JsonObject> | undefined;
  let pendingSteerId: number | undefined;
  let supersededContent: { content: string; contentBytes: number; toolSinceText: boolean } | undefined;
  let acceptingSteers = false;
  let setupDone = false;
  let activeSteerCount = 0;
  let steerSerial: Promise<void> = Promise.resolve();
  const steerIdleWaiters: Array<() => void> = [];
  const bufferedSteers: Array<{ content: string; resolve: (accepted: boolean) => void }> = [];
  const earlyUpdates: JsonObject[] = [];
  const markConsumed = (): void => {
    if (consumedNotified) return;
    consumedNotified = true;
    try { opts.onConsumed?.(); } catch { /* observer must not break execution */ }
  };
  const notifySteerIdle = (): void => {
    if (activeSteerCount > 0 || steerIdleWaiters.length === 0) return;
    for (const resolve of steerIdleWaiters.splice(0)) resolve();
  };
  const waitForSteerIdle = (): Promise<void> => (
    activeSteerCount === 0
      ? Promise.resolve()
      : new Promise(resolve => steerIdleWaiters.push(resolve))
  );
  const rejectBufferedSteers = (): void => {
    for (const entry of bufferedSteers.splice(0)) entry.resolve(false);
  };
  let runtime: { model?: string; reasoningEffort?: string } = {};
  let announced: { model?: string; reasoningEffort?: string } | undefined;
  /** The launch selection is applied after session/new|load returns that
   * session's previous (or default) model; announcing before it would publish
   * an identity this turn never runs on. */
  let runtimeSettled = false;
  /** set_model acknowledges with `{}`; its config_option_update follows in a
   * later frame. Hold the identity until that native echo (or prompt output). */
  let awaitingSelectionEcho = false;
  let modelNames = new Map<string, string>();
  const announceRuntime = (): void => {
    if (!runtimeSettled || awaitingSelectionEcho || (announced && announced.model === runtime.model && announced.reasoningEffort === runtime.reasoningEffort)) return;
    announced = { ...runtime };
    try { opts.onRuntime?.({ ...runtime }); } catch { /* metadata must not break execution */ }
  };
  /** Only native current values (never requested launch defaults) establish
   * runtime identity. This callback is cosmetic and cannot abort a prompt. */
  const observeRuntime = (state: JsonObject): void => {
    const next = { ...runtime };
    const hasCurrentModel = object(state.models) && typeof state.models.currentModelId === 'string';
    let baseModel: string | undefined;
    if (object(state.models) || Array.isArray(state.configOptions)) awaitingSelectionEcho = false;
    if (object(state.models)) {
      if (Array.isArray(state.models.availableModels)) {
        modelNames = new Map(state.models.availableModels.filter(object).flatMap(model =>
          typeof model.modelId === 'string' ? [[model.modelId, typeof model.name === 'string' ? model.name : model.modelId]] : []));
      }
      if (typeof state.models.currentModelId === 'string') {
        next.model = modelNames.get(state.models.currentModelId) || state.models.currentModelId;
      }
    }
    if (Array.isArray(state.configOptions)) {
      for (const option of state.configOptions.filter(object)) {
        if (typeof option.currentValue !== 'string') continue;
        if (!hasCurrentModel && (option.category === 'model' || option.id === 'model')) {
          baseModel = option.currentValue;
        } else if (option.category === 'thought_level' || option.id === 'thought_level') {
          next.reasoningEffort = option.currentValue;
        }
      }
    }
    if (baseModel !== undefined) {
      // set_model answers `{}` and the follow-up config_option_update carries
      // only the base model; the catalogue IDs are `<base>-<thought_level>`.
      next.model = (next.reasoningEffort ? modelNames.get(`${baseModel}-${next.reasoningEffort}`) : undefined)
        || modelNames.get(baseModel) || baseModel;
    }
    runtime = next;
    announceRuntime();
  };
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));

  /** Reject every in-flight RPC exactly once without exposing provider stderr. */
  const fail = (error: Error): void => {
    failure ??= error;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(failure);
    }
    pending.clear();
  };
  /** Write one protocol frame; stdout and stderr remain separate from terminal control. */
  const write = (message: JsonObject): void => {
    if (failure || closing || signal.aborted) throw failure ?? new Error('Antigravity ACP cancelled');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };
  /** Control operations have a deadline; prompt completion is cancelled by the caller. */
  const rpcWithId = (method: string, params: JsonObject, timed = true): { id: number; promise: Promise<JsonObject> } => {
    const id = ++sequence;
    const promise = new Promise<JsonObject>((resolve, reject) => {
      const timer = timed ? setTimeout(() => fail(new Error(`Antigravity ACP ${method} timed out`)), 30_000) : undefined;
      pending.set(id, { resolve, reject, timer });
      try { write({ id, method, params }); }
      catch (error) { fail(error instanceof Error ? error : new Error('Antigravity ACP write failed')); }
    });
    return { id, promise };
  };
  const rpc = (method: string, params: JsonObject, timed = true): Promise<JsonObject> => rpcWithId(method, params, timed).promise;
  /**
   * Inject a concurrent `session/prompt` into the live `agy acp` process.
   * `agy acp` acknowledges mid-turn steer by immediately yielding the active prompt with
   * `stopReason: "end_turn"` while keeping the new prompt pending until the steered work finishes.
   * A JSON-RPC error on the steer prompt leaves the active prompt intact and returns `false`.
   */
  const sendSteerNow = async (text: string): Promise<boolean> => {
    const trimmed = text.trim();
    if (!trimmed || !acceptingSteers || !prompting || !sessionId || closing || failure || signal.aborted) {
      return false;
    }
    const prevId = activePromptId;
    const prevPromise = activePromptPromise;
    if (prevId === undefined || !prevPromise) return false;
    let steerReq: { id: number; promise: Promise<JsonObject> };
    try {
      steerReq = rpcWithId('session/prompt', { sessionId, prompt: [{ type: 'text', text: trimmed }] }, false);
    } catch {
      return false;
    }
    pendingSteerId = steerReq.id;
    const steerOutcome = steerReq.promise.then(
      result => ({ ok: true as const, result }),
      error => ({ ok: false as const, error }),
    );
    const prevOutcome = prevPromise.then(
      result => ({ ok: true as const, result }),
      error => ({ ok: false as const, error }),
    );
    const restoreSuperseded = (): void => {
      if (supersededContent && content === '') {
        content = supersededContent.content;
        contentBytes = supersededContent.contentBytes;
        toolSinceText = supersededContent.toolSinceText;
      }
      supersededContent = undefined;
    };
    try {
      const first = await Promise.race([
        prevOutcome.then(res => ({ which: 'prev' as const, ...res })),
        steerOutcome.then(res => ({ which: 'steer' as const, ...res })),
      ]);
      if (first.which === 'steer') {
        if (!first.ok) {
          restoreSuperseded();
          return false;
        }
        if (first.result.stopReason === 'end_turn' && !closing && !failure && !signal.aborted) {
          supersededContent = undefined;
          activePromptId = steerReq.id;
          activePromptPromise = steerReq.promise;
          return true;
        }
        restoreSuperseded();
        return false;
      }
      if (!first.ok) {
        const settled = await steerOutcome;
        if (settled.ok && settled.result.stopReason === 'end_turn' && !closing && !failure && !signal.aborted) {
          supersededContent = undefined;
          activePromptId = steerReq.id;
          activePromptPromise = steerReq.promise;
          return true;
        }
        restoreSuperseded();
        return false;
      }
      if (first.result.stopReason !== 'end_turn' || closing || failure || signal.aborted) {
        restoreSuperseded();
        return false;
      }
      if (!pending.has(steerReq.id)) {
        const settled = await steerOutcome;
        if (!settled.ok || settled.result.stopReason !== 'end_turn') {
          restoreSuperseded();
          return false;
        }
      } else if (!supersededContent) {
        content = '';
        contentBytes = 0;
        toolSinceText = false;
      }
      supersededContent = undefined;
      activePromptId = steerReq.id;
      activePromptPromise = steerReq.promise;
      return true;
    } finally {
      if (pendingSteerId === steerReq.id) pendingSteerId = undefined;
    }
  };
  const enqueueSteer = (text: string): Promise<boolean> => {
    const trimmed = text.trim();
    if (!trimmed || closing || failure || signal.aborted) return Promise.resolve(false);
    if (!setupDone) {
      return new Promise<boolean>(resolve => bufferedSteers.push({ content: trimmed, resolve }));
    }
    if (!acceptingSteers) return Promise.resolve(false);
    activeSteerCount += 1;
    let resolveResult!: (accepted: boolean) => void;
    const resultPromise = new Promise<boolean>(resolve => { resolveResult = resolve; });
    steerSerial = steerSerial.then(async () => {
      try {
        resolveResult(await sendSteerNow(trimmed));
      } catch {
        resolveResult(false);
      } finally {
        activeSteerCount -= 1;
        notifySteerIdle();
      }
    });
    return resultPromise;
  };
  /** Validate session ownership before forwarding any native progress. */
  const receive = (message: unknown): void => {
    if (!object(message) || message.jsonrpc !== '2.0') throw new Error('Antigravity ACP invalid protocol');
    if (typeof message.method === 'string') {
      if (message.id !== undefined) {
        write({ id: message.id, error: { code: -32601, message: 'Client method unsupported' } });
        throw new Error(`Antigravity ACP requested unsupported client method: ${message.method}`);
      }
      if (message.method !== 'session/update') return;
      if (!sessionId) {
        // A response and notification can share one stdout chunk: Promise
        // continuations have not bound sessionId while this decoder drains it.
        // session/load may replay an arbitrarily long text/tool history. It
        // was ignored before this observer existed and must remain ignored.
        const params = message.params;
        if (object(params) && object(params.update) && params.update.sessionUpdate === 'config_option_update') {
          if (earlyUpdates.length >= 32) earlyUpdates.shift();
          earlyUpdates.push(message);
        }
        return;
      }
      const params = message.params;
      if (!object(params) || params.sessionId !== sessionId || !object(params.update)) {
        throw new Error('Antigravity ACP session mismatch');
      }
      const update = params.update;
      if (update.sessionUpdate === 'config_option_update') {
        observeRuntime(update);
        const effort = antigravityAcpReasoningEffort(update);
        if (effort !== undefined) reportReasoningEffort(effort);
        return;
      }
      if (!prompting) return;
      if (awaitingSelectionEcho) { awaitingSelectionEcho = false; reportReasoningEffort(null); announceRuntime(); }
      if (update.sessionUpdate === 'agent_message_chunk') {
        if (!object(update.content) || update.content.type !== 'text' || typeof update.content.text !== 'string') {
          throw new Error('Antigravity ACP invalid message');
        }
        markConsumed();
        if (toolSinceText) { content = ''; contentBytes = 0; }
        toolSinceText = false;
        content += update.content.text;
        contentBytes += Buffer.byteLength(update.content.text, 'utf8');
        if (contentBytes > 2 * 1024 * 1024) throw new Error('Antigravity ACP response exceeds limit');
        opts.onText?.(update.content.text);
      } else if (update.sessionUpdate === 'tool_call') {
        markConsumed();
        toolSinceText = true;
        opts.onTool?.(typeof update.title === 'string' ? update.title : 'tool');
      } else if (update.sessionUpdate === 'agent_thought_chunk' || update.sessionUpdate === 'tool_call_update') {
        markConsumed();
      }
      return;
    }
    if (typeof message.id !== 'number') throw new Error('Antigravity ACP invalid response id');
    const request = pending.get(message.id);
    if (!request) throw new Error('Antigravity ACP unknown response id');
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (object(message.error)) request.reject(new Error(`Antigravity ACP request failed (${String(message.error.code)})`));
    else if (object(message.result)) {
      if (message.id === activePromptId && pendingSteerId !== undefined && message.result.stopReason === 'end_turn') {
        supersededContent = { content, contentBytes, toolSinceText };
        content = '';
        contentBytes = 0;
        toolSinceText = false;
      }
      request.resolve(message.result);
    }
    else request.reject(new Error('Antigravity ACP invalid response'));
  };
  child.stdout.on('data', (chunk: Buffer) => {
    if (closing || failure) return;
    buffer += decoder.write(chunk);
    if (Buffer.byteLength(buffer, 'utf8') > 4 * 1024 * 1024) { fail(new Error('Antigravity ACP frame exceeds limit')); return; }
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0 && !failure) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (!line.trim()) continue;
      try { receive(JSON.parse(line)); }
      catch (error) { fail(error instanceof Error ? error : new Error('Antigravity ACP invalid JSON')); }
    }
  });
  child.stderr.resume();
  child.stdin.on('error', () => fail(new Error('Antigravity ACP input closed')));
  child.once('error', () => fail(new Error('Antigravity ACP spawn failed')));
  child.once('close', () => { if (!closing) fail(new Error('Antigravity ACP process exited')); });
  let cancelAck: Promise<void> | undefined;
  let resolveCancelAck: (() => void) | undefined;
  let cancelAckListener: ((chunk: Buffer) => void) | undefined;
  /** Cancellation is never retried as a new prompt. */
  const abort = (): void => {
    acceptingSteers = false;
    setupDone = true;
    rejectBufferedSteers();
    if (sessionId && prompting && !closing) {
      // The cancelled-prompt result is the deterministic proof the peer read
      // session/cancel. Watch stdout on a private listener: fail() detaches the
      // pending RPCs and the main parser stops after failure/closing, so the ACK
      // would otherwise be discarded before the drain wait resolves.
      cancelAck = new Promise<void>(resolve => { resolveCancelAck = resolve; });
      const ackDecoder = new StringDecoder('utf8');
      let ackBuffer = '';
      cancelAckListener = (chunk: Buffer): void => {
        ackBuffer += ackDecoder.write(chunk);
        // Bound a non-newline-spamming peer during the short drain window.
        if (Buffer.byteLength(ackBuffer, 'utf8') > 4 * 1024 * 1024) ackBuffer = '';
        let newline: number;
        while ((newline = ackBuffer.indexOf('\n')) >= 0) {
          const line = ackBuffer.slice(0, newline);
          ackBuffer = ackBuffer.slice(newline + 1);
          if (!line.trim()) continue;
          try {
            const frame = JSON.parse(line) as unknown;
            if (object(frame) && typeof frame.id === 'number' && object(frame.result)
              && frame.result.stopReason === 'cancelled') {
              resolveCancelAck?.();
            }
          } catch { /* the drain watcher ignores partial/non-JSON lines */ }
        }
      };
      child.stdout.on('data', cancelAckListener);
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })}\n`);
      } catch { /* process-group teardown reaps the peer regardless */ }
    }
    fail(new Error('Antigravity ACP cancelled'));
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    try { opts.onController?.({ steer: enqueueSteer }); } catch { /* observer must not break execution */ }
    const initialized = await rpc('initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'botmux', version: '1' },
    });
    if (initialized.protocolVersion !== 1) throw new Error('Antigravity ACP protocol version unsupported');
    if (opts.nativeSessionId && (!object(initialized.agentCapabilities) || initialized.agentCapabilities.loadSession !== true)) {
      throw new Error('Antigravity ACP exact session restore unsupported');
    }
    const control = await rpc(opts.nativeSessionId ? 'session/load' : 'session/new', {
      cwd: opts.cwd, mcpServers: [], ...(opts.nativeSessionId ? { sessionId: opts.nativeSessionId } : {}),
    });
    sessionId = opts.nativeSessionId ?? (typeof control.sessionId === 'string' ? control.sessionId : undefined);
    if (!sessionId || (control.sessionId !== undefined && control.sessionId !== sessionId)) {
      throw new Error('Antigravity ACP native session identity invalid');
    }
    opts.onSession(sessionId);
    observeRuntime(control);
    const initialEffort = antigravityAcpReasoningEffort(control);
    if (initialEffort !== undefined) reportReasoningEffort(initialEffort);
    for (const update of earlyUpdates.splice(0)) receive(update);
    // agy's CLI aliases include an effort suffix; ACP exposes those exact IDs
    // through models, while configOptions.model contains only base models.
    let modelApplied = false;
    if (opts.model && object(control.models) && Array.isArray(control.models.availableModels)
      && control.models.availableModels.some(model => object(model) && model.modelId === opts.model)) {
      // Armed before the request: the echo may share the acknowledgement's frame.
      awaitingSelectionEcho = true;
      const selected = await rpc('session/set_model', { sessionId, modelId: opts.model });
      observeRuntime(selected);
      const effort = antigravityAcpReasoningEffort(selected);
      if (effort !== undefined) reportReasoningEffort(effort);
      else if (!awaitingSelectionEcho) reportReasoningEffort(null);
      modelApplied = true;
    }
    for (const [category, selected] of [['model', opts.model], ['thought_level', opts.effort]] as const) {
      if (!selected || (category === 'model' && modelApplied)) continue;
      const configs = Array.isArray(control.configOptions) ? control.configOptions.filter(object) : [];
      const config = configs.find(option => option.category === category || option.id === category);
      if (!config || typeof config.id !== 'string' || !Array.isArray(config.options)
        || !config.options.some(option => object(option) && option.value === selected)) {
        throw new Error(`Antigravity ACP configuration unavailable: ${category}`);
      }
      const applied = await rpc('session/set_config_option', { sessionId, configId: config.id, value: selected });
      observeRuntime(applied);
      const currentEffort = antigravityAcpReasoningEffort(applied);
      if (currentEffort !== undefined) reportReasoningEffort(currentEffort);
      else if (category === 'thought_level' && isNativeReasoningEffort(selected)) reportReasoningEffort(selected);
      else if (category === 'model') reportReasoningEffort(null);
    }
    runtimeSettled = true;
    announceRuntime();
    prompting = true;
    acceptingSteers = true;
    const initialPrompt = rpcWithId('session/prompt', { sessionId, prompt: [{ type: 'text', text: opts.content }] }, false);
    activePromptId = initialPrompt.id;
    activePromptPromise = initialPrompt.promise;
    setupDone = true;
    for (const entry of bufferedSteers.splice(0)) {
      void enqueueSteer(entry.content).then(entry.resolve, () => entry.resolve(false));
    }
    let result: JsonObject;
    for (;;) {
      const currentId: number = activePromptId!;
      const currentPromise: Promise<JsonObject> = activePromptPromise!;
      result = await currentPromise;
      if (activeSteerCount > 0) await waitForSteerIdle();
      if (activePromptId !== currentId) continue;
      acceptingSteers = false;
      break;
    }
    markConsumed();
    if (awaitingSelectionEcho) { awaitingSelectionEcho = false; reportReasoningEffort(null); }
    announceRuntime();
    if (result.stopReason !== 'end_turn') throw new Error(`Antigravity ACP turn stopped: ${String(result.stopReason)}`);
    return content;
  } finally {
    closing = true;
    acceptingSteers = false;
    setupDone = true;
    rejectBufferedSteers();
    signal.removeEventListener('abort', abort);
    fail(new Error('Antigravity ACP closed'));
    if (cancelAck) {
      // Wait for the cancel ACK (proof the frame was read) or a bounded grace so
      // an ACK-less peer still gets a chance to consume the frame before SIGTERM.
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        cancelAck,
        closed,
        new Promise<void>(resolve => { drainTimer = setTimeout(resolve, CANCEL_ACK_GRACE_MS); }),
      ]);
      if (drainTimer) clearTimeout(drainTimer);
      if (cancelAckListener) child.stdout.removeListener('data', cancelAckListener);
    }
    child.stdin.end();
    /** Reap only the process group created by spawnOwnedModelProcess. */
    const kill = (kind: NodeJS.Signals): void => { if (child.pid) { try { process.kill(-child.pid, kind); } catch { /* Already exited. */ } } };
    kill('SIGTERM');
    const timer = setTimeout(() => kill('SIGKILL'), 1_000);
    try { await closed; } finally {
      // The group leader can exit while a tool descendant ignores SIGTERM.
      // Its close event cannot retire cleanup of the rest of the owned group.
      kill('SIGKILL');
      clearTimeout(timer);
    }
  }
}

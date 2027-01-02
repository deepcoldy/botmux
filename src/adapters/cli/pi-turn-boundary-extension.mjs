/**
 * Pi 回合边界与系统提示词扩展的运行时真源：纯 JS、自包含，由外部 pi 进程直接加载。
 *
 * 1. 监听 session_start、agent_end、agent_settled 事件，写入回合边界自定义 marker；
 * 2. 监听 before_agent_start 事件，在 Pi 原生完成资源加载与项目信任决策后，追加 Botmux 系统提示词；
 * 3. 监听 input 事件：Pi 忙时收到的输入要等当前工作结束才写进会话，先写一条已接收 marker；
 * 4. 访客守卫会话（BOTMUX_GUEST_GUARD）里监听 tool_call，每次工具调用先问 Botmux。
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';

export const PI_TURN_BOUNDARY_CUSTOM_TYPE = 'botmux-turn-settled';
export const PI_TURN_BOUNDARY_STOP_REASON_ERROR = 'error';
export const PI_INPUT_QUEUED_CUSTOM_TYPE = 'botmux-input-queued';
export const PI_SUBMIT_READY_NONCE_ENV = 'BOTMUX_PI_SUBMIT_READY_NONCE';
export const PI_SUBMIT_READY_KIND = 'botmux-submit-ready';
export const PI_SESSION_STATE_FILE_ENV = 'BOTMUX_PI_SESSION_STATE_FILE';

let submitReadyEmitted = false;
let sessionStateSeq = 0;

/** Record Pi's active session id/file whenever `session_start` fires
 *  (startup, /new, /resume, /fork, /clone, /import, /reload) so Botmux can
 *  follow in-process session rotations without guessing from directory mtimes.
 *  Only active when Botmux passes BOTMUX_PI_SESSION_STATE_FILE (never set for
 *  standalone `pi` or `oh-my-pi`). */
function writeSessionState(event, ctx) {
  const stateFile = process.env[PI_SESSION_STATE_FILE_ENV];
  if (!stateFile) return;
  try {
    const manager = ctx?.sessionManager;
    const sessionFile = typeof manager?.getSessionFile === 'function' ? manager.getSessionFile() : undefined;
    let sessionId = typeof manager?.getSessionId === 'function' ? manager.getSessionId() : undefined;
    if ((!sessionId || typeof sessionId !== 'string') && typeof sessionFile === 'string') {
      const match = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(sessionFile);
      if (match) sessionId = match[1];
    }
    if (!sessionId || typeof sessionId !== 'string') return;
    const reason = typeof event?.reason === 'string' && event.reason ? event.reason : undefined;
    const selectedModel = ctx?.model ?? event?.model;
    const runtimeModel = typeof selectedModel?.id === 'string' && selectedModel.id.trim()
      && selectedModel.id.trim() !== '<synthetic>' ? selectedModel.id.trim() : undefined;
    // This offset is taken BEFORE our declaration marker and before any later
    // user turn. It is the exact boundary between resumed history and records
    // produced by the session that just started, even when the worker attaches late.
    let sessionFileOffset;
    if (sessionFile) {
      try { sessionFileOffset = statSync(sessionFile).size; } catch { /* lazy new session */ }
    }
    const payload = JSON.stringify({
      sessionId,
      ...(typeof sessionFile === 'string' && sessionFile ? { sessionFile } : {}),
      ...(sessionFileOffset !== undefined ? { sessionFileOffset } : {}),
      ...(runtimeModel ? { runtimeModel } : {}),
      ...(reason ? { reason } : {}),
      updatedAtMs: Date.now(),
    });
    const tmp = `${stateFile}.${process.pid}.${++sessionStateSeq}.tmp`;
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    try {
      renameSync(tmp, stateFile);
    } catch {
      try { unlinkSync(tmp); } catch { /* ignore */ }
      writeFileSync(stateFile, payload, { encoding: 'utf8', mode: 0o600 });
    }
  } catch { /* never break Pi session lifecycle */ }
}

/** Pi paints its editor and runs handleStartupSubmit() before this native
 *  session_start proof; a prompt typed then is restored into the editor and
 *  later sent with the NEXT message. Emit a transient OSC 7501 marker that the
 *  worker consumes before IdleDetector. It is NOT a turn-idle report: we send
 *  no user message and do not touch the turn lifecycle. Only a fresh
 *  Botmux-spawned Pi carries the nonce (oh-my-pi shares this extension but the
 *  worker scrubs the env); emit at most once per process. */
function emitSubmitReady() {
  if (submitReadyEmitted) return;
  const nonce = process.env[PI_SUBMIT_READY_NONCE_ENV];
  if (!nonce || !/^[A-Za-z0-9_.+-]{1,32}$/.test(nonce)) return;
  submitReadyEmitted = true;
  delete process.env[PI_SUBMIT_READY_NONCE_ENV];
  try {
    process.stdout.write(`\x1b]7501;state=idle:kind=${PI_SUBMIT_READY_KIND}:id=${nonce}\x07`);
  } catch { /* a closed stdout must not break native startup */ }
}

export function lastAssistantStopReason(event) {
  const messages = event?.messages;
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || typeof message !== 'object' || message.role !== 'assistant') continue;
    return typeof message.stopReason === 'string' ? message.stopReason : undefined;
  }
  return undefined;
}

function readSessionEntries(ctx) {
  try {
    const manager = ctx?.sessionManager;
    const branch = typeof manager?.getBranch === 'function' ? manager.getBranch() : undefined;
    if (Array.isArray(branch)) return branch;
    const entries = typeof manager?.getEntries === 'function' ? manager.getEntries() : undefined;
    return Array.isArray(entries) ? entries : undefined;
  } catch {
    return undefined;
  }
}

function snapshotEntryBaseline(ctx) {
  const entries = readSessionEntries(ctx);
  if (!entries) return { count: 0, lastId: undefined };
  const last = entries[entries.length - 1];
  const lastId = typeof last?.id === 'string' && last.id.trim() ? last.id.trim() : undefined;
  return { count: entries.length, lastId };
}

function findTurnOpeningUserEntryId(ctx, baseline) {
  const entries = readSessionEntries(ctx);
  if (!entries || entries.length === 0) return undefined;
  let lastBoundaryIdx = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type === 'custom' && entry.customType === PI_TURN_BOUNDARY_CUSTOM_TYPE) {
      lastBoundaryIdx = i;
      break;
    }
  }
  let baselineStart = 0;
  if (baseline.lastId) {
    let foundBaseline = false;
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i]?.id === baseline.lastId) {
        baselineStart = i + 1;
        foundBaseline = true;
        break;
      }
    }
    if (!foundBaseline) return undefined;
  } else if (baseline.count > 0 && baseline.count <= entries.length) {
    baselineStart = baseline.count;
  } else if (baseline.count > entries.length) {
    return undefined;
  }
  const startIdx = lastBoundaryIdx >= 0 ? Math.max(lastBoundaryIdx + 1, baselineStart) : baselineStart;
  for (let i = startIdx; i < entries.length; i++) {
    const entry = entries[i];
    if (entry?.type !== 'message' || entry.message?.role !== 'user') continue;
    if (typeof entry.id === 'string' && entry.id.trim()) return entry.id.trim();
  }
  return undefined;
}

function hasStructuredSystemPromptSections(opts) {
  if (opts === null || typeof opts !== 'object' || Array.isArray(opts)) return false;
  const sections = opts.sections;
  return sections !== null && typeof sections === 'object' && !Array.isArray(sections);
}

function appendPromptToForcedSystemPrompt(forced, prompt) {
  if (typeof forced === 'string') {
    if (forced.includes(prompt)) return forced;
    return forced ? `${forced}\n\n${prompt}` : prompt;
  }
  if (Array.isArray(forced)) {
    if (forced.some(item => typeof item === 'string' && item.includes(prompt))) return forced;
    return [...forced, prompt];
  }
  return forced;
}

/** Resolves to a refusal, or to undefined when the call may run. */
function askGuestGuard(payload) {
  return new Promise((resolve) => {
    const refuse = (reason) => resolve({ block: true, reason: reason || 'Botmux guest guard could not check this call, so it was not run.' });
    try {
      const { hook } = JSON.parse(process.env.BOTMUX_GUEST_GUARD);
      const child = spawn(hook.cmd, hook.args, { stdio: ['pipe', 'pipe', 'ignore'] });
      let output = '';
      child.stdout.on('data', (chunk) => { output += chunk; });
      child.on('error', () => refuse());
      child.on('close', (code) => {
        if (code !== 0) return refuse();
        if (!output.trim()) return resolve(undefined);
        try { refuse(JSON.parse(output).reason); } catch { refuse(); }
      });
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(payload));
    } catch { refuse(); }
  });
}

export default function registerBotmuxTurnBoundaryExtension(pi) {
  if (process.env.BOTMUX_GUEST_GUARD !== undefined) {
    pi.on('tool_call', (event, ctx) => askGuestGuard({
      tool_name: event.toolName, tool_input: event.input, cwd: process.cwd(), session_id: ctx?.sessionManager?.getSessionId?.(),
    }));
  }

  let lastStopReason;
  let turnOpeningUserEntryId;
  let entryBaseline = { count: 0, lastId: undefined };

  pi.on('session_start', (event, ctx) => {
    lastStopReason = undefined;
    turnOpeningUserEntryId = undefined;
    emitSubmitReady();
    writeSessionState(event, ctx);
    const fallbackThinking = process.env.BOTMUX_PI_RESUME_FALLBACK_THINKING;
    delete process.env.BOTMUX_PI_RESUME_FALLBACK_THINKING;
    if (fallbackThinking && (event?.reason === undefined || event.reason === 'startup')) {
      try {
        const manager = ctx?.sessionManager;
        const sessionFile = manager?.getSessionFile?.();
        // Pi defers the first write until there is a conversation. An already
        // loaded conversation still owns its thinking if its file moved during startup.
        if (sessionFile && statSync(sessionFile, { throwIfNoEntry: false }) === undefined) {
          const loadedEntries = manager?.getEntries?.();
          if (loadedEntries && !loadedEntries.some(entry => entry.type === 'message')) {
            pi.setThinkingLevel?.(fallbackThinking);
          }
        }
      } catch { /* Preserve native startup if the transcript or extension API is unavailable. */ }
    }
    try {
      pi.appendEntry(PI_TURN_BOUNDARY_CUSTOM_TYPE, { lastStopReason: null });
    } catch { /* ignore */ }
    entryBaseline = snapshotEntryBaseline(ctx);
  });

  try {
    pi.on('model_select', (event, ctx) => {
      writeSessionState({ ...event, reason: event?.source === 'restore' ? 'model-restore' : 'model-select' }, ctx);
    });
  } catch { /* 不支持 model_select 的旧版 pi：保持原有 session_start 行为 */ }
  try {
    pi.on('session_tree', (event, ctx) => {
      writeSessionState({ ...event, reason: 'tree' }, ctx);
    });
  } catch { /* 不支持 session_tree 的旧版 pi：保持原有 session_start 行为 */ }

  pi.on('agent_end', (event, ctx) => {
    const stopReason = lastAssistantStopReason(event);
    if (stopReason !== undefined) lastStopReason = stopReason;
    if (turnOpeningUserEntryId === undefined) {
      turnOpeningUserEntryId = findTurnOpeningUserEntryId(ctx, entryBaseline);
    }
  });

  pi.on('agent_settled', (_event, ctx) => {
    if (turnOpeningUserEntryId === undefined) {
      turnOpeningUserEntryId = findTurnOpeningUserEntryId(ctx, entryBaseline);
    }
    const nativeTurnId = turnOpeningUserEntryId;
    const data = {
      lastStopReason: lastStopReason ?? null,
      ...(nativeTurnId ? { nativeTurnId } : {}),
    };
    lastStopReason = undefined;
    turnOpeningUserEntryId = undefined;
    try {
      pi.appendEntry(PI_TURN_BOUNDARY_CUSTOM_TYPE, data);
    } catch { /* ignore */ }
    entryBaseline = snapshotEntryBaseline(ctx);
  });

  try {
    pi.on('input', (event) => {
      const behavior = event?.streamingBehavior;
      if (behavior !== 'steer' && behavior !== 'followUp') return;
      try {
        pi.appendEntry(PI_INPUT_QUEUED_CUSTOM_TYPE, { behavior });
      } catch { /* ignore */ }
    });
  } catch { /* 不支持 input 事件的旧版 pi：保持原行为 */ }

  pi.on('before_agent_start', (event) => {
    let prompt = process.env.BOTMUX_APPEND_SYSTEM_PROMPT;
    const promptFile = process.env.BOTMUX_APPEND_SYSTEM_PROMPT_FILE;
    if (!prompt && promptFile && existsSync(promptFile)) {
      try {
        prompt = readFileSync(promptFile, 'utf-8');
      } catch { /* ignore */ }
    }
    if (!prompt) return;
    // Pi 1.10+ builds the system prompt from structured `systemPromptOptions.sections`.
    // Returning `{ systemPrompt }` locks `forceSystemPrompt` and discards sections
    // added by other extensions (e.g. built-in `codemode`). Older `pi-mono` also
    // passes `systemPromptOptions` without `sections` and only honors the return value.
    const opts = event?.systemPromptOptions;
    if (hasStructuredSystemPromptSections(opts)) {
      opts.sections.botmux = prompt;
      if (opts.forceSystemPrompt != null) {
        opts.forceSystemPrompt = appendPromptToForcedSystemPrompt(opts.forceSystemPrompt, prompt);
      }
      return;
    }
    const current = event?.systemPrompt;
    if (Array.isArray(current)) {
      return {
        systemPrompt: [...current, prompt],
      };
    }
    return {
      systemPrompt: current ? `${current}\n\n${prompt}` : prompt,
    };
  });
}

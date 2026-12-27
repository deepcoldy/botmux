#!/usr/bin/env node
/** Long-lived Botmux framed stdin/OSC bridge around a persistent OnlyLoops ACP v1 server (`onlyloops acp`). */
import { delimiter, dirname, resolve } from 'node:path';
import { recordOnlyLoopsUsage } from './services/onlyloops-usage.js';
import { RunnerControlWriter } from './adapters/cli/runner-control-channel.js';
import { attachmentsRoot, hostAttachmentsRoot } from './core/attachment-path.js';
import { isCompactCommandContent } from './core/passthrough-commands.js';
import { rewriteOnlyLoopsCompactPrompt } from './services/onlyloops-compact.js';
import { OnlyLoopsCotCollector, batchOnlyLoopsCotEntries } from './services/onlyloops-cot.js';
import { resolveFrozenAcpGatewayServer } from './core/plugins/mcp/gateway-installer.js';
import {
  extractAttachmentImagePaths,
  OnlyLoopsAcpSession,
  loadLocalOnlyLoopsAcpImages,
  MAX_ONLYLOOPS_ACP_IMAGE_BYTES,
  MAX_ONLYLOOPS_ACP_IMAGES_PER_TURN,
  MAX_ONLYLOOPS_ACP_TOTAL_IMAGE_BYTES,
  normalizeOnlyLoopsAcpMcpServers,
  SUPPORTED_ONLYLOOPS_IMAGE_MIME_TYPES,
  type ExtractedAttachmentImage,
  type OnlyLoopsAcpController,
  type OnlyLoopsAcpImageBlock,
  type OnlyLoopsAcpMcpServer,
  type OnlyLoopsAcpRuntimeState,
  type OnlyLoopsMcpServersInput,
} from './services/onlyloops-acp.js';
import { ONLYLOOPS_REASONING_EFFORTS, type CodexReasoningEffort } from './services/codex-reasoning-effort.js';

const FRAME_PREFIX = '::botmux-onlyloops:';
const MAX_MCP_SERVERS_JSON_BYTES = 512 * 1024;
const ALLOWED_FLAGS = new Set([
  '--onlyloops-bin',
  '--node-bin',
  '--sessions-dir',
  '--cwd',
  '--native-session-id',
  '--fork-from',
  '--model',
  '--reasoning-effort',
  '--turn-timeout-ms',
  '--mcp-config',
  '--mcp-oauth-tokens',
  '--mcp-servers-json',
  '--append-system-prompt',
]);

const output = new RunnerControlWriter();
const values = new Map<string, string>();
const offset = process.argv[2] === '__onlyloops-runner' ? 3 : 2;
for (let i = offset; i < process.argv.length; i += 2) {
  const key = process.argv[i];
  const value = process.argv[i + 1];
  if (!key || !ALLOWED_FLAGS.has(key) || !value) {
    output.error('Invalid OnlyLoops runner arguments\n');
    process.exit(2);
  }
  values.set(key, value);
}

const rawTimeout = values.get('--turn-timeout-ms');
let timeoutMs: number | undefined;
if (rawTimeout !== undefined) {
  const parsed = Number(rawTimeout);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 2_147_483_647) {
    output.error('OnlyLoops runner: invalid --turn-timeout-ms\n');
    process.exit(2);
  }
  timeoutMs = parsed;
}

const rawReasoningEffort = values.get('--reasoning-effort')?.trim().toLowerCase();
let reasoningEffort: CodexReasoningEffort | undefined;
if (rawReasoningEffort !== undefined) {
  if (!ONLYLOOPS_REASONING_EFFORTS.includes(rawReasoningEffort as CodexReasoningEffort)) {
    output.error('OnlyLoops runner: invalid --reasoning-effort\n');
    process.exit(2);
  }
  reasoningEffort = rawReasoningEffort as CodexReasoningEffort;
}

const executable = values.get('--onlyloops-bin');
if (!executable) {
  output.error('OnlyLoops runner requires --onlyloops-bin\n');
  process.exit(2);
}

const rawMcpServersJson = values.get('--mcp-servers-json') ?? process.env.BOTMUX_ONLYLOOPS_MCP_SERVERS_JSON;
// Scrub immediately so no helper or child process in this runner can inherit dynamic MCP secrets.
delete process.env.BOTMUX_ONLYLOOPS_MCP_SERVERS_JSON;

let mcpServers: OnlyLoopsAcpMcpServer[] = [];
if (rawMcpServersJson !== undefined && rawMcpServersJson.trim() !== '') {
  if (Buffer.byteLength(rawMcpServersJson, 'utf8') > MAX_MCP_SERVERS_JSON_BYTES) {
    output.error('OnlyLoops runner: --mcp-servers-json exceeds limit\n');
    process.exit(2);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawMcpServersJson);
  } catch {
    // Do not echo SyntaxError.message: V8/Bun include raw JSON snippets that may contain headers/tokens.
    output.error('OnlyLoops runner: invalid --mcp-servers-json (invalid JSON)\n');
    process.exit(2);
  }
  if (!parsed || typeof parsed !== 'object') {
    output.error('OnlyLoops runner: invalid --mcp-servers-json (expected JSON object or array)\n');
    process.exit(2);
  }
  try {
    mcpServers = normalizeOnlyLoopsAcpMcpServers(parsed as OnlyLoopsMcpServersInput);
  } catch (err) {
    output.error(`OnlyLoops runner: invalid --mcp-servers-json (${err instanceof Error ? err.message : String(err)})\n`);
    process.exit(2);
  }
}

const cwd = resolve(values.get('--cwd') ?? process.cwd());
const sessionsDir = values.get('--sessions-dir');
const mcpConfig = values.get('--mcp-config')?.trim() || undefined;
const mcpOAuthTokens = values.get('--mcp-oauth-tokens')?.trim() || undefined;
const nativeEnv: NodeJS.ProcessEnv = {
  ...process.env,
  ...(values.has('--node-bin')
    ? { PATH: [dirname(values.get('--node-bin')!), process.env.PATH ?? ''].filter(Boolean).join(delimiter) }
    : {}),
};
delete nativeEnv.BOTMUX_ONLYLOOPS_MCP_SERVERS_JSON;

// Auto-inject Botmux's frozen session MCP gateway into ACP `mcpServers` when enabled for this session.
const gatewayServer = resolveFrozenAcpGatewayServer(nativeEnv);
if (gatewayServer && !mcpServers.some(s => s.name === gatewayServer.name)) {
  mcpServers = [...mcpServers, gatewayServer];
}

interface QueuedTurn {
  /** Original user-visible text only. Never reconstruct from the prompt. */
  displayText?: string;
  content: string;
  images?: OnlyLoopsAcpImageBlock[];
  turnId?: string;
  dispatchAttempt?: number;
}

function estimateBase64Bytes(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

function resolveTurnImages(content: string, rawFrameImages: unknown, localImages: unknown): OnlyLoopsAcpImageBlock[] | undefined {
  const blocks: OnlyLoopsAcpImageBlock[] = [];
  const seenUris = new Set<string>();
  const localPaths: ExtractedAttachmentImage[] = [];
  let totalBytes = 0;

  if (rawFrameImages !== undefined) {
    if (!Array.isArray(rawFrameImages)) throw new Error('invalid images');
    for (const item of rawFrameImages) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error('invalid image entry');
      }
      const entry = item as Record<string, unknown>;
      if (typeof entry.path === 'string' && entry.path.trim()) {
        localPaths.push({
          path: entry.path.trim(),
          ...(typeof entry.mimeType === 'string' && entry.mimeType.trim()
            ? { mimeType: entry.mimeType.trim().toLowerCase() }
            : {}),
        });
        continue;
      }
      if (typeof entry.mimeType !== 'string' || typeof entry.data !== 'string') {
        throw new Error('invalid image entry');
      }
      const mimeType = entry.mimeType.trim().toLowerCase();
      const data = entry.data.replace(/\s+/g, '');
      if (!SUPPORTED_ONLYLOOPS_IMAGE_MIME_TYPES.has(mimeType) || !data) {
        throw new Error('invalid image entry');
      }
      const approxBytes = estimateBase64Bytes(data);
      if (
        blocks.length >= MAX_ONLYLOOPS_ACP_IMAGES_PER_TURN
        || approxBytes === 0
        || approxBytes > MAX_ONLYLOOPS_ACP_IMAGE_BYTES
        || totalBytes + approxBytes > MAX_ONLYLOOPS_ACP_TOTAL_IMAGE_BYTES
      ) {
        output.error(`[OnlyLoops] skipped inline image (${mimeType}, ~${approxBytes} bytes): limit exceeded\n`);
        continue;
      }
      const uri = typeof entry.uri === 'string' && entry.uri.trim() ? entry.uri.trim() : undefined;
      if (uri) {
        if (seenUris.has(uri)) continue;
        seenUris.add(uri);
      }
      totalBytes += approxBytes;
      blocks.push({ type: 'image', mimeType, data, ...(uri ? { uri } : {}) });
    }
  }

  if (Array.isArray(localImages)) {
    for (const path of localImages) {
      if (typeof path === 'string' && path.trim()) localPaths.push({ path: path.trim() });
    }
  }
  for (const extracted of extractAttachmentImagePaths(content)) {
    localPaths.push(extracted);
  }

  if (localPaths.length > 0 && blocks.length < MAX_ONLYLOOPS_ACP_IMAGES_PER_TURN && totalBytes < MAX_ONLYLOOPS_ACP_TOTAL_IMAGE_BYTES) {
    const dedupedPaths: ExtractedAttachmentImage[] = [];
    const seenPathStrings = new Set<string>();
    for (const p of localPaths) {
      if (seenPathStrings.has(p.path)) continue;
      seenPathStrings.add(p.path);
      dedupedPaths.push(p);
    }
    const loaded = loadLocalOnlyLoopsAcpImages(dedupedPaths, {
      maxImages: MAX_ONLYLOOPS_ACP_IMAGES_PER_TURN - blocks.length,
      maxImageBytes: MAX_ONLYLOOPS_ACP_IMAGE_BYTES,
      maxTotalBytes: MAX_ONLYLOOPS_ACP_TOTAL_IMAGE_BYTES - totalBytes,
      allowedRoots: [attachmentsRoot(), hostAttachmentsRoot()],
    });
    for (const skip of loaded.skipped) {
      output.error(`[OnlyLoops] skipped local image (${skip.reason}): ${skip.path}\n`);
    }
    for (const img of loaded.images) {
      if (img.uri && seenUris.has(img.uri)) continue;
      if (img.uri) seenUris.add(img.uri);
      blocks.push(img);
    }
  }

  return blocks.length > 0 ? blocks : undefined;
}

interface SteeredTurnRecord {
  turnId: string;
  dispatchAttempt?: number;
}

interface ActiveTurnState {
  turn: QueuedTurn;
  controller: AbortController;
  acp?: OnlyLoopsAcpController;
  steeredTurns: SteeredTurnRecord[];
  steerChain: Promise<void>;
}

let nativeSessionId = values.get('--native-session-id');
const forkFromSessionId = values.get('--fork-from');
if (nativeSessionId && forkFromSessionId) {
  output.error('OnlyLoops runner: cannot combine --native-session-id and --fork-from\n');
  process.exit(2);
}
let active: ActiveTurnState | undefined;
let processing = false;
let closing = false;
let inFlightConfigUpdates = 0;
let lastRuntimeKey = '';
let lastObservedEffortKey = '';
let buffer = '';
// The worker limits type-ahead before writing. Never wait for a queue
// slot on stdin: the same byte stream carries Ctrl+C for the active turn.
const queue: QueuedTurn[] = [];

function emitControlMarkerIfWritable(kind: 'effort_result' | 'config_result' | 'rename_result', payload: Record<string, unknown>): void {
  if (process.stdout.destroyed || process.stdout.writableEnded) return;
  output.marker(kind, payload);
}

function finalizeShutdown(): void {
  void session.close().catch(() => {}).finally(() => process.exit(0));
}

function publishRuntimeState(state: OnlyLoopsAcpRuntimeState): void {
  if (closing) return;
  const sid = state.nativeSessionId ?? nativeSessionId;
  if (!sid) return;
  if (sid !== nativeSessionId) {
    nativeSessionId = sid;
    output.marker('thread', { threadId: sid });
  }
  if (state.model || (typeof state.reasoningEffort === 'string' && state.reasoningEffort)) {
    const runtimePayload: Record<string, unknown> = {
      threadId: sid,
      ...(state.model ? { model: state.model } : {}),
      ...(typeof state.reasoningEffort === 'string' ? { reasoningEffort: state.reasoningEffort } : {}),
    };
    const key = JSON.stringify(runtimePayload);
    if (key !== lastRuntimeKey) {
      lastRuntimeKey = key;
      output.marker('runtime', runtimePayload);
    }
  }
  if (state.reasoningEffort !== undefined) {
    const obsKey = `${sid}:${state.reasoningEffort ?? 'null'}`;
    if (obsKey !== lastObservedEffortKey) {
      lastObservedEffortKey = obsKey;
      output.marker('reasoning_observed', {
        nativeSessionId: sid,
        reasoningEffort: state.reasoningEffort,
      });
    }
  }
}

const session = new OnlyLoopsAcpSession({
  executable,
  cwd,
  env: nativeEnv,
  sessionsDir,
  nativeSessionId,
  forkFromSessionId,
  model: values.get('--model'),
  reasoningEffort,
  appendSystemPrompt: values.get('--append-system-prompt'),
  mcpConfig,
  mcpOAuthTokens,
  mcpServers,
  onSession: id => {
    if (id !== nativeSessionId) {
      nativeSessionId = id;
      output.marker('thread', { threadId: id });
    }
  },
  onRuntimeState: publishRuntimeState,
});

/** Echo at delivery, never on enqueue. Keep the full ACP prompt off the shared terminal. */
function displayUserMessage(body?: string): void {
  if (!body) return;
  const text = body.trim().replace(/([?&](?:viewToken|token)=)[^&\s#]+/gi, '$1[redacted]')
    .replace(/[\x80-\x9f]/g, '');
  if (!text) return;
  finishDisplay();
  displayChunk(`[user] ${text}`);
  finishDisplay();
}

let displayLineStart = true;

/** Prefix every displayed line so untrusted model/tool output cannot spoof the standalone `›` ready prompt. */
function displayChunk(text: string): void {
  for (const piece of text.replace(/\r\n?/g, '\n').split(/(\n|\u2028|\u2029)/)) {
    if (!piece) continue;
    if (piece === '\n' || piece === '\u2028' || piece === '\u2029') {
      output.display('\n');
      displayLineStart = true;
      continue;
    }
    if (displayLineStart) output.display('│ ');
    output.display(piece.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ch => ch === '\x1b' ? '␛' : ''));
    displayLineStart = false;
  }
}

function finishDisplay(): void {
  if (!displayLineStart) output.line();
  displayLineStart = true;
}

async function drain(): Promise<void> {
  if (processing || closing) return;
  processing = true;
  try {
    while (queue.length && !closing) {
      const turn = queue.shift()!;
      const startedAtMs = Date.now();
      const controller = new AbortController();
      const currentTurn: ActiveTurnState = {
        turn,
        controller,
        steeredTurns: [],
        steerChain: Promise.resolve(),
      };
      active = currentTurn;
      const turnTimer = timeoutMs
        ? setTimeout(() => controller.abort('turn_budget_exhausted'), timeoutMs)
        : undefined;
      // Session binding alone is not evidence that ACP accepted the prompt.
      let consumed = false;
      const confirmPrompt = () => {
        if (consumed || !turn.turnId || closing) return;
        consumed = true;
        output.marker('onlyloops_consumed', { turnId: turn.turnId, dispatchAttempt: turn.dispatchAttempt, nativeSessionId });
      };
      const cot = new OnlyLoopsCotCollector();
      const emitCot = (entries: ReturnType<InstanceType<typeof OnlyLoopsCotCollector>['observe']>) => {
        if (closing || controller.signal.aborted || entries.length === 0) return;
        for (const batch of batchOnlyLoopsCotEntries(entries)) {
          output.marker('cot', {
            entries: batch,
            ...(turn.turnId ? { turnId: turn.turnId } : {}),
            ...(turn.dispatchAttempt !== undefined ? { dispatchAttempt: turn.dispatchAttempt } : {}),
          });
        }
      };
      output.programStatus('working', 'onlyloops');
      displayUserMessage(turn.displayText);
      output.line('[OnlyLoops] running…');
      try {
        const result = await session.prompt(
          rewriteOnlyLoopsCompactPrompt(turn.content),
          {
            onController(acp) {
              currentTurn.acp = acp;
            },
            onSession(id) {
              if (nativeSessionId !== id) {
                nativeSessionId = id;
                output.marker('thread', { threadId: id });
              }
              output.marker('onlyloops_bound', { nativeSessionId: id });
              if (turn.turnId) {
                output.marker('turn_started', {
                  turnId: turn.turnId,
                  ...(turn.dispatchAttempt !== undefined ? { dispatchAttempt: turn.dispatchAttempt } : {}),
                  nativeSessionId: id,
                });
              }
            },
            onTool(title) {
              finishDisplay();
              displayChunk(`[tool] ${title}`);
              finishDisplay();
            },
            onText(text) {
              displayChunk(text);
            },
            onUpdate(update) {
              if (closing) return;
              if (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk'
                || update.sessionUpdate === 'tool_call') confirmPrompt();
              // CoT is strictly cosmetic: never let a display error tear down the ACP wire.
              try { emitCot(cot.observe(update)); } catch { /* ignore */ }
            },
          },
          controller.signal,
          turn.images,
        );
        confirmPrompt(); // Successful prompts may produce no streaming updates.
        await currentTurn.steerChain;
        if (result.usage && sessionsDir && nativeSessionId) recordOnlyLoopsUsage(sessionsDir, nativeSessionId, result.usage);
        try { emitCot(cot.flush()); } catch { /* ignore */ }
        finishDisplay();
        output.marker('final', {
          content: result.content,
          ...(turn.turnId ? { turnId: turn.turnId } : {}),
          ...(turn.dispatchAttempt !== undefined ? { dispatchAttempt: turn.dispatchAttempt } : {}),
          ...(currentTurn.steeredTurns.length > 0 ? { steeredTurns: currentTurn.steeredTurns } : {}),
          ...(result.usage ? { usage: result.usage } : {}),
          startedAtMs,
          completedAtMs: Date.now(),
        });
      } catch (error) {
        await currentTurn.steerChain.catch(() => {});
        if (!closing) {
          const errorCode = controller.signal.reason === 'turn_budget_exhausted'
            ? 'turn_budget_exhausted'
            : controller.signal.aborted
              ? 'cancelled'
              : 'execution_failed';
          const content = errorCode === 'turn_budget_exhausted'
            ? `OnlyLoops 单轮总预算已耗尽（${timeoutMs}ms）。可在机器人设置中调大或清空单轮总预算后重试。`
            : controller.signal.aborted
              ? 'OnlyLoops 本轮执行已中断。'
              : `OnlyLoops ACP 执行失败：${(error instanceof Error ? error.message : String(error)).slice(0, 16_384)}`;
          finishDisplay();
          displayChunk(content);
          finishDisplay();
          output.marker('final', {
            content,
            errorCode,
            ...(turn.turnId ? { turnId: turn.turnId } : {}),
            ...(turn.dispatchAttempt !== undefined ? { dispatchAttempt: turn.dispatchAttempt } : {}),
            ...(currentTurn.steeredTurns.length > 0 ? { steeredTurns: currentTurn.steeredTurns } : {}),
            startedAtMs,
            completedAtMs: Date.now(),
          });
        }
      } finally {
        if (turnTimer) clearTimeout(turnTimer);
        if (active === currentTurn) active = undefined;
      }
      finishDisplay();
      if (!closing) {
        output.line('›');
        if (queue.length === 0) output.programStatus('idle', 'onlyloops');
      }
    }
  } finally {
    processing = false;
    if (closing) {
      if (inFlightConfigUpdates === 0) finalizeShutdown();
    } else if (queue.length) {
      void drain();
    }
  }
}

function receive(line: string): void {
  if (!line.trim()) return;
  if (!line.startsWith(FRAME_PREFIX)) {
    if (!closing) output.line('[OnlyLoops] ignoring non-frame input');
    return;
  }
  try {
    const encoded = line.slice(FRAME_PREFIX.length);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('invalid base64');
    const frame: unknown = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    if (!frame || typeof frame !== 'object' || !('type' in frame)) {
      throw new Error('invalid frame');
    }
    const obj = frame as Record<string, unknown>;
    if (obj.type === 'rename') {
      const { requestId, sessionId, title } = obj;
      if (typeof requestId !== 'string') return;
      if (closing || typeof sessionId !== 'string' || typeof title !== 'string' || !title.trim()) {
        emitControlMarkerIfWritable('rename_result', { requestId, status: 'unavailable' });
        return;
      }
      inFlightConfigUpdates += 1;
      void session.renameSession(sessionId, title).then(status => {
        emitControlMarkerIfWritable('rename_result', { requestId, status });
      }).finally(() => {
        inFlightConfigUpdates -= 1;
        if (closing && !processing && inFlightConfigUpdates === 0) finalizeShutdown();
      });
      return;
    }
    if (obj.type === 'effort' && typeof obj.requestId === 'string' && typeof obj.effort === 'string') {
      const requestId = obj.requestId;
      if (closing) {
        emitControlMarkerIfWritable('effort_result', { requestId, status: 'unavailable' });
        return;
      }
      inFlightConfigUpdates += 1;
      void session.updateRuntimeConfig({ effort: obj.effort }).then(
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
    if (obj.type === 'config' && typeof obj.requestId === 'string') {
      const requestId = obj.requestId;
      const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : undefined;
      const effort = typeof obj.effort === 'string' && obj.effort.trim() ? obj.effort.trim() : undefined;
      const clearEffort = obj.clearEffort === true;
      if (!model && !effort && !clearEffort) {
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
        ...(clearEffort ? { clearEffort: true } : {}),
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
    if (frame.type !== 'message'
      || !('content' in frame) || typeof frame.content !== 'string') {
      throw new Error('invalid frame');
    }
    const replyTurnId = 'replyTurnId' in frame && typeof frame.replyTurnId === 'string' && frame.replyTurnId
      ? frame.replyTurnId : undefined;
    const dispatchAttempt = 'replyDispatchAttempt' in frame && typeof frame.replyDispatchAttempt === 'number'
      ? frame.replyDispatchAttempt : undefined;
    const images = resolveTurnImages(frame.content, obj.images, obj.localImages);
    const incoming: QueuedTurn = {
      content: frame.content,
      displayText: 'displayText' in frame && typeof frame.displayText === 'string' ? frame.displayText : undefined,
      ...(images ? { images } : {}),
      ...(replyTurnId ? { turnId: replyTurnId } : {}),
      ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
    };
    const target = active;
    queue.push(incoming);
    // /compact is a turn-boundary self-management reminder; queue sequentially instead of steering mid-turn.
    if (target && !target.controller.signal.aborted && target.acp && !isCompactCommandContent(incoming.content)) {
      target.steerChain = target.steerChain.then(async () => {
        if (closing) return;
        const accepted = queue[0] === incoming && active === target && !target.controller.signal.aborted && target.acp
          ? await target.acp.steer(incoming.content, incoming.images)
          : false;
        // The runner observes ACP acceptance before the independent worker/OSC
        // path can delay delivery of steer_accepted. Send markers use this same
        // host clock, so this edge—not worker receipt time—orders attribution.
        const acceptedAtMs = accepted ? Date.now() : undefined;
        if (accepted && active === target && !closing) {
          queue.shift();
          if (incoming.turnId) {
            target.steeredTurns.push({
              turnId: incoming.turnId,
              ...(incoming.dispatchAttempt !== undefined ? { dispatchAttempt: incoming.dispatchAttempt } : {}),
            });
            if (target.turn.turnId) {
              output.marker('steer_accepted', {
                turnId: incoming.turnId,
                ...(acceptedAtMs !== undefined ? { acceptedAtMs } : {}),
                ...(incoming.dispatchAttempt !== undefined ? { dispatchAttempt: incoming.dispatchAttempt } : {}),
                hostTurnId: target.turn.turnId,
                ...(target.turn.dispatchAttempt !== undefined ? { hostDispatchAttempt: target.turn.dispatchAttempt } : {}),
                ...(nativeSessionId ? { nativeSessionId } : {}),
              });
            }
          }
          finishDisplay();
          displayChunk('[steer] injected follow-up into active turn');
          finishDisplay();
          displayUserMessage(incoming.displayText);
          return;
        }
      });
      return;
    }
    void drain();
  } catch {
    output.line('[OnlyLoops] invalid input frame');
  }
}

function close(): void {
  if (closing) return;
  closing = true;
  queue.length = 0;
  active?.controller.abort();
  if (!processing && inFlightConfigUpdates === 0) {
    finalizeShutdown();
  }
}

process.on('SIGTERM', close);
process.on('SIGHUP', close);
process.on('SIGINT', () => {
  if (active) active.controller.abort();
  else close();
});

if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
async function readInput(): Promise<void> {
  for await (const chunk of process.stdin) {
    for (const ch of chunk) {
      if (ch === '\x03') {
        active?.controller.abort();
        buffer = '';
      } else if (ch === '\r' || ch === '\n') {
        const line = buffer;
        buffer = '';
        if (closing) return;
        receive(line);
      } else if (ch === '\x7f' || ch === '\b') {
        buffer = buffer.slice(0, -1);
      } else {
        buffer += ch;
        if (buffer.length > 8 * 1024 * 1024) {
          output.error('OnlyLoops input frame exceeds limit\n');
          close();
          break;
        }
      }
    }
  }
}
void readInput().then(close, close);

if (nativeSessionId) output.marker('thread', { threadId: nativeSessionId });
output.line('OnlyLoops ACP runner ready.');
output.line('›');
output.programStatus('idle', 'onlyloops');

import { randomBytes } from 'node:crypto';
import { readStdinWithTimeout } from '../cli/hook-stdin.js';
import { fetchDaemonIpc, loadDaemonIpcSecret } from '../core/daemon-ipc-auth.js';
import { resolveBotmuxDataDir } from '../core/data-dir.js';
import { loopbackFetch } from '../core/loopback-fetch.js';
import { readManagedOriginCapability } from '../core/managed-origin-capability.js';
import { findOnlineDaemon, listOnlineDaemons, resolveDaemonIpcPort } from '../utils/daemon-discovery.js';
import {
  CLAUDE_NATIVE_WAKE_MARKER,
  NATIVE_WAKE_CLAIM_RETRY_MS,
  NATIVE_WAKE_PEER_CLAIM_MS,
  PROMPT_HOOK_STDIN_MS,
  isClaudeNativeWakeHook,
} from './claude-native-wake.js';

// ─── botmux user-prompt-hook ─────────────────────────────────────────────────
//
// Claude 家族与 Codex 的 UserPromptSubmit hook 客户端（#794 P1 方向 B）。按 stdin 里
// `prompt` 的内容指纹，经 daemon IPC 向宿主 claim/pop 该轮的 per-turn envelope
// （reminder/whiteboard），以 additionalContext 注入为该轮 system-reminder。
//
// 为什么走 IPC 而不是直接读文件（review HIGH-1/HIGH-2）：
// - HIGH-2：`prompt-ctx/<sid>` 在沙箱里是 read-only bind，hook 子进程在沙箱内
//   unlink 必失败，「读后消费」形同虚设。消费（pop）改到宿主 daemon 执行。
// - HIGH-1：宿主按 managedTurnOrigin.turnId 权威 turn 绑定精确取，不用 FIFO 猜。
//   某轮漏 claim 只孤儿化自己那条，不串轮到后续轮；上一轮的 stale sidecar 永远
//   不会被返回，因此也不需要 inline 文本启发式防双注入。
//
// 鉴权双路径（与 /close、/slash 同构）：能读 host secret（非沙箱）走 HMAC；
// 读不到（沙箱/read-isolation）带本会话 rotating per-turn capability。
//
// 普通 prompt context 查找保持 fail-open。已识别的原生唤醒如果无法确认 worker
// 完成归因，则阻断这次唤醒，避免在旧授权归属未确定时继续执行。
/** The one refusal that means "ask again": the daemon's worker is alive and has
 * not acknowledged this wake yet. Every other code stays a single attempt. */
const NATIVE_WAKE_RETRYABLE_ERRORS = ['native_wake_worker_unconfirmed'] as const;

export async function runUserPromptHook(): Promise<void> {
  // 5s 自限时读 stdin（见 readStdinWithTimeout）。
  const payloadText = (await readStdinWithTimeout(PROMPT_HOOK_STDIN_MS)).toString('utf-8');

  const sessionId = process.env.BOTMUX_SESSION_ID;
  // env 缺失 → adopt / 非 botmux 会话 / 用户手输，静默放行。
  if (!sessionId) process.exit(0);

  let prompt: string | undefined;
  let rolloutPath: string | undefined;
  let codexSubmissionId: string | undefined;
  let nativeWakeTaskIds: string[] | undefined;
  try {
    const p = JSON.parse(payloadText) as Parameters<typeof isClaudeNativeWakeHook>[0]
      & { hook_event_name?: unknown; transcript_path?: unknown; session_id?: unknown; turn_id?: unknown } | null;
    if (typeof p?.transcript_path === 'string') rolloutPath = p.transcript_path;
    if (p?.hook_event_name === 'UserPromptSubmit' && rolloutPath
      && typeof p.session_id === 'string' && typeof p.turn_id === 'string') {
      codexSubmissionId = `${p.session_id}:${p.turn_id}`;
    }
    // Codex SessionStart(compact): the compaction just dropped the fixed
    // declarations an earlier hook delivered.
    if (p?.hook_event_name === 'SessionStart') {
      const { isExtraHookCopy, keptSessionRules, sessionRulesAfterCompaction } = await import('./codex-session-rules.js');
      const rules = rolloutPath && !await isExtraHookCopy(rolloutPath)
        && await sessionRulesAfterCompaction(rolloutPath, sessionId, keptSessionRules(sessionId, resolveBotmuxDataDir()));
      if (rules) return writeAdditionalContext('SessionStart', rules);
      process.exit(0);
    }
    if (typeof p?.prompt === 'string') {
      prompt = p.prompt;
      if (isClaudeNativeWakeHook(p, process.env[CLAUDE_NATIVE_WAKE_MARKER])) {
        const { extractTaskNotificationMeta } = await import('../core/background-turn-authority.js');
        const { status, taskIds } = extractTaskNotificationMeta(prompt);
        if ((status === 'completed' || status === 'failed') && taskIds.length > 0) nativeWakeTaskIds = taskIds;
      }
    }
  } catch { /* 非 JSON → no-op */ }
  if (!prompt) process.exit(0);

  // Codex can start two independent hooks for the same prompt: its own
  // CODEX_HOME hook and a working-directory copy. Both may claim context.
  // Tell the daemon which copy this is so the first to arrive reports the
  // submission even if the other never runs.
  let extraCopy = false;
  if (rolloutPath && !nativeWakeTaskIds) {
    try {
      const { isExtraHookCopy } = await import('./codex-session-rules.js');
      extraCopy = await isExtraHookCopy(rolloutPath);
    } catch { /* Unknown provenance: keep reporting the submission. */ }
  }

  // One id for this whole hook invocation: every retry the daemon sees belongs
  // to the same wake, so the daemon answers from the one attempt it already
  // made instead of asking the worker to process the same notice twice.
  const nativeWakeRequestId = nativeWakeTaskIds ? randomBytes(16).toString('hex') : undefined;

  // A recognized native wake is allowed only by a final 200 from the daemon's
  // native branch. Ordinary prompts never consult this flag and stay fail-open.
  let nativeWakeConfirmed = false;
  let nativeWakeFailure: string | undefined;
  let claimed: string | undefined;

  // 经 daemon IPC claim/pop。沙箱内不能直接 unlink read-only 的 sidecar，
  // 也不能把目录改可写（会给沙箱里的模型伪造 sidecar 的能力）。
  // 不需要 inline 检测：daemon 按权威 turnId 取，上一轮的 stale sidecar 不会被返回。
  try {
    const [{ buildHookPromptKeyCandidates }, { claimPromptContextEnvelopeWithLiveOrigin }] = await Promise.all([
      import('./prompt-context-store.js'),
      import('./prompt-context-claim-client.js'),
    ]);
    const larkAppId = process.env.BOTMUX_LARK_APP_ID;
    let discoveredPort: number | undefined;
    try {
      const dataDir = resolveBotmuxDataDir();
      const daemon = larkAppId ? findOnlineDaemon(larkAppId, dataDir) : listOnlineDaemons(dataDir)[0];
      discoveredPort = daemon?.ipcPort;
    } catch { /* masked/unreadable registry */ }

    let hostSecret: string | undefined;
    if (!process.env.BOTMUX_SEND_RELAY) {
      try { hostSecret = loadDaemonIpcSecret(); } catch { /* Seatbelt/read-isolated CLI */ }
    }
    const staticIpcPort = resolveDaemonIpcPort(
      discoveredPort,
      process.env.BOTMUX_DAEMON_IPC_PORT,
    );
    const readOrigin = hostSecret ? undefined : () => readManagedOriginCapability(
      resolveBotmuxDataDir(),
      sessionId,
      process.env.BOTMUX_SEND_RELAY,
      process.env.BOTMUX_ORIGIN_CHANNEL_ID,
    ) ?? undefined;
    // A queued turn may advance and rotate its capability (and on reattached
    // persistent panes, its live daemon ipcPort) during a retry. Keep a live
    // reader; each attempt constructs a fresh authenticated body + port.
    // Hook 键候选：raw 原文身份优先——hook 直接收到用户字面输入的包装元素时按
    // 原文匹配写侧；仅当文本确为一层 Claude 传输壳时追加 unwrapped 候选覆盖
    // outer 壳形状。单次 IPC 携带全部候选，由 daemon claim 与 worker 台账各自做
    // 单次唯一消歧，不发第二次请求、不产生重复 prompt_submitted。
    const keyCandidates = buildHookPromptKeyCandidates(prompt);
    const fingerprint = keyCandidates[0]!.fingerprint;
    const prefix = keyCandidates[0]!.prefix;
    const path = `/api/sessions/${encodeURIComponent(sessionId)}/prompt-ctx/claim`;
    // Budget once, before the first attempt. The live reader below still
    // reloads credentials for each request; this hint never authorizes a wake.
    const retryForMs = nativeWakeTaskIds && readOrigin && !readOrigin()?.turnId
      ? NATIVE_WAKE_PEER_CLAIM_MS : NATIVE_WAKE_CLAIM_RETRY_MS;
    const nativeWakeDeadlineAt = nativeWakeTaskIds ? Date.now() + retryForMs : undefined;
    const envelope = await claimPromptContextEnvelopeWithLiveOrigin({
      fingerprint,
      prefix,
      keyCandidates,
      readOrigin,
      request: async (body, claim) => {
        const attemptPort = hostSecret
          ? staticIpcPort
          : resolveDaemonIpcPort(claim?.ipcPort ?? discoveredPort, process.env.BOTMUX_DAEMON_IPC_PORT);
        if (!attemptPort) {
          return new Response(JSON.stringify({ error: 'no_ipc_port' }), { status: 503 });
        }
        const init = {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ...body,
            ...(codexSubmissionId && !nativeWakeTaskIds ? { codexSubmissionId, codexExtraCopy: extraCopy } : {}),
            ...(nativeWakeTaskIds ? { nativeWakeTaskIds, nativeWakeRequestId, nativeWakeDeadlineAt } : {}),
          }),
        } satisfies RequestInit;
        let response: Response;
        try {
          response = await (hostSecret
            ? fetchDaemonIpc(attemptPort, path, init, hostSecret)
            : loopbackFetch(`http://127.0.0.1:${attemptPort}${path}`, init));
        } catch (error) {
          if (nativeWakeTaskIds) {
            nativeWakeConfirmed = false;
            nativeWakeFailure = 'native_wake_transport_error';
          }
          throw error;
        }
        // Retryable 403/404 responses do not confirm anything. A later native
        // 200 replaces an earlier failure; an ordinary envelope is never a
        // valid native acknowledgement.
        if (nativeWakeTaskIds) {
          let ack: { ok?: unknown; envelope?: unknown; error?: unknown } | undefined;
          try { ack = await response.clone().json() as typeof ack; } catch { ack = undefined; }
          nativeWakeConfirmed = response.status === 200 && ack?.ok === true && ack.envelope === undefined;
          nativeWakeFailure = typeof ack?.error === 'string' ? ack.error : undefined;
        }
        return response;
      },
    }, nativeWakeTaskIds
      ? {
        retryForMs,
        retryErrorCodes: NATIVE_WAKE_RETRYABLE_ERRORS,
        // Native wakes have a stable daemon-side idempotency identity, unlike
        // ordinary context pops; a lost response is safe to ask about again.
        retryTransportErrors: true,
      }
      : {});
    if (nativeWakeTaskIds && envelope !== undefined) nativeWakeConfirmed = false;
    claimed = envelope;
  } catch { nativeWakeConfirmed = false; }
  if (!nativeWakeTaskIds) {
    let context = claimed;
    try {
      const { keptSessionRules, withSessionRules } = await import('./codex-session-rules.js');
      context = await withSessionRules({
        sessionId, rolloutPath, prompt, claimed, kept: keptSessionRules(sessionId, resolveBotmuxDataDir()),
        // Codex names its thread to the commands it runs, never to its own hooks.
        nested: !!process.env.CODEX_THREAD_ID,
        extraCopy,
      });
    } catch { /* fail open with what was claimed */ }
    if (context) return writeAdditionalContext('UserPromptSubmit', context);
  }
  if (nativeWakeTaskIds && !nativeWakeConfirmed) {
    // The wake has no reader, so the refusal reason is the only record left.
    process.stderr.write('Botmux could not check this background wake with its worker.'
      + `${nativeWakeFailure ? ` (${nativeWakeFailure})` : ''}\n`);
    process.exit(2);
  }
  process.exit(0);
}

function writeAdditionalContext(hookEventName: 'UserPromptSubmit' | 'SessionStart', additionalContext: string): void {
  // stdout.write 对 pipe 是异步的：直接 process.exit 可能截断（8k 远小于
  // 64k pipe buffer，几乎不会中，但中了就是 reminder 丢失）。写完再退出，
  // 并留 1s 兜底防 callback 不触发。
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext } }), () => process.exit(0));
  const timer = setTimeout(() => process.exit(0), 1000);
  if (typeof timer.unref === 'function') timer.unref();
}

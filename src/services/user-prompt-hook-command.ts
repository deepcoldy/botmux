import { readStdinWithTimeout } from '../cli/hook-stdin.js';
import { fetchDaemonIpc, loadDaemonIpcSecret } from '../core/daemon-ipc-auth.js';
import { resolveBotmuxDataDir } from '../core/data-dir.js';
import { loopbackFetch } from '../core/loopback-fetch.js';
import { readManagedOriginCapability } from '../core/managed-origin-capability.js';
import { findOnlineDaemon, listOnlineDaemons, resolveDaemonIpcPort } from '../utils/daemon-discovery.js';

// ─── botmux user-prompt-hook ─────────────────────────────────────────────────
//
// Claude 家族 UserPromptSubmit hook 客户端（#794 P1 方向 B）。按 stdin 里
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
// fail-open 铁律：任何失败（env 缺失 = 非 botmux 会话、daemon 不可达、未命中 =
// 用户手输或 inline 模式、403/404）都空输出 + exit 0。绝不 exit 2（会阻塞该轮
// prompt），绝不抛错（Claude 对 hook 失败的兜底是放弃注入，正合预期）。
export async function runUserPromptHook(): Promise<void> {
  // 5s 自限时读 stdin（见 readStdinWithTimeout）。
  const payloadText = (await readStdinWithTimeout(5000)).toString('utf-8');

  const sessionId = process.env.BOTMUX_SESSION_ID;
  // env 缺失 → adopt / 非 botmux 会话 / 用户手输，静默放行。
  if (!sessionId) process.exit(0);

  let prompt: string | undefined;
  try {
    const p = JSON.parse(payloadText) as { prompt?: unknown };
    if (typeof p?.prompt === 'string') prompt = p.prompt;
  } catch { /* 非 JSON → no-op */ }
  if (!prompt) process.exit(0);

  // 经 daemon IPC claim/pop。沙箱内不能直接 unlink read-only 的 sidecar，
  // 也不能把目录改可写（会给沙箱里的模型伪造 sidecar 的能力）。
  // 不需要 inline 检测：daemon 按权威 turnId 取，上一轮的 stale sidecar 不会被返回。
  try {
    const [{ fingerprintPromptText, prefixOf }, { claimPromptContextEnvelopeWithLiveOrigin }] = await Promise.all([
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
    if (hostSecret && !staticIpcPort) process.exit(0);
    const readOrigin = hostSecret ? undefined : () => readManagedOriginCapability(
      resolveBotmuxDataDir(),
      sessionId,
      process.env.BOTMUX_SEND_RELAY,
      process.env.BOTMUX_ORIGIN_CHANNEL_ID,
    ) ?? undefined;
    // A queued turn may advance and rotate its capability (and on reattached
    // persistent panes, its live daemon ipcPort) during a retry. Keep a live
    // reader; each attempt constructs a fresh authenticated body + port.
    const fingerprint = fingerprintPromptText(prompt);
    const prefix = prefixOf(prompt);
    const path = `/api/sessions/${encodeURIComponent(sessionId)}/prompt-ctx/claim`;
    const envelope = await claimPromptContextEnvelopeWithLiveOrigin({
      fingerprint,
      prefix,
      readOrigin,
      request: (body, claim) => {
        const attemptPort = hostSecret
          ? staticIpcPort
          : resolveDaemonIpcPort(claim?.ipcPort ?? discoveredPort, process.env.BOTMUX_DAEMON_IPC_PORT);
        if (!attemptPort) {
          return Promise.resolve(new Response(JSON.stringify({ error: 'no_ipc_port' }), { status: 503 }));
        }
        const init = {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        } satisfies RequestInit;
        return hostSecret
          ? fetchDaemonIpc(attemptPort, path, init, hostSecret)
          : loopbackFetch(`http://127.0.0.1:${attemptPort}${path}`, init);
      },
    });
    if (envelope) {
      const payload = JSON.stringify({
        hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: envelope },
      });
      // stdout.write 对 pipe 是异步的：直接 process.exit 可能截断（8k 远小于
      // 64k pipe buffer，几乎不会中，但中了就是 reminder 丢失）。写完再退出，
      // 并留 1s 兜底防 callback 不触发。
      process.stdout.write(payload, () => process.exit(0));
      const timer = setTimeout(() => process.exit(0), 1000);
      if (typeof timer.unref === 'function') timer.unref();
      return;
    }
  } catch { /* daemon 不可达 / claim 失败 → no-op */ }
  process.exit(0);
}

import { waitForLocalSessionReadyAck, writeLocalSessionReadySignal } from '../utils/session-ready-local-signal.js';

/** SessionStart callback. Claude draws its composer after the hook exits. */
export async function runSessionReady(): Promise<void> {
  // 排空 stdin：Claude 把 SessionStart payload 写到这里。取 source 和原生 session_id，
  // 并消费剩余输入，避免 Claude 端写满管道阻塞。Best effort.
  let payloadText = '';
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    payloadText = Buffer.concat(chunks).toString('utf-8');
  } catch { /* stdin 读不到也无所谓 */ }
  let source: string | undefined;
  let nativeSessionId: string | undefined;
  try {
    const p = JSON.parse(payloadText);
    if (p && typeof p.source === 'string') source = p.source;
    if (p && typeof p.session_id === 'string') nativeSessionId = p.session_id;
  } catch { /* 非 JSON / 空 → 不带 source */ }

  // v3 workflow worker 没有 daemon 会话记录，daemon 路由会静默丢弃信号；worker
  // 为本次 spawn 注入了本地通道时直接交给它（见 utils/session-ready-local-signal.ts）。
  // 通道不可用（env 缺失/目录不私有/写失败）时退回原 daemon 路由。
  // 与 daemon 路由同构：等 worker 跑完 handler 的 ack（上限 2s，超时 fail-open），
  // 保证 Claude 在 hook 退出后才画出的提示符落在 SessionStart 边界之后。
  const localSignalId = writeLocalSessionReadySignal(process.env, source);
  if (localSignalId) {
    await waitForLocalSessionReadyAck(process.env, localSignalId, 2_000);
    return;
  }

  if (!process.env.BOTMUX_SESSION_ID || !process.env.BOTMUX_LARK_APP_ID) return;
  const { postSessionScopedSignal } = await import('../core/session-scoped-signal.js');
  await postSessionScopedSignal('/api/session-ready', { source, nativeSessionId });
}

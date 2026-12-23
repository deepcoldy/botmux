import { findOnlineDaemon, resolveDaemonIpcPort } from '../utils/daemon-discovery.js';
import { fetchDaemonIpc, loadDaemonIpcSecret } from './daemon-ipc-auth.js';
import { resolveBotmuxDataDir } from './data-dir.js';
import { loopbackFetch } from './loopback-fetch.js';
import { readManagedOriginCapability } from './managed-origin-capability.js';
import { resolveSessionContext } from './session-marker.js';

/** Session-scoped lifecycle signals share host HMAC and isolated capability
 * routing. The port identifies a loopback endpoint and carries no authority. */
export async function postSessionScopedSignal(
  route: string,
  payload: Record<string, unknown>,
  opts?: {
    /** Frozen-at-the-event origin (turn-idle v2): transport it verbatim instead
     *  of resolving the live marker here — the marker may already name the NEXT
     *  dispatch by the time this child runs (see utils/turn-idle-report.ts). */
    frozenOrigin?: { turnId: string; dispatchAttempt?: number; capability?: string };
  },
): Promise<boolean> {
  const sessionId = process.env.BOTMUX_SESSION_ID;
  const larkAppId = process.env.BOTMUX_LARK_APP_ID;
  if (!sessionId || !larkAppId) return false;
  try {
    let discoveredPort: number | undefined;
    try { discoveredPort = findOnlineDaemon(larkAppId, resolveBotmuxDataDir())?.ipcPort; } catch { /* masked/unreadable registry */ }
    const ipcPort = resolveDaemonIpcPort(
      discoveredPort,
      process.env.BOTMUX_DAEMON_IPC_PORT,
    );
    if (!ipcPort) return false;
    const relayDir = process.env.BOTMUX_SEND_RELAY;
    const frozenOrigin = opts?.frozenOrigin;
    const originCapability = frozenOrigin?.capability
      ?? readManagedOriginCapability(
        resolveBotmuxDataDir(),
        sessionId,
        relayDir,
        process.env.BOTMUX_ORIGIN_CHANNEL_ID,
      )?.capability;
    // Frozen origins never consult the live marker nor its env fallback: the
    // report must name the turn that was in flight AT THE EVENT, not whatever
    // this child can read after the fact.
    const liveOrigin = frozenOrigin ? undefined : resolveSessionContext(resolveBotmuxDataDir(), sessionId);
    const envAttempt = Number(process.env.BOTMUX_DISPATCH_ATTEMPT);
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        originCapability,
        originTurnId: frozenOrigin
          ? frozenOrigin.turnId
          : (liveOrigin?.turnId ?? process.env.BOTMUX_TURN_ID),
        originDispatchAttempt: frozenOrigin
          ? frozenOrigin.dispatchAttempt
          : (liveOrigin?.dispatchAttempt
            ?? (Number.isSafeInteger(envAttempt) && envAttempt > 0 ? envAttempt : undefined)),
        ...payload,
        runtimeBindingId: process.env.BOTMUX_RUNTIME_BINDING_ID,
      }),
    } satisfies RequestInit;
    let hostSecret: string | undefined;
    if (!relayDir) {
      try { hostSecret = loadDaemonIpcSecret(); } catch { /* Seatbelt/read-isolated CLI */ }
    }
    const res = hostSecret
      ? await fetchDaemonIpc(ipcPort, route, init, hostSecret)
      : await loopbackFetch(`http://127.0.0.1:${ipcPort}${route}`, init);
    return res.ok;
  } catch { /* daemon 不可达 → 放弃，worker 走超时兜底 */ }
  return false;
}

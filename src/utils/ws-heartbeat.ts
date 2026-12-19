import type { WebSocket } from 'ws';

export const WS_HEARTBEAT_INTERVAL_MS = 60_000;

export interface WsHeartbeat {
  /** Track a server-side socket until it closes. */
  watch(ws: WebSocket): void;
  stop(): void;
}

/**
 * Reap server-side sockets whose peer vanished without a FIN (phone asleep,
 * network dropped). Bun <=1.4.3 did this implicitly: its ws server pinged at
 * ~104s and closed a silent peer at 120s. Bun 1.4.4's rewritten ws port, like
 * npm ws, has no idle timeout at all, so such a socket stays registered forever
 * and keeps whatever it pins (a tmux attach PTY, a host PTY, a web-terminal
 * gate) alive with it.
 *
 * Every interval each watched socket is pinged; one that sent nothing back
 * (pong or message) during the previous interval is terminate()d, which fires
 * its own 'close' handlers. A dead peer is therefore reaped within one to two
 * intervals.
 */
export function startWsHeartbeat(intervalMs = WS_HEARTBEAT_INTERVAL_MS): WsHeartbeat {
  const watched = new Map<WebSocket, { heard: boolean; detach: () => void }>();
  let stopped = false;

  const detach = (ws: WebSocket): void => {
    const entry = watched.get(ws);
    if (!entry) return;
    watched.delete(ws);
    entry.detach();
  };

  const timer = setInterval(() => {
    for (const [ws, entry] of watched) {
      if (!entry.heard) {
        detach(ws);
        try { ws.terminate(); } catch { /* already gone */ }
        continue;
      }
      entry.heard = false;
      try { ws.ping(); } catch { /* closing */ }
    }
  }, intervalMs);
  timer.unref?.();
  return {
    watch(ws) {
      if (stopped) return;
      const existing = watched.get(ws);
      if (existing) {
        existing.heard = true;
        return;
      }
      const markHeard = () => {
        const current = watched.get(ws);
        if (current) current.heard = true;
      };
      const onClose = () => detach(ws);
      watched.set(ws, {
        heard: true,
        detach: () => {
          ws.off('pong', markHeard);
          ws.off('message', markHeard);
          ws.off('close', onClose);
        },
      });
      ws.on('pong', markHeard);
      ws.on('message', markHeard);
      ws.once('close', onClose);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      for (const ws of [...watched.keys()]) detach(ws);
    },
  };
}

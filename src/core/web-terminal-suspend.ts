import type { WebSocketServer } from 'ws';

const TERMINAL_SUSPENDED_CLOSE_CODE = 4010;

// Embedded in the worker's terminal page, which cannot import this module.
export const WEB_TERMINAL_RECONNECT_SOURCE = `(function (code, connect) {
  if (code !== ${TERMINAL_SUSPENDED_CLOSE_CODE}) setTimeout(connect, 2000);
})`;

export function closeSuspendedTerminal(server: WebSocketServer): Promise<void> {
  return new Promise(resolve => {
    // A stalled viewer must not keep the worker alive waiting for a close reply.
    const timeout = setTimeout(resolve, 250);
    for (const client of server.clients) client.close(TERMINAL_SUSPENDED_CLOSE_CODE, 'session suspended');
    server.close(() => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

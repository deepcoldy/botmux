import { once } from 'node:events';
import type { WebSocketServer } from 'ws';
import { expect, it, vi } from 'vitest';
import { closeSuspendedTerminal, WEB_TERMINAL_RECONNECT_SOURCE } from '../src/core/web-terminal-suspend.js';
import type { DaemonToWorker } from '../src/types.js';
import { openViewSocket, startReadOnlyScrollWorker } from './helpers/worker-terminal-scroll-harness.js';

it('sends the suspension close code to an attached read-only terminal before the worker exits', async () => {
  const session = await startReadOnlyScrollWorker();
  const socket = await openViewSocket(session);
  const wait = { signal: AbortSignal.timeout(5_000) };
  const suspended = Promise.all([once(socket, 'close', wait), once(session.child, 'exit', wait)]);
  session.child.send({ type: 'suspend' } satisfies DaemonToWorker);
  const [[closeCode], [exitCode]] = await suspended;
  expect(closeCode).toBe(4010);
  expect(exitCode).toBe(0);
}, 60_000);

it('retries ordinary disconnects but leaves a suspended terminal parked', () => {
  const schedule = vi.fn();
  const connect = vi.fn();
  const onClose = new Function('setTimeout', `return ${WEB_TERMINAL_RECONNECT_SOURCE}`)(schedule);
  onClose(4010, connect);
  expect(schedule).not.toHaveBeenCalled();
  onClose(1006, connect);
  expect(schedule).toHaveBeenCalledTimes(1);
  schedule.mock.calls[0][0]();
  expect(connect).toHaveBeenCalledOnce();
});

it('notifies the remaining viewers even if a client and the server are already closing', async () => {
  const alreadyClosed = () => { throw new Error('already closed'); };
  const close = vi.fn();
  const server = {
    clients: new Set([{ close: alreadyClosed }, { close }]),
    close: alreadyClosed,
  };
  await closeSuspendedTerminal(server as unknown as WebSocketServer);
  expect(close).toHaveBeenCalledWith(4010, expect.any(String));
});

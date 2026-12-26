import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { WebSocketServer } from 'ws';
import { expect, it, vi } from 'vitest';
import { closeSuspendedTerminal, WEB_TERMINAL_RECONNECT_SOURCE } from '../src/core/web-terminal-suspend.js';
import { startTerminalProxy } from '../src/core/terminal-proxy.js';
import type { DaemonToWorker } from '../src/types.js';
import { openViewSocket, startReadOnlyScrollWorker } from './helpers/worker-terminal-scroll-harness.js';
import { WebSocket } from './helpers/node-ws.js';

it('sends the suspension close code to an attached read-only terminal before the worker exits', async () => {
  const session = await startReadOnlyScrollWorker();
  const socket = await openViewSocket(session);
  const schedule = vi.fn();
  const onClose = new Function('setTimeout', `return ${WEB_TERMINAL_RECONNECT_SOURCE}`)(schedule);
  socket.once('close', code => onClose(code, vi.fn()));
  const wait = { signal: AbortSignal.timeout(5_000) };
  const suspended = Promise.all([once(socket, 'close', wait), once(session.child, 'exit', wait)]);
  session.child.send({ type: 'suspend' } satisfies DaemonToWorker);
  const [[closeCode], [exitCode]] = await suspended;
  expect(closeCode).toBe(4010);
  expect(exitCode).toBe(0);
  expect(schedule).not.toHaveBeenCalled();
}, 60_000);

it('retries the original card URL across a replacement worker and a temporary 503', async () => {
  const id = randomUUID();
  const first = await startReadOnlyScrollWorker('opencode', id);
  let port: number | undefined = first.ready.port;
  const wake = vi.fn(async () => undefined);
  const proxy = await startTerminalProxy({
    port: 0, host: '127.0.0.1', resolvePort: () => port,
    authorizeWake: () => 'suspended', ensureWorkerPort: wake,
  });
  const url = `ws://127.0.0.1:${proxy.port}/s/${id}/?viewToken=${first.ready.cardViewToken}`;
  const events = new EventEmitter();
  let viewer: InstanceType<typeof WebSocket> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const onClose = new Function('setTimeout', `return ${WEB_TERMINAL_RECONNECT_SOURCE}`)(
    (callback: () => void, delay: number) => { retryTimer = setTimeout(callback, delay); },
  );
  function connect() {
    const socket = new WebSocket(url, { handshakeTimeout: 5_000 });
    viewer = socket;
    let handshakeError: Error | undefined;
    socket.once('error', error => { handshakeError = error; });
    socket.once('open', () => events.emit('connected'));
    socket.once('close', code => {
      if (handshakeError) events.emit('refused', handshakeError, code);
      if (!stopped) onClose(code, connect);
    });
    return socket;
  }

  try {
    const socket = connect();
    await once(socket, 'open');
    port = undefined;
    const retired = once(socket, 'close');
    const exited = once(first.child, 'exit');
    first.child.send({ type: 'suspend', willReplace: true } satisfies DaemonToWorker);
    const [code] = await retired;
    expect(code).toBe(1001);
    const [[refused, failedCode], [exit]] = await Promise.all([
      once(events, 'refused', { signal: AbortSignal.timeout(10_000) }), exited,
    ]);
    expect(refused.message).toMatch(/503/);
    expect(failedCode).toBe(1006);
    expect(exit).toBe(0);

    const next = await startReadOnlyScrollWorker('opencode', id);
    port = next.ready.port;
    await once(events, 'connected', { signal: AbortSignal.timeout(10_000) });
    expect(wake).not.toHaveBeenCalled();
  } finally {
    stopped = true;
    clearTimeout(retryTimer);
    viewer?.terminate();
    await proxy.close();
  }
}, 60_000);

it('retries ordinary disconnects but leaves a suspended terminal parked', () => {
  const schedule = vi.fn();
  const connect = vi.fn();
  const onClose = new Function('setTimeout', `return ${WEB_TERMINAL_RECONNECT_SOURCE}`)(schedule);
  onClose(4010, connect);
  expect(schedule).not.toHaveBeenCalled();
  onClose(1006, connect);
  expect(schedule).toHaveBeenCalledTimes(1);
  expect(schedule).toHaveBeenCalledWith(connect, 2_000);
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

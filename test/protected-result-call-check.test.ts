import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { assertProtectedDeliveryCallCurrent } from '../src/services/protected-result-call-check.js';
import { loadWorkerMessageHandler } from './helpers/worker-function-harness.js';

afterEach(() => vi.useRealTimers());

it('checks the exact pending call in the worker, without accepting a foreground or unrelated reply', async () => {
  const worker = Object.assign(new EventEmitter(), { connected: true, killed: false, send: vi.fn() });
  const assertCurrent = vi.fn();
  const handler = loadWorkerMessageHandler('plugin_result_delivery_check', {
    pendingPluginResultDeliveries: new Map([['original', { assertCurrent }]]),
    send: (message: unknown) => worker.emit('message', message),
  });
  worker.send.mockImplementation(message => { void handler(message); });
  await expect(assertProtectedDeliveryCallCurrent(worker as unknown as ChildProcess, 'original')).resolves.toBeUndefined();
  expect(assertCurrent).toHaveBeenCalledTimes(1);
  await expect(assertProtectedDeliveryCallCurrent(worker as unknown as ChildProcess, 'foreground')).rejects.toThrow('stale_authority');
  assertCurrent.mockImplementation(() => { throw new Error('cancelled original'); });
  await expect(assertProtectedDeliveryCallCurrent(worker as unknown as ChildProcess, 'original')).rejects.toThrow('stale_authority');
  expect(worker.listenerCount('message')).toBe(0);
  expect(worker.listenerCount('exit')).toBe(0);
});

it.each(['exit', 'timeout'] as const)('fails closed on worker %s and ignores an unrelated request id', async reason => {
  vi.useFakeTimers();
  const worker = Object.assign(new EventEmitter(), { connected: true, killed: false, send: vi.fn() });
  const pending = assertProtectedDeliveryCallCurrent(worker as unknown as ChildProcess, 'original').then(() => true, () => false);
  worker.emit('message', { type: 'plugin_result_delivery_check_result', requestId: 'unrelated', current: true });
  expect(worker.listenerCount('message')).toBe(1);
  if (reason === 'exit') worker.emit('exit'); else await vi.runAllTimersAsync();
  expect(await pending).toBe(false);
  expect(worker.listenerCount('message')).toBe(0);
  expect(worker.listenerCount('exit')).toBe(0);
});

it('correlates simultaneous write checks independently', async () => {
  const worker = Object.assign(new EventEmitter(), { connected: true, killed: false, send: vi.fn() });
  const first = assertProtectedDeliveryCallCurrent(worker as unknown as ChildProcess, 'first').then(() => true, () => false);
  const second = assertProtectedDeliveryCallCurrent(worker as unknown as ChildProcess, 'second').then(() => true, () => false);
  const [a, b] = worker.send.mock.calls.map(args => args[0]);
  worker.emit('message', { type: 'plugin_result_delivery_check_result', requestId: b.requestId, current: true });
  expect(await second).toBe(true);
  expect(worker.listenerCount('message')).toBe(1);
  worker.emit('message', { type: 'plugin_result_delivery_check_result', requestId: a.requestId, current: false });
  expect(await first).toBe(false);
  expect(worker.listenerCount('message')).toBe(0);
});

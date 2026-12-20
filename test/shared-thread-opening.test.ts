import { describe, expect, it, vi } from 'vitest';
import { SharedThreadClient, openSharedThread, isUnsupportedAppServerMethodError } from '../src/core/shared-thread-opening.js';
import { WebSocketServer } from 'ws';
import { once } from 'node:events';
import type { Session } from '../src/types.js';

function fixture() {
  let session = { status: 'active', cliId: 'codex', sharedThreadOpening: {
    endpoint: 'unix:///tmp/shared.sock', cwd: '/tmp/project', title: 'New topic',
  } } as Session;
  const calls: string[] = [];
  const mutate = <T>(change: (row: Session) => T): T => {
    const copy = structuredClone(session);
    const result = change(copy);
    session = copy;
    return result;
  };
  const remote = { async request(method: string): Promise<any> {
    calls.push(method);
    return { thread: { id: 'native-thread' } };
  } };
  return { mutate, remote, calls, row: () => session, run: () => openSharedThread(mutate, remote) };
}

describe('new shared thread binding', () => {
  it('captures creation defaults before a concurrent configuration change', async () => {
    const f = fixture();
    const defaults = { model: 'provider-a/model-a', reasoningEffort: 'medium' as const };
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const request = vi.fn(async (method: string, params: unknown) => {
      if (method === 'thread/start') await pending;
      return { thread: { id: 'native-thread', name: 'New topic' } };
    });
    const opening = openSharedThread(f.mutate, { request }, defaults);
    expect(request).toHaveBeenCalledWith('thread/start', {
      cwd: '/tmp/project', ephemeral: false, model: 'provider-a/model-a',
      config: { model_reasoning_effort: 'medium' },
    });
    f.row().model = 'provider-b/model-b';
    f.row().reasoningEffort = 'high';
    release();
    await opening;
    await openSharedThread(f.mutate, { request }, { model: 'provider-b/model-b', reasoningEffort: 'high' });
    expect(request.mock.calls.filter(([method]) => method === 'thread/start')).toHaveLength(1);
    expect(f.row().cliSessionId).toBe('native-thread');
  });

  it('uses effective launch settings instead of stale session metadata', async () => {
    const f = fixture();
    f.row().model = 'stale-recorded-model';
    f.row().reasoningEffort = 'low';
    const request = vi.fn(f.remote.request);
    await openSharedThread(f.mutate, { request }, { model: 'effective-model', reasoningEffort: 'high' });
    expect(request).toHaveBeenCalledWith('thread/start', {
      cwd: '/tmp/project', ephemeral: false, model: 'effective-model',
      config: { model_reasoning_effort: 'high' },
    });
  });

  it('inherits server defaults when the launch resolver omits recorded values', async () => {
    const f = fixture();
    f.row().model = 'stale-recorded-model';
    f.row().reasoningEffort = 'high';
    const request = vi.fn(f.remote.request);
    await openSharedThread(f.mutate, { request }, {});
    expect(request).toHaveBeenCalledWith('thread/start', { cwd: '/tmp/project', ephemeral: false });
  });

  it.each([
    { model: 'provider-a/model-a', reasoningEffort: 'medium', expected: {
      model: 'provider-a/model-a', config: { model_reasoning_effort: 'medium' },
    } },
    { model: 'provider-b/model-b', reasoningEffort: undefined, expected: { model: 'provider-b/model-b' } },
    { model: undefined, reasoningEffort: 'high', expected: { config: { model_reasoning_effort: 'high' } } },
    { model: undefined, reasoningEffort: undefined, expected: {} },
  ] as const)('applies only configured defaults when creating a thread: $model / $reasoningEffort', async defaults => {
    const f = fixture();
    f.row().model = defaults.model;
    f.row().reasoningEffort = defaults.reasoningEffort;
    const request = vi.fn(f.remote.request);
    await openSharedThread(f.mutate, { request });
    expect(request).toHaveBeenCalledWith('thread/start', {
      cwd: '/tmp/project', ephemeral: false, ...defaults.expected,
    });
  });

  it('keeps the selected defaults on an existing thread after session settings change', async () => {
    const f = fixture();
    f.row().model = 'provider-a/model-a';
    f.row().reasoningEffort = 'medium';
    const request = vi.fn(f.remote.request);
    await openSharedThread(f.mutate, { request });
    f.row().model = 'provider-b/model-b';
    f.row().reasoningEffort = 'high';
    await openSharedThread(f.mutate, { request });
    expect(request.mock.calls.filter(([method]) => method === 'thread/start')).toHaveLength(1);
    expect(request.mock.calls.every(([method]) => !['thread/resume', 'turn/start'].includes(method))).toBe(true);
  });

  it('forks the source on the shared server and retains the child receipt for retries', async () => {
    const f = fixture();
    f.row().model = 'different-from-source';
    f.row().reasoningEffort = 'high';
    f.row().sharedThreadOpening!.sourceThreadId = 'source-thread';
    f.row().sharedThreadOpening!.sourceLastTurnId = 'settled-turn';
    const request = vi.fn(async (method: string, params: any) => {
      if (method === 'thread/fork') {
        expect(params).toEqual({ threadId: 'source-thread', lastTurnId: 'settled-turn', ephemeral: false });
        return { thread: { id: 'child-thread' } };
      }
      return { thread: { id: 'child-thread', name: 'Inherited title' } };
    });
    await openSharedThread(f.mutate, { request });
    await openSharedThread(f.mutate, { request });
    expect(request.mock.calls.filter(([method]) => method === 'thread/fork')).toHaveLength(1);
    expect(request.mock.calls.some(([method]) => method === 'thread/start')).toBe(false);
    expect(request).toHaveBeenCalledWith('thread/name/set', { threadId: 'child-thread', name: 'New topic' });
    expect(f.row().cliSessionId).toBe('child-thread');
  });

  it('rejects a fork receipt that points back at the source', async () => {
    const f = fixture();
    f.row().sharedThreadOpening!.sourceThreadId = 'native-thread';
    await expect(f.run()).rejects.toThrow('Invalid shared thread creation receipt');
    expect(f.row().cliSessionId).toBeUndefined();
    await expect(f.run()).rejects.toThrow('result unknown');
  });

  it('does not bind a receipt after the requested history boundary changes', async () => {
    const f = fixture();
    f.row().sharedThreadOpening!.sourceThreadId = 'source-thread';
    f.row().sharedThreadOpening!.sourceLastTurnId = 'turn-one';
    f.remote.request = async () => {
      f.row().sharedThreadOpening!.sourceLastTurnId = 'turn-two';
      return { thread: { id: 'child-thread' } };
    };
    await expect(f.run()).rejects.toThrow('opening changed');
    expect(f.row().cliSessionId).toBeUndefined();
  });

  it('creates and binds without sending a turn', async () => {
    const f = fixture();
    await f.run();
    expect(f.calls).toEqual(['thread/start', 'thread/read', 'thread/name/set']);
    expect(f.row()).toMatchObject({ cliSessionId: 'native-thread', existingAppServerEndpoint: 'unix:///tmp/shared.sock' });
    await f.run();
    expect(f.calls.filter(method => method === 'thread/start')).toHaveLength(1);
  });

  it('resets an explicit serviceTier so the remote worker can attach', async () => {
    const f = fixture();
    f.row().serviceTier = 'priority';
    await f.run();
    expect(f.row().serviceTier).toBe('inherit');
    // The already-bound idempotent re-entry must keep the reset as well.
    f.row().serviceTier = 'priority';
    await f.run();
    expect(f.row().serviceTier).toBe('inherit');
  });

  it('retries preparation after a crash with the already persisted ID', async () => {
    const f = fixture();
    f.row().model = 'provider-a/model-a';
    f.row().reasoningEffort = 'medium';
    f.remote.request = async method => {
      if (method === 'thread/read') throw new Error('disconnected');
      return { thread: { id: 'native-thread' } };
    };
    await expect(f.run()).rejects.toThrow('disconnected');
    expect(f.row().sharedThreadOpening).toMatchObject({ phase: 'created', threadId: 'native-thread' });
    f.row().model = 'provider-b/model-b';
    f.row().reasoningEffort = 'high';
    f.remote.request = async method => {
      expect(method).not.toBe('thread/start');
      return { thread: { id: 'native-thread' } };
    };
    await f.run();
    expect(f.row().cliSessionId).toBe('native-thread');
  });

  it('retains a received ID when the worker generation changes', async () => {
    const f = fixture();
    f.remote.request = async () => {
      f.row().workerGeneration = 2;
      return { thread: { id: 'native-thread' } };
    };
    await f.run();
    expect(f.row().sharedThreadOpening?.threadId).toBe('native-thread');
  });

  it('does not recreate when the creation reply was lost', async () => {
    const f = fixture();
    f.remote.request = async () => { throw new Error('lost reply'); };
    await expect(f.run()).rejects.toThrow('lost reply');
    await expect(f.run()).rejects.toThrow('result unknown');
  });

  it('does not create in the old directory if the route changed while connecting', async () => {
    const f = fixture();
    f.row().projectRouteRevision = 3;
    await expect(f.run()).rejects.toThrow('route changed');
    expect(f.calls).toEqual([]);
  });

  it('persists identity but refuses binding after close', async () => {
    const f = fixture();
    f.remote.request = async () => {
      f.row().status = 'closed';
      return { thread: { id: 'native-thread' } };
    };
    await expect(f.run()).rejects.toThrow('changed before binding');
    expect(f.row().sharedThreadOpening?.threadId).toBe('native-thread');
    expect(f.row().cliSessionId).toBeUndefined();
  });

  it('retains the receipt but does not bind after a route change', async () => {
    const f = fixture();
    f.remote.request = async () => {
      f.row().projectRouteRevision = 3;
      return { thread: { id: 'native-thread' } };
    };
    await expect(f.run()).rejects.toThrow('changed before binding');
    expect(f.row().sharedThreadOpening?.threadId).toBe('native-thread');
    expect(f.row().cliSessionId).toBeUndefined();
    await expect(f.run()).rejects.toThrow('route changed');
  });

  it('does not publish a half binding if the transaction fails', async () => {
    const f = fixture();
    await expect(openSharedThread(change => f.mutate(row => {
      const result = change(row);
      if (row.cliSessionId) throw new Error('disk full');
      return result;
    }), f.remote)).rejects.toThrow('disk full');
    expect(f.row().sharedThreadOpening?.threadId).toBe('native-thread');
    expect(f.row().cliSessionId).toBeUndefined();
    await f.run();
    expect(f.calls.filter(method => method === 'thread/start')).toHaveLength(1);
  });
});

it('rejects an outstanding request when the shared WebSocket disconnects', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address() as { port: number };
  server.on('connection', socket => socket.on('message', data => {
    const request = JSON.parse(String(data));
    if (request.method === 'initialize') socket.send(JSON.stringify({ id: request.id, result: {} }));
    if (request.method === 'thread/start') socket.close();
  }));
  const client = new SharedThreadClient(`ws://127.0.0.1:${address.port}`);
  try {
    await client.initialize();
    await expect(client.request('thread/start', {})).rejects.toThrow('disconnected');
  } finally {
    client.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('uses JSON-RPC 2.0 for requests, notifications and bootstrap error responses', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address() as { port: number };
  const received: any[] = [];
  let pendingRead: any;
  server.on('connection', socket => socket.on('message', data => {
    const message = JSON.parse(String(data));
    received.push(message);
    if (message.method === 'initialize') {
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }));
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: 90, method: 'unsupported/server-request' }));
    }
    const answerRead = (request: any) => socket.send(JSON.stringify({
      jsonrpc: '2.0', id: request.id, result: { thread: { id: 'native-thread' } },
    }));
    if (message.id === 90 && message.error && pendingRead) answerRead(pendingRead);
    if (message.method === 'thread/read') {
      if (received.some(item => item.id === 90 && item.error)) answerRead(message);
      else pendingRead = message;
    }
  }));
  const client = new SharedThreadClient(`ws://127.0.0.1:${address.port}`);
  try {
    await client.initialize();
    await client.request('thread/read', { threadId: 'native-thread' });
    expect(received).toHaveLength(4);
    expect(received.every(message => message.jsonrpc === '2.0')).toBe(true);
    expect(received).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: 'initialize' }),
      expect.objectContaining({ method: 'initialized' }),
      expect.objectContaining({ method: 'thread/read' }),
      expect.objectContaining({ id: 90, error: expect.objectContaining({ code: -32601 }) }),
    ]));
  } finally {
    client.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

describe('isUnsupportedAppServerMethodError', () => {
  const method = 'thread/turns/list';
  const withCode = (code: number | undefined, message: string) =>
    Object.assign(new Error(message), code === undefined ? {} : { code });

  it('recognizes the standard JSON-RPC method-not-found code', () => {
    expect(isUnsupportedAppServerMethodError(withCode(-32601, 'Method not found'), method)).toBe(true);
  });

  it('recognizes Codex decoder unknown-variant rejection (-32600)', () => {
    const mapped = withCode(-32600, 'thread/turns/list: Invalid request: unknown variant `thread/turns/list`, expected one of `initialize`');
    expect(isUnsupportedAppServerMethodError(mapped, method)).toBe(true);
  });

  it('does not treat an unknown parameter enum as a missing method', () => {
    const mapped = withCode(-32600, 'thread/turns/list: Invalid request: unknown variant `definitelyUnknown`, expected one of `notLoaded`, `summary`, `full`');
    expect(isUnsupportedAppServerMethodError(mapped, method)).toBe(false);
  });

  it('does not treat an arbitrary -32600 invalid-request error as a missing method', () => {
    expect(isUnsupportedAppServerMethodError(withCode(-32600, 'Invalid request: missing field `threadId`'), method)).toBe(false);
  });

  it('does not treat non-RPC / transport errors as unsupported methods', () => {
    expect(isUnsupportedAppServerMethodError(new Error('Shared server disconnected'), method)).toBe(false);
    expect(isUnsupportedAppServerMethodError(withCode(-32603, 'Internal error'), method)).toBe(false);
    expect(isUnsupportedAppServerMethodError(null, method)).toBe(false);
    expect(isUnsupportedAppServerMethodError(undefined, method)).toBe(false);
  });
});

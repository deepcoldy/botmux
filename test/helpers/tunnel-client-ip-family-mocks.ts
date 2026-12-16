import { vi } from 'vitest';

const fakeStream = () => {
  const stream = {
    on: vi.fn(),
    pipe: vi.fn(),
    destroy: vi.fn(),
    setNoDelay: vi.fn(),
    // The bridge writes to the TCP socket directly and manages backpressure
    // itself (no createWebSocketStream / pipe — it throws on Bun). `write`
    // returns true = "kernel buffer took it", so no pause is needed by default.
    write: vi.fn(() => true),
    pause: vi.fn(),
    resume: vi.fn(),
  };
  stream.on.mockReturnValue(stream);
  stream.pipe.mockReturnValue(stream);
  stream.setNoDelay.mockReturnValue(stream);
  return stream;
};

export class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  url: string;
  opts: { family?: number };
  private listeners = new Map<string, Array<(...a: unknown[]) => void>>();

  constructor(url: string, opts: { family?: number }) {
    this.url = url;
    this.opts = opts || {};
    FakeWebSocket.instances.push(this);
  }

  on(ev: string, fn: (...a: unknown[]) => void): this {
    const arr = this.listeners.get(ev) || [];
    arr.push(fn);
    this.listeners.set(ev, arr);
    return this;
  }

  emit(ev: string, ...args: unknown[]): void {
    for (const fn of [...(this.listeners.get(ev) || [])]) fn(...args);
  }

  send = vi.fn();
  close(): void {}
  terminate = vi.fn();
  // The bridge manages backpressure itself (it no longer uses
  // createWebSocketStream, which throws on Bun), so the fake has to answer the
  // flow-control surface the real ws exposes.
  pause = vi.fn();
  resume = vi.fn();
  bufferedAmount = 0;
}

// Still exported by the mock because the real `ws` exports it — but the
// bridge must never CALL it (throws "Not supported yet in Bun"). Left here
// so a regression that reintroduces the call is visible as a call on this spy
// rather than an undefined-import crash that obscures the cause.
export const createWebSocketStream = vi.fn(() => fakeStream());
export const netConnect = vi.fn(() => fakeStream());
export const applyClientDefaults = vi.fn();
export const setPlatformTeams = vi.fn();
export const removePlatformBinding = vi.fn();

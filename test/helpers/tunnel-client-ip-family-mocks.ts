import { vi } from 'vitest';

const fakeStream = () => {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const stream: Record<string, unknown> = {
    on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      const arr = listeners.get(event) ?? [];
      arr.push(fn);
      listeners.set(event, arr);
      return stream;
    }),
    emit(event: string, ...args: unknown[]) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
      return true;
    },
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
  stream.pipe = stream.pipe as ReturnType<typeof vi.fn>;
  (stream.pipe as ReturnType<typeof vi.fn>).mockReturnValue(stream);
  (stream.setNoDelay as ReturnType<typeof vi.fn>).mockReturnValue(stream);
  return stream as unknown as {
    on: ReturnType<typeof vi.fn>;
    emit: (event: string, ...args: unknown[]) => boolean;
    pipe: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    setNoDelay: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
    pause: ReturnType<typeof vi.fn>;
    resume: ReturnType<typeof vi.fn>;
  };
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
export const setPlatformSubdomainSeparator = vi.fn();

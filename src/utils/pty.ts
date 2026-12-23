import { constants as osConstants } from 'node:os';
import { StringDecoder } from 'node:string_decoder';

export interface IDisposable { dispose(): void }
export interface IPtyExitEvent { exitCode: number; signal: number }

/**
 * The small Bun.Terminal compatibility surface Botmux uses for local attach clients.
 * not a dependency: Bun.Terminal supplies the process and pseudo-terminal.
 */
export interface IPty {
  readonly pid: number;
  write(data: string | Uint8Array): void;
  /** Write, then run cb after Bun reports the bytes flushed to the PTY. */
  writeAndDrain?(data: string | Uint8Array, cb: () => void): void;
  resize(cols: number, rows: number): void;
  kill(signal?: NodeJS.Signals | number): void;
  /** Stop delivering output until resume(); bytes are retained in order. */
  pause(): void;
  resume(): void;
  onData(cb: (data: any) => void): IDisposable;
  onExit(cb: (event: IPtyExitEvent) => void): IDisposable;
}

export interface PtySpawnOptions {
  name?: string;
  cols?: number;
  rows?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** null preserves raw bytes; utf8 (the default) uses a streaming decoder. */
  encoding?: BufferEncoding | null;
}

interface BunTerminalLike {
  readonly closed: boolean;
  write(data: string | Uint8Array): number;
  resize(cols: number, rows: number): void;
  close(): void;
}

interface BunSubprocessLike {
  readonly pid: number;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly exited: Promise<number>;
  readonly terminal?: BunTerminalLike;
  kill(signal?: NodeJS.Signals | number): void;
}

/** Bun.Terminal is event-driven; the old nudgeRead polling hint is now a no-op. */
export function nudgeRead(_terminal: IPty): void { /* Bun native terminal needs no read nudge. */ }

function signalNumber(signal: NodeJS.Signals | null): number {
  return signal ? (osConstants.signals[signal] ?? 0) : 0;
}

/**
 * Spawn an interactive process on Bun's native terminal. No native .node addon
 * is loaded. Node callers get an explicit runtime error rather than a fallback
 * dependency; production daemon/dashboard/worker entrypoints all run under Bun.
 */
export function spawn(file: string, args: string[], options: PtySpawnOptions): IPty {
  const bun = (globalThis as unknown as { Bun?: { spawn?: unknown } }).Bun;
  if (!process.versions.bun || typeof bun?.spawn !== 'function') {
    throw new Error('botmux 的本地终端后端需要 Bun.Terminal；请使用 Bun 运行该入口（纯 Node.js 不再提供 PTY 实现）');
  }
  if (options.encoding !== undefined && options.encoding !== null
    && !/^utf-?8$/i.test(options.encoding)) {
    throw new Error(`Bun.Terminal wrapper supports utf8 or encoding:null, got ${options.encoding}`);
  }

  const raw = options.encoding === null;
  const decoder = raw ? null : new StringDecoder('utf8');
  const dataCbs = new Set<(data: any) => void>();
  const exitCbs = new Set<(event: IPtyExitEvent) => void>();
  const queued: Array<string | Buffer> = [];
  let paused = false;
  let exited = false;
  let exitEvent: IPtyExitEvent | undefined;
  const drainWaiters = new Set<() => void>();
  let terminal: BunTerminalLike | undefined;
  const notifyDrain = (): void => {
    for (const cb of [...drainWaiters]) {
      drainWaiters.delete(cb);
      try { cb(); } catch { /* listener crash is isolated */ }
    }
  };

  const deliver = (chunk: string | Buffer): void => {
    for (const cb of [...dataCbs]) {
      try { cb(chunk); } catch { /* one listener must not kill terminal IO */ }
    }
  };
  const pump = (): void => {
    while (!paused && dataCbs.size > 0 && queued.length > 0) deliver(queued.shift()!);
  };
  const receive = (bytes: Uint8Array): void => {
    if (exited && terminal?.closed) return;
    if (raw) queued.push(Buffer.from(bytes));
    else {
      const text = decoder!.write(bytes);
      if (text) queued.push(text);
    }
    pump();
  };

  let proc: BunSubprocessLike;
  try {
    const spawnTerminal = (bun.spawn as unknown as (options: unknown) => BunSubprocessLike);
    proc = spawnTerminal({
      cmd: [file, ...args],
      cwd: options.cwd ?? process.cwd(),
      env: {
        ...Object.fromEntries(Object.entries(options.env ?? process.env)
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
        TERM: options.name ?? 'xterm-256color',
      },
      terminal: {
        name: options.name ?? 'xterm-256color',
        cols: options.cols ?? 80,
        rows: options.rows ?? 24,
        data(_term: BunTerminalLike, bytes: Uint8Array) { receive(bytes); },
        drain: notifyDrain,
      },
    });
  } catch (error) {
    throw new Error(`Bun.Terminal 无法启动 ${file}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  terminal = proc.terminal;
  if (!terminal) {
    try { proc.kill('SIGKILL'); } catch { /* best effort */ }
    throw new Error('Bun.Terminal 启动后没有返回 terminal 句柄');
  }

  const handle: IPty = {
    pid: proc.pid,
    write(data) {
      if (exited || terminal!.closed) throw new Error('terminal is closed');
      terminal!.write(data);
    },
    writeAndDrain(data, cb) {
      if (exited || terminal!.closed) { queueMicrotask(cb); return; }
      drainWaiters.add(cb);
      try { terminal!.write(data); }
      catch (error) {
        drainWaiters.delete(cb);
        throw error;
      }
    },
    resize(cols, rows) {
      if (!exited && !terminal!.closed) terminal!.resize(cols, rows);
    },
    kill(signal = 'SIGTERM') {
      if (!exited) proc.kill(signal);
    },
    pause() { paused = true; },
    resume() { paused = false; pump(); },
    onData(cb) {
      dataCbs.add(cb);
      pump();
      return { dispose() { dataCbs.delete(cb); } };
    },
    onExit(cb) {
      if (exitEvent) {
        const event = exitEvent;
        queueMicrotask(() => cb(event));
        return { dispose() { exitCbs.delete(cb); } };
      }
      exitCbs.add(cb);
      return { dispose() { exitCbs.delete(cb); } };
    },
  };

  // Bun delivers the final terminal bytes before resolving Subprocess.exited
  // (including when another holder keeps the PTY open). Flushing the streaming
  // decoder here therefore preserves the exit tail without a polling/drain hack.
  void proc.exited.then(code => {
    if (decoder) {
      const tail = decoder.end();
      if (tail) queued.push(tail);
    }
    exitEvent = { exitCode: code, signal: signalNumber(proc.signalCode) };
    // Process exit is the final backpressure boundary: deliver every queued byte
    // before notifying exit, even if a visible client had paused delivery.
    paused = false;
    exited = true;
    pump();
    for (const cb of [...exitCbs]) {
      try { cb(exitEvent); } catch { /* listener crash is isolated */ }
    }
    exitCbs.clear();
    notifyDrain();
    try { if (!terminal!.closed) terminal!.close(); } catch { /* already closed */ }
  }, error => {
    exitEvent = { exitCode: proc.exitCode ?? 1, signal: signalNumber(proc.signalCode) };
    exited = true;
    for (const cb of [...exitCbs]) {
      try { cb(exitEvent); } catch { /* listener crash is isolated */ }
    }
    exitCbs.clear();
    notifyDrain();
  });

  return handle;
}

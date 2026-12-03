// Run the real DSH runner and shorten only the first generation's initialize
// RPC timer. The replacement keeps all production deadlines.
import { appendFileSync } from 'node:fs';
import { JsonRpcStdioCore, type TrackOptions } from '../../src/utils/jsonrpc-stdio.js';

if (!process.argv.includes('--resume')) {
  const track = JsonRpcStdioCore.prototype.track;
  JsonRpcStdioCore.prototype.track = function <T>(
    this: JsonRpcStdioCore, id: number, method: string, options?: TrackOptions,
  ): Promise<T> {
    if (method !== 'initialize') return track.call(this, id, method, options) as Promise<T>;
    return track.call(this, id, method, {
      ...options,
      timeoutMs: 3_000,
      onTimeout(method, timeoutMs) {
        // The PTY exit tail is best-effort across test runtimes. Capture the
        // actual transport timeout as it fires, before the runner shuts down.
        appendFileSync(process.env.FAKE_DSH_LOG!, JSON.stringify({ rpcTimedOut: method }) + '\n');
        return options?.onTimeout?.(method, timeoutMs) ?? new Error(`${method} timed out`);
      },
    }) as Promise<T>;
  };
}

await import('../../src/dsh-runner.js');

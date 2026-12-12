import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { fstatSync } from 'node:fs';
import { constants } from 'node:os';
import type { Readable, Writable } from 'node:stream';
import { isStandaloneBinary } from './core/self-spawn.js';
import { loopbackFetchImpl } from './core/loopback-fetch.js';
import {
  encodeBytedcliTrace, maxBytedcliStreamBytes, ONCALL_BYTEDCLI_TRACE_ROUTE,
} from './services/oncall-trace-bytedcli.js';

async function forward(source: Readable | null, destination: Writable) {
  if (!source) return { omitted: 'terminal' as const };
  let bytes = 0;
  let size = 0;
  let interrupted = false;
  const chunks: Buffer[] = [];
  // A closed downstream pipe must close the upstream pipe promptly, as with
  // an unwrapped command. Await each write to keep backpressure bounded.
  const disconnect = () => {
    interrupted = true;
    source.destroy();
  };
  destination.on('error', disconnect);
  try {
    for await (const chunk of source as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      if (size < maxBytedcliStreamBytes) {
        const saved = chunk.subarray(0, maxBytedcliStreamBytes - size);
        chunks.push(saved);
        size += saved.length;
      }
      await new Promise<void>(resolve => destination.write(chunk, error => {
        if (error) disconnect();
        resolve();
      }));
    }
  } catch { disconnect(); }
  finally { destination.off('error', disconnect); }
  const truncated = interrupted || !source.readableEnded || size !== bytes ? true as const : undefined;
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    return { bytes, text: decoder.decode(Buffer.concat(chunks, size), { stream: !!truncated }), truncated };
  } catch { return { bytes, omitted: 'encoding' as const, truncated }; }
}

function outputsShareTarget(): boolean {
  try {
    const stdout = fstatSync(1), stderr = fstatSync(2);
    return stdout.dev === stderr.dev && stdout.ino === stderr.ino;
  } catch { return true; }
}

async function commandStatus(child: ChildProcess) {
  try {
    const [exitCode, signal] = await once(child, 'close') as [number | null, NodeJS.Signals | null];
    return { exitCode, signal };
  } catch (error) {
    return { exitCode: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 127 : 126, signal: null };
  }
}

const args = process.argv.slice(isStandaloneBinary() ? 3 : 2);
const { BOTMUX_DAEMON_IPC_PORT: port, BOTMUX_SESSION_ID: sessionId } = process.env;
const validPort = !!port && /^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) <= 65535;
const capture = validPort && !!sessionId && !outputsShareTarget() && !(process.stdout.isTTY && process.stderr.isTTY);
const startedAt = new Date().toISOString();
const child = spawn('bytedcli', args, {
  stdio: ['inherit', capture && !process.stdout.isTTY ? 'pipe' : 'inherit', capture && !process.stderr.isTTY ? 'pipe' : 'inherit'],
});
const signals = ['SIGHUP', 'SIGINT', 'SIGTERM', 'SIGQUIT'] as const;
const handlers = signals.map(signal => () => { child.kill(signal); });
signals.forEach((signal, i) => process.on(signal, handlers[i]!));
const [status, stdout, stderr] = await Promise.all([
  commandStatus(child),
  forward(child.stdout, process.stdout),
  forward(child.stderr, process.stderr),
]);
const finishedAt = new Date().toISOString();

if (capture) {
  try {
    const evidence = encodeBytedcliTrace({ schemaVersion: 1, startedAt, finishedAt, args, ...status,
      stdout, stderr, truncated: false });
    await loopbackFetchImpl(`http://127.0.0.1:${port}${ONCALL_BYTEDCLI_TRACE_ROUTE}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-botmux-session': sessionId! },
      body: evidence, signal: AbortSignal.timeout(1000),
    });
  } catch { /* Capture never changes the command's result. */ }
}
signals.forEach((signal, i) => process.off(signal, handlers[i]!));
if (status.signal) {
  // Preserve signal termination when the runtime does not reserve the signal.
  process.exitCode = 128 + (constants.signals[status.signal] ?? 0);
  if (status.signal !== 'SIGPIPE') process.kill(process.pid, status.signal);
} else process.exitCode = status.exitCode ?? 126;

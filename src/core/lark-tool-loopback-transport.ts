import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { applySessionOwnerEnv } from '../utils/child-env.js';
import { loopbackFetch } from './loopback-fetch.js';
import { isStandaloneBinary, resolveEntrySpawn } from './self-spawn.js';

export const LARK_TOOL_LOOPBACK_HELPER_ARGV = '--lark-tool-loopback-helper';

export interface LarkToolLoopbackRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}

export interface LarkToolLoopbackResponse {
  status: number;
  body: string;
}

export interface LarkToolLoopbackTransport {
  request(input: LarkToolLoopbackRequest): Promise<LarkToolLoopbackResponse>;
  close(): Promise<void>;
}

interface RequestMessage extends LarkToolLoopbackRequest {
  type: 'request';
  id: number;
}

type HelperMessage = {
  type: 'response-start';
  id: number;
} | {
  type: 'response';
  id: number;
  status: number;
  body: string;
} | {
  type: 'error';
  id: number;
  error: 'timeout' | 'transport';
};

// The helper owns the network deadline and reports its timeout explicitly. The
// parent watchdogs only cover a live helper that stops answering: a small
// control message has a short grace period, while a response body gets its own
// bounded transfer phase. At most one phase of each kind can run per request.
const RESPONSE_CONTROL_GRACE_MS = 5_000;
const RESPONSE_TRANSFER_TIMEOUT_MS = 30_000;

function isRequestMessage(value: unknown): value is RequestMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const message = value as Record<string, unknown>;
  return message.type === 'request' && Number.isSafeInteger(message.id) && Number(message.id) > 0
    && typeof message.url === 'string' && typeof message.method === 'string'
    && typeof message.body === 'string' && Number.isSafeInteger(message.timeoutMs) && Number(message.timeoutMs) > 0
    && !!message.headers && typeof message.headers === 'object' && !Array.isArray(message.headers)
    && Object.values(message.headers).every(value => typeof value === 'string');
}

async function execute(request: LarkToolLoopbackRequest, signal?: AbortSignal): Promise<LarkToolLoopbackResponse> {
  const response = await loopbackFetch(request.url, {
    method: request.method,
    headers: request.headers,
    body: request.body,
    signal: signal ?? AbortSignal.timeout(request.timeoutMs),
  });
  return { status: response.status, body: await response.text() };
}

/** Child entry. Every accepted socket is held by THIS ordinary exec'd process,
 * so the daemon's existing unique-holder scan can inspect it even when the
 * parent runner is non-dumpable. No PID or process-start value crosses IPC. */
export async function runLarkToolLoopbackHelper(): Promise<void> {
  if (typeof process.send !== 'function') throw new Error('lark tool helper requires IPC');
  const controllers = new Map<number, AbortController>();
  let closing = false;
  const close = (): void => {
    if (closing) return;
    closing = true;
    for (const controller of controllers.values()) controller.abort();
    controllers.clear();
    process.exit(0);
  };
  process.once('disconnect', close);
  process.on('message', (value: unknown) => {
    if (value && typeof value === 'object' && (value as { type?: unknown }).type === 'close') {
      close();
      return;
    }
    if (closing || !isRequestMessage(value)) {
      close();
      return;
    }
    const { type: _type, id, ...request } = value;
    const controller = new AbortController();
    controllers.set(id, controller);
    const timer = setTimeout(() => controller.abort(), request.timeoutMs);
    void execute(request, controller.signal).then(
      response => ({ type: 'response', id, ...response } satisfies HelperMessage),
      error => ({
        type: 'error', id,
        error: error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError') ? 'timeout' : 'transport',
      } satisfies HelperMessage),
    ).then(message => {
      clearTimeout(timer);
      controllers.delete(id);
      if (!closing && process.connected) {
        // Announce completion before serializing the potentially large body.
        // The parent then switches from the network/control phase to its
        // independent, bounded body-transfer watchdog.
        if (message.type === 'response') process.send!({ type: 'response-start', id } satisfies HelperMessage);
        process.send!(message);
      }
    }).catch(close);
  });
  // Keep the event loop alive until the parent closes the IPC channel.
  await new Promise<void>(() => {});
}

export function larkToolLoopbackHelperEnvironment(inherited: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...(inherited.PATH ? { PATH: inherited.PATH } : {}),
    ...(inherited.HOME ? { HOME: inherited.HOME } : {}),
    ...(inherited.USERPROFILE ? { USERPROFILE: inherited.USERPROFILE } : {}),
    ...(inherited.TSX_TSCONFIG_PATH ? { TSX_TSCONFIG_PATH: inherited.TSX_TSCONFIG_PATH } : {}),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
  };
  applySessionOwnerEnv(env, inherited.BOTMUX_OWNER_OPEN_ID);
  return env;
}

/** Re-enter the SAME runner shape; compiled binaries cannot execute dist paths
 * or `-e`, while source Node needs the same absolute tsx loader as the wrapper. */
export function larkToolLoopbackHelperSpawn(): { command: string; args: string[] } {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  if (isStandaloneBinary() || !moduleDir.endsWith('/src/core')) {
    return resolveEntrySpawn('lark-tool-runner', resolve(moduleDir, '..'));
  }
  const execArgs = process.execArgv.map((arg, index, args) =>
    args[index - 1] === '--import' && arg === 'tsx' ? createRequire(import.meta.url).resolve('tsx') : arg);
  return {
    command: process.execPath,
    args: [...execArgs, resolve(moduleDir, '../lark-tool-runner.ts')],
  };
}

export function spawnLarkToolLoopbackHelper(env: NodeJS.ProcessEnv = process.env): ChildProcess {
  const entry = larkToolLoopbackHelperSpawn();
  return spawn(entry.command, [...entry.args, LARK_TOOL_LOOPBACK_HELPER_ARGV], {
    cwd: process.cwd(),
    env: larkToolLoopbackHelperEnvironment(env),
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
}

function directTransport(): LarkToolLoopbackTransport {
  return {
    async request(input) { return execute(input); },
    async close() {},
  };
}

export function createLarkToolLoopbackTransport(options: {
  useHelper: boolean;
  spawnHelper?: () => ChildProcess;
}): LarkToolLoopbackTransport {
  if (!options.useHelper) return directTransport();
  const spawnChild = options.spawnHelper ?? (() => spawnLarkToolLoopbackHelper());
  let child: ChildProcess | undefined;
  let childExited = false;
  let nextId = 1;
  let closing = false;
  let closePromise: Promise<void> | undefined;
  const pending = new Map<number, {
    resolve: (response: LarkToolLoopbackResponse) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
    responseStarted: boolean;
  }>();

  const transportError = (name: 'AbortError' | 'Error'): Error => {
    const error = new Error(name === 'AbortError' ? 'The operation was aborted' : 'lark_tool_loopback_transport_failed');
    if (name === 'AbortError') error.name = name;
    return error;
  };
  const rejectAll = (error: Error): void => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };
  const onMessage = (value: unknown): void => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return failChild();
    const message = value as Partial<HelperMessage>;
    const id = message.id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) return failChild();
    const entry = pending.get(id);
    // A response may legitimately arrive after the parent's deadline expired.
    if (!entry) return;
    if (message.type === 'response-start') {
      if (entry.responseStarted) return failChild();
      entry.responseStarted = true;
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        pending.delete(id);
        entry.reject(transportError('AbortError'));
      }, RESPONSE_TRANSFER_TIMEOUT_MS);
      return;
    }
    if (message.type === 'response' && Number.isSafeInteger(message.status)
      && Number(message.status) >= 100 && Number(message.status) <= 599 && typeof message.body === 'string') {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.resolve({ status: Number(message.status), body: message.body });
      return;
    }
    if (message.type === 'error' && (message.error === 'timeout' || message.error === 'transport')) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(transportError(message.error === 'timeout' ? 'AbortError' : 'Error'));
      return;
    }
    failChild();
  };
  const onExit = (): void => {
    childExited = true;
    if (!closing) rejectAll(transportError('Error'));
  };
  const onError = (): void => {
    // Spawn failure has no later exit event to make close() observable.
    if (!child?.pid) childExited = true;
    if (!closing) rejectAll(transportError('Error'));
  };
  const failChild = (): void => {
    rejectAll(transportError('Error'));
    child?.kill('SIGKILL');
  };
  const ensureChild = (): ChildProcess => {
    if (closing) throw transportError('Error');
    if (childExited) throw transportError('Error');
    if (child) return child;
    child = spawnChild();
    child.on('message', onMessage);
    child.once('exit', onExit);
    child.once('error', onError);
    return child;
  };

  return {
    request(input): Promise<LarkToolLoopbackResponse> {
      if (closing || !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0) {
        return Promise.reject(transportError('Error'));
      }
      let target: ChildProcess;
      try { target = ensureChild(); } catch (error) { return Promise.reject(error); }
      const id = nextId++;
      if (!Number.isSafeInteger(nextId)) nextId = 1;
      return new Promise<LarkToolLoopbackResponse>((resolveRequest, rejectRequest) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectRequest(transportError('AbortError'));
        }, input.timeoutMs + RESPONSE_CONTROL_GRACE_MS);
        pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer, responseStarted: false });
        const message: RequestMessage = { type: 'request', id, ...input };
        try {
          target.send(message, error => {
            if (!error) return;
            const entry = pending.get(id);
            if (!entry) return;
            pending.delete(id);
            clearTimeout(entry.timer);
            entry.reject(transportError('Error'));
          });
        } catch {
          const entry = pending.get(id);
          if (entry) {
            pending.delete(id);
            clearTimeout(entry.timer);
            entry.reject(transportError('Error'));
          }
        }
      });
    },
    close(): Promise<void> {
      if (closePromise) return closePromise;
      closing = true;
      rejectAll(transportError('Error'));
      closePromise = new Promise(resolveClose => {
        if (!child || childExited) return resolveClose();
        const target = child;
        const timer = setTimeout(() => { target.kill('SIGKILL'); resolveClose(); }, 2_000);
        target.once('exit', () => { clearTimeout(timer); resolveClose(); });
        try { target.send({ type: 'close' }); } catch { target.kill('SIGKILL'); }
      });
      return closePromise;
    },
  };
}

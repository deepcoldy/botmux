import { randomBytes } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import {
  LOCAL_HOST_TOOLS_BINDING_FILE, LOCAL_HOST_TOOLS_SOCKET_PREFIX, RIFF_HOST_TOOLS_ROUTE,
  type RiffHostBinding, type RiffHostTools,
} from './riff-host-tools.js';

export interface LocalHostedHostToolServerOptions {
  outbox: string;
  dataDir: string;
  sessionId: string;
  appId: string;
  chatId: string;
  rootMessageId?: string;
  workingDir: string;
  initialTurnId?: string;
  env: NodeJS.ProcessEnv;
  authority: () => { turnId?: string; dispatchAttempt?: number };
  isCurrent: (turnId: string, dispatchAttempt: number | undefined) => boolean;
}

/** Per-session binding lifecycle shared by fresh spawns and warm reattach.
 * Transport wiring stays here; RiffHostTools remains the authorization,
 * argv/file-validation and durable-receipt boundary. */
export function createLocalHostedHostToolServer(tools: RiffHostTools, options: LocalHostedHostToolServerOptions) {
  // Bun closes a Unix server by unlinking its original path. A fresh name per
  // watcher generation prevents stale close() from removing a successor's socket.
  const socketPath = join(options.outbox, `${LOCAL_HOST_TOOLS_SOCKET_PREFIX}${randomBytes(6).toString('base64url')}.sock`);
  const bindingPath = join(options.outbox, LOCAL_HOST_TOOLS_BINDING_FILE);
  let serving = true;
  let boundKey: string | undefined;
  let boundToken: string | undefined;
  const refresh = () => {
    if (!serving) return;
    const authority = options.authority();
    const turnId = authority.turnId ?? options.initialTurnId;
    // Empty topics and idle restores have no active turn yet. Keep the send
    // relay/socket lifecycle independent; the existing turn-admission hooks
    // call refresh again before the first hosted host-tool invocation.
    if (!turnId) return;
    const attempt = authority.dispatchAttempt;
    const key = `${turnId}\0${attempt ?? ''}`;
    if (boundKey === key) return;
    const env: NodeJS.ProcessEnv = {
      ...options.env, BOTMUX_LARK_APP_ID: options.appId, BOTMUX_CHAT_ID: options.chatId,
      BOTMUX_ROOT_MESSAGE_ID: options.rootMessageId,
      BOTMUX_SESSION_SCOPE: options.rootMessageId?.startsWith('om_') ? 'thread' : 'chat',
    };
    delete env.BOTMUX_RIFF_HOST_BINDING;
    delete env.BOTMUX_RIFF_HOST_TOOLS;
    env.BOTMUX_LARK_HOSTED = '1';
    delete env.BOTMUX_LARK_APP_SECRET;
    const binding: RiffHostBinding = {
      ...tools.bind(`http://127.0.0.1${RIFF_HOST_TOOLS_ROUTE}`, {
        sessionId: options.sessionId, turnId, ...(attempt !== undefined ? { dispatchAttempt: attempt } : {}),
        dataDir: options.dataDir, env, workingDir: options.workingDir, surface: 'local-hosted',
        isCurrent: () => serving && options.isCurrent(turnId, attempt),
      }),
      socketPath,
    };
    atomicWriteFileSync(bindingPath, JSON.stringify(binding), { mode: 0o600, followTargetSymlink: false });
    boundKey = key;
    boundToken = binding.token;
  };
  const hostToolServer = {
    socketPath,
    handle: (req: IncomingMessage, res: ServerResponse) => {
      if (new URL(req.url ?? '/', 'http://localhost').pathname !== RIFF_HOST_TOOLS_ROUTE) {
        res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not_found"}'); return;
      }
      void tools.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end('{"error":"riff_host_unavailable"}');
      });
    },
    onClose: () => {
      serving = false;
      try {
        const current = JSON.parse(readFileSync(bindingPath, 'utf8')) as { token?: unknown };
        // A successor may already have rebound the same stable outbox path.
        // Stale cleanup must revoke only its own capability, never the new one.
        if (current.token === boundToken) unlinkSync(bindingPath);
      } catch { /* already absent or unreadable: leave successor recovery fail closed */ }
    },
  };
  return { hostToolServer, refresh };
}

import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import type { RemoteRunnerBackendState } from '../adapters/backend/remote-runner-protocol.js';
import { botInjectedEnv, buildSessionChildEnv, type EnvPolicy } from '../core/env-policy.js';
import { applySessionOwnerEnv } from '../utils/child-env.js';
import { storedSessionAnchorId } from '../core/types.js';
import type { Session } from '../types.js';

/**
 * Read-only orphan precheck.
 *
 * A full orphan proof takes the Session over, starts a Worker and a complete
 * Remote Runner, and in most cases only learns what the provider's own durable
 * state already says (the Session is dormant and resumable). Before that, the
 * provider binary can be asked once with `--orphan-precheck`: it evaluates the
 * same proof read-only and answers `not_orphan` only when that answer needs no
 * remote call. Anything else — including a timeout, a non-zero exit, unparsable
 * output or an older provider that does not know the flag — is `unknown`, and
 * the full proof runs exactly as before. A precheck can therefore only skip a
 * proof whose result is already settled; it never terminalizes anything.
 */
export const REMOTE_ORPHAN_PRECHECK_ENV = 'BOTMUX_REMOTE_ORPHAN_PRECHECK';
export const REMOTE_ORPHAN_PRECHECK_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 4096;
const DETAIL_RE = /^[a-z_]{1,64}$/;

export type RemoteOrphanPrecheckResult =
  | { verdict: 'not_orphan'; reason: 'remote_resumable' }
  | { verdict: 'unknown'; detail: string };

/** Off unless the deployment opts in (`on`): the provider must support the flag. */
export function remoteOrphanPrecheckEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[REMOTE_ORPHAN_PRECHECK_ENV]?.trim().toLowerCase() === 'on';
}

/**
 * The environment a Worker gives this Session's provider: the session child
 * env, the Session's routing identity (the provider derives its durable key
 * from it) and the bot's own env, merged in the Worker's order.
 */
export function remoteOrphanPrecheckEnv(input: {
  base: NodeJS.ProcessEnv;
  session: Session;
  botEnv?: unknown;
  envPolicy?: EnvPolicy;
}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(buildSessionChildEnv(input.base, input.envPolicy))) {
    if (typeof value === 'string') env[key] = value;
  }
  const anchor = storedSessionAnchorId(input.session);
  env.BOTMUX_SESSION_ID = input.session.sessionId;
  env.BOTMUX_CHAT_ID = input.session.chatId;
  env.BOTMUX_LARK_APP_ID = input.session.larkAppId ?? '';
  env.BOTMUX_SESSION_SCOPE = anchor.startsWith('om_') ? 'thread' : 'chat';
  env.BOTMUX_ROOT_MESSAGE_ID = anchor;
  const merged = { ...env, ...botInjectedEnv(input.botEnv, input.envPolicy) };
  // Config-controlled inheritance and bot.env must never select the identity
  // whose lineage this read-only proof inspects. Ownerless Sessions must not
  // leak the daemon's own (or a caller Session's) owner into the provider.
  applySessionOwnerEnv(merged, input.session.ownerOpenId);
  return merged;
}

export function parseRemoteOrphanPrecheckOutput(stdout: string): RemoteOrphanPrecheckResult {
  const lines = stdout.trim().split('\n');
  let raw: unknown;
  try {
    raw = JSON.parse(lines[lines.length - 1] ?? '');
  } catch {
    return { verdict: 'unknown', detail: 'output_invalid' };
  }
  const value = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : undefined;
  if (value?.verdict === 'not_orphan' && value.reason === 'remote_resumable'
      && Object.keys(value).length === 2) {
    return { verdict: 'not_orphan', reason: 'remote_resumable' };
  }
  if (value?.verdict === 'unknown') {
    return {
      verdict: 'unknown',
      detail: typeof value.detail === 'string' && DETAIL_RE.test(value.detail) ? value.detail : 'provider',
    };
  }
  return { verdict: 'unknown', detail: 'output_invalid' };
}

/** Run `<bin> --orphan-precheck` once; never throws. */
export function runRemoteOrphanPrecheck(input: {
  bin: string;
  env: Record<string, string>;
  sessionId: string;
  cwd: string;
  state: RemoteRunnerBackendState;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<RemoteOrphanPrecheckResult> {
  if (!isAbsolute(input.bin)) return Promise.resolve({ verdict: 'unknown', detail: 'provider_unavailable' });
  if (input.signal?.aborted) return Promise.resolve({ verdict: 'unknown', detail: 'aborted' });
  return new Promise(resolve => {
    let settled = false;
    let stdout = '';
    let stdoutBytes = 0;
    const finish = (result: RemoteOrphanPrecheckResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      resolve(result);
    };
    const child = spawn(input.bin, ['--orphan-precheck'], {
      cwd: '/',
      env: input.env,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const timer = setTimeout(
      () => finish({ verdict: 'unknown', detail: 'timeout' }),
      input.timeoutMs ?? REMOTE_ORPHAN_PRECHECK_TIMEOUT_MS,
    );
    timer.unref?.();
    const onAbort = (): void => finish({ verdict: 'unknown', detail: 'aborted' });
    input.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', () => finish({ verdict: 'unknown', detail: 'spawn_failed' }));
    child.stdin.on('error', () => { /* an early exit is reported by 'exit' */ });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBytes += Buffer.byteLength(chunk);
      if (stdoutBytes > MAX_OUTPUT_BYTES) {
        finish({ verdict: 'unknown', detail: 'output_invalid' });
        return;
      }
      stdout += chunk;
    });
    child.on('close', (code, signal) => {
      if (code !== 0) {
        finish({ verdict: 'unknown', detail: signal ? 'killed' : 'exit_nonzero' });
        return;
      }
      finish(parseRemoteOrphanPrecheckOutput(stdout));
    });
    child.stdin.end(JSON.stringify({ sessionId: input.sessionId, cwd: input.cwd, state: input.state }));
  });
}

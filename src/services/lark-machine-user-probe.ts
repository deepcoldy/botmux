import { spawn } from 'node:child_process';
import { findRealToolBinary } from '../core/cli-identity.js';

export interface MachineLarkProbeInput {
  env: NodeJS.ProcessEnv;
  profile: string;
  signal?: AbortSignal;
  /** Override the 30s verification ceiling. Kept injectable so the timeout path
   * is exercised with real timers on every test runtime (Bun's fake timers freeze
   * the real event loop, which process-exit polling depends on). */
  timeoutMs?: number;
}

/** Fixed read-only CLI operation. The native CLI owns refresh locks and token
 * rotation; no business argv, credential paths or environment come from IPC. */
export async function verifyMachineLarkUser(input: MachineLarkProbeInput): Promise<void> {
  const binary = findRealToolBinary('lark-cli', input.env.PATH);
  if (!binary) throw new Error('native_lark_cli_unavailable');
  input.signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    // The npm launcher can wait on a native child. A private Linux group owns
    // both, so cancellation cannot leave that child holding a refresh lock.
    const group = process.platform === 'linux';
    const child = spawn(binary, ['auth', 'status', '--verify', '--json', '--profile', input.profile], {
      env: input.env, detached: group, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', size = 0, settled = false;
    const stop = () => {
      try { if (group && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); }
      catch { /* the private group already exited */ }
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true; clearTimeout(timer); input.signal?.removeEventListener('abort', abort);
      stop();
      if (error) reject(error); else resolve();
    };
    const abort = () => finish(input.signal?.reason instanceof Error
      ? input.signal.reason : new DOMException('Native lark-cli verification aborted', 'AbortError'));
    const timeoutMs = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? input.timeoutMs : 30_000;
    const timer = setTimeout(() => finish(new Error('native_lark_user_verification_timeout')), timeoutMs);
    input.signal?.addEventListener('abort', abort, { once: true });
    const consume = (data: Buffer, output: boolean) => {
      size += data.length;
      if (size > 1024 * 1024) return finish(new Error('native_lark_user_verification_output_limit'));
      if (output) stdout += data.toString('utf8');
    };
    child.stdout.on('data', data => consume(data, true));
    child.stderr.on('data', data => consume(data, false));
    child.once('error', () => finish(new Error('native_lark_cli_unavailable')));
    child.once('close', code => {
      if (settled) return;
      try {
        const result = JSON.parse(stdout) as { identities?: { user?: { available?: boolean; verified?: boolean } } };
        if (code !== 0 || result.identities?.user?.available !== true || result.identities.user.verified !== true) {
          throw new Error('native_lark_user_verification_failed');
        }
        finish();
      } catch { finish(new Error('native_lark_user_verification_failed')); }
    });
    if (input.signal?.aborted) abort();
  });
}

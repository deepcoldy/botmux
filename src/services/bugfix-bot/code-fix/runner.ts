// Process runner for the code-fix pipeline: own process group, bounded output,
// timeout and abort kill the whole group (agents spawn their own children).
import { spawn } from 'node:child_process';
import type { RunOptions, RunResult } from './pipeline.js';

const OUTPUT_LIMIT = 64 * 1024;
/** The only variables a clean-env command inherits. */
const CLEAN_ENV_KEYS = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TMPDIR', 'TZ', 'SHELL', 'USER', 'LOGNAME'];

function baseEnv(clean: boolean | undefined): NodeJS.ProcessEnv {
  if (!clean) return process.env;
  const env: NodeJS.ProcessEnv = { CI: '1', NO_COLOR: '1' };
  for (const key of CLEAN_ENV_KEYS) if (process.env[key] !== undefined) env[key] = process.env[key];
  return env;
}

export function spawnRunner(argv: readonly string[], options: RunOptions): Promise<RunResult> {
  return new Promise(resolve => {
    const [command, ...args] = argv;
    if (!command) { resolve({ code: 127, stdout: '', stderr: 'empty command', timedOut: false }); return; }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...baseEnv(options.cleanEnv), ...options.env },
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const killGroup = () => {
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch { /* already gone */ }
    };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, options.timeoutMs);
    timer.unref?.();
    const onAbort = () => killGroup();
    if (options.signal?.aborted) killGroup();
    else options.signal?.addEventListener('abort', onAbort, { once: true });
    const append = (current: string, chunk: Buffer) => {
      const next = current + chunk.toString('utf8');
      return next.length > OUTPUT_LIMIT ? next.slice(-OUTPUT_LIMIT) : next;
    };
    child.stdout?.on('data', chunk => { stdout = append(stdout, chunk); });
    child.stderr?.on('data', chunk => { stderr = append(stderr, chunk); });
    const finish = (code: number | null, extra = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr: stderr + extra, timedOut });
    };
    child.on('error', error => finish(127, error.message));
    child.on('close', code => finish(code));
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(options.stdin ?? '');
  });
}

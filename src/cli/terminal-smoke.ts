import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type IPty } from '../utils/pty.js';

export interface BunTerminalSmokeOptions {
  file?: string;
  timeoutMs?: number;
}

/** Exercise the compiled runtime's native Bun.Terminal without any native addon. */
export async function runBunTerminalSmoke(options: BunTerminalSmokeOptions = {}): Promise<{ pid: number }> {
  if (process.platform === 'win32') throw new Error('Bun.Terminal smoke is unsupported on Windows');
  const scratch = mkdtempSync(join(process.env.BOTMUX_TERMINAL_SMOKE_TMPDIR || tmpdir(), 'botmux-terminal-smoke-'));
  const marker = join(scratch, 'result.txt');
  const file = options.file ?? '/bin/sh';
  const timeoutMs = options.timeoutMs ?? 10_000;
  let child: IPty | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        try { child?.kill('SIGKILL'); } catch { /* already exited */ }
        reject(new Error(`Bun.Terminal smoke timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      try {
        child = spawn(file, ['-c', 'printf %s bun-terminal-ok > "$1"', 'botmux-terminal-smoke', marker], {
          name: 'xterm-256color', cols: 80, rows: 24, cwd: scratch,
          env: { PATH: '/usr/bin:/bin', HOME: scratch, TERM: 'xterm-256color' },
          encoding: null,
        });
        child.onExit(({ exitCode, signal }) => {
          clearTimeout(timer);
          let actual = '<missing>';
          try { actual = readFileSync(marker, 'utf8'); } catch { /* reported below */ }
          if (exitCode !== 0 || signal !== 0 || actual !== 'bun-terminal-ok') {
            reject(new Error(`Bun.Terminal child failed (code=${exitCode} signal=${signal} marker=${JSON.stringify(actual)})`));
          } else resolve();
        });
      } catch (error) {
        clearTimeout(timer);
        reject(error);
      }
    });
    const proc = child;
    if (!proc) throw new Error('Bun.Terminal smoke did not create a child');
    return { pid: proc.pid };
  } finally {
    try { child?.kill('SIGKILL'); } catch { /* already exited */ }
    rmSync(scratch, { recursive: true, force: true });
  }
}

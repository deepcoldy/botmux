import * as pty from '../../src/utils/pty.js';
import { sessionChildEnvWithInject } from '../../src/core/session-env.js';
import type { SessionBackend, SpawnOpts } from '../../src/adapters/backend/types.js';

/**
 * Test-only direct terminal backend for adapter suites that used to exercise
 * the deleted production PtyBackend. It runs only under Bun by design.
 */
export class BunTerminalBackend implements SessionBackend {
  private process: pty.IPty | null = null;
  claudeJsonlPath?: string;
  cliPid?: number;
  cliCwd?: string;

  spawn(bin: string, args: string[], opts: SpawnOpts): void {
    this.process = pty.spawn(bin, args, {
      name: 'xterm-256color', cols: opts.cols, rows: opts.rows, cwd: opts.cwd,
      env: sessionChildEnvWithInject(opts),
    });
  }

  write(data: string): boolean {
    if (!this.process) return false;
    this.process.write(data);
    return true;
  }

  resize(cols: number, rows: number): void { this.process?.resize(cols, rows); }
  onData(cb: (data: string) => void): void { this.process?.onData(cb); }
  onExit(cb: (code: number | null, signal: string | null) => void): void {
    this.process?.onExit(({ exitCode, signal }) => cb(exitCode, signal ? String(signal) : null));
  }
  getChildPid(): number | null { return this.process?.pid ?? null; }
  getStablePanePid(): number | null { return this.process?.pid ?? null; }
  kill(): void {
    try { this.process?.kill(); } catch { /* already exited */ }
    this.process = null;
  }
}

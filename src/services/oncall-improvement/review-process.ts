import { spawn } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';

export interface AnalyzerProvider {
  analyze(system: string, input: string, signal: AbortSignal): Promise<string>;
}

export const ANALYZER_TIMEOUT_MS = 10 * 60_000;

export function withAnalyzerTimeout(provider: AnalyzerProvider): AnalyzerProvider {
  return {
    async analyze(system, input, parentSignal) {
      parentSignal.throwIfAborted();
      const deadline = new AbortController();
      const timeout = new Error('analyzer_timeout');
      const timer = setTimeout(() => deadline.abort(timeout), ANALYZER_TIMEOUT_MS);
      timer.unref?.();
      const signal = AbortSignal.any([parentSignal, deadline.signal]);
      try {
        const result = await provider.analyze(system, input, signal);
        signal.throwIfAborted();
        return result;
      } catch (error) {
        if (signal.reason === timeout) throw timeout;
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function readRegular(path: string, limit: number, requirePrivateFile = false): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > limit || (requirePrivateFile && st.nlink !== 1)) {
      throw new Error('isolated_cli_file_unsupported');
    }
    const result = readFileSync(fd);
    if (result.length > limit) throw new Error('isolated_cli_file_unsupported');
    return result;
  } finally { closeSync(fd); }
}

export function readCliLogin(path: string): any {
  try { return JSON.parse(readRegular(path, 128 * 1024).toString('utf8')); }
  catch { throw new Error('isolated_cli_login_required'); }
}

export function runNative(bin: string, args: string[], data: string, signal: AbortSignal,
  credentials?: { claudeAccess?: string; inputFile?: string },
  options?: { cwd: string; env: NodeJS.ProcessEnv; maxOutputBytes?: number; answer?: (output: string) => string }): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    // Credential material travels only in the isolated process environment or
    // through the sandbox's file descriptor. No secrets in argv or scratch files.
    const env = { PATH: '/no-executables', ENABLE_CLAUDEAI_MCP_SERVERS: 'false', DISABLE_TELEMETRY: '1', DISABLE_UPDATES: '1',
      ...(credentials?.claudeAccess ? { CLAUDE_CODE_OAUTH_TOKEN: credentials.claudeAccess } : {}) };
    const child = spawn(bin, args, {
      env: options?.env ?? env, cwd: options?.cwd, detached: !!options,
      stdio: ['pipe', 'pipe', 'ignore', ...(credentials?.inputFile ? ['pipe' as const] : [])],
      signal, killSignal: 'SIGKILL',
    });
    const kill = () => {
      if (options && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); return; } catch { /* the group already exited */ }
      }
      child.kill('SIGKILL');
    };
    if (options) {
      signal.addEventListener('abort', kill, { once: true });
      child.once('close', () => signal.removeEventListener('abort', kill));
    }
    const maxOutputBytes = options?.maxOutputBytes ?? (options ? 8_000_000 : 300_000);
    let stdout = '';
    const { stdin, stdout: output } = child;
    if (!stdin || !output) {
      kill();
      reject(new Error('isolated_cli_unavailable'));
      return;
    }
    output.setEncoding('utf8');
    output.on('data', chunk => {
      stdout += chunk;
      if (Buffer.byteLength(stdout) > maxOutputBytes) {
        kill();
        reject(new Error('analyzer_output_too_large'));
      }
    });
    child.once('error', () => {
      if (!options || !signal.aborted) reject(new Error('isolated_cli_unavailable'));
    });
    child.once('close', code => {
      if (signal.aborted) { reject(signal.reason); return; }
      // A CLI can exit nonzero after reporting a denied tool call. Preserve
      // that diagnosis even if there is no final successful result.
      try {
        const answer = options?.answer ? options.answer(stdout) : stdout;
        if (code === 0) resolve(answer);
        else reject(new Error('isolated_cli_failed'));
      } catch (error) {
        if (error instanceof Error && error.message === 'analyzer_tool_call') reject(error);
        else reject(new Error(code === 0 ? 'invalid_model_response' : 'isolated_cli_failed'));
      }
    });
    stdin.on('error', () => {});
    stdin.end(data);
    if (credentials?.inputFile) {
      const file = child.stdio[3] as import('node:stream').Writable;
      file.on('error', () => {});
      file.end(credentials.inputFile);
    }
  });
}

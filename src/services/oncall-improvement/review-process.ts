import { spawn } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { classifyBwrapNamespaceFailure } from '../../core/system-bwrap.js';
import { safeScrubAndTruncate } from '../insight/scrub.js';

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

/** Extract only diagnostics whose shape cannot carry arbitrary CLI output.
 * Model/CLI stderr is otherwise too sensitive for daemon logs: secret scrubbers
 * cannot recognize every quoted JSON credential or authorization header. */
function isolatedStartupDiagnostic(stderr: string): string | undefined {
  const unknownOption = /^bwrap: Unknown option (--[a-z0-9-]+)[ \t]*$/m.exec(stderr);
  if (unknownOption) return `bwrap: Unknown option ${unknownOption[1]}`;
  if (/^bwrap: Can't read seccomp data:/m.test(stderr)) return 'bwrap: cannot read the seccomp filter';
  switch (classifyBwrapNamespaceFailure(stderr)) {
    case 'user': return 'bwrap: the host denied user-namespace setup';
    case 'pid': return 'bwrap: the host denied PID-namespace procfs setup';
    default: return undefined;
  }
}

export function runNative(bin: string, args: string[], data: string, signal: AbortSignal,
  credentials?: { claudeAccess?: string; inputFile?: string },
  options?: { cwd?: string; env?: NodeJS.ProcessEnv; maxOutputBytes?: number; answer?: (output: string) => string;
    /** Whether to spawn in a new process group and kill the whole group on abort.
     * Defaults to true whenever options are supplied (the managed callers). */
    detached?: boolean;
    /** BPF filter to deliver to the child on fd 3 (bwrap `--seccomp 3`). */
    seccompFilter?: Buffer;
    /** Host credential helpers must never emit diagnostics, even on nonzero exit. */
    sensitive?: boolean;
    /** Some CLI help commands (agy) write their option declarations on stderr. */
    helpOnStderr?: boolean;
    /** Log prefix for the startup-diagnostic line. Shared callers that are not
     * isolated CLI reviews (e.g. skill publication) pass their own label. */
    diagnosticLabel?: string }): Promise<string> {
  if (signal.aborted) {
    try {
      signal.throwIfAborted();
    } catch (error) {
      return Promise.reject(error);
    }
    return Promise.reject(signal.reason);
  }
  const detached = options?.detached ?? !!options;
  return new Promise((resolve, reject) => {
    // Credential material travels only in the isolated process environment or
    // through the sandbox's file descriptor. No secrets in argv or scratch files.
    const env = { PATH: '/no-executables', ENABLE_CLAUDEAI_MCP_SERVERS: 'false', DISABLE_TELEMETRY: '1', DISABLE_UPDATES: '1',
      ...(credentials?.claudeAccess ? { CLAUDE_CODE_OAUTH_TOKEN: credentials.claudeAccess } : {}) };
    // fd 3 carries the seccomp filter when requested; fd 5 carries the credential
    // file. Indices 3/4 must exist (even as ignore) so fd 5 lands correctly.
    const stdio: Array<'pipe' | 'ignore'> = ['pipe', 'pipe', 'pipe'];
    stdio.push(options?.seccompFilter ? 'pipe' : 'ignore');
    if (credentials?.inputFile) stdio.push('ignore', 'pipe');
    // Bridge the caller's AbortSignal through a per-call AbortController so Node's
    // internal spawn abort listener binds only to the short-lived child signal
    // (Node leaves its own listener attached on spawn ENOENT/EACCES when 'exit' never fires).
    const spawnAbort = new AbortController();
    const child = spawn(bin, args, {
      env: options?.env ?? env, cwd: options?.cwd, detached,
      stdio, signal: spawnAbort.signal, killSignal: 'SIGKILL',
    });
    let settled = false;
    let killed = false;
    let stderrDestroyImmediate: NodeJS.Immediate | undefined;
    const kill = () => {
      if (killed) return;
      killed = true;
      if (detached && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); return; } catch { /* the group already exited */ }
      }
      child.kill('SIGKILL');
    };
    const destroyStreams = () => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.stdin?.destroy();
      const filter = child.stdio?.at(3) as import('node:stream').Writable | null | undefined;
      filter?.destroy?.();
      const file = child.stdio?.at(5) as import('node:stream').Writable | null | undefined;
      file?.destroy?.();
    };
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
      if (stderrDestroyImmediate !== undefined) {
        clearImmediate(stderrDestroyImmediate);
        stderrDestroyImmediate = undefined;
      }
    };
    const settleResolve = (value: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const settleReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const failOutputTooLarge = () => {
      if (settled) return;
      settled = true;
      cleanup();
      kill();
      destroyStreams();
      reject(new Error('analyzer_output_too_large'));
    };
    const onAbort = () => {
      kill();
      if (!spawnAbort.signal.aborted) {
        spawnAbort.abort(signal.reason);
      }
      destroyStreams();
      settleReject(signal.reason);
    };
    const maxOutputBytes = options?.maxOutputBytes ?? (options ? 8_000_000 : 300_000);
    let stdout = '';
    let stdoutBytes = 0;
    let stderr = '';
    let sensitiveErrorBytes = 0;
    let trustedDiagnostic: string | undefined;
    let diagnosticReported = false;
    const label = options?.diagnosticLabel ?? '[oncall-improvement] isolated CLI';
    const reportFailure = (reason: string) => {
      if (options?.sensitive || diagnosticReported || signal.aborted) return;
      diagnosticReported = true;
      const cleanReason = safeScrubAndTruncate(reason.replace(/[\u0000-\u001f\u007f]/g, ' ').trim(), 1000).text;
      const detail = trustedDiagnostic ?? isolatedStartupDiagnostic(stderr);
      console.error(`${label} ${cleanReason}${detail ? `: ${detail}` : ''}`);
    };
    // Register child/stream error listeners before wiring abort so an immediate
    // abort cannot emit an unhandled AbortError or EPIPE.
    child.on('error', error => {
      if (settled) return;
      if (signal.aborted) {
        destroyStreams();
        settleReject(signal.reason);
        return;
      }
      reportFailure(`launch failed: ${(error as NodeJS.ErrnoException).code ?? 'unknown spawn error'}`);
      destroyStreams();
      settleReject(new Error('isolated_cli_unavailable'));
    });
    child.stderr?.on('error', () => {});
    child.stdout?.on('error', () => {});
    child.stdin?.on('error', () => {});
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', chunk => {
      if (settled) return;
      if (options?.sensitive) {
        sensitiveErrorBytes += Buffer.byteLength(chunk);
        if (sensitiveErrorBytes + stdoutBytes > maxOutputBytes) {
          failOutputTooLarge();
        }
        return;
      }
      // Keep the first diagnostics (bwrap argument errors precede CLI output)
      // and bound memory; only isolatedStartupDiagnostic may expose any of it.
      if (stderr.length < 32_768) {
        stderr = (stderr + chunk).slice(0, 32_768);
        // Cache the trusted line the moment it arrives: settlement can race the
        // last stderr chunk when a detached grandchild keeps fd 2 open.
        trustedDiagnostic = isolatedStartupDiagnostic(stderr) ?? trustedDiagnostic;
      }
    });
    const { stdin, stdout: output } = child;
    if (!stdin || !output) {
      kill();
      destroyStreams();
      settleReject(new Error('isolated_cli_unavailable'));
      return;
    }
    output.setEncoding('utf8');
    output.on('data', chunk => {
      if (settled) return;
      stdoutBytes += Buffer.byteLength(chunk);
      if (stdoutBytes + sensitiveErrorBytes > maxOutputBytes) {
        failOutputTooLarge();
        return;
      }
      stdout += chunk;
    });
    child.once('exit', () => {
      if (settled) return;
      // A detached grandchild can inherit the stderr pipe and keep its write end
      // open after the direct child exits. Node's 'close' waits for stdio EOF,
      // which would delay successful settlement by the helper's lifetime (and
      // could push a confirmed publish past its timeout). The direct child's
      // diagnostics are already buffered/cached; detach the stderr read side on
      // the next I/O tick so already-queued diagnostic chunks are delivered first.
      stderrDestroyImmediate = setImmediate(() => {
        stderrDestroyImmediate = undefined;
        child.stderr?.destroy();
      });
    });
    child.once('close', code => {
      if (settled) return;
      if (signal.aborted) { settleReject(signal.reason); return; }
      if (code !== 0) reportFailure(`exited with code ${code ?? 'unknown'}`);
      // A CLI can exit nonzero after reporting a denied tool call. Preserve
      // that diagnosis even if there is no final successful result.
      try {
        const answer = options?.answer ? options.answer(stdout) : options?.helpOnStderr ? stderr : stdout;
        if (code === 0) settleResolve(answer);
        else settleReject(new Error('isolated_cli_failed'));
      } catch (error) {
        if (error instanceof Error && error.message === 'analyzer_tool_call') settleReject(error);
        else settleReject(new Error(code === 0 ? 'invalid_model_response' : 'isolated_cli_failed'));
      }
    });
    stdin.end(data);
    if (!settled && options?.seccompFilter) {
      const filter = child.stdio.at(3) as import('node:stream').Writable | undefined;
      // The unit-test spawn stub leaves fd 3 null; real spawn provides the pipe.
      filter?.on('error', () => {});
      filter?.end(options.seccompFilter);
    }
    if (!settled && credentials?.inputFile) {
      const file = child.stdio.at(5) as import('node:stream').Writable;
      file.on('error', () => {});
      file.end(credentials.inputFile);
    }
  });
}

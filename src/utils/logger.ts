import { createSafeLogSink, type SafeLogSink } from './logger-sink.js';

/**
 * Daemon logger.
 *
 * Sink routing:
 *   info / debug  → stdout  (pm2 `out_file` → daemon.log)
 *   warn / error  → stderr  (pm2 `error_file` → error.log)
 *
 * Why split: when everything goes to stderr, pm2's error.log fills with normal
 * operational events ("client ready", "session started", etc.) and real
 * warnings/errors get lost in the noise. Routing info/debug to stdout keeps
 * error.log focused on actionable signals.
 *
 * `debug` is gated behind the DEBUG env var (truthy = on). Use it for
 * critical-node instrumentation that you only need while troubleshooting.
 *
 * Sink failure containment (issue #4491): every write goes through a
 * {@link SafeLogSink} (src/utils/logger-sink.ts), which catches synchronous
 * write throws and contains asynchronous stream 'error' events for the
 * stdio-sink failure family (EPIPE family + ENOSPC/EDQUOT/EROFS/EIO, shared
 * classification with installStdioEpipeGuard). A dead sink enters a bounded
 * backoff so logging cannot storm; the emergency notice uses raw writeSync(2)
 * and never re-enters the logger. Contained log failures therefore never
 * escalate to the daemon fatal guard / process.exit(1), even when the disk is
 * full or stderr is /dev/full. Unexpected non-sink stream errors are still
 * re-thrown, so the fatal guard's policy for genuine uncaught business
 * exceptions is unchanged.
 */
function timestamp(): string {
  return new Date().toISOString();
}

function fmt(msg: string, args: unknown[]): string {
  const extra = args.length ? ' ' + args.map(a => safeJson(a)).join(' ') : '';
  return `[${timestamp()}] ${msg}${extra}\n`;
}

function safeJson(v: unknown): string {
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v); } catch { return String(v); }
}

const DEBUG_ON = !!process.env.DEBUG;

// Safe sinks wrap the real process streams and own their error containment +
// backoff. Sinks for info/debug. Daemon mode: stdout (pm2 out_file →
// daemon.log). CLI mode: stderr (so stdout stays pristine for JSON output even
// under DEBUG=1). warn/error always go to process.stderr.
const stdoutSink: SafeLogSink = createSafeLogSink(process.stdout, { name: 'stdout' });
const stderrSink: SafeLogSink = createSafeLogSink(process.stderr, { name: 'stderr' });
let infoSink: SafeLogSink = stdoutSink;
let debugSink: SafeLogSink = stdoutSink;
let silent = false;

export const logger = {
  info(msg: string, ...args: unknown[]): void {
    if (silent && !DEBUG_ON) return;
    infoSink.write(fmt(`[INFO] ${msg}`, args));
  },
  warn(msg: string, ...args: unknown[]): void {
    stderrSink.write(fmt(`[WARN] ${msg}`, args));
  },
  error(msg: string, ...args: unknown[]): void {
    stderrSink.write(fmt(`[ERROR] ${msg}`, args));
  },
  debug(msg: string, ...args: unknown[]): void {
    if (!DEBUG_ON) return;
    debugSink.write(fmt(`[DEBUG] ${msg}`, args));
  },
  /** Truthy if DEBUG=1 — callers can use this to skip expensive log-arg
   *  preparation (e.g. JSON.stringify of large objects) when debug is off. */
  isDebug(): boolean {
    return DEBUG_ON;
  },
  /** True when the logger is in quiet CLI mode (`setSilent(true)`). Callers
   *  emitting noisy deprecation notices can check this to keep JSON/quiet CLI
   *  commands clean on stderr unless `DEBUG=1` is set. */
  isSilent(): boolean {
    return silent;
  },
  /** Switch the logger into CLI mode:
   *   - info/debug become no-ops by default (silent stdout for JSON output).
   *   - DEBUG=1 re-enables info/debug *but routes them to stderr* so that
   *     `DEBUG=1 botmux history` still emits clean JSON on stdout.
   *  warn/error always reach stderr.
   *  Called once by the CLI entrypoint; daemon never calls this. */
  setSilent(s: boolean): void {
    silent = s;
    if (s) {
      infoSink = stderrSink;
      debugSink = stderrSink;
    } else {
      infoSink = stdoutSink;
      debugSink = stdoutSink;
    }
  },
};

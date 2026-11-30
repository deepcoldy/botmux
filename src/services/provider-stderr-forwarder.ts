/**
 * Forward a durable coordination provider's stderr into the daemon log.
 * The provider is trusted runtime code, but its stderr can carry deployment
 * details: connection strings, passwords, or tokens from a driver error or
 * an uncaught stack. Every line is redacted, stripped of control characters,
 * truncated, and rate limited before it reaches the log.
 */

const CONTROL_CHARACTERS = /\u001b\[[0-9;?]*[ -/]*[@-~]|[\u0000-\u0008\u000b-\u001f\u007f]/g;
const SECRET_KEYS = 'tenant[_-]?access[_-]?token|access[_-]?token|refresh[_-]?token|password|passwd|pwd|pgpassword|secret|token|api[_-]?key|authorization|credentials?';

export function redactProviderStderrLine(line: string): string {
  return line
    .replace(CONTROL_CHARACTERS, '')
    .replace(/\bpostgres(?:ql)?:\/\/\S+/gi, 'postgres://[redacted]')
    .replace(/\b([a-z][a-z0-9+.-]*):\/\/[^\s/@]+@/gi, '$1://[redacted]@')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(new RegExp(`("(?:${SECRET_KEYS})"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, 'gi'), '$1"[redacted]"')
    .replace(new RegExp(`(?<![A-Za-z0-9_])(${SECRET_KEYS})(\\s*[=:]\\s*)("[^"]*"|'[^']*'|\\S+)`, 'gi'), '$1$2[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[redacted]')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[jwt]')
    .trim();
}

export interface ProviderStderrForwarderOptions {
  onLine: (line: string) => void;
  maxLineChars?: number;
  maxLinesPerWindow?: number;
  windowMs?: number;
  now?: () => number;
}

export interface ProviderStderrForwarder {
  push(chunk: string): void;
  /** Emit a trailing partial line (on provider exit). */
  flush(): void;
}

export function createProviderStderrForwarder(options: ProviderStderrForwarderOptions): ProviderStderrForwarder {
  const maxLineChars = options.maxLineChars ?? 300;
  const maxLinesPerWindow = options.maxLinesPerWindow ?? 20;
  const windowMs = options.windowMs ?? 60_000;
  const now = options.now ?? Date.now;
  // A line longer than this without a newline is cut, so a runaway write
  // cannot grow the buffer without bound.
  const maxPending = maxLineChars * 4;
  let pending = '';
  let windowStart = now();
  let emitted = 0;
  let suppressed = 0;

  const deliver = (text: string): void => {
    try { options.onLine(text); } catch { /* logging must not break the provider pipe */ }
  };

  const emit = (raw: string): void => {
    const redacted = redactProviderStderrLine(raw);
    if (!redacted) return;
    const at = now();
    if (at - windowStart >= windowMs) {
      if (suppressed > 0) deliver(`(suppressed ${suppressed} provider stderr lines)`);
      windowStart = at;
      emitted = 0;
      suppressed = 0;
    }
    if (emitted >= maxLinesPerWindow) {
      suppressed += 1;
      return;
    }
    emitted += 1;
    deliver(redacted.length > maxLineChars ? `${redacted.slice(0, maxLineChars)}…` : redacted);
  };

  return {
    push(chunk) {
      pending += chunk;
      let newline = pending.indexOf('\n');
      while (newline >= 0) {
        emit(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf('\n');
      }
      if (pending.length > maxPending) {
        emit(pending);
        pending = '';
      }
    },
    flush() {
      if (pending) emit(pending);
      pending = '';
    },
  };
}

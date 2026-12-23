import type { PtyHandle } from '../adapters/cli/types.js';

/** Input methods that can put literal text or submit keys into the terminal. */
const WRITE_METHODS = new Set([
  'write', 'sendText', 'sendUnbracketedText', 'sendSpecialKeys',
  'submitUnbracketedText', 'sendBracketedPaste', 'submitBracketedPaste',
  'sendLines', 'pasteText',
]);

function textBytes(value: unknown): number {
  return typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 0;
}

/**
 * Evidence accepted at the actual backend write boundary, not inferred from an
 * adapter's post-submit result. `false` means unconfirmed and is deliberately
 * not counted; a throw escapes without calling the evidence callback.
 */
export function acceptedInputWriteBytes(method: string, args: readonly unknown[], result: unknown): number {
  if (result === false || !WRITE_METHODS.has(method)) return 0;
  if (method === 'sendSpecialKeys') return args.length > 0 ? 1 : 0;
  if (method === 'sendLines') {
    const lines = args[0];
    return Array.isArray(lines) && lines.length > 0
      ? lines.reduce((bytes, line) => bytes + textBytes(line), 1) : 0;
  }
  const payloadBytes = textBytes(args[0]);
  if (method === 'submitUnbracketedText' || method === 'submitBracketedPaste') {
    return payloadBytes + 1; // the operation also submits, even for an empty body
  }
  return payloadBytes;
}

/** One logical submission contributes frozen evidence only when a non-RPC
 * backend accepted at least one literal input byte or submit key. */
export function hasAcceptedFrozenWriteEvidence(writeRpcEngine: unknown, acceptedBytes: number): boolean {
  return !writeRpcEngine && acceptedBytes > 0;
}

/** Preserve the complete handle contract while observing accepted input writes. */
export function trackAcceptedPtyWrites(target: PtyHandle, onBytes: (bytes: number) => void): PtyHandle {
  return new Proxy(target, {
    get(object, property) {
      const value = Reflect.get(object, property, object) as unknown;
      if (typeof value !== 'function' || typeof property !== 'string' || !WRITE_METHODS.has(property)) {
        return typeof value === 'function' ? value.bind(object) : value;
      }
      return (...args: unknown[]) => {
        const result = Reflect.apply(value, object, args) as unknown;
        const bytes = acceptedInputWriteBytes(property, args, result);
        if (bytes > 0) onBytes(bytes);
        return result;
      };
    },
  });
}

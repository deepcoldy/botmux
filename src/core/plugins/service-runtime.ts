import { closeSync, openSync, readSync } from 'node:fs';
import { basename } from 'node:path';

/** Runtime evidence for an external entry that is not launched as a JS file by
 * the host itself. `other` means the OS can keep its legacy direct-exec shape;
 * `unknown` must be rejected when system inheritance requires a Bun boundary. */
export type DirectServiceRuntime =
  | { kind: 'other' }
  | { kind: 'unknown' }
  | { kind: 'bun'; command: string; args: string[] };

const other = (): DirectServiceRuntime => ({ kind: 'other' });
const unknown = (): DirectServiceRuntime => ({ kind: 'unknown' });

function bun(command: string, args: string[]): DirectServiceRuntime {
  // Appending --no-env-file after an explicit --env-file would silently change
  // the meaning of the shebang. Reject that ambiguous form instead.
  if (args.some(arg => arg === '--env-file' || arg.startsWith('--env-file='))) return unknown();
  return { kind: 'bun', command, args };
}

/** Parse the common direct-Bun and env-Bun forms without shell evaluation.
 * env -S/--split-string is accepted only for an unquoted, unescaped command
 * line; anything whose runtime would require guessing stays fail-closed. */
export function parseServiceShebang(line: string): DirectServiceRuntime {
  if (!line.startsWith('#!')) return other();
  const body = line.slice(2).trim();
  if (!body) return unknown();
  const parts = body.split(/\s+/);
  const interpreter = parts[0];
  const executable = basename(interpreter);
  if (executable === 'bun') return bun(interpreter, parts.slice(1));
  if (executable !== 'env') return other();

  let args = parts.slice(1);
  if (args[0] === '-S' || args[0] === '--split-string' || args[0]?.startsWith('--split-string=')) {
    // Quoting/backslashes need shell-like parsing. Do not approximate them:
    // an incorrectly split interpreter or runtime flag is not a safe boundary.
    if (/["'\\]/.test(body)) return unknown();
    if (args[0]?.startsWith('--split-string=')) {
      args = [args[0].slice('--split-string='.length), ...args.slice(1)];
    } else {
      args = args.slice(1);
    }
  } else if (args[0] === '--') {
    args = args.slice(1);
  } else if (args[0]?.startsWith('-')) {
    return unknown();
  }

  if (args[0] === 'bun') return bun('bun', args.slice(1));
  // Do not discard env options/assignments merely because a later token says
  // bun. The controlled launch must preserve or reject the original semantics.
  if (args.slice(1).includes('bun')) return unknown();
  return other();
}

/** Read only the entry prefix, avoiding a whole-file read for native binaries.
 * Legacy/all policies never call this; system uses it before direct exec. */
export function readDirectServiceRuntime(script: string): DirectServiceRuntime {
  let fd: number | undefined;
  try {
    fd = openSync(script, 'r');
    const buffer = Buffer.alloc(512);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    const prefix = buffer.toString('utf8', 0, bytes);
    if (!prefix.startsWith('#!')) return other();
    const end = prefix.search(/\r?\n/);
    return parseServiceShebang(end === -1 ? prefix : prefix.slice(0, end));
  } catch {
    return unknown();
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* the spawn/rejection reports the entry failure */ }
    }
  }
}

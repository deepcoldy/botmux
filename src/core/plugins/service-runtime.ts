import { closeSync, openSync, readSync } from 'node:fs';
import { basename } from 'node:path';
import { createHash } from 'node:crypto';
import { isStandaloneBinary } from '../self-spawn.js';
import { ensurePluginServicePreload, type PluginServiceSpec } from './supervisor-store.js';

/** Persisted instead of an executable for dynamic runtime specs. Older hosts
 * can only try (and fail) to spawn this placeholder; they never receive the
 * current script in their command/argv. New hosts replace it before spawn. */
export const PLUGIN_SERVICE_RUNTIME_PLACEHOLDER_COMMAND = '/__botmux_external_runtime_resolution_required__';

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

function runtimeConfigHash(baseConfigHash: string, runtime: DirectServiceRuntime): string {
  const fingerprint = runtime.kind === 'bun'
    ? { kind: 'bun', command: runtime.command, args: runtime.args }
    : { kind: runtime.kind };
  // Fixed-shape objects have deterministic insertion order; no user-owned
  // object keys participate in this secondary runtime fingerprint.
  return createHash('sha256').update(JSON.stringify({ baseConfigHash, runtime: fingerprint }))
    .digest('hex').slice(0, 16);
}

/** Refresh a persisted direct executable immediately before every spawn. Only
 * stable inputs live in desired.json; command/argv/env/hash are derived from
 * the CURRENT shebang so linked writes and crash recovery cannot strand an
 * old runtime decision. */
export function resolvePluginServiceRuntime(spec: PluginServiceSpec): PluginServiceSpec {
  const runtime = spec.external.runtime;
  if (!runtime) return spec;
  const direct = readDirectServiceRuntime(runtime.script);
  if (direct.kind === 'unknown') {
    throw new Error(`plugin_service_runtime_unknown:${runtime.pluginId}: use a recognized JS extension or an unambiguous Bun shebang`);
  }
  const env: Record<string, string> = { ...spec.external.env };
  delete env.BUN_BE_BUN;
  let command = runtime.script;
  let args = [...runtime.args];
  if (direct.kind === 'bun') {
    const standalone = isStandaloneBinary();
    const hostBun = standalone || typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
    const runtimeArgs = [...direct.args];
    const boundaryArgs = ['--no-env-file'];
    if (standalone) {
      env.BUN_BE_BUN = '1';
      boundaryArgs.push('--preload', ensurePluginServicePreload());
    }
    // Bun treats everything after `--` as positional. Keep both dotenv and
    // preload controls in the option region instead of turning them into a
    // script name for the valid `env -S bun --` shebang form.
    const separator = runtimeArgs.indexOf('--');
    runtimeArgs.splice(separator === -1 ? runtimeArgs.length : separator, 0, ...boundaryArgs);
    command = hostBun ? process.execPath : direct.command;
    args = [...runtimeArgs, runtime.script, ...runtime.args];
  }
  return {
    ...spec,
    external: {
      ...spec.external,
      command, args, env,
      configHash: runtimeConfigHash(runtime.baseConfigHash, direct),
    },
  };
}

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { readBinaryCompileMode } from '../compile-mode.js';
import { basename } from 'node:path';
import { createHash } from 'node:crypto';
import { externalEnvInheritance } from '../external-member-env.js';
import { isStandaloneBinary } from '../self-spawn.js';
import { AOT_EXTERNAL_SERVICE_SUBCOMMAND } from './external-service-entry.js';
import {
  ensurePluginServicePreload, normalizePluginServiceSpec,
  type PluginJavaScriptRuntime, type PluginServiceSpec,
} from './supervisor-store.js';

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

function legacyJavaScriptRuntime(spec: PluginServiceSpec): PluginJavaScriptRuntime | undefined {
  const args = spec.external.args ?? [];
  if (args[0] === AOT_EXTERNAL_SERVICE_SUBCOMMAND && args[2]) {
    return {
      resolveOnSpawn: 'javascript', pluginId: spec.name.replace(/^botmux-plugin-/, ''),
      script: args[2], args: args.slice(3), baseConfigHash: spec.external.configHash ?? '',
    };
  }
  if (spec.external.env?.BUN_BE_BUN !== '1') return undefined;
  // Skip runtime options and their values. In particular, the CJS after
  // --preload is NOT the service entry; choosing the first .cjs argument used
  // to execute that preload as if it were the plugin itself.
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (arg === '--preload') { index += 2; continue; }
    if (arg.startsWith('--preload=')) { index += 1; continue; }
    if (arg === '--no-env-file' || arg === '--config' || arg.startsWith('--config=')) { index += 1; continue; }
    break;
  }
  const script = args[index];
  if (!script || !/\.(?:js|cjs|mjs|ts|tsx|jsx)$/.test(script)) return undefined;
  return {
    resolveOnSpawn: 'javascript', pluginId: spec.name.replace(/^botmux-plugin-/, ''),
    script, args: args.slice(index + 1), baseConfigHash: spec.external.configHash ?? '',
  };
}

type TargetRuntimeMode = { standalone: boolean; aot: boolean };
let targetModeCache: { key: string; value: TargetRuntimeMode } | undefined;

/** Identify the executable at the stable pathname, which may now name a
 * different compile mode than the long-lived supervisor process. The marker
 * suffixes are assembled numerically so neither appears in the other mode's
 * bundle; only scripts/build-bun-binary.mjs's banner carries the full value. */
function targetRuntimeMode(pluginId: string): TargetRuntimeMode {
  if (!isStandaloneBinary()) return { standalone: false, aot: false };
  const stat = statSync(process.execPath);
  const key = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  if (targetModeCache?.key === key) return targetModeCache.value;
  const mode = readBinaryCompileMode(process.execPath);
  if (!mode) throw new Error(`plugin_service_runtime_unknown:${pluginId}: cannot identify target compile mode`);
  const value = { standalone: true, aot: mode === 'aot' };
  targetModeCache = { key, value };
  return value;
}

/** Rebuild the launch from stable script/policy inputs at EVERY spawn. This is
 * what lets the same desired.json survive an in-place JIT↔AOT executable swap,
 * both on crash restart and after a full supervisor recovery. */
function resolveJavaScriptRuntime(
  spec: PluginServiceSpec,
  runtime: PluginJavaScriptRuntime,
  target: TargetRuntimeMode,
): PluginServiceSpec {
  const env: Record<string, string> = { ...spec.external.env };
  delete env.BUN_BE_BUN;
  const hostBun = target.standalone || typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
  const policy = externalEnvInheritance(spec.external.envInheritance);
  const args: string[] = [];
  if (target.aot) {
    args.push(AOT_EXTERNAL_SERVICE_SUBCOMMAND, policy === 'system' ? '--no-dotenv' : '--dotenv');
  } else {
    if (policy === 'system' && hostBun) args.push('--no-env-file');
    if (target.standalone) {
      env.BUN_BE_BUN = '1';
      args.push('--preload', ensurePluginServicePreload());
    }
  }
  args.push(runtime.script, ...runtime.args);
  return {
    ...spec,
    external: {
      ...spec.external,
      command: process.execPath, args, env,
      configHash: runtime.baseConfigHash,
      // Normalize historical records once, so every later transition has the
      // same stable script/policy metadata instead of parsing old argv again.
      jsRuntime: runtime,
    },
  };
}

/** Refresh a persisted executable immediately before every spawn. Only stable
 * inputs live in desired.json; command/argv/env/hash are derived from the
 * CURRENT runtime so linked writes and crash recovery cannot strand an old mode. */
export function resolvePluginServiceRuntime(input: PluginServiceSpec, target?: TargetRuntimeMode): PluginServiceSpec {
  const spec = normalizePluginServiceSpec(input);
  const runtime = spec.external.runtime;
  const javascript = spec.external.jsRuntime;
  if (javascript) {
    if (runtime) throw new Error(`plugin_service_runtime_unknown:${javascript.pluginId}: conflicting runtime metadata`);
    return resolveJavaScriptRuntime(spec, javascript, target ?? targetRuntimeMode(javascript.pluginId));
  }
  if (!runtime) {
    const legacy = legacyJavaScriptRuntime(spec);
    return legacy ? resolveJavaScriptRuntime(spec, legacy, target ?? targetRuntimeMode(legacy.pluginId)) : spec;
  }

  const direct = readDirectServiceRuntime(runtime.script);
  if (direct.kind === 'unknown') {
    throw new Error(`plugin_service_runtime_unknown:${runtime.pluginId}: use a recognized JS extension or an unambiguous Bun shebang`);
  }
  const env: Record<string, string> = { ...spec.external.env };
  delete env.BUN_BE_BUN;
  let command = runtime.script;
  let args = [...runtime.args];
  if (direct.kind === 'bun') {
    const mode = target ?? targetRuntimeMode(runtime.pluginId);
    const hostBun = mode.standalone || typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
    const runtimeArgs = [...direct.args];
    if (mode.aot) {
      // Bun CLI flags cannot be forwarded through an AOT executable. A bare
      // `--` is only a shebang separator; every other runtime flag must be
      // rejected rather than silently changing the service's meaning.
      if (runtimeArgs.some(arg => arg !== '--')) {
        throw new Error(`plugin_service_runtime_unknown:${runtime.pluginId}: AOT cannot forward Bun shebang runtime flags`);
      }
      command = process.execPath;
      args = [AOT_EXTERNAL_SERVICE_SUBCOMMAND, '--no-dotenv', runtime.script, ...runtime.args];
    } else {
      const boundaryArgs = ['--no-env-file'];
      if (mode.standalone) {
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

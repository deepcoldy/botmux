import { realpathSync } from 'node:fs';
import { delimiter, isAbsolute } from 'node:path';
import { isExecutable } from '../../utils/executable.js';

/** Absolute paths and relative launchers containing a path separator are direct
 * executable references, not names to search through PATH. */
export function isExecutablePathReference(cmd: string): boolean {
  return isAbsolute(cmd) || cmd.includes('/') || cmd.includes('\\');
}

export interface ExecutableInspectionOptions {
  /** Working directory used for relative PATH entries and explicit relative paths.
   * Defaults to the current process cwd; callers spawning elsewhere must pass it. */
  cwd?: string;
  /** PATH source for bare names. Defaults to the current process environment. */
  env?: NodeJS.ProcessEnv;
}

function physicalRealpath(path: string): string | undefined {
  try {
    // Unlike realpathSync's portable JS implementation, native realpath does
    // not lexically collapse `symlink/..` before asking the OS to resolve it.
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

/** Resolve an executable for installation metadata, never as a launch entry.
 *
 * Explicit paths retain the historical realpath behavior. Bare names are
 * searched through PATH without invoking a shell: relative and empty entries
 * are anchored at the caller-provided cwd, and only regular executable files
 * match. The returned path is physically canonical so symlink/`..` components
 * identify the same file the OS would execute. Undefined means no usable hit. */
export function resolveExecutableForInspection(
  cmd: string,
  options: ExecutableInspectionOptions = {},
): string | undefined {
  if (!cmd) return undefined;
  const requestedCwd = options.cwd ?? process.cwd();
  const cwd = isAbsolute(requestedCwd) ? requestedCwd : `${process.cwd()}/${requestedCwd}`;
  const absoluteAtCwd = (path: string) => isAbsolute(path) ? path : `${cwd}/${path}`;

  if (isExecutablePathReference(cmd)) return physicalRealpath(absoluteAtCwd(cmd));

  const path = options.env ? options.env.PATH : process.env.PATH;
  if (!path) return undefined;
  for (const dir of path.split(delimiter)) {
    // String concatenation deliberately preserves `..` until native realpath;
    // path.join/resolve would erase symlink-sensitive components prematurely.
    const candidate = absoluteAtCwd(dir ? `${dir}/${cmd}` : cmd);
    const real = physicalRealpath(candidate);
    if (real && isExecutable(real)) return real;
  }
  return undefined;
}

import { readFileSync, readlinkSync, statSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { collectSessionLineagePids } from '../core/preview-port-owner.js';
import {
  DARWIN_SZOMB,
  darwinListLiveProcessParents,
  darwinReadExecutableImage,
  darwinReadLiveProcessBsdInfo,
  darwinReadProcessPath,
  darwinReadProcessArgsAndEnv,
  darwinReadProcessStartIdentity,
  darwinReadProcessStdioIdentity,
  formatDarwinProcessStartIdentity,
  type DarwinExecutableImage,
} from '../utils/darwin-libproc.js';
import { procStatFieldsAfterComm, procStatStartTimeDigits } from '../utils/proc-stat.js';

export interface CodexAppProcessIdentity {
  launcherPid: number;
  launcherProcStart: string;
  enginePid: number;
  engineProcStart: string;
}

/** An idle replacement may supersede an exited (including unreaped zombie)
 * engine, never a live engine. Unreadable/invalid metadata is not exit proof. */
export function codexAppEngineHasExited(identity: CodexAppProcessIdentity, procRoot = '/proc'): boolean {
  if (darwin(procRoot)) {
    // Read the BSD row once, retaining zombies: an unreaped SZOMB engine is an
    // exited episode even though its birth token is still readable. A matching
    // birth token on a live process means the same episode is still running.
    const info = darwinReadLiveProcessBsdInfo(identity.enginePid, { includeZombie: true });
    if (info) {
      if (info.status === DARWIN_SZOMB) return true;
      return formatDarwinProcessStartIdentity(info) !== identity.engineProcStart;
    }
    try { process.kill(identity.enginePid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  }
  if (procRoot === '/proc' && !['linux', 'darwin'].includes(process.platform)) return false;
  try {
    const raw = readFileSync(join(procRoot, String(identity.enginePid), 'stat'), 'utf8');
    const token = procStatStartTimeDigits(raw);
    const fields = procStatFieldsAfterComm(raw);
    return !!token && (token !== identity.engineProcStart || fields?.[0] === 'Z' || fields?.[0] === 'X');
  } catch (error) {
    return ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '');
  }
}

function darwin(procRoot: string): boolean { return procRoot === '/proc' && process.platform === 'darwin'; }
function executable(pid: number, procRoot: string): string | undefined {
  return darwin(procRoot) ? darwinReadProcessPath(pid) : readlinkSync(join(procRoot, String(pid), 'exe'));
}
function isCodexEngine(pid: number, procRoot: string): boolean {
  const name = basename(executable(pid, procRoot) ?? '');
  if (name === 'codex') return true;
  // Linux appends this suffix when an upgrade unlinks a running executable.
  // Stat the kernel's handle, not the replacement file or a literal suffix.
  return !darwin(procRoot) && name === 'codex (deleted)'
    && statSync(join(procRoot, String(pid), 'exe')).nlink === 0;
}
function argv(pid: number, procRoot: string): string[] | undefined {
  if (darwin(procRoot)) return darwinReadProcessArgsAndEnv(pid)?.argv;
  const raw = readFileSync(join(procRoot, String(pid), 'cmdline'), 'utf8');
  return raw.endsWith('\0') ? raw.slice(0, -1).split('\0') : undefined;
}
function stdio(pid: number, fd: number, procRoot: string): string | undefined {
  return darwin(procRoot) ? darwinReadProcessStdioIdentity(pid, fd) : readlinkSync(join(procRoot, String(pid), 'fd', String(fd)));
}
function parent(pid: number, procRoot: string): number | undefined {
  return darwin(procRoot) ? darwinReadLiveProcessBsdInfo(pid)?.ppid
    : Number(procStatFieldsAfterComm(readFileSync(join(procRoot, String(pid), 'stat'), 'utf8'))?.[1]);
}
function start(pid: number, procRoot: string): string | undefined {
  if (darwin(procRoot)) return darwinReadProcessStartIdentity(pid);
  try { return procStatStartTimeDigits(readFileSync(join(procRoot, String(pid), 'stat'), 'utf8')); }
  catch { return undefined; }
}

/** The server as the runner starts it, optionally with config overrides. */
function isRunnerAppServer(argv: readonly string[]): boolean {
  const [, command, listen, address, ...overrides] = argv;
  return command === 'app-server' && listen === '--listen' && address === 'stdio://'
    && overrides.length % 2 === 0 && overrides.every((arg, index) => index % 2 === 1 || arg === '-c');
}

/** Capture the actual native app-server behind the npm launcher, before model
 * input is admitted. Kernel ancestry and the inherited RPC stdio pair bind the
 * native process to the child the trusted runner spawned; argv alone is not a
 * process proof. Ambiguous, vanished and unsupported runtimes stay unproven. */
export function captureCodexAppProcessIdentity(
  launcherPid: number, procRoot = '/proc',
): CodexAppProcessIdentity | undefined {
  if ((procRoot === '/proc' && !['linux', 'darwin'].includes(process.platform))
    || !Number.isSafeInteger(launcherPid) || launcherPid <= 1) return undefined;
  const launcherProcStart = start(launcherPid, procRoot);
  if (!launcherProcStart) return undefined;
  try {
    const endpoints = [0, 1].map(fd => stdio(launcherPid, fd, procRoot));
    if (endpoints.some(fd => !fd || (!darwin(procRoot) && !/^(pipe|socket):\[\d+\]$/.test(fd)))) return undefined;
    const pids = collectSessionLineagePids(procRoot, [launcherPid], { strict: true });
    if (!pids) return undefined;
    const candidates: CodexAppProcessIdentity[] = [];
    for (const enginePid of pids) {
      try {
        const engineProcStart = start(enginePid, procRoot);
        if (!engineProcStart || !isCodexEngine(enginePid, procRoot)) continue;
        const args = argv(enginePid, procRoot);
        if (!args || !isRunnerAppServer(args)) continue;
        if (!endpoints.every((fd, index) => stdio(enginePid, index, procRoot) === fd)) continue;
        if (start(enginePid, procRoot) !== engineProcStart) return undefined;
        candidates.push({ launcherPid, launcherProcStart, enginePid, engineProcStart });
      } catch { /* an unrelated descendant may exit during enumeration */ }
    }
    return candidates.length === 1 && start(launcherPid, procRoot) === launcherProcStart
      ? candidates[0] : undefined;
  } catch { return undefined; }
}

/** Called only for an authenticated, signed runner state. Recheck its claimed
 * processes against the live backend root and proc start tokens, rather than
 * promoting a PID supplied in an environment variable or an unsigned marker. */
export function verifyCodexAppProcessIdentity(
  value: unknown, backendPid: number | undefined, procRoot = '/proc',
): CodexAppProcessIdentity | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !backendPid) return undefined;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).sort().join(',') !== 'enginePid,engineProcStart,launcherPid,launcherProcStart'
    || !Number.isSafeInteger(v.launcherPid) || (v.launcherPid as number) <= 1
    || !Number.isSafeInteger(v.enginePid) || (v.enginePid as number) <= 1
    || typeof v.launcherProcStart !== 'string' || !(darwin(procRoot) ? /^\d+\.\d{6}$/ : /^\d+$/).test(v.launcherProcStart)
    || typeof v.engineProcStart !== 'string' || !(darwin(procRoot) ? /^\d+\.\d{6}$/ : /^\d+$/).test(v.engineProcStart)) return undefined;
  const rootStart = start(backendPid, procRoot);
  const pids = collectSessionLineagePids(procRoot, [backendPid], { strict: true });
  if (!rootStart || !pids?.has(v.launcherPid as number)) return undefined;
  const captured = captureCodexAppProcessIdentity(v.launcherPid as number, procRoot);
  return captured && captured.launcherProcStart === v.launcherProcStart
    && captured.enginePid === v.enginePid && captured.engineProcStart === v.engineProcStart
    && start(backendPid, procRoot) === rootStart ? captured : undefined;
}

/** Read-only conversation evidence for a signed macOS reattach. This must
 * not grant the Linux execution-root authority used for tools and previews.
 * During self-update the running image can move to the .prev hardlink. */
export function readDarwinCodexAppThread(
  runnerPid: number, sessionId: string, runnerExecutable: string, readLiveThread: (pid: number) => string | undefined,
): string | undefined {
  const runner = darwinReadExecutableImage(runnerPid, { allowUnlinked: true });
  if (!runner || (runner.path !== runnerExecutable && runner.path !== runnerExecutable + '.prev')) return;
  const command = darwinReadProcessArgsAndEnv(runnerPid);
  const args = command?.argv;
  if (args?.[1] !== '__codex-app-runner' || args[2] !== '--session-id' || args[3] !== sessionId) return;
  // A second upgrade may replace .prev while this signed runner is busy.
  if (runner.unlinked && (command?.execPath !== runnerExecutable || args[0] !== runnerExecutable)) return;
  const npmEntry = args[4] === '--codex-bin' ? args[5] : undefined;
  return readDarwinCodexChildThread(runner, (_, argv) => isRunnerAppServer(argv), readLiveThread, npmEntry);
}

/** Both the App runner and a configured Node launcher must still own the
 * same single native child after we read its open conversation. */
export function readDarwinCodexChildThread(
  runner: DarwinExecutableImage,
  accepts: (engine: DarwinExecutableImage, argv: string[]) => boolean,
  readLiveThread: (pid: number) => string | undefined,
  npmEntry?: string,
): string | undefined {
  const onlyChild = () => {
    const children = darwinListLiveProcessParents({ strict: true, roots: [runner.pid] })
      ?.filter(row => row.ppid === runner.pid);
    return children?.length === 1 ? children[0].pid : undefined;
  };
  const pid = onlyChild();
  if (!pid) return;
  const child = darwinReadExecutableImage(pid, { allowUnlinked: true });
  if (!child) return;
  const command = darwinReadProcessArgsAndEnv(pid);
  if (!command?.argv.length) return;
  const { argv, execPath } = command;
  // Desktop updates can move and unlink a live Codex. Its original exec
  // path must still agree with argv and name the same native executable.
  if (child.unlinked && (!isAbsolute(execPath) || execPath !== argv[0] || basename(execPath) !== 'codex')) return;
  let thread: string | undefined;
  if (basename(child.path) === 'codex' && accepts(child, argv)) {
    thread = readLiveThread(pid);
  } else if (npmEntry && isAbsolute(npmEntry) && ['node', 'nodejs'].includes(basename(child.path))
      && argv[1] === npmEntry && accepts(child, argv.slice(1))) {
    // Only the exact Node entry passed to this runner may add one launch layer.
    thread = readDarwinCodexChildThread(child, accepts, readLiveThread);
  }

  // Reading the open rollout headers can race an exec, exit or PID reuse.
  const sameImage = (before: DarwinExecutableImage) => {
    const after = darwinReadExecutableImage(before.pid, { allowUnlinked: before.unlinked });
    return after && after.procStart === before.procStart && after.dev === before.dev && after.ino === before.ino;
  };
  return thread && onlyChild() === pid && sameImage(child) && sameImage(runner) ? thread : undefined;
}

/** Warm reattach to an older signed runner which cannot report the new field.
 * Locate only the exact Botmux runner executable/session under the attested
 * backend, then its directly spawned RPC launcher. A duplicate or an unrelated
 * Codex process never becomes an execution root. Callers must first verify the
 * signed control connection; this is not an alternative authorization entry. */
export function captureAttachedCodexAppProcessIdentity(
  backendPid: number | undefined, sessionId: string, runnerExecutable: string, procRoot = '/proc',
): CodexAppProcessIdentity | undefined {
  if (!backendPid || !sessionId || (procRoot === '/proc' && !['linux', 'darwin'].includes(process.platform))) return undefined;
  const rootStart = start(backendPid, procRoot);
  const pids = collectSessionLineagePids(procRoot, [backendPid], { strict: true });
  if (!rootStart || !pids) return undefined;
  const runners: number[] = [];
  for (const pid of pids) {
    try {
      const exe = executable(pid, procRoot)?.replace(/ \(deleted\)$/, '');
      if (exe !== runnerExecutable.replace(/ \(deleted\)$/, '')) continue;
      const args = argv(pid, procRoot);
      if (!args) continue;
      // Compiled runner and source runner respectively. The kernel executable
      // check above is independent of this argv/session-shape check.
      const index = args.indexOf('__codex-app-runner');
      if ((index !== 1 && index !== 2) || args[index + 1] !== '--session-id' || args[index + 2] !== sessionId) continue;
      runners.push(pid);
    } catch { /* disappeared candidate */ }
  }
  if (runners.length !== 1) return undefined;
  const candidates: CodexAppProcessIdentity[] = [];
  for (const pid of pids) {
    try {
      if (parent(pid, procRoot) !== runners[0]) continue;
      const identity = captureCodexAppProcessIdentity(pid, procRoot);
      if (identity) candidates.push(identity);
    } catch { /* disappeared child */ }
  }
  return candidates.length === 1 && start(backendPid, procRoot) === rootStart
    ? verifyCodexAppProcessIdentity(candidates[0], backendPid, procRoot) : undefined;
}

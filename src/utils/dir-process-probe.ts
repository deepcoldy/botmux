/**
 * Which processes have their current directory inside a given directory.
 * Detection only — nothing here signals or kills a process.
 *
 * Linux reads every `/proc/<pid>/cwd`; a pid that vanished or belongs to
 * another user (EACCES) is skipped, since it cannot be told apart from "not in
 * the directory" and other users' processes cannot sit in this user's worktree
 * without it being shared anyway. macOS / other Unix run one bounded
 * `lsof -n -P -d cwd -Fpn` over all processes. When enumeration itself is
 * unavailable (no procfs, lsof missing, failed or timed out) the probe answers
 * `unknown` and callers must not treat the directory as unused.
 */
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { readdir, readFile, readlink } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { PROCESS_TABLE_MAX_BUFFER } from './exec-limits.js';

export type DirProcessProbe =
  | { status: 'ok'; pids: number[] }
  | { status: 'unknown'; error: string };

export interface DirProcessProbeOptions {
  platform?: NodeJS.Platform;
  procRoot?: string;
  /** Override for tests: resolves to lsof's stdout, rejects when unavailable. */
  runLsof?: () => Promise<string>;
}

const LSOF_TIMEOUT_MS = 5_000;

function insideAny(path: string, roots: readonly string[]): boolean {
  const target = path.endsWith(' (deleted)') ? path.slice(0, -' (deleted)'.length) : path;
  return roots.some(root => target === root || target.startsWith(root + sep));
}

function dirRoots(dir: string): string[] {
  const roots = new Set([resolve(dir)]);
  try { roots.add(realpathSync(dir)); } catch { /* gone — the resolved form is all we have */ }
  return [...roots];
}

/** Parse `lsof -Fpn` output: `p<pid>` opens a process set, `n<path>` names its cwd. */
export function parseLsofCwdOutput(out: string, dir: string): number[] {
  const roots = dirRoots(dir);
  const pids = new Set<number>();
  let pid: number | undefined;
  for (const line of out.split('\n')) {
    if (line.startsWith('p')) {
      const parsed = Number.parseInt(line.slice(1), 10);
      pid = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
    } else if (line.startsWith('n') && pid !== undefined && insideAny(line.slice(1), roots)) {
      pids.add(pid);
    }
  }
  return [...pids];
}

function defaultRunLsof(allFiles = false): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile('lsof', ['-n', '-P', '-w', ...(allFiles ? [] : ['-d', 'cwd']), '-Fpn'], {
      encoding: 'utf-8',
      timeout: LSOF_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: allFiles ? PROCESS_TABLE_MAX_BUFFER : 16 * 1024 * 1024,
    }, (error, stdout) => {
      // cwd-only discovery tolerates partial exit-1 output. A full listing used
      // as destructive zero-reference proof instead rejects EVERY nonzero exit.
      const code = (error as { code?: unknown } | null)?.code;
      if (error && (allFiles || !(code === 1 && stdout))) {
        rejectPromise(error);
        return;
      }
      resolvePromise(stdout);
    });
  });
}

function listProcPids(procRoot: string): string[] {
  return readdirSync(procRoot).filter(entry => /^\d+$/.test(entry));
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null | undefined)?.code;
}

/** ENOENT/ESRCH/ENOTDIR mean the process raced away; EACCES/EPERM mean the
 * evidence is unreadable. Only the latter is an incomplete proof. */
function isDeniedRead(error: unknown): boolean {
  const code = errnoCode(error);
  return code === 'EACCES' || code === 'EPERM';
}

/** ENOENT/ESRCH/ENOTDIR mean the proc entry (and thus the process) raced away. */
function isMissingProcEntry(error: unknown): boolean {
  const code = errnoCode(error);
  return code === 'ENOENT' || code === 'ESRCH' || code === 'ENOTDIR';
}

export type ProcEntryOwnership =
  | { exists: true; uid: number | undefined }
  | { exists: false };

export interface ProcEntryOwnershipDeps {
  readStatus?: (path: string) => string;
  statEntry?: (path: string) => { uid: number };
}

/** Real uid of a proc entry and whether the entry still exists. `/proc/<pid>/status`
 * keeps the Uid line readable even for a PR_SET_DUMPABLE=0 process whose
 * cwd/environ/fd are locked down; fall back to the proc directory owner (the
 * fake-proc tests have no status). A vanished entry is reported separately: a
 * pid that exits in the gap between a denied read and this lookup cannot hold
 * any reference, so its EACCES must not poison the zero-reference proof. */
export function procEntryOwnership(
  procRoot: string,
  pid: string,
  deps: ProcEntryOwnershipDeps = {},
): ProcEntryOwnership {
  const readStatus = deps.readStatus ?? (path => readFileSync(path, 'utf8'));
  const statEntry = deps.statEntry ?? (path => statSync(path));
  let statusUid: number | undefined;
  try {
    const status = readStatus(`${procRoot}/${pid}/status`);
    const line = status.split('\n').find(candidate => candidate.startsWith('Uid:'));
    const realUid = Number.parseInt(line?.slice(4).trim().split(/\s+/)[0] ?? '', 10);
    if (Number.isInteger(realUid)) statusUid = realUid;
  } catch { /* no status (fake proc) or transient denial: fall through to stat */ }
  try {
    const stat = statEntry(`${procRoot}/${pid}`);
    return { exists: true, uid: statusUid ?? stat.uid };
  } catch (error) {
    if (isMissingProcEntry(error)) return { exists: false };
    // The entry is still there; preserve any UID already parsed from status
    // (#5058), and otherwise leave uid undefined so callers fail closed.
    return { exists: true, uid: statusUid };
  }
}

/**
 * Safety classification of one denied per-process read. A denied read blocks
 * the zero-reference proof only while the denied process is still alive and
 * is owned by this user (or its ownership cannot be established). A pid that
 * raced away is harmless: it cannot reference the directory anymore.
 *
 * Non-root vs. `uid === 0` boundary (#5058): other non-root users cannot
 * traverse this user's 0700 scratch/Gateway directories, whereas a privileged
 * `uid === 0` process can technically bypass DAC via CAP_DAC_OVERRIDE. Even so,
 * non-root scanners deliberately tolerate `uid === 0` denials here: Linux hosts
 * always run system root daemons (PID 1 systemd, sshd, cron, etc.) whose
 * `/proc/<pid>/{environ,cwd,fd}` return EACCES to non-root callers, so marking
 * `uid === 0` denials as incomplete would force every non-root scan on Linux to
 * return `null` (`unknown`) and permanently disable cleanup.
 *
 * Pure so the fail-closed truth table is directly testable.
 */
export function deniedReadRequiresIncompleteProof(
  error: unknown,
  ownership: ProcEntryOwnership,
  myUid: number | undefined,
): boolean {
  if (!isDeniedRead(error)) return false;
  if (!ownership.exists) return false;
  return myUid === undefined || ownership.uid === undefined || ownership.uid === myUid;
}

export async function findProcessesWithCwdUnder(
  dir: string,
  opts: DirProcessProbeOptions = {},
): Promise<DirProcessProbe> {
  const platform = opts.platform ?? process.platform;
  if (platform === 'linux') {
    const procRoot = opts.procRoot ?? '/proc';
    let entries: string[];
    try {
      entries = listProcPids(procRoot);
    } catch (error) {
      return { status: 'unknown', error: error instanceof Error ? error.message : String(error) };
    }
    const roots = dirRoots(dir);
    const pids: number[] = [];
    for (const entry of entries) {
      let cwd: string;
      try { cwd = readlinkSync(`${procRoot}/${entry}/cwd`); } catch { continue; }
      if (insideAny(cwd, roots)) pids.push(Number(entry));
    }
    return { status: 'ok', pids };
  }
  try {
    return { status: 'ok', pids: parseLsofCwdOutput(await (opts.runLsof ?? defaultRunLsof)(), dir) };
  } catch (error) {
    return { status: 'unknown', error: error instanceof Error ? error.message : String(error) };
  }
}

/** Which of `needles` a live process references; null = cannot tell. */
export type LiveReferenceProbe = (needles: readonly string[]) => Promise<ReadonlySet<string> | null>;

export interface LiveReferenceProbeOptions {
  platform?: NodeJS.Platform;
  procRoot?: string;
  /** Override for tests: resolves to `ps`'s stdout, rejects when unavailable. */
  runPs?: () => Promise<string>;
  /** Override for tests: the pid whose own line proves environments are shown. */
  selfPid?: number;
  /** Full lsof path listing used off Linux to catch open files and FIFOs. */
  runLsof?: () => Promise<string>;
}

function defaultRunPs(): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    // macOS `-E` appends each process's start environment to its command line.
    execFile('ps', ['-E', '-ww', '-A', '-o', 'pid=,command='], {
      encoding: 'utf-8',
      timeout: LSOF_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: PROCESS_TABLE_MAX_BUFFER,
    }, (error, stdout) => (error ? rejectPromise(error) : resolvePromise(stdout)));
  });
}

const PROC_PROBE_YIELD_EVERY_PIDS = 16;
const PROC_FD_CHUNK_SIZE = 16;

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolvePromise => setImmediate(resolvePromise));
}

/**
 * Indexed needle matcher for {@link findLiveProcessReferences}.
 *
 * A host with thousands of scratch candidates and thousands of live processes
 * turns naive `for (pid) for (needle) blob.includes(needle) || openPaths.some(...)`
 * into O(pids × needles × fds) synchronous main-thread work. Grouping needles by
 * parent-directory prefix makes `blob` matching O(prefix-hits) and ancestor-set
 * lookup makes `cwd`/`fd` path matching O(path-depth), with exact substring and
 * prefix semantics preserved.
 */
interface NeedleMatcher {
  readonly total: number;
  matchBlob(blob: string, found: Set<string>): void;
  matchPath(rawPath: string, pathSep: string, stripDeleted: boolean, found: Set<string>): void;
}

function buildNeedleMatcher(needles: readonly string[]): NeedleMatcher {
  const unique = [...new Set(needles)];
  const prefixGroups = new Map<string, Map<number, Map<string, string>>>();
  const plainNeedles: string[] = [];
  const exactBySep = new Map<string, { exact: Set<string>; fallback: string[] }>();

  for (const needle of unique) {
    const lastSlash = needle.lastIndexOf('/');
    if (lastSlash > 0 && lastSlash < needle.length - 1) {
      const prefix = needle.slice(0, lastSlash + 1);
      const tail = needle.slice(lastSlash + 1);
      let byLen = prefixGroups.get(prefix);
      if (!byLen) {
        byLen = new Map();
        prefixGroups.set(prefix, byLen);
      }
      let tailMap = byLen.get(tail.length);
      if (!tailMap) {
        tailMap = new Map();
        byLen.set(tail.length, tailMap);
      }
      tailMap.set(tail, needle);
    } else {
      plainNeedles.push(needle);
    }
  }

  const getPathIndex = (pathSep: string) => {
    let index = exactBySep.get(pathSep);
    if (index) return index;
    const exact = new Set<string>();
    const fallback: string[] = [];
    for (const needle of unique) {
      if (needle.length === 0 || needle.endsWith(pathSep)) fallback.push(needle);
      else exact.add(needle);
    }
    index = { exact, fallback };
    exactBySep.set(pathSep, index);
    return index;
  };

  return {
    total: unique.length,
    matchBlob(blob: string, found: Set<string>): void {
      if (blob) {
        for (const [prefix, byLen] of prefixGroups) {
          let pos = blob.indexOf(prefix);
          while (pos !== -1) {
            const tailStart = pos + prefix.length;
            for (const [len, tailMap] of byLen) {
              if (tailStart + len > blob.length) continue;
              const hit = tailMap.get(blob.slice(tailStart, tailStart + len));
              if (hit !== undefined) found.add(hit);
            }
            pos = blob.indexOf(prefix, pos + 1);
          }
        }
      }
      for (const needle of plainNeedles) {
        if (!found.has(needle) && blob.includes(needle)) found.add(needle);
      }
    },
    matchPath(rawPath: string, pathSep: string, stripDeleted: boolean, found: Set<string>): void {
      if (!rawPath) return;
      const target = stripDeleted && rawPath.endsWith(' (deleted)')
        ? rawPath.slice(0, -' (deleted)'.length)
        : rawPath;
      const { exact, fallback } = getPathIndex(pathSep);
      if (exact.has(target)) found.add(target);
      for (let idx = target.indexOf(pathSep); idx !== -1; idx = target.indexOf(pathSep, idx + 1)) {
        if (idx === 0) continue;
        const ancestor = target.slice(0, idx);
        if (exact.has(ancestor)) found.add(ancestor);
      }
      for (const needle of fallback) {
        if (!found.has(needle) && (target === needle || target.startsWith(needle + pathSep))) {
          found.add(needle);
        }
      }
    },
  };
}

/**
 * Which of `needles` some live process still references: as a substring of
 * its argv or of the environment it was started with (TMPDIR=…, a bwrap bind
 * source, a Gateway socket path), as an open file/FIFO, or as its cwd. Linux
 * reads procfs including fd links; macOS / other Unix combine `ps -E` with a
 * full lsof path listing. Null when those views cannot be read: the caller must
 * not treat a directory as unused on that answer.
 */
export async function findLiveProcessReferences(
  needles: readonly string[],
  opts: LiveReferenceProbeOptions = {},
): Promise<Set<string> | null> {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux') {
    let listing: string;
    try { listing = await (opts.runPs ?? defaultRunPs)(); } catch { return null; }
    // A ps that ran but printed no environments would make every directory look
    // unused. Our own line must show ours (PATH=…) before an empty answer counts.
    const selfPid = String(opts.selfPid ?? process.pid);
    const selfLine = listing.split('\n').find(line => line.trimStart().split(/\s/, 1)[0] === selfPid);
    if (!selfLine?.includes('PATH=')) return null;
    let openFiles: string;
    try { openFiles = await (opts.runLsof ?? (() => defaultRunLsof(true)))(); }
    catch { return null; }
    const found = new Set<string>();
    const matcher = buildNeedleMatcher(needles);
    matcher.matchBlob(listing, found);
    if (found.size < matcher.total) matcher.matchBlob(openFiles, found);
    return found;
  }
  const procRoot = opts.procRoot ?? '/proc';
  let pids: string[];
  try { pids = (await readdir(procRoot)).filter(entry => /^\d+$/.test(entry)); } catch { return null; }
  const found = new Set<string>();
  const matcher = buildNeedleMatcher(needles);
  if (matcher.total === 0) return found;
  let observedAnyProcess = false;
  // A denied read from a process OWNED BY THIS USER means the evidence is
  // incomplete (e.g. PR_SET_DUMPABLE=0 / missing CAP_SYS_PTRACE): that process
  // may still hold a cwd/fd/environ reference to the private root, so a zero
  // result must be "unknown", never a proven-empty set. Denied reads from other
  // users (including system `uid === 0` daemons such as PID 1, which always
  // deny `/proc/<pid>/fd` to non-root scanners) stay tolerable: non-root users
  // cannot traverse 0700 roots, and failing closed on `uid === 0` would make
  // every non-root Linux scan return `null` (see deniedReadRequiresIncompleteProof).
  const myUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  let incompleteSameUser = false;
  const noteReadError = (error: unknown, pid: string): void => {
    if (!isDeniedRead(error)) return; // ENOENT/ESRCH = the process raced away
    const ownership = procEntryOwnership(procRoot, pid);
    if (deniedReadRequiresIncompleteProof(error, ownership, myUid)) incompleteSameUser = true;
  };
  for (let i = 0; i < pids.length; i++) {
    if (i > 0 && i % PROC_PROBE_YIELD_EVERY_PIDS === 0) await yieldToEventLoop();
    const pid = pids[i]!;
    let blob = '';
    // Each read is independent: a process may exit, or deny one file, midway.
    try { blob += await readFile(`${procRoot}/${pid}/cmdline`, 'utf8'); observedAnyProcess = true; }
    catch (error) { noteReadError(error, pid); }
    if (incompleteSameUser) return null;
    try { blob += `\0${await readFile(`${procRoot}/${pid}/environ`, 'utf8')}`; observedAnyProcess = true; }
    catch (error) { noteReadError(error, pid); }
    if (incompleteSameUser) return null;
    let cwd = '';
    try { cwd = await readlink(`${procRoot}/${pid}/cwd`); observedAnyProcess = true; }
    catch (error) { noteReadError(error, pid); }
    if (incompleteSameUser) return null;
    matcher.matchBlob(blob, found);
    if (cwd) matcher.matchPath(cwd, '/', false, found);
    if (found.size === matcher.total) break;
    try {
      const fds = await readdir(`${procRoot}/${pid}/fd`);
      observedAnyProcess = true;
      for (let offset = 0; offset < fds.length; offset += PROC_FD_CHUNK_SIZE) {
        const chunk = fds.slice(offset, offset + PROC_FD_CHUNK_SIZE);
        const settled = await Promise.allSettled(chunk.map(fd => readlink(`${procRoot}/${pid}/fd/${fd}`)));
        for (const result of settled) {
          if (result.status === 'fulfilled') {
            matcher.matchPath(result.value, sep, true, found);
          } else if (isDeniedRead(result.reason)) {
            // A vanished fd is a race; a denied read on a live same-user fd is not.
            noteReadError(result.reason, pid);
            if (incompleteSameUser) return null;
          }
        }
        if (found.size === matcher.total) break;
        if (offset + PROC_FD_CHUNK_SIZE < fds.length && ((offset / PROC_FD_CHUNK_SIZE) + 1) % 4 === 0) {
          await yieldToEventLoop();
        }
      }
    } catch (error) {
      noteReadError(error, pid); /* fd table unavailable */
      if (incompleteSameUser) return null;
    }
    if (found.size === matcher.total) break;
  }
  if (incompleteSameUser) return null;
  return observedAnyProcess ? found : null;
}

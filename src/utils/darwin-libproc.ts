import { execFile, execFileSync } from 'node:child_process';
import { accessSync, constants, readlinkSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

export const DARWIN_PROC_ALL_PIDS = 1;
export const DARWIN_PROC_UID_ONLY = 4;
export const DARWIN_PROC_PIDLISTFDS = 1;
export const DARWIN_PROC_PIDTBSDINFO = 3;
export const DARWIN_PROC_PIDT_SHORTBSDINFO = 13;
export const DARWIN_PROC_PIDFDSOCKETINFO = 3;
// XNU `PROC_PIDFDPIPEINFO` (bsd/sys/proc_info.h) is flavor 6 on every supported
// release (macOS 10.15–15). Its payload is `struct pipe_fdinfo`:
//   proc_fileinfo(24) + pipe_info { vinfo_stat(136); pipe_handle@136; ... }
// so the kernel writes 184 bytes and `pipe_handle` (a hash of the kernel
// `struct pipe`, identical for fds inheriting the same endpoint) is at abs 160.
export const DARWIN_PROC_PIDFDPIPEINFO = 6;
export const DARWIN_PIPE_FDINFO_SIZE = 184;
export const DARWIN_PIPE_HANDLE_OFFSET = 160;
export const DARWIN_PROX_FDTYPE_SOCKET = 2;
export const DARWIN_PROC_FP_SHARED = 1;
export const DARWIN_SOCKINFO_TCP = 2;
export const DARWIN_TCPS_ESTABLISHED = 4;
export const DARWIN_SZOMB = 5;
export const DARWIN_ESRCH = 3;

export const DARWIN_PROC_FDINFO_SIZE = 8;
export const DARWIN_PROC_BSDINFO_SIZE = 136;
export const DARWIN_PROC_BSDSHORTINFO_SIZE = 64;
export const DARWIN_SOCKET_FDINFO_SIZE = 792;
export const DARWIN_PROC_PIDPATHINFO_MAXSIZE = 4096;
export const DARWIN_PROC_PIDREGIONPATHINFO = 8;
export const DARWIN_PROC_REGIONWITHPATHINFO_SIZE = 1272;
export const DARWIN_CTL_KERN = 1;
export const DARWIN_KERN_PROCARGS2 = 49;

// A nonzero proc_pidinfo argument makes XNU look up zombies for
// PROC_PIDTBSDINFO / PROC_PIDT_SHORTBSDINFO (bsd/kern/proc_info.c:
// `if (arg) findzomb = 1` then `proc_find_zombref`). With arg 0 a zombie fails
// `proc_find` and the call returns ESRCH, so exit proofs must pass this flag.
const PROC_PIDINFO_INCLUDE_ZOMBIES = 1n;
const LIBSYSTEM_DYLIB_PATH = '/usr/lib/libSystem.B.dylib';
export const DARWIN_MAX_PID_BUFFER_BYTES = 4 * 1024 * 1024;
export const DARWIN_MAX_FD_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_PROCARGS_BYTES = 8 * 1024 * 1024;
const DARWIN_MAX_I32 = 0x7fff_ffff;
const DARWIN_MAX_U32 = 0xffff_ffff;
const DARWIN_MAX_U64 = 0xffff_ffff_ffff_ffffn;
const DARWIN_MAX_USEC = 999_999n;

function isValidDarwinPid(pid: number, minPid = 1): boolean {
  return Number.isSafeInteger(pid) && pid >= minPid && pid <= DARWIN_MAX_I32;
}

function isValidDarwinFd(fd: number): boolean {
  return Number.isSafeInteger(fd) && fd >= 0 && fd <= DARWIN_MAX_I32;
}

function isValidDarwinUid(uid: number): boolean {
  return Number.isSafeInteger(uid) && uid >= 0 && uid <= DARWIN_MAX_U32;
}

function isValidDarwinU32(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= DARWIN_MAX_U32;
}

function isValidDarwinNonNegativeI32(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= DARWIN_MAX_I32;
}

function isSafeAbsolutePath(candidate: string): boolean {
  return candidate.length > 0 && !candidate.includes('\0') && isAbsolute(candidate);
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

export interface DarwinProcessBsdInfo {
  pid: number;
  ppid: number;
  uid: number;
  status: number;
  comm: string;
  name: string;
  startTvsec: bigint;
  startTvusec: bigint;
}

export interface DarwinProcessParentInfo {
  pid: number;
  ppid: number;
  status: number;
}

export interface DarwinSocketFdEntry {
  fd: number;
  /** Kernel fileglob `fg_count > 1` (`PROC_FP_SHARED`). */
  shared: boolean;
  inode: bigint;
  pcb: bigint;
  family: number;
  kind: number;
  localPort: number;
  remotePort: number;
  tcpState: number;
}

export interface DarwinProcArgs {
  execPath: string;
  argv: string[];
  env: Record<string, string>;
}

/** Same inherited pipe endpoint, not its peer endpoint. */
export function parseDarwinPipeFdIdentity(buf: Uint8Array): string | undefined {
  if (buf.byteLength < DARWIN_PIPE_FDINFO_SIZE) return undefined;
  const handle = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
    .getBigUint64(DARWIN_PIPE_HANDLE_OFFSET, true);
  return handle === 0n ? undefined : 'pipe:' + handle;
}

/** File identity from the mapped vnode, NOT stat(proc_pidpath(pid)). */
export interface DarwinExecutableVnode {
  path: string;
  dev: string;
  ino: string;
  unlinked?: true;
}

export interface DarwinExecutableImage extends DarwinExecutableVnode {
  pid: number;
  procStart: string;
}

export interface DarwinLibprocProvider {
  listAllPids(): number[] | undefined;
  listUserPids?(uid: number): number[] | undefined;
  readExecutableVnode?(pid: number): DarwinExecutableVnode | undefined;
  /** `includeZombie` forwards the nonzero proc_pidinfo arg the kernel needs to
   *  resolve SZOMB processes; the default arg 0 makes a zombie return ESRCH. */
  readProcessBsdInfo(pid: number, includeZombie?: boolean): DarwinProcessBsdInfo | undefined;
  /**
   * PROC_PIDT_SHORTBSDINFO is readable across UIDs and used for complete parent enumeration.
   * Returns `'gone'` only when the kernel confirms `ESRCH` (process exited and was reaped);
   * returns `undefined` on any permission/truncation/unknown error so strict callers fail closed.
   */
  readProcessParentInfo?(pid: number): DarwinProcessParentInfo | 'gone' | undefined;
  listProcessSocketFds(pid: number): number[] | 'overflow' | undefined;
  readProcessSocketFdInfo(pid: number, fd: number): DarwinSocketFdEntry | undefined;
  readProcessPipeFdIdentity?(pid: number, fd: number): string | undefined;
  readProcessPath(pid: number): string | undefined;
  readProcessArgsAndEnv(pid: number): DarwinProcArgs | undefined;
}

/**
 * Public LP64 XNU proc_regionwithpathinfo: region=96, vnode_info=152,
 * path=1024. Only a regular, file-backed first mapping supplies evidence.
 * The caller must bracket PID birth and check the path or a proven unlink.
 */
export function parseDarwinExecutableVnode(buf: Uint8Array): DarwinExecutableVnode | undefined {
  if (buf.byteLength !== DARWIN_PROC_REGIONWITHPATHINFO_SIZE) return undefined;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.getBigUint64(88, true) === 0n || view.getInt32(232, true) !== 1
    || (view.getUint16(100, true) & 0xf000) !== 0x8000) return undefined;
  const end = buf.indexOf(0, 248);
  if (end <= 248 || end >= buf.byteLength) return undefined;
  const path = utf8Decoder.decode(buf.subarray(248, end));
  const ino = view.getBigUint64(104, true);
  if (!path.startsWith('/') || ino === 0n) return undefined;
  // vinfo_stat.vst_nlink follows vst_mode, before the 64-bit inode.
  return { path, dev: String(view.getUint32(96, true)), ino: String(ino),
    ...(view.getUint16(102, true) === 0 ? { unlinked: true } : {}) };
}

/** One same-user mapped executable, bracketed against PID reuse and exec.
 * Unlike the cleanup inventory this does not depend on unrelated processes
 * being readable. It never consults application argv/environment. */
export function collectDarwinExecutableImage(
  provider: DarwinLibprocProvider,
  pid: number,
  uid: number,
  options: { allowUnlinked?: boolean } = {},
): DarwinExecutableImage | undefined {
  if (!isValidDarwinPid(pid, 2) || !isValidDarwinUid(uid)
    || !provider.readExecutableVnode) return undefined;
  const before = provider.readProcessBsdInfo(pid);
  if (!before || before.uid !== uid || before.status === DARWIN_SZOMB) return undefined;
  const path = provider.readProcessPath(pid);
  const vnode = provider.readExecutableVnode(pid);
  const recheckedVnode = provider.readExecutableVnode(pid);
  const recheckedPath = provider.readProcessPath(pid);
  const after = provider.readProcessBsdInfo(pid);
  if (!after || after.uid !== uid || after.status === DARWIN_SZOMB
    || before.startTvsec !== after.startTvsec || before.startTvusec !== after.startTvusec
    || !vnode || !recheckedVnode || recheckedPath !== path
    || (path ? vnode.path !== path : !options.allowUnlinked || !vnode.unlinked || !recheckedVnode.unlinked)
    || vnode.path !== recheckedVnode.path || vnode.dev !== recheckedVnode.dev
    || vnode.ino !== recheckedVnode.ino) return undefined;
  return { ...vnode, pid, procStart: formatDarwinProcessStartIdentity(before) };
}

function processDefinitelyGone(pid: number): boolean {
  if (!isValidDarwinPid(pid, 1)) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

/**
 * Complete evidence for the selected user's readable native processes, or
 * unknown. A failed/partial scan is never an empty result. No argv/env reads.
 * Unsupported mappings and PID/exec changes deliberately keep cleanup blocked.
 */
export function collectDarwinUserExecutableImages(
  provider: DarwinLibprocProvider,
  uid: number,
  excludePid: number,
  gone: (pid: number) => boolean = processDefinitelyGone,
): DarwinExecutableImage[] | undefined {
  if (!isValidDarwinUid(uid) || !isValidDarwinPid(excludePid, 1) || !provider.listUserPids || !provider.readExecutableVnode) return undefined;
  const pids = provider.listUserPids(uid);
  // The live caller belongs to this UID. Its absence cannot be accepted as a
  // complete inventory (in particular, a failed zero-byte read is not empty).
  if (!pids || !pids.includes(excludePid)) return undefined;
  const images: DarwinExecutableImage[] = [];
  for (const pid of new Set(pids)) {
    if (!isValidDarwinPid(pid, 1)) return undefined;
    if (pid === excludePid) continue;
    const before = provider.readProcessBsdInfo(pid);
    if (!before) {
      const parent = provider.readProcessParentInfo?.(pid);
      if (parent === 'gone' || parent?.status === DARWIN_SZOMB || gone(pid)) continue;
      return undefined;
    }
    if (before.status === DARWIN_SZOMB) continue;
    if (before.uid !== uid) return undefined;
    const path = provider.readProcessPath(pid);
    const vnode = provider.readExecutableVnode(pid);
    // exec preserves PID and process birth, and may reuse the same pathname.
    // Recheck the mapped object, not just the path and birth tuple.
    const recheckedVnode = provider.readExecutableVnode(pid);
    const recheckedPath = provider.readProcessPath(pid);
    const after = provider.readProcessBsdInfo(pid);
    if (!after) {
      const parent = provider.readProcessParentInfo?.(pid);
      if (parent === 'gone' || parent?.status === DARWIN_SZOMB || gone(pid)) continue;
      return undefined;
    }
    if (after.status === DARWIN_SZOMB) continue;
    if (after.uid !== uid || before.startTvsec !== after.startTvsec || before.startTvusec !== after.startTvusec
      || !path || !vnode || !recheckedVnode || vnode.path !== path || recheckedPath !== path
      || vnode.path !== recheckedVnode.path || vnode.dev !== recheckedVnode.dev || vnode.ino !== recheckedVnode.ino) return undefined;
    images.push({ ...vnode, pid, procStart: formatDarwinProcessStartIdentity(before) });
  }
  return images;
}

/**
 * Canonical microsecond process-birth identity on Darwin derived directly from
 * XNU `proc_bsdinfo` `(pbi_start_tvsec, pbi_start_tvusec)`.
 */
const LSTART_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const LSTART_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** Resolve the host zone used by ps when its scrubbed child environment omits TZ. */
export function readPosixSystemTimeZone(linkTarget?: string): string | undefined {
  try {
    // On macOS /etc/localtime links to /var/db/timezone/zoneinfo/<Area>/<Location>.
    // Linux test hosts use the same conventional zoneinfo suffix.
    const target = linkTarget ?? readlinkSync('/etc/localtime', 'utf8');
    const match = /(?:^|\/)zoneinfo\/([A-Za-z0-9_./+-]+)$/.exec(target);
    const zone = match?.[1];
    if (!zone || zone.startsWith('/') || zone.endsWith('/')
      || zone.split('/').some(segment => !segment || segment === '.' || segment === '..')) {
      return undefined;
    }
    return zone;
  } catch {
    return undefined;
  }
}

function formatDarwinProcessLstartInZone(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    year: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const day = String(Number(values.day)).padStart(2, ' ');
  return `${values.weekday} ${values.month} ${day} ${values.hour}:${values.minute}:${values.second} ${values.year}`;
}

/**
 * Format XNU `proc_bsdinfo.pbi_start_tvsec` to match POSIX `LANG=C ps -o lstart=`
 * (`ctime(3)` layout: `Day Mon DD HH:MM:SS YYYY`, space-padding single-digit days).
 * `timeZone` accepts UTC0 or an IANA zone; omitted uses the runtime's local zone.
 */
export function formatDarwinProcessLstart(
  startTvsec: bigint,
  timeZone?: string,
): string {
  const date = new Date(Number(startTvsec) * 1000);
  if (Number.isNaN(date.getTime())) {
    throw new RangeError(`Invalid Darwin process start timestamp: ${startTvsec}`);
  }
  if (timeZone && timeZone !== 'UTC0') return formatDarwinProcessLstartInZone(date, timeZone);
  const utc = timeZone === 'UTC0';
  const dow = LSTART_DAYS[utc ? date.getUTCDay() : date.getDay()];
  const mon = LSTART_MONTHS[utc ? date.getUTCMonth() : date.getMonth()];
  const day = String(utc ? date.getUTCDate() : date.getDate()).padStart(2, ' ');
  const hh = String(utc ? date.getUTCHours() : date.getHours()).padStart(2, '0');
  const mm = String(utc ? date.getUTCMinutes() : date.getMinutes()).padStart(2, '0');
  const ss = String(utc ? date.getUTCSeconds() : date.getSeconds()).padStart(2, '0');
  const year = utc ? date.getUTCFullYear() : date.getFullYear();
  return `${dow} ${mon} ${day} ${hh}:${mm}:${ss} ${year}`;
}

export function formatDarwinProcessStartIdentity(
  info: Pick<DarwinProcessBsdInfo, 'startTvsec' | 'startTvusec'>,
): string {
  return `${info.startTvsec}.${info.startTvusec.toString().padStart(6, '0')}`;
}

/** `in_sockinfo` stores TCP/UDP ports in network byte order inside the low 16 bits of an `int32`. */
export function decodeDarwinNetworkPort(raw: number): number {
  return ((raw & 0xff) << 8) | ((raw >>> 8) & 0xff);
}

function decodeCString(buf: Uint8Array, offset: number, maxLen: number): string {
  const limit = Math.min(buf.length, offset + maxLen);
  let end = offset;
  while (end < limit && buf[end] !== 0) end++;
  return utf8Decoder.decode(buf.subarray(offset, end));
}

/** Parse XNU `struct proc_bsdinfo` (136 bytes on both arm64 and x86_64 Darwin). */
export function parseDarwinProcessBsdInfo(pid: number, buf: Uint8Array): DarwinProcessBsdInfo | undefined {
  if (!isValidDarwinPid(pid, 1) || buf.byteLength < DARWIN_PROC_BSDINFO_SIZE) {
    return undefined;
  }
  const view = new DataView(buf.buffer, buf.byteOffset, DARWIN_PROC_BSDINFO_SIZE);
  const status = view.getUint32(4, true);
  const ppid = view.getUint32(16, true);
  const uid = view.getUint32(20, true);
  const comm = decodeCString(buf, 48, 16);
  const name = decodeCString(buf, 64, 32);
  const startTvsec = view.getBigUint64(120, true);
  const startTvusec = view.getBigUint64(128, true);
  return { pid, ppid, uid, status, comm, name, startTvsec, startTvusec };
}

/** Parse the cross-UID-readable `proc_bsdshortinfo` parent/status subset. */
export function parseDarwinProcessParentInfo(pid: number, buf: Uint8Array): DarwinProcessParentInfo | undefined {
  if (!isValidDarwinPid(pid, 1) || buf.byteLength < DARWIN_PROC_BSDSHORTINFO_SIZE) {
    return undefined;
  }
  const view = new DataView(buf.buffer, buf.byteOffset, DARWIN_PROC_BSDSHORTINFO_SIZE);
  return { pid, ppid: view.getUint32(4, true), status: view.getUint32(12, true) };
}

/** Extract socket file descriptors from a `PROC_PIDLISTFDS` `proc_fdinfo[]` buffer. */
export function parseDarwinSocketFdList(buf: Uint8Array): number[] {
  const usable = buf.byteLength - (buf.byteLength % DARWIN_PROC_FDINFO_SIZE);
  if (usable <= 0) return [];
  const view = new DataView(buf.buffer, buf.byteOffset, usable);
  const out: number[] = [];
  for (let offset = 0; offset < usable; offset += DARWIN_PROC_FDINFO_SIZE) {
    const fd = view.getInt32(offset, true);
    const fdType = view.getUint32(offset + 4, true);
    if (fd >= 0 && fdType === DARWIN_PROX_FDTYPE_SOCKET) {
      out.push(fd);
    }
  }
  return out;
}

/** Parse XNU `struct socket_fdinfo` (792 bytes on both arm64 and x86_64 Darwin). */
export function parseDarwinSocketFdInfo(fd: number, buf: Uint8Array): DarwinSocketFdEntry | undefined {
  if (!isValidDarwinFd(fd) || buf.byteLength < DARWIN_SOCKET_FDINFO_SIZE) {
    return undefined;
  }
  const view = new DataView(buf.buffer, buf.byteOffset, DARWIN_SOCKET_FDINFO_SIZE);
  const fiStatus = view.getUint32(4, true);
  const inode = view.getBigUint64(32, true);
  const pcb = view.getBigUint64(168, true);
  const family = view.getInt32(184, true);
  const kind = view.getInt32(256, true);
  const remotePort = decodeDarwinNetworkPort(view.getInt32(264, true));
  const localPort = decodeDarwinNetworkPort(view.getInt32(268, true));
  const tcpState = view.getInt32(344, true);
  return {
    fd,
    shared: (fiStatus & DARWIN_PROC_FP_SHARED) !== 0,
    inode,
    pcb,
    family,
    kind,
    localPort,
    remotePort,
    tcpState,
  };
}

function sameDarwinSocketConnection(a: DarwinSocketFdEntry, b: DarwinSocketFdEntry): boolean {
  return a.pcb === b.pcb
    && a.inode === b.inode
    && a.family === b.family
    && a.kind === b.kind
    && a.localPort === b.localPort
    && a.remotePort === b.remotePort
    && a.tcpState === b.tcpState
    && a.shared === b.shared;
}

/**
 * Parse XNU `KERN_PROCARGS2` sysctl payload:
 *   int32 argc | exec_path\0 | \0* alignment | argv[0..argc-1] | envp[...] | \0 | apple[...]
 */
export function parseDarwinProcArgs2(buf: Uint8Array): DarwinProcArgs | undefined {
  if (buf.byteLength < 5) return undefined;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const argc = view.getInt32(0, true);
  if (argc < 0 || argc > 262_144) return undefined;

  let execEnd = 4;
  while (execEnd < buf.byteLength && buf[execEnd] !== 0) execEnd++;
  if (execEnd >= buf.byteLength) return undefined;
  const execPath = utf8Decoder.decode(buf.subarray(4, execEnd));

  // XNU aligns `exec_path\0` on the LP64 user stack to 8-byte pointer width
  // relative to `exec_path` start (offset 4). Advance across that exact padded
  // slot so an empty `argv[0]` (`""`, whose NUL terminator sits at `pos`) is
  // preserved rather than swallowed as alignment padding.
  const execBytesWithNul = (execEnd - 4) + 1;
  const alignedExecBytes = (execBytesWithNul + 7) & ~7;
  let pos = 4 + alignedExecBytes;
  if (pos > buf.byteLength) return undefined;
  for (let pad = execEnd; pad < pos; pad++) {
    if (buf[pad] !== 0) return undefined;
  }

  const argv: string[] = [];
  for (let i = 0; i < argc; i++) {
    if (pos > buf.byteLength) return undefined;
    let end = pos;
    while (end < buf.byteLength && buf[end] !== 0) end++;
    if (end >= buf.byteLength) return undefined;
    argv.push(utf8Decoder.decode(buf.subarray(pos, end)));
    pos = end + 1;
  }

  // Environment entries follow immediately until the empty-string NUL separator
  // that precedes XNU's internal `apple[]` vector (`security_config=...`, etc.).
  const env: Record<string, string> = {};
  while (pos < buf.byteLength) {
    if (buf[pos] === 0) break;
    let end = pos;
    while (end < buf.byteLength && buf[end] !== 0) end++;
    if (end >= buf.byteLength) return undefined;
    const entry = utf8Decoder.decode(buf.subarray(pos, end));
    const eq = entry.indexOf('=');
    if (eq > 0) {
      Object.defineProperty(env, entry.slice(0, eq), {
        value: entry.slice(eq + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    pos = end + 1;
  }

  return { execPath, argv, env };
}

function isBunRuntime(): boolean {
  // @ts-ignore — Bun global is absent under Node/tsc.
  return typeof Bun !== 'undefined';
}

interface BunFfiSymbols {
  ptr: (buf: ArrayBufferView) => unknown;
  toArrayBuffer?: (ptr: unknown, byteOffset: number, byteLength: number) => ArrayBuffer;
  __error?: () => unknown;
  proc_listpids: (type: number, typeinfo: number, buffer: unknown, buffersize: number) => number;
  proc_pidinfo: (pid: number, flavor: number, arg: bigint, buffer: unknown, buffersize: number) => number;
  proc_pidfdinfo: (pid: number, fd: number, flavor: number, buffer: unknown, buffersize: number) => number;
  proc_pidpath: (pid: number, buffer: unknown, buffersize: number) => number;
  sysctl: (
    name: unknown,
    namelen: number,
    oldp: unknown,
    oldlenp: unknown,
    newp: unknown,
    newlen: number,
  ) => number;
}

let cachedBunFfi: BunFfiSymbols | null | undefined;

function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export type DarwinFdBufferReadResult =
  | { status: 'ok'; bytes: Uint8Array }
  | { status: 'unavailable' }
  | { status: 'overflow' };

/**
 * Grow a `PROC_PIDLISTFDS` buffer up to `maxBytes` (default 8 MiB).
 * If `maxBytes` is completely filled (`got >= cap`), `proc_pidinfo` may have
 * truncated the descriptor table: return `'overflow'` BEFORE doubling `cap` so
 * callers fail the scan closed instead of parsing a partial FD prefix.
 */
export function readDarwinFdBufferWithCap(
  estimated: number,
  readInto: (buf: Uint8Array) => number,
  maxBytes = DARWIN_MAX_FD_BUFFER_BYTES,
): DarwinFdBufferReadResult {
  if (
    !Number.isSafeInteger(estimated)
    || estimated <= 0
    || estimated > DARWIN_MAX_I32
    || !Number.isSafeInteger(maxBytes)
    || maxBytes < DARWIN_PROC_FDINFO_SIZE
    || maxBytes > DARWIN_MAX_I32
  ) {
    return { status: 'unavailable' };
  }
  const maxAligned = maxBytes - (maxBytes % DARWIN_PROC_FDINFO_SIZE);
  let cap = Math.max(estimated + 256, 1_024);
  cap += (DARWIN_PROC_FDINFO_SIZE - (cap % DARWIN_PROC_FDINFO_SIZE)) % DARWIN_PROC_FDINFO_SIZE;
  if (cap > maxAligned) cap = maxAligned;
  for (;;) {
    const buf = new Uint8Array(cap);
    const got = readInto(buf);
    if (!Number.isSafeInteger(got) || got < 0 || got > buf.byteLength) return { status: 'unavailable' };
    if (got === 0) return { status: 'ok', bytes: buf.subarray(0, 0) };
    if (got % DARWIN_PROC_FDINFO_SIZE !== 0) return { status: 'unavailable' };
    if (got < buf.byteLength) {
      return { status: 'ok', bytes: buf.subarray(0, got) };
    }
    if (cap >= maxAligned) {
      return { status: 'overflow' };
    }
    cap = Math.min(cap * 2, maxAligned);
  }
}

function getBunFfiSymbols(): BunFfiSymbols | null {
  if (cachedBunFfi !== undefined) return cachedBunFfi;
  // On macOS 11+, `/usr/lib/libSystem.B.dylib` lives in the dyld shared cache
  // with no filesystem copy (`existsSync` is false); let `dlopen` decide.
  if (!isBunRuntime() || process.platform !== 'darwin') {
    cachedBunFfi = null;
    return null;
  }
  try {
    const require = createRequire(import.meta.url);
    const { dlopen, ptr, toArrayBuffer } = require('bun:ffi') as {
      dlopen: (path: string, defs: Record<string, { args: string[]; returns: string }>) => {
        symbols: Omit<BunFfiSymbols, 'ptr' | 'toArrayBuffer'>;
      };
      ptr: (buf: ArrayBufferView) => unknown;
      toArrayBuffer?: (pointer: unknown, byteOffset: number, byteLength: number) => ArrayBuffer;
    };
    const lib = dlopen(LIBSYSTEM_DYLIB_PATH, {
      __error: { args: [], returns: 'ptr' },
      proc_listpids: { args: ['u32', 'u32', 'ptr', 'i32'], returns: 'i32' },
      proc_pidinfo: { args: ['i32', 'i32', 'u64', 'ptr', 'i32'], returns: 'i32' },
      proc_pidfdinfo: { args: ['i32', 'i32', 'i32', 'ptr', 'i32'], returns: 'i32' },
      proc_pidpath: { args: ['i32', 'ptr', 'u32'], returns: 'i32' },
      sysctl: { args: ['ptr', 'u32', 'ptr', 'ptr', 'ptr', 'usize'], returns: 'i32' },
    });
    cachedBunFfi = { ptr, toArrayBuffer, ...lib.symbols };
    return cachedBunFfi;
  } catch {
    cachedBunFfi = null;
    return null;
  }
}

function createBunInProcessProvider(ffi: BunFfiSymbols): DarwinLibprocProvider {
  const bsdScratch = new Uint8Array(DARWIN_PROC_BSDINFO_SIZE);
  const shortBsdScratch = new Uint8Array(DARWIN_PROC_BSDSHORTINFO_SIZE);
  const sockScratch = new Uint8Array(DARWIN_SOCKET_FDINFO_SIZE);
  const pathScratch = new Uint8Array(DARWIN_PROC_PIDPATHINFO_MAXSIZE);
  const mibScratch = new Int32Array(3);
  const sizeScratch = new BigUint64Array(1);
  const regionScratch = new Uint8Array(DARWIN_PROC_REGIONWITHPATHINFO_SIZE);

  const listPids = (type: number, typeinfo: number): number[] | undefined => {
    if (!isValidDarwinU32(type) || !isValidDarwinU32(typeinfo)) return undefined;
    const estimated = ffi.proc_listpids(type, typeinfo, null, 0);
    if (!Number.isSafeInteger(estimated) || estimated <= 0 || estimated > DARWIN_MAX_I32) return undefined;
    const maxAligned = DARWIN_MAX_PID_BUFFER_BYTES - (DARWIN_MAX_PID_BUFFER_BYTES % 4);
    let cap = Math.max(estimated * 2, 16_384);
    const rem = cap % 4;
    if (rem !== 0) cap += 4 - rem;
    if (!Number.isSafeInteger(cap) || cap > maxAligned) cap = maxAligned;
    for (;;) {
      const buf = new Uint8Array(cap);
      const bytes = ffi.proc_listpids(type, typeinfo, ffi.ptr(buf), buf.byteLength);
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes % 4 !== 0) return undefined;
      if (bytes === 0) return [];
      if (bytes >= buf.byteLength || bytes > buf.byteLength - 4) {
        if (cap >= maxAligned) return undefined;
        cap = Math.min(cap * 2, maxAligned);
        cap -= cap % 4;
        continue;
      }
      const count = Math.floor(bytes / 4);
      const view = new DataView(buf.buffer, buf.byteOffset, count * 4);
      const seen = new Set<number>();
      const pids: number[] = [];
      for (let i = 0; i < count; i++) {
        const pid = view.getInt32(i * 4, true);
        if (pid > 0 && !seen.has(pid)) {
          seen.add(pid);
          pids.push(pid);
        }
      }
      return pids;
    }
  };

  let errnoView: Int32Array | null = null;
  try {
    const errPtr = ffi.__error?.();
    if (errPtr && ffi.toArrayBuffer) {
      errnoView = new Int32Array(ffi.toArrayBuffer(errPtr, 0, 4));
    }
  } catch {
    errnoView = null;
  }

  return {
    listAllPids: () => listPids(DARWIN_PROC_ALL_PIDS, 0),
    listUserPids: uid => (isValidDarwinUid(uid) ? listPids(DARWIN_PROC_UID_ONLY, uid) : undefined),
    readExecutableVnode(pid): DarwinExecutableVnode | undefined {
      if (!isValidDarwinPid(pid, 1)) return undefined;
      regionScratch.fill(0);
      const got = ffi.proc_pidinfo(pid, DARWIN_PROC_PIDREGIONPATHINFO, 0n, ffi.ptr(regionScratch), regionScratch.length);
      return got === regionScratch.length ? parseDarwinExecutableVnode(regionScratch) : undefined;
    },

    readProcessBsdInfo(pid: number, includeZombie = false): DarwinProcessBsdInfo | undefined {
      if (!isValidDarwinPid(pid, 1)) return undefined;
      bsdScratch.fill(0);
      const got = ffi.proc_pidinfo(
        pid,
        DARWIN_PROC_PIDTBSDINFO,
        includeZombie ? PROC_PIDINFO_INCLUDE_ZOMBIES : 0n,
        ffi.ptr(bsdScratch),
        DARWIN_PROC_BSDINFO_SIZE,
      );
      if (got !== DARWIN_PROC_BSDINFO_SIZE) return undefined;
      return parseDarwinProcessBsdInfo(pid, bsdScratch);
    },

    readProcessParentInfo(pid: number): DarwinProcessParentInfo | 'gone' | undefined {
      if (!isValidDarwinPid(pid, 1)) return undefined;
      shortBsdScratch.fill(0);
      if (errnoView) errnoView[0] = 0;
      const got = ffi.proc_pidinfo(
        pid,
        DARWIN_PROC_PIDT_SHORTBSDINFO,
        PROC_PIDINFO_INCLUDE_ZOMBIES,
        ffi.ptr(shortBsdScratch),
        DARWIN_PROC_BSDSHORTINFO_SIZE,
      );
      const err = got <= 0 && errnoView ? errnoView[0] : 0;
      if (got !== DARWIN_PROC_BSDSHORTINFO_SIZE) {
        return got <= 0 && err === DARWIN_ESRCH ? 'gone' : undefined;
      }
      return parseDarwinProcessParentInfo(pid, shortBsdScratch);
    },

    listProcessSocketFds(pid: number): number[] | 'overflow' | undefined {
      if (!isValidDarwinPid(pid, 1)) return undefined;
      const estimated = ffi.proc_pidinfo(pid, DARWIN_PROC_PIDLISTFDS, 0n, null, 0);
      if (!Number.isSafeInteger(estimated) || estimated <= 0 || estimated > DARWIN_MAX_I32) return undefined;
      const read = readDarwinFdBufferWithCap(
        estimated,
        buf => ffi.proc_pidinfo(pid, DARWIN_PROC_PIDLISTFDS, 0n, ffi.ptr(buf), buf.byteLength),
      );
      if (read.status === 'overflow') return 'overflow';
      if (read.status !== 'ok') return undefined;
      return parseDarwinSocketFdList(read.bytes);
    },

    readProcessSocketFdInfo(pid: number, fd: number): DarwinSocketFdEntry | undefined {
      if (!isValidDarwinPid(pid, 1) || !isValidDarwinFd(fd)) return undefined;
      sockScratch.fill(0);
      const got = ffi.proc_pidfdinfo(
        pid,
        fd,
        DARWIN_PROC_PIDFDSOCKETINFO,
        ffi.ptr(sockScratch),
        DARWIN_SOCKET_FDINFO_SIZE,
      );
      if (got !== DARWIN_SOCKET_FDINFO_SIZE) return undefined;
      return parseDarwinSocketFdInfo(fd, sockScratch);
    },

    readProcessPipeFdIdentity(pid: number, fd: number): string | undefined {
      if (!isValidDarwinPid(pid, 2) || !isValidDarwinFd(fd)) return undefined;
      const buf = new Uint8Array(DARWIN_PIPE_FDINFO_SIZE);
      const got = ffi.proc_pidfdinfo(pid, fd, DARWIN_PROC_PIDFDPIPEINFO, ffi.ptr(buf), buf.length);
      return got === DARWIN_PIPE_FDINFO_SIZE ? parseDarwinPipeFdIdentity(buf) : undefined;
    },

    readProcessPath(pid: number): string | undefined {
      if (!isValidDarwinPid(pid, 1)) return undefined;
      pathScratch.fill(0);
      const got = ffi.proc_pidpath(pid, ffi.ptr(pathScratch), DARWIN_PROC_PIDPATHINFO_MAXSIZE);
      if (got <= 0 || got >= DARWIN_PROC_PIDPATHINFO_MAXSIZE) return undefined;
      return decodeCString(pathScratch, 0, got);
    },

    readProcessArgsAndEnv(pid: number): DarwinProcArgs | undefined {
      if (!isValidDarwinPid(pid, 1)) return undefined;
      mibScratch[0] = DARWIN_CTL_KERN;
      mibScratch[1] = DARWIN_KERN_PROCARGS2;
      mibScratch[2] = pid;
      sizeScratch[0] = 0n;
      if (ffi.sysctl(ffi.ptr(mibScratch), 3, null, ffi.ptr(sizeScratch), null, 0) !== 0) {
        return undefined;
      }
      if (sizeScratch[0] < 5n || sizeScratch[0] > BigInt(MAX_PROCARGS_BYTES)) {
        return undefined;
      }
      const expected = Number(sizeScratch[0]);
      const alloc = Math.min(expected + 4_096, MAX_PROCARGS_BYTES);
      const buf = new Uint8Array(alloc);
      sizeScratch[0] = BigInt(alloc);
      if (ffi.sysctl(ffi.ptr(mibScratch), 3, ffi.ptr(buf), ffi.ptr(sizeScratch), null, 0) !== 0) {
        return undefined;
      }
      if (sizeScratch[0] < 5n || sizeScratch[0] > BigInt(buf.byteLength)) return undefined;
      const used = Number(sizeScratch[0]);
      return parseDarwinProcArgs2(buf.subarray(0, used));
    },
  };
}

let cachedBunExecutable: string | null | undefined;

function resolveBunExecutableForNodeBridge(): string | null {
  if (cachedBunExecutable !== undefined) return cachedBunExecutable;
  if (process.platform !== 'darwin') {
    cachedBunExecutable = null;
    return null;
  }
  const candidates: string[] = [];
  const envBunBin = process.env.BUN_BIN;
  if (envBunBin && isSafeAbsolutePath(envBunBin)) candidates.push(envBunBin);
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!isSafeAbsolutePath(dir)) continue;
    const candidate = join(dir, 'bun');
    if (isSafeAbsolutePath(candidate)) candidates.push(candidate);
  }
  try {
    const home = homedir();
    if (isSafeAbsolutePath(home)) {
      const candidate = join(home, '.bun', 'bin', 'bun');
      if (isSafeAbsolutePath(candidate)) candidates.push(candidate);
    }
  } catch { /* homedir unavailable */ }
  for (const candidate of candidates) {
    if (isSafeAbsolutePath(candidate) && isExecutableFile(candidate)) {
      cachedBunExecutable = candidate;
      return candidate;
    }
  }
  cachedBunExecutable = null;
  return null;
}

/**
 * Self-contained Bun FFI helper script used ONLY when BotMux code runs under
 * Node.js on macOS (e.g. vitest workers or `node dist/cli.js`), since Node has
 * no built-in FFI while production compiled binaries and `bun test` run in Bun
 * and use the zero-subprocess in-process `dlopen` provider above.
 */
/** @internal Exported so tests can execute the embedded bridge with a mock libproc. */
export const NODE_BUN_BRIDGE_SCRIPT = `
import { dlopen, ptr, toArrayBuffer } from 'bun:ffi';
const lib = dlopen('/usr/lib/libSystem.B.dylib', {
  __error: { args: [], returns: 'ptr' },
  proc_listpids: { args: ['u32', 'u32', 'ptr', 'i32'], returns: 'i32' },
  proc_pidinfo: { args: ['i32', 'i32', 'u64', 'ptr', 'i32'], returns: 'i32' },
  proc_pidfdinfo: { args: ['i32', 'i32', 'i32', 'ptr', 'i32'], returns: 'i32' },
  proc_pidpath: { args: ['i32', 'ptr', 'u32'], returns: 'i32' },
  sysctl: { args: ['ptr', 'u32', 'ptr', 'ptr', 'ptr', 'usize'], returns: 'i32' },
});
let errnoView = null;
try {
  const errPtr = typeof lib.symbols.__error === 'function' ? lib.symbols.__error() : null;
  if (errPtr && typeof toArrayBuffer === 'function') {
    errnoView = new Int32Array(toArrayBuffer(errPtr, 0, 4));
  }
} catch {
  errnoView = null;
}
const dec = new TextDecoder();
const MAX_I32 = 0x7fffffff;
const MAX_U32 = 0xffffffff;
const isPid = (v, min = 1) => Number.isSafeInteger(v) && v >= min && v <= MAX_I32;
const isFd = (v) => Number.isSafeInteger(v) && v >= 0 && v <= MAX_I32;
const isUid = (v) => Number.isSafeInteger(v) && v >= 0 && v <= MAX_U32;
const cstr = (b, o, n) => {
  let e = o, lim = Math.min(b.length, o + n);
  while (e < lim && b[e] !== 0) e++;
  return dec.decode(b.subarray(o, e));
};
const listPids = (type = 1, typeinfo = 0) => {
  if (!isUid(type) || !isUid(typeinfo)) return null;
  const est = lib.symbols.proc_listpids(type, typeinfo, null, 0);
  if (!Number.isSafeInteger(est) || est <= 0 || est > MAX_I32) return null;
  const maxAligned = 4194304;
  let cap = Math.max(est * 2, 16384);
  const rem = cap % 4;
  if (rem !== 0) cap += 4 - rem;
  if (!Number.isSafeInteger(cap) || cap > maxAligned) cap = maxAligned;
  for (;;) {
    const b = new Uint8Array(cap);
    const got = lib.symbols.proc_listpids(type, typeinfo, ptr(b), cap);
    if (!Number.isSafeInteger(got) || got < 0 || got % 4 !== 0) return null;
    if (got === 0) return [];
    if (got >= cap || got > cap - 4) {
      if (cap >= maxAligned) return null;
      cap = Math.min(cap * 2, maxAligned);
      cap -= cap % 4;
      continue;
    }
    const dv = new DataView(b.buffer, 0, Math.floor(got / 4) * 4);
    const seen = new Set(), out = [];
    for (let o = 0; o < dv.byteLength; o += 4) {
      const p = dv.getInt32(o, true);
      if (p > 0 && !seen.has(p)) { seen.add(p); out.push(p); }
    }
    return out;
  }
};
const bsdBuf = new Uint8Array(136);
const readBsd = (pid, includeZombie) => {
  if (!isPid(pid, 1)) return null;
  bsdBuf.fill(0);
  // Nonzero arg makes the kernel resolve zombies (proc_find_zombref); arg 0
  // returns ESRCH for a zombie and this read yields null.
  const zarg = includeZombie ? ${PROC_PIDINFO_INCLUDE_ZOMBIES}n : 0n;
  if (lib.symbols.proc_pidinfo(pid, 3, zarg, ptr(bsdBuf), 136) !== 136) return null;
  const dv = new DataView(bsdBuf.buffer);
  return {
    pid,
    status: dv.getUint32(4, true),
    ppid: dv.getUint32(16, true),
    uid: dv.getUint32(20, true),
    comm: cstr(bsdBuf, 48, 16),
    name: cstr(bsdBuf, 64, 32),
    startTvsec: dv.getBigUint64(120, true).toString(),
    startTvusec: dv.getBigUint64(128, true).toString(),
  };
};
const shortBsdBuf = new Uint8Array(64);
const readParent = (pid) => {
  if (!isPid(pid, 1)) return { status: 'error' };
  shortBsdBuf.fill(0);
  if (errnoView) errnoView[0] = 0;
  const got = lib.symbols.proc_pidinfo(pid, 13, ${PROC_PIDINFO_INCLUDE_ZOMBIES}n, ptr(shortBsdBuf), 64);
  const err = got <= 0 && errnoView ? errnoView[0] : 0;
  if (got !== 64) return got <= 0 && err === ${DARWIN_ESRCH} ? { status: 'gone' } : { status: 'error' };
  const dv = new DataView(shortBsdBuf.buffer);
  return { status: 'ok', pid, ppid: dv.getUint32(4, true), procStatus: dv.getUint32(12, true) };
};
const addChild = (map, ppid, pid) => {
  const arr = map.get(ppid);
  if (arr) arr.push(pid); else map.set(ppid, [pid]);
};
const op = process.argv[1];
if (op === 'stdio') {
  const pid = Number(process.argv[2]), fd = Number(process.argv[3]);
  if (!isPid(pid, 2) || !isFd(fd)) { console.log('null'); process.exit(0); }
  // PROC_PIDFDPIPEINFO=6 -> struct pipe_fdinfo, 184 bytes; pipe_handle @160.
  const pipe = new Uint8Array(184);
  let identity = null;
  if (lib.symbols.proc_pidfdinfo(pid, fd, 6, ptr(pipe), pipe.length) === pipe.length) {
    const handle = new DataView(pipe.buffer).getBigUint64(160, true);
    if (handle !== 0n) identity = 'pipe:' + handle;
  }
  if (!identity) {
    const socket = new Uint8Array(792);
    if (lib.symbols.proc_pidfdinfo(pid, fd, 3, ptr(socket), socket.length) === socket.length) {
      const v = new DataView(socket.buffer), pcb = v.getBigUint64(168, true);
      if (pcb !== 0n) identity = 'socket:' + v.getBigUint64(32, true) + ':' + pcb;
    }
  }
  console.log(JSON.stringify(identity));
} else if (op === 'bsd') {
  const pid = Number(process.argv[2]);
  console.log(JSON.stringify(isPid(pid, 1) ? readBsd(pid, process.argv[3] === '1') : null));
} else if (op === 'path') {
  const pid = Number(process.argv[2]);
  if (!isPid(pid, 1)) { console.log('null'); process.exit(0); }
  const pb = new Uint8Array(4096);
  const got = lib.symbols.proc_pidpath(pid, ptr(pb), 4096);
  console.log(JSON.stringify(got > 0 && got < 4096 ? cstr(pb, 0, got) : null));
} else if (op === 'user-images' || op === 'image') {
  const uid = Number(process.argv[2]), excludePid = Number(process.argv[3]);
  if (!isUid(uid) || uid !== process.geteuid()
    || !isPid(excludePid, op === 'image' ? 2 : 1)) {
    console.log('null'); process.exit(0);
  }
  const gone = pid => {
    if (!isPid(pid, 1)) return false;
    try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
  };
  const pathBuf = new Uint8Array(4096), region = new Uint8Array(1272);
  const readPath = pid => {
    pathBuf.fill(0);
    const got = lib.symbols.proc_pidpath(pid, ptr(pathBuf), pathBuf.length);
    return got > 0 && got < pathBuf.length ? cstr(pathBuf, 0, got) : null;
  };
  const fail = () => { throw new Error('incomplete executable inventory'); };
  const readVnode = pid => {
    region.fill(0);
    const bytes = lib.symbols.proc_pidinfo(pid, 8, 0n, ptr(region), region.length);
    if (bytes !== region.length) return null;
    const v = new DataView(region.buffer), end = region.indexOf(0, 248), ino = v.getBigUint64(104, true);
    if (v.getBigUint64(88, true) === 0n || v.getInt32(232, true) !== 1
      || (v.getUint16(100, true) & 0xf000) !== 0x8000 || ino === 0n
      || end <= 248 || end >= region.length) return null;
    const path = cstr(region, 248, end - 248);
    return path.startsWith('/') ? { path, dev: String(v.getUint32(96, true)), ino: String(ino),
      ...(v.getUint16(102, true) === 0 ? { unlinked: true } : {}) } : null;
  };
  if (op === 'image') {
    const pid = excludePid, before = readBsd(pid);
    const path = readPath(pid), vnode = readVnode(pid), recheckedVnode = readVnode(pid);
    const recheckedPath = readPath(pid), after = readBsd(pid);
    const valid = isPid(pid, 2) && before && after && before.uid === uid && after.uid === uid
      && before.status !== 5 && after.status !== 5
      && before.startTvsec === after.startTvsec && before.startTvusec === after.startTvusec
      && vnode && recheckedVnode && recheckedPath === path
      && (path ? vnode.path === path : process.argv[4] === 'allow-unlinked' && vnode.unlinked && recheckedVnode.unlinked)
      && vnode.path === recheckedVnode.path && vnode.dev === recheckedVnode.dev && vnode.ino === recheckedVnode.ino;
    console.log(JSON.stringify(valid
      ? { ...vnode, pid, procStart: before.startTvsec + '.' + before.startTvusec.padStart(6, '0') } : null));
    process.exit(0);
  }
  const collect = () => {
  const pids = listPids(4, uid);
  if (!pids || !pids.includes(excludePid)) return null;
  const parentSettled = pid => {
    const info = readParent(pid);
    return info.status === 'gone' || info.procStatus === 5 || gone(pid);
  };
  const images = [];
  for (const pid of new Set(pids)) {
    if (!isPid(pid, 1)) fail();
    if (pid === excludePid) continue;
    const before = readBsd(pid);
    if (!before) { if (parentSettled(pid)) continue; fail(); }
    if (before.status === 5) continue;
    if (before.uid !== uid) fail();
    const path = readPath(pid);
    const vnode = readVnode(pid), recheckedVnode = readVnode(pid);
    const recheckedPath = readPath(pid), after = readBsd(pid);
    if (!after) { if (parentSettled(pid)) continue; fail(); }
    if (after.status === 5) continue;
    if (after.uid !== uid || before.startTvsec !== after.startTvsec || before.startTvusec !== after.startTvusec
      || !path || !vnode || !recheckedVnode || vnode.path !== path || recheckedPath !== path
      || vnode.path !== recheckedVnode.path || vnode.dev !== recheckedVnode.dev || vnode.ino !== recheckedVnode.ino) fail();
    images.push({ ...vnode, pid, procStart: before.startTvsec + '.' + before.startTvusec.padStart(6, '0') });
  }
  return images;
  };
  let result = null;
  // Other CLI tools may be crossing exec/exit during a scan. Retry boundedly,
  // never merging prefixes or treating repeated unknown results as empty.
  for (let attempt = 0; attempt < 3 && result === null; attempt++) {
    try { result = collect(); } catch { result = null; }
  }
  console.log(JSON.stringify(result));
} else if (op === 'procargs') {
  const pid = Number(process.argv[2]);
  if (!isPid(pid, 1)) { console.log('null'); process.exit(0); }
  const mib = new Int32Array([1, 49, pid]);
  const sz = new BigUint64Array(1);
  if (lib.symbols.sysctl(ptr(mib), 3, null, ptr(sz), null, 0) !== 0 || sz[0] < 5n || sz[0] > 8388608n) {
    console.log('null'); process.exit(0);
  }
  const alloc = Math.min(Number(sz[0]) + 4096, 8388608);
  const b = new Uint8Array(alloc);
  sz[0] = BigInt(alloc);
  if (lib.symbols.sysctl(ptr(mib), 3, ptr(b), ptr(sz), null, 0) !== 0
    || sz[0] < 5n || sz[0] > BigInt(alloc)) {
    console.log('null'); process.exit(0);
  }
  console.log(JSON.stringify(Buffer.from(b.subarray(0, Number(sz[0]))).toString('base64')));
} else if (op === 'parents') {
  const strict = process.argv[2] === '1';
  const failParents = () => { console.log('null'); process.exit(0); };
  if (!strict) {
    const pids = listPids();
    if (!pids) failParents();
    const out = [];
    for (const pid of new Set(pids)) {
      if (!isPid(pid, 1) || pid === process.pid) continue;
      const info = readParent(pid);
      if (info.status === 'ok' && info.procStatus !== 5
        && Number.isSafeInteger(info.ppid) && info.ppid >= 0 && info.ppid <= MAX_I32) {
        out.push([pid, info.ppid]);
      }
    }
    console.log(JSON.stringify(out));
  } else {
    let roots;
    try { roots = JSON.parse(process.argv[3] || '[]'); } catch { roots = []; }
    if (!Array.isArray(roots) || roots.length === 0
      || roots.some(pid => !isPid(pid, 2))) failParents();
    const scanParentPass = (pids) => {
      const parentsByPid = new Map();
      const children = new Map();
      const gonePids = new Set();
      const uniquePids = new Set();
      for (const pid of pids) {
        if (!isPid(pid, 1)) return null;
        uniquePids.add(pid);
      }
      for (const pid of uniquePids) {
        if (pid === process.pid) continue;
        const info = readParent(pid);
        if (info.status === 'error') return null;
        if (info.status === 'gone' || info.procStatus === 5) {
          gonePids.add(pid);
          continue;
        }
        if (!Number.isSafeInteger(info.ppid) || info.ppid < 0 || info.ppid > MAX_I32) return null;
        parentsByPid.set(pid, info.ppid);
        addChild(children, info.ppid, pid);
      }
      if (gonePids.size > 0) {
        let pendingGone = [...gonePids].filter(p => children.has(p));
        let rounds = 0, rechecks = 0;
        while (pendingGone.length > 0) {
          if (++rounds > 16) return null;
          const nextGone = new Set();
          for (const deadParent of pendingGone) {
            const orphans = children.get(deadParent);
            if (!orphans) continue;
            children.delete(deadParent);
            for (const orphan of orphans) {
              if (++rechecks > 256) return null;
              const r = readParent(orphan);
              if (r.status === 'error') return null;
              if (r.status === 'gone' || r.procStatus === 5) {
                parentsByPid.delete(orphan);
                gonePids.add(orphan);
                if (children.has(orphan)) nextGone.add(orphan);
                continue;
              }
              if (!Number.isSafeInteger(r.ppid) || r.ppid < 0 || r.ppid > MAX_I32) return null;
              if (r.ppid > 1 && !parentsByPid.has(r.ppid) && !gonePids.has(r.ppid)) return null;
              parentsByPid.set(orphan, r.ppid);
              addChild(children, r.ppid, orphan);
              if (gonePids.has(r.ppid)) nextGone.add(r.ppid);
            }
          }
          pendingGone = [...nextGone];
        }
      }
      return { parentsByPid, gonePids };
    };
    const rootLineage = (parentsByPid) => {
      for (const root of roots) {
        if (!parentsByPid.has(root)) return null;
      }
      const children = new Map();
      for (const [pid, ppid] of parentsByPid) addChild(children, ppid, pid);
      const lineage = new Set();
      const queue = [...roots];
      while (queue.length > 0) {
        const pid = queue.pop();
        if (lineage.has(pid)) continue;
        lineage.add(pid);
        for (const child of children.get(pid) || []) {
          if (!lineage.has(child)) queue.push(child);
        }
      }
      return lineage;
    };
    let previousLineage = null;
    let out = null;
    for (let round = 0; round < 16; round++) {
      const pids = listPids();
      if (!pids) failParents();
      const pass = scanParentPass(pids);
      if (!pass) failParents();
      const lineage = rootLineage(pass.parentsByPid);
      if (!lineage) failParents();
      if (previousLineage && previousLineage.size === lineage.size
        && [...previousLineage].every(pid => lineage.has(pid))) {
        out = [...pass.parentsByPid.entries()];
        break;
      }
      previousLineage = lineage;
      if (round === 0 && pass.gonePids.size === 0) {
        out = [...pass.parentsByPid.entries()];
        break;
      }
    }
    if (!out) failParents();
    console.log(JSON.stringify(out));
  }
} else if (op === 'scan-peers') {
  let tuples;
  try { tuples = JSON.parse(process.argv[2]); } catch { tuples = null; }
  if (!Array.isArray(tuples)) { console.log('null'); process.exit(0); }
  const pids = listPids();
  if (!pids) { console.log('null'); process.exit(0); }
  const byKey = new Map();
  const res = tuples.map(() => ({ pcbs: [], holders: [] }));
  tuples.forEach((t, idx) => {
    const k = t.clientPort + ':' + t.serverPort;
    const arr = byKey.get(k);
    if (arr) arr.push(idx); else byKey.set(k, [idx]);
  });
  const sbuf = new Uint8Array(792), recheckBuf = new Uint8Array(792);
  const seenPidStart = new Map();
  const failScan = () => { console.log('null'); process.exit(0); };
  const sameConnection = (a, b) => (
    a.getUint32(4, true) === b.getUint32(4, true)
    && a.getBigUint64(32, true) === b.getBigUint64(32, true)
    && a.getBigUint64(168, true) === b.getBigUint64(168, true)
    && a.getInt32(184, true) === b.getInt32(184, true)
    && a.getInt32(256, true) === b.getInt32(256, true)
    && a.getInt32(264, true) === b.getInt32(264, true)
    && a.getInt32(268, true) === b.getInt32(268, true)
    && a.getInt32(344, true) === b.getInt32(344, true)
  );
  for (const pid of new Set(pids)) {
    if (!isPid(pid, 1)) failScan();
    if (pid === process.pid) continue;
    const est = lib.symbols.proc_pidinfo(pid, 1, 0n, null, 0);
    if (!Number.isSafeInteger(est) || est <= 0 || est > MAX_I32) continue;
    let cap = Math.max(est + 256, 1024);
    cap += (8 - (cap % 8)) % 8;
    if (cap > 8388608) cap = 8388608;
    let fb = null, got = 0;
    for (;;) {
      fb = new Uint8Array(cap);
      got = lib.symbols.proc_pidinfo(pid, 1, 0n, ptr(fb), cap);
      if (!Number.isSafeInteger(got) || got < 0 || got > cap || (got > 0 && got % 8 !== 0)) { fb = null; break; }
      if (got < cap) break;
      if (cap >= 8388608) { console.log('null'); process.exit(0); }
      cap = Math.min(cap * 2, 8388608);
    }
    if (!fb || got <= 0) continue;
    const fdv = new DataView(fb.buffer, 0, got - (got % 8));
    for (let o = 0; o < fdv.byteLength; o += 8) {
      if (fdv.getUint32(o + 4, true) !== 2) continue;
      const fd = fdv.getInt32(o, true);
      if (!isFd(fd)) continue;
      sbuf.fill(0);
      if (lib.symbols.proc_pidfdinfo(pid, fd, 3, ptr(sbuf), 792) !== 792) continue;
      const sdv = new DataView(sbuf.buffer);
      if (sdv.getInt32(256, true) !== 2 || sdv.getInt32(344, true) !== 4) continue;
      const pcb = sdv.getBigUint64(168, true);
      if (pcb === 0n) continue;
      const fpRaw = sdv.getInt32(264, true);
      const lpRaw = sdv.getInt32(268, true);
      const fport = ((fpRaw & 0xff) << 8) | ((fpRaw >>> 8) & 0xff);
      const lport = ((lpRaw & 0xff) << 8) | ((lpRaw >>> 8) & 0xff);
      const idxs = byKey.get(lport + ':' + fport);
      if (!idxs) continue;
      const before = pid > 1 ? readBsd(pid) : null;
      if (!before || before.status === 5) failScan();
      recheckBuf.fill(0);
      if (lib.symbols.proc_pidfdinfo(pid, fd, 3, ptr(recheckBuf), 792) !== 792) failScan();
      const rdv = new DataView(recheckBuf.buffer);
      if (!sameConnection(sdv, rdv)) failScan();
      const after = readBsd(pid);
      if (!after || after.status === 5
        || after.startTvsec !== before.startTvsec || after.startTvusec !== before.startTvusec) failScan();
      const procStart = before.startTvsec + '.' + before.startTvusec.padStart(6, '0');
      const prevStart = seenPidStart.get(pid);
      if (prevStart !== undefined && prevStart !== procStart) failScan();
      seenPidStart.set(pid, procStart);
      const shared = (sdv.getUint32(4, true) & 1) !== 0;
      const pcbStr = pcb.toString();
      for (const idx of idxs) {
        if (!res[idx].pcbs.includes(pcbStr)) res[idx].pcbs.push(pcbStr);
        res[idx].holders.push({ pid, pcb: pcbStr, shared, procStart });
      }
    }
  }
  console.log(JSON.stringify(res));
}
`;

function runNodeBunBridgeSync(args: string[], timeoutMs = 3_000): unknown {
  const bunBin = resolveBunExecutableForNodeBridge();
  if (!bunBin) return null;
  try {
    const out = execFileSync(
      bunBin,
      ['--no-env-file', '--config=/dev/null', '-e', NODE_BUN_BRIDGE_SCRIPT, ...args],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    ).trim();
    return out ? JSON.parse(out) : null;
  } catch {
    return null;
  }
}

let providerOverride: DarwinLibprocProvider | null = null;
let forceNodeBunBridgeForTest = false;
let cachedInProcessProvider: DarwinLibprocProvider | null | undefined;

function getInProcessDarwinProvider(): DarwinLibprocProvider | null {
  if (providerOverride) return providerOverride;
  if (forceNodeBunBridgeForTest) return null;
  if (cachedInProcessProvider !== undefined) return cachedInProcessProvider;
  const ffi = getBunFfiSymbols();
  cachedInProcessProvider = ffi ? createBunInProcessProvider(ffi) : null;
  return cachedInProcessProvider;
}

/** @internal Deterministic provider injection for unit tests on Linux and macOS. */
export function __setDarwinLibprocProviderForTest(provider: DarwinLibprocProvider | null): void {
  providerOverride = provider;
  if (provider === null) {
    forceNodeBunBridgeForTest = false;
  }
}

/** @internal Force the Node->Bun subprocess bridge path even when running under Bun in tests. */
export function __setForceNodeBunBridgeForTest(force: boolean): void {
  forceNodeBunBridgeForTest = force;
  cachedBunExecutable = undefined;
}

/** Read non-zombie BSD process metadata on Darwin via `proc_pidinfo(PROC_PIDTBSDINFO)`.
 * Pass `includeZombie` to retain SZOMB rows so exit proofs can classify an
 * unreaped zombie as exited (the kernel keeps its birth token readable). */
export function darwinReadLiveProcessBsdInfo(
  pid: number,
  options?: { allowNodeBridge?: boolean; includeZombie?: boolean },
): DarwinProcessBsdInfo | undefined {
  if (!isValidDarwinPid(pid, 1)) return undefined;
  const provider = getInProcessDarwinProvider();
  if (provider) {
    const info = provider.readProcessBsdInfo(pid, options?.includeZombie === true);
    return info && (options?.includeZombie || info.status !== DARWIN_SZOMB) ? info : undefined;
  }
  if (options?.allowNodeBridge === false) return undefined;
  const raw = runNodeBunBridgeSync(['bsd', String(pid), options?.includeZombie ? '1' : '0']);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (
    obj.pid !== pid
    || typeof obj.ppid !== 'number' || !isValidDarwinNonNegativeI32(obj.ppid)
    || typeof obj.uid !== 'number' || !isValidDarwinUid(obj.uid)
    || typeof obj.status !== 'number' || !isValidDarwinU32(obj.status)
    || typeof obj.comm !== 'string'
    || typeof obj.name !== 'string'
    || typeof obj.startTvsec !== 'string' || !/^\d+$/.test(obj.startTvsec)
    || typeof obj.startTvusec !== 'string' || !/^\d+$/.test(obj.startTvusec)
  ) {
    return undefined;
  }
  if (!options?.includeZombie && obj.status === DARWIN_SZOMB) return undefined;
  try {
    const startTvsec = BigInt(obj.startTvsec);
    const startTvusec = BigInt(obj.startTvusec);
    if (startTvsec > DARWIN_MAX_U64 || startTvusec > DARWIN_MAX_USEC) return undefined;
    return {
      pid: obj.pid,
      ppid: obj.ppid,
      uid: obj.uid,
      status: obj.status,
      comm: obj.comm,
      name: obj.name,
      startTvsec,
      startTvusec,
    };
  } catch {
    return undefined;
  }
}

/** Kernel identity for a pipe/socket endpoint used by an inherited RPC fd. */
export function darwinReadProcessStdioIdentity(pid: number, fd: number): string | undefined {
  if (!isValidDarwinPid(pid, 2) || !isValidDarwinFd(fd)) return undefined;
  const provider = getInProcessDarwinProvider();
  if (provider) {
    const pipe = provider.readProcessPipeFdIdentity?.(pid, fd);
    if (pipe) return pipe;
    const socket = provider.readProcessSocketFdInfo(pid, fd);
    return socket && socket.pcb !== 0n ? 'socket:' + socket.inode + ':' + socket.pcb : undefined;
  }
  const raw = runNodeBunBridgeSync(['stdio', String(pid), String(fd)]);
  return typeof raw === 'string' && /^(pipe:[1-9][0-9]*|socket:[0-9]+:[1-9][0-9]*)$/.test(raw) ? raw : undefined;
}

/** Read executable path on Darwin via `proc_pidpath`. */
export function darwinReadProcessPath(pid: number): string | undefined {
  if (!isValidDarwinPid(pid, 1)) return undefined;
  const provider = getInProcessDarwinProvider();
  if (provider) return provider.readProcessPath(pid);
  const raw = runNodeBunBridgeSync(['path', String(pid)]);
  return typeof raw === 'string' && raw.length > 0 && Buffer.byteLength(raw, 'utf8') < DARWIN_PROC_PIDPATHINFO_MAXSIZE
    ? raw
    : undefined;
}

/** Kernel image evidence for one current-user native process (Bun or Node).
 * An updater can unlink a running image, leaving only its mapped vnode.
 * Opt in only for observation, never for cleanup or execution authority. */
export function darwinReadExecutableImage(pid: number, options: { allowUnlinked?: boolean } = {}): DarwinExecutableImage | undefined {
  if (process.platform !== 'darwin' || !process.geteuid || !isValidDarwinPid(pid, 2)) return undefined;
  const uid = process.geteuid();
  if (!isValidDarwinUid(uid)) return undefined;
  try {
    const provider = getInProcessDarwinProvider();
    if (provider) return collectDarwinExecutableImage(provider, pid, uid, options);
    const args = ['image', String(uid), String(pid)];
    if (options.allowUnlinked) args.push('allow-unlinked');
    const raw = runNodeBunBridgeSync(args) as DarwinExecutableImage | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.pid !== pid
      || typeof raw.path !== 'string' || !raw.path.startsWith('/')
      || typeof raw.dev !== 'string' || !/^\d+$/.test(raw.dev)
      || typeof raw.ino !== 'string' || !/^[1-9]\d*$/.test(raw.ino)
      || typeof raw.procStart !== 'string' || !/^\d+\.\d{6}$/.test(raw.procStart)
      || (raw.unlinked !== undefined && raw.unlinked !== true)) return undefined;
    return raw;
  } catch {
    return undefined;
  }
}

/**
 * Per-user native-image evidence for cleanup of private, same-user runtimes.
 * Callers must reject shared/other-owned filesystem targets. Other users'
 * system processes are not silently treated as readable evidence; they are
 * outside this explicitly UID-filtered protocol. A partial own-user scan is
 * unknown. Node uses ONE bounded Bun bridge, not one subprocess per PID.
 */
export function darwinReadUserExecutableImages(): DarwinExecutableImage[] | undefined {
  if (process.platform !== 'darwin' || !process.geteuid) return undefined;
  const uid = process.geteuid();
  if (!isValidDarwinUid(uid) || !isValidDarwinPid(process.pid, 1)) return undefined;
  try {
    const provider = getInProcessDarwinProvider();
    if (provider) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const images = collectDarwinUserExecutableImages(provider, uid, process.pid);
        if (images !== undefined) return images;
      }
      return undefined;
    }
    const raw = runNodeBunBridgeSync(['user-images', String(uid), String(process.pid)]);
    if (!Array.isArray(raw) || raw.some(image => !image || typeof image !== 'object' || Array.isArray(image)
      || !isValidDarwinPid(image.pid, 1)
      || typeof image.path !== 'string' || !image.path.startsWith('/')
      || typeof image.dev !== 'string' || !/^\d+$/.test(image.dev)
      || typeof image.ino !== 'string' || !/^[1-9]\d*$/.test(image.ino)
      || typeof image.procStart !== 'string' || !/^\d+\.\d{6}$/.test(image.procStart)
      || (image.unlinked !== undefined && image.unlinked !== true))) return undefined;
    return raw as DarwinExecutableImage[];
  } catch {
    return undefined;
  }
}

/** Read `execPath`, `argv`, and `env` on Darwin via `sysctl(KERN_PROCARGS2)`. */
export function darwinReadProcessArgsAndEnv(pid: number): DarwinProcArgs | undefined {
  if (!isValidDarwinPid(pid, 1)) return undefined;
  const provider = getInProcessDarwinProvider();
  if (provider) return provider.readProcessArgsAndEnv(pid);
  const b64 = runNodeBunBridgeSync(['procargs', String(pid)]);
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
    return undefined;
  }
  return parseDarwinProcArgs2(Buffer.from(b64, 'base64'));
}

const MAX_DARWIN_REPARENT_ROUNDS = 16;
const MAX_DARWIN_REPARENT_RECHECKS = 256;
const MAX_DARWIN_ENUMERATION_ROUNDS = 16;

type DarwinParentReader = (pid: number) => DarwinProcessParentInfo | 'gone' | undefined;

interface DarwinStrictParentPass {
  parentsByPid: Map<number, number>;
  gonePids: Set<number>;
}

function addDarwinChild(children: Map<number, number[]>, ppid: number, pid: number): void {
  const siblings = children.get(ppid);
  if (siblings) siblings.push(pid);
  else children.set(ppid, [pid]);
}

function readDarwinStrictParentPass(
  pids: number[],
  readParent: DarwinParentReader,
): DarwinStrictParentPass | undefined {
  const parentsByPid = new Map<number, number>();
  const children = new Map<number, number[]>();
  const gonePids = new Set<number>();
  const uniquePids = new Set<number>();
  for (const pid of pids) {
    if (!isValidDarwinPid(pid, 1)) return undefined;
    uniquePids.add(pid);
  }
  for (const pid of uniquePids) {
    const info = readParent(pid);
    if (info === undefined) return undefined;
    if (info === 'gone' || info.status === DARWIN_SZOMB) {
      gonePids.add(pid);
      continue;
    }
    if (!isValidDarwinNonNegativeI32(info.ppid)) return undefined;
    parentsByPid.set(pid, info.ppid);
    addDarwinChild(children, info.ppid, pid);
  }
  if (gonePids.size > 0) {
    let pendingGone = [...gonePids].filter(pid => children.has(pid));
    let rounds = 0;
    let rechecks = 0;
    while (pendingGone.length > 0) {
      if (++rounds > MAX_DARWIN_REPARENT_ROUNDS) return undefined;
      const nextGone = new Set<number>();
      for (const deadParent of pendingGone) {
        const orphans = children.get(deadParent);
        if (!orphans) continue;
        children.delete(deadParent);
        for (const orphan of orphans) {
          if (++rechecks > MAX_DARWIN_REPARENT_RECHECKS) return undefined;
          const info = readParent(orphan);
          if (info === undefined) return undefined;
          if (info === 'gone' || info.status === DARWIN_SZOMB) {
            parentsByPid.delete(orphan);
            gonePids.add(orphan);
            if (children.has(orphan)) nextGone.add(orphan);
            continue;
          }
          if (!isValidDarwinNonNegativeI32(info.ppid)) return undefined;
          if (info.ppid > 1 && !parentsByPid.has(info.ppid) && !gonePids.has(info.ppid)) {
            return undefined;
          }
          parentsByPid.set(orphan, info.ppid);
          addDarwinChild(children, info.ppid, orphan);
          if (gonePids.has(info.ppid)) nextGone.add(info.ppid);
        }
      }
      pendingGone = [...nextGone];
    }
  }
  return { parentsByPid, gonePids };
}

function darwinRootLineage(
  roots: readonly number[],
  parentsByPid: ReadonlyMap<number, number>,
): Set<number> | undefined {
  for (const root of roots) {
    if (!parentsByPid.has(root)) return undefined;
  }
  const children = new Map<number, number[]>();
  for (const [pid, ppid] of parentsByPid) addDarwinChild(children, ppid, pid);
  const lineage = new Set<number>();
  const queue = [...roots];
  while (queue.length > 0) {
    const pid = queue.pop()!;
    if (lineage.has(pid)) continue;
    lineage.add(pid);
    for (const child of children.get(pid) ?? []) {
      if (!lineage.has(child)) queue.push(child);
    }
  }
  return lineage;
}

function sameDarwinPidSet(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  return a.size === b.size && [...a].every(pid => b.has(pid));
}

function darwinParentEntries(parentsByPid: ReadonlyMap<number, number>): Array<{ pid: number; ppid: number }> {
  return [...parentsByPid].map(([pid, ppid]) => ({ pid, ppid }));
}

/**
 * Read `(pid, ppid)` for every live non-zombie process on Darwin via
 * `proc_listpids(PROC_ALL_PIDS)` + `PROC_PIDT_SHORTBSDINFO` (cross-UID readable).
 * Strict mode fails closed on any non-ESRCH error (`EPERM`/`EACCES`/truncation/etc.),
 * treats confirmed process exits (`ESRCH`/`SZOMB`) as gone, and re-reads any live child
 * whose parent disappeared mid-scan. After an observed exit, strict mode re-enumerates
 * until the root-reachable PID set is stable, so a post-enumeration child adopted by an
 * in-session subreaper cannot be omitted merely because it was absent from the first list.
 */
export function darwinListLiveProcessParents(
  options: { strict?: boolean; roots?: readonly number[] } = {},
): Array<{ pid: number; ppid: number }> | undefined {
  const strict = options.strict === true;
  const roots = options.roots ?? [];
  if (strict && (roots.length === 0
    || roots.some(pid => !isValidDarwinPid(pid, 2)))) return undefined;
  const provider = getInProcessDarwinProvider();
  if (provider) {
    const readParent: DarwinParentReader = (pid) => (
      provider.readProcessParentInfo
        ? provider.readProcessParentInfo(pid)
        : provider.readProcessBsdInfo(pid, true)
    );
    if (!strict) {
      const pids = provider.listAllPids();
      if (!pids) return undefined;
      const out: Array<{ pid: number; ppid: number }> = [];
      for (const pid of new Set(pids)) {
        if (!isValidDarwinPid(pid, 1)) continue;
        const info = readParent(pid);
        if (!info || info === 'gone' || info.status === DARWIN_SZOMB || !isValidDarwinNonNegativeI32(info.ppid)) {
          continue;
        }
        out.push({ pid, ppid: info.ppid });
      }
      return out;
    }
    let previousLineage: Set<number> | undefined;
    for (let round = 0; round < MAX_DARWIN_ENUMERATION_ROUNDS; round++) {
      const pids = provider.listAllPids();
      if (!pids) return undefined;
      const pass = readDarwinStrictParentPass(pids, readParent);
      if (!pass) return undefined;
      const lineage = darwinRootLineage(roots, pass.parentsByPid);
      if (!lineage) return undefined;
      const out = darwinParentEntries(pass.parentsByPid);
      if (previousLineage && sameDarwinPidSet(previousLineage, lineage)) return out;
      previousLineage = lineage;
      if (round === 0 && pass.gonePids.size === 0) return out;
    }
    return undefined;
  }
  const raw = runNodeBunBridgeSync([
    'parents', strict ? '1' : '0', ...(strict ? [JSON.stringify(roots)] : []),
  ]);
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<number>();
  const out: Array<{ pid: number; ppid: number }> = [];
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length !== 2) return undefined;
    const [pid, ppid] = entry;
    if (typeof pid !== 'number' || !isValidDarwinPid(pid, 1)) return undefined;
    if (typeof ppid !== 'number' || !isValidDarwinNonNegativeI32(ppid)) return undefined;
    if (seen.has(pid)) return undefined;
    seen.add(pid);
    out.push({ pid, ppid });
  }
  if (strict && roots.some(root => !seen.has(root))) return undefined;
  return out;
}

/**
 * Return the microsecond kernel birth identity on Darwin (`<tvsec>.<tvusec>`)
 * directly from non-zombie `PROC_PIDTBSDINFO` metadata, without spawning `ps`
 * or truncating to whole-second `lstart` precision.
 */
export function darwinReadProcessStartIdentity(pid: number): string | undefined {
  if (!isValidDarwinPid(pid, 2)) return undefined;
  const info = darwinReadLiveProcessBsdInfo(pid);
  return info ? formatDarwinProcessStartIdentity(info) : undefined;
}

/**
 * Return the `ps -o lstart=` compatible birth timestamp on Darwin via
 * `proc_pidinfo(PROC_PIDTBSDINFO)` without spawning setuid `/bin/ps`
 * (which fails with EPERM inside macOS `sandbox-exec`).
 */
export function darwinReadProcessLstart(
  pid: number,
  timeZone?: 'UTC0',
  options?: { allowNodeBridge?: boolean },
): string | undefined {
  if (!isValidDarwinPid(pid, 2)) return undefined;
  try {
    const info = darwinReadLiveProcessBsdInfo(pid, options);
    if (!info) return undefined;
    // Legacy ps identities deliberately ignore the caller's TZ: the worker and
    // a per-bot CLI may have different business environments. Use the host zone
    // explicitly so the libproc fallback matches that ps contract in both places.
    const systemTimeZone = timeZone === undefined ? readPosixSystemTimeZone() : undefined;
    if (timeZone === undefined && !systemTimeZone && process.env.TZ !== undefined) return undefined;
    return formatDarwinProcessLstart(info.startTvsec, timeZone ?? systemTimeZone);
  } catch {
    return undefined;
  }
}

/**
 * Return the parent PID on Darwin via `proc_pidinfo(PROC_PIDTBSDINFO)`
 * without spawning setuid `/bin/ps`.
 */
export function darwinReadParentPid(
  pid: number,
  options?: { allowNodeBridge?: boolean },
): number | undefined {
  if (!isValidDarwinPid(pid, 2)) return undefined;
  try {
    const info = darwinReadLiveProcessBsdInfo(pid, options);
    return info && isValidDarwinPid(info.ppid, 1) ? info.ppid : undefined;
  } catch {
    return undefined;
  }
}

export interface DarwinPeerHolderCandidate {
  pid: number;
  procStart: string | undefined;
  pcb: bigint;
  fdCount: number;
  shared: boolean;
}

export interface DarwinPeerScanBatchTarget {
  clientPort: number;
  serverPort: number;
  pcbs: Set<bigint>;
  holdersByPid: Map<number, DarwinPeerHolderCandidate>;
}

export type DarwinPeerScanOutcome = 'completed' | 'budget_exceeded' | 'scan_failed';

/**
 * Scan all host processes and socket file descriptors on Darwin to locate the
 * unique client process holding each `(clientPort -> serverPort)` ESTABLISHED
 * loopback TCP socket.
 *
 * Under Bun (or an injected test provider), walks PIDs and FDs in-process via
 * `libproc`, yielding every `sliceMs` and enforcing `budgetMs` across PID
 * enumeration, FD inspection, and BSD birth-identity reads. Under Node.js,
 * offloads both the `libproc` FD pass and BSD birth-identity reads to a single
 * asynchronous Bun FFI subprocess bounded by `budgetMs`.
 */
export async function darwinRunPeerSocketScanPass(
  targets: DarwinPeerScanBatchTarget[],
  options: {
    sliceMs: number;
    budgetMs: number;
    onYield?: () => void;
    yieldToEventLoop: () => Promise<void>;
  },
): Promise<DarwinPeerScanOutcome> {
  if (options.budgetMs <= 0) return 'budget_exceeded';
  const provider = getInProcessDarwinProvider();
  if (!provider) {
    return runNodeBunPeerSocketScan(targets, options.budgetMs);
  }

  const started = Date.now();
  let sliceStart = started;
  let fdStepsSinceCheck = 0;
  const advanceClock = async (forceCheck: boolean): Promise<boolean> => {
    if (!forceCheck && options.sliceMs > 0 && ++fdStepsSinceCheck < 16) return true;
    fdStepsSinceCheck = 0;
    const now = Date.now();
    if (now - started > options.budgetMs) return false;
    if (now - sliceStart < options.sliceMs) return true;
    options.onYield?.();
    await options.yieldToEventLoop();
    const resumed = Date.now();
    if (resumed - started > options.budgetMs) return false;
    sliceStart = resumed;
    return true;
  };

  const pids = provider.listAllPids();
  if (!pids) return 'scan_failed';
  if (!await advanceClock(true)) return 'budget_exceeded';

  const uniquePids = new Set<number>();
  for (const pid of pids) {
    if (!isValidDarwinPid(pid, 1)) return 'scan_failed';
    uniquePids.add(pid);
  }

  const byTuple = new Map<string, number[]>();
  const staged = targets.map(() => ({
    pcbs: new Set<bigint>(),
    holdersByPid: new Map<number, DarwinPeerHolderCandidate>(),
  }));
  for (let i = 0; i < targets.length; i++) {
    const key = `${targets[i].clientPort}:${targets[i].serverPort}`;
    const group = byTuple.get(key);
    if (group) group.push(i);
    else byTuple.set(key, [i]);
  }
  const seenPidStart = new Map<number, string>();

  for (const pid of uniquePids) {
    if (!await advanceClock(true)) return 'budget_exceeded';
    const fds = provider.listProcessSocketFds(pid);
    if (fds === 'overflow') return 'scan_failed';
    if (!fds) continue;
    for (const fd of fds) {
      if (!isValidDarwinFd(fd)) continue;
      if (!await advanceClock(false)) return 'budget_exceeded';
      const sock = provider.readProcessSocketFdInfo(pid, fd);
      if (!sock) continue;
      if (sock.kind !== DARWIN_SOCKINFO_TCP || sock.tcpState !== DARWIN_TCPS_ESTABLISHED || sock.pcb === 0n) {
        continue;
      }
      const matchedIndexes = byTuple.get(`${sock.localPort}:${sock.remotePort}`);
      if (!matchedIndexes) continue;
      // The first FD read only selects a candidate. Bracket a second read with
      // the same process birth tuple so a same-second PID replacement cannot
      // pair the old socket with the replacement process's identity.
      const before = pid > 1 ? provider.readProcessBsdInfo(pid) : undefined;
      if (!before || before.status === DARWIN_SZOMB) return 'scan_failed';
      const rechecked = provider.readProcessSocketFdInfo(pid, fd);
      if (!rechecked || !sameDarwinSocketConnection(sock, rechecked)) return 'scan_failed';
      const after = provider.readProcessBsdInfo(pid);
      if (!after || after.status === DARWIN_SZOMB
        || after.startTvsec !== before.startTvsec || after.startTvusec !== before.startTvusec) {
        return 'scan_failed';
      }
      if (!await advanceClock(true)) return 'budget_exceeded';
      const procStart = formatDarwinProcessStartIdentity(before);
      const priorStart = seenPidStart.get(pid);
      if (priorStart !== undefined && priorStart !== procStart) {
        return 'scan_failed';
      }
      seenPidStart.set(pid, procStart);
      for (const idx of matchedIndexes) {
        const preExisting = targets[idx].holdersByPid.get(pid);
        if (preExisting && preExisting.procStart !== procStart) {
          return 'scan_failed';
        }
        const targetStaged = staged[idx];
        targetStaged.pcbs.add(sock.pcb);
        const existing = targetStaged.holdersByPid.get(pid);
        if (!existing) {
          targetStaged.holdersByPid.set(pid, {
            pid,
            procStart,
            pcb: sock.pcb,
            fdCount: 1,
            shared: sock.shared,
          });
        } else {
          if (existing.procStart !== procStart) return 'scan_failed';
          if (existing.pcb === sock.pcb) {
            existing.fdCount += 1;
            existing.shared = existing.shared || sock.shared;
          }
        }
      }
    }
  }
  if (Date.now() - started > options.budgetMs) return 'budget_exceeded';
  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    for (const pcb of staged[i].pcbs) target.pcbs.add(pcb);
    for (const [pid, incoming] of staged[i].holdersByPid) {
      const existing = target.holdersByPid.get(pid);
      if (!existing) {
        target.holdersByPid.set(pid, incoming);
      } else if (existing.pcb === incoming.pcb) {
        existing.fdCount += incoming.fdCount;
        existing.shared = existing.shared || incoming.shared;
      }
    }
  }
  return 'completed';
}

function runNodeBunPeerSocketScan(
  targets: DarwinPeerScanBatchTarget[],
  budgetMs: number,
): Promise<DarwinPeerScanOutcome> {
  const bunBin = resolveBunExecutableForNodeBridge();
  if (!bunBin) return Promise.resolve('scan_failed');
  if (budgetMs <= 0) return Promise.resolve('budget_exceeded');
  const started = Date.now();
  const payload = JSON.stringify(
    targets.map(t => ({ clientPort: t.clientPort, serverPort: t.serverPort })),
  );
  return new Promise<DarwinPeerScanOutcome>((resolve) => {
    execFile(
      bunBin,
      ['--no-env-file', '--config=/dev/null', '-e', NODE_BUN_BRIDGE_SCRIPT, 'scan-peers', payload],
      {
        encoding: 'utf8',
        timeout: budgetMs,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout) => {
        if (error) {
          const timedOut = (error as NodeJS.ErrnoException & { killed?: boolean }).killed === true
            || (error as NodeJS.ErrnoException).code === 'ETIMEDOUT'
            || Date.now() - started > budgetMs;
          resolve(timedOut ? 'budget_exceeded' : 'scan_failed');
          return;
        }
        if (Date.now() - started > budgetMs) {
          resolve('budget_exceeded');
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim()) as unknown;
          if (!Array.isArray(parsed) || parsed.length !== targets.length) {
            resolve('scan_failed');
            return;
          }
          const staged: Array<{
            pcbs: bigint[];
            holdersByPid: Map<number, DarwinPeerHolderCandidate>;
          }> = [];
          const seenPidStart = new Map<number, string>();
          for (let i = 0; i < targets.length; i++) {
            const item = parsed[i];
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
              resolve('scan_failed');
              return;
            }
            const rawPcbs = (item as Record<string, unknown>).pcbs;
            const rawHolders = (item as Record<string, unknown>).holders;
            if (!Array.isArray(rawPcbs) || !Array.isArray(rawHolders)) {
              resolve('scan_failed');
              return;
            }
            const pcbs: bigint[] = [];
            for (const pcbStr of rawPcbs) {
              if (typeof pcbStr !== 'string' || !/^[1-9]\d*$/.test(pcbStr)) {
                resolve('scan_failed');
                return;
              }
              const pcb = BigInt(pcbStr);
              if (pcb <= 0n || pcb > DARWIN_MAX_U64) {
                resolve('scan_failed');
                return;
              }
              pcbs.push(pcb);
            }
            const holdersByPid = new Map<number, DarwinPeerHolderCandidate>();
            for (const h of rawHolders) {
              if (!h || typeof h !== 'object' || Array.isArray(h)) {
                resolve('scan_failed');
                return;
              }
              const ho = h as Record<string, unknown>;
              if (
                typeof ho.pid !== 'number' || !isValidDarwinPid(ho.pid, 2)
                || typeof ho.pcb !== 'string' || !/^[1-9]\d*$/.test(ho.pcb)
                || typeof ho.shared !== 'boolean'
                || typeof ho.procStart !== 'string' || !/^\d+\.\d{6}$/.test(ho.procStart)
              ) {
                resolve('scan_failed');
                return;
              }
              const pcb = BigInt(ho.pcb);
              if (pcb <= 0n || pcb > DARWIN_MAX_U64) {
                resolve('scan_failed');
                return;
              }
              const priorStart = seenPidStart.get(ho.pid);
              if (priorStart !== undefined && priorStart !== ho.procStart) {
                resolve('scan_failed');
                return;
              }
              seenPidStart.set(ho.pid, ho.procStart);
              const preExisting = targets[i].holdersByPid.get(ho.pid);
              if (preExisting && preExisting.procStart !== ho.procStart) {
                resolve('scan_failed');
                return;
              }
              const existing = holdersByPid.get(ho.pid);
              if (!existing) {
                holdersByPid.set(ho.pid, {
                  pid: ho.pid,
                  procStart: ho.procStart,
                  pcb,
                  fdCount: 1,
                  shared: ho.shared,
                });
              } else {
                if (existing.procStart !== ho.procStart) {
                  resolve('scan_failed');
                  return;
                }
                if (existing.pcb === pcb) {
                  existing.fdCount += 1;
                  existing.shared = existing.shared || ho.shared;
                }
              }
            }
            staged.push({ pcbs, holdersByPid });
          }
          if (Date.now() - started > budgetMs) {
            resolve('budget_exceeded');
            return;
          }
          for (let i = 0; i < targets.length; i++) {
            const target = targets[i];
            for (const pcb of staged[i].pcbs) target.pcbs.add(pcb);
            for (const [pid, incoming] of staged[i].holdersByPid) {
              const existing = target.holdersByPid.get(pid);
              if (!existing) {
                target.holdersByPid.set(pid, incoming);
              } else if (existing.pcb === incoming.pcb) {
                existing.fdCount += incoming.fdCount;
                existing.shared = existing.shared || incoming.shared;
              }
            }
          }
          resolve('completed');
        } catch {
          resolve('scan_failed');
        }
      },
    );
  });
}

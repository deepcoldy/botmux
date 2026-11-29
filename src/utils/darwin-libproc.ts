import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export const DARWIN_PROC_ALL_PIDS = 1;
export const DARWIN_PROC_PIDLISTFDS = 1;
export const DARWIN_PROC_PIDTBSDINFO = 3;
export const DARWIN_PROC_PIDFDSOCKETINFO = 3;
export const DARWIN_PROX_FDTYPE_SOCKET = 2;
export const DARWIN_PROC_FP_SHARED = 1;
export const DARWIN_SOCKINFO_TCP = 2;
export const DARWIN_TCPS_ESTABLISHED = 4;
export const DARWIN_SZOMB = 5;

export const DARWIN_PROC_FDINFO_SIZE = 8;
export const DARWIN_PROC_BSDINFO_SIZE = 136;
export const DARWIN_SOCKET_FDINFO_SIZE = 792;
export const DARWIN_PROC_PIDPATHINFO_MAXSIZE = 4096;
export const DARWIN_CTL_KERN = 1;
export const DARWIN_KERN_PROCARGS2 = 49;

const LIBSYSTEM_DYLIB_PATH = '/usr/lib/libSystem.B.dylib';
const MAX_PID_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_FD_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_PROCARGS_BYTES = 8 * 1024 * 1024;
const MAX_START_CACHE_ENTRIES = 4_096;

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

export interface DarwinLibprocProvider {
  listAllPids(): number[] | undefined;
  readProcessBsdInfo(pid: number): DarwinProcessBsdInfo | undefined;
  listProcessSocketFds(pid: number): number[] | undefined;
  readProcessSocketFdInfo(pid: number, fd: number): DarwinSocketFdEntry | undefined;
  readProcessPath(pid: number): string | undefined;
  readProcessArgsAndEnv(pid: number): DarwinProcArgs | undefined;
  /** Optional override for synthetic unit tests where PIDs are not real OS processes. */
  formatProcessStart?(info: DarwinProcessBsdInfo): string | undefined;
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
  if (!Number.isSafeInteger(pid) || pid <= 0 || buf.byteLength < DARWIN_PROC_BSDINFO_SIZE) {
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
  if (!Number.isSafeInteger(fd) || fd < 0 || buf.byteLength < DARWIN_SOCKET_FDINFO_SIZE) {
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

/**
 * Parse XNU `KERN_PROCARGS2` sysctl payload:
 *   int32 argc | exec_path\0 | \0* alignment | argv[0..argc-1] | envp[...] | \0 | apple[...]
 */
export function parseDarwinProcArgs2(buf: Uint8Array): DarwinProcArgs | undefined {
  if (buf.byteLength < 5) return undefined;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const argc = view.getInt32(0, true);
  if (argc < 0 || argc > 262_144) return undefined;

  let pos = 4;
  while (pos < buf.byteLength && buf[pos] !== 0) pos++;
  if (pos >= buf.byteLength) return undefined;
  const execPath = utf8Decoder.decode(buf.subarray(4, pos));

  // Skip NUL alignment padding between exec_path and argv[0].
  while (pos < buf.byteLength && buf[pos] === 0) pos++;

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
    if (end >= buf.byteLength) break;
    const entry = utf8Decoder.decode(buf.subarray(pos, end));
    const eq = entry.indexOf('=');
    if (eq > 0) {
      env[entry.slice(0, eq)] = entry.slice(eq + 1);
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

function getBunFfiSymbols(): BunFfiSymbols | null {
  if (cachedBunFfi !== undefined) return cachedBunFfi;
  if (!isBunRuntime() || process.platform !== 'darwin' || !existsSync(LIBSYSTEM_DYLIB_PATH)) {
    cachedBunFfi = null;
    return null;
  }
  try {
    const require = createRequire(import.meta.url);
    const { dlopen, ptr } = require('bun:ffi') as {
      dlopen: (path: string, defs: Record<string, { args: string[]; returns: string }>) => {
        symbols: Omit<BunFfiSymbols, 'ptr'>;
      };
      ptr: (buf: ArrayBufferView) => unknown;
    };
    const lib = dlopen(LIBSYSTEM_DYLIB_PATH, {
      proc_listpids: { args: ['u32', 'u32', 'ptr', 'i32'], returns: 'i32' },
      proc_pidinfo: { args: ['i32', 'i32', 'u64', 'ptr', 'i32'], returns: 'i32' },
      proc_pidfdinfo: { args: ['i32', 'i32', 'i32', 'ptr', 'i32'], returns: 'i32' },
      proc_pidpath: { args: ['i32', 'ptr', 'u32'], returns: 'i32' },
      sysctl: { args: ['ptr', 'u32', 'ptr', 'ptr', 'ptr', 'usize'], returns: 'i32' },
    });
    cachedBunFfi = { ptr, ...lib.symbols };
    return cachedBunFfi;
  } catch {
    cachedBunFfi = null;
    return null;
  }
}

function createBunInProcessProvider(ffi: BunFfiSymbols): DarwinLibprocProvider {
  const bsdScratch = new Uint8Array(DARWIN_PROC_BSDINFO_SIZE);
  const sockScratch = new Uint8Array(DARWIN_SOCKET_FDINFO_SIZE);
  const pathScratch = new Uint8Array(DARWIN_PROC_PIDPATHINFO_MAXSIZE);
  const mibScratch = new Int32Array(3);
  const sizeScratch = new BigUint64Array(1);

  return {
    listAllPids(): number[] | undefined {
      const estimated = ffi.proc_listpids(DARWIN_PROC_ALL_PIDS, 0, null, 0);
      if (estimated <= 0) return undefined;
      let cap = Math.max(estimated * 2, 16_384);
      while (cap <= MAX_PID_BUFFER_BYTES) {
        const buf = new Uint8Array(cap);
        const bytes = ffi.proc_listpids(DARWIN_PROC_ALL_PIDS, 0, ffi.ptr(buf), buf.byteLength);
        if (bytes < 0) return undefined;
        if (bytes === 0) return [];
        if (bytes >= buf.byteLength) {
          cap *= 2;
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
      return undefined;
    },

    readProcessBsdInfo(pid: number): DarwinProcessBsdInfo | undefined {
      if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
      bsdScratch.fill(0);
      const got = ffi.proc_pidinfo(
        pid,
        DARWIN_PROC_PIDTBSDINFO,
        0n,
        ffi.ptr(bsdScratch),
        DARWIN_PROC_BSDINFO_SIZE,
      );
      if (got !== DARWIN_PROC_BSDINFO_SIZE) return undefined;
      return parseDarwinProcessBsdInfo(pid, bsdScratch);
    },

    listProcessSocketFds(pid: number): number[] | undefined {
      if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
      const estimated = ffi.proc_pidinfo(pid, DARWIN_PROC_PIDLISTFDS, 0n, null, 0);
      if (estimated <= 0) return undefined;
      let cap = Math.max(estimated + 256, 1_024);
      cap += (DARWIN_PROC_FDINFO_SIZE - (cap % DARWIN_PROC_FDINFO_SIZE)) % DARWIN_PROC_FDINFO_SIZE;
      while (cap <= MAX_FD_BUFFER_BYTES) {
        const buf = new Uint8Array(cap);
        const got = ffi.proc_pidinfo(pid, DARWIN_PROC_PIDLISTFDS, 0n, ffi.ptr(buf), buf.byteLength);
        if (got < 0) return undefined;
        if (got === 0) return [];
        if (got >= buf.byteLength) {
          cap *= 2;
          continue;
        }
        return parseDarwinSocketFdList(buf.subarray(0, got));
      }
      return undefined;
    },

    readProcessSocketFdInfo(pid: number, fd: number): DarwinSocketFdEntry | undefined {
      if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(fd) || fd < 0) return undefined;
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

    readProcessPath(pid: number): string | undefined {
      if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
      pathScratch.fill(0);
      const got = ffi.proc_pidpath(pid, ffi.ptr(pathScratch), DARWIN_PROC_PIDPATHINFO_MAXSIZE);
      if (got <= 0) return undefined;
      return decodeCString(pathScratch, 0, Math.min(got, DARWIN_PROC_PIDPATHINFO_MAXSIZE));
    },

    readProcessArgsAndEnv(pid: number): DarwinProcArgs | undefined {
      if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
      mibScratch[0] = DARWIN_CTL_KERN;
      mibScratch[1] = DARWIN_KERN_PROCARGS2;
      mibScratch[2] = pid;
      sizeScratch[0] = 0n;
      if (ffi.sysctl(ffi.ptr(mibScratch), 3, null, ffi.ptr(sizeScratch), null, 0) !== 0) {
        return undefined;
      }
      const expected = Number(sizeScratch[0]);
      if (!Number.isSafeInteger(expected) || expected < 5 || expected > MAX_PROCARGS_BYTES) {
        return undefined;
      }
      const alloc = Math.min(expected + 4_096, MAX_PROCARGS_BYTES);
      const buf = new Uint8Array(alloc);
      sizeScratch[0] = BigInt(alloc);
      if (ffi.sysctl(ffi.ptr(mibScratch), 3, ffi.ptr(buf), ffi.ptr(sizeScratch), null, 0) !== 0) {
        return undefined;
      }
      const used = Number(sizeScratch[0]);
      if (!Number.isSafeInteger(used) || used < 5 || used > buf.byteLength) return undefined;
      return parseDarwinProcArgs2(buf.subarray(0, used));
    },
  };
}

let cachedBunExecutable: string | null | undefined;

function resolveBunExecutableForNodeBridge(): string | null {
  if (cachedBunExecutable !== undefined) return cachedBunExecutable;
  if (process.platform !== 'darwin' || !existsSync(LIBSYSTEM_DYLIB_PATH)) {
    cachedBunExecutable = null;
    return null;
  }
  const candidates: string[] = [];
  if (process.env.BUN_BIN) candidates.push(process.env.BUN_BIN);
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir) candidates.push(join(dir, 'bun'));
  }
  try {
    candidates.push(join(homedir(), '.bun', 'bin', 'bun'));
  } catch { /* homedir unavailable */ }
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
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
const NODE_BUN_BRIDGE_SCRIPT = `
import { dlopen, ptr } from 'bun:ffi';
const lib = dlopen('/usr/lib/libSystem.B.dylib', {
  proc_listpids: { args: ['u32', 'u32', 'ptr', 'i32'], returns: 'i32' },
  proc_pidinfo: { args: ['i32', 'i32', 'u64', 'ptr', 'i32'], returns: 'i32' },
  proc_pidfdinfo: { args: ['i32', 'i32', 'i32', 'ptr', 'i32'], returns: 'i32' },
  proc_pidpath: { args: ['i32', 'ptr', 'u32'], returns: 'i32' },
  sysctl: { args: ['ptr', 'u32', 'ptr', 'ptr', 'ptr', 'usize'], returns: 'i32' },
});
const dec = new TextDecoder();
const cstr = (b, o, n) => {
  let e = o, lim = Math.min(b.length, o + n);
  while (e < lim && b[e] !== 0) e++;
  return dec.decode(b.subarray(o, e));
};
const listPids = () => {
  const est = lib.symbols.proc_listpids(1, 0, null, 0);
  if (est <= 0) return null;
  let cap = Math.max(est * 2, 16384);
  while (cap <= 4194304) {
    const b = new Uint8Array(cap);
    const got = lib.symbols.proc_listpids(1, 0, ptr(b), cap);
    if (got < 0) return null;
    if (got === 0) return [];
    if (got >= cap) { cap *= 2; continue; }
    const dv = new DataView(b.buffer, 0, Math.floor(got / 4) * 4);
    const seen = new Set(), out = [];
    for (let o = 0; o < dv.byteLength; o += 4) {
      const p = dv.getInt32(o, true);
      if (p > 0 && !seen.has(p)) { seen.add(p); out.push(p); }
    }
    return out;
  }
  return null;
};
const bsdBuf = new Uint8Array(136);
const readBsd = (pid) => {
  bsdBuf.fill(0);
  if (lib.symbols.proc_pidinfo(pid, 3, 0n, ptr(bsdBuf), 136) !== 136) return null;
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
const op = process.argv[1];
if (op === 'bsd') {
  console.log(JSON.stringify(readBsd(Number(process.argv[2]))));
} else if (op === 'path') {
  const pid = Number(process.argv[2]);
  const pb = new Uint8Array(4096);
  const got = lib.symbols.proc_pidpath(pid, ptr(pb), 4096);
  console.log(JSON.stringify(got > 0 ? cstr(pb, 0, Math.min(got, 4096)) : null));
} else if (op === 'procargs') {
  const pid = Number(process.argv[2]);
  const mib = new Int32Array([1, 49, pid]);
  const sz = new BigUint64Array(1);
  if (lib.symbols.sysctl(ptr(mib), 3, null, ptr(sz), null, 0) !== 0 || sz[0] < 5n || sz[0] > 8388608n) {
    console.log('null'); process.exit(0);
  }
  const alloc = Math.min(Number(sz[0]) + 4096, 8388608);
  const b = new Uint8Array(alloc);
  sz[0] = BigInt(alloc);
  if (lib.symbols.sysctl(ptr(mib), 3, ptr(b), ptr(sz), null, 0) !== 0) {
    console.log('null'); process.exit(0);
  }
  console.log(JSON.stringify(Buffer.from(b.subarray(0, Number(sz[0]))).toString('base64')));
} else if (op === 'parents') {
  const pids = listPids();
  if (!pids) { console.log('null'); process.exit(0); }
  const out = [];
  for (const pid of pids) {
    const info = readBsd(pid);
    if (info && info.status !== 5) out.push([pid, info.ppid]);
  }
  console.log(JSON.stringify(out));
} else if (op === 'scan-peers') {
  const tuples = JSON.parse(process.argv[2]);
  const pids = listPids();
  if (!pids) { console.log('null'); process.exit(0); }
  const byKey = new Map();
  const res = tuples.map(() => ({ pcbs: [], holders: [] }));
  tuples.forEach((t, idx) => {
    const k = t.clientPort + ':' + t.serverPort;
    const arr = byKey.get(k);
    if (arr) arr.push(idx); else byKey.set(k, [idx]);
  });
  const sbuf = new Uint8Array(792);
  for (const pid of pids) {
    const est = lib.symbols.proc_pidinfo(pid, 1, 0n, null, 0);
    if (est <= 0) continue;
    let cap = Math.max(est + 256, 1024);
    cap += (8 - (cap % 8)) % 8;
    let fb = null, got = 0;
    while (cap <= 8388608) {
      fb = new Uint8Array(cap);
      got = lib.symbols.proc_pidinfo(pid, 1, 0n, ptr(fb), cap);
      if (got < cap) break;
      cap *= 2;
    }
    if (!fb || got <= 0 || got >= cap) continue;
    const fdv = new DataView(fb.buffer, 0, got - (got % 8));
    for (let o = 0; o < fdv.byteLength; o += 8) {
      if (fdv.getUint32(o + 4, true) !== 2) continue;
      const fd = fdv.getInt32(o, true);
      if (fd < 0) continue;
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
      const shared = (sdv.getUint32(4, true) & 1) !== 0;
      const pcbStr = pcb.toString();
      for (const idx of idxs) {
        if (!res[idx].pcbs.includes(pcbStr)) res[idx].pcbs.push(pcbStr);
        res[idx].holders.push({ pid, pcb: pcbStr, shared });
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
let cachedInProcessProvider: DarwinLibprocProvider | null | undefined;
const darwinStartCache = new Map<string, string>();

function getInProcessDarwinProvider(): DarwinLibprocProvider | null {
  if (providerOverride) return providerOverride;
  if (cachedInProcessProvider !== undefined) return cachedInProcessProvider;
  const ffi = getBunFfiSymbols();
  cachedInProcessProvider = ffi ? createBunInProcessProvider(ffi) : null;
  return cachedInProcessProvider;
}

/** @internal Deterministic provider injection for unit tests on Linux and macOS. */
export function __setDarwinLibprocProviderForTest(provider: DarwinLibprocProvider | null): void {
  providerOverride = provider;
  darwinStartCache.clear();
}

function readDarwinPsLstart(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  const ps = ['/usr/bin/ps', '/bin/ps'].find(existsSync);
  if (!ps) return undefined;
  try {
    const started = execFileSync(ps, ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    }).trim();
    return started || undefined;
  } catch {
    return undefined;
  }
}

/** Read non-zombie BSD process metadata on Darwin via `proc_pidinfo(PROC_PIDTBSDINFO)`. */
export function darwinReadLiveProcessBsdInfo(pid: number): DarwinProcessBsdInfo | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const provider = getInProcessDarwinProvider();
  if (provider) {
    const info = provider.readProcessBsdInfo(pid);
    return info && info.status !== DARWIN_SZOMB ? info : undefined;
  }
  const raw = runNodeBunBridgeSync(['bsd', String(pid)]) as {
    pid: number;
    ppid: number;
    uid: number;
    status: number;
    comm: string;
    name: string;
    startTvsec: string;
    startTvusec: string;
  } | null;
  if (!raw || raw.status === DARWIN_SZOMB) return undefined;
  return {
    pid: raw.pid,
    ppid: raw.ppid,
    uid: raw.uid,
    status: raw.status,
    comm: raw.comm,
    name: raw.name,
    startTvsec: BigInt(raw.startTvsec),
    startTvusec: BigInt(raw.startTvusec),
  };
}

/** Read executable path on Darwin via `proc_pidpath`. */
export function darwinReadProcessPath(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const provider = getInProcessDarwinProvider();
  if (provider) return provider.readProcessPath(pid);
  const raw = runNodeBunBridgeSync(['path', String(pid)]);
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

/** Read `execPath`, `argv`, and `env` on Darwin via `sysctl(KERN_PROCARGS2)`. */
export function darwinReadProcessArgsAndEnv(pid: number): DarwinProcArgs | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const provider = getInProcessDarwinProvider();
  if (provider) return provider.readProcessArgsAndEnv(pid);
  const b64 = runNodeBunBridgeSync(['procargs', String(pid)]);
  if (typeof b64 !== 'string' || !b64) return undefined;
  return parseDarwinProcArgs2(Buffer.from(b64, 'base64'));
}

/**
 * Read `(pid, ppid)` for every live non-zombie process on Darwin via
 * `proc_listpids(PROC_ALL_PIDS)` + `proc_pidinfo(PROC_PIDTBSDINFO)`.
 */
export function darwinListLiveProcessParents(): Array<{ pid: number; ppid: number }> | undefined {
  const provider = getInProcessDarwinProvider();
  if (provider) {
    const pids = provider.listAllPids();
    if (!pids) return undefined;
    const out: Array<{ pid: number; ppid: number }> = [];
    for (const pid of pids) {
      const info = provider.readProcessBsdInfo(pid);
      if (!info || info.status === DARWIN_SZOMB) continue;
      out.push({ pid, ppid: info.ppid });
    }
    return out;
  }
  const raw = runNodeBunBridgeSync(['parents']) as Array<[number, number]> | null;
  if (!Array.isArray(raw)) return undefined;
  return raw.map(([pid, ppid]) => ({ pid, ppid }));
}

/**
 * Return the canonical `readProcessStartIdentity`-compatible birth string on
 * Darwin (`ps -o lstart=`), pinned and cached by the kernel's microsecond
 * `(pbi_start_tvsec, pbi_start_tvusec)` tuple from `PROC_PIDTBSDINFO` and
 * re-verified after `ps` so recycled PIDs or zombies never alias.
 */
export function darwinReadProcessStartIdentity(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  const before = darwinReadLiveProcessBsdInfo(pid);
  if (!before) return undefined;
  const cacheKey = `${pid}:${before.startTvsec}:${before.startTvusec}`;
  const cached = darwinStartCache.get(cacheKey);
  if (cached !== undefined) {
    // Refresh LRU insertion order.
    darwinStartCache.delete(cacheKey);
    darwinStartCache.set(cacheKey, cached);
    return cached;
  }
  const provider = getInProcessDarwinProvider();
  const started = provider?.formatProcessStart
    ? provider.formatProcessStart(before)
    : readDarwinPsLstart(pid);
  if (!started) return undefined;
  const after = darwinReadLiveProcessBsdInfo(pid);
  if (!after || after.startTvsec !== before.startTvsec || after.startTvusec !== before.startTvusec) {
    return undefined;
  }
  while (darwinStartCache.size >= MAX_START_CACHE_ENTRIES) {
    const oldest = darwinStartCache.keys().next().value;
    if (oldest === undefined) break;
    darwinStartCache.delete(oldest);
  }
  darwinStartCache.set(cacheKey, started);
  return started;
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
 * `libproc`, yielding every `sliceMs` and enforcing `budgetMs`. Under Node.js,
 * offloads the `libproc` pass asynchronously to a single Bun FFI subprocess so
 * Node's event loop stays free while enforcing `budgetMs`.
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
  const provider = getInProcessDarwinProvider();
  if (!provider) {
    return runNodeBunPeerSocketScan(targets, options.budgetMs);
  }

  const pids = provider.listAllPids();
  if (!pids) return 'scan_failed';

  const byTuple = new Map<string, DarwinPeerScanBatchTarget[]>();
  for (const target of targets) {
    const key = `${target.clientPort}:${target.serverPort}`;
    const group = byTuple.get(key);
    if (group) group.push(target);
    else byTuple.set(key, [target]);
  }

  const started = Date.now();
  let sliceStart = started;
  let sinceCheck = 0;
  const keepGoing = async (): Promise<boolean> => {
    if (++sinceCheck < 64 && options.sliceMs > 0) return true;
    sinceCheck = 0;
    if (Date.now() - sliceStart < options.sliceMs) return true;
    options.onYield?.();
    await options.yieldToEventLoop();
    if (Date.now() - started > options.budgetMs) return false;
    sliceStart = Date.now();
    return true;
  };

  for (const pid of pids) {
    if (!await keepGoing()) return 'budget_exceeded';
    const fds = provider.listProcessSocketFds(pid);
    if (!fds) continue;
    let pinnedProcStart: { resolved: boolean; value: string | undefined } | undefined;
    for (const fd of fds) {
      if (!await keepGoing()) return 'budget_exceeded';
      const sock = provider.readProcessSocketFdInfo(pid, fd);
      if (!sock) continue;
      if (sock.kind !== DARWIN_SOCKINFO_TCP || sock.tcpState !== DARWIN_TCPS_ESTABLISHED || sock.pcb === 0n) {
        continue;
      }
      const matchedTargets = byTuple.get(`${sock.localPort}:${sock.remotePort}`);
      if (!matchedTargets) continue;
      if (!pinnedProcStart) {
        pinnedProcStart = { resolved: true, value: darwinReadProcessStartIdentity(pid) };
      }
      for (const target of matchedTargets) {
        target.pcbs.add(sock.pcb);
        const existing = target.holdersByPid.get(pid);
        if (!existing) {
          target.holdersByPid.set(pid, {
            pid,
            procStart: pinnedProcStart.value,
            pcb: sock.pcb,
            fdCount: 1,
            shared: sock.shared,
          });
        } else if (existing.pcb === sock.pcb) {
          existing.fdCount += 1;
          existing.shared = existing.shared || sock.shared;
        }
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
            || (error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
          resolve(timedOut ? 'budget_exceeded' : 'scan_failed');
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim()) as Array<{
            pcbs: string[];
            holders: Array<{ pid: number; pcb: string; shared: boolean }>;
          }> | null;
          if (!Array.isArray(parsed) || parsed.length !== targets.length) {
            resolve('scan_failed');
            return;
          }
          const startByPid = new Map<number, string | undefined>();
          for (let i = 0; i < targets.length; i++) {
            const target = targets[i];
            const item = parsed[i];
            for (const pcbStr of item.pcbs) target.pcbs.add(BigInt(pcbStr));
            for (const h of item.holders) {
              const pcb = BigInt(h.pcb);
              if (!startByPid.has(h.pid)) {
                startByPid.set(h.pid, darwinReadProcessStartIdentity(h.pid));
              }
              const procStart = startByPid.get(h.pid);
              const existing = target.holdersByPid.get(h.pid);
              if (!existing) {
                target.holdersByPid.set(h.pid, {
                  pid: h.pid,
                  procStart,
                  pcb,
                  fdCount: 1,
                  shared: h.shared,
                });
              } else if (existing.pcb === pcb) {
                existing.fdCount += 1;
                existing.shared = existing.shared || h.shared;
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

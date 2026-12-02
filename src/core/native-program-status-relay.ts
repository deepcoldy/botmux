import { createHash } from 'node:crypto';
import { closeSync, existsSync, fchmodSync, fstatSync, openSync, readFileSync, readlinkSync, statSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isatty } from 'node:tty';
import { procStatStartTime } from '../utils/proc-stat.js';
import { isCurrentNativeRelayArgv, nativeRelayArgv, NATIVE_RELAY_ARGV0, programStatusRelayLaunchNonceDigest, type ProgramStatusRelayPlan } from './program-status-relay-launch.js';
import { nativeStatusRelayAsset } from './program-status-native-asset.js';
import { isStandaloneBinary } from './self-spawn.js';

const maxHandoffBytes = 256 * 1024;
const maxImageBytes = 256 * 1024;
const loaderKey = /^(?:NODE_OPTIONS$|NODE_PATH$|BUN_OPTIONS$|GLIBC_TUNABLES$|LD_|DYLD_)/;

// Linux UAPI constants shared by the supported native architectures.
const MFD_CLOEXEC = 1;
const MFD_ALLOW_SEALING = 2;
const F_GETFD = 1;
const F_GETFL = 3;
const F_ADD_SEALS = 1033;
const sealAllWrites = 0x0f; // SEAL, SHRINK, GROW, WRITE
const AF_UNIX = 1;
const SOCK_STREAM = 1;
const SOCK_CLOEXEC = 0x80000;
const MSG_DONTWAIT = 0x40;
const MSG_NOSIGNAL = 0x4000;

interface LinuxFfiSymbols {
  memfd_create(name: unknown, flags: number): number;
  fcntl(fd: number, command: number, argument: number): number;
  socketpair(domain: number, kind: number, protocol: number, fds: unknown): number;
  send(fd: number, data: unknown, length: number, flags: number): number | bigint;
  dup(fd: number): number;
  dup2(source: number, destination: number): number;
}

function loadLinuxFfi() {
  const abi = process.arch === 'arm64' ? 'aarch64-linux-gnu' : 'x86_64-linux-gnu';
  const path = [`/lib/${abi}/libc.so.6`, `/usr/lib/${abi}/libc.so.6`, '/lib64/libc.so.6', '/usr/lib64/libc.so.6', '/usr/lib/libc.so.6']
    .find(existsSync);
  if (!path) return undefined;
  const require = createRequire(import.meta.url);
  const { dlopen, ptr } = require('bun:ffi') as {
    dlopen(path: string, definitions: Record<string, { args: string[]; returns: string }>): {
      symbols: LinuxFfiSymbols;
      close(): void;
    };
    ptr(data: ArrayBufferView, offset?: number): unknown;
  };
  const library = dlopen(path, {
    memfd_create: { args: ['ptr', 'u32'], returns: 'i32' },
    fcntl: { args: ['i32', 'i32', 'i32'], returns: 'i32' },
    socketpair: { args: ['i32', 'i32', 'i32', 'ptr'], returns: 'i32' },
    send: { args: ['i32', 'ptr', 'usize', 'i32'], returns: 'isize' },
    dup: { args: ['i32'], returns: 'i32' },
    dup2: { args: ['i32', 'i32'], returns: 'i32' },
  });
  return { symbols: library.symbols, ptr, close: () => library.close() };
}

function encodeLaunch(argv: string[], cwd: string, parkedEnv: [string, string][]): Buffer | undefined {
  if (!cwd.startsWith('/') || !argv[0] || argv.length > 2048 || parkedEnv.length > 256) return undefined;
  const fields = [cwd, ...argv, ...parkedEnv.flat()];
  if (fields.some(field => field.includes('\0'))) return undefined;
  const size = fields.reduce((total, field) => total + 4 + Buffer.byteLength(field), 12);
  if (size > maxHandoffBytes) return undefined;
  const bytes = Buffer.alloc(size);
  bytes.write('PSR1', 0);
  bytes.writeUInt32LE(argv.length, 4);
  bytes.writeUInt32LE(parkedEnv.length, 8);
  let offset = 12;
  for (const field of fields) {
    const length = Buffer.byteLength(field);
    bytes.writeUInt32LE(length, offset);
    offset += 4;
    offset += bytes.write(field, offset, length, 'utf8');
  }
  return bytes;
}

function hasSinglePaneStdio(): boolean {
  if (![0, 1, 2].every(isatty)) return false;
  const pane = fstatSync(1, { bigint: true });
  return [0, 2].every(fd => {
    const stat = fstatSync(fd, { bigint: true });
    return stat.dev === pane.dev && stat.ino === pane.ino && stat.rdev === pane.rdev;
  });
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function nativeStatusRelayAvailable(): boolean {
  return nativeStatusRelayAsset !== undefined && process.platform === 'linux' && isStandaloneBinary();
}

/** Replace only the validated JS relay with the baked helper. A successfully
 * executed process never returns. Before that point any ordinary failure
 * stays on the JS path with the same validated launch plan and TTY. */
export function tryExecNativeStatusRelay(plan: ProgramStatusRelayPlan, child: { env: NodeJS.ProcessEnv; cwd: string },
  digest: string | undefined, planPath: string | undefined): void {
  const asset = nativeStatusRelayAsset;
  const execve = (process as NodeJS.Process & {
    execve?: (path: string, argv: string[], env: NodeJS.ProcessEnv) => never;
  }).execve;
  if (!asset || !execve || !nativeStatusRelayAvailable()) return;
  const argv = nativeRelayArgv(digest, planPath);
  if (!argv) return;

  let imageFd = -1;
  let readFd = -1;
  let writeFd = -1;
  let savedStderr = -1;
  let rewired = false;
  let ffi: ReturnType<typeof loadLinuxFfi>;
  try {
    if (!hasSinglePaneStdio()) return;
    const env: NodeJS.ProcessEnv = Object.create(null);
    const parked: [string, string][] = [];
    for (const [key, value] of Object.entries(child.env)) {
      if (value === undefined) continue;
      if (loaderKey.test(key)) parked.push([key, value]); else env[key] = value;
    }
    const launch = encodeLaunch([plan.bin, ...plan.args], child.cwd, parked);
    if (!launch) return;
    const image = readFileSync(asset.path);
    if (image.length > maxImageBytes || sha256(image) !== asset.sha256) return;
    ffi = loadLinuxFfi();
    if (!ffi) return;
    const { symbols, ptr } = ffi;
    const stderrFlags = symbols.fcntl(2, F_GETFL, 0);
    if (stderrFlags < 0 || stderrFlags !== symbols.fcntl(1, F_GETFL, 0) || symbols.fcntl(2, F_GETFD, 0) !== 0) return;

    // Execute the sealed anonymous inode. A same-user session may replace a
    // filename in a temp/cache directory; it cannot replace this descriptor.
    imageFd = symbols.memfd_create(ptr(Buffer.from(`${NATIVE_RELAY_ARGV0}\0`)), MFD_CLOEXEC | MFD_ALLOW_SEALING);
    if (imageFd <= 2) return;
    for (let offset = 0; offset < image.length;) {
      const written = writeSync(imageFd, image, offset, image.length - offset, offset);
      if (!written) return;
      offset += written;
    }
    fchmodSync(imageFd, 0o500);
    if (symbols.fcntl(imageFd, F_ADD_SEALS, sealAllWrites) < 0 || sha256(readFileSync(imageFd)) !== asset.sha256) return;

    // Bun preserves only 0/1/2 on exec. With all three attached to the same
    // pane, use stderr for a private receive socket and reconstruct it from
    // stdout in the helper before changing TTY modes or spawning the child.
    const pair = new Int32Array(2);
    if (symbols.socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, ptr(pair)) < 0) return;
    [readFd, writeFd] = pair;
    for (let offset = 0; offset < launch.length;) {
      const sent = Number(symbols.send(writeFd, ptr(launch, offset), launch.length - offset, MSG_DONTWAIT | MSG_NOSIGNAL));
      if (sent <= 0) return;
      offset += sent;
    }
    closeSync(writeFd);
    writeFd = -1;
    savedStderr = symbols.dup(2);
    if (savedStderr < 0 || symbols.dup2(readFd, 2) < 0) return;
    rewired = true;
    execve.call(process, `/proc/self/fd/${imageFd}`, argv, env);
  } catch {
    // Unsupported libc/kernel/stdio, an oversized handoff, or a failed exec
    // is an unavailable optimization. Continue using the validated JS plan.
  } finally {
    if (rewired && ffi!.symbols.dup2(savedStderr, 2) < 0) process.exit(126);
    for (const fd of [savedStderr, readFd, writeFd, imageFd]) {
      if (fd > 2) {
        try { closeSync(fd); } catch { /* best-effort closure on the JS fallback */ }
      }
    }
    ffi?.close();
  }
}

export interface NativeStatusRelayImageIdentity {
  pid: number;
  /** Linux /proc stat start ticks. A persisted caller must bind the boot ID. */
  startTicks: string;
  device: string;
  inode: string;
  sha256: string;
  launchPlanDigest: string;
  launchNonceDigest: string;
}

/** Read the mapping and birth together. This is kernel evidence about one
 * process. A caller also needs the managed pane address to establish ownership. */
export function readNativeStatusRelayImageIdentity(pid: number): NativeStatusRelayImageIdentity | undefined {
  if (process.platform !== 'linux' || !Number.isSafeInteger(pid) || pid <= 1) return undefined;
  const proc = `/proc/${pid}`;
  const readBirth = () => procStatStartTime(readFileSync(`${proc}/stat`, 'utf8'));
  let fd = -1;
  try {
    const start = readBirth();
    const cmdline = readFileSync(`${proc}/cmdline`);
    if (cmdline.at(-1) !== 0) return undefined;
    const argv = cmdline.subarray(0, -1).toString('utf8').split('\0');
    if (!isCurrentNativeRelayArgv(argv)) return undefined;
    const exe = `${proc}/exe`;
    const link = `/memfd:${NATIVE_RELAY_ARGV0} (deleted)`;
    if (!start || readlinkSync(exe) !== link) return undefined;
    fd = openSync(exe, 'r');
    const loaded = fstatSync(fd, { bigint: true });
    if (!loaded.isFile() || loaded.size < 1 || loaded.size > maxImageBytes) return undefined;
    const digest = sha256(readFileSync(fd));
    const current = statSync(exe, { bigint: true });
    if (current.dev !== loaded.dev || current.ino !== loaded.ino || readlinkSync(exe) !== link
      || !readFileSync(`${proc}/cmdline`).equals(cmdline) || readBirth() !== start) return undefined;
    return {
      pid,
      startTicks: start,
      device: loaded.dev.toString(),
      inode: loaded.ino.toString(),
      sha256: digest,
      launchPlanDigest: argv[2],
      launchNonceDigest: programStatusRelayLaunchNonceDigest(argv[3]),
    };
  } catch { return undefined; }
  finally { if (fd >= 0) closeSync(fd); }
}

/** The existing worker accepts the exact helper from this build. */
export function isNativeStatusRelayProcess(pid: number): boolean {
  return nativeStatusRelayAsset !== undefined
    && isCurrentNativeStatusRelayImage(readNativeStatusRelayImageIdentity(pid));
}

export function isCurrentNativeStatusRelayImage(identity: NativeStatusRelayImageIdentity | undefined): boolean {
  return nativeStatusRelayAsset !== undefined && identity?.sha256 === nativeStatusRelayAsset.sha256;
}

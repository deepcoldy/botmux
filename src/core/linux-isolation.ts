import { getPriority } from 'node:os';
import { randomUUID } from 'node:crypto';
import { chmodSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A Linux isolation stamp that survives env -i, exec and nested namespaces.
 * Reserve getpriority(PRIO_PROCESS, 1) as a read-only kernel probe.
 * PID 1 exists in every live PID namespace.
 * 默认过滤器只拒绝这次查询；旧版 bwrap 的 direct sandbox 还会封堵嵌套 userns。
 *
 * Do NOT match a particular errno. A child can stack another RET_ERRNO filter
 * and replace EPERM with ESRCH or even errno 0. Linux returns raw priorities
 * in [1, 40]; libc maps raw 0 to nice 20, outside the valid [-20, 19] range.
 * Only a successful, in-range answer establishes the ordinary host path.
 * Additional seccomp filters cannot turn our denial into a real syscall.
 *
 * This is a trusted-CLI confused-deputy guard, not a replacement for the
 * filesystem/credential boundary or protection against modified CLI code.
 * A host policy that independently denies this query also fails closed.
 */
export function linuxIsolationDetected(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const priority = getPriority(1);
    return !Number.isInteger(priority) || priority < -20 || priority > 19;
  } catch {
    return true;
  }
}

/** Classic BPF, using Linux's seccomp_data offsets and audit architecture IDs.
 * Cover both native and compat ABIs on the supported little-endian hosts.
 * Unknown ABIs fail closed instead of interpreting a foreign syscall number.
 */
function isolationFilter(blockUserns: boolean): Buffer {
  if (!['x64', 'arm64', 'ia32', 'arm'].includes(process.arch)) {
    throw new Error(`Linux isolation marker unsupported on ${process.arch}`);
  }
  const LD = 0x20; // BPF_LD | BPF_W | BPF_ABS
  const JEQ = 0x15; // BPF_JMP | BPF_JEQ | BPF_K
  const RET = 0x06; // BPF_RET | BPF_K
  const ALLOW = 0x7fff0000;
  const instructions: Array<[number, number, number, number]> = [[LD, 0, 0, 4]];
  const probeJumps: number[] = [];
  const flagJumps: number[] = [];
  for (const [arch, syscall, unshare, clone, x32] of [
    [0xc000003e, 140, 272, 56, true], // x86-64 / x32
    [0xc00000b7, 141, 97, 220, false], // AArch64
    [0x40000003, 96, 310, 120, false], // i386
    [0x40000028, 96, 337, 120, false], // ARM EABI
  ] as const) {
    const archJump = instructions.length;
    instructions.push([JEQ, 0, 0, arch], [LD, 0, 0, 0]);
    if (x32) instructions.push([0x54, 0, 0, 0xbfffffff]); // clear __X32_SYSCALL_BIT
    probeJumps.push(instructions.length);
    instructions.push([JEQ, 0, 0, syscall]);
    if (blockUserns) {
      flagJumps.push(instructions.length, instructions.length + 1);
      instructions.push([JEQ, 0, 0, unshare], [JEQ, 0, 0, clone],
        [JEQ, 0, 1, 435], [RET, 0, 0, 0x00050026]); // clone3 返回 ENOSYS，允许 libc 回退到 clone。
    }
    instructions.push([RET, 0, 0, ALLOW]);
    instructions[archJump]![2] = instructions.length - archJump - 1;
  }
  instructions.push([RET, 0, 0, 0x80000000]); // SECCOMP_RET_KILL_PROCESS
  for (const index of probeJumps) instructions[index]![1] = instructions.length - index - 1;
  // The kernel takes int / id_t arguments: compare the low 32 bits, including
  // compat calls and calls with arbitrary unused upper argument bits.
  instructions.push(
    [LD, 0, 0, 16], [JEQ, 0, 3, 0], // which == PRIO_PROCESS
    [LD, 0, 0, 24], [JEQ, 0, 1, 1], // who == 1
    [RET, 0, 0, 0x00050001], // SECCOMP_RET_ERRNO | EPERM
    [RET, 0, 0, ALLOW],
  );
  if (blockUserns) {
    for (const index of flagJumps) instructions[index]![1] = instructions.length - index - 1;
    // 四种小端 ABI 的 clone / unshare 都把 flags 放在 arg0 的低 32 位。
    instructions.push([LD, 0, 0, 16], [0x45, 0, 1, 0x10000000],
      [RET, 0, 0, 0x00050001], [RET, 0, 0, ALLOW]);
  }
  const bytes = Buffer.alloc(instructions.length * 8);
  instructions.forEach(([code, jt, jf, k], index) => {
    const offset = index * 8;
    bytes.writeUInt16LE(code, offset);
    bytes.writeUInt8(jt, offset + 2);
    bytes.writeUInt8(jf, offset + 3);
    bytes.writeUInt32LE(k, offset + 4);
  });
  return bytes;
}

export interface LinuxPinnedDirectory {
  /** Canonical directory to open in the FINAL shell (not the worker, whose fds
   * do not cross a persistent terminal server). */
  source: string;
  device: string;
  inode: string;
  /** Reserved launcher descriptor passed to bwrap --ro-bind-fd. */
  fd: 6;
}

export interface LinuxIsolationLaunchOptions {
  blockUserns?: boolean;
  pinnedDirectory?: LinuxPinnedDirectory;
  /** Botmux entry that performs non-blocking O_DIRECTORY open + fstat and
   * passes the pinned fd to bwrap. Exactly one script/token leading arg. */
  pinnedLauncher?: { command: string; args: readonly string[] };
}

/** Feed bwrap a private anonymous filter pipe without consuming PTY stdin.
 * No mutable profile file, inherited descriptor requirement, native addon or
 * installed helper is needed (including in the standalone binary). The tiny
 * POSIX shell adapter works with both PTY and persistent terminal backends.
 * bwrap must install the filter before exec; failure never runs the CLI bare.
 */
export interface LinuxIsolationSeccompLaunch {
  /** The bwrap executable itself (never an intermediate shell). */
  bin: string;
  /** bwrap argv, with `--seccomp 3` prepended. */
  args: string[];
  /** BPF program to write to the child's fd 3; the spawner writes it and ends
   * the stream so bwrap reaches EOF after reading the filter. */
  seccompFilter: Buffer;
}

/**
 * Direct bwrap launch for one-shot, pipe-driven callers. Unlike
 * {@link linuxIsolationLaunch} (which keeps a `/bin/sh` adapter alive to feed
 * the filter through a printf pipe), this keeps bwrap a DIRECT child of the
 * spawning process and hands the filter over fd 3 from the parent.
 *
 * The intermediate shell broke two guarantees on the oncall review paths:
 * bwrap's `--die-with-parent` watched the shell instead of the botmux process
 * (so a SIGKILL of the daemon left `shell → bwrap → CLI` orphaned), and a
 * missing bwrap surfaced as shell exit 127 (`isolated_cli_failed`) instead of
 * a spawn ENOENT (`isolated_cli_unavailable`).
 *
 * The caller MUST spawn with fd 3 as a pipe and write+end `seccompFilter` on
 * `child.stdio[3]`.
 */
export function linuxIsolationSeccompLaunch(
  bin: string,
  args: readonly string[],
  opts?: { blockUserns?: boolean },
): LinuxIsolationSeccompLaunch {
  return {
    bin,
    args: ['--seccomp', '3', ...args],
    seccompFilter: isolationFilter(opts?.blockUserns === true),
  };
}

export function linuxIsolationLaunch(bin: string, args: string[], opts?: LinuxIsolationLaunchOptions): { bin: string; args: string[] } {
  const pin = opts?.pinnedDirectory;
  if (pin) {
    assertPinnedDirectory(pin);
    const launcher = pinnedLauncherPrefix(opts);
    return {
      bin: '/bin/sh',
      args: [
        '-c', inlineLauncherScript(opts?.blockUserns), 'botmux-isolation-pinned',
        ...launcher, pin.source, pin.device, pin.inode,
        bin, '--seccomp', '3', ...args,
      ],
    };
  }
  return {
    bin: '/bin/sh',
    args: [
      '-c',
      inlineLauncherScript(opts?.blockUserns),
      'botmux-isolation', bin, '--seccomp', '3', ...args,
    ],
  };
}

export interface LinuxIsolationArgsFileLaunch {
  bin: string;
  args: string[];
  argsFile: string;
  cleanup: () => void;
}

function isolationFilterOctal(blockUserns: boolean): string {
  return [...isolationFilter(blockUserns)].map(byte => `\\${byte.toString(8).padStart(3, '0')}`).join('');
}

function inlineLauncherScript(blockUserns = false): string {
  const octal = isolationFilterOctal(blockUserns);
  return `exec 4<&0 || exit; printf '${octal}' | { exec "$@" 3<&0 0<&4 4<&-; }`;
}

function assertPinnedDirectory(pin: LinuxPinnedDirectory): void {
  if (!pin.source.startsWith('/') || !/^\d+$/.test(pin.device) || !/^\d+$/.test(pin.inode) || pin.fd !== 6) {
    throw new Error('invalid pinned Linux sandbox directory');
  }
}

/** Whether the final bwrap argv reads its input from descriptor 5. Two
 * mutually exclusive production shapes use fd 5: the tmux/hc args file
 * (`--args 5`) and the network-policy stacked seccomp filter
 * (`--add-seccomp-fd 5`, fed by sandbox-network-runner). The mount launcher
 * must preserve parent fd 5 in both; otherwise the network filter is replaced
 * by /dev/null and bwrap fails with "Can't read seccomp data".
 *
 * Only bwrap's own options BEFORE the first `--` are inspected. Everything
 * after `--` is the CLI argv: a business argument such as `--seccomp 5` must
 * not make the helper pin an unrelated runtime descriptor (e.g. an eventfd)
 * into the sandbox. */
export function pinnedLauncherRequiresFd5(commandArgs: readonly string[]): boolean {
  const separator = commandArgs.indexOf('--');
  const options = separator === -1 ? commandArgs : commandArgs.slice(0, separator);
  return options.some((arg, index) =>
    (arg === '--args' || arg === '--add-seccomp-fd' || arg === '--seccomp')
    && options[index + 1] === '5');
}

function pinnedLauncherPrefix(opts: LinuxIsolationLaunchOptions | undefined): string[] {
  const launcher = opts?.pinnedLauncher;
  if (!launcher?.command.startsWith('/') || launcher.args.length !== 1) {
    throw new Error('pinned Linux sandbox requires the Botmux mount-launcher entry');
  }
  const entry = launcher.args[0]!;
  if (entry !== '__sandbox-mount-launcher' && !entry.endsWith('/sandbox-mount-launcher.js')) {
    throw new Error('invalid pinned Linux sandbox launcher entry');
  }
  return [launcher.command, entry];
}

function argsFileLauncherScript(blockUserns = false): string {
  const octal = isolationFilterOctal(blockUserns);
  return `exec 4<&0 || exit; exec 5<"$1" || exit; rm -f -- "$1" || exit; shift; printf '${octal}' | { exec "$@" 3<&0 0<&4 4<&-; }`;
}

/**
 * Keep a large bwrap option list out of a persistent terminal backend's argv.
 * bwrap reads those options as NUL-separated bytes from fd 5; the command stays
 * on the ordinary argv so its argument boundary is preserved exactly. The
 * launcher opens the private file before unlinking it, and `cleanup` covers a
 * backend spawn that fails before the launcher gets to run.
 */
export function linuxIsolationLaunchViaArgsFile(
  bin: string,
  bwrapOptions: readonly string[],
  command: readonly string[],
  directory: string,
  opts?: LinuxIsolationLaunchOptions,
): LinuxIsolationArgsFileLaunch {
  if (command.length === 0) throw new Error('Linux isolation args-file launch requires a command');
  if ([...bwrapOptions, ...command].some(arg => arg.includes('\0'))) {
    throw new Error('Linux isolation arguments must not contain NUL bytes');
  }
  const argsFile = join(directory, `bwrap-args-${randomUUID()}`);
  writeFileSync(argsFile, Buffer.from(`${bwrapOptions.join('\0')}\0`), {
    flag: 'wx',
    mode: 0o600,
  });
  try {
    chmodSync(argsFile, 0o600);
  } catch (error) {
    try { unlinkSync(argsFile); } catch { /* preserve the chmod error */ }
    throw error;
  }
  const pin = opts?.pinnedDirectory;
  const launcher = pin ? pinnedLauncherPrefix(opts) : undefined;
  if (pin) assertPinnedDirectory(pin);
  return {
    bin: '/bin/sh',
    args: pin ? [
      '-c', argsFileLauncherScript(opts?.blockUserns), 'botmux-isolation-args-file-pinned',
      argsFile, ...launcher!, pin.source, pin.device, pin.inode,
      bin, '--seccomp', '3', '--args', '5', '--', ...command,
    ] : [
      '-c',
      argsFileLauncherScript(opts?.blockUserns),
      'botmux-isolation-args-file',
      argsFile,
      bin,
      '--seccomp', '3',
      '--args', '5',
      '--', ...command,
    ],
    argsFile,
    cleanup: () => {
      try { unlinkSync(argsFile); } catch { /* already unlinked by the launcher */ }
    },
  };
}

/** Lifecycle hint only, never isolation authority. The pipe adapter remains
 * as a noninteractive shell while bwrap runs. Its fixed script never evaluates
 * terminal input, so the worker must not mistake it for a failed interactive
 * launch. Match the entire script, not just a forgeable argv[0] label; an rcfile
 * trampoline or an unrelated shell must still hit the bare-shell input guard.
 */
export function isLinuxIsolationLauncher(commandLine: readonly string[]): boolean {
  if (commandLine[0] !== '/bin/sh' || commandLine[1] !== '-c') return false;
  const validPin = (source: string | undefined, device: string | undefined, inode: string | undefined) =>
    !!source?.startsWith('/') && !!device && /^\d+$/.test(device)
    && !!inode && /^\d+$/.test(inode);
  const validHelper = (command: string | undefined, entry: string | undefined) =>
    !!command?.startsWith('/') && (entry === '__sandbox-mount-launcher'
      || !!entry?.endsWith('/sandbox-mount-launcher.js'));
  if (commandLine[3] === 'botmux-isolation-pinned') {
    return (commandLine[2] === inlineLauncherScript() || commandLine[2] === inlineLauncherScript(true))
      && validHelper(commandLine[4], commandLine[5])
      && validPin(commandLine[6], commandLine[7], commandLine[8])
      && !!commandLine[9]
      && commandLine[10] === '--seccomp'
      && commandLine[11] === '3';
  }
  if (commandLine[3] === 'botmux-isolation-args-file-pinned') {
    return (commandLine[2] === argsFileLauncherScript() || commandLine[2] === argsFileLauncherScript(true))
      && !!commandLine[4]
      && validHelper(commandLine[5], commandLine[6])
      && validPin(commandLine[7], commandLine[8], commandLine[9])
      && !!commandLine[10]
      && commandLine[11] === '--seccomp'
      && commandLine[12] === '3'
      && commandLine[13] === '--args'
      && commandLine[14] === '5'
      && commandLine[15] === '--'
      && !!commandLine[16];
  }
  if (commandLine[3] === 'botmux-isolation') {
    return (commandLine[2] === inlineLauncherScript() || commandLine[2] === inlineLauncherScript(true))
      && !!commandLine[4]
      && commandLine[5] === '--seccomp'
      && commandLine[6] === '3';
  }
  if (commandLine[3] === 'botmux-isolation-args-file') {
    return (commandLine[2] === argsFileLauncherScript() || commandLine[2] === argsFileLauncherScript(true))
      && !!commandLine[4]
      && !!commandLine[5]
      && commandLine[6] === '--seccomp'
      && commandLine[7] === '3'
      && commandLine[8] === '--args'
      && commandLine[9] === '5'
      && commandLine[10] === '--'
      && !!commandLine[11];
  }
  return false;
}

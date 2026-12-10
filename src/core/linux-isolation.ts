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

export interface LinuxIsolationLaunchOptions {
  blockUserns?: boolean;
}

/** Feed bwrap a private anonymous filter pipe without consuming PTY stdin.
 * No mutable profile file, inherited descriptor requirement, native addon or
 * installed helper is needed (including in the standalone binary). The tiny
 * POSIX shell adapter works with both PTY and persistent terminal backends.
 * bwrap must install the filter before exec; failure never runs the CLI bare.
 */
export function linuxIsolationLaunch(bin: string, args: string[], opts?: LinuxIsolationLaunchOptions): { bin: string; args: string[] } {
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
  return {
    bin: '/bin/sh',
    args: [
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

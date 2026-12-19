import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  isLinuxIsolationLauncher,
  linuxIsolationDetected,
  linuxIsolationLaunch,
  linuxIsolationLaunchViaArgsFile,
  pinnedLauncherRequiresFd5,
} from '../src/core/linux-isolation.js';
import { prepareCredentialOnlySandbox } from '../src/adapters/backend/sandbox.js';
import { tsEvalArgs, tsRunnerPrefix } from './helpers/ts-runner.js';
import { readPersistedSessionRows, seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { hostBwrap } from './helpers/host-bwrap.js';

const supported = ['x64', 'arm64', 'ia32', 'arm'].includes(process.arch);
const linux = process.platform === 'linux';
const singleBwrapProbe = linux
  ? spawnSync(hostBwrap(), [
    '--ro-bind', '/', '/', '--unshare-user', '--unshare-pid', '--proc', '/proc',
    '--', '/bin/true',
  ], { encoding: 'utf8', timeout: 5_000 })
  : undefined;
const canRunBwrap = singleBwrapProbe?.status === 0;
const singleBwrapReason = !canRunBwrap
  ? singleBwrapProbe?.error?.message
    ?? (singleBwrapProbe?.stderr?.trim() || `exit ${singleBwrapProbe?.status ?? singleBwrapProbe?.signal ?? 'unknown'}`)
  : undefined;
if (linux && !canRunBwrap) {
  console.warn(`[linux-isolation] bwrap kernel-probe cases will SKIP — single-level bwrap probe failed or bwrap is absent: ${singleBwrapReason}`);
}
const repoRoot = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const bwrapArgs = ['--ro-bind', '/', '/', '--unshare-user', '--unshare-pid',
  '--unshare-net', '--proc', '/proc', '--dev', '/dev', '--'];

// The nested cases start a second bwrap INSIDE the first, which needs more than
// `canRunBwrap` proves. Ubuntu 26.04 (GitHub's `ubuntu-latest` since 2026-11)
// loads AppArmor's bwrap-userns-restrict profile: /usr/bin/bwrap itself may
// create namespaces, but everything it runs is confined as
// `bwrap//&unpriv_bwrap`, which denies all capabilities. The inner bwrap is
// then refused CAP_SYS_ADMIN for its new namespaces (kernel audit:
// apparmor="DENIED" operation="capable" profile="unpriv_bwrap"
// capname="sys_admin") and exits 1 with "No permissions to create a new
// namespace", while one level still works. Probe that exact shape with plain
// bwrap: no product code is involved, so a regression in linuxIsolationLaunch
// fails the cases instead of skipping them. ci.yml unloads the profile so the
// cases still run for real on CI.
const nestedBwrap = canRunBwrap && supported
  ? spawnSync(hostBwrap(), [...bwrapArgs, hostBwrap(), ...bwrapArgs, '/bin/true'], { encoding: 'utf8', timeout: 5_000 })
  : undefined;
const canNestBwrap = nestedBwrap?.status === 0;
if (nestedBwrap && !canNestBwrap) {
  const why = nestedBwrap.error?.message ?? (nestedBwrap.stderr.trim() || `exit ${nestedBwrap.status ?? nestedBwrap.signal}`);
  console.warn(`[linux-isolation] nested-namespace cases will SKIP — this host cannot run bwrap inside bwrap: ${why}`);
}
// CI must deliver working bwrap (single-level AND nested; scripts/ci-enable-bwrap.sh):
// fail loudly instead of silently skipping the kernel-probe coverage when either level
// is unavailable. Non-Linux hosts and unsupported architectures keep their exemption.
if (process.env.CI && linux && supported && !canNestBwrap) {
  const why = nestedBwrap
    ? (nestedBwrap.error?.message ?? (nestedBwrap.stderr.trim() || `exit ${nestedBwrap.status ?? nestedBwrap.signal}`))
    : singleBwrapReason;
  throw new Error(`bwrap kernel-probe cases must not be skipped in CI: ${why}; scripts/ci-enable-bwrap.sh no longer delivers working namespaces`);
}
const itNested = it.skipIf(!canNestBwrap);
// 阳性对照：不启用兼容过滤时，同一套 bwrap 与 --cap-drop ALL 下允许创建嵌套 userns。
// AppArmor 等宿主策略本身拒绝嵌套 userns 时跳过因果断言，避免假绿。
// 用 `unshare -U`（只创建 user namespace）而非 `-Ur`：后者还要写 uid_map，在 root +
// --cap-drop ALL 的宿主上会因缺少父命名空间 CAP_SETUID 而在写映射阶段失败，与 seccomp
// 无关，会让对照恒失败、用例在 root/自建 runner 上被静默跳过。
const canNestUserns = canRunBwrap && supported && (() => {
  const control = linuxIsolationLaunch(hostBwrap(), [
    '--cap-drop', 'ALL', ...bwrapArgs, '/bin/sh', '-c', 'unshare -U true',
  ]);
  return spawnSync(control.bin, control.args, { stdio: 'ignore', timeout: 5_000 }).status === 0;
})();
const itNestUserns = it.skipIf(!canNestUserns);

type Launch = ReturnType<typeof linuxIsolationLaunch>;

// Inspect the exact bytes supplied to bwrap, not a second filter generator.
function filterBytes(launch: Launch): Buffer {
  const encoded = launch.args[1]!.match(/printf '((?:\\[0-7]{3})+)'/)![1]!;
  return Buffer.from(encoded.match(/\\[0-7]{3}/g)!.map(byte => parseInt(byte.slice(1), 8)));
}

function replaceFilter(launch: Launch, bytes: Buffer): Launch {
  const octal = [...bytes].map(byte => `\\${byte.toString(8).padStart(3, '0')}`).join('');
  const args = [...launch.args];
  args[1] = args[1]!.replace(/printf '(?:\\[0-7]{3})+'/, () => `printf '${octal}'`);
  return { bin: launch.bin, args };
}

function evaluate(bytes: Buffer, arch: number, nr: number, which = 0, who = 1, highBits = 0xffffffff): number {
  const data = Buffer.alloc(64);
  data.writeUInt32LE(nr >>> 0, 0);
  data.writeUInt32LE(arch, 4);
  data.writeUInt32LE(which >>> 0, 16);
  data.writeUInt32LE(who >>> 0, 24);
  // Linux ignores these upper argument bits even in the 64-bit ABI.
  data.writeUInt32LE(highBits, 20);
  data.writeUInt32LE(highBits, 28);
  let accumulator = 0;
  for (let pc = 0; pc < bytes.length / 8; pc++) {
    const offset = pc * 8;
    const code = bytes.readUInt16LE(offset);
    const k = bytes.readUInt32LE(offset + 4);
    if (code === 0x20) accumulator = data.readUInt32LE(k);
    else if (code === 0x54) accumulator = (accumulator & k) >>> 0;
    else if (code === 0x15) pc += bytes[offset + (accumulator === k ? 2 : 3)]!;
    else if (code === 0x45) pc += bytes[offset + ((accumulator & k) !== 0 ? 2 : 3)]!;
    else if (code === 0x06) return k;
    else throw new Error(`unexpected BPF instruction ${code}`);
  }
  throw new Error('filter did not return');
}

describe.skipIf(!supported)('Linux isolation filter', () => {
  it('继续识别升级前已运行 pane 的固定启动参数', () => {
    // 升级前（f858e0977）已存活的 pane 持有未带 blockUserns 的原始过滤字节。
    const legacyOctal = String.raw`\040\000\000\000\004\000\000\000\025\000\000\004\076\000\000\300\040\000\000\000\000\000\000\000\124\000\000\000\377\377\377\277\025\000\016\000\214\000\000\000\006\000\000\000\000\000\377\177\025\000\000\003\267\000\000\300\040\000\000\000\000\000\000\000\025\000\012\000\215\000\000\000\006\000\000\000\000\000\377\177\025\000\000\003\003\000\000\100\040\000\000\000\000\000\000\000\025\000\006\000\140\000\000\000\006\000\000\000\000\000\377\177\025\000\000\003\050\000\000\100\040\000\000\000\000\000\000\000\025\000\002\000\140\000\000\000\006\000\000\000\000\000\377\177\006\000\000\000\000\000\000\200\040\000\000\000\020\000\000\000\025\000\000\003\000\000\000\000\040\000\000\000\030\000\000\000\025\000\000\001\001\000\000\000\006\000\000\000\001\000\005\000\006\000\000\000\000\000\377\177`;
    const legacyInline = [
      '/bin/sh', '-c',
      `exec 4<&0 || exit; printf '${legacyOctal}' | { exec "$@" 3<&0 0<&4 4<&-; }`,
      'botmux-isolation', '/usr/bin/bwrap', '--seccomp', '3', '--', '/bin/true',
    ];
    const legacyArgsFile = [
      '/bin/sh', '-c',
      `exec 4<&0 || exit; exec 5<"$1" || exit; rm -f -- "$1" || exit; shift; printf '${legacyOctal}' | { exec "$@" 3<&0 0<&4 4<&-; }`,
      'botmux-isolation-args-file', '/tmp/bwrap-args-old', '/usr/bin/bwrap', '--seccomp', '3', '--args', '5', '--', '/bin/true',
    ];
    expect(isLinuxIsolationLauncher(legacyInline)).toBe(true);
    expect(isLinuxIsolationLauncher(legacyArgsFile)).toBe(true);
  });

  it('recognizes only the fixed noninteractive launcher, never a bare shell or copied label', () => {
    const launch = linuxIsolationLaunch('/usr/bin/bwrap', ['--', '/bin/true']);
    const commandLine = [launch.bin, ...launch.args];
    expect(isLinuxIsolationLauncher(commandLine)).toBe(true);
    expect(isLinuxIsolationLauncher(['/bin/sh', '-i'])).toBe(false);
    expect(isLinuxIsolationLauncher(['/bin/sh', '-c', 'exec /bin/sh -i', 'botmux-isolation'])).toBe(false);
    const replacedScript = [...commandLine];
    replacedScript[2] = 'read input; eval "$input"';
    expect(isLinuxIsolationLauncher(replacedScript)).toBe(false);
    const missingFilter = [...commandLine];
    missingFilter[5] = '--ro-bind';
    expect(isLinuxIsolationLauncher(missingFilter)).toBe(false);
  });

  it('recognizes the fixed args-file launcher without trusting a copied label', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-isolation-args-file-shape-'));
    try {
      const launch = linuxIsolationLaunchViaArgsFile(
        '/usr/bin/bwrap',
        ['--ro-bind', '/', '/'],
        ['/bin/true'],
        root,
      );
      const commandLine = [launch.bin, ...launch.args];
      expect(isLinuxIsolationLauncher(commandLine)).toBe(true);
      const replacedScript = [...commandLine];
      replacedScript[2] = 'rm -f -- "$1"; shift; exec "$@"';
      expect(isLinuxIsolationLauncher(replacedScript)).toBe(false);
      launch.cleanup();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('recognizes pinned-directory inline and args-file launchers with strict argv', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-isolation-pinned-shape-'));
    const pin = { source: root, device: '123', inode: '456', fd: 6 as const };
    const pinnedLauncher = { command: '/node', args: ['/repo/dist/sandbox-mount-launcher.js'] };
    let file: ReturnType<typeof linuxIsolationLaunchViaArgsFile> | undefined;
    try {
      const inline = linuxIsolationLaunch('bwrap', ['--ro-bind-fd', '6', root, '--', 'true'], {
        pinnedDirectory: pin,
        pinnedLauncher,
      });
      file = linuxIsolationLaunchViaArgsFile('bwrap', ['--ro-bind-fd', '6', root], ['true'], root, {
        pinnedDirectory: pin,
        pinnedLauncher,
      });
      for (const launch of [inline, file]) {
        const argv = [launch.bin, ...launch.args];
        expect(isLinuxIsolationLauncher(argv)).toBe(true);
        for (let index = 0; index < (launch === file ? 17 : 12); index += 1) {
          const altered = [...argv];
          altered[index] = index === 2 ? argv[index] + ' ' : '';
          expect(isLinuxIsolationLauncher(altered), `index ${index}`).toBe(false);
        }
      }
      expect(filterBytes(inline)).toEqual(filterBytes(file));
    } finally {
      file?.cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('recognizes which bwrap argv consumes descriptor 5 for the mount helper', () => {
    // tmux/hc args-file form.
    expect(pinnedLauncherRequiresFd5(['--seccomp', '3', '--args', '5', '--', 'bwrap'])).toBe(true);
    // network policy stacks a second seccomp filter on fd 5.
    expect(pinnedLauncherRequiresFd5(['--add-seccomp-fd', '3', '--add-seccomp-fd', '5', '--', 'bwrap'])).toBe(true);
    // Ordinary inline pin only uses fd 3 for seccomp; fd 5 is unused.
    expect(pinnedLauncherRequiresFd5(['--seccomp', '3', '--ro-bind-fd', '6', '/x', '/x', '--', 'true'])).toBe(false);
    // A value other than 5 does not reserve fd 5.
    expect(pinnedLauncherRequiresFd5(['--add-seccomp-fd', '7', '--', 'bwrap'])).toBe(false);
  });

  it('does not let CLI arguments after the -- separator reserve fd 5', () => {
    // A CLI business argument must never be mistaken for a bwrap option;
    // otherwise the helper pins an unrelated runtime descriptor (eventfd) on fd 5.
    const cli = ['/bin/sh', '-c', 'probe', 'sh'];
    expect(pinnedLauncherRequiresFd5(['--seccomp', '3', '--', ...cli, '--seccomp', '5'])).toBe(false);
    expect(pinnedLauncherRequiresFd5(['--args', '5', '--', ...cli, '--args', '5'])).toBe(true);
    expect(pinnedLauncherRequiresFd5(['--args', '5', '--', ...cli, '--add-seccomp-fd', '5'])).toBe(true);
    expect(pinnedLauncherRequiresFd5(['--seccomp', '3', '--', ...cli, '--add-seccomp-fd', '5'])).toBe(false);
    // The genuine pre-separator role still wins even if the CLI mimics it.
    expect(pinnedLauncherRequiresFd5(['--add-seccomp-fd', '5', '--', ...cli, '--seccomp', '5'])).toBe(true);
  });

  it('creates the args file with mode 0600 even under a restrictive process umask', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-isolation-args-file-mode-'));
    const previousUmask = process.umask(0o777);
    let launch: ReturnType<typeof linuxIsolationLaunchViaArgsFile> | undefined;
    try {
      launch = linuxIsolationLaunchViaArgsFile('bwrap', ['--ro-bind', '/', '/'], ['/bin/true'], root);
      expect(statSync(launch.argsFile).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(previousUmask);
      launch?.cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    [0xc000003e, 140, 0], [0xc000003e, 140, 0x40000000],
    [0xc00000b7, 141, 0], [0x40000003, 96, 0], [0x40000028, 96, 0],
  ])('denies only the probe in ABI %s (syscall %s, bit %s)', (arch, syscall, bit) => {
    const bytes = filterBytes(linuxIsolationLaunch('bwrap', []));
    for (let nr = 0; nr < 600; nr++) {
      expect(evaluate(bytes, arch!, nr | bit!)).toBe(nr === syscall ? 0x00050001 : 0x7fff0000);
    }
    for (const [which, who] of [[0, 0], [0, 2], [0, -1], [1, 1], [2, 1]]) {
      expect(evaluate(bytes, arch!, syscall! | bit!, which, who)).toBe(0x7fff0000);
    }
  });

  it.each([
    [0xc000003e, 0, 140, 272, 56], [0xc000003e, 0x40000000, 140, 272, 56],
    [0xc00000b7, 0, 141, 97, 220], [0x40000003, 0, 96, 310, 120], [0x40000028, 0, 96, 337, 120],
  ] as const)('兼容模式仅按 ABI %s、系统调用位 %s 和 flags 拦截', (arch, bit, priority, unshare, clone) => {
    const bytes = filterBytes(linuxIsolationLaunch('bwrap', [], { blockUserns: true }));
    const allow = 0x7fff0000, eperm = 0x00050001, enosys = 0x00050026;
    const newUser = 0x10000000, newMount = 0x20000;
    for (const nr of [clone, unshare]) {
      for (const flags of [newUser, newUser | 17, newUser | newMount]) {
        for (const highBits of [0, 0xffffffff]) {
          expect(evaluate(bytes, arch, nr | bit, flags, 0, highBits)).toBe(eperm);
        }
      }
    }
    expect(evaluate(bytes, arch, unshare | bit, 0x04000000)).toBe(allow); // CLONE_NEWUTS
    expect(evaluate(bytes, arch, clone | bit, 17)).toBe(allow); // SIGCHLD
    expect(evaluate(bytes, arch, clone | bit, 0x10000)).toBe(allow); // CLONE_THREAD
    expect(evaluate(bytes, arch, priority | bit, 0, 2)).toBe(allow);
    for (let nr = 0; nr < 600; nr++) {
      expect(evaluate(bytes, arch, nr | bit)).toBe(nr === priority ? eperm : nr === 435 ? enosys : allow);
    }
    if (arch !== 0xc000003e) expect(evaluate(bytes, arch, 435 | 0x40000000)).toBe(allow);
    for (const unknown of [0, 0x800000b7, 0xdeadbeef]) {
      expect(evaluate(bytes, unknown, clone | bit, newUser)).toBe(0x80000000);
    }
  });

  it.each([false, true])('两种传参方式使用相同过滤器并严格校验 argv（blockUserns=%s）', blockUserns => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-filter-'));
    try {
      const inline = linuxIsolationLaunch('bwrap', ['--', 'true'], { blockUserns });
      const file = linuxIsolationLaunchViaArgsFile('bwrap', [], ['true'], root, { blockUserns });
      expect(filterBytes(inline)).toEqual(filterBytes(file));
      for (const launch of [inline, file]) {
        const argv = [launch.bin, ...launch.args];
        expect(isLinuxIsolationLauncher(argv)).toBe(true);
        for (let index = 0; index < (launch === file ? 12 : 7); index++) {
          const altered = [...argv];
          altered[index] = index === 2 ? argv[index] + ' ' : '';
          expect(isLinuxIsolationLauncher(altered)).toBe(false);
        }
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('fails closed for unknown or opposite-endian ABIs', () => {
    const bytes = filterBytes(linuxIsolationLaunch('bwrap', []));
    for (const arch of [0, 0x800000b7, 0xdeadbeef]) {
      expect(evaluate(bytes, arch, 141)).toBe(0x80000000);
    }
  });
});

describe.skipIf(!canRunBwrap || !supported)('Linux isolation kernel probe', () => {
  const snippet = tsEvalArgs(`
    import { getPriority } from 'node:os';
    import { readFileSync } from 'node:fs';
    import { linuxIsolationDetected } from './src/core/linux-isolation.js';
    import { isIsolatedCliProcess } from './src/core/managed-origin-capability.js';
    console.log(JSON.stringify({
      isolated: linuxIsolationDetected(), offline: isIsolatedCliProcess({}, ''),
      ownPriority: getPriority(), input: readFileSync(0, 'utf8'),
    }));
  `);
  const { command, prefixArgs } = tsRunnerPrefix();
  const cli = [command, ...prefixArgs, ...snippet.args];
  const cleanCli = ['/usr/bin/env', '-i', ...cli];

  function run(launch: Launch) {
    const result = spawnSync(launch.bin, launch.args, {
      cwd: repoRoot, encoding: 'utf8', input: 'interactive stdin', timeout: 15_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  }

  it('keeps long bwrap options out of tmux-facing argv and preserves CLI argv exactly', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-isolation-long-args-'));
    const specialArgs = [
      'plain',
      'space value',
      'single\'quote',
      'double"quote',
      '$dollar `backtick` \\ slash',
      'line\nbreak',
      '',
    ];
    const longOptions = [
      '--ro-bind', '/', '/',
      '--unshare-user', '--unshare-pid', '--proc', '/proc', '--dev', '/dev',
      ...Array.from({ length: 512 }, (_, index) => [
        '--setenv',
        `BOTMUX_LONG_OPTION_${index}`,
        `padding-${index}-${'x'.repeat(40)}`,
      ]).flat(),
    ];
    const command = ['/bin/sh', '-c', 'printf \'%s\\0\' "$@"', 'botmux-argv', ...specialArgs];
    const originalBytes = Buffer.byteLength(['bwrap', '--seccomp', '3', ...longOptions, '--', ...command].join('\0'));
    expect(originalBytes).toBeGreaterThan(16 * 1024);

    const launch = linuxIsolationLaunchViaArgsFile('bwrap', longOptions, command, root);
    try {
      const tmuxFacingBytes = Buffer.byteLength([launch.bin, ...launch.args].join('\0'));
      expect(tmuxFacingBytes).toBeLessThan(8 * 1024);
      expect(statSync(launch.argsFile).mode & 0o777).toBe(0o600);

      const result = spawnSync(launch.bin, launch.args, {
        cwd: repoRoot,
        timeout: 15_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr.toString()).toBe(0);
      expect(result.stdout).toEqual(Buffer.from(`${specialArgs.join('\0')}\0`));
      expect(existsSync(launch.argsFile)).toBe(false);
    } finally {
      launch.cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it('keeps an ordinary host unmarked, including a bare HOME', () => {
    expect(linuxIsolationDetected()).toBe(false);
    expect(run({ bin: cleanCli[0]!, args: cleanCli.slice(1) })).toMatchObject({
      isolated: false, offline: false, input: 'interactive stdin',
    });
  });

  it('survives a cleared environment and preserves stdin/current priority', () => {
    expect(run(linuxIsolationLaunch('bwrap', [...bwrapArgs, ...cleanCli]))).toEqual({
      isolated: true, offline: true, input: 'interactive stdin', ownPriority: expect.any(Number),
    });
  }, 20_000);

  it('兼容模式下 CLI 和子进程正常运行，只读挂载无法重新挂成可写', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-compat-mount-')));
    try {
      const script = [
        'set -eu',
        'command -v mount >/dev/null',
        'if mount -o remount,rw,bind "$1"; then exit 22; fi',
        'shift',
        '"$@"',
      ].join('\n');
      const launch = linuxIsolationLaunch(hostBwrap(), [
        '--cap-drop', 'ALL', ...bwrapArgs.slice(0, -1), '--ro-bind', root, root,
        '--', '/bin/sh', '-c', script, 'compat', root, ...cleanCli,
      ], { blockUserns: true });
      expect(run(launch)).toMatchObject({ isolated: true, input: 'interactive stdin' });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 20_000);

  itNestUserns('兼容模式过滤器实际阻断嵌套 userns（带未启用过滤的阳性对照）', () => {
    const launch = linuxIsolationLaunch(hostBwrap(), [
      '--cap-drop', 'ALL', ...bwrapArgs, '/bin/sh', '-c', 'unshare -U true',
    ], { blockUserns: true });
    const result = spawnSync(launch.bin, launch.args, { encoding: 'utf8', timeout: 10_000 });
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
  }, 20_000);

  itNested('survives another user/PID/mount namespace with no environment markers', () => {
    expect(run(linuxIsolationLaunch('bwrap', [
      ...bwrapArgs, 'bwrap', ...bwrapArgs, ...cleanCli,
    ]))).toMatchObject({ isolated: true, offline: true });
  });

  itNested.each([0, 3, 38])('does not trust an overlaid seccomp errno %s', errno => {
    const inner = linuxIsolationLaunch('bwrap', [...bwrapArgs, ...cleanCli]);
    const bytes = filterBytes(inner);
    let replaced = 0;
    for (let offset = 0; offset < bytes.length; offset += 8) {
      if (bytes.readUInt16LE(offset) === 0x06 && bytes.readUInt32LE(offset + 4) === 0x00050001) {
        bytes.writeUInt32LE(0x00050000 | errno, offset + 4);
        replaced++;
      }
    }
    expect(replaced).toBe(1);
    const stacked = replaceFilter(inner, bytes);
    expect(run(linuxIsolationLaunch('bwrap', [
      ...bwrapArgs, stacked.bin, ...stacked.args,
    ]))).toMatchObject({ isolated: true, offline: true });
  });

  it('never executes the CLI if bwrap cannot install the filter', () => {
    const launch = replaceFilter(linuxIsolationLaunch('bwrap', [
      ...bwrapArgs, '/bin/sh', '-c', 'printf should-not-run',
    ]), Buffer.from([0]));
    const result = spawnSync(launch.bin, launch.args, { encoding: 'utf8', timeout: 5_000 });
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain('should-not-run');
    expect(result.stderr).toContain('seccomp');
  });

  it('marks credential-only bwrap as isolated even after all BOTMUX env is removed', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-kernel-marker-')));
    const hidden = join(root, 'authority');
    mkdirSync(hidden);
    try {
      const launch = prepareCredentialOnlySandbox({
        hideDirectories: [hidden], hideFiles: [], workingDir: repoRoot,
        cliBin: cleanCli[0]!, cliArgs: cleanCli.slice(1),
      });
      expect(launch).not.toBeNull();
      // A private /dev makes the runtime fixture independent of the host's
      // container device mounts (Bun can abort on those even without seccomp).
      launch!.args.splice(launch!.args.indexOf('--'), 0, '--dev', '/dev');
      expect(run(launch!)).toMatchObject({ isolated: true, offline: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses offline session mutation in credential-only mode with a writable store', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-kernel-offline-')));
    const hidden = join(root, 'authority');
    const dataDir = join(root, 'data');
    mkdirSync(hidden);
    mkdirSync(dataDir);
    const row = { sessionId: 'session', chatId: 'oc_test', rootMessageId: 'om_test',
      title: 'fixture', status: 'active', createdAt: new Date(0).toISOString(), larkAppId: 'app-test' };
    seedPersistedSessionRows(dataDir, 'app-test', { session: row });
    try {
      const launch = prepareCredentialOnlySandbox({
        hideDirectories: [hidden], hideFiles: [], workingDir: repoRoot,
        cliBin: '/usr/bin/env', cliArgs: ['-i', `HOME=${root}`, `SESSION_DATA_DIR=${dataDir}`,
          `BOTS_CONFIG=${join(root, 'bots.json')}`, command, ...prefixArgs,
          join(repoRoot, 'src/cli.ts'), 'delete', 'session'],
      });
      expect(launch).not.toBeNull();
      launch!.args.splice(launch!.args.indexOf('--'), 0, '--dev', '/dev', '--unshare-net');
      const result = spawnSync(launch!.bin, launch!.args, {
        cwd: repoRoot, encoding: 'utf8', timeout: 15_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain('隔离会话内不能离线修改会话');
      expect(readPersistedSessionRows(dataDir, 'app-test').session).toEqual(row);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});

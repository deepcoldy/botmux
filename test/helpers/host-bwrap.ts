import { compileToBwrap, type CompileBwrapOpts, type FsPolicy } from '../../src/adapters/cli/fs-policy.js';
import { linuxIsolationLaunch } from '../../src/core/linux-isolation.js';
import { bwrapExecutable, bwrapSupportsDisableUserns } from '../../src/core/system-bwrap.js';

// 同一套真实挂载夹具的能力探测、选项编译和进程启动必须使用同一个 bwrap；
// 按需解析，避免在非 Linux 平台收集测试文件时触发子进程探测。
export function hostBwrap(): string {
  return bwrapExecutable() ?? 'bwrap';
}

export function compileHostBwrap(policy: FsPolicy, opts: CompileBwrapOpts) {
  const bin = hostBwrap();
  return compileToBwrap(policy, { ...opts, disableUserns: bwrapSupportsDisableUserns(bin) });
}

export function hostBwrapLaunch(args: string[]): [string, string[]] {
  const bin = hostBwrap();
  const launch = linuxIsolationLaunch(bin, args, { blockUserns: !bwrapSupportsDisableUserns(bin) });
  return [launch.bin, launch.args];
}

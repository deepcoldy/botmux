import { mergeGlobalConfig, readGlobalConfig, globalConfigPath } from '../global-config.js';
import { sessionTempCacheRoot } from '../core/session-temp.js';
import {
  defaultSessionTempCacheRoot,
  isValidSessionTmpIdleMaxDays,
  validateSessionTmpRootWrite,
} from '../core/session-temp-config.js';

function usage(): void {
  console.error(`用法:
  botmux session-tmp status
  botmux session-tmp root <已存在且可写的绝对目录|~/目录>
  botmux session-tmp root --unset
  botmux session-tmp idle-max-days <非负整数天数>
  botmux session-tmp idle-max-days --unset

sessionTmpRoot 默认 ~/.cache/botmux/session-tmp；sessionTmpIdleMaxDays 默认 0（关闭休眠回收）。`);
}

function status(): number {
  const global = readGlobalConfig();
  console.log(`配置文件: ${globalConfigPath()}`);
  console.log(`sessionTmpRoot: ${global.sessionTmpRoot ?? '(未设置)'}`);
  console.log(`实际 backing root: ${sessionTempCacheRoot()}`);
  console.log(`历史默认 root: ${defaultSessionTempCacheRoot()}`);
  console.log(`sessionTmpIdleMaxDays: ${global.sessionTmpIdleMaxDays ?? 0}（0 = 不回收 active 会话 scratch）`);
  return 0;
}

/** Machine-wide session scratch settings. Writes config only; no restart or
 * live-process migration is attempted. */
export function runSessionTempCommand(args: string[]): number {
  const sub = args[0] ?? 'status';
  if ((args.length === 0 || sub === 'status') && args.length <= 1) return status();

  if (sub === 'root' && args.length === 2) {
    let value: string | null;
    if (args[1] === '--unset') {
      value = null;
    } else {
      const validated = validateSessionTmpRootWrite(args[1]);
      if (!validated.ok) {
        console.error('invalid_sessionTmpRoot: 需要 BOTMUX_HOME 之外、当前用户私有（0700）且可写/可进入的绝对目录（可 ~/ 开头）；首次使用需为空或有 botmux 标记，文件系统根目录不接受。');
        return 1;
      }
      value = validated.value;
    }
    mergeGlobalConfig({ sessionTmpRoot: value });
    console.log(value === null
      ? '✅ 已恢复默认 session-tmp 目录。'
      : `✅ 已设置 sessionTmpRoot=${value}。`);
    console.log('尚无既有 scratch 的新启动/恢复 worker 使用该目录；已有 scratch 的会话保持固定，正在运行的进程不迁移、不自动重启。');
    return 0;
  }

  if (sub === 'idle-max-days' && args.length === 2) {
    let value: number | null;
    if (args[1] === '--unset') {
      value = null;
    } else {
      const days = Number(args[1]);
      if (!isValidSessionTmpIdleMaxDays(days)) {
        console.error('invalid_sessionTmpIdleMaxDays: 需要非负安全整数天数；0 表示关闭。');
        return 1;
      }
      value = days === 0 ? null : days;
    }
    mergeGlobalConfig({ sessionTmpIdleMaxDays: value });
    console.log(value === null
      ? '✅ 已关闭休眠 active 会话 scratch 回收。'
      : `✅ 已设置休眠回收阈值 ${value} 天；仍需整树超时且零存活进程引用。`);
    return 0;
  }

  usage();
  return 1;
}

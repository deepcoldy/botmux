/**
 * hook-command.ts
 *
 * 独立模块：构造 `botmux hook <cliId>` 的完整调用字符串。
 *
 * 之所以从本模块自身位置回推 cli.js，而非使用 process.argv[1]：
 *   - daemon 由 pm2 以 `dist/index-daemon.js` 启动，daemon 进程的 argv[1]
 *     是 index-daemon.js——它只 startDaemon()，不处理 hook 子命令。
 *   - 编译后本文件位于 `<pkgRoot>/dist/adapters/hook-command.js`，
 *     CLI 入口固定在 `<pkgRoot>/dist/cli.js`（package.json `bin.botmux` 指向它），
 *     即 `../cli.js`。源码 checkout 和 npm global 安装都如此——布局一致。
 *
 * ⚠️ 编译版单文件二进制（`bun build --compile`）不满足上面那条「布局一致」：
 * 模块图在虚拟只读的 `/$bunfs/` 下，`__dirname` 是 `/$bunfs/root`，于是
 * `join(__dirname,'..','cli.js')` 得到 `/$bunfs/cli.js`。这条路径**两重坏**，实测：
 *   ① `/$bunfs/` 只在本进程内可见——hook 命令恰恰是**交给别的进程**执行的
 *      （Claude / grok / opencode 从 settings.json 里读出来跑），子进程实测
 *      `CHILD_NO_BUNFS`；
 *   ② 这些字符串由 shell 执行，而双引号内**未转义的 `$bunfs` 被 sh 展开成空串**，
 *      `"/$bunfs/cli.js"` 实测解析成 `//cli.js`——连字面路径都不是。
 * 也就是说编译版写出的 hook 全部失效，且失效方式是「命令找不到」而非报错。
 *
 * 修法与 `src/core/self-spawn.ts` 同构：编译态**不拼路径**，直接 exec 二进制自身
 * 并把子命令当普通参数传（实测编译版 `botmux hook claude-code` /
 * `session-ready` / `user-prompt-hook` 三者都正常 dispatch，exit 0）。Node 态
 * 逐字不变——实测 Node 侧**必须**带 `cli.js` 路径，不带则 MODULE_NOT_FOUND，
 * 所以这里必须分流，不能收敛成同一条。
 *
 * 不从 worker-pool 导入，也不从 adapter 导入 worker-pool——避免循环依赖。
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { shellQuote } from '../core/cli-launch-mode.js';
import { isStandaloneBinary } from '../core/self-spawn.js';
import { resolveNativeSubagentRuntimeHookWrapperPath } from '../core/botmux-wrapper.js';
import { STATUSLINE_BUN_THREAD_ENV } from '../services/statusline-command.js';

const require = createRequire(import.meta.url);

/**
 * 一条 botmux 子命令的 argv 形式。
 *
 * 编译态：`[<binary>, ...subcommand]`——没有脚本路径这一项。
 * Bun 源码态：`[<bun>, <src/cli.ts>, ...subcommand]`。
 * Node 编译态：`[<node>, <dist/cli.js>, ...subcommand]`。
 *
 * 可注入 moduleUrl/runtime 让测试验证源码态与 dist 态路径，而不改全局 argv。
 */
export function botmuxInvocation(
  subcommand: string[],
  standalone: boolean = isStandaloneBinary(),
  moduleUrl: string = import.meta.url,
  bunRuntime: boolean = 'Bun' in globalThis,
  entry: 'cli' | 'standalone-entry' = 'cli',
): { cmd: string; args: string[] } {
  if (standalone) {
    // process.execPath 是**真实磁盘路径**（编译态下也是），所以对别的进程有效。
    return { cmd: process.execPath, args: [...subcommand] };
  }
  if (moduleUrl.endsWith('.ts')) {
    const cli = fileURLToPath(new URL(`../${entry}.ts`, moduleUrl));
    // `tsx src/index-daemon.ts` is also a supported source-mode daemon. A Node
    // parent therefore must carry the loader into the hook child; Bun can run
    // the TypeScript entry directly.
    return bunRuntime
      ? { cmd: process.execPath, args: [cli, ...subcommand] }
      : { cmd: process.execPath, args: ['--import', require.resolve('tsx'), cli, ...subcommand] };
  }
  const moduleDir = dirname(fileURLToPath(moduleUrl));
  return { cmd: process.execPath, args: [join(moduleDir, '..', `${entry}.js`), ...subcommand] };
}

/** PostToolUse can run after every shell call, so enter before loading the full CLI. */
export function boardSyncHookCommandParts(cliId: string): { cmd: string; args: string[] } {
  return botmuxInvocation(['hook', cliId, 'board-sync'], undefined, undefined, undefined, 'standalone-entry');
}

/** Backward-compatible alias for Antigravity board-sync hook invocation parts. */
export function antigravityBoardSyncHookCommandParts(): { cmd: string; args: string[] } {
  return boardSyncHookCommandParts('antigravity');
}

export function botmuxShellCommand(
  subcommand: string[],
  standalone: boolean = isStandaloneBinary(),
  moduleUrl: string = import.meta.url,
  bunRuntime: boolean = 'Bun' in globalThis,
  entry: 'cli' | 'standalone-entry' = 'cli',
): string {
  const { cmd, args } = botmuxInvocation(subcommand, standalone, moduleUrl, bunRuntime, entry);
  const prefix = [cmd, ...args.slice(0, args.length - subcommand.length)];
  const suffix = subcommand.map(arg => /^[A-Za-z0-9_-]+$/.test(arg) ? arg : shellQuote(arg));
  return [...prefix.map(shellQuote), ...suffix].join(' ');
}

/**
 * 把一条调用渲染成 **POSIX shell 命令字符串**。可执行文件和每个参数都独立引用，
 * 使空格及 shell 元字符保持为字面值，同时保留 argv 边界。
 *
 * 用于 CLI 配置里的 shell command 字段；有 argv API 的调用方应直接用 hookCommandParts。
 */
function renderShellCommand(cliId?: string, ...subcommand: string[]): string {
  return botmuxShellCommand(cliId === undefined ? subcommand : [...subcommand, cliId]);
}

/**
 * 构造 `botmux hook <cliId>` 的 argv 形式 `{ cmd, args }`——规范形态。
 * 调用方用 `spawn(cmd, args)` 直接执行：无需 shell 解析、不怕路径含空格。
 * OpenCode 插件用它（spawnSync），避免「拼成带引号字符串再 split」把路径拆坏。
 */
export function hookCommandParts(cliId: string): { cmd: string; args: string[] } {
  return botmuxInvocation(['hook', cliId]);
}

/**
 * 构造 `botmux hook <cliId>` 的 **shell 命令字符串**。
 * 仅用于「按 shell 字符串执行」的场景，例如写进 Claude Code 的 `~/.claude/settings.json`
 * （其 `command` 字段由 Claude 经 shell 执行）。
 */
export function hookCommandFor(cliId: string): string {
  return renderShellCommand(cliId, 'hook');
}

/**
 * 构造 Claude 家族 `SessionStart` hook 的 **shell 命令字符串** → `botmux session-ready`。
 * 与 `hookCommandFor` 同源的路径解析与加引号策略，
 * 因为它被写进 Claude 进程级 `--settings` 的 `command` 字段、由 Claude 经 shell 执行。
 *
 * 无 cliId 参数：session-ready 只靠 hook 子进程继承的 `BOTMUX_SESSION_ID` /
 * `BOTMUX_LARK_APP_ID` env 定位会话与 daemon，不需要 CLI 类型。
 */
export function sessionReadyHookCommand(): string {
  return renderShellCommand(undefined, 'session-ready');
}

/** 版本化维护入口：旧 CLI 不认识该命令时不发任何 ready 信号。 */
export function claudeCompactionHookCommand(): string {
  return renderShellCommand(undefined, '__claude-compaction-v1');
}

/**
 * 构造 `botmux zcode-session-hook` 的 **argv 形式** `{ cmd, args }`。
 *
 * 与 `hookCommandParts`（`botmux hook <cliId>`，走 askUserQuestion 转发）不同，
 * 这个子命令是 ZCode 的生命周期桥：只记录 native session id 与每轮提交回执，
 * 不参与 ask。它必须按 argv 写入 ZCode 的 `hooks.events.*.hooks[]`
 * （`{type:'process', command, args}`），因为 ZCode 直接 exec 数组、不过 shell。
 */
export function zcodeSessionHookCommandParts(): { cmd: string; args: string[] } {
  return botmuxInvocation(['zcode-session-hook']);
}

/**
 * 构造 dsh-tui 结构化回合空闲上报的 **shell 命令字符串** → `botmux __turn-idle-v2`。
 * 与 `sessionReadyHookCommand` 同源的路径解析与加引号策略：同样写进 CLI 进程的
 * env（`BOTMUX_TURN_IDLE_COMMAND`），由 dsh-tui 的 cordis wrapper 插件在
 * `agent/status` 落到 idle 时按 shell 字符串执行一次。CLI 侧靠子进程继承的
 * `BOTMUX_SESSION_ID` / `BOTMUX_LARK_APP_ID` 定位会话与 owning daemon，
 * 不需要 cliId。
 *
 * 子命令名带协议版本是**跨版本混装的 fail-closed 开关**，不是装饰：
 * 长命的 dsh-tui 进程里跑的是生成时那份 wrapper 插件（v2，会把事件时冻结的
 * turn/attempt/token 放进 payload），而命令指向的 `<dist>/cli.js` 会被 in-place
 * update / rollback 换成**任意版本**。若沿用不带版本的 `turn-idle`，v1 CLI 会
 * 完全不看 payload 里的 v2 身份，改读**执行时**的 marker/capability —— 那时 worker
 * 可能已经旋到下一轮 B，于是 A 轮的 idle 报告自称 B，tuple 与 token 都「确实是当前
 * B」，worker 的精确匹配 fence 通过，B 还在跑就 fireIdle()（真实提前放行）。
 * 仅靠 payload 里的 `v` 字段挡不住：v1 parser 根本不解析它。
 * 换成 v1 不认识的子命令后，混装只会「命令无法解释 → 一个请求都不发」（插件
 * fire-and-forget，静默 fail-closed），该轮退回既有兜底路径，绝不误判空闲。
 *
 * 名字用 `__` 前缀（本仓库内部子命令的既有形态，如 `__terminal-smoke`）是为了**结构上
 * 不可能被插件命中**：v1 CLI 的 default 分支是 `runPluginCommandByName(command, …)`
 * 按**精确名**匹配已安装插件声明的 CLI 命令，而插件命令名的语法是
 * `^[a-z][a-z0-9._:-]{0,63}$`（core/plugins/convention-scanner.ts:114，首字符必须是
 * 小写字母）——`__` 开头的名字插件无法声明，因此这条命令在任何插件环境下都只会落到
 * `showHelp()`。若沿用 `turn-idle-v2` 这种合规名字，理论上存在「插件恰好声明同名
 * 命令」时被执行的余地（实测本机无插件、无同名，但那是环境事实，不是语法保证）。
 */
export function turnIdleHookCommand(): string {
  return renderShellCommand(undefined, '__turn-idle-v2');
}

/**
 * 构造 Claude 家族 `UserPromptSubmit` hook 的 shell 命令字符串 → `botmux user-prompt-hook`。
 * 与 sessionReadyHookCommand 同策略：写进全局 settings.json（aiden wrapper 会剥进程级
 * --settings，全局是唯一可靠渠道）。hook 子进程靠继承的 BOTMUX_SESSION_ID /
 * SESSION_DATA_DIR 定位 per-turn sidecar；缺 env / 读不到 sidecar 时空输出 exit 0
 * （fail-open：上下文丢失 < 卡住 prompt），且结构性保证永不 exit 2。
 */
export function userPromptHookCommand(): string {
  return renderShellCommand(undefined, 'user-prompt-hook');
}

/**
 * 构造 Claude Code `StopFailure` hook 的 shell 命令字符串 → `botmux __claude-stop-failure-v1`。
 * 与 userPromptHookCommand 同策略写全局 settings.json。Claude 只在回合因 API 错误结束时
 * 跑它（这条路径不跑 Stop hook），hook 子进程靠继承的 BOTMUX_SESSION_ID /
 * BOTMUX_LARK_APP_ID 上报给本会话 worker，worker 在 transcript 没收口该回合时兜底。
 * 缺 env / daemon 不可达时静默 exit 0；StopFailure 的输出与退出码 Claude 本就忽略。
 * 子命令名带版本、`__` 前缀，与 `__turn-idle-v2` 同理：载荷形状变了就换名字，
 * 新旧混装时旧 CLI 不认识新名字，一个请求都不发。
 */
export function claudeStopFailureHookCommand(): string {
  return renderShellCommand(undefined, '__claude-stop-failure-v1');
}

/**
 * 构造 Claude Code `statusLine.command` 的 shell 命令字符串。
 * 写进**进程级** `--settings`（不写全局：全局只能有一个 statusLine，写进去会覆盖用户自己的；
 * 被 wrapperCli 剥掉时卡片省略即可）。子进程靠继承的 BOTMUX_SESSION_ID 定位落盘目录、靠
 * BOTMUX_STATUSLINE_CHAIN 转发用户原有的 statusline 命令；缺 env 时静默 exit 0。
 *
 * 与其它 hook 不同，这条命令每条 assistant 消息都会被调一次，所以走轻量形态：
 *   - Node/Bun 态指向 `statusline-entry.{js,ts}`（只加载叶子模块），不经 cli.js；
 *     编译态仍是 `<binary> statusline`，由 standalone-entry 在加载 cli.js 前分流。
 *   - Bun 运行时（非 Windows）在命令前加 JSC 线程限制（STATUSLINE_BUN_THREAD_ENV）：
 *     Bun 默认按核数开 GC marker 与并发 JIT 线程，64 核机器上一个短命进程就是几十个线程。
 *     Node 不认这两个变量，所以只在 Bun 下加；Windows 的 shell 不支持 `A=b cmd` 前缀。
 *   - 非 Windows 下加 POSIX `exec`（放在 env 赋值之后、可执行文件之前）：`/bin/sh`（尤其
 *     Debian/Ubuntu 的 `dash`）在 `sh -c` 下不做尾部 exec 优化，会保活外层 `sh` 并 fork
 *     子进程；当宿主 CLI（如 Antigravity `agy` 或超时取消仅杀直接子进程 PID 的 CLI）杀掉
 *     外层 `sh` 时，内层 `botmux statusline` 会沦为 `PPid=1` 孤儿进程。加 `exec` 让其原地
 *     `execve` 替换 `sh`，取消信号直达 `botmux statusline` 自身且省去一次 `fork()`。
 */
export function statuslineHookCommand(
  standalone: boolean = isStandaloneBinary(),
  moduleUrl: string = import.meta.url,
  bunRuntime: boolean = 'Bun' in globalThis,
  platform: NodeJS.Platform = process.platform,
): string {
  let parts: string[];
  if (standalone) {
    parts = [shellQuote(process.execPath), 'statusline'];
  } else {
    const entryUrl = new URL(moduleUrl.endsWith('.ts') ? '../statusline-entry.ts' : '../statusline-entry.js', moduleUrl);
    const entry = fileURLToPath(entryUrl);
    const runtime = moduleUrl.endsWith('.ts') && !bunRuntime
      ? [process.execPath, '--import', require.resolve('tsx'), entry]
      : [process.execPath, entry];
    parts = runtime.map(shellQuote);
  }
  if (platform === 'win32') return parts.join(' ');
  const envPrefix = bunRuntime
    ? Object.entries(STATUSLINE_BUN_THREAD_ENV).map(([k, v]) => `${k}=${v}`)
    : [];
  return [...envPrefix, 'exec', ...parts].join(' ');
}

/**
 * Construct the process-scoped TraeCode `spawn_agent` runtime-policy hook.
 * The stable daemon-written wrapper lets a long-lived pane pick up the current
 * Node or standalone build instead of retaining a checkout-local entrypoint.
 */
export function nativeSubagentRuntimeHookCommand(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  return `"${resolveNativeSubagentRuntimeHookWrapperPath(env, platform)}"`;
}

/** Cursor stop callback: same Node/standalone dispatch contract as other hooks. */
export function cursorUsageHookCommand(platform: NodeJS.Platform = process.platform): string {
  const command = renderShellCommand(undefined, '__cursor-usage-v1');
  // A user-level Cursor hook also sees standalone sessions. Skip before even
  // launching Botmux, including after the installation path has been removed.
  return platform === 'win32'
    ? `if defined BOTMUX_SESSION_ID if defined SESSION_DATA_DIR ${command}`
    : `[ -z "$BOTMUX_SESSION_ID" ] || [ -z "$SESSION_DATA_DIR" ] || ${command}`;
}

/**
 * Pre-tool hook of a guarded guest session → `botmux guest-guard <format>`.
 * Most CLIs run the tool when a hook crashes or cannot be started, but they
 * refuse it on exit status 2, so any failure is turned into that. Antigravity
 * (1.6.4) runs the tool on every failing exit status, whatever was printed, and
 * only obeys a refusal printed by a hook that succeeds.
 */
export function guestGuardHookCommand(format: 'pre-tool-use' | 'antigravity', scope: 'session' | 'user-file'): string {
  const command = botmuxShellCommand(['guest-guard', format, ...(scope === 'user-file' ? ['if-guarded'] : [])], undefined, undefined, undefined, 'standalone-entry');
  const refuse = format === 'antigravity'
    ? `echo '{"decision":"deny","reason":"Botmux guest guard could not check this call, so it was not run."}'`
    : 'exit 2';
  // Sessions outside Botmux must not notice a hook in a user-wide file, not even
  // after Botmux was removed.
  return scope === 'session' ? `${command} || ${refuse}` : `[ -z "$BOTMUX_GUEST_GUARD" ] || ${command} || ${refuse}`;
}

/** The same check for CLIs whose hook is JavaScript: they run it themselves. */
export function guestGuardHookCommandParts(): { cmd: string; args: string[] } {
  return botmuxInvocation(['guest-guard', 'plain'], undefined, undefined, undefined, 'standalone-entry');
}

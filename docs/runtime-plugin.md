# 运行时启动插件（BOTMUX_RUNTIME_PLUGIN）

给**部署运维**用的执行层钩子：在 botmux 启动某个 CLI 子进程前，调用一个宿主上的 ESM 模块，让它改写最终的 `bin / args / cwd / env`，从而把 CLI 套进外部沙箱、隔离器、观测器或自定义启动器，而不需要 fork botmux。

> 这是宿主级集成点，不是给某个 bot 或会话用户的开关。模块以 worker 进程权限运行，等同于部署者自己的代码；插件文件必须放在非信任用户不可写的路径。

## 开启与关闭

在 **daemon / worker 的宿主环境**（systemd `Environment=`、`~/.botmux/.env`、启动 shell）设置：

```bash
BOTMUX_RUNTIME_PLUGIN=/opt/botmux/hooks/sandbox.mjs
```

- 未设置或设为 `off`：完全走默认启动路径，行为与不装插件一致。
- 值必须是**绝对路径**，指向一个 ESM 模块（`.mjs`，或 `type: module` 包内的 `.js`）。相对路径、文件不存在、`import` 失败、导出形状不对，都会**拒绝启动该会话**，不会静默回退到裸启动。
- `BOTMUX_` 前缀是 botmux 保留变量：不能写进 `bots.json` 的 per-bot `env`、Dashboard 会话环境或 `envPolicy.inherit`，因此 bot 配置或会话用户无法自行打开它。
- 改的是宿主环境与文件，需要重启 daemon 后对新会话生效；模块在每个 worker 内只加载一次，之后每次启动都调用其 `beforeAgentSpawn`。

## 模块契约

```ts
export async function beforeAgentSpawn(input: {
  cliId: string;
  bin: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>; // botmux 已组合好的环境基线
}): Promise<{
  bin: string;            // 必须是绝对路径
  args: string[];         // 必须全是字符串
  cwd: string;            // 必须是绝对路径
  env: Record<string, string>; // 普通对象、值全为字符串
}>;
```

校验失败（缺导出、抛异常、`bin/cwd` 非绝对、`args` 含非字符串、`env` 不是 plain object 或值非字符串）一律拒绝启动。

### env 是「最终环境」，不是叠加层

- `input.env` 是 botmux 已经按该 bot 的 `envPolicy` 组合好的基线：继承边界、会话/身份戳，以及按策略过滤后的 per-bot `env`（例如默认/inherit bot 显式配置的 `GITHUB_TOKEN` 会保留）。
- 插件**返回的 `env` 就是子进程的最终环境**（整体替换语义）。普通包装器应原样转发再增改：`env: { ...input.env, EXTRA: '1' }`。
- 做 env allowlist 的沙箱/远程执行器可以只返回白名单子集；未返回的变量（含宿主凭据）不会进入子进程。可运行的环境通常仍需保留 `PATH`、`HOME`、`TERM` 等基础变量，否则 CLI 或其启动的工具可能找不到可执行文件。
- botmux 在插件返回后会**强制重新钉住**下列宿主身份/路由键，插件无法覆盖或删除；ownerless 会话里这些键保持不存在（即使插件伪造）：

  `__OWNER_OPEN_ID`、`BOTMUX_OWNER_OPEN_ID`、`BOTMUX_SESSION_ID`、`BOTMUX_CHAT_ID`、`BOTMUX_CHAT_TYPE`、`BOTMUX_LARK_APP_ID`、`BOTMUX_SESSION_SCOPE`、`BOTMUX_ROOT_MESSAGE_ID`、`BOTS_CONFIG`。

  这些是 CLI 回连 botmux、`botmux send`/审批卡片路由和 owner 身份所依赖的宿主事实。其余变量由插件决定。

## 支持的启动形态

只对**全新的本地 PTY 或 tmux 启动**生效。下列形态即使设置了插件也会直接拒绝启动（fail-closed）：

- Codex RPC / app-server 引擎；
- adopt 模式、已存在的 app-server endpoint；
- 持久化会话的 reattach；
- 非 `pty` / `tmux` 后端（hc、zellij、zmx 等）。

插件路径使用 `pathToFileURL(绝对路径)` 动态 `import`，不依赖 `__dirname`，在编译后的单文件二进制里也能加载宿主上的外部 ESM。

## 示例

转发基线、再加一个观测标记（最常见的包装器写法）：

```js
export function beforeAgentSpawn(input) {
  return {
    bin: '/usr/bin/bwrap',
    args: ['--ro-bind', '/usr', '/usr', '--ro-bind', '/', '/', '--proc', '/proc',
           '--', input.bin, ...input.args],
    cwd: input.cwd,
    env: { ...input.env, BOTMUX_RUNTIME_WRAPPED: '1' },
  };
}
```

env allowlist（只把显式挑选的变量带进隔离执行器）：

```js
export function beforeAgentSpawn(input) {
  const allow = ['PATH', 'HOME', 'LANG', 'TERM', 'BOTMUX_SESSION_ID', 'BOTMUX_OWNER_OPEN_ID'];
  const env = {};
  for (const k of allow) if (input.env[k] !== undefined) env[k] = input.env[k];
  return { bin: '/opt/remote-executor', args: ['--', input.bin, ...input.args], cwd: input.cwd, env };
}
```

> 第二个例子里即便 allowlist 没列身份键，botmux 也会在返回后把上表中的身份/路由键重新钉回去。

## 与内置文件沙盒的关系

`bots.json` / Dashboard 的文件沙盒（oncall / scratch）是 botmux 托管的隔离；本插件是任意外部执行层（自带 sandbox、远程执行、trace）。两者正交：插件改写的是最终启动规格，botmux 的凭据准备、会话路由和环境边界仍照常执行。

# 插件服务的内置 supervisor

插件服务复用 `FleetSupervisor` 的进程管理，不再依赖 PM2 CLI、God daemon 或运行时打包 PM2 helper。插件入口的 `pm2` 配置字段暂时保留，兼容已有插件；字段名不再代表实现。

## 生命周期与兼容性

- 插件使用独立的 `FleetSupervisor` 实例。`plugin service start` 不要求主 fleet 已运行，普通 bot 重启不影响插件，`--with-plugin` 继续由现有 CLI 编排。
- 支持 `script`、`args`、`cwd`、`env`、`autorestart`、`killTimeoutMs`；linked 插件继续观察 `dist/botmux-build`（不存在时观察 `dist`），按 `watchDelayMs` 合并重建事件。停止服务同时取消 watcher 和待重启计时器。
- JavaScript 服务使用当前 Node/Bun 运行时。单文件版使用自身内嵌 Bun 执行安装到磁盘的脚本，不需要另装 Node、Bun 或 PM2。其他入口须为可执行文件（脚本需有效 shebang）。插件使用的原生扩展仍须兼容所选运行时。
- 单文件版通过私有 preload 在插件代码执行前移除 `BUN_BE_BUN` 启动开关，保留正常 `argv` / `require.main`，避免插件再次调用 botmux 时误入 Bun CLI。
- `auto` / `manual` 服务的选择规则不变。重复启动相同在线配置不会换 PID；配置变更先确认旧子进程退出再启动新进程。
- 启动确认表示操作系统成功创建进程，不是业务健康检查；`service status` 与现有健康 URL 仍用于观察业务状态。

## 可选的环境继承边界

服务可在 `pm2` 定义中声明 `envInheritance: 'system'`。宿主在每次实际 spawn（含自动重启、linked 重建和恢复）时，只从父环境保留 OS、路径、地区、证书与代理等系统设置，再合并该服务显式的 `env`；现有会话/身份 scrub 仍在合并后执行。未声明或指定 `all` 时继续旧的继承行为，不会按变量名批量删除其它插件的配置。此选项进入配置摘要和持久服务定义，非法值拒绝启动。

系统继承的 JavaScript 服务由 Bun 执行时，会带 `--no-env-file`，防止运行目录里的 `.env` 再次注入未声明配置；直接由 Node 运行 JavaScript 时不接收这个 Bun 专用参数。无扩展名或其它扩展名的可执行入口若明确声明 Bun shebang（包括直接 Bun 路径、`env bun` 与无引号的 `env -S bun`），也改用受控 Bun 启动：源码 Bun 使用当前运行时，Node 宿主解析 shebang 中的 Bun，单文件版继续以 `BUN_BE_BUN` 使用内嵌 Bun 并清掉启动标记。无法确定运行时或 dotenv 语义的 shebang 在 `system` 下拒绝启动；`all` 不做这项探测，保持旧的直接执行行为。直接入口在持久定义中只保存脚本、用户参数和基础配置摘要，宿主在每次实际 spawn（包括 linked 重建、崩溃重启和宿主恢复）前重新读取 shebang，派生当前 command、argv、启动标记和运行时配置摘要，不复用旧文件世代的判断。持久 wire 中的 command/argv 是不可执行的占位形态，旧宿主即使忽略 `runtime` 字段并直接恢复，也只能得到启动错误，不会拿到当前脚本执行；只有具备重解析能力的新宿主才在 spawn 前替换为真实启动命令。Bun 编译入口本身可能已加载 supervisor 目录配置，因此过滤放在最终服务 spawn 边界，而非只清一次 supervisor 的父环境；这也避免一刀切改变其他插件的默认配置渠道。[Bun 环境变量说明](https://bun.com/docs/runtime/environment-variables)

需要隔离的插件应显式传递自己的配置文件路径及所需变量，保留插件自己的敏感环境拒绝检查。`system` 是配置继承策略，不是文件或网络沙盒；显式声明的服务配置仍会生效，系统代理或证书设置也可能包含部署信息。修改策略后须重新解析并启动该服务。新宿主在结果协议中分别声明环境继承能力与逐次 spawn 运行时重解析能力；带 `runtime` 的规格要求后者，普通 JavaScript 只要求前者。新 CLI 发布 `system` 前会结合结果、宿主状态与 owner lock 核对存活宿主，结果缺失或身份不完整但宿主仍可能存活时同样拒绝，不能把不确定当成无宿主。ACK 时再次核对所需能力；若旧协议回包已经先于检查产生了启动副作用，会补发停止、取消重启并把目标保持为 `running:false`，清理失败则同时报告能力错误与清理错误。补偿停止禁止恢复启动，只能由原宿主确认清理，拿不到可信停止 ACK 就同时报错，不能以新宿主启动代替补偿。若存活宿主来自旧版本，启动会明确失败并提示先运行 `botmux plugin service stop --all` 安全替换宿主，再重试；`all`、停止与删除不受这项能力检查影响。公开 `stop --all` 只要仍有 `running:true` 的 desired，或 owner lock、非零 supervisorPid、未终结进程投影等半关闭证据，就先以单个原子 revision 把所有成员置为 `running:false`，再处理逐成员状态与宿主关闭；即使 desired 已全部为 false 也不能绕过这一步。已释放锁且 supervisorPid 为 0 的已完成停止不重复恢复。结果缺失或 owner lock 为空/陈旧时，复用正常停止协议让活宿主重建 ACK，或由新宿主经既有锁回收与孤儿清理完成停止；只有未终结进程投影也算恢复证据，不能因 result 和 owner lock 都缺失就放弃活孤儿。新宿主不会先恢复其它仍标记运行的成员。owner lock 能证明活宿主时不重复启动竞争者，不能证明时才进入 stale-break 恢复；但 result 缺失而 state 仍给出活却不可验证或身份矛盾的 supervisorPid 时，按身份冲突拒绝，不能借空锁启动第二个宿主或破坏原锁与子进程。

## 状态与故障恢复

状态位于 `~/.botmux/plugin-supervisor/`：

- `desired.json`：服务定义和显式运行意图；目录权限 `0700`、定义文件 `0600`，因为环境中可能含插件私有 token。
- `state.json`：当前子进程及其启动身份；`result.json`：对应请求版本的执行结果。
- `supervisor.log`：宿主诊断；`logs/<plugin-id>-out.log` 与 `-err.log`：插件标准输出与错误输出。

CLI 持有服务生命周期锁，原子发布目标状态，并等待 supervisor 确认。停止确认必须等到子进程退出；超时升级为 SIGKILL，仍无法确认则报错。卸载只有在成员及重启计时器移除后才清理插件文件。损坏的状态和未确认请求都不能被当作“已停止”。

supervisor 的 lifetime lock 防止重复宿主。宿主异常退出后，下次显式服务操作会启动新宿主；新宿主先核对持久化的进程启动身份（Linux 同时绑定 boot ID），回收自己上代的子进程，再恢复目标状态。已显式停止的服务不恢复，被复用的 PID 不发送信号。没有额外的系统启动项；整机重启后的启动仍由现有 botmux 启动流程负责。

## 从旧 PM2 服务迁移

若 `~/.botmux/pm2` 仍有活跃 God daemon，插件操作会返回 `plugin_legacy_pm2_running`，不会同时启动第二套服务，也不会擅自终止旧进程。请在维护窗口使用旧安装停止对应 PM2 fleet（例如确认该 HOME 只属于 botmux 后运行 `PM2_HOME="$HOME/.botmux/pm2" pm2 kill`），关闭可能再次拉起它的旧启动项，然后执行 `botmux plugin service start <id>`。

新安装不需要 PM2。仅保留针对旧 PM2 God 的迁移检测与清理代码，它们不要求安装 PM2（本机有 pm2 CLI 时借它停止，否则按 PM2_HOME 里的 pid 记录处理）。

## 验证入口

`test/plugin-supervisor.integration.test.ts` 使用隔离 HOME 和真实子进程覆盖生命周期、重启计时器取消、强制停止、热重载、宿主崩溃恢复和失败保护。`scripts/smoke-bun-binary.mjs` 在仓库外安装真实插件并验证 HTTP 响应、运行中卸载拦截、停止、更新和卸载；还断言宿主优雅关闭后真正退出并释放 lifetime lock，启动异常也清理锁并退出 1，不能以强制清理代替成功。运行 `bun run build` 后用 `bun run verify:binary` 执行同一套编译版检查。

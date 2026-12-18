# 运行时启动插件（BOTMUX_RUNTIME_PLUGIN）

给**部署运维**用的执行层钩子：在 botmux 启动某个 CLI 子进程前，调用一个宿主上的 ESM 模块，让它改写最终的 `bin / args / cwd / env`，从而把 CLI 套进外部沙箱、隔离器、观测器或自定义启动器，而不需要 fork botmux。

> 这是宿主级集成点，不是给某个 bot 或会话用户的开关。模块以 worker 进程权限运行，等同于部署者自己的代码；插件文件必须放在非信任用户不可写的路径。

## 开启与关闭

在 **daemon / worker 的宿主环境**（systemd `Environment=`、`~/.botmux/.env`、启动 shell）设置：

```bash
BOTMUX_RUNTIME_PLUGIN=/opt/botmux/hooks/sandbox.mjs
```

- 未设置、空值（含纯空白）或设为 `off`：完全走默认启动路径，行为与不装插件一致。
- 值必须是**绝对路径**，指向一个 ESM 模块（`.mjs`，或 `type: module` 包内的 `.js`）。相对路径、文件不存在、`import` 失败、导出形状不对，都会**拒绝启动该会话**，不会静默回退到裸启动。
- `BOTMUX_` 前缀是 botmux 保留变量：不能写进 `bots.json` 的 per-bot `env`、Dashboard 会话环境或 `envPolicy.inherit`，因此 bot 配置或会话用户无法自行打开它。
- 改 `BOTMUX_RUNTIME_PLUGIN` 的路径或开关属于 fleet 生命周期配置，需要重启 daemon 后对新会话生效。入口模块在每个 worker 进程内只加载一次（ESM 缓存 + botmux 按路径的加载备忘），之后每次启动都调用其 `beforeAgentSpawn`；持久化指纹记录的是该 worker 实际加载模块在首次加载时的内容哈希，因此进程内改文件不会让戳失真。重启 daemon 后新进程读到磁盘新哈希，与旧戳不一致即冷启动。插件内部 `import` 的本地模块沿用 ESM 默认缓存，不在指纹覆盖范围内。
- **持久配置请写进 `~/.botmux/.env`**。它属于 fleet 生命周期快照（`DAEMON_ENV_KEYS`）：在会话内或经 Dashboard 触发的 `botmux restart` 以该文件为准，从文件删掉即在下次重启后关闭。只在启动 shell 里 `export` 的值不会带过这类重启（会话里的 CLI 看不到该变量）。

## 模块契约

```ts
export async function beforeAgentSpawn(input: {
  cliId: string;
  bin: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>; // botmux 已组合好的环境基线
  adoptMode: boolean;                     // 恒为 false（adopt 不支持插件）
  existingAppServerEndpoint?: string;     // 恒为空（外部 app-server 不支持插件）
  remote: boolean;                        // 恒为 false（只支持本地后端）
  backendType: 'pty' | 'tmux';
}): Promise<{
  bin: string;            // 必须是绝对路径
  args: string[];         // 必须全是字符串
  cwd: string;            // 必须是绝对路径
  env: Record<string, string>; // 普通对象、值全为字符串
}>;
```

校验失败（缺导出、抛异常、超过 30 秒未返回（期限包含入口模块加载，顶层 await 也计入）、`bin/cwd` 非绝对、`args` 含非字符串或 NUL、`env` 不是 plain object、键为空或含 `=`/NUL、值非字符串或含 NUL）一律拒绝启动。botmux 使用返回值的副本，之后写入的宿主键不会回写到插件持有的对象。

### env 是「最终环境」，不是叠加层

- `input.env` 是 botmux 已经按该 bot 的 `envPolicy` 组合好的基线：继承边界、会话/身份戳，以及按策略过滤后的 per-bot `env`（例如默认/inherit bot 显式配置的 `GITHUB_TOKEN` 会保留）。
- 插件**返回的 `env` 就是子进程的最终环境**（整体替换语义）。普通包装器应原样转发再增改：`env: { ...input.env, EXTRA: '1' }`。
- 做 env allowlist 的沙箱/远程执行器可以只返回白名单子集；未返回的变量（含宿主凭据）不会进入子进程。可运行的环境通常仍需保留 `PATH`、`HOME`、`TERM` 等基础变量，否则 CLI 或其启动的工具可能找不到可执行文件。
- botmux 在插件返回后会**重新钉住宿主控制面契约**，插件不能伪造：控制键全集是 `BOTMUX_INJECTED_ENV_KEYS` 加 v3 workflow 键；宿主没设置的键（如 ownerless 会话的 owner）即使插件写了也会被删掉。宿主设置了的键分两类：
  - **身份/路由键**（`RUNTIME_ROUTING_ENV_KEYS`：owner 两种拼写、`BOTMUX_SESSION_ID/CHAT_ID/CHAT_TYPE/ROOT_MESSAGE_ID/SCOPE`、`BOTMUX_LARK_APP_ID`、`BOTMUX_TURN_ID`、`BOTMUX_RUNTIME_BINDING_ID`、`BOTMUX_DAEMON_IPC_PORT`、`BOTMUX_PI_SUBMIT_READY_NONCE`、`BOTMUX_CODEX_INSTANCE_BINDING`、`BOTMUX_APPEND_SYSTEM_PROMPT`、workflow run/node 标识等）：不含凭据和宿主路径，插件丢掉也会补回；其中 Pi submit-ready nonce 若被 allowlist 剔除，Pi 扩展无法发出就绪标记，首条提示会一直排队；`BOTMUX_APPEND_SYSTEM_PROMPT` 是 Pi / Oh-My-Pi 扩展在 `before_agent_start` 追加 Botmux 路由规则的内联文本，被剔除会让模型不知道如何 `botmux send`、回复到不了用户，宿主显式置空（零注入）仍按空值保留。配套的 `BOTMUX_APPEND_SYSTEM_PROMPT_FILE` 是宿主路径，不在无条件补回之列。
  - **其余控制键**（MCP gateway / AtomCode / card-action 等能力通道、`BOTS_CONFIG` 等宿主路径）：插件保留时强制为宿主值，插件没返回则保持缺省——allowlist 沙箱可以不把可能带 token 的能力通道或宿主路径带进去，但改不了它们的值。
- 本回合的 git 命令行配置通道（`GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>` / `GIT_CONFIG_PARAMETERS`）始终按宿主重建。
- 组装 `input.env` 时，per-bot `env` 里的 `GIT_CONFIG_*` 会按 PTY/tmux 后端过滤 `injectEnv` 的同一规则丢弃，git 身份以宿主 `prepareTurnGitConfigEnv` 写入的本回合 block 为准；`GITHUB_TOKEN` 等普通 per-bot 变量不受影响。

  其中身份/路由键是 CLI 回连 botmux、`botmux send`/审批卡片路由、SessionStart ready 证明（runtime binding）与 owner 身份所依赖的宿主事实，不允许 allowlist 剔除；MCP 能力通道、`BOTS_CONFIG` 等其余控制键可能携带 token 或宿主路径，allowlist 可以不转发（但保留时无法篡改）。allowlist 同时应收窄 `PATH`/`HOME`/代理/凭据等普通环境变量。

## 支持的启动形态

只对**全新的本地 PTY 或 tmux 启动**生效。下列形态即使设置了插件也会直接拒绝启动（fail-closed）：

- Codex RPC / app-server 引擎；
- adopt 模式、已存在的 app-server endpoint；
- 非 `pty` / `tmux` 后端（hc、zellij、zmx 等）；
- 同时开启了内置文件沙盒（见下文）。

持久化会话（tmux）在 daemon 重启后：插件启用时，每次全新启动在创建窗格前先写一份「pending（未确认）」戳，backend.spawn 成功并完成发布后才定稿为插件指纹（模块绝对路径 + 入口文件内容的 sha256）；非插件全新启动也会先使旧戳失效（写入普通启动的进行中标记），成功后不保留插件戳；若 worker 在建窗后、清除标记前退出，插件关闭时下次仍接回该普通窗格，插件开启时则冷启动。为保证指纹认证的字节就是实际执行的字节，加载时会把入口复制到**同目录**的内容寻址隐藏快照（`.<base>.botmux-snap-<hash><ext>`，保留相对 import 与 `import.meta.url` 目录解析）并 import 快照；快照保留在插件目录供进程内自读，因此插件不要依赖入口文件名（basename），但可正常用相对路径/`import.meta.url` 读取同目录资源。插件目录不可写、无法建立不可变快照时直接拒绝启动（fail-closed），不回退到可能被同时间量子 ABA 绕过的直接 import。指纹与当前配置一致时直接 reattach 存活窗格、不再调用钩子；指纹不同、插件开关状态变化、当前插件文件读不到、指纹戳损坏/空白/不可读，或仍停留在 pending（例如启动在写戳前失败且旧窗格清理未成功）时，先杀掉窗格并确认已退出，再冷启动并经过钩子——pending/unreadable 即使在插件已关闭后也强制冷启动，避免把可能仍被旧包装的窗格当成纯宿主窗格复用。**迁移兼容语义（v3.70.0 边界）**：运行时插件钩子随 **v3.70.0** 正式发布，但该版本没有指纹戳，且插件 + 持久 tmux 的 reattach 会直接拒绝（`Runtime plugin cannot replace this launch`）。本版本引入 pending/指纹戳后：当前插件开启且窗格无戳时按不可确认冷启动（v3.70.0 留下的插件窗格会干净地冷启一次）；当前插件关闭且完全无戳时，窗格按纯宿主旧窗格处理并允许 reattach，以保证海量非插件安装的 daemon 重启 tmux 恢复行为不变。若从 v3.70.0 升级并已关闭插件，建议把那些在旧版本下创建、仍带着 wrapper 的会话手动重启一次，以彻底移除旧包装。本代码创建的插件窗格一定带 pending→指纹。指纹只覆盖入口文件，插件内部 import 的模块变化不会触发冷启动。戳文件以单次 `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` 打开后对同一 fd `fstat`/读取，杜绝「先按路径判普通文件、再按路径读」之间的替换窗口，并让无 writer 的 FIFO 立即返回不可确认而非阻塞 worker；读取最多取 257 字节（上限 256），即使文件在 fstat 后被追加也不会无界读取，出现第 257 字节即按损坏处理。插件**入口模块**同样以 `O_NONBLOCK + fstat 普通文件` 读取：入口是无 writer FIFO/套接字时立即 fail-closed，而不是让同步读卡死、使 30s 异步期限无法生效（符号链接入口仍受支持，加载时 realpath 并快照）。钩子的期限覆盖加载与 `beforeAgentSpawn`：即使同步忙等阻塞了定时器，settle 后也会按实际耗时复核，超过期限的有限执行结果照样拒绝；但**真正的无限同步循环无法在进程内抢占**，需要独立可 kill 的执行进程才能硬期限。

戳目录 `sessions/` 是所有会话共享的元数据根，因此写入/清理**不会替换**一个被 symlink/非目录占用的 `sessions`（替换会让其它会话状态从原路径消失）。对这种非默认的重定位布局，普通非插件启动的戳写入/pending/清空一律**跳过且不报错**，避免因戳无法落盘而把默认/重定位布局的新会话启动打死；但**插件启用的新鲜启动**在无法持久化 PENDING/指纹 provenance 时会 fail-closed：建窗前的 PENDING 写入（`requireProvenance`）直接拒绝；若启动中途根被翻转/变得不可持久化，最终指纹定稿同样严格抛错，worker 随即退休本次新建的持久窗格并权威确认 `missing`：优先用 backend 的创建身份退休（`retireSessionCreatedBySpawn`，只杀本次 spawn 的精确窗格；若报告已退休但同名窗格仍在，视为可能的替代窗格，不再按名兜底杀），无创建钩子时用 `selectedBackend.persistentBackendTarget` 做目标感知 kill（自定义 socket 不会误杀默认 server）。确认不了 `missing` 时，会在 `sessions/` 根**之外**写一份持久退休墓碑 `<dataDir>/runtime-plugin-retirement/<sid>.json`（交换/修复 `sessions/` 不会清掉它），重连闸门读到墓碑即强制冷启动，直到精确目标 probe 为 `missing` 后才清除。墓碑目录同样经真实目录 pin/dev-ino 校验：clear 只在钉住的真实父目录内安全删叶、绝不沿 symlink 删外部文件；读取遇到 dangling/symlink/异常父目录一律按存在处理（强制冷启），只有该目录正常缺失才算无墓碑；写入失败会明确报错「未记录墓碑」而不谎报；worker 硬失败以避免窗格已起却无 provenance、日后根被修成空目录+插件关闭时被暖复用。普通非插件启动的写戳仍 best-effort 跳过。安全仍由读取/重连决策侧强制：读取把「父目录缺失」或「symlink/非目录根」都归为不可确认（UNREADABLE）——父目录缺失可能是旧戳所在目录刚被移走，不能当成稳定的 legacy 无戳；只有成功钉住真实 `sessions` 目录后、叶子 open 返回 ENOENT 才是真正的「无戳」，此时插件 OFF 仍按纯宿主窗格暖恢复。UNREADABLE 使重连闸门一律冷启动，绝不暖复用。真正的 I/O 错误以及身份不一致竞态仍 fail-closed 抛错。正常目录下，打开目录后立即 `fstat(fd)` 并与打开前 `lstat` 的 `dev/ino` 比对，不一致（打开窗口内真实目录 A 被换成另一个真实目录 B；`O_NOFOLLOW` 只能挡 symlink）即关闭并 fail-closed；身份一致后该 fd 钉住该 inode，所有叶子的 open/unlink/rename/递归删除都绑定到它（Linux 经 `/proc/self/fd/<fd>` 落点），即使父路径名随后被并发翻转成指向外部的 symlink 或另一个目录，删除也只作用于被钉住的目录，不会越界删除 `dataDir` 之外的文件（真实目录 A↔B 与 symlink 翻转竞态实测数十万次，身份守卫可触发、0 越界）。原子发布的临时文件在 rename 失败时会被清理，不留 `.tmp-*` 残留。

每次 fresh launch 还会分配全局唯一的 launch generation（UUID + 开始时间），并把完整持久后端目标（tmux socket/name、Herdr agent 等，而非只有 backend 类型）绑定到该代次。PENDING、最终指纹和退休墓碑都携带代次；戳采用紧凑元组编码，PENDING 写入时按最终 64 位十六进制指纹预检，仍保持 256 字节上限。清理按 generation id 做 compare-and-delete：旧代次的 finalizer/clear、以及无代次的 legacy plain clear 都不能删掉更新代次的指纹或墓碑。发布先把旧叶移入隔离区，再以 hard-link no-clobber 写回，晚到的旧写者不能覆盖已胜出的新代次。每次读写前先对账匹配的 `.update-*` 隔离叶与 `.tmp-*` 临时叶：若规范叶缺失则恢复唯一旧隔离记录，首次发布还没有旧记录时恢复唯一临时记录并由正常有界 parser 校验完整性；若新规范叶已发布则清理被取代的临时/隔离叶。恢复本身也用 hard-link no-clobber，绝不用会覆盖竞争赢家的 rename；若 lstat 后发现 ENOENT、恢复链接时却得到 EEXIST，必须按代次确认规范叶不旧于隔离记录才清理后者，较新/不可读或无法排序的组合全部保留并失败关闭。因此进程在 rename 与发布之间被杀也不会把 PENDING 或墓碑误读成「legacy 无记录」。

所有「PENDING 已写、最终指纹未定稿」的失败——包括 spawn/EEXIST、回执写入、env-policy 戳写入与最终指纹写入——统一走同一条幂等退休 + 墓碑路径；PENDING 之前、成功定稿之后、或已被更新 spawn generation 取代的旧尝试异常不触发这条路径；退休闭包固定捕获本尝试的 backend、精确目标与会话名，绝不读取后来替代者安装的全局 backend，沙盒树回滚也按同一代次闸住。创建身份退休钩子「存在但返回 false/抛错」与「不存在」严格区分：前者只允许 probe，绝不降级为目标 kill；只有真正没有该钩子时才使用精确目标兜底。墓碑记录代次与完整目标，只有该记录所指向的目标被权威 probe 为 `missing` 才允许清除；不可读、目标不匹配或较新的墓碑一律保留。冷启动若发现目标仍存活，会先退休精确旧目标并按旧代次清墓碑；若旧目标已不存在而健康替代窗格成功定稿，则只消费同一目标的较旧墓碑，避免下一次重启误杀这个健康替代窗格。墓碑记录另有独立的 4 KiB 有界读取上限，不占用指纹戳的 256 字节预算。

## 插件启用时 daemon 侧的收敛

daemon 本身不在插件的执行层里。插件启用时，下列会把宿主上的内容或路径带进 prompt、或在宿主上替会话执行命令的预处理会被关闭：

- 附件提示只给文件名和类型，不写宿主下载路径（`path_withheld="runtime-plugin"`）；Codex App 的本地图片输入同样不再附带宿主路径。附件仍会下载到宿主，插件可以自行决定挂载什么。
- LinkRef 不再由 daemon 读取文本附件正文。
- 定时任务的 Bash 前置条件不运行，配置了前置条件的任务按错误记录（`runtime_plugin_active`），未配置的任务照常执行。
- Codex 原生会话标题不再额外拉起宿主 CLI 生成语义标题，保留兜底标题。
- AI 群命名 / 语义路由的一次性宿主标题 CLI（`oneShotTitleAllowed`）在插件启用时关闭，保留占位/兜底标题，避免把用户文本与宿主凭据带出执行层。

普通聊天文本、群上下文、合并转发展开以及 botmux 自身的生命周期 Hook 不受影响。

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

`bots.json` / Dashboard 的文件沙盒（oncall / scratch，含 `BOTMUX_SANDBOX` 全局开关）是 botmux 托管的隔离；本插件是任意外部执行层（自带 sandbox、远程执行、trace）。两层叠在同一个 CLI 外面会在挂载、环境和进程树上互相冲突，所以**二者互斥**：插件启用时，解析出的沙盒模式不是 `off` 的会话直接拒绝启动，不会静默丢掉任何一层隔离。设备凭据/标记强制的 credential-only bwrap/Seatbelt（即使文件沙盒为 off）同样与插件互斥：凭据边界生效时拒绝启动，避免非转发型插件整体替换命令后丢掉凭据掩码。botmux 的凭据准备、会话路由和环境边界仍照常执行。

## 包装器与执行身份证明

钩子实际改写 `bin` / `args`（例如改成 `bwrap`）时，worker 保留改写前的 `cliId`，并在返回的启动 payload 下通过宿主 `/proc` 子进程树寻找真正的 CLI，把该叶子的 PID 与启动时间发布为受管工具的可信执行根。插件返回值里没有、也不会接受任何自报 PID；叶子尚未出现、payload 启动标识变化、BFS 后候选 birth 改变或同层存在多个同名候选时保持 fail-closed。当前轮次一旦可能保存了进程快照，也不再改投另一个根，避免旧快照没有覆盖的进程被新根洗白；需要换根时等待新的启动代次。持久 pane 的 reattach 只有插件指纹、没有本次 CLI 叶子的持久身份，因此仍保持原根，不做 comm-only 换根。Codex / TRAE 继续使用各自的原生叶子解析器。

这条路径只修正执行血缘根，不把轮次前已存在的中间进程加入豁免：旧轮次工具及其新子进程、会话树外进程仍不能取得当前轮次的用户身份。仅改环境变量而未改启动 argv 的透传插件不启用额外叶子发现；`--as bot` 的应用身份路径不依赖这段用户血缘证明。

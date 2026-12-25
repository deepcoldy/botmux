# 任务执行与工具身份

工具身份跟随正在执行的任务。身份只存在于两个互斥的模型之一，由 **worker 实际 spawn 的决策**（沙盒是否真正生效、daemon loopback 在该 spawn 内是否可达）唯一决定：受管证明通道可达时走 **proven**（身份内容只在 Daemon 内存、经进程证明通道下发），其余路径走 **single**（单快照文件、每轮覆盖或删除）。

## 两种身份模型与路径矩阵

| 会话/后端路径 | 触发身份的方式 | 是否仍支持 triggerUserAuth | 身份选择权威 |
|---|---|---|---|
| Linux 本机受管 PTY/tmux（无沙盒或仅 oncall + 主机 loopback 可达） | wrapper 经 `cli-identity-runner` 走 `/api/current-execution-identity` | 是 | current-execution 进程证明（内存内容，eval，不落盘） |
| macOS 本机受管 PTY/tmux（主机 loopback 可达） | wrapper 经 `cli-identity-runner`，绑定版 Lark 用户凭据经自己的 IPC 路由 | 是 | `libproc` 进程证明，按轮下发 |
| bwrap `--unshare-net`（sandboxNetwork:false） | 沙盒启动前按 single 模型初始化 | 是（行为收窄） | 单快照文件 + 2 行 turn marker |
| slirp network policy（`--disable-host-loopback`） | 同上 | 是（行为收窄） | 单快照文件 |
| adopt（tmux/herdr/zellij 收编 pane） | 不挂 runner | 是 | 单快照文件 |
| remote（riff / mojo / remote-runner） | 不挂 runner | 是 | 单快照文件 |
| 已有 external app-server endpoint | 不挂 runner | 是 | 单快照文件 |
| workflow 临时 Worker（v3 ephemeral） | 不挂 runner | 是 | 单快照文件 |
| apiOnly / http_async，或 macOS 上的 headless | 不挂 runner | 是 | 单快照文件 |
| 其他平台，以及 macOS 上的其他后端和 RPC engine | 不挂 runner | 是 | 单快照文件 |

模型的唯一事实源是 **worker 实际 spawn 后的决策**：worker 用 `resolveLocalSandboxMode`（含 `BOTMUX_SANDBOX` 操作开关与 remote 后端豁免）解析出本次 spawn 的真实沙盒，用 `resolveSpawnNetworkShape` 得出「沙盒是否生效 / bwrap argv 是否带 `--unshare-net` / 主机 loopback 是否可达」，再经 `resolveIdentityStorageModel` 按平台、后端、工具绑定和回环可达性得出模型。worker 在启动时通过私有 IPC（`session_identity_decision`）上报 daemon。daemon 只消费当前 worker 世代的上报值发布身份，**不再从冻结配置或自己的 `BOTMUX_SANDBOX` 环境二次推导**——配置与环境在沙盒事实上分叉时（如 worker 进程带了与 daemon 不同的开关），两侧各自选模型正是旧实现「工具恒 77 + 明文落盘」的根因。worker 未上报（冷启动 / daemon 重启后重报前）fail-closed 按 single 发布、proven 内容路由拒绝；上报 proven 但会话结构不允许时，两个模型都拒发布直到活 worker 重新上报。环境开关 × 冻结配置的七格矩阵与真 bwrap 探针见 `test/identity-spawn-matrix.test.ts`。

**accept→fork 窗口与模型翻转重发**：daemon 在消息接受时（先于 worker fork）就要发布开场轮身份，此时尚无上报，故按 single 兜底写入根快照。worker 无 marker 的首次 single 初始化只清理 R3 时代的 `turns/<sha>/` 残留，**保留**该根快照（首轮不被清成 77）；首次 proven 初始化则清空根明文。daemon 以「上一次实际发布使用的模型」（内存 `lastPublishedIdentityModel`，不依赖上一帧上报，故重启窗口也成立）判定翻转：收到与发布模型不一致的上报时，先删除错误模型的制品（single→proven：删根明文；proven→single：忘 proven 内存），再在该 turnId 仍是活轮次时重发。活轮判定以「当前 worker 世代的决策消息（已过 stale 世代闸、只在 spawn 同步发）」为权威——这覆盖新话题开场边界（此时 `currentTurnId`/`pendingTurnId` 等 daemon 字段还没指向开场轮）——但 turn 已在当前 worker 终态集合（`turn_terminal` 观察）中的不重发。重发结果记 `lastIdentityDecisionRepublish{model,turnId,ok}`：成功才移动基线（相同决策不再重放）；失败显式 `logger.error` 收口、基线不动且记 `ok:false`，随后同模型决策可重试、另一模型决策可修复已做的清理。

会话目录的 `identity-layout` marker 记录当前模型；**任何**模型初始化（含无 marker 的旧布局、模型切换）都先清空全部身份制品再初始化，两个模型绝不复用同一份目录。

## proven 模型（默认受管路径）

```mermaid
flowchart LR
  A[可信消息或定时任务授权] --> B[按 turnId 在 Daemon 内存准备身份内容]
  B --> C[Worker 开始执行]
  C --> D[发布 caller 与 identityTurnId]
  D --> E[wrapper 启动 runner：loopback 进程证明]
  E --> F[Daemon 按证明的 execution 返回身份 env 正文]
  F --> G[wrapper eval 正文，exec 真实工具]
```

- wrapper 不读任何会话目录文件来**选择**身份：runner 证明当前进程树属于正在执行的 turn，Daemon 直接返回 env assignment 正文，wrapper `eval` 管道内容。同 uid 的 agent 既不能枚举排队者 token（盘上没有），也不能改写 turn 文件把选择指向别人。
- 终态回收：turn 终态/拒绝后，内存中该 turn 的身份内容被遗忘；保留集由 Daemon 活态算出（见下）。

## single 模型（无证明通道的路径）

保持既有契约：每个工具一个根文件 `.data/<tool>.env`，daemon 每次接受消息时覆盖（换人）或删除（无凭证）。wrapper source 该文件并用前两行 turn marker 做跨轮拒绝；同一 open_id 的尾部调用放行。

## 只查看 CLI 帮助

在 proven 和 single 模型下，受管的 `bytedcli` 和 `lark-cli` 包装器会先识别纯帮助命令。例如 `bytedcli bits --help` 和 `lark-cli help im` 会在临时 HOME 和清理过的环境中运行，不读取当轮个人凭据，也不请求授权。命令退出时删除临时目录。

建议把 `-h` 或 `--help` 放在命令路径末尾，省略业务参数。包装器只识别明确的帮助形式。若 `--help` 可能是选项值、位于 `--` 之后，或命令包含无法确定用途的参数，仍按原身份策略处理。启用独立 broker 的 bytedcli 继续由 broker 判断。

## 终态回收保留集（proven 内存 GC）

turn 到达终态后回收内存身份时，以下身份轮次必须保留，缺一会误删在途凭证：

1. 当前执行的 `identityTurnId ?? turnId`——跨主体隔离关闭时 envelope 已切 B、身份仍是 A；
2. 已派发未开始/准备→发布窗口（daemon 接受即登记的 turn 账本）；
3. 定时任务、失败恢复与 readonly continuation 的 turnId（含 backoff 重铸、prompt_ready 缓冲）；
4. 进行中授权请求冻结的 `identityTurnId`（授权链接发出后用户点击可跨越多个 turn，300s 内不能回收，否则授权被静默丢弃成超时）；
5. 内存 lark-tool delegation 表仍记录的全部 turnId（64 LRU 淘汰后自动退出保留集，之后 fail-closed）。

另有周期 GC（搭车 sandbox reconcile）兜底异常路径；`closeSession` 清空内存与盘上全部身份制品。

## 定时任务与授权等待

Direct 定时任务沿用持久化的可信创建者。模型翻转后的重发与首次发布走同一个入口（`prepareTurnCliIdentity`），`schedule:` 轮次重新从 schedule authority 解析创建人；若改用按真人发送者解析的路径，定时轮次没有发送者，创建人身份会被重发成匿名拒绝。Delegated 定时任务可以没有真人 actor，凭精确执行绑定的有效工具委托解析授权目标。每次运行继续执行已有的任务状态、目标用户、工具范围和凭证检查。撤销授权、范围不符和凭证失效仍会阻止对应调用。

### 无身份定时任务的认领卡片

开着身份鉴权（`triggerUserAuth` 开且至少管一个工具）时，direct/legacy 定时任务到点若没有可用身份——没有记录创建人（早期任务、bot 轮次或平台创建），或创建人/认领人已过不了 `canOperate`——本次照常无身份执行（受管工具被拒），同时在任务所在群发一张认领卡片（任务绑定固定话题时回复在话题里）。卡片写明任务、需要认领的原因和提示词摘要。

创建人只记了 `open_id`、没有 `union_id` 的 active 任务，若 `creatorLarkAppId` 就是执行 bot（会话直建、委托提交等能证明该 `open_id` 属于创建人本人的入口会记这个字段），到点前先在执行 bot 的应用下查出 `union_id` 并写回，本次即按创建人身份执行。没有 `creatorLarkAppId` 的任务（如 Dashboard token 登录新建、名义上记为 bot owner 的任务）不补全，照常走认领卡片。

- **一个任务一张卡**：卡片记录存在 `schedule-authority.sqlite` 的 `schedule_identity_claim_cards` 表。待认领期间每次到点只原地更新这张卡；同一执行轮次的重发（重启恢复、身份模型切换重发）不算新的到点。已认领的卡在认领人失权后、或旧卡超出飞书可编辑期限/被撤回时才发新卡。卡片位置在发出时确定（绑定话题的任务回复在话题里，否则在群顶层），之后任务才建立话题（`task` 位置首次执行）时卡片不迁移。
- **身份恢复时收敛**：到点时创建人或认领人重新过了 `canOperate`，仍在待认领状态的卡原地改成「已认领」或「现在按创建人的身份执行、无需认领」，不再挂着待认领。
- **身份来源**：只取卡片回调的 `operator.open_id` / `operator.union_id`（缺 union_id 时用该 open_id 查通讯录），按钮 value 只带任务 id 和 `claim_rev`。认领写进 authority 记录里任务的 `runAsClaim`（并投影到 `schedules.json`），创建人字段不变。
- **解析顺序**：`scheduledTaskRunAs` 统一为「认领人优先，否则创建人」，到点发布、失败续跑和工作流命令授权都经它；每次到点仍对其过 `canOperate`。
- **权限**：认领、「改为我认领」、「重新执行」都要求点击人对本 Bot 过 `canOperate`，否则只回个人可见提示、不改状态。`claim_rev` 在 authority 写事务里做比较，旧卡或并发点击不会覆盖较新的认领。任务此刻已有可用身份（创建人或认领人恢复了权限）时，待认领卡上的「认领」只刷新卡片、不改运行身份；要换人只能在已认领卡上点「改为我认领」。「重新执行」与 `/schedule run` 同入口，暂停的任务、或此刻没有可用身份的任务都拒绝。
- **审计**：每次点击记一行 `[schedule-claim] action=… outcome=… task=… chat=… operator_union=… operator_open=… at=…`；`/schedule list` 的 runAs 显示认领人与认领时间。
- Delegated 任务不发卡（身份来自委托）。认领后改提示词不会让认领失效，与创建人语义一致。

### 宿主终端创建任务时的 `--run-as`

宿主终端（持有 daemon HMAC、没有对话轮次的调用方）创建的 direct 任务历史上没有创建人，到点必发认领卡。`botmux schedule add --run-as <ou_|邮箱>` 让宿主显式提名一个执行身份，但**提名不等于信任**：

- 只在 CLI 处于宿主形态（检测不到当前会话）时接受，会话内（含 `--run-as=x` 等号形式）一律拒绝——agent 不能自报身份，会话任务的创建人仍从当前 live turn 推导。
- daemon 的 `SCHEDULE_DELEGATED_ADD_ROUTE` 宿主分支在执行 bot 自己的 app 视角下解析：邮箱先经 `resolveAllowedUsersWithMap` 换成本 app 的 `open_id`，再经 `resolveUnionIdFromOpenId` 取 `union_id`；两道解析任一失败即 403 `schedule_run_as_unresolved`（跨 app 的 `ou_`、缺 scope、飞书瞬时失败都落在这里，fail-closed）。
- 解析成功后仍要求 `canOperate(appId, chatId, openId, unionId)` 通过，否则 403 `schedule_run_as_not_allowed`，任务不创建。
- 请求体自带的 `ownerOpenId` / `ownerUnionId` 在宿主分支一律解构剥离，身份只来自上述校验结果；`creatorLarkAppId` 恒为执行 bot 自己。
- 到点由 `resolveScheduledRunIdentity` 用同一个 `canOperate` 复核：通过则按该人发布凭证、不发卡；失权则照常进入 `creator_revoked` 认领流程（direct 任务可被认领）。

### 触发 API 的 `runAs`

`POST /api/trigger/host` 的顶层 `runAs`（`ou_` 或邮箱）让这一轮以指定的人执行，信任边界与 `--run-as` 相同：只有 Dashboard 管理员 token 和宿主签名的 IPC 调用可以带，普通 `/api/trigger` 一律返回 403 `run_as_not_allowed`。独立 host 路由让新旧 Dashboard / daemon 的混版调用都 fail-closed，旧 daemon 没有该路由时由 Dashboard 返回 503 `daemon_upgrade_required`。

- 请求时由 `resolveRunAs`（`src/core/run-as.ts`，定时任务宿主分支共用）完成邮箱解析、`union_id` 解析和 `canOperate`，失败分别是 403 `run_as_unresolved` / `run_as_not_allowed`。
- 轮次 id 以 `trg_runas_` 开头；首轮（新话题或无会话的 `rootMessageId`）和已有会话追加都会把此人记为该轮 reply target 的发送者与 `trustedCaller`。追加到 live worker 时始终 `queueAfterActiveTurn`：即使跨 principal 中断开关关闭、或前后是同一个真人，也不合并进 active turn，不继承它的 caller / identityTurnId。
- 发布凭证时（`refreshTurnCliIdentity` 的写前校验）对记录的发送者再做一次 `canOperate`，并核对轮次仍然存活、worker 代数和 dispatch attempt 未变；proven 与 single 两种身份模型都在 live origin 上执行首次发布，瞬时失败后的重试写入沿用同一道校验。single 在 worker 激活新的 runAs 回合时先同步删除旧会话快照（失败则中止交付），wrapper 对 runAs 任一侧有回合标识时要求两侧回合戳完整且匹配，缺失 live marker / legacy 无戳快照不再放行。绑定 lark-cli 不经过该发布函数，因此 `/lark-tool-identity` 在首次发放前与异步凭证解析完成后分别按 live 配置重查 `canOperate`，并拒绝继承其它回合 identityTurnId 的 runAs 执行。任一失败就不发布，不会退回群主、发送者或创建者。同一轮内已写入凭证的续期不再核对，与 `--run-as` 定时任务一致。
- 机器人需 `triggerUserAuth.enabled`，不需要 `allowOwnerActor`，`runAs` 指向机器人群主时也不需要（与 `--run-as` 语义一致）。此人只对该轮有效，后续人工消息按各自发送者发布。

### Dashboard 新建 / 编辑定时任务时的创建人

Dashboard 有两种进入方式，记的创建人不同：

| 进入方式 | 能证明的身份 | 新建任务记为 | 编辑保存 |
|---|---|---|---|
| 本机 token 链接（`?t=` / 管理 cookie） | 只证明持有 token，不知道是谁 | bot owner（部署 owner 的 union_id 与该 bot 的名单解析对得上时一并记 union_id；对不上时只记 open_id，到点也不补全 union_id，按无身份任务发认领卡片），与之前一致 | 创建人、认领都不变 |
| 经中心平台访问（平台用飞书 SSO 登录） | 平台注入的 `X-Botmux-Actor` = 登录人的 union_id | 登录人 | 登录人成为创建人，之前的认领被清掉 |

- 平台的 `X-Botmux-Actor` 只在「这条连接确实是平台隧道桥接进来的」时才采信：隧道把桥接连接的本地端口登记在 `platform/tunnel-peers`，Dashboard 按请求的对端地址和端口核对。本机直连自带的同名头一律忽略。
- 平台在能直接连到本机 Dashboard 局域网端口时（心跳上报的 `directHosts`）会绕过隧道直连。这种连接和其它局域网客户端无法区分，所以同样**不记创建人**，按 token 登录处理；Dashboard 会记一行 `[schedule-creator] X-Botmux-Actor ignored: not a platform tunnel connection`。
- 编辑清掉认领后，群里那张认领卡在下一次到点时改成「定时任务已不需要认领 · 现在按创建人 X 的身份执行」。
- Dashboard 用自己的请求头把 union_id 交给任务所属 daemon（只认带受信宿主签名的请求）；daemon 用该 bot 的应用按 union_id 查 open_id，再过 `canOperate`，通过才写进 schedule authority（任务的 `ownerOpenId` / `ownerUnionId`，非委派任务的 control 列同步）。查不到或过不了时：新建按 token 登录处理，编辑不改创建人，都记 `[schedule-creator]` 日志。
- 委派任务（身份来自委托），以及创建人记在别的应用下的任务（`creatorLarkAppId` 与执行 bot 不同），编辑时不改创建人。
- 只有「新建」和「编辑保存」会记创建人；暂停、恢复、立即执行、删除不会。

`auth request` 固定应用、授权用户及 scopes，`auth wait` 固定 requestId。隔离会话每次轮询读取当前执行 claim；服务端核对该执行与原授权用户。相同用户的后续执行可以接收完成的授权；其他用户开始执行时拒绝原请求。目标身份材料缺失是终态错误（`auth_identity_snapshot_missing`，同轮重试无效），材料存在但活动 turn 标记未翻转才保持 `pending`。

## 常用 Case

| 场景 | 预期结果 | 对应验证 |
|---|---|---|
| A 执行时 B、C 入队（proven） | 内存中各自内容互不干扰，盘上无 token；A 工具只取 A | `turn-cli-identity`、`identity-storage-model` |
| A 结束，B 开始 | 通道证明 B 后下发 B 的内容；A 终态被 GC | `cli-identity`、`identity-storage-model` |
| 改写 turn 文件/枚举 turns/ 目录冒名 | proven wrapper 不读盘选择，身份不变，攻击无效 | `turn-cli-identity`、`cli-identity` |
| 网络隔离沙盒/adopt/remote/workflow/非 Linux | 渲染无 runner 的 single wrapper（无 `--ipc-port`） | `trigger-user-shell-env` |
| 跨主体隔离关闭，B 补充 A 的执行 | 消息归属更新；身份引用保留 A；B 自身发布物可回收 | `active-turn-authority`、`identity-storage-model` |
| pending 授权跨越多个 turn | 冻结的 identityTurnId 内容被 GC 保留直到授权落定 | `identity-storage-model`、`ipc-auth-request` |
| 同一次执行重复发布 managed origin（含 callerless） | 已启动工具继续通过；trustedCaller:null 不被 replyTarget 顶替 | `session-lifecycle-start` |
| A 遗留 shell 在 B 执行期间派生工具 | Linux 本机入口进程证明失败，拒绝获取 B 的身份 | `ipc-current-execution-route`、`ipc-lark-tool-identity` |
| marker 中 identityTurnId 畸形（数字/换行/超长/空格） | 丢弃该值，回退 envelope turnId | `worker-turn-idle` |
| PID marker 由外部推进或恢复 | marker、活动身份文件、managed origin 一致 | `worker-turn-idle` |

## 验证与适用范围

使用仓库固定版本 Bun 安装依赖，运行 `bun run build`。上述 Case 的原生测试入口为 `bun run test --maxWorkers 4 test/<name>.test.ts`；真实 Worker 与工具测试采用隔离 HOME、临时数据目录和测试凭证。

进程证明依赖 Linux `/proc` 或 macOS `libproc` 提供的本机受管 Worker/CLI 血缘。macOS 的 `proven` 覆盖 daemon 回环可达的本机 PTY/tmux。remote、adopt、外部 app-server、workflow 与未提供可验证回环的网络隔离沙盒路径使用 `single`。ByteCloud 严格 broker 和 `gitCommitIdentity` 的平台支持独立于普通凭据模式。

**发布要求：fleet 整体重启**（daemon + 全部 session worker/CLI pane，停服窗口内执行 `botmux restart`），不能新旧 daemon/worker/wrapper 混跑：wrapper 渲染、identity-layout marker、managed origin 字段与 current-execution-identity 协议必须同版本；滚动升级期间 single 路径的身份会在模型切换时被清空（fail-closed，下一轮重新发布）。真实第三方 OAuth、线上定时任务、bwrap/slirp 网络拓扑与 macOS 运行结果需要部署环境验证。

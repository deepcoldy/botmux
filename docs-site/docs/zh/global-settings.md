# 全局设置（config.json）

有些开关管的是**整台机器**，不是某一个机器人：比如几点自动更新、要不要定时清理空闲会话、机器负载太高时提醒谁。这些都放在 Dashboard 的「全局设置」页，保存后写进 `~/.botmux/config.json`，这台机器上所有机器人共用。

> 只想改某一个机器人（工作目录、管理员、CLI 等），去 [bots.json](/bots-json)。会话里要用的环境变量见 [环境变量](/env)。

## 在哪改

1. 打开 Dashboard，点左侧导航「全局设置」。
2. 页面左边有目录，分三大块：**通用设置**、**会议 Agent**、**系统与维护**，点哪一项就跳到哪。
3. 开关一拨就保存；输入框（群名前缀、代理、回调基址等）要点旁边的「保存」。大多数设置不用重启。

也可以直接编辑 `~/.botmux/config.json`。下文每一项都写了 JSON 字段名，方便手工改或备份。如果开了「允许无 token 只读访问 dashboard」，没有 token 的访客只能看、不能改。

## 常用设置速查

| 我想… | Dashboard 位置 | 字段 | 默认 |
|---|---|---|---|
| 每天自动装新版 | 系统与维护 → 自动维护 → 自动更新 | `maintenance.autoUpdate` | 关 |
| 装完新版自动重启 | 系统与维护 → 自动维护 → 自动重启 | `maintenance.autoRestart` | 关 |
| 发现新版时私聊主机器人管理员 | 系统与维护 → 自动维护 → 新版私聊提醒 | `maintenance.notifyOnNewVersion` | 关 |
| 定时关掉长期不用的会话 | 通用设置 → 定时任务 → 定时自动清理空闲会话 | `sessionCleanup` | 关 |
| 机器过载时收到私信 | 通用设置 → 机器过载告警 | `hostOverloadAlert` | 关 |
| 定时任务按某个时区算 | 通用设置 → 定时任务 → 时区 | `scheduleTimeZone` | 跟随主机 |
| `/g` 建的群自动加前缀 | 通用设置 → 群聊创建 | `groupNamePrefix` | 不加 |
| Codex 桌面的自动会话标题加前缀 | [仅配置文件](#codex-app-title-prefix) | `codexAppTitlePrefix` | 不加 |
| 所有会话默认开闲置自动压缩、少发通知 | [仅配置文件](#idle-auto-compact) | `idleAutoCompact` | 关，每条通知都发 |
| 让白名单协作 Bot 按 Owner 任务授权读取或编辑指定文档 | [仅配置文件](#owner-read-delegation) | `ownerReadDelegation` | 关 |
| 选仓卡里不显示 worktree | 通用设置 → 仓库选择 | `repoPickerMode` | 仓库 + worktree |
| 新建的 worktree 放到大数据盘 | 通用设置 → Worktree | `worktreeRoot` | 建在主仓库旁边 |
| 会话临时构建/工具文件放到大数据盘 | 通用设置 → 会话临时目录 | `sessionTmpRoot` | `~/.cache/botmux/session-tmp` |
| 回收长期无进程引用的 active 会话临时目录 | 通用设置 → 会话临时目录 | `sessionTmpIdleMaxDays` | 0（关闭） |
| 模型服务临时出错时让 Claude 自动接着做 | 通用设置 → 暂态故障自动续跑 | `providerRecovery` | 关 |
| 下载新版走代理 | 系统与维护 → 自动维护 → GitHub 下载代理 | `httpProxy` | 不设 |
| `/login` 授权后不用手动粘贴链接 | 通用设置 → 访问权限 → OAuth 回调基址 | `oauthRedirectBase` | 不设 |
| 自定义飞书 / Lark OpenAPI 网关 | 通用设置 → OpenAPI 基址 | `larkOpenApiBaseUrls` | 官方公网地址 |

## 自定义 OpenAPI 基址

企业内网网关、私有化部署或自定义反向代理可以按品牌分别配置 OpenAPI 基址。Feishu 与 Lark **严格隔离**：设置其中一个品牌不会改变另一个品牌的 Bot。

- Dashboard：「通用设置 → OpenAPI 基址」分别编辑 Feishu / Lark，留空表示不设置用户全局覆盖。
- CLI：

```bash
botmux lark-openapi set feishu https://open-api.example.com
botmux lark-openapi show
botmux lark-openapi clear feishu
```

- 配置文件（保留其它已有字段）：

```json
{
  "larkOpenApiBaseUrls": {
    "feishu": "https://open-api.example.com",
    "lark": "https://open-api.example.com"
  }
}
```

完整优先级从高到低为：单 Bot `bots.json` 的 `openApiBaseUrl` → 品牌环境变量 `BOTMUX_FEISHU_OPEN_API_BASE_URL` / `BOTMUX_LARK_OPEN_API_BASE_URL` → 用户 `config.json` 的 `larkOpenApiBaseUrls[brand]` → 绑定平台下发的默认值 → 官方默认 `https://open.feishu.cn` / `https://open.larksuite.com`。

基址只接受 origin：通常必须使用 HTTPS；仅 `127.0.0.1`、`localhost`、`[::1]` 允许 HTTP。自动去掉末尾 `/`，拒绝用户信息、路径、query、fragment、空白和控制字符。Dashboard 与 CLI 写入会拒绝非法值；手改文件或环境变量中的非法值只告警一次并回退，不会阻止 daemon 启动。

保存后，在线 daemon 会立即替换 SDK Client / uploadClient 并重建 WSClient 长连接，**无需重启，也不会中断 worker、tmux 或正在运行的会话**。CLI 写入和平台下发会 best-effort 广播；手改配置或通知失败由 daemon 的 30 秒周期核对兜底。`NO_PROXY` / `HTTPS_PROXY` 会按新域名重新计算。

平台默认值独立缓存于 `~/.botmux/data/platform-client-defaults.json`，绝不覆写用户 `config.json`。平台下发空值、收到 `unbound` 或执行 `botmux unbind` 时会清理缓存并热切回用户配置或官方默认。开放平台网页控制台、`accounts.*` 与 `applink.*` 始终使用官方域名，不随 OpenAPI 基址改变。

## 自动更新与自动重启

想让 botmux 每天自己升级 → 打开「系统与维护 → 自动维护 → 自动更新」，再选一个时间。

- **自动更新**（默认关）：每天在设定时间（默认 04:00，按北京时间）检查一次，有新版就按你当初的安装方式（npm / pnpm / Bun 全局安装）更新。**只装不重启**，新版本在下次重启时生效。
- **自动重启**（默认关，要先开自动更新）：只有在这次**真的装上了新版本**时才重启。没有新版就什么都不做，它没有自己的时间表。
- 到点时如果有会话正在跑任务，这次更新会整次跳过，顺延到第二天，不会打断正在干活的会话。
- 从源码运行（本地开发安装）时自动更新不可用，页面上会写明。

主动重启（手动重启、自动更新后重启、回滚）之后，第一个机器人默认会私信它的首位管理员一份「重启报告」。不想收，在 `config.json` 里写 `"maintenance": { "notifyOnRestart": false }`（这一项页面上没有开关）。

```json
{
  "maintenance": {
    "autoUpdate": { "enabled": true, "time": "04:00" },
    "autoRestart": { "enabled": true }
  }
}
```

### 新版私聊提醒 {#version-notifications}

「新版私聊提醒」默认关闭，可在 Dashboard 的自动维护设置或飞书 `/dashboard settings` 设置卡中开启。对应配置为 `"maintenance": { "notifyOnNewVersion": true }`。

开启后每小时检查一次新版本，只由主机器人私聊它解析出的主管理员；不会逐个通知其它机器人。它与自动更新、自动重启和重启报告相互独立，只查询版本并提醒，不会安装更新。关闭时不会查询版本或发送提醒。投递、去重和失败重试细节见[版本通知](https://github.com/deepcoldy/botmux/blob/master/docs/version-notifications.md)。

### 自动升级会话里的 Codex

位置：通用设置 → 实验性配置 → 自动升级会话 Codex 版本。实验功能，默认关。

打开后，本机装了新版 Codex，正在用的 Codex 会话会在**安全空闲时**换成新版进程，并接回原来的会话，不会额外发起一次对话。有后台任务、或者判断不了是否安全的会话会先等等再升。开关立即生效。

## Codex App 会话标题前缀 {#codex-app-title-prefix}

Botmux 用首条有效任务的正文给新建的 `codex-app` 会话命名。要在 Codex 桌面里一眼认出这些会话，在 `~/.botmux/config.json` 顶层加入（保留已有设置）：

```json
{
  "codexAppTitlePrefix": "botmux："
}
```

例如，首条任务是「排查图片上传报错」，标题就会是 `botmux：排查图片上传报错`。空格和分隔符按配置保留；前缀最多 24 个 Unicode 码点，整个标题最多 48 个。省略或留空就不加前缀。只影响本机所有 `codex-app` Bot 后续新建会话的自动标题，不改旧会话、已有标题、其他 CLI 或飞书群名。

## 闲置自动压缩默认值 {#idle-auto-compact}

[`/idlecompact`](/slash-commands) 默认要逐个会话打开。想让这台机器上的会话默认就开，或者少发几条压缩通知，在 `~/.botmux/config.json` 顶层加入（保留已有设置）：

```json
{
  "idleAutoCompact": { "enabled": true, "minutes": 50, "notify": "compacted" }
}
```

| 选项 | 含义 | 默认 |
|---|---|---|
| `enabled` | 没单独设置过的会话是否默认开启 | 关 |
| `minutes` | 这些会话闲置多少分钟后压缩，1–59 | 55 |
| `notify` | 话题里发哪些通知：`all` 每条都发；`compacted` 不发「上下文太小跳过」，压缩完成和失败（没能写入、被打断）照发；`none` 都不发，只写日志 | `all` |

- 优先级：会话里设过的（`/idlecompact on|off|分钟` 或卡片按钮，包括显式关）> Bot 的 `idleAutoCompact`（bots.json，逐字段覆盖这里）> 这里。
- 会话的 worker 启动就绪时套用一次默认值；之后每分钟的闲置巡检再核对一次，所以改了配置一分钟内生效，不用重启。默认开的会话和手动开的会话处理完全一样。
- 注意：`idleSuspendMinutes`（空闲超时休眠）和 `maxLiveWorkers`（常驻会话上限）不会等压缩。要先压再休眠，把 `minutes` 设得比 `idleSuspendMinutes` 小几分钟。反过来，开着闲置自动压缩（手动开或默认开）、跑过一轮的会话，会被运维批量挂起（`botmux maintenance suspend-idle`）、CPU 空转回收和内存压力回收跳过，直到它被休眠或 worker 重启；全局默认开启时这会覆盖所有支持的会话。
- 只对支持 `/idlecompact` 的会话生效：Claude Code；tmux/hc 后端且未开启 RPC 输入的 Codex；以及 Qoder CLI（不限本地后端，remote-runner、adopted、headless、会议接收等会话除外）。

## 定时清理空闲会话

会话开多了占内存。想让长期没人用的会话自动关掉 → 打开「通用设置 → 定时任务 → 定时自动清理空闲会话」。

![定时任务区块：时区、Codex 归档与空闲清理](/img/settings-schedule-idle-cleanup.png)

| 选项 | 说明 | 默认 |
|---|---|---|
| 定时自动清理空闲会话（`enabled`） | 总开关 | 关 |
| 空闲阈值（`olderThanHours`） | 最后一条消息早于多久才清：24 小时 / 72 小时 / 7 天 / 14 天 / 30 天 五选一 | 7 天（168） |
| 检查频率（`intervalMinutes`） | 每隔几分钟检查一次，最少 5 分钟 | 60 |
| 关闭/清理时同步归档 Codex（`archiveCodex`） | 关会话时（手动关闭或空闲清理）顺手归档对应的 Codex 会话，重新打开时恢复 | 关 |

单个 Bot 可在 Dashboard「Bot 配置 → 会话 → Codex 原生归档」里选择跟随全局、开启或关闭（只对 Codex Bot 显示）；也可用 `/config set archiveCodex on` 或 `/config set archiveCodex off` 覆盖此开关，`/config unset archiveCodex` 恢复继承。也可在 `bots.json` 对应 Bot 条目设置 `"archiveCodex": true` 或 `false`。命令修改对后续关闭/清理立即生效，已开始的关闭沿用开始时的值；已有归档会话仍可恢复。

它和「会话控制」页上手动点「清理空闲」用的是**同一套判断**，只是自动跑。只清真正空闲的会话：正在运行、被锁定、还有待处理的选仓或需要你处理的提醒的会话，都不会被关。

```json
{
  "sessionCleanup": { "enabled": true, "olderThanHours": 72, "intervalMinutes": 60 }
}
```

## 机器过载告警

机器负载太高时，新会话冷启动容易超时。想在过载时第一时间知道 → 打开「通用设置 → 机器过载告警」。

1. 打开「启用过载告警」。
2. 选一个**通知 Bot**（整台机器选一个就够）。页面会显示接收人：这个 Bot 的**第一位管理员**。
3. 需要的话调两个阈值。

之后这个 Bot 每 30 秒看一次整机负载和内存。**进入过载**时私信管理员一条，**恢复**后再发一条；短时间内反复进出不会刷屏（两次「进入」提醒至少隔 15 分钟）。

| 阈值 | 什么时候算过载 | 默认 |
|---|---|---|
| 负载进入阈值（`enterLoadRatio`） | 15 分钟平均负载 > CPU 核数 × 这个值 | 1.5 |
| 内存进入阈值（`enterMemUsedFrac`，页面填百分比） | 已用内存占比达到这个值 | 92% |

恢复线是内置的（负载 = 核数 × 1.0，内存 85%）。如果你把进入线调到不高于恢复线，恢复线会自动压到进入线的 95%，避免来回抖。

注意：

- 通知 Bot 必须能发飞书消息（不能是只走 API 的 bot），而且配了管理员。
- 也能用环境变量调：`BOTMUX_OVERLOAD_ENTER_LOAD_RATIO`、`BOTMUX_OVERLOAD_EXIT_LOAD_RATIO`、`BOTMUX_OVERLOAD_ENTER_MEM_FRAC`、`BOTMUX_OVERLOAD_EXIT_MEM_FRAC`、`BOTMUX_OVERLOAD_MIN_REALERT_MS`。环境变量优先于页面设置。
- `BOTMUX_OVERLOAD_ALERT=0` 会彻底关掉这个功能，不管页面怎么设。

## 内存保护（新会话启动前检查）

这一项默认就是开的，平时不用管。每次要新起或恢复一个会话进程前，botmux 会看一眼内存：

- 可用内存低于**保留量**（默认取总内存的 25%，最多 4 GiB），或
- 内存压力（Linux PSI 的 `full avg10`）达到**上限**（默认 20%），

就不启动，并在会话里回一条说明，请你释放内存后重发消息。差得不多时会先挂起几个空闲会话腾内存，再试一次。

页面上没有这组开关，用命令行看和改：

```bash
botmux worker-budget status                          # 看当前内存、阈值和来源
botmux worker-budget set --min-available-mib 2048    # 保留量改成 2 GiB
botmux worker-budget set --max-memory-full-avg10 30  # 压力上限改成 30%
botmux worker-budget set --memory-admission-enabled false   # 关掉检查
botmux worker-budget set --session-memory-max-mib 4096      # 每个会话最多用 4 GiB（需要 cgroup v2 支持）
botmux worker-budget unset                           # 清掉自定义，回到默认
```

对应 `config.json` 里的 `worker` 字段（`memoryAdmissionEnabled`、`minAvailableMemoryBytes`、`maxMemoryFullAvg10`、`sessionMemoryMaxBytes`）。它不改变每个机器人最多常驻几个会话（那是 bots.json 的 `maxLiveWorkers`）。

## 定时任务时区

位置：通用设置 → 定时任务 → 时区。默认「跟随主机」。

[定时任务](/schedule)的触发时间、「明天 9:00」这类说法、卡片和 Dashboard 上显示的时间，都按这个时区算。服务器在海外、人在北京时，选 `Asia/Shanghai` 就行。

生效顺序（前面的优先）：

1. 环境变量 `BOTMUX_SCHEDULE_TIMEZONE`
2. 页面里选的时区（`scheduleTimeZone`）
3. 主机系统时区

填了不合法的时区名会被跳过，落到下一层。自动更新的时间不受这里影响，固定按北京时间。

## 建群和选仓

- **`/g` 群名前缀**（通用设置 → 群聊创建，`groupNamePrefix`）：用 `/group` 或 `/g` 建群时，群名前面自动加上这段文字，例如 `AI讨论·`。别的建群方式不加。清空保存就关掉，最多约 2 秒生效。详见[一键新建会话群](/group)。
- **仓库选择卡模式**（通用设置 → 仓库选择，`repoPickerMode`）：`all`（默认，仓库和它的 worktree 都列出来）或 `repos`（只列主仓库）。选了 `repos` 后，直接写 `/repo <worktree 路径>` 仍然能进 worktree。
- **worktree 存放目录**（通用设置 → Worktree，`worktreeRoot`）：botmux 新建的 worktree 放到这个目录下，例如 `/data00/worktrees`，适合系统盘小、另有大数据盘的机器。目录下按主仓库所在路径分层：`/root/iserver/botmux` 的 worktree 会建成 `/data00/worktrees/root/iserver/botmux-wt-…`，所以不同位置的同名仓库不会冲突。填一个已存在、可写的目录的绝对路径（可以 `~/` 开头）。只影响之后新建的 worktree，已有的留在原处照常使用，之后再换目录也不影响。这个目录之后若不存在或不可写（比如数据盘没挂上、被重新挂成只读），新 worktree 会临时建回主仓库旁边，并在日志里告警。清空保存就恢复为建在主仓库旁边，最多约 2 秒生效。

已记录路径的 `/tw`、`/repo wt` 和已删除工作树的恢复会保留原位置。如果路径位于当前配置的 `worktreeRoot` 下，而该目录已消失或不可写，请先恢复磁盘，再重试。Botmux 用目录是否存在且可写判断可用性。若直接把挂载点设为根目录，卸载后留下的可写空目录也会通过检查。将 `worktreeRoot` 设为数据盘上的子目录，例如 `/data00/worktrees`，并确保卸载后这个子目录消失。

## 会话临时目录 {#session-tmp}

位置：通用设置 → 会话临时目录。每项会话的 `TMPDIR`、临时克隆、构建产物、工具缓存和 Unix socket/FIFO 等运行数据有独立的 backing 目录，同时继续通过 `/tmp/bm<uid>/<alias8>/...` 短路径暴露给工具。

- **`sessionTmpRoot`**：默认未设置，沿用 `~/.cache/botmux/session-tmp`。要迁到数据盘，可填 `/data00/session-tmp` 或 `~/session-tmp`。目录必须位于 BOTMUX_HOME 之外，由当前用户私有（0700）、已存在且可写/可进入；首次使用时必须为空，或由 botmux 写入的专用标记认领。普通非空目录、文件系统根目录、其他用户所有或共享可写目录都会被拒绝。
- 自定义目录之后消失或不可写时，新启动/恢复会**明确失败**，不会自动创建挂载点，也不会静默退回根盘。正在运行的进程不迁移。已有默认 scratch 的会话先固定原位置；正常关闭或显式休眠回收后，之后的恢复才使用新目录。A → B → C 多次切换不会忘记旧目录，正常关闭和周期 sweep 都会覆盖固定根、历史自定义根及旧默认根。
- **`sessionTmpIdleMaxDays`**：默认 `0`，完全关闭 active 会话回收。设为大于 0 的整数天数后，仍须同时满足整棵目录树超过阈值、普通 grace 已过、进程表/环境/cwd/打开文件等实时检查可用且零引用、最终复核与 rename 的会话锁检查通过。挂载中的树、枚举失败、无法读取元数据都保留。

⚠️ 休眠回收是有损的容量治理：不会关闭会话，也不会删除 Botmux 会话记录或 CLI 原生会话历史，但 scratch 内的克隆、构建产物、下载、浏览器/工具状态会永久删除；恢复时只自动重建空目录，不会重建这些内容。只有确认这些临时内容可丢弃时才应开启。

Dashboard 与 CLI 使用同一套校验，保存只改配置，不重启 daemon：

```bash
botmux session-tmp status
botmux session-tmp root /data00/session-tmp
botmux session-tmp idle-max-days 30
# 恢复默认目录 / 关闭休眠回收
botmux session-tmp root --unset
botmux session-tmp idle-max-days --unset
```

等价配置：

```json
{
  "sessionTmpRoot": "/data00/session-tmp",
  "sessionTmpIdleMaxDays": 30
}
```

## 暂态故障自动续跑 {#provider-recovery}

Claude Code 的回合遇到模型服务临时出错（5xx、连接中途断开、网关暂时没有可用账号等）时，Botmux 要不要自动让 CLI 从断点接着做。对应 `config.json` 的 `providerRecovery`，某个 Bot 在「Bot 配置 → 会话 → 暂态故障自动续跑」里的设置（bots.json 的 `providerRecovery`）逐字段优先。只对 Claude Code 生效；Codex 的容量续跑另用 `codexCapacityRecovery`。

**默认关闭。** 关闭时不自动续跑：原话题里直接出现失败卡（标明「未自动续跑」，可点「重试」）；上游错误里给了恢复时间的，卡上会写「上游预计恢复：HH:MM」。

| 选项 | 含义 | 默认 |
|---|---|---|
| 自动续跑（`enabled`） | 总开关 | 关 |
| 最长续跑时长（`maxWaitMinutes`） | 从最后一次成功请求算起，超过就停止自动续跑并发失败卡说明原因，1–240 分钟 | 跟随提示缓存：缓存时长为 1 小时则 55，否则 15 |

开启后：

- 上游错误里给了最早可用时间（例如「available at 2026-11-13T11:10:16Z」）或 `Retry-After` 的，等到那时再续，并加几秒抖动；没给的按 2 秒、8 秒、30 秒、1 分钟、2 分钟、5 分钟递增重试，之后每 5 分钟一次。某次续跑有了进展再失败，间隔从头开始。
- 上游给的时间晚于最长续跑时长，直接停下，失败卡写明上游预计几点恢复。
- 要等超过 1 分钟时，话题里说明一次「上游暂不可用，预计 HH:MM 自动续跑」，状态卡也显示预计时间；期间发新消息、或在 Web 终端里接着做完一轮，都会取消自动续跑。
- CLI 正被人用时不会往里打字，等它空下来；到截止时间还在用，就停下并发失败卡。
- 为什么默认跟随提示缓存：缓存时长为 1 小时（「Claude 提示缓存」设成 1 小时，且网关真的开了 1 小时缓存）时，55 分钟内续上能直接读缓存，最省；5 分钟缓存几分钟就过期，续跑时长只决定多久后交还给人，所以默认短一些。
- 关掉开关后，正在等待的续跑不再执行：状态卡上的预计时间立即消失，到原定时间收尾，并发一张「自动续跑已关闭」的卡。

## 网络与访问

| 设置 | 位置 | 用途 |
|---|---|---|
| GitHub 下载代理（`httpProxy`） | 系统与维护 → 自动维护 | 独立二进制版自更新时，从 GitHub 下载用的 HTTP 代理，如 `http://127.0.0.1:7890`。不填就用 `HTTPS_PROXY` / `HTTP_PROXY`，都没有就直连。npm / pnpm / Bun 安装走它们自己的代理配置 |
| OAuth 回调基址（`oauthRedirectBase`） | 通用设置 → 访问权限 | 飞书授权（如 `/login`）完成后跳回这个地址，Dashboard 自动收下，不用再手动粘贴回调链接。适合 botmux 不在你自己电脑上跑的情况。只填协议 + 主机 + 端口，如 `http://10.1.2.3:7891`。改完到任一机器人的「会话群标签」里点一次「修复开放平台回调」，否则飞书会报 20029 |
| 远程访问终端（`remoteAccess`） | 通用设置 → 访问权限 | 绑定[中心平台](/platform)后默认开启（缺省或 `true` 都视为开，显式 `false` 才关）。打开后，Dashboard、会话终端、卡片上的终端入口和 webhook 地址都换成平台链接；关掉就用本机或自建反代链接，未绑定时不生效 |

网页终端本身的说明见 [Web 终端](/web-terminal)。

## 协作 Bot 按 Owner 授权读取或编辑文档 {#owner-read-delegation}

**默认关闭，只能写在 `config.json`。** 启用后，由 Router Owner 发起、且执行 Worker Bot 在允许名单内的 Super-Agent 回合，可以复用这台机器上已有 Bot 的 Owner 用户授权。默认只允许以 `lark-cli --as user` 做只读查询；只有当 Owner 在当前任务里明确交代修改某一份已有飞书文档时，Router 才把该文档的编辑范围签进委派，允许对该文档执行 `docs +update` 的局部编辑。其他写入、跨文档操作和非只读命令一律拒绝。Worker 拿不到用户 token，由本机 daemon 代理请求并只返回响应。这一能力不会自动申请新 scope；Owner 已有授权不可用时直接返回错误。

```json
{
  "ownerReadDelegation": {
    "enabled": true,
    "managedProfileAppId": "cli_已有 Owner 授权的 Bot",
    "allowedWorkerAppIds": ["cli_允许代读的协作 Bot"]
  }
}
```

| 字段 | 含义 | 默认 |
|---|---|---|
| `enabled` | 总开关，必须显式为 `true` | 关 |
| `managedProfileAppId` | 复用哪个现有 Bot 的 Owner 用户授权；必须是本机已有配置的 `cli_...`，且它的 Owner 与本次请求人一致 | 未配置不生效 |
| `allowedWorkerAppIds` | 允许使用代读的 Worker Bot App ID 列表（`cli_...`）；不在名单内的 Bot 不会签发也不会使用委派 | 空，不生效 |

- **授权范围**：只接受 Router Owner 本人发起的回合，并要求请求人是 Router 的 Owner、Worker 本机的 Owner 与请求人是同一个人（按 union_id 校验）。Router 签发的委派只绑定当前工单、回合、Worker 应用、会话群与话题，最长 24 小时有效；Worker 每次使用前还会复核策略、会话、请求人和委派是否仍然有效。Router 会把 Owner 当前任务里明确交代的文档编辑范围转成签名授权，不需要 Owner 再次口头确认或亲自传额外参数。Super-Agent Worker 回合（包括同 app 本地 Worker）必须携带按真实请求人签发的委派，不能用会话或工单 Owner 代替实际请求人；普通真人 Owner 直回合也可按同一策略使用。其他发言人、非 Owner、只有 Bot 调用、配置不完整或 Worker 不在名单时都拒绝。
- **只读限制**：通过 Owner 代读时，只放行 `lark-cli --as user` 的只读命令（按命令自带的 Risk 分类；原始 `api` 仅 GET/HEAD 视为只读）以及明确列出的只读搜索/查询 POST 接口。写操作、高风险写操作和其他命令一律拒绝，不会把 Owner token 写入 Worker 环境或产物；原有非代读身份路径不受影响。native-lark Worker（`triggerUserAuth.capabilities` 显式不含 `lark-user`）不支持 Owner 代读；策略对该 Worker 启用时明确返回 `owner_read_native_unsupported`，不会静默改用本机登录。成功代读、代理执行结果及进入 Owner-read 判定后的拒绝会记录不含 token 的审计日志；普通非代读身份回退沿用原有日志。
- **文档编辑限制**：只有 Owner 在当前回合明确交代修改某份已有文档时，委派才携带该文档 ID 与 `docs +update` 操作；委派仍绑定当前工单、回合、Worker 应用、会话群与话题。Router 传入的目标需要是文档 token 或 `/docx/` 链接；`/wiki/` 链接需先解析成底层 docx token（wiki 节点 token 不是文档 token），例如 `lark-cli wiki +node-get --node-token <url> -q '.data.node.obj_token'`。Worker 只能对这份文档执行允许的局部编辑命令（`str_replace`、`block_insert_after`、`block_copy_insert_after`、`block_replace`、`block_move_after`、`block_delete`、`append`），整篇 `overwrite`、删除文档、改权限、其他文档和其他写入都拒绝。只读任务不携带编辑授权，行为保持只读。native-lark Worker（`triggerUserAuth.capabilities` 显式不含 `lark-user`）不支持 Owner 文档编辑委派；策略对这类 Worker 启用时，daemon 在比对授权文档之前就返回 `owner_document_edit_native_unsupported`，runner 明确拒绝该命令（退出码 77），**不会静默回退改用本机 lark-cli 登录重试**——否则一次只授权文档 A 的编辑可能以未与 Owner 等值校验的本机身份写到文档 B，绕过单文档限制与 Owner 身份边界。grant-aware 的原生代理支持留待后续。
- **失败行为**：配置缺项、签名或绑定不匹配、委派过期、请求人不是 Owner、会话关闭、文档范围不匹配或 Owner 授权不可用时，代读和编辑都不生效，代理请求返回明确错误；未授权的写请求返回拒绝。关闭开关或把 Worker 移出名单后，后续请求立即不再使用 Owner 身份。编辑在请求可能到达上游之前取消时，不再发出写入；一旦已经向上游发起，超时、断连或响应处理失败会返回 `owner_document_edit_upstream_ambiguous` 与 `retry=verify_revision_first`，daemon 不自动重放，调用方不得盲重试，必须先读取文档并核对 revision 与实际内容。此路径不会替用户扩权或申请新权限，遇到授权不可用时应报告卡点。

## 内置 Skill 怎么交给 CLI

botmux 自带的 skill（发消息、建定时任务等）要交给 CLI 用。对 Codex、OpenCode 这类只有全局 skill 目录的 CLI，有三种方式（`skills.builtinInjection`）：

| 值 | 做法 |
|---|---|
| `prompt`（默认） | 不碰 CLI 的全局目录，只在会话提示里放一份目录，需要时再查完整说明。不会影响你自己手动开的 CLI |
| `global` | 装进 CLI 的全局 skill 目录，体验最原生；但你自己手动跑 `codex` 时也能看到它们 |
| `off` | 都不放，只留一句「用法见 `botmux --help`」 |

这是整台机器的默认值，用命令改：`botmux skills injection [global|prompt|off|unset]`，不带参数是查看。单个机器人在 bots.json 里设了 `skillInjection` 时，以机器人自己的为准。详见 [Skill](/skill-cli)。

## 同群多人独立会话（XPI，实验性） {#xpi}

**默认关闭。** 关着时，群里所有人共用同一个会话：别人在 Bot 干活时发的消息按普通方式排队，等当前任务做完再处理。

打开后，同一个群里**每个真人各用一套独立的 CLI 上下文和 git worktree**，可以并行干活、互不打断：

- 消息仍然在群里公开可见，只是各自进各自的「lane」。
- 引用别人正在执行的任务时，会走建议 / 确认流程，不会直接插进别人的任务；其它消息直接在发送者自己的 lane 里继续。
- 在话题里发 `/lane status` 查看自己 lane 的分支、worktree、未提交改动和未推送提交数；`/lane close` 安全关闭自己的 lane（有任务在跑或有未提交文件时会拒绝，回收前先推送未发布的提交，不会自动合并或删分支）。
- Agent 给别的 Bot 发消息时，要用 `botmux send --as independent|suggestion` 说明是「另开任务」还是「留给当前任务」。

怎么开：Dashboard「全局设置 → 通用设置 → 实验性配置 → 跨身份打断隔离（XPI）」，对应 `config.json` 的 `dashboard.crossPrincipalInterruption: true`。开关对这台机器上所有 Bot 生效，**下一轮消息就生效，不用重启**。只想让某个 daemon 进程开或关，可以给它设环境变量 `BOTMUX_XPI_ENABLED=true` / `false`，它优先于 Dashboard 开关。

大家需要共用同一份上下文和文件时保持关闭；任务彼此完全独立时再开。

## 常见问题

**改了 config.json 要重启吗？**
页面上的大部分开关保存后立即生效。手工改文件时，建议改完到页面上确认一下数值；拿不准就 `botmux restart`。

**自动更新开了，为什么没更新？**
可能是：到点时有会话在跑（顺延到第二天）；到点时 botmux 没在运行、超过 1 小时才起来（这天跳过）；已经是最新版；当前是本地开发安装或不支持的安装方式（页面「自动维护」标题旁会提示）。

**过载告警一直没收到？**
确认选了通知 Bot、这个 Bot 在线、配了管理员；再看是否设置了 `BOTMUX_OVERLOAD_ALERT=0`。

**备份要带上 config.json 吗？**
要。迁移机器时把 `bots.json`、`.env`、`config.json` 和 `data/` 一起带走，见 [环境变量](/env)。

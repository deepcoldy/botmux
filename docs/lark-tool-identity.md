# 新会话的飞书工具身份

Botmux 支持将会话内的 `lark-cli` 绑定到当前 bot 配置中的 App ID 和品牌。该功能为**可配置项且默认开启**。可以通过 Dashboard（Bot Defaults → 隔离与权限 → lark-cli 应用绑定）或斜杠命令 `/config set larkToolBinding off` 关闭（需新建会话或 `/restart` 生效）。

- **开启/未配置（默认）**：会话内 `lark-cli` 默认以当前 Bot 的应用凭证以 bot 身份调用，支持 `--as user` 使用当前用户对同一应用的授权；若显式指定 `--profile <profile>`，自动透传按宿主机原生环境及对应 profile 执行，不拦截切换。
- **显式关闭（`larkToolBinding: false`）**：不安装托管绑定包装器，完全回落为宿主机原生环境；若同时开启了 `triggerUserAuth`，则遵循按触发人鉴权规则。

该绑定依赖支持 `LARKSUITE_CLI_TENANT_ACCESS_TOKEN` 的较新 lark-cli；请使用
`npm i -g @larksuite/cli@latest` 保持更新。旧版只识别 App Secret，无法使用
Botmux 提供的短期 bot token。

受管 `--as user` 只读查询若在执行前报 `The current requesting user could not be verified`，是 Botmux 未能核验请求人，不是飞书拒绝了该资源。只有已确认这次读取获授权、目标在机器人可读的群或文档内且不要求用户身份时，才可手动用 `--as bot` 重试同一读取。授权不明或遇安全拦截就停止；写操作不得换身份。

![只读查询在本地身份核验时停止，退出码为 77](assets/lark-read-identity-refusal.png)

## 没有发起人的回合：用 bot 主人的授权（`larkUserOwnerFallback`）

`--as user` 默认用本轮发起人自己的授权。脚本、Webhook、平台派发、没有创建人的定时任务这类回合**没有真人发起**，以前在这里一律被拒（`No current requesting user`）。`larkUserOwnerFallback`（默认开启）让这类回合改用 **bot 主人**对本 bot 应用的授权；主人按现有规则认定（`ownerOpenId` / `ownerUnionId` 显式配置且仍在管理员名单里优先，否则是名单里第一个 `ou_`）。`--as bot` 不受影响。

| 回合 | 开关开启（默认） | 开关关闭 |
|---|---|---|
| 外部触发：经 daemon 公共入口 `/api/trigger` 提交的脚本、Webhook、平台、Dashboard 请求（本轮没有绑定真人） | 主人的授权 | 拒绝 |
| Dashboard 管理员以主人身份续轮（`actor: "owner"`，`trg_owner_…`） | 主人的授权（不需要 `allowOwnerActor`） | 拒绝（`unattended_turn`） |
| 定时任务，任务里既没有创建人也没有认领人（旧版本建的、无人回合里由 agent 建的） | 主人的授权 | 拒绝 |
| 定时任务，有创建人/认领人 | 创建人/认领人自己的授权；拿不到这个人时拒绝，不改用主人 | 同左 |
| bot 发来的消息，带签名派发记录且发起人是主人（`botmux dispatch` / `--mention` 交接） | 主人的授权 | 拒绝 |
| bot 发来的消息，签名派发记录的发起人是别人，或者没有（未签名、绑定失败、记录读不到） | 拒绝 | 拒绝 |
| `botmux report` 回传、会议转写、ask 续答、项目迁入通知、群监听预览等 daemon 内部中继（虽然也是 `trg_…`） | 拒绝 | 拒绝 |
| 真人发起的回合（含主人本人） | 发起人自己的授权 | 同左 |

边界：
- **别人不能借主人的身份。** 有真人发起的回合只用这个人自己的授权，缺授权就拒绝，不改用主人；没有发起人的回合里只要有主人以外的人插过话（消息并入了正在跑的回合），这一轮就不再用主人的授权。取到凭据前后各核一次，中途有人插话、开关被关、主人变了或来源不再是「没人」（比如定时任务被认领），这次调用以 409 结束，不交出凭据。
- 来源不明的回合（发送方类型不明、恢复回合、跨群跟进、工作流事件等）不回退，保持原来的拒绝。
- 回退只覆盖开场来源已经确认、且之后每次并入的输入都能由发言人记录解释的回合。后来并入 Bot、定时/恢复 caller 或其他无法由 `speakers` 表示的输入后，本次执行不再回退；从 CLI PID marker 重接的进行中回合因无法恢复完整输入历史，也同样拒绝。
- 定时任务被删除（authority 为 `revoked`）后，仍在运行的回合不再回退；已暂停任务的进行中回合，以及自动完成的 one-shot / until-done 收尾回合，可以按既有语义继续。
- 外部触发只认 daemon 公共入口在接收时记下的标记（内存，daemon 重启后不再认，按拒绝处理）；`trg_` 前缀本身不算数，daemon 内部用同一套机制转来的别人内容（`botmux report` 回传等）不回退。
- bot 发来的消息只有签名派发记录写明发起人是主人才回退：任何 bot 都可能被能跟它说话的人驱动，没签名、绑定失败或记录读不到都不能当成「没人」。
- 沙箱扣留 bot 凭据（`sandboxWithholdBotSecret`）的会话、个人助理模式下不属于主人的会话不回退：前者连 bot 身份都不给，后者属于另一个人。
- **主人还没授权本应用**：`--as user` 被拒，提示 agent 运行 `botmux auth request --scope "<所需权限>" --json`。授权链接由 botmux 私聊发给主人（私聊发不出去时在本群发一张仅主人可见的卡片），即使在单聊里也不交给 agent，agent 拿到的结果不含链接；主人授权后 `botmux auth wait` 完成，重试即可。不会让任何人「到群里发一句话」。
- 每次用主人授权的调用都写一行审计日志：`[lark-tool:owner-fallback:audit] bot=<app> session=<会话> turn=<回合> owner=<主人> reason=<external_trigger|owner_actor|schedule_without_creator|owner_dispatch> result=<granted|owner_not_authorized|auth_request>`；开关开启时因插话、来源不明等原因不回退的调用记 `result=declined refusal=<原因>`（显式关闭开关或 per-person policy 覆盖时保持原有静默拒绝路径）。lark-cli 包装器成功时在 stderr 提示「本轮没有真人发起，--as user 使用 bot 主人的飞书授权」。
- 关闭：Dashboard（Bot 配置 → 隔离与权限 → lark-cli 应用绑定 →「没有发起人时用主人的飞书身份」）、`/botconfig` 卡片的安全区，或 `/config set larkUserOwnerFallback off`。每次调用实时读取配置，改完立即生效，不需要重启会话。

与按触发人鉴权的叠加：`triggerUserAuth` 开启且覆盖 lark-cli（勾了「飞书用户身份」，或旧配置的 `tools` 含 `lark-cli`）时，`--as user` 只认发起人本人，这个开关不生效，行为与以前完全一致（含无人值守回合的私信通知、平台授权卡片）。`triggerUserAuth` 开启但不含飞书用户身份时，`--as user` 原生执行（见下表），同样不涉及这个开关。只有 `triggerUserAuth` 关闭，或开启但只覆盖其他工具（旧配置 `tools: ["bytedcli"]`）时才会回退。`larkToolBinding` 关闭时 lark-cli 走宿主原生环境，也不涉及这个开关。

## 显式绑定的个人 Bot 回合（`botActorOwnerBindings` + `triggerUserAuth.allowBotActorOwner`）

接收方 Bot 在 canonical `bots.json` 中配置了 `botActorOwnerBindings`（双 ID 精确匹配发送方 Bot 的 `sourceBotOpenId` + `sourceBotUnionId`，并经目标 App 通讯录实时核验 `ownerUnionId` 与 `ownerEmail`），且显式开启 `triggerUserAuth.enabled: true` 与 `triggerUserAuth.allowBotActorOwner: true`（默认关闭）时，已核验的 `trustedCaller.botOwner` 可用于本机 `botmux actor current`、`botmux auth request / status`、`lark-cli --as user` 与按触发人发布的 CLI 身份：

- 仅当当前回合是飞书盖章的 Bot 消息、`botOwner.source === "bot_config"`、来源完整（`provenanceIncomplete` 为假）、Owner 不在黑名单内、且回合内没有其他真人插话合并时生效；任何条件不满足或配置中途关闭均 fail-closed 拒绝。
- 每次授权/取票均记录审计日志 `[bot-actor-owner:audit] route=... bot=... session=... turn=... source_bot=... owner=...`，并在异步调用后再次复核实时配置与回合归属。
- 该策略只认目标 Bot 自己的 canonical `bots.json` 显式绑定，不自动反查任意 Bot 的飞书应用创建人，也不改变 `BOTMUX_AS` 或已签发委派（`delegated`）回合的既有规则。

## 与按触发人鉴权（triggerUserAuth）的关系

`larkToolBinding` 与 `triggerUserAuth` 职责明确分立：

| `larkToolBinding` | `triggerUserAuth` | `lark-cli` 行为 |
|---|---|---|
| 开启（默认） | 关闭，或开启且含 `lark-user` | 默认使用当前 Bot 身份；`--as user` 使用当轮触发人授权；`--profile <other>` 透传宿主对应 profile |
| 开启（默认） | 显式写了 `capabilities` 且不含 `lark-user`（只写 `tools` 的旧配置不算，行为与上游一致） | 默认使用当前 Bot 身份；`--as user` 使用这台机器自己的 lark-cli 用户登录，不发触发者授权请求；Linux 通过下述宿主凭据通道调用，其他平台保持原生透传。每次调用在 stderr 提示所用机器账号（`botmux auth request` 对 lark-cli 返回 `lark_user_auth_disabled`） |
| 关闭 | 关闭（默认） | 沿用宿主机默认凭证及用户 profile 切换 |
| 关闭 | 开启（含 `lark-cli`） | 遵循按触发人鉴权（以当轮触发人身份运行，未授权直接拒绝并提示授权，不降级为机器账号） |

关闭所有个人能力并显式关闭应用绑定时，调度和已授权委派任务可以使用原生 CLI，继续核验控制人、群成员、任务状态及授予范围。`execution current --json --cli` 可核验实际启动模式；原生程序沿用其宿主登录和默认 profile，不代表按提问人隔离，也不改变文件沙箱约束。

### Linux 沙箱中的机器用户登录

绑定的 `lark-cli --as user` 使用机器身份时，daemon 从自己的环境读取 `LARKSUITE_CLI_CONFIG_DIR` / `LARKSUITE_CLI_DATA_DIR`，未设置则使用宿主 `~/.lark-cli` / `~/.local/share`。账号选择与原生 CLI 一致：当前 profile（未选则第一项）下的第一个登录用户。Agent 的环境和会话绑定文件不能指定宿主执行程序、凭据目录或用户。

daemon 只向当前会话的已核验执行回合提供访问令牌与应用 ID；沙箱里的 CLI 继续使用会话专用配置目录。本机配置、共享 `master.key`、应用密钥、刷新令牌均不开放给沙箱。接近过期时由 daemon 执行固定的 `lark-cli auth status --verify --json --profile <选中 profile>`，让原生 CLI 自行处理刷新锁和凭据更新；调用超时或客户端断开会终止这个检查。刷新期间切换登录、身份规则、执行回合或结束会话时，本次请求被拒绝，需重新执行命令。

本机没有用户登录时，会明确提示在**宿主机终端**运行 `lark-cli auth login`，不会申请触发者授权，也不会改用 Bot 身份。`--as bot`、触发者用户模式、显式其他 `--profile` 的既有行为保持不变。此通道支持 Linux 原生 Bearer 登录；绑定密钥的 DPoP 登录、仅允许 Bot 的原生严格模式或存在本机 `policy.yml` 时会明确拒绝，不会绕过原生策略。受保护结果、个人助理模式和扣留 Bot 凭据的会话不导出机器用户令牌。

## 凭据来源：中心化平台（`triggerUserAuth.credentialSource`）

按触发人鉴权开启后，`bots.json` 中的 `triggerUserAuth.credentialSource` 决定使用本机个人凭据还是中心化平台的短期凭据。字符串写法 `"auto"`、`"platform"`、`"local"` 对飞书和 ByteCloud 统一生效。需要单独指定时可写成：

```json
{
  "triggerUserAuth": {
    "enabled": true,
    "capabilities": ["lark-user", "bytecloud"],
    "credentialSource": {
      "lark-user": "local",
      "bytecloud": "platform"
    }
  }
}
```

对象中未配置的能力继承 `default`，省略 `default` 时使用 `auto`。Meego 继续使用本机个人授权。上例中，绑定的 `lark-cli --as user` 使用本机器人飞书应用的用户授权，bytedcli 及其派生工具使用平台签发的 ByteCloud 凭据。Dashboard 的「凭据来源」可选择统一配置或按能力配置。

每项能力的来源模式如下：

| 机器状态 | `auto`（默认） | `platform` | `local` |
|---|---|---|---|
| 未绑定平台 | 等同今天的本机扫码 | 一律拒绝，提示执行 `botmux bind` | 等同今天 |
| 已绑定，平台签发成功 | 用平台短期票 | 用平台短期票 | 忽略平台，用本机 HOME |
| 已绑定，该人未在平台授权，或没允许这台机器 | 拒绝；botmux 请平台向本人私发授权卡片，拒绝文案不含链接 | 同 `auto` | 本机已有 HOME 则用，否则本机扫码 |
| 已绑定，平台不可达 | 按「暂时不可用」拒绝，不读本机 HOME，不自动发起本机扫码 | 拒绝 | 不受影响 |

要点：
- **用谁的授权由 botmux 决定，模型只能在角色内选择。** daemon 从飞书事件的发送人解析 union_id 后向平台请求，CLI 侧没有任何参数能改变它；模型只能用 `--as user` / `--as bot` 这类角色开关切换，不能指名任何人。委派与定时任务用已验签的原请求人（定时任务若经认领卡片认领，则用认领人，见 execution-identity.md）。
- 平台只返回短期变量（lark 为 user_access_token + app id，bytedcli 为 cloud JWT + code JWT，以及请求里声明过的海外分区 cloud JWT，见 bytedcli-jwt-lifecycle.md「平台供票」），**永不返回刷新凭据**；返回的变量键按工具白名单校验，多余键一律拒绝。
- 已绑定的机器上，`auto` 与 `platform` 的凭据只来自平台，本机 HOME 不会被读取或发起扫码。有人值守的回合里，受管命令因平台没有该人的授权或该人没允许这台机器被拒绝时（原因 `platform_not_authorized` / `platform_consent_missing`），包装脚本向 botmux 发 `botmux auth request --provider <bytedcli|lark-cli>`，botmux 调用平台的 `POST /v1/machine/credential-request`（机器令牌鉴权，请求体含发送人 union_id、bot 的 app id、本 bot 治理的全部平台工具 `tools`、可选的 `scopes`）。平台自己算出该人在这台机器上还缺什么，用平台机器人给本人私发**一张**授权卡片（按钮进入平台凭据页，一次点击先登记「允许这台机器」，再依次完成各服务授权）；botmux 不构造、不接收、不转述任何链接。平台的回答分类：
  - `ready`：该人在这台机器上什么都不缺；botmux 立即强制重取一次本回合的身份（绕过 30 秒节流），命令重试即可成功。
  - `sent`：卡片已发出（`deduped` 表示 10 分钟内已发过同样范围的卡片，不再重发）；agent 只收到不含链接的状态（「平台机器人已私聊发给本人，等 TA 授权后重试」），会话里补一句不含链接的提示。同一人同一范围在 3 分钟内不重复请求。
  - `undeliverable`：平台发不出卡片（例如该人收不到平台机器人的私聊）；会话里发一句固定提示，让本人打开平台凭据页（`<平台地址>/credentials`，需单点登录，只列本人的待处理请求）处理，agent 得到同样的指引；平台给出的错误原文只写日志。
  - 平台返回 404（没有该端点的旧平台）：回退到旧流程，由 botmux 私发平台凭据页，行为同旧版（见下条）。
  - 当日请求上限（429 `request_cap`）：会话与 agent 被告知今天已发过好几张授权卡片，请用其中一张或打开平台凭据页，不建议重试。
  - 其他失败（限流、401/403、5xx、超时或网络错误）：命令继续被拒绝，agent 收到「暂时无法让平台发出授权卡片」，不做任何本机兜底；只发一次请求，不重试（超时后重试可能让本人收到两张卡片）。
  绑定会话里 `--as user` 被拒绝、`botmux auth request --scope` 走平台时同样如此（后者把缺的权限随请求带给平台）。Meego 登录链接由 botmux 私发。`/login lark` 和 `/login bytedcli` 按各自的来源发起授权。在两个已开启能力分别使用本机与平台时，裸 `/login` 处理两个入口，`/login status` 分别展示状态。授权链接仅发给本人。`/login --scope` 和 `/login tags` 专用于本机器人应用的 OAuth。
- **旧平台（发送人与机器所有者不同队时返回 `platform_not_teammate`）**：新 daemon 在请求里声明 `machineConsent`，新平台据此返回 `consent_missing` 并发卡片；旧平台仍返回 `not_teammate`，该回答是终态：命令被拒绝，agent 得到的说明是平台不在这台机器上为此人签发，botmux 不发起任何本机授权，也不再发起 `botmux auth request`。`platform_forbidden`（平台拒绝了本机的请求）同样是终态。
- **旧流程（仅在平台没有 `credential-request` 端点时保留）**：botmux 私下发送平台凭据页（飞书用户身份和 ByteCloud 共用一页）；只有实际 Meego 调用或显式 Meego 登录才申请并发送 Meego 登录链接，其他授权流程不附带 Meego 链接：先私聊，私聊发不出去时在当前群里发一张仅本人可见的卡片；agent 只收到不含链接的状态，同一链接 3 分钟内不重复发。
- 平台地址来自 `~/.botmux/platform.json`（`botmux bind` 写入），源码不含任何部署专属域名。
- **codebase-cli 随 bytedcli**：Codebase CLI 读的是 bytedcli 派生的 Codebase JWT（`CODEBASE_CLI_USER_JWT`），所以它不单独授权：bytedcli 的身份一发布，`codebase` 的身份文件与 wrapper 就一起生成；bytedcli 被拒或拿不到 Codebase JWT 时，`codebase` 同样被拒，不会退回机器自己的 Codebase 登录。平台凭据页上它显示为随 bytedcli 的状态。
- **能力开关（`triggerUserAuth.capabilities`）**：`lark-user`、`bytecloud`、`meego` 三项各自开关。`bytecloud` 覆盖 bytedcli、codebase、git push 与 bitscli / bits-cli（后两者读取同一份 ByteCloud 授权派生的 JWT，在按人 scratch HOME 下执行，不会读到机器上的登录文件）；`meego` 只覆盖 `bytedcli meego`，独立的 `meegle` 命令不受管。没开的能力保持原生：命令直接使用这台机器自己的登录态，botmux 不注入身份、不改 HOME。只开 `meego`（不开 `bytecloud`）时，`bytedcli meego` 使用本人的 Meego 登录，其余 bytedcli 子命令原生执行。未写 `capabilities` 时由 `tools` 推导（`lark-cli`→`lark-user`，`bytedcli`→`bytecloud`+`meego`）。绑定会话里 `--as user` 的归属见上表：`triggerUserAuth` 开启且不含 `lark-user` 时它原生执行。
- **Meego 登录按人共用、按机器人同意**：飞书 open_id 按应用区分，同一个人在每个机器人下的 open_id 都不同。botmux 从飞书签名事件、卡片回调和本应用通讯录查询中记下 open_id 对应的 union_id（`~/.botmux/data/person-directory/`，记录后不改归属）；知道 union_id 后，这个人的 Meego 登录存放在按 union_id 划分的目录里，本机所有机器人找到的是同一份登录。此前按 open_id 存放的登录会在首次使用时迁过去：只迁该 open_id 当前撤权代次下的登录，放进这个人当前的代次；同一个人在两个机器人下各有一份时，同一 tenant/profile 保留较新的一份，不同 tenant/profile 分别合并、互不误删；早于这个人上次 `/logout all` 的登录直接删除。机器人使用这份登录前需要本人同意，按“union_id + 机器人”记录（`~/.botmux/data/shared-login-consent/`）。迁移前已经通过某个机器人登录过的，视为已同意该机器人；本人在某个机器人实际私下送达的登录链接里完成登录、向它发送 `/login meego` 或在它私发的确认卡片上点“允许”，都算同意该机器人；链接投递失败或仅去重等待不会登记同意，完成链接时还会复核该机器人与全机的撤销代次。没同意的机器人执行需要登录的 Meego 命令，或读取/修改已有共享 store 的 `status`/`logout`/`config` 时，包装脚本先问 botmux：有人值守时私发确认卡片给本人（卡片只能由收到它的本人操作，24 小时后失效），无人值守时私下通知本人；命令未执行，同意后重试或下次触发即可。本人点“不允许”后，该机器人不再询问，直到本人向它发送 `/login meego`。在一个机器人上创建定时任务时，如果本人已经通过其他机器人登录过 Meego、还没同意过这个机器人，创建时就私发一次确认卡片；不会因此发起 Meego 登录。`/logout` 只撤销发送者对当前机器人的同意和该机器人上的其他凭据，其他机器人照常使用这份 Meego 登录；点“不允许”同样会撤销既有同意，并让已发布身份重新经过同意 IPC。`/logout all` 撤销本机所有机器人的授权并删除这份 Meego 登录；union 代次同时作为持久 tombstone，升级前尚未入目录的旧 open_id 在后续首次识别时会先失效 logout 前的遗留凭据，兄弟 daemon 的已发布身份则在每次取用前复核 open_id 代次。若当前人的 union 暂时无法解析，命令只撤销当前机器人并明确返回“不是已确认的全机撤销”，不会伪报全部成功。Dashboard 管理员撤销成员时同样只影响当前机器人。尚未记下 union_id 的人，登录仍按 open_id 存放、只属于对应机器人，不需要单独同意。
- **Meego 登录结果迟到时**，如果你已用 `/logout` 停止当前机器人的登录轮询，或另一进程已为同一租户启动新一轮 `/login meego`，旧轮询随后查到的成功结果不会触发任务续跑，也不会清除新一轮登录的「未保存」记录。前台请求在核对登录状态（包括旧登录码的保存结果）时遇到手动重试，也不会用旧代次的成功回执清除新一轮的「未保存」记录或触发完成通知。若旧码的登录未保存，前台请求只复用新一轮的有效链接；没有可用链接时返回 `unavailable`，不会额外申请登录链接。
- **macOS 上 Meego 登录存成加密文件**：官方 meegle 在 macOS 上默认写钥匙串，写失败才改存 `$HOME/.meegle/credentials*.enc`。按人目录里没有钥匙串文件时（root 除外），botmux 让它直接存文件，daemon 登录和会话里的 Meego 命令用同一条规则；会话垫片由 daemon 在宿主预建并只读暴露，不信任会话可写 HOME 中已有的可执行文件；目录里已有钥匙串文件、Linux 和 root 不变。加密文件与主机名、`USER` 绑定，改了其中一个需要重新登录。bytedcli 报告本人已授权但登录没存上时，`botmux auth request --provider meego` 返回 `not_saved`（退出码 3）并记一行日志，30 分钟内不自动发新链接；后台轮询发现该终态也会结束自动等待并告知本人，无人值守任务则私下收到不含新链接的说明；本人发送 `/login meego` 可以重新登录。目录里已有钥匙串但锁着的，仍可能写入超时、再次收到链接。
- **无人值守的运行（定时任务、`execution background`、外部触发 `trg_`、工作流事件 `workflow-event:`）**：运行时不发起任何授权。创建定时任务时，任务执行人会私下收到一条授权入口，列出尚未授权的已开启飞书用户身份和 ByteCloud 能力，Meego 不参与创建任务时的预授权（共用 Meego 登录的同意确认见上一条；只读检查，不向平台申请授权。任务执行人就是创建任务那一轮的发起人时，读取该轮已发布的身份：已授权则不提示，明确未授权则请平台发授权卡片（平台来源）或附设备码链接，平台故障或尚未发布则不提示；其他情况只检查本机登录，平台来源的凭据无法只读判断，不在此列）。运行时只取任务执行人已有的凭据；受管命令因凭据缺失被拒绝时以 77 退出，命令未执行，不发链接给 agent、不往群里发任何内容，同时由包装脚本向 botmux 发一次非交互请求（`botmux auth request --provider <bytedcli|lark-cli|meego> --unattended`），botmux 私聊本人一条通知，列出缺失的飞书用户身份和 ByteCloud 授权入口；Meego 仅在实际 Meego 命令被拒绝时加入通知，创建任务、其他能力的拒绝或授权请求都不会启动或附带 Meego 登录。非平台能力使用设备码链接，Meego 使用独立的登录链接；平台来源的能力（绑定且来源不是 `local`）改为请平台给本人发授权卡片，botmux 不检查本机登录；同一任务同一人同一能力的同一链接只发一次（平台卡片以 `platform` 为标记，只请求一次），送达成功后才记录，设备码过期后下一次拒绝会发新链接，凭据恢复后重置；没有触及受管工具的运行不发任何通知。重新授权后任务会再次运行。私聊发不出去时（执行人不在 bot 的可用范围等），通知改为发一张仅本人可见的卡片，位置是任务所在的群；创建任务时的授权入口同样如此。两者都失败时记录日志，agent 看到的拒绝文案说明联系不上这位执行人、需要把 TA 加入本 bot 的可用范围，文案里没有链接。无人值守运行里的 `bytedcli auth login`、`bitscli ... auth login`、`meego login` 同样直接拒绝；只有 `auth login` 和 `meego login` 视为登录命令，`login` 作为其他参数（如 `codebase search login`）照常执行。带 `--session` 或 `--session-method` 的 `bytedcli auth login` 是浏览器会话登录（Meego GoAPI 需要的飞书网页会话），不是 ByteCloud 登录：有人值守时在本人的目录下运行真实命令，会话落在本人名下；无人值守时以 77 拒绝且不运行。这条命令仍要先取到本人的身份，没有 ByteCloud 授权的人会先收到 ByteCloud 授权入口，授权后再重试。
- 平台按以下任一条件签发：发送人就是机器所有者；发送人与机器所有者同属一个团队且已对该团队开启同意；发送人已允许这台机器（按机器同意，绑定在机器当时的所有者上，机器换主即失效，只覆盖卡片上列出的服务，可在平台凭据页撤销）。不满足时返回 `consent_missing`（请求里带 `machineConsent: true` 的新 daemon）或 `not_teammate`（旧 daemon），botmux 原样告知发送人，不退回任何其他身份。
- **绑定会话（`larkToolBinding` 默认开启）里的 `--as user` 同样会用平台凭据。** 自建 bot 应用的可用范围通常只有所有者本人，别人打开该应用的授权链接只会看到「你没有使用权限」，所以对他们来说平台是唯一可用的来源。取法：
  - `auto`：该人已有对本 bot 应用的授权就用它（所有者保留 bot 应用更多的权限）；没有则向平台申请，lark-cli 的用户调用改用平台应用的 app id 执行；机器未绑定平台时与以前一致。
  - `platform`：只用平台凭据，不看对 bot 应用的授权。
  - `local`，或 `triggerUserAuth` 未覆盖 lark-cli：与以前一致，只用对 bot 应用的授权。
  - `--as bot` 始终是本 bot 应用，不受影响；只有 daemon 明确标注为平台签发的用户票，lark-cli 包装器才接受与绑定应用不同的 app id。
  - 这种情况下 `botmux auth request` 请平台向本人发授权卡片（请求里带上缺的权限），不发 bot 应用的设备码链接，返回 `platform_authorization_required` 与不含链接的说明；平台应用缺某个权限时，需要先在平台应用后台开通，再让用户在平台重新授权。
  - 平台应用拿不到某些敏感权限（例如以用户身份读群聊/私聊消息，全员可见的应用通常批不下来）时，数据若在本 bot 能访问的群或文档里，提示会先引导模型对这次**读取**改用 `--as bot`，再考虑补权限；写操作不改用 bot 身份。执行者由模型在命令里显式选择，包装器不会自动换身份重试。

## 多人发言的回合：按调用选择身份（`BOTMUX_AS`）

多人话题里，后来者的消息可能并入正在运行的回合。daemon 为每个回合记录发言人集合（含第一位，每位发言人对应自己最近一条消息的身份材料）。**默认始终是发起本轮的人**（回合主体，回合开始时固定）：后来者并入不会改变默认，新的回合开始后以新回合的发送者为默认。发言人集合只用来校验显式的 `BOTMUX_AS`。

**默认关闭**：`triggerUserAuth.allowSpeakerSwitch`（Dashboard「多人话题里，允许替其他发言人执行单条命令」）为 `true` 时才启用；关闭时 `BOTMUX_AS` 在所有路由上以 `as_unavailable` 拒绝，提示词也不介绍发言人列表。开启跨身份打断隔离（XPI）时消息不会并入同一回合，Dashboard 里该开关不可用（已开启的可以关掉）；设置了「串行输入」的群里每条消息各自成回合，提示词同样不列发言人。开关关闭时的拒绝文案是「该 bot 不允许替其他发言人执行命令」，只让 agent 去掉 `BOTMUX_AS` 重试，不会让它去指定发言人。

**只对已开启能力的受管调用生效**：`--as user` 需要 `lark-user`；bytedcli、codebase、bitscli 需要 `bytecloud`。能力关闭（或没有 `triggerUserAuth`、`enabled: false`）时和上游一致：沿用回合的原主体，`BOTMUX_AS` 一律拒绝。仅开 `meego` 时 `bytedcli meego` 同样沿用回合主体。

- 要以本轮另一位发言人的身份做某一条命令，只在那一条命令前加 `BOTMUX_AS=<open_id> <命令>`（例如 `BOTMUX_AS=ou_x bytedcli codebase mr create ...`），只对这一次调用生效。daemon 只接受当前回合发言人集合里的 open_id，凭据按与发言人相同的方式（平台或本机）解析。
- 被选中的发言人缺凭据时，授权入口只私发给该发言人；后续的 `botmux auth request` / `botmux auth wait` 要带同一个 `BOTMUX_AS`，拒绝文案和提示词都会这样说明。
- 指定了发言人但该发言人那一轮的身份材料已不存在时，和不指定时一样返回 `identity_material_unavailable`（404）。
- 会话不会重启或拆分，其他调用不受影响。凭证提示块在多人发言时列出发言人姓名与 open_id。

`BOTMUX_AS` 指定了不在发言人集合里的人时原因为 `as_not_speaker`；能力关闭、无人值守或后台任务等没有可指定发言人的情形为 `as_unavailable`。以下情形无法按人选择，带 `BOTMUX_AS` 的调用以退出码 77 和一行原因拒绝：无人值守回合（没有发言人）、后台 `background:` 任务、委托（dispatch）回合、带 `--profile <其他应用>` 的 lark-cli 调用（用该 profile 自己的登录）、原生执行的调用（`lark-user` 关闭时的 `lark-cli --as user`，原生的 bytedcli / Meego），没有包装脚本的工具（能力关闭时它们不受管，看不到 `BOTMUX_AS`，也不会按它换身份），以及按单快照模式运行的会话（文件式包装脚本不逐次向 daemon 取身份，这类会话的提示词也不介绍 `BOTMUX_AS`）。

## 使用

```sh
# 默认使用当前机器人的应用身份
lark-cli docs +fetch --doc <文档链接>

# 需要个人资源或 bot 无权时，以当前用户身份调用
lark-cli docs +fetch --doc <文档链接> --as user
```

`--as bot` 固定使用本 bot 应用。`--as user` 改变执行者：通常仍是本 bot 应用，若该用户只有中心化平台授权（见上节），则以平台应用执行。尚未授权时，可以在当前会话发 `/login`，或由 agent 按操作申请权限：

```sh
botmux auth request --scope "docx:document:readonly" --json
botmux auth wait --request-id <返回的请求ID> --json
```

授权链接（设备码、OAuth 授权页）只发给发起人本人：谁打开谁确认，身份就授给谁。所以在群聊（含话题群）里，`/login` 的授权链接、`botmux auth request` 生成的链接都由 botmux 私聊发给本轮发起人，群里只回一句「已私聊你授权链接」，`auth request` 的结果里也不含 `authUrl`（返回 `delivery: "dm"`）；私聊发不出去时提示对方先私聊机器人发 `/login`，链接不会出现在群里。群聊里命令被拒时，拒绝文案也不再附设备码链接，而是提示发 `/login`。只有和发起人的单聊会直接回复链接。

如果 `/login` 授权卡里有「粘贴回调链接」输入框，且浏览器授权后停在打不开的 `127.0.0.1` 页面，请复制地址栏里的完整链接，粘贴到原授权卡并点击「提交回调链接」。输入框最多接受 1000 个字符。请勿截断链接或将它发到群里。

<img src="assets/oauth-loopback-card.png" width="420" alt="本机回调模式下的飞书授权卡示意图，底部为回调链接输入框和提交按钮">

显式申请的用户态权限名也会与当前机器人配置的 `extraScopesFile` 用户权限清单核对。清单只用于校验名称，实际授权取决于所选应用已发布的权限和用户的应用可用范围。

bot 读取失败后，agent 可根据任务与错误尝试 user。包装器不会自动重放业务命令；写入超时或部分成功时，应先确认结果，避免重复创建或发送。

## 范围与生命周期

- 默认开启（未配置或显式开启）。已接入的会话恢复或重启时重新评估配置。
- 当关闭该配置并重启（`/restart`）或恢复时，自动清理会话目录下的 `lark-tool-binding.json`、`lark-config/` 及托管包装脚本 `binDir/lark-cli`，且不会误伤 `triggerUserAuth` 包装脚本（如 `bytedcli` 或 trigger-user `lark-cli`）或其它文件。
- 绑定入口与 `triggerUserAuth` 包装脚本共用同一个 `binDir`，绑定会话不论是否开启按触发人鉴权都会把它放到 PATH 最前面。因此 `triggerUserAuth` 关闭（或不再覆盖某个工具）时，该工具的 trigger-user 包装脚本必须移除，否则它会继续拦截调用，而 daemon 已不再发布身份，每次调用都被拒绝：worker 每次 spawn 时按当时的配置移除，只移除带 trigger-user 包装脚本标记的文件。与 `triggerUserAuth` 的「下个会话生效」一致，关闭或重新开启都只对之后 spawn 的 worker 生效（新会话、`/restart`、daemon 重启）；运行中的 worker 保持它启动时的包装，不在运行中删除，避免运行中再打开时包装已经不在、工具静默以本机登录态执行。
- 远端后端、adopt、外部 app-server、普通 workflow 和无飞书通道的会话不使用应用绑定。daemon 启动的 v3 ephemeral 节点是下述唯一例外。
- daemon 启动的 v3 ephemeral attempt 在 Bot 未显式关闭 `larkToolBinding` 且非 `apiOnly` 时安装同一受管入口。它的合成 sessionId 只进入 daemon 内存中的 attempt 专用身份注册表，不进入聊天 sessionStore；结束、取消或 worker 退出时注销并清理会话身份目录。`--as user` 只认 run 创建时认证冻结的 `chatBinding.ownerOpenId`，工作流来源不明或没有合法发起人时 fail-closed，不因 `larkUserOwnerFallback` 借用主人或宿主机身份；未授权或缺 scope 时，由原飞书会话中的发起人 `/login` 后重试该节点。
- Linux 本机受管会话的 user 调用须通过当前执行的进程证明，覆盖标准 PTY/Tmux、daemon 注册的 v3 ephemeral attempt 与托管 RPC（如 Codex）。macOS 保留应用绑定和当前用户解析，不提供旧后台进程跨轮隔离保证。
- Bot 开启 `sessionKeyProof`（默认关闭，`/config set sessionKeyProof on`，即时生效）后，内核追溯不到会话进程的调用（nohup/setsid 后台任务、被改挂父进程的 Codex 子线程、进程扫描超时）凭本会话绑定文件里的访问密钥，按会话主体取 `lark-cli --as user`、`bytedcli`/codebase/git 凭据和 git 提交作者。同一 UID 的进程都能读取或替换任一会话的绑定文件，所以开启后同 UID 即同一信任域：任一会话里的进程都能以另一会话的当前主体取凭据。密钥随会话存活，跨 worker 代次和主体更换沿用，取到的始终是请求当时的会话主体；只有在途请求遇到代次变化时会被拒绝。`BOTMUX_AS` 指定他人仍须通过当前回合的进程证明，精确定时回合的 actor 查询也不接受密钥。

## 实现

新会话启动时生成自己的工具入口和配置，记录当前 App ID、品牌与真实 lark-cli 路径。botmux 用已有执行权威确定当前请求者，并查询该用户在同一应用下的授权。会话入口的访问密钥绑定应用；Linux user 调用同时复用 `execution current` 的 socket 进程血缘检查，并在异步取得 token 后复核 turn、attempt 和 worker generation 等执行状态。旧轮后台进程及其新建子进程无法取得新轮用户凭证；开启 `sessionKeyProof` 的 bot 例外，持有会话密钥的进程按上文以会话主体取凭据。机器触发的执行可在没有真人 actor 时使用该轮明确许可的工具委托身份。

工具启动前清除继承的旧应用/用户凭证变量，再注入本次 App ID、品牌及 bot 或 user 凭证。用户 token 不得跨应用使用；有发起人但无法核验的回合不会借用 owner 或机器默认账户，只有确认没有发起人的回合才按 `larkUserOwnerFallback` 使用 owner 自己的授权（见上文）。CLI 原有 stdout、stderr、退出码和工作目录保持。

bot 调用从当前应用的 SDK 获取 tenant access token，复用其缓存和到期刷新，再通过 `LARKSUITE_CLI_TENANT_ACCESS_TOKEN` 交给工具；不向工具传递 App Secret，也不在会话启动时固定 token。凭证获取失败时拒绝执行。

平台托管的机器人执行 bot 调用时，包装器在本次调用内起两个只监听 `127.0.0.1` 的本机端口（一个给 lark-cli 的 CONNECT 代理，一个内部 TLS 端点），请求经 daemon 转给托管通道，调用结束即关闭。默认用随机端口；会话外层套了按端口放行本机连接的沙箱（如自定义 macOS `sandbox-exec` 配置）时，可在 bot 的 `env` 配置或会话启动环境里设 `BOTMUX_LARK_TOOL_PROXY_PORTS=30000-30019` 这样的端口段（避开系统自动分配的临时端口区间，也不要分给别的服务：macOS 上别的服务监听 `0.0.0.0` 的同号端口时不会被识别为占用），两个端口都从段内按顺序取第一个空闲的，再在沙箱里只放行这一段。每次调用占两个端口，段的大小按「同时跑的 lark-cli 调用数 × 2」留；段内没有空闲端口时报 `lark_tool_hosted_proxy_ports_exhausted`，格式不对时调用前直接报错，不会退回随机端口。bot `env`、全局 `sessionEnv` 与 Dashboard 会话环境变量走同一条 per-pane 传递链，默认 tmux 后端也会送达；写入 `~/.botmux/.env` 的机器级值在会话内触发的 restart 中也会重新读取。`envPolicy.mode=strict` 时 bot/global 配置层照常生效，只放在 daemon 进程环境里的值则须把这一精确键名加入该 bot 的 `envPolicy.inherit`。

工具路径按合并后的 bot `env.PATH` 解析。参数取值类型和 `--as` 支持情况取自该 lark-cli 二进制的本地 `--help`，包括快捷命令和原生 API 命令；无法识别的参数在执行前报错，不能靠猜测删除业务参数。若显式指定 `--profile <profile>` 且 profile 不等于当前 Bot 的 App ID，则直接透传宿主原生环境和对应 profile 执行（使用宿主环境，不受当前 bot 凭证及按触发人鉴权约束）；若等于当前 Bot 的 App ID，则归一化为托管 Bot 身份。`event list/schema`、`doctor --offline` 等本地命令不取凭证，也不追加 `--as`。

绑定入口、配置和 shell 启动路径使用真实目录路径。Linux 文件沙箱同时保留会话入口和 bot PATH，直接执行、sh、bash 以及通过符号链接配置的数据根使用同一绑定。

已有 signed dispatch 验证通过的跨机器人任务保留其原请求者：新入口按原 turn 使用已验证的目标应用用户和工具许可，再查询目标应用自己的用户授权。缺少用户授权时，目标 Agent 可用 `botmux auth request --scope "<本次所需权限>" --json` 为原请求者申请目标应用的授权，并在任务话题将链接提供给该真人；授权后用 `auth wait` 确认，再以 `--as user` 重试原操作。不会把来源应用的 token 用于目标应用，也不要求派发机器人授权。目标访问/工具许可被拒、授权失败或撤销时沿原任务回报阻塞；后续普通消息不继承该委派。授权等待期间切换到另一位真人时，原请求不能用于该人的回合。

该功能解决标准新会话默认身份不明确的问题。文件沙箱、既有访问控制和独立 MCP 的凭证规则仍按原有机制运行。

## 验证

覆盖新/旧会话分流、同应用 bot/user、Feishu/Lark 品牌、缺少授权、参数冲突、macOS 无进程校验依赖、真实 runner 与 worker、登录 shell 和编译态入口。真实资源访问仍取决于应用 scope、用户授权及资源共享权限。

## Bot 创建文档并转交

`larkBotDocumentDelivery` 默认关闭。仅当 ByteCloud 为「机器读取、发起人写入」混合模式、`lark-user` 未启用且应用绑定开启时生效。Dashboard「Bot 默认设置」可保存该选择；切换模式或能力后选择休眠，再满足条件时恢复。CLI 可查询本会话的实际策略：

```json
{"mode":"bot","policyOnly":true}
```

绑定的 `lark-tool-identity` 响应包含 `documentDelivery`。查询已有文档时增加 `documentId`，`documentIdentity` 只有对宿主登记的同一 Bot 产物及其已登记素材，并且本轮核验的归属对象与原交付对象一致时才返回 `bot`；其他请求者返回 `user`，保留原用户身份访问流程。直接请求不属于本轮归属对象的受管素材 Bot 凭据会拒绝。已有共享报告不会仅因开关开启就改用 Bot。

开启后，受管 `lark-cli docs +create` 由宿主执行，随后转交 owner，并保留 Bot 的编辑权限（`remove_old_owner=false`、`old_owner_perm=edit`）。归属对象来自 daemon 认证的本轮真人、已验证的任务委托或定时任务执行人。明确由 Bot 发起且没有委托真人、或真正无人发起的运行，转交本机 lark-cli 当前登录用户。无法核验已知真人时直接拒绝，不改用机器或 Bot 主人。机器账号先用自己的 UAT 调用 `user_info`，核对来源登录的 open_id；跨应用使用经核验邮箱映射到目标应用，再用该邮箱转交。来源应用的 open_id 不会复制到目标应用。

宿主使用固定 native lark-cli 和独立临时配置；配置不含个人登录、App Secret 或刷新票，避免 CLI 自动给机器登录用户添加权限。`--content` / `--reference-map` 的 `@file` 和 stdin 在调用端读为有界内容，再传入宿主；媒体插入、上传和封面更新使用有界文件字节。正文中的本地资源路径或需由宿主下载的图片 URL 会明确拒绝，可改用 `docs +media-insert`。创建与回读 JSON 保持 native 格式，额外添加 `document_delivery`。

宿主在任何外部创建前，先将请求、内容摘要、会话、身份回合和原归属对象写入私有 `lark-document-delivery-v1` journal。同一身份回合的相同规范化请求只创建一次；创建输出不明时保留 reservation，不自动重建。创建成功后先保存原 `document_id`，再转交并核验真实 owner 及 Bot 编辑权限。创建记录与修改 reservation 有明确类别；修改只关联原创建记录，未知修改结果不会遮住文档和素材的创建证明。`transfer_pending`、`policy_changed`、`timed_out`、`journal_persist_failed` 或 native 失败时，CLI 以 77 退出，并保留已知文档 ID。**跨重启或后续回合恢复转交时，使用原 ID 执行 `docs +fetch --doc <原ID> --as bot`，不要再次执行 `+create`。** 宿主会先恢复原文档的待完成转交，再回读；新回合明确请求新建文档时才创建新产物。

已登记文档的 `+fetch`、`+update` 与媒体操作保留原文档 ID，并使用 Bot。新增画板和素材仅从宿主执行的 native 返回值登记，调用端提交的任意 token 或 reference map 不构成创建证明。原归属对象可在同一 Bot 的后续会话继续回读与修改；宿主再次核验当前请求者与原归属对象一致。未登记文档沿用原身份流程。已登记画板及媒体的受支持查询、更新和导出固定使用 Bot；无法安全归类的操作与跨应用 `--profile` 创建会明确拒绝。

当前宿主交付要求 Linux 的当前进程、回合与 worker 证明；其他平台在该开关生效时拒绝受管创建，开关关闭的既有行为不受影响。执行、身份查询、转交和核验之间的每个等待点都会复查配置、会话状态、原发起人及任务授权；请求预算到期时，实际等待会结束并返回已知原文档 ID，而不只设置 abort 标记。旧 SDK 请求即使随后返回，也不能继续发起转交、追加 API 调用或覆盖新的交付状态；人工暂停或配置修改不会将原文档转交给后来者。文档 native 执行上限 90 秒，宿主整条请求上限 150 秒，客户端及保护代理留有额外完成时间；个人凭据请求仍用既有超时。

journal 是强制宿主私有路径，即使配置更深的 `sandboxPaths` 也不能授予 CLI 读写权限。普通沙箱预建的、同 UID 拥有且为空的物理目录，可在目录 FD 核验后收紧为私有权限再启用；非空目录、符号链接、UID 不符、无法收紧或核验期间被替换的目录不接管。旧的暖沙箱在升级后会冷启动一次，应用新路径屏蔽。此流程仍需要 Bot 的文档创建、素材写入、文档元数据、权限查询和 owner 转交权限，以及目标归属对象在应用内可见；权限不足时保留原产物并报告待恢复状态。


宿主已经获得创建结果、但 journal 无法写入时，会返回完整 native 结果、已知 ID 和 `journal_persist_failed`，不转交、不重建。宿主只在进程内保留自己执行产生的创建 receipt（最多 32 条、合计 32 MiB），并绑定原有 durable creating reservation、内容摘要、身份回合和原归属对象；该 receipt 不是调用端可提交的证明。文件系统恢复后，同一 daemon 会先将 receipt 持久化，再恢复转交。若 receipt 在持久化前因容量上限被逐出或 daemon 重启而丢失，原 reservation 仍为 unknown，无法自动恢复转交；返回给调用方的已知 ID 继续可用于检查产物，但不能用它补登记创建证明或盲目重建。

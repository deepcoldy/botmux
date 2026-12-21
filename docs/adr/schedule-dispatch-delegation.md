# 跨机器人 Schedule 委托

状态：Implemented

## 决定

跨机器人创建定时任务使用独立的 `schedule:create` capability，不恢复 session owner 或环境变量 fallback。来源 daemon 仅在当前回合由真人管理员直接触发、宿主 `scheduleDelegation.createEnabled` 已开启，且 dispatch 显式请求该能力或命中受管来源 Bot 默认策略时签发 v2 委托。

目标 daemon 将精确消息绑定的 v2 委托兑换为当前目标 dispatch turn 的创建权。首版严格单跳；同一 live turn 可以创建多个不同任务，turn 结束即失效，不使用固定墙钟 TTL。仅允许目标 Bot 在原群顶层或当前 dispatch 话题执行，不支持多群、`new-topic`、`follow-active` 或继续转委托。真实 current actor 仍是发消息的 Bot，不冒充原真人。

宿主可显式允许 delegated task 在未来运行时使用粗粒度 `bytedcli` scope。该 scope 只有在来源 dispatch 同时携带即时 `bytedcli` 委托、来源/目标宿主策略都允许、且目标处于完整受管模式或显式完整原生模式时才能落盘。每次触发重新解析控制者身份并检查管理员与群成员资格；受管模式按精确 scheduled turn 发布获准的个人凭据，原生模式沿用宿主登录，不取委托人的凭据。

## 持久边界

`schedule-authority.sqlite` 是 task 定义、控制主体、grant 消费、启停/完成状态和 run claim 的权威源；每个目标 app 首次升级时只登记当时已有的任务清单一次。`schedules.json` 只作 UI/兼容投影：修改 `enabled` / `nextRunAt` / repeat、删除标记、复制或换 task id 都不会取得执行权。删除任务在权威库留下 tombstone，不能靠恢复旧 JSON 复活。

委托 grant 的 canonical request 与任务在同一个 SQLite 事务中提交。任务 id 由 grant + canonical request 确定性派生：提交前回合或 generation 变化即拒绝；提交后响应丢失时，同请求返回原 task id；同一 live turn 的不同 canonical request 创建不同任务。未提交的事务不会被 scheduler 看见。

## 身份与撤权

控制主体与运行身份分离。v1 只支持即时 `lark-cli/bytedcli`；v2 的 `schedule:create` 不从 inherited authority 签发。持久 `runScopes` 只支持显式配置的 `bytedcli`；未配置时为空。受管模式的普通 delegated scheduled turn 无论是否授予该 scope，都不成为真人 current actor，且 `lark-cli` 始终不随任务持久化。原生模式可以独立公开已重新核验的控制人 Actor，仅用于控制主体证明，不表示新的真人指令或工具平台账号。受管模式唯一例外是下文的限域 one-shot child：它只在精确回合发布已重新验证的父控制者作为 tool actor 和 current actor，task 仍保持 ownerless，不获得 workflow/schedule mutation authority。

受管模式通过完整 `triggerUserAuth` wrapper 的精确 turn 绑定拒绝陈旧身份；显式关闭全部个人能力和 Lark 应用绑定的原生模式则沿用宿主全局 CLI，不签发委托人的个人凭据，也不把 `runScopes` 当作宿主账号的逐命令隔离。原生 scheduled turn 仅发布已重新核验的控制人用于 Actor/操作权限证明，不恢复 task owner 或授予其它任务操作权。每次进入 worker 前重新检查：

- host `scheduleDelegation.runEnabled` 未关闭；
- 控制者仍是目标 Bot 管理员；
- union_id 仍能解析为记录中的目标-app open_id；
- 控制者仍是目标群成员；
- 持久 runScopes 仍受当前版本支持。

查询失败一律拒绝；受管配置缺少能力、凭据或当前人时不自动降级到机器或 session owner。撤权保证在下一次 admission/恢复/身份注入前生效，不承诺中止已经发出的外部命令。

## 管理动作

`schedule:create` 的跨 Bot 能力仍只允许初始 dispatch turn 执行 `add`。独立的 `childOneShotEnabled` 例外允许真人直接创建或迁移的 direct/legacy task 在自己的已认证 scheduled turn 创建限域 one-shot：同 Bot、同群、当前话题、精确工作目录，默认 24 小时内且每轮 1 个。父控制人每次创建前重新校验为目标 Bot 管理员和群成员；子任务作为 ownerless delegated authority 落盘，只在触发的精确回合把这个已验证控制人发布为 `lark-cli` / `bytedcli` tool actor 和 `botmux actor current` 执行人。这个例外仍保持 `runScopes=[]`、`selfManage=false`，不接受调用方指定 owner；因为 task 没有 owner，它不能取得 workflow/schedule mutation authority，其 parent kind 也已是 delegated，不能继续创建后继任务。grant 绑定 parent task、精确 scheduled turn 和 canonical request；同请求重放幂等，删除不返还额度。`runEnabled=false` 同时阻止创建和执行这类子任务。普通跨 Bot delegated task 继续匿名运行。

真人当前回合创建的 direct task 天然携带同 Bot、同群的控制者记录；它自己的 scheduled turn 可用 `schedule pause self` / `schedule remove self` 管理当前 task。跨 Bot delegated task 仍必须由宿主额外启用固定的 self-management 能力。各类 self-management 都只允许 pause/remove（until-done 任务另有 done）当前精确 task，不能管理其他 task，也不能 update prompt/目标、resume 或 force-run；除上述显式 one-shot 例外外不能创建后继任务。每次执行仍重新校验控制者是目标 Bot 管理员和目标群成员。不记录控制者的 direct task（结构条件：两个控制者字段都未记录；例如宿主终端经 daemon HMAC 创建——宿主管理员就是创建者，没有会失效的真人授权）的 scheduled turn 同样可以 pause/remove/done 当前精确 task，跳过这项真人复核；只要记录了任一控制者字段（含空字符串），就照常复核，缺一半按失败处理。其他管理动作继续通过独立 daemon route 验证当前真人管理员；delegated task 的 canonical update 仍拒绝，等待后续显式 rebind 协议。

需要“发送最终结果并结束任务”时使用单个 `botmux send --response-kind final --schedule-remove-self`。CLI 只能从当前受认证的 `schedule:<taskId>:<runId>` 推导 task ID，不接受调用方指定；final 投递成功并写入幂等账本后，通过 owning daemon 删除该精确 task，再推进长驻 CLI 的排队 turn。删除失败不得创建或改写另一条 final，结果以结构化 `scheduleSelfCleanup` 返回；原样重试同一命令会复用已投递的 final，只补做自删，已撤销的精确 task 视为幂等成功。

## 兼容与信任假设

- v1 委托永远没有 schedule 权限。
- 显式请求发送给旧 daemon 时必须明确失败，不能静默创建 ownerless task。
- 所有 CLI 写操作都必须经所属 Bot daemon 提交到权威库；daemon 或权威库不可用时明确失败，不回退为只写 `schedules.json`。
- 首次升级迁移是一次性的宿主信任边界，后续未知 JSON 行不会被识别为 legacy。
- 早期 authority schema 的 `UNIQUE(grant_id)` 在启动时通过 `BEGIN IMMEDIATE` table rebuild 原子迁移为 `UNIQUE(grant_id, request_hash)`；迁移保留完整任务行与 `(app_id, task_id)` 主键，历史库升级后同一 turn 才能安全创建多个任务。
- 非沙箱测试只证明受管入口遵守协议。本设计不抵御与 daemon 同 UID、可任意读取或改写宿主密钥和 SQLite 权威库的进程；那属于操作系统隔离边界。
- `scheduleDelegation.defaultOnDispatchFromBotAppIds` 可让指定来源 orchestrator 的每次受管 dispatch 默认请求该能力；`--no-delegate schedule:create` 可对单次派发降权。
- v2 capability 没有独立的墙钟 TTL：它的寿命严格等于目标 Bot 的同一个 live dispatch turn。新 turn、worker generation 变化或来源记录不再匹配都会拒绝兑换；很长的 turn 会在其整个生命周期内保留创建权。
- 一个 turn 可以创建多个不同任务，但最多为 `scheduleDelegation.maxTasksPerTurn`（默认 64，宿主可在 1–1024 间配置）。相同 canonical request 返回同一任务回执且不重复计数，超过上限明确拒绝。
- `scheduleDelegation.runScopes: ["bytedcli"]` 与 `selfManageEnabled: true` 都是显式 opt-in；关闭或收窄后，后续 trigger/self-management 立即 fail closed。旧 v2 记录缺少这些字段时按空 scope、不可自管理解释。

## 显式机器人服务授权（可选）

上述真人直接签发路径保持不变。需要“触发机器人 → 主控 → 阶段机器人”及 report
续跑时，可以由管理员在共享宿主配置 `scheduleDelegation.botGrants`。这是一项独立的
服务授权，不是继承或伪造真人 current actor；普通 chatGrant 仍只授对话权。

```json
{
  "scheduleDelegation": {
    "createEnabled": true,
    "selfManageEnabled": true,
    "botGrants": [{
      "id": "team-polling",
      "sourceAppId": "cli_controller",
      "targetAppIds": ["cli_generation", "cli_risk", "cli_decision", "cli_release"],
      "chatIds": ["oc_team"],
      "controllerUnionId": "on_accountable_admin"
    }]
  }
}
```

- 配置入口是 Dashboard「全局设置 → 实验性配置」：「跨 Bot 委托创建定时任务」
  （`createEnabled`）、「委托任务自管理」（`selfManageEnabled`）两个开关和「机器人调度
  授权」列表（`botGrants`）。三项默认关闭/为空；保存成默认值时从 config.json 删除对应
  键，scheduleDelegation 的其它键原样保留。手改 config.json 与 Dashboard 用同一套字段
  校验；Dashboard 另外拒绝重复 id 和重叠授权（同一来源、共享群和目标的两条授权会让
  匹配因歧义失效）。授权列表整表写入时带上编辑所基于的列表，与磁盘不一致（其它页面或手改
  config.json 已改过）就拒绝并重新读取，旧页面不会把已撤销的授权写回去。`botmux setup`
  与 CLI 不提供这组配置。
- 配置中的 app、群和 union_id 均须替换为已核验的真实身份；不使用跨应用复制的
  open_id。控制管理员仍须在来源、目标应用有管理权限，并满足目标群成员检查。
- `--bot-app` 受管派单命中唯一授权时自动签发，无需每次添加 `--delegate`；
  `--no-delegate schedule:create` 仍可单次禁用。只允许配置的来源、全部目标和群；
  重叠授权、无效字段及重复 id 不会产生可用授权。
- 来源仍必须是宿主认证的 live turn，并遵守输出位置、协作准入及实际消息签名绑定。
  不要求该 turn 是人发起；主控的外部事件、机器人派单或 report 轮次均可命中。
  管理员授予的是来源机器人本身的调度能力，所以其可接受输入的对话/触发策略也应配置妥当。
- 来源 Bot 管理员本人驱动的轮次（当前轮次，或重启后从回复登记恢复的轮次）不使用服务
  授权：签名身份、即时工具委派和 schedule:create 规则与未配置 grant 时完全一致。普通
  派单与 `--no-delegate schedule:create` 不带 schedule:create；`--delegate schedule:create`
  走管理员本人的 v2 委托，capability 不带 `botGrantId`。
- 派单必须**在已授权的群里发出、发往已授权的群**：来源会话所在的群和派单的目标群都要在
  `chatIds` 里。在私聊或其它群里驱动来源 Bot、再用 `--chat-id` 指向已授权的群，拿不到服务授权。
- 匹配维度只有来源 app、全部目标 app 和群，不看是谁驱动了来源轮次。因此在已授权的群里，
  任何能和来源 Bot 对话、但不是其管理员的真人，派单也会拿到服务授权：签名身份换成
  `controllerUnionId` 对应的管理员，不带个人工具凭据，并默认请求 schedule:create，任务
  控制人落成该管理员。这个人自己的即时工具委派在这次派单里不会带上；需要时单次加
  `--no-delegate schedule:create`，派单按其本人身份和工具委派签发。配置 grant 前应确认
  该群里哪些人能驱动来源 Bot。
- 同理，bot 轮次如果带着上游真人的即时工具委派（继承链），命中授权时这份委派也会被服务授权
  替换；要保留就同样加 `--no-delegate schedule:create`。开启授权前应确认经过该来源 Bot 的
  既有派单是否依赖继承来的工具身份。
- 每次使用服务授权都会记一条 `[schedule-delegation:audit]` 日志，包含 grant id、实际
  驱动轮次的来源类型与 open_id，以及签名身份（sponsor），可据此回溯任务的真实触发者。
- 新能力不传递控制管理员的即时工具身份，`tools` 与持久 `runScopes` 均为空。
  它只解决 BotMux 调度；需要个人 API 凭据的查询仍按原工具身份策略单独授权，
  不会自动获得审批、合并或生产部署权限。
- 每次目标兑换、定时 admission 和自管理重新检查当前 grant，并在身份查询等网络等待之后、
  真正提交或执行之前再查一次，等待期间撤权同样生效。删除 grant、修改其
  来源/目标/群/控制管理员，或关闭 createEnabled，会撤销该服务授权后续准入；
  runEnabled=false 仍是所有委托任务的执行急停开关。已发出的外部调用不承诺中止。
- 权威任务记录的 grant_id 保存 `bot-policy` 来源和策略标识。后续派单使用主控自己
  当前的配置重新签发，不把上游 capability 当作可无限转授的凭证。
- 开启 selfManageEnabled 后，服务授权任务可在自己的定时轮次中 pause/remove；
  同一目标机器人还可在原群、原话题后续的 **bot 轮次**（由机器人消息触发，如主控再次
  派单）中 pause/remove 自己的此类任务，包括已暂停任务。「原话题」按创建时记录任务话题的
  同一算法取当前轮次所在的话题（chat-scope 会话不拿会话首条消息代替）。同一话题里的真人不因此
  放权：Bot 管理员照常经当前真人管理员路径管理，其他人返回 403。跨话题、旧任务、
  update/resume/run 均不因此放权。daemon 重启后恢复、拿不到实时调用方的 bot 轮次暂时不能
  收尾（拒绝而非放行），下一个 bot 轮次即可。
- 每次派单各自签发、各自去重：主控在不同轮次里下发同样的轮询请求，目标会各建一条任务。
  主控需要自己避免重复创建（例如先 `botmux schedule list`）；跨派单的幂等留作后续。
- 已有 direct/legacy/旧 delegated 任务不自动升级，旧任务清理仍按其原授权处理。

配置仅属于同一宿主信任域；跨部署不共享签名存储时不适用。PR 不修改实际团队授权
或重启服务。上线时应先在隔离测试群验证机器人触发、report 后再次派单、精确清理和撤权。

## 机器人回合自跟进（`botTurnFollowUpGrants`，可选）

v2 capability 只存在于携带它的那一个 dispatch 回合；由普通 bot 消息打开的回合（`botmux send --mention`
派单、中转方回报、Review 结论回传）什么都不带，目标 Bot 连「到点叫醒自己」都做不到。botGrants 也覆盖不到：
它只经由 `botmux dispatch` 签发，且群必须预先枚举。这里补一项独立的宿主服务授权，不改变上面任何路径：

- **匹配**：宿主在 `scheduleDelegation.botTurnFollowUpGrants` 登记 `{ id, appIds, controllerUnionId }`。
  只对已认证的 live 回合、且打开它的是 bot 消息（`senderType === 'bot'`、无 `source`、非 listener 观察、
  同 app 视角）时考虑；真人、定时轮、恢复续跑、sender 类型未知都不匹配。同一 Bot 出现在两条授权里视为
  歧义、两条都不生效。回合本身携带 v2 capability 时仍走原委托路径。独立于 `createEnabled`，
  `runEnabled=false` 同时停止创建与执行。
- **范围**：只能叫醒同一个 Bot，落在当前群的当前话题或群顶层，工作目录与会话完全一致；只接受未来的
  `once`，默认 24 小时内、每轮 1 个（上限 7 天 / 16 个）。不支持 new-topic、follow-active、日历、
  until-done、notify、本地或个人投递。
- **身份**：任务作为 ownerless delegated authority 落盘，`runScopes=[]`、`selfManage=false`，执行时匿名，
  不发布任何人的工具身份；它自己的定时轮因父任务是 delegated 而不能再建子任务。只在受管模式（完整
  `triggerUserAuth` 隔离）下开放：原生模式会把 delegated 任务的控制人发布为执行时的 current actor，
  这对一个由 bot 请求的任务是身份放大，所以创建时拒绝原生模式，执行前（`resolveNativeScheduledControlActor`）
  对 `bot-turn:` 记录也拒绝，覆盖创建后切到原生模式的情况。`controllerUnionId`
  只是撤权锚点：创建时解析为目标 app 的 open_id 并检查管理员与群成员资格，身份查询之后、提交之前用最新
  配置再判一次；每次执行前经 `assertScheduleBotGrantActive` 复核同一授权仍覆盖该 Bot 且控制人未变，
  再走与其它委托任务相同的控制人复核。
- **与「不恢复 session owner」的关系**：控制人来自宿主显式登记，而不是会话 owner、继承委托或请求体；
  bot 回合也不因此成为真人 current actor。它给 bot 的只是「稍后在原处再被唤醒一次」，这本来就是触发它的
  那条消息能做到的事；没有新增凭据、范围或可转授的能力。
- 授权记录的 grant_id 为 `bot-turn:<grantId>:<sessionId>:<turnId>`，权威库按 grant_id 计数即为每轮额度，
  同轮相同请求幂等重放。每次成功创建记一条 `[schedule-delegation:audit] bot-turn follow-up` 日志，
  包含授权 id、实际触发回合的 bot open_id 与控制人。
- 已知边界：
  - 只认「发送者是 bot」，不区分是哪个 bot；任务只能在原处唤醒同一个 Bot，发送方再发一条消息也能做到同样的事。
  - 跟进自己的定时轮不能再建任务，但它发出的消息可以打开另一个也被登记的 Bot 的回合，两边可以互相续一条
    线性慢链（每跳一个、一次性、受时间窗限制，但没有总次数上限）；bot 循环熔断按 30 分钟窗口计数，挡不住
    慢链。现有 botGrants 允许 report 回合建重复任务，持久性强于此。需要硬上限时再加账本。
  - 回滚到不认识 `bot-turn:` 前缀的版本后，已落盘的跟进不再受授权约束（仍复核控制人）；回滚前应先删除这类
    任务，或等它们到点（最长 7 天）。
  - daemon 重启后拿不到实时调用方的 bot 回合不能创建（拒绝而非放行）。

## 对话用户自建定时任务（`scheduleCreateByTalkers`）

默认情况下，会话内 `botmux schedule add` 的 direct 路径只认本 Bot 管理员
（`getDashboardAdminOpenIds`），其余真人返回 `schedule_delegation_operator_denied`。
面向全公司的业务 Bot（p2pOpen / defaultOncall，普通同事只有 talk 权限）里，这让管理员成为
「帮我每天 9 点发个汇总」类需求的瓶颈，而把人加进 allowedUsers 又会连带给出全部 canOperate。

Bot 级开关 `scheduleCreateByTalkers`（Dashboard「授权与额度」同步；默认关）开启后，
`directHuman` 且非管理员、但通过 `evaluateTalk` 的调用方也可以创建定时任务，边界如下
（实现见 `core/schedule-talker.ts`）：

- **任务归发起人本人**：`owner = { openId, unionId }` 即发起人，authority 记录为 `direct`，
  `runScopes=[]`、`selfManage=false`，task 带 `ownerAccess: 'talk'` 标记（只从宿主 authority
  记录读取，不信 CLI 可写的 schedules.json 投影）。
- **只能投到当前会话**：`task.chatId === ds.chatId`，`executionPosition` 只允许 `top-level`
  或当前话题（`rootMessageId` 必须等于本轮话题根）；不接受 `new-topic`、`follow-active`、
  `topicTitle`、`deliver=local`、多群、until-done、notify。工作目录边界沿用
  `capabilityScheduleWorkingDir`。
- **配额**：每轮最多 1 个（复用 `directTurn.maxTasksPerTurn`，删除不退额度）；每人每 Bot
  最多 `scheduleTalkerMaxTasks`（1–100，缺省 5）个存活（active/paused）任务。每人配额由
  `createDirect` 在同一个 `BEGIN IMMEDIATE` 事务内最终判定；相同 id + canonical input 的
  replay 先于配额计数返回，因此响应丢失后的重试不会被自己刚创建的任务挡住。
- **群内创建人身份**：宿主从当前真人消息取得同一发送人的两种 ID。回复记录只有
  `open_id` 时，优先按本轮原始消息查发送人，不能用话题根或引用消息代替。
  同 Bot、原群、单一目标且有创建轮次的 direct 任务使用宿主记录的身份绑定，
  每次按该应用的 `open_id` 实时检查群成员资格，无需通讯录可见范围。
  本地身份记录冲突时拒绝。私聊、缺少创建依据或目标改变时仍要求通讯录反查。
- **到点复核（fail-closed）**：每次执行进入队列前、以及等待 precondition/admission 后实际派发前，
  都重新检查：开关仍开、authority 控制人与 task owner 一致且无 claim、创建人身份符合上述规则、
  本人仍可在目标群 `canTalk`、群聊时仍是群成员。第二道复核不依赖
  `triggerUserAuth` 是否开启；异步身份/成员查询结束后还会重读开关并复查 talk，凭据发布完成后
  再复核一次。任一不满足即拒跑，**不**发认领卡（认领卡会把任务交给管理员接手，与「不借到别人权限」
  相悖）。关闭开关 = 所有此类任务停止触发，再打开即恢复。创建路由在成员查询结束后、提交前也复查
  开关和 talk，等待期间撤权不会落盘任务或消耗配额。
- **管理**：`SCHEDULE_MANAGED_MUTATE_ROUTE` 对非管理员只放行 authority 控制人 == 本人、
  任务所在群 == 当前会话、开关仍开 的任务（update/remove/pause/resume/run 都可）；管理员行为不变。
  Dashboard 编辑记录新 creator 时同时清除 `ownerAccess: 'talk'`，新 owner 回到普通管理员授权语义；
  若复合编辑失败，旧 owner 与该标记一起回滚。talker 任务自己的 scheduled turn 不能
  `pause/remove self`（`authorizeScheduleSelfManage` 仍要求管理员），也不能创建 one-shot 子任务、
  不能驾驭 v3 workflow（共享 scheduled-turn owner gate 对 talk-only owner 直接拒绝；chat-bound
  signed-envelope 请求还必须携带每轮 session capability，daemon 用它绑定 live turn 并从宿主
  `schedule-authority.sqlite` 复核 owner，删除 schedules.json 或进程 marker 字段都不能取得权限）。
- **执行身份**：与本人直接发消息一致——开了 `triggerUserAuth` 时 scheduled turn 以本人身份发布
  工具凭据；没开时用 Bot 自己的工具。开关的帮助文案明示这一点。
- **判定「真人直接发起」**：沿用 `scheduleCallerForTurn` 的 `senderType === 'user'
  && !source && requestLarkAppId === ds.larkAppId`，定时轮次（`source: 'schedule_creator'`）、
  bot 轮次、Remote Runner provider actor 都不算 talker。

bot→bot 委托链路（`--delegate schedule:create`、`scheduleDelegation.*`）完全不受影响，仍只认管理员。


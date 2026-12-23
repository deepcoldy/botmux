# Remote Runner 后端

`RemoteRunnerBackend` 用一个稳定的 JSONL 协议把 BotMux 的消息路由、可信调用者身份和会话生命周期连接到任意远端 Agent 平台。BotMux 不理解云厂商、容器、沙箱或模型运行时；provider 负责这些实现细节，并把可恢复状态作为受限 JSON 返回。

## 配置

```json
{
  "cliId": "remote-runner",
  "backendType": "remote-runner",
  "cliPathOverride": "/opt/example/bin/my-remote-runner",
  "remoteRunner": {
    "expectedProvider": "example-cloud",
    "requiredCapabilities": [
      "start", "resume", "turn", "cancel", "detach", "reattach", "status",
      "terminal_screen", "terminal_input", "terminal_resize", "outbound_message",
      "outbound_message_explicit_mention", "outbound_message_final",
      "session_tool",
      "session_tool_schedule", "session_tool_schedule_actor"
    ],
    "handshakeTimeoutMs": 30000,
    "operationTimeoutMs": 20000
  },
  "env": {
    "EXAMPLE_TOKEN_FILE": "/run/secrets/example/token"
  }
}
```

未配置 `cliPathOverride` 时，BotMux 从 `PATH` 查找 `botmux-remote-runner`。`remoteRunner` 只保存协议预期，不应包含 token、cookie 或账号凭据；provider 凭据应通过受限权限文件或部署环境注入。

`handshakeTimeoutMs` 同时约束 `hello` 和后续 `start` / `resume` 到 `ready` 的等待窗口。若 `resumeMode: "rebuild"` 会同步创建并初始化远端资源，部署方应按该路径的实际耗时显式放宽这个有界配置（允许范围 100–300000 ms）；超时会 fail closed，BotMux 不会把未 ready 的 provider 当成已恢复。

`envPolicy.mode: "strict"` 不支持 `remote-runner`：BotMux 可以收窄本机 provider 子进程的环境，但无法证明 provider 背后的远端进程同样满足 strict 环境契约，因此启动会 fail closed。

## 传输与握手

BotMux 启动一个 provider 子进程，通过 stdin 逐行写入命令，通过 stdout 逐行读取事件。每行都是一个完整 JSON 对象，必须携带：

```json
{"protocol":"botmux.remote-runner","version":1,"type":"..."}
```

provider 的 stderr 不参与协议；BotMux 只累计其字节数用于错误摘要，不转发或保存正文。stdout 出现未知事件、非法 JSON、版本不匹配、超过 4 MiB 的单行或无关联响应时，BotMux 会关闭该 provider 并按不确定结果处理在途 turn。

启动顺序固定为：

1. BotMux 发送 `hello`，provider 返回同一 `requestId` 的 `hello`，声明 `provider` 和 capabilities。
2. 新会话发送 `start`；有持久化状态时发送 `resume`。
3. provider 返回同一 `requestId` 的 `ready` 和最新 `state` 后，BotMux 才提交首轮输入；`ready.requestId` 必填。
4. 每个 `turn` 必须先返回同一 `requestId` 的 `status: busy`，该 ACK 才表示 provider 已接受执行。
5. provider 用 `progress` 流式输出，并以 `final` 或带 `turnId` 的 `failure` 结束该轮。

如果 provider 在 `status: busy` 前就能确定该轮失败，应返回携带原 `requestId` 的 `failure`；
`turnId` 可以同时携带，也可以由 BotMux 从原命令精确恢复。这个结果是已关联的明确失败，不会被当作
ACK 超时或未知执行结果，且不会毒化后续 turn。

`resume.resumeMode` 区分两种恢复：缺省或 `reattach` 表示 daemon/worker 重启后接管仍存活的远端资源；
`rebuild` 表示用户显式关闭后重新打开，旧远端资源已被取消，provider 必须创建新资源、推进
`generation`，并在可能时保留 `agentThreadId`。BotMux 会拒绝未推进 generation 的 rebuild `ready`。

`status: busy` 前不得发送 `progress`、`outbound_message`、`session_tool` 或 `final`。ACK 后的终态 `failure`
必须携带 `turnId`；可以同时重复原 turn 的 `requestId`，但该值必须精确匹配。只带 `requestId`
的 post-ACK failure 不足以作为终态关联依据，会被视为协议错误。

`hello.capabilities` 是可扩展字符串集合。BotMux 只检查配置声明的
`requiredCapabilities`，对名称合法但当前版本未知的 provider capability 保持透传和忽略，
使 provider 可以在不破坏旧客户端的情况下增加能力。未知事件类型仍会按协议错误关闭。

`detach` 与 `reattach` 共同构成默认生命周期能力：当持久化阶段失败时，
BotMux 会发送 `reattach`，且只有收到同一 `requestId` 的 `status: ready` 后才重新开放写入。
显式配置旧 capability 子集但缺少 `reattach` 的 provider 会在发送 `detach` 前被拒绝，避免本地恢复后远端仍保持 detached。

`start` / `resume` 可选携带 `model`、`modelBackendVariant`（`standard|max`）和
`reasoningEffort`。这些字段是 Bot 默认值或新 Session 启动覆盖，provider 应只在
底层运行时明确支持时使用；缺省时保持 provider 自身默认。三项都是 v1 additive
字段，旧 provider 可以忽略。

Remote Runner 的 reasoning 选择使用 BotMux 通用的 `low|medium|high|xhigh|max|ultra`
词表，不套用某个本地 CLI 的模型表；provider 负责接受、忽略或用结构化 `failure` 拒绝不支持的组合。

### 可选远端终端

provider 可以额外声明三项通用终端能力：

- `terminal_screen`：发送带 `generation`、单调 `sequence`、`cols`、`rows` 的完整 `terminal_screen` 快照。BotMux 将它作为有界的当前 viewport 替换，而不是追加到 Web Terminal scrollback；因此刷新和滚动不会堆叠重复 TUI 帧，刷新成本也不随 Session 历史增长。飞书流式卡片和本地 CLI 继续使用同一套 screen renderer。
- 只读 Web Terminal 是远端屏幕的 follower：BotMux 按 provider 上报的 `cols` / `rows` 固定其本地网格，并忽略它发来的 resize，避免仅查看页面就改变共享远端 TUI 和后续卡片截图。持有写 capability 的终端仍保留本地 BotMux 一致的响应式 resize 语义。
- `terminal_input`：BotMux 把 Web Terminal 或卡片控制产生的原始终端字节与当前 `generation` 作为 `terminal_input` 命令转发；provider 只接受与当前 compute generation 相同的输入，并用同一 `requestId` 的 `status` 确认接收。
- `terminal_resize`：BotMux 把终端列数、行数和当前 `generation` 作为 `terminal_resize` 命令转发；provider 只调整同一 generation 的远端 PTY/tmux，再以 `status` 确认。

终端能力是显示和人工交互通道，不替代 turn 生命周期。任务是否完成仍必须由 `final` / `failure` 决定；`terminal_screen` 的内容不能被 BotMux 解析成业务终态。每个 screen 都携带远端 compute generation：旧 generation 的迟到画面会被忽略，领先于持久状态的画面会触发 fail-closed。

未配置这些 capability 时，`RemoteRunnerBackend` 保持原来的 headless 行为；默认必需 capability 为 `start`、`resume`、`turn`、`cancel`、`detach`、`reattach` 和 `status`，避免升级 BotMux 后强制旧 provider 同步支持终端。

完整命令与事件联合类型见 [`src/adapters/backend/remote-runner-protocol.ts`](../src/adapters/backend/remote-runner-protocol.ts)。可运行示例见 [`examples/remote-runner/reference-runner.mjs`](../examples/remote-runner/reference-runner.mjs)。

### 可选主动消息

声明 `outbound_message` 后，provider 可以在一个仍为 active 的 turn 内请求 BotMux 向该 turn 的当前会话位置发送正文和有界图片。该能力只表达内容、图片字节和寻址意图，不接受 chat、topic root 或 Bot 身份；真实路由、mention 门禁、图片上传、卡片渲染、hook 和平台调用继续由 BotMux 的普通 `send` 链路负责。provider 额外声明 `outbound_message_explicit_mention` 后，可以提交与普通 `botmux send --mention` 相同的原始 mention 参数，仍由宿主应用目标 Bot 的既有配置和校验规则。

```json
{
  "type": "outbound_message",
  "operationId": "progress-1",
  "turnId": "turn-1",
  "generation": 3,
  "content": "已完成依赖检查，继续执行验证。",
  "responseKind": "progress",
  "mention": "none",
  "images": [
    {
      "name": "evidence.png",
      "mimeType": "image/png",
      "dataBase64": "iVBORw0KGgo..."
    }
  ]
}
```

- `content` 使用 BotMux Markdown；普通文本是其子集，单条最多 32 KiB。
- `responseKind` 缺省能力只允许 `progress|auxiliary`。只有 host 的 `requiredCapabilities` 与 provider hello 同时声明 `outbound_message_final` 时才允许 `final`；该请求通过普通 `botmux send --response-kind final` 投递并成为本轮唯一 Lark final，随后 provider 仍须发送协议 `final|failure` 收口执行生命周期。Host 收到 `delivered` 回执后会把同 turn 的 provider `final` 仅作为生命周期终态，不再投递其中的 transcript 或空结果兜底；`rejected|unknown` 时则保留 provider final，避免用户无结果。旧 host/provider 未双边协商时发送 `final` 会 fail-closed。
- `mention` 允许 `none|requester|explicit`。`requester` 仍要通过当前 turn 的精确回复对象与多参与者门禁；`explicit` 必须同时携带非空 `mentions` 字符串数组，并要求 provider 声明 `outbound_message_explicit_mention`。BotMux 把每项原样转为普通 `--mention` 参数：字面 `ou_` 沿用直接透传语义，邮箱、手机号、`union_id` 或姓名是否可解析以及目标群成员校验，完全复用目标 Bot 的 `allowArbitraryMention` 配置，不增加 Remote Runner 专属的“当前话题参与者”限制。
- `images` 可省略；只允许 PNG/JPEG/GIF/WebP，最多 4 张、解码后合计最多 2 MiB。文件名、MIME、base64 canonical encoding 和文件 magic 都会在协议边界校验；宿主只在私有临时目录物化，并固定转成普通 `botmux send --images`，turn 仍不能发送任意文件、视频或语音。
- `turnId` 必须等于 active turn，`generation` 必须等于当前 backend state；迟到或跨代事件会 fail-closed。
- `operationId` 在单 turn 内幂等：同 key 同 payload 复用第一次结果，同 key 不同 payload 被拒绝；每 turn 最多接受 10 个不同 operation。

BotMux 完成宿主侧尝试后会写回 `outbound_message_result` 命令：

```json
{
  "type": "outbound_message_result",
  "requestId": "outbound-message-result:...",
  "operationId": "progress-1",
  "turnId": "turn-1",
  "generation": 3,
  "result": { "outcome": "delivered", "messageId": "om_xxx" }
}
```

结果为 `delivered|rejected|unknown`。`unknown` 表示平台可能已经接受消息但 BotMux 无法证明结果，provider 必须把它交给调用方且不得自动重放。结果命令本身是一次宿主到 provider 的结算通知，不要求 provider 再发 ACK；provider 无法把结果交给远端调用方时，应以当前 turn 的 `failure` 明确收口。

`progress|auxiliary` 写入独立的非终态发送标记，不会代替或抑制随后正常到达的 turn `final/failure`；协商后的 `final` 写入终态发送标记，用于抑制同一 turn 随后的 transcript 重复回复。上述 capability 都不属于默认必需集合，只有显式配置它们的部署才会在握手时要求 provider 支持。
成功 `final` 必须等待当前 turn 的所有 `outbound_message_result` 和 `session_tool_result` 写回；失败终态立即收口，迟到结果不会影响后续 turn。
`final.content` 若只包含 Unicode whitespace 或 format controls（例如 U+200B 零宽空格），仍会正常提交 `turn_terminal`，但不会生成没有可见正文的 `final_output` 卡片；一旦存在可见文字则保留原始内容，不改写正文中的连接符或双向控制序列。

### 可选 Session 工具

声明 `session_tool` 后，provider 可以在 active turn 内请求 BotMux 宿主执行一组固定的结构化 Session helper；持久调度写操作还要求部署的 `requiredCapabilities` 和 provider hello 同时显式声明 `session_tool_schedule`。provider 不能传 argv、环境变量、可执行文件、Session ID、Chat、Topic root、Bot 或工作目录；BotMux 把结构化请求翻译为当前 worker/turn 绑定的本机构建 CLI，并继续复用原有 transport、权限和审计门禁。自由字符串使用单一 opaque argv token 传递，daemon 对 Remote Runner 请求再次核对当前 Chat、Topic root 和工作目录。有状态的 schedule 请求仍由 daemon 根据当前真人、delegated capability 或定时任务 self-management 规则重新授权。只升级 Host 而未显式要求新 capability 的旧部署保持原只读权限面。

Bot-authored turn 的 `trustedCaller` 可以携带独立的 `botOwner`。直接调用者仍由 `requestUserOpenId/requestUserUnionId + senderType=bot` 表示；`botOwner` 只在飞书已确认发送者是 Bot、两种 sender ID 同时精确命中目标 Bot 自己的 `botActorOwnerBindings`，且配置的 Owner union_id/email 能由目标 App 的 Contact API 重新解析时生成。该字段不会从消息正文、Session owner、最近真人或中心平台团队目录推断；缺失、重复冲突、邮箱不符和解析失败均保持缺失，由需要真人凭据的 provider 失败关闭。`botOwner` 是 host 只在出站 turn 命令里铸造的字段：provider 在 `ready.recoveredTurn` 里回传的同名字段只做形状校验（形状非法仍整包拒绝），不会写回恢复 turn 的 caller，下一条出站 turn 命令会携带重新铸造的值。

该映射属于接收 Bot 的部署策略，写在同一条 canonical `bots.json` 配置中；open_id 必须是接收 App 实际观察到的 source Bot open_id，union_id 使用同租户稳定值，email 必须是小写 canonical 值。多 Pod 部署的每个 bot-sent turn 都从 daemon 启动时锁定的 `BOTS_CONFIG` 路径重新读取该策略，不把单个 Pod 的热更新内存或网络文件系统 watch 当成全局权威；文件不可读、目标 Bot 缺失/重复或策略格式错误时都保持 `botOwner` 缺失。未知字段、非法 ID、重复 source open_id/union_id 会让整个 Bot 配置拒绝启动，避免安全字段拼错后静默失效：

```json
{
  "larkAppId": "cli_target",
  "botActorOwnerBindings": [
    {
      "sourceBotOpenId": "ou_source",
      "sourceBotUnionId": "on_source",
      "ownerUnionId": "on_owner",
      "ownerEmail": "owner@example.com"
    }
  ]
}
```

Bot-authored turn 若由 provider 自己的受信策略选出了有效真人 Actor，可额外协商 `session_tool_schedule_actor`。只有 host 的 `requiredCapabilities` 与 provider hello 同时声明该能力时，schedule 写事件才能携带 `controllerOpenId`；该字段不来自模型可写的结构化请求。worker 继续用同一 turn、dispatch attempt 与 backend generation 约束事件，daemon 再按当前 Bot App 解析 union_id，并复核 controller 是 Bot 管理员和目标群成员。`schedule.add` 按该真人 owner/control identity 落盘；`update|remove|pause|resume|run` 只允许管理当前 Chat 中由同一 controller 创建的 direct task，仍拒绝 delegated task、跨 controller、跨群或换代后的请求。该能力不改变原始消息的 bot caller 归因，也不允许选择 App、Chat、Topic、工作目录或运行凭据。

当前 allowlist：

- `history`：`limit` 限制为 `1..100`，`scope` 只允许 `session|thread|chat|ambient`，可选 `withCardJson`。
- `quoted`：只接受合法 `om_` message id 和可选 `raw`；下载的附件经宿主 attachments 根校验后，以最多 8 个、合计最多 512 KiB 的有界 payload 回传。
- `bots.list`：固定为当前群 `chat` scope，不开放跨团队发现或邀请。
- `skill.list|show|read|resources`：沿用当前 Session 的 skill manifest 和内置技能；resource path 必须是无 `.` / `..` 的安全相对路径。
- `schedule.list`：宿主强制附带当前 Session 的 Chat 过滤，不允许枚举其他群的任务。
- `schedule.add`：只接受 schedule、prompt、名称、执行位置、静默、模型、思考强度和工作日历等结构化任务字段；Chat、Topic root、Bot 和工作目录由当前 Session 推导。
- `schedule.update|remove|pause|resume|run`：只接受合法任务 ID 和各动作的最小字段，并继续通过现有 daemon mutation route 授权；`self` 只允许当前定时执行自行 pause/remove。

不属于 allowlist 的 ask、handoff、workflow、改名、任意管理或其他写操作在协议层无法表达。provider 也不能通过该能力扩大 `outbound_message` 的寻址、有界图片以外附件、加急或 attention；`final` 必须单独双边协商 `outbound_message_final`。

```json
{
  "type": "session_tool",
  "operationId": "history-1",
  "turnId": "turn-1",
  "generation": 3,
  "request": {
    "tool": "history",
    "limit": 20,
    "scope": "thread",
    "withCardJson": true
  }
}
```

宿主完成后写回 `session_tool_result`：

```json
{
  "type": "session_tool_result",
  "requestId": "session-tool-result:...",
  "operationId": "history-1",
  "turnId": "turn-1",
  "generation": 3,
  "result": {
    "outcome": "completed",
    "exitCode": 0,
    "stdout": "{\"total\":1}\n",
    "stderr": ""
  }
}
```

`completed` 保留 CLI 的确定性 `exitCode/stdout/stderr`；宿主执行器启动失败、超时或无法证明结果时返回 `unknown`，安全门禁拒绝则返回 `rejected`。同一 turn 最多执行 30 个不同 operation；同 operation id 同 payload 复用首次结果，不同 payload 被拒绝。`turnId`、`generation` 和成功 `final` 的结算顺序与 `outbound_message` 使用同一套 fencing。

### 可选运行用量

provider 可以在 `final` 事件上附带可选 `usage`，把远端运行时已经确认的上下文、累计 token、单轮 token 和实际模型交给 BotMux：

```json
{
  "type": "final",
  "turnId": "turn-1",
  "content": "done",
  "usage": {
    "generation": 3,
    "snapshot": {
      "context": { "usedTokens": 7274, "windowTokens": 258400, "percentUsed": 3 },
      "tokens": { "in": 7230, "out": 44, "cacheReadTokens": 6100, "cacheCreateTokens": 1000 },
      "turnTokens": { "in": 7230, "out": 44 },
      "model": "example-model",
      "reasoningEffort": "high"
    }
  }
}
```

- `generation` 必须等于当前远端 compute generation；旧 generation 的快照会被拒绝。
- `context` 和 `tokens` 必须显式为对象或 `null`。缺失指标保持缺失，不得由 provider 估算。
- `tokens.cacheReadTokens` / `tokens.cacheCreateTokens` 可选，表示累计缓存读 / 写 token，都包含在 `in` 里（不得大于 `in`）。上报后卡片显示 `缓存命中 N%`（N = cacheReadTokens / in，向下取整）；不报则不显示。
- BotMux 严格校验非负整数、上下文百分比和运行时标签，然后把快照交给普通卡片的同一套 usage renderer。
- 这是 v1 的可选 additive 字段：旧 provider 不上报时行为不变，旧 BotMux 会忽略该字段，因此无需增加 capability 或升级协议版本。
- 最近一次通过校验的快照会随 Session 持久化；远端 generation 前进时自动清除，避免恢复后显示旧计算资源的数据。

## 持久化状态

```json
{
  "version": 1,
  "provider": "example-cloud",
  "generation": 3,
  "remoteSessionId": "compute-session-42",
  "agentThreadId": "agent-thread-7",
  "providerState": {
    "runtimeSubpath": "sessions/7"
  }
}
```

- `remoteSessionId` 表示当前计算资源，`agentThreadId` 表示 Agent 对话血缘；二者不能合并。计算资源过期后，provider 可以提升 `generation`、更换 `remoteSessionId`，同时保留 `agentThreadId`。
- 同一 generation 不得更换 `remoteSessionId`，generation 不得倒退；BotMux 会拒绝违反单调性的状态。
- `providerState` 是最多 64 KiB、深度受限的普通 JSON。它可以保存恢复定位信息，但不得保存任何凭据。
- provider 可通过 `lineage_changed` 在 turn 执行期间更新状态，也可在 `final`、`ready`、`status` 中附带状态。BotMux 在接受后立即持久化。启用 `delegatedSlashCommands` 的 Bot 另有更严格的约束，见下文「按 Bot 下放」。
- 普通 daemon/worker 重启发送 `resumeMode: "reattach"`（省略时同义），允许接管仍存活的远端资源；用户显式关闭后点击恢复发送 `resumeMode: "rebuild"`，provider 必须新建远端资源并在 `ready` 中推进 `generation`。Node worker 或其 Remote Runner backend 在新的 ready state 落盘前退出时，BotMux 会在远端 lineage 未变化的前提下把逻辑 Session 恢复为 closed，并回收仅剩的本地 worker；若 lineage 已变化则保持保护状态并要求显式对账，不能伪装成恢复成功。

## 关闭与进程退出

- 显式关闭使用两阶段流程：BotMux 先发送 `cancel`，收到 `status: closed` 后持久化关闭，再提交本地 worker 退出。取消结果未知时会保持会话和写入门禁，不会伪装成已关闭。
- Daemon 正常退出使用 `detach`：provider 应等待当前 turn 收敛并返回 `status: detached`，不得取消可恢复的远端状态。
- 默认最多等待 active remote turn 12 秒。运行长任务的部署可以设置 provider-neutral 的 `BOTMUX_REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS`（12,000 到 86,400,000 毫秒）；BotMux 会把同一 drain deadline 传给 Remote Runner backend，并同步派生 daemon、fleet supervisor 和 CLI 的外层等待预算，避免普通 provider operation timeout 或任一外层 supervisor 提前截断 active turn。provider 发出 `final` 只表示模型执行完成，daemon 还会在提交 detach 前等待对应的用户可见最终回复完成投递；这段固定 20 秒的 delivery drain 预算同样包含在全部外层预算中，避免 worker 退出后首个发送尝试才发现原 generation 已失效。该配置只控制正常退出的 active-turn 等待时间，不改变 turn 自身超时，也不会把取消作为超时后的兜底行为。进程编排层的 termination grace 必须大于派生出的 fleet hard-stop 预算。
- 如果 shutdown 在持久化阶段失败，BotMux 使用 `reattach` 回滚已经确认的 `detach`；回滚没有得到
  `status: ready` 时继续保持写入门禁，不把未知状态伪装成已恢复。
- 关闭先登记 canonical close 操作并封闭输入；控制通道按当前会话、worker 代次、真实握手和操作归属判断就绪，不使用输入准入的 `workerReady`。当前 worker 的匹配关闭回执在 `closing` 期间仍可被接纳。
- 当前 worker 不存在时，显式关闭可用已有持久化 provider 状态唤醒空 prompt 的控制 worker，仅发送 `resume` 和 `cancel`，不会为关闭创建新远端会话。没有有效持久状态或输入/迁移尚未收敛时拒绝唤醒。
- `retryable` 只描述重试策略。可证明 cancel 尚未派发的首次失败收敛为 `failed_before_effect`；provider 明确拒绝且写入准入已恢复时收敛为 `rejected`；派发后 ACK 丢失继续保留 `uncertain`。诊断区分 worker 缺失、控制未就绪和取消结果未知。
- 升级不会清除历史 `closing/uncertain`。旧版就绪自锁留下的记录可重试 `/close` 或 `botmux delete <session-id>`，只有当前 worker 返回有效取消确认才提交 closed；重试的准备失败不抹去先前未知结果。真实 cancel 未知且进程内关闭保护仍在时继续要求对账；provider 退出并被正式回收后，可通过持久状态恢复控制 worker 再关闭。

## Reference runner

下面的命令可直接观察协议输出；它只回显输入，不访问网络或保存凭据：

```bash
printf '%s\n' \
  '{"protocol":"botmux.remote-runner","version":1,"type":"hello","requestId":"h1","sessionId":"demo","requiredCapabilities":["start","resume","turn","cancel","detach","reattach","status"]}' \
  '{"protocol":"botmux.remote-runner","version":1,"type":"start","requestId":"s1","sessionId":"demo","cwd":"/tmp"}' \
  '{"protocol":"botmux.remote-runner","version":1,"type":"turn","requestId":"t1","turnId":"turn-1","content":"hello"}' \
  '{"protocol":"botmux.remote-runner","version":1,"type":"detach","requestId":"d1"}' \
  '{"protocol":"botmux.remote-runner","version":1,"type":"reattach","requestId":"r1"}' \
  | node examples/remote-runner/reference-runner.mjs
```

它用于协议联调和测试，不是生产远端执行器。

## 按 Bot 下放 `/adopt`、`/detach`

默认仍由 daemon 处理这些命令。仅在明确选择 remote-runner 后端的 Bot 上配置：

```json
{ "remoteRunner": { "delegatedSlashCommands": ["/adopt", "/detach"] } }
```

字段缺省或空数组关闭下放；只接受 `/adopt`、`/detach`、`/disconnect`，不接受其它 daemon 命令。配置归一化会去重并把 `/disconnect` 收敛成 `/detach`，启用任一写法即启用两个别名。命令正文保留调用时的大小写、参数和内部空格；路由仍按普通 slash 规则剥前导提及、去首尾空白，讨论文本/命令列表不作为指令截获。已有会话按冻结的后端判断，不随 Bot 的 CLI 切换而改变。活跃 provider 保持启动时的下放配置，修改在下次 provider 启动生效；路由和帮助展示共用这一口径。

下放只改变执行通道。两个消息入口先执行 grant 限制和 `canRunDaemonCommand`（默认 canOperate，允许 `canTalkDaemonCommands` 按条降级），并保留 `acceptSlashFromBots`。随后复用普通消息的配额、spawn、结构化输入和 FIFO；已授权内容与可信调用者封装在同一个 acceptedInput payload 中，仍经过统一 LinkRefs 收尾。待办激活时保留原任务为 head，下放命令作为独立 tail；忙时排队的是已授权的完整 turn，出队不再分类。`/help` 和 `/list-slash-command` 按有效后端与实际启用项显示 provider 语义。

无会话 `/adopt` 可像普通消息一样启动 provider，等 ready 后提交首个 turn。无会话 `/detach` / `/disconnect` 直接回复无绑定，不创建会话、不启动 provider。primary 协调模式下两种 detach 写法均拒绝。provider 拒绝、ACK 超时、协议错误沿现有 turn 失败通道明确报错，不回落 daemon 的原生命令处理。

### Provider 契约

v1 wire format 不变，不增加协议命令。用户面的下放命令是 `turn.content`，调用者与普通 turn 共用宿主认证的 `trustedCaller`，例如：

```json
{"protocol":"botmux.remote-runner","version":1,"type":"turn","requestId":"turn:1","turnId":"om_request","content":"/adopt reference-thread:alpha","trustedCaller":{"requestUserOpenId":"ou_caller","requestLarkAppId":"cli_example","senderType":"user"}}
```

provider 按现有协议先 ACK `status: busy`，可发 `progress`，最后发 `final`（可带完整 `state`）。绑定关系只能在 `final.state` 发布；不要在中间的 `status.state` 或 `lineage_changed` 提前发布业务绑定。沿用 generation 防护：计算资源替换需递增 generation，旧 turn / 旧 generation 不能修改新绑定。`state` 是完整快照，解绑须省略 `agentThreadId`，不能用空字符串；`providerState` 同样必须提交完整的新值，不包含凭据。

多轮选择可在第一次 `/adopt` 的 `final.state.providerState` 保存候选或选择令牌，并在结果正文列出 `/adopt <target>`；后续 turn 根据该状态校验选择，再通过 `final.state.agentThreadId` 提交绑定。重启后 provider 用 `resume.state` 恢复选择上下文和绑定，不依赖本机进程内变量。并发的选择按现有 FIFO 逐轮处理。

下放版 `/detach` / `/disconnect` **只解除 provider 管理的业务绑定**，来源 Agent 保留，BotMux 会话行也保留以接收下一条 `/adopt`。没有绑定时以正常 `final` 返回明确的“无绑定”结果，宿主不清理本地会话。绝不能把它映射到协议 `cancel`（关闭），也不能触发协议 `detach`（宿主关停时可恢复的事务，与 `reattach` 配对）。原生 shared-adopt 的断桥语义继续适用于未启用下放的 Bot。

`examples/remote-runner/reference-runner.mjs` 可直接运行：`/adopt` 列出 alpha/beta，`/adopt reference-thread:alpha` 绑定，`/disconnect` 解绑，重复解绑返回无绑定。候选集保存在 `providerState.adoptCandidates`，只在 `final` 回传业务变更。

实现隔离：未启用下放的 Bot 保持原有路由与输入身份。Remote Runner 的串行刷新和 final-only 绑定守卫同样受该 provider 启动配置的下放开关限制；普通 PTY/tmux/riff/mojo/codex-app 输入不携带 acceptedInput，沿用原来的构造与持久化分支。

下放命令的 LinkRefs 使用内部 `registry-only` 展示政策：仍登记链接、冻结模式并保存来源，但不把 `<botmux_link_refs>` 等模型说明追加到 `turn.content`，包括经过持久队列和重启恢复后。普通对话沿用原有 companion 注入。

启用下放的 provider 会话在 turn 之间同样保护已提交业务绑定：除 `ready` 与有效 `final` 外，`lineage_changed` 以及 cancel/detach/reattach 的 `status` 所带状态，其 `agentThreadId` 与整个 `providerState` 都必须与已提交快照深度相等（只允许 `generation`、`remoteSessionId` 等计算资源字段变化），否则宿主按协议错误终止 provider。因此启用后不要再用 `lineage_changed` 更新 `providerState` 里的任何字段（包括恢复定位信息），改在 `final.state` 中提交。初始化/恢复 ready 可回填已提交快照，有效 final 可提交业务变更；计算资源 lineage 仍可在保持业务快照相等时递增 generation，JSON 对象键序变化不视为业务变更。reference runner 的普通首轮绑定也在 final.state 发布。

无历史的 command scratch 只有在没有持久 provider 快照时才按无绑定处理；已经启动过 provider、保留 remoteBackendState 的空首轮/恢复记录仍是已有会话，不因此拒绝 detach。该判定只用于下放路由，不改变原 /resume 的空壳恢复口径。

绑定提交约束由 provider 启动时的 opt-in 政策统一决定，普通消息和下放命令的 final 都先验证 usage 再发布绑定；不再维护逐 turn 的绑定命令标记。已接纳控制输入的类型只包含 content 与 trustedCaller，不能借此覆盖其它 CLI sidecar 或控制元数据。

## 动态回复卡的执行过程

设置 `replyCardMode: "unified"` 后，符合动态卡条件的 remote-runner 会话可原地更新进度和最终正文。即使 provider 只支持已有的外发协议，也可使用动态卡。要在执行过程面板里显示工具记录，provider 应在宿主的 `hello.optionalCapabilities` 含有 `turn_cot` 时声明同名能力，并在本轮 `status: "busy"` 确认后发送累计快照。例如：

```json
{"protocol":"botmux.remote-runner","version":1,"type":"turn_cot","turnId":"om_example","entries":[{"kind":"thinking","id":"step-1","text":"正在核对订单数量。"},{"kind":"tool_call","id":"lookup-1","name":"订单查询","subject":"今日订单"},{"kind":"tool_result","id":"lookup-1","result":"共 12 笔"}]}
```

- 逐字回传当前 `turn` 或 `recoveredTurn` 的 `turnId` 和 `dispatchAttempt`。后者若缺省，事件也须省略。重试时重新累计，宿主丢弃与当前尝试不符的快照。
- 保留已有条目及顺序，在末尾追加。每个 `tool_call.id` 在一次尝试中唯一；`tool_result` 必须引用此前的调用，每个调用最多对应一个结果。恢复上下文期间只保留最新一份有效快照，恢复后先发布过程再处理暂存的终态。
- `thinking.text` 是写给用户的进度说明。provider 必须在发送前移除凭据、原始工具参数、私有推理及敏感结果。宿主会拒绝常见凭据形式、标签和图片标记。每次最多 128 项，整行最多 64 KiB。工具名、可选主题、进度说明和可选结果上限分别为 120、300、2,000 和 2,000 个 UTF-16 单元。有效 v1 帧内的不合规快照会被丢弃。非法 JSON、版本不匹配或超过 4 MiB 的单行仍按全局协议关闭连接。

原生思考区可承载被动进度。provider 显式发送 `outbound_message` 进度时需要真实消息 ID，答复卡会接管本轮后续进度，最终答复沿用同一条消息。只有当前 worker 已确认支持 `terminal_input` 时，动态卡才允许停止。点击停止后以远端返回的实际终态为准。

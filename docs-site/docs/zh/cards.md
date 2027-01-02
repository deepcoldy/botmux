# 实时流式卡片

<video src="img/video-v2-daily.mp4" controls preload="metadata" style="width:100%;border-radius:8px"></video>

Botmux 在飞书里用卡片告诉你 CLI 正在干什么，也让你在手机上就能操控它。这一页按「最常用 → 进阶」的顺序介绍：先看一轮对话会出现哪些东西，再讲状态卡、动态单卡、各种开关，最后是给脚本和集成方用的高级能力。

## 一轮对话，群里会出现什么

| 层 | 是什么 | 怎么关 |
|----|--------|--------|
| **终端状态卡** | 每轮一张、实时刷新终端截图的主卡片，带会话控制按钮 | bot 级 `disableStreamingCard`，或本群 `/card off` |
| **思考过程（CoT）** | CLI 工作时的思考文字和工具调用，用飞书原生 CoT 消息流式展示 | bot 级 `cotEnabled: false`，或本群 `/cot off` |
| **消息状态标记** | 只在关掉状态卡的群出现：开工时在你的消息上贴「冲!」表情，结束时换成 ✅ | bot 级 `silentTurnReactions: true` |
| **回复消息** | agent 用 `botmux send` 发的答复、图片、文件、卡片 | 按需发送，格式可由 `adaptiveReplies` 控制 |

几点说明：

- 状态标记和状态卡**二选一**：开着状态卡就不贴表情；关了状态卡，表情就是唯一的轻量进度信号。两个表情可以用 `receivedReactionEmoji` / `doneReactionEmoji` 换成别的（见 [bots.json](/bots-json)）。
- 思考过程需要飞书客户端 PC ≥ 7.70、移动端 ≥ 7.74，只有能输出思考内容的 CLI（Claude Code、Codex、TraeX、Pi、Kimi 等）才有。
- 想换成「一轮只一张卡」的展示方式，见下文「动态单卡」一节。

## 让模型选择回复格式

在控制面板选中一个飞书机器人，打开 **消息卡片**，将回答展示方式设为 **默认模式**，再开启 **让模型选择回复格式**。这个开关默认关闭，只影响当前机器人。动态单卡模式仍把答复写回同一张卡，终端状态卡由单独的开关控制。

开启后，飞书原生的「思考与工具过程」默认关闭，以免每轮答复后再出现一条折叠的「任务已完成」。如果想看执行过程，可单独开启「CoT 思考与工具过程」。已有的显式设置优先，原消息上的完成表情不受影响。

简短答复默认用普通聊天气泡，列表、强调和链接可以用富文本。表格、图表和需要操作按钮的消息仍用卡片。普通气泡没有卡片页脚和操作菜单。

模型调用 `botmux send` 时，可以用 `--reply-format` 指定格式。自动转发或省略参数时，Botmux 根据正文排版选择格式。

```sh
botmux send --response-kind final --reply-format text '已完成。'
botmux send --response-kind final --reply-format post '**结果** 已通过全部检查。'
botmux send --response-kind final --reply-format card '请选择下一步操作。'
```

每条命令是独立示例。指定 `card` 只选择展示方式，交互按钮仍需通过原有卡片功能配置。

## 终端状态卡

![实时流式卡片](https://magic-builder.tos-cn-beijing.volces.com/uploads/1780419090587_img_v3_0212a_553ca347-4a93-491f-a2ef-30d00a374cdg.jpg)

卡片正文是终端画面的**实时截图**：xterm 在后台把 CLI 的界面原样渲染成图片（边框、配色都在），不是把输出转成文字。

### 卡头颜色就是状态

| 状态 | 颜色 | 什么时候出现 |
|------|------|--------------|
| 启动中… | 黄 | CLI 还在启动 |
| 工作中 | 蓝 | 正在处理这一轮 |
| 正在分析… | 紫 | 正在分析 |
| 等待输入 / ✓ 本轮已结束 · 等待输入 | 绿 | 这一轮做完了，可以接着发 |
| ✓ 本轮已结束（AI 判断无需回复） · 等待输入 | 绿 | 这一轮 AI 判断不需要回话，见下文 |
| ⏳ 主回合已结束 · 后台子任务运行中（N） | 浅蓝 | 主 agent 答完了，但它派出去的后台任务（后台 agent、`run_in_background` 的 Bash、Monitor、Grok 后台任务）还在跑；N 和 Web 终端里的后台任务数一致，全部跑完才算结束 |
| 长时间无进展 | 红 | 很久没看到进展 |
| 限额已达 | 红 | 模型额度用满；能重试时变成绿色的「可重试」 |
| 已中断 | 橙 | 本轮被中断 |

### 「AI 判断无需回复」与耗时显示 {#no-reply-needed}

- **无需回复**。AI 判断消息无需答复时，状态卡头会自动显示「✓ 本轮已结束（AI 判断无需回复） · 等待输入」。你直接 @ Bot 时，仍能看到处理状态。如果是其他机器人发来的 @ 消息，且会话已进入下一轮，BotMux 会跳过旧消息的「无需回复」文字回执，避免集中刷屏。需要答复时，请再次 @ Bot 并明确要求回复。
- **等待 / 执行耗时**：默认关闭，打开方法见下文[显示耗时](#显示耗时)。

### 卡片上的按钮

常用按钮放在卡片主行；下表标「更多操作」的低频按钮收在主行下方的「更多操作」折叠面板里，点面板标题展开。

| 按钮 | 作用 |
|------|------|
| 📖 显示输出 / 📕 隐藏输出 | 「更多操作」。展开或收起终端截图；展开后面板里还有 📝 导出文字、🔃 刷新 |
| ⌨️ 终端按键 ▾ / ▴ | 展开输出后出现，展开或收起卡片底部的终端按键（见下文[中途打断或纠偏](#中途打断或纠偏)） |
| 🖥️ 终端（会话卡等独立卡片仍显示「🖥️ 打开 Web 终端」） | 流式状态卡主行**第一位**的主按钮，**只读**查看终端；文案精简为「终端」以适配窄卡 |
| 🔑 获取操作链接 | 「更多操作」。拿一条**可写**终端链接。普通群优先发一张「仅你可见」的卡片；话题、私聊或发送失败时改为私聊发给你 |
| 🗜️ 压缩 | 给 CLI 发 `/compact` 压缩上下文（CLI 支持时才显示） |
| ⏲️ 闲置自动压缩：开/关 | 「更多操作」。本会话闲置一段时间后自动压缩，同 [`/idlecompact`](/slash-commands) |
| ⏹ 停止 | 中断当前这一轮（等同按 ^C），会话保留。只在这一轮还在跑时显示 |
| 🔄 重启 | 重启 CLI 进程，保留会话上下文，同 `/restart`。adopt 和远程会话不显示 |
| ❌ 关闭会话 | 关闭会话；接管（adopt）的会话这里是「⏏ 断开」。管理员能关任何会话；只有对话权的人能关**自己发起的话题**会话（含按话题划分的私聊） |
| 🔁 重发上一条任务 | 额度恢复、状态变成「可重试」时出现 |
| 思考强度下拉框 | Codex（tmux 后端、未开沙盒、不走 RPC 输入）会话可在运行中切换思考强度，下一轮生效；满足条件的本地 Claude Code 会话可在空闲或挂起时保存强度，下次重启或冷恢复时应用。`CLAUDE_CODE_EFFORT_LEVEL` 或设置强度的启动命令 `/effort` 会覆盖卡片设置 |

不想要的按钮可以在 Dashboard 关掉（见下文「隐藏卡片按钮」）。

### 中途打断或纠偏

**不用等它跑完。** 展开输出后点「⌨️ 终端按键 ▾」，卡片底部会出现一组终端按键：×（Esc）、^C、⇥（Tab）、␣（Space）、↵（Enter）、方向键、▲ 上半屏、▼ 下半屏。点 × 就是往终端里按了一下 Esc，打断后再发一句新指令就行。

- 终端按键只在**展开输出**时可用，远程后端（Riff / Mojo）没有。默认收起；展开后，这个会话后续的卡片也保持展开，直到你再收起。
- 这一轮还在跑时你发的新消息：能在忙时接收输入的 CLI（如 Claude Code、Codex）可能把它并进这一轮，ZCode 会改做新消息，其它 CLI 等这一轮结束再输入；其它 Bot 发来的消息一律等这一轮结束。想立刻纠偏就先点 ×（Esc）或 ⏹ 停止。

### 卡片的生命周期

- **每轮一张新卡**：上一轮的卡冻结存档，历史清晰可查。会话被 [`/relay`](/relay) 搬到别的群后，原卡片也会冻结并去掉按钮。
- **关闭后可恢复**：关闭卡片上有「▶️ 恢复会话」按钮。CLI 支持原生恢复时，还会附上原生命令（如 `claude --resume <id>`）方便手动接回。

## 需要你点一下的卡片

除了状态卡，Botmux 还会在需要你做决定时发卡片。下面三种最常见。

### 选仓卡

新话题需要选仓库时会弹出「📁 项目仓库管理」卡：从下拉框选一个仓库、手动输入任意目录，或点「▶️ 直接开启会话」用默认目录。

想基于仓库新建 worktree，用「🌿 选仓库新建 worktree 打开」下拉框。扫描到 2 个以上仓库时，旁边有一个「🔀 多仓库」按钮：

- 点一下切成**多仓库选择器**，可以一次勾选多个仓库、各建一个 worktree；再点「🔀 单仓库」切回。
- 这个切换会写进 bot 配置 `worktreeMultiPicker`，**对这个 bot 之后的所有会话都生效**，不只是这张卡。所以只有管理员能点。
- 也可以直接改：`/botconfig set worktreeMultiPicker on|off`。

### AI 提问卡

agent 用 `botmux ask` 提问，或 Claude Code / Codex 自己发起提问时，群里会出现一张提问卡，标题写着「有 N 个问题需要你确认」。每道题一个灰底分区，上方小字写着题型（单选题 · 选一项 / 多选题 · 可多选），每个选项一行勾选框，选项说明在标签下方灰字。卡片最下面一行小字写着截止时间和谁能答。

| 你会看到 | 怎么操作 |
|----------|----------|
| 单选 / 多选 | 勾选项（勾选只在你的客户端里，还没发出去），都答完后点底部「提交」，整张卡一次提交。单选只能勾一项；多选一个都不勾时要再点一次「确认空提交」 |
| 提交后弹出提示 | 卡片和你已勾、已填的内容都还在：按提示改第几题（单选勾了多项、必答题没答），再点「提交」 |
| 「单选题 · 点一下即提交」 | 只有一道单选题、不能自己写答案也没有预选时，点哪一行就直接提交那一项，没有「提交」按钮 |
| 绿色「推荐」标签 | 提问方推荐的选项（标签末尾的「（推荐）」「(Recommended)」会换成这个标签），只是提示 |
| 已经勾上的选项 | 是提问方给的预选，只是草稿。你不点「提交」就不算回答，可以改 |
| 「备注，或都不合适时写下你的答案」 | 一般每道题的选项下面都有这个输入框（提问方关掉、或卡上有文本／数值框时除外）。勾了选项再写字，写的是这道题的备注，跟选项一起交给提问方；一个都不勾只写字，写的就是这道题的答案。单题最多 1000 字，整卡最多 2000 字 |
| 文本 / 数值输入框 | 直接填；必填项不能留空，数值有范围限制时要填在范围内 |
| 底部小字 @ 了某个人 | 提问方用 `--answerer` 指定了答题人，只有这个人能提交（跨应用转来的提问显示为「仅指定成员可答」）。它只限制谁能答，不代表业务上的批准 |
| 自定义标题、顶条颜色、正文 | 提问方用 `--title`、`--template`、`--body-file` 换了卡片外壳：标题和颜色由提问方决定，正文在问题上方，问题加粗。这类卡底部只有一行小字（超时默认、截止时间、可在话题里回复），结束后标题不变，旁边的标签写「已答」「按默认处理」「已超时」或「已失效」 |
| 底部一排按钮 | 提问方用了 `--layout row`：点哪个按钮就直接提交那一项；实心按钮是推荐项（超时默认项不加实心，只在底部小字里写明） |
| 底部小字「超时按「…」处理」 | 提问方用了 `--timeout-default`：截止前没人答，就按这一项处理。卡片会变灰，标题旁标「按默认处理」，结果行写「⏱ 那一项」，下面小字「超时未作答，按预设处理，不是本人选择」 |

提交后卡片变成「已提交」（绿色），每道题下面用 ✓ 列出选了什么或写了什么，写了备注的另起一行「备注：…」，底部写着谁提交的（优先显示提问方给的 `--answerer-label` 或本地已知的名字；本地查不到时仍由飞书按 open_id 解析显示名字）；提问方自定义了标题时，标题保留，只是颜色变绿；超时或失效的卡标题变灰，题目仍保留。没写指定答题人时，本群能和机器人对话的人都能答。选项都不合适时，也可以直接在话题里回一句文字当答案。题目和选项特别多、卡片放不下勾选框时，卡上只列出问题和选项，请直接在对话里回复答案。命令参数见 [CLI 命令](/cli-commands)。

### 终端权限确认卡（Claude Code）

Claude Code 有些操作要在终端里弹确认框，比如内置安全检查拦下的危险 `rm`，即使开了跳过权限也会弹。飞书里看不到这个框，会话就会一直卡着。Botmux 会把它转成一张提问卡，正文写着工具名、命令或文件路径，选项是「允许执行」和「拒绝」，点哪一行就直接提交。

- 点「允许执行」，Claude 照常执行；点「拒绝」，Claude 收到拒绝，换个做法继续。
- **默认等 10 分钟**，没人点就按拒绝处理，并告诉 Claude 是超时拒绝。
- 在话题里用文字回复也按**拒绝**处理，你写的话会作为原因转给 Claude。
- 卡片发不出去（比如 daemon 连不上）时同样按拒绝处理，不会退回到没人能点的终端确认框。
- 等待时间可以用环境变量 `BOTMUX_PERMISSION_TIMEOUT_MS`（毫秒）调整，会被限制在 1 秒到 14 分钟之间（见 [环境变量](/env)）。

## 动态单卡：一轮一张答复卡（试用）

![动态单卡示意图：处理中与完成后](/img/unified-reply-card-preview.png)

上图是示意，实际样式以飞书客户端为准。

默认情况下，状态卡、思考过程和最终答复是分开的几条消息。**动态单卡模式**把同一轮的进度、执行过程、提问和最终答复都放进同一张卡里原地更新；下一轮再开新卡，上一轮的答复保留。

### 怎么开

- Dashboard：Bot 配置 → 任务卡片 → **回答展示方式**，选「动态单卡模式」。
- 或者管理员在群里发：`/botconfig set replyCardMode unified`；改回默认用 `/botconfig set replyCardMode legacy`。
- 从**下一轮**开始生效。

只想看到一张卡？选动态单卡，再关掉「**显示独立状态卡**」（默认开）。关掉后不再自动发终端状态卡，答复卡照常更新；需要时用 `/card` 临时打开。`disableStreamingCard` 和 `/card off` 关的也是这张独立状态卡。旧配置 `final-only` 会自动按「动态单卡 + 关闭独立状态卡」处理。

### 哪些会话支持

- 支持：**未开文件沙盒**的 Claude Code、Codex、Grok、TraeX、Pi、Kimi 普通飞书对话（普通群和话题都行）。
- Kimi 的执行过程来自它本地的会话日志：Kimi 每完成一步模型调用才写入一次，所以思考和工具按「步」刷新，不是逐字流式；收尾那段答复由 `botmux send` 投递，不会在执行过程里重复出现。
- 不支持、仍走默认模式：文件沙盒会话（含 `readIsolation`、全局 `BOTMUX_SANDBOX=1`）、API-only、非飞书渠道、远程 Riff/Mojo、adopt、本地终端同步、文档评论、视频会议、定时任务、v3 工作流。
- 沙盒状态以会话启动时为准，改 bot 的沙盒开关不影响正在跑的会话。

### 卡片里有什么

- **标题**：当前阶段加耗时，比如 ⏳ 等待执行、💭 处理中、✅ 已完成、❌ 执行失败、⏹ 已停止；有问题待回答时显示「等待你确认」。
- **执行过程**：CLI 已输出的思考文字或摘要、工具调用、进度说明、问答记录，按顺序排列，结束后收进带 📋 图标的折叠区。CLI 没输出的内部思考看不到。
  - 群里 `/cot off` 或 bot 级 `cotEnabled: false` 可以关掉执行过程，但进度和问答记录仍保留。
  - 只想隐藏工具调用：Dashboard 关「显示工具调用」，或 `/botconfig set replyCardShowTools off`。思考摘要和进度照常显示。开关作用于动态单卡及该轮的独立原生思考气泡；`/cot show` 不召回卡内隐藏工具，独立原生通道则保持既有显式召唤行为，可显示工具。legacy 回复卡及其原生思考气泡不受影响。
- **⏹ 停止**：执行中的答复卡上也有，只能停当前这一轮，旧卡停不了新任务。Codex RPC 输入模式没有这个按钮。
- **宽度**：随聊天窗口自适应。

### 提问（Ask）也在卡里

同一轮里的 `botmux ask`，以及 Claude Code / Codex 的提问，只要点一下就能答完（一道单选题、没有默认勾选、也没有自己写答案的框，比如权限确认），或者只能在对话里回复，就会直接展开在答复卡里，标题提示「等待你确认」。回答、超时或失效后收进执行过程；多个问题依次展示，不会互相覆盖。

要先勾选、填写再点「提交」的提问（多选、带默认勾选、可以写备注或自己的答案、一次问几道题、输入表单）单独发卡：答复卡在执行过程中会不断整卡刷新，嵌在里面的话，还没提交的勾选和备注会被刷掉。超过 16 个选项、或者问题内容超过 3000 字节的大问卷，同样单独发卡。审批/授权类卡片也独立发送。

### 和 `botmux send` 怎么配合

- `botmux send` 默认算进度，最终答复用 `botmux send --response-kind final "完整答复"`。
- 多次发送可能返回同一个 `messageId`。脚本需要每次一条独立消息时，用默认模式或 `--response-kind auxiliary`。
- 回复并 @ 本轮提问人（`--mention-back`）仍更新同一张卡；@ 别人、自定义卡片、图片和附件、跨会话投递照旧单独发。

### 限制

- 整卡受飞书 30 KB 的更新上限约束。超了才截断执行过程，优先保留最终答复和待回答的问题，并提示省略了多少。
- 超长答复会转成 Markdown 附件，卡里给出提示。
- 卡片被撤回后不会自动重建；不做逐字动画。

## 开关一览

### bot 级默认 与 按群覆盖

| 显示层 | bot 级默认（Dashboard「Bot 配置 → 任务卡片」） | 本群覆盖（群里发命令） | 默认 |
|--------|-----------------------------------------------|------------------------|------|
| 独立状态卡 | `disableStreamingCard` | `/card off` / `/card on`；裸 `/card` 立即召唤一张 | 开 |
| 思考过程 | `cotEnabled` | `/cot off` / `/cot on`；`/cot show` 临时看一次；`/cot` 查状态 | 开启自动选择回复格式时关，其他情况开 |
| 消息状态标记 | `silentTurnReactions` | 无 | 关卡的群自动有；设为 `true` 后不再贴 |
| 卡片按钮 | `hiddenStreamingCardButtons` | 无 | 全部显示 |
| 置顶状态卡 | `pinStreamingCard` | `/card pin off｜on｜status` | 关 |

- 按群设置优先于 bot 级，只影响当前群。`/card on` 只清除群级关闭，bot 级关闭仍然有效。
- **`/card`、`/cot` 只有管理员（`allowedUsers`）能用**，查状态也一样。飞书卡片做不到「每人看到不一样」，改一次全群都受影响，所以只交给管理员。
- `silentTurnReactions` 同时会隐藏 Codex App 的「追加指令已收到」回执。

**静默模式预设**：Dashboard 里一键把「思考过程关、状态标记静默、状态卡关」三项一次写好，适合只想安静看结论的群。它只是一次性写入，之后关掉预设**不会**把三项改回去，想恢复哪项就单独打开。

### 隐藏卡片按钮

![实时卡片按钮开关](/img/streaming-card-button-settings.png)

在 Dashboard 的「实时卡片按钮」里逐个开关，或者：

```bash
/botconfig set hiddenStreamingCardButtons writeLink close
```

可选值：`output`（显示输出、导出文字、刷新）、`terminal`、`writeLink`、`compact`（含闲置自动压缩）、`stop`、`close`。`/botconfig unset hiddenStreamingCardButtons` 恢复全部。

### 命令按钮

Claude Code 会话的实时卡上可以加最多 4 个按钮，每个按钮点一下，就等于在会话里输入一条固定的斜杠命令。在 `bots.json` 里配置，或用 `/botconfig set streamingCardCommandButtons <JSON>`：

```json
"streamingCardCommandButtons": [
  { "label": "📊 上下文", "command": "/context" }
]
```

- 按钮排在「关闭会话」前面。卡片上只带按钮的序号和指纹，点击时从当前配置里读出命令；配置改过以后，旧卡片上的按钮会提示去最新的卡片上操作。
- 会话空闲时点击立即发送。会话正在跑一轮、或刚输入的斜杠命令还没执行完时，点击会排队，等会话空闲再发。每个会话只排一条，后点的替换先点的；连点两下会执行两次，第二次等第一次执行完才发。排队只存在内存里，daemon 重启后丢失。
- 一条命令要等 CLI 报告开始执行它、之后又回到输入框，或者它以失败结束，才算执行完。有两种情况，排队的点击可能在前一条命令执行完之前发出：一是这一轮还在跑时又输入了一条斜杠命令，CLI 先收下、等这一轮结束才执行；二是 CLI 把一条命令压了几秒以上才开始执行，比如前一条本地命令还没跑完。这时 CLI 里仍按顺序执行，只是前一条命令的输出会归到这次点击的回复里。
- 排队期间会话换了对话、按钮配置变了、点击的人失去操作权限、或 CLI 没接收这条命令，就不再发送，并在会话里发一条说明。对话不变的原地重载（比如 `/restart`）不影响，重载完照常发送。
- 命令会原样输入给 CLI：botmux 自己的命令（如 `/close`、`/restart`）不会被执行；会弹出选择框的命令（比如不带参数的 `/model`）会停在选择框里，请写上参数。
- 只对 botmux 自己启动的本地 Claude Code 会话显示，接管的终端、远程后端和无头会话不显示。按钮和关闭会话一样需要操作权限。
- 不配置就没有按钮，卡片和以前一样。
- Advisor 有单独的开关，不用在这里配置，见下面的「Advisor 选项」。

### Advisor 选项

`claudeAdvisorButton` 打开后（Dashboard「实时卡片按钮」里的「Advisor 选项」，或 `/botconfig set claudeAdvisorButton on`），Claude Code 会话的实时卡上多一个 Advisor 下拉框，只对当前会话生效。默认关闭，不打开就没有这个下拉框。

| 选项 | 作用 |
|------|------|
| 跟随默认 | 不改动，按 Claude Code 自己的设置来（包括 `/advisor` 存下的默认值） |
| 开 · <模型> | 本会话用这个模型当 Advisor。模型用 `claudeAdvisorButtonModel` 设置，比如 `/botconfig set claudeAdvisorButtonModel fable`，默认 `opus` |
| 关 | 本会话不用 Advisor，即使 Claude Code 的默认设置是开着的 |

- 选择保存在会话记录里，这个会话以后每次启动都带上（「开」通过启动参数 `--advisor <模型>`，「关」通过环境变量 `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1`），不会写进 Claude Code 的全局设置，其它会话不受影响。从没选过的会话保持「跟随默认」，和以前一样。
- 会话空闲时，选完立即原地重载（`--resume`，对话保留）。正在跑一轮、有后台任务、或还有没发出的输入时先保存，等这一轮结束自动重载；会话当前没有在运行的进程时，下次启动生效。下拉框下面的说明会显示还在等重载还是等下次启动。
- 每次选择只自动重载一次。重载没能发起或没有生效时，说明会变成「会话下次启动时生效」；想马上再试，在话题里发 `/restart`，或在下拉框里再选一次同一项。
- 「开」用的模型 Claude Code 不接受时（比如模型名写错），进程会启动失败；botmux 会把本会话改回「跟随默认」，接着原来的对话再启动一次（对话保留），并在话题里说明。
- 关掉 `claudeAdvisorButton` 后，卡片上不再有下拉框，正在运行的进程不受影响。之后 `/restart`、CLI 崩溃后的自动重启、新开或恢复会话都按「跟随默认」启动；改思考强度这类原地重载和 botmux 自己做的修复性重启，沿用进程当前的设置。已经选过的值保留在会话记录里，重新打开开关后恢复：进程没在用这个选择的，在下一次空闲时重载。
- 只对 botmux 自己启动的本地 Claude Code 会话显示，需要 Claude Code 2.1.300 或更高版本；接管的终端、远程后端、无头会话和更早的版本不显示。机器人环境变量或启动环境里已经设置了 `CLAUDE_CODE_DISABLE_ADVISOR_TOOL` 时也不显示，因为它优先于卡片上的选择。下拉框和关闭会话一样需要操作权限。
- 在会话里输入 `/advisor` 仍是 Claude Code 自己的命令，会改它的全局默认值。下拉框还在「跟随默认」时，卡片上会显示本会话记录里最近一次 `/advisor` 的结果（「🧠 Advisor 已开启：<模型>」，或 Claude Code 自己的说明）；在下拉框里选过之后以下拉框为准，不再显示这一行。daemon 重启后等情况下，卡片从会话记录末尾往前找最近一次 `/advisor`，最多找 64 MB。
- 以前版本卡片上的「🧠 Advisor」按钮已经去掉；旧卡片上的这个按钮点了只会提示按钮已过期，不会再执行 `/advisor`。

### 改思考强度立即生效

默认情况下，在实时卡上改 Claude Code 的思考强度只保存到本会话，下次重启或冷恢复时生效。打开 `claudeEffortApplyNow`（Dashboard「实时卡片按钮」里的「改思考强度立即生效」，或 `/botconfig set claudeEffortApplyNow on`）后，空闲会话选完就原地重载（`--resume`，对话保留），新强度马上用上。会话还有后台任务、已挂起、刚输入的命令还没执行完、或本来就是这个强度时，只保存不重载。会话正在跑一轮时和以前一样不接受修改，等这一轮结束再选。

### 其它卡片相关开关

| 配置 | 作用 | 默认 |
|------|------|------|
| `writableTerminalLinkInCard` | 卡片里直接放可写终端按钮，看到卡片的人都能操作，只在可信群开 | 关 |
| `privateCard` | 普通群里的 `/card` 改为只给管理员看的静态快照（不会持续更新） | 关 |
| `replyCardActions` | 普通回复卡右下角显示「打开终端 / 切换模型 / 关闭会话」菜单 | 关 |
| `goalStatusCard` | Codex / TRAE 设定原生目标（`/goal`）时，在会话里发一张目标状态卡，原地更新进行中、完成等状态和 CLI 累计时长。开启后从新会话（或会话重启后）生效，关闭后已有的卡立即停止更新 | 关 |

都可以在 Dashboard 改，或用 `/botconfig set <配置> on|off`。

受管的本地 Claude Code 会话可以从回复卡的「切换模型」或话题里的 `/models` 打开同一张模型与思考强度选择卡。卡片同时显示当前观测值和下次启动的选择。设置在下次冷恢复时生效，也可以在空闲时手动发送 `/restart`。重启会停止后台终端任务。自定义模型候选来自 Bot 的 `customModels`，可用的模型与强度组合取决于 CLI 和网关。

## 置顶当前状态卡

开了 `pinStreamingCard` 后，Botmux 会把**当前公开的状态卡**置顶到群顶部，方便随时点终端或关闭会话。

- 每个 bot 单独开，默认关。Dashboard 或 `/botconfig set pinStreamingCard on|off` 修改，已有会话会立即尝试跟着调整。
- 只置顶当前的公开状态卡。选仓卡、私有 `/card`、回复卡、思考过程、关闭卡等都不置顶。
- 飞书的置顶是按群的：一个群里有多个话题或多个 bot 在跑时，可能同时有多条置顶。
- 某个群不想置顶：`/card pin off`；恢复：`/card pin on`；`/card pin status` 会告诉你是 bot 级没开、本群关了，还是正在生效。
- 置顶是尽力而为：失败不影响发卡、关闭、搬迁等任何操作，异常时可能短暂没有置顶或多出一条。Botmux 只会撤掉自己置顶的卡，不动别人或其它应用置顶的内容。

## 回复卡页脚

![回复卡片页脚设置](/img/reply-footer-settings.png)

最终回复卡底部的页脚可以按需显示这些信息，在 Dashboard「回复卡片页脚」里逐项开关：

| 配置 | 内容 | 默认 |
|------|------|------|
| `replyFooterEnabled` | 页脚总开关；关掉时整个页脚隐藏，子项设置保留 | 开 |
| `replyFooterBrand` | 品牌签名（文案可用 `brandLabel` 自定义） | 开 |
| `replyFooterConsole` | 平台控制台链接；仅宿主机开启远程访问并绑定中心平台、且显示品牌签名时出现，关闭后只隐藏该链接 | 开 |
| `replyFooterModel` | 模型名、思考强度、后端规格 | 开 |
| `replyFooterUsage` | 用量信息 | 开 |
| `replyFooterTokens` | 会话累计 Token 消耗与缓存命中率（独立于 `usageDisplay`，不显示上下文占用） | 关 |
| `replyFooterQuotaRemaining` | 5h / 7d 账号额度改为显示剩余百分比（如 `5h 剩98% · 7d 剩17%`） | 关 |
| `replyFooterQuotaReset` | 5h / 7d 账号额度后附带重置倒计时（如 `(4h17m)`、`(2d)`） | 关 |
| `replyFooterTemplate` | 自定义页脚模板（支持 `{model}` / `{cost}` / `{tokensRaw}` / `{cacheHitPct}` / `{quota}` / `{quotaRemaining}` / `{quota5hPct}` / `{quota5hRemainingPct}` / `{quota5hReset}` / `{quota7dPct}` / `{quota7dRemainingPct}` / `{quota7dReset}` / `{waiting}` / `{duration}` / `{extra}` 等占位符；配合 `botmux send --footer-extra` 可传入单条回复自定义信息；收件人固定在末尾） | 关 |
| `replyFooterRecipients` | 收件人及 @ 通知；关掉后页脚不再 @，正文里显式写的 @ 不受影响 | 开 |
| `replyFooterSession` | 会话名；本会话有名字时只显示名字，没有名字时显示会话 ID 前 8 位，发出本会话话题时换回短 ID；没有可用短 ID 时省略 | 关 |
| `replyFooterContextSharing` | 本群漏读提示与历史查阅状态的显示开关（同时控制实时状态卡；群功能为 off 时状态本身不渲染） | 开 |
| `replyFooterVoice` | 语音总结按钮 | 开 |
| `showReplyTiming` | 等待与执行耗时 | 关 |

开启 `replyFooterSession` 后，会话名显示在收件人之前；精简页脚（`replyFooterCompact`）里排在最前。会话名取手动改名（`/rename`、`botmux session rename`、Dashboard），其次是 CLI 为当前原生会话生成的标题；只有首条消息生成的默认标题不算会话名。名字超过 40 个字会截断，Markdown 符号换成全角字符原样显示；本会话有名字时只显示名字，没有名字才显示短 ID，名字和短 ID 相同时只显示一次，没有可用短 ID 时整段省略（精简页脚也一样）。回复发到本会话所在的群和话题以外时把会话名换回短 ID：`botmux send` 用了 `--top-level`、`--into`、`--quote`、`--reply-to`，或 `--chat-id` 指向别的群/话题；定时任务把结果发到指定的群或人；群角色设为私聊回复提问人。没有可用短 ID 时整段省略。注意：oncall 转交、协作建群等功能会把原卡片整段搬到别的群，搬过去的卡片保留原页脚，包括会话名。旁问、进度和折叠回复也遵循页脚设置。报告直投原话题时显示原话题的会话 ID（报告卡不带会话名）；公开发布和中继失败后回发的报告显示发卡会话的 ID。

监听预检没有会话，不显示页脚。非最终回复的自定义卡只按需补充收件人提醒。动态单卡（`replyCardMode: "unified"`）在失败或空回复时，如果没有生成最终回复卡，也不会显示该页脚。

### 用量显示在哪

用量行长这样：`ctx 23% · 5h 18% · 7d 5% · 本轮 ↑12k ↓3k · 累计 ↑1.2M ↓80k · 缓存命中 92%`。缺哪项就不显示哪项。

`usageDisplay` 决定它放哪：

| 值 | 位置 |
|----|------|
| `streaming`（默认） | 状态卡正文，显示完整用量 |
| `footer` | 最终回复页脚，只显示上下文占用和账号配额 |
| `off` | 不显示 |

只影响展示，不影响用量统计。

如果只想隐藏其中的 `5h` / `7d` 账号周期额度而保留上下文与 token 用量，可在 Dashboard「Bot 配置 → 消息卡片 → 卡片内容」关闭「显示账号额度（5h / 7d）」，或执行 `/botconfig set showUsageQuota off`（`bots.json` 键 `showUsageQuota: false`，即时生效）。

### 显示耗时

默认关闭。在 Dashboard「Bot 配置 → 消息卡片 → 任务卡片 → 等待与执行耗时」打开，或发 `/botconfig set showReplyTiming on`（`bots.json` 键 `showReplyTiming`）。打开后，最终回复页脚会显示「等待 3.2 秒 · 执行耗时 23.4 秒」，从新收到的消息开始计。

- **等待**：Botmux 收下消息，到真正交给 CLI 之间的时间，包括排队和冷启动。
- **执行耗时**：交给 CLI 到看到最终输出。Codex App 用它自己的完成时间。

两项都不含飞书投递时间。算不准的情况（重试、旧会话恢复、模型提前用 `botmux send` 发出的消息）不显示，不会瞎猜。

### 在用量行后面追加自己的内容

想在用量行后面加上网关额度、构建状态、值班人？在 bots.json 给 bot 配一个命令：

```json
"cardFooterExtension": {
  "command": "~/.botmux/scripts/quota.sh",
  "refreshSeconds": 60
}
```

命令输出一行一段，或者 JSON `{"segments": ["…", "…"]}`。例如输出：

```
01 5h 2% 7d 2%
02 5h 4% 7d 2%
```

卡片上显示为 `ctx 14% · 01 5h 2% 7d 2% · 02 5h 4% 7d 2%`。

规则：

- 最多 4 段，每段最多 40 个字，按纯文本显示（Markdown 会被转义）。
- 用 `/bin/sh -c` 执行，3 秒超时，stdin 关闭，非 0 退出算失败。环境变量里有 `BOTMUX_LARK_APP_ID`、`BOTMUX_CLI_ID`、`BOTMUX_BOT_NAME`（取 bot 配置的 CLI）。
- 配置后由 daemon 启动时预热，并按 `refreshSeconds`（默认 60，范围 10–3600）在后台定时刷新；未配置时不挂定时器，渲染卡片从不等命令。同一个 bot 的所有会话共用一份结果。
- 失败时沿用上次成功的结果；上次成功超过 10 分钟就不显示。
- 所有 CLI 都生效，显示位置跟着 `usageDisplay` 走，`off` 时一起隐藏。

## 自动恢复失败卡

Claude 普通消息遇到临时的模型故障（连不上接口、DNS 故障、断流等）时，开启了[暂态故障自动续跑](/global-settings#provider-recovery)的 Bot 会自动续跑（默认关闭；关闭时直接出现这张失败卡，标明「未自动续跑」）。如果续到截止时间还是失败，原群（原话题）里会出现一张失败卡，这是这条消息唯一的提示：

- 先 @ 原发起人，再用一句话说明原因（不贴原始报错），附上原消息摘要、时间、续跑了几次、续到几点、上游预计几点恢复，以及为什么在这里停。
- **🔁 重试**：以原发起人的身份重新发这条消息，回复仍回到原群 / 原话题。只有原发起人（仍有对话权限时）或 bot 管理员能点；每张卡只能成功重试一次，之后卡片显示是谁重试的。重发时会提醒 AI 先核对现场，尽量不重复已完成的操作。
- 续跑后一直没结果（终端空闲约 1 分钟）也算失败，不会一直停在「进行中」。
- 发卡时飞书接口也不通的话，会持续补发（最长 24 小时），恢复后只发一张；daemon 重启不会重复发。
- 定时任务失败也会发这张卡，但没有重试按钮，需要时去定时任务里手动再跑一次。

## 停止、重试与花费金额 {#stop-retry-cost}

- **⏹ 停止**：默认就有，只在这一轮还在跑时出现在状态卡上，点了等同按 ^C，会话保留；在话题里发 `/stop` 效果一样。Codex App 会话和开了 `codexRpcInput` 的会话不支持停止，点了只会提示用 `/close`。不想要这个按钮：`/botconfig set hiddenStreamingCardButtons stop`，或在 Dashboard 的「实时卡片按钮」里关掉（见上文[隐藏卡片按钮](#隐藏卡片按钮)）。
- **🔁 重试**：失败卡上默认可用，原发起人或 Bot 管理员能点，见上文[自动恢复失败卡](#自动恢复失败卡)。别的失败或中断的轮次，可以在话题里发 `/retry`。
- **花费金额**：要先在 `bots.json` 给 Bot 配 `pricing`（最简单是 `"pricing": { "usdCny": 7.2 }`，用内置价格表），botmux 才会按 token 用量折算人民币；没配时金额一直是 0。当前版本的金额用于月度预算提醒（`budget`），不显示在卡片上，配置方法见 [花费与预算](/bots-json#budget)。卡片上能看到的是 token 用量行，见上文[用量显示在哪](#用量显示在哪)。

## 用 `botmux send` 发更丰富的消息

agent 用 `botmux send` 发的是独立消息，可以带图片、文件、视频、@ 提及。完整参数见 [CLI 命令](/cli-commands)。下面几种和卡片展示关系最大。

### 自定义卡片

`--card-file` / `--card-json` 可以直接发飞书 interactive 卡片 JSON。

> ⚠️ 自定义卡片**只允许纯展示内容和 open_url 跳转按钮**。会触发回调的控件（带 `value` 的按钮、下拉框、人员选择、日期选择、输入框、表单提交）都会被拒绝，防止伪造交互回调。

### 视频、@、加急与发送前自查 {#send-rich}

都是 `botmux send` 的参数，由会话里的 AI 按需调用，不用开关：

| 想做什么 | 参数 |
|---|---|
| 发带预览的视频 | `--videos <mp4>` 配 `--video-covers <封面图>`，按顺序一一对应，都可以重复 |
| 发自定义卡片 | `--card-json '<json>'` 或 `--card-file <路径>`（只能放纯展示内容和 open_url 按钮，见上） |
| 点名 @ 某人 | `--mention <open_id>`（可重复；Bot 开了 `allowArbitraryMention` 时也能写完整邮箱 / 手机号 / union_id，但对方必须在群里）；`--mention-back` @ 回本轮发消息的人。每条回复必须在 `--mention`、`--mention-back`、`--no-mention` 里三选一 |
| 加急提醒 | `--urgent`（应用内，默认）、`--urgent=sms`、`--urgent=phone`，加急对象是本轮发消息的人，**必须和 `--mention-back` 一起用**。应用要开通对应的 `im:message.urgent*` 权限；短信、电话会消耗租户额度 |
| 发送前自查 | `--dry-run`：把正文按卡片渲染后输出 JSON 和告警，不真的发（不上传图片附件、不解析 @） |

完整参数见 `botmux send --help`。

### 回复卡的语义卡头（`--layout`）

在关键节点可以给回复加一个带颜色和标签的卡头：

```bash
botmux send --layout result --mention-back "构建通过，已发布到测试环境"
```

可选 `result`（结果）、`progress`（进度）、`risk`（需要确认）、`blocked`（受阻）、`handoff`（交接）。不加 `--layout` 就是普通回复卡。对自定义卡片、语音消息不生效。

Dashboard「Bot 配置 → 回复风格」可以调整：是否给 agent 注入这五种写作配方、是否允许 `--layout` 生成卡头、主题（默认 / 极简 / 鲜明），以及每种卡头的颜色和标签。已在跑的会话要重启后才用新设置。

### 在最终答复中显示 Mermaid 图（Linux） {#reply-mermaid}

在 Dashboard 的 **Bot 配置 → 消息卡片 → 任务卡片 → Mermaid 图表** 中，点「检测依赖」会在本机沙箱里试绘内置示例，不读取对话、不上传图片。开关即时保存。修改参数后点「保存参数」，下一次生成答复时生效，无需重启。

![Mermaid 配置示例](/img/reply-mermaid-settings-zh.png)

也可以在 `bots.json` 中手动编辑目标机器人，重启 Botmux 后生效。

也可以用 `/botconfig set` 修改下列字段，例如 `/botconfig set replyCardMermaidMaxDiagrams 8`。

| 配置项 | 默认值 | 范围 |
| --- | --- | --- |
| `replyCardMermaid` | `false` | `true` 或 `false` |
| `replyCardMermaidMaxDiagrams` | 4 | 1–32，每条答复中不同图表的数量上限 |
| `replyCardMermaidTimeoutSeconds` | 10 | 1–60 秒，整条答复共用，含上传 |
| `replyCardMermaidCacheHours` | 168 | 0–720 小时，0 跳过缓存读写 |
| `replyCardMermaidMaxWidth` | 360 | 278–580 px，限制飞书卡片内的 Mermaid 图片宽度，0 恢复全宽。飞书明确拒绝限宽卡片时，自动用原图重试一次全宽卡片。点击图片可预览，调整宽度不影响缓存。持久化主队列（durable primary）只保存一种版式，入队时始终使用全宽图片 |

启用后，飞书最终答复里的顶层 `mermaid` 代码块会在原位置显示为可预览的 PNG。适用于普通话题的 `botmux send --response-kind final`、自动转发的答复和 Codex App 共享对话中的助手正文。保留会话原文、引用的提问、进度消息和普通代码块。自定义卡、文件沙盒与只读隔离会话不启用此转换。

````markdown
```mermaid
flowchart LR
  A[提交任务] --> B{测试通过？}
  B -->|通过| C[发布]
  B -->|失败| D[修改代码]
  D --> B
```
````

![使用示例源码实际渲染的 PNG](/img/reply-mermaid.png)

在运行 Botmux 的 Linux 账户下准备独立的渲染环境。需要支持非特权用户命名空间、`/usr/bin/bwrap`（bubblewrap）、`/usr/bin/node` ≥ 22.13（渲染器固定执行该路径，PATH 里的其他 Node 不会被使用）、Chrome 运行库和所需字体。以下示例使用 Node 22；以 root 运行 Botmux 也支持，渲染进程在命名空间内以非 root 身份运行，Chrome 沙箱保持启用。

```bash
mkdir -p "$HOME/.local/share/mermaid-cli"
cd "$HOME/.local/share/mermaid-cli"
# 安装 npm 依赖时跳过浏览器下载；再用同一缓存目录显式安装 mmdc 默认使用的 chrome-headless-shell
PUPPETEER_SKIP_DOWNLOAD=true \
  npm install --save-exact @mermaid-js/mermaid-cli@12.2.0 puppeteer@25.19.0
PUPPETEER_CACHE_DIR="$PWD/browser" \
  npx puppeteer browsers install chrome-headless-shell
```

安装后可在 Dashboard 的「Mermaid 图表」中点击「检测依赖」试绘验证；它不会上传图片。

渲染器使用独立网络和文件系统，仅挂载系统运行库、字体、Node 与专用渲染环境，保留 Chrome 沙箱。不要在渲染目录放凭据或项目数据。没有可用沙箱时保留源码。使用白底、2 倍缩放，每图上限 16 KiB，整份答复超过 128 KiB 时不转换，同一数据目录最多并行渲染 2 个；两个渲染槽都忙碌时，新的图立即保留源码而不排队等待。相同图表只计一次。超过上限的图、包含外部资源或配置指令的图、未闭合或嵌套的代码块保持原样。渲染失败、上传失败或超时的图保留源码。独立缓存 `mermaid-images/` 按应用与图内容区分，仅保存摘要、时间戳和飞书图片键。缩短有效期也会限制旧缓存。关闭缓存不会删除已上传的图片。`--dry-run` 不执行渲染或上传。

### 在消息里画图表（vega-lite）

正文里的 ` ```vega-lite ` 代码块会渲染成飞书原生图表：

````markdown
```vega-lite
{
  "mark": "bar",
  "data": {"values": [{"day": "周一", "n": 3}, {"day": "周二", "n": 5}]},
  "encoding": {
    "x": {"field": "day", "type": "nominal", "title": "日期"},
    "y": {"field": "n", "type": "quantitative", "title": "次数"}
  }
}
```
````

支持的写法：

- 数据只能用 `data.values` 内联，最多 500 行，值为字符串 / 数字 / 布尔 / null。
- 图形 `mark`：`bar`（只有 x 是数值时画横向条形）、`line`、`area`、`point`、`arc`（饼图；`innerRadius > 0` 是环图）。饼图只写 `theta`（数值）和 `color`（类别），不能带 `x` / `y`，`theta` 不支持 `title`。
- 编码通道：`x`、`y`、`color`（分组）、`theta`；每个通道只认 `field`、`type`、`title`。`x` / `y` 的 `title` 是坐标轴标题，`color` 的 `title` 是图例标题。
- `type: temporal` 不会解析日期，只按给定顺序当类别显示，请先排好序。
- 每张卡最多 5 个图表。整条消息不能超过飞书的 30 KB，放不下时按「图表 → 50 行数据表 → 10 行数据表 → 只留说明」逐级降级。

安全起见，Botmux 只挑认识的字段重新拼图表，`data.url`、`transform`、`params`、`expr`、`signal`、`datasets`、`layer` 等一律拒绝。不支持或放不下时降级成一行说明加原始数据表，stderr 里给出原因，消息照常发出。

**发之前先预览**：`botmux send --dry-run` 不发送、不需要会话，输出 `{dryRun, bytes, fits, diagnostics, card}`，`bytes` 是按飞书真实请求算的大小。它只渲染正文，不上传图片附件、不解析 @、不加页脚。

### 发出去后原地更新卡片（card patch）

`botmux send --card-file/--card-json` 成功后输出 `{"success":true,"messageId":"om_...",...}`。拿着这个 messageId，`botmux card patch` 可以**原地更新**同一张卡，不发新消息，适合做进度卡：

```bash
# 1. 发一张「进行中」卡片，用 jq 取出 messageId
MID=$(botmux send --card-file /tmp/progress.json --no-mention | jq -r .messageId)

# 2. 更新到 50%
botmux card patch --message-id "$MID" --card-json '{"schema":"2.0","header":{"template":"blue","title":{"tag":"plain_text","content":"部署进度"}},"body":{"direction":"vertical","elements":[{"tag":"markdown","content":"进度: 50%"}]}}'

# 3. 完成时再更新一次
botmux card patch --message-id "$MID" --card-json '{"schema":"2.0","header":{"template":"green","title":{"tag":"plain_text","content":"部署完成"}},"body":{"direction":"vertical","elements":[{"tag":"markdown","content":"✅ 已上线"}]}}'
```

- 更新用的卡片和发送时一样要过安全校验（纯展示 + open_url）。
- 示例里 `send` 带了 `--no-mention`：每条回复都要在 `--mention` / `--mention-back` / `--no-mention` 里选一个，否则会被拦下（exit 2）。
- bot 身份从当前会话取。消息已撤回、没权限、目标不是卡片等错误会原样报出（exit 1）；参数错误 exit 2。成功时 stdout 只有一行 JSON。

## 签名按钮：点击者以自己的身份开始一轮（集成方）

本机的集成程序可以让机器人往群里发一张**一次性按钮卡片**。谁点了按钮，这一轮就算谁发起的，和他自己发了一条消息一样。开了 `triggerUserAuth`（`credentialSource: local`）时，凭证也按点击者签发，不会退回会话 owner。

### 怎么发

调用 daemon 的本机 IPC 接口 `POST /api/cards/click-turn`（和 `/api/sessions/spawn` 用同一套本机 HMAC 认证，不是公开接口）。请求体：

| 字段 | 说明 |
| --- | --- |
| `prompt` | 必填。点下去后作为这一轮的用户输入，最长 1500 字 |
| `chatId` / `sessionId` | 二选一。打到某个群的群聊会话，或某个已有会话 |
| `postChatId` | 卡片发到哪个群，默认同 `chatId`；只给 `sessionId` 时必填 |
| `workingDir` | 可选，必须是已存在的绝对路径。点击会新建会话时必填 |
| `chatType` | 可选，`group` 或 `p2p` |
| `ttlMs` | 可选，1 分钟到 7 天，默认 1 小时 |
| `buttonLabel` / `title` | 可选 |

成功返回 `{ ok, messageId, exp }`；机器人不在目标群时返回 403 `bot_not_in_chat`。

### 安全规则

- 按钮内容由 daemon 签名，**每个按钮只能用一次**；篡改、过期、重复点击都会被拒绝，重启后也不能再用。
- 点击者要同时满足：能和机器人对话、有操作权限（管理员）。只有对话授权的人点不了；开了 `restrictGrantCommands` 时，只靠单人授权（本群访客 `chatGrants` 或全局访客 `globalGrants`）获得对话权的人也点不了，整群放开的成员不受这条限制。
- 机器人或应用点击不会开启新一轮，也不会改用 owner 身份。
- `sessionId` 只匹配本机器人当前活跃的会话，找不到就拒绝，不会另开。`chatId` 对应的群还没有会话时，会新建一个，owner 是点击者；已有会话的工作目录和签名不一致时拒绝。
- 新建会话没签 `chatType` 时按群聊处理；私聊需要显式签 `p2p`。
- 开了跨人插话（`crossPrincipalInterruption`）或按人分道的会话，点击会被直接拒绝并提示原因。

点击后飞书先提示「正在开始」，CLI 真正收下输入后，群里再发「已按你的身份开始」；投递失败会撤回这一轮的改动并发失败说明。

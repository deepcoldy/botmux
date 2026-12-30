# 多话题协作模式

<video src="img/video-v4-multibot.mp4" controls preload="metadata" style="width:100%;border-radius:8px"></video>

把一个大任务交给主 bot，它会：

- 把任务拆成几个子项目；
- 在群里为每个子项目开一条**子话题**，派一组 bot 进去并行干活（常见搭配：一个写代码、一个 review）；
- 用一张**飞书任务清单**当大家共享的进度板；
- 等各组干完，把结果收齐、汇总给你。

一个普通群就变成了并行工作台。它建立在 [多机器人协作](/multi-bot) 之上。

![多话题协作 · 飞书任务面板当共享进度板](https://magic-builder.tos-cn-beijing.volces.com/uploads/1780419243796_multitopic-board.png)

## 什么时候用它

| 你的需求 | 用什么 |
|---|---|
| 一个长期项目，要**多个 bot 分工**、各自在独立话题里推进，主 bot 持续跟进并最终验收 | 多话题协作（本页） |
| 只是把下一步或一个专项交给另一个 bot | 在当前话题里直接 @ 它接力（见 [多机器人协作](/multi-bot)），**不会**新开话题 |
| 一个有边界的多步任务，跑完就结束、产出一份交付物（如「调研后出报告」） | [Workflow](/workflow) |
| 想在群里置顶一张卡，集中显示目标、待办、阻塞和各子任务状态 | [项目进度卡](/project-card)（可以和本页叠加用） |

## 怎么用

跟主 bot 说一句就行，比如：

> 「用多话题协作模式，把 ×× 拆成几个子项目并行做」
>
> 「你来当编排，协调几个 bot 并行推进这个需求」

接下来主 bot 会按这个顺序走：

```
你提需求
  │
  ▼
① 主 bot 拆子项目，发一版「子项目 ↔ bot」分配方案 ──► 等你确认（可改、可手动指派）
  │
  ▼
② 建飞书任务清单，每个子项目一条任务，并把你加为成员 ──► 你在「飞书任务」里就能看到
  │
  ▼
③ 每个子项目开一条子话题，把对应 bot 拉进去开干
  │
  ▼
④ 子 bot 干完：在任务清单里标完成，再把回报发回主 bot 的话题
  │
  ▼
⑤ 主 bot 收齐结果，推进下一批（有依赖的话），最后给你一份总汇总
```

你全程只需要三件事：**说需求 → 确认分配 → 看进度 / 收结果**。开话题、分工、互相回报都在 bot 之间自动完成。没经过你确认，主 bot 不会建进度板，也不会派活。

## 开始前准备

- **把要参与的 bot 拉进这个群**，并确保它们能被 @ 到（见 [多机器人协作](/multi-bot)）。主 bot 派活前会先查一遍群里有哪些可协作的 bot。
- 其余的不用预先配置：在哪个仓库干活，主 bot 派活时会替每个子 bot 定好工作目录，子 bot 起会话后直接进目录，不会弹「选仓库」卡。如果某个子 bot 已经配了默认工作目录，或它自己在这个群绑了 [OnCall](/oncall)，主 bot 可以不替它指定，它直接用自己的目录。

## 协作过程中

| 想做什么 | 怎么做 |
|---|---|
| 看整体进度 | 打开飞书任务里的那张任务清单；或打开下面的「任务树卡片」 |
| 看某个子项目的细节 | 点进它的子话题，和平常一样看 bot 干活 |
| 调整计划、改派、追问进展 | 在**主 bot 的话题**里跟它说，它会把话转进对应子话题 |

小提示：子 bot 的会话只在自己的子话题里。主 bot 跟子 bot 说话也会进对应子话题，不会在主群里 @ 它（在主群 @ 只会另起一个没有上下文的新会话）。

## 任务树卡片（可选，默认关闭）

开启后，主 bot 第一次派活时，会在它自己的话题里发一张**任务树卡片**：每个子话题占一行，显示状态、最后一句进展和「打开话题」链接。之后子话题被接手、回报、完成或失败时，这张卡会**原地更新**，不会刷屏。

卡片上的状态：

| 状态 | 含义 |
|---|---|
| 🔵 在跑 | 子 bot 正在干活 |
| 🟠 等人 | 卡住了，需要有人处理 |
| 🟢 已完成 | 子项目完成 |
| 🔴 失败 | 子项目失败，或派发没成功 / 子 bot 迟迟没接单 |
| ⚪ 已派发 | 已派出，还没被接手 |
| ⚫ 已关闭 | 子话题已关闭 |

review 类子话题会带「［审查］」标记。卡片头部还可以显示需求 ID 和需求链接。

**怎么开**：Dashboard「全局设置 → 通用设置 → 多话题协作」，打开「派发子任务时发送任务树卡片」。前提是「启用多话题协作」已打开。

- 改完约 2 秒生效，不用重启。
- 运行在沙箱里的会话，要从下一个新会话开始才完全按新设置走。
- 关着时，不发卡片，派活行为和没有这个功能时完全一样。
- 部署环境也可以设环境变量 `BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED=true`，环境变量优先于 Dashboard 设置。

## 开启与关闭多话题协作

多话题协作**默认关闭**。需要时，在 Dashboard「全局设置 → 通用设置 → 多话题协作」打开「启用多话题协作」，从下一个会话开始生效，不用重启。升级前已在配置里显式写过 `multiTopic.enabled: true` 的环境会继续保持开启，不受默认值变化影响。

开启后，bot 会拿到编排技能（`botmux-orchestrate`）并可以新开子项目话题。关掉以后：

- bot 不再拿到编排技能（`botmux-orchestrate`），也就不会主动开子话题；
- 新开子项目话题会被拒绝；
- 往**已有**话题追加内容仍然可用，普通的 bot 接力不受影响。

部署环境也可以设 `BOTMUX_MULTI_TOPIC_ENABLED=true` 强制开启、`=false` 强制关闭，环境变量优先于 Dashboard 设置。

## 进阶：命令参考

这些命令主要由 bot 自己调用，一般不用你手动敲。想了解或排查时可以参考：

| 命令 | 作用 |
|---|---|
| `botmux dispatch --title "<标题>" --bot-app <应用ID[:角色]> --brief-file <文件>` | 新开一条子项目话题，把 bot 派进去；`--bot-app` 可重复写多个 |
| `botmux dispatch ... --repo <目录>` | 新话题单 `--bot-app` 由目标 daemon 校验并锁定绝对目录，可同时指定 `--model`。经典 `--bot` 使用话题内的 `/repo` |
| `botmux dispatch ... --repo <目录> --standby` | 只把 bot 拉起来、定好目录待命，不派具体任务 |
| `botmux dispatch --into <话题根消息ID> --bot-app <应用ID> --brief "<内容>"` | 往已有子话题追加一条（追问、补任务、激活待命的 bot） |
| `botmux dispatch ... --kind review` | 在任务树里把这个子话题标成「审查」（默认是任务） |
| `botmux dispatch ... --task-id <需求ID> --task-url <https 链接>` | 把需求 ID / 链接显示在任务树卡片头部 |
| `botmux dispatch ... --model <模型> --reasoning-effort <强度>` | 为单个 `--bot-app` 的新话题指定模型和推理强度。双方 daemon 需支持三阶段直连；目标 CLI 需支持所选规格 |
| `botmux dispatch tree [--root <派发根消息ID>] [--json]` | 手动刷新任务树卡片，并打印文字版；`--json` 输出结构化任务树（节点、状态汇总、需求）；`--root` 只看一个子任务，文字版与 `--json` 都适用——卡片开关关闭时文字版也只读过滤并在末尾附开启提示，派发根不存在时非 0 退出；不带 `--root` 的纯文字命令在功能没开时只提示开关位置，`--json` 任何时候都可只读查看任务树 |
| `botmux report --status <状态> "<进展>"` | 子 bot 把进展发回主 bot；状态可选 `pending` `in_progress` `blocked` `completed` `failed` |

直连派单的根消息同时是首轮 kickoff。Worker 启动后，CLI 用目标 Bot 查询一次话题 ID。普通群中根消息尚无话题回复时，回执可以返回 `success: true` 和 `threadId: null`。无 `--repo` 的模型派单支持默认的 relay 投递及任务树参数；带 `--repo` 时使用默认任务树设置。完整参数用 `botmux dispatch --help` 查看。

`botmux dispatch tree --json` 向 `stdout` 输出脚本可直接消费的结构化任务树：

```json
{
  "success": true,
  "sessionId": "sess_...",
  "title": "编排会话标题",
  "requirement": { "id": "REQ-1", "url": "https://..." },
  "summary": { "total": 2, "running": 1, "waiting": 0, "done": 1, "failed": 0, "dispatched": 0, "closed": 0 },
  "nodes": [
    { "dispatchRoot": "om_...", "title": "子任务", "kind": "task", "state": "running", "otherMachine": false, "lastLine": "已接单", "updatedAt": "2026-11-03T01:00:00.000Z", "targetChatId": "oc_...", "threadId": "omt_..." }
  ],
  "card": { "enabled": true, "posted": false, "messageId": null }
}
```

`summary` 始终包含全部状态计数（没有的为 0）；`--root <om_...>` 只保留一个子任务并重算 `summary`。`requirement` 为可选字段；`nodes[]` 每项中的 `lastLine`、`updatedAt`、`targetChatId`、`threadId` 为可选字段。JSON 视图只读取任务树数据，不包含宿主机配置或凭据；任务树卡片开关关闭时也能读取，此时 `card.enabled` 为 `false`，若 daemon 返回提示则附带 `card.hint`，且不会发卡片或写卡片记录。

连接旧版 daemon（忽略 `includeTree`、未返回 `tree`）时，`--json` 向 `stdout` 输出降级结果而不会伪造节点（传 `--root` 时则以 `errorCode: "tree_unavailable"` 非 0 退出）：

```json
{
  "success": true,
  "sessionId": "sess_...",
  "enabled": true,
  "text": "...",
  "nodes": [],
  "nodeCount": 2,
  "partial": true,
  "reason": "tree_unavailable"
}
```

降级结果中 `hint` 与 `text` 仅在 daemon 返回时出现，`nodes` 保持数组类型（`[]`），daemon 上报的节点数放在 `nodeCount`。失败时向 `stderr` 输出 `{ "success": false, "errorCode": "...", "detail": "..." }`（`stdout` 为空）并以非 0 退出。

## 进阶：派活时用谁的身份

如果 bot 开了按人授权（`triggerUserAuth`，即 lark-cli 等工具按「本轮发消息的人」的个人授权执行），主 bot 用 `--bot-app` 派活时，会把**当前这一轮发起人**的身份一并交给子 bot。几条规则：

- 子 bot 那边仍会自己核对：这个人在它的应用下是否对得上、是否在群里、是否授权过对应工具。
- 只有真人发起的当前这一轮才能带身份。如果这一轮已经结束，需要带身份的派活会直接被拒绝（错误码 `dispatch_turn_unproven`），不会悄悄当成「没身份」派出去。
- 不会用会话 Owner 或之前发过消息的人顶替当前发起人。普通的 bot 消息也不会因此获得真人权限。
- 想让子 bot 帮人建定时任务，需要额外加 `--delegate schedule:create`，并且宿主策略允许，详见 [定时任务](/schedule)。

> 相关：[多机器人协作](/multi-bot) 是它的基础；用 [角色与团队](/roles) 给 bot 设角色（谁写、谁 review）。

### 多个 Bot 在同一工作话题协作

使用 `--bot-app` 核验回报时，主控和目标 daemon 须属于同一套 Botmux 部署（fleet），并能读写同一个 Botmux 数据目录（`SESSION_DATA_DIR`）。目标 daemon 核验回报者的当前轮次并将结果写入该目录；主控 daemon 从中读取结果，发布正文并刷新任务树卡。

在飞书群的主控会话运行以下命令。每个 App 单独接单；群顶层只有一个工作话题根，开启任务树卡片时还会出现一张按目标分行的汇总卡。

```bash
botmux dispatch --shared-thread review-42 --title "评审 #42" \
  --bot-app cli_a:正确性 --bot-app cli_b:兼容性 --brief-file ./brief.md
```

同一来源会话重跑相同命令，可恢复未完成的派发并读取各行回执；同一键修改简报、目标、角色或目录会报冲突。等待接单超时后重试会核实原 kickoff。目标须在线且支持共享协议。要为稳定 App 指定工作目录，可加 `--repo /absolute/path`；沿用目标 Bot 的目录和来源授权。单独使用 `--bot ou_xxx` 的兼容批次只提供投递回执。

目标 Bot 在收到任务的回合按简报中的 run 和 row 回报。每次新进展取新报告 ID；重试同一次回报用原 ID 和原正文。

```bash
botmux report --shared-run RUN_ID --shared-row cli_a --report-id final-1 \
  --status completed --content-file ./result.md
```

状态支持 `in_progress`、`blocked`、`completed` 和 `failed`。目标 daemon 保存结果后，主控 daemon 在工作话题发布正文；回执的 `pending` 表示正文尚待发布。已完成或失败的行保留终态。任务树开关关闭时返回 `card: "disabled"`。默认只公开回报；创建时加 `--result-delivery publish-and-relay` 可同时唤醒原主控会话。回执分别记录正文与主控投递结果。旧版单任务的 `report --dispatch-root` 继续使用原协议。

#### 测试群验收

1. 开启任务树卡片，使用上面的双 App 示例，换一个新的请求键，并加上 `--result-delivery publish-and-relay`。
2. 让 A 在接单回合报告 `completed`，B 在自己的接单回合报告 `blocked`。检查群里有一个工作话题和一张顶层卡，卡上分两行显示 A、B 各自的状态，两份报告正文都出现在同一个工作话题中。
3. 打开原主控会话，确认两份报告均作为新输入送达。话题内出现正文可验证公开发布，原主控收到新输入可验证回注。

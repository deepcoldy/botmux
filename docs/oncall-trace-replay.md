# Oncall Trace 回放证据

每个已绑定值守群的会话有独立的 Trace 目录。Bot 配置中的 `defaultOncall.traceDir` 指定归档根目录。

## 工具调用与工作区

从 `events.jsonl` 的 `turn` 事件读取工具文件。有 `toolFilesIndex` 时，该索引包含这一轮已归档工具文件的完整列表，事件内的 `toolFiles` 保留前 100 条以兼容旧读取器。Claude Code 和 Codex 的 transcript 每轮最多归档 256 次调用。`toolFilesOmitted` 统计已识别但未能从事件或索引访问的调用。扫描窗口、转录文件边界或写入异常可能导致更多证据缺失，这些情况通过 `toolFilesTruncated` 标出，扫描范围外的调用无法计数。

启动的 Git 版本见 `meta.json` 的 `startVersions.versionsFile`；轮次版本见事件的 `repoVersionsFile`。有未提交改动的仓库使用 `changesFile` 引用单独的 `changes/*.json`。先检出文件中的 `head`，应用 `diff`，再按 `untracked` 中的相对路径、内容和可执行位还原未跟踪文本。补丁反映工作树相对 HEAD 的最终内容，包含已暂存和未暂存改动。先核对 `incomplete` 再使用补丁，脱敏后的补丁可能无法直接应用。

每仓库的变更工件约限 512 KiB。Linux 会校验打开文件的实际路径，每个未跟踪文本限 64 KiB，最多尝试 128 个路径。其他平台遇到未跟踪文件会标记 `incomplete`。二进制文件、被忽略的文件、子模块内部的未提交内容和非普通未跟踪文件没有内容快照。检测到脱敏、超限、读取失败或两次采样之间的改动时，清单标记 `incomplete`。工作区仍可能在采样时发生写入，Git 版本记录以实际采样时刻为准。轮次 Git 清单异步落盘，短时间内可能尚不可读。

## 捕获 bytedcli 返回

在 bot 配置的工作目录/Oncall 设置里打开「归档 bytedcli 执行证据」（等价于在 `bots.json` 的 `defaultOncall` 中加入 `"traceBytedcli": true`）。默认关闭。读取新配置后，符合条件的新启动本地会话会把专用包装放到执行 shell 工具的进程 PATH 前面，包括本机 RPC app-server。

`bytedcli/*.json` 记录 daemon 证明的轮次、命令参数、起止时间、退出码或信号，以及管道或重定向前的 stdout 和 stderr。包装转发原始字节，归档使用单独的脱敏副本。每个流最多保留 256 KiB 的 UTF-8 前缀，工件整体限 1 MiB，并记录已读取的流字节数和截断标记。

证据先在 daemon 内存中按轮次和派发次数暂存，轮次结算并通过保护检查后才落盘。事件中的 `bytedcliFilesPrefix` 指向文件名前缀，`bytedcliFilesCount` 和 `bytedcliFilesOmitted` 给出已写入和已知未写入的数量。每轮暂存上限为 256 条或 16 MiB，daemon 总暂存上限为 64 MiB。daemon 重启会丢失尚未结算的暂存证据。已结算轮次拒绝迟到的证据。

包装覆盖经 PATH 执行的 bytedcli。交互终端和 stdout/stderr 合并到同一目标时沿用原文件描述符，以保留终端行为和合并输出顺序。单个终端流会在证据中标为省略。已经运行的进程需要在下次新启动时获取 PATH，接管已有进程、远端后端、受保护会话和身份接管或 broker 管理的 bytedcli 不使用包装。归档要求当前轮次的进程血缘可验证，并且已有的隔离策略允许访问本地 daemon。证据请求失败时，命令仍返回实际退出状态。后台子进程若继承捕获管道，包装会等待它们关闭管道；信号会记在证据里，SIGPIPE 的 shell 退出状态为 141。

## 卡片反馈和结案后的人工讨论

读取 `events.jsonl` 时请继续读到文件末尾。会话进入 `closed` 后仍可追加以下证据，`meta.json` 保持 `schemaVersion: 1`，结案时间和轮次数不变。

- `feedback` 来自已成功保存的卡片反馈。用 `deliveryId`、`turnId` 关联回复，用 `feedbackId`、`revision` 去重。修改会新增一行，`supersedesFeedbackId` 指向同一操作人之前的反馈。不同操作人的版本号可能相同。事件保留 `at`、`result`、`semantic`、`reasonKey` 和可选的 `commentText`。评论先脱敏，最多保留 8 KiB，裁剪时 `commentTruncated` 为真。不写入操作人身份或回调原文。归档异步执行，失败不影响卡片回执。
- `thread_followup` 指向 `artifact` 指定的相对路径 `followups/<sha256>.json`。每批按时间排列的 `messages` 仅含消息 ID、时间、脱敏文本和可选截断标记。事件中的 `count`、`from`、`through` 为本批数量和首末时间，`truncated` 表示扫描或内容受限，`final` 表示终采。无新增且未截断时只更新游标。讨论是人工补充材料，不能据此推定卡片反馈或问题解决。

话题补采与普通群聊补采分别授权，默认都关闭。确认话题讨论可以归档后，在 `bots.json` 的 `defaultOncall` 内加入以下字段。也可通过现有 Trace 设置接口提交同名对象，旧客户端省略此字段时保留原配置。

```json
{
  "traceThreadFollowup": {
    "enabled": true,
    "delayHours": 24,
    "maxMessages": 50,
    "maxBytes": 131072
  }
}
```

只需要明确设置 `enabled`。其余字段的默认值如上，均为整数。延迟允许 1–72 小时，每批最多扫描话题尾部 1–200 条消息，另取一条判断是否截断。单批文件限制为 1024–1048576 字节，每条正文最多 8 KiB。优先保留较新的结论。无效配置不会授权读取。

已启用 Trace 且已绑定值守群的话题会话在结案时立即补采一次，到达延迟窗口后再终采一次。机器人只读经根消息确认的原生话题，收录最近一轮结束或恢复会话之后、窗口截止前的人工文字和富文本，排除已知轮次输入、机器人、卡片和撤回消息。不开启整群回退，不补扫开关启用前已结案的历史。保护状态、解绑、关闭配置或恢复会话会阻止在途结果落盘。

`meta.json.threadFollowup` 记录阶段、截止时间、下次尝试时间、失败次数和已采消息 ID 的摘要。守护进程每分钟检查最近 4 天内结案的会话，重启后按游标恢复。每阶段请求失败最多尝试 3 次，分别等待 5、10 分钟，初采重试不超过终采窗口。终态 `done` 或 `failed` 不再请求。过期清理覆盖反馈和讨论文件，重新激活会话不会补回已过期的讨论。

### 普通群聊（没有话题）

只需在 `bots.json` 对应机器人的 `defaultOncall` 中加入 `"traceChatFollowup": { "enabled": true }`。此项和 `traceThreadFollowup` 独立，采用相同的参数范围和条数、字节限制。话题读取失败时不会改读整个群。

- 仅对绑定值守群的 `scope: "chat"` 会话生效。会话结案时开始补采，无需群成员 @ 机器人。只读取机器人最后一次确认回复送达之后的普通群消息。优先用该轮同一次投递的最终消息回执时间，缺少回执时间时用该轮确认已送达的结算时间。最后一轮未送达则不读。
- 默认在回复送达 24 小时后截止。若同群下一次值守会话更早开始，提前截止，排除新会话及其触发消息。若结案时已过窗口，只执行终采。截断后无法核实下一会话触发消息的边界时，仅记录截断标记。
- `chat_followup` 事件和 `thread_followup` 采用相同的文件格式。进度记在 `meta.json.chatFollowup`。普通群聊可能混有无关讨论，回放时请标为“同期群聊”，不要将其直接当作本次告警的结论。

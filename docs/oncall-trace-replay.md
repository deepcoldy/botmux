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

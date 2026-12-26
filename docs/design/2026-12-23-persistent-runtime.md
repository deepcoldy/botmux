# 源码部署的持久运行目录

开发 worktree 可以被归档删除，而 daemon 会在收到新消息时才从磁盘加载 worker。仅检查 daemon PID 和飞书连接，无法发现运行文件已经消失。

源码态 use:here、start 和 restart 在修改全局 wrapper 或 fleet 之前，将编译产物、运行依赖及部署验收所需文件复制到 ~/.botmux/releases。目录按构建 ID 和源文件清单指纹区分；复制、构建一致性检查完成后才原子发布。node_modules 的 symlink 被物化，发布目录不依赖开发 checkout 或共享依赖目录。原目录变化会生成新副本；同一源清单认领后直接重启复用该副本，现有部署验收仍绑定实际运行的候选目录。

Linux 依赖目录复制优先使用 GNU cp -a --reflink=auto，避免 Node 递归 cpSync 的逐项开销；不支持或复制失败时删除部分目标并回退 cpSync，非 Linux 始终使用 cpSync。指向普通文件的外部 symlink 也物化为文件。所有复制后端共享同一个 afterCopy 测试边界，竞态与信号用例不依赖某一种实现。

复制失败、构建漂移和已发布副本变化均拒绝部署。验收完成及修改 wrapper/fleet 的锁内再次检查完整副本，覆盖长验收期间的依赖变化。目录的指纹保留 inode 和权限，文件的稳定指纹包含大小、mtime 与 ctime；已排除的依赖缓存创建不改变指纹。对处于文件系统同时间戳改写窗口内的文件，manifest 另存内容 SHA-256；窗口内后续检查重读这些文件。窗口过期不等于证据消失：第一次过期检查仍须完成内容比对，全部成功后才原子退休相应检查项，失败或崩溃都不退休。窗口后的新改写必须推进不可由 utimes 回拨的 ctime。源目录在复制结束时会重读其全部窗口内文件一次，副本日常复用不做全树内容读取。目标目录创建后通过 realpath 再次检查位置，不能经父级软链落回开发目录。

重新执行 CLI 前捕获自动启动代际，并通过仅用于此次交接的环境变量传给子进程。子进程使用原始代际，随后删除该变量；传入值只允许比当前代际更早，防止较晚的旧部署覆盖新目标。

manifest 记录规范化 sourceRoot 与 staging 时的有效源码版本。本地更新只有在源目录仍是合法 botmux git checkout 时才映射回源目录，绝不对不可变副本运行 git/build；源删除后明确保持不可更新。Desktop 的两条 bundled ownership 判断只接受合法 manifest 指向当前 bundled 源的 release 入口。版本展示在源存在时继续跟踪 Git tag/HEAD，源删除后回退到 manifest 快照，其它 botmuxVersion 消费者也读取该快照。

不会覆盖已有副本，也不会自动清理旧副本：现有 worker、hook 和延迟启动的子进程可能仍引用它们。旧版本的清理必须在所有引用退出后另行处理。staging 使用带进程 PID 与 fleet-stable durable birth identity 的 owner 记录；共享的 SIGINT/SIGTERM 处理器做清理并保留到排队信号可处理，re-exec 在 spawn 前让出一次事件循环以阻止迟到子进程。SIGKILL 等留下的孤儿只在 PID 已死，或记录/当前身份均可证明 PID 复用且明确不同时由后续 staging 回收；未知、raw Darwin 时区身份和活跃进程均保留。

发布副本拒绝主构建、直接清理 dist、dashboard bundle/watch 和 SDK/包构建入口，避免在运行目录内再次构建先删掉线上文件。

status 检查已核验 supervisor 对应的入口文件；supervisor 每 30 秒检测一次，并仅在缺失集合发生变化时记录错误或恢复。检查列表由共享 ENTRY_SCRIPT 注册表生成并包含 cli、dashboard、条件入口和 runner，而不是手写五项；告警语义限定为入口文件缺失，不声称覆盖所有 import。源码 JS、直接 Bun TS 和单文件二进制分别检查真实磁盘入口；不向编译态虚拟文件系统写入内容。

影响面是源码态所有 CLI、tmux/hc 后端、恢复会话及 fleet 的共享启动入口；无会话数据格式变更。编译版的启动和安装方式保持现有行为。Paseo 可以继续归档开发 worktree，持久运行目录位于其管理范围之外。

回归验证包括删除开发 checkout 后执行已发布 worker、共享依赖修改不影响已发布副本、认领/重启复用、缺失与构建漂移拒绝、文件消失/恢复的假时钟序列，以及已有 fleet 和 binary wrapper 测试。

## 验证结果

- `bun run build` 通过，类型检查 2,236 个文件无错误。
- Node/Vitest 定向运行 12 个文件、233 项全部通过，涵盖部署门禁、wrapper、自动启动代际、fleet 与测试围栏。
- `bun run test:bun --files-from /tmp/botmux-persistent-runtime-bun-files.txt`：3 个目标文件全部通过。
- 变异复验：移除完整副本检查、路径包含检查、依赖链接转换、自动启动代际传递与文件缺失检测后，10 个行为用例失败；恢复守卫后通过。dashboard watch 的清理保护移除时，发布资源删除的用例失败。

异常场景验证覆盖人工取消/配置修改、多步复制半完成、健康轮询与长等待交叠。发现并修复：验收后依赖变化仍被接受、重新执行导致自动启动代际快照过晚、缓存首次创建被误判、父级软链将发布目录放回 checkout、发布目录删除或替换后校验降级、外部 workspace 包的命令链接断开，以及直接 dashboard 构建先删除发布资源。对应真实组件探针已转换为行为回归用例。

### 2026-12-24 合并验证

已合并 master `42737cd4c`，无冲突。个人定时投递修复已由 master 收录，当前差异仅涉及持久部署与运行文件检查。

- `bun run build` 通过，类型检查 2,261 个文件无错误。
- Node/Vitest 同一组 12 个文件、233 项全部通过。
- Bun 同一组 3 个目标文件全部通过。

### 2026-12-24 完整性与生命周期修复

- `bun run build` 通过，类型检查 2,262 个文件无错误；`test/test-hygiene.test.ts` 28/28 通过。
- 定向 Vitest 12 个文件、241 项全部通过，包含 `desktop-zero-bot-cli.integration` 6/6、持久部署/Desktop ownership、更新与版本、健康入口和原部署门禁。
- Bun 定向 8 个文件全部通过，包含同一 Desktop 集成文件与 persistent-runtime-boundaries；全仓 Bun 选择器守卫通过。
- 真实完整源码 staging/claim 成功；release 的更新解析回到合法源 checkout，源/发布版本一致。Linux 快速复制将本机 Node staging 从约 25.4 秒降至 8.46 秒；普通文件外部 symlink 在源和原文件删除后仍可执行。
- 真实 OS 信号验证：re-exec 与 claim 在 queued SIGTERM 后以 143 退出，分别无迟到 marker、无 wrapper 写入；SIGKILL 留下的部分 staging 在下一次运行被回收，活 owner 与不可证明身份均保留。
- 假时钟验证：源与副本的同元数据改写不仅在窗口内拒绝，在窗口过期后仍拒绝；恢复正确内容后才原子退休检查项。Darwin raw 时区身份变化不会误删活 staging，稳定且不同的 PID 复用身份仍可回收。
- 变异复验覆盖内容读取、过期读取、路径包含、两条 Desktop ownership、更新 sourceRoot、版本动态跟踪与快照、Dashboard 健康入口、孤儿回收、re-exec/claim 取消让步及普通文件复制；移除守卫均咬红，恢复后通过。异常场景复核还覆盖半完成复制重试、provider 长等待与配置漂移、autostart 代际交接、健康轮询和长操作交叠，最终无遗留正确性问题。

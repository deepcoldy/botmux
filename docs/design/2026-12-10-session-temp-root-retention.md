# 会话临时目录位置与保留策略

日期：2026-12-10

## 目标与默认兼容

- `sessionTmpRoot` 是机器级可选配置，把一个会话的临时工作区从固定的
  `~/.cache/botmux/session-tmp` 移到已存在、可写的数据盘目录。
- 未配置、空白或显式填写默认路径都表示历史默认行为；Dashboard 与 CLI 对默认路径
  保存为“未设置”，不会在 `config.json` 留下等值字段。
- `sessionTmpIdleMaxDays` 缺省或为 0 时关闭休眠会话回收。既有 active 会话仍全部
  受保护，现有孤儿目录的 grace、进程引用和 detached-tree 语义不变。
- 只有实际启用自定义 root 的会话才在现有 `Session` 整行 JSON 中新增可选
  `sessionTmpRoot`；default-only 行不写这个字段。无需 SQLite schema migration。

## 路径、固定与历史边界

- 接受的写法与 `worktreeRoot` 一致：绝对路径或 `~/` 开头。运行时展开 `~` 并用
  `resolve` 规范化，短别名仍是 `sha256(resolve(cacheRoot)).slice(0, 8)`。
- Dashboard 与 CLI 共用写入校验：目录必须已存在、当前用户私有（0700）、可写且
  可进入；拒绝文件系统根目录，拒绝默认/当前 BOTMUX_HOME（含符号链接指向它们）
  及其后代。普通非空目录拒绝；空目录首次使用时写入 0600 专用标记，之后凭标记
  接受非空目录。这样 sweep 不会把任意已有目录当成 Botmux 存储。
- 自定义根目录在运行时消失、权限/所有权不合格时，`ensureSessionTempDir` 直接
  抛错；绝不自动创建挂载点，也绝不静默回退到默认根盘或 `/tmp`。历史默认根目录
  仍按历史行为自动创建，且作为 legacy 路径不参与新的自定义边界拒绝。
- `Session.sessionTmpRoot` 在 daemon fork 边界固定 backing root，经 worker init
  传递；worker 进程内的模块级 override 使每次 CLI respawn、bytedcli 身份发布、
  alias 与 TMPDIR 始终使用同一根，不受后续全局配置翻动影响。旧树仍存在或本次是
  warm reattach 时保留 pin；正常 close/idle detach 后旧树已不存在，下一次非 warm
  resume 选择当前配置并轮换持久化 pin。这样 A → B 后 B 已有树又会继续固定 B。
- 首次启用自定义配置时，已有默认 scratch 的 active 会话固定默认根，避免 warm
  pane / mount 仍指向旧目录；没有既有 scratch 的会话使用新根。正常关闭或显式
  休眠回收后，下一次恢复才使用新根。
- `sessionTmpRootHistory` 只在写入/切换自定义 root 时累积，清空当前 root 也不清
  历史。close 与 sweep 合并会话固定根、当前根、历史自定义根和历史默认根，按
  lexical/physical 路径去重，因而 A → B → C 不遗留 A。
- 手改配置时，存在但非法的当前 `sessionTmpRoot`（相对路径、错误类型等）会
  fail closed；不会静默变成递归删除的默认根。配置读取/JSON 暂时失败沿用
  readGlobalConfig 的 last-valid 投影。无效历史项只跳过，不扩大删除范围。
- `sessionTempDirWithoutAlias` 仍使用同一份已固定/已配置 backing root，只绕过不可信
  的 `/tmp/bm<uid>` hub；不会借 fallback 改写到默认目录。
- 环境脱敏同时识别当前 backing root、默认 cache 布局和
  `/tmp/bm<uid>/<alias8>/<profile8>/<sessionKey16>` 短别名。

## 关闭、切换与周期回收

- 正常 close 从 worker exit/ownership 闸后调用清理，并把会话固定根一并传入。两种
  布局（profile8/sessionKey16 与旧 profile16/sessionSegment）均覆盖。
- 周期 sweep 在未显式传 `root` 时扫描全部保留清单；每个根的 live probe 都同时带
  上该根自己的短别名和 lexical backing 拼写。当前自定义盘失效时排除该根并继续
  可信旧根，不创建挂载点；scratch、Gateway、Riff 的错误分别隔离。显式传入 `root`
  的测试/调用只扫描该根，保持原有测试边界。
- 根下只把 8/16 位小写 hex 目录视为 profile；claim-lock 不作为清理候选。非默认
  根必须有专用标记。custom root 不会在清理路径中被创建。

### 可选的休眠 active 会话回收

仅当 `sessionTmpIdleMaxDays > 0` 时，当前 dataDir 对应的 active 会话可以成为候选，
且必须同时满足：

1. 会话 ID 在本轮从所有 Bot store 与内存收集的 active 保护集中；store 不完整则
   整轮 scratch 不清理；
2. 整棵 scratch 树（文件和目录均按 `lstat`，不跟随符号链接）的最新 mtime 早于阈值；
   只改已有孙文件而根目录 mtime 未变也不能通过；
3. 普通孤儿 grace 也已超过；
4. `liveReferences` 能完整枚举，且所有 lexical/backing/alias 拼写都无引用；
5. probe 完成后，在 claim-lock 内先做 mount 检查，再复核根目录 dev/inode/mtime、
   grace，并立即做最终整树 idle 扫描，再 rename。最终扫描期间每 256 个条目刷新
   锁 mtime；锁被替换/删除会失败，不能被当成 stale 尸体。

删除先 rename 成 detached 路径，再异步 rm；resume 若等待锁后到达，会创建新的空
scratch，不会被旧树删除波及。异步 rm 不持锁；最终整树扫描持锁并心跳。配置在
某轮之间改变时下一轮使用新值；runtime sweeper 的 single-flight 防止自身重入。
Crash 留下的 lock-only 或 detached+lock 目录由后续 sweep 按 stale 阈值回收，fresh
lock 与符号链接保留；空 profile 再按普通 grace 收敛。

## 存活引用、挂载与只读树

- Linux probe 读取 `/proc/<pid>/{cmdline,environ,cwd,fd/*}`；fd 证据覆盖已 exec 成
  `cat`/JS relay、argv 不再携带 FIFO 路径的 tmux-pipe 情形。任何可信进程证据都
  读不到时返回 `null`。非 Linux 在 `ps -E` 之外还要求完整 `lsof` 路径表；全量
  destructive probe 对任何非零退出（包括带部分 stdout 的 exit 1）都返回 `null`，
  只有显式容忍 partial cwd 的只读发现保留旧 leniency。
- 这些检查仍不是任意恶意进程的数学隔离证明：私有 0700 backing root、active store
  全集、会话固定根、claim-lock 和默认关闭共同构成保守边界。运行中 pane/worker 不
  因 root 切换而改写 TMPDIR。
- 删除前复用 sandbox 的 `mountsAtOrUnder`（轻量 `utils/mounts.ts`，sandbox 原导出
  保留）。待删树自身/后代仍挂载，或 Linux mountinfo 不可读时，rename 与 rm 都拒绝。
- 普通 close、detached 残留和 sweep 共用删除函数。`rm` 返回 EACCES/EPERM 后，对本次
  已确定的待删树递归补 `u+rwx`，重新确认无挂载后重试一次。遍历使用 `lstat`，不
  跟随符号链接；其它错误留给下一轮。

## 休眠内容安全审计结论

- Botmux `Session` 与已知 CLI 原生历史/凭据主存储不在 scratch；MCP Gateway 的
  `g.sock`/`e.sock` 位于独立 pin 的 inherited tmp root，并由自己的 active sweep
  保护，不随 scratch 删除。
- tmux 持久 pane 的 launch 脚本在 `SESSION_DATA_DIR/pane-launch`；scratch-sandbox 的
  元数据/COW 在 `SESSION_DATA_DIR/sandboxes`，不是本 sweep 的直接目标。
- scratch 内的 `identity-home/bytedcli/<digest>` 目录会由 wrapper 重建，长期凭据
  authority 明确在别处；但其中的 userinfo、Codebase 缓存、trace 等写入会丢失。
- 任意 CLI 可把临时克隆、依赖树、构建输出、下载、浏览器 profile、socket/FIFO 放入
  TMPDIR。`ensureSessionTempDir` 只重建空目录，**不会恢复这些内容**。因此该功能是
  显式、有损的容量治理，不声称无损 resume；UI/文档必须明确提示。默认 0 完全保留。

## 测试快照

`createWorkerSnapshot` 成功返回时把 target 登记到模块级退出清理；返回值带幂等
`cleanup()`，由正常 afterAll 调用并取消退出登记。创建中途失败仍立即恢复权限并删除。
正常退出、提前测试失败及 direct caller 共享同一回收路径；SIGKILL 无法执行 JS 退出
钩子，仍由 session scratch 的周期清理兜底。

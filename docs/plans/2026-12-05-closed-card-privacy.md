# 会话关闭卡信息展示配置

Dashboard 的 Bot 配置「卡片」页，在「显示独立状态卡」开启时展示「关闭卡信息」分组，提供两个独立开关。关闭独立状态卡时隐藏分组并保留配置，再次开启时恢复已有选择。

| Dashboard 开关 | bots.json 字段 | 默认值 |
| --- | --- | --- |
| 隐藏工作目录 | hideClosedCardWorkingDir | false |
| 隐藏终端恢复指令 | hideClosedCardResumeCommand | false |

配置按 Bot 保存，复用卡片偏好的文件锁、原子写入和内存同步；关闭开关删除持久化字段。支持 Dashboard 与 `/botconfig set`，并在在线、离线配置回读中保留取值。

## 卡片行为

- 隐藏工作目录：关闭卡移除目录行；同一卡片的 worktree 清理成功、拒绝、失败与目录已不存在结果也省略路径。可能包含其他宿主路径的原始错误文本改用通用提示，保留清理按钮的重试语义。
- 隐藏恢复指令：移除整个终端指令代码块，包括其中的可执行文件路径和环境变量路径；保留恢复会话按钮及其原有回调、权限校验。提示改为在卡片中恢复。
- 仍按真实 CLI 能力判断恢复是否会新起会话；隐藏命令不改变能力判断。无精确恢复指令与远程会话的原有提示保留。
- 保存后的配置应用于新生成或重新渲染的关闭卡。历史卡片不批量回写；独立状态卡关闭时仍保留并遵循这些展示偏好。
- 终端恢复指令可能含工作目录以外的路径，需要隐藏截图中的两类信息时同时开启两个开关。

## 影响面

修改统一关闭卡构建入口，覆盖斜杠关闭、卡片按钮关闭、进程退出、切仓替换及生命周期恢复相关关闭卡；保持会话记录、CLI 原生恢复身份和恢复动作不变。Dashboard 开关仅在飞书 Bot 的独立状态卡开启时展示；企业微信、钉钉和 core-only 配置页不展示该分组。

修改是配置和展示逻辑，不涉及平台进程控制、shell 启动、PTY 或 tmux 行为。验证了 Claude Code、Codex、TRAE 的本地/持久化会话构建，以及 Copilot、OpenCode、远程会话的恢复提示；没有实际启动这些 CLI 执行会话恢复。macOS 上执行测试，Linux 没有独立实机验证。

此配置只控制关闭卡的自动信息字段。运行中的截图、模型答复、用户填写的标题和 Dashboard 会话详情继续遵循各自展示规则。

## Dashboard 保存与切换

- 主开关恢复原有保存期间禁用的行为；两组附属选项按原布局展开或收起，不再共用固定高度区域。
- 正常成功只发送一次 PUT，更新本次提交的字段，不追加 GET 或整页刷新。同一 Bot 的保存状态保留在配置页中，切换 Bot 再回来也不能提交重叠写入。
- 外部写入的 pending 快照仅显示「最近读取时正在保存，可刷新查看」提示，不作为当前页面按钮的持续禁用条件。
- 保存期间发生刷新，或请求出现网络/服务端错误时，只回读三个显示字段。回读同时检查后端写入是否已结束，不能把尚未提交的旧值视为最终结果；其他设置草稿不被覆盖。
- 无法确认结果时提示刷新核对并锁住三个显示开关；后端写入结束后的健康刷新恢复操作。旧 daemon 缺少写入状态信号时，异常场景保持未确认。
- 自己的未确认结果在当前 Dashboard 内存中保留，离开配置页再返回仍保留提示与保护；收到不确定响应时先记录标记，再等待回读，避免中途导航丢失。只保存标记，不保存配置值、排队写入或持久化数据；不增加定时刷新、网络订阅或新布局。
- 明确的 4xx 拒绝（408 除外）保留原拒绝原因，即使期间发生刷新，也不改成未确认或追加回读。后续已确认保存覆盖的旧错误直接忽略；正常回包与成功回读均清理已过期的错误标记。
- `cardVisibilityWritePending` 是卡片配置存储的运行时计数信号，经 IPC 和 Dashboard 聚合回读，不写入 bots.json，不改变原子写入和会话恢复流程。


## 验证命令

```bash
bun run test test/dashboard-card-visibility-save.test.ts test/closed-card-privacy.test.ts \
  test/dashboard-closed-card-privacy.test.ts test/closed-session-card.test.ts \
  test/session-worktree-cleanup-card.test.ts test/card-builder-wire-golden.test.ts \
  test/card-prefs-switches.test.ts test/bot-config-store.test.ts test/dashboard-bot-payload.test.ts \
  test/dashboard-provider-ui.test.ts test/dashboard-reaction-emoji-interleaving.test.ts \
  test/dashboard-reaction-emoji-config.test.ts test/dashboard-quiet-resume-notice.test.ts \
  test/close-command-card-delivery.test.ts test/close-stream-card-untouched.test.ts \
  test/resume-fresh-policy.test.ts test/remote-runner-reopen.test.ts \
  test/card-handler-resume-receipt.test.ts test/test-hygiene.test.ts \
  test/bot-registry-config-parse.test.ts test/transfer-session.test.ts \
  test/restart-status-card-lifecycle.test.ts test/dashboard-ipc.test.ts
bun run test:e2e test/dashboard-card-examples.e2e.ts test/dashboard-reaction-emoji.e2e.ts
bun run build
bun run daemon:restart
bun run daemon:status
git diff --check
```

运行命令时 PATH 需能解析到仓库要求的 Bun 1.4.4。IPC 与浏览器测试使用仓库测试围栏，需允许本机端口监听和 Chromium 启动。构建包含类型检查、Dashboard 打包和资源审计。

最终回归：23 个文件通过，1200 项通过、4 项跳过；真实 Chromium 两个文件共 19 项通过。三个隐私相关测试文件通过 Bun runner，构建与资源审计通过。异常补充复验覆盖早返回后的真实晚提交、恢复/重试、旧回读与新刷新交叠及旧 daemon 缺少状态信号；轻量修复探针覆盖外部提示不锁控件、导航前后与回读等待期间保留自己的标记，以及其他 Bot 保存和清理后的重试。最新五组错误分类补充复验全部通过，覆盖明确拒绝、恢复、迟到旧错误和新回读确认后的再次保存。

默认卡片金样、恢复回调与权限、关闭投递、worktree 清理和会话迁移/重启在此前完整回归中通过；本轮聚焦实际修改的 Dashboard 交互及关联配置。Linux 实机与飞书内实际点击关闭/恢复尚未验证。

## 配置截图

![中文配置](../assets/closed-card-privacy/dashboard-zh.png)

![英文配置](../assets/closed-card-privacy/dashboard-en.png)

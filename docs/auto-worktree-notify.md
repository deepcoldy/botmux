# 自动 worktree 创建提示

Dashboard → 机器人配置 → 常用 → 默认工作目录，开启「每个新会话自动创建 worktree」后，可以关闭其下方的「显示自动 worktree 创建提示」。保存后从下一次自动创建开始生效，无需重启 daemon。

关闭后，Botmux 仍创建独立 worktree 并在其中启动会话，但不发送「正在创建」和「创建成功」消息。创建失败、回退默认目录、沙盒拒绝启动及远程分支推送失败仍会提示。显式使用 `/tw`、`/repo wt` 或选仓卡创建 worktree 时保留操作反馈。

对应 Bot 配置：

```json
{
  "defaultWorkingDirAutoWorktree": true,
  "defaultWorkingDirAutoWorktreeNotify": false
}
```

新字段缺省为开启，显式 `false` 表示静默。关闭自动 worktree 或切换目录模式会保留提示偏好。单次创建使用开始时的配置，进行中切换开关影响下一次创建。

工作目录保存接口的请求字段为 `autoWorktreeNotify`，必须是布尔值；省略时保留已保存的偏好。Agent 工作区模板使用可选字段 `workspace.autoWorktreeNotify`，旧模板省略时保留各 Bot 当前偏好，显式设置时随工作区下发。

新版 Dashboard 与旧 daemon 混用时，修改提示偏好必须收到服务返回的新值确认，否则显示更新/重启后重试的提示，不把静默设置误报为成功。普通目录保存和未声明提示偏好的旧 Agent 模板仍保持兼容；同次请求中的目录设置可能已经保存。

影响面：共用自动 worktree 服务及 Dashboard 配置链路，适用于复用该服务的 IM/创建入口，与 CLI 类型及 PTY/Tmux 后端无关。worktree 的创建、落盘、恢复、清理与失败处理策略保持原行为。

桌面和窄屏效果：

![桌面端关闭创建提示](assets/auto-worktree-notify/dashboard-notify-off-1000.png)

![窄屏关闭创建提示](assets/auto-worktree-notify/dashboard-notify-off-390.png)

## 验证

```bash
bun run build
bun run test test/default-worktree.test.ts test/oncall-store.test.ts test/dashboard-ipc-config-routes.test.ts test/dashboard-bot-payload.test.ts test/agent-profiles-model.test.ts test/agent-profiles-api.test.ts test/dashboard-bot-defaults-sections.test.ts test/dashboard-wecom-connections-ui.test.ts test/dashboard-bot-defaults-filters.test.ts
bun run test test/card-handler-repo-select.test.ts test/dashboard-create-session.test.ts test/trigger-session-root-message.test.ts test/session-group-birth-workingdir.test.ts test/dashboard-bot-defaults-controls.test.ts test/dashboard-agents-graph.test.ts test/test-hygiene.test.ts
bun run test:e2e test/dashboard-auto-worktree-notify.e2e.ts test/dashboard-wecom-bot-defaults-layout.e2e.ts
```

2026-12-06 本地结果：最终构建通过；存量复查扩至 36 文件共 1,346 项通过/5 项跳过；真实浏览器桌面、窄屏及企业微信配置布局 6 项通过。另用 `bun run test:bun --files-from /tmp/botmux-worktree-notify-review-bun-files.txt` 定向执行 default-worktree、oncall-store、agent-profiles-model、dashboard-bot-payload、dashboard-agents-graph、dashboard-bot-defaults-sections、native-gateway-core-profile 七个测试文件，全部通过。HTTP/浏览器测试需要允许监听本地临时端口；所有请求均使用测试配置或夹具。

真实临时 Git 仓库验证覆盖静默创建、显式命令反馈、失败回退、沙盒拒绝与远程分支推送告警，以及创建期间配置变化的通知一致性。未将浏览器夹具或组件测试作为飞书真人会话验收。
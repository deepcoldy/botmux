# bytedcli 单卡失败报告

> 此历史方案已由 [失败报告查询与管理员直接登记](2026-12-19-bytedcli-failure-query-registration.md) 取代；定时投递与 owner 审批已停用。

每份新报告只发送一张汇总卡片，展示统计期间、失败/未知/成功计数、命令组数量及失败较多的命令。owner 点击「查看命令并审批」，在同一消息内翻页查看全部命令和使用场景，沿用每页的明确勾选与提交。翻页清空未提交选择；已提交处理记录继续显示。完整报告仍可在 Dashboard 查看和导出。

## 投递与回调

- 新报告持久保存 `deliveryMode: single-card`，仅创建 page=0 的消息投递记录；命令浏览页数独立于通知数。
- 所有命令页、明细和审批回调绑定唯一汇总消息，继续核对 Bot、owner、消息 ID、nonce、报告/设置版本及管理员身份。翻页只更新原卡片，不发送新消息。
- `page` 回调校验目标页，`overview` 返回汇总；旧 `summary/detail/apply/ignore` 协议保持兼容。选中项仍限于当前命令页，写入沿用效果、参数和配置版本校验。
- 投递开始前保存 sending，成功后保存消息回执。重启将未结算的 sending 视为未知结果，不盲目重发。手动重新生成、新 cron 时点或结果更正沿用新版 nonce 规则。
- 重启先用 Bot 租约和报告版本 CAS 结算已有 sending，再判断启用状态、owner 和新投递权限；人工暂停、改 owner、移除管理员或改配置不会阻止旧写入证据结算，也不会重放消息。
- Dashboard 分别返回命令页数与通知数，收到唯一消息回执即可显示投递完成，不等待全部命令浏览页的投递。

## 旧报告升级

- 已有 sent/sending/unknown 等投递证据的旧分页报告不继续发送剩余页；保留已发送页各自的消息绑定及审批记录。恢复把旧 sending 标为结果未知。
- 尚未尝试投递的旧报告（无投递记录，或仅有无消息 ID 的 pending）在 SQLite 事务中改为单卡、新 revision/nonce，再正常投递一次。转换前后核对租约、设置、owner 和配置，已有投递证据或版本改变时拒绝转换。
- 自动更正旧报告时保留旧模式参与版本比较，避免仅软件升级就更换已发送报告的 nonce；真正的新版本按单卡通知。
- 旧分页消息不删除。手动重新生成同一期间时改为单卡，原版本卡片失效。

## 影响面与验证

修改 bytedcli 报告模型、SQLite 报告转换、运行时投递与回调、飞书卡片、Dashboard 只读报告元数据及完成状态；不修改 CLI 适配器、PTY/Tmux 后端或会话生命周期。对各 CLI 和会话类型的调用记录采用相同的按 Bot 隔离规则。日期、cron、管理员候选和既有命令身份政策保持原有行为。

测试覆盖 99 个命令组只投递一次、所有浏览页与唯一消息的绑定、真实导航回调、按页审批、伪造页/消息/owner/nonce、旧分页消息绑定、旧未投递转换及未知结果恢复。另对持久行为进行独立异常复核：人工中途改配置、事务半写、发送与 tick/重启交叠，以及守卫变异复验。

卡片截图为虚构数据的示意，由真实卡片 JSON 渲染：[汇总卡片](../assets/bytedcli-daily/summary-card.png)、[命令浏览页](../assets/bytedcli-daily/command-page-card.png)。Dashboard 保留桌面及手机示意。

## 异常复核证据

| 级别 | 场景与探针证据 | 修复 |
| --- | --- | --- |
| P2 | 真正发送成功后 sent/unknown 回执写入均失败；假时钟推进 60 秒，再改命令配置、暂停、换 owner 或移除管理员，重启仍永久保留 sending；旧分页报告同样可复现 | 在启用状态和新投递权限检查之前，用 Bot 租约、当前报告版本 CAS 将已有 sending 结算为 unknown；不重放消息、不改变旧 nonce 和 sent 消息锚点 |

25 个真实 SQLite/runtime 与假时钟用例通过，另覆盖事务中 UPDATE 已执行而 DELETE 失败时回滚、转换最终配置守卫失败、读取后新增投递证据、95 秒发送等待与 65 秒回调等待中的人工介入、竞争租约、旧报告更正、每页消息/owner/Bot/nonce/选择边界，以及按 Bot 隔离恢复。

8 项独立守卫变异均失败：移除事务、转换最终校验、事务内投递证据复核、旧模式比较、消息绑定、owner 校验、页内选择或授权检查前恢复。另用 esbuild 隔离替换 Dashboard 的通知完成条件为浏览页数，13 个命令组仅投递一张卡片时浏览器测试失败；恢复通知数条件后通过。

## 实际验证

```bash
bun run build
bun run test test/bytedcli-report-period.test.ts test/bytedcli-report-admins.test.ts test/bytedcli-daily-report.test.ts test/bytedcli-daily-api.test.ts test/bytedcli-daily-api-binding-adversarial.test.ts test/bytedcli-daily-store.test.ts test/bytedcli-daily-runtime.test.ts test/bytedcli-daily-adversarial.test.ts test/bytedcli-daily-scope-adversarial.test.ts test/bytedcli-daily-policy.test.ts test/bytedcli-scheduled-report-adversarial.test.ts test/bytedcli-single-card.test.ts test/bytedcli-single-card-adversarial.test.ts
BOTMUX_TEST_BROWSER_EXECUTABLE=/data00/home/kepeilin/.cache/ms-playwright/chromium-1252/chrome-linux64/chrome bun run test:e2e test/dashboard-bytedcli-daily.e2e.ts test/dashboard-bytedcli-audit.e2e.ts
bun run test:bun --files-from /tmp/botmux-single-card-bun-tests.txt
```

构建成功，13 个定向文件 148 项通过，2 个浏览器用例通过。Bun 定向清单包含 single-card 的两个文件和 daily store，3/3 文件通过。截图和变异仅使用虚构数据及隔离探针。

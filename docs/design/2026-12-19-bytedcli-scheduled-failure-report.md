# bytedcli 定时失败报告

> 此历史方案已由 [失败报告查询与管理员直接登记](2026-12-19-bytedcli-failure-query-registration.md) 取代；定时投递与 owner 审批已停用。

在 `feat/bytedcli-daily-owner-approval` 扩展现有报告与 owner 审批。owner 候选为所选 Bot 的管理员；多个统计期间合并、去重，生成一份报告。

## 配置与身份

- owner 下拉框读取所选 Bot 当前 allowedUsers 对应的已验证管理员 union ID 快照；名称从同 union ID 的已知 owner/团队信息补齐。不会跨应用复制 open ID。
- 管理员快照尚未验证时展示读取状态，不允许将未验证身份保存为启用的 owner；现有选中值保留展示，不自动替换。
- 保存设置、手动生成、定时发送和卡片提交复核 owner 当前仍是该 Bot 管理员；设置修改保留 CAS、旧卡片过期和既有宿主身份限制。

## cron 与期间

- 使用现有 Croner，支持五字段 cron 和时区，预览下一次触发。旧 HH:mm 设置映射为每日 cron，旧统计范围保持前一天，启用状态不变。
- 范围为前 N 个完整自然日（预设 1、3、7、30 天）、上一个自然月或最多 12 组自定义起止日期。日期按报告时区解释，包含起止两日；重叠和相邻区间规范化为并集，每次调用只计一次。自定义范围只接收已结束的日期，最长覆盖一年。
- 计划触发时间决定滚动范围；延迟执行仍使用同一计划时点，避免停机后窗口漂移。手动生成可以选择另一组范围。
- 保存配置时在同一 SQLite 事务中记录启用基线，新计划从保存时点开始；首次执行前停机仍能补最近一次触发。旧配置无游标时沿用当天补发与已发送日报认领，不重复通知。
- 每个 cron 计划时点生成新版快照，同一统计期间保留当前快照，新版本让原卡片失效；停机或长操作错过多个时点时只补最近一次，不集中追发。游标持久化，重复 tick、重启和时钟回拨不重复同一计划时点。

## 存储与恢复

- 保留现有 SQLite、调用索引、报告、投递与审批记录。增加计划游标和带版本的范围生成请求；报告与游标/请求确认在同一事务落盘。
- 旧单日报告按日期视为单个期间；旧请求保持兼容。旧已发送日报不会因升级自动重复发送。
- pending/sending/unknown 投递与 nonce、revision 分区沿用；不盲目重发结果未知的投递。恢复继续处理未投递报告，即使当前尚未到下一个 cron 时点。
- 展示保持最近 30 份，运行时恢复查询覆盖当前设置版本与七天有效期内的全部报告。
- 迟到结果继续更正近期报告；同一期间只更正最新计划快照，避免对相同范围的旧时点重复发更正通知。

## 实施与验证

1. 期间日期计算、cron 校验与计划时点纯函数；测试跨月、闰年、时区、重叠去重及非法输入。
2. 配置兼容、范围聚合与报告标题；保持身份审批效果和参数边界。
3. 管理员候选读取与保存/发送/审批复核；测试管理员移除、身份未验证及跨 Bot 身份。
4. 持久计划游标、范围生成请求和 runtime；测试停机恢复、重复 tick、慢投递、半步落盘、设置编辑和 nonce 失效。
5. Dashboard owner 下拉、cron/时区、范围预设、多段日期、范围预览和报告明细；桌面及窄屏浏览器验证并附虚构数据截图。
6. 持久语义独立异常复核与守卫变异；构建，持久候选认领和重启门禁，真实浏览器核验。功能保持默认关闭，不代替管理员开启或执行真实 owner 审批。

## 异常验证证据

| 级别 | 场景与真实探针 | 修复 |
| --- | --- | --- |
| P1 | 审批写入等待 65 秒时管理员快照移除 owner；旧守卫仍写入 machine，未提交 applying 恢复也先写入后报错 | 未完成写入的恢复入口及最终 apply 守卫都复核当前管理员；已完成写入仍先读回结算 |
| P2 | 周五 08:00 保存周五 09:00 cron，周六 08:00 恢复，没有游标时漏掉周五触发 | 设置与启用基线原子保存，按持久基线补最近一次计划 |
| P2 | 30 次范围生成和投递超时后，原待投递报告被展示 LIMIT 30 遮住，恢复后仍没有投递记录 | 恢复与更正使用不限展示条数的有效期查询 |

7 个真实 runtime/store/管理员快照与假时钟场景通过，另含事务中途失败、旧设置/旧报告/旧请求迁移，以及长投递与 tick、重启、时钟回拨交叠。移除写前管理员复核、启用基线、完整恢复查询、最终事务守卫、旧日报认领或重入排除，相关测试均失败；变异仅在隔离副本运行。

## 影响面与验证结果

修改 bytedcli 报告的配置、SQLite 存储、定时运行、飞书卡片及 Dashboard；管理员读取复用现有身份快照，不改变 Bot 的管理员配置。报告按 Bot 隔离，适用于各 CLI、PTY/Tmux 和话题/群会话产生的既有 bytedcli 调用记录，不修改 CLI 适配器、worker 或会话生命周期。日期使用标准时区 API 与现有 Croner，不新增平台专有路径或命令；本机 Linux 实测，macOS 未作现场部署验证。

```bash
bun run build
bun run test test/bytedcli-report-period.test.ts test/bytedcli-report-admins.test.ts test/bytedcli-daily-report.test.ts test/bytedcli-daily-api.test.ts test/bytedcli-daily-api-binding-adversarial.test.ts test/bytedcli-daily-store.test.ts test/bytedcli-daily-runtime.test.ts test/bytedcli-daily-adversarial.test.ts test/bytedcli-daily-scope-adversarial.test.ts test/bytedcli-daily-policy.test.ts test/bytedcli-scheduled-report-adversarial.test.ts
BOTMUX_TEST_BROWSER_EXECUTABLE=/data00/home/kepeilin/.cache/ms-playwright/chromium-1252/chrome-linux64/chrome bun run test:e2e test/dashboard-bytedcli-daily.e2e.ts test/dashboard-bytedcli-audit.e2e.ts
```

构建通过；11 个定向测试文件 115 项通过，2 个浏览器用例通过。浏览器验证包含管理员选择、设置冲突保留草稿、cron、3/30 天、自然月、自定义 32 天、重叠日期段合并、报告明细及 JSON 导出，覆盖桌面和 390px 视口。SQLite 恢复与异常用例在 Node 和 Bun 下均通过。

## 生成与投递反馈修复

报告含多个命令组时，各组明细按钮重复使用 `daily_detail` 字段名，飞书拒绝整张卡片：`230099 / 11310 / name(daily_detail) duplicate`。为明细按钮增加对应命令组序号，保留原回调 action、候选 ID、报告版本和 owner 校验。13 个命令组的多页卡片用例证明各页字段名唯一且候选映射完整，修复前该用例失败。

Dashboard 在按钮旁显示即时反馈，并用只读请求检查本次新 nonce 的报告与全部分页投递状态；成功、未知结果、读取失败及等待超时都有明确反馈。查询仅更新持久结果展示，保留未保存的设置和日期草稿；切换机器人、刷新页面或卸载组件停止查询。API 增加只读分页总数，避免只投递第一页就提示完成。没有启用设置或没有有效 owner 时，按钮旁说明原因。

此修复只修改飞书卡片字段名和 Dashboard 的展示/查询；不修改持久任务、投递重试、审批结算或机器身份状态。影响各 CLI 与会话类型产生的报告，不修改 CLI、PTY/Tmux 后端或平台进程逻辑。

构建通过，定向测试增加至 116 项通过。桌面和手机浏览器覆盖按钮旁即时反馈、成功/未知结果自动刷新以及草稿保留；修复前即时反馈用例失败，修复后 2 个浏览器用例通过。截图展示虚构数据的投递结果待核对反馈。

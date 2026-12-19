# bytedcli Daily Owner Approval Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 每日失败报告、owner 勾选和本 Bot 机器身份登记形成可恢复的闭环。

**Architecture:** 宿主服务扫描现有审计，SQLite 保存报告/投递/审批状态。飞书表单只提交服务端候选 ID，现有 Bot 配置控制层保存身份差量。

**Tech Stack:** TypeScript、SQLite compatibility shim、Lark card v2、React、Vitest/Playwright。

**Spec:** `docs/design/2026-12-19-bytedcli-daily-owner-approval.md`

## Global Constraints

- bun@1.4.4；不改依赖、锁文件或版本。
- 默认关闭，只对混合身份 Bot 登记，保留宿主 actor/deny、原参数和效果。
- owner 使用目标应用核验的身份，审计/正文脱敏，不存原始 stdout/stderr。
- 探针/变异运行使用 fenced-run；不接真实 systemd/tmux。

### Task 1: 完整审计和日期聚合

Files: `src/core/bytedcli-invocation-audit.ts`, `src/core/bytedcli-daily-report.ts`, `test/bytedcli-daily-report.test.ts`。

Interfaces: `queryBytedcliInvocations(roots,{limit:null,from,to})` → `BytedcliInvocationView[]`; `buildBytedcliDailyReport` → 分组和完整明细。

- [x] 扩展折叠视图而不改变历史磁盘 schema。
- [x] 测试跨日 intent/result、>1000 条、错误分类、别名、unknown。
- [x] 实现日期、配置归一化与报告构建；`bun run test -- test/bytedcli-daily-report.test.ts test/bytedcli-invocation-audit.test.ts`。

### Task 2: 私有持久存储

Files: `src/services/bytedcli-daily-store.ts`, `test/bytedcli-daily-store.test.ts`。

Interfaces: `BytedcliDailyStore` 提供 settings/report/lease/approval 的事务更新；SQLite 使用既有 `openDatabaseSyncOrThrow`。

- [x] 使用 0700 根、0600 DB、WAL、busy_timeout；拒绝不安全路径。
- [x] settings CAS、Bot/date 唯一报告、租约 token、审批去重。
- [x] 测试两连接竞争和重新打开恢复。

### Task 3: owner 审批和配置控制

Files: `src/services/bytedcli-daily-runtime.ts`, `src/services/bytedcli-daily-policy.ts`, `test/bytedcli-daily-runtime.test.ts`。

Interfaces: runtime `tick`/`submit`; policy reader 返回冻结的 registry/global/Bot/revision，writer 复用 rmwBotEntry 并检查 beforeCommit。

- [x] 存储 applying 目标后写 policy，读回并恢复半完成结算。
- [x] callback 核验 owner/message/nonce/candidate/settings/config。
- [x] 假时钟验证暂停、慢投递、半完成写、重复回调和配置冲突。

### Task 4: 飞书卡片与 daemon

Files: `src/im/lark/bytedcli-daily-card.ts`, `src/daemon.ts`, `src/im/lark/card-handler.ts`。

- [x] 卡片分页，未勾选默认、read/write/unknown 及阻断原因、完整场景。
- [x] 接入既有 SDK 回调链与 DM beforeWrite；定时 tick 和清理。
- [x] 不启动 AI 会话，关闭配置时不发送。

### Task 5: Dashboard 与操作文档

Files: `src/dashboard/bytedcli-daily-api.ts`, `src/dashboard/web/bytedcli-daily-panel.tsx`, audit page/CSS、`docs/bytedcli-daily-owner-approval.md`。

- [x] 宿主管理员/CSRF 门禁、settings CAS、历史报告、生成/重发请求。
- [x] 报告列表和 JSON 导出；窄屏/桌面浏览器交互及截图。

### Task 6: 验证与部署

- [x] 独立异常复核与变异复验；记录问题/证据和修复。
- [x] 相关单测、UI e2e、`bun run build`。
- [x] 部署：经明确授权带入 GDPR 续期及域名地址族修复，在持久候选目录构建并执行 `bun run use:here` 与 `bun run daemon:restart`。认领/重启两轮 devbox-mix 验收各 24 项通过，3 个 live daemon 构建 ID 与候选一致，全部 Bot 飞书连接 connected。
- [x] 将实际验证与尚需用户手动勾选验证的事项写入交付说明。

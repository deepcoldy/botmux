# Dashboard 更新超时修复

线上 `POST /api/update/run` 等待安装结束才返回。2026-12-27 的 TLB 日志
`20261227173557631948F10F8CC06C2018` 记录上游等待 60.000 秒、响应字节 0、HTTP 504；
二进制在请求开始约 3 分钟后才替换成功。前端把超时当成安装失败，停止状态查询并跳过重启。

## 接口与状态

- 旧客户端继续使用同步 `/api/update/run`。
- 新客户端以 UUID 调用 `/api/update/run?async=1&operationId=...`。宿主先预留任务并返回 202，
  再执行原有安装流程。GET `/api/update/operations/:id` 返回 running 或 completed，以及原来的 HTTP 状态和结果。
- 同一个 ID 和相同参数重放只返回已有任务；不同参数冲突，不同 ID 在更新中返回 409。
  同步更新、回滚、强制更新预览和重启均遵守已预留任务的排他状态。
- UUID 和参数关联在进程内保存。已完成结果保存 20 分钟，最多 32 条；运行中任务不会过期。
  不新增持久账本。Dashboard 重启或结果丢失时不能从任务缺失推断成功。
- 二进制校验、跨进程文件锁、本地 checkout 的构建目标、source release 恢复和重启 lease 复用原路径。

## 客户端恢复

启动只发送一次 POST。202 后按任务 ID 查询；504、代理错误或断网导致启动结果未知时也查询同一个 ID，
不重放安装。读取失败、404 和重连期间继续查询，10 分钟仍无确切结果则显示“更新结果暂未确认”。
单次请求有独立 15 秒预算，终止时清理计时器和请求。任务安装失败返回原错误；成功后顶部控制继续
自动重启，设置页保留“立即重启／稍后”的选择。

响应头与 JSON 正文均计入单次请求预算。安装已成功、重启响应丢失时保留已安装版本，先观察 Dashboard
实例重连；明确的重启失败单独展示，避免再次安装。
重启响应为 HTML、损坏 JSON 或网关超时时也保留已安装结果，视为重启待确认。

## 影响面与验证

仅影响宿主 Dashboard 的版本更新，不改变各 IM、CLI、tmux/hc 和会话配置。
Linux/macOS、独立二进制、npm/pnpm/Bun 全局安装、本地源码更新及 source release 共用执行函数。
同步接口保留，用既有二进制方向、锁错误、强制源码更新集成用例验证兼容。

回归覆盖：长安装提前应答、重复请求、安装失败结果、超出 60 秒继续等待、丢失启动响应、连续读取失败、
任务丢失和永久挂起读取的有界结束；浏览器验证顶部及设置页成功后续流程。

异常探针发现并修复两项 P2：部分 JSON 正文不结束时原先会跳过单次预算，15 秒后应继续 GET；安装成功后
重启断网原先丢失成功结果，现保留版本并观察重连。真实组件与可控计时器分别复现 POST 202／GET 200
正文停住、重启 fetch 抛错，修复后通过。三分钟安装、Dashboard 重启导致结果丢失、人工改变目标后重启、
目标校验失败后的 lease 清理、重复重启去重均有行为探针覆盖。

## 验证结果

```sh
bun run test test/dashboard-update-action.test.ts test/dashboard-update-operations.test.ts test/dashboard-update-async.integration.test.ts test/dashboard-update-recovery.test.ts test/dashboard-update-errors.integration.test.ts test/dashboard-update-direction.integration.test.ts test/dashboard-force-update.integration.test.ts test/binary-self-update.test.ts test/standalone-update-handoff.test.ts test/test-hygiene.test.ts
# 10 files / 194 tests passed
bun run test:e2e test/dashboard-update-async.e2e.ts
# 2 tests passed：顶部自动重启、设置页确认重启
bun run test:bun --files-from /tmp/botmux-update-bun-files.txt
# 4/4 files green：update-action、update-operations、update-async.integration、update-recovery
bun run build
# Typecheck、Dashboard bundle、dist 和嵌入资产检查通过
```

变异复验：停用异步入口后 HTTP 回归失败；移除同 ID 去重后两个所有权用例失败；
将单次读取超时扩大到总预算之外后，POST／GET 正文停滞的两个用例失败。恢复实现后全部通过。

截图为受控浏览器中的下载进度示意，启动请求返回 504 后页面继续等待后台结果：

![Dashboard 更新进度](../assets/dashboard-update-async.png)

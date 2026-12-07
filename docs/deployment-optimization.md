# 本机部署验收优化验证

日期：2026-12-05。分支：`feat/dashboard-trigger-auth-users`。构建：`c7ca4152c550`。

成功部署的业务验收由认领、重启各一轮改为认领完整执行一轮，紧接着的重启消费一次短期结果。本轮19项全部通过；重启日志明确记录复用原认领 runId。

| 指标 | 结果 |
|---|---:|
| 优化前两轮成功验收（既有记录，不含失败重试） | 25分25秒 |
| 本轮完整业务验收 | 717.338秒（11分57秒） |
| 本轮宿主认领门禁（含指纹检查） | 721.023秒（12分01秒） |
| 从候选生成到构建、认领及重启命令完成 | 749.262秒（12分29秒） |
| 本轮业务样例 | 19 / 19 通过 |

完整业务验收耗时约减半。部署命令完成时间不包含生产 Bot 后续建立飞书连接所需的时间。

## 逐项耗时

时间来自本轮报告中的单项计时，单位为秒；包含该项准备、CLI、平台请求、轮询和结果校验。

| 样例 | 耗时（秒） | 结果 |
|---|---:|---|
| 业务确定性回归（121项） | 18.318 | 通过 |
| 混合网关兼容 | 1.459 | 通过 |
| 定时生命周期组件 | 0.194 | 通过 |
| 消息监听组件 | 0.415 | 通过 |
| 机器人配置比较 | 0.003 | 通过 |
| 应用配置回读 | 4.556 | 通过 |
| 候选启动 | 32.906 | 通过 |
| 目标应用 owner 检查 | 0.286 | 通过 |
| 值班卡片预览 | 3.521 | 通过 |
| 飞书收发 | 14.052 | 通过 |
| 触发者身份 | 28.059 | 通过 |
| 自然定时触发 | 86.003 | 通过 |
| DACU 问题读取 | 48.426 | 通过 |
| 告警群统计 | 64.710 | 通过 |
| Argos ACK 统计 | 113.640 | 通过 |
| 发布单贡献者统计 | 162.544 | 通过 |
| 值班安排读取 | 60.294 | 通过 |
| 任意门接口读取 | 69.101 | 通过 |
| 候选清理 | 8.842 | 通过 |

## 已落地的改动

- 宿主新增显式开启的一次性 claim 交接；本机 `deploymentValidation.reuseClaimForMs` 为120000。默认关闭，上限300000。
- 成功认领只能用于一次紧接着的 start/restart。构建、dist文件、配置、测试入口、声明输入、runner/cwd解析或环境变化会重新验收；过期、失败和后续验收会使旧结果失效。显式 verify 始终完整运行。
- 必需业务样例首次 failed/blocked 后停止后续执行，未执行项标记 skipped；finally 清理仍执行，清理失败阻止部署。
- 每项和整轮记录 startedAt、finishedAt、durationMs，宿主报告记录 provider 耗时。
- 部署工具为构建、认领、重启共用环境快照，PATH中的现有绝对路径解析为真实目录，修复本机 /home 软链接导致的 bwrap 挂载失败。
- 部署继续使用持久候选目录和共享依赖；未运行 install。测试 Bot 在验收结束后恢复停止状态。

短期复用不再次回读外部平台状态。本机 provider 的 claim/start/restart 执行相同检查；要求每次实时回读的平台场景应保持复用关闭。

## 验证证据

- 候选目录 `bun run build` 通过；真实部署完成，supervisor、两个生产 daemon、Dashboard 均运行该候选。
- `bun run test test/deployment-validation.test.ts test/deployment-validation-config.test.ts test/vitest-config-fences.test.ts`：3文件95项通过。
- `bun run test test/claim-botmux-bin-binary.test.ts`：10项通过。
- `bun test test/deployment-validation.test.ts test/deployment-validation-config.test.ts`：88项通过。
- 授权名单、取消、已有 bytedcli/lark-cli 登录路径等7个定向文件：176项通过。
- 业务仓库 `node --test e2e/test/*.test.mjs`：48项通过，包含PATH别名归一化、取消清理、一次失败停止后续执行等行为验证。
- 围栏内复验异常探针：9场景通过，覆盖一次性消费、预检失败、cwd软链接改变、锁占用、部分写入、长claim交叠、过期及取消。
- 两个生产 daemon 的新授权名单接口均返回HTTP 200，未执行真实人员撤销。

原始证据存于本机部署验证目录，业务 runId 为 `3a9bfdf3-0d96-428a-8ac5-a3cc175bc1e8`。本轮 candidate.log 未出现 bwrap 挂载或 inotify ENOSPC 错误。

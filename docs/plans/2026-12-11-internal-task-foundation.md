# 内部任务接收与结果对账基础

本改动是未启用的基础实现，不是完整的内部多 Agent 编排功能。默认配置不变，不改普通 Bot 防循环限制；不得仅凭本包通过测试就启用真实业务写入。

## 当前调用链

配置 `internalTaskIngress` 后，固定协作群中 Bot 的协议文本由 event-dispatcher 优先交给 daemon。非 primary 接收先可靠落 inbox；primary 复用既有 durable Inbox，再进入内部接收。入口只落库和调度，不同步扫描任务，也不调用模型。普通真人、其他群及未命中协议的消息仍走既有路径。

后台 consumer 使用单个程序 timer、持久领取租约、有限次数指数退避；永久无效消息隔离并保留审计，暂时缺路由的消息等待恢复。runtime 的持久 ready epoch 在路由绑定和计划变化后推进；通知丢失可在启动恢复时按 epoch 对账，不依赖另一条群消息。未知/损坏全局存储不重置，单条坏 payload 不阻断其他消息。

达到最后一次处理尝试后发生 settlement 丢失，恢复只读核对 runtime 已处理事实，不重新应用状态。只读查询失败另计有限重试；成功查询后再次 settlement 丢失不耗查询失败额度。

## 不变量

- 协议身份来自 provider 字段与接收端配置，不信正文自报身份。协议仅支持 text；仅剥离 prefix 之前的真实寻址 key，正文逐字保留。固定群 Bot 的 reserved post 被隔离，不拼接后冒充 text。
- RESULT 字段必须为真实类型；不使用字符串强转放行。完成结果、明确 none/confirmed 结果必须有非空证据；unknown 不能推进依赖。
- 每个已登记 execution 保存原 task、producer、revision、attempt、操作标识、执行位置及追加的结果事实。迟到、取消和旧计划的事实不因当前状态不再接受完成而丢弃。
- 同 execution 冲突结果进入 reconciliation，冻结相关操作和后继。重复 eventId 的不同指纹也单独保留冲突事实，不覆盖原记录。
- `operationId` 必须由可信计划层按稳定业务操作分配，不可由 worker 决定，也不可由 taskId、attempt、revision 或 Bot 名称派生。本包账本范围是一个父任务；跨父任务/平台侧业务幂等和真实副作用对账仍由后续宿主与业务适配器实现。
- 对同一操作聚合全部 execution。旧 attempt 的 none 不能覆盖新 attempt 的 inflight；确认/未知/冲突事实不被后续 none 降级。
- 更新计划只失效实际变更及其传递依赖。未受影响的执行保留 executionRevision；复用校验依赖集合、冻结输入产物标识和任务合同，不能只比较一个输入摘要。
- 被 reconciliation 连带冻结的后继 operationId 也持久冻结；删除依赖、改名或更换 producer 不解除它。

## 开发状态与限制

`transition` 和 `bindExecutionRoute` 尚待独立受管派单 API 接入。当前后台只归并已登记任务报告，不发送 OFFER/ACK，不创建 worker，不消费派发/唤醒 outbox，不产生业务写入。

以下不在本包完成范围：主模型原生 park、交付责任延期、实际事件唤醒、能力注册与自动规划、同机原用户证明与工具权限复用、异机 Worker 执行、附件跨应用传输、原入口交付、真实 Token 对照。等待不调用模型只能在完成这些接入后通过实际运行验收；100 条进度无 wake intent 的单测不是零 Token 的端到端证明。

runtime 格式升级为 2，旧开发草稿格式不自动获得新 authority；遇到旧格式拒绝重置。inbox schema 是保留数据的增量升级。该能力尚未发布，无已部署内部任务的迁移承诺。

## 回归证据

本次修复前，新增结果安全测试 4 项失败；计划与输入校验新增 3 项失败；永久无效报告 100 条造成 5050 次处理；协议正文出现 mention 删除、非有限数字误收等失败。随后增加并修复独立对抗发现的旧 attempt 降级、后继改名解除冻结、最后一次 settlement 丢失以及坏行阻塞全批问题。

定向验证命令：

```sh
bun x vitest run test/internal-task-*.test.ts test/event-dispatcher.test.ts test/bot-loop-breaker.test.ts
bun run build
```

变异检查覆盖：移除 revision 写屏障、恢复缺证 retry、移除启动 ready epoch 恢复会使对应行为测试变红。所有测试必须使用仓库默认围栏；不以启动正式 daemon 验证本草稿。

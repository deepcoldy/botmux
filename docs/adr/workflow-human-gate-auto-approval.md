# 自动批准 Saved Workflow 的 humanGate

## 目的与边界

Bot 级可选布尔配置 `workflowAutoApproveHumanGates` 默认关闭。开启时，该 Bot 经鉴权的对话回合（群聊、话题、私聊）或定时任务回合首次启动的 Saved Workflow 自动批准节点 humanGate，继续执行消息发送等节点。对话回合使用真实发起人，定时任务使用任务 owner。旧 run、临时工作流的 Gate-2、流程修改确认、跨群同意及跨 Bot 凭据授权保持原规则。模板、DAG 和 gateDigest 不改写。

## 身份与启动

CLI 仍通过现有当前回合 provenance 取得身份，定时回合保留 `authorizeScheduledTurn`。daemon 的 signed mutation 与 session relay 从当前 session capability 校验发起回合，定时回合额外读取宿主任务 authority；只有它们派生的 `chat` / `scheduled` origin 能进入启动处理，请求正文不能自报 origin。飞书原生 `/workflow run` 则由 daemon 直接从 Lark 已认证消息派生 `chat` origin，且仅接受 `operatorCanOperate` 的真人 inbound 消息；该入口没有 live session 时，`sessionId` 必须与冻结 run binding 同时缺省，单侧缺省、空白或不一致均拒绝，relay/scheduled 仍强制非空匹配。资格只落在首次持久化的 `runStarted.workflowGateApproval`，包含开关名、来源类型、回合、发起人/owner、应用、群，有会话时另含会话，定时来源另含任务 ID。重复 start 不会替换资格，也不会给旧 run 补资格。自动工作流 wake、独立 CLI 及无法证明来源的调用不获得资格。

开启原有「交接带发起人身份」时，定时 opt-in 路径用已认证任务 owner 解析主 Bot 下的 union_id 和工具上限。解析不到身份则拒绝新建自动 run；群聊沿用现有真人身份解析。不会复制另一个应用的 open_id，也不替代接收 Bot 的独立凭据授权。

## 运行与恢复

执行层沿用 suspend runtime 生成的 gate、节点实例和冻结 host input。daemon 在发送审批卡之前，重新读取 Bot 开关与当前权限：对话发起人必须仍能在绑定会话执行操作，定时任务必须仍通过宿主任务 authority，且任务 owner 与人工点卡一样经过 `canOperate`（含 `resolvedBlockedUsers` 否决）。只有 auto-completed one-shot 可在发起 CLI 回合结束后保留自动批准资格；paused/manual 记录、删除任务、owner 变更或权限撤销均回到人工审批。符合资格时走现有 gate 的 first-decision-wins 结算，再继续驱动 run。仍检查节点 approvers、有效实例、冻结输入 hash 和取消状态。

`gateResolved` 记录自动批准来源，wait 文件同步保留来源。若 wait 已落盘而 journal append 失败，cold attach 从已落盘决定恢复同一审计信息。已经落盘的批准与人工批准一样属于已作出的决定；关闭开关不会追溯撤销它，取消 run 则阻止后续执行。周期任务的下一次 fire 不替换已有 run 冻结的发起回合。

开关关闭/缺省的 run 不增加启动记录字段。无启动资格的 run 即使后来开启开关或从另一个回合重试，也继续使用原来的人工审批。

## 验证要求

覆盖默认关闭、群聊与定时 opt-in 直接发送且留审计、未经认证/旧 run 保持人工审批、模板及 gateDigest 字节保持、owner 身份、配置读写与 UI 回滚。持久状态须用真实组件和可控时钟验证人工中途干预、多步写入中断、周期 fire 与长运行交叠；另需摘除守卫的变异复验。

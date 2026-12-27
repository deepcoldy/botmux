# 显式 Ask 的等待与接续

`botmux ask buttons` 等待真人回答期间，暂无输出是正常状态。Agent 应复用原等待进程直到回答或正常超时，不发送 Ctrl-C、kill，也不取消等待工具来提前收尾。命令等待期间拦截 SIGINT，并在 stderr 提示继续等待；会话的正式终止仍由宿主管理。

需要让 Agent 先结束当前回合、真人作答后再由 daemon 唤醒时，用 `botmux ask buttons --no-wait`：daemon 完成登记并确认卡片送达后，命令立即在 stdout 打印 `{"requestId","status":"pending","askId","cardMessageId"}` 并以 0 退出，不阻塞等待答案。作答、超时或失效后仍走同一套持久回执与空闲接续。`--no-wait` 不改变超时：省略 `--timeout` 仍是默认 300 秒，长人工门禁必须同时显式给 `--timeout 3600` 或 `0`。登记或卡片送达确认失败时命令以 3 退出、stdout 为 `status:"error"` JSON。对可重试的传输错误（连接重置、5xx、启动窗口），CLI 会用同一 `requestId` 自动重试至多 3 次——登记按 requestId 幂等，不会重复发卡；确定性 4xx 不重试。确认超时后 daemon 作废该登记，迟到卡片点击被拒、不再唤醒；若作废本身未能持久确认，则保留回执交给 sweep 兜底投递（宁可达，不可静默丢）。若登记时已拿到终态（快速作答/重连命中已有结果/发卡确定失败），CLI 在 stdout flush 后补一次运输确认，避免 sweep 重复续跑。

`--no-wait` 只支持有同会话 sweep 续跑消费者的普通飞书话题/群/私聊 Ask。它强制使用**独立 Ask 卡片**而不是内嵌到当轮 unified reply 卡：CLI 退出后回合立即结束，内嵌未答 Ask 会被终态标记 `runtimeInvalidated` 并禁止点击，独立卡则不受回合终态影响、作答后经 sweep 续跑。native-gateway 核心 Ask（由网关在原执行内轮询）和文档/`doc:` 私聊 Ask（sweep 明确不自动恢复）会被 daemon 以 `no_wait_native_gateway_unsupported` / `no_wait_document_delivery_unsupported`（400）拒绝，这些模式仍用阻塞式 `botmux ask`。

在群聊会话中（包括群共用会话被后台任务/子会话唤醒、当前轮没有飞书来源话题的场景），可用 `botmux ask buttons --into <om_xxx>` 将独立确认卡发送到本群指定话题：daemon 会校验 `<om_xxx>` 必须属于本会话所在的群且为话题根消息（拒绝跨群、不可见或话题内子回复消息）；卡片强制走独立确认卡（不内嵌到其他位置的回复卡），文字作答也限定在该目标话题内结算；答题人、超时与 `--no-wait` 续跑行为不变。显式 `--into` 属于调用参数并随回执持久化：使用同一 `--request-id` 重连时，保持同一 `--into` 会复用原请求/结果，变更或增删 `--into` 会返回 `identity_conflict`（HTTP 409），daemon 重启恢复时也保留该显式话题根（需 CLI 与 daemon 同步升级）。

省略 `--timeout` 仍默认 300 秒，正数范围为 10–3600 秒。显式 `botmux ask buttons --timeout 0` 表示无截止时间，直到真人回答或宿主正式关闭/撤销。CLI 和 daemon 必须同时支持此能力：不带差异的无期限请求走 `/api/asks/no-deadline-v1`，旧 daemon 明确拒绝，不自动降级。Hook、权限确认和其他宿主 Ask 的有限超时策略不变。

每次调用生成一个 requestId，连接暂时丢失时复用同一身份重连，不重复发卡。Daemon 将显式 Ask 作为自有的持久等待处理，保存原卡片身份和绝对期限。有限 Ask 重启跨过期限时返回超时，不重新开始等待；无期限 Ask 使用可 JSON 序列化的 `timeoutMs: 0`、`deadlineAt: 0`，不设置 deadline timer，恢复及 CLI 重连不会因等待时长失效。超时、失效和传输失败都不代表批准。

无期限是等待策略，不是永久授权。指定答题人、原请求身份、nonce 和首个有效答案约束仍有效；宿主关闭/撤销优先于后续答复。恢复结果仍需核对当前问题、方案版本和任务授权范围，不能把旧确认用于新版本。

回答先写入 broker 的持久结果，再转交到显式 Ask 回执。回执成功落盘后才清理 broker 结果，避免在两份存储之间丢失回答。缺失原持久记录时明确失效，不将旧请求当成首次创建。

命令输出结果后发送运输确认。若进程退出、结果未送达，后台保留回执，在原会话空闲且群/话题绑定仍匹配时，使用稳定的 follow-up turn key 接续；失败重试复用同一身份。恢复不创建新任务，不唤醒已关闭会话，不重派已完成业务。私聊不携带仅群聊允许的发送权限。

运输确认只证明结果已写入命令输出，不证明 Agent 已登记真人决定或业务任务已完成。接续方仍须回读原任务、问题、方案版本及当前范围，再消费对应决定；旧版本证据不能批准新范围。这一变更不迁移升级前已发出的 Ask。

对带有原始轮次身份的新显式 Ask，daemon 在确认 stdout 运输回执时核对原轮次、派单尝试和 worker 世代。原轮次已经结束、切换或 worker 已替换时，不把写入 stdout 当作消费，保留回执并在原会话可恢复时派发；重复恢复沿用同一个 turn key。缺少轮次身份的旧回执保持旧行为，不自动重新派发已经确认的历史结果。

## 在确认卡中展示变更

```sh
git diff -- config.json > changes.diff
botmux ask buttons --diff changes.diff --options "accept=采纳,revise=修改,reject=拒绝" \
  --quick --no-text-reply --no-wait --timeout 3600 "是否采纳这次配置变更？"
```

`--diff` 在独立 Ask 卡中按文件折叠展示差异。示例用 `--quick --no-text-reply` 限制为点击选项立即提交。允许文字作答时，卡片送达后才接收文字回复。等待方式、作答权限、超时和返回值沿用普通 Ask。选项只记录决定，Botmux 不会应用补丁。

CLI 读取普通 UTF-8 unified diff 文件，最多 128 KiB。确认前请检查差异中是否有不应公开给收件人的内容。补丁全文随问题保存在本机，重连时同一个 `--request-id` 必须对应同一份内容。带 `--diff` 的评审在首发确认卡前会先向同一收件人发送一份包含完整问题、选项说明与补丁的附件（附件 uuid 由 dispatchUuid 派生，重试/重启去重）；这样终态卡为压进飞书 30KB 上限而截断 prompt、选项说明或 diff 时，任何「完整内容见附件」提示都有同一会话里的真实文件兜底。附件投递失败时不发出确认按钮。

续跑消息只携带补丁的 SHA-256 摘要，完整补丁保留在原回执中。请在飞书中作答，桌面端不展示这类问题，无法展示差异的原生网关会拒绝请求。带差异的请求统一走 `/api/asks/diff-v1`，包括无期限请求。请同时升级 CLI 和 daemon，旧 daemon 不支持时不会退回普通确认卡。含补丁的持久化记录使用更高的模式版本（Ask 记录 v3、续跑回执 v2）：升级后若回退到不识别该版本的旧 daemon，旧版会丢弃这类记录而不是把它恢复成没有补丁的可审批卡；普通 Ask 记录仍保持 v2/v1，不受影响。

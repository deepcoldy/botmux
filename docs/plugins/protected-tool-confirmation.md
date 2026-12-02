# 受保护工具的宿主确认桥接

受保护插件的宿主侧执行器可以复用现有 Ask 卡片，请当前真人确认一次具体操作。桥接只传递确认结果，不执行工具，不选择 OAuth 凭据，不增加任何业务接口。

## 接入边界

- 入口为宿主 IPC `POST /api/protected-tool-confirmation`，使用现有 `fetchDaemonIpc` 的请求认证，客户端验证绑定随机 challenge、完整请求、原始响应、HTTP 状态、应用、端口及 daemon boot ID 的 HMAC 后才解析结果；不加入 sandbox/session-capability 的未信任入口白名单。
- `requestProtectedToolConfirmation` 供可信宿主执行器调用，不能作为普通模型工具暴露。平台提供的 loopback 连接本身不代表宿主身份。
- daemon 从当前活动会话取得应用、真人 open ID / union ID、turn、worker 代次和原话题；请求中同名字段只能用于精确匹配，不能决定确认人或投递位置。
- 仅已启用 `protectedResults`、oncall 沙盒及受管 Lark 绑定的真人活动会话可用。还须当前 worker 的实际隔离报告与 PID/代次吻合且无冲突，按冻结会话形状确认绑定生效；缺报告、远端、adopt、外部 app-server 和 workflow 均拒绝。机器人、定时任务、代用 owner、跨应用身份和恢复后旧代次不能借用该入口。

## 请求与返回

`action=check` 仅核对当前真人上下文，不出确认卡，也不构成执行授权。

`action=confirm` 除 caller 和绝对 `deadlineMs` 外，携带：

| 字段 | 含义 |
| --- | --- |
| `operationId` | 宿主执行器生成的操作标识，沿用 `resource-op-<UUID>` 格式 |
| `revision` | 执行器绑定的结果 `version` 和 `generationId` |
| `resourceIdentity` | 请求将使用的 `user` 或 `bot` 身份；缺省为 `user` |
| `command` / `method` / `url` / `body` | 本次操作的完整请求；不要包含认证头或凭据 |
| `intentHash` | SHA-256(JSON.stringify([command, method, url, SHA-256(body)])) |

deadline 必须在未来五分钟内。原请求和转义后的完整问题均有大小限制；过大直接拒绝；生产 dispatcher 按最终卡片预算再次检查，任何问题或说明截断、无法完整容纳均在发送卡片和附件前拒绝。请求原文走 literal 转义，不识别或规范化其中的 Markdown 链接。卡片复用既有 Ask 的样式，不新建业务卡片协议。

只有绑定真人明确点击“批准本次操作”，且确认结束时身份、worker、原话题、配置及 deadline 仍有效，才返回 `allowed=true`。额外备注、自定义文字、其它人点击、取消、超时、断连均不构成同意。客户端冻结请求并核对操作 ID 和意图哈希，未认证、串请求、跨挑战重放或迟到的响应不予接受，也不自动重试。

返回只有 `ok`、`allowed` 及确认请求的 `operationId` / `intentHash`；不返回业务结果或凭据。调用方仍须检查当前结果版本、资源范围、权限、操作账本及执行 ACK。一次确认不能清除旧 unknown 或授权其它操作；API 成功/失败和副作用状态由执行器自己的账本负责，不能用确认收据代替。

## 生命周期与影响面

桥接使用有截止时间的现有 `registerAskForResponse`，没有新增持久授权状态。daemon 重启或 HTTP 断开时不能恢复旧批准；执行器只能回到新的有效真人轮重新取得确认，并先依据自己的账本判断是否允许继续，不能重放未知写入。

实现不依赖路径、shell 或平台专用进程 API，公共 IPC 与 Ask 路径适用于 macOS/Linux。外层 Claude Code/Codex 等 CLI 和 PTY/tmux 后端共用同一宿主确认路径；未启用受保护配置的会话保持拒绝。多维表格创建、写入、转交、机器人保留编辑权限等策略继续归插件自身维护。

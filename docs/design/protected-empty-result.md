# 受保护空结果回执

已安装的本地插件可以证明一次显式请求的条件查询成功且零行。这是「不投递」结果，
不是查询失败，也不是 provider 已投递。条件判断留在数据服务的 SQL 内；通用宿主不解释
业务谓词，也不检查结果行。

对于带 `skip_if_empty: true` 的受保护调用，仅当私有 `_meta.botmuxHostNoDelivery`
对象严格包含 `schemaVersion: 1`、`readPolicy: receipt-only`、`reason: empty_result`
三个字段，且没有错误标记、没有同时出现交付信封时，才接受该标记。确认前以同一受信
权威复查。接受后把全部返回内容替换为固定回执
`{status: empty_result, delivered: false}`：不转交 provider 发送、不物化产物、不转发
来源文本或元数据。现有按调用查询的状态可以报告 `empty_result`，但不得登记为 provider
已成功投递。没有任何投递或失败记录时，静默定时轮次按既有结算判为 `silent`。

交叠边界：同一轮内更早的一次受保护调用若已写下 `protectedHandoff` unknown 失败
sidecar（例如失败卡补偿投递本身也未获确认），随后的干净 empty 回执不删除、也不覆盖该
sidecar——它记录的是另一张失败卡「可能已发出」的不确定性，按 unknown 绝不静默丢弃的
既有红线，该轮结算仍为 `schedule_send_unknown`。empty 只确认数据臂零行，不能替卡片臂
销账；这是保守方向，不是静默漏报。

这是通用的受保护 MCP 网关路径，与插件、CLI、后端、平台以及定时/即时调用无关。它不新增
调用方身份来源、配置、调度规则、业务 schema 或新的错误/拒绝路径。缺少 opt-in、标记失败
或畸形时，保持既有回退处理。先部署宿主支持，再让生产者发出该标记；旧宿主无法识别此可选
协议，仍走既有失败处理。真实 IM 行为验收独立于网关/组件测试。

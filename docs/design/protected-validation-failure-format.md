# 受保护校验失败格式

成功投影保持原样；失败仅接受以下严格对象：

```json
{"status":"validation_error","issue_codes":["sql_error"],"ck_error_name":"NO_COMMON_TYPE","ck_error_code":386,"retryable":false,"masked_message":"SQL expression is invalid"}
```

`status`、`issue_codes` 和布尔值 `retryable` 必填，其余输入字段可选。只接受上述六个字段；额外字段或格式错误一律由网关映射为 `protected_result_unavailable`。`issue_codes` 最多 32 项，限定 sql_error、parse_error、permission_denied、datasource_error、datasource_unreachable、datasource_timeout、resource_limit_exceeded、internal_error；输出去重排序。引擎错误名按 `^[A-Z][A-Z0-9_]{0,63}$` 校验，不维护名称清单；数字码是安全整数。

`masked_message` 是宿主生成的固定分类摘要，字段名为协议兼容而保留。宿主只根据合法的分类集合选择自己的固定文本，完全忽略上游摘要的选词；SQL、标识符、错误名、原文和标点都不参与生成。多个分类使用固定的多问题提示。省略上游摘要仍能获得宿主指导；提供格式错误的摘要仍失败关闭。

这样既保留了新引擎名称按格式透出的能力，又关闭自由文本摘要中的标点、词表和 SQL 别名编码通道。分类、引擎标识、数字码与重试标记本身仍是协议允许的诊断元数据，不宣称零信息输出，也不替代上游对结构字段可信来源的保证。

原始业务结果不进入投影，宿主不保存原始错误正文。权限、结果读取、受控投递和身份门保持原样。此功能影响所有经过该受保护校验投影的调用，不依赖平台、CLI、会话或定时来源；非受保护调用不使用此格式。

测试使用独立合成输入与真实 MCP 网关，覆盖未知格式、额外字段、新引擎名、无摘要、多问题、编码文本、不同 SQL 上下文、成功投影和非受保护调用。

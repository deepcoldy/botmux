# 受保护插件结果的通用宿主插槽

日期：2026-12-18
状态：实现基线；data-mcp 兼容层处于待迁移状态

## 1. 目标与非目标

本设计把「宿主必须执行的安全边界」与「某个数据插件的工具、查询语言和引擎诊断」分离。新增受保护 MCP 插件只需要宿主管理员在 `bots.json` 中声明策略，不再需要修改 Botmux Core 的工具名分支或校验器。

非目标：

- 不引入 PR #5403 讨论的 protected-topic 旧话题迁移 CLI；
- 不改变 `docs/design/2026-11-24-protected-plugin-results.md` 的跨群遮蔽、pending/unknown 围栏、fail-closed、turn authority、单次 final 占位等不变量；
- 不让插件清单、MCP `_meta`、工具参数或下游响应在运行期修改宿主策略；
- 不把飞书原生 API、`lark-cli` 或持有宿主私有目录权限的进程纳入新的 DLP 承诺。

## 2. 宿主边界与插件边界

### 宿主继续拥有

1. **执行与投递**：可信真人/应用/会话/turn 校验、强制 stdio 隔离、receipt-only 直投、附件快照、投递 ID 派生、pending/unknown 持久围栏、防重及 final 占位。
2. **工具分类**：`metadata`、`delivery`、`host-status`、`projected-status`、`deny` 的解释，以及未声明工具的默认拒绝。
3. **状态出口**：固定 `{status:"submitted"}` 回执；只有宿主显式解锁的 `hostStatusVisible` 才能看到 `delivered`/`unknown`。
4. **状态投影**：固定错误码集合对应的宿主文案、有界诊断标量、成功字段白名单和请求参数白名单。上游正文、数据行、任意错误字符串都不能直接成为模型可见文案。
5. **回读保护**：`resourceOpaque`、`cardTitleOnly` 与既有消息/引用/附件/历史遮蔽。策略位在投递时由 daemon 从冻结会话配置解析，写入保护索引的 `context.readProtection`，之后的读取不依赖某个进程仍持有插件配置。
6. **配置权威**：只有宿主配置和宿主代码可以增删声明。对象式声明一经会话创建即深拷贝冻结，并由 fork/recovery 继承。

### 插件负责

- 实现自己的业务工具、查询、权限检查和结果文件生成；
- 按既有 `botmuxHostDelivery` 协议交付 `readPolicy: "receipt-only"` 的正文和附件；
- 把领域错误归约为宿主已声明的 `issue_codes`，只提供声明允许的诊断标量；
- 理解通用投影协议的状态值和字段，不向宿主要求 SQL、ClickHouse、DLC 或其他领域关键字。

插件**不负责也不能决定**工具是否绕过隔离、状态是否可见、资源是否可回读、卡片是否只显示标题，或兼容默认是否被替换。

## 3. 插槽 A：声明式受保护工具出站策略

沿用现有 `protectedResultTools` 配置字段。数组形式保留 legacy 语义：数组成员必须执行 receipt-only 隔离，未列出的其它工具不默认拒绝；与内置 metadata 声明相交时只加强隔离，不改变原有 lifetime/operation，也不能向默认 deny 目录接纳未知工具。新对象形式用于完整声明，且**未列出工具一律 deny**：

```jsonc
{
  "protectedResults": true,
  "sandbox": "oncall",
  "protectedResultTools": {
    "custom-report-mcp": {
      "hostStatusVisible": true,
      "resourceOpaque": true,
      "cardTitleOnly": true,
      "tools": {
        "inspect_report_catalog": "metadata",
        "render_report": { "mode": "delivery", "statusArguments": ["report_definition"] },
        "report_status": { "mode": "host-status", "hostStatusVisible": true },
        "hidden_status": { "mode": "host-status" },
        "check_report": {
          "mode": "projected-status",
          "projection": {
            "schemaVersion": 1,
            "successStatus": "ready",
            "failureStatus": "invalid",
            "successFields": {
              "report_token": { "type": "string", "pattern": "rpt_[A-Z0-9]{8}" }
            },
            "issueSummaries": {
              "invalid_definition": "Report definition is invalid",
              "upstream_unavailable": "Report service is unavailable"
            },
            "multipleIssuesSummary": "Report validation failed with multiple issue classes",
            "diagnosticFields": {
              "provider_code": { "type": "string", "pattern": "[A-Z][A-Z0-9_]{0,63}" },
              "echoed_names": {
                "type": "string[]",
                "maxItems": 3,
                "pattern": "[A-Za-z_][A-Za-z0-9_]{0,127}(\\.[A-Za-z_][A-Za-z0-9_]{0,127})?",
                "boundToRequestArgument": "report_definition",
                "issueCodes": ["invalid_definition"],
                "when": { "field": "provider_code", "values": ["REPORT_FIELD_UNKNOWN"] }
              }
            },
            "requestArguments": { "report_id": "string", "dry_run": "boolean" }
          }
        },
        "legacy_debug_tool": "deny"
      }
    }
  }
}
```

### 工具模式

| 模式 | 是否执行下游 | 模型可见结果 | 安全约束 |
|---|---:|---|---|
| `metadata` | 是 | 下游结果 | 仅用于宿主明确允许公开的元数据；携带任何 host-delivery envelope 都在 host handoff 前 fail closed |
| `delivery` | 是 | 固定 submitted 回执 | 必须返回 receipt-only host delivery；使用受保护 turn lifetime，失败走既有未知结果/失败卡路径 |
| `host-status` | 否 | 默认 submitted；显式 `hostStatusVisible` 时为本调用人的 `delivered`/`unknown` | 不执行插件代码；重启后没有内存证据时保守返回 unknown |
| `projected-status` | 是 | 版本化安全投影 | 强制真人、应用、会话和当前 turn；不执行 host delivery |
| `deny` | 否 | 固定保护错误 | 在任何下游副作用之前拒绝 |

对象式声明中的未列出工具与显式 `deny` 相同。插件级 `hostStatusVisible` 只控制宿主工具 `botmux_result_delivery_status`；工具级同名位只控制对应的 `host-status` 工具。两者缺省都为 false。

`delivery` 工具可用 `statusArguments` 列出最多 8 个请求参数名。调用结束后，可见的 `host-status` 工具会在 `submitted` 字段里原样返回本次请求中的这些字符串参数，便于模型在后续轮次确认上一次提交的内容。取值只来自宿主收到的本人请求，不读取下游返回；`pending` 时不返回，非字符串或超过 16384 字符的参数省略。记录与状态同生命周期（同一会话、同一调用人的最近一次投递，仅存内存）。`submitted` 表示提交过的参数，不代表执行成功，结论仍以 `status` 为准。

`resourceOpaque: true` 表示即使用户对精确对象拥有既有读取授权，原始资源仍不可经 Botmux 入口回读。`cardTitleOnly: true` 表示已投递卡片最多暴露真实的 plain-text 标题，不从正文、附件名或图片标签推断标题。缺省值均为 false；pending/unknown 围栏不受这两个开关影响。所有对象式声明都会在新索引中持久化完整的两个布尔值（包括双 false），因此显式迁移记录与缺字段的旧记录可区分；旧数组形式不写该字段。

### 锁定与显式迁移

- 缺省合并是单调的：兼容默认的同名工具优先，状态/回读策略位只能保持或增强，普通追加声明不能降级。旧数组成员对内置 metadata 只追加强制隔离，不退化为明文，也不新增通用 delivery lifetime；旧数组中的未知工具仍按默认目录 deny。需要新增工具时使用完整对象式声明。
- `replaceHostDefaults: true` 是唯一的兼容默认退出机制。它只存在于 `bots.json` → 冻结 Session → worker init 的宿主配置链，不存在于插件 manifest 或 MCP 协议。使用它时必须给出完整替代 `tools`；未列工具仍然 deny。
- `project` 函数是仅供宿主兼容代码使用的内部投影器。JSON 配置校验拒绝函数和内部归一化字段；通用插件只能声明 `projection` 数据。
- 修改 live bots 配置不改写已创建会话；fork/recovery 继续复制同一份声明。策略归一化还会深冻结嵌套工具与投影字段，防止后续对象 mutation 改变已接纳行为。

## 4. 插槽 B：通用结构化状态投影协议

`protected-status-v1` 的输入仍是 MCP 单个 text JSON 结果，输出由宿主重新构造：

- `successStatus` / `failureStatus` 缺省分别为 `success` / `validation_error`，可声明为插件协议使用的其它受限 snake_case 常量；
- 成功时必须包含全部 `successFields`，额外上游字段（例如 rows）被整体忽略；字符串按完整正则匹配，整数必须是 safe integer，布尔值必须严格为 boolean；
- 失败时 `issue_codes` 必须非空、最多 32 个且全部在 `issueSummaries` 中，去重并排序；单码使用对应宿主文案，多码使用 `multipleIssuesSummary` 或通用固定文案；
- 失败输入拒绝未声明字段。`masked_message` 即使存在也只用于兼容性校验，绝不会复制其内容；`diagnosticFields` 是唯一可透传的下游诊断标量或有界字符串数组集合；
- `string[]` 诊断必须声明 `maxItems`（1–32）、单项全匹配 `pattern` 和 `boundToRequestArgument`。数组项按 `.` 分段逐一核对原始模型参数和实际转发参数中的词元（每份字符串参数最多 64K）。单项缺省最长 128，可明确声明 `maxItemLength`（1–512）以承接更长的限定名。无效项丢弃，去重后最多保留 `maxItems`，空数组不输出。保留 `issueCodes` 全部错误码白名单与 `when` 已校验标量的精确值条件；
- 可选的 `tokenRules` 由宿主管理员声明一组通用字面量分隔符。未声明时沿用原有字母/数字/下划线词元规则；声明后只提取完整 ASCII 名称，排除字面量和注释。支持 `quotedNames`、`literalQuotes`（单字符引号）、`lineComments`（行注释前缀）和 `blockComments`（`start`、`end`、可选 `nested`）。分隔符为有界 ASCII 标点，互为前缀的开启分隔符拒绝配置；引用名称必须完整闭合且无转义。领域插件可声明自己的具体分隔符和诊断阶段条件；
- `requestArguments` 是可选的模型请求参数白名单，输出位于 `request_arguments`。宿主从本次模型提交参数取值，而不是相信下游回显；未声明参数不会输出。字符串有长度上限，整数和布尔值严格校验；
- `pattern` 只接受线性安全子集：配置期拒绝「重复次数大于 1 的组内再含量词或交替」，覆盖无界 `(a+)+`、`(a|a)*` 与有界 `(a+){2}`、`(a|a){16}` 等组合爆炸形态；有界并不等于安全。`?`、`{0,1}`、`{1}` 等至多重复一次的组仍可携带内层量词，因此现有标识符 pattern 不受影响。需要更强表达力时应改用 RE2 等线性引擎。`projected-status` 不能用裸字符串简写，必须带 `projection`（宿主兼容投影器除外）；
- 任一结构、枚举、字段或请求白名单校验失败都 fail closed，由 Gateway 返回既有 `protected_result_unavailable`，不会退回原始下游结果。

该协议不含查询语言专用词法器、引擎错误名列表或表/列标识符推断。领域标识符需通过管理员声明的词元排除规则、长度及诊断阶段限制；确实需要回显模型自己已经提交的参数时，使用最小化的 `requestArguments`，不要把整段查询文本作为默认诊断出口。`boundToRequestArgument` 只证明下游数组项中的词元来自模型本次请求，不证明它们是某种查询语言的合法标识符，也不会把绑定参数全文额外返回。

### 调用级协议能力标记

Gateway 在每次本地 stdio 工具调用的 `_meta.botmuxTrustedCaller.hostCapabilities` 中按**当前工具实际生效的投影器**注入协议标记：

- 对象式 `projection` 调用注入 `protected_status_projection_v1`；
- 宿主兼容 `project` 投影器只能由其 host-only `projectCapability` 声明标记，现有 data-mcp 的 `validation_sql_identifiers_v1` 因而保留在兼容层；
- 两类投影标记互斥，delivery、metadata 和其它非投影工具不携带任何投影标记；既有 `result_delivery_v1` / `result_delivery_receipt_only_v1` 能力保持不变。

兼容变化：旧标识符能力标记原先可能对所有工具下发，现仅对实际运行兼容投影回调的工具下发。内置兼容默认优先于旧数组声明，原校验工具保留旧标记；其他旧数组中的非投影工具只保留投递能力，依赖旧标记的可选诊断可能减少。

插件只读取宿主注入的可信标记来选择本次响应字段集，不能从模型参数或下游 `_meta` 推断协议。由此旧话题的冻结兼容配置与新话题的通用声明可以在同一插件版本下并存，不需要停机或按机器整批切换。

## 5. data-mcp 平滑迁移与兼容层移除

当前线上行为由 `src/core/plugins/mcp/compat/` 单独承载：

- `data-mcp-legacy.ts` 保存旧工具名映射与旧状态可见性；
- `data-mcp-validation.ts` 保存旧 SQL 标识符扫描、ClickHouse 错误字段及 qplan wire format；
- `data-mcp-read-legacy.ts` 单独保存旧索引回读 fallback，避免只读 Store 加载 SQL/工具投影代码。

Gateway、通用策略归一化、通用投影和 Store 主判断不包含这些业务分支。未改配置的部署继续走兼容声明，因此现有工具、诊断字段、标题遮蔽和状态行为不变。

迁移步骤：

1. **插件仓先行**：在独立 data-mcp 插件仓把 SQL/ClickHouse/DLC 错误归约为通用 issue codes、有界诊断字段和请求绑定的字符串数组，按本次调用的能力标记选择旧/新响应字段，完成插件侧兼容性测试。不要在宿主新增领域错误码。
2. **灰度配置**：在目标 bot 的 `protectedResultTools["data-mcp"]` 写完整的对象式通用声明，并显式设置 `replaceHostDefaults: true`。先在新会话验证 delivery、状态、失败投影和未声明工具拒绝；旧会话继续使用其冻结策略。
3. **保留旧索引保护**：迁移不会重写既有 protected-results-v1。缺少 `context.readProtection` 的旧 data-mcp 记录继续由兼容 fallback 保持 resourceOpaque/cardTitleOnly，不能因切换新协议而放开历史消息。
4. **全量切流**：确认所有受管部署均已显式声明并切换到新会话后，移除 `legacyProtectedResultPolicies()` 的默认注入和旧 SQL 投影器。此步骤不再改变已显式迁移部署的行为。
5. **最终清理**：只有当运维确认不再有需要读取的旧格式 data-mcp 索引后，才删除旧索引 read fallback。若仍需读取历史结果，可以长期保留这个无 SQL 语义的极小 fallback；不得为了删代码而降低历史记录保护。

兼容层的废弃顺序是「插件通用化 → 显式配置替换 → 默认注入移除 → 旧索引 fallback 按实际存续情况移除」，不提供静默自动降级或全局关闭保护的捷径。

## 6. 回归与验收

- 使用与 data-mcp 无关的 `custom-report-mcp` 合成插件，经真实 stdio MCP Gateway 覆盖五种模式、默认 deny、状态可见性、成功/失败投影、请求参数白名单、请求绑定的有界数组诊断、调用级能力标记和宿主配置防降级；
- 经真实 `deliverProtectedResult` 与 `ProtectedResultStore` 验证附件、标题遮蔽、授权后 resourceOpaque 以及新建 Store 后的持久策略；
- 经 daemon worker-pool 投递路径验证通用 `readProtection` 确实由宿主写入，而不是测试自行按插件 ID 特判；
- 既有 data-mcp 兼容测试继续覆盖 SQL 词法对抗样例、qplan 格式、工具分类、定时 turn、失败交付、旧索引标题/资源行为，以及旧数组成员对内置 metadata 的强制隔离和未知工具拒绝；
- 配置加载、fork/recovery 深拷贝以及全部既有 protected-* / mcp-gateway* / result-* 定向回归必须保持通过。

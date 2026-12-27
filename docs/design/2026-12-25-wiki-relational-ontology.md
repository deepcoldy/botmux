# Compiled Wiki × Lightweight Relational Ontology: 轻量关系本体、权限裁剪与渐进披露设计

> 状态：RFC v1.0（承接 [2026-12-16 Proactive Cognition × Compiled Wiki](./2026-12-16-proactive-cognition-and-compiled-wiki.md)、[2026-12-19 Unified Trace × Compiled Wiki × RSI](./2026-12-19-unified-trace-wiki-rsi.md) 与 [2026-12-21 Compiled Wiki v2](./2026-12-21-compiled-wiki-v2-model-invariant-context.md)；本 PR 落地阶段 1 内核、Gate 6 确定性校验、渐进披露 CLI 与三段式 L1 索引编译器）

## 1. 背景与第一性原理：为什么需要「轻量关系本体」

Compiled Wiki v2（#5823 / #5871）已确立「抗模型折旧的高私有熵上下文」契约（别名、废止链、假设前提、复核日期），但载体仍停留在 **Markdown 文档页粒度**。当个人 AI 分身（`personal-substitute`）、团队协作与主动认知（Proactive Cognition）走向真实生产时，会立即碰到三个仅靠平面 Markdown 无法优雅解决的硬问题：

1. **关系拓扑分散在散文里，无法精准 1–2 跳召回**：人、服务、仓库、决策、不变量与外部依赖之间是有向强类型关系；把全量文档塞进 Prompt 会触发上下文膨胀，而纯全文检索难以稳定回答「某服务的 2 跳上下游和对应拍板约束是什么」。
2. **现实世界本质是「信息差 + 权限边界」**：同一套本体里，对本人、同组同事、外部群成员可见的实体与字段密级截然不同（例如个人 AI 分身代答时，不能把机密字段或仅限私域作用域的实体顺着关系边泄漏出去）。
3. **L1 总目索引需要兼顾高信噪比与确定性门禁**：会话启动注入的 `index.md` 必须严守 `<= 200` 行 / `<= 16 KiB` 硬上限，既要呈现高密度私有别名词典与现行关键裁决，又必须保持 Gate 2 正式页 1:1 严格双射不破。

因此，本设计在 `src/core/wiki/` 中引入**零外部数据库依赖、纯 Git-Native YAML、默认关闭（opt-in）、100% 领域无关**的轻量关系本体层（`ledger/`）：

- **零外部运行时依赖**：仅复用仓库既有 `yaml` 解析器，不引入图数据库或独立服务进程；Git 原生可 diff、可审阅、可回滚。
- **默认关闭、100% 向后兼容**：未建 `ledger/` 目录的既有 Compiled Wiki 零行为变更、零性能开销。
- **模型外确定性权限与门禁**：`SecurityLabel`（`classification` / `acl_scopes` / Sub-Cell `field_overrides`）与 Gate 6 校验全部由纯 TypeScript 确定性执行，零 LLM 参与裁决。

---

## 2. 四阶段演进路线（与 Compiled Wiki v2 PR-3 ~ PR-5 合流）

| 阶段 | 主题 | 范围与边界 |
| :--- | :--- | :--- |
| **Phase 1（本 PR）** | 轻量关系本体内核 + Gate 6 + 渐进披露 CLI + 三段式 L1 编译器（原 Wiki v2 PR-3） | `src/core/wiki/ontology.ts`、`linter.ts`、`store.ts`、`src/cli/wiki-command.ts`（`query` / `graph` / `trace` / `build-index`），零破坏既有路径 |
| **Phase 2** | 权限感知的多本体只读叠加挂载 + 对接 `personal-substitute`（原 Wiki v2 PR-4 升维） | `Team` 只读底座 + `Personal` 覆盖层确定性分层挂载；为只读 AI 分身代答按提问人/作用域注入裁剪视图 |
| **Phase 3** | 热态世界黑板（`<= 6 KiB`）+ 主动认知参考插件 | 标准 opt-in 插件消费 `observations`，结合本体 1–2 跳子图维护 `OpenLoop`、`AttentionBudget` 与 `TrustLevel (L0–L3)`，经 `micro_feedback` 自校准并喂入 `<CognitionHealthPanel />` |
| **Phase 4** | 轨迹失败归因自生长 + 物理遗忘 + 腐化审计（原 Wiki v2 PR-5 升维） | 消费 `trace.settled` / `corrected` 生成 `missing_ontology_context` 提案；落地 `botmux wiki audit` 与跨载体 `atomicForget` |

---

## 3. Phase 1 数据模型（`ledger/`）

当 Wiki 根目录下存在 `ledger/` 子目录时，采用以下领域无关契约：

### 3.1 `ledger/schema.yaml`

```yaml
version: 1
updated: "2026-12-25"
entity_types:
  - person
  - service
  - decision
relation_types:
  - owns
  - depends_on
  - governs
entity_files:
  - entities.yaml
relation_files:
  - relations.yaml
```

- `entity_types` / `relation_types`：小写 slug（`^[a-z][a-z0-9_-]{0,63}$`），去重。
- `entity_files` / `relation_files`：仅允许位于 `ledger/` 顶层的安全 `.yaml` / `.yml` 文件名（禁止 `/`、`\`、`..`、控制字符与符号链接）。

### 3.2 实体文件（`entities:`）

每个实体包含：
- `id`（必填）：`<type>:<slug>`（`^[a-z][a-z0-9_-]{0,63}:[a-z0-9][a-z0-9._-]{0,127}$`），前缀必须等于 `type`，全局唯一。
- `type`（必填）：必须属于 `schema.entity_types`。
- `title`（必填）：有界非空单行文本。
- `fact`（可选）：精炼事实断言（最多 3 行）。
- `aliases`（可选）：非空单行别名数组；单实体内忽略大小写/空白不得重复，全图 `active` 实体间不得冲突。
- `status` / `superseded_by`（可选）：`active`（默认）|`superseded`|`deprecated`；仅 `superseded` 时必填且必须指向存在的其他实体 ID，禁止自引用与废止环。
- `page`（可选）：安全的 Wiki 根相对 `.md` 路径，全图模式下 Gate 6 校验对应正式页存在。
- `sources`（可选）：原始出处指针数组，供 `botmux wiki trace` 反茧房穿透溯源。
- `updated`（可选）：合法日历日期 `YYYY-MM-DD`。
- `props`（可选）：领域自定义键值对象（拒绝 `__proto__` / `constructor` / `prototype` 原型污染键与非有限数）。
- `security`（可选）：
  - `classification`: `public | internal | confidential | secret`（默认 `internal`）
  - `acl_scopes`: 允许访问的作用域列表（空数组/省略表示无额外作用域限制）
  - `field_overrides`: 针对 `props` 键的 Sub-Cell 字段密级覆写映射

### 3.3 关系文件（`relations:`）

每条有向边包含：
- `s`、`t`（必填）：两端必须指向已存在的实体 ID（**0 悬空外键**）。
- `r`（必填）：必须属于 `schema.relation_types`（**0 未知谓词**）。
- 同一 `(s, r, t)` 三元组不得重复（**0 重复边**）。
- 可选字段：`qualifier`、`weight`（有限正数）、`valid_from` / `valid_until`（`YYYY-MM-DD` 且 `valid_from <= valid_until`）、`sources`、`updated`、`security`。

---

## 4. 安全与确定性门禁不变量

1. **显式开启边界（100% 兼容既有 Wiki）**：仅当 `<wikiDir>/ledger/schema.yaml` 存在（或存在大小写/扩展名变体如 `SCHEMA.YAML` / `schema.yml` 时显式报错要求小写 `ledger/schema.yaml`）才启用 Gate 6；既有 Wiki 中不含顶层 schema 的无关 `ledger/` 目录不启用本体结构校验或统计，确保普通内容不阻塞既有 `bot-memory` 或常规 Wiki 写入。Gate 6 开关不影响第 3 条的 YAML 内容安全扫描。
2. **符号链接与 FIFO 零容忍**：启用 Gate 6 后，遍历 `ledger/` 时逐段 `lstatSync` 拒绝任意符号链接与非普通文件；读文件使用 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` 并受 `maxFileBytes`（默认 256 KiB）及实体/关系数量硬上限保护。未启用 Gate 6 时不报告无关结构错误，但常规 YAML 无法读取或超出单文件预算会使 Gate 4 内容扫描失败，不得静默漏扫。
3. **Gate 4（密钥）与 Gate 5（私密 IM ID）大小写不敏感全覆盖**：`lintCompiledWiki` 对 `ledger/` 下**所有**大小写不敏感的 `.yaml`/`.yml`（含 `.YAML`/`.YML` 及未登记文件）执行与 Markdown 一致的密钥与私密 IM 标识符扫描，杜绝借扩展名大小写或未登记 YAML 文件绕过安全门禁。schema 启用判定与递归遍历复用同一目录快照，结束后要求连续两轮目录代际一致；遍历中出现/消失 schema 或相关 YAML 时，本轮以 Gate 4/6 失败而非返回过期干净结果。
4. **Gate 6（关系本体完整性）与非法 `security` Fail-Closed**：校验 schema、实体 ID/类型唯一性、跨实体废止链与活跃别名冲突、`page` 指向正式页存在性、关系 0 坏外键 / 0 未知谓词 / 0 重复边及合法 `security` 声明；任何非法 `security` 声明（如非数组 `acl_scopes`、非法 `classification` 或 `field_overrides`）必须标记为无效并在 Principal 投影与共享索引中 **fail-closed**，不得回落为默认开放标签。
5. **Principal 裁剪与错误通道零泄漏**：当调用方传入 `principal`（`maxClassification` 与/或 `scopes`）时，不可见实体既不作为检索命中也不作为 BFS 邻居暴露，任何关联不可见实体的边一律裁除；可见实体的 `props` 按 `field_overrides` 执行 Sub-Cell 剥离，仅返回被裁剪字段名 `redactedFields`；查询/图/溯源返回的 Gate 6 `errors` 对受限 principal 自动脱敏为聚合计数提示，避免借错误文本侧信道泄露隐藏实体 ID 或别名。注：Phase 1 CLI 的 `--max-classification`/`--scope` 属于调用方自报过滤参数（默认无限制宿主视角），真实会话/分身级强制主权绑定在 Phase 2 完成；正式页本身在 Phase 1 尚无页面级 ACL，Section 3 仍列出全部正式页，分身场景由 Phase 2 宿主机投影收敛。
6. **三段式 `build-index` 严格守卫 Gate 2 双射与预算**：Section 1（私有别名词典）与 Section 2（Active 关键裁决）使用反引号路径引用而非重复 Markdown 链接；Section 3（L2 分域页）保留全量正式页精确 1:1 相对 Markdown 链接。`--write` 在跨进程写锁内执行，先对内存候选完成完整 Gate 1–6 lint（Gate 4/5 同时覆盖候选 Markdown、既有 Markdown 与全部 ledger YAML）并预检 Section 3 容量；发布前校验旧 index 身份/内容与旧 inode 原地修改，发布后重新 lint 实际文件。输入交叠时最多两轮重新收集与预检，最终失败不得返回成功，且仅在当前 index 仍是本次候选时回滚；外部新版本不被覆盖，未发布临时文件统一清理。
7. **渐进披露失败语义真实可分**：graph 的 seed 截断与 BFS/edge 截断分别记录，seed 被裁掉不得提前终止保留种子的遍历，最终 `truncated` 取两者并集；trace 对正式页区分“文件不存在”和“文件存在但有界读取失败”，后者保留 `exists:true`、返回 `readError` 并使结果 `errors` 非空，不得把超限或不可读页面误报为 `not_found`。

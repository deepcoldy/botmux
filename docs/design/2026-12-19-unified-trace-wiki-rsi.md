# Unified Trace × Compiled Wiki × RSI: 统一记忆、双轨编纂与评测门禁架构设计

> 状态：RFC v1.0（承接 [2026-12-16 Proactive Cognition × Compiled Wiki](./2026-12-16-proactive-cognition-and-compiled-wiki.md)，定义 PR-A / PR-B / PR-C 三段增量契约与实测落地边界）

## 1. 背景与目标

[2026-12-16 设计文档](./2026-12-16-proactive-cognition-and-compiled-wiki.md) 落地了 Compiled Wiki 内核、`botmux wiki` CLI、`SessionStart` L1 只读注入、插件观测分发流（`contributions.observations`）、结构化人机微反馈路由与只读遥测契约；另一方面，Botmux 的 Oncall 链路也已具备会话轨迹归档（Trace）与周期自改进（`oncall-improvement`）能力。

当两套能力在真实团队协作与日常研发中共存时，暴露出四个亟待统一的结构性问题：

| 痛点 | 现状局限 | 统一架构目标 |
| --- | --- | --- |
| **事实与步骤混装** | 自改进将架构事实、历史排障结论与操作步骤一并堆进 `SKILL.md` / Role，导致 Skill 体积持续膨胀、命中噪音上升。 | 确立**四层记忆分工**，事实性领域知识沉淀入 Compiled Wiki，程序性 SOP 保留在精简 Skill。 |
| **普通模式与 Oncall 割裂** | 轨迹采集与自进化只覆盖 Oncall 群，日常研发、评审与个人助理会话的纠错经验无法复用。 | 以同一套 `TraceBundleV1` 契约与 `mode: 'oncall' \| 'general'` 统一双模式，并支持 Per-Wiki `traceModes` 隔离。 |
| **编纂与回滚缺乏闭环** | 缺少标准化的单写者后台编纂插件、确定性门禁回滚、跨成员脱敏 Trace 共享与人工审查控制台。 | 通过标准插件 `examples/cognition-compiler-plugin` 提供双轨编纂器、团队 Trace Hub 与本地只读/受鉴权 Console。 |
| **进化缺少量化回归门禁** | 修改 Wiki 或 Skill 后依赖人工肉眼抽查，难以量化准确率提升、返工率变化或 Token/Skill 膨胀回归。 | 引入确定性 5 维 **RSI（Recursive Self-Improvement）评测门禁**，从真实 Trace 蒸馏基准题执行 A/B 门禁。 |

整体架构延续 Botmux 核心原则：**宿主保持最小通用原语与确定性安全护栏，语义编纂与评测进化下沉为可插拔、默认关闭（opt-in）、可独立回滚的标准插件**。

---

## 2. 四层记忆分工与数据流

本架构在既有 L0–L3 热冷分离基础上，显式划定**四类存储载体**的读写边界，避免知识重复拷贝与互相污染：

```text
  普通模式会话（群聊 / 话题 / 可选私聊）     Oncall 会话（告警触发 / 排障群）
                    │                                   │
                    └─────────────────┬─────────────────┘
                                      ▼
  ┌─────────────────────────────────────────────────────────────────────────┐
  │ 1. 情景层 · Trace（只追加归档 + 脱敏 Team Trace Hub，TraceBundleV1）     │
  │    meta.json · origin.json · summary.json · events.jsonl · metrics      │
  └──────────────────────────┬──────────────────────────────┬───────────────┘
                             │ 增量游标扫描（按 wikiId/mode）│ 蒸馏 EvalCase
                             ▼                              ▼
  ┌────────────────────────────────────────────┐   ┌────────────────────────┐
  │ 单写者双轨编纂器（cognition-compiler 插件） │   │ 离线 RSI 评测门禁      │
  │ · 消费 inbox/ 便签 + 增量 Trace + 业务仓只读│   │ · 5 维 A/B Benchmark   │
  │ · 强制 botmux wiki lint + 失败快照回滚     │   │ · Gate PASS / FAIL     │
  └──────┬─────────────────────┬───────────────┘   └────────▲───────────────┘
         │                     │                            │
         ▼                     ▼                            │
  ┌──────────────────┐  ┌─────────────────────────┐         │
  │ 2. 热态工作记忆  │  │ 3. 冷态长期记忆         │─────────┤
  │ OpenLoop 状态机  │  │ Compiled Wiki（Git）    │         │
  │ watching/nudged/ │  │ L0 SCHEMA · L1 index.md │         │
  │ waiting_human/   │  │ (≤200行/≤16KiB) · L2 页 │         │
  │ escalated        │  └─────────────────────────┘         │
  └────────┬─────────┘                                      │
           │ 注意力预算（L0–L3）+ 4 态微反馈                 │
           │（accepted / snoozed / dismissed_noisy /        │
           │  corrected → 写回 inbox/）                      │
           ▼                                                │
  ┌─────────────────────────────────────────────────────────┴───────────────┐
  │ 4. 程序层 · Skill / Role（业务仓只读扫描 + 进化提案与独立 .patch 导出）   │
  │    保持 SOP 精简（≤180 行 / ≤6000 B），严禁静默改写外部业务仓库          │
  └─────────────────────────────────────────────────────────────────────────┘
```

| 记忆层 | 载体 | 写入方式 | 职责边界与硬约束 |
| --- | --- | --- | --- |
| **情景层（Episodic）** | Trace 目录与 Team Trace Hub（`records/<traceId>.json` + `index.jsonl`） | 宿主运行时按会话追加；跨成员通过脱敏 `TraceBundleV1` 校验导入 | 保存原始排障/协作证据与指标（轮次、工具步、错误数、Token、已加载 Skills），不直接注入 LLM 上下文。 |
| **热态层（Working）** | 插件状态存储 `open-loops.json` + 注意力预算状态 | 编纂器检测冲突/低置信/高返工与失败观测写入；4 态微反馈驱动流转 | 管理短期未闭环承诺、疑问、矛盾与观察项；绝不直接堆砌进 Wiki Markdown。 |
| **冷态层（Semantic）** | Compiled Wiki（Git 仓库：`SCHEMA.md`、`index.md`、`log.md`、L2 正式页） | 多会话只向 `inbox/` 原子写便签；单写者编纂器合并更新、重建双射索引并提交 | 承载高复用实体、主题、决策、偏好与排障模式；L1 注入严格受 `≤ 200 行` 且 `≤ 16 KiB` 约束，每次写入过 5 项零容忍 Lint。 |
| **程序层（Procedural）** | 业务仓/工作区 `SKILL.md` 与 Role 定义 | 插件**只读扫描**并产出带统一 Diff 与膨胀指标的 `EvolutionProposal`；批准仅导出 `stateDir/patches/*.patch` | 保持操作步骤精简（膨胀阈值 `> 6000 B` 或 `> 180 行`）；将静态架构事实剥离回 Compiled Wiki，避免 Skill 臃肿。 |

---

## 3. 普通模式与 Oncall 统一引擎

两类会话共享同一套轨迹结构（`ExportedTraceRecord`）、同一套脱敏导出/导入协议（`TraceBundleV1`）和同一套编纂/评测管线，仅通过元数据字段与策略边界区分：

1. **统一采集范围（PR-B）**：在 `BotDefaultOncall` 扩展可选字段 `traceScope?: 'oncall_only' | 'group_regex' | 'all_chats'` 与 `traceIncludePrivate?: boolean`（默认 `false`）。省略 `traceScope` 时保持 100% 向后兼容：若开启既有群名正则（PR #5531）则推导为 `'group_regex'`，否则为 `'oncall_only'`。
2. **模式标注与来源兼容**：每条 Trace 明确标记 `mode: 'oncall' | 'general'` 与 `scope: 'chat' | 'thread' | 'p2p'`。摘要与标题提取统一兼容宿主真实信封结构（`summary.value.signal` → `origin.value[0].text` / `trigger` 优先 → `origin.signals[0].text` → 安全脱敏的 `chatLabel` → 首条用户事件 → `Trace <id>`）。
3. **Per-Wiki `traceModes` 隔离**：单个编纂插件可托管多个独立 Wiki 实例（如团队 Oncall Wiki 与个人日常 Wiki）。每个 Wiki 可配置可选 `traceModes?: Array<'oncall' | 'general'>`（默认不限以保持兼容），并为每个 `wikiId` 独立维护增量扫描游标（`trace-cursor.json` v2，兼容读取旧单游标结构）：
   - 团队 Oncall Wiki 配置 `traceModes: ["oncall"]`，仅消费 Oncall Trace，防止个人私聊偏好混入共享团队知识库；
   - 个人日常 Wiki 配置 `traceModes: ["general"]`，独立消费普通模式 Trace 且互不干扰彼此游标推进。
4. **团队 Trace Hub 协作**：通过脱敏 Bundle（`schemaVersion: 1`, `format: 'botmux-trace-bundle'`, `sha256` 校验）实现跨成员共享。导入时优先保留每条 Trace 自身的 `meta.contributor || contributor`（为空才回退 `bundle.contributor`）与不含私密 ID/密钥的 `chatLabel`，按 `traceId` 去重并返回 Hub 当前总记录数。

---

## 4. 三段增量拆分与向后兼容性（PR-A / PR-B / PR-C）

为控制单次变更评审半径并允许按需独立部署，架构拆分为三个零文件重叠的增量段：

| 增量段 | 边界与职责 | 关键契约与兼容性 |
| --- | --- | --- |
| **PR-A（宿主认知扩展）** | `src/core/cognition/`、`src/core/plugins/observations/`、`src/services/oncall-improvement/` 及最小 emit 接线。 | ① 新增观测源 `trace.settled`（事件类型 `trace_settled`，`meta` 仅传 `mode / turnCount / hasSummary / loadedSkillCount / traceDirHash`，不传宿主原始路径）；② `oncall-improvement` 增加默认关闭的 `wikiInboxEnabled?: boolean`，显式开启且配置合法 `compiledWiki.root` 时将程序性 Skill 改进与事实性 `wikiNotes[]` 分流，且仅在审批后原子写入 `inbox/`（绝不直写 L2 或 `index.md`）。 |
| **PR-B（普通模式 Trace 与 Hub CLI）** | `src/services/oncall-trace*.ts`、`src/cli/trace-command.ts`、Dashboard Trace 筛选与默认配置 UI。 | ① 扩展 `traceScope` / `traceIncludePrivate` 且 100% 兼容旧配置；② 新增 `botmux trace export \| import \| stats` CLI（默认开启 `--redact`，单次随机盐值假名化平台原始 ID 并剥离宿主机路径）；③ Dashboard 增加 `all \| oncall \| general`、状态、Skill 与搜索筛选。 |
| **PR-C（标准认知编纂器插件）** | 全部收敛在 `examples/cognition-compiler-plugin/`（核心后端 `src/`、评测与分析引擎 `eval/`、零依赖 Console UI `web/`）。 | **兼容存量 Botmux 3.79.0**：构建产物 `dist/observations/index.json` 仅声明 4 个存量观测源（`im.message` / `vc.meeting` / `schedule.run` / `trigger.result`）以通过存量 `convention-scanner`；服务端 `POST /observations` 同时接受 `trace.settled`；无 PR-A 时仍通过配置 `traceDirs` 的增量游标独立运行。 |

---

## 5. 双轨编纂器、Lint 门禁与 Git 原子回滚

`examples/cognition-compiler-plugin` 实现标准的单写者编纂闭环，支持 `heuristic`（零外部模型、确定性运行）、`http-llm`（仅允许 `https://` 或 loopback，API Key 仅经环境变量读取且错误不回显密钥）与 `mock` 三种驱动：

1. **单写者并发互斥**：按规范化 Wiki 根路径在 `stateDir/locks/` 创建 `O_CREAT | O_EXCL | O_NOFOLLOW` 文件锁（带进程存活检查与过期清理），并发编译直接返回 `409 compile_in_progress`。
2. **空输入快速短路与预快照**：若目标 Wiki 既无待消费 `inbox/` 便签，也无匹配其 `traceModes` 的增量 Trace，直接返回 `status: 'noop'`；否则在任意写盘前对工作区（不含 `.git`）做完整临时快照。
3. **双轨产出与严格双射索引**：
   - **Wiki 轨**：按 `entities / topics / decisions / preferences / patterns` 创建或合并正式页，移除已消费 `inbox/` 便签至 `stateDir/consumed-inbox/<wikiId>/<runId>/`，调用 `renderBijectiveIndex` 重建与全部正式页严格双射且 `≤ 200 行 / ≤ 16 KiB` 的 `index.md`，并追加 `log.md`。
   - **热态与程序轨**：生成去重后的 `OpenLoopRecord` 与 `EvolutionProposal`；`CompilerRunSummary.summary` 在去重落盘**之后**基于实际新增数生成，保证文字摘要与结构化计数完全一致。
4. **确定性 Lint 门禁与原子回滚**：提交前强制运行 `botmux wiki lint` 5 项硬门禁（Frontmatter、索引双射、零断链、零凭据、隐私边界）。若任一门禁失败（或 `dryRun: true`），立即从预快照恢复全部工作区文件并撤回已移出的 `inbox/` 便签，不落盘提案与 OpenLoop，也不移动 Git `HEAD`。
5. **可审计 Git 历史与安全回退**：Lint 绿灯后执行本地 Git 提交（禁用 GPG 依赖）；支持通过 `POST /api/wikis/:wikiId/rollback` 以严格 hex SHA 校验执行 `git revert --no-edit`，回退后再次校验 Lint，若回退本身破坏 Lint 则立即复位 `HEAD` 返回 `422`。

---

## 6. 业务仓只读绑定与防膨胀提案

为治理业务仓库中 Skill 越写越长、与 Trace 实际排障脱节的问题，编纂器支持只读挂载多个外部 `businessRepos`：

1. **只读覆盖率与健康分类**：`scanBusinessReposReadOnly` 跳过 `.git` / `node_modules` / `dist` / 隐藏目录与符号链接，以 `O_NOFOLLOW` 有界读取匹配 `skillGlobs` / `knowledgeGlobs` 的 Markdown 文件，对照 Trace 的 `loadedSkills` 与文本命中统计 `traceHits` 与仓库级 `coverage`，并将资产分类为：
   - `bloated`：Skill 超过 `6000 B` 或 `180 行`；
   - `active`：存在 Trace 命中且未膨胀；
   - `stale`：无 Trace 命中且文件修改时间超过 90 天；
   - `unused`：其余未命中资产。
2. **真实基线 Diff 与负增长瘦身计量**：
   - 针对高频/高返工的未覆盖 Trace，生成新增 Skill 提案；
   - 针对 `bloated` Skill，读取既有文件真实字节数与内容（只读），生成对比原文件的合法 Unified Diff，计算真实的 `beforeBytes`、`afterBytes`、负向 `deltaBytes` 与负向 `deltaPct`（`bloatRisk: 'low'`），控制台以「瘦身 -XX.X%」呈现。
3. **只导出补丁、永不静默改仓**：审核批准提案（`POST /api/proposals/:proposalId/decision`）仅更新审核状态并将补丁落盘至 `stateDir/patches/<proposalId>.patch`，绝不直接修改外部业务仓库文件。

---

## 7. RSI 5 维评测门禁与微反馈闭环

`examples/cognition-compiler-plugin/eval/` 提供零外部依赖的离线评测与团队轨迹分析引擎：

1. **Trace → EvalCase 自动蒸馏（`distiller.ts`）**：
   - 兼容 `ExportedTraceRecord` 与原始 `{ meta, origin, summary, events }` 归档；内置纵深防御脱敏（剥离私钥、Token、URL 凭据、平台原始 ID 与宿主机路径，同时保留 `POST /v1/orders`、`HTTP 504`、`cfg-419` 等运维标识）。
   - 自动抽取加权检查点（`cp_signal`、`cp_root_cause`、`cp_evidence`、`cp_action`、`cp_guardrail`），根据摘要完整度、关闭状态、错误数与人工反馈计算 `trustScore`（人工 `corrected` 赋予最高权重）。
   - 自动抽取 `forbiddenTerms` 时保留反模式限定词（如 `盲目客户端重试`、`直接重启`），避免从非人工 `correctionText` 将出现在 `inputSignal` 主题中的中性短词或与 `requiredTerms` 重叠的词误标为禁词。
2. **确定性 A/B Benchmark 与否定语境豁免（`benchmark.ts`）**：
   - 模拟 L1 索引 Token 开销与基于中英文混合分词 + BM25 的按需 L2 懒加载（Top-3 Wiki 页 + Top-3 Skill），支持同步确定性评分与可选异步 `replayScorer`（供接入外部模型或 LLM-as-Judge）。
   - 检查 `forbiddenTerms` 时启用**子句级否定语境识别**：若命中位置前 10 字符或同一子句前缀（无逗号/句号/分号/换行）含明确否定词（如 `禁止`、`严禁`、`不要`、`切勿`、`avoid`、`do not`、`never` 等），不误判为违反禁词；任何非否定语境出现仍触发回归惩罚。
3. **5 维门禁阈值（默认 `EvalGateThresholds`）**：

| 维度 | 指标 | 默认硬门禁 | 说明 |
| --- | --- | --- | --- |
| **1. 准度** | `candidate.accuracy - baseline.accuracy` | `>= -0.02` | 允许波动不超过 -2%，防知识退化 |
| **2. 返工率** | `candidate.reworkRate - baseline.reworkRate` | `<= +0.05` | 结合关键检查点缺失与非否定禁词命中判定 |
| **3. 上下文成本** | `avgPromptTokens` 增幅 | `<= +15%` | 零基线冷启动时跳过相对增幅误拦 |
| **4. 体积与索引边界** | `wikiIndexLines` / `skillTotalBytes` 增幅 | `<= 200 行` / `<= +20%` | 守住 L1 上下文硬上限与 Skill 防膨胀 |
| **5. 噪声控制** | `noisyRate`（`dismissed_noisy` 占比） | `<= 25%` | 结合注意力预算连续 3 次 `dismissed_noisy` 自动降级 L0 |

4. **人机微反馈与渐进信任（L0–L3）**：
   - 支持宿主卡片回调（`POST /card-actions`，幂等键去重）与 Console 手动触发四态微反馈：`accepted` / `snoozed` / `dismissed_noisy` / `corrected`；
   - `corrected` 自动写入 Wiki `inbox/` 并在下一轮编译合并；连续达到阈值（默认 `3` 次）`dismissed_noisy` 强制降级回 `L0` 静默观察并记录审计日志。

---

## 8. 安全不变量

1. **回环隔离与写操作鉴权**：HTTP 服务强制绑定 `127.0.0.1` 并校验 `Host` 头；所有变更型 `POST /api/*` 校验同源 `Origin`（拒绝 `Sec-Fetch-Site: cross-site`）与 `X-Console-Token`（`0600` 权限文件 `O_NOFOLLOW` 读取 + `timingSafeEqual` 比对）；上游 `/observations`、`/card-actions`、`/telemetry` 使用独立 Bearer Token，缺失即 fail-closed 返回 `401`。
2. **路径与解析防护**：所有路径参数经 `resolveSafePath` / `realpathSync` 验证，拒绝 `..`、编码穿越、NUL 字节、隐藏文件与符号链接逃逸；JSON 解析过滤 `__proto__` / `constructor` / `prototype` 并限制嵌套深度；YAML Frontmatter 拒绝锚点/别名与超长头部；所有请求体按路由施加字节上限（观测/卡片 `64 KiB`、常规 API `256 KiB`、Trace Bundle 导入 `16 MiB`）。
3. **静态控制台严格 CSP 与零 XSS 表面**：响应强制附加 `Content-Security-Policy`（`default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'`）、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`；前端纯原生 ES Module + 纯 DOM 构建，零 `innerHTML`、零内联脚本/样式、零 `eval`，Markdown 链接仅放行白名单协议与安全站内路径。
4. **隐私红线与零凭据落盘**：导出 Bundle 默认强制脱敏（HTTP 导出拒绝 `redact: false`）；Wiki 编译、Inbox 写入、Eval 蒸馏与遥测快照均执行凭据、宿主机路径与平台原始 ID 清洗。

---

## 9. 分阶段路线图与当前验证状态

| 阶段 | 范围 | 当前状态 |
| --- | --- | --- |
| **Phase 1（已落地主干）** | Compiled Wiki 内核、`botmux wiki` CLI、`SessionStart` L1 只读注入、插件观测分发流、微反馈路由与遥测契约。 | 已合入主干并持续回归保护 |
| **Phase 2（PR-A / PR-B / PR-C）** | 宿主 `trace.settled` + Oncall 双轨分流（PR-A）；普通模式 Trace 采集与 `botmux trace` Hub CLI（PR-B）；`cognition-compiler-plugin` 单写者双轨编纂器、RSI 5 维评测引擎与 5 视图本地 Console（PR-C）。 | 三条增量分支已实现契约对齐，PR-C 后端/评测/前端已完成实机端到端与浏览器验收 |
| **Phase 3（后续演进）** | 接入线上模型回放 `replayScorer`（可选 LLM-as-Judge）、多副本集群下的远程 Trace Hub 同步与跨仓 PR 自动草拟（仍维持人工确认与独立回滚护栏）。 | 规划中（不改变现有 L0 默认静默与只读业务仓不变量） |

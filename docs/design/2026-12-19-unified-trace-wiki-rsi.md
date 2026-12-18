# Unified Trace × Compiled Wiki × RSI: 统一记忆、双轨编纂与评测门禁架构设计

> 状态：RFC v1.6（承接 [2026-12-16 Proactive Cognition × Compiled Wiki](./2026-12-16-proactive-cognition-and-compiled-wiki.md)，定义 PR-A / PR-B / PR-C 三段增量契约；本文严格区分 **已实现能力**、**设计目标** 与 **已知限制**，不做绝对安全承诺）

## 1. 背景与目标

[2026-12-16 设计文档](./2026-12-16-proactive-cognition-and-compiled-wiki.md) 落地了 Compiled Wiki 内核、`botmux wiki` CLI、`SessionStart` L1 只读注入、插件观测分发流（`contributions.observations`）、结构化人机微反馈路由与只读遥测契约；另一方面，Botmux 的 Oncall 链路也已具备会话轨迹归档（Trace）与周期自改进（`oncall-improvement`）能力。

当两套能力在真实团队协作与日常研发中共存时，暴露出四个亟待统一的结构性问题：

| 痛点 | 现状局限 | 统一架构目标 |
| --- | --- | --- |
| **事实与步骤混装** | 自改进将架构事实、历史排障结论与操作步骤一并堆进 `SKILL.md` / Role，导致 Skill 体积持续膨胀、命中噪音上升。 | 确立**四层记忆分工**，事实性领域知识沉淀入 Compiled Wiki，程序性 SOP 保留在精简 Skill。 |
| **普通模式与 Oncall 割裂** | 轨迹采集与自进化只覆盖 Oncall 群，日常研发、评审与个人助理会话的纠错经验无法复用。 | 以同一套 `TraceBundleV1` 契约与 `mode: 'oncall' \| 'general' \| 'unknown'` 统一轨迹格式，并通过 Per-Wiki `traceModes` 与隐私域策略隔离。 |
| **编纂与回滚缺乏闭环** | 缺少标准化的单写者后台编纂插件、确定性门禁回滚、跨成员脱敏 Trace 共享与人工审查控制台。 | 通过标准插件 `examples/cognition-compiler-plugin` 提供非破坏性 staging 双轨编纂器、团队 Trace Hub 与本地 Console。 |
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
  │ 1. 情景层 · Trace（只追加归档 + 团队 Trace Hub，TraceBundleV1）          │
  │    meta.json · origin.json · summary.json · events.jsonl · metrics      │
  │    mode: 'oncall' | 'general' | 'unknown'（受保护记录显式跳过）          │
  └──────────────────────────┬──────────────────────────────┬───────────────┘
                             │ 增量游标扫描（按 wikiId/mode）│ 蒸馏 EvalCase
                             ▼                              ▼
  ┌────────────────────────────────────────────┐   ┌────────────────────────┐
  │ 单写者双轨编纂器（cognition-compiler 插件） │   │ 离线 RSI 评测门禁      │
  │ · 隔离 staging 目录编译 + botmux wiki lint │   │ · 5 维 A/B Benchmark   │
  │ · 仅对精确变更文件校验哈希后按文件发布      │   │ · pass/fail/           │
  │ · 隔离 GIT_INDEX_FILE 原子 CAS 提交        │   │   insufficient_data    │
  └──────┬─────────────────────┬───────────────┘   └────────▲───────────────┘
         │                     │                            │
         ▼                     ▼                            │
  ┌──────────────────┐  ┌─────────────────────────┐         │
  │ 2. 热态工作记忆  │  │ 3. 冷态长期记忆         │─────────┤
  │ OpenLoop 状态机  │  │ Compiled Wiki（Git）    │         │
  │ 绑定 wikiId +    │  │ L0 SCHEMA · L1 index.md │         │
  │ privacyDomain    │  │ (≤200行/≤16KiB) · L2 页 │         │
  └────────┬─────────┘  └─────────────────────────┘         │
           │ 注意力预算（L0–L3）+ 4 态微反馈                 │
           │（pending→applied 两阶段幂等；                   │
           │  corrected 仅写回 loop.wikiId）                 │
           ▼                                                │
  ┌─────────────────────────────────────────────────────────┴───────────────┐
  │ 4. 程序层 · Skill / Role（业务仓只读扫描 + 审批后导出独立 .patch）       │
  │    保持 SOP 精简（≤180 行 / ≤6000 B），绝不静默改写外部业务仓库          │
  └─────────────────────────────────────────────────────────────────────────┘
```

| 记忆层 | 载体 | 写入方式 | 职责边界与约束 |
| --- | --- | --- | --- |
| **情景层（Episodic）** | Trace 目录与团队 Trace Hub（`records/<traceId>.json` + `index.jsonl`） | 宿主运行时按会话追加；跨成员通过 `TraceBundleV1` 校验导入 | 保存排障/协作证据与指标（轮次、工具步、错误数、Token、已加载 Skills），不直接注入 LLM 上下文。 |
| **热态层（Working）** | 插件状态存储 `open-loops.json` + 注意力预算状态 | 编纂器检测冲突/低置信/高返工与失败观测写入；4 态微反馈驱动流转 | 管理短期未闭环承诺、疑问、矛盾与观察项，持久化 `wikiId` 与 `privacyDomain`；不直接堆砌进 Wiki Markdown。 |
| **冷态层（Semantic）** | Compiled Wiki（Git 仓库：`SCHEMA.md`、`index.md`、`log.md`、L2 正式页） | 多会话只向 `inbox/` 原子写便签；单写者编纂器在 staging 中合并更新、重建双射索引并按文件发布提交 | 承载高复用实体、主题、决策、偏好与排障模式；L1 注入受 `≤ 200 行` 且 `≤ 16 KiB` 约束，发布前须通过 `botmux wiki lint`。 |
| **程序层（Procedural）** | 业务仓/工作区 `SKILL.md` 与 Role 定义 | 插件**只读扫描**并产出带脱敏 Unified Diff 与膨胀指标的 `EvolutionProposal`；**仅在批准后**导出 `stateDir/patches/*.patch` | 保持操作步骤精简（膨胀阈值 `> 6000 B` 或 `> 180 行`）；将静态架构事实剥离回 Compiled Wiki，避免 Skill 臃肿。 |

---

## 3. 统一轨迹引擎、隐私域隔离与团队 Trace Hub

### 3.1 模式标注与采集范围

1. **统一采集范围（PR-B 设计目标 / 契约）**：在 `BotDefaultOncall` 扩展可选字段 `traceScope?: 'oncall_only' | 'group_regex' | 'all_chats'` 与 `traceIncludePrivate?: boolean`（默认 `false`）。省略 `traceScope` 时保持向后兼容：若开启既有群名正则（PR #5531）则推导为 `'group_regex'`，否则为 `'oncall_only'`。
2. **三态模式与 `unknown` 隔离（PR-C 已实现）**：每条 Trace 标注 `mode: 'oncall' | 'general' | 'unknown'` 与 `scope: 'chat' | 'thread' | 'p2p'`。在 `src/traces.ts` 中，缺失、未知或拼写错误的模式统一归一化为 `'unknown'`，**不再**强行归类为 `'oncall'`。增量扫描 `scanIncrementalTraces` 默认 `allowedModes` 为 `['oncall', 'general']`，将 `'unknown'` 隔离在编纂之外除非 Wiki 显式配置。
3. **摘要与标题提取**：统一兼容宿主信封结构（`summary.value.signal` → `origin.value[0].text` / `trigger` 优先 → `origin.signals[0].text` → 安全脱敏的 `chatLabel` → 首条用户事件 → `Trace <id>`）。
4. **原始 `traceDir` 扫描的已知限制**：插件直接读取配置中的 `traceDirs` 时**不持有**宿主的 `ProtectedResultStore` 锁。若宿主可能并发写入或就地脱敏同一归档目录，建议优先通过 `botmux trace export` 生成快照 Bundle 后再导入 Hub，而非直扫活跃原始目录。

### 3.2 Per-Wiki `traceModes` 与隐私域隔离（PR-C 已实现）

单个编纂插件可托管多个独立 Wiki 实例（如 `team` 团队 Oncall Wiki 与 `personal` 个人日常 Wiki）。每个 Wiki 维护独立游标（`trace-cursor.json` v2，兼容读取旧单游标结构）并受以下规则约束：

- **`traceModes` 配置**：支持 `'oncall' | 'general' | 'unknown'`；启动校验**拒绝空数组** `traceModes: []`（避免误将空集当作「不限模式」）。
- **显式 `allowedBusinessRepos`**：`WikiConfig` 新增可选 `allowedBusinessRepos?: string[]`（默认 `[]`，**绝不**默认回退到 `businessRepos[0]`）。
- **共享业务轨边界与输入侧隔离**：
  - `template === 'personal'` 的 Wiki 不产生 `business_skill` 提案（其普通 `general` 经验仍正常沉淀到个人 Wiki 页面与个人 `kind: 'skill'` 提案）；
  - `general`、`p2p`、`unknown` 模式的 Trace **禁止**进入共享 `business_skill` / `business_knowledge` 轨；
  - 仅当 Wiki 为 `team`、配置了显式 `allowedBusinessRepos` 且 Trace 为非 `p2p`、非受保护的 `oncall`（或针对已显式绑定业务仓的真实膨胀扫描）时，才允许生成业务提案；
  - **输入侧隔离（业务轨始终独立调用）**：只要 `team` Wiki 配置了 `allowedBusinessRepos` 且本轮存在已扫描的允许业务仓需要评估（存在 `oncall` 非 P2P Trace，或存在膨胀 Skill 且本轮有 inbox/Trace 触发编译），`compiler.ts` **始终**将编纂拆分为两次隔离调用（不再使用 `compileTrack: 'both'`，即使本批仅含 `oncall` 非 P2P Trace）：① 普通 Wiki 轨 `compileTrack: 'wiki'`：传入全部 `traceModes` 允许的 Trace、`inboxNotes`、`existingIndex` 与 `relevantPages`，不传业务仓资产并丢弃任何业务目标提案；② 业务提案轨 `compileTrack: 'business'`：仅传入 `oncall` 非 P2P Trace 与真实扫描到的 `allowedBusinessRepos` 资产，**绝不**传入 `inboxNotes`、`existingIndex` 或 `relevantPages`（从而避免历史非业务 Wiki 摘要或待处理 Inbox 跨批次进入业务请求）。`heuristic`、`http-llm` 与 `mock` 三种驱动均在自身入口强制仅当 `compileTrack === 'business'` 时允许业务提案/业务仓输入。
- **全驱动统一持久化证据校验与审批重验**：
  - `compiler-drivers.ts` 统一定义 `isBusinessTarget`（`business_skill`、`business_knowledge` 或携带非空 `repoName`）。在下游任何裁剪之前，驱动输出校验先检查**完整原始 `evidenceIds` 清单**（上限 `64` 条，超出 `64` 条或含非字符串/空串即整条提案拒绝并标记 `truncatedOrFiltered`；对业务目标额外逐条校验长度 `≤ 256` 且无控制字符；`openLoops.evidenceRefs` 同样按上限 `64` 先全量校验），绝不提前切片跳过第 17 条起的非法证据。
  - `compiler.ts` 在持久化边界要求业务目标提案满足：`kind` 必须为 `'business_skill'` 或 `'business_knowledge'`（拒绝 `kind: 'skill'` 等非业务类型夹带 `repoName`），`repoName` 必选且在 `allowedBusinessRepos` 中，`targetPath` 为合法安全相对 `.md` 路径且与 `kind` 及仓库规则匹配（`business_skill` 支持 `basename === 'SKILL.md'` 特例或匹配仓库 `skillGlobs`；`business_knowledge` 拒绝任意 `skill.md`（大小写不敏感）与命中 `skillGlobs` 的路径，并匹配 `knowledgeGlobs`（如有））；`evidenceIds` **非空**，且**每一条**（全部至多 64 条）均须精确解析为：① 本次允许的 `oncall` 非 P2P Trace ID，或 ② `repo:<allowedRepo>:<relPath>` 且 `<relPath>` 真实存在于本次扫描到的该仓库文件集合中；拒绝任何未知 ID 或伪造 `repo:` 路径。所有提案与 OpenLoop 在完成全量 `resolvePrivacyDomain` 校验后，才于持久化前经 `sanitizeEvidenceRefs` 精准脱敏并裁剪至 16 条，同时写入 `wikiId` 与 `privacyDomain`（`'team' | 'personal' | 'restricted'`）。
  - 审批（`POST /api/proposals/:proposalId/decision`）批准业务目标提案时，再次核验 `kind` 与 `repoName` 的一致性、`targetPath` 与 `kind`/仓库规则（含 `business_skill` 的 `basename === 'SKILL.md'` 特例与 `business_knowledge` 拒绝 `skill.md`）的匹配性、新建目标未使用哈希回退 slug，以及 `wikiId` 仍在配置中且 `template === 'team'`、`privacyDomain === 'team'`、`repoName` 仍在当前 `wiki.allowedBusinessRepos` 与 `config.businessRepos` 中，否则返回 `400`/`403`/`409` 拒绝（覆盖历史上已落盘的非法组合）。
- **已知限制**：`proposals.json` 与 `open-loops.json` 仍共存在同一插件 `stateDir` 中，依赖 `wikiId`/`privacyDomain` 字段与应用层隔离，而非操作系统级多租户存储隔离；单条提案原始 `evidenceIds` 超过 64 条会被整体拒绝，通过校验的合法清单落盘时保留前 16 条。

### 3.3 团队 Trace Hub 协作（PR-C 已实现）

1. **Bundle 完整性校验与信任声明**：
   - `TraceBundleV1` 保留 `sha256`（对 `canonicalJson(traces)` 计算）；导出同时产出 `envelopeSha256`（对排除 `sha256` 与 `envelopeSha256` 后的规范化整包计算）。
   - 导入时始终校验 `sha256`；只要存在 `envelopeSha256` 即使用 `timingSafeEqual` 严格校验，并返回 `{ imported, skipped, total, envelopeVerified, claimsUnauthenticated: true }`。校验和仅提供完整性保护，**不是**密码学身份签名（`contributor`、`exportedAt` 等声明未经签名认证）。
   - 导出 API（`POST /api/traces/export`）拒绝 `redact: false`。导入 API（`POST /api/traces/import`）为兼顾本地与团队协作默认允许 `redacted: false`（`requireRedactedImport?: boolean` 默认 `false`），并在导入时始终执行二次精准脱敏；需要强门禁时可显式开启 `requireRedactedImport: true`。
2. **并发锁、独占写入与索引修复**：
   - `verifyAndImportTraceBundle` 持有 Hub 文件锁（`.hub.lock`），单条序列化记录强制 `≤ 8 MiB`（与读取上限对齐）。
   - 使用 `O_CREAT | O_EXCL` 临时文件 `fsync` 后硬链接（`link`）独占写入 `records/<traceId>.json`；同 Bundle 内重复 `traceId` 以及被跳过的受保护记录统一计入 `skipped`。
   - 若检测到 `index.jsonl` 缺失、损坏、截断或重复，自动以 `records/*.json` 为权威来源重建/补齐 `index.jsonl`。
   - 导入优先保留每条 Trace 自身的 `meta.contributor || contributor`（为空才回退 `bundle.contributor`）与不含原始 ID/密钥的 `chatLabel`，按 `traceId` 去重并返回 Hub 当前总记录数。

---

## 4. 三段增量拆分与向后兼容性（PR-A / PR-B / PR-C）

为控制单次变更评审半径并允许按需独立部署，架构拆分为三个零文件重叠的增量段：

| 增量段 | 边界与职责 | 关键契约与兼容性 |
| --- | --- | --- |
| **PR-A（宿主认知扩展，独立分支）** | `src/core/cognition/`、`src/core/plugins/observations/`、`src/services/oncall-improvement/` 及最小 emit 接线。 | ① 新增观测源 `trace.settled`（事件类型 `trace_settled`，`meta` 仅传 `mode / turnCount / hasSummary / loadedSkillCount / traceDirHash`，不传宿主原始路径）；② `oncall-improvement` 增加默认关闭的 `wikiInboxEnabled?: boolean`，显式开启且配置合法 `compiledWiki.root` 时将程序性 Skill 改进与事实性 `wikiNotes[]` 分流，且仅在审批后原子写入 `inbox/`（不直写 L2 或 `index.md`）。 |
| **PR-B（普通模式 Trace 与 Hub CLI，独立分支）** | `src/services/oncall-trace*.ts`、`src/cli/trace-command.ts`、Dashboard Trace 筛选与默认配置 UI。 | ① 扩展 `traceScope` / `traceIncludePrivate` 并兼容旧配置；② 新增 `botmux trace export \| import \| stats` CLI；③ Dashboard 增加模式、状态、Skill 与搜索筛选。 |
| **PR-C（标准认知编纂器插件，当前分支）** | 全部收敛在 `examples/cognition-compiler-plugin/`（核心后端 `src/`、评测与分析引擎 `eval/`、零依赖 Console UI `web/`）与本文档。 | **兼容存量 Botmux 3.79.0**：默认构建产物 `dist/observations/index.json` 仅声明 4 个存量观测源（`im.message` / `vc.meeting` / `schedule.run` / `trigger.result`）以通过存量 `convention-scanner`。**注意**：`trace.settled` 需在 manifest 中显式声明后宿主才会主动投递；服务端 `POST /observations` 已接受该来源，未声明或无 PR-A 时可通过配置 `traceDirs` 的增量游标或 `TraceBundleV1` 导入独立运行。 |

---

## 5. 双轨编纂器、非破坏性 Staging 发布与 Git 安全

`examples/cognition-compiler-plugin` 实现单写者编纂闭环，支持 `heuristic`（零外部模型、确定性）、`http-llm` 与 `mock` 三种驱动：

1. **共享锁覆盖完整写入域**：
   - Wiki 写锁同时覆盖 `compile` 与 `revertWikiCommit`（rollback）。当 `canonicalWikiRoot/.git` 为真实目录或 Git worktree 的 `.git` 文件时，通过清洗环境后的 `git rev-parse --git-common-dir` 定位共享 `.git` 公共目录，将锁文件落在 `<gitCommonDir>/cognition-compiler.lock`（跨不同 `stateDir` 与同仓 worktree 生效且不污染工作区）；**已知限制**：非 Git 目录（或无法解析公共 Git 目录时）回退至 `stateDir/locks/`，因此非 Git Wiki 无法跨独立 `stateDir` 共享锁。
   - 锁文件以原子临时文件 + `fsync` + `link` 创建，记录唯一 `token`、`pid`、`startedAt`。回收过期锁前先原子创建独立的短期仲裁锁 `<lockPath>.reclaim`（`O_CREAT | O_EXCL`；在 `finally` 中仅当 inode/dev 与 `token` 匹配时删除；过期的死 PID 仲裁锁亦可安全回收），消除多回收者 A/B 交叠时把新持有者 C 的锁 `renameSync` 移走的常规三方竞争。持有仲裁锁后重新校验目标锁是否过期，再核验 inode/dev 与拥有者 `token` 并 `renameSync` 至带 `<pid>.<rand>` 的临时回收名（`ENOENT` 说明已被移除），移动后二次核验 inode/dev 与 `token` 才 `unlinkSync`；若发现已被新持有者替换，则以 `linkSync` 非覆盖式归还；若 `linkSync` 归还仍失败（极端外部干扰），**不**删除移动后的文件，而是保留/重命名为 `.lock-conflict-<pid>-<rand>` 并在告警与 `lock_reclaim_conflict` 错误中记录路径。空文件或损坏锁在超过 `10s` 短宽限期后按过期回收。并发编译返回 `409 compile_in_progress`。`compiler.ts` 与 `wiki-ops.ts` 均将锁获取紧贴 `try { ... } finally { release(); }`，全部目录创建均置于 `try` 内以防异常泄锁。**已知限制**：Node/Bun 无原生内核 `flock` 或按 inode 条件重命名（`renameat2` CAS），在极窄的外部干扰或进程异常中断窗口下（如不走仲裁锁的外部替换、或回收后 `renameSync` 前瞬间替换）仍无法提供内核级绝对互斥，需依赖上述冲突证据保留与上层复核。
   - `storage.ts` 增加共享状态锁（`.state.lock`），串行化 `trace-cursor.json`、`proposals.json`、`open-loops.json`、`compiler-runs.json`、`feedback-log.jsonl` 与 `state.json` 的并发读改写。
2. **非破坏性 Staging 编纂（已移除全目录清空恢复）**：
   - 若目标 Wiki 既无待消费 `inbox/` 便签，也无匹配 `traceModes` 的增量 Trace，直接返回 `status: 'noop'`。
   - `compile` 与 `dryRun` 均在隔离临时目录 `stateDir/staging/<wikiId>/<runId>/` 执行：复制常规 Wiki 文件并记录初始 SHA-256 哈希（跳过 `.git`、`node_modules` 与符号链接），在 staging 内应用页面更新、移除本轮消费的 inbox 副本、重建 `index.md` / 追加 `log.md`，并在 staging 内运行 `botmux wiki lint`。
   - 若 `dryRun: true` 或 Lint 失败，直接删除 staging 目录——**真实 Wiki 目录（含符号链接、`node_modules`、并发新增 inbox、并发编辑）零触碰**，且不落盘提案、OpenLoop 或移动 `HEAD`。
3. **双射索引容量与显式消费/游标推进**：
   - `renderBijectiveIndex` 重建与全部正式页严格双射且 `≤ 200 行 / ≤ 16 KiB` 的 `index.md`；若所有候选格式均超限，显式抛出 `index_capacity_exceeded`（`422`），不写出超限索引。
   - 所有驱动（`heuristic` / `http-llm` / `mock`）均须显式返回 `consumedInboxPaths` 与 `processedTraceKeys`（对应 40 条 inbox / 30 条 trace / 25 个页面更新上限内实际处理的子集）；`http-llm` 与自定义 `mock` 的 `defaultWhenOmitted` 固定为 `false`，省略清单时返回 `[]`，**绝不**默认确认整批输入。`heuristic` 驱动严格区分**输入批次切片**（`hasMoreInput = true`）与**批次内截断/过滤**（`truncatedOrFiltered = true`）：发生 40 条 Inbox（仅非业务轨）或 30 条 Trace 输入批次切片时，批次外记录未进入本批、不进入确认清单并留待下一轮，仅置位 `hasMoreInput = true`，**不**触发对批次内已正常处理的合法无输出项的收敛（避免空正文 Inbox 或空信号 Trace 队首永久阻塞）；仅当批次内因页面上限（25）、条目/纠正上限、OpenLoop 上限（15）或提案上限（10，含膨胀 Skill 瘦身）跳过输入或输出时，才置位 `truncatedOrFiltered = true`。双轨合并时**严格分离**两轨确认语义：**绝不**将业务轨的 `processedTraceKeys` 并入 Wiki 轨消费清单，且 `inboxNotes` 仅归 Wiki 轨确认（业务轨返回的任何 `consumedInboxPaths` 均被忽略）；凡进入 Wiki 轨的 Trace 必须由 Wiki 轨确认，若同时进入业务轨则还须由业务轨确认（交集门控）；仅进入业务轨的 Trace 须由业务轨实际保留的输出引用确认。每条轨道只要发生批次内容量跳过、无效输出过滤或提案/冗余输出拒绝（`truncatedOrFiltered === true` 或 `rejectedOutputCount > 0`，含业务轨非法输出 `wikiUpdates`/`openLoops` 或 `compiler.ts` 隐私域/Diff 拒绝），即按**该轨**最终实际保留输出的来源引用独立收敛其确认清单。无最终输出的快速返回分支中，若 `lint` 未通过或 `dryRun: true`，**绝不**推进游标；仅在无丢弃、对应轨道显式确认且 `lint` 通过时按 `traceKey` 逐条推进。`compiler.ts` 仅移出收敛后 `consumedInboxPaths` 中且哈希未变的 inbox 便签至 `stateDir/consumed-inbox/<wikiId>/<runId>/`，批次外或超限未处理输入留待下一轮。
   - 非 ASCII 标题经 `toSlug()` 回退为 `<prefix><12hex>`（如 `topic-`、`pref-`、`item-`）；哈希回退 slug 拒绝检查覆盖**所有** `isBusinessTarget` 新建目标（含 `business_skill` 与 `business_knowledge`，检查文件名词干及其直接父目录段），且**不可**通过将 `kind` 替换为 `skill`、自报 `beforeContent` 或伪造 `repo:` 证据绕过（仅当 `targetPath` 真实存在于本次扫描到的目标仓文件集合中时，才允许更新该已有文件；新建目标强制 `beforeBytes = 0`）。
4. **写后登记发布、发布哈希校验回滚与游标顺序一致**：
   - 仅当非 `dryRun` 且 Lint 通过后，才发布本轮实际创建/修改/删除的精确文件清单。发布前复核 `HEAD` 未变动、变更路径无冲突暂存以及每个目标/inbox 文件的当前 SHA-256 与 staging 复制时一致；覆写/删除前将每个受影响文件备份至 `stateDir/backups/<wikiId>/<runId>/`。Git mode 仅表达是否可执行（`100755` vs `100644`），**绝不**扩大任何文件原有 `lstat` 或进程 `umask` 的 group/other 权限（`0o077`）：`atomicWriteFile` / `writeFileExclusiveAtomic` 在非 Windows 平台于 `fsyncSync` **之前**（确保元数据一并落盘）、`closeSync` 与 `renameSync`/`linkSync` 之前按策略应用权限——更新已有文件保留原始 `lstat` 的读写与组/他位（`100755` 仅确保 owner `0o100`，`100644` 清除 `0o111`），以精确模式（`exactMode = true`）经 `fchmodSync` 保持不扩大；新建文件遵循进程 `umask`（`100755` 通过 `'ensure-owner-exec'` 策略仅当 `umask` 屏蔽 `0o100` 时经 `fchmodSync` 补 owner `0o100`，绝不改动 `0o077`；失败则关闭 fd 并删除临时文件，绝不发布半成品）。**发布登记阶段**：一俟 `atomicWriteFile` / `writeFileExclusiveAtomic` / `unlinkSync` 发布成功，**立即**（严格先于兜底 `syncFileExecBitIfNeeded` 与 `onFileWritten` 回调）向 `appliedWrites` 登记 `relPath` / `existed` / `backupAbs` / `publishedSha256` / `gitMode` / `restoreMode`（`restoreMode` 优先取原始 `lstat` 捕获的 `currentMode`，绝不被 Git mode 推导值覆盖）或向 `appliedDeletes` 登记删除备份与 `restoreMode`（同样优先取 `currentMode`）。
   - 若检测到并发改动、写入失败或持久化失败，回滚严格保护并发人工编辑：① 原先存在的文件仅当当前磁盘仍为普通非符号链接文件且 SHA-256 等于 `publishedSha256` 时才恢复旧备份；② 本轮新增文件仅当仍为普通非符号链接文件且 SHA-256 等于 `publishedSha256` 时才删除；③ 本轮删除的 inbox 文件仅当目标路径当前不存在（`ENOENT`，通过独占 `writeFileExclusiveAtomic`）时才写回原备份。发生任何回滚错误或并发冲突时，保留用户现场文件与备份目录（不在 `finally` 删除），并在错误消息中报告备份路径。
   - 状态持久化在**单次** `.state.lock` 持有期内完成：先对 `proposals.json`、`open-loops.json`、`state.json`、`compiler-runs.json`、`trace-cursor.json` 五份文件的原始字节（或不存在状态 `null`）做快照，再依次更新上述文件（`trace-cursor.json` 置于最后；`noop` 快速返回分支同样对 `compiler-runs.json` 与 `trace-cursor.json` 做同锁快照）。若其中任一步（含 `saveTraceCursor`）失败，**在释放 `.state.lock` 之前**将本轮已触及的全部状态文件恢复回快照，随后向上抛错触发 Wiki/Git 回滚。`compiler-runs.json` 写入改为按 `runId` 的 `upsertCompilerRun`（覆盖同 `runId` 旧记录而非追加），确保 `compiler-runs.json` 中绝不出现同一 `runId` 同时存在 `completed` 与 `failed` 两条记录。
   - **已知限制**：按文件发布 + 同锁字节快照恢复提供受控应用层补偿，并非操作系统/文件系统级多文件原子事务（例如宿主机在持久化或发布中途遭遇 `SIGKILL`/突然断电，或快照恢复本身因磁盘损坏失败时，仍可能残留不一致并需人工依据备份目录核对；恢复失败会显式记入错误并保留备份目录）。
5. **精确字节暂存、文件模式保留、CAS 提交与隔离安全回退**：
   - 索引快照以 `{ oid, mode, stage }` 结构保存，支持 `100644` 与 `100755`，显式拒绝 `120000`（符号链接）、`160000`（gitlink/submodule）及非 `0` 合并冲突 stage。
   - 编纂提交**绝不**执行 `git add -A` 或重新读取实时工作树。普通更新沿用原文件 Git mode（`HEAD`/index 为 `100755` 时保持 `100755`，新建普通 Markdown 默认 `100644`），且 Git mode 仅调整执行位、不扩大工作树原始 `lstat` 或进程 `umask` 的 group/other 权限；`publishWikiFiles` 对新建/恢复路径统一采用 `writeFileExclusiveAtomic`（拒绝覆盖并发/未跟踪/被忽略文件，遵循 `umask` 并在 `100755` 被 `umask` 屏蔽时于 `fsyncSync` 前补 owner `0o100`），对已有文件按 `currentMode` 保留原读写与组/他位并仅按 Git mode 调整执行位；发布成功后**立即**登记 `appliedWrites`（记录 `relPath`、`existed`、`backupAbs`、`publishedSha256`、`gitMode` 与优先取自 `currentMode` 的 `restoreMode`，严格先于仅调执行位的幂等兜底 `syncFileExecBitIfNeeded` 与回调）。随后在 **Git 提交准备阶段**（`commitPublishedWikiChanges`）中，于隔离临时 `GIT_INDEX_FILE` 内（先 `git read-tree HEAD`）直接将本轮实际发布的内存 `Buffer` 经 `git hash-object -w --stdin` 写入对象库，并回填 `appliedWrites`/`appliedDeletes` 条目的 `blobOid` 与 `prevIndexEntry`（发布后、提交前发生异常时真实索引尚未更新），再通过 `git update-index -z --index-info`（使用精确 `mode` 与 OID，配合 `--force-remove -z --stdin`）更新暂存树，经 `write-tree` → `commit-tree` → 原子 CAS `git update-ref HEAD <new> <headBefore>` 推进 `HEAD`。回滚恢复已有/已删文件按 `restoreMode` 经 `exactMode = true` 精确还原（不扩大权限）。CAS 成功后，仅对真实索引（OID/mode/stage）未被并发修改且当前工作树哈希与可执行位均仍等于刚提交结果（或删除路径仍不存在）的路径同步真实索引，并检查 Git 退出码（非 0 或跳过时记入 `warnings` / 摘要，不静默忽略）。
   - 对于尚无初始提交（`!headBefore`）的 Git Wiki，若首次提交成功后发生状态保存失败，仅当 `HEAD` 指向的符号引用（`refs/heads/<branch>`）当前仍等于刚创建的 `commitSha` 时，通过 `git update-ref -d <ref> <commitSha>` 回退，不破坏并发新提交（若为 detached HEAD 则记录回滚告警并保留）。
   - `revertWikiCommit` **不再**对真实工作树执行 `git reset --hard`，也**不再**从实时工作树采集 `initialHashes` 作为允许覆盖基线。在持有同一 Wiki 写锁后，于隔离临时仓库（经 `stateDir/staging/<wikiId>/revert-<id>/` 无 symlink 祖先校验创建，通过只读 `objects/info/alternates` 共享对象库并设 `core.symlinks=false`）中执行 `git revert --no-edit --no-gpg-sign`、提取 `git diff-tree -r --root --no-commit-id --raw --no-renames -z prevHead revertedHead` 并运行 `botmux wiki lint`；若 Lint 失败直接删除临时目录，**真实 Wiki 工作树零触碰**。仅当 Lint 通过且再次核验 `HEAD === prevHead` 与工作树干净后，严格基于 `prevHead` 的 OID 与 mode 发布：① `A`（新增/恢复路径）校验 `oldMode === '000000'`、`newMode` 为 `100644`/`100755`，要求真实路径不存在（`ENOENT`，含被 `.gitignore` 忽略的同路径文件；父目录不得为符号链接或普通文件），并通过 `writeFileExclusiveAtomic` 按 `'ensure-owner-exec'` 策略遵循 `umask` 独占写入；② `M` 路径校验 `oldMode`/`newMode` 均为 `100644`/`100755`、`D` 路径校验 `oldMode` 为 `100644`/`100755` 且 `newMode === '000000'`，两者均校验真实索引仍匹配 `prevHead` 的 OID/mode，且真实工作树文件为普通非符号链接文件、字节 SHA-256 严格等于 `git cat-file blob <oldOid>` 的 SHA-256（拦截 lint 后到发布窗口期的人工编辑），其中 `M` 路径保留原文件 `lstat` 读写与组/他位、仅按 `newMode` 调整执行位。发布登记、提交准备（回填 `blobOid`/`prevIndexEntry`）、CAS 提交与按 `publishedSha256` + `restoreMode`（优先 `currentMode`、`exactMode = true`）+ `prevIndexEntry` 回滚均复用统一机制。
   - `execGit` 清洗继承的 `GIT_DIR`、`GIT_WORK_TREE`、`GIT_INDEX_FILE`、`GIT_CONFIG*`、`GIT_COMMON_DIR`、`GIT_ALTERNATE_OBJECT_DIRECTORIES`、`GIT_SSH*` 等环境变量，并附加 `-c core.hooksPath=/dev/null`；`install-plugin.mjs` 的 `execFileSync` 设置 `120s` 超时。
6. **`http-llm` 驱动约束**：
   - 发送前清洗索引、页面摘要与 inbox 元数据；`redirect: 'error'`；超时定时器覆盖**完整流式响应体读取**（读完后 `clearTimeout`），并施加解压后默认 `2 MiB` 字节上限。
   - **已知限制**：`baseUrl` 仅校验 `https://` 或 loopback 协议形态，**不是**目的地址/IP 白名单（SSRF 防护依赖本地可信配置与禁用重定向）。

---

## 6. 业务仓只读绑定与防膨胀提案

为治理业务仓库中 Skill 越写越长、与 Trace 实际排障脱节的问题，编纂器支持只读挂载多个外部 `businessRepos`：

1. **只读覆盖率与健康分类**：`scanBusinessReposReadOnly` 跳过 `.git` / `node_modules` / `dist` / 隐藏目录与符号链接，以 `O_NOFOLLOW` 有界读取匹配 `skillGlobs`（或精确 `basename === 'SKILL.md'` 特例）的 Skill 文件，并对其余未判定为 Skill 且匹配 `knowledgeGlobs` 的 Markdown 文件按 Knowledge 扫描（因此若 `knowledgeGlobs` 覆盖 `docs/skill.md` 且未命中 `skillGlobs`，扫描侧仍可见；而 `business_knowledge` 的提案目标校验与审批重验按 §3.2 额外拒绝大小写不敏感的 `skill.md`），对照 Trace 的 `loadedSkills` 与文本命中统计 `traceHits` 与仓库级 `coverage`，并将资产分类为 `bloated`（`> 6000 B` 或 `> 180 行`）、`active`、`stale`（无命中且超 90 天）、`unused`。
2. **真实基线 Diff 与骨架保留瘦身**：
   - 针对高频/高返工的未覆盖 `oncall` Trace（且具备明确服务实体与显式 `allowedBusinessRepos`），生成新增 `business_skill` 提案；
   - 针对 `bloated` Skill，读取既有文件真实字节数与内容（只读），启发式瘦身提案**仅裁剪明确的历史/背景/Changelog/案例/架构等事实说明段落**（折叠为人工搬迁至 Wiki L2 的注释），对 frontmatter、所有标题、所有围栏代码块及实操步骤/SOP/排查/回滚/验证/中性章节**保留完整内容不截断为 TODO**；若没有可安全瘦身的背景段（或无法缩减体积），则不生成破坏性瘦身提案；
   - `buildUnifiedDiff` 检测原文件换行风格（CRLF vs LF）避免无故改写换行，并在拆分行时保留每行自带换行符标记（使 `before = "A"` → `after = "A\nB\n"` 正确输出 `-A\n\ No newline at end of file\n+A\n+B`），经 `git apply --check` 验证。
3. **审批后才落盘补丁、状态机单向流转与永不静默改仓**：
   - 编译阶段**绝不**写入 `stateDir/patches/*.patch`；提案对象中仅保存脱敏后的 Unified Diff；对 `http-llm` 返回的 Diff 校验 `--- a/` `+++ b/` 严格匹配 `targetPath`（不匹配则基于前后内容重生成或拒绝）。
   - 仅允许 `pending -> approved | rejected` 单向流转（对已决提案再次提交返回 `409 proposal_already_decided`）。仅当人工审核批准（`decision === 'approved'`）且在 `.state.lock` 下重新通过业务隐私域/允许仓校验与 Diff 校验后，才写入 `stateDir/patches/<proposalId>.patch`，随后保存 `proposals.json`；若 `proposals.json` 写入失败则立即清理刚写出的 `.patch`，绝不直接修改外部业务仓库文件。**已知限制**：若进程在写出 `.patch` 与重命名 `proposals.json` 之间异常崩溃，仍可能遗留一个未登记的孤立 `.patch` 文件（提案状态仍为 `pending`）。

---

## 7. RSI 5 维评测门禁与微反馈闭环

`examples/cognition-compiler-plugin/eval/` 提供零外部依赖的离线评测与团队轨迹分析引擎：

1. **Trace → EvalCase 自动蒸馏（`distiller.ts`）**：
   - 兼容 `ExportedTraceRecord` 与原始 `{ meta, origin, summary, events }` 归档；对带 `protectedResults` / `protected` / `restricted` / `unverifiable` / `eventsUnverifiable` / `protectedGap` 或 `turn_redacted` 事件的受保护记录拒绝蒸馏。原始 `events.jsonl` 的受保护标记扫描与 200 条 / 4 MiB 展示上限完全解耦：从第 0 字节起逐块（`64 KiB`）流式送入 `O(n)` 时间、`O(1)` 内存的跨块有限状态 JSONL 扫描器 `TurnRedactedJsonlScanner`（同时覆盖前 200 条内的超长行、第 201 条及 4 MiB 之后的全部记录与重名键）。扫描器按 RFC 8259 与 RFC 3629 跟踪对象/数组栈（深度上限 `128`）、字符串与转义状态（含 `\"`、`\\`、`\/`、`\b`、`\f`、`\n`、`\r`、`\t` 及跨块拆分的 `\uXXXX` 与代理对解转义，单候选键/值最多缓冲 `16` 字节解码 ASCII）及全文件原始字节 UTF-8 状态机（覆盖普通非候选字符串与候选键值，含跨块多字节续字节，拒绝孤立续字节 `0x80..0xbf`、过长编码、UTF-8 编码代理项 `0xed 0xa0..0xbf`、超界 `> U+10FFFF` 及未闭合续字节；对 JSON 字符串内的孤立 `\uXXXX` UTF-16 代理项转义与 JS `JSON.parse` 保持一致）。扫描器在对象 key 位置校验禁用原型键（`__proto__` / `constructor` / `prototype`，含 `\uXXXX` 转义），命中即置 `malformed = true`；仅在对象 key 位置且解转义后恰好为 `"type"` 或 `"kind"`、随后允许任意数量合法 JSON 空白（`0x20/0x09/0x0D/0x0A`）与 `:` 及任意空白、且紧跟字符串值解转义后恰好为 `"turn_redacted"` 时命中（字符串值内部的转义伪标记与合法多字节 UTF-8 均不误报）。扫描器一旦先命中 `turn_redacted`（或已判定 `malformed`）即安全短路提前结束，不保证同时报告后续记录中的非法 UTF-8 或禁用原型键（该记录已被标记受保护并阻断，不存在过滤绕过）。空行/纯空白行安全跳过；遇到未闭合引号、非法转义、非法原始 UTF-8、非字符串键、尾部垃圾、嵌套超过 `128` 层、禁用原型键或 `events.jsonl` 读取失败（非 `ENOENT`，含符号链接/目录/权限错误），在编译、导出与蒸馏侧均 fail-closed 标记为 `protected` / `unverifiable` / `eventsUnverifiable`。
   - 内置脱敏清洗（6 类平台原始 ID、密钥、个人目录路径），保留正常 API 路由与常见代码标识（如 `on_error`、`cli_session`）。
   - 自动抽取加权检查点（`cp_signal`、`cp_root_cause`、`cp_evidence`、`cp_action`、`cp_guardrail`）与 `trustScore`（人工 `corrected` 赋予最高权重）。
2. **确定性 A/B Benchmark 与子句级否定识别（`benchmark.ts`）**：
   - 模拟 L1 索引 Token 开销与基于中英文混合分词 + BM25 的按需 L2 懒加载（Top-3 Wiki 页 + Top-3 Skill），支持同步确定性评分与可选异步 `replayScorer`。
   - 检查 `forbiddenTerms` 时启用**收紧的子句级否定语境识别**：按句号/感叹号/问号/分号/逗号/换行及并列转折连接词（如 `and then`、`then`、`and`、`but`、`however`、`但`、`然后`、`再`）切分子句，收紧否定词与目标词间允许的修饰词距离，并合并评估精确匹配与词干/词形变化匹配（避免被否定的精确词掩盖后续肯定的词形变体）。
   - **已知限制**：否定语境识别仍属**词法启发式规则**，不是完整句法/语义解析器，复杂长难句仍可能存在漏判或误判；且确定性模式下的 `avgToolSteps` 为基于关键证据覆盖率的代理估计，而非真实在线模型工具步数。
3. **5 维门禁阈值、空样本与同快照标注**：

| 维度 | 指标 | 默认硬门禁 | 说明 |
| --- | --- | --- | --- |
| **1. 准度** | `candidate.accuracy - baseline.accuracy` | `>= -0.02` | 允许波动不超过 -2%，防知识退化 |
| **2. 返工率** | `candidate.reworkRate - baseline.reworkRate` | `<= +0.05` | 结合关键检查点缺失与非否定禁词命中判定 |
| **3. 上下文成本** | `avgPromptTokens` 增幅 | `<= +15%` | 零基线冷启动时跳过相对增幅误拦 |
| **4. 体积与索引边界** | `wikiIndexLines` / `skillTotalBytes` 增幅 | `<= 200 行` / `<= +20%` | 守住 L1 上下文硬上限与 Skill 防膨胀 |
| **5. 噪声控制** | `noisyRate`（`dismissed_noisy` 占比） | `<= 25%` | 结合注意力预算连续 3 次 `dismissed_noisy` 自动降级 L0 |

   - **空样本门禁**：当 `caseCount === 0` 且无结构性门禁失败时，返回 `gate: 'insufficient_data'`（**绝不**返回 `'pass'`）；若结构性指标超限仍返回 `'fail'`。
   - **同快照 Skill 限制**：当前 `POST /api/eval/run` 将同一份 Skill 快照同时传入基线（`empty-wiki`）与候选（`current-wiki (<headSha>)`），因此无法衡量 Skill 体积变化；响应显式标记 `skillsCompared: false`，控制台移除自由文本标签输入框，改为只读展示真实快照标签并标注「未对比（同快照）」。
4. **人机微反馈、观测去重与渐进信任（L0–L3）**：
   - `POST /observations` 先按 `eventId` 对同批事件去重再计数，并使用基于 `eventId` 的确定性 `loopId`（`loop-obs-<12hex>`）支持重放幂等。
   - 反馈幂等键采用 `pending → applied` 两阶段持久化与确定性 inbox 便签文件名（`fb-<16hex>.md`），`appendFeedbackLog` 在 `.state.lock` 下先按 `idempotencyKey` 查重再追加（消除日志落盘与状态保存间崩溃重放导致的重复日志），**绝不**静默吞掉 inbox 写入异常；全部副作用完成后才标记 `applied`，允许对中断的 `pending` 记录重试补偿。
   - `corrected` 反馈严格写回 `loop.wikiId`（**禁止**回退 `config.wikis[0]`）；绑定 Wiki 分支、显式 `targetWikiId` 分支以及 `pending` 事务重试分支均重新核验当前 Wiki 的隐私域与 `loop.privacyDomain`（及事务记录的 `inboxPrivacyDomain`）一致，不匹配返回 `400 privacy_domain_mismatch`。
   - **已知限制**：飞书卡片 `corrected` 按钮不包含文本输入控件，当 `correctionText` 缺失时不会伪造纠正便签（需通过 Console 或后续带文本的反馈提交）；`recordNudgeDelivered()` 尚未接入宿主真实投递回调，`snoozed` 不重置连续 noisy 计数。

---

## 8. 安全边界与已知限制

1. **回环隔离、跨站防护与分级鉴权**：
   - HTTP 服务强制绑定 `127.0.0.1` 并严格校验 `Host` 头：因服务为纯 HTTP，仅当监听端口为 `80` 时允许省略端口号（不再将 `443` 视为可省略端口，与 `Origin` 校验一致；监听非 `80` 端口时拒绝省略端口的 `Host: 127.0.0.1`）。所有响应附加 `Cross-Origin-Resource-Policy: same-origin`；`/api/*` 与 `/favicon.ico` 附加 `Cache-Control: no-store`。
   - 所有 `/api/*`（含 `GET`/`HEAD`/`POST`）均严格校验 Fetch Metadata 与 `Origin`：`Sec-Fetch-Site` 拒绝多值数组、含逗号、含 `cross-site` 或不属于 `{ 'same-origin', 'same-site', 'none' }` 的值；`Origin` 的 `host`（hostname + port）须为回环且与当前请求 `Host` 精确一致（拒绝 `127.0.0.1` Host 混配 `localhost` Origin），违反均返回 `403`。
   - 所有变更型 `POST /api/*` 强制校验 `X-Console-Token`（缺失/错误返回 `401`）。为保障单用户本机直接打开浏览的实用体验，默认 `auth.requireForReads` 为 `false`（本机 `127.0.0.1` `GET /api/*` 允许只读浏览）；在多人共用主机或需要更强隔离时，将 `auth.requireForReads` 设为 `true` 即可要求全部 `GET /api/*` 携带 `X-Console-Token`，前端收到 `401` 时自动展示锁定/解锁页。
   - 前端 Token 默认仅保存在**页面内存**中（刷新即清除），并提供可选勾选框「在本次标签页会话记住（sessionStorage）」；解锁后 `GET` 与 `POST` 均携带 `X-Console-Token`。当从非 Overview 路由直接恢复会话时，`web/app.js` 在后台刷新 Overview 状态时同步 `authRequiredForReads`；若在读取策略尚未同步（未知）或已启用读锁时用户点击「重新锁定」，`web/app.js` **先同步清除 Token 并立即遮蔽页面**（首次进入锁屏时经 `setOverlayLocked(true)` 同步关闭 `#modal-root` 与 `#drawer-root`、清空 `#toast-root` 并递增 `overlayEpoch`，经 `bumpAuthEpoch()` 递增 `authEpoch`，脱离此前挂载的 `.view-mount` 容器），由 `web/lib/api.js` 的 `authEpoch` 校验直接将锁定前在途异步请求以 `AUTH_STALE` 阻断，并由 `web/lib/dom.js` 与各视图的 `overlayEpoch`/`overlayLocked` 守卫禁止旧代次回调回写主视图/抽屉、打开全局弹窗或显示非锁屏 Toast（仅锁屏流程自身显式带 `allowWhileLocked: true` 的状态提示可显示）；策略未知时再发起不带凭据的 `GET /api/overview` 策略校验（重复渲染已有锁屏不无谓递增代次以免打断正在进行的策略校验或解锁提交），**仅当**明确返回 `authRequiredForReads === false` 时才解除锁屏并恢复只读视图，网络失败、缺少字段、返回 `401` 或 `true` 时均保持遮蔽（刷新/切换路由亦保持锁定直至解锁或显式确认）。
   - 上游 `/observations`、`/card-actions`、`/telemetry` 使用独立 Bearer Token，缺失或读取失败即 fail-closed 返回 `401`。令牌文件通过 `O_NOFOLLOW` + `fstat` 读取，校验当前进程所有者与 owner-only 权限（`(mode & 0o077) === 0`，通常为 `0600`），并使用 SHA-256 摘要 `timingSafeEqual` 比对。
2. **本地可信配置边界、路径防护与持久化 fail-closed**：
   - 启动时拒绝 `wikis[].root`、`stateDir`、`traceHubDir`、`businessRepos[].root` 之间的目录重叠（允许默认 `traceHubDir` 严格位于 `stateDir` 内且避开 `staging`/`backups`/`patches`/`locks`/`consumed-inbox`/`evalDir` 保留子目录）。
   - `evalModulePath` 校验为绝对、非符号链接的 `.js`/`.mjs` 文件，并限制在插件目录或已配置的 `stateDir` 内；由于其本质仍是加载本地可执行 JS 模块，属于**本地可信配置边界**。
   - 运行时路径经 `resolveSafePath` / `realpathSync` 校验，拒绝 `..`、编码穿越、NUL 字节、隐藏文件与符号链接逃逸；`stateDir` 下的 `staging`、`backups`、`patches`、`locks`、`consumed-inbox` 及 `evalDir` / `traceHubDir` 子目录均通过 `ensureSafeSubdir` 逐级 `lstatSync`（拒绝任意静态符号链接祖先）并单层 `mkdirSync` 创建，`atomicWriteFile` / `writeFileExclusiveAtomic` / `appendLineDurable` 校验可选 `trustedRoot` 整条祖先链。**已知限制**：在未启用 `openat2` 的 POSIX / Darwin 环境下，进程外并发替换祖先目录符号链接的极窄 TOCTOU 窗口无法被完全消除。
   - `storage.ts` 的 `readJsonOrDefault()` **仅**在 `code === 'ENOENT'` 时返回默认值；JSON 损坏、超过 `16 MiB` 读取上限或权限错误均抛错 fail-closed，避免将既有持久状态当作空数据覆盖。写入端对称校验 `16 MiB` UTF-8 字节上限（超限抛出 `413 state_file_too_large`），避免写出下次无法读取的持久化文件。
   - JSON 解析过滤 `__proto__` / `constructor` / `prototype` 并限制 64 层深度；YAML Frontmatter 采用有界解析。请求体按路由施加字节上限：`/observations` `64 KiB`、`/card-actions` `256 KiB`（对齐主干 `src/core/plugins/card-actions/protocol.ts`）、常规 API `256 KiB`、Trace Bundle 导入 `16 MiB`；并附加路由级 body 超时（常规 `15s`、导入 `60s`）、chunk 数上限与导入并发上限（`2`），超限时主动销毁连接。
3. **静态控制台 CSP 与最小化 XSS 表面**：
   - 响应附加严格 `Content-Security-Policy`（无 `unsafe-inline` / `unsafe-eval`）、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`。
   - 前端为原生 ES Module + 纯 DOM 构建，经静态扫描无 `innerHTML`、`outerHTML`、`insertAdjacentHTML`、`eval`、`new Function` 及内联脚本/样式；Markdown 渲染限制行数、单行内联长度、token 数、嵌套深度与 blockquote 递归深度，并收紧未闭合 `[` 扫描；链接仅放行白名单协议与安全站内路径。
   - **已知限制**：上述措施用于最小化 XSS 表面，并非绝对「零 XSS」数学保证。
4. **适度精准脱敏与受保护会话隔离**：
   - 脱敏聚焦高敏感且精准的目标：私钥、API Key、通用 Token 字段（按驼峰/连字符/下划线/数字边界识别独立 `token` / `tokens` 段，覆盖 `token` / `authToken` / `refreshToken` / `x-api-token` / `idToken` / `tokenValue` / `access_tokens` / `myToken2` 等，保留 `maxToken` / `max_tokens` / `inputTokens` / `tokenCount` 等数值型计数指标）、Bearer/Cookie 头、URL 凭据与敏感查询参数、密钥赋值、6 类平台原始 ID（`cli_`/`ou_`/`oc_`/`on_`/`om_`/`omt_`，1+ 后缀，保留 `on_error`/`cli_session` 等常见代码标识符）、个人主目录/临时目录路径（保留正常业务/运维路径、API 路由与普通正文），以及显式身份字段（含 `senderName` / `chatName` / `fullName` / `full_name` / `givenName` / `firstName` / `familyName` / `lastName` 等、`profile` / `person` / `contact` 等人员对象的 `name`、深度与大小有界的嵌套 JSON 字符串，避免误伤 `skill` / `tool` 名）。每条 Trace 最多收集 `512` 个不同姓名用于正文替换；达到上限后又发现新姓名时以 `identity_name_limit` 失败关闭，拒绝用不完整姓名表继续导出或导入。列表与增量扫描则将单条脱敏 `SecurityError` 视为受保护/不可验证记录逐条隔离，健康兄弟记录仍可读取，且不前进失败记录对应的增量游标；`exportTraceBundle` 显式启用严格模式，不会因列表隔离而静默少导出。
   - 导入与脱敏阶段对 Trace 的 `createdAt` / `updatedAt` / `closedAt` 执行严格 ISO-8601（含日历有效性）或有限毫秒时间戳校验并规范化为 ISO 字符串，无效值回退为受控当前时间或 `null`，绝不原样透传任意文本；提案 `evidenceIds` 与 OpenLoop `evidenceRefs` 持久化前逐条校验类型/长度/控制字符并脱敏。
   - 凡显式带有 `protectedResults === true`、`protected === true`、`restricted === true`、`unverifiable === true`、`eventsUnverifiable === true`、`protectedGap` 或含 `turn_redacted` 事件（含经 `TurnRedactedJsonlScanner` 流式状态机在深度 `≤ 128` 的任意对象 key 位置命中 `"type"`/`"kind"` 等于 `"turn_redacted"`，或在未提前命中保护标记前因非法原始 RFC 3629 UTF-8、畸形/超深 JSONL、禁用原型键 `__proto__`/`constructor`/`prototype`（含 `\uXXXX` 转义）或 I/O 错误 fail-closed 标记为 `unverifiable`）的记录，均拒绝导出、蒸馏与进入编纂。对已解析 Record / Bundle，`traces.ts` 与 `eval/distiller.ts` 复用同一个有界深遍历判定，覆盖 `events` / `payload` / `origin` / `summary` / `meta` 中嵌套的 `"type"` / `"kind"` 标记；超过 JSON 解析深度边界的未检查子树按受保护处理；hub 在任何 `events` 展示窗口裁剪之前先对完整持久化记录执行该判定，避免第 201 条及之后的标记被裁掉后绕过隔离。正文中的转义示例不作为结构化标记。
   - **已知限制**：基于模式与字段名的脱敏属于**纵深防御（best-effort）**，无法保证拦截任意非结构化自然语言中的未知凭据或隐私信息；`events.jsonl` 的 200 条 / 4 MiB 上限仅用于展示与指标统计，而流式状态机扫描以合法 RFC 8259 JSONL（严格 RFC 3629 原始 UTF-8 编码、嵌套深度 `≤ 128`、拒绝禁用原型键 `__proto__`/`constructor`/`prototype` 含 `\uXXXX` 转义）为精确判定边界（对 JSON 字符串内孤立 `\uXXXX` UTF-16 代理项转义与 JS `JSON.parse` 保持一致，不误匹配 ASCII；扫描器一旦先命中 `turn_redacted` 或已判定 `malformed` 即安全短路提前结束，不保证同时报告后续记录中的非法 UTF-8 或禁用原型键——记录已被标记受保护并阻断，无过滤绕过；对深度 `> 128`、语法畸形、非法原始 UTF-8 或禁用原型键采取 fail-closed 标记为 `unverifiable`，不依赖外部 JSON 解析器）。

---

## 9. 分阶段路线图与当前验证状态

| 阶段 | 范围 | 当前状态与证据边界 |
| --- | --- | --- |
| **Phase 1（已落地主干）** | Compiled Wiki 内核、`botmux wiki` CLI、`SessionStart` L1 只读注入、插件观测分发流、微反馈路由与遥测契约。 | 已合入主干。 |
| **Phase 2（PR-A / PR-B）** | 宿主 `trace.settled` + Oncall 双轨分流（PR-A）；普通模式 Trace 采集与 `botmux trace` Hub CLI（PR-B）。 | 位于独立分支，本分支未修改宿主源码，亦未在本分支执行跨分支 PR-A/PR-B 实机联调。 |
| **Phase 2（PR-C，当前分支）** | `cognition-compiler-plugin` 单写者双轨编纂器、RSI 5 维评测引擎与 5 视图本地 Console。 | 已在隔离分支完成 R2-5 审阅收尾并更新本文档至 RFC v1.5；实现侧自测覆盖 `node build.mjs`、`bun run typecheck`、`bun run test`（`test/` 与 `eval-test/` 共 114 pass / 0 fail / 1608 expect，含 `[R2-5-01]`–`[R2-5-02]`）、`audit-public-domains.mjs`、`vitest test/test-hygiene.test.ts` 与 `git diff --check`（待独立复审侧另行核验）。**未**在当前分支执行真实无头浏览器自动化 e2e 攻击载荷测试。 |
| **Phase 3（后续演进）** | 接入线上模型回放 `replayScorer`（可选 LLM-as-Judge）、独立 Skill 基线快照对比（替换 `skillsCompared: false`）、真实投递预算扣减与跨仓 PR 自动草拟。 | 规划中（维持 L0 默认静默与只读业务仓原则）。 |

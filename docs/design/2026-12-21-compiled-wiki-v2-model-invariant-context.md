# Compiled Wiki v2：抗模型折旧的私有上下文模型与个人 / 团队双场景演进设计

> 状态：Design v2.0（PR-1 落地 Frontmatter v2 可选元数据契约、Gate 1 确定性校验与 L1 别名消歧 / 生命周期排序；承接 [2026-12-16 Proactive Cognition × Compiled Wiki](./2026-12-16-proactive-cognition-and-compiled-wiki.md) 与 [2026-12-19 Unified Trace × Compiled Wiki × RSI](./2026-12-19-unified-trace-wiki-rsi.md)，将 **Compiled Wiki** 明确为可独立交付收益的模型无关上下文底座）

## 1. 背景与第一性原理：什么上下文不会随模型进化失效

随着底层大模型的参数量、长上下文与推理能力持续跃迁，知识库里的两类上下文命运会迅速分化：

- **会随模型进化快速贬值的上下文**：通用概念科普、常见框架教程、标准操作步骤、可由公开预训练知识推导出的泛泛最佳实践。模型每升级一代，这类内容不仅不再提供增量，反而会占用 L1/L2 预算并干扰强模型发挥。
- **抗模型折旧的高私有熵上下文（Model-Invariant Context）**：通过一道反事实准入测试——**「假设明年换一个参数量 10 倍、推理满分的全新通用模型，不给任何私有上下文直接进场，它依然一定会搞错什么？」**

所有通得过这道测试的内容，本质上收敛为 **4 类不可压缩原语**（而非僵化的静态文件夹清单）：

| 原语 | 解决的本质问题 | 为何无法被模型预训练吞噬 |
| :--- | :--- | :--- |
| **1. 现实锚点与别名消歧（Grounding）** | “这句话里的 X 到底指现实里的哪个对象、在哪、归谁管？” | 内部黑话、缩写别名、系统/环境/资产拓扑与权责映射属于任意符号绑定 |
| **2. 裁决与不可违背约束（Commitment）** | “多个工程合理选项里拍板选了哪个、前提是什么、红线在哪？” | 真实世界是多解的；越强的模型越容易在缺少历史拍板依据时“聪明地”推翻既有约束 |
| **3. 反常识的局部例外（Local Exception）** | “标准规范说应该这样，但在本环境/业务里实际会怎么炸？” | 局部历史债务、内部网关/老接口怪癖、真实误报边界在公共语料中不存在 |
| **4. 现行态与真相指针（Live Boundary）** | “现在什么生效、什么已作废、实时真相该去哪查？” | 时间箭头、迁移切流边界与显式废止链无法进入静态预训练权重 |

## 2. 个人与团队双场景的核心收益（独立于主动认知即可成立）

Compiled Wiki 与主动认知（Active Cognition）架构正交解耦：即使完全不开启主动观测或后台自演化，Compiled Wiki 自身就能面向**个人**与**团队 / 企业**分别跑通高 ROI 闭环：

| 维度 | 个人 Compiled Wiki | 团队 / 企业 Compiled Wiki |
| :--- | :--- | :--- |
| **核心定位** | **模型无关的个人 AI 外骨骼**（可随人带走的私域运行时） | **组织单一真相层**（抗人员流动的机构记忆） |
| **最高价值资产** | 个人判断标准与红线、人脉与协作信任图谱、活态主线与私域环境边界、表达声纹与授权契约 | 内部黑话与真实系统拓扑、历史裁决前提与显式废止链、反常识生产暗坑与排障口径、权责与 SSOT 指针 |
| **最应挡在门外的噪音** | 读书摘录、通用技术教程、随手剪藏 | 过期未废止的旧文档、泛泛的技术分享、易变流水账 |
| **第一受益体验** | 换模型 / 换会话不失忆，AI 第一句就按本人标准出活 | 新人与团队 Agent 直接拥有“老兵视野”，少问人、少重复踩坑 |
| **推荐协作拓扑** | **只读订阅团队 Wiki**（消费组织真相，把个人判断/人脉/偏好留在私域，不混写） | **独立演进、向外只读暴露**（供团队成员与团队级 Bot 安全挂载） |

## 3. 与仓库既有模块的清晰边界

| 模块 | 职责边界 | 与本设计的关系 |
| :--- | :--- | :--- |
| `src/core/wiki/` | 领域无关的纯内核：Schema、确定性 Linter、原子 Store、L1 指针渲染与只读注入 | **本系列 PR 的演进主战场**，零外部运行时依赖 |
| `src/services/bot-memory*.ts` | Botmux 原生单写者记忆管理与 bot-CLI 提炼编排 | 消费 `src/core/wiki/` 契约；保持 L1 前缀格式 `[type] relPath — ` 100% 兼容 |
| `examples/cognition-compiler-plugin/` | 可选插件侧双轨编纂器与 RSI 评测 | 独立外围生产者，可按需逐步采用 v2 元数据 |
| `src/core/personal-substitute-*.ts` | 个人 AI 分身路由与入站代答 | 后续可通过只读挂载消费个人 Wiki（不在 PR-1 耦合改动） |

## 4. Frontmatter v2 可选元数据契约（PR-1 落地）

在 100% 向后兼容 v1 正式页（`title` / `type` / `updated` / `summary` / `sources?`）的前提下，正式页支持以下可选 v2 字段：

```yaml
---
title: "多副本协调队列持久化围栏"
type: decision
updated: 2026-12-21
summary: "close 副作用边界采用持久化围栏，禁止在模糊终态下自动重放"
sources:
  - "pr-5310"
aliases:
  - "coordination-fence"
  - "协调围栏"
status: active                # active（默认）| superseded | deprecated
# superseded_by: "decisions/new-fence.md"   # 仅当 status 为 superseded 时必填
assumptions:
  - "共享协调队列仍运行在多副本 primary 模式下"
review_after: 2027-03-21      # YYYY-MM-DD，提醒复核前提是否失效
owners:
  - "platform-core"
scope: "team:cluster"
---
```

### 4.1 确定性不变量（PR-1 Gate 1 & L1 行为）

1. **100% 向后兼容**：未声明任何 v2 字段的既有 v1 正式页行为与校验结果完全不变；省略 `status` 等价于 `active`。
2. **字段类型与安全约束（Gate 1）**：
   - `aliases`、`assumptions`、`owners`：若提供，须为非空单行字符串数组（禁止控制字符）；同一页内 `aliases` 忽略大小写与首尾空白不得重复。
   - `scope`：若提供，须为非空单行字符串（禁止控制字符）。
   - `review_after`：若提供，须为合法日历日期 `YYYY-MM-DD`。
   - `status`：若提供，须为 `active`、`superseded` 或 `deprecated`。
   - `superseded_by` 与 `status` 严格耦合：
     - `status: superseded` **必须**声明 `superseded_by`；
     - `superseded_by` 仅在 `status: superseded` 时允许出现；
     - `superseded_by` 须为安全的 Wiki 根相对 `.md` 路径（禁止绝对路径、反斜杠、Windows 盘符、URI scheme、`#`/`?`、`..` 遍历及自引用）。
3. **L1 索引消费（`renderWikiL1Index`）**：
   - **别名消歧**：`relevantEntities` 匹配同步覆盖 `aliases`（精确命中与 `title`/`stem` 同权），使内部简称与黑话可直接命中权威 L2 页。
   - **生命周期降权与提示**：同匹配层级内 `active` 始终优先于 `deprecated` 与 `superseded`，避免已废止文档挤占 L1 字节预算；`superseded` / `deprecated` 页保持既有 `[type] relPath — ` 前缀不变（确保 `bot-memory.ts` 等调用方零破坏），并在摘要前显式标注 `[superseded -> <target>]` 或 `[deprecated]`。

## 5. 增量交付路线（PR-1 ~ PR-5）

| 阶段 | PR 主题 | 范围边界 |
| :--- | :--- | :--- |
| **PR-1（本 PR）** | 设计文档 + Frontmatter v2 契约 + Gate 1 校验 + L1 别名消歧与状态排序 | 纯 `src/core/wiki/` 内核，零破坏性变更 |
| **PR-2** | Linter v2 跨页语义治理 | `superseded_by` 目标正式页存在性与防环校验、跨页 `aliases` 冲突检测、`review_after` 过期预警 |
| **PR-3** | 三段式高信噪比 L1 索引编译器 | `botmux wiki build-index`：私有词典别名表 + Active 关键裁决 + L2 分域指针（严守 200 行 / 16 KiB 硬上限） |
| **PR-4** | 多 Wiki 只读叠加挂载 | 支持 `Team` 只读底座 + `Personal` 覆盖层的确定性分层注入与命名空间隔离 |
| **PR-5** | 高私有熵 `personal` / `team` v2 模板与只读审计 | 升级模板引导沉淀抗折旧资产 + `botmux wiki audit` 腐化/通用膨胀诊断 |

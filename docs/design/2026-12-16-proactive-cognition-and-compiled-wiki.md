# Proactive Cognition × Compiled Wiki: 主动认知与编译式长期记忆架构设计

> 状态：Design v1.1（PR-1 已落地 Compiled Wiki 内核、CLI 与 `SessionStart` L1 只读指针注入；PR-2 落地主动认知核心契约、插件静态声明 `contributions.observations` 与非阻塞有界观测分发器；PR-3 ~ PR-4 按独立增量推进）

## 1. 背景与定位

Botmux 已具备将 AI 编程 CLI 接入 IM 话题群、会议实时流、定时任务、插件服务与多副本集群的完整通道能力，但默认工作范式仍以**被动响应（Reactive）**为主：用户显式 `@mention` 或发起话题后，Agent 才在空上下文或临时检索中重新拼接背景。

在实际长期协作中，现有“伪主动”方案普遍面临三类结构性天花板：

| 现有做法 | 表面能力 | 结构性局限 |
| --- | --- | --- |
| **被动 `@mention` + 临时 RAG** | 按需召回片段 | 缺乏跨时间、跨通道的连贯世界观；新旧切片并存，检索常召回已过期结论。 |
| **定时 Cron Prompt** | 周期性唤醒 | 无变化时制造打扰疲劳，真正出现窗口期时却不在点上；本质是盲目轮询。 |
| **手写 `if/else` 触发规则** | 低噪声 | 规则维护成本随场景线性膨胀，无法泛化到跨群矛盾、口头承诺遗漏等语义场景。 |

本架构为 `deepcoldy/botmux` 引入**领域无关的主动认知（Proactive Cognition）与编译式长期记忆（Compiled Wiki）**底座，不绑定任何具体业务域，一套最小通用原语即可同时服务四类典型场景：

1. **个人参会与跨群助理**：跨群消息、会议转写与日历持续沉淀人物/项目/承诺脉络，会前浮现背景、临期提醒未闭环承诺。
2. **研发与项目协作**：聚合 PR/Issue、项目讨论与技术文档，沉淀架构决策与反模式，及时暴露跨群结论冲突或文档漏同步。
3. **知识研究与信息追踪**：日常静默吸收外部资讯并维护主题知识树，仅在新证据推翻或印证既有前提时主动提醒。
4. **服务稳定性守护**：结合变更、指标与反馈沉淀服务耦合先验与复盘结论，以预期差驱动排障而非静态规则堆叠。

整体设计遵循 Botmux 一贯原则：**用确定性工程代码守住存储、权限、预算与沙箱边界，把模糊语义与跨源推理留给通用模型**；默认关闭（opt-in），未配置时零行为变更、零额外后台开销。

---

## 2. 领域模型与四层记忆边界

### 2.1 热冷分离：Blackboard / OpenLoop 热态 vs Compiled Wiki 冷态

主动智能体必须严格区分**瞬时动态事实**与**长期复用认知**，绝不将流水账直接堆进 Markdown 知识库：

```text
  多源外部事件（IM 群聊/私聊 · 会议转写 · 定时任务 · Trigger 结案 · 插件/Webhook）
                                      │
                                      ▼
  ┌─────────────────────────────────────────────────────────────────────────┐
  │ 热态工作记忆（L3 · Blackboard / OpenLoop，结构化存储，动态流转与过期）   │
  │ · active_open_loops（承诺/提问/矛盾/观察） · recent_changes · 实时信号   │
  └───────────────────┬───────────────────────────────────────▲─────────────┘
                      │ 预期差 / 窗口期唤醒                     │ 注入 L1 索引指针
                      ▼                                       │（≤200 行 / ≤16 KiB）
  ┌────────────────────────────────────────────┐              │
  │ 慢循环：单写者 Wiki Compiler（后台编纂）     │              │
  │ 1. Ingest ：多会话/反馈只向 inbox/ 原子落便签│              │
  │ 2. Compile：单写者去重合并、更新语义页、消歧  │              │
  │ 3. Lint   ：5 项确定性零容忍硬门禁           │              │
  └─────────────────────┬──────────────────────┘              │
                        │ 纯文本 Markdown（Git 可审查/可回滚）  │
                        ▼                                     │
  ┌───────────────────────────────────────────────────────────┴─────────────┐
  │ 冷态长期记忆（Compiled Wiki：L0 SCHEMA + L1 index.md + L2 语义知识页）   │
  │ entities/ · topics/ · decisions/ · preferences/ · patterns/ · log.md    │
  └─────────────────────────────────────────────────────────────────────────┘
```

### 2.2 L0–L3 四层记忆分层与上下文预算

| 层级 | 加载方式 | 存放内容 | 载体与硬约束 |
| --- | --- | --- | --- |
| **L0 宪章边界** | 随知识库定义 | 编写规范、分类约定、信任与隐私红线 | `SCHEMA.md`（按模板初始化） |
| **L1 编译总目** | 注入 `SessionStart` / 快模型 | 正式语义页标题、分类、一句话摘要与未编纂便签概览 | `index.md`（注入硬上限 **≤ 200 行** 且 **≤ 16 KiB**） |
| **L2 语义知识页** | Pull-only 按需懒加载（1–3 页） | 高复用长期认知，按实体与主题组织 | `entities/` `topics/` `decisions/` `preferences/` `patterns/` |
| **L3 动态运行态** | 实时查询 | 近期事件流水、在途 `OpenLoop`、会话态与实时指标 | 结构化存储 / 外部接口（**严禁直接写入 Wiki Markdown**） |

### 2.3 Karpathy `Ingest → Compile → Lint` 单写者零冲突协议

多 Agent 会话并行直接改写共享知识页，必然引发并发覆写、格式漂移与碎片页膨胀。本架构以三阶段协议消除写冲突：

1. **Ingest（白天零冲突收集）**：任何会话产出、事件摘要或人工纠正，仅允许以原子文件方式追加写入 `inbox/`（`YYYY-MM-DD-<source>-<slug>.md`，携带结构化 YAML Frontmatter，单便签体积受限），绝不直接并发改写 `index.md` 或 L2 正式页。
2. **Compile（单写者后台编纂）**：由外部或插件托管的单写者 Compiler 在干净会话中批量消费 `inbox/`：合并同类事实到高内聚既有页面、显式修订过期结论并保留演进注记、维护相对互链、刷新 `index.md` 与 `log.md`，通过版本控制留痕与回滚。
3. **Lint（确定性 5 项零容忍硬门禁）**：所有编译结果或手工编辑均可由纯确定性 Linter 校验，零模型调用、毫秒级完成：
   - **Frontmatter 完整性**：正式页必填字段（`title` / `type` / `updated` / `summary`）与 `type` 枚举合法；
   - **索引双射（0 孤页 / 0 失效索引）**：L2 正式页集合与 `index.md` 条目严格双向一致；
   - **链接完整性（0 断链）**：所有站内相对 Markdown 链接目标真实存在且不逃逸出 Wiki 根目录；
   - **零凭据泄露**：拦截私钥头、Bearer/API Key、Token、Cookie 及带签名临时 URL；
   - **可配置隐私边界（默认严格）**：对库内**全部** Markdown 文件（含 `index.md`、`log.md`、`SCHEMA.md`、L2 正式页与 `inbox/`）扫描阻断未脱敏的私密平台原始 ID / PII 落盘进共享 Wiki（支持显式 `--no-strict-privacy` 放宽私有个人库场景）。

---

## 3. 本 PR（PR-1）落地范围

PR-1 聚焦**最小闭环、零后台常驻侵入**的 Compiled Wiki 基础设施与会话级只读 L1 注入：

### 3.1 `src/core/wiki/` 纯内核

- **目录脚手架初始化（`initCompiledWiki`）**：内置 `personal` / `team` / `research` 三套模板，生成 `SCHEMA.md`、`index.md`、`log.md`、`inbox/` 与五类 L2 语义目录；默认防误覆写，显式 `overwrite` 时才重置模板文件。
- **原子化便签写入（`writeWikiInboxNote`）**：校验 `source`、`entity`、`title`、`body`、`kind`（`entity | topic | decision | preference | pattern | human_feedback | corrected`）、`refs`、`confidence`（`low | medium | high`），规范化 slug 与 Frontmatter，使用临时文件 + 原子重命名落盘至 `inbox/`，防路径穿越与并发半写。
- **5 项零容忍 Linter（`lintCompiledWiki`）**：返回结构化 `WikiLintReport`（`ok`、逐项 `errors` / `warnings` 与统计摘要）；其中第 5 项 `strictPrivacy` 门禁全量覆盖 `index.md`、`log.md`、`SCHEMA.md` 及全部 L2/`inbox/` Markdown 文件。
- **L1 索引预算渲染（`renderWikiL1Index`）**：解析正式页与待编纂便签，支持按 `relevantEntities` 相关性提权排序，并按 `maxLines`（硬上限 `200`）与 `maxBytes`（硬上限 `16 KiB`）做确定性裁剪。
- **会话只读指针准备器（`prepareSessionWikiPointer`）**：对配置路径执行绝对路径/`~/` 规范化、`realpath` 消解，并拒绝命中整棵 `~/.botmux`、`baselineDeniedHostPaths`（如 `~/.ssh`、`~/.gnupg` 等）及任意敏感路径祖先目录（含 `/`、`$HOME` 根）的配置；读取 `index.md` 强制使用 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` 防止符号链接逃逸与 FIFO 阻塞，并校验 `fstat().isFile()`；渲染 `<botmux_wiki_index ...>` XML 块并计算确定性 `sha256` `fingerprint`；目录或索引缺失时软降级记录 `diagnostics`，绝不阻断 CLI 启动。

### 3.2 `botmux wiki` CLI（`src/cli/wiki-command.ts`）

提供纯函数参数解析（`parseWikiCommandArgs`）、可执行内核（`executeWikiCommand`）与 CLI 入口（`runWikiCommand`），所有子命令均支持 `--json` 机器可读输出：

- `botmux wiki init <dir> [--template personal|team|research] [--overwrite] [--json]`
- `botmux wiki inbox <dir> --source <src> --entity <entity> --title <title> --body <text> [--kind ...] [--ref <ref>] [--confidence low|medium|high] [--json]`
- `botmux wiki lint <dir> [--no-strict-privacy] [--json]`（校验通过退出码 `0`，存在 Lint 错误退出码 `1`）
  - 引用式链接定义的标签可以在同一块内跨行，包括引用块和列表项。索引匹配时，标签中的换行和相邻空白按一个空格处理。即使没有正文引用，检查器也会校验定义的目标，并将断链或越界错误定位到定义首行。
- `botmux wiki index <dir> [--entity <e>] [--max-lines <1..200>] [--max-bytes <32..16384>] [--json]`
- **会话/沙箱安全护栏**：在 `cli.ts` 接入 `isolatedCliProcess() || isSessionScopedCliProcess()`；受管会话或沙箱内严格拒绝 `init` / `inbox` 写操作（退出码 `2`），仅放行只读 `lint` / `index`。

### 3.3 配置模型与 `SessionStart` L1 只读注入

- **宿主机文件级配置扩展（禁止远端聊天改写）**：在 `BotConfig`（`src/bot-registry.ts`）与 `GlobalConfig`（`src/global-config.ts`）新增可选 `compiledWiki?: CompiledWikiConfig`，Bot 级覆盖 Global 级默认配置，通过 `DaemonToWorker` `init` 信封及会话继承链路透传至 worker。与 `sandboxPaths` 一致，`compiledWiki` 仅限宿主机本地配置文件维护，**不暴露给远端聊天 `/config set`**，防止通过会话控制面篡改宿主机只读挂载目标。

```ts
export interface CompiledWikiConfig {
  /** 绝对路径或 ~/ 开头路径，指向含 index.md 的 Compiled Wiki 根目录 */
  root: string;
  /** L1 index.md 注入行数上限（1..200，默认 200） */
  maxIndexLines?: number;
  /** L1 index.md 注入字节上限（1024..16384，默认 16 KiB） */
  maxIndexBytes?: number;
}
```

- **Generation 注入与去重**：在 `prepareCliPluginGeneration()`（`src/core/plugins/cli-generation.ts`）紧随 `<botmux_skills>` 组装 `wikiIndexBlock`、`wikiIndexFingerprint` 与 `wikiReadonlyRoots`；复用 `replacesPriorGeneration` 与 fingerprint 去重，避免会话 resume 时重复注入相同 L1 索引。
- **零注入、独立只读策略域与环境变量治理**：
  - 当 `promptInjection === 'none'` 时严禁注入任何 `<botmux_wiki_index>` 块；
  - `wikiReadonlyRoots` 挂载到 `FsPolicyContext` 的专用字段 `wikiReadonlyRoots`（rank-1 `user` 策略源，完整受所有覆盖性 deny 规则门控，**绝不**混入 `sessionOwnedReadonlyRoots`，亦绝不授予可写权限）；
  - 子进程只读环境变量 `BOTMUX_WIKI_ROOT` 与 `BOTMUX_WIKI_INDEX` 同步接入 `BOTMUX_INJECTED_ENV_KEYS`、`SESSION_TURN_MARKER_ENV_KEYS`、`clearBotmuxPromptEnv` 及 `darwinIsolationPolicyDigest`，保证环境清理、隔离策略指纹与跨轮次边界一致。

---

## 4. 后续增量路线（PR-2 ~ PR-4）

后续能力继续遵循**零核心业务耦合、复用现有插件回环安全模型（`127.0.0.1` + `0600` 独立 Bearer Token + `collectReservedPluginCallbackEndpoints` 防伪造 + Fail-Closed）**，拆分为三个可独立评审与灰度的 PR：

| 阶段 | PR 主题 | 核心契约与扩展点 | 关键不变量 |
| --- | --- | --- | --- |
| **PR-2（已落地）** | **主动认知契约与只读 Observation Stream** | 在 `src/core/cognition/types.ts` 确立 `TrustLevel` / `OpenLoop` / `AttentionBudget` / `PluginObservationEvent` / `PluginObservationBatchEnvelope` 领域无关契约；在 `src/core/plugins/observations/` 落地插件静态声明 `dist/observations/index.json`（`contributions.observations`）、`0600` 独立回环 Token（`private/observations.token`）、固定端口与防伪造保留路径（`collectReservedPluginCallbackEndpoints`），以及非阻塞有界分发器 `PluginObservationDispatcher`；在 IM 准入（跳过 OAuth 回调粘贴与内部重入）、VC 会议归一化（活动项 + 转写修订）、定时任务结案（`emitScheduleFiredHook`）与 Trigger 结案（同步 + 异步终态）4 处接入 O(1) 只读事件流。 | 未安装观测插件时热路径零读取配置、零网络与内存开销；每插件独立队列上限 `256`（满队丢最旧并在每 `(plugin, larkAppId)` 维度保守累计 `droppedSinceLastDelivery` 直至 2xx 成功确认）、最大并发 `2`、硬超时 `2s`、单批请求体上限 `64 KiB`（超限保序拆批、单条毒丸剥离/丢弃防死锁）、响应正文忽略上限 `1 KiB`、`3xx` 重定向按失败隔离、不重试；连续 3 次失败指数退避熔断（`5s → 60s`）并在服务重启变更 `(pid, processStart, port)` 时经 `resolveRunningPluginServiceTarget()` 自动恢复；`includeTextPreview` 默认 `false`（元数据优先），队列驻留与投递前双重按 `resolveEffectivePluginIds` 校验防止跨 Bot 或撤权后泄漏。 |
| **PR-3** | **结构化人机微反馈路由** | 扩展既有卡片回调网关，保留宿主命名空间 `botmux.micro_feedback.{accepted,snoozed,dismissed_noisy,corrected}`，通过 `CardActionProvenance` 按 `open_message_id` 精确路由回发卡源插件，不与内置 `feedback_*` 冲突。 | 强 Provenance 绑定（校验同 `larkAppId`、插件已启用且声明 `microFeedback: true`），任一不满足即 fail-closed 空 ACK；操作者身份仅采信 SDK envelope，生成确定性 `idempotencyKey`。 |
| **PR-4** | **Dashboard 只读认知与 Wiki 健康面板** | 新增 `contributions.cognitionTelemetry` 只读探测契约与 `GET /api/cognition/overview` 聚合路由，在 Monitoring 页面条件挂载 `<CognitionHealthPanel />`，展示活跃 `OpenLoop`、Wiki Lint 状态与 Shadow 精度/预算指标。 | 严格只读 `GET` + `Cache-Control: no-store` + 管理员鉴权；单插件 3s 超时与 256 KiB 响应上限，异常隔离至 `degradedPlugins` 不影响监控页；无兼容插件时默认隐藏零干扰。 |

### 4.1 渐进信任阶梯与默认静默原则（PR-2+ 行为约定）

为防止主动触达退化为消息噪声，所有基于上述原语构建的认知插件遵循四级渐进信任阶梯，新接入工作区默认从 **L0** 起步：

| 级别 | 模式 | 对外行为边界 | 升级前提 |
| --- | --- | --- | --- |
| **L0（默认）** | Silent Compile & Shadow | 仅后台消化事件、编译 Wiki 并记录影子决策，对人 **0 打扰** | 离线回放与抽检满足精度阈值，Wiki Lint 持续绿灯 |
| **L1** | Async Digest & Pull | 定时简报或会前/关键节点按需拉取，不主动打断 | 用户持续消费简报，无信息过载退订 |
| **L2** | Proactive Nudge & Draft（HITL） | 受静默时段与每日配额约束的轻量触达，附带草稿与微反馈按钮，**人确认再执行** | 采纳率稳定且静默日误扰受控 |
| **L3** | Scoped Autonomous Action | 仅在显式白名单、幂等键与可回滚范围内自主执行并附审计回执 | 具备独立护栏、审计日志与一键回退 |

---

## 5. 安全不变量、编译态兼容与验收测试矩阵

### 5.1 核心安全与跨平台不变量

1. **路径、符号链接与 FIFO 防逃逸**：Wiki 根目录仅限宿主机本地配置（不开放给远端聊天 `/config set`），拒绝相对路径、`..` 与控制字符，经 `realpath` 复核并整棵拒绝 `~/.botmux`、`baselineDeniedHostPaths` 及任意敏感路径祖先目录；读取 `index.md` 强制 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` + `fstat().isFile()` 并校验父目录与规范根一致，杜绝 symlink 越权读取或命名管道阻塞。
2. **严格读写分离与策略优先级**：受管 CLI 会话内仅通过 `FsPolicyContext.wikiReadonlyRoots`（rank-1 `user` 策略源，完整受所有覆盖性 deny 门控，**绝不**落入 `sessionOwnedReadonlyRoots`）获得只读访问，`BOTMUX_WIKI_ROOT`/`BOTMUX_WIKI_INDEX` 纳入 `BOTMUX_INJECTED_ENV_KEYS`、`SESSION_TURN_MARKER_ENV_KEYS`、`clearBotmuxPromptEnv` 与 `darwinIsolationPolicyDigest`；`botmux wiki init/inbox` 在会话/沙箱态被拒（exit code `2`）；并发写入一律走宿主/插件侧 `inbox/` 原子追加，正式页由单写者 Compiler 维护。
3. **零注入洁净保证与全库隐私扫描**：`promptInjection: 'none'` 模式下绝不向 prompt 追加 Wiki 索引块；L1 注入严格受 `maxIndexLines <= 200` 与 `maxIndexBytes <= 16 KiB` 双上限硬截断；Linter 第 5 项 `strictPrivacy` 默认扫描含 `index.md` / `log.md` / `SCHEMA.md` 在内的全部 Markdown 文件。
4. **编译态（`/$bunfs/`）与跨平台兼容**：`src/core/wiki/` 与 `src/cli/wiki-command.ts` 全部内联纯 TypeScript 模板与纯逻辑，绝不依赖 `__dirname` 拼接磁盘资产路径；在 macOS / Linux、Node（Vitest）与 Bun 单文件二进制（`/$bunfs/`）下行为一致。

### 5.2 PR-1 验收测试矩阵

| 测试套件 | 覆盖范围 |
| --- | --- |
| `test/wiki-core.test.ts` | 三套模板初始化与防覆写、原子 `inbox` 写入与路径防穿越、5 项零容忍 Linter（缺 Frontmatter / 孤页 / 断链 / 凭据 / 全库含根文档隐私扫描）、`renderWikiL1Index` 实体相关性排序与行数/字节截断，以及 `prepareSessionWikiPointer` 的 `O_NOFOLLOW | O_NONBLOCK` FIFO/symlink 防护、整棵 `~/.botmux` 与 `baselineDeniedHostPaths`/祖先目录及自定义 `LARKSUITE_CLI_DATA_DIR` 拒绝、`promptInjection: 'none'` 零注入、超限截断与确定性 `fingerprint`。 |
| `test/wiki-cli.test.ts` | `parseWikiCommandArgs` 合法/边界与非法参数（含 `--body "---\nsection"` 与越界 `--max-lines`/`--max-bytes` 拒绝）、`runWikiCommand` 端到端 `init → inbox → lint(0/1) → index(--json)` 闭环，以及 `isBlockedInSession: true` 阻断 `init/inbox`（exit `2`）同时放行只读 `lint/index`。 |
| `test/wiki-session-injection.test.ts`（及现有 `plugin-cli-generation` / `fs-policy` / `bot-config-store` / `traex-auto-model` 回归） | `BotConfig` / `GlobalConfig` 宿主机配置归一化与远端 `/config set` 隔离、`prepareCliPluginGeneration()` 首次 L1 注入与 resume 同 fingerprint 去重、`FsPolicyContext.wikiReadonlyRoots` 覆盖性 deny 门控（含 `~/.lark-cli-bots`）、`BOTMUX_WIKI_ROOT`/`INDEX` 环境变量清理与透传、`pendingInitialWikiIndexFingerprint` 持久化及 `darwinIsolationPolicyDigest` 变更失效。 |

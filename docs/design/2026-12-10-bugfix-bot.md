# 后端异常修复 Bot（bugfix-bot）

## 背景

BotMux 后端的异常目前只落在 `~/.botmux/logs/daemon-*-err.log`，没人主动看。本机一个月的 err 日志（14 个 daemon，约 2.57 万行）里，绝大多数 WARN/ERROR 是会自愈的噪声：orphan 巡检只报告不动作（#3657）、飞书长连接重连、DNS 抖动。真正需要人处理的是少数几类：磁盘写满、白名单解析失败导致所有人被拒、权限缺失、未处理的 Promise 拒绝、daemon 崩溃，以及 #4004 那种进程活着但事件循环卡住、一行日志都不写的故障。

已有的自动恢复（冻屏自愈 #4722、网关续跑 #4365/#3477、额度切换 #3775、supervisor 冷却恢复 #3716）各管一类，但没有一个地方把“出了什么问题、要不要人介入”告诉管理员。

## 目标与非目标

- 由用户显式指定一个 Bot 作为 bugfix-bot。没有新异常时休眠，零模型调用。
- 生命周期跟随 supervisor：取得 fleet 所有权后启动，停机时最先停止。
- 异常归并成事件后私信该 Bot 的管理员，附上脱敏证据和处置建议。可选地经独立的 core-only Bot 做 model-only 根因诊断。
- 确定性的故障自动修复，只有结果不确定、不可逆或需要人去操作控制台的情况才找人（见「自动修复」）。
- 非目标：自动合并。自动修复最多到提交 PR，合并始终由人审阅。

## 设计

```
supervisor（检测）                         通知 Bot 的 daemon（投递）
 ├─ 增量读 daemon-*-err.log              POST /api/bugfix/incidents（host HMAC）
 ├─ 规则表：默认拒绝、归并、冷却、预算  ─▶  ├─ 校验自己是配置的目标
 ├─ 存活探测：心跳陈旧 + IPC 无应答       ├─ 按事件 ID 去重
 └─ 先持久化认领，再派发                  ├─ 可选：经诊断 Bot 受限调用（无宿主工具）
                                          └─ 私信 Bot 管理员（不进业务群）
```

- **检测放在 supervisor**：它比任何 daemon 活得久，能看到所有 daemon 的日志，也能发现卡住的 daemon。
- **投递放在 daemon**：只有 daemon 有飞书传输和受限调用服务。
- **两个角色**：受限调用要求 apiOnly（core-only）Bot，而 apiOnly Bot 没有飞书传输、发不了私信。所以通知 Bot 和诊断 Bot 分开配置。诊断也就不占用通知 Bot 的轮次准入。

### 规则表

规则按顺序匹配第一条，默认只看条目首行。只有自排除规则和 `submit_unconfirmed`（错误码在续行里）看整个多行条目，这样崩溃堆栈里出现的 ENOTFOUND 不会被当成 DNS 抖动丢掉。

| 类别 | 处置 | 归并范围 | 冷却 | 依据 |
| --- | --- | --- | --- | --- |
| 本功能自身日志、orphan 巡检、长连接、DNS、白名单降级、feedback 降级提示 | 丢弃 | — | — | #3657、#4484 |
| `[FATAL]` 崩溃 | 诊断 | 按消息 | 6h | #3716 |
| ENOSPC | 通知 | 整机 | 1h | #4503 |
| `feedback_process_identity_unavailable` | 通知（提示升级） | 整机 | 24h | #4484 |
| 上游 529/503/429 | 通知 | 整机 | 1h | #4816 |
| `submit_unconfirmed` | 通知 | 按消息 | 1h | #4746 |
| 未处理的 Promise 拒绝 | 诊断 | 按消息 | 6h | — |
| 白名单解析失败 | 通知 | 整机 | 24h | — |
| 权限缺失 | 通知 | 按 Bot | 24h | — |
| 其他 `[ERROR]` | 10 分钟内重复 3 次才诊断 | 按消息 | 6h | — |

每小时最多派发 6 次、诊断 3 次。预算紧张时按严重度先发（卡死、崩溃优先），超出诊断预算的降级为只通知。

### 存活探测（#4004）

两路信号同时成立，且连续两个 tick 都成立，才判为卡死：daemon 描述文件的心跳（由 daemon 自己的事件循环每 30 秒改写）超过 5 分钟，并且 5 秒内的 loopback IPC 请求得不到任何 HTTP 应答（哪怕 404 也说明事件循环在转）。supervisor 启动后 3 分钟内不做判断，避开冷启动窗口（#4865）。

### 日志读取边界

- 首次（重新）启用时，对当前已存在的日志只建基线到 EOF，不回放历史；基线完成后**新出现**的日志文件（例如新 Bot 的 daemon 启动即崩溃）从 offset 0 读取，避免启动 FATAL 被基线跳过。
- 日志按 20MiB 轮转（`file.log → file.log.1`）。检测到 inode 变化时，先从旧游标 drain `file.log.1` 中尚未读取的尾部，再读新文件，避免轮转瞬间的 FATAL 永久丢失。

### 已知限制：单通知 Bot 无法投递自身卡死

投递依赖所选通知 Bot 的 daemon（只有它有飞书传输）。若这台机器只配置了这一个 Bot，且它正是事件循环卡死的那个 daemon，其心跳陈旧、IPC 无应答，supervisor 无法经它发出「它自己卡死」的私信；事件会以 `target_stalled_or_offline` 保留待重试并在 `bugfix-bot status` 中给出警告。要覆盖该场景，需要再配置一个健康的第二通知 Bot 作为 fallback（后续项，见「后续」）。

### 持久状态与幂等

`<data>/bugfix-bot/state.json` 保存读位置（设备号、inode、偏移，外加文件头指纹，用来识别原地截断）、每个签名的窗口与冷却，以及待派发事件 ID。派发前先落盘认领，崩溃重启后用同一个 ID 重发。daemon 按 ID 去重，私信也用该 ID 作为飞书消息 uuid。关闭功能时清空读位置，重新开启从文件尾开始，不回放关闭期间的日志。

通知 IPC 保留升级窗口兼容：旧 notify-only daemon 的 strict schema 不认识后续可选的 `remediation` 字段。新 supervisor 仅在带该字段的事件收到 400/`invalid_incident` 时，以同一事件 ID 去掉该字段重试一次；其他错误仍走原有重试/熔断分类，不用兼容性回退掩盖配置或投递故障。

### 安全

- 证据样本脱敏：open_id、chat_id、邮箱、token、用户目录一律替换，单条不超过 400 字符。
- 诊断 prompt 把日志放在 `<incident>` 块里，并明确声明块内是不可信数据。输出必须符合封闭 schema，否则丢弃。
- 路由沿用 host HMAC 边界。通知只发给 Bot 管理员。

## 回放结果（本机真实日志，31 天）

| 指标 | 结果 |
| --- | --- |
| 日志行数 | 25,738 |
| 规则表丢弃的条目 | 约 78% |
| 私信总数 | 111（日均约 3.6，单日最多 14） |
| 模型诊断次数 | 5（对应 5 次真实崩溃） |
| 噪声导致的唤醒 | 0 |

## 配置与命令

```sh
botmux bugfix-bot enable --bot <通知 Bot appId> [--diagnosis-bot <core-only appId> --model <模型>]
botmux bugfix-bot status [--json]
botmux bugfix-bot disable
```

全局配置块 `bugfixBot: { enabled, targetBotAppId, diagnosisBotAppId?, diagnosisModel? }`，supervisor 每个 tick 重读，无需重启。环境变量 `BOTMUX_BUGFIX_BOT=0` 可整体关闭。

## 自动修复

### 处置矩阵

| 类别 | 处置 | 为什么 |
| --- | --- | --- |
| daemon 卡死（#4004） | 显式 `auto on` 后自动重启该 Bot，3 分钟内心跳恢复即算修复成功；缺省只通知 | 确定且可验证；重启前后都有证据；自主重启按合并标准缺省关闭 |
| 崩溃、未处理拒绝、重复未知错误，且堆栈指向 BotMux 代码 | 隔离工作树中由 Agent 修复，经门禁后自动提交 PR | 代码缺陷只能改代码；是否提交由门禁决定，不由 Agent 决定 |
| 上游 529/503/429 | 不处理、不通知 | 本地无可修复项，已有续跑与切换机制（#4365、#3775） |
| `submit_unconfirmed` | 找人 | 无法从外部确定输入是否已执行，自动重发可能重复执行 |
| 权限、白名单 | 找人 | 需要在飞书开发者后台操作 |
| 磁盘写满 | 找人 | 删除什么需要人判断，删除不可逆 |
| 已在上游修复 | 找人 | 升级属于部署变更，需要选择时机 |
| 没有 BotMux 堆栈的代码类错误 | 找人 | 无法确定缺陷位置 |

找人的私信以“⚠️ 需要人工介入”开头，并给出一条具体的下一步；自动修复成功的私信以“✅ 已自动修复（无需处理）”或“🔧 已自动提交修复 PR（请审阅）”开头。

### 重启的保护

- 经 supervisor 自身的 fleet 操作队列执行 stop-bot 再 start-bot，与 SIGHUP 命令队列串行，不会和人工的 start/stop 交错。排队等待期间也会响应 `auto off`：授权复查位于串行回调内部，真正下发 stop/start 前再读一次配置。执行前被否决的任务不消耗重启熔断次数；已下发后的失败或超时仍计入。
- 真实 drain 开始后 120 秒仍未完成时，只结束 watcher 的调用方等待并转人工；fleet 队列仍等待底层 drain 真正结束，后续操作不得与这个尚未结束的 stop/start 序列交叠。
- 熔断：同一 Bot 6 小时内最多自动重启 2 次，全机每小时最多 3 次。超过即转人工，因为反复卡死说明重启解决不了问题。
- 重启进行中的 Bot 不再被存活探测重复判定。supervisor 在任务进行中重启时，任务标记为中断并转人工，不静默丢弃。

### 代码修复流水线与门禁

Agent 只负责改文件。是否提交由流水线的确定性门禁决定，Agent 无法跳过：

1. **隔离**：从 `baseRef`（缺省 `origin/master`）新建 worktree 和 `bugfix-bot/<类别>-<事件>` 分支，依赖经 symlink 复用主 checkout。主 checkout 不受影响，worktree 用完即删，分支保留以便接手。
2. **Agent**：提示词中日志被标为不可信数据；要求先确定预期行为、修根因而不是加兜底，写出能在当前代码上失败的回归测试；不能确定时写放弃原因并退出。Agent 异常退出或超时，即使留下了改动也不提交。
3. **静态门禁**：只允许改 `src/`、`test/`、`docs/`；禁止改 `package.json`、锁文件、`.github/`、`scripts/`、tsconfig、vitest 配置和 `src/skills/`；最多 8 个文件、400 行；必须同时包含源码改动和新的 `test/*.test.ts`；新增行不能像密钥。
4. **green**：修复后，改动涉及的测试必须通过。
5. **typecheck** 和可选的附加门禁命令。
6. **red**：保留新测试、撤掉 `src` 改动后，测试必须失败。这证明测试确实复现了缺陷，而不是一个本来就会通过的测试。Bun 测试先以不可能匹配的测试名做一次只加载探针，再执行真正 red；这样测试体抛出的 `ReferenceError` 等异常是有效 red，模块加载阶段的同名异常仍拒绝。模块解析/语法错误（包括只加载探针覆盖不到的动态 `import()` / `require()` 失败）始终拒绝，不受探针豁免。无法提供该探针的自定义 runner 保留保守的加载错误文本判定。
7. **提交**：调用 `submitCommand` 推送分支并开 PR，标准输出最后一行是 PR 链接。仓库提供参考脚本 `scripts/bugfix-bot-submit.sh`，可在本机或经 ssh 跳板机提交，重复执行会复用已有 PR。已有 PR 在任何 push 前直接复用；没有 PR 时也只允许普通非强制 push，远端分歧交人，绝不覆盖人工追加的提交。没有配置提交命令时，停在本地分支并转人工。

同一缺陷签名 7 天内只尝试一次，每天最多 2 次，同时只运行一个修复任务。PR 描述包含脱敏证据、改动文件和每道门禁的结果。

### 执行隔离

- Agent 与所有门禁都只继承最小环境变量（PATH、语言、TMPDIR 等），各自使用一次性空 HOME，不继承 supervisor 的令牌、密钥路径或全局 CLI 登录态。Agent 的模型认证由外部隔离 runner 自己按单账号、最小权限注入；当前目录上的 HOME 清洗本身不被当作安全边界。
- **Agent 与所有门禁共用 `--confined-runner-json` 指定的可信外部隔离 runner，Agent 自身 argv 由 `--agent-json` 给出；不提供裸 `claude` / `codex` 预设。** runner 必须实施 OS 级 fresh-root/文件白名单、后代进程回收，并按 `BUGFIX_CONFINED_ROLE=agent|gate` 区分边界：agent 仅允许所选模型端点并注入单账号最小认证，gate 完全断网且不挂模型认证。任一能力缺失都应在启动前失败。runner 还须让 worktree 的 `.git` 指针不可改、主仓库 git 元数据不可见；流水线在每次宿主 git 进入该 worktree 前另行校验指针仍是同一普通文件且内容未变。它不能只依赖 CLI 工具权限，因为同用户绝对路径读取可绕过最小 env/HOME。缺少 `agentIsolation=external` 或 runner 的旧配置在策略层和执行入口均 fail closed。该配置是管理员对 runner 的信任契约，BotMux 不声称能验证外部沙箱本身的正确性。
- Agent 的输入只有脱敏、限长的 incident samples，不再提供原始 daemon 日志路径。门禁在另一独立 HOME 中运行；默认 Bun 测试还需通过只加载探针。
- 静态门禁用 `--no-renames` 取改动，重命名必须同时显示被删除的源文件，禁止的文件无法改名藏进 `src/`。符号链接、子模块以及含 `..`、`.git`、`node_modules` 的路径一律拒绝。
- 回归测试必须是新增的测试文件或新增的测试用例，改弱已有测试不算。red 运行如果是因为模块加载或语法错误而失败，不算复现。
- PR 标题只允许安全字符集，经跳板机提交时以文件传递，远端脚本不做任何 eval。提交命令可能携带 gh/SSH 凭据，因此不直接在 Agent 工作目录运行：门禁通过后，宿主按已审 commit 新建 detached 干净 worktree，submit 只接收该目录。
- 运行中关闭自动修复，会在下一道门禁和提交前生效。

门禁决定是否提交、人工决定是否合并，与 OS 强制隔离是三条不同的防线；任何一条都不冒充另一条。

### 门禁不能证明什么

在一个注入了缺陷的临时仓库里用真实 Agent 演练时，第一次 Agent 只是加了兜底来掩盖崩溃，没有修根因（应取第一行，它仍取第二行并在缺失时返回空串），但它的测试断言的是它自己的期望，所以全部门禁都通过了。门禁能证明“测试复现了崩溃、修复消除了崩溃、没有越界改动”，证明不了修复在语义上正确。收紧提示词后第二次修到了根因。因此自动修复止步于 PR，合并必须由人审阅。

### 配置

```sh
botmux bugfix-bot auto on|off          # 自动重启总开关；缺省 off，需显式 auto on
botmux bugfix-bot autofix enable --repo <BotMux checkout> \
  --agent-json '["claude","-p",...]' \
  --confined-runner-json '["/abs/path/to/confined-runner"]' \
  [--submit-json '["bash","<repo>/scripts/bugfix-bot-submit.sh","--repo","owner/botmux","--head-owner","me"]'] \
  [--base origin/master] [--max-per-day 2] [--no-submit]
botmux bugfix-bot autofix disable
```

重复执行 `autofix enable` 是部分更新：省略 `--submit-json` 会保留已有提交命令；只有显式 `--no-submit` 才清除它、回到本地分支模式。两个参数互斥，成功提示以写入后的有效配置为准。

## 后续

- Dashboard 全局设置段（参照 `hostOverloadAlert`）。
- 独立 fallback 通知 Bot：主通知 Bot 心跳陈旧/卡死时改投第二个健康 Bot，覆盖单 Bot 部署的自身卡死告警（见「已知限制」）。
- 按影子期数据为更多运行时故障类别增加确定性的自动处置。
- 可提供经过真实 bwrap、网络白名单和单账号认证测试的内置 confined runner；在完成前不支持裸 CLI，macOS 等无法满足网络边界的环境继续 fail closed。

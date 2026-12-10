# 后端异常修复 Bot（bugfix-bot）

## 背景

BotMux 后端的异常目前只落在 `~/.botmux/logs/daemon-*-err.log`，没人主动看。本机一个月的 err 日志（14 个 daemon，约 2.57 万行）里，绝大多数 WARN/ERROR 是会自愈的噪声：orphan 巡检只报告不动作（#3657）、飞书长连接重连、DNS 抖动。真正需要人处理的是少数几类：磁盘写满、白名单解析失败导致所有人被拒、权限缺失、未处理的 Promise 拒绝、daemon 崩溃，以及 #4004 那种进程活着但事件循环卡住、一行日志都不写的故障。

已有的自动恢复（冻屏自愈 #4722、网关续跑 #4365/#3477、额度切换 #3775、supervisor 冷却恢复 #3716）各管一类，但没有一个地方把“出了什么问题、要不要人介入”告诉管理员。

## 目标与非目标

- 由用户显式指定一个 Bot 作为 bugfix-bot。没有新异常时休眠，零模型调用。
- 生命周期跟随 supervisor：取得 fleet 所有权后启动，停机时最先停止。
- 异常归并成事件后私信该 Bot 的管理员，附上脱敏证据和处置建议。可选地经独立的 core-only Bot 做 model-only 根因诊断。
- 非目标（本版）：自动重启 daemon、自动改代码。重启只作为建议给出，代码修复留给后续版本单独设计。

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

## 后续

- Dashboard 全局设置段（参照 `hostOverloadAlert`）。
- 独立 fallback 通知 Bot：主通知 Bot 心跳陈旧/卡死时改投第二个健康 Bot，覆盖单 Bot 部署的自身卡死告警（见「已知限制」）。
- 第 2 级动作（重启单个 daemon）在有影子期数据后逐项准入。
- 代码级修复：由带工具的完整会话在隔离工作树出补丁，用户确认后合入。

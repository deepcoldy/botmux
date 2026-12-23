# Internal task usage correlation

From the original assistant session:

```sh
botmux internal-task usage <parent-task-id> --json
```

The command uses the existing process-attested internal control endpoint. The
parent's original app, user and session ownership checks still apply. It does not
provide an unrestricted machine usage export or require an `assign` administrator.

## Export contract

`botmux.internal-task-usage.v1` includes:

- The parent task and host/app identity, accepted plan revisions, and export time.
- Child task, plan revision and attempt bindings to durable worker sessions.
- Available native session IDs and native park/wake execution bindings.
- Host timestamps for dispatch attempts, provider receipts, activity and timeout.
- Planning, dispatch, park transition, waiting, wake transition and review/delivery
  intervals. A missing boundary is `null`, not an estimated time.
- Validated, deduplicated usage-ledger settlement deltas for associated sessions:
  uncached input, output, cache reads and cache creation are separate buckets.
- Ledger coverage, unavailable/corrupt data warnings, and missing remote evidence.

A parent session may execute other turns in the same measurement window. Its
usage is therefore explicitly labeled `session_window_may_include_other_turns`.
A child session is bound to a dedicated execution attempt. Historical tasks
without recorded start timestamps remain incomplete rather than inheriting a
nearby task's start time.

## What the export does not prove

Ledger rows are settlement deltas, not upstream model requests. One row can
aggregate multiple requests, and a row can settle after the interval in which
its tokens were generated. Consequently:

- `modelCalls` is `null` and `requestCoverage` is `unknown`.
- No matching rows produces `observedLedgerDeltas: null`, not zero calls/tokens.
- `zeroWaitTokenProof` remains `unknown`, even when waiting intervals have no rows.
- Unpriced usage retains `costCny: null`; it is not free usage.
- Phase windows are exported per durable wait record and are not additive across
  repeated park/wake cycles. Use the separately deduplicated observed total.
- Planning before the host accepted a plan is not attributed without a native
  request boundary; the planning start remains unknown.
- A remote execution without a host summary is marked
  `remote_host_summary_not_received`; its absence must not reduce the apparent
  aggregate cost to zero.

This API supplies durable associations for the real multi-Bot/token comparison.
It is not that comparison, a request-level instrumentation replacement, or a
budget/approval system. A zero-model-wait claim additionally needs native provider
request traces covering the complete park/wait/wake interval, including hidden
summarization/title-generation and recovery calls. Remote workers now send metadata-only `USAGE` checkpoints from their own host ledger.
The parent validates the exact assigned producer/task/attempt/topic and retains the
latest observed snapshot without adding repeated checkpoints together. Checkpoints
run on RESULT and up to three bounded follow-ups to allow terminal ledger settlement;
they are not request-level traces and do not wake the parent model. A failed/missing
later read does not erase a previous positive observation; its original timestamp
remains visible. No local file paths or credentials are included.

## 请求级独立见证：仅用于隔离验收

`node scripts/internal-task-request-recorder.mjs serve --upstream <实际模型HTTP入口> --log <绝对日志路径> --label <隔离执行标识>` 在 loopback 监听并输出临时入口。它记录真实 HTTP 请求开始、响应终止与 usage，不记录消息正文、URL、Cookie、Authorization 或 API key；不会修改任何 Bot 配置，也不自动启动正式服务。`report --log <path> --from <epoch_ms> --to <epoch_ms>` 按窗口汇总。

使用前需将**隔离实例**中所有可能产生推理的路径指向见证入口，包括主/子 Agent、标题、摘要、空回复补偿、保活和恢复请求。每个需要单独归属的执行使用独立 recorder/标签。先用实际 native adapter 成功执行一条可核验任务，证明代理路径可用，再核对原生配置和请求 trace 没有旁路。仅通过 HTTP fixture 不算完成这一步。

- OpenAI JSON/SSE 与 Anthropic SSE 只读取 usage 元数据；不完整流、错误响应、未知 usage 不填0。
- 窗口开始前已发起且仍在执行的请求算 carry-in，不能将其计算/Token隐藏在等待窗口之外。
- 必须有覆盖整个窗口且无间断的 observer 生命周期；空文件或 observer 未覆盖不证明零消耗。
- WebSocket inference 当前明确拒绝并记录 unsupported attempt。只要实例出现未支持传输，不能给该实例出具零调用结论；应使用已证实正常的 HTTP 模式，或另提供真实 provider 请求审计，不无声绕过。
- `conditional_on_environment_coverage` 仍需结合实际配置与原生 trace 证明所有推理生产者均被覆盖；它不是模型自己宣告的覆盖证明。
- 完整总消耗应覆盖规划前开始到最终正文/附件送达后的尾部请求，再按宿主阶段时间拆分。原生结算账本保留费用与缓存统计，见证日志证明实际请求；两者分开核对，不把一个 turn 当成一个模型请求。

本分支已提供 recorder 与真实 loopback 协议测试；尚无实际模型30分钟/2小时、五分支混合部署或单Agent对照数据，不因此修改默认 `requestCoverage/zeroWaitTokenProof=unknown`。

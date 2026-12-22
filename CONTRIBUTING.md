# Contributing to botmux

欢迎提交 [Issue](https://github.com/deepcoldy/botmux/issues) 和 Pull Request。我们鼓励直接使用 Coding Agent（如 Claude Code、Codex 等）参与开发，并按以下约定准备改动与验证证据。

## 使用 Coding Agent 参与贡献

- **优先使用强模型**：推荐使用综合编程与推理能力不低于 **Neon、Claude Opus 5.5、GPT-6.3**（或更强）的模型。botmux 涉及多 CLI 适配器、PTY/tmux 状态机、并发会话生命周期与安全边界，强模型能明显减少隐蔽竞态与跨模块回归。
- **开工前让 Agent 读仓库规则**：把 [`CLAUDE.md`](CLAUDE.md)（[`AGENTS.md`](AGENTS.md) 同步指向它）提供给 Agent，其中包含构建运行、worktree 约束、命令路由、飞书 owner 身份边界、影响范围评估、测试原则与独立对抗复核规范。
- **大改动先开 Issue**：涉及架构重构、公共抽象调整、跨多 CLI/后端共享路径或破坏性变更，建议先开 [Issue](https://github.com/deepcoldy/botmux/issues) 对齐方案再动手。

## 贡献原则与提交 PR 前自查

- **明确责任人**：每个 PR 由提交者本人负责——通读每一行变更、理解并能解释设计取舍、响应评审意见，不直接丢未经核验的生成代码。
- **单一目标**：一个 PR 只解决一件事；无关的顺手重构、格式改动或零散错别字请拆分，或随实质改动一并整理。
- **结论必须有证据**：PR 描述中的每一项声明（修复、新开关、性能改进、跨 CLI/平台兼容）都要写明实际跑过的命令与关键结果（如 `bun run build`、定向 `bun run test -- <file>`、`bun test`、E2E 或飞书真机实测），并如实写清未跑的项；尚未跑完的验证不要写成「已通过」。
- **修 Bug 要写清根因并先咬红**：说明出了什么错、如何定位、为什么当前改动从根因上消除它。新增回归测试应对旧实现（或摘掉新增守卫后）稳定失败，避免只给实现拍照的弱测试（详见下方「What Makes a Test Worth Keeping」与 [`CLAUDE.md`](CLAUDE.md) 的「测试原则」）。
- **持久状态改动做独立对抗复核**：改动新增或改变了持久状态的行为语义（任务认领/结算、重启恢复、通知投递、重试窗口、会话生命周期等）时，按 [`CLAUDE.md`](CLAUDE.md) 的「独立对抗复核」章节，在未参与实现的独立会话/Agent 上下文中对照 diff 检查人工中途干预、半写入失败及周期与长操作交叠等场景，并将问题清单与验证证据写入 PR 描述。
- **用户可见改动同步更新文档**：新增或调整配置项、CLI 子命令、斜杠命令、环境变量、默认值或外部行为时，在同一 PR 中同步更新对应文档。
- **格式与脱敏卫生**：
  - 开 PR 时按 [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md) 填写改动内容与原因、影响面与老用户兼容、实测截图与验证记录。PR 标题与 commit message 使用 `type(scope): 中文描述`（如 `fix(worker): ...`、`feat(dashboard): ...`），写清「改了什么 / 为什么 / 影响面 / 实际验证」。
  - **UI 与可演示改动必须附实测截图**：凡涉及 Dashboard 页面、组件或样式、飞书卡片、交互按钮、配置 / 引导流程、终端可见展示等 UI 改动，或其他可截图演示的功能修改，必须附真实运行的实测截图（设计稿或纯文字描述不算），覆盖关键交互态；涉及主题或响应式布局时，还需覆盖浅色 / 深色或窄屏视图。截图须使用合成或脱敏数据，避免白屏、对比度失真与元素错位；严禁包含 token、密钥、Cookie、邮箱、本机私密路径或内部信息。纯后端、协议或测试改动没有可见 UI / 交互变更的，在 PR 中注明「无可见 UI/交互变更，不适用」即可。
  - **切勿提交敏感信息**：如果附上排障日志或 Agent 会话记录协助评审，先清除 token、密钥、Cookie、邮箱、本机私密路径及其他凭据，并确认日志片段中不含未脱敏的敏感内容。

## Development Setup

```bash
git clone https://github.com/deepcoldy/botmux.git
cd botmux
bun install --frozen-lockfile
bun run build

# Run directly (foreground)
bun run daemon

# Or under the built-in supervisor
bun run daemon:start
bun run daemon:logs
```

> Every code change requires `bun run build` then `bun run daemon:restart`.

> **Package manager is [bun](https://bun.sh)** (`packageManager: bun@1.4.4`,
> lockfile `bun.lock`). Local interactive terminals use **Bun.Terminal**, so no
> `node-pty`, `trustedDependencies`, or native PTY lifecycle script is needed.
> When tmux is unavailable, Botmux automatically prepares the integrated
> **hc (herdr-core)** persistent backend: standalone binaries embed a pinned,
> SHA256-verified release; source installs download that same release into the
> Botmux data-root `bin/` directory without touching the user's `~/.local/bin/hc`.
>
> This is about *building botmux from source*. How **end users install botmux**
> is a separate matter — `pnpm i -g botmux` is still a supported install path
> (see `InstallKind` in `src/utils/install-diagnostics.ts`), so don't "convert"
> those to bun.

## Midscene Test · Feishu browser E2E

The existing Feishu browser scenarios in `test/e2e-browser/` run through
`@midscene/test`. Their Playwright and Midscene Web assertions are registered as
native YAML cases, preserving the original scenario behavior while adding
Midscene Test selection, retries, summaries, and unified reports.

Create `storageState.json` and provide the Feishu and `MIDSCENE_MODEL_*`
variables shown in `.env.example`, then run:

```bash
bun run test:midscene:typecheck
bun run test:e2e-browser
```

Each invocation writes its replayable report below the gitignored
`midscene_run/runs/<run-id>/` directory.

## 调试飞书卡片回调

设置 `BOTMUX_CARD_ACTION_DIAGNOSTICS=1` 启动或重启待验证的 daemon，点击卡片后查找
`[card-action-diagnostics]` 日志。`dispatcher` 记录归一化之前的字段结构，`handler`
记录进入业务处理时的结构；两者均包含外层是否有 `event`、action 字段名、value 类型，
以及解析后的 `action`、`result`、`expected_feedback_id`。完整事件载荷、token、用户与
消息标识、表单正文不会输出。该开关默认关闭，排查结束后取消设置并重启。

归一化必须先于动作分类和去重。回归测试应通过真实反馈存储验证 revision 和同卡更新，
同时验证下拉/表单字段、身份校验及重复点击行为。卡片定义里的 `behaviors[].value`
不能代替实际回调载荷；未拿到线上原始结构时，PR 应明确标注尚未完成线上实测。

## Architecture

```
Lark WebSocket Events
    |
Daemon (daemon.ts → core/ modules)
    |-- im/lark/event-dispatcher: event routing
    |-- im/lark/transport/connection: WebSocket connection and failed-state recovery
    |-- im/lark/card-handler: card interactions
    |-- core/worker-pool: worker process pool
    |-- core/command-handler: slash commands
    |-- core/session-manager: session lifecycle
    |-- core/scheduler: cron scheduling
    |
Worker (worker.ts) -- forked per session
    |-- adapters/cli/*: CLI adapters (Claude Code / Codex / OpenCode / Antigravity / ...)
    |-- adapters/backend: HcBackend or TmuxBackend (automatic hc fallback)
    |-- utils/idle-detector: idle detection
    |-- HTTP + WebSocket: xterm.js web terminal
    |-- Headless xterm: screen capture for streaming cards
    |-- IPC: daemon communication
    |
AI Coding CLI (interactive TTY)
    |-- Auto-installed Skills (~/.claude/skills/, ~/.config/opencode/skills/, ...)
    |-- ~/.botmux/bin/botmux wrapper on PATH → `botmux send/schedule/bots/thread` subcommands
    |
Lark API
    |-- Replies, reactions, card updates, DMs
```

## Project Structure

```
src/
  cli.ts                    # CLI entry (setup/start/stop/restart/logs/list/delete + send/bots/schedule/thread subcommands)
  daemon.ts                 # Daemon orchestrator
  worker.ts                 # Worker: CLI + PTY management, web terminal
  bot-registry.ts           # Multi-bot registry
  config.ts                 # Environment config
  types.ts                  # IPC message types
  adapters/
    cli/
      types.ts              # CliAdapter interface, CliId type
      registry.ts           # Adapter factory + resolveCommand
      claude-code.ts        # Claude Code adapter
      codex.ts              # Codex adapter
      antigravity.ts        # Antigravity adapter
    backend/
      types.ts              # SessionBackend interface
      hc-backend.ts         # herdr-core backend (persistent sessions; automatic tmux fallback)
      tmux-backend.ts       # tmux backend (persistent sessions)
  core/
    types.ts                # DaemonSession core type
    worker-pool.ts          # Worker process pool
    command-handler.ts      # Slash command processing
    session-manager.ts      # Session lifecycle + path resolution
    cost-calculator.ts      # Token usage & cost estimation
    scheduler.ts            # Cron scheduling (natural language parsing)
  im/
    types.ts                # ImAdapter interface (multi-IM abstraction)
    lark/
      client.ts             # Lark API wrapper
      event-dispatcher.ts   # Lark WebSocket event routing
      transport/connection.ts # WebSocket connection, proxy and failed-state recovery
      card-handler.ts       # Lark card interaction handling
      card-builder.ts       # Lark interactive card builders
      message-parser.ts     # Lark event message parsing
  skills/
    definitions.ts          # Built-in Skill markdown (botmux-send/schedule/bots/thread-messages)
    installer.ts            # Syncs skills into each CLI's native skills dir
  services/
    session-store.ts        # Session persistence (JSON)
    schedule-store.ts       # Scheduled task persistence
    message-queue.ts        # Per-thread JSONL message queue
    project-scanner.ts      # Git repo/worktree discovery
  utils/
    idle-detector.ts        # CLI idle detection
    terminal-renderer.ts    # Headless xterm renderer (screen capture & TUI filtering)
    logger.ts               # Logging utility
```

## CLI-Agent Interaction (Skills + CLI subcommands)

botmux exposes its Lark-interaction surface as **CLI subcommands**
(`botmux send`, `botmux schedule`, `botmux bots`,
`botmux thread messages`) paired with auto-installed **Skills** that
teach the agent when/how to use them.

**Runtime setup per CLI worker spawn** (see `src/core/worker-pool.ts`):

1. `ensureCliSkills(cliId)` — writes `src/skills/definitions.ts` content
   into the CLI's native skill dir (`~/.claude/skills/`,
   `~/.config/opencode/skills/`, ...). Synchronous, idempotent per lifecycle.
2. Worker `PATH` is prepended with `~/.botmux/bin`, which contains a
   `botmux` shell wrapper written by the daemon at startup (points at the
   running daemon's `dist/cli.js` — always in sync).
3. `--append-system-prompt` flag injects the routing instruction
   ("user reads Lark, not terminal — use `botmux send` for user-facing content")
   into each CLI session.
4. Every user message carries a per-message hint (`[回复请用 botmux send]`)
   appended in `buildFollowUpContent` to keep the instruction near the attention
   window even in long conversations.

### CLI subcommands (agent-facing)

| Subcommand | Description |
|------------|-------------|
| `botmux send [content]` | Send message to current thread (stdin / heredoc / `--content-file`; `--images` / `--files` / `--videos` / `--mention` flags) |
| `botmux bots list` | List bots in current chat with their `open_id`s |
| `botmux thread messages [--limit N]` | Fetch thread message history (JSON) |
| `botmux schedule add <schedule> <prompt>` | Create scheduled task bound to current thread |
| `botmux schedule list/remove/pause/resume/run` | Manage tasks |

All agent-facing subcommands auto-detect session context by walking the
process tree looking for a CLI-pid marker written by the worker
(`{dataDir}/.botmux-cli-pids/{pid}`). Works across every CLI that can
spawn child processes — no extra protocol support required from the CLI.

## Adding a New CLI Adapter

1. Create a new file in `src/adapters/cli/`, implementing the `CliAdapter` interface
2. Add the new ID to the `CliId` type in `src/adapters/cli/types.ts`
3. Add a case to the switch in `src/adapters/cli/registry.ts`
4. Set `"cliId": "<new-id>"` in `bots.json` to use it

> Full checklist — display names, setup choices, README updates:
> see [`src/adapters/cli/CLAUDE.md`](src/adapters/cli/CLAUDE.md).

The `CliAdapter` interface requires:

| Method / Property | Description |
|-------------------|-------------|
| `id` | Unique CLI identifier |
| `resolvedBin` | Path to the CLI binary |
| `buildArgs()` | Construct CLI launch arguments |
| `writeInput()` | Write user input to the PTY (handles multi-line, Enter key timing) |
| `skillsDir` | Absolute path to the CLI's skills directory (optional; Skills only installed when set) |
| `completionPattern` | Regex to detect when a turn is complete (optional) |
| `readyPattern` | Regex to detect when the CLI is ready for input (optional) |
| `systemHints` | System-level hints injected into the CLI (optional) |
| `altScreen` | Whether the CLI uses alternate screen mode |
| `modelChoices` | Curated model candidates surfaced in `botmux setup` (optional). Set when the CLI accepts a model flag (consumed in `buildArgs` via the `model` opt); omit when the CLI has no `--model` concept — setup then skips the model prompt for that CLI |

## Tests

Tests are split into two Vitest projects with different execution profiles
(see `vitest.config.ts`):

- **`unit`** (`*.test.ts`) — pure, filesystem-mocked or temp-dir-isolated.
  Runs with **file parallelism on** (one process per file). This is what
  `bun run test` runs; it needs no real CLI binary or browser. The full project
  takes minutes, not seconds (CI splits it into four shards balanced by recorded
  per-file duration, see `scripts/duration-shards.mjs`), so while iterating run
  only the files you touched: `bun run test -- test/<name>.test.ts`.
- **`e2e`** (`*.e2e.ts`, excluding `test/e2e-browser/`) — spawns real CLIs and
  runs sequentially. Opt-in only.
- **Feishu browser E2E** (`test/e2e-browser/cases/*.yaml`) — runs through
  `@midscene/test` against a shared daemon and logged-in browser session.

```bash
bun run test                # Unit tests only — parallel (default)
bun run test:all            # Unit + E2E (needs real CLIs / browser session)
bun run test:e2e            # All *.e2e.ts (sequential)
bun run test:e2e-browser    # Feishu browser cases through Midscene Test
bun run test:codex          # Codex input E2E
bun run test:bench          # Benchmark the unit suite (see docs/test-benchmark.md)
bun run test:bench --compare   # serial vs parallel vs parallel+time-scale table
```

CI also runs the eligible unit files on Bun in four independent shards, retaining
one process per file. The stable `bun-test` check verifies complete coverage and
publishes per-file wall times. See [Bun CI shards and timing artifacts](docs/bun-ci-shards.md)
for local reproduction and refreshing the separate Bun duration table.

The TraeX Auto and startup-readiness fixtures cache an isolated JavaScript
emission per test file. They copy current source and compiler/dependency inputs,
then emit that private tree with the project's TypeScript compiler. Normal build
and type checks still run through `bun run build`; this test-local emission only
avoids paying Node+tsx transformation at every worker startup.

Hooks and workers use the same read-only snapshot on Node with real PTY/tmux.
New spawns verify the selected inputs and snapshot, and teardown removes the
cache after the workers stop. Source changes during capture or compilation fail
the fixture; each compilation has its own output directory. Symlinked source
inputs use source execution. Set `BOTMUX_TEST_WORKER_SOURCE=1` for reproduction;
`BOTMUX_TEST_WORKER_BINARY` remains the single-file executable path.

> **Speed knob:** adapter `writeInput()` waits real wall-clock time to confirm a
> submit (poll the CLI history/transcript). `BOTMUX_TIME_SCALE` (read by
> `src/utils/timing.ts`, default `1` = unchanged in production) multiplies every
> such delay. Filesystem-mocked unit tests set it small to collapse those waits.
> See [`docs/test-benchmark.md`](docs/test-benchmark.md).

### What Makes a Test Worth Keeping

Tests must prove **behavior**, not photograph the implementation. Before writing
one, ask: will it fail on a real behavioral regression, and will it stay green
through a harmless refactor, copy edit or tuning change? The full rules live in
the "测试原则" section of [`CLAUDE.md`](CLAUDE.md); in short:

- Do not read `src/` files as text and assert on their contents. Extract the
  logic into an exported function and test that instead. The few genuine
  structural guards (import boundaries, compiled-binary constraints, security
  guards without a behavioral seam, high-severity regression tripwires,
  machine-checkable consistency) must carry a `// 源码结构护栏(Kx)：…` comment
  (or `// 非文本断言：…` when a src asset is only used as a fixture);
  `test/test-hygiene.test.ts` rejects unmarked ones.
- Do not pin documentation wording, UI copy or internal tuning constants.
  External protocol values and relationships between constants are fine.
- Do not keep production exports alive just for their tests: wire them in or
  delete both.

### Timing-Sensitive Test Contract

- Treat a test fixture's `ready` handshake as a happens-before barrier, not a
  progress log: publish it only after every handler, listener, resource, and
  durable state needed by the parent's next action is installed.
- Establish preconditions and postconditions through the exact observable event
  or state under assertion. Do not infer sibling or downstream telemetry from a
  lifecycle event unless its contract explicitly orders them. Fixed sleeps may
  model intentional timing or bound a hang, but must not stand in for readiness.
- Make scheduler-sensitive ordering deterministic in the fixture. Widen a
  timeout only for proven slow-but-progressing work, and never use retries to
  mask a missing barrier or known race.
- Keep every wait bounded and make timeout errors identify the unmet condition.

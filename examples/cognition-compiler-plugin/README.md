# Botmux Cognition Compiler Plugin (`cognition-compiler`)

标准 Botmux 主动认知与编译式长期记忆（Compiled Wiki）插件后端。零外部 npm 运行时依赖，基于纯 TypeScript + Node 22+ / Bun 1.4.4 原生 API 构建。

Standard Botmux plugin for proactive cognition, OpenLoop tracking, L0–L3 attention budgeting, redacted trace hub sync, read-only business-repo inspection, and single-writer `Ingest -> Compile -> Lint` Compiled Wiki curation.

## 架构概览 / Architecture

```text
  Botmux Host (127.0.0.1 loopback + 0600 Bearer tokens)
   ├── POST /observations  ──► dedup & state (accepts 4 stock sources + trace.settled)
   ├── POST /card-actions  ──► micro-feedback (idempotencyKey + auto-downgrade to L0)
   ├── GET  /telemetry     ──► PluginCognitionHealthSnapshot (PR #5460 contract)
   └── GET  /health        ──► liveness probe

  Cognition Compiler Service (127.0.0.1:18792)
   ├── Hot Blackboard      ──► OpenLoop + L0–L3 AttentionBudget + Feishu Card 2.0 Digest
   ├── Trace Scanner/Hub   ──► incremental traceDirs + TraceBundleV1 redacted import/export
   ├── Single-Writer       ──► lock -> snapshot -> driver (heuristic | http-llm | mock)
   │   Compiler                -> bijective index.md -> log.md -> consumed inbox
   │                           -> mandatory `botmux wiki lint` -> commit or rollback
   ├── Business Repo Scan  ──► read-only SKILL.md & knowledge coverage / bloat -> .patch
   ├── Eval Bridge         ──► optional `../eval/index.js` (or built-in deterministic fallback)
   └── Console REST API    ──► 28 `/api/*` endpoints + optional static `web/` hosting
```

## 快速开始 / Quick Start

```bash
# 1. 构建 dist/（若存在 eval/ 与 web/ 会自动一并打包/复制）
node examples/cognition-compiler-plugin/build.mjs

# 2. 准备配置文件与 0600 令牌文件
cp examples/cognition-compiler-plugin/config.example.json /tmp/cognition-config.json
umask 077 && openssl rand -base64 32 > /tmp/console.token

# 3. 独立启动（严格绑定 127.0.0.1）
node examples/cognition-compiler-plugin/dist/service/index.js --config /tmp/cognition-config.json

# 4. 或安装为 Botmux 托管插件（先预览命令，加 --apply 执行）
node examples/cognition-compiler-plugin/install-plugin.mjs --link
```

## CLI 命令

```bash
node dist/cli/index.js status --config <path>
node dist/cli/index.js compile --config <path> [--wiki <id>] [--dry-run] [--no-scan]
node dist/cli/index.js lint --config <path> [--wiki <id>]
node dist/cli/index.js loops --config <path> [--status watching|resolved|dismissed]
node dist/cli/index.js eval --config <path> [--wiki <id>]
node dist/cli/index.js export-trace --config <path> --out bundle.json [--mode all|oncall|general] [--since <ISO>]
node dist/cli/index.js import-trace --config <path> --in bundle.json [--verify]
```

作为 Botmux 插件安装后，命令行注册在 `cognition-compiler` 及 `cognition-compiler:<subcommand>` 命名空间下，避免与内置 `botmux status` 等命令冲突。

## 关键配置项 / Configuration

参考 [config.example.json](./config.example.json)：

- `host`：必须为 `127.0.0.1`（拒绝非回环绑定）。
- `port`：默认 `18792`（在 `dist/service/index.js` 导出的 `PluginServiceDefinition.port` 中声明固定端口，以满足 Botmux 宿主回调约束）。
- `stateDir`：原子持久化目录（`state.json`、`observations-dedup.json`、`open-loops.json`、`proposals.json`、`feedback-log.jsonl`、`compiler-runs.json`、`trace-cursor.json`、`patches/`、`consumed-inbox/`）。
- `wikis[]`：`{ id, label, root, template, strictPrivacy, indexMaxLines? }`。
- `traceDirs[]` & `traceHubDir`：增量扫描目录与团队 Trace Hub 导入目录。
- `businessRepos[]`：只读扫描的业务仓库（`skillGlobs`、`knowledgeGlobs`）；**绝不修改外部仓库**，审批提案仅在 `stateDir/patches/` 导出 `.patch` 文件。
- `compiler`：支持 `heuristic`（默认确定性回退驱动）、`http-llm`（OpenAI-compatible `/chat/completions`，仅允许 `https://` 或 `http://127.0.0.1`/`localhost`，通过 `apiKeyEnv` 读取密钥，不落日志）、`mock`。不调用任何无头 CLI 代理进程。
- `budget`：默认 `L0` 静默、每日 1 卡（最多 3 问）、静默时段支持 `Asia/Shanghai` 与 `UTC`、连续 3 次 `dismissed_noisy` 自动降级回 `L0` 并写入审计日志。
- `tokens`：支持 `*TokenFile`（`O_RDONLY | O_NOFOLLOW` + `fstat` 校验常规文件及 `(mode & 0o077) === 0`）或环境变量（`BOTMUX_COGNITION_CONSOLE_TOKEN`、`BOTMUX_PLUGIN_OBSERVATIONS_TOKEN`、`BOTMUX_PLUGIN_CARD_ACTION_TOKEN`、`BOTMUX_PLUGIN_COGNITION_TELEMETRY_TOKEN`）。所有写接口 fail-closed，未配置令牌时返回 `401`。

## 兼容性说明 / Compatibility

- **Botmux `3.79.0`（Stock）**：`dist/observations/index.json` 仅声明 4 个 stock 观测源（`im.message`、`vc.meeting`、`schedule.run`、`trigger.result`），确保 stock `convention-scanner` 零错误放行；`dist/card-actions/index.json` 声明 `microFeedback: true`。
- **PR-A（`trace.settled`）**：`POST /observations` 处理器原生兼容 `source: "trace.settled"`，同时内置 `traceDirs` 增量扫描，可在未安装 PR-A 时独立工作。
- **PR #5460（Cognition Telemetry）**：`GET /telemetry` 始终按 PR #5460 白名单契约返回 `PluginCognitionHealthSnapshot`（含 `Cache-Control: no-store`）。为兼容 stock `3.79.0`，默认构建不生成 `dist/cognition-telemetry/index.json`；启用 PR #5460 后可参考 [cognition-telemetry.example.json](./cognition-telemetry.example.json) 生成该清单。
- **可选 `eval/` 与 `web/` 模块**：未安装时后端自动启用内置确定性 Eval fallback，静态路由返回 `404`；合并后重新运行 `node build.mjs` 即可自动接入。

## 测试 / Testing

```bash
node examples/cognition-compiler-plugin/build.mjs
bun test examples/cognition-compiler-plugin/test
```

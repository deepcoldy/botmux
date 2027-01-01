# 多 CLI 适配器

botmux 不绑定某一个 AI 编程工具。每个机器人用 `cliId` 指定底层跑哪个 CLI / Agent，适配器负责把飞书消息送进去、把回复带回来。换 CLI 只是改一个字段。

- **本地 CLI**：每个会话都是本机上一个真实进程。默认 tmux 后端下可以 `tmux attach` 进去直接看（pty / zellij / herdr 后端另说）。
- **API / 远端 Agent**：少数适配器（如 Mira App、riff、Remote Runner）不在本机起 CLI 进程，而是调用远端服务。最小配置见 [API / 远端适配器](#remote-agents)。

**这页适合**：想换底层 CLI、接一个新工具，或者想知道某个 CLI 能不能指定模型。
**不需要新适配器的情况**：套一层网关 / 启动器（aiden、ttadk、ccr 等）见 [套 wrapper / 网关接入](#套-wrapper--网关接入)；严格兼容 Codex 的独立发行版见 [Codex 兼容发行版](#codex-兼容发行版)。

## 怎么给机器人换 CLI

先在**跑 botmux daemon 的同一个系统用户**下装好目标 CLI，并在终端里手动跑一次、完成它自己的登录。botmux 不会替你登录。然后任选一种方式：

| 方式 | 怎么做 | 什么时候生效 |
|------|--------|--------------|
| `botmux setup` | 新建或编辑机器人时，在 CLI 菜单里选（同类 CLI 会折成二级菜单，如 Codex / Codex App、TRAE 2.0 / 旧版 Coco） | 保存后 `botmux restart` |
| Dashboard | 「Bot 配置 → 常用 → Agent 配置」里选 CLI 和模型，点「保存 Agent 配置」 | 新会话 |
| `bots.json` | 直接改条目里的 `cliId`，见 [bots.json 配置](/bots-json) | `botmux restart` 后的新会话 |

![Dashboard 的 Agent 配置：选 CLI 与模型](/img/adapters-dashboard-cli-picker.png)

已经在跑的会话不会被中途换掉 CLI：`cliId`、`wrapperCli`、`cliRuntime` 在会话创建时就固定了，改完只影响新会话。

Dashboard 会检测所选 CLI 能不能找到。它会按你的登录 Shell（Zsh / Bash 的 rc 文件）去找命令，所以只在 `.zshrc` 里加了 PATH 的 CLI 也能识别。真的找不到时会给出提示：

![所选 CLI 不可用时的提示](/img/adapters-dashboard-cli-missing.png)

macOS 上用 Codex / Codex App 时，如果 PATH 里找不到 `codex`，botmux 会再找 ChatGPT.app、Codex.app 自带的 `codex`，依次查看：

- `/Applications/ChatGPT.app/Contents/Resources/codex`、`~/Applications/ChatGPT.app/Contents/Resources/codex`
- `/Applications/Codex.app/Contents/Resources/codex`、`~/Applications/Codex.app/Contents/Resources/codex`

所以只装了桌面 App 也能直接用。PATH 里有 `codex` 时优先用 PATH 里的；想固定用某一个，就把 `cliPathOverride` 设成它的绝对路径。Linux 上没有这个回退。

## 支持的 CLI / Agent

下表是当前内置的适配器。「默认命令」是 botmux 默认要在 PATH 上找的可执行文件，可以用 `cliPathOverride` 换成绝对路径。权威列表以 [`src/adapters/cli/registry.ts`](https://github.com/deepcoldy/botmux/blob/master/src/adapters/cli/registry.ts) 为准。

| `cliId` | CLI / Agent | 默认命令 | 接入方式 | 可指定 `model` |
|---------|-------------|----------|----------|:--:|
| `claude-code` | Claude Code（默认） | `claude` | 本地进程 | ✅ |
| `codex` | Codex CLI | `codex` | 本地进程 | ✅ |
| `codex-app` | Codex App | `codex` | 本地进程（app-server 协议） | ✅ |
| `cursor` | Cursor（cursor-agent） | `cursor-agent` | 本地进程 | ✅ |
| `opencode` | OpenCode | `opencode` | 本地进程 | ✅ |
| `opencode2` | OpenCode 2（beta） | `opencode2` | 本地进程 | |
| `mimocode` | MiMoCode | `mimo` | 本地进程 | ✅ |
| `antigravity` | Antigravity | `agy` | 本地进程 | ✅ |
| `copilot` | GitHub Copilot | `copilot` | 本地进程 | ✅ |
| `grok` | Grok Build | `grok` | 本地进程 | ✅ |
| `kimi` | Kimi Code | `kimi` | 本地进程 | ✅ |
| `kiro-cli` | Kiro | `kiro-cli` | 本地进程 | |
| `reasonix` | Reasonix | `reasonix` | 本地进程 | ✅ |
| `zcode` | ZCode | `zcode` | 本地进程 | ✅ |
| `doubao` | Doubao CLI（见 [Doubao 使用指南](https://github.com/deepcoldy/botmux/blob/master/docs/doubao.md)） | `doubao` | 本地进程 | ✅ |
| `nca` | NCA | `nca` | 本地进程 | ✅ |
| `atomcode` | AtomCode（通过 `atomcode acp` 常驻 runner 接入） | `atomcode` | 本地进程 | ✅ |
| `codebuddy` | CodeBuddy Code（npm `@tencent-ai/codebuddy-code`） | `codebuddy` | 本地进程 | ✅ |
| `onlyloops` | [OnlyLoops](https://github.com/onlyloops/onlyloops) | `onlyloops` | 本地进程（ACP v1） | ✅ |
| `arkloop` | ArkLoop CLI（`@byted/arkloop`，通过 `arkloop acp` 常驻 runner 接入） | `arkloop` | 本地进程（ACP v1） | ✅ |
| `pi` | Pi | `pi` | 本地进程 | ✅ |
| `oh-my-pi` | Oh My Pi（Pi 的分支） | `omp` | 本地进程 | ✅ |
| `aiden` | Aiden（原生 agent） | `aiden` | 本地进程 | |
| `traex` | TRAE CLI 2.0（traex） | `traex` | 本地进程 | ✅ |
| `coco` | TRAE CLI 1.0 / CoCo（旧版，已停止维护；需 ≥ 0.120.32） | `coco` | 本地进程 | ✅ |
| `mtr` | MTR | `mtr` | 本地进程 | |
| `hermes` | Hermes | `hermes` | 本地进程 | |
| `ebsd` | EBSD（需配置文件凭证，见 [配置说明](https://github.com/deepcoldy/botmux/blob/master/docs/ebsd.md)） | `ebsd` | 本地进程 | |
| `codem` | CodeM（见 [CodeM 说明](https://github.com/deepcoldy/botmux/blob/master/docs/codem.md)） | `codem` | 本地进程 | ✅ |
| `minimax` | MiniMax Code / mcode（见 [MiniMax Code 说明](https://github.com/deepcoldy/botmux/blob/master/docs/minimax-code.md)） | `mcode` | 本地进程 | ✅ |
| `genius` | Genius | `genius` | 本地进程 | ✅ |
| `seed` | Seed（Claude Code 分支） | `seed` | 本地进程 | ✅ |
| `relay` | Relay（Seed 新版） | `relay` | 本地进程 | ✅ |
| `dsh` | DeepSeek Harness（见 [下文](#deepseek-harnessdsh)） | `dsh` | 本地进程（SDK JSON-RPC） | ✅ |
| `dsh-web` | DeepSeek Harness Web（见 [下文](#deepseek-harness-webdsh-web)） | DSH Web Host | 官方 API Gateway（共享会话） | ✅ |
| `mir` | Mir CLI（本地 mircli，见 [下文](#mir-cli-与-mcp-bridge)） | `mircli` | 本地进程 | |
| `mira` | Mira App | 无 | API / 远端 | |
| `riff` | riff | 无 | 云 Agent（API） | |
| `mojo` | Mojo | `mojo` | API 驱动（宿主机执行 / 云沙箱） | ✅ |
| `remote-runner` | 通用远端 Runner（见 [协议说明](https://github.com/deepcoldy/botmux/blob/master/docs/remote-runner.md)） | `botmux-remote-runner` | 远端协议 | ✅ |

### 关于 `model` 这一列

- ✅ 表示启动时真的会把模型带给 CLI。这样你可以在 `bots.json` / Dashboard 里给机器人设默认模型，或者在新话题第一条消息里用 `/t … /model <模型>` 临时指定（见 [斜杠命令](/slash-commands)）。
- 没有 ✅ 的 CLI，模型由 CLI 自己的配置或界面决定。这时 `model` 字段会被忽略，话题指令头里的 `/model` 会被直接拒绝，不会悄悄失效。
- riff 例外：它的模型只从机器人的 `riff` 配置块读取，不看 `model`。
- 有些 CLI 支持指定模型，但没有内置候选列表（如 Seed、Relay、Pi），setup 不会弹模型选择，需要时手填，或在 CLI 里用原生 `/model` 切。

### Relay（Seed 新版）的模型候选与 `/modelpin` {#relay-custom-models}

Relay（`cliId: "relay"`）是 Seed 的新版 Claude Code 分支，模型由你接入的网关公布，适配器本身不内置候选列表。因此 `botmux setup` 不会为它弹模型下拉；普通受管 Relay 话题里打开 `/models`，在没有配置候选时也可能只看到一张空卡。这不是切换逻辑故障：Relay 的启动路径确实会把 `model` 带给 CLI（见上表 ✅），只是 botmux 无从得知网关公布了哪些模型 ID。

想让飞书里的 `/models` 下拉直接可选，在机器人配置里同时写默认 `model` 和候选列表 `customModels`：

```json
{
  "cliId": "relay",
  "model": "model_api/your-default-model",
  "customModels": [
    "model_api/your-default-model",
    "model_api/your-other-model"
  ]
}
```

两个字段职责不同，不要混为一谈：

- `model` 是这个 Bot 的**默认启动模型**，启动 Relay 时作为模型参数传入；新话题首轮指令头里的 `/model <ID>` 也是覆盖这条启动模型。
- `customModels` 只是飞书模型菜单的**候选列表**，按配置顺序排在目录前面，不会改变默认模型。它最多 50 项，ID 区分大小写、最长 64 字符，以 ASCII 字母或数字开头，可包含 `.`、`_`、`:`、`/`、`-`；完整规则见 [bots.json](/bots-json)。列表里的 ID 是否真的可调用，仍由 Relay 和网关校验，botmux 不硬编码任何网关模型。

只想在某个话题里临时固定模型、不改 Bot 配置时，直接在该话题内发送 `/modelpin <模型 ID>`（可再附推理强度）。ID 填网关公布的完整 ID，支持含 `/` 的形式（例如 `model_api/seed-serving-...`）。固定写入话题 pin：会话空闲时会重启 CLI 并保留对话上下文，忙碌时保存为下次启动设置；命令完整语义见 [斜杠命令](/slash-commands)。若同时设置了 `customModelsOnly: true`，`/modelpin` 也只能固定 `customModels` 名单内的 ID。

空卡上的指引按会话形态区分：

- **普通受管 Relay 话题**（会话冻结形态与 Bot 配置一致）：空卡提示在话题内用 `/modelpin <模型 ID>` 固定；配置了 `customModels` 后，卡片下拉会列出这些候选（复现验证：空配置时卡片无选项，加入两项 `customModels` 后下拉出现两项）。
- **接管话题**（用 `/adopt` 接入本机已有的 CLI 会话）或由独立配置 / 启动器拉起的 Relay：Bot 的 `customModels` 不继承到这类会话，空卡仍提示在终端内使用原生 `/model`，切换逻辑不变。

手改 `bots.json` 后，daemon 的周期核对会自动接入（约 30 秒内）；想立即生效可执行 `botmux restart`。新候选对之后打开的 `/models` 卡片生效，已发出的旧卡片不会刷新。

### Gemini CLI 已下线

上游已停止维护 Gemini CLI，botmux 移除了 `gemini` 适配器，Dashboard 和 `botmux setup` 不再提供它。替代品是 `antigravity`（Antigravity，命令 `agy`）。

- `bots.json` 里还写着 `cliId: "gemini"` 的机器人会**拒绝启动**，并提示改成 `"antigravity"`。其它机器人照常运行。
- 脚本化 setup 里原来代表 Gemini 的序号 `6` 现在会报错，不会改选成别的 CLI。
- 迁移步骤：
  1. 装好 `agy`，用 Google 账号登录；或者不登录，改用 Gemini API key：在 `~/.gemini/antigravity-cli/settings.json` 里写 `"modelProvider": "gemini"`，并设置 `GEMINI_API_KEY`。
  2. 把 `cliId` 改成 `"antigravity"`（直接改 `bots.json`，或用 `botmux setup` 改这个机器人的 CLI）。
  3. 删掉或重配 Gemini 专属设置：`cliPathOverride` / `wrapperCli`（如 `ttadk gemini`）、Gemini 的 `model` 名、`GEMINI_CLI_HOME`。
  4. `botmux restart`。

  这个机器人没启动时，Dashboard 只能显示原因，不能在那里保存它的配置。

## 套 wrapper / 网关接入

很多时候你不是直接跑原生 CLI，而是套一层网关或启动器（内网代理 + SSO、模型路由等）。这时**不需要新适配器**：`cliId` 仍填底层真实的 CLI（`claude-code`、`codex` …），只改启动入口。适配器的回复回收、恢复会话、hook 等机制照常工作。

### 方式一：`wrapperCli` 启动前缀（推荐）

在机器人配置里写 `wrapperCli`，botmux 启动时会把命令拼成 `<wrapperCli> <CLI 参数>`。不用写脚本，跨系统都能用。

```json
{
  "cliId": "claude-code",
  "wrapperCli": "aiden x claude"
}
```

`botmux setup` 和 Dashboard 的 CLI 菜单已经内置了常见组合，选中即自动填好：

| 菜单项 | `cliId` | `wrapperCli` |
|--------|---------|--------------|
| Aiden × Claude / Aiden × Codex | `claude-code` / `codex` | `aiden x claude` / `aiden x codex` |
| CJADK × Claude / CJADK × Codex | `claude-code` / `codex` | `cjadk claude` / `cjadk codex` |
| TTADK × Claude / Codex / OpenCode / CoCo / Cursor | 对应 CLI | `ttadk claude` 等 |

几点说明：

- 第一个词按 PATH 查找，并取代该 CLI 的默认命令；设了 `wrapperCli` 后 `cliPathOverride` 不再生效。
- `aiden x claude` 不接受 botmux 注入的 `--settings`，botmux 会自动去掉；其它启动器原样透传。
- 如果自定义启动命令是 `cjadk pi`，请把 CJADK 接受的模型名填入 `model`。Botmux 会按原值传给 `--model`。短名不会自动加上 Pi 的 `defaultProvider` 前缀，显式填写的 `provider/id` 也会保留。直接启动原生 Pi 时，短名仍按 Pi 配置补齐。
- TTADK 组合的模型取机器人的 `model` 字段，由 botmux 作为 `ttadk -m <模型>` 传入，不填时默认 `glm-5.1`（TTADK × CoCo 不接受模型）。
- 也能承载 `ccr` 等任意启动器。
- `wrapperCli` 不能和 `cliRuntime` 同时用。

### 方式二：自写 wrapper 脚本 + `cliPathOverride`

启动逻辑比较复杂（要改环境变量、剥参数、强套 PTY 等）时，写一个脚本：

1. **先登录网关**（一次性）：用跑 daemon 的同一系统用户完成 SSO 登录。token 过期会弹交互登录卡住终端，注意保持登录态。
2. **写脚本**放到 `~/.botmux/bin/`，把 botmux 传来的参数透传给真实 CLI。有的网关拒收 `--settings`，要在脚本里剥掉。
3. **`chmod +x`**（最容易漏）。没有可执行位会 `EACCES`，CLI 一起来就退出，机器人反复重启。
4. **直接执行脚本验证**：`~/.botmux/bin/xxx --version`。别用 `bash xxx` 测，那样不需要可执行位，会掩盖第 3 步的问题。
5. 在 `bots.json` 里把 `cliPathOverride` 设成脚本的**绝对路径**（别用 `~`），然后 `botmux restart`。

各网关的具体脚本以对应团队发布的文档为准。MTR 是社区贡献，安装命令 `npm i -g @metamove-code/mtr-cli@latest`。

> 排查 wrapper 问题：`botmux logs` 里找 `Spawning fresh CLI:` 那一行，把完整命令复制出来在终端手动跑一遍，基本能定位是权限、参数还是登录态的问题。

### Cursor Agent Local 接入自定义模型 API

如果你能获取 Cursor Agent Local，保留 `cliId: "cursor"`，把 `cliPathOverride` 指向可执行启动脚本。下面以本地 OpenAI 兼容网关为例，已用 `cursor-agent-local` 版本 `2026.11.22-e9042b2` 验证。此配置需要单独的 Agent Local 可执行文件。

```sh
#!/bin/sh
set -eu
export CURSOR_LOCAL_AGENT_BASE_URL="http://127.0.0.1:8080/v1"
: "${CURSOR_LOCAL_AGENT_API_KEY:?请通过启动环境注入限权的本地网关令牌}"
export CURSOR_LOCAL_AGENT_API_KEY
export CURSOR_CONFIG_DIR="$HOME/.cursor"
export CURSOR_DATA_DIR="$HOME/.cursor"
exec /path/to/cursor-agent-local --authless --disable-auto-update "$@"
```

将上游模型密钥保存在网关内。通过服务的密钥配置给启动脚本传入限权的本地网关令牌。如果机器人使用[严格环境变量模式](/zh/bots-json#strict-env)过滤该环境，在允许列表加入 `CURSOR_LOCAL_AGENT_API_KEY`。使用 Chat Completions 时，网关需提供 `GET /v1/models` 和流式 `POST /v1/chat/completions`。使用工作区工具时，网关还需支持流式工具调用。

```json
{
  "cliId": "cursor",
  "cliPathOverride": "/path/to/cursor-local-launcher",
  "model": "gateway-model",
  "customModels": ["gateway-model"]
}
```

`model` 填写网关公布的模型 ID。`customModels` 可以把网关模型加入飞书选择器。网关负责校验允许使用的模型。

**图片附件。** Botmux 将本地文件路径传给 Cursor。Agent Local `2026.11.22-e9042b2` 使用 Chat Completions 时，`Read` 成功读取 PNG 后，下一次请求中的工具结果可能是纯文本 `Read image file: <path>`。如果请求仅以路径表示这张附件，即使模型支持视觉，也收不到附件的像素。

可以在新会话的首条消息附上一张只在画面中写有随机测试码的 PNG，请机器人使用 `Read` 逐字转录。如果查看 Chat Completions 流量，请检查紧跟 `Read` 的那条请求是否含有承载这张图片的 `image_url`。

如果网关只收到附件路径，可以在已有的 tmux 会话中直接给 Cursor 附上图片。在 Cursor 输入框键入问题和一个空格，再粘贴 Cursor 所在机器上带引号的 PNG 绝对路径（例如 `"/path/to/screenshot.png"`），然后按回车。实测版本会在用户消息中发送 `image_url`。如果只能使用飞书，可在消息中贴出相关文字或描述需要分析的画面细节。

如果网关和模型支持 Anthropic Messages 的工具结果携带图片，实测版本也可以通过该协议发送 PNG 数据。将网关基地址设为以 `/v1` 结尾，并提供流式 `POST /v1/messages`。在 `GET /v1/models` 中为 `bots.json` 配置的模型公布 `api_types: ["anthropic_messages"]`。Agent Local 发现模型时使用 bearer token，请求 Messages 时把同一网关令牌放在 `x-api-key` 中。换一个测试码在新会话中复测，并检查 `tool_result.content` 中是否有 `image` 数据块。

Botmux 从守护进程用户的 `~/.cursor` 读取会话记录。启动脚本使用同一服务账号，并将数据目录设到这里。如果 Linux 进程保护导致 Botmux 无法发现会话记录，已验证的版本支持在启动脚本中设置 `CURSOR_AGENT_ALLOW_PROCESS_INSPECTION=1`。这会允许同一用户下的进程检查，仅在需要时启用，并使用专用服务账号。

## Codex 兼容发行版

如果你用的是**严格兼容 Codex** 的独立发行版，用 `cliId: "codex"` + `cliRuntime`：`cliId` 选 Codex 协议适配器，`cliRuntime` 指定真正运行、独立发版的二进制。这样它能复用模型参数、恢复会话、空闲检测和 Codex RPC，又不会被当成官方 Codex 去检查版本。

「严格兼容」指：接受 botmux 传给 Codex 的参数，交互状态和 rollout / resume 语义相同，认证和 home 目录布局也兼容。如果它改了参数、界面状态机、会话存储或协议，就应该贡献一个真正的适配器。

Dashboard 的「Codex 运行时」可以直接切到「自定义兼容版」，填可执行文件和更新来源：

![Dashboard 配置 Codex 兼容发行版](/img/codex-compatible-runtime-dashboard.png)

完整字段与更新来源见 [bots.json 的 Codex 兼容发行版章节](/bots-json#codex-runtime)。旧的 `cliPathOverride` 写法继续可用，但不会自动开启需要明确兼容声明的 Codex RPC 能力。

### Codex 多账号与实例池 {#codex-instances}

同一个 Bot 可以通过 `codexInstancePool` 配置多个 Codex 登录目录，并按静态权重分配给普通新会话；后续消息、失败重试和冷恢复沿用已保存的实例，不重新抽签。配置约束、初始化与登录命令、恢复语义见[会话级 Codex 实例](https://github.com/deepcoldy/botmux/blob/master/docs/codex-instances.md)。

## API / 远端适配器 {#remote-agents}

下面四种适配器的 Agent 不跑在本机终端里。`riff`、`mojo`、`remote-runner` 会自动配上同名的会话后端，不用再写 `backendType`。

| `cliId` | 最小配置 | 登录方式 |
|---------|----------|----------|
| `mira` | 只写 `cliId` | 读本机 Mira.app 的登录 Cookie |
| `riff` | `cliId` + `riff.baseUrl` | JWT，或本机 ByteCloud 登录态 |
| `mojo` | 只写 `cliId`，`mojo` 在 PATH 上 | 本机 `mojo auth login`，或注入 JWT |
| `remote-runner` | `cliId`，provider 不叫 `botmux-remote-runner` 时加 `cliPathOverride` | 由 provider 自己负责 |

### Mira App

`botmux setup` 里选 **Mira → Mira App（Web API）**，写成 `cliId: "mira"`。botmux 用内置 runner 调 Mira 的 Web API，不需要装 CLI。

```json
{ "cliId": "mira" }
```

登录：

1. 默认在 macOS 上打开 Mira.app 并登录。botmux 用 `sqlite3` 命令读 `~/Library/Application Support/mira/Cookies` 里的 `mira_session`，所以本机要有 `sqlite3`。
2. 不在 macOS 上，或 Cookie 在别的位置：在 daemon 环境或机器人的 `env` 里设置 `MIRA_COOKIE_HEADER`（完整 Cookie 头）或 `MIRA_SESSION`（只填 `mira_session` 的值），也可以用 `MIRA_COOKIE_DB` 指向 Cookie 库。这些是登录凭据，别发到群里。

找不到 Cookie 时会报「Open Mira.app and sign in」。模型不看 `model` 字段，跟随 Mira 自己的设置。本地 Mir CLI 是另一个适配器，见 [Mir CLI 与 MCP Bridge](#mir-cli-与-mcp-bridge)。

### riff

riff 在云端沙箱里跑 Agent，本机不用装 CLI。`riff.baseUrl` 必填，填你所在环境的 riff 服务地址：

```json
{
  "cliId": "riff",
  "riff": { "baseUrl": "https://riff.example.internal" }
}
```

也可以在 Dashboard 的「Agent 配置」里把 CLI 选成 Riff，在出现的「Riff 后端配置」面板里填。常用的可选字段：

| 字段 | 说明 |
|------|------|
| `model` | 沙箱里用的模型；留空走 riff 默认。机器人顶层的 `model` 对 riff 无效 |
| `reasoningEffort` | `low` / `medium` / `high` / `xhigh`，留空走默认 |
| `sandboxCluster` | 新任务用的沙箱资源池：`boe` 或 `cn` |

登录（每次调用 riff 时按顺序取 JWT）：

1. `riff.jwt` 直接写 token。不推荐：明文保存，而且时效短。
2. `riff.jwtEnv` 指定的环境变量，默认 `RIFF_JWT`。要在 daemon 的启动环境里设置并自己续期。
3. 都不填（推荐）：在跑 daemon 的机器上用同一系统用户登录一次 ByteCloud 系 CLI，botmux 自动读它写在本机的登录态，过期的会跳过。

报 401 时，在 daemon 机器上重新登录一次就行，不用重启。riff 只能在机器人级配置，不能在话题里用 `/t` 临时切过去。

### Mojo

`mojo` 在 PATH 上、并且在本机登录过时，只写 `cliId` 就能用：

```json
{ "cliId": "mojo" }
```

登录二选一：

- 用跑 daemon 的同一系统用户执行 `mojo auth login`。
- 注入 JWT：`mojo.jwt` 直接写 token，或用 `mojo.jwtEnv` 指定读哪个环境变量（默认 `X_JWT_TOKEN`）。注入的 JWT 优先于本机登录态。

工具默认在本机执行；设 `mojo.cloud: true` 改为在云沙箱里执行。模型写在机器人顶层的 `model`。`mojo` 块里不能写 `bin`、`cwd`、`model`、`wrapperCli` 这类字段，会直接报错，要用顶层对应的 `cliPathOverride`、`workingDir`、`model`、`wrapperCli`。

### Remote Runner

Remote Runner 通过 JSONL 协议接任意远端 Agent 平台。botmux 起一个 provider 子进程，provider 负责远端资源和登录：

```json
{
  "cliId": "remote-runner",
  "cliPathOverride": "/opt/example/bin/my-remote-runner"
}
```

- 不写 `cliPathOverride` 时，从 PATH 找 `botmux-remote-runner`。
- 登录凭据由 provider 自己读，用受限权限的文件或部署环境注入，比如在机器人 `env` 里写 token 文件路径。`remoteRunner` 块里不放凭据，写了不认识的字段会被拒绝。
- `remoteRunner` 块是可选的协议预期：

| 字段 | 说明 |
|------|------|
| `expectedProvider` | 握手时核对 provider 名字 |
| `requiredCapabilities` | provider 必须声明的能力，缺了就不启动 |
| `handshakeTimeoutMs` | 握手和 start / resume 等到 ready 的上限，整数，100–300000 毫秒 |
| `operationTimeoutMs` | status / cancel / detach 的上限，整数，100–300000 毫秒 |

`envPolicy.mode: "strict"` 不支持 Remote Runner，启动会失败。协议细节见 [Remote Runner 协议说明](https://github.com/deepcoldy/botmux/blob/master/docs/remote-runner.md)。

## 各 CLI 的补充说明

### 新接入的 CLI 怎么用 {#new-clis}

Grok Build、Reasonix、OpenCode 2、DeepSeek Harness（dsh / dsh-tui）、MiniMax Code（mcode）、MiMoCode、CodeM、ZCode、Doubao、NCA、AtomCode、CodeBuddy Code 都是内置适配器，不用额外开关。启用步骤和换别的 CLI 一样（见上文[怎么给机器人换 CLI](#怎么给机器人换-cli)）：先在 daemon 的系统用户下装好对应命令并登录，然后把 Bot 的 `cliId` 设成下表的值。

| CLI | `cliId` | 默认命令 |
|---|---|---|
| Grok Build | `grok` | `grok` |
| Reasonix | `reasonix` | `reasonix` |
| OpenCode 2（beta） | `opencode2` | `opencode2` |
| DeepSeek Harness | `dsh` | `dsh`（全屏 TUI 版另设 `dshRuntime: "tui"`，启动 `dsh-tui`，见下文） |
| MiniMax Code | `minimax` | `mcode` |
| MiMoCode | `mimocode` | `mimo` |
| CodeM | `codem` | `codem` |
| ZCode | `zcode` | `zcode` |
| Doubao | `doubao` | `doubao` |
| NCA | `nca` | `nca` |
| AtomCode | `atomcode` | `atomcode` |
| CodeBuddy Code | `codebuddy` | `codebuddy` |
| OnlyLoops | `onlyloops` | `onlyloops` |

用 `npm install -g onlyloops` 安装 OnlyLoops，首次启动会话前请运行 `onlyloops init`。

**Grok Build**：Dashboard 从探测环境的 `GROK_HOME`（默认 `~/.grok`）下的 `models_cache.json` 读取可见模型。找不到 `grok` 可执行文件或缓存不可用时，模型选择器回退到内置候选，包括 `grok-4.7` 和 `grok-4.7-build-fast`。

**OpenCode 2**：Botmux 默认通过 `OPENCODE_CLI_CONFIG_CONTENT` 关闭升级说明弹窗，优先于本地 `cli.json`，不修改文件。若要显示弹窗，在该 Bot 的 `env` 中设置 `"OPENCODE_CLI_CONFIG_CONTENT": "{\"highlights\":true}"`。出现弹窗时，首条消息会留在队列中，直到你在 Web 终端关闭弹窗。

**Forge × TraeX**：想经 Forge 启动 TraeX，在 `botmux setup` 或 Dashboard 的 CLI 菜单里选「Forge x TraeX」，或在 `bots.json` 写 `"cliId": "traex", "cliLaunchMode": "forge-traex"`。botmux 会改用 `forge run --agent traex --agent-args ...` 启动，所以 `forge` 要在 PATH 上。这种启动方式只能配 `cliId: "traex"`，而且不能和 `wrapperCli`、`cliRuntime`、`cliPathOverride`、文件沙盒或 `readIsolation` 一起用，否则配置会被拒绝。

### TraeX 自动模型切换（实验性） {#traex-auto-model}

TraeX 机器人可以把 `model` 设成 `auto`，再给一个有序的模型池。会话从第一个模型开始，遇到排队或额度用完时按顺序换到池里后面的模型。换模型会重启 TraeX 并恢复原会话，不重放已发的输入。

在 Dashboard「Agent 配置」里选 TraeX、勾选「实验功能：自动模型切换」，再排好模型顺序，每个模型可以单独设思考强度和上下文：

![Dashboard 的 TraeX 自动模型切换配置](/img/traex-auto-model-config.png)

对应的 `bots.json`：

```json
{
  "cliId": "traex",
  "model": "auto",
  "traexAutoModel": {
    "enabled": true,
    "models": ["model-a", "model-b"],
    "queueTimeoutMs": 30000
  }
}
```

| 字段 | 说明 |
|------|------|
| `enabled` | 必须是 `true` |
| `models` | 模型池，按顺序。第一个是首选，后面的是备选。只会用这里列出的模型，不能重复，也不能写 `auto` |
| `trigger` | 什么时候换：`capacity`（模型排队，默认）或 `quota`（明确报告额度用完） |
| `queueTimeoutMs` | 持续排队多久才换，5000–300000 毫秒，默认 30000 |
| `switchCooldownMs` | 距上次切换至少隔多久，才会因新的一次排队再换，5000–300000 毫秒，默认 60000 |
| `reselectPerTurn` | 默认 `false`：同一话题后续输入沿用已选模型。设 `true` 时，每条新输入都从首选模型重新开始 |
| `preflightLoadCheck` | 默认 `false`。设 `true` 时，独立的新一轮开始前先查负载，超载就换。只在 `capacity` 模式下可用 |
| `overloadThresholdPercent` | 负载预检的超载阈值，默认 100，负载高于它才算超载 |
| `preflightTimeoutMs` | 负载预检的超时，100–30000 毫秒，默认 8000 |
| `modelSettings` | 按模型单独设置，例如 `{"model-a": {"reasoningEffort": "xhigh", "modelBackendVariant": "max"}}` |

两种切换条件：

- **容量排队（`capacity`）**：持续排队到 `queueTimeoutMs` 后，换到后面第一个负载不超过 100%（或负载未知）的模型。后面的都超过 100% 时，选池里负载最低的一个（同值按池顺序）继续等，不再切换；负载拿不全时依次试到最后，再选排队位置最靠前的那个。
- **额度用完（`quota`）**：只认结构化的额度用完错误，普通 429、排队、网络或认证失败都不会触发。会跳过已知额度用完的模型；全部用完后停止自动重试，下一条独立输入再重新检查。

几点要知道：

- 只对 `cliId: "traex"` 生效。`model` 是 `auto` 但 `traexAutoModel` 缺失或不合法时，botmux 会在日志里告警，并且不给 TraeX 传模型，相当于用 TraeX 自己的默认模型。
- 新话题从首选模型开始。`quota` 模式下，每条新的独立输入都从第一个没用完额度的模型开始，与 `reselectPerTurn` 无关。
- 配置对新启动或重启的会话生效。

### Pi 执行过程气泡

`cliId: "pi"` 的机器人会把 Pi 已写入会话记录的思考、执行说明、工具调用和结果显示在飞书的执行过程气泡里。工具节点显示命令或文件路径，随当前回合收尾；最终答复仍作为回复消息发出。

- 默认开启，沿用 `cotEnabled` 和群里的 `/cot on`、`/cot off`；`/cot show` 显示当前回合已累计的过程。
- 按 Pi 写完整条消息为单位更新：工具调用在执行前出现，结果在工具结束后出现，不逐字显示。
- 历史记录不会重放到新回合的气泡里。

### DeepSeek Harness（dsh）

`cliId: "dsh"` 通过内置 runner 驱动本机的 `dsh` CLI（[deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)），走 `dsh --profile <name>` 的 SDK JSON-RPC 协议。推理和工具过程会显示在卡片的思考过程里。

**准备工作：**

1. `dsh` 在 PATH 上（或用 `cliPathOverride` 指定）。需要的是 npm 包 `@deepseek-ai/dsh` 提供的 `dsh` 命令；早期版本用的是 Python 包里的 `dsh-jsonrpc-agent`，PATH 上只有旧命令时会报「找不到命令」。
2. 先用原生 `dsh` 完成配置和登录。数据目录是 `$DSH_HOME`，没设时为 `~/.dsh`。
3. profile 默认叫 `botmux`，可用机器人的 `dshProfile` 改，位置是 `$DSH_HOME/profiles/<name>/`。

**profile 不用手工建**：不存在时 botmux 会生成一份最小骨架（`package.json`、空 `cordis.yml`、`cordis.patch.yml`），并调用 `dsh plugin add` 装依赖。默认 patch 会关掉无界面模式下会卡住启动的 Web 相关插件，插入 SDK JSON-RPC 服务；默认的 `botmux` profile 还会装上 `ask_user_question` 提问工具。其余能力沿用 `dsh-base`。

想加社区插件或换模型提供方，直接编辑该 profile 的 `cordis.patch.yml`，botmux 只在文件缺失时创建，不会覆盖。编辑时注意：

- `- insert: [...]` 是**新增**插件；
- 裸的 `- id: X`（没有 `insert`）是覆盖**已存在**插件的配置，id 不存在时会被静默跳过。

**模型怎么选**：先取 profile 组合后的 `agent-default-model`，旧的 `$DSH_HOME/settings.yaml` 里有显式设置时以它为准，都没有时用 `deepseek-official` / `deepseek-v4-flash`。机器人设了 `model` 时只覆盖模型名，提供方仍来自上面的配置。

**其它要点：**

- `DSH_HOME` 只能在 daemon 进程环境里设置；机器人级 `env.DSH_HOME` 会被拒绝，避免 profile 路径分裂。
- 冷启动恢复需要原生 SDK 的 `session/resume`（已验证 DSH `0.2.1-rc.2`）。先执行 `dsh sdk --dump-default-config` 初始化官方 SDK profile，再设置机器人 `dshProfile: "sdk"`；模型提供方和认证仍使用 DSH 原生配置。Botmux 识别 `@deepseek-ai/dsh-sdk-app` bundle，不会给它安装旧版 SDK 插件或改写 profile。
- 每个 Botmux 会话具有固定的 DSH 原生 ID；已有的 `cliSessionId` 优先，首次创建的 ID 从 Botmux 会话 UUID 派生。重启后先精确恢复，再接收新消息，不会回放历史回复。原生记录由 DSH 的 `session-persistence-jsonl.root` 决定：官方 SDK 默认在 `$DSH_HOME/sessions/`；旧 profile 可使用 Botmux 注入的 `DSH_SESSION_ROOT`。
- 恢复后以 Botmux 当前选定的工作目录为准，通过原生 working-directory API 同步；包括 DSH 内部曾切换目录的情况。目录核验或同步失败时不接收新任务，避免在旧项目执行。
- 首次进程在提交第一条消息前退出时，重试可以用原先派生的 ID 启动会话。Botmux 需要本地标记证明从未尝试提交，并要求 SDK 明确返回该 ID 不存在。已有记录缺失、损坏或被占用，以及 SDK 不支持恢复时，启动会明确失败。旧版随机 ID 未保存的会话请保留原生记录并新建 Topic。
- 想用全屏 TUI 而不是 runner：保持 `cliId: "dsh"`，设 `dshRuntime: "tui"`（Dashboard 里也能切）。这时启动的是 `dsh-tui` 命令，模型由 TUI 自己的配置和 `/model` 决定，TUI 自身状态在 `~/.dsh-tui`。
- 模型调用 `ask_user_question` 时会弹飞书问答卡片。TUI 模式下优先用飞书作答，卡片表示不了的问题回退到原生 TUI。要关掉这个桥接，设 `BOTMUX_DSH_ASK_BRIDGE=0` 后重启会话。

### DeepSeek Harness Web（dsh-web）

给 Bot 选 **DeepSeek Harness Web**（`cliId: "dsh-web"`）后，BotMux 和浏览器都使用同一个 DSH Web Host。「接管终端」打开该会话的 DSH 原生页面，可以在 Web 里继续输入；飞书回复按 BotMux 提交的轮次归属投递。

在 BotMux daemon 环境设置 `BOTMUX_DSH_WEB_URL` 与 `BOTMUX_DSH_WEB_TOKEN_FILE`。BotMux 通过 DSH 官方 Gateway 提交消息、订阅事件。安装[会话导航插件](https://github.com/deepcoldy/botmux/tree/master/examples/dsh-web)并登录 DSH Web 后，即可通过接管按钮打开原会话。模型、工具和凭据由 DSH Host 提供；Host 须能访问会话工作目录。BotMux worker 文件沙盒与读取隔离不适用于这一运行时。

### Mir CLI 与 MCP Bridge

`botmux setup` 里选 **Mira → Mir CLI（本地 mircli）**，配置会写成 `cliId: "mir"`（另一项「Mira App（Web API）」是 `cliId: "mira"`）。它在本机执行 `mircli -p --lean`，所以跑 daemon 的同一系统用户要先完成 Mir CLI 的登录和初始化。DevBox、macOS、其它 Linux 规则一样：

- botmux 能找到 `mircli`，或用 `cliPathOverride` 指向它的绝对路径。
- `~/.mira/config.json` 里已有 `device_id`（通常由 `mircli mcp --device-id <id>` 或 Mir CLI 初始化流程写入）。
- `miramcp` 装在 Mir CLI 的标准位置（如 `~/.local/bin/miramcp`），或用 `MIRAMCP_BIN` 指过去。

会话收到消息、调用 `mircli` 之前，botmux 会尽量先拉起 MCP Bridge：

```bash
miramcp run --device-id <device_id>
```

已经在跑（看 `~/.mira/miramcp/miramcp.pid` 和本机 `9801` 端口）就不会重复启动。查看状态：

```bash
mircli mcp status
```

不想自动拉起，二选一：在 `~/.mira/config.json` 里写

```json
{"auto_start_bridge": false}
```

或只对 botmux 进程关闭：

```bash
MIRCLI_AUTO_START_MIRAMCP=0 botmux start
```

### AtomCode

先用运行 BotMux daemon 的同一账号安装并登录本地 `atomcode`（例如 `atomcode login` 或在 `~/.atomcode/config.toml` 配置模型），再在 Setup 选择 AtomCode（序号 `37`）或设置 `cliId: "atomcode"`。

- **协议与会话续期**：BotMux 通过常驻 `atomcode-runner` 驱动原生 `atomcode --no-telemetry acp`，首轮 `session/new` 后保存原生会话 ID，后续轮次自动 `session/resume`；本地终端恢复使用 `atomcode resume <id>`。
- **模型与思考强度**：自动从 `~/.atomcode/config.toml`（或 `ATOMCODE_HOME/config.toml`）探测 `[models.*]` / `[providers.*]` 逻辑模型；思考强度支持 ACP 的 `high` / `max`（留空则沿用 AtomCode 默认）。
- **权限审批与表单提问**：关闭自动放行（`disableCliBypass: true`）时，工具审批（`session/request_permission`）与结构化提问（`elicitation/create`）自动桥接至飞书交互卡片；真人等待期间单轮总预算暂停计时。
- **卡片压缩与工作流**：支持飞书卡片 `/compact` 上下文压缩按钮，并已接入 `workflows/v3` 节点执行。

### CodeBuddy Code {#codebuddy}

先用运行 BotMux daemon 的同一账号安装 CodeBuddy Code（`npm i -g @tencent-ai/codebuddy-code`），在终端里运行一次 `codebuddy` 完成登录（或按 CodeBuddy 文档给 daemon 环境配置 `CODEBUDDY_API_KEY`），再在 Setup 选择 CodeBuddy（序号 `38`）或设置 `cliId: "codebuddy"`。飞书里也可以用 `/cli codebuddy` 或 `/cli cbc` 给还没启动的会话切换。已验证 CodeBuddy Code 2.188.0 的 PTY 和 tmux 会话。

- **会话与恢复**：新会话用 `--session-id` 把 CodeBuddy 的会话 ID 固定成 botmux 会话 ID，恢复时用 `--resume` 精确恢复同一条会话；本地终端恢复命令是 `codebuddy --resume <id>`。会话记录在 `~/.codebuddy/projects/` 下（设置了 `CODEBUDDY_CONFIG_DIR` 时在该目录下）。
- **启动参数**：默认带 `--dangerously-skip-permissions` 免审批；`disableCliBypass: true` 时改为保留审批，只预先放行 `botmux send`。botmux 还会通过进程级 `--settings` 信任当前工作目录（跳过「是否信任此目录」对话框，不改你的用户设置）、关闭输入框里的「下一句建议」，并打开回合耗时记录（`showTurnDuration`，botmux 靠它判断回合结束）。
- **模型与思考强度**：`model` 填 `codebuddy --help` 里列出的模型 ID，或 `default-model` / `deep-model` 等档位别名；`reasoningEffort` 支持 `low` / `medium` / `high` / `xhigh` / `max`。
- **回复与打断**：botmux 读取 CodeBuddy 的会话记录取最终回答。默认仍由模型执行 `botmux send` 回复，忘记发送时用会话记录里的最终回答补发；也支持「自动转发最终回复」（`replyDelivery: "transcript"`），企业微信、HTTP 接口这类没有飞书通道的会话同样从会话记录取回答。卡片上的停止按钮发送 Esc 打断当前回合（CodeBuddy 里 Ctrl+C 不会中断回合）。CLI 忙碌时收到的新消息由 botmux 排队，等当前回合结束再写入。
- **Skill 与文件沙盒**：botmux 内置 skill 可按 `skillInjection` 装进 `~/.codebuddy/skills`；开启文件沙盒时会把整个 CodeBuddy 数据目录绑定到宿主，登录态和会话记录都能保留。

### NCA

先用运行 BotMux daemon 的同一账号安装和配置本地 `nca`，并确认它能正常回复，再在 Setup 选择 NCA 或设置 `cliId: "nca"`。已验证 NCA 3.0.20 的 PTY 和 tmux 会话。

`model` 可填 NCA 原生 `/model` 可用的模型 ID。自定义会话目录时，将 `NCA_DATA_HOME` 配到 BotMux daemon 的环境，或在 `CLI_EXTRA_ARGS` 中传绝对路径 `--home /path/to/harness`。目录语义与原生 NCA 一致：`NCA_DATA_HOME=X` 使用 `X/harness`，而 `--home X` 直接使用 `X`。文件沙盒会把原生用户数据根（默认 `~/.nca`，或 `NCA_DATA_HOME` 指定目录）以及额外的 `--home` harness 目录绑定到宿主，保证登录态和历史持久化，且桥接能读取会话记录。BotMux 会匹配它发送的消息和 NCA 会话记录。在可操作终端执行 `/new` 后，从飞书发一条消息来绑定新线程，再关闭或恢复该会话。

### Doubao CLI

`cliId: "doubao"` 桥接本机 Doubao CLI 的交互界面。先在同一系统用户下装好并登录：

```bash
npm install -g '@bytedance/doubao-cli' --registry=https://registry.npmjs.org
doubao          # 完成登录，看到输入框后 /exit
botmux setup    # CLI 选 Doubao，再选项目目录
```

`model` 可省略；要指定时填原生 `/model` 里显示的名字。Web 终端里按 **Esc** 可打断当前回合。botmux 默认以 `--permission-mode always_allow` 启动，只给可信用户和项目用。内网安装、限制说明见 [Doubao 使用指南](https://github.com/deepcoldy/botmux/blob/master/docs/doubao.md)。

### Codex App 原生提问

`codex-app` 会话（以及开启了 app-server RPC 的 `codex` 会话）里，模型调用原生 `request_user_input` 时，botmux 会把问题转成飞书问答卡片。你在卡片上选，或在会话里直接文字回复，答案会回到**同一个原生轮次**，不用再发一轮提示。TRAE RPC 也走同一套桥接。

![Codex 原生提问卡片示意](/img/codex-native-user-input-preview.png)

（卡片由真实卡片 JSON 本地渲染，仅作示意。）

**作答规则：**

- 一次请求里的多个问题放在同一张卡里，选项说明随题显示；推荐选项不会自动当答案，要你主动提交。
- 含纯文本题时，整批问题通过会话里的文字回复一次作答。
- 选择题至少要有两个选项；密码类秘密输入题和格式不对的问题会直接失败，不做部分回答。不要在聊天里输入密码等秘密。
- 谁能答沿用现有 Ask 的会话路由和答复权限。

**等待与取消：**

- 最多等一小时。发卡失败、超时、卡片失效或问题表示不了时，会中断原轮次，避免 Agent 拿空答案继续跑。
- 原轮次结束、进程退出或会话关闭后取消等待，迟到的答复不再回传。
- daemon 重启后，这类请求不会自动重试或恢复。

**异步提问（`request_user_input_async`，`codex-app` 与 Codex TUI）：**

- 模型提问后可以继续做别的事；原轮次正常结束后，卡片仍可作答。答案保留原调用 ID 和题号。
- 开启 `codexAppCleanInput`、原轮仍在执行、且支持定向输入时，原提问对象的答复会直接并入原轮；否则在同一线程开新一轮。迟到答案不会并入别的任务。
- Codex TUI 从 rollout 识别异步问题，答复以原生 `<send_user_message_question_reply>` 信封开新一轮投递；不参与 `codexAppCleanInput` 的并入逻辑。
- 卡片显示「已结束」表示问答已收集完，不代表模型已经读到答案。
- 答复权限：真人发起的轮次，注册时锁定唯一答复人；定时 / 自治轮次允许有发言权限（canTalk）的成员代答，定时任务创建者仍需操作权限（canOperate），静默定时任务不弹卡；文档评论轮次只有原评论人能在私信里答。
- 多张待答卡同时存在时，文字答案要**引用目标卡片**；没引用的消息按普通输入处理，并提示你消歧。
- 待答卡不跨 daemon / runner 重启恢复，也不补发历史提问。

**不走这套桥接的场景**：Workflow 子任务（用 `humanGate` / decision 节点）、没有飞书通道的 API-only 会话、普通终端粘贴模式、App 历史查看服务。原生工具能不能用，最终取决于 Codex 的版本和运行模式。

自测方法：在普通 Codex App 会话里让模型用 `request_user_input` 问一道选择题，确认飞书收到卡片，提交后同一轮继续，并能复述你选的答案。

### Codex App 运行中插话 {#codex-app-steer}

只对 `cliId: "codex-app"` 会话有效，默认可用、飞书侧不用配置：Codex App 正在跑一轮时，你在话题里再发一条消息，它会直接注入**当前这一轮**（Codex 的 turn/steer），而不是排队等这轮做完。插入成功时 Bot 会回一句「收到，引导成功」。适合中途补一句「顺便处理 X」或「别做那个了，改成 Y」。

- 只对真人直接发的消息生效。其它 Bot 发来的消息默认排队，等这一轮结束再输入（其它 CLI 也是这样）；要插话得把 `@steer` 写在正文的第一个语义行（可以跟在 @ 收件人后面，同一行或下一行都行）。
- 插不进去时（比如这一轮刚好在收尾）按普通消息排队，消息不会丢。
- 通过 HTTP API 触发的任务要在 `options` 里显式传 `steer: true`，而且第一轮就要带，见 [API 任务触发](/api-task-trigger)。

### Claude Code 忙闲判定（OSC 7501） {#claude-osc-7501}

自动生效，不用配置。Claude Code 适配器支持 OSC 7501 程序状态协议：CLI 一旦报来第一条合法的状态，「工作中 / 空闲」就以它为准，不再只靠猜终端屏幕内容，卡片状态和「本轮已结束」的判断更准。还没收到状态时仍按屏幕内容判断。Pi、Kimi 适配器也用同一套协议。

## 添加新适配器（贡献者）

1. 在 `src/adapters/cli/` 下新建文件，实现 `CliAdapter` 接口。
2. 在 `src/adapters/cli/types.ts` 的 `CliId` 联合类型里加新 ID。
3. 在 `src/adapters/cli/registry.ts` 加 import、switch case 和 export。
4. 在 `src/adapters/cli/display-names.ts` 的 `CLI_DISPLAY_NAMES` 加显示名（卡片、setup、Dashboard 共用，漏加会编译失败）。
5. 在 `src/setup/bot-config-editor.ts` 的 `CLI_ID_CHOICES` 加序号，**一律追加到末尾**：序号是脚本化 setup 的稳定接口，插队会让老脚本静默选错 CLI。setup 菜单和 Dashboard 下拉会自动跟上。
6. 更新 `README.md` 和 `README.en.md` 的 CLI 列表。

要支持文件沙盒，还要核对 CLI 的状态目录是否正确声明，详见 [`src/adapters/cli/CLAUDE.md`](https://github.com/deepcoldy/botmux/blob/master/src/adapters/cli/CLAUDE.md) 和 [CONTRIBUTING.md](https://github.com/deepcoldy/botmux/blob/master/CONTRIBUTING.md)。

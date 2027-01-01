# bots.json Configuration

`~/.botmux/bots.json` is the bot configuration file. It is an array, and each entry is one bot. Each bot runs in its own daemon process.

`larkAppId` and `larkAppSecret` are all you need to get started. Every other field is optional; add them as you need them.

## How to change the config

All three ways edit the same `bots.json`. Use whichever is handy:

| Way | Good for | Takes effect |
|------|------|------|
| Dashboard "Bot Config" page | Day-to-day changes (recommended) | Most settings apply on save; a few (CLI, environment variables) apply to new sessions |
| Send `/botconfig set <field> <value>` in Feishu | Changing one thing from a chat | Same as above; `/botconfig help` lists the fields you can change, `/botconfig get` shows current values |
| Edit the file by hand | Bulk edits, advanced fields | Run `botmux restart` afterwards |

To create your first bot, run `botmux setup`. It walks you through it and writes this file for you.

> File location: the path in the `BOTS_CONFIG` environment variable if set, otherwise `~/.botmux/bots.json`.

This page covers per-bot settings only. Machine-wide switches such as auto-update, idle cleanup and the global layer of session environment variables live in `~/.botmux/config.json`; see [Global settings](/en/global-settings).

![Dashboard "Bot Config" page with five tabs: Common / Sessions / Permissions & Security / Message Cards / Advanced](/img/codex-compatible-runtime-dashboard.png)

## Examples

Minimal config:

```json
[
  { "larkAppId": "cli_xxx", "larkAppSecret": "xxx" }
]
```

Two bots, one on Claude Code and one on Codex:

```json
[
  {
    "larkAppId": "cli_xxx_bot1",
    "larkAppSecret": "secret_1",
    "name": "claude-main",
    "cliId": "claude-code",
    "model": "sonnet",
    "lang": "zh",
    "workingDir": "~/projects",
    "allowedUsers": ["alice@company.com"],
    "allowedChatGroups": ["oc_xxx_team"],
    "p2pOpen": true,
    "oncallChats": [{ "chatId": "oc_xxx_oncall", "workingDir": "~/projects/foo" }]
  },
  {
    "larkAppId": "cli_xxx_bot2",
    "larkAppSecret": "secret_2",
    "cliId": "codex",
    "model": "gpt-5-codex",
    "workingDir": "~/work",
    "autoStartOnNewTopic": true
  }
]
```

## Want to do X → which field

| What you want | Field |
|------|------|
| Switch CLI / model | `cliId`, `model`, `reasoningEffort` |
| Run a bot on GLM or a third-party model provider | `env` (see [GLM / third-party providers](#glm-provider)) |
| Open new topics straight in one directory, no repo picker card | `defaultWorkingDir` |
| Choose who the admins are | `allowedUsers` |
| Let everyone in a group talk to the bot | `allowedChatGroups` or `oncallChats` |
| Let anyone DM the bot | `p2pOpen` |
| Block someone | `blockedUsers` |
| Limit which files the agent can read and write | `sandbox` (see [File sandbox](/en/sandbox)) |
| The live card is too noisy | `disableStreamingCard`, `hiddenStreamingCardButtons` |
| Keep host paths and local addresses out of replies for a bot others use | `hideLocalAddresses` (see [Hide development host addresses](#hide-local-addresses)) |
| Let the model choose plain text, rich text or a card | `adaptiveReplies: true` |
| One card per turn for both progress and answer | `replyCardMode: "unified"` |
| Start working without being @-mentioned | `autoStartOnNewTopic`, `autoStartOnGroupJoin` |
| DM the owner a welcome message when the bot first comes online | `welcomeMessage` (see [Welcome message](#welcome-message)) |
| Watch an alert group and handle every alert | Group message listener (see [Group message listener](#message-listener)) |
| Continue on another CLI / model when quota runs out | `quotaFallbackChain` |
| Hand off to another bot when quota runs out | `quotaFallbackBot` |
| Stop botmux from adding anything to the prompt | `promptInjection: "none"` |
| Control how much memory sessions use | `maxLiveWorkers`, `idleSuspendMinutes` |
| Track spend and get budget alerts | `pricing`, `budget` (see [Spend and budget](#budget)) |
| Remind the owner when a session keeps waiting on a person | `sessionOwnerReminder` (see [Waiting and no-progress reminders](#reminders)) |
| Use international Lark | `brand: "lark"` |
| Route only this Bot through a custom OpenAPI gateway | `openApiBaseUrl` |
| Temporarily disable a Bot while preserving its array slot | `disabled: true` (see [Disabling one Bot](#disabling-one-bot)) |

## Required

| Field | Description |
|------|------|
| `larkAppId` | Feishu app App ID |
| `larkAppSecret` | Feishu app App Secret |

The optional `brand` says which platform the app belongs to: `feishu` (default, Feishu in China) or `lark` (international Lark). API hosts and authorization links follow it. `botmux setup` detects it and writes it for you. A bot is bound to one tenant; to switch platforms, set up another bot.

The optional `openApiBaseUrl` overrides OpenAPI and WS handshake origins for this Bot only, for example `"openApiBaseUrl": "https://open-api.example.com"`. It takes precedence over brand environment variables, user global settings, and platform defaults without affecting other Bots or the official console host. Use `/botconfig set openApiBaseUrl https://open-api.example.com` to set it and `/botconfig unset openApiBaseUrl` to clear it. Saving hot-switches Client/WSClient immediately without restarting or interrupting sessions; manual `bots.json` edits are picked up by the daemon's 30-second reconciliation. See [Global settings](/en/global-settings#custom-openapi-base-urls) for full precedence and URL validation.

## Disabling one Bot

Add `"disabled": true` to the entry and run `botmux restart`. The supervisor's start, restart and watchdog paths will not launch that Bot, and `botmux start-bot` cannot override the flag. Remove the field or set it to `false`, then restart to enable it again.

Disabling affects process launch only: the entry and its credentials stay in place. It keeps its original array index, so later Bots keep the same `BOTMUX_BOT_INDEX`, default process name (`botmux-<index>`) and log filenames. A disabled row with stale credentials or a removed CLI also does not block startup preflight for the other Bots.

This is different from `apiOnly`: `apiOnly: true` still starts a core-only daemon and serves its HTTP control API, but does not connect to Feishu; `disabled: true` starts no Bot daemon at all.

## CLI and model

| Field | Description |
|------|------|
| `name` | Process name suffix: `claude-main` gives the process `botmux-claude-main`. Defaults to `botmux-<index>` |
| `displayName` | Nickname shown in the Dashboard. Display only; it does not rename the app in Feishu |
| `cliId` | Which CLI to run. Defaults to `claude-code`. See [Multi-CLI adapters](/en/adapters) for the options. `gemini` has been removed: a bot still set to `"gemini"` refuses to start and tells you to switch to `"antigravity"` |
| `model` | Model passed to the CLI at launch (e.g. `claude --model opus`); empty means the CLI's own default. Several bots on the same CLI can run different models. It is read every time a session starts or resumes, so after a change, existing sessions without a per-group model pick up the new model on their next resume |
| `customModels` | Up to 50 extra model IDs for the Feishu pickers in `/models`, `/models default`, `/botconfig`, and the reply-card model menu. For example, `["gateway/model-v2:1"]`. IDs are case-sensitive, start with an ASCII letter or digit, support `.`, `_`, `:`, `/`, and `-`, and are limited to 64 characters. List models your CLI or gateway accepts |
| `customModelsOnly` | Set to `true` to offer only `customModels` in these Feishu pickers for the bot's configured runtime. An empty list offers no named models. The default is to add `customModels` to the runtime catalog. Your CLI or gateway still validates which models it can run |
| `reasoningEffort` | Default reasoning effort for new sessions: `low` / `medium` / `high` / `xhigh` / `max` / `ultra`. Supported CLIs: Claude Code, Codex, Codex App, TraeX, Grok, Kimi, ZCode, Doubao, CodeBuddy Code, `remote-runner`. Checked against the CLI and model; unsupported combinations are ignored. For example, Kimi only applies with model `kimi-code/k3` or `kimi-code/k3-256k`, and only has `low` / `high` / `max`; Claude's Haiku models take no reasoning effort |
| `groupDefaultModels` | Per-group default model for new topics; Codex and Claude Code for now. See [Per-group default model](#group-default-models) below |
| `serviceTier` | Codex only: speed tier for new sessions, `default` / `priority` / `ultrafast`. Empty keeps Codex's own setting |
| `codexProfile` | Codex only: Codex config profile name; the Dashboard can scan and list them |
| `modelBackendVariant` | TraeX only: backend variant `standard` / `max`. Empty keeps the TraeX global setting |
| `nativeSubagentRuntime` | TraeX only: model and reasoning effort for TraeX's native subagents. See below |
| `wrapperCli` | Launch prefix, e.g. `"aiden x claude"`. botmux builds the launch command as `<wrapperCli> <CLI args>`, which suits enterprise gateways, ccr and similar launchers. See [Multi-CLI adapters](/en/adapters) |
| `cliRuntime` | Describes a Codex-compatible distribution. See [Codex-compatible distributions](#codex-runtime) below |
| `cliPathOverride` | Legacy CLI executable override, still supported. Use `cliRuntime` for new Codex-compatible distributions |
| `cliConfigDir` | Claude Code only: launch with `CLAUDE_CONFIG_DIR=<dir>`, so settings, login and transcripts all come from that directory. New sessions only |
| `disableCliBypass` | `true` stops botmux from adding approval-bypass flags such as `--yolo` and `--dangerously-*` |
| `promptCache` | Claude Code only: prompt-cache lifetime and idle keep-alive, e.g. `{"ttl":"1h","keepalive":{"enabled":true}}`. Fields you leave out follow the global setting; off by default |
| `claudeCode` | Claude Code only: opt-in MCP isolation, e.g. `{"isolation":{"strictMcpConfig":true,"allowedMcpServers":["my-server"]}}`. Strict mode passes `--strict-mcp-config` with an `--mcp-config` allowlist built from the named servers plus the botmux gateway server. Named servers must be defined in the top-level user-scope `mcpServers` of the CLI config file (`~/.claude.json`, or `<cliConfigDir>/.claude.json`); project/local-scoped servers (the default `claude mcp add` scope) are not read and fail the spawn. Off by default |
| `providerRecovery` | Claude Code only: continue automatically after a transient model-service failure, e.g. `{"enabled":true,"maxWaitMinutes":30}`. Fields you leave out follow the global setting; off by default. See [Global settings: auto-continue after provider failures](/global-settings#provider-recovery) |
| `skillInjection` | How botmux's built-in skills reach the CLI: `prompt` (per session), `global` (installed into the CLI's global skills dir), or `off`. If unset, it follows the global setting, which defaults to `prompt`. See [Skills](/en/skill-cli) |
| `customPassthroughCommands` | Extra slash commands passed through to the CLI, e.g. `["/export"]`. Entries that would clash with botmux's own commands are dropped. `/list-slash-command` shows the full list. See [Slash commands](/en/slash-commands) |
| `disabledPassthroughCommands` | Per-bot list of passthrough slash commands to disable, e.g. `["/usage", "/diff"]`. Matching commands are blocked in Lark with a notice instead of reaching the CLI; overrides `customPassthroughCommands` on conflict (deny-wins); daemon commands cannot be disabled. See [Slash commands](/en/slash-commands) |
| `bareRenamePassthrough` | Off by default. When `true`, a `/rename` without a title goes to the CLI as is, and the CLI names the session from the conversation (Claude Code only for now, adopted sessions included). See [Slash commands](/en/slash-commands#rename-cli) |
| `startupCommands` | Commands sent to the CLI after it starts and before the first message, e.g. `["/effort ultracode"]`. Re-sent on every fresh start and resume |
| `quotaFallbackChain` | When CLI quota runs out, the same bot moves the session to the next CLI / model and continues. Off by default. See [Quota CLI / model switch](#quota-fallback-chain) below |
| `quotaFallbackBot` | Hand the session to another bot when CLI quota runs out. Off by default. See [Quota handoff](#quota-fallback) below |
| `codexCapacityRecovery` | Codex / Codex App only: automatically continue after an explicit model-capacity error. Off by default; at most two recovery inputs per task. Ordinary rate limits and exhausted quota don't count |
| `codexTransientRecovery` | Codex / Codex App only: automatically continue after a model-gateway/upstream 5xx (such as 503) or a dropped connection, after 15/30/60/120/240 seconds — at most five times. Off by default; at most five recovery inputs per task. Authentication, invalid-request, rate-limit and exhausted-quota errors don't count |
| `codexListenerTransientRecovery` | Bot-sent automatic listener messages on Codex CLI only: continue after a model-gateway/upstream 5xx (including a native terminal with only `internal_server_error`) or a dropped connection, preserving the original message's app, chat and sender-bot identity, after 15/30/60/120/240 seconds — at most five times. Off by default; ordinary inputs, Codex App and scheduled tasks gain no recovery from this switch. Authentication, invalid-request, rate-limit and exhausted-quota errors don't count |
| `suppressDeliveredFinalFailureNotice` | Experimental, off by default. Once a turn's final answer has been delivered, a later model-service error no longer posts a "model connection failed" notice |
| `turnTimeoutMs` | dsh / MiniMax only: per-turn time limit (ms, positive integer). Unset by default, meaning no limit. dsh: an idle watchdog that ends the turn after this long with no new events, plus a hard cap of 4x this value; MiniMax: total execution time for the turn, not reset by model output or tool progress, and time spent waiting for a human doesn't count. Other CLIs ignore it |
| `codexRpcInput` | Experimental, Codex / TraeX only: send input over app-server JSON-RPC instead of typing into the terminal. `true` on, `false` off; if unset it follows the Dashboard global switch. `/stop` (use `/close` instead) and `/fast` are not supported in this mode. Can't be combined with `existingAppServer` |
| `codexAppCleanInput` | Experimental, Codex App only: the user message shown in Codex App contains only what the user wrote. See below |
| `codexBrowser` | Experimental, Codex App only: lets sessions drive Chrome / Edge through the locally installed Codex browser plugin. See below |

### Per-group default model for new topics {#group-default-models}

`groupDefaultModels` lets one bot default to different models in different groups:

```json
{
  "groupDefaultModels": {
    "oc_team": { "codex": { "model": "your-codex-model", "reasoningEffort": "high" } }
  }
}
```

The easier route is Dashboard "Group Management → New topic default model", per bot. No restart needed after saving.

- A new topic records the group model at creation time. Later changes to the group setting only affect new topics; existing topics keep their model across restarts and resumes.
- Each CLI is recorded separately, so a topic that switches CLI won't pass a Claude model name to Codex.
- Priority: model given explicitly at trigger time > the group model recorded by the topic > the bot model for the same CLI > the CLI's own default.
- DMs, group-wide shared sessions in regular groups, and adopted external sessions don't use this setting.

### TraeX native subagents (`nativeSubagentRuntime`)

This only affects new subagents created by TraeX's native `spawn_agent`, not the parent agent. `model` and `reasoningEffort` are each optional:

- Leave one out: the value from the subagent request is passed through.
- Set it to `{ "mode": "custom", "value": "..." }`: always use that value.
- Leaving both out: delete the whole field. `inherit` is not a valid mode.

Switching to another CLI removes this field automatically.

### Quota CLI / model switch {#quota-fallback-chain}

With `quotaFallbackChain`, when a session hits a quota limit the same bot moves it, in place, to the next CLI and model and continues the interrupted request. The chain starts from the bot's own `cliId` and `model` and walks `steps` in order.

```json
{
  "cliId": "claude-code",
  "model": "claude-opus-5-5",
  "quotaFallbackChain": {
    "enabled": true,
    "kinds": ["usage", "rate"],
    "steps": [
      { "cliId": "traex", "model": "GPT-6.1-Sol" },
      { "cliId": "traex", "model": "DeepSeek-V4.1-Flash" }
    ]
  }
}
```

| Field | Description |
|------|------|
| `enabled` | Only `true` turns it on |
| `kinds` | `usage` (usage cap) and/or `rate` (rate limit); both if omitted. Claude Code quota exhaustion is only recognized as `rate`, so with `usage` alone Claude never switches. The optional `refusal` (API safety refusal) is off by default and must be listed explicitly; see below |
| `steps` | Ordered switch steps, each with a `cliId`; omit `model` to use that CLI's default model. A step that stays on the same CLI must name a model |
| `notice` | Only decides where two progress notices go: the "retrying" notice while a rate limit without a reset time is retried on the same CLI, and "switched". `thread` (default; omitted or `null`) posts in the current topic; `owner-dm` only DMs the bot owner (see `ownerOpenId`) and posts nothing in the topic, starting the DM with the session title (or the first 8 characters of the session ID when it has none); `owner-dm` reuses the topic only when the session's immutable first-sender record proves the 1:1 peer is the owner (an ordinary owner DM); sessions that cannot prove the peer (for example a scheduled task targeting another user's p2p chat) fail closed by DMing the owner instead of posting to that chat; `off` only logs. Without a bot owner nothing is sent and only a log line is written. An unknown value logs a warning and falls back to `thread`, and the chain stays on; the dashboard refuses to save one. The failed-switch resend notice, the quota notice and the backup-bot handoff are unaffected and still go to the topic. Note: with `owner-dm` / `off`, the group sees no feedback during the few minutes of same-CLI retries |

Good to know:

- A rate limit without a reset time (e.g. a bare 429) is first retried on the same CLI 5 times, with the delay doubling from 30 seconds; a limit with a reset time or a quota error code switches at once.
- A model change on the same CLI resumes the native conversation. A CLI change starts a new native conversation whose first message is a handoff: read the previous CLI's session file, then the topic with `botmux history`, check the working directory, and continue the interrupted request from where it stopped.
- The continued request runs as its original sender and replies in the original topic; once the switch is done a notice is sent as set by `notice` (in the topic by default). When the switch cannot start (for example a newer message is already waiting, or the original sender is unknown), the usual owner notice and backup-bot handoff happen instead.
- A different CLI starts with its own local sign-in and without this bot's `env`. The chain cannot return to a CLI it has left.
- A session only moves forward and never switches back; it stays on its step across daemon restarts. New sessions start from the bot's own configuration.

**Switch the model on an API safety refusal (`refusal`, off by default)**

On an API safety refusal Claude Code first falls back between its own models; when that is refused too and the turn ends on the refusal error, the session stops there. With `refusal` in `kinds`, that turn moves on to the next step's model instead:

```json
"quotaFallbackChain": {
  "enabled": true,
  "kinds": ["usage", "rate", "refusal"],
  "steps": [{ "cliId": "claude-code", "model": "<another model on the same endpoint>" }]
}
```

- Only the turn's final result counts: the refusal error record Claude Code writes to its transcript (an API error with `stop_reason` `refusal`). A turn that fell back mid-way and then answered does not switch; a model declining in an ordinary reply does not switch; a gateway that rewrites the refusal into a plain error, leaving no such structured record, does not switch either.
- Only the model changes, on the same CLI: when the next step is another CLI, nothing switches and the original error stays. Resuming the native conversation and continuing the interrupted request work as for a quota switch, and the topic notice says the switch from one model to the other was caused by a safety refusal.
- When the switch takes over, the refused turn posts no failure card; the topic shows the switch notice and the continued answer. Only turns in a Lark topic switch: turns from HTTP calls, async triggers or duty runs do not, and their callers get the failure as usual.
- When the switch does not go ahead (for example a newer message is already waiting, or the original sender is unknown), the turn fails as usual, exactly as without `refusal`; when a newer message arrives after the old CLI has already exited, the topic says this turn was not continued so it can be resent.
- The notice of a successful refusal switch follows `notice` like a quota switch; a failed switch, or a turn not continued because a newer message arrived mid-switch, asks for a resend and stays in the topic whatever `notice` says.
- At most one refusal switch per turn: if the new model refuses this turn too, or resuming fails (for example the endpoint does not accept the earlier conversation), the error stays with the user with the usual failure notice (the owner is mentioned when the resume cannot start); the chain is not walked any further.
- **Once on, the whole conversation is sent to the service behind the next model** (for example another model behind the `ANTHROPIC_BASE_URL` gateway). Use it where false refusals are common and that is acceptable.

### Quota handoff {#quota-fallback}

With `quotaFallbackBot`, when the current CLI is confirmed to be out of quota, the daemon really `@`-mentions a backup bot in the original session so it can take over. It doesn't call the exhausted model again and leaves the existing quota notice card alone.

![Quota handoff settings under Dashboard "Bot Config → Advanced"](/img/quota-fallback-dashboard.png)

```json
{
  "quotaFallbackBot": {
    "enabled": true,
    "targetAppId": "cli_xxx_backup",
    "kinds": ["usage", "rate"],
    "message": "The primary bot is out of quota. Please take over this session and continue from the context."
  }
}
```

| Field | Description |
|------|------|
| `enabled` | Only `true` turns it on |
| `targetAppId` | The backup bot's Feishu App ID (starts with `cli_`). Don't use `ou_xxx`: an open_id is only valid for the app that issued it |
| `kinds` | `usage` (usage cap) and/or `rate` (rate limit); both if omitted |
| `message` | What to say when handing off; a default is used if omitted. Up to 1000 characters, no `<at>` tags |

Good to know:

- The backup bot must be configured on this machine and actually be in the group right now. Bots on other machines, the bot itself, and bots not in the group are skipped.
- Group sessions hand off in the original group, topic sessions in the original topic. The backup bot reads the history itself.
- One handoff per source bot and quota type every 5 minutes. A daemon restart doesn't replay old handoffs.
- Saving checks the handoff chain and rejects handing off to itself or loops like `A → B → C → A`. If a hand edit introduces a loop, `botmux start/restart` skips the bots in the loop and starts the rest; the Dashboard flags them and lets you fix them under "Advanced → Quota-limit handoff".

![The Dashboard flags bots skipped because of a handoff loop and opens the fix directly](/img/quota-fallback-cycle-recovery-dashboard.png)

### Codex-compatible distributions {#codex-runtime}

Some CLIs are independent distributions of Codex: same flags, interaction, session resume and login, but a different binary and release line. They don't need a new `cliId`. Keep `cliId: "codex"` and describe the distribution with `cliRuntime`:

```json
{
  "cliId": "codex",
  "cliPathOverride": "vendor-codex",
  "cliRuntime": {
    "id": "vendor-codex",
    "displayName": "Vendor Codex",
    "executable": "vendor-codex",
    "update": { "provider": "npm", "packageName": "@vendor/codex" }
  }
}
```

The easier way: in Dashboard "Bot Config → Common → Agent config", pick "Custom Compatible", fill it in and save (that's the screenshot at the top of this page).

| Field | Description |
|------|------|
| `id` | Stable identity: letters, digits, `.`, `_`, `-`, up to 64 characters. Renaming it counts as switching distributions |
| `executable` | An executable name or path, not a shell command; don't put arguments in it. The Dashboard runs `--version` on save, and the output must contain an `X.Y.Z` version |
| `displayName` | Name shown on cards, status and the Dashboard; defaults to `id` |
| `update.provider` | `auto`: only trusts an npm package that maps exactly to this binary, otherwise marks it "unmanaged" and never compares against official Codex versions; `self`: uses the version info the CLI reports; `npm`: requires `packageName`; `none`: no update checks |

Notes:

- `cliRuntime` only supports `cliId: "codex"` for now and can't be combined with `wrapperCli`.
- When writing it by hand, also set a `cliPathOverride` identical to `executable` (as above). It lets an older botmux downgrade safely; missing or different values fail validation. The Dashboard writes it for you.
- Old configs with only `cliPathOverride` keep working. The Dashboard shows them as read-only compatibility mode and can migrate them to "Custom Compatible".
- Each session remembers the distribution it started with. Changing only the model affects new sessions; switching CLI, distribution or wrapper closes active sessions still on the old launch identity, so they never resume on the wrong binary.

### GLM / third-party providers {#glm-provider}

To run one bot on GLM Coding Plan (or another Anthropic-compatible provider) while another stays on official Claude, give the first one an `env`:

```json
{
  "cliId": "claude-code",
  "env": {
    "ANTHROPIC_BASE_URL": "https://api.z.ai/api/anthropic",
    "ANTHROPIC_AUTH_TOKEN": "your GLM Coding Plan key"
  }
}
```

- For the GLM China site use `https://open.bigmodel.cn/api/anthropic`.
- For OpenAI-protocol CLIs such as Codex, set `OPENAI_BASE_URL` / `OPENAI_API_KEY` instead.
- Each bot's `env` only goes into its own sessions and never leaks to other bots.
- Values are stored in plain text in `bots.json` and the process environment; this is not a secret vault. Config queries in Feishu are masked, the Dashboard masks by default, and only the local owner can reveal the raw value.
- Changes apply to new sessions.

For more (global layer, removing a variable, strict inheritance) see [Session environment](#session-env) below.

### Clean Codex App input (experimental)

By default botmux combines context such as the sender and attachment paths with the user's text before sending it to Codex App, so the user message in the App looks cluttered. With `codexAppCleanInput` on, the App shows only what the user wrote, and the context goes through the hidden `additionalContext` instead.

```text
/botconfig set codexAppCleanInput on
/botconfig set codexAppCleanInput off
```

Or in the config:

```json
{ "cliId": "codex-app", "codexAppCleanInput": true }
```

- Only applies to botmux-managed sessions actually running `codex-app`; external sessions taken over with `/adopt` are unaffected.
- Needs Codex CLI `>= 0.135`; older or unrecognized versions fall back to the combined prompt.
- If Codex App explicitly rejects the experimental fields, botmux retries once the old way and turns clean mode off for that run. Network errors, timeouts and the like are not retried, to avoid running a task twice.
- Takes effect from the next message dispatched to Codex. Queued or running messages and existing history are not rewritten.
- This only tidies up what the App shows. It is not privacy scrubbing: the context may still be in the raw session records.

### Codex App browser bridge (experimental)

When botmux runs Codex over the app-server protocol, it doesn't get Codex App's built-in Chrome tool. `codexBrowser` fills that gap: new sessions can drive Chrome / Edge through the locally installed Codex browser plugin. Toggle it in Dashboard "Bot Config → Advanced → Codex App".

```json
{ "cliId": "codex-app", "codexBrowser": true }
```

Full form:

```json
{ "codexBrowser": { "enabled": true, "family": "chrome", "autoApproveOrigins": true } }
```

| Field | Description |
|------|------|
| `family` | `chrome` or `edge` |
| `pluginRoot` | Custom plugin directory (absolute path); when set, only this one is used. Usually not needed; by default the newest complete version is picked from the official plugin cache under `CODEX_HOME` (or `~/.codex`) and the plugin bundled with the Codex / ChatGPT desktop app |
| `autoApproveOrigins` | Stop asking for approval site by site when visiting HTTP/HTTPS sites. Off by default; login credentials, uploads/downloads, browsing history and full devtools access are not covered, and nothing is saved as "always allow" |

Requirements and limits:

- The Codex browser extension must be installed and enabled in Chrome / Edge for the same OS user, and the browser runtime that ships with the Codex desktop app must be installed. If the runtime is in a non-default location, point to it with the `BOTMUX_CODEX_NODE_REPL_PATH` environment variable.
- Actions that need confirmation (site access, upload, download) become Feishu approval cards. Only people who can talk to the bot can choose "Allow for this session / Always allow / Deny". Denial, timeout or an unreachable daemon all count as deny.
- The tool doesn't expose arbitrary JavaScript, raw CDP, cookies, local storage, browsing history or the clipboard. Secure sign-in flows that need a password are never downgraded to an ordinary Feishu card.
- Sessions that are already running must be restarted or resumed to load the new tool.
- Can't be combined with `existingAppServer`, `sandbox` or `readIsolation`; conflicts fail at startup.

## Working directory

| Field | Description |
|------|------|
| `workingDir` | Default working directory; comma-separate several. botmux looks downward from here for git repos (up to 3 levels), never upward |
| `workingDirs` | Array form, e.g. `["~/a", "~/b"]`; takes priority over `workingDir` when set |
| `defaultWorkingDir` | New topics open straight in this directory and skip the repo picker card (unless there's an oncall binding or another bot in the same chat is already working in a directory). You can still switch with `/cd` |
| `defaultWorkingDirAutoWorktree` | Together with `defaultWorkingDir` (must be a git repo): each new session first gets its own worktree based on the remote default branch. Falls back to `defaultWorkingDir` if that fails |
| `botToBotSameDir` | On by default: when the bot is @-mentioned into a topic where another bot is already working, it reuses that directory instead of showing the repo picker. Set `false` to turn off |

Topics using the bot default pick up the current directory the next time the CLI starts. Reconnecting to a running terminal keeps its directory. Choosing a directory with `/cd`, `/repo <directory>`, or the repo picker pins that choice, even if it matches the current default.

Older sessions did not record how their directory was selected. They follow releases only when the old and current paths share the same installation root and bot name and differ only in the revision in `versions/<40 lowercase hex digits>/bots/<bot name>`. This includes older sessions where someone explicitly chose that exact release directory. Other saved paths stay unchanged.

## Sessions and runtime

| Field | Description |
|------|------|
| `backendType` | Session backend: `tmux` (default), `zellij` (≥ 0.44), `herdr`, `zmx`, `hc` (Linux or macOS, explicit opt-in, bring your own herdr-core ≥ 0.1.19), `pty`. If a persistent backend like tmux isn't available on the machine, you get a card asking you to install it; botmux never silently falls back to pty. `pty` is used only when set explicitly, and its sessions don't survive a daemon restart. See [tmux backend](/en/tmux), [ZMX backend](/en/zmx), [hc backend](/en/hc) |
| `herdrIdlePollMaxMs` | `herdr` backend only: the cap (ms) the screen-read interval doubles up to while the pane is unchanged. Default 5000, accepts 500–120000; an invalid value is ignored and the default kept. New output, a new message or a status change returns it to 500 ms at once. Raise it (e.g. 30000) when one machine keeps many sessions live, to cut herdr child processes; the trade-off is that output an idle session produces on its own can reach the chat up to that much later. Adopted external panes are not affected and stay at 5000. Applies to new sessions |
| `launchShell` | Shell used to launch the CLI, overriding the daemon's `$SHELL`. Use `zsh` / `bash` / `fish` / `sh` or an absolute path. For when the login shell's rc file does something like `exec zsh` and the session never starts (you see `parse error` in the terminal). Once set, put PATH, nvm and so on in that shell's rc file (`~/.config/fish/config.fish` for fish). Applies to new tmux / zellij / zmx / hc sessions |
| `lang` | UI language `zh` / `en`; falls back to the `BOTMUX_LANG` / `LANG` environment variables |
| `p2pMode` | DM mode: `chat` (default, one continuous session), `thread` (each DM message starts its own session), `group` (each DM message gets its own session group). See [Group modes](/en/group) |
| `regularGroupReplyMode` | Default reply shape after @bot in regular groups: `chat-topic` (default: top-level @-mentions share one continuous session, and each native topic opened in the group gets its own session), `chat` (the whole group shares one session, native topics fold into it too), `new-topic` (each @ opens a topic), `shared` (replies go in a topic but share one session). Override per group with `/reply-mode`. See [Slash commands](/en/slash-commands) |
| `regularGroupMentionMode` | When an @ is required: `always` (default), `topic`, `never`, `ambient`. Override per group with `/mention-mode`. See [Mention mode](/en/mention-mode) |
| `maxLiveWorkers` | Max sessions kept live at once, default 30. Beyond that, the least recently used sessions are suspended (background processes exit to free memory; the next message resumes them) |
| `idleSuspendMinutes` | Suspend a session after it has been idle this many minutes. Unset by default, meaning idle sessions never time out |
| `autoCompact` | Compact automatically by context usage while the session is idle, e.g. `{"enabled":true,"threshold":75,"maxTokens":250000,"notify":"all"}`. `threshold` (1–100) is a context percentage and `maxTokens` a token cap; reaching either one compacts, and `maxTokens: 0` or `null` drops a machine-wide cap. `notify`: `all` (default, posts a status card in the topic when a compaction starts) or `none` (compacts without that card, and a compaction that does not finish is only logged); streaming cards are not affected. Unset fields inherit `dashboard.autoCompactEnabled` / `autoCompactThreshold` / `autoCompactMaxTokens` / `autoCompactNotify` in `config.json`; off when neither layer sets it |
| `idleAutoCompact` | Default and notices for idle auto-compact ([`/idlecompact`](/en/slash-commands)), e.g. `{"enabled":true,"minutes":50,"notify":"compacted"}`. `enabled` / `minutes` (1–59, default 55) apply only to sessions that have no setting of their own; a session set with `/idlecompact on\|off\|minutes` or the card button (an explicit off included) keeps its own. `notify` applies to all of this bot's sessions: `all` (default, every notice), `compacted` (no "skipped, context too small" notice; completed compacts and failures still posted), `none` (nothing posted, log only). Unset fields inherit the [global setting](/en/global-settings#idle-auto-compact); with neither layer set it behaves as before: off by default, every notice posted |
| `env` | Environment variables for this bot's sessions, `{ "KEY": "value" }`. See [GLM / third-party providers](#glm-provider) above and [Session environment](#session-env) below |
| `envUnset` | Inherited variable names to remove from this bot's sessions, e.g. `["HTTPS_PROXY"]`. `PATH` / `HOME` and botmux-reserved variables can't be removed |
| `envPolicy` | Process environment inheritance. Inherits the host environment by default; `strict` keeps only a baseline plus the names you list. See [Strict process environment](#strict-env) below |
| `sessionOwnerReminder` | When a topic session stays in a "waiting on a person" state, periodically @-mention the session owner in the topic. Off by default. See below |
| `noProgressNotify` | Post a reminder in Feishu when a turn shows no confirmed progress for a long time. On by default for Codex App (90 seconds); Codex CLI must opt in. See below |

### Waiting and no-progress reminders {#reminders}

**`longTaskReminder`** sends an independent status card to the original chat or topic while an executing task remains unfinished. Configure it in **Bot Defaults → Message cards → Long-running task cards**; saves apply immediately.

```json
{"longTaskReminder": {"enabled": true, "thresholdMinutes": 10, "intervalMinutes": 10}}
```

Disabled by default. Both windows default to 10 minutes and accept integers from 1 to 10080. Timing starts at the observed native execution write, excluding queued and idle time. Progress and follow-up messages do not reset the running turn. Scans run every 30 seconds; repeats start at the previous successful delivery and missed cycles are not replayed. Failed sends retry after one minute using the same delivery ID. Completion, cancellation, worker exit or session closure stops reminders. Chat, DM and topic sessions are supported; document comments and headless sessions are excluded. Silent, meeting-driven and suppressed replay turns keep their auxiliary-UI restrictions; reminder cards do not invoke `outbound.send` hooks. Preferences persist, but execution timing requires a current worker observation and is never inferred across daemon restarts.

**`sessionOwnerReminder`**: when a session sits in a state that needs a person and nothing changes, it @-mentions the session owner in the original topic at a fixed interval.

```json
{
  "sessionOwnerReminder": {
    "enabled": true,
    "intervalMinutes": 30,
    "text": "This session is waiting for you. Please follow up.",
    "states": ["idle", "dormant", "pending_repo", "tui_prompt", "agent_attention", "limited"],
    "quietHours": { "enabled": false, "start": "22:00", "end": "09:00" }
  }
}
```

| Field | Description |
|------|------|
| `enabled` | Turn it on; off by default |
| `intervalMinutes` | Reminder interval in minutes, default 30, range 1–10080 |
| `text` | Reminder text, up to 500 characters, no `<at>` tags |
| `states` | Which states trigger reminders: `idle` (CLI idle), `dormant` (session suspended), `pending_repo` (waiting for a repo choice), `tui_prompt` (waiting for a terminal choice), `agent_attention` (the agent asked for a person), `limited` (quota limited). Pick at least one when enabled |
| `quietHours` | Optional. Off by default. If enabled, the default window is 22:00 to 09:00 the next day. Use `HH:mm` in the Botmux service's local time zone. The window can cross midnight |

- Only sessions split by topic are reminded (topic groups, topics inside regular groups, and DMs with `p2pMode: "thread"`). A session shared by a whole group or a whole DM is not reminded. The session needs an owner.
- While the state stays the same, it reminds once every `intervalMinutes`; a state change or a new message in the session restarts the timer.
- Quiet hours include the start time and end at the specified end time. Session activity and state are still tracked during the window. The first scan after it ends sends reminders that are still due.
- Include `enabled`, `intervalMinutes`, `text`, and `states` when configuring by hand. If you provide `quietHours`, include all three of its fields and use different start and end times. An invalid configuration makes the full reminder setting count as unset.

**`noProgressNotify`**: posts a reminder card when a turn shows no confirmed progress for a long time. It's only a reminder: it never restarts, interrupts or retries the task.

| Field | Description |
|------|------|
| `enabled` | Default `true`. `false` only mutes the Feishu reminder; the stalled state in the Dashboard and the `session.requires_attention` [hook](/en/hooks) still work |
| `cliEnabled` | Codex CLI only: `true` turns reminders on; off by default. Once on, it reminds at `timeoutMs` (default 5 minutes) and again at 15 minutes (or 3x `timeoutMs`, whichever is larger) |
| `timeoutMs` | Threshold for the first reminder (ms), integer, range 10000–3600000. Codex App defaults to 90000 (90 seconds) |

- Codex App has it on without any config; Codex CLI needs `{"cliEnabled": true}`. Other CLIs are unaffected.
- `timeoutMs` applies from the next worker process. While the session waits on a person (ask card, terminal choice, agent attention request), the Codex CLI timer pauses.

## Permissions and authorization

For the full permission model see [Permissions](/en/permissions).

| Field | Description |
|------|------|
| `allowedUsers` | Admin list: can run admin commands and press card buttons. Prefer full email, phone number or `on_xxx`. An `ou_xxx` is only valid for the app that issued it, so don't copy it from another bot. If `allowedChatGroups` is set, you need at least one admin |
| `ownerOpenId` | Explicit primary admin `ou_xxx`. Only counts while it is still in `allowedUsers`; defaults to the first person in `allowedUsers` |
| `ownerUnionId` | Explicit primary admin by `on_xxx`, which can be copied between one person's bots. Only counts while the same `on_xxx` is listed in `allowedUsers` and resolves; together with `ownerOpenId`, both must name the same person, otherwise no primary admin is set explicitly |
| `allowedChatGroups` | Groups (`oc_xxx`) where anyone can talk to the bot. Admin actions still require `allowedUsers` |
| `groupChatPolicy` | Per-bot default policy for regular/topic groups: `{ "humans"?: "open" \| "restricted", "bots"?: "open" \| "restricted", "botRounds"?: { "mode": "unlimited" \| "confirm" \| "pause", "maxRounds"?: 1..1000 } }`. Talk-only; excludes DMs and session groups; never expands admin rights; `botLoopBreaker` remains independent. Requires at least one admin in `allowedUsers` when free talk is enabled. After clicking "Continue (+N)", the extended window stays active while `maxRounds` is unchanged; raising `maxRounds` immediately relaxes up to the new cap, while lowering `maxRounds` or switching to `pause` immediately enforces the new cap (preserving completed counts and never auto-approving held messages) |
| `chatGroupChatPolicies` | Per-chat override map: `{ "oc_xxx": { "humans"?, "bots"?, "botRounds"? } }`. Wins over `groupChatPolicy`; supports per-field inheritance and reverse overrides (`open` → `restricted`). Removing a field or chat restores inheritance |
| `nativeOwnerSendEnabled` | Per-bot tri-state switch for native Feishu `im:message.send_as_user`. Unset by default: keeps new Session History native owner-send disabled (never auto-enables when OAuth exists) while preserving existing explicitly configured Steward / AI Twin native paths. `true` enables native owner-send after explicit preview and confirmation. Explicit `false` enforces server-side blocking across every native `send_as_user` entry scoped to this Bot (Session History, direct private-Bot send, platform send, Steward, and AI Twin native paths) without affecting ordinary Bot replies, `imUserBridge` plugins, or other Bots |
| `p2pOpen` | `true` lets anyone within the Feishu app's availability scope DM the bot (talk only). Groups are unaffected |
| `oncallChats` | Oncall bindings: `[{ "chatId": "oc_xxx", "workingDir": "~/projects/foo" }]`. See [Oncall](/en/oncall) |
| `defaultOncall` | Auto-bind oncall on the first new topic in a new group: `{ "enabled": true, "workingDir": "~/foo", "since": <epoch ms> }`. Groups that existed before `since` are unaffected |
| `blockedUsers` | Blocklist (same formats as `allowedUsers`). Applies in groups and DMs and beats every allow rule; blocked people don't trigger access request cards. Admins can't be blocked |
| `globalGrants` / `chatGrants` | Per-person talk grants (global / per group). Usually written by `/grant` cards and kept in the grant store, see [Grant store](#grant-store) below |
| `messageQuota` | `{ "defaultLimit": N }`: how many messages a guest let in by a grant card can send; 3 if not set. Oncall groups have no quota; `/grant @user N` always uses N |
| `grantDefaultDurationMs` | Default validity of new grant cards (ms); 1 hour if not set |
| `restrictGrantCommands` | `true`: people allowed in only by a per-person grant can't use any slash command, just chat |
| `canTalkDaemonCommands` | Open the listed botmux commands (e.g. `/status`) to anyone who can talk to the bot; by default they're admin-only. See [Slash commands](/en/slash-commands) |
| `autoGrantRequestCards` | On by default: when someone without access @-mentions the bot, send an access request card to the admins. `false` ignores them silently |
| `p2pDeniedReply` | Unset by default. Text (up to 500 characters) sent when someone without talk permission DMs the bot, e.g. which group to @ it in. It grants no access, and each person gets it at most once every 24 hours; see [Permissions](./permissions.md) |
| `grantRequestToOwnerDm` | Off by default. With `true`, if nobody in the conversation can act on the request card (e.g. no admin in the group, or a blocked DM), the card goes to the primary admin's DM instead |
| `trustSameOwnerBots` | On by default: other bots on this machine with the same admins can run admin commands, and people they name when @-mentioning this bot get talk access in that group. With `false`, same-machine bots can only talk |
| `grantDelegateBots` | Extra external bots to trust (`ou_` or `cli_`). When a listed bot @-mentions this bot, people named in the same message get talk access in that group (talk only). Empty by default |
| `acceptSlashFromBots` | On by default: accept slash commands sent by other bots via `botmux send --slash`. With `false` those messages are treated as plain text. Humans are unaffected |
| `allowArbitraryMention` | Off by default. When on, the model can `botmux send --mention` anyone in the group (membership is checked), not just the person who sent this turn |
| `autoInviteOwnerOnGroupAdd` | On by default: when the bot is added to a new group, it pulls the primary admin in too. Set `false` for cases like alert platforms creating many incident groups |

## File sandbox and credentials

Details in [File sandbox](/en/sandbox).

| Field | Description |
|------|------|
| `sandbox` | `"oncall"` (or `true`): allowlist isolation, the agent can only read and write the project and its own home; `"scratch"`: throwaway draft, the agent can read the whole machine but every write goes to a temporary layer; `false` / `"off"`: no isolation |
| `sandboxPaths` | Extra paths under allowlist isolation: `{ "readWrite": [...], "readOnly": [...], "deny": [...] }`. Legacy `sandboxHidePaths` and `sandboxReadonlyPaths` are still read and migrated automatically at startup |
| `scratchStorage` | `scratch` only: `"tmpfs"` (default, in memory, gone on restart) or `"disk"` (on disk, can resume after a daemon restart) |
| `scratchTmpfsSizeMb` | `scratch` + tmpfs only: size cap in MB; default `0` uses the kernel default (about half of RAM) |
| `scratchDenyPaths` | `scratch` only: extra paths to hide. botmux's own credentials are always hidden |
| `sandboxNetwork` | Default `true` keeps network access; `false` cuts ordinary outbound network |
| `sandboxNetworkPolicy` | Advanced network policy that filters target IPs separately for public and private ranges |
| `sandboxWithholdBotSecret` | `oncall` only, off by default. When on, the sandbox cannot read this bot's Lark App Secret; `botmux send` / `history` / `quoted` are all carried out by the daemon outside the sandbox. See [File sandbox](/en/sandbox#withhold-bot-secret) |
| `credentialsSourceDir` | A `claude-code` bot copies its login from this directory on every cold start instead of using the machine's shared login, with allowlist isolation (`oncall`) or the sandbox off; `scratch` refuses to start. An unsandboxed bot switches to its own CLI data directory. Useful for several accounts on one machine |
| `codexAuthSync` | Codex login policy: `shared` (default) uses the global login; `isolated` always uses this bot's own `CODEX_HOME` and never reads or copies global credentials |
| `triggerUserAuth` | Off by default. When on, tools such as `lark-cli` in the session run with the authorization of the person who sent the message; people who haven't authorized get an authorization link |
| `larkToolBinding` | On by default: `lark-cli` in the session uses the current bot's app identity, and `--as user` / `--profile` can switch. `false` injects no bot credentials at all |
| `docCommentEditPolicy` | Who can trigger direct document edits by mentioning the bot in a Feishu document comment: `owner` (default), `allowed-users`, `doc-editors` (verifies Feishu edit permission, fail-closed), or `always`. Takes effect immediately |
| `docCommentNotifyOwner` | On by default: DM the bot owner whenever someone else mentions the bot in a document comment (refuses if the DM fails). Set `false` to skip owner notifications and reply directly. Takes effect immediately |

> The ZMX backend can't enforce the file sandbox; sandboxed combinations are refused at startup. See [ZMX backend](/en/zmx).

### Protected local MCP capabilities

A local stdio MCP server can request one optional protected capability in its plugin-private `mcp/index.json`. The capability ID is opaque to Botmux; use a non-business-specific fixture such as:

```json
{
  "transport": "stdio",
  "command": ["node", "./mcp/server.js"],
  "protectedCapability": "fixture.secret.v1"
}
```

`protectedCapability` is not supported for streamable HTTP MCP servers; a plugin descriptor that combines them is rejected. The descriptor does not supply the secret source, principal policy, or containment rules; those bindings come only from machine-level configuration.

Within `bots.json`, the `plugins` array only enables installed plugins for that bot:

```json
{
  "plugins": ["fixture-plugin"]
}
```

Do not put protected capability bindings, secret sources, secret values, or rollout state in `bots.json`. Operators bind the opaque capability ID in the machine-level `~/.botmux/config.json`:

```json
{
  "protectedMcpCapabilities": {
    "fixture.secret.v1": {
      "enabled": false,
      "allowedPluginIds": ["fixture-plugin"],
      "secret": {
        "source": "file",
        "path": ".botmux/secrets/fixture-protected-secret"
      },
      "principal": "verified-human-email",
      "containmentProfile": "local-stdio-secret-v1",
      "isolation": {
        "protectedHomePaths": [".fixture-credential"],
        "redactEnv": ["FIXTURE_AUTH_TOKEN"]
      }
    }
  }
}
```

Missing `enabled` defaults to disabled; only JSON boolean `true` enables the binding. Non-boolean values such as `"true"` or `1` reject the entire record. Secrets support only `{ "source": "file", "path": "<Home-relative path>" }`, rooted at the daemon account's trusted Home. Absolute paths, `.`/`..` components, and symlinks are rejected. Operators must preprovision a nonempty regular file owned by the current user with exact mode `0600`, at most 64 KiB. Botmux never repairs unsafe files and never captures or caches secrets at daemon startup. It reads the file before each new worker fork, pinning directory fds and opening each component without following symlinks so an intermediate replacement cannot redirect the read.

The secret reaches an authorized MCP only through the one-shot fd channel, never argv, generic environments, or logs. Rotation takes effect on the next worker fork; an existing MCP retains its startup secret until that session is recreated. Every valid configured secret file is automatically denied in all relevant session sandboxes, including bots without the matching plugin and disabled capabilities. Additional `protectedHomePaths` remain scoped to matching plugins. Current configuration supplies the `redactEnv` names and recognizable valid names from rejected legacy `source: "env"` records for worker, model, and generic plugin environment redaction; legacy environment sources grant no write capability. Machine configuration changes follow the global configuration's short cache refresh rules.

At MCP process startup, Botmux uses the ordinary stdio transport without a protected secret file descriptor if the capability is disabled or not provisioned, the plugin is outside `allowedPluginIds`, the configured containment prerequisites are not satisfied, or the daemon cannot provide the one-shot channel. The server can still start and expose read-only tools. A `tools/call` on that connection receives neither `botmuxTrustedPrincipal` nor `botmuxGrantedCapabilities`; the plugin must fail closed for protected writes.

`principal` is evaluated for each `tools/call`, not when the MCP process starts. If the global binding, plugin allowlist, containment prerequisites, and daemon channel all succeeded at startup, the long-lived process may already hold the one-shot secret even when a later call lacks its required verified human principal or other call-time grant condition. Botmux omits `botmuxTrustedPrincipal` and `botmuxGrantedCapabilities` from that call, and the plugin must reject the protected write. For **every** protected write, the plugin must freshly validate `botmuxTrustedPrincipal` and confirm that `botmuxGrantedCapabilities` contains the exact capability ID. It must never cache or reuse a principal, capability, or authorization result from an earlier call; any missing, mismatched, or stale field must fail closed. Isolation paths and environment redaction remain active for a matching enabled plugin even while the capability itself is disabled.

To migrate legacy environment secrets, provision the safe file and change the configuration to `source: "file"`, then remove the old variable from the daemon launch source and restart the daemon. Deleting `process.env` cannot erase an old process's `/proc/<pid>/environ`. Before adding or changing secret paths, terminate and recreate old CLI sessions so their file denies cover the new paths; a hot update cannot revoke access already granted to old processes. Prefer rotation via atomic replacement at a fixed protected path. Protected files or other isolation requirements disable bare-host one-shot title generation and retain placeholder titles; ordinary session reads are unaffected.

A restarted stdio MCP process currently cannot receive the one-shot secret again and falls back to read-only; recreate the session to restore protected capabilities. User-visible errors from the different policy collection entry points remain a follow-up.

### Run CLI calls as the message sender (`triggerUserAuth`) {#trigger-user-auth}

**Off by default.** When on, `lark-cli` / `bytedcli` in this bot's sessions run with the authorization of whoever sent the current message, not whatever is logged in on the machine. Useful when several people share one bot: each message reads docs, checks calendars or calls internal platforms as its own sender.

Pick one way to turn it on. It **takes effect for new sessions** (`/restart` an existing one):

- **Dashboard**: **Bot Config → Security → Trigger-user auth**, switch on **Run CLI calls as the message sender** and tick the tools it should cover.
- **In Lark** (admins): `/botconfig set triggerUserAuth {"enabled":true,"tools":["lark-cli","bytedcli"]}`; turn it off with `/botconfig unset triggerUserAuth`.
- **bots.json**:

```json
"triggerUserAuth": { "enabled": true, "tools": ["lark-cli", "bytedcli"] }
```

Rules:

- Only `"enabled": true` turns it on. Leaving out `tools` covers every tool; an unknown tool name is an error rather than a silent downgrade.
- Optional `capabilities` switches each capability separately: `lark-user` (Feishu user identity, `lark-cli --as user`), `bytecloud` (ByteCloud: bytedcli, codebase, git push and bitscli / bits-cli, one switch) and `meego` (`bytedcli meego` only; the standalone `meegle` command is not governed). An unknown value is an error. When absent it is derived from `tools` (`lark-cli` → `lark-user`, `bytedcli` → `bytecloud` + `meego`). With `bytecloud` or `meego` left off the matching commands stay native: they run on this machine's own login with no botmux involvement. With `lark-user` left off there are two cases: a legacy config that only sets `tools` (with no `capabilities`) keeps the upstream behavior, where `lark-cli --as user` uses the current turn sender's own authorization; only when `capabilities` is set explicitly without `lark-user` does `lark-cli --as user` run natively on this machine's own lark-cli config and login, with botmux injecting no credentials and issuing no authorization request (`botmux auth request` returns `lark_user_auth_disabled` for lark-cli).
- When someone who hasn't authorized makes a call, the command is refused and the refusal carries an authorization link. The AI can also send that person a link itself with `botmux auth request` (see [Agent-initiated authorization](/en/cli-commands#agent-auth-request)), or ask them to send `/login` in the topic. Retry after authorizing.
- It never falls back to running as the bot or as anyone else, and there is no machine-login fallback option; a legacy `fallback` field in old configs is ignored. `bytedcli` has no bot identity, so an unauthorized call simply fails.
- Optional fields: `credentialSource` (`auto` by default / `platform` [central platform](/en/platform) only / `local` local QR login only), `delegateOnMention` (default `true`, see [Carry the sender over on @ handoffs](/en/permissions#delegate-on-mention)), `allowSpeakerSwitch` (default `false`: when `true`, a multi-speaker topic lets you prefix a single command with `BOTMUX_AS=<open_id>` to run it as another speaker of the current turn; when off, the default, `BOTMUX_AS` is always refused), `allowTalkPrincipal` (default `false`: a call with no sender, such as a background job or a wake-up, runs as the last person who drove the session, and by default only if that person may operate the bot. When `true`, someone who may only talk to the bot qualifies too; if that permission comes from an allowed chat group, on-call or a per-chat grant, their membership of that chat is looked up on every use, and having left it or a failed lookup refuses. Bots on the hosted transport already allow this and need no setting), `gitHost` (git pushes to that code host also authenticate as the current turn's sender).
- Set `triggerUserAuth.gitCommitIdentity: true` on a shared Linux host to use the verified turn actor as the default Git author and committer for `commit`, `commit-tree`, `merge`, `cherry-pick`, `revert`, `rebase`, `am` and `pull`. The session PATH wrapper resolves the actor on each invocation and refuses these commands if verification fails (including fast-forward pulls). Git retains original authors during replay and honors explicit identity overrides. Ambient `GIT_AUTHOR_*` / `GIT_COMMITTER_*` identity environment variables are cleared on the governed path so shell profiles cannot override the attested actor. Absolute Git paths and aliases are outside this wrapper’s coverage. Governed commands do not currently support `BOTMUX_AS` and refuse it. Oncall with networking disabled, or slirp isolating the daemon loopback, is rejected at session startup. The option defaults to false and takes effect on session spawn; it is also available as a toggle in the bot's Security section of the Dashboard.

#### Upgrade note: old-format authorizations need a fresh `/login` {#legacy-user-token}

Since v3.20, the Lark user authorizations botmux stores itself are kept per app and per authorizing person (`~/.botmux/data/user-token-<appId>-<openId>.json`). The older files (`user-token-<appId>.json`, `user-token.json`) don't say who authorized them, so nothing that has to act as a specific person uses them any more.

A bot that only has an old-format authorization loses those user-identity features. **Have the person send `/login` once in a topic** to restore them. `/login` only refreshes the stored authorization; running CLI calls as the sender still has to be turned on separately as described above.

## Cards and terminal

What the cards look like and what each switch does: see [Live streaming cards](/en/cards).

| Field | Description |
|------|------|
| `replyCardMermaid` | Enable Mermaid in final Feishu replies. Off by default. Requires a [sandboxed Linux renderer](./cards.md#reply-mermaid). |
| `replyCardMermaidMaxDiagrams` | Distinct diagrams per final reply, 1–32. Default 4. |
| `replyCardMermaidTimeoutSeconds` | Shared render and upload deadline, 1–60 seconds. Default 10. |
| `replyCardMermaidCacheHours` | Image key lifetime, 0–720 hours. Default 168. Zero disables caching. |
| `replyCardMermaidMaxWidth` | Default 360 px. 278–580 px for Mermaid images in Feishu cards. Set to 0 for full width. Click to preview. Width changes reuse cached images. The durable primary outbox stores a single layout and always uses full-width images |
| `adaptiveReplies` | Off by default. Set to `true` to prefer chat bubbles in Lark default mode and let the model choose rich text or cards when needed. Has no effect in dynamic single-card mode. |
| `replyCardMode` | `legacy` (default): progress and answer are sent separately; `unified`: a turn's progress, tool calls and final answer all update one card. Works for non-sandboxed Claude Code / Codex / Grok / TraeX / Pi / Kimi sessions, from the next turn |
| `replyCardShowTools` | `unified` only: `false` hides tool calls on the card; thinking summaries and progress still show |
| `replyCardFinalAsNewMessageAfterMs` | `unified` only, off by default: once a turn has run this long since its question, the final answer goes out as a new message instead of being edited into the card already on screen, because Lark does not notify anyone when a card is edited. Milliseconds, range 0 to 7 days, for example `300000` (5 minutes); `0` always sends a new message. Faster turns keep the answer on the card. The wait starts at each question, queued follow-ups included, and a daemon restart does not reset it. The original card stays behind as a one-line status plus the collapsed activity, unless `settledReplyCardProcess` says otherwise: `strip` later removes the activity and `recall` withdraws the card. If Lark permanently refuses an answer's card update (for example the card is past its edit window), that answer goes out as a new message even before the wait is over. Failure notices still update the card. Applies to both `botmux send --response-kind final` and answers botmux forwards on its own. Also settable with `/botconfig set replyCardFinalAsNewMessageAfterMs 300000` |
| `settledReplyCardProcess` | `unified` only: what to do with the "📋 Activity" panel of a normally finished turn after a delay. `keep` (default) leaves it; `strip` re-renders the card without the panel, keeping the answer and footer; `recall` withdraws the whole card (Lark leaves a grey "message recalled" notice) **only when** the answer already went out as its own message (for example `botmux send --response-kind final`) or the turn deliberately sent nothing (`BOTMUX_NOTHING_TO_SEND`, so the card has no answer); otherwise it falls back to `strip`. Failed, stopped, waiting-for-input cards, cards with an unanswered question and cards in oncall groups are never touched; running cards are unaffected. Also settable with `/botconfig set settledReplyCardProcess strip` |
| `settledReplyCardProcessDelayMs` | How long to wait (cards that `recall` withdraws entirely use `settledReplyCardRecallDelayMs` below), counted from the end of the turn, before the option above applies. Milliseconds, default `600000` (10 minutes), range 0 to 7 days. Very short delays (a few seconds) risk racing a late next-step hint or answer against a card that is already gone; keep it at minutes. After a daemon restart, unprocessed cards that are not yet due are scheduled for their remaining time and cards overdue by at most 24 hours are processed right away; cards overdue for longer stay as they are |
| `settledReplyCardRecallDelayMs` | Separate delay for cards that `recall` withdraws entirely (the turn deliberately sent nothing, or the answer went out as its own message). Milliseconds, default `10000` (10 seconds), same range as above. These cards are the most confusing ones to leave in a thread, hence the much shorter default; if an answer has landed on the card by the time it fires, the card is not stripped early but handled with the delay above. Recall uses Lark's public recall-message API, which leaves a "message recalled" notice in the chat |
| `disableStreamingCard` | `true` stops sending the live terminal status card. The web terminal still runs and final answers are still sent |
| `silentTurnReceipt` | Default on: when a turn that explicitly @-mentioned the bot ends with `BOTMUX_NOTHING_TO_SEND`, the chat gets a 「已处理完毕」 auto receipt so the sender can tell deliberate silence from an unresponsive bot. `false` stops posting that receipt (replays of the same turn stay silent too); required-answer warnings still go out. Meant for fleets with heavy bot-to-bot @ traffic where these receipts pile up as noise. Toggle it in Dashboard under **Bot Config → Task Cards**, or run `/botconfig set silentTurnReceipt off` |
| `silentTurnRecheck` | Off by default. With `true`, a turn a person addressed directly to this bot (an @ or a DM; an un-@'d topic message does not count) that ends with `BOTMUX_NOTHING_TO_SEND` without any `botmux send` starts one more turn asking the model to look at that message again and reply now if it should. At most once per message; if it still decides no reply is needed, the turn stays silent as usual (the receipt is posted only then). Turns with newer messages waiting, stopped turns, messages from bots, replies on the owner's behalf, message-listener input, required-reply turns (a missing answer has its own warning), and scheduled / trigger / HTTP turns are not rechecked. Each recheck costs one extra turn: search the log for `[silent-recheck]`; its turnId starts with `bmx-silent-recheck:`. Also `/botconfig set silentTurnRecheck on` |
| `hiddenStreamingCardButtons` | Hide buttons on the live card: `output`, `terminal`, `writeLink`, `compact`, `stop`, `close`. E.g. `["terminal", "writeLink", "close"]`. Also `/botconfig set hiddenStreamingCardButtons terminal,close` |
| `streamingCardCommandButtons` | Claude Code sessions only: up to 4 extra live-card buttons, each typing one fixed slash command into the session, e.g. `[{"label": "📊 Context", "command": "/context"}]`. `label` is at most 24 characters; `command` must be a single-line slash command. A click while the session is busy is queued and sent once it is free; it is not sent (and the session says so) if the session switches conversation, the buttons change, or the clicker loses operate permission in the meantime. Unset by default: the card is unchanged. See [Live streaming card](/en/cards#command-buttons) |
| `claudeEffortApplyNow` | Claude Code only: after an effort pick on the live card, an idle session reloads in place (`--resume`, conversation kept) so the new effort applies right away. Off by default: the pick is saved for this session and applies at its next launch |
| `claudeAdvisorButton` | Claude Code only: an Advisor dropdown on the live card (follow default / on / off) that applies to that session only and never changes Claude Code's global settings; a pick reloads the session in place (conversation kept). Off by default. See [Live streaming card](/en/cards#advisor-picker) |
| `claudeAdvisorButtonModel` | Advisor model the dropdown's **On** uses, such as `fable`, `opus`, `sonnet` or a full model id. Default `opus` |
| `pinStreamingCard` | `true` pins the current live status card; off by default. A failed pin doesn't affect anything else. Turn it off for one group with `/card pin off` |
| `streamingCardAutoTitle` | Prefer the manual session title or the CLI's native AI-summarized title (Antigravity, Claude Code / Aiden / Seed / Relay [Genius is currently excluded], and Codex) in the live card header and follow updates as the CLI refreshes its summary; off by default. Until a title is available the header falls back to the current-turn user input; reading local metadata adds no model calls. Codex adopt/external historical sessions without a replayable native-title event keep the fallback instead of backfilling an existing title. Configurable in Dashboard card behavior, via `/botconfig set streamingCardAutoTitle on`, or `botmux setup add/edit --streaming-card-auto-title true` |
| `cotEnabled` | Off for adaptive replies, on otherwise. Explicit settings take precedence. Show the model's thinking and tool calls live as a native Feishu "thinking" message. Turn off for one group with `/cot off` |
| `usageDisplay` | Where Context / Token usage shows: `streaming` (default, live card body), `footer` (answer card footer), `off`. Display only; usage accounting is unaffected. Legacy `showUsageInCardFooter: false` means `off` |
| `showUsageQuota` | Whether to show `5h` / `7d` rolling account quota in the card usage line; on by default. Set `false` to hide `5h` / `7d` while keeping context usage, token stats, custom extensions, and model info. Display only |
| `cardFooterExtension` | Append a few custom text segments after the usage, produced by a command you configure: `{"command": "<command>", "refreshSeconds": 60}`. The command runs via `/bin/sh -c`, one copy per bot; `refreshSeconds` defaults to 60, range 10–3600. Output is read line by line (or as `{"segments": [...]}`), up to 4 segments of up to 40 characters each. A command that takes over 3 seconds counts as failed; failures keep the last result, and after 10 minutes without a success the text is hidden. See [Live streaming cards](/en/cards) |
| `brandLabel` | Card signature. Empty shows the default `botmux` link; `""` hides it; any other text is shown as-is (markdown allowed). If the master switch in Dashboard "Global Settings → Feishu cards" is off, no bot shows a signature |
| `replyCardActions` | Show a compact action menu (open terminal / switch model / close session) on ordinary answer cards. Off by default |
| `askOptionLayout` | No longer changes the layout: question cards now show one checkbox row per option. Existing `compact` / `vertical` values are still accepted |
| `writableTerminalLinkInCard` | `true` puts a writable terminal link directly in the card (anyone who can see the card can drive the terminal). By default it's behind a "get write link" button and sent privately to whoever clicks |
| `goalStatusCard` | `true` makes Codex / TRAE sessions post one goal status card when a native goal is set, updated in place with the status and the CLI-counted elapsed time. Off by default. Silent, private-reply, document and meeting sessions never show it |
| `privateCard` | `true` makes `/card` send a private card visible only to admins; regular groups only, and it doesn't refresh live |
| `silentTurnReactions` | `true` stops adding the GoGoGo / ✅ reactions in sessions with the live card turned off |
| `suppressResumeSuccessNotice` | Set to `true` to skip the standard Feishu success message when you resume a session. Card updates, recovery progress, errors, and warnings about missing history still appear. Defaults to `false`. |
| `receivedReactionEmoji` / `doneReactionEmoji` | Replace the "received" / "done" reactions (Feishu emoji_type); defaults `GoGoGo` / `DONE`. Setting both to the same value avoids an early ✅ when a CLI is judged idle too soon |
| `reactionEventTrigger` | Consume Feishu message reaction events (`im.message.reaction.created_v1`); off by default. Set to `true` (all emojis) or `{"enabled": true, "emojis": ["OK"]}` (exact case-sensitive Feishu `emoji_type` allowlist). Only authorized human reactions on messages authored by this bot are forwarded, and only into the owning active session in the same group or direct chat (never spawns a new session or resurrects a closed one) |
| `feedback` | Collect "usable / progress / wrong" feedback on final answer cards; off by default. See [Final answer feedback](#feedback) below |

In Dashboard "Bot Config → Message Cards → Live card buttons" you can tick which buttons to show:

![Live card button settings](/img/streaming-card-button-settings.png)

### Answer card footer

The footer is the small line at the bottom of an answer card: signature, model, usage, recipients, voice button and so on. Each part can be toggled on its own, in Dashboard "Bot Config → Message Cards" or with `/botconfig set <field> on|off`.

![Reply card footer settings in the Dashboard](/img/reply-footer-settings.png)

| Field | Default | Controls |
| --- | --- | --- |
| `replyFooterEnabled` | on | Master switch for the whole footer (including the divider and voice button) |
| `replyFooterBrand` | on | Brand signature, still subject to `brandLabel` and the global signature switch |
| `replyFooterConsole` | on | Platform console entry in the footer; appears only with remote access on, a bound central platform, and the brand signature shown. Turning it off does not affect remote terminal access |
| `replyFooterModel` | on | Model name, reasoning effort and backend tier in final reply footers and the progress summary of unified Feishu cards |
| `replyFooterUsage` | on | Usage in the footer; shows with `usageDisplay: "footer"` (or alongside `costDisplay` / `replyFooterTokens` / `replyFooterTemplate`) |
| `replyFooterTokens` | off | Show session-cumulative token usage (`Total ↑… ↓…`) and cache hit rate (`Cache hit …%`) in reply footers; independent of `usageDisplay` without leaking context or quota metrics, still governed by `replyFooterEnabled` / `replyFooterUsage` |
| `replyFooterQuotaRemaining` | off | Render 5h / 7d account quota in reply footers as remaining percentage (`5h 98% left · 7d 17% left`) instead of used percentage |
| `replyFooterQuotaReset` | off | Append compact reset countdowns (e.g. `5h 2% (4h17m) · 7d 83% (2d)`) beside 5h / 7d account quota in reply footers when a future reset timestamp is present |
| `replyFooterTemplate` | unset (default layout) | Custom reply footer template (≤256 chars) supporting `{model}`, `{cost}`, `{tokens}`, `{tokensRaw}`, `{inputTokens}`, `{outputTokens}`, `{cacheHit}`, `{cacheHitPct}`, `{context}`, `{quota}`, `{quotaRemaining}`, `{quota5hPct}`, `{quota5hRemainingPct}`, `{quota5hReset}`, `{quota7dPct}`, `{quota7dRemainingPct}`, `{quota7dReset}`, `{credits}`, `{extension}`, `{waiting}`, `{duration}`, `{timing}`, `{usage}`, `{session}`, `{contextSharing}`, `{brand}`, `{console}`, and `{extra}` (from `botmux send --footer-extra`); empty segments and empty brackets collapse automatically, and recipients always stay last |
| `replyFooterRecipients` | on | "Sent to" and its @ notification; @-mentions in the body are unaffected |
| `replyFooterSession` | off | Session name. A named session shows only its name in its own chat/thread; an unnamed session shows the first 8 characters of its ID, replaced by that short ID when leaving the session. Omitted without a usable short ID |
| `replyFooterContextSharing` | on | Show this bot's missed-message hint and history-lookup status for the group in reply footers and the live status card; rendered only for `/context-sharing` on/strict and hidden when off; never shown in DMs. Display only |
| `replyFooterVoice` | on | The "voice summary" button when a voice service is configured |
| `replyFooterCompact` | off | Compact footer: shorter branding, durations and reasoning effort (medium → med, minimal → min), waits use the ⏳ symbol, the session name or short session ID (with `replyFooterSession` on) comes first, keeps @-mentions, and omits the routine completion status. When timing is enabled, waits are shown only after 5 seconds. Authorization waits, silent turns and error handling are unaffected |
| `showReplyTiming` | off | Wait and run time; omitted when no reliable timing is available |

- Turning the master switch off doesn't clear the individual settings; turning it back on restores them. If every part is off or empty, the footer and divider are left out entirely.
- Changes apply to new answers; cards already sent stay as they are. After editing `bots.json` by hand, restart the daemon.

### Final answer feedback {#feedback}

With `feedback.enabled: true`, final answer cards get three buttons (default "Conclusion usable / Effective progress / Conclusion wrong") with three fixed meanings, `positive / progress / negative`. Button labels, styles, order, the follow-up reasons after "wrong" and the comment box are all configurable.

```json
{
  "feedback": {
    "enabled": true,
    "visibleSemantics": ["positive", "progress", "negative"],
    "buttons": [
      { "key": "conclusive_usable", "label": "Conclusion usable", "semantic": "positive", "style": "primary" },
      { "key": "effective_progress", "label": "Effective progress", "semantic": "progress", "style": "default" },
      { "key": "incorrect", "label": "Conclusion wrong", "semantic": "negative", "style": "danger" }
    ],
    "negativeFollowup": {
      "reasons": [{ "key": "wrong_result", "label": "Wrong conclusion or result" }],
      "comment": { "enabled": true, "required": false, "maxLength": 1000 }
    }
  }
}
```

To take up less space, add `"buttonPlacement": "footer"` (same row as the signature) and `"buttonVariant": "plain"` (no border), and give each button an `icon` (a Feishu icon token such as `thumbsup_outlined`) and a `color` (such as `green`). The buttons then show as icons only, stay on the signature row on a phone too, and the chosen one gets a ✓.

Edit it visually in Dashboard "Bot Config → Message Cards → Final answer feedback", or with `/botconfig set feedback '<json>'`. By default feedback is stored locally in `botmux-feedback.sqlite` and can be reviewed on the Dashboard "Feedback" page. To switch to PostgreSQL or migrate the data, see [Feedback storage & migration](/en/feedback-storage). Implementation notes: [`docs/feedback-capability-current-implementation.md`](https://github.com/deepcoldy/botmux/blob/master/docs/feedback-capability-current-implementation.md).

## Reply delivery and prompt injection

| Field | Description |
|------|------|
| `replyDelivery` | How the final answer reaches Feishu. `send` (default for every CLI except Doubao): the model runs `botmux send` itself; `transcript` (auto-forward final reply, off by default and opt-in; default for Doubao): botmux takes the turn's last answer from the CLI's session record and sends it. See below |
| `senderTag` | On by default: every message forwarded to the CLI carries a `<sender ... />` tag saying who spoke. Only `false` turns it off |
| `senderTagHideEmail` | Off by default. When on, the `<sender>` tag leaves out the email; name and ID stay |
| `hideLocalAddresses` | Off by default: model replies reach Feishu as written. When on, host paths and local service addresses are kept out of replies. See [Hide development host addresses](#hide-local-addresses) below |
| `promptInjection` | `"default"` (default) or `"none"`. `none` is zero-injection mode: botmux adds no system prompt or reminders, passes only the task and attachments, and forwards the final answer automatically. See below |
| `topicUnavailablePolicy` | What to do when the original topic is unavailable. See [Topic unavailable policy](/en/topic-unavailable-policy) |
| `turnResults` | Structured per-turn results for external systems to read. See [Turn results](/en/turn-results) |

> For Claude Code on local backends with the `UserPromptSubmit` hook installed, per-turn context injection via hook is now enabled by default (falling back automatically to inline when zero-injection is set, on remote backends, in non-loopback sandboxes, or when the hook is absent). Legacy `envelopeInjection` entries in existing `bots.json` files are compatibly ignored without errors.

### Recovering an empty Codex reply

Enable both fields in the selected bot entry and reload that bot. The setting applies to newly accepted messages.

```json
{
  "durableImReplies": true,
  "imEmptyReplyRecovery": true
}
```

`durableImReplies` tracks receipts for turns that require a reply. `imEmptyReplyRecovery` defaults to off. When a human DM or an explicit group mention ends with an empty Codex answer, Botmux first checks for a delivered or pending original reply. A complete final text attributable to that exact turn can be delivered once to the original destination. With partial evidence, the user sees verified progress and delivery remains incomplete. Recovery uses existing evidence and never reruns the original task. It skips automatic delivery when a human starts a newer turn, a previous delivery has an unknown outcome, or background work is still running.

Delivering recovered text and reporting verified progress both work without a model. To rank multiple progress items, configure a bot-specific loopback model proxy under `<dataDir>/im-delivery-model-proxy/<larkAppId>/`. Bind the proxy to `127.0.0.1`. Its `config.json` must restrict that client to the alias `im-delivery-<larkAppId>` mapped to the original model. Store its private client credential in `client-token` and set both files to mode `0600`.

### Auto-forward final reply (`replyDelivery: "transcript"`)

Every CLI except Doubao defaults to `send`, where the model runs `botmux send` to post its answer to Feishu. Doubao defaults to `transcript` (its tool commands run in an account-wide resident process, so a model-run `botmux send` can land in the wrong topic; see [CLI Adapters](/en/adapters)).

For CLIs whose session record botmux can read, you can opt in to **Auto-forward final reply** (`replyDelivery: "transcript"`): botmux automatically takes the turn's last answer from the CLI's session record and posts it to Feishu, so the model can just answer directly.

Compared with `send`, three things change:

1. The system prompt switches to "your final assistant message is automatically forwarded back to Lark by botmux" and no longer teaches `botmux send` as a required reply channel or forbids progress updates. Only the multi-bot collaboration block keeps `botmux send --mention` / `--mention-back` for replying to or @-mentioning another bot; attachments, cards, and cross-chat usage stay on-demand in the built-in `botmux-send` skill.
2. No more `<botmux_reminder>` each turn.
3. In DMs, or 1:1 groups with only the admin and this bot, messages are no longer wrapped in `<user_message>` and `<sender/>`; the model sees the raw text.

Supported CLIs: Claude Code, Codex, TraeX, CoCo, Hermes, MTR, Pi, Oh My Pi, ebsd, Grok, Cursor, Doubao. Other CLIs (Antigravity, OpenCode, Relay, codex-app, …) do not support it; Antigravity only captures answers in zero-injection mode, so setting it explicitly is rejected. If you set `transcript` and later switch to an unsupported CLI, runtime falls back to `send` and no answer is lost. Under `sandbox: "scratch"` only Claude Code, Codex and TraeX session records are readable from the host; every other CLI falls back to `send` there at runtime (an explicit `transcript` is rejected for Cursor and Doubao). The oncall sandbox has one exception: Hermes' adapter does not mount `~/.hermes/state.db` into the host, so it also falls back to `send` at runtime; other CLIs are unaffected by oncall.

**How to turn it on**:

- **Dashboard**: open "Bot Config → Advanced → Reply Delivery" and turn on **Auto-forward final reply** (turning it on writes `replyDelivery: "transcript"`, turning it off writes `replyDelivery: "send"`; greyed out when the current CLI or sandbox doesn't support it).
- **`bots.json`**: set it explicitly on the bot entry:

```json
{ "replyDelivery": "transcript" }
```

- **Lark command**:

```text
/botconfig set replyDelivery transcript   # turn on auto-forward final reply
/botconfig set replyDelivery send         # explicitly use botmux send (not recommended for Doubao)
/botconfig unset replyDelivery            # back to this CLI's default (send except Doubao)
```

- After changing `replyDelivery`, the per-turn reminder and wrapper change from the next turn; the system prompt and how the final reply is forwarded follow the CLI process, so they switch after `/restart` or when the session relaunches its CLI. When a restarted daemon re-attaches a CLI that kept running (tmux and other persistent backends), that CLI keeps the mode it was launched with.
- When upgrading from v3.59.25–v3.59.29 (where `transcript` was temporarily the default): bots without an explicit `replyDelivery` return to `send` on new sessions or `/restart`, while surviving persistent panes keep their launch mode without dropping replies. Bots with an explicit `"transcript"` stay enabled.
- When a legacy pane has no launch snapshot, the compatibility value inferred on its first reattach is frozen into the session record; later daemon reattachments no longer recompute it from live config, and only a CLI switch invalidates it. If you edited `replyDelivery` **before that first post-upgrade reattach** without restarting the CLI, no evidence can exactly recover its historical config: run `/restart` once so its prompt and forwarding gate converge on the new config.
- Bot-to-bot collaboration is unchanged: replying to or @-mentioning another bot still takes `botmux send --mention` (or `--mention-back`); the final reply card does not @ the other bot.
- Silent scheduled tasks are unchanged: their final reply never reaches the chat, and the model still runs `botmux send` when the notify condition is met.
- Cost: 1:1 sessions lose the `<user_message>` / `<sender>` structure, so `/adopt` no longer recognizes them as botmux's own sessions by content (exclusion by session ID still applies).

### Turning off the sender tag (`senderTag: false`)

Without it the model can't tell who is speaking: in multi-person sessions it can't tell speakers apart or address people by name. Useful for CLIs that copy the tag into their replies, or when you don't want each message's identity in the CLI's records.

```text
/botconfig set senderTag off
/botconfig set senderTag on
```

- Applies from the next turn; queued messages and history are not changed.
- `botmux send --mention-back` (mention the person who sent this turn) is unaffected; it uses the daemon's own record of who triggered the turn.
- Trade-off: Dashboard session insights can no longer tell the sender type from the tag, and `/adopt` loses one clue for recognizing botmux sessions.
- The Dashboard "Speaker Tag" switch writes this field.

### Hide development host addresses (`hideLocalAddresses`) {#hide-local-addresses}

Feishu users read replies in their own client and cannot open files or services on the development host. Turn this on for a bot other people use; keep the default (off) for a bot only you use whose replies should show troubleshooting paths.

```text
/botconfig set hideLocalAddresses on
/botconfig set hideLocalAddresses off
```

When off (the default), replies and cards are sent as written and no related rule is added to prompts. When on:

- Before model output reaches Feishu (`botmux send`, the automatically forwarded final answer, unified reply cards, native thinking messages and document comment replies), absolute host paths, local schemes such as `file://` and local service addresses are replaced: source files under the working directory become repository-relative paths, everything else becomes an internal-file label, and skill links keep only their name. System paths that name no user file, such as `/dev/null` and `/proc`, stay.
- The system prompt gets the full rule once per session and every turn's reminder gets one sentence, asking the model to leave such addresses out and deliver files as attachments or reachable links.
- A card whose button or link points at this host is refused and the model gets `LOCAL_ADDRESS_OUTBOUND_REJECTED`; botmux's own Web terminal and Dashboard links are sent as usual.
- Reply processing and the per-turn reminder apply immediately; the full rule in the system prompt applies from the next new session.
- The Dashboard switch "Bot Config → Message Cards → Development host addresses" writes this field.

### Zero prompt injection (`promptInjection: "none"`) {#zero-prompt-injection}

For multi-agent pipelines where a lead bot hands out work and sub-bots just execute, or whenever you don't want botmux adding anything to the prompt.

To turn it on:

1. Dashboard: enable "Zero injection" in "Bot Config → Advanced".
2. `bots.json`: set `"promptInjection": "none"` on the bot; set `"default"` or remove the field to go back.

There are two entry points for existing sessions; the target mode is listed in a confirmation dialog before submission:

- **One bot**: in Bot Config → Advanced → Zero injection, use "Apply to existing sessions" to update that bot's sessions to its saved mode.
- **Agent scope**: when an agent manages zero injection, save and sync it in Agent Config → Zero injection, then use the same button to update every linked and synced bot.

For the one-bot and agent entries, the server re-derives the scope from the latest saved configuration and compares it with the confirmed snapshot, asking for re-confirmation if the mode or linked bots changed. Running sessions cold-update after their tasks and replies settle, then resume the same native conversation. Dormant and closed sessions save the new mode; manually paused sessions stay paused. Results are shown per bot and session; one offline bot or a bot removed during the update is reported as a per-bot failure without blocking the others. Pending updates are persisted and survive daemon restarts. The change applies to future input and keeps native conversation history. New sessions use the bot's defaults.

> **Upgrade migration**: the former global/multi-bot batch entry at the top of the Bot Config page (which allowed choosing a one-off mode without changing the default for new sessions), together with the `{mode}` / `{mode,botIds}` request shapes, has been removed. Old Dashboard tabs or custom callers sending those requests now receive HTTP 400. To update existing sessions in bulk, first save the target mode on each Bot (or on the Agent that manages zero injection), then use the per-Bot / Agent entry above to apply it to existing sessions. That mode also becomes the default for new sessions of those Bots; the one-off mode that applied only to existing sessions is no longer supported.

What happens:

- **Only the task and attachments are passed**: no botmux system prompt, per-turn reminders, identity info, role, whiteboard, memory or skill catalog. The CLI's own system prompt and the project's `AGENTS.md` are still handled by the CLI.
- **Answers are forwarded automatically**: the final answer is taken from the CLI's session record and sent back to Feishu, mentioning the person who sent the task by default. Names of other bots in the group (like `@Reviewer`) become real Feishu mentions.
- **Supported CLIs**: Claude Code, Codex, TraeX, CoCo, Hermes, MTR, Pi, Oh My Pi, ebsd, Grok, Cursor, Doubao, Antigravity. Local backends only: tmux / pty / zellij / herdr / zmx / hc (Antigravity doesn't support zmx). Cursor and Antigravity don't support the `scratch` sandbox. Hermes doesn't support the `oncall` sandbox (`~/.hermes/state.db` is not mounted into the host). Remote backends and v3 workflows are not supported yet.

Technical details: [`docs/zero-prompt-injection.md`](https://github.com/deepcoldy/botmux/blob/master/docs/zero-prompt-injection.md).

## Session attribution tag card (`sessionTag`) {#session-tag}

Off by default. Only an explicit `"enabled": true` runs `optionsCommand` and posts an attribution card when a new session first starts its CLI. Resume, daemon-restart restore and adopt never fetch options again. Dashboard → Bot Config → Message Cards → Session attribution tag card edits the switch, commands and timeout. Group `/config` cannot change these executable paths or the switch.

```json
"sessionTag": {
  "enabled": true,
  "optionsCommand": "python3 /opt/session_tag.py options",
  "submitCommand": "python3 /opt/session_tag.py submit",
  "timeoutMs": 5000,
  "relatedTopicsHint": true
}
```

Both commands follow the [Hooks](/en/hooks) contract: no shell, a minimal environment without app secrets, JSON on stdin, and process-group termination on timeout. `timeoutMs` defaults to 5000 and is capped at 60000. Command drafts are preserved while disabled; enabling requires both commands.

- `optionsCommand` receives `{ "event", "session_id", "lark_app_id", "chat_id", "root_message_id", "scope", "owner_open_id", "working_dir", "title" }` and must print exactly one JSON object on stdout.
- `submitCommand` additionally receives `"selection": { "path": ["level-1 value", "level-2 value (optional)"], "toggles": { "<key>": true } }` and an increasing `"seq"`. Empty `path` means cleared. Durable `submittedSeq` tracks delivery; failures use backoff, and daemon restart resubmits undelivered selections.
- Two levels plus toggle buttons are supported. Recommended level-1 options sort first with ⭐; the list always ends in None / clear. Caps: 60 level-1 options, 40 children each, 400 children total, and 6 toggles.
- Options failure, timeout, or invalid output logs a warning, sends no card, and never blocks session startup. Submission is serialized per session and keeps only the newest pending selection.
- Only the session starter or a user with operator permission can change it. Cards carry a session id and nonce; stale cards and other sessions are rejected.
- Card id, option snapshot, selection and submission progress live on the session record. Callbacks do not rerun `optionsCommand`.
- Passing the 14-day edit window or withdrawing the card sets `cardExpired`. `/tag resend` posts a replacement from the stored snapshot and rotates the nonce. `/tag` or `/tag status` reads it; `/tag clear` clears it, but asks you to wait if a submission is still running.

Example options output:

```json
{
  "title": "Choose session attribution",
  "note": "Leave empty if none",
  "placeholder": "Pick one",
  "options": [
    {
      "value": "proj-a",
      "text": "Core service performance",
      "recommended": true,
      "children": [{ "value": "proj-a-cache", "text": "Cache path" }]
    }
  ],
  "toggles": [{ "key": "security", "text": "Security checks", "default": false }]
}
```

Inside a session, `botmux tag get` reads the live metadata and `botmux tag get --json` prints JSON. The CLI launch environment also exposes `BOTMUX_SESSION_TAG_PATH` as a JSON array such as `["proj-a","proj-a-cache"]`. It follows the snapshot on the next CLI launch, is absent with no selection, and is cleared by `promptInjection: "none"`.

The topic index also synchronizes this selection path. `botmux topic search --tag proj-a` without keywords lists topics under `proj-a` and its child paths, most recently active first. Add `--exact-tag` for a full-path match only, or `--exclude-anchor <anchor>` to omit the current topic. Keywords and the existing `--since`, `--until`, `--bot`, `--limit`, and `--format` options can be combined with tag filtering. Visibility filtering still applies first; tags never widen it.

The related-topic catalog is off by default. Both `"enabled": true` and `"relatedTopicsHint": true` must be explicit before botmux offers it once on a new session's opening turn, or on the turn after a tag is first set or changed. The catalog has at most 5 items and 1200 characters. It contains only title, anchor, open/closed status, and last-active time—never historical message bodies. Details are fetched on demand with `botmux topic show` or `botmux topic search`. Core blocks such as whiteboards, senders, and mentions take priority; the catalog sheds items and then disappears entirely when space is tight. Zero prompt injection, meeting-receiver sessions, and invisible permission domains are always skipped. Whether or not personal-assistant mode is enabled, a private session with `assistantOwnerOpenId` is visible only to a current session owned by the same owner. Personal-assistant mode additionally requires that owner on the current session and limits results to topics with the same `assistantOwnerOpenId`. The switch is also available in Dashboard under Bot Config → Cards → Session attribution tag card (the "Related-topics catalog hint" row below the command and timeout settings); it stays disabled until the master tag-card switch above is enabled. It can also be set directly in `bots.json`.

## Proactive start

By default a bot only starts working when @-mentioned. These fields make it more proactive; all of them can be set under "Proactive Start" in Dashboard "Bot Config → Common → Default Working Directory".

| Field | Description |
|------|------|
| `autoStartOnNewTopic` | `true`: in topic groups, the first message of every new topic starts a session without an @ (no effect in regular groups) |
| `autoStartOnGroupJoin` | `true`: when the bot is added to a new group that contains an admin, it starts working right away. Subscribe the app to the `im.chat.member.bot.added_v1` event in the Feishu developer console |
| `autoStartOnGroupJoinPrompt` | First task when auto-starting on group join. If empty, the bot looks at the group's context first and reports that it's ready if nobody has assigned anything |
| `autoStartOnGroupJoinSeed` | Text of the opening message posted on join; a built-in text is used if empty |
| `autoStartOnGroupJoinGateRequired` | `true`: auto-start on join also needs a matching `chat.bot_added` sync [hook](/en/hooks) to explicitly allow it, otherwise nothing happens. Useful when only specific groups should auto-start |
| `autoStartOnGroupJoinAnchor` | Where the join session lives in a regular group. Default `"reply-mode"` follows the group's reply mode; `"latest-message"` skips the opening message and starts the session in the thread of the newest existing message (system events, recalled messages and this bot's own messages are skipped). Useful when another platform posts a context message and then adds the bot. Falls back to the default when there is no usable message or the read fails. Topic groups and `new-topic` mode are unaffected. Anchoring on a message sent by another bot (e.g. a platform card) also requires the `im:message.group_msg.include_bot:read` scope; without it only user messages are listed |
| `autoStartExcludedChats` | Groups where auto-start (join and new topic) never happens; @-mentions still work |
| `groupJoinCommandEnabled` / `groupJoinCommand` | When the bot is added to any group, run a command on this machine directly: no session, no model. Independent of `autoStartOnGroupJoin`, and no admin needs to be in the group. Also needs the `im.chat.member.bot.added_v1` subscription |

`groupJoinCommand` runs the same way as [Hooks](/en/hooks):

- No shell; for pipes or redirects write `bash -c '…'`. Only a minimal set of environment variables is passed (no app secrets).
- stdin receives JSON `{event:"chat.bot_added", larkAppId, chatId, operatorOpenId, emittedAt}`; the environment variables `BOTMUX_JOIN_CHAT_ID` / `BOTMUX_JOIN_LARK_APP_ID` / `BOTMUX_JOIN_OPERATOR_OPEN_ID` are also set.
- It's killed if it hasn't finished after 10 minutes.

### Welcome message (`welcomeMessage`) {#welcome-message}

Set it to some text and the bot DMs its primary admin (see `ownerOpenId`) once after it first comes online. Set it with `--welcome-message "…"` or `--welcome-message-file <file>` on `botmux setup add` / `botmux setup edit`; `--welcome-message -` on edit clears it. It can't be edited in the Dashboard yet. The value of `--welcome-message` is always sent as written, so text starting with `@` is never treated as a file path.

- Delivery is recorded in `welcome-sent/<AppID>.json` under the daemon data dir. Once sent, restarts don't resend it, and neither does changing the text. Deleting that file makes it send again, but Feishu dedupes a resend less than 1 hour after the previous one.
- A failed send, or an admin who can't be resolved yet, doesn't block startup; the next start retries.
- Core-only (`apiOnly`) bots and multi-replica deployments (`BOTMUX_COORDINATION_MODE=primary`, where replicas don't share the delivery record) don't send it; the daemon log says why.

## Group message listener {#message-listener}

Have the bot watch a group: matching messages start a session without an @. The typical use is **alert handling**: your monitoring system already posts alerts to a group through its own bot. Add this bot to that group, turn on the listener, and every alert gets investigated automatically, with no [Webhook](/en/webhook) needed.

The recommended place is the Dashboard "Message Listener" page:

- **Global listener settings**: one set of rules applied to every group this bot is in, including groups it joins later.
- **Group listener settings**: each group can "Use global settings", "Turn off listening" or use "Custom settings".
- You can **preview** which messages from the last 24 hours would match, and do a **trial run** (the bot really replies in the group).

In `bots.json` this maps to two fields:

| Field | Description |
|------|------|
| `globalMessageListener` | The global rule, a listener config as described below |
| `groupMessageListenerOverrides` | Per-group exceptions keyed by `chat_id`. Either `{ "mode": "disabled" }` (don't listen in this group) or `{ "mode": "custom", "listener": { ...listener config } }` (use this group's own rule) |

The legacy `messageListeners` field (keyed by `chat_id`) is still read and treated as per-group custom rules.

A listener config contains:

| Field | Description |
|------|------|
| `enabled` | Whether it's on. `prompt` is required when enabled |
| `prompt` | Tells the bot which messages to handle and how to reply |
| `name` | Optional name shown in the Dashboard |
| `replyCardTitle` | Optional reply card title |
| `workingDir` | Optional working directory for the sessions it starts; defaults to the bot's |
| `replyPolicy.mode` | `thread` (default): reply in a new topic under the matched message; `chat`: reply directly in the group |
| `autoCloseAfterCompletion` | `true` closes the session once the task completes successfully |
| `senderPolicy.mode` | `all_except_excluded` (default): handle every sender except the excluded ones; `include_only`: only handle senders in `includeSenderOpenIds` |
| `senderPolicy.includeSenderTypes` | Which senders: `["user"]`, `["bot"]` or both. **To listen to an alert bot you must include `"bot"`** |
| `senderPolicy.includeSenderOpenIds` / `excludeSenderOpenIds` | Exact senders to include / exclude by `open_id` |
| `senderPolicy.excludeSelf` | Default `true`: always ignore the bot's own messages, so it never triggers itself |
| `messagePolicy.includeMsgTypes` | Message types to watch; text and rich text (`post`) by default |
| `contentPolicy.includeKeywords` | Keyword filter, case-insensitive substring match |
| `contentPolicy.excludeKeywords` | Hard exclusion keywords: any case-insensitive substring hit skips the message. It takes precedence over positive keywords and real @mentions and is unaffected by `matchMode`; absent or empty list means no exclusion |
| `contentPolicy.includeMentionedOpenIds` | Match on who the message really @-mentions (`ou_xxx`, open_ids as seen by this app) |
| `contentPolicy.matchMode` | `any` (default): any condition matches; `all`: every condition must match |
| `contentPolicy.resolveDocumentTitles` | Default `false`. When keywords don't match, look up the **title** of Feishu doc links in the message with the bot's identity and match against that (the body isn't read) |
| `precheck` | Optional local inbound precheck hook, writable only directly in `bots.json`; Dashboard/IPC cannot add, change, or clear it. See below |

```json
{
  "globalMessageListener": {
    "enabled": true,
    "name": "Alert listener",
    "prompt": "Every alert in this group is a production incident. Identify the affected service and suggest a first direction; if it's a false alarm, explain why.",
    "senderPolicy": { "mode": "all_except_excluded", "includeSenderTypes": ["bot"] }
  },
  "groupMessageListenerOverrides": {
    "oc_xxx_chat": { "mode": "disabled" }
  }
}
```

Good to know:

- **Only top-level group messages**: replies inside existing topics are ignored; messages that @ the bot go through the normal @ flow and don't trigger twice.
- **Each matched message starts its own session.**
- **Up to about 30 seconds of delay**: Feishu pushes some messages in real time; messages from other bots and messages that don't @ the bot are picked up by a history poll every 30 seconds. So for third-party alert bots, the default `all_except_excluded` plus `"bot"` is the safest choice: the history API may not return an `open_id` for third-party bots, so exact `open_id` matching can miss them.
- **Matching doc titles**: only HTTPS `docx` / `wiki` links. The app needs the published scopes `drive:drive.metadata:readonly` (read doc titles) and `wiki:node:read` (or `wiki:wiki:readonly`). Without permission, or if the bot can't see the doc, it falls back to the message text.

### Local inbound precheck hook (optional)

`precheck` lets a host-side external program run a quick decision before a matched listener message starts a new topic session. It is off by default and runs only when `enabled: true` and `command` is a non-empty array of strings. Replies in an existing session, direct @-mentions of the bot, cross-topic follow-ups, and durable-primary dispatch do not run the hook.

**Security boundary**: the command runs with the daemon's privileges via direct `spawn` (`shell: false`), so only a trusted operator who can edit the local `bots.json` should configure it. Dashboard/IPC listener saves and preview requests reject any body containing a `precheck` field (`403 precheck_local_config_only`). Saving the listener form without that field preserves an existing `precheck`; a group switching from "inherit global settings" to custom also inherits the global rule's `precheck` once. Switching to "turn off listening" or deleting the custom rule still removes the whole rule under the existing semantics.

`cwd` accepts only local `precheck.cwd`; when omitted, the child inherits the daemon process working directory. The Dashboard-editable listener `workingDir`, bot `defaultWorkingDir`, and `defaultOncall.workingDir` are all ignored for hooks, so a Dashboard writer cannot change where a relative script is executed. A leading `~` is expanded for the cwd and executable path. For relative executables or cwd-dependent files, set a trusted `precheck.cwd` explicitly or use an absolute (or `~/`-prefixed) executable path in `command`.

| Field | Description |
|-------|-------------|
| `enabled` | Default `false`; run only when explicitly set to `true` |
| `command` | Non-empty argv array; the first item is the executable. No shell is involved |
| `cwd` | Optional local working directory |
| `timeoutMs` | Per-run timeout; default `3000`, hard cap `5000`. Non-numeric, `0`, negative, or other invalid values use the default; positive values are floored and at least `1`ms |
| `shadowOnly` | When `true`, log the decision and always continue to session start; never reply, skip, or invoke `releaseCommand` |
| `releaseCommand` | Optional idempotent rollback argv. Best-effort when reply delivery fails, an `allow` is not admitted, or the precheck result is ambiguous. Default timeout `1500ms` |

The program receives one line of UTF-8 JSON on stdin:

```json
{
  "lark_app_id": "cli_example",
  "chat_id": "oc_example_chat",
  "root_message_id": "om_session_anchor",
  "thread_root_id": "om_thread_root",
  "message_id": "om_inbound_message",
  "listener_name": "example-listener",
  "title": "Card title",
  "card_text": "Resolved card text",
  "shadow_only": false
}
```

`root_message_id` matches the topic anchor used by the ensuing session; `thread_root_id` is Lark's original thread root (equal to `message_id` outside a thread). The program writes one JSON line to stdout:

- `{"action":"allow"}`: continue with the normal session flow.
- `{"action":"reply_and_skip","reply_text":"…"}`: send a reply and skip starting a session. Optional `kind` and `reason` are recorded in logs. `"skip_reply": true` skips silently without sending a reply.
- Unknown extra fields are ignored. Empty stdout, invalid JSON, an unknown action, missing `reply_text`, a non-zero exit, timeout, output overflow, or spawn failure all **fail open**: the reason is logged and the normal session flow continues. stdout is capped at 128 KiB and stderr at 16 KiB; the whole child process group is cleaned up after exit or timeout. Ambiguous outcomes that may have mutated state (timeout, non-zero exit, protocol error, etc.) also invoke `releaseCommand`, except for spawn failures. Shadow mode never invokes it.

`releaseCommand` receives one JSON line with `lark_app_id`, `chat_id`, `root_message_id`, `thread_root_id`, `message_id`, `listener_name`, and `release_reason`. Reasons are `precheck_uncertain`, `reply_error`, `reply_uncertain`, `not_admitted`, and `handle_new_topic_failed`. Rollback failures are logged only and never block inbound dispatch. If the listener rule is disabled/replaced while the command is running, or the history-poll pass is aborted, the returned decision no longer sends a reply or starts a session; an `allow` that was not admitted still gets a best-effort `not_admitted` rollback.

`reply_and_skip` follows the listener's `replyPolicy.mode`: `thread` replies in the original topic, `chat` replies to the message, and `none` sends nothing. Reply text is rendered as a Card 2.0 card and automatically falls back to plain text when the serialized Lark request exceeds 30KB. A deterministic reply UUID is derived from the bot and message so Lark can deduplicate retries.

```json
{
  "groupMessageListenerOverrides": {
    "oc_example_chat": {
      "mode": "custom",
      "listener": {
        "enabled": true,
        "prompt": "Analyze matched events and reply in the original thread.",
        "replyPolicy": { "mode": "thread" },
        "precheck": {
          "enabled": true,
          "command": ["/usr/local/bin/listener-precheck"],
          "releaseCommand": ["/usr/local/bin/listener-precheck", "--release"],
          "timeoutMs": 3000,
          "shadowOnly": false
        }
      }
    }
  }
}
```

## Summary command

| Field | Description |
|------|------|
| `summaryRange` | How much history `@bot /summary` reads. `limit`: last N messages in regular groups, default 50; `sinceHours`: last N hours in regular groups, default 24. `0` means no limit on that dimension. Topic groups always read the current topic |
| `summaryMemory` | Off by default. When on, `/summary` writes the summary as a "problem solved" record appended to a memory file; later sessions can reuse the earlier conclusion when the key conditions match exactly |
| `summaryMemoryPath` | Memory file path, default `summary.md`. Relative paths are resolved from the current project root |

```json
{
  "summaryRange": { "limit": 50, "sinceHours": 24 },
  "summaryMemory": true,
  "summaryMemoryPath": "docs/summary.md"
}
```

- Only an explicit `@bot /summary` triggers a summary; keywords never do. The Dashboard "/summary range" settings write these fields.
- If there was an earlier `@same bot /summary`, this one only covers messages after it.
- With `summaryMemory` on, text after `/summary` marks the starting point: the summary starts at the most recent message containing that text. If it isn't found you get an error rather than a wider range. Such an explicit starting point can be older than `sinceHours`, so leave it out if you don't want old content read. With `summaryMemory` off, the text only tells the model what to focus on.
- If the sandbox is on and the memory file is outside the working directory, add its **existing parent directory** to `sandboxPaths.readWrite`, or the sandbox will block the write.

> `contentTriggers` (old keyword / regex triggers without @) no longer has any effect and is only parsed for compatibility with old files. Use `summaryRange` instead.

## Spend and budget {#budget}

botmux can estimate each bot's spend (in CNY) from token usage and send a DM when monthly spend crosses a budget line.

```json
{
  "pricing": {
    "usdCny": 7.2,
    "models": {
      "my-gateway-model": { "input": 3, "output": 15, "cacheRead": 0.3 }
    }
  },
  "budget": {
    "monthlyCny": 500,
    "alertThresholdPercent": [50, 80, 100]
  }
}
```

**`pricing`: how cost is calculated**

| Field | Description |
|------|------|
| `usdCny` | USD to CNY exchange rate, default 7.2 |
| `models` | Your own model prices, added to or overriding the built-in table. Keys are model names or model family prefixes (e.g. `claude-sonnet-4`). Prices are in **USD per 1M tokens**: `input` and `output` are required, `cacheRead` and `cacheWrite` are optional and fall back to the `input` price |

- Cost is only calculated when `pricing` is set. `{ "usdCny": 7.2 }` is enough to use the built-in table (common Claude, GPT and Gemini models).
- Models found in neither the built-in table nor `models` are not priced; botmux never guesses a price.
- Spend accumulates from when you turn it on; earlier usage is not counted.

**`budget`: monthly budget**

| Field | Description |
|------|------|
| `monthlyCny` | Monthly budget (CNY), must be positive. Missing or invalid turns the whole budget feature off |
| `alertThresholdPercent` | Alert lines (percent), default `[80]`. Each line alerts at most once a month; crossing several at once sends one alert, for the highest line |
| `hardStop` | Default `false`. `true` currently only adds a 100% alert line. It **does not block new tasks**; pause sessions yourself once over budget |

- Alerts are sent by DM to the primary admin set in `ownerOpenId`. Without `ownerOpenId` they only go to the log.
- Spend is counted per calendar month (UTC) and resets on the 1st.
- The budget relies on the amounts `pricing` produces: without `pricing`, spend stays at 0 and no alert ever fires.

## Voice

| Field | Description |
|------|------|
| `voice` | This bot's voice engine config, merged field by field over the global `voice` in `~/.botmux/config.json`. With usable voice credentials, answer cards get a "🔊 Voice summary" button. See [Voice summary](/en/voice) |

## Lark meeting agent {#vc-meeting-agent}

A Lark-connected bot **can be invited into video meetings by default** (core-only `apiOnly` bots excepted). It listens in, syncs the transcript, and, depending on its meeting role, posts text or speaks in the meeting.

**Prerequisites**: the app needs `vc:meeting.bot.join:write` (join / leave), `vc:meeting.meetingevent:read` (read meeting events) and `vc:meeting.message:write` (in-meeting text), plus `vc:meeting.bot.realtime:write` for realtime voice; the event subscription must include `vc.bot.meeting_invited_v1`, `vc.bot.meeting_activity_v1`, `vc.bot.meeting_ended_v1` and `vc.meeting.participant_meeting_joined_v1`. Missing scopes are logged as an error at startup and DMed to the admin; event subscriptions can't be queried through any Lark API, so the daemon only reminds you to check them, and a missing event just means no meeting pushes arrive, with no error.

**How to use it**:

1. Invite the bot from a Lark video meeting.
2. The bot DMs the owner (or `vcMeetingAgent.attentionTargetOpenId`, if set) a confirmation card, valid for 30 minutes by default (`inviteTtlMs`).
3. After confirmation the bot joins and creates a meeting listener group that syncs the transcript; set `vcMeetingAgent.listenerChatId` to use an existing group instead.
4. What it does in the meeting is decided by meeting roles, see the next section. To let someone give the bot instructions while it listens to the meeting, use `/vc-auth @member` (`/vc-auth revoke @member` to undo, `/vc-auth list` to view).
5. To prepare ahead: send `/vc prepare <meeting link or number>` in a regular group to make it the meeting prep group, add background and pre-read docs there, and the same Agent session is reused once the meeting starts (see [Slash commands](/en/slash-commands)).

**Speaking in the meeting**:

- Text and voice are **sent directly by default, without per-message approval**. For per-message approval, set `textOutputPolicy` / `voiceOutputPolicy` to `approval` under `vcMeetingAgent.meetingConsumer`; `deny` turns that channel off.
- Realtime voice is on by default but only connects when the bot actually needs to speak; turn it off with `vcMeetingAgent.realtimeVoice.enabled: false`. Speaking also needs the realtime scope above and in-meeting AI speaking permission; without them it fails with a clear warning and never sends audio.
- Speech is synthesized with the engine configured for [voice summaries](/en/voice) (MiniMax, Volcengine / Doubao, and others).

**Turning it off**:

- One bot: `"vcMeetingAgent": { "enabled": false }` in `bots.json`, or turn off **Receive meeting events** for that bot under **Global Settings → Meeting Agent → Meeting Listener → Meeting role presets → Per-bot meeting switches**.
- The whole machine: Dashboard **Global Settings → Meeting Agent → Meeting Listener**, turn off **Allow meeting listener features on this machine** (`vcMeetingAgent.enabled: false` in `config.json`). Meetings already running usually finish naturally.

## Meeting roles

When the bot is invited into a Feishu video meeting, it can act in a "meeting role", such as syncing key information, taking minutes or facilitating. Manage roles in Dashboard "Global Settings → Meeting role presets":

- Presets are shared by all bots: whichever bot is invited runs the selected role, so presets don't name an executing bot.
- Built-in templates: Important information sync, Meeting minutes and action items, Meeting facilitator, Solution review and risk challenge, Interview and requirement insights. "Use this template" makes an editable copy; later template updates don't touch your copy.
- "Per-bot meeting switches" let you turn off meeting events for a bot or pick its default role.

A role has two independent output settings:

| Setting | Values |
|------|------|
| `responseMode` | `silent`: automatic output is never posted to the group; `listener_thread`: may post to the meeting listener group (needs the `listener.output.request` capability) |
| `listenerDelivery.placement` | `auto` (default): follow the current session's group / topic; `chat`: post each update as a top-level group message; `topic`: the first update becomes a fixed topic and later ones reply in it |

In `listener_thread` mode the agent decides whether there's anything new worth posting; botmux only posts the text it chooses to publish, and nothing on malformed output.

You can also write roles by hand in one bot's `vcMeetingAgent.meetingConsumer.consumerProfiles`; that bot then stops using the shared presets. Hand-written roles need `agentAppId` to say which bot executes them:

```json
{
  "id": "important-sync",
  "agentAppId": "cli_your_agent_app_id",
  "label": "Important information sync",
  "role": "important-information-sync",
  "instructions": "Keep listening and only publish new information that matters to collaborators in the group: confirmed conclusions or decisions, status changes, clear blockers or risks, and items people need to know or act on. Ignore discussion, repetition and unconfirmed guesses. Each time, publish only what is new since last time.",
  "filter": { "activityTypes": ["transcript_received", "chat_received"] },
  "responseMode": "listener_thread",
  "listenerDelivery": { "placement": "topic" },
  "capabilities": ["listener.output.request", "meeting.read"]
}
```

Add the role id to `defaultConsumerIds` and set `defaultMode` to `agents` to enable it by default when a meeting starts; otherwise enable it from the selection card shown during the meeting.

## Session environment (global and per-bot layers) {#session-env}

![Dashboard session environment view](/img/session-env-dashboard.png)

A session's environment is built up layer by layer in this order; later layers override earlier ones:

| Order | Layer | Stored in | Notes |
| --- | --- | --- | --- |
| 1 | Inherited baseline | — | The daemon's own environment, with sensitive entries removed (Feishu app credentials, `GITHUB_TOKEN`, etc.) and filtered by `envPolicy` |
| 2 | Global layer | `sessionEnv: { "set": {…}, "unset": […] }` in `~/.botmux/config.json` | Applies to every bot |
| 3 | Bot layer | This bot's `env` (set) and `envUnset` (remove) | Overrides the global layer |
| 4 | botmux reserved | Fixed list | `BOTMUX*`, `LARK_APP_*`, `SESSION_DATA_DIR`, `TMPDIR` / `TMP` / `TEMP`, etc. Injected last; no layer can change them |

**Managing it in the Dashboard**: the global layer is in "Global Settings → Session environment", the bot layer in "Bot Config → Advanced → Launch environment → Session environment". The table lists each variable's name, effective value and source (host / global / this bot). You can set, override, remove, or restore inheritance, and paste many at once. By default only variables changed in this layer are listed; inherited ones collapse into a "N inherited, expand" row. Credential-like values are masked; only the local owner can reveal them.

**When it applies**: new sessions, no daemon restart needed. Running sessions keep the environment they started with; the page lists sessions "still on the old environment", and restarting them picks up the change. To see what a running session's CLI actually got, use "More → View session environment" in the session drawer (read-only, masked, Linux only).

Rules:

- Within a layer, a variable is either "set" or "removed". "Restore inheritance" deletes this layer's entry, so the value falls back to the layer below.
- `PATH` and `HOME` can be overridden but not removed.
- A layer's sets and removes together are capped at 4 KB (tmux limits single command length). Saving more is rejected; an old config that's already over can always be made smaller.
- For tmux / zellij / zmx / hc sessions, removal is the last step of session startup, so same-named variables from the tmux server's global environment or shell startup files are removed too.
- With lark-cli app binding on, botmux takes over `ZDOTDIR` / `BASH_ENV`; with trigger-user auth on, also `GIT_ASKPASS` / `GIT_CONFIG_*`. These can't be set or removed on that bot.
- No migration needed: `env` is the bot layer's "set". Without `envUnset` / `sessionEnv`, everything works as before.
- riff / mojo sessions don't run on this machine; only this bot's `env` goes with them, and the global layer and removals don't apply.
- Env set in a CLI's own config file (e.g. Claude's `~/.claude/settings.json`) is injected by the CLI after it starts and isn't affected by removal.

**tmux server global environment**: a tmux server freezes a global environment when it starts, and every new pane inherits it. Below "Global Settings → Session environment" you'll see the default server and the `tmux -L botmux` server used for managed sessions. The local owner can remove a variable from a server's global environment (with confirmation); it only affects panes created afterwards. To remove something for good, use "remove" above.

### Strict process environment (opt in) {#strict-env}

By default (no `envPolicy`, or `{ "mode": "inherit" }`) the host environment is inherited, minus known sensitive entries. Strict mode only lets through an exact allowlist of names:

```json
{
  "envPolicy": {
    "mode": "strict",
    "inherit": ["HTTPS_PROXY", "NODE_EXTRA_CA_CERTS", "TOOLCHAIN_ROOT"]
  },
  "env": { "OPENAI_API_KEY": "<this bot's model credential>" }
}
```

| Layer | Rule |
| --- | --- |
| System baseline | `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, temp dirs, locale, terminal and XDG paths, etc.; full list in `src/core/env-policy.ts` |
| Extra inheritance | `inherit` takes exact names only, no wildcards. Proxies, CAs, toolchains and model auth must be listed here or set in this bot's `env` |
| This bot's injection | `env` overrides inherited values of the same name and only goes into this bot's sessions |
| Internal identity | botmux injects session, owner and other internal variables last; `BOTMUX*`, `__OWNER_OPEN_ID`, `CODEX_HOME` and the like can't be forged through `env` or `inherit` |

Adapter variables such as `TRAE_HOME` and `CLI_EXTRA_ARGS` aren't inherited automatically in strict mode either; list them in `inherit` or set them in `env` if you need them.

How to set it:

- Dashboard: "Inherit host environment" above "Bot Config → Advanced → Launch environment → Session environment".
- CLI: `botmux env-policy set '{"mode":"strict","inherit":["HTTPS_PROXY"]}'` (pick the bot with `--bot`); `unset` restores the default.
- Feishu: `/botconfig set envPolicy {"mode":"strict"}`.

Bad formats, unknown fields and reserved names are rejected outright, never silently downgraded.

**When it applies**: on the next cold start of a session. Offline CLI edits only change the file; the daemon reads it on its next start. When the daemon restarts and restores sessions whose policy no longer matches, it closes the old session first and starts fresh; if it can't confirm the old one is gone, it refuses to start. Environment a CLI has already read can't be revoked.

**Coverage**: strict mode covers PTY, tmux, zellij, zmx and hc sessions started by botmux, plus local Codex / TraeX App Servers and helper processes such as title generation. tmux / zellij / hc no longer load the `launchShell` startup files and launch the CLI with a clean environment, so PATH, nvm, mise and the like must come from the baseline or your explicit config. `TERM` defaults to `xterm-256color` when missing.

**Not supported**: Herdr, Riff, Mojo, Forge launch mode, adopted external processes and external App Servers can't provide the same isolation yet; strict mode refuses them. Config and credential files the CLI reads itself, file permissions and cloud accounts are outside this policy.

**With a network policy**: if `sandboxNetworkPolicy` is also set, proxy variables (`HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` and lowercase forms) must also satisfy the table below. Strict inheritance only decides whether a variable reaches the CLI; it doesn't grant network access.

| Network config | Proxy variables |
| --- | --- |
| No network policy; or `proxyMode` unset and both public and private are `allow` | Not rejected by the network policy; in strict mode they still need to be listed in `inherit` or set in `env` |
| `proxyMode` unset and either zone is `block` / `allowlist` / `denylist` | Any non-empty proxy value refuses to start |
| `proxyMode: "reject"` | Any non-empty proxy value refuses to start |
| `proxyMode: "trusted-egress"` | Explicitly allowed proxies may stay; network rules must allow the proxy's IP and port, and the final targets are governed by the proxy's own ACL |

General proxy delegation in this table applies only to ordinary sessions. A frozen protected HTTP egress policy explicitly rejects `trusted-egress` and task proxy variables; adding that mode repeatedly cannot resolve the error. Model connections must use the protected model bridge, currently supported only by Codex. See [network sandbox documentation](sandbox.md).

`trusted-egress` neither creates a proxy, grants environment variables nor guarantees the CLI uses it. Authorizing an exit does not restrict destinations behind it. If a model requires a proxy, do not simply remove its `inherit` grant to pass validation: explicitly trust the exit and configure endpoint rules plus deployment-layer ACLs, or first establish direct model authentication, permitted destination CIDRs/ports and DNS. Persistent backends such as tmux, adopt and external App Servers remain rejected regardless of `trusted-egress` or `envPolicy`.

The network policy itself requires Linux, the local PTY backend and `sandbox: "oncall"`. See [File and network sandbox](/en/sandbox).

## Auto-maintained fields (don't edit)

botmux writes these itself. They're listed here so you can read the file:

| Field | Description |
|------|------|
| `defaultOncallAutoboundChats` | Groups already auto-bound by `defaultOncall`. Once recorded, a group is never auto-bound again, even after unbinding |
| `noCardChats` | Groups where `/card off` turned off the live card |
| `noPinStreamingCardChats` | Groups where `/card pin off` turned off live card pinning |
| `noCotChats` | Groups where `/cot off` turned off the thinking message |
| `chatReplyModes` / `chatMentionModes` | Per-group settings written by `/reply-mode` and `/mention-mode` |

### Grant store (`grants.sqlite`) {#grant-store}

Per-person talk grants are not kept in `bots.json` but in `<data dir>/grants.sqlite` (default `~/.botmux/data/grants.sqlite`): `chatGrants`, `globalGrants`, and their message quotas and expiry. This keeps `bots.json` from growing every time several bots create a group together.

- At daemon startup, if `bots.json` still has these fields (left from before an upgrade, or written by hand), they're merged into the grant store and removed from `bots.json`; for the same entry the store wins. Before the first removal, the whole `bots.json` is backed up as `bots.json.bak-grants-v1`.
- Grants are only reclaimed automatically when they **expire**: at daemon startup and every hour after. To revoke early use `/revoke` or the grant card.
- In multi-replica mode (`BOTMUX_COORDINATION_MODE=primary`) grants stay in `bots.json`. Don't switch back and forth between modes: after switching to primary, grants in the grant store are not read.

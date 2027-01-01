# Slash Commands

Just send these commands directly in a topic, and the daemon intercepts and handles them. Only the allowlisted commands in the [passthrough section](#-passthrough-to-the-underlying-cli) are forwarded verbatim to the underlying CLI; any other `/xxx` the daemon doesn't recognize is treated as ordinary conversation text and relayed as a normal message. Send `/help` anytime to view the full list.

## 📌 Session Management

| Command | Description |
|------|------|
| `/repo` | When a repository is pending selection, start with the default workingDir; if a session is in progress, pop up the project selection card |
| `/repo <N>` | Switch to the Nth project from the last scan |
| `/repo <path\|project name>` | Directly specify a path or a top-level project name under workingDir |
| `/repo wt <number\|project name\|path> [branch]` | Create a worktree from the remote default branch and open the session in it; without a branch, a semantic name is generated |
| `/cd <path>` | Switch the working directory and restart the CLI process |
| `/status` | View session info (uptime, terminal address, etc.) |
| `/models` | Top-level messages select the bot default model and supported reasoning effort for new sessions (admins only). Effort follows the model and can be reset to the CLI default. Incompatible pairs preserve the previous settings. Within an existing topic, selecting a model while idle explicitly pins it to that topic (source: card), forwards the native command and restarts only when no higher-priority launch choice shadows the pin; otherwise it saves the pin and reports the actual launch settings. Codex threads shared via existingAppServer are an exception. The picker lists only visible models from the thread’s provider. A selection updates the idle thread for subsequent turns on both desktop and Lark without pinning or restarting the CLI. A failed lookup never substitutes built-in choices. If the update is unconfirmed, check Codex before retrying. Other adopted sessions, remote backends and sessions already moving or restarting reject application. Managed local TraeX topics also save model-specific session effort; use Apply and reload session when idle to restore the original conversation with that effort. This leaves bot/CLI defaults intact and stops the session background terminal tasks. Each model option displays load: native local TRAE CLI uses the catalog percentage, including values above 100%. Missing data, failed queries, and other CLIs show unknown load. This is a snapshot; reopen /models to refresh. Load does not affect model or effort validation. |
| `/modelpin <model> [effort]` / `/modelpin --follow-bot` | Pin the current topic model and optional effort, or remove its pin. Requires command operator permission; never creates a session. Pins participate in launch settings across resume, restart and Codex `/clear`; dispatch/trigger overrides retain priority and the UI reports their actual launch settings. Setting while idle restarts the CLI; busy sessions apply the saved setting at the next launch. Clearing restores the existing group-snapshot → bot-default resolution order. Omitting effort retains an existing pin effort only for the same model; later session effort choices update a matching pin. Clearing an unpinned topic has no side effects. Dashboard supports single-session and atomic per-bot clearing including closed sessions; busy refusals list blocking sessions and reasons, with a later retry and no partial commit. |
| `/tag [status\|resend\|clear]` | Show the current read-only attribution tag. `resend` uses the stored option snapshot to post a replacement with a fresh nonce after the 14-day edit window or withdrawal; `clear` removes the tag. Existing sessions only; never creates a session. |
| `/lane status` | Inspect your isolated principal lane, including its branch, worktree, dirty state, and unpushed commit count (available once the [XPI experimental switch](/en/global-settings#xpi) is on) |
| `/lane close` | Safely close your isolated principal lane: refuses while work is running/queued or files are uncommitted, pushes unpublished commits before cleanup, and never auto-merges or deletes the branch |
| `/retry` | Retry the most recent failed or interrupted turn (10s cooldown) |
| `/rewind [n\|n confirm]` | Roll the session context back: no args lists recent checkpoints; `n` previews and `n confirm` truncates the context to before turn n. Claude Code only; the transcript is backed up first and the next message cold-starts from the rolled-back context |
| `/idlecompact [on\|off\|minutes]` | Idle auto-compact for this session: once on, `/compact` is sent after the CLI idles for N minutes (default 55, 1–59), while the 1h prompt cache is still warm; skipped below 100k context tokens. Running background tasks (a CI watcher, say) do not hold it back: they keep running and still report in. While a question is waiting for an answer or an authorization is pending the session is not compacted, and the idle time starts over afterwards. In Claude Code sessions the cache is timed from the last actual request (a background-task wake or a scheduled fire counts), and a missed stretch is compacted later once a new request warms the cache again. No argument shows status; same setting as the live card's "⏲️ Idle auto-compact" button. Supported on Claude Code, Codex on the tmux/hc backend without RPC input, and the Qoder CLI (except remote-runner/adopted sessions). A bot or the whole machine can turn it on by default and tune its notices, see [`idleAutoCompact`](/en/global-settings#idle-auto-compact) |
| `/queue <text>` | Codex App live sessions: submit a separate turn after the active task, or start immediately when idle. Multiline plain text supported; rich text and attachments are not supported yet. Requires conversation permission (canTalk: operators and members authorized to talk in the session may use it; explicit restrictions such as grant command limits still apply). Missing/unready sessions and other CLIs are explicitly rejected. When per-user trigger-user credentials are enabled, the turn identity is refreshed before admission; later messages may overwrite the single credential slot, so a waiting turn may still see bytedcli/lark-cli turn-mismatch rejection and require retry. |
| `/stop` | Interrupt the current turn while keeping the session; same as the streaming card's Stop button |
| `/restart` | Restart the CLI process (preserving the session context) |
| `/close` | Close the session and send a recoverable card (including the CLI's own resume command). A later message starts a new session |
| `/resume [session id]` | When this topic/chat has **no session**, resume a closed one: no argument resumes the latest one closed here; an id from elsewhere is copied here like `/fork` (full context, original untouched; fork-capable CLIs only; closed Codex / TraeX sessions must be resumed where they were). **With a session**, it goes to the CLI's own `/resume` unchanged. Anyone who can talk to the bot may use it; cross-location copies are keyed by the session id (visible only in the original chat, not guessable), the same trust level as `/fork` |
| `/dismiss` | After confirming on a card, closes all of this machine's bot sessions in the group, then disbands the whole group. In a dedicated session group: top level only, by the creator with operator permission. In an ordinary or topic group: needs operator permission, and the bot must own the group as its only bot; otherwise it replies that it has no permission and closes nothing. Code and worktrees are kept; not supported in DMs or adopted sessions. To keep the chat, use `/close` |
| `/cleanup-wt <ID>` | Retry a persisted worktree cleanup after a final removal failure; revalidates authorization, active sessions, worktree identity, and safety state before deleting |
| `/fork <task>` | Copy the current session's context into an independent topic in the same chat. If the source is busy, the request waits until it is idle. Send a new command if BotMux restarts while a fork is queued. Works in DMs, topic groups, and session topics in regular groups. In a dedicated Antigravity session group, the top-level command message is the topic root for the queue notice, execution card, and result. [Supported sessions and examples](#fork-session) |
| `/btw <question>` (Codex App) | Ask a short text question using the context of a running local Codex App session. Anyone who can chat with the bot there can use it, subject to the chat's command restrictions, content rules, and message quota. Codex answers in a temporary branch while the main task can keep running. The answer is posted under the command message. After a Botmux upgrade, a session still attached to an old runner needs a session restart to enable this command. |
| `/btw <question>` (Antigravity) | Ask a side question in a local interactive session and receive the answer in a thread under the command. It uses the current session context while the main task can keep running. The side question and answer have their own transcript. |
| `/forklist` | Re-post the current session's forked-task panel with live/closed status and links to the child topics |
| `/rename <title>` | Rename this Botmux session and sync the running Codex/Claude native session name; with `bareRenamePassthrough` on, a bare `/rename` in a Claude Code session lets Claude name it |
| `/fork --create <new group name>` | Run this in the source session to copy its context into a new group. You can keep using the source session. [Supported sessions and examples](#fork-session) |
| `/card` | Manually summon the current session's streaming card (can summon and restore live refresh even when streaming is off; in private-card mode, sends a static snapshot visible only to authorized users instead). `/card off` and `/card on` toggle streaming cards for this chat; `/card pin off`, `/card pin on`, and `/card pin status` control the per-chat streaming-card Pin override. `allowedUsers` only (the switch affects the whole chat — Lark has no per-person card view) |
| `/cot` | CoT switch: `/cot off` mutes this chat's thinking and tool activity, `/cot on` restores it, `/cot show` reveals the current turn once while the switch is off, `/cot status` reports the state (bot-level master switch `cotEnabled`, on by default; supports claude-code / codex / traex). `allowedUsers` only |
| `/mention-mode [always\|topic\|never\|ambient\|status]` | The group mention policy: when the bot answers without an @. Querying needs talk access, changing needs operate rights; **regular groups and topic groups** (rejected in DMs and session groups). The four modes and the no-@ exceptions are explained in [Mention Policy](/en/mention-mode) |
| `/assistant [status\|claim\|owner @someone]` | Group ownership in personal-assistant mode (bot config `assistantMode`): no argument shows the group's assistant owner; `claim` claims a group that has no owner (or whose owner left); `owner @someone` lets a bot admin assign the owner. DMs need no claim. See [Personal Assistant Mode](/en/assistant-mode) |
| `/term` | Get the operable (write-enabled) terminal link for this session, delivered privately to the owner (visible-to-you in-chat, falling back to DM in topic/p2p — never exposed in the group) |
| `/quote` | Pop a picker of this chat's topics; choosing one reads that topic's transcript into the current session. This fills a gap in Feishu itself — its quote-reply UI can only reference a single message, never a whole topic. The bot replies with a short acknowledgement (how many messages, time span, subject) and waits for your next instruction |
| `/quote <instruction>` | Same, but runs your instruction as soon as you pick a topic, saving a round trip. The transcript is still injected explicitly labelled as material rather than instructions |
| `/sessions` | List this bot's active topic sessions in the current group and jump directly back to a topic (legacy sessions use a safe locate fallback) |
| `/dashboard [module]` | Open Dashboard control cards in Feishu. Modules: `overview` (cross-bot overview, default), `sessions`, `groups`, `schedules`, `settings` (global settings), `link` (admin home link, same as `/dash`), `help`. Except for `link`, cards are sent to you by DM; the topic only gets a short confirmation. `allowedUsers` only. For the multi-session web view, see [Agent Workbench](/en/workbench) |
| `/dash` | Alias of `/dashboard link`: privately returns the current dashboard admin home URL (for direct local access it looks like `http://<host>:<port>/?t=<token>#/`; with remote access or a reverse proxy configured, the matching address is used instead; requester-only ephemeral card in plain groups, DM in topic groups/topic replies/p2p; allowedUsers only; `/dash` and `/dashboard link` work in groups without an @; no session or worktree is created; re-run after a token rotation to get the fresh link) |
| `/dashboard trae-login [status\|cancel]` | Admin-only native TRAE enterprise login via DM on Linux hosts with flock/setpriv. After authorization, send `/dashboard trae-login complete <requestID> <fullCallbackURL>` only in this bot's DM, then check status. No model or active session is required; expires after 10 minutes and does not log out first. Remote, wrapper, Forge, sandbox and device-isolated environments are unsupported. Sessions sharing TRAE_HOME use the same login. |
| `@bot /project enable\|status\|roles\|disable` | Enable, inspect, configure agent roles, or leave project-group mode in the current ordinary group (owner/allowedUsers only; does not consume a session slot) |
| `@bot /context-sharing on\|on-demand\|strict\|off\|status` | Enable, select lookup policy, disable, or inspect this group's missed-message hint and history lookup (off by default; owner/allowedUsers only; no extra model turn). While on/strict the status appears in reply footers and the live status card; off hides it |
| `/insight` | owner-only: instantly posts a "session insight summary" card for the current session (aggregate metrics + rule suggestions; action-span detail / per-turn reconciliation / conversation replay live on the Dashboard "Insights" page) |
| `/vc prepare <meeting link or number> [--qa auto\|off]` | Use the current regular group as a meeting-prep chat and reuse the same Agent session during the meeting; `--qa` controls in-meeting auto Q&A (default `auto`). Send it from a regular group's chat-scope session; topic sessions are not supported. All `/vc` subcommands are bot-owner only |
| `/vc status [meeting number]` | View meeting-prep records; with a meeting number, show only that meeting |
| `/vc off [meeting number\|all]` | Remove bindings: no argument removes the current group's, a meeting number removes that meeting's, `all` removes every binding |
| `/introduce` | Register the bots in this chat with each other by `open_id`, so they can @-mention one another precisely when collaborating |
| `@bot /summary` | Read the current topic (or the configured regular-group history range) and generate a summary (default: latest 50 messages / 24 hours). If the bot has `summaryMemory` enabled, the summary is appended to the configured memory file (`summaryMemoryPath`, defaults to `summary.md`), and text following `/summary` acts as a hard "summarize only from this message" boundary; when memory is off, trailing text is only a focus hint for this summary |
| `[title] /t [/repo <repo> \| /repo wt <repo> [branch]] [/model <model>] [/effort <level>] [<first task>]` (alias `/topic`) | Force a new topic inside a regular group, declaring the title, repository (or a fresh worktree on it), model, reasoning effort and first task in one message. Newlines are equivalent to spaces; the title goes **before** `/t` (Lark shows the raw message in its topic list and a bot cannot rewrite it); quote paths containing spaces; one bad field voids the whole header and replies with a usage error. A bare `/t` opens topic setup |
| `/th [<first task>]`, `/tw [<first task>]` (same as `/t here …` / `/t worktree …`) | Lifecycle variants: `/th` opens the topic in the **current group session working directory**; `/tw` first creates a deterministically named, multi-bot-shareable worktree from that directory. They combine with a title, `/model` and `/effort`, but **not with `/repo`** (one says "use the current directory", the other names a repo, so the header is rejected). The first task can also be a skill or slash command (`/th /goal …`, `/th /status`, …): it is handled exactly as after `/t`, only in the current group session directory; `/tw` cannot be followed directly by a daemon command such as `/status`, `/cd`, `/close` or `/help` (the worktree does not exist yet, so it replies with a hint). With a title, `/model` or `/effort` in the header, a following `/xxx` is still checked as a header directive, same as with `/t` |
| `/issue` | Open the Issue Board card and claim a botmux platform task in place: pick a repo and botmux creates a group, adds you, binds the platform task and starts the agent. Requires this machine to be bound to the platform, and the invoker to be in the bot's `allowedUsers`; only the invoker can operate the card |
| `/issue status` | Run inside the task group to see which platform task it is bound to and where things stand: platform status / claimant / local binding / whether any status write-back is still stuck in the outbox. Read-only, also limited to the bot's `allowedUsers` |
| `/issue done` | Run inside the task group to **accept the work** and move the task to its terminal state on the platform. An agent can only deliver up to "in review"; marking it done is a human decision. Once done, the platform clears the claim and the task can no longer be released. Also limited to the bot's `allowedUsers` |
| `/issue release` | Run inside the group created when the task was claimed: hands the task back to the platform's todo pool so someone else can take it. The group and session are **not** disbanded — the conversation is kept. Also limited to the bot's `allowedUsers` |

`/sessions` card preview:

![Current-group active topic sessions card](/img/sessions-command-card.png)

See [Session & Topic Model](/en/session-model) for the repository-picker and pinned-directory branches of bare `/t`.

The header directives:

- `/repo <path|project name>` — pin the repository directly, skipping the picker card. Note it takes **exactly one token**: quote a path containing spaces, as in `/repo "~/Code/my project"`.
- `/repo` (no argument) — start right away in the default working directory, the same as the picker card's start-directly button.
- `/repo wt <path|project name> [branch]` — create a fresh worktree on that repository (off the remote default branch) and start the session inside it. The branch may be omitted (auto-named from the title / first task); when given, it is **only taken from the next word on the same line as the repo that looks like a branch name** (`ci/temp_split` and the like), so a Chinese first task is never swallowed, but start a latin first task on a new line. An invalid branch name or an existing target directory is rejected before the topic is opened; if git itself fails, the topic exists and the session waits in repo selection. Resending while creation is still running is told to wait; after failure, send `/repo <path|project name>` or `/repo wt <repo> [branch]` in the topic — the earlier message stays queued.
- `/model <model>` — the model to launch with this time. Only available on CLIs that can actually carry a model in their launch arguments; the rest reject it rather than ignoring it silently.
- `/effort <level>` — reasoning effort (`low`/`medium`/`high`/`xhigh`/`max`/`ultra`), validated against the model this launch will actually use.

The whole message can be written on one line or split across lines — the result is identical:

```text
botmux ops /t /repo botmux /model sonnet check the restart records in the daemon log
```

```text
botmux ops
/t
/repo botmux
/model sonnet

check the restart records in the daemon log
```

With no first task (e.g. `/t /repo botmux`), the CLI boots idle and waits for your next message instead of answering an empty turn.

A few boundaries:

- A header only takes effect on the **first message of a new topic**. To change repository/model/reasoning effort inside a running topic, send `/repo`, `/model` or `/effort` on their own; use `/rename` to change the title.
- The header's `/repo wt` does not accept the numeric form (numbers only mean something on the picker card); the in-session `/repo wt <N|project name> [branch]` still does.
- A standalone mid-session `/repo` still takes the rest of the line, unlike the single-token rule inside the header.

Codex capacity recovery is **off by default**. Administrators can enable it with `/botconfig set codexCapacityRecovery on` and disable it with `/botconfig set codexCapacityRecovery off`. When enabled, managed Codex and Codex App Lark sessions automatically continue explicit model-capacity failures (`server_overloaded`) after 15 seconds and, if needed, another 45 seconds. Each continuation appends a recovery input to the native session (at most two per task); these inputs may remain in model context, and disabling recovery does not delete history. An opted-out pending recovery is saved as cancelled with one notice, so re-enabling recovery or restarting does not revive that old task. Detection is not specific to modelhub and does not guarantee a quick recovery. Continuations resume existing progress instead of replaying the original task. New input, `/stop`, or closing the session cancels the previous recovery. After a process restart, pending or unconfirmed recovery stops and requires manual continuation. Already running work can still deliver a successful result, but a late capacity failure will not trigger another automatic continuation, avoiding replay of a cancellation that could not be saved. After two unsuccessful continuations, the failure card offers a manual retry. Generic 503 and stream errors (governed separately by `codexTransientRecovery` below), authentication and rate-limit errors retain their existing behavior, as do adopted, HTTP and meeting-receiver sessions.

Codex gateway transient-failure recovery is also **off by default** and independent of capacity recovery: `/botconfig set codexTransientRecovery on` enables it and `off` disables it, without restarting the session: turning it on applies from the next user message, and turning it off stops a pending wait at its due time with one notice. When enabled, Codex and Codex App Lark sessions that hit a model-gateway/upstream 5xx (such as `503 Service Unavailable`) or a dropped connection automatically continue after 15, 30, 60, 120 and 240 seconds — at most five times. No failure card is shown while continuations are pending; any successful continuation ends recovery silently, and only after five unsuccessful continuations is a single failure card posted. Continuation, cancellation and restart behavior match capacity recovery; at most five recovery inputs are appended per task. With both switches on, capacity errors also use this five-step ladder.

Bot-sent messages received by an automatic listener have a separate `codexListenerTransientRecovery` switch, **off by default**, which administrators can change immediately with `/botconfig set codexListenerTransientRecovery on|off`. It adds the transient-failure recovery above only to those listener turns on Codex CLI, including a native failed terminal that carries only `internal_server_error` and no HTTP status. Each continuation stays bound to the original message's app, chat, listener configuration revision and sender-bot identity; changing the listener configuration revokes the old turn's recovery. Ordinary inputs, Codex App and scheduled tasks gain no recovery from this switch. Authentication, invalid-request, rate-limit and exhausted-quota errors still fail immediately.

### Fork the current session from Lark {#fork-session}

In the source topic, send `/fork List regression cases from our discussion`. The new topic inherits the conversation and runs “List regression cases from our discussion” as its first task. You can continue working in the original topic. To continue in a separate group, send `/fork --create Regression testing` in the source session, then send the task in the new group.

Both forms support the Claude family (Claude Code, Seed, Relay), Grok, Codex / TraeX in terminal mode, Antigravity in local terminal mode, and Codex sessions connected to a shared App Server. For a shared App Server source, the fork is created on the server from the source thread's last finished turn; if that thread is running a turn on the server (for example from Codex Desktop or another client), `/fork` replies that the source is busy and asks you to resend after the turn finishes, and the attempt is not queued. Local Codex App sessions, Codex / TraeX in Hybrid RPC mode, and other pure-remote backends do not support forking; threads imported from an external Codex App with `/adopt` stay outside the fork boundary.

BotMux added native Antigravity forking in **v3.57.0**. Use the local agy terminal transport. Antigravity forking is unavailable with ACP, a remote backend, or the `scratch` sandbox. Inside the agy terminal, plain `/fork` copies the current conversation, and its optional argument is a target project ID. To assign a task to the copy, send `/fork <task>` in the Lark topic.

### Rename a session, pick a CLI for a new session (`/rename`, `/cli`) {#rename-cli}

Both are available by default and need operate permission (admins / `allowedUsers`, or opened up through `canTalkDaemonCommands`).

- **`/rename <title>`**: send it in an existing session to rename the Botmux session (the Dashboard and the `/sessions` list follow); a running Codex / Claude Code session also gets its native session name updated. The Lark group and topic names don't change.
- **`/rename` (no title)**: by default you get the usage reply. Turn on "Let the CLI name the session on a bare /rename" under Dashboard → Bot config → Slash commands (`bareRenamePassthrough` in `bots.json`, or `/botconfig set bareRenamePassthrough on`), and in a Claude Code session (adopted sessions included) the bare `/rename` goes to Claude as is, and Claude names the session from the conversation. Only Claude's own session name changes; the Botmux session title stays. If Claude Code isn't running you get a note that it can't name the session; other CLIs still get the usage reply.
- **`/cli <cliId>`**: picks the CLI only for a session **whose CLI hasn't started yet** — for example, send `/cli codex` as the first message of a new topic, then send the task, and that session runs on Codex while the bot's default CLI stays the same. For `cliId` values see [Supported CLIs](/en/adapters#supported-clis--agents). Program names and short aliases work too, in any case: `/cli cc` or `/cli claude` picks Claude Code, `/cli omp` Oh My Pi, `/cli agy` Antigravity. A full `cliId` always wins, so `/cli codex` picks Codex rather than Codex App, which also runs `codex`. When an alias names several CLIs (`trae` is both TRAE CLI generations) nothing is picked and the reply lists the candidates to send instead. A bare `/cli` lists every CLI you can pick and its aliases. It is refused when the session already has history or a running CLI, for adopted sessions, for queued sessions, when the bot sets `env`, when it uses the Riff backend, when you pick `riff`, or when the chosen CLI doesn't work with the bot's zero prompt injection (`promptInjection: "none"`) or `codexRpcInput`. `/cli` is not listed in `/help`.

## Group manager (Agent tool)

In a regular group, mention the target bot and ask it to run `botmux manager set`, `botmux manager clear`, or `botmux manager status`. The built-in `botmux-chat-manager` skill calls session-scoped IPC; this is not a daemon `/manager` slash command.

**Off by default, enabled per bot**: turn on "Group manager (default responder)" under Dashboard, bot configuration, session & mention policy (or `/botconfig set chatManagerEnabled on`). Only then does the bot expose the in-session tool and allow `set`. Turning it off stops un-@ answering and blocks `set`, but it never changes the group name or description; `clear` and `status` stay available and the saved manager record is kept (re-enabling restores it).

Mutations require the current human sender to explicitly authorize the action and belong to the target bot's administrator allowlist. A session owner, bot, scheduled task or stale turn is not a substitute. Only the current regular group is supported, excluding automatically managed session groups.

Managers answer talk-authorized top-level messages without a mention, yielding when another member is addressed (@all is not a handoff). The bot name is appended to the group title; clearing preserves manual renames. Existing ambient, never and reply-mode settings remain independent. Manager ownership is a group-level handoff, not a new mention mode or a guarantee that no other bot replies.

**Whether manager-answered messages open a topic**: off by default, so a top-level message the manager answers without an @ still gets a flat reply. In a regular group whose reply mode is `shared`, turn on "Open a topic for group-manager messages" in the same Dashboard section (or `/botconfig set chatManagerSharedTopic on`) to put the reply in a topic under that message, the same as a top-level message that @-mentions the bot. It is still the one group session; Group manager must be on; other reply modes are unaffected. Whether follow-ups inside that topic need an @ still follows the group @ policy: with the default "Require @" they do, while "No @ inside topics", "No @ anywhere" or "No @, yield" allow mention-free follow-ups.

![The Dashboard switch for opening a topic for group-manager messages](/img/chat-manager-shared-topic-dashboard.png)

Clear the old manager before setting the new one. Each manager-specific mention-free decision verifies the remote description marker with no stale fallback and requires local administrator opt-in. Description overflow is rejected without truncating human text.

Lark has no cross-host conditional writes: concurrent claims are not strongly consistent. After network failures or `chat_update_unconfirmed`, inspect status before retrying. Local records are stored under `chat-managers/` in the data directory with mode 0600; include them in backups.
## 💬 Reply Mode (`/reply-mode`)

Controls how the bot opens a session when @mentioned. No argument (or `status`) shows the current mode; changing it needs `canOperate`, viewing needs `canTalk`. In group chats you must @ the target bot (in multi-bot groups, @ the specific bot). Only regular groups and 1:1 DMs are supported; topic groups need no setting (they're already topics) and the command is rejected there.

**DM (1:1)** — the mode applies to **all of this bot's DMs** (bot-level global config, not per-chat), but different users' DMs with the bot still keep isolated sessions. The modes are `chat` / `topic` / `group` (`new-topic` is a compat alias of `topic`):

| Command | Description |
|------|------|
| `/reply-mode` `/reply-mode status` | Show the current DM session mode |
| `/reply-mode chat` | Each 1:1 DM is one flat continuous session — all messages in that DM share one session (**default**) |
| `/reply-mode topic` `/reply-mode new-topic` | Each **top-level** DM opens its own session/thread; replies inside an existing thread continue that thread's session |
| `/reply-mode group` | Each **top-level** DM births a dedicated user+bot session group hosting the conversation (AI-generated name; after the session closes a new message starts a fresh one — use the close card's "Resume session" or `/resume` to continue; see `p2pMode=group`) |

`shared` / `chat-topic` rely on native group topics and are rejected in DMs.

**Regular groups** — how top-level @mentions open sessions (per-chat override, higher priority than the dashboard default):

| Command | Description |
|------|------|
| `/reply-mode` `/reply-mode status` | Show the current group reply mode and where it comes from (bot default / group override) |
| `/reply-mode inherit` | Clear this group's override and follow the bot default again (aliases `default` / `reset` / `clear`) |
| `/reply-mode chat` | One continuous group session (all top-level @mentions share it) |
| `/reply-mode chat-topic` | Flat at top level, native topics each get their own session |
| `/reply-mode new-topic` | Each @mention opens a new topic and its own session |
| `/reply-mode topic` `/reply-mode shared` | Topic UI but a shared session (`topic` is a compat alias of `shared`) |

The group-level setting overrides the dashboard "Bot Config → Regular Group Mode" default. An explicit setting is kept as an override even when it equals the current default (later default changes do not affect this group); use `/reply-mode inherit` to follow the default again. You can also pick it per bot in the dashboard under "Groups → Manage". Setting a new mode requires confirming the chat is a regular group; status and clearing are not gated.

`/substitute [status|on|off]` — show or toggle **substitute mode** for the current group (owner-only to change).

## 📢 Mention Policy (`/mention-mode`, regular and topic groups)

`/mention-mode always|topic|never|ambient` switches this chat's policy; `/mention-mode status` (or no argument) reports it. Regular groups and topic groups are supported; DMs never need @, and `/group` session groups reject the command. Querying needs only talk access; changing needs operate rights (`allowedUsers`).

- `always`: @ required to get an answer (default); `topic`: replies inside the bot's own topics skip @; `never`: no @ required anywhere in the group; `ambient`: no @ required, but the bot yields when a message explicitly @-mentions someone else.
- Skipping @ never skips the permission gate, and a set of no-@ exceptions still applies (in-topic replies, substitute triggers, the message listener, and more) — see [Mention Policy](/en/mention-mode) for the full semantics.

## 📑 Chat Tabs

| Command | Description |
|------|------|
| `/tabs` / `/tab` / `/tabs list` | List every tab in the current chat and its Tab ID (`/tab` is a compatibility alias) |
| `/tabs add <url> [name]` | Add a URL tab (owner or authorized operator required) |
| `/tabs rename <tab_id> <name>` | Rename an editable URL or document tab |
| `/tabs delete <tab_id>` | Delete an editable URL or document tab |
| `/tabs sort <tab_id> ...` | Reorder tabs; the command must include every Tab ID returned by `/tabs` |

Built-in Lark tabs are read-only through OpenAPI, though they must still be included when sorting. If the chat only allows its owner and administrators to manage tabs, the bot also needs that chat-level privilege.

AI agents and background scripts should use the CLI instead of sending a slash command into the chat:

```bash
botmux tabs add "https://example.com/project/releases/2026" \
  --name "Project release" --json
```

The CLI resolves the bot and chat from the current `BOTMUX_SESSION_ID`. Use `--session-id` outside the current process tree or `--chat-id` to override the destination. `add` is idempotent by URL: an existing page tab is reused and renamed when needed. This works for merge requests, project boards, release pages, and other automation scenarios. Background callers can also use `botmux tabs list|update|remove|sort`.

## Change Reasoning Effort in a Codex App Session

Send `/effort low|medium|high|xhigh|max|ultra` in an existing Codex App session. Available levels are validated against the current model's advertised capabilities. The command saves settings for future turns without adding a model message or interrupting the task.

**Updating the active turn requires explicitly enabling the experimental Codex `step_model_switching` feature.** In the verified Codex 0.160 / 0.162.1 versions, it is UnderDevelopment and off by default; Botmux does not enable it automatically. To opt in, merge the following into the `CODEX_HOME/config.toml` actually used by this session's app-server, then use it after the next app-server start (if `[features]` already exists, add or update only this key):

```toml
[features]
step_model_switching = true
```

With the feature disabled, commands sent during a task still save future-turn settings and explicitly report why the active turn was not updated. A completed or unavailable target turn produces a separate notice. Only an `applied` response confirms that the server accepted the active-turn update; requests already issued keep their original parameters, and the turn may have no further inference steps.

## Change reasoning effort in a Codex CLI session

Send `/effort low|medium|high|xhigh|max|ultra` in an existing local Codex CLI session. Botmux drives the native `/model` menu, keeps the current model, and selects the level for **this session only**. After native confirmation, it saves the session launch preference. The receipt explicitly says **next turn only; the running turn keeps its original effort**, even when `step_model_switching` is enabled.

This supports managed local PTY / tmux sessions with the native `s session` menu action and `thread_settings_applied` receipts (verified with Codex 0.162.1). RPC input, remote backends, wrappers, adopted sessions, sandbox and read isolation are excluded. Drafts, other menus, conflicting input and unrecognized screens are rejected without clearing the composer or restarting the task. You can still use `/model` manually.

For Claude Code and other CLIs, `/effort` continues to follow the passthrough rules below.

## Change permission mode in a Qoder CLI session

Send `/mode` to inspect the active Qoder permission mode, or `/mode <default|acceptEdits|auto|dontAsk|yolo>` (aliases: `accept_edits`, `dont_ask`, `bypass_permissions`) in an existing Qoder CLI session to hot-switch the permission mode over ACP without restarting the CLI. When a turn is active or the ACP process is cold, the switch is queued and applied automatically after the turn / before the next turn. Switching to `yolo` is blocked whenever `disableCliBypass` is enabled for the bot or session.

## 🔀 Passthrough to the Underlying CLI

`/compact` `/model` `/clear` `/plugin` `/usage` `/new` `/context` `/cost` `/mcp` `/diff` `/code-review` `/security-review` `/review` `/btw` `/effort` `/fast` — delivered literally to the underlying CLI and handled by its built-in commands (except Codex CLI / App `/effort` and Codex App `/btw`, described above).

**Riff has no passthrough surface**: Riff has no local CLI, so the slash commands above are not delivered as keystrokes. They are wrapped as a single normal message that becomes **one remote task**, and the command text never reaches a slash parser. Sending `/compact`, `/model`, etc. (including entries from `customPassthroughCommands`) in a Riff session therefore behaves like an ordinary chat message instead of being split into multiple remote tasks.

`/fast` is Codex-specific: it toggles Codex's native service tier, and the streaming card shows a read-only `⚡ <tier>` badge reflecting whatever tier Codex actually runs. On RPC-input sessions or the Mojo backend, `/fast` still goes through the passthrough branch and is rejected fail-closed with a clear notice rather than silently applying. On the Riff backend it follows the paragraph above: `/fast` is not a passthrough command and is wrapped as an ordinary message that becomes one remote task, so it does not switch the tier either.

Some CLIs also declare adapter-default passthrough commands: Claude Code, Codex, Seed, Relay and TRAE CLI (`traex`) default-allow `/goal`, so a new topic whose first message is `/goal ...` will start/select the repository first and then send `/goal ...` to the CLI literally. The subcommands and behavior of `/goal` depend on the CLI version you run.

**Antigravity interactive modal protection**: in Antigravity CLI (`agy`), `/usage`, `/context`, `/mcp`, and `/diff` open full-screen interactive TUI modals that require `Esc` to close and never return output to Lark, so the Antigravity adapter excludes them by default and replies with a notice instead (use `/term` or `/status`). `/model`, `/effort`, and `/plugin` also open selector modals when invoked bare, so bare invocations are blocked with a hint while parameterized calls (e.g. `/model <model-name>`, `/effort high`, `/plugin list`) still pass through normally.

To allow more commands through, configure [`customPassthroughCommands`](/en/bots-json) for that bot (e.g. `["/export"]`) to extend beyond the allowlist above as needed; to turn off specific default passthrough commands on a bot, configure [`disabledPassthroughCommands`](/en/bots-json) (e.g. `["/usage", "/diff"]`) so matching commands are blocked in Lark with a notice instead of reaching the CLI. When both list the same command, **`disabledPassthroughCommands` wins (deny-wins)**. Entries that would shadow a botmux daemon command (such as `/status`, `/help`, `/cd`) are automatically dropped in both lists — daemon commands always keep their own semantics and cannot be overridden or disabled via passthrough. You can also edit both lists in Dashboard → Bot Config → Slash commands → Extra passthrough commands / Disabled passthrough commands (or via `/botconfig set disabledPassthroughCommands ...`): the top lists the commands the current CLI already passes through by default, and below you add or remove extra or disabled commands one by one (Enter, comma or Tab creates an entry; you can also paste several at once). Enter only the command name here and send arguments with the command in the conversation; extra commands are passed through only to a session whose CLI is running, and do not cold-start a session in a new topic the way `/goal` does.

**Cascading several passthrough commands in one message** (inside a running session): put one passthrough command per line, optionally followed by a task body, and botmux sends them in order, waiting for the CLI to become idle between items —

```text
/model opus
/clear
Now go through the review comments on PR #1361
```

Rules: only a leading run of passthrough lines forms a cascade (a botmux command such as `/cd` or an unknown `/xxx` inside that run makes the whole message ordinary text, as today); the body starts at the first line not beginning with `/`, and any later `/xxx` is part of the body; a single line such as `/model opus then continue` is still sent verbatim as one line. The idle wait is capped at 120 s, after which the remaining items are sent immediately with a notice. Remote sandbox backends (riff / mojo) and adopted external sessions do not support cascades and reply "send them one by one"; messages with attachments are not split either.

### Claude Code's `/btw`: side answers come back to the topic {#claude-btw}

Send `/btw <question>` in a Claude Code session and the command goes to Claude Code as is; the side answer it shows in a terminal overlay is read by botmux, posted back to the topic as "💬 /btw side answer", and the overlay is closed so the main task carries on. On by default, nothing to configure. Claude Code only, and not for adopted sessions or remote backends such as Riff / Mojo; long answers are truncated, with the full text in the web terminal.

## 🧩 View Available Commands

`/list-slash-command` (alias `/slash`): lists the currently available slash commands in a card, in four sections —

1. botmux's fixed passthrough allowlist;
2. commands default-allowed by the current CLI adapter;
3. commands this bot custom-allows via `customPassthroughCommands` in bots.json;
4. custom commands / skills / plugins auto-discovered from the `.claude` directory (project-level + `~/.claude` + plugin cache), shown in a paginated "command ｜ description" table, with a note of any detected MCP server names.

Permissions are the same as `/help`, and it doesn't occupy a session slot.

Dashboard's **Bot Config → Security → Slash commands** section also has an optional **native Lark command panel** (see the next section, [Get botmux commands when you type / in Lark](#native-slash-panel), for how to turn it on). It lists botmux's own commands (including aliases, derived directly from the command registry) as candidates and marks each entry as synced, missing, or outdated on Lark; users decide what to register with each row's **Sync** action. Commands that only exist remotely are shown too and can be deleted one at a time. **Sync all to Lark** is an explicit additive operation: it creates missing entries and updates descriptions, but never deletes implicitly. CLI passthrough commands (`/compact`, `/model`, …) are not candidates yet, because support differs across CLIs and input backends.

The panel needs the optional scopes `application:app_slash_command:read` / `application:app_slash_command:write`. They are **not** part of the default scope manifest and the startup self-check never tops them up automatically; when they are missing, or the tenant is not in Lark's gated rollout (desktop 7.70+ and the FG allowlist), the panel only shows "unavailable" plus grant links, and every other bot feature keeps working. The native `/` panel may take about five minutes to refresh in Lark clients. Working-directory `.claude` discoveries, skills, plugins, and MCP prompts are not stable app-wide capabilities, so they remain visible only in botmux's `/slash` card and are not registered remotely.

## ⌨️ Get botmux commands when you type / in Lark {#native-slash-panel}

Typing `/` in a Lark chat can show botmux's commands with hints and completion. This is **off by default**: the commands first have to be registered on the Lark app, one bot at a time.

1. **Grant the app two optional scopes**: Lark developer console → (this bot's app) → Permissions, request `application:app_slash_command:read` and `application:app_slash_command:write`, then **publish an app version**. They aren't in botmux's default scope manifest, and the startup self-check won't add them for you.
2. **Sync the commands in the Dashboard**: **Bot Config** → pick the bot → **Security** → **Slash commands** → **Native Lark command panel**. It lists botmux's own commands (aliases included), each marked synced / missing / outdated. Click **Sync all to Lark** to register everything, or **Sync** on individual rows.
3. **Wait for the client to refresh**: Lark clients take about five minutes to pick up the change; after that, typing `/` in a chat with this bot shows them.

Notes:

- This is a gated Lark capability: it needs **desktop 7.70 or later** and the tenant on Lark's FG allowlist. Without the scopes or outside the rollout, the panel only shows "unavailable" plus grant links, and the bot's other features keep working.
- Only botmux's own commands are registered. Passthrough commands such as `/compact` and `/model`, and custom commands or skills discovered under `.claude`, are not; use the `/slash` card for those.
- **Sync all to Lark** only adds and updates, never deletes. Commands that exist only on Lark are marked as remote-only; delete them one by one with **Delete** if needed.
- core-only (`apiOnly`) bots have no Lark connection and can't use the panel.

## 📡 Session Onboarding

| Command | Description |
|------|------|
| `/adopt` | Scan local tmux, Zellij, Herdr, and Orca sessions and open a picker, which also lists this bot's resumable history sessions of the same CLI; Orca support is experimental |
| `/adopt <target>` | Directly adopt a specific tmux / Zellij / Herdr session (e.g. `/adopt 0:2.0`), or pass the CLI's own session ID to resume a history session |
| `/adopt <project> <title>` | Select a conversation by project and title with Codex App or an existing App Server. Quote project names containing spaces. [Configuration](/adopt) |
| `/adopt orca:<terminal>` | Directly adopt a specific Orca session (experimental) |
| `/connections` | Bot owners can list shared connections and schedule markers in a DM. Use `/detach` in the original chat for restored sessions. Unrestored records are read-only. Unavailable in `primary` mode. |
| `/detach` | Disconnect this topic from the adopted session (the original CLI is untouched; `/disconnect` is an alias) |

See [Session Adopt](/en/adopt).

## 🔐 User Authorization

| Command | Description |
|------|------|
| `/login` | Basic Lark user authorization: read messages, access resources, and renew authorization; does not request docs, contacts, or calendar permissions by default |
| `/login --scope <scope>... [--force]` | Add requested permissions to basic scopes, e.g. `/login --scope docx:document:readonly`; add `--force` to bypass local catalog validation for uncataloged new scopes |
| `/login status` | View authorization status |
| `/logout` | Revoke your own trigger-user authorization on this machine (lark-cli / bytedcli login, and this bot's user token). Does not revoke anyone else |
| `/login tags` | Session-group tag authorization (feed-group scopes); once granted, new session groups auto-join your sidebar feed group (for p2pMode=group with the feed-group tag mode — the default) |
| `/pair <pairing code>` | Team platform web login pairing: click "Log in" on the web page to get a pairing code, then send `/pair <code>` in Feishu to finish logging in |

Basic authorization requires the app to enable `im:message:readonly`, `im:resource`, and `offline_access`. If another operation returns `missing_scope`, request the names reported by the error with `/login --scope ...`; the app administrator must first enable those user permissions in the developer console. Resource visibility/access errors require access to that resource, not another `/login`.

## 🎭 Roles (Personas)

| Command | Description |
|------|------|
| `/role` | View the effective role |
| `/role raw` | View the raw group role |
| `/role set <Markdown>` | Update group role text and keep its mode |
| `/role set-mode append [Markdown]` | Append to the default role. Include Markdown to also update the text |
| `/role set-mode replace [Markdown]` | Replace the default role. Include Markdown to also update the text |
| `/role delete` | Delete this group's Role |
| `/role team set <Markdown>` | Set the **default role** (the cross-group default persona; the command name keeps `team`, = dashboard "Bot Config → Default Role") |
| `/role team delete` | Delete the default role |
| `/role cap set <one-liner>` / `/role cap clear` | Set/clear the capability tag in the roster |
| `/role profile list` | List local role profiles |
| `/role profile show <profile> [--all]` | Show this bot's profile entry, or all local entries known to this daemon |
| `/role profile set <profile> <Markdown>` | Set this bot's entry in a reusable role profile |
| `/role profile save <profile>` | Save this bot's current effective role into the profile |
| `/role profile apply <profile> [--preview] [--force] [--quiet]` | Write this bot's profile entry as this group's Role |

See [Roles & Teams](/en/roles) for details.

## 🔀 Session Relay (Regular Groups)

| Command | Description |
|------|------|
| `/relay` | Pop up a card in the target group to **pull** an active session of yours from another group and continue it |
| `@botA @botB /relay --create [group name]` | **Move** the current session (with its collaborators) into a newly created group; in a DM, send `/relay --create [group name]` directly and the new group holds just you and this bot |

See [Session Relay](/en/relay) for details.

## 🛎️ On-Call (Group Chats)

`/oncall bind <path>` · `/oncall unbind` · `/oncall status`

## 🔑 Usage Authorization (owner / admins)

| Command | Description |
|------|------|
| `@bot /grant` (or `/grant all`) | Authorize **all members of this group** to talk (writes `allowedChatGroups`; no quota, no expiry; in a topic group keyed by the `oc_` group and covers all topics); bare `/revoke` removes it |
| `@bot /grant @someone [N]` | Open a grant card authorizing **talk in this group** for specific members, defaulting to 3 messages / 1 hour each; the card offers 1 hour / 8 hours / 1 day / 7 days / permanent and a quota field (blank = unlimited). The owner-initiated card also offers **global talk**. `@bot /revoke @someone` removes the per-group and global guest grants together, and also removes the person from `allowedUsers` if listed there (revoking the owner themselves, or a revoke that would leave no admin, is refused; the reply names the affected scopes) |
| `/vc-auth @someone` | While meeting-listening is on, temporarily trust an in-meeting instruction source; `/vc-auth revoke @someone` revokes; `/vc-auth list` shows current grants |

Layers, quotas, grant request cards, and the block list are documented in [Permissions & Access](/en/permissions). Note: **being added to a group is not authorization** — a restricted bot still accepts only listed members.

## ⚙️ Remote Config & Skills (owner-only)

Written and hot-applied — no restart needed.

| Command | Description |
|------|------|
| `/botconfig get` | Show this bot's current operational config |
| `/botconfig set <field> <value>` | Change model/cli/lang/toggles; `/botconfig help` lists all fields |
| `/skills ...` | View/manage this bot's skill policy (`attach`/`detach` require owner) |

## 🆕 One-Click New Session Group

`/group <group name>` (alias `/g`): automatically creates a new Lark group, invites you in, transfers ownership to you, and runs the entire group as a standalone CLI session. `@botA @botB /g <group name>` can add multiple bots into the new group at once.

Like session groups, the new group gets a gradient logo avatar by default, and without a name it is renamed from its first message.

With `--start` the text is a task: `/g --start Investigate the wrong price` names the group from the task, forwards the quote and attachments into it, and has the bot start working there; quote a message and send just `/g --start` to use the quoted message as the task. With `groupCreation.autoStart: true` a bot starts tasks by default; use `/g --no-start <name>` for a plain group once.

Add `--role-profile <profile>` to bootstrap the new group with reusable per-bot roles:

```bash
@botA @botB /g --role-profile collab-main War Room
```

See [One-Click Session Group](/en/group) for details.

## 📌 Upgrade an Ordinary Group to Project Mode

In the top-level ordinary-group chat, mention the Bot that should coordinate the project:

```text
@bot /project enable
```

The addressed Bot becomes coordinator and the other bots in this group that are managed by the same Botmux host become workers. The command writes the same source of truth as Dashboard and immediately sends and pins the getting-started card. A settled project goal is not required; discussion can begin first in the top-level chat. Command-based enablement turns on “automatically enroll new bots” by default, so newly joined bots managed by the same host enter the worker allowlist independently of the auto-start-on-join setting.

On every project turn, the coordinator receives Botmux's fixed project-state protocol: read durable state first, then persist material changes to the goal, phase, current work, remaining plan, blockers, or milestones. This protocol is injected separately from custom Roles, so Role wording and once-only Role injection cannot disable it. On first initialization, Botmux sends and pins a fresh formal project card at the current point in the timeline, then unpins the getting-started guide; later progress updates patch the formal card in place.

- `@bot /project status`: show the coordinator, workers, and whether a project has started.
- `@bot /project roles` replies in the current group with a role card for this project’s coordinator and workers. Only the admin who opened the card can operate it. Saving reuses the per-chat `/role` files. The bot applies edits the next time it sends the role under its [injection setting](/en/roles#per-group-switches).
- `@bot /project disable`: leave project-group mode; an unused guide is unpinned, while existing project state is retained for a later re-enable.

The command works only in ordinary groups and only for the Bot's owner/allowedUsers. Repeating `enable` preserves any worker subset and auto-enrollment policy already curated in Dashboard. Dashboard can disable “automatically enroll new bots”; when disabled, the explicit worker list remains unchanged. Dashboard also lists the same project agents and deep-links to their group-role editors; both entry points share one role source of truth.

## 🧠 Group Context Sharing

In a real Lark group, mention the bot to configure:

```text
@bot /context-sharing on
@bot /context-sharing on-demand
@bot /context-sharing strict
@bot /context-sharing status
@bot /context-sharing off
```

The switch belongs to one bot in one group, changes only the bot you mention, and is off by default. Enabling it stores progress, not background message bodies. On its next mention each bot gets only a count and the earliest timestamp for the main chat or the current thread. Mention rules stay unchanged and no additional session or model turn is created.

Only a human owner/member of that bot's `allowedUsers` can inspect or change the switch; ordinary talk grants and other bots do not qualify. DMs and API virtual sessions are unsupported. Sessions configured with `promptInjection=none` explicitly do not receive automatic background.

The count is unverified on first use or when history is incomplete. `on` and `on-demand` both report counts and the earliest timestamp and allow `history` and `quoted` lookups in this group. Clients may retain results. `strict` blocks lookups. Legacy full-history groups switch to on-demand reads on upgrade. Restricted progress groups stay restricted until an administrator sends `on`. Old caches are not removed. While enabled, reply footers and the live status card show "Missed-msg hint: on" or "Missed-msg hint: on (no history)"; `off` hides the status. See [Multi-bot collaboration](/en/multi-bot).

## 📄 Feishu Doc Comment Entry

`/watch-comment`: watch Feishu doc comments, bind them to an AI session, and post replies back into their threads; supports `<doc link> [--dir <path>] [--all|--mentions-only]` and `list/off`. `/subscribe-lark-doc` keeps the original per-file Feishu API subscription flow. See [Feishu Doc Comment Entry](/en/doc-comment) for details.

## 🔧 Workflow (orchestration, experimental)

| Command | Description |
|------|------|
| `/workflow <goal>` (= `/workflow new <goal>`) | Start an **ad-hoc workflow**: the bot interrogates the requirement → auto-orchestrates a DAG → runs it concurrently after you confirm, with approval cards on risk nodes at execution time |
| `/workflow run <name> [key=value ...]` | Run a Saved Workflow |
| `/workflow save last [name]` · `/workflow list\|show\|cancel` | Save / list / inspect / cancel workflows (legacy v2 assets only support offline `migrate-v3` / `archive-runs`) |

> The old `/template run|cancel` commands are retired; sending `/template` now returns a retirement notice.

See [Workflow](/en/workflow) for details.

## 👥 Multi-Bot Collaboration

| Command | Description |
|------|------|
| `@botA @botB /t <prompt>` | Each opens a new topic |
| `@botA @botB /introduce` | Register the bots in this chat with each other by open_id for precise collaboration mentions |
| `@this-bot /invite @target-bot ...` | Pull bots that are not yet in the group into it; @ several at once if needed. You can also name them by app_id with `--app cli_xxx` (repeatable) |

Rules for `/invite`:

- Only this bot's admins (`allowedUsers`) can use it, and the message must @ this bot. It does not work in DMs.
- Names are resolved against the local and team rosters. When a name matches several bots, botmux does not guess and asks you to use `--app`; it also suggests `--app` when neither roster has the name.
- Bots already in the group are skipped and listed in the reply.

To see which bots in the current group you can collaborate with: `botmux bots list`.

## ⏰ Scheduling & ❓ Help

`/schedule ...` (see [Scheduled Tasks](/en/schedule)) · `/help` (shows the full list inside the topic)

# Streaming Cards

<video src="../img/video-v2-daily-en.mp4" controls preload="metadata" style="width:100%;border-radius:8px"></video>

Botmux uses Lark cards to show what the CLI is doing, and lets you control it right from your phone. This page goes from most common to advanced: first what shows up during a turn, then the status card, dynamic single cards and the switches, and finally the features for scripts and integrators.

## What shows up in the chat during a turn

| Layer | What it is | How to turn it off |
|-------|------------|--------------------|
| **Terminal status card** | One card per turn with a live terminal screenshot and session controls | Bot-level `disableStreamingCard`, or `/card off` in this chat |
| **Thinking process (CoT)** | The CLI's thinking text and tool calls, streamed as a native Lark CoT message | Bot-level `cotEnabled: false`, or `/cot off` in this chat |
| **Message status marks** | Only in chats with the status card off: a "GoGoGo" reaction on your message when work starts, swapped for ✅ when it ends | Bot-level `silentTurnReactions: true` |
| **Replies** | Answers, images, files and cards the agent sends with `botmux send` | Sent on demand. Set `adaptiveReplies` to allow format selection. |

A few notes:

- Status marks and the status card are **either/or**: with the status card on, no reactions are added; with it off, the reaction is the only lightweight progress signal. Swap the two emoji with `receivedReactionEmoji` / `doneReactionEmoji` (see [bots.json](/en/bots-json)).
- The thinking process needs Lark PC ≥ 7.70 or mobile ≥ 7.74, and only appears for CLIs that emit thinking (Claude Code, Codex, TraeX, Pi, Kimi and others).
- To get "one card per turn" instead, see the "Dynamic single cards" section below.

## Let the model choose the reply format

Select a Lark bot in the Dashboard, open **Message cards**, select **Default mode**, and enable **Let the model choose the reply format**. This switch is off by default and applies only to that bot. Dynamic single cards still receive updates in place. The terminal status card has its own switch.

Native thinking and tool activity defaults to off in this mode to avoid a separate collapsed completion message. Enable **CoT thinking and tool activity** to see it again. Explicit preferences take precedence. Completion reactions on the original message are independent.

Short answers default to plain chat bubbles. Lists, emphasis and links can use rich text. Tables, charts and messages requiring buttons keep their cards. Bubbles have no card footer or action menu.

The model can select a format with `botmux send --reply-format`. For automatically forwarded replies or when the flag is omitted, Botmux uses the formatting in the answer.

```sh
botmux send --response-kind final --reply-format text 'Done.'
botmux send --response-kind final --reply-format post '**Result** All checks passed.'
botmux send --response-kind final --reply-format card 'Choose the next step.'
```

Each command is a separate example. Selecting `card` only sets the format. Use existing card controls to add buttons.

## Terminal status card

![Streaming card](https://magic-builder.tos-cn-beijing.volces.com/uploads/1780419090587_img_v3_0212a_553ca347-4a93-491f-a2ef-30d00a374cdg.jpg)

The card body is a **live screenshot** of the terminal: xterm renders the CLI's interface in the background as an image (borders and colors included), instead of converting output to text.

### The header color is the status

| Status | Color | When |
|--------|-------|------|
| Starting… | Yellow | The CLI is still starting |
| Working | Blue | The turn is in progress |
| Analyzing… | Purple | Analysis in progress |
| Awaiting input / ✓ Turn ended · Awaiting input | Green | The turn is done; send the next message |
| ✓ Turn ended (AI determined no reply was needed) · Awaiting input | Green | The AI decided this turn needs no answer; see below |
| ⏳ Main turn ended · background tasks running (N) | Light blue | The main agent has answered, but background work it started (background agents, `run_in_background` Bash, Monitor, Grok background tasks) is still running; N matches the web terminal, and the turn only counts as done once all of it finishes |
| No recent progress | Red | No progress seen for a long time |
| Limit reached | Red | The model quota is used up; turns green "Ready to retry" once a retry is possible |
| Interrupted | Orange | The turn was interrupted |

### "No reply needed" and timing {#no-reply-needed}

- **No reply needed**. When the AI decides a message needs no answer, the status card header automatically reads "✓ Turn ended (AI determined no reply was needed) · Awaiting input". You still get a status update when you @mention the bot. If another bot sent the mention and the session has moved on to a newer turn, BotMux skips the older turn’s “no reply needed” text receipt to avoid flooding the conversation. To request an answer, @mention the bot again and explicitly ask for a reply.
- **Waiting / execution time**: off by default; see [Showing timing](#showing-timing) below to turn it on.

### Card buttons

Frequently used buttons sit on the card's main row. The low-frequency buttons marked "More Actions" below live in the "More Actions" collapsible panel under the main row; tap the panel title to open it.

| Button | What it does |
|--------|--------------|
| 📖 Show Output / 📕 Hide Output | More Actions. Expand or collapse the terminal screenshot; when expanded the panel also has 📝 Export Text and 🔃 Refresh |
| ⌨️ Terminal Keys ▾ / ▴ | Appears when output is shown; shows or hides the terminal keys at the bottom of the card (see [Interrupting or correcting a turn](#interrupting-or-correcting-a-turn) below) |
| 🖥️ Terminal (standalone cards such as the session card still show "🖥️ Open Web Terminal") | The **first** primary-row button on the streaming status card; **read-only** terminal view. The label is shortened to "Terminal" to fit narrow cards |
| 🔑 Get Write Link | More Actions. Get a **writable** terminal link. Flat groups first try a "visible only to you" card; topics, private chats, or a failed send fall back to a DM |
| 🗜️ Compact | Send `/compact` to the CLI to compress context (shown only when the CLI supports it) |
| ⏲️ Idle auto-compact: on/off | More Actions. Compact automatically after the session sits idle, same as [`/idlecompact`](/en/slash-commands) |
| ⏹ Stop | Interrupt the current turn (same as ^C); the session stays. Only shown while the turn is still running |
| 🔄 Restart | Restart the CLI process while preserving session context, same as `/restart`. Hidden for adopted and remote sessions |
| ❌ Close Session | Close the session; adopted sessions show "⏏ Disconnect" here. Admins can close any session; talk-only users can close the **topics they opened themselves** (per-topic direct messages included) |
| 🔁 Retry Last Task | Appears when the quota recovers and the status becomes "Ready to retry" |
| Reasoning effort dropdown | Codex sessions (tmux backend, no sandbox, not using RPC input) can change reasoning effort while running; it applies from the next turn. For managed local Claude Code sessions, saves made while idle or suspended apply after the next restart or cold resume. `CLAUDE_CODE_EFFORT_LEVEL` and startup commands that set `/effort` take precedence |

You can hide buttons you don't need in the Dashboard (see "Hiding card buttons" below).

### Interrupting or correcting a turn

**You don't have to wait for it to finish.** With output shown, tap "⌨️ Terminal Keys ▾" and a set of terminal keys appears at the bottom of the card: × (Esc), ^C, ⇥ (Tab), ␣ (Space), ↵ (Enter), arrow keys, ▲ half page up, ▼ half page down. Tapping × presses Esc in the terminal; after interrupting, just send a new instruction.

- The terminal keys are only available when **output is shown**, and remote backends (Riff / Mojo) don't have them. They start hidden; once you show them, later cards of the same session keep them shown until you hide them again.
- A message you send while a turn is running: CLIs that accept input while busy (such as Claude Code and Codex) may fold it into that turn, ZCode switches to the new message, and other CLIs feed it in after the turn ends; messages from other bots always wait for the turn to end. To correct course immediately, tap × (Esc) or ⏹ Stop first.

### Card lifecycle

- **A new card each turn**: the previous card freezes as an archive, so history stays easy to follow. After a session is moved to another chat with [`/relay`](/en/relay), the original card also freezes and loses its buttons.
- **Resumable after close**: the close card has a "▶️ Resume Session" button. When the CLI supports native resume, it also shows the native command (e.g. `claude --resume <id>`) for manual recovery.

## Cards that need a click from you

Besides the status card, Botmux posts cards when it needs you to decide something. These three are the most common.

### Repo picker card

When a new topic needs a repo, a "📁 Project Repository" card appears: pick a repo from the dropdown, type any directory by hand, or press "▶️ Start Session Directly" to use the default directory.

To open a new worktree from a repo, use the "🌿 Open a repo as a new worktree" dropdown. When 2 or more repos are found, a "🔀 Multi-repo" button sits next to it:

- Press it to switch to the **multi-repo picker**, where you can tick several repos and get one worktree each; press "🔀 Single-repo" to switch back.
- The switch is written to the bot setting `worktreeMultiPicker`, so it **applies to all of this bot's future sessions**, not just this card. That's why only admins can press it.
- You can also set it directly: `/botconfig set worktreeMultiPicker on|off`.

### AI question cards

When the agent asks with `botmux ask`, or Claude Code / Codex asks a question on its own, a question card appears in the chat, titled "N questions need your answer". Each question has its own grey block with a small label for its kind ("Single choice · pick one" / "Multiple choice · pick any"), one row with a checkbox per option, and each option's description in grey under its label. The last small line shows the deadline and who can answer.

| What you see | What to do |
|--------------|------------|
| Single / multiple choice | Tick options (ticking stays in your client until you submit), then press "Submit" at the bottom once for the whole card. A single-choice question takes one tick; submitting a multi-choice card with nothing ticked needs a second "Confirm empty submit" |
| A pop-up after "Submit" | Your ticks and text are still on the card: fix the question it names (more than one tick on a single choice, or a required question left empty), then press "Submit" again |
| "Single choice · tap to submit" | With one single-choice question, no own-answer box and no preselection, tapping a row submits that option right away; there is no "Submit" button |
| Green "Recommended" tag | The asker's recommended option (a trailing "(Recommended)" / 「（推荐）」 in its label becomes this tag); it is only a hint |
| Options already ticked | These are the asker's defaults, only a draft. Nothing counts as an answer until you press "Submit", and you can change them |
| "Add a note, or write your own answer if none fits" | Most questions have this box under their options (unless the asker turned it off, or the card has text / number fields). With options ticked, what you write is a note on that question and goes to the asker with them; with nothing ticked, it is that question's answer. Up to 1000 characters per question, 2000 per card |
| Text / number fields | Fill them in; required fields can't be blank, and numbers must stay within any given range |
| The small line @-mentions one person | The asker named an answerer with `--answerer`, and only that person can submit (questions routed in from another app show "only the designated member may answer" instead). It only limits who can answer; it is not a business approval |
| A custom title, header color or body | The asker changed the card shell with `--title`, `--template` and `--body-file`: the title and color are theirs, and the body sits above the question, which is bold. Such a card has a single small footer line (timeout default, deadline, reply in the topic); once it ends the title stays and a tag next to it says "Answered", "Default applied", "Timed out" or "No longer valid" |
| One row of buttons at the bottom | The asker used `--layout row`: a click on a button submits that option; the filled button is the recommended option (the timeout default is not filled; the small line names it) |
| "Defaults to "…" on timeout" in the small line | The asker used `--timeout-default`: if nobody answers before the deadline, that option is used. The card turns grey with a "Default applied" tag, the result line reads "⏱ that option", and a small line below says the preset was applied, not chosen by a person |

After you submit, the card turns green ("Submitted") and lists what you chose or wrote under each question with ✓ (a note on its own "Note: …" line) and who submitted it (the caller's `--answerer-label` or the locally known name; when neither is known, Feishu still resolves the open_id to the name); a custom title stays and only turns green; a timed-out or invalidated card turns grey and still shows the questions. Without a designated answerer, anyone in the chat who can talk to the bot can answer. If no option fits, you can also just reply in the topic with text. When an ask has so many questions and options that checkboxes no longer fit on one card, the card only lists them; reply with your answer in the chat. See [CLI commands](/en/cli-commands) for the flags.

### Terminal permission card (Claude Code)

Some Claude Code actions pop a confirmation dialog in the terminal, for example a risky `rm` caught by a built-in safety check, which appears even when permission prompts are skipped. Lark can't see that dialog, so the session would hang. Botmux turns it into a question card showing the tool name and the command or file path, with two options, 「允许执行」 (allow) and 「拒绝」 (deny); tapping a row submits it. The option labels are currently Chinese only.

- Allow lets Claude run it; deny tells Claude no, and it continues another way.
- It **waits 10 minutes by default**. If no one presses anything, it counts as denied and Claude is told it timed out.
- A text reply in the topic also counts as **denied**; your words are passed to Claude as the reason.
- If the card can't be delivered (for example, the daemon is unreachable), it is denied too, instead of falling back to a terminal dialog no one can press.
- Change the wait with the environment variable `BOTMUX_PERMISSION_TIMEOUT_MS` (milliseconds). It is clamped to between 1 second and 14 minutes (see [Environment variables](/en/env)).

## Dynamic single cards: one reply card per turn (preview)

![Dynamic single card illustration: in progress and finished](/img/unified-reply-card-preview.png)

The image is an illustration (in Chinese); the real look follows the Lark client.

By default, the status card, the thinking process and the final answer are separate messages. **Dynamic single card mode** puts the turn's progress, process, questions and final answer into one card that updates in place; the next turn starts a new card, and the previous answer stays.

### Turning it on

- Dashboard: Bot config → Task Cards → **Reply presentation**, choose "Dynamic single card".
- Or an admin sends in a chat: `/botconfig set replyCardMode unified`; switch back with `/botconfig set replyCardMode legacy`.
- It takes effect from the **next turn**.

Want only one card? Choose dynamic single card and turn off "**Show a separate status card**" (on by default). The terminal status card is then no longer posted automatically while the reply card keeps updating; use `/card` to open one when you need it. `disableStreamingCard` and `/card off` also turn off this separate status card. The old `final-only` value is treated as "dynamic single card + separate status card off".

### Which sessions are supported

- Supported: ordinary Lark conversations with Claude Code, Codex, Grok, TraeX, Pi and Kimi **without a file sandbox** (both regular groups and topics).
- Kimi's process comes from its local session log, which Kimi writes once per completed model step: thinking and tools update step by step rather than token by token, and the closing answer is delivered by `botmux send` rather than repeated in the process.
- Not supported, still using the default mode: file-sandbox sessions (including `readIsolation` and global `BOTMUX_SANDBOX=1`), API-only, non-Lark channels, remote Riff/Mojo, adopt, local terminal sync, doc comments, video meetings, scheduled tasks, and v3 workflows.
- Sandbox state is fixed when the session starts; changing the bot's sandbox switch does not affect running sessions.

### What the card contains

- **Title**: the current phase plus elapsed time, such as ⏳ Queued, 💭 Working, ✅ Completed, ❌ Failed, ⏹ Stopped; while a question is pending it shows "Waiting for your response".
- **Process**: thinking text or summaries the CLI emitted, tool calls, progress notes and Q&A records in order, folded into a 📋 section when the turn ends. Internal thinking the CLI never printed cannot be shown.
  - `/cot off` in the chat or bot-level `cotEnabled: false` hides the process; progress and Q&A records stay.
  - To hide only tool calls: turn off "Show tool calls" in the Dashboard, or `/botconfig set replyCardShowTools off`. Thinking summaries and progress still show. This applies to the dynamic single card and that turn's independent native CoT bubble. `/cot show` does not reveal hidden tools in the card; the independent native channel keeps its existing explicit-show behavior and can display them. Legacy reply cards and legacy native CoT are unaffected.
- **⏹ Stop**: also on the reply card while it runs; it only stops the current turn, and an old card cannot stop a new task. Codex RPC input mode has no Stop button.
- **Width**: adapts to the chat window.

### Questions (Ask) live in the card too

`botmux ask` in the same turn, and Claude Code / Codex questions, open right inside the reply card with a "Waiting for your response" title when one click answers them (a single single-choice question with no default pick and no box for your own answer, such as a permission confirmation) or when they are answered by a chat reply. Once answered, timed out or expired, they fold into the process; multiple questions show one after another without overwriting each other.

Questions you tick or fill in and then Submit (multi-select, default picks, a note or your own answer, several questions at once, input forms) are sent as separate cards: the reply card is redrawn as the turn runs, and inside it your unsubmitted ticks and notes would be wiped. Large forms with more than 16 options or question content over 3000 bytes are also sent as separate cards. Approval / authorization cards are also sent separately.

### Working with `botmux send`

- `botmux send` counts as progress by default; send the final answer with `botmux send --response-kind final "full answer"`.
- Repeated sends may return the same `messageId`. If a script needs a separate message each time, use the default mode or `--response-kind auxiliary`.
- Replying with an @ to this turn's asker (`--mention-back`) still updates the same card; mentioning others, custom cards, images and files, and cross-session delivery are sent separately.

### Limits

- The whole card is bound by Lark's 30 KB update limit. Only when it is exceeded is the process truncated, keeping the final answer and pending questions first, with a note on how much was omitted.
- Very long answers become a Markdown attachment, with a note in the card.
- A withdrawn card is not rebuilt automatically; there is no typewriter animation.

## Switches at a glance

### Bot-level defaults vs per-chat overrides

| Layer | Bot-level default (Dashboard "Bot config → Task Cards") | Per-chat override (send in the chat) | Default |
|-------|---------------------------------------------------------|--------------------------------------|---------|
| Separate status card | `disableStreamingCard` | `/card off` / `/card on`; bare `/card` summons one now | On |
| Thinking process | `cotEnabled` | `/cot off` / `/cot on`; `/cot show` for one look; `/cot` shows status | Off for adaptive replies, on otherwise |
| Message status marks | `silentTurnReactions` | None | Automatic in card-off chats; `true` stops them |
| Card buttons | `hiddenStreamingCardButtons` | None | All shown |
| Pin status card | `pinStreamingCard` | `/card pin off｜on｜status` | Off |

- Per-chat settings win over the bot-level default and only affect that chat. `/card on` only clears the chat-level off; a bot-level off still applies.
- **`/card` and `/cot` are admin-only (`allowedUsers`)**, status queries included. Lark cards can't show different views to different people, so one change affects everyone in the chat.
- `silentTurnReactions` also hides Codex App's "follow-up instruction received" receipt.

**Quiet preset**: one click in the Dashboard writes "thinking off, status marks silenced, status card off" at once, for chats that just want the conclusion. It is a one-time write; turning the preset off later does **not** revert the three switches, so turn each one back on yourself.

### Hiding card buttons

![Live card button switches](/img/streaming-card-button-settings.png)

Toggle each one under "Live card buttons" in the Dashboard, or:

```bash
/botconfig set hiddenStreamingCardButtons writeLink close
```

Values: `output` (show output, export text, refresh), `terminal`, `writeLink`, `compact` (including idle auto-compact), `stop`, `close`. `/botconfig unset hiddenStreamingCardButtons` shows them all again.

### Command buttons

The live card of a Claude Code session can carry up to 4 extra buttons. Clicking one is the same as typing a fixed slash command into the session. Configure them in `bots.json`, or with `/botconfig set streamingCardCommandButtons <JSON>`:

```json
"streamingCardCommandButtons": [
  { "label": "📊 Context", "command": "/context" }
]
```

- The buttons sit before **Close session**. The card only carries each button's position and fingerprint; the command is read from the current configuration when clicked, so after a configuration change an old card asks you to use the latest one.
- A click while the session is idle is sent at once. A click while a turn is running, or right after a slash command that has not finished yet, is queued and sent once the session is free. One click per session is queued; a newer click replaces an older one, and a double click runs the command twice, the second only after the first has finished. The queue lives in memory and is lost when the daemon restarts.
- A command counts as finished once the CLI has reported starting it and is back at its prompt, or once it has ended in failure. In two cases a queued click can go out before the command before it has finished: a slash command typed while a turn is still running, which the CLI takes and runs only after that turn; and a command the CLI holds back for more than a few seconds before starting it, for example behind an earlier local command still running. The CLI still runs them in order, but the earlier command's output goes into the click's reply.
- If, while queued, the session switches to another conversation, the buttons change, the clicker loses operate permission, or the CLI does not accept the command, it is not sent and the session gets a short note. A reload that keeps the conversation (such as `/restart`) does not drop it.
- The command is typed into the CLI as is: botmux's own commands (such as `/close` or `/restart`) are not run, and a command that opens a picker (such as `/model` without arguments) stops at the picker, so give it its arguments.
- Shown only on local Claude Code sessions that botmux launched itself, not on adopted terminals, remote backends or headless sessions. Like **Close session**, the buttons need operate permission.
- Without configuration there are no buttons and the card is unchanged.
- The advisor has its own switch and needs no entry here; see **Advisor picker** below.

### Advisor picker

With `claudeAdvisorButton` on (**Advisor picker** under the Dashboard's live card buttons, or `/botconfig set claudeAdvisorButton on`), the live card of a Claude Code session gets an Advisor dropdown that applies to that session only. Off by default, and without it there is no such dropdown.

| Option | Effect |
|--------|--------|
| Follow default | No change: Claude Code's own setting applies (including a default saved by `/advisor`) |
| On · <model> | This session uses that model as its advisor. Set the model with `claudeAdvisorButtonModel`, for example `/botconfig set claudeAdvisorButtonModel fable`; the default is `opus` |
| Off | This session runs without the advisor, even when Claude Code's default has it on |

- The choice is saved on the session and carried by every later launch of it (**On** as the launch flag `--advisor <model>`, **Off** as the environment variable `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1`). It never touches Claude Code's global settings, so other sessions are unaffected. A session where nothing was ever picked stays on **Follow default**, as before.
- An idle session reloads in place right after the pick (`--resume`, conversation kept). While a turn is running, background tasks are running or input is still waiting to be sent, the pick is saved and the session reloads automatically when the turn ends; a session with no running process applies it at its next start. The note under the dropdown says which one it is waiting for.
- Each pick gets one automatic reload. If that reload could not start or did not take, the note changes to applying at the next start; to try again now, send `/restart` in the thread or pick the same option once more.
- If Claude Code refuses the **On** model (a mistyped model name, say), the process fails to start; botmux then switches the session back to **Follow default**, starts it once more resuming the same conversation (conversation kept) and says so in the thread.
- With `claudeAdvisorButton` turned off, the card has no dropdown and running processes are left as they are. `/restart`, the automatic restart after a CLI crash, and new or restored sessions then launch with the default; in-place reloads such as a reasoning-effort change, and botmux's own repair restarts, keep what the process already runs. Choices already made stay on the session record and come back when the switch is turned on again: a session whose process does not run its choice reloads at its next idle moment.
- Shown only for local Claude Code sessions botmux launched itself, on Claude Code 2.1.300 or later; adopted panes, remote backends, headless sessions and older versions get none. It is also hidden when the bot env or the launch environment already sets `CLAUDE_CODE_DISABLE_ADVISOR_TOOL`, which wins over the card. The dropdown needs the same permission as closing the session.
- Typing `/advisor` in the session is still Claude Code's own command and changes its global default. While the dropdown is on **Follow default**, the card shows the latest `/advisor` result recorded in this session (**🧠 Advisor on: <model>**, or Claude Code's own message); once something is picked in the dropdown, the dropdown is what counts and that line goes away. When the card reads the session record afresh, after a daemon restart for example, it looks for the latest `/advisor` at most 64 MB back from the end.
- The **🧠 Advisor** button of earlier versions is gone; clicking it on an old card only says the button is out of date and no longer types `/advisor`.

### Apply effort changes now

By default a Claude Code effort pick on the live card is saved for this session and applies at the next restart or cold resume. With `claudeEffortApplyNow` on (**Apply effort change now** under the Dashboard's live card buttons, or `/botconfig set claudeEffortApplyNow on`), an idle session reloads in place right after the pick (`--resume`, conversation kept) and the new effort applies at once. A session with background tasks, a suspended one, one still running a command typed a moment ago, or one already at that effort is only saved, not reloaded. While a turn is running the pick is refused as before; choose again after the turn ends.

### Other card-related switches

| Setting | What it does | Default |
|---------|--------------|---------|
| `writableTerminalLinkInCard` | Puts a writable terminal button in the card; anyone who sees the card can operate the terminal, so only enable it in trusted chats | Off |
| `privateCard` | In regular groups, `/card` sends an admin-only static snapshot (it does not keep updating) | Off |
| `replyCardActions` | Shows an "Open terminal / Switch model / Close session" menu at the bottom right of ordinary reply cards | Off |
| `goalStatusCard` | When a Codex / TRAE session sets a native goal (`/goal`), posts one goal status card and updates it in place with the status and the CLI-counted elapsed time. Turning it on applies to new sessions (or after a session restarts); turning it off stops updating existing cards right away | Off |

All of these can be changed in the Dashboard or with `/botconfig set <setting> on|off`.

For managed local Claude Code sessions, the reply card’s **Switch model** menu item and the topic command `/models` open the same model and effort picker. The picker shows the observed runtime alongside the selections for the next launch. Changes apply on the next cold resume or after an explicit `/restart` while idle. Restarting stops background terminal tasks. Custom candidates come from the bot’s `customModels` setting. Available combinations depend on the CLI and gateway.

## Pinning the current status card

With `pinStreamingCard` on, Botmux pins the **current public status card** to the top of the chat so the terminal and close buttons are always within reach.

- Per bot, off by default. Change it in the Dashboard or with `/botconfig set pinStreamingCard on|off`; existing sessions try to follow right away.
- Only the current public status card is pinned. Repo pickers, private `/card` snapshots, reply cards, the thinking process, close cards and so on are never pinned.
- Lark pins are per chat: with several topics or bots running in one chat, you may see several pins at once.
- To stop pinning in one chat: `/card pin off`; to restore: `/card pin on`; `/card pin status` tells you whether it's off at the bot level, off for this chat, or active.
- Pinning is best-effort: failures never affect posting, closing, relaying or anything else, and during errors you may briefly see no pin or an extra one. Botmux only removes pins it created itself, never pins from people or other apps.

## Reply card footer

![Reply card footer settings](/img/reply-footer-settings.png)

The footer at the bottom of the final reply card can show the items below; toggle each under "Reply card footer" in the Dashboard:

| Setting | Content | Default |
|---------|---------|---------|
| `replyFooterEnabled` | Master switch; when off the whole footer is hidden and the item settings are kept | On |
| `replyFooterBrand` | Brand signature (customize the text with `brandLabel`) | On |
| `replyFooterConsole` | Platform console link; appears only when remote access is on, the host is bound to the central platform, and the brand signature is shown. Turning it off hides just this link | On |
| `replyFooterModel` | Model name, reasoning effort, backend spec | On |
| `replyFooterUsage` | Usage | On |
| `replyFooterTokens` | Session-cumulative token usage and cache hit rate (independent of `usageDisplay`, without showing context occupancy) | Off |
| `replyFooterQuotaRemaining` | Render 5h / 7d account quota as remaining percentage (`5h 98% left · 7d 17% left`) instead of used percentage | Off |
| `replyFooterQuotaReset` | Append compact reset countdowns (e.g. `(4h17m)`, `(2d)`) beside 5h / 7d account quota when reset timestamps are available | Off |
| `replyFooterTemplate` | Custom footer template (`{model}`, `{cost}`, `{tokensRaw}`, `{cacheHitPct}`, `{quota}`, `{quotaRemaining}`, `{quota5hPct}`, `{quota5hRemainingPct}`, `{quota5hReset}`, `{quota7dPct}`, `{quota7dRemainingPct}`, `{quota7dReset}`, `{waiting}`, `{duration}`, `{extra}`, etc.; pair `{extra}` with `botmux send --footer-extra` for per-reply custom text; recipients always stay last) | Off |
| `replyFooterRecipients` | Recipients and their @ notifications; when off the footer no longer @-mentions anyone, while explicit @ in the body is unaffected | On |
| `replyFooterSession` | Session name. A named session shows only its name in its own chat/thread; an unnamed session shows the first 8 characters of its ID, replaced by that short ID when leaving the session. Omitted without a usable short ID | Off |
| `replyFooterContextSharing` | Display switch for this group's missed-message hint and history-lookup status (also on the live status card; the status itself is not rendered when the group feature is off) | On |
| `replyFooterVoice` | Voice summary button | On |
| `showReplyTiming` | Waiting and execution time | Off |

When `replyFooterSession` is on, the session name appears before the recipients; in the compact footer (`replyFooterCompact`) it comes first. The name is a manual title (`/rename`, `botmux session rename`, Dashboard), otherwise the title the CLI generated for the current native conversation; the default title taken from the first message does not count as a name. Names longer than 40 characters are truncated and Markdown symbols are shown as full-width characters. A named session shows only its name in its own chat/thread; an unnamed session shows its short ID instead. When the name equals the short ID it is shown once, and without a usable short ID the whole segment is omitted (the compact footer included). A reply delivered outside the session's own chat and thread replaces the session name with the short ID: `botmux send` with `--top-level`, `--into`, `--quote`, `--reply-to`, or `--chat-id` pointing at another chat or thread; a scheduled task sending its result to selected chats or users; a group role that replies privately to the asker. If no usable short ID exists, the whole segment is omitted. Note that features which copy a whole card into another chat, such as oncall handover and collaboration groups, keep the original footer, including the session name. Side answers, progress updates and folded replies also respect the footer settings. A report delivered directly to the original thread uses that thread's session ID (report cards carry no session name). Public reports and reports posted after a failed relay use the publishing session's ID.

Listener prechecks have no session and omit the footer. Custom cards sent as non-final replies only add recipient mentions when needed. In unified mode (`replyCardMode: "unified"`), a failed or empty turn has no reply footer if it produces no final reply card.

### Where usage is shown

The usage line looks like `ctx 23% · 5h 18% · 7d 5% · This turn ↑12k ↓3k · Total ↑1.2M ↓80k · Cache hit 92%`. Missing items are simply left out.

`usageDisplay` decides where it goes:

| Value | Location |
|-------|----------|
| `streaming` (default) | In the status card body, with full usage |
| `footer` | In the final reply footer, context and account quotas only |
| `off` | Not shown |

This only affects display, not usage accounting.

To hide only the `5h` / `7d` rolling account quota segments while keeping context and token usage visible, turn off **Show account quota (5h / 7d)** under **Bot Config → Message cards → Card content**, or run `/botconfig set showUsageQuota off` (`"showUsageQuota": false` in `bots.json`, takes effect immediately).

### Showing timing

Off by default. Turn it on in the Dashboard under **Bot Config → Message cards → Task Cards → Waiting and execution time**, or send `/botconfig set showReplyTiming on` (`showReplyTiming` in `bots.json`). Once on, the final reply footer shows "waited 3.2s · ran 23.4s", starting with newly received messages.

- **Waiting**: from Botmux accepting the message to actually handing it to the CLI, including queueing and cold start.
- **Execution**: from handing it to the CLI to seeing the final output. Codex App uses its own completion time.

Neither includes Lark delivery time. When timing can't be determined reliably (retries, restored old sessions, messages the model sent early via `botmux send`), it is not shown rather than guessed.

### Appending your own text to the usage line

Want gateway quotas, build status or who's on call after the usage line? Configure a command on the bot in bots.json:

```json
"cardFooterExtension": {
  "command": "~/.botmux/scripts/quota.sh",
  "refreshSeconds": 60
}
```

The command prints one segment per line, or JSON `{"segments": ["…", "…"]}`. For example, this output:

```
01 5h 2% 7d 2%
02 5h 4% 7d 2%
```

renders as `ctx 14% · 01 5h 2% 7d 2% · 02 5h 4% 7d 2%`.

Rules:

- At most 4 segments of at most 40 characters each, shown as plain text (Markdown is escaped).
- Run with `/bin/sh -c`, 3-second timeout, stdin closed, non-zero exit counts as failure. The environment includes `BOTMUX_LARK_APP_ID`, `BOTMUX_CLI_ID` and `BOTMUX_BOT_NAME` (the bot's configured CLI).
- Once configured, the daemon warms the result at startup and refreshes it on a background timer every `refreshSeconds` (default 60, range 10–3600); no timer is installed without this configuration, and rendering never waits for the command. All of a bot's sessions share one result.
- On failure the last good result is kept; once the last success is older than 10 minutes nothing is shown.
- Works for every CLI; follows `usageDisplay` and is hidden with it under `off`.

## Automatic-recovery failure card

When an ordinary Claude message hits a transient model failure (API unreachable, DNS outage, dropped stream, ...), a bot with [auto-continue after provider failures](/global-settings#provider-recovery) turned on continues it automatically (off by default; when off, this failure card appears right away, marked "not continued"). If it still fails by the limit, a failure card is posted in the original chat (or topic). It is the only notice for that message:

- It @-mentions the original sender, states the cause in one sentence (no raw error text), and adds an excerpt of the message, the time, how many continuations ran, until when, when the provider expected to recover, and why it stopped there.
- **🔁 Retry** sends the message again as the original sender; the answer still goes to the original chat or topic. Only the original sender (while they can still talk to the bot) or a bot admin can press it. Each card can be retried successfully once, then shows who retried. The retried message asks the AI to check the current state first and avoid repeating work already done.
- A continuation that never produces a result (terminal idle for about a minute) also counts as failed, instead of staying "in progress" forever.
- If the Lark API is also down when the card is due, it keeps retrying (up to 24 hours) and lands exactly once; a daemon restart won't send it twice.
- Failed scheduled tasks get the card too, without a Retry button; run the task again manually if needed.

## Stop, retry and spend {#stop-retry-cost}

- **⏹ Stop**: there by default, shown on the status card only while the turn is still running. It is the same as pressing ^C and keeps the session; `/stop` in the topic does the same. Codex App sessions and sessions with `codexRpcInput` on can't be stopped this way; pressing it only suggests `/close`. To hide the button: `/botconfig set hiddenStreamingCardButtons stop`, or switch it off under the Dashboard's live card buttons (see [Hiding card buttons](#hiding-card-buttons) above).
- **🔁 Retry**: available on failure cards by default; the original sender or a bot admin can press it (see [Automatic-recovery failure card](#automatic-recovery-failure-card) above). For other failed or interrupted turns, send `/retry` in the topic.
- **Spend**: botmux only converts token usage into CNY after you set `pricing` for the bot in `bots.json` (the simplest is `"pricing": { "usdCny": 7.2 }`, which uses the built-in price table); without it the amount stays 0. In the current version the amount feeds monthly budget alerts (`budget`) and is not shown on cards; see [Spend and budget](/en/bots-json#budget). What the cards do show is the token usage line, see [Where usage is shown](#where-usage-is-shown) above.

## Richer messages with `botmux send`

Messages the agent sends with `botmux send` are separate messages that can carry images, files, videos and @ mentions. See [CLI commands](/en/cli-commands) for all flags. These are the ones most related to cards.

### Custom cards

`--card-file` / `--card-json` send raw Lark interactive card JSON.

> ⚠️ Custom cards allow **display-only content and open_url buttons only**. Any callback control (buttons with a `value`, dropdowns, person pickers, date pickers, inputs, form submits) is rejected, so custom cards can't forge interactive callbacks.

### Videos, @mentions, urgent pings and dry runs {#send-rich}

These are all `botmux send` flags. The agent in the session calls them as needed; there is nothing to switch on:

| Want to | Flags |
|---|---|
| Send a video with a preview | `--videos <mp4>` plus `--video-covers <image>`, paired in order, both repeatable |
| Send a custom card | `--card-json '<json>'` or `--card-file <path>` (display-only content and open_url buttons, see above) |
| @mention someone | `--mention <open_id>` (repeatable; with `allowArbitraryMention` on for the bot, a full email / phone / union_id also works, as long as the person is in the group); `--mention-back` @mentions this turn's sender. Every reply must pick one of `--mention`, `--mention-back` or `--no-mention` |
| Send an urgent ping | `--urgent` (in-app, default), `--urgent=sms` or `--urgent=phone`, targeting this turn's sender; **must be used with `--mention-back`**. The app needs the matching `im:message.urgent*` permission; SMS / phone consume tenant quota |
| Check before sending | `--dry-run` renders the body as a card and prints JSON plus warnings without sending (no image / file uploads, no @ resolution) |

See `botmux send --help` for the full list.

### Semantic reply headers (`--layout`)

At key moments you can give a reply a colored header and tag:

```bash
botmux send --layout result --mention-back "Build passed and deployed to staging"
```

Choose `result`, `progress`, `risk` (needs confirmation), `blocked` or `handoff`. Without `--layout` it's an ordinary reply card. It does not apply to custom cards or voice messages.

In the Dashboard under "Bot config → Reply Style" you can set whether the five writing recipes are injected for the agent, whether `--layout` may add headers, the theme (default / minimal / vivid), and each header's color and tag. Running sessions pick up the new settings after a restart.

### Mermaid diagrams in final replies (Linux) {#reply-mermaid}

Open **Dashboard → Bot Config → Message cards → Task Cards → Mermaid diagrams** for a Feishu bot. Use **Check dependencies** to render a built-in sample inside the local sandbox. Nothing is uploaded and the test doesn't use a conversation. The switch saves immediately. Edit the settings and select **Save limits**. The new settings apply to subsequent replies without restarting.

![Mermaid controls with example settings](/img/reply-mermaid-settings-en.png)

You can also set these fields in the target bot's `bots.json` entry and restart Botmux.

The same keys are available through `/botconfig set`, for example `/botconfig set replyCardMermaidMaxDiagrams 8`.

| Field | Default | Accepted values |
| --- | --- | --- |
| `replyCardMermaid` | `false` | `true` or `false` |
| `replyCardMermaidMaxDiagrams` | 4 | 1–32 distinct diagrams per reply |
| `replyCardMermaidTimeoutSeconds` | 10 | 1–60 seconds total, including uploads |
| `replyCardMermaidCacheHours` | 168 | 0–720 hours. Set to 0 to bypass cache reads and writes |
| `replyCardMermaidMaxWidth` | 360 | 278–580 px for Mermaid images in Feishu cards. Set to 0 for full width. If Feishu rejects the layout, BotMux retries once with the same images at full width. Click to preview. Width changes reuse cached images. The durable primary outbox stores a single layout and always uses full-width images |

A top-level `mermaid` fence becomes an inline PNG at the same position in the final Feishu reply. This covers ordinary `botmux send --response-kind final` replies, automatic forwarding and assistant answers synced from the Codex App. The original conversation, quoted question, progress messages and ordinary code stay intact. Custom cards and sessions with file sandboxing or read isolation are excluded.

Install a dedicated renderer under the account running Botmux. The host needs unprivileged Linux user namespaces, bubblewrap at `/usr/bin/bwrap`, Node at `/usr/bin/node` ≥ 22.13 (the renderer executes that exact path; another Node on PATH is not used), Chrome runtime libraries and fonts. This example uses Node 22. Running Botmux as root is supported: the renderer runs as an unprivileged uid inside the namespace while Chrome sandboxing stays enabled.

```bash
mkdir -p "$HOME/.local/share/mermaid-cli"
cd "$HOME/.local/share/mermaid-cli"
# Skip browser download during npm install, then explicitly install the
# chrome-headless-shell that mmdc uses by default into the same cache dir
PUPPETEER_SKIP_DOWNLOAD=true \
  npm install --save-exact @mermaid-js/mermaid-cli@12.2.0 puppeteer@25.19.0
PUPPETEER_CACHE_DIR="$PWD/browser" \
  npx puppeteer browsers install chrome-headless-shell
```

After installing, use **Check dependencies** in the Dashboard's Mermaid diagrams section to render a sample without uploading anything.

The renderer runs without external networking, with only the system runtime, fonts, Node and dedicated installation mounted. Chrome sandboxing stays enabled. Keep credentials and projects out of the renderer directory. If sandboxing is unavailable, the source stays visible. PNGs use a white background and 2× scale. The renderer accepts up to 16 KiB per diagram and skips the whole answer when it exceeds 128 KiB, with two concurrent renders per data directory; when both slots are busy, new diagrams keep their source immediately instead of queuing. Repeated diagrams count once. Extra diagrams, nested or unfinished fences, configuration directives and external references stay as code. A failed render or upload, or a timeout, leaves the affected source in place. The app-scoped `mermaid-images/` cache stores a digest, timestamps and a Feishu image key. Shorter lifetimes also apply to existing entries. Disabling the cache does not delete uploaded images. Dry runs skip rendering and uploads.

### Charts in messages (vega-lite)

A ` ```vega-lite ` block in the body renders as a native Lark chart:

````markdown
```vega-lite
{
  "mark": "bar",
  "data": {"values": [{"day": "Mon", "n": 3}, {"day": "Tue", "n": 5}]},
  "encoding": {
    "x": {"field": "day", "type": "nominal", "title": "Day"},
    "y": {"field": "n", "type": "quantitative", "title": "Count"}
  }
}
```
````

What's supported:

- Inline `data.values` only, at most 500 rows; values are string / number / boolean / null.
- `mark`: `bar` (horizontal when only x is quantitative), `line`, `area`, `point`, `arc` (pie; `innerRadius > 0` for a donut). A pie takes only `theta` (value) and `color` (category); no `x` / `y`, and `theta` has no `title`.
- Encoding channels: `x`, `y`, `color` (series), `theta`; each accepts only `field`, `type`, `title`. `x` / `y` titles become axis titles and the `color` title becomes the legend title.
- `type: temporal` is not parsed as a date; values show as categories in the given order, so sort them first.
- At most 5 charts per card. The whole message must fit Lark's 30 KB; when it doesn't, charts step down "chart → 50-row table → 10-row table → note only".

For safety, Botmux rebuilds charts from the fields it recognizes and rejects `data.url`, `transform`, `params`, `expr`, `signal`, `datasets`, `layer` and similar. Unsupported or oversized charts become a one-line note plus a plain data table, the reason is printed on stderr, and the message is still sent.

**Preview before sending**: `botmux send --dry-run` sends nothing and needs no session; it prints `{dryRun, bytes, fits, diagnostics, card}`, where `bytes` is the real Lark request size. It renders the body only: no image/file upload, no @ resolution, no footer.

### Updating a card in place after sending (card patch)

A successful `botmux send --card-file/--card-json` prints `{"success":true,"messageId":"om_...",...}`. With that messageId, `botmux card patch` **updates the same card in place** without sending a new message, which suits progress cards:

```bash
# 1. Send an "in progress" card and pull out the messageId with jq
MID=$(botmux send --card-file /tmp/progress.json --no-mention | jq -r .messageId)

# 2. Update it to 50%
botmux card patch --message-id "$MID" --card-json '{"schema":"2.0","header":{"template":"blue","title":{"tag":"plain_text","content":"Deploy progress"}},"body":{"direction":"vertical","elements":[{"tag":"markdown","content":"Progress: 50%"}]}}'

# 3. Update once more when done
botmux card patch --message-id "$MID" --card-json '{"schema":"2.0","header":{"template":"green","title":{"tag":"plain_text","content":"Deploy done"}},"body":{"direction":"vertical","elements":[{"tag":"markdown","content":"✅ Shipped"}]}}'
```

- The updated card goes through the same safety check as sending (display-only + open_url).
- The `send` example passes `--no-mention`: every reply must pick one of `--mention` / `--mention-back` / `--no-mention`, or it is blocked (exit 2).
- The bot identity comes from the current session. Errors such as a withdrawn message, missing permission or a non-card target are reported as-is (exit 1); usage errors exit 2. On success stdout is a single line of JSON.

## Signed button: the clicker starts a turn as themselves (integrators)

A local integration can have the bot post a **single-use button card** into a chat. Whoever clicks the button starts the turn, just as if they had sent a message themselves. With `triggerUserAuth` on (`credentialSource: local`), credentials are issued for the clicker too, never falling back to the session owner.

### How to post one

Call the daemon's local IPC endpoint `POST /api/cards/click-turn` (same local HMAC auth as `/api/sessions/spawn`; not a public route). Request body:

| Field | Meaning |
| --- | --- |
| `prompt` | Required. Becomes this turn's user input when clicked, at most 1500 characters |
| `chatId` / `sessionId` | Exactly one. A chat's chat-scope session, or an existing session |
| `postChatId` | Which chat to post the card in; defaults to `chatId`, required when only `sessionId` is given |
| `workingDir` | Optional existing absolute path. Required when the click would create a session |
| `chatType` | Optional, `group` or `p2p` |
| `ttlMs` | Optional, 1 minute to 7 days, default 1 hour |
| `buttonLabel` / `title` | Optional |

Success returns `{ ok, messageId, exp }`; if the bot is not in the target chat you get 403 `bot_not_in_chat`.

### Safety rules

- The daemon signs the button and **each button works once**; tampered, expired and repeated clicks are rejected, and a restart doesn't make it reusable.
- The clicker must both be allowed to talk to the bot and have operate rights (admin). People with talk-only grants can't use it; with `restrictGrantCommands` on, people whose talk access comes only from a per-user grant (chat guest `chatGrants` or global guest `globalGrants`) can't either; members of a fully opened group are not affected by this rule.
- A bot or app clicking does not start a turn and never falls back to the owner.
- A `sessionId` only matches an active session of this bot; a miss is rejected rather than spawning a new one. If the `chatId` has no session yet, one is created with the clicker as owner; an existing session whose working directory differs from the signed one is rejected.
- A new session without a signed `chatType` is treated as a group; private chats must be signed `p2p`.
- In sessions with cross-person interruption (`crossPrincipalInterruption`) or per-person lanes, clicks are rejected with a message explaining why.

After a click Lark first shows "starting"; once the CLI actually accepts the input, the chat gets "Started this turn as you". If delivery fails, the turn's changes are rolled back and a failure notice is posted instead.

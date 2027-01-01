# CLI Commands

`botmux` commands come in two kinds:

- **Operator commands**: you run them in a server terminal to manage the daemon (the background process), bots, and sessions.
- **In-session commands**: the AI calls them inside a session to send messages, read history, create scheduled tasks, and so on. You usually don't type these yourself.

If you forget an option, run `botmux --help` for an overview, or `botmux <subcommand> --help` for the full options of one command.

## Most-used commands

| I want to… | Command |
|------|------|
| Configure for the first time / add a bot | `botmux setup` |
| Start / stop / restart | `botmux start` / `botmux stop` / `botmux restart` |
| Check whether it's running | `botmux status` |
| View logs | `botmux logs` |
| Upgrade | `botmux upgrade` |
| See active sessions, open a terminal | `botmux list` |
| Open the Dashboard | `botmux dashboard` |
| Start on boot | `botmux autostart enable` |

## Configure bots

### Interactive setup

```bash
botmux setup
```

Opens an interactive UI to configure for the first time, or add, edit, or delete bots. By default it signs in with a Lark QR scan and creates the app, grants permissions, sets the redirect, and publishes a version for you. Add `--no-open-platform-auto` to skip the automatic Open Platform setup.

### Scripted setup (no interactive UI) {#scripted-setup}

Good for scripts or for letting an AI do it:

| Command | Purpose |
|------|------|
| `botmux setup list [--json]` | List configured bots (secrets masked) |
| `botmux setup add --create-app --allowed-users <owner>` | Scan a QR code to create a new Lark app and add it |
| `botmux setup add --app-id <cli_xxx> --app-secret <secret> --allowed-users <owner>` | Add a bot using an existing app's credentials |
| `botmux setup configure <process name\|AppID>` | Re-run Open Platform setup (permissions, events, publishing) for an added bot, e.g. when the last run didn't finish |
| `botmux setup edit <process name\|AppID> --cli codex` | Change individual fields, such as the CLI; pass `-` to clear a field |
| `botmux setup remove <process name\|AppID> --yes` | Delete a bot |

`--allowed-users` is the bot owner. When creating a new app, use a **full email, phone number, or a union_id starting with `on_`**, not an open_id starting with `ou_`: an open_id is valid only in the Lark app that issued it, and the new app doesn't exist yet, so it can't have a valid open_id. See `botmux setup help` for every field.

To use botmux only on this machine without connecting Lark, create a local bot:

```bash
botmux setup add --local --name lab --cli codex --default-working-dir ~ --json
```

You can also choose “Local only” in Dashboard → Add bot. This path needs neither a QR scan nor a Lark App ID / secret. The `local_*` id saved in `bots.json` is a stable local identity, not a Lark app id. `--name`, `--cli`, `--default-working-dir`, and `--json` are optional; see `botmux setup help` for every option.

#### Add permissions beyond the built-in list {#extra-scopes}

Pass `--extra-scopes-file <json>` during scripted setup (Feishu tenants only; on Lark, add the scopes manually in the developer console):

```bash
botmux setup add --create-app --allowed-users <email> --extra-scopes-file ./scopes.json
botmux setup configure <process-name|AppID> --extra-scopes-file ./scopes.json
```

The file uses the `lark-scopes.json` shape (`{"scopes":{"tenant":[],"user":[]}}`). `{"scopes":[{"scope":"x:y"}]}` is also accepted, but every entry in that form is requested as a user scope; use `{"scopes":{"tenant":["x:y"]}}` for tenant scopes. Scopes missing from the tenant catalog (including scopes that only exist for the other identity type) are skipped and listed in the result instead of failing the run.

The file path is saved on the bot, so later `configure` runs reuse it. If the saved file can't be read, setup warns and continues with the built-in list. Clear it with:

```bash
botmux setup configure <process-name|AppID> --extra-scopes-file -
```

### Clone a bot

```bash
botmux clone <bot name> [--name <new name>]
```

Creates a new Lark app and copies the source bot's behavior settings. Without a name, it is named "source-name-copy-timestamp".

### Export a shareable preset

```bash
botmux preset export <bot> [--from-chat <chatId>] [--out <file>] [--yes]
```

Exports a bot's CLI, model, role, and capability tag as JSON, with setup guidance included. Send it to a teammate and their AI can set up a matching bot from it.

- `<bot>` is the process name (`botmux-xxx`) or AppID.
- The team-level role is exported by default; add `--from-chat <chatId>` to export the role content of one group instead (the group ID itself is not written to the file).
- By default it writes `<name>.botmux-preset.json` in the current directory; `--out -` prints to stdout.
- Before exporting, it shows you the role content to confirm. In non-interactive environments (for example when an AI runs it), add `--yes`.
- The file **contains no secrets**: AppID, Secret, `allowedUsers`, working directory, and similar fields are never exported.

### Switch the UI language

```bash
botmux lang          # Show the current language
botmux lang en       # Switch to English (zh / en)
botmux lang en --bot 0   # Change only bot #0 in bots.json
```

#### Switching languages in the setup wizard {#setup-lang}

While running `botmux setup`, press **L** on the first step's selection menu (with the search box empty) and the UI switches between Chinese and English right away; the choice is also saved as this machine's global language. In the simple numbered-input mode, typing `L` and Enter does the same.

You can also pick the language at launch: `botmux setup --lang en` (or `zh`), which is saved as the global language too. To change the UI language later, use `botmux lang` above.

## Start and stop the daemon

| Command | Description |
|------|------|
| `botmux start` | Start the daemon, plus plugin services with `mode=auto` |
| `botmux stop` | Stop the daemon. Plugin services keep running unless you add `--with-plugin` |
| `botmux restart` | Restart the daemon; active sessions are restored automatically |
| `botmux status` | Show the status of the daemon and each bot |
| `botmux logs` | View logs. Shows the last 50 lines and keeps following by default |
| `botmux start-bot <AppID>` | Start one bot only, without restarting the others. If the daemon as a whole isn't running, it tells you to use `botmux start` first |
| `botmux stop-bot <AppID>` | Stop one bot only; the other bots are unaffected |

`start-bot` / `stop-bot` accept `--json` for machine-readable output, handy in scripts. `botmux setup add` and Dashboard bot creation use `start-bot` to bring a new bot online.

Common `botmux logs` options:

- `--lines N`: show the last N lines.
- `--bot <index|name|AppID>`: show one bot only (index starts at 0).
- `--no-follow`: print and exit instead of following.

`start` / `restart` also accept `--companion-secret-file <absolute path> --companion-bot <appId>`. Passing both enables a closed local API for one isolated test bot; see [Local Companion API](/en/companion-api).

## Upgrade {#upgrade}

```bash
botmux upgrade            # Upgrade to the latest stable release (alias: botmux update)
botmux upgrade canary     # Switch to a preview channel: canary / beta / rc / next
botmux upgrade 3.28.0     # Install a specific version
```

When it finishes, run `botmux restart` as prompted to load the new version. If you run botmux from a source checkout, `upgrade` does `git pull` + rebuild + restart instead. On releases older than v3.18.0, upgrade with the curl install script instead; see [FAQ · How do I upgrade?](/en/faq#how-do-i-upgrade).

For source installs, Dashboard → Settings → Version & Updates also supports a normal update and a force update that previews local changes, asks for confirmation, and creates a Git backup before overwriting them. Force updates remove local customizations from the current source tree. See the repository's [source update and recovery notes](https://github.com/deepcoldy/botmux/blob/master/docs/local-source-update.md) (Chinese) for recovery steps and safety limits.

## Manage sessions

### View sessions: `botmux list`

```bash
botmux list          # Interactive list (alias: ls)
botmux list --plain  # Plain-text table for scripts / pipes
botmux list --json   # JSON output
```

When a relevant bot still has a legacy JSON store awaiting SQLite migration, `--json` includes `partial: true` and `reason: "unmigrated_store"`. Readable active sessions stay in `sessions`. If none are visible, this incomplete result exits with code 1.

Keys in the interactive list:

| Key | Action |
|------|------|
| `↑` / `↓` (or `k` / `j`) | Select a session |
| `Enter` | Attach to the managed tmux / ZMX / hc terminal; a suspended session is resumed first |
| `d` (or `x`) | Delete the selected session (press `y` to confirm) |
| `q` / `Esc` | Quit |

`list` also cleans up dead sessions: adopt sessions whose external process has exited, and throwaway sessions that never actually launched a CLI. A regular session is kept even if its CLI process exits; the next message picks it up again.

### Close, resume, suspend

| Command | Description |
|------|------|
| `botmux delete <id>` | Close a session (aliases `del` / `rm`). The first few characters of the ID are enough; if several match, you'll be asked for a longer prefix |
| `botmux delete all` | Close all active sessions |
| `botmux delete stopped` | Clean up zombie sessions whose process has exited (suspended sessions that can still resume are left alone) |
| `botmux resume <id>` | Reactivate a closed topic. The local CLI starts on the next message. The receipt indicates when it must start a fresh conversation without the old context or when remote recovery is still starting. |
| `botmux suspend <id\|all>` | Suspend a session: the CLI process ends, but the session stays, and the next message picks up the context |
| `botmux suspend --bot <appId>` | Suspend all sessions of one bot |
| `botmux suspend --isolated` | Suspend sessions of every bot with read isolation. Use after updating CLI login credentials; the next launch syncs the new credentials |

Every `suspend` form accepts `--dry-run` to preview which sessions would be affected.

Use `botmux delete --help` to see the usage. Each invocation of `delete`, `del`, or `rm` accepts one target. Extra targets and unsupported options such as `--dry-run` or `--bot` cause the command to fail without closing any sessions. Older versions may ignore arguments after the target and close sessions immediately. Avoid testing on live sessions.

`delete` has the same effect as sending `/close` in Lark. When the daemon is online, it does the cleanup; if the daemon refuses or can't be reached, the command fails instead of killing processes locally. Local cleanup happens only once the daemon is confirmed offline.

### Suspend long-idle sessions in bulk

```bash
botmux maintenance suspend-idle --older-than 7d --dry-run   # Preview first
botmux maintenance suspend-idle --older-than 7d --yes       # Then execute
```

- `--older-than` is the last-activity threshold, in `ms/s/m/h/d/w`; default `7d`.
- `--dry-run` only lists candidates (session, bot, title, last activity, processes to be stopped) and changes nothing. Running for real requires an explicit `--yes`.
- `--bot <appId>` limits it to one bot; `--json` gives machine-readable output.
- Suspended sessions are kept; the next message cold-starts them from history.
- Only sessions that are clearly idle and resumable are picked. Sessions that are replying, have queued messages, are waiting on you, are locked, or were attached via adopt are skipped.

To run this periodically, turn on "Idle auto-suspend" in the bot settings in the Dashboard. This command is for manual previews and one-off batches.

### Get an operable terminal link

```bash
botmux term-link [id]
```

Gets a writable Web terminal for a session. The link isn't printed in the terminal; the daemon sends it to the bot owner as a private card (only you can see it in a group; in topics or direct chats it falls back to a direct message). You can omit `id` when there's only one active session. See [Web Terminal](/en/web-terminal).

## Post a message from a host shell

CI jobs, alerting systems, and external agents can use `botmux post` to deliver plain text or a custom Lark card. Select a running bot by App ID and provide a destination. The command needs no session ID and starts no AI session.

```bash
botmux post --bot cli_xxx --chat-id oc_xxx --request-id build_12345 --text "Build complete"
botmux post --bot cli_xxx --chat-id oc_xxx --into om_xxx --text-file ./result.txt
printf '%s\n' "Manual action required" | botmux post --bot cli_xxx --user-open-id ou_xxx --text-file -
```

### Option reference

Run in a trusted host shell with access to the local daemon. Supply each option once. Run `botmux post --help` (or `-h`) to check the installed version.

| Option | Usage |
| --- | --- |
| `--bot cli_…` | Required. Select a running bot with Lark messaging enabled. |
| `--chat-id oc_…` | Post to a group the bot has joined. |
| `--into om_…` | With `--chat-id`, reply in a topic in that group. Supply its root message ID. |
| `--user-open-id ou_…` | Send a DM. Choose either a DM or a group destination. Use the recipient’s open_id in the sending app’s scope. Lark must allow the bot to reach them. |
| `--text` / `--text-file` | Choose one to send literal text. Files use UTF-8, and path `-` reads stdin. Newlines are preserved. The body must contain a non-whitespace character. |
| `--card-file` / `--card-json` | Send card JSON from a file or an inline argument. Choose one card or text input per post. |
| `--request-id` | Optional stable event ID for deduplication. Each invocation generates a new ID if omitted. |
| `--urgent` / `--urgent-user` | Request an urgent notification after delivery. See channels and recipients below. |
| `--recall-after` | Optional delay before recall, in whole seconds from 1 to 600. |

### Send a card

Choose one input per post: `--text`, `--text-file`, `--card-file`, or `--card-json`. Groups, topics, and DMs all support cards. The examples below show inline JSON and file input.

```bash
botmux post --bot cli_xxx --user-open-id ou_xxx --card-json '{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"**Build complete**"}]}}'

printf '%s\n' '{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"**Build complete**"}]}}' > card.json
botmux post --bot cli_xxx --chat-id oc_xxx --into om_xxx --card-file ./card.json
```

Both text and card inputs accept up to 8192 UTF-8 bytes. Cards use the same JSON format as `send`, including display elements and URL buttons. Callback buttons are rejected. Passing JSON via `--text` sends it as literal text. After a timeout, check `retryable` and retry with the same destination, request ID, card content, and message type. Changing the card or switching between text and a card with the same ID returns `request_conflict`.

### Urgent notifications and timed recall

```bash
botmux post --bot cli_xxx --chat-id oc_xxx --into om_xxx --text "Please acknowledge" --urgent app --urgent-user ou_one,ou_two
botmux post --bot cli_xxx --user-open-id ou_xxx --text "Check the build" --urgent phone
botmux post --bot cli_xxx --chat-id oc_xxx --text "Temporary notice" --recall-after 60
```

Choose in-app (`app`), text message (`sms`), or telephone (`phone`). SMS and phone consume tenant quota. Group and topic posts require `--urgent-user`. DMs default to the DM recipient. To specify recipients explicitly, pass 1–20 comma-separated open_ids together with `--urgent`.

Urgent notifications and recall follow the primary delivery. Check `urgent.sent` to confirm the notification. If it fails, the message has already been delivered and `urgent.error` gives the reason. Replays skip the notification and set `urgent.skippedReplay: true`. The optional `recallScheduledSec` confirms that recall was scheduled. The timer is held in daemon memory, is lost on restart, and is scheduled only once.

### Receipts and retries

`--bot` accepts a Feishu App ID starting with `cli_`. CI and alerting systems should pass a stable event ID with `--request-id` (8–64 letters, digits, underscores or hyphens). The CLI generates an ID when omitted. A successful JSON receipt on stdout includes `requestId`, `messageId`, `replayed`, the bot and the destination. Group posts share deduplication records with the request-bound group API.

Invalid arguments exit with status 2. Delivery errors exit with status 1 and a JSON error on stderr. A timeout, interrupted connection or unverifiable receipt returns `outcome_unknown`; the message may already be visible. When `retryable` is true, retry within 50 minutes of the first attempt using the same bot, destination, text and request ID. An unresolved attempt past that window returns `retryable: false` and needs manual verification. Reusing the ID with different text returns `request_conflict`. While a definite first rejection is retained, retrying the original text replays that `send_failed`. Use a new request ID for corrected text. Completed requests replay the original message ID for as long as their record is retained in the bounded archive.

Success exits with status 0. Example DM receipt with an in-app urgent notification and scheduled recall:

```json
{"ok":true,"larkAppId":"cli_xxx","userOpenId":"ou_xxx","messageId":"om_sent","requestId":"build_12345","replayed":false,"urgent":{"mode":"app","sent":true},"recallScheduledSec":60}
```

For `daemon_offline`, check that the selected bot is running. For `daemon_post_unsupported`, upgrade the daemon to a version with the post endpoint. For `bot_not_in_chat`, `topic_not_visible`, or `topic_chat_mismatch`, verify membership, the topic root, and its group. The CLI writes error JSON to stderr and may include a Lark business error code in `providerCode`.

## Dashboard login link

```bash
botmux dashboard           # Get the current login URL (same as dashboard current; creates one if missing)
botmux dashboard rotate    # Issue a new token; the old link stops working
```

See [Dashboard](/en/dashboard) for what it can do.

## Start on boot {#autostart}

```bash
botmux autostart enable   # Register start-on-boot (no sudo needed)
botmux autostart disable  # Unregister
botmux autostart status   # Show status
```

| OS | How it's done |
|------|------|
| macOS | `~/Library/LaunchAgents/com.botmux.daemon.plist` (launchd), plus the crash watchdog `com.botmux.watchdog.plist` |
| Linux | `~/.config/systemd/user/botmux.service` (user systemd), plus the crash watchdog `botmux-watchdog.timer` |
| Windows | A per-user scheduled task; falls back to the Startup folder if registering the task is denied |

Keep in mind:

- **On Linux servers, logging out stops the service.** To keep it running, run `sudo loginctl enable-linger <username>` once.
- The entry records the current Node (or single-file binary) path. After switching Node versions with nvm / fnm, run `enable` again; `start` / `restart` also detect and refresh it automatically.
- `enable` / `disable` **only manage start-on-boot; they never start or stop the running daemon**.
- `enable` also turns on the crash watchdog: `botmux-watchdog.timer` on Linux and `com.botmux.watchdog.plist` on macOS. Both run `botmux __watchdog` every 30 seconds — a no-op while the fleet is healthy, and they bring the daemon back if it dies unexpectedly or is killed externally; `disable` unloads and removes the watchdog too. After you run `botmux stop` on purpose, the watchdog won't bring it back (the `watchdog-stopped` marker is kept); normal watching resumes on the next `start` / `restart`, which clears the marker. `botmux autostart status` shows the watchdog's file and load state.
- On older macOS installs that only have `com.botmux.daemon.plist`, the first `botmux start` / `botmux restart` after upgrading installs and loads `com.botmux.watchdog.plist` automatically — no need to run `enable` again.
- On macOS, run `botmux autostart enable` from a **normal terminal**, not from inside an AI/CLI agent session; alternatively run `botmux start` / `botmux restart` once from a normal terminal to trigger the automatic install. When `launchctl bootstrap` is issued from an agent session — including the refresh auto-load on the first `start`/`restart` after upgrading — macOS Background Task Management may attribute the watchdog to that session's app, so force-quitting the app can take the watchdog with it; after logout/login launchd loads it as a proper login item.

## In-session commands (for the AI)

When run inside a botmux session, these commands detect the current session and group automatically, so no extra options are needed. The AI calls them as needed; it's enough for you to know what's available.

### Messages and cards

| Command | Description |
|------|------|
| `botmux send [content]` | Send a message to the current topic. Content can come from stdin / heredoc / `--content-file`. Common options: `--images`, `--files`, `--videos` (with `--video-covers`), `--card-file` / `--card-json` (custom card), `--mention` / `--mention-back` / `--no-mention` (who to @), `--diff` (collapsible code-change preview), `--voice` (voice bubble), `--dry-run` (render without sending). See `botmux send --help` for all options |
| `botmux card patch --message-id <om_xxx> (--card-file <path> \| --card-json <json>)` | Update a custom card previously sent by `send`, in place, without a new message. The messageId comes from the `send` output |
| `botmux card stream open/write/finish ...` | Stream text into a custom card with a typewriter effect, and optionally bind the daemon's runtime status to the card. See `botmux card stream --help` for the full flow |
| `botmux ask buttons --options "a,b" "<question>"` | Send a multiple-choice question as a button card and return the user's choice. `--multi` allows several choices |
| `botmux ask buttons --questions-file <file>` | Put several questions (choice, text, number, with presets) in one card, submitted once; returns all answers |
| `botmux ask buttons --answerer <open_id> ...` | Only the given person can submit (this limits who answers; it is not a business approval). A text reply in the topic is accepted only from that person too |
| `botmux ask buttons --json ...` | Print one JSON line: `selected`, `answers`, `by`, `comment` (the text of a reply typed in the topic, possibly several lines), `timedOut`, plus `defaultApplied` with `--timeout-default`. Without `--json`, stdout carries only the option key and is empty for a typed reply |
| `botmux ask buttons --title <text> --template <color> --body-file <md> ...` | Custom card shell: the title (plain text, up to 60 characters; kept after the answer, only the color changes), the header color (blue / wathet / turquoise / green / yellow / orange / red / carmine / violet / purple / indigo / grey), and Markdown shown above the question (UTF-8, up to 8 KiB; any `<at>` in it is removed, only `--mention` can @ someone; not with `--diff`) |
| `botmux ask buttons --layout row --options "a,b" ...` | Show the options as one row of buttons at the bottom; a click answers (turns on `--quick`). Single question, single choice only; with 2–4 options of at most 12 characters each, otherwise the card keeps the vertical layout. Not with `--multi` or `--questions-file` |
| `botmux ask buttons --layout dropdown --questions-file form.json` | Render single- and multi-select dropdowns and inputs in one form with side-by-side Submit and Cancel buttons. The form needs both choices and inputs. In blocking mode, cancelling returns `cancelled: true`, `answers: null`, and exit code `3` |
| `botmux ask buttons --timeout <seconds> --timeout-default <key> ...` | When nobody answers in time, use this key: stdout still prints the key, but the JSON has `timedOut=true` and `defaultApplied=true`, and the exit code is 125 (a timeout without a default stays 124). The key must be one of `--options`; not with `--timeout 0` or `--multi`. **Callers must check `defaultApplied` or the exit code** to tell a person's choice from a timeout default; do not use an automatic timeout when the default is an action such as approve / release / delete |
| `botmux ask buttons --no-wait --request-id <id> ...` | Return once the card is registered; after an answer, a timeout (including a default applied) or invalidation, the daemon continues the original session with the result, `defaultApplied` included. Running again with the same arguments and the same `--request-id` returns the recorded result; changed arguments (shell flags included) fail with an identity conflict |
| `botmux history [--limit N]` | Read the current session's message history (JSON). In a topic it reads the topic; in a regular group, the whole group |
| `botmux history --scope ambient` | In a topic session, read the group context outside the topic. `--scope` takes `session` / `thread` / `chat` / `ambient` |
| `botmux history --with-card-json` | Attach the raw structured JSON of each card |
| `botmux quoted <message_id>` | Read the single quoted message; attachments are downloaded locally |
| `botmux bots list` | List the bots in the current group (with open_id, for `--mention`) |
| `botmux bots list --chat-id <oc_xxx>` | Query another group where the current bot is a member; requires the same Feishu transport identity, and open_id remains scoped to the calling app |
| `botmux bots list --scope team` | Discover opted-in bots from the same team on other machines (by expertise), to create or fill a group |
| `botmux bots invite --chat <chatId> --team <id> --agent <appId>...` | Add same-team bots, together with their owners, to an existing group; see `botmux bots invite --help` |

### Sessions and groups

| Command | Description |
|------|------|
| `botmux session rename "<title>"` | Rename the **current session**. Dashboard and the `/sessions` list update immediately. The Lark group name and topic name don't change. Suggested shape: "type \| subject", up to 200 characters |
| `botmux session rotate --handoff-file <file>` | Submit a handoff for the **current topic session** and post a confirmation card. Once the session initiator or an admin confirms, the session closes after its turn ends and the next message in the topic opens a new session with the handoff loaded. Topic sessions only |
| `botmux chat rename <new name> [--proactive]` | Rename the **Lark group** hosting the current session (in a topic group this renames the whole group, visible to all members). `--proactive` marks an AI-initiated rename, limited to once per 10 minutes |
| `botmux top-notice set <message_id>` | Pin one message in the current group as the group top notice. Works only in group sessions, or pass `--chat-id` to pick the group |
| `botmux slash "/command"` | Once the CLI is idle, inject one native slash command (such as `/compact`) into this session's CLI; see the notes below |
| `botmux preview <port>` | Register a local web service started in the session, so you can preview it after signing in to the Dashboard without exposing the local address |
| `botmux role switch <role dir>` | Switch the current topic to a role (the directory must be under `~/botmux-roles`); see [Roles](/en/roles) |
| `botmux skill list [--json]` / `skill show <name>` | List (optionally as JSON) / read available skill instructions |

`botmux slash` **rejects everything by default**. First set `tuiSlashAllow` for the bot in [bots.json](/en/bots-json), listing the command names allowed, for example `["/compact"]` (case-insensitive; the leading `/` is optional). Also:

- Only single-line commands starting with `/` are accepted; arguments may follow, and the command name is matched against the list.
- `/cd` is always rejected, even if listed: it changes the session directory the daemon tracks, so it must go through a dedicated command.
- The command is queued until the CLI is idle; if the CLI process restarts before then, the command is dropped.

### Lark authorization

| Command | Description |
|------|------|
| `botmux auth request [--scope "<scope1 scope2>"] [--json]` | Generate a Lark authorization link for the person who sent this turn, returned as JSON. The AI sends the link to the user to click |
| `botmux auth wait --request-id <id> [--json]` | Wait for that authorization to finish, up to 5 minutes. On success, retry the original action |

#### Agent-initiated authorization {#agent-auth-request}

**Nothing to set up on the user's side.** When the AI calls a Lark API with `lark-cli --as user` in a session and finds your authorization missing, it runs `botmux auth request` itself (asking for all the scopes it needs in one `--scope`) and sends the link to **the person who sent this turn**:

- in a direct chat, the AI replies with the link;
- in a group, botmux sends the link to you in a private message, never into the group.

After you authorize, the AI waits for it with `botmux auth wait` in the same turn (up to 5 minutes) and retries the original action. If the turn has already ended, that's fine: authorize while the link is valid, then send another message to continue. You can also skip the wait and send `/login` (or `/login --scope <scope>`) in the topic yourself.

Prerequisite: this bot's `lark-cli` goes through botmux's app binding (`larkToolBinding`, on by default), or the bot has [Run CLI calls as the message sender](/en/bots-json#trigger-user-auth) on with `lark-cli` covered. With both off, the daemon refuses with `lark_user_auth_disabled`. The link only goes to the verified human of the current turn; the AI cannot request it on someone else's behalf.

### Read-only queries

These commands only read state; they change nothing.

| Command | Description |
|------|------|
| `botmux observe [--session <id>] [--lark-app <appId>] [--include-task] [--active\|--since <duration>]` | Query session and worker state live through the daemon (JSON). If it can't get an answer it shows unknown and never reads a cache. `--include-task` adds each session's task status (needs you / working / delivered / unfinished / idle / closed, the same judgement as the Dashboard board); `--active` lists only sessions that are not closed and are running or had a message in the last 24 hours, `--since 6h` changes the window to 6 hours |
| `botmux execution current --json` | Check which bot, session, turn, and worker the current process belongs to |
| `botmux actor current --json` | Return the daemon-verified enterprise email of this turn's sender, plus the current group ID and turn ID (no open_id). Refused when not run inside a session process |

### Advanced features (each has its own page)

| Command | Purpose | See |
|------|------|------|
| `botmux schedule add/list/update/remove/pause/resume/run/done` | Scheduled tasks | [Scheduled Tasks](/en/schedule) |
| `botmux dispatch` / `botmux report` | Open sub-topics, hand tasks to other bots, and report results back | [Multi-topic](/en/multi-topic) |
| `botmux project ...` | Maintain a pinned project progress card in a regular group | [Project Progress Card](/en/project-card) |
| `botmux workflow ...` | Multi-step orchestrated workflows | [Workflow](/en/workflow) |
| `botmux goal run <goal>` | Run one goal headless from the command line; `--json` prints the result | [Workflow](/en/workflow) |
| `botmux create-group --bot <name> [--bot ...]` | Create a Lark group with one or more bots | [Multi-bot](/en/multi-bot) |
| `botmux board ...` | Decision board (steward bot sessions only) | [Decision Board](/en/decision-board) |
| `botmux steward snapshot\|digest [--view ...] [--all-machines] [--include-pr] [--json]` | Read-only, 0-Token task completion snapshot; `steward sessions` / `session-messages` expose the same allowlisted session reads | [Decision Board](/en/decision-board) |
| `botmux owner-board boards\|list\|show\|decide --bot <appId>` | Let other local tools read a steward's decision board and submit decisions for you (JSON) | [Decision Board](/en/decision-board) |
| `botmux whiteboard ...` | Local project whiteboard | [Whiteboard](/en/whiteboard) |

For how the AI discovers and uses these commands, see [Skill + CLI](/en/skill-cli).

### Create a group that starts working, or a topic group {#create-group}

`botmux create-group` runs from a host terminal or inside a session; there is no switch to turn on. In an ordinary multi-bot group, the creator mentions the target:

```bash
botmux create-group --bot reviewer-a --bot reviewer-b --name "PR #123 review" \
  --chat-mode topic \
  --kickoff-bot reviewer-b --kickoff-prompt "Please review PR #123"
```

For a steward creating a separate task group, isolated worktree, and long opening brief, use one native command (a single-Bot group infers its only target):

```bash
botmux create-group --bot <worker> --name "<task>" \
  --worktree <repo> --kickoff-prompt-file <task-file> \
  --kickoff-as-owner --json-status
```

- `--bot`: at least one, repeatable. Prefer the bot's display name or full AppID. **The first one is the creator.**
- `--chat-mode topic`: create a topic group (each top-level message is its own topic); `group` or leaving it out makes a regular group. The group type can only be chosen at creation and cannot be changed later.
- `--kickoff-bot` + `--kickoff-prompt`: once the group exists, the creator @mentions that bot with the brief. Targets accept a display name, cliId, open_id or larkAppId with the same resolution rules as `--bot`; omit the target with exactly one local bot. A creator cannot wake itself with its own message; add `--kickoff-as-owner` for that single-Bot task group.
- `--kickoff-prompt-file <path|->`: read a UTF-8 long brief from a file, or stdin with `-`. It is mutually exclusive with `--kickoff-prompt`; empty, malformed UTF-8 and oversized input fail before creation.
- `--kickoff-as-owner`: send as the owner from a capable steward session, using the real credential grant to preflight `im:message.send_as_user` plus the `im:chat.members:read` needed for a safe bot mention. Before creation, normalize the authenticated session owner's union_id into the creator app's open_id; sending requires that owner to join and receive group ownership. A confirmed single-Bot chat omits `@`; multiple or uncertain membership uses the live `/bot/v3/info` name fetched with the target app's own credentials (the cache is only a discovery hint, and a name change before send aborts the kickoff). Failure never falls back to a creator self-message.
- `--working-dir <path>`: bind the new group to this directory for every joined local bot, so new topics skip the repo picker.
- `--worktree <repo>`: create, register, and bind an isolated worktree for only the kickoff target (or the creator without kickoff). It is mutually exclusive with `--working-dir` / `--cwd` / `--dir`; `--worktree-branch` and `--worktree-base` select the branch and base. A pre-chat creation failure rolls back the clean worktree. Claim phases are journaled in the ownership record for crash recovery, and rollback never path-deletes a human replacement. Once chatId exists the worktree is retained.
- `--json-status`: print a structured status line after the chatId. With `--worktree` it adds `worktreePath` / `worktreeBranch` / `worktreeBound` / `worktreeBindingError`; without it those fields stay absent. A required binding failure suppresses kickoff and returns `success:false` with non-zero exit; reuse the existing chatId rather than creating another group. A requested but unsent kickoff also exits non-zero.

See `botmux create-group --help` for every flag, including cross-machine team groups (`--team` / `--agent`).

## Other configuration commands

| Command | Purpose | See |
|------|------|------|
| `botmux voice` | Configure voice summaries and speech recognition | [Voice](/en/voice) |
| `botmux session-tmp status\|root\|idle-max-days` | Configure session scratch placement and opt-in idle retention | [Global Settings](/en/global-settings#session-tmp) |
| `botmux plugin ...` | Create, install, and enable plugins | [Plugins](/en/plugins) |
| `botmux sandbox-network-policy ...` | Configure network access policy for local Linux sessions | [Sandbox](/en/sandbox) |
| `botmux env-policy get\|set\|unset` | Configure which environment variables bot processes inherit | [bots.json](/en/bots-json) |
| `botmux worker-budget status\|set\|unset` | View or adjust the memory check run before a session starts | [Global Settings](/en/global-settings) |
| `botmux feedback storage ...` | View or switch where feedback data is stored (SQLite / PostgreSQL) | [Feedback Storage & Migration](/en/feedback-storage) |
| `botmux session start/send/publish ...` / `botmux headless ...` | Start sessions and fetch results from scripts or CI without a Lark group | [Headless Automation Sessions](/en/headless-session) |
| `botmux model-proxy serve` | Start a local OpenAI-compatible endpoint (experimental) | [Model Proxy](/en/model-proxy) |

## Advanced: multi-replica deployments (primary mode)

Single-machine deployments can skip this section.

With `BOTMUX_COORDINATION_MODE=primary`, session state lives in PostgreSQL and is shared across machines (replicas). In this mode:

- Local `delete`, `resume`, `suspend` (except `--dry-run`), `maintenance suspend-idle`, and delete / resume inside `list` are refused. Close or resume from the session card in the original topic, so the action goes through the shared session-control channel.
- `list` still works, but only displays sessions and never cleans up local ones.

A session runs only on the replica that owns it, while Lark callbacks and browser requests may land on any replica:

- **"Show / Hide output" button**: applied by the owning replica, which updates the original card. It takes effect only for people allowed to operate the session; clicking an old card or lacking permission shows a hint to use the latest card.
- **Web terminal across replicas**: a request that lands on another replica is forwarded one hop to the owner. Configure:
  - `BOTMUX_TERMINAL_ROUTE_HOST`: the IP other replicas can reach this one at (e.g. the Pod IP); must be an IP. If unset, this replica doesn't take part in forwarding.
  - `BOTMUX_TERMINAL_ROUTE_PORT`: the port other replicas use for this Dashboard (e.g. a NodePort); defaults to `BOTMUX_DASHBOARD_PORT`.
  - Cookies, Authorization, and other login credentials are never forwarded.
- **What works across replicas**: only terminal links in Lark cards, which carry their own credential. The terminal embedded in the Dashboard, the touch-screen dynamic link, and takeover with write access must reach the owning replica directly (e.g. session-sticky load balancing); otherwise they return 403.
- Deployments without primary mode are unaffected.

## Evidence retrieval: index first, then selected details

```bash
botmux history --scope chat --view index --limit 50
botmux history --view index --query "queue" --type text,interactive --since "2026-11-14T00:00:00+08:00"
botmux quoted om_example_one om_example_two --no-download
```

The default full history and single-message quoted JSON remain compatible. Index mode avoids card/forward expansion and returns previews of up to 240 characters plus resource counts. `--no-download` preserves resource metadata without downloading attachment bytes. Batch quoted accepts up to 20 IDs, deduplicates them, preserves successful input order, and returns `messages`/`errors`; partial failure exits with code 1 while retaining successful results.

Filters apply only within the fetched `--limit` window. `--since` is inclusive and `--until` exclusive; use ISO timestamps with a timezone. The `retrieval` block reports counts, filters, deferred details and detail failures. An index candidate marked `queryMatch=deferred` requires a detail read to verify the keyword. Index mode cannot be combined with `--with-card-json`. Message requests are coalesced only within one invocation, separately by app and representation; the next invocation reads afresh. Both commands support `--help`.

## Worker Memory Protection

`botmux worker-budget status` shows available memory, the reserve, the memory PSI limit, and whether worker startup is allowed. Background recovery failures are logged and batched into a DM to the bot owner. A rejected current request receives only a brief unavailable status in its conversation.

Owner DMs are batched per bot over 2 seconds and count distinct affected sessions. Each bot/owner pair attempts at most one DM every 5 minutes, with a cooldown that survives daemon restarts. Failed sends also enter cooldown; a later rejection can trigger another attempt after it expires. An unresolved owner is logged. If the cooldown cannot be persisted, deduplication falls back to the current process. These notifications are independent of the optional Dashboard host overload monitor.

## Background Recovery Diagnostics

Process-start and DNS/runtime preparation failures during background recovery are batched into a DM to the bot's current owner. A current request receives only a brief unavailable status. Pi installation changes also notify the owner while retaining suspension after the current task settles and cold-starting on the new version for the next input. Startup, installation and memory alerts have independent 2-second batching windows and 5-minute cooldowns.

Mojo lineage-quarantine and legacy-configuration notices remain pending through blank recovery and owner-only historical input replay. They are delivered only after a nonempty input with an explicit turn is accepted. A rejected input or failed notice delivery keeps the pending marker for a later input. Silent tasks, meeting receivers and sessions without an IM transport retain their existing output restrictions.

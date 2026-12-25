# Global Settings (config.json)

Some switches apply to the **whole machine**, not to one bot: when to auto-update, whether to clean up idle sessions on a schedule, who gets pinged when the host is overloaded. They live on the Dashboard's "Global Settings" page. Saving writes them to `~/.botmux/config.json`, shared by every bot on this machine.

> To change a single bot (working directory, admins, CLI, and so on), see [bots.json](/en/bots-json). For environment variables used inside sessions, see [Environment Variables](/en/env).

## Where to change them

1. Open the Dashboard and click "Global Settings" in the left nav.
2. The page has its own table of contents with three modules: **General**, **Meeting Agent**, and **System & Maintenance**. Click an entry to jump to it.
3. Toggles save as soon as you flip them; text inputs (group prefix, proxy, callback URL, and so on) need their "Save" button. Most settings need no restart.

You can also edit `~/.botmux/config.json` directly. Every item below lists its JSON field name for hand edits or backups. If "Allow tokenless read-only dashboard access" is on, visitors without a token can view but not change anything.

## Quick reference

| I want to… | Dashboard location | Field | Default |
|---|---|---|---|
| Install new versions daily | System & Maintenance → Auto Maintenance → Auto update | `maintenance.autoUpdate` | Off |
| Restart after a new version is installed | System & Maintenance → Auto Maintenance → Auto restart | `maintenance.autoRestart` | Off |
| DM the primary bot admin about new versions | System & Maintenance → Auto Maintenance → New version DM reminders | `maintenance.notifyOnNewVersion` | Off |
| Close long-unused sessions on a schedule | General → Scheduled tasks → Auto-clean idle sessions on a schedule | `sessionCleanup` | Off |
| Get a DM when the host is overloaded | General → Host overload alert | `hostOverloadAlert` | Off |
| Run scheduled tasks in a specific timezone | General → Scheduled tasks → Timezone | `scheduleTimeZone` | Follow host |
| Prefix group names created by `/g` | General → Group Creation | `groupNamePrefix` | None |
| Prefix automatic session titles in Codex Desktop | [Config file only](#codex-app-title-prefix) | `codexAppTitlePrefix` | None |
| Turn idle auto-compact on for every session by default, with fewer notices | [Config file only](#idle-auto-compact) | `idleAutoCompact` | Off, every notice posted |
| Let allowlisted collaborating Bots read or edit a specified document under the Owner's task authorization | [Config file only](#owner-read-delegation) | `ownerReadDelegation` | Off |
| Hide worktrees in the repo picker | General → Repo Picker | `repoPickerMode` | Repos + worktrees |
| Put new worktrees on a larger disk | General → Worktrees | `worktreeRoot` | Next to the main repo |
| Put session build/tool scratch on a larger disk | General → Session temporary directories | `sessionTmpRoot` | `~/.cache/botmux/session-tmp` |
| Reclaim active-session scratch after a proven idle period | General → Session temporary directories | `sessionTmpIdleMaxDays` | 0 (off) |
| Let Claude carry on by itself after a transient model-service failure | General → Auto-continue after provider failures | `providerRecovery` | Off |
| Download new versions through a proxy | System & Maintenance → Auto Maintenance → GitHub download proxy | `httpProxy` | Not set |
| Skip pasting the callback URL after `/login` | General → Access → OAuth callback base URL | `oauthRedirectBase` | Not set |
| Use custom Feishu / Lark OpenAPI gateways | General → OpenAPI base URLs | `larkOpenApiBaseUrls` | Official public endpoints |

## Custom OpenAPI base URLs

Private deployments, enterprise gateways, and custom reverse proxies can set OpenAPI origins independently for Feishu and Lark. Brands are **strictly isolated**: configuring one never reroutes Bots on the other.

- Dashboard: edit Feishu and Lark separately under "General → OpenAPI base URLs". Blank means no user-wide override.
- CLI:

```bash
botmux lark-openapi set feishu https://open-api.example.com
botmux lark-openapi show
botmux lark-openapi clear feishu
```

- Config file (preserve other existing fields):

```json
{
  "larkOpenApiBaseUrls": {
    "feishu": "https://open-api.example.com",
    "lark": "https://open-api.example.com"
  }
}
```

Highest-to-lowest precedence: per-Bot `openApiBaseUrl` in `bots.json` → brand-specific `BOTMUX_FEISHU_OPEN_API_BASE_URL` / `BOTMUX_LARK_OPEN_API_BASE_URL` → user `larkOpenApiBaseUrls[brand]` in `config.json` → bound-platform default → official `https://open.feishu.cn` / `https://open.larksuite.com`.

Only an origin is accepted. HTTPS is required except for `127.0.0.1`, `localhost`, and `[::1]`, where HTTP is allowed. One trailing `/` is stripped; userinfo, paths, query strings, fragments, whitespace, and control characters are rejected. Dashboard and CLI writes fail closed. Invalid hand-edited files or environment values produce one warning and fall back without preventing daemon startup.

Saving immediately replaces the SDK Client/uploadClient and rebuilds the WSClient on online daemons. **No restart is needed and running sessions, workers, and tmux are not interrupted.** CLI writes and platform updates broadcast best-effort; a daemon's 30-second reconciliation covers manual edits or missed notifications. `NO_PROXY` / `HTTPS_PROXY` selection is recomputed for the new origin.

Platform defaults live separately in `~/.botmux/data/platform-client-defaults.json` and never overwrite user `config.json`. An empty platform value, an `unbound` control frame, or `botmux unbind` clears this cache and hot-switches back to user configuration or official defaults. The web Open Platform console, `accounts.*`, and `applink.*` always retain their official hosts.

## Auto update and auto restart

Want botmux to upgrade itself every day → turn on "System & Maintenance → Auto Maintenance → Auto update" and pick a time.

- **Auto update** (off by default): once a day at the chosen time (default 04:00, Beijing time) it checks for a new version and, if there is one, updates using the way you installed botmux (npm / pnpm / Bun global install). It **installs only, no restart**; the new version takes effect on the next restart.
- **Auto restart** (off by default, requires auto update): restarts only when this run **actually installed a newer version**. No new version, no restart. It has no schedule of its own.
- If any session is busy at that time, the whole run is skipped and moves to the next day, so working sessions are never interrupted.
- Auto update is unavailable when running from source (local dev install); the page says so.

After an intentional restart (manual restart, restart after auto update, rollback), the first bot DMs its first administrator a restart report by default. To turn that off, put `"maintenance": { "notifyOnRestart": false }` in `config.json` (there is no toggle on the page for it).

```json
{
  "maintenance": {
    "autoUpdate": { "enabled": true, "time": "04:00" },
    "autoRestart": { "enabled": true }
  }
}
```

### New version DM reminders {#version-notifications}

“New version DM reminders” are off by default. Enable them in Dashboard auto-maintenance settings or through the `/dashboard settings` card in Lark. The corresponding configuration is `"maintenance": { "notifyOnNewVersion": true }`.

When enabled, botmux checks hourly for a new version and sends a DM only through the primary bot to its resolved primary admin; it doesn't notify every other bot. This is independent of auto update, auto restart, and restart reports: it only checks and reminds, never installs an update. When disabled, it neither checks nor sends reminders. See the repository's [version notification notes](https://github.com/deepcoldy/botmux/blob/master/docs/version-notifications.md) (Chinese) for delivery, deduplication, and retry details.

### Auto-upgrading Codex inside sessions

Location: General → Experimental → Automatically upgrade session Codex versions. Experimental, off by default.

When on and a newer Codex is installed on the machine, running Codex sessions switch to the new process **when it is safe and idle**, then resume the same thread without starting an extra turn. Sessions with background work, or whose state can't be confirmed safe, wait. The toggle takes effect immediately.

## Codex App session title prefix {#codex-app-title-prefix}

Botmux names new `codex-app` sessions after the first actual task. To identify them in Codex Desktop, add this top-level field to `~/.botmux/config.json`, keeping your other settings:

```json
{
  "codexAppTitlePrefix": "botmux: "
}
```

For example, “Debug image uploads” becomes `botmux: Debug image uploads`. Spaces and separators are kept as configured. The prefix is limited to 24 Unicode code points and the full title to 48. Omit the field or leave it empty for no prefix. It applies to automatic titles for new sessions from all `codex-app` bots on this machine. It doesn't change existing titles or sessions, other CLIs, or Feishu group names.

## Idle auto-compact defaults {#idle-auto-compact}

[`/idlecompact`](/en/slash-commands) is turned on session by session. To have sessions on this machine start with it on, or to post fewer compact notices, add this top-level field to `~/.botmux/config.json`, keeping your other settings:

```json
{
  "idleAutoCompact": { "enabled": true, "minutes": 50, "notify": "compacted" }
}
```

| Option | Meaning | Default |
|---|---|---|
| `enabled` | Whether sessions with no setting of their own start with it on | Off |
| `minutes` | Idle minutes before those sessions are compacted, 1–59 | 55 |
| `notify` | Which notices are posted in the topic: `all` every one; `compacted` no "skipped, context too small" notice, while completed compacts and failures (write refused, interrupted) are still posted; `none` nothing, log only | `all` |

- Precedence: a session's own setting (`/idlecompact on|off|minutes` or the card button, an explicit off included) > the bot's `idleAutoCompact` in bots.json (overrides this field by field) > this.
- The default is applied when a session's worker becomes ready, and checked again by the once-a-minute idle sweep, so a change takes effect within a minute without a restart. A session on by default is handled exactly like one turned on by hand.
- Note: `idleSuspendMinutes` (idle timeout) and `maxLiveWorkers` (live session cap) do not wait for the compact. To compact before suspending, set `minutes` a few minutes below `idleSuspendMinutes`. Conversely, a session with idle auto-compact on (by hand or by default) that has run a turn is skipped by the operator idle sweep (`botmux maintenance suspend-idle`), CPU idle-spin reclaim and memory-pressure reclaim until it is suspended or its worker restarts; with the global default on, that covers every supported session.
- Applies only to sessions that support `/idlecompact`: Claude Code; Codex on the tmux/hc backend without RPC input; and the Qoder CLI (any local backend; remote-runner, adopted, headless, and VC-receiver sessions excluded).

## Scheduled cleanup of idle sessions

Lots of open sessions eat memory. Want sessions nobody has used for a while to close on their own → turn on "General → Scheduled tasks → Auto-clean idle sessions on a schedule".

![Scheduled tasks block: timezone, Codex archive, idle cleanup](/img/settings-schedule-idle-cleanup.png)

| Option | Meaning | Default |
|---|---|---|
| Auto-clean idle sessions on a schedule (`enabled`) | Master switch | Off |
| Idle threshold (`olderThanHours`) | How old the last message must be: 24 hours / 72 hours / 7 days / 14 days / 30 days | 7 days (168) |
| Check interval (`intervalMinutes`) | Minutes between checks, minimum 5 | 60 |
| Archive Codex threads on close / cleanup (`archiveCodex`) | Archive the matching Codex thread when a session closes (manual close or idle cleanup), restore it on reopen | Off |

Override this switch for one Bot under Dashboard “Bot Config → Sessions → Codex native archive” (follow global, on or off; shown for Codex bots only), or with `/config set archiveCodex on` or `/config set archiveCodex off`; `/config unset archiveCodex` restores inheritance. The corresponding Bot entry in `bots.json` also accepts `"archiveCodex": true` or `false`. Command changes apply to subsequent closes and cleanup immediately; an in-progress close keeps its initial value. Previously archived sessions can still be restored.

It uses **the same rules** as the manual "Clean idle" button on the Session Control page, just unattended. Only truly idle sessions are closed: sessions that are running, locked, waiting on a repo pick, or carrying an alert for you are left alone.

```json
{
  "sessionCleanup": { "enabled": true, "olderThanHours": 72, "intervalMinutes": 60 }
}
```

## Host overload alert

When the host is overloaded, new sessions tend to time out during cold start. Want to know right away → turn on "General → Host overload alert".

1. Turn on "Enable overload alert".
2. Pick a **notification Bot** (one per machine is enough). The page shows the recipient: that Bot's **first administrator**.
3. Adjust the two thresholds if needed.

That Bot then checks host load and memory every 30 seconds. It DMs the admin once when the host **enters overload** and once when it **recovers**. Bouncing in and out won't spam you (two "entered" alerts are at least 15 minutes apart).

| Threshold | Counts as overloaded when | Default |
|---|---|---|
| Load enter threshold (`enterLoadRatio`) | 15-minute load average > CPU cores × this value | 1.5 |
| Memory enter threshold (`enterMemUsedFrac`, entered as a percentage) | Used memory reaches this share | 92% |

The recovery lines are built in (load = cores × 1.0, memory 85%). If you set an enter line at or below its recovery line, the recovery line is pushed down to 95% of the enter line to avoid flapping.

Notes:

- The notification Bot must be able to send Feishu messages (not an API-only bot) and must have an administrator.
- Environment variables can tune it too: `BOTMUX_OVERLOAD_ENTER_LOAD_RATIO`, `BOTMUX_OVERLOAD_EXIT_LOAD_RATIO`, `BOTMUX_OVERLOAD_ENTER_MEM_FRAC`, `BOTMUX_OVERLOAD_EXIT_MEM_FRAC`, `BOTMUX_OVERLOAD_MIN_REALERT_MS`. They take priority over the page.
- `BOTMUX_OVERLOAD_ALERT=0` turns the feature off completely, whatever the page says.

## Memory protection (check before starting a session)

This is on by default and usually needs no attention. Before starting or resuming a session process, botmux checks memory. If:

- available memory is below the **reserve** (default 25% of total memory, capped at 4 GiB), or
- memory pressure (Linux PSI `full avg10`) reaches the **limit** (default 20%),

it doesn't start the process and replies in the session asking you to free memory and resend. When the shortfall is small, it first suspends a few idle sessions to free memory and tries once more.

There are no toggles for this on the page. Use the CLI to view and change it:

```bash
botmux worker-budget status                          # current memory, thresholds, and where they come from
botmux worker-budget set --min-available-mib 2048    # reserve 2 GiB
botmux worker-budget set --max-memory-full-avg10 30  # pressure limit 30%
botmux worker-budget set --memory-admission-enabled false   # turn the check off
botmux worker-budget set --session-memory-max-mib 4096      # cap each session at 4 GiB (needs cgroup v2)
botmux worker-budget unset                           # drop overrides, back to defaults
```

These map to the `worker` field in `config.json` (`memoryAdmissionEnabled`, `minAvailableMemoryBytes`, `maxMemoryFullAvg10`, `sessionMemoryMaxBytes`). They don't change how many sessions each bot keeps resident (that's `maxLiveWorkers` in bots.json).

## Scheduled task timezone

Location: General → Scheduled tasks → Timezone. Default: follow host.

[Scheduled tasks](/en/schedule) fire, parse phrases like "tomorrow 9:00", and display times on cards and the Dashboard in this timezone. If the server is abroad but you're in Beijing, pick `Asia/Shanghai`.

Priority (earlier wins):

1. Environment variable `BOTMUX_SCHEDULE_TIMEZONE`
2. Timezone chosen on the page (`scheduleTimeZone`)
3. Host system timezone

An invalid timezone name is skipped and the next level is used. The auto-update time is not affected; it always uses Beijing time.

## Group creation and repo picker

- **`/g` group name prefix** (General → Group Creation, `groupNamePrefix`): groups created with `/group` or `/g` get this text in front of their name, e.g. `AI-chat·`. Other ways of creating groups don't. Clear it and save to turn it off; takes effect within about 2 seconds. See [Create a session group](/en/group).
- **Repo picker card mode** (General → Repo Picker, `repoPickerMode`): `all` (default, repos plus their worktrees) or `repos` (main repos only). With `repos`, `/repo <worktree path>` still takes you into a worktree.
- **Worktree directory** (General → Worktrees, `worktreeRoot`): botmux creates new worktrees under this directory, e.g. `/data00/worktrees`. Useful when the system disk is small and a larger data disk is mounted. Worktrees are laid out under it by the main repo's own path: a worktree of `/root/iserver/botmux` becomes `/data00/worktrees/root/iserver/botmux-wt-…`, so repos with the same name in different places don't collide. Use an absolute path (may start with `~/`) to an existing, writable directory. Only affects worktrees created from then on; existing ones stay where they are and keep working, also if you change the directory again later. If the directory later goes missing or stops being writable (e.g. the data disk isn't mounted, or was remounted read-only), new worktrees are created next to the main repo instead and a warning is logged. Clear it and save to go back to creating them next to the main repo; takes effect within about 2 seconds.

A pending `/tw` or `/repo wt` request and a deleted-worktree recovery retain the recorded path. If it is under the current `worktreeRoot` and that directory is missing or unwritable, restore the volume and retry. Botmux checks whether the directory exists and is writable. A writable, empty mount point left on the system disk after unmounting passes that check. Set `worktreeRoot` to a subdirectory on the data volume, such as `/data00/worktrees`, that disappears when the volume is unmounted.

## Session temporary directories {#session-tmp}

Location: General → Session temporary directories. Each session has its own backing directory for `TMPDIR`, temporary clones, build outputs, tool caches, Unix sockets and FIFOs, while tools continue to see the short `/tmp/bm<uid>/<alias8>/...` spelling.

- **`sessionTmpRoot`**: unset by default, retaining `~/.cache/botmux/session-tmp`. To move scratch to a data disk, use `/data00/session-tmp` or `~/session-tmp`. The directory must be outside BOTMUX_HOME, private to the current user (0700), existing, writable and searchable. It must be empty on first use or carry botmux's dedicated ownership marker. Ordinary non-empty directories, filesystem roots, other users' directories and shared-writable directories are rejected.
- If a configured directory later disappears or becomes unwritable, new spawn/resume **fails explicitly**. Botmux does not recreate a mountpoint or silently fall back to the system disk, and running processes are not migrated. A session with existing default scratch stays pinned there; after a normal close or explicit idle collection, its next resume uses the new root. A → B → C switches retain every historical root for close-time and periodic cleanup.
- **`sessionTmpIdleMaxDays`**: default `0`, which fully protects active-session scratch. A positive integer enables collection only when the whole tree exceeds the age threshold, the ordinary grace has elapsed, process/environment/cwd/open-file probing succeeds with zero references, and the final claim-lock/rename checks pass. Mounted trees, unavailable enumeration and unreadable metadata are always retained.

⚠️ Idle collection is deliberately lossy capacity management. It does not close the session or delete Botmux session rows / CLI-native conversation history, but clones, build outputs, downloads and browser/tool state inside scratch are permanently removed. Resume recreates only an empty directory, not those contents. Enable it only when such temporary contents are disposable.

Dashboard and CLI share validation. Saving changes config only and never restarts daemons:

```bash
botmux session-tmp status
botmux session-tmp root /data00/session-tmp
botmux session-tmp idle-max-days 30
# Restore the default root / disable idle collection
botmux session-tmp root --unset
botmux session-tmp idle-max-days --unset
```

Equivalent config:

```json
{
  "sessionTmpRoot": "/data00/session-tmp",
  "sessionTmpIdleMaxDays": 30
}
```

## Auto-continue after provider failures {#provider-recovery}

Whether Botmux has a Claude Code turn resume from where it stopped after a transient model-service failure (5xx, a connection dropped mid-response, no upstream account available on the gateway…). The `config.json` field is `providerRecovery`; a bot's own setting under Bot settings → Sessions → Auto-continue after provider failures (`providerRecovery` in bots.json) takes precedence field by field. Claude Code only; Codex capacity recovery uses `codexCapacityRecovery`.

**Off by default.** Then nothing is continued automatically: the failure card appears in the original topic (marked "not continued", with a Retry button), and when the provider's error named a recovery time the card shows "Provider expects recovery at HH:MM".

| Option | Meaning | Default |
|---|---|---|
| Auto-continue (`enabled`) | Master switch | Off |
| Keep trying for (`maxWaitMinutes`) | Counted from the last successful request; past it, automatic continuation stops and the failure card explains why. 1–240 minutes | Follows the prompt cache: 55 with a 1-hour cache, otherwise 15 |

When on:

- If the provider's error names its earliest availability (e.g. "available at 2026-11-13T11:10:16Z") or a `Retry-After`, the turn continues then, plus a few seconds of jitter; otherwise after 2 s, 8 s, 30 s, 1 min, 2 min, 5 min, then every 5 minutes. A continuation that makes progress and fails again restarts the short intervals.
- If the provider's time lies beyond the limit, it stops right away and the failure card names that time.
- A wait longer than a minute is announced once in the topic ("upstream unavailable, auto-continuing at HH:MM") and shown on the status card; a new message, or a turn completed in the Web Terminal, cancels it.
- It never types into a CLI someone is using; it waits until the CLI is free, and if it is still in use at the limit it stops with the failure card.
- Why the default follows the prompt cache: with a 1-hour cache ("Claude prompt cache" set to 1 hour, and the gateway really serving 1-hour caching), resuming within 55 minutes reads the cache and is cheapest; a 5-minute cache expires within minutes, so the limit only decides when to hand back to a human, and the default is shorter.
- Switching it off drops a pending continuation: the expected time disappears from the status card right away, and at the scheduled time it settles with an "auto-continue is off" card.

## Network and access

| Setting | Location | Purpose |
|---|---|---|
| GitHub download proxy (`httpProxy`) | System & Maintenance → Auto Maintenance | HTTP proxy for GitHub downloads when the standalone binary updates itself, e.g. `http://127.0.0.1:7890`. If empty, `HTTPS_PROXY` / `HTTP_PROXY` are used, otherwise it connects directly. npm / pnpm / Bun installs use their own proxy settings |
| OAuth callback base URL (`oauthRedirectBase`) | General → Access | After a Feishu authorization (e.g. `/login`), Feishu redirects here and the Dashboard finishes it, so you don't paste the callback URL by hand. Useful when botmux doesn't run on your own computer. Enter scheme + host + port only, e.g. `http://10.1.2.3:7891`. After changing it, open any bot's "Session-group tag" row and click "Fix Open Platform callback", otherwise Feishu returns error 20029 |
| Remote terminal access (`remoteAccess`) | General → Access | On by default once bound to the [central platform](/en/platform) (missing or `true` means on; only explicit `false` turns it off). When on, the Dashboard, session terminals, card terminal entries, and webhook URLs use platform links; off uses local or self-hosted reverse-proxy links. Has no effect when unbound |

For the web terminal itself, see [Web Terminal](/en/web-terminal).

## Owner authorization for collaborating Bots to read or edit documents {#owner-read-delegation}

**Off by default and configurable only in `config.json`.** When enabled, a Super-Agent turn started by the Router Owner and executed by an allowlisted Worker Bot may reuse an existing Bot's Owner user authorization on this machine. By default it only allows read-only `lark-cli --as user` queries; only when the Owner explicitly assigns an edit to an existing Feishu document in the current task does the Router include that document's edit scope in the signed delegation, allowing targeted `docs +update` edits on that document. Other writes, cross-document operations and non-read commands are refused. The Worker never receives the user token: the local daemon proxies the request and returns only the response. This path never requests new scopes; if the Owner's existing authorization is unavailable it returns an error.

```json
{
  "ownerReadDelegation": {
    "enabled": true,
    "managedProfileAppId": "cli_existing Bot with Owner authorization",
    "allowedWorkerAppIds": ["cli_allowlisted collaborating Bot"]
  }
}
```

| Field | Meaning | Default |
|---|---|---|
| `enabled` | Master switch; must be explicitly `true` | Off |
| `managedProfileAppId` | Existing Bot App ID (`cli_...`) whose Owner user authorization is reused; must be configured on this machine and its Owner must match the requester | Not set; inactive |
| `allowedWorkerAppIds` | Worker Bot App IDs (`cli_...`) allowed to use the delegation; other Bots never receive or use it | Empty; inactive |

- **Authorization scope**: only turns started by the Router Owner are accepted, with the requester being the Router's Owner and the same person as the Worker's local Owner (checked by union_id). A signed delegation is bound to the exact ticket, turn, Worker app, chat and thread, valid for at most 24 hours; the Worker rechecks the policy, session, requester and delegation before each use. The Router turns the document edit scope explicitly stated in the Owner's current task into a signed grant, without asking the Owner to confirm again or pass extra parameters. Every Super-Agent Worker turn, including a same-app local Worker, needs a delegation signed for its authenticated requester; a session or ticket Owner cannot substitute for that requester. A direct human Owner turn outside that Worker flow may use the same policy. Other speakers, non-Owners, bot-only callers, incomplete configuration or a Worker not on the allowlist are refused.
- **Read-only boundary**: through this Owner delegation, only read-only `lark-cli --as user` commands are allowed (classified by the command's Risk line; raw `api` counts as read-only only for GET/HEAD), plus the explicitly listed read-only search/fetch POST endpoints. Writes, high-risk writes and other commands are refused, and the Owner token is never placed in the Worker environment or artifacts; existing non-delegated identity paths are unaffected. Native-lark Workers whose `triggerUserAuth.capabilities` explicitly omit `lark-user` do not support Owner delegation: when the policy targets such a Worker, it returns `owner_read_native_unsupported` instead of silently switching to the machine login. Successful delegations, proxy execution outcomes and refusals that reach Owner-read evaluation write audit log lines without the token; ordinary non-delegated identity fallback keeps its existing logs.
- **Document edit boundary**: only when the Owner explicitly assigns an edit to an existing document in the current turn does the delegation carry that document ID and the `docs +update` operation, still bound to the exact ticket, turn, Worker app, chat and thread. The target passed by the Router must be a document token or a `/docx/` link; a `/wiki/` link must first be resolved to the underlying docx token (the wiki node token is not a document token), e.g. `lark-cli wiki +node-get --node-token <url> -q '.data.node.obj_token'`. The Worker may run only the allowed targeted edit commands on that document (`str_replace`, `block_insert_after`, `block_copy_insert_after`, `block_replace`, `block_move_after`, `block_delete`, `append`); whole-document `overwrite`, deleting the document, permission changes, other documents and other writes are refused. Read-only tasks carry no edit grant and stay read-only. Native-lark Workers whose `triggerUserAuth.capabilities` explicitly omit `lark-user` do not support Owner document edit delegation either: when the policy targets such a Worker, the daemon returns `owner_document_edit_native_unsupported` before comparing the granted document, and the runner refuses the command explicitly (exit 77) and **does not silently retry through the machine lark-cli login**. Without this boundary, an edit granted only for document A could run as the machine identity, which is not equated to the Owner and could write document B, bypassing both the single-document limit and the Owner identity boundary. Grant-aware native proxy support may be added later.
- **Failure behavior**: missing configuration, signature or binding mismatch, an expired delegation, a non-Owner requester, a closed session, a document scope mismatch or unavailable Owner authorization makes the delegation inactive and proxy requests return an explicit error; unauthorized write requests are refused. Turning the switch off or removing a Worker from the allowlist immediately stops using the Owner identity for later requests. Cancelling an edit before it can reach upstream prevents dispatch. Once upstream dispatch has begun, a timeout, disconnect or response-processing failure returns `owner_document_edit_upstream_ambiguous` with `retry=verify_revision_first`; the daemon never replays it automatically, and the caller must not retry blindly—read the document and reconcile its revision and actual content first. This path never widens permissions or requests new scopes; report the blocker when authorization is unavailable.

## How built-in skills reach the CLI

botmux's built-in skills (sending messages, creating schedules, and so on) need to be handed to the CLI. For CLIs that only have a global skills directory, such as Codex and OpenCode, there are three modes (`skills.builtinInjection`):

| Value | What it does |
|---|---|
| `prompt` (default) | Leaves the CLI's global directory alone; puts a short catalog in the session prompt and fetches full instructions on demand. Doesn't affect CLIs you run by hand |
| `global` | Installs into the CLI's global skills directory for the most native experience, but your own manual `codex` runs will see them too |
| `off` | Adds neither; only a pointer to `botmux --help` |

This is the machine-wide default. Change it with `botmux skills injection [global|prompt|off|unset]`; no argument shows the current value. If a bot sets `skillInjection` in bots.json, the bot's own value wins. See [Skill](/en/skill-cli).

## Separate sessions for each person in a group (XPI, experimental) {#xpi}

**Off by default.** While it's off, everyone in a group shares one session: a message someone sends while the bot is busy is queued as usual and handled after the current task.

When on, **each human in the same group gets their own CLI context and git worktree**, so people can work in parallel without interrupting each other:

- Messages are still public in the group; each person's just go to their own "lane".
- Quoting a task someone else is running goes through a suggestion / confirmation flow instead of jumping into their task; other messages continue in the sender's own lane.
- Send `/lane status` in a topic to see your lane's branch, worktree, uncommitted changes and unpushed commits; `/lane close` closes your lane safely (it refuses while a task is running or files are uncommitted, pushes unpublished commits before reclaiming, and never merges or deletes branches on its own).
- When an agent messages another bot, it has to say whether that's a separate task or input for the current one with `botmux send --as independent|suggestion`.

To turn it on: Dashboard **Global Settings → General → Experimental → Cross-principal interruption isolation (XPI)**, which is `dashboard.crossPrincipalInterruption: true` in `config.json`. It applies to every bot on this machine and **takes effect from the next message, no restart needed**. To force it on or off for a single daemon process, set `BOTMUX_XPI_ENABLED=true` / `false` in its environment; that wins over the Dashboard switch.

Keep it off when people need to share one context and set of files; turn it on when their tasks are fully independent.

## FAQ

**Do I need to restart after editing config.json?**
Most toggles on the page take effect as soon as you save. After hand-editing the file, check the values on the page; when in doubt, run `botmux restart`.

**Auto update is on, so why didn't it update?**
Possible reasons: a session was busy at that time (moved to the next day); botmux wasn't running at that time and came back more than an hour later (skipped for that day); you're already on the latest version; this is a local dev install or an unsupported install layout (shown next to the "Auto Maintenance" title).

**I never get overload alerts?**
Check that a notification Bot is selected, that Bot is online, and it has an administrator. Also check whether `BOTMUX_OVERLOAD_ALERT=0` is set.

**Should backups include config.json?**
Yes. When moving machines, take `bots.json`, `.env`, `config.json`, and `data/` together. See [Environment Variables](/en/env).

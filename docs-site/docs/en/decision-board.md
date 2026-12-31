# Decision Board and Steward

Make one bot your **steward**: you hand it tasks and it pushes them forward in the relevant chats. Anything that needs your call goes onto the **decision board**. You write a decision per item (screenshots welcome), click **Submit** once, and the whole batch reaches the steward as **one message**. The steward executes it item by item and writes the results back to the board.

```text
You hand a task to the steward ──▶ steward creates an item, pushes in the related chats
                                        │
                                        ▼  something needs your call
                              Board: "Needs you"
                                        │  you write a decision, paste images (auto-saved draft)
                                        ▼  click "Submit N decisions"
                              One message to the steward ──▶ executed item by item, written back
```

> Off by default. Bots without a steward get no extra files, pages or prompt text.

## Turn it on in three steps

1. Open Dashboard → **Bot Config** → pick the bot → the **Steward** section under the "Sessions" category.
2. Turn on **Make this bot a steward** and pick a chat under **Steward chat**. A regular chat with only you and the steward works best; a topic chat works too, but each batch is posted as a new topic.
3. A **Decision board** entry appears in the sidebar. From now on, just hand tasks to the steward in its chat.

With "Make this bot a steward" on but no chat picked, you can still read the board and write drafts, but submitted decisions have nowhere to go; the page tells you to pick a chat.

Settings in the Steward section:

| Setting | What it does | Default |
|---|---|---|
| Make this bot a steward | This bot's sessions can maintain the board with `botmux board` | Off |
| Steward chat | Where you hand out tasks; submitted decisions go to this chat's session | Not set |
| Decision cards in Feishu | See "Deciding on a Feishu card" below | On |
| Add the steward to new chats | See "Adding the steward to new chats" below | On |
| Also add it to chats with only you and one bot | Same | Off |
| Find items that are ready to close | See "Finding items that are ready to close" below | Off |
| Instructions | The built-in rules are shown read-only; **append** your own (e.g. your progress standard or the path to your merge standard) or **replace** them entirely | Append |

You can also use `/botconfig` in Feishu:

```text
/botconfig set steward {"enabled":true,"chatId":"oc_…"}
/botconfig set steward {"enabled":true,"chatId":"oc_…","guideMode":"append","guideText":"Progress standard: …"}
/botconfig set steward {"enabled":true,"chatId":"oc_…","decisionCards":false}   # no decision cards
/botconfig unset steward          # turn the steward off; board data is kept
```

`guideMode` is `append` (after the built-in rules) or `replace` (replace them; `guideText` is then required).

## How the steward works

- **Rules on demand**: each turn in the steward chat carries just one extra system line pointing at the board and at `botmux board guide`. The rules themselves are not kept in context.
- **Posts as itself**: by default the steward posts in other chats as its own bot (`botmux send`). Target bots must receive its messages: enable "receive messages that @ this bot from other bots" in the Feishu developer console, and grant the steward bot talk permission in botmux.
- **Hands you the hard calls**: anything it cannot decide, or anything irreversible, becomes a "needs decision" item with two or three options, their consequences and its recommendation. Without a progress standard it only reports and nudges; it never merges, closes, releases, deploys or deletes on your behalf.
- **Not a workflow node**: a bot with the steward on is never assigned [workflow](./workflow.md) nodes and cannot be the orchestrator bot.

### Generic task snapshot (read-only, 0-Token)

Inside its own session, the steward can run `botmux steward snapshot` (`botmux steward digest` is a friendly alias) for a one-page factual snapshot of unfinished board items and their linked Bot sessions. It reads only the local board and the existing steward read-only interfaces—no model calls and no plugin required:

```bash
botmux steward snapshot
botmux steward snapshot --view active --stale-hours 48 --json
botmux steward snapshot --all-machines --message-preview-chars 160
botmux steward snapshot --include-pr --json
```

| Option | Meaning |
|---|---|
| `--view all\|active\|waiting\|decide\|accept` | Default `all`: every unfinished item, excluding done/closed. Other values filter one exact state: `active` does not include waiting, and `decide` does not include accept |
| `--stale-hours <N>` | Mark an item `stale` after N hours without progress on that item; default 72 |
| `--all-machines` | Reuse the same-owner, cross-machine read-only aggregate from `steward sessions`; an older platform is explicitly marked as a local-only fallback, never presented as remote data |
| `--include-pr` | Off by default. Only this explicit flag plus an item's own `pr=owner/repo#N` link enables a read-only query for that PR. Everything else never touches GitHub |
| `--message-preview-chars <N>` | Keep at most one latest-message preview per matched session through the standard redacted, allowlisted history boundary; default 160. `0` skips message reads entirely |
| `--json` | Stable structured JSON; without it, compact plain text |

The overview counts decide / accept / active / waiting, pending decision batches, due checks and stale items. Each item includes stage, waiting target, step progress, idle time, main chat and live `turnState` for linked sessions. Item count, sessions per item, message reads, PR reads and total bytes are bounded; degradation, unmatched links, failed lookups and cap omissions are marked explicitly. idle, closed and stale are facts—the snapshot never turns them into a “task completed” judgement by itself.

### Scheduled patrol: snapshot + your rules

Patrol has two layers: `steward snapshot` supplies generic facts, while **you define which tasks to watch, when to advance or notify, when to stay silent, and how often to run**. It works for engineering reviews, documents/research, data analysis, operations feedback, multi-agent projects and personal task lists; no team's or individual's PR-review process is built in.

Tell the steward your rules and cadence in its chat. It confirms or reuses those rules and saves one or more silent [scheduled tasks](./schedule.md). Every run starts with one `botmux steward snapshot --json`, then reports only increments under that rule. Use `botmux schedule list` to view rules and `schedule update / pause / resume / remove` to change, pause, resume or delete them. Independent topics and cadences can coexist.

Three user-defined examples (not built-in product templates):

```bash
# Engineering: this rule explicitly needs PR state, so it opts into --include-pr
botmux schedule add "30 9 * * 1-5" "[Engineering patrol] First run botmux steward snapshot --include-pr --json. Watch only linked engineering items; suggest closing only when the PR is merged and delivery is complete; notify only on new CI failure or new decision items; otherwise stay silent" --silent

# Product / research: no GitHub, only documents, research chats and delivered sessions
botmux schedule add "每日10:00" "[Research patrol] First run botmux steward snapshot --json. Watch document and research items; when a linked session delivers the requested result, update progress and move to needs review; do not nudge active work; notify only for new review items or blockers, otherwise stay silent" --silent

# Personal task list: only items idle for over 24h and newly delivered results
botmux schedule add "every 2h" "[Personal patrol] First run botmux steward snapshot --stale-hours 24 --json. Summarize stale items across chats and completed results awaiting follow-up; do not repeat an unchanged item; send nothing when there is no increment" --silent
```

`botmux board add` with an existing dedupe key (`--key`) updates that item, but it is refused when the item is done or closed, so a patrol cannot bring old items back. To really reopen one, use `botmux board set`.

### Finding items that are ready to close

A PR merged long ago, or the work an item waited on is done, yet the board still says "In progress". Turn on **Steward → Find items that are ready to close** (or `"closeHints":true`) and the daemon checks the board every 5 minutes (no model calls):

| Situation | Mark on the board |
|---|---|
| All linked PRs are merged (the default when no close condition is set), or the `--close-when` condition holds | Suggest closing |
| Every item in `--depends-on` has ended, or the PR used to judge closing was closed without merging | Suggest moving on |
| The `--next-check` time has passed with no update to the item since | Check in |

- **Hints only, no state change**: the mark shows on the overview row and the item page, and one history entry is added. The steward verifies and changes the state itself.
- **Steward notice**: new hints from one run are combined into **one** message in the steward chat and sent to the steward session; each hint is sent once. A failed delivery is retried on the next run.
- **Dismissing**: changing the item's state, or `botmux board set <n> --dismiss-hint`, clears the hint; the same hint does not come back.
- **Items without conditions are untouched**: an item with no linked PR, dependencies or check time is ignored.
- PR checks use this machine's GitHub credentials (`GITHUB_TOKEN` / `GH_TOKEN`, `~/.botmux/.env`, or `gh auth login`), and fall back to anonymous requests (60 per hour, shared by the whole machine). Open or closed PRs are checked at most every 10 minutes (a closed PR may be reopened, so it keeps being rechecked); only a merged PR is final and is not checked again. PRs that cannot be checked (not on GitHub, no access, rate limited) are left undecided for that run.

## Deciding on the board

### Overview

Three views: **Needs you** (including "needs review") / **In progress** / **All**, with search by title, repo or number at the top.

| Mark | Meaning |
|---|---|
| ● | The steward has new progress or a new reply since you last looked |
| ✎ | You have an unsubmitted draft |
| Open chat | Opens the item's main chat in Feishu; "+N more" under the title when there are several |
| No chat: (reason) | There really is no chat; the steward gave a reason |
| ⚠ No chat linked | Neither a chat nor a reason |
| 💡 Suggest closing / Suggest moving on / Check in | A hint from the board check (see "Finding items that are ready to close"), followed by the reason |

### Item page

From top to bottom:

- **Chats**: every chat of the item, main chat first and marked "Main", each with its own Open chat button; chats that could not be verified when linked are marked "Unverified".
- **Summary** and **current progress**.
- **Explainer** (when the steward attached one): pages are embedded right in the item page, with **Full screen** and **Open in new tab**; videos play in the page and can be scrubbed. Pages are generated by the steward and shown as untrusted content: no scripts, nothing external is loaded, only inlined images and styles, and they cannot read the Dashboard's sign-in or APIs. The overview and the Feishu card mark items that have an explainer.
- **Your decision is needed**: the question and options, with the steward's recommended option marked and its reasoning.
- **Your decision**: pick an option, write a note, paste or drop images (png / jpg / gif / webp, up to 10MB each, at most 8 per item).
- **History** timeline, plus linked PRs / sessions / commits.

**Previous / Next** at the top and under the decision box walk the list you came from (from "Needs you" they stay within it); opened straight from a Feishu link, they walk the view the item belongs to. Your draft is saved before switching.

### Drafts and submitting

- **Drafts are saved** on the server and never sent on their own. Your desktop and the Feishu sidebar share the same draft.
- If the steward changed the item after you started your draft, you get a "take another look before submitting" hint.
- Click **Submit N decisions** (on an item page: "Submit this decision" or "Submit (this + N other drafts)"). A dialog lists the drafts; unchecked ones stay as drafts.
- The checked drafts become one batch, delivered as **one turn** in the steward session; if the steward is busy, it queues behind the current turn.
- If delivery fails, "Recent submissions" shows why and offers **Deliver again**; undelivered batches are retried automatically after the daemon restarts.
- What you submitted is also posted verbatim in the steward chat: each item's number, title, main chat link, chosen option and your note, followed by the images. Long content is split across several messages, never cut.

### Deciding on a Feishu card

When the steward turns an item into a decision item or changes its options, a decision card for that item appears in the steward chat, so you can decide without opening the board:

- The card shows the title, a one-line status and the question, with one button per option; the steward's recommendation is marked and highlighted. Type a note in the box above to send it along with the option, or click **Send note only**. **Open in board** is at the bottom.
- Only you (the owner of the steward bot) can click; anyone else gets a no-permission message.
- A click works like submitting on the board: the item goes to the steward as its own batch and shows up in the timeline and "Recent submissions". The card switches to "Picked X, sending to the steward" and then "sent to the steward"; if delivery fails it shows why, and you can deliver it again on the board or click the same option again.
- Each item has one card. Later changes (new options, a web submission, the steward handling it, the item closing) update that card in place instead of posting a new one.
- When both the card and the web page submit for the same item, **the later one wins**, and the card says which batch it superseded or was superseded by. If the earlier batch has not reached the steward yet, it is voided and no longer pending. If it already reached the steward, which may be working on it, it stays pending, and the new batch tells the steward to mark that one as it actually went before acting on the new decision. Consecutive web submissions still run batch by batch as before.
- A web draft written before the steward changed the options (the chosen option is gone), or for an item no longer awaiting a decision, is still delivered when submitted, but does not supersede the card decision.
- With more than 6 options, content too long for a card, or an item that no longer awaits a decision (including closed or done), the card only shows the status and the board link.

To turn cards off, switch off **Decision cards in Feishu** in the Steward section of the bot settings. It only applies to bots with the steward on and a steward chat picked; other chats are unaffected.

### States

There are six: needs decision, needs review, in progress, waiting, done, closed. Finer workflow words (in review, fixing, mergeable, waiting on author …) go into the free-text stage.

## Chats linked to items

Every item links the Feishu chat where the work happens, so the board can take you there in one click.

- **New items need a chat or topic**: use `botmux board add ... --link chat=oc_…` for group-level work, or `--link thread=oc_…/omt_…` for a specific topic. Topic links aggregate only sessions with the same `larkThreadId`, preventing results from different topics in one group from leaking across items. If there really is no chat or topic (only an issue, not started, or the steward handles it itself), give the reason with `--no-chat "<reason>"`; adding a link later clears it. `board set` does not enforce this and existing items are not migrated; `board list` marks items with neither a link nor a reason as missing a chat so the steward can fill them in.
- **Chats are verified when linked**: both `chat=` and `thread=` are checked through their containing chat. The steward bot's daemon looks the chat up with the credentials of bots on this machine. The steward bot goes first, then the other bots in turn (only those with the same owner, same brand and Feishu credentials; on a machine shared by several people, other people's bots are never used; if the steward does not trust same-owner bots on this machine, only the steward itself is used).
  - Found: the chat name becomes the default label (a label given by the steward wins).
  - Not found by any bot: the write is rejected, listing each bot's reason. To write it anyway, add `--allow-unverified-chat`; the board marks it "Unverified".
  - Credentials are only used inside the daemon process on this machine; they are never stored or printed.
  - Linking an existing chat again re-verifies it: the chat name and verification status are refreshed, the steward's own label is left alone. Older links can get their name filled in this way.
- **Main chat**: with several chats (a task chat plus some PR review chats) the first one is the main chat, opened by the overview's Open chat button; change it with `--primary-chat oc_…`.

## Private-chat task board card

You can use a bot as your request entry point. You make requests only in your private chat with it. The bot opens a topic in the dispatch group, hands the task to the worker bot, and keeps an "unfinished tasks" card at the bottom of your private chat.

**Prerequisites**
- The bot recognizes you as its owner. Either you are set as its owner, or you are the first person on its allowlist.
- The bot and the worker bot are both members of the dispatch group.

**Setup**: in the Dashboard, open Bot defaults, select this bot, and go to the Steward section.
1. Turn on "Make this bot a steward" and "Unfinished task board card".
2. Leave "Steward chat" at "Your private chat (default)". Steward rules apply only in this chat, and the board card is sent only here.
3. Set "Dispatch group" to the group where new task topics are created.
4. Set "Worker bot" to the local bot that handles new tasks by default.
5. Send this bot one private message in Feishu. The rules apply from that turn, and the card appears at the bottom of the private chat.

You can also run `/botconfig set steward` with `enabled: true`, `taskBoardCard: true`, `dispatchChatId` and `workerBot`. You do not need to set `chatId`.

**Where the board is**
- In Feishu: the "unfinished tasks" card at the bottom of your private chat with this bot. The dispatch group never shows a board card.
- On the web: the decision board in the Dashboard. To get there, use "Open decision board" at the bottom of the Steward section.

You can switch "Steward chat" to a group instead. The rules and the card then move to that group. Choose "Your private chat (default)" again to switch back. `taskBoardCard` is off by default. If you turn it off, or turn the steward off, a card that was already sent shows as disabled at the next sync.

The card lists up to eight unfinished items, oldest first, with their number, title, and elapsed time. A title linked to a topic opens that topic. The card shows how many more items remain and provides an All link to the board. Only the owner can mark an item done; the action records the change in history without creating a batch.

The card refreshes when the ledger changes. When a private-chat turn ends with a final reply, the system posts a new card and collapses the old one if new messages follow it; otherwise it refreshes in place. A turn without a final reply does not trigger this step, so progress-only messages can temporarily leave the card above newer messages until the next sync. Use `botmux send --response-kind final` for replies that should trigger repositioning. Card failures do not prevent ledger writes.

### Rule variables

Steward instructions support `{{name}}` placeholders. Edit them in the Dashboard steward Variables section or set `vars` in `/botconfig set steward`, for example `"vars":{"group":"oc_…","owner":"owner"}`. `{{派活群}}`, `{{接活bot}}`, and `{{owner}}` prefer the dispatch group ID, worker App ID, and owner open ID as seen by this bot, respectively. When a source is absent, the matching `vars` entry is used; if both are absent, it is reported as missing. Keys contain 1–32 Chinese characters, letters, digits, or underscores; there can be at most 20 keys and each value can contain at most 2,000 characters. Configured variables are substituted once; missing valid variables remain in the text with a prompt to ask the owner, and values are not expanded again.

## Adding the steward to new chats

To post in a chat as itself, the steward has to be a member. So once a steward is on, whenever botmux creates a chat (`/group`, the session chat created from a direct message, `/fork --create`, `/relay --create`, Dashboard group creation, `botmux create-group` and every other entry point) and the steward's owner is a member or the initiator, the creating bot adds the steward too.

- **On by default.** If you do not need it (for example the steward posts as the owner instead), turn off **Steward → Add the steward to new chats**, or run `/botconfig set steward {"enabled":true,"chatId":"oc_…","autoJoinNewGroups":false}`.
- **Joins quietly**: the steward does not speak or start a session. Its group-join command, group-join hooks and "auto-start when added to a new chat" do not run, it does not pull its owner in, and it is left out of oncall binding, role suites and kickoff. It answers later only when someone @-mentions it, as usual.
- **Only the matching steward**: when several people on one machine each have a steward, only the one whose owner is in the new chat is added. Owners are matched by union_id; a steward with no owner (empty `allowedUsers`), or whose daemon has not resolved its owner's union_id yet (just started, or no contacts permission), is not added.
- **One-person-one-bot chats are skipped by default**: for example the session chat created from a direct message, chats made with `/group` or `/fork --create` in a direct message, or meeting listener chats. You keep talking in those without an @; adding the steward would make it two bots, and the original bot would then need an @. This is decided from who actually joined. To add it anyway, turn on **Also add it to chats with only you and one bot** (requires the switch above), or set `"autoJoinSoloGroups":true`.
- A steward already among the requested bots is not added twice. If adding it fails (app visibility, permissions …) the chat is still created; the failure is logged, and Dashboard group creation and `botmux create-group` show the reason.

## Opening the board inside Feishu

Item links from the steward open in the **chat's right sidebar** on Feishu desktop and inside the Feishu client on mobile. Links carry no credentials; how you sign in depends on the deployment:

| Deployment | Sign-in after opening |
|---|---|
| Bound to the central platform with remote access on | Platform Feishu SSO; only the machine owner and co-managers get in |
| Dashboard Feishu H5 login configured (`BOTMUX_DASHBOARD_FEISHU_H5_*`) | Seamless in-Feishu login for listed users; H5 identities only gain the board APIs |
| Neither | The Dashboard login page; Feishu remembers it after you sign in once |

## Steward commands

The steward calls these itself inside its session; you normally do not type them. Knowing them helps when writing custom rules:

```bash
botmux steward snapshot [--view all|active|waiting|decide|accept] [--stale-hours 72] [--json]  # generic task snapshot
botmux steward snapshot --all-machines --message-preview-chars 160                         # cross-machine sessions + redacted previews
botmux steward sessions [--all-machines] [--json]                                           # local / cross-machine Bot sessions
botmux steward session-messages --session-id <session> --limit 1 --json                    # standard bounded message read
botmux board guide                                    # steward rules (built-in + custom)
botmux board pending                                  # submitted decisions not yet handled
botmux board list [--view decide|active|all]          # list items, each with a Feishu link
botmux board show <n|key>
botmux board add <title> --key pr:owner/repo#12 --link chat=oc_… --link pr=owner/repo#12
botmux board add <title> --no-chat "only an issue so far"            # no chat: say why
botmux board set <n> --link chat=oc_… --primary-chat oc_…            # add a chat / change the main chat
botmux board set <n> --state decide --ask "question" \
  --option "A=approach → outcome and risk" --option "B=…" --recommend A --reason "why"
botmux board set <n> --unlink doc=https://old --link "doc=https://new|Board doc"   # remove / replace a link
botmux board history <n> "what was done, result" --handled   # --handled: latest decision executed
botmux board attach <n> shot.png --note "repro"
botmux board attach <n> explainer.html demo.mp4 --note "before / after"   # explainer
botmux board set <n> --close-when "item:66 done" --depends-on 66,70 --next-check +2d   # when it can close
botmux board set <n> --dismiss-hint                   # dismiss the board hint
```

- `--link kind=ref|label`: everything after the last `|` is the label (write a literal `|` inside a URL as `%7C`).
- `--link` only appends; remove a wrong one with `set <n> --unlink kind=ref`.
- To write a chat that cannot be found, add `--allow-unverified-chat`.
- `--close-when`: `"pr:owner/repo#12 merged"`, `"item:66 done"`, `manual` (only the steward decides; linked PRs no longer trigger the default hint) or `auto` (remove it, back to the default). `--depends-on` replaces the whole list; `none` clears it. `--next-check` takes `+2h` / `+3d` / `+1w` or a time with a timezone (`2026-11-10T09:30+08:00`); `none` clears it.
- `attach` with an explainer: an `.html` page is a single file (images inlined as data URLs, UTF-8, at most 10MB); `.mp4` / `.webm` videos are at most 50MB, mp4 in H.264 with `-movflags +faststart`. Up to 4 per attach, alongside screenshots if you like. The steward guide (`botmux board guide`) covers how to write the page and has a minimal template.
- See `botmux board --help` for every option.

## Reading the board and deciding from other local tools

Other tools on the same machine (your own scripts, a local Feishu client) can read a steward's board and submit decisions for you with `botmux owner-board`. Output is always JSON:

```bash
botmux owner-board boards                                      # stewards online on this machine
botmux owner-board list --bot <steward appId> [--state decide,accept] [--query text]
botmux owner-board show --bot <steward appId> <n>
botmux owner-board decide --bot <steward appId> <n> --ask-key <askKey> --request-id <id> \
  [--choice A] [--text "note"]
```

- `list` shows "needs decision + needs review" by default; `--state` takes a comma list of `decide` / `accept` / `active` / `waiting` / `done` / `closed`, or `all`. Each item carries the question, options, recommendation, main chat, links, update time and the Feishu sidebar link.
- `decide` only accepts items that need a decision or a review and works like clicking an option on the card: the item goes to the steward as a batch of its own, and both the timeline and the card in the steward chat say it came from a local client. Pass the item's `askKey` from `list` / `show`; if the steward changed the question, options or state since, the call is refused so you can refresh first. `--request-id` is chosen by the caller: retrying with the same id and the same content never submits twice and redelivers if the previous attempt did not get through; reusing an id for another item or other content is refused.
- Like the card, **the later decision wins**: an earlier decision on the same item (from the web page, the card or a local client) that has not reached the steward is voided; one that already reached it stays, and the steward is told to record what actually happened to it first. Review notes on an item that needs review do not void each other; each one is delivered.
- `decide` refuses to run inside a botmux session (when `BOTMUX_SESSION_ID` is inherited): decisions come from the owner's own tools, not from an agent inside a session.
- Authentication is the host daemon's local credential (the same one `botmux observe` uses, `~/.botmux/.dashboard-secret`) and only `127.0.0.1` is dialed. Sandboxed sessions cannot read that credential, so agents inside them cannot use it; Dashboard login and APIs are unchanged.
- Nothing to configure: it works once the daemons run a version that has it. See `botmux owner-board --help` for every field.

## Where the data lives

The board lives in `<data dir>/decision-board.sqlite` (one file per machine, partitioned per steward bot) with images and explainers under `<data dir>/decision-board/<app_id>/files/` (pages / videos uploaded but not attached yet sit in the sibling `staging/` and are removed after an hour), created on first use. Turning the steward off keeps the data.

# Multi-Topic Orchestration Mode

<video src="../img/video-v4-multibot-en.mp4" controls preload="metadata" style="width:100%;border-radius:8px"></video>

Hand a big task to a main bot and it will:

- split the task into a few sub-projects;
- open a **child topic** in the group for each sub-project and send a group of bots in to work in parallel (a common pairing: one writes code, one reviews);
- use a **Lark task checklist** as the shared progress board;
- collect the results when every group is done and summarize them for you.

An ordinary group turns into a parallel workbench. It builds on [multi-bot collaboration](/en/multi-bot).

![Multi-topic orchestration · Lark task board as a shared progress board](https://magic-builder.tos-cn-beijing.volces.com/uploads/1780419243796_multitopic-board.png)

## When to use it

| What you need | Use |
|---|---|
| A long-running project where **several bots split the work**, each pushing forward in its own topic, while the main bot keeps tracking and does the final acceptance | Multi-topic orchestration (this page) |
| Just hand the next step or one focused job to another bot | @ it in the current topic to hand off (see [multi-bot collaboration](/en/multi-bot)); **no** new topic is opened |
| A bounded multi-step task that ends when it's done and produces one deliverable (e.g. "research, then write a report") | [Workflow](/en/workflow) |
| A pinned card in the group that shows the goal, to-dos, blockers, and every sub-task's status in one place | [Project Progress Card](/en/project-card) (works together with this page) |

## How to use

Just tell the main bot, for example:

> "Use multi-topic orchestration mode to split ×× into a few sub-projects and run them in parallel."
>
> "You be the orchestrator and coordinate a few bots to push this requirement forward in parallel."

The main bot then goes through these steps:

```
You state the requirement
  │
  ▼
① Main bot splits it into sub-projects and posts a "sub-project ↔ bot" plan ──► waits for you (edit it or assign bots yourself)
  │
  ▼
② Creates a Lark task checklist, one task per sub-project, and adds you as a member ──► you see it in Lark Tasks
  │
  ▼
③ Opens a child topic per sub-project and brings the assigned bots in
  │
  ▼
④ When a child bot finishes: marks its task done, then reports back to the main bot's topic
  │
  ▼
⑤ Main bot collects results, starts the next batch (if there are dependencies), and finally sends you a summary
```

You only do three things: **state the requirement → confirm the assignment → watch progress / collect results**. Opening topics, splitting work and reporting back all happen among the bots. Without your confirmation, the main bot neither creates the board nor dispatches any work.

## Before you start

- **Add the bots that should take part to this group** and make sure they can be @-mentioned (see [multi-bot collaboration](/en/multi-bot)). The main bot checks which collaborating bots are in the group before dispatching.
- Nothing else needs to be set up in advance: the main bot picks a working directory for each child bot when dispatching, so the child session starts right in that directory with no "pick a repo" card. If a child bot already has a default working directory, or has bound [OnCall](/en/oncall) in this group itself, the main bot can skip setting one and the child bot uses its own directory.

## While the work is running

| You want to | Do this |
|---|---|
| See overall progress | Open the task checklist in Lark Tasks, or look at the "task-tree card" below |
| See details of one sub-project | Open its child topic and watch the bot work as usual |
| Change the plan, reassign, or ask for status | Tell the **main bot in its own topic**; it forwards the message into the right child topic |

Tip: a child bot's session lives only in its own child topic. When the main bot talks to a child bot, the message also goes into that child topic, never as an @ in the main group (an @ there would just start a new session with no context).

## Task-tree card (optional, off by default)

When enabled, the main bot posts a **task-tree card** in its own topic on its first dispatch: one row per child topic, showing status, the latest progress line and an "打开话题" (open topic) link. As child topics are picked up, report, finish or fail, the card **updates in place** instead of posting new messages.

Card states (the card itself is shown in Chinese):

| State | Meaning |
|---|---|
| 🔵 在跑 (running) | The child bot is working |
| 🟠 等人 (waiting) | Blocked, someone needs to step in |
| 🟢 已完成 (done) | Sub-project finished |
| 🔴 失败 (failed) | Sub-project failed, the dispatch failed, or the child bot never picked it up |
| ⚪ 已派发 (dispatched) | Sent, not picked up yet |
| ⚫ 已关闭 (closed) | The child topic was closed |

Review child topics carry a "［审查］" (review) tag. The card header can also show a requirement ID and link.

**To enable**: in the Dashboard, go to **Global Settings → General → Multi-topic collaboration** and turn on "Send a task-tree card when dispatching subtasks". "Enable multi-topic collaboration" must be on first.

- Takes effect in about 2 seconds, no restart.
- Sessions running in a sandbox fully follow the new setting from the next new session.
- When off, no card is posted and dispatch behaves exactly as if the feature didn't exist.
- In deployment environments you can set `BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED=true`; the environment variable wins over the Dashboard setting.

## Turning multi-topic orchestration on or off

Multi-topic orchestration is **off by default**. Turn on "Enable multi-topic collaboration" under **Global Settings → General → Multi-topic collaboration** in the Dashboard when you need it. It applies from the next session, no restart. Environments that already explicitly set `multiTopic.enabled: true` in their config keep it enabled after upgrading.

When it's on, bots get the orchestration skill (`botmux-orchestrate`) and may create new sub-project topics. When it's off:

- bots no longer get the orchestration skill (`botmux-orchestrate`), so they won't open child topics on their own;
- creating a new sub-project topic is refused;
- appending to an **existing** topic still works, so ordinary bot handoffs are unaffected.

In deployment environments you can also set `BOTMUX_MULTI_TOPIC_ENABLED=true` to force it on or `=false` to force it off; the environment variable wins over the Dashboard setting.

## Advanced: command reference

These commands are mostly run by the bots themselves; you rarely type them. For reference or troubleshooting:

| Command | What it does |
|---|---|
| `botmux dispatch --title "<title>" --bot-app <appId[:role]> --brief-file <file>` | Open a new sub-project topic and send bots in; repeat `--bot-app` for more bots |
| `botmux dispatch ... --repo <dir>` | For a new topic with one `--bot-app`, the target daemon validates and pins the absolute directory. You can also specify `--model`. The legacy `--bot` form posts `/repo` in the topic |
| `botmux dispatch ... --repo <dir> --standby` | Only start the bot in that directory and keep it on standby, no task yet |
| `botmux dispatch --into <topic root message ID> --bot-app <appId> --brief "<text>"` | Append to an existing child topic (follow up, add work, wake a standby bot) |
| `botmux dispatch ... --kind review` | Mark the child topic as a review in the task tree (default is task) |
| `botmux dispatch ... --task-id <id> --task-url <https link>` | Show a requirement ID / link in the task-tree card header |
| `botmux dispatch ... --model <model> --reasoning-effort <level>` | Set the model and reasoning effort for a new topic with one `--bot-app`. Both daemons must support three-phase dispatch, and the target CLI must support the requested settings |
| `botmux dispatch tree [--root <dispatch root message ID>] [--json]` | Refresh the task-tree card manually and print a text version; `--json` prints the structured tree (nodes, per-state summary, requirement); `--root` shows one child task in both text and JSON modes — with the card switch off the text mode still filters read-only and appends the enablement hint, and a missing dispatch root exits non-zero; without `--root`, the plain text command only shows where to enable the feature when it is off, while `--json` always reads the tree |
| `botmux report --status <status> "<progress>"` | A child bot reports progress to the main bot; status is one of `pending` `in_progress` `blocked` `completed` `failed` |

In a three-phase dispatch, the root message also identifies the first kickoff. After the worker starts, the CLI reads the topic ID once as the target bot. In a regular group, a root with no topic reply can yield `success: true` and `threadId: null`. Model dispatch without `--repo` supports relay delivery and task-tree options. With `--repo`, dispatch uses the default task-tree settings. Run `botmux dispatch --help` for all options.

`botmux dispatch tree --json` returns a structured task tree on `stdout` for scripts:

```json
{
  "success": true,
  "sessionId": "sess_...",
  "title": "orchestration title",
  "requirement": { "id": "REQ-1", "url": "https://..." },
  "summary": { "total": 2, "running": 1, "waiting": 0, "done": 1, "failed": 0, "dispatched": 0, "closed": 0 },
  "nodes": [
    { "dispatchRoot": "om_...", "title": "child task", "kind": "task", "state": "running", "otherMachine": false, "lastLine": "accepted", "updatedAt": "2026-11-03T01:00:00.000Z", "targetChatId": "oc_...", "threadId": "omt_..." }
  ],
  "card": { "enabled": true, "posted": false, "messageId": null }
}
```

`summary` always carries every state count (zero when absent); `--root <om_...>` keeps one child task and recomputes `summary`. `requirement` is optional, and each item in `nodes[]` may include optional fields `lastLine`, `updatedAt`, `targetChatId`, and `threadId`. The JSON view reads task-tree data only — never host configuration or credentials — and works while the task-tree card switch is off; in that case `card.enabled` is `false`, `card.hint` carries the daemon's enablement hint when present, and no card is posted or card record written.

When talking to an older daemon that ignores `includeTree`, `--json` degrades to a partial response on `stdout` instead of inventing nodes (while `--root` exits non-zero with `errorCode: "tree_unavailable"`):

```json
{
  "success": true,
  "sessionId": "sess_...",
  "enabled": true,
  "text": "...",
  "nodes": [],
  "nodeCount": 2,
  "partial": true,
  "reason": "tree_unavailable"
}
```

`hint` and `text` appear in the degraded shape only when returned by the daemon, and `nodes` stays an array (`[]`) while `nodeCount` holds the count reported by the daemon. Failures write `{ "success": false, "errorCode": "...", "detail": "..." }` to `stderr` (leaving `stdout` empty) and exit non-zero.

## Advanced: whose identity a dispatch carries

If a bot has per-user authorization on (`triggerUserAuth`, meaning tools like lark-cli run with the personal authorization of whoever sent the current turn), a `--bot-app` dispatch from the main bot passes the **current turn's initiator** along to the child bot. Rules:

- The child bot still checks on its side: whether this person maps to a user of its own app, is in the group, and has authorized the tool.
- Only the current turn started by a real person can carry an identity. If that turn has already ended, a dispatch that needs the identity is refused (error code `dispatch_turn_unproven`) rather than quietly sent without one.
- The session Owner or an earlier sender never stands in for the current initiator, and ordinary bot messages never gain human permissions this way.
- To let a child bot create a scheduled task for someone, add `--delegate schedule:create`, and the host policy must allow it; see [scheduled tasks](/en/schedule).

> Related: [multi-bot collaboration](/en/multi-bot) is its foundation; use [roles and teams](/en/roles) to give bots roles (who writes, who reviews).

### Dispatch several bots into one work topic

For verified reports from `--bot-app` targets, the controller and target daemons must belong to the same Botmux fleet and have read/write access to the same Botmux data directory (`SESSION_DATA_DIR`). The target daemon authenticates the reporting turn and records the result there. The controller’s daemon reads that record to publish the result and refresh the task card.

From the controller session in the group, use a stable request key and one row per target.

```bash
botmux dispatch --shared-thread review-42 --title "Review #42" \
  --bot-app cli_a:correctness --bot-app cli_b:compatibility --brief-file ./brief.md
```

The group gets one work topic and, when enabled, a top-level task card. Repeat the same command from the same session to resume or inspect receipts. Changing inputs with the same key is a conflict. An acceptance timeout rechecks the existing kickoff. Local App targets must support the shared protocol. Optional `--repo /absolute/path` uses target-controlled launch authorization. A separate batch of legacy `--bot ou_xxx` targets has transport receipts only.

Each assigned App reports from the executing turn with the IDs in its brief. Choose a fresh report ID for each update and reuse it on retries.

```bash
botmux report --shared-run RUN_ID --shared-row cli_a --report-id final-1 \
  --status completed --content-file ./result.md
```

Statuses are `in_progress`, `blocked`, `completed`, and `failed`. After commit, the source daemon publishes the report in the work topic and refreshes the card. A pending receipt means publication is queued. Terminal rows retain their result. With task-tree cards disabled the receipt returns `card: "disabled"`. To also wake the original controller session, pass `--result-delivery publish-and-relay` when creating the run. The receipt tracks publication and relay separately. Existing single-task dispatch and report commands continue to work.

#### Verify in a test group

1. Enable task-tree cards and run the two-App example above with `--result-delivery publish-and-relay` and a fresh request key.
2. Have A report `completed` and B report `blocked` from their assigned turns. Check that the group has one work topic and one top-level card, that the card shows both states on separate rows, and that both report bodies appear inside the same work topic.
3. Check the original controller session for the relayed reports. A visible report in the topic confirms publication; a new input in the controller session confirms relay.

# Tool result presentation

## Codex App execution details

For a regular Codex App turn with a live Feishu status card, execution
details follow the bot-level `cotEnabled` master switch (default on).

- **`cotEnabled` on (default):** visible activity is streamed automatically
  into a native execution message in the same conversation; the status card
  does not show a duplicate "View execution details" entry.
- **`cotEnabled` off:** nothing is published automatically. Once there is
  visible activity, the status card shows **View execution details**. The
  first click publishes one native execution message with the retained events
  and the message keeps receiving new events while the task runs. A first
  click after completion, failure or cancellation shows the retained events
  and closes the message with the corresponding status. Repeated clicks do
  not post another copy. The count refers to visible tool records, which may
  group several calls.

Turning the switch off mid-turn stops the automatic implicit stream; the card
reveals the manual entry and a click grants continuation for the retained
turn. Turning it back on resumes automatic streaming. The manual entry still
respects `apiOnly`, private replies, silent listener sessions, `noCotChats`
and hidden turns. Anyone who can read that conversation can see the message.

The button uses the current turn's bounded event snapshot in daemon memory.
Use it before the next turn, worker replacement or daemon restart. The usual
visibility settings still apply. Turns without a status card and explicit
`/cot show` requests retain their existing delivery behavior.

## Tool result visibility

`cotEnabled` remains the process-display master switch. The optional bot setting
`thinkingCardToolResult: false` omits tool result bodies while retaining tool
calls and their completion status. Missing or `true` keeps the default behavior.
The card-preferences API accepts the same field; saving `true` removes the
explicit override from `bots.json`.

The preference applies to legacy thinking bubbles and unified reply cards,
including `/cot show`. New unified tool snapshots omit result bodies before
being persisted. Existing records are not retroactively deleted, but rendering
also respects the preference. This is a display preference, not a mechanism for
erasing CLI transcripts or historical data.

This adds an optional body-verbosity preference to the single-switch design
introduced in #1477. It intentionally keeps the master switch, defaults and tool
completion events unchanged, at the cost of one additional bot preference.

## Codex CLI, Codex App, TraeX and Claude Code progress on Feishu

Codex CLI, Codex App, TraeX and the Claude Code family (`claude-code`, `seed`,
`relay`, `genius`) share the original setting `codexAppProgress` and default
to `compact`. Existing configurations need no migration. To inspect command
arguments and output during debugging,
run `/botconfig set codexAppProgress detailed`. Use
`/botconfig unset codexAppProgress` to restore the default. The setting applies
when the bot next starts a worker. It does not rewrite a running timeline.

Compact mode groups routine activity in batches of up to ten, flushing at
progress messages, milestones, failures and the end of each attempt. It shows
file names or a file count, recognizes common build and test commands, and
keeps status and elapsed time when available. Failures can include one short
line from the output. TraeX matches completion events by turn and tool call,
including parallel results. Claude Code uses the structured `is_error` flag on
its tool results (never stdout text) to distinguish failed tool calls from
successful ones: a milestone result without `is_error` is succeeded, and a
milestone still open when the attempt ends is unknown. All of these CLIs use
recorded status, so a check mark printed by a tool cannot turn a failed command
into a success. Milestones with no confirmed outcome show an unknown status.
This display preference does not redact secrets.

The setting covers Feishu's native progress messages and the unified card
where supported. Core-only bots, virtual HTTP sessions and other CLIs keep
their original entries. Codex CLI still uses its existing channel for
mid-turn replies. No additional model request is made.

The worker counts activity before grouping. Both modes keep the 60,000-character
limit per attempt. In compact mode, ordinary details stop at 45,000 characters
and failures can use up to 52,500, reserving the rest for public updates. Both
modes respect the existing process, thinking, tool and result visibility settings.

The same simulated task in compact mode (left) and detailed mode (right)
illustrates the expanded activity panel.

![Codex App activity panel preview](assets/codex-app-progress-preview.png)

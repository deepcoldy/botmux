# Tool result presentation

## Codex App execution details

For a regular Codex App turn with a live Feishu status card, **View execution
details** appears once there is visible activity. The first click publishes
one native execution message in the same conversation. Anyone who can read
that conversation can see it. While the task runs, the message receives new
events. A first click after completion, failure or cancellation shows the
retained events and closes the message with the corresponding status.
Repeated clicks do not post another copy. The count refers to visible tool
records, which may group several calls.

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

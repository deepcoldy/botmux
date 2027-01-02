# Personal substitute (reply as the owner)

Personal substitute makes owner-identity replies a machine-wide capability: **at most one target Bot per machine**. The feature is off by default. Without a `personalSubstitute` block, existing Bot triggers, tools and reply identities are unchanged.

## Setup

Open **Global Settings → Personal substitute** in the Dashboard. Choose a target Bot, an outbound channel and an inbound source, then configure the triggers. This entry is exclusively for **replying as yourself**. The default plugin route needs one authenticated, ready `imUserBridge` with both `send` and `inbound`. You can save a disabled draft while setting up the bridge.

For a shared team Bot, or when the platform is unbound or has not enabled `im:message.send_as_user`, use the target Bot's **Bot settings → Group auto-reply (as Bot)** instead. Add the Bot to the group and it answers under its own identity without `send_as_user`. The platform probe links directly to that Bot's group auto-reply section; without a selected target, the link opens Bot configuration. This navigation does not change configuration or downgrade a running owner-identity reply to the Bot identity.

**Automatically follow the owner into new groups** lives under **Advanced options**. It only extends live-intake coverage: groups without the Bot can add incremental polling after group-read authorization, so adding the Bot to every new group is no longer a prerequisite.

### Receive through a plugin and reply through the platform

1. For plugin group intake, enable one authenticated plugin with `inbound` for the target Bot and allow the required groups in the plugin itself. Native group and DM intake in platform mode do not require this plugin.
2. Set `transport` to `platform`, bind the owner and check the platform's `send_as_user` authorization. Unless the reader is pinned explicitly, platform mode activates native group and human-DM intake. Direct Bot mentions and Bot DMs that do not meet substitute trigger conditions keep their ordinary routes.
3. Unless the reader is pinned explicitly, there is no manual “Bot present / absent” group mode. Groups containing the Bot use live WebSocket intake; groups without it use private-Bot incremental polling. An authoritative Bot-membership roster makes the routes mutually exclusive and a shared message ledger deduplicates overlap. Explicit `auto` or `plugin` intake through a plugin still requires exactly one ready reader; `plugin` selects only that intake source. Platform mode still polls native DMs independently: native intake handles prefixed internal DMs exclusively, and only a plugin synchronized with the current policy can additionally accept unprefixed questions. Explicit `platform` pauses plugin/platform reader traffic but does not replace the native-DM `enableDm` switch.

Following the outbound channel removes `inboundTransport` and restores the default. Changing the reader preserves the outbound channel. A failed platform grant or send stops delivery.

Equivalent `~/.botmux/config.json` example:

```json
{
  "personalSubstitute": {
    "enabled": true,
    "targetBotAppId": "cli_target",
    "targets": [{ "openId": "ou_owner" }],
    "enableGroup": true,
    "enableDm": false,
    "requireMention": true,
    "triggerPrefixes": ["/ai", "!ai"],
    "groupRequirePrefix": true,
    "dmRequirePrefix": false,
    "readOnlyTools": true,
    "customPrompt": "Be concise. State uncertainty and never make commitments for the owner."
  }
}
```

Enabling requires an explicit `targetBotAppId`. Only that Bot may reply as the owner. Legacy `substituteMode.replyAsOwner` on every other Bot is suppressed with a clear log; Bot-identity substitute replies remain available. A frozen but undelivered owner turn on a non-target Bot fails explicitly instead of changing identity or moving to the new target.

### Migrate legacy settings

The global card and affected Bot page show a migration notice when legacy `replyAsOwner` flags remain. One-click migration:

1. commits the unique global target first, establishing cross-Bot exclusion;
2. explicitly copies the selected Bot's supported targets, reply mode, signature, sender filters and related rules;
3. then clears each legacy `replyAsOwner` flag while preserving other per-Bot fields.

Cleanup or online reload failures identify the affected Bots and can be retried. Global exclusion remains active after a partial failure. Migration does not silently switch an already-active global target.

## Visitor tool permissions

The target Bot's **Bot settings → Permissions & security → Visitor tool permissions** offers three modes: **Off (unrestricted)**, **Ask the owner** and **Read-only tools**. Ordinary Bots and AI Twin share them; see [Visitor tool permissions](./guest-tool-policy.en.md). AI Twin shows the effective target-Bot policy, read-only support and a deep link; it does not maintain a second tool-policy switch.

- **Off (unrestricted):** verified internal visitors use ordinary tool permissions. Changing read-only to Off, enabling an unrestricted substitute target, or moving that policy to another Bot requires explicit confirmation.
- **Ask the owner:** reads run at once and anything else asks the owner in private. In external chats, or when that is unknown, `gh`, Lark lookups, public web pages and listed MCP tools need approval too. Replies still go out as the owner, and the chat is not told that approval is pending.
- **Read-only tools:** reuses the six hard read-only categories, session-frozen admission and output-delivery-journal idempotency. Only an authenticated internal owner can be exempt; display names, forwards, quotes and message text are not owner evidence. **An owner explicitly triggering the substitute in a colleague DM does not receive that exemption:** the colleague can see the answer, so the turn is handled as a visitor turn — by approval when the target Bot uses it, otherwise (including Off) on the read-only lane. See [Owner-identity replies and read-only tools](./substitute-owner-read-only.en.md) for supported launch combinations.

When the Bot's `guestToolPolicy` is absent, legacy `tieredAccessEnabled: true`, the legacy default DM approval behavior, and a missing/true `readOnlyTools` all resolve to read-only rather than Off. Reading `guestToolPolicy: "tiered"` from an old `bots.json` likewise fails closed to `readonly` without preventing startup; new API writes of that retired value are explicitly rejected. The retired global key is removed on the next global-config save; Unique-owner constraints from either legacy Bot or global approval configuration are retained as the `legacyUniqueOwnerRequired` compatibility marker, which only tightens owner exemption and never activates an approval workflow. Once a Bot policy is saved explicitly, `guestToolPolicy` is authoritative.

`enableDm` controls human-DM intake only; it does not select a tool mode. Enabling DMs expands the substitute audience and requires confirmation even when visitors remain read-only. External chats, external contacts and chats with unknown internal/external status are always restricted: by approval when the target Bot uses it, otherwise by the reduced hard read-only boundary; with `allowExternal=false`, they are rejected instead.

## Scenes and reply modes

- `enableGroup`: regular and topic groups; default `true`.
- `enableDm` controls person-to-person DMs and defaults to `true`. It requires an available DM reader and covers verified owner self-chat and internal colleague DMs. External contacts remain separately controlled by `allowExternal`. The Bot handles its own DMs separately.
- `activeHours` can limit operation to Beijing-time windows, with a primary range, additional ranges and an all-day weekend option. With the restriction disabled or omitted, the substitute operates all day.
- Topic groups and follow-ups in existing active topic sessions are always enabled.
- `replyMode` accepts `thread` or `quote` and defaults to `quote`. Editing `replyMode` or `dmReplyMode` affects later questions only; an answer already in progress keeps the form its question started with.
- `dmReplyMode` independently selects `plain`, `quote`, or `thread` for DMs. Omit it to preserve existing behavior. Native threads keep their root. A quoted message alone does not establish a thread.
- `ownerDmStreamingCard`: when the target Bot is outside the source conversation (a native group without the Bot or a generic bridge), or the source is a DM, push a live streaming progress card to the **target Bot ↔ owner DM**; default `true`. For new turns when the target Bot is already in the group, the live progress card goes to that group under the ordinary group-card policy instead, independently of this owner-DM toggle. The Dashboard exposes only this single positive toggle. The legacy `disableControlCard: true` setting also disables it. Turning it off disables the legacy static control card too rather than falling back to that card.
- `disableControlCard`: legacy negative compatibility field. It is equivalent to `ownerDmStreamingCard: false` when read. The single Dashboard toggle updates both fields, so two conflicting switches never appear.

## Live intake with the Bot and polling without it

With platform delivery, AI Twin and groups enabled, and no explicit `inboundTransport: "plugin"` pin, native group intake activates automatically. There is no separate group mode to choose:

- **Bot in the group:** live WebSocket intake applies. `PersonalSubstituteNativeGroupMembership` maintains authoritative Bot membership from the group roster and WebSocket join/leave events.
- **Bot absent:** the private Bot incrementally reads group messages with the owner's user token. Later joins/leaves switch the intake path. `PersonalSubstituteMessageDedupLedger` deduplicates across ingress paths so an overlap cannot answer twice. **Groups without the Bot always require a valid trigger prefix followed by prompt text.** Neither `groupRequirePrefix: false` nor `trustedSenderOpenIds` grants an exemption, and an explicitly empty prefix list disables triggering. Follow-ups in a topic opened by a valid prefixed message must also carry a valid prefix; bare messages neither open a session nor continue one. Plugin-bridge groups that cannot prove target-Bot membership follow the same boundary. Only Bot WebSocket intake can use the unprefixed options below.
- In a group without the Bot, **Require @mention in group chats** (`requireMention`) likewise binds only the other members. When it is on, they need both the mention of the target and the prefix. When it is off, they can send `/bot question` directly. The owner only needs the prefix and never has to mention themselves; see the trigger rules below. Everybody needs the prefix. Native polling follows the same rule with `inboundTransport: "auto"`.
- Native polling depends only on whether the Bot is in the group, not on ordinary Botmux sessions there. After the Bot leaves, polling takes over even if earlier sessions are still open. Substitute answers run in their own session and never write into the ordinary one. Removing the Bot closes the ordinary sessions and keeps the substitute ones. Once the Bot joins, it receives the group's messages itself and also catches up on those it missed while disconnected, even if a substitute session is still open: up to 24 hours back for messages that mention the Bot, and 30 minutes back, as with polling, for questions to the substitute. Messages that polling already took on are not answered twice.
- Polling only answers messages from the last 30 minutes. Questions missed during a daemon restart or a short network outage are answered afterwards; anything older counts as history and is not answered, including when a group is read for the first time. A message whose processing had already started when a restart interrupted it is finished regardless of age. A question that keeps failing is skipped after about 5 minutes, so that later ones in the same chat are still answered. A local clock more than 30 minutes fast makes every question look expired.
- Opening a topic on an old top-level message, or continuing a dormant one, also triggers. Lark's group message list omits topic replies, so polling periodically looks back at the latest 50 top-level messages to find topics with new replies: soon after a group rises in the activity order, about every 30 seconds for the first group, and less often for the rest. Lookback requests average at most one per second, so with many groups and old topics a reply can take minutes to be found, or over twenty minutes in extreme cases. Topic history older than the lookback's starting point is never processed; that point is persisted and survives restarts, and also a group being dropped for capacity and coming back. A topic whose root is not among the latest 50 top-level messages cannot be found this way. A topic already scheduled but not yet conclusively probed is not dropped immediately when its root leaves that page: it remains for one 30-minute catch-up window. An unfinished continuation is retained independently, while failures remain subject to the existing retry ceiling. A durable long-topic continuation also keeps its fast drain cadence after a restart, so a recent reply does not expire while earlier pages are being recovered.
- **Private-Bot group read scopes** offers one incremental authorization for exactly four zero-approval scopes: `im:chat:read`, `im:message.p2p_msg:get_as_user`, `im:message.group_msg:get_as_user`, and `im:message.reactions:write_only`. It never requests `im:message.send_as_user`; final replies still use the central platform's owner-send grant. Missing read authorization prevents polling, while missing send authorization fails delivery closed.
- **Automatically follow the owner into new groups** is under **Advanced options**. It extends live-intake coverage only and is not a prerequisite for polling groups without the Bot.

### Notices when messages are not received or not answered

The target Bot sends its owner a direct message:

- **Not received**: groups without the Bot, native DMs and the plugin are tracked separately. After 5 minutes without a successful read, or 10 minutes without any progress, one notice names the reason, such as an invalid grant, a credential that cannot be renewed, unavailable owner delivery, a plugin that is offline, or a plugin signed in with another account. Another notice follows once reading has worked again for 5 minutes. Short interruptions are not reported, and restarting the daemon during an outage does not repeat the notice. If the reason changes during the same outage and the new one lasts 5 minutes, it is reported once as well. If not even the notice can be sent during an outage, one that says how long it lasted follows afterwards. One chat that cannot be read affects only itself; it counts as an outage when no chat of that source can be read.
- **Not answered**: a question that keeps failing is skipped so that it does not hold back later ones, after about 5 minutes in groups without the Bot and DMs, and after about 1 minute for the plugin, where all chats share one queue. A CLI that fails to launch, or a host that is low on memory, is retried within the same limits. A missing working directory is given up right away. So is a question whose CLI exits after taking it, keeps crashing, freezes or reports an error, that is not continued after the CLI crashed and restarted, that never gets a concurrency slot, or whose asker is blocked, AI Twin is turned off, or external access or the active hours are revoked while it is queued: it is not sent again, so that nobody is answered twice. Abandoned turns are not replayed even if deleting their recovery journal fails. Nothing is posted to the source chat, where the Bot is absent; notices that need somebody, such as a CLI that wants a login or looks frozen, go to the owner as well. Once the cause is fixed, the next question starts the CLI again. The notice gives the number of questions, and the chat and reason of the latest one. Notices are at least 5 minutes apart; questions skipped in between are added to the next one, which also covers a notice that could not be sent or was cut off by a daemon restart. A question that was merely handled too slowly may still be answered after it was skipped. If handling keeps failing for more than 30 minutes, later questions in the same chat that are too old by then are not answered either, without a notice of their own.

A credential that was refused or could not be renewed is retried automatically, first after 5 seconds and then at growing intervals of up to 5 minutes, so recovery does not need a new authorization unless the grant was really revoked. Plugin intake does not store its reading position: messages the plugin receives while the daemon restarts are not answered afterwards.

These real browser captures use fictional Bot, identity and authorization data. They show the simplified main panel, the configuration-time alternative when `send_as_user` is unsupported, and per-Bot group auto-reply in light/dark themes:

| Scene | Light | Dark |
| --- | --- | --- |
| AI Twin main panel (four compact layout rows) | ![AI Twin main panel (light)](./screenshots/ai-twin-main-light.png) | ![AI Twin main panel (dark)](./screenshots/ai-twin-main-dark.png) |
| Group prefix guidance with an empty prefix list | ![Empty-prefix group guidance (light)](./assets/personal-substitute-group-prefix/empty-prefixes-light.png) | ![Empty-prefix group guidance (dark)](./assets/personal-substitute-group-prefix/empty-prefixes-dark.png) |
| Advanced settings (targets, sender filters, reply modes and custom prompt) | ![Advanced settings (light)](./screenshots/ai-twin-advanced-light.png) | ![Advanced settings (dark)](./screenshots/ai-twin-advanced-dark.png) |
| Group auto-reply guidance without send_as_user | ![Group auto-reply fallback (light)](./assets/ai-twin-config-ia/ai-twin-send-unsupported-light.png) | ![Group auto-reply fallback (dark)](./assets/ai-twin-config-ia/ai-twin-send-unsupported-dark.png) |
| Per-Bot group auto-reply and legacy migration notice | ![Per-Bot group auto-reply (light)](./assets/ai-twin-config-ia/bot-group-auto-reply-light.png) | ![Per-Bot group auto-reply (dark)](./assets/ai-twin-config-ia/bot-group-auto-reply-dark.png) |

At 390px, every section stacks into one column and the advanced dialog scrolls internally:

| Main panel | Advanced settings |
| --- | --- |
| ![AI Twin main panel (390px)](./screenshots/ai-twin-main-mobile-light.png) | ![Advanced settings (390px)](./screenshots/ai-twin-advanced-mobile-light.png) |

## Native private-Bot DMs

Native DM separates **reading/reactions** from **final owner delivery**. The local daemon always uses the owner's `user_access_token` on the private Bot to read DMs and add/remove the processing reaction and add the done reaction. Final replies use either the central platform or the private Bot according to the outbound mode, never falling back to the Bot identity after an authorization failure.

With `transport: "platform"`, enabling **Direct messages** automatically activates native intake; there is no second `nativeP2pEnabled` switch:

- The global policy is enabled for this `targetBotAppId`, `enableDm !== false`, and exactly one human owner has a valid `openId` issued by the target app. Multiple or incompletely identified owners fail closed.
- The private Bot requests only three zero-approval scopes: `im:chat:read`, `im:message.p2p_msg:get_as_user`, and `im:message.reactions:write_only`. It does **not** request `im:message.send_as_user`.
- Final replies reuse the central platform's approved and owner-authorized `im:message.send_as_user`. If that platform grant is missing, delivery fails explicitly instead of switching to the private Bot or Bot identity. Save transport, target-Bot, or owner edits before checking/authorizing the private Bot; the editor blocks OAuth while that context is unsaved.

With `transport: "plugin"`, the plugin bridge remains the default DM reader. Set `nativeP2pEnabled=true` only to opt into native intake explicitly. Because this path has no platform delivery, the private Bot needs the full four-scope grant (the three above plus `im:message.send_as_user`) and replies directly through `owner-bot-user-send.ts`. Both authorization entries are host-admin-only and change neither ordinary `/login` nor the default `lark-scopes.json` bundle.

```json
{
  "personalSubstitute": {
    "enabled": true,
    "transport": "platform",
    "targetBotAppId": "cli_target",
    "targets": [{ "openId": "ou_owner", "unionId": "on_owner" }],
    "enableGroup": true,
    "enableDm": true,
    "groupTriggerPrefixes": ["/group-ai"],
    "dmTriggerPrefixes": ["/dm-ai"],
    "groupRequirePrefix": true,
    "dmRequirePrefix": false,
    "nativeP2pReactionReceipts": true,
    "nativeP2pReactionEmoji": "Get",
    "nativeP2pDoneReactionEmoji": "DONE"
  }
}
```

Polling and delivery guarantees:

- Discovery uses `GET /open-apis/im/v1/chats` with user identity, `types=p2p`, and active-time descending order. Incremental reads use `GET /open-apis/im/v1/messages` with `container_id_type=chat` and creation-time ascending order. Only rows explicitly marked `chat_mode=p2p` with verified internal/external metadata are accepted; groups never enter this path.
- The first authorized poll sets the owner's baseline. A chat discovered later starts there or at a more recent archived watermark. A daemon restart resumes the cursor but only answers messages from the last 30 minutes; older ones are skipped, except a message whose processing the restart interrupted. Disabling and re-enabling native DMs sets a new baseline. The server advances `nativeP2pEpoch` on activation, explicit `enableDm` disable, Bot changes and owner changes. Browsers cannot rewind it. A configuration read failure pauses polling and preserves backoff for the same epoch. The `0600` JSON file stores identifiers, chat metadata, timestamps and paging state. It excludes message bodies and access tokens.
- The poller marks messages pending before daemon ingress. A native turn records `native_p2p_admissions` in the same SQLite transaction as the Session, FIFO or opening write. For a live worker, the frozen input first enters `queuedActivationTail`. The FIFO can recover admitted inputs in order even if the worker exits before IPC or a queue receipt.
- The poller writes conclusive outcomes, including policy refusals, to `native_p2p_settlements` in SQLite before updating the JSON cursor. Recovery repairs the cursor if either an admission or a settlement exists. Redelivery requires both to be absent. Lookup failures stop processing. If an old delivery completes after restart, its settlement survives and the old round cannot write its message ID or page token to the new cursor.
- Only `text` / `post` text turns execute today. Images, files, media, and messages containing those attachments settle explicitly as unsupported instead of creating an empty prompt. Attachments still pass through echo suppression and sender-policy observation. Native intake yields only in-scope, trigger-eligible Bot WebSocket DM candidates so one request cannot execute twice; other direct Bot DMs keep their ordinary route. Native DMs require a valid trigger prefix. The reader verifies the internal human peer using `p2p_target_type`, `p2p_target_id` and `external`. In a self-chat, the peer and sender must both match the owner; a colleague's own message must come from that peer. Ordinary owner speech in an internal colleague DM remains observation-only. It executes only when the sender's `open_id` proves the unique configured owner, the peer is a different internal human, there is no forward/leading mention/attachment, and a non-empty DM trigger prefix matches. `dmRequirePrefix=false`, trusted-sender exemptions and unrestricted guest tools never relax this path: it always uses an isolated read-only session lane. An explicitly empty prefix list disables it. External chats, bots, missing peer proof, and signed or known owner echoes stay closed.
- Native DM quote context is read with the owner's user token. A cheap candidate prefilter keeps external rows, ordinary unprefixed speech, forwards, attachments and known echoes from spending detail reads; those rows still follow the original delivery, admission and owner-presence paths. For a candidate with `parent_id` or `root_id`, the poller first looks for a same-chat `text` / `post` summary in the current page, then makes at most one exact-message read if the page missed. All chats and topics share one bounded detail budget per round; exhaustion omits only the summary and never delays or drops the authored question. The returned message ID and `chat_id` must both match the source; cross-chat, withdrawn, unsupported and resource-local failed reads omit the summary. Topic-routing normalization never overwrites the preserved visible quote ID. On a global rate limit, authorization revocation, network error or provider 5xx, the current message completes durable delivery/settlement without a summary before the current read stops and enters the existing retry/backoff path; later rows in that chat/thread make no further detail requests. Rate limiting and revocation still stop the whole round as before. The daemon injects this summary as untrusted quoted context instead of telling the model to run `botmux quoted` with a Bot token, avoiding 230002 noise when the Bot is not in the human DM.
- Native DMs use `dmReplyMode` independently. With `thread`, the first reply opens a topic on the triggering message. Follow-ups share that root and stay separate from the timeline and other topics. With `quote` or `plain`, top-level messages get a quote or a direct reply in the chat session. If the field is absent, legacy `replyMode=thread` gives a direct reply and other values give a quote. An ordinary quote alone does not establish a topic.
- Requests in an existing topic always reply to its original root, including a request that replies to one particular message of the topic. Admission, queued revalidation and sending share one placement rule. A root that is missing or does not match the topic prevents delivery. Read-only limits and unrestricted policy lanes still apply.
- Successful thread receipts and chat-list roots register topics. A receipt without a topic ID allows one root lookup. Each owner tracks up to 64 topics, expiring after seven idle days. After ordinary chats, each round checks up to four topics in rotation. The reader orders the newest 50 replies per topic by position and uses durable message IDs to suppress duplicates. Older replies in larger bursts can be missed.
- Opening a topic under an older DM message, or continuing one that expired or was evicted, also works: polling regularly looks back at the newest 50 top-level messages of each DM for topics with new replies, with the same rules and limits as in groups without the Bot. It cannot find a topic whose root is no longer among those 50. The first question the substitute gets in a topic comes with the text of the topic's root message (text only, read under the quote rules above); follow-ups do not repeat it.
- Chat pagination persists the page token and keeps the original `start_time`. An invalid token resets only page progress, preserving pending and settled IDs. Settled IDs deduplicate the overlapping second, and `PersonalSubstituteMessageDedupLedger` covers duplicate arrivals across ingress paths. The JSON file normally keeps 200 cursors per owner. Interrupted work and the active window may temporarily exceed that limit. SQLite archives the watermark and remaining settled IDs before eviction.
- Each round starts with the most active chats and reads at most one more discovery page if fewer than 20 DMs qualify. It checks up to 20 DMs serially, with at most two message pages per chat. Eligible chats keep their place until attempted. A chat in backoff uses no slot. A global rate limit ends the round immediately, and so do exhausted network retries for a second chat in the same round; a single chat that fails this way only backs off itself. The next round with a ready active chat outside recovery reads one such chat first. If the same configuration is temporarily unreadable, the unread order and the reserved priority opportunity are preserved.
- Normal polling intervals increase when idle, from 1 to 15 seconds by default. Rate limits, server failures and network errors use exponential backoff with jitter, capped at 60 seconds by default. Ordinary per-chat and ingress failures affect only that chat. Global rate limits, revocation, configuration errors and stop end the round. Stopping cancels timers and in-flight requests.
- Missing private-Bot read/reaction scopes stop before token resolution or OpenAPI access. In platform mode, a missing central `send_as_user` grant also fails final delivery closed. Provider rejection or revocation pauses provider polling, which retries after 5 seconds to 5 minutes and resumes at once when the local grant changes; when only one chat may not be read, only that chat backs off. There is no silent retry storm and no fallback to a Bot or another user identity.
- Read-only policy and isolated session lanes still apply. Before either platform or private-Bot delivery, Botmux records echo evidence under the target private Bot's `larkAppId`, chat, exact body fingerprint, and owner identity. If that evidence cannot be persisted, every native payload type fails before the provider POST rather than risking an echo loop. The native poller suppresses the recorded echo before triggering.
- For a Bot-WebSocket AI Twin turn in a group that already contains the target Bot, Botmux posts the target Bot's live streaming progress card in that source group. It follows the ordinary group-card configuration, update, and terminal lifecycle; it does not send a duplicate owner-DM progress card or the legacy static substitute control card. The final answer still uses the configured owner `send_as_user` or Bot reply path. An in-flight card actually published to the owner DM before an upgrade is the exception: its exact publication proof preserves owner-DM rendering, callbacks, and late settlement until withdrawal, and it is never repainted from the current group turn.
- When the target Bot is outside the source conversation (a native group without the Bot or a generic bridge), or the source is a DM (native P2P, a DM bridge, or Bot-WebSocket DM), the source conversation receives no Bot streaming progress card or legacy static control card. With `ownerDmStreamingCard` enabled by default, the target Bot calls `sendUserMessage` only for the uniquely resolved owner `openId`; later progress uses the existing `updateMessage` PATCH pipeline. A missing, non-app-scoped, or ambiguous owner identity fails closed—never to the other person's DM, a colleague group, or any source conversation. The card identifies `DM · sender` or `Group · name (sender)`, includes a truncated first-line question, and reuses live tool/output progress, status, elapsed time, and usage. Stop, close, and fold callbacks route by exact `sessionId + messageId + nonce` and revalidate that the operator is this turn's owner. The primary “Terminal” button matches group cards as a one-click URL button: when the platform SSO entry is active and the frozen owner union can be verified it carries the token-free SSO deep link (`/s/<sessionId>?twinTurn=<turnId>`) directly, and the proxy rejects forwarded access by any other identity. Live cards show this entry only after the live worker/port is ready; frozen or settlement cards require a session-level proxy/persisted webPort proving a recoverable route. If SSO is unavailable, identity cannot be verified, or no route is ready, the terminal entry is omitted and no read/write capability URL enters the owner card. More Actions exposes “Get Write Link” only when SSO can be issued; historical buttons retain the same owner/nonce compatibility gate. Compact, restart, model, and custom commands stay outside the owner-card control allowlist. Final owner delivery closes the card as “Replied as the owner” or “Owner reply failed: concise reason”, bound to the actual DM publication proof with bounded retries, pending retention, ACK cleanup, and startup reconciliation. Each turn retains its actual DM publication proof, so a newer turn does not discard a late outcome for an older card. Recovery walks every unacknowledged receipt and settles its exact detached card. A replacement outcome is persisted before its attempt replaces the old one; a recall or terminal PATCH confirmed as withdrawn or expired releases the corresponding receipt. The existing tiered approval flow keeps its dedicated owner approval card and authorization state machine rather than adding a second ordinary streaming card. Card POST/PATCH failures are logged and degraded without blocking the answer or adding a source-chat card.
- With `nativeP2pReactionReceipts !== false`, Botmux manages status reactions across every personal-substitute path (native DMs/groups, pure-inbound plugins, and Bot WebSocket) using the private Bot's owner `user_access_token` (requiring `im:message.reactions:write_only` or `im:message`; Feishu only requires the owner user to be in the chat, not the private Bot). Processing adds `nativeP2pReactionEmoji` (default `Get`), and confirmed final delivery removes that marker by its exact `reaction_id` and adds `nativeP2pDoneReactionEmoji` (default `DONE`; set to `""` to disable done reactions, or set equal to the processing emoji to retain it in place without a delete/re-add). Failures, timeouts, cancellations, empty/suppressed replies, and unexpected worker exits remove only the processing marker without adding a done reaction and never fall back to the Bot identity. Missing scopes or API failures skip gracefully without blocking the answer. The final answer defaults to a Markdown rich-text `post` quote reply as the owner: `owner-platform-send.ts` sends it in platform mode, while `owner-bot-user-send.ts` sends it in plugin/native mode. Headings, tables and bold text adjacent to Chinese punctuation are normalized for Feishu, a configured signature remains a separate final quote block, and bare `<at>` text is neutralized. Oversized posts use the existing text fallback, with durable echo evidence for the exact request body, instead of turning into an unsupported `reply.md` attachment on this native path.

These browser captures use entirely fictional Bot, identity, and authorization data. They cover light/dark themes, desktop/narrow layouts, and ready/missing scope states:

| Light | Dark |
| --- | --- |
| ![Native DM ready (light)](./images/personal-substitute-native-p2p-ready-light.png) | ![Native DM ready (dark)](./images/personal-substitute-native-p2p-ready-dark.png) |
| ![Native DM authorization required (narrow, light)](./images/personal-substitute-native-p2p-unauthorized-light.png) | ![Native DM authorization required (narrow, dark)](./images/personal-substitute-native-p2p-unauthorized-dark.png) |

## Reply format and status reactions

These options apply to native intake and verified plugin questions with platform replies, including unprefixed requests allowed by policy. Self-chat replies answer directly. Before delivery, Botmux removes redundant introductions and raw mention tags and applies the configured signature once.

The default reply format rendered in light and dark themes:

| Light | Dark |
| --- | --- |
| ![Default Markdown post (light)](./images/personal-substitute-reply-format-default-light.png) | ![Default Markdown post (dark)](./images/personal-substitute-reply-format-default-dark.png) |

- Omitting `replyFormat` defaults to a Markdown rich-text post (`post`). Explicit `legacy` retains the existing literal-body format, and `card` selects a static card. Posts support emphasis, strikethrough, inline/fenced code, lists, quotes, links and rules; headings and tables become compact readable text first. With explicit or resolved inline `@` mentions, only those lines use controlled `at` / `text` / `a` nodes; other paragraphs remain independent Markdown rows, and `md` never shares a row with those structured nodes. Cards show the conclusion first and collapse recognized detail sections. Narrow tables render natively and wide tables use labeled rows. Before sending, Botmux checks the 30,000-byte request limit, 200 elements and four native tables. It can fall back to rich text, then plain text. That fallback happens only before sending; a retry always repeats the same content.
- Botmux manages personal-substitute status reactions directly with the private Bot's owner `user_access_token` instead of requiring plugin `react` support (pure `["status", "inbound"]` plugins work seamlessly). Acceptance adds `nativeP2pReactionEmoji` (default `Get`) and removes it only by the exact reaction ID returned for this turn. Only confirmed final delivery earns `nativeP2pDoneReactionEmoji` (default `DONE`, or omitted when set to `""`). Failures and cancellations leave the request unmarked as complete.

## Trigger rules

**The owner does not have to mention themselves.** In any allowed ordinary or topic group, sending `/ai question` is enough. Mentioning themselves works too, and `requireMention` makes no difference. Bot WebSocket intake, polling of groups without the Bot, the plugin and `auto` all follow the same rule. It does not apply when:

- There is no trigger prefix, or no text after it. Neither turning off `groupRequirePrefix` nor listing the owner in `trustedSenderOpenIds` replaces the prefix.
- The message opens with a mention of somebody else: it is addressed to that person, even if the owner is mentioned after them. After an opening @everyone, whoever is mentioned next counts; without a mention of the owner there is no trigger.
- The message mentions the target Bot but not the owner: it is a question for the Bot. The one exception is Bot WebSocket intake with `requireMention` off, where a prefixed message still goes to the substitute, as it does for other members.
- The message was forwarded.
- The sender cannot be confirmed as the owner: their `open_id`, `user_id` or `union_id` disagrees with the target, the target has no `open_id`, or the targets are not a single person.
- The substitute is set never to answer the owner: they are in `ignoredSenderOpenIds`, or `ignoreMentionsBetweenTargets` is on.

Active hours, external chats, the per-chat switch and every other limit still apply. A question they stop is not handed to the Bot instead.

With plugin intake (including `auto`), the Bot does not catch up on questions asked while its own connection was down. With `transport: "plugin"`, that holds only for the owner's questions that do not mention them. The plugin may have answered already, and catching up would answer twice.

With plugin intake and platform delivery, Bot WebSocket routing yields to plugin questions. Explicit Bot mentions keep their ordinary route. When all internal groups are enabled, colleagues must start with a real mention of the owner and a complete prefix by default. **Groups without the Bot and plugin-bridge groups always require a valid prefix.** Unprefixed group questions are available only through Bot WebSocket intake where the target Bot is present, and still follow `requireMention` and other gates. Older plugins only match shared prefixes. Use a reader supporting the [new policy fields](plugin-im-user-bridge.md) for independent scene rules and unprefixed DMs.

The platform sender records a claim for the original message and delivery phase before sending. Replays reuse confirmed receipts. After a timeout, disconnect, rate limit, server error or interrupted process, platform and private-Bot delivery make a bounded number of retries within Feishu's deduplication window, using the same request ID and the same content, so no second message appears. Each retry checks the switches, the owner, the authorization and the block list again and stops as soon as one no longer allows it. Plugin delivery does not support these retries. Sending stops once the retries or the window run out, or Feishu rejects the request, and never moves to another channel. For groups without the Bot and native DMs, the progress card in the owner DM shows the failure; if there is no card, or it was withdrawn or cannot be updated, the target Bot sends the owner a short message. In groups that contain the target Bot, the failure message goes to the group, or to the owner DM when the asker may not talk to that Bot. After a restart, answers still inside the deduplication window are sent unless the asker has been blocked. Later ones are not: the owner is told in a DM within 24 hours, with one message for several answers in quick succession, and anything older ends silently. If delivery is uncertain, check the original conversation before sending the answer again. Optional user status reactions are managed directly via the private Bot's owner token: only the current turn's acknowledged processing reaction ID is removed, and confirmed final delivery marks the configured done emoji (default `DONE`, or skipped when set to `""`).

By default, other group members need both an explicit owner mention and a prefix:

```text
@Owner /ai How should we answer this?
```

The model receives `How should we answer this?` without `/ai`. A prefix must be a complete leading token: `/ai` matches neither `/aix` nor `/ai-pause`. Prefix removal affects only model input; `/ai /stop` cannot become a management command.

- `requireMention`: require other group members to mention the owner; default `true`. Set false to allow prefix-only routing. It never binds the owner. It is fixed on for plugin-only intake (`inboundTransport: "plugin"`) while the group prefix is not enforced.
- `triggerPrefixes` defaults to `['/ai', '!ai']`. Separate tokens with commas or whitespace. Built-in commands and `/substitute` are reserved. Saving `[]` deactivates an optional prefix requirement where unprefixed questions are supported; groups without the Bot and plugin-bridge groups instead stop triggering. Omitting the field retains the defaults.
- `groupTriggerPrefixes` / `dmTriggerPrefixes`: independent group and DM overrides. An explicit `[]` relaxes only scenes that support unprefixed questions; it never opens groups without the Bot or plugin-bridge groups. Legacy configurations without either split field fall back per scene to `triggerPrefixes`, preserving behavior.
- `groupRequirePrefix`: require a prefix in groups containing the Bot; default `true`. When disabled, Bot WebSocket groups can admit questions without a prefix while still applying `requireMention` and other gates. Groups without the Bot and plugin-bridge groups that cannot prove Bot membership always require a valid prefix regardless of this switch.
- `dmRequirePrefix` defaults to `true`. Native DMs always require a valid prefix, even with an empty prefix list. With plugin intake and platform replies, clear DM prefixes or turn off the requirement to allow internal colleagues to ask directly with matching `p2pPeer` evidence. Ordinary owner-to-colleague messages do not qualify. For self chat, bind the chat ID, allow owner questions in the plugin and set the same fixed single-line signature on both sides. Ordinary notes may trigger a turn. Slash-prefixed self messages and signature echoes are excluded.
- Unprefixed plugin requests are limited to internal DMs with `allowExternal` turned off; plugin groups always require a valid prefix. Missing or stale policies, identity mismatches, forwards and attachments are rejected. Sender filters and visitor read-only policy still apply.
- `trustedSenderOpenIds` can relax prefix requirements only on Bot WebSocket. Mentions, permissions, read-only restrictions and external chat limits still apply. It cannot bypass the mandatory prefix in groups without the Bot, plugin-bridge groups or native DMs.
- `ignoredSenderOpenIds`: always ignore these senders.
- `ignoreMentionsBetweenTargets`: suppress trigger loops between configured targets.

## Custom prompt, signature and read-only safety

- `customPrompt`: injected only into a personal-substitute trigger turn, for persona, tone, answering principles and refusal boundaries; maximum 4000 characters. Newlines and tabs are allowed for formatting; other control characters are rejected. Dashboard **Customization → Personal substitute trigger turn** renders the saved prompt through the production prompt builder.
- `personalSubstitute.ownerSendSignature` controls the signature on replies from the machine-wide personal substitute. Omitting the field uses the built-in signature `本条消息由AI回答` (“This message was answered by AI”). Clearing the field in the Dashboard and saving, or explicitly setting it to `""`, disables the signature. Enter a custom signature to use it instead. The personal substitute never inherits `steward.ownerSendSignature`.
  - If you use plugin intake with platform replies and allow unprefixed DMs, keep a fixed, single-line signature without variables so the substitute can recognize its own replies in self-chat.
  - The signature template is frozen for each turn; variables render from that turn's reply snapshot. If the reply already ends with that signature, the platform skips appending it. A signed owner-bridge answer neither re-triggers the substitute nor counts as active owner speech. Successfully delivered bridge message IDs are also retained as bounded persistent evidence, so a later signature change cannot make an old answer trigger again. If that separate evidence write fails, the process keeps an in-memory fence and can also recover the ID read-only from the output-delivery-journal's delivered receipt without resending.
- `guestToolPolicy`: the target Bot supports `off | guarded | readonly`; see [Visitor tool permissions](./guest-tool-policy.en.md). `readonly` reuses the six hard read-only categories, owner exemption, session-frozen admission and output-delivery-journal idempotency. See [Owner-identity replies and read-only tools](./substitute-owner-read-only.en.md) for supported launch combinations. Existing ordinary sessions are never retroactively converted into personal-substitute sessions. Legacy `personalSubstitute.readOnlyTools` and retired approval markers provide only a fail-closed compatibility fallback while the Bot field is absent.

## External chats

- `allowExternal=false` (default): external chats, external contacts, and chats that cannot prove `external === false` stay silent.
- `allowExternal=true` permits external chats and always restricts their tools: by approval when the target Bot uses it, otherwise to the reduced read-only set. Even under an explicit Off policy, external or unknown AI Twin turns remain hard read-only; owner identity does not exempt this boundary.

## Compatibility and live reload

- While `personalSubstitute.enabled !== true`, legacy per-Bot `substituteMode.replyAsOwner` retains its previous behavior for installations that have not migrated.
- With a valid active global target, that Bot uses the global policy. Other Bots lose only owner-identity delivery; Bot-identity substitute replies remain.
- Existing global-config snapshots and BotRegistry hot reload apply changes without a restart. If a frozen owner turn no longer satisfies the global target, delivery fails closed rather than silently changing identity.
- Historical `nativeP2pEnabled`, split prefixes, and reaction settings remain readable and writable. Platform mode uses only `enabled` and `enableDm` to activate native intake, so a historical `nativeP2pEnabled: false` no longer hides a second required switch. Plugin mode retains that field as an explicit switch; omission preserves plugin bridging. Each native turn freezes its intake source separately from its final owner-delivery channel, so later configuration or group-transport changes cannot change its identity or destination.
- When reading an old `config.json`, `dutyMode`, `ownerPresencePauseMinutes`, `explicitPrefixBypassesPresencePause`, `pauseCommand`, `resumeCommand`, `keywords`, `progressReminderSec`, `chatScope`, `chats`, `excludedChats` and `alwaysOnChats` are ignored without blocking startup. Later saves do not write these fields back.

## Public conversation context for the target bot (optional)

In the target bot’s Dashboard settings, open **Group auto-reply (as Bot)**, toggle **Share group and topic context with the AI substitute**, and save. It defaults to off and does not require enabling auto-reply as the bot. It applies to Codex App in internal Feishu groups with platform delivery. Existing group context policies take precedence.

Only the boolean `true` in the bot’s `codexAppPublicConversation` setting enables this feature. The experimental `BOTMUX_PUBLIC_CONVERSATION` variable uses a reserved prefix and cannot grant access.

Both entry points use the direct quote, original question, up to 30 recent topic messages, and up to 20 main timeline messages before the question. Text may be shortened. Up to three historical images (5 MiB each) are downloaded with bot permissions and attached to the model input. The current request can proceed if history is unavailable.

Recalled messages, restricted messages, and other topics are excluded. Execution sessions, tool access, and identities remain separate. The bot and substitute do not exchange private prompts, profiles, or tool traces.

![Off by default](assets/public-conversation-off.png)

![Enabled in dark mode on a narrow screen](assets/public-conversation-on.png)
